// An owner's Vibe selection through the real child host and the real adapter;
// only the runtime, account and agent process are synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createVibeAdapter } from './host-vibe-adapter.mjs';
import { confinedRuntime, coreDir, featureDir, REQUESTS, sha } from './host-vibe-trusted.fixture.mjs';

const CHOSEN = 'deepseek-v4-1-flash-1017', EFFORT = 'xhigh', OTHER = 'zai-glm-5-3';
const otherModelsChange = ({ state }) => {
  const { [OTHER]: retired, ...rest } = REQUESTS;
  state.models = { 'added-later': ['high'], ...rest };
};

// Approves and sends one owner request around a change to what Vibe reports.
async function ownerSend(change, { when, kind = 'vibe', evidence = identities => identities } = {}) {
  const state = { provider: 'first-route' };
  const confined = confinedRuntime({ catalogOverride: snapshot => {
    for (const model of snapshot.payload.models) if (model.id === CHOSEN) model.provider = state.provider;
    return snapshot;
  } });
  const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: confined.runtime });
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-lease-'));
  const created = [];
  let changed = false;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, checkPlanApproval: () => true });
  host.registerAgentAdapter({ ...adapter, kind,
    readinessCheck: async context => {
      const { modelIdentities, ...ready } = await adapter.readinessCheck(context);
      return { ...ready, modelIdentities: changed ? evidence(modelIdentities) : modelIdentities };
    },
    createSession: async options => {
      created.push(options.selection);
      // The real launcher makes the child's retained home before it returns.
      fs.mkdirSync(path.join(rootDir, 'session-homes', options.childId), { recursive: true, mode: 0o700 });
      return adapter.createSession(options);
    } });
  const models = async () => {
    const listed = await host.refreshAgentModels({ kind });
    assert.equal(listed.ok, true, listed.error);
    return listed.json;
  };
  try {
    const before = await models();
    const request = { conversationId: 'owner-parent', agentKind: kind, targetMode: 'read-only', projectRoot: rootDir,
      message: 'synthetic request', intentId: 'vibe-owner-send', agentConfig: { kind, modelId: CHOSEN,
        effortId: EFFORT, catalogRevision: before.catalogRevision, runtimeRevision: before.runtimeRevision } };
    let after = null;
    const apply = async () => {
      changed = true;
      change({ state: confined.state, route: state });
      after = await models();
    };
    if (when === 'before approval') await apply();
    const approval = await host.commitOwnerDirectSend(request);
    if (when === 'after approval') {
      assert.equal(approval.ok, true, approval.error);
      await apply();
    }
    const deliver = () => host.send({ ...request, ownerDirectToken: approval.json.ownerDirectToken });
    const sent = approval.ok ? await deliver() : approval;
    if (sent.ok) await deliver();
    return { ok: sent.ok, error: sent.error ?? null, created, before, after, prompts: confined.recorder.prompts.length };
  } finally {
    try { await host.shutdown(); } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
  }
}
const chosenRow = listed => listed.modelOptions.find(model => model.id === CHOSEN);

test('a Vibe owner send survives changes to other models and is delivered once', async () => {
  for (const when of ['before approval', 'after approval']) {
    const sent = await ownerSend(otherModelsChange, { when });
    assert.notEqual(sent.after.catalogRevision, sent.before.catalogRevision);
    assert.equal(sent.ok, true, `${when}: ${sent.error}`);
    assert.equal(sent.created.length, 1, when);
    assert.equal(sent.prompts, 1, when);
    assert.equal(sent.created[0].modelId, CHOSEN);
    assert.equal(sent.created[0].effortId, EFFORT);
    assert.equal(sent.created[0].catalogRevision, sent.after.catalogRevision, 'Vibe is given its own current catalog');
  }
});

test('a Vibe owner send refuses a changed model, effort, account or runtime', async () => {
  for (const [reason, change, rowKept] of [
    ['its provider moved', ({ route }) => { route.provider = 'moved-route'; }, true],
    ['another account is signed in', ({ state }) => { state.proof.accountBindingDigest = sha('other-account'); }, true],
    ['the runtime changed', ({ state }) => { state.proof.runtimeRevision = sha('other-runtime'); }, true],
    ['the selected effort is gone', ({ state }) => { state.models = { ...REQUESTS, [CHOSEN]: ['high', 'max'] }; }, false],
    ['the selected model is gone', ({ state }) => {
      state.models = Object.fromEntries(Object.entries(REQUESTS).filter(([id]) => id !== CHOSEN)); }, false],
  ]) {
    for (const when of ['before approval', 'after approval']) {
      const refused = await ownerSend(change, { when });
      if (rowKept) assert.deepEqual(chosenRow(refused.after), chosenRow(refused.before), `${reason}: the row hides it`);
      assert.equal(refused.ok, false, `${reason}, ${when}`);
      assert.equal(refused.created.length, 0, `${reason}, ${when}`);
    }
  }
});

test('a Vibe owner send refuses a changed catalog without valid proof for every model', async () => {
  const without = id => identities => Object.fromEntries(Object.entries(identities).filter(([key]) => key !== id));
  for (const [reason, options] of [
    ['no identities', { evidence: () => undefined }],
    ['null identities', { evidence: () => null }],
    ['identities of the wrong type', { evidence: () => 'a'.repeat(64) }],
    ['no identity for the selected model', { evidence: without(CHOSEN) }],
    ['no identity for another model', { evidence: without('added-later') }],
    ['a malformed identity', { evidence: identities => ({ ...identities, [CHOSEN]: 'not-a-digest' }) }],
    ['a non-text identity', { evidence: identities => ({ ...identities, [CHOSEN]: [identities[CHOSEN]] }) }],
    ['an inherited identity', { evidence: identities => Object.create(identities) }],
    ['identities from another kind of agent', { kind: 'test-agent' }],
  ]) {
    for (const when of ['before approval', 'after approval']) {
      const refused = await ownerSend(otherModelsChange, { when, ...options });
      assert.equal(refused.ok, false, `${reason}, ${when}`);
      assert.equal(refused.created.length, 0, `${reason}, ${when}`);
    }
  }
});
