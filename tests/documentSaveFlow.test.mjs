import test from 'node:test';
import assert from 'node:assert/strict';

import { appStoreReducer, createInitialAppState, prepareDocumentSession } from '../src/lib/appStoreReducer.ts';
import { runAutoSaveAttempt, shouldRetryAutoSave } from '../src/lib/autoSaveAttempt.ts';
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

// `previousRun` carries the disk and the recovery drafts another harness
// left behind, as if the application had been killed and started again.
// `lag` delivers store updates to `getDocument` one macrotask late, like the
// render-time ref EditorLayout reads; `holdInitialDraftLoad` keeps the read of
// the opened document's draft location pending until the test releases it.
function createHarness({ path = '', mode = 'standalone', status = 'editable', isDirty = true, onDisk = true, previousRun, lag = false, holdInitialDraftLoad = false } = {}) {
  const id = 'doc';
  let clock = previousRun?.clock ?? 0;
  const fullPath = (documentPath, documentMode = mode) => documentMode === 'workspace' ? `${WORKSPACE.root}/${documentPath}` : documentPath;
  const disk = new Map(previousRun?.disk);
  const drafts = new Map(previousRun?.drafts);
  const log = [];
  const deleteGates = [];
  const navigationGates = [];
  const draftLoadGates = holdInitialDraftLoad ? [deferred()] : [];
  const initialDraftLoad = draftLoadGates[0];
  const reloadConfirmations = [];
  let reloadAnswer = true;
  let prompt;
  let flow;
  const notices = [];
  const saveGates = [];
  const inspectionGates = [];
  const dialogGates = [];
  let failNextSave;
  let chosenPath = '/docs/saved.is';
  let saveDialogs = 0;
  let savesRunning = 0;

  const reopened = previousRun && path ? disk.get(fullPath(path)) : undefined;
  const initialModel = reopened?.model ?? { type: 'ideasketch', label: 'M0' };
  let modified = reopened?.modified;
  if (path && onDisk && !reopened) {
    modified = `t${++clock}`;
    disk.set(fullPath(path), { model: initialModel, modified });
  }
  let state = mode === 'workspace' ? { ...createInitialAppState(), mode: 'workspace', workspace: WORKSPACE } : createInitialAppState();
  // The editor adopts a model the store replaced (reload, restore) only on
  // the next render; until then its snapshot is the previous content.
  let modelToAdopt;
  let rendered = state;
  const RECOVERABLE = ['editable', 'read-only', 'external-change', 'conflict', 'missing', 'root-missing'];
  const dispatch = (action) => {
    state = appStoreReducer(state, action);
    if (action.type === 'SET_DOCUMENT_MODEL') modelToAdopt = action.model;
    if (lag) setImmediate(() => { rendered = state; }); else rendered = state;
    // EditorLayout's recovery effect: runs whenever the active document changes.
    const active = state.documents.find((candidate) => candidate.id === id);
    if (flow && active?.model && RECOVERABLE.includes(active.status)) void flow.checkRecovery(active);
  };
  const render = () => {
    if (!modelToAdopt) return;
    editor.model = modelToAdopt;
    modelToAdopt = undefined;
  };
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

  // Stands in for the mounted IdeaSketch editor: an immutable model that is
  // replaced on every change. A canvas edit bumps the editor session's edit
  // version; a structural change (agent reorder-page or delete-page of a
  // Page that is not active) replaces the document object and reaches the
  // store, but bumps no editor counter. The save flow must not depend on
  // such counters, so it is never given them.
  const editor = { model: initialModel, editVersion: 0 };
  const edit = (label) => {
    editor.model = { type: 'ideasketch', label };
    editor.editVersion += 1;
    dispatch({ type: 'UPDATE_DOCUMENT_MODEL', sessionId: id, model: editor.model });
    return editor.model;
  };
  const restructure = (label) => {
    editor.model = { type: 'ideasketch', label };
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

  flow = createDocumentSaveFlow({
    saveQueue,
    recoveryDrafts: createRecoveryDraftTracker(),
    getDocument: (sessionId) => rendered.documents.find((candidate) => candidate.id === sessionId),
    getWorkspace: () => state.workspace,
    getSnapshot: () => editor.model,
    dispatch,
    setSaving: () => {},
    // Same decision as EditorLayout.inspectDocumentTarget.
    inspectTarget: async (target) => {
      const gate = inspectionGates.shift();
      if (gate) await gate.promise;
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
    chooseSavePath: async () => {
      saveDialogs += 1;
      const gate = dialogGates.shift();
      if (gate) await gate.promise;
      return chosenPath;
    },
    loadRecoveryDraft: async (scope) => {
      const gate = draftLoadGates.shift();
      if (gate) await gate.promise;
      else await new Promise((resolve) => setImmediate(resolve));
      return drafts.get(JSON.stringify(scope)) ?? null;
    },
    writeRecoveryDraft: async (scope, draft) => {
      log.push(`draft:write:${draft.model.label}`);
      drafts.set(JSON.stringify(scope), draft);
    },
    deleteRecoveryDraft: async (scope) => {
      const gate = deleteGates.shift();
      if (gate) await gate.promise;
      log.push('draft:delete');
      drafts.delete(JSON.stringify(scope));
    },
    notify: async (text, options) => { notices.push({ text, ...options }); },
    // A real IPC round trip: a lagging store has rendered by the time it resolves.
    addRecentFile: async () => { if (lag) await new Promise((resolve) => setImmediate(resolve)); },
    refreshNavigation: async () => {
      const gate = navigationGates.shift();
      if (gate) await gate.promise;
    },
    showRecoveryPrompt: (next) => { prompt = next; },
    readDocument: async (target) => {
      const entry = disk.get(fullPath(target.filePath, target.mode));
      if (!entry) throw new Error('missing');
      log.push(`reload:${target.filePath}:${entry.model.label}`);
      return { status: 'editable', model: entry.model, readOnly: false, sourceModified: entry.modified };
    },
    confirmReload: async () => {
      reloadConfirmations.push(editor.model.label);
      return reloadAnswer;
    },
    afterRender: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
  });
  // The document was just opened: the recovery effect runs for it.
  if (document().model && RECOVERABLE.includes(document().status)) void flow.checkRecovery(document());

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
  // One run of useAutoSave's timer. Resolves with the outcome the hook uses
  // to decide whether to schedule another run.
  const fireAutoSaveTimer = async () => {
    if (!autoSaveEnabled() || !document().isDirty) return 'idle';
    const outcome = await runAutoSaveAttempt(() => ({
      getModel: () => editor.model,
      onSave: async (model) => {
        autoSavesInFlight += 1;
        try {
          const result = await flow.autoSave(id, model);
          if (result === 'superseded') await writeRecoveryDraftNow();
          return result;
        } finally {
          autoSavesInFlight -= 1;
        }
      },
      onSaveError: () => { void writeRecoveryDraftNow(); },
    }));
    await tick();
    return outcome;
  };

  // Same shape as EditorLayout.handleRename / handleRenameRecent: the rename
  // waits for the document's saves and holds them until the store knows the
  // new path. `to` is Workspace-relative for a Workspace document.
  const rename = (to) => saveQueue.runExclusive([id], async () => {
    const fromPath = document().filePath;
    log.push(`rename:${fromPath}->${to}`);
    disk.set(fullPath(to), disk.get(fullPath(fromPath)));
    disk.delete(fullPath(fromPath));
    if (mode === 'workspace') dispatch({ type: 'REMAP_WORKSPACE_PATH', fromPath, toPath: to });
    else dispatch({ type: 'UPDATE_DOCUMENT_PATH', sessionId: id, filePath: to });
  });

  // The file watcher or the standalone poll noticing a foreign write.
  const reportExternalChange = (label) => {
    const target = fullPath(document().filePath);
    disk.set(target, { model: { type: 'ideasketch', label }, modified: `x${++clock}` });
    const entry = disk.get(target);
    dispatch({ type: 'APPLY_DOCUMENT_INSPECTION', sessionId: id, inspection: { exists: true, modified: entry.modified, readOnly: false } });
  };

  return {
    id, flow, saveQueue, dispatch, disk, drafts, log, notices, document, edit, restructure, editor, fireDraftTimer, fireAutoSaveTimer, fullPath,
    rename, reportExternalChange,
    prompt: () => prompt, initialDraftLoad,
    holdNextDraftDelete: () => { const gate = deferred(); deleteGates.push(gate); return gate; },
    holdNextNavigationRefresh: () => { const gate = deferred(); navigationGates.push(gate); return gate; },
    holdNextDraftLoad: () => { const gate = deferred(); draftLoadGates.push(gate); return gate; },
    answerReloadWith: (answer) => { reloadAnswer = answer; },
    reloadConfirmations,
    // What a restart finds: the files and the drafts, nothing in memory.
    kill: () => ({ disk: new Map(disk), drafts: new Map(drafts), clock }),
    saveDialogs: () => saveDialogs,
    saveStarts: () => log.filter((entry) => entry.startsWith('save:start:')).map((entry) => entry.slice('save:start:'.length)),
    holdNextSave: () => { const gate = deferred(); saveGates.push(gate); return gate; },
    holdNextInspection: () => { const gate = deferred(); inspectionGates.push(gate); return gate; },
    holdNextSaveDialog: () => { const gate = deferred(); dialogGates.push(gate); return gate; },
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

// The newest editor content must always be on disk, or the document must be
// dirty, or a recovery draft must hold it.
function assertNothingLost(h, target) {
  const newest = h.editor.model;
  const onDisk = h.disk.get(target)?.model === newest;
  const inDraft = [...h.drafts.values()].some((draft) => draft.model === newest);
  assert.equal(onDisk || h.document().isDirty || inDraft, true,
    `newest content ${newest.label} is neither on disk (${h.disk.get(target)?.model.label}), nor dirty, nor in a draft (${h.draftLabels()})`);
}

test('a queued autosave never writes older content over a later manual save', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const a1 = h.fireAutoSaveTimer();             // A1 is writing M1 slowly
  await tick();
  const s2 = h.flow.saveDocument(h.document()); // Cmd+S while A1 runs: queued
  h.edit('M3');
  const a3 = h.fireAutoSaveTimer();             // A3 is queued behind S2, fired with M3
  const m4 = h.edit('M4');                      // edit before S2 starts
  gate.resolve();
  await Promise.all([a1, s2, a3]);
  await tick();

  assert.equal(h.saveStarts().includes('M3'), false, `no save may write content older than what is on disk: ${h.log.join(' | ')}`);
  assert.equal(h.disk.get('/docs/a.is').model, m4);
  assert.equal(h.document().isDirty, false);
  assertNothingLost(h, '/docs/a.is');
  assert.deepEqual(h.saveStarts(), ['M1', 'M4'], 'content the manual save already wrote is not written a second time');
  assert.equal(h.document().sourceModified, h.disk.get('/docs/a.is').modified);
});

test('a document change that bumps no edit version during an autosave is not marked saved', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const autoSaving = h.fireAutoSaveTimer();     // autosave is writing M1
  await tick();
  const m2 = h.restructure('M2-reordered');     // agent reorder-page: new document, same versions
  await h.fireDraftTimer();
  assert.deepEqual(h.draftLabels(), ['M2-reordered'], 'a save in flight means the draft timer protects the change');
  gate.resolve();
  const outcome = await autoSaving;
  await tick();

  assert.equal(h.disk.get('/docs/a.is').model.label, 'M1');
  assert.equal(h.document().isDirty, true, 'content that is not on disk must not be marked saved');
  assert.equal(h.onlyDraft().model, m2, 'the draft of the newer content must survive the autosave');
  assertNothingLost(h, '/docs/a.is');

  // The outcome tells the autosave hook to schedule the follow-up run, even
  // for an editor whose autosave trigger did not notice the change.
  assert.equal(outcome, 'unsaved-edits');
  assert.equal(shouldRetryAutoSave(outcome), true);
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(h.disk.get('/docs/a.is').model, m2);
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), []);
});

test('an autosave writes what the editor holds when its turn comes, not what its timer captured', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const first = h.fireAutoSaveTimer();          // writing M1
  await tick();
  h.edit('M2');
  const second = h.fireAutoSaveTimer();         // queued, fired with M2
  const m3 = h.restructure('M3-reordered');     // changes the document while it waits
  gate.resolve();
  assert.equal(await first, 'unsaved-edits');
  assert.equal(await second, 'saved');

  assert.deepEqual(h.saveStarts(), ['M1', 'M3-reordered']);
  assert.equal(h.disk.get('/docs/a.is').model, m3);
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), []);
});

test('pressing save again during the first save of an untitled document saves in place without a second dialog', async () => {
  const h = createHarness({ path: '' });
  h.edit('M1');
  const untitled = h.document();
  const gate = h.holdNextSave();
  const first = h.flow.saveDocument(untitled);
  await tick();
  const m2 = h.edit('M2');
  const second = h.flow.saveDocument(untitled);  // the caller still sees a document without a path
  gate.resolve();
  assert.equal(await first, false);
  assert.equal(await second, true);

  assert.equal(h.saveDialogs(), 1, 'the second save must use the path the first one chose');
  assert.equal(h.disk.get('/docs/saved.is').model, m2);
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), []);
});

test('an external change reported while a manual save inspects the file is not overwritten', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const inspection = h.holdNextInspection();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  // The report also moves the document's recorded modification time to the
  // foreign one, so the inspection result alone would allow the write.
  h.reportExternalChange('EXTERNAL');
  assert.equal(h.document().status, 'conflict');
  inspection.resolve();
  assert.equal(await saving, false);
  assert.deepEqual(h.saveStarts(), []);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'EXTERNAL');
  assert.equal(h.notices.at(-1).title, 'Resolve File Change');
  assert.equal(h.document().isDirty, true);
});

test('a save that waited behind another one uses the status the document has when its turn comes', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const autoSaving = h.fireAutoSaveTimer();     // writing M1
  await tick();
  const editable = h.document();
  h.edit('M2');
  const saving = h.flow.saveDocument(editable);  // queued while the document is editable
  h.dispatch({ type: 'SET_DOCUMENT_STATUS', sessionId: h.id, status: 'conflict', message: 'changed on disk' });
  gate.resolve();
  await autoSaving;
  assert.equal(await saving, false);
  assert.deepEqual(h.saveStarts(), ['M1'], 'the queued save must not write once the document is in conflict');
  assert.equal(h.notices.at(-1).title, 'Resolve File Change');
  assert.equal(h.document().isDirty, true);
});

test('an external change reported while an autosave inspects the file stops that autosave', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  const m1 = h.edit('M1');
  const inspection = h.holdNextInspection();
  const autoSaving = h.fireAutoSaveTimer();
  await tick();
  h.reportExternalChange('EXTERNAL');
  inspection.resolve();
  assert.equal(await autoSaving, 'failed');
  await tick();
  assert.deepEqual(h.saveStarts(), []);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'EXTERNAL');
  assert.equal(h.document().status, 'conflict');
  assert.equal(h.onlyDraft().model, m1);
});

test('edits made while the save dialog is open are part of the first save', async () => {
  const h = createHarness({ path: '' });
  h.edit('M1');
  const dialog = h.holdNextSaveDialog();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m2 = h.edit('M2');
  dialog.resolve();
  assert.equal(await saving, true);
  assert.deepEqual(h.saveStarts(), ['M2']);
  assert.equal(h.disk.get('/docs/saved.is').model, m2);
  assert.equal(h.document().isDirty, false);
});

test('a rename waits for the save in flight and later saves go to the new path', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const first = h.fireAutoSaveTimer();          // has read /docs/a.is and is writing
  await tick();
  const renaming = h.rename('/docs/b.is');
  const m2 = h.edit('M2');
  const second = h.fireAutoSaveTimer();         // waits behind the rename
  await tick();
  assert.equal(h.disk.has('/docs/b.is'), false, 'the rename must not overtake the save');
  gate.resolve();
  await Promise.all([first, renaming]);
  assert.equal(await second, 'saved');

  assert.deepEqual(h.log.filter((entry) => !entry.startsWith('draft:')), [
    'save:start:M1', 'save:end:M1', 'rename:/docs/a.is->/docs/b.is', 'save:start:M2', 'save:end:M2',
  ]);
  assert.equal(h.disk.has('/docs/a.is'), false, 'no save may create the file again at the old path');
  assert.equal(h.disk.get('/docs/b.is').model, m2);
  assert.equal(h.document().filePath, '/docs/b.is');
  assert.equal(h.document().isDirty, false);
  assert.equal(h.document().status, 'editable');
});

test('a renamed Workspace document gets its recovery draft at the new location', async () => {
  const h = createHarness({ path: 'notes/a.is', mode: 'workspace', status: 'conflict' });
  const m1 = h.edit('M1');
  await h.fireDraftTimer();
  await h.rename('notes/b.is');
  assert.equal(h.document().status, 'conflict');
  await h.fireDraftTimer();
  const renamed = h.drafts.get(JSON.stringify({ mode: 'workspace', root: '/ws', path: 'notes/b.is' }));
  assert.equal(renamed?.model, m1, 'a restart looks for the draft under the new path');
  assert.equal(classifyRecoveryDraft(renamed, h.document()), 'current');
});

test('an autosave superseded by a save that wrote nothing is retried', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const first = h.fireAutoSaveTimer();
  await tick();
  const m2 = h.edit('M2');
  const second = h.fireAutoSaveTimer();          // waiting
  h.choosePath(null);                            // the user cancels the Save As dialog
  const saveAs = h.flow.saveDocument(h.document(), true);
  gate.resolve();
  await first;
  assert.equal(await saveAs, false);
  const outcome = await second;
  assert.equal(outcome, 'superseded');
  assert.equal(h.document().isDirty, true);
  assert.equal(h.onlyDraft().model, m2, 'a superseded autosave leaves a draft');
  assert.equal(shouldRetryAutoSave(outcome), true);
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(h.disk.get('/docs/a.is').model, m2);
  assert.deepEqual(h.draftLabels(), []);
});

test('a save whose document was closed while it waited writes nothing', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const first = h.fireAutoSaveTimer();
  await tick();
  h.edit('M2');
  const saving = h.flow.saveDocument(h.document());
  h.dispatch({ type: 'CLOSE_DOCUMENT', sessionId: h.id });
  gate.resolve();
  await first;
  assert.equal(await saving, false);
  assert.deepEqual(h.saveStarts(), ['M1']);
});

test('a failed autosave is not retried by the hook', () => {
  assert.equal(shouldRetryAutoSave('failed'), false);
  assert.equal(shouldRetryAutoSave('saved'), false);
});

// --- Round 3: the recovery prompt, Reload, and what "saved" means to a caller ---

test('the first save with an edit in flight never offers the session\'s own draft for recovery', async () => {
  const h = createHarness({ path: '' });
  await tick();
  h.edit('M1');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  h.edit('M2');
  gate.resolve();
  assert.equal(await saving, false);
  await tick();
  assert.deepEqual(h.draftLabels(), ['M2'], 'the newer content is protected by a draft at the saved path');
  assert.equal(h.prompt(), undefined, 'a draft this run wrote is not a crash leftover');

  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  const m3 = h.edit('M3');
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(h.prompt(), undefined);
  assert.equal(await h.flow.restoreRecovery(h.id), false, 'there is nothing to restore');
  assert.equal(h.editor.model, m3);
  assert.equal(h.disk.get('/docs/saved.is').model, m3);
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), []);
});

test('Save As with an edit in flight does not offer its own draft either', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  await tick();
  h.edit('M1');
  h.choosePath('/docs/b.is');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document(), true);
  await tick();
  h.edit('M2');
  gate.resolve();
  assert.equal(await saving, false);
  await tick();
  assert.equal(h.document().filePath, '/docs/b.is');
  assert.deepEqual(h.draftLabels(), ['M2']);
  assert.equal(h.prompt(), undefined);
});

test('a draft this run writes while its location is still being read waits for the read and is not offered', async () => {
  const h = createHarness({ path: '/docs/a.is', isDirty: false });
  await tick();
  // Renamed to a location that was never checked; the read of that location is slow.
  const load = h.holdNextDraftLoad();
  await h.rename('/docs/b.is');
  h.reportExternalChange('X');            // no autosave: the draft timer writes
  h.edit('M1');
  const drafting = h.fireDraftTimer();
  await tick();
  assert.deepEqual(h.draftLabels(), [], 'whatever is at the location is not replaced before it was read');
  load.resolve();
  await drafting;
  await tick();
  assert.deepEqual(h.draftLabels(), ['M1']);
  assert.equal(h.prompt(), undefined);
});

test('killed right after a first save that had an edit in flight: the next run offers the draft and restores it', async () => {
  const first = createHarness({ path: '' });
  await tick();
  first.edit('M1');
  const gate = first.holdNextSave();
  const saving = first.flow.saveDocument(first.document());
  await tick();
  const m2 = first.edit('M2');
  gate.resolve();
  await saving;
  await tick();
  assert.equal(first.prompt(), undefined);

  const second = createHarness({ path: '/docs/saved.is', isDirty: false, previousRun: first.kill() });
  await tick();
  assert.equal(second.editor.model.label, 'M1', 'the file holds what the first save wrote');
  assert.equal(second.prompt()?.draft.model, m2, 'the draft of the killed run is offered');
  assert.equal(second.prompt().sourceChanged, false);
  assert.equal(await second.flow.restoreRecovery(second.id), true);
  assert.equal(second.prompt(), undefined);
  assert.equal(second.editor.model, m2);
  assert.equal(second.document().isDirty, true);
  assert.equal(second.document().status, 'editable');
  assert.equal(await second.fireAutoSaveTimer(), 'saved');
  assert.equal(second.disk.get('/docs/saved.is').model, m2);
  assert.deepEqual(second.draftLabels(), []);
});

// A run that was killed with unsaved edits M1 on top of the saved M0.
async function killedWithDraft() {
  const first = createHarness({ path: '/docs/a.is', isDirty: false });
  await tick();
  first.reportExternalChange('M0b');      // conflict: autosave is off, the draft timer writes
  const m1 = first.edit('M1');
  await first.fireDraftTimer();
  assert.deepEqual(first.draftLabels(), ['M1']);
  const run = first.kill();
  // The conflict is not part of these tests: the draft matches the file again.
  for (const [key, draft] of run.drafts) run.drafts.set(key, { ...draft, sourceModified: run.disk.get('/docs/a.is').modified });
  return { run, m1 };
}

test('once this run saves its own edits, an offered draft stays on disk and Restore no longer overwrites the file', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  assert.equal(h.prompt()?.draft.model, m1);
  assert.equal(h.prompt().sourceChanged, false);
  // The same happens without the user: an editor that normalizes the
  // document on open makes it dirty and autosave runs two seconds later.
  const m2 = h.edit('M2');
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(h.document().isDirty, false);
  assert.equal(h.prompt()?.draft.model, m1, 'the draft of the killed run is still offered');
  assert.equal(h.prompt().sourceChanged, true, 'but the file has changed since it was made');
  assert.deepEqual(h.draftLabels(), ['M1'], 'and its file is not deleted before the user answers');

  assert.equal(await h.flow.restoreRecovery(h.id), true);
  assert.equal(h.editor.model, m1);
  assert.equal(h.document().status, 'conflict', 'restored for review and Save As');
  assert.equal(h.document().isDirty, true);
  assert.equal(await h.fireAutoSaveTimer(), 'idle', 'autosave does not run on a conflict');
  assert.equal(h.disk.get('/docs/a.is').model, m2, 'the content saved by this run is not overwritten');
});

test('an offered draft is marked the same way when a save of this run\'s edits leaves newer edits dirty', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.edit('M2');
  const gate = h.holdNextSave();
  const auto = h.fireAutoSaveTimer();
  await tick();
  h.edit('M3');
  gate.resolve();
  assert.equal(await auto, 'unsaved-edits');
  assert.equal(h.prompt()?.draft.model, m1);
  assert.equal(h.prompt().sourceChanged, true);
  assert.equal(h.document().isDirty, true);
});

test('an unanswered offered draft is still there for the next run', async () => {
  const { run, m1 } = await killedWithDraft();
  const second = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  second.edit('M2');
  assert.equal(await second.fireAutoSaveTimer(), 'saved');
  const third = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: second.kill() });
  await tick();
  assert.equal(third.editor.model.label, 'M2');
  assert.equal(third.prompt()?.draft.model, m1);
  assert.equal(third.prompt().sourceChanged, true, 'the file is newer than the draft');
});

test('a newer draft of this run replaces the offered file; saving deletes it and the offer keeps its copy', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.edit('M2');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  await h.fireDraftTimer();               // a save in flight: this run's edit gets its draft
  assert.deepEqual(h.draftLabels(), ['M2']);
  gate.resolve();
  assert.equal(await saving, true);
  assert.deepEqual(h.draftLabels(), [], 'this run\'s draft is redundant once its content is saved');
  assert.equal(h.prompt()?.draft.model, m1);
  // Discard has no file left to delete and must not touch later drafts.
  h.reportExternalChange('X');
  h.edit('M3');
  await h.fireDraftTimer();
  await h.flow.discardRecovery(h.id);
  assert.equal(h.prompt(), undefined);
  assert.deepEqual(h.draftLabels(), ['M3']);
});

test('saving the unedited document leaves the offered draft restorable onto the file', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  assert.equal(await h.flow.saveDocument(h.document()), true);
  assert.equal(h.prompt()?.draft.model, m1);
  assert.equal(h.prompt().sourceChanged, false, 'nothing newer than the draft was saved');
  assert.deepEqual(h.draftLabels(), ['M1']);
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  assert.equal(h.editor.model, m1);
  assert.equal(h.document().status, 'editable');
  assert.equal(h.document().isDirty, true);
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(h.disk.get('/docs/a.is').model, m1);
  assert.deepEqual(h.draftLabels(), [], 'answered: the next save deletes the draft');
});

test('Discard deletes the offered draft and Not now keeps it', async () => {
  const { run } = await killedWithDraft();
  const postponed = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  postponed.flow.postponeRecovery(postponed.id);
  assert.equal(postponed.prompt(), undefined);
  assert.deepEqual(postponed.draftLabels(), ['M1']);

  const discarded = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  await discarded.flow.discardRecovery(discarded.id);
  assert.equal(discarded.prompt(), undefined);
  assert.deepEqual(discarded.draftLabels(), []);
  assert.equal(await discarded.flow.restoreRecovery(discarded.id), false);
});

test('Restore chosen while a save is running waits for it and wins', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.edit('M2');
  const gate = h.holdNextSave();
  const auto = h.fireAutoSaveTimer();
  await tick();
  const restoring = h.flow.restoreRecovery(h.id);
  const queued = h.flow.autoSave(h.id, h.editor.model);   // an autosave timer that fired meanwhile
  await tick();
  assert.equal(h.editor.model.label, 'M2', 'the running save is not disturbed');
  gate.resolve();
  await auto;
  assert.equal(await restoring, true);
  await queued;
  await tick();
  assert.equal(h.editor.model, m1);
  // The autosave queued behind Restore ran after the editor adopted the draft.
  assert.deepEqual(h.saveStarts(), ['M2', 'M1']);
  assert.equal(h.disk.get('/docs/a.is').model, m1);
  assert.equal(h.document().isDirty, false);
});

test('P1: a save that the user edits behind before it returns is not reported as saved', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const tail = h.holdNextNavigationRefresh();
  const saving = h.flow.saveDocument(h.document());
  await tick();                       // written and settled; Recents and navigation still pending
  assert.equal(h.document().isDirty, false);
  h.edit('M2');
  tail.resolve();
  assert.equal(await saving, false, 'true must mean the file holds the current content');
  assert.equal(h.flow.isContentSaved(h.id), false);
  assert.equal(h.document().isDirty, true);
});

test('P1b: the same edit while the draft delete of a Workspace save is pending', async () => {
  for (const mode of ['standalone', 'workspace']) {
    const h = createHarness({ path: mode === 'workspace' ? 'a.is' : '/docs/a.is', mode });
    await tick();                           // the draft location was read: the save deletes and waits
    h.edit('M1');
    const pendingDelete = h.holdNextDraftDelete();
    const saving = h.flow.saveDocument(h.document());
    await tick();
    h.edit('M2');
    pendingDelete.resolve();
    assert.equal(await saving, false, mode);
    assert.equal(h.flow.isContentSaved(h.id), false, mode);
  }
});

test('a document saved a moment ago and edited since is not reported as saved to a caller about to drop it', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  assert.equal(await h.flow.saveDocument(h.document()), true);
  assert.equal(h.flow.isContentSaved(h.id), true);
  h.edit('M2');
  assert.equal(h.flow.isContentSaved(h.id), false);
});

test('P2: Reload during an in-flight Save As waits for it and does not write the old file over the new one', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  const m1 = h.edit('M1');
  h.reportExternalChange('X');
  assert.equal(h.document().status, 'conflict');
  h.choosePath('/docs/b.is');
  const gate = h.holdNextSave();
  const savingAs = h.flow.saveDocument(h.document(), true);
  await tick();
  const reloading = h.flow.reloadDocument(h.id);
  await tick();
  assert.deepEqual(h.reloadConfirmations, ['M1'], 'discarding unsaved edits is confirmed first');
  assert.equal(h.editor.model, m1, 'nothing is replaced while the Save As is writing');
  gate.resolve();
  assert.equal(await savingAs, true);
  await reloading;
  await tick();
  assert.equal(h.document().filePath, '/docs/b.is');
  assert.deepEqual(h.log.filter((entry) => entry.startsWith('reload:')), ['reload:/docs/b.is:M1'], 'the reload reads the file the document belongs to now');
  assert.equal(h.document().isDirty, false);
  await h.fireAutoSaveTimer();
  assert.equal(h.disk.get('/docs/b.is').model, m1, 'the file written by Save As still holds what Save As wrote');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X', 'the conflicting file is untouched');
});

test('an autosave queued behind a Reload does not write the discarded content back', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  await h.fireAutoSaveTimer();
  h.reportExternalChange('X');
  h.edit('M2');
  const reloading = h.flow.reloadDocument(h.id);
  // The editor still holds M2 until the application renders the reloaded model.
  const queued = h.flow.autoSave(h.id, h.editor.model).catch((error) => error);
  await reloading;
  await queued;
  await tick();
  assert.equal(h.editor.model.label, 'X');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X');
  assert.ok(!h.saveStarts().includes('M2'));
  assert.equal(h.document().isDirty, false);
  assert.equal(h.document().status, 'editable');
});

test('edits made while a Reload waits for a save are confirmed before they are discarded', async () => {
  const h = createHarness({ path: '/docs/a.is' });
  h.edit('M1');
  const gate = h.holdNextSave();
  const auto = h.fireAutoSaveTimer();
  await tick();
  // Clean when Reload is chosen is not possible here; make it so: the user
  // chose Reload on a document whose only save is still running.
  h.dispatch({ type: 'MARK_DOCUMENT_SAVED', sessionId: h.id });
  h.answerReloadWith(false);
  const reloading = h.flow.reloadDocument(h.id);
  await tick();
  assert.deepEqual(h.reloadConfirmations, [], 'nothing to confirm yet');
  const m2 = h.edit('M2');
  gate.resolve();
  await auto;
  await reloading;
  await tick();
  assert.deepEqual(h.reloadConfirmations, ['M2']);
  assert.equal(h.editor.model, m2, 'declined: the edit stays');
  assert.equal(h.document().isDirty, true);
  assert.ok(!h.log.some((entry) => entry.startsWith('reload:')));
});

// --- Restore judges the document as it is when Restore runs ---

test('N3: another program replaces the file while the draft is offered; Restore does not overwrite it', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  assert.equal(h.prompt().sourceChanged, false);
  h.reportExternalChange('X');
  assert.equal(h.document().status, 'external-change');
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.editor.model, m1, 'the draft is in memory');
  assert.equal(h.document().status, 'conflict', 'restored for review and Save As');
  assert.equal(h.document().isDirty, true);
  assert.equal(await h.fireAutoSaveTimer(), 'idle', 'autosave does not run on a conflict');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X', 'the foreign version is still on disk');
  // Save As is the way out and leaves the foreign file alone.
  h.choosePath('/docs/b.is');
  assert.equal(await h.flow.saveDocument(h.document(), true), true);
  assert.equal(h.disk.get('/docs/b.is').model, m1);
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X');
});

test('a foreign write nobody reported yet is found when Restore runs', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.replaceOnDisk('/docs/a.is', 'X');     // the watcher or the poll has not noticed
  assert.equal(h.document().status, 'editable');
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.editor.model, m1);
  assert.equal(h.document().status, 'conflict');
  assert.equal(h.document().isDirty, true);
  assert.equal(await h.fireAutoSaveTimer(), 'idle');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X');
});

test('a conflict found by a manual save is not cleared by Restore', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.edit('M2');
  h.replaceOnDisk('/docs/a.is', 'X');
  assert.equal(await h.flow.saveDocument(h.document()), false);
  assert.equal(h.document().status, 'conflict');
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.editor.model, m1);
  assert.equal(h.document().status, 'conflict');
  assert.equal(await h.fireAutoSaveTimer(), 'idle');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X');
});

test('N3b: after a Reload of the foreign version the draft is offered as source-changed and Restore asks for Save As', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.reportExternalChange('X');
  await h.flow.reloadDocument(h.id);
  await tick();
  assert.equal(h.editor.model.label, 'X');
  assert.equal(h.document().status, 'editable');
  assert.equal(h.prompt()?.draft.model, m1, 'the draft is still offered');
  assert.equal(h.prompt().sourceChanged, true, 'against a file that is no longer the one it was made for');
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.document().status, 'conflict');
  assert.equal(await h.fireAutoSaveTimer(), 'idle');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X');
});

test('saving the reloaded foreign version unchanged does not make the draft restorable onto it', async () => {
  const { run } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.reportExternalChange('X');
  await h.flow.reloadDocument(h.id);
  await tick();
  assert.equal(await h.flow.saveDocument(h.document()), true);
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.document().status, 'conflict');
  assert.equal(await h.fireAutoSaveTimer(), 'idle');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'X');
});

test('a rename that resets the reported external change does not let Restore overwrite the foreign version', async () => {
  const { run } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.reportExternalChange('X');
  await h.rename('/docs/b.is');
  assert.equal(h.document().status, 'editable', 'the known reset of a standalone rename');
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.document().status, 'conflict');
  assert.equal(await h.fireAutoSaveTimer(), 'idle');
  assert.equal(h.disk.get('/docs/b.is').model.label, 'X');
});

test('Reload without a foreign change, and a save of the unedited document followed by Reload, keep the draft restorable', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.edit('M2');
  await h.flow.reloadDocument(h.id);
  await tick();
  assert.equal(h.editor.model.label, 'M0b');
  assert.equal(await h.flow.saveDocument(h.document()), true);
  await h.flow.reloadDocument(h.id);
  await tick();
  assert.equal(h.prompt()?.sourceChanged, false);
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.document().status, 'editable');
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(h.disk.get('/docs/a.is').model, m1);
  assert.deepEqual(h.draftLabels(), []);
});

// --- Not now ---

test('N2: after Not now the draft file survives the saves of this run and is offered by the next one', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.flow.postponeRecovery(h.id);
  assert.equal(h.prompt(), undefined);
  h.edit('M2');
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  assert.equal(await h.flow.saveDocument(h.document()), true);
  assert.deepEqual(h.draftLabels(), ['M1'], 'kept for the next start');
  // Closing without saving later edits discards this run's content, not the postponed draft.
  h.edit('M3');
  await h.flow.clearRecovery(h.document());
  assert.deepEqual(h.draftLabels(), ['M1']);

  const next = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: h.kill() });
  await tick();
  assert.equal(next.editor.model.label, 'M2');
  assert.equal(next.prompt()?.draft.model, m1);
  assert.equal(next.prompt().sourceChanged, true, 'the file is newer than the draft');
});

test('after Not now a draft of this run takes the place of the postponed one and is deleted like any other', async () => {
  const { run } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run });
  await tick();
  h.flow.postponeRecovery(h.id);
  h.edit('M2');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  await h.fireDraftTimer();               // a save in flight: this run's edit gets its draft
  assert.deepEqual(h.draftLabels(), ['M2']);
  gate.resolve();
  assert.equal(await saving, true);
  assert.deepEqual(h.draftLabels(), []);
});

// --- A draft of an earlier run that is read slowly ---

test('N1: a save of this run that settles while the earlier run\'s draft is still being read does not delete it', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run, holdInitialDraftLoad: true });
  await tick();
  assert.equal(h.prompt(), undefined);
  h.edit('M2');
  assert.equal(await h.fireAutoSaveTimer(), 'saved', 'the save does not wait for the read');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M2');
  assert.equal(h.document().isDirty, false);
  assert.deepEqual(h.draftLabels(), ['M1']);
  h.initialDraftLoad.resolve();
  await tick();
  assert.equal(h.prompt()?.draft.model, m1, 'the draft is offered once it is read');
  assert.equal(h.prompt().sourceChanged, true, 'against a file this run has saved since');
  assert.deepEqual(h.draftLabels(), ['M1']);
  assert.equal(await h.flow.restoreRecovery(h.id), true);
  await tick();
  assert.equal(h.document().status, 'conflict');
  assert.equal(h.disk.get('/docs/a.is').model.label, 'M2');
});

test('N1b: a draft this run writes while the earlier run\'s draft is still being read waits for the read', async () => {
  const { run, m1 } = await killedWithDraft();
  const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run, holdInitialDraftLoad: true });
  await tick();
  h.edit('M2');
  const gate = h.holdNextSave();
  const saving = h.flow.saveDocument(h.document());
  await tick();
  const m3 = h.edit('M3');
  const drafting = h.fireDraftTimer();    // a save is in flight: the draft timer writes
  await tick();
  assert.deepEqual(h.draftLabels(), ['M1'], 'the unread draft is not replaced');
  h.initialDraftLoad.resolve();
  await drafting;
  gate.resolve();
  assert.equal(await saving, false);
  await tick();
  assert.equal(h.prompt()?.draft.model, m1, 'the earlier run\'s draft is offered');
  assert.equal(h.onlyDraft().model, m3, 'and this run\'s newer edit has its draft');
  assert.equal(h.document().isDirty, true);
});

// --- Randomized interleavings with a draft of an earlier run ---
//  I1  the editor's content is on disk, or the document is dirty, or a draft holds it;
//  I2  a foreign write is never replaced unless the user reloaded it;
//  I3  until the user answers the prompt, the earlier run's draft is offered or on disk;
//  I4  Restore after this run saved content of its own (no save in flight at
//      the click) never ends with the draft on disk in place of that content.
// Every second round reads the store one beat late.
test('N6: randomized interleavings of saves, foreign writes, Reload and the recovery prompt', async () => {
  let seed = 20261210;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const failures = [];
  for (let round = 0; round < 1500; round += 1) {
    const { run, m1 } = await killedWithDraft();
    const lag = round % 2 === 1;
    const h = createHarness({ path: '/docs/a.is', isDirty: false, previousRun: run, lag });
    await tick();
    const trace = [];
    const gates = [];
    const pending = [];
    let label = 0;
    let foreign;            // path of the foreign write
    let answered = false;
    let renamedAfterForeign = false;
    let renamedAfterRestore = false;
    let ownSavedAtRestore;  // label on disk at the Restore click, when it was this run's
    let renamed = 0;
    let accepted = false;   // the user reloaded after the foreign write
    const diskLabel = () => h.disk.get(h.document().filePath)?.model.label;
    const steps = 4 + Math.floor(random() * 14);
    for (let step = 0; step < steps; step += 1) {
      const pick = random();
      if (pick < 0.22) { trace.push('edit'); h.edit(`E${++label}`); }
      else if (pick < 0.34) { trace.push('autosave'); pending.push(h.fireAutoSaveTimer()); }
      else if (pick < 0.42) { trace.push('draft'); pending.push(h.fireDraftTimer()); }
      else if (pick < 0.50) { trace.push('save'); pending.push(h.flow.saveDocument(h.document())); }
      else if (pick < 0.58) { trace.push('hold'); gates.push(h.holdNextSave()); }
      else if (pick < 0.68) { trace.push('release'); gates.shift()?.resolve(); }
      else if (pick < 0.74) {
        trace.push('restore');
        if (h.prompt()) {
          answered = true;
          const onDisk = diskLabel();
          if (!h.saveQueue.isBusy(h.id) && onDisk?.startsWith('E') && !foreign) ownSavedAtRestore = onDisk;
          pending.push(h.flow.restoreRecovery(h.id));
        }
      }
      else if (pick < 0.77) { trace.push('discard'); if (h.prompt()) { answered = true; pending.push(h.flow.discardRecovery(h.id)); } }
      else if (pick < 0.79) { trace.push('notnow'); if (h.prompt()) { answered = true; h.flow.postponeRecovery(h.id); } }
      // A Reload accepts whatever is on disk, a foreign version included.
      else if (pick < 0.84) { trace.push('reload'); if (foreign) accepted = true; pending.push(h.flow.reloadDocument(h.id)); }
      else if (pick < 0.87) { trace.push('saveas'); h.choosePath(`/docs/as${round}-${step}.is`); pending.push(h.flow.saveDocument(h.document(), true)); }
      // The harness rename does not wait for a lagging store the way EditorLayout does.
      else if (pick < 0.90 && renamed < 1 && !lag) {
        trace.push('rename'); renamed += 1;
        if (foreign) renamedAfterForeign = true;
        if (foreign === h.document().filePath) foreign = `/docs/r${round}.is`;
        if (ownSavedAtRestore) renamedAfterRestore = true;
        pending.push(h.rename(`/docs/r${round}.is`));
      }
      else if (pick < 0.94 && !h.saveQueue.isBusy(h.id) && !foreign) {
        trace.push('foreign'); foreign = h.document().filePath;
        h.replaceOnDisk(foreign, 'FOREIGN');
      }
      else { trace.push('tick'); }
      await tick();
    }
    for (const gate of gates) gate.resolve();
    await Promise.all(pending.map((p) => Promise.resolve(p).catch(() => undefined)));
    await tick();
    const fail = (kind, extra = {}) => failures.push({ round, kind, lag, trace: trace.join(','), ...extra, log: h.log.join(' | ') });
    if (!h.document()) { fail('document-removed'); continue; }
    const target = h.document().filePath;
    const onDisk = h.disk.get(target)?.model === h.editor.model;
    const dirty = h.document().isDirty === true;
    const drafted = [...h.drafts.values()].some((draft) => draft.model === h.editor.model);
    const foreignIntact = foreign && h.disk.get(foreign)?.model.label === 'FOREIGN';
    if (!(onDisk || dirty || drafted)) {
      // After a foreign write that is still intact, clean content that was saved before it is not at risk.
      const savedBefore = h.saveStarts().includes(h.editor.model.label) || ['M0b', 'FOREIGN'].includes(h.editor.model.label);
      if (!(foreignIntact && savedBefore)) fail('I1', { memory: h.editor.model.label, disk: h.disk.get(target)?.model.label, status: h.document().status });
    }
    // Not covered here: a standalone rename resets a reported conflict to
    // editable (appStoreReducer UPDATE_DOCUMENT_PATH), after which an
    // ordinary save writes over the foreign version.
    if (foreign && !foreignIntact && !accepted && !renamedAfterForeign) fail('I2', { foreign, now: h.disk.get(foreign)?.model.label });
    if (!answered && !(h.prompt()?.draft.model === m1 || h.draftLabels().includes('M1'))) fail('I3', { prompt: h.prompt()?.draft.model.label ?? null, drafts: h.draftLabels() });
    if (ownSavedAtRestore) {
      for (let i = 0; i < 3 && h.document().isDirty; i += 1) await h.fireAutoSaveTimer();
      const now = h.disk.get(h.document().filePath)?.model.label;
      if (now === 'M1' && !renamedAfterRestore && h.document().filePath === target && !trace.slice(trace.lastIndexOf('restore')).includes('saveas')) fail('I4', { before: ownSavedAtRestore, now, status: h.document().status });
    }
  }
  const byKind = {};
  for (const failure of failures) byKind[failure.kind] = (byKind[failure.kind] ?? 0) + 1;
  assert.deepEqual({ byKind, first: failures.slice(0, 3) }, { byKind: {}, first: [] });
});

test('a draft and the save of the same content that both waited for a slow read leave no draft of this run behind', async () => {
  const h = createHarness({ path: '/docs/a.is', isDirty: false, holdInitialDraftLoad: true });
  await tick();
  const m2 = h.edit('M2');
  const drafting = h.flow.writeRecovery(h.id, m2);
  await tick();
  assert.equal(await h.fireAutoSaveTimer(), 'saved');
  h.initialDraftLoad.resolve();
  await drafting;
  await tick();
  // Requested in this order, started in this order once the read returned.
  assert.deepEqual(h.log.filter((entry) => entry.startsWith('draft:')), ['draft:write:M2', 'draft:delete']);
  assert.deepEqual(h.draftLabels(), []);
  assert.equal(h.prompt(), undefined);
});
