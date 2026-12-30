// Synthetic API-key fixtures exercise provider-free Pi ACP configuration only.
// No prompt is sent, and the confined proxy must accept zero CONNECT requests.

import assert from "node:assert/strict";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import vm from "node:vm";
import childProcess, { execFile as execFileCallback } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from "node:url";
import { acceptablePiApiKeyCliVersion, createPiApiKeyCandidateRuntime,
  piApiKeySandboxArgs, piProductionOutputTokens,
  piApiKeySessionHomePath, piApiKeySessionHomesRoot,
  preparePiApiKeySessionHome, preparePiApiKeySessionHomeAt,
  removePiApiKeyRunRoot, processGroupPids, waitForPiSandboxNode } from "./host-pi-api-key-runtime.mjs";
import { preparePiAcpSource as nativePiQualificationSource } from "./pi-acp-reply-source.mjs";
import { inspectSystemPi } from "./host-pi-system.mjs";
import { createIsolatedWorktree } from './host-isolated-worktree.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';

const featureRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(featureRoot, "../..");
// Node runs test files in separate processes. Keep this file's lifecycle
// inventory separate from concurrently running subscription-route tests.
const previousTmpdir = process.env.TMPDIR;
// The Pi runtime listens on a Unix socket below this directory, and Linux caps
// a Unix socket path at 107 bytes. This file's own isolation directory
// therefore has to stay short, because the runtime adds its own run root and
// bridge socket below it. A long TMPDIR plus a long prefix overruns the
// kernel limit and fails the route with an opaque "listen EINVAL".
const ownedTmpdir = await mkdtemp(path.join(os.tmpdir(), "pi-"));
process.env.TMPDIR = ownedTmpdir;
// Prove the real path shape fits before the runtime creates it, so an
// over-long TMPDIR reports the exact byte budget instead of that EINVAL.
const socketProbe = await mkdtemp(path.join(ownedTmpdir, "codex-pi-acp-"));
const socketProbePath = path.join(socketProbe, "bridge", "native-tools.sock");
assert.ok(Buffer.byteLength(socketProbePath) <= 107,
  `the Pi socket path must stay within 107 bytes, but ${socketProbePath} is ` +
  `${Buffer.byteLength(socketProbePath)} bytes; use a shorter TMPDIR`);
await rm(socketProbe, { recursive: true, force: true });
after(async () => {
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  // Retain any leaked runtime root for diagnosis instead of masking cleanup.
  if ((await readdir(ownedTmpdir)).length === 0) await rmdir(ownedTmpdir);
});
const source = await readFile(path.join(featureRoot, "host-pi-api-key-runtime.mjs"), "utf8");
const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
if (!inventory) throw new Error("Pi API-key staged source inventory is missing");
const sourceFiles = [...inventory.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test('qualification-only Pi adapter retains actual input and never infers numeric shell success', async () => {
  const adapter = await readFile((await inspectSystemPi()).adapter, 'utf8');
  const prepared = nativePiQualificationSource(adapter);
  assert.ok(prepared.includes('rawInput: params.args,'));
  assert.ok(prepared.includes('return Number.isSafeInteger(exitCode) ? exitCode : null;'));
  assert.ok(adapter.includes('return typeof exitCode === "number" ? exitCode : isError ? 1 : 0;'));
  assert.equal(nativePiQualificationSource(prepared), prepared);
  assert.equal(nativePiQualificationSource(adapter + adapter), adapter + adapter);
  const changedVendor = 'export const adapter = "new vendor layout";';
  assert.equal(nativePiQualificationSource(changedVendor), changedVendor);
});

// Runs the prepared session and prompt response from the installed adapter with
// real Node modules and a synthetic SDK. Nothing spawns and no provider is called.
class FixtureRequestError extends Error {
  constructor(code, message, data) { super(message); this.code = code; this.data = data; }
  static internalError(data, message) { return new FixtureRequestError(message, message, data); }
  static authRequired(data, message) { return new FixtureRequestError(-32000, message, data); }
}

async function nativePiReplyFixture(events, { cancelled = false, disposition, rejection,
  settling = [], afterwards = [] } = {}) {
  const adapter = await readFile((await inspectSystemPi()).adapter, 'utf8');
  const source = nativePiQualificationSource(adapter);
  assert.notEqual(source, adapter, 'the tested adapter layout must be prepared');
  const end = source.indexOf('\nvar pkg = readNearestPackageJson(import.meta.url);');
  const from = source.indexOf('    try {\n      return {\n        stopReason: await session.prompt(');
  const close = '"PI_NATIVE_AGENT_ERROR");\n    }';
  const responseCode = source.slice(from, source.indexOf(close, from) + close.length);
  assert.ok(end > 0 && from > end && responseCode.endsWith(close));
  const modules = { '@agentclientprotocol/sdk': { RequestError: FixtureRequestError },
    'cross-spawn': { default() { throw Error('fixture must not spawn'); } } };
  const load = name => modules[name] ?? process.getBuiltinModule(name);
  const body = source.slice(source.indexOf('\n') + 1, end)
    .replace(/^import \{([^}]*)\} from "([^"]+)";$/gmu, (_all, names, name) =>
      `const {${names.replace(/ as /gu, ': ')}} = load("${name}");`)
    .replace(/^import \* as (\w+) from "([^"]+)";$/gmu, 'const $1 = load("$2");')
    .replace(/^import (\w+) from "([^"]+)";$/gmu, 'const { default: $1 } = load("$2");');
  // The outer handler is the adapter's own: it converts whatever escapes.
  let measured = 0;
  const countingBuffer = Object.assign(Object.create(Buffer), { byteLength(value, ...rest) {
    measured += value.length;
    return Buffer.byteLength(value, ...rest);
  } });
  const { Session, response } = new Function('load', 'Buffer', `${body}
    return { Session: PiAcpSession, response: async session => {
      const message = "fixture", images = [], params = { prompt: [] };
      try { ${responseCode} } catch (error) { throw toPromptError(error); }
    } };`)(load, countingBuffer);
  let handle, session;
  const updates = [];
  const proc = { onEvent(callback) { handle = callback; }, async prompt() {
    if (cancelled) session.cancelRequested = true;
    if (rejection) throw rejection;
    if (disposition === 'handled') return disposition;
    handle({ type: 'agent_start' });
    for (const event of events) handle(event);
    handle({ type: 'agent_settled' });
    for (const event of settling) handle(event);
  } };
  session = new Session({ sessionId: 'pi-fixture', cwd: '/workspace', mcpServers: [], proc,
    conn: { async sessionUpdate(frame) { updates.push(frame.update); } } });
  let result, error;
  try { result = await response(session); } catch (caught) { error = caught; }
  for (const event of afterwards) handle(event);
  await session.flushEmits();
  return { result, error, text: updates.filter(row => row.sessionUpdate === 'agent_message_chunk')
    .map(row => row.content.text).join(''), updates, measured };
}

const replyStart = () => ({ type: 'message_start', message: { role: 'assistant' } });
const replyDelta = delta => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
const replyEnd = (text, stopReason = 'stop') => ({ type: 'message_end', message: {
  role: 'assistant', content: [{ type: 'text', text }], stopReason } });

for (const [name, events] of [
  ['streamed reply', [replyStart(), replyDelta('reply'), replyEnd('reply')]],
  ['final-only reply', [replyStart(), replyEnd('reply')]],
  ['partially streamed reply', [replyStart(), replyDelta('re'), replyEnd('reply')]],
]) {
  test(`Pi qualification preserves ${name} exactly once`, async () => {
    const got = await nativePiReplyFixture(events);
    assert.equal(got.error, undefined);
    assert.equal(got.result.stopReason, 'end_turn');
    assert.equal(got.text, 'reply');
  });
}

test('Pi qualification does not report final provider errors or truncation as success', async () => {
  const failure = replyEnd('', 'error');
  failure.message.errorMessage = 'synthetic credential-like value must not be forwarded';
  const got = await nativePiReplyFixture([replyStart(), failure]);
  assert.equal(got.error?.code, 'PI_NATIVE_AGENT_ERROR');
  assert.equal(got.result, undefined);
  assert.equal(got.text, '');
  const truncated = await nativePiReplyFixture([replyStart(), replyEnd('partial', 'length')]);
  assert.equal(truncated.result.stopReason, 'max_tokens');
  assert.equal(truncated.text, 'partial');
});

test('ordinary Pi settlement cannot call missing or empty final output complete', async () => {
  for (const events of [[], [replyStart(), replyEnd('')]]) {
    const got = await nativePiReplyFixture(events);
    assert.equal(got.error?.code, 'PI_NATIVE_AGENT_ERROR');
    assert.equal(got.result, undefined);
    assert.equal(got.text, '');
  }
  const runtimeSource = await readFile(path.join(featureRoot, 'host-pi-runtime.mjs'), 'utf8');
  assert.ok(runtimeSource.includes('if (!metadataOnly) await writeFile'));
  assert.ok(runtimeSource.includes('const adapterSource = preparePiAcpSource(rawAdapter)'));
  assert.ok(source.includes('const adapterSource = preparePiAcpSource(rawAdapter)'));
  assert.ok(source.includes('childId, parentTaskId, adapterSource, diagnostics'));
});

test('Pi qualification respects cancellation and lets a successful vendor retry recover', async () => {
  const cancelled = await nativePiReplyFixture([replyStart(), replyEnd('', 'aborted')], { cancelled: true });
  assert.equal(cancelled.result.stopReason, 'cancelled');
  const recovered = await nativePiReplyFixture([replyStart(), replyEnd('', 'error'),
    replyStart(), replyDelta('reply'), replyEnd('reply')]);
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.result.stopReason, 'end_turn');
  assert.equal(recovered.text, 'reply');
});

test('Pi qualification rejects changed final text, unknown stops and oversized replies', async () => {
  for (const events of [
    [replyStart(), replyDelta('old'), replyEnd('new')],
    [replyStart(), replyEnd('', 'unknown-stop')],
    [replyStart(), replyEnd('x'.repeat(16 * 1024 * 1024 + 1))],
    [replyStart(), replyDelta('x'.repeat(16 * 1024 * 1024 + 1)), replyEnd('x'.repeat(16 * 1024 * 1024 + 1))],
  ]) {
    const got = await nativePiReplyFixture(events);
    assert.equal(got.error?.code, 'PI_NATIVE_AGENT_ERROR');
  }
  assert.equal(piProductionOutputTokens('deepseek'), 393216);
  assert.equal(piProductionOutputTokens('xiaomi-token-plan-sgp'), 131072);
  assert.throws(() => piProductionOutputTokens('other'), /PROVIDER_UNSUPPORTED/);
});

test('Pi provider and sign-in failures keep their kind without provider text', async () => {
  const secret = 'synthetic-provider-detail';
  const failure = replyEnd('', 'error');
  failure.message.errorMessage = `401 unauthorized ${secret}`;
  for (const [events, options, code] of [
    [[replyStart(), failure], {}, -32000],
    [[], { rejection: Error(`invalid api key ${secret}`) }, -32000],
    [[], { rejection: Error(`upstream failed ${secret}`) }, 'PI_NATIVE_AGENT_ERROR'],
  ]) {
    const got = await nativePiReplyFixture(events, options);
    assert.equal(got.result, undefined);
    assert.equal(got.error?.code, code);
    assert.equal(JSON.stringify([got.error.message, got.error.data, got.updates]).includes(secret), false);
  }
});

test('Pi final text that arrives after its turn settled is not emitted', async () => {
  const late = [replyStart(), replyEnd('late')];
  for (const options of [{ settling: late }, { afterwards: late }]) {
    const got = await nativePiReplyFixture([replyStart(), replyDelta('re'), replyEnd('reply')], options);
    assert.equal(got.error, undefined);
    assert.equal(got.result.stopReason, 'end_turn');
    assert.equal(got.text, 'reply');
  }
  // A run that Pi starts by itself has no turn; its streamed text still shows once.
  const untracked = await nativePiReplyFixture([replyStart(), replyEnd('reply')], { afterwards: [
    { type: 'agent_start' }, replyStart(), replyDelta(' more'), replyEnd(' more'), { type: 'agent_settled' }] });
  assert.equal(untracked.text, 'reply more');
});

test('Pi reply size accounting measures each delta once', async () => {
  const deltas = Array.from({ length: 2048 }, () => replyDelta('x'.repeat(64)));
  const text = 'x'.repeat(2048 * 64);
  const got = await nativePiReplyFixture([replyStart(), ...deltas, replyEnd(text)]);
  assert.equal(got.error, undefined);
  assert.ok(got.text === text);
  assert.ok(got.measured <= 4 * text.length, 'size checks must not remeasure the accumulated reply');
});

test('Pi streamed replies keep the exact 16 MiB ceiling across split characters', async () => {
  const half = 8 * 1024 * 1024;
  const parts = ['x'.repeat(half), 'x'.repeat(half - 4), '\ud83d', '\ude00'];
  const full = await nativePiReplyFixture([replyStart(), ...parts.map(replyDelta), replyEnd(parts.join(''))]);
  assert.equal(full.error, undefined);
  assert.equal(full.result.stopReason, 'end_turn');
  assert.ok(full.text === parts.join(''));
  const over = [...parts, 'x'];
  const rejected = await nativePiReplyFixture([replyStart(), ...over.map(replyDelta), replyEnd(over.join(''))]);
  assert.equal(rejected.error?.code, 'PI_NATIVE_AGENT_ERROR');
  assert.ok(rejected.text === parts.join(''));
  // The next message starts with a fresh allowance.
  const retried = await nativePiReplyFixture([replyStart(), ...over.map(replyDelta), replyEnd('', 'error'),
    replyStart(), replyDelta('reply'), replyEnd('reply')]);
  assert.equal(retried.error, undefined);
  assert.equal(retried.result.stopReason, 'end_turn');
  assert.ok(retried.text.endsWith('reply'));
});

test('a Pi command handled without the model ends normally', async () => {
  const got = await nativePiReplyFixture([], { disposition: 'handled' });
  assert.equal(got.error, undefined);
  assert.equal(got.result.stopReason, 'end_turn');
});

test('Pi adapters that keep one session stop reason are still prepared', () => {
  const markers = [
    '      title: bashCommand(params.args) ?? params.toolName,\n      kind: "execute",',
    '  return typeof exitCode === "number" ? exitCode : isError ? 1 : 0;',
    '  lastEmit = Promise.resolve();',
    '    const reason = this.cancelRequested ? "cancelled" : "end_turn";',
    '    this.pendingTurn = { title: t.title, resolve: t.resolve, reject: t.reject };',
    '      case "message_update": {',
    '        if (ame?.type === "text_delta" && typeof ame.delta === "string") {',
    '    const stopReason = result === "error" ? session.wasCancelRequested() ? "cancelled" : "end_turn" : result;',
  ];
  const prepared = nativePiQualificationSource(markers.join('\n'));
  for (const expected of ['rawInput: params.args,', 'exitCode : null;', 'this.nativeAgentStop;',
    'throw RequestError3.internalError({}, "PI_NATIVE_AGENT_ERROR")']) assert.ok(prepared.includes(expected));
  for (let missing = 0; missing < markers.length; missing++) {
    const partial = markers.filter((_marker, index) => index !== missing).join('\n');
    assert.equal(nativePiQualificationSource(partial), partial);
  }
});

test('Pi replies larger than the former 512 KiB bound are retained completely', async () => {
  const text = 'x'.repeat(768 * 1024);
  const result = await nativePiReplyFixture([replyStart(), replyDelta(text), replyEnd(text)]);
  assert.equal(result.error, undefined);
  assert.equal(result.text, text);
});

test('Pi probe selection is an explicit boolean, not an inferred permission mode', () => {
  for (const readProbe of [null, 1, 'true']) assert.throws(() => createPiApiKeyCandidateRuntime({
    featureDir: featureRoot, providerId: 'deepseek', readProbe }), /exact paths and a permitted provider/);
});

async function cleanupFixture({ remove = async () => {} } = {}) {
  const source = await readFile(path.join(featureRoot, 'host-pi-api-key-runtime.mjs'), 'utf8');
  const start = source.indexOf('    const instance = {', source.indexOf('async function startOwnedInstance'));
  const end = source.indexOf('\n    ownedInstances.add(instance);', start);
  assert.ok(start > 0 && end > start);
  let removes = 0;
  const factory = vm.runInNewContext(`(function() {
    let transport = null, proxy = null, cleanupPending = null, completedCleanup = null;
    let physicalCleanup = null;
    let writerScopeController = null, writerJobGate = null, writerJobRegistry = null;
    const retainedInstances = new Set(), ownedInstances = new Set(), runRoot = '/synthetic-only';
    ${source.slice(start, end)}
    ownedInstances.add(instance);
    return { instance, ownedInstances, retainedInstances };
  })`, { path, rm: async (...args) => { removes++; await remove(...args); } });
  return { ...factory(), removals: () => removes };
}

test('Pi cleanup retains ownership when removing its run root fails and retries safely', async () => {
  let rootAttempts = 0;
  const f = await cleanupFixture({ remove: async target => {
    if (target === '/synthetic-only' && ++rootAttempts === 1) throw Error('synthetic remove failure');
  } });
  const first = await f.instance.cleanup();
  assert.equal(first.runRootRemoved, false);
  assert.match(first.cleanupError, /synthetic remove failure/);
  assert.equal(f.ownedInstances.size, 1);
  assert.equal(f.retainedInstances.size, 1);
  assert.equal((await f.instance.cleanup()).status, 'CONFIRMED_EMPTY');
  assert.equal(rootAttempts, 2);
  assert.equal(f.removals(), 4);
  assert.equal(f.ownedInstances.size, 0);
  assert.equal(f.retainedInstances.size, 0);
});

test('Pi concurrent cleanup calls share the same result and remove files once', async () => {
  const f = await cleanupFixture();
  const [first, second] = await Promise.all([f.instance.cleanup(), f.instance.cleanup()]);
  assert.equal(first, second);
  assert.equal(first.status, 'CONFIRMED_EMPTY');
  assert.equal(f.removals(), 2);
  assert.equal(f.ownedInstances.size, 0);
});

async function stage() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-api-key-runtime-test-"));
  for (const relative of sourceFiles) {
    const origin = relative.startsWith("acp/")
      ? path.join(repositoryRoot, "scripts", relative)
      : path.join(featureRoot, relative);
    const destination = path.join(root, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(origin, destination);
  }
  const authFile = path.join(root, "fixture-auth.json");
  await writeFile(authFile, JSON.stringify({
    deepseek: { type: "api_key", key: "synthetic-deepseek-no-provider-token" },
    "xiaomi-token-plan-sgp": { type: "api_key", key: "synthetic-xiaomi-no-provider-token" },
    "kimi-coding": { type: "api_key", key: "synthetic-kimi-no-provider-token" },
  }), { mode: 0o600 });
  const runtimeModule = await import(pathToFileURL(path.join(root,
    "host-pi-api-key-runtime.mjs")).href);
  return { root, authFile, runtimeModule };
}

test('Pi system readiness does not execute a version probe', { timeout: 120_000 }, async () => {
  const original = childProcess.execFile;
  let versionCalls = 0;
  childProcess.execFile = function (file, args, ...rest) {
    if (args?.includes('--version')) versionCalls++;
    return original.call(this, file, args, ...rest);
  };
  childProcess.execFile[promisify.custom] = (...args) => new Promise((resolve, reject) =>
    childProcess.execFile(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
  syncBuiltinESMExports();
  let fixture, runtime;
  try {
    fixture = await stage();
    runtime = fixture.runtimeModule.createPiApiKeyCandidateRuntime({ featureDir: fixture.root,
      providerId: 'deepseek', authFile: fixture.authFile });
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    assert.equal(versionCalls, 0);
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    if (runtime) assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    if (fixture) await rm(fixture.root, { recursive: true, force: false });
  }
});

test('Pi Kimi writer starts behind its gate and attests after release', { timeout: 180_000 }, async () => {
  const fixture = await stage();
  const writerRoot = path.join(fixture.root, 'writer-state');
  const source = path.join(fixture.root, 'writer-source');
  await mkdir(writerRoot);
  await mkdir(source);
  const git = (...args) => promisify(execFileCallback)('git', ['-C', source, ...args]);
  await git('init', '-q');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(source, 'fixture.txt'), 'fixture\n');
  await git('add', 'fixture.txt');
  await git('commit', '-qm', 'fixture');
  const baseHead = (await git('rev-parse', 'HEAD')).stdout.trim();
  const clone = await createIsolatedWorktree({ rootDir: writerRoot, childId: 'pi-kimi-writer-test',
    sourcePath: source, baseHead, branch: 'acp/child/pi-kimi-writer-test' });
  const store = createChildTaskStore({ rootDir: writerRoot });
  await store.create({ parentTaskId: 'pi-kimi-parent', agentKind: 'pi', targetMode: 'isolated-worktree',
    target: clone.worktreePath, actor: 'user', text: 'fixture', reservedChildId: clone.childId });
  const runtime = fixture.runtimeModule.createPiApiKeyCandidateRuntime({ featureDir: fixture.root,
    providerId: 'kimi-coding', authFile: fixture.authFile, writerScopeRootDir: writerRoot,
    writerScopeHelperPath: '/opt/codex-desktop/.codex-linux/features/acp-task-ui/host-scope-gate' });
  try {
    const catalog = await runtime.probeModelOptions();
    const model = catalog.modelOptions.find(entry => entry.id === 'kimi-coding/kimi-for-coding');
    assert.ok(model);
    const writer = await runtime.createConfinedInstance({ childId: clone.childId, parentTaskId: 'pi-kimi-parent',
      targetMode: 'isolated-worktree', target: clone.worktreePath, projectRoot: clone.worktreePath,
      worktree: { ...clone, path: clone.worktreePath, lifecycleState: 'active', ownerEpoch: 1 },
      writerScopeAuthority: { schema: 1, generationId: 'grant_pi_kimi_test', isCurrent: () => true },
      modelId: model.id, effortId: model.effortOptions[0].id });
    assert.equal((await writer.writerScopeController.release()).ok, true);
    const containment = await writer.attestContainment();
    assert.equal(containment.workspace, 'isolated-worktree');
    assert.equal(containment.maxOutputTokens, piProductionOutputTokens('kimi-coding'));
    const cleanup = await writer.cleanup();
    assert.equal(cleanup.status, 'CONFIRMED_EMPTY');
    assert.equal(cleanup.providerEgress.acceptedConnections, 0);
  } finally {
    await runtime.shutdown();
    await rm(fixture.root, { recursive: true, force: false });
  }
});

test('Pi provider-free runtime uses the system CLI offline and cannot launch a live session', {
  timeout: 120_000,
}, async () => {
  const fixture = await stage();
  assert.throws(() => fixture.runtimeModule.createPiApiKeyCandidateRuntime({
    featureDir: fixture.root, providerId: 'deepseek', authFile: fixture.authFile, providerFreeOnly: true,
  }), /requires exact paths/);
  const runtime = fixture.runtimeModule.createPiApiKeyCandidateRuntime({
    featureDir: fixture.root, providerId: 'deepseek', providerFreeOnly: true,
  });
  try {
    await assert.rejects(runtime.createConfinedInstance(), /PI_PROVIDER_FREE_EXECUTION_FORBIDDEN/);
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    assert.match(proof.runtimeRevision, /^[0-9a-f]{64}$/);
    const trusted = await runtime.trustedHostRuntimeDescriptor();
    assert.equal(trusted.ok, true, trusted.reason);
    const system = await inspectSystemPi();
    assert.equal(trusted.descriptor.command, system.node);
    assert.equal(trusted.descriptor.env.PI_ACP_SYSTEM_ADAPTER, system.adapter);
    assert.equal(trusted.descriptor.env.PI_ACP_SYSTEM_CLI, system.cli);
    const fresh = await runtime.verifyRuntime({ fresh: true });
    assert.equal(fresh.eligible, true, fresh.reason);
    const catalog = await runtime.probeModelOptions({ proof: fresh });
    assert.equal(catalog.providerEgress.total, 0);
    assert.equal(catalog.providerEgress.acceptedConnections, 0);
    assert.ok(catalog.modelOptions.some(model => model.id.startsWith('deepseek/')));
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: false });
  }
});

for (const providerId of ["deepseek", "xiaomi-token-plan-sgp"]) {
  test(`Pi ${providerId} API-key route has provider-free model/effort echo and exact cleanup`, {
    timeout: 120_000,
  }, async () => {
    const before = new Set((await readdir(os.tmpdir())).filter((name) =>
      name.startsWith("codex-pi-acp-")));
    const fixture = await stage();
    const runtime = fixture.runtimeModule.createPiApiKeyCandidateRuntime({
      featureDir: fixture.root, providerId, authFile: fixture.authFile,
    });
    try {
      const proof = await runtime.verifyRuntime({ fresh: true });
      assert.equal(proof.eligible, true, proof.reason);
      assert.equal(proof.providerId, providerId);
      const catalog = await runtime.probeModelOptions();
      assert.equal(catalog.providerId, providerId);
      assert.equal(catalog.acpConfigEchoVerified, true);
      assert.equal(catalog.runtimeIdentityVerified, true);
      assert.equal(catalog.confinementVerified, true);
      assert.equal(catalog.promptCount, 0);
      assert.equal(catalog.cleanupComplete, true);
      assert.equal(catalog.providerEgress.connectAuthority,
        providerId === "deepseek" ? "api.deepseek.com:443" : "token-plan-sgp.xiaomimimo.com:443");
      assert.equal(catalog.providerEgress.acceptedConnections, 0);
      assert.equal(catalog.providerEgress.rejectedAuthorities, 0);
      assert.equal(catalog.providerEgress.closed, true);
      assert.equal(catalog.providerEgress.socketRemoved, true);
      assert.equal(catalog.runtimeRevision, proof.runtimeRevision);
      assert.ok(catalog.modelOptions.length > 0);
      assert.ok(catalog.modelOptions.every((model) =>
        model.id.startsWith(`${providerId}/`) && model.effortOptions.length > 0));
      await assert.rejects(runtime.createConfinedInstance({ target: "/workspace",
        modelId: "xai/grok-4.6", effortId: "high" }), /provider model/);
      await assert.rejects(runtime.createConfinedInstance({ target: "/workspace",
        modelId: `${providerId}/not-advertised`, effortId: "high" }),
      /absent from the fresh ACP catalog/);
      const model = catalog.modelOptions[0];
      const selected = await runtime.createConfinedInstance({ target: "/workspace",
        modelId: model.id, effortId: model.effortOptions[0].id });
      assert.equal(selected.selectionCatalog.modelId, model.id);
      assert.equal(JSON.parse(await readFile(path.join(selected.usageHome, '.pi/agent/settings.json'), 'utf8')).sessionDir,
        '/sandbox-home/.pi/agent/sessions');
      assert.equal(selected.selectionCatalog.maxOutputTokens, piProductionOutputTokens(providerId));
      assert.equal((await selected.attestContainment()).maxOutputTokens, piProductionOutputTokens(providerId));
      const cleanup = await selected.cleanup();
      assert.equal(cleanup.status, "CONFIRMED_EMPTY");
      assert.equal(cleanup.runRootRemoved, true);
      assert.equal(cleanup.credentialRemoved, true);
      assert.equal(cleanup.providerEgress.acceptedConnections, 0);
      assert.equal((await runtime.shutdown()).confirmedEmpty, true);
      const probe = fixture.runtimeModule.createPiApiKeyCandidateRuntime({
        featureDir: fixture.root, providerId, authFile: fixture.authFile, readProbe: true,
      });
      try {
        await assert.rejects(probe.createConfinedInstance({ targetMode: 'isolated-worktree' }), /READ_PROBE_WRITE_TARGET_REFUSED/);
        const limited = await probe.createConfinedInstance({ target: '/workspace',
          modelId: model.id, effortId: model.effortOptions[0].id });
        assert.equal(limited.selectionCatalog.maxOutputTokens, 128);
        assert.equal((await limited.attestContainment()).maxOutputTokens, 128);
        assert.equal((await limited.cleanup()).providerEgress.acceptedConnections, 0);
      } finally { assert.equal((await probe.shutdown()).confirmedEmpty, true); }
    } finally {
      await runtime.shutdown();
      await rm(fixture.root, { recursive: true, force: false });
    }
    const after = (await readdir(os.tmpdir())).filter((name) =>
      name.startsWith("codex-pi-acp-"));
    assert.ok(after.every((name) => before.has(name)),
      "Pi API-key owned sandbox root survived cleanup");
  });
}



test("Pi API-key mount composition enables tools only for the exact active clone", () => {
  const files = { adapterRoot: "/opt/fixture-adapter", piRoot: "/opt/fixture-pi",
    node: "/opt/fixture-node", socat: "/opt/fixture-socat", launcher: "/opt/fixture-launcher" };
  const role = { socketName: "fixture.sock" };
  const readOnly = piApiKeySandboxArgs(files, "/tmp/fixture-run", role);
  assert.deepEqual(readOnly.slice(readOnly.indexOf("--dir", 12),
    readOnly.indexOf("--ro-bind")), ["--dir", "/opt", "--dir", "/opt/node-bin",
    "--tmpfs", "/etc", "--dir", "/sandbox-home", "--dir", "/workspace"]);
  // A project-free read-only session carries the bounded memory route only.
  assert.equal(readOnly[readOnly.indexOf("PI_ACP_TOOL_MODE") + 1], "memory-only");
  assert.equal(readOnly.includes("--bind"), true);
  assert.equal(readOnly.includes("/tmp/fixture-clone"), false);

  const worktree = { path: "/tmp/fixture-clone", lifecycleState: "active" };
  const writable = piApiKeySandboxArgs(files, "/tmp/fixture-run", role, {
    targetMode: "isolated-worktree", target: worktree.path, worktree });
  assert.deepEqual(writable.slice(writable.indexOf("--bind"),
    writable.indexOf("--ro-bind")), ["--bind", worktree.path, "/workspace"]);
  assert.equal(writable[writable.indexOf("PI_ACP_TOOL_MODE") + 1], "project-worktree");
  assert.deepEqual(writable.slice(writable.indexOf("/opt/pi-project-worktree.mjs") - 1,
    writable.indexOf("/opt/pi-project-worktree.mjs") + 2),
  ["--ro-bind", "/opt/pi-project-worktree.mjs", "/opt/pi-project-worktree.mjs"]);
  assert.throws(() => piApiKeySandboxArgs(files, "/tmp/fixture-run", role, {
    targetMode: "isolated-worktree", target: "/tmp/other", worktree }),
  /recorded clone/);
  assert.throws(() => piApiKeySandboxArgs(files, "/tmp/fixture-run", role, {
    targetMode: "isolated-worktree", target: worktree.path,
    worktree: { ...worktree, lifecycleState: "invalid" } }), /not active/);
});

test("Pi sandbox probe retries a transient member failure", async () => {
  let exeCalls = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242,
    listMembers: async () => [4242, 4243],
    readExe: async (member) => {
      if (member === 4242) return "/usr/bin/bwrap";
      if (++exeCalls === 1) {
        const error = new Error("transient permission race");
        error.code = "EACCES";
        throw error;
      }
      return "/opt/node-bin/node";
    },
    readNet: async () => "net:[9]",
    readWorkspace: async () => [".git", "fixture.txt"],
  });
  assert.equal(found.agentNet, "net:[9]");
  assert.deepEqual(found.workspace, [".git", "fixture.txt"]);
  assert.equal(exeCalls, 2, "the probe must poll again after a transient race");
});

test("Pi sandbox probe retries a transient enumeration failure", async () => {
  let scans = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242,
    listMembers: async () => {
      if (++scans === 1) {
        const error = new Error("transient scan race");
        error.code = "ESRCH";
        throw error;
      }
      return [4242];
    },
    readExe: async () => "/opt/node-bin/node",
    readNet: async () => "net:[9]",
    readWorkspace: async () => [],
  });
  assert.deepEqual(found.workspace, []);
  assert.equal(scans, 2);
});

test("Pi sandbox probe fails closed when the guest never appears", async () => {
  let tick = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242, timeoutMs: 100, pollMs: 10,
    now: () => tick, sleep: async (ms) => { tick += ms; },
    listMembers: async () => [4242],
    readExe: async () => "/usr/bin/bwrap",
    readNet: async () => { throw new Error("must not be read before the guest appears"); },
    readWorkspace: async () => { throw new Error("must not be read before the guest appears"); },
  });
  assert.equal(found, null);
  assert.ok(tick >= 100, "polling must run until the startup deadline");
});

test("Pi sandbox probe observes an empty workspace without treating it as absent", async () => {
  const found = await waitForPiSandboxNode({
    processGroupId: 4242,
    listMembers: async () => [4242],
    readExe: async () => "/opt/node-bin/node",
    readNet: async () => "net:[9]",
    readWorkspace: async () => [],
  });
  assert.deepEqual(found.workspace, []);
});

test("Pi sandbox probe stops without waiting when the transport closes", async () => {
  let scans = 0;
  const found = await waitForPiSandboxNode({
    processGroupId: 4242, isClosed: () => scans > 0,
    listMembers: async () => { scans++; return [4242]; },
    readExe: async () => "/usr/bin/bwrap",
    readNet: async () => "net:[9]",
    readWorkspace: async () => [],
  });
  assert.equal(found, null);
  assert.equal(scans, 1);
});

test("Pi API-key process scan returns exactly the members of a detached process group", async () => {
  // detached gives the child its own process group; the group is visible to the
  // scan only after the child has run setsid, so poll briefly for it.
  const leader = childProcess.spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    const deadline = Date.now() + 5_000;
    let members = [];
    while (Date.now() < deadline) {
      members = await processGroupPids(leader.pid);
      if (members.includes(leader.pid)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(members, [leader.pid]);
    assert.deepEqual(await processGroupPids(Number.MAX_SAFE_INTEGER), []);
  } finally {
    leader.kill("SIGKILL");
  }
});

test("Pi API-key process scan keeps reads bounded and matches a serial reference", async () => {
  const table = new Map();
  for (let pid = 1; pid <= 200; pid += 1) table.set(String(pid), `${pid} (p) S 1 ${pid % 4 === 0 ? 4242 : 7} 1 0`);
  table.set("self", "not a process");
  let inFlight = 0, peak = 0;
  const readStat = async (entry) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return table.get(entry);
    } finally {
      inFlight -= 1;
    }
  };
  const bounded = await processGroupPids(4242, { concurrency: 5, listEntries: async () => [...table.keys()], readStat });
  const serial = [];
  for (const [entry, line] of table) {
    if (/^\d+$/.test(entry) && Number(line.split(" ")[4]) === 4242) serial.push(Number(entry));
  }
  assert.deepEqual(bounded, serial);
  assert.equal(serial.length, 50);
  assert.ok(peak > 1 && peak <= 5, `reads must overlap but stay bounded, peak was ${peak}`);
});

test("Pi API-key process scan treats vanished entries as absent and fails closed on other errors", async () => {
  const table = (rows) => ({ listEntries: async () => rows.map(([entry]) => entry),
    readStat: async (entry) => {
      const value = rows.find(([key]) => key === entry)[1];
      if (value instanceof Error) throw value;
      return value;
    } });
  const line = (pid) => `${pid} (x) S 1 4242 1 0`;
  const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
  const raced = Object.assign(new Error("raced"), { code: "ESRCH" });
  assert.deepEqual(await processGroupPids(4242, table([["10", gone], ["11", line(11)], ["12", raced], ["13", line(13)]])), [11, 13]);
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  await assert.rejects(processGroupPids(4242, table([["10", line(10)], ["11", denied], ["12", line(12)]])), (error) => error === denied);
  const listFailure = Object.assign(new Error("no proc"), { code: "EIO" });
  await assert.rejects(processGroupPids(4242, { listEntries: async () => { throw listFailure; }, readStat: async () => "" }), (error) => error === listFailure);
  await assert.rejects(processGroupPids(4242, { concurrency: 0, listEntries: async () => ["1"], readStat: async () => line(1) }), TypeError);
});

test("Pi API-key sandbox probe over real procfs fails closed when no group member appears", async () => {
  const started = Date.now();
  const found = await waitForPiSandboxNode({ processGroupId: Number.MAX_SAFE_INTEGER, timeoutMs: 60, pollMs: 5 });
  assert.equal(found, null);
  assert.ok(Date.now() - started >= 55, "polling must run until the startup deadline");
});

test("Pi API-key sandbox probe backs off between scans within its deadline", async () => {
  let tick = 0;
  const sleeps = [];
  const found = await waitForPiSandboxNode({ processGroupId: 4242, timeoutMs: 2000, pollMs: 20,
    now: () => tick, sleep: async (ms) => { sleeps.push(ms); tick += ms; },
    listMembers: async () => [] });
  assert.equal(found, null);
  assert.equal(sleeps[0], 20, "the first poll interval is the configured poll");
  assert.ok(Math.max(...sleeps) <= 200, "the poll interval caps at 200 ms");
  assert.ok(sleeps.slice(1, 5).every((ms, index) => ms >= sleeps[index]), "intervals grow until the cap");
  assert.ok(tick <= 2000, "polling stops at the original deadline");
  assert.ok(sleeps.length < 2000 / 20, "backoff issues fewer scans than a fixed 20 ms poll");
});

test("Pi API-key routes accept reported versions without a version admission gate", () => {
  for (const version of ["0.87.0", "1.0.4-rc.1", "1.0.4", "2.3.4", "unknown"])
    assert.equal(acceptablePiApiKeyCliVersion(version), true, version);
  for (const version of [null, "", " ", "a".repeat(129)])
    assert.equal(acceptablePiApiKeyCliVersion(version), false, version);
});

test("Pi API-key probe rejects a supplied proof outside this provider role", async () => {
  const runtime = createPiApiKeyCandidateRuntime({ featureDir: featureRoot, providerId: "deepseek" });
  try {
    const validRev = "0".repeat(64);
    const base = { eligible: true, providerId: "deepseek",
      roleId: "pi-104-deepseek-api-key-readonly-contributor",
      runtimeRevision: validRev,
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true };
    await assert.rejects(runtime.probeModelOptions({ proof: { eligible: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { eligible: true,
      providerId: "xiaomi-token-plan-sgp",
      roleId: "pi-104-deepseek-api-key-readonly-contributor",
      runtimeRevision: "0".repeat(64) } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { eligible: true,
      providerId: "deepseek",
      roleId: "pi-104-deepseek-api-key-readonly-contributor",
      runtimeRevision: "short" } }), /eligible proof/);
    // Partial proof with only eligible/provider/role/revision must fail closed.
    await assert.rejects(runtime.probeModelOptions({ proof: {
      eligible: true, providerId: "deepseek",
      roleId: "pi-104-deepseek-api-key-readonly-contributor", runtimeRevision: validRev } }),
      /eligible proof/);
    // Each verification flag must be exactly true; a false or missing flag fails closed.
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      runtimeIdentityVerified: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      confinementVerified: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      providerEgressVerified: false } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      runtimeIdentityVerified: undefined } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      confinementVerified: undefined } }), /eligible proof/);
    await assert.rejects(runtime.probeModelOptions({ proof: { ...base,
      providerEgressVerified: undefined } }), /eligible proof/);
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
  }
});

test("Pi API-key failures are never cached", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createPiApiKeyCandidateRuntime({ featureDir: fixture.root,
    providerId: "deepseek", authFile: path.join(fixture.root, "absent-auth.json") });
  try {
    const first = await runtime.verifyRuntime({ fresh: true });
    assert.equal(first.eligible, false);
    const second = await runtime.verifyRuntime();
    assert.equal(second.eligible, false);
    assert.notEqual(first, second, "a failed proof must re-verify, never serve a cached failure");
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Pi API-key reuses an eligible proof within its window and fresh:true bypasses it", { timeout: 120_000 }, async () => {
  const fixture = await stage();
  const runtime = fixture.runtimeModule.createPiApiKeyCandidateRuntime({ featureDir: fixture.root,
    providerId: "deepseek", authFile: fixture.authFile });
  try {
    const first = await runtime.verifyRuntime();
    assert.equal(first.eligible, true, first.reason);
    const second = await runtime.verifyRuntime();
    assert.equal(first, second, "sequential checks within the window must share one proof");
    const fresh = await runtime.verifyRuntime({ fresh: true });
    assert.equal(fresh.eligible, true, fresh.reason);
    assert.notEqual(second, fresh, "fresh:true must bypass the cached proof");
    const third = await runtime.verifyRuntime();
    assert.equal(fresh, third, "the fresh proof refreshes the window");
  } finally {
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Pi API-key runtime rejects subscription providers", () => {
  assert.throws(() => createPiApiKeyCandidateRuntime({ featureDir: featureRoot, providerId: "openai-codex" }), /provider/);
});

// Provider-free durability tests for the Pi API-key durable session home.
// These exercise only filesystem helpers and pure sandbox-arg construction:
// no retained CLI, no bwrap launch, no provider calls. They mirror the Mcode
// host-mcode-runtime.test.mjs retention suite and the subscription Pi suite.

// The durable home is per-child under acp-child-tasks (parallel to Mcode's
// session-homes/<childId>/data; Pi's session store lives under
// .pi/agent/sessions inside the durable HOME mounted at /sandbox-home).
test("Pi API-key durable home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(
    piApiKeySessionHomesRoot(home),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    piApiKeySessionHomePath(home, "ct_abc123"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  assert.equal(
    piApiKeySessionHomePath(home, "resume-source"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/resume-source"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => piApiKeySessionHomePath(home, bad), /PI_SESSION_HOME_INVALID/);
  }
});

test("Pi API-key sandbox args mount the durable home at /sandbox-home and keep the broker ephemeral", () => {
  const files = { adapterRoot: "/opt/fixture-adapter", piRoot: "/opt/fixture-pi",
    node: "/opt/fixture-node", socat: "/opt/fixture-socat", launcher: "/opt/fixture-launcher" };
  const role = { socketName: "fixture.sock" };
  const legacy = piApiKeySandboxArgs(files, "/run/private", role);
  assert.ok(legacy.includes("--unshare-net"));
  assert.ok(legacy.some((v, i) => v === "--bind" && legacy[i + 1] === "/run/private" && legacy[i + 2] === "/sandbox-home"));
  assert.ok(legacy.at(-1).includes("UNIX-CONNECT:/sandbox-home/bridge/"));
  assert.equal(legacy.includes("/sandbox-broker"), false);
  assert.equal(legacy[legacy.indexOf("HOME") + 1], "/sandbox-home");

  const sessionHome = "/state/session-homes/ct_child";
  const durable = piApiKeySandboxArgs(files, "/run/pi-ephem", role, { sessionHome });
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === sessionHome && durable[i + 2] === "/sandbox-home"));
  assert.ok(durable.some((v, i) => v === "--bind" && durable[i + 1] === "/run/pi-ephem" && durable[i + 2] === "/sandbox-broker"));
  assert.ok(durable.at(-1).includes("UNIX-CONNECT:/sandbox-broker/bridge/"));
  assert.equal(durable[durable.indexOf("HOME") + 1], "/sandbox-home");
  assert.equal(durable[durable.indexOf("PI_CODING_AGENT_DIR") + 1], "/sandbox-home/.pi/agent");
  // The ephemeral dir must not also be the home in durable mode.
  assert.equal(
    durable.some((v, i) => v === "--bind" && durable[i + 1] === "/run/pi-ephem" && durable[i + 2] === "/sandbox-home"),
    false,
  );

  assert.throws(() => piApiKeySandboxArgs(files, "/run/x", role, { sessionHome: "/run/x" }), /PI_SESSION_HOME_INVALID/);
  assert.throws(() => piApiKeySandboxArgs(files, "/run/x", role, { sessionHome: "relative/home" }), /PI_SESSION_HOME_INVALID/);
});

test("Pi API-key reap removes the ephemeral runRoot but retains the session store for relaunch", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-home-"));
  try {
    const childId = "ct_durable01";
    const sessionHome = await preparePiApiKeySessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, ".local/state/codex-desktop/acp-child-tasks/session-homes", childId));
    // Owner-only on the homes root, the per-child home, and .pi/agent.
    for (const dir of [
      piApiKeySessionHomesRoot(home),
      sessionHome,
      path.join(sessionHome, ".pi"),
      path.join(sessionHome, ".pi/agent"),
    ]) {
      assert.equal((await lstat(dir)).mode & 0o777, 0o700, dir);
    }

    const runRoot = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    // Simulate the agent session store under ~/.pi/agent/sessions.
    const sessionsDir = path.join(sessionHome, ".pi/agent/sessions");
    await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    const marker = path.join(sessionsDir, "session-marker.txt");
    await writeFile(marker, "durable-session-bytes", { mode: 0o600 });
    // The ephemeral dir holds only the bridge socket for this launch.
    await mkdir(path.join(runRoot, "bridge"), { mode: 0o700 });
    await writeFile(path.join(runRoot, "bridge", "fixture.sock"), "socket-placeholder");

    const removed = await removePiApiKeyRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(lstat(runRoot));
    assert.equal(await readFile(marker, "utf8"), "durable-session-bytes");

    // Relaunch for the same childId reuses the same home: prepare is
    // idempotent and the session marker survives.
    const runRoot2 = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    try {
      const relaunched = await preparePiApiKeySessionHome(home, childId);
      assert.equal(relaunched, sessionHome);
      assert.equal(await readFile(marker, "utf8"), "durable-session-bytes");
      // The relaunched mount still binds the same durable home.
      const args = piApiKeySandboxArgs(
        { adapterRoot: "/a", piRoot: "/p", node: "/n", socat: "/s", launcher: "/l" },
        runRoot2, { socketName: "fixture.sock" }, { sessionHome: relaunched });
      assert.ok(args.some((v, i) => v === "--bind" && args[i + 1] === relaunched && args[i + 2] === "/sandbox-home"));
    } finally {
      await removePiApiKeyRunRoot(runRoot2, { sessionHome }).catch(() => {});
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Pi API-key durable home tightens modes, honors explicit home, and ephemeral reap retains nothing", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "pi-home-"));
  try {
    const sessionHome = await preparePiApiKeySessionHome(home, "ct_mode01");
    // Loose pre-existing modes are tightened back to owner-only.
    await chmod(sessionHome, 0o755);
    await preparePiApiKeySessionHome(home, "ct_mode01");
    assert.equal((await lstat(sessionHome)).mode & 0o777, 0o700);

    // A resume with a new childId reuses the prior home via the explicit
    // sessionHome path (preparePiApiKeySessionHomeAt allows escaping the
    // childId-derived path only within the session-homes root).
    const priorHome = await preparePiApiKeySessionHome(home, "ct_prior01");
    await mkdir(path.join(priorHome, ".pi/agent/sessions"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(priorHome, ".pi/agent/sessions/session-marker.txt"), "prior-session", { mode: 0o600 });
    const viaAt = await preparePiApiKeySessionHomeAt(home, priorHome);
    assert.equal(viaAt, priorHome);
    assert.equal(await readFile(path.join(viaAt, ".pi/agent/sessions/session-marker.txt"), "utf8"), "prior-session");
    await assert.rejects(preparePiApiKeySessionHomeAt(home, "/etc/escape"), /PI_SESSION_HOME_INVALID/);
    // Discovery-style launches (no childId) stay fully ephemeral.
    const runRoot = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    await mkdir(path.join(runRoot, ".pi/agent"), { recursive: true });
    const gone = await removePiApiKeyRunRoot(runRoot);
    assert.equal(gone.runRootRemoved, true);
    assert.equal(gone.sessionHomeRetained, false);
    assert.equal(gone.sessionHome, undefined);
    await assert.rejects(lstat(runRoot));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
