import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { catalogAgent, discoverCouncilCatalog, CATALOG_AGENT_KINDS, readSettledInventory } from "./council-catalog-worker.mjs";
import { publishCatalog, readPreviousCatalog, renderCatalogChanges, runCatalogWorker, catalogDestination, DEFAULT_CATALOG_TIMEOUT_MS, LOCAL_IGNORE } from "./council-catalog.mjs";
import { AGENT_KINDS, initCouncilDirectory, stripJsonComments } from "./council-config.mjs";

const readCatalog = (file) => JSON.parse(stripJsonComments(fs.readFileSync(file, "utf8")));
const basic = () => ({ version: 1, generatedAt: "2026-09-22T00:00:00.000Z", agents: [] });
const model = (slug, efforts = ["high"]) => ({ slug, reasoningEfforts: efforts.map(id => ({ id })) });
const agent = (name, discovery, models) => ({ agent: name, discovery, models });
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function project(t) { const root = directory(t); initCouncilDirectory(root); return root; }
function setAgentStates(root, agents) {
  fs.writeFileSync(path.join(root, '.codex-council', 'agents.json'), JSON.stringify({ schemaVersion: 1, agents }));
}
function fakeFeature(t, body) {
  const featureDir = directory(t);
  const coreDir = path.join(featureDir, "acp"); fs.mkdirSync(coreDir);
  fs.writeFileSync(path.join(coreDir, "core.mjs"), "export {};\n");
  fs.writeFileSync(path.join(featureDir, "host-runtime.mjs"), body);
  return { featureDir, coreDir };
}
const fixtureRuntime = `import {readFileSync,appendFileSync} from 'node:fs';
import path from 'node:path';
export async function createAcpChildTaskRouter({rootDir,projectRoot}) {
  if (!rootDir.includes('codex-council-catalog-') || !projectRoot) throw Error('must isolate state and bind project');
  if (process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT !== rootDir) throw Error('worker must isolate child-session state');
  const kinds = ${JSON.stringify(CATALOG_AGENT_KINDS)};
  const refreshed = new Set();
  return {
    async route(action, args) {
      const config = JSON.parse(readFileSync(path.join(projectRoot,'.codex-council/agents.json'),'utf8'));
      const agentStates = Object.fromEntries(kinds.map(kind => [kind, config.agents[kind] ?? 'disabled']));
      if (action === 'refreshAgentModels' || action === 'refreshAgentAuth') {
        if (agentStates[args.kind] !== 'enabled') throw Error('must not refresh a disabled or paused agent');
        appendFileSync(path.join(projectRoot,'.catalog-fixture-trace'), args.kind+'\\n');
        refreshed.add(args.kind); return {ok:true};
      }
      if (action !== 'eligibleAgents') throw Error('forbidden route');
      const agents = kinds.filter(kind => agentStates[kind] !== 'disabled').map(kind => ({kind,
        eligible:agentStates[kind] === 'enabled',status:agentStates[kind] === 'paused' ? 'paused' : 'ready',
        catalogRevision:'catalog-new',runtimeRevision:'admission-live',capabilities:{readOnly:true},
        modelOptions:refreshed.has(kind) ? [{id:'fixture-dynamic-model',label:'Fixture',
          effortOptions:[{id:'high',label:'High'}]}] : []}));
      return {ok:true,json:{agentStates,agents}};
    },
    async shutdown(){ return {confirmedEmpty:true}; }
  };
}`;

test("catalog keeps advertised tuples separate from informational models and unknown efforts", () => {
  assert.deepEqual(CATALOG_AGENT_KINDS, AGENT_KINDS);
  const row = catalogAgent({ kind: "opencode", eligible: true, status: "ready",
    catalogRevision: "r1", runtimeRevision: "a1",
    availableModelCatalog: [{ id: "provider/informational", label: "Informational" }, { id: "provider/known", label: "Known" }],
    modelOptions: [{ id: "provider/known", label: "Known", verificationStatus: "experimental",
      effortOptions: [{ id: "high", label: "High" }, { id: "", label: "None" }] },
    { id: "provider/unknown-effort", label: "Unknown" }],
  }, "refreshed");
  const byId = Object.fromEntries(row.models.map((model) => [model.slug, model]));
  assert.equal(byId["provider/informational"].selectable, false);
  assert.equal(byId["provider/informational"].reasoningEfforts, null);
  assert.equal(byId["provider/known"].selectable, true);
  assert.equal(byId["provider/known"].verificationStatus, "experimental");
  assert.deepEqual(byId["provider/known"].reasoningEfforts.map((effort) => effort.id), ["high", ""]);
  assert.equal(byId["provider/unknown-effort"].reasoningEfforts, null);
  assert.equal(byId["provider/unknown-effort"].selectable, false);
  assert.equal(row.catalogRevision, "r1");
  assert.equal(catalogAgent({ kind: "pi", eligible: false, modelOptions: [{ id: "m", effortOptions: [{ id: "high" }] }] }, "refreshed").models[0].selectable, false);
  const cached = catalogAgent({ kind: "pi", eligible: true, modelOptions: [{ id: "m", effortOptions: [{ id: "high" }] }] }, "failed");
  assert.equal(cached.models[0].selectable, false);
  assert.equal(cached.freshness, "cached-or-unverified");
});

test("discovery refreshes enabled agents independently of grants and emits only allowed fields", async () => {
  const calls = [], agentStates = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, "enabled"]));
  const router = { async route(action, args) {
    calls.push([action, args]);
    if (action === "refreshAgentModels") return { ok: args.kind !== "deepseek" };
    return { ok: true, json: { agentStates, agents: [{ kind: "claude-code", eligible: true, secret: "must-not-copy",
      status: "ready", modelOptions: [{ id: "model-a", effortOptions: [{ id: "high" }], credential: "hidden" }] }] } };
  } };
  const result = await discoverCouncilCatalog(router, { projectRoot: "/work/project", now: () => "2026-09-22T00:00:00.000Z" });
  assert.deepEqual(calls.filter(([action]) => action === "refreshAgentModels").map(([, args]) => args.kind),
    CATALOG_AGENT_KINDS.filter((kind) => kind !== "grok-build"));
  assert.deepEqual(calls.filter(([action]) => action === "refreshAgentAuth").map(([, args]) => args.kind), ["grok-build"]);
  assert.deepEqual(new Set(calls.map(([action]) => action)), new Set(["eligibleAgents", "refreshAgentModels", "refreshAgentAuth"]));
  assert.equal(result.agents.length, CATALOG_AGENT_KINDS.length);
  assert.equal(new Date(result.generatedAt).toISOString(), "2026-09-22T00:00:00.000Z");
  assert.match(result.generatedAt, /[+-]\d{2}:\d{2}$/);
  assert.equal(result.agents.find((row) => row.agent === "deepseek").discovery, "unavailable");
  assert.equal(result.agents.some((row) => row.agent === "cursor"), false);
  assert.equal(result.agents.some((row) => row.agent === "mimo"), true);
  assert.equal(JSON.stringify(result).includes("must-not-copy"), false);
  assert.equal(JSON.stringify(result).includes("hidden"), false);
});

test("catalog retries a ready Pi row when the host is still starting", async () => {
  const agentStates = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind =>
    [kind, kind === "pi" ? "enabled" : "disabled"]));
  let refreshes = 0;
  const router = { async route(action) {
    if (action === "refreshAgentModels") {
      return ++refreshes === 1
        ? { ok: false, error: "This agent is still starting; try again when its readiness check finishes" }
        : { ok: true };
    }
    return { ok: true, json: { agentStates, agents: [{ kind: "pi", eligible: true, status: "ready",
      modelOptions: [{ id: "provider/pro", effortOptions: [{ id: "high" }] }] }] } };
  } };
  const result = await discoverCouncilCatalog(router, { projectRoot: "/work/project", wait: async () => {} });
  assert.equal(refreshes, 2);
  assert.equal(result.agents[0].discovery, "refreshed");
  assert.equal(result.agents[0].models[0].selectable, true);
});

test("project catalog refreshes only enabled agents and retains paused rows", async () => {
  const agentStates = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, "disabled"]));
  agentStates["claude-code"] = "enabled"; agentStates.pi = "paused";
  const calls = [];
  const router = { route: async (action, args) => {
    calls.push({ action, ...args });
    if (action === "eligibleAgents") return { ok: true, json: { agentStates, agents: [
      { kind: "claude-code", eligible: true, modelOptions: [] },
      { kind: "pi", eligible: false, status: "paused", modelOptions: [] },
    ] } };
    return { ok: true };
  } };
  const progress = [];
  const result = await discoverCouncilCatalog(router, { projectRoot: "/work/project", onProgress: event => progress.push(event) });
  assert.deepEqual(result.agents.map(row => row.agent), ["claude-code", "pi"]);
  assert.deepEqual(calls.filter(call => call.action !== "eligibleAgents").map(call => call.kind), ["claude-code"]);
  assert.ok(calls.every(call => call.projectRoot === "/work/project"));
  assert.equal(result.agents.find(row => row.agent === "pi").discovery, "paused");
  assert.deepEqual(progress.find(event => event.phase === 'plan').enabled, ['claude-code']);
  assert.deepEqual(progress.find(event => event.phase === 'plan').paused, ['pi']);
  assert.deepEqual(progress.filter(event => event.phase === 'checking').map(event => event.kind), ['claude-code']);
});

test("ready agent catalogs refresh concurrently with a bounded batch", async () => {
  const states = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, "disabled"]));
  for (const kind of ["claude-code", "codex-acp", "pi", "muse"]) states[kind] = "enabled";
  let active = 0, maximum = 0;
  const router = { async route(action) {
    if (action === "eligibleAgents") return { ok: true, json: { agentStates: states, agents: [] } };
    active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { ok: true };
  } };
  await discoverCouncilCatalog(router, { projectRoot: "/work/project" });
  assert.equal(maximum, 3);
  assert.equal(active, 0);
});

test('catalog checks agents that are ready while waiting for another enabled agent to start', async () => {
  const states = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, 'disabled']));
  states['claude-code'] = 'enabled'; states.pi = 'enabled';
  let released = false, waits = 0;
  const checks = [], progress = [];
  const router = { route: async (action, { kind } = {}) => {
    if (action !== 'eligibleAgents') { checks.push(kind); return { ok: true }; }
    return { ok: true, json: { agentStates: states, startupPending: !released, agents: [
      { kind: 'claude-code', status: released ? 'ready' : 'startup-pending' }, { kind: 'pi', status: 'ready' },
    ] } };
  } };
  await discoverCouncilCatalog(router, { projectRoot: '/work/project', onProgress: event => progress.push(event),
    wait: async () => { waits++; released = true; } });
  assert.deepEqual(checks, ['pi', 'claude-code']);
  assert.equal(waits, 1);
  assert.deepEqual(progress.find(event => event.phase === 'waiting').kinds, ['claude-code']);
});

test('catalog stops if the project disables an agent while it is starting', async () => {
  const initial = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, kind === 'claude-code' ? 'enabled' : 'disabled']));
  let calls = 0, refreshes = 0;
  const router = { route: async action => {
    if (action !== 'eligibleAgents') { refreshes++; return { ok: true }; }
    const states = calls++ === 0 ? initial : { ...initial, 'claude-code': 'disabled' };
    return { ok: true, json: { agentStates: states, startupPending: true,
      agents: [{ kind: 'claude-code', status: 'startup-pending' }] } };
  } };
  await assert.rejects(discoverCouncilCatalog(router, { projectRoot: '/work/project', wait: async () => {} }),
    /project agent configuration changed/);
  assert.equal(refreshes, 0);
});

test("failed or ambiguous inventory is never promoted to selectable", async () => {
  await assert.rejects(discoverCouncilCatalog({ route: async () => ({ ok: false }) }, { projectRoot: "/work/project" }), /inventory unavailable/);
  const agentStates = Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, "enabled"]));
  const result = await discoverCouncilCatalog({ route: async (action) => action === "refreshAgentModels" ? { ok: true } :
    { ok: true, json: { agentStates, agents: [{ kind: "pi", eligible: true }, { kind: "pi", eligible: true }] } } },
    { projectRoot: "/work/project" });
  assert.equal(result.agents.find((row) => row.agent === "pi").status, "ambiguous-inventory");
});

test("inventory waits only for unfinished OpenCode proof and never promotes a failure or an unsettled timeout", async () => {
  const pending = { kind: "opencode", eligible: false, reason: "OpenCode route readiness check is pending" };
  const current = { kind: "opencode", eligible: true, status: "ready" };
  for (const rows of [[pending, current], [pending, pending, pending], [{ ...pending, reason: "credential expired" }]]) {
    let calls = 0, waits = 0;
    const result = await readSettledInventory({ route: async action => {
      assert.equal(action, "eligibleAgents");
      return { ok: true, json: { agents: [rows[Math.min(calls++, rows.length - 1)]] } };
    } }, { wait: async ms => { assert.equal(ms, 1000); waits++; } });
    assert.equal(calls, rows.length);
    assert.equal(waits, rows.length - 1);
    assert.deepEqual(result.json.agents, [rows.at(-1)]);
  }
});

test("retired Cursor stays out of the host and council discovery registries", () => {
  const source = fs.readFileSync(new URL("../../linux-features/acp-task-ui/host-runtime.mjs", import.meta.url), "utf8");
  const candidates = source.match(/const DISABLED_CANDIDATES = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(candidates);
  assert.doesNotMatch(candidates[1], /kind: "cursor"/);
  assert.equal(CATALOG_AGENT_KINDS.includes("cursor"), false);
  const renderer = fs.readFileSync(new URL("../../linux-features/acp-task-ui/patch.js", import.meta.url), "utf8");
  assert.doesNotMatch(renderer, /function councilAgentVisible\(kind\)/);
  assert.match(candidates[1], /kind: "deepseek"/);
  assert.match(candidates[1], /kind: "mimo"/);
});

test("atomic catalog refresh preserves config, local choices, ignore patterns and previous catalog on invalid data", (t) => {
  const root = project(t); const council = path.join(root, ".codex-council");
  const config = fs.readFileSync(path.join(council, "config.jsonc"), "utf8");
  fs.writeFileSync(path.join(council, "local.jsonc"), "owner-choice");
  fs.writeFileSync(path.join(council, ".gitignore"), "owner-pattern\n!model-catalog.jsonc\n");
  const file = publishCatalog(root, basic());
  const previous = fs.readFileSync(file, "utf8");
  assert.equal(path.basename(file), "model-catalog.jsonc");
  assert.match(previous, /^\/\/ Generated Codex Council/);
  assert.match(previous, /from its enabled agents/);
  assert.match(previous, /Disabled or omitted agents are skipped/);
  assert.doesNotMatch(previous, /all agent kinds/);
  assert.ok(previous.includes('/opt/codex-desktop/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp council-catalog --project-root "$PWD"'));
  assert.doesNotMatch(previous, /scripts\/acp\/codex-desktop-acp\.mjs/);
  assert.deepEqual(readCatalog(file), basic());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(council, "model-catalog.json"), "legacy snapshot");
  assert.throws(() => publishCatalog(root, {}), /invalid catalog/);
  assert.equal(fs.readFileSync(file, "utf8"), previous);
  publishCatalog(root, { ...basic(), generatedAt: "new-time" });
  assert.equal(readCatalog(file).generatedAt, "new-time");
  assert.equal(fs.readFileSync(path.join(council, "config.jsonc"), "utf8"), config);
  assert.equal(fs.readFileSync(path.join(council, "local.jsonc"), "utf8"), "owner-choice");
  assert.equal(fs.readFileSync(path.join(council, "model-catalog.json"), "utf8"), "legacy snapshot");
  const ignored = fs.readFileSync(path.join(council, ".gitignore"), "utf8");
  assert.match(ignored, /^owner-pattern\n!model-catalog.jsonc\n/);
  assert.match(ignored, /\/local.jsonc\n\/model-catalog.json\n\/model-catalog.jsonc\n$/);
  assert.equal(fs.readdirSync(council).some((name) => name.endsWith(".tmp")), false);
});

test("catalog changes show model and effort differences only for comparable agents", () => {
  const before = { ...basic(), agents: [
    agent("pi", "refreshed", [model("provider/old"), model("provider/shared", ["low"])]),
    agent("opencode", "refreshed", [model("old/model")]),
    agent("muse", "refreshed", [model("muse/model")]),
  ] };
  const after = { ...basic(), agents: [
    agent("pi", "refreshed", [model("provider/new"), model("provider/shared", ["", "high"])]),
    agent("opencode", "unavailable", []),
    agent("muse", "paused", []),
    agent("mimo", "refreshed", [model("xiaomi/pro")]),
  ] };
  const text = renderCatalogChanges({ status: "available", catalog: before }, after);
  assert.match(text, /\+ pi  provider\/new/);
  assert.match(text, /- pi  provider\/old/);
  assert.match(text, /~ pi  provider\/shared  efforts \+"" \+high -low/);
  assert.doesNotMatch(text, /- opencode|\- muse/);
  assert.match(text, /mimo \(refreshed with 1 model; previous catalog absent\)/);
  assert.match(text, /muse \(current catalog paused\)/);
  assert.match(text, /opencode \(current catalog refresh unavailable\)/);
  assert.doesNotMatch(text, /\u001b\[/);
  assert.match(renderCatalogChanges({ status: "available", catalog: before }, after, { color: true }), /\u001b\[32m\+ pi/);
});

test("catalog changes distinguish missing or invalid snapshots and reject terminal controls", t => {
  const root = project(t), file = path.join(root, ".codex-council", "model-catalog.jsonc");
  assert.equal(readPreviousCatalog(root).status, "missing");
  assert.match(renderCatalogChanges(readPreviousCatalog(root), basic()), /No previous catalog/);
  fs.writeFileSync(file, "not json");
  assert.equal(readPreviousCatalog(root).status, "invalid");
  assert.match(renderCatalogChanges(readPreviousCatalog(root), basic()), /invalid/);
  const invalid = { ...basic(), agents: [agent("pi", "refreshed", [model("bad\u001b[31m")])] };
  assert.match(renderCatalogChanges({ status: "available", catalog: invalid }, basic()), /invalid/);
  publishCatalog(root, basic());
  assert.equal(readPreviousCatalog(root).status, "available");
});

test("catalog ignore rules are idempotent with missing or extra trailing newlines", t => {
  const root = project(t), ignore = path.join(root, '.codex-council', '.gitignore');
  for (const suffix of ['', '\n', '\n\n# kept comment\n']) {
    const existing = 'owner-pattern\n/local.jsonc\n/model-catalog.json\n/model-catalog.jsonc' + suffix;
    fs.writeFileSync(ignore, existing);
    publishCatalog(root, basic());
    assert.equal(fs.readFileSync(ignore, 'utf8'), existing);
  }
  const override = 'owner-pattern\n/local.jsonc\n/model-catalog.json\n/model-catalog.jsonc\n!model-catalog.jsonc\n';
  fs.writeFileSync(ignore, override);
  publishCatalog(root, basic());
  assert.ok(fs.readFileSync(ignore, 'utf8').endsWith(LOCAL_IGNORE), 'later negation must be overridden');
});

test("catalog destination refuses symlink files, directories and missing initialization before discovery", (t) => {
  assert.throws(() => catalogDestination(directory(t)));
  for (const name of ["model-catalog.jsonc", ".gitignore"]) {
    const root = project(t); const file = path.join(root, ".codex-council", name);
    fs.rmSync(file, { force: true }); fs.symlinkSync("/etc/hosts", file);
    assert.throws(() => publishCatalog(root, basic()), /symbolic link/);
  }
  const root = directory(t); const outside = project(t);
  fs.symlinkSync(path.join(outside, ".codex-council"), path.join(root, ".codex-council"));
  assert.throws(() => publishCatalog(root, basic()), /symbolic link/);
});

test("worker uses isolated router state and refreshes dynamic models without inference", async (t) => {
  assert.equal(DEFAULT_CATALOG_TIMEOUT_MS, 600000);
  const layout = fakeFeature(t, fixtureRuntime);
  const root = project(t); setAgentStates(root, { 'claude-code': 'enabled' });
  const catalog = await runCatalogWorker({ ...layout, projectRoot: root, timeoutMs: 5000 });
  assert.equal(catalog.agents.find((row) => row.agent === "claude-code").models[0].slug, "fixture-dynamic-model");
});

test("worker deadline and unconfirmed shutdown fail without publishing", async (t) => {
  const hanging = fakeFeature(t, "export async function createAcpChildTaskRouter(){ await new Promise(()=>{}); }");
  // Keep the fixture event loop alive to exercise the deadline rather than natural exit.
  fs.appendFileSync(path.join(hanging.featureDir, "host-runtime.mjs"), "\nsetInterval(()=>{},1000);\n");
  const retained = async (layout, timeoutMs, expected) => {
    await assert.rejects(runCatalogWorker({ ...layout, projectRoot: project(t), timeoutMs }), (error) => {
      assert.match(error.message, expected);
      assert.match(error.message, /cleanup unconfirmed/);
      assert.ok(fs.statSync(error.retainedStateDirectory).isDirectory());
      const cache = path.isAbsolute(process.env.XDG_CACHE_HOME ?? "") ? process.env.XDG_CACHE_HOME : path.join(os.homedir(), ".cache");
      assert.equal(path.dirname(error.retainedStateDirectory), path.join(cache, "codex-desktop-dev", "council-catalog"));
      t.after(() => fs.rmSync(error.retainedStateDirectory, { recursive: true, force: true }));
      return true;
    });
  };
  await retained(hanging, 80, /deadline exceeded/);
  const dirty = fakeFeature(t, fixtureRuntime.replace("confirmedEmpty:true", "confirmedEmpty:false"));
  await retained(dirty, 5000, /cleanup was not confirmed/);
});

test("shipped dispatcher accepts council-catalog in default project and validates options", (t) => {
  const root = project(t); const layout = fakeFeature(t, fixtureRuntime);
  setAgentStates(root, { 'claude-code': 'enabled', 'grok-build': 'enabled', pi: 'paused', mcode: 'disabled' });
  const cli = fileURLToPath(new URL("./codex-desktop-acp.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, "council-catalog", "--feature-dir", layout.featureDir,
    "--core-dir", layout.coreDir, ...args], { cwd: root, encoding: "utf8" });
  const result = run(); assert.equal(result.status, 0, result.stderr);
  const catalog = readCatalog(path.join(root, ".codex-council", "model-catalog.jsonc"));
  assert.deepEqual(catalog.agents.map(row => row.agent), ["claude-code", "grok-build", "pi"]);
  assert.match(result.stdout, /reference only/);
  assert.match(result.stdout, /Enabled \(will check\): claude-code, grok-build/);
  assert.match(result.stdout, /Paused \(not checked\): pi/);
  assert.match(result.stdout, /Disabled or omitted \(not checked\): .*mcode/);
  assert.match(result.stdout, /Checking claude-code: enabled in agents\.json; discovering models/);
  assert.match(result.stdout, /Checking grok-build: enabled in agents\.json; checking the existing login/);
  assert.match(result.stdout, /No previous catalog/);
  assert.deepEqual(fs.readFileSync(path.join(root, '.catalog-fixture-trace'), 'utf8').trim().split('\n'),
    ['claude-code', 'grok-build']);
  assert.equal(run("--timeout-ms", "0").status, 1);
  assert.equal(run("--surprise").status, 1);
  assert.match(run("--help").stdout, /council-catalog/);
});

test("catalog CLI reports changes against the previous generated snapshot", t => {
  const root = project(t), layout = fakeFeature(t, fixtureRuntime);
  setAgentStates(root, { 'claude-code': 'enabled', pi: 'paused' });
  publishCatalog(root, { ...basic(), agents: [
    agent('claude-code', 'refreshed', [model('fixture-retired-model')]),
    agent('pi', 'refreshed', [model('provider/old')]),
  ] });
  const cli = fileURLToPath(new URL('./codex-desktop-acp.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'council-catalog', '--feature-dir', layout.featureDir,
    '--project-root', root], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\+ claude-code  fixture-dynamic-model/);
  assert.match(result.stdout, /- claude-code  fixture-retired-model/);
  assert.match(result.stdout, /pi \(current catalog paused\)/);
  assert.doesNotMatch(result.stdout, /- pi/);
  assert.doesNotMatch(result.stdout, /\u001b\[/);
});

test('catalog explains when no project agents are enabled and does not refresh any agent', t => {
  const root = project(t), layout = fakeFeature(t, fixtureRuntime);
  setAgentStates(root, { pi: 'paused' });
  const cli = fileURLToPath(new URL('./codex-desktop-acp.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'council-catalog', '--feature-dir', layout.featureDir,
    '--project-root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Enabled \(will check\): none/);
  assert.match(result.stdout, /Paused \(not checked\): pi/);
  assert.match(result.stdout, /No agents are enabled/);
  assert.doesNotMatch(result.stdout, /Checking pi:/);
  assert.doesNotMatch(result.stdout, /Discovery unavailable or empty: pi/);
  assert.equal(fs.existsSync(path.join(root, '.catalog-fixture-trace')), false);
});


test('catalog never loads the host runtime when no agent is enabled', t => {
  const root = project(t), layout = fakeFeature(t, "throw new Error('host runtime must stay unloaded');\n");
  const cli = fileURLToPath(new URL('./codex-desktop-acp.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, 'council-catalog', '--feature-dir', layout.featureDir,
    '--project-root', root], { cwd: root, encoding: 'utf8' });
  for (const states of [Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, 'disabled'])), {}, { pi: 'paused' }]) {
    setAgentStates(root, states);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Enabled \(will check\): none/);
    const generated = readCatalog(path.join(root, '.codex-council', 'model-catalog.jsonc'));
    assert.deepEqual(generated.agents.map(row => [row.agent, row.discovery, row.eligible, row.models.length]),
      states.pi === 'paused' ? [['pi', 'paused', false, 0]] : []);
  }
  // Negative control: an enabled agent or unrecognized settings still reach the host.
  for (const states of [{ pi: 'enabled' }, { unknown: 'disabled' }]) {
    setAgentStates(root, states);
    assert.equal(run().status, 1);
  }
});

test('catalog requires its agent-selection file before starting discovery', t => {
  const layout = fakeFeature(t, fixtureRuntime);
  fs.copyFileSync(fileURLToPath(new URL('../../linux-features/acp-task-ui/host-agent-config.mjs', import.meta.url)),
    path.join(layout.featureDir, 'host-agent-config.mjs'));
  const cli = fileURLToPath(new URL('./codex-desktop-acp.mjs', import.meta.url));
  const run = root => spawnSync(process.execPath, [cli, 'council-catalog', '--feature-dir', layout.featureDir,
    '--project-root', root], { cwd: root, encoding: 'utf8' });
  const organized = project(t), flat = directory(t);
  fs.rmSync(path.join(organized, '.codex-council', 'config', 'agents.json'));
  fs.mkdirSync(path.join(flat, '.codex-council'));
  for (const [root, expected] of [[organized, /needs \.codex-council\/config\/agents\.json.*council-agents/],
    [flat, /needs \.codex-council\/agents\.json.*council-agents/]]) {
    const result = run(root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(fs.existsSync(path.join(root, '.catalog-fixture-trace')), false);
  }
  const uninitialized = run(directory(t));
  assert.equal(uninitialized.status, 1);
  assert.match(uninitialized.stderr, /initialize \.codex-council.*council-config\.mjs' --init/);
});

test("catalog command works from an installed acp closure without a repository checkout", (t) => {
  const root = project(t); const layout = fakeFeature(t, fixtureRuntime);
  setAgentStates(root, { 'claude-code': 'enabled' });
  for (const name of ["codex-desktop-acp.mjs", "council-catalog.mjs", "council-catalog-worker.mjs", "tool-layout.mjs"]) {
    fs.copyFileSync(fileURLToPath(new URL(name, import.meta.url)), path.join(layout.coreDir, name));
  }
  const result = spawnSync(process.execPath, [path.join(layout.coreDir, "codex-desktop-acp.mjs"),
    "council-catalog", "--project-root", root], { cwd: layout.featureDir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const generated = readCatalog(path.join(root, ".codex-council", "model-catalog.jsonc"));
  assert.equal(generated.agents.find((row) => row.agent === "claude-code").models[0].slug, "fixture-dynamic-model");
});

test("catalog closure is shipped and generated local choices are ignored by Git", (t) => {
  const closure = fs.readFileSync(fileURLToPath(new URL("../../linux-features/acp-task-ui/acp-core-files.txt", import.meta.url)), "utf8");
  for (const name of ["council-catalog.mjs", "council-catalog-worker.mjs"]) assert.ok(closure.split("\n").includes(name));
  const root = project(t); publishCatalog(root, basic());
  assert.equal(spawnSync("git", ["init", "--quiet", root]).status, 0);
  const result = spawnSync("git", ["check-ignore", ".codex-council/model-catalog.json", ".codex-council/model-catalog.jsonc", ".codex-council/local.jsonc"],
    { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 3);
});
