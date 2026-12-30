import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import https from 'node:https';
import { resolveSystemExecutable } from './host-system-runtime.mjs';
import zlib from 'node:zlib';
import { createOpenCodeProxyCertificate } from '../../scripts/acp/opencode-credential-proxy.mjs';

const featureRoot = path.resolve("linux-features/acp-task-ui");
const binary = await resolveSystemExecutable('opencode');
const SQLITE = "/usr/bin/sqlite3";

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test("OAuth runtime revision binds the observed system binary and source", () => {
  const source = readFileSync(path.join(featureRoot,
    "host-opencode-oauth-runtime.mjs"), "utf8");
  const identity = source.match(/function revisionFor\(current\) \{\s*return createHash\("sha256"\)\.update\(JSON\.stringify\(\{([\s\S]*?)\}\)\)\.digest\("hex"\);/)?.[1];
  assert.ok(identity);
  assert.match(identity, /providerId, modelId, authority:.*binary: current\.binarySha256/);
  assert.match(identity, /bwrap: current\.bwrapSha256, socat: current\.socatSha256, source: current\.source/);
  assert.doesNotMatch(identity, /\bversion\s*:/);
  assert.match(source, /runtimeRevision: revisionFor\(current\)/);
  assert.match(identity, /\bbinary\s*:/);
  assert.match(source, /executableSha256: current\.binarySha256/);
  assert.match(source, /resolveSystemExecutable\('opencode'/);
});

test('native OpenCode identity and catalog rechecks never create a provider relay', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-native-offline-'));
  const stage = path.join(root, 'stage'), dbPath = path.join(root, 'opencode.db');
  mkdirSync(stage);
  let runtime;
  try {
    stageModules(stage);
    execFileSync(SQLITE, [dbPath, 'create table credential(integration_id text, active integer, value text);'], { stdio: 'ignore' });
    addCredential(dbPath, 'xai', { type: 'oauth', access: 'synthetic-xai-access',
      refresh: 'synthetic-xai-refresh', expires: Date.now() + 60 * 60_000 });
    const proxyFile = path.join(stage, 'acp/opencode-credential-proxy.mjs');
    const original = readFileSync(proxyFile, 'utf8');
    const trapped = original.replace('requestUpstream = https.request, connectUpstream = tlsConnect } = {}) {',
      "requestUpstream = https.request, connectUpstream = tlsConnect } = {}) { throw Error('METADATA_RELAY_FORBIDDEN');");
    assert.notEqual(trapped, original); writeFileSync(proxyFile, trapped);
    const module = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-runtime.mjs')));
    runtime = module.createOpenCodeCurrentOauthRuntime({ featureDir: stage, providerId: 'xai',
      modelId: 'xai/grok-4.7', binaryPath: binary, dbPath, home: root,
      loadCliListing: async () => ({ observedAt: new Date().toISOString(), models: [{ id: 'xai/grok-4.7', label: 'Grok 4.7' }] }) });
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(proof.eligible, true, proof.reason);
    assert.ok((await runtime.probeModelOptions()).modelOptions.some(m => m.id === 'xai/grok-4.7'));
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(path.join(root, '.local/state/codex-desktop/acp-child-tasks/session-homes'))
      .filter(name => name.startsWith('probe-')), []);
    await assert.rejects(runtime.createConfinedInstance({ target: '/workspace',
      modelId: 'xai/grok-4.7', effortId: 'high' }), /METADATA_RELAY_FORBIDDEN/);
    assert.equal((await runtime.drainRetainedInstances()).confirmedEmpty, true);
  } finally {
    await runtime?.drainRetainedInstances();
    rmSync(root, { recursive: true });
  }
});

test('the OAuth writer reuses the prior child home and passes its cleanup owner', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-oauth-writer-home-'));
  const stage = path.join(root, 'stage'), dbPath = path.join(root, 'opencode.db');
  mkdirSync(stage);
  try {
    stageModules(stage);
    execFileSync(SQLITE, [dbPath, 'create table credential(integration_id text, active integer, value text);']);
    addCredential(dbPath, 'xai', { type: 'oauth', access: 'synthetic-xai-access',
      refresh: 'synthetic-xai-refresh', expires: Date.now() + 60 * 60_000 });
    const adapterFile = path.join(stage, 'acp/opencode-adapter.mjs');
    const source = readFileSync(adapterFile, 'utf8');
    const marker = 'export async function startOpenCodeSubscriptionHostWriter({';
    assert.equal(source.split(marker).length, 2);
    writeFileSync(adapterFile, source.replace(marker,
      'export async function startOpenCodeSubscriptionHostWriter(input) { return { writerOptions: input }; }\nasync function unusedSubscriptionHostWriter({'));
    const { createOpenCodeCurrentOauthRuntime } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-runtime.mjs')).href);
    const worktreePath = path.join(root, 'worktree');
    const runtime = createOpenCodeCurrentOauthRuntime({ featureDir: stage, providerId: 'xai', home: root,
      modelId: 'xai/grok-4.7', binaryPath: binary, dbPath,
      loadWriteTarget: async childId => ({ childId, worktreePath }),
      loadCliListing: async () => ({ observedAt: new Date().toISOString(), models: [{ id: 'xai/grok-4.7', label: 'Grok 4.7' }] }) });
    const instance = await runtime.createConfinedInstance({ childId: 'ct_next', priorChildId: 'ct_prior',
      target: '/workspace', targetMode: 'isolated-worktree', worktree: { path: worktreePath },
      modelId: 'xai/grok-4.7', effortId: 'high' });
    assert.equal(instance.writerOptions.sessionHome,
      path.join(root, '.local/state/codex-desktop/acp-child-tasks/session-homes/ct_prior'));
    assert.equal(typeof instance.writerOptions.credentialCleanup.begin, 'function');
    assert.match(instance.writerOptions.expectedBinarySha256, /^[a-f0-9]{64}$/);
    const proof = await runtime.verifyRuntime({ fresh: true });
    assert.equal(instance.writerOptions.expectedVersion, proof.cliVersion === 'unknown' ? null : proof.cliVersion);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the Console OAuth writer keeps its selected provider, model and retained home', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-console-writer-'));
  const stage = path.join(root, 'stage'), dbPath = path.join(root, 'opencode.db');
  mkdirSync(stage);
  try {
    stageModules(stage);
    execFileSync(SQLITE, [dbPath, 'create table credential(integration_id text, active integer, value text);']);
    addCredential(dbPath, 'opencode', { type: 'oauth', access: 'synthetic-console-access',
      refresh: 'synthetic-refresh', expires: Date.now() + 60 * 60_000, methodID: 'device',
      metadata: { server: 'https://opencode.ai/console', accountID: 'account-fixture', orgID: 'org-fixture' } });
    const adapterFile = path.join(stage, 'acp/opencode-adapter.mjs');
    const source = readFileSync(adapterFile, 'utf8');
    const marker = 'export async function startOpenCodeSubscriptionHostWriter({';
    assert.equal(source.split(marker).length, 2);
    writeFileSync(adapterFile, source.replace(marker,
      'export async function startOpenCodeSubscriptionHostWriter(input) { return { writerOptions: input }; }\nasync function unusedSubscriptionHostWriter({'));
    const { createOpenCodeCurrentOauthRuntime } = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-runtime.mjs')).href);
    const worktreePath = path.join(root, 'worktree'), modelId = 'opencode/big-pickle';
    const runtime = createOpenCodeCurrentOauthRuntime({ featureDir: stage, providerId: 'opencode', home: root,
      modelId, binaryPath: binary, dbPath,
      loadWriteTarget: async childId => ({ childId, worktreePath }),
      loadCliListing: async () => ({ observedAt: new Date().toISOString(), models: [{ id: modelId }] }) });
    const instance = await runtime.createConfinedInstance({ childId: 'ct_next', priorChildId: 'ct_prior',
      target: '/workspace', targetMode: 'isolated-worktree', worktree: { path: worktreePath }, modelId, effortId: 'max' });
    assert.equal(instance.writerOptions.providerId, 'opencode');
    assert.equal(instance.writerOptions.modelId, modelId);
    assert.equal(instance.writerOptions.credential.access, 'synthetic-console-access');
    assert.equal(Object.hasOwn(instance.writerOptions.credential, 'refresh'), false);
    assert.equal(instance.writerOptions.sessionHome,
      path.join(root, '.local/state/codex-desktop/acp-child-tasks/session-homes/ct_prior'));
    await assert.rejects(runtime.createConfinedInstance({ childId: 'ct_bad', target: '/workspace',
      targetMode: 'isolated-worktree', worktree: { path: worktreePath }, modelId: 'xai/grok', effortId: 'max' }),
    /OPENCODE_SUBSCRIPTION_WRITE_TARGET_INVALID/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The OpenCode CLI may compress a request body, as a provider would accept.
function requestJson(request, chunks) {
  const decode = { gzip: zlib.gunzipSync, br: zlib.brotliDecompressSync, zstd: zlib.zstdDecompressSync,
    identity: bytes => bytes }[request.headers['content-encoding'] ?? 'identity'];
  assert.ok(decode, `unexpected request encoding ${request.headers['content-encoding']}`);
  return JSON.parse(decode(Buffer.concat(chunks)).toString('utf8'));
}

test('Console OAuth opens a real confined writer with a placeholder credential', { timeout: 30000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-console-clone-'));
  const stage = path.join(root, 'stage'), source = path.join(root, 'source'), state = path.join(root, 'state');
  mkdirSync(stage); mkdirSync(source); stageModules(stage);
  writeFileSync(path.join(stage, 'host-runtime.mjs'), ''); // installed-layout marker
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(source, 'tracked.txt'), 'fixture\n');
  git('add', 'tracked.txt'); git('commit', '-qm', 'fixture');
  const { createIsolatedWorktree } = await import('./host-isolated-worktree.mjs');
  const childId = 'console-writer';
  const clone = await createIsolatedWorktree({ rootDir: state, childId, sourcePath: source,
    baseHead: git('rev-parse', 'HEAD'), branch: `acp/child/${childId}` });
  const worktree = { ...clone, path: clone.worktreePath, lifecycleState: 'active' };
  const catalogFile = path.join(root, 'models.json');
  writeFileSync(catalogFile, JSON.stringify({ opencode: { id: 'opencode', name: 'OpenCode Zen',
    npm: '@ai-sdk/openai-compatible', api: 'https://opencode.ai/zen/v1', env: ['OPENCODE_API_KEY'],
    models: { 'big-pickle': { id: 'big-pickle', name: 'Big Pickle', reasoning: true, tool_call: true,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 131072, output: 16384 }, cost: { input: 0, output: 0 } } } } }));
  const cert = createOpenCodeProxyCertificate('opencode.ai'), requests = [];
  const server = https.createServer({ key: cert.key, cert: cert.certificate }, (request, response) => {
    const chunks = [];
    request.on('data', chunk => { chunks.push(chunk); });
    request.on('end', () => {
      requests.push({ authorization: request.headers.authorization, body: requestJson(request, chunks) });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [
        { index: 0, delta: { role: 'assistant', content: 'writer fixture' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ]) response.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
        created: 1, model: 'big-pickle', choices: [choice] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const adapterFile = path.join(stage, 'acp/opencode-adapter.mjs'), sourceText = readFileSync(adapterFile, 'utf8');
  const importMarker = 'OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy }';
  assert.ok(sourceText.includes(importMarker));
  writeFileSync(adapterFile, sourceText.replace(importMarker,
    'OPENCODE_PROXY_PLACEHOLDER, startOpenCodeCredentialProxy as startProxyOriginal }').replace(
    'const DIRECT_WRITE_HOST =',
    `const startOpenCodeCredentialProxy = options => startProxyOriginal({ ...options, requestUpstream: (opts, callback) => ` +
    `https.request({ ...opts, hostname: '127.0.0.1', port: ${server.address().port}, servername: 'opencode.ai', ` +
    `ca: ${JSON.stringify(cert.certificate)} }, callback) });\nconst DIRECT_WRITE_HOST =`)
    .replace('import { createHash } from "node:crypto";', 'import { createHash } from "node:crypto";\nimport https from "node:https";'));
  let instance;
  t.after(async () => {
    if (instance) await instance.cleanup({ allowEscalated: true });
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const { startOpenCodeSubscriptionHostWriter } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
  instance = await startOpenCodeSubscriptionHostWriter({ binary, rootDir: state, childId,
    providerId: 'opencode', modelId: 'opencode/big-pickle', effortId: 'max',
    target: worktree.path, worktree, catalogFile,
    credential: { type: 'oauth-access', access: 'synthetic-console-access', expires: Date.now() + 3600000,
      methodID: 'device', metadata: { server: 'https://opencode.ai/console', accountID: 'account-fixture', orgID: 'org-fixture' } } });
  const containment = await instance.attestContainment();
  assert.equal(containment.workspace, 'exact-working-tree-writable');
  assert.equal(containment.providerEgress.connectAuthority, 'opencode.ai:443');
  assert.equal(containment.providerEgress.acceptedConnections, 0);
  const projected = readFileSync(path.join(instance.usageHome, 'data/opencode/provider-api-key'), 'utf8');
  assert.match(projected, /codex-desktop-provider-proxy-placeholder/);
  assert.doesNotMatch(projected, /synthetic-console-access/);
  const { AcpControlCore } = await import(pathToFileURL(path.join(stage, 'acp/core.mjs')).href);
  const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(stage, 'acp/opencode-adapter.mjs')).href);
  const core = new AcpControlCore({ transport: instance.transport, clock: { schedule: setTimeout, cancel: clearTimeout },
    connectionId: 'console-writer-test', coreInstanceId: 'console-writer-test',
    hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'] });
  let job;
  try {
    await core.initialize();
    job = await core.createSession({ cwd: '/workspace' });
    job = await waitForOpenCodeSessionConfig(core, job, { mode: 'isolated-worktree-contributor', model: 'opencode/big-pickle' });
    assert.ok(job.configSelections.some(option => option.id === 'model' &&
      option.options.some(model => model.value === 'opencode/big-pickle')));
    assert.equal((await core.prompt(job.jobId, 'Respond briefly.')).outcome, 'SUCCEEDED');
    assert.ok(requests.length > 0 && requests.every(request =>
      request.authorization === 'Bearer synthetic-console-access' && request.body.model === 'big-pickle'));
    await core.release(job.jobId);
    job = null;
  } finally {
    if (job) try { await core.release(job.jobId); } catch {}
    core.shutdown();
  }
});

function stageModules(stage) {
  const source = readFileSync(path.join(featureRoot,
    "host-opencode-oauth-runtime.mjs"), "utf8");
  const body = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
  assert.ok(body);
  for (const [, relative] of body.matchAll(/["']([^"']+)["']/g)) {
    const original = relative.startsWith("acp/")
      ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
    const destination = path.join(stage, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(original, destination);
  }
  cpSync(path.resolve("scripts/acp/schema"), path.join(stage, "acp/schema"),
    { recursive: true, force: true });
}

test('OAuth shutdown includes retained subscription writer startups', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-oauth-writer-drain-'));
  const stage = path.join(root, 'stage');
  mkdirSync(stage);
  try {
    stageModules(stage);
    // The subscription writer has a distinct startup registry in this staged
    // adapter. Control that registry without launching a provider or process.
    const adapterFile = path.join(stage, 'acp/opencode-adapter.mjs');
    const original = readFileSync(adapterFile, 'utf8');
    const marker = `export async function drainFailedOpenCodeStartups() {
  return failedStartupCleanup.drain({ allowEscalated: true });
}`;
    const replacement = `let testWriterDrain = { confirmedEmpty: true, pendingStartups: 0 };
export function setTestWriterDrain(value) { testWriterDrain = value; }
export async function drainFailedOpenCodeStartups() {
  if (testWriterDrain === 'error') throw Error('synthetic writer drain failure');
  return testWriterDrain;
}`;
    assert.equal(original.split(marker).length, 2);
    writeFileSync(adapterFile, original.replace(marker, replacement));
    const adapter = await import(pathToFileURL(adapterFile).href);
    const module = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-runtime.mjs')).href);
    const runtime = module.createOpenCodeCurrentOauthRuntime({ featureDir: stage, providerId: 'xai',
      modelId: 'xai/grok-4.7', binaryPath: binary, dbPath: path.join(root, 'unused.db'), home: root,
      loadCliListing: async () => ({ models: [] }) });

    adapter.setTestWriterDrain({ confirmedEmpty: false, pendingStartups: 1 });
    const retained = await runtime.drainRetainedInstances();
    assert.equal(retained.confirmedEmpty, false);
    assert.equal(retained.pendingStartups, 0);
    assert.equal(retained.pendingWriterStartups, 1);

    adapter.setTestWriterDrain('error');
    const unknown = await runtime.drainRetainedInstances();
    assert.equal(unknown.confirmedEmpty, false);
    assert.equal(unknown.pendingWriterStartups, null);
    assert.equal(unknown.writerStartupDrainError, 'OPENCODE_WRITER_STARTUP_DRAIN_FAILED');

    adapter.setTestWriterDrain({ confirmedEmpty: true, pendingStartups: 0 });
    const empty = await runtime.drainRetainedInstances();
    assert.equal(empty.confirmedEmpty, true);
    assert.equal(empty.pendingWriterStartups, 0);
  } finally {
    rmSync(root, { recursive: true });
  }
});

function addCredential(dbPath, providerId, value) {
  const encoded = Buffer.from(JSON.stringify(value)).toString("hex").toUpperCase();
  execFileSync(SQLITE, [dbPath,
    `insert into credential(integration_id,active,value) values('${providerId}',1,cast(X'${encoded}' as text));`],
  { stdio: "ignore" });
}

test("current OAuth runtime source-binds provider-free ACP models", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-current-oauth-runtime-"));
  const stage = path.join(root, "stage");
  const dbPath = path.join(root, "opencode.db");
  mkdirSync(stage);
  const runtimes = [];
  const originalExecFile = childProcess.execFile;
  let ambientVersionCalls = 0;
  childProcess.execFile = function (file, args, ...rest) {
    if (args?.includes('--version')) { ambientVersionCalls++; throw Error('AMBIENT_VERSION_PREFLIGHT_FORBIDDEN'); }
    return originalExecFile.call(this, file, args, ...rest);
  };
  childProcess.execFile[promisify.custom] = (...args) => new Promise((resolve, reject) =>
    childProcess.execFile(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
  syncBuiltinESMExports();
  try {
    stageModules(stage);
    execFileSync(SQLITE, [dbPath,
      "create table credential(integration_id text, active integer, value text);"],
    { stdio: "ignore" });
    addCredential(dbPath, "xai", { type: "oauth", access: "synthetic-xai-access",
      refresh: "synthetic-xai-refresh", expires: Date.now() + 60 * 60_000 });
    addCredential(dbPath, "openai", { type: "oauth", access: "synthetic-openai-access",
      refresh: "synthetic-openai-refresh", expires: Date.now() + 60 * 60_000,
      metadata: { accountID: "account-fixture" } });
    const module = await import(pathToFileURL(path.join(stage,
      "host-opencode-oauth-runtime.mjs")).href);
    // Version reporting reads package metadata without executing the binary.
    const openai = module.createOpenCodeCurrentOauthRuntime({ featureDir: stage,
      providerId: "openai", modelId: "openai/gpt-5.6-luna", binaryPath: binary, dbPath, home: root,
      loadCliListing: async () => ({ observedAt: new Date().toISOString(),
        models: [{ id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" }] }) });
    runtimes.push(openai);
    const openaiProof = await openai.verifyRuntime({ fresh: true });
    assert.equal(openaiProof.eligible, true, openaiProof.reason);
    assert.equal(typeof openaiProof.cliVersion, 'string');
    for (const [providerId, modelId] of [["xai", "xai/grok-4.7"]]) {
      const runtime = module.createOpenCodeCurrentOauthRuntime({ featureDir: stage,
        providerId, modelId, binaryPath: binary, dbPath, home: root,
        loadCliListing: async () => ({ observedAt: new Date().toISOString(),
          models: [{ id: "xai/grok-4.7", label: "Grok 4.7" },
            { id: "xai/grok-4.6", label: "Grok 4.6" },
            { id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" }] }) });
      runtimes.push(runtime);
      const proof = await runtime.verifyRuntime({ fresh: true });
      assert.equal(proof.eligible, true, proof.reason);
      assert.equal(proof.providerId, providerId);
      assert.match(proof.runtimeRevision, /^[0-9a-f]{64}$/);
      const observed = await runtime.probeModelOptions();
      const baseline = observed.modelOptions.find((entry) => entry.id === modelId);
      assert.ok(baseline);
      assert.ok(baseline.effortOptions.length > 0);
      assert.equal(observed.runtimeRevision, proof.runtimeRevision);
      assert.equal((await runtime.drainRetainedInstances()).confirmedEmpty, true);
    }
    assert.equal(ambientVersionCalls, 0, 'discovery never executes a version query with host access');
  } finally {
    childProcess.execFile = originalExecFile;
    syncBuiltinESMExports();
    for (const runtime of runtimes) {
      const drained = await runtime.drainRetainedInstances();
      if (!drained.confirmedEmpty) {
        throw new Error("Current OAuth runtime test retains a sandbox process");
      }
    }
    rmSync(root, { recursive: true });
  }
});
