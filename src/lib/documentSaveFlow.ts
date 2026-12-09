import type { DocumentModel, DocumentSession } from "../types.ts";
import type { AppStoreAction } from "./appStoreReducer.ts";
import type { DocumentSaveQueue } from "./documentSaveQueue.ts";
import type { RecoveryDraftTracker } from "./recoveryDraftPolicy.ts";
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
  /** Manual save, first save and Save As. Resolves `true` when the document was saved. */
  saveDocument(document: DocumentSession, forceSaveAs?: boolean): Promise<boolean>;
  /** Resolves `false` when the request was superseded and nothing was written. */
  autoSave(sessionId: string, model: DocumentModel): Promise<boolean>;
  completeAutoSave(sessionId: string): Promise<void>;
  writeRecovery(sessionId: string, model: DocumentModel): Promise<void>;
  clearRecovery(document: DocumentSession): Promise<void>;
}

/**
 * The save and recovery-draft flow shared by manual save, Save As and
 * autosave. It is independent of React and of the desktop boundary so the
 * interleavings of saves, edits and drafts can be exercised directly.
 */
export function createDocumentSaveFlow(host: DocumentSaveFlowHost): DocumentSaveFlow {
  const pendingAutoSaveModified = new Map<string, string | undefined>();

  const clearRecovery = async (document: DocumentSession): Promise<void> => {
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (scope) await host.deleteRecoveryDraft(scope).catch((error) => console.warn("Failed to clear recovery draft:", error));
  };

  // Identical content is written once: editor models are immutable, so an
  // unchanged object means unchanged content.
  const writeRecovery = async (sessionId: string, model: DocumentModel): Promise<void> => {
    const document = host.getDocument(sessionId);
    if (!document) return;
    const scope = recoveryScopeForDocument(document, host.getWorkspace()?.root);
    if (!scope) return;
    if (!host.recoveryDrafts.claim(sessionId, model)) return;
    try {
      await host.writeRecoveryDraft(scope, createRecoveryDraft(document, model));
    } catch (error) {
      host.recoveryDrafts.release(sessionId, model);
      throw error;
    }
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
          host.dispatch({ type: "MARK_DOCUMENT_SAVED", sessionId: document.id, sourceModified: result.sourceModified });
          await clearRecovery(document);
          if (!result.metadataError) host.dispatch({ type: "MARK_WORKSPACE_METADATA_EXISTS" });
          if (result.metadataError) {
            await host.notify(`The document was saved, but Workspace state could not be saved: ${result.metadataError}`, { title: "Workspace State Warning", kind: "warning" });
          }
          return true;
        }
        let path = forceSaveAs ? "" : document.filePath;
        if (!path) path = await host.chooseSavePath(document.displayName || "Untitled.is", model.type) ?? "";
        if (!path) return false;
        const inspection = await host.saveStandaloneDocument(document, model, path);
        host.saveQueue.recordOwnedWrite(document.id, inspection.modified);
        await clearRecovery(document);
        host.dispatch({ type: "UPDATE_DOCUMENT_PATH", sessionId: document.id, filePath: path, mode: "standalone" });
        host.dispatch({ type: "MARK_DOCUMENT_SAVED", sessionId: document.id, sourceModified: inspection.modified ?? undefined });
        try {
          await host.addRecentFile(path);
        } catch (error) {
          await host.notify(`The document was saved, but Recents could not be updated: ${error instanceof Error ? error.message : String(error)}`, {
            title: "Document Saved",
            kind: "warning",
          });
        }
        await host.refreshNavigation();
        return true;
      } catch (cause) {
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
    if (document) await clearRecovery(document);
    host.dispatch({
      type: "MARK_DOCUMENT_SAVED",
      sessionId,
      sourceModified: pendingAutoSaveModified.get(sessionId),
    });
    pendingAutoSaveModified.delete(sessionId);
  };

  return { saveDocument, autoSave, completeAutoSave, writeRecovery, clearRecovery };
}
