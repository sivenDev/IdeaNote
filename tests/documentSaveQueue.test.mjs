import test from 'node:test';
import assert from 'node:assert/strict';

import { createDocumentSaveQueue } from '../src/lib/documentSaveQueue.ts';
import { classifySaveTargetInspection } from '../src/lib/externalFileChanges.ts';

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('saves of one document never overlap and keep their order', async () => {
  const saveQueue = createDocumentSaveQueue();
  const gate = deferred();
  const events = [];
  const first = saveQueue.run('s', async () => { events.push('1:start'); await gate.promise; events.push('1:end'); return 1; });
  const second = saveQueue.run('s', async () => { events.push('2:start'); return 2; });
  const other = saveQueue.run('other', async () => { events.push('other'); return 3; });
  await tick();
  assert.deepEqual(events, ['1:start', 'other']);
  assert.equal(saveQueue.isBusy('s'), true);
  gate.resolve();
  assert.deepEqual(await first, { status: 'completed', value: 1 });
  assert.deepEqual(await second, { status: 'completed', value: 2 });
  assert.deepEqual(await other, { status: 'completed', value: 3 });
  assert.deepEqual(events, ['1:start', 'other', '1:end', '2:start']);
  await tick();
  assert.equal(saveQueue.isBusy('s'), false);
});

test('a queued autosave is superseded by a newer request, a running save never is', async () => {
  const saveQueue = createDocumentSaveQueue();
  const gate = deferred();
  const ran = [];
  const running = saveQueue.run('s', async () => { ran.push('running'); await gate.promise; }, { coalescible: true });
  const stale = saveQueue.run('s', async () => { ran.push('stale'); }, { coalescible: true });
  const manual = saveQueue.run('s', async () => { ran.push('manual'); });
  const newest = saveQueue.run('s', async () => { ran.push('newest'); }, { coalescible: true });
  gate.resolve();
  assert.equal((await running).status, 'completed');
  assert.deepEqual(await stale, { status: 'superseded' });
  assert.equal((await manual).status, 'completed');
  assert.equal((await newest).status, 'completed');
  assert.deepEqual(ran, ['running', 'manual', 'newest']);
});

test('a failed save rejects its caller and the queue continues', async () => {
  const saveQueue = createDocumentSaveQueue();
  const failed = saveQueue.run('s', async () => { throw new Error('read-only'); });
  const next = saveQueue.run('s', async () => 'ok');
  await assert.rejects(failed, /read-only/);
  assert.deepEqual(await next, { status: 'completed', value: 'ok' });
});

test('own-write tracking remembers what was verified and what replaced it', () => {
  const saveQueue = createDocumentSaveQueue();
  assert.equal(saveQueue.ownedWrite('s'), undefined);
  saveQueue.noteVerifiedTarget('s', 'm0');
  saveQueue.recordOwnedWrite('s', 'm1');
  assert.deepEqual(saveQueue.ownedWrite('s'), { modified: 'm1', replaced: 'm0' });
  saveQueue.recordOwnedWrite('s', undefined);
  assert.equal(saveQueue.ownedWrite('s'), undefined);
  saveQueue.recordOwnedWrite('s', 'm2');
  saveQueue.forget('s');
  assert.equal(saveQueue.ownedWrite('s'), undefined);
});

// A disk whose save takes time, plus a store whose document snapshot lags
// behind (React has not rendered the new sourceModified yet). This is the
// shape of the reported false conflict: the second autosave inspects the
// target while holding a snapshot from before the first save finished.
function createHarness() {
  const saveQueue = createDocumentSaveQueue();
  const disk = { modified: 'm0', content: 'v0', writes: 0 };
  const store = { status: 'editable', isDirty: true, sourceModified: 'm0', mode: 'standalone', filePath: '/doc.is' };
  const conflicts = [];
  let saveGate;
  const autoSave = (content) => saveQueue.run('s', async () => {
    const inspection = { exists: true, readOnly: false, modified: disk.modified };
    const decision = classifySaveTargetInspection(store, inspection, saveQueue.ownedWrite('s'));
    if (decision.kind !== 'none') {
      conflicts.push(decision);
      store.status = decision.status ?? decision.kind;
      throw new Error('Auto-save paused because the file changed or is not writable');
    }
    saveQueue.noteVerifiedTarget('s', inspection.modified);
    if (saveGate) await saveGate.promise;
    disk.writes += 1;
    disk.content = content;
    disk.modified = `m${disk.writes}`;
    saveQueue.recordOwnedWrite('s', disk.modified);
    return disk.modified;
  }, { coalescible: true });
  return {
    saveQueue, disk, store, conflicts, autoSave,
    holdSaves() { saveGate = deferred(); return saveGate; },
    releaseSaves() { saveGate = undefined; },
  };
}

test('editing during a slow save does not raise a conflict and autosave keeps working', async () => {
  const harness = createHarness();
  const gate = harness.holdSaves();
  const first = harness.autoSave('v1');
  await tick();
  // The user keeps editing while the first save is in flight; two more
  // autosave timers fire. The store snapshot is never refreshed.
  const second = harness.autoSave('v2');
  const third = harness.autoSave('v3');
  harness.releaseSaves();
  gate.resolve();
  assert.equal((await first).status, 'completed');
  assert.deepEqual(await second, { status: 'superseded' });
  assert.deepEqual(await third, { status: 'completed', value: 'm2' });
  assert.deepEqual(harness.conflicts, []);
  assert.equal(harness.disk.content, 'v3');
  assert.equal(harness.disk.writes, 2);

  // Still no conflict once the store catches up, and later saves continue.
  harness.store.sourceModified = 'm2';
  assert.equal((await harness.autoSave('v4')).status, 'completed');
  assert.equal(harness.disk.content, 'v4');
  assert.deepEqual(harness.conflicts, []);
});

test('a real external modification is still blocked and never overwritten', async () => {
  const harness = createHarness();
  assert.equal((await harness.autoSave('v1')).status, 'completed');

  // Another program rewrites the file after our save, while the store
  // snapshot still lags behind our own write.
  harness.disk.modified = 'external';
  harness.disk.content = 'external-content';
  await assert.rejects(harness.autoSave('v2'), /Auto-save paused/);
  assert.equal(harness.conflicts.length, 1);
  assert.equal(harness.conflicts[0].kind, 'modified');
  assert.equal(harness.conflicts[0].status, 'conflict');
  assert.equal(harness.disk.content, 'external-content');
  assert.equal(harness.disk.writes, 1);
});
