// Provider-free coverage of the Grok trusted full-host route. A fixture stands in
// for the retained Grok executable: it is a copy of the Node binary placed at the
// retained path, and the CLI's own `agent --no-leader stdio` argument shape runs
// the fixture script `agent` from the descriptor's working directory. Everything
// else is production code: the runtime descriptor and proofs, the shared route
// registry and launcher, the stdio transport, the ACP core and the adapter.
import assert from 'node:assert/strict';
import { isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createGrokReadOnlyAdapter, grokHostCleanupComplete, grokTrustedHostPermission } from './host-grok-adapter.mjs';
import { CLI_VERSION, GROK_TRUSTED_HOST_ARGS, GROK_TRUSTED_HOST_CONFIG, GROK_TRUSTED_HOST_PROXY_BASE,
  createGrokRuntime } from './host-grok-runtime.mjs';
import { attestIsolatedWorkspaceClaim, createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { attachTrustedHostMcp } from './host-trusted-host-mcp.mjs';
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const MODELS = Object.freeze([
  { id: 'grok-4.7', name: 'Grok 4.7', efforts: ['xhigh', 'high'], defaultEffort: 'xhigh' },
  { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast', efforts: ['high', 'medium'], defaultEffort: 'medium' },
]);
// Not a credential: a recognisable value used to prove nothing copies the login.
const LOGIN_MARKER = 'fixture-login-marker';

const modelState = (current, effort, relabel = '') => ({ currentModelId: current,
  availableModels: MODELS.map((model) => ({ modelId: model.id, name: model.name + relabel,
    _meta: { supportsReasoningEffort: true, totalContextTokens: 500000, contextWindows: [500000],
      reasoningEffort: model.id === current ? effort : model.defaultEffort,
      reasoningEfforts: model.efforts.map((id) => ({ id, label: id })) } })) });

// The retained "grok": argv is [node, agent, --no-leader, stdio]. The CLI starts
// on its default model and effort and only moves when the session says so.
const FIXTURE_AGENT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.env.HOME;
const log = (event, detail = {}) => fs.appendFileSync(path.join(home, 'fixture.log'),
  JSON.stringify({ event, pid: process.pid, ...detail }) + '\n');
let mode = {};
try { mode = JSON.parse(fs.readFileSync(path.join(home, 'fixture-mode.json'), 'utf8')); } catch {}
const models = ${JSON.stringify(MODELS)};
const state = { model: 'grok-4.7', effort: 'xhigh' };
log('start', { argv: [path.basename(process.argv[1]), ...process.argv.slice(2)], cwd: process.cwd(),
  uid: process.getuid(), env: { HOME: process.env.HOME, retry: process.env.GROK_TURN_TRANSIENT_RETRY,
    mcps: process.env.GROK_CLAUDE_MCPS_ENABLED,
    secrets: Object.keys(process.env).filter((key) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key)) } });
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const catalog = () => ({ currentModelId: state.model, availableModels: models.map((model) => ({
  modelId: model.id, name: model.name + (mode.relabel || ''),
  _meta: { supportsReasoningEffort: true, totalContextTokens: 500000, contextWindows: [500000],
    reasoningEffort: model.id === state.model ? state.effort : model.defaultEffort,
    reasoningEfforts: model.efforts.map((id) => ({ id, label: id })) } })) });
const options = () => [
  { id: 'model', name: 'Model', type: 'select', currentValue: state.model,
    options: models.map((model) => ({ value: model.id, name: model.name })) },
  { id: 'reasoning_effort', name: 'Effort', type: 'select', currentValue: state.effort,
    options: models.find((model) => model.id === state.model).efforts.map((id) => ({ value: id, name: id })) }];
let session = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    log('initialize');
    send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: 'Grok Build', version: '${CLI_VERSION}' },
      _meta: { agentVersion: '${CLI_VERSION}', modelState: catalog() } } });
  } else if (frame.method === 'session/new') {
    session = frame.params;
    log('session/new', { cwd: frame.params.cwd, mcpServers: (frame.params.mcpServers || []).map((server) => server.name) });
    send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'grok-host-session', configOptions: options() } });
  } else if (frame.method === 'session/set_config_option') {
    log('set', { configId: frame.params.configId, value: frame.params.value });
    if (!(mode.ignoreModelSwitch && frame.params.configId === 'model')) {
      if (frame.params.configId === 'model') {
        state.model = frame.params.value;
        state.effort = models.find((model) => model.id === state.model).defaultEffort;
      } else state.effort = frame.params.value;
    }
    send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
  } else if (frame.method === 'session/prompt') {
    log('prompt', { model: state.model, effort: state.effort, cwd: session.cwd,
      text: JSON.stringify(frame.params.prompt) });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'grok-host-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'grok host ok' } } } });
    send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  } else if (frame.method === 'session/close') {
    log('close');
    send({ jsonrpc: '2.0', id: frame.id, result: {} });
  }
});
if (mode.ignoreEof) { process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); }
else process.stdin.on('end', () => process.exit(0));
`;

async function scratchRoot() {
  const base = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'codex-desktop-dev');
  try { await mkdir(base, { recursive: true }); return await mkdtemp(path.join(base, 'grok-host-')); }
  catch { return mkdtemp(path.join(os.tmpdir(), 'grok-host-')); }
}

const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');
const loginText = (expiresAt, { refresh = true } = {}) => JSON.stringify({ 'https://auth.x.ai::fixture': {
  auth_mode: 'oidc', key: LOGIN_MARKER, ...(refresh ? { refresh_token: LOGIN_MARKER } : {}),
  expires_at: new Date(expiresAt).toISOString() } });

async function createFixture(t) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
    t.skip('Linux host launcher required');
    return null;
  }
  const root = await realpath(await scratchRoot());
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  await mkdir(home, { mode: 0o700 });
  const locations = { root: path.join(home, '.grok/bin'), cli: path.join(home, '.grok/bin/grok') };
  await mkdir(locations.root, { recursive: true });
  await copyFile(process.execPath, locations.cli);
  await chmod(locations.cli, 0o500);
  await writeFile(path.join(home, 'agent'), FIXTURE_AGENT);
  const auth = path.join(home, '.grok/auth.json');
  await writeFile(auth, loginText(Date.now() + 6 * 3_600_000), { mode: 0o600 });
  const project = path.join(root, 'project');
  const copy = path.join(project, 'tmp/worktrees/copy');
  await mkdir(path.join(copy, '.git'), { recursive: true });
  const cliSha256 = await sha256(locations.cli);
  const log = async () => (await readFile(path.join(home, 'fixture.log'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const setMode = (value) => writeFile(path.join(home, 'fixture-mode.json'), JSON.stringify(value));
  return { root, home, locations, auth, project, copy, cliSha256, log, setMode,
    runtime: () => createGrokRuntime({ featureDir, coreDir, home, env: { PATH: '/usr/bin:/bin' } }) };
}

async function gone(pid) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

// The host's own wiring, reproduced: one registry, one active registry, and a
// launcher that consumes the owner selection exactly as the host does.
async function createHarness(t, fixture, { hooks = true, routeRegistered = true } = {}) {
  const runtime = fixture.runtime();
  const routes = createTrustedHostRoutes();
  let route = null;
  if (routeRegistered) {
    const minted = await runtime.trustedHostRuntimeDescriptor();
    assert.equal(minted.ok, true, minted.reason);
    const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
    assert.equal(registered.ok, true, registered.reason);
    route = registered.route;
  }
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const select = (config, turnId) => {
    const selected = createTrustedHostSelection({ currentGrant: () => ({ active: true, taskId: 'task', turnId,
      ownerEpoch: 1, agentConfigs: [config] }), route, agentConfig: config, osUid: process.getuid(), bootId });
    assert.equal(selected.ok, true, selected.reason);
    return selected.selection;
  };
  const registry = createTrustedHostActiveRegistry();
  const counts = { confined: 0, host: 0, hostProofs: 0 };
  const installed = await runtime.verifyTrustedHostRuntime({ fresh: true });
  assert.equal(installed.eligible, true, installed.reason);
  const confinedProof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    egressVerified: true, cliVersion: installed.cliVersion, cliSha256: fixture.cliSha256, runtimeRevision: 'b'.repeat(64) };
  const mcp = { enabled: false }, hostProof = {};
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async () => confinedProof,
    resolveReadOnlyTarget: async () => '/workspace',
    drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    // Discovery is the only confined launch; a host session must never reach it.
    createConfinedTransport: async () => {
      counts.confined += 1;
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) {
          scripted.sendResult(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } },
            agentInfo: { name: 'Grok Build', version: CLI_VERSION },
            _meta: { agentVersion: CLI_VERSION, modelState: modelState('grok-4.7', 'xhigh') } });
        },
        'session/new'(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: 'confined-session', configOptions:
            [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
              type: 'select', currentValue: value, options: [{ value, name: value }] })) });
        },
      } });
      return { transport: pair.client, confined: true, networkAvailable: true,
        runtimeIdentity: { cliVersion: installed.cliVersion, cliSha256: fixture.cliSha256, runtimeRevision: confinedProof.runtimeRevision } };
    },
    ...(hooks ? {
      createTrustedHostTransport: async ({ childId, workspaceClaim, worktree, projectRoot, assertTargetCurrent, trustedHost }) => {
        counts.host += 1;
        let claim = workspaceClaim;
        if (workspaceClaim.targetMode === 'isolated-worktree') {
          const attested = attestIsolatedWorkspaceClaim({ claim, sourceRoot: projectRoot, worktree, assertTargetCurrent });
          assert.equal(attested.ok, true, attested.reason);
          claim = attested.claim;
        }
        const launched = await createTrustedHostTransportForSelection({ selection: trustedHost.selection, routes,
          sessionId: childId, StdioJsonRpcTransport, workspaceClaim: claim, activeRegistry: registry,
          assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000 });
        if (!launched.ok || !mcp.enabled) return launched;
        return { ...launched, transport: await attachTrustedHostMcp(launched.transport, { featureDir, coreDir,
          workspaceClaim: claim, projectRoot, childId, route: 'grok-build',
          env: { HOME: fixture.root, XDG_CONFIG_HOME: path.join(fixture.root, 'config') } }) };
      },
      verifyTrustedHostRuntime: async (options) => { counts.hostProofs += 1;
        return { ...await runtime.verifyTrustedHostRuntime(options), ...hostProof }; },
    } : {}) });
  t.after(() => adapter.shutdown());
  const discovered = await adapter.discoverModelOptions();
  assert.equal(discovered.refreshed, true, JSON.stringify(discovered));
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const selectionFor = (config) => ({ modelId: config.modelId, effortId: config.effortId,
    catalogRevision: ready.catalogRevision, runtimeRevision: confinedProof.runtimeRevision });
  const sessionRequest = (config, targetMode, extra = {}) => ({ childId: 'grok-host-child', parentTaskId: 'task',
    projectRoot: fixture.project, targetMode, selection: selectionFor(config),
    target: targetMode === 'read-only' ? '/workspace' : fixture.copy,
    ...(targetMode === 'isolated-worktree' ? { worktree: { path: fixture.copy, sourcePath: fixture.project,
      lifecycleState: 'active', creatorChildId: 'copy' }, writerScopeAuthority: { schema: 1, isCurrent: () => true } } : {}),
    ...extra });
  return { adapter, counts, select, runtime, routes, mcp, sessionRequest, ready, confinedProof, hostProof };
}

const FAST = Object.freeze({ kind: 'grok-build', modelId: 'grok-4.7-build-fast', effortId: 'high' });

test('the Grok host descriptor binds the system CLI and carries no model, sandbox or credential', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const runtime = fixture.runtime();
  const minted = await runtime.trustedHostRuntimeDescriptor();
  assert.equal(minted.ok, true, minted.reason);
  const { descriptor } = minted;
  assert.equal(descriptor.agentKind, 'grok-build');
  assert.equal(descriptor.command, fixture.locations.cli);
  assert.equal(descriptor.cwd, fixture.home);
  assert.equal(descriptor.executableSha256, fixture.cliSha256);
  assert.deepEqual(descriptor.args, [...GROK_TRUSTED_HOST_ARGS]);
  assert.equal(descriptor.args.some((arg) => /model|effort|bwrap|sandbox/i.test(arg)), false);
  assert.equal(descriptor.env.HOME, fixture.home);
  assert.equal(descriptor.env.GROK_AUTH_PATH, fixture.auth);
  assert.equal(descriptor.env.GROK_CLI_CHAT_PROXY_BASE_URL, GROK_TRUSTED_HOST_PROXY_BASE);
  assert.notEqual(descriptor.env.GROK_HOME, path.join(fixture.home, '.grok'));
  assert.equal(await readFile(path.join(descriptor.env.GROK_HOME, 'config.toml'), 'utf8'), GROK_TRUSTED_HOST_CONFIG);
  assert.equal(descriptor.env.GROK_TURN_TRANSIENT_RETRY, '0');
  assert.equal(descriptor.env.GROK_CLAUDE_MCPS_ENABLED, '0');
  assert.deepEqual(Object.keys(descriptor.env).filter((key) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key)), []);
  assert.equal(JSON.stringify(descriptor).includes(LOGIN_MARKER), false);

  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor });
  assert.equal(registered.ok, true, registered.reason);
  assert.equal(registered.route.kind, 'grok-build');
  assert.deepEqual([...registered.route.accessModes], ['trusted-full-host']);
  assert.equal(registered.route.launchReady, true);
});

test('a changed private Grok host profile blocks the cached runtime proof', async t => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const runtime = fixture.runtime();
  const minted = await runtime.trustedHostRuntimeDescriptor();
  assert.equal(minted.ok, true, minted.reason);
  assert.equal((await runtime.verifyTrustedHostRuntime()).eligible, true);
  await writeFile(path.join(minted.descriptor.env.GROK_HOME, 'config.toml'),
    '[endpoints]\ncli_chat_proxy_base_url = "https://fixture.invalid/v1"\n');
  const changed = await runtime.verifyTrustedHostRuntime();
  assert.equal(changed.eligible, false);
  assert.match(changed.reason, /GROK_TRUSTED_HOST_PROFILE_CHANGED/);
  assert.equal((await runtime.trustedHostRuntimeDescriptor()).ok, false);
});

test('Grok marketplace bookkeeping does not disable the trusted-host route', async t => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const runtime = fixture.runtime();
  const initial = await runtime.trustedHostRuntimeDescriptor();
  assert.equal(initial.ok, true, initial.reason);
  const config = path.join(initial.descriptor.env.GROK_HOME, 'config.toml');
  const generated = '[marketplace]\ndefault_skills_installs_purged = true\n' +
    'official_marketplace_auto_installed = true\n[[marketplace.sources]]\n' +
    'name = "official"\ngit = "https://example.com/marketplace.git"\n' +
    '[endpoints]\ncli_chat_proxy_base_url = "' + GROK_TRUSTED_HOST_PROXY_BASE + '"\n';
  await writeFile(config, generated);
  const refreshed = await runtime.trustedHostRuntimeDescriptor();
  assert.equal(refreshed.ok, true, refreshed.reason);
  assert.equal(refreshed.descriptor.runtimeDigest, initial.descriptor.runtimeDigest);
  assert.equal((await runtime.verifyTrustedHostRuntime()).eligible, true);
  assert.equal(await readFile(config, 'utf8'), generated, 'inspection does not rewrite the running profile');

  for (const unsafe of [
    generated.replace(GROK_TRUSTED_HOST_PROXY_BASE, 'https://example.invalid/v1'),
    generated.replace('[endpoints]', '[endpoints]\nunexpected = true'),
    generated.replace('[endpoints]', '[endpoints]\ncli_chat_proxy_base_url = "https://example.invalid/v1"'),
    generated.replace('https://example.com/marketplace.git', 'https://user:pass@example.com/repo.git'),
    generated + '\n[other]\ncommand = "unexpected"\n',
  ]) {
    await writeFile(config, unsafe);
    assert.equal((await runtime.trustedHostRuntimeDescriptor()).ok, false);
    assert.equal((await runtime.verifyTrustedHostRuntime()).eligible, false);
  }
});

test('a changed system executable invalidates the old descriptor and can be refreshed', async t => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const minted = await fixture.runtime().trustedHostRuntimeDescriptor();
  assert.equal(minted.ok, true, minted.reason);
  await chmod(fixture.locations.cli, 0o700);
  await writeFile(fixture.locations.cli, Buffer.concat([await readFile(fixture.locations.cli), Buffer.from('x')]));
  await chmod(fixture.locations.cli, 0o500);
  const stale = await registerTrustedHostRuntimeRoute({ routes: createTrustedHostRoutes(), descriptor: minted.descriptor });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'command-digest-mismatch');
  const refreshed = await fixture.runtime().trustedHostRuntimeDescriptor();
  assert.equal(refreshed.ok, true, refreshed.reason);
  assert.notEqual(refreshed.descriptor.executableSha256, minted.descriptor.executableSha256);
  await rm(fixture.locations.cli);
  const missing = await fixture.runtime().trustedHostRuntimeDescriptor();
  assert.equal(missing.ok, false);
});

test('the owner login is proved per session and is never copied or printed', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const proof = () => fixture.runtime().verifyTrustedHostRuntime({ fresh: true });
  const good = await proof();
  assert.equal(good.eligible, true, good.reason);
  assert.equal(good.loginRefreshable, true);
  assert.equal(JSON.stringify(good).includes(LOGIN_MARKER), false);

  // A login the pinned CLI can renew is acceptable even after its access token ends.
  await writeFile(fixture.auth, loginText(Date.now() - 60_000), { mode: 0o600 });
  assert.equal((await proof()).eligible, true);
  await writeFile(fixture.auth, loginText(Date.now() - 60_000, { refresh: false }), { mode: 0o600 });
  const expired = await proof();
  assert.equal(expired.eligible, false);
  assert.match(expired.reason, /cannot renew/);
  assert.equal(JSON.stringify(expired).includes(LOGIN_MARKER), false);

  await writeFile(fixture.auth, loginText(Date.now() + 3_600_000), { mode: 0o644 });
  await chmod(fixture.auth, 0o644);
  assert.match((await proof()).reason, /owner-only/);
  await rm(fixture.auth);
  assert.match((await proof()).reason, /missing/);
  // Registration is identity only, so a missing login does not unregister the route.
  assert.equal((await fixture.runtime().trustedHostRuntimeDescriptor()).ok, true);
});

test('a selected model and effort run the system CLI on the host', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const harness = await createHarness(t, fixture);
  assert.equal(harness.adapter.trustedHost, true);
  assert.deepEqual([...harness.adapter.trustedHostTargetModes], ['read-only', 'isolated-worktree', 'current-branch']);
  const selection = harness.select(FAST, 'turn-1');
  const created = await harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection } });
  assert.equal(created.accessMode, 'trusted-full-host');
  assert.equal(created.observedModelId, FAST.modelId);
  assert.equal(created.observedEffortId, FAST.effortId);
  assert.equal(created.observedConfigSource, 'acp-session-config-echo:config-options');

  await assert.rejects(harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'read-only'),
    childId: 'grok-overlapping-child', trustedHost: { selection: harness.select(FAST, 'turn-overlap') } }),
  error => isBeforeTransportRefusal(error) && error.code === 'ACP_TRUSTED_HOST_CONCURRENCY_REFUSED');

  const sent = await harness.adapter.sendMessage({ childId: 'grok-host-child', sessionId: created.sessionId,
    jobId: created.jobId, text: 'report host evidence' });
  assert.equal(sent.turnComplete, true);
  assert.equal(sent.messages[0].text, 'grok host ok');
  const events = await fixture.log();
  const start = events.find((event) => event.event === 'start');
  assert.deepEqual(start.argv, ['agent', '--no-leader', 'stdio']);
  assert.equal(start.uid, process.getuid());
  assert.equal(start.cwd, fixture.home);
  assert.equal(start.env.HOME, fixture.home);
  assert.equal(start.env.retry, '0');
  assert.deepEqual(start.env.secrets, []);
  // The session opens in the owner's real project, not an empty /workspace.
  assert.deepEqual(events.filter((event) => event.event === 'session/new').map((event) => event.cwd), [fixture.project]);
  // The CLI started on its default model; the exact selection is applied and
  // echoed before the only prompt, and the prompt runs on that selection.
  assert.deepEqual(events.map((event) => event.event === 'set' ? `set:${event.configId}=${event.value}` : event.event)
    .filter((name) => name !== 'start'),
  ['initialize', 'session/new', 'set:model=grok-4.7-build-fast', 'set:reasoning_effort=high', 'prompt']);
  const prompt = events.find((event) => event.event === 'prompt');
  assert.deepEqual([prompt.model, prompt.effort, prompt.cwd], [FAST.modelId, FAST.effortId, fixture.project]);
  assert.match(prompt.text, /report host evidence/);
  assert.equal(harness.counts.host, 2, 'one launch and one pre-transport refusal');
  assert.equal(harness.counts.confined, 1, 'only model discovery is confined');

  const closed = await harness.adapter.shutdown();
  assert.equal(closed.confirmedEmpty, true);
  assert.equal(await gone(start.pid), true);
});

test('an isolated copy session starts in that clone and a Grok that outlives EOF is stopped by SIGTERM', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  await fixture.setMode({ ignoreEof: true });
  const harness = await createHarness(t, fixture);
  const selection = harness.select(FAST, 'turn-copy');
  const created = await harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'isolated-worktree'),
    trustedHost: { selection } });
  assert.equal(created.accessMode, 'trusted-full-host');
  const events = await fixture.log();
  assert.deepEqual(events.filter((event) => event.event === 'session/new').map((event) => event.cwd), [fixture.copy]);
  const sent = await harness.adapter.sendMessage({ childId: 'grok-host-child', sessionId: created.sessionId,
    jobId: created.jobId, text: 'edit the clone' });
  assert.equal(sent.turnComplete, true);

  // Ordinary cancel: SIGTERM is Grok's designed stop, so it is not an escalation.
  const cancelled = await harness.adapter.cancel({ childId: 'grok-host-child', sessionId: created.sessionId,
    jobId: sent.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.equal(await gone(events.find((event) => event.event === 'start').pid), true);
});

test('the host selection, not a prompt or role, decides the launcher and a refusal never falls back', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;

  // An adapter without the host hooks advertises nothing and refuses a selection.
  const plain = await createHarness(t, fixture, { hooks: false });
  assert.equal(plain.adapter.trustedHost, false);
  assert.deepEqual([...plain.adapter.trustedHostTargetModes], []);
  await assert.rejects(plain.adapter.createSession({ ...plain.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection: {} } }), /trusted-host selection or host launcher is unavailable/);
  assert.equal(plain.counts.confined, 1);

  // A revoked grant is a refusal: nothing spawns and the confined launcher stays idle.
  const harness = await createHarness(t, fixture);
  const selection = harness.select(FAST, 'turn-revoked');
  selection.revoke('owner revoked');
  await assert.rejects(harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection } }), (error) => error.code === 'ACP_TRUSTED_HOST_SELECTION_RETIRED' &&
    error.launchReason === 'selection-not-ready');
  assert.equal(harness.counts.confined, 1);
  assert.deepEqual(await fixture.log(), []);

  // Without a selection the ordinary confined launcher is used and no host process starts.
  const ordinary = await harness.adapter.createSession({
    ...harness.sessionRequest({ kind: 'grok-build', modelId: 'grok-4.7', effortId: 'xhigh' }, 'read-only'),
    childId: 'grok-ordinary' });
  assert.equal(ordinary.accessMode, undefined);
  assert.equal(harness.counts.host, 1);
  assert.equal(harness.counts.confined, 2);
  assert.deepEqual(await fixture.log(), []);
});

test('a launch bound to another model or effort than the child selected is reaped before any prompt', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const harness = await createHarness(t, fixture);
  const owner = { kind: 'grok-build', modelId: 'grok-4.7', effortId: 'high' };
  const selection = harness.select(owner, 'turn-mismatch');
  await assert.rejects(harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection } }), (error) => error.code === 'GROK_TRUSTED_HOST_LAUNCH_REFUSED' &&
    error.cleanupConfirmed === true);
  const events = await fixture.log();
  assert.deepEqual(events.map((event) => event.event), ['start']);
  assert.equal(await gone(events[0].pid), true);
  assert.equal((await harness.adapter.shutdown()).confirmedEmpty, true);
});

test('an unconfirmed model echo, a changed catalog or an unusable login stops the session before a prompt', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const harness = await createHarness(t, fixture);
  const open = (turn) => harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection: harness.select(FAST, turn) } });

  await fixture.setMode({ ignoreModelSwitch: true });
  await assert.rejects(open('turn-echo'), /did not confirm the requested config value|did not confirm the selected model and effort/);
  let events = await fixture.log();
  assert.equal(events.some((event) => event.event === 'prompt'), false);
  assert.equal(await gone(events[0].pid), true);

  await rm(path.join(fixture.home, 'fixture.log'));
  await fixture.setMode({ relabel: ' (changed)' });
  await assert.rejects(open('turn-catalog'), /did not advertise the owner's selected model, effort and catalog/);
  events = await fixture.log();
  assert.equal(events.some((event) => ['session/new', 'prompt'].includes(event.event)), false);
  assert.equal(await gone(events[0].pid), true);

  // The login proof runs before launch, so nothing spawns. A fresh runtime avoids the proof window.
  await rm(path.join(fixture.home, 'fixture.log'));
  await fixture.setMode({});
  const stale = await createHarness(t, fixture);
  await writeFile(fixture.auth, loginText(Date.now() - 60_000, { refresh: false }), { mode: 0o600 });
  assert.equal((await stale.runtime.verifyTrustedHostRuntime({ fresh: true })).eligible, false);
  await assert.rejects(stale.adapter.createSession({ ...stale.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection: stale.select(FAST, 'turn-login') } }), /cannot renew/);
  assert.deepEqual(await fixture.log(), []);
});

test('selected host MCP tools reach the Grok session only through the host broker', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const harness = await createHarness(t, fixture);
  harness.mcp.enabled = true;
  const selection = harness.select(FAST, 'turn-mcp');
  const created = await harness.adapter.createSession({ ...harness.sessionRequest(FAST, 'read-only'),
    trustedHost: { selection } });
  const events = await fixture.log();
  assert.deepEqual(events.filter((event) => event.event === 'session/new').map((event) => event.mcpServers),
    [['codex-project-tools']]);
  assert.equal(created.accessMode, 'trusted-full-host');
  assert.equal((await harness.adapter.shutdown()).confirmedEmpty, true);
});

test('native Grok prompts are answered once, for the active exact session only', () => {
  const permission = (extra = {}) => ({ sessionId: 's1', toolCall: { toolCallId: 'call-1' },
    options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' },
      { kind: 'reject_once', optionId: 'no' }], ...extra });
  const job = (extra = {}) => ({ sessionId: 's1', phase: 'TURN_ACTIVE', stopIntent: 'NONE', ...extra });
  assert.equal(grokTrustedHostPermission(permission(), job()), 'once');
  assert.equal(grokTrustedHostPermission(permission(), job({ stopIntent: 'CANCEL_REQUESTED' })), null);
  assert.equal(grokTrustedHostPermission(permission(), job({ phase: 'READY' })), null);
  assert.equal(grokTrustedHostPermission(permission({ sessionId: 'other' }), job()), null);
  assert.equal(grokTrustedHostPermission(permission({ toolCall: {} }), job()), null);
  assert.equal(grokTrustedHostPermission(permission({ options: [{ kind: 'allow_always', optionId: 'always' }] }), job()), null);
  assert.equal(grokTrustedHostPermission(permission({ options: [{ kind: 'allow_once', optionId: 'a' },
    { kind: 'allow_once', optionId: 'b' }] }), job()), null);
});

test('host cleanup counts only the launcher-confirmed owned group and refuses SIGKILL unless allowed', () => {
  const clean = { status: 'CONFIRMED_EMPTY', remainingMembers: 0, terminationSignal: null,
    trustedHost: { confirmed: true, wireProcessGroupEmpty: true } };
  assert.equal(grokHostCleanupComplete(clean), true);
  assert.equal(grokHostCleanupComplete({ ...clean, terminationSignal: 'SIGTERM' }), true);
  assert.equal(grokHostCleanupComplete({ ...clean, terminationSignal: 'SIGKILL' }), false);
  assert.equal(grokHostCleanupComplete({ ...clean, terminationSignal: 'SIGKILL' }, { allowEscalated: true }), true);
  assert.equal(grokHostCleanupComplete({ ...clean, trustedHost: { confirmed: false, wireProcessGroupEmpty: true } }), false);
  assert.equal(grokHostCleanupComplete({ ...clean, remainingMembers: 1 }), false);
  assert.equal(grokHostCleanupComplete({ status: 'CONFIRMED_EMPTY', remainingMembers: 0 }), false);
  // A launch that failed has only the bare wire result, which still proves emptiness.
  assert.equal(grokHostCleanupComplete({ status: 'CONFIRMED_EMPTY', remainingMembers: 0 }, { wireOnly: true }), true);
  assert.equal(grokHostCleanupComplete({ status: 'UNPROVEN', remainingMembers: null }, { wireOnly: true }), false);
});

test('a Grok session is not prompted after the runtime that launched it changes', async (t) => {
  const fixture = await createFixture(t);
  if (fixture === null) return;
  const harness = await createHarness(t, fixture);
  const prompts = async () => (await fixture.log()).filter((row) => row.event === 'prompt').length;
  const open = async (childId, host) => ({ childId, ...await harness.adapter.createSession({ childId,
    ...harness.sessionRequest(host ? FAST : { kind: 'grok-build', modelId: 'grok-4.7', effortId: 'xhigh' }, 'read-only'),
    ...(host ? { trustedHost: { selection: harness.select(FAST, 'turn-drift') } } : {}), childId }) });
  const host = await open('grok-host-drift', true), confined = await open('grok-confined-drift', false);
  const before = await prompts();
  // Each session is judged by its own route: a change of one leaves the other alone.
  await assertRuntimeChangeStopsSession(harness.adapter, confined, { prompts: () => before,
    change: (runtimeRevision) => { harness.confinedProof.runtimeRevision = runtimeRevision; } });
  await assertRuntimeChangeStopsSession(harness.adapter, host, { prompts: () => before,
    change: (runtimeRevision) => { harness.hostProof.runtimeRevision = runtimeRevision; } });
  assert.equal(await prompts(), before, 'no prompt reached either process');
});
