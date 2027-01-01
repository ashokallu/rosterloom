import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAcpChildTaskRouter } from "./host-runtime.mjs";
import { createCodexTrustedHostRuntimeDescriptor } from "./host-codex-runtime.mjs";
import { mintTrustedHostRuntimeDescriptor } from "./host-trusted-host-launch.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";

const turn = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("availability fixture condition did not settle");
}

function makeModelCatalog(modelId = "gpt-5.4-mini", label = "GPT-5.4 Mini") {
  const models = [{ id: modelId, label, effortOptions: [{ id: "high", label: "High" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(models)).digest("hex");
  return { models, catalogRevision };
}

async function availabilityFixture(t, { withAuthRefresh = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "acp-availability-perf-"));
  const projectDir = path.join(dir, "project");
  const configHome = path.join(dir, "config");
  const stateDir = path.join(dir, "state");
  await mkdir(projectDir, { recursive: true });
  await mkdir(configHome, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  const key = `__acpAvailabilityFixture_${process.pid}_${Math.random().toString(36).slice(2)}`;
  t.after(async () => {
    delete globalThis[key];
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const nodePath = await realpath(process.execPath);
  const nodeDigest = createHash("sha256").update(await readFile(nodePath)).digest("hex");
  const makeDescriptor = (tag, rev) => createCodexTrustedHostRuntimeDescriptor({
    proof: {
      prerequisitesVerified: true,
      sourceDigest: "1".repeat(64),
      systemIdentityDigest: createHash("sha256").update(tag).digest("hex"),
      runtimeRevision: rev,
      adapterVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
      cliVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
      nodeVersion: process.version,
      nodeSha256: nodeDigest,
    },
    files: {
      root: projectDir,
      node: nodePath,
      adapter: path.join(projectDir, "adapter.js"),
      codex: path.join(projectDir, `codex-${tag}`),
      adapterSha256: "2".repeat(64),
      cliSha256: createHash("sha256").update(`cli-${tag}`).digest("hex"),
    },
    home: dir,
    systemEnv: { PATH: "/usr/bin:/bin" },
  });

  const defaultRev = "a".repeat(64);
  const defaultCatalog = makeModelCatalog();
  const makeReadiness = (rev = defaultRev, extra = {}) => ({
    eligible: true,
    status: "ready",
    expectedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
    installedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
    expectedCliVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
    installedCliVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
    runtimeIdentityVerified: true,
    confinementVerified: true,
    runtimeRevision: rev,
    catalogRevision: defaultCatalog.catalogRevision,
    modelOptions: defaultCatalog.models,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    ...extra,
  });

  const state = {
    codexCandidate: {
      kind: "codex-acp",
      label: "Codex CLI",
      eligible: false,
      status: "not-ready",
      reason: "Codex CLI is present; checking runtime readiness.",
      expectedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
      installedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
      expectedCliVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
      cliInstalledVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
      components: {
        adapter: {
          expectedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
          installedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
        },
        cli: {
          expectedVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
          installedVersion: TESTED_ACP_VERSIONS["codex-acp"].cli,
        },
      },
    },
    codexDescriptor: makeDescriptor("exact-1", defaultRev),
    codexReadiness: makeReadiness(defaultRev),
    codexInventoryRuntimeRevision: defaultRev,
    codexDiscover: async () => ({ refreshed: true }),
    codexVerifyCalls: 0,
    codexDiscoveryCalls: 0,
    codexReadinessCalls: [],
    codexDescriptorCalls: [],
    codexEvents: [],
    grokVerifyCalls: 0,
    grokDiscoveryCalls: 0,
    grokReadinessCalls: [],
    grokDescriptorCalls: [],
    grokDescriptor: null,
    grokReadiness: null,
    grokAuthRenew: null,
    hostRoutes: null,
    host: null,
  };
  globalThis[key] = state;

  const access = `globalThis[${JSON.stringify(key)}]`;
  const put = (name, text) => writeFile(path.join(dir, name), text);
  for (const name of ["host-pi-api-key-providers.mjs", "host-vibe-catalog.mjs"]) {
    await put(name, await readFile(new URL(name, import.meta.url), "utf8"));
  }
  await put("child-task-store-v2.mjs",
    `export * from ${JSON.stringify(new URL("./child-task-store-v2.mjs", import.meta.url).href)};`);
  await put("host-credential-expiry.mjs",
    "export async function readRouteCredentialExpiry() { return null; }");
  await put("host-trusted-host-mcp.mjs",
    "export async function attachTrustedHostMcp(transport) { return transport; }");
  await put("host-child-task-service.mjs", `
    import { createAcpChildTaskHost as realCreate } from ${JSON.stringify(new URL("./host-child-task-service.mjs", import.meta.url).href)};
    export function createAcpChildTaskHost(options) {
      ${access}.hostRoutes = options.trustedHostRoutes;
      const host = realCreate(options);
      ${access}.host = host;
      return host;
    }
  `);

  await put("host-claude-candidate.mjs",
    `export async function describeClaudeCandidate() { return { kind: "claude-code", label: "Claude Code", eligible: false, status: "adapter-missing", reason: "fixture" }; }`);
  await put("host-claude-runtime.mjs",
    `export function createClaudeRuntime() { return { verifyRuntime: async () => ({ eligible: false, reason: "fixture" }), verifyReadOnlyAdmission: async () => ({ eligible: false, reason: "fixture" }), trustedHostRuntimeDescriptor: async () => ({ ok: false, reason: "fixture" }), shutdown: async () => ({ confirmedEmpty: true }), drainRetainedStarts: async () => ({ confirmedEmpty: true }) }; }`);

  for (const [file, kind, label, name] of [
    ["agy", "agy", "Antigravity CLI", "Agy"],
    ["grok", "grok-build", "Grok Build", "Grok"],
    ["opencode", "opencode", "OpenCode", "OpenCode"],
    ["pi", "pi", "Pi", "Pi"],
  ]) {
    await put(`host-${file}-candidate.mjs`,
      `export async function describe${name}Candidate() { return { kind: ${JSON.stringify(kind)}, label: ${JSON.stringify(label)}, eligible: false, status: "not-ready", reason: "fixture", components: { adapter: {}, cli: {}, server: {} } }; }`);
  }
  await put("host-codex-candidate.mjs",
    `export async function describeCodexCandidate() { return { ...${access}.codexCandidate }; }`);
  await put("host-codex-runtime.mjs", `
    export function createCodexRuntime() {
      return {
        verifyRuntime: async () => {
          ${access}.codexVerifyCalls += 1;
          ${access}.codexEvents.push("verify");
          return {
            eligible: true,
            prerequisitesVerified: true,
            confinementVerified: true,
            runtimeRevision: ${access}.codexInventoryRuntimeRevision,
          };
        },
        verifyReadOnlyAdmission: async () => {
          ${access}.codexVerifyCalls += 1;
          ${access}.codexEvents.push("verify");
          return {
            eligible: true,
            prerequisitesVerified: true,
            confinementVerified: true,
            runtimeRevision: ${access}.codexInventoryRuntimeRevision,
          };
        },
        createConfinedTransport: async () => { throw new Error("fixture"); },
        trustedHostRuntimeDescriptor: async ({ fresh = false } = {}) => {
          ${access}.codexDescriptorCalls.push(fresh);
          ${access}.codexEvents.push(fresh ? "trusted-host:fresh" : "trusted-host:cached");
          const descriptor = typeof ${access}.codexDescriptor === "function"
            ? await ${access}.codexDescriptor({ fresh }) : ${access}.codexDescriptor;
          return descriptor ? { ok: true, descriptor } : { ok: false, reason: "fixture" };
        },
        readAdmissionRecord: async () => ({}),
        shutdown: async () => ({ confirmedEmpty: true }),
        drainRetainedStarts: async () => ({ confirmedEmpty: true }),
      };
    }
  `);
  await put("host-codex-adapter.mjs", `
    export async function createCodexReadOnlyAdapter() {
      return {
        kind: "codex-acp",
        label: "Codex CLI",
        trustedHost: true,
        trustedHostTargetModes: ["read-only"],
        readOnlyRole: { roleId: "codex-readonly", admittedBy: "fixture" },
        get inventoryRuntimeRevision() {
          return ${access}.codexInventoryRuntimeRevision ?? undefined;
        },
        readinessCheck: async (context = {}) => {
          const fresh = context?.fresh === true;
          ${access}.codexReadinessCalls.push(fresh);
          ${access}.codexEvents.push(fresh ? "readiness:fresh" : "readiness:cached");
          return typeof ${access}.codexReadiness === "function"
            ? ${access}.codexReadiness(context) : ${access}.codexReadiness;
        },
        discoverModelOptions: async options => {
          ${access}.codexDiscoveryCalls += 1;
          ${access}.codexEvents.push("discover");
          return ${access}.codexDiscover(options);
        },
        resolveTarget: async ({ projectRoot }) => ({ target: projectRoot ?? "/workspace" }),
        createSession: async () => { throw new Error("unused"); },
        sendMessage: async () => { throw new Error("unused"); },
        cancel: async () => ({ cancelled: true }),
        shutdown: async () => ({ confirmedEmpty: true }),
      };
    }
  `);

  await put("host-agy-runtime.mjs", `
    export function createAgy111CandidateRuntime() {
      return {
        verifyRuntime: async () => ({ eligible: false, reason: "fixture" }),
        verifyReadOnlyAdmission: async () => ({ eligible: false, reason: "fixture" }),
        trustedHostRuntimeDescriptor: async () => ({ ok: false, reason: "fixture" }),
        readAdmissionRecord: async () => ({}),
        shutdown: async () => ({ confirmedEmpty: true }),
        drainRetainedStarts: async () => ({ confirmedEmpty: true }),
      };
    }
    export function agyAdmissionPrerequisites() { return { ready: false, reason: "fixture" }; }
  `);

  await put("host-grok-runtime.mjs", `
    export function createGrokRuntime() {
      return {
        verifyRuntime: async ({ fresh = false } = {}) => {
          ${access}.grokVerifyCalls += 1;
          return ${access}.grokReadiness
            ? { eligible: true, egressVerified: true, runtimeRevision: ${access}.grokReadiness.runtimeRevision }
            : { eligible: false, egressVerified: false, reason: "fixture" };
        },
        trustedHostRuntimeDescriptor: async ({ fresh = false } = {}) => {
          ${access}.grokDescriptorCalls.push(fresh);
          const descriptor = typeof ${access}.grokDescriptor === "function"
            ? ${access}.grokDescriptor({ fresh }) : ${access}.grokDescriptor;
          return descriptor ? { ok: true, descriptor } : { ok: false, reason: "fixture" };
        },
        createConfinedTransport: async () => { throw new Error("fixture"); },
        verifyTrustedHostRuntime: async () => ({ ok: true }),
        trustedHostUsageHome: () => ${JSON.stringify(dir)},
        prepareTrustedHostUsage: async () => ({}),
        resolveReadOnlyTarget: async ({ projectRoot }) => ({ target: projectRoot ?? "/workspace" }),
        shutdown: async () => ({ confirmedEmpty: true }),
        drainRetainedStarts: async () => ({ confirmedEmpty: true }),
      };
    }
  `);
  await put("host-grok-adapter.mjs", `
    export async function createGrokReadOnlyAdapter() {
      return {
        kind: "grok-build",
        label: "Grok Build",
        trustedHost: true,
        trustedHostTargetModes: ["isolated-worktree"],
        readOnlyRole: { roleId: "grok-readonly", admittedBy: "fixture" },
        readinessCheck: async (context = {}) => {
          ${access}.grokReadinessCalls.push(context?.fresh === true);
          return typeof ${access}.grokReadiness === "function"
            ? ${access}.grokReadiness(context) : ${access}.grokReadiness;
        },
        discoverModelOptions: async () => {
          ${access}.grokDiscoveryCalls += 1;
          return { refreshed: true };
        },
        resolveTarget: async ({ projectRoot }) => ({ target: projectRoot ?? "/workspace" }),
        createSession: async () => { throw new Error("unused"); },
        sendMessage: async () => { throw new Error("unused"); },
        cancel: async () => ({ cancelled: true }),
        shutdown: async () => ({ confirmedEmpty: true }),
      };
    }
  `);

  if (withAuthRefresh) {
    await put("host-auth-refresh.mjs", `
      export async function createHostAuthRefresh({ afterRefresh }) {
        return {
          start() {},
          pause() {},
          async close() { return { confirmedEmpty: true }; },
          snapshot(kind) {
            return kind === "grok-build" ? { status: "current", automatic: true } : null;
          },
          catalog() { return {}; },
          async refresh(kind, options = {}) {
            if (kind === "grok-build" && typeof ${access}.grokAuthRenew === "function") {
              const renewed = await ${access}.grokAuthRenew(options);
              if (renewed) {
                const route = await afterRefresh("grok-build");
                const routeReady = route?.ok !== false && route !== null;
                return { ok: true, json: { ...(routeReady ? route.json : {}), kind, refreshed: true, authRefreshed: true, routeReady } };
              }
            }
            return { ok: true, skipped: true };
          },
        };
      }
    `);
  }

  const resetCodexCounters = () => {
    state.codexVerifyCalls = 0;
    state.codexDiscoveryCalls = 0;
    state.codexReadinessCalls = [];
    state.codexDescriptorCalls = [];
    state.codexEvents = [];
  };

  const createRouter = (opts = {}) => createAcpChildTaskRouter({
    featureDir: dir,
    rootDir: stateDir,
    env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: configHome },
    ...opts,
  });

  return {
    dir,
    projectDir,
    configHome,
    nodePath,
    nodeDigest,
    state,
    defaultRev,
    defaultCatalog,
    makeDescriptor,
    makeReadiness,
    resetCodexCounters,
    createRouter,
  };
}

test("warm project Check eligibility/retry deduplicates readiness and projects live pause policy", async t => {
  const f = await availabilityFixture(t);
  const router = await f.createRouter({
    projectRoot: f.projectDir,
    startupPriorityKinds: ["codex-acp"],
    paceDesktopStartup: true,
  });
  t.after(async () => { await router.shutdown(); });

  await waitFor(() =>
    f.state.hostRoutes.get("codex-acp-trusted-host")?.runtimeDigest === f.state.codexDescriptor.runtimeDigest &&
    f.state.codexDiscoveryCalls >= 1 &&
    f.state.codexReadinessCalls.length >= 1);

  // Passive polls after enable/startup read the cached snapshot with 0 probes.
  f.resetCodexCounters();
  const passive = await router.route("eligibleAgents", { projectRoot: f.projectDir, preferCached: true });
  assert.equal(passive.ok, true, passive.error);
  assert.equal(passive.json.agents.find(a => a.kind === "codex-acp")?.eligible, true);
  assert.equal(f.state.codexDiscoveryCalls, 0);
  assert.equal(f.state.codexReadinessCalls.length, 0);

  // Warm retry: 1 discovery, 1 post-discovery fresh readiness, 1 trusted-host refresh.
  const retried = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(retried.ok, true, retried.error);
  const row = retried.json.agents.find(a => a.kind === "codex-acp");
  assert.equal(row?.eligible, true);
  assert.equal(row?.runtimeRevision, f.defaultRev);
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
  assert.deepEqual(f.state.codexDescriptorCalls, [true]);
  assert.deepEqual(f.state.codexEvents, ["discover", "readiness:fresh", "trusted-host:fresh"]);

  // Live pause policy written mid-retry (after refreshAgentModels, during
  // trusted-host refresh) must still be reflected on the projected row without
  // requiring a second readiness probe.
  f.resetCodexCounters();
  const policyPath = path.join(f.configHome, "codex-desktop", "acp-route-pause.json");
  await mkdir(path.dirname(policyPath), { recursive: true });
  const baseDescriptor = f.state.codexDescriptor;
  f.state.codexDescriptor = async () => {
    await writeFile(policyPath, JSON.stringify({
      schemaVersion: 1,
      allowedTuples: { "codex-acp": [] },
    }));
    return baseDescriptor;
  };
  const pausedRetry = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(pausedRetry.ok, true, pausedRetry.error);
  const pausedRow = pausedRetry.json.agents.find(a => a.kind === "codex-acp");
  assert.equal(pausedRow?.modelOptions.length, 0);
  assert.equal(pausedRow?.pausedModelOptions?.length, 1);
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
});

test("enable + Check availability (refreshReadiness) and cold Check eligibility stay single-pass", async t => {
  const f = await availabilityFixture(t);
  const router = await f.createRouter({
    projectRoot: f.projectDir,
    paceDesktopStartup: true,
  });
  t.after(async () => { await router.shutdown(); });

  // Initial enable with no priority selection launches nothing.
  const initial = await router.route("eligibleAgents", { projectRoot: f.projectDir, preferCached: true });
  assert.equal(initial.ok, true, initial.error);
  assert.equal(initial.json.agents.find(a => a.kind === "codex-acp")?.status, "project-check-required");
  assert.equal(f.state.codexVerifyCalls, 0);
  assert.equal(f.state.codexDiscoveryCalls, 0);
  assert.equal(f.state.codexReadinessCalls.length, 0);
  assert.equal(f.state.codexDescriptorCalls.length, 0);

  // Cold Check eligibility: 1 verify, 1 discovery, 1 fresh readiness, 1 trusted-host refresh.
  const cold = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(cold.ok, true, cold.error);
  assert.equal(cold.json.agents.find(a => a.kind === "codex-acp")?.eligible, true);
  assert.equal(f.state.hostRoutes.get("codex-acp-trusted-host")?.runtimeDigest, f.state.codexDescriptor.runtimeDigest);
  assert.equal(f.state.codexVerifyCalls, 1);
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
  assert.deepEqual(f.state.codexDescriptorCalls, [true]);
  assert.deepEqual(f.state.codexEvents, ["verify", "discover", "readiness:fresh", "trusted-host:fresh"]);

  // Explicit Check availability / Refresh council (refreshReadiness: true) schedules
  // one discovery + one fresh readiness for the started agent without synchronous duplication.
  f.resetCodexCounters();
  const refresh = await router.route("eligibleAgents", {
    projectRoot: f.projectDir,
    kind: "codex-acp",
    refreshReadiness: true,
  });
  assert.equal(refresh.ok, true, refresh.error);
  await waitFor(() => f.state.codexDiscoveryCalls === 1 && f.state.codexReadinessCalls.length === 1);
  await turn();
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
});

test("projectless Check eligibility through router eliminates pre-check and post-readiness duplicates", async t => {
  const f = await availabilityFixture(t);
  const router = await f.createRouter({ projectRoot: null, paceDesktopStartup: true });
  t.after(async () => { await router.shutdown(); });

  // 1. Outdated candidate: blocked at descriptor pre-check, zero adapter launches or probes.
  f.state.codexCandidate = {
    ...f.state.codexCandidate,
    installedVersion: "0.0.1",
    components: {
      ...f.state.codexCandidate.components,
      adapter: { ...f.state.codexCandidate.components.adapter, installedVersion: "0.0.1" },
    },
  };
  const blocked = await router.route("checkProjectlessAgentWithRefresh", { kind: "codex-acp", projectRoot: null });
  assert.equal(blocked.ok, true, blocked.error);
  assert.equal(blocked.json.evaluated?.blocked, true);
  assert.match(blocked.json.evaluated?.reason ?? "", /ACP-INSTALL\.md/);
  assert.equal(f.state.codexVerifyCalls, 0);
  assert.equal(f.state.codexDiscoveryCalls, 0);
  assert.equal(f.state.codexReadinessCalls.length, 0);
  assert.equal(f.state.host.hasAgentAdapter("codex-acp"), false);

  // 2. Exact version, cold adapter: starts once, then 1 discovery + 1 post-discovery fresh readiness
  // (down from 3 fresh readiness probes before).
  f.state.codexCandidate = {
    ...f.state.codexCandidate,
    installedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
    components: {
      ...f.state.codexCandidate.components,
      adapter: {
        ...f.state.codexCandidate.components.adapter,
        installedVersion: TESTED_ACP_VERSIONS["codex-acp"].adapter,
      },
    },
  };
  const coldCheck = await router.route("checkProjectlessAgentWithRefresh", { kind: "codex-acp", projectRoot: null });
  assert.equal(coldCheck.ok, true, coldCheck.error);
  assert.equal(coldCheck.json.evaluated?.eligible, true);
  assert.equal(coldCheck.json.agent?.eligible, true);
  assert.equal(coldCheck.json.inventory?.projectless, true);
  assert.equal(f.state.codexVerifyCalls, 1);
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
  assert.deepEqual(f.state.codexEvents, ["verify", "trusted-host:cached", "discover", "readiness:fresh"]);

  // 3. Registered warm adapter (checkProjectlessAgentWithRefresh): 1 discovery + 1 post-discovery
  // fresh readiness (down from 4 fresh readiness probes before).
  f.resetCodexCounters();
  const warmRefresh = await router.route("checkProjectlessAgentWithRefresh", { kind: "codex-acp", projectRoot: null });
  assert.equal(warmRefresh.ok, true, warmRefresh.error);
  assert.equal(warmRefresh.json.agent?.eligible, true);
  assert.equal(f.state.codexVerifyCalls, 0);
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
  assert.deepEqual(f.state.codexEvents, ["discover", "readiness:fresh"]);

  // 4. Registered warm adapter (checkProjectlessAgent without refresh): 1 fresh readiness
  // (down from 2 fresh readiness probes before).
  f.resetCodexCounters();
  const warmCheck = await router.route("checkProjectlessAgent", { kind: "codex-acp", projectRoot: null });
  assert.equal(warmCheck.ok, true, warmCheck.error);
  assert.equal(warmCheck.json.agent?.eligible, true);
  assert.equal(f.state.codexDiscoveryCalls, 0);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
});

test("runtime drift invalidation, provider errors, explicit refresh, and Send grant checks stay fail-closed", async t => {
  const f = await availabilityFixture(t);
  const router = await f.createRouter({
    projectRoot: f.projectDir,
    startupPriorityKinds: ["codex-acp"],
    paceDesktopStartup: true,
  });
  t.after(async () => { await router.shutdown(); });

  await waitFor(() =>
    f.state.hostRoutes.get("codex-acp-trusted-host")?.runtimeDigest === f.state.codexDescriptor.runtimeDigest &&
    f.state.codexDiscoveryCalls >= 1 &&
    f.state.codexReadinessCalls.length >= 1);

  // A. Adapter inventoryRuntimeRevision drift after refreshAgentModels forces fresh recheck
  // even if the trusted-host route signature has not yet changed.
  const rev2 = "b".repeat(64);
  const desc1 = f.state.codexDescriptor;
  f.resetCodexCounters();
  let step = 0;
  f.state.codexReadiness = () => {
    step += 1;
    return f.makeReadiness(step === 1 ? f.defaultRev : rev2);
  };
  f.state.codexDescriptor = () => {
    f.state.codexInventoryRuntimeRevision = rev2;
    return desc1;
  };
  const drifted = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(drifted.ok, true, drifted.error);
  assert.equal(drifted.json.agents.find(a => a.kind === "codex-acp")?.runtimeRevision, rev2);
  assert.deepEqual(f.state.codexReadinessCalls, [true, true]);

  // Restore steady state at rev2 / desc2.
  const desc2 = f.makeDescriptor("exact-2", rev2);
  f.state.codexDescriptor = desc2;
  f.state.codexReadiness = f.makeReadiness(rev2);
  f.state.codexInventoryRuntimeRevision = rev2;
  const settled = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(settled.ok, true, settled.error);
  assert.equal(f.state.hostRoutes.get("codex-acp-trusted-host")?.runtimeDigest, desc2.runtimeDigest);

  // B. Provider discovery error is surfaced truthfully without reusing stale eligible state.
  f.resetCodexCounters();
  f.state.codexDiscover = async () => { throw new Error("Upstream provider 503"); };
  f.state.codexReadiness = f.makeReadiness(rev2, {
    eligible: false,
    status: "not-ready",
    reason: "Upstream provider 503",
  });
  const errored = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(errored.ok, true, errored.error);
  const errRow = errored.json.agents.find(a => a.kind === "codex-acp");
  assert.equal(errRow?.eligible, false);
  assert.equal(errRow?.reason, "Upstream provider 503");
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);

  // C. Explicit refreshAgentModels always runs fresh discovery + readiness + trusted-host refresh.
  f.state.codexDiscover = async () => ({ refreshed: true });
  f.state.codexReadiness = f.makeReadiness(rev2);
  f.resetCodexCounters();
  const explicit = await router.route("refreshAgentModels", { projectRoot: f.projectDir, kind: "codex-acp" });
  assert.equal(explicit.ok, true, explicit.error);
  assert.equal(f.state.codexDiscoveryCalls, 1);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);
  assert.deepEqual(f.state.codexDescriptorCalls, [true]);

  // D. Send / prepareGrant still performs a fresh trusted-host check and fresh
  // readiness verification on revision drift even immediately after a warm retry.
  f.resetCodexCounters();
  const warmRetry = await router.route("eligibleAgents", { projectRoot: f.projectDir, kind: "codex-acp", retry: true });
  assert.equal(warmRetry.ok, true, warmRetry.error);
  assert.deepEqual(f.state.codexReadinessCalls, [true]);

  f.resetCodexCounters();
  const staleRev = "c".repeat(64);
  const prepared = await router.route("prepareGrant", {
    conversationId: "thread-send-freshness",
    projectRoot: f.projectDir,
    agentKinds: ["codex-acp"],
    trustedHost: { accessMode: "trusted-full-host", routeId: "codex-acp-trusted-host" },
    agentConfigs: [{
      kind: "codex-acp",
      modelId: "gpt-5.4-mini",
      effortId: "high",
      catalogRevision: f.defaultCatalog.catalogRevision,
      runtimeRevision: staleRev,
    }],
  });
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(f.state.codexReadinessCalls.includes(true), true,
    "prepareGrant must still run a fresh readiness check when adopting a drifted selection");
  assert.equal(f.state.codexDescriptorCalls.includes(true), true,
    "prepareGrant must still run a fresh trusted-host check for a trusted-full-host selection");
});

test("project Check eligibility reuses authRefresh renewal instead of repeating discovery and readiness", async t => {
  const f = await availabilityFixture(t, { withAuthRefresh: true });
  const grokRev = "e".repeat(64);
  const grokCatalog = makeModelCatalog("grok-code", "Grok Code");
  f.state.grokDescriptor = mintTrustedHostRuntimeDescriptor({
    agentKind: "grok-build",
    command: f.nodePath,
    args: ["--grok"],
    cwd: await realpath(f.projectDir),
    env: { PATH: "/usr/bin:/bin" },
    executableSha256: f.nodeDigest,
    dependencyClosureDigest: grokRev,
  }).descriptor;
  f.state.grokReadiness = {
    eligible: true,
    status: "ready",
    expectedVersion: "1.0.0",
    installedVersion: "1.0.0",
    runtimeIdentityVerified: true,
    confinementVerified: true,
    runtimeRevision: grokRev,
    catalogRevision: grokCatalog.catalogRevision,
    modelOptions: grokCatalog.models,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
  };
  f.state.grokAuthRenew = async () => true;

  const router = await f.createRouter({
    projectRoot: f.projectDir,
    paceDesktopStartup: true,
    enableAuthRefresh: true,
  });
  t.after(async () => { await router.shutdown(); });

  const checked = await router.route("eligibleAgents", {
    projectRoot: f.projectDir,
    kind: "grok-build",
    retry: true,
  });
  assert.equal(checked.ok, true, checked.error);
  assert.equal(checked.json.agents.find(a => a.kind === "grok-build")?.eligible, true);
  assert.equal(f.state.hostRoutes.get("grok-build-trusted-host")?.runtimeDigest, f.state.grokDescriptor.runtimeDigest);
  // Before the fix, authRefresh ran recheckGrokLogin (discovery + readiness + trusted-host),
  // and retryAgent immediately repeated discovery + trusted-host + 2nd/3rd readiness.
  assert.equal(f.state.grokDiscoveryCalls, 1);
  assert.deepEqual(f.state.grokReadinessCalls, [true]);
  assert.deepEqual(f.state.grokDescriptorCalls, [true]);
});
