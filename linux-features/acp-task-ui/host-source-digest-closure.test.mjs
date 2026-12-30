import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

// Known limit: the edge model follows literal relative specifiers (static import and
// export, import("./x"), require("./x"), new URL("./x", import.meta.url)) and module
// loads whose path is built from featureDir/coreDir (including aliases such as
// resolvedCoreDir, options.featureDir and options.coreDir), or from the runtime
// layout's staged spec.acpDir, and then imported (see computedModuleEntries).
// Named string constants are followed module-wide,
// with no distance window. A path built from those directories that is never imported,
// such as a helper started as a child process, is not an edge of the closure.
const feature = path.dirname(fileURLToPath(import.meta.url));
const core = path.resolve(feature, '../../scripts/acp');
const targets = ['host-muse-runtime.mjs', 'host-pi-trusted-host.mjs', 'host-agy-runtime.mjs',
  'host-grok-runtime.mjs', 'host-pi-api-key-runtime.mjs', 'host-opencode-runtime.mjs',
  'host-opencode-oauth-runtime.mjs', 'host-claude-runtime.mjs', 'host-codex-runtime.mjs',
  'host-pi-runtime.mjs', 'host-vibe-runtime.mjs', 'host-deepseek-runtime.mjs',
  'host-qwen-runtime.mjs', 'host-mimo-runtime.mjs', 'host-mcode-runtime.mjs'];

// The shared ACP assignment plane.
//
// Every runtime loads these modules from the same staged files, through the
// literal dynamic import in its adapter. They decide child-task permissions,
// so each runtime that can reach them binds them: a digest that omits them
// would not change when the modules that grant capabilities change.
//
// The set is not an exemption. It is checked below so that every runtime
// which reaches a module also binds it, so the plane cannot quietly become
// per-runtime-unbound again.
const assignmentPlane = [
  'host-assignment-trusted.mjs', 'host-assignment-task-list-core.mjs', 'host-assignment-lane.mjs',
  'host-assignment-mcp.mjs', 'host-assignment-witness.mjs', 'host-assignment-launch.mjs',
  'host-assignment-qwen-permission.mjs', 'host-assignment-peer.mjs', 'host-qwen-assignment.mjs',
  'host-assignment-registration.mjs',
];

// Comments inside a digest list are not list entries, and an apostrophe in a
// comment would otherwise pair with a later quote and swallow real entries.
// Strip comments first, keeping string literals intact.
function stripComments(text) {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"' || char === "'" || char === '`') {
      out += char;
      index += 1;
      while (index < text.length) {
        out += text[index];
        if (text[index] === '\\') { out += text[index + 1] ?? ''; index += 2; continue; }
        if (text[index] === char) { index += 1; break; }
        index += 1;
      }
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function listEntries(text) {
  return [...text.matchAll(/["']([^"']+)["']/gu)].map(match => match[1]);
}

// The digest inputs one runtime hashes: frozen source lists plus the inline
// digest loops that hash a list of files directly. A CORE_FILES list names
// files that are staged from the ACP core directory.
function declaredSourceFiles(source) {
  const declared = new Set();
  const clean = stripComments(source);
  for (const [, name, contents] of clean.matchAll(/const\s+([A-Z_]*(?:SOURCE_FILES|CORE_FILES))\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/gu)) {
    for (const entry of listEntries(contents))
      declared.add(name.endsWith('CORE_FILES') ? 'acp/' + entry : entry);
  }
  for (const [, variable, contents, body] of clean.matchAll(/for\s*\(\s*const\s+(\w+)\s+of\s+\[([^\]]*?)\]\s*\)\s*\{([^{}]*)\}/gu)) {
    // Only a digest loop names the file it hashes; other `for (const x of [...])`
    // loops in these files carry unrelated data. A digest loop reads the named
    // file and folds it into a hash, so the body must show both. `digest(` is
    // not the marker on its own: the Claude runtime folds a streamed file hash
    // into a running hash instead.
    if (!/\.update\(/.test(body) || !/(?:hashFile|digest|readFile)\(/.test(body) ||
      !body.includes(variable)) continue;
    const coreList = /coreDir/.test(body);
    for (const entry of listEntries(contents))
      declared.add(coreList ? 'acp/' + entry : entry);
  }
  // An object-shaped list names its feature and core arrays separately, as the
  // Vibe runtime does; core entries carry the acp/ prefix like the array form.
  for (const [, name, contents] of clean.matchAll(/const\s+([A-Z_]*SOURCE_FILES)\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/gu)) {
    for (const [, part, entries] of contents.matchAll(/(feature|core)\s*:\s*Object\.freeze\(\[([\s\S]*?)\]\)/gu)) {
      for (const entry of listEntries(entries)) declared.add(part === 'core' ? 'acp/' + entry : entry);
    }
  }
  return declared;
}

// Every literal relative module edge a file can carry. A dynamic import and a
// require load exactly as much source as a static import, so the closure has
// to follow them too: an edge the runtime actually takes must be bound.
//
// A static import may span several lines, so the pattern reads to the `from`
// clause rather than to the end of the line. The clause cannot cross a quote,
// which keeps it inside one import statement.
function relativeModuleEdges(source) {
  const edges = new Set();
  const add = value => { if (typeof value === 'string' && value.startsWith('.')) edges.add(value); };
  for (const [, specifier] of source.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*["'](\.[^"']+)["']/gu)) add(specifier);
  for (const [, specifier] of source.matchAll(/\bimport\s+["'](\.[^"']+)["']/gu)) add(specifier);
  for (const [, specifier] of source.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/gu)) add(specifier);
  for (const [, specifier] of source.matchAll(/\brequire\(\s*["'](\.[^"']+)["']\s*\)/gu)) add(specifier);
  for (const [, specifier] of source.matchAll(/new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/gu)) add(specifier);
  return edges;
}

function sourcePath(entry) {
  return entry.startsWith('acp/') ? path.join(core, entry.slice(4)) : path.join(feature, entry);
}

function relativeEntry(fromFile, specifier) {
  const resolved = path.resolve(path.dirname(fromFile), specifier);
  if (resolved.startsWith(feature + path.sep)) return path.relative(feature, resolved);
  if (resolved.startsWith(core + path.sep)) return 'acp/' + path.relative(core, resolved);
  return null;
}

// Module loads whose path is built from featureDir/coreDir at run time. A load
// counts when it is an import(...) of pathToFileURL(...) whose argument is a
// path.join or path.resolve call on featureDir, coreDir or an alias for them
// (resolvedCoreDir, options.featureDir, options.coreDir, spec.acpDir) with a literal
// module name or a named string constant holding one, or a variable that such
// a call feeds. The literal names the module, so it is an edge of the closure.
// A staged copy under the feature's acp/ folder stands for the core module it
// copies. Named constants are followed module-wide with no distance window:
// a constant defined near the top of its module is still the module the load
// reaches, however far below the load it is defined.
const BASE_EXPRESSION = String.raw`(?:featureDir|coreDir|resolvedCoreDir|options\.featureDir|options\.coreDir|spec\.acpDir)`;
const PATH_BUILD = new RegExp(String.raw`\bpath\.(?:join|resolve)\(\s*(${BASE_EXPRESSION})\s*,\s*(['"])([^'"]+\.(?:mjs|cjs|js))\2\s*\)`, 'gu');
const PATH_BUILD_WITH_CONST = new RegExp(String.raw`\bpath\.(?:join|resolve)\(\s*(${BASE_EXPRESSION})\s*,\s*([A-Za-z_$][\w$]*)\s*\)`, 'gu');
const INLINE_MODULE_LOAD = new RegExp(String.raw`\bimport\(\s*pathToFileURL\(\s*path\.(?:join|resolve)\(\s*(${BASE_EXPRESSION})\s*,\s*(['"])([^'"]+\.(?:mjs|cjs|js))\2\s*\)`, 'gu');
const INLINE_CONST_MODULE_LOAD = new RegExp(String.raw`\bimport\(\s*pathToFileURL\(\s*path\.(?:join|resolve)\(\s*(${BASE_EXPRESSION})\s*,\s*([A-Za-z_$][\w$]*)\s*\)`, 'gu');
const VARIABLE_MODULE_LOAD = /\bimport\(\s*pathToFileURL\(\s*([A-Za-z_$][\w$]*)\s*\)/gu;
const ASSIGNMENT = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/gu;
const IDENTIFIER = /\b[A-Za-z_$][\w$]*\b/gu;
const STRING_CONSTANT = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"])([^'"]+\.(?:mjs|cjs|js))\2\s*;/gu;
// Path builds that a variable's value is derived from, followed through the
// variables its assignments read. A name may be assigned in more than one
// function of one module, so every assignment is followed: mixing across
// functions is conservative (it can only add an edge), while last-wins
// would drop the assignment the load actually uses. The visited set stops
// cycles.
function stringConstants(source) {
  return new Map([...source.matchAll(STRING_CONSTANT)].map(([, name, , literal]) => [name, literal]));
}
function pathBuildsFeeding(name, assignments, constants, visited = new Set()) {
  if (visited.has(name) || !assignments.has(name)) return [];
  visited.add(name);
  const builds = [];
  for (const right of assignments.get(name)) {
    builds.push(...[...right.matchAll(PATH_BUILD)].map(match => ({ base: match[1], literal: match[3] })));
    for (const match of right.matchAll(PATH_BUILD_WITH_CONST)) {
      const literal = constants.get(match[2]);
      if (literal) builds.push({ base: match[1], literal });
    }
    for (const [reference] of right.matchAll(IDENTIFIER)) builds.push(...pathBuildsFeeding(reference, assignments, constants, visited));
  }
  return builds;
}
function computedModuleEntries(source) {
  const entries = new Set();
  const stagedDir = path.join(feature, 'acp');
  const add = ({ base, literal }) => {
    if (typeof literal !== 'string' || !literal) return;
    // A core-anchored base (coreDir, or its alias resolvedCoreDir / options.coreDir)
    // resolves under the core directory; a layout acpDir resolves under the
    // feature's staged acp/ copies; every other feature-anchored base
    // (featureDir, options.featureDir) resolves under the feature directory.
    // A literal already named acp/<file> is the staged copy standing for the
    // core file it copies.
    const coreAnchored = /coredir/i.test(base);
    const stagedAnchored = /acpdir/i.test(base);
    const resolved = path.resolve(coreAnchored ? core : stagedAnchored ? stagedDir : feature, literal);
    if (resolved.startsWith(core + path.sep)) entries.add(`acp/${path.relative(core, resolved)}`);
    else if (resolved.startsWith(stagedDir + path.sep)) entries.add(`acp/${path.relative(stagedDir, resolved)}`);
    else if (resolved.startsWith(feature + path.sep)) entries.add(path.relative(feature, resolved));
  };
  const clean = stripComments(source);
  const constants = stringConstants(clean);
  const assignments = new Map();
  for (const [, name, right] of clean.matchAll(ASSIGNMENT)) {
    if (!assignments.has(name)) assignments.set(name, []);
    assignments.get(name).push(right);
  }
  for (const [, base, , literal] of clean.matchAll(INLINE_MODULE_LOAD)) add({ base, literal });
  for (const [, base, name] of clean.matchAll(INLINE_CONST_MODULE_LOAD)) {
    const literal = constants.get(name);
    if (literal) add({ base, literal });
  }
  for (const load of clean.matchAll(VARIABLE_MODULE_LOAD)) {
    for (const build of pathBuildsFeeding(load[1], assignments, constants)) add(build);
  }
  return entries;
}

// Every module one runtime reaches through its declared digest inputs.
async function reachableModules(listed) {
  const queue = [...listed].map(entry => ({ entry, file: sourcePath(entry) }));
  const seen = new Map(queue.map(item => [item.entry, item.file]));
  while (queue.length) {
    const { entry, file } = queue.shift();
    let source;
    try { source = await readFile(file, 'utf8'); } catch { continue; }
    for (const specifier of relativeModuleEdges(source)) {
      const relative = relativeEntry(file, specifier);
      if (relative === null || seen.has(relative)) continue;
      const target = sourcePath(relative);
      seen.set(relative, target);
      queue.push({ entry: relative, file: target });
    }
    for (const relative of computedModuleEntries(source)) {
      if (seen.has(relative)) continue;
      const target = sourcePath(relative);
      seen.set(relative, target);
      queue.push({ entry: relative, file: target });
    }
  }
  return seen;
}

// Explicit omission allow-list: a module a runtime reaches but does not bind
// must carry a recorded proof of non-load (absent from the static graph and
// the load trace, and no computed import can resolve to it). An entry
// without proof fails the test. Empty means no runtime omits a reachable
// module: every runtime's identity is a superset of its static reachable set.
const OMITTED_WITH_PROOF = Object.freeze({});
// Every omission entry (if any) must carry its proof reference.
for (const [entry, proof] of Object.entries(OMITTED_WITH_PROOF)) {
  assert.ok(typeof proof?.reason === 'string' && proof.reason.trim().length >= 20 &&
    typeof proof?.review === 'string' && proof.review.trim().length >= 8,
    `omitted module ${entry} needs an explicit proof reason and review reference`);
}

const declaredByRuntime = new Map();
for (const target of targets) {
  declaredByRuntime.set(target, declaredSourceFiles(await readFile(path.join(feature, target), 'utf8')));
}

for (const target of targets) test(`${target} hashes its relative source dependencies`, async () => {
  const source = await readFile(path.join(feature, target), 'utf8');
  const listed = declaredByRuntime.get(target);
  assert.ok(listed.size > 0, 'the route declares its digest inputs');
  if (target === 'host-opencode-runtime.mjs') {
    assert.match(source, /import\(['"]\.\/host-child-task-service\.mjs['"]\)/u);
    assert.ok(listed.has('host-child-task-service.mjs'), 'the dynamically loaded checkout verifier is hashed');
  }
  if (target === 'host-grok-runtime.mjs') {
    const confined = source.match(/for\s*\(const name of \[([^\]]*?)\]\)\s*\{\s*hash\.update/u);
    assert.ok(confined, 'the confined runtime declares its inline digest inputs');
    const inputs = new Set(listEntries(stripComments(confined[1])));
    assert.ok(inputs.has('host-memory-access.mjs'), 'the host memory gate is hashed');
    assert.ok(inputs.has('host-trusted-host-scopes.mjs'), 'trusted scope evidence is hashed');
  }
  const reachable = await reachableModules(listed);
  const missing = [];
  for (const [entry, file] of reachable) {
    if (listed.has(entry)) continue;
    if (OMITTED_WITH_PROOF[entry]) continue;
    // A runtime's digest has to cover every module that runtime can load.
    // Another runtime hashing the same module does not protect this one: this
    // runtime's digest would not change when that module changes, so a
    // tampered file would pass its own check. There is no exemption unless
    // the omission carries a recorded proof of non-load.
    missing.push(`${entry} imported by ${path.basename(file)}`);
  }
  assert.deepEqual(missing, []);
  for (const omitted of Object.keys(OMITTED_WITH_PROOF)) {
    assert.ok(!reachable.has(omitted),
      `${omitted} is allow-listed as omitted but is reachable; the proof is stale`);
  }
});

test('the shared assignment plane is bound by every runtime that reaches it', async () => {
  const loadedBy = new Map();
  for (const [target, listed] of declaredByRuntime) {
    const reachable = await reachableModules(listed);
    for (const entry of reachable.keys()) {
      if (!loadedBy.has(entry)) loadedBy.set(entry, new Set());
      loadedBy.get(entry).add(target);
    }
  }
  for (const entry of assignmentPlane) {
    assert.ok(statSync(sourcePath(entry), { throwIfNoEntry: false })?.isFile(),
      `assignment plane entry must exist: ${entry}`);
    const reachers = loadedBy.get(entry) ?? new Set();
    assert.ok(reachers.size >= 2,
      `assignment plane entry must be reached by more than one runtime: ${entry}`);
    for (const target of reachers) {
      assert.ok(declaredByRuntime.get(target).has(entry),
        `${target} reaches ${entry} and must bind it`);
    }
  }
});

// A module that a runtime loads through a path built from featureDir or coreDir is
// an edge of the closure, even though no literal import names it.
test('module loads built from featureDir or coreDir are edges of the closure', async () => {
  const fromChildService = await reachableModules(['host-child-task-service.mjs']);
  assert.ok(fromChildService.has('acp/stdio-transport.mjs'),
    'the stdio transport that the child task service loads through a computed path is in the closure');
  const fromCodex = await reachableModules(['host-codex-runtime.mjs']);
  assert.ok(fromCodex.has('host-input-staging.mjs'),
    'the input staging module that the Codex runtime loads through a computed path is in the closure');
  const fromQwen = await reachableModules(['host-qwen-runtime.mjs']);
  assert.ok(fromQwen.has('acp/core.mjs'),
    'the control core that the Qwen probe loads from its layout acpDir is in the closure');
  assert.ok(fromQwen.has('acp/stdio-transport.mjs'),
    'the stdio transport loaded from the same layout acpDir is in the closure');
});

// The DeepSeek identity must move when any file it binds changes, feature or core.
test('the DeepSeek source identity binds every listed file by name and content', async t => {
  const runtime = await import('./host-deepseek-runtime.mjs');
  assert.equal(typeof runtime.collectDeepSeekSourceIdentity, 'function', 'the DeepSeek runtime exports its source identity');
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const featureDir = path.join(root, 'feature');
  const coreDir = path.join(root, 'core');
  for (const [dir, names] of [[featureDir, runtime.DEEPSEEK_SOURCE_FILES], [coreDir, runtime.DEEPSEEK_CORE_FILES]]) {
    for (const name of names) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), 'bound');
    }
  }
  const identity = () => runtime.collectDeepSeekSourceIdentity({ featureDir, coreDir });
  const initial = await identity();
  await writeFile(path.join(featureDir, 'host-bwrap-argv.mjs'), 'changed');
  assert.notEqual(await identity(), initial, 'a feature file moves the identity');
  await writeFile(path.join(featureDir, 'host-bwrap-argv.mjs'), 'bound');
  assert.equal(await identity(), initial, 'restoring the file restores the identity');
  await writeFile(path.join(coreDir, 'bubblewrap-argv.mjs'), 'changed');
  assert.notEqual(await identity(), initial, 'a core file moves the identity');
});

test('a named constant defined far from its computed load is still an edge', async t => {
  const name = 'host-closure-fixture.mjs';
  const file = path.join(feature, name);
  t.after(() => rm(file, { force: true }));
  // The constant is defined more than 5000 characters above the load, past
  // any distance window an edge model might keep.
  const padding = Buffer.alloc(6000, 'x').toString('base64').slice(0, 6000);
  await writeFile(file, `import path from 'node:path';\nimport { pathToFileURL } from 'node:url';\nconst DISTANT = "host-send-intent.mjs";\nconst _pad = "${padding}";\n${'export const _n = 1;\n'.repeat(40)}export async function load() { return import(pathToFileURL(path.join(featureDir, DISTANT)).href); }\n`);
  const reachable = await reachableModules([name]);
  assert.ok(reachable.has('host-send-intent.mjs'),
    'the distant named constant must be followed to its module');
});

test('dropping one loaded module from an identity fails the closure', async () => {
  const listed = new Set(declaredByRuntime.get('host-muse-runtime.mjs'));
  assert.ok(listed.has('host-child-task-service.mjs'), 'the service is bound by the Muse identity');
  listed.delete('host-child-task-service.mjs');
  const reachable = await reachableModules(declaredByRuntime.get('host-muse-runtime.mjs'));
  const missing = [...reachable.keys()].filter(entry => !listed.has(entry) && !OMITTED_WITH_PROOF[entry]);
  assert.ok(missing.includes('host-child-task-service.mjs'),
    'dropping a loaded module from the identity must be detected');
  assert.ok(reachable.has('host-workflow-readiness.mjs'),
    'the service load must surface its readiness dependency');
});

test('every runtime identity is a superset of its traced import-time loads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'closure-trace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const loaderPath = path.join(root, 'load-trace-loader.mjs');
  await writeFile(loaderPath, `import fs from 'node:fs';
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  const file = process.env.LOAD_TRACE_FILE;
  if (file && result.url && result.url.startsWith('file://')) {
    try { fs.appendFileSync(file, result.url + '\\n'); } catch {}
  }
  return result;
}
`);
  const traceFile = path.join(root, 'traced.txt');
  for (const target of targets) {
    await writeFile(traceFile, '');
    const result = spawnSync(process.execPath,
      ['--loader', loaderPath, '--eval',
        `await import(${JSON.stringify(pathToFileURL(path.join(feature, target)).href)});`],
      { env: { ...process.env, LOAD_TRACE_FILE: traceFile }, encoding: 'utf8' });
    assert.equal(result.status, 0, `${target} must import without provider contact: ${result.stderr}`);
    const traced = new Set();
    for (const line of (await readFile(traceFile, 'utf8')).split('\n')) {
      if (!line) continue;
      const resolved = fileURLToPath(line);
      if (resolved.startsWith(feature + path.sep)) traced.add(path.relative(feature, resolved));
      else if (resolved.startsWith(core + path.sep)) traced.add(`acp/${path.relative(core, resolved)}`);
    }
    assert.ok(traced.size > 0, `${target} must trace at least its own entry module`);
    const listed = declaredByRuntime.get(target);
    const unbound = [...traced].filter(entry => !listed.has(entry) && !OMITTED_WITH_PROOF[entry]);
    assert.deepEqual(unbound, [], `${target} does not bind its traced loads: ${unbound.join(', ')}`);
    console.log(`${target}: bound=${listed.size} traced=${traced.size} omitted=${Object.keys(OMITTED_WITH_PROOF).length} unbound=${unbound.length}`);
  }
});

test('Qwen, MiMo and Mcode identities bind the browser boundary and host core they load', async t => {
  const cases = [
    ['host-qwen-runtime.mjs', './host-qwen-runtime.mjs', 'QWEN_SOURCE_FILES', 'QWEN_CORE_FILES', 'collectQwenSourceIdentity', 'QWEN_HOST_CORE_CLASSIFICATION'],
    ['host-mimo-runtime.mjs', './host-mimo-runtime.mjs', 'MIMO_SOURCE_FILES', 'MIMO_CORE_FILES', 'collectMimoSourceIdentity', 'MIMO_HOST_CORE_CLASSIFICATION'],
    ['host-mcode-runtime.mjs', './host-mcode-runtime.mjs', 'MCODE_SOURCE_FILES', 'MCODE_CORE_FILES', 'collectMcodeSourceIdentity', 'MCODE_HOST_CORE_CLASSIFICATION'],
  ];
  const hostCore = ['host-child-task-service.mjs', 'host-workflow-readiness.mjs', 'host-send-intent.mjs',
    'host-dispatch-ack.mjs', 'host-grant-changes.mjs', 'host-checkout-reuse.mjs', 'host-runtime.mjs'];
  for (const [entry, specifier, sourceName, coreName, collectName, className] of cases) {
    const runtime = await import(specifier);
    assert.equal(typeof runtime[collectName], 'function', `${entry} exports ${collectName}`);
    const bound = new Set([...runtime[sourceName], ...runtime[coreName].map(name => `acp/${name}`)]);
    assert.ok(bound.has(entry), `${entry} binds itself`);
    // The browser boundary reached through the dynamic project-tools load is bound.
    assert.ok(bound.has('acp/browser-broker.mjs'), `${entry} binds the browser broker`);
    assert.ok(bound.has('acp/browser-proof.mjs'), `${entry} binds the browser proof`);
    const reachable = await reachableModules([entry]);
    const unbound = [...reachable.keys()].filter(item => !bound.has(item));
    assert.deepEqual(unbound, [], `${entry} does not bind its static reachable set: ${unbound.join(', ')}`);
    // Classification tables are recorded and hold: proven-not-loaded modules
    // are absent from both the static graph and the bound set. If a later
    // change starts loading one, this test trips.
    const classification = runtime[className];
    assert.ok(classification, `${entry} records its host-core classification`);
    for (const name of hostCore) {
      assert.equal(classification[name], 'proven-not-loaded', `${entry} classifies ${name} as proven not loaded`);
      assert.ok(!reachable.has(name), `${entry} must not reach ${name}`);
      assert.ok(!bound.has(name), `${entry} must not bind ${name}`);
    }
    // The source identity moves when a bound browser module changes (R2-M10).
    const root = await mkdtemp(path.join(os.tmpdir(), `identity-${entry}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const featureDir = path.join(root, 'feature');
    const coreDir = path.join(root, 'core');
    for (const [dir, names] of [[featureDir, runtime[sourceName]], [coreDir, runtime[coreName]]]) {
      for (const name of names) {
        await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
        await writeFile(path.join(dir, name), 'bound');
      }
    }
    const identity = () => runtime[collectName]({ featureDir, coreDir });
    const initial = await identity();
    await writeFile(path.join(coreDir, 'browser-proof.mjs'), 'changed');
    assert.notEqual(await identity(), initial, `${entry} identity moves when the browser proof changes`);
    await writeFile(path.join(coreDir, 'browser-proof.mjs'), 'bound');
    assert.equal(await identity(), initial, `${entry} identity is restored when the file is restored`);
    if (entry === 'host-qwen-runtime.mjs') {
      assert.ok(bound.has('acp/core.mjs'), 'the Qwen identity binds the control core it loads from spec.acpDir');
      assert.ok(reachable.has('acp/core.mjs'), 'the closure edge model reaches core.mjs through spec.acpDir');
      await writeFile(path.join(coreDir, 'core.mjs'), 'changed');
      assert.notEqual(await identity(), initial, 'editing core.mjs moves the Qwen identity');
    }
  }
});

test('each Grok identity binds everything it reaches without help from the other', async () => {
  // The per-runtime check above joins every list in the file, so one Grok
  // identity could hide an omission in the other.
  const source = await readFile(path.join(feature, 'host-grok-runtime.mjs'), 'utf8');
  const split = source.indexOf('const GROK_TRUSTED_HOST_SOURCE_FILES');
  assert.ok(split > 0);
  for (const [name, part] of [['confined', source.slice(0, split)], ['trusted-host', source.slice(split)]]) {
    const listed = declaredSourceFiles(part);
    assert.ok(listed.has('host-grok-runtime.mjs') && listed.has('host-grok-adapter.mjs'), name);
    const unbound = [...(await reachableModules(listed)).keys()].filter(entry => !listed.has(entry));
    assert.deepEqual(unbound, [], `the ${name} Grok identity does not bind: ${unbound.join(', ')}`);
  }
});

test('every declared digest input exists and is staged with the feature', async () => {
  // A runtime hashes its own staged directory, so an unstaged input would make
  // the installed runtime unavailable instead of protecting it.
  const { resources } = JSON.parse(await readFile(path.join(feature, 'feature.json'), 'utf8'));
  const prefix = '.codex-linux/features/acp-task-ui/';
  const staged = new Set(resources.map(resource => resource.target)
    .filter(target => target.startsWith(prefix)).map(target => target.slice(prefix.length)));
  for (const line of (await readFile(path.join(feature, 'acp-core-files.txt'), 'utf8')).split('\n')) {
    const name = line.trim();
    if (name && !name.startsWith('#')) staged.add(`acp/${name}`);
  }
  for (const [target, listed] of declaredByRuntime) for (const entry of listed) {
    assert.ok(statSync(sourcePath(entry), { throwIfNoEntry: false })?.isFile(), `${target} lists ${entry}`);
    assert.ok(staged.has(entry), `${target} hashes ${entry}, which is not staged`);
  }
});

test('the Claude and trusted-host Grok identities move with every file they list', async t => {
  const claude = await import('./host-claude-runtime.mjs');
  const { collectGrokTrustedHostIdentity } = await import('./host-grok-runtime.mjs');
  const grokSource = await readFile(path.join(feature, 'host-grok-runtime.mjs'), 'utf8');
  const cases = [
    ['claude', declaredByRuntime.get('host-claude-runtime.mjs'), claude.collectClaudeSourceIdentity],
    ['grok', declaredSourceFiles(grokSource.slice(grokSource.indexOf('const GROK_TRUSTED_HOST_SOURCE_FILES'))),
      async dirs => (await collectGrokTrustedHostIdentity(dirs)).runtimeRevision],
  ];
  assert.deepEqual([...claude.CLAUDE_SOURCE_FILES, ...claude.CLAUDE_CORE_FILES.map(name => `acp/${name}`)].sort(),
    [...cases[0][1]].sort());
  for (const [name, listed, identity] of cases) {
    const root = await mkdtemp(path.join(os.tmpdir(), `identity-${name}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dirs = { featureDir: root, coreDir: path.join(root, 'acp') };
    for (const entry of listed) {
      await mkdir(path.dirname(path.join(root, entry)), { recursive: true });
      await writeFile(path.join(root, entry), 'bound');
    }
    const initial = await identity(dirs);
    for (const entry of listed) {
      await writeFile(path.join(root, entry), 'changed');
      assert.notEqual(await identity(dirs), initial, `${name} identity ignores ${entry}`);
      await writeFile(path.join(root, entry), 'bound');
    }
    assert.equal(await identity(dirs), initial);
  }
});
