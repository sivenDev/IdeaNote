export type DocumentSaveOutcome<T> =
  | { status: "completed"; value: T }
  | { status: "superseded" };

export interface OwnedDocumentWrite {
  /** Modification time the application's last save left on disk. */
  modified: string;
  /** Modification time that save verified on disk before replacing it. */
  replaced?: string;
}

export interface DocumentSaveQueue {
  /**
   * Runs `task` after every earlier save of the same document has settled.
   * A `coalescible` request that is still waiting is superseded as soon as a
   * newer request for the document arrives; a running save never is.
   */
  run<T>(
    sessionId: string,
    task: () => Promise<T>,
    options?: { coalescible?: boolean },
  ): Promise<DocumentSaveOutcome<T>>;
  isBusy(sessionId: string): boolean;
  /** Records the disk modification time a pre-save inspection accepted. */
  noteVerifiedTarget(sessionId: string, modified?: string | null): void;
  /** Records the modification time produced by the application's own save. */
  recordOwnedWrite(sessionId: string, modified?: string | null): void;
  ownedWrite(sessionId: string): OwnedDocumentWrite | undefined;
  forget(sessionId: string): void;
}

interface WaitingSave {
  coalescible: boolean;
  superseded: boolean;
}

interface SaveLane {
  tail: Promise<void>;
  waiting: Set<WaitingSave>;
  pending: number;
}

/**
 * Serializes the inspect → write → record sequence per document so a slow
 * save can never overlap the next one, and remembers which disk modification
 * time is the application's own.
 */
export function createDocumentSaveQueue(): DocumentSaveQueue {
  const lanes = new Map<string, SaveLane>();
  const verified = new Map<string, string>();
  const owned = new Map<string, OwnedDocumentWrite>();

  return {
    run<T>(
      sessionId: string,
      task: () => Promise<T>,
      options: { coalescible?: boolean } = {},
    ): Promise<DocumentSaveOutcome<T>> {
      let lane = lanes.get(sessionId);
      if (!lane) {
        lane = { tail: Promise.resolve(), waiting: new Set(), pending: 0 };
        lanes.set(sessionId, lane);
      }
      const current = lane;
      for (const earlier of current.waiting) {
        if (earlier.coalescible) earlier.superseded = true;
      }
      const request: WaitingSave = { coalescible: Boolean(options.coalescible), superseded: false };
      // The head of an idle lane starts right away and can no longer be
      // superseded; only requests queued behind a running save can.
      if (current.pending > 0) current.waiting.add(request);
      current.pending += 1;
      const result = current.tail.then(async (): Promise<DocumentSaveOutcome<T>> => {
        current.waiting.delete(request);
        if (request.superseded) return { status: "superseded" };
        return { status: "completed", value: await task() };
      });
      current.tail = result.then(() => undefined, () => undefined).then(() => {
        current.pending -= 1;
        if (current.pending === 0 && lanes.get(sessionId) === current) lanes.delete(sessionId);
      });
      return result;
    },
    isBusy: (sessionId) => (lanes.get(sessionId)?.pending ?? 0) > 0,
    noteVerifiedTarget(sessionId, modified) {
      if (modified) verified.set(sessionId, modified);
      else verified.delete(sessionId);
    },
    recordOwnedWrite(sessionId, modified) {
      if (modified) owned.set(sessionId, { modified, replaced: verified.get(sessionId) });
      else owned.delete(sessionId);
      verified.delete(sessionId);
    },
    ownedWrite: (sessionId) => owned.get(sessionId),
    forget(sessionId) {
      verified.delete(sessionId);
      owned.delete(sessionId);
    },
  };
}
