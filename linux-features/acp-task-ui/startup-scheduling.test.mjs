import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm, readFile, mkdir, copyFile, chmod, symlink, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter, once } from "node:events";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTrustedHostRoutes, createTrustedHostSelection, trustedWorkspaceIdentity } from "./host-trusted-host-access.mjs";
import { createCodexTrustedHostRuntimeDescriptor } from "./host-codex-runtime.mjs";
import { createChildTaskStore as createJournalChildTaskStore } from "./child-task-store-v2.mjs";
import { mintTrustedHostRuntimeDescriptor, registerTrustedHostRuntimeRoute } from "./host-trusted-host-launch.mjs";
import { TESTED_ACP_VERSIONS } from "./host-system-runtime.mjs";
import { createAcpChildTaskRouter, createDesktopStartupPacer, currentCheckoutSourceCapability } from "./host-runtime.mjs";

const turn = () => new Promise(resolve => setImmediate(resolve));

test("Desktop readiness shares one active slot across waves and background refreshes", async () => {
  let time = 0;
  const timers = [];
  const pacer = createDesktopStartupPacer(() => time, delay => new Promise(resolve => {
    timers.push({ due: time + delay, resolve });
  }));
  async function advance(to) {
    time = to;
    for (const timer of timers.splice(0)) {
      if (timer.due <= time) timer.resolve();
      else timers.push(timer);
    }
    await turn();
  }
  let finishFirst;
  const starts = [];
  const firstWave = pacer.run([
    () => { starts.push(time); return new Promise(resolve => { finishFirst = resolve; }); },
    () => { starts.push(time); throw new Error("failed check"); },
    () => { starts.push(time); },
  ]);
  const failed = assert.rejects(firstWave, AggregateError);
  const projectWave = pacer.run([() => { starts.push(time); }]);
  await advance(0);
  assert.deepEqual(starts, [0]);
  const mustWait = () => pacer.tryBackgroundLaunch(() => assert.fail("A second readiness check overlapped"));
  assert.equal(mustWait().retryAfterMs, 20_000);
  await advance(20_000);
  await advance(60_000);
  assert.deepEqual(starts, [0]);
  assert.equal(mustWait().retryAfterMs, 1000);
  finishFirst();
  await advance(60_000);
  await advance(80_000);
  await advance(100_000);
  assert.deepEqual(starts, [0, 60_000, 80_000, 100_000]);
  await Promise.all([failed, projectWave]);

  await advance(120_000);
  let finishBackground;
  const { result } = pacer.tryBackgroundLaunch(() =>
    new Promise(resolve => { finishBackground = resolve; }));
  await advance(150_000);
  assert.equal(mustWait().retryAfterMs, 1000);
  const nextWave = pacer.run([() => starts.push(time)]);
  await turn();
  assert.equal(starts.length, 4);
  finishBackground();
  await Promise.all([result, nextWave]);
  assert.equal(starts.at(-1), 150_000);
});

test("Desktop ACP shutdown cancels delayed launches while draining active checks", async () => {
  const pacer = createDesktopStartupPacer(() => 0, (_delay, _value, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
  let finishFirst;
  let drained = false;
  const wave = pacer.run([
    () => new Promise(resolve => { finishFirst = resolve; }),
    () => assert.fail("a delayed launch ran during shutdown"),
  ]).then(() => { drained = true; });
  await turn();
  pacer.stop();
  await turn();
  assert.equal(drained, false);
  finishFirst();
  await wave;
  assert.equal(drained, true);
});

test('MiniMax and OpenCode register the native current-checkout capability', () => {
  for (const kind of ['mcode', 'opencode'])
    assert.equal(currentCheckoutSourceCapability(kind)?.roleId, 'current-checkout-source-capability');
});

// Execute the private production scheduler, without exporting a new host API.
const runtimeSource = await readFile(new URL("./host-runtime.mjs", import.meta.url), "utf8");
const schedulerSource = runtimeSource.slice(runtimeSource.indexOf("async function runStartupFamilies("),
  runtimeSource.indexOf("export const DESKTOP_ACP_LAUNCH_GAP_MS"));
const runFamilies = vm.runInNewContext(schedulerSource + "\nrunStartupFamilies");

test("startup slots remain owned until settlement and unexpected failures join siblings", async () => {
  const releases = [];
  let started = 0, active = 0, maximum = 0, finished = false;
  const jobs = Array.from({ length: 7 }, (_, index) => async () => {
    started++; maximum = Math.max(maximum, ++active);
    await new Promise(resolve => { releases[index] = resolve; });
    active--;
    if (index === 0) throw Error("unexpected family failure");
  });
  const pending = runFamilies(jobs).then(() => { finished = true; }, error => {
    finished = true;
    assert.match(error.message, /family initialization failed/);
  });
  await turn();
  assert.equal(started, 4);
  assert.equal(finished, false);
  releases[0]();
  await turn();
  assert.equal(started, 5);
  assert.equal(finished, false, "failure cannot expose a partial router or release pending siblings");
  releases[1](); releases[2](); releases[3]();
  await turn();
  assert.equal(started, 7);
  assert.equal(finished, false);
  releases[4](); releases[5](); releases[6]();
  await pending;
  assert.equal(maximum, 4);
  assert.equal(active, 0);
});

// Real createAcpChildTaskRouter, with staged provider-free runtime modules.
// No installed CLI, provider, admission record, or user state is touched.
async function startupFixture({ codexReady = false, codexHost = false, realHostService = false, qwenReady = false, claudeHost = false, grokReady = false,
  deepseekReady = null, piReady = false, piHost = false, agyReady = false,
  mcodeRefreshRace = false, museReady = false, vibeReady = false, opencodeRetry = false, opencodeDynamic = false,
  opencodeDiscovery = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "acp-startup-fixture-"));
  const key = "acpStartupFixture:" + dir;
  const state = { started: [], events: new EventEmitter(), releases: new Map(), registrations: [], adapters: [], provers: [],
    hostMcpRequests: [], active: 0, maximum: 0,
    deepseekAvailable: deepseekReady,
    opencodeDiscoveryRequired: opencodeDiscovery, opencodeDiscovered: new Set(),
    opencodeDiscoverCalls: [], opencodeAdapterSeq: 0, opencodeAdapterFailures: 0,
    opencodeAdapterWait: null, opencodeAdapterEntered: false, opencodeProofCalls: 0,
    async verify(kind) {
      this.started.push(kind);
      this.events.emit("started");
      this.maximum = Math.max(this.maximum, ++this.active);
      await new Promise(resolve => this.releases.set(kind, resolve));
      this.active--;
      if (kind === "codex-acp" && codexReady) return {
        prerequisitesVerified: true, confinementVerified: true, runtimeRevision: "a".repeat(64),
      };
      if (kind === "qwen-code" && qwenReady) return { eligible: true, runtimeRevision: "b".repeat(64) };
      if (kind === "grok-build" && grokReady) return { eligible: true, egressVerified: true, runtimeRevision: "c".repeat(64) };
      if (kind === "muse" && museReady) return { eligible: true, runtimeRevision: "f".repeat(64),
        runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true };
      if (kind === "agy" && agyReady) return { eligible: true, runtimeRevision: "a".repeat(64) };
      return { eligible: kind === "claude-code", prerequisitesVerified: false, confinementVerified: false,
        reason: "synthetic unavailable family" };
    } };
  globalThis[key] = state;
  const put = (name, text) => writeFile(path.join(dir, name), text);
  for (const name of ["host-pi-api-key-providers.mjs",
    "host-vibe-catalog.mjs"])
    await put(name, await readFile(new URL(name, import.meta.url), "utf8"));
  const access = `globalThis[${JSON.stringify(key)}]`;
  // Keep this scheduler fixture provider-free; the host MCP module's real
  // broker and clients have their own integration tests.
  await put("host-trusted-host-mcp.mjs", `export async function attachTrustedHostMcp(transport, options) {
    ${access}.hostMcpRequests.push(options);
    if (${access}.mcpCleanupRace) {
      const error = Error('ACP_HOST_MCP_STARTUP_CLEANUP_UNCONFIRMED');
      error.retryCleanup = async () => ${access}.mcpCleanupReady === true;
      throw error;
    }
    return transport;
  }`);
  await put("child-task-store-v2.mjs", realHostService
    ? `export * from ${JSON.stringify(new URL("./child-task-store-v2.mjs", import.meta.url).href)};`
    : "export function createChildTaskStore() {}");
  await put("host-credential-expiry.mjs", "export async function readRouteCredentialExpiry() { return null; }");
  await put("host-child-task-service.mjs", realHostService
    ? `import { createAcpChildTaskHost as realCreate } from ${JSON.stringify(new URL("./host-child-task-service.mjs", import.meta.url).href)};
export function createAcpChildTaskHost(options) {
  ${access}.hostRoutes = options.trustedHostRoutes;
  const host = realCreate(options);
  const register = host.registerAgentAdapter.bind(host);
  return { ...host, registerAgentAdapter(adapter) {
    ${access}.registrations.push(adapter.kind); ${access}.adapters.push(adapter); ${access}.events.emit('registered');
    return register(adapter);
  } };
}`
    : `export function createAcpChildTaskHost(options) {
    ${access}.planApprovalStore = options.planApprovalStore;
    ${access}.readinessCache = options.readinessCache;
    ${access}.hostRoutes = options.trustedHostRoutes;
    ${access}.trustedHostOwnedGroupsEmpty = options.trustedHostOwnedGroupsEmpty;
    ${access}.candidates = new Map(options.agentCandidates.map(candidate => [candidate.kind,candidate]));
    return {async recoverUnboundTrustedHostCleanup(childId) { ${access}.recoveredMcpChild = childId; return true; },
      registerCheckoutWriterProver(kind, prover) { ${access}.provers.push({kind, prover}); },
      registerAgentAdapter(adapter) { ${access}.registrations.push(adapter.kind); ${access}.adapters.push(adapter); ${access}.events.emit('registered'); },
      hasAgentAdapter(kind) { return ${access}.registrations.includes(kind); },
      agentRetryStatus() { return {state:'unpaused'}; },
      updateAgentCandidate(candidate) { ${access}.candidates.set(candidate.kind,candidate); },
      trustedHostRoutes() {return {ok:true,json:{routes:options.trustedHostRoutes.list()}};},
      async prepareGrant() { ${access}.preparedDeepseekDigest = options.trustedHostRoutes.get('deepseek-trusted-host')?.runtimeDigest ?? null;
        ${access}.preparedQwenDigest = options.trustedHostRoutes.get('qwen-code-trusted-host')?.runtimeDigest ?? null;
        ${access}.preparedVibeDigest = options.trustedHostRoutes.get('vibe-trusted-host')?.runtimeDigest ?? null;
        return {ok:true,json:{}}; },
      async refreshAgentModels() {return {ok:true,json:{}};},
      async list(params, listOptions) { ${access}.listCalls = (${access}.listCalls || []).concat([{params, listOptions}]);
        if ((${access}.listFailures ?? 0) > 0) { ${access}.listFailures -= 1; return {ok:false,error:'fixture list failure'}; }
        return {ok:true,json:{children:[]}}; },
      async shutdown() {return ${access}.hostShutdownResult ?? {confirmedEmpty:true};}, async eligibleAgents(params={}) {
        const agents = [...${access}.candidates.values()].filter(candidate => (!params.kind || candidate.kind === params.kind) &&
          (!params.agentStates || params.agentStates[candidate.kind] !== 'disabled')).map(candidate => params.agentStates?.[candidate.kind] === 'paused'
          ? {...candidate,eligible:false,status:'paused',pausePolicy:{state:'paused',scope:'all'}} : ${access}.registrations.includes(candidate.kind)
          ? {...candidate,eligible:true,status:'ready'} : candidate);
        return {ok:true,json:{agents,eligibleAgents:agents.filter(agent=>agent.eligible)}};
      } };
  }`);
  await put("host-claude-candidate.mjs", `export async function describeClaudeCandidate() {return {kind:"claude-code",label:"Claude",eligible:false};}`);
  await put("host-claude-adapter.mjs", `export async function createClaudeReadOnlyAdapter(options) {
    ${access}.claudeOwnerHome=options.ownerHome;
    ${access}.claudeTransport=options.createTrustedHostTransport; return {kind:"claude-code"};}`);
  await put("host-agy-adapter.mjs", `export async function createAgyReadOnlyAdapter(options) {
    ${access}.agyOwnerHome=options.ownerHome; return {kind:"agy"};}`);
  await put("host-codex-adapter.mjs", `export async function createCodexReadOnlyAdapter(options) {
    ${access}.codexTransport = options.createTrustedHostTransport;
    if (typeof options.createTrustedHostTransport !== 'function') throw Error('missing trusted host transport');
    return {kind:'codex-acp'};
  }`);
  const candidates = [
    ["codex", "codex-acp", "Codex CLI", "Codex"],
    ["agy", "agy", "Antigravity CLI", "Agy"],
    ["grok", "grok-build", "Grok Build", "Grok"],
    ["opencode", "opencode", "OpenCode", "OpenCode"],
    ["pi", "pi", "Pi", "Pi"],
  ];
  for (const [file, kind, label, name] of candidates) {
    await put(`host-${file}-candidate.mjs`, `export async function describe${name}Candidate() {
      const row = ${JSON.stringify({kind, label, eligible:false, status:"not-ready",reason:"fixture",components:{adapter:{},cli:{},server:{}}})};
      const installedVersion = ${access}.cliVersions?.[row.kind];
      return installedVersion ? {...row, components:{...row.components, cli:{installedVersion}}} : row;
    }`);
  }
  for (const [file, kind, factory] of [
    ["claude", "claude-code", "createClaudeRuntime"], ["codex", "codex-acp", "createCodexRuntime"],
    ["agy", "agy", "createAgy111CandidateRuntime"],
    ["grok", "grok-build", "createGrokRuntime"],
  ]) {
    await put(`host-${file}-runtime.mjs`, `export function ${factory}() {return {
      verifyRuntime: () => ${access}.verify(${JSON.stringify(kind)}),
      verifyReadOnlyAdmission: () => ${access}.verify(${JSON.stringify(kind)}),
      trustedHostRuntimeDescriptor:async()=>({ok:false,reason:'fixture'}),
      readAdmissionRecord:async()=>({}), shutdown:async()=>(${access}.runtimeShutdownResult ?? {confirmedEmpty:true}),
      drainRetainedStarts:async()=>({confirmedEmpty:true})};}
      export function agyAdmissionPrerequisites() {return {ready:false,reason:"fixture"};}`);
  }
  if (codexHost) {
    await put("host-codex-runtime.mjs", `export function createCodexRuntime() {
      return {
        verifyRuntime: () => ${access}.verify('codex-acp'),
        verifyReadOnlyAdmission: () => ${access}.verify('codex-acp'),
        createConfinedTransport: async () => { throw Error('fixture uses trusted host'); },
        trustedHostRuntimeDescriptor: async ({ fresh = false } = {}) => {
          ${access}.codexDescriptorCalls = (${access}.codexDescriptorCalls || []).concat([fresh]);
          ${access}.codexEvents = (${access}.codexEvents || []).concat([fresh ? 'trusted-host:fresh' : 'trusted-host:cached']);
          const descriptor = typeof ${access}.codexDescriptor === 'function'
            ? ${access}.codexDescriptor({ fresh }) : ${access}.codexDescriptor;
          return descriptor ? { ok: true, descriptor } : { ok: false, reason: 'fixture' };
        },
        readAdmissionRecord: async () => ({}),
        shutdown: async () => (${access}.runtimeShutdownResult ?? { confirmedEmpty: true }),
        drainRetainedStarts: async () => ({ confirmedEmpty: true }),
      };
    }`);
    await put("host-codex-adapter.mjs", `export async function createCodexReadOnlyAdapter(options) {
      ${access}.codexTransport = options.createTrustedHostTransport;
      const transports = new Map();
      const models = [{ id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', effortOptions: [{ id: 'high', label: 'High' }] }];
      const fallback = { eligible: true, status: 'ready', runtimeRevision: 'a'.repeat(64),
        catalogRevision: createCatalogRevision(models), runtimeIdentityVerified: true,
        confinementVerified: true, modelOptions: models,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } };
      function createCatalogRevision(list) { return JSON.stringify(list); }
      return {
        kind: 'codex-acp', label: 'Codex CLI', trustedHost: true, trustedHostTargetModes: ['read-only'],
        readOnlyRole: { roleId: 'codex-readonly-contributor', admittedBy: 'fixture' },
        get inventoryRuntimeRevision() {
          return ${access}.codexInventoryRuntimeRevision ?? undefined;
        },
        readinessCheck: async context => {
          ${access}.codexReadinessCalls = (${access}.codexReadinessCalls || []).concat([context?.fresh === true]);
          ${access}.codexEvents = (${access}.codexEvents || []).concat([context?.fresh === true ? 'readiness:fresh' : 'readiness:cached']);
          const value = typeof ${access}.codexReadiness === 'function'
            ? ${access}.codexReadiness(context) : ${access}.codexReadiness;
          return value ?? fallback;
        },
        discoverModelOptions: async options => {
          ${access}.codexDiscoveryCalls = (${access}.codexDiscoveryCalls || 0) + 1;
          ${access}.codexEvents = (${access}.codexEvents || []).concat(['discover']);
          return typeof ${access}.codexDiscover === 'function'
            ? ${access}.codexDiscover(options) : { refreshed: true };
        },
        resolveTarget: async ({ projectRoot }) => ({ target: projectRoot ?? '/workspace' }),
        createSession: async () => { throw Error('must resume existing provider session'); },
        resumeSession: async args => {
          if (args.trustedHost?.selection && typeof options.createTrustedHostTransport === 'function') {
            const launched = await options.createTrustedHostTransport({
              trustedHost: args.trustedHost,
              childId: args.childId,
              projectRoot: args.projectRoot,
              workspaceClaim: { targetMode: args.targetMode, root: args.projectRoot },
            });
            if (!launched?.ok) throw Error((launched?.reason ?? 'trusted-host launch refused') + (launched?.detail ? ': ' + launched.detail : ''));
            transports.set(args.childId, launched.transport);
          }
          ${access}.codexResumes = (${access}.codexResumes || []).concat([{
            sessionId: args.sessionId,
            runtimeRevision: args.selection?.runtimeRevision ?? null,
            runtimeDigest: args.trustedHost?.selection?.snapshot?.().runtimeDigest ?? null,
            routeId: args.trustedHost?.selection?.snapshot?.().routeId ?? null,
          }]);
          return { sessionId: args.sessionId, connectionId: 'reopened-conn', jobId: 'reopened-job',
            provider: 'codex-acp', model: args.selection?.modelId ?? 'gpt-5.4-mini',
            accessMode: 'trusted-full-host', resumed: true, resumedFromSessionId: args.sessionId };
        },
        sendMessage: async () => { throw Error('prompt-free resume'); },
        cancel: async ({ childId, jobId }) => {
          const transport = transports.get(childId);
          if (transport) { transport.close(); await transport.reap(); transports.delete(childId); }
          return { cancelled: true, reconciled: true, jobId, descendants: [] };
        },
        shutdown: async () => {
          for (const transport of transports.values()) { transport.close(); await transport.reap(); }
          transports.clear();
          return { confirmedEmpty: true };
        },
      };
    }`);
  }
  if (claudeHost) await put("host-claude-runtime.mjs", `export function createClaudeRuntime() {return {
    verifyRuntime: () => ${access}.verify('claude-code'),
    trustedHostRuntimeDescriptor: async () => {
      if (${access}.claudeDescriptorWait) await ${access}.claudeDescriptorWait();
      return {ok:true,descriptor:${access}.claudeDescriptor};
    },
    shutdown:async()=>({confirmedEmpty:true})};}
    export function registerClaudeTrustedHostRoute(routes,{descriptor}) {
      if (descriptor !== ${access}.claudeDescriptor) return {ok:false,reason:'wrong descriptor'};
      ${access}.claudeRegistrationCalled=true;
      return {ok:true,route:routes.register('claude-code',{routeId:'claude-host',accessModes:['trusted-full-host'],
        runtimeDigest:descriptor.runtimeDigest,runtimeDescriptor:descriptor,launchReady:true})};
    }`);
  if (grokReady) {
    await put("host-grok-runtime.mjs", `export function createGrokRuntime() {return {
      verifyRuntime: () => ${access}.verify('grok-build'), verifyTrustedHostRuntime: async () => ({eligible:true}),
      trustedHostRuntimeDescriptor: async () => {${access}.grokDescriptorRead=true; return {ok:true,descriptor:${access}.grokDescriptor};},
      drainRetainedStarts: async () => ({confirmedEmpty:true})}; }`);
    await put("host-grok-adapter.mjs", `export async function createGrokReadOnlyAdapter(options) {
      ${access}.grokTransport=options.createTrustedHostTransport; ${access}.grokHostProof=options.verifyTrustedHostRuntime;
      return {kind:'grok-build',trustedHost:true,trustedHostTargetModes:['isolated-worktree']}; }`);
  }
  if (museReady) {
    await put('host-muse-candidate.mjs', `export async function describeMuseCandidate() {
      return {kind:'muse',label:'Muse',eligible:false,status:'not-ready',reason:'fixture',components:{adapter:{},cli:{},server:{}}}; }`);
    await put('host-muse-runtime.mjs', `export function createMuseCandidateRuntime() {return {
      verifyRuntime: () => ${access}.verify('muse'),
      trustedHostRuntimeDescriptor: async () => {${access}.museDescriptorRead=true; return {ok:true,descriptor:${access}.museDescriptor};},
      createConfinedInstance: async()=>({}), probeModelOptions: async()=>({}), shutdown:async()=>({confirmedEmpty:true})}; }`);
    await put('host-muse-adapter.mjs', `export async function createMuseReadOnlyAdapter(options) {
      ${access}.museTransport=options.createTrustedHostTransport;
      ${access}.museHostProof=options.trustedHostRuntimeDescriptor;
      return {kind:'muse',trustedHost:true,trustedHostTargetModes:['read-only','isolated-worktree','current-branch']}; }`);
  }
  await put("host-opencode-runtime.mjs", `export function createOpenCode2012RouteRuntime() {throw Error('no fixture admission');}
    export async function discoverOpenCodeProviderRoutes({models}) {return {status: models.length ? 'available' : 'empty', providers: [], routes: []};}`);
  if (opencodeRetry || opencodeDynamic) {
    await put('host-opencode-runtime.mjs', `export function createOpenCode2012RouteRuntime() {
      ${access}.opencodeProofCalls = (${access}.opencodeProofCalls || 0) + 1;
      const fail = ${access}.opencodeProofFail === true;
      return {
      verifyRuntime:async()=>fail ? {eligible:false, reason:'synthetic changed route proof failed'}
        : {eligible:true,runtimeRevision:'a'.repeat(64)},
      trustedHostRuntimeDescriptor:async()=>({ok:false,reason:'fixture'}),
      drainRetainedInstances:async()=>({confirmedEmpty:true})};}
    export async function discoverOpenCodeProviderRoutes({models}) {
      const inventory = ${access}.opencodeInventory ?? models;
      const status = ${access}.opencodeInventoryStatus ?? (inventory.length ? 'available' : 'empty');
      if (status === 'models-missing' || status === 'models-invalid') return {status,
        reason:'OpenCode CLI model listing is unavailable; keep the previous routes', providers: [], routes: []};
      const providers = status === 'empty' ? [] : [...new Set(inventory.map(model => model.id.split('/')[0]))]
        .map(id => ({id, label:id, reason:null}));
      const routes = status === 'empty' ? [] : inventory.slice(0, 1).map(model => {
        const provider = model.id.split('/')[0];
        const baseURL = ${access}.opencodeRouteBaseURL ?? 'https://' + provider + '.example.com';
        return {modelId:model.id, authority:'api.example.com:443',
          route:{provider, authority:'api.example.com:443', baseURL,
            credential:'direct-key', credentialSource:${access}.opencodeCredentialSource ?? 'stored',
            env:${access}.opencodeEnv ?? [], npm:${access}.opencodeNpm ?? null, dynamic:true}};
      });
      return {status, providers, routes,
        providerOptions: providers.map(provider => ({...provider, eligible:false,
          reason:'Catalog only; availability requires an independently admitted OpenCode provider route'}))};
    }`);
    await put('host-opencode-extended-adapter.mjs', `export async function createOpenCodeExtendedMultiReadOnlyAdapter({existingRoutes, getConfiguredProviderIds}) {
      const adapterId = (${access}.opencodeAdapterSeq = (${access}.opencodeAdapterSeq || 0) + 1);
      ${access}.opencodeRouteCounts ??= []; ${access}.opencodeRouteCounts.push(existingRoutes.length);
      if (${opencodeRetry} && ${access}.opencodeRouteCounts.length === 1) throw Error('synthetic registration failure');
      if (${opencodeRetry} && existingRoutes.length !== 1) throw Error('duplicate route after retry');
      if (${access}.opencodeAdapterWait) {
        ${access}.opencodeAdapterEntered = true;
        await ${access}.opencodeAdapterWait();
      }
      if ((${access}.opencodeAdapterFailures || 0) > 0) {
        ${access}.opencodeAdapterFailures -= 1;
        throw Error('synthetic adapter creation failure');
      }
      ${access}.opencodeModels = existingRoutes.map(route => route.modelId);
      ${access}.opencodeRouteBindings = existingRoutes.map(route => ({...route.route}));
      ${access}.opencodeRetired = [];
      ${access}.opencodeProviderOptions = getConfiguredProviderIds?.() ?? null;
      const current = () => ${access}.opencodeModels;
      const discovered = new Set();
      (${access}.opencodeAdapters ??= []).push({adapterId, discovered});
      return {kind:'opencode', readOnlyRole:{roleId:'opencode-fixture-readonly'},
        readinessCheck:async()=>{
          const wait = ${access}.opencodeReadinessWait;
          if (wait) await wait();
          const ids = current();
          const base = {runtimeIdentityVerified:true, confinementVerified:true,
            runtimeRevision:'a'.repeat(64), installedCliVersion:'2.2.7', expectedCliVersion:'2.2.7',
            components:{cli:{expectedVersion:'2.2.7',installedVersion:'2.2.7'}}};
          if (${access}.opencodeDiscoveryRequired === true && !ids.every(id => discovered.has(id)))
            return {...base, eligible:false, status:'model-discovery-required', modelOptions:[],
              reason:'Refresh OpenCode provider model catalog'};
          return {...base, eligible:true, status:'ready', catalogRevision:'b'.repeat(64),
            modelDiscovery:{source:'acp-session-config',observedAt:new Date().toISOString()},
            modelOptions:ids.map(id=>({id,label:id,effortOptions:[{id:'high',label:'High'}]}))};
        },
        discoverModelOptions:async(options={})=>{
          ${access}.opencodeDiscoverCalls.push({adapterId, modelIds: options.modelIds ?? null,
            projectRoot: options.projectRoot ?? null});
          if (${access}.opencodeDiscoverFailure === true)
            return {refreshed:false, reason:'synthetic discovery failure'};
          const ids = current();
          const requested = Array.isArray(options.modelIds) && options.modelIds.length ? options.modelIds : ids;
          const matched = requested.filter(id => ids.includes(id));
          if (!matched.length) return {refreshed:false, reason:'No OpenCode route matches the requested model'};
          for (const id of matched) discovered.add(id);
          return {refreshed:true};
        },
        get inventoryModelIds(){ return current(); },
        get inventoryRuntimeRevision(){ return 'a'.repeat(64); },
        retireRoutes:(modelIds)=>{ ${access}.opencodeRetired.push(...modelIds);
          ${access}.opencodeModels = ${access}.opencodeModels.filter(id => !modelIds.includes(id));
          ${access}.opencodeRouteBindings = ${access}.opencodeRouteBindings.filter((_, index) =>
            ${access}.opencodeModels.includes(existingRoutes[index]?.modelId));
          return {retired:modelIds}; },
        replaceRoutes:async({existingRoutes:nextRoutes, configuredProviderIds})=>{
          ${access}.opencodeModels = nextRoutes.map(route => route.modelId);
          ${access}.opencodeRouteBindings = nextRoutes.map(route => ({...route.route}));
          (${access}.opencodeReplacedRouteCounts ??= []).push(nextRoutes.length);
          ${access}.opencodeProviderOptions = configuredProviderIds ?? ${access}.opencodeProviderOptions;
          return {modelIds:${access}.opencodeModels, runtimeRevision:'a'.repeat(64)}; },
        providerOptions:()=>${access}.opencodeProviderOptions ?? [],
        shutdown:async()=>({confirmedEmpty:true})}; }`);
  }
  if (mcodeRefreshRace) {
    await put('host-mcode-candidate.mjs', `export async function describeMcodeCandidate() {
      return {kind:'mcode',label:'MiniMax Code',eligible:false,status:'not-ready',components:{adapter:{},cli:{},server:{}}}; }`);
    await put('host-auth-refresh.mjs', `export async function createHostAuthRefresh(options) { ${access}.canRefresh = options.canRefresh; return {
      async refresh(kind) { if (kind !== 'mcode') return {ok:true,skipped:true};
        ${access}.refreshResult = await options.afterRefresh(kind); ${access}.events.emit('refreshed');
        return {ok:true}; }, snapshot(){return null}, catalog(){return null},
        start(){}, pause(){}, async close(){return {confirmedEmpty:true}} }; }`);
    await put('host-mcode-runtime.mjs', `export function createMcodeRuntime(){return {
      async verifyRuntime(options={}) { if (options.fresh) { ${access}.mcodeFreshChecks=(${access}.mcodeFreshChecks||0)+1;
        return {eligible:true,runtimeRevision:'e'.repeat(64)}; } return ${access}.verify('mcode'); },
      async trustedHostRuntimeDescriptor(){return {ok:false}}, async shutdown(){return {confirmedEmpty:true}} }; }`);
    await put('host-mcode-adapter.mjs', `export async function createMcodeAdapter(){return {kind:'mcode'}}`);
  }
  if (qwenReady) {
    await put("host-qwen-candidate.mjs", `export async function describeQwenCandidate() {
      return {kind:'qwen-code',label:'Qwen',eligible:false,status:'not-ready',components:{adapter:{},cli:{},server:{}}}; }`);
    await put("host-qwen-runtime.mjs", `export function createQwenRuntime() {return {
      verifyRuntime: () => ${access}.verify('qwen-code'),
      trustedHostRuntimeDescriptor: async () => {${access}.qwenDescriptorRead=true; return {ok:true,descriptor:${access}.qwenDescriptor};},
      shutdown: async () => ({confirmedEmpty:true})}; }`);
    await put("host-qwen-adapter.mjs", `export async function createQwenAdapter(options) {
      ${access}.qwenTransport = options.createTrustedHostTransport;
      return {kind:'qwen-code',trustedHost:true,trustedHostTargetModes:['isolated-worktree']}; }`);
  }
  if (vibeReady) {
    await put('host-vibe-runtime.mjs', `export function createVibeRuntime() {return {
      shutdown: async () => ({confirmedEmpty:true})}; }`);
    await put('host-vibe-trusted.mjs', `export function createVibeTrustedRuntime(options) {
      ${access}.vibeTransport=options.createTrustedHostTransport; return {
      trustedHostRuntimeDescriptor: async () => {${access}.vibeDescriptorRead=true;
        return {ok:true,descriptor:${access}.vibeDescriptor};},
      shutdown: async () => ({confirmedEmpty:true})}; }`);
    await put('host-vibe-adapter.mjs', `export async function createVibeAdapter(options) {
      ${access}.vibeAdapterTrustedRuntime=options.trustedRuntime;
      return {kind:'vibe',trustedHost:true,trustedHostTargetModes:['isolated-worktree']}; }`);
  }
  if (deepseekReady !== null) {
    await put("host-deepseek-candidate.mjs", `export async function describeDeepSeekCandidate() {
      return {kind:'deepseek',label:'DeepSeek Harness',eligible:false,status:'not-ready',components:{adapter:{},cli:{},server:{}}}; }`);
    await put("host-deepseek-runtime.mjs", `export function createDeepSeekRuntime() {
      // The launch last observed, or null once its profile changed since.
      let launch = null;
      return {
      verifyRuntime: async () => { ${access}.deepseekChecks = (${access}.deepseekChecks || 0) + 1;
        return ${access}.deepseekAvailable ? {eligible:true, runtimeRevision:'d'.repeat(64)}
          : {eligible:false, reason:'fixture runtime unavailable'}; },
      // One batch answers every requested teamwork mode, as the real runtime does.
      async trustedHostRuntimeDescriptors({fresh = false, teamworkModes = [false, true]} = {}) {
        ${access}.deepseekDescriptorReads = (${access}.deepseekDescriptorReads || 0) + 1;
        (${access}.deepseekDescriptorFresh ||= []).push(fresh);
        if (${access}.deepseekDescriptorWait) await ${access}.deepseekDescriptorWait();
        const descriptor = ${access}.deepseekDescriptor;
        launch = descriptor?.runtimeDigest ?? null;
        return new Map(teamworkModes.map(mode => [mode, mode ? {ok:false, reason:'teamwork-unavailable'}
          : descriptor ? {ok:true, descriptor, launchDigest:launch} : {ok:false, reason:'fixture'}]));
      },
      async trustedHostRuntimeDescriptor({fresh = false, teamwork = false} = {}) {
        return (await this.trustedHostRuntimeDescriptors({fresh, teamworkModes:[teamwork]})).get(teamwork);
      },
      async recheckTrustedHostProfile() {
        if (launch !== ${access}.deepseekDescriptor?.runtimeDigest) launch = null;
      },
      get trustedHostLaunchDigest() { return ${access}.deepseekLaunchDrifted ? null : launch; },
      shutdown: async () => ({confirmedEmpty:true})}; }`);
    await put("host-deepseek-adapter.mjs", `export async function createDeepSeekAdapter(options) {
      ${access}.deepseekEager = options.eagerStartupDiscovery;
      const proof = await options.runtime.verifyRuntime({fresh:true});
      if (!proof.eligible) throw Error(proof.reason);
      return {kind:'deepseek'}; }`);
  }
  if (piReady || piHost) {
    await put('host-pi-api-key-runtime.mjs', `export function createPiApiKeyCandidateRuntime({providerId}) {
      return {async verifyRuntime({fresh, startupTreeDigest}) {
        if (!fresh || (!${piHost} && typeof startupTreeDigest !== 'function')) throw Error('missing startup proof');
        ${access}.piActive=(${access}.piActive||0)+1;
        ${access}.piMaximum=Math.max(${access}.piMaximum||0,${access}.piActive);
        const digest = async root => { ${access}.piTreeCalls=(${access}.piTreeCalls||0)+1;
          await new Promise(resolve => setImmediate(resolve)); return root; };
        if (typeof startupTreeDigest === 'function')
          await Promise.all([startupTreeDigest('adapter', digest), startupTreeDigest('cli', digest)]);
        ${access}.piProofs=(${access}.piProofs||[]).concat(providerId);
        ${access}.piActive--;
        if (${access}.piFailAll || (${access}.piFailProviders||[]).includes(providerId))
          return {eligible:false,reason:'fixture provider unavailable'};
        return {eligible:true,runtimeRevision:'e'.repeat(64)};
      }, ${piHost ? `trustedHostRuntimeDescriptor:async({fresh=false}={})=>{(${access}.piDescriptorFresh||=[]).push(fresh);${access}.piDescriptorProviders=(${access}.piDescriptorProviders||[]).concat(providerId);
        if (${access}.piDescriptorWait) await ${access}.piDescriptorWait();
        return {ok:true,descriptor:${access}.piDescriptor};},` : ''} shutdown:async()=>({confirmedEmpty:true})}; }`);
    await put('host-pi-api-key-adapter.mjs', `export async function createPiExtendedMultiReadOnlyAdapter(options) {
      ${access}.piTransport=options.createTrustedHostTransport;
      return {kind:'pi', readinessCheck:async()=>${access}.piReadiness ?? ({eligible:false}),
        addApiKeyRoute:async()=>true,addSubscriptionRoute:async()=>true}; }`);
    await put('host-pi-provider-catalog.mjs', `export function piProviderOptions(){return ${access}.piProviderOptions ?? [];}
      export function readPiConfiguredProviderIds(){return ${access}.piConfiguredProviders ?? [];}`);
  }
  return { state, dir, create: options => createAcpChildTaskRouter({ featureDir:dir,rootDir:dir,env:{},
    loadOpenCodeModels: async () => [], ...options }),
    async waitStarted(count) {
      const signal = AbortSignal.timeout(5000);
      while (state.started.length < count) await once(state.events, "started", { signal });
    },
    async waitRegistered(kind) {
      const signal = AbortSignal.timeout(5000);
      while (!state.registrations.includes(kind)) await once(state.events, "registered", { signal });
    },
    async waitForHostCondition(predicate) {
      const deadline = Date.now() + 5000;
      while (!predicate()) { if (Date.now() >= deadline) throw Error('host route fixture did not settle'); await turn(); }
    },
    async finish(router) {
      for (let i = 0; i < 1000; i++) {
        for (const release of state.releases.values()) release();
        await turn();
        if (!(await router.route('eligibleAgents', {})).json.startupPending) return;
      }
      throw Error('startup fixture did not settle');
    },
    async close() {
      delete globalThis[key];
      // A staged host can still finish a final journal write after shutdown;
      // retry a momentarily busy fixture directory instead of leaking it.
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try { await rm(dir, { recursive: true, force: true }); return; }
        catch (error) {
          if (!['ENOTEMPTY', 'EBUSY'].includes(error?.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      await rm(dir, { recursive: true, force: true });
    } };
}

test('OpenCode registration errors are visible and a retry rebuilds routes without duplicates', async () => {
  const fixture = await startupFixture({ opencodeRetry: true });
  let router;
  try {
    router = await fixture.create({ startupPriorityKinds: ['opencode'],
      loadOpenCodeModels: async () => [{ id: 'opencode-go/beam-free', label: 'Beam' }] });
    await fixture.finish(router);
    const first = await router.route('eligibleAgents', { kind: 'opencode' });
    assert.match(first.json.agents[0].reason, /could not be registered: synthetic registration failure/);
    const retried = await router.route('eligibleAgents', { kind: 'opencode', retry: true });
    assert.equal(retried.json.agents[0].eligible, true);
    assert.deepEqual(fixture.state.opencodeRouteCounts, [1, 1]);
  } finally {
    if (router) await router.shutdown();
    await fixture.close();
  }
});

test('a MiniMax refresh that finishes during startup rechecks the agent after startup settles', async () => {
  const fixture = await startupFixture({ mcodeRefreshRace: true });
  try {
    const router = await fixture.create({ enableAuthRefresh: true, startupPriorityKinds: ['mcode'] });
    await fixture.waitForHostCondition(() => fixture.state.started.includes('mcode') && fixture.state.refreshResult);
    assert.deepEqual(fixture.state.refreshResult, { ok: false, error: 'ACP_STARTUP_PENDING' });
    assert.equal(fixture.state.mcodeFreshChecks, undefined, 'refresh must not race the startup verification');
    fixture.state.releases.get('mcode')();
    await fixture.waitRegistered('mcode');
    assert.equal(fixture.state.mcodeFreshChecks, 1, 'renewed credentials trigger a fresh readiness check');
    await fixture.finish(router);
    await router.shutdown();
  } finally { await fixture.close(); }
});

test('OpenCode discovers an arbitrary owner provider and preserves routes across transient inventory loss', async () => {
  const fixture = await startupFixture({ opencodeDynamic: true });
  let router;
  let inventory = [{ id: 'owner-provider/first-model', label: 'First' }];
  try {
    router = await fixture.create({ startupPriorityKinds: ['opencode'],
      loadOpenCodeModels: async () => inventory });
    await fixture.finish(router);
    let adapter = fixture.state.adapters.find(entry => entry.kind === 'opencode');
    let ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.map(model => model.id), ['owner-provider/first-model']);
    assert.deepEqual(fixture.state.opencodeModels, ['owner-provider/first-model']);

    fixture.state.opencodeInventoryStatus = 'models-missing';
    const transient = await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.equal(transient.ok, false);
    assert.match(transient.error, /listing is unavailable|keep the previous routes/);
    adapter = fixture.state.adapters.find(entry => entry.kind === 'opencode');
    ready = await adapter.readinessCheck();
    assert.deepEqual(ready.modelOptions.map(model => model.id), ['owner-provider/first-model']);
    assert.deepEqual(fixture.state.opencodeModels, ['owner-provider/first-model']);

    fixture.state.opencodeInventoryStatus = 'empty';
    inventory = [];
    const empty = await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.equal(empty.ok, true);
    assert.deepEqual(fixture.state.opencodeModels, []);
    adapter = fixture.state.adapters.find(entry => entry.kind === 'opencode');
    assert.deepEqual((await adapter.readinessCheck()).modelOptions, []);

    fixture.state.opencodeInventoryStatus = 'available';
    inventory = [{ id: 'second-provider/second-model', label: 'Second' }];
    const added = await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.equal(added.ok, true);
    assert.deepEqual(fixture.state.opencodeModels, ['second-provider/second-model']);
    adapter = fixture.state.adapters.find(entry => entry.kind === 'opencode');
    assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id),
      ['second-provider/second-model']);

    inventory = [{ id: 'third-provider/third-model', label: 'Third' }];
    const removed = await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.equal(removed.ok, true);
    assert.deepEqual(fixture.state.opencodeModels, ['third-provider/third-model']);
    adapter = fixture.state.adapters.find(entry => entry.kind === 'opencode');
    assert.deepEqual((await adapter.readinessCheck()).modelOptions.map(model => model.id),
      ['third-provider/third-model']);
  } finally {
    if (router) await router.shutdown();
    await fixture.close();
  }
});

test('explicit null OpenCode refresh bootstraps from cold projectless state', async () => {
  const fixture = await startupFixture({ opencodeDynamic: true });
  let router;
  let inventory = [];
  const cliRoots = [];
  try {
    router = await fixture.create({ startupPriorityKinds: ['opencode'],
      loadOpenCodeModels: async ({ projectRoot }) => { cliRoots.push(projectRoot ?? "<null>"); return inventory; } });
    await fixture.finish(router);
    assert.equal(fixture.state.adapters.some(entry => entry.kind === 'opencode'), false,
      "cold startup with no routes leaves OpenCode unregistered");
    inventory = [{ id: 'owner-provider/projectless-model', label: 'Projectless' }];
    const refreshed = await router.route('refreshAgentModels', { kind: 'opencode', projectRoot: null });
    assert.equal(refreshed.ok, true, refreshed.error);
    assert.ok(cliRoots.includes("<null>"), "projectless bootstrap reaches the installed CLI with null");
    assert.equal(fixture.state.adapters.some(entry => entry.kind === 'opencode'), true);
    assert.deepEqual(fixture.state.opencodeModels, ['owner-provider/projectless-model']);
  } finally {
    if (router) await router.shutdown();
    await fixture.close();
  }
});

test('OpenCode refresh retires a changed endpoint or credential binding even when proof fails', async () => {
  const fixture = await startupFixture({ opencodeDynamic: true });
  let router;
  const modelId = 'owner-provider/changing-model';
  try {
    fixture.state.opencodeRouteBaseURL = 'https://first.example.com/v1';
    router = await fixture.create({ startupPriorityKinds: ['opencode'],
      loadOpenCodeModels: async () => [{ id: modelId, label: 'Changing' }] });
    await fixture.finish(router);
    assert.deepEqual(fixture.state.opencodeModels, [modelId]);
    assert.equal(fixture.state.opencodeRouteBindings[0].baseURL, 'https://first.example.com/v1');

    fixture.state.opencodeRouteBaseURL = 'https://changed.example.com/v2';
    fixture.state.opencodeProofFail = true;
    await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.deepEqual(fixture.state.opencodeModels, [],
      'a confirmed endpoint change must not keep the stale route after failed proof');
    assert.ok(fixture.state.opencodeRetired.includes(modelId));

    fixture.state.opencodeProofFail = false;
    await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.deepEqual(fixture.state.opencodeModels, [modelId]);
    assert.equal(fixture.state.opencodeRouteBindings[0].baseURL, 'https://changed.example.com/v2');

    fixture.state.opencodeCredentialSource = 'environment';
    fixture.state.opencodeEnv = ['OWNER_PROVIDER_KEY'];
    fixture.state.opencodeProofFail = true;
    await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.deepEqual(fixture.state.opencodeModels, [],
      'a same-endpoint credential-binding change must retire the old route');
    assert.ok(fixture.state.opencodeRetired.filter((id) => id === modelId).length >= 2);

    fixture.state.opencodeProofFail = false;
    await router.route('refreshAgentModels', { kind: 'opencode' });
    assert.deepEqual(fixture.state.opencodeModels, [modelId]);
    assert.equal(fixture.state.opencodeRouteBindings[0].credentialSource, 'environment');
    assert.deepEqual(fixture.state.opencodeRouteBindings[0].env, ['OWNER_PROVIDER_KEY']);
  } finally {
    if (router) await router.shutdown();
    await fixture.close();
  }
});

test('retry returns project and startup metadata while another agent is still starting', async () => {
  const fixture = await startupFixture({ agyReady: true });
  try {
    await mkdir(path.join(fixture.dir, '.codex-council'));
    await writeFile(path.join(fixture.dir, '.codex-council/agents.json'), JSON.stringify({schemaVersion:1,
      agents:{agy:'enabled','claude-code':'enabled'}}));
    const router = await fixture.create({projectRoot:fixture.dir});
    await fixture.waitForHostCondition(() => fixture.state.started.includes('agy') && fixture.state.started.includes('claude-code'));
    fixture.state.releases.get('agy')();
    await fixture.waitRegistered('agy');
    await turn(); await turn();
    const result = await router.route('eligibleAgents', {kind:'agy',retry:true,projectRoot:fixture.dir});
    assert.equal(result.ok, true);
    assert.equal(result.json.startupPending, true);
    assert.equal(result.json.agentStates.agy, 'enabled');
    assert.equal(result.json.agents[0].ownerConnect.phase, 'ready');
    await fixture.finish(router); await router.shutdown();
  } finally { await fixture.close(); }
});

test('shutdown waits for an agent enabled after the initial startup', async () => {
  const fixture = await startupFixture();
  try {
    await mkdir(path.join(fixture.dir, '.codex-council'));
    const file = path.join(fixture.dir, '.codex-council/agents.json');
    await writeFile(file, JSON.stringify({schemaVersion:1,agents:{}}));
    const router = await fixture.create({projectRoot:fixture.dir});
    await writeFile(file, JSON.stringify({schemaVersion:1,agents:{'claude-code':'enabled'}}));
    await router.route('eligibleAgents', {projectRoot:fixture.dir});
    await fixture.waitStarted(1);
    const first = await router.shutdown({deadlineMs:20});
    assert.equal(first.confirmedEmpty, false);
    assert.match(first.reason, /startup checks are still running/);
    fixture.state.releases.get('claude-code')();
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('desktop inventory in projects without a council checks only the requested agent', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  let router;
  try {
    const linkedRoot = path.join(fixture.dir, 'linked');
    await mkdir(linkedRoot);
    router = await fixture.create({ projectRoot: fixture.dir, paceDesktopStartup: true });

    for (const projectRoot of [fixture.dir, linkedRoot]) {
      const inventory = await router.route('eligibleAgents', { projectRoot, preferCached: true });
      assert.equal(inventory.ok, true);
      assert.equal(inventory.json.startupPending, false);
      assert.equal(inventory.json.agents.find(row => row.kind === 'deepseek').status, 'project-check-required');
      assert.deepEqual(inventory.json.eligibleAgents, []);
    }
    assert.equal(fixture.state.deepseekChecks ?? 0, 0);
    assert.deepEqual(fixture.state.started, []);

    const checked = await router.route('eligibleAgents', { projectRoot: linkedRoot, kind: 'deepseek', retry: true });
    assert.equal(checked.ok, true);
    assert.equal(fixture.state.deepseekChecks, 1);
    assert.deepEqual(fixture.state.registrations, ['deepseek']);
    const inventory = await router.route('eligibleAgents', { projectRoot: linkedRoot, preferCached: true });
    assert.equal(inventory.json.startupPending, false);
    assert.equal(inventory.json.agents.find(row => row.kind === 'claude-code').status, 'project-check-required');
    assert.deepEqual(fixture.state.started, []);
  } finally {
    if (router) {
      await fixture.finish(router);
      await router.shutdown();
    }
    await fixture.close();
  }
});

test('projectless inventory stays idle while a linked project warms a saved agent', async () => {
  const fixture = await startupFixture();
  let router;
  try {
    router = await fixture.create({ projectRoot: fixture.dir, paceDesktopStartup: true,
      startupPriorityKinds: ['claude-code'] });
    await fixture.waitStarted(1);

    const linked = await router.route('eligibleAgents', { projectRoot: fixture.dir });
    assert.equal(linked.json.startupPending, true);
    assert.equal(linked.json.agents.find(row => row.kind === 'claude-code').status, 'startup-pending');
    const projectless = await router.route('eligibleAgents', { projectRoot: null });
    assert.equal(projectless.json.startupPending, false);
    assert.equal(projectless.json.agents.some(row => row.status === 'startup-pending'), false);
    assert.deepEqual(fixture.state.started, ['claude-code']);
  } finally {
    if (router) {
      await fixture.finish(router);
      await router.shutdown();
    }
    await fixture.close();
  }
});

test('project agent states avoid disabled startup, show paused rows and start an agent after enabling it', async () => {
  const fixture = await startupFixture();
  try {
    await mkdir(path.join(fixture.dir, '.codex-council'));
    const file = path.join(fixture.dir, '.codex-council', 'agents.json');
    await writeFile(file, JSON.stringify({schemaVersion:1, agents:{'claude-code':'paused'}}));
    const router = await fixture.create({projectRoot:fixture.dir});
    const paused = await router.route('eligibleAgents', {projectRoot:fixture.dir});
    assert.deepEqual(paused.json.agents.map(row => row.kind), ['claude-code']);
    assert.equal(paused.json.agents[0].status, 'paused');
    assert.deepEqual(fixture.state.started, []);
    assert.match((await router.route('eligibleAgents', {projectRoot:fixture.dir, kind:'claude-code', retry:true})).error, /disabled or paused/);
    await writeFile(file, JSON.stringify({schemaVersion:1, agents:{'claude-code':'enabled'}}));
    await router.route('eligibleAgents', {projectRoot:fixture.dir});
    await fixture.waitStarted(1);
    assert.deepEqual(fixture.state.started, ['claude-code']);
    fixture.state.releases.get('claude-code')();
    await fixture.waitRegistered('claude-code'); await fixture.finish(router);
    await router.shutdown();
  } finally { await fixture.close(); }
});

test('project-scoped model and Grok login refresh refuse disabled and paused agents', async () => {
  const fixture = await startupFixture();
  try {
    await mkdir(path.join(fixture.dir, '.codex-council'));
    const file = path.join(fixture.dir, '.codex-council', 'agents.json');
    await writeFile(file, JSON.stringify({ schemaVersion: 1, agents: { 'grok-build': 'disabled', pi: 'paused' } }));
    const router = await fixture.create({ projectRoot: fixture.dir });
    for (const [action, kind] of [['refreshAgentAuth', 'grok-build'], ['refreshAgentModels', 'pi']]) {
      const result = await router.route(action, { kind, projectRoot: fixture.dir });
      assert.equal(result.ok, false);
      assert.match(result.error, /disabled or paused/);
    }
    assert.deepEqual(fixture.state.started, []);
    await router.shutdown();
  } finally { await fixture.close(); }
});

test('an invalid project agent config keeps the host and stored-session list available', async t => {
  const fixture = await startupFixture();
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(message));
  try {
    await mkdir(path.join(fixture.dir, '.codex-council'));
    const file = path.join(fixture.dir, '.codex-council', 'agents.json');
    await writeFile(file, '{ broken');
    const router = await fixture.create({ projectRoot: fixture.dir });
    assert.ok(warnings.some(message => message.includes('ACP agent configuration could not be read at startup')));
    assert.equal((await router.route('list', { conversationId: 'fixture-task' })).ok, true);
    const invalid = await router.route('eligibleAgents', { projectRoot: fixture.dir });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /ACP agent config.*valid JSON/);
    assert.deepEqual(fixture.state.started, []);
    await writeFile(file, JSON.stringify({ schemaVersion: 1, agents: {} }));
    assert.equal((await router.route('eligibleAgents', { projectRoot: fixture.dir })).ok, true);
    await router.shutdown();
  } finally { await fixture.close(); }
});

test('automatic auth refresh considers each project instead of the last inventory', async () => {
  const fixture = await startupFixture({ mcodeRefreshRace: true });
  try {
    const other = path.join(fixture.dir, 'other-project');
    await mkdir(path.join(fixture.dir, '.codex-council'));
    await mkdir(path.join(other, '.codex-council'), { recursive: true });
    const firstFile = path.join(fixture.dir, '.codex-council', 'agents.json');
    const otherFile = path.join(other, '.codex-council', 'agents.json');
    const writeState = (file, state) => writeFile(file, JSON.stringify({ schemaVersion: 1, agents: { mcode: state } }));
    await writeState(firstFile, 'disabled');
    await writeState(otherFile, 'enabled');
    const router = await fixture.create({ projectRoot: fixture.dir, enableAuthRefresh: true });
    await router.route('eligibleAgents', { projectRoot: other });
    await fixture.waitStarted(1);
    await router.route('eligibleAgents', { projectRoot: fixture.dir });
    assert.equal(await fixture.state.canRefresh('mcode'), true, 'another enabled project keeps refresh available');
    await writeState(otherFile, 'paused');
    await router.route('eligibleAgents', { projectRoot: other });
    assert.equal(await fixture.state.canRefresh('mcode'), false, 'paused and disabled projects do not enable refresh');
    await writeState(firstFile, 'enabled');
    await router.route('eligibleAgents', { projectRoot: fixture.dir });
    assert.equal(await fixture.state.canRefresh('mcode'), true);
    await writeFile(firstFile, '{ broken');
    assert.equal((await router.route('eligibleAgents', { projectRoot: fixture.dir })).ok, false);
    assert.equal(await fixture.state.canRefresh('mcode'), false, 'an unreadable project does not retain a stale enablement');
    fixture.state.releases.get('mcode')();
    await fixture.waitRegistered('mcode');
    await router.shutdown();
  } finally { await fixture.close(); }
});

test("renderer list reconciles orphans once on first load while grant reads retain their own path", async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create();
    // The first Activity load of the conversation runs the one-time bounded
    // orphan reconciliation; later refreshes keep the quick deferred path.
    assert.equal((await router.route('list', { conversationId: 'fixture-task' })).ok, true);
    assert.deepEqual(fixture.state.listCalls[0].listOptions, { deferRecovery: true, reconcileFirstLoad: true });
    assert.equal((await router.route('list', { conversationId: 'fixture-task' })).ok, true);
    assert.deepEqual(fixture.state.listCalls[1].listOptions, { deferRecovery: true, reconcileFirstLoad: false });
    assert.equal((await router.route('list', { conversationId: 'fixture-task', grantOnly: true })).ok, true);
    assert.equal(fixture.state.listCalls[2].listOptions, undefined);
    await fixture.finish(router);
    await router.shutdown();
  } finally { await fixture.close(); }
});

test("a failed first Activity load keeps the one-time orphan reconciliation for the next load", async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create();
    fixture.state.listFailures = 1;
    assert.equal((await router.route('list', { conversationId: 'fixture-task' })).ok, false);
    assert.deepEqual(fixture.state.listCalls[0].listOptions,
      { deferRecovery: true, reconcileFirstLoad: true });
    assert.equal((await router.route('list', { conversationId: 'fixture-task' })).ok, true);
    assert.deepEqual(fixture.state.listCalls[1].listOptions,
      { deferRecovery: true, reconcileFirstLoad: true },
      "the failed load did not consume the first-load reconciliation");
    assert.equal((await router.route('list', { conversationId: 'fixture-task' })).ok, true);
    assert.deepEqual(fixture.state.listCalls[2].listOptions,
      { deferRecovery: true, reconcileFirstLoad: false },
      "a successful load consumes the reconciliation for later refreshes");
    await fixture.finish(router);
    await router.shutdown();
  } finally { await fixture.close(); }
});

test("router preserves a durable host hold only after every runtime has drained", async () => {
  for (const runtimeEmpty of [true, false]) {
    const fixture = await startupFixture();
    try {
      fixture.state.hostShutdownResult = { confirmedEmpty: false, confirmedDrainedWithHostHolds: true };
      fixture.state.runtimeShutdownResult = { confirmedEmpty: runtimeEmpty };
      const router = await fixture.create();
      await fixture.finish(router);
      assert.equal(fixture.state.trustedHostOwnedGroupsEmpty(), true);
      const result = await router.shutdown();
      assert.equal(result.confirmedEmpty, false);
      assert.equal(result.confirmedDrainedWithHostHolds, runtimeEmpty);
    } finally { await fixture.close(); }
  }
});

test("actual router publishes a verified family while other families are still starting", async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create();
    // Wait for actual file-module startup, rather than a fixed number of event-loop turns.
    await fixture.waitStarted(3);
    assert.ok(fixture.state.started.includes("claude-code"));
    assert.ok(fixture.state.started.includes("codex-acp"));
    assert.ok(!fixture.state.started.includes("cursor"));
    assert.equal(fixture.state.registrations.length, 0);
    let inventory = await router.route('eligibleAgents', {});
    assert.equal(inventory.json.startupPending, true);
    assert.equal(inventory.json.agents.find(row => row.kind === 'claude-code').status, 'startup-pending');
    fixture.state.releases.get("claude-code")();
    await fixture.waitRegistered('claude-code');
    await fixture.waitStarted(4);
    assert.ok(fixture.state.started.includes("grok-build"));
    inventory = await router.route('eligibleAgents', {});
    assert.equal(inventory.json.startupPending, true);
    assert.equal(inventory.json.agents.find(row => row.kind === 'claude-code').status, 'ready');
    assert.equal(inventory.json.agents.find(row => row.kind === 'codex-acp').status, 'startup-pending');
    await fixture.finish(router);
    assert.equal(router.available, true);
    assert.ok(fixture.state.maximum >= 3 && fixture.state.maximum <= 4);
    assert.deepEqual(fixture.state.registrations, ["claude-code"]);
    assert.equal(fixture.state.provers.length, 1);
    assert.equal(fixture.state.provers[0].kind, "claude-code");
    assert.equal(typeof fixture.state.provers[0].prover, "function");
    assert.equal(fixture.state.adapters[0].nativeCurrentBranchRole.roleId, "current-checkout-source-capability",
      "the checkout capability is registered with a host checkout prover");
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test("Claude and AGY adapter registration receives the owner's configured home", async () => {
  const fixture = await startupFixture({ agyReady: true });
  try {
    const router = await fixture.create({ env: { HOME: "/owner-home-fixture" }, startupPriorityKinds: ["claude-code", "agy"] });
    await fixture.finish(router);
    assert.ok(fixture.state.registrations.includes("claude-code"));
    assert.ok(fixture.state.registrations.includes("agy"));
    assert.equal(fixture.state.claudeOwnerHome, "/owner-home-fixture");
    assert.equal(fixture.state.agyOwnerHome, "/owner-home-fixture");
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test("a ready Codex runtime registers without a read-admission record", async () => {
  const fixture = await startupFixture({ codexReady: true });
  try {
    const router = await fixture.create({ trustedHostRoutes: {} });
    await fixture.waitStarted(4);
    await fixture.finish(router);
    assert.equal(router.available, true, "fixture router starts");
    assert.ok(fixture.state.registrations.includes("codex-acp"));
    assert.equal(typeof fixture.state.codexTransport, "function");
    assert.deepEqual(await fixture.state.codexTransport(), { ok: false, reason: "route-registry-unavailable" });
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('diagnostic router does not open the live approval or readiness stores', async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create({ readOnlyDiagnostics: true, enableAuthRefresh: true });
    await fixture.waitStarted(4);
    await fixture.finish(router);
    assert.equal(router.available, true);
    assert.equal(fixture.state.planApprovalStore, null);
    assert.equal(fixture.state.readinessCache, null);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('saved agent families start before unselected families without increasing the concurrency limit', async () => {
  // Five families whose checks block, so one must wait for a slot.
  const blocking = ['grok-build', 'qwen-code', 'claude-code', 'codex-acp', 'agy'];
  const fixture = await startupFixture({ qwenReady: true });
  let router;
  try {
    router = await fixture.create({ startupPriorityKinds: ['grok-build'], startupPriorityGraceMs: 1000 });
    await fixture.waitStarted(4);
    await settle(50);
    assert.deepEqual(fixture.state.started, blocking.slice(0, 4), 'the saved family is first and the fifth waits');
    assert.equal(fixture.state.active, 4);
    const rows = (await readFile(path.join(fixture.dir, 'council-startup-timings.jsonl'), 'utf8'))
      .trim().split('\n').map(JSON.parse).filter(row => row.phase === 'family-begin');
    assert.equal(rows[0].kind, 'grok-build', 'selected work is scheduled first');
    assert.ok(rows.length >= 4, 'unused slots start other families without a fixed delay');
    fixture.state.releases.get('grok-build')();
    await fixture.waitStarted(5);
    assert.deepEqual(fixture.state.started, blocking, 'a settled family frees exactly one slot');
    assert.equal(fixture.state.maximum, 4);
  } finally {
    if (router) {
      await fixture.finish(router);
      assert.equal((await router.shutdown()).confirmedEmpty, true);
    }
    await fixture.close();
  }
});

test('a saved agent starts only when its project enables it', async () => {
  for (const [grok, expected] of [['disabled', ['claude-code', 'codex-acp']],
    ['paused', ['claude-code', 'codex-acp']], ['enabled', ['grok-build', 'claude-code', 'codex-acp']]]) {
    const fixture = await startupFixture();
    let router;
    try {
      const projectRoot = await realpath(fixture.dir);
      await writeAgentConfig(projectRoot, { 'grok-build': grok, 'claude-code': 'enabled', 'codex-acp': 'enabled' });
      router = await fixture.create({ projectRoot, startupPriorityKinds: ['grok-build'] });
      await fixture.waitStarted(expected.length);
      await settle(50);
      assert.deepEqual(fixture.state.started, expected, `saved agent ${grok}`);
    } finally {
      if (router) {
        await fixture.finish(router);
        assert.equal((await router.shutdown()).confirmedEmpty, true);
      }
      await fixture.close();
    }
  }
});

test('DeepSeek startup verifies its runtime once before publishing the adapter', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  try {
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'] });
    await fixture.waitRegistered('deepseek');
    assert.equal(fixture.state.deepseekChecks, 1, 'adapter construction owns the startup verification');
    assert.equal(fixture.state.deepseekEager, true, 'the selected agent reuses its startup proof');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('unselected DeepSeek and diagnostic inventory do not eagerly launch discovery', async () => {
  for (const options of [{ startupPriorityKinds: [] },
    { startupPriorityKinds: ['deepseek'], readOnlyDiagnostics: true }]) {
    const fixture = await startupFixture({ deepseekReady: true });
    try {
      const router = await fixture.create(options);
      await fixture.waitRegistered('deepseek');
      assert.equal(fixture.state.deepseekEager, false);
      await fixture.finish(router);
      assert.equal((await router.shutdown()).confirmedEmpty, true);
    } finally { await fixture.close(); }
  }
});

test('a stalled selected family does not hold unselected startup forever', async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create({ startupPriorityKinds: ['grok-build'], startupPriorityGraceMs: 25 });
    await fixture.waitStarted(4);
    assert.equal(fixture.state.started[0], 'grok-build');
    assert.equal(fixture.state.maximum, 4, 'background work shares the global four slots');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('Pi startup shares only its tree scans and independently verifies each provider', async () => {
  const fixture = await startupFixture({ piReady: true });
  try {
    const router = await fixture.create({ startupPriorityKinds: ['pi'] });
    await fixture.waitRegistered('pi');
    assert.equal(fixture.state.piTreeCalls, 2, 'one adapter and one CLI tree scan for the startup cohort');
    assert.equal(new Set(fixture.state.piProofs).size, 5, 'all five provider proofs ran');
    assert.equal(fixture.state.piMaximum, 2, 'provider proofs use bounded concurrency');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('Pi host projection removes ready dynamic providers from unavailable providers', async () => {
  const fixture = await startupFixture({ piReady: true });
  try {
    fixture.state.piReadiness = { eligible: true, modelOptions: [{ id: 'mistral/new-model' }] };
    fixture.state.piProviderOptions = [{ id: 'mistral', eligible: false }, { id: 'other-provider', eligible: false }];
    fixture.state.piConfiguredProviders = ['mistral', 'other-provider'];
    const router = await fixture.create({ startupPriorityKinds: ['pi'] });
    await fixture.waitRegistered('pi');
    const adapter = fixture.state.adapters.find(row => row.kind === 'pi');
    const ready = await adapter.readinessCheck();
    assert.equal(ready.modelOptions[0].id, 'mistral/new-model');
    assert.deepEqual(ready.configuredProviderIds, ['mistral', 'other-provider']);
    assert.deepEqual(ready.availableProviderCatalog.map(row => row.id), ['other-provider']);
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

async function preparePiHostDescriptor(fixture, args = ['--version']) {
  const command = await realpath('/usr/bin/node');
  const digest = createHash('sha256').update(await readFile(command)).digest('hex');
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'pi', command,
    args, cwd: await realpath(fixture.dir), env: { PATH: '/usr/bin:/bin' },
    executableSha256: digest, dependencyClosureDigest: 'c'.repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  fixture.state.piDescriptor = minted.descriptor;
}

test('Pi host registration uses a ready provider after an earlier provider fails', async () => {
  const fixture = await startupFixture({ piHost: true });
  try {
    fixture.state.piFailProviders = ['deepseek'];
    await preparePiHostDescriptor(fixture);
    const router = await fixture.create({ startupPriorityKinds: ['pi'] });
    await fixture.waitRegistered('pi');
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.list().some(route => route.kind === 'pi'));
    assert.equal(fixture.state.piDescriptorProviders[0], 'xiaomi-token-plan-sgp');
    assert.equal(typeof fixture.state.piTransport, 'function');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('Pi host registration recovers after providers become ready on refresh', async () => {
  const fixture = await startupFixture({ piHost: true });
  try {
    fixture.state.piFailAll = true;
    await preparePiHostDescriptor(fixture);
    const router = await fixture.create({ startupPriorityKinds: ['pi'] });
    await fixture.finish(router);
    assert.equal(fixture.state.hostRoutes.list().some(route => route.kind === 'pi'), false);
    fixture.state.piFailAll = false;
    assert.equal((await router.route('refreshAgentModels', { kind: 'pi' })).ok, true);
    assert.equal(fixture.state.hostRoutes.list().filter(route => route.kind === 'pi').length, 1);
    assert.equal(fixture.state.piDescriptorProviders.length, 1);
    const registered = fixture.state.hostRoutes.get('pi-trusted-host');

    assert.equal((await router.route('refreshAgentModels', { kind: 'pi' })).ok, true);
    assert.deepEqual(fixture.state.piDescriptorFresh, [true, true], 'each refresh verifies the host once, and fresh');
    assert.equal(fixture.state.hostRoutes.get('pi-trusted-host'), registered, 'an unchanged runtime keeps its route');

    await preparePiHostDescriptor(fixture, ['--updated']);
    assert.equal((await router.route('refreshAgentModels', { kind: 'pi' })).ok, true);
    const updated = fixture.state.piDescriptor.runtimeDigest;
    assert.notEqual(updated, registered.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('pi-trusted-host').runtimeDigest, updated);

    fixture.state.piDescriptor = null;
    await router.route('refreshAgentModels', { kind: 'pi' });
    assert.deepEqual(fixture.state.hostRoutes.list().filter(route => route.kind === 'pi').map(route => route.runtimeDigest),
      [updated], 'an unproved runtime never replaces or duplicates the route');
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('Pi refresh waits for startup registration instead of repeating it', async () => {
  const fixture = await startupFixture({ piHost: true });
  let release, router, stopped = false;
  try {
    await preparePiHostDescriptor(fixture);
    const blocked = new Promise(resolve => { release = resolve; });
    fixture.state.piDescriptorWait = () => blocked;
    router = await fixture.create({ startupPriorityKinds: ['pi'] });
    await fixture.waitRegistered('pi');
    await fixture.waitForHostCondition(() => fixture.state.piDescriptorProviders?.length === 1);
    const refresh = router.route('refreshAgentModels', { kind: 'pi' });
    await turn();
    assert.equal(fixture.state.piDescriptorProviders.length, 1);
    const duringStartup = await refresh;
    assert.equal(duringStartup.ok, false);
    assert.match(duringStartup.error, /still starting/);
    release();
    await fixture.finish(router);
    assert.equal((await router.route('refreshAgentModels', { kind: 'pi' })).ok, true);
    assert.equal(fixture.state.hostRoutes.list().filter(route => route.kind === 'pi').length, 1);
    assert.deepEqual(fixture.state.piDescriptorFresh, [false, true],
      'the refused refresh verified nothing; the later one verified once');
    assert.equal((await router.shutdown()).confirmedEmpty, true);
    stopped = true;
  } finally {
    release?.();
    if (router && !stopped) { await fixture.finish(router); await router.shutdown(); }
    await fixture.close();
  }
});

test('startup timing records actual registration and the matching rendered council', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  try {
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'], startupStartedAt: Date.now() - 100 });
    await fixture.waitRegistered('deepseek');
    await router.route('eligibleAgents', {});
    assert.equal((await router.route('recordCouncilStartupReady', { kinds: ['pi'] })).ok, false);
    assert.equal((await router.route('recordCouncilStartupReady', { kinds: ['deepseek'] })).ok, true);
    const rows = (await readFile(path.join(fixture.dir, 'council-startup-timings.jsonl'), 'utf8'))
      .trim().split('\n').map(JSON.parse);
    assert.ok(rows.some(row => row.phase === 'family-begin' && row.kind === 'deepseek'));
    assert.ok(rows.some(row => row.phase === 'family-registered' && row.kind === 'deepseek'));
    assert.ok(rows.some(row => row.phase === 'agent-ready' && row.kind === 'deepseek'));
    assert.ok(rows.some(row => row.phase === 'council-ready' && row.elapsedMs >= 100));
    assert.ok(rows.every(row => !Object.hasOwn(row, 'modelId') && !Object.hasOwn(row, 'threadId')));
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('startup timing records a restored ready council without an initial priority selection', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  try {
    const router = await fixture.create({ startupPriorityKinds: [], startupStartedAt: Date.now() - 100 });
    await fixture.waitRegistered('deepseek');
    await router.route('eligibleAgents', {});
    assert.equal((await router.route('recordCouncilStartupReady', { kinds: ['pi'] })).ok, false);
    assert.equal((await router.route('recordCouncilStartupReady', { kinds: ['deepseek'] })).ok, true);
    const rows = (await readFile(path.join(fixture.dir, 'council-startup-timings.jsonl'), 'utf8'))
      .trim().split('\n').map(JSON.parse);
    assert.ok(rows.some(row => row.phase === 'council-ready'));
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('DeepSeek startup stays unavailable when adapter verification fails', async () => {
  const fixture = await startupFixture({ deepseekReady: false });
  try {
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'] });
    await fixture.finish(router);
    assert.equal(fixture.state.deepseekChecks, 1);
    assert.equal(fixture.state.registrations.includes('deepseek'), false);
    const agent = (await router.route('eligibleAgents', {})).json.agents.find(row => row.kind === 'deepseek');
    assert.equal(agent.eligible, false);
    assert.match(agent.reason, /runtime.*unavailable|could not be verified/i);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('retrying one failed agent creates its adapter once the underlying runtime recovers', async () => {
  const fixture = await startupFixture({ deepseekReady: false });
  try {
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'] });
    await fixture.finish(router);
    assert.equal(fixture.state.registrations.includes('deepseek'), false);
    fixture.state.deepseekAvailable = true;
    const retry = await router.route('eligibleAgents', { kind: 'deepseek', retry: true });
    assert.equal(retry.ok, true);
    assert.equal(retry.json.agents.find(row => row.kind === 'deepseek').eligible, true);
    assert.equal(fixture.state.registrations.filter(kind => kind === 'deepseek').length, 1);
    assert.equal(fixture.state.deepseekChecks, 2);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('shutdown waits for owned startup checks and does not register after draining begins', async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create();
    await fixture.waitStarted(4);
    let done = false;
    const shutdown = router.shutdown().then(value => { done = true; return value; });
    await turn();
    assert.equal(done, false);
    await fixture.finish(router);
    assert.equal((await shutdown).confirmedEmpty, true);
    assert.equal(fixture.state.registrations.length, 0);
  } finally { await fixture.close(); }
});

test('a startup check past the shutdown deadline remains explicitly unconfirmed', async () => {
  const fixture = await startupFixture();
  try {
    const router = await fixture.create();
    await fixture.waitStarted(4);
    const timed = await router.shutdown({ deadlineMs: 20 });
    assert.equal(timed.confirmedEmpty, false);
    assert.match(timed.reason, /startup checks are still running/);
    await fixture.finish(router);
    assert.equal((await router.shutdown({ deadlineMs: 1000 })).confirmedEmpty, true);
    assert.equal(fixture.state.registrations.length, 0);
  } finally { await fixture.close(); }
});

// Exercise the router-owned callback, the real retained-runtime launcher and
// its shared workspace registry with a provider-free process.
test("router trusted-host callback shares workspace reservations and checks exact targets", async () => {
  const fixture = await startupFixture({ codexReady: true });
  const started = [];
  try {
    const root = await realpath(fixture.dir), command = path.join(root, "fixture-node");
    const gate = path.join(root, 'host-scope-gate');
    const compiled = spawnSync('cc', ['-std=c11', '-O2', '-static',
      fileURLToPath(new URL('./host-scope-gate/gate.c', import.meta.url)), '-o', gate], { encoding: 'utf8', timeout: 15000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    await chmod(gate, 0o555);
    await copyFile('/usr/bin/node', command); await chmod(command, 0o755);
    await symlink(new URL('./host-trusted-host-launch.mjs', import.meta.url).pathname,
      path.join(root, 'host-trusted-host-launch.mjs'));
    const workspaceA = path.join(root, 'tmp/worktrees/workspace-a'), workspaceB = path.join(root, 'tmp/worktrees/workspace-b'),
      workspaceC = path.join(root, 'tmp/worktrees/workspace-c'), workspaceD = path.join(root, 'tmp/worktrees/workspace-d');
    await mkdir(workspaceA, { recursive: true }); await mkdir(workspaceB); await mkdir(workspaceC); await mkdir(workspaceD);
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'codex-acp', command,
      args: ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'],
      cwd: root, env: { PATH: '/usr/bin:/bin' }, executableSha256: digest,
      dependencyClosureDigest: 'a'.repeat(64) });
    assert.equal(minted.ok, true, minted.reason);
    const routes = createTrustedHostRoutes();
    const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
    assert.equal(registered.ok, true, registered.reason);
    const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const config = { kind: 'codex-acp', modelId: 'fixture-model', effortId: 'high' };
    const select = turnId => {
      const result = createTrustedHostSelection({ currentGrant: () => ({ active: true, taskId: 'task', turnId,
        ownerEpoch: 1, agentConfigs: [config] }), route: registered.route, agentConfig: config,
        osUid: process.getuid(), bootId });
      assert.equal(result.ok, true, result.reason); return result.selection;
    };
    const coreDir = path.resolve(new URL('../../scripts/acp', import.meta.url).pathname);
    const router = await fixture.create({ trustedHostRoutes: routes, coreDir });
    await fixture.waitStarted(4); await fixture.finish(router);
    const launch = (childId, rootPath, assertTargetCurrent = () => {}, diagnostics = null) => fixture.state.codexTransport({
      childId, trustedHost: { selection: select('turn-' + childId) },
      projectRoot: root, worktree: { path: rootPath, sourcePath: root, lifecycleState: 'active',
        creatorChildId: path.basename(rootPath) },
      workspaceClaim: { targetMode: 'isolated-worktree', root: rootPath }, assertTargetCurrent, diagnostics });
    const diagnostics = Object.freeze({ request() {}, close() {} });
    const replaced = await fixture.state.codexTransport({ childId: 'host-replaced-workspace',
      trustedHost: { selection: select('turn-host-replaced'), expectedWorkspaceIdentity: '0:0' },
      workspaceClaim: { targetMode: 'read-only', root: workspaceC }, assertTargetCurrent: () => {} });
    assert.equal(replaced.ok, false);
    assert.equal(replaced.reason, 'workspace-identity-changed');
    const first = await launch('host-a', workspaceA, () => {}, diagnostics); started.push(first);
    assert.equal(first.ok, true, first.reason);
    assert.equal(fixture.state.hostMcpRequests[0].diagnostics, diagnostics);
    assert.equal(fixture.state.hostMcpRequests[0].route, 'codex-acp');
    assert.equal(fixture.state.hostMcpRequests[0].workspaceClaim.root, workspaceA);
    const overlap = await launch('host-overlap', workspaceA);
    assert.equal(overlap.ok, false); assert.equal(overlap.reason, 'concurrency-refused');
    const other = await launch('host-b', workspaceB); started.push(other);
    assert.equal(other.ok, true, other.reason);
    assert.equal(other.hostWideNonOverlapProven, false);
    let current = true, prepared = false, cleaned = false;
    const revokedDuringPreparation = await fixture.state.codexTransport({ childId: 'host-preparation',
      trustedHost: { selection: select('turn-host-preparation') }, projectRoot: root,
      worktree: { path: workspaceD, sourcePath: root, lifecycleState: 'active', creatorChildId: 'workspace-d' },
      workspaceClaim: { targetMode: 'isolated-worktree', root: workspaceD },
      assertTargetCurrent: () => { if (!current) throw Error('target changed'); },
      prepareLaunch: async () => { prepared = true; current = false; },
      cleanupLaunch: async ({ evidence }) => { cleaned = evidence.executionPossible === false; },
    });
    assert.equal(revokedDuringPreparation.ok, false);
    assert.equal(prepared, true);
    assert.equal(cleaned, true, 'router forwards the pre-spawn cleanup callback');
    const checkout = await fixture.state.codexTransport({ childId: 'host-checkout',
      trustedHost: { selection: select('turn-host-checkout') },
      workspaceClaim: { targetMode: 'current-branch', root }, assertTargetCurrent: () => {} });
    started.push(checkout);
    assert.equal(checkout.ok, true, checkout.reason);
    assert.equal(checkout.coexisting.length, 2);
    const stale = await launch('host-stale', workspaceC, () => { throw Error('target changed'); });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'isolated-copy-unverified');
    const retry = await launch('host-retry', workspaceC); started.push(retry);
    assert.equal(retry.ok, true, 'a refused pre-spawn check releases its reservation');
    const invalid = await launch('host-invalid', path.join(root, 'missing'));
    assert.equal(invalid.reason, 'workspace-claim-not-canonical');
    for (const item of started.splice(0)) if (item?.ok) { item.transport.close(); await item.transport.reap(); }
    assert.equal(fixture.state.trustedHostOwnedGroupsEmpty(), true);
    fixture.state.mcpCleanupRace = true; fixture.state.mcpCleanupReady = false;
    const held = await launch('host-mcp-startup-held', workspaceA);
    assert.equal(held.reason, 'trusted-host-mcp-cleanup-unconfirmed');
    assert.equal(fixture.state.trustedHostOwnedGroupsEmpty(), false, 'an unconfirmed broker keeps the host lease');
    fixture.state.mcpCleanupReady = true;
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline && !fixture.state.trustedHostOwnedGroupsEmpty())
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(fixture.state.trustedHostOwnedGroupsEmpty(), true, 'the retained broker and exact scope can both retire');
    assert.equal(fixture.state.recoveredMcpChild, 'host-mcp-startup-held');
    await router.shutdown();
  } finally {
    for (const item of started) if (item?.ok) { item.transport.close(); await item.transport.reap(); }
    await fixture.close();
  }
});

test('router registers a verified harness host route progressively and ignores a wrong-kind descriptor', async () => {
  for (const descriptorKind of ['qwen-code', 'mcode']) {
    const fixture = await startupFixture({ qwenReady: true });
    try {
      const command = await realpath('/usr/bin/node');
      const digest = createHash('sha256').update(await readFile(command)).digest('hex');
      const minted = mintTrustedHostRuntimeDescriptor({ agentKind: descriptorKind, command,
        args: ['--version'], cwd: await realpath(fixture.dir), env: { PATH: '/usr/bin:/bin' },
        executableSha256: digest, dependencyClosureDigest: 'b'.repeat(64) });
      assert.equal(minted.ok, true, minted.reason); fixture.state.qwenDescriptor = minted.descriptor;
      const router = await fixture.create({ startupPriorityKinds: ['qwen-code'] });
      await fixture.waitStarted(1);
      fixture.state.releases.get('qwen-code')();
      await fixture.waitRegistered('qwen-code');
      assert.equal((await router.route('eligibleAgents', {})).json.startupPending, true,
        'adapter is published while the separate host route is still checking');
      await fixture.waitForHostCondition(() => fixture.state.qwenDescriptorRead === true &&
        (descriptorKind !== 'qwen-code' || fixture.state.hostRoutes.list().length === 1));
      const routes = await router.route('trustedHostRoutes', {});
      assert.equal(routes.ok, true);
      assert.equal(routes.json.routes.length, descriptorKind === 'qwen-code' ? 1 : 0);
      if (descriptorKind === 'qwen-code') assert.equal(routes.json.routes[0].kind, 'qwen-code');
      assert.equal(typeof fixture.state.qwenTransport, 'function');
      await fixture.finish(router);
      assert.equal((await router.shutdown()).confirmedEmpty, true);
    } finally { await fixture.close(); }
  }
});

test('router connects the Grok adapter and its verified host route', async () => {
  const fixture = await startupFixture({ grokReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'grok-build', command,
      args: ['--version'], cwd: await realpath(fixture.dir), env: { PATH: '/usr/bin:/bin' },
      executableSha256: digest, dependencyClosureDigest: 'c'.repeat(64) });
    assert.equal(minted.ok, true, minted.reason); fixture.state.grokDescriptor = minted.descriptor;
    const router = await fixture.create({ startupPriorityKinds: ['grok-build'] });
    await fixture.waitStarted(1);
    fixture.state.releases.get('grok-build')();
    await fixture.waitRegistered('grok-build');
    await fixture.waitForHostCondition(() => fixture.state.grokDescriptorRead === true && fixture.state.hostRoutes.list().length === 1);
    const routes = await router.route('trustedHostRoutes', {});
    assert.equal(routes.json.routes[0].kind, 'grok-build');
    assert.equal(typeof fixture.state.grokTransport, 'function');
    assert.equal(typeof fixture.state.grokHostProof, 'function');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('refreshing trusted-host routes recovers Grok after startup and retains the old route record', async () => {
  const fixture = await startupFixture({ grokReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const identity = { agentKind: 'grok-build', command, args: ['--old'], cwd: await realpath(fixture.dir),
      env: { PATH: '/usr/bin:/bin' }, executableSha256: digest, dependencyClosureDigest: 'c'.repeat(64) };
    const oldResult = mintTrustedHostRuntimeDescriptor(identity);
    assert.equal(oldResult.ok, true, oldResult.reason);
    const old = oldResult.descriptor;
    const updated = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--new'] }).descriptor;
    const router = await fixture.create({ startupPriorityKinds: ['grok-build'] });
    await fixture.waitStarted(1);
    fixture.state.releases.get('grok-build')();
    await fixture.waitRegistered('grok-build');
    await fixture.waitForHostCondition(() => fixture.state.grokDescriptorRead === true);
    assert.equal(fixture.state.hostRoutes.get('grok-build-trusted-host'), null);

    fixture.state.grokDescriptor = old;
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('grok-build-trusted-host').runtimeDigest, old.runtimeDigest);
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.list().filter(route => route.kind === 'grok-build').length, 1);

    fixture.state.grokDescriptor = updated;
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('grok-build-trusted-host').runtimeDigest, updated.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('grok-build-trusted-host', old.runtimeDigest).runtimeDigest, old.runtimeDigest);
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('refreshing Qwen models and trusted-host routes recovers and replaces its identity before a grant', async () => {
  const fixture = await startupFixture({ qwenReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const identity = { agentKind: 'qwen-code', command, args: ['--old'], cwd: await realpath(fixture.dir),
      env: { PATH: '/usr/bin:/bin' }, executableSha256: digest, dependencyClosureDigest: 'b'.repeat(64) };
    const old = mintTrustedHostRuntimeDescriptor(identity).descriptor;
    const updated = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--new'] }).descriptor;
    const newest = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--newest'] }).descriptor;
    const router = await fixture.create({ startupPriorityKinds: ['qwen-code'] });
    await fixture.waitStarted(1);
    fixture.state.releases.get('qwen-code')();
    await fixture.waitRegistered('qwen-code');
    await fixture.waitForHostCondition(() => fixture.state.qwenDescriptorRead === true);
    assert.equal(fixture.state.hostRoutes.get('qwen-code-trusted-host'), null);

    fixture.state.qwenDescriptor = old;
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('qwen-code-trusted-host')?.runtimeDigest, old.runtimeDigest);
    fixture.state.qwenDescriptor = updated;
    assert.equal((await router.route('refreshAgentModels', { kind: 'qwen-code' })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('qwen-code-trusted-host').runtimeDigest, updated.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('qwen-code-trusted-host', old.runtimeDigest).runtimeDigest, old.runtimeDigest);
    fixture.state.qwenDescriptor = newest;
    const result = await router.route('prepareGrant', { agentKinds: ['qwen-code'], trustedHosts: [{
      agentKind: 'qwen-code', modelId: 'fixture-model', effortId: 'max',
      accessMode: 'trusted-full-host', routeId: 'qwen-code-trusted-host',
    }] });
    assert.equal(result.ok, true);
    assert.equal(fixture.state.preparedQwenDigest, newest.runtimeDigest);
    fixture.state.qwenDescriptor = null;
    fixture.state.preparedQwenDigest = null;
    const unavailable = await router.route('prepareGrant', { agentKinds: ['qwen-code'], trustedHosts: [{
      agentKind: 'qwen-code', modelId: 'fixture-model', effortId: 'max',
      accessMode: 'trusted-full-host', routeId: 'qwen-code-trusted-host',
    }] });
    assert.equal(unavailable.ok, false);
    assert.equal(fixture.state.preparedQwenDigest, null);
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('router connects Vibe trusted-host transport and refreshes its identity before a grant', async () => {
  const fixture = await startupFixture({ vibeReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const identity = { agentKind: 'vibe', command, args: ['--old'], cwd: await realpath(fixture.dir),
      env: { PATH: '/usr/bin:/bin' }, executableSha256: digest, dependencyClosureDigest: 'a'.repeat(64) };
    const old = mintTrustedHostRuntimeDescriptor(identity).descriptor;
    const updated = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--new'] }).descriptor;
    fixture.state.vibeDescriptor = old;
    const router = await fixture.create({ startupPriorityKinds: ['vibe'] });
    await fixture.waitRegistered('vibe');
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.get('vibe-trusted-host')?.runtimeDigest === old.runtimeDigest);
    assert.equal(typeof fixture.state.vibeTransport, 'function');
    assert.ok(fixture.state.vibeAdapterTrustedRuntime, 'the adapter receives the trusted runtime');
    fixture.state.vibeDescriptor = updated;
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('vibe-trusted-host').runtimeDigest, updated.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('vibe-trusted-host', old.runtimeDigest).runtimeDigest, old.runtimeDigest);
    const result = await router.route('prepareGrant', { agentKinds: ['vibe'], trustedHosts: [{
      agentKind: 'vibe', modelId: 'fixture-model', effortId: 'max',
      accessMode: 'trusted-full-host', routeId: 'vibe-trusted-host',
    }] });
    assert.equal(result.ok, true);
    assert.equal(fixture.state.preparedVibeDigest, updated.runtimeDigest);
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('router connects the Muse adapter and its verified host route', async () => {
  const fixture = await startupFixture({ museReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'muse', command,
      args: ['--version'], cwd: await realpath(fixture.dir), env: { PATH: '/usr/bin:/bin' },
      executableSha256: digest, dependencyClosureDigest: 'f'.repeat(64) });
    assert.equal(minted.ok, true, minted.reason); fixture.state.museDescriptor = minted.descriptor;
    const router = await fixture.create({ startupPriorityKinds: ['muse'] });
    await fixture.waitForHostCondition(() => fixture.state.releases.has('muse'));
    fixture.state.releases.get('muse')();
    await fixture.waitRegistered('muse');
    await fixture.waitForHostCondition(() => fixture.state.museDescriptorRead === true && fixture.state.hostRoutes.list().length === 1);
    const routes = await router.route('trustedHostRoutes', {});
    assert.equal(routes.json.routes[0].kind, 'muse');
    assert.equal(typeof fixture.state.museTransport, 'function');
    assert.equal(typeof fixture.state.museHostProof, 'function');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('refreshing DeepSeek models replaces its registered trusted-host identity', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const identity = { agentKind: 'deepseek', command, args: ['--old'], cwd: await realpath(fixture.dir),
      env: { PATH: '/usr/bin:/bin' }, executableSha256: digest, dependencyClosureDigest: 'd'.repeat(64) };
    const old = mintTrustedHostRuntimeDescriptor(identity).descriptor;
    const updated = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--new'] }).descriptor;
    fixture.state.deepseekDescriptor = old;
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'] });
    await fixture.waitRegistered('deepseek');
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.get('deepseek-trusted-host')?.runtimeDigest === old.runtimeDigest);
    fixture.state.deepseekDescriptor = updated;
    const refreshed = await router.route('refreshAgentModels', { kind: 'deepseek' });
    assert.equal(refreshed.ok, true);
    assert.equal(fixture.state.hostRoutes.get('deepseek-trusted-host').runtimeDigest, updated.runtimeDigest);
    assert.ok(refreshed.json.trustedHostRoutesRevision > 0);
    assert.equal(fixture.state.deepseekDescriptorFresh[0], false, 'startup may use the proof it just ran');
    assert.equal(fixture.state.deepseekDescriptorFresh.at(-1), true, 'an explicit refresh verifies again');
    const newest = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--newest'] }).descriptor;
    fixture.state.deepseekDescriptor = newest;
    fixture.state.deepseekLaunchDrifted = true;
    await router.route('trustedHostRoutes', { refresh: true });
    assert.equal(fixture.state.hostRoutes.get('deepseek-trusted-host').runtimeDigest, updated.runtimeDigest,
      'a launch that changed after it was observed is never registered');
    fixture.state.deepseekLaunchDrifted = false;
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('deepseek-trusted-host').runtimeDigest, newest.runtimeDigest);
    fixture.state.deepseekDescriptor = old;
    assert.equal((await router.route('eligibleAgents', { kind: 'deepseek', retry: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('deepseek-trusted-host').runtimeDigest, old.runtimeDigest);
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('preparing a DeepSeek trusted-host selection refreshes its route before binding the grant', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const identity = { agentKind: 'deepseek', command, args: ['--old'], cwd: await realpath(fixture.dir),
      env: { PATH: '/usr/bin:/bin' }, executableSha256: digest, dependencyClosureDigest: 'd'.repeat(64) };
    const old = mintTrustedHostRuntimeDescriptor(identity).descriptor;
    const updated = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--new-profile'] }).descriptor;
    fixture.state.deepseekDescriptor = old;
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'] });
    await fixture.waitRegistered('deepseek');
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.get('deepseek-trusted-host')?.runtimeDigest === old.runtimeDigest);
    fixture.state.deepseekDescriptor = updated;
    const result = await router.route('prepareGrant', { agentKinds: ['deepseek'], trustedHosts: [{
      agentKind: 'deepseek', modelId: 'fixture-model', effortId: 'max',
      accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host',
    }] });
    assert.equal(result.ok, true);
    assert.equal(fixture.state.preparedDeepseekDigest, updated.runtimeDigest);
    fixture.state.deepseekDescriptor = old;
    const legacy = await router.route('prepareGrant', { agentKinds: ['deepseek'], trustedHost: {
      accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host',
    } });
    assert.equal(legacy.ok, true);
    assert.equal(fixture.state.preparedDeepseekDigest, old.runtimeDigest);
    fixture.state.preparedDeepseekDigest = null;
    fixture.state.deepseekDescriptor = null;
    const unavailable = await router.route('prepareGrant', { agentKinds: ['deepseek'], trustedHosts: [{
      agentKind: 'deepseek', modelId: 'fixture-model', effortId: 'max',
      accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host',
    }] });
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.error, /could not be refreshed/);
    assert.equal(fixture.state.preparedDeepseekDigest, null, 'the stale route is never bound on refresh failure');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('concurrent DeepSeek grant preparations share one route refresh', async () => {
  const fixture = await startupFixture({ deepseekReady: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const identity = { agentKind: 'deepseek', command, args: ['--fixture'], cwd: await realpath(fixture.dir),
      env: { PATH: '/usr/bin:/bin' }, executableSha256: digest, dependencyClosureDigest: 'd'.repeat(64) };
    const descriptor = mintTrustedHostRuntimeDescriptor(identity).descriptor;
    const updated = mintTrustedHostRuntimeDescriptor({ ...identity, args: ['--new-profile'] }).descriptor;
    fixture.state.deepseekDescriptor = descriptor;
    const router = await fixture.create({ startupPriorityKinds: ['deepseek'] });
    await fixture.waitRegistered('deepseek');
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.get('deepseek-trusted-host')?.runtimeDigest === descriptor.runtimeDigest);
    await fixture.finish(router);
    let release;
    fixture.state.deepseekDescriptorWait = () => new Promise(resolve => { release = resolve; });
    const baseline = fixture.state.deepseekDescriptorReads;
    const request = { agentKinds: ['deepseek'], trustedHosts: [{ agentKind: 'deepseek',
      modelId: 'fixture-model', effortId: 'max', accessMode: 'trusted-full-host',
      routeId: 'deepseek-trusted-host' }] };
    assert.equal((await router.route('prepareGrant', request)).ok, true);
    assert.equal(fixture.state.deepseekDescriptorReads, baseline, 'an unchanged launch keeps its verified route');

    fixture.state.deepseekDescriptor = updated;
    const first = router.route('prepareGrant', request);
    const second = router.route('prepareGrant', request);
    await fixture.waitForHostCondition(() => typeof release === 'function');
    release();
    const results = await Promise.all([first, second]);
    assert.ok(results.every(result => result.ok === true));
    assert.equal(fixture.state.deepseekDescriptorReads - baseline, 1);
    assert.equal(fixture.state.preparedDeepseekDigest, updated.runtimeDigest);
    fixture.state.deepseekDescriptorWait = null;
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('router publishes Claude before registering its separately checked host route', async () => {
  const fixture = await startupFixture({ claudeHost: true });
  try {
    const command = await realpath('/usr/bin/node');
    const digest = createHash('sha256').update(await readFile(command)).digest('hex');
    const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'claude-code', command,
      args: ['--version'], cwd: await realpath(fixture.dir), env: { PATH: '/usr/bin:/bin' },
      executableSha256: digest, dependencyClosureDigest: 'd'.repeat(64) });
    assert.equal(minted.ok, true, minted.reason);
    fixture.state.claudeDescriptor = minted.descriptor;
    let releaseDescriptor;
    fixture.state.claudeDescriptorWait = () => new Promise(resolve => { releaseDescriptor = resolve; });
    const router = await fixture.create({ startupPriorityKinds: ['claude-code'] });
    await fixture.waitStarted(4);
    fixture.state.releases.get('claude-code')();
    await fixture.waitRegistered('claude-code');
    await fixture.waitForHostCondition(() => typeof releaseDescriptor === 'function');
    const before = (await router.route('eligibleAgents', {})).json;
    assert.equal(before.startupPending, true);
    assert.equal((await router.route('trustedHostRoutes', {})).json.routes.length, 0);
    releaseDescriptor();
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.list().length === 1);
    await turn();
    const after = (await router.route('eligibleAgents', {})).json;
    assert.ok(after.trustedHostRoutesRevision > before.trustedHostRoutesRevision,
      'a route registration advances the revision even while another family is starting');
    const routes = await router.route('trustedHostRoutes', {});
    assert.equal(routes.json.routes[0].kind, 'claude-code');
    assert.equal(typeof fixture.state.claudeTransport, 'function');
    await fixture.finish(router);
    assert.equal((await router.shutdown()).confirmedEmpty, true);
  } finally { await fixture.close(); }
});

test('production router refreshes a stale Codex trusted-host route when owner-panel resume sends current revisions', async () => {
  const fixture = await startupFixture({ codexReady: true, codexHost: true, realHostService: true });
  let router;
  try {
    const dir = await realpath(fixture.dir);
    const stateDir = path.join(dir, 'state');
    const projectDir = path.join(dir, 'project');
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, 'adapter.js'),
      'process.stdin.on("end", () => process.exit(0));\nprocess.stdin.resume();\n');
    await writeFile(path.join(dir, 'host-trusted-host-launch.mjs'),
      `export * from ${JSON.stringify(new URL('./host-trusted-host-launch.mjs', import.meta.url).href)};\n`);
    const gateSource = fileURLToPath(new URL('./host-scope-gate/gate.c', import.meta.url));
    const gateTarget = path.join(dir, 'host-scope-gate');
    const builtGate = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
      '-static', gateSource, '-o', gateTarget], { encoding: 'utf8' });
    assert.equal(builtGate.status, 0, builtGate.stderr || builtGate.error?.message);
    await chmod(gateTarget, 0o555);
    const nodePath = await realpath(process.execPath);
    const nodeDigest = createHash('sha256').update(await readFile(nodePath)).digest('hex');
    const oldRev = 'a'.repeat(64);
    const newRev = 'b'.repeat(64);
    const models = [{ id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', effortOptions: [{ id: 'high', label: 'High' }] }];
    const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
    const makeDescriptor = (cliTag, rev) => createCodexTrustedHostRuntimeDescriptor({
      proof: {
        prerequisitesVerified: true, sourceDigest: '1'.repeat(64),
        systemIdentityDigest: createHash('sha256').update(cliTag).digest('hex'),
        runtimeRevision: rev, adapterVersion: '1.0.0', cliVersion: cliTag,
        nodeVersion: process.version, nodeSha256: nodeDigest,
      },
      files: {
        root: projectDir, node: nodePath, adapter: path.join(projectDir, 'adapter.js'),
        codex: path.join(projectDir, `codex-${cliTag}`),
        adapterSha256: '2'.repeat(64),
        cliSha256: createHash('sha256').update(`cli-${cliTag}`).digest('hex'),
      },
      home: dir,
      systemEnv: { PATH: '/usr/bin:/bin' },
    });
    const descriptorA = makeDescriptor('0.1.0', oldRev);
    const descriptorB = makeDescriptor('0.2.0', newRev);
    const descriptorC = makeDescriptor('0.3.0', newRev);
    const descriptorD = makeDescriptor('0.4.0', newRev);
    assert.ok(descriptorA && descriptorB && descriptorC && descriptorD);

    const store = createJournalChildTaskStore({ rootDir: stateDir });
    const workspaceIdentity = trustedWorkspaceIdentity(projectDir);
    const priorOldRev = await store.create({
      parentTaskId: 'codex-upgrade-parent', agentKind: 'codex-acp', targetMode: 'read-only',
      accessMode: 'trusted-full-host', trustedHostRouteId: 'codex-acp-trusted-host',
      target: '/workspace', projectRoot: projectDir, trustedWorkspaceIdentity: workspaceIdentity,
      modelId: 'gpt-5.4-mini', effortId: 'high', catalogRevision, runtimeRevision: oldRev,
      actor: 'user', text: 'saved before upgrade',
    });
    await store.setBinding({ childId: priorOldRev.childId, sessionId: 'sess-old-rev',
      connectionId: 'conn-old-rev', provider: 'codex-acp', model: 'gpt-5.4-mini' });
    await store.setStatus({ childId: priorOldRev.childId, status: 'failed' });

    const priorCurrentRev = await store.create({
      parentTaskId: 'codex-upgrade-parent', agentKind: 'codex-acp', targetMode: 'read-only',
      accessMode: 'trusted-full-host', trustedHostRouteId: 'codex-acp-trusted-host',
      target: '/workspace', projectRoot: projectDir, trustedWorkspaceIdentity: workspaceIdentity,
      modelId: 'gpt-5.4-mini', effortId: 'high', catalogRevision, runtimeRevision: newRev,
      actor: 'user', text: 'saved at current revision',
    });
    await store.setBinding({ childId: priorCurrentRev.childId, sessionId: 'sess-cur-rev',
      connectionId: 'conn-cur-rev', provider: 'codex-acp', model: 'gpt-5.4-mini' });
    await store.setStatus({ childId: priorCurrentRev.childId, status: 'failed' });

    fixture.state.codexDescriptor = descriptorA;
    fixture.state.codexReadiness = {
      eligible: true, status: 'ready', runtimeRevision: oldRev, catalogRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    };
    router = await fixture.create({
      coreDir: fileURLToPath(new URL('../../scripts/acp', import.meta.url)),
      rootDir: stateDir,
      startupPriorityKinds: ['codex-acp'],
      env: { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') },
      readAcpControlState: () => ({ enabled: true, generation: 1 }),
    });
    await fixture.finish(router);
    await fixture.waitForHostCondition(() => fixture.state.hostRoutes.get('codex-acp-trusted-host')?.runtimeDigest === descriptorA.runtimeDigest);

    // Upgrade the installed Codex runtime while the registered route remains on descriptorA,
    // and send current request runtimeRevision (masking runtimeChanged on the request alone).
    fixture.state.codexDescriptorCalls = [];
    let liveDescriptor1 = descriptorA;
    fixture.state.codexDescriptor = ({ fresh }) => {
      if (fresh) liveDescriptor1 = descriptorB;
      return liveDescriptor1;
    };
    fixture.state.codexReadiness = {
      eligible: true, status: 'ready', runtimeRevision: newRev, catalogRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    };
    const currentAgentConfig = {
      kind: 'codex-acp', modelId: 'gpt-5.4-mini', effortId: 'high',
      catalogRevision, runtimeRevision: newRev,
    };
    const req1 = {
      conversationId: 'codex-upgrade-parent', projectRoot: projectDir,
      agentKind: 'codex-acp', agentConfig: currentAgentConfig,
      targetMode: 'read-only', resumeChildId: priorOldRev.childId, message: '',
    };
    const direct1 = await router.route('commitOwnerDirectSend', req1);
    assert.equal(direct1.ok, true, direct1.error);
    const send1 = await router.route('send', { ...req1, ownerDirectToken: direct1.json.ownerDirectToken });
    assert.equal(send1.ok, true, send1.error);
    assert.equal(fixture.state.codexResumes[0].runtimeDigest, descriptorB.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host').runtimeDigest, descriptorB.runtimeDigest);
    assert.ok(fixture.state.codexDescriptorCalls.includes(true));
    const cancel1 = await router.route('cancel', { conversationId: 'codex-upgrade-parent', childId: priorOldRev.childId });
    assert.equal(cancel1.ok, true, cancel1.error);

    // When both saved prior.runtimeRevision and current request runtimeRevision match readiness,
    // production isTrustedHostRouteCurrent detects the stale route digest and triggers refresh.
    fixture.state.codexDescriptor = descriptorA;
    assert.equal((await router.route('trustedHostRoutes', { refresh: true })).ok, true);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host').runtimeDigest, descriptorA.runtimeDigest);
    fixture.state.codexDescriptorCalls = [];
    let liveDescriptor2 = descriptorA;
    fixture.state.codexDescriptor = ({ fresh }) => {
      if (fresh) liveDescriptor2 = descriptorC;
      return liveDescriptor2;
    };
    const req2 = {
      conversationId: 'codex-upgrade-parent', projectRoot: projectDir,
      agentKind: 'codex-acp', agentConfig: currentAgentConfig,
      targetMode: 'read-only', resumeChildId: priorCurrentRev.childId, message: '',
    };
    const direct2 = await router.route('commitOwnerDirectSend', req2);
    assert.equal(direct2.ok, true, direct2.error);
    const send2 = await router.route('send', { ...req2, ownerDirectToken: direct2.json.ownerDirectToken });
    assert.equal(send2.ok, true, send2.error);
    assert.equal(fixture.state.codexResumes[1].runtimeDigest, descriptorC.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host').runtimeDigest, descriptorC.runtimeDigest);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host', descriptorA.runtimeDigest).runtimeDigest, descriptorA.runtimeDigest);
    assert.ok(fixture.state.codexDescriptorCalls.includes(true));

    // Refreshing models on the router also refreshes the Codex trusted-host route via refreshTrustedHostRouteForKind.
    fixture.state.codexDescriptor = descriptorD;
    const modelRefresh = await router.route('refreshAgentModels', { kind: 'codex-acp' });
    assert.equal(modelRefresh.ok, true, modelRefresh.error);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host').runtimeDigest, descriptorD.runtimeDigest);
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

// Real child-task host service: first-check readiness and catalog
// materialization run through the production inventory path, not a stub host.
async function openCodeHostFixture() {
  const fixture = await startupFixture({ opencodeDynamic: true, opencodeDiscovery: true,
    realHostService: true });
  return { fixture, projectA: await realpath(fixture.dir) };
}

async function writeAgentConfig(root, agents) {
  await mkdir(path.join(root, '.codex-council'), { recursive: true });
  await writeFile(path.join(root, '.codex-council', 'agents.json'),
    JSON.stringify({ schemaVersion: 1, agents }));
}

const openCodeRow = result => result?.json?.agents?.find(row => row.kind === 'opencode');
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
const hostEnv = root => ({ HOME: root, XDG_CONFIG_HOME: path.join(root, '.config') });

test('OpenCode first inventory materializes a disjoint project catalog from live registration metadata', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    const catalog = new Map([[projectA, [{ id: 'provider-a/model-a', label: 'Model A' }]],
      [projectB, [{ id: 'provider-b/model-b', label: 'Model B' }]]]);
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA),
      loadOpenCodeModels: async ({ projectRoot }) => catalog.get(projectRoot) ?? [] });
    await fixture.finish(router);
    fixture.state.opencodeDiscoverCalls.length = 0;

    const first = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    assert.equal(first.ok, true, first.error);
    const row = openCodeRow(first);
    assert.ok(row, 'inventory reports the OpenCode row');
    assert.equal(row.eligible, true, row.reason);
    assert.deepEqual(row.modelOptions.map(model => model.id), ['provider-b/model-b'],
      'the first check exposes the project route, not the startup route');
    const bootstrap = fixture.state.opencodeDiscoverCalls;
    assert.ok(bootstrap.length > 0, 'the first check bootstraps the missing catalog');
    assert.equal(bootstrap.every(call => call.projectRoot === projectB), true,
      'bootstrap discovery runs against the requested project');
    assert.equal(bootstrap.every(call => !call.modelIds || !call.modelIds.includes('provider-a/model-a')), true,
      'bootstrap discovery must not ask for the startup project route');
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode cold startup with no route still materializes the first valid project on its first check', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA),
      loadOpenCodeModels: async ({ projectRoot }) => projectRoot === projectB
        ? [{ id: 'provider-b/model-b', label: 'Model B' }] : [] });
    await fixture.finish(router);
    assert.equal(fixture.state.registrations.includes('opencode'), false,
      'a cold startup with no route leaves OpenCode unregistered');

    const first = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const row = openCodeRow(first);
    assert.ok(row, 'the first check reports an OpenCode row');
    assert.equal(row.eligible, true, row.reason);
    assert.deepEqual(row.modelOptions.map(model => model.id), ['provider-b/model-b']);
    assert.equal(fixture.state.registrations.filter(kind => kind === 'opencode').length, 1,
      'the first valid project registers the shared facade exactly once');
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode cold startup materializes the first projectless provider on its first explicit check', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  try {
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA),
      loadOpenCodeModels: async ({ projectRoot }) => projectRoot === null
        ? [{ id: 'owner-provider/projectless-model', label: 'Projectless' }] : [] });
    await fixture.finish(router);
    assert.equal(fixture.state.registrations.includes('opencode'), false);

    const passive = openCodeRow(await router.route('eligibleAgents', { projectRoot: null, kind: 'opencode' }));
    assert.equal(passive.eligible, false);
    assert.equal(passive.status, 'projectless-check-required');
    assert.deepEqual(passive.modelOptions, []);
    assert.equal(fixture.state.registrations.includes('opencode'), false, 'listing agents never launches one');

    // The action behind the projectless Check eligibility button.
    const check = () => router.route('checkProjectlessAgentWithRefresh', { projectRoot: null, kind: 'opencode' });
    const unversioned = await check();
    assert.equal(unversioned.json.agent.eligible, false);
    assert.match(unversioned.json.agent.reason, /CLI version is unavailable/u);
    assert.equal(fixture.state.registrations.includes('opencode'), false, 'a refused CLI is never launched');

    fixture.state.cliVersions = { opencode: TESTED_ACP_VERSIONS.opencode.cli };
    const first = await check();
    assert.equal(first.ok, true, first.error);
    const row = first.json.agent;
    assert.ok(row, 'the projectless first check reports an OpenCode row');
    assert.equal(row.eligible, true, row.reason);
    assert.deepEqual(row.modelOptions.map(model => model.id), ['owner-provider/projectless-model']);
    assert.deepEqual(fixture.state.started.filter(kind => kind !== 'opencode'), [], 'the check starts only its own agent');
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('Desktop council inventories stay idle until an exact agent is checked', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  try {
    await writeAgentConfig(projectA, { opencode: 'enabled', 'claude-code': 'enabled' });
    router = await fixture.create({ projectRoot: projectA, env: hostEnv(projectA), paceDesktopStartup: true,
      loadOpenCodeModels: async () => [{ id: 'owner-provider/project-model', label: 'Project model' }] });
    const projectB = path.join(fixture.dir, 'second-project');
    await mkdir(projectB);
    await writeAgentConfig(projectB, { opencode: 'enabled', 'claude-code': 'enabled' });

    for (const projectRoot of [projectA, projectB, projectA]) {
      for (const refreshReadiness of [false, true]) {
        const inventory = await router.route('eligibleAgents', { projectRoot, refreshReadiness });
        assert.equal(inventory.json.startupReadinessManaged, true);
        assert.equal(inventory.json.startupPending, false);
        assert.equal(openCodeRow(inventory).status, 'project-check-required');
        assert.equal(inventory.json.agents.find(row => row.kind === 'claude-code').status, 'project-check-required');
      }
    }
    const background = await router.route('refreshAgentModels', {
      projectRoot: projectA, kind: 'opencode', automatic: true, background: true,
    });
    assert.equal(background.json.refreshed, false);
    assert.deepEqual(fixture.state.started, []);
    assert.equal(fixture.state.opencodeDiscoverCalls.length, 0);
    assert.equal(fixture.state.opencodeProofCalls, 0);

    const checked = await router.route('eligibleAgents', { projectRoot: projectA, kind: 'opencode', retry: true });
    assert.equal(checked.ok, true);
    const inventory = await router.route('eligibleAgents', { projectRoot: projectA, preferCached: true });
    assert.equal(openCodeRow(inventory).eligible, true);
    assert.equal(inventory.json.agents.find(row => row.kind === 'claude-code').status, 'project-check-required');
    assert.equal(fixture.state.started.length, 0);
    assert.ok(fixture.state.opencodeDiscoverCalls.length > 0);
  } finally {
    if (router) await router.shutdown();
    await fixture.close();
  }
});

test('a projectless-to-project council link schedules OpenCode readiness for the exact linked root', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  let finishLinkedCatalog;
  const linkedCatalog = new Promise(resolve => { finishLinkedCatalog = resolve; });
  try {
    // Both roots are configured Councils, so on-demand gating applies. The
    // owner's explicit Check eligibility on the boot root starts the OpenCode
    // family once (with no usable route there); the linked root stays
    // unchecked while a projectless chat links it.
    const linked = path.join(projectA, 'linked-project');
    await mkdir(linked);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(linked, { opencode: 'enabled', 'claude-code': 'paused' });
    router = await fixture.create({ projectRoot: projectA, paceDesktopStartup: true,
      env: hostEnv(projectA),
      loadOpenCodeModels: async ({ projectRoot }) => projectRoot === linked
        ? linkedCatalog : [] });

    const checked = await router.route('eligibleAgents',
      { projectRoot: projectA, kind: 'opencode', retry: true });
    assert.equal(checked.ok, true, checked.error);

    await router.route('eligibleAgents', { projectRoot: null });
    const launchedFamilies = fixture.state.started.length;
    const deadline = Date.now() + 5_000;
    let result = await router.route('eligibleAgents', { projectRoot: linked });
    assert.equal(result.json.startupPending, true, 'the renderer keeps refreshing the linked inventory');
    assert.equal(openCodeRow(result)?.status, 'startup-pending');
    assert.equal(openCodeRow(result)?.eligible, false);
    finishLinkedCatalog([{ id: 'provider-b/model-b', label: 'Model B' }]);
    while (Date.now() < deadline && openCodeRow(result)?.eligible !== true) {
      await settle(25);
      result = await router.route('eligibleAgents', { projectRoot: linked });
    }
    const row = openCodeRow(result);
    assert.ok(row, 'the linked inventory reports the OpenCode row');
    assert.equal(row.eligible, true, row.reason);
    assert.equal(result.json.startupPending, false);
    assert.deepEqual(row.modelOptions.map(model => model.id), ['provider-b/model-b'],
      'the linked root checks its own catalog instead of the already-checked root');
    assert.ok(fixture.state.opencodeDiscoverCalls.length > 0,
      'the linked root schedules its own model discovery');
    assert.equal(result.json.agents.find(entry => entry.kind === 'claude-code')?.status, 'paused',
      'a paused agent stays paused and unchecked');
    assert.equal(fixture.state.started.length, launchedFamilies,
      'linked-root readiness scheduling launches no new agent family');
  } finally {
    finishLinkedCatalog([]);
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode boot-disabled project-enabled first inventory runs its startup family once', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  let cliCalls = 0;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'disabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA),
      loadOpenCodeModels: async ({ projectRoot }) => {
        if (projectRoot !== projectB) return [];
        cliCalls += 1;
        return [{ id: 'owner-provider/project-model', label: 'Project model' }];
      } });
    await fixture.finish(router);
    assert.equal(fixture.state.registrations.includes('opencode'), false,
      'a boot-disabled OpenCode family stays unregistered at startup');
    assert.equal(fixture.state.opencodeProofCalls ?? 0, 0,
      'a boot-disabled OpenCode family proves no route at startup');
    assert.equal(cliCalls, 0, 'a boot-disabled OpenCode family runs no model listing');

    const deadline = Date.now() + 5_000;
    let result = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    while (Date.now() < deadline && (result?.json?.startupPending === true ||
        openCodeRow(result)?.eligible !== true))
      result = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.json.startupPending, false, 'the first-enable family settles');
    const row = openCodeRow(result);
    assert.ok(row, 'the settled inventory reports the OpenCode row');
    assert.equal(row.eligible, true, row.reason);
    assert.deepEqual(row.modelOptions.map(model => model.id), ['owner-provider/project-model']);

    assert.equal(fixture.state.opencodeProofCalls, 1,
      'the boot-disabled first inventory proves its route exactly once');
    assert.equal(cliCalls, 1,
      'the boot-disabled first inventory lists models exactly once');
    assert.deepEqual(fixture.state.opencodeRouteCounts, [1],
      'the startup family builds one route set for the first enabled project');
    assert.equal(fixture.state.opencodeAdapters.length, 1,
      'one adapter owns the first enabled project route');
    assert.deepEqual(fixture.state.opencodeModels, ['owner-provider/project-model']);
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode concurrent first checks wait for one route materialization instead of reporting unavailable', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  let releaseAdapter = null;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA),
      loadOpenCodeModels: async ({ projectRoot }) => projectRoot === projectB
        ? [{ id: 'provider-b/model-b', label: 'Model B' }]
        : [{ id: 'provider-a/model-a', label: 'Model A' }] });
    await fixture.finish(router);
    const adaptersBefore = fixture.state.opencodeAdapters.length;

    const adapterGate = new Promise(resolve => { releaseAdapter = resolve; });
    fixture.state.opencodeAdapterWait = () => adapterGate;
    fixture.state.opencodeAdapterEntered = false;

    let secondSettled = false, discoverySettled = false;
    const first = router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    await fixture.waitForHostCondition(() => fixture.state.opencodeAdapterEntered === true);
    const second = router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' })
      .then(result => { secondSettled = true; return result; });
    const discovery = router.route('refreshAgentModels', { kind: 'opencode', projectRoot: projectB })
      .then(result => { discoverySettled = true; return result; });
    await turn(); await turn();
    assert.equal(secondSettled, false,
      'a concurrent readiness check must wait for the in-flight materialization');
    assert.equal(discoverySettled, false,
      'a concurrent discovery must wait for the in-flight materialization');

    releaseAdapter();
    fixture.state.opencodeAdapterWait = null;
    const [firstResult, secondResult, discoveryResult] = await Promise.all([first, second, discovery]);
    for (const result of [firstResult, secondResult]) {
      const row = openCodeRow(result);
      assert.ok(row, 'both first checks report an OpenCode row');
      assert.equal(row.eligible, true, row.reason);
      assert.deepEqual(row.modelOptions.map(model => model.id), ['provider-b/model-b']);
    }
    assert.equal(discoveryResult.ok, true, discoveryResult.error);
    assert.equal(fixture.state.opencodeAdapters.length, adaptersBefore + 1,
      'concurrent first checks build one adapter for the project');
  } finally {
    if (fixture.state.opencodeAdapterWait) {
      fixture.state.opencodeAdapterWait = null;
      releaseAdapter?.();
    }
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode first check retries a transient CLI failure on a bounded cooldown', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  let projectBCalls = 0;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA), openCodeRouteRetryCooldownMs: 50,
      loadOpenCodeModels: async ({ projectRoot }) => {
        if (projectRoot !== projectB) return [{ id: 'provider-a/model-a', label: 'Model A' }];
        projectBCalls += 1;
        if (projectBCalls === 1) throw Error('synthetic CLI listing failure');
        return [{ id: 'provider-b/model-b', label: 'Model B' }];
      } });
    await fixture.finish(router);

    const failed = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const failedRow = openCodeRow(failed);
    assert.equal(failedRow.eligible, false);
    assert.match(failedRow.reason, /CLI model listing is unavailable/,
      'a failed materialization keeps its exact reason');
    assert.equal(projectBCalls, 1);

    const cooling = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const coolingRow = openCodeRow(cooling);
    assert.equal(coolingRow.eligible, false);
    assert.match(coolingRow.reason, /retrying in/,
      'the bounded cooldown reports when the route will be retried');
    assert.equal(projectBCalls, 1, 'a poll inside the cooldown must not spawn the CLI again');

    await settle(120);
    const recovered = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const recoveredRow = openCodeRow(recovered);
    assert.equal(recoveredRow.eligible, true, recoveredRow.reason);
    assert.deepEqual(recoveredRow.modelOptions.map(model => model.id), ['provider-b/model-b']);
    assert.equal(projectBCalls, 2, 'the first check after the cooldown retries the CLI exactly once');
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode first check recovers from a transient provider-proof failure', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA), openCodeRouteRetryCooldownMs: 50,
      loadOpenCodeModels: async ({ projectRoot }) => projectRoot === projectB
        ? [{ id: 'provider-b/model-b', label: 'Model B' }]
        : [{ id: 'provider-a/model-a', label: 'Model A' }] });
    await fixture.finish(router);
    fixture.state.opencodeProofFail = true;
    fixture.state.opencodeProofCalls = 0;

    const failed = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const failedRow = openCodeRow(failed);
    assert.equal(failedRow.eligible, false);
    assert.match(failedRow.reason, /did not pass their confined proof|confined OpenCode runtime/,
      'a failed proof keeps the provider failure visible');
    const proofCalls = fixture.state.opencodeProofCalls;
    assert.ok(proofCalls > 0);

    fixture.state.opencodeProofFail = false;
    const cooling = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    assert.match(openCodeRow(cooling).reason, /retrying in/);
    assert.equal(fixture.state.opencodeProofCalls, proofCalls);

    await settle(120);
    const recovered = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const recoveredRow = openCodeRow(recovered);
    assert.equal(recoveredRow.eligible, true, recoveredRow.reason);
    assert.deepEqual(recoveredRow.modelOptions.map(model => model.id), ['provider-b/model-b']);
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode first check recovers after a transient adapter-creation failure', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  try {
    const projectB = path.join(projectA, 'project-b');
    await mkdir(projectB);
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    await writeAgentConfig(projectB, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA), openCodeRouteRetryCooldownMs: 50,
      loadOpenCodeModels: async ({ projectRoot }) => projectRoot === projectB
        ? [{ id: 'provider-b/model-b', label: 'Model B' }]
        : [{ id: 'provider-a/model-a', label: 'Model A' }] });
    await fixture.finish(router);
    const adaptersBefore = fixture.state.opencodeAdapters.length;
    fixture.state.opencodeAdapterFailures = 1;

    const failed = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const failedRow = openCodeRow(failed);
    assert.equal(failedRow.eligible, false);
    assert.match(failedRow.reason, /route materialization failed: synthetic adapter creation failure/,
      'a failed adapter build keeps its exact reason');
    assert.equal(fixture.state.opencodeAdapters.length, adaptersBefore);

    await settle(120);
    const recovered = await router.route('eligibleAgents', { projectRoot: projectB, kind: 'opencode' });
    const recoveredRow = openCodeRow(recovered);
    assert.equal(recoveredRow.eligible, true, recoveredRow.reason);
    assert.deepEqual(recoveredRow.modelOptions.map(model => model.id), ['provider-b/model-b']);
    assert.equal(fixture.state.opencodeAdapters.length, adaptersBefore + 1,
      'the retry rebuilds the adapter instead of staying wedged');
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

test('OpenCode genuine provider absence stays truthful and is not retried', async () => {
  const { fixture, projectA } = await openCodeHostFixture();
  let router;
  let cliCalls = 0;
  try {
    await writeAgentConfig(projectA, { opencode: 'enabled' });
    router = await fixture.create({ projectRoot: projectA, startupPriorityKinds: ['opencode'],
      env: hostEnv(projectA),
      loadOpenCodeModels: async () => { cliCalls += 1; return []; } });
    await fixture.finish(router);
    const startupCalls = cliCalls;
    assert.equal(startupCalls, 1);

    for (let poll = 0; poll < 2; poll += 1) {
      const result = await router.route('eligibleAgents', { projectRoot: projectA, kind: 'opencode' });
      const row = openCodeRow(result);
      assert.ok(row, 'a missing provider still reports an OpenCode row');
      assert.equal(row.eligible, false);
      assert.match(row.reason, /no ready provider route|no configured provider models/,
        'a genuine absence keeps its plain missing-provider outcome');
    }
    assert.equal(cliCalls, startupCalls,
      'a settled provider-free configuration must not keep spawning the CLI');
  } finally {
    if (router) await router.shutdown().catch(() => {});
    await fixture.close();
  }
});

async function codexRetryProbeFixture() {
  const fixture = await startupFixture({ codexReady: true, codexHost: true, realHostService: true });
  const projectDir = path.join(fixture.dir, 'project');
  await mkdir(projectDir);
  const nodePath = await realpath(process.execPath);
  const nodeDigest = createHash('sha256').update(await readFile(nodePath)).digest('hex');
  const models = [{ id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
  const makeDescriptor = (tag, rev) => createCodexTrustedHostRuntimeDescriptor({
    proof: {
      prerequisitesVerified: true, sourceDigest: '1'.repeat(64),
      systemIdentityDigest: createHash('sha256').update(tag).digest('hex'),
      runtimeRevision: rev, adapterVersion: '1.0.0', cliVersion: tag,
      nodeVersion: process.version, nodeSha256: nodeDigest,
    },
    files: {
      root: projectDir, node: nodePath, adapter: path.join(projectDir, 'adapter.js'),
      codex: path.join(projectDir, `codex-${tag}`),
      adapterSha256: '2'.repeat(64),
      cliSha256: createHash('sha256').update(`cli-${tag}`).digest('hex'),
    },
    home: fixture.dir,
    systemEnv: { PATH: '/usr/bin:/bin' },
  });
  const makeReadiness = rev => ({
    eligible: true, status: 'ready', runtimeRevision: rev, catalogRevision,
    runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
    modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
  });
  return { fixture, projectDir, makeDescriptor, makeReadiness };
}

test('warm project retry runs one discovery, one post-discovery fresh readiness, and one trusted-host refresh', async () => {
  const { fixture, projectDir, makeDescriptor, makeReadiness } = await codexRetryProbeFixture();
  let router;
  try {
    const rev1 = 'a'.repeat(64);
    const desc1 = makeDescriptor('0.1.0', rev1);
    fixture.state.codexDescriptor = desc1;
    fixture.state.codexReadiness = makeReadiness(rev1);
    fixture.state.codexInventoryRuntimeRevision = rev1;
    router = await fixture.create({ projectRoot: projectDir, startupPriorityKinds: ['codex-acp'], paceDesktopStartup: true });
    await fixture.waitForHostCondition(() => fixture.state.releases.has('codex-acp'));
    fixture.state.releases.get('codex-acp')();
    await fixture.waitRegistered('codex-acp');
    await fixture.waitForHostCondition(() =>
      fixture.state.hostRoutes.get('codex-acp-trusted-host')?.runtimeDigest === desc1.runtimeDigest &&
      (fixture.state.codexDiscoveryCalls ?? 0) >= 1 &&
      (fixture.state.codexReadinessCalls?.length ?? 0) >= 1);

    // Reset probe counters after startup settles so we isolate the single warm retry click.
    fixture.state.codexDiscoveryCalls = 0;
    fixture.state.codexReadinessCalls = [];
    fixture.state.codexDescriptorCalls = [];
    fixture.state.codexEvents = [];

    const retried = await router.route('eligibleAgents', { projectRoot: projectDir, kind: 'codex-acp', retry: true });
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.json.agents.find(row => row.kind === 'codex-acp')?.eligible, true);
    assert.equal(retried.json.agents.find(row => row.kind === 'codex-acp')?.runtimeRevision, rev1);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host')?.runtimeDigest, desc1.runtimeDigest);
    assert.equal(fixture.state.codexDiscoveryCalls, 1);
    assert.deepEqual(fixture.state.codexReadinessCalls, [true]);
    assert.deepEqual(fixture.state.codexDescriptorCalls, [true]);
    assert.deepEqual(fixture.state.codexEvents, ['discover', 'readiness:fresh', 'trusted-host:fresh']);
  } finally {
    if (router) { await fixture.finish(router); await router.shutdown(); }
    await fixture.close();
  }
});

test('cold project retry runs one startup verification, one discovery, one fresh readiness, and one trusted-host refresh', async () => {
  const { fixture, projectDir, makeDescriptor, makeReadiness } = await codexRetryProbeFixture();
  let router;
  try {
    const rev1 = 'a'.repeat(64);
    const desc1 = makeDescriptor('0.1.0', rev1);
    fixture.state.codexDescriptor = desc1;
    fixture.state.codexReadiness = makeReadiness(rev1);
    fixture.state.codexInventoryRuntimeRevision = rev1;
    // Start with paceDesktopStartup and no startupPriorityKinds: codex-acp starts cold.
    router = await fixture.create({ projectRoot: projectDir, paceDesktopStartup: true });
    const initial = await router.route('eligibleAgents', { projectRoot: projectDir, preferCached: true });
    assert.equal(initial.ok, true, initial.error);
    assert.equal(initial.json.agents.find(row => row.kind === 'codex-acp')?.status, 'project-check-required');
    assert.equal(fixture.state.codexDiscoveryCalls ?? 0, 0);
    assert.equal(fixture.state.codexReadinessCalls?.length ?? 0, 0);
    assert.equal(fixture.state.codexDescriptorCalls?.length ?? 0, 0);

    fixture.state.codexEvents = [];
    const retryPromise = router.route('eligibleAgents', { projectRoot: projectDir, kind: 'codex-acp', retry: true });
    await fixture.waitForHostCondition(() => fixture.state.releases.has('codex-acp'));
    fixture.state.releases.get('codex-acp')();
    const retried = await retryPromise;
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.json.agents.find(row => row.kind === 'codex-acp')?.eligible, true);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host')?.runtimeDigest, desc1.runtimeDigest);
    assert.equal(fixture.state.codexDiscoveryCalls, 1);
    assert.deepEqual(fixture.state.codexReadinessCalls, [true]);
    assert.deepEqual(fixture.state.codexDescriptorCalls, [true]);
    assert.deepEqual(fixture.state.codexEvents, ['discover', 'readiness:fresh', 'trusted-host:fresh']);
  } finally {
    if (router) { await fixture.finish(router); await router.shutdown(); }
    await fixture.close();
  }
});

test('project retry forces a fresh readiness recheck when trusted-host route digest or runtime revision changes', async () => {
  const { fixture, projectDir, makeDescriptor, makeReadiness } = await codexRetryProbeFixture();
  let router;
  try {
    const rev1 = 'a'.repeat(64);
    const rev2 = 'b'.repeat(64);
    const desc1 = makeDescriptor('0.1.0', rev1);
    const desc2 = makeDescriptor('0.2.0', rev2);
    fixture.state.codexDescriptor = desc1;
    fixture.state.codexReadiness = makeReadiness(rev1);
    fixture.state.codexInventoryRuntimeRevision = rev1;
    router = await fixture.create({ projectRoot: projectDir, startupPriorityKinds: ['codex-acp'], paceDesktopStartup: true });
    await fixture.waitForHostCondition(() => fixture.state.releases.has('codex-acp'));
    fixture.state.releases.get('codex-acp')();
    await fixture.waitRegistered('codex-acp');
    await fixture.waitForHostCondition(() =>
      fixture.state.hostRoutes.get('codex-acp-trusted-host')?.runtimeDigest === desc1.runtimeDigest &&
      (fixture.state.codexDiscoveryCalls ?? 0) >= 1 &&
      (fixture.state.codexReadinessCalls?.length ?? 0) >= 1);

    // Simulate runtime upgrade occurring after refreshAgentModels's readiness check
    // and observed during the trusted-host route refresh: retry must not reuse rev1.
    fixture.state.codexDiscoveryCalls = 0;
    fixture.state.codexReadinessCalls = [];
    fixture.state.codexDescriptorCalls = [];
    let readinessStep = 0;
    fixture.state.codexReadiness = () => {
      readinessStep += 1;
      return makeReadiness(readinessStep === 1 ? rev1 : rev2);
    };
    fixture.state.codexDescriptor = () => {
      fixture.state.codexInventoryRuntimeRevision = rev2;
      return desc2;
    };

    const retried = await router.route('eligibleAgents', { projectRoot: projectDir, kind: 'codex-acp', retry: true });
    assert.equal(retried.ok, true, retried.error);
    const row = retried.json.agents.find(agent => agent.kind === 'codex-acp');
    assert.equal(row?.eligible, true);
    assert.equal(row?.runtimeRevision, rev2);
    assert.equal(fixture.state.hostRoutes.get('codex-acp-trusted-host')?.runtimeDigest, desc2.runtimeDigest);
    assert.equal(fixture.state.codexDiscoveryCalls, 1);
    assert.deepEqual(fixture.state.codexDescriptorCalls, [true]);
    assert.deepEqual(fixture.state.codexReadinessCalls, [true, true]);
  } finally {
    if (router) { await fixture.finish(router); await router.shutdown(); }
    await fixture.close();
  }
});
