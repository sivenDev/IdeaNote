export interface SerialTaskQueue {
  /** Runs `task` after every earlier task for `key` has settled. */
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Number of keys that currently have running or waiting tasks. */
  size(): number;
}

/**
 * Per-key FIFO queue. Tasks that share a key never overlap and start in
 * submission order; tasks with different keys run independently. A rejected
 * task rejects only its own caller.
 */
export function createSerialTaskQueue(): SerialTaskQueue {
  const tails = new Map<string, Promise<void>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(task);
      const tail = result.then(() => undefined, () => undefined);
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
    size: () => tails.size,
  };
}
