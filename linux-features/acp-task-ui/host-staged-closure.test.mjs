// The installed feature must be a closed module graph.
//
// `feature.json` resources are the packaging source of truth: staging copies
// exactly those files. A shipped module that imports a sibling which is not
// listed therefore fails at runtime with ERR_MODULE_NOT_FOUND, and the whole
// ACP host falls back to `unavailableRouter`. Every source test still passes,
// because tests import from the source directory where every file exists.
//
// This test walks static imports, dynamic import(), require() and literal
// `new URL(..., import.meta.url)` references of every staged JavaScript module
// and asserts that each relative reference resolves inside the staged set or
// the declared core-file list. It also loads the actual staged layout in a
// provider-free fixture, so a missing staged dependency fails here instead of
// in a package. It is the check that was missing when
// `host-writer-release-producer.mjs` was added.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FEATURE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(FEATURE_DIR, '../..');
const MODULE_SOURCE = /\.(?:mjs|js|cjs)$/u;
const execFileAsync = promisify(execFile);

test('ACP and task-list staged replay indexes stay identical', async () => {
  // Each independently enabled feature needs its own packaged copy.
  assert.deepEqual(await readFile(path.join(FEATURE_DIR, 'replay-index.js')),
    await readFile(path.join(REPO_ROOT, 'linux-features/live-task-list/replay-index.js')));
});

test('ACP stages the defaults its copied task-list store loads', async () => {
  // stage.sh copies the store itself, but the updater's rebuild payload carries
  // only that code when the task-list feature is off. ACP ships the defaults.
  const defaults = 'task-list-core/default-reminders.json';
  assert.deepEqual(await readFile(path.join(FEATURE_DIR, defaults)),
    await readFile(path.join(REPO_ROOT, 'linux-features/live-task-list/default-reminders.json')));
  const { manifest, stageOutputs } = await stagedFeature();
  const staged = new Set([...manifest.resources.map(resource => resource.target),
    ...[...stageOutputs.keys()].map(name => `.codex-linux/features/acp-task-ui/${name}`)]);
  for (const name of ['coordinator.js', 'store.js', 'store-worker.js']) {
    const source = await readFile(path.join(REPO_ROOT, 'linux-features/live-task-list', name), 'utf8');
    for (const [, sibling] of source.matchAll(/require\(["']\.\/([^"']+)["']\)/gu))
      assert.ok(staged.has(`.codex-linux/features/acp-task-ui/task-list-core/${sibling}`), `${name} loads ${sibling}`);
  }
});

// The production entry points the installed host can load. The two CommonJS
// modules are staged payloads and their sibling require() is part of the
// installed closure.
const ENTRY_POINTS = Object.freeze([
  'host-child-task-service.mjs',
  'host-runtime.mjs',
  'host-main-bridge.js',
  'host-agent-tools.js',
  'host-native-origin.js',
]);

// These dual-use modules load patch helpers only while transforming source;
// the installed runtime uses their pure exports. They are not staged payload.
const BUILD_ONLY = new Set([
  'host-main-bridge.js\0../../scripts/patches/strategy-telemetry.js',
  'host-main-bridge.js\0../../scripts/patches/lib/minified-js.js',
  'host-main-bridge.js\0../../scripts/patches/lib/rspack-host-bridge.js',
  'host-agent-tools.js\0../../scripts/patches/strategy-telemetry.js',
  'host-agent-tools.js\0../../scripts/patches/lib/assets.js',
  // Used lazily by applyAcpNativeToolContextSource during bundle patching;
  // loading the staged module's runtime exports does not call this helper.
  'host-agent-tools.js\0../../scripts/patches/lib/minified-js.js',
  'host-agent-tools.js\0./rspack-utils.js',
  'host-agent-tools.js\0./rspack-native-tools.js',
  'host-native-origin.js\0../../scripts/patches/strategy-telemetry.js',
]);

// This source-tree path is the development half of a dual-layout resolver;
// its packaged sibling is checked against the feature resources below.
const CORE_SOURCE_ONLY = new Set([
  'opencode-shell-broker.mjs\0../../linux-features/acp-task-ui/host-system-runtime.mjs',
  // Named in a command shown from a source checkout. The installed app names
  // the skill's copy instead, which the installed-layout test below checks.
  'council-catalog.mjs\0./council-config.mjs',
]);

// Route runtimes that the installed host loads through its dynamic route
// loader. Importing them from the staged layout exercises their static imports.
const ROUTE_RUNTIME_MODULES = Object.freeze([
  'host-claude-runtime.mjs',
  'host-codex-runtime.mjs',
  'host-agy-runtime.mjs',
  'host-grok-runtime.mjs',
  'host-opencode-runtime.mjs',
  'host-opencode-oauth-runtime.mjs',
  'host-pi-runtime.mjs',
  'host-pi-api-key-runtime.mjs',
  'host-muse-runtime.mjs',
  'host-deepseek-runtime.mjs',
  'host-mimo-runtime.mjs',
  'host-mcode-runtime.mjs',
  'host-qwen-runtime.mjs',
]);

// Core helpers loaded by the route/session seams. project-tools.mjs has the
// real transitive import that the earlier path-only check did not walk.
const CORE_ROUTE_MODULES = Object.freeze([
  'project-tools.mjs',
  'project-tools-transport.mjs',
  'project-tools-research-transport.mjs',
  'project-tools-policy.mjs',
  'opencode-shell-broker.mjs',
  'opencode-adapter.mjs',
  'opencode-tool-contract.mjs',
]);

// Static and dynamic relative specifiers in either quote style, CommonJS
// require(), and literal URL references resolved against import.meta.url.
const SPECIFIER = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\)|require\s*\(\s*["'](\.[^"']+)["']\s*\)|new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/gu;

function relativeSpecifiers(source) {
  const found = new Set();
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (specifier) found.add(specifier);
  }
  return [...found];
}

const STAGE_OUTPUT_PREFIX = '.codex-linux/features/acp-task-ui/';
const EXPECTED_STAGE_OUTPUTS = Object.freeze([
  Object.freeze({ target: '.codex-linux/features/acp-task-ui/host-scope-gate', mode: '0555' }),
  Object.freeze({ target: '.codex-linux/features/acp-task-ui/project-tools-bundle.tar', mode: '0644' }),
  Object.freeze({ target: '.codex-linux/features/acp-task-ui/agy-peercred-verify', mode: '0555' }),
  ...['coordinator.js', 'store.js', 'store-worker.js'].map(name =>
    Object.freeze({ target: `.codex-linux/features/acp-task-ui/task-list-core/${name}`, mode: '0644' })),
  Object.freeze({ target: '.codex-linux/features/acp-task-ui/acp-pidfd-signal', mode: '0555' }),
]);

async function stagedFeature() {
  const manifest = JSON.parse(await readFile(path.join(FEATURE_DIR, 'feature.json'), 'utf8'));
  const resources = manifest.resources ?? [];
  // Stage outputs are hook-generated artifacts declared beside the resources;
  // they are never tracked resource sources.
  const stageOutputs = new Map((manifest.stageOutputs ?? []).map((entry) => {
    assert.ok(entry?.target?.startsWith(STAGE_OUTPUT_PREFIX), `stage output outside the feature dir: ${entry?.target}`);
    const name = entry.target.slice(STAGE_OUTPUT_PREFIX.length);
    assert.ok(name && !path.posix.isAbsolute(name) && !name.split('/').includes('..'),
      `invalid stage output name: ${name}`);
    return [name, entry.mode];
  }));
  return {
    manifest,
    sources: new Set(resources.map((entry) => entry.source)),
    stageOutputs,
    // Every staged feature module lands beside its siblings.
    byTarget: new Map(resources.map((entry) => [path.basename(entry.target), entry.source])),
  };
}

async function coreFiles() {
  const text = await readFile(path.join(FEATURE_DIR, 'acp-core-files.txt'), 'utf8');
  return new Set(text.split('\n').map((line) => line.trim()).filter(Boolean));
}

// Materialize the installed layout: feature resources beside each other and
// the declared core files under `acp/`. The caller owns cleanup of `root`.
async function stageLayout({ omitCore = [], omitFeature = [] } = {}) {
  const { manifest } = await stagedFeature();
  const core = await coreFiles();
  const root = await mkdtemp(path.join(tmpdir(), 'acp-staged-'));
  const featureDir = path.join(root, 'feature');
  const coreDir = path.join(featureDir, 'acp');
  try {
    for (const entry of manifest.resources ?? []) {
      if (omitFeature.includes(entry.source)) continue;
      const destination = path.join(featureDir, entry.source);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(FEATURE_DIR, entry.source), destination);
    }
    for (const name of core) {
      if (omitCore.includes(name)) continue;
      const destination = path.join(coreDir, name);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(REPO_ROOT, 'scripts/acp', name), destination);
    }
    // Declared stage outputs are generated by the stage hook. The fixture owns
    // synthetic helper bytes at the exact staged path with the declared mode;
    // missing generated bytes are never treated as tracked files.
    const { stageOutputs } = await stagedFeature();
    for (const [name, mode] of stageOutputs) {
      const destination = path.join(featureDir, name);
      await mkdir(path.dirname(destination), { recursive: true });
      if (name.startsWith('task-list-core/')) {
        await copyFile(path.join(REPO_ROOT, 'linux-features/live-task-list', path.basename(name)), destination);
      } else {
        await writeFile(destination, `owned test helper fixture for declared stage output ${name}\n`,
          { mode: Number.parseInt(mode, 8) });
      }
      await chmod(destination, Number.parseInt(mode, 8));
    }
    return { root, featureDir, coreDir, core, stageOutputs };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

export function resolveStagedSpecifier(specifier, { sources, core, fromSource }) {
  if (BUILD_ONLY.has(`${fromSource}\0${specifier}`)) {
    return { owner: 'build-only', name: specifier, staged: true };
  }
  // A core module, reached either as `./acp/name.mjs` from the staged layout
  // or as `../../scripts/acp/name.mjs` from the source tree.
  const coreMatch = specifier.match(/^\.\/acp\/(.+)$/u) ??
    specifier.match(/^\.\.\/\.\.\/scripts\/acp\/(.+)$/u);
  if (coreMatch) return { owner: 'core', name: coreMatch[1], staged: core.has(coreMatch[1]) };
  // `new URL("host-runtime.mjs", import.meta.url)` is a bare sibling.
  const relative = specifier.startsWith('.') ? specifier
    : !specifier.includes(':') && !specifier.startsWith('/') ? `./${specifier}` : null;
  if (relative === null) return { owner: 'external', name: specifier, staged: true };
  const name = path.posix.normalize(path.posix.join(path.posix.dirname(fromSource), relative));
  if (name === '..' || name.startsWith('../')) return { owner: 'unresolved', name: specifier, staged: false };
  return { owner: 'feature', name, staged: sources.has(name) };
}

export async function unstagedImports({ sources, core, featureDir = FEATURE_DIR }) {
  const missing = [];
  for (const source of sources) {
    if (!MODULE_SOURCE.test(source)) continue;
    const text = await readFile(path.join(featureDir, source), 'utf8');
    for (const specifier of relativeSpecifiers(text)) {
      const resolved = resolveStagedSpecifier(specifier, { sources, core, fromSource: source });
      if (resolved.owner === 'external' || resolved.owner === 'build-only') continue;
      if (!resolved.staged) missing.push({ from: source, specifier, ...resolved });
    }
  }
  return missing;
}

// Walk imports between staged core modules. This is the graph that a
// feature-only walk cannot see: project-tools.mjs imports
// project-tools-provision.mjs and several other core helpers.
export async function unstagedCoreImports({ core, coreDir = path.join(REPO_ROOT, 'scripts/acp'), featureSources = null }) {
  if (featureSources === null) ({ sources: featureSources } = await stagedFeature());
  const missing = [];
  for (const source of core) {
    if (!MODULE_SOURCE.test(source)) continue;
    const text = await readFile(path.join(coreDir, source), 'utf8');
    for (const specifier of relativeSpecifiers(text)) {
      if (!specifier.startsWith('.')) continue;
      if (CORE_SOURCE_ONLY.has(`${source}\0${specifier}`)) continue;
      const name = path.posix.normalize(path.posix.join(path.posix.dirname(source), specifier));
      if (name === '..' || name.startsWith('../')) {
        const featureName = path.posix.normalize(path.posix.join('acp', path.posix.dirname(source), specifier));
        if (featureName === '..' || featureName.startsWith('../') || !featureSources.has(featureName))
          missing.push({ from: source, specifier, name: featureName, owner: 'feature' });
      } else if (!core.has(name)) {
        missing.push({ from: source, specifier, name, owner: 'core' });
      }
    }
  }
  return missing;
}

test('every relative reference of a staged module is also staged', async () => {
  const { sources } = await stagedFeature();
  const core = await coreFiles();
  const missing = await unstagedImports({ sources, core });
  assert.deepEqual(missing, [], `unstaged imports: ${JSON.stringify(missing, null, 2)}`);
});

test('the producer that the shipped checkout-reuse module imports is staged', async () => {
  const { sources } = await stagedFeature();
  // The exact regression: checkout-reuse ships and imports the producer.
  assert.ok(sources.has('host-checkout-reuse.mjs'));
  const text = await readFile(path.join(FEATURE_DIR, 'host-checkout-reuse.mjs'), 'utf8');
  assert.match(text, /from "\.\/host-writer-release-producer\.mjs"/u);
  assert.ok(sources.has('host-writer-release-producer.mjs'),
    'host-writer-release-producer.mjs is imported by a shipped module but not staged');
});

test('every staged resource exists with the declared mode', async () => {
  const { manifest } = await stagedFeature();
  for (const entry of manifest.resources ?? []) {
    const file = path.join(FEATURE_DIR, entry.source);
    const text = await readFile(file, 'utf8');
    assert.ok(text.length > 0, entry.source);
    assert.equal(entry.target, `.codex-linux/features/acp-task-ui/${entry.source}`);
    assert.equal(entry.mode, '0644');
  }
});

test('staged ACP assignments start without the native task-list feature', async () => {
  const fixture = await stageLayout();
  let started;
  try {
    const { startTrustedAssignment } = await import(pathToFileURL(path.join(fixture.featureDir, 'host-assignment-trusted.mjs')).href);
    const socketDir = path.join(fixture.root, 'state');
    await mkdir(socketDir, { mode: 0o700 });
    started = await startTrustedAssignment({ featureDir: fixture.featureDir, coreDir: fixture.coreDir,
      socketDir, nodePath: process.execPath, targetMode: 'read-only', assertCurrent() {},
      binding: { profile: fixture.root, parentTask: 'parent', childId: 'child',
        assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'Test assignment' } });
    assert.ok(started, 'ACP assignment must start using only its staged dependencies');
    assert.ok((await stat(started.socketPath)).isSocket());
  } finally {
    await started?.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('every declared core file exists', async () => {
  const core = await coreFiles();
  for (const name of core) {
    const info = await stat(path.join(REPO_ROOT, 'scripts/acp', name));
    assert.ok(info.isFile(), `acp-core-files.txt declares a missing file: ${name}`);
  }
});

test('Pi runtime revision inputs exist in the installed feature layout', async () => {
  const { root, featureDir } = await stageLayout();
  try {
    for (const runtime of ['host-pi-runtime.mjs', 'host-pi-api-key-runtime.mjs']) {
      const source = await readFile(path.join(featureDir, runtime), 'utf8');
      const inventory = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/u)?.[1];
      assert.ok(inventory, `${runtime} must declare its source revision inputs`);
      for (const [, relative] of inventory.matchAll(/["']([^"']+)["']/gu)) {
        const staged = path.join(featureDir, relative);
        const info = await stat(staged).catch(() => null);
        assert.ok(info?.isFile(), `${runtime} hashes an unstaged file: ${relative}`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('every helper path declared in the staged layout is in the core list', async () => {
  const { sources } = await stagedFeature();
  const core = await coreFiles();
  const missing = [];
  // Feature modules reach core helpers through `path.join(featureDir, 'acp/…')`
  // as well as imports. The import walk does not see these spawn paths.
  const featureCorePath = /path\.join\(\s*(?:featureDir|resolvedFeatureDir|FEATURE_DIR)\s*,\s*["']acp\/([^"']+\.(?:mjs|js|py|sh|c|json))["']\s*\)/gu;
  for (const source of sources) {
    if (!MODULE_SOURCE.test(source)) continue;
    const text = await readFile(path.join(FEATURE_DIR, source), 'utf8');
    for (const match of text.matchAll(featureCorePath)) {
      if (!core.has(match[1])) missing.push({ from: source, name: match[1] });
    }
  }
  // Listed core modules spawn workers and helpers by path too. A worker that
  // is not in the core list is absent from the installed closure.
  const coreDirPath = /path\.join\(\s*(?:coreDir|resolvedCoreDir)\s*,\s*["']([^"']+\.(?:mjs|js|py|sh|c))["']\s*\)/gu;
  for (const name of core) {
    if (!MODULE_SOURCE.test(name)) continue;
    const file = path.join(REPO_ROOT, 'scripts/acp', name);
    let text;
    try { text = await readFile(file, 'utf8'); } catch { continue; }
    for (const match of text.matchAll(coreDirPath)) {
      if (!core.has(match[1])) missing.push({ from: `core:${name}`, name: match[1] });
    }
  }
  assert.deepEqual(missing, [], `undeclared helper paths: ${JSON.stringify(missing, null, 2)}`);
});

test('every relative import of a staged core module is staged', async () => {
  const core = await coreFiles();
  const missing = await unstagedCoreImports({ core });
  assert.deepEqual(missing, [], `unstaged core imports: ${JSON.stringify(missing, null, 2)}`);
});

test('the staged OpenCode broker resolves the declared system helper', async () => {
  const core = await coreFiles();
  const { sources } = await stagedFeature();
  const withoutResolver = new Set(sources);
  withoutResolver.delete('host-system-runtime.mjs');
  const missing = await unstagedCoreImports({ core, featureSources: withoutResolver });
  assert.ok(missing.some(row => row.from === 'opencode-shell-broker.mjs' &&
    row.name === 'host-system-runtime.mjs' && row.owner === 'feature'));
  const fixture = await stageLayout();
  try {
    const broker = await import(pathToFileURL(path.join(fixture.coreDir, 'opencode-shell-broker.mjs')).href);
    await assert.rejects(broker.resolveProjectBubblewrap('/not-a-bwrap'), /ACP_PROJECT_BWRAP_UNAVAILABLE/);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('the actual staged layout loads every production entry point', async () => {
  const { root, featureDir } = await stageLayout();
  try {
    for (const entry of ENTRY_POINTS) {
      const module = await import(pathToFileURL(path.join(featureDir, entry)).href);
      assert.ok(Object.keys(module).length > 0,
        `${entry} loaded no exports from the staged layout`);
      if (entry === 'host-agent-tools.js') {
        const tools = module.default ?? module;
        const runtime = tools.toolRuntimeSource({ requestAsset: 'request.js', requestExportName: 'post', routes: {} });
        assert.match(runtime, /refresh_workspace/,
          'the staged tool schema is generated without the build-only patch helper');
      }
    }
    // The diagnostics worker reopens its own staged module URL; importing the
    // module alone would not prove that this second entry point can run.
    const procRoot = path.join(root, 'proc');
    await mkdir(path.join(procRoot, '42'), { recursive: true });
    const fields = new Array(50).fill('0'); fields[0] = 'S'; fields[1] = '1'; fields[19] = '123';
    await writeFile(path.join(procRoot, '42/stat'), `42 (fixture) ${fields.join(' ')}\n`);
    const { createHostDiagnostics } = await import(pathToFileURL(path.join(featureDir, 'host-diagnostics.mjs')).href);
    const diagnostics = createHostDiagnostics({ rootDir: root, procRoot, isolateCollectors: true });
    diagnostics.grant({ sessionId: 'session', childId: 'child', taskId: 'task',
      categories: ['process-inventory'], expiresAt: Date.now() + 60_000 });
    const result = await diagnostics.request({ sessionId: 'session', operation: 'process-inventory', filters: { pids: [42] } });
    assert.equal(result.status, 'ok');
    assert.equal(result.data.processes[0].pid, 42);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the staged Vibe adapter, runtime and gate actor load with their dependencies', async () => {
  const { root, featureDir } = await stageLayout();
  try {
    const vibe = await import(pathToFileURL(path.join(featureDir, 'host-vibe-adapter.mjs')).href);
    const vibeRuntime = await import(pathToFileURL(path.join(featureDir, 'host-vibe-runtime.mjs')).href);
    const gate = await import(pathToFileURL(path.join(featureDir, 'host-scope-gate-actor.mjs')).href);
    assert.equal(typeof vibe.createVibeAdapter, 'function');
    assert.equal(typeof vibeRuntime.createVibeRuntime, 'function');
    assert.equal(typeof gate.createScopeGateActor, 'function');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the staged route runtimes and core helpers load', async () => {
  const { root, featureDir, coreDir } = await stageLayout();
  try {
    for (const entry of ROUTE_RUNTIME_MODULES) {
      const module = await import(pathToFileURL(path.join(featureDir, entry)).href);
      assert.ok(Object.keys(module).length > 0,
        `${entry} loaded no exports from the staged layout`);
    }
    for (const entry of CORE_ROUTE_MODULES) {
      const module = await import(pathToFileURL(path.join(coreDir, entry)).href);
      assert.ok(Object.keys(module).length > 0,
        `${entry} loaded no exports from the staged core layout`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function stagedRouteCandidates({ root, featureDir, coreDir }) {
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  const script = `import { pathToFileURL } from 'node:url';
const [featureDir, coreDir, rootDir] = process.argv.slice(1);
const runtime = await import(pathToFileURL(featureDir + '/host-runtime.mjs').href);
const pause = await import(pathToFileURL(featureDir + '/host-route-pause-policy.mjs').href);
const inventory = await import(pathToFileURL(featureDir + '/host-tool-inventory.mjs').href);
const router = await runtime.createAcpChildTaskRouter({ featureDir, coreDir, rootDir,
  readOnlyDiagnostics: true, env: {},
  readRoutePausePolicy: () => pause.EMPTY_ROUTE_PAUSE_POLICY });
if (!router.available) { console.error('unavailable'); process.exit(2); }
const result = await router.route('eligibleAgents');
console.log(JSON.stringify({ ok: result.ok, agents: result.json?.agents?.map(({ kind, status }) => ({ kind, status })),
  inventoryKinds: inventory.ROUTE_TOOL_MATRIX.map(row => row.agentKind), error: result.error }));
await router.shutdown();`;
  const { stdout } = await execFileAsync(process.execPath,
    ['--input-type=module', '-e', script, featureDir, coreDir, path.join(root, 'state')],
    { env: { PATH: process.env.PATH, HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local/state') },
    timeout: 30_000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout.trim());
}

function assertStagedRoutesLoaded(result) {
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.agents.map(agent => agent.kind).sort(), ['agy', 'claude-code', 'codex-acp', 'deepseek',
    'grok-build', 'mimo', 'mcode', 'vibe', 'muse', 'opencode', 'pi', 'qwen-code'].sort());
  const unavailable = result.agents.filter(agent => agent.status === 'metadata-unavailable').map(agent => agent.kind);
  assert.deepEqual(unavailable, [], `staged candidate metadata unavailable: ${unavailable.join(', ')}`);
  const inventory = result.inventoryKinds ?? [];
  assert.equal(new Set(inventory).size, inventory.length, 'tool inventory has duplicate kinds');
  assert.deepEqual([...inventory].sort(), result.agents.map(agent => agent.kind).sort(),
    'tool inventory does not match staged router candidates');
}

test('the actual router loads every route from the staged layout', async () => {
  const fixture = await stageLayout();
  try {
    const result = await stagedRouteCandidates(fixture);
    assertStagedRoutesLoaded(result);
    assert.throws(() => assertStagedRoutesLoaded({ ...result,
      inventoryKinds: result.inventoryKinds.filter(kind => kind !== 'mimo') }), /tool inventory does not match/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('a missing registered candidate is not mistaken for a loaded route', async () => {
  const fixture = await stageLayout({ omitFeature: ['host-vibe-candidate.mjs'] });
  try {
    const result = await stagedRouteCandidates(fixture);
    assert.equal(result.agents.find(agent => agent.kind === 'vibe')?.status, 'metadata-unavailable');
    assert.throws(() => assertStagedRoutesLoaded(result), /staged candidate metadata unavailable: vibe/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('a missing transitive core dependency is detected', async () => {
  const core = await coreFiles();
  const withoutProvision = new Set(core);
  withoutProvision.delete('project-tools-provision.mjs');
  const missing = await unstagedCoreImports({ core: withoutProvision });
  assert.ok(missing.some((row) => row.from === 'project-tools.mjs' &&
    row.name === 'project-tools-provision.mjs'),
  `missing transitive core import was not detected: ${JSON.stringify(missing, null, 2)}`);

  const { root, coreDir } = await stageLayout({ omitCore: ['project-tools-provision.mjs'] });
  try {
    await assert.rejects(
      import(pathToFileURL(path.join(coreDir, 'project-tools.mjs')).href),
      /project-tools-provision|ERR_MODULE_NOT_FOUND/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the staged walk detects a real missing sibling and a missing core dependency', async () => {
  const { sources } = await stagedFeature();
  const core = await coreFiles();

  // A real reachable sibling: host-checkout-reuse imports the producer.
  const withoutProducer = new Set(sources);
  withoutProducer.delete('host-writer-release-producer.mjs');
  const missingSibling = await unstagedImports({ sources: withoutProducer, core });
  assert.ok(missingSibling.some((row) => row.from === 'host-checkout-reuse.mjs' &&
    row.name === 'host-writer-release-producer.mjs'),
  `missing sibling was not detected: ${JSON.stringify(missingSibling, null, 2)}`);

  // A real URL-based core dependency: host-muse-runtime loads the model policy
  // through `new URL('./acp/muse-model-policy.mjs', import.meta.url)`.
  const withoutPolicy = new Set(core);
  withoutPolicy.delete('muse-model-policy.mjs');
  const missingCore = await unstagedImports({ sources, core: withoutPolicy });
  assert.ok(missingCore.some((row) => row.from === 'host-muse-runtime.mjs' &&
    row.owner === 'core' && row.name === 'muse-model-policy.mjs'),
  `missing core dependency was not detected: ${JSON.stringify(missingCore, null, 2)}`);
});

test('the descriptor and stage hook declare and invoke the scope-gate stage output', async () => {
  const { manifest, sources, stageOutputs } = await stagedFeature();
  assert.deepEqual(manifest.stageOutputs ?? [], EXPECTED_STAGE_OUTPUTS,
    'the production stageOutputs declaration drifted from the pinned gate output');
  assert.equal(typeof manifest.entrypoints?.stageHook, 'string',
    'a declared stage output requires the stage hook entrypoint');
  for (const name of stageOutputs.keys())
    assert.ok(!sources.has(name), `${name} must not also be a tracked resource`);
  assert.ok((await stat(path.join(FEATURE_DIR, 'host-scope-gate'))).isDirectory());
  const hook = await readFile(path.join(FEATURE_DIR, manifest.entrypoints.stageHook), 'utf8');
  assert.match(hook, /node "\$SCRIPT_DIR\/linux-features\/acp-task-ui\/host-scope-gate\/stage-gate\.mjs"/u,
    'stage.sh must invoke the verified stage module for the declared output');
  assert.match(hook, /node "\$SCRIPT_DIR\/scripts\/acp\/project-tools-bundle\.mjs" stage/u,
    'stage.sh must build or carry the project-tools bundle');
});

test('Debian packages declare ACP sandbox dependencies only when ACP is enabled', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'acp-package-deps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'features.json');
  const loader = createRequire(import.meta.url)(path.join(REPO_ROOT, 'scripts/lib/linux-features.js'));
  await writeFile(config, JSON.stringify({ enabled: ['acp-task-ui'] }));
  assert.deepEqual(loader.enabledLinuxFeaturePackageDependencies({ featuresConfigPath: config, packageFormat: 'deb' }),
    ['bubblewrap', 'socat', 'util-linux']);
  await writeFile(config, JSON.stringify({ enabled: [] }));
  assert.deepEqual(loader.enabledLinuxFeaturePackageDependencies({ featuresConfigPath: config, packageFormat: 'deb' }), []);
});

test('the real feature loader registers the ACP gate only after the declared output exists', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'acp-loader-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = path.join(root, 'features.json'), appDir = path.join(root, 'app');
  await writeFile(config, JSON.stringify({ enabled: ['acp-task-ui'] }));
  const loader = createRequire(import.meta.url)(path.join(REPO_ROOT, 'scripts/lib/linux-features.js'));
  const options = { featuresConfigPath: config };
  loader.stageEnabledLinuxFeatureInstall(appDir, options);
  const staged = JSON.parse(await readFile(path.join(appDir, '.codex-linux/linux-features-staged.json'), 'utf8'));
  assert.deepEqual(staged.pendingStageOutputs, EXPECTED_STAGE_OUTPUTS.map(({ target, mode }) =>
    ({ id: 'acp-task-ui', type: 'stageOutput', target, mode })));
  assert.throws(() => loader.registerLinuxFeatureStageOutputs(appDir, options), /stage output is missing/i);
  const gate = path.join(appDir, EXPECTED_STAGE_OUTPUTS[0].target);
  await writeFile(gate, 'owned loader fixture');
  await chmod(gate, 0o555);
  assert.throws(() => loader.registerLinuxFeatureStageOutputs(appDir, options), /stage output is missing/i);
  const bundle = path.join(appDir, EXPECTED_STAGE_OUTPUTS[1].target);
  await writeFile(bundle, 'owned bundle fixture');
  await chmod(bundle, 0o644);
  for (const { target, mode } of EXPECTED_STAGE_OUTPUTS.slice(2)) {
    const output = path.join(appDir, target);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, 'owned stage fixture');
    await chmod(output, Number.parseInt(mode, 8));
  }
  loader.registerLinuxFeatureStageOutputs(appDir, options);
  assert.ok(loader.stagedLinuxFeatureFiles(appDir).some(row =>
    row.id === 'acp-task-ui' && row.target === EXPECTED_STAGE_OUTPUTS[0].target && row.mode === '0555'));
});

test('the staged layout carries a readable generated helper', async () => {
  const fixture = await stageLayout();
  try {
    const helper = path.join(fixture.featureDir, 'host-scope-gate');
    const info = await stat(helper);
    assert.ok(info.isFile());
    assert.equal(info.mode & 0o777, 0o555);
    const runtime = await import(pathToFileURL(path.join(fixture.featureDir, 'host-runtime.mjs')).href);
    assert.ok((await runtime.readScopeGateDigestBytes(helper)).length > 0);
    await rm(helper);
    await assert.rejects(runtime.readScopeGateDigestBytes(helper), error => error.code === 'ENOENT');
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('the staged catalog honors project agent states with no provider calls', { timeout: 30000 }, async () => {
  const fixture = await stageLayout();
  try {
    const project = path.join(fixture.root, 'project');
    const home = path.join(fixture.root, 'home');
    await mkdir(path.join(project, '.codex-council'), { recursive: true });
    await mkdir(home);
    await writeFile(path.join(project, '.codex-council', 'agents.json'),
      JSON.stringify({ schemaVersion: 1, agents: { pi: 'paused' } }));
    const args = [path.join(fixture.coreDir, 'codex-desktop-acp.mjs'), 'council-catalog', '--project-root', project];
    const options = { timeout: 25000, maxBuffer: 1024 * 1024, cwd: project,
      env: { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', TMPDIR: fixture.root,
        XDG_CACHE_HOME: path.join(home, '.cache'), XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_STATE_HOME: path.join(home, '.local/state') } };
    const { stdout } = await execFileAsync(process.execPath, args, options);
    assert.match(stdout, /Enabled \(will check\): none/);
    assert.match(stdout, /Paused \(not checked\): pi/);
    assert.doesNotMatch(stdout, /Checking pi:/);
    const text = await readFile(path.join(project, '.codex-council/model-catalog.jsonc'), 'utf8');
    const catalog = JSON.parse(text.split('\n').filter(line => !line.startsWith('//')).join('\n'));
    assert.deepEqual(catalog.agents.map(agent => [agent.agent, agent.discovery]), [['pi', 'paused']]);
    await writeFile(path.join(project, '.codex-council/agents.json'), '{ invalid');
    await assert.rejects(execFileAsync(process.execPath, args, options), error => {
      assert.match(error.stderr, /project agent configuration unavailable/);
      return true;
    });
    assert.equal(await readFile(path.join(project, '.codex-council/model-catalog.jsonc'), 'utf8'), text);
    await rm(path.join(project, '.codex-council/agents.json'));
    await assert.rejects(execFileAsync(process.execPath, args, options), error => {
      assert.match(error.stderr, /council-catalog needs \.codex-council\/agents\.json/);
      return true;
    });
    assert.equal(await readFile(path.join(project, '.codex-council/model-catalog.jsonc'), 'utf8'), text);
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('the installed catalog names the initializer that ships with the app', { timeout: 30000 }, async () => {
  const fixture = await stageLayout();
  try {
    const featureDir = path.join(fixture.root, '.codex-linux/features/acp-task-ui');
    const project = path.join(fixture.root, 'project');
    await mkdir(path.dirname(featureDir), { recursive: true });
    await mkdir(project);
    await rename(fixture.featureDir, featureDir);
    const skill = 'plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs';
    await assert.rejects(execFileAsync(process.execPath,
      [path.join(featureDir, 'acp/codex-desktop-acp.mjs'), 'council-catalog', '--project-root', project],
      { env: { PATH: process.env.PATH, HOME: fixture.root } }), error => {
      assert.ok(error.stderr.includes(path.join(fixture.root, 'resources', skill)), 'the installed initializer is named');
      assert.ok(!error.stderr.includes('acp/council-config.mjs'), 'the unstaged source entrypoint is not named');
      return true;
    });
    assert.ok((await stat(path.join(REPO_ROOT, skill))).isFile());
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});
