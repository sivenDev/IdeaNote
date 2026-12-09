import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/components/EditorLayout.tsx', import.meta.url), 'utf8');
// The save flow itself lives in documentSaveFlow.ts; its behavior is covered
// by tests/documentSaveFlow.test.mjs. These checks only pin the wiring.
const flow = await readFile(new URL('../src/lib/documentSaveFlow.ts', import.meta.url), 'utf8');
const autoSaveFlow = flow.match(/const autoSave = async \([\s\S]*?\n  \};\n/)?.[0] ?? '';
const manualSaveFlow = flow.match(/const saveDocument = async \([\s\S]*?\n  \};\n/)?.[0] ?? '';

test('standalone autosave uses target inspection, the standalone writer, and stable completion metadata', () => {
  assert.match(autoSaveFlow, /if \(!document \|\| !document\.filePath \|\| document\.status !== "editable"\)/);
  assert.match(autoSaveFlow, /await host\.inspectTarget\(assertWritable\(\)\.document\)/);
  assert.match(autoSaveFlow, /document\.mode === "workspace"/);
  assert.match(autoSaveFlow, /host\.saveStandaloneDocument\(document, current\)/);
  assert.match(autoSaveFlow, /settleSave\(document, current, sourceModified, \{ draftNewerContent: false \}\)/, 'autosave is settled by the same rule as a manual save');
  assert.match(flow, /SET_DOCUMENT_SOURCE_MODIFIED/);
  assert.doesNotMatch(autoSaveFlow, /document\.mode !== "workspace"/);
  assert.match(source, /inspectTarget: \(document\) => saveFlowCollaborators\.current\.inspectDocumentTarget\(document\)/);
});

test('manual and automatic standalone saves share application-owned write tracking', () => {
  assert.match(source, /const saveStandaloneDocumentWithTracking = useCallback/);
  assert.match(source, /standaloneWriteGeneration/);
  assert.match(source, /standaloneWritesInProgress/);
  assert.match(source, /standaloneExpectedModified/);
  assert.match(source, /isApplicationOwnedStandaloneInspection/);

  assert.match(source, /saveStandaloneDocument: saveStandaloneDocumentWithTracking,/, 'manual and autosave calls should share one boundary');
  assert.equal((flow.match(/host\.saveStandaloneDocument\(/g) ?? []).length, 2);
  assert.doesNotMatch(source.replace(/const saveStandaloneDocumentWithTracking = useCallback[\s\S]*?\n  \}, \[\]\);/, ''), /saveStandaloneDocument\(/);
});

test('saves of one document are serialized and inspect against the freshest state and own writes', () => {
  const inspect = source.match(/const inspectDocumentTarget = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? '';

  assert.match(source, /createDocumentSaveQueue\(\)/);
  assert.match(autoSaveFlow, /host\.saveQueue\.run\(sessionId, async \(\): Promise<AutoSaveOutcome> => \{[\s\S]*\}, \{ coalescible: true \}\)/);
  assert.match(autoSaveFlow, /host\.getDocument\(sessionId\)/);
  assert.match(source, /getDocument: \(sessionId\) => latestDocuments\.current\.find/);
  assert.match(autoSaveFlow, /host\.saveQueue\.recordOwnedWrite\(sessionId, sourceModified\)/);
  assert.match(autoSaveFlow, /return outcome\.status === "completed" \? outcome\.value : "superseded"/);
  assert.match(manualSaveFlow, /host\.saveQueue\.run\(sessionId, async \(\): Promise<boolean \| "blocked"> => \{/);
  assert.match(manualSaveFlow, /host\.saveQueue\.recordOwnedWrite\(sessionId, /);
  assert.match(inspect, /latestDocuments\.current\.find/);
  assert.match(inspect, /classifySaveTargetInspection\(current, inspection, saveQueue\.ownedWrite\(document\.id\)\)/);
  assert.match(inspect, /saveQueue\.noteVerifiedTarget\(document\.id, /);
  assert.doesNotMatch(inspect, /classifyInspectedDocument\(document, inspection\)/);
});

test('the autosave hook reports the outcome of a run and retries one that left the document dirty', async () => {
  const hook = await readFile(new URL('../src/hooks/useAutoSave.ts', import.meta.url), 'utf8');
  assert.match(hook, /onSave: \(model: DocumentModel\) => Promise<AutoSaveOutcome>/);
  assert.match(hook, /runAutoSaveAttempt\(\(\) => callbacksRef\.current\)\.then\(\(outcome\) => \{/);
  assert.match(hook, /if \(!rescheduled && shouldRetryAutoSave\(outcome\)\) setRetry\(/);
  assert.match(hook, /\}, \[debounceMs, enabled, filePath, isDirty, retry, triggerKey\]\);/);
  assert.doesNotMatch(hook, /onSaveComplete|getEditVersion/, 'whether a run saved the document is decided by the save flow, not by editor counters');
});

test('renaming, moving, and trashing an open document wait for its saves', () => {
  assert.match(source, /const withWorkspaceEntrySavesSettled = useCallback\([\s\S]*?saveQueue\.runExclusive\(affected, operation\)/);
  for (const handler of ['handleRename', 'handleMove', 'handleTrash']) {
    const body = source.match(new RegExp(`const ${handler} = useCallback\\(async [\\s\\S]*?\\n  \\}, \\[[^\\]]*\\]\\);`))?.[0] ?? '';
    assert.match(body, /await withWorkspaceEntrySavesSettled\(/, `${handler} must hold the save lane`);
  }
  const renameRecent = source.match(/const handleRenameRecent = useCallback\(async [\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? '';
  assert.match(renameRecent, /saveQueue\.runExclusive\(openDocument \? \[openDocument\.id\] : \[\], async \(\) => \{/);
});
