import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRecoveryDraftTracker,
  isAutoSaveImminent,
} from '../src/lib/recoveryDraftPolicy.ts';

test('autosave is imminent only when it is enabled and idle', () => {
  assert.equal(isAutoSaveImminent({ autoSaveEnabled: true, autoSaveInFlight: false }), true);
  // Conflict, read-only, unsaved/untitled documents and disabled autosave all
  // surface as autoSaveEnabled === false in the editor.
  assert.equal(isAutoSaveImminent({ autoSaveEnabled: false, autoSaveInFlight: false }), false);
  // A save already in flight cannot persist the newest edit soon.
  assert.equal(isAutoSaveImminent({ autoSaveEnabled: true, autoSaveInFlight: true }), false);
});

test('one pause writes one draft even when the timer fires again for the same content', () => {
  const tracker = createRecoveryDraftTracker();
  const model = { pages: [] };
  assert.equal(tracker.claim('s', model), true);
  // The flush of the first write bumps the document revision and re-arms the
  // timer; the model object is unchanged, so nothing is written again.
  assert.equal(tracker.claim('s', model), false);
  assert.equal(tracker.claim('s', model), false);
  const edited = { pages: [] };
  assert.equal(tracker.claim('s', edited), true);
});

test('drafts are tracked per document session', () => {
  const tracker = createRecoveryDraftTracker();
  const model = { pages: [] };
  assert.equal(tracker.claim('a', model), true);
  assert.equal(tracker.claim('b', model), true);
  assert.equal(tracker.claim('a', model), false);
});

test('a failed draft write is retried and a cleared draft can be rewritten', () => {
  const tracker = createRecoveryDraftTracker();
  const model = { pages: [] };
  assert.equal(tracker.claim('s', model), true);
  tracker.release('s', model);
  assert.equal(tracker.claim('s', model), true);
  // Releasing a model that is no longer the tracked one must not reopen it.
  const newer = { pages: [] };
  assert.equal(tracker.claim('s', newer), true);
  tracker.release('s', model);
  assert.equal(tracker.claim('s', newer), false);
});

test('forgetting a document lets the same content be written again after its draft was deleted', () => {
  const tracker = createRecoveryDraftTracker();
  const model = { pages: [] };
  assert.equal(tracker.claim('s', model), true);
  assert.equal(tracker.claim('s', model), false);
  tracker.forget('s');
  assert.equal(tracker.claim('s', model), true);
  tracker.forget('other');
  assert.equal(tracker.claim('s', model), false);
});

test('the same content is written again when the draft location changes', () => {
  const tracker = createRecoveryDraftTracker();
  const model = { pages: [] };
  assert.equal(tracker.claim('s', model, 'old/path'), true);
  assert.equal(tracker.claim('s', model, 'old/path'), false);
  // A renamed document: a restart looks for the draft under the new path.
  assert.equal(tracker.claim('s', model, 'new/path'), true);
  assert.equal(tracker.claim('s', model, 'new/path'), false);
});
