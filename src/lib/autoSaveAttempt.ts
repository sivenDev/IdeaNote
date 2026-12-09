/**
 * How one autosave run ended.
 * - `saved`: the file holds what the editor holds.
 * - `unsaved-edits`: a write happened, but the document changed meanwhile and is still dirty.
 * - `superseded`: a newer save request replaced this one before it wrote anything.
 */
export type AutoSaveOutcome = "saved" | "unsaved-edits" | "superseded";

export interface AutoSaveAttemptCallbacks<TModel> {
  getModel: () => TModel;
  /** Persists the document and decides whether it is saved now. */
  onSave: (model: TModel) => Promise<AutoSaveOutcome>;
  onSaveError: (error: Error) => void;
}

/**
 * One autosave run. Whether the document counts as saved is decided by the
 * save itself, which compares what it wrote with what the editor holds when
 * the write finishes; this function only reports the result.
 */
export async function runAutoSaveAttempt<TModel>(
  callbacks: () => AutoSaveAttemptCallbacks<TModel>,
): Promise<AutoSaveOutcome | "failed"> {
  try {
    return await callbacks().onSave(callbacks().getModel());
  } catch (cause) {
    callbacks().onSaveError(cause instanceof Error ? cause : new Error(String(cause)));
    return "failed";
  }
}

/**
 * A run that left the document dirty must be followed by another one. An
 * edit normally schedules it by changing the autosave trigger, but a change
 * that does not touch the trigger, or a superseding save that then wrote
 * nothing, would leave the document unsaved until the next edit. A failed
 * run is not retried: the same failure would repeat every debounce.
 */
export function shouldRetryAutoSave(outcome: AutoSaveOutcome | "failed"): boolean {
  return outcome === "unsaved-edits" || outcome === "superseded";
}
