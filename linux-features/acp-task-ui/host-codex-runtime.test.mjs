import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CODEX_READ_ONLY_VERIFIED_INPUTS_SCHEMA, attachCodexCleanupLease, codexReadOnlyVerifiedInputsIdentity,
  codexSandboxArgs, codexExternalSandboxSource, codexCurrentCheckoutSource,
  createCodexRuntime, codexSessionHomePath, codexSessionHomesRoot, prepareCodexSessionHome, prepareCodexSessionHomeAt, removeCodexRunRoot } from "./host-codex-runtime.mjs";
import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { inspectSystemCodex, systemCodexIdentityDigest } from './host-codex-system.mjs';
import { createObservedCodexTrustedHostRuntimeDescriptor } from './host-codex-runtime.mjs';

const FEATURE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(FEATURE_DIR, "../../scripts/acp");
const REAL_CODEX_HOME = homedir();
const SYSTEM_CODEX = await inspectSystemCodex().catch(() => null);
const REAL_CODEX_PREREQUISITES = SYSTEM_CODEX !== null && existsSync(path.join(REAL_CODEX_HOME, '.codex/auth.json'));
const WRITER_SCOPE_TEST_PREREQUISITES = REAL_CODEX_PREREQUISITES && existsSync("/usr/bin/cc");

const runtimeIdentityInputs = () => ({
  adapterVersion: "2.5.0",
  adapterSha256: "a".repeat(64),
  cliVersion: "0.166.0",
  cliSha256: "b".repeat(64),
  nodeVersion: "24.22.1",
  nodeSha256: "c".repeat(64),
  bwrapSha256: "d".repeat(64),
  socatSha256: "e".repeat(64),
  packageSha256: "f".repeat(64),
  commandSha256: "1".repeat(64),
  sourceDigest: "2".repeat(64),
  networkProfile: "isolated-codex-connect-v1",
  authProfile: "system-cli",
  credentialFile: "private",
  workspaceProfile: "empty-read-only-host-hidden-write-denied",
});

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test("Codex read-only verified inputs bind every checked component and profile", () => {
  const inputs = runtimeIdentityInputs();
  const identity = codexReadOnlyVerifiedInputsIdentity(inputs);
  assert.equal(identity.schema, CODEX_READ_ONLY_VERIFIED_INPUTS_SCHEMA);
  assert.match(identity.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(identity.components, { agentKind: "codex-acp", scope: "read-only", ...inputs });

  const changes = [
    ["adapterVersion", "2.3.1"],
    ["adapterSha256", "3".repeat(64)],
    ["cliVersion", "0.164.1"],
    ["cliSha256", "4".repeat(64)],
    ["nodeVersion", "24.22.2"],
    ["nodeSha256", "5".repeat(64)],
    ["bwrapSha256", "6".repeat(64)],
    ["socatSha256", "7".repeat(64)],
    ["packageSha256", "8".repeat(64)],
    ["commandSha256", "9".repeat(64)],
    ["sourceDigest", "0".repeat(64)],
    ["networkProfile", "isolated-codex-connect-v2"],
    ["authProfile", "chatgpt-api-key"],
    ["credentialFile", "shared"],
    ["workspaceProfile", "writable"],
  ];
  for (const [field, value] of changes) {
    const changed = codexReadOnlyVerifiedInputsIdentity({ ...inputs, [field]: value });
    assert.notEqual(changed.digest, identity.digest, `${field} must change the identity`);
    assert.equal(changed.components[field], value);
  }

  const swapped = codexReadOnlyVerifiedInputsIdentity({ ...inputs,
    adapterSha256: inputs.cliSha256, cliSha256: inputs.adapterSha256 });
  assert.notEqual(swapped.digest, identity.digest, "component order is not interchangeable");
  const splitA = codexReadOnlyVerifiedInputsIdentity({ ...inputs, adapterVersion: "ab", cliVersion: "c" });
  const splitB = codexReadOnlyVerifiedInputsIdentity({ ...inputs, adapterVersion: "a", cliVersion: "bc" });
  assert.notEqual(splitA.digest, splitB.digest, "field boundaries are encoded unambiguously");
});

test("Codex read-only verified inputs refuse missing or malformed components", () => {
  const inputs = runtimeIdentityInputs();
  assert.throws(() => codexReadOnlyVerifiedInputsIdentity({ ...inputs, adapterSha256: "A".repeat(64) }),
    /adapterSha256/);
  assert.throws(() => codexReadOnlyVerifiedInputsIdentity({ ...inputs, nodeVersion: 24 }), /nodeVersion/);
  assert.throws(() => codexReadOnlyVerifiedInputsIdentity({ ...inputs, extra: "field" }), /exact components/);
  const missing = { ...inputs };
  delete missing.sourceDigest;
  assert.throws(() => codexReadOnlyVerifiedInputsIdentity(missing), /exact components/);
});

test("a failed Codex verifier refuses to mint verified input identity", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-runtime-identity-missing-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const runtime = createCodexRuntime({ featureDir: FEATURE_DIR, coreDir: CORE_DIR, home });
  const proof = await runtime.verifyRuntime({ fresh: true });
  assert.equal(proof.prerequisitesVerified, false);
  assert.equal(proof.verifiedReadOnlyInputsIdentity, undefined);
  assert.throws(() => codexReadOnlyVerifiedInputsIdentity(proof), /exact components/);
  await assert.rejects(runtime.verifiedReadOnlyInputsIdentity({ runtimeDigest: "a".repeat(64) }), (error) => {
    // A machine without Codex, such as a CI runner, refuses before any identity check.
    assert.match(error.message, /ENOENT|Codex ACP prerequisite|Codex runtime identity|^System executable not found: codex(?:-acp)?$/);
    return true;
  });
});

test("the real Codex verifier publishes verified inputs only after all checks", {
  skip: !REAL_CODEX_PREREQUISITES,
}, async () => {
  const runtime = createCodexRuntime({ featureDir: FEATURE_DIR, coreDir: CORE_DIR,
    home: REAL_CODEX_HOME, appRoot: "/opt/codex-desktop" });
  const proof = await runtime.verifyRuntime({ fresh: true });
  assert.equal(proof.prerequisitesVerified, true, proof.reason);
  const trusted = await runtime.trustedHostRuntimeDescriptor();
  assert.equal(trusted.ok, true, trusted.reason);
  assert.equal(trusted.descriptor.command, SYSTEM_CODEX.node);
  assert.equal(trusted.descriptor.env.CODEX_PATH, SYSTEM_CODEX.cli);
  assert.equal(proof.verifiedReadOnlyInputsIdentity.schema, CODEX_READ_ONLY_VERIFIED_INPUTS_SCHEMA);
  assert.match(proof.verifiedReadOnlyInputsIdentity.digest, /^[a-f0-9]{64}$/);
  assert.equal(proof.runtimeDigest, undefined);
  assert.equal(proof.runtimeIdentity, undefined);
  const components = proof.verifiedReadOnlyInputsIdentity.components;
  assert.equal(components.agentKind, "codex-acp");
  assert.equal(components.scope, "read-only");
  assert.equal(components.adapterVersion, proof.adapterVersion);
  assert.match(components.adapterSha256, /^[a-f0-9]{64}$/);
  assert.equal(components.cliVersion, proof.cliVersion);
  assert.equal(components.cliSha256, proof.cliSha256);
  assert.equal(components.nodeVersion, SYSTEM_CODEX.nodeVersion);
  assert.match(components.nodeSha256, /^[a-f0-9]{64}$/);
  assert.match(components.bwrapSha256, /^[a-f0-9]{64}$/);
  assert.match(components.socatSha256, /^[a-f0-9]{64}$/);
  assert.equal(components.packageSha256, SYSTEM_CODEX.packageSha256);
  assert.equal(components.commandSha256, SYSTEM_CODEX.commandSha256);
  assert.equal(components.sourceDigest, proof.sourceDigest);
  assert.equal(components.networkProfile, "isolated-codex-connect-v1");
  assert.equal(components.authProfile, "system-cli");
  assert.equal(components.credentialFile, "private");
  assert.equal(components.workspaceProfile, "empty-read-only-host-hidden-write-denied");

  const cached = await runtime.verifyRuntime();
  assert.deepEqual(cached.verifiedReadOnlyInputsIdentity, proof.verifiedReadOnlyInputsIdentity);
  const fresh = await runtime.verifiedReadOnlyInputsIdentity();
  assert.deepEqual(fresh, proof.verifiedReadOnlyInputsIdentity);
  const native = await runtime.nativeRuntimeIdentity();
  assert.equal(native.runtimeRevision, proof.runtimeRevision);
  assert.equal(native.runtimeDigest, undefined, 'a read-only probe is not a writable runtime digest');
  assert.equal(native.runtimeIdentity, undefined, 'a read-only probe is not a writable runtime identity');
});

test("Codex compatibility changes only the unique turn policy and rejects upstream drift", () => {
  const anchor = "sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy, additionalDirectories),";
  assert.equal(codexExternalSandboxSource(`approvalPolicy: agentMode.approvalPolicy,\n${anchor}`),
    'approvalPolicy: agentMode.approvalPolicy,\nsandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" },');
  assert.throws(() => codexExternalSandboxSource("different upstream"), /anchor differs/);
  assert.throws(() => codexExternalSandboxSource(anchor + anchor), /anchor differs/);
});

test("Codex ACP 2.16.1 preserves approval and workspace roots under external confinement", () => {
  const prefix = "runtimeWorkspaceRoots: [cwd, ...additionalDirectories],\n      ...agentMode && { approvalPolicy: agentMode.approvalPolicy },\n      ";
  const policy = "...agentMode?.sandboxPolicy && { sandboxPolicy: agentMode.sandboxPolicy },";
  const permission = "...agentMode?.permissionProfileId && { permissions: agentMode.permissionProfileId },";
  const source = prefix + policy + "\n      " + permission + "\n      summary: disableSummary";
  assert.equal(codexExternalSandboxSource(source),
    prefix + 'sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" },\n      summary: disableSummary');
  assert.throws(() => codexExternalSandboxSource(prefix + policy), /anchor differs/);
  assert.throws(() => codexExternalSandboxSource(source + source), /anchor differs/);
});

test("Codex ACP 2.17.0 publishes external confinement from its own permission settings", () => {
  const prefix = "      ...sessionPermissionSettings(agentMode, cwd, resolvedCwd),\n" +
    "  get permissionSettings() {\n    return {\n      approvalPolicy: this.approvalPolicy,\n" +
    "      approvalsReviewer: this.approvalsReviewer,\n      ";
  const policy = "...this.sandboxPolicy && { sandboxPolicy: this.sandboxPolicy },";
  const permission = "...this.permissionProfileId && { permissions: this.permissionProfileId }";
  const suffix = "\n    };\n  }";
  const source = prefix + policy + "\n      " + permission + suffix;
  const prepared = codexExternalSandboxSource(source);
  assert.equal(prepared,
    prefix + 'sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" }' + suffix);
  // Only the sandbox selectors change: the vendor approval modes and the
  // workspace roots the turn sends are untouched.
  assert.ok(prepared.includes("approvalPolicy: this.approvalPolicy"));
  assert.ok(prepared.includes("approvalsReviewer: this.approvalsReviewer"));
  assert.ok(prepared.includes("...sessionPermissionSettings(agentMode, cwd, resolvedCwd)"));

  assert.throws(() => codexExternalSandboxSource(prefix + policy + suffix), /anchor differs/);
  assert.throws(() => codexExternalSandboxSource(prefix + permission + suffix), /anchor differs/);
  assert.throws(() => codexExternalSandboxSource(source + source), /anchor differs/);
  assert.throws(() => codexExternalSandboxSource(prefix + policy + "\n      " + permission +
    "\n      " + policy + "\n      " + permission + suffix), /anchor differs/);
  // A different receiver is a different contract, not a tolerated variant.
  assert.throws(() => codexExternalSandboxSource(prefix +
    policy.replaceAll("this.", "mode.") + "\n      " + permission.replaceAll("this.", "mode.") + suffix),
  /anchor differs/);
  // Two accepted shapes at once cannot prove which one governs the turn.
  const parameter = "...agentMode?.sandboxPolicy && { sandboxPolicy: agentMode.sandboxPolicy },\n" +
    "      ...agentMode?.permissionProfileId && { permissions: agentMode.permissionProfileId }";
  assert.throws(() => codexExternalSandboxSource(source + "\n" + parameter), /anchor differs/);
});

test("the installed Codex ACP adapter transforms once and stays parseable", {
  skip: !SYSTEM_CODEX,
}, async (t) => {
  const source = await readFile(SYSTEM_CODEX.adapter, "utf8");
  const prepared = codexExternalSandboxSource(source);
  assert.notEqual(prepared, source, `Expected ${SYSTEM_CODEX.adapterVersion} to carry a supported anchor`);
  const policy = 'sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" }';
  assert.equal(prepared.split(policy).length - 1, 1, "Expected exactly one replaced turn policy");
  assert.ok(!prepared.includes("&& { sandboxPolicy: this.sandboxPolicy }"));
  assert.ok(!prepared.includes("&& { permissions: this.permissionProfileId }"));
  // Network stays restricted, approval modes and workspace bounds are preserved.
  assert.ok(!prepared.includes('networkAccess: "enabled"'));
  assert.ok(prepared.includes("runtimeWorkspaceRoots"));
  assert.ok(prepared.includes("writableRoots"));

  const checkout = codexCurrentCheckoutSource(source);
  assert.ok(checkout.includes("input: { nativeFileChanges: item.changes },"));
  assert.ok(checkout.includes("input: { nativeFileChanges: item?.changes },"));

  const dir = await mkdtemp(path.join(tmpdir(), "codex-adapter-syntax-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [label, text] of [["sandbox", prepared], ["checkout", checkout]]) {
    const file = path.join(dir, `${label}.mjs`);
    await writeFile(file, text);
    const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(checked.status, 0, `${label} adapter no longer parses: ${checked.stderr}`);
  }

  // Drift negatives against the real bundle, whichever supported shape it carries.
  const anchors = [
    "sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy, additionalDirectories)",
    "...agentMode?.sandboxPolicy && { sandboxPolicy: agentMode.sandboxPolicy },\n" +
      "      ...agentMode?.permissionProfileId && { permissions: agentMode.permissionProfileId }",
    "...this.sandboxPolicy && { sandboxPolicy: this.sandboxPolicy },\n" +
      "      ...this.permissionProfileId && { permissions: this.permissionProfileId }",
  ];
  const present = anchors.filter(anchor => source.includes(anchor));
  assert.equal(present.length, 1, "Expected exactly one supported anchor in the installed bundle");
  assert.throws(() => codexExternalSandboxSource(source + present[0]), /anchor differs/);
  assert.throws(() => codexExternalSandboxSource(source.replace(present[0], "")), /anchor differs/);
  const other = anchors.find(anchor => anchor !== present[0]);
  assert.throws(() => codexExternalSandboxSource(source + other), /anchor differs/);
});

test("Codex current-checkout compatibility preserves file locations and rejects ambiguous evidence anchors", () => {
  const sandbox = "sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy, additionalDirectories),";
  const started = "      status: toToolStatus(item.status),\n";
  const locations = "      ...fileChangeLocations(item.changes),\n";
  const result = "      result: diffs";
  const approval = "      toolCallId: params.itemId,\n      title: FILE_CHANGE_TITLE,";
  const shell = "input: { command: action.command, cwd },";
  const source = (start, request = approval, command = shell) => [sandbox, start, request, command].join("\n");

  for (const locationFields of ["", locations]) {
    const prepared = codexCurrentCheckoutSource(source(started + locationFields + result));
    assert.ok(prepared.includes(started + locationFields + "      input: { nativeFileChanges: item.changes },\n" + result));
    assert.ok(prepared.includes("input: { nativeFileChanges: item?.changes },"));
    assert.ok(prepared.includes("input: { command: stripShellPrefix(action.command), cwd },"));
  }

  const bothLayouts = started + result + "\n" + started + locations + result;
  assert.throws(() => codexCurrentCheckoutSource(source(bothLayouts)), {
    code: "CODEX_CURRENT_CHECKOUT_INPUT_ANCHOR_CHANGED", message: /file-change start/,
  });
  assert.throws(() => codexCurrentCheckoutSource(source(started + result, "changed approval")), {
    code: "CODEX_CURRENT_CHECKOUT_INPUT_ANCHOR_CHANGED", message: /file-change approval/,
  });
  assert.throws(() => codexCurrentCheckoutSource(source(started + result, approval, shell.repeat(2))), {
    code: "CODEX_CURRENT_CHECKOUT_INPUT_ANCHOR_CHANGED", message: /shell command input/,
  });
});
test("Codex external confinement keeps read workspace immutable and nested namespaces disabled", () => {
  const args = codexSandboxArgs({ root: "/pin", node: "/node", codex: '/codex', socat: '/socat', auth: "/auth" }, ["/bin/true"], "/bridge-root");
  assert.ok(args.includes("--disable-userns"));
  assert.ok(args.some((v, i) => v === "--remount-ro" && args[i + 1] === "/workspace"));
  const patchIndex = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1] === "/bridge-root/adapter.mjs");
  assert.equal(args[patchIndex + 2], "/opt/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js");
  const closureIndex = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1] === "/pin");
  assert.ok(patchIndex > closureIndex);
});

test("Codex worktree composition binds only the exact active recorded clone", () => {
  const files = { root: "/opt/pin", node: "/opt/node", codex: '/codex', socat: '/socat', auth: "/private/auth.json" };
  const target = "/evidence/worktrees/child-1";
  const args = codexSandboxArgs(files, ["/bin/true"], null, {
    targetMode: "isolated-worktree", target,
    worktree: { path: target, lifecycleState: "active" },
  });
  assert.ok(args.some((entry, index) => entry === "--bind" && args[index + 1] === target &&
    args[index + 2] === "/workspace"));
  assert.ok(args.some((entry, index) => entry === "INITIAL_AGENT_MODE" &&
    args[index + 1] === "agent"));
  assert.throws(() => codexSandboxArgs(files, ["/bin/true"], null, {
    targetMode: "isolated-worktree", target,
    worktree: { path: "/other", lifecycleState: "active" },
  }), /does not match/);
});

test("Codex cleanup retries only while the original process leader identity is still owned", async () => {
  const child = spawn("/usr/bin/sleep", ["20"], { detached: true, stdio: "ignore" });
  const directory = await mkdtemp(path.join(tmpdir(), "codex-reap-retry-"));
  try {
    const raw = await readFile(`/proc/${child.pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(") ") + 2).trim().split(/\s+/);
    const identity = { pid: child.pid, processGroupId: Number(fields[2]),
      startTicks: fields[19], executable: await readlink(`/proc/${child.pid}/exe`) };
    let reapCalls = 0;
    let closeCalls = 0;
    const transport = { identity, async reap() {
      reapCalls += 1;
      return { status: "UNPROVEN", remainingMembers: 1 };
    } };
    const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0 }),
      async close() { closeCalls += 1; return { closed: closeCalls >= 2,
        socketRemoved: closeCalls >= 2, accepted: 0, denied: 0, total: 0 }; } };
    attachCodexCleanupLease(transport, proxy, directory);
    assert.equal((await transport.reap()).status, "UNPROVEN");
    assert.equal((await transport.reap()).status, "UNPROVEN");
    assert.equal(reapCalls, 2);
    assert.equal(closeCalls, 2);
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await new Promise((resolve) => child.once("exit", resolve));
  }
});

test("Codex cleanup can retry an incomplete proxy close without repeating a proved reap", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-proxy-retry-"));
  const identity = { pid: 2147483647, processGroupId: 2147483647,
    startTicks: "1", executable: "/usr/bin/bwrap" };
  let reapCalls = 0;
  let closeCalls = 0;
  const transport = { identity, async reap() {
    reapCalls += 1;
    return { status: "CONFIRMED_EMPTY", remainingMembers: 0 };
  } };
  const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0 }),
    async close() { closeCalls += 1; return { closed: closeCalls >= 2,
      socketRemoved: closeCalls >= 2, accepted: 0, denied: 0, total: 0 }; } };
  attachCodexCleanupLease(transport, proxy, directory);
  assert.equal((await transport.reap()).status, "UNPROVEN");
  assert.equal((await transport.reap()).status, "CONFIRMED_EMPTY");
  assert.equal(reapCalls, 1);
  assert.equal(closeCalls, 2);
  await assert.rejects(stat(directory), (error) => error.code === "ENOENT");
});

test('Codex closes provider forwarding before reaping its bound process identity', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-close-order-'));
  const order = [];
  const transport = { identity: { pid: 2147483647, processGroupId: 2147483647, startTicks: '1', executable: '/usr/bin/bwrap' },
    async reap(options) { order.push('reap'); assert.equal(options.exitGraceMs, 10_000); assert.deepEqual(order, ['proxy-close', 'reap']); return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; } };
  const proxy = { snapshot: () => ({}), async close() { order.push('proxy-close'); return { closed: true, socketRemoved: true }; } };
  attachCodexCleanupLease(transport, proxy, directory);
  assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
  assert.deepEqual(order, ['proxy-close', 'reap']);
  await assert.rejects(stat(directory), error => error.code === 'ENOENT');
});

test("real Codex outer namespace enforces read and write targets without provider calls", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdir, writeFile, rm } = await import("node:fs/promises");
  const exec = promisify(execFile);
  const root = await mkdtemp(path.join(tmpdir(), "codex-containment-"));
  try {
    const closure = path.join(root, "closure"), project = path.join(root, "project");
    await mkdir(closure); await mkdir(project);
    await mkdir(path.join(closure, "node_modules"));
    await mkdir(path.join(project, ".git"));
    await writeFile(path.join(project, ".git", "config"), "immutable");
    await writeFile(path.join(closure, "node_modules/sentinel"), "unchanged");
    await writeFile(path.join(closure, "private-secret"), "not-mounted");
    await writeFile(path.join(project, "sentinel"), "unchanged");
    await writeFile(path.join(root, "auth"), "{}");
    const files = { root: closure, node: process.execPath, codex: '/usr/bin/true', socat: '/usr/bin/socat', auth: path.join(root, "auth") };
    const deny = 'test ! -e /opt/codex-acp/private-secret; if printf changed 2>/tmp/denial > /opt/codex-acp/node_modules/sentinel; then exit 10; fi; grep -q "Read-only file system" /tmp/denial; ';
    for (const options of [{}, { projectRoot: project }]) {
      await exec("/usr/bin/bwrap", codexSandboxArgs(files, ["/bin/sh", "-ec",
        deny + 'if printf changed 2>/tmp/denial > /workspace/sentinel; then exit 11; fi; grep -q "Read-only file system" /tmp/denial'], null, options));
    }
    await exec("/usr/bin/bwrap", codexSandboxArgs(files, ["/bin/sh", "-ec",
      deny + 'printf allowed > /workspace/written; if echo bad > /workspace/.git/config; then exit 12; fi; if mv /workspace/.git /workspace/moved; then exit 13; fi; if rm -rf /workspace/.git; then exit 14; fi; if ln -s /tmp /workspace/.git; then exit 15; fi'], null, { targetMode: "isolated-worktree",
      target: project, worktree: { path: project, lifecycleState: "active" } }));
    assert.equal(await readFile(path.join(project, "written"), "utf8"), "allowed");
    const nodeProbe = await exec('/usr/bin/bwrap', codexSandboxArgs(files,
      ['node', '--input-type=module', '-e', 'import { registerHooks } from "node:module"; console.log(JSON.stringify({version:process.version, hooks:typeof registerHooks}))'],
      null, { targetMode: 'isolated-worktree', target: project,
        worktree: { path: project, lifecycleState: 'active' } }));
    assert.deepEqual(JSON.parse(nodeProbe.stdout), { version: process.version, hooks: 'function' });
    assert.equal(await readFile(path.join(closure, "node_modules/sentinel"), "utf8"), "unchanged");
    assert.equal(await readFile(path.join(project, "sentinel"), "utf8"), "unchanged");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the real Codex launch holds and records writer scope before provider startup", {
  skip: !WRITER_SCOPE_TEST_PREREQUISITES,
  timeout: 120000,
}, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const root = await mkdtemp(path.join(tmpdir(), "codex-writer-scope-"));
  let runtime = null;
  let launched = null;
  try {
    const project = path.join(root, "project");
    const stateRoot = path.join(root, "state");
    const helper = path.join(root, "host-scope-gate");
    await mkdir(path.join(project, ".git", "objects"), { recursive: true });
    await mkdir(stateRoot, { mode: 0o700 });
    const missing = createCodexRuntime({
      featureDir: FEATURE_DIR,
      coreDir: CORE_DIR,
      home: REAL_CODEX_HOME,
      appRoot: "/opt/codex-desktop",
      writerScopeRootDir: stateRoot,
      writerScopeHelperPath: path.join(root, "missing-gate"),
    });
    await assert.rejects(missing.createConfinedTransport({
      targetMode: "isolated-worktree",
      target: project,
      worktree: { path: project, lifecycleState: "active" },
      childId: "child_scope",
      parentTaskId: "task_scope",
      writerScopeAuthority: { schema: 1, generationId: `grant_${"a".repeat(32)}`,
        isCurrent: () => true },
    }), /ENOENT|ACP_SCOPE_GATE_INPUT/u);
    const compiled = spawnSync("cc", [
      "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-static",
      path.join(FEATURE_DIR, "host-scope-gate", "gate.c"), "-o", helper,
    ], { encoding: "utf8", timeout: 30000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    await import("node:fs/promises").then(fs => fs.chmod(helper, 0o555));
    const store = createChildTaskStore({ rootDir: stateRoot });
    const { childId } = await store.create({ parentTaskId: "task_scope", agentKind: "codex-acp",
      targetMode: "isolated-worktree", target: project, actor: "codex", text: "Hold writer scope" });
    const rootIdentity = await stat(project), gitIdentity = await stat(path.join(project, ".git"));
    const objectsIdentity = await stat(path.join(project, ".git", "objects"));
    runtime = createCodexRuntime({
      featureDir: FEATURE_DIR,
      coreDir: CORE_DIR,
      home: REAL_CODEX_HOME,
      appRoot: "/opt/codex-desktop",
      writerScopeRootDir: stateRoot,
      writerScopeHelperPath: helper,
    });
    launched = await runtime.createConfinedTransport({
      targetMode: "isolated-worktree",
      target: project,
      worktree: {
        path: project,
        lifecycleState: "active",
        creatorChildId: childId,
        ownerEpoch: 1,
        rootIdentity: `${rootIdentity.dev}:${rootIdentity.ino}`,
        gitIdentity: `${gitIdentity.dev}:${gitIdentity.ino}`,
        objectsIdentity: `${objectsIdentity.dev}:${objectsIdentity.ino}`,
      },
      childId,
      parentTaskId: "task_scope",
      writerScopeAuthority: { schema: 1, generationId: `grant_${"b".repeat(32)}`,
        isCurrent: () => true },
    });
    const controller = launched.writerScopeController;
    assert.ok(controller);
    assert.equal(launched.writerJobRegistry.snapshot().generationBound, true);
    const generation = controller.snapshot();
    assert.equal(generation.childId, childId);
    assert.equal(generation.targetPath, project);
    assert.match(generation.scopeDigest, /^[a-f0-9]{64}$/u);
    assert.equal((await store.readScopeGate({ childId, gateId: generation.gateId })).intentRecorded, false);
    await controller.retire();
    const cleanup = await launched.transport.reap();
    assert.equal(cleanup.status, "CONFIRMED_EMPTY");
    assert.equal(cleanup.writerScopeLifecycle.completeScope, false);
    assert.equal(cleanup.writerScopeLifecycle.authoritative, false);
  } finally {
    try { await launched?.transport?.reap?.(); } catch {}
    try { await runtime?.shutdown?.(); } catch {}
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex binds only the child's own session artifact subtree", () => {
  const files = { root: "/opt/pin", node: "/opt/node", codex: '/codex', socat: '/socat', auth: "/private/auth.json" };
  const usageRoot = "/host/usage-root";  const args = codexSandboxArgs(files, ["/bin/true"], null, { targetMode: "read-only", usageRoot });
  const bindIndex = args.findIndex((v, i) => v === "--bind" && args[i + 1] === path.join(usageRoot, ".codex/sessions"));
  assert.ok(bindIndex >= 0, "the child's own sessions subtree is bound");
  assert.equal(args[bindIndex + 2], "/sandbox-home/.codex/sessions");
  // The credential stays a read-only bind of the owner's file: the usage
  // home never receives a copy of it.
  const authIndex = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1] === "/private/auth.json");
  assert.ok(authIndex >= 0);
  assert.equal(args[authIndex + 2], "/sandbox-home/.codex/auth.json");
  // The workspace contract is untouched: it is still read-only.
  assert.ok(args.some((v, i) => v === "--remount-ro" && args[i + 1] === "/workspace"));
  // A launch without a usage home binds no session subtree at all.
  const probe = codexSandboxArgs(files, ["/bin/true"], null, { targetMode: "read-only" });
  assert.ok(!probe.some((v) => typeof v === "string" && v.includes("/.codex/sessions")));
});

test("Codex history selects each verified recorded home and mounts only its sessions read-only, including mixed scope", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-history-home-"));
  try {
    const files = { root: "/opt/pin", node: "/opt/node", codex: "/codex", socat: "/socat", auth: "/private/auth.json" };
    // Mixed scope: two recorded children in the same checkout have distinct
    // per-child homes; selecting one must never mount the other.
    const homeA = await prepareCodexSessionHome(home, "child-a");
    const homeB = await prepareCodexSessionHome(home, "child-b");
    await writeFile(path.join(homeA, ".codex/sessions/a.jsonl"), "{}\n");
    await writeFile(path.join(homeB, ".codex/sessions/b.jsonl"), "{}\n");
    const { stat: statPath } = await import("node:fs/promises");
    const identityOf = async (sessionHome) => {
      const info = await statPath(sessionHome);
      return `${info.dev}:${info.ino}`;
    };
    for (const [selected, other] of [[homeA, homeB], [homeB, homeA]]) {
      assert.equal(codexSessionHomePath(home, path.basename(selected)), selected);
      const args = codexSandboxArgs(files, ["/bin/true"], null,
        { targetMode: "isolated-worktree", historyReadOnly: true, usageRoot: selected });
      const roIndex = args.findIndex((v, i) => v === "--ro-bind" && args[i + 1] === path.join(selected, ".codex/sessions"));
      assert.ok(roIndex >= 0, "verified home sessions are mounted read-only");
      assert.equal(args[roIndex + 2], "/sandbox-home/.codex/sessions");
      assert.ok(!args.some((v, i) => v === "--bind" && args[i + 1] === path.join(selected, ".codex/sessions")),
        "history mount is never writable");
      assert.ok(!JSON.stringify(args).includes(path.join(other, ".codex/sessions")),
        "the other recorded home is not mounted");
      assert.ok(args.some((v, i) => v === "--tmpfs" && args[i + 1] === "/workspace"),
        "history does not mount the checkout writable");
    }
    // The regular confined route still mounts its own home writable.
    const regular = codexSandboxArgs(files, ["/bin/true"], null, { targetMode: "read-only", usageRoot: homeA });
    assert.ok(regular.some((v, i) => v === "--bind" && regular[i + 1] === path.join(homeA, ".codex/sessions")));

    // Production selection: a mismatched or missing recorded home fails
    // before any launch work and creates no empty history home.
    const runtime = createCodexRuntime({ featureDir: FEATURE_DIR, coreDir: CORE_DIR, home, env: { PATH: "" } });
    await assert.rejects(runtime.createConfinedTransport({ targetMode: "read-only",
      historyReadOnly: true, sessionHome: homeA, sessionHomeChildId: "child-a",
      sessionHomeIdentity: "999999:999999" }), /SESSION_HOME_CHANGED|CODEX_SESSION_HOME_INVALID/);
    const missing = codexSessionHomePath(home, "child-missing");
    await assert.rejects(runtime.createConfinedTransport({ targetMode: "read-only",
      historyReadOnly: true, sessionHome: missing, sessionHomeChildId: "child-missing",
      sessionHomeIdentity: await identityOf(homeA) }), /SESSION_HOME_CHANGED|CODEX_SESSION_HOME_INVALID/);
    await assert.rejects(stat(missing), (error) => error.code === "ENOENT",
      "a missing recorded home is not created as an empty history mount");
    // The verified home itself is accepted by selection (rejection, if any,
    // comes only from the unavailable test runtime, never the home check).
    await assert.rejects(runtime.createConfinedTransport({ targetMode: "read-only",
      historyReadOnly: true, sessionHome: homeA, sessionHomeChildId: "child-a",
      sessionHomeIdentity: await identityOf(homeA) }),
      (error) => !/SESSION_HOME_CHANGED|CODEX_SESSION_HOME_INVALID/.test(error.message));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Codex removes the child's usage home with the run", async () => {
  const bridge = await mkdtemp(path.join(tmpdir(), "codex-usage-bridge-"));
  const usage = await mkdtemp(path.join(tmpdir(), "codex-usage-home-"));
  await mkdir(path.join(usage, ".codex/sessions"), { recursive: true });
  await writeFile(path.join(usage, ".codex/sessions/rollout.jsonl"), "{}\n");
  const identity = { pid: 2147483647, processGroupId: 2147483647,
    startTicks: "1", executable: "/usr/bin/bwrap" };
  const transport = { identity, async reap() { return { status: "CONFIRMED_EMPTY", remainingMembers: 0 }; } };
  const proxy = { snapshot: () => ({ accepted: 0, denied: 0, total: 0 }),
    async close() { return { closed: true, socketRemoved: true, accepted: 0, denied: 0, total: 0 }; } };
  attachCodexCleanupLease(transport, proxy, bridge, usage);
  const result = await transport.reap();
  assert.equal(result.status, "CONFIRMED_EMPTY");
  assert.equal(result.usageRootRemoved, true);
  assert.equal(result.runRootRemoved, true);
  // The child's artifact never outlives the run that produced it.
  await assert.rejects(stat(usage), (error) => error.code === "ENOENT");
});

test("the real namespace carries the child's own rollout to the host and nothing else", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const root = await mkdtemp(path.join(tmpdir(), "codex-usage-namespace-"));
  try {
    const closure = path.join(root, "closure");
    const usageRoot = path.join(root, "usage");
    await mkdir(closure);
    await mkdir(path.join(closure, "node_modules"));
    await mkdir(path.join(usageRoot, ".codex/sessions"), { recursive: true });
    await writeFile(path.join(closure, "sentinel"), "unchanged");
    await writeFile(path.join(root, "auth"), "{}");
    const files = { root: closure, node: process.execPath, codex: '/usr/bin/true', socat: '/usr/bin/socat', auth: path.join(root, "auth") };
    // The child writes its rollout exactly where the codex CLI writes it, and
    // the host sees it in the child's own usage home.
    await exec("/usr/bin/bwrap", codexSandboxArgs(files, ["/bin/sh", "-ec",
      'mkdir -p /sandbox-home/.codex/sessions/2000/01/02; ' +
      'printf "{}\\n" > /sandbox-home/.codex/sessions/2000/01/02/rollout-2000-01-02T12-00-00-00dc7289-3600-7000-8000-00000000000b.jsonl; ' +
      'if printf changed 2>/tmp/denial > /sandbox-home/.codex/auth.json; then exit 10; fi; ' +
      'grep -q "Read-only file system" /tmp/denial; ' +
      'if printf changed 2>/tmp/denial > /workspace/sentinel; then exit 11; fi; ' +
      'grep -q "Read-only file system" /tmp/denial'], null, { targetMode: "read-only", usageRoot }));
    const rollout = path.join(usageRoot, ".codex/sessions/2000/01/02",
      "rollout-2000-01-02T12-00-00-00dc7289-3600-7000-8000-00000000000b.jsonl");
    assert.equal(await readFile(rollout, "utf8"), "{}\n");
    // The credential and the workspace are still read-only inside the sandbox,
    // and nothing outside the usage home was written.
    assert.equal(await readFile(path.join(root, "auth"), "utf8"), "{}");
    assert.equal(await readFile(path.join(closure, "sentinel"), "utf8"), "unchanged");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Codex durable home is per-child under acp-child-tasks and validates childId", () => {
  const home = "/owner-home";
  assert.equal(
    codexSessionHomesRoot(home),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes"),
  );
  assert.equal(
    codexSessionHomePath(home, "ct_abc123"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123"),
  );
  assert.equal(
    codexSessionHomePath(home, "resume-source"),
    path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes/resume-source"),
  );
  for (const bad of ["../escape", "a/b", "", "/absolute", "a\\b", ".", "..", "a".repeat(200), 42, null, undefined]) {
    assert.throws(() => codexSessionHomePath(home, bad), /CODEX_SESSION_HOME_INVALID/);
  }
});

test("Codex reap removes the ephemeral runRoot but retains .codex/sessions for relaunch", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-home-"));
  try {
    const childId = "ct_durable01";
    const sessionHome = await prepareCodexSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, ".local/state/codex-desktop/acp-child-tasks/session-homes", childId));
    for (const dir of [codexSessionHomesRoot(home), sessionHome,
      path.join(sessionHome, ".codex"),
      path.join(sessionHome, ".codex", "sessions")]) {
      assert.equal((await stat(dir)).mode & 0o777, 0o700, dir);
    }
    const marker = path.join(sessionHome, ".codex", "sessions", "session.jsonl");
    await writeFile(marker, '{"sessionId":"durable-session-bytes"}', { mode: 0o600 });
    const runRoot = await mkdtemp(path.join(home, "run-"));
    await writeFile(path.join(runRoot, "socket"), "bridge-placeholder");
    const removed = await removeCodexRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(stat(runRoot));
    assert.equal(await readFile(marker, "utf8"), '{"sessionId":"durable-session-bytes"}');
    const relaunched = await prepareCodexSessionHome(home, childId);
    assert.equal(relaunched, sessionHome);
    assert.equal(await readFile(marker, "utf8"), '{"sessionId":"durable-session-bytes"}');
    const viaAt = await prepareCodexSessionHomeAt(home, sessionHome);
    assert.equal(viaAt, sessionHome);
    await assert.rejects(prepareCodexSessionHomeAt(home, "/etc/escape"), /CODEX_SESSION_HOME_INVALID/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("Codex verifyRuntime coalesces concurrent prerequisite probes and fails closed when unavailable", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "codex-probe-coalesce-"));
  try {
    const runtime = createCodexRuntime({ featureDir: FEATURE_DIR, home, env: { PATH: "" } });
    const [first, second, fresh] = await Promise.all([
      runtime.verifyRuntime({ fresh: false }),
      runtime.verifyRuntime({ fresh: false }),
      runtime.verifyRuntime({ fresh: true }),
    ]);
    for (const proof of [first, second, fresh]) {
      assert.equal(proof.prerequisitesVerified, false);
      assert.equal(proof.runtimeIdentityVerified, false);
      assert.equal(proof.confinementVerified, false);
      assert.equal(proof.failureStage, "runtime");
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

async function accountFixture(t) {
  const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const home = await mkdtemp(path.join(tmpdir(), "codex-account-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapterPackage = path.join(home, "adapter"), adapter = path.join(adapterPackage, "index.js");
  const cli = path.join(home, "cli"), auth = path.join(home, ".codex/auth.json");
  for (const dir of [adapterPackage, path.dirname(auth)]) await mkdir(dir, { recursive: true });
  for (const file of [adapter, cli]) await writeFile(file, "{}", { mode: 0o600 });
  const account = (id, token) => JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: id, access_token: token } });
  const system = { root: home, adapterPackage, adapter, cli, command: cli, node: process.execPath,
    bwrap: "/usr/bin/bwrap", socat: "/usr/bin/socat", nodeVersion: process.versions.node,
    nodeSha256: hash("node"), bwrapSha256: hash("bwrap"), socatSha256: hash("socat"),
    adapterVersion: "1.0.0", adapterSha256: hash("adapter"), adapterTreeSha256: hash("tree"),
    cliVersion: "2.0.0", cliSha256: hash("cli"), commandSha256: hash("cli") };
  const sourceDigest = hash("source"), systemIdentityDigest = systemCodexIdentityDigest(system);
  const proof = { ...system, prerequisitesVerified: true, sourceDigest, systemIdentityDigest, runtimeRevision: hash("revision") };
  const mint = (observed = system) => createObservedCodexTrustedHostRuntimeDescriptor({ proof, system: observed, home, systemEnv: {} });
  await writeFile(auth, account("account-one", "first"), { mode: 0o600 });
  return { auth, account, mint, system };
}

test("Codex keeps its launch identity when a refresh reads a half-written sign-in file", async t => {
  const f = await accountFixture(t);
  const before = await f.mint();
  assert.match(before.updateAnchor, /^[a-f0-9]{64}$/u);
  const renewed = f.account("account-one", "second");
  for (const partial of ["", renewed.slice(0, renewed.length / 2)]) {
    await writeFile(f.auth, partial);
    const pending = f.mint();
    await new Promise(resolve => setTimeout(resolve, 60));
    await writeFile(f.auth, renewed);
    assert.equal((await pending)?.runtimeDigest === before.runtimeDigest, true, "a token renewal is not drift");
  }
});

test("Codex derives its launch anchor and live evidence from one reading of the sign-in file", async t => {
  const f = await accountFixture(t);
  const before = await f.mint();
  assert.match(before.updateIdentity.account, /^[a-f0-9]{64}$/u);
  // The package paths are read once to check the installation and next after
  // the account, so the second read marks a change made between the two uses.
  for (const changed of ["", '{"tokens":', f.account("account-two", "other")]) {
    await writeFile(f.auth, f.account("account-one", "first"));
    let reads = 0;
    const minted = await f.mint(new Proxy(f.system, { get(target, key, receiver) {
      if (key === "adapterPackage" && ++reads === 2) writeFileSync(f.auth, changed);
      return Reflect.get(target, key, receiver);
    } }));
    assert.ok(reads >= 2, "the sign-in file changed while the descriptor was minted");
    assert.equal(minted.updateAnchor === before.updateAnchor, true);
    assert.equal(minted.updateIdentity?.account === before.updateIdentity.account, true);
    assert.equal(minted.runtimeDigest === before.runtimeDigest, true);
  }
});

test("Codex never carries its launch identity to another account or an unreadable sign-in file", async t => {
  const f = await accountFixture(t);
  const before = await f.mint();
  await writeFile(f.auth, "");
  const pending = f.mint();
  await new Promise(resolve => setTimeout(resolve, 60));
  await writeFile(f.auth, f.account("account-two", "other"));
  const other = await pending;
  assert.match(other.updateAnchor, /^[a-f0-9]{64}$/u);
  assert.equal(other.updateAnchor === before.updateAnchor, false);
  assert.equal(other.runtimeDigest === before.runtimeDigest, false);
  // An account that cannot be read yields no launch at all, in bounded time.
  for (const unsettled of [() => writeFile(f.auth, '{"tokens":'), () => rm(f.auth)]) {
    await unsettled();
    const started = Date.now();
    assert.equal(await f.mint() === null, true);
    assert.equal(Date.now() - started < 5_000, true);
  }
  // A complete file without an account still mints, but cannot follow an update.
  await writeFile(f.auth, "{}", { mode: 0o600 });
  assert.equal((await f.mint()).updateAnchor, undefined);
});
