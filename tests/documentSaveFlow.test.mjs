import test from 'node:test';
import assert from 'node:assert/strict';

import { appStoreReducer, createInitialAppState, prepareDocumentSession } from '../src/lib/appStoreReducer.ts';
import { runAutoSaveAttempt } from '../src/lib/autoSaveAttempt.ts';
import { buildAutoSaveTriggerKey } from '../src/lib/autoSaveSignature.ts';
import { createDocumentSaveFlow } from '../src/lib/documentSaveFlow.ts';
import { createDocumentSaveQueue } from '../src/lib/documentSaveQueue.ts';
import { classifySaveTargetInspection } from '../src/lib/externalFileChanges.ts';
import { classifyRecoveryDraft } from '../src/lib/recovery.ts';
import { createRecoveryDraftTracker, isAutoSaveImminent } from '../src/lib/recoveryDraftPolicy.ts';

// These tests run the real save flow, store reducer, save queue, draft
// tracker and conflict classification. Only the disk, the dialogs and the
// editor component are simulated.

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const tick = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const WORKSPACE = { root: '/ws', name: 'ws', readOnly: false, entries: [], metadata: { exists: false, diagnostics: [] }, expandedPaths: [] };

function createHarness({ path = '', mode = 'standalone', status = 'editable', isDirty = true, onDisk = true } = {}) {
  const id = 'doc';
  let clock = 0;
  const fullPath = (documentPath, documentMode = mode) => documentMode === 'workspace' ? `${WORKSPACE.root}/${documentPath}` : documentPath;
  const disk = new Map();
  const drafts = new Map();
  const log = [];
  const notices = [];
  const saveGates = [];
  let failNextSave;
  let chosenPath = '/docs/saved.is';
  let savesRunning = 0;

  const initialModel = { type: 'ideasketch', label: 'M0' };
  let modified;
  if (path && onDisk) {
    modified = `t${++clock}`;
    disk.set(fullPath(path), { model: initialModel, modified });
  }
  let state = mode === 'workspace' ? { ...createInitialAppState(), mode: 'workspace', workspace: WORKSPACE } : createInitialAppState();
  const dispatch = (action) => { state = appStoreReducer(state, action); };
  dispatch({
    type: 'OPEN_DOCUMENT',
    document: {
      ...prepareDocumentSession({ id, mode, filePath: path, fileType: 'ideasketch', status: 'loading', isDirty: false, revision: 0 }, WORKSPACE.root),
      status,
      model: initialModel,
      isDirty,
      sourceModified: modified,
    },
  });
  const document = () => state.documents.find((candidate) => candidate.id === id);

  // Stands in for the mounted editor: an immutable model that is replaced on
  // every edit, exactly like the IdeaSketch and Markdown editors.
  const editor = { model: initialModel, editVersion: 0 };
  const edit = (label) => {
    editor.model = { type: 'ideasketch', label };
    editor.editVersion += 1;
    dispatch({ type: 'UPDATE_DOCUMENT_MODEL', sessionId: id, model: editor.model });
    return editor.model;
  };

  const saveQueue = createDocumentSaveQueue();
  const write = async (target, model) => {
    log.push(`save:start:${model.label}`);
    savesRunning += 1;
    assert.equal(savesRunning, 1, 'two saves of one document must never overlap');
    try {
      const gate = saveGates.shift();
      if (gate) await gate.promise;
      if (failNextSave) {
        const error = failNextSave;
        failNextSave = undefined;
        throw error;
      }
      const written = { model, modified: `t${++clock}` };
      disk.set(target, written);
      log.push(`save:end:${model.label}`);
      return written.modified;
    } finally {
      savesRunning -= 1;
    }
  };

  const flow = createDocumentSaveFlow({
    saveQueue,
    recoveryDrafts: createRecoveryDraftTracker(),
    getDocument: (sessionId) => state.documents.find((candidate) => candidate.id === sessionId),
    getWorkspace: () => state.workspace,
    getSnapshot: () => editor.model,
    dispatch,
    setSaving: () => {},
    // Same decision as EditorLayout.inspectDocumentTarget.
    inspectTarget: async (target) => {
      const entry = disk.get(fullPath(target.filePath, target.mode));
      const inspection = { exists: Boolean(entry), modified: entry?.modified ?? null, readOnly: false };
      const decision = classifySaveTargetInspection(document() ?? target, inspection, saveQueue.ownedWrite(target.id));
      if (decision.kind === 'none') {
        saveQueue.noteVerifiedTarget(target.id, inspection.modified);
        return true;
      }
      dispatch({ type: 'APPLY_DOCUMENT_INSPECTION', sessionId: target.id, inspection });
      return false;
    },
    saveWorkspaceDocument: async (root, documentPath, model) => ({ sourceModified: await write(`${root}/${documentPath}`, model) }),
    saveStandaloneDocument: async (target, model, targetPath = target.filePath) => ({ modified: await write(targetPath, model) }),
    chooseSavePath: async () => chosenPath,
    writeRecoveryDraft: async (scope, draft) => {
      log.push(`draft:write:${draft.model.label}`);
      drafts.set(JSON.stringify(scope), draft);
    },
    deleteRecoveryDraft: async (scope) => {
      log.push('draft:delete');
      drafts.delete(JSON.stringify(scope));
    },
    notify: async (text, options) => { notices.push({ text, ...options }); },
    addRecentFile: async () => {},
    refreshNavigation: async () => {},
  });

  // The editor's persistence wiring (IdeaSketchEditor): the 1.2 s draft timer
  // and the 2 s autosave timer, fired explicitly by the tests.
  let autoSavesInFlight = 0;
  const autoSaveEnabled = () => Boolean(document().filePath) && document().status === 'editable';
  const writeRecoveryDraftNow = () => flow.writeRecovery(id, editor.model);
  const fireDraftTimer = async () => {
    if (!document().isDirty) return;
    if (isAutoSaveImminent({
      autoSaveEnabled: autoSaveEnabled(),
      autoSaveInFlight: autoSavesInFlight > 0 || saveQueue.isBusy(id),
    })) return;
    await writeRecoveryDraftNow();
  };
  const triggerKey = () => buildAutoSaveTriggerKey({
    enabled: autoSaveEnabled(), sessionId: id, filePath: document().filePath, revision: document().revision, isDirty: document().isDirty, debounceMs: 2000,
  });
  const fireAutoSaveTimer = () => {
    if (!autoSaveEnabled() || !document().isDirty) return Promise.resolve();
    const scheduledKey = triggerKey();
    // The hook does not await onSaveComplete; settle it before asserting.
    return runAutoSaveAttempt(() => ({
      getModel: () => editor.model,
      getEditVersion: () => editor.editVersion,
      onSave: async (model) => {
        autoSavesInFlight += 1;
        try {
          const saved = await flow.autoSave(id, model);
          if (saved === false) await writeRecoveryDraftNow();
          return saved;
        } finally {
          autoSavesInFlight -= 1;
        }
      },
      onSaveComplete: () => flow.completeAutoSave(id),
      onSaveError: () => { void writeRecoveryDraftNow(); },
    }), () => triggerKey() === scheduledKey).then(tick);
  };

  return {
    id, flow, saveQueue, disk, drafts, log, notices, document, edit, editor, fireDraftTimer, fireAutoSaveTimer, fullPath,
    holdNextSave: () => { const gate = deferred(); saveGates.push(gate); return gate; },
    failNextSave: (error) => { failNextSave = error; },
    choosePath: (next) => { chosenPath = next; },
    replaceOnDisk: (target, label) => disk.set(target, { model: { type: 'ideasketch', label }, modified: `x${++clock}` }),
    draftLabels: () => [...drafts.values()].map((draft) => draft.model.label),
    onlyDraft: () => {
      assert.equal(drafts.size, 1, `expected exactly one recovery draft, found ${drafts.size}`);
      return [...drafts.values()][0];
    },
  };
}

test('a manual save without edits in between marks the document saved and removes its draft', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  await h.fireDraftTimer();
  assert.deepEqual(h.draftLabels(), [], 'an idle autosave makes the draft redundant');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  await h.fireDraftTimer();
  assert.deepEqual(h.draftLabels(), ['M1'], 'a save in flight, manual included, is covered by one draft');
  await h.fireDraftTimer();
  assert.equal(h.log.filter((entry) => entry === 'draft:write:M1').length, 1);
  gate.resolve();
  assert.equal(await saving, true);
  assert.equal(h.document().isDirty, false);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M1');
  assert.equal(h.document().sourceModified, h.disk.get('/docs/a.is').modified);
  assert.deepEqual(h.draftLabels(), []);
});

test('edits made during the first save of an untitled document stay dirty, keep a draft, and are saved next', async () => {
  const h = createHarness({ path: '' });
  h.edit('M1');
  await h.fireDraftTimer();
  assert.deepEqual(h.draftLabels(), ['M1'], 'an untitled document relies on the draft');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  await h.fireDraftTimer();
  gate.resolve();
  assert.equal(await saving, false, 'the newer edits are not on disk, so the document is not reported as saved');

  assert.equal(h.document().filePath, '/docs/saved.is');
  assert.equal(h.document().status, 'editable');
  assert.equal(h.disk.get('/docs/saved.is').model.label, 'M1');
  assert.equal(h.document().sourceModified, h.disk.get('/docs/saved.is').modified);
  assert.equal(h.document().isDirty, true, 'the edit made during the save must not be marked saved');
  const draft = h.onlyDraft();
  assert.equal(draft.model, m2, 'the newer content must stay protected by a recovery draft');
  assert.equal(classifyRecoveryDraft(draft, h.document()), 'current', 'the draft must be restorable onto the saved file');
  assert.deepEqual(JSON.parse([...h.drafts.keys()][0]), { mode: 'standalone', path: '/docs/saved.is', sessionId: 'doc' });

  // Autosave is available now and persists the edit.
  await h.fireAutoSaveTimer();
  assert.equal(h.disk.get('/docs/saved.is').model, m2);
  assert.equal(h.document().isDirty, false);
  assert.equal(h.document().sourceModified, h.disk.get('/docs/saved.is').modified);
  assert.deepEqual(h.draftLabels(), []);
});

test('edits made during Save As out of a conflict stay dirty and protected', async () => {
  const h = createHarness({ path: '/docs/a.is', status: 'conflict' });
  h.edit('M1');
  h.choosePath('/docs/copy.is');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document(), true);
  await tick();
  const m2 = h.edit('M2');
  await h.fireDraftTimer();
  gate.resolve();
  assert.equal(await saving, false);

  assert.equal(h.document().filePath, '/docs/copy.is');
  assert.equal(h.document().status, 'editable');
  assert.equal(h.document().isDirty, true);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M0', 'Save As never touches the conflicting file');
  assert.equal(h.disk.get('/docs/copy.is').model.label, 'M1');
  const draft = h.onlyDraft();
  assert.equal(draft.model, m2);
  assert.equal(classifyRecoveryDraft(draft, h.document()), 'current');

  await h.fireAutoSaveTimer();
  assert.equal(h.disk.get('/docs/copy.is').model, m2);
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), []);
});

test('a manual save of a saved document does not delete the draft of edits made meanwhile', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  await h.fireDraftTimer();
  assert.deepEqual(h.draftLabels(), ['M2']);
  gate.resolve();
  assert.equal(await saving, false);

  assert.equal(h.document().isDirty, true);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M1');
  const draft = h.onlyDraft();
  assert.equal(draft.model, m2, 'a crash before the follow-up save must not lose the newer edit');
  assert.equal(classifyRecoveryDraft(draft, h.document()), 'current');
});

test('a manual save and the autosave queued behind it persist every edit without overlapping', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  const autoSaving = h.fireAutoSaveTimer();
  await tick();
  assert.deepEqual(h.log.filter((entry) => entry.startsWith('save:')), ['save:start:M1'], 'the autosave waits for the manual save');
  gate.resolve();
  await saving;
  await autoSaving;

  assert.deepEqual(h.log.filter((entry) => entry.startsWith('save:')), ['save:start:M1', 'save:end:M1', 'save:start:M2', 'save:end:M2']);
  assert.equal(h.disk.get('/docs/a.is').model, m2);
  assert.equal(h.document().isDirty, false);
  assert.equal(h.document().status, 'editable', 'the application\'s own write is not a conflict');
  assert.equal(h.document().sourceModified, h.disk.get('/docs/a.is').modified);
  assert.deepEqual(h.draftLabels(), []);
});

test('an edit made while the follow-up autosave runs is not marked saved either', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const autoSaving = h.fireAutoSaveTimer();
  await tick();
  const m2 = h.edit('M2');
  gate.resolve();
  await autoSaving;
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M1');
  assert.equal(h.document().isDirty, true);
  await h.fireAutoSaveTimer();
  assert.equal(h.disk.get('/docs/a.is').model, m2);
  assert.equal(h.document().isDirty, false);
});

test('a follow-up save blocked by a real external change reports a conflict and keeps the draft', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  await h.fireDraftTimer();
  gate.resolve();
  await saving;

  h.replaceOnDisk('/docs/a.is', 'EXTERNAL');
  await h.fireAutoSaveTimer();
  await tick();

  assert.equal(h.document().status, 'conflict', 'unsaved edits must be reported as a conflict, never as a plain external change');
  assert.equal(h.document().isDirty, true);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'EXTERNAL', 'the external content is not overwritten');
  assert.equal(h.onlyDraft().model, m2);
});

test('a draft that was deleted is written again when the same content needs protection', async () => {
  const h = createHarness({ path: '/docs/a.is', status: 'conflict' });
  const m1 = h.edit('M1');
  await h.fireDraftTimer();
  await h.fireDraftTimer();
  assert.deepEqual(h.log, ['draft:write:M1'], 'unchanged content is written once');
  await h.flow.clearRecovery(h.document());
  assert.deepEqual(h.draftLabels(), []);
  await h.fireDraftTimer();
  assert.deepEqual(h.log, ['draft:write:M1', 'draft:delete', 'draft:write:M1']);
  assert.equal(h.onlyDraft().model, m1);
});

test('a failed manual save keeps the document dirty and leaves a draft of the newest content', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  h.failNextSave(new Error('disk full'));
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  gate.resolve();
  assert.equal(await saving, false);

  assert.equal(h.notices.at(-1).title, 'Save Error');
  assert.equal(h.document().isDirty, true);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M0');
  assert.equal(h.onlyDraft().model, m2);
});

test('a failed autosave leaves a draft of the content it could not save', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  const m1 = h.edit('M1');
  await h.fireDraftTimer();
  assert.deepEqual(h.draftLabels(), [], 'no draft yet: autosave was about to run');
  h.failNextSave(new Error('disk full'));
  await h.fireAutoSaveTimer();
  await tick();
  assert.equal(h.document().isDirty, true);
  assert.equal(h.onlyDraft().model, m1);
});

test('edits made during a Workspace manual save stay dirty and protected', async () => {
  const h = createHarness({ path: 'notes/a.is', mode: 'workspace' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  gate.resolve();
  assert.equal(await saving, false);
  assert.equal(h.document().isDirty, true);
  assert.equal(h.disk.get('/ws/notes/a.is').model.label, 'M1');
  assert.equal(h.document().sourceModified, h.disk.get('/ws/notes/a.is').modified);
  const draft = h.onlyDraft();
  assert.equal(draft.model, m2);
  assert.equal(classifyRecoveryDraft(draft, h.document()), 'current');

  await h.fireAutoSaveTimer();
  assert.equal(h.disk.get('/ws/notes/a.is').model, m2);
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), []);
});

test('own-write records do not outlive Save As, reload, or a closed document', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  assert.equal(await h.flow.saveDocument(h.document()), true);
  const first = h.saveQueue.ownedWrite(h.id);
  assert.equal(first.modified, h.disk.get('/docs/a.is').modified);
  assert.ok(first.replaced, 'an in-place save remembers the modification time it replaced');

  h.edit('M2');
  h.choosePath('/docs/b.is');
  assert.equal(await h.flow.saveDocument(h.document(), true), true);
  assert.deepEqual(h.saveQueue.ownedWrite(h.id), { modified: h.disk.get('/docs/b.is').modified, replaced: undefined }, 'the record of the old path is gone');

  const m3 = h.edit('M3');
  await h.flow.writeRecovery(h.id, m3);
  h.flow.forgetDocument(h.id);
  assert.equal(h.saveQueue.ownedWrite(h.id), undefined);
  const before = h.log.length;
  await h.flow.writeRecovery(h.id, m3);
  assert.deepEqual(h.log.slice(before), ['draft:write:M3'], 'draft deduplication is reset together with the document');
});
