import type { DocumentModel, DocumentSession } from "../types.ts";
import type { AppStoreAction } from "./appStoreReducer.ts";
import type { DocumentSaveQueue } from "./documentSaveQueue.ts";
import type { AutoSaveOutcome } from "./autoSaveAttempt.ts";
import type { RecoveryDraftTracker } from "./recoveryDraftPolicy.ts";
import { normalizeDocumentPath } from "./documentSession.ts";
import { classifyRecoveryDraft, createRecoveryDraft, recoveryScopeForDocument, type RecoveryDraft, type RecoveryScope } from "./recovery.ts";

/** A recovery draft left by an earlier run of the application, offered to the user. */
export interface RecoveryPromptState {
  sessionId: string;
  draft: RecoveryDraft;
  sourceChanged: boolean;
}

export interface ReloadedDocument {
  status: DocumentSession["status"];
  model?: DocumentModel;
  readOnly?: boolean;
  sourceModified?: string;
}

/** Everything the save flow needs from the application shell and the desktop boundary. */
export interface DocumentSaveFlowHost {
  saveQueue: DocumentSaveQueue;
  recoveryDrafts: RecoveryDraftTracker;
  /** Latest store state of a document, not a render-time snapshot. */
  getDocument(sessionId: string): DocumentSession | undefined;
  getWorkspace(): { root: string; readOnly?: boolean } | undefined;
  /** Flushes the mounted editor and returns its current model. */
  getSnapshot(sessionId: string): DocumentModel | undefined;
  dispatch(action: AppStoreAction): void;
  setSaving(saving: boolean): void;
  /** Resolves `false` when the file on disk must not be overwritten. */
  inspectTarget(document: DocumentSession): Promise<boolean>;
  saveWorkspaceDocument(root: string, path: string, model: DocumentModel): Promise<{ sourceModified?: string; metadataError?: string | null }>;
  saveStandaloneDocument(document: DocumentSession, model: DocumentModel, path?: string): Promise<{ modified?: string | null }>;
  chooseSavePath(defaultName: string, fileType: string): Promise<string | null | undefined>;
  loadRecoveryDraft(scope: RecoveryScope): Promise<RecoveryDraft | null | undefined>;
  writeRecoveryDraft(scope: RecoveryScope, draft: RecoveryDraft): Promise<void>;
  deleteRecoveryDraft(scope: RecoveryScope): Promise<void>;
  notify(text: string, options: { title: string; kind: "warning" | "error" }): Promise<unknown>;
  addRecentFile(path: string): Promise<unknown>;
  refreshNavigation(): Promise<unknown>;
  /** Shows the recovery prompt, or hides it when called without one. */
  showRecoveryPrompt(prompt: RecoveryPromptState | undefined): void;
  /** Reads the document's file again for a reload from disk. */
  readDocument(document: DocumentSession): Promise<ReloadedDocument>;
  /** Asks whether a reload may discard unsaved edits. */
  confirmReload(): Promise<boolean>;
  /**
   * Resolves once the store and the mounted editor had a chance to pick up
   * dispatched actions. An editor adopts a replaced model only when the
   * application renders again; until then its snapshot is the old content.
   */
  afterRender(): Promise<void>;
}

export interface DocumentSaveFlow {
  /**
   * Manual save, first save and Save As. Resolves `true` only when the file
   * holds the document's current content; edits made while the save was in
   * flight leave the document dirty and resolve `false`.
   */
  saveDocument(document: DocumentSession, forceSaveAs?: boolean): Promise<boolean>;
  /**
   * Whether the file still holds what the editor holds, for a caller that is
   * about to drop a document it saved a moment ago.
   */
  isContentSaved(sessionId: string): boolean;
  /**
   * Autosave. Writes what the editor holds when the save's turn comes and
   * settles it like a manual save. `model` is only the fallback for a
   * document whose editor is no longer mounted.
   */
  autoSave(sessionId: string, model: DocumentModel): Promise<AutoSaveOutcome>;
  writeRecovery(sessionId: string, model: DocumentModel): Promise<void>;
  clearRecovery(document: DocumentSession): Promise<void>;
  /** Drops the per-document bookkeeping when the document closes. */
  forgetDocument(sessionId: string): void;
  /**
   * Looks once per draft location for a draft left by an earlier run and
   * offers it. A draft this run wrote itself is never offered.
   */
  checkRecovery(document: DocumentSession): Promise<void>;
  /**
   * Replaces the document's content with the offered draft. The document and
   * its file are judged when Restore takes its turn, not when the draft was
   * offered: if the file is no longer the one the draft can be saved onto,
   * the draft is loaded for review and Save As and the file is left alone.
   */
  restoreRecovery(sessionId: string): Promise<boolean>;
  /** Deletes the offered draft. */
  discardRecovery(sessionId: string): Promise<void>;
  /**
   * Hides the prompt and keeps the draft's file for the next start: saves of
   * this run do not delete it. Only a draft this run writes at the same
   * location takes its place.
   */
  postponeRecovery(sessionId: string): void;
  /** Reload from disk, serialized with the document's saves. */
  reloadDocument(sessionId: string): Promise<void>;
}

const SAVE_BLOCKING_STATUSES = ["external-change", "conflict", "missing", "read-only", "root-missing"];

interface CompletedSave {
  model: DocumentModel;
  mode: DocumentSession["mode"];
  filePath: string;
}

interface PendingRecoveryPrompt extends RecoveryPromptState {
  /** Where the offered draft is stored. */
  scope: RecoveryScope;
  /** Whether the file at `scope` is still the offered draft, not a newer one of this run. */
  onDisk: boolean;
  /** What the editor held when the draft was offered. */
  baseline: DocumentModel | undefined;
  /**
   * Modification time of the file the draft can still be saved onto: the
   * file as it was when the draft was offered, moved along by saves of this
   * run that did not put content of their own there.
   */
  sourceModified: string | undefined;
}

/**
 * The save and recovery-draft flow shared by manual save, Save As and
 * autosave. It is independent of React and of the desktop boundary so the
 * interleavings of saves, edits and drafts can be exercised directly.
 *
 * Invariant: the editor's newest content is on disk, or the document is
 * dirty, or a recovery draft holds it. Every step that awaits therefore
 * reads the document state, path and editor content again afterwards
 * instead of trusting what it read before.
 *
 * Second invariant: nothing replaces newer content with older content
 * without the user being asked. Reload and Restore therefore take their turn
 * in the document's save queue, and a recovery draft is only ever offered
 * when an earlier run of the application left it behind. Such a draft is
 * the user's to decide about: saves leave its file alone while it is
 * offered or postponed, and once this run has saved its own content or the
 * file was changed by another program, restoring the draft no longer
 * overwrites the file but asks for Save As.
 */
export function createDocumentSaveFlow(host: DocumentSaveFlowHost): DocumentSaveFlow {
  // What the last successful save of each document wrote, and where.
  const completedSaves = new Map<string, CompletedSave>();

  // Draft locations already examined for a draft from an earlier run, and
  // locations whose draft this run wrote or deleted itself. Whatever is at
  // an own location is not a leftover of a crash.
  const checkedLocations = new Set<string>();
  const ownLocations = new Set<string>();
  let recoveryPrompt: PendingRecoveryPrompt | undefined;
  // Locations whose file is a draft of an earlier run the user postponed.
  const postponedLocations = new Set<string>();
  // Reads of a draft location that have not returned yet. Until then nobody
  // knows whether the file there is a draft of an earlier run, so this run
  // neither deletes nor replaces it.
  const pendingChecks = new Map<string, Promise<void>>();

  const locationOf = (scope: RecoveryScope | undefined): string | undefined => scope && JSON.stringify(scope);
  const markOwnLocation = (scope: RecoveryScope | undefined): void => {
    const location = locationOf(scope);
    if (!location) return;
    ownLocations.add(location);
    checkedLocations.add(location);
  };

  const hideRecoveryPrompt = (sessionId: string): void => {
    if (recoveryPrompt?.sessionId !== sessionId) return;
    recoveryPrompt = undefined;
    host.showRecoveryPrompt(undefined);
  };

  // Runs `operation` once the read of the draft location has returned, at
  // once when none is pending. Operations that wait start in the order they
  // were requested.
  const afterRecoveryCheck = <T>(scope: RecoveryScope | undefined, operation: () => Promise<T>): Promise<T> => {
    const pending = pendingChecks.get(locationOf(scope) ?? "");
    return pending ? pending.then(operation) : operation();
  };

  const deleteDraftAt = (scope: RecoveryScope | undefined): Promise<void> => afterRecoveryCheck(scope, async () => {
    if (!scope) return;
    markOwnLocation(scope);
    postponedLocations.delete(locationOf(scope) ?? "");
    await host.deleteRecoveryDraft(scope).catch((error) => console.warn("Failed to clear recovery draft:", error));
  });

  const isOfferedDraftAt = (scope: RecoveryScope | undefined): boolean =>
    Boolean(recoveryPrompt?.onDisk) && locationOf(recoveryPrompt?.scope) === locationOf(scope);

  // The file at `scope` is a draft an earlier run left behind and the user
  // has not restored or discarded: offered right now, or postponed.
  const isEarlierRunDraftAt = (scope: RecoveryScope | undefined): boolean =>
    isOfferedDraftAt(scope) || postponedLocations.has(locationOf(scope) ?? "");

  const markSourceChanged = (offered: PendingRecoveryPrompt): void => {
    if (offered.sourceChanged) return;
    offered.sourceChanged = true;
    host.showRecoveryPrompt({ sessionId: offered.sessionId, draft: offered.draft, sourceChanged: true });
  };

  // The document's draft is discarded together with its content (Close or
  // exit without saving): a prompt offering it has nothing left to restore.
  const clearRecovery = async (document: DocumentSession): Promise<void> => {
    // The draft is gone, so the same content must be writable again.
    host.recoveryDrafts.forget(document.id);
    hideRecoveryPrompt(document.id);
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    // A postponed draft of an earlier run is not this document's content.
    if (!postponedLocations.has(locationOf(scope) ?? "")) await deleteDraftAt(scope);
  };

  // The document's content is on disk, so this run's draft of it is
  // redundant. A draft of an earlier run that is still being offered, or
  // that the user postponed, is not this run's to delete.
  const clearSavedDraft = async (document: DocumentSession, scope: RecoveryScope | undefined): Promise<void> => {
    host.recoveryDrafts.forget(document.id);
    // Decided once the location has been read, ahead of any draft write
    // that is requested later.
    const deleted = afterRecoveryCheck(scope, async () => {
      if (!isEarlierRunDraftAt(scope)) await deleteDraftAt(scope);
    });
    // The save itself does not wait for a slow read.
    if (!pendingChecks.has(locationOf(scope) ?? "")) await deleted;
  };

  // Identical content is written once per draft location: editor models are
  // immutable, so an unchanged object means unchanged content.
  const writeRecoveryFor = async (document: DocumentSession, model: DocumentModel): Promise<void> => {
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (!scope) return;
    const location = JSON.stringify(scope);
    if (!host.recoveryDrafts.claim(document.id, model, location)) return;
    try {
      await afterRecoveryCheck(scope, async () => {
        markOwnLocation(scope);
        // From here on the file at this location is this run's draft; an
        // offered one lives on in the prompt only, a postponed one is gone.
        if (recoveryPrompt && isOfferedDraftAt(scope)) recoveryPrompt.onDisk = false;
        postponedLocations.delete(location);
        await host.writeRecoveryDraft(scope, createRecoveryDraft(document, model));
      });
    } catch (error) {
      host.recoveryDrafts.release(document.id, model);
      throw error;
    }
  };

  const writeRecovery = async (sessionId: string, model: DocumentModel): Promise<void> => {
    const document = host.getDocument(sessionId);
    if (document) await writeRecoveryFor(document, model);
  };

  const currentModel = (sessionId: string): DocumentModel | undefined =>
    host.getSnapshot(sessionId) ?? host.getDocument(sessionId)?.model;

  /**
   * Finishes a save, manual or automatic, that wrote `savedModel`. The user
   * can keep editing while the write runs, so the document is marked saved
   * and its draft is deleted only when the editor still holds exactly what
   * was written. The comparison is by model identity, which does not depend
   * on any editor's own change counters. Otherwise the newer content stays
   * dirty and keeps its draft; the next save persists it.
   * No await may separate the comparison from the store update and the draft
   * delete request, or an edit could slip in between.
   */
  const settleSave = async (
    document: DocumentSession,
    savedModel: DocumentModel,
    sourceModified: string | undefined,
    options: { savedPath?: string; draftNewerContent: boolean },
  ): Promise<boolean> => {
    const { savedPath } = options;
    const current = currentModel(document.id) ?? savedModel;
    // A draft of an earlier run that is still being offered was made
    // against the file as it was. Once this run saves content of its own,
    // restoring that draft must not overwrite the file any more, exactly as
    // when another program changed the file. Saving the content the
    // document was opened with changes nothing in that respect.
    const offered = recoveryPrompt?.sessionId === document.id ? recoveryPrompt : undefined;
    if (offered && (document.isDirty || offered.baseline !== savedModel)) markSourceChanged(offered);
    // The file still holds what the draft was made against, under a new
    // modification time.
    if (offered && !offered.sourceChanged && sourceModified) offered.sourceModified = sourceModified;
    const saved: DocumentSession = savedPath === undefined
      ? { ...document, sourceModified: sourceModified ?? document.sourceModified }
      : { ...document, mode: "standalone", filePath: normalizeDocumentPath(savedPath), sourceModified };
    completedSaves.set(document.id, { model: savedModel, mode: saved.mode, filePath: saved.filePath });
    const previousScope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    const savedScope = recoveryScopeForDocument(saved, host.getWorkspace()?.root);
    if (savedPath !== undefined) {
      // The file at the new path is this save's own. A draft found there is
      // either the one written below or belongs to a file that was just
      // replaced; neither is a crash leftover of this document. Marked
      // before the store learns the path, which is what triggers the check.
      if (locationOf(savedScope) !== locationOf(previousScope)) markOwnLocation(savedScope);
      host.dispatch({ type: "UPDATE_DOCUMENT_PATH", sessionId: document.id, filePath: savedPath, mode: "standalone" });
    }
    if (current === savedModel) {
      host.dispatch({ type: "MARK_DOCUMENT_SAVED", sessionId: document.id, sourceModified });
      await clearSavedDraft(document, previousScope);
      return true;
    }
    host.dispatch({ type: "SET_DOCUMENT_SOURCE_MODIFIED", sessionId: document.id, sourceModified });
    host.dispatch({ type: "MARK_DOCUMENT_DIRTY", sessionId: document.id });
    // An autosave leaves the existing draft alone: the editor's draft timer
    // wrote one while the save was in flight, and the next autosave follows.
    if (!options.draftNewerContent) return false;
    // A draft written before or during the save names the old path or the
    // replaced modification time and would not restore cleanly onto the
    // saved file. Write the newer content against what is on disk now.
    host.recoveryDrafts.forget(document.id);
    try {
      await writeRecoveryFor(saved, current);
    } catch (error) {
      // Keep whatever draft exists; it still holds content the file lacks.
      console.warn("Recovery draft could not be written after saving:", error);
      return false;
    }
    if (locationOf(previousScope) !== locationOf(savedScope) && !isEarlierRunDraftAt(previousScope)) await deleteDraftAt(previousScope);
    return false;
  };

  const isContentSaved = (sessionId: string): boolean => {
    const completed = completedSaves.get(sessionId);
    return Boolean(completed) && completed?.model === currentModel(sessionId);
  };

  const saveDocument = async (requested: DocumentSession, forceSaveAs = false): Promise<boolean> => {
    const sessionId = requested.id;
    const isBlocked = (document: DocumentSession) => !forceSaveAs && SAVE_BLOCKING_STATUSES.includes(document.status);
    // Manual saves share the per-document queue with autosave so two writes
    // of one document never overlap.
    const outcome = await host.saveQueue.run(sessionId, async (): Promise<boolean | "blocked"> => {
      // `requested` is what the caller saw before this save waited for
      // earlier ones. They may have given the document a path, renamed it or
      // found an external change, so the state is read again here.
      let document = host.getDocument(sessionId);
      if (!document) return false;
      const initialModel = host.getSnapshot(sessionId) ?? document.model;
      if (!initialModel || document.status === "legacy-protected" || document.status === "unsupported") return false;
      if (isBlocked(document)) return "blocked";
      const workspace = host.getWorkspace();
      // Edits made while an earlier save, the inspection or the save dialog
      // was pending belong to this save: snapshot right before writing.
      const snapshot = () => host.getSnapshot(sessionId) ?? initialModel;
      try {
        host.setSaving(true);
        if (!forceSaveAs && document.mode === "workspace" && workspace?.readOnly) {
          await host.notify("This Workspace is read-only. Use Save As to save the document elsewhere.", {
            title: "Read-only Workspace",
            kind: "warning",
          });
          return false;
        }
        if (!forceSaveAs && document.filePath) {
          if (!await host.inspectTarget(document)) return false;
          // The file watcher may have reported an external change while the
          // inspection ran; that report also moves the document's recorded
          // modification time, so the inspection alone would not notice.
          document = host.getDocument(sessionId);
          if (!document) return false;
          if (isBlocked(document)) return "blocked";
        }
        if (document.mode === "workspace" && workspace && document.filePath && !forceSaveAs) {
          const model = snapshot();
          const result = await host.saveWorkspaceDocument(workspace.root, document.filePath, model);
          host.saveQueue.recordOwnedWrite(sessionId, result.sourceModified);
          const settled = await settleSave(document, model, result.sourceModified, { draftNewerContent: true });
          if (!result.metadataError) host.dispatch({ type: "MARK_WORKSPACE_METADATA_EXISTS" });
          if (result.metadataError) {
            await host.notify(`The document was saved, but Workspace state could not be saved: ${result.metadataError}`, { title: "Workspace State Warning", kind: "warning" });
          }
          // The user may have edited during the awaits after the comparison.
          return settled && isContentSaved(sessionId);
        }
        let path = forceSaveAs ? "" : document.filePath;
        if (!path) path = await host.chooseSavePath(document.displayName || "Untitled.is", initialModel.type) ?? "";
        if (!path) return false;
        const model = snapshot();
        const inspection = await host.saveStandaloneDocument(document, model, path);
        // The record of an own write belongs to the path it was written to.
        if (normalizeDocumentPath(path) !== document.filePath) host.saveQueue.forget(sessionId);
        host.saveQueue.recordOwnedWrite(sessionId, inspection.modified);
        const settled = await settleSave(document, model, inspection.modified ?? undefined, { savedPath: path, draftNewerContent: true });
        try {
          await host.addRecentFile(path);
        } catch (error) {
          await host.notify(`The document was saved, but Recents could not be updated: ${error instanceof Error ? error.message : String(error)}`, {
            title: "Document Saved",
            kind: "warning",
          });
        }
        await host.refreshNavigation();
        // The user may have edited during the awaits after the comparison.
        return settled && isContentSaved(sessionId);
      } catch (cause) {
        // The save did not happen, so the draft is the only crash protection
        // for whatever the editor holds now.
        const current = currentModel(sessionId);
        if (current && host.getDocument(sessionId)?.isDirty) {
          void writeRecovery(sessionId, current).catch((error) => console.warn("Recovery draft could not be written after a failed save:", error));
        }
        await host.notify(`Failed to save file: ${cause instanceof Error ? cause.message : String(cause)}`, { title: "Save Error", kind: "error" });
        return false;
      } finally {
        host.setSaving(false);
      }
    });
    if (outcome.status !== "completed") return false;
    if (outcome.value === "blocked") {
      await host.notify("IdeaNote will not overwrite this file until the external change is resolved. Reload it or use Save As.", {
        title: "Resolve File Change",
        kind: "warning",
      });
      return false;
    }
    return outcome.value;
  };

  const autoSave = async (sessionId: string, model: DocumentModel): Promise<AutoSaveOutcome> => {
    // One save per document at a time. A request that is still waiting when a
    // newer one arrives is dropped, so slow saves do not pile up.
    const outcome = await host.saveQueue.run(sessionId, async (): Promise<AutoSaveOutcome> => {
      // Read the state after waiting for the previous save, not the snapshot
      // from when the autosave timer fired.
      const assertWritable = (): { document: DocumentSession; workspace: ReturnType<DocumentSaveFlowHost["getWorkspace"]> } => {
        const document = host.getDocument(sessionId);
        const workspace = host.getWorkspace();
        if (!document || !document.filePath || document.status !== "editable") {
          throw new Error("Auto-save requires an editable document with a saved path");
        }
        if (document.readOnly || (document.mode === "workspace" && (!workspace || workspace.readOnly))) {
          throw new Error("Auto-save paused because the file is not writable");
        }
        return { document, workspace };
      };
      if (!await host.inspectTarget(assertWritable().document)) {
        throw new Error("Auto-save paused because the file changed or is not writable");
      }
      // An external change reported while the inspection ran must stop the
      // save just like one reported before it.
      const { document, workspace } = assertWritable();
      // Write what the editor holds now. The model handed over when the
      // autosave timer fired may be older than what a manual save queued
      // ahead of this one has already written.
      const current = currentModel(sessionId) ?? model;
      const completed = completedSaves.get(sessionId);
      if (completed && completed.model === current && completed.mode === document.mode && completed.filePath === document.filePath) {
        // The last save of this file wrote exactly this content and the
        // inspection found the file untouched: nothing to write.
        return await settleSave(document, current, undefined, { draftNewerContent: false }) ? "saved" : "unsaved-edits";
      }
      host.setSaving(true);
      try {
        let sourceModified: string | undefined;
        if (document.mode === "workspace") {
          if (!workspace) throw new Error("Auto-save requires an open Workspace");
          const result = await host.saveWorkspaceDocument(workspace.root, document.filePath, current);
          sourceModified = result.sourceModified;
          if (!result.metadataError) host.dispatch({ type: "MARK_WORKSPACE_METADATA_EXISTS" });
          if (result.metadataError) console.warn(`Workspace metadata was not updated: ${result.metadataError}`);
        } else {
          const inspection = await host.saveStandaloneDocument(document, current);
          sourceModified = inspection.modified ?? undefined;
        }
        host.saveQueue.recordOwnedWrite(sessionId, sourceModified);
        return await settleSave(document, current, sourceModified, { draftNewerContent: false }) ? "saved" : "unsaved-edits";
      } finally {
        host.setSaving(false);
      }
    }, { coalescible: true });
    return outcome.status === "completed" ? outcome.value : "superseded";
  };

  const forgetBookkeeping = (sessionId: string): void => {
    host.saveQueue.forget(sessionId);
    host.recoveryDrafts.forget(sessionId);
    completedSaves.delete(sessionId);
  };

  const forgetDocument = (sessionId: string): void => {
    forgetBookkeeping(sessionId);
    hideRecoveryPrompt(sessionId);
  };

  const checkRecovery = async (document: DocumentSession): Promise<void> => {
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    const location = locationOf(scope);
    if (!scope || !location || checkedLocations.has(location)) return;
    checkedLocations.add(location);
    const check = (async (): Promise<void> => {
      let draft: RecoveryDraft | null | undefined;
      try {
        draft = await host.loadRecoveryDraft(scope);
      } catch (error) {
        console.warn("Recovery draft could not be loaded:", error);
        return;
      }
      if (!draft) return;
      // The location became this run's own while it was being read (a save
      // moved the document there).
      if (ownLocations.has(location)) return;
      const current = host.getDocument(document.id);
      if (!current || locationOf(recoveryScopeForDocument(current, host.getWorkspace()?.root)) !== location) return;
      const classification = classifyRecoveryDraft(draft, current);
      if (classification === "invalid") return;
      recoveryPrompt = {
        sessionId: current.id,
        draft,
        // A save of this run that finished while the draft was being read
        // put its content on the file, whatever a store that is one beat
        // behind still shows.
        sourceChanged: classification === "source-changed" || Boolean(host.saveQueue.ownedWrite(current.id)),
        scope,
        onDisk: true,
        baseline: currentModel(current.id),
        sourceModified: current.sourceModified,
      };
      host.showRecoveryPrompt({ sessionId: current.id, draft, sourceChanged: recoveryPrompt.sourceChanged });
    })();
    // Writes and deletes of this run at the location wait for the read.
    pendingChecks.set(location, check);
    try {
      await check;
    } finally {
      pendingChecks.delete(location);
    }
  };

  /**
   * Waits until the store shows `model` and the editor had a render to adopt
   * it. A save that takes its turn earlier would snapshot the editor's
   * previous content and write that.
   */
  const waitForAdoptedModel = async (sessionId: string, model: DocumentModel): Promise<void> => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const document = host.getDocument(sessionId);
      if (!document || document.model === model) break;
      await host.afterRender();
    }
    await host.afterRender();
  };

  // Whether the document shows that its file is no longer the one an offered
  // draft can be saved onto: a change by another program was reported, or
  // the file's modification time is neither the one the draft was offered
  // against nor the one this run's own last save left.
  const showsForeignSource = (document: DocumentSession, offeredModified: string | undefined): boolean => {
    if (document.readOnly || SAVE_BLOCKING_STATUSES.includes(document.status)) return true;
    if (!offeredModified || !document.sourceModified || document.sourceModified === offeredModified) return false;
    return document.sourceModified !== host.saveQueue.ownedWrite(document.id)?.modified;
  };

  const restoreRecovery = async (sessionId: string): Promise<boolean> => {
    if (recoveryPrompt?.sessionId !== sessionId) return false;
    // The user chose the draft as it is offered now; a save of this run
    // that is still running does not take that choice back. The draft
    // cannot be this run's own, so it is never an older copy of what this
    // run wrote, and after this run saved its own content it is restored
    // for Save As only.
    const { draft, sourceChanged, sourceModified } = recoveryPrompt;
    hideRecoveryPrompt(sessionId);
    return host.saveQueue.runExclusive([sessionId], async () => {
      const document = host.getDocument(sessionId);
      if (!document) return false;
      // What another program did to the file is judged now, when no save is
      // running, not when the draft was offered: a reported external change,
      // a Reload of a foreign version, or a rename that reset the status
      // must not end with the draft written over that file.
      let needsSaveAs = sourceChanged || showsForeignSource(document, sourceModified);
      host.dispatch({
        type: "SET_DOCUMENT_MODEL",
        sessionId,
        model: draft.model,
        status: needsSaveAs ? "conflict" : "editable",
        readOnly: false,
      });
      host.dispatch({ type: "MARK_DOCUMENT_DIRTY", sessionId });
      if (!needsSaveAs && document.filePath) {
        // A foreign write nobody reported yet. The document is dirty by
        // now, so a missing file keeps it open instead of closing it. A
        // failed inspection is left to the inspection of the next save.
        needsSaveAs = !await host.inspectTarget(document).catch((error) => {
          console.warn("The file could not be inspected before restoring a recovery draft:", error);
          return true;
        });
      }
      if (needsSaveAs) {
        host.dispatch({
          type: "SET_DOCUMENT_STATUS",
          sessionId,
          status: "conflict",
          message: "The recovery draft differs from the current or read-only source. Review it and use Save As to avoid overwriting the source.",
        });
      }
      await waitForAdoptedModel(sessionId, draft.model);
      return true;
    });
  };

  const discardRecovery = async (sessionId: string): Promise<void> => {
    if (recoveryPrompt?.sessionId !== sessionId) return;
    const { scope, onDisk } = recoveryPrompt;
    hideRecoveryPrompt(sessionId);
    // A newer draft of this run at the same place protects unsaved edits
    // and is not what the user discarded.
    if (onDisk) await deleteDraftAt(scope);
  };

  const postponeRecovery = (sessionId: string): void => {
    if (recoveryPrompt?.sessionId !== sessionId) return;
    const location = locationOf(recoveryPrompt.scope);
    if (recoveryPrompt.onDisk && location) postponedLocations.add(location);
    hideRecoveryPrompt(sessionId);
  };

  const reloadDocument = async (sessionId: string): Promise<void> => {
    const requested = host.getDocument(sessionId);
    if (!requested) return;
    let confirmed = false;
    if (requested.isDirty) {
      confirmed = await host.confirmReload();
      if (!confirmed) return;
    }
    // A save that is still writing finishes first. It may move the document
    // (Save As) or mark it saved, so the state is read again afterwards and
    // the reload applies to the file the document belongs to then. Saves
    // that are waiting run after the reloaded content is in the editor.
    await host.saveQueue.runExclusive([sessionId], async () => {
      const document = host.getDocument(sessionId);
      if (!document || !document.filePath) return;
      // Edits made while waiting are not discarded without asking.
      if (document.isDirty && !confirmed && !await host.confirmReload()) return;
      try {
        const opened = await host.readDocument(document);
        if (opened.status !== "editable" || !opened.model) return;
        if (!host.getDocument(sessionId)) return;
        host.dispatch({
          type: "SET_DOCUMENT_MODEL",
          sessionId,
          model: opened.model,
          status: opened.readOnly ? "read-only" : "editable",
          sourceModified: opened.sourceModified,
          readOnly: opened.readOnly,
        });
        host.dispatch({ type: "MARK_DOCUMENT_SAVED", sessionId, sourceModified: opened.sourceModified });
        forgetBookkeeping(sessionId);
        completedSaves.set(sessionId, { model: opened.model, mode: document.mode, filePath: document.filePath });
        if (recoveryPrompt?.sessionId === sessionId) {
          recoveryPrompt.baseline = opened.model;
          // The file that was read is not the one the draft was offered
          // against: another program wrote it.
          const offeredModified = recoveryPrompt.sourceModified;
          if (offeredModified && opened.sourceModified && opened.sourceModified !== offeredModified) markSourceChanged(recoveryPrompt);
        }
        await clearSavedDraft(document, recoveryScopeForDocument(document, host.getWorkspace()?.root));
        await waitForAdoptedModel(sessionId, opened.model);
      } catch (error) {
        await host.notify(`Failed to reload file: ${error instanceof Error ? error.message : String(error)}`, { title: "Reload Error", kind: "error" });
      }
    });
  };

  return {
    saveDocument, autoSave, writeRecovery, clearRecovery, forgetDocument, isContentSaved,
    checkRecovery, restoreRecovery, discardRecovery, postponeRecovery, reloadDocument,
  };
}
