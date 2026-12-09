import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (relative) => readFile(new URL(`../${relative}`, import.meta.url), 'utf8');
const commands = await read('src-tauri/src/commands.rs');
const recovery = await read('src-tauri/src/recovery.rs');
const native = await read('src-tauri/src/lib.rs');
const boundary = await read('src/lib/tauriCommands.ts');

function commandSource(source, name) {
  const match = new RegExp(`#\\[(?:tauri::)?command\\]\\s*pub (async )?fn ${name}\\b[\\s\\S]*?\\n}\\n`).exec(source);
  assert.ok(match, `${name} must be a Tauri command`);
  return { isAsync: Boolean(match[1]), body: match[0] };
}

test('document and recovery writes run off the native main thread through the persistence queue', () => {
  for (const [source, name] of [
    [commands, 'save_file'],
    [commands, 'save_workspace_document'],
    [recovery, 'write_recovery_draft'],
    [recovery, 'delete_recovery_draft'],
  ]) {
    const command = commandSource(source, name);
    assert.equal(command.isAsync, true, `${name} must be async so it does not run on the main thread`);
    assert.match(command.body, /queue\s*\.run\(/, `${name} must run through the keyed persistence queue`);
  }
});

test('document and recovery reads run on blocking workers', () => {
  for (const [source, name] of [
    [commands, 'open_file'],
    [commands, 'open_workspace_document'],
    [recovery, 'load_recovery_draft'],
  ]) {
    const command = commandSource(source, name);
    assert.equal(command.isAsync, true, `${name} must be async so it does not run on the main thread`);
    assert.match(command.body, /run_blocking\(/, `${name} must run on a blocking worker`);
  }
});

test('path-changing commands wait for in-flight writes and exit drains the queue', () => {
  for (const name of [
    'rename_standalone_path',
    'rename_workspace_root',
    'rename_workspace_entry',
    'move_workspace_entry',
    'trash_workspace_entry',
  ]) {
    assert.match(commandSource(commands, name).body, /queue\s*\.exclusive\(/, `${name} must exclude in-flight writes`);
  }
  assert.match(native, /\.manage\(persistence_queue::PersistenceQueue::default\(\)\)/);
  assert.match(native, /RunEvent::Exit[\s\S]*?PersistenceQueue[\s\S]*?\.drain\(\)/);
});

test('the frontend never issues overlapping invokes for one save path or recovery scope', () => {
  const body = (name) => new RegExp(`export async function ${name}\\([\\s\\S]*?\\n}\\n`).exec(boundary)?.[0] ?? '';
  for (const name of ['saveWorkspaceDocument', 'saveStandaloneDocument']) {
    assert.match(body(name), /persistenceQueue\.run\(documentQueueKey\(/, `${name} must queue per document path`);
  }
  for (const name of ['writeRecoveryDraft', 'deleteRecoveryDraft']) {
    assert.match(body(name), /persistenceQueue\.run\(recoveryQueueKey\(scope\)/, `${name} must queue per recovery scope`);
  }
});
