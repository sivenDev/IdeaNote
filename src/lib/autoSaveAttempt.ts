export interface AutoSaveAttemptCallbacks<TModel> {
  getModel: () => TModel;
  getEditVersion: () => number;
  /** Resolves `false` when the run did not persist the model (for example it was superseded). */
  onSave: (model: TModel) => Promise<boolean | void>;
  onSaveComplete: () => void;
  onSaveError: (error: Error) => void;
}

/**
 * One autosave run. The document is reported as saved only when the save
 * persisted the model, the trigger that scheduled the run is still current,
 * and no edit happened while the save was in flight.
 */
export async function runAutoSaveAttempt<TModel>(
  callbacks: () => AutoSaveAttemptCallbacks<TModel>,
  isTriggerCurrent: () => boolean,
): Promise<void> {
  try {
    const editVersion = callbacks().getEditVersion();
    const saved = await callbacks().onSave(callbacks().getModel());
    if (saved === false) return;
    if (isTriggerCurrent() && callbacks().getEditVersion() === editVersion) callbacks().onSaveComplete();
  } catch (cause) {
    callbacks().onSaveError(cause instanceof Error ? cause : new Error(String(cause)));
  }
}
