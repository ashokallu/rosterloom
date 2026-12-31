// Provider-free: an official AGY CLI update replaces the executable under a
// live grant. The real service, adapter and launcher drive a scripted ACP peer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAgyReadOnlyAdapter, probeAgyHostModelOptions } from './host-agy-adapter.mjs';
import { AGY_ROLE_ID, agyCredentialHome, agyUpdateIdentity } from './host-agy-runtime.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { boundedTrustedHostRouteRefresh, modelRouteRefreshOutcome, refreshHarnessTrustedHostRuntimeRoute,
  verifySystemTrustedHostSelection } from './host-runtime.mjs';
import { createTrustedHostRoutes, createTrustedHostSelection, evaluateRuntimeUpdate, isTrustedHostSuccessor,
  succeedTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const featureDir = fileURLToPath(new URL('.', import.meta.url));
const coreDir = fileURLToPath(new URL('../../scripts/acp/', import.meta.url));
const ROUTE = 'agy-trusted-host';
const MODEL = 'gemini-4-argon';

const peer = `const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const state = { mode: 'default', model: '${MODEL}', thinking_level: 'high' };
const select = (id, category, value) => ({ id, name: id, type: 'select', category, currentValue: state[id],
  options: [{ value, name: value }] });
const configOptions = () => [select('mode', 'mode', 'default'), select('model', 'model', '${MODEL}'),
  select('thinking_level', 'thought_level', 'high')];
const session = 'peer-' + process.pid;
// Fixed at process start, like the executable image a live session runs.
const version = fs.readFileSync('version', 'utf8');
let turns = 0;
rl.on('line', line => {
  const frame = JSON.parse(line);
  const reply = result => send({ jsonrpc: '2.0', id: frame.id, result });
  if (frame.method === 'initialize') reply({ protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
    authMethods: [{ id: 'oauth-personal', type: 'agent', name: 'Personal OAuth' }] });
  else if (frame.method === 'session/new') reply({ sessionId: session, configOptions: configOptions() });
  else if (frame.method === 'session/set_config_option') {
    state[frame.params.configId] = frame.params.value; reply({ configOptions: configOptions() });
  } else if (frame.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'peer ' + version + ' turn ' + ++turns } } } });
    reply({ stopReason: 'end_turn' });
  } else if (frame.id !== undefined) reply({});
});
process.stdin.on('end', () => process.exit(0));
`;

async function fixture(t, { updateAnchor = 'c'.repeat(64), attest = {}, routeChecksBeforeRegister = 1,
  routeCheckDeadlineMs = 10_000, adapt = value => value } = {}) {
  let routeChecks = 0;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agy-roll-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'agy');
  const routes = createTrustedHostRoutes();
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    trustedHostReady: true, runtimeRevision: null, serverVersion: 'fixture' };
  let models = `${MODEL}-high  Gemini 4 Argon (High)\n`;
  // Replace the file at its path, as the CLI updater does; a running peer keeps its image.
  const install = async (version, { at = command, anchor = updateAnchor, env = {}, offered = null, attest = {},
    descriptorRevision = hash(`revision ${version}`) } = {}) => {
    await copyFile(process.execPath, at + '.next'); await appendFile(at + '.next', version);
    await chmod(at + '.next', 0o755); await rename(at + '.next', at);
    await writeFile(path.join(root, 'version'), version);
    const digest = hash(await readFile(at));
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'agy', command: at, args: ['-e', peer], cwd: root,
      env: { PATH: '/usr/bin:/bin', ...env }, executableSha256: digest, dependencyClosureDigest: digest,
      updateAnchor: anchor, runtimeRevision: descriptorRevision,
      ...(attest === null ? {} : { updateIdentity: { fixed: hash('fixed'), account: hash('account-one'),
        components: [{ name: 'cli', path: at, slot: at, owner: process.getuid(), sha256: digest }], ...attest } }) });
    assert.equal(minted.ok, true, minted.reason);
    proof.runtimeRevision = hash(`revision ${version}`);
    proof.updateIdentity = minted.descriptor.updateIdentity ?? null;
    if (offered !== null) models = offered;
    return minted.descriptor;
  };
  const register = async descriptor => {
    const registered = await registerTrustedHostRuntimeRoute({ routes, routeId: ROUTE, descriptor, replaceExisting: true });
    assert.equal(registered.ok, true, registered.reason);
    return registered.route;
  };
  await register(await install('one', { attest }));

  let pending = null, unverifiable = null, duringRefresh = null, launches = 0, service;
  const adapter = await createAgyReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async () => ({ ...proof }),
    createLeasedTransport: async () => assert.fail('no confined lease in this fixture'),
    discoverCatalog: () => probeAgyHostModelOptions(async () => ({ stdout: models,
      runtimeRevision: proof.runtimeRevision })),
    createTrustedHostTransport: ({ trustedHost, childId, workspaceClaim }) => {
      launches++;
      return createTrustedHostTransportForSelection({ selection: trustedHost.selection,
        resolveCurrentSelection: trustedHost.resolveCurrentSelection, routes, workspaceClaim,
        sessionId: childId, StdioJsonRpcTransport, readyTimeoutMs: 10_000 });
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: proof.runtimeRevision } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  service = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), storeFactory: createChildTaskStore,
    trustedHostRoutes: routes, readAcpControlState: () => ({ enabled: true, generation: 1 }),
    // Bounded and reported exactly as the production host does it, so a throw
    // reaches the service as a failed check.
    refreshTrustedHostRouteForModel: async () => modelRouteRefreshOutcome(await boundedTrustedHostRouteRefresh(async () => {
      await duringRefresh?.(service);
      // The production refresh, fed a runtime that cannot be verified right now.
      if (unverifiable !== null) return refreshHarnessTrustedHostRuntimeRoute({ kind: 'agy', routes,
        runtime: { trustedHostRuntimeDescriptor: async () => unverifiable } });
      if (pending !== null && ++routeChecks >= routeChecksBeforeRegister) await register(pending);
      return { ok: true };
    }, routeCheckDeadlineMs), 1) });
  service.registerAgentAdapter(adapt(adapter, proof));
  t.after(async () => { await service.shutdown?.(); await adapter.shutdown(); });

  const grant = async turnId => {
    const draft = { conversationId: 'task', projectRoot: root, agentKinds: ['agy'], diagnostics: [],
      agentConfigs: [{ kind: 'agy', modelId: MODEL, effortId: 'high',
        catalogRevision: ready.catalogRevision, runtimeRevision: proof.runtimeRevision }],
      trustedHost: { accessMode: 'trusted-full-host', routeId: ROUTE } };
    const prepared = await service.prepareGrant(draft);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await service.grantCommit({ ...draft, threadId: 'task', turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  };
  await grant('turn');

  let turn = 'turn';
  const source = call => ({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: turn,
    sourceHostId: 'local', sourceCallId: call });
  let calls = 0;
  const send = overrides => service.codexSend({ ...source(`send-${++calls}`), agentKind: 'agy', modelId: MODEL,
    effortId: 'high', targetMode: 'read-only', message: 'provider-free request', ...overrides });
  const replied = async (childId, text) => {
    const deadline = Date.now() + 15_000;
    let seen = '', found = false;
    while (Date.now() < deadline) {
      const read = await service.codexRead({ ...source(`read-${++calls}`), childId });
      seen = JSON.stringify(read.json ?? read.error);
      found ||= seen.includes(text);
      if (found && read.json?.child?.progress?.status === 'idle') return read.json.child;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`child did not report the expected reply (reply seen: ${found})`);
  };
  const child = async childId => (await service.codexRead({ ...source(`read-${++calls}`), childId })).json.child;
  return { root, proof, command, routes, install, register, send, replied, child, launches: () => launches,
    refresh: () => service.codexRefreshAgentModels({ ...source(`refresh-${++calls}`), kind: 'agy' }),
    stage: descriptor => { pending = descriptor; },
    unverifiable: result => { unverifiable = result; },
    duringRefresh: hook => { duringRefresh = hook; },
    nextTurn: async turnId => { await grant(turnId); turn = turnId; } };
}

const linux = process.platform === 'linux' && typeof process.getuid === 'function';

const binding = child => ({ runtimeRevision: child.runtimeRevision, catalogRevision: child.catalogRevision,
  route: child.trustedHostRouteId, workspace: child.trustedWorkspaceIdentity, target: child.target,
  sessionId: child.binding.sessionId, connectionId: child.binding.connectionId });

test('a live AGY session continues on its own process after an in-place CLI update', { skip: !linux }, async t => {
  const f = await fixture(t);
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const before = binding(await f.replied(first.json.childId, 'peer one turn 1'));
  const original = f.routes.get(ROUTE).runtimeDigest;
  const follow = async (childId, text) => {
    const sent = await f.send({ childId });
    assert.equal(sent.ok, true, sent.error);
    return f.replied(childId, text);
  };

  // Updated mid-session, with no new start in between.
  f.stage(await f.install('two'));
  assert.deepEqual(binding(await follow(first.json.childId, 'peer one turn 2')), before);
  assert.equal(f.launches(), 1);
  assert.notEqual(f.routes.get(ROUTE).runtimeDigest, original);

  const second = await f.send();
  assert.equal(second.ok, true, second.error);
  await f.replied(second.json.childId, 'peer two turn 1');
  await follow(second.json.childId, 'peer two turn 2');

  // A second update, then a later turn whose grant names the new runtime.
  await f.register(await f.install('three'));
  assert.deepEqual(binding(await follow(first.json.childId, 'peer one turn 3')), before);
  await f.nextTurn('later-turn');
  assert.deepEqual(binding(await follow(first.json.childId, 'peer one turn 4')), before);
  await follow(second.json.childId, 'peer two turn 3');
  assert.equal(f.launches(), 2);
  assert.equal(f.routes.get(ROUTE, original)?.launchReady, true);
});

test('a new AGY launch does not follow update evidence that only continues live sessions', { skip: !linux }, async t => {
  const f = await fixture(t, { updateAnchor: null });
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const before = binding(await f.replied(first.json.childId, 'peer one turn 1'));
  f.stage(await f.install('two'));
  const sent = await f.send({ childId: first.json.childId });
  assert.equal(sent.ok, true, sent.error);
  assert.deepEqual(binding(await f.replied(first.json.childId, 'peer one turn 2')), before);
  assert.equal((await f.send()).ok, false);
  assert.equal(f.launches(), 1);
});

// The sign-in is replaced while the same private profile path stays in use.
test('AGY update evidence without a readable refresh token holds only while the sign-in file is not replaced', { skip: !linux }, async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agy-id-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cliPath = path.join(home, 'agy'), profile = path.join(agyCredentialHome(home), 'gemini/antigravity-acp');
  const token = path.join(profile, 'antigravity-oauth-token');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await Promise.all([writeFile(cliPath, 'one'), writeFile(token, 'fixture', { mode: 0o600 })]);
  const observe = (version, changed = {}) => agyUpdateIdentity({ cliPath, cliDigest: hash(version),
    serverPath: null, serverDigest: null, helperPath: null, helperDigest: null,
    bwrapPath: '/usr/bin/bwrap', bwrapDigest: hash('bwrap'), sourceDigest: hash('source'), ...changed }, { home });
  const before = await observe('one');
  const reason = async (...args) => evaluateRuntimeUpdate(before, await observe(...args)).reason;
  assert.equal(await reason('two'), null);
  assert.equal(await reason('two', { bwrapDigest: hash('other') }), 'fixed-inputs-changed');
  assert.equal(await reason('two', { cliPath: null }), 'update-identity-unavailable');
  // Same size and contents: only the replacement itself is visible.
  await writeFile(token + '-new', 'fixture', { mode: 0o600 });
  await rename(token + '-new', token);
  assert.equal(await reason('two'), 'account-changed');
  await chmod(token, 0o644);
  assert.equal(await reason('two'), 'account-evidence-unavailable');
  await rm(token);
  assert.equal(await reason('two'), 'account-evidence-unavailable');
});

async function signInHome(t) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agy-id-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cliPath = path.join(home, 'agy');
  await writeFile(cliPath, 'one');
  // Written beside the file and renamed over it, as a refresh and a sign-in both do.
  const signIn = async (value, scope = 'trusted-host') => {
    const profile = path.join(agyCredentialHome(home, scope), 'gemini/antigravity-acp');
    await mkdir(profile, { recursive: true, mode: 0o700 });
    const token = path.join(profile, 'antigravity-oauth-token');
    await writeFile(token + '-new', typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    await rename(token + '-new', token);
  };
  const observe = (version, scope = 'trusted-host') => agyUpdateIdentity({ cliPath, cliDigest: hash(version),
    serverPath: null, serverDigest: null, helperPath: null, helperDigest: null,
    bwrapPath: '/usr/bin/bwrap', bwrapDigest: hash('bwrap'), sourceDigest: hash('source') }, { home, scope });
  return { signIn, observe };
}
const signInFile = (grant, access, extra = {}) => ({ token: { access_token: access, token_type: 'Bearer',
  refresh_token: grant, expiry: `expiry-${access}` }, auth_method: 'fixture', ...extra });

test('AGY update evidence survives a token refresh and ends with any other sign-in change', { skip: !linux }, async t => {
  const f = await signInHome(t);
  for (const shape of [signInFile, (grant, access, extra) => ({ refresh_token: grant, access_token: access,
    expiry_date: access.length, id_token: `id-${access}`, ...extra })]) {
    await f.signIn(shape('grant-one', 'first'));
    const before = await f.observe('one');
    const reason = async value => { await f.signIn(value); return evaluateRuntimeUpdate(before, await f.observe('two')).reason; };
    assert.equal(await reason(shape('grant-one', 'second-access')), null, 'a refresh keeps the sign-in');
    assert.equal(await reason(shape('grant-two', 'first')), 'account-changed', 'a new sign-in');
    assert.equal(await reason(shape('grant-one', 'first', { project: 'other' })), 'account-changed', 'an unknown member');
    for (const unreadable of [shape('', 'first'), shape(7, 'first'), '{"token":', '[]', 'null'])
      assert.equal(await reason(unreadable), 'account-changed', 'no refresh token to compare');
    assert.equal(await reason(shape('grant-one', 'third')), null, 'the original sign-in is recognized again');
    const evidence = JSON.stringify(before);
    for (const secret of ['grant-one', 'first']) assert.ok(!evidence.includes(secret), 'evidence carries no token');
  }
});

test('AGY sandboxed and host sign-ins never vouch for each other', { skip: !linux }, async t => {
  const f = await signInHome(t);
  await f.signIn(signInFile('grant-one', 'first'));
  assert.equal((await f.observe('one', 'sandbox')).account, null);
  await f.signIn(signInFile('grant-one', 'first'), 'sandbox');
  const [host, sandbox] = [await f.observe('one'), await f.observe('one', 'sandbox')];
  assert.equal(evaluateRuntimeUpdate(host, sandbox).reason, 'account-changed');
  await f.signIn(signInFile('grant-two', 'second'));
  assert.equal(evaluateRuntimeUpdate(sandbox, await f.observe('two', 'sandbox')).ok, true);
});

test('a live AGY session continues past an update and a token refresh, not past a new sign-in', { skip: !linux }, async t => {
  const id = await signInHome(t);
  const account = async value => { await id.signIn(value); return { account: (await id.observe('any')).account }; };
  const f = await fixture(t, { attest: await account(signInFile('grant-one', 'first')) });
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const { childId } = first.json;
  await f.replied(childId, 'peer one turn 1');
  f.stage(await f.install('two', { attest: await account(signInFile('grant-one', 'second')) }));
  const followed = await f.send({ childId });
  assert.equal(followed.ok, true, followed.error);
  await f.replied(childId, 'peer one turn 2');
  f.stage(await f.install('three', { attest: await account(signInFile('grant-two', 'third')) }));
  const refused = await f.send({ childId, intentId: 'new_sign_in' });
  assert.equal(refused.ok, false);
  assert.equal(refused.delivery, 'not-dispatched');
  assert.match(refused.error, /runtime (identity )?changed/u);
  assert.equal(f.launches(), 1);
});

test('evidence seen earlier does not cover a later observation without any', { skip: !linux }, async t => {
  const f = await fixture(t);
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const { childId } = first.json;
  await f.replied(childId, 'peer one turn 1');
  await f.register(await f.install('two'));
  const followed = await f.send({ childId });
  assert.equal(followed.ok, true, followed.error);
  await f.replied(childId, 'peer one turn 2');
  const evidence = f.proof.updateIdentity;
  for (const missing of [null, { ...evidence, components: [] }]) {
    f.proof.updateIdentity = missing;
    const refused = await f.send({ childId, intentId: missing === null ? 'evidence_gone' : 'evidence_malformed' });
    assert.equal(refused.ok, false);
    assert.equal(refused.delivery, 'not-dispatched');
    assert.match(refused.error, /runtime (identity )?changed/u);
  }
  assert.ok(!JSON.stringify(await f.child(childId)).includes('peer one turn 3'));
  f.proof.updateIdentity = evidence;
  const again = await f.send({ childId });
  assert.equal(again.ok, true, again.error);
  await f.replied(childId, 'peer one turn 3');
});

// Most adapters have no evidence that could prove an update. They only report
// which runtime a session came from and which is installed.
test('a follow-up is refused unsent when an adapter without update evidence sees another runtime', { skip: !linux }, async t => {
  let sends = 0, launched = null, observation = null;
  const f = await fixture(t, { adapt: (adapter, proof) => ({ ...adapter, liveHostRuntime: null, installedHostRuntime: null,
    createSession: async request => { launched = proof.runtimeRevision; return adapter.createSession(request); },
    sessionRuntime: async () => observation === null ? { launched, installed: proof.runtimeRevision } : observation(),
    sendMessage: request => { sends++; return adapter.sendMessage(request); } }) });
  const first = await f.send();
  assert.equal(first.ok, true, first.error);
  const { childId } = first.json;
  await f.replied(childId, 'peer one turn 1');
  const refused = async (intentId, reason) => {
    const sent = await f.send({ childId, intentId });
    assert.equal(sent.ok, false);
    assert.equal(sent.delivery, 'not-dispatched');
    assert.match(sent.error, reason);
    assert.equal(sends, 1, 'the adapter was not asked to prompt');
  };
  // The service still holds its earlier readiness observation of runtime one.
  await f.install('two');
  await refused('changed', /runtime changed.*nothing was sent/u);
  await f.install('one');
  observation = () => ({ launched, installed: null });
  await refused('unobserved', /runtime changed.*nothing was sent/u);
  observation = () => { throw new Error('probe failed'); };
  await refused('failed', /runtime changed.*nothing was sent/u);
  observation = () => { throw Object.assign(new Error('sign in again'), { beforeContact: true }); };
  await refused('signed-out', /sign in again/u);
  // The refusals did not end the session.
  observation = null;
  const again = await f.send({ childId });
  assert.equal(again.ok, true, again.error);
  await f.replied(childId, 'peer one turn 2');
});

test('a new AGY launch follows a verified in-place CLI update under the same grant', { skip: !linux }, async t => {
  const f = await fixture(t);
  f.stage(await f.install('two'));
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.nextAction, 'ready');
  assert.equal(refreshed.json.selections[0].runtimeChanged, true);
  assert.equal(f.launches(), 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const sent = await f.send();
    assert.equal(sent.ok, true, sent.error);
    await f.replied(sent.json.childId, 'peer two turn 1');
  }
  assert.equal(f.launches(), 2);
});

test('AGY launch after a new turn binds an already refreshed route to saved catalog options', { skip: !linux }, async t => {
  const f = await fixture(t);
  const prior = f.proof.runtimeRevision;
  await f.register(await f.install('two'));
  const latest = f.proof.runtimeRevision;
  f.proof.runtimeRevision = prior;
  await f.nextTurn('next-after-refresh');
  f.proof.runtimeRevision = latest;
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.nextAction, 'ready');
  assert.equal(refreshed.json.selections[0].runtimeChanged, true);
  assert.equal(f.launches(), 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const sent = await f.send();
    assert.equal(sent.ok, true, sent.error);
    await f.replied(sent.json.childId, 'peer two turn 1');
    if (attempt === 0) {
      const followUp = await f.send({ childId: sent.json.childId });
      assert.equal(followUp.ok, true, followUp.code);
      assert.equal(f.launches(), 1);
    }
  }
  assert.equal(f.launches(), 2);
});

test('a new AGY launch rechecks a route refresh that returned the old runtime', { skip: !linux }, async t => {
  const f = await fixture(t, { routeChecksBeforeRegister: 2 });
  f.stage(await f.install('two'));
  const sent = await f.send();
  assert.equal(sent.ok, true, sent.error);
  assert.equal(f.launches(), 1);
});

test('AGY model refresh retries a route refresh that returned the old runtime before reporting unavailable', { skip: !linux }, async t => {
  const f = await fixture(t, { routeChecksBeforeRegister: 2 });
  f.stage(await f.install('two'));
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.nextAction, 'ready');
  assert.equal(refreshed.json.trustedHostRouteReady, true);
  assert.equal(refreshed.json.grantMatches, true);
  const sent = await f.send();
  assert.equal(sent.ok, true, sent.error);
  await f.replied(sent.json.childId, 'peer two turn 1');
  assert.equal(f.launches(), 1);
});

test('AGY does not launch when the second route check is still stale', { skip: !linux }, async t => {
  const f = await fixture(t, { routeChecksBeforeRegister: Infinity });
  f.stage(await f.install('two'));
  const sent = await f.send();
  assert.equal(sent.ok, false);
  assert.match(sent.error, /route-runtime-unchanged/);
  assert.equal(f.launches(), 0);
});

test('a catalog-only route retries a joined stale probe without an update anchor', { skip: !linux }, async t => {
  const f = await fixture(t, { updateAnchor: null, routeChecksBeforeRegister: 2 });
  const heldDigest = f.routes.get(ROUTE).runtimeDigest;
  const revised = hash('catalog-only revision after a joined probe');
  f.stage(await f.install('one', { descriptorRevision: revised }));
  f.proof.runtimeRevision = revised;

  const sent = await f.send();
  assert.equal(sent.ok, true, sent.code);
  assert.equal(f.routes.get(ROUTE).runtimeDigest, heldDigest);
  assert.equal(f.routes.runtime(ROUTE, heldDigest).runtimeRevision, revised);
  assert.equal(f.launches(), 1);
});

test('a trusted route without an update anchor requires a fresh grant after runtime drift', { skip: !linux }, async t => {
  const f = await fixture(t, { updateAnchor: null });
  f.stage(await f.install('two'));
  const refreshed = await f.refresh();
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.nextAction, 'trusted-host-route-unavailable');
  assert.equal(refreshed.json.grantMatches, false);
  const refused = await f.send();
  assert.equal(refused.ok, false);
  assert.match(refused.error, /runtime changed.*refresh the agent selection/u);
  assert.equal(f.launches(), 0);
});

test('a new launch refuses an updated route that does not match catalog readiness', { skip: !linux }, async t => {
  const f = await fixture(t);
  f.stage(await f.install('two', { descriptorRevision: hash('different runtime revision') }));
  const refused = await f.send();
  assert.equal(refused.ok, false);
  assert.match(refused.error, /runtime-revision-mismatch.*no provider call was made/u);
  assert.equal(f.launches(), 0);
});

for (const [name, change, later] of [
  ['a different executable path', f => ({ at: path.join(f.root, 'other-agy') })],
  ['a changed executable owner', f => ({ attest: { components: [{ name: 'cli', path: path.join(f.root, 'agy'),
    slot: path.join(f.root, 'agy'), owner: 0, sha256: hash('two') }] } })],
  ['a changed companion runtime', () => ({ attest: { fixed: hash('other') } })],
  ['a changed launch environment', () => ({ env: { EXTRA: '1' } })],
  ['another sign-in', () => ({ attest: { account: hash('account-two') } })],
  ['an unobserved account', () => ({ attest: { account: null } })],
  // The older anchor alone is not evidence for a live session.
  ['missing update evidence', () => ({ attest: null })],
  ['a sign-in replaced after the updated route was registered', () => ({}), hash('account-two')],
]) {
  test(`a live AGY session refuses to continue past ${name}`, { skip: !linux }, async t => {
    const f = await fixture(t);
    const first = await f.send();
    assert.equal(first.ok, true, first.error);
    await f.replied(first.json.childId, 'peer one turn 1');
    const updated = await f.install('two', change(f));
    if (later) {
      await f.register(updated);
      f.proof.updateIdentity = { ...f.proof.updateIdentity, account: later };
    } else f.stage(updated);
    const refused = await f.send({ childId: first.json.childId, intentId: 'foreign_update' });
    const child = await f.child(first.json.childId);
    assert.ok(!JSON.stringify(child).includes('peer one turn 2'), 'no prompt reached the live process');
    assert.equal(refused.ok, false);
    assert.equal(refused.delivery, 'not-dispatched');
    assert.match(refused.error, /runtime (identity )?changed/u);
    assert.equal(child.status, 'running', 'the refused session is left as it was');
    assert.equal(f.launches(), 1);
  });
}

test('a live AGY follow-up rechecks a route refresh that returned the old runtime', { skip: !linux }, async t => {
  for (const [checks, continues] of [[2, true], [Infinity, false]]) {
    const f = await fixture(t, { routeChecksBeforeRegister: checks });
    const first = await f.send();
    assert.equal(first.ok, true, first.error);
    await f.replied(first.json.childId, 'peer one turn 1');
    f.stage(await f.install('two'));
    const next = await f.send({ childId: first.json.childId });
    assert.equal(next.ok, continues, next.error);
    if (continues) await f.replied(first.json.childId, 'peer one turn 2');
    assert.equal(f.launches(), 1);
  }
});

for (const [name, interrupt] of [
  ['throws', () => { throw Error('installation changed'); }],
  ['reports the change', f => f.unverifiable({ ok: false, reason: 'installation changed', descriptor: null })],
]) test(`a route check interrupted by the update is repeated once when it ${name}`, { skip: !linux }, async t => {
  for (const live of [false, true]) for (const [failures, continues] of [[1, true], [Infinity, false]]) {
    const f = await fixture(t);
    const childId = live ? (await f.send()).json.childId : undefined;
    if (live) await f.replied(childId, 'peer one turn 1');
    const launched = f.launches();
    f.stage(await f.install('two'));
    let interrupted = 0;
    f.duringRefresh(() => {
      f.unverifiable(null);
      if (interrupted++ < failures) interrupt(f);
    });
    const sent = await f.send(live ? { childId } : {});
    assert.equal(sent.ok, continues, sent.error);
    assert.equal(interrupted, 2);
    assert.equal(f.launches(), launched + (continues && !live ? 1 : 0));
  }
});

test('a route check that runs out of time is not repeated', { skip: !linux }, async t => {
  for (const live of [false, true]) {
    const f = await fixture(t, { routeCheckDeadlineMs: 100 });
    const childId = live ? (await f.send()).json.childId : undefined;
    if (live) await f.replied(childId, 'peer one turn 1');
    const launched = f.launches();
    f.stage(await f.install('two'));
    let checks = 0;
    f.duringRefresh(() => { checks++; return new Promise(() => {}); });
    const sent = await f.send(live ? { childId } : {});
    assert.equal(sent.ok, false);
    assert.equal(checks, 1);
    assert.equal(f.launches(), launched);
  }
});

test('disabling the route ends live AGY continuation, also after it is enabled again', { skip: !linux }, async t => {
  const f = await fixture(t);
  const first = await f.send();
  await f.replied(first.json.childId, 'peer one turn 1');
  const next = await f.install('two');
  f.routes.register('agy', { routeId: ROUTE, accessModes: ['trusted-full-host'], runtimeDigest: next.runtimeDigest,
    launchReady: false, replace: true });
  assert.equal((await f.send({ childId: first.json.childId })).ok, false);
  await f.register(next);
  assert.equal((await f.send({ childId: first.json.childId })).ok, false);
  assert.equal(f.launches(), 1);
});

test('revoking the grant while the update is verified stops the live follow-up', { skip: !linux }, async t => {
  const f = await fixture(t);
  const first = await f.send();
  await f.replied(first.json.childId, 'peer one turn 1');
  f.stage(await f.install('two'));
  let revoked = null;
  f.duringRefresh(service => { revoked = service.revokeGrant({ conversationId: 'task', threadId: 'task', turnId: 'turn' }); });
  const refused = await f.send({ childId: first.json.childId });
  assert.notEqual(revoked, null, 'the update was being verified');
  assert.equal(refused.ok, false);
  assert.equal(f.launches(), 1);
});

test('a live AGY follow-up waits out a failed route refresh', { skip: !linux }, async t => {
  const f = await fixture(t);
  const first = await f.send();
  await f.replied(first.json.childId, 'peer one turn 1');
  const original = f.routes.get(ROUTE).runtimeDigest;
  f.stage(await f.install('two'));
  f.unverifiable({ ok: false, reason: 'busy', descriptor: null });
  const refused = await f.send({ childId: first.json.childId });
  assert.equal(refused.ok, false);
  assert.equal(f.routes.get(ROUTE).runtimeDigest, original);
  assert.equal(f.routes.get(ROUTE).launchReady, true);
  f.unverifiable(null);
  const retried = await f.send({ childId: first.json.childId });
  assert.equal(retried.ok, true, retried.error);
  await f.replied(first.json.childId, 'peer one turn 2');
  assert.equal(f.launches(), 1);
});

for (const [name, failure] of [
  ['the runtime cannot be described', () => ({ ok: false, reason: 'busy', descriptor: null })],
  ['the executable does not match its description', (f, next) => ({ ok: true, descriptor: next })],
]) {
  test(`a failed AGY route refresh keeps the retained route when ${name}`, { skip: !linux }, async t => {
    const f = await fixture(t);
    const original = f.routes.get(ROUTE).runtimeDigest;
    const next = await f.install('two');
    // Leave different bytes at the path, as a half-finished replacement would.
    await f.install('partial');
    f.unverifiable(failure(f, next));
    const refused = await f.send();
    assert.equal(refused.ok, false);
    assert.match(refused.error, /route-verification-failed.*no provider call was made/u);
    assert.equal(f.launches(), 0);
    assert.equal(f.routes.get(ROUTE).runtimeDigest, original);
    assert.equal(f.routes.get(ROUTE).launchReady, true);
    f.unverifiable(null);
    f.stage(await f.install('three'));
    const recovered = await f.send();
    assert.equal(recovered.ok, true, recovered.error);
    await f.replied(recovered.json.childId, 'peer three turn 1');
  });
}

for (const [name, change, reason] of [
  ['a different executable path', f => ({ at: path.join(f.root, 'other-agy') }), 'runtime-changed-beyond-executable'],
  ['a changed owner or companion runtime', () => ({ anchor: 'd'.repeat(64) }), 'runtime-changed-beyond-executable'],
  ['a changed launch environment', () => ({ env: { EXTRA: '1' } }), 'runtime-changed-beyond-executable'],
  ['a missing update identity', () => ({ anchor: null }), 'update-identity-unavailable'],
]) {
  test(`AGY update following refuses ${name}`, { skip: !linux }, async t => {
    const f = await fixture(t);
    f.stage(await f.install('two', change(f)));
    const refused = await f.send();
    assert.equal(refused.ok, false);
    assert.match(refused.error, new RegExp(`${reason}.*no provider call was made`, 'u'));
    assert.equal(f.launches(), 0);
  });
}

test('AGY update following keeps the granted tuple and target', { skip: !linux }, async t => {
  const f = await fixture(t);
  f.stage(await f.install('two'));
  const writer = await f.send({ targetMode: 'isolated-worktree' });
  assert.equal(writer.ok, false);
  f.stage(await f.install('three', { offered: 'gemini-4-other-high  Gemini 4 Other (High)\n' }));
  const removed = await f.send();
  assert.equal(removed.ok, false);
  assert.match(removed.error, /no longer offered/u);
  assert.equal(f.launches(), 0);
});

test('a successor selection lives only as long as the owner selection; transport recheck covers AGY', { skip: !linux }, async t => {
  const f = await fixture(t);
  let active = true;
  const config = { kind: 'agy', modelId: MODEL, effortId: 'high' };
  const created = createTrustedHostSelection({ currentGrant: () => ({ active, taskId: 'task', turnId: 'turn',
    ownerEpoch: 1, agentConfigs: [config] }), route: f.routes.get(ROUTE), agentConfig: config,
  osUid: process.getuid(), bootId: 'boot' });
  const next = await f.install('two');
  await f.register(next);
  const successor = succeedTrustedHostSelection({ selection: created.selection, routes: f.routes,
    fromRevision: hash('revision one'), toRevision: next.runtimeRevision });
  assert.equal(successor.ok, true, successor.reason);
  assert.equal(isTrustedHostSuccessor(successor.selection, created.selection), true);
  const runtime = { trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: next }) };
  assert.equal((await verifySystemTrustedHostSelection(successor.selection, runtime, 'agy')).ok, true);
  assert.deepEqual(await verifySystemTrustedHostSelection(created.selection, runtime, 'agy'),
    { ok: false, reason: 'agy-runtime-changed-refresh-routes' });
  active = false;
  assert.throws(() => successor.selection.assertCurrent());
  active = true;
  created.selection.revoke();
  assert.throws(() => successor.selection.assertCurrent(), /revoked/u);
});
