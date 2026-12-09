/**
 * Autosave makes a recovery draft redundant only when it will persist the
 * same edit within its debounce: it must be enabled for the document (saved
 * path, editable, not read-only) and no save of the document, manual or
 * automatic, may still be in flight (autosave queues behind it). In every other case the draft is the only crash protection.
 */
export function isAutoSaveImminent(input: { autoSaveEnabled: boolean; autoSaveInFlight: boolean }): boolean {
  return input.autoSaveEnabled && !input.autoSaveInFlight;
}

export interface RecoveryDraftTracker {
  /** Returns true when `model` has not been written as a draft yet and claims it. */
  claim(sessionId: string, model: object): boolean;
  /** Gives a claim back after a failed write so the next attempt retries it. */
  release(sessionId: string, model: object): void;
  /** Forgets the document's claim once its draft was deleted, so the same content can be written again. */
  forget(sessionId: string): void;
}

/**
 * Deduplicates recovery drafts by document-model identity. Editor models are
 * immutable, so an unchanged object means unchanged content and a second
 * draft would rewrite the same bytes.
 */
export function createRecoveryDraftTracker(): RecoveryDraftTracker {
  const written = new Map<string, object>();
  return {
    claim(sessionId, model) {
      if (written.get(sessionId) === model) return false;
      written.set(sessionId, model);
      return true;
    },
    release(sessionId, model) {
      if (written.get(sessionId) === model) written.delete(sessionId);
    },
    forget(sessionId) {
      written.delete(sessionId);
    },
  };
}
