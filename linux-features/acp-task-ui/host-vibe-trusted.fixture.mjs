// Shared hermetic fixtures for the trusted-host Mistral Vibe tests. They stand in
// for the installed CLI's ACP surface, the confined runtime that serves the ordinary
// catalog, and the trusted launch seam. No provider and no real CLI are involved.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { createVibeAdapter } from './host-vibe-adapter.mjs';
import { observeVibeSessionAccount } from './host-vibe-acp-session.mjs';
import { vibeCredentialAccountBinding } from './host-vibe-credential.mjs';
import { VIBE_FIXTURE_EFFORTS } from './host-vibe-effort.fixture.mjs';
import { createVibeTrustedRuntime } from './host-vibe-trusted.mjs';

export const featureDir = path.dirname(fileURLToPath(import.meta.url));
export const coreDir = path.resolve(featureDir, '../../scripts/acp');
export const sha = text => createHash('sha256').update(text).digest('hex');
export const CREDENTIAL_SOURCE = 'vibe-home-env';
export const CREDENTIAL_BINDING = sha('synthetic-credential-binding');
export const ACCOUNT_BINDING = vibeCredentialAccountBinding({ source: CREDENTIAL_SOURCE,
  credentialBindingDigest: CREDENTIAL_BINDING });
export const IDENTITY = Object.freeze({ id: 'synthetic-trusted-account' });
export const ACCOUNT = Object.freeze({ status: 'ready', plan: { kind: 'api', name: 'synthetic-plan' } });
export const REQUESTS = Object.freeze({
  'mistral-large-4': ['high'],
  'zai-glm-5-3': ['high', 'max'],
  'deepseek-v4-1-flash-1017': ['high', 'xhigh', 'max'],
});
export const FULL_HOST = Object.freeze({ runHostCommands: true, readHost: true, writeHost: true });
const CONFINED_RUNTIME_DIGEST = sha('confined-runtime');
const CONFINED_PROOF = Object.freeze({ eligible: true, confinementVerified: true, cliVersion: '3.1.1',
  runtimeDigest: CONFINED_RUNTIME_DIGEST, runtimeRevision: CONFINED_RUNTIME_DIGEST,
  accountBindingDigest: ACCOUNT_BINDING, effortCapabilities: VIBE_FIXTURE_EFFORTS });

export function newRecorder() {
  return { serial: 0, frames: [], cwds: [], configs: [], prompts: [], permissionResponses: [], reaps: 0, launches: 0 };
}

// An in-process stand-in for the installed `vibe-acp` server. It answers the ACP
// surface the adapter uses and records what it receives. `reap` is the shape of the
// transport it runs behind: the trusted group reports emptiness without a run root;
// a confined run reports its run root removed.
export function fakeVibeAgent({ recorder, models = REQUESTS, identity = IDENTITY, permission = false,
  managedTool = null, outputChunks = ['synthetic reply'], reap = 'group' }) {
  const pair = createInMemoryTransportPair();
  const sessionId = `vibe-fixture-session-${recorder.serial += 1}`;
  let mode = 'ask', model = Object.keys(models)[0], thinking = models[model][0], pending = null;
  const config = () => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: mode,
      options: ['ask', 'accept-edits'].map(value => ({ value, name: value })) },
    { id: 'model', name: 'Model', type: 'select', currentValue: model,
      options: Object.keys(models).map(value => ({ value, name: value })) },
    { id: 'thinking', name: 'Thinking', type: 'select', currentValue: thinking,
      options: models[model].map(value => ({ value, name: value })) },
  ];
  const reply = (id, result) => pair.agent.send({ jsonrpc: '2.0', id, result });
  const finish = frame => {
    for (const text of outputChunks) {
      pair.agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    }
    reply(frame.id, { stopReason: 'end_turn' });
  };
  pair.agent.onMessage(frame => {
    recorder.frames.push(frame.method ?? 'response');
    if (frame.id === 'permission-fixture' && frame.result) {
      recorder.permissionResponses.push(frame.result);
      const waiting = pending;
      pending = null;
      if (waiting) finish(waiting);
      return;
    }
    if (frame.method === 'initialize') {
      reply(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } });
    } else if (frame.method === 'session/new') {
      recorder.cwds.push(frame.params?.cwd);
      reply(frame.id, { sessionId, configOptions: config() });
    } else if (frame.method === '_identity/read') reply(frame.id, structuredClone(identity));
    else if (frame.method === '_account/read') reply(frame.id, structuredClone(ACCOUNT));
    else if (frame.method === 'session/set_config_option') {
      recorder.configs.push({ configId: frame.params.configId, value: frame.params.value });
      if (frame.params.configId === 'mode') mode = frame.params.value;
      if (frame.params.configId === 'model') { model = frame.params.value; thinking = models[model][0]; }
      if (frame.params.configId === 'thinking') thinking = frame.params.value;
      reply(frame.id, { configOptions: config() });
    } else if (frame.method === 'session/prompt') {
      recorder.prompts.push(frame.params?.sessionId ?? null);
      if (permission) {
        pending = frame;
        if (managedTool !== null) pair.agent.send({ jsonrpc: '2.0', method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-tool',
            kind: 'other', status: 'in_progress', title: managedTool,
            rawInput: { operation: 'host-resource-summary' },
            _meta: { tool_name: managedTool, effect_kind: 'tool' } } } });
        pair.agent.send({ jsonrpc: '2.0', id: 'permission-fixture', method: 'session/request_permission',
          params: { sessionId, toolCall: managedTool !== null ? { toolCallId: 'fixture-tool' }
            : { toolCallId: 'fixture-tool', kind: 'execute', status: 'pending' },
            options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'always', name: 'Always', kind: 'allow_always' },
              { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] } });
      } else finish(frame);
    } else if (frame.method === 'session/close') reply(frame.id, {});
  });
  const client = pair.client;
  client.onLocalWrite = () => {};
  client.reap = async () => {
    recorder.reaps += 1;
    client.close();
    return reap === 'group' ? { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }
      : { status: 'CONFIRMED_EMPTY', runRootRemoved: true };
  };
  return client;
}

// The confined runtime that serves the ordinary catalog. Its proof carries the
// owner's normal account binding, and its catalog is the one ordinary discovery reads.
export function confinedRuntime({ recorder = newRecorder(), proof = {}, catalogOverride = null } = {}) {
  const state = { proof: { ...CONFINED_PROOF, ...proof }, models: REQUESTS };
  const owned = new WeakSet();
  const runtime = {
    async verifyRuntime() { return structuredClone(state.proof); },
    async readCatalog() {
      const snapshot = { schema: 1, source: 'vibe-account-catalog', runtimeDigest: state.proof.runtimeDigest,
        accountBindingDigest: state.proof.accountBindingDigest, observedAt: new Date().toISOString(),
        payload: { models: Object.entries(state.models).map(([id, levels]) => ({ id, label: id,
          capabilities: { function_calling: true }, parameters: { reasoning: levels } })) } };
      return catalogOverride === null ? snapshot : catalogOverride(structuredClone(snapshot));
    },
    async confirmSessionAccount({ transport, core, jobId }) {
      if (!owned.has(transport)) throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
      await observeVibeSessionAccount({ core, jobId, credentialSource: CREDENTIAL_SOURCE,
        credentialBindingDigest: CREDENTIAL_BINDING });
      return { confirmed: true };
    },
    async observeSessionCatalog({ transport }) {
      if (!owned.has(transport)) throw Error('VIBE_CATALOG_SESSION_UNAVAILABLE');
      return { observed: true };
    },
    async createConfinedTransport() {
      const transport = fakeVibeAgent({ recorder, models: state.models, reap: 'run-root' });
      owned.add(transport);
      return { confined: true, readOnlyMountVerified: true, isolatedWorktreeMountVerified: true, transport,
        async attestExecution() {} };
    },
    async shutdown() { return { confirmedEmpty: true }; },
  };
  return { runtime, state, recorder };
}

export async function installFixture(home) {
  const tool = path.join(home, 'tool');
  const python = path.join(home, 'python');
  await mkdir(path.join(tool, 'bin'), { recursive: true });
  await mkdir(path.join(tool, 'lib', 'site-packages'), { recursive: true });
  await mkdir(path.join(python, 'bin'), { recursive: true });
  await writeFile(path.join(tool, 'bin', 'vibe-acp'), '#!/usr/bin/env python3\nprint("synthetic")\n', { mode: 0o755 });
  await writeFile(path.join(tool, 'lib', 'site-packages', 'vibe_module.py'), 'VALUE = 1\n');
  await writeFile(path.join(python, 'bin', 'python3'), 'synthetic-interpreter\n', { mode: 0o755 });
  return { tool, python, entry: path.join(tool, 'bin', 'vibe-acp'), interpreter: path.join(python, 'bin', 'python3') };
}

// A complete trusted-host fixture: a synthetic installed CLI, the trusted runtime and
// its launch seam, the confined runtime that serves the ordinary catalog, and the
// adapter that carries both.
export async function trustedFixture(t, options = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-trusted-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const layout = await installFixture(home);
  const recorder = newRecorder();
  const inspect = async () => ({ root: layout.tool, entry: layout.entry, interpreter: layout.interpreter,
    pythonRoot: layout.python, siteDirectories: [path.join(layout.tool, 'lib', 'site-packages')],
    version: options.version ?? '3.1.1', nativeArchitecture: 'linux-amd64' });
  const trustedRuntime = createVibeTrustedRuntime({ home, env: options.env ?? {}, coreDir, inspect,
    probeEffort: async () => VIBE_FIXTURE_EFFORTS,
    readCredential: async () => Object.freeze({ source: CREDENTIAL_SOURCE,
      credentialBindingDigest: options.credentialBinding ?? CREDENTIAL_BINDING }),
    createTrustedHostTransport: async ({ trustedHost, diagnostics }) => {
      recorder.launches += 1;
      recorder.lastDiagnostics = diagnostics;
      const granted = trustedHost?.selection?.snapshot?.();
      if (granted?.accessMode !== 'trusted-full-host') return { ok: false, reason: 'VIBE_TRUSTED_SELECTION_MISSING' };
      recorder.lastGrant = granted;
      if (options.launchResult) {
        // Cloning would strip the local proof a refused launch carries.
        const { startupError, ...result } = options.launchResult;
        return { ...structuredClone(result), ...(startupError ? { startupError } : {}) };
      }
      const transport = fakeVibeAgent({ recorder, identity: options.sessionIdentity ?? IDENTITY,
        permission: options.permission === true, managedTool: options.managedTool ?? null, reap: 'group' });
      return { ok: true, transport, hostAccess: options.hostAccess ?? FULL_HOST };
    } });
  const confined = confinedRuntime({ proof: options.proof ?? {}, catalogOverride: options.catalogOverride ?? null });
  const adapter = await createVibeAdapter({ featureDir, coreDir, runtime: confined.runtime, trustedRuntime });
  t.after(() => adapter.shutdown({ deadlineMs: 5_000 }));
  const project = path.join(home, 'project');
  await mkdir(project, { recursive: true });
  const descriptor = (await trustedRuntime.trustedHostRuntimeDescriptor({ fresh: true })).descriptor;
  return { home, layout, recorder, confined, trustedRuntime, adapter, project, descriptor };
}

// The trusted-host object the host passes to a session, with a selection handle that
// has the fields the adapter checks. The host-level test uses the host's own object.
export function grantFor(fixture, { modelId = 'mistral-large-4', effortId = 'high',
  runtimeDigest = fixture.descriptor.runtimeDigest, revoked = false } = {}) {
  const snapshot = Object.freeze({ selectionId: 'fixture-selection', accessMode: 'trusted-full-host', routeId: 'vibe',
    agentKind: 'vibe', modelId, effortId, runtimeDigest, revokedAt: revoked ? new Date().toISOString() : null });
  const selection = Object.freeze({ snapshot: () => snapshot,
    assertCurrent() { if (revoked) throw Error('trusted-host selection was revoked'); return true; } });
  // The host passes its trusted-host object: the selection plus its current resolver.
  return Object.freeze({ selection, resolveCurrentSelection: () => selection });
}

export const selectionOf = (readiness, modelId = 'mistral-large-4', effortId = 'high') => ({
  modelId, effortId, catalogRevision: readiness.catalogRevision, runtimeRevision: readiness.runtimeRevision,
});
