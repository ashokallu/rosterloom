import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { AGY_TESTED_CLI_VERSION } from "./host-agy-candidate.mjs";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir, symlink, link, readFile, rename, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { AGY_PERMISSION_PROMPT_MODE, selectAgyModelAndEffort,
  agyIsolatedWorktreePermissionDecision, agyOwnerMcpPermissionDecision,
  createAgyWorktreePermissionController, createAgyReadOnlyAdapter as createAdapter,
  probeAgyHostModelOptions, probeAgySessionOptions, agyCoreOptions, AGY_PROMPT_IDLE_TIMEOUT_MS, AGY_PROMPT_REQUEST_TIMEOUT_MS,
  canAgySessionSidecarRelocate, createAgySessionSidecarRelocatedCwdVerifier } from "./host-agy-adapter.mjs";
import { AGY_ROLE_ID, agyCredentialHome } from "./host-agy-runtime.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { assertRuntimeChangeStopsSession } from "./session-runtime.fixture.mjs";

const REVISION = "b".repeat(64);
function createAgyReadOnlyAdapter(options) {
  return createAdapter({
    ...options,
    discoverCatalog: options.discoverCatalog ?? (() => probeAgySessionOptions(options)),
  });
}

test("AGY host model listing maps documented effort slugs and keeps fixed Orchestrator identifiers", async () => {
  const catalog = await probeAgyHostModelOptions(async () => ({ runtimeRevision: REVISION, stdout: [
    "Available models:",
    "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
    "gemini-4-neon-high             Gemini 4 Neon (High)",
    "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
    "gemini-pro-orchestrator        Orchestrator (Carbon)",
    "claude-opus-thinking         Claude Opus (Thinking)",
  ].join("\n") }));
  assert.equal(catalog.modelDiscovery.source, "agy-host-models");
  assert.equal(catalog.runtimeRevision, REVISION);
  assert.deepEqual(catalog.modelOptions.map(model => [model.id, model.effortOptions.map(effort => effort.id)]), [
    ["gemini-4-neon", ["xhigh", "high"]], ["gemini-pro-orchestrator-neon", ["default"]],
    ["gemini-pro-orchestrator", ["default"]], ["claude-opus-thinking", ["default"]],
  ]);
});

test("AGY host model listing preserves base effort alongside a tier", async () => {
  const catalog = await probeAgyHostModelOptions(async () => ({ runtimeRevision: REVISION,
    stdout: "example-high  Example (High)\nexample  Example" }));
  assert.deepEqual(catalog.modelOptions[0].effortOptions.map(option => option.id), ["high", "default"]);
});

test("AGY host model listing rejects malformed or ambiguous output without exposing it", async () => {
  for (const stdout of ["", "sign-in required", "a  Example\na  Example", "a-high  A (High)\na-low  B (Low)"]) {
    await assert.rejects(probeAgyHostModelOptions(async () => ({ stdout, runtimeRevision: REVISION })),
      { message: "Antigravity host model listing has an unsupported format" });
  }
});

const AUTH_METHODS = [{ id: "oauth-personal", type: "agent", name: "Log in with Google" }];

test('AGY readers approve only bound host project tools, never native commands or foreign MCP', () => {
  const owner = { sessionId: 'session', jobId: 'job' };
  const job = { ...owner, phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const request = (name, args) => ({ sessionId: owner.sessionId, toolCall: {
    toolCallId: 'tool', title: `codex-project-tools_${name}`, kind: 'other', status: 'pending',
    rawInput: { arguments: args, ...args }, _meta: { is_mcp_tool_call: true, mcp: { server: 'codex-project-tools', tool: name } },
  }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] });
  const decide = (permission, activeJob = job, observe = true, enabled = true, diagnostics = false) => {
    const policy = createAgyWorktreePermissionController(null, { projectTools: enabled, diagnostics });
    if (observe) policy.observe({ ...permission.toolCall, sessionUpdate: 'tool_call' }, owner);
    return policy.decide(permission, activeJob);
  };
  for (const permission of [request('shell', { command: 'pwd' }), request('web_search', { query: 'public documentation' })]) {
    assert.equal(decide(permission), 'allow');
    assert.equal(decide(permission, job, false), null);
    assert.equal(decide(permission, job, true, false), null);
    assert.equal(decide(permission, { ...job, stopIntent: 'CANCEL_REQUESTED' }), null);
    assert.equal(decide(permission, { ...job, jobId: 'foreign' }), null);
  }
  const hostDiagnostics = request('host_diagnostics', { operation: 'host-resource-summary' });
  assert.equal(decide(hostDiagnostics), null);
  assert.equal(decide(hostDiagnostics, job, true, true, true), 'allow');
  assert.equal(decide(request('host_diagnostics', { operation: 'unknown' }), job, true, true, true), null);
  assert.equal(decide(request('host_diagnostics', { operation: 'host-resource-summary', path: '/etc' }), job, true, true, true), null);
  const shell = request('shell', { command: 'pwd' });
  for (const changed of [
    request('other', { command: 'pwd' }), request('shell', { command: 'pwd', cwd: '/etc' }),
    request('shell', { command: 'pwd', env: {} }), request('shell', { command: 'pwd', timeout_ms: 120001 }),
    request('web_search', { query: 'public', url: 'https://example.invalid' }),
    { ...shell, toolCall: { ...shell.toolCall, kind: 'execute' } },
    { ...shell, toolCall: { ...shell.toolCall, rawInput: { arguments: { command: 'pwd' }, command: 'other' } } },
    { ...shell, toolCall: { ...shell.toolCall, _meta: { is_mcp_tool_call: true, mcp: { server: 'foreign', tool: 'shell' } } } },
    { ...shell, options: [...shell.options, { optionId: 'second', kind: 'allow_once' }] },
  ]) assert.equal(decide(changed), null);
  const policy = createAgyWorktreePermissionController(null, { projectTools: true });
  policy.observe({ ...shell.toolCall, sessionUpdate: 'tool_call' }, owner);
  assert.equal(policy.decide({ ...shell, toolCall: { ...shell.toolCall, title: 'other' } }, job), null);
  assert.equal(policy.decide(shell, job), 'allow');
  assert.equal(policy.decide(shell, job), null);
});

test('AGY only permits the exact pending managed web call when tool networking is enabled', () => {
  const job = { jobId: 'job', sessionId: 'session', phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const call = {
    name: 'mcp_codex-project-tools_web_search', kind: 'fetch', toolCallId: 'fetch',
    status: 'pending', rawInput: { query: 'https://example.com/', toolSummary: 'Read example.com' },
  };
  const request = {
    sessionId: job.sessionId, toolCall: call,
    options: [{ kind: 'allow_once', optionId: 'once' }],
  };
  const enabled = createAgyWorktreePermissionController(null, { projectTools: true });
  assert.equal(enabled.decide(request, job), null);
  enabled.observe({ ...call, sessionUpdate: 'tool_call' }, job);
  assert.equal(enabled.decide(request, job), 'once');
  assert.equal(enabled.decide(request, job), null);

  const disabled = createAgyWorktreePermissionController(null, { projectTools: true, toolNetworkDisabled: true });
  disabled.observe({ ...call, sessionUpdate: 'tool_call' }, job);
  assert.equal(disabled.decide(request, job), null);

  for (const change of [{ name: 'mcp_other_web_search' }, { rawInput: { query: 'https://example.org/' } }]) {
    const controller = createAgyWorktreePermissionController(null, { projectTools: true });
    controller.observe({ ...call, sessionUpdate: 'tool_call' }, job);
    assert.equal(controller.decide({ ...request, toolCall: { ...call, ...change } }, job), null);
  }
});

test('AGY owner MCP permissions require the exact advertised server and observed call', () => {
  const owner = { sessionId: 'session', jobId: 'job' };
  const job = { ...owner, phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const permission = { sessionId: owner.sessionId, toolCall: {
    toolCallId: 'tool', title: 'context7_remote_resolve-library-id', kind: 'other', status: 'pending',
    rawInput: { arguments: { query: 'docs' }, query: 'docs' },
    _meta: { is_mcp_tool_call: true, mcp: { server: 'context7_remote', tool: 'resolve-library-id' } },
  }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
  const policy = createAgyWorktreePermissionController(null,
    { projectTools: false, ownerMcpServers: ['context7_remote'] });
  policy.observe({ ...permission.toolCall, sessionUpdate: 'tool_call' }, owner);
  assert.equal(policy.decide(permission, job), 'allow');
  assert.equal(policy.decide(permission, job), null);
  assert.equal(agyOwnerMcpPermissionDecision(permission, ['other']), null);
  assert.equal(agyOwnerMcpPermissionDecision({ ...permission, toolCall: {
    ...permission.toolCall, title: 'foreign_resolve-library-id' } }, ['context7_remote']), null);
  assert.equal(agyOwnerMcpPermissionDecision({ ...permission, toolCall: {
    ...permission.toolCall, _meta: { ...permission.toolCall._meta, extra: true } } }, ['context7_remote']), null);
});

test("AGY worktree permissions support native writes, replacements and shell development", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = { toolCall: { kind: "edit", title: "Run write_to_file?", rawInput: {
    CodeContent: "ok\n", Description: "write marker", Overwrite: true,
    TargetFile: "/workspace/probe.txt",
  } }, options: [{ optionId: "allow", kind: "allow_once" },
    { optionId: "reject", kind: "reject_once" }] };
  assert.equal(agyIsolatedWorktreePermissionDecision(request, root), "allow");
  for (const [name, rawInput] of [
    ['replace_file_content', { TargetFile: '/workspace/probe.txt', TargetContent: 'old', ReplacementContent: 'new', AllowMultiple: false }],
    ['multi_replace_file_content', { TargetFile: '/workspace/probe.txt', ReplacementChunks: [{ TargetContent: 'old', ReplacementContent: 'new' }] }],
    ['create_file', { file_path: '/workspace/new.txt', content: 'new' }],
    ['edit_file', { path: '/workspace/probe.txt', edits: [] }],
  ]) assert.equal(agyIsolatedWorktreePermissionDecision({ ...request,
    toolCall: { kind: 'edit', title: `Run ${name}?`, rawInput } }, root), 'allow');
  const shell = { ...request, toolCall: { kind: 'execute', title: 'node --version',
    rawInput: { CommandLine: 'node --version', Cwd: '/workspace', Blocking: true } } };
  assert.equal(agyIsolatedWorktreePermissionDecision(shell, root), 'allow');
  await mkdir(path.join(root, 'src'));
  assert.equal(agyIsolatedWorktreePermissionDecision({ ...shell, toolCall: { ...shell.toolCall,
    rawInput: { command: 'node --version', cwd: '/workspace/src' } } }, root), 'allow');
  for (const rawInput of [
    { CommandLine: 'node --version', Cwd: '/etc' },
    { CommandLine: 'node --version', Cwd: '/workspace/missing' },
    { CommandLine: 'node --version', Cwd: '/workspace/.git' },
    { CommandLine: 'node --version', env: {} },
    { CommandLine: 'node --version', sandbox_permissions: 'require_escalated' },
    { CommandLine: 'node --version', command: 'other' },
    { CommandLine: 'node --version', Cwd: '/workspace', cwd: '/workspace' },
    { CommandLine: '' }, { CommandLine: 'node\0--version' },
  ]) assert.equal(agyIsolatedWorktreePermissionDecision({ ...shell,
    toolCall: { ...shell.toolCall, rawInput } }, root), null);
  assert.equal(agyIsolatedWorktreePermissionDecision(request), null);
  for (const changed of [
    { ...request, toolCall: { ...request.toolCall,
      rawInput: { ...request.toolCall.rawInput, TargetFile: "/etc/probe.txt" } } },
    { ...request, toolCall: { ...request.toolCall,
      rawInput: { ...request.toolCall.rawInput, TargetFile: "/workspace/../etc/probe.txt" } } },
    { ...request, toolCall: { ...request.toolCall, kind: "execute" } },
    { ...request, toolCall: { ...request.toolCall, title: 'Run unknown_tool?' } },
    { ...request, toolCall: { ...request.toolCall, locations: [{ path: '/etc/probe.txt' }] } },
    { ...request, toolCall: { ...request.toolCall, _meta: { mcp: { tool: 'external' } } } },
    { ...request, options: [...request.options, { optionId: "allow-2", kind: "allow_once" }] },
  ]) assert.equal(agyIsolatedWorktreePermissionDecision(changed, root), null);
});

test("AGY authorizes a bound shell call with a summarized title and confines report writes", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-bound-permission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reportOutput = { mounted: true, record: { parentPath: path.dirname(root), name: path.basename(root) },
    assertCurrent() {} };
  const controller = createAgyWorktreePermissionController(root, { reportOutput });
  const job = { jobId: "job", sessionId: "session", phase: "TURN_ACTIVE", stopIntent: "NONE" };
  const options = [{ kind: "allow_once", optionId: "allow" }];
  const base = { sessionId: job.sessionId, options };
  const shell = { toolCallId: "shell", title: "Inspect project instructions", kind: "execute", status: "pending",
    rawInput: { CommandLine: "node --version", WorkingDirectory: "/workspace" } };
  controller.observe({ sessionUpdate: "tool_call", ...shell }, job);
  assert.equal(controller.decide({ ...base, toolCall: { ...shell, rawInput: { CommandLine: "pwd" } } }, job), null);
  assert.equal(controller.decide({ ...base, toolCall: shell }, job), "allow");
  assert.equal(controller.decide({ ...base, toolCall: shell }, job), null);

  const edit = { toolCallId: "report", title: "Run write_to_file?", kind: "edit", status: "pending",
    rawInput: { TargetFile: "/agent-output/report.md" } };
  const readOnly = createAgyWorktreePermissionController(null, { reportOutput });
  readOnly.observe({ sessionUpdate: "tool_call", ...edit }, job);
  assert.equal(readOnly.decide({ ...base, toolCall: edit }, job), "allow");
  const escaped = { ...edit, toolCallId: "escape", rawInput: { TargetFile: "/agent-output/../workspace/report.md" } };
  readOnly.observe({ sessionUpdate: "tool_call", ...escaped }, job);
  assert.equal(readOnly.decide({ ...base, toolCall: escaped }, job), null);

  const target = "/agent-output/summary.txt";
  const native = {
    name: "write_file",
    title: "Write summary.txt",
    kind: "edit",
    status: "pending",
    rawInput: { Path: target, Content: "report", Overwrite: false },
    locations: [{ path: target }],
  };
  const exact = { ...native, toolCallId: "native-report" };
  controller.observe({ sessionUpdate: "tool_call", ...exact, status: "in_progress" }, job);
  controller.observe({ sessionUpdate: "tool_call_update", toolCallId: exact.toolCallId, status: "pending" }, job);
  assert.equal(controller.decide({ ...base, toolCall: { ...exact, name: "edit_file" } }, job), null);
  assert.equal(controller.decide({ ...base, toolCall: exact }, job), options[0].optionId);
  assert.equal(controller.decide({ ...base, toolCall: exact }, job), null);

  for (const [suffix, changes] of [
    ["unobserved-name", { name: undefined }],
    ["outside-report", { rawInput: { ...native.rawInput, Path: "/workspace/summary.txt" }, locations: [] }],
    ["conflicting-target", { locations: [{ path: "/workspace/summary.txt" }] }],
    ["additional-target", { rawInput: { ...native.rawInput, TargetFile: "/workspace/summary.txt" } }],
  ]) {
    const observed = { ...native, ...changes, toolCallId: `native-${suffix}` };
    controller.observe({ sessionUpdate: "tool_call", ...observed }, job);
    const requested = { ...observed, name: "write_file" };
    assert.equal(controller.decide({ ...base, toolCall: requested }, job), null);
  }

  const unmounted = createAgyWorktreePermissionController(root);
  unmounted.observe({ sessionUpdate: "tool_call", ...exact }, job);
  assert.equal(unmounted.decide({ ...base, toolCall: exact }, job), null);
});

test("AGY sandboxed writer permissions authorize bound native workspace writes and edits", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-native-writer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "theory"));
  await writeFile(path.join(root, "theory", "README.md"), "old\n");
  const job = { jobId: "job", sessionId: "session", phase: "TURN_ACTIVE", stopIntent: "NONE" };
  const base = { sessionId: job.sessionId, options: [{ kind: "allow_once", optionId: "allow" }] };
  const target = "/workspace/theory/README.md";
  const write = { toolCallId: "native-write", name: "write_file", title: "Write README.md",
    kind: "edit", status: "pending",
    rawInput: { Path: target, Content: "new\n", Overwrite: true }, locations: [{ path: target }] };
  const edit = { toolCallId: "native-edit", name: "edit_file", title: "Edit README.md",
    kind: "edit", status: "pending",
    rawInput: { Path: target, OldText: "old", NewText: "new" }, locations: [{ path: target }] };
  // The checkout host path is the permission root; the agent only ever
  // names the sandbox /workspace projection of it.
  const writer = createAgyWorktreePermissionController(root, { workspaceNativeEdits: true });
  writer.observe({ sessionUpdate: "tool_call", ...write }, job);
  assert.equal(writer.decide({ ...base, toolCall: write }, job), "allow");
  assert.equal(writer.decide({ ...base, toolCall: write }, job), null);
  writer.observe({ sessionUpdate: "tool_call", ...edit }, job);
  assert.equal(writer.decide({ ...base, toolCall: edit }, job), "allow");
  assert.equal(writer.decide({ ...base, toolCall: edit }, job), null);
  for (const [suffix, toolCall] of [
    ["outside", { ...write, toolCallId: "native-outside",
      rawInput: { Path: "/etc/README.md", Content: "x" }, locations: [{ path: "/etc/README.md" }] }],
    ["traversal", { ...write, toolCallId: "native-traversal",
      rawInput: { Path: "/workspace/../etc/README.md", Content: "x" } }],
    ["conflicting-location", { ...write, toolCallId: "native-conflicting-location",
      locations: [{ path: "/workspace/theory/other.md" }] }],
    ["extra-field", { ...write, toolCallId: "native-extra",
      rawInput: { Path: target, Content: "x", TargetFile: target } }],
    ["name-mismatch", { ...edit, toolCallId: "native-mismatch", name: "write_file" }],
  ]) {
    const controller = createAgyWorktreePermissionController(root, { workspaceNativeEdits: true });
    const observed = suffix === "name-mismatch" ? edit : toolCall;
    controller.observe({ sessionUpdate: "tool_call", ...observed, toolCallId: toolCall.toolCallId }, job);
    assert.equal(controller.decide({ ...base, toolCall }, job), null, suffix);
  }
  // A name first appearing in the permission subject was never observed.
  const unobserved = createAgyWorktreePermissionController(root, { workspaceNativeEdits: true });
  assert.equal(unobserved.decide({ ...base, toolCall: write }, job), null);
  // A reader has no workspace root: the same native write stays refused,
  // while a legacy in-workspace edit is still authorized for a writer.
  const reader = createAgyWorktreePermissionController(null);
  reader.observe({ sessionUpdate: "tool_call", ...write }, job);
  assert.equal(reader.decide({ ...base, toolCall: write }, job), null);
  assert.equal(agyIsolatedWorktreePermissionDecision({ toolCall: { kind: "edit",
    title: "Run write_to_file?", rawInput: { TargetFile: target, CodeContent: "x" } },
    options: base.options }, root), "allow");
  assert.equal(await readFile(path.join(root, "theory", "README.md"), "utf8"), "old\n",
    "permission decisions alone never write the file");
});

test('AGY contextual permission rejects real symlinks and hard links', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-links-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const clone = path.join(root,'clone'), outside=path.join(root,'outside');
  await mkdir(clone);await mkdir(outside);
  await writeFile(path.join(outside,'canary'),'unchanged');
  await symlink(outside,path.join(clone,'escape'));
  await symlink(path.join(outside,'canary'),path.join(clone,'leaf'));
  await link(path.join(outside,'canary'),path.join(clone,'hard'));
  const request = target => ({toolCall:{kind:'edit',title:'Run write_to_file?',rawInput:{CodeContent:'changed',Description:'fixture',Overwrite:true,TargetFile:target}},options:[{optionId:'allow',kind:'allow_once'}]});
  for(const target of ['/workspace/escape/canary','/workspace/leaf','/workspace/hard','/workspace/.git/config'])
    assert.equal(agyIsolatedWorktreePermissionDecision(request(target),clone),null,target);
  assert.equal(agyIsolatedWorktreePermissionDecision(request('/workspace/new/directory/file'),clone),'allow');
  assert.equal(await readFile(path.join(outside,'canary'),'utf8'),'unchanged');
  for (const cwd of ['/workspace/escape', '/workspace/leaf']) assert.equal(
    agyIsolatedWorktreePermissionDecision({ toolCall: { kind: 'execute', title: 'node --version',
      rawInput: { CommandLine: 'node --version', Cwd: cwd } }, options: [{ optionId: 'allow', kind: 'allow_once' }] }, clone), null);
});

test('AGY approvals bind the pending native call, active job and exact-once decision', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-binding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const start = { sessionUpdate: 'tool_call', toolCallId: 'native-call', kind: 'execute',
    status: 'pending', title: 'node --version', rawInput: { CommandLine: 'node --version', Cwd: '/workspace' } };
  const owner = { sessionId: 'session', jobId: 'job' };
  const job = { ...owner, phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const permission = { sessionId: 'session', toolCall: { ...start },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] };
  delete permission.toolCall.sessionUpdate;
  const policy = createAgyWorktreePermissionController(root);
  assert.equal(policy.decide(permission, job), null);
  policy.observe(start, owner);
  for (const changed of [
    { ...job, phase: 'TERMINAL' }, { ...job, stopIntent: 'CANCEL_REQUESTED' },
    { ...job, stopIntent: 'DEADLINE_EXPIRED' }, { ...job, jobId: 'foreign' },
    { ...job, sessionId: 'foreign' },
  ]) assert.equal(policy.decide(permission, changed), null);
  for (const toolCall of [
    { ...permission.toolCall, rawInput: { CommandLine: 'other', Cwd: '/workspace' } },
    { ...permission.toolCall, toolCallId: 'foreign' },
    { ...permission.toolCall, title: 'other' },
    { ...permission.toolCall, locations: [{ path: '/etc' }] },
    { ...permission.toolCall, status: 'completed' },
  ]) assert.equal(policy.decide({ ...permission, toolCall }, job), null);
  assert.equal(policy.decide(permission, job), 'allow');
  assert.equal(policy.decide(permission, job), null);
  policy.observe(start, owner);
  assert.equal(policy.decide(permission, job), null);
  const ended = createAgyWorktreePermissionController(root);
  ended.observe(start, owner);
  ended.observe({ sessionUpdate: 'tool_call_update', toolCallId: start.toolCallId, status: 'failed' }, owner);
  assert.equal(ended.decide(permission, job), null);
});

test("AGY project shell correlates sparse permission requests with the observed call", () => {
  const controller = createAgyWorktreePermissionController(null, { projectTools: true });
  const job = { jobId: "active-job", sessionId: "active-session", phase: "TURN_ACTIVE", stopIntent: "NONE" };
  const options = [{ kind: "allow_once", optionId: "allow" }];
  const raw = { command: "pwd", cwd: "/workspace" };
  const wireMeta = { is_mcp_tool_call: true, mcp: { server: "codex-project-tools", tool: "shell" } };
  function announce(toolCallId, input = raw) {
    controller.observe({
      sessionUpdate: "tool_call", toolCallId, kind: "other", status: "pending",
      title: "codex-project-tools_shell", _meta: wireMeta,
    }, job);
    controller.observe({ sessionUpdate: "tool_call_update", toolCallId, rawInput: input }, job);
  }
  function ask(toolCall, owner = job) {
    return controller.decide({ sessionId: job.sessionId, options, toolCall }, owner);
  }

  assert.equal(ask({ toolCallId: "unobserved" }), null);
  announce("sparse");
  assert.equal(ask({ toolCallId: "sparse" }), "allow");
  assert.equal(ask({ toolCallId: "sparse" }), null);

  announce("wrapped", { arguments: raw, ...raw });
  assert.equal(ask({ toolCallId: "wrapped", title: "Run workspace shell", rawInput: raw }), null);
  assert.equal(ask({ toolCallId: "wrapped", rawInput: raw }), "allow");
  announce("changed");
  assert.equal(ask({ toolCallId: "changed", rawInput: { ...raw, command: "ls" } }), null);
  assert.equal(ask({ toolCallId: "changed", _meta: { ...wireMeta, mcp: { ...wireMeta.mcp, tool: "web_search" } } }), null);
  assert.equal(ask({ toolCallId: "changed" }, { ...job, stopIntent: "CANCELLED" }), null);
  controller.observe({ sessionUpdate: "tool_call_update", toolCallId: "changed", status: "completed" }, job);
  assert.equal(ask({ toolCallId: "changed" }), null);

  announce("bad-wrapper", { arguments: raw, ...raw, command: "ls" });
  assert.equal(ask({ toolCallId: "bad-wrapper" }), null);
  const nativeCall = {
    toolCallId: "native-shell-call",
    name: "mcp_codex-project-tools_shell",
    kind: "other",
    title: "Read marker",
    rawInput: { command: "cat marker.txt", toolSummary: "Read marker" },
    status: "pending",
  };
  assert.equal(ask(nativeCall), null);
  controller.observe({ sessionUpdate: "tool_call", ...nativeCall, status: "in_progress" }, job);
  controller.observe({ sessionUpdate: "tool_call_update", ...nativeCall }, job);
  assert.equal(ask({ ...nativeCall, name: "mcp_different-server_shell" }), null);
  assert.equal(ask({ ...nativeCall, rawInput: { ...nativeCall.rawInput, cwd: "/tmp" } }), null);
  assert.equal(ask({ ...nativeCall, rawInput: { ...nativeCall.rawInput, toolSummary: "Changed" } }), null);
  assert.equal(ask(nativeCall), "allow");
  assert.equal(ask(nativeCall), null);
});

test('AGY bound project shell delegates cwd validation to the sandbox broker', () => {
  const owner = { jobId: 'fixture-job', sessionId: 'fixture-session' };
  const job = { ...owner, phase: 'TURN_ACTIVE', stopIntent: 'NONE' };
  const options = [{ optionId: 'fixture-allow', kind: 'allow_once' }];
  const controller = createAgyWorktreePermissionController(null, { projectTools: true, toolNetworkDisabled: true });

  function decide(cwd, { offered = options, requestedCwd = cwd } = {}) {
    const rawInput = { command: 'git --no-pager show --format= --name-only HEAD', cwd };
    const toolCall = { toolCallId: `fixture-call-${cwd}`, name: 'mcp_codex-project-tools_shell',
      kind: 'other', status: 'pending', rawInput };
    controller.observe({ sessionUpdate: 'tool_call', ...toolCall }, owner);
    return controller.decide({ sessionId: owner.sessionId, options: offered,
      toolCall: { toolCallId: toolCall.toolCallId, rawInput: { ...rawInput, cwd: requestedCwd } } }, job);
  }

  assert.equal(decide('/workspace/scripts'), options[0].optionId);
  assert.equal(decide('/tmp'), options[0].optionId);
  assert.equal(decide('/workspace/missing'), options[0].optionId);
  assert.equal(decide('/etc'), null);
  assert.equal(decide('/workspace/../tmp'), null);
  assert.equal(decide('/workspace/.git'), null);
  assert.equal(decide('/workspace/docs', { requestedCwd: '/tmp' }), null);
  assert.equal(decide('/workspace/tests', { offered: [{ optionId: 'fixture-deny', kind: 'reject_once' }] }), null);
});

test('AGY core permission wire approves writers and refuses readers and cancelled turns', async t => {
  const { AcpControlCore } = await import('../../scripts/acp/core.mjs');
  const { createInMemoryTransportPair } = await import('../../scripts/acp/in-memory-transport.mjs');
  const { ScriptedAgent } = await import('../../scripts/acp/lab/scripted-agent.mjs');
  const { ManualClock } = await import('../../scripts/acp/lab/manual-clock.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-wire-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  for (const writable of [true, false]) {
    const pair = createInMemoryTransportPair(), clock = new ManualClock();
    const agent = new ScriptedAgent(pair.agent, { handlers: { 'session/prompt'() {} } });
    const policy = createAgyWorktreePermissionController(root);
    const core = new AcpControlCore({ transport: pair.client, clock, connectionId: 'agy-wire', coreInstanceId: 'agy-wire',
      ...(writable ? { permissionDecision: (permission, job) => policy.decide(permission, job),
        onSessionUpdate: (update, owner) => policy.observe(update, owner) } : {}) });
    await core.initialize();
    const job = await core.createSession({ cwd: '/workspace' });
    const pending = core.prompt(job.jobId, 'native command'); await flush();
    const ask = async (id, toolId) => {
      const tool = { toolCallId: toolId, kind: 'execute', status: 'pending', title: 'node --version',
        rawInput: { CommandLine: 'node --version', Cwd: '/workspace' } };
      agent.sendNotification('session/update', { sessionId: job.sessionId, update: { sessionUpdate: 'tool_call', ...tool } });
      agent.sendRaw({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
        sessionId: job.sessionId, toolCall: tool,
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }] } });
      await flush();
      return agent.responses.find(frame => frame.id === id)?.result?.outcome;
    };
    assert.deepEqual(await ask('p1', 'native-first'), { outcome: 'selected', optionId: writable ? 'allow' : 'deny' });
    core.cancel(job.jobId);
    assert.deepEqual(await ask('p2', 'native-late'), { outcome: 'cancelled' });
    const request = agent.received.find(frame => frame.method === 'session/prompt');
    agent.sendResult(request.id, { stopReason: 'cancelled' });
    assert.equal((await pending).outcome, 'CANCELLED');
    await core.release(job.jobId); core.shutdown();
    assert.equal(clock.pendingCount, 0); agent.assertHealthy();
  }
});


// A faithful mock of the pinned server's ACP surface: `authenticate` refreshes
// the stored token, `session/new` advertises a native `configOptions` list
// with the three vendor modes and the CCPA model list, and every tool asks
// `session/request_permission`, which the staged core denies.
function fakeCore(calls, { models = [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { value: "gemini-4-argon", name: "Gemini 4 Argon" }], authFails = false,
  thinkingLevels = ['low', 'medium', 'high'], ignoreEffortEcho = false, levelsByModel = null } = {}) {
  let selections = null;
  const session = () => ({ jobId: "job-1", sessionId: "session-1", configSelections: selections });
  return {
    async initialize() { calls.push("initialize"); return { authMethods: AUTH_METHODS }; },
    async authenticate(methodId) {
      calls.push(`authenticate:${methodId}`);
      if (authFails) throw new Error(typeof authFails === "string" ? authFails : "-32000 Authentication required");
      return { methodId, authenticated: true };
    },
    async createSession({ cwd }) {
      calls.push(`session/new:${cwd}`);
      selections = [
        { id: "model", type: "select", category: "model", currentValue: models[0].value, options: models },
        { id: "mode", type: "select", category: "mode", currentValue: "default", options: [
          { value: "default", name: "Default" }, { value: "auto_edit", name: "Auto Edit" },
          { value: "yolo", name: "YOLO" }] },
        ...(thinkingLevels === null ? [] : [{ id: 'thinking_level', type: 'select', category: 'thought_level',
          currentValue: 'high', options: thinkingLevels.map(value => ({ value, name: value })) }]),
      ];
      return session();
    },
    async resumeSession({ sessionId, cwd }) {
      calls.push(`session/resume:${sessionId}:${cwd}`);
      selections = [
        { id: "model", type: "select", category: "model", currentValue: models[0].value, options: models },
        { id: "mode", type: "select", category: "mode", currentValue: "default", options: [
          { value: "default", name: "Default" }, { value: "auto_edit", name: "Auto Edit" },
          { value: "yolo", name: "YOLO" }] },
        ...(thinkingLevels === null ? [] : [{ id: 'thinking_level', type: 'select', category: 'thought_level',
          currentValue: 'high', options: thinkingLevels.map(value => ({ value, name: value })) }]),
      ];
      return session();
    },
    async setConfigOption(jobId, configId, value) {
      calls.push(`set:${configId}=${value}`);
      selections = selections.map((entry) => entry.id === configId && !(ignoreEffortEcho && configId === 'thinking_level')
        ? { ...entry, currentValue: value } : entry);
      if (configId === 'model' && Object.hasOwn(levelsByModel ?? {}, value)) {
        const levels = levelsByModel[value];
        const existing = selections.find(entry => entry.id === 'thinking_level');
        selections = selections.filter(entry => entry.id !== 'thinking_level');
        if (levels !== null) selections.push({ id: 'thinking_level', type: 'select', category: 'thought_level',
          currentValue: levels.includes(existing?.currentValue) ? existing.currentValue : levels[0],
          options: levels.map(value => ({ value, name: value })) });
      }
      return session();
    },
    observe() { return session(); },
    changeThinking(value) { selections = selections.map(entry => entry.id === 'thinking_level' ? { ...entry, currentValue: value } : entry); },
    addThinking() { selections.push({ id: 'thinking_level', type: 'select', category: 'thought_level',
      currentValue: 'high', options: [{ value: 'high', name: 'high' }] }); },
    async prompt() {
      assert.equal(this.options.requireTextResponse, true);
      this.options.onPromptResponse?.({
        schemaVersion: 1,
        requestId: 1,
        jobId: "job-1",
        sessionId: "session-1",
        responseKind: "result",
        wireStopReason: "end_turn",
        errorCode: null,
      });
      return { outcome: "FAILED", reason: "EMPTY_RESULT", completeness: "COMPLETE", admissible: false };
    },
    async release(jobId) { calls.push(`release:${jobId}`); return { released: true }; },
    shutdown() { calls.push("shutdown"); },
  };
}

async function stagedCore(calls, options) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-adapter-core-"));
  globalThis.__agyAdapterTestCore = () => fakeCore(calls, options);
  await writeFile(path.join(dir, "core.mjs"),
    "export class AcpControlCore { constructor(options) { this.options = options; " +
    "return Object.assign(globalThis.__agyAdapterTestCore(), { options }); } }\n");
  return dir;
}

function lease(calls, { networkAvailable = true } = {}) {
  return { confined: true, networkAvailable, workspace: "/workspace",
    providerEgress: () => ({ accepted: 2, acceptedByAuthority: { "oauth2.googleapis.com:443": 1,
      "daily-cloudcode-pa.googleapis.com:443": 1 } }),
    transport: {
      onLocalWrite() {},
      async reap() { calls.push("reap"); return { status: "CONFIRMED_EMPTY", remainingMembers: 0,
        bridgeRootRemoved: true, credentialCopiesRemoved: true, cleanupObligationRemoved: true,
        providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }; },
    } };
}

const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
  runtimeRevision: REVISION, serverVersion: "1.1.1" };

test("Antigravity discovery selects default mode and discovers native thinking levels per model", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const result = await probeAgySessionOptions({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls) });
  assert.equal(result.modeId, AGY_PERMISSION_PROMPT_MODE);
  assert.equal(result.modeConfigId, "mode");
  assert.equal(result.modelConfigId, "model");
  assert.deepEqual(result.modelOptions.map((model) => model.id),
    ["gemini-3.8-flash", "gemini-4-argon"]);
  assert.deepEqual(result.modelOptions[0].effortOptions.map(option => option.id), ['low', 'medium', 'high']);
  assert.equal(result.modelOptions[0].effortConfigId, 'thinking_level');
  assert.equal(result.modelDiscovery.source, "acp-session-config");
  assert.equal(result.modelDiscovery.effortControl, "acp-session-config");
  assert.equal(result.runtimeRevision, REVISION);
  assert.deepEqual(result.providerEgress.acceptedByAuthority,
    { "oauth2.googleapis.com:443": 1, "daily-cloudcode-pa.googleapis.com:443": 1 });
  // Never auto_edit or yolo; the discovery run selects the permission-prompt
  // mode and releases before any prompt.
  assert.deepEqual(calls, ["initialize", "authenticate:oauth-personal", "session/new:/workspace",
    "set:mode=default", "set:model=gemini-3.8-flash", "set:model=gemini-4-argon", "release:job-1", "shutdown", "reap"]);
});

test('Antigravity discovers thinking choices after selecting each model, not from the first model alone', async t => {
  const calls = [], coreDir = await stagedCore(calls, { levelsByModel: {
    'gemini-3.8-flash': ['high'], 'gemini-4-argon': ['low', 'medium', 'high'] } });
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  const result = await probeAgySessionOptions({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls) });
  assert.deepEqual(result.modelOptions.map(model => model.effortOptions.map(effort => effort.id)),
    [['high'], ['low', 'medium', 'high']]);
});

test('Antigravity keeps all advertised models when their effort controls differ', async t => {
  const models = [
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { value: 'orchestrator', name: 'Orchestrator' },
    { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  ];
  const calls = [], coreDir = await stagedCore(calls, { models, levelsByModel: {
    'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh', 'max'],
    orchestrator: null,
    'gemini-3.8-flash': ['high'],
  } });
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  const result = await probeAgySessionOptions({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls) });
  assert.deepEqual(result.modelOptions.map(option => option.id), models.map(model => model.value));
  assert.deepEqual(result.modelOptions.map(option => option.effortOptions.map(effort => effort.id)),
    [['low', 'medium', 'high'], ['low', 'medium', 'high', 'xhigh', 'max'], ['default'], ['high']]);
  assert.equal(result.modelOptions[2].effortOptions[0].label, 'Provider default');
  assert.equal(result.modelOptions[2].effortConfigId, null);
  assert.equal(result.modelDiscovery.effortControl, 'acp-session-config-or-provider-default');
});

test('Antigravity discovery handles xhigh and absent effort controls over the ACP wire', async () => {
  const { createInMemoryTransportPair } = await import('../../scripts/acp/in-memory-transport.mjs');
  const { ScriptedAgent } = await import('../../scripts/acp/lab/scripted-agent.mjs');
  const pair = createInMemoryTransportPair();
  const models = [{ value: 'hydrogen', name: 'Hydrogen' }, { value: 'orchestrator', name: 'Orchestrator' }];
  let model = 'hydrogen', mode = 'default', effort = 'high';
  const config = () => [
    { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: model, options: models },
    { id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue: mode,
      options: [{ value: 'default', name: 'Default' }] },
    ...(model === 'orchestrator' ? [] : [{ id: 'thinking_level', name: 'Thinking', type: 'select',
      category: 'thought_level', currentValue: effort,
      options: ['low', 'medium', 'high', 'xhigh'].map(value => ({ value, name: value })) }]),
  ];
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    initialize(frame, peer) { peer.sendResult(frame.id, { protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      agentInfo: { name: 'fixture', version: '1' }, authMethods: AUTH_METHODS }); },
    authenticate(frame, peer) { peer.sendResult(frame.id, {}); },
    'session/new'(frame, peer) { peer.sendResult(frame.id, { sessionId: 'fixture-session', configOptions: config() }); },
    'session/set_config_option'(frame, peer) {
      if (frame.params.configId === 'model') model = frame.params.value;
      if (frame.params.configId === 'mode') mode = frame.params.value;
      if (frame.params.configId === 'thinking_level') effort = frame.params.value;
      peer.sendResult(frame.id, { configOptions: config() });
    },
  } });
  pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', remainingMembers: 0,
    bridgeRootRemoved: true, credentialCopiesRemoved: true, cleanupObligationRemoved: true,
    providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } });
  const result = await probeAgySessionOptions({ featureDir: '/fixture', coreDir: path.resolve('scripts/acp'),
    verifyRuntime: async () => proof, createLeasedTransport: async () => ({ transport: pair.client, workspace: '/workspace' }) });
  assert.deepEqual(result.modelOptions.map(option => option.effortOptions.map(entry => entry.id)),
    [['low', 'medium', 'high', 'xhigh'], ['default']]);
  agent.assertHealthy();
});

test('Antigravity selects advertised future effort values and handles a model without a control', async () => {
  const calls = [], core = fakeCore(calls, { levelsByModel: {
    'gemini-4-argon': ['low', 'medium', 'high', 'xhigh'], 'gemini-3.8-flash': null,
  } });
  let job = await core.createSession({ cwd: '/workspace' });
  let selected = await selectAgyModelAndEffort(core, job, { modelId: 'gemini-4-argon', effortId: 'xhigh' });
  assert.equal(selected.effortConfigId, 'thinking_level');
  assert.ok(calls.includes('set:thinking_level=xhigh'));
  selected = await selectAgyModelAndEffort(core, selected.job, { modelId: 'gemini-3.8-flash', effortId: 'default' });
  assert.equal(selected.effortConfigId, null);
  assert.equal(calls.includes('set:thinking_level=default'), false);
  await assert.rejects(selectAgyModelAndEffort(core, selected.job,
    { modelId: 'gemini-3.8-flash', effortId: 'high' }), /thinking level/);
});

test('Antigravity selection rejects unavailable, malformed and unconfirmed thinking choices', async () => {
  for (const thinkingLevels of [null, [], ['unexpected']]) {
    const core = fakeCore([], { thinkingLevels }), job = await core.createSession({ cwd: '/workspace' });
    await assert.rejects(selectAgyModelAndEffort(core, job, { modelId: 'gemini-4-argon', effortId: 'high' }), /thinking/);
  }
  const core = fakeCore([], { ignoreEffortEcho: true }), job = await core.createSession({ cwd: '/workspace' });
  await assert.rejects(selectAgyModelAndEffort(core, job, { modelId: 'gemini-4-argon', effortId: 'low' }), /confirm/);
  await assert.rejects(selectAgyModelAndEffort(core, job, { modelId: 'gemini-4-argon', effortId: 'max' }), /thinking/);
});

test('Antigravity never treats a model control as a thinking-level target', async () => {
  const calls = [];
  const model = { id: 'model', type: 'select', category: 'model', currentValue: 'model-a',
    options: [{ value: 'model-a', name: 'Model A' }] };
  const mistaken = { id: 'model', type: 'select', category: 'thought_level', currentValue: 'high',
    options: [{ value: 'high', name: 'High' }] };
  const job = { jobId: 'job', configSelections: [model, mistaken] };
  const core = { async setConfigOption(_jobId, id, value) { calls.push([id, value]); return job; } };
  await assert.rejects(selectAgyModelAndEffort(core, job, { modelId: 'model-a', effortId: 'high' }), /invalid thinking-level selector/);
  assert.deepEqual(calls, [['model', 'model-a']]);
});

test("Antigravity mixed catalog default retains the verified provider-selected effort", async t => {
  const calls = [], coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let current, prompts = 0;
  globalThis.__agyAdapterTestCore = () => {
    current = fakeCore(calls);
    const prompt = current.prompt;
    current.prompt = async function (...args) { prompts++; return prompt.apply(this, args); };
    return current;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
    discoverCatalog: () => probeAgyHostModelOptions(async () => ({ runtimeRevision: REVISION,
      stdout: "gemini-4-argon  Gemini 4 Argon\ngemini-4-argon-high  Gemini 4 Argon (High)" })) });
  t.after(() => adapter.shutdown());
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const create = childId => adapter.createSession({ childId, targetMode: "read-only", target: "/workspace",
    selection: { modelId: "gemini-4-argon", effortId: "default",
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } });
  const send = (childId, session) => adapter.sendMessage({ childId, sessionId: session.sessionId,
    jobId: session.jobId, text: "fixture" });
  const first = await create("mixed-default");
  assert.equal(Object.hasOwn(first, "observedEffortId"), false);
  assert.equal(calls.some(call => call.startsWith("set:thinking_level=")), false);
  await send("mixed-default", first);
  assert.equal(prompts, 1);

  const changed = await create("mixed-default-drift");
  current.changeThinking("low");
  await assert.rejects(send("mixed-default-drift", changed), /thinking level changed/);
  assert.equal(prompts, 1);
});

test('Antigravity rejects thinking-level drift before dispatching a prompt', async t => {
  const calls = [], coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let current, prompts = 0;
  globalThis.__agyAdapterTestCore = () => {
    current = fakeCore(calls); current.prompt = async () => { prompts++; }; return current;
  };
  let forwardedDiagnostics;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async options => { forwardedDiagnostics = options?.diagnostics; return lease(calls); },
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions(); const readiness = await adapter.readinessCheck();
  const diagnostics = { request() {}, close() {} };
  const session = await adapter.createSession({ childId: 'thinking-drift', targetMode: 'read-only', target: '/workspace', diagnostics,
    selection: { modelId: 'gemini-4-argon', effortId: 'high', catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } });
  assert.equal(forwardedDiagnostics, diagnostics);
  current.changeThinking('low');
  await assert.rejects(adapter.sendMessage({ childId: 'thinking-drift', sessionId: session.sessionId,
    jobId: session.jobId, text: 'never sent' }), /thinking level changed/);
  assert.equal(prompts, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('Antigravity sessions use advertised xhigh or an honest provider default', async t => {
  const calls = [], options = { levelsByModel: {
    'gemini-3.8-flash': null, 'gemini-4-argon': ['low', 'medium', 'high', 'xhigh'],
  } };
  const coreDir = await stagedCore(calls, options);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let current, prompts = 0;
  globalThis.__agyAdapterTestCore = () => {
    current = fakeCore(calls, options);
    const prompt = current.prompt;
    current.prompt = async function (...args) { prompts++; return prompt.apply(this, args); };
    return current;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const create = (childId, modelId, effortId) => adapter.createSession({ childId,
    targetMode: 'read-only', target: '/workspace', selection: { modelId, effortId,
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } });
  const high = await create('advertised-xhigh', 'gemini-4-argon', 'xhigh');
  assert.equal(high.observedEffortId, 'xhigh');
  await assertBindingPersists('agy', high);
  await adapter.sendMessage({ childId: 'advertised-xhigh', sessionId: high.sessionId, jobId: high.jobId, text: 'fixture' });
  const defaultSession = await create('provider-default', 'gemini-3.8-flash', 'default');
  assert.equal(defaultSession.observedModelId, 'gemini-3.8-flash');
  assert.equal(defaultSession.observedConfigSource, 'acp-session-config-echo:model-only');
  assert.equal(Object.hasOwn(defaultSession, 'observedEffortId'), false);
  await assertBindingPersists('agy', defaultSession, { modelId: 'gemini-3.8-flash', effortId: 'default',
    catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64) });
  await adapter.sendMessage({ childId: 'provider-default', sessionId: defaultSession.sessionId, jobId: defaultSession.jobId, text: 'fixture' });
  assert.equal(prompts, 2);
  const drift = await create('default-drift', 'gemini-3.8-flash', 'default');
  current.addThinking();
  await assert.rejects(adapter.sendMessage({ childId: 'default-drift', sessionId: drift.sessionId,
    jobId: drift.jobId, text: 'never sent' }), /thinking level changed/);
  assert.equal(prompts, 2);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Antigravity discovery fails closed when authenticate needs the owner Connect action", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls, { authFails: true });
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  await assert.rejects(probeAgySessionOptions({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls) }),
  /Authentication required/);
  assert.equal(calls.includes("session/new:/workspace"), false);
  assert.equal(calls.includes("reap"), true);
});

test("Antigravity points a headless authentication rejection to the sandbox login command", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls, { authFails: "No browser is available here" });
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  await assert.rejects(probeAgySessionOptions({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls) }),
  { code: "AGY_OWNER_SIGN_IN_REQUIRED", message: /sandbox profile needs sign-in.*--terminal-login/ });
  assert.equal(calls.includes("session/new:/workspace"), false);
});

test("Antigravity reports the CLI version when the CLI supplies ACP", async t => {
  const calls = [], coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => ({ ...proof, cliPath: '/installed/agy', cliVersion: '1.5.10' }),
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  const ready = await adapter.readinessCheck();
  assert.equal(ready.expectedVersion, AGY_TESTED_CLI_VERSION);
  assert.equal(ready.installedVersion, '1.5.10');
  assert.equal(ready.expectedCliVersion, AGY_TESTED_CLI_VERSION);
  assert.equal(ready.installedCliVersion, '1.5.10');
  await adapter.shutdown();
});

test("Antigravity refuses a CLI launch signed in only for the other access mode", async () => {
  let trustedHostReady = true;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
    verifyRuntime: async () => ({ ...proof, cliPath: "/installed/agy", trustedHostReady,
      credentialHomeReady: !trustedHostReady, egressVerified: !trustedHostReady }),
    createLeasedTransport: async () => assert.fail("unexpected sandbox launch"),
    createTrustedHostTransport: async () => assert.fail("unexpected trusted launch"),
    resolveReadOnlyTarget: async () => "/workspace",
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
  });
  await assert.rejects(adapter.createSession({}), /sandbox profile.*--terminal-login, then retry/);
  trustedHostReady = false;
  await assert.rejects(adapter.createSession({ trustedHost: {} }), /Trusted full host profile.*--terminal-login --trusted-host/);
});

test("Antigravity adapter admits only against its exact role and reports the native server version", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  await assert.rejects(createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: "cursor-readonly-contributor", runtimeRevision: REVISION } }), TypeError);
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  assert.equal(adapter.kind, "agy");
  assert.equal(adapter.readOnlyRole.roleId, AGY_ROLE_ID);
  let readiness = await adapter.readinessCheck();
  assert.equal(readiness.status, "model-discovery-required");
  assert.equal(readiness.installedVersion, "1.1.1");
  assert.equal(readiness.installedCliVersion, null);
  assert.deepEqual(readiness.modelOptions, []);
  assert.deepEqual(await adapter.discoverModelOptions(), { refreshed: true });
  readiness = await adapter.readinessCheck();
  assert.equal(readiness.status, "ready");
  assert.equal(readiness.eligible, true);
  assert.match(readiness.catalogRevision, /^[0-9a-f]{64}$/);
  assert.equal(readiness.modelOptions.length, 2);
  await assert.rejects(adapter.resolveTarget({ targetMode: "worktree" }), /invalid/);
  assert.deepEqual(await adapter.resolveTarget({ targetMode: "read-only" }), { target: "/workspace" });
  assert.deepEqual(await adapter.resolveTarget({ targetMode: "isolated-worktree" }),
    { target: "/workspace" });
  // A stale or foreign selection never launches a lease.
  const launches = calls.length;
  await assert.rejects(adapter.createSession({ childId: "c1", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "max",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } }), /stale/);
  assert.equal(calls.length, launches);
  const promptResponses = [];
  const session = await adapter.createSession({ childId: "c1", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION },
    onPromptResponse: (observation) => promptResponses.push(observation) });
  assert.equal(session.provider, "agy");
  assert.equal(session.observedModelId, "gemini-4-argon");
  assert.equal(session.observedEffortId, "high");
  assert.match(session.connectionId, /^agy_[0-9a-f]{32}$/);
  // Regression: the host persists exactly this shape as the child binding;
  // the first installed build's null effort and missing connectionId were
  // rejected there, and every AGY start settled into reconciliation.
  await assertBindingPersists("agy", session);
  assert.deepEqual(calls.slice(launches), ["initialize", "authenticate:oauth-personal",
    "session/new:/workspace", "set:mode=default", "set:model=gemini-4-argon", "set:thinking_level=high"]);
  const empty = await adapter.sendMessage({ childId: "c1", sessionId: session.sessionId,
    jobId: session.jobId, text: "reply" });
  assert.equal(empty.turnComplete, false);
  assert.equal(empty.terminalSummary.reason, "EMPTY_RESULT");
  assert.equal(empty.cleanupComplete, true);
  assert.deepEqual(promptResponses, [{
    schemaVersion: 1,
    requestId: 1,
    jobId: "job-1",
    sessionId: "session-1",
    responseKind: "result",
    wireStopReason: "end_turn",
    errorCode: null,
  }]);
  await assert.rejects(adapter.sendMessage({ childId: "c1", sessionId: session.sessionId,
    jobId: session.jobId, text: "replay" }), /session/);
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
});

test('AGY readiness accepts an observed server with no published version string', async t => {
  const calls = [], coreDir = await stagedCore(calls), rootDir = await mkdtemp(path.join(os.tmpdir(), 'agy-unknown-version-'));
  const unknownVersion = { ...proof, serverVersion: null, cliVersion: null };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => unknownVersion, createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter(adapter);
  t.after(async () => { await host.shutdown(); await rm(coreDir, { recursive: true, force: true }); await rm(rootDir, { recursive: true, force: true }); });
  const result = await host.refreshAgentModels({ kind: 'agy' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.agent.installedVersion, null);
  assert.equal(result.json.agent.components.cli.installedVersion, null);
  assert.equal(result.json.agent.eligible, true);
});

test('AGY refresh with xhigh can prepare the next host grant', async t => {
  const calls = [], coreDir = await stagedCore(calls, { levelsByModel: {
    'gemini-3.8-flash': null, 'gemini-4-argon': ['low', 'medium', 'high', 'xhigh'],
  } });
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agy-xhigh-grant-'));
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  host.registerAgentAdapter(adapter);
  t.after(async () => { await host.shutdown(); await rm(coreDir, { recursive: true, force: true });
    await rm(rootDir, { recursive: true, force: true }); });
  const refreshed = await host.refreshAgentModels({ kind: 'agy' });
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.deepEqual(refreshed.json.agent.modelOptions.find(model => model.id === 'gemini-4-argon')
    .effortOptions.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh']);
  const config = { kind: 'agy', modelId: 'gemini-4-argon', effortId: 'xhigh',
    catalogRevision: refreshed.json.agent.catalogRevision, runtimeRevision: refreshed.json.agent.runtimeRevision };
  const prepared = await host.prepareGrant({ conversationId: 'parent', agentKinds: ['agy'], agentConfigs: [config] });
  assert.equal(prepared.ok, true, prepared.error);
  const defaultPrepared = await host.prepareGrant({ conversationId: 'other-parent', agentKinds: ['agy'],
    agentConfigs: [{ ...config, modelId: 'gemini-3.8-flash', effortId: 'default' }] });
  assert.equal(defaultPrepared.ok, true, defaultPrepared.error);
});

test('Antigravity refresh adopts an upgraded system runtime and rejects old selections', async t => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let current = REVISION;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => ({ ...proof, runtimeRevision: current }),
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const old = await adapter.readinessCheck();
    const selection = { modelId: 'gemini-4-argon', effortId: 'high',
      catalogRevision: old.catalogRevision, runtimeRevision: REVISION };
    current = '2'.repeat(64);
    assert.equal((await adapter.readinessCheck()).eligible, false);
    await assert.rejects(adapter.createSession({ childId: 'old', targetMode: 'read-only',
      target: '/workspace', selection }), /stale/);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.equal(ready.runtimeRevision, current);
    await assert.rejects(adapter.createSession({ childId: 'old', targetMode: 'read-only',
      target: '/workspace', selection }), /stale/);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Antigravity adapter refuses a lease that lost provider access", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  let admitted = true;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => lease(calls, { networkAvailable: admitted }),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  admitted = false;
  await assert.rejects(adapter.createSession({ childId: "c2", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } }),
  /not confined with provider access/);
  assert.equal(calls.filter((call) => call === "reap").length >= 2, true);
});

test("AGY accepts the host-owned isolated clone and keeps its ACP cwd at /workspace", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  const clone = await mkdtemp(path.join(os.tmpdir(), "agy-isolated-target-"));
  t.after(async () => {
    await rm(coreDir, { recursive: true, force: true });
    await rm(clone, { recursive: true, force: true });
  });
  const launches = [];
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async (options) => {
      launches.push(options);
      return lease(calls);
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  const selection = { modelId: "gemini-4-argon", effortId: "high",
    catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION };
  const worktree = { path: clone, lifecycleState: "active" };
  const request = { childId: "isolated-child", parentTaskId: "owner-task",
    targetMode: "isolated-worktree", target: clone, worktree, selection };
  const launchCount = launches.length;
  for (const invalid of [
    { ...request, target: "/workspace" },
    { ...request, target: path.join(clone, "foreign") },
    { ...request, worktree: undefined },
    { ...request, worktree: { ...worktree, lifecycleState: "cleanup-eligible" } },
    { ...request, target: "relative", worktree: { ...worktree, path: "relative" } },
  ]) await assert.rejects(adapter.createSession(invalid), /stale/);
  assert.equal(launches.length, launchCount);
  const before = calls.length;
  const session = await adapter.createSession(request);
  assert.equal(launches.at(-1).target, clone);
  assert.deepEqual(launches.at(-1).worktree, worktree);
  assert.deepEqual(calls.slice(before), ["initialize", "authenticate:oauth-personal",
    "session/new:/workspace", "set:mode=default", "set:model=gemini-4-argon", "set:thinking_level=high"]);
  await assertBindingPersists("agy", session);
  const checkoutWriterProof = { checkoutPath: clone }, verifyCurrentCheckout = async () => checkoutWriterProof;
  const direct = { childId: 'direct-child', parentTaskId: 'owner-task', targetMode: 'current-branch',
    projectRoot: clone, target: clone, selection, checkoutWriterProof, verifyCurrentCheckout };
  await assert.rejects(adapter.createSession({ ...direct, verifyCurrentCheckout: undefined }), /stale/);
  await assert.rejects(adapter.createSession({ ...direct, target: '/wrong' }), /stale/);
  assert.deepEqual(await adapter.resolveTarget({ targetMode: 'current-branch', checkoutWriterProof }), { target: clone });
  const directBefore = calls.length;
  let prompts = 0;
  globalThis.__agyAdapterTestCore = () => {
    const core = fakeCore(calls); core.prompt = async () => { prompts++; }; return core;
  };
  const directSession = await adapter.createSession(direct);
  assert.equal(launches.at(-1).checkoutWriterProof, checkoutWriterProof);
  assert.equal(launches.at(-1).verifyCurrentCheckout, verifyCurrentCheckout);
  assert.equal(launches.at(-1).modelId, selection.modelId);
  assert.equal(launches.at(-1).effortId, selection.effortId);
  assert.deepEqual(calls.slice(directBefore), ["initialize", "authenticate:oauth-personal",
    "session/new:/workspace", "set:mode=default", "set:model=gemini-4-argon", "set:thinking_level=high"]);
  await assert.rejects(adapter.sendMessage({ childId: direct.childId, ...directSession, text: 'never sent',
    verifyCurrentCheckout: async () => { throw Error('grant revoked'); } }), /grant revoked/);
  assert.equal(prompts, 0);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

for (const [outcome, reason] of [['FAILED', 'REMOTE_ERROR'], ['CANCELLED', 'UNSOLICITED_CANCEL']]) {
test(`Antigravity preserves ${reason} without treating retained-session cleanup as success`, async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const base = globalThis.__agyAdapterTestCore;
  let prompts = 0;
  globalThis.__agyAdapterTestCore = () => {
    const core = base();
    core.state = "READY";
    core.prompt = async () => {
      prompts += 1;
      return prompts === 1
        ? { outcome, reason, completeness: "COMPLETE", admissible: false, stopReason: "NONE" }
        : { outcome: "SUCCEEDED", reason: "END_TURN", completeness: "COMPLETE", admissible: true, stopReason: "NORMAL_COMPLETION" };
    };
    core.recoverSession = (jobId) => { calls.push(`recover:${jobId}`); return { jobId: "job-2", sessionId: "session-1" }; };
    core.continueSession = (jobId) => { calls.push(`continue:${jobId}`); return { jobId: "job-3", sessionId: "session-1" }; };
    return core;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "c9", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } });
  const reapsBefore = calls.filter((call) => call === "reap").length;
  const failed = await adapter.sendMessage({ childId: "c9", sessionId: session.sessionId,
    jobId: session.jobId, text: "first" });
  assert.equal(failed.turnComplete, false);
  assert.equal(failed.sessionClosed, false);
  assert.equal(failed.sessionRetained, true);
  assert.equal(failed.nextJobId, "job-2");
  assert.equal(failed.terminalSummary.reason, reason);
  assert.notEqual(failed.cancelled, true);
  assert.deepEqual(JSON.parse(failed.originalTerminalJson), {
    outcome, reason, completeness: "COMPLETE", admissible: false, stopReason: "NONE",
  });
  assert.equal(calls.filter((call) => call === "reap").length, reapsBefore);
  assert.equal(calls.includes("recover:job-1"), true);
  const next = await adapter.sendMessage({ childId: "c9", sessionId: session.sessionId,
    jobId: "job-2", text: "second" });
  assert.equal(next.turnComplete, true);
  assert.deepEqual(JSON.parse(next.originalTerminalJson), {
    outcome: "SUCCEEDED", reason: "END_TURN", completeness: "COMPLETE", admissible: true, stopReason: "NORMAL_COMPLETION",
  });
  assert.equal(next.nextJobId, "job-3");
  assert.equal(prompts, 2);
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
  assert.equal(JSON.parse(failed.originalTerminalJson).reason, reason,
    'successful follow-up and cleanup never rewrite the failed original terminal');
});
}

test("Antigravity reports the usage artifact on the retained, terminal and failed turn paths", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  const usageHome = await mkdtemp(path.join(os.tmpdir(), "agy-usage-home-"));
  t.after(async () => {
    await rm(coreDir, { recursive: true, force: true });
    await rm(usageHome, { recursive: true, force: true });
  });
  const base = globalThis.__agyAdapterTestCore;
  let mode = "retained";
  globalThis.__agyAdapterTestCore = () => {
    const core = base();
    core.state = "READY";
    core.prompt = async () => {
      if (mode === "failed") throw Error("the provider stream broke");
      return { outcome: "FAILED", reason: "REMOTE_ERROR", completeness: "COMPLETE",
        admissible: false, stopReason: "NONE" };
    };
    core.recoverSession = (jobId) => {
      calls.push(`recover:${jobId}`);
      return mode === "retained" ? { jobId: "job-2", sessionId: "session-1" } : null;
    };
    return core;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => ({ ...lease(calls), usageHome }),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  const selection = { modelId: "gemini-4-argon", effortId: "high",
    catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION };
  const captured = { inputTokens: 120, outputTokens: 30, source: "agent-artifact" };
  const seen = [];
  const captureUsageArtifact = async (locator) => { seen.push(locator); return captured; };
  const start = async (childId) => adapter.createSession({ childId, targetMode: "read-only",
    target: "/workspace", selection });
  // A turn the harness refuses keeps its session and still spent tokens.
  mode = "retained";
  const retainedSession = await start("usage-retained");
  const retained = await adapter.sendMessage({ childId: "usage-retained",
    sessionId: retainedSession.sessionId, jobId: retainedSession.jobId, text: "first",
    captureUsageArtifact });
  assert.equal(retained.sessionRetained, true);
  assert.deepEqual(retained.usageArtifact, { agentKind: "agy", root: usageHome });
  assert.deepEqual(retained.usageCaptured, captured);
  // A turn that cannot be recovered closes the session, and the closed path
  // still reports what the turn cost.
  mode = "terminal";
  const terminalSession = await start("usage-terminal");
  const terminal = await adapter.sendMessage({ childId: "usage-terminal",
    sessionId: terminalSession.sessionId, jobId: terminalSession.jobId, text: "second",
    captureUsageArtifact });
  assert.equal(terminal.sessionRetained, undefined);
  assert.deepEqual(terminal.usageArtifact, { agentKind: "agy", root: usageHome });
  assert.deepEqual(terminal.usageCaptured, captured);
  // A turn that fails after the provider consumed tokens carries the split on
  // the error, captured before the release removes the lease home.
  mode = "failed";
  const failedSession = await start("usage-failed");
  await assert.rejects(adapter.sendMessage({ childId: "usage-failed",
    sessionId: failedSession.sessionId, jobId: failedSession.jobId, text: "third",
    captureUsageArtifact }), (error) => {
    assert.match(error.message, /the provider stream broke/);
    assert.deepEqual(error.usageArtifact, { agentKind: "agy", root: usageHome });
    assert.deepEqual(error.usageCaptured, captured);
    return true;
  });
  // Every capture named this child's own lease home, never another home.
  assert.equal(seen.length, 3);
  for (const locator of seen) assert.deepEqual(locator, { agentKind: "agy", root: usageHome });
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
});

test("Antigravity confirms a cancel that lands during the usage capture instead of latching the session", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  const usageHome = await mkdtemp(path.join(os.tmpdir(), "agy-capture-home-"));
  t.after(async () => {
    await rm(coreDir, { recursive: true, force: true });
    await rm(usageHome, { recursive: true, force: true });
  });
  const base = globalThis.__agyAdapterTestCore;
  globalThis.__agyAdapterTestCore = () => {
    const core = base();
    core.state = "READY";
    core.prompt = async () => ({ outcome: "SUCCEEDED", reason: "END_TURN", completeness: "COMPLETE",
      admissible: true, stopReason: "NORMAL_COMPLETION" });
    core.continueSession = (jobId) => { calls.push(`continue:${jobId}`); return { jobId: "job-2", sessionId: "session-1" }; };
    return core;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => ({ ...lease(calls), usageHome }),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "capture-cancel", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } });
  let enteredCapture;
  const captureEntered = new Promise(resolve => { enteredCapture = resolve; });
  let releaseCapture;
  const captureReleased = new Promise(resolve => { releaseCapture = resolve; });
  const sending = adapter.sendMessage({ childId: "capture-cancel", sessionId: session.sessionId,
    jobId: session.jobId, text: "first",
    captureUsageArtifact: async () => { enteredCapture(); await captureReleased;
      return { tokens: { inputTokens: 120, outputTokens: 30, source: "agent-artifact" } }; } });
  await captureEntered;
  const cancelling = adapter.cancel({ childId: "capture-cancel", sessionId: session.sessionId,
    jobId: session.jobId });
  releaseCapture();
  const [result, cancellation] = await Promise.all([sending, cancelling]);
  // The turn is not continued and does not report a success the owner never
  // asked for.
  assert.equal(result.turnComplete, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.cleanupComplete, true);
  // The cancel is confirmed against the exact job that was cancelled.
  assert.equal(cancellation.cancelled, true);
  assert.equal(cancellation.reconciled, true);
  assert.equal(cancellation.jobId, session.jobId);
  assert.equal(calls.includes("continue:job-1"), false,
    "a cancelled turn must never bind the next job");
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
});

test("Antigravity proves local cleanup after losing the wire before release", async t => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  const base = globalThis.__agyAdapterTestCore;
  globalThis.__agyAdapterTestCore = () => {
    const core = base();
    core.prompt = async () => {
      core.state = "FAULTED";
      core.release = async () => ({ released: false });
      return { outcome: "FAILED", completeness: "INCOMPLETE", reason: "TRANSPORT_LOST" };
    };
    return core;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  const childId = "drained-transport-loss";
  const session = await adapter.createSession({ childId, targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } });
  const result = await adapter.sendMessage({ childId, sessionId: session.sessionId,
    jobId: session.jobId, text: "Run the task." });
  assert.equal(result.terminalSummary.reason, "TRANSPORT_LOST");
  assert.equal(result.sessionClosed, true);
  assert.equal(result.cleanupComplete, true);
  assert.equal(result.turnComplete, false);
  await adapter.shutdown();
});

test("Antigravity does not report a closed session when credential cleanup is unproven", async t => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let removalProven = false, egressProven = false;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async options => {
      const value = lease(calls);
      if (options?.childId === 'cleanup-child') value.transport.reap = async () => ({
        status: 'CONFIRMED_EMPTY', remainingMembers: 0, bridgeRootRemoved: true,
        credentialCopiesRemoved: removalProven, cleanupObligationRemoved: removalProven,
        providerEgress: { closed: egressProven, socketRemoved: egressProven,
          remainingPeers: egressProven ? 0 : null },
      });
      return value;
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const readiness = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: 'cleanup-child', targetMode: 'read-only',
    target: '/workspace', selection: { modelId: 'gemini-4-argon', effortId: 'high',
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } });
  const denied = await adapter.cancel({ childId: 'cleanup-child', sessionId: session.sessionId, jobId: session.jobId });
  assert.equal(denied.reconciled, false);
  assert.equal(denied.cancelled, false);
  removalProven = true;
  const egressPending = await adapter.cancel({ childId: 'cleanup-child', sessionId: session.sessionId, jobId: session.jobId });
  assert.equal(egressPending.reconciled, false);
  egressProven = true;
  const retried = await adapter.cancel({ childId: 'cleanup-child', sessionId: session.sessionId, jobId: session.jobId });
  assert.equal(retried.reconciled, true);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('AGY resumes a closed session once its late cleanup is proven, and never displaces an open one', async t => {
  const calls = [], coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let cleaned = false, reaps = 0;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async options => {
      const value = lease(calls), reap = value.transport.reap;
      if (options?.childId === 'critic') value.transport.reap = async () => {
        reaps++;
        return cleaned ? await reap() : { status: 'UNPROVEN', remainingMembers: 1 };
      };
      return value;
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const { catalogRevision } = await adapter.readinessCheck();
  const options = { childId: 'critic', targetMode: 'read-only', target: '/workspace',
    selection: { modelId: 'gemini-4-argon', effortId: 'high', catalogRevision, runtimeRevision: REVISION } };
  const first = await adapter.createSession(options);
  const resume = { ...options, sessionId: first.sessionId };
  const stillOpen = error => error.staleReason === 'previous-session-open';
  await assert.rejects(adapter.resumeSession(resume), stillOpen);
  assert.equal(reaps, 0, 'an open session is never stopped by a resume');
  assert.equal((await adapter.cancel({ childId: 'critic', sessionId: first.sessionId, jobId: first.jobId })).reconciled, false);
  await assert.rejects(adapter.verifySessionAdmission(resume), stillOpen);
  await assert.rejects(adapter.resumeSession(resume), stillOpen);
  cleaned = true;
  await assert.rejects(adapter.createSession(options), stillOpen);
  await adapter.verifySessionAdmission(resume);
  assert.equal((await adapter.resumeSession(resume)).resumed, true);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('AGY admission retries one failed runtime check and names each stale cause without launching', async t => {
  const calls = [], coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let cached = proof, fresh = proof, launches = 0;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async options => options?.fresh ? fresh : cached,
    createLeasedTransport: async () => { launches++; return lease(calls); },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  t.after(() => adapter.shutdown());
  await adapter.discoverModelOptions();
  const { catalogRevision } = await adapter.readinessCheck();
  launches = 0;
  const selection = { modelId: 'gemini-4-argon', effortId: 'high', catalogRevision, runtimeRevision: REVISION };
  const admit = (change = {}, target = '/workspace') => adapter.verifySessionAdmission({ childId: 'critic',
    sessionId: 'session-1', targetMode: 'read-only', target, selection: { ...selection, ...change } });
  const stale = reason => error => error.staleReason === reason &&
    /selection, target, or runtime is stale/.test(error.message);
  const failed = { ...proof, eligible: false, runtimeIdentityVerified: false };
  cached = failed;
  await admit();
  fresh = failed;
  await assert.rejects(admit(), stale('runtime-unavailable'));
  cached = fresh = { ...proof, runtimeRevision: '9'.repeat(64) };
  await assert.rejects(admit(), stale('runtime-unavailable'));
  cached = fresh = proof;
  await assert.rejects(admit({ runtimeRevision: '9'.repeat(64) }), stale('runtime-changed'));
  await assert.rejects(admit({ modelId: 'removed' }), stale('model-unavailable'));
  // The same refusal raised by the open itself is branded as pre-transport.
  await assert.rejects(adapter.resumeSession({ childId: 'critic', sessionId: 'session-1', targetMode: 'read-only',
    target: '/workspace', selection: { ...selection, modelId: 'removed' } }), error =>
    stale('model-unavailable')(error) && isBeforeTransportRefusal(error));
  await assert.rejects(admit({ catalogRevision: '9'.repeat(64) }), stale('catalog-changed'));
  await assert.rejects(admit({ effortId: 'removed' }), stale('effort-unavailable'));
  await assert.rejects(admit({}, '/elsewhere'), stale('target-changed'));
  assert.equal(launches, 0);
});

test("AGY forces fresh verification on discovery only, never on the open path", async (t) => {
  const calls = [];
  const freshFlags = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  globalThis.__agyAdapterTestCore = () => {
    const core = fakeCore(calls);
    core.state = "READY";
    core.prompt = async () => ({ outcome: "SUCCEEDED", reason: "END_TURN",
      completeness: "COMPLETE", admissible: true, stopReason: "NORMAL_COMPLETION" });
    core.continueSession = () => ({ jobId: "job-2", sessionId: "session-1" });
    return core;
  };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: "/feature", coreDir,
    verifyRuntime: async (options) => {
      freshFlags.push(options?.fresh === true);
      return proof;
    },
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.ok(freshFlags.some(Boolean), "discovery must force at least one fresh verification");
  freshFlags.length = 0;
  const readiness = await adapter.readinessCheck();
  assert.equal(readiness.eligible, true);
  const session = await adapter.createSession({ childId: "agy-fresh-pin", targetMode: "read-only",
    target: "/workspace", selection: { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: readiness.catalogRevision, runtimeRevision: REVISION } });
  const result = await adapter.sendMessage({ childId: "agy-fresh-pin", sessionId: session.sessionId,
    jobId: session.jobId, text: "prove the path verified" });
  assert.equal(result.turnComplete, true);
  assert.ok(freshFlags.length >= 3, "every open step must still verify");
  assert.equal(freshFlags.some(Boolean), false,
    "admission, session creation, and pre-prompt checks must reuse the proof window, never force fresh");
  const done = await adapter.shutdown();
  assert.equal(done.confirmedEmpty, true);
});

test("AGY long-running turns do not have an absolute or silence deadline", async () => {
  // Measured from the agent's own transcript over one 3,950 s architect turn:
  // 396 inter-step gaps under 60 s, then silent planning phases of 968 s, 853 s
  // and 637 s. The former 300 s budget expired inside that silent distribution,
  // so the host cancelled a healthy turn and recorded REQUEST_TIMEOUT after the
  // agent had already returned its result.
  assert.equal(AGY_PROMPT_IDLE_TIMEOUT_MS, null);
  assert.equal(AGY_PROMPT_REQUEST_TIMEOUT_MS, null);
  // The adapter must actually pass these budgets to the core. Assert the option
  // object it hands over, not source text that a comment could satisfy.
  const options = agyCoreOptions();
  assert.equal(options.promptIdleTimeoutMs, AGY_PROMPT_IDLE_TIMEOUT_MS);
  assert.equal(options.promptToolIdleTimeoutMs, AGY_PROMPT_IDLE_TIMEOUT_MS);
  assert.equal(options.promptRequestTimeoutMs, AGY_PROMPT_REQUEST_TIMEOUT_MS);

});

test('Antigravity trusted host uses each selected workspace and rechecks its authority', async t => {
  const calls = [], coreDir = await stagedCore(calls), launches = [];
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const project = await mkdtemp(path.join(os.tmpdir(), 'agy-host-workspace-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const isolated = path.join(project, 'isolated'); await mkdir(isolated);
  let current;
  let authFails = false;
  globalThis.__agyAdapterTestCore = () => { current = fakeCore(calls, { authFails }); return current; };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => proof, createLeasedTransport: async () => lease(calls),
    createTrustedHostTransport: async request => {
      launches.push(request); request.assertTargetCurrent();
      return { confined: false, hostAccess: { readHost: true, writeHost: true, runHostCommands: true },
        transport: { onLocalWrite() {}, close() {}, async reap() { calls.push('host-reap');
          return { status: 'CONFIRMED_EMPTY', trustedHost: { confirmed: true, completeHostScope: false } }; } } };
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  try {
    await adapter.discoverModelOptions(); const ready = await adapter.readinessCheck();
    const selection = { modelId: 'gemini-4-argon', effortId: 'high',
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION };
    let valid = true;
    const worktree = { lifecycleState: 'active', path: isolated };
    const authority = { schema: 1, isCurrent: () => valid };
    const resolveCurrentSelection = () => null;
    const host = { selection: {}, resolveCurrentSelection };
    const session = await adapter.createSession({ childId: 'host-child', parentTaskId: 'task',
      targetMode: 'isolated-worktree', target: worktree.path, worktree, projectRoot: project,
      selection, trustedHost: host, writerScopeAuthority: authority });
    assert.equal(session.accessMode, 'trusted-full-host');
    assert.deepEqual(launches[0].workspaceClaim, { targetMode: 'isolated-worktree', root: worktree.path });
    assert.equal(launches[0].trustedHost.resolveCurrentSelection, resolveCurrentSelection);
    assert.ok(calls.includes(`session/new:${isolated}`));
    const permission = { sessionId: 'session-1', toolCall: { toolCallId: 'x' },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] };
    assert.equal(current.options.permissionDecision(permission, { sessionId: 'session-1', stopIntent: 'NONE' }), 'allow');
    assert.equal(current.options.permissionDecision(permission, { sessionId: 'other', stopIntent: 'NONE' }), null);
    valid = false;
    await assert.rejects(adapter.sendMessage({ childId: 'host-child', sessionId: session.sessionId,
      jobId: session.jobId, text: 'never sent' }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
    assert.throws(() => launches[0].assertTargetCurrent(), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
    await assert.rejects(adapter.createSession({ childId: 'host-stale', parentTaskId: 'task',
      targetMode: 'isolated-worktree', target: worktree.path, worktree, projectRoot: project,
      selection, trustedHost: host, writerScopeAuthority: authority }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
    assert.equal(launches.length, 1);
    valid = true;
    authFails = "No browser is available here";
    await assert.rejects(adapter.createSession({ childId: 'host-sign-in', parentTaskId: 'task',
      targetMode: 'isolated-worktree', target: worktree.path, worktree, projectRoot: project,
      selection, trustedHost: host, writerScopeAuthority: authority }),
    { code: "AGY_OWNER_SIGN_IN_REQUIRED", message: /Trusted full host profile needs sign-in.*--trusted-host/ });
    await rename(isolated, isolated + '-old'); await mkdir(isolated);
    assert.throws(() => launches[0].assertTargetCurrent(), /workspace target changed/);
  } finally { await adapter.shutdown(); delete globalThis.__agyAdapterTestCore; }
});

test('Antigravity can resume a prior sessionId without a new session/new', async (t) => {
  const calls = [];
  const cleanupBindings = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => '/workspace',
    createLeasedTransport: async () => {
      const launched = lease(calls);
      launched.transport.bindCleanupSession = async binding => cleanupBindings.push(binding);
      return launched;
    },
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }) });
  try {
    t.after(async () => { await adapter.shutdown(); });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const selection = { modelId: 'gemini-3.8-flash', effortId: 'high',
      runtimeRevision: ready.runtimeRevision, catalogRevision: ready.catalogRevision };
    const first = await adapter.createSession({ childId: 'agy-resume-source', parentTaskId: 'task',
      targetMode: 'read-only', target: '/workspace', selection });
    const callsBefore = calls.length;
    const resumed = await adapter.resumeSession({ childId: 'agy-resume-target', sessionId: first.sessionId,
      parentTaskId: 'task', targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    assert.deepEqual(cleanupBindings, [
      { sessionId: first.sessionId, connectionId: first.connectionId },
      { sessionId: resumed.sessionId, connectionId: resumed.connectionId },
    ]);
    const wire = calls.slice(callsBefore);
    assert.equal(wire.some(call => call.includes('session/resume')), true);
    assert.equal(wire.some(call => call.includes('session/new')), false);
    await assert.rejects(adapter.resumeSession({ childId: 'agy-resume-bad', sessionId: '',
      parentTaskId: 'task', targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
  } finally { delete globalThis.__agyAdapterTestCore; }
});

test('Antigravity readinessCheck forwards fresh: true and reports upgraded runtime as model-discovery-required without admitting stale selection', async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const newRevision = '2'.repeat(64);
  let liveRevision = REVISION;
  const seenFresh = [];
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
    verifyRuntime: async (options) => {
      seenFresh.push(options?.fresh === true);
      return { ...proof, runtimeRevision: options?.fresh === true ? liveRevision : REVISION };
    },
    resolveReadOnlyTarget: async () => '/workspace',
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }) });
  try {
    t.after(async () => { await adapter.shutdown(); });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const oldReady = await adapter.readinessCheck();
    liveRevision = newRevision;
    seenFresh.length = 0;
    assert.equal((await adapter.readinessCheck()).eligible, true);
    const upgraded = await adapter.readinessCheck({ fresh: true });
    assert.deepEqual(seenFresh, [false, true]);
    assert.equal(upgraded.eligible, false);
    assert.equal(upgraded.status, 'model-discovery-required');
    assert.equal(upgraded.runtimeRevision, newRevision);
    await assert.rejects(adapter.createSession({ childId: 'agy-stale-open', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: 'gemini-3.8-flash', effortId: 'high', runtimeRevision: REVISION,
        catalogRevision: oldReady.catalogRevision } }), /stale/);
  } finally { delete globalThis.__agyAdapterTestCore; }
});

test("AGY enables recoverPreWriteRefusals and retains an untouched bound session on PROMPT_PRE_WRITE_REFUSED", async (t) => {
  assert.equal(agyCoreOptions().recoverPreWriteRefusals, true);
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const base = globalThis.__agyAdapterTestCore;
  let promptCalls = 0;
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision: REVISION, serverVersion: "1.5.12", cliVersion: "1.5.12", supportsAcpServer: true };
  globalThis.__agyAdapterTestCore = () => {
    const core = base();
    const origObserve = core.observe.bind(core);
    core.state = "READY";
    core.observe = () => ({ ...origObserve(), phase: "BOUND" });
    core.continueSession = () => ({ jobId: "job-2", sessionId: "session-1" });
    core.prompt = async () => {
      promptCalls += 1;
      if (promptCalls === 1) {
        const err = new Error("transport refused before write");
        err.code = "PROMPT_PRE_WRITE_REFUSED";
        err.transportCause = "trusted-host-route-paused";
        throw err;
      }
      return { outcome: "SUCCEEDED", reason: "END_TURN", completeness: "COMPLETE",
        admissible: true, stopReason: "NORMAL_COMPLETION" };
    };
    return core;
  };
  try {
    const adapter = await createAgyReadOnlyAdapter({
      featureDir: "/feature", coreDir,
      verifyRuntime: async () => proof,
      createLeasedTransport: async () => lease(calls),
      shutdownRuntime: async () => ({ confirmedEmpty: true }),
      resolveReadOnlyTarget: async () => "/workspace",
      runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
    });
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const ready = await adapter.readinessCheck();
    const child = await adapter.createSession({
      childId: "agy-prewrite-child", targetMode: "read-only", target: "/workspace",
      selection: { modelId: "gemini-3.8-flash", effortId: "high",
        runtimeRevision: REVISION, catalogRevision: ready.catalogRevision },
    });
    const reapsBefore = calls.filter((entry) => entry === "reap").length;
    const refused = await adapter.sendMessage({
      childId: "agy-prewrite-child", sessionId: child.sessionId, jobId: child.jobId, text: "first",
    });
    assert.equal(refused.turnComplete, false);
    assert.equal(refused.sessionClosed, false);
    assert.equal(refused.sessionRetained, true);
    assert.equal(refused.nextJobId, child.jobId);
    assert.equal(refused.terminalSummary.reason, "PROMPT_PRE_WRITE_REFUSED");
    assert.equal(refused.terminalSummary.failure.transportCause, "trusted-host-route-paused");
    assert.equal(calls.filter((entry) => entry === "reap").length, reapsBefore);
    assert.equal(calls.includes("release"), false);

    const followUp = await adapter.sendMessage({
      childId: "agy-prewrite-child", sessionId: child.sessionId, jobId: refused.nextJobId, text: "second",
    });
    assert.equal(followUp.turnComplete, true);
    assert.equal(followUp.nextJobId, "job-2");
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  } finally {
    delete globalThis.__agyAdapterTestCore;
  }
});

test("AGY adapter advertises resumeRelocatedWorkspace only with verifyRelocatedCwd and enforces affirmative proof", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  t.after(async () => { await rm(coreDir, { recursive: true, force: true }); });
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-relocate-proof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldDir = path.join(root, "old-wt");
  const newDir = path.join(root, "new-wt");
  await mkdir(oldDir);
  await mkdir(newDir);
  const { lstatSync, realpathSync } = await import("node:fs");
  const newCanon = realpathSync(newDir);
  const newStat = lstatSync(newCanon);
  const newIdentity = `${newStat.dev}:${newStat.ino}`;

  const runtimeProof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision: REVISION, serverVersion: "1.5.16", cliVersion: "1.5.16", supportsAcpServer: true };
  let launches = 0;
  let reaps = 0;
  const trustedTransport = async () => {
    launches++;
    return {
      confined: false,
      hostAccess: { readHost: true, writeHost: true, runHostCommands: true },
      transport: {
        onLocalWrite() {},
        close() {},
        async reap() {
          reaps++;
          return { status: "CONFIRMED_EMPTY", trustedHost: { confirmed: true, completeHostScope: false } };
        },
      },
    };
  };

  // 1. Default AGY adapter fails closed before transport launch when relocatedWorkspace is passed.
  const defaultAdapter = await createAgyReadOnlyAdapter({
    featureDir: "/feature",
    coreDir,
    verifyRuntime: async () => runtimeProof,
    createLeasedTransport: async () => lease(calls),
    createTrustedHostTransport: trustedTransport,
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
  });
  try {
    assert.equal(defaultAdapter.resumeRelocatedWorkspace, false);
    await defaultAdapter.discoverModelOptions();
    const ready = await defaultAdapter.readinessCheck();
    const selection = { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION };
    await assert.rejects(
      defaultAdapter.resumeSession({
        childId: "agy-no-probe",
        sessionId: "sess-1",
        parentTaskId: "task",
        targetMode: "isolated-worktree",
        target: newCanon,
        worktree: { lifecycleState: "active", path: newCanon },
        relocatedWorkspace: { previousPath: oldDir, expectedPath: newCanon, expectedRootIdentity: newIdentity },
        selection,
        trustedHost: { selection: {}, resolveCurrentSelection: () => null },
        writerScopeAuthority: { schema: 1, isCurrent: () => true },
      }),
      { code: "ACP_RELOCATED_CWD_UNPROVEN", beforeContact: true }
    );
    assert.equal(launches, 0, "must fail closed before launching transport");
  } finally {
    await defaultAdapter.shutdown();
  }

  // 2. Adapter with verifyRelocatedCwd fails closed when probe sees oldDir (AGY ignored cwd) and passes only when newCanon is proven.
  let probePath = oldDir;
  let probeIdentity = null;
  let probeProven = true;
  const probedAdapter = await createAgyReadOnlyAdapter({
    featureDir: "/feature",
    coreDir,
    verifyRuntime: async () => runtimeProof,
    createLeasedTransport: async () => lease(calls),
    createTrustedHostTransport: trustedTransport,
    verifyRelocatedCwd: async () => ({
      proven: probeProven,
      observedPath: probePath,
      observedRootIdentity: probeIdentity,
      source: "fixture-cwd-probe",
    }),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
  });
  try {
    assert.equal(probedAdapter.resumeRelocatedWorkspace, true);
    await probedAdapter.discoverModelOptions();
    const ready = await probedAdapter.readinessCheck();
    const selection = { modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION };

    await assert.rejects(
      probedAdapter.resumeSession({
        childId: "agy-ignored-cwd",
        sessionId: "sess-1",
        parentTaskId: "task",
        targetMode: "isolated-worktree",
        target: newCanon,
        worktree: { lifecycleState: "active", path: newCanon },
        relocatedWorkspace: { previousPath: oldDir, expectedPath: newCanon, expectedRootIdentity: newIdentity },
        selection,
        trustedHost: { selection: {}, resolveCurrentSelection: () => null },
        writerScopeAuthority: { schema: 1, isCurrent: () => true },
      }),
      { code: "ACP_RELOCATED_CWD_UNPROVEN" }
    );
    assert.equal(reaps, 1, "unproven relocated cwd must reap transport");

    probePath = newCanon;
    probeIdentity = newIdentity;
    probeProven = true;
    const ok = await probedAdapter.resumeSession({
      childId: "agy-proven-cwd",
      sessionId: "sess-1",
      parentTaskId: "task",
      targetMode: "isolated-worktree",
      target: newCanon,
      worktree: { lifecycleState: "active", path: newCanon },
      relocatedWorkspace: { previousPath: oldDir, expectedPath: newCanon, expectedRootIdentity: newIdentity },
      selection,
      trustedHost: { selection: {}, resolveCurrentSelection: () => null },
      writerScopeAuthority: { schema: 1, isCurrent: () => true },
    });
    assert.equal(ok.resumed, true);
    assert.equal(ok.relocatedCwdProof?.proven, true);
    assert.equal(ok.relocatedCwdProof?.observedPath, newCanon);
    assert.equal(ok.relocatedCwdProof?.observedRootIdentity, newIdentity);
    assert.equal(ok.relocatedCwdProof?.previousPath, oldDir);
    assert.equal(ok.relocatedCwdProof?.source, "fixture-cwd-probe");
  } finally {
    await probedAdapter.shutdown();
    delete globalThis.__agyAdapterTestCore;
  }
});

test("canAgySessionSidecarRelocate validates regular .db and .meta sidecar files and rejects missing or symlinked paths", async (t) => {
  const ownerHome = await realpath(await mkdtemp(path.join(os.tmpdir(), "agy-sidecar-check-")));
  t.after(async () => { await rm(ownerHome, { recursive: true, force: true }); });
  const convDir = path.join(agyCredentialHome(ownerHome), "gemini", "antigravity-acp", "conversations");
  await mkdir(convDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(convDir, "session-sidecar-1.db");
  const metaPath = path.join(convDir, "session-sidecar-1.meta");
  await writeFile(dbPath, "sqlite", { mode: 0o644 });
  await writeFile(metaPath, JSON.stringify({ cwd: "/tmp/old-worktree" }), { mode: 0o644 });

  assert.equal(await canAgySessionSidecarRelocate({
    ownerHome,
    child: { accessMode: "trusted-full-host", binding: { sessionId: "session-sidecar-1" } },
  }), true);
  assert.equal(await canAgySessionSidecarRelocate({
    ownerHome,
    child: { accessMode: "confined", binding: { sessionId: "session-sidecar-1" } },
  }), false);
  assert.equal(await canAgySessionSidecarRelocate({
    ownerHome,
    child: { accessMode: "trusted-full-host", binding: {} },
  }), false);

  await rm(dbPath);
  assert.equal(await canAgySessionSidecarRelocate({
    ownerHome,
    child: { accessMode: "trusted-full-host", binding: { sessionId: "session-sidecar-1" } },
  }), false);

  await writeFile(dbPath, "sqlite", { mode: 0o644 });
  const symTarget = path.join(ownerHome, "outside.meta");
  await writeFile(symTarget, JSON.stringify({ cwd: "/tmp/old-worktree" }), { mode: 0o644 });
  await rm(metaPath);
  await symlink(symTarget, metaPath);
  assert.equal(await canAgySessionSidecarRelocate({
    ownerHome,
    child: { accessMode: "trusted-full-host", binding: { sessionId: "session-sidecar-1" } },
  }), false);
});

test("AGY sidecar relocated cwd verifier proves relocated session/resume only with connection-bound wire cwd, live process cwd, and matching .meta", async (t) => {
  const calls = [];
  const coreDir = await stagedCore(calls);
  const ownerHome = await realpath(await mkdtemp(path.join(os.tmpdir(), "agy-sidecar-verify-")));
  const project = await realpath(await mkdtemp(path.join(os.tmpdir(), "agy-sidecar-proj-")));
  const oldDir = path.join(project, "wt-old");
  const newDir = path.join(project, "wt-new");
  await mkdir(oldDir, { recursive: true, mode: 0o700 });
  await mkdir(newDir, { recursive: true, mode: 0o700 });
  const convDir = path.join(agyCredentialHome(ownerHome), "gemini", "antigravity-acp", "conversations");
  await mkdir(convDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(convDir, "session-1.db");
  const metaPath = path.join(convDir, "session-1.meta");
  await writeFile(dbPath, "sqlite", { mode: 0o644 });
  await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
  const wrongProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { cwd: oldDir, stdio: "ignore" });
  t.after(async () => {
    try { wrongProc.kill("SIGKILL"); } catch {}
    delete globalThis.__agyAdapterTestCore;
    await rm(coreDir, { recursive: true, force: true });
    await rm(ownerHome, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  const defaultAdapter = await createAgyReadOnlyAdapter({
    featureDir: "/feature", coreDir,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
  });
  assert.equal(defaultAdapter.resumeRelocatedWorkspace, false);
  await defaultAdapter.shutdown();

  let sidecarMode = "update";
  let wireMode = "echo-new";
  let processPid;
  const base = globalThis.__agyAdapterTestCore;
  globalThis.__agyAdapterTestCore = () => {
    const core = base();
    const origResume = core.resumeSession.bind(core);
    const origSetConfig = core.setConfigOption.bind(core);
    core.resumeSession = async function (args) {
      const res = await origResume(args);
      this.options?.transport?.onMessage?.(() => {});
      this.options?.transport?.send?.({ jsonrpc: "2.0", id: "req-resume-wire-1", method: "session/resume", params: args });
      if (sidecarMode === "update" || sidecarMode === "revert-after-config") {
        await writeFile(metaPath, JSON.stringify({ cwd: newDir, mode: sidecarMode }), { mode: 0o644 });
      }
      return res;
    };
    core.setConfigOption = async function (jobId, configId, value) {
      const res = await origSetConfig(jobId, configId, value);
      if (sidecarMode === "revert-after-config" && configId === "model") {
        await writeFile(metaPath, JSON.stringify({ cwd: oldDir, mode: "reverted" }), { mode: 0o644 });
      }
      return res;
    };
    return core;
  };

  const verifier = createAgySessionSidecarRelocatedCwdVerifier({ ownerHome });
  const adapter = await createAgyReadOnlyAdapter({
    featureDir: "/feature", coreDir, ownerHome,
    verifyRuntime: async () => proof,
    createLeasedTransport: async () => lease(calls),
    createTrustedHostTransport: async (request) => {
      request.assertTargetCurrent?.();
      let messageHandler = null;
      return {
        confined: false,
        hostAccess: { readHost: true, writeHost: true, runHostCommands: true },
        transport: {
          closed: false,
          get identity() { return processPid === undefined ? undefined : { pid: processPid }; },
          hasExactLiveIdentity: () => true,
          send(frame) {
            if (frame?.method === "session/resume" && frame.id != null) {
              const result = wireMode === "echo-new"
                ? { sessionId: "session-1", cwd: newDir }
                : wireMode === "echo-old"
                  ? { sessionId: "session-1", cwd: oldDir }
                  : { sessionId: "session-1" };
              messageHandler?.({ jsonrpc: "2.0", id: frame.id, result });
            }
          },
          onMessage(handler) { messageHandler = handler; },
          onLocalWrite() {},
          close() {},
          async reap() {
            calls.push("host-reap");
            return { status: "CONFIRMED_EMPTY", trustedHost: { confirmed: true, completeHostScope: false } };
          },
        },
      };
    },
    verifyRelocatedCwd: verifier,
    canResumeRelocatedChild: (child) => canAgySessionSidecarRelocate({ ownerHome, child }),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => "/workspace",
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION },
  });
  try {
    assert.equal(adapter.resumeRelocatedWorkspace, true);
    assert.equal(await adapter.canResumeRelocatedChild({
      accessMode: "trusted-full-host", binding: { sessionId: "session-1" },
    }), true);
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const selection = {
      modelId: "gemini-4-argon", effortId: "high",
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION,
    };
    const commonArgs = {
      sessionId: "session-1", parentTaskId: "task",
      targetMode: "isolated-worktree", target: newDir,
      worktree: { lifecycleState: "active", path: newDir },
      relocatedWorkspace: { previousPath: oldDir, expectedPath: newDir },
      projectRoot: project, selection,
      trustedHost: { selection: {}, resolveCurrentSelection: () => null },
      writerScopeAuthority: { schema: 1, isCurrent: () => true },
    };

    // Local sidecar update WITHOUT connection-bound wire cwd must fail closed.
    sidecarMode = "update";
    wireMode = "omit";
    await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
    await assert.rejects(
      adapter.resumeSession({ ...commonArgs, childId: "agy-reloc-no-wire" }),
      /connection-bound cwd|relocated/i
    );

    sidecarMode = "update";
    wireMode = "echo-old";
    await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
    await assert.rejects(
      adapter.resumeSession({ ...commonArgs, childId: "agy-reloc-wire-old" }),
      /connection-bound cwd|relocated/i
    );

    sidecarMode = "update";
    wireMode = "echo-new";
    processPid = wrongProc.pid;
    await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
    await assert.rejects(
      adapter.resumeSession({ ...commonArgs, childId: "agy-reloc-wrong-proc-cwd" }),
      /process cwd|relocated/i
    );
    processPid = undefined;

    sidecarMode = "stale";
    wireMode = "echo-new";
    await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
    await assert.rejects(
      adapter.resumeSession({ ...commonArgs, childId: "agy-reloc-stale" }),
      /relocated/i
    );

    sidecarMode = "revert-after-config";
    wireMode = "echo-new";
    await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
    await assert.rejects(
      adapter.resumeSession({ ...commonArgs, childId: "agy-reloc-revert" }),
      /relocated/i
    );

    sidecarMode = "update";
    wireMode = "echo-new";
    await writeFile(metaPath, JSON.stringify({ cwd: oldDir }), { mode: 0o644 });
    const resumed = await adapter.resumeSession({ ...commonArgs, childId: "agy-reloc-ok" });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, "session-1");
    assert.equal(resumed.relocatedCwdProof?.proven, true);
    assert.equal(resumed.relocatedCwdProof?.observedPath, newDir);
    assert.equal(resumed.relocatedCwdProof?.source, "agy-connection-and-sidecar");
  } finally {
    await adapter.shutdown();
  }
});

test('a confined Antigravity session continues past an update only on its own sign-in evidence', async t => {
  const calls = [], asked = [], answered = [];
  const coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  const digest = value => createHash('sha256').update(value).digest('hex');
  const evidence = (account, cli) => ({ fixed: digest('fixed'), account: digest(account),
    components: [{ name: 'cli', path: '/fixture/agy', slot: '/fixture/agy', owner: 1000, sha256: digest(cli) }] });
  let installed = { runtimeRevision: REVISION, updateIdentity: evidence('host', 'one'), sandboxUpdateIdentity: evidence('sandbox', 'one') };
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => ({ ...proof, ...installed }), createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  assert.deepEqual(ready.sandboxUpdateIdentity, installed.sandboxUpdateIdentity);
  const start = childId => adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace',
    onPromptResponse: value => answered.push(value), selection: { modelId: 'gemini-4-argon', effortId: 'high',
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } });
  const sessions = { confined: await start('confined'), refused: await start('refused') };
  const live = adapter.liveHostRuntime('confined');
  assert.equal(live.hostAccess, false);
  assert.equal(live.routeId, null);
  assert.deepEqual(live.updateIdentity, installed.sandboxUpdateIdentity);
  installed = { runtimeRevision: digest('two'), updateIdentity: evidence('host', 'two'), sandboxUpdateIdentity: evidence('sandbox', 'two') };
  assert.deepEqual(await adapter.installedHostRuntime('confined'),
    { runtimeRevision: installed.runtimeRevision, updateIdentity: installed.sandboxUpdateIdentity });
  const send = (childId, allow) => adapter.sendMessage({ childId, sessionId: sessions[childId].sessionId,
    jobId: sessions[childId].jobId, text: 'continue', verifyRuntimeUpdate: async (revision, identity) => { asked.push([revision, identity]); return allow; } });
  await send('confined', true);
  assert.equal(answered.length, 1, 'the proven update was prompted');
  await assert.rejects(() => send('refused', false), /runtime changed before prompt/u);
  assert.equal(answered.length, 1);
  assert.deepEqual(asked, Array(2).fill([installed.runtimeRevision, installed.sandboxUpdateIdentity]));
  await adapter.shutdown();
});

test('a live Antigravity session survives pending and failed model discovery after an update', async t => {
  const calls = [], cores = [], prompts = [];
  const coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  globalThis.__agyAdapterTestCore = () => {
    const core = fakeCore(calls);
    let turns = 0;
    core.state = 'READY';
    core.prompt = async (_jobId, text) => { prompts.push(text); return { outcome: 'SUCCEEDED', reason: 'END_TURN',
      completeness: 'COMPLETE', admissible: true, stopReason: 'NORMAL_COMPLETION' }; };
    core.continueSession = () => ({ jobId: `job-next-${++turns}`, sessionId: 'session-1' });
    cores.push(core);
    return core;
  };
  const digest = value => createHash('sha256').update(value).digest('hex');
  const evidence = cli => ({ fixed: digest('fixed'), account: digest('sandbox'),
    components: [{ name: 'cli', path: '/fixture/agy', slot: '/fixture/agy', owner: 1000, sha256: digest(cli) }] });
  let installed = { runtimeRevision: REVISION, sandboxUpdateIdentity: evidence('one') };
  const runtime = { featureDir: '/feature', coreDir, verifyRuntime: async () => ({ ...proof, ...installed }),
    createLeasedTransport: async () => lease(calls) };
  const probe = () => probeAgySessionOptions(runtime);
  let discover = probe;
  const adapter = await createAgyReadOnlyAdapter({ ...runtime, discoverCatalog: () => discover(),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  try {
    await adapter.discoverModelOptions();
    const ready = await adapter.readinessCheck();
    const session = await adapter.createSession({ childId: 'live', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: 'gemini-4-argon', effortId: 'high',
        catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } });
    const liveCore = cores.at(-1);
    let jobId = session.jobId;
    const send = async text => {
      const result = await adapter.sendMessage({ childId: 'live', sessionId: session.sessionId, jobId, text,
        verifyRuntimeUpdate: async revision => revision === installed.runtimeRevision });
      assert.equal(result.turnComplete, true);
      assert.equal(result.sessionClosed, false);
      jobId = result.nextJobId;
    };

    installed = { runtimeRevision: digest('two'), sandboxUpdateIdentity: evidence('two') };
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    discover = () => { entered.resolve(); return gate.promise; };
    const refreshing = adapter.discoverModelOptions();
    await entered.promise;
    assert.equal((await adapter.readinessCheck()).eligible, false, 'the old catalog is gone');
    await send('while discovery is pending');

    const failed = assert.rejects(refreshing, /fixture discovery failed/u);
    gate.reject(new Error('fixture discovery failed'));
    await failed;
    await send('after discovery failed');

    discover = probe;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    await send('after discovery succeeded');
    assert.deepEqual(prompts, ['while discovery is pending', 'after discovery failed', 'after discovery succeeded'],
      'each message was prompted once');
    assert.equal(adapter.liveHostRuntime('live').sessionId, session.sessionId);
    assert.equal(adapter.liveHostRuntime('live').runtimeRevision, REVISION);

    // The mode is still compared exactly when there is no catalog.
    installed = { runtimeRevision: digest('three'), sandboxUpdateIdentity: evidence('three') };
    assert.equal((await adapter.readinessCheck()).eligible, false);
    await liveCore.setConfigOption(jobId, 'mode', 'yolo');
    await assert.rejects(send('in another mode'), /mode, model or thinking level changed before prompt/u);
    assert.equal(prompts.length, 3);
  } finally {
    await adapter.shutdown();
  }
});

test('a confined Antigravity session is not prompted after its installed runtime changes', async t => {
  const calls = [], answered = [];
  const coreDir = await stagedCore(calls);
  t.after(() => rm(coreDir, { recursive: true, force: true }));
  let runtimeRevision = REVISION;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: '/feature', coreDir,
    verifyRuntime: async () => ({ ...proof, runtimeRevision }), createLeasedTransport: async () => lease(calls),
    shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: REVISION } });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: 'drift', targetMode: 'read-only', target: '/workspace',
    onPromptResponse: value => answered.push(value), selection: { modelId: 'gemini-4-argon', effortId: 'high',
      catalogRevision: ready.catalogRevision, runtimeRevision: REVISION } });
  assert.equal(adapter.liveHostRuntime('drift'), null, 'a confined session without update evidence continues only on equality');
  await assertRuntimeChangeStopsSession(adapter, { childId: 'drift', ...session }, {
    change: changed => { runtimeRevision = changed; }, prompts: () => answered.length });
  await adapter.shutdown();
});
