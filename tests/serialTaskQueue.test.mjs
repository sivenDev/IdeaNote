import test from 'node:test';
import assert from 'node:assert/strict';

import { createSerialTaskQueue } from '../src/lib/serialTaskQueue.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('tasks for one key run one at a time in submission order', async () => {
  const queue = createSerialTaskQueue();
  const events = [];
  const first = deferred();
  const a = queue.run('doc', async () => { events.push('a:start'); await first.promise; events.push('a:end'); return 'a'; });
  const b = queue.run('doc', async () => { events.push('b:start'); return 'b'; });
  const c = queue.run('doc', async () => { events.push('c:start'); return 'c'; });
  await tick();
  assert.deepEqual(events, ['a:start']);
  first.resolve();
  assert.deepEqual(await Promise.all([a, b, c]), ['a', 'b', 'c']);
  assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'c:start']);
});

test('a failed task rejects its caller and does not block the next task', async () => {
  const queue = createSerialTaskQueue();
  const failed = queue.run('doc', async () => { throw new Error('disk full'); });
  const next = queue.run('doc', async () => 'saved');
  await assert.rejects(failed, /disk full/);
  assert.equal(await next, 'saved');
});

test('different keys run in parallel and idle keys are released', async () => {
  const queue = createSerialTaskQueue();
  const gate = deferred();
  const events = [];
  const slow = queue.run('a', async () => { events.push('a:start'); await gate.promise; return 1; });
  const fast = queue.run('b', async () => { events.push('b:start'); return 2; });
  assert.equal(await fast, 2);
  assert.deepEqual(events, ['a:start', 'b:start']);
  await tick();
  assert.equal(queue.size(), 1);
  gate.resolve();
  await slow;
  await tick();
  assert.equal(queue.size(), 0);
});
