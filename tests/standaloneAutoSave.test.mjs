import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/components/EditorLayout.tsx', import.meta.url), 'utf8');

test('standalone autosave uses target inspection, the standalone writer, and stable completion metadata', () => {
  const handler = source.match(/const handleAutoSave = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? '';

  assert.match(handler, /if \(!document \|\| !document\.filePath \|\| document\.status !== "editable"\)/);
  assert.match(handler, /await inspectDocumentTarget\(document\)/);
  assert.match(handler, /document\.mode === "workspace"/);
  assert.match(handler, /saveStandaloneDocumentWithTracking\(document, model\)/);
  assert.match(handler, /pendingAutoSaveModified\.current\.set\(sessionId, sourceModified\)/);
  assert.match(handler, /SET_DOCUMENT_SOURCE_MODIFIED/);
  assert.doesNotMatch(handler, /document\.mode !== "workspace"/);
});

test('manual and automatic standalone saves share application-owned write tracking', () => {
  assert.match(source, /const saveStandaloneDocumentWithTracking = useCallback/);
  assert.match(source, /standaloneWriteGeneration/);
  assert.match(source, /standaloneWritesInProgress/);
  assert.match(source, /standaloneExpectedModified/);
  assert.match(source, /isApplicationOwnedStandaloneInspection/);

  const calls = source.match(/saveStandaloneDocumentWithTracking\(/g) ?? [];
  assert.equal(calls.length, 2, 'manual and autosave calls should share one boundary');
});

test('saves of one document are serialized and inspect against the freshest state and own writes', () => {
  const autoSave = source.match(/const handleAutoSave = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? '';
  const manualSave = source.match(/const saveDocument = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? '';
  const inspect = source.match(/const inspectDocumentTarget = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/)?.[0] ?? '';

  assert.match(source, /createDocumentSaveQueue\(\)/);
  assert.match(autoSave, /saveQueue\.run\(sessionId, async \(\) => \{[\s\S]*\}, \{ coalescible: true \}\)/);
  assert.match(autoSave, /latestDocuments\.current\.find/);
  assert.match(autoSave, /saveQueue\.recordOwnedWrite\(sessionId, sourceModified\)/);
  assert.match(autoSave, /return outcome\.status === "completed"/);
  assert.match(manualSave, /saveQueue\.run\(document\.id, async \(\) => \{/);
  assert.match(manualSave, /saveQueue\.recordOwnedWrite\(document\.id, /);
  assert.match(inspect, /latestDocuments\.current\.find/);
  assert.match(inspect, /classifySaveTargetInspection\(current, inspection, saveQueue\.ownedWrite\(document\.id\)\)/);
  assert.match(inspect, /saveQueue\.noteVerifiedTarget\(document\.id, /);
  assert.doesNotMatch(inspect, /classifyInspectedDocument\(document, inspection\)/);
});

test('autosave reports an unpersisted run so the document is not marked saved', async () => {
  const hook = await readFile(new URL('../src/hooks/useAutoSave.ts', import.meta.url), 'utf8');
  assert.match(hook, /onSave: \(model: DocumentModel\) => Promise<boolean \| void>/);
  assert.match(hook, /const saved = await callbacksRef\.current\.onSave\(callbacksRef\.current\.getModel\(\)\);\s*if \(saved === false\) return;/);
});
