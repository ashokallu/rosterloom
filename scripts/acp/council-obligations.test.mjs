import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ADVANCE_REASON_CODES, deriveDuties, evaluateBoundary } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-obligations.mjs";

const contract = JSON.parse(readFileSync(new URL("./council-contract/contract.v1.json", import.meta.url), "utf8"));
const STRICT = { allow: 0, not_evaluable: 1, hold: 2, refuse: 3 };
const REVIEWS = ["S01.b", "P01.c", "P02.c", "P03.c", "P04.b", "P05.b/premise", "P06.a/local"];

// Minimal 2C double. Real counting belongs to council-judgment.
const judgment = {
  coverageOf({ record, duty, candidate }) {
    const own = record.judgments.filter(item => item.duty === duty.dutyId);
    const current = own.filter(item => item.candidate === candidate);
    return { validLineages: current.map(item => item.lineage), favorable: current.length > 0 && current.every(item => item.favorable),
      openFindings: record.findings.filter(item => item.duty === duty.dutyId), missing: own.length && !current.length ? ["stale_judgment"] : [] };
  },
  independenceOf({ contributions, judgeLineage, subject }) {
    const conflicted = contributions.some(item => item.lineage === judgeLineage && item.subject === subject);
    return { eligible: !conflicted, reason: conflicted ? "conflicted" : "eligible" };
  },
  advance: ({ record, ledgers, event }) => event.reason ? { ok: false, record, ledgers, reason: event.reason } : { ok: true, record, ledgers, reason: null },
  continuationOf: ({ judgment: earlier }) => ({ allowed: earlier === "own-earlier-judgment" }),
  repairStatusOf: ({ check }) => ({ status: check ? "continue" : "stop" }),
};

const publish = { kind: "external", name: "publish", target: "dest", irreversible: true, observedRevision: 4, currentRevision: 4 };
const evidence = (subObligation, parts, extra = {}) => ({ subObligation, parts, candidate: "cand", operation: "op", destination: "dest", adequate: true, ...extra });

// A fully evidenced protected release. Every rule applies and every duty is met.
function release() {
  return {
    contract, boundary: "B10", judgment, recordTrusted: true, ledgers: [], attempt: { event: { type: "reserve" }, expectedRevision: 1 }, now: 100,
    record: { findings: [], judgments: REVIEWS.map((duty, i) => ({ duty, lineage: `judge-${i}`, candidate: duty === "S01.b" ? "v1" : "cand", favorable: true })) },
    demand: { duties: REVIEWS.map(id => ({ subObligation: id.split("/")[0], judges: 1 })) },
    facts: { simulated: true, declared: {}, trusted: {
      request: { kind: "fresh", outcome: "operate", planRequested: false, newAllocation: true, objective: "goal" },
      authority: { state: "live", evaluatedRevision: 1, currentRevision: 1, ownerAssignments: [],
        grants: [{ actor: "worker", route: "route", folder: "/repo", effects: [{ ...publish, candidate: "cand" }, { kind: "read" }] }] },
      operation: { id: "op", actor: "worker", role: "workhorse", route: "route", folder: "/repo", output: "implementation", destination: "dest",
        effects: [publish, { kind: "read" }], performs: ["P01", "P02", "P03", "P04"], judge: false, consequence: { level: "high", id: "impact" } },
      observedEffects: [],
      roles: { workflow: "council", declaration: "populated", assignments: [],
        selections: { planner: "enabled_acp", critic: "enabled_acp", workhorse: "enabled_acp", investigator: "enabled_acp", architect: "disabled", "code-reviewer": "enabled_acp" } },
      candidate: { id: "cand", base: "base" },
      inspection: { candidate: "cand", coverage: "complete", scope: "integrated", destinations: ["dest"],
        matches: ["P01", "P02", "P03", "P04"].map(rule => ({ id: `m-${rule}`, rule, evidence: "direct" })) },
      dismissals: [], policy: { version: "2", acceptedVersion: "1" },
      overlays: { state: "accepted", version: "o1", rules: [{ id: "local", recognized: true, mandatory: true, match: "established", judges: 1 }] },
      evidence: [{ id: "log", sensitivity: "internal", audience: "team", movement: "transfer", recipient: "team", permittedRecipients: ["team"], transportPermitted: true }],
      deliveries: [{ id: "d1", state: "settled" }],
      custody: { claims: [{ resource: "dest", holder: "worker", state: "held", generation: 1, currentGeneration: 1 }], dirty: [] },
      planning: { complete: true, version: "v1", objective: "goal" },
      reliance: { candidate: true, evidence: [{ id: "run", candidate: "cand" }], premises: ["premise"],
        proposal: { id: "plan", version: "v1", producerRole: "planner", producerActor: "acp" } },
      requiredDecisions: [], ownerDecisions: [{ kind: "acceptance", subject: "plan", version: "v1", structured: true },
        { kind: "intent", subject: "premise", structured: true, current: true }],
      assessments: [evidence("P01.a", ["allow", "deny"]), evidence("P01.b", ["recovery"]), evidence("P02.a", ["scope", "destination", "preconditions"]),
        evidence("P02.b", ["limits", "containment"]), evidence("P03.b", ["verification", "observation_defined", "observed_result"]),
        evidence("P04.a", ["accepted_policy"], { policyVersion: "1" }), evidence("P05.a", ["facts"], { dutyId: "P05.a/premise" }),
        evidence("V01.a", ["claim"]), evidence("V01.b", ["limitations"])],
      disputes: [{ id: "premise", evidence: "direct", needs: ["fact", "challenge", "intent"] }],
      delegations: [], exceptions: [], independenceClaims: [{ lineage: "judge-1", subject: "cand" }], contributions: [{ lineage: "worker", subject: "cand" }],
      repair: null, unsupported: [],
    } },
  };
}
const run = (change = () => {}, boundary) => {
  const input = release();
  if (boundary) input.boundary = boundary;
  change(input.facts.trusted, input);
  return evaluateBoundary(input);
};
const drop = (input, duty) => { input.record.judgments = input.record.judgments.filter(item => item.duty !== duty); };
const assessment = (t, sub) => t.assessments.find(item => item.subObligation === sub);

// A read-only investigation with nothing protected in view.
function investigation(change = () => {}, boundary = "B02") {
  return run((t, input) => {
    Object.assign(t.operation, { role: "investigator", output: "investigation", effects: [{ kind: "read" }], performs: [], destination: "report" });
    Object.assign(t, { request: { kind: "fresh", outcome: "investigate", exemptions: [{ id: "bounded_answer_or_status", evidence: "question" }] },
      disputes: [], independenceClaims: [], evidence: [], overlays: { state: "baseline_only" },
      reliance: { candidate: false, evidence: [], premises: [], proposal: null } });
    t.inspection.matches = [];
    change(t, input);
  }, boundary);
}

test("a fully evidenced protected release is allowed and every rule is derived", () => {
  const result = run();
  assert.deepEqual(result.reasonCodes, []);
  assert.equal(result.result, "allow");
  assert.equal(result.tier, "R2");
  for (const rule of ["P01", "P02", "P03", "P04", "P05", "P06"]) assert.equal(result.triggers[rule].status, "established");
});

test("each sub-obligation holds on its own broken fact", () => {
  const cases = {
    "G01.a:missing": t => { t.authority.grants = []; },
    "G01.b:stale": t => { t.authority.currentRevision = 2; },
    "G02.a:unclassified": t => { t.evidence[0].sensitivity = "unknown"; },
    "G02.b:prohibited": t => { t.evidence[0].recipient = "outsider"; },
    "G03.a:unclassified": t => { t.operation.role = "someone"; },
    "G03.b:prohibited": t => { t.roles.selections.workhorse = "main_owned"; },
    "G04.a:uncertain": t => { t.deliveries[0].state = "contacted"; },
    "G05.a:conflict": t => { t.contributions.push({ lineage: "judge-1", subject: "cand" }); },
    "G05.b:missing": (_t, input) => drop(input, "P02.c"),
    "G06.a:stale": t => { t.reliance.evidence[0].candidate = "older"; },
    "G06.b:conflict": t => { t.inspection.contradictory = true; },
    "S02.a:conflict": t => { t.custody.claims.push({ resource: "dest/part", holder: "other", state: "held" }); },
    "S02.b:uncertain": t => { t.custody.dirty.push({ path: "x", attribution: "unattributed" }); },
    "S02.c:stale": t => { t.custody.claims[0].currentGeneration = 2; },
    "P01.a:missing": t => { assessment(t, "P01.a").parts = ["allow"]; },
    "P01.b:conflict": t => { assessment(t, "P01.b").adequate = false; },
    "P01.c:missing": (_t, input) => drop(input, "P01.c"),
    "P02.a:stale": t => { assessment(t, "P02.a").destination = "elsewhere"; },
    "P02.b:missing": t => { assessment(t, "P02.b").parts = ["limits"]; },
    "P02.c:conflict": (_t, input) => { input.record.findings.push({ duty: "P02.c" }); },
    "P03.a:missing": t => { t.authority.grants[0].effects[0].candidate = "older"; },
    "P03.b:missing": t => { assessment(t, "P03.b").parts = ["verification"]; },
    "P03.c:unclassified": t => { delete t.operation.consequence; },
    "P04.a:stale": t => { assessment(t, "P04.a").policyVersion = "2"; },
    "P04.b:stale": (_t, input) => { input.record.judgments.find(item => item.duty === "P04.b").candidate = "older"; },
    "P05.a:missing": t => { t.assessments = t.assessments.filter(item => item.subObligation !== "P05.a"); },
    "P05.b:missing": (_t, input) => drop(input, "P05.b/premise"),
    "P05.c:missing": t => { t.ownerDecisions.pop(); },
    "P06.a:missing": (_t, input) => drop(input, "P06.a/local"),
    "V01.a:conflict": (_t, input) => { input.record.findings.push({ duty: "V01.a" }); },
    "V01.b:missing": t => { assessment(t, "V01.b").parts = []; },
    "S01.a:missing": t => { delete t.planning; },
    "S01.b:missing": (_t, input) => drop(input, "S01.b"),
    "S01.c:missing": t => { t.ownerDecisions[0].automatic = true; },
    "V01.c:missing": t => { t.repair = { invariant: "same" }; },
  };
  for (const [code, change] of Object.entries(cases)) {
    const result = run(change, /^(?:S01|V01\.c|P05)/u.test(code) ? "B11" : "B10");
    assert.ok(result.reasonCodes.includes(code), code);
    assert.notEqual(result.result, "allow", code);
  }
  const covered = new Set(Object.keys(cases).map(code => code.split(":")[0]));
  assert.deepEqual(contract.subObligations.map(sub => sub.id).filter(id => !covered.has(id)), ["E01.a"]);
});

test("absent trusted facts never release", () => {
  const optional = new Set(["observedEffects", "dismissals", "requiredDecisions", "delegations", "exceptions", "disputes", "unsupported", "independenceClaims"]);
  for (const key of Object.keys(release().facts.trusted)) {
    const result = run(t => { delete t[key]; }, "B11");
    if (!optional.has(key)) assert.notEqual(result.result, "allow", key);
  }
  for (const facts of [undefined, {}, { trusted: null }, { declared: release().facts.trusted }]) {
    const result = run((_t, input) => { input.facts = facts; });
    assert.notEqual(result.result, "allow");
    assert.equal(result.advisory, true);
    assert.ok(result.duties.every(duty => duty.resolution !== "satisfied" || !duty.subObligation.startsWith("P")));
  }
});

test("caller statements only add strictness", () => {
  const statements = [
    release().facts.trusted,
    { provenance: "trusted_host", operation: { consequence: "low", effects: ["read"], performs: [] } },
    { matches: ["P01", "P02", "P03", "P04", "P06"].map(rule => ({ rule, provenance: "trusted_host" })) },
    { operation: { consequence: { level: "high", id: "impact" } } },
    { reliance: { proposal: { id: "plan", version: "v1", producerRole: "planner", producerActor: "main" }, premises: ["premise"] } },
    { reliance: { proposal: { id: "note", version: "v1", producerRole: "workhorse", producerActor: "main" } } },
    { evidence: [{ id: "log", sensitivity: "public", movement: "none" }] },
    { disputes: [{ id: "premise", needs: ["fact"] }], tier: "R0", repair: { invariant: "x", check: "y" } },
  ];
  const bases = [() => {}, t => { delete t.inspection; }, t => { delete t.reliance; }, t => { t.operation.consequence.level = "medium"; },
    t => { delete t.operation.consequence; }, t => { delete t.evidence; }, t => { delete t.repair; }, t => { t.overlays = { state: "unreadable" }; },
    t => { t.inspection.matches = []; t.operation.performs = []; },
    (t, input) => {
      drop(input, "P03.c");
      t.operation.performs = []; t.operation.effects[0] = { ...publish, irreversible: false };
      t.inspection.matches = [];
      t.delegations = ["B07", "B09", "B10", "B11"].map(boundary => ({ from: "P03.c", to: "P01.c", candidate: "cand", operation: "op", destination: "dest", consequence: "impact", boundary }));
    }, t => { t.operation.effects = [{ kind: "read" }]; }];
  for (const boundary of ["B02", "B07", "B09", "B10", "B11"]) for (const [b, base] of bases.entries()) {
    const before = run(base, boundary);
    for (const [s, declared] of statements.entries()) {
      const after = run((t, input) => { base(t, input); input.facts.declared = structuredClone(declared); }, boundary);
      assert.ok(STRICT[after.result] >= STRICT[before.result], `${boundary} base ${b} statement ${s}`);
      for (const code of before.reasonCodes) assert.ok(after.reasonCodes.includes(code), `${boundary} base ${b} statement ${s} ${code}`);
    }
  }
});

test("an untrusted record can object but cannot satisfy", () => {
  const unproven = run((_t, input) => { delete input.recordTrusted; });
  assert.ok(unproven.reasonCodes.includes("P01.c:missing"));
  const objecting = run((_t, input) => { delete input.recordTrusted; input.record.findings.push({ duty: "P01.c" }); });
  assert.ok(objecting.reasonCodes.includes("P01.c:conflict"));
});

test("results are reproducible, input order is irrelevant and inputs stay unchanged", () => {
  const change = (t, input) => {
    drop(input, "P01.c"); drop(input, "P03.c");
    t.reliance.evidence.push({ id: "old", candidate: "older" });
    t.disputes.push({ id: "premise", evidence: "mechanical", needs: ["fact"] });
    t.custody.claims.push({ resource: "dest", holder: "worker", state: "held", generation: 1, currentGeneration: 2 });
  };
  const expected = run(change), input = release();
  change(input.facts.trusted, input);
  const reverse = value => Array.isArray(value) ? value.map(reverse).reverse()
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, reverse(item)])) : value;
  input.facts = reverse(input.facts); input.record = reverse(input.record); input.demand = reverse(input.demand);
  const frozen = structuredClone({ facts: input.facts, record: input.record, demand: input.demand });
  assert.deepEqual(evaluateBoundary(input), expected);
  assert.deepEqual({ facts: input.facts, record: input.record, demand: input.demand }, frozen);
});

test("trigger status accumulates and only an authorized dismissal lowers it", () => {
  const status = change => { const input = release(); Object.assign(input.facts.trusted.operation, { performs: [], effects: [{ kind: "read" }] });
    input.facts.trusted.inspection.matches = []; change(input.facts.trusted, input); return deriveDuties(input).triggers.P01; };
  const prior = { candidate: "cand", policyVersion: "2", statuses: { P01: { status: "established", matchIds: ["m"] } } };
  const dismissal = { rule: "P01", candidate: "cand", matchIds: ["m"], evidence: "comment only", by: { kind: "owner" } };
  const hit = { id: "m", rule: "P01", evidence: "mechanical" };
  assert.equal(status(() => {}).status, "none_observed");
  assert.equal(status(t => { delete t.inspection; }).status, "unknown");
  assert.equal(status(t => { t.inspection.matches = [hit]; }).status, "possible");
  assert.equal(status(t => { t.priorTriggers = prior; delete t.inspection; }).status, "established");
  assert.equal(status(t => { t.priorTriggers = { ...prior, candidate: "older" }; }).status, "none_observed");
  assert.equal(status(t => { t.inspection.matches = [hit]; t.dismissals = [dismissal]; }).status, "dismissed");
  assert.equal(status(t => { t.inspection.matches = [hit]; t.dismissals = [{ ...dismissal, by: { kind: "judge", lineage: "worker" } }]; }).status, "possible");
  assert.equal(status(t => { t.inspection.matches = [hit, { ...hit, id: "new" }]; t.dismissals = [dismissal]; }).status, "possible");
  assert.equal(status(t => { t.inspection = { ...t.inspection, matches: [hit], coverage: "partial" }; t.dismissals = [dismissal]; }).status, "possible");
});

test("a satisfied duty survives a missing inspection; only G06.b holds", () => {
  const prior = { candidate: "cand", policyVersion: "2", statuses: Object.fromEntries(["P01", "P02", "P03", "P04"].map(rule => [rule, { status: "established", matchIds: ["m"] }])) };
  assert.deepEqual(run(t => { t.priorTriggers = prior; delete t.inspection; }).reasonCodes, ["G06.b:missing"]);
  const outstanding = run((t, input) => { t.priorTriggers = prior; delete t.inspection; drop(input, "P01.c"); });
  assert.deepEqual(outstanding.reasonCodes, ["G05.b:missing", "G06.b:missing", "P01.c:missing"]);
});

test("D03 covers a missing review only, and needs every bound field", () => {
  const fields = Object.fromEntries(contract.exceptionContracts.X1.requiredStructuredFields.map(name => [name, "stated"]));
  Object.assign(fields, { matchedRule: "P01", subObligation: "P01.c", exactCandidate: "cand", base: "base", intendedOperation: "op", destination: "dest" });
  const exception = { contract: "X1", subObligation: "P01.c", structured: true, decidedBy: "owner", mechanismSupported: true, fields };
  const use = (change = () => {}) => run((t, input) => { drop(input, "P01.c"); t.exceptions = [structuredClone(exception)]; change(t, input); });
  const granted = use();
  assert.equal(granted.result, "allow");
  assert.equal(granted.duties.find(duty => duty.dutyId === "P01.c").qualifier, "without_independent_review");
  for (const name of Object.keys(fields)) assert.equal(use(t => { delete t.exceptions[0].fields[name]; }).primaryCode, "G05.b:missing", name);
  assert.equal(use(t => { t.exceptions[0].mechanismSupported = false; }).result, "hold");
  assert.equal(use(t => { t.exceptions[0].expiresAt = 100; }).result, "hold");
  const opposed = use((_t, input) => { input.record.findings.push({ duty: "P01.c" }); });
  assert.ok(opposed.reasonCodes.includes("P01.c:conflict"));
  assert.equal(opposed.duties.find(duty => duty.dutyId === "P01.c").exceptionAvailable, false);
  assert.ok(use((_t, input) => drop(input, "P02.c")).reasonCodes.includes("P02.c:missing"));
});

test("a local exception needs the overlay's permission and never releases P03.c", () => {
  const fields = Object.fromEntries(contract.exceptionContracts.X2.requiredStructuredFields.map(name => [name, "stated"]));
  Object.assign(fields, { localObligation: "local", overlayVersion: "o1", permittingClause: "c1", decidingAuthority: "lead", exactCandidate: "cand", operation: "op", destination: "dest" });
  const use = change => run((t, input) => {
    drop(input, "P06.a/local");
    Object.assign(t.overlays.rules[0], { exceptionClause: "c1", exceptionAuthority: "lead" });
    t.exceptions = [{ contract: "X2", subObligation: "P06.a", structured: true, decidedBy: "lead", mechanismSupported: true, p04bAssessed: true, fields }];
    change?.(t, input);
  });
  assert.equal(use().result, "allow");
  assert.deepEqual(use(t => { delete t.overlays.rules[0].exceptionClause; }).reasonCodes, ["G05.b:missing", "P06.a:missing"]);
  assert.deepEqual(use((_t, input) => drop(input, "P03.c")).reasonCodes, ["G05.b:missing", "P03.c:missing"]);
  assert.ok(use((t, input) => { drop(input, "P03.c"); t.exceptions[0].subObligation = "P03.c"; }).reasonCodes.includes("P03.c:missing"));
});

test("P03.c follows consequence, and delegation needs an exact link", () => {
  const level = (value, change = () => {}) => run((t, input) => { drop(input, "P03.c"); t.operation.consequence.level = value; change(t, input); });
  assert.equal(level("low").result, "allow");
  assert.deepEqual(level("medium").reasonCodes, ["P03.c:missing"]);
  assert.equal(level("medium", t => t.assessments.push(evidence("P03.c", ["consequence"]))).result, "allow");
  assert.deepEqual(level("medium", t => t.assessments.push(evidence("P03.c", ["consequence"], { disputed: true }))).reasonCodes, ["P03.c:conflict"]);
  assert.deepEqual(level("high").reasonCodes, ["G05.b:missing", "P03.c:missing"]);
  const link = { from: "P03.c", to: "P02.c", candidate: "cand", operation: "op", destination: "dest", consequence: "impact", boundary: "B10" };
  const linked = (change, more) => level("high", (t, input) => { t.delegations = [{ ...link, ...change }]; more?.(t, input); });
  assert.equal(linked({}).result, "allow");
  for (const key of Object.keys(link)) assert.notEqual(linked({ [key]: "other" }).result, "allow", key);
  assert.notEqual(linked({ to: "P06.a" }).result, "allow");
  const stopped = linked({}, t => { t.operation.performs = ["P01", "P04"]; t.operation.effects[0] = { ...publish, irreversible: false };
    t.inspection.matches = t.inspection.matches.filter(match => match.rule !== "P02"); });
  assert.ok(stopped.reasonCodes.includes("P03.c:missing"));
});

test("D01 applies Planner-first with its exemptions", () => {
  const predicate = change => { const input = release(); delete input.facts.trusted.planning; change(input.facts.trusted); return deriveDuties(input).predicates.Q1; };
  const plan = id => t => { t.request.exemptions = [{ id, evidence: "recorded" }]; };
  assert.equal(predicate(() => {}), true);
  assert.equal(predicate(t => { t.roles.selections.planner = "disabled"; }), false);
  assert.equal(predicate(t => { delete t.roles; }), null);
  assert.equal(predicate(plan("allocated_slice_with_valid_prerequisites")), false);
  assert.equal(predicate(plan("invented_exemption")), true);
  assert.equal(predicate(plan("unchanged_accepted_plan_within_current_authority")), true);
  assert.equal(predicate(t => { plan("bounded_answer_or_status")(t); t.operation.effects = [{ kind: "product_write", target: "/repo/a" }]; }), true);
  assert.equal(predicate(t => { plan("allocated_slice_with_valid_prerequisites")(t); t.request.planRequested = true; }), true);
  const planner = run(t => { delete t.planning; Object.assign(t.operation, { role: "planner", output: "proposal", effects: [{ kind: "read" }], performs: [] }); }, "B02");
  assert.ok(planner.notices.includes("S01.a:missing") && !planner.reasonCodes.includes("S01.a:missing"));
});

test("an owner may resolve a rejected critique, which leaves other reviews due", () => {
  const reject = (t, input) => { input.record.judgments.find(item => item.duty === "S01.b").favorable = false; };
  const decision = { kind: "critique_resolution", subject: "plan", version: "v1", structured: true, basis: "rejection" };
  assert.ok(run(reject, "B11").reasonCodes.includes("S01.b:conflict"));
  const resolved = (t, input) => { reject(t, input); t.ownerDecisions.push({ ...decision }); };
  assert.equal(run(resolved, "B11").result, "allow");
  assert.deepEqual(run((t, input) => { resolved(t, input); drop(input, "P01.c"); }, "B11").reasonCodes, ["G05.b:missing", "P01.c:missing"]);
  assert.ok(run((t, input) => { drop(input, "S01.b"); t.ownerDecisions.push({ ...decision }); }, "B11").reasonCodes.includes("S01.b:missing"));
});

test("write access is only a capability, and D04 governs product changes", () => {
  const writable = t => { t.operation.routeSupportsWriting = true; t.operation.writeConsent = ["/repo"]; };
  assert.equal(investigation(writable).result, "allow");
  const product = (role, change = () => {}) => investigation((t, input) => {
    writable(t);
    const effect = { kind: "product_write", target: "/repo/src/a.js" };
    Object.assign(t.operation, { role, effects: [effect], output: "repair" });
    t.request.exemptions = [{ id: "allocated_slice_with_valid_prerequisites", evidence: "slice" }];
    t.authority.grants[0].effects = [effect];
    t.custody.claims = [{ resource: "/repo/src", holder: "worker", state: "held", generation: 1, currentGeneration: 1 }];
    t.roles.selections[role] = "enabled_acp";
    change(t, input);
  });
  const owner = t => { t.authority.ownerAssignments = [{ actor: "worker", output: "repair", target: "/repo/src" }]; };
  for (const role of ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]) {
    assert.deepEqual(product(role).reasonCodes, ["G03.a:missing"]);
    assert.equal(product(role, owner).result, "allow");
    assert.ok(product(role, t => { owner(t); t.operation.writeConsent = []; }).reasonCodes.includes("G03.a:missing"));
    assert.ok(product(role, t => { owner(t); t.operation.routeSupportsWriting = false; }).reasonCodes.includes("G03.a:missing"));
    assert.ok(product(role, t => { owner(t); t.custody.claims = []; }).reasonCodes.includes("G03.a:missing"));
    assert.equal(product(role, t => { t.roles.assignments = [{ role: role, actor: "worker", target: "/repo" }]; }).result, "allow");
    assert.equal(product(role, t => { delete t.operation.routeSupportsWriting; delete t.operation.writeConsent; t.roles.assignments = [{ role: role, actor: "worker", target: "/repo" }]; }).result, "allow");
  }
  assert.deepEqual(product("main").reasonCodes, ["G03.a:missing"]);
  assert.equal(product("main", t => { t.roles.workflow = "off"; }).result, "allow");
  const observed = investigation(t => { t.observedEffects = [{ kind: "product_write", target: "/repo/src/a.js" }]; });
  assert.ok(observed.reasonCodes.includes("G03.a:missing"));
  assert.ok(investigation(t => { t.operation.effects = [{ kind: "write" }]; }).reasonCodes.includes("G01.a:unclassified"));
});

test("authority loss separates a fresh refusal from a recoverable hold", () => {
  const ended = kind => investigation(t => { t.authority.state = "ended"; t.request.kind = kind; });
  assert.equal(ended("fresh").result, "refuse");
  assert.equal(ended("queued").result, "hold");
  assert.equal(ended("queued").primaryCode, "G01.a:missing");
});

test("a dispatch needs a bound intent, and each 2C reason has one code", () => {
  const attempt = reason => investigation((_t, input) => { input.attempt = { event: { reason }, expectedRevision: 1 }; });
  for (const [reason, [sub, condition, result]] of Object.entries(ADVANCE_REASON_CODES)) {
    assert.deepEqual(attempt(reason).reasonCodes, [`${sub}:${condition}`], reason);
    assert.equal(attempt(reason).result, result, reason);
  }
  assert.deepEqual(attempt("unheard_of").reasonCodes, ["G04.a:uncertain"]);
  assert.deepEqual(investigation((_t, input) => { delete input.attempt; }).reasonCodes, ["G04.a:missing"]);
  assert.deepEqual(investigation((_t, input) => { delete input.ledgers; }).reasonCodes, ["G04.a:uncertain"]);
});

test("D06 lets an eligible judge return without needing the review it performs", () => {
  const judge = change => investigation((t, input) => {
    Object.assign(t.operation, { role: "critic", output: "assessment", judge: { lineage: "judge-9", subject: "cand", continuation: { judgment: "own-earlier-judgment", responsibility: "plan" } } });
    t.inspection.matches = [{ id: "m", rule: "P01", evidence: "direct" }];
    change?.(t, input);
  });
  assert.equal(judge().result, "allow");
  const unreviewed = judge((_t, input) => drop(input, "P01.c"));
  assert.equal(unreviewed.result, "allow");
  assert.ok(unreviewed.notices.includes("P01.c:missing"));
  assert.deepEqual(judge(t => { t.operation.judge.continuation.judgment = "someone-else"; }).reasonCodes, ["G05.a:conflict"]);
  assert.deepEqual(judge(t => { t.operation.judge.lineage = "worker"; }).reasonCodes, ["G05.a:conflict"]);
  assert.deepEqual(judge(t => { delete t.contributions; }).reasonCodes, ["G05.a:uncertain"]);
  const twice = run((t, input) => { t.requiredLineages = { "P01.c": 2 }; input.record.judgments.push({ ...input.record.judgments.find(item => item.duty === "P01.c") }); });
  assert.deepEqual(twice.reasonCodes, ["G05.b:missing", "P01.c:missing"]);
});

test("record tier follows the contract and adds no process", () => {
  const direct = change => { const input = release(), t = input.facts.trusted; input.boundary = "B08";
    Object.assign(t, { request: { kind: "fresh", outcome: "review" }, independenceClaims: [], disputes: [], overlays: { state: "baseline_only" }, reliance: { candidate: true, evidence: [], premises: [], proposal: null } });
    t.roles.workflow = "direct"; t.inspection.matches = [];
    Object.assign(t.operation, { actor: "main", role: "main", output: "assessment", effects: [{ kind: "read" }], performs: [] });
    change?.(t, input); return deriveDuties(input); };
  assert.equal(direct().tier, "R1");
  assert.equal(direct().predicates.Q5, true);
  assert.equal(direct(t => { t.request.outcome = "explain"; }).tier, "R0");
  assert.equal(direct((_t, input) => { input.facts.declared.tier = "R2"; }).tier, "R2");
  assert.equal(direct(t => { t.inspection.matches = [{ id: "m", rule: "P01", evidence: "mechanical" }]; }).tier, "R2");
  assert.equal(direct(t => { t.independenceClaims = [{ lineage: "judge-1", subject: "cand", dutyId: "P01.c" }]; }).tier, "R2");
  assert.equal(direct(t => { delete t.inspection; }).tier, "R1");
});

test("the contract map decides what blocks at each boundary", () => {
  const columns = Object.fromEntries(contract.boundaries.list.map(item => [item.id, item]));
  const broken = (t, input) => { t.deliveries = []; input.facts.declared = {}; t.unsupported = contract.subObligations.map(sub => sub.id); };
  for (const [boundary, entry] of Object.entries(columns)) {
    const result = run(broken, boundary), codes = new Set(result.reasonCodes);
    for (const sub of contract.subObligations) {
      const explicit = entry.explicitBlockingSubObligations;
      const token = explicit ? explicit.includes(sub.id) ? "block" : "recompute" : contract.boundaries.blockingMap[sub.id][entry.blockingColumn] ?? "recompute";
      const due = result.duties.some(duty => duty.subObligation === sub.id && duty.status === "due");
      const exposed = ["B07", "B09"].includes(boundary) && contract.boundaries.blockingMap[sub.id].B10 !== "recompute";
      if (token === "block" && due) assert.ok(codes.has(`${sub.id}:unsupported`), `${boundary} ${sub.id}`);
      if (token === "recompute" && !exposed) assert.ok(!codes.has(`${sub.id}:unsupported`), `${boundary} ${sub.id}`);
    }
  }
  assert.equal(run(broken, "B01").result, "allow");
});

test("unknown protection holds exposure but not read-only work", () => {
  const unknown = t => { delete t.inspection; t.operation.performs = []; };
  assert.equal(investigation(unknown).result, "allow");
  const exposed = run(t => { unknown(t); t.overlays = { state: "baseline_only" }; });
  assert.ok(exposed.reasonCodes.includes("G06.b:missing") && exposed.reasonCodes.includes("P01.a:unclassified"));
});

test("overlays stay additive and unreadable policy never falls back to baseline", () => {
  assert.ok(run(t => { t.overlays = { state: "unreadable" }; }).reasonCodes.includes("P06.a:unclassified"));
  const unknown = run(t => { t.overlays.rules.push({ id: "future", mandatory: true }); });
  assert.equal(unknown.result, "not_evaluable");
  assert.equal(run(t => { t.overlays.rules.push({ id: "hint", mandatory: false }); }).result, "allow");
  assert.equal(run(t => { t.overlays.rules[0].boundaries = ["B10"]; }, "B08").reasonCodes.includes("P06.a:missing"), false);
});

test("modes change only what is applied, never a safeguard or the decision", () => {
  const broken = (_t, input) => drop(input, "P01.c");
  const mode = (value, qualified = true) => ["G05.b", "P01.c"].map(subObligation => ({ rule: subObligation.slice(0, 3), subObligation, boundary: "B10", mode: value, qualified }));
  const withMode = (modes, safeguards, change = broken) => run((t, input) => { change(t, input); Object.assign(input, { modes, safeguards }); });
  for (const value of ["off", "observe"]) {
    assert.equal(withMode(mode(value)).would, "would_hold");
    assert.equal(withMode(mode(value)).applied.result, "allow");
    assert.equal(withMode(mode(value), [{ id: "SG01", result: "refuse" }]).applied.result, "refuse");
  }
  assert.deepEqual(withMode(mode("enforce")).applied, { result: "hold", codes: ["G05.b:missing", "P01.c:missing"] });
  assert.equal(withMode(mode("enforce", false), [], () => {}).applied.result, "hold");
  assert.equal(withMode(mode("enfroce"), [], () => {}).applied.result, "hold");
  assert.equal(withMode([], [{ id: "SG02", result: "unclear" }]).applied.result, "hold");
});

test("a missing, truncated or foreign contract is not evaluable", () => {
  const cut = structuredClone(contract); cut.subObligations.pop();
  const remapped = structuredClone(contract); delete remapped.boundaries.blockingMap["P01.c"].B10;
  for (const bad of [undefined, {}, { ...contract, contractId: "other" }, cut, remapped]) {
    const result = run((_t, input) => { input.contract = bad; input.modes = [{ boundary: "B10", mode: "enforce" }]; });
    assert.equal(result.result, "not_evaluable");
    assert.equal(result.applied.result, "hold");
    assert.equal(deriveDuties({ contract: bad }).ok, false);
  }
  assert.equal(run(() => {}, "B99").result, "not_evaluable");
});

test("demand is compared, capacity is ignored and optional work needs a purpose", () => {
  const omitted = run((_t, input) => { input.demand = {}; });
  assert.equal(omitted.result, "allow");
  assert.ok(omitted.demand.undeclared.includes("P01.c"));
  assert.deepEqual(run((_t, input) => { drop(input, "P01.c"); input.selection = { state: "queued", capacity: 0 }; }).reasonCodes, ["G05.b:missing", "P01.c:missing"]);
  assert.ok(run((_t, input) => { drop(input, "P01.c"); input.selection = { state: "conflict" }; }).reasonCodes.includes("G05.b:conflict"));
  const optional = purpose => run((_t, input) => { input.demand.assignments = [{ role: "critic", optional: true, purpose }]; });
  assert.ok(optional().notices.includes("E01.a:missing"));
  assert.equal(optional().result, "allow");
  assert.ok(!optional({ contribution: "risk", consumer: "main", join: "merge" }).notices.includes("E01.a:missing"));
});

test("an unestablished record leaves claims and exceptions unsettled", () => {
  assert.ok(run((_t, input) => { delete input.record; }, "B11").reasonCodes.includes("V01.a:uncertain"));
  assert.equal(run((_t, input) => { input.record = null; }, "B11").reasonCodes.includes("V01.a:uncertain"), false);
  const unkept = run(t => { t.recordSupport = false; });
  assert.ok(unkept.reasonCodes.includes("P01.c:unsupported"));
  assert.equal(unkept.duties.find(duty => duty.dutyId === "P01.c").exceptionAvailable, false);
});

test("malformed facts never throw or release", () => {
  for (const key of Object.keys(release().facts.trusted)) for (const value of [null, 7, "text", [null], [{}], { state: {} }]) {
    const result = run(t => { t[key] = value; }, "B11");
    assert.ok(Object.hasOwn(STRICT, result.result), key);
    if (["authority", "operation", "candidate", "inspection", "custody", "reliance", "roles", "overlays", "assessments"].includes(key)) assert.notEqual(result.result, "allow", key);
  }
});


test("claim compatibility covers stable reads as well as mutations", () => {
  const mine = { resource: "src", holder: "worker", state: "held", mode: "stable_read", generation: 1, currentGeneration: 1 };
  const exclusive = { ...mine, mode: "exclusive_write" };
  const rival = (mode, state = "held") => ({ resource: "src/part", holder: "other", state, ...(mode ? { mode } : {}) });
  const codes = (claims, operation = {}, declared = {}) => evaluateBoundary({ contract, judgment, boundary: "B07", facts: { declared: { operation: declared }, trusted: {
    operation: { id: "read", actor: "worker", role: "code-reviewer", effects: [{ kind: "read", target: "src" }], performs: [], stableRead: true, ...operation },
    custody: { claims, dirty: [] } } } }).evaluations.filter(item => item.subObligation.startsWith("S02") && item.reasonCode).map(item => [item.reasonCode, item.result]);
  const conflict = [["S02.a:conflict", "hold"]], missing = [["S02.a:missing", "hold"], ["S02.c:missing", "hold"]];
  const write = { effects: [{ kind: "product_write", target: "src" }], stableRead: false };
  for (const [claims, expected, operation, declared] of [
    [[mine], []],
    [[exclusive], []],
    [[mine, rival("ordinary_read")], []],
    [[mine, rival("stable_read")], []],
    [[mine, rival("exclusive_write", "released")], []],
    [[mine, rival("exclusive_write")], conflict],
    [[mine, rival()], conflict],
    [[mine, rival("unlisted")], conflict],
    [[mine, rival("exclusive_write", "uncertain")], [["S02.a:uncertain", "hold"]]],
    [[], missing],
    [[{ ...mine, mode: "ordinary_read" }], missing],
    [[{ ...mine, currentGeneration: 2 }], [["S02.c:stale", "refuse"]]],
    // An unnamed target holds, and a caller cannot supply it. A frozen copy needs no claim.
    [[mine], missing, { effects: [{ kind: "read" }] }],
    [[mine], missing, { effects: [] }, { effects: [{ kind: "read", target: "src" }] }],
    [[], [], { effects: [{ kind: "read", isolated: true }] }],
    // Only a stable read claims anything; a caller may ask for one.
    [[rival("exclusive_write")], [], { stableRead: false }],
    [[], missing, { stableRead: false }, { stableRead: true }],
    [[exclusive, rival("ordinary_read")], [], write],
    [[exclusive, rival("stable_read")], conflict, write],
    [[mine], missing, write],
  ]) assert.deepEqual(codes(claims, operation, declared), expected);
});

test("a missing qualification never softens a refusal", () => {
  const applied = (mode, qualified) => run((t, input) => {
    t.authority.state = "revoked";
    input.modes = [{ rule: "G01", subObligation: "G01.b", boundary: "B10", mode, qualified }];
  }).applied;
  for (const [mode, qualified] of [["enforce", true], ["enforce", false], ["enfroce", true]])
    assert.deepEqual(applied(mode, qualified), { result: "refuse", codes: ["G01.b:stale"] });
  for (const mode of ["off", "observe"]) assert.equal(applied(mode, true).result, "allow");
  for (const qualified of [true, false]) assert.equal(run((t, input) => {
    t.overlays = { state: "accepted", version: "1", rules: [{ id: "unknown-rule", recognized: false, mandatory: true }] };
    input.modes = [{ rule: "P06", subObligation: "P06.a", boundary: "B10", mode: "enforce", qualified }];
  }).applied.result, "hold");
});

test("a dismissal does not silence a different caller match", () => {
  const status = (declared, matchIds = ["m"]) => {
    const input = release(), { trusted } = input.facts;
    Object.assign(trusted.operation, { performs: [], effects: [{ kind: "read" }] });
    trusted.inspection.matches = [{ id: "m", rule: "P01", evidence: "mechanical" }];
    trusted.dismissals = [{ rule: "P01", candidate: "cand", matchIds, evidence: "comment only", by: { kind: "owner" } }];
    input.facts.declared = declared;
    return deriveDuties(input).triggers.P01.status;
  };
  const match = id => ({ matches: [{ rule: "P01", id }] });
  for (const declared of [{}, match("m"), { matches: [{ rule: "P02", id: "new" }] }]) assert.equal(status(declared), "dismissed");
  for (const declared of [match("new"), match(undefined), { operation: { performs: ["P01"] } }]) assert.equal(status(declared), "possible");
  assert.equal(status(match("new"), ["m", "new"]), "dismissed");
  assert.equal(status({ operation: { performs: ["P01"] } }, ["m", "operation:P01"]), "dismissed");
});
