import { useEffect, useRef, useState } from "react";
import type { DocumentModel } from "../types";
import { buildAutoSaveTriggerKey } from "../lib/autoSaveSignature";
import { runAutoSaveAttempt, shouldRetryAutoSave, type AutoSaveOutcome } from "../lib/autoSaveAttempt";

interface UseAutoSaveOptions {
  enabled: boolean;
  sessionId: string;
  filePath?: string;
  revision: number;
  isDirty: boolean;
  getModel: () => DocumentModel;
  /** Persists the document and reports whether it is saved now. */
  onSave: (model: DocumentModel) => Promise<AutoSaveOutcome>;
  onSaveError: (error: Error) => void;
  debounceMs?: number;
}

export function useAutoSave({
  enabled,
  sessionId,
  filePath,
  revision,
  isDirty,
  getModel,
  onSave,
  onSaveError,
  debounceMs = 2000,
}: UseAutoSaveOptions) {
  const callbacksRef = useRef({ getModel, onSave, onSaveError });
  callbacksRef.current = { getModel, onSave, onSaveError };
  const triggerKey = buildAutoSaveTriggerKey({ enabled, sessionId, filePath, revision, isDirty, debounceMs });
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!enabled || !filePath || !isDirty) return;
    let rescheduled = false;
    const timeout = window.setTimeout(() => {
      void runAutoSaveAttempt(() => callbacksRef.current).then((outcome) => {
        // A newer timer already covers the document when this effect re-ran.
        if (!rescheduled && shouldRetryAutoSave(outcome)) setRetry((value) => value + 1);
      });
    }, debounceMs);
    return () => {
      rescheduled = true;
      window.clearTimeout(timeout);
    };
  }, [debounceMs, enabled, filePath, isDirty, retry, triggerKey]);
}
