const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { observePlanApproval, checkPlanApproval, checkPlanFolderApproval, explainPlanApproval, applyCoreIngressSource } = require("./host-native-origin.js");

const plan = `ACP round plan:

- Objective: Find the cause of a regression.
- Council this turn: test-agent / test-model / high; Investigator.
- Who gets what, and why: One Investigator inspects the changed code; its existing context avoids a second session. No Planner is needed for this focused diagnosis.
- Access: Read-only, the affected module.
- Bounds: Maximum 2 provider prompts, 1 concurrent call. Stop after the evidence-backed finding; cost is unknown.`;

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-plan-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true };
  const source = { sourceThreadId: randomUUID(), sourceTurnId: randomUUID(), sourceHostId: "local", sourceCallId: "send" };
  const notify = (method, params) => observePlanApproval(connection, { method,
    params: { threadId: source.sourceThreadId, turnId: source.sourceTurnId, ...params } });
  notify("turn/started", { turn: { id: source.sourceTurnId, status: "inProgress" } });
  const publish = (text = plan) => notify("item/completed", { item: { type: "agentMessage", id: "plan", text } });
  const ask = (extra = {}, eventId = 7) => observePlanApproval(connection, { id: eventId, method: "item/tool/requestUserInput", params: {
    threadId: source.sourceThreadId, turnId: source.sourceTurnId, itemId: "decision-call",
    questions: [{ id: "decision", header: "Approval", question: "Approve the ACP plan immediately above?",
      isOther: false, isSecret: false, options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })) }],
    ...extra } });
  const answer = (value = "Approve", eventId = 7) => observePlanApproval(connection, { id: eventId,
    result: { answers: { decision: { answers: [value] } } } }, true);
  const profile = "a".repeat(64), root = path.join(home, "structured-user-decisions"), dir = path.join(root, profile);
  const record = { key: "fixture", binding: { schema_version: 1, namespace: "codex_app", tool: "request_user_decision",
    mode: "approval", profile_id: profile, auth_mode: "fixture", auth_revision: 1, host_id: "fixture-host",
    thread_id: source.sourceThreadId, turn_id: source.sourceTurnId, call_id: "decision-call",
    decision_id: "fixture-plan", version: "1", artifact_digest: "sha256:" + createHash("sha256").update(plan).digest("hex"),
    request_digest: "sha256:" + "b".repeat(64) },
    state: { status: "resolved", disposition: "approved", answers: ["Approve"], resolved_at_ms: Date.now() } };
  const journal = () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o700); fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, "journal.json"), JSON.stringify({ schema_version: 2, records: [record] }), { mode: 0o600 });
  };
  const check = (params = source, options) => checkPlanApproval(params, home, options);
  return { source, connection, notify, publish, ask, answer, record, journal, check, dir };
}

test("plan, native approval and matching resolved core decision are all necessary", t => {
  const f = fixture(t);
  assert.equal(f.check({ ...f.source, approved: true }), false);
  f.journal(); assert.equal(f.check(), false, "journal alone is not a native UI response");
  f.ask(); f.answer(); assert.equal(f.check(), false, "approval before the plan is not approval of it");
  f.publish(); assert.equal(f.check(), false);
  f.ask({}, 8); assert.equal(f.check(), false, "pending has no default approval");
  f.answer("Approve", 8); assert.equal(f.check(), true);
  assert.equal(f.check({ ...f.source, sourceThreadId: "another-chat" }), false);
  assert.equal(f.check({ ...f.source, sourceTurnId: "another-turn" }), false);
});

test("an approval prompt offers Main handling and revision while only Approve permits ACP", t => {
  const offeredPlan = plan + "\n- Decision: Approve uses the selected ACP council; Decline means Main handles the task directly; Give feedback means Revise.";
  for (const [answer, expected] of [["Approve", true], ["Decline", false], ["Give feedback", false]]) {
    const f = fixture(t);
    f.publish(offeredPlan);
    f.ask({ questions: [{ id: "decision", header: "Approval",
      question: "Approve to use the ACP council; Decline for Main to work directly; Give feedback to revise the plan.",
      isOther: false, isSecret: false,
      options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })) }] });
    f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(offeredPlan).digest("hex");
    f.journal();
    f.answer(answer);
    assert.equal(f.check(), expected, answer + " must retain its existing ACP authorization meaning");
  }
});

test("feedback holds dispatch until the revised plan receives its own approval", t => {
  const f = fixture(t);
  f.publish(); f.ask(); f.answer("Give feedback");
  assert.equal(f.check(), false);
  const revised = plan + "\n- Owner revision: Inspect the failure before changing files.";
  f.publish(revised);
  assert.equal(f.check(), false);
  f.ask({ itemId: "revised-decision" }, 8); f.answer("Approve", 8);
  f.record.binding.call_id = "revised-decision";
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(revised).digest("hex");
  f.journal();
  assert.equal(f.check(), true);
});

test("approval diagnostics expose only fixed stage codes", t => {
  const f = fixture(t);
  assert.equal(explainPlanApproval({ ...f.source, sourceThreadId: "unknown" }), "observer-not-active");
  assert.equal(explainPlanApproval(f.source), "plan-not-observed");
  f.publish(); assert.equal(explainPlanApproval(f.source), "approval-not-observed");
  f.ask(); assert.equal(explainPlanApproval(f.source), "input-pending");
  f.answer(); assert.equal(explainPlanApproval(f.source), "decision-not-verified");
  f.publish(); f.ask({ itemId: "new-decision-call" }, 8); f.answer("Decline", 8);
  assert.equal(explainPlanApproval(f.source), "explicit-refusal");
});

test("host-selected automatic approval dispatches without a plan but respects a refusal", t => {
  const f = fixture(t), auto = { autoApprove: true };
  assert.equal(f.check(f.source, auto), true);
  f.publish();
  assert.equal(f.check(f.source, auto), true);
  assert.equal(f.check({ ...f.source, sourceTurnId: "another-turn" }, auto), false);
  f.ask();
  assert.equal(f.check(f.source, auto), false, "a pending explicit decision is not consent");
  f.answer("Decline");
  assert.equal(f.check(f.source, auto), false, "an explicit refusal wins");
  f.publish(plan + "\n- Order: A new plan.");
  assert.equal(f.check(f.source, auto), false, "a new plan cannot erase a refusal");
  f.ask({}, 8); f.answer("Approve", 8);
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(plan + "\n- Order: A new plan.").digest("hex");
  f.journal();
  assert.equal(f.check(f.source, auto), true, "a matching explicit approval can resolve the refusal");
});

test("a prior unrelated approval does not become an ACP refusal", t => {
  const f = fixture(t), auto = { autoApprove: true };
  f.ask(); f.answer("Approve");
  f.publish();
  assert.equal(f.check(f.source, auto), true, "an approved prior artifact does not refuse this plan");
});
test("an approved unrelated artifact keeps the current automatic ACP grant usable", t => {
  const f = fixture(t);
  const automatic = { autoApprove: true };
  f.publish();
  f.ask();
  f.answer();

  assert.equal(f.check(f.source, automatic), false, "unverified native response still holds dispatch");
  f.record.binding.artifact_digest = "not-an-artifact-digest";
  f.journal();
  assert.equal(f.check(f.source, automatic), false, "invalid journal binding still holds dispatch");

  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update("Separate build approval").digest("hex");
  f.journal();
  assert.equal(f.check(), false, "a different artifact cannot approve the manual ACP plan");
  assert.equal(f.check(f.source, automatic), true);
  assert.equal(f.check(), false, "automatic dispatch does not verify the manual plan");

  f.ask({}, 8);
  assert.equal(f.check(f.source, automatic), false, "pending input still holds dispatch");
  f.answer("Decline", 8);
  assert.equal(f.check(f.source, automatic), false, "explicit refusal still holds dispatch");
});

test("a prior declined approval still holds automatic ACP dispatch", t => {
  const f = fixture(t), auto = { autoApprove: true };
  f.ask(); f.answer("Decline");
  f.publish();
  assert.equal(f.check(f.source, auto), false, "a prior explicit refusal remains fail-closed");
});

test("an answered structured choice is not an ACP refusal, but declines, feedback and free text still hold", t => {
  const auto = { autoApprove: true };
  // request_user_decision blocking_input: the core asks it as the "decision"
  // question under an "Input" header, with the caller's options and feedback.
  const choose = (f, answer, { labels = ["Reuse session", "New session"], afterPlan = false } = {}) => {
    if (afterPlan) f.publish();
    f.ask({ itemId: "session-choice", questions: [{ id: "decision", header: "Input", question: "Which session?",
      isOther: false, isSecret: false, options: labels.concat("Give feedback").map(label => ({ label })) }] });
    assert.equal(f.check(f.source, auto), false, "the open choice holds dispatch");
    f.answer(answer);
    if (!afterPlan) f.publish();
  };
  for (const afterPlan of [false, true]) {
    const f = fixture(t);
    choose(f, "Reuse session", { afterPlan });
    assert.equal(f.check(f.source, auto), true, "choosing an offered session keeps automatic approval usable");
    assert.equal(f.check(), false, "the choice is not approval of the manual ACP plan");
    f.ask({}, 8); f.answer("Decline", 8);
    assert.equal(f.check(f.source, auto), false, "a later explicit plan refusal still holds dispatch");
  }
  for (const [answer, labels, why] of [
    ["Give feedback", undefined, "feedback is not a choice"],
    ["Decline", ["Reuse session", "Decline"], "an offered Decline stays a refusal"],
    ...["Cancel", "No", "Stop", "Reject", "Do not start", "Don\u2019t start", "No, keep the old one"].map(label =>
      [label, ["Reuse session", label], "an offered negative choice stays a refusal"]),
    ["Something else", undefined, "an unoffered answer is malformed"],
    ["Use the old one", [], "free text is not an offered choice"],
  ]) {
    const f = fixture(t);
    choose(f, answer, { labels });
    assert.equal(f.check(f.source, auto), false, why);
  }
  const multi = fixture(t);
  multi.ask({ questions: [
    { id: "decision", header: "Input", options: [{ label: "Reuse session" }] },
    { id: "other", header: "Question", options: [] },
  ] });
  multi.answer("Reuse session"); multi.publish();
  assert.equal(multi.check(multi.source, auto), false, "a multi-question decision stays fail-closed");
});

test("automatic approval waits for an unrelated pending question, even across a revised plan", t => {
  const f = fixture(t), auto = { autoApprove: true };
  f.publish();
  observePlanApproval(f.connection, { id: 8, method: "item/tool/requestUserInput", params: {
    threadId: f.source.sourceThreadId, turnId: f.source.sourceTurnId, itemId: "unrelated",
    questions: [{ id: "choice", header: "Question", options: [] }] } });
  assert.equal(f.check(f.source, auto), false);
  f.publish(plan + "\n- Order: Revised while input is pending.");
  assert.equal(f.check(f.source, auto), false);
  observePlanApproval(f.connection, { id: 8, result: { answers: { choice: { answers: ["OK"] } } } }, true);
  assert.equal(f.check(f.source, auto), true);
});

test("automatic approval cannot bypass an unrecognized approval-shaped response", t => {
  const f = fixture(t), auto = { autoApprove: true };
  f.publish(); f.ask({ itemId: undefined });
  assert.equal(f.check(f.source, auto), false);
  f.answer("Decline");
  f.publish(plan + "\n- Order: Revised after refusal.");
  assert.equal(f.check(f.source, auto), false);
});

test("a refusal stays latched until approval is verified for the displayed plan", t => {
  const f = fixture(t), auto = { autoApprove: true };
  f.publish(); f.ask(); f.answer("Decline");
  f.publish(plan + "\n- Order: Revised after refusal.");
  f.ask({}, 8); f.answer("Approve", 8);
  f.journal(); // This decision is for the original plan, not the revision.
  assert.equal(f.check(f.source, auto), false);
  f.publish(plan + "\n- Order: Another revision.");
  assert.equal(f.check(f.source, auto), false, "an unverified approval cannot erase a refusal");
});

test("a multi-question approval-shaped request cannot clear a refusal", t => {
  const f = fixture(t), auto = { autoApprove: true };
  f.publish();
  f.ask({ questions: [
    { id: "decision", header: "Approval", options: [] },
    { id: "other", header: "Question", options: [] },
  ] });
  f.answer("Decline");
  f.publish(plan + "\n- Order: Revised after the response.");
  assert.equal(f.check(f.source, auto), false);
});

test("a repeated completed plan event does not drop a pending decision", t => {
  const f = fixture(t);
  f.publish(); f.ask(); f.publish(); f.answer(); f.journal();
  assert.equal(f.check(), true);
});

test("an identical replay of a pending approval request is idempotent", t => {
  const f = fixture(t);
  f.publish(); f.ask(); f.ask(); f.answer(); f.journal();
  assert.equal(f.check(), true, "the same request and call can resolve once");
  const other = fixture(t); other.publish(); other.ask(); other.ask({ itemId: "different-call" });
  other.answer(); other.journal();
  assert.equal(other.check(), false, "a different concurrent request still holds dispatch");
});

test("an identical request replay after its answer preserves the approval", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer();
  f.ask(); f.journal();
  assert.equal(f.check(), true, "a replay after the answer does not create a new pending decision");
  f.ask();
  assert.equal(f.check(), true, "a replay after journal verification preserves the verified approval");
  f.ask({ itemId: 'different-call' });
  assert.equal(f.check(), false, "reusing a completed request ID with changed contents fails closed");
});

test("a repeated completed plan event after the answer keeps that answer", t => {
  const f = fixture(t);
  f.publish(); f.ask(); f.answer(); f.publish(); f.journal();
  assert.equal(f.check(), true, "the same message and digest must retain the pending journal binding");
  f.notify("item/completed", { item: { type: "agentMessage", id: "different-plan-item", text: plan } });
  assert.equal(f.check(), false, "a new message is a new plan even if its text matches");
});

test("an old pending decision cannot approve a different plan item with identical text", t => {
  const f = fixture(t); f.publish(); f.ask();
  f.notify("item/completed", { item: { type: "agentMessage", id: "new-plan-item", text: plan } });
  f.answer(); f.journal();
  assert.equal(f.check(), false);
  assert.equal(f.check(f.source, { autoApprove: true }), false, "a stale explicit decision also holds autopilot");
});

test("a replayed completed decision cannot approve a new identical plan item", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer(); f.journal(); assert.equal(f.check(), true);
  f.notify("item/completed", { item: { type: "agentMessage", id: "new-plan-item", text: plan } });
  f.ask(); f.answer();
  assert.equal(f.check(), false);
  assert.equal(f.check(f.source, { autoApprove: true }), false);
});

for (const disposition of ["Decline", "Give feedback", "Approve ", "", null]) {
  test(`non-approval ${JSON.stringify(disposition)} cannot dispatch`, t => {
    const f = fixture(t); f.publish(); f.ask(); f.journal(); f.answer(disposition);
    assert.equal(f.check(), false);
  });
}

for (const field of ["artifact_digest", "thread_id", "turn_id", "call_id", "tool", "mode", "profile_id"]) {
  test(`a mismatched core decision ${field} cannot dispatch`, t => {
    const f = fixture(t); f.publish(); f.ask(); f.answer(); f.record.binding[field] = "wrong"; f.journal();
    assert.equal(f.check(), false);
  });
}

test("feedback disposition is not approval even when its text says Approve", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer();
  f.record.state.disposition = "feedback"; f.journal(); assert.equal(f.check(), false);
});

test("revised or incomplete plans and new questions retire prior approval", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer(); f.journal(); assert.equal(f.check(), true);
  f.publish(plan + "\n- Order: A changed assignment."); assert.equal(f.check(), false);
  f.ask({}, 8); f.answer("Approve", 8); assert.equal(f.check(), false, "old digest cannot approve a revision");
  f.publish("ACP round plan:\n\n- Objective: Missing rationale and access."); f.ask({}, 9); f.answer("Approve", 9);
  assert.equal(f.check(), false);
  f.publish(); f.ask({}, 10); f.answer("Approve", 10); assert.equal(f.check(), true);
  f.notify("item/tool/requestUserInput", { itemId: "feedback", questions: [] }); assert.equal(f.check(), false);
});

test("only the app-server's item id binds an approval", t => {
  const f = fixture(t);
  f.publish();
  // The shipped app-server carries the calling tool's id as itemId. The
  // invented callId the observer used to require is never sent, so a request
  // that carries only it must register nothing.
  f.ask({ itemId: undefined, callId: "decision-call" });
  f.answer();
  assert.equal(f.check(), false, "an invented call id must not register an approval");
  // The protocol shape does register one, and the journal binds it.
  f.ask({}, 8);
  f.answer("Approve", 8);
  f.journal();
  assert.equal(f.check(), true);
});

test("an approval for a different tool call does not dispatch", t => {
  const f = fixture(t);
  f.publish();
  f.ask({ itemId: "another-call" });
  f.answer();
  f.journal();
  assert.equal(f.check(), false, "the decision must name the same call as the request");
});

test("streaming a revised plan retires approval before that message completes", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer(); f.journal(); assert.equal(f.check(), true);
  f.notify("item/started", { item: { type: "agentMessage", id: "revision", text: "" } });
  f.notify("item/agentMessage/delta", { itemId: "revision", delta: "ACP round " }); assert.equal(f.check(), true);
  f.notify("item/agentMessage/delta", { itemId: "revision", delta: "plan:" }); assert.equal(f.check(), false);
});

test("bold card labels bind to the original Markdown digest", t => {
  const f = fixture(t), bold = plan.replace("ACP round plan:", "**ACP round plan:**").replace("- Objective:", "- **Objective:**");
  f.publish(bold); f.ask(); f.answer();
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(bold).digest("hex");
  f.journal(); assert.equal(f.check(), true);
});

test("a standalone Approval plan card authorizes ACP with its own exact digest", t => {
  for (const heading of ["Approval plan:", "**Approval plan:**"]) {
    const card = plan.replace("ACP round plan:", heading);
    const approved = fixture(t);
    approved.publish(card); approved.ask(); approved.answer();
    approved.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(card).digest("hex");
    approved.journal();
    assert.equal(approved.check(), true);

    const differentDigest = fixture(t);
    differentDigest.publish(card); differentDigest.ask(); differentDigest.answer(); differentDigest.journal();
    assert.equal(differentDigest.check(), false, "approval for the canonical heading does not bind the alternate text");
  }
});

test("an Approval plan card binds the native decision to its embedded exact ACP round plan", t => {
  for (const header of ["Approval plan:", "**Approval plan:**"]) {
    const f = fixture(t);
    f.publish(`${header}\n\n${plan}`);
    assert.equal(explainPlanApproval(f.source), "approval-not-observed", "the embedded plan is observed");
    f.ask(); f.answer(); f.journal();
    assert.equal(f.check(), true, "the decision for the embedded plan digest authorizes dispatch");
  }
});

test("an Approval plan card never authorizes its wrapper digest, a preamble or an unapproved plan", t => {
  const card = `Approval plan:\n\n${plan}`;
  const wrapper = fixture(t);
  wrapper.publish(card); wrapper.ask(); wrapper.answer();
  wrapper.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(card).digest("hex");
  wrapper.journal();
  assert.equal(wrapper.check(), false, "the wrapper text is not the approved artifact");
  const preamble = fixture(t);
  preamble.publish(`Approval plan:\n- Decision: acp-round / v1\n\n${plan}`);
  assert.equal(explainPlanApproval(preamble.source), "plan-not-observed", "only the exact header may wrap a plan");
  preamble.ask(); preamble.answer(); preamble.journal();
  assert.equal(preamble.check(), false);
  const reposted = fixture(t);
  reposted.publish(card); reposted.ask(); reposted.answer(); reposted.journal();
  assert.equal(reposted.check(), true);
  reposted.notify("item/completed", { item: { type: "agentMessage", id: "plan-repost", text: plan } });
  assert.equal(reposted.check(), false, "a re-posted plan item still needs its own decision");
  assert.equal(explainPlanApproval(reposted.source), "approval-not-observed");
});

test("streaming an Approval plan card that wraps a revised plan retires approval", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer(); f.journal(); assert.equal(f.check(), true);
  f.notify("item/started", { item: { type: "agentMessage", id: "revision", text: "" } });
  f.notify("item/agentMessage/delta", { itemId: "revision", delta: "Approval plan:\n\n" });
  assert.equal(f.check(), true, "an Approval plan header alone does not retire an ACP approval");
  f.notify("item/agentMessage/delta", { itemId: "revision", delta: "ACP round plan:" });
  assert.equal(f.check(), false);
});

test("a plan may put a field value in an indented list and omit the optional comma", t => {
  const f = fixture(t);
  const flexible = plan.replace("- Who gets what, and why: One Investigator inspects the changed code; its existing context avoids a second session. No Planner is needed for this focused diagnosis.",
    "- Who gets what and why:\n  - One Investigator inspects the changed code; no Planner is needed.");
  f.publish(flexible); f.ask(); f.answer();
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(flexible).digest("hex");
  f.journal(); assert.equal(f.check(), true);
});

test("an empty field is not satisfied by the next top-level field", t => {
  const f = fixture(t);
  const incomplete = plan.replace(/- Access: Read-only, the affected module\./, "- Access:");
  f.publish(incomplete); f.ask(); f.answer();
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(incomplete).digest("hex");
  f.journal(); assert.equal(f.check(), false);
});

for (const transition of ["turn/completed", "account/updated", "reconnect", "dispose"]) {
  test(`approval does not survive ${transition}`, t => {
    const f = fixture(t); f.publish(); f.ask(); f.answer(); f.journal(); assert.equal(f.check(), true);
    if (transition === "reconnect") f.connection.connection = {};
    else if (transition === "dispose") f.connection.disposed = true;
    else f.notify(transition, { turn: { id: f.source.sourceTurnId } });
    assert.equal(f.check(), false);
  });
}

test("unsafe or missing decision journal fails closed", t => {
  const f = fixture(t); f.publish(); f.ask(); f.answer(); assert.equal(f.check(), false);
  f.journal(); fs.chmodSync(path.join(f.dir, "journal.json"), 0o644); assert.equal(f.check(), false);
  fs.chmodSync(path.join(f.dir, "journal.json"), 0o600);
  const target = path.join(f.dir, "journal.json"); fs.renameSync(target, target + ".real");
  fs.symlinkSync(target + ".real", target); assert.equal(f.check(), false);
});

test("main decoder installs plan observers before requests, notifications and responses", () => {
  const source = 'class A{run(e){this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:m,handler:h}of this.internalServerRequestHandlers){}}notify(n){this.requestUserInputAutoResolution.observeServerNotification(n)}async handleClientResponse(r,c){this.userVerification.remove(r.id)}}';
  const patched = applyCoreIngressSource(source);
  assert.match(patched, /observeServerRequest\(e\);observePlanApproval\(this,e\)/);
  assert.match(patched, /observePlanApproval\(this,n\),observeMcpSource/);
  assert.match(patched, /observePlanApproval\(this,r,true\)/);
  assert.match(patched, /__codexLinuxAcpCheckPlanApprovalV1=checkPlanApproval/);
  assert.match(patched, /__codexLinuxAcpExplainPlanApprovalV1=explainPlanApproval/);
  assert.doesNotThrow(() => new Function("require", "exports", patched));
});

test("production service holds sends and transfers before reservation or provider contact", async t => {
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  let touched = 0;
  const host = createAcpChildTaskHost({ rootDir: "/unused-plan-gate", checkPlanApproval: () => false,
    explainPlanApproval: () => "approval-not-observed",
    storeFactory: () => Object.fromEntries(["create", "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list"]
      .map(name => [name, () => { touched++; throw Error("must not reserve a child"); }])) });
  const source = { conversationId: "parent", sourceThreadId: "parent", sourceTurnId: "turn", sourceHostId: "local", sourceCallId: "call" };
  const sent = await host.codexSend({ ...source, agentKind: "test", message: "unapproved" });
  const transfer = await host.codexDispatchTransfer({ ...source, transferId: "unapproved" });
  assert.equal(sent.ok, false); assert.equal(sent.code ?? sent.json?.code, "council_plan_approval_required");
  assert.equal(transfer.ok, false); assert.equal(transfer.code ?? transfer.json?.code, "council_plan_approval_required");
  assert.equal(sent.planStatus, "approval-not-observed");
  assert.equal(transfer.planStatus, "approval-not-observed");
  assert.match(sent.nextAction, /current grant/);
  assert.match(transfer.nextAction, /current grant/);
  assert.equal(touched, 0);
});

test("a missing posted plan explains how to recover without a false resume", async t => {
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  let touched = 0;
  // The host writes its own route timings into its root, so the root is a
  // directory of this test's own. The shared temporary directory would keep
  // that file after the run, and a suite that leaves files behind fails the
  // check that every test removes what it creates.
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-plan-missing-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const host = createAcpChildTaskHost({ rootDir,
    storeFactory: () => Object.fromEntries(['create', 'appendMessage', 'setBinding', 'setStatus', 'setProgress', 'read', 'list']
      .map(name => [name, async () => { touched++; throw Error('unexpected store access'); }])),
    checkPlanApproval: () => false, explainPlanApproval: () => 'plan-not-observed' });
  t.after(() => host.shutdown());
  const result = await host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'call', agentKind: 'test', message: 'resume', resumeChildId: 'child' });
  assert.equal(result.code, 'council_plan_approval_required');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(result.planStatus, 'plan-not-observed');
  assert.match(result.nextAction, /saved file or approval question is not the posted plan/i);
  assert.equal(touched, 0);
});

test("owner-selected automatic approval dispatches directly and preserves later refusals", async t => {
  const { execFileSync } = require("node:child_process");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createPlanApprovalStore } = await import("./host-plan-approval-store.mjs");
  const { loadProjectCouncilDefaults } = await import("./host-council-defaults.mjs");
  const f = fixture(t), root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-auto-provider-"));
  let host;
  t.after(async () => {
    try { if (host) await host.shutdown(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  execFileSync("git", ["init", "-q", root]); fs.mkdirSync(path.join(root, ".codex-council"));
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  // This test is about owner-selected plan approval, not judge independence. A judge role
  // (critic, code-reviewer) is admitted only for a verified, host-pinned read-only review and
  // otherwise stays fail-closed, so the automatic-approval dispatch uses a read-only investigator.
  const dispatchRole = "investigator";
  const seat = { agent: "muse", model: "test-model", "reasoning-effort": "high" };
  const configFile = path.join(root, ".codex-council/config.jsonc");
  const configText = JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 0, width: 1,
      seats: role === dispatchRole ? [seat] : [] }])) });
  fs.writeFileSync(configFile, configText);
  // A dispatch under a council role stages that role's brief, so the project must carry it.
  fs.writeFileSync(path.join(root, ".codex-council", dispatchRole + ".md"), "# Investigator\n\nInvestigate read-only and report findings.\n");
  const council = await loadProjectCouncilDefaults({ projectRoot: root });
  const modelOptions = [{ id: seat.model, label: "Test", effortOptions: [{ id: "high", label: "High" }] }];
  const config = { kind: "muse", modelId: seat.model, effortId: "high", runtimeRevision: "c".repeat(64),
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
  let prompts = 0, sessions = 0, revokeDuringTarget = null, planRevisedDuringTarget = false;
  const planApprovalStore = createPlanApprovalStore({ rootDir: path.join(root, "children") });
  host = createAcpChildTaskHost({ rootDir: path.join(root, "children"), storeFactory: createChildTaskStore, planApprovalStore,
    checkPlanApproval: f.check, explainPlanApproval });
  const role = { admittedBy: "fixture", roleId: "read-only", evidence: "fixture" };
  host.registerAgentAdapter({ kind: "muse", label: "Test", admission: role, readOnlyRole: role,
    discoverModelOptions: async () => ({ refreshed: false }),
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    resolveTarget: async () => { if (revokeDuringTarget === "config") fs.rmSync(configFile);
      if (revokeDuringTarget === "git") fs.renameSync(path.join(root, ".git"), path.join(root, ".git-away"));
      if (revokeDuringTarget === "plan") {
        f.publish(plan + "\n- Order: Revised during target preparation.");
        planRevisedDuringTarget = true;
      }
      return { target: "/workspace" }; },
    createSession: async () => { sessions++; return { sessionId: "fixture-session", connectionId: "fixture-connection", jobId: "job-1", provider: "muse", model: seat.model }; },
    sendMessage: async () => { prompts++; return { turnComplete: true, sessionClosed: false, nextJobId: "job-2", messages: [] }; },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false,
    autoApprovePlans: true, parallelAgents: Object.fromEntries(roles.map(role => [role, role === dispatchRole ? 1 : 0])) };
  const selection = { conversationId: f.source.sourceThreadId, projectRoot: root, agentKinds: ["muse"],
    agentConfigs: [config], councilPreferences: preferences };
  assert.equal(host.setPlanAutoApproval({ conversationId: f.source.sourceThreadId, enabled: true, expectedRevision: host.readPlanAutoApproval({ conversationId: f.source.sourceThreadId }).json.revision, operationId: 'a'.repeat(32) }).ok, true);
  const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: f.source.sourceThreadId,
    turnId: f.source.sourceTurnId, intentId: prepared.json.intentId })).ok, true);
  const approvalStatus = async () => (await host.list({ conversationId: f.source.sourceThreadId, grantOnly: true })).json.autoApproval;
  assert.deepEqual(await approvalStatus(), { selectedForTurn: true, hold: null });
  f.ask(); f.answer("Approve"); // Prior approval for another artifact, before any ACP plan.
  const send = callId => host.codexSend({ ...f.source, sourceCallId: callId, conversationId: f.source.sourceThreadId,
    agentKind: "muse", modelId: seat.model, effortId: "high", targetMode: "read-only", councilRole: dispatchRole,
    phaseId: "investigate", sourceRevision: "fixture", label: "[" + dispatchRole + "] fixture", message: "Investigate fixture" });
  const result = await send("before-plan"); assert.equal(result.ok, true, result.error);
  assert.equal(prompts, 1);
  f.publish();
  f.ask({}, 8); f.answer("Decline", 8);
  assert.deepEqual(await approvalStatus(), { selectedForTurn: true, hold: "explicit-refusal" });
  f.ask({}, 9); f.answer("Approve", 9); f.journal();
  assert.equal(f.check(f.source, { autoApprove: true }), true);
  const current = host.readPlanAutoApproval({ conversationId: f.source.sourceThreadId }).json;
  assert.equal(host.disablePlanAutoApproval({ conversationId: f.source.sourceThreadId, expectedRevision: current.revision }).ok, true);
  assert.equal((await approvalStatus()).selectedForTurn, false);
  const disabled = host.readPlanAutoApproval({ conversationId: f.source.sourceThreadId }).json;
  assert.equal(host.setPlanAutoApproval({ conversationId: f.source.sourceThreadId, enabled: true,
    expectedRevision: disabled.revision, operationId: 'b'.repeat(32) }).ok, true);
  assert.equal((await approvalStatus()).selectedForTurn, false, "re-enabling applies to the next Send");
  preferences.autoApprovePlans = false;
  const manual = await host.prepareGrant(selection); assert.equal(manual.ok, true, manual.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: f.source.sourceThreadId,
    turnId: f.source.sourceTurnId, intentId: manual.json.intentId })).ok, true);
  assert.equal(f.check(f.source, { autoApprove: false }), true, 'the original plan is approved');
  revokeDuringTarget = 'plan';
  const revised = await send('plan-revised-during-target');
  assert.equal(revised.ok, false);
  assert.equal(planRevisedDuringTarget, true, 'the target callback revised the plan');
  assert.equal(f.check(f.source, { autoApprove: false }), false, 'the revised plan has no matching approval');
  assert.equal(prompts, 1, 'a plan revised during target preparation cannot reach the provider');
  preferences.parallelAgents[dispatchRole] = 0;
  // Unassigned work needs a current plan approval before it can reach target preparation, so the
  // steered grant selects automatic approval again; the revocation below must then be what stops it.
  preferences.autoApprovePlans = true;
  const steered = await host.prepareGrant(selection); assert.equal(steered.ok, true, steered.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: f.source.sourceThreadId,
    turnId: f.source.sourceTurnId, intentId: steered.json.intentId })).ok, true);
  revokeDuringTarget = "config";
  const refused = await host.codexSend({ ...f.source, sourceCallId: "policy-revoked-during-target",
    conversationId: f.source.sourceThreadId, agentKind: "muse", modelId: seat.model, effortId: "high",
    targetMode: "read-only", label: "Unassigned fixture", message: "Review fixture" });
  assert.equal(refused.ok, false);
  assert.equal(fs.existsSync(configFile), false, "the asynchronous target callback actually revoked the policy (refused: " + refused.code + ")");
  assert.equal(sessions, 1, "a revoked selected council cannot open an unassigned session");
  assert.equal(prompts, 1, "council policy is rechecked after asynchronous target preparation");
  fs.writeFileSync(configFile, configText); revokeDuringTarget = "git";
  const noGit = await host.codexSend({ ...f.source, sourceCallId: "git-revoked-during-target",
    conversationId: f.source.sourceThreadId, agentKind: "muse", modelId: seat.model, effortId: "high",
    targetMode: "read-only", label: "Unassigned fixture", message: "Review fixture" });
  assert.equal(fs.existsSync(path.join(root, ".git")), false, "the asynchronous target callback actually removed Git metadata");
  assert.equal(noGit.ok, false);
  assert.equal(sessions, 1, "an invalid Git root cannot open an unassigned session");
  assert.equal(prompts, 1);
});

// A task that compares revisions checks each one out in the granted project, including
// commits from before the project had a Council. Unassigned work keeps the turn's verified
// grant and approval there; roles, overrides, edited policy and every owner hold do not.
for (const mode of ["automatic", "manual"]) for (const kind of ["deepseek", "muse"])
  test(`${mode} ${kind} approval dispatches on a clean checkout without the council and after returning`, async t => {
  const { execFileSync } = require("node:child_process");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createPlanApprovalStore } = await import("./host-plan-approval-store.mjs");
  const { loadProjectCouncilDefaults } = await import("./host-council-defaults.mjs");
  const { readProjectAgentConfig } = await import("./host-agent-config.mjs");
  const automatic = mode === "automatic";
  const f = fixture(t), base = fs.mkdtempSync(path.join(os.tmpdir(), "acp-policy-checkout-"));
  const root = path.join(base, "project"), rootDir = path.join(base, "children");
  let host;
  t.after(async () => {
    try { if (host) await host.shutdown(); }
    finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const seat = { agent: kind, model: "role-model", "reasoning-effort": "high" };
  const council = path.join(root, ".codex-council"), policyFile = path.join(council, "config/config.jsonc");
  const agentsFile = path.join(council, "config/agents.json"), catalog = path.join(council, "model-catalog.jsonc");
  const writePolicy = seats => fs.writeFileSync(policyFile, JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 0, width: 1, seats: role === "investigator" ? seats : [] }])) }));
  const writeAgents = state => fs.writeFileSync(agentsFile, JSON.stringify({ schemaVersion: 1, agents: { [kind]: state } }));
  const commitAll = message => { git("add", "."); git("commit", "-q", "-m", message); };
  for (const folder of ["config", "roles"]) fs.mkdirSync(path.join(council, folder), { recursive: true });
  fs.writeFileSync(path.join(council, ".gitignore"), "/config/local.jsonc\n/model-catalog.jsonc\n");
  fs.writeFileSync(path.join(council, "roles/investigator.md"), "# Investigator\n\nInvestigate read-only.\n");
  writePolicy([seat]); writeAgents("enabled");
  git("init", "-q", "-b", "main"); commitAll("policy");
  git("checkout", "-q", "-b", "other-policy"); writePolicy([seat, { ...seat, model: "another-model" }]); commitAll("other policy");
  git("checkout", "-q", "--orphan", "snapshot"); git("rm", "-rfq", ".");
  fs.writeFileSync(path.join(root, "snapshot.txt"), "snapshot\n");
  commitAll("snapshot"); git("checkout", "-q", "main");
  // A real council keeps this generated, ignored file, and Git leaves it behind.
  if (automatic) fs.writeFileSync(catalog, "{}\n");
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const modelOptions = [{ id: "test-model", label: "Test", effortOptions: [{ id: "high", label: "High" }] }];
  // One selected member holds a council role; the other was selected without one.
  modelOptions.push({ ...modelOptions[0], id: "role-model" });
  const config = { kind, modelId: "test-model", effortId: "high", runtimeRevision: "c".repeat(64),
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
  let sessions = 0, prompts = 0, duringTarget = null;
  host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, readProjectAgentConfig,
    planApprovalStore: createPlanApprovalStore({ rootDir }), checkPlanApproval: f.check, explainPlanApproval });
  const role = { admittedBy: "fixture", roleId: "read-only", evidence: "fixture" };
  host.registerAgentAdapter({ kind, label: "Test", admission: role, readOnlyRole: role,
    discoverModelOptions: async () => ({ refreshed: false }),
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    resolveTarget: async () => { const change = duringTarget; duringTarget = null; change?.(); return { target: "/workspace" }; },
    createSession: async request => ({ sessionId: "fixture-session-" + ++sessions, connectionId: "fixture-connection", jobId: "job-1", provider: kind, model: request.agentConfig?.modelId ?? "test-model" }),
    sendMessage: async () => { prompts++; return { turnComplete: true, sessionClosed: false, nextJobId: "job-2", messages: [] }; },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const conversationId = f.source.sourceThreadId;
  const selection = { conversationId, projectRoot: root, agentKinds: [kind], agentConfigs: [config, { ...config, modelId: "role-model" }],
    councilPreferences: { version: 1, revision: turnPolicy.revision, rankWorkhorses: false, autoApprovePlans: automatic,
      parallelAgents: Object.fromEntries(roles.map(role => [role, role === "investigator" ? 1 : 0])) } };
  if (automatic) assert.equal(host.setPlanAutoApproval({ conversationId, enabled: true, operationId: "a".repeat(32),
    expectedRevision: host.readPlanAutoApproval({ conversationId }).json.revision }).ok, true);
  const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: conversationId, turnId: f.source.sourceTurnId,
    intentId: prepared.json.intentId })).ok, true);
  const send = (callId, extra = {}) => host.codexSend({ ...f.source, sourceCallId: callId, conversationId, agentKind: kind,
    modelId: "test-model", effortId: "high", targetMode: "read-only", label: "Fixture " + callId, message: "Inspect " + callId, ...extra });
  const sendRole = callId => send(callId, { modelId: "role-model", councilRole: "investigator", phaseId: "investigate", sourceRevision: "fixture",
    label: "[investigator] " + callId });
  const grantRead = async () => (await host.codexGrant({ ...f.source, conversationId })).json;
  const granted = ({ agents }) => JSON.stringify(agents);
  const accepted = async (callId, sending = send(callId)) => {
    const before = prompts, result = await sending;
    assert.equal(result.ok, true, callId + ": " + result.error); assert.equal(prompts, before + 1);
    return result.json.childId;
  };
  const held = async (callId, status, sending = send(callId)) => {
    const before = prompts, result = await sending;
    assert.equal(result.ok, false, callId); assert.equal(prompts, before, callId + " never reaches the provider");
    if (status) { assert.equal(result.code, "council_plan_approval_required"); assert.equal(result.planStatus, status);
      assert.equal(result.delivery, "not-dispatched"); }
    return result;
  };
  const original = await grantRead();

  if (!automatic) {
    git("checkout", "-q", "snapshot");
    await held("no-plan", "plan-not-observed");
    f.publish(); f.ask(); f.answer();
    await held("unverified", "decision-not-verified");
    f.journal();
  } else {
    await accepted("on-main"); git("checkout", "-q", "snapshot");
  }
  assert.equal(fs.existsSync(policyFile), false);
  assert.equal(fs.existsSync(council), automatic, "only the generated catalog remains");
  const childId = await accepted("on-snapshot"), opened = sessions;
  await accepted("follow-up", send("follow-up", { childId }));
  assert.equal(sessions, opened, "the follow-up continues the same session");
  const snapshot = await grantRead();
  assert.equal(snapshot.orchestrationPolicy.autoApprovePlans, automatic);
  assert.equal(granted(snapshot), granted(original), "the checkout changes no granted tuple or access");
  assert.deepEqual(snapshot.councilWorkflow.turnPreferences, original.councilWorkflow.turnPreferences);
  assert.match(snapshot.councilWorkflow.dispatch.nextAction, /council-role assignments and transfers are held/);
  await held("ungranted", null, send("ungranted", { modelId: "another-model" }));
  await held("writable", null, send("writable", { targetMode: "current-branch" }));
  const roleHeld = await held("role", "council-policy-changed", sendRole("role"));
  assert.match(roleHeld.nextAction, /Council-role work always needs the original checkout/);

  // Left behind or added policy files are overrides, not a missing council.
  fs.mkdirSync(path.join(council, "config"), { recursive: true });
  await held("leftover-directory", "council-policy-changed");
  fs.writeFileSync(path.join(council, "config/local.jsonc"), "{}");
  const override = await held("local-override", "council-policy-changed");
  assert.match(override.nextAction, /Another plan approval does not clear this hold/);
  const overridden = (await grantRead()).orchestrationPolicy;
  assert.equal(overridden.autoApprovePlans, false);
  assert.match(overridden.planApproval, /Council policy no longer matches/);
  assert.doesNotMatch(overridden.planApproval, /approval is off/);
  fs.rmSync(path.join(council, "config"), { recursive: true });
  if (!automatic) fs.rmdirSync(council);
  await accepted("override-removed");

  git("checkout", "-q", "main");
  assert.equal(granted(await grantRead()), granted(original));
  await accepted("returned"); await accepted("role-returned", sendRole("role-returned"));
  git("checkout", "-q", "other-policy"); await held("other-policy", "council-policy-changed");
  git("checkout", "-q", "main");
  fs.renameSync(council, path.join(base, "away"));
  await held("deleted-on-main", "council-policy-changed");
  fs.renameSync(path.join(base, "away"), council);

  // The checkout may move after admission. Roles still stop; unassigned work does not.
  const target = prompts;
  duringTarget = () => git("checkout", "-q", "snapshot");
  await held("role-moved", null, sendRole("role-moved"));
  assert.equal(duringTarget, null, "the checkout moved during target preparation"); assert.equal(prompts, target);
  git("checkout", "-q", "main");
  duringTarget = () => git("checkout", "-q", "snapshot");
  await accepted("unassigned-moved");
  git("checkout", "-q", "main");
  duringTarget = () => { git("checkout", "-q", "snapshot"); git("update-ref", "refs/heads/main", "other-policy"); };
  await held("branch-moved", null);
  git("update-ref", "refs/heads/main", "other-policy~1");
  await accepted("branch-restored");

  // The owner's own holds outrank the checkout and outlive it.
  f.ask({}, 8); await held("pending", "input-pending");
  f.answer("Decline", 8); await held("declined", "explicit-refusal");
  git("checkout", "-q", "main"); await held("declined-on-main", "explicit-refusal");
  git("checkout", "-q", "snapshot");
  assert.equal(host.revokeGrant({ conversationId, threadId: conversationId, turnId: f.source.sourceTurnId }).ok, true);
  await held("revoked", null);
});

test("a checkout without the council keeps the project's committed agent settings", async t => {
  const { execFileSync } = require("node:child_process");
  const { createCouncilPolicyGuard, loadProjectCouncilDefaults } = await import("./host-council-defaults.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-policy-agents-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  fs.mkdirSync(path.join(root, ".codex-council/config"), { recursive: true });
  fs.writeFileSync(path.join(root, ".codex-council/config/config.jsonc"), JSON.stringify({ version: 2,
    roles: Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
      .map(role => [role, { quorum: 0, width: 1, seats: [] }])) }));
  fs.writeFileSync(path.join(root, ".codex-council/config/agents.json"),
    JSON.stringify({ schemaVersion: 1, agents: { muse: "enabled", deepseek: "paused" } }));
  git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-q", "-m", "policy");
  const guard = createCouncilPolicyGuard(root, (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy.revision);
  assert.equal(guard.policyFreeCheckout(), null, "the original checkout supplies its own settings");
  git("checkout", "-q", "--orphan", "snapshot"); git("rm", "-rfq", "."); git("commit", "-q", "--allow-empty", "-m", "snapshot");
  const { agentStates } = guard.policyFreeCheckout();
  assert.equal(agentStates.muse, "enabled"); assert.equal(agentStates.deepseek, "paused");
  assert.equal(agentStates.pi, "disabled", "an agent the project never listed stays unavailable");
});

test("unassigned work requires plan approval and respects pending decisions and refusals", async t => {
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const f = fixture(t);
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-plan-provider-"));
  let sessions = 0, prompts = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, checkPlanApproval: f.check });
  t.after(async () => { await host.shutdown(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const modelOptions = [{ id: "test-model", label: "Test", effortOptions: [{ id: "high", label: "High" }] }];
  const config = { kind: "test-agent", modelId: "test-model", effortId: "high", runtimeRevision: "c".repeat(64),
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex") };
  host.registerAgentAdapter({ kind: config.kind, label: "Test", admission: { admittedBy: "fixture", roleId: "test-readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "fixture", roleId: "test-readonly", evidence: "fixture" },
    discoverModelOptions: async () => ({ refreshed: false }),
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions, modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "fake-session-" + ++sessions, connectionId: "fake-connection", jobId: "job-1", provider: config.kind, model: config.modelId }),
    sendMessage: async () => { prompts++; return { messages: [{ messageId: "fake-reply", actor: "agent", text: "fixture only" }], turnComplete: true,
      sessionClosed: false, nextJobId: "job-2" }; },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: f.source.sourceThreadId, agentKinds: [config.kind], agentConfigs: [config] };
  const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: f.source.sourceThreadId,
    turnId: f.source.sourceTurnId, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const send = callId => host.codexSend({ ...f.source, sourceCallId: callId, conversationId: f.source.sourceThreadId,
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, message: "Inspect the fixture", label: "Fixture", targetMode: "read-only" });
  const accepted = await send("direct"); assert.equal(accepted.ok, false, accepted.error);
  assert.equal(accepted.code, "council_plan_approval_required");
  assert.equal(accepted.delivery, "not-dispatched");
  assert.equal(sessions, 0); assert.equal(prompts, 0);
  f.ask();
  const pending = await send("pending-decision"); assert.equal(pending.ok, false);
  f.answer("Decline");
  const refused = await send("explicit-refusal"); assert.equal(refused.ok, false);
  assert.equal(sessions, 0); assert.equal(prompts, 0, "no further provider contact during a pending or refused decision");
});

for (const withProject of [true, false]) test(`unassigned dispatch needs the current plan approval ${withProject ? 'without project council files' : 'without a project'}`, async t => {
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { readProjectAgentConfig } = await import("./host-agent-config.mjs");
  const f = fixture(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-unassigned-'));
  const project = withProject ? path.join(root, 'project') : null;
  if (project) fs.mkdirSync(project);
  const modelOptions = [{ id: 'model', label: 'Model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const config = { kind: 'muse', modelId: 'model', effortId: 'high', runtimeRevision: 'c'.repeat(64),
    catalogRevision: createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex') };
  const candidate = { kind: 'muse', label: 'Muse', status: 'not-ready', reason: 'Checking runtime readiness.', expectedVersion: '1.0.0', installedVersion: '1.0.0',
    cliInstalledVersion: '1.0.0', expectedCliVersion: '1.0.0',
    components: { adapter: { expectedVersion: '1.0.0', installedVersion: '1.0.0' }, cli: { expectedVersion: '1.0.0', installedVersion: '1.0.0' } },
    modelOptions, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    catalogRevision: config.catalogRevision, runtimeRevision: config.runtimeRevision,
    capabilities: { readOnly: true, isolatedWorktree: false, currentBranch: false }, eligible: false };
  const host = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), storeFactory: createChildTaskStore,
    checkPlanApproval: f.check, readProjectAgentConfig, agentCandidates: [candidate] });
  t.after(async () => { await host.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const role = { admittedBy: 'fixture', roleId: 'read', evidence: 'fake adapter' };
  let prompts = 0;
  host.registerAgentAdapter({ kind: 'muse', label: 'Muse', admission: role, readOnlyRole: role,
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => ({ sessionId: 'fixture', connectionId: 'fixture', jobId: 'job', provider: 'muse', model: 'model' }),
    sendMessage: async () => { prompts++; return { messages: [], turnComplete: true, sessionClosed: false, nextJobId: 'next' }; },
    cancel: async () => ({ cancelled: true, reconciled: true, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: f.source.sourceThreadId, projectRoot: project, agentKinds: ['muse'], agentConfigs: [config] };
  const commit = async () => {
    const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
    return host.grantCommit({ ...selection, threadId: f.source.sourceThreadId, turnId: f.source.sourceTurnId,
      intentId: prepared.json.intentId });
  };
  if (!withProject) {
    // A chat without a project grants nothing until each selected agent was checked for eligibility.
    const unchecked = await commit();
    assert.equal(unchecked.ok, false);
    assert.match(unchecked.error, /Check eligibility for each selected ACP agent/);
    const checked = await host.checkProjectlessAgent({ kind: 'muse' });
    assert.equal(checked.ok, true, checked.error);
    assert.equal(checked.json.evaluated.eligible, true, JSON.stringify([checked.json.evaluated.status, checked.json.evaluated.reason]));
  }
  const committed = await commit();
  assert.equal(committed.ok, true, committed.error);
  const grant = await host.codexGrant({ ...f.source, conversationId: f.source.sourceThreadId });
  assert.equal(grant.json.councilWorkflow.held, false);
  assert.equal(grant.json.orchestrationPolicy.unassignedDirect, false, 'an unassigned dispatch is no longer a plan-free route');
  const send = () => host.codexSend({ ...f.source, conversationId: f.source.sourceThreadId, agentKind: 'muse',
    modelId: 'model', effortId: 'high', message: 'Solve the problem', label: 'General problem' });
  // Without the owner's current approval of the exact plan, nothing is dispatched.
  const refused = await send();
  assert.equal(refused.ok, false);
  assert.match(String(refused.error ?? refused.reason ?? ''), /plan approval|approval of/i, JSON.stringify(Object.keys(refused)));
  assert.equal(prompts, 0);
  f.publish(); f.ask({}, 8); f.answer('Approve', 8); f.journal();
  const result = await send();
  assert.equal(result.ok, true, result.error);
  assert.equal(prompts, 1);
  if (!withProject) {
    const { coreIngress } = require('./host-native-origin.js');
    const { dispatchNative } = await import('./host-native-dispatch.mjs');
    const connection = { hostId: 'local', connection: {}, disposed: false,
      isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
      registerInternalNotificationHandler: () => () => {},
      readThread: async () => ({ id: f.source.sourceThreadId, cwd: null }) };
    const request = { id: 1, method: 'item/tool/call', params: { namespace: 'codex_app',
      tool: 'acp_send_child_task', threadId: f.source.sourceThreadId, turnId: f.source.sourceTurnId,
      callId: 'projectless-follow', arguments: { child_id: result.json.childId, message: 'Continue' } } };
    const follow = await coreIngress(connection, request, (origin, args) => dispatchNative(host, origin, args));
    assert.equal(follow.success, true, follow.contentItems[0]?.text);
    assert.equal(prompts, 2);
  }
});

const folderLine = "  - Project folder: `packages/app` · isolated-worktree · test-agent · test-model · high";
const folderPlan = (...lines) => plan.replace("- Access: Read-only, the affected module.",
  "- Access: Read-only, the affected module.\n" + (lines.length ? lines : [folderLine]).join("\n"));
const folderTuple = { relativePath: "packages/app", targetMode: "isolated-worktree", agentKind: "test-agent",
  modelId: "test-model", effortId: "high" };
function approvedFolder(t, text) {
  const f = fixture(t);
  f.publish(text);
  f.ask();
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(text).digest("hex");
  f.journal(); f.answer();
  return f;
}

test("an owner-approved plan grants only its exact Access project folder tuple", t => {
  const f = approvedFolder(t, folderPlan());
  const home = path.dirname(path.dirname(f.dir));
  assert.equal(checkPlanFolderApproval(f.source, folderTuple, path.dirname(f.dir)), false, "a wrong decision home never approves");
  assert.equal(checkPlanFolderApproval(f.source, folderTuple, home), true);
  for (const change of [{ relativePath: "packages/other" }, { targetMode: "read-only" }, { agentKind: "other-agent" },
    { modelId: "other-model" }, { effortId: "low" }])
    assert.equal(checkPlanFolderApproval(f.source, { ...folderTuple, ...change }, home), false);
  assert.equal(checkPlanFolderApproval({ ...f.source, sourceTurnId: "another-turn" }, folderTuple, home), false);
  assert.equal(checkPlanFolderApproval({ ...f.source, sourceThreadId: "another-chat" }, folderTuple, home), false);
  assert.equal(checkPlanFolderApproval({ ...f.source, approved: true }, { ...folderTuple, approved: true, relativePath: "x" }, home), false);
  assert.equal(checkPlanFolderApproval(f.source, null, home), false);
});

test("folder approval needs the verified owner decision, not automatic or role approval", t => {
  const f = fixture(t), text = folderPlan(), home = path.dirname(path.dirname(f.dir));
  f.publish(text);
  assert.equal(checkPlanFolderApproval(f.source, folderTuple, home), false, "plan alone");
  const auto = fixture(t);
  auto.publish(text);
  assert.equal(checkPlanApproval(auto.source, home, { autoApprove: true }), true);
  assert.equal(checkPlanFolderApproval(auto.source, folderTuple, home), false, "automatic approval grants no folder");
  f.ask(); f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(text).digest("hex"); f.journal();
  assert.equal(checkPlanFolderApproval(f.source, folderTuple, home), false, "pending decision");
  f.answer("Decline");
  assert.equal(checkPlanFolderApproval(f.source, folderTuple, home), false, "declined");
});

test("feedback or a revised plan retires folder approval", t => {
  const f = fixture(t), text = folderPlan(), home = path.dirname(path.dirname(f.dir));
  f.publish(text); f.ask();
  f.record.binding.artifact_digest = "sha256:" + createHash("sha256").update(text).digest("hex"); f.journal();
  f.answer("Give feedback");
  assert.equal(checkPlanFolderApproval(f.source, folderTuple, home), false);
  const g = approvedFolder(t, text), gHome = path.dirname(path.dirname(g.dir));
  assert.equal(checkPlanFolderApproval(g.source, folderTuple, gHome), true);
  g.publish(folderPlan("  - Project folder: `packages/other` · isolated-worktree · test-agent · test-model · high"));
  assert.equal(checkPlanFolderApproval(g.source, folderTuple, gHome), false, "revised plan needs its own approval");
  assert.equal(checkPlanFolderApproval(g.source, { ...folderTuple, relativePath: "packages/other" }, gHome), false);
});

test("a malformed, unsafe or misplaced folder line grants nothing but leaves plan approval intact", t => {
  const bad = [
    "  - Project folder: `../escape` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `a/../b` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `/etc` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `a//b` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `a\u0001b` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `a\\b` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `./a` · isolated-worktree · test-agent · test-model · high",
    "  - Project folder: `a` · isolated-worktree · test-agent · test-model",
    "  - Project folder: `a` · writable · test-agent · test-model · high",
    "  - Project folder: `a` - isolated-worktree - test-agent - test-model - high",
    "  * Project folder: `a` · isolated-worktree · test-agent · test-model · high",
  ];
  for (const line of bad) {
    const text = folderPlan(folderLine, line), f = approvedFolder(t, text), home = path.dirname(path.dirname(f.dir));
    assert.equal(checkPlanApproval(f.source, home), true, "ordinary plan approval is unchanged");
    assert.equal(checkPlanFolderApproval(f.source, folderTuple, home), false, "a bad line poisons folder approval");
  }
  // A folder line outside the Access field, or at the top level, grants nothing.
  const outside = plan.replace("- Bounds:", "- Note: see below\n  - Project folder: `packages/app` · isolated-worktree · test-agent · test-model · high\n- Bounds:");
  const o = approvedFolder(t, outside);
  assert.equal(checkPlanFolderApproval(o.source, folderTuple, path.dirname(path.dirname(o.dir))), false);
  const dup = approvedFolder(t, folderPlan(folderLine, folderLine));
  assert.equal(checkPlanFolderApproval(dup.source, folderTuple, path.dirname(path.dirname(dup.dir))), false, "ambiguous duplicate");
});

test("literal emphasis markers inside a backticked folder path are never stripped before approval", t => {
  const shown = "  - Project folder: `packages/**x**` · isolated-worktree · test-agent · test-model · high";
  const f = approvedFolder(t, folderPlan(shown)), home = path.dirname(path.dirname(f.dir));
  const literal = { ...folderTuple, relativePath: "packages/**x**" };
  assert.equal(checkPlanFolderApproval(f.source, literal, home), true);
  assert.equal(checkPlanFolderApproval(f.source, { ...literal, relativePath: "packages/x" }, home), false,
    "the stripped lookalike is a different folder and is not approved");
});

test("a folder approval generation is stable for one approval and differs for an approved revised plan with the same folder tuple", t => {
  const text = folderPlan();
  const first = approvedFolder(t, text), firstHome = path.dirname(path.dirname(first.dir));
  const want = { ...folderTuple, wantGeneration: true };
  const a = checkPlanFolderApproval(first.source, want, firstHome);
  assert.match(a, /^sha256:[a-f0-9]{64}$/);
  assert.equal(checkPlanFolderApproval(first.source, want, firstHome), a, "unchanged approval keeps its generation");
  assert.equal(checkPlanFolderApproval(first.source, folderTuple, firstHome), true, "a plain request stays boolean");
  const revised = text.replace("- Objective:", "- Objective: revised wording for");
  assert.notEqual(revised, text, "the revision changes the plan digest");
  const second = approvedFolder(t, revised), secondHome = path.dirname(path.dirname(second.dir));
  const b = checkPlanFolderApproval(second.source, want, secondHome);
  assert.match(b, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(b, a, "an approved revised plan with the same tuple is a different generation");
  assert.equal(checkPlanFolderApproval(first.source, { ...want, relativePath: "packages/other" }, firstHome), false);
});
