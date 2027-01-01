"use strict";

// Focused renderer-bridge checks for the durable send-intent result. The
// bridge is a generated renderer module, so the test installs the real
// generated source in a VM with a fixture host-request module and inspects the
// result it reports to the panel. Nothing here dispatches a provider call.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { ROUTES } = require("./host-main-bridge.js");

// Installs the generated bridge with the owner-send routes answered by `post`.
// Every other route keeps the fixture host honest: the initial inventory
// refresh may ask for it, and an unused route reports a plain refusal.
test('send preflight can refresh an absent selected row during an unrelated retry', { timeout: 2000 }, async () => {
  const readyAgent = (kind, label) => ({
    kind, label, eligible: true, status: 'ready',
    modelOptions: [{ id: 'model', label: 'Model', effortOptions: [{ id: 'standard', label: 'Standard' }] }],
  });
  const unselected = readyAgent('opencode', 'OpenCode');
  const selected = readyAgent('muse', 'Muse');
  const inventory = (row) => ({ ok: true, json: { agents: [row], eligibleAgents: [row] } });
  let releaseRetry;
  const pendingRetry = new Promise(resolve => { releaseRetry = resolve; });
  const requests = [];
  const { bridge } = installBridge((_route, payload) => {
    const request = payload?.params ?? payload;
    requests.push(request);
    if (request?.kind === unselected.kind && request.retry === true) return pendingRetry;
    return inventory(request?.kind === selected.kind ? selected : unselected);
  });

  await bridge.refreshEligibleAgents({ force: true });
  const unrelatedRetry = bridge.retryAgent({ kind: unselected.kind });
  const pendingFullRefresh = bridge.refreshEligibleAgents({ force: true });
  try {
    const result = await bridge.retryAgent({ kind: selected.kind, forSend: true });
    assert.equal(result.refreshed, true);
    assert.equal(requests.filter(request => request?.kind === selected.kind).length, 1);
    assert.equal(requests.find(request => request?.kind === selected.kind).preferCached, true);
  } finally {
    releaseRetry(inventory(unselected));
    await Promise.all([unrelatedRetry, pendingFullRefresh]);
  }
});

test("open project watches agent settings without reloading unchanged inventory", async () => {
  let state = "enabled";
  let invalid = false;
  let settingsReads = 0;
  let inventoryReads = 0;
  const intervals = new Map();
  const { bridge } = installBridge((_route, request) => {
    const agentStates = { muse: state };
    if (request?.projectAgentSettingsOnly) {
      settingsReads++;
      return { ok: true, json: { agentStates, agentConfigInvalid: invalid } };
    }
    inventoryReads++;
    return { ok: true, json: { agentStates, agents: [], eligibleAgents: [] } };
  }, (callback, delay) => {
    intervals.set(delay, callback);
    return { unref() {} };
  });
  const poll = intervals.get(15000);
  assert.equal(typeof poll, "function");
  const tick = async () => {
    poll();
    await new Promise(resolve => setImmediate(resolve));
  };
  await tick();
  assert.equal(settingsReads, 0, "a projectless panel does not read project settings");
  bridge.setAgentProjectRoot("/example-project");
  await bridge.refreshEligibleAgents();
  const before = inventoryReads;
  await tick();
  assert.equal(settingsReads, 1);
  assert.equal(inventoryReads, before, "unchanged settings do not trigger discovery");
  state = "disabled";
  await tick();
  assert.equal(bridge.agentStates.muse, "disabled");
  invalid = true;
  await tick();
  assert.match(bridge.agentInventoryForProject("/example-project").unavailableReason, /invalid ACP agent settings/);
  invalid = false;
  state = "enabled";
  await tick();
  assert.equal(bridge.agentStates.muse, "enabled");
});

test("projectless Check eligibility routes one agent and preserves the blocked result", async () => {
  const codex = { kind: "codex-acp", label: "Codex CLI", status: "projectless-check-required" };
  const muse = { kind: "muse", label: "Muse", status: "projectless-check-required" };
  const blocked = { ...codex, status: "not-ready", projectlessBlocked: true, reason: "Adapter is older than tested" };
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.checkProjectlessAgentWithRefresh) {
      return { ok: true, json: { evaluated: { blocked: true }, inventory: { agents: [blocked], eligibleAgents: [] } } };
    }
    return { ok: true, json: { agents: [codex, muse], eligibleAgents: [] } };
  });
  await bridge.refreshEligibleAgents();
  const result = await bridge.checkProjectlessAgent({kind: codex.kind});
  assert.equal(result.ok, true);
  assert.equal(result.json.evaluated.blocked, true);
  const check = calls.filter(call => call.route === ROUTES.checkProjectlessAgentWithRefresh);
  assert.equal(check.length, 1);
  assert.equal(check[0].params.kind, codex.kind);
  assert.equal(check[0].params.projectRoot, null);
  assert.equal(bridge.agents.find(agent => agent.kind === codex.kind).projectlessBlocked, true);
  assert.equal(bridge.agents.find(agent => agent.kind === muse.kind).status, "projectless-check-required");
  assert.equal(bridge.eligibleAgents.length, 0);
});

function installBridge(post, setInterval = () => ({ unref() {} }), options = {}) {
  const source = rendererBridgeSource({
    requestAsset: "request-fixture.js",
    requestExportName: "createHostRequest",
    requestModuleId: "request-fixture-module",
    requestChunkId: 0,
    requireName: "__fixtureRequire",
    // A fixture can start with ACP off, so a setting that must answer while
    // ACP is off is exercised on the real allowlist.
    initialEnabledForTests: options.acpEnabled !== false,
  });
  assert.doesNotThrow(() => new vm.Script(source), "the generated bridge parses");
  const calls = [], requestOptions = [];
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval,
    clearInterval() {},
    Event: class {
      constructor(type) { this.type = type; }
    },
  };
  sandbox.__fixtureRequire = (id) => {
    assert.equal(id, "request-fixture-module", "the bridge loads one host request module");
    return {
      createHostRequest: (route, options) => {
        const { params } = options;
        calls.push({ route, params });
        requestOptions.push({ route, options });
        return Promise.resolve(post(route, params));
      },
    };
  };
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(source, sandbox);
  const bridge = sandbox.__codexLinuxAcpTaskUiBridge;
  assert.ok(bridge && typeof bridge.send === "function", "the bridge installs a send route");
  return { bridge, calls, requestOptions, source };
}

test("only grant preparation opts in to host reply expiry", async () => {
  const { bridge, requestOptions, source } = installBridge(() => ({ ok: false, error: "fixture stop" }));
  await bridge.prepareGrant({ conversationId: "fixture-thread", agentKinds: [], agentConfigs: [] });
  await bridge.loadCouncilDefaults({ projectRoot: "/fixture/project" });
  const prepare = requestOptions.find(entry => entry.route === ROUTES.prepareGrant);
  const other = requestOptions.find(entry => entry.route === ROUTES.loadCouncilDefaults);
  assert.equal(prepare?.options.replyTimeoutMs, 300000);
  assert.equal(Object.hasOwn(other?.options ?? {}, "replyTimeoutMs"), false);
  // Sends, observation waits, sign-in and discovery share call() and must stay
  // unbounded: the generated bridge opts in at exactly one place.
  assert.equal(source.split("replyTimeoutMs").length - 1, 1);
  assert.match(source, /if\(preparing\)options\.replyTimeoutMs=300000;/);
});

test("grant preparation and commit accept up to 64 exact choices for one agent", async () => {
  const calls = [];
  const { bridge } = installBridge((route, options) => {
    calls.push({ route, options });
    return { ok: false, error: "fixture stop" };
  });
  const choices = Array.from({ length: 65 }, (_, index) => ({
    kind: "codex-acp",
    modelId: "fixture-model-" + index,
    effortId: "high",
    catalogRevision: "a".repeat(64),
    runtimeRevision: "b".repeat(64),
  }));
  const payload = {
    conversationId: "fixture-thread",
    threadId: "fixture-thread",
    turnId: "fixture-turn",
    intentId: "fixture-intent",
    agentKinds: ["codex-acp"],
  };
  for (const action of ["prepareGrant", "grantCommit"]) {
    for (const count of [9, 10, 11, 64]) {
      const before = calls.filter(call => call.route === ROUTES[action]).length;
      const result = await bridge[action]({ ...payload, agentConfigs: choices.slice(0, count) });
      assert.equal(result.error, "fixture stop", action + " should reach the host");
      assert.equal(calls.filter(call => call.route === ROUTES[action]).length, before + 1);
    }
    const before = calls.length;
    assert.match((await bridge[action]({ ...payload, agentConfigs: choices })).error, /at most 64/i);
    const invalid = [{ ...choices[0], runtimeRevision: "" }];
    assert.match((await bridge[action]({ ...payload, agentConfigs: invalid })).error, /runtime revision/i);
    assert.equal(calls.length, before);
  }
});

test("project Council access survives the generated renderer bridge", async () => {
  let mode = "trusted-full-host";
  const { bridge } = installBridge(route => {
    assert.equal(route, ROUTES.loadCouncilDefaults);
    return { ok: true, json: { loaded: true, defaults: [
      { kind: "codex-acp", modelId: "fixture-model", effortId: "", roles: ["workhorse"],
        access: { mode, target: "current-branch" } },
      { kind: "codex-acp", modelId: "fixture-review", effortId: "", roles: ["code-reviewer"],
        accessConflict: true },
    ] } };
  });
  const result = await bridge.loadCouncilDefaults({ projectRoot: "/fixture/project" });
  assert.equal(result.defaults[0].access.mode, "trusted-full-host");
  assert.equal(result.defaults[0].access.target, "current-branch");
  assert.equal(result.defaults[1].accessConflict, true);
  mode = "unsupported";
  assert.match((await bridge.loadCouncilDefaults({ projectRoot: "/fixture/project" })).error, /invalid project council access/);
});

test("a failed exact lookup for a cold OpenCode provider keeps verified sibling models", async () => {
  const model = { id: "opencode-go/ready", label: "Ready",
    effortOptions: [{ id: "default", label: "Default" }] };
  const agent = { kind: "opencode", label: "OpenCode", eligible: true, status: "ready",
    modelOptions: [model], availableModelCatalog: [model, { id: "opencode/slow", label: "Slow" }] };
  const { bridge } = installBridge(route => {
    if (route === ROUTES.refreshAgentModels) {
      return { ok: false, error: "The selected OpenCode provider did not return a fresh catalog" };
    }
    return { ok: true, json: { agents: [agent], eligibleAgents: [agent] } };
  });
  await bridge.refreshEligibleAgents({ force: true });
  const result = await bridge.refreshAgentModels({
    kind: "opencode", automatic: true, modelIds: ["opencode/slow"],
  });
  assert.equal(result.refreshed, false);
  assert.match(result.error, /did not return a fresh catalog/);
  const checked = bridge.agents.find(row => row.kind === "opencode");
  assert.equal(checked.eligible, true);
  assert.deepEqual(Array.from(checked.modelOptions, entry => entry.id), [model.id]);
});

test("bracketed context suffixes reach the picker for Claude only, and stay unselectable", async () => {
  const selectable = { id: "opus[1m]", label: "Opus", effortOptions: [{ id: "high", label: "High" }] };
  const catalog = [
    { id: "opus[1m]", label: "Opus" },
    { id: "claude-fable-5-2[1m]", label: "Fable",
      selectionFailure: { code: "REMOTE_ERROR", remoteCode: -32603 } },
    { id: "claude-sonnet-5", label: "Sonnet" },
    { id: "bad id", label: "Space" },
    { id: "bad\\id", label: "Backslash" },
  ];
  const agents = ["claude-code", "opencode"].map(kind => ({ kind, label: kind, eligible: true,
    status: "ready", modelOptions: [selectable], availableModelCatalog: catalog }));
  const { bridge } = installBridge(() => ({ ok: true, json: { agents, eligibleAgents: agents } }));
  await bridge.refreshEligibleAgents({ force: true });
  const row = kind => JSON.parse(JSON.stringify(bridge.agents.find(agent => agent.kind === kind)));
  assert.deepEqual(row("claude-code").availableModelCatalog, catalog.slice(0, 3));
  assert.deepEqual(row("claude-code").modelOptions.map(model => model.id), [selectable.id]);
  assert.deepEqual(row("opencode").availableModelCatalog, [catalog[2]]);
});

test("the bridge forwards only well-formed observed turn IDs", async () => {
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.list) return { ok: true, json: { children: [{ childId: "child-1", parentTaskId: params.conversationId }] } };
    if (route === ROUTES.cancel) return { ok: true, json: { cancelled: true, status: "cancelled" } };
    return { ok: false, error: "unexpected fixture route" };
  });
  await bridge.list({ conversationId: "fixture-task", sourceTurnId: "bad turn" });
  await bridge.list({ conversationId: "fixture-task", sourceTurnId: "turn-valid" });
  assert.equal(calls.filter((call) => call.route === ROUTES.list).some(
    (call) => call.params.sourceTurnId === "bad turn"), false,
    "spaces are not a valid turn ID");
  assert.equal(calls.filter((call) => call.route === ROUTES.list).some(
    (call) => call.params.sourceTurnId === "turn-valid"), true);
  await bridge.cancel({ childId: "child-1", sourceTurnId: "bad/turn" });
  await bridge.cancel({ childId: "child-1", sourceTurnId: "turn-valid" });
  assert.equal(calls.filter((call) => call.route === ROUTES.cancel).some(
    (call) => call.params.sourceTurnId === "bad/turn"), false,
    "slashes are not a valid turn ID");
  assert.equal(calls.filter((call) => call.route === ROUTES.cancel).some(
    (call) => call.params.sourceTurnId === "turn-valid"), true);
});

test("the bridge accepts a successful automatic-retry stop with cancelled false", async () => {
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.cancel) return { ok: true, json: { cancelled: false, status: "running", automaticResumeStopped: true } };
    return { ok: false, error: "unexpected fixture route" };
  });
  const stopped = await bridge.cancel({ childId: "child-1", conversationId: "fixture-task", stopAutomaticFollowUp: true });
  assert.equal(stopped.cancelled, false);
  assert.equal(stopped.automaticResumeStopped, true);
  assert.equal(stopped.error, undefined);
});

test("the bridge carries retained resumed-session access separately from a current grant", async () => {
  const { bridge } = installBridge((route) => {
    if (route !== ROUTES.list) return { ok: false, error: "unexpected fixture route" };
    return { ok: true, json: { threadId: "fixture-task", state: "none", turnId: null,
      observedAt: new Date().toISOString(), agents: [], diagnostics: [], trustedHost: null, trustedHosts: [],
      retainedSessions: [{ childId: "ct-retained", agentKind: "test-agent", modelId: "test-model",
        effortId: "high", targetMode: "read-only", accessMode: "trusted-full-host",
        routeId: "retained-route", projectRoot: "/workspace", workspace: null }] } };
  });
  const status = await bridge.getGrantStatus({ conversationId: "fixture-task" });
  assert.equal(status.state, "none");
  assert.equal(status.agents.length, 0, "retained access is not a current turn grant");
  assert.equal(status.retainedSessions.length, 1);
  assert.equal(status.retainedSessions[0].childId, "ct-retained");
  assert.equal(status.retainedSessions[0].routeId, "retained-route");
  assert.equal(status.retainedSessions[0].accessMode, "trusted-full-host");
  assert.equal(status.retainedSessions[0].workspace, null);
});

function ownerSendResponse(sendResult) {
  return (route) => {
    if (route === ROUTES.commitOwnerDirectSend)
      return { ok: true, json: { ownerDirectToken: "fixture-owner-token" } };
    if (route === ROUTES.send) return sendResult;
    return { ok: false, error: "the fixture host has no inventory" };
  };
}

const payload = { conversationId: "fixture-task", agentKind: "mcode", message: "fixture message",
  targetMode: "read-only" };

test("a refused send whose intent persistence is uncertain is reported as uncertain", async () => {
  const { bridge, calls } = installBridge(ownerSendResponse({
    ok: false, error: "the send intent is not readable after dispatch",
    delivery: "not-dispatched", intentPersistenceUncertain: true,
  }));
  const result = await bridge.send(payload);
  assert.equal(result.uncertain, true, "an unreadable intent result is never a definite non-delivery");
  assert.equal(result.delivery, "not-dispatched");
  const sendCall = calls.find((call) => call.route === ROUTES.send);
  assert.ok(sendCall, "the bridge sends through the owner direct route");
  assert.equal(sendCall.params.ownerDirectToken, "fixture-owner-token");
});

test("a refused send with uncertain delivery is reported as uncertain without an intent marker", async () => {
  const { bridge } = installBridge(ownerSendResponse({
    ok: false, error: "the durable result is unavailable", delivery: "uncertain",
  }));
  const result = await bridge.send(payload);
  assert.equal(result.uncertain, true);
  assert.equal(result.delivery, "uncertain");
});

test("a plain refused send is not marked uncertain", async () => {
  const { bridge } = installBridge(ownerSendResponse({
    ok: false, error: "the lane was refused", delivery: "not-dispatched",
  }));
  const result = await bridge.send(payload);
  assert.equal(result.uncertain, false, "a settled refusal stays a definite non-delivery");
  assert.equal(result.delivery, "not-dispatched");
});

test("a success whose intent persistence is uncertain is reported as uncertain", async () => {
  const { bridge } = installBridge(ownerSendResponse({ ok: true, json: {
    childId: "ct_fixture", status: "reconciliation-required",
    delivery: "not-dispatched", intentPersistenceUncertain: true,
  } }));
  const result = await bridge.send(payload);
  assert.equal(result.childId, "ct_fixture");
  assert.equal(result.uncertain, true, "an un readable ledger result is surfaced on success too");
  assert.equal(result.delivered, false);
  assert.equal(result.unconfirmed, true);
});

test("a settled successful send is delivered and not uncertain", async () => {
  const { bridge } = installBridge(ownerSendResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
  } }));
  const result = await bridge.send(payload);
  assert.equal(result.uncertain, false);
  assert.equal(result.delivered, true);
  assert.equal(result.delivery, "response-observed");
});

// --- One-click granted start ----------------------------------------------
//
// The renderer supplies the task, the granted agent and the prepared message.
// The host derives the target, access, workspace and send details from the
// current grant; the bridge must report the same delivery states as the
// explicit owner send and reject a success it cannot confirm.

function grantedStartResponse(result) {
  return (route) => {
    if (route === ROUTES.startGrantedChild) return result;
    return { ok: false, error: "the fixture host has no inventory" };
  };
}

const grantedStartPayload = { conversationId: "fixture-task", agentKind: "mcode",
  message: "prepared message" };

const grantedStart = { agentKind: "mcode", modelId: "minimax-code", effortId: "high",
  targetMode: "isolated-worktree", accessMode: "ordinary", workspace: null };

test("the one-click start sends only the task, agent and prepared message", async () => {
  const { bridge, calls } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart,
  } }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.childId, "ct_fixture");
  assert.equal(result.delivered, true);
  assert.equal(result.uncertain, false);
  assert.deepEqual(JSON.parse(JSON.stringify(result.grantedStart)), grantedStart);
  const startCall = calls.find((call) => call.route === ROUTES.startGrantedChild);
  assert.ok(startCall, "the bridge uses the host-derived start route");
  assert.deepEqual(JSON.parse(JSON.stringify(startCall.params)), grantedStartPayload,
    "no renderer-chosen target, access or workspace is sent");
});

test("the one-click start forwards a bounded idempotency key and refuses a malformed one", async () => {
  const forwarded = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart,
  } }));
  const result = await forwarded.bridge.startGrantedChild({
    ...grantedStartPayload, idempotencyKey: "owner-action-1" });
  assert.equal(result.childId, "ct_fixture");
  const startCall = forwarded.calls.find((call) => call.route === ROUTES.startGrantedChild);
  assert.ok(startCall);
  assert.deepEqual(JSON.parse(JSON.stringify(startCall.params)),
    { ...grantedStartPayload, idempotencyKey: "owner-action-1" },
    "the launched action carries its key to the host");

  const rejected = installBridge(grantedStartResponse({ ok: true, json: {} }));
  for (const idempotencyKey of ["", "has space", "x".repeat(129)]) {
    const refused = await rejected.bridge.startGrantedChild({
      ...grantedStartPayload, idempotencyKey });
    assert.ok(refused.error, "a malformed idempotency key is refused locally");
  }
  assert.equal(rejected.calls.filter((call) => call.route === ROUTES.startGrantedChild).length, 0,
    "a malformed key never reaches the host start route");
});

test("the one-click start reports uncertain delivery instead of a definite refusal", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: false,
    error: "the send intent is not readable after dispatch",
    delivery: "not-dispatched", intentPersistenceUncertain: true }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.uncertain, true,
    "an unreadable intent result is never a definite non-delivery");
  assert.equal(result.delivery, "not-dispatched");
});

test("the one-click start preserves the grant-unavailable code for the explicit fallback", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: false,
    error: "no current ACP grant covers this task", code: "grant_unavailable",
    delivery: "not-dispatched" }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.code, "grant_unavailable");
  assert.equal(result.uncertain, false);
});

test("the one-click start rejects a success without the host-derived details", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
  } }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.uncertain, true,
    "a success the host cannot confirm is never presented as a started child");
  assert.match(result.error, /granted start details/);
});

test("the one-click start rejects details for a different agent", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart: { ...grantedStart, agentKind: "other-agent" },
  } }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.uncertain, true);
  assert.match(result.error, /granted start details/);
});

test("the one-click start requires a prepared message", async () => {
  const { bridge, calls } = installBridge(grantedStartResponse({ ok: true, json: {} }));
  for (const message of [undefined, "", "   "]) {
    const result = await bridge.startGrantedChild({ ...grantedStartPayload, message });
    assert.ok(result.error, "an empty prepared message is refused locally");
  }
  assert.equal(calls.filter((call) => call.route === ROUTES.startGrantedChild).length, 0,
    "a local refusal never reaches the host start route");
});

// --- One-click granted follow-up ------------------------------------------
//
// The renderer supplies the existing session and the prepared message; the
// host derives the saved settings and current grant. The bridge must preserve
// the queued, delivered, failed and uncertain receipts of the ordinary owner
// follow-up and report a success it cannot confirm as uncertain.

function grantedFollowUpResponse(result) {
  return (route) => {
    if (route === ROUTES.sendGrantedFollowUp) return result;
    return { ok: false, error: "the fixture host has no inventory" };
  };
}

const grantedFollowUpPayload = { conversationId: "fixture-task",
  childId: "ct_fixture_child", message: "prepared follow-up" };
const grantedFollowUp = { childId: "ct_fixture_child", agentKind: "mcode",
  modelId: "minimax-code", effortId: "high", targetMode: "read-only",
  accessMode: "ordinary", grantState: "active" };

test("the one-click follow-up sends only the session and prepared message", async () => {
  const { bridge, calls } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
    grantedFollowUp,
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.childId, "ct_fixture_child");
  assert.equal(result.delivered, true);
  assert.equal(result.uncertain, false);
  assert.deepEqual(JSON.parse(JSON.stringify(result.grantedFollowUp)), grantedFollowUp);
  const followCall = calls.find((call) => call.route === ROUTES.sendGrantedFollowUp);
  assert.ok(followCall, "the bridge uses the host-derived follow-up route");
  assert.deepEqual(JSON.parse(JSON.stringify(followCall.params)), grantedFollowUpPayload,
    "no renderer-chosen model, target or access is sent");
});

test("the one-click follow-up forwards a bounded idempotency key and refuses a malformed one", async () => {
  const forwarded = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
    grantedFollowUp,
  } }));
  const result = await forwarded.bridge.sendGrantedFollowUp({
    ...grantedFollowUpPayload, idempotencyKey: "owner-follow-up-1" });
  assert.equal(result.childId, "ct_fixture_child");
  const followCall = forwarded.calls.find((call) => call.route === ROUTES.sendGrantedFollowUp);
  assert.ok(followCall);
  assert.deepEqual(JSON.parse(JSON.stringify(followCall.params)),
    { ...grantedFollowUpPayload, idempotencyKey: "owner-follow-up-1" },
    "the launched follow-up carries its key to the host");

  const rejected = installBridge(grantedFollowUpResponse({ ok: true, json: {} }));
  for (const idempotencyKey of ["", "has space", "x".repeat(129)]) {
    const refused = await rejected.bridge.sendGrantedFollowUp({
      ...grantedFollowUpPayload, idempotencyKey });
    assert.ok(refused.error, "a malformed idempotency key is refused locally");
  }
  assert.equal(rejected.calls.filter((call) => call.route === ROUTES.sendGrantedFollowUp).length, 0,
    "a malformed key never reaches the host follow-up route");
});

test("the one-click follow-up reports a queued receipt as queued, not delivered", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", queued: true, accepted: true,
    completion: "queued", delivery: "queued", grantedFollowUp,
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.queued, true);
  assert.equal(result.accepted, true);
  assert.equal(result.delivered, false, "a queued message is not a delivered message");
  assert.equal(result.uncertain, false);
});

test("the one-click follow-up confirms partial grant coverage instead of rejecting it", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
    grantedFollowUp: { ...grantedFollowUp, grantState: "partial" },
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.error, undefined, "a partial-grant delivery is a confirmed receipt");
  assert.equal(result.uncertain, false, "a partial-grant delivery is never uncertain");
  assert.equal(result.grantedFollowUp.grantState, "partial");
});

test("the one-click follow-up forwards deduplicated replays with their details", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: true, deduplicated: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
    grantedFollowUp,
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.error, undefined, "a replay with details is a confirmed receipt");
  assert.equal(result.uncertain, false, "a deduplicated replay is never uncertain");
  assert.equal(result.deduplicated, true, "the panel can tell a replay from a direct send");
  assert.deepEqual(JSON.parse(JSON.stringify(result.grantedFollowUp)), grantedFollowUp);
});

test("the one-click start forwards deduplicated replays with their details", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: true, deduplicated: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart,
  } }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.error, undefined, "a replay with details is a confirmed receipt");
  assert.equal(result.uncertain, false, "a deduplicated replay is never uncertain");
  assert.equal(result.deduplicated, true, "the panel can tell a replay from a direct send");
  assert.deepEqual(JSON.parse(JSON.stringify(result.grantedStart)), grantedStart);
});

test("the one-click follow-up reports an uncertain receipt without claiming delivery", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "invoked-unconfirmed",
    localWriteConfirmed: false, uncertain: true, grantedFollowUp,
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.uncertain, true);
  assert.equal(result.delivered, false);
  assert.equal(result.unconfirmed, true);
});

test("the one-click follow-up keeps a definite failed receipt definite", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: false,
    error: "this child session is not open", childId: "ct_fixture_child",
    code: "child_not_open", delivery: "not-dispatched" }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.error, "this child session is not open");
  assert.equal(result.code, "child_not_open");
  assert.equal(result.delivery, "not-dispatched");
  assert.equal(result.uncertain, false, "a settled refusal stays a definite non-delivery");
});

test("the one-click follow-up rejects a success without the host-derived details", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.uncertain, true,
    "a success the host cannot confirm is never presented as a sent message");
  assert.match(result.error, /granted follow-up details/);
});

test("the one-click follow-up rejects details for a different session", async () => {
  const { bridge } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
    grantedFollowUp: { ...grantedFollowUp, childId: "ct_other_child" },
  } }));
  const result = await bridge.sendGrantedFollowUp(grantedFollowUpPayload);
  assert.equal(result.uncertain, true);
  assert.match(result.error, /granted follow-up details/);
});

test("the one-click follow-up requires a session and a prepared message", async () => {
  const { bridge, calls } = installBridge(grantedFollowUpResponse({ ok: true, json: {} }));
  for (const payload of [
    { conversationId: "fixture-task", message: "prepared follow-up" },
    { conversationId: "fixture-task", childId: "ct_fixture_child", message: "" },
    { conversationId: "fixture-task", childId: "ct_fixture_child", message: "   " },
  ]) {
    const result = await bridge.sendGrantedFollowUp(payload);
    assert.ok(result.error, "an incomplete follow-up is refused locally");
  }
  assert.equal(calls.filter((call) => call.route === ROUTES.sendGrantedFollowUp).length, 0,
    "a local refusal never reaches the host follow-up route");
});

test("the one-click follow-up forwards only an explicit direct-branch confirmation", async () => {
  const { bridge, calls } = installBridge(grantedFollowUpResponse({ ok: true, json: {
    childId: "ct_fixture_child", status: "running", delivery: "response-observed",
    grantedFollowUp: { ...grantedFollowUp, targetMode: "current-branch" },
  } }));
  await bridge.sendGrantedFollowUp({ ...grantedFollowUpPayload, acknowledgedDirectBranch: true });
  const confirmed = calls.find((call) => call.route === ROUTES.sendGrantedFollowUp);
  assert.equal(confirmed.params.acknowledgedDirectBranch, true);
  await bridge.sendGrantedFollowUp({ ...grantedFollowUpPayload, acknowledgedDirectBranch: "yes" });
  const unconfirmed = calls.filter((call) => call.route === ROUTES.sendGrantedFollowUp).at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(unconfirmed.params, "acknowledgedDirectBranch"), false,
    "a non-boolean value is never forwarded as a direct-write confirmation");
});

test("the one-click start confirms a granted assigned workspace folder", async () => {
  const workspace = { path: "/owner/folder", access: "read-write" };
  const { bridge } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart: { ...grantedStart, targetMode: "current-branch", workspace },
  } }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.delivered, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.grantedStart.workspace)), workspace);
});

test("the one-click start rejects a malformed granted workspace", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart: { ...grantedStart, workspace: { path: 7, access: "read-write" } },
  } }));
  const result = await bridge.startGrantedChild(grantedStartPayload);
  assert.equal(result.uncertain, true,
    "an unconfirmed workspace is never presented as a started child");
  assert.match(result.error, /granted start details/);
});

test("the one-click start forwards a granted model and effort selection", async () => {
  const selected = { ...grantedStart, effortId: "low" };
  const { bridge, calls } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart: selected,
  } }));
  const result = await bridge.startGrantedChild({ ...grantedStartPayload,
    modelId: "minimax-code", effortId: "low" });
  assert.equal(result.delivered, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.grantedStart)), selected);
  const startCall = calls.find((call) => call.route === ROUTES.startGrantedChild);
  assert.equal(startCall.params.modelId, "minimax-code");
  assert.equal(startCall.params.effortId, "low");
});

test("the one-click start rejects a host echo for a different granted tuple", async () => {
  const { bridge } = installBridge(grantedStartResponse({ ok: true, json: {
    childId: "ct_fixture", status: "running", delivery: "response-observed",
    grantedStart: { ...grantedStart, effortId: "high" },
  } }));
  const result = await bridge.startGrantedChild({ ...grantedStartPayload,
    modelId: "minimax-code", effortId: "low" });
  assert.equal(result.uncertain, true);
  assert.match(result.error, /granted start details/);
});

test("the one-click start requires model and effort together", async () => {
  const { bridge, calls } = installBridge(grantedStartResponse({ ok: true, json: {} }));
  const result = await bridge.startGrantedChild({ ...grantedStartPayload,
    modelId: "minimax-code" });
  assert.ok(result.error, "half a tuple is refused locally");
  assert.equal(calls.filter((call) => call.route === ROUTES.startGrantedChild).length, 0,
    "a local refusal never reaches the host start route");
});

test("the queued edit bridge sends only the exact child, message and replacement", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.editQueuedFollowUp) return { ok: true, json: {
      edited: true, childId: "ct_fixture_child", messageId: "m_1", text: "edited words",
      state: "queued", delivery: "queued", queuedAt: "2026-01-01T10:00:00Z" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.editQueuedFollowUp({ conversationId: "fixture-task",
    childId: "ct_fixture_child", messageId: "m_1", message: "edited words" });
  assert.equal(result.edited, true);
  assert.equal(result.text, "edited words");
  const call = calls.find((entry) => entry.route === ROUTES.editQueuedFollowUp);
  assert.deepEqual(JSON.parse(JSON.stringify(call.params)), {
    conversationId: "fixture-task", childId: "ct_fixture_child",
    messageId: "m_1", message: "edited words" });
});

test("the queued edit bridge forwards a text revision and returns the new one", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.editQueuedFollowUp) return { ok: true, json: {
      edited: true, childId: "ct_fixture_child", messageId: "m_1", text: "edited words",
      revision: "a".repeat(64), state: "queued", delivery: "queued",
      queuedAt: "2026-01-01T10:00:00Z" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.editQueuedFollowUp({ conversationId: "fixture-task",
    childId: "ct_fixture_child", messageId: "m_1", message: "edited words",
    expectedRevision: "b".repeat(64) });
  assert.equal(result.edited, true);
  assert.equal(result.revision, "a".repeat(64), "the host-confirmed revision reaches the panel");
  const call = calls.find((entry) => entry.route === ROUTES.editQueuedFollowUp);
  assert.deepEqual(JSON.parse(JSON.stringify(call.params)), {
    conversationId: "fixture-task", childId: "ct_fixture_child",
    messageId: "m_1", message: "edited words", expectedRevision: "b".repeat(64) });
});

test("the queued delete bridge reports an idempotent already-deleted retry", async () => {
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.deleteQueuedFollowUp) return { ok: true, json: {
      deleted: true, alreadyDeleted: true, childId: "ct_fixture_child", messageId: "m_1" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.deleteQueuedFollowUp({ conversationId: "fixture-task",
    childId: "ct_fixture_child", messageId: "m_1" });
  assert.equal(result.deleted, true);
  assert.equal(result.alreadyDeleted, true, "a retried delete is distinguished from a first delete");
});

test("the queued delete bridge sends only the exact child and message", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.deleteQueuedFollowUp) return { ok: true, json: {
      deleted: true, childId: "ct_fixture_child", messageId: "m_1" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.deleteQueuedFollowUp({ conversationId: "fixture-task",
    childId: "ct_fixture_child", messageId: "m_1" });
  assert.equal(result.deleted, true);
  const call = calls.find((entry) => entry.route === ROUTES.deleteQueuedFollowUp);
  assert.deepEqual(JSON.parse(JSON.stringify(call.params)), {
    conversationId: "fixture-task", childId: "ct_fixture_child", messageId: "m_1" });
});

test("queued edit and delete reject incomplete payloads locally", async () => {
  const { bridge, calls } = installBridge((route) => ({ ok: true, json: {} }));
  for (const payload of [
    { conversationId: "fixture-task", childId: "ct_fixture_child", message: "x" },
    { conversationId: "fixture-task", messageId: "m_1", message: "x" },
    { conversationId: "fixture-task", childId: "ct_fixture_child", messageId: "m_1", message: "  " },
  ]) {
    assert.ok((await bridge.editQueuedFollowUp(payload)).error);
  }
  for (const payload of [
    { conversationId: "fixture-task", childId: "ct_fixture_child" },
    { conversationId: "fixture-task", messageId: "m_1" },
  ]) {
    assert.ok((await bridge.deleteQueuedFollowUp(payload)).error);
  }
  assert.equal(calls.filter((call) => call.route === ROUTES.editQueuedFollowUp || call.route === ROUTES.deleteQueuedFollowUp).length, 0,
    "a local refusal never reaches the host queue routes");
});

test("the queued text load sends only the exact child and message and requires completeness", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.readQueuedFollowUpText) return { ok: true, json: {
      childId: "ct_fixture_child", messageId: "m_1", text: "x".repeat(10), textBytes: 10,
      textComplete: true, queuedAt: null, state: "queued", delivery: "queued" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.readQueuedFollowUpText({ conversationId: "fixture-task",
    childId: "ct_fixture_child", messageId: "m_1" });
  assert.equal(result.textComplete, true);
  const call = calls.find((entry) => entry.route === ROUTES.readQueuedFollowUpText);
  assert.deepEqual(JSON.parse(JSON.stringify(call.params)), {
    conversationId: "fixture-task", childId: "ct_fixture_child", messageId: "m_1" });
  // Incomplete host replies never surface as viewable full text.
  const incomplete = await (async () => {
    const second = installBridge((route) => {
      if (route === ROUTES.readQueuedFollowUpText) return { ok: true, json: {
        childId: "ct_fixture_child", messageId: "m_1", text: "partial", textComplete: false } };
      return { ok: false, error: "the fixture host has no inventory" };
    });
    return second.bridge.readQueuedFollowUpText({ conversationId: "fixture-task",
      childId: "ct_fixture_child", messageId: "m_1" });
  })();
  assert.ok(incomplete.error, "an incomplete reply must be a bridge error");
});

test("send forwards validated originTurnId and omits unknown or malformed originTurnId without blocking", async () => {
  const { bridge, calls } = installBridge(ownerSendResponse({
    ok: true,
    json: { childId: "child-resumed", status: "running", continued: true, resumed: true, promptFree: true },
  }));
  const ok = await bridge.send({
    conversationId: "fixture-task",
    childId: null,
    resumeChildId: "child-resumed",
    label: "Resumed child",
    agentKind: "mcode",
    agentConfig: grantedStart,
    targetMode: "read-only",
    message: "",
    originTurnId: "  turn-current-1  ",
  });
  assert.ok(!ok.error, ok.error);
  assert.equal(calls.find((call) => call.route === ROUTES.send).params.originTurnId, "turn-current-1");

  for (const invalidOrigin of ["", "unknown", "bad/turn", null, undefined]) {
    const omittedCalls = installBridge(ownerSendResponse({
      ok: true,
      json: { childId: "child-resumed", status: "running", continued: true, resumed: true, promptFree: true },
    }));
    const res = await omittedCalls.bridge.send({
      conversationId: "fixture-task",
      childId: null,
      resumeChildId: "child-resumed",
      agentKind: "mcode",
      agentConfig: grantedStart,
      targetMode: "read-only",
      message: "",
      originTurnId: invalidOrigin,
    });
    assert.ok(!res.error, res.error);
    const sendCall = omittedCalls.calls.find((call) => call.route === ROUTES.send);
    assert.equal(Object.prototype.hasOwnProperty.call(sendCall.params, "originTurnId"), false);
  }
});

test("only stored activity lists forward the opt-in fresh reader flag", async () => {
  const requests = [];
  const { bridge } = installBridge((route, payload) => {
    if (route !== ROUTES.list) return { ok: false, error: "fixture route unavailable" };
    requests.push(payload?.params ?? payload);
    return { ok: true, json: { children: [] } };
  });
  const conversationId = "saved-effort-scope";
  await bridge.list({ conversationId, freshStored: true });
  await bridge.list({ conversationId, storedFallback: true });
  await bridge.list({ conversationId, storedFallback: true, freshStored: true });
  assert.deepEqual(requests.map(({ storedFallback, freshStored }) => [storedFallback, freshStored]), [
    [undefined, undefined], [true, undefined], [true, true],
  ]);
});

test("activity lists distinguish authoritative emptiness from malformed or foreign data", async () => {
  const conversationId = "activity-list-chat";
  let projection = {};
  const { bridge } = installBridge((route) => route === ROUTES.list
    ? { ok: true, json: projection }
    : { ok: false, error: "fixture route unavailable" });
  const list = () => bridge.list({ conversationId });
  assert.match((await list()).error, /no verified session list/);
  projection = { children: [{ childId: "foreign-activity", parentTaskId: "different-chat" }] };
  assert.match((await list()).error, /no verified session list/);
  projection = { children: [] };
  assert.equal((await list()).children.length, 0);
});

test("list and read sanitize resumeTurnIds and drop them from unresumed records", async () => {
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.list) {
      return {
        ok: true,
        json: {
          children: [
            {
              childId: "child-resumed",
              parentTaskId: "fixture-task",
              resumed: true,
              resumeTurnIds: ["turn-1", "bad/turn", 123, "turn-2", "turn-1"],
            },
            {
              childId: "child-plain",
              parentTaskId: "fixture-task",
              resumed: false,
              resumeTurnIds: ["turn-1"],
            },
          ],
        },
      };
    }
    if (route === ROUTES.read) {
      return {
        ok: true,
        json: {
          child: {
            childId: "child-plain",
            parentTaskId: "fixture-task",
            resumeTurnIds: ["turn-1"],
          },
          storedOnly: true,
        },
      };
    }
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const listed = await bridge.list({ conversationId: "fixture-task" });
  assert.ok(!listed.error, listed.error);
  assert.deepEqual(JSON.parse(JSON.stringify(listed.children[0].resumeTurnIds)), ["turn-2", "turn-1"]);
  assert.equal(Object.prototype.hasOwnProperty.call(listed.children[1], "resumeTurnIds"), false);

  const read = await bridge.read({ conversationId: "fixture-task", childId: "child-plain" });
  assert.ok(!read.error, read.error);
  assert.equal(Object.prototype.hasOwnProperty.call(read.child, "resumeTurnIds"), false);
});

test("the read route forwards the retained message positions and the page total", async () => {
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.read) return { ok: true, json: {
      child: { childId: "ct_fixture_child", parentTaskId: "fixture-task" },
      storedOnly: true,
      history: { entries: [], nextBeforeSeq: null, head: { seq: 4, hash: "a" } },
      historyTotal: 7,
      messagePositions: { "m-1": { seq: 3, index: 0 } } } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const value = await bridge.read({ conversationId: "fixture-task",
    childId: "ct_fixture_child", includeHistory: true });
  assert.ok(!value.error, value.error);
  // The panel places a projection row among the journal-ordered rows with
  // these positions, so the bridge must not drop them.
  assert.deepEqual(JSON.parse(JSON.stringify(value.messagePositions)),
    { "m-1": { seq: 3, index: 0 } },
    "the retained message positions reach the panel");
  assert.equal(value.historyTotal, 7, "the total of the page's snapshot reaches the panel");
});

test("the read route carries the expected head of a continuation", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.read) return { ok: true, json: {
      child: { childId: "ct_fixture_child", parentTaskId: "fixture-task" } } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  await bridge.read({ conversationId: "fixture-task", childId: "ct_fixture_child",
    includeHistory: true, historyBeforeSeq: 5, historyExpectSeq: 9, historyExpectHash: "b" });
  const call = calls.find((entry) => entry.route === ROUTES.read);
  assert.equal(call.params.historyExpectSeq, 9, "the expected head reaches the host");
  assert.equal(call.params.historyExpectHash, "b", "the expected head hash reaches the host");
});

test("linked replacement forwards only the exact predecessor and an owner block", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.startLinkedReplacement) return { ok: false,
      code: "replacement_replay_blocked", delivery: "not-dispatched",
      error: "the latest prompt was already observed", childId: "ct_predecessor",
      replacement: { blocked: true, code: "prompt-observed", reason: "the latest prompt was already observed",
        promptMessageId: "m_prompt", promptDigest: "a".repeat(64), promptObserved: true,
        promptText: "review the diff" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.startLinkedReplacement({ conversationId: "fixture-task",
    childId: "ct_predecessor", idempotencyKey: "linked-key", acknowledgedDirectBranch: true,
    message: "renderer must not supply a prompt" });
  assert.equal(result.blocked, true);
  assert.equal(result.code, "replacement_replay_blocked");
  assert.equal(result.replacement.promptObserved, true);
  assert.equal(result.replacement.safeToReplay, false);
  const call = calls.find((entry) => entry.route === ROUTES.startLinkedReplacement);
  assert.ok(call, "the linked replacement route is used");
  assert.equal(call.params.childId, "ct_predecessor");
  assert.equal(call.params.idempotencyKey, "linked-key");
  assert.equal(call.params.acknowledgedDirectBranch, true);
  assert.equal(call.params.message, undefined, "the renderer never supplies the replayed prompt");
});

test("linked replacement accepts only a host-confirmed successor link", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.startLinkedReplacement) return { ok: true, json: {
      childId: "ct_successor", status: "running", delivery: "accepted",
      reopenedFromChildId: "ct_predecessor", linkedReplacement: true,
      promptMessageId: "m_prompt", promptDigest: "b".repeat(64) } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.startLinkedReplacement({ conversationId: "fixture-task",
    childId: "ct_predecessor", idempotencyKey: "linked-key" });
  assert.equal(result.childId, "ct_successor");
  assert.equal(result.reopenedFromChildId, "ct_predecessor");
  assert.equal(result.linkedReplacement, true);
  assert.equal(result.promptMessageId, "m_prompt");
  assert.equal(calls.filter((entry) => entry.route === ROUTES.startLinkedReplacement).length, 1);
});

test("linked replacement inspection exposes the host recovery reason before any dispatch", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.inspectLinkedReplacement) return { ok: true, json: {
      available: false, childId: "ct_predecessor", status: "failed",
      code: "replacement_resume_available", action: "resume",
      recoveryLabel: "Resume session",
      reason: "The original session is still resumable. Use Resume session; replacement is the final resort.",
    } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.inspectLinkedReplacement({ conversationId: "fixture-task",
    childId: "ct_predecessor" });
  assert.equal(result.available, false);
  assert.equal(result.action, "resume");
  assert.equal(result.recoveryLabel, "Resume session");
  assert.match(result.reason, /still resumable/);
  const call = calls.find((entry) => entry.route === ROUTES.inspectLinkedReplacement);
  assert.ok(call, "the inspection route is used");
  assert.equal(call.params.childId, "ct_predecessor");
});

test("linked replacement start returns the same host unavailability instead of dispatching", async () => {
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.startLinkedReplacement) return { ok: false,
      code: "replacement_recovery_in_progress", delivery: "not-dispatched",
      error: "Automatic recovery is still trying the original session",
      childId: "ct_predecessor",
      replacement: { available: false, blocked: false,
        code: "replacement_recovery_in_progress", action: "wait",
        recoveryLabel: "Wait for automatic recovery",
        reason: "Automatic recovery is still trying the original session." } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.startLinkedReplacement({ conversationId: "fixture-task",
    childId: "ct_predecessor", idempotencyKey: "linked-key" });
  assert.equal(result.error, "Automatic recovery is still trying the original session");
  assert.equal(result.replacement.available, false);
  assert.equal(result.replacement.action, "wait");
  assert.equal(result.replacement.blocked, false);
});

test("council layout preference reads and writes even while ACP is off", async () => {
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.readAcpCouncilLayout) return { ok: true, json: { layout: "classic", source: "default" } };
    if (route === ROUTES.writeAcpCouncilLayout) return { ok: true, json: { layout: params.layout, source: "file", persisted: true } };
    return { ok: false, error: "ACP is off" };
  }, { acpEnabled: false });
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const initial = await bridge.readAcpCouncilLayout();
  assert.deepEqual(plain(initial), { layout: "classic", source: "default" });
  const invalid = await bridge.writeAcpCouncilLayout({ layout: "invalid" });
  assert.equal(invalid.error !== undefined, true);
  assert.match(invalid.error, /classic or ledger/);
  const saved = await bridge.writeAcpCouncilLayout({ layout: "ledger" });
  assert.deepEqual(plain(saved), { layout: "ledger", persisted: true, source: "file" });
  assert.deepEqual(
    calls.map((c) => c.route).filter((route) => route === ROUTES.readAcpCouncilLayout || route === ROUTES.writeAcpCouncilLayout),
    [ROUTES.readAcpCouncilLayout, ROUTES.writeAcpCouncilLayout]
  );
});
test("the app-wide Council mode reads and writes while ACP is off and needs an explicit enforce confirmation", async () => {
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.readCouncilProductionMode)
      return { ok: true, json: { mode: "off", status: "off", version: 1, protocolPinned: false } };
    if (route === ROUTES.setCouncilProductionMode)
      return { ok: true, json: { mode: params.mode, status: params.mode, previous: "off",
        changed: params.mode !== "off", version: 1, protocolPinned: false } };
    return { ok: false, error: "ACP is off" };
  }, { acpEnabled: false });
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const initial = await bridge.readCouncilProductionMode();
  assert.deepEqual(plain(initial), { mode: "off", status: "off", version: 1, protocolPinned: false });

  // A mode the owner does not have never leaves the renderer.
  const unknown = await bridge.setCouncilProductionMode({ mode: "strict" });
  assert.match(unknown.error, /off, observe or enforce/);

  const saved = await bridge.setCouncilProductionMode({ mode: "observe" });
  assert.deepEqual(plain(saved), { mode: "observe", status: "observe", changed: true, previous: "off",
    version: 1, protocolPinned: false });
  const savedCall = calls.find((entry) => entry.route === ROUTES.setCouncilProductionMode);
  assert.equal(savedCall.params.mode, "observe");
  assert.equal(savedCall.params.confirmEnforce, false);

  // Enforce carries the explicit confirmation beside the mode.
  const enforced = await bridge.setCouncilProductionMode({ mode: "enforce", confirmEnforce: true });
  assert.equal(enforced.mode, "enforce");
  const enforceCall = calls.filter((entry) => entry.route === ROUTES.setCouncilProductionMode).pop();
  assert.equal(enforceCall.params.confirmEnforce, true);
  assert.equal(enforceCall.params.mode, "enforce");
});

test("the renderer bridge refuses a Council mode the host did not confirm", async () => {
  const { bridge } = installBridge(() => ({ ok: true, json: { mode: "strict" } }), { acpEnabled: false });
  const refused = await bridge.readCouncilProductionMode();
  assert.match(refused.error, /did not confirm the Council mode/);
});

test("renderer interrupt requires the exact child and confirmed retained session", async () => {
  const { bridge } = installBridge((_route, params) => response(params));
  const scope = { childId: "active-child", conversationId: "parent", messageId: "active-prompt" };
  let response = () => ({ ok: true, json: { childId: "other-child", interrupted: true, sessionRetained: true } });
  assert.equal(typeof (await bridge.interruptTurn(scope)).error, "string");
  response = params => ({ ok: true, json: { childId: params.childId, interrupted: true, sessionRetained: false } });
  assert.equal(typeof (await bridge.interruptTurn(scope)).error, "string");
  response = params => ({ ok: true, json: { childId: params.childId, interrupted: true, sessionRetained: true } });
  assert.equal((await bridge.interruptTurn(scope)).interrupted, true);
});

test("findNativeSessions validates scoped entries carrying provider and checkout", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.findNativeSessions) return { ok: true, json: {
      agentKind: "codex-acp", provider: "codex-acp", nextCursor: null, held: false, partial: true,
      heldScopeCount: 1, outOfScopeCount: 2,
      sessions: [{ sessionId: "native-1", childId: "ct_child", agentKind: "codex-acp",
        title: "Earlier work", updatedAt: "2026-01-01T00:00:00Z", projectRoot: "/project-a",
        checkout: "/project-a", targetMode: "read-only", modelId: "gpt-test", effortId: "low",
        status: "succeeded", canResume: true,
        branch: { available: false, adapterProven: true, reason: "held reason" } }] } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.findNativeSessions({ conversationId: "fixture-task" });
  assert.equal(result.provider, "codex-acp");
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].checkout, "/project-a");
  assert.equal(result.sessions[0].childId, "ct_child");
  assert.equal(result.sessions[0].branch.adapterProven, true);
  assert.equal(result.partial, true, "partial native results stay exposed across the bridge");
  assert.equal(result.heldScopeCount, 1);
  const call = calls.find((entry) => entry.route === ROUTES.findNativeSessions);
  assert.ok(call, "the native sessions route is used");
  assert.equal(call.params.conversationId, "fixture-task");
  assert.equal(call.params.agentKind, "codex-acp");
});

test("branchNativeSession sends only Desktop identities and returns no provider session ID", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.branchNativeSession) return { ok: true, json: {
      childId: "ct_branch", branchedFromChildId: "ct_child", agentKind: "codex-acp",
      provider: "codex-acp", projectRoot: "/project-a", checkout: "/project-a",
      targetMode: "read-only", canResume: true, sessionId: "must-not-leak" } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.branchNativeSession({ conversationId: "fixture-task", childId: "ct_child", sessionId: "must-not-be-sent" });
  assert.equal(result.childId, "ct_branch");
  assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
  const call = calls.find((entry) => entry.route === ROUTES.branchNativeSession);
  assert.ok(call, "the native branch route is used");
  assert.equal(call.params.conversationId, "fixture-task");
  assert.equal(call.params.agentKind, "codex-acp");
  assert.equal(call.params.childId, "ct_child");
  assert.deepEqual(Object.keys(call.params).sort(), ["agentKind", "childId", "conversationId"]);
});

test("findNativeSessions rejects entries without an exact checkout", async () => {
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.findNativeSessions) return { ok: true, json: {
      sessions: [{ sessionId: "native-1", childId: "ct_child", agentKind: "codex-acp",
        projectRoot: "/project-a" }] } };
    return { ok: false, error: "the fixture host has no inventory" };
  });
  const result = await bridge.findNativeSessions({ conversationId: "fixture-task" });
  assert.equal(typeof result.error, "string");
});

test("the renderer bridge keeps the host request bridge when it shares the composer chunk", t => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const {
    transportModule, consumerModule, hostMessageEntry, transportChunk,
  } = require("../../tests/fixtures/rspack-ipc-request.cjs");
  const { findCodexRequestWebviewAsset } = require("../../scripts/patches/lib/assets.js");
  const { applyAcpHostRendererBridgePatch } = require("./host-renderer-bridge.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "composer-bridge-repair-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "panel.js"), "/*codexLinuxAcpTaskUiV1*/");
  fs.writeFileSync(path.join(assets, "entry.js"), hostMessageEntry());
  const shared = path.join(assets, "shared.js");
  const chunk = parameters => transportChunk(897228, transportModule(), consumerModule(),
    "Composer(" + parameters + "){/*codexLinuxAcpTurnPickerV1*/" +
    "let f={CodexComposerAdapter:()=>__codexLinuxAcpTurnPicker.Entry};}");

  const drifted = chunk("e,t");
  fs.writeFileSync(shared, drifted);
  const refused = applyAcpHostRendererBridgePatch(root);
  assert.equal(refused.changed, 0);
  assert.match(refused.reason, /shared composer request binding unavailable/);
  assert.equal(fs.readFileSync(shared, "utf8"), drifted);

  const pristine = chunk("e,t,n");
  fs.writeFileSync(shared, pristine);
  assert.equal(applyAcpHostRendererBridgePatch(root).changed, 1);
  const applied = fs.readFileSync(shared, "utf8");
  assert.match(applied, /codexLinuxAcpTaskUiHostBridgeV1/);
  assert.equal(findCodexRequestWebviewAsset(assets).ipcAdapter, true);

  // A bridge whose export entry is lost is refused, never silently repaired.
  const damaged = applied.replace("codexDesktopLinuxRequest:()=>codexDesktopLinuxRequest", "");
  assert.notEqual(damaged, applied);
  fs.writeFileSync(shared, damaged);
  assert.throws(() => findCodexRequestWebviewAsset(assets), /Incomplete Codex host request bridge/);
  const refusedAgain = applyAcpHostRendererBridgePatch(root);
  assert.equal(refusedAgain.changed, 0);
  assert.match(refusedAgain.reason, /host request module not isolated/);
  assert.equal(fs.readFileSync(shared, "utf8"), damaged);

  fs.writeFileSync(shared, applied);
  assert.equal(applyAcpHostRendererBridgePatch(root).changed, 0);
  assert.equal(fs.readFileSync(shared, "utf8"), applied);
  assert.equal(findCodexRequestWebviewAsset(assets).ipcAdapter, true);
});

test("chooseFolder forwards exact scope and returns only validated picks", async () => {
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.chooseFolder) {
      if (params.kind === "workspace" && params.defaultPath === "/picked-start") {
        return { ok: true, json: { canceled: false, path: "/picked", kind: "workspace", valid: true } };
      }
      if (params.kind === "report") return { ok: true, json: { canceled: true, path: null } };
      return { ok: false, error: "The picked folder could not be validated" };
    }
    return { ok: false, error: "unexpected fixture route" };
  });
  const picked = await bridge.chooseFolder({ conversationId: "task", kind: "workspace",
    workspace: { path: "/old", access: "read-only" }, projectRoot: "/proj", defaultPath: "/picked-start" });
  // The bridge result is built inside the VM, so compare across the context
  // boundary through JSON (strict equality would fail on prototypes alone).
  assert.deepEqual(JSON.parse(JSON.stringify(picked)), { canceled: false, path: "/picked", kind: "workspace", valid: true });
  const forwarded = calls.filter(call => call.route === ROUTES.chooseFolder);
  assert.equal(forwarded.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(forwarded[0].params)), { conversationId: "task", kind: "workspace",
    workspace: { path: "/old", access: "read-only" }, projectRoot: "/proj", defaultPath: "/picked-start" });
  assert.deepEqual(calls.filter(call => [ROUTES.prepareGrant, ROUTES.grantCommit].includes(call.route)), []);
  await bridge.chooseFolder({ kind: "workspace", projectRoot: "/proj", projectFolder: true });
  assert.equal(calls.filter(call => call.route === ROUTES.chooseFolder).at(-1).params.projectFolder, true,
    "a project subfolder pick asks the host for the binder's checks");
  assert.deepEqual(JSON.parse(JSON.stringify(await bridge.chooseFolder({ kind: "report" }))), { canceled: true });
  assert.match((await bridge.chooseFolder({ kind: "workspace" })).error, /could not be validated/);
  const malformed = await bridge.chooseFolder({ kind: "other" });
  assert.match(malformed.error, /workspace or report/);
  assert.equal(calls.filter(call => call.route === ROUTES.chooseFolder).length, 4);
});

test("rebindCheckout exposes flat ok/error UI contract, works with ACP off, validates replies, and never starts or sends", async () => {
  // 1. Works when ACP is OFF (startup disabled) and preserves flat {ok, projectRoot} / {ok, error}.
  const offSource = rendererBridgeSource({
    requestAsset: "request-fixture.js",
    requestExportName: "createHostRequest",
    requestModuleId: "request-fixture-module",
    requestChunkId: 0,
    requireName: "__fixtureRequire",
    initialEnabledForTests: false,
  });
  assert.doesNotThrow(() => new vm.Script(offSource));
  const offCalls = [];
  let hostMode = "ok";
  const offSandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
    __fixtureRequire: () => ({
      createHostRequest: (route, options) => {
        offCalls.push({ route, params: options.params });
        if (route === ROUTES.acpStartupStatus) {
          return Promise.resolve({ ok: true, json: { enabled: false, defaultEnabled: false, revision: 1, chats: {} } });
        }
        if (route === ROUTES.rebindCheckout) {
          if (hostMode === "ok") {
            return Promise.resolve({ ok: true, json: { projectRoot: options.params.projectRoot } });
          }
          if (hostMode === "mismatch") {
            return Promise.resolve({ ok: true, json: { projectRoot: "/different-repo" } });
          }
          if (hostMode === "empty") {
            return Promise.resolve({ ok: true, json: {} });
          }
          if (hostMode === "refuse") {
            return Promise.resolve({ ok: false, error: "Cannot rebind checkout while the conversation is running" });
          }
          return Promise.reject(new Error("transport failed"));
        }
        return Promise.resolve({ ok: false, error: "unexpected fixture route" });
      },
    }),
  };
  offSandbox.__fixtureRequire.e = () => Promise.resolve();
  offSandbox.globalThis = offSandbox;
  vm.runInNewContext(offSource, offSandbox);
  const offBridge = offSandbox.__codexLinuxAcpTaskUiBridge;
  assert.equal(typeof offBridge.rebindCheckout, "function");

  const validReq = {
    threadId: "019a0000-0000-7000-8000-000000000001",
    previousProjectRoot: "/work/old-checkout",
    projectRoot: "/work/new-checkout",
  };
  offBridge.setAgentProjectRoot(validReq.previousProjectRoot);
  assert.equal(offBridge.agentProjectRoot, validReq.previousProjectRoot);
  const okResult = await offBridge.rebindCheckout(validReq);
  assert.deepEqual(JSON.parse(JSON.stringify(okResult)), { ok: true, projectRoot: "/work/new-checkout" });
  assert.equal(offBridge.agentProjectRoot, "/work/new-checkout", "renderer bridge updates active projectRoot on confirmed rebind");
  const sentRebinds = offCalls.filter(call => call.route === ROUTES.rebindCheckout);
  assert.equal(sentRebinds.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sentRebinds[0].params)), validReq);

  // 2. Client-side validation rejects malformed/remote/same-root/padded inputs without calling host.
  const badInputs = [
    null,
    { ...validReq, hostId: "remote-1" },
    { ...validReq, threadId: "../bad" },
    { ...validReq, previousProjectRoot: "relative/old" },
    { ...validReq, projectRoot: "relative/new" },
    { ...validReq, projectRoot: "/work/new-checkout/" },
    { ...validReq, projectRoot: " /work/new-checkout " },
    { ...validReq, projectRoot: validReq.previousProjectRoot },
  ];
  for (const bad of badInputs) {
    const res = JSON.parse(JSON.stringify(await offBridge.rebindCheckout(bad)));
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, "string");
  }
  assert.equal(offCalls.filter(call => call.route === ROUTES.rebindCheckout).length, 1);

  // 3. Host refusal, mismatched readback, missing readback, and transport error all resolve to flat {ok:false,error}.
  for (const [mode, pattern] of [
    ["refuse", /running/i],
    ["mismatch", /confirm/i],
    ["empty", /confirm/i],
    ["reject", /transport failed|request failed/i],
  ]) {
    hostMode = mode;
    const res = JSON.parse(JSON.stringify(await offBridge.rebindCheckout(validReq)));
    assert.equal(res.ok, false);
    assert.match(res.error, pattern);
  }

  // 4. Actionable state is preserved after failures: subsequent valid request succeeds.
  hostMode = "ok";
  const retryResult = await offBridge.rebindCheckout(validReq);
  assert.deepEqual(JSON.parse(JSON.stringify(retryResult)), { ok: true, projectRoot: "/work/new-checkout" });

  // 5. Never touches Start/Send/grant routes.
  const forbidden = [
    ROUTES.prepareGrant,
    ROUTES.grantCommit,
    ROUTES.commitOwnerDirectSend,
    ROUTES.send,
    ROUTES.startGrantedChild,
    ROUTES.sendGrantedFollowUp,
  ];
  assert.deepEqual(offCalls.filter(call => forbidden.includes(call.route)), []);
});

test("MiniMax grant preparation carries verified revisions forward without changing the selection", async () => {
  const selected = {
    kind: "mcode",
    modelId: "minimax/DeepSeek-Flash",
    effortId: "max",
    catalogRevision: "a".repeat(64),
    runtimeRevision: "b".repeat(64),
    accessMode: "sandboxed",
    targetMode: "read-only",
  };
  const refreshed = { catalogRevision: "c".repeat(64), runtimeRevision: "d".repeat(64) };

  for (const [changes, accepted] of [
    [refreshed, true],
    [{ ...refreshed, effortId: "high" }, false],
    [{ ...refreshed, accessMode: "trusted-full-host" }, false],
    [{ ...refreshed, targetMode: "current-branch" }, false],
    [{ ...refreshed, catalogRevision: "invalid" }, false],
  ]) {
    let aborted = false;
    const { bridge } = installBridge(async (route, options) => {
      if (route.endsWith("grant-abort")) {
        aborted = true;
        return { ok: true, json: { aborted: true, intentId: options.params.intentId } };
      }
      if (route.endsWith("grant-prepare")) {
        return { ok: true, json: {
          prepared: true,
          intentId: "mock-preparation",
          expiresAtMs: Date.now() + 10000,
          councilSelectionScope: "turn",
          agentKinds: ["mcode"],
          agentConfigs: [{ ...selected, ...changes }],
          diagnostics: [],
          browserAgents: [],
        } };
      }
      return { ok: true, json: {} };
    });
    const result = await bridge.prepareGrant({ agentKinds: ["mcode"], agentConfigs: [selected] });
    if (accepted) {
      assert.equal(result.prepared, true);
      assert.deepEqual(JSON.parse(JSON.stringify(result.agentConfigs)), [{ ...selected, ...refreshed }]);
    } else {
      assert.match(result.error, /did not confirm this pre-submit ACP selection for MiniMax Code/);
    }
    assert.equal(aborted, !accepted);
  }
});

test("a Claude sign-in check is recorded for the account while the active project has no Claude row", async () => {
  const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const [earlier, renewed, later] = [at(-1), at(1), at(2)];
  const claude = (expiresAt) => ({ kind: "claude-code", label: "Claude Code", eligible: true, status: "ready",
    modelOptions: [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }],
    credentialExpiry: { expiresAt, reason: "fixture" } });
  let current = earlier, inventoryGate = null;
  const { bridge } = installBridge(async (route) => {
    if (route === ROUTES.checkClaudeSignIn) return { ok: true, json: { phase: "signed-out" } };
    if (route === ROUTES.readAgentAuthStatus) return { ok: true, json: { entries: [{ kind: "claude-code",
      credentialExpiry: { expiresAt: current, reason: "fixture" } }] } };
    const row = claude(current);
    if (inventoryGate) await inventoryGate.promise;
    return { ok: true, json: { agents: [row], eligibleAgents: [row] } };
  });
  const seen = (root) => bridge.agentInventoryForProject(root).agents
    .find((row) => row.kind === "claude-code")?.credentialExpiry?.expiresAt;
  bridge.setAgentProjectRoot("/work/first");
  await bridge.refreshEligibleAgents({ force: true });
  assert.equal(seen("/work/first"), earlier);

  // Hold the second project's inventory, read before the renewal, so the check
  // and its sign-in read both settle while that project has no Claude row.
  let open;
  inventoryGate = { promise: new Promise((resolve) => { open = resolve; }) };
  bridge.setAgentProjectRoot("/work/second");
  const loading = bridge.refreshEligibleAgents({ force: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen("/work/second"), undefined, "the active project has no Claude row yet");
  current = renewed;
  await bridge.checkClaudeSignIn();
  // The first project already shows this deadline when the verdict arrives, so
  // the verdict takes it as its baseline and it cannot later look like a renewal.
  assert.equal(seen("/work/first"), renewed, "the earlier renewal is visible with the verdict");

  // The inventory that started before the check must not undo it.
  open();
  await loading;
  inventoryGate = null;
  assert.equal(seen("/work/second"), renewed, "an older inventory keeps the newer sign-in");
  assert.equal(seen("/work/first"), renewed);

  // A genuinely later renewal still arrives.
  current = later;
  await bridge.refreshAgentAuthStatus({ afterCurrent: true });
  assert.equal(seen("/work/first"), later);
  assert.equal(seen("/work/second"), later);
});

test("a Claude status read replaces a past deadline and follows later access renewals", async () => {
  const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const [past, renewed] = [at(-1), at(1)], reason = "no login deadline recorded";
  const row = { kind: "claude-code", label: "Claude Code", eligible: true, status: "ready",
    modelOptions: [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }],
    credentialExpiry: { expiresAt: past, reason: null } };
  let current;
  const { bridge } = installBridge(async (route) => route === ROUTES.readAgentAuthStatus
    ? { ok: true, json: { entries: [{ kind: "claude-code", credentialExpiry: current }] } }
    : { ok: true, json: { agents: [row], eligibleAgents: [row] } });
  const seen = () => bridge.agentInventoryForProject("/work/first").agents
    .find((agent) => agent.kind === "claude-code").credentialExpiry;
  bridge.setAgentProjectRoot("/work/first");
  await bridge.refreshEligibleAgents({ force: true });
  for (const accessExpiresAt of [past, renewed]) {
    current = { expiresAt: null, accessExpiresAt, reason };
    await bridge.refreshAgentAuthStatus();
    assert.equal(seen().expiresAt, null);
    assert.equal(seen().accessExpiresAt, accessExpiresAt);
    assert.equal(seen().reason, reason);
  }
});

test("a restored project view shows the latest account sign-in without another sign-in read", async () => {
  const expired = new Date(Date.now() - 60_000).toISOString(), renewed = new Date(Date.now() + 3_600_000).toISOString();
  const claude = (expiresAt) => ({ kind: "claude-code", label: "Claude Code", eligible: true, status: "ready",
    modelOptions: [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }],
    credentialExpiry: { expiresAt, reason: "fixture" } });
  // Renewal must reach the earlier chat's project, and a newer expiry must not be hidden by an older sign-in.
  for (const [first, later] of [[expired, renewed], [renewed, expired]]) {
    let current = first;
    const { bridge, calls } = installBridge((route) => {
      if (route === ROUTES.readAgentAuthStatus) return { ok: true, json: { entries: [] } };
      const row = claude(current);
      return { ok: true, json: { agents: [row], eligibleAgents: [row] } };
    });
    const expiryIn = (root) => {
      const view = bridge.agentInventoryForProject(root);
      // Admitted rows carry no sign-in fields, and restoring must not add them.
      return [view.agents[0].credentialExpiry.expiresAt, "credentialExpiry" in view.eligibleAgents[0]];
    };
    bridge.setAgentProjectRoot("/work/first");
    await bridge.refreshEligibleAgents({ force: true });
    assert.deepEqual(expiryIn("/work/first"), [first, false]);
    current = later;
    bridge.setAgentProjectRoot("/work/second");
    await bridge.refreshEligibleAgents({ force: true });
    assert.deepEqual(expiryIn("/work/second"), [later, false]);
    // Returning restores the saved project view before any read for it settles.
    assert.deepEqual(expiryIn("/work/first"), [later, false], "an inactive project reads the account's sign-in");
    // A project whose agents never loaded must not lose the update, and leaving
    // the restored view early must not save the old sign-in as current.
    bridge.setAgentProjectRoot("/work/unloaded");
    for (const root of ["/work/first", "/work/second", "/work/first"]) {
      bridge.setAgentProjectRoot(root);
      assert.deepEqual(expiryIn(root), [later, false]);
      assert.deepEqual(expiryIn("/work/first"), [later, false]);
    }
    assert.equal(calls.some(({ route }) => route === ROUTES.checkClaudeSignIn || route === ROUTES.refreshAgentAuth), false);
    await bridge.refreshEligibleAgents();
  }
});

test("expired Claude limited discovery bypasses the automatic model quiet window", async () => {
  const kind = "claude-code";
  const agent = { kind, label: "Claude Code", eligible: true, status: "ready",
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString(),
      limitedUntilMs: Date.now() - 1 },
    modelOptions: [{ id: "default", label: "Default", effortOptions: [{ id: "high", label: "High" }] }] };
  let refreshes = 0;
  const { bridge } = installBridge(route => {
    if (route === ROUTES.refreshAgentModels) {
      refreshes++;
      return { ok: true, json: { refreshed: true, kind, eligibleAgent: { kind, label: agent.label },
        agent: { ...agent, modelDiscovery: null } } };
    }
    return { ok: true, json: { agents: [agent], eligibleAgents: [agent] } };
  });
  await bridge.refreshEligibleAgents({ force: true });
  assert.equal(bridge.agents[0].modelDiscovery.limitedUntilMs, agent.modelDiscovery.limitedUntilMs);
  assert.equal((await bridge.refreshAgentModels({ kind, automatic: true })).refreshed, true);
  assert.equal((await bridge.refreshAgentModels({ kind, automatic: true })).cached, true);
  assert.equal(refreshes, 1);
});

test("the General settings surface reads the app-wide ACP state in one answer", async () => {
  const { bridge, calls } = installBridge((route) => {
    if (route === ROUTES.acpStartupStatus)
      return { ok: true, json: { enabled: true, defaultEnabled: true, revision: 7, chats: {} } };
    return { ok: false, error: "ACP is off" };
  }, undefined, { acpEnabled: false });
  const state = await bridge.readAcpAppWideState();
  assert.equal(state.enabled, true);
  assert.equal(state.defaultEnabled, true);
  assert.equal(state.revision, 7);
  const call = calls.find((entry) => entry.route === ROUTES.acpStartupStatus);
  assert.ok(call, "the app-wide read uses the host startup status");
  assert.equal(call.params.conversationId, undefined, "the app-wide read has no chat scope");
});

test("the app-wide ACP read refuses a reply the host did not confirm", async () => {
  const { bridge } = installBridge(() => ({ ok: true, json: { enabled: "yes" } }), undefined, { acpEnabled: false });
  const refused = await bridge.readAcpAppWideState();
  assert.match(refused.error, /did not confirm the app-wide ACP state/);
});

test("the app-wide ACP write carries no chat scope and keeps the startup order", async () => {
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.setAcpStartupEnabled)
      return { ok: true, json: { enabled: params.enabled, defaultEnabled: params.enabled, revision: 3, chats: {} } };
    return { ok: false, error: "ACP is off" };
  }, undefined, { acpEnabled: false });
  const result = await bridge.setAcpEnabled({ enabled: true });
  assert.equal(result.enabled, true);
  const call = calls.find((entry) => entry.route === ROUTES.setAcpStartupEnabled);
  assert.ok(call, "the app-wide write uses the host startup switch");
  assert.equal(call.params.conversationId, undefined, "the app-wide write has no chat scope");
  assert.equal(call.params.draftOnly, undefined, "the app-wide write is not a draft warm");
  // A caller that names no priority and no project keeps the host values.
  assert.equal(call.params.priorityKinds, undefined, "the startup order is not sent when it is not named");
  assert.equal(call.params.projectRoot, undefined, "the project root is not sent when it is not named");
  // A caller that names them still delivers them.
  await bridge.setAcpEnabled({ enabled: true, priorityKinds: ["muse"], projectRoot: "/fixture/project" });
  const named = calls.filter((entry) => entry.route === ROUTES.setAcpStartupEnabled).pop();
  assert.deepEqual(named.params.priorityKinds, ["muse"], "a named startup order is delivered");
  assert.equal(named.params.projectRoot, "/fixture/project", "a named project root is delivered");
});

test("every app-wide setting reaches its own host route without a chat scope", async () => {
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.acpStartupStatus)
      return { ok: true, json: { enabled: true, defaultEnabled: true, revision: 2, chats: {} } };
    if (route === ROUTES.setAcpStartupEnabled)
      return { ok: true, json: { enabled: params.enabled, defaultEnabled: params.enabled, revision: 3, chats: {} } };
    if (route === ROUTES.readAcpCouncilLayout)
      return { ok: true, json: { layout: "classic", source: "default" } };
    if (route === ROUTES.writeAcpCouncilLayout)
      return { ok: true, json: { layout: params.layout, source: "file", persisted: true } };
    if (route === ROUTES.readCouncilProductionMode)
      return { ok: true, json: { mode: "observe", status: "observe", version: 1, protocolPinned: false } };
    if (route === ROUTES.setCouncilProductionMode)
      return { ok: true, json: { mode: params.mode, status: params.mode, changed: true, previous: "observe",
        version: 1, protocolPinned: false } };
    return { ok: false, error: "ACP is off" };
  }, undefined, { acpEnabled: false });

  await bridge.readAcpAppWideState();
  await bridge.setAcpEnabled({ enabled: false });
  await bridge.readAcpCouncilLayout();
  await bridge.writeAcpCouncilLayout({ layout: "ledger" });
  await bridge.readCouncilProductionMode();
  await bridge.setCouncilProductionMode({ mode: "enforce", confirmEnforce: true });

  const seen = calls.map((entry) => entry.route);
  for (const route of [ROUTES.acpStartupStatus, ROUTES.setAcpStartupEnabled, ROUTES.readAcpCouncilLayout,
    ROUTES.writeAcpCouncilLayout, ROUTES.readCouncilProductionMode, ROUTES.setCouncilProductionMode])
    assert.ok(seen.includes(route), `${route} was reached`);
  for (const entry of calls) {
    if (entry.route !== ROUTES.setAcpStartupEnabled && entry.route !== ROUTES.writeAcpCouncilLayout &&
        entry.route !== ROUTES.setCouncilProductionMode) continue;
    assert.equal(entry.params.conversationId, undefined, "no app-wide setting carries a chat scope");
  }
});

const plain = (value) => JSON.parse(JSON.stringify(value));
const autopilotRevision = (n) => String(n).padStart(36, "0");
const autopilotChoice = (overrides = {}) => ({
  kind: "alpha",
  modelId: "model-a",
  effortId: "high",
  targetMode: "read-only",
  accessMode: "ordinary",
  toolNetworkDisabled: false,
  deepSeekTeamwork: false,
  liveSessionCount: 1,
  selected: false,
  ...overrides,
});

test("readAutopilotMode forwards validated availableChoices matching the host schema and strips extra fields", async () => {
  const live = autopilotChoice({ kind: "alpha", modelId: "model-live", liveSessionCount: 2, selected: true, unexpected: "strip-me" });
  const unstarted = autopilotChoice({ kind: "deepseek", modelId: "model-idle", effortId: "low", targetMode: "isolated-worktree",
    accessMode: "trusted-full-host", toolNetworkDisabled: true, deepSeekTeamwork: true, liveSessionCount: 0, selected: false });
  const responses = [
    { conversationId: "autopilot-task", enabled: true, revision: autopilotRevision(1), allowAll: false,
      includeUnstarted: true, choices: [], availableChoices: [] },
    { conversationId: "autopilot-task", enabled: true, revision: autopilotRevision(2), allowAll: true,
      includeUnstarted: false, choices: [live], availableChoices: [live, unstarted] },
    { conversationId: "autopilot-task", enabled: true, revision: autopilotRevision(3), allowAll: false,
      includeUnstarted: true, choices: [live, unstarted], availableChoices: [live, unstarted] },
  ];
  let index = 0;
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.readAutopilotMode) return { ok: true, json: responses[index++] };
    return { ok: false, error: "unexpected route" };
  });

  const empty = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.deepEqual(plain(empty.choices), []);
  assert.deepEqual(plain(empty.availableChoices), []);
  assert.equal(empty.includeUnstarted, true);

  const liveOnly = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.equal(liveOnly.choices.length, 1);
  assert.equal(liveOnly.availableChoices.length, 2);
  assert.equal(Object.hasOwn(liveOnly.choices[0], "unexpected"), false);
  assert.equal(Object.hasOwn(liveOnly.availableChoices[0], "unexpected"), false);
  assert.equal(liveOnly.availableChoices[1].deepSeekTeamwork, true);
  assert.equal(liveOnly.availableChoices[1].liveSessionCount, 0);
  assert.equal(liveOnly.availableChoices[1].accessMode, "trusted-full-host");
  assert.equal(liveOnly.availableChoices[1].toolNetworkDisabled, true);

  const included = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.equal(included.choices.length, 2);
  assert.equal(included.availableChoices.length, 2);
  included.choices[0].selected = false;
  assert.equal(included.availableChoices[0].selected, true, "choices and availableChoices do not alias the same objects");

  const maxList = Array.from({ length: 64 }, (_, i) => autopilotChoice({ kind: "agent", modelId: "m-" + i, liveSessionCount: 0 }));
  const { bridge: maxBridge } = installBridge((route) => {
    if (route === ROUTES.readAutopilotMode) {
      return { ok: true, json: { conversationId: "autopilot-task", enabled: false, revision: autopilotRevision(4),
        allowAll: false, includeUnstarted: true, choices: maxList, availableChoices: maxList } };
    }
    return { ok: false, error: "unexpected route" };
  });
  const bounded = await maxBridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.equal(bounded.availableChoices.length, 64);
  assert.equal(bounded.choices.length, 64);
});

test("readAutopilotMode fails closed on missing, malformed, duplicate, or inconsistent choice lists", async () => {
  const live = autopilotChoice({ kind: "alpha", modelId: "model-live", liveSessionCount: 1 });
  const unstarted = autopilotChoice({ kind: "beta", modelId: "model-idle", liveSessionCount: 0 });
  const oversized = Array.from({ length: 65 }, (_, i) => autopilotChoice({ kind: "many", modelId: "m-" + i, liveSessionCount: 0 }));
  const base = (overrides = {}) => ({
    conversationId: "autopilot-task",
    enabled: false,
    revision: autopilotRevision(1),
    allowAll: false,
    includeUnstarted: false,
    choices: [live],
    availableChoices: [live],
    ...overrides,
  });
  const badPayloads = [
    null,
    [],
    base({ availableChoices: undefined }),
    base({ availableChoices: null }),
    base({ availableChoices: {} }),
    base({ choices: undefined }),
    base({ choices: null }),
    base({ choices: [autopilotChoice({ kind: "" })], availableChoices: [autopilotChoice({ kind: "" })] }),
    base({ choices: [autopilotChoice({ modelId: 123 })], availableChoices: [autopilotChoice({ modelId: 123 })] }),
    base({ choices: [autopilotChoice({ effortId: "" })], availableChoices: [autopilotChoice({ effortId: "" })] }),
    base({ choices: [autopilotChoice({ targetMode: "host" })], availableChoices: [autopilotChoice({ targetMode: "host" })] }),
    base({ choices: [autopilotChoice({ accessMode: "admin" })], availableChoices: [autopilotChoice({ accessMode: "admin" })] }),
    base({ choices: [autopilotChoice({ toolNetworkDisabled: "no" })], availableChoices: [autopilotChoice({ toolNetworkDisabled: "no" })] }),
    base({ choices: [autopilotChoice({ deepSeekTeamwork: undefined })], availableChoices: [autopilotChoice({ deepSeekTeamwork: undefined })] }),
    base({ choices: [autopilotChoice({ liveSessionCount: -1 })], availableChoices: [autopilotChoice({ liveSessionCount: -1 })] }),
    base({ choices: [autopilotChoice({ liveSessionCount: 1.5 })], availableChoices: [autopilotChoice({ liveSessionCount: 1.5 })] }),
    base({ choices: [autopilotChoice({ liveSessionCount: undefined })], availableChoices: [autopilotChoice({ liveSessionCount: undefined })] }),
    base({ choices: [autopilotChoice({ selected: "yes" })], availableChoices: [autopilotChoice({ selected: "yes" })] }),
    base({ choices: [null], availableChoices: [null] }),
    base({ choices: [live], availableChoices: [live, live] }),
    base({ choices: [live], availableChoices: [live, ...oversized.slice(0, 64), autopilotChoice({ kind: "bad", modelId: "" })] }),
    base({ choices: [unstarted], availableChoices: [live] }),
    base({ choices: [{ ...live, selected: true }], availableChoices: [live] }),
    base({ includeUnstarted: false, choices: [live, unstarted], availableChoices: [live, unstarted] }),
    base({ includeUnstarted: false, choices: [], availableChoices: [live] }),
    base({ includeUnstarted: true, choices: [live], availableChoices: [live, unstarted] }),
  ];

  let index = 0;
  const { bridge } = installBridge((route) => {
    if (route === ROUTES.readAutopilotMode) return { ok: true, json: badPayloads[index++] };
    return { ok: false, error: "unexpected route" };
  });

  for (let i = 0; i < badPayloads.length; i++) {
    const result = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
    assert.deepEqual(plain(result), { error: "the host did not confirm ACP Autopilot state" }, "payload index " + i + " failed closed");
  }
});

test("readAutopilotMode preserves valid revision, manual choices and un-truncated oversized availableChoices", async () => {
  const live = autopilotChoice({ kind: "alpha", modelId: "model-live", liveSessionCount: 1 });
  const extras = Array.from({ length: 64 }, (_, i) => autopilotChoice({ kind: "many", modelId: "m-" + i, liveSessionCount: 0 }));
  const oversized = [live, ...extras];
  const revision = autopilotRevision(9);
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.readAutopilotMode) {
      return { ok: true, json: { conversationId: "autopilot-task", enabled: true, revision,
        allowAll: false, includeUnstarted: false, choices: [live], availableChoices: oversized } };
    }
    if (route === ROUTES.setAutopilotMode) {
      return { ok: true, json: { conversationId: params.conversationId, enabled: params.enabled,
        revision: autopilotRevision(10), conflict: false } };
    }
    return { ok: false, error: "unexpected route" };
  });

  const result = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.equal(result.error, undefined);
  assert.equal(result.revision, revision);
  assert.equal(result.choices.length, 1);
  assert.equal(result.availableChoices.length, 65, "oversized availableChoices is never truncated");
  assert.equal(result.availableChoices[64].modelId, "m-63");

  const manual = [{ kind: live.kind, modelId: live.modelId, effortId: live.effortId }];
  const updated = await bridge.setAutopilotMode({
    conversationId: "autopilot-task", enabled: true, allowAll: false, includeUnstarted: false,
    choices: manual, expectedRevision: result.revision,
  });
  assert.deepEqual(plain(updated), { conversationId: "autopilot-task", enabled: true,
    revision: autopilotRevision(10), conflict: false });

  const disabled = await bridge.setAutopilotMode({
    conversationId: "autopilot-task", enabled: false, allowAll: false, includeUnstarted: false,
    choices: [], expectedRevision: updated.revision,
  });
  assert.deepEqual(plain(disabled), { conversationId: "autopilot-task", enabled: false,
    revision: autopilotRevision(10), conflict: false });

  const setCalls = calls.filter((entry) => entry.route === ROUTES.setAutopilotMode);
  assert.equal(setCalls.length, 2);
  assert.deepEqual(plain(setCalls[0].params.choices), manual);
  assert.deepEqual(plain(setCalls[1].params.choices), []);
});

test("readAutopilotMode allows 65+ valid choices with includeUnstarted while setAutopilotMode keeps its 64 write cap", async () => {
  const oversized = Array.from({ length: 65 }, (_, i) => autopilotChoice({ kind: "many", modelId: "m-" + i, liveSessionCount: 0 }));
  const revision = autopilotRevision(11);
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.readAutopilotMode) {
      return { ok: true, json: { conversationId: "autopilot-task", enabled: true, revision,
        allowAll: false, includeUnstarted: true, choices: oversized, availableChoices: oversized } };
    }
    if (route === ROUTES.setAutopilotMode) {
      return { ok: true, json: { conversationId: params.conversationId, enabled: params.enabled,
        revision: autopilotRevision(12), conflict: false } };
    }
    return { ok: false, error: "unexpected route" };
  });

  const result = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.equal(result.error, undefined);
  assert.equal(result.revision, revision);
  assert.equal(result.includeUnstarted, true);
  assert.equal(result.choices.length, 65, "read does not truncate choices");
  assert.equal(result.availableChoices.length, 65, "read does not truncate availableChoices");
  assert.equal(result.choices[64].modelId, "m-64");

  const tuples = oversized.map(({ kind, modelId, effortId }) => ({ kind, modelId, effortId }));
  const refused = await bridge.setAutopilotMode({
    conversationId: "autopilot-task", enabled: true, allowAll: false, includeUnstarted: true,
    choices: tuples, expectedRevision: result.revision,
  });
  assert.deepEqual(plain(refused), { error: "an exact task, selection and current Autopilot revision are required" });

  const disabled = await bridge.setAutopilotMode({
    conversationId: "autopilot-task", enabled: false, allowAll: false, includeUnstarted: false,
    choices: [], expectedRevision: result.revision,
  });
  assert.deepEqual(plain(disabled), { conversationId: "autopilot-task", enabled: false,
    revision: autopilotRevision(12), conflict: false });

  const setCalls = calls.filter((entry) => entry.route === ROUTES.setAutopilotMode);
  assert.equal(setCalls.length, 1, "oversized write never reaches the host");
  assert.equal(setCalls[0].params.enabled, false);
  assert.deepEqual(plain(setCalls[0].params.choices), []);
});

test("setAutopilotMode preserves disable without a revision and manual selection with an explicit revision", async () => {
  const revision = autopilotRevision(7);
  const { bridge, calls } = installBridge((route, params) => {
    if (route === ROUTES.readAutopilotMode) {
      return { ok: true, json: { conversationId: "autopilot-task", enabled: true, revision,
        allowAll: false, includeUnstarted: true, choices: [] } };
    }
    if (route === ROUTES.setAutopilotMode) {
      return { ok: true, json: { conversationId: params.conversationId, enabled: params.enabled,
        revision: autopilotRevision(8), conflict: false } };
    }
    return { ok: false, error: "unexpected route" };
  });

  const failedRead = await bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  assert.deepEqual(plain(failedRead), { error: "the host did not confirm ACP Autopilot state" });

  const disabled = await bridge.setAutopilotMode({
    conversationId: "autopilot-task",
    enabled: false,
    allowAll: false,
    includeUnstarted: false,
    choices: [],
    expectedRevision: null,
  });
  assert.deepEqual(plain(disabled), {
    conversationId: "autopilot-task",
    enabled: false,
    revision: autopilotRevision(8),
    conflict: false,
  });

  const selected = [{ kind: "alpha", modelId: "model-live", effortId: "high" }];
  const enabled = await bridge.setAutopilotMode({
    conversationId: "autopilot-task",
    enabled: true,
    allowAll: false,
    includeUnstarted: true,
    choices: selected,
    expectedRevision: revision,
  });
  assert.deepEqual(plain(enabled), {
    conversationId: "autopilot-task",
    enabled: true,
    revision: autopilotRevision(8),
    conflict: false,
  });
  const setCalls = calls.filter((entry) => entry.route === ROUTES.setAutopilotMode);
  assert.equal(setCalls.length, 2);
  assert.deepEqual(plain(setCalls[0].params), {
    conversationId: "autopilot-task",
    enabled: false,
    allowAll: false,
    includeUnstarted: false,
    choices: [],
    expectedRevision: null,
  });
  assert.deepEqual(plain(setCalls[1].params), {
    conversationId: "autopilot-task",
    enabled: true,
    allowAll: false,
    includeUnstarted: true,
    choices: selected,
    expectedRevision: revision,
  });
});

test("readAutopilotMode keeps one tuple granted under two access modes or targets", async () => {
  const sandboxed = autopilotChoice({ selected: true });
  const trusted = autopilotChoice({ accessMode: "trusted-full-host" });
  const writer = autopilotChoice({ targetMode: "isolated-worktree" });
  const other = autopilotChoice({ kind: "beta", modelId: "model-b", selected: true });
  const rows = [sandboxed, trusted, writer, other];
  const reply = { conversationId: "autopilot-task", enabled: true, revision: autopilotRevision(1), allowAll: false,
    includeUnstarted: false, choices: rows, availableChoices: rows };
  const responses = [reply,
    // A row cannot borrow the selection state of its other-access twin.
    { ...reply, choices: [{ ...sandboxed }, { ...trusted, selected: true }, writer, other] },
    { ...reply, choices: [sandboxed, sandboxed, writer, other] }];
  const { bridge } = installBridge((route) => route === ROUTES.readAutopilotMode
    ? { ok: true, json: responses.shift() } : { ok: false, error: "unexpected route" });
  const read = () => bridge.readAutopilotMode({ conversationId: "autopilot-task" });
  const ok = await read();
  assert.equal(ok.error, undefined);
  assert.deepEqual(plain(ok.choices), rows);
  assert.deepEqual(plain(ok.availableChoices), rows);
  assert.match((await read()).error, /did not confirm ACP Autopilot state/);
  assert.match((await read()).error, /did not confirm ACP Autopilot state/);
});

test("startup row waves back off once per unchanged wave, suppress duplicate signals, preserve errors and expiry, and pause while hidden with catch-up", async () => {
  const RealDate = Date;
  let nowMs = RealDate.parse("2026-06-01T12:00:00.000Z");
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const timers = [];
  const docListeners = new Map();
  let signals = 0;
  let pollCalls = 0;
  const expiryAt = new RealDate(nowMs + 45 * 60000).toISOString();
  const state = {
    claudeReady: false,
    deepseekReady: false,
    unavailable: null,
    routesRevision: 0,
  };
  const makeRow = (kind, label, ready) => ({
    kind,
    label,
    eligible: ready,
    status: ready ? "ready" : "startup-pending",
    reason: ready ? null : "Checking " + label,
    modelOptions: ready ? [{ id: kind + "-m1", label: kind + "-m1", effortOptions: [{ id: "high", label: "High" }] }] : [],
    credentialExpiry: {
      observedAt: new RealDate(nowMs).toISOString(),
      expiresAt: expiryAt,
      entries: [{ label: kind, expiresAt: expiryAt }],
    },
    capabilities: { readOnly: true },
  });
  const source = rendererBridgeSource({
    requestAsset: "request-fixture.js",
    requestExportName: "createHostRequest",
    requestModuleId: "request-fixture-module",
    requestChunkId: 0,
    requireName: "__fixtureRequire",
    initialEnabledForTests: true,
    inventoryTimeoutMs: 60000,
  });
  const doc = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (list) docListeners.set(type, list.filter((item) => item !== fn));
    },
    dispatchEvent(event) {
      if (event && event.type === "codex-acp-inventory-change") signals += 1;
      for (const fn of (docListeners.get(event?.type) || []).slice()) fn(event);
      return true;
    },
  };
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: doc,
    Date: FakeDate,
    setTimeout(cb, ms) {
      const timer = { cb, ms: Number(ms) || 0, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cancelled = true; },
    Event: class Event { constructor(type) { this.type = type; } },
  };
  sandbox.globalThis = sandbox;
  sandbox.__fixtureRequire = () => ({
    createHostRequest: (_route, { params }) => {
      pollCalls += 1;
      if (state.unavailable) return Promise.resolve({ ok: false, error: state.unavailable });
      const claude = makeRow("claude-code", "Claude Code", state.claudeReady);
      const deepseek = makeRow("deepseek", "DeepSeek", state.deepseekReady);
      const startupPending = !state.claudeReady || !state.deepseekReady;
      if (params && params.kind) {
        const row = params.kind === "claude-code" ? claude : deepseek;
        return Promise.resolve({
          ok: true,
          json: {
            agents: [row],
            eligibleAgents: row.eligible ? [{ kind: row.kind, label: row.label, capabilities: row.capabilities }] : [],
            startupPending,
            trustedHostRoutesRevision: state.routesRevision,
          },
        });
      }
      const all = [claude, deepseek];
      return Promise.resolve({
        ok: true,
        json: {
          agents: all,
          eligibleAgents: all.filter((r) => r.eligible).map((r) => ({ kind: r.kind, label: r.label, capabilities: r.capabilities })),
          startupPending,
          trustedHostRoutesRevision: state.routesRevision,
        },
      });
    },
  });
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(source, sandbox);
  const bridge = sandbox.__codexLinuxAcpTaskUiBridge;
  const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
  await settle();

  const activeTimer = () => timers.findLast((t) => !t.cancelled && [1000, 2000, 5000].includes(t.ms));
  const fireNext = async () => {
    const t = activeTimer();
    assert.ok(t, "expected active startup timer");
    t.cancelled = true;
    nowMs += t.ms;
    t.cb();
    await settle();
    return t.ms;
  };

  assert.equal(signals, 1, "initial startup snapshot signals once");
  assert.equal(await fireNext(), 1000, "first wave runs at 1000ms");
  assert.equal(signals, 1, "unchanged 2-row wave emits zero extra signals");
  assert.equal(await fireNext(), 2000, "2-row unchanged wave backs off once to 2000ms (not straight to 5000ms)");
  assert.equal(signals, 1, "second unchanged wave emits zero extra signals");
  assert.equal(await fireNext(), 5000, "third unchanged wave backs off to 5000ms");
  assert.equal(signals, 1);

  // One family settles while the other stays pending -> signals once and resets backoff to 1000ms.
  state.claudeReady = true;
  assert.equal(await fireNext(), 5000);
  assert.equal(signals, 2, "settling one family signals once");
  assert.equal(activeTimer()?.ms, 1000, "real change resets startup delay to 1000ms");

  // Hidden document cancels startup timer and skips polls until visibility returns.
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new sandbox.Event("visibilitychange"));
  await settle();
  assert.equal(activeTimer(), undefined, "hidden document clears startup timer");
  const pollsBeforeReturn = pollCalls;
  state.deepseekReady = true;
  assert.equal(pollCalls, pollsBeforeReturn, "no polls occur while hidden");

  doc.visibilityState = "visible";
  doc.dispatchEvent(new sandbox.Event("visibilitychange"));
  await settle();
  assert.ok(pollCalls > pollsBeforeReturn, "visibility return runs catch-up poll immediately");
  assert.equal(bridge.agentInventoryInitializing, false, "catch-up settles remaining pending family");
  assert.equal(signals, 3, "settling remaining family signals once");

  // Duplicate unavailable errors do not emit repeated signals; recovery does.
  state.unavailable = "host temporarily unreachable";
  await bridge.refreshEligibleAgents({ force: true });
  await settle();
  assert.equal(signals, 4, "first unavailable error signals once");
  await bridge.refreshEligibleAgents({ force: true });
  await settle();
  assert.equal(signals, 4, "identical repeated unavailable error emits no extra signal");
  state.unavailable = null;
  await bridge.refreshEligibleAgents({ force: true });
  await settle();
  assert.equal(signals, 5, "recovering from unavailable error signals once");
});
