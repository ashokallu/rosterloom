import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { initCouncilDirectory, parseCouncilConfig, parseCouncilRolePolicy, ROLE_NAMES } from "./council-config.mjs";
import { checkCouncilGate, inspectLegacyRound as checkCouncilRound, checkCouncilRound as checkCurrentRound, inspectLegacyPlan as planCouncilRound, planCouncilRound as planCurrentRound, planDemandRound, resolveCouncil, validateSlices, councilRoleIntent, boundCheckOutput, stringifyCheckOutput } from "./council-round.mjs";
import { continuitySnapshotUsable } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-continuity.mjs";

const writer = { agent: "claude-code", model: "model-a", "reasoning-effort": "high" };
const reviewer = { agent: "codex-acp", model: "model-b", "reasoning-effort": "" };
const second = { agent: "pi", model: "model-c", "reasoning-effort": "" };
function config(overrides = {}) {
  const declaration = { version: 2, roles: Object.fromEntries(ROLE_NAMES.map((role) =>
    [role, overrides[role] ?? { quorum: role === "architect" ? 0 : 1, width: 2,
      seats: [role === "critic" || role === "code-reviewer" ? reviewer : writer] }])) };
  // Production loads membership and policy separately. Keep omitted caps
  // absent for legacy caller fixtures exercising the bounded tier.
  const limits = Object.fromEntries(ROLE_NAMES.map(role => {
    const { seats, ...policy } = declaration.roles[role];
    return [role, { "parallel-agents": policy.width, ...policy }];
  }));
  const policy = parseCouncilRolePolicy(JSON.stringify({ version: 1, roles: limits }));
  if (!policy.ok) return policy;
  for (const role of ROLE_NAMES) {
    if (!Object.hasOwn(declaration.roles[role], "parallel-agents")) delete policy.roles[role]["parallel-agents"];
  }
  return parseCouncilConfig(JSON.stringify(declaration), { rolePolicy: policy.roles });
}
function grantSeat(seat, targetMode = "read-only") {
  return { kind: seat.agent, modelId: seat.model, effortId: seat["reasoning-effort"],
    catalogRevision: "catalog-1", runtimeRevision: "runtime-1", targetMode };
}
const capturedTurn = (counts = {}) => ({ turnPreferences: { parallelAgents:
  Object.fromEntries(ROLE_NAMES.map(role => [role, counts[role] ?? 1])) } });
function input() {
  return { version: 2, outcome: "implement", investigation: { required: false, reason: "Known bounded change" },
    parentExceptions: [{ role: "workhorse", threadId: "thread-1", turnId: "turn-1", authority: "explicit owner implementation exception", reason: "test route is read-only" }],
    threadId: "thread-1", turnId: "turn-1", tier: "bounded", rationale: "one bounded module",
    architectureRequired: false,
    grant: { threadId: "thread-1", turnId: "turn-1", agents: [grantSeat(writer), grantSeat(reviewer), grantSeat(second)] },
    slices: [{ id: "one", files: ["src/one.mjs"], acceptance: "behavior check passes" }] };
}
function admittedInput() {
  const round = input();
  round.parentExceptions = [];
  round.grant.agents[0].targetMode = "isolated-worktree";
  round.writeRoute = { targetMode: "isolated-worktree", sourceBound: true, readback: true, interruptionRestart: true };
  return round;
}
function nativeWriteInput() {
  const round = input();
  round.parentExceptions = [];
  round.grant.agents[0].targetMode = "isolated-worktree";
  return round;
}
function evidence(id, child, producerSeat = writer, judge = reviewer, verdict = "approve") {
  return { ...(child === "parent:codex" ? { worktree: { path: "/parent/checkout", branch: "parent-branch", baseCommit: "base", headCommit: "base", changedFiles: ["src/one.mjs"], complete: true } } : {}),
    artifact: { id, inputs: id === "plan-sha" ? [] : ["plan-sha"], producerChildId: child, producerSeat,
      ...(child === "parent:codex" ? { baseCommit: "base", headCommit: "base" } : {}) }, judgements: [{
    artifactId: id, childId: "judge-" + id, seat: judge, complete: true, verdict, reason: "reviewed exact artifact",
  }] };
}
function completed(round = input()) {
  round.completion = {
    grant: structuredClone(round.grant),
    plan: evidence("plan-sha", "planner-child", writer, reviewer, "accept"),
    slices: [{ id: "one", ...evidence("diff-sha", "parent:codex", null) }], effects: [],
  };
  return round;
}

test("OpenCode model routes use the exact grant rather than one harness-wide runtime version", () => {
  const direct = { agent: "opencode", model: "deepseek/deepseek-v4-flash", "reasoning-effort": "high" };
  const oauth = { agent: "opencode", model: "openai/gpt-5.6-luna", "reasoning-effort": "low" };
  const c = config({ planner: { quorum: 1, width: 2, seats: [direct, oauth] },
    workhorse: { quorum: 1, width: 2, seats: [direct, oauth] } });
  for (const selected of [direct, oauth]) {
    const round = input(); round.tier = "council-worthy";
    round.grant.agents = [grantSeat(selected), grantSeat(reviewer)];
    const result = planCouncilRound(c, round);
    assert.deepEqual(result.roles.planner.seats, [selected]);
    assert.equal(result.roles.workhorse.usable, false);
    assert.equal(result.unavailable.filter((row) => row.role === "planner").length, 1);
  }
  const round = input(); round.grant.agents = [grantSeat(direct)];
  // Removing one provider's route must not silently select another model of
  // the same harness, even if it remains configured and discoverable.
  round.grant.agents[0].modelId = "unavailable-provider/model";
  assert.equal(planCouncilRound(c, round).roles.planner.usable, false);
});

test("owner turn role counts bound planning without waiving quorum or changing project membership", () => {
  const c = config(Object.fromEntries(ROLE_NAMES.map(role => [role,
    { quorum: 1, width: 3, 'parallel-agents': 3, seats: [writer, reviewer, second] }])));
  const before = structuredClone(c), round = input(); round.version = 3;
  for (const agent of round.grant.agents) Object.assign(agent, { targetMode: 'isolated-worktree' });
  const parallelAgents = Object.fromEntries(ROLE_NAMES.map(role => [role, ['planner', 'critic'].includes(role) ? 2 : 0]));
  round.grant.councilWorkflow = { turnPreferences: { parallelAgents } };
  const result = resolveCouncil(c, round.grant, round);
  assert.equal(result.ok, true);
  for (const role of ROLE_NAMES) {
    assert.equal(result.roles[role]['parallel-agents'], parallelAgents[role]);
    assert.equal(result.roles[role].quorum, 1);
    assert.equal(result.roles[role].usable, parallelAgents[role] > 0);
    assert.equal(result.roles[role].seats.length, parallelAgents[role]);
  }
  assert.match(result.roles.workhorse.reason, /not requested.*required gates remain held/);
  assert.deepEqual(c, before);
  const limited = structuredClone(c);
  const membershipOnly = structuredClone(c);
  for (const role of ROLE_NAMES) {
    membershipOnly.roles[role] = { seats: c.roles[role].seats };
  }
  const defaults = resolveCouncil(membershipOnly, round.grant, round);
  assert.equal(defaults.ok, true);
  assert.equal(defaults.roles.planner.configuredWidth, 4);
  assert.equal(defaults.roles.critic.configuredParallel, 2);
  const obsolete = parseCouncilConfig(JSON.stringify({ version: 2, roles: c.roles }));
  assert.equal(obsolete.roles.critic.width, 2);
  for (const version of [2, 3]) {
    const bounded = structuredClone(c);
    const request = { ...structuredClone(round), tier: "bounded", version };
    delete request.grant.councilWorkflow.turnPreferences.parallelAgents.planner;
    Object.assign(bounded.roles.planner, { width: 4, quorum: 2, "parallel-agents": undefined });
    const result = resolveCouncil(bounded, request.grant, request);
    assert.equal(result.roles.planner.width, 2);
    assert.equal(result.roles.planner.quorum, 2);
    assert.equal(result.roles.planner["parallel-agents"], 1);
    assert.equal(result.roles.planner.usable, version === 3);
  }
  Object.assign(limited.roles.critic, { quorum: 3, "parallel-agents": 2 });
  const capped = resolveCouncil(limited, round.grant, round);
  assert.equal(capped.ok, true);
  assert.equal(capped.roles.critic.quorum, 3);
  assert.equal(capped.roles.critic.reason, null);
  assert.equal(capped.roles.critic.configuredParallel, 2);
  assert.equal(capped.roles.critic.seats.length, 2);
  const tooWide = structuredClone(round);
  tooWide.grant.councilWorkflow.turnPreferences.parallelAgents.critic = 3;
  assert.equal(resolveCouncil(limited, tooWide.grant, tooWide).ok, false);
  limited.roles.critic.quorum = 4;
  assert.equal(resolveCouncil(limited, round.grant, round).ok, false);
  const noExplicitParallel = structuredClone(c); delete noExplicitParallel.roles.planner['parallel-agents'];
  assert.equal(resolveCouncil(noExplicitParallel, round.grant, round).roles.planner.seats.length, 2, 'owner count overrides the one-Planner heuristic');
  for (const invalid of [-1, 4, '2', 0.5, null]) {
    parallelAgents.planner = invalid;
    assert.equal(resolveCouncil(c, round.grant, round).ok, false, 'reject invalid or over-cap counts');
  }
});

test("changing role counts invalidates completion even when exact tuples are unchanged", () => {
  const round = input();
  round.grant.councilWorkflow = { turnPreferences: { parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, 1])) } };
  completed(round);
  round.grant.councilWorkflow.turnPreferences.parallelAgents.workhorse = 0;
  const result = checkCouncilRound(config(), round);
  assert.equal(result.readyToClose, false);
  assert.ok(result.errors.some(error => error.includes('completion grant differs')));
});

test("runtime or catalog changes invalidate completion even when agent/model/effort stay the same", () => {
  for (const key of ["catalogRevision", "runtimeRevision", "modelId", "effortId", "targetMode"]) {
    const round = completed();
    round.grant.agents[2][key] = key === "targetMode" ? "isolated-worktree" : "changed";
    const result = checkCouncilRound(config(), round);
    assert.equal(result.readyToClose, false, key);
    assert.ok(result.errors.some((error) => error.includes("completion grant differs")), key);
  }
  const absent = completed(); delete absent.completion.grant;
  assert.equal(checkCouncilRound(config(), absent).readyToClose, false);
  const reordered = completed(); reordered.grant.agents.reverse();
  assert.equal(checkCouncilRound(config(), reordered).readyToClose, true);
  const newTurn = completed(); newTurn.turnId = newTurn.grant.turnId = "next-turn";
  assert.equal(checkCouncilRound(config(), newTurn).readyToClose, false);
});

test("Pi route loss is scoped to the selected tuple, preserving other admitted read-only roles", () => {
  // A selected Pi DeepSeek route cannot make an unavailable Pi xAI route ready.
  const deepseek = { agent: "pi", model: "deepseek/deepseek-flash", "reasoning-effort": "off" };
  const xai = { agent: "pi", model: "xai/grok-4.6", "reasoning-effort": "high" };
  const c = config({ planner: { quorum: 1, width: 1, seats: [deepseek] },
    critic: { quorum: 1, width: 1, seats: [xai] },
    workhorse: { quorum: 1, width: 1, seats: [deepseek] } });
  const round = input();
  round.grant.agents = [grantSeat(deepseek), grantSeat(reviewer)];
  const result = planCouncilRound(c, round);
  assert.deepEqual(result.roles.planner.seats, [deepseek]);
  assert.equal(result.roles.critic.usable, false);
  assert.equal(result.roles["code-reviewer"].usable, true);
  assert.equal(result.roles.workhorse.usable, false);
  assert.deepEqual(result.pendingVerification, []);
  assert.equal(result.closeBlocked, true);

  const reviewerUnavailable = config({ "code-reviewer": { quorum: 1, width: 1, seats: [xai] } });
  assert.equal(planCouncilRound(reviewerUnavailable, round).closeBlocked, true,
    "Pi's remaining read-only routes cannot replace an unavailable required reviewer");
});

test("OpenCode needs a selected write target for a workhorse", () => {
  const opencode = { agent: "opencode", model: "deepseek/deepseek-v4-flash", "reasoning-effort": "high" };
  const c = config({ planner: { quorum: 1, width: 1, seats: [opencode] }, workhorse: { quorum: 1, width: 1, seats: [opencode] } });
  const round = input(); round.grant.agents = [grantSeat(opencode), grantSeat(reviewer)];
  assert.equal(planCouncilRound(c, round).roles.workhorse.usable, false);
  round.grant.agents[0].targetMode = "isolated-worktree";
  assert.equal(planCouncilRound(c, round).roles.workhorse.usable, true);
});

test("renewed Pi xAI grant restores its exact read-only seat without conferring a write role", () => {
  const xai = { agent: "pi", model: "xai/grok-4.6", "reasoning-effort": "high" };
  const sibling = { ...xai, model: "xai/grok-4.7" };
  const c = config({ planner: { quorum: 1, width: 2, seats: [xai, sibling] },
    workhorse: { quorum: 1, width: 1, seats: [xai] } });
  const round = input();
  round.grant.agents = [grantSeat(xai), grantSeat(reviewer)];
  round.grant.agents[0].runtimeRevision = "renewed-xai-runtime";
  const result = planCouncilRound(c, round);
  assert.deepEqual(result.roles.planner.seats, [xai]);
  assert.equal(result.roles.workhorse.usable, false);
  assert.ok(result.unavailable.some((row) => row.role === "planner" && row.seat.model === sibling.model));
  round.grant.agents[0].effortId = "low";
  assert.equal(planCouncilRound(c, round).roles.planner.usable, false);
});

test("current native read-only grant blocks despite a writable panel selection", () => {
  const round = admittedInput();
  round.grant.agents[0].targetMode = "read-only";
  const result = planCouncilRound(config(), round);
  assert.equal(result.ok, true);
  assert.equal(result.roles.workhorse.usable, false);
  assert.match(result.firstLine, /^Codex orchestrates/);
  assert.equal(result.closeBlocked, true);
  assert.equal(result.batches[0][0].targetMode, "unavailable");
  assert.equal(result.batches[0][0].writer, null);
  assert.ok(result.unavailable.some((row) => row.reason === "write access was not selected for this agent"));
  assert.equal(result.dispatchOrder, "fan-out independent work, join before dependencies");
});

test("ordinary native signed-write grants need no legacy route fixture or resume claim", () => {
  const round = nativeWriteInput();
  round.grant.recoveryCapabilities = { nativeResume: "unqualified", automaticReplay: false };
  const result = checkCouncilRound(config(), round);
  assert.equal(result.roles.workhorse.usable, true);
  assert.deepEqual(result.roles.workhorse.seats, [writer]);
  assert.equal(result.dispatchBlocked, false);
  assert.equal(result.closeBlocked, false);
  assert.equal(result.batches[0][0].targetMode, "isolated-worktree");
});

test("current-checkout planning carries the selected write target", () => {
  const round = nativeWriteInput(); round.grant.agents[0].targetMode = "current-branch";
  const result = planCouncilRound(config(), round);
  assert.equal(result.roles.workhorse.usable, true);
  assert.equal(result.batches[0][0].targetMode, "current-branch");
});

test("Muse Main and Contributor are selected by their own ordinary write grants", () => {
  const main = { agent: "muse", model: "muse-spark-1.3", "reasoning-effort": "max" };
  const contributor = { ...main, model: "muse-spark-1.3-contributor" };
  const c = config({ planner: { quorum: 1, width: 1, seats: [main] },
    workhorse: { quorum: 1, width: 2, seats: [main, contributor] } });
  const round = nativeWriteInput();
  round.grant.agents = [grantSeat(main, "isolated-worktree"), grantSeat(contributor, "isolated-worktree"), grantSeat(reviewer)];
  assert.deepEqual(planCouncilRound(c, round).roles.workhorse.seats, [main, contributor]);
  round.grant.agents[1].targetMode = "read-only";
  assert.deepEqual(planCouncilRound(c, round).roles.workhorse.seats, [main]);
  round.grant.agents[0].effortId = "high";
  assert.equal(planCouncilRound(c, round).roles.workhorse.usable, false);
});

test("native writes require the owner-selected write target", () => {
  const round = nativeWriteInput();
  assert.equal(planCouncilRound(config(), round).roles.workhorse.usable, true);
  round.grant.agents[0].targetMode = "read-only";
  assert.equal(planCouncilRound(config(), round).roles.workhorse.usable, false);
});





test("exact task, turn, model, effort and current revision evidence are required", () => {
  const round = input();
  for (const key of ["threadId", "turnId"]) {
    const other = structuredClone(round); other.grant[key] = "stale";
    assert.equal(resolveCouncil(config(), other.grant, other).ok, false);
  }
  for (const key of ["modelId", "effortId", "catalogRevision", "runtimeRevision", "targetMode"]) {
    const other = structuredClone(round); other.grant.agents[0][key] = "";
    const result = resolveCouncil(config(), other.grant, other);
    assert.equal(result.roles.planner.usable, false, key);
  }
  round.grant.agents.push(grantSeat(writer));
  assert.equal(resolveCouncil(config(), round.grant, round).roles.planner.usable, false);
  const absentEffort = input(); delete absentEffort.grant.agents[1].effortId;
  assert.equal(resolveCouncil(config(), absentEffort.grant, absentEffort).roles["code-reviewer"].usable, false);
});



test("bounded tier limits planners, zero reviewers never erase review, and zero architect skips", () => {
  const c = config({ planner: { quorum: 1, width: 2, seats: [writer, second] },
    "code-reviewer": { quorum: 0, width: 1, seats: [] } });
  const round = input();
  const result = planCouncilRound(c, round);
  assert.deepEqual(result.roles.planner.seats, [writer]);
  assert.equal(result.closeBlocked, true);
  assert.equal(result.architectureSkipped, true);
  round.tier = "council-worthy";
  assert.equal(planCouncilRound(c, round).roles.planner.seats.length, 2);
});

test("partial/empty grant blocks unavailable producers and judges", () => {
  const round = input(); round.grant.agents = [];
  const result = planCouncilRound(config(), round);
  assert.equal(result.roles.planner.usable, false);
  assert.equal(result.closeBlocked, true);
  assert.deepEqual(result.pendingVerification, []);
  assert.match(result.firstLine, /^Codex writes/);
});

test("slice paths reject overlap, traversal, Git metadata, wildcard ambiguity and dependency cycles", () => {
  const slice = (id, files, dependsOn) => ({ id, files, acceptance: "passes", dependsOn });
  for (const files of [["../secret"], ["/etc/x"], ["src//x"], [".git/config"], ["src/*"], ["src", "src/a"]]) {
    assert.equal(validateSlices([slice("one", files)]).ok, false, files.join(","));
  }
  assert.equal(validateSlices([slice("one", ["src"]), slice("two", ["src/a"])]).ok, false);
  assert.equal(validateSlices([slice("one", ["a"], ["two"]), slice("two", ["b"], ["one"])]).ok, false);
  assert.equal(validateSlices([slice("one", ["a"]), slice("two", ["b"], ["one"])]).ok, true);
});

test("simulated admitted writers partition within width with dependency barriers and fresh children", () => {
  const round = admittedInput();
  round.grant.agents[2].targetMode = "isolated-worktree";
  round.slices.push({ id: "two", files: ["b"], acceptance: "passes" },
    { id: "three", files: ["c"], acceptance: "passes", dependsOn: ["one"] });
  const result = planCouncilRound(config({ workhorse: { quorum: 1, width: 2, seats: [writer, second] } }), round);
  assert.equal(result.ok, true);
  assert.deepEqual(result.batches.map((batch) => batch.map((slice) => slice.id)), [["one", "two"], ["three"]]);
  assert.deepEqual(result.batches[0].map((slice) => slice.writer), [writer, second]);
  assert.ok(result.batches.flat().every((slice) => slice.requiresFreshChild));
});

test("gates require exact artifact, completed readback, distinct session, current seat and quorum", () => {
  const args = { kind: "slice", ...evidence("a", "producer"), seats: [reviewer], quorum: 1 };
  assert.equal(checkCouncilGate(args).state, "passed");
  for (const change of [{ childId: "producer" }, { childId: "parent:codex" }, { artifactId: "stale" }, { complete: false },
    { reason: "" }, { verdict: "looks good" }, { seat: writer }]) {
    const bad = structuredClone(args); Object.assign(bad.judgements[0], change);
    assert.equal(checkCouncilGate(bad).ok, false, JSON.stringify(change));
  }
  assert.equal(checkCouncilGate({ ...args, judgements: [] }).ok, false);
  assert.equal(checkCouncilGate({ ...args, judgements: [...args.judgements, ...args.judgements] }).ok, false);
});

test("same model in a separate session is weaker independence; self-review is never accepted", () => {
  const args = { kind: "plan", ...evidence("a", "producer", writer, writer, "accept"), seats: [writer], quorum: 1 };
  assert.deepEqual(checkCouncilGate(args).weakerIndependence, ["judge-a"]);
  args.judgements[0].childId = "producer";
  assert.equal(checkCouncilGate(args).ok, false);
});

test("revise, reject, blocking and changes-requested halt even with a parent override rationale", () => {
  for (const [verdict, state] of [["revise", "revision-required"], ["reject", "rejected"]]) {
    assert.equal(checkCouncilGate({ kind: "plan", ...evidence("a", "p", writer, reviewer, verdict), seats: [reviewer], quorum: 1 }).state, state);
  }
  const args = { kind: "slice", ...evidence("a", "p", writer, reviewer, "changes-requested"), seats: [reviewer], quorum: 1 };
  assert.equal(checkCouncilGate(args).state, "changes-requested");
  assert.equal(checkCouncilGate({ ...args, overrideReason: "non-blocking style issue deferred explicitly" }).state, "changes-requested");
  args.judgements[0].verdict = "blocking";
  assert.equal(checkCouncilGate({ ...args, overrideReason: "ignore" }).state, "blocked-owner-decision");
});

test("complete read-only council with parent writer passes offline close; no completion is only planned", () => {
  assert.equal(checkCouncilRound(config(), input()).readyToClose, false);
  const result = checkCouncilRound(config(), completed());
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.readyToClose, true);
  assert.match(result.evidenceBoundary, /offline checks only/);
});

test("missing judge, stale result, reused judge and unauthorized effects block close", () => {
  for (const mutate of [
    (round) => { round.completion.slices[0].judgements = []; },
    (round) => { round.completion.slices[0].artifact.id = "new-diff"; },
    (round) => { round.completion.slices[0].judgements[0].childId = "judge-plan-sha"; },
    (round) => { round.completion.effects = [{ effect: "push", authorized: true }]; },
    (round) => { round.completion.slices.push(round.completion.slices[0]); },
    (round) => { round.grant.agents = round.grant.agents.filter((entry) => entry.kind !== reviewer.agent); },
  ]) {
    const round = completed(); mutate(round);
    assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  }
  const round = completed();
  round.completion.effects = [{ effect: "commit", authorized: true, target: "branch-name", authority: "owner request",
    threadId: round.threadId, turnId: round.turnId, artifactIds: ["diff-sha"] }];
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  round.completion.effects[0].turnId = "previous-turn";
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("simulated full writer loop requires isolated readback and exact owned files before close", () => {
  const round = completed(admittedInput());
  const result = round.completion.slices[0];
  result.artifact.producerChildId = "writer-child";
  result.artifact.producerSeat = writer;
  result.artifact.baseCommit = "base-sha";
  result.artifact.headCommit = "head-sha";
  result.worktree = { path: "/isolated/child", branch: "slice-one", baseCommit: "base-sha", headCommit: "head-sha",
    changedFiles: ["src/one.mjs"], isolatedClone: true, complete: true };
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  result.worktree.changedFiles.push("unowned.mjs");
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  result.worktree.changedFiles = ["src/one.mjs"];
  result.worktree.isolatedClone = false;
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("critic self-judgment never passes even when labeled Pending Verification", () => {
  const c = config({ critic: { quorum: 1, width: 1, seats: [] } });
  const round = completed();
  round.completion.plan.judgements = [];
  round.completion.plan.fallbackVerdict = "accept";
  round.completion.plan.fallbackReason = "parent asserts approval";
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
});

test("every selected judge must finish, even when one approval already meets quorum", () => {
  const c = config({ "code-reviewer": { quorum: 1, width: 2, seats: [reviewer, second] } });
  const round = completed();
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
  round.completion.slices[0].judgements.push({ ...round.completion.slices[0].judgements[0],
    childId: "second-judge", seat: second });
  assert.equal(checkCouncilRound(c, round).readyToClose, true);
  round.completion.slices[0].judgements[1].verdict = "blocking";
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
});

test("trivial rounds use a workhorse unless the owner explicitly excepts it", () => {
  const round = completed(); round.tier = "trivial";
  delete round.completion.plan;
  round.completion.slices[0].artifact.inputs = [];
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  round.completion.slices[0].artifact.producerChildId = "unplanned-writer";
  round.completion.slices[0].artifact.producerSeat = writer;
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("planner fan-out accounts for all independent completed producers of the joined plan", () => {
  const c = config({ planner: { quorum: 1, width: 2, seats: [writer, second] } });
  const round = completed(); round.tier = "council-worthy";
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
  round.completion.plan.artifact.producers = [
    { childId: "planner-child", seat: writer, complete: true },
    { childId: "second-planner", seat: second, complete: true },
  ];
  assert.equal(checkCouncilRound(c, round).readyToClose, true);
  round.completion.plan.judgements[0].childId = "second-planner";
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
});

test("a changed integration HEAD or base invalidates the judged artifact", () => {
  const round = completed(admittedInput());
  const slice = round.completion.slices[0];
  Object.assign(slice.artifact, { producerChildId: "writer-child", producerSeat: writer,
    baseCommit: "base", headCommit: "head" });
  slice.worktree = { path: "/isolated/child", branch: "branch", baseCommit: "base", headCommit: "head",
    changedFiles: ["src/one.mjs"], isolatedClone: true, complete: true };
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  slice.worktree.headCommit = "new-head";
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  slice.worktree.headCommit = "head"; slice.worktree.baseCommit = "new-base";
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("isolated slices reject nested clone roots and producer sessions reused across roles", () => {
  const round = completed(admittedInput());
  const slice = round.completion.slices[0];
  Object.assign(slice.artifact, { producerChildId: "writer-child", producerSeat: writer,
    baseCommit: "base", headCommit: "head" });
  slice.worktree = { path: "/isolated/child", branch: "branch", baseCommit: "base", headCommit: "head",
    changedFiles: ["src/one.mjs"], isolatedClone: true, complete: true };
  slice.artifact.producerChildId = "planner-child";
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  slice.artifact.producerChildId = "writer-child";
  round.slices.push({ id: "two", files: ["src/two.mjs"], acceptance: "passes" });
  const secondSlice = { id: "two", ...evidence("second-diff", "second-writer", writer),
    worktree: { ...slice.worktree, path: "/isolated/child/nested", changedFiles: ["src/two.mjs"] } };
  Object.assign(secondSlice.artifact, { baseCommit: "base", headCommit: "head" });
  round.completion.slices.push(secondSlice);
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  secondSlice.worktree.path = "/isolated/second";
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
});

test("malformed supplied evidence fails closed without an uncaught exception", () => {
  for (const mutate of [
    (round) => { round.completion.slices[0].judgements = {}; },
    (round) => { round.completion.slices[0].judgements = [null]; },
    (round) => { round.completion.slices[0].artifact.producers = [null]; },
    (round) => { round.completion.slices[0].artifact.producers = {}; },
  ]) {
    const round = completed(admittedInput()); mutate(round);
    assert.equal(checkCouncilRound(config(), round).ok, false);
  }
});

test("architecture phase needs its own artifact and fresh critic before close", () => {
  const c = config({ architect: { quorum: 1, width: 1, seats: [writer] } });
  const round = completed(); round.architectureRequired = true;
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
  round.completion.architecture = evidence("adr-sha", "architect-child", writer, reviewer, "accept");
  round.completion.slices[0].artifact.inputs = ["adr-sha"];
  assert.equal(checkCouncilRound(c, round).readyToClose, true);
  round.completion.architecture.judgements[0].verdict = "revise";
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
});

test("offline CLI consumes initialized project and packet and rejects malformed/failed completion", () => {
  const directory = mkdtempSync(join(tmpdir(), "council-round-test-"));
  try {
    initCouncilDirectory(directory);
    const c = config();
    writeFileSync(join(directory, ".codex-council", "config.jsonc"), JSON.stringify({ version: 2, roles: c.roles }));
    const packet = join(directory, "round.json");
    const script = fileURLToPath(new URL("./council-round.mjs", import.meta.url));
    const run = (...flags) => spawnSync(process.execPath, [script, "--check", directory, packet, ...flags], { encoding: "utf8" });
    writeFileSync(packet, JSON.stringify(input()));
    assert.equal(run().status, 1, "legacy packets are inspection-only, never execution or acceptance");
    assert.equal(run("--require-ready").status, 1);
    assert.equal(run("--surprise").status, 1);
    writeFileSync(packet, JSON.stringify(completed()));
    assert.equal(run("--require-ready").status, 1);
    assert.equal(JSON.parse(run().stdout).legacyInspection, true);
    writeFileSync(packet, "{");
    assert.equal(run().status, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function diagnostic() {
  const round = input();
  round.outcome = "investigate";
  round.investigation = { required: true, reason: "Adapter failure has unknown cause" };
  delete round.slices;
  round.parentExceptions = [];
  return round;
}
function report() {
  return { ...evidence("report-sha", "investigator-child", writer, reviewer, "accept"),
    artifact: { id: "report-sha", inputs: [], producerChildId: "investigator-child", producerSeat: writer },
    summary: "Source evidence identifies failure boundary; live behavior remains unverified", readyForPlanning: true };
}

test("unknown problem routes investigation, critic, then close without inventing implementation", () => {
  const round = diagnostic();
  let result = checkCouncilRound(config(), round);
  assert.equal(result.ok, true);
  assert.equal(result.closeBlocked, false, "unavailable workhorse is irrelevant to diagnosis");
  assert.equal(result.nextAction.role, "investigator");
  round.completion = { grant: structuredClone(round.grant), investigation: report() };
  delete round.completion.investigation.judgements;
  result = checkCouncilRound(config(), round);
  assert.equal(result.nextAction.role, "critic");
  assert.equal(result.readyToClose, false);
  round.completion.investigation = report();
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  round.slices = [];
  assert.equal(checkCouncilRound(config(), round).ok, false);
});

test("diagnostic report and planner cannot be dispatched past an incomplete or disputed gate", () => {
  const round = diagnostic(); round.outcome = "plan";
  round.completion = { grant: structuredClone(round.grant), investigation: report() };
  let result = checkCouncilRound(config(), round);
  assert.deepEqual(result.nextAction, { phase: "plan", role: "planner", action: "produce", inputs: ["report-sha"] });
  round.completion.plan = evidence("plan-sha", "planner-child", writer, reviewer, "accept");
  round.completion.plan.artifact.inputs = ["report-sha"];
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  for (const mutate of [
    (r) => { delete r.completion.investigation; },
    (r) => { r.completion.investigation.judgements = []; },
    (r) => { r.completion.investigation.judgements[0].complete = false; },
    (r) => { r.completion.investigation.judgements[0].verdict = "revise"; },
    (r) => { r.completion.investigation.readyForPlanning = false; },
    (r) => { r.completion.plan.artifact.inputs = ["stale-report"]; },
    (r) => { r.completion.investigation.artifact.id = "revised-report"; },
  ]) {
    const bad = structuredClone(round); mutate(bad);
    const checked = checkCouncilRound(config(), bad);
    assert.equal(checked.readyToClose, false);
    assert.equal(checked.dispatchBlocked, true);
  }
});

test("inconclusive investigation can finish diagnosis but cannot unlock planning", () => {
  const round = diagnostic();
  round.completion = { grant: structuredClone(round.grant), investigation: report() };
  round.completion.investigation.readyForPlanning = false;
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  round.outcome = "plan";
  const result = checkCouncilRound(config(), round);
  assert.equal(result.readyToClose, false);
  assert.equal(result.nextAction.state, "inconclusive");
});

test("no unavailable producer silently becomes Codex, including trivial tasks", () => {
  for (const tier of ["trivial", "bounded", "council-worthy"]) {
    const round = input(); round.tier = tier; round.parentExceptions = [];
    const result = checkCouncilRound(config(), round);
    assert.equal(result.closeBlocked, true);
    assert.equal(result.dispatchBlocked, true);
    assert.equal(result.batches[0][0].targetMode, "unavailable");
  }
  const round = diagnostic();
  const absent = config({ investigator: { quorum: 0, width: 1, seats: [] } });
  assert.equal(checkCouncilRound(absent, round).closeBlocked, true);
  round.parentExceptions = [{ role: "investigator", authority: "owner explicitly asks parent to investigate", reason: "no admitted seat", threadId: round.threadId, turnId: round.turnId }];
  assert.equal(checkCouncilRound(absent, round).nextAction.role, "Codex");
  for (const role of ["critic", "code-reviewer", "*", "planner"]) {
    round.parentExceptions[0].role = role;
    assert.equal(checkCouncilRound(absent, round).ok, false, role);
  }
});

test("required architecture cannot silently disappear because the role is disabled", () => {
  const round = completed(); round.architectureRequired = true;
  assert.equal(checkCouncilRound(config(), round).closeBlocked, true);
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("accepted planning unlocks slice preparation without invented files", () => {
  const round = completed(); delete round.slices; delete round.completion.slices;
  const result = checkCouncilRound(config(), round);
  assert.equal(result.ok, true);
  assert.equal(result.readyToClose, false);
  assert.deepEqual(result.nextAction, { phase: "implement", role: "Codex", action: "prepare-slices", inputs: ["plan-sha"] });
});

test("commit evidence requires exact reviewed artifacts and explicit current authority", () => {
  const round = completed();
  round.completion.effects = [{ effect: "commit", authorized: true, target: "branch", authority: "owner commit request",
    threadId: round.threadId, turnId: round.turnId, artifactIds: ["diff-sha"] }];
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  for (const mutate of [
    (r) => { r.completion.effects[0].artifactIds = ["old-diff"]; },
    (r) => { delete r.completion.effects[0].authority; },
    (r) => { r.completion.slices[0].judgements = []; },
    (r) => { r.completion.slices[0].judgements[0].verdict = "changes-requested"; },
  ]) {
    const bad = structuredClone(round); mutate(bad);
    assert.equal(checkCouncilRound(config(), bad).readyToClose, false);
  }
});

test("synchronous slice actions identify the exact worker or reviewer assignment", () => {
  const round = completed();
  round.completion.slices = [];
  assert.deepEqual(checkCouncilRound(config(), round).nextAction,
    { phase: "slice", role: "Codex", action: "produce", inputs: ["plan-sha"], sliceId: "one" });
  round.completion.slices = [{ id: "one", ...evidence("diff-sha", "parent:codex", null) }];
  delete round.completion.slices[0].judgements;
  assert.deepEqual(checkCouncilRound(config(), round).nextAction,
    { phase: "slice", role: "code-reviewer", action: "judge", artifactId: "diff-sha", sliceId: "one" });
});

test("null completion, authority exceptions and effect records fail closed", () => {
  for (const mutate of [
    (r) => { r.completion = null; },
    (r) => { r.parentExceptions = null; },
    (r) => { r.completion.effects = null; },
    (r) => { r.completion.effects = {}; },
    (r) => { r.parentExceptions[0].turnId = "old-turn"; },
    (r) => { r.parentExceptions[0].authority = ""; },
    (r) => { r.parentExceptions.push(r.parentExceptions[0]); },
  ]) {
    const round = completed(); mutate(round);
    assert.equal(checkCouncilRound(config(), round).ok, false);
  }
});

test("explicit parent exception preserves checkout readback and path ownership checks", () => {
  assert.equal(checkCouncilRound(config(), completed()).readyToClose, true);
  for (const mutate of [
    (r) => { delete r.completion.slices[0].worktree; },
    (r) => { r.completion.slices[0].worktree.changedFiles = ["outside.mjs"]; },
    (r) => { r.completion.slices[0].worktree.changedFiles = ["../outside"]; },
    (r) => { r.completion.slices[0].worktree.complete = false; },
    (r) => { r.completion.slices[0].worktree.headCommit = "changed"; },
  ]) {
    const round = completed(); mutate(round);
    assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  }
});

test("later independent slice evidence waits for the earlier slice's review by design", () => {
  const round = completed();
  round.slices.push({ id: "two", files: ["src/two.mjs"], acceptance: "passes" });
  const later = { id: "two", ...evidence("later-diff", "parent:codex", null) };
  later.worktree.changedFiles = ["src/two.mjs"];
  round.completion.slices.push(later);
  assert.equal(checkCouncilRound(config(), round).readyToClose, true, "parent can reuse its checkout serially");
  round.completion.slices[0].judgements = [];
  const result = checkCouncilRound(config(), round);
  assert.equal(result.dispatchBlocked, true);
  assert.ok(result.errors.some((error) => error.includes("dependent work appeared")));
  assert.equal(result.nextAction.sliceId, "one");
});

test("owner can explicitly assign required architecture to parent without skipping its critic gate", () => {
  const round = completed(); round.architectureRequired = true;
  assert.equal(checkCouncilRound(config(), round).closeBlocked, true);
  round.parentExceptions.push({ role: "architect", threadId: round.threadId, turnId: round.turnId,
    authority: "owner explicitly assigns architecture to parent", reason: "architect seat disabled" });
  let result = checkCouncilRound(config(), round);
  assert.equal(result.closeBlocked, false);
  assert.equal(result.readyToClose, false, "required architecture artifact is still missing");
  round.completion.architecture = evidence("architecture", "parent:codex", null, reviewer, "accept");
  round.completion.slices[0].artifact.inputs = ["architecture"];
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  round.completion.architecture.judgements = [];
  assert.equal(checkCouncilRound(config(), round).readyToClose, false, "exception never waives independent judgment");
});

test("bounded planner width cannot silently lower configured quorum", () => {
  const c = config({ planner: { quorum: 2, width: 2, seats: [writer, second] } });
  const round = input();
  assert.equal(planCouncilRound(c, round).roles.planner.availableCount, 2);
  assert.equal(planCouncilRound(c, round).roles.planner.quorum, 2);
  assert.equal(planCouncilRound(c, round).closeBlocked, true);
  round.tier = "council-worthy";
  round.rationale = "Configured quorum requires two independent planning perspectives";
  assert.equal(planCouncilRound(c, round).roles.planner.seats.length, 2);
  assert.equal(planCouncilRound(c, round).closeBlocked, false);
});

function recovery(round, role, extra = {}) {
  return { role, reason: "No usable route remains", diagnosis: "Transport unavailable; root cause unconfirmed",
    evidence: "Exact host readback and bounded recovery result", attempts: 1, outcome: "attempt-failed",
    threadId: round.threadId, turnId: round.turnId, ...(role === "workhorse" ? { writerState: "not-started" } : {}), ...extra };
}
function selfReviewed(phase) {
  phase.judgements = [];
  phase.selfReview = { artifactId: phase.artifact.id, complete: true, verdict: "pass", reason: "Deliberate local check; independent review unavailable",
    checks: [{ check: "Targeted acceptance checks", result: "passed" }] };
  return phase;
}
function outage() {
  const round = completed();
  round.grant.agents = []; round.completion.grant = structuredClone(round.grant);
  round.parentExceptions = [];
  round.recovery = ["planner", "critic", "workhorse", "code-reviewer"].map((role) => recovery(round, role));
  round.completion.plan.artifact.producerChildId = "parent:codex";
  delete round.completion.plan.artifact.producerSeat;
  selfReviewed(round.completion.plan); selfReviewed(round.completion.slices[0]);
  return round;
}

test("total outage continues locally after bounded diagnosis without a new owner exception", () => {
  const round = outage();
  const result = checkCouncilRound(config(), round);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.readyToClose, true);
  assert.equal(result.localWorkComplete, true);
  assert.equal(result.independentReviewComplete, false);
  assert.equal(result.verification, "self-reviewed-only");
  assert.equal(result.pendingVerification.length, 2);
  assert.match(result.firstLine, /after bounded council recovery/);
  assert.ok(result.gates.every((gate) => gate.independent === false));
});

test("missing recovery routes Codex to availability diagnosis, not an owner permission prompt", () => {
  const round = input(); round.grant.agents = []; round.parentExceptions = [];
  const result = checkCouncilRound(config(), round);
  assert.equal(result.nextAction.action, "diagnose-availability");
  assert.equal(result.nextAction.role, "Codex");
  assert.deepEqual(result.recoveryNeeded, ["planner", "critic", "workhorse", "code-reviewer"]);
});

test("partial session outage selects another exact eligible seat before parent fallback", () => {
  const round = input();
  const c = config({ planner: { quorum: 1, width: 2, seats: [writer, second] } });
  round.seatFailures = [{ role: "planner", seat: writer, reason: "Session closed", evidence: "host child readback",
    threadId: round.threadId, turnId: round.turnId }];
  round.recovery = [recovery(round, "planner")];
  const result = planCouncilRound(c, round);
  assert.deepEqual(result.roles.planner.seats, [second]);
  assert.equal(result.phases.find((phase) => phase.name === "plan").parent, false);
  assert.equal(result.fallbackRoles.includes("planner"), false);
});

test("unknown worker release prevents parent takeover and replacement writes", () => {
  const round = outage();
  round.recovery.find((row) => row.role === "workhorse").writerState = "uncertain";
  assert.equal(checkCouncilRound(config(), round).localWorkComplete, false);
  assert.match(checkCouncilRound(config(), round).blockers.join(";"), /previous writer state is uncertain/);
  const other = admittedInput();
  other.seatFailures = [{ role: "workhorse", seat: writer, reason: "Lost response", evidence: "host state uncertain", writerState: "uncertain",
    threadId: other.threadId, turnId: other.turnId }];
  other.parentExceptions = [{ role: "workhorse", authority: "owner permits local coding", reason: "route down", threadId: other.threadId, turnId: other.turnId }];
  assert.equal(planCouncilRound(config(), other).closeBlocked, true, "explicit authority cannot settle an old writer");
});

test("fallback self-review requires exact artifact and passing observed checks", () => {
  for (const mutate of [
    (r) => { r.completion.plan.selfReview.artifactId = "old"; },
    (r) => { r.completion.plan.selfReview.complete = false; },
    (r) => { r.completion.plan.selfReview.checks = []; },
    (r) => { r.completion.plan.selfReview.checks[0].result = "failed"; },
    (r) => { r.completion.plan.selfReview.checks[0].result = "not-run"; },
    (r) => { r.completion.plan.selfReview.verdict = "revise"; },
  ]) {
    const round = outage(); mutate(round);
    assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  }
  const available = completed(); selfReviewed(available.completion.plan);
  assert.equal(checkCouncilRound(config(), available).readyToClose, false);
});

test("fallback cannot erase independent dissent or manufacture parent independent approval", () => {
  for (const verdict of ["changes-requested", "blocking", "reject", "revise"]) {
    const round = outage();
    round.completion.slices[0].judgements = evidence("diff-sha", "parent:codex", null, reviewer, verdict).judgements;
    assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  }
  const round = outage();
  round.completion.plan.judgements = [{ artifactId: "plan-sha", childId: "parent:codex", verdict: "accept", complete: true, reason: "self-approval", seat: reviewer }];
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("independent approval requirement blocks only the requested effect, not finished local work", () => {
  const round = outage();
  round.completion.effects = [{ effect: "commit", authorized: true, authority: "owner asks local commit", target: "branch",
    artifactIds: ["diff-sha"], threadId: round.threadId, turnId: round.turnId }];
  assert.equal(checkCouncilRound(config(), round).effectsBlocked, true);
  round.completion.effects[0].requiresIndependentReview = false;
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  round.completion.effects[0].requiresIndependentReview = true;
  const result = checkCouncilRound(config(), round);
  assert.equal(result.localWorkComplete, true);
  assert.equal(result.readyToClose, false);
  assert.equal(result.effectsBlocked, true);
  assert.equal(result.dispatchBlocked, true);
  round.completion.effects[0].requiresIndependentReview = "yes";
  assert.equal(checkCouncilRound(config(), round).ok, false);
});

test("recovery does not change configured quorum or enable a disabled architecture seat", () => {
  const round = input(); round.recovery = [recovery(round, "planner")];
  const c = config({ planner: { quorum: 2, width: 2, seats: [writer, second] } });
  assert.equal(planCouncilRound(c, round).phases.find((p) => p.name === "plan").parent, false);
  round.architectureRequired = true; round.recovery = [recovery(round, "architect")];
  assert.equal(planCouncilRound(config(), round).phases.find((p) => p.name === "architecture").parent, false);
});

test("recovery and failed seat evidence are bounded, exact and task-local", () => {
  for (const mutate of [
    (r) => { r.recovery = null; },
    (r) => { r.recovery[0].turnId = "old"; },
    (r) => { r.recovery[0].attempts = 2; },
    (r) => { r.recovery[0].evidence = ""; },
    (r) => { r.recovery[0].diagnosis = ""; },
    (r) => { r.recovery.push(r.recovery[0]); },
    (r) => { r.seatFailures = [null]; },
    (r) => { r.seatFailures = null; },
  ]) {
    const round = outage(); mutate(round);
    assert.equal(checkCouncilRound(config(), round).ok, false);
  }
  const round = outage();
  round.recovery = round.recovery.map((row) => ({ ...row, outcome: "not-applicable", attempts: 0,
    reason: "No authorized provider route; do not retry auth or broaden grant" }));
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
});

test("degraded quorum still joins healthy judges and rejects reused retained sessions", () => {
  const c = config({ critic: { quorum: 2, width: 2, seats: [reviewer, second] },
    "code-reviewer": { quorum: 2, width: 2, seats: [reviewer, second] } });
  const round = completed();
  round.grant.agents = round.grant.agents.filter((row) => row.kind !== second.agent);
  round.completion.grant = structuredClone(round.grant);
  round.recovery = ["critic", "code-reviewer"].map((role) => recovery(round, role));
  const planJudgements = round.completion.plan.judgements;
  const slice = round.completion.slices.pop();
  const sliceJudgements = slice.judgements;
  selfReviewed(round.completion.plan);
  assert.equal(checkCouncilRound(c, round).nextAction.action, "judge");
  round.completion.plan.judgements = planJudgements;
  selfReviewed(slice);
  slice.judgements = sliceJudgements;
  round.completion.slices.push(slice);
  assert.equal(checkCouncilRound(c, round).readyToClose, true);
  slice.judgements[0].childId = planJudgements[0].childId;
  assert.equal(checkCouncilRound(c, round).readyToClose, false);
});

test("demand packet keeps config v2 ranks and serves three reviewers in two waves", () => {
  const third = { agent: "muse", model: "model-d", "reasoning-effort": "max", rank: 30 };
  const ranked = [
    { ...reviewer, rank: 10 },
    { ...second, rank: 20 },
    third,
  ];
  const c = config({ "code-reviewer": { quorum: 1, width: 5, "parallel-agents": 2, seats: ranked } });
  const round = {
    version: 3, outcome: "implement", complexity: "high", risk: "high", rationale: "lifecycle change", complexityReason:"multiple lifecycle boundaries",riskReason:"duplicate provider effects",
    architectureRequired: false, investigation: { required: false, reason: "Known behavior" },
    threadId: "thread-1", turnId: "turn-1", verification: { present: true, checks: ["node --test"] },
    demand: { "code-reviewer": 3, workhorse: 1 },
    assignments:[{id:"build",role:"workhorse",purpose:"implement",acceptance:"checks",scope:["src"],dependsOn:[],reviews:[]},
      ...[1,2,3].map(i=>({id:"review-"+i,role:"code-reviewer",purpose:"independent whole-target review",acceptance:"proper verdict",scope:["src"],dependsOn:["build"],reviews:["build"]}))],
    grant: { threadId: "thread-1", turnId: "turn-1", councilWorkflow: capturedTurn({ "code-reviewer": 2 }), agents: [
      grantSeat(writer, "isolated-worktree"), grantSeat(ranked[0]), grantSeat(ranked[1]), grantSeat(third),
    ] },
    writeRoute: { targetMode: "isolated-worktree", sourceBound: true, readback: true, interruptionRestart: true },
  };
  const plan = planDemandRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join(";"));
  assert.equal(plan.coverage["code-reviewer"].assigned.length, 3);
  assert.equal(plan.coverage["code-reviewer"].waves.length, 2);
  assert.equal(plan.coverage["code-reviewer"].capacity, 2);
  assert.equal(plan.parentFallback, false);
  assert.equal(c.roles["code-reviewer"].seats[0].rank, 10);
  const legacy = planCouncilRound(c, input());
  assert.equal(legacy.version, undefined);
  assert.equal(planCouncilRound(c, { ...round, parentExceptions: [{ role: "workhorse", threadId: "thread-1", turnId: "turn-1", authority: "x", reason: "y" }] }).ok, false);
  const short = planDemandRound(c, { ...round, demand: { "code-reviewer": 3 } });
  assert.equal(short.ok,false);
  const narrow = config({ "code-reviewer": { quorum: 1, width: 2, "parallel-agents": 2, seats: ranked } });
  const held = planDemandRound(narrow, round);
  assert.equal(held.ok, false);
  assert.match(held.errors.join(" "), /short of required demand/);
});

test("independent slices share a batch, accept out-of-order results, and join before dependents", () => {
  const c = config({ workhorse: { quorum: 1, width: 2, seats: [writer, second] } });
  const round = completed(admittedInput());
  round.grant.agents.find((row) => row.kind === second.agent).targetMode = "isolated-worktree";
  round.completion.grant = structuredClone(round.grant);
  round.slices.push({ id: "two", files: ["src/two.mjs"], acceptance: "passes" });
  const slice = (id, seat, file) => ({ id, ...evidence(id + "-diff", id + "-child", seat),
    worktree: { path: "/clones/" + id, branch: id, baseCommit: "base", headCommit: "head",
      changedFiles: [file], isolatedClone: true, complete: true } });
  const one = slice("one", writer, "src/one.mjs");
  const two = slice("two", second, "src/two.mjs");
  for (const row of [one, two]) Object.assign(row.artifact, { baseCommit: "base", headCommit: "head" });
  round.completion.slices = [];
  assert.deepEqual(checkCouncilRound(c, round).nextActions.map((row) => row.sliceId), ["one", "two"]);
  round.completion.slices = [two];
  assert.equal(checkCouncilRound(c, round).ok, true, "later independent completion is valid");
  round.completion.slices = [two, one];
  one.judgements = [];
  const partial = checkCouncilRound(c, round);
  assert.equal(partial.ok, true);
  assert.equal(partial.readyToClose, false);
  assert.equal(partial.nextAction.action, "judge");
  two.judgements[0].verdict = "blocking";
  const blocked = checkCouncilRound(c, round);
  assert.equal(blocked.dispatchBlocked, true, "a later independent blocking verdict cannot hide behind an earlier action");
  two.judgements[0].verdict = "approve";
  round.slices[1].dependsOn = ["one"];
  assert.equal(checkCouncilRound(c, round).ok, false, "dependent slice cannot precede prerequisite review");
});


test("ranked parallel selection exposes candidates, standby and deterministic fallback", () => {
  const fourth = { agent: "opencode", model: "model-d", "reasoning-effort": "" };
  const seats = [{ ...writer, rank: 3 }, { ...reviewer, rank: 1 }, { ...second, rank: 2 }, fourth];
  const c = config({ investigator: { quorum: 1, width: 4, "parallel-agents": 2, seats } });
  const round = input(); round.grant.agents.push(grantSeat(fourth));
  const resolve = () => resolveCouncil(c, round.grant, round).roles.investigator;
  let role = resolve();
  assert.deepEqual(role.seats, [seats[1], seats[2]]);
  assert.deepEqual(role.standby, [seats[0], seats[3]]);
  assert.deepEqual(role.selection.map(row => row.status), ["selected", "selected", "standby", "standby"]);
  assert.equal(role["parallel-agents"], 2);
  round.seatFailures = [{ role: "investigator", seat: reviewer, reason: "closed", evidence: "exact child readback",
    threadId: round.threadId, turnId: round.turnId }];
  role = resolve();
  assert.deepEqual(role.seats, [seats[2], seats[0]]);
  assert.equal(role.selection[0].status, "rejected");
  assert.match(role.selection[0].reason, /closed/);
  round.grant.agents = round.grant.agents.filter(row => row.kind !== second.agent);
  assert.deepEqual(resolve().seats, [seats[0], seats[3]], "filter before applying caps");
});

test("equal ranks and omitted ranks use array order; width and quorum stay visible", () => {
  const seats = [writer, { ...second, rank: 1 }, { ...reviewer, rank: 1 }];
  const round = input();
  const c = config({ investigator: { quorum: 2, width: 2, "parallel-agents": 2, seats } });
  let role = resolveCouncil(c, round.grant, round).roles.investigator;
  assert.deepEqual(role.seats, seats.slice(1));
  assert.deepEqual(role.selection.map(row => row.status), ["selected", "selected", "beyond-width"]);
  round.grant.agents = [grantSeat(second)];
  role = resolveCouncil(c, round.grant, round).roles.investigator;
  assert.equal(role.usable, false); assert.deepEqual(role.seats, []);
  assert.equal(role.selection[0].status, "quorum-blocked");
  const legacy = config({ investigator: { quorum: 1, width: 2, seats: [writer, reviewer, second] } });
  assert.deepEqual(resolveCouncil(legacy, input().grant, input()).roles.investigator.seats, [writer, reviewer]);
});

test("explicit planner parallelism overrides only the legacy bounded heuristic", () => {
  const round = input();
  const block = { quorum: 2, width: 3, seats: [writer, second, reviewer] };
  let role = resolveCouncil(config({ planner: block }), round.grant, round).roles.planner;
  assert.equal(role.usable, false); assert.equal(role["parallel-agents"], 1);
  role = resolveCouncil(config({ planner: { ...block, "parallel-agents": 2 } }), round.grant, round).roles.planner;
  assert.deepEqual(role.seats, [writer, second]); assert.equal(role.quorum, 2);
  assert.match(role.selectionReason, /explicit/);
  role = resolveCouncil(config({ architect: { ...block, quorum: 0, "parallel-agents": 2 } }), round.grant, round).roles.architect;
  assert.equal(role.skipped, true); assert.deepEqual(role.seats, []);
});

test("same harness can satisfy different role models using exact granted tuples", () => {
  const alternate = { ...writer, model: "model-alternate" };
  const c = config({ investigator: { quorum: 1, width: 1, seats: [alternate] } });
  const round = input();
  round.grant.agents.push(grantSeat(alternate));
  const result = resolveCouncil(c, round.grant, round);
  assert.equal(result.ok, true);
  assert.deepEqual(result.roles.investigator.seats, [alternate]);
  assert.deepEqual(result.roles.planner.seats, [writer]);
  const complete = completed(round);
  complete.completion.grant.agents.reverse();
  assert.equal(checkCouncilRound(config(), complete).readyToClose, true);
});

test("known structural capability gaps permit zero repair attempts without waiving review effects", () => {
  const round = outage();
  round.recovery = round.recovery.map(entry => entry.role === "workhorse" ? ({ ...entry, attempts: 0, outcome: "not-applicable",
    diagnosis: "Current exposed route is read-only; capability snapshot confirms no writable route" }) : entry);
  round.completion.effects = [{ effect: "commit", authorized: true, authority: "owner asks local commit",
    target: "branch", artifactIds: ["diff-sha"], requiresIndependentReview: true,
    threadId: round.threadId, turnId: round.turnId }];
  const result = checkCouncilRound(config(), round);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.localWorkComplete, true);
  assert.equal(result.verification, "self-reviewed-only");
  assert.deepEqual(result.recoveryNeeded, []);
  assert.equal(result.effectsBlocked, true);
  assert.equal(result.readyToClose, false);
});

test('host dispatch history permits producer phases and same-role critic reuse without weakening lineage independence', () => {
  const round = input(); round.outcome = 'plan'; delete round.slices; round.parentExceptions = [];
  round.investigation = { required: true, reason: 'unknown cause' };
  round.completion = { grant: structuredClone(round.grant),
    investigation: { ...evidence('investigation-sha', 'producer', writer, reviewer, 'accept'), readyForPlanning: true, summary: 'diagnosed' },
    plan: evidence('plan-sha', 'producer', writer, reviewer, 'accept') };
  round.completion.investigation.artifact.inputs = [];
  round.completion.plan.artifact.inputs = ['investigation-sha'];
  const snapshot = (id, seat, history, rolesSeen) => ({ childId: id, parentTaskId: round.threadId,
    projectRoot: '/repo', agentKind: seat.agent, modelId: seat.model, effortId: seat['reasoning-effort'],
    targetMode: 'read-only', catalogRevision: 'catalog-1', runtimeRevision: 'runtime-1',
    status: 'running', progress: { status: 'idle' }, lastActivity: { stage: 'complete' },
    continuity: { version: 1, lineageId: id, rolesSeen, history } });
  const row = (role, messageId) => ({ role, phaseId: role + '-phase', messageId, sourceRevision: 'head' });
  const producer = snapshot('producer', writer, [row('investigator', 'investigate'), row('planner', 'plan')], ['investigator', 'planner']);
  const judge = snapshot('judge', reviewer, [row('critic', 'judge-investigation'), row('critic', 'judge-plan')], ['critic']);
  round.continuity = { projectRoot: '/repo', objectiveId: 'fix', sourceRevision: 'head', briefDigest: 'brief', phaseIds: {}, sessions: [producer, judge] };
  for (const [phase, dispatch] of [['investigation', 'investigate'], ['plan', 'plan']]) {
    round.completion[phase].artifact.dispatchMessageId = dispatch;
    round.completion[phase].judgements[0].childId = 'judge';
    round.completion[phase].judgements[0].dispatchMessageId = 'judge-' + phase;
  }
  assert.equal(checkCouncilRound(config(), round).readyToClose, true, JSON.stringify(checkCouncilRound(config(), round)));
  round.completion.plan.judgements[0].dispatchMessageId = 'judge-investigation';
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  round.completion.plan.judgements[0].dispatchMessageId = 'judge-plan';
  delete round.completion.investigation.judgements[0].dispatchMessageId;
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  round.completion.investigation.judgements[0].dispatchMessageId = 'judge-investigation';
  round.continuity.sourceRevision = 'implementation-changed-source';
  round.completion.investigation.artifact.sourceRevision = 'head';
  round.completion.plan.artifact.sourceRevision = 'head';
  assert.equal(checkCouncilRound(config(), round).readyToClose, true);
  delete round.completion.plan.artifact.dispatchMessageId;
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
  round.completion.plan.artifact.dispatchMessageId = 'plan';
  judge.continuity.lineageId = producer.continuity.lineageId;
  assert.equal(checkCouncilRound(config(), round).readyToClose, false);
});

test("public checker refuses legacy parent fallback even when historical inspection could pass",()=>{
  assert.equal(checkCurrentRound(config(),completed()).readyToClose,false);
  assert.equal(checkCurrentRound(config(),completed()).dispatchBlocked,true);
  assert.equal(planCurrentRound(config(),completed()).dispatchBlocked,true);
  assert.equal(planCurrentRound(config(),completed()).executable,false);
});

test("public v3 checker allows completed waves within width while rejecting duplicate ownership", () => {
  const third = { agent: "muse", model: "model-d", "reasoning-effort": "max", rank: 30 };
  const ranked = [
    { ...reviewer, rank: 10 },
    { ...second, rank: 20 },
    third,
  ];
  const c = config({ "code-reviewer": { quorum: 1, width: 5, "parallel-agents": 2, seats: ranked } });
  const round = {
    version: 3, outcome: "implement", complexity: "high", risk: "high", rationale: "lifecycle change",
    complexityReason: "multiple lifecycle boundaries", riskReason: "duplicate provider effects",
    architectureRequired: false, investigation: { required: false, reason: "Known behavior" },
    threadId: "thread-1", turnId: "turn-1", verification: { present: true, checks: ["node --test"] },
    demand: { "code-reviewer": 3, workhorse: 1 },
    assignments: [
      { id: "build", role: "workhorse", purpose: "implement", acceptance: "checks", scope: ["src"], dependsOn: [], reviews: [] },
      { id: "review-1", role: "code-reviewer", purpose: "independent whole-target review", acceptance: "proper verdict", scope: ["src"], dependsOn: ["build"], reviews: ["build"] },
      { id: "review-2", role: "code-reviewer", purpose: "independent whole-target review", acceptance: "proper verdict", scope: ["src"], dependsOn: ["build"], reviews: ["build"] },
      { id: "review-3", role: "code-reviewer", purpose: "independent whole-target review", acceptance: "proper verdict", scope: ["src"], dependsOn: ["build"], reviews: ["build"] },
    ],
    grant: {
      threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ "code-reviewer": 2 }),
      agents: [
        grantSeat(writer, "isolated-worktree"),
        grantSeat(ranked[0]),
        grantSeat(ranked[1]),
        grantSeat(third),
      ],
    },
    writeRoute: { targetMode: "isolated-worktree", sourceBound: true, readback: true, interruptionRestart: true },
  };

  // Three distinct same-phase healthy idle reviewer sessions after both waves
  const sessionForReviewer = (id, seat) => ({
    childId: id, parentTaskId: "thread-1", projectRoot: "/repo",
    agentKind: seat.agent, modelId: seat.model, effortId: seat["reasoning-effort"],
    targetMode: "read-only", catalogRevision: "catalog-1", runtimeRevision: "runtime-1",
    status: "running", progress: { status: "idle" }, lastActivity: { stage: "complete" },
    continuity: {
      version: 1, lineageId: id, rolesSeen: ["code-reviewer"],
      history: [{ role: "code-reviewer", phaseId: "review-phase", sourceRevision: "head:rev", messageId: `msg-${id}` }],
    },
  });
  round.continuity = {
    projectRoot: "/repo", objectiveId: "obj-1", sourceRevision: "head:rev", briefDigest: "brief-sha",
    phaseIds: { "code-reviewer": "review-phase" },
    sessions: [
      sessionForReviewer("ct_rev1", ranked[0]),
      sessionForReviewer("ct_rev2", ranked[1]),
      sessionForReviewer("ct_rev3", third),
    ],
  };

  // Planning succeeds with 3 incumbents despite parallel-agents: 2
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  assert.equal(plan.version, 3);
  assert.equal(plan.held, false);
  assert.equal(plan.coverage["code-reviewer"]?.waves.length, 2);
  const reviewerAssignments = plan.assignments.filter(a => a.role === "code-reviewer");
  assert.equal(reviewerAssignments.length, 3);
  assert.ok(reviewerAssignments.every(a => a.action === "continue" && ["ct_rev1", "ct_rev2", "ct_rev3"].includes(a.childId)));

  // Complete results after both waves finish
  const art = (id) => ({
    id: `art-${id}`, sha256: "b".repeat(64), bytes: 200, baseRevision: "base", sourceRevision: "head:rev", contextDigest: "c".repeat(64), complete: true,
  });
  const binding = (a) => JSON.stringify([a.sha256, a.bytes, a.baseRevision, a.sourceRevision, a.contextDigest]);
  const buildArt = art("build");
  round.completion = {
    grant: structuredClone(round.grant),
    running: [],
    effectsReconciled: true,
    results: [
      { id: "build", childId: "ct_writer", lineageId: "ct_writer", promptMessageId: "msg-build", seat: writer, complete: true, artifact: buildArt, inputs: {} },
      { id: "review-1", childId: "ct_rev1", lineageId: "ct_rev1", promptMessageId: "msg-ct_rev1", seat: ranked[0], complete: true, verdict: "approve", coverage: "full", limits: "none", artifact: art("rev1"), inputs: { build: binding(buildArt) } },
      { id: "review-2", childId: "ct_rev2", lineageId: "ct_rev2", promptMessageId: "msg-ct_rev2", seat: ranked[1], complete: true, verdict: "approve", coverage: "full", limits: "none", artifact: art("rev2"), inputs: { build: binding(buildArt) } },
      { id: "review-3", childId: "ct_rev3", lineageId: "ct_rev3", promptMessageId: "msg-ct_rev3", seat: third, complete: true, verdict: "approve", coverage: "full", limits: "none", artifact: art("rev3"), inputs: { build: binding(buildArt) } },
    ],
    verification: [{ command: "node --test", passed: true, evidence: "passed", targets: { build: binding(buildArt) } }],
  };

  // Final checking succeeds after both waves
  const checked = checkCurrentRound(c, round);
  assert.equal(checked.ok, true, checked.errors?.join("; "));
  assert.equal(checked.readyToClose, true);

  // An active judge cannot reuse the child that produced the completed work.
  const reusedChild = structuredClone(round);
  const pendingJudge = reusedChild.completion.results.pop();
  reusedChild.completion.running = [{ id: pendingJudge.id,
    childId: reusedChild.completion.results[0].childId,
    promptMessageId: pendingJudge.promptMessageId, seat: pendingJudge.seat }];
  const reuseCheck = checkCurrentRound(c, reusedChild);
  assert.equal(reuseCheck.ok, false);
  assert.ok(reuseCheck.errors.some(error => error.includes("cannot reuse a producer or judge child")));

  const reviewerFix = structuredClone(round);
  delete reviewerFix.completion;
  const fix = reviewerFix.assignments[1], independent = reviewerFix.assignments[2];
  fix.effects = ["read", "write"];
  independent.dependsOn.push(fix.id);
  independent.reviews.push(fix.id);
  const reviewerGrant = reviewerFix.grant.agents.find(agent => agent.kind === ranked[0].agent && agent.modelId === ranked[0].model);
  reviewerGrant.targetMode = "isolated-worktree";
  const fixPlan = planCurrentRound(c, reviewerFix);
  assert.equal(fixPlan.ok, true, fixPlan.errors?.join("; "));
  const completedFix = structuredClone(reviewerFix);
  completedFix.completion = structuredClone(round.completion);
  completedFix.completion.grant = structuredClone(completedFix.grant);
  const fixBinding = binding(completedFix.completion.results[1].artifact);
  completedFix.completion.results[2].inputs[fix.id] = fixBinding;
  completedFix.completion.verification[0].targets[fix.id] = fixBinding;
  const fixChecked = checkCurrentRound(c, completedFix);
  assert.equal(fixChecked.ok, true, fixChecked.errors?.join("; "));
  const unverifiedFix = structuredClone(completedFix);
  delete unverifiedFix.completion.verification[0].targets[fix.id];
  assert.ok(checkCurrentRound(c, unverifiedFix).errors.some(error => error.includes("verification targets")));
  const withoutJudge = structuredClone(reviewerFix);
  withoutJudge.assignments[2].reviews.pop();
  assert.ok(planCurrentRound(c, withoutJudge).errors.some(error => error.includes("separate independent judge")));
  const withoutWrite = structuredClone(reviewerFix);
  withoutWrite.grant.agents.find(agent => agent.kind === ranked[0].agent && agent.modelId === ranked[0].model).targetMode = "read-only";
  assert.ok(planCurrentRound(c, withoutWrite).errors.some(error => error.includes("no eligible seat has write access")));

  const mainReview = structuredClone(round);
  delete mainReview.completion;
  mainReview.grant.councilWorkflow.turnPreferences.mainRoles = ["workhorse", "code-reviewer"];
  // Main-owned rows without declared effects stay potential writers.
  assert.match(planCurrentRound(c, mainReview).errors.join("; "), /overlapping writers must be sequenced/);
  for (const row of mainReview.assignments) if (row.role === "code-reviewer") row.effects = ["read"];
  const mainPlan = planCurrentRound(c, mainReview);
  assert.equal(mainPlan.ok, false);
  assert.equal(mainPlan.selfReview, true);
  assert.match(mainPlan.errors.join("; "), /self-review cannot supply an independent verdict/);

  for (const [verdict, state] of [["changes-requested", "changes-requested"],
    ["blocking", "blocked-owner-decision"]]) {
    const declined = structuredClone(round);
    declined.completion.results[1].verdict = verdict;
    const result = checkCurrentRound(c, declined);
    assert.equal(result.ok, true, result.errors?.join("; "));
    assert.equal(result.readyToClose, false);
    assert.equal(result.dispatchBlocked, true);
    assert.equal(result.nextAction.action, "resolve");
    assert.equal(result.nextAction.state, state);
    assert.deepEqual(result.nextActions, []);
  }

  // Duplicate ownership remains strictly rejected
  const dupRound = structuredClone(round);
  dupRound.continuity.sessions = [
    sessionForReviewer("ct_rev1", ranked[0]),
    sessionForReviewer("ct_rev2_dup", ranked[0]), // duplicate seat
    sessionForReviewer("ct_rev3", third),
  ];
  const dupPlan = planCurrentRound(c, dupRound);
  assert.equal(dupPlan.ok, false);
  assert.match(dupPlan.errors.join("; "), /ambiguous same-phase incumbents/);
});

test("a negative verdict blocks dependent work but leaves independent work dispatchable", () => {
  const c = config({ workhorse: { quorum: 1, width: 2, "parallel-agents": 2, seats: [writer, second] },
    "code-reviewer": { quorum: 1, width: 1, "parallel-agents": 1, seats: [reviewer] } });
  const artifact = (id) => ({ id, sha256: "d".repeat(64), bytes: 10, baseRevision: "base",
    sourceRevision: "head", contextDigest: "e".repeat(64), complete: true });
  const binding = (a) => JSON.stringify([a.sha256, a.bytes, a.baseRevision, a.sourceRevision, a.contextDigest]);
  const round = {
    version: 3, outcome: "implement", complexity: "low", risk: "low",
    rationale: "negative review blocks dependent work only", complexityReason: "one component", riskReason: "bounded",
    architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    demand: { workhorse: 3, "code-reviewer": 1 },
    assignments: [
      { id: "build", role: "workhorse", purpose: "build", scope: ["src/build"], acceptance: "checks", dependsOn: [], reviews: [] },
      { id: "review", role: "code-reviewer", purpose: "review", scope: ["src/build"], acceptance: "verdict", dependsOn: ["build"], reviews: ["build"] },
      { id: "after", role: "workhorse", purpose: "after", scope: ["src/after"], acceptance: "checks", dependsOn: ["review"], reviews: [] },
      { id: "independent", role: "workhorse", purpose: "independent", scope: ["src/independent"], acceptance: "checks", dependsOn: [], reviews: [] },
    ],
    verification: { present: true },
    grant: { threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ workhorse: 2, "code-reviewer": 1 }),
      agents: [grantSeat(writer, "isolated-worktree"), grantSeat(second, "isolated-worktree"), grantSeat(reviewer)] },
  };
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
  const buildArt = artifact("build"), reviewArt = artifact("review");
  round.completion = { grant: structuredClone(round.grant), effectsReconciled: false, results: [
    { id: "build", seat: byId.build.seat, childId: "ct_build", lineageId: "lin_build",
      promptMessageId: "p_build", complete: true, artifact: buildArt, inputs: {} },
    { id: "review", seat: byId.review.seat, childId: "ct_review", lineageId: "lin_review",
      promptMessageId: "p_review", complete: true, artifact: reviewArt, inputs: { build: binding(buildArt) },
      verdict: "changes-requested", coverage: "whole target", limits: "source" },
  ] };
  const result = checkCurrentRound(c, round);
  assert.equal(result.ok, true, result.errors?.join("; "));
  assert.equal(result.readyToClose, false);
  assert.equal(result.closeBlocked, true);
  assert.equal(result.resolution.state, "changes-requested");
  assert.equal(result.nextActions.some((a) => a.assignmentId === "after"), false);
  assert.equal(result.nextActions.some((a) => a.assignmentId === "independent"), true);
  assert.equal(result.queuedActions.find((a) => a.assignmentId === "after")?.reason, "negative-review");
});

test("a critic reject routes the resolution to the owner", () => {
  const c = config();
  const artifact = { id: "plan", sha256: "f".repeat(64), bytes: 20, baseRevision: "base",
    sourceRevision: "head", contextDigest: "1".repeat(64), complete: true };
  const binding = JSON.stringify([artifact.sha256, artifact.bytes, artifact.baseRevision,
    artifact.sourceRevision, artifact.contextDigest]);
  const round = {
    version: 3, outcome: "plan", complexity: "low", risk: "low", rationale: "plan review",
    complexityReason: "one plan", riskReason: "read-only", architectureRequired: false,
    threadId: "thread-1", turnId: "turn-1", demand: { planner: 1, critic: 1 },
    assignments: [
      { id: "plan", role: "planner", purpose: "plan", scope: ["src"], acceptance: "plan", dependsOn: [], reviews: [] },
      { id: "critic", role: "critic", purpose: "judge", scope: ["src"], acceptance: "verdict", dependsOn: ["plan"], reviews: ["plan"] },
    ],
    verification: { present: true },
    grant: { threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ planner: 1, critic: 1 }),
      agents: [grantSeat(writer), grantSeat(reviewer)] },
  };
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
  round.completion = { grant: structuredClone(round.grant), effectsReconciled: true,
    verification: [{ command: "node --test", passed: true, evidence: "receipt", targets: { plan: binding } }],
    results: [
      { id: "plan", seat: byId.plan.seat, childId: "ct_plan", lineageId: "lin_plan",
        promptMessageId: "p_plan", complete: true, artifact, inputs: {} },
      { id: "critic", seat: byId.critic.seat, childId: "ct_critic", lineageId: "lin_critic",
        promptMessageId: "p_critic", complete: true, artifact, inputs: { plan: binding },
        verdict: "reject", coverage: "whole plan", limits: "source" },
    ] };
  const result = checkCurrentRound(c, round);
  assert.equal(result.ok, true, result.errors?.join("; "));
  assert.equal(result.nextAction.action, "resolve");
  assert.equal(result.nextAction.state, "rejected");
  assert.equal(result.nextAction.role, "owner");
  assert.deepEqual(result.nextActions, []);
});

test("completed assignments cannot share one independent session but may reuse it sequentially", () => {
  const c = config({ workhorse: { quorum: 1, width: 2, "parallel-agents": 2, seats: [writer, second] } });
  const artifact = { id: "diff", sha256: "2".repeat(64), bytes: 30, baseRevision: "base",
    sourceRevision: "head", contextDigest: "3".repeat(64), complete: true };
  const binding = JSON.stringify([artifact.sha256, artifact.bytes, artifact.baseRevision,
    artifact.sourceRevision, artifact.contextDigest]);
  const build = (sequential) => {
    const round = {
      version: 3, outcome: "implement", complexity: "low", risk: "low", rationale: "two lanes",
      complexityReason: "two paths", riskReason: "bounded", architectureRequired: false,
      threadId: "thread-1", turnId: "turn-1", demand: { workhorse: 2 },
      assignments: [
        { id: "one", role: "workhorse", purpose: "one", scope: ["src/one"], acceptance: "checks", dependsOn: [], reviews: [] },
        { id: "two", role: "workhorse", purpose: "two", scope: ["src/two"], acceptance: "checks", dependsOn: sequential ? ["one"] : [], reviews: [] },
      ],
      verification: { present: true },
      grant: { threadId: "thread-1", turnId: "turn-1", councilWorkflow: capturedTurn({ workhorse: 2 }),
        agents: [grantSeat(writer, "isolated-worktree"), grantSeat(second, "isolated-worktree")] },
    };
    const plan = planCurrentRound(c, round);
    assert.equal(plan.ok, true, plan.errors?.join("; "));
    const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
    round.completion = { grant: structuredClone(round.grant), effectsReconciled: true,
      verification: [{ command: "node --test", passed: true, evidence: "receipt",
        targets: { one: binding, two: binding } }],
      results: [
        { id: "one", seat: byId.one.seat, childId: "ct_shared", lineageId: "lin_shared",
          promptMessageId: "p_one", complete: true, artifact, inputs: {} },
        { id: "two", seat: byId.two.seat, childId: "ct_shared", lineageId: "lin_shared",
          promptMessageId: "p_two", complete: true, artifact,
          inputs: sequential ? { one: binding } : {} },
      ] };
    return checkCurrentRound(c, round);
  };
  const independent = build(false);
  assert.equal(independent.ok, false);
  assert.match(independent.errors.join("; "), /judge independence or dispatch identity reused/);
  const sequential = build(true);
  assert.equal(sequential.ok, true, sequential.errors?.join("; "));
  assert.equal(sequential.readyToClose, true);
});

test("a multi-target negative verdict resolves every reviewed producer", () => {
  const c = config({ workhorse: { quorum: 1, width: 4, "parallel-agents": 4, seats: [writer, second] },
    "code-reviewer": { quorum: 1, width: 1, "parallel-agents": 1, seats: [reviewer] } });
  const artifact = (id) => ({ id, sha256: "d".repeat(64), bytes: 10, baseRevision: "base",
    sourceRevision: "head", contextDigest: "e".repeat(64), complete: true });
  const binding = (a) => JSON.stringify([a.sha256, a.bytes, a.baseRevision, a.sourceRevision, a.contextDigest]);
  const round = {
    version: 3, outcome: "implement", complexity: "low", risk: "low",
    rationale: "one review covers two producers", complexityReason: "two components", riskReason: "bounded",
    architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    demand: { workhorse: 4, "code-reviewer": 1 },
    assignments: [
      { id: "build", role: "workhorse", purpose: "build", scope: ["src/build"], acceptance: "checks", dependsOn: [], reviews: [] },
      { id: "polish", role: "workhorse", purpose: "polish", scope: ["src/polish"], acceptance: "checks", dependsOn: [], reviews: [] },
      { id: "review", role: "code-reviewer", purpose: "review", scope: ["src/build", "src/polish"], acceptance: "verdict", dependsOn: ["build", "polish"], reviews: ["build", "polish"] },
      { id: "after", role: "workhorse", purpose: "after", scope: ["src/after"], acceptance: "checks", dependsOn: ["review"], reviews: [] },
      { id: "independent", role: "workhorse", purpose: "independent", scope: ["src/independent"], acceptance: "checks", dependsOn: [], reviews: [] },
    ],
    verification: { present: true },
    grant: { threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ workhorse: 4, "code-reviewer": 1 }),
      agents: [grantSeat(writer, "isolated-worktree"), grantSeat(second, "isolated-worktree"), grantSeat(reviewer)] },
  };
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
  const buildArt = artifact("build"), polishArt = artifact("polish"), reviewArt = artifact("review");
  round.completion = { grant: structuredClone(round.grant), effectsReconciled: false, results: [
    { id: "build", seat: byId.build.seat, childId: "ct_build", lineageId: "lin_build",
      promptMessageId: "p_build", complete: true, artifact: buildArt, inputs: {} },
    { id: "polish", seat: byId.polish.seat, childId: "ct_polish", lineageId: "lin_polish",
      promptMessageId: "p_polish", complete: true, artifact: polishArt, inputs: {} },
    { id: "review", seat: byId.review.seat, childId: "ct_review", lineageId: "lin_review",
      promptMessageId: "p_review", complete: true, artifact: reviewArt,
      inputs: { build: binding(buildArt), polish: binding(polishArt) },
      verdict: "changes-requested", coverage: "both producers", limits: "source" },
  ] };
  const result = checkCurrentRound(c, round);
  assert.equal(result.ok, true, result.errors?.join("; "));
  assert.equal(result.closeBlocked, true);
  assert.deepEqual(result.resolution.targets.map((target) => target.artifactId), ["build", "polish"]);
  for (const target of result.resolution.targets) {
    assert.equal(target.action, "resolve");
    assert.equal(target.state, "changes-requested");
    assert.equal(target.role, "workhorse");
    assert.equal(target.assignmentId, target.artifactId);
    assert.equal(target.judgeAssignmentId, "review");
  }
  assert.equal(result.queuedActions.find((a) => a.assignmentId === "after")?.reason, "negative-review");
  assert.equal(result.nextActions.some((a) => a.assignmentId === "independent"), true);
});

test("an owner decision keeps another producer's revision action", () => {
  const extraReviewer = { agent: "claude-code", model: "model-e", "reasoning-effort": "high" };
  const c = config({ workhorse: { quorum: 1, width: 4, "parallel-agents": 4, seats: [writer, second] },
    "code-reviewer": { quorum: 1, width: 2, "parallel-agents": 2, seats: [reviewer, extraReviewer] } });
  const artifact = (id) => ({ id, sha256: "d".repeat(64), bytes: 10, baseRevision: "base",
    sourceRevision: "head", contextDigest: "e".repeat(64), complete: true });
  const binding = (a) => JSON.stringify([a.sha256, a.bytes, a.baseRevision, a.sourceRevision, a.contextDigest]);
  const round = {
    version: 3, outcome: "implement", complexity: "low", risk: "low",
    rationale: "an owner gate and a producer revision coexist", complexityReason: "two components",
    riskReason: "bounded", architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    demand: { workhorse: 4, "code-reviewer": 2 },
    assignments: [
      { id: "build", role: "workhorse", purpose: "build", scope: ["src/build"], acceptance: "checks", dependsOn: [], reviews: [] },
      { id: "polish", role: "workhorse", purpose: "polish", scope: ["src/polish"], acceptance: "checks", dependsOn: [], reviews: [] },
      { id: "gate", role: "code-reviewer", purpose: "gate", scope: ["src/build"], acceptance: "verdict", dependsOn: ["build"], reviews: ["build"] },
      { id: "review", role: "code-reviewer", purpose: "review", scope: ["src/polish"], acceptance: "verdict", dependsOn: ["polish"], reviews: ["polish"] },
      { id: "after", role: "workhorse", purpose: "after", scope: ["src/after"], acceptance: "checks", dependsOn: ["gate"], reviews: [] },
      { id: "independent", role: "workhorse", purpose: "independent", scope: ["src/independent"], acceptance: "checks", dependsOn: [], reviews: [] },
    ],
    verification: { present: true },
    grant: { threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ workhorse: 4, "code-reviewer": 2 }),
      agents: [grantSeat(writer, "isolated-worktree"), grantSeat(second, "isolated-worktree"),
        grantSeat(reviewer), grantSeat(extraReviewer)] },
  };
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
  const buildArt = artifact("build"), polishArt = artifact("polish");
  const gateArt = artifact("gate"), reviewArt = artifact("review");
  round.completion = { grant: structuredClone(round.grant), effectsReconciled: false, results: [
    { id: "build", seat: byId.build.seat, childId: "ct_build", lineageId: "lin_build",
      promptMessageId: "p_build", complete: true, artifact: buildArt, inputs: {} },
    { id: "polish", seat: byId.polish.seat, childId: "ct_polish", lineageId: "lin_polish",
      promptMessageId: "p_polish", complete: true, artifact: polishArt, inputs: {} },
    { id: "gate", seat: byId.gate.seat, childId: "ct_gate", lineageId: "lin_gate",
      promptMessageId: "p_gate", complete: true, artifact: gateArt,
      inputs: { build: binding(buildArt) }, verdict: "blocking", coverage: "whole target", limits: "source" },
    { id: "review", seat: byId.review.seat, childId: "ct_review", lineageId: "lin_review",
      promptMessageId: "p_review", complete: true, artifact: reviewArt,
      inputs: { polish: binding(polishArt) }, verdict: "changes-requested", coverage: "whole target", limits: "source" },
  ] };
  const result = checkCurrentRound(c, round);
  assert.equal(result.ok, true, result.errors?.join("; "));
  assert.equal(result.resolution.state, "blocked-owner-decision");
  assert.equal(result.resolution.role, "owner");
  assert.deepEqual(result.resolution.targets.map((target) => target.artifactId), ["build", "polish"]);
  const owner = result.resolution.targets.find((target) => target.artifactId === "build");
  const producer = result.resolution.targets.find((target) => target.artifactId === "polish");
  assert.equal(owner.role, "owner");
  assert.equal(owner.state, "blocked-owner-decision");
  assert.equal(producer.role, "workhorse");
  assert.equal(producer.state, "changes-requested");
  assert.equal(producer.assignmentId, "polish");
  assert.equal(result.queuedActions.find((a) => a.assignmentId === "after")?.reason, "negative-review");
});

test("judges cannot share a child or lineage even when sequential", () => {
  const c = config({ workhorse: { quorum: 1, width: 1, "parallel-agents": 1, seats: [writer] },
    "code-reviewer": { quorum: 1, width: 2, "parallel-agents": 2, seats: [reviewer, second] } });
  const artifact = (id) => ({ id, sha256: "d".repeat(64), bytes: 10, baseRevision: "base",
    sourceRevision: "head", contextDigest: "e".repeat(64), complete: true });
  const binding = (a) => JSON.stringify([a.sha256, a.bytes, a.baseRevision, a.sourceRevision, a.contextDigest]);
  const build = (sharedLineage) => {
    const round = {
      version: 3, outcome: "implement", complexity: "low", risk: "low",
      rationale: "two sequential review passes", complexityReason: "one component", riskReason: "bounded",
      architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
      demand: { workhorse: 1, "code-reviewer": 2 },
      assignments: [
        { id: "build", role: "workhorse", purpose: "build", scope: ["src/build"], acceptance: "checks", dependsOn: [], reviews: [] },
        { id: "review-one", role: "code-reviewer", purpose: "first pass", scope: ["src/build"], acceptance: "verdict", dependsOn: ["build"], reviews: ["build"] },
        { id: "review-two", role: "code-reviewer", purpose: "second pass", scope: ["src/build"], acceptance: "verdict", dependsOn: ["review-one", "build"], reviews: ["build"] },
      ],
      verification: { present: true },
      grant: { threadId: "thread-1", turnId: "turn-1",
        councilWorkflow: capturedTurn({ workhorse: 1, "code-reviewer": 2 }),
        agents: [grantSeat(writer, "isolated-worktree"), grantSeat(reviewer), grantSeat(second)] },
    };
    const plan = planCurrentRound(c, round);
    assert.equal(plan.ok, true, plan.errors?.join("; "));
    const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
    const buildArt = artifact("build"), oneArt = artifact("review-one"), twoArt = artifact("review-two");
    round.completion = { grant: structuredClone(round.grant), effectsReconciled: true,
      verification: [{ command: "node --test", passed: true, evidence: "receipt",
        targets: { build: binding(buildArt) } }],
      results: [
        { id: "build", seat: byId.build.seat, childId: "ct_build", lineageId: "lin_build",
          promptMessageId: "p_build", complete: true, artifact: buildArt, inputs: {} },
        { id: "review-one", seat: byId["review-one"].seat, childId: "ct_shared",
          lineageId: sharedLineage ? "lin_shared" : "lin_one", promptMessageId: "p_one",
          complete: true, artifact: oneArt, inputs: { build: binding(buildArt) },
          verdict: "approve", coverage: "whole target", limits: "source" },
        { id: "review-two", seat: byId["review-two"].seat, childId: "ct_shared",
          lineageId: sharedLineage ? "lin_shared" : "lin_two", promptMessageId: "p_two",
          complete: true, artifact: twoArt, inputs: { "review-one": binding(oneArt), build: binding(buildArt) },
          verdict: "approve", coverage: "whole target", limits: "source" },
      ] };
    return checkCurrentRound(c, round);
  };
  for (const sharedLineage of [true, false]) {
    const result = build(sharedLineage);
    assert.equal(result.ok, false, `sharedLineage=${sharedLineage} must not be accepted`);
    assert.match(result.errors.join("; "), /judge independence or dispatch identity reused/);
  }
});

test("a completed lineage is checked against every earlier assignment, not only the last", () => {
  const c = config({ workhorse: { quorum: 1, width: 3, "parallel-agents": 3, seats: [writer, reviewer, second] } });
  const artifact = (id) => ({ id, sha256: "d".repeat(64), bytes: 10, baseRevision: "base",
    sourceRevision: "head", contextDigest: "e".repeat(64), complete: true });
  const binding = (a) => JSON.stringify([a.sha256, a.bytes, a.baseRevision, a.sourceRevision, a.contextDigest]);
  const round = {
    version: 3, outcome: "implement", complexity: "low", risk: "low",
    rationale: "three sequential passes", complexityReason: "one component", riskReason: "bounded",
    architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    demand: { workhorse: 3 },
    assignments: [
      { id: "one", role: "workhorse", purpose: "first", scope: ["src/build"], acceptance: "checks", dependsOn: [], reviews: [] },
      { id: "two", role: "workhorse", purpose: "second", scope: ["src/build"], acceptance: "checks", dependsOn: ["one"], reviews: [] },
      { id: "three", role: "workhorse", purpose: "third", scope: ["src/build"], acceptance: "checks", dependsOn: ["two"], reviews: [] },
    ],
    verification: { present: true },
    grant: { threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ workhorse: 3 }),
      agents: [grantSeat(writer, "isolated-worktree"), grantSeat(reviewer), grantSeat(second)] },
  };
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  const byId = Object.fromEntries(plan.assignments.map((a) => [a.id, a]));
  const oneArt = artifact("one"), twoArt = artifact("two"), threeArt = artifact("three");
  const build = (thirdPrompt) => {
    round.completion = { grant: structuredClone(round.grant), effectsReconciled: true,
      verification: [{ command: "node --test", passed: true, evidence: "receipt",
        targets: { one: binding(oneArt), two: binding(twoArt), three: binding(threeArt) } }],
      results: [
        { id: "one", seat: byId.one.seat, childId: "ct_shared", lineageId: "lin_shared",
          promptMessageId: "p_one", complete: true, artifact: oneArt, inputs: {} },
        { id: "two", seat: byId.two.seat, childId: "ct_shared", lineageId: "lin_shared",
          promptMessageId: "p_two", complete: true, artifact: twoArt, inputs: { one: binding(oneArt) } },
        { id: "three", seat: byId.three.seat, childId: "ct_shared", lineageId: "lin_shared",
          promptMessageId: thirdPrompt, complete: true, artifact: threeArt,
          inputs: { two: binding(twoArt), one: binding(oneArt) } },
      ] };
    return checkCurrentRound(c, round);
  };
  // The third assignment reuses the dispatch identity of the first one. Only
  // the most recent earlier result was compared, so this reuse was accepted.
  const reused = build("p_one");
  assert.equal(reused.ok, false, reused.errors?.join("; "));
  assert.match(reused.errors.join("; "), /judge independence or dispatch identity reused/);
  // A distinct prompt identity keeps the same chain acceptable.
  const distinct = build("p_three");
  assert.equal(distinct.ok, true, distinct.errors?.join("; "));
});

test("documented migration executes v3 execution packet with v2 config through public CLI", () => {
  const directory = mkdtempSync(join(tmpdir(), "council-migration-cli-"));
  try {
    initCouncilDirectory(directory);
    const c = config();
    // Step 2: Configuration remains at version 2
    writeFileSync(join(directory, ".codex-council", "config", "config.jsonc"), JSON.stringify({ version: 2, roles: c.roles }));
    const packet = join(directory, "round.json");
    const script = fileURLToPath(new URL("./council-round.mjs", import.meta.url));
    const run = (...flags) => spawnSync(process.execPath, [script, "--check", directory, packet, ...flags], { encoding: "utf8" });

    // Legacy v2 packet remains separate and non-executable
    writeFileSync(packet, JSON.stringify(completed()));
    const legacyRun = run();
    assert.equal(legacyRun.status, 1, `Legacy exit ${legacyRun.status}: ${legacyRun.stderr || legacyRun.stdout}`);
    const legacyParsed = JSON.parse(legacyRun.stdout);
    assert.equal(legacyParsed.ok, false);
    assert.equal(legacyParsed.legacyInspection, true);
    assert.match(legacyParsed.errors.join("; "), /declare version 3 demand/);

    // Documented v3 execution packet with top-level task and turn binding
    const v3Packet = {
      version: 3, outcome: "implement", complexity: "low", risk: "low",
      threadId: "thread-1", turnId: "turn-1",
      complexityReason: "straightforward single component change",
      riskReason: "standard isolated write without service modification",
      rationale: "migrated workflow execution",
      architectureRequired: false,
      demand: { "code-reviewer": 1, workhorse: 1 },
      assignments: [
        { id: "build", role: "workhorse", purpose: "implement", acceptance: "checks", scope: ["src"], dependsOn: [], reviews: [] },
        { id: "review", role: "code-reviewer", purpose: "independent review", acceptance: "proper verdict", scope: ["src"], dependsOn: ["build"], reviews: ["build"] },
      ],
      grant: {
        threadId: "thread-1", turnId: "turn-1",
        councilWorkflow: capturedTurn(),
        agents: [grantSeat(writer, "isolated-worktree"), grantSeat(reviewer)],
      },
      writeRoute: { targetMode: "isolated-worktree", sourceBound: true, readback: true, interruptionRestart: true },
    };

    writeFileSync(packet, JSON.stringify(v3Packet));
    const v3Run = run();
    assert.equal(v3Run.status, 0, `CLI exit ${v3Run.status}: ${v3Run.stderr || v3Run.stdout}`);
    const parsed = JSON.parse(v3Run.stdout);
    assert.equal(parsed.ok, true, parsed.errors?.join("; ") ?? v3Run.stdout);
    assert.equal(parsed.version, 3);
    assert.equal(parsed.legacyInspection, undefined);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("v3 demand round retains healthy read-only incumbent covered by stronger write ceiling", () => {
  const incumbentSeat = { agent: "codex-acp", model: "gpt-6.1-sol", "reasoning-effort": "max", rank: 10 };
  const fallbackSeat = { agent: "agy", model: "gemini-4-argon", "reasoning-effort": "medium", rank: 20 };
  const workhorseSeat = { agent: "agy", model: "gemini-3.8-flash", "reasoning-effort": "high", rank: 10 };

  const c = config({
    "code-reviewer": {
      quorum: 1, width: 5, "parallel-agents": 1,
      seats: [incumbentSeat, fallbackSeat],
    },
    workhorse: {
      quorum: 1, width: 5, "parallel-agents": 1,
      seats: [workhorseSeat],
    },
  });

  const reviewerSession = {
    childId: "ct_00000000000000000000000000000001",
    parentTaskId: "thread-1",
    projectRoot: "/repo",
    agentKind: incumbentSeat.agent,
    modelId: incumbentSeat.model,
    effortId: incumbentSeat["reasoning-effort"],
    targetMode: "read-only",
    target: "/workspace",
    catalogRevision: "catalog-1",
    runtimeRevision: "runtime-1",
    status: "running",
    progress: { status: "idle" },
    lastActivity: { stage: "complete" },
    continuity: {
      version: 1,
      lineageId: "ct_00000000000000000000000000000001",
      rolesSeen: ["code-reviewer"],
      history: [{
        role: "code-reviewer",
        phaseId: "review-phase-1",
        sourceRevision: "head:rev",
        messageId: "msg-rev",
      }],
    },
  };

  const round = {
    version: 3,
    outcome: "implement",
    complexity: "high",
    risk: "high",
    rationale: "One isolated Workhorse repairs findings; existing independent Code Reviewer assesses full target",
    complexityReason: "complexity",
    riskReason: "risk",
    architectureRequired: false,
    investigation: { required: false, reason: "Known behavior" },
    threadId: "thread-1",
    turnId: "turn-1",
    verification: { present: true, checks: ["node --test"] },
    demand: { "code-reviewer": 1, workhorse: 1 },
    assignments: [
      { id: "repair-author", role: "workhorse", purpose: "implement", acceptance: "checks", scope: ["src"], dependsOn: [], reviews: [] },
      { id: "repair-full-review", role: "code-reviewer", purpose: "independent review", acceptance: "proper verdict", scope: ["src"], dependsOn: ["repair-author"], reviews: ["repair-author"] },
    ],
    grant: {
      threadId: "thread-1",
      turnId: "turn-1",
      councilWorkflow: capturedTurn(),
      agents: [
        grantSeat(workhorseSeat, "isolated-worktree"),
        grantSeat(incumbentSeat, "isolated-worktree"),
        grantSeat(fallbackSeat, "isolated-worktree"),
      ],
    },
    writeRoute: { targetMode: "isolated-worktree", sourceBound: true, readback: true, interruptionRestart: true },
    continuity: {
      projectRoot: "/repo",
      objectiveId: "obj-1",
      sourceRevision: "head:rev",
      briefDigest: "brief-sha",
      phaseIds: { "code-reviewer": "review-phase-1" },
      sessions: [reviewerSession],
    },
  };

  // 1. Positive planning case: real demand round assigns the healthy read-only incumbent under stronger write ceiling
  const plan = planCurrentRound(c, round);
  assert.equal(plan.ok, true, plan.errors?.join("; "));
  assert.equal(plan.version, 3);
  assert.equal(plan.held, false);

  const reviewAssignment = plan.assignments.find(a => a.role === "code-reviewer");
  assert.ok(reviewAssignment);
  assert.equal(reviewAssignment.action, "continue");
  assert.equal(reviewAssignment.childId, "ct_00000000000000000000000000000001");
  assert.deepEqual(reviewAssignment.seat, incumbentSeat);

  // 2. Checker contract before producer completes: producer is nextAction, reviewer is queued on dependency
  const initialCheck = checkCurrentRound(c, round);
  assert.equal(initialCheck.ok, true, initialCheck.errors?.join("; "));
  assert.equal(initialCheck.readyToClose, false);
  assert.equal(initialCheck.nextActions.length, 1);
  assert.equal(initialCheck.nextActions[0].role, "workhorse");
  assert.equal(initialCheck.nextActions[0].assignmentId, "repair-author");

  const queuedReview = initialCheck.queuedActions.find(a => a.role === "code-reviewer");
  assert.ok(queuedReview);
  assert.equal(queuedReview.action, "queue");
  assert.equal(queuedReview.reason, "dependency");
  assert.equal(queuedReview.sessionAction, "continue");
  assert.equal(queuedReview.childId, "ct_00000000000000000000000000000001");

  // 3. Integrated V3 execution: producer completes -> real public checker dispatches reviewer nextAction
  const art = (id) => ({
    id: `art-${id}`,
    sha256: "b".repeat(64),
    bytes: 200,
    baseRevision: "base",
    sourceRevision: "head:rev",
    contextDigest: "c".repeat(64),
    complete: true,
  });
  const buildArt = art("repair-author");

  const completedProducerRound = structuredClone(round);
  completedProducerRound.completion = {
    grant: structuredClone(round.grant),
    running: [],
    effectsReconciled: false,
    results: [
      {
        id: "repair-author",
        childId: "ct_writer",
        lineageId: "ct_writer",
        promptMessageId: "msg-repair-author",
        seat: workhorseSeat,
        complete: true,
        artifact: buildArt,
        inputs: {},
      },
    ],
  };

  const checked = checkCurrentRound(c, completedProducerRound);
  assert.equal(checked.ok, true, checked.errors?.join("; "));
  assert.equal(checked.readyToClose, false);

  const reviewNextAction = checked.nextActions.find(a => a.role === "code-reviewer");
  assert.ok(reviewNextAction);
  assert.equal(reviewNextAction.action, "execute");
  assert.equal(reviewNextAction.sessionAction, "continue");
  assert.equal(reviewNextAction.childId, "ct_00000000000000000000000000000001");
  assert.deepEqual(reviewNextAction.seat, incumbentSeat);
  assert.deepEqual(checked.nextAction, reviewNextAction);

  assert.equal(reviewerSession.targetMode, "read-only", "retained target remains immutable read-only");

  // 4. Negative case: read-only ceiling never authorizes a retained writer
  const writerSession = { ...reviewerSession, targetMode: "isolated-worktree" };
  const readOnlyCeilingRound = structuredClone(completedProducerRound);
  readOnlyCeilingRound.grant.agents[1].targetMode = "read-only";
  readOnlyCeilingRound.completion.grant = structuredClone(readOnlyCeilingRound.grant);
  readOnlyCeilingRound.continuity.sessions = [writerSession];

  const readOnlyCeilingPlan = planCurrentRound(c, readOnlyCeilingRound);
  const badReview = readOnlyCeilingPlan.assignments.find(a => a.role === "code-reviewer");
  assert.notEqual(badReview?.action, "continue");

  const readOnlyCeilingChecked = checkCurrentRound(c, readOnlyCeilingRound);
  const badReviewAction = readOnlyCeilingChecked.nextActions.find(a => a.role === "code-reviewer");
  assert.notEqual(badReviewAction?.sessionAction, "continue");

  // 5. Negative cases: unknown modes and mismatched task/project/tuple/catalog/runtime
  for (const mutate of [
    (r) => { r.continuity.sessions[0].targetMode = "unknown-mode"; },
    (r) => { r.continuity.sessions[0].parentTaskId = "wrong-task"; },
    (r) => { r.continuity.sessions[0].projectRoot = "/wrong-project"; },
    (r) => { r.continuity.sessions[0].modelId = "wrong-model"; },
    (r) => { r.continuity.sessions[0].catalogRevision = "wrong-catalog"; },
    (r) => { r.continuity.sessions[0].runtimeRevision = "wrong-runtime"; },
  ]) {
    const cloned = structuredClone(completedProducerRound);
    mutate(cloned);
    const res = planCurrentRound(c, cloned);
    const rev = res.assignments.find(a => a.role === "code-reviewer");
    assert.notEqual(rev?.action, "continue");

    const checkRes = checkCurrentRound(c, cloned);
    const revAction = checkRes.nextActions.find(a => a.role === "code-reviewer");
    assert.notEqual(revAction?.sessionAction, "continue");
  }
});

test("public planner and checker refuse to continue healthy read-only incumbent as writer under write grant", () => {
  const reviewerSeat = { agent: "codex-acp", model: "gpt-6.1-sol", "reasoning-effort": "max", rank: 10 };
  const workhorseSeat = { agent: "agy", model: "gemini-3.8-flash", "reasoning-effort": "high", rank: 10 };

  const c = config({
    "code-reviewer": {
      quorum: 1, width: 5, "parallel-agents": 1,
      seats: [reviewerSeat],
    },
    workhorse: {
      quorum: 1, width: 5, "parallel-agents": 1,
      seats: [workhorseSeat],
    },
  });

  // Base V3 demand round with 1 workhorse assignment and 1 code-reviewer assignment
  const round = {
    version: 3,
    outcome: "implement",
    complexity: "high",
    risk: "high",
    rationale: "Writable workhorse produces slice; reviewer reviews",
    complexityReason: "complexity",
    riskReason: "risk",
    architectureRequired: false,
    investigation: { required: false, reason: "Known behavior" },
    threadId: "thread-1",
    turnId: "turn-1",
    verification: { present: true, checks: ["node --test"] },
    demand: { "code-reviewer": 1, workhorse: 1 },
    assignments: [
      { id: "build", role: "workhorse", purpose: "implement", acceptance: "checks", scope: ["src"], dependsOn: [], reviews: [] },
      { id: "review", role: "code-reviewer", purpose: "independent review", acceptance: "proper verdict", scope: ["src"], dependsOn: ["build"], reviews: ["build"] },
    ],
    grant: {
      threadId: "thread-1",
      turnId: "turn-1",
      councilWorkflow: capturedTurn(),
      agents: [
        grantSeat(workhorseSeat, "isolated-worktree"),
        grantSeat(reviewerSeat, "isolated-worktree"),
      ],
    },
    writeRoute: { targetMode: "isolated-worktree", sourceBound: true, readback: true, interruptionRestart: true },
    continuity: {
      projectRoot: "/repo",
      objectiveId: "obj-1",
      sourceRevision: "head:rev",
      briefDigest: "brief-sha",
      phaseIds: { workhorse: "phase-wh", "code-reviewer": "phase-rev" },
      sessions: [],
    },
  };

  // Session builders
  const makeSession = (id, seat, role, phaseId, targetMode) => ({
    childId: id,
    parentTaskId: "thread-1",
    projectRoot: "/repo",
    agentKind: seat.agent,
    modelId: seat.model,
    effortId: seat["reasoning-effort"],
    targetMode,
    catalogRevision: "catalog-1",
    runtimeRevision: "runtime-1",
    status: "running",
    progress: { status: "idle" },
    lastActivity: { stage: "complete" },
    continuity: {
      version: 1,
      lineageId: id,
      rolesSeen: [role],
      history: [{ role, phaseId, sourceRevision: "head:rev", messageId: `msg-${id}` }],
    },
  });

  const genuineWriterSession = makeSession("ct_wh_writer", workhorseSeat, "workhorse", "phase-wh", "isolated-worktree");
  const readOnlyReviewerSession = makeSession("ct_rev_ro", reviewerSeat, "code-reviewer", "phase-rev", "read-only");
  const readOnlyWorkhorseSession = makeSession("ct_wh_ro", workhorseSeat, "workhorse", "phase-wh", "read-only");

  // 1. Positive controls: genuine isolated writer continues, same-child read-only reviewer continues
  const positiveRound = structuredClone(round);
  positiveRound.continuity.sessions = [genuineWriterSession, readOnlyReviewerSession];

  const posPlan = planCurrentRound(c, positiveRound);
  assert.equal(posPlan.ok, true, posPlan.errors?.join("; "));
  const posWriterAssign = posPlan.assignments.find(a => a.role === "workhorse");
  assert.equal(posWriterAssign?.action, "continue", "genuine writer incumbent continues");
  assert.equal(posWriterAssign?.childId, "ct_wh_writer");

  const posReviewAssign = posPlan.assignments.find(a => a.role === "code-reviewer");
  assert.equal(posReviewAssign?.action, "continue", "read-only reviewer incumbent continues under write ceiling");
  assert.equal(posReviewAssign?.childId, "ct_rev_ro");

  const posCheck = checkCurrentRound(c, positiveRound);
  assert.equal(posCheck.ok, true, posCheck.errors?.join("; "));
  const posNextAction = posCheck.nextActions.find(a => a.role === "workhorse");
  assert.equal(posNextAction?.action, "execute");
  assert.equal(posNextAction?.sessionAction, "continue");
  assert.equal(posNextAction?.childId, "ct_wh_writer");

  // 2. Counterexample regression (Review18 P2):
  // Writable Workhorse assignment + healthy read-only incumbent + stronger isolated-write grant
  const regressionRound = structuredClone(round);
  regressionRound.continuity.sessions = [readOnlyWorkhorseSession, readOnlyReviewerSession];

  // The read-only session snapshot itself passes continuitySnapshotUsable under the stronger write grant
  assert.equal(continuitySnapshotUsable(readOnlyWorkhorseSession, regressionRound), true);

  // Public planner MUST NOT continue the read-only child as writer:
  const regPlan = planCurrentRound(c, regressionRound);
  assert.equal(regPlan.ok, true, regPlan.errors?.join("; "));
  const regWriterAssign = regPlan.assignments.find(a => a.role === "workhorse");
  assert.equal(regWriterAssign?.action, "create", "planner refuses to continue read-only child as writer");
  assert.equal(regWriterAssign?.childId, null);
  assert.notEqual(regWriterAssign?.childId, "ct_wh_ro");

  // Code-reviewer incumbent in the same round continues normally:
  const regReviewAssign = regPlan.assignments.find(a => a.role === "code-reviewer");
  assert.equal(regReviewAssign?.action, "continue", "reviewer still continues");
  assert.equal(regReviewAssign?.childId, "ct_rev_ro");

  // Public checker MUST NOT dispatch continuation naming the read-only child:
  const regCheck = checkCurrentRound(c, regressionRound);
  assert.equal(regCheck.ok, true, regCheck.errors?.join("; "));
  const regNextAction = regCheck.nextActions.find(a => a.role === "workhorse");
  assert.equal(regNextAction?.action, "execute");
  assert.equal(regNextAction?.sessionAction, "create", "checker dispatches create, not continue, for writer");
  assert.equal(regNextAction?.childId, null);
  assert.notEqual(regNextAction?.childId, "ct_wh_ro");
});

test("independent demand refills a freed prompt slot before other prompts finish", () => {
  const c = config({ workhorse: { quorum: 1, width: 2, "parallel-agents": 2, seats: [writer, second] } });
  const round = {
    version: 3, outcome: "implement", complexity: "medium", risk: "low",
    rationale: "Independent bounded assignments", complexityReason: "Separate files", riskReason: "Isolated writes",
    architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    verification: { present: true, checks: ["focused checks"] }, demand: { workhorse: 4 },
    assignments: ["one", "two", "three", "four"].map(id => ({
      id, role: "workhorse", purpose: "produce a bounded result", acceptance: "result complete",
      scope: [`src/${id}.mjs`], dependsOn: id === "four" ? ["two"] : [], reviews: [],
    })),
    grant: { threadId: "thread-1", turnId: "turn-1", councilWorkflow: capturedTurn({ workhorse: 2 }),
      agents: [grantSeat(writer, "isolated-worktree"), grantSeat(second, "isolated-worktree")] },
  };
  const initial = checkCurrentRound(c, round);
  assert.equal(initial.ok, true, initial.errors?.join("; "));
  assert.deepEqual(initial.nextActions.map(row => row.assignmentId), ["one", "two"]);

  const one = initial.assignments.find(row => row.id === "one");
  const two = initial.assignments.find(row => row.id === "two");
  const running = row => ({ id: row.id, seat: row.seat, childId: `child-${row.id}`, promptMessageId: `prompt-${row.id}` });
  round.completion = { grant: structuredClone(round.grant), running: [running(one), running(two)], results: [] };
  const full = checkCurrentRound(c, round);
  assert.equal(full.ok, true, full.errors?.join("; "));
  assert.deepEqual(full.nextActions, []);

  round.completion.running = [running(two)];
  round.completion.results = [{ id: "one", seat: one.seat, childId: "child-one", lineageId: "lineage-one",
    promptMessageId: "prompt-one", complete: true, inputs: {}, artifact: {
      sha256: "a".repeat(64), bytes: 1, baseRevision: "base", sourceRevision: "head",
      contextDigest: "b".repeat(64), complete: true,
    } }];
  const refilled = checkCurrentRound(c, round);
  assert.equal(refilled.ok, true, refilled.errors?.join("; "));
  assert.deepEqual(refilled.nextActions.map(row => row.assignmentId), ["three"]);
  assert.equal(refilled.queuedActions.find(row => row.assignmentId === "two")?.reason, "running");
  assert.equal(refilled.queuedActions.find(row => row.assignmentId === "four")?.reason, "dependency");
});

test("a hand-authored mainRoles value cannot enable a role in the offline checker", () => {
  const parallelAgents = Object.fromEntries(ROLE_NAMES.map(role => [role, 1]));
  // A string would substring-match a role and a number would throw.
  assert.deepEqual(councilRoleIntent({ mainRoles: "workhorse", parallelAgents }).mainRoles, []);
  assert.deepEqual(councilRoleIntent({ mainRoles: 7, parallelAgents }).mainRoles, []);
  assert.deepEqual(councilRoleIntent({ mainRoles: ["workhorse"], parallelAgents }).mainRoles, ["workhorse"]);
});

test("a reviewer declared with write effects is a writer for the overlap contract", () => {
  const judge = { agent: "codex-acp", model: "model-d", "reasoning-effort": "medium" };
  const c = config({
    investigator: { quorum: 1, width: 1, seats: [second] },
    critic: { quorum: 1, width: 1, seats: [reviewer] },
    "code-reviewer": { quorum: 1, width: 1, seats: [judge] },
    workhorse: { quorum: 1, width: 1, seats: [writer] },
  });
  const round = {
    version: 3, outcome: "implement", complexity: "medium", risk: "low",
    rationale: "Critique and implement", complexityReason: "One component", riskReason: "Bounded scope",
    architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    verification: { present: true, checks: ["focused checks"] },
    demand: { investigator: 1, critic: 1, "code-reviewer": 1, workhorse: 1 },
    assignments: [
      { id: "target", role: "investigator", purpose: "inspect", acceptance: "findings",
        scope: ["src/notes.md"], dependsOn: [], reviews: [] },
      { id: "critic-write", role: "critic", purpose: "critique", acceptance: "findings", effects: ["write"],
        scope: ["src"], dependsOn: ["target"], reviews: ["target"] },
      { id: "judge", role: "code-reviewer", purpose: "judge", acceptance: "verdict", effects: ["read"],
        scope: ["docs"], dependsOn: ["critic-write"], reviews: ["critic-write"] },
      { id: "implement", role: "workhorse", purpose: "change", acceptance: "checks",
        scope: ["src/file.mjs"], dependsOn: [], reviews: [] },
    ],
    grant: { threadId: "thread-1", turnId: "turn-1",
      councilWorkflow: capturedTurn({ investigator: 1, critic: 1, "code-reviewer": 1, workhorse: 1 }),
      agents: [grantSeat(second, "read-only"), grantSeat(reviewer, "isolated-worktree"),
        grantSeat(judge, "isolated-worktree"), grantSeat(writer, "isolated-worktree")] },
  };
  // A critic that declares a write effect overlaps the workhorse, so the plan
  // must sequence them or refuse it.
  const overlap = planCurrentRound(c, round);
  assert.equal(overlap.ok, false);
  assert.match(overlap.errors.join("; "), /overlapping writers must be sequenced/);

  round.assignments[3].dependsOn = ["critic-write"];
  const sequenced = planCurrentRound(c, round);
  assert.equal(sequenced.ok, true, sequenced.errors?.join("; "));

  // A write-capable reviewer that no other reviewer judges is refused.
  const unjudged = planCurrentRound(c, { ...round, assignments: round.assignments.map((row) =>
    row.id === "judge" ? { ...row, reviews: [] } : row) });
  assert.equal(unjudged.ok, false);
  assert.match(unjudged.errors.join("; "), /a reviewer-authored fix needs a separate independent judge/);
});

test("writable Investigator overlaps require sequencing while read-only investigation can run in parallel", () => {
  const c = config({
    investigator: { quorum: 1, width: 1, seats: [second] },
    workhorse: { quorum: 1, width: 1, seats: [writer] },
  });
  const round = {
    version: 3, outcome: "implement", complexity: "medium", risk: "low",
    rationale: "Investigate and implement", complexityReason: "One component", riskReason: "Bounded scope",
    architectureRequired: false, threadId: "thread-1", turnId: "turn-1",
    verification: { present: true, checks: ["focused checks"] }, demand: { investigator: 1, workhorse: 1 },
    assignments: [
      { id: "investigate", role: "investigator", purpose: "inspect", acceptance: "findings", scope: ["src"], dependsOn: [], reviews: [] },
      { id: "implement", role: "workhorse", purpose: "change", acceptance: "checks", scope: ["src/file.mjs"], dependsOn: [], reviews: [] },
    ],
    grant: { threadId: "thread-1", turnId: "turn-1", councilWorkflow: capturedTurn(),
      agents: [grantSeat(second, "read-only"), grantSeat(writer, "isolated-worktree")] },
  };
  const readOnly = checkCurrentRound(c, round);
  assert.equal(readOnly.ok, true, readOnly.errors?.join("; "));
  assert.deepEqual(readOnly.nextActions.map(row => row.assignmentId), ["investigate", "implement"]);

  round.grant.agents[0].targetMode = "isolated-worktree";
  const overlap = planCurrentRound(c, round);
  assert.equal(overlap.ok, false);
  assert.match(overlap.errors.join("; "), /overlapping writers must be sequenced/);

  round.assignments[1].dependsOn = ["investigate"];
  const sequenced = checkCurrentRound(c, round);
  assert.equal(sequenced.ok, true, sequenced.errors?.join("; "));
  assert.deepEqual(sequenced.nextActions.map(row => row.assignmentId), ["investigate"]);
  assert.equal(sequenced.queuedActions.find(row => row.assignmentId === "implement")?.reason, "dependency");
});


test("completion grant binds access network and workspace settings", () => {
  const changes = [
    { accessMode: "trusted-full-host" },
    { toolNetworkDisabled: true },
    { deepSeekTeamwork: true },
    { workspace: { path: "/review-output", access: "write" } },
    { trustedHostRouteId: "route" },
  ];
  for (const change of changes) {
    const round = completed();
    Object.assign(round.grant.agents[2], change);
    const result = checkCouncilRound(config(), round);
    assert.equal(result.readyToClose, false);
    assert.ok(result.errors.some(error => error.includes("completion grant differs")));
  }
  const projectChanged = completed();
  projectChanged.grant.projectRoot = "/other/project";
  const projectResult = checkCouncilRound(config(), projectChanged);
  assert.equal(projectResult.readyToClose, false);
  assert.ok(projectResult.errors.some(error => error.includes("completion grant differs")));
});


test("paused or unknown seats are not selected for a council", () => {
  for (const state of [{ paused: true }, { pauseDecisionUnavailable: true }]) {
    const round = nativeWriteInput();
    Object.assign(round.grant.agents[0], state);
    const result = resolveCouncil(config(), round.grant, round);
    assert.equal(result.roles.workhorse.seats.length, 0);
    assert.ok(result.unavailable.some(row => /paused|pause state/.test(row.reason)));
  }
});

// The printed check result is bounded, but its structure and leading text stay
// readable for the coordinator.
test("the printed check result is bounded and keeps its structure", () => {
  const bounded = boundCheckOutput({ ok: false, phase: "blocked", errors: ["x".repeat(5000), "short"],
    items: Array.from({ length: 300 }, (_, index) => index) });
  assert.equal(bounded.ok, false);
  assert.equal(bounded.phase, "blocked");
  assert.match(bounded.errors[0], /^x{1000}\.\.\.\[4000 characters omitted\]$/);
  assert.equal(bounded.errors[1], "short");
  assert.equal(bounded.items.length, 201);
  assert.equal(bounded.items[199], 199);
  assert.equal(bounded.items[200], "...[100 items omitted]");
});

test("council check output has an aggregate byte limit", () => {
  const output = stringifyCheckOutput({ ok: false, readyToClose: false,
    errors: Array.from({ length: 200 }, () => "\u{1f680}".repeat(1000)) });
  assert.ok(Buffer.byteLength(output, "utf8") <= 12 * 1024);
  const result = JSON.parse(output);
  assert.equal(result.ok, false);
  assert.equal(result.readyToClose, false);
  assert.equal(result.outputTruncated, true);
  assert.equal(result.errorCount, 200);
  assert.equal(result.errors.length, 3);
});
test("every Council role can implement under an exact write grant and none under a read-only grant", () => {
  for (const role of ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]) {
    const council = config({ [role]: { quorum: 1, width: 1, seats: [second] } });
    const round = {
      version: 3, outcome: "implement", complexity: "medium", risk: "low",
      rationale: "Scoped repair", complexityReason: "One module", riskReason: "Local fixture",
      architectureRequired: false, threadId: "test", turnId: "turn",
      verification: { present: true, checks: ["focused checks"] }, demand: { [role]: 1 },
      assignments: [{ id: "change", role, purpose: "Repair", acceptance: "Tests pass",
        effects: ["write"], scope: ["src/change.js"], dependsOn: [], reviews: [] }],
      grant: { threadId: "test", turnId: "turn", councilWorkflow: capturedTurn(),
        agents: [grantSeat(second, "read-only")] },
    };
    assert.equal(planCurrentRound(council, round).ok, false, role);
    for (const mode of ["current-branch", "isolated-worktree"]) {
      round.grant.agents[0].targetMode = mode;
      const planned = planCurrentRound(council, round);
      assert.equal(planned.ok, true, role);
      assert.equal(planned.assignments[0].role, role);
    }
  }
});

test("one write assignment does not disqualify a role's read-only seats", () => {
  const round = (modes, assignments) => ({
    version: 3, outcome: "implement", complexity: "medium", risk: "low",
    rationale: "Scoped repair", complexityReason: "One module", riskReason: "Local fixture",
    architectureRequired: false, threadId: "test", turnId: "turn",
    verification: { present: true, checks: ["focused checks"] },
    demand: { investigator: assignments.length }, assignments,
    grant: { threadId: "test", turnId: "turn", councilWorkflow: capturedTurn(),
      agents: [grantSeat(writer, modes[0]), grantSeat(second, modes[1])] },
  });
  const row = (id, effects, file) => ({ id, role: "investigator", purpose: "Investigate", acceptance: "Findings",
    effects: [effects], scope: [file], dependsOn: [], reviews: [] });
  const work = [row("inspect", "read", "src/one.js"), row("change", "write", "src/two.js")];
  const modeOf = modes => seat => modes[seat.agent === writer.agent ? 0 : 1];
  for (const seats of [[writer, second], [second, writer]]) {
    const council = config({ investigator: { quorum: 2, width: 2, seats } });
    for (const modes of [["isolated-worktree", "read-only"], ["read-only", "current-branch"]]) {
      const planned = planCurrentRound(council, round(modes, work));
      assert.equal(planned.ok, true, planned.errors?.join("; "));
      const byId = Object.fromEntries(planned.assignments.map(item => [item.id, item.seat]));
      assert.notEqual(modeOf(modes)(byId.change), "read-only");
      assert.equal(modeOf(modes)(byId.inspect), "read-only");
    }
    assert.equal(planCurrentRound(council, round(["read-only", "read-only"], work)).ok, false);
  }
  // Width stays a bound: a writable seat ranked beyond it is not drafted for the write.
  const narrow = config({ investigator: { quorum: 1, width: 1, seats: [second, writer] } });
  assert.equal(planCurrentRound(narrow, round(["current-branch", "read-only"], work)).ok, false);
});
