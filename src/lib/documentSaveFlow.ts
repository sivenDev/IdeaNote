import type { DocumentModel, DocumentSession } from "../types.ts";
import type { AppStoreAction } from "./appStoreReducer.ts";
import type { DocumentSaveQueue } from "./documentSaveQueue.ts";
import type { AutoSaveOutcome } from "./autoSaveAttempt.ts";
import type { RecoveryDraftTracker } from "./recoveryDraftPolicy.ts";
import { normalizeDocumentPath } from "./documentSession.ts";
import { createRecoveryDraft, recoveryScopeForDocument, type RecoveryDraft, type RecoveryScope } from "./recovery.ts";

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
  writeRecoveryDraft(scope: RecoveryScope, draft: RecoveryDraft): Promise<void>;
  deleteRecoveryDraft(scope: RecoveryScope): Promise<void>;
  notify(text: string, options: { title: string; kind: "warning" | "error" }): Promise<unknown>;
  addRecentFile(path: string): Promise<unknown>;
  refreshNavigation(): Promise<unknown>;
}

export interface DocumentSaveFlow {
  /**
   * Manual save, first save and Save As. Resolves `true` only when the file
   * holds the document's current content; edits made while the save was in
   * flight leave the document dirty and resolve `false`.
   */
  saveDocument(document: DocumentSession, forceSaveAs?: boolean): Promise<boolean>;
  /**
   * Autosave. Writes what the editor holds when the save's turn comes and
   * settles it like a manual save. `model` is only the fallback for a
   * document whose editor is no longer mounted.
   */
  autoSave(sessionId: string, model: DocumentModel): Promise<AutoSaveOutcome>;
  writeRecovery(sessionId: string, model: DocumentModel): Promise<void>;
  clearRecovery(document: DocumentSession): Promise<void>;
  /** Drops the per-document bookkeeping after a reload from disk or when the document closes. */
  forgetDocument(sessionId: string): void;
}

const SAVE_BLOCKING_STATUSES = ["external-change", "conflict", "missing", "read-only", "root-missing"];

interface CompletedSave {
  model: DocumentModel;
  mode: DocumentSession["mode"];
  filePath: string;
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
 */
export function createDocumentSaveFlow(host: DocumentSaveFlowHost): DocumentSaveFlow {
  // What the last successful save of each document wrote, and where.
  const completedSaves = new Map<string, CompletedSave>();

  const clearRecovery = async (document: DocumentSession): Promise<void> => {
    // The draft is gone, so the same content must be writable again.
    host.recoveryDrafts.forget(document.id);
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (scope) await host.deleteRecoveryDraft(scope).catch((error) => console.warn("Failed to clear recovery draft:", error));
  };

  // Identical content is written once per draft location: editor models are
  // immutable, so an unchanged object means unchanged content.
  const writeRecoveryFor = async (document: DocumentSession, model: DocumentModel): Promise<void> => {
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (!scope) return;
    const location = JSON.stringify(scope);
    if (!host.recoveryDrafts.claim(document.id, model, location)) return;
    try {
      await host.writeRecoveryDraft(scope, createRecoveryDraft(document, model));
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
    const saved: DocumentSession = savedPath === undefined
      ? { ...document, sourceModified: sourceModified ?? document.sourceModified }
      : { ...document, mode: "standalone", filePath: normalizeDocumentPath(savedPath), sourceModified };
    completedSaves.set(document.id, { model: savedModel, mode: saved.mode, filePath: saved.filePath });
    if (savedPath !== undefined) {
      host.dispatch({ type: "UPDATE_DOCUMENT_PATH", sessionId: document.id, filePath: savedPath, mode: "standalone" });
    }
    if (current === savedModel) {
      host.dispatch({ type: "MARK_DOCUMENT_SAVED", sessionId: document.id, sourceModified });
      await clearRecovery(document);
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
    const previousScope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    const savedScope = recoveryScopeForDocument(saved, host.getWorkspace()?.root);
    try {
      await writeRecoveryFor(saved, current);
    } catch (error) {
      // Keep whatever draft exists; it still holds content the file lacks.
      console.warn("Recovery draft could not be written after saving:", error);
      return false;
    }
    if (previousScope && JSON.stringify(previousScope) !== JSON.stringify(savedScope)) {
      await host.deleteRecoveryDraft(previousScope).catch((error) => console.warn("Failed to clear recovery draft:", error));
    }
    return false;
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
          return settled;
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
        return settled;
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

  const forgetDocument = (sessionId: string): void => {
    host.saveQueue.forget(sessionId);
    host.recoveryDrafts.forget(sessionId);
    completedSaves.delete(sessionId);
  };

  return { saveDocument, autoSave, writeRecovery, clearRecovery, forgetDocument };
}
