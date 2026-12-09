---
id: "B058@ibot-261209-0214-ideanote-save-fix-impl"
title: "Keep the window responsive while large documents save"
type: "bugfix"
status: "complete"
summary: "Run document and recovery persistence off the native main thread with per-target ordering, write at most one recovery draft per pause, and stop slow saves from raising a false File conflict."
source: "docs/superplan/human/bugs.md"
created: "2026-12-09"
order: 58
depends_on: []
parent: ""
---

# Keep the Window Responsive While Large Documents Save Plan

**Goal:** Editing a large `.is` document no longer freezes the window on every editing pause, and a slow save can no longer stop autosave with a false conflict.
**Scope:** (A) `save_file`, `save_workspace_document`, `write_recovery_draft`, `delete_recovery_draft`, `load_recovery_draft`, `open_file`, and `open_workspace_document` run on blocking worker threads; writes and deletes that target the same file are mutually exclusive and ordered, different files stay parallel. (B) The IdeaSketch editor writes at most one recovery draft per editing pause and skips it only when autosave is enabled and idle; drafts are still written whenever autosave cannot persist the edit, including one draft while a save longer than the draft timer is in flight. (C) Saves of one document are serialized in the frontend and the pre-save inspection recognizes the modification time of the application's own last write, while a real external change still blocks the save. The human approved this A/B/C scope before planning; no separate approval pause applies.
**Non-Goals:** No change to the `.is` format, the save payload, or user-visible text. No image extraction into `media/`, no incremental or per-page saves, no orphaned-image cleanup, no adaptive autosave debounce, no save-progress indicator, no compact JSON. The Markdown editor's own draft timer is not redesigned. No version bump, push, or pull request.
**Architecture:**
- Native: a managed `PersistenceQueue` keeps one FIFO async lane per target key. `run(key, job)` takes the lane and executes `job` through `spawn_blocking`; the lane is held until the job returns, so two jobs for one key never overlap and run in the order they reached the queue. Keys are the canonical document path for saves and the recovery scope for draft write/delete, so a draft delete issued after a draft write always runs after it. Commands become `async fn` and only wrap the existing synchronous bodies; atomic staging, `fsync`, and watcher expected-write bookkeeping are unchanged.
- Frontend ordering: Tauri spawns async commands, so cross-invoke order is guaranteed by never having two in-flight invokes for one target. `tauriCommands.ts` chains save invokes per path and recovery write/delete invokes per scope.
- Frontend save policy: a per-document save saveQueue runs `inspect → save → record own modification time` exclusively. A queued autosave is superseded when a newer save request for the same document arrives, so slow saves do not build a backlog. The pre-save inspection treats a disk modification time equal to the saveQueue's last recorded own write as unchanged; every other difference is still classified by `classifyInspectedDocument`.
- Recovery policy: a tracker deduplicates drafts by document-model identity (the editor model is immutable, so identity equals content) and skips the draft only when autosave is enabled and no autosave is in flight. A failed autosave writes the draft immediately.
**Baseline:** Master `140d8ef` (0.9.11). The investigation in `runs/261209-0126-ideanote-perf` measured, for a 18-page document with 155 MB of embedded images, 2.9 s of native main-thread blocking per pause, 2–3 `write_recovery_draft` calls plus one save per pause, and all three commands on the main thread.
**Reproduction:** Open an 18-page `.is` with large embedded images in Single File mode, make a few edits, and pause. The window stops responding for seconds after each pause. Start editing again while a save longer than about two seconds is in flight: a `File conflict` notice appears although nothing else touched the file, and autosave stops.
**Root Cause:** The persistence commands are synchronous Tauri commands and execute on the native main thread. The recovery effect depends on `document.revision` and the `onWriteRecovery` identity, both of which change because of its own flush and of unrelated store updates, so it reschedules itself and rewrites the same content. `handleAutoSave` inspects the target with a document snapshot captured before an overlapping save finished, so the application's own new modification time is classified as an external change.
**Exit Criteria:** The three write commands execute off the main thread with same-target ordering covered by tests; one pause produces at most one recovery draft and none when autosave is enabled and idle, with drafts still written for conflict, read-only, unsaved, autosave-disabled, busy, and failed-save cases; overlapping slow saves raise no conflict and autosave continues; a real external change is still reported and never overwritten; `npm run build`, `cargo test`, and the frontend suite pass; the probe shows the before/after numbers.

## Task 1: Run persistence commands off the main thread with per-target ordering

**Outcome:** Document saves, opens, and recovery draft operations no longer occupy the native main thread, and operations on one target cannot overlap or reorder.
**Files:**
- Create: `src-tauri/src/persistence_queue.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/commands.rs`
- Modify: `src-tauri/src/recovery.rs`
- Modify: `src/lib/tauriCommands.ts`
- Create: `src/lib/serialTaskQueue.ts`
- Test: `tests/persistenceThreading.test.mjs`
- Test: `tests/serialTaskQueue.test.mjs`

**Change Map:**
- `persistence_queue.rs`: keyed FIFO lanes over `spawn_blocking`, with lane cleanup and unit tests for worker-thread execution, same-key order and exclusion, and cross-key parallelism.
- `commands.rs` / `recovery.rs`: async command wrappers; synchronous bodies extracted unchanged; recovery write-then-delete ordering test.
- `tauriCommands.ts` / `serialTaskQueue.ts`: per-path and per-scope invoke chaining.

**Verification:**
- `cd src-tauri && cargo test`
- `node --test tests/persistenceThreading.test.mjs tests/serialTaskQueue.test.mjs tests/tauriCommandContract.test.mjs`

- [x] Persistence commands run on blocking workers through keyed lanes.
- [x] Frontend never issues overlapping invokes for one save path or recovery scope.

## Task 2: Serialize saves per document and stop the false conflict

**Outcome:** Editing during a slow save neither reports a conflict nor stops autosave, and a genuine external modification is still blocked.
**Files:**
- Create: `src/lib/documentSaveQueue.ts`
- Modify: `src/lib/externalFileChanges.ts`
- Modify: `src/components/EditorLayout.tsx`
- Modify: `src/hooks/useAutoSave.ts`
- Modify: `src/lib/editorRegistry.tsx`
- Modify: `src/components/MarkdownEditor.tsx`
- Test: `tests/documentSaveQueue.test.mjs`
- Test: `tests/externalFileChanges.test.mjs`
- Test: `tests/standaloneAutoSave.test.mjs`

**Change Map:**
- `documentSaveQueue.ts`: exclusive per-document runner with supersedable queued autosaves and the last own modification time.
- `externalFileChanges.ts`: `classifySaveTargetInspection`, which accepts only the application's own recorded modification time on top of the existing classification.
- `EditorLayout.tsx`: `saveDocument` and `handleAutoSave` run inside the saveQueue and inspect against the freshest document; a superseded autosave reports `false`.
- `useAutoSave.ts` and editor prop types: `onSave` may resolve `false` to mean "not persisted", which must not mark the document saved.

**Verification:**
- `node --test tests/documentSaveQueue.test.mjs tests/externalFileChanges.test.mjs tests/standaloneAutoSave.test.mjs`
- Probe: overlap scenario (edit while a multi-second save is in flight) shows no alert and continued `save_file` calls; an external rewrite of the file still raises the conflict notice and leaves the external content on disk.

- [x] Overlapping saves are serialized, coalesced, and conflict-free.
- [x] External modifications are still detected before any write.

## Task 3: Write at most one recovery draft per pause

**Outcome:** A pause produces no duplicate drafts, and none at all when autosave is about to persist the same content; crash recovery is unchanged whenever autosave cannot run.
**Files:**
- Create: `src/lib/recoveryDraftPolicy.ts`
- Modify: `src/components/IdeaSketchEditor.tsx`
- Modify: `src/components/EditorLayout.tsx`
- Test: `tests/recoveryDraftPolicy.test.mjs`
- Test: `tests/ideaSketchEditor.test.mjs`

**Change Map:**
- `recoveryDraftPolicy.ts`: identity-deduplicating tracker and the autosave-imminent rule.
- `IdeaSketchEditor.tsx`: the recovery timer consults the tracker, tracks in-flight autosaves, and writes a draft when autosave fails.
- `EditorLayout.tsx`: `handleWriteRecovery` keeps a stable identity by reading the latest documents through a ref.

**Verification:**
- `node --test tests/recoveryDraftPolicy.test.mjs tests/ideaSketchEditor.test.mjs`
- Probe: `write_recovery_draft` count per pause for `p18-img5` and `p18-noimg`; kill the process with unsaved edits in a document whose autosave is unavailable and confirm the draft is offered on reopen.

- [x] Drafts are deduplicated and skipped only when autosave is enabled and idle.
- [x] Drafts are still written for every autosave-unavailable case.

## Task 4: Final verification

**Outcome:** The stabilized change is proven by the full suites and by before/after probe measurements.
**Files:**
- Modify: `docs/superplan/plans/bugs/B058@ibot-261209-0214-ideanote-save-fix-impl-keep-window-responsive-during-saves.md`
- Modify: `docs/superplan/human/bugs.md`
- Modify: `docs/superplan/plans/README.md`

**Verification:**
- `npm run build`
- `cd src-tauri && cargo test`
- `node --test --test-concurrency=1 --test-reporter=dot tests/*.test.mjs`
- Instrumented release build (temporary probe, separate identifier, never committed): native and JS main-thread stalls and per-pause command counts for `p18-img5` and `p18-noimg`, before and after.

- [x] Suites pass and probe evidence is recorded below.

Verification evidence (2026-12-09, Apple M4 Pro):
- `npm run build` passed; `cd src-tauri && cargo test` passed (188 tests, 8 new); `node --test tests/*.test.mjs`: 710 passed, 4 skipped, 1 failed. The failure is `tests/recentFiles.test.mjs` "Recents sort by opened time…", which fails identically on the untouched baseline and is unrelated.
- Before the fix the new tests failed (11 failing entries across the new modules and source contracts); after it they pass.
- Instrumented release builds of master `140d8ef` and of this branch, same driver, Single File mode, per editing pause:
  - `p18-img5` (155 MB embedded images): native main-thread stalls 2.97–3.00 s → 0; JS stalls 1.10–1.16 s → 0.72 s; `write_recovery_draft` 2 → 1 (written while the 2.6 s save is in flight); saves 1 → 1; all write commands report `main_thread=false`.
  - `p18-noimg`: no stalls before or after; `write_recovery_draft` 1 → 0; saves 1 → 1.
  - `p18-img12` edited while the first 7.5 s save is in flight: before, `File conflict` appears and `save_file` runs once in total; after, no notice and `save_file` runs for every pause.
  - A file replaced by another process during unsaved edits still raises `File conflict`, the external bytes stay on disk, drafts continue (one per pause), and after `kill -9` the reopened document offers the draft and restores the edited coordinates.
  - `rename_standalone_path` issued during an in-flight save waits for it (1.7 s) and succeeds.
- Not exercised in the running application: Workspace mode, Windows, and the Markdown editor.

## Task 5: Keep edits made during a manual save dirty and protected

Reopened on 2026-12-09 after independent review of Tasks 1–3. The review is within the approved A/B/C scope; no format, text, or version change.

**Defect:** Moving saves off the main thread made it possible to edit while a manual save, first save, or Save As is in flight. `saveDocument` snapshotted once, then unconditionally deleted the recovery draft and dispatched `MARK_DOCUMENT_SAVED`. Edits made during the save ended up in memory only: shown as saved, without a draft, and never autosaved. Variants on a document with a path: the draft of the newer content was deleted and never rewritten because the draft tracker deduplicates by model identity, and a failing follow-up save classified the clean-looking document as `external-change` (Reload) instead of `conflict`.
**Outcome:** After a manual save, first save, or Save As, a document whose content changed during the save stays dirty, keeps a recovery draft of the newer content, and is saved by the next autosave or manual save. A failed save or failed follow-up save leaves a draft of the newer content and reports `conflict`. A deleted draft can be written again for the same content.
**Files:**
- Create: `src/lib/documentSaveFlow.ts`
- Create: `src/lib/autoSaveAttempt.ts`
- Modify: `src/components/EditorLayout.tsx`
- Modify: `src/components/IdeaSketchEditor.tsx`
- Modify: `src/hooks/useAutoSave.ts`
- Modify: `src/lib/recoveryDraftPolicy.ts`
- Modify: `src/lib/editorRegistry.tsx`
- Test: `tests/documentSaveFlow.test.mjs`
- Test: `tests/recoveryDraftPolicy.test.mjs`
- Test: `tests/standaloneAutoSave.test.mjs`
- Test: `tests/ideaSketchEditor.test.mjs`

**Change Map:**
- `documentSaveFlow.ts`: the manual save, autosave, autosave-completion, and recovery-draft write/delete flow moves out of `EditorLayout.tsx` unchanged, behind an injected host, so save/edit/draft interleavings run in tests against the real reducer, save queue, and draft tracker. Then: after the write, the flow compares the editor's current model with the model it wrote; when they differ it only records the new modification time (and path), keeps the document dirty, and keeps or writes the draft of the newer content. Draft deletion clears the tracker entry. Own-write records are forgotten on reload, document close, and Save As.
- `autoSaveAttempt.ts` / `useAutoSave.ts`: the autosave run (edit-version guard) becomes a plain function used by the hook.
- `IdeaSketchEditor.tsx` / `editorRegistry.tsx`: the draft timer treats any in-flight save of the document, manual included, as "autosave not imminent".

**Verification:**
- Red/green: `node --test tests/documentSaveFlow.test.mjs` fails on the extracted, behavior-preserving flow and passes after the fix.
- `npm run build`; `cd src-tauri && cargo test`; `node --test --test-concurrency=1 --test-reporter=dot tests/*.test.mjs`
- Instrumented release build with an artificial save delay: edit during the first save of an untitled document; the document stays dirty and is saved again, the file on disk contains the edit, and a `kill -9` before the follow-up save offers the edit as a recovery draft. Re-run the `p18-img5` stall measurement, the edit-during-slow-save scenario, and the external-modification scenario.

- [x] Edits made during a manual save, first save, or Save As stay dirty and protected.
- [x] Review suggestions handled; earlier results not regressed.

Decisions:
- `saveDocument` resolves `false` when edits arrived during the save, so close, exit, and document-switch flows that asked for a save do not proceed with unsaved content.
- When the content changed during the save, the flow always writes one draft of the newer content against the saved file (new path, new modification time). A draft written earlier names the old path or the replaced modification time and would be classified as invalid or source-changed on restore.
- Queue keys: the frontend serializes invokes per raw path string and the native queue per canonical path. Two spellings of one file can only come from two different document sessions; their saves are independent requests whose relative order carries no meaning, the native lane still prevents overlap for an existing file, and the second save is stopped by the external-change inspection. For a file that does not exist yet the native key falls back to the raw path, but each write is atomic (staged file plus rename). No reachable defect was found, so the keys are unchanged.
- Not changed: after a manual save that persisted everything, an autosave that was already queued still writes the same content once more (same behavior as before this task).

Verification evidence (2026-12-09, Apple M4 Pro):
- Red/green: on the behavior-preserving extraction (`b2c8951`) `tests/documentSaveFlow.test.mjs` fails 8 of 12; with the fix all 12 pass. The tests run the real save flow, reducer, save queue, draft tracker, and conflict classification against a simulated disk and editor.
- `npm run build` passed; `cd src-tauri && cargo test` passed (188 tests); `node --test --test-concurrency=1 tests/*.test.mjs`: 728 tests, 723 passed, 4 skipped, 1 failed (the unrelated `tests/recentFiles.test.mjs` "Recents sort by opened time…" baseline failure).
- Instrumented release builds of `bafb394` (before) and of this fix, 6 s artificial `save_file` delay, untitled document, edit 1.5 s into the first save:
  - Before: after the save the document is shown as saved with x=3 in memory and x=0 on disk, no follow-up save, no draft; after `kill -9` the reopened file has x=0 and no recovery prompt.
  - After: the document stays dirty, the follow-up autosave writes x=3 to disk and it becomes clean with no draft left; with `kill -9` right after the manual save the disk has x=0, one draft for the saved path holds x=3, and the reopened file offers the draft and restores x=3.
  - Cmd+S on a saved document with an edit during the save: stays dirty after the manual save, then the queued autosave persists it.
- Regression on the fixed build: `p18-img5` has no native main-thread stall of 100 ms or more and all write commands off the main thread, one draft per pause; `p18-img12` edited during slow saves raises no notice and saves every pause; a file replaced by another process still raises `File conflict`, keeps the external bytes, and the draft restores after `kill -9`.
- JS main-thread stall figures could not be measured in this session: the WebView timers were aligned to 1 s (locked screen) in both builds. Under these identical conditions the before and after builds show the same numbers.
- Not exercised in the running application: Workspace mode, Save As out of a conflict, a failing save, Windows, and the Markdown editor (covered by the flow tests where applicable).

## Task 6: Never write stale content and never mark unwritten content saved

Reopened on 2026-12-09 after the second independent review. Within the approved A/B/C scope; no format, text, or version change.

**Defect:** (1) An autosave wrote the model captured when its timer fired. Queued behind a manual save that snapshots when it starts, it wrote older content over the newer file after the document was already marked saved. (2) The autosave completion relied on the editor's edit version and trigger key. IdeaSketch changes that replace the document without touching either (agent `reorder-page`, `delete-page` of a Page that is not active) made during an autosave were marked saved and their draft was deleted. Both leave memory newer than disk, shown as saved, without a draft.
**Outcome:** Every save writes the editor's content at the moment it writes, and every save, manual or automatic, is settled by one rule: the document is marked saved and its draft deleted only when the editor still holds exactly the model that was written. Invariant: the editor's newest content is on disk, or the document is dirty, or a recovery draft holds it.
**Files:**
- Modify: `src/lib/documentSaveFlow.ts`
- Modify: `src/lib/autoSaveAttempt.ts`
- Modify: `src/lib/documentSaveQueue.ts`
- Modify: `src/lib/recoveryDraftPolicy.ts`
- Modify: `src/hooks/useAutoSave.ts`
- Modify: `src/components/EditorLayout.tsx`
- Modify: `src/components/IdeaSketchEditor.tsx`
- Modify: `src/components/MarkdownEditor.tsx`
- Modify: `src/lib/editorRegistry.tsx`
- Test: `tests/documentSaveFlow.test.mjs`
- Test: `tests/documentSaveQueue.test.mjs`
- Test: `tests/recoveryDraftPolicy.test.mjs`
- Test: `tests/standaloneAutoSave.test.mjs`
- Test: `tests/ideaSketchEditor.test.mjs`

**Change Map:**
- `documentSaveFlow.ts`: the autosave snapshots the editor when its turn comes, right before writing, and is settled inside the save queue by the same function as the manual save; the separate completion callback is removed. Manual saves read the document's state and path when their turn comes and again after the pre-save inspection. A save whose content the last save of the same file already wrote does not write again.
- `autoSaveAttempt.ts` / `useAutoSave.ts`: a run reports `saved`, `unsaved-edits`, or `superseded`; the hook schedules another run when the document was left dirty and nothing else would retry.
- `documentSaveQueue.ts` / `EditorLayout.tsx`: rename, move, and trash of an open document wait for that document's saves and hold its save lane while the path changes.
- `recoveryDraftPolicy.ts`: draft deduplication is per draft location, so a renamed document gets a draft at its new location.

**Verification:**
- Red/green: the two review scenarios in `tests/documentSaveFlow.test.mjs` fail before the fix and pass after it.
- `npm run build`; `cd src-tauri && cargo test`; `node --test --test-concurrency=1 --test-reporter=dot tests/*.test.mjs`
- Instrumented release build: edit during the first save, `p18-img5` native stalls, edit during slow saves, external modification.

- [x] Both review defects are fixed with behavior tests.
- [x] Every snapshot-then-await point of the save flow is audited against the invariant.

Decisions:
- An autosave is settled inside the save queue, right after its write, by the same function as a manual save. The editor-side completion callback, the edit-version guard, and the trigger-key guard are removed: model identity covers every kind of change, and the editors no longer need counters that happen to cover all of them.
- When an autosave finds newer content it keeps the document dirty and leaves the existing draft alone; it does not write a fresh draft the way a manual save does. A draft per autosave would double the serialization cost while the user keeps editing a large document, and the next autosave follows within the debounce. The draft written during the save names the replaced modification time, so restoring it after a crash in that window asks for Save As.
- The autosave hook schedules another run after `unsaved-edits` and `superseded`, not after a failure. The IdeaSketch trigger also follows the store revision, so a structural change schedules an autosave even after a failed one.
- An autosave whose content the last save of the same file already wrote skips the write after the inspection passed. This also removes the duplicate write noted under Task 5.
- Rename, move, trash, and Workspace-root rename hold the save lane of every open document they affect. The reviewed window (a save that read the old path but has not reached the native queue) was reproduced in the flow test, not in the running application.
- Reload, the close and exit prompts, and the draft-delete-on-exit timing are unchanged; the audit found no state in which they break the invariant. Not changed because they need new user-visible text or are outside this bug: a notice when a save-and-close is cancelled by edits made during the save; Save As onto the path of another open document; a Recents rename resetting the `conflict` status of a standalone document (both of the latter exist on master).

Verification evidence (2026-12-09, Apple M4 Pro):
- Red/green: the two review scenarios fail on `96bef68` (`save:start:M3` after `save:end:M4`; document clean with `M2-reordered` only in memory) and pass with the fix. `tests/documentSaveFlow.test.mjs` now has 25 tests, all passing.
- `npm run build` passed; `cd src-tauri && cargo test` passed (188 tests); `node --test --test-concurrency=1 tests/*.test.mjs`: 746 tests, 741 passed, 4 skipped, 1 failed (the unrelated `tests/recentFiles.test.mjs` "Recents sort by opened time…" baseline failure).
- Instrumented release build of this fix, same driver as Task 5:
  - Edit 1.5 s into the 6 s first save of an untitled document: stays dirty after the manual save, the follow-up autosave writes x=3, no draft left. With `kill -9` right after the manual save: disk x=0, one draft for the saved path holds x=3, the reopened file offers it and restores x=3. Cmd+S on a saved document with an edit during the save ends with x=6 on disk.
  - `p18-img5`: no native main-thread stall; write commands off the main thread; per pause one draft and one save.
  - `p18-img12` edited during slow saves: no notice, a save for every pause. Native stalls 341–435 ms per pause over two runs; the Task 5 build rerun in the same session shows 340–375 ms, so the level is unchanged.
  - A file replaced by another process still raises `File conflict`, keeps the external bytes, and the draft restores x=60 after `kill -9`.
- JS main-thread stall figures are not usable in this session either (WebView timers aligned to 1 s).
- Not exercised in the running application: the two review scenarios themselves (they need an agent page operation or a three-save interleaving), rename during a save, Workspace mode, Windows, and the Markdown editor.

## Task 7: Never offer this run's own draft for recovery, and keep Reload and "saved" honest

Reopened on 2026-12-09 after the third independent review. Within the approved A/B/C scope; no format, text, or version change.

**Defect:** (1) A first save or Save As with an edit in flight writes a draft at the new path; the recovery check, which runs once per draft location, then read that draft and offered it as "Unsaved recovery draft found". The prompt kept a cached copy after the draft was deleted, and Restore put that older copy back over content saved since. (2) `saveDocument` resolved `true` from a comparison made before several awaits, so an edit made in that tail was dropped by Close, a document switch, or exit. (3) Reload from disk did not take a turn in the save queue: during an in-flight Save As it loaded the old file, and the next autosave wrote that over the file Save As had just written.
**Outcome:** A recovery draft is offered only when an earlier run of the application left it behind. Such a draft stays offered until the user answers, and saves do not delete its file; a recovery draft this run writes at the same location (an edit during a save longer than the draft timer, or while autosave cannot run) replaces the file, after which the prompt holds the only copy. Once this run has saved content of its own, the prompt reports the source as changed and Restore loads the draft for review and Save As instead of overwriting the file. Restore and Reload are serialized with the document's saves, and a caller that drops a document after saving checks again that the file holds the editor's content. Second invariant: nothing replaces newer content with older content without the user being asked. Correction from the fourth review: this task did not cover a file changed by another program after the draft was offered; Restore then still wrote the draft over that file. Task 8 closes it.
**Files:**
- Modify: `src/lib/documentSaveFlow.ts`
- Modify: `src/components/EditorLayout.tsx`
- Modify: `src/components/IdeaSketchEditor.tsx`
- Test: `tests/documentSaveFlow.test.mjs`
- Test: `tests/ideaSketchEditor.test.mjs`

**Change Map:**
- `documentSaveFlow.ts`: owns the recovery check, the prompt state, Restore, Discard, "Not now", and Reload. Draft locations this run wrote or deleted, and the path a save moved the document to, count as checked. A save does not delete the file of a draft that is still offered. `saveDocument` compares again before it returns, and `isContentSaved` lets callers check before dropping a document. After Reload or Restore the save lane is held until the editor has adopted the replaced model.
- `EditorLayout.tsx`: delegates the recovery prompt and Reload to the flow; Close, document switch, and session exit re-check `isContentSaved` after saving.
- `IdeaSketchEditor.tsx`: an autosave write that outlasts the draft timer gets one draft of the model it writes when no flush re-armed that timer (an edit made in the last 1.2 s of the previous save).

**Verification:**
- Red/green: the review probes P1, P1b, P2 and the first-save recovery-prompt scenario fail on the unfixed branch and pass after the fix as behavior tests in `tests/documentSaveFlow.test.mjs`.
- `npm run build`; `cd src-tauri && cargo test`; `node --test --test-concurrency=1 --test-reporter=dot tests/*.test.mjs`
- Instrumented release build: the review sequence (first save, edit during the save, autosaves), `kill -9` recovery, and the earlier regression checks.

- [x] The run's own drafts are never offered and Restore cannot roll saved content back.
- [x] Close, switch, exit, and Reload are audited against both invariants.

Decision recorded during verification: hiding the prompt as soon as this run saves anything was implemented first and rejected. A document that the editor normalizes on open is autosaved about 2.5 s later without any user edit; with that rule the save deleted the crash draft and removed the prompt before the user could answer (instrumented build, external-modification scenario: no prompt after `kill -9`). The offered draft is therefore kept and Restore is made non-overwriting instead.

Verification evidence (2026-12-09, Apple M4 Pro):
- Red on `5a45213`: P1, P1b, P2 and the recovery-prompt scenario fail (4 of 4). Green: `tests/documentSaveFlow.test.mjs` 42 of 42. Removing each fix in turn fails the matching tests.
- `npm run build` passes. `cargo test`: 188 passed (no Rust change). Frontend: 763 tests, 758 pass, 4 skipped, 1 known unrelated failure (`tests/recentFiles.test.mjs`, Recents timeline).
- Instrumented release build of `b07716b`, `save_file` delayed 3 s: untitled document, Cmd+S, edit during the save, autosave, another edit and autosave. No recovery prompt at any step; file holds the last edit (x=6); no draft left.
- `kill -9` right after a first save that had an edit in flight: file x=0, one draft x=3 at the saved path; reopening offers it and Restore gives x=3.
- External program replaces the file, `kill -9`, reopen: File conflict was raised and the external file was not overwritten; reopening offers the draft with the source-changed text although the document was autosaved 2.5 s after opening; Restore gives x=60.
- `p18-img5`: no native main-thread stall, every persistence command off the main thread, one draft and one save per pause. `p18-img12`: no File conflict while editing during 8 s saves; one draft and one save per pause, plus one draft for the autosave that follows opening.
- Not exercised in the running application: P1, P1b and P2 (flow tests only), Restore or Reload during a running save, Workspace mode, the Markdown editor, Windows.

## Task 8: Restore judges the document as it is when Restore runs

Reopened on 2026-12-09 after the fourth independent review (verdict: approve; this item was left to the human, who decided to fix it). Within the approved A/B/C scope; no format, text, or version change.

**Defect:** (1) Restore used the `sourceChanged` value computed when the draft was offered. A file replaced by another program afterwards (status `external-change` or `conflict`, a Reload of the foreign version, or a standalone rename that reset the status) was put back to `editable` and the next autosave wrote the draft over the foreign version without a conflict. Present on master. (2) "Not now" was documented as keeping the draft for the next start, but the next save deleted its file. (3) A draft of an earlier run that was still being read when this run saved or wrote a draft at the same location was deleted or replaced and never offered.
**Outcome:** Restore decides when it takes its turn in the save queue: a reported external change, a read-only source, a file modification time that is neither the one the draft was offered against nor this run's own last write, or a foreign write found by inspecting the file at that moment all load the draft into memory, put the document into `conflict`, and require Save As. A Reload of a foreign version turns the prompt to the existing source-changed text. After "Not now" the draft file is kept through the saves of this run and through Close without saving; only a draft this run writes at the same location takes its place. While a draft location is being read, deletes and draft writes of this run at that location wait for the read in request order; the save itself does not wait.
**Files:**
- Modify: `src/lib/documentSaveFlow.ts`
- Test: `tests/documentSaveFlow.test.mjs`

**Change Map:**
- `documentSaveFlow.ts`: the prompt records the modification time of the file the draft can still be saved onto and moves it along with saves that did not put this run's content there; Reload compares against it; Restore re-evaluates the document state, compares modification times, and inspects the file before leaving the document `editable`; postponed draft locations are exempt from the draft deletes of saves and Close; draft deletes and writes are ordered behind a pending read of their location, and a prompt that appears after this run already wrote the file reports the source as changed.

**Verification:**
- Red/green: the review probes N1, N1b, N2, N3, N3b and the randomized N6 fail on `0fc6aeb` and pass after the fix as behavior tests in `tests/documentSaveFlow.test.mjs`.
- `npm run build`; `cd src-tauri && cargo test`; `node --test --test-concurrency=1 --test-reporter=dot tests/*.test.mjs`
- Instrumented release build: the review sequence (reopen with a prompt, external replacement, Restore), plain `kill -9` recovery, and the third-round sequence (edit during a first save).

- [x] Restore after an external change does not overwrite the foreign version and ends in `conflict`.
- [x] "Not now" and a slowly read draft keep the earlier run's draft.

Verification evidence (2026-12-09, Apple M4 Pro):
- Red on `0fc6aeb`: 10 of the 12 new tests fail (N1, N1b, N2, N3, N3b, N6 with 10 foreign writes replaced in 1500 rounds, and four variants: unreported foreign write, conflict found by a manual save, unchanged save after Reload, rename reset); the two controls pass. Green: `tests/documentSaveFlow.test.mjs` 55 of 55.
- `npm run build` passes. `cargo test`: 188 passed (no Rust change). Frontend: 776 tests, 771 pass, 4 skipped, 1 known unrelated failure (`tests/recentFiles.test.mjs`, Recents timeline).
- Instrumented release build of `150051d`: `kill -9` with file x=3 and draft x=6; reopen shows "Recovered from …"; another program replaces the file (x=0) one second later and the application reports File changed; Restore puts the draft in memory (x=6, dirty) and the document into File conflict; no `save_file` follows, the file stays x=0, the draft file stays.
- Same build, control: `kill -9`, reopen, Restore with nothing else touching the file: x=6 is saved two seconds later and the draft is deleted.
- Same build, `load_recovery_draft` delayed 6 s, two edits right after reopening: the autosave at 2.4 s deletes no draft; the prompt appears when the read returns, with the source-changed text; Restore ends in File conflict, the file keeps this run's x=9, the draft file stays.
- Same build, third-review sequence (untitled document, Cmd+S delayed 3 s, edit during the save, autosaves): no prompt at any step, file x=6, no draft left.
- Not exercised in the running application: "Not now", Reload of a foreign version followed by Restore, the rename reset (flow tests only); Workspace mode, the Markdown editor, Windows.

Not changed, by decision: Restore clicked while a save of this run's own edits is still running keeps the outcome chosen in Task 7 (the draft wins); a standalone rename still resets a reported conflict to `editable` for ordinary saves (`appStoreReducer` `UPDATE_DOCUMENT_PATH`, present on master), which Restore no longer relies on but a later save can still pass.

## References
- `docs/superplan/human/bugs.md#B058@ibot-261209-0214-ideanote-save-fix-impl`
- `src-tauri/src/commands.rs`
- `src-tauri/src/recovery.rs`
- `src/components/EditorLayout.tsx`
- `src/components/IdeaSketchEditor.tsx`
- `src/lib/externalFileChanges.ts`
- `src/lib/documentSaveFlow.ts`
