"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { observePlanApproval, checkPlanApproval, explainPlanApproval } = require("./host-native-origin.js");

function writeDecisionJournal(home, records, { profile = "a".repeat(64), fileMode = 0o600 } = {}) {
  const root = path.join(home, "structured-user-decisions");
  const dir = path.join(root, profile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, "journal.json");
  fs.writeFileSync(file, JSON.stringify({ schema_version: 2, records }), { mode: fileMode });
  fs.chmodSync(file, fileMode);
  return { root, dir, file };
}

function decisionRecord({
  profile = "a".repeat(64),
  threadId,
  turnId,
  callId,
  mode = "approval",
  decisionId = "layout-approval",
  artifactDigest = "sha256:" + createHash("sha256").update("Native layout approval").digest("hex"),
  status = "resolved",
  disposition = "approved",
  answers = ["Approve"],
}) {
  return {
    key: "fixture",
    binding: {
      schema_version: 1,
      namespace: "codex_app",
      tool: "request_user_decision",
      mode,
      profile_id: profile,
      auth_mode: "fixture",
      auth_revision: 1,
      host_id: "fixture-host",
      thread_id: threadId,
      turn_id: turnId,
      call_id: callId,
      decision_id: decisionId,
      version: "1",
      artifact_digest: artifactDigest,
      request_digest: "sha256:" + "b".repeat(64),
    },
    state: { status, disposition, answers, resolved_at_ms: Date.now() },
  };
}

test("a resolved input without a verified answer stays held until the exact response", t => {
  const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
  const threadId = randomUUID(), turnId = randomUUID();
  const scope = { threadId, turnId };
  const notify = (method, params) => observePlanApproval(connection, { method, params });
  const ask = id => observePlanApproval(connection, { method: "item/tool/requestUserInput", id,
    params: { ...scope, itemId: randomUUID(), questions: [{ id: "decision", header: "Approval" }] } });
  const answer = (id, choice) => observePlanApproval(connection, { id,
    result: { answers: { decision: { answers: [choice] } } } }, true);
  const allowed = () => checkPlanApproval(scope, null, { autoApprove: true });
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  t.after(() => notify("turn/completed", { threadId, turn: { id: turnId } }));
  assert.equal(allowed(), true);
  ask(1);
  notify("serverRequest/resolved", { requestId: 2 });
  notify("serverRequest/resolved", { requestId: 1, threadId: randomUUID() });
  assert.equal(explainPlanApproval(scope), "input-pending");
  notify("serverRequest/resolved", { requestId: 1 });
  assert.equal(explainPlanApproval(scope), "input-answer-unverified");
  answer(2, "Approve");
  assert.equal(allowed(), false);
  answer(1, "Approve");
  assert.equal(observePlanApproval.checks.get(threadId)?.turn?.resolvedWithoutAnswer, false);
  assert.equal(allowed(), true);
  ask(3);
  assert.equal(explainPlanApproval(scope), "input-pending");
  notify("serverRequest/resolved", { ...scope, requestId: 3 });
  answer(3, "Decline");
  assert.equal(observePlanApproval.checks.get(threadId)?.turn?.resolvedWithoutAnswer, false);
  assert.equal(allowed(), false);
  assert.equal(explainPlanApproval(scope), "explicit-refusal");
});

test("verified trusted journal resolves a non-ACP approval after serverRequest/resolved while preserving fail-closed boundaries", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-input-resolution-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
  const threadId = randomUUID(), turnId = randomUUID(), callId = "call_" + randomUUID().replace(/-/g, "");
  const scope = { threadId, turnId };
  const notify = (method, params) => observePlanApproval(connection, { method, params });
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  t.after(() => notify("turn/completed", { threadId, turn: { id: turnId } }));

  observePlanApproval(connection, {
    id: 7,
    method: "item/tool/requestUserInput",
    params: {
      ...scope,
      itemId: callId,
      questions: [{
        id: "decision",
        header: "Approval",
        question: "Approve this layout?",
        isOther: false,
        isSecret: false,
        options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })),
      }],
    },
  });

  // Journal alone before serverRequest/resolved never resolves a still-pending request.
  writeDecisionJournal(home, [decisionRecord({ threadId, turnId, callId })]);
  assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(scope, home), "input-pending");

  // Bare serverRequest/resolved without a matching trusted journal stays unverified.
  fs.rmSync(path.join(home, "structured-user-decisions"), { recursive: true, force: true });
  notify("serverRequest/resolved", { requestId: 7 });
  assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");

  // Stale/other call_id, wrong thread/turn, or unresolved status stay unverified.
  for (const wrong of [
    { callId: "other-call" },
    { threadId: randomUUID() },
    { turnId: randomUUID() },
    { status: "pending" },
  ]) {
    writeDecisionJournal(home, [decisionRecord({ threadId, turnId, callId, ...wrong })]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");
  }

  // Untrusted journal permissions or symlink stay unverified.
  const { file, dir } = writeDecisionJournal(home, [decisionRecord({ threadId, turnId, callId })], { fileMode: 0o644 });
  assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");
  const target = path.join(home, "outside-journal.json");
  fs.writeFileSync(target, fs.readFileSync(file), { mode: 0o600 });
  fs.unlinkSync(file);
  fs.symlinkSync(target, file);
  assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");
  fs.unlinkSync(file);
  fs.rmSync(dir, { recursive: true, force: true });

  // Verified positive journal record clears auto-approved follow-ups, but never manual plan approval.
  writeDecisionJournal(home, [decisionRecord({ threadId, turnId, callId })]);
  assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);
  assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);
  assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);
  assert.equal(explainPlanApproval(scope, home), "plan-not-observed");

  // Declines and feedback remain fail-closed explicit refusals.
  for (const [disposition, answers] of [["declined", ["Decline"]], ["feedback", ["Feedback received"]]]) {
    writeDecisionJournal(home, [decisionRecord({ threadId, turnId, callId, disposition, answers })]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "explicit-refusal");
  }
});

test("resolved blocking_input and post-plan approvals obey exact choice and manual-plan boundaries", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-input-resolution-modes-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // 1. blocking_input with offered choice vs feedback/negative choice.
  {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID(), callId = "call_choice";
    const scope = { threadId, turnId };
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));
    observePlanApproval(connection, {
      id: 11,
      method: "item/tool/requestUserInput",
      params: {
        ...scope,
        itemId: callId,
        questions: [{
          id: "decision",
          header: "Input",
          question: "Which session?",
          isOther: false,
          isSecret: false,
          options: ["Reuse session", "Cancel", "Give feedback"].map(label => ({ label })),
        }],
      },
    });
    observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 11 } });
    writeDecisionJournal(home, [decisionRecord({
      threadId, turnId, callId, mode: "blocking_input", disposition: "answered", answers: ["Reuse session"],
    })]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);

    for (const [disposition, answers] of [["answered", ["Cancel"]], ["feedback", ["Feedback received"]]]) {
      writeDecisionJournal(home, [decisionRecord({
        threadId, turnId, callId, mode: "blocking_input", disposition, answers,
      })]);
      assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
      assert.equal(explainPlanApproval(scope, home), "explicit-refusal");
    }
  }

  // 2. Post-plan non-ACP approval clears autoApprove while manual ACP plan approval still requires native response.
  {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID(), callId = "call_post_plan";
    const scope = { threadId, turnId };
    const planText = [
      "ACP round plan:",
      "",
      "- Objective: Verify post-plan boundaries.",
      "- Council this turn: test-agent / test-model / high; Investigator.",
      "- Who gets what, and why: One Investigator verifies post-plan resolution boundaries.",
      "- Access: Read-only, the affected module.",
      "- Bounds: Maximum 1 prompt, 1 concurrent call. Stop after verification; cost is unknown.",
    ].join("\n");
    const planDigest = "sha256:" + createHash("sha256").update(planText).digest("hex");
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));
    observePlanApproval(connection, {
      method: "item/completed",
      params: { ...scope, item: { type: "agentMessage", id: "plan-1", text: planText } },
    });
    assert.equal(explainPlanApproval(scope, home), "approval-not-observed");
    observePlanApproval(connection, {
      id: 12,
      method: "item/tool/requestUserInput",
      params: {
        ...scope,
        itemId: callId,
        questions: [{
          id: "decision",
          header: "Approval",
          question: "Approve?",
          isOther: false,
          isSecret: false,
          options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })),
        }],
      },
    });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-pending");
    observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 12 } });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");

    writeDecisionJournal(home, [decisionRecord({
      threadId, turnId, callId, artifactDigest: "sha256:" + createHash("sha256").update("Separate layout").digest("hex"),
    })]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);
    assert.equal(explainPlanApproval(scope, home), "approval-not-observed");

    // Even matching the exact ACP plan digest without a native UI response never authorizes manual approval,
    // and reports approval-response-pending so manual callers do not repeat an already-answered decision.
    writeDecisionJournal(home, [decisionRecord({ threadId, turnId, callId, artifactDigest: planDigest })]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);
    assert.equal(explainPlanApproval(scope, home), "approval-response-pending");

    // Revising the posted plan retires the earlier pending decision; no stale cross-decision authorization.
    observePlanApproval(connection, {
      method: "item/completed",
      params: { ...scope, item: { type: "agentMessage", id: "plan-2", text: planText + "\n- Revision: updated." } },
    });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);
    assert.equal(explainPlanApproval(scope, home), "explicit-refusal");
  }
});

test("sequential remotely resolved inputs do not trigger inputConflict while preserving replay, refusal, manual and unverified guards", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-seq-input-resolution-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const blockingQuestion = {
    id: "decision",
    header: "Input",
    question: "Which session?",
    isOther: false,
    isSecret: false,
    options: ["Reuse session", "Cancel", "Give feedback"].map(label => ({ label })),
  };
  const approvalQuestion = {
    id: "decision",
    header: "Approval",
    question: "Approve layout?",
    isOther: false,
    isSecret: false,
    options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })),
  };

  // 1. Sequential remotely resolved inputs clear autoApprove without inputConflict,
  // while removing or refusing the earlier journal entry still fails closed.
  {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID();
    const call1 = "call_seq_1", call2 = "call_seq_2";
    const scope = { threadId, turnId };
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));

    observePlanApproval(connection, { id: 7, method: "item/tool/requestUserInput", params: { ...scope, itemId: call1, questions: [blockingQuestion] } });
    observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 7 } });
    const rec1 = decisionRecord({ threadId, turnId, callId: call1, mode: "blocking_input", disposition: "answered", answers: ["Reuse session"] });
    writeDecisionJournal(home, [rec1]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);

    observePlanApproval(connection, { id: 8, method: "item/tool/requestUserInput", params: { ...scope, itemId: call2, questions: [approvalQuestion] } });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-pending");

    observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 8 } });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");

    const rec2 = decisionRecord({ threadId, turnId, callId: call2, mode: "approval", disposition: "approved", answers: ["Approve"] });
    writeDecisionJournal(home, [rec1, rec2]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);

    // Answering question 2 locally must NEVER mask an unverified or refused earlier question 1.
    observePlanApproval(connection, { id: 8, result: { answers: { decision: { answers: ["Approve"] } } } }, true);
    writeDecisionJournal(home, [rec2]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");

    writeDecisionJournal(home, [decisionRecord({
      threadId, turnId, callId: call1, mode: "blocking_input", disposition: "feedback", answers: ["Feedback received"],
    }), rec2]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "explicit-refusal");

    writeDecisionJournal(home, [rec1, rec2]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), true);

    // Late local refusal on retired question 1 still marks explicit-refusal.
    observePlanApproval(connection, { id: 7, result: { answers: { decision: { answers: ["Cancel"] } } } }, true);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "explicit-refusal");
  }

  // 2. Replaying a retired requestId with mismatched payload still triggers inputConflict,
  // and two simultaneously open (unresolved) inputs still trigger inputConflict.
  {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID();
    const scope = { threadId, turnId };
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));
    observePlanApproval(connection, { id: 21, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_r1", questions: [blockingQuestion] } });
    observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 21 } });
    observePlanApproval(connection, { id: 22, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_r2", questions: [approvalQuestion] } });
    observePlanApproval(connection, { id: 21, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_r1_forged", questions: [approvalQuestion] } });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-conflict");
  }
  {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID();
    const scope = { threadId, turnId };
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));
    observePlanApproval(connection, { id: 31, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_open_1", questions: [blockingQuestion] } });
    observePlanApproval(connection, { id: 32, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_open_2", questions: [approvalQuestion] } });
    assert.equal(checkPlanApproval(scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(scope, home), "input-conflict");
  }

  // 3. A verified retired pre-plan approval does not block a later manual ACP plan approval with a local response.
  {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID();
    const scope = { threadId, turnId };
    const planText = [
      "ACP round plan:",
      "",
      "- Objective: Verify manual approval after retired non-ACP approval.",
      "- Council this turn: test-agent / test-model / high; Investigator.",
      "- Who gets what, and why: One Investigator verifies manual plan approval.",
      "- Access: Read-only, the affected module.",
      "- Bounds: Maximum 1 prompt, 1 concurrent call. Stop after verification; cost is unknown.",
    ].join("\n");
    const planDigest = "sha256:" + createHash("sha256").update(planText).digest("hex");
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));

    observePlanApproval(connection, { id: 41, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_layout_pre", questions: [approvalQuestion] } });
    observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 41 } });
    observePlanApproval(connection, { method: "item/completed", params: { ...scope, item: { type: "agentMessage", id: "plan-manual", text: planText } } });
    observePlanApproval(connection, { id: 42, method: "item/tool/requestUserInput", params: { ...scope, itemId: "call_plan_manual", questions: [approvalQuestion] } });
    observePlanApproval(connection, { id: 42, result: { answers: { decision: { answers: ["Approve"] } } } }, true);

    const layoutRec = decisionRecord({ threadId, turnId, callId: "call_layout_pre" });
    const planRec = decisionRecord({ threadId, turnId, callId: "call_plan_manual", artifactDigest: planDigest });
    writeDecisionJournal(home, [planRec]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), false);
    assert.equal(explainPlanApproval(scope, home), "input-answer-unverified");

    writeDecisionJournal(home, [layoutRec, planRec]);
    assert.equal(checkPlanApproval(scope, home, { autoApprove: false }), true);
  }
});

test("a retired remotely resolved approval never blocks a newer verified approval, and never authorizes one itself", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-retired-approval-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const approvalQuestion = {
    id: "decision", header: "Approval", question: "Approve plan?", isOther: false, isSecret: false,
    options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })),
  };
  const choiceQuestion = {
    id: "decision", header: "Input", question: "Which session?", isOther: false, isSecret: false,
    options: ["Reuse session", "Cancel", "Give feedback"].map(label => ({ label })),
  };
  const planBody = [
    "ACP round plan:", "",
    "- Objective: Verify a retired approval.",
    "- Council this turn: test-agent / test-model / high; Investigator.",
    "- Who gets what, and why: One Investigator verifies the retired approval.",
    "- Access: Read-only, the affected module.",
    "- Bounds: Maximum 1 prompt, 1 concurrent call. Stop after verification; cost is unknown.",
  ];
  const digestOf = text => "sha256:" + createHash("sha256").update(text).digest("hex");
  const start = () => {
    const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
    const threadId = randomUUID(), turnId = randomUUID(), scope = { threadId, turnId };
    observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));
    const post = (id, text) => observePlanApproval(connection, { method: "item/completed",
      params: { ...scope, item: { type: "agentMessage", id, text } } });
    const ask = (id, callId, question) => observePlanApproval(connection, { id, method: "item/tool/requestUserInput",
      params: { ...scope, itemId: callId, questions: [question] } });
    const resolve = requestId => observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId } });
    const answer = (id, label) => observePlanApproval(connection, { id, result: { answers: { decision: { answers: [label] } } } }, true);
    return { connection, threadId, turnId, scope, post, ask, resolve, answer };
  };
  const plan1 = planBody.join("\n"), digest1 = digestOf(plan1);
  const record = (turn, callId, extra = {}) => decisionRecord({ threadId: turn.threadId, turnId: turn.turnId, callId,
    artifactDigest: digest1, ...extra });

  // A. A retired remote approval, then a fresh local approval of the same plan.
  {
    const turn = start();
    turn.post("plan-1", plan1);
    turn.ask(1, "call_a1", approvalQuestion);
    turn.resolve(1);
    turn.ask(2, "call_a2", approvalQuestion);
    turn.answer(2, "Approve");
    // The newer approval is judged by its own journal record: unverified, it authorizes nothing.
    writeDecisionJournal(home, [record(turn, "call_a1")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false);
    writeDecisionJournal(home, [record(turn, "call_a1"), record(turn, "call_a2")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), true, "the newer verified approval is not masked");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), true);
    // A late matching response on the retired request restores no authority and blocks nothing.
    turn.answer(1, "Approve");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), true);
    assert.notEqual(explainPlanApproval(turn.scope, home), "approval-response-pending");
    // The retired request's own journal record is still checked: a refused or missing one still holds dispatch.
    writeDecisionJournal(home, [record(turn, "call_a1", { disposition: "declined", answers: ["Decline"] }), record(turn, "call_a2")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), false);
    assert.equal(explainPlanApproval(turn.scope, home), "explicit-refusal");
    writeDecisionJournal(home, [record(turn, "call_a2")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false);
    assert.equal(explainPlanApproval(turn.scope, home), "input-answer-unverified");
  }

  // B. A retired remote approval alone still waits for its response and never authorizes by itself.
  {
    const turn = start();
    turn.post("plan-1", plan1);
    turn.ask(1, "call_b1", approvalQuestion);
    turn.resolve(1);
    turn.ask(2, "call_b2", choiceQuestion);
    writeDecisionJournal(home, [record(turn, "call_b1")]);
    turn.answer(2, "Reuse session");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false, "no manual approval was ever observed");
    assert.equal(explainPlanApproval(turn.scope, home), "approval-response-pending");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), true);
    // Its late positive response ends the wait for the unchanged plan, and still grants nothing manually.
    turn.answer(1, "Approve");
    assert.notEqual(explainPlanApproval(turn.scope, home), "approval-response-pending");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), true);
  }

  // C. A retired remote approval of the earlier plan, then a revised plan and a fresh local approval of it.
  {
    const turn = start();
    turn.post("plan-1", plan1);
    turn.ask(1, "call_c1", approvalQuestion);
    turn.resolve(1);
    turn.ask(2, "call_c2", choiceQuestion);
    turn.answer(2, "Reuse session");
    const plan2 = plan1 + "\n- Revision: updated.", digest2 = digestOf(plan2);
    turn.post("plan-2", plan2);
    writeDecisionJournal(home, [record(turn, "call_c1")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), true, "the superseded approval is not a refusal");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false, "and it never authorizes the revised plan");
    turn.ask(3, "call_c3", approvalQuestion);
    turn.answer(3, "Approve");
    writeDecisionJournal(home, [record(turn, "call_c1"), record(turn, "call_c3", { artifactDigest: digest2 })]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), true);
  }

  // D. A fresh turn: an approval record for the old plan cannot stand in for the revised plan, and a
  // refused superseded decision still holds dispatch. Neither is cached from an earlier verification.
  for (const refused of [false, true]) {
    const turn = start();
    turn.post("plan-1", plan1);
    turn.ask(1, "call_d1", approvalQuestion);
    turn.resolve(1);
    turn.ask(2, "call_d2", choiceQuestion);
    turn.answer(2, "Reuse session");
    const plan2 = plan1 + "\n- Revision: updated.", digest2 = digestOf(plan2);
    turn.post("plan-2", plan2);
    turn.ask(3, "call_d3", approvalQuestion);
    turn.answer(3, "Approve");
    const first = refused ? record(turn, "call_d1", { disposition: "declined", answers: ["Decline"] }) : record(turn, "call_d1");
    writeDecisionJournal(home, [first, record(turn, "call_d3")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false, "an old-plan record is not an approval of the revised plan");
    writeDecisionJournal(home, [first, record(turn, "call_d3", { artifactDigest: digest2 })]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), !refused);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), !refused);
  }

  // E. The positive response of a retired approval can arrive after its plan was revised and the
  // replacement approved, or before the revision. Neither order may turn the superseded approval into
  // a refusal or revoke the newer approval; a genuine decline and an unverified record still hold.
  for (const lateAfterReplacement of [true, false]) {
    const turn = start();
    turn.post("plan-1", plan1);
    turn.ask(1, "call_e1", approvalQuestion);
    turn.resolve(1);
    turn.ask(2, "call_e2", choiceQuestion);
    turn.answer(2, "Reuse session");
    const plan2 = plan1 + "\n- Revision: updated again.", digest2 = digestOf(plan2);
    if (!lateAfterReplacement) turn.answer(1, "Approve");
    turn.post("plan-2", plan2);
    turn.ask(3, "call_e3", approvalQuestion);
    turn.answer(3, "Approve");
    // The superseded approval never authorizes the revised plan by itself. Check that before the
    // replacement is verified: a decision verified once stays verified for its turn.
    writeDecisionJournal(home, [record(turn, "call_e1")]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false);
    writeDecisionJournal(home, [record(turn, "call_e1"), record(turn, "call_e3", { artifactDigest: digest2 })]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), true, "the replacement is approved");
    if (lateAfterReplacement) turn.answer(1, "Approve");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), true,
      "a late positive response does not revoke the replacement approval");
    assert.notEqual(explainPlanApproval(turn.scope, home), "explicit-refusal");
    // Without a verifiable record for the superseded request the turn stays held.
    writeDecisionJournal(home, [record(turn, "call_e3", { artifactDigest: digest2 })]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), false,
      "an unverified superseded response keeps the hold");
  }
  {
    const turn = start();
    turn.post("plan-1", plan1);
    turn.ask(1, "call_e4", approvalQuestion);
    turn.resolve(1);
    turn.ask(2, "call_e5", choiceQuestion);
    turn.answer(2, "Reuse session");
    const plan2 = plan1 + "\n- Revision: updated a third time.", digest2 = digestOf(plan2);
    turn.post("plan-2", plan2);
    turn.ask(3, "call_e6", approvalQuestion);
    turn.answer(3, "Approve");
    turn.answer(1, "Decline");
    writeDecisionJournal(home, [record(turn, "call_e4", { disposition: "declined", answers: ["Decline"] }),
      record(turn, "call_e6", { artifactDigest: digest2 })]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), false, "a genuine late decline still refuses");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), false);
    assert.equal(explainPlanApproval(turn.scope, home), "explicit-refusal");
    // Only a fresh verified approval of the displayed plan clears it.
    turn.ask(4, "call_e7", approvalQuestion);
    turn.answer(4, "Approve");
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: true }), false, "the fresh approval is not verified yet");
    writeDecisionJournal(home, [record(turn, "call_e7", { artifactDigest: digest2 })]);
    assert.equal(checkPlanApproval(turn.scope, home, { autoApprove: false }), true);
  }
});
