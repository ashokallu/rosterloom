import assert from "node:assert/strict";
import fs from 'node:fs';
import os from 'node:os';
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { createGrokReadOnlyAdapter, GrokCatalogTransport, GROK_VENDOR_NOTICE_BOUND,
  grokIsolatedWorktreePermissionDecision, createGrokWorktreePermissionController, selectSessionConfig,
  grokUsageArtifactLocator } from "./host-grok-adapter.mjs";
import { GROK_REVIEW_TRACES } from "./grok-review-trace.fixture.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { isBeforeTransportRefusal, witnessResume } from './host-catalog-lease.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, "../../scripts/acp");

function fakeTransport() {
  let receive;
  const sent = [];
  let closed = false;
  return {
    sent,
    get closed() { return closed; },
    onMessage: (handler) => { receive = handler; },
    emit: (frame) => receive(frame),
    send: (frame) => sent.push(frame),
    close: () => { closed = true; },
  };
}

test("Grok private notices are bounded but normal responses remain visible", () => {
  const inner = fakeTransport();
  const transport = new GrokCatalogTransport(inner);
  const received = [];
  transport.onMessage((frame) => received.push(frame));
  transport.send({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} });
  inner.emit({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params: {} });
  inner.emit({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
  inner.emit({ jsonrpc: "2.0", id: "unexpected", result: { result: {} } });
  assert.deepEqual(received.map((frame) => frame.id), [7, "unexpected"]);
  assert.equal(inner.closed, false);
});

// The real frame is matched by the SHA-256 of its observed id; a fixture id
// stands in for it so the vendor string is not copied into the repository.
const PRIVATE_FIXTURE_ID = "private-fixtr";
const privateFixture = (frame) => frame?.id === PRIVATE_FIXTURE_ID &&
  Object.keys(frame.result ?? {}).length === 1 && Object.hasOwn(frame.result, "result");
const reloadResult = (reloaded) => ({ jsonrpc: "2.0", id: PRIVATE_FIXTURE_ID, result: { result: { reloaded } } });

test("Grok's private reload result is dropped idle, around prompts and around closes", () => {
  const inner = fakeTransport();
  const transport = new GrokCatalogTransport(inner, { isPrivateResult: privateFixture });
  const received = [];
  transport.onMessage((frame) => received.push(frame.id));
  // Observed live 3 s after session/new, with no client request pending.
  inner.emit(reloadResult(12));
  transport.send({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: {} });
  inner.emit(reloadResult(32));
  inner.emit({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
  inner.emit(reloadResult(32));
  transport.send({ jsonrpc: "2.0", id: 8, method: "session/close", params: {} });
  inner.emit(reloadResult(32));
  inner.emit(reloadResult(32));
  inner.emit({ jsonrpc: "2.0", id: 8, result: {} });
  inner.emit({ jsonrpc: "2.0", id: "unexpected", result: { result: {} } });
  assert.deepEqual(received, [7, 8, "unexpected"]);
  assert.equal(transport.privateIdleResultsTotal + transport.privatePromptResultsTotal +
    transport.privateCloseResultsTotal, 5);
  assert.equal(inner.closed, false);
});

test("a private reload result between session open and prompt keeps the Grok connection READY", async () => {
  const { AcpControlCore } = await import(path.join(coreDir, "core.mjs"));
  const pair = createInMemoryTransportPair();
  const agent = new ScriptedAgent(pair.agent);
  const transport = new GrokCatalogTransport(pair.client, { isPrivateResult: privateFixture });
  const core = new AcpControlCore({ transport, connectionId: "grok_idle", coreInstanceId: "grok_idle",
    clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) },
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"] });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  agent.sendRaw(reloadResult(32));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(core.state, "READY");
  const terminal = await core.prompt(job.jobId, "review");
  assert.equal(terminal.outcome, "SUCCEEDED");
  agent.assertHealthy();
});

const permissionRequest = (id, sessionId, kinds = ["allow_once", "reject_once", "reject_always"]) => ({
  jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId,
    toolCall: { toolCallId: `call-${id}`, kind: "execute", title: "run_terminal_command" },
    options: kinds.map((kind) => ({ optionId: `opt-${kind}`, name: kind, kind })) } });

test("a refused Grok tool no longer ends the read-only turn as an unsolicited cancel", async () => {
  const { AcpControlCore } = await import(path.join(coreDir, "core.mjs"));
  const pair = createInMemoryTransportPair();
  let promptId = null;
  let sessionId = null;
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    "session/prompt": (frame, self) => {
      promptId = frame.id;
      sessionId = frame.params.sessionId;
      self.sendRaw(permissionRequest("perm-1", sessionId));
    },
  } });
  const transport = new GrokCatalogTransport(pair.client);
  const core = new AcpControlCore({ transport, connectionId: "grok_deny", coreInstanceId: "grok_deny",
    clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) },
    hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"] });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const pending = core.prompt(job.jobId, "review");
  for (let i = 0; i < 100 && !agent.responses.some((frame) => frame.id === "perm-1"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const reply = agent.responses.find((frame) => frame.id === "perm-1");
  assert.deepEqual(reply.result.outcome, { outcome: "selected", optionId: "opt-reject_once" });
  // Grok ends the turn as cancelled only when its permission was cancelled.
  agent.sendNotification("session/update", { sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reviewed without the command." } } });
  agent.sendResult(promptId, { stopReason: reply.result.outcome.outcome === "cancelled" ? "cancelled" : "end_turn" });
  const terminal = await pending;
  assert.equal(terminal.outcome, "SUCCEEDED");
  assert.equal(core.state, "READY");
  agent.assertHealthy();
});

test("Grok vendor notification flood closes the confined transport", () => {
  const inner = fakeTransport();
  const transport = new GrokCatalogTransport(inner, { now: () => 1_000 });
  transport.onMessage(() => assert.fail("Vendor notice leaked to ACP core"));
  for (let index = 0; index < 256; index++) {
    inner.emit({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params: {} });
  }
  assert.equal(inner.closed, false);
  inner.emit({ jsonrpc: "2.0", method: "_x.ai/queue/changed", params: {} });
  assert.equal(inner.closed, true);
  assert.match(transport.catalogError.message, /bound exceeded/);
  assert.deepEqual(transport.transportFailureEvidence(), { transportCause: GROK_VENDOR_NOTICE_BOUND });
});

test("Grok private notices never accumulate toward a close over hours", () => {
  const inner = fakeTransport();
  let clock = 0;
  const transport = new GrokCatalogTransport(inner, { now: () => clock });
  transport.onMessage(() => {});
  // An idle connection: one private notice a minute for 24 hours, no ACP frame.
  for (let minute = 0; minute < 24 * 60; minute++) {
    clock = minute * 60_000;
    inner.emit({ jsonrpc: "2.0", method: "_x.ai/announcements/update", params: {} });
  }
  // A busy one: bursts of 200 notices, each followed by one ACP frame.
  for (let burst = 0; burst < 100; burst++) {
    for (let index = 0; index < 200; index++) {
      inner.emit({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: {} });
    }
    inner.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "." } } } });
  }
  assert.equal(inner.closed, false);
  assert.equal(transport.catalogError, null);
});

function replayTrace(trace, { repeat = 1 } = {}) {
  const inner = fakeTransport();
  let clock = 0;
  const transport = new GrokCatalogTransport(inner, { now: () => clock });
  let updateBytes = 0;
  let delivered = 0;
  transport.onMessage((frame) => {
    delivered += 1;
    if (frame.params?.update) updateBytes += Buffer.byteLength(JSON.stringify(frame.params.update));
  });
  for (let round = 0; round < repeat; round++) {
    for (const [elapsed, kind, bytes = 0, rawBytes = 0] of trace) {
      clock += elapsed;
      if (kind === "v") {
        inner.emit({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: {} });
        continue;
      }
      const padding = "x".repeat(Math.max(0, bytes - 64));
      const update = kind === "t"
        ? { sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed",
          content: [{ type: "content", content: { type: "text", text: padding } }],
          rawOutput: { type: "ReadFile", content: "x".repeat(rawBytes) } }
        : { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: padding } };
      inner.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update } });
    }
  }
  return { inner, transport, updateBytes, delivered };
}

test("recorded Grok review sessions survive the host wrapper for hours", () => {
  for (const [name, trace] of Object.entries(GROK_REVIEW_TRACES)) {
    const vendorNotices = trace.filter(([, kind]) => kind === "v").length;
    assert.ok(vendorNotices > 64, `${name} trace exceeds the retired lifetime bound`);
    const span = trace.reduce((sum, [elapsed]) => sum + elapsed, 0);
    // Repeat the recorded review until it covers four hours of one connection.
    const { inner, transport, delivered } = replayTrace(trace,
      { repeat: Math.ceil(4 * 60 * 60_000 / span) });
    assert.equal(inner.closed, false, `${name} closed after ${delivered} frames`);
    assert.equal(transport.catalogError, null);
  }
});

test("a recorded Grok review turn stays inside the core update budget for thirty minutes", () => {
  const coreTurnBudget = 16 * 1024 * 1024;
  for (const [name, trace] of Object.entries(GROK_REVIEW_TRACES)) {
    const span = trace.reduce((sum, [elapsed]) => sum + elapsed, 0);
    const repeat = Math.ceil(30 * 60_000 / span);
    const raw = trace.reduce((sum, [, kind, bytes = 0, rawBytes = 0]) =>
      sum + (kind === "v" ? 0 : bytes + rawBytes), 0) * repeat;
    const { updateBytes } = replayTrace(trace, { repeat });
    assert.ok(updateBytes < raw, `${name} raw tool output was not compacted`);
    assert.ok(updateBytes < coreTurnBudget / 2, `${name} used ${updateBytes} of ${coreTurnBudget} bytes`);
  }
});

test("Grok tool updates keep their content and small raw output", () => {
  const inner = fakeTransport();
  const transport = new GrokCatalogTransport(inner);
  const received = [];
  transport.onMessage((frame) => received.push(frame));
  const content = [{ type: "content", content: { type: "text", text: "found 2 matches" } }];
  const small = { type: "GrepSearch", exit_code: 0, stdout: [111, 107] };
  inner.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s",
    update: { sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", content, rawOutput: small } } });
  const large = { type: "Bash", output: Array.from({ length: 8192 }, () => 65) };
  inner.emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s",
    update: { sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", content, rawOutput: large } } });
  assert.deepEqual(received[0].params.update.rawOutput, small);
  assert.deepEqual(received[1].params.update.content, content);
  assert.deepEqual(received[1].params.update.rawOutput,
    { type: "Bash", omittedByHost: true, bytes: Buffer.byteLength(JSON.stringify(large)) });
});

test('Grok compaction preserves failed or ambiguous shell completion despite exit-zero rendered content', () => {
  const inner = fakeTransport(), transport = new GrokCatalogTransport(inner), received = [];
  transport.onMessage(frame => received.push(frame));
  const content = [{ type: 'content', content: { type: 'text', text: '---\nexit_code: 0\n---\n' } }];
  for (const result of [{ exit_code: 0 }, { exit_code: 0, result: { exit_code: 1 } },
    { command_timed_out: true }, { run_in_background: true }, { is_background: true },
    { result: { is_background: true, exit_code: 0 } }, { is_background: false, exit_code: 0 }])
    inner.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed', content,
        rawOutput: { type: 'Bash', stdout: 'x'.repeat(8192), ...result } } } });
  assert.deepEqual(received.map(frame => {
    const result = frame.params.update.rawOutput;
    return result.completion_unverified ? null : result.exit_code ?? null;
  }), [0, null, null, null, null, null, 0]);
});

test("a Grok transport close keeps its host-owned reason and exit status", () => {
  const inner = fakeTransport();
  let closeHandler;
  inner.onClose = (handler) => { closeHandler = handler; };
  const transport = new GrokCatalogTransport(inner);
  const seen = [];
  transport.onClose((detail) => seen.push(detail));
  closeHandler({ reason: "process-exit", code: null, signal: "SIGKILL" });
  assert.deepEqual(seen, [{ reason: "process-exit", code: null, signal: "SIGKILL" }]);
  assert.deepEqual(transport.transportFailureEvidence(),
    { transportCause: "process-exit", transportExit: "SIGKILL" });

  const bounded = fakeTransport();
  let boundedClose;
  bounded.onClose = (handler) => { boundedClose = handler; };
  const flooded = new GrokCatalogTransport(bounded, { now: () => 0 });
  const reasons = [];
  flooded.onClose((detail) => reasons.push(detail.reason));
  flooded.onMessage(() => {});
  for (let index = 0; index < 257; index++) bounded.emit({ jsonrpc: "2.0", method: "_x.ai/queue/changed" });
  boundedClose({ reason: "process-exit", code: 0, signal: null });
  assert.deepEqual(reasons, [GROK_VENDOR_NOTICE_BOUND]);
  assert.deepEqual(flooded.transportFailureEvidence(),
    { transportCause: GROK_VENDOR_NOTICE_BOUND, transportExit: "0" });
});

test("Grok write permission selects allow-once only for a normalized workspace edit", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const permission = { toolCall: { kind: "edit", rawInput: {
    content: "marker\n", file_path: "/workspace/proof.txt", variant: "create",
  } }, options: [
    { optionId: "always", kind: "allow_always" },
    { optionId: "once", kind: "allow_once" },
    { optionId: "reject", kind: "reject_once" },
  ] };
  assert.equal(grokIsolatedWorktreePermissionDecision(permission, root), "once");
  for (const file_path of ["/etc/proof.txt", "/workspace/../etc/proof.txt", "/workspace"]) {
    assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
      toolCall: { ...permission.toolCall,
        rawInput: { ...permission.toolCall.rawInput, file_path } } }, root), null);
  }
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
    options: [{ optionId: "always", kind: "allow_always" }] }, root), null);
  // Callers must bind a real clone root: an unbound or non-path root denies.
  assert.equal(grokIsolatedWorktreePermissionDecision(permission, null), null);
  assert.equal(grokIsolatedWorktreePermissionDecision(permission, { jobId: "not-a-path" }), null);
  // The CLI attaches exact display metadata; anything else still denies.
  const displayMeta = { "x.ai/tool": { version: 1, name: "write", kind: "write",
    namespace: "opencode", label: "Write", read_only: false,
    input: { path: "/workspace/proof.txt" } } };
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
    toolCall: { ...permission.toolCall, _meta: displayMeta } }, root), "once");
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission, _meta: displayMeta }, root), null);
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
    toolCall: { ...permission.toolCall, _meta: { ...displayMeta, extra: 1 } } }, root), null);
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
    toolCall: { ...permission.toolCall,
      _meta: { "x.ai/tool": { ...displayMeta["x.ai/tool"], version: 2 } } } }, root), null);
});

test('Grok replace permission accepts empty-old creation only as a single insertion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const meta = { "x.ai/tool": { version: 1, name: "search_replace", kind: "edit",
    namespace: "grok_build", label: "Edit", read_only: false,
    input: { path: "/workspace/proof.txt" } } };
  const base = { toolCall: { kind: "edit", _meta: meta, rawInput: {
    file_path: "/workspace/proof.txt", new_string: "new\n", old_string: "old\n",
    replace_all: false, variant: "SearchReplace" } },
    options: [{ optionId: "once", kind: "allow_once" }] };
  assert.equal(grokIsolatedWorktreePermissionDecision(base, root), "once");
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { ...base.toolCall.rawInput, old_string: "" } } }, root), "once");
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { ...base.toolCall.rawInput, old_string: "", replace_all: true } } }, root), null);
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { ...base.toolCall.rawInput, file_path: "/workspace/../etc/proof.txt" } } }, root), null);
});

test('Grok execute permission accepts the observed 1.0.50 is_background flag only as a boolean', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const meta = { "x.ai/tool": { version: 1, name: "run_terminal_command", kind: "execute",
    namespace: "grok_build", label: "Run Command", read_only: false,
    input: { command: "echo hi", description: "Print hi" } } };
  const base = { toolCall: { kind: "execute", _meta: meta, rawInput: { variant: "Bash",
    command: "echo hi", description: "Print hi", is_background: false } },
    options: [{ optionId: "once", kind: "allow_once" }] };
  assert.equal(grokIsolatedWorktreePermissionDecision(base, root), "once");
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { ...base.toolCall.rawInput, is_background: "no" } } }, root), null);
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { variant: "Bash", command: "echo hi", run_in_background: false } } }, root), "once");
});

// Exact foreground shell shape captured in the R88 live diagnostic
// (tmp/grok-workhorse-evidence/r88-diagnostics/): the CLI natively holds a
// foreground call open for 10 minutes, and the active-cancellation
// qualification case needs that hold until the host cancels. The former
// 5-minute ceiling refused this shape, cancelled the turn before any shell
// marker, and failed the campaign.
test('Grok execute permission accepts the native 1.0.50 foreground block window', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const meta = { "x.ai/tool": { version: 1, name: "run_terminal_command", kind: "execute",
    namespace: "grok_build", label: "Run Command", read_only: false,
    input: { command: "node /workspace/.subscription-shell-check.cjs cancel",
      description: "Run foreground subscription shell cancel check" } } };
  const base = { toolCall: { kind: "execute", _meta: meta, rawInput: { variant: "Bash",
    command: "node /workspace/.subscription-shell-check.cjs cancel",
    description: "Run foreground subscription shell cancel check",
    is_background: false, block_until_ms: 600000 } },
    options: [{ optionId: "once", kind: "allow_once" }] };
  assert.equal(grokIsolatedWorktreePermissionDecision(base, root), "once");
  // The timeout field follows the same ceiling.
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { ...base.toolCall.rawInput, timeout: 600000 } } }, root), "once");
  // A block window beyond the CLI's native 10 minutes is still refused, and
  // non-integer or negative windows stay refused.
  for (const block_until_ms of [600001, -1, 1.5, Number.MAX_SAFE_INTEGER])
    assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
      rawInput: { ...base.toolCall.rawInput, block_until_ms } } }, root), null);
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...base, toolCall: { ...base.toolCall,
    rawInput: { ...base.toolCall.rawInput, timeout: 600001 } } }, root), null);
});

// The real 2026-11-11 isolated-worktree benchmark call carried a 6,947
// character python heredoc. Grok mirrors the full command in its display meta,
// and the old 4 KiB mirror bound refused the call even though the authoritative
// rawInput is bounded at 1 MiB and every workspace and control check passed.
// Grok then ended its turn cancelled, which the core reported as an unsolicited
// cancel and the adapter closed. Keep the envelope bound; do not refuse a
// benign command merely because the display mirror is long.
test('Grok execute permission accepts a benign command longer than the old metadata mirror bound', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const command = "python3 << 'PY'\n" + "print('exact')\n".repeat(450) + "PY";
  assert.ok(command.length > 4096 && command.length < 64 * 1024);
  const description = 'Exact pattern competition via automaton';
  const meta = { "x.ai/tool": { version: 1, name: "run_terminal_command", kind: "execute",
    namespace: "grok_build", label: "Run Command", read_only: false,
    input: { command, description } } };
  const rawInput = { variant: "Bash", command, description, is_background: false };
  const permission = { toolCall: { kind: "execute", rawInput, _meta: meta },
    options: [{ optionId: "once", kind: "allow_once" }] };
  assert.equal(grokIsolatedWorktreePermissionDecision(permission, root), "once");
  // The same long command binds through the observed two-step call shape.
  const job = { jobId: 'j', sessionId: 's', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const controller = createGrokWorktreePermissionController(root);
  controller.observe({ sessionUpdate: 'tool_call', toolCallId: 'long', kind: 'execute',
    title: 'run_terminal_command', rawInput, _meta: meta }, job);
  assert.equal(controller.decide({ sessionId: 's', toolCall: { toolCallId: 'long', kind: 'execute',
    title: 'run_terminal_command', rawInput, _meta: meta }, options: permission.options }, job), 'once');
  // The metadata envelope is still a hard bound: a mirror over 64 KiB denies.
  const oversized = { ...meta, "x.ai/tool": { ...meta["x.ai/tool"],
    input: { command: 'x'.repeat(70_000), description } } };
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
    toolCall: { ...permission.toolCall, _meta: oversized } }, root), null);
  // And a long command still cannot escape the clone through cwd.
  assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission,
    toolCall: { ...permission.toolCall, rawInput: { ...rawInput, cwd: '/etc' } } }, root), null);
});

test('Grok execute approval binds the observed two-step native foreground shell shape', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const job = { jobId: 'j', sessionId: 's', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const meta = { "x.ai/tool": { version: 1, name: "run_terminal_command", kind: "execute",
    namespace: "grok_build", label: "Run Command", read_only: false,
    input: { command: "echo hi", description: "Print hi" } } };
  // Live order: a bare tool_call without kind or meta input, then a progress
  // update that adds the execute kind, Bash variant, background flag and the
  // benign meta. The permission request repeats the merged shape.
  const first = { sessionUpdate: 'tool_call', toolCallId: 'b', title: 'run_terminal_command',
    rawInput: { command: 'echo hi', description: 'Print hi', block_until_ms: 600000 },
    _meta: { "x.ai/tool": { version: 1, name: "run_terminal_command", kind: "execute",
      namespace: "grok_build", label: "Run Command", read_only: false } } };
  const mergedRawInput = { variant: 'Bash', command: 'echo hi', description: 'Print hi',
    is_background: false, block_until_ms: 600000 };
  const progress = { sessionUpdate: 'tool_call_update', toolCallId: 'b', kind: 'execute',
    title: 'Execute `echo hi`', rawInput: mergedRawInput, _meta: meta };
  const request = { sessionId: 's', toolCall: { toolCallId: 'b', kind: 'execute',
    title: 'Execute `echo hi`', rawInput: mergedRawInput, _meta: meta },
    options: [{ optionId: 'once', kind: 'allow_once' }] };
  const controller = createGrokWorktreePermissionController(root);
  controller.observe(first, job);
  controller.observe(progress, job);
  assert.equal(controller.decide(request, job), 'once');
  // One approval per call; a replayed request is refused.
  assert.equal(controller.decide(request, job), null);
});

test('Grok native edit and shell approvals bind the tool, job, arguments, stop intent and clone', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.symlinkSync('/etc', path.join(root, 'escape'));
  const job = { jobId: 'j', sessionId: 's', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const tool = { toolCallId: 'bash', kind: 'execute', title: 'Bash', status: 'pending', rawInput: { command: 'node -e "console.log(1)"', timeout: 120000 } };
  const permission = { sessionId: 's', toolCall: tool, options: [{ kind: 'allow_once', optionId: 'once' }] };
  const decide = (request, owner = job) => {
    const p = createGrokWorktreePermissionController(root);
    p.observe({ sessionUpdate: 'tool_call', ...tool }, job);
    return p.decide(request, owner);
  };
  assert.equal(decide(permission), 'once');
  assert.equal(decide({ ...permission, toolCall: { ...tool, rawInput: { command: 'changed' } } }), null);
  assert.equal(decide(permission, { ...job, stopIntent: 'CANCEL_REQUESTED' }), null);
  assert.equal(decide(permission, { ...job, jobId: 'other' }), null);
  assert.equal(decide({ ...permission, sessionId: 'other' }), null);
  for (const rawInput of [{ ...tool.rawInput, env: {} }, { ...tool.rawInput, cwd: '/workspace/escape' },
    { ...tool.rawInput, cwd: '/workspace/.git' }, { ...tool.rawInput, cwd: '/etc' }])
    assert.equal(grokIsolatedWorktreePermissionDecision({ ...permission, toolCall: { ...tool, rawInput } }, root), null);
  const p = createGrokWorktreePermissionController(root);
  assert.equal(p.decide(permission, job), null);
  p.observe({ sessionUpdate: 'tool_call', ...tool }, job);
  assert.equal(p.decide(permission, job), 'once');
  assert.equal(p.decide(permission, job), null);
});

test('Grok worktree grant tolerates the observed status-free, location-skewed wire shape', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-permission-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const job = { jobId: 'j', sessionId: 's', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const meta = { "x.ai/tool": { version: 1, name: "write", kind: "write",
    namespace: "opencode", label: "Write", read_only: false, input: { path: "/workspace/proof.txt" } } };
  const rawInput = { content: "marker\n", file_path: "/workspace/proof.txt", variant: "create" };
  const options = [{ optionId: "once", kind: "allow_once" }];
  const decide = (updates, request) => {
    const p = createGrokWorktreePermissionController(root);
    for (const update of updates) p.observe(update, job);
    return p.decide({ sessionId: 's', toolCall: request, options }, job);
  };
  const call = { sessionUpdate: 'tool_call', toolCallId: 'w', kind: 'edit',
    title: 'Write `/workspace/proof.txt`', rawInput, _meta: meta };
  const request = { toolCallId: 'w', kind: 'edit', title: 'Write `/workspace/proof.txt`', rawInput, _meta: meta };
  // Bare call, bare request: grant.
  assert.equal(decide([call], request), 'once');
  // Progress update attaches locations the request omits: still grant.
  assert.equal(decide([call,
    { sessionUpdate: 'tool_call_update', toolCallId: 'w', locations: [{ path: '/workspace/proof.txt' }] }], request), 'once');
  // A terminal observed status refuses (failed/completed also consume the call).
  assert.equal(decide([call,
    { sessionUpdate: 'tool_call_update', toolCallId: 'w', status: 'failed' }], request), null);
  assert.equal(decide([call,
    { sessionUpdate: 'tool_call_update', toolCallId: 'w', status: 'cancelled' }], request), null);
  // A terminal request status refuses.
  assert.equal(decide([call], { ...request, status: 'completed' }), null);
  // Argument drift still refuses.
  assert.equal(decide([call], { ...request, rawInput: { ...rawInput, content: 'changed\n' } }), null);
});

test("Grok model discovery uses the runtime catalog and requires confined egress", async () => {
  const revision = "a".repeat(64);
  let egressVerified = true;
  let cliVersion = "1.0.99";
  let launches = 0;
  const launchOptions = [];
  const agents = [];
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true,
      confinementVerified: true, egressVerified, cliVersion, cliSha256: "b".repeat(64),
      runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => "/workspace",
    drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    loadCliCatalog: async () => ({ models: [
      { id: "grok-4.8", label: "Grok 4.8" },
      { id: "grok-4.7", label: "Grok 4.7" },
    ], defaultModelId: "grok-4.8", observedAt: new Date().toISOString() }),
    createConfinedTransport: async options => {
      launches += 1;
      launchOptions.push(options);
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {};
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0,
        escalated: false, runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      agents.push(new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) {
          scripted.sendResult(frame.id, { protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
            agentInfo: { name: "Grok Build", version: cliVersion },
            _meta: { agentVersion: cliVersion, modelState: {
              currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7",
                name: "Grok 4.7", _meta: { supportsReasoningEffort: true,
                  totalContextTokens: 500000, contextWindows: [256000, 500000],
                  reasoningEffort: "xhigh", reasoningEfforts: [
                    { id: "xhigh", label: "Extra high" }] } }] } } });
        },
      } }));
      return { transport: pair.client, runtimeIdentity: { cliVersion, cliSha256: "b".repeat(64), runtimeRevision: revision } };
    },
  });
  const initial = await adapter.readinessCheck();
  assert.equal(initial.eligible, false);
  assert.equal(initial.status, "model-discovery-required");
  assert.equal(launches, 0);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(launches, 1);
  assert.deepEqual(launchOptions[0], { discovery: true }, 'discovery uses the CLI default, not a fixed model');
  assert.deepEqual(agents[0].received.map((frame) => frame.method), ["initialize"]);
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  assert.equal(ready.status, "ready");
  assert.equal(ready.modelDiscovery.source, "grok-initialize-model-state");
  assert.deepEqual(ready.modelOptions, [
    // The agent advertises the context window of the model it offers, so the
    // limit travels with that model rather than with the route.
    { id: "grok-4.7", label: "Grok 4.7", contextLimit: 500000,
      effortOptions: [{ id: "xhigh", label: "Extra high" }] },
  ]);
  cliVersion = "1.0.100";
  assert.equal((await adapter.readinessCheck()).status, "model-discovery-required");
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal((await adapter.readinessCheck()).eligible, true);
  egressVerified = false;
  const unadmitted = await adapter.readinessCheck();
  assert.equal(unadmitted.eligible, false);
  assert.equal(unadmitted.status, "not-ready");
  assert.equal(launches, 2);
});

test('the published model limit is the largest window the agent offers', async () => {
  const revision = 'a'.repeat(64), agents = [];
  let cliVersion = '1.0.99', activeWindow = 256000;
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    admission: { roleId: 'grok-readonly-contributor', modelId: 'grok-4.7', effortId: 'xhigh' },
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      egressVerified: true, cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      agents.push(new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) {
          scripted.sendResult(frame.id, { protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} } },
            agentInfo: { name: 'Grok Build', version: cliVersion },
            _meta: { agentVersion: cliVersion, modelState: {
              currentModelId: 'grok-4.7', availableModels: [{ modelId: 'grok-4.7',
                name: 'Grok 4.7', _meta: { supportsReasoningEffort: true,
                  // The agent runs this session with the smaller window and
                  // offers the larger one.
                  totalContextTokens: activeWindow, contextWindows: [256000, 500000],
                  reasoningEffort: 'xhigh', reasoningEfforts: [
                    { id: 'xhigh', label: 'Extra high' }] } }] } } });
        },
      } }));
      return { transport: pair.client, runtimeIdentity: { cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision } };
    },
  });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  // The model's limit is the largest window it offers, not the window this
  // session happens to run with.
  assert.deepEqual(ready.modelOptions, [
    { id: 'grok-4.7', label: 'Grok 4.7', contextLimit: 500000,
      effortOptions: [{ id: 'xhigh', label: 'Extra high' }] },
  ]);
  // A session that already runs with the larger window describes the same
  // model, so the catalog a selection is bound to does not change when the
  // host asks for that window.
  activeWindow = 500000;
  cliVersion = '1.0.100';
  await adapter.discoverModelOptions();
  const rerun = await adapter.readinessCheck();
  assert.deepEqual(rerun.modelOptions, ready.modelOptions);
});

test('a Grok usage artifact names the session inside the profile log', () => {
  assert.deepEqual(grokUsageArtifactLocator({ root: '/home/u/.cache/grok-host/host-abc', sessionId: 'session-one' }),
    { agentKind: 'grok', root: '/home/u/.cache/grok-host/host-abc', sessionId: 'session-one' });
  // A log without a session id cannot be read for one child, so it is no
  // artifact rather than another session's tokens.
  assert.equal(grokUsageArtifactLocator({ root: '/home/u/.cache/grok-host/host-abc', sessionId: null }), null);
  assert.equal(grokUsageArtifactLocator({ root: '', sessionId: 'session-one' }), null);
});

test('Grok direct target requires a host checkout binding and opens the sandbox workspace', async () => {
  const revision = 'a'.repeat(64), cliVersion = '1.0.99', agents = [], launches = [];
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    admission: { roleId: 'grok-readonly-contributor', modelId: 'grok-4.7', effortId: 'xhigh' },
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      egressVerified: true, cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async input => {
      launches.push(input);
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {}; pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      agents.push(new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) { scripted.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: 'Grok Build', version: cliVersion },
          _meta: { agentVersion: cliVersion, modelState: { currentModelId: 'grok-4.7', availableModels: [
            { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { supportsReasoningEffort: true,
              totalContextTokens: 500000, contextWindows: [256000, 500000], reasoningEffort: 'xhigh',
              reasoningEfforts: [{ id: 'xhigh', label: 'Extra high' }] } }] } } }); },
        'session/new'(frame, scripted) { scripted.sendResult(frame.id, { sessionId: 'direct-session', configOptions:
          [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
            type: 'select', currentValue: value, options: [{ value, name: value }] })) }); },
        'session/prompt'(frame, scripted) {
          scripted.sendNotification('session/update', { sessionId: frame.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
          scripted.sendResult(frame.id, { stopReason: 'end_turn' });
        },
      } }));
      return { transport: pair.client, confined: true, networkAvailable: true,
        runtimeIdentity: { cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision } };
    } });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const proof = { checkoutPath: '/fixture/project' };
    const request = { childId: 'direct', targetMode: 'current-branch', target: proof.checkoutPath,
      projectRoot: proof.checkoutPath, checkoutWriterProof: proof, selection: { modelId: 'grok-4.7', effortId: 'xhigh',
        catalogRevision: ready.catalogRevision, runtimeRevision: revision } };
    assert.deepEqual(await adapter.resolveTarget({ targetMode: 'current-branch', checkoutWriterProof: proof }), { target: proof.checkoutPath });
    await assert.rejects(adapter.createSession(request), /identity or target/);
    const session = await adapter.createSession({ ...request, verifyCurrentCheckout: async () => proof });
    assert.equal(launches.at(-1).checkoutWriterProof, proof);
    assert.equal(agents.at(-1).received.find(frame => frame.method === 'session/new').params.cwd, '/workspace');
    const first = await adapter.sendMessage({ ...session, childId: request.childId, text: 'work',
      verifyCurrentCheckout: async () => proof });
    assert.equal(first.turnComplete, true);
    const promptCount = agents.at(-1).received.filter(frame => frame.method === 'session/prompt').length;
    await assert.rejects(adapter.sendMessage({ childId: request.childId, sessionId: session.sessionId,
      jobId: first.nextJobId, text: 'follow-up', verifyCurrentCheckout: async () => ({ checkoutPath: '/other' }) }),
    /PROMPT_AUTHORIZATION_CHANGED/);
    assert.equal(agents.at(-1).received.filter(frame => frame.method === 'session/prompt').length, promptCount);
    const diagnostics = { request() {}, close() {} };
    await adapter.createSession({ childId: 'read-diagnostics', targetMode: 'read-only', target: '/workspace',
      projectRoot: proof.checkoutPath, selection: request.selection, diagnostics });
    assert.equal(launches.at(-1).diagnostics, diagnostics);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Grok cancels on the output callback before the turn completes', async t => {
  const events = [], agents = [], revision = 'a'.repeat(64), cliVersion = '1.0.99';
  let session, cancellation, fallback;
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      egressVerified: true, cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {}; pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      let prompt;
      const agent = new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) { scripted.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: 'Grok Build', version: cliVersion },
          _meta: { agentVersion: cliVersion, modelState: { currentModelId: 'grok-4.7', availableModels: [
            { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { supportsReasoningEffort: true,
              totalContextTokens: 500000, contextWindows: [256000, 500000], reasoningEffort: 'xhigh',
              reasoningEfforts: [{ id: 'xhigh', label: 'Extra high' }] } }] } } }); },
        'session/new'(frame, scripted) { scripted.sendResult(frame.id, { sessionId: 'qualified-session', configOptions:
          [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
            type: 'select', currentValue: value, options: [{ value, name: value }] })) }); },
        'session/prompt'(frame, scripted) {
          prompt = frame;
          setImmediate(() => scripted.sendNotification('session/update', { sessionId: frame.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Provider is working.' } } }));
          // Reproduce the installed failure: without host activity observation the provider completes normally.
          fallback = setTimeout(() => scripted.sendResult(frame.id, { stopReason: 'end_turn' }), 500);
        },
        'session/cancel'(_frame, scripted) { clearTimeout(fallback); scripted.sendResult(prompt.id, { stopReason: 'cancelled' }); },
        'session/close'(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      agents.push(agent);
      return { transport: pair.client, confined: true, networkAvailable: true, attestExecution: async () => {},
        runtimeIdentity: { cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision } };
    },
  });
  t.after(async () => { clearTimeout(fallback); await adapter.shutdown(); });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  session = await adapter.createSession({ childId: 'qualified-child', parentTaskId: 'parent', target: '/workspace',
    targetMode: 'isolated-worktree', worktree: { path: '/isolated-clone' },
    onOutputChunk(text, jobId) {
      events.push({ text, jobId });
      if (!cancellation) cancellation = Promise.resolve().then(() => adapter.cancel({ ...session, childId: 'qualified-child' }));
    },
    selection: { modelId: 'grok-4.7', effortId: 'xhigh', catalogRevision: ready.catalogRevision, runtimeRevision: revision } });
  await assertBindingPersists('grok-build', session);
  const result = await adapter.sendMessage({ ...session, childId: 'qualified-child', text: 'Read and plan; do not edit.' });
  assert.deepEqual(events, [{ text: 'Provider is working.', jobId: session.jobId }]);
  assert.equal(result.terminalSummary.reason, 'CANCELLED_BY_PARENT');
  assert.equal(result.cancelled, true);
  assert.equal((await cancellation).reconciled, true);
  for (const agent of agents) agent.assertHealthy();
});

// Grok 1.0.80 reports a host permission refusal as
// `turn_ended: cancelled, cancellation_category: permission_rejected` and sends
// the prompt result `stopReason: "cancelled"`. The host did not cancel, but the
// refusal was still host-solicited, so it must not be classified as an
// unsolicited cancellation or close a session that is still consistent.
test('Grok retains its session when a host refusal makes the agent cancel the turn', async t => {
  const agents = [], revision = 'a'.repeat(64), cliVersion = '1.0.99';
  const cloneRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-refusal-'));
  t.after(() => fs.rmSync(cloneRoot, { recursive: true, force: true }));
  let prompts = 0, permissionPoller = null;
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      egressVerified: true, cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {}; pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      const agent = new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) { scripted.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: 'Grok Build', version: cliVersion },
          _meta: { agentVersion: cliVersion, modelState: { currentModelId: 'grok-4.7', availableModels: [
            { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { supportsReasoningEffort: true,
              totalContextTokens: 500000, contextWindows: [256000, 500000], reasoningEffort: 'xhigh',
              reasoningEfforts: [{ id: 'xhigh', label: 'Extra high' }] } }] } } }); },
        'session/new'(frame, scripted) { scripted.sendResult(frame.id, { sessionId: 'refusal-session', configOptions:
          [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
            type: 'select', currentValue: value, options: [{ value, name: value }] })) }); },
        'session/prompt'(frame, scripted) {
          prompts += 1;
          if (prompts > 1) {
            scripted.sendNotification('session/update', { sessionId: frame.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } } });
            scripted.sendResult(frame.id, { stopReason: 'end_turn' });
            return;
          }
          const command = 'python3 -c "print(1)"', description = 'Probe';
          const toolCall = { toolCallId: 'call-refused', kind: 'execute', title: 'Run Command',
            rawInput: { variant: 'Bash', command, description, is_background: false, cwd: '/etc' },
            _meta: { "x.ai/tool": { version: 1, name: 'run_terminal_command', kind: 'execute',
              namespace: 'grok_build', label: 'Run Command', read_only: false,
              input: { command, description } } } };
          scripted.sendNotification('session/update', { sessionId: frame.params.sessionId,
            update: { sessionUpdate: 'tool_call', ...toolCall } });
          scripted.sendRaw({ jsonrpc: '2.0', id: 'perm-refused', method: 'session/request_permission',
            params: { sessionId: frame.params.sessionId, toolCall, options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } });
          const reply = setInterval(() => {
            if (!scripted.responses.some(frame => frame.id === 'perm-refused')) return;
            clearInterval(reply);
            permissionPoller = null;
            scripted.sendResult(frame.id, { stopReason: 'cancelled' });
          }, 2);
          permissionPoller = reply;
        },
        'session/close'(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      agents.push(agent);
      return { transport: pair.client, confined: true, networkAvailable: true,
        runtimeIdentity: { cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision } };
    } });
  t.after(async () => { if (permissionPoller) clearInterval(permissionPoller); await adapter.shutdown(); });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: 'refused-child', parentTaskId: 'parent',
    target: '/workspace', targetMode: 'isolated-worktree', worktree: { path: cloneRoot },
    selection: { modelId: 'grok-4.7', effortId: 'xhigh', catalogRevision: ready.catalogRevision, runtimeRevision: revision } });
  const result = await adapter.sendMessage({ ...session, childId: 'refused-child', text: 'solve' });
  assert.equal(result.terminalSummary.outcome, 'FAILED');
  assert.equal(result.terminalSummary.reason, 'PERMISSION_REFUSED');
  assert.equal(result.sessionClosed, false);
  assert.equal(result.sessionRetained, true);
  assert.notEqual(result.nextJobId, session.jobId);
  const followUp = await adapter.sendMessage({ ...session, childId: 'refused-child',
    jobId: result.nextJobId, text: 'continue' });
  assert.equal(followUp.turnComplete, true);
  for (const agent of agents) agent.assertHealthy();
});

// Its binding shape is also pinned, because Grok is
// the one adapter whose provenance string the store accepts for a single
// agent kind: `grok-initialize-model-state` is valid only for `grok-build`,
// and an adapter kind rename would strand every start in reconciliation.
test("the Grok binding shape persists, and only under the Grok agent kind", async () => {
  const session = {
    sessionId: "grok-session", jobId: "grok-job", connectionId: "grok_fixture",
    provider: "grok-build", model: "grok-code-fast",
    observedModelId: "grok-code-fast", observedEffortId: "high",
    observedConfigSource: "grok-initialize-model-state",
    observedConfigAt: new Date().toISOString(),
  };
  await assertBindingPersists("grok-build", session);
  // The same shape under any other kind is not a store the panel can read: it
  // is a start that fails at binding persistence, exactly as a null effort id
  // once did for Cursor and Claude.
  await assert.rejects(assertBindingPersists("claude-code", session),
    /observed config needs ACP echo provenance/);
});

test("Grok session config switches a default-model session to the exact selection", async () => {
  const config = (model, effort) => [
    { id: "model", type: "select", currentValue: model,
      options: ["grok-4.7", "grok-4.7-build-fast"].map((value) => ({ value, name: value })) },
    { id: "reasoning_effort", type: "select", currentValue: effort,
      options: ["high", "xhigh"].map((value) => ({ value, name: value })) },
  ];
  const calls = [];
  let current = { model: "grok-4.7", effort: "xhigh" };
  const core = { async setConfigOption(jobId, id, value) {
    calls.push([jobId, id, value]);
    current = { ...current, [id === "model" ? "model" : "effort"]: value };
    return { jobId, configSelections: config(current.model, current.effort) };
  } };
  const job = await selectSessionConfig(core,
    { jobId: "job-1", configSelections: config("grok-4.7", "xhigh") }, "grok-4.7-build-fast", "xhigh");
  assert.deepEqual(calls, [["job-1", "model", "grok-4.7-build-fast"]]);
  assert.equal(job.configSelections[0].currentValue, "grok-4.7-build-fast");
  // A value the session does not advertise is never forced; the caller's
  // exact-echo check then refuses the session.
  calls.length = 0;
  const unchanged = await selectSessionConfig(core,
    { jobId: "job-2", configSelections: config("grok-4.7", "xhigh") }, "grok-9", "xhigh");
  assert.deepEqual(calls, []);
  assert.equal(unchanged.configSelections[0].currentValue, "grok-4.7");
});

test("Grok forces fresh verification on discovery only, never on the open path", async () => {
  const revision = "a".repeat(64), cliVersion = "1.0.99";
  const freshFlags = [];
  const responses = [];
  let stopReason = "end_turn", captures = 0;
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    verifyRuntime: async (options) => {
      freshFlags.push(options?.fresh === true);
      return { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
        egressVerified: true, cliVersion, cliSha256: "b".repeat(64), runtimeRevision: revision };
    },
    resolveReadOnlyTarget: async () => "/workspace",
    drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {}; pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) { scripted.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
          agentInfo: { name: "Grok Build", version: cliVersion },
          _meta: { agentVersion: cliVersion, modelState: { currentModelId: "grok-4.7",
            availableModels: [{ modelId: "grok-4.7", name: "Grok 4.7",
              _meta: { supportsReasoningEffort: true, totalContextTokens: 500000,
                contextWindows: [256000, 500000], reasoningEffort: "xhigh",
                reasoningEfforts: [{ id: "xhigh", label: "Extra high" }] } }] } } }); },
        "session/new"(frame, scripted) { scripted.sendResult(frame.id, { sessionId: "grok-fresh-pin",
          configOptions: [["model", "grok-4.7"], ["reasoning_effort", "xhigh"]]
            .map(([id, value]) => ({ id, name: id, type: "select", currentValue: value,
              options: [{ value, name: value }] })) }); },
        "session/set_config_option"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: [["model", "grok-4.7"], ["reasoning_effort", "xhigh"]]
            .map(([id, value]) => ({ id, name: id, type: "select", currentValue: value,
              options: [{ value, name: value }] })) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "grok-fresh-pin",
            update: { sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "pinned answer" } } });
          scripted.sendResult(frame.id, { stopReason });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { transport: pair.client, confined: true, networkAvailable: true, usageHome: "/fixture-grok-home",
        runtimeIdentity: { cliVersion, cliSha256: "b".repeat(64), runtimeRevision: revision } };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.ok(freshFlags.some(Boolean), "discovery must force at least one fresh verification");
  freshFlags.length = 0;
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const session = await adapter.createSession({ childId: "grok-fresh-pin", parentTaskId: "parent",
    target: "/workspace", targetMode: "read-only", onPromptResponse: value => responses.push(value),
    selection: { modelId: "grok-4.7", effortId: "xhigh",
      catalogRevision: ready.catalogRevision, runtimeRevision: revision } });
  const result = await adapter.sendMessage({ ...session, childId: "grok-fresh-pin",
    text: "prove the path verified", captureUsageArtifact: async locator => {
      captures++;
      assert.equal(locator.root, "/fixture-grok-home");
      return { tokens: { inputTokens: 17, source: "agent-artifact" }, speed: null };
    } });
  assert.equal(result.turnComplete, true);
  assert.deepEqual(result.messages.map((message) => message.text), ["pinned answer"]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].wireStopReason, "end_turn");
  assert.ok(freshFlags.length >= 3, "every open step must still verify");
  assert.equal(freshFlags.some(Boolean), false,
    "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
  stopReason = "refusal";
  const refused = await adapter.sendMessage({ ...session, childId: "grok-fresh-pin", jobId: result.nextJobId,
    text: "retain usage on refusal", captureUsageArtifact: async () => {
      captures++;
      return { tokens: { inputTokens: 18, source: "agent-artifact" }, speed: null };
    } });
  assert.equal(refused.sessionRetained, true);
  assert.equal(refused.usageCaptured.tokens.inputTokens, 18);
  assert.equal(captures, 2);
  stopReason = "end_turn";
  let enteredCapture, releaseCapture;
  const entered = new Promise(resolve => { enteredCapture = resolve; });
  const release = new Promise(resolve => { releaseCapture = resolve; });
  const sent = adapter.sendMessage({ ...session, childId: "grok-fresh-pin", jobId: refused.nextJobId,
    text: "cancel after terminal", captureUsageArtifact: async () => {
      enteredCapture(); await release;
      return { tokens: { inputTokens: 19, source: "agent-artifact" }, speed: null };
    } });
  await entered;
  const cancelling = adapter.cancel({ childId: "grok-fresh-pin", sessionId: session.sessionId,
    jobId: refused.nextJobId });
  releaseCapture();
  const completed = await sent;
  const firstCancel = await cancelling;
  assert.equal(completed.turnComplete, true);
  assert.equal(completed.usageCaptured.tokens.inputTokens, 19);
  assert.equal(firstCancel.cancelled, false, "the completed prompt was not cancelled");
  const nextCancel = await adapter.cancel({ childId: "grok-fresh-pin", sessionId: session.sessionId,
    jobId: completed.nextJobId });
  assert.equal(nextCancel.cancelled, true);
  assert.equal(nextCancel.reconciled, true);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('Grok can resume a prior sessionId without a new session/new', async () => {
  const revision = 'a'.repeat(64), cliVersion = '1.0.99', agents = [];
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    admission: { roleId: 'grok-readonly-contributor', modelId: 'grok-4.7', effortId: 'xhigh' },
    verifyRuntime: async () => ({ eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
      egressVerified: true, cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision }),
    resolveReadOnlyTarget: async () => '/workspace', drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.ready = async () => {}; pair.client.onLocalWrite = () => {};
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
        runRootRemoved: true, credentialRemoved: true, cleanupObligationRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
      agents.push(new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, scripted) { scripted.sendResult(frame.id, { protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } }, agentInfo: { name: 'Grok Build', version: cliVersion },
          _meta: { agentVersion: cliVersion, modelState: { currentModelId: 'grok-4.7', availableModels: [
            { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { supportsReasoningEffort: true,
              totalContextTokens: 500000, contextWindows: [256000, 500000], reasoningEffort: 'xhigh',
              reasoningEfforts: [{ id: 'xhigh', label: 'Extra high' }] } }] } } }); },
        'session/new'(frame, scripted) { scripted.sendResult(frame.id, { sessionId: 'grok-resume-fixture', configOptions:
          [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
            type: 'select', currentValue: value, options: [{ value, name: value }] })) }); },
        'session/resume'(frame, scripted) { scripted.sendResult(frame.id, { configOptions:
          [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
            type: 'select', currentValue: value, options: [{ value, name: value }] })) }); },
        'session/prompt'(frame, scripted) { scripted.sendResult(frame.id, { stopReason: 'end_turn' }); },
      } }));
      return { transport: pair.client, confined: true, networkAvailable: true,
        runtimeIdentity: { cliVersion, cliSha256: 'b'.repeat(64), runtimeRevision: revision } };
    } });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const selection = { modelId: 'grok-4.7', effortId: 'xhigh', catalogRevision: ready.catalogRevision, runtimeRevision: revision };
    const first = await adapter.createSession({ childId: 'grok-resume-source', targetMode: 'read-only', target: '/workspace', selection });
    const resumed = await adapter.resumeSession({ childId: 'grok-resume-target', sessionId: first.sessionId,
      targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    await assert.rejects(adapter.resumeSession({ childId: 'grok-resume-bad', sessionId: '',
      targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
    const staleResume = { childId: 'grok-resume-stale', sessionId: 'saved-session', targetMode: 'read-only', target: '/workspace',
      selection: { ...selection, runtimeRevision: 'f'.repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /provider route changed before session creation/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('a trusted Grok launch accepts changes to other models and refuses a change to the selected one', async () => {
  const revision = 'a'.repeat(64), cliVersion = '1.0.99', cliSha256 = 'b'.repeat(64);
  const model = (modelId, { name = modelId, tokens = 500000, efforts = ['high', 'xhigh'] } = {}) => ({ modelId, name,
    _meta: { supportsReasoningEffort: true, totalContextTokens: tokens, contextWindows: [tokens],
      reasoningEffort: efforts.at(-1), reasoningEfforts: efforts.map(id => ({ id, label: id })) } });
  const offered = [model('grok-4.7'), model('grok-other')];
  let live = offered, opened = 0, reaped = 0;
  const launch = (host) => {
    const pair = createInMemoryTransportPair();
    pair.client.ready = async () => {}; pair.client.onLocalWrite = () => {};
    pair.client.reap = async () => { if (host) reaped += 1; return host
      ? { status: 'CONFIRMED_EMPTY', remainingMembers: 0, trustedHost: { confirmed: true, wireProcessGroupEmpty: true } }
      : { status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false, runRootRemoved: true, credentialRemoved: true,
        cleanupObligationRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }; };
    new ScriptedAgent(pair.agent, { handlers: {
      initialize(frame, scripted) { scripted.sendResult(frame.id, { protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: 'Grok Build', version: cliVersion },
        _meta: { agentVersion: cliVersion, modelState: { currentModelId: (host ? live : offered)[0].modelId,
          availableModels: host ? live : offered } } }); },
      'session/new'(frame, scripted) { opened += 1; scripted.sendResult(frame.id, { sessionId: `grok-drift-${opened}`,
        configOptions: [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']].map(([id, value]) => ({ id, name: id,
          type: 'select', currentValue: value, options: [{ value, name: value }] })) }); },
    } });
    return pair.client;
  };
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true, egressVerified: true,
    cliVersion, cliSha256, runtimeRevision: revision };
  const adapter = await createGrokReadOnlyAdapter({ featureDir, coreDir,
    admission: { roleId: 'grok-readonly-contributor', modelId: 'grok-4.7', effortId: 'xhigh' },
    verifyRuntime: async () => proof, verifyTrustedHostRuntime: async () => proof,
    resolveReadOnlyTarget: async () => '/workspace', drainRetainedStarts: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async () => ({ transport: launch(false), confined: true, networkAvailable: true,
      runtimeIdentity: { cliVersion, cliSha256, runtimeRevision: revision } }),
    createTrustedHostTransport: async ({ modelId, effortId }) => ({ ok: true, transport: launch(true),
      hostAccess: { readHost: true, writeHost: true, runHostCommands: true }, runtimeDigest: 'c'.repeat(64),
      plan: { agentKind: 'grok-build', accessMode: 'trusted-full-host', modelId, effortId,
        runtimeDigest: 'c'.repeat(64) } }) });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: 'grok-4.7', effortId: 'xhigh', catalogRevision: ready.catalogRevision,
      runtimeRevision: ready.runtimeRevision };
    let children = 0;
    const open = (extra = {}) => adapter.createSession({ childId: `drift-${++children}`, parentTaskId: 'parent',
      projectRoot: featureDir, targetMode: 'read-only', target: '/workspace', selection: { ...selection, ...extra },
      trustedHost: { selection: {} } });
    live = [model('grok-added', { tokens: 256000 }), model('grok-4.7')];
    assert.equal((await open()).observedModelId, 'grok-4.7');
    assert.equal(opened, 1);
    for (const [change, rows] of [
      ['the selected effort is gone', [model('grok-4.7', { efforts: ['high'] }), model('grok-other')]],
      ['the selected model has another context limit', [model('grok-4.7', { tokens: 256000 }), model('grok-other')]],
      ['the selected model is gone', [model('grok-other')]],
      ['the selected name is ambiguous', [model('grok-4.7'), model('grok-4.7')]],
    ]) {
      live = rows;
      const before = reaped;
      await assert.rejects(open(), Error, change);
      assert.equal(opened, 1, `${change}: no session is opened`);
      assert.equal(reaped > before, true, `${change}: the process is reaped`);
    }
    live = offered;
    await assert.rejects(open({ catalogRevision: 'd'.repeat(64) }), /changed before session creation/);
    await assert.rejects(open({ runtimeRevision: 'e'.repeat(64) }), /route changed before session creation/);
    assert.equal(opened, 1);
  } finally { await adapter.shutdown(); }
});
