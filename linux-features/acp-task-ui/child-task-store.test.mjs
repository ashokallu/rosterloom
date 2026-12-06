import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createJournalChildTaskStore } from "./child-task-store-v2.mjs";
import { requestTiming, contextWindow, hasDurableResume } from "./child-task-store.mjs";

for (const [name, createStore] of [["legacy", createChildTaskStore], ["journal", createJournalChildTaskStore]]) {
  test(`${name} store durably binds one sandbox output folder to a child`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-output-record-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const request = { parentTaskId: "parent", agentKind: "muse", targetMode: "isolated-worktree",
      target: "/workspace", actor: "user", text: "work" };
    const { childId } = await store.create(request);
    const outputFolder = { parentPath: "/outputs", name: "muse-abcdef", parentIdentity: "1:2", childIdentity: "1:3" };
    await store.setOutputFolder({ childId, outputFolder });
    const reopened = createStore({ rootDir });
    assert.deepEqual((await reopened.read({ childId })).child.outputFolder, outputFolder);
    assert.deepEqual((await reopened.list({ parentTaskId: "parent" })).children[0].outputFolder, outputFolder);
    await assert.rejects(store.setOutputFolder({ childId, outputFolder: { ...outputFolder, childIdentity: "1:4" } }), /already bound/);
    await assert.rejects(store.setOutputFolder({ childId, outputFolder: { ...outputFolder, name: "../escape" } }), /malformed/);
    const trusted = await store.create({ ...request, accessMode: "trusted-full-host" });
    await assert.rejects(store.setOutputFolder({ childId: trusted.childId, outputFolder }), /sandboxed isolated worktree/);
  });
  test(`${name} store retains the tool network setting and rejects a trusted-host combination`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-tool-network-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const request = { parentTaskId: "parent", agentKind: "deepseek", targetMode: "read-only",
      target: "/workspace", actor: "user", text: "inspect", toolNetworkDisabled: true };
    const { childId } = await store.create(request);
    const reopened = createStore({ rootDir });
    assert.equal((await reopened.read({ childId })).child.toolNetworkDisabled, true);
    assert.equal((await reopened.list({ parentTaskId: "parent" })).children[0].toolNetworkDisabled, true);
    await assert.rejects(store.create({ ...request, accessMode: "trusted-full-host" }), /requires ordinary sandbox access/);
    await assert.rejects(store.create({ ...request, toolNetworkDisabled: "true" }), /requires ordinary sandbox access/);
  });
  test(`${name} store writes a terminal status and its progress together`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-status-progress-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const { childId } = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
    await store.setStatus({ childId, status: "running" });
    const progress = { kind: "status", title: "Session stopped after a completed turn",
      status: "failed", observedAt: new Date().toISOString() };
    await assert.rejects(store.setStatus({ childId, status: "failed", progress: { ...progress, observedAt: "bad" } }));
    assert.equal((await createStore({ rootDir }).read({ childId })).child.status, "running");
    await store.setStatus({ childId, status: "failed", progress });
    const child = (await createStore({ rootDir }).read({ childId })).child;
    assert.equal(child.status, "failed");
    assert.equal(child.progress.title, progress.title);
  });

  test(`${name} store records terminal lifecycle turn evidence without a prompt`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-status-turn-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const { childId } = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
    await store.setStatus({ childId, status: "running", sourceTurnId: "turn-nonterminal" });
    assert.equal((await store.read({ childId })).child.statusTurnIds, undefined,
      "non-terminal status writes never stamp a later turn");
    await store.setStatus({ childId, status: "failed", sourceTurnId: "turn-current" });
    const child = (await createStore({ rootDir }).read({ childId })).child;
    assert.deepEqual(child.statusTurnIds, ["turn-current"]);
    assert.equal((await store.list({ parentTaskId: "parent" })).children[0].turnIds.includes("turn-current"), true,
      "terminal lifecycle turn is exposed in the child summary");
  });

  test(`${name} store keeps a restart stamp out of the published turn attribution`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-restart-stamp-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const request = { parentTaskId: "parent", agentKind: "muse", targetMode: "read-only",
      target: "/workspace", actor: "user", text: "inspect" };
    const restartProgress = { kind: "status",
      title: "Session unavailable: the app restarted without resuming this ACP connection",
      status: "failed", observedAt: new Date().toISOString() };
    const interruptedProgress = { kind: "status",
      title: "App restart interrupted the session; its last turn was confirmed complete",
      status: "failed", observedAt: new Date().toISOString() };
    // An old restart orphan: the session ran in an older turn, and the host
    // stamped the turn that was current when the restart closed it.
    const orphan = await store.create({ ...request, originTurnId: "turn-old" });
    await store.setStatus({ childId: orphan.childId, status: "reconciliation-required",
      sourceTurnId: "turn-restart", progress: restartProgress });
    // A confirmed-complete restart settlement closes as failed, not as
    // reconciliation-required. Its stamped turn is still host bookkeeping.
    const settled = await store.create({ ...request, originTurnId: "turn-old" });
    await store.setStatus({ childId: settled.childId, status: "failed",
      sourceTurnId: "turn-restart", progress: interruptedProgress });
    // A genuine failure and a genuine cancellation are outcomes of their own
    // turn and keep it.
    const failed = await store.create({ ...request, originTurnId: "turn-old" });
    await store.setStatus({ childId: failed.childId, status: "failed", sourceTurnId: "turn-failed" });
    const cancelled = await store.create({ ...request, originTurnId: "turn-old" });
    await store.setStatus({ childId: cancelled.childId, status: "cancelled", sourceTurnId: "turn-cancelled" });
    // A restart orphan the current turn really used keeps that turn.
    const used = await store.create({ ...request, originTurnId: "turn-current" });
    await store.setStatus({ childId: used.childId, status: "reconciliation-required",
      sourceTurnId: "turn-current", progress: restartProgress });
    // A prompt-free actual resume with no follow-up prompt in that turn:
    // the turn's only durable evidence is the resume itself.
    const bindingFor = (connectionId) => ({ sessionId: "session", connectionId, provider: "provider", model: "model" });
    const resumed = await store.create({ ...request, originTurnId: "turn-1" });
    await store.setBinding({ childId: resumed.childId, ...bindingFor("first") });
    await store.setStatus({ childId: resumed.childId, status: "failed" });
    const resumeClaim = await store.claimResume({ childId: resumed.childId, parentTaskId: "parent",
      expectedBinding: bindingFor("first"), sessionHomeChildId: resumed.childId,
      actor: "user", text: "", sourceTurnId: "turn-2" });
    await store.markResumeContact({ childId: resumed.childId, attemptId: resumeClaim.attemptId });
    await store.setBinding({ childId: resumed.childId, ...bindingFor("second"), resumeAttemptId: resumeClaim.attemptId });
    await store.setStatus({ childId: resumed.childId, status: "running" });
    await store.markResumeOpen({ childId: resumed.childId, attemptId: resumeClaim.attemptId });
    // A genuine earlier failure whose turn has no prompt, activity or
    // resume evidence of its own, followed by a resume and a restart. The
    // restart must not erase the genuine failure turn.
    const genuine = await store.create({ ...request, originTurnId: "turn-1" });
    await store.setBinding({ childId: genuine.childId, ...bindingFor("first") });
    await store.setStatus({ childId: genuine.childId, status: "failed", sourceTurnId: "turn-2" });
    const genuineClaim = await store.claimResume({ childId: genuine.childId, parentTaskId: "parent",
      expectedBinding: bindingFor("first"), sessionHomeChildId: genuine.childId,
      actor: "user", text: "", sourceTurnId: "turn-3" });
    await store.markResumeContact({ childId: genuine.childId, attemptId: genuineClaim.attemptId });
    await store.setBinding({ childId: genuine.childId, ...bindingFor("second"), resumeAttemptId: genuineClaim.attemptId });
    await store.setStatus({ childId: genuine.childId, status: "running" });
    await store.markResumeOpen({ childId: genuine.childId, attemptId: genuineClaim.attemptId });
    await store.setStatus({ childId: genuine.childId, status: "reconciliation-required",
      progress: { ...restartProgress, observedAt: new Date().toISOString() } });
    const children = (await store.list({ parentTaskId: "parent" })).children;
    const byId = new Map(children.map((child) => [child.childId, child]));
    assert.deepEqual(byId.get(orphan.childId).turnIds, ["turn-old"],
      "a restart stamp is not published as a turn of the session it closed");
    assert.deepEqual(byId.get(settled.childId).turnIds, ["turn-old"],
      "a confirmed-complete restart settlement is not published as a turn of the session it closed");
    assert.equal(byId.get(failed.childId).turnIds.includes("turn-failed"), true,
      "a genuine failure keeps the turn it failed in");
    assert.equal(byId.get(cancelled.childId).turnIds.includes("turn-cancelled"), true,
      "a genuine cancellation keeps the turn it was cancelled in");
    assert.equal(byId.get(used.childId).turnIds.includes("turn-current"), true,
      "an orphan the turn really used keeps that turn");
    assert.equal(byId.get(resumed.childId).turnIds.includes("turn-2"), true,
      "a prompt-free resume is published as a turn of the resumed session");
    assert.equal(byId.get(genuine.childId).turnIds.includes("turn-2"), true,
      "a genuine earlier failure turn survives a later restart");
    assert.equal(byId.get(genuine.childId).turnIds.includes("turn-3"), true,
      "the resume turn survives the later restart");
    assert.equal(byId.get(genuine.childId).turnIds.includes("turn-old"), false,
      "the restart does not invent a turn");
    // The durable record keeps the history it was written; only the published
    // attribution changes.
    assert.deepEqual((await store.read({ childId: orphan.childId })).child.statusTurnIds, ["turn-restart"],
      "the persisted stamp stays in the record that holds it");
    assert.deepEqual((await store.read({ childId: settled.childId })).child.statusTurnIds, ["turn-restart"],
      "the persisted settlement stamp stays in the record that holds it");
  });

  test(`${name} store restores exact checkout custody on a no-contact rollback and reopens durably`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-checkout-restore-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const checkout = path.join(rootDir, "checkout");
    await fs.mkdir(checkout);
    const info = await fs.stat(checkout, { bigint: true });
    const identity = `${info.dev}:${info.ino}`;
    const checkoutAt = (headCommit) => ({ checkoutPath: checkout, rootIdentity: identity, writerId: "fixture-writer",
      headCommit, gitDirectory: checkout, gitCommonDirectory: checkout, gitEntryIdentity: identity,
      gitDirectoryIdentity: identity, gitCommonIdentity: identity, linkedWorktree: false, gitEntrySha256: null });
    const priorCheckout = checkoutAt("a".repeat(40));
    const rebasedCheckout = checkoutAt("b".repeat(40));
    const { childId } = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "current-branch", target: checkout, projectRoot: checkout, currentCheckout: priorCheckout,
      actor: "user", text: "inspect" });
    const binding = { sessionId: "session", connectionId: "first", provider: "provider", model: "model" };
    await store.setBinding({ childId, ...binding });
    await store.setStatus({ childId, status: "failed" });
    const claim = await store.claimResume({ childId, parentTaskId: "parent", expectedBinding: binding,
      sessionHomeChildId: childId, actor: "user", text: "", newCurrentCheckout: rebasedCheckout });
    const claimed = (await store.read({ childId })).child;
    assert.equal(claimed.currentCheckout.headCommit, "b".repeat(40), "the claim rebaselines custody");
    await store.restorePrelaunchResume({ childId, attemptId: claim.attemptId,
      expectedBinding: binding, expectedHistoryHead: claimed.historyHead });
    const restored = (await createStore({ rootDir }).read({ childId })).child;
    assert.deepEqual(restored.currentCheckout, priorCheckout, "exact prior checkout is restored");
    assert.equal(restored.projectRoot, checkout, "exact prior project root is restored");
    assert.equal(restored.status, "failed", "prior status is restored");
    assert.equal(restored.resumeState, undefined, "the claim is released");
    // Durable reopen: the restored session claims again instead of inheriting
    // a stale starting claim or the rolled-back checkout.
    const reopened = await store.claimResume({ childId, parentTaskId: "parent", expectedBinding: binding,
      sessionHomeChildId: childId, actor: "user", text: "", newCurrentCheckout: rebasedCheckout });
    assert.ok(reopened.attemptId);
    assert.equal((await store.read({ childId })).child.status, "starting");
  });

  // A session recorded before the trusted-host route existed has no route of
  // its own. Its first claim adopts the route it launches on, and a claim
  // that proves no contact gives that route back, so a safe retry is not
  // stuck with a selection that was never launched.
  const trustedRequest = { parentTaskId: "parent", agentKind: "pi", targetMode: "read-only",
    target: "/workspace", actor: "user", text: "inspect", accessMode: "trusted-full-host" };
  const routeBinding = { sessionId: "session", connectionId: "first", provider: "provider", model: "model" };
  const claimResume = (store, childId, routeId) => store.claimResume({ childId,
    parentTaskId: trustedRequest.parentTaskId, expectedBinding: routeBinding, sessionHomeChildId: childId,
    actor: "user", text: "", trustedHostRouteId: routeId });
  const restoreResume = async (store, childId, attemptId) => {
    const current = (await store.read({ childId })).child;
    await store.restorePrelaunchResume({ childId, attemptId, expectedBinding: routeBinding,
      expectedHistoryHead: current.historyHead });
  };

  test(`${name} store adopts the route on a first claim and gives it back when no contact happened`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-resume-route-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const { childId } = await store.create(trustedRequest);
    await store.setBinding({ childId, ...routeBinding });
    await store.setStatus({ childId, status: "failed" });

    const claim = await claimResume(store, childId, "route-a");
    const claimed = (await store.read({ childId })).child;
    assert.equal(claimed.trustedHostRouteId, "route-a");
    assert.equal(claimed.resumeState.boundTrustedHostRouteId, "route-a");

    await restoreResume(store, childId, claim.attemptId);
    const restored = (await store.read({ childId })).child;
    assert.equal(restored.trustedHostRouteId, undefined,
      "the route the claim bound is undone with the claim");
    assert.equal(restored.status, "failed");
    assert.equal(restored.resumeState, undefined);

    // The retry is free to select the route it actually launches on.
    const retry = await claimResume(store, childId, "route-b");
    assert.equal((await store.read({ childId })).child.trustedHostRouteId, "route-b");
    await restoreResume(store, childId, retry.attemptId);
    const reopened = createStore({ rootDir });
    const afterRestart = (await reopened.read({ childId })).child;
    assert.equal(afterRestart.trustedHostRouteId, undefined);
    assert.equal(afterRestart.status, "failed");
  });

  test(`${name} store keeps a route the session already had and refuses to change it`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-resume-route-existing-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const { childId } = await store.create({ ...trustedRequest, trustedHostRouteId: "route-a" });
    await store.setBinding({ childId, ...routeBinding });
    await store.setStatus({ childId, status: "failed" });

    const claim = await claimResume(store, childId, "route-a");
    const claimed = (await store.read({ childId })).child;
    assert.equal(claimed.trustedHostRouteId, "route-a");
    assert.equal(claimed.resumeState.boundTrustedHostRouteId, undefined,
      "a binding the session already had is not this claim's to undo");

    await restoreResume(store, childId, claim.attemptId);
    const restored = (await store.read({ childId })).child;
    assert.equal(restored.trustedHostRouteId, "route-a",
      "an existing route binding survives a no-contact rollback");
    assert.equal(restored.status, "failed");

    await assert.rejects(claimResume(store, childId, "route-b"), /already bound to a different trusted-host route/);
    assert.equal((await store.read({ childId })).child.trustedHostRouteId, "route-a");
  });

  test(`${name} store keeps the first-claim route when the claim could have contacted the provider`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-resume-route-contact-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const { childId } = await store.create(trustedRequest);
    await store.setBinding({ childId, ...routeBinding });
    await store.setStatus({ childId, status: "failed" });

    const claim = await claimResume(store, childId, "route-a");
    await store.markResumeContact({ childId, attemptId: claim.attemptId });
    await assert.rejects(restoreResume(store, childId, claim.attemptId), /unlaunched claim/);
    const held = (await store.read({ childId })).child;
    assert.equal(held.trustedHostRouteId, "route-a",
      "a route bound before a possible contact stays bound");
    assert.equal(held.resumeState.contactPossible, true);
  });
}

test("trusted read-only workspace identity survives a store reload", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-trusted-identity-"));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const request = { parentTaskId: "parent", agentKind: "codex-acp", targetMode: "read-only",
    accessMode: "trusted-full-host", target: "/workspace", projectRoot: "/project",
    trustedWorkspaceIdentity: "123:456", actor: "user", text: "inspect" };
  const created = await store.create(request);
  const reopened = createChildTaskStore({ rootDir });
  assert.equal((await reopened.read({ childId: created.childId })).child.trustedWorkspaceIdentity, "123:456");
  await assert.rejects(store.create({ ...request, trustedWorkspaceIdentity: "invalid" }), /identity is malformed/);
  await assert.rejects(store.create({ ...request, accessMode: undefined }), /identity is malformed/);
});

test("child metadata withholds old inferred Pi, Qwen, Codex and AGY speeds until corrected", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-speed-metadata-"));
  try {
    const store = createChildTaskStore({ rootDir });
    for (const [agentKind, method] of [['pi', 'pi-request-duration-v1'], ['qwen-code', 'qwen-broker-v1'], ['codex-acp', 'codex-request-window-v1'], ['agy', 'agy-step-generation-window-v1']]) {
      const created = await store.create({ parentTaskId: agentKind, agentKind,
        targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'inspect' });
      const old = { meanTokensPerSecond: 1147000, medianTokensPerSecond: 1503000, requestCount: 3, source: 'agent-artifact' };
      await store.setStatus({ childId: created.childId, status: 'running', usageSpeed: old });
      assert.equal((await store.read({ childId: created.childId })).child.usageSpeed, undefined);
      assert.equal((await store.list({ parentTaskId: agentKind })).children[0].usageSpeed, undefined);
      const corrected = { meanTokensPerSecond: 50, medianTokensPerSecond: 50, requestCount: 1,
        source: 'agent-artifact', method };
      await store.setStatus({ childId: created.childId, status: 'running', usageSpeed: corrected });
      assert.equal((await store.read({ childId: created.childId })).child.usageSpeed.meanTokensPerSecond, 50);
      assert.equal((await store.list({ parentTaskId: agentKind })).children[0].usageSpeed.method, method);
    }
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("MiniMax Code keeps both of its provider-request measurements", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-mcode-speed-"));
  try {
    const store = createChildTaskStore({ rootDir });
    // The broker measures the provider request from the host on a confined
    // route; the CLI's own record of the same request is the measurement on a
    // trusted-host route. Both are that request's duration, and both are kept.
    for (const method of ['mcode-broker-v1', 'mcode-request-duration-v1']) {
      const created = await store.create({ parentTaskId: `parent-${method}`, agentKind: 'mcode',
        targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'inspect' });
      await store.setStatus({ childId: created.childId, status: 'running',
        usageSpeed: { meanTokensPerSecond: 61, medianTokensPerSecond: 55, requestCount: 44,
          source: 'agent-artifact', method } });
      const child = (await store.read({ childId: created.childId })).child;
      assert.equal(child.usageSpeed.method, method, 'the rate keeps the method that measured it');
      assert.equal(child.usageSpeed.meanTokensPerSecond, 61);
    }
    // A rate that names a measurement this build does not know is withheld.
    const created = await store.create({ parentTaskId: 'parent-unknown', agentKind: 'mcode',
      targetMode: 'read-only', target: '/workspace', actor: 'user', text: 'inspect' });
    await store.setStatus({ childId: created.childId, status: 'running',
      usageSpeed: { meanTokensPerSecond: 61, medianTokensPerSecond: 55, requestCount: 44,
        source: 'agent-artifact', method: 'mcode-inferred-v1' } });
    assert.equal((await store.read({ childId: created.childId })).child.usageSpeed, undefined);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("OpenCode legacy cost is labeled as an estimate and unknown zero is hidden", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-opencode-cost-"));
  try {
    const store = createChildTaskStore({ rootDir });
    for (const [amount, expected] of [[0, undefined], [0.25, 0.25]]) {
      const created = await store.create({ parentTaskId: `parent-${amount}`, agentKind: "opencode",
        targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
      await store.setStatus({ childId: created.childId, status: "running", usageUsd: amount,
        usageSource: "provider-reported", usageObservedAt: "2026-11-06T00:00:00.000Z" });
      for (const child of [(await store.read({ childId: created.childId })).child,
        (await store.list({ parentTaskId: `parent-${amount}` })).children[0]]) {
        assert.equal(child.usageUsd, expected);
        assert.equal(child.usageSource, expected === undefined ? undefined : "estimated");
      }
    }
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("a newer estimated cost can be revised without losing the session", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-estimated-cost-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
    await store.setStatus({ childId: created.childId, status: "running", usageUsd: 0.4,
      usageSource: "estimated", usageObservedAt: "2026-11-06T00:00:00.000Z" });
    await store.setStatus({ childId: created.childId, status: "running", usageUsd: 0.3,
      usageSource: "estimated", usageObservedAt: "2026-11-06T00:01:00.000Z" });
    assert.equal((await store.read({ childId: created.childId })).child.usageUsd, 0.3);
    await assert.rejects(store.setStatus({ childId: created.childId, status: "running", usageUsd: 0.2,
      usageSource: "estimated", usageObservedAt: "2026-11-06T00:00:00.000Z" }), /cannot decrease/);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("isolated worktree identity and lifecycle survive durable reload as a frozen block", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-child-worktree-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "claude-code",
      targetMode: "isolated-worktree", target: "/workspace", actor: "user", text: "write" });
    const worktree = { sourcePath: "/source/repository", sourceBranch: "main",
      baseHead: "a".repeat(40), branch: `acp/child/${created.childId}`,
      path: path.join(rootDir, "worktrees", created.childId), lifecycleState: "created",
      cleanupEligible: false, proofKind: "owner-panel-selection" };
    await store.setWorktree({ childId: created.childId, ...worktree });
    await store.setWorktreeState({ childId: created.childId, lifecycleState: "active" });
    const written = (await store.read({ childId: created.childId })).child;
    assert.deepEqual(written.worktree, { ...worktree, lifecycleState: "active" });
    assert.equal(Object.isFrozen(written.worktree), true);

    const reopened = createChildTaskStore({ rootDir });
    const reloaded = (await reopened.read({ childId: created.childId })).child;
    assert.deepEqual(reloaded.worktree, written.worktree);
    assert.equal(Object.isFrozen(reloaded.worktree), true);
    assert.deepEqual((await reopened.list({ parentTaskId: "parent" })).children[0].worktree,
      written.worktree);
    await assert.rejects(store.setWorktreeState({ childId: created.childId,
      lifecycleState: "cleanup-eligible", cleanupEligible: true }), /explicit owner action/);
    await store.setWorktreeState({ childId: created.childId,
      lifecycleState: "cleanup-eligible", cleanupEligible: true, ownerAuthorized: true });
    assert.equal((await store.read({ childId: created.childId })).child.worktree.cleanupEligible, true);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("a malformed durable worktree block makes the record invalid instead of being dropped or repaired", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-child-worktree-invalid-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "claude-code",
      targetMode: "isolated-worktree", target: "/workspace", actor: "user", text: "write" });
    const file = path.join(rootDir, "children", `${created.childId}.json`);
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    record.worktree = { sourcePath: "/source/repository", sourceBranch: "main",
      baseHead: "not-a-commit", branch: `acp/child/${created.childId}`,
      path: path.join(rootDir, "worktrees", created.childId), lifecycleState: "created",
      cleanupEligible: false, proofKind: "owner-panel-selection" };
    await fs.writeFile(file, `${JSON.stringify(record)}\n`);

    const reopened = createChildTaskStore({ rootDir });
    await assert.rejects(reopened.read({ childId: created.childId }), (error) => {
      assert.equal(error.code, "STORE_CORRUPT");
      assert.match(error.message, /baseHead is malformed/);
      return true;
    });
    const after = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(after.worktree.baseHead, "not-a-commit");
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("purpose labels and linked replacement ancestry survive list and read", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-child-label-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const prior = await store.create({ parentTaskId: "parent", agentKind: "pi",
      targetMode: "read-only", target: "/workspace", label: "Review provider catalog",
      actor: "codex", text: "Inspect the catalog" });
    const replacement = await store.create({ parentTaskId: "parent", agentKind: "pi",
      targetMode: "read-only", target: "/workspace", label: "Review provider catalog",
      reopenedFromChildId: prior.childId, actor: "codex", text: "Continue the review" });
    const listed = (await store.list({ parentTaskId: "parent" })).children
      .find((child) => child.childId === replacement.childId);
    assert.equal(listed.label, "Review provider catalog");
    assert.equal(listed.reopenedFromChildId, prior.childId);
    const read = (await createChildTaskStore({ rootDir }).read({ childId: replacement.childId })).child;
    assert.equal(read.label, "Review provider catalog");
    assert.equal(read.reopenedFromChildId, prior.childId);
    await assert.rejects(store.create({ parentTaskId: "parent", agentKind: "pi",
      targetMode: "read-only", target: "/workspace", label: "bad\nlabel",
      actor: "codex", text: "no" }), /single-line/);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("Grok's verified initialize model state persists without accepting that provenance for another agent", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-grok-config-binding-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const grok = await store.create({ parentTaskId: "parent", agentKind: "grok-build",
      targetMode: "read-only", target: "/workspace", actor: "codex", text: "first" });
    const other = await store.create({ parentTaskId: "parent", agentKind: "opencode",
      targetMode: "read-only", target: "/workspace", actor: "codex", text: "first" });
    const binding = { sessionId: "session", connectionId: "connection",
      provider: "grok-build", model: "grok-4.7", observedModelId: "grok-4.7",
      observedEffortId: "high", observedConfigSource: "grok-initialize-model-state",
      observedConfigAt: new Date().toISOString() };
    await store.setBinding({ childId: grok.childId, ...binding });
    const read = (await store.read({ childId: grok.childId })).child;
    assert.equal(read.binding.observedConfigSource, "grok-initialize-model-state");
    await assert.rejects(store.setBinding({ childId: other.childId, ...binding }),
      /observed config needs ACP echo provenance/);
    const reopened = createChildTaskStore({ rootDir });
    assert.equal((await reopened.read({ childId: grok.childId })).child.binding.observedModelId,
      "grok-4.7");
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("only AGY provider-default sessions may persist a model-only echo", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-model-only-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const create = (agentKind, effortId) => store.create({ parentTaskId: "parent", agentKind,
      targetMode: "read-only", target: "/workspace", actor: "codex", text: "first",
      modelId: "model", effortId, catalogRevision: "a".repeat(64), runtimeRevision: "b".repeat(64) });
    const agy = await create("agy", "default"), wrongEffort = await create("agy", "high"), other = await create("opencode", "default");
    const binding = { sessionId: "session", connectionId: "connection", provider: "agy", model: "model",
      observedModelId: "model", observedConfigSource: "acp-session-config-echo:model-only", observedConfigAt: new Date().toISOString() };
    await store.setBinding({ childId: agy.childId, ...binding });
    const reopened = createChildTaskStore({ rootDir });
    const persisted = (await reopened.read({ childId: agy.childId })).child.binding;
    assert.equal(persisted.observedModelId, "model");
    assert.equal(Object.hasOwn(persisted, "observedEffortId"), false);
    await assert.rejects(store.setBinding({ childId: wrongEffort.childId, ...binding }), /observedEffortId/);
    await assert.rejects(store.setBinding({ childId: other.childId, ...binding }), /observedEffortId/);
  } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
});

test("local prompt write evidence stays on the exact message and survives readback", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-write-evidence-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "claude-code",
      targetMode: "read-only", target: "/workspace", actor: "codex", text: "first",
      originTurnId: "turn-first" });
    const other = await store.create({ parentTaskId: "other", agentKind: "claude-code",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "other" });
    assert.deepEqual((await store.list({ parentTaskId: "parent" })).children.map((child) => child.childId),
      [created.childId]);
    await store.recordActivity({ childId: created.childId, messageId: created.messageId,
      stage: "adapter-invoked" });
    const observedAt = new Date().toISOString();
    await store.recordActivity({ childId: created.childId, messageId: created.messageId,
      stage: "local-write-complete", transportRequestId: 7, transportObservedAt: observedAt });
    assert.equal((await store.recordActivity({ childId: created.childId, messageId: created.messageId,
      stage: "local-write-complete", transportRequestId: 7, transportObservedAt: observedAt })).deduplicated, true);
    await assert.rejects(store.recordActivity({ childId: created.childId, messageId: created.messageId,
      stage: "local-write-complete", transportRequestId: 8, transportObservedAt: observedAt }),
    /conflicting local write/);
    await store.recordActivity({ childId: created.childId, messageId: created.messageId,
      stage: "response-observed" });
    await store.setStatus({ childId: created.childId, status: "running", messageId: created.messageId,
      activityStage: "complete" });
    const followUp = "m_followup";
    await store.appendMessage({ childId: created.childId, messageId: followUp,
      actor: "user", text: "second", sourceTurnId: "turn-second" });
    await store.recordActivity({ childId: created.childId, messageId: followUp, stage: "adapter-invoked" });
    const timedOutAt = new Date().toISOString();
    await store.recordActivity({ childId: created.childId, messageId: followUp,
      stage: "local-write-unconfirmed", transportObservedAt: timedOutAt,
      transportResult: "callback-timeout" });
    const read = (await store.read({ childId: created.childId })).child;
    const write = read.activity.find((event) => event.stage === "local-write-complete");
    assert.deepEqual({ messageId: write.messageId, requestId: write.transportRequestId,
      observedAt: write.transportObservedAt, method: write.method },
    { messageId: created.messageId, requestId: 7, observedAt, method: "session/prompt" });
    assert.deepEqual(read.activity.find((event) => event.messageId === followUp &&
      event.stage === "local-write-unconfirmed")?.transportResult, "callback-timeout");
    const listed = (await store.list({ parentTaskId: "parent" })).children;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].childId, created.childId);
    assert.equal(listed[0].lastActivity.stage, "local-write-unconfirmed");
    assert.equal(listed[0].originTurnId, "turn-first");
    assert.deepEqual(listed[0].turnIds, ["turn-first", "turn-second"]);
    assert.ok(Number.isFinite(Date.parse(listed[0].createdAt)));
    assert.deepEqual((await store.list({ parentTaskId: "other" })).children.map((child) => child.childId),
      [other.childId]);
    const reopened = createChildTaskStore({ rootDir });
    assert.deepEqual((await reopened.list({ parentTaskId: "parent" })).children.map((child) => child.childId),
      [created.childId]);
    assert.deepEqual((await reopened.list({ parentTaskId: "parent" })).children[0].turnIds,
      ["turn-first", "turn-second"]);
    await assert.rejects(store.recordActivity({ childId: created.childId, messageId: followUp,
      stage: "local-write-complete", transportRequestId: 8 }), /local write requires/);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("a valid legacy record above 16 MiB does not block another task list or active saves", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-large-record-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const large = await store.create({ parentTaskId: "large", agentKind: "claude-code",
      targetMode: "read-only", target: "/workspace", actor: "codex", text: "first" });
    const small = await store.create({ parentTaskId: "small", agentKind: "claude-code",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "small" });
    const file = path.join(rootDir, "children", `${large.childId}.json`);
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    const createdAt = new Date().toISOString();
    const text = "x".repeat(64 * 1024);
    for (let i = 0; i < 260; i++) {
      record.messages.push({ messageId: `m_bulk_${i}`, actor: "agent", text, createdAt });
    }
    await fs.writeFile(file, `${JSON.stringify(record)}\n`);
    assert.ok((await fs.stat(file)).size > 16 * 1024 * 1024);

    const reopened = createChildTaskStore({ rootDir });
    assert.deepEqual((await reopened.list({ parentTaskId: "small" })).children.map((child) => child.childId),
      [small.childId]);
    await reopened.appendMessage({ childId: large.childId, messageId: "m_after_large",
      actor: "user", text: "still writable" });
    assert.equal((await reopened.read({ childId: large.childId })).child.messages.at(-1).text,
      "still writable");
    assert.deepEqual((await reopened.list({ parentTaskId: "large" })).children.map((child) => child.childId),
      [large.childId]);
    assert.deepEqual((await reopened.list({ parentTaskId: "small" })).children.map((child) => child.childId),
      [small.childId]);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("the request duration is measured from the prompt to the agent's reply", () => {
  const at = (seconds) => new Date(Date.UTC(2026, 10, 10, 12, 0, seconds)).toISOString();
  const messages = [
    { messageId: "m_1", actor: "codex", createdAt: at(0) },
    { messageId: "m_2", actor: "agent", createdAt: at(30) },
    { messageId: "m_3", actor: "codex", createdAt: at(40) },
    { messageId: "m_4", actor: "agent", createdAt: at(100) },
  ];
  const activity = [
    { messageId: "m_1", stage: "recorded", at: at(0) },
    { messageId: "m_1", stage: "adapter-invoked", at: at(5) },
    { messageId: "m_1", stage: "local-write-complete", at: at(6) },
    { messageId: "m_3", stage: "recorded", at: at(40) },
    { messageId: "m_3", stage: "local-write-complete", at: at(52) },
  ];
  const timing = requestTiming(messages, activity);
  assert.equal(timing.requestCount, 2, "one reply answers one request");
  assert.equal(timing.meanTotalMs, 45_000, "the mean runs over both requests");
  assert.equal(timing.medianTotalMs, 45_000);
  assert.equal(timing.lastTotalMs, 60_000, "the last request is the one that finished last");
  assert.equal(timing.lastQueueWaitMs, 12_000, "the host's own wait runs to the local write");
  assert.equal(timing.lastSolveMs, 48_000, "the agent's work runs from the local write to the reply");
  assert.equal(timing.meanQueueWaitMs, 9_000, "the mean host wait runs over the split requests");
  assert.equal(timing.queueWaitCount, 2);
  assert.equal(timing.observedAt, at(100));
  // The request's own start and end: the prompt the host sent and the reply
  // the agent returned, not the session's first and last message.
  assert.equal(timing.lastStartedAt, at(40), "the last request starts at its own prompt");
  assert.equal(timing.lastEndedAt, at(100), "the last request ends at its own reply");
  // A prompt with no reply yet is a request in flight, not a measured one.
  const running = requestTiming([...messages, { messageId: "m_5", actor: "codex", createdAt: at(110) }], activity);
  assert.equal(running.requestCount, 2, "an unanswered request is not counted");
  assert.equal(running.lastTotalMs, 60_000);
  // A request with no local write evidence keeps its total and reports no
  // split rather than a guessed one.
  const withoutSplit = requestTiming([{ messageId: "m_6", actor: "codex", createdAt: at(0) },
    { messageId: "m_7", actor: "agent", createdAt: at(20) }], []);
  assert.equal(withoutSplit.requestCount, 1);
  assert.equal(withoutSplit.lastTotalMs, 20_000);
  assert.equal(withoutSplit.lastQueueWaitMs, null);
  assert.equal(withoutSplit.lastSolveMs, null);
  assert.equal(withoutSplit.meanQueueWaitMs, null);
  // A child that has never been answered has no request duration at all.
  assert.equal(requestTiming([{ messageId: "m_8", actor: "codex", createdAt: at(0) }], []), null);
  assert.equal(requestTiming([], []), null);

  // A prompt that failed without a reply must never absorb a later reply.
  // That is the recovery case: the turn fails, the session is reopened, and
  // the queued follow-up is delivered and answered. The reply belongs to the
  // follow-up, so the failed turn is not a completed request at all.
  const recovery = requestTiming([
    { messageId: "m_10", actor: "codex", createdAt: at(0) },
    { messageId: "m_11", actor: "codex", createdAt: at(60) },
    { messageId: "m_12", actor: "agent", createdAt: at(90) },
  ], [
    { messageId: "m_10", stage: "recorded", at: at(0) },
    { messageId: "m_10", stage: "adapter-invoked", at: at(2) },
    { messageId: "m_10", stage: "local-write-complete", at: at(3) },
    { messageId: "m_10", stage: "failed-unconfirmed", at: at(30) },
    { messageId: "m_11", stage: "recorded", at: at(60) },
    { messageId: "m_11", stage: "local-write-complete", at: at(65) },
    { messageId: "m_11", stage: "response-observed", at: at(90) },
    { messageId: "m_11", stage: "complete", at: at(90) },
  ]);
  assert.equal(recovery.requestCount, 1, "the failed turn is not a completed request");
  assert.equal(recovery.lastTotalMs, 30_000, "the reply belongs to the follow-up, not to the failed turn");
  assert.equal(recovery.lastQueueWaitMs, 5_000, "the follow-up's own local write splits its wait");
  assert.equal(recovery.lastSolveMs, 25_000);

  // A steer was folded into a live turn. It is not a request of its own, so
  // it never absorbs the turn's reply.
  const steered = requestTiming([
    { messageId: "m_20", actor: "codex", createdAt: at(0) },
    { messageId: "m_21", actor: "codex", createdAt: at(10) },
    { messageId: "m_22", actor: "agent", createdAt: at(40) },
  ], [
    { messageId: "m_20", stage: "recorded", at: at(0) },
    { messageId: "m_20", stage: "local-write-complete", at: at(4) },
    { messageId: "m_20", stage: "response-observed", at: at(40) },
    { messageId: "m_20", stage: "complete", at: at(40) },
    { messageId: "m_21", stage: "recorded", at: at(10) },
    { messageId: "m_21", stage: "steered", at: at(11) },
  ]);
  assert.equal(steered.requestCount, 1, "the steer is not a second request");
  assert.equal(steered.lastTotalMs, 40_000, "the turn's reply answers the turn, not the steer");

  // A prompt whose write was denied never left the host, so it is not a
  // request and it never absorbs a reply.
  const denied = requestTiming([
    { messageId: "m_30", actor: "codex", createdAt: at(0) },
    { messageId: "m_31", actor: "agent", createdAt: at(20) },
  ], [{ messageId: "m_30", stage: "recorded", at: at(0) },
    { messageId: "m_30", stage: "write-denied", at: at(1) }]);
  assert.equal(denied, null, "a denied write never left the host");
});

for (const [name, createStore] of [["legacy", createChildTaskStore], ["journal", createJournalChildTaskStore]]) {
  test(`${name} store publishes the request durations of a child`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-request-timing-store-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
    // A prompt with no reply is a request in flight, so it has no duration.
    assert.equal((await store.read({ childId: created.childId })).child.requestTiming, undefined);
    await store.appendMessage({ childId: created.childId, messageId: "m_reply",
      actor: "agent", text: "answer" });
    const child = (await store.read({ childId: created.childId })).child;
    assert.equal(child.requestTiming.requestCount, 1, "the answered request is measured");
    assert.ok(child.requestTiming.lastTotalMs >= 0);
    assert.equal((await store.list({ parentTaskId: "parent" })).children[0].requestTiming.requestCount, 1,
      "the list carries the same measurement");
  });
}

test("the context report is the agent's own value with its route's meaning", () => {
  // The agent reports two numbers of its own, and the first one means
  // something different on every route. It is never a context occupancy, so
  // the derivation never divides it by the window.
  const reported = contextWindow({ agentKind: "claude-code",
    usageTokens: { agentReportedTokens: 119_652, agentReportedWindowTokens: 1_000_000,
      observedAt: "2026-11-08T10:00:00.000Z" } });
  assert.equal(reported.reportedTokens, 119_652, "the reported value is the agent's own number");
  assert.equal(reported.reportedWindowTokens, 1_000_000, "the window is the agent's own number");
  assert.equal(reported.reportedMeaning, "turn-total", "Claude Code reports a turn total");
  assert.equal(reported.occupancyKnown, false, "no route's reported value is an occupancy");
  assert.equal(reported.ratio, null, "a reported value is never divided by the window");
  assert.equal(reported.source, "agent-reported");
  assert.equal(reported.observedAt, "2026-11-08T10:00:00.000Z");

  // Codex ACP reports the last request total, and AGY a context delta that
  // resets on compaction. Neither is an occupancy either.
  assert.equal(contextWindow({ agentKind: "codex-acp",
    usageTokens: { agentReportedTokens: 63_955, agentReportedWindowTokens: 258_400 } }).reportedMeaning,
  "last-request-total");
  assert.equal(contextWindow({ agentKind: "agy",
    usageTokens: { agentReportedTokens: 4_096, agentReportedWindowTokens: 1_048_576 } }).reportedMeaning,
  "context-delta");
  assert.equal(contextWindow({ agentKind: "opencode",
    usageTokens: { agentReportedTokens: 4_096, agentReportedWindowTokens: 131_072 } }).reportedMeaning,
  "session-token-count");

  // Pi's reported value is its cumulative session count. Dividing it by the
  // window renders as more than a thousand percent, so no share is derived.
  const pi = contextWindow({ agentKind: "pi",
    usageTokens: { agentReportedTokens: 14_417_882, agentReportedWindowTokens: 1_048_576 } });
  assert.equal(pi.reportedTokens, 14_417_882);
  assert.equal(pi.reportedMeaning, "agent-defined");
  assert.equal(pi.ratio, null, "a cumulative session count is not a share of the context");

  // A reported value without a window keeps the side the agent did name.
  const filledOnly = contextWindow({ agentKind: "claude-code",
    usageTokens: { agentReportedTokens: 4_096, agentReportedWindowTokens: null } });
  assert.equal(filledOnly.reportedTokens, 4_096);
  assert.equal(filledOnly.reportedWindowTokens, null);
  assert.equal(filledOnly.ratio, null);
  // A window of zero is not a window.
  assert.equal(contextWindow({ agentKind: "claude-code",
    usageTokens: { agentReportedTokens: 10, agentReportedWindowTokens: 0 } }).reportedWindowTokens, null);
  // An agent that reported neither side has no context report at all.
  assert.equal(contextWindow({ usageTokens: { inputTokens: 10 } }), null);
  assert.equal(contextWindow({}), null);
  assert.equal(contextWindow(undefined), null);
  const estimated = contextWindow({ agentKind: "deepseek", usageSpeed: { lastRequestTokens: 42,
    observedAt: "2026-11-08T10:00:00.000Z" } });
  assert.equal(estimated.estimatedTokens, 42);
  assert.equal(estimated.reportedTokens, null);
  assert.equal(estimated.reportedWindowTokens, null);
  assert.equal(estimated.occupancyKnown, false);
  assert.equal(estimated.ratio, null);
  assert.equal(estimated.source, "host-estimate");
  assert.equal(estimated.observedAt, "2026-11-08T10:00:00.000Z");
});

for (const [name, createStore] of [["legacy", createChildTaskStore], ["journal", createJournalChildTaskStore]]) {
  test(`${name} store publishes the context window of a child`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-context-window-store-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "claude-code",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
    // A child that reported no context has no context window.
    assert.equal((await store.read({ childId: created.childId })).child.contextWindow, undefined);
    await store.setStatus({ childId: created.childId, status: "running",
      usageTokens: { agentReportedTokens: 315_858, agentReportedWindowTokens: 1_000_000,
        source: "acp-usage-update", observedAt: "2026-11-08T10:00:00.000Z" } });
    const child = (await store.read({ childId: created.childId })).child;
    assert.equal(child.contextWindow.reportedTokens, 315_858);
    assert.equal(child.contextWindow.reportedWindowTokens, 1_000_000);
    assert.equal(child.contextWindow.reportedMeaning, "turn-total");
    assert.equal(child.contextWindow.ratio, null, "the store never derives a share of the window");
    assert.equal(child.contextWindow.source, "agent-reported");
    const listed = (await store.list({ parentTaskId: "parent" })).children[0];
    assert.equal(listed.contextWindow.reportedTokens, 315_858, "the list carries the same context report");
  });
}

test("the live measurement lives beside the settled one and never replaces it", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-live-usage-store-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const created = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "inspect" });
    await store.setStatus({ childId: created.childId, status: "running",
      usageTokens: { inputTokens: 10, outputTokens: 200, source: "agent-artifact",
        observedAt: "2026-11-08T10:00:00.000Z" } });
    // A partial measurement is stored beside the settled one.
    await store.setUsageLive({ childId: created.childId, usageLive: {
      tokens: { inputTokens: 10, outputTokens: 100, source: "agent-artifact",
        observedAt: "2026-11-08T10:00:05.000Z" },
      speed: { meanTokensPerSecond: 50, medianTokensPerSecond: 50, requestCount: 1,
        source: "agent-artifact", observedAt: "2026-11-08T10:00:05.000Z" },
      observedAt: "2026-11-08T10:00:05.000Z" } });
    let child = (await store.read({ childId: created.childId })).child;
    assert.equal(child.usageTokens.outputTokens, 200, "the settled measurement is untouched");
    assert.equal(child.usageLive.tokens.outputTokens, 100);
    assert.equal(child.usageLive.speed.meanTokensPerSecond, 50);
    assert.equal(child.usageLive.observedAt, "2026-11-08T10:00:05.000Z");
    assert.equal((await store.list({ parentTaskId: "parent" })).children[0].usageLive.tokens.outputTokens, 100);
    // A settled child has no turn in flight, so it refuses a live sample.
    await store.setStatus({ childId: created.childId, status: "succeeded" });
    await assert.rejects(store.setUsageLive({ childId: created.childId, usageLive: {
      tokens: { outputTokens: 1, source: "agent-artifact" } } }),
      /settled child task cannot take a live usage sample/);
    // Clearing the live record leaves the settled measurement in place.
    await store.setUsageLive({ childId: created.childId, usageLive: null });
    child = (await store.read({ childId: created.childId })).child;
    assert.equal(child.usageLive, undefined);
    assert.equal(child.usageTokens.outputTokens, 200);
    // A live record with no measurement is not evidence and is refused.
    await assert.rejects(store.setUsageLive({ childId: created.childId, usageLive: { observedAt: null } }),
      /must carry a token or a rate measurement/);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

for (const [name, createStore] of [["legacy", createChildTaskStore], ["journal", createJournalChildTaskStore]]) {
  test(`${name} store persists assignmentSummary for resume reuse`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-assignment-summary-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const longFirstLine = "x".repeat(200);
    const created = await store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: longFirstLine + "\nsecond",
      assignmentSummary: longFirstLine });
    const read = await store.read({ childId: created.childId });
    assert.equal(read.child.assignmentSummary, longFirstLine);
    await assert.rejects(store.create({ parentTaskId: "parent", agentKind: "muse",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "work",
      assignmentSummary: "   " }), /assignmentSummary is malformed/);
  });

  test(`${name} store preserves durable resumed state across later interrupted attempts and bound successors`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-durable-resume-"));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const binding = { sessionId: "sess-1", connectionId: "conn-1", provider: "codex-acp", model: "test-model" };

    const plain = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "initial" });
    await store.setBinding({ childId: plain.childId, ...binding });
    await store.setStatus({ childId: plain.childId, status: "failed" });
    const firstFail = await store.claimResume({ childId: plain.childId, parentTaskId: "parent",
      expectedBinding: binding, sessionHomeChildId: plain.childId, actor: "user", text: "" });
    const plainClaimed = (await store.read({ childId: plain.childId })).child;
    await store.restorePrelaunchResume({ childId: plain.childId, attemptId: firstFail.attemptId,
      expectedBinding: binding, expectedHistoryHead: plainClaimed.historyHead });
    assert.equal(hasDurableResume((await store.read({ childId: plain.childId })).child), false);

    const reopened = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "reopen me" });
    await store.setBinding({ childId: reopened.childId, ...binding, sessionId: "sess-2" });
    await store.setStatus({ childId: reopened.childId, status: "failed" });
    const okAttempt = await store.claimResume({ childId: reopened.childId, parentTaskId: "parent",
      expectedBinding: { ...binding, sessionId: "sess-2" }, sessionHomeChildId: reopened.childId, actor: "user", text: "" });
    await store.markResumeContact({ childId: reopened.childId, attemptId: okAttempt.attemptId });
    await store.setBinding({ childId: reopened.childId, ...binding, sessionId: "sess-2",
      connectionId: "conn-2", resumeAttemptId: okAttempt.attemptId });
    await store.setStatus({ childId: reopened.childId, status: "running" });
    await store.markResumeOpen({ childId: reopened.childId, attemptId: okAttempt.attemptId });
    await store.setStatus({ childId: reopened.childId, status: "succeeded" });
    const interruptedRetry = await store.claimResume({ childId: reopened.childId, parentTaskId: "parent",
      expectedBinding: { ...binding, sessionId: "sess-2", connectionId: "conn-2" },
      sessionHomeChildId: reopened.childId, actor: "user", text: "" });
    const reopenedClaimed = (await store.read({ childId: reopened.childId })).child;
    await store.restorePrelaunchResume({ childId: reopened.childId, attemptId: interruptedRetry.attemptId,
      expectedBinding: { ...binding, sessionId: "sess-2", connectionId: "conn-2" },
      expectedHistoryHead: reopenedClaimed.historyHead });

    const unboundSuccessor = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", resumedFromChildId: plain.childId,
      sessionHomeChildId: plain.childId, actor: "user", text: "failed successor" });
    await store.setStatus({ childId: unboundSuccessor.childId, status: "failed" });

    const boundSuccessorSource = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", actor: "user", text: "bound source" });
    await store.setStatus({ childId: boundSuccessorSource.childId, status: "failed" });
    const boundSuccessor = await store.create({ parentTaskId: "parent", agentKind: "codex-acp",
      targetMode: "read-only", target: "/workspace", resumedFromChildId: boundSuccessorSource.childId,
      sessionHomeChildId: boundSuccessorSource.childId, actor: "user", text: "bound successor" });
    await store.setBinding({ childId: boundSuccessor.childId, ...binding, sessionId: "sess-3" });
    await store.setStatus({ childId: boundSuccessor.childId, status: "succeeded" });

    const listed = await createStore({ rootDir }).list({ parentTaskId: "parent" });
    const byId = new Map(listed.children.map(child => [child.childId, child]));
    assert.equal(byId.get(plain.childId).resumed, undefined);
    assert.equal(byId.get(reopened.childId).resumed, true);
    assert.equal(byId.get(unboundSuccessor.childId).resumed, undefined);
    assert.equal(byId.get(boundSuccessor.childId).resumed, true);
    assert.equal((await createStore({ rootDir }).read({ childId: reopened.childId })).child.resumed, true);
    assert.equal((await createStore({ rootDir }).read({ childId: boundSuccessor.childId })).child.resumed, true);
    assert.equal((await createStore({ rootDir }).read({ childId: unboundSuccessor.childId })).child.resumed, undefined);
  });

  test(`${name} store attributes resumeTurnIds strictly to completed resumes without guessing legacy or failed attempts`, async t => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `acp-resume-turn-${name}-`));
    t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
    const store = createStore({ rootDir });
    const binding = { sessionId: "sess-r1", connectionId: "conn-r1", provider: "codex-acp", model: "test-model" };

    const child = await store.create({
      parentTaskId: "parent",
      agentKind: "claude",
      targetMode: "read-only",
      target: "/workspace",
      label: "Tracked session",
      actor: "user",
      text: "initial prompt",
      originTurnId: "turn-create",
    });
    await store.setBinding({ childId: child.childId, ...binding });
    await store.recordActivity({ childId: child.childId, messageId: child.messageId, stage: "complete" });
    await store.setStatus({ childId: child.childId, status: "succeeded" });

    const prelaunch = await store.claimResume({
      childId: child.childId,
      parentTaskId: "parent",
      expectedBinding: binding,
      sessionHomeChildId: child.childId,
      actor: "user",
      text: "",
      sourceTurnId: "turn-prelaunch-fail",
    });
    await store.restorePrelaunchResume({
      childId: child.childId,
      attemptId: prelaunch.attemptId,
      expectedBinding: binding,
      expectedHistoryHead: (await store.read({ childId: child.childId })).child.historyHead,
    });
    assert.equal((await store.read({ childId: child.childId })).child.resumeTurnIds, undefined);

    const failedAttempt = await store.claimResume({
      childId: child.childId,
      parentTaskId: "parent",
      expectedBinding: binding,
      sessionHomeChildId: child.childId,
      actor: "user",
      text: "",
      sourceTurnId: "turn-bind-fail",
    });
    await store.setBinding({
      childId: child.childId,
      ...binding,
      connectionId: "conn-r2",
      resumeAttemptId: failedAttempt.attemptId,
    });
    assert.equal((await store.read({ childId: child.childId })).child.resumeTurnIds, undefined, "pending bound resume is not yet open");
    await store.setStatus({ childId: child.childId, status: "failed" });
    const afterFailed = await store.read({ childId: child.childId });
    assert.equal(afterFailed.child.resumed, undefined);
    assert.equal(afterFailed.child.resumeTurnIds, undefined);

    const promptFreeAttempt = await store.claimResume({
      childId: child.childId,
      parentTaskId: "parent",
      expectedBinding: { ...binding, connectionId: "conn-r2" },
      sessionHomeChildId: child.childId,
      actor: "user",
      text: "",
      sourceTurnId: "turn-resume-1",
    });
    await store.setBinding({
      childId: child.childId,
      ...binding,
      connectionId: "conn-r3",
      resumeAttemptId: promptFreeAttempt.attemptId,
    });
    await store.setStatus({ childId: child.childId, status: "running" });
    await assert.rejects(
      store.markResumeOpen({ childId: child.childId, attemptId: promptFreeAttempt.attemptId, sourceTurnId: "turn-wrong" }),
      /resumed turn does not match/,
    );
    await store.markResumeOpen({ childId: child.childId, attemptId: promptFreeAttempt.attemptId });

    const followUp = await store.appendMessage({
      childId: child.childId,
      messageId: "msg-followup-1",
      actor: "user",
      text: "follow-up work",
      sourceTurnId: "turn-followup",
    });
    assert.ok(followUp.messageId);
    await store.recordActivity({ childId: child.childId, messageId: "msg-followup-1", stage: "complete" });
    await store.setStatus({ childId: child.childId, status: "succeeded" });

    const reloaded = createStore({ rootDir });
    const summaryAfterFirst = (await reloaded.list({ parentTaskId: "parent" })).children.find((item) => item.childId === child.childId);
    assert.equal(summaryAfterFirst.resumed, true);
    assert.deepEqual(summaryAfterFirst.resumeTurnIds, ["turn-resume-1"]);
    assert.equal(summaryAfterFirst.lastActivity.sourceTurnId, "turn-followup");
    assert.deepEqual((await reloaded.read({ childId: child.childId })).child.resumeTurnIds, ["turn-resume-1"]);

    const promptedAttempt = await reloaded.claimResume({
      childId: child.childId,
      parentTaskId: "parent",
      expectedBinding: { ...binding, connectionId: "conn-r3" },
      sessionHomeChildId: child.childId,
      actor: "codex",
      text: "resume with prompt",
      sourceTurnId: "turn-resume-2",
    });
    await reloaded.setBinding({
      childId: child.childId,
      ...binding,
      connectionId: "conn-r4",
      resumeAttemptId: promptedAttempt.attemptId,
    });
    await reloaded.setStatus({ childId: child.childId, status: "running" });
    const beforeSecondOpen = await reloaded.read({ childId: child.childId });
    assert.deepEqual(beforeSecondOpen.child.resumeTurnIds, ["turn-resume-1"]);
    await reloaded.recordActivity({ childId: child.childId, messageId: promptedAttempt.messageId, stage: "complete" });
    await reloaded.markResumeOpen({
      childId: child.childId,
      attemptId: promptedAttempt.attemptId,
      promptMessageId: promptedAttempt.messageId,
      sourceTurnId: "turn-resume-2",
    });
    const afterSecondOpen = await reloaded.read({ childId: child.childId });
    assert.deepEqual(afterSecondOpen.child.resumeTurnIds, ["turn-resume-1", "turn-resume-2"]);
    assert.equal(afterSecondOpen.child.resumeState.resumedTurnIds, undefined, "no duplicate nested resumedTurnIds array");

    await reloaded.setStatus({ childId: child.childId, status: "failed" });
    const rollbackRetry = await reloaded.claimResume({
      childId: child.childId,
      parentTaskId: "parent",
      expectedBinding: { ...binding, connectionId: "conn-r4" },
      sessionHomeChildId: child.childId,
      actor: "user",
      text: "",
      sourceTurnId: "turn-retry-rollback",
    });
    await reloaded.restorePrelaunchResume({
      childId: child.childId,
      attemptId: rollbackRetry.attemptId,
      expectedBinding: { ...binding, connectionId: "conn-r4" },
      expectedHistoryHead: (await reloaded.read({ childId: child.childId })).child.historyHead,
    });
    const afterRollback = await createStore({ rootDir }).read({ childId: child.childId });
    assert.deepEqual(afterRollback.child.resumeTurnIds, ["turn-resume-1", "turn-resume-2"]);

    const legacy = await reloaded.create({
      parentTaskId: "parent",
      agentKind: "claude",
      targetMode: "read-only",
      target: "/workspace",
      label: "Legacy resumed child",
      actor: "user",
      text: "initial",
      originTurnId: "turn-legacy-create",
    });
    await reloaded.setBinding({ childId: legacy.childId, ...binding, sessionId: "sess-legacy-1" });
    await reloaded.recordActivity({ childId: legacy.childId, messageId: legacy.messageId, stage: "complete" });
    await reloaded.setStatus({ childId: legacy.childId, status: "failed" });
    const legacyAttempt = await reloaded.claimResume({
      childId: legacy.childId,
      parentTaskId: "parent",
      expectedBinding: { ...binding, sessionId: "sess-legacy-1" },
      sessionHomeChildId: legacy.childId,
      actor: "user",
      text: "",
    });
    await reloaded.setBinding({
      childId: legacy.childId,
      ...binding,
      sessionId: "sess-legacy-1",
      connectionId: "conn-legacy-2",
      resumeAttemptId: legacyAttempt.attemptId,
    });
    await reloaded.setStatus({ childId: legacy.childId, status: "running" });
    await reloaded.markResumeOpen({ childId: legacy.childId, attemptId: legacyAttempt.attemptId });
    await reloaded.appendMessage({
      childId: legacy.childId,
      messageId: "msg-legacy-followup",
      actor: "user",
      text: "later follow-up",
      sourceTurnId: "turn-legacy-followup",
    });
    await reloaded.recordActivity({ childId: legacy.childId, messageId: "msg-legacy-followup", stage: "complete" });
    const legacySummary = (await createStore({ rootDir }).list({ parentTaskId: "parent" })).children
      .find((item) => item.childId === legacy.childId);
    assert.equal(legacySummary.resumed, true);
    assert.equal(legacySummary.resumeTurnIds, undefined, "legacy durable resume never guesses from originTurnId or follow-up turns");

    const { validateRecord } = await import("./child-task-store.mjs");
    assert.throws(
      () => validateRecord({ ...afterSecondOpen.child, resumed: undefined, resumeOpened: undefined, resumeState: undefined }),
      /resumeTurnIds is malformed/,
      "unresumed record cannot carry resumeTurnIds",
    );
  });
}

test("a scoped current-checkout proof must carry exactly the plain-directory writer fields", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-scoped-proof-"));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const projectFolder = { schema: "acp-project-folder-v1", projectRoot: "/project", relativePath: "sub",
    rootIdentity: { dev: "1", ino: "2" }, identity: { dev: "3", ino: "4" } };
  const proof = { writerId: "owner-folder-fixture", checkoutPath: "/project/sub", headCommit: null, rootIdentity: "3:4",
    gitEntryIdentity: null, gitEntrySha256: null, gitDirectory: null, gitDirectoryIdentity: null,
    gitCommonDirectory: null, gitCommonIdentity: null, linkedWorktree: false };
  const request = { parentTaskId: "parent", agentKind: "codex-acp", targetMode: "current-branch", target: "/project/sub",
    projectRoot: "/project", projectFolder, currentCheckout: proof, actor: "user", text: "work" };
  assert.ok((await store.create(request)).childId, "the exact proof is accepted");
  await assert.rejects(store.create({ ...request, currentCheckout: { ...proof, extra: "field" } }), /current checkout is malformed/);
  const { gitCommonIdentity: _omitted, ...missing } = proof;
  await assert.rejects(store.create({ ...request, currentCheckout: missing }), /current checkout is malformed/);
});

test("the project folder path limit is 512 bytes and 32 segments in the store", async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-folder-limit-"));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const make = relativePath => ({ parentTaskId: "parent", agentKind: "codex-acp", targetMode: "read-only", target: "/workspace",
    projectRoot: "/project", actor: "user", text: "look",
    projectFolder: { schema: "acp-project-folder-v1", projectRoot: "/project", relativePath,
      rootIdentity: { dev: "1", ino: "2" }, identity: { dev: "3", ino: "4" } } });
  assert.ok((await store.create(make("a".repeat(500)))).childId);
  await assert.rejects(store.create(make("a".repeat(513))), /relative path is malformed/);
  await assert.rejects(store.create(make(Array.from({ length: 33 }, () => "d").join("/"))), /relative path is malformed/);
});
