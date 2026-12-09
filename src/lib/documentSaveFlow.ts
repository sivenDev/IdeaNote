import type { DocumentModel, DocumentSession } from "../types.ts";
import type { AppStoreAction } from "./appStoreReducer.ts";
import type { DocumentSaveQueue } from "./documentSaveQueue.ts";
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
  /** Resolves `false` when the request was superseded and nothing was written. */
  autoSave(sessionId: string, model: DocumentModel): Promise<boolean>;
  completeAutoSave(sessionId: string): Promise<void>;
  writeRecovery(sessionId: string, model: DocumentModel): Promise<void>;
  clearRecovery(document: DocumentSession): Promise<void>;
  /** Drops the per-document bookkeeping after a reload from disk or when the document closes. */
  forgetDocument(sessionId: string): void;
}

/**
 * The save and recovery-draft flow shared by manual save, Save As and
 * autosave. It is independent of React and of the desktop boundary so the
 * interleavings of saves, edits and drafts can be exercised directly.
 */
export function createDocumentSaveFlow(host: DocumentSaveFlowHost): DocumentSaveFlow {
  const pendingAutoSaveModified = new Map<string, string | undefined>();

  const clearRecovery = async (document: DocumentSession): Promise<void> => {
    // The draft is gone, so the same content must be writable again.
    host.recoveryDrafts.forget(document.id);
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (scope) await host.deleteRecoveryDraft(scope).catch((error) => console.warn("Failed to clear recovery draft:", error));
  };

  // Identical content is written once: editor models are immutable, so an
  // unchanged object means unchanged content.
  const writeRecoveryFor = async (document: DocumentSession, model: DocumentModel): Promise<void> => {
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (!scope) return;
    if (!host.recoveryDrafts.claim(document.id, model)) return;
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
   * Finishes a manual save that wrote `savedModel`. The user can keep editing
   * while the write runs, so the document is marked saved and its draft is
   * deleted only when the editor still holds exactly what was written.
   * Otherwise the newer edits stay dirty and get a draft that matches the
   * file now on disk; the next autosave or manual save persists them.
   * No await may separate the comparison from the store update and the draft
   * delete request, or an edit could slip in between.
   */
  const settleManualSave = async (
    document: DocumentSession,
    savedModel: DocumentModel,
    sourceModified: string | undefined,
    savedPath?: string,
  ): Promise<boolean> => {
    const current = currentModel(document.id) ?? savedModel;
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
    const saved: DocumentSession = savedPath === undefined
      ? { ...document, sourceModified: sourceModified ?? document.sourceModified }
      : { ...document, mode: "standalone", filePath: normalizeDocumentPath(savedPath), sourceModified };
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

  const saveDocument = async (document: DocumentSession, forceSaveAs = false): Promise<boolean> => {
    const initialModel = host.getSnapshot(document.id) ?? document.model;
    if (!initialModel || document.status === "legacy-protected" || document.status === "unsupported") return false;
    if (!forceSaveAs && ["external-change", "conflict", "missing", "read-only", "root-missing"].includes(document.status)) {
      await host.notify("IdeaNote will not overwrite this file until the external change is resolved. Reload it or use Save As.", {
        title: "Resolve File Change",
        kind: "warning",
      });
      return false;
    }
    // Manual saves share the per-document queue with autosave so two writes
    // of one document never overlap.
    const outcome = await host.saveQueue.run(document.id, async () => {
      // Snapshot again after waiting so edits made during an earlier save
      // are part of this one.
      const model = host.getSnapshot(document.id) ?? initialModel;
      const workspace = host.getWorkspace();
      try {
        host.setSaving(true);
        if (!forceSaveAs && document.mode === "workspace" && workspace?.readOnly) {
          await host.notify("This Workspace is read-only. Use Save As to save the document elsewhere.", {
            title: "Read-only Workspace",
            kind: "warning",
          });
          return false;
        }
        if (!forceSaveAs && document.filePath && !await host.inspectTarget(document)) return false;
        if (document.mode === "workspace" && workspace && document.filePath && !forceSaveAs) {
          const result = await host.saveWorkspaceDocument(workspace.root, document.filePath, model);
          host.saveQueue.recordOwnedWrite(document.id, result.sourceModified);
          const settled = await settleManualSave(document, model, result.sourceModified);
          if (!result.metadataError) host.dispatch({ type: "MARK_WORKSPACE_METADATA_EXISTS" });
          if (result.metadataError) {
            await host.notify(`The document was saved, but Workspace state could not be saved: ${result.metadataError}`, { title: "Workspace State Warning", kind: "warning" });
          }
          return settled;
        }
        let path = forceSaveAs ? "" : document.filePath;
        if (!path) path = await host.chooseSavePath(document.displayName || "Untitled.is", model.type) ?? "";
        if (!path) return false;
        const inspection = await host.saveStandaloneDocument(document, model, path);
        // The record of an own write belongs to the path it was written to.
        if (normalizeDocumentPath(path) !== document.filePath) host.saveQueue.forget(document.id);
        host.saveQueue.recordOwnedWrite(document.id, inspection.modified);
        const settled = await settleManualSave(document, model, inspection.modified ?? undefined, path);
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
        const current = currentModel(document.id);
        if (current && host.getDocument(document.id)?.isDirty) {
          void writeRecovery(document.id, current).catch((error) => console.warn("Recovery draft could not be written after a failed save:", error));
        }
        await host.notify(`Failed to save file: ${cause instanceof Error ? cause.message : String(cause)}`, { title: "Save Error", kind: "error" });
        return false;
      } finally {
        host.setSaving(false);
      }
    });
    return outcome.status === "completed" && outcome.value;
  };

  const autoSave = async (sessionId: string, model: DocumentModel): Promise<boolean> => {
    // One save per document at a time. A request that is still waiting when a
    // newer one arrives is dropped, so slow saves do not pile up.
    const outcome = await host.saveQueue.run(sessionId, async () => {
      // Read the state after waiting for the previous save, not the snapshot
      // from when the autosave timer fired.
      const document = host.getDocument(sessionId);
      const workspace = host.getWorkspace();
      if (!document || !document.filePath || document.status !== "editable") {
        throw new Error("Auto-save requires an editable document with a saved path");
      }
      if (document.readOnly || (document.mode === "workspace" && (!workspace || workspace.readOnly))) {
        throw new Error("Auto-save paused because the file is not writable");
      }
      if (!await host.inspectTarget(document)) {
        throw new Error("Auto-save paused because the file changed or is not writable");
      }
      host.setSaving(true);
      try {
        let sourceModified: string | undefined;
        if (document.mode === "workspace") {
          if (!workspace) throw new Error("Auto-save requires an open Workspace");
          const result = await host.saveWorkspaceDocument(workspace.root, document.filePath, model);
          sourceModified = result.sourceModified;
          if (!result.metadataError) host.dispatch({ type: "MARK_WORKSPACE_METADATA_EXISTS" });
          if (result.metadataError) console.warn(`Workspace metadata was not updated: ${result.metadataError}`);
        } else {
          const inspection = await host.saveStandaloneDocument(document, model);
          sourceModified = inspection.modified ?? undefined;
        }
        host.saveQueue.recordOwnedWrite(sessionId, sourceModified);
        pendingAutoSaveModified.set(sessionId, sourceModified);
        host.dispatch({ type: "SET_DOCUMENT_SOURCE_MODIFIED", sessionId, sourceModified });
      } finally {
        host.setSaving(false);
      }
    }, { coalescible: true });
    return outcome.status === "completed";
  };

  const completeAutoSave = async (sessionId: string): Promise<void> => {
    const document = host.getDocument(sessionId);
    // The caller has just verified that no edit happened during the save;
    // update the store before the first await so that stays true.
    host.dispatch({
      type: "MARK_DOCUMENT_SAVED",
      sessionId,
      sourceModified: pendingAutoSaveModified.get(sessionId),
    });
    pendingAutoSaveModified.delete(sessionId);
    if (document) await clearRecovery(document);
  };

  const forgetDocument = (sessionId: string): void => {
    host.saveQueue.forget(sessionId);
    host.recoveryDrafts.forget(sessionId);
    pendingAutoSaveModified.delete(sessionId);
  };

  return { saveDocument, autoSave, completeAutoSave, writeRecovery, clearRecovery, forgetDocument };
}
