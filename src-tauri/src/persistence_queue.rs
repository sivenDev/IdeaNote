//! Runs file persistence off the native main thread without giving up the
//! ordering the main thread used to provide for free.
//!
//! - `run(key, job)`: jobs that share a key execute one at a time, in the order
//!   they reached the queue; jobs with different keys execute in parallel. The
//!   job itself runs on a blocking worker thread.
//! - `exclusive(job)`: runs on the calling thread once every in-flight keyed job
//!   has finished, and keeps new keyed jobs out until it returns. Commands that
//!   move or remove paths use it so a background save cannot recreate a file at
//!   a path that was just renamed away.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::sync::{Mutex as AsyncMutex, RwLock};

#[derive(Default)]
pub struct PersistenceQueue {
    lanes: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    structure: Arc<RwLock<()>>,
}

/// Queue key for a document file. Canonical when the file exists so different
/// spellings of one path share a lane.
pub fn document_key(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    format!("document:{}", resolved.to_string_lossy())
}

/// Runs a blocking job on a worker thread without any ordering guarantee.
pub async fn run_blocking<T, F>(job: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|error| format!("Background file task failed: {error}"))?
}

impl PersistenceQueue {
    fn lane(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut lanes = self.lanes.lock().unwrap();
        Arc::clone(lanes.entry(key.to_string()).or_default())
    }

    fn release(&self, key: &str, lane: Arc<AsyncMutex<()>>) {
        let mut lanes = self.lanes.lock().unwrap();
        drop(lane);
        if lanes
            .get(key)
            .is_some_and(|entry| Arc::strong_count(entry) == 1)
        {
            lanes.remove(key);
        }
    }

    pub async fn run<T, F>(&self, key: String, job: F) -> Result<T, String>
    where
        F: FnOnce() -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        // Both locks hand out permits in FIFO order, so jobs for one key keep
        // the order in which they arrived here.
        let structure = Arc::clone(&self.structure).read_owned().await;
        let lane = self.lane(&key);
        let turn = Arc::clone(&lane).lock_owned().await;
        // The guards move into the worker so the lane stays taken until the
        // job has really finished, even if this future is dropped.
        let result = run_blocking(move || {
            let _turn = turn;
            let _structure = structure;
            job()
        })
        .await;
        self.release(&key, lane);
        result
    }

    /// Must not be called from an async task; sync commands and the exit
    /// handler run on the main thread, which is not one.
    pub fn exclusive<T>(&self, job: impl FnOnce() -> T) -> T {
        let _guard = self.structure.blocking_write();
        job()
    }

    /// Blocks until every in-flight keyed job has finished.
    pub fn drain(&self) {
        self.exclusive(|| ());
    }

    #[cfg(test)]
    fn lane_count(&self) -> usize {
        self.lanes.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn jobs_run_on_a_worker_thread_not_on_the_caller() {
        let queue = PersistenceQueue::default();
        let caller = std::thread::current().id();
        let worker = runtime()
            .block_on(queue.run("document:a".to_string(), || Ok(std::thread::current().id())))
            .unwrap();
        assert_ne!(worker, caller);
        let unqueued = runtime()
            .block_on(run_blocking(|| Ok(std::thread::current().id())))
            .unwrap();
        assert_ne!(unqueued, caller);
    }

    #[test]
    fn same_key_jobs_never_overlap_and_keep_submission_order() {
        let queue = Arc::new(PersistenceQueue::default());
        let order = Arc::new(Mutex::new(Vec::new()));
        let active = Arc::new(AtomicUsize::new(0));
        let overlap = Arc::new(AtomicUsize::new(0));
        runtime().block_on(async {
            let mut tasks = Vec::new();
            for index in 0..8_u64 {
                let queue = Arc::clone(&queue);
                let order = Arc::clone(&order);
                let active = Arc::clone(&active);
                let overlap = Arc::clone(&overlap);
                tasks.push(tokio::spawn(async move {
                    queue
                        .run("document:same".to_string(), move || {
                            if active.fetch_add(1, Ordering::SeqCst) != 0 {
                                overlap.fetch_add(1, Ordering::SeqCst);
                            }
                            // Earlier jobs are slower: without the lane they
                            // would finish last.
                            std::thread::sleep(Duration::from_millis((8 - index) * 5));
                            order.lock().unwrap().push(index);
                            active.fetch_sub(1, Ordering::SeqCst);
                            Ok(())
                        })
                        .await
                }));
            }
            for task in tasks {
                task.await.unwrap().unwrap();
            }
        });
        assert_eq!(overlap.load(Ordering::SeqCst), 0);
        assert_eq!(*order.lock().unwrap(), (0..8).collect::<Vec<_>>());
        assert_eq!(queue.lane_count(), 0);
    }

    #[test]
    fn different_keys_run_in_parallel() {
        let queue = Arc::new(PersistenceQueue::default());
        let (first_started_tx, first_started_rx) = mpsc::channel::<()>();
        let (second_done_tx, second_done_rx) = mpsc::channel::<()>();
        runtime().block_on(async {
            let slow_queue = Arc::clone(&queue);
            let slow = tokio::spawn(async move {
                slow_queue
                    .run("document:slow".to_string(), move || {
                        first_started_tx.send(()).unwrap();
                        // Finishes only after the other key's job completed.
                        second_done_rx
                            .recv_timeout(Duration::from_secs(10))
                            .map_err(|_| "the other key never ran in parallel".to_string())
                    })
                    .await
            });
            let fast_queue = Arc::clone(&queue);
            let fast = tokio::spawn(async move {
                fast_queue
                    .run("document:fast".to_string(), move || {
                        first_started_rx
                            .recv_timeout(Duration::from_secs(10))
                            .map_err(|_| "the slow job never started".to_string())?;
                        second_done_tx.send(()).unwrap();
                        Ok(())
                    })
                    .await
            });
            fast.await.unwrap().unwrap();
            slow.await.unwrap().unwrap();
        });
    }

    #[test]
    fn a_failed_job_reports_its_error_and_frees_the_lane() {
        let queue = PersistenceQueue::default();
        let runtime = runtime();
        let failed: Result<(), String> =
            runtime.block_on(queue.run("document:a".to_string(), || Err("disk full".to_string())));
        assert_eq!(failed.unwrap_err(), "disk full");
        assert_eq!(
            runtime.block_on(queue.run("document:a".to_string(), || Ok(7))),
            Ok(7)
        );
        assert_eq!(queue.lane_count(), 0);
    }

    #[test]
    fn exclusive_sections_wait_for_in_flight_jobs_and_hold_back_new_ones() {
        let queue = Arc::new(PersistenceQueue::default());
        let events = Arc::new(Mutex::new(Vec::new()));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        let job_queue = Arc::clone(&queue);
        let job_events = Arc::clone(&events);
        let job = std::thread::spawn(move || {
            runtime().block_on(job_queue.run("document:a".to_string(), move || {
                started_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                job_events.lock().unwrap().push("save");
                Ok(())
            }))
        });
        started_rx.recv_timeout(Duration::from_secs(10)).unwrap();

        let exclusive_queue = Arc::clone(&queue);
        let exclusive_events = Arc::clone(&events);
        let exclusive = std::thread::spawn(move || {
            exclusive_queue.exclusive(|| {
                exclusive_events.lock().unwrap().push("rename");
                std::thread::sleep(Duration::from_millis(50));
            });
        });
        // Give the exclusive section time to start waiting, then queue a
        // second save behind it.
        std::thread::sleep(Duration::from_millis(50));
        let late_queue = Arc::clone(&queue);
        let late_events = Arc::clone(&events);
        let late = std::thread::spawn(move || {
            runtime().block_on(late_queue.run("document:b".to_string(), move || {
                late_events.lock().unwrap().push("late-save");
                Ok(())
            }))
        });
        std::thread::sleep(Duration::from_millis(50));
        assert!(events.lock().unwrap().is_empty());

        release_tx.send(()).unwrap();
        job.join().unwrap().unwrap();
        exclusive.join().unwrap();
        late.join().unwrap().unwrap();
        assert_eq!(*events.lock().unwrap(), vec!["save", "rename", "late-save"]);
        queue.drain();
    }

    #[test]
    fn document_keys_are_canonical_for_existing_files() {
        let directory = tempfile::TempDir::new().unwrap();
        let file = directory.path().join("drawing.is");
        std::fs::write(&file, b"x").unwrap();
        let indirect = directory.path().join(".").join("drawing.is");
        assert_eq!(document_key(&file), document_key(&indirect));
        assert_ne!(
            document_key(&file),
            document_key(&directory.path().join("other.is"))
        );
    }
}
