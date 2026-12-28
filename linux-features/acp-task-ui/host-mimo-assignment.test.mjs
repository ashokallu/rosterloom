// Provider-free coverage of the MiMo trusted-full-host assignment channel:
// the scripted agent receives the assignment MCP entry on session/new, the
// host token socket serves owned read/report, a tokenless outsider is
// refused, and release retires the channel. Uses the real trusted launcher.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { StdioJsonRpcTransport } from "../../scripts/acp/stdio-transport.mjs";
import { MIMO_CLI_VERSION, MIMO_TRUSTED_HOST_ROUTE_ID } from "./host-mimo-contract.mjs";
import { MIMO_MODELS } from "./host-mimo-test-fixture.mjs";
import {
  mimoTrustedHostClosureDigest, mimoTrustedHostEnv,
} from "./host-mimo-runtime.mjs";
import { createMimoAdapter } from "./host-mimo-adapter.mjs";
import { assignmentStartupFailureProbe, holdPromptResponse } from './host-assignment-startup.fixture.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection } from "./host-trusted-host-access.mjs";
import {
  createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute,
} from "./host-trusted-host-launch.mjs";

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");
const revision = "a".repeat(64);

function clientCall(socketPath, token, method, params) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.on('error', reject);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('client timeout')); }, 8000);
    let buffer = '';
    socket.once('connect', () => {
      socket.write(JSON.stringify({ token }) + '\n');
      setTimeout(() => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'), 20);
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          clearTimeout(timer);
          socket.end();
          resolve(JSON.parse(line));
          return;
        }
      });
    });
  });
}

for (const failureMode of ['none', 'core', 'assignment']) test(failureMode === 'core'
  ? 'MiMo closes the assignment socket when core construction fails'
  : failureMode === 'assignment' ? 'MiMo reaps its host transport if assignment startup throws'
  : "trusted assignment channel serves owned read/report and refuses strangers", { timeout: 90000 }, async t => {
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    t.skip("the trusted-host launcher observes Linux /proc identities");
    return;
  }
  const failure = failureMode !== 'none' ? await assignmentStartupFailureProbe(t) : null;
  let hold = null;
  t.after(() => hold?.release());
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "mimo-assign-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clone = path.join(root, "clone");
  await mkdir(path.join(clone, ".git"), { recursive: true });
  const privateRoot = path.join(root, "private");
  await mkdir(privateRoot);
  const node = path.join(root, "retained-node");
  await copyFile(process.execPath, node);
  await chmod(node, 0o755);
  const mcpLog = path.join(root, "mcp.json");
  const wire = MIMO_MODELS[0] + "/high";
  const script = String.raw`
    const fs = require("node:fs");
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
    const state = { model: ${JSON.stringify(wire)}, mode: "build" };
    let newSession = null;
    const options = () => [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: state.model,
        options: ${JSON.stringify(MIMO_MODELS.map((id) => ({ value: id + "/high", name: id })))} },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode,
        options: [{ value: "build", name: "build" }, { value: "plan", name: "plan" }] },
    ];
    rl.on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1,
        authMethods: [], agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } } } });
      else if (frame.method === "session/new") {
        newSession = frame.params;
        fs.writeFileSync(process.env.MIMO_ASSIGN_MCP_LOG, JSON.stringify(newSession.mcpServers ?? null));
        send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "mimo-host", configOptions: options() } });
      } else if (frame.method === "session/set_config_option") {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: "2.0", id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === "session/prompt") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mimo-host",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mimo host ok" } } } });
        send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      } else if (frame.method === "session/close") send({ jsonrpc: "2.0", id: frame.id, result: {} });
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  const env = { ...mimoTrustedHostEnv({ home: root, root: privateRoot }), MIMO_ASSIGN_MCP_LOG: mcpLog };
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: "mimo", command: node, args: ["-e", script],
    cwd: privateRoot, env, executableSha256: createHash("sha256").update(await readFile(node)).digest("hex"),
    dependencyClosureDigest: mimoTrustedHostClosureDigest({ configSha256: "d".repeat(64) }) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const agentConfig = { kind: "mimo", modelId: MIMO_MODELS[0], effortId: "high" };
  const grant = { active: true, taskId: "mimo-task", turnId: "mimo-turn", ownerEpoch: 1, agentConfigs: [agentConfig] };
  const selected = createTrustedHostSelection({ currentGrant: () => grant, route: routes.get(MIMO_TRUSTED_HOST_ROUTE_ID),
    agentConfig, osUid: process.getuid(), bootId: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() });
  assert.equal(selected.ok, true, selected.reason);

  // Confined peer only for catalog discovery; every trusted launch is recorded.
  const state = { confined: 0, closes: [] };
  const pair = createInMemoryTransportPair();
  let model = wire, mode = "build";
  const config = () => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
      options: MIMO_MODELS.map((id) => ({ value: id + "/high", name: id })) },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
      options: ["build", "plan"].map((value) => ({ value, name: value })) },
  ];
  const reply = (frame, result) => pair.agent.send({ jsonrpc: "2.0", id: frame.id, result });
  pair.agent.onMessage((frame) => {
    if (frame.method === "initialize")
      reply(frame, { protocolVersion: 1, authMethods: [], agentCapabilities: { sessionCapabilities: { close: {} } } });
    if (frame.method === "session/new") reply(frame, { sessionId: "mimo-host", configOptions: config() });
    if (frame.method === "session/set_config_option") {
      if (frame.params.configId === "model") model = frame.params.value; else mode = frame.params.value;
      reply(frame, { configOptions: config() });
    }
    if (frame.method === "session/close") reply(frame, {});
  });
  const runtime = {
    verifyRuntime: async () => ({ eligible: true, cliVersion: MIMO_CLI_VERSION, runtimeRevision: revision }),
    createConfinedTransport: async (options) => {
      if (!options.discovery) state.confined++;
      const transport = pair.client;
      transport.reap = async () => { transport.close(); return { status: "CONFIRMED_EMPTY", runRootRemoved: true }; };
      return { transport, confined: true, runtimeRevision: revision, beginPrompt() {}, endPrompt() {}, stopNewBrokerRequests() {}, revokeBrokerRequests() {} };
    },
    prepareTrustedHostSession: async () => ({ usageHome: "/synthetic-private-root", brokerSnapshot: () => ({ requests: 0 }),
      beginPrompt() {}, endPrompt() {}, stopNewBrokerRequests() {}, revokeBrokerRequests() {},
      close: async (closeOptions) => { state.closes.push(closeOptions);
        return { brokerClosed: true, providerEgress: { closed: true }, completeHostScope: false }; } }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
  const activeRegistry = createTrustedHostActiveRegistry();
  const adapter = await createMimoAdapter({ featureDir, coreDir, runtime,
    createTrustedHostTransport: async ({ trustedHost, childId, workspaceClaim, assertTargetCurrent }) => {
      const launched = await createTrustedHostTransportForSelection({ selection: trustedHost?.selection, routes, sessionId: childId,
        StdioJsonRpcTransport, workspaceClaim, activeRegistry, assertSelectionCurrent: assertTargetCurrent,
        readyTimeoutMs: 10_000 });
      if (failure && launched.ok) failure.inject(launched.transport);
      else if (launched.ok) hold = holdPromptResponse(launched.transport);
      return launched;
    } });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId: MIMO_MODELS[0], effortId: "high",
    runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
  const trustedHost = Object.freeze({ selection: selected.selection });
  const worktree = { lifecycleState: "active", path: clone };
  const binding = { profile: root, parentTask: "mimo-task", childId: "mimo-assign-child",
    assignmentId: "c".repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: "Probe relay" };
  const options = { childId: "mimo-assign-child", parentTaskId: "mimo-task",
    targetMode: "isolated-worktree", target: clone, worktree, selection, trustedHost,
    writerScopeAuthority: { schema: 1, isCurrent: () => true }, assignment: { binding } };
  if (failureMode === 'assignment') {
    const createServer = net.createServer;
    net.createServer = () => { throw Error('ASSIGNMENT_START_BOOM'); };
    try { await assert.rejects(adapter.createSession(options), /ASSIGNMENT_START_BOOM/); }
    finally { net.createServer = createServer; }
    failure.verifyReaped();
    return;
  }
  if (failure) {
    await assert.rejects(adapter.createSession(options), /CORE_SETUP_INJECTED_FAILURE/);
    failure.verify();
    return;
  }
  const session = await adapter.createSession(options);
  assert.equal(session.accessMode, "trusted-full-host");
  // The agent received the assignment entry on session/new (interception).
  const mcpServers = JSON.parse(await readFile(mcpLog, "utf8"));
  assert.deepEqual(mcpServers?.map(s => s.name), ["codex-assignment"]);
  const socketPath = mcpServers[0].env.find(e => e.name === "ACP_ASSIGNMENT_MCP_SOCKET").value;
  const token = mcpServers[0].env.find(e => e.name === "ACP_ASSIGNMENT_MCP_TOKEN").value;
  const running = adapter.sendMessage({ childId: "mimo-assign-child", sessionId: session.sessionId,
    jobId: session.jobId, text: 'fixture' });
  await hold.wait();
  // Admit and drive the real channel as the child would.
  const admit = (toolCallId, tool, input) => {
    const job = { jobId: session.jobId, sessionId: session.sessionId };
    const updates = [{ jobId: job.jobId, update: { toolCallId, sessionUpdate: "tool_call",
      status: "pending", rawInput: {}, _meta: { toolName: "tool_call", provenance: "builtin", phase: "preparing" } } }];
    const permission = { sessionId: job.sessionId,
      toolCall: { toolCallId, status: "pending", kind: tool === "task_assignment_read" ? "read" : "other",
        _meta: { toolName: `mcp__codex-assignment__${tool}` }, rawInput: input },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] };
    return session.assignment.ledger.admit(permission, job, updates);
  };
  assert.equal(admit('mimo-read', 'task_assignment_read', {}), 'allow');
  assert.equal(admit('mimo-report', 'task_assignment_report', {
    operation_id: 'mimo_report', expected_assignment_revision: 1, expected_report_revision: 0,
    status: 'in_progress', summary: 'MIMO_PEER' }), 'allow');
  const list = await clientCall(socketPath, token, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(x => x.name), ['task_assignment_read', 'task_assignment_report']);
  const read = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_read', arguments: {} });
  assert.equal(JSON.parse(read.result.content[0].text).assignmentSummary, 'Probe relay');
  const report = await clientCall(socketPath, token, 'tools/call', { name: 'task_assignment_report',
    arguments: { operation_id: 'mimo_report', expected_assignment_revision: 1,
      expected_report_revision: 0, status: 'in_progress', summary: 'MIMO_PEER' } });
  assert.equal(JSON.parse(report.result.content[0].text).reportRevision, 1);
  assert.equal((await session.assignment.lane.read()).lastReport.summary, 'MIMO_PEER');
  // A stranger without the token is refused.
  await assert.rejects(clientCall(socketPath, '0'.repeat(64), 'tools/call',
    { name: 'task_assignment_read', arguments: {} }), /client timeout|ECONN|error|destroyed|closed|closed/i);
  hold.release();
  const completed = await running;
  await adapter.cancel({ childId: "mimo-assign-child", sessionId: session.sessionId, jobId: completed.nextJobId });
  assert.equal(existsSync(socketPath), false, 'retirement unlinks the socket');
});
