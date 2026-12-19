// Focused checks for the Phase 6 compatibility consumer wiring: the real C5.3
// capability declaration, the admission consumer, the durable migration
// journal and the EP16 isolated exposure path. These are the consumer
// boundaries `M02`, `M03` and `C8.3` depend on; the classifiers themselves are
// covered by `host-council-compat.test.mjs`.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createRecord } from "./council-judgment.mjs";
import { createAttemptStore } from "./host-council-attempts.mjs";
import { evaluateCompatibility } from "./host-council-compat.mjs";
import { createCouncilIntegration } from "./host-council-integration.mjs";
import {
  OBSERVATION_SCHEMA,
  createCouncilObservation,
  createGapCounter,
  createObservationSnapshot,
  createObservationStore,
  freezeObservationProtocol,
} from "./host-council-observation.mjs";
import { COUNCIL_HOST_CAPABILITY, isolatedActivation } from "./host-council-policy.mjs";
import { routeOf } from "./host-council-routes.mjs";

const run = promisify(execFile);
const LOOKUP = () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false } });
const WINDOW = { startAt: "2026-02-01T00:00:00.000Z", endAt: "2026-03-01T00:00:00.000Z" };
const INSIDE = "2026-02-15T00:00:00.000Z";
const CLIENT = "council-client-v4";

function protocolInput(overrides = {}) {
  return {
    protocolVersion: "observation-protocol-1",
    state: "owner_accepted",
    frozenAt: "2026-01-01T00:00:00.000Z",
    ownerDecisionId: "OD-4",
    ownerDecisionIds: { od1: "OD-1" },
    protectedCategories: ["credential_write", "dependency_change", "self_policy_edit"],
    candidateProvenanceRef: "provenance-ref-1",
    supportedClientVersions: [CLIENT],
    predeterminedFixtureExpectationsRef: "fixture-expectations-1",
    adjudicationAndDisputeProcedureRef: "adjudication-procedure-1",
    eligiblePopulation: ["deterministic_fixture", "shadow_observation"],
    samplingWindow: { ...WINDOW },
    prospectiveSelectionMethod: "deterministic_strata",
    requiredEntryPoints: ["EP01", "EP02", "EP06"],
    strata: [{ id: "stratum-a", taskClass: "review" }],
    minSamplesPerStratum: { "stratum-a": 5 },
    independentExpectedOutcomeSpec: "blind-mask",
    decisionTimeAdjudicationRubric: "dispatch-time",
    deduplicationRules: "C12.2",
    exclusionRules: "none",
    missingObservationAccounting: "gap-counter",
    uncertaintyTreatment: "hold",
    subgroupFailureRules: "per-stratum",
    ...overrides,
  };
}

function snapshotInput(overrides = {}) {
  return {
    recordId: "integrated-1",
    route: "EP01",
    boundary: "B08",
    population: "shadow_observation",
    scoringMode: "observation",
    objectiveClass: "review",
    stratum: "stratum-a",
    entryPoint: "EP01",
    clientVersion: CLIENT,
    provenanceRef: "provenance-ref-1",
    capturedAt: INSIDE,
    versions: {
      ruleCatalogVersion: "catalog-1",
      activationVersion: "activation-1",
      instructionVersion: "instruction-1",
      boundBriefDigest: "brief-digest-1",
      briefAttributionMatch: true,
    },
    decision: { decision: "refuse", boundary: "B08", code: "G01.a:missing" },
    consumerTransition: "refused",
    effect: { kind: "external" },
    units: {},
    ...overrides,
  };
}

async function workspace(t) {
  const base = await mkdtemp(path.join(tmpdir(), "council-compat-consumer-"));
  const stateRoot = path.join(base, "state"), codexHome = path.join(base, "codex-home");
  await mkdir(stateRoot, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));
  return { stateRoot, codexHome };
}

test("EP16 is selected only by an explicitly isolated qualification request", () => {
  assert.equal(routeOf({ isolatedQualification: true, isolatedConsumer: "EP16" }), "EP16");
  assert.equal(routeOf({ actor: "codex", isolatedConsumer: "EP16" }), "EP02", "a consumer name alone is not enough");
  assert.equal(routeOf({ actor: "codex", isolatedQualification: true }), "EP02", "a qualification flag alone is not enough");
  assert.equal(routeOf({ actor: "codex" }), "EP02");
  assert.notEqual(routeOf({ actor: "codex", councilAssignment: { role: "planner" } }), "EP16");
});

test("the off path reports an inactive C5.3 declaration and keeps EP16 unsupported", async t => {
  const { stateRoot, codexHome } = await workspace(t);
  const council = createCouncilIntegration({ activation: null, store: undefined, stateRoot, codexHome, lookup: LOOKUP });
  const capability = council.capabilities();
  assert.equal(capability.version, COUNCIL_HOST_CAPABILITY);
  assert.equal(capability.active, false);
  assert.equal(capability.mode, "off");
  assert.deepEqual(capability.boundaries, {});
  assert.equal(council.admission.evaluate("B10", {}).result, "not_evaluable");
  assert.equal((await council.exposeIsolated({ taskId: "any" })).code, "council_boundary_unsupported");
  assert.equal(typeof council.migration.begin, "function", "durable migration is available even when the council is off");
});

test("the enforce path declares real C5.3 capability and reaches the admission consumer", async t => {
  const { stateRoot, codexHome } = await workspace(t);
  const council = createCouncilIntegration({
    activation: isolatedActivation({ mode: "enforce" }), store: undefined,
    stateRoot: path.join(stateRoot, "enforce"), codexHome, lookup: LOOKUP,
  });
  const capability = council.capabilities();
  assert.equal(capability.version, COUNCIL_HOST_CAPABILITY);
  assert.equal(capability.active, true);
  assert.equal(capability.isolated, true);
  assert.equal(capability.mode, "enforce");
  assert.ok(Object.keys(capability.boundaries).length > 0, "the declaration names the enforced boundaries");
  assert.equal(typeof capability.digest, "string");
  const decision = council.admission.evaluate("B10", { trusted: {}, declared: {}, record: null, subjects: [], safeguards: [], modes: [] });
  assert.equal(typeof decision.result, "string");
  assert.equal(typeof decision.applied?.result, "string");
});

test("EP16 isolated exposure refuses without the marker, an open task or enforcement", async t => {
  const { stateRoot, codexHome } = await workspace(t);
  const council = createCouncilIntegration({
    activation: isolatedActivation({ mode: "enforce" }), store: undefined,
    stateRoot: path.join(stateRoot, "ep16"), codexHome, lookup: LOOKUP,
  });
  assert.equal((await council.exposeIsolated({ taskId: "missing" })).code, "council_ep16_not_isolated");
  assert.equal((await council.exposeIsolated({ taskId: "missing", isolated: { qualification: true, consumer: "EP16" } })).code, "council_task_not_open");
  assert.equal((await council.exposeIsolated({ taskId: "missing", isolated: { qualification: true, consumer: "EP15" } })).code, "council_ep16_not_isolated");
});

test("the migration journal is bound to the integration state root and survives a restart", async t => {
  const { stateRoot, codexHome } = await workspace(t);
  const build = () => createCouncilIntegration({
    activation: isolatedActivation({ mode: "enforce" }), store: undefined,
    stateRoot: path.join(stateRoot, "migration"), codexHome, lookup: LOOKUP,
  });
  const plan = { planId: "plan-1", fromVersion: 1, toVersion: 2, stepIds: ["s1"], evaluatorVersion: 3, minSafeEvaluatorVersion: 2 };
  assert.equal((await build().migration.begin(plan)).ok, true);
  const recovered = await build().migration.recover();
  assert.equal(recovered.interrupted, 1);
  assert.equal(recovered.plans[0].action, "rollback", "an unfenced migration is rolled back, never resumed blindly");
});

// The real integrated observation proof: the accepted observer, its real store
// and gap counter, and the real integration wiring. The event below is the
// exact shape `createHostAdmission` emits in observe mode.
test("the integration exposes the observer it is given and drains it on flush", async t => {
  const { stateRoot, codexHome } = await workspace(t);
  const root = path.join(stateRoot, "observation");
  const frozen = freezeObservationProtocol(protocolInput());
  assert.equal(frozen.ok, true, `the protocol should freeze: ${frozen.code ?? ""}`);
  const store = createObservationStore({ root });
  const gaps = createGapCounter({ root });
  const observer = createCouncilObservation({
    protocol: frozen.protocol, store, gaps,
    snapshots: () => createObservationSnapshot(snapshotInput()),
  });
  const council = createCouncilIntegration({
    activation: isolatedActivation({ mode: "observe" }), store: undefined,
    stateRoot: path.join(stateRoot, "integrated"), codexHome, lookup: LOOKUP, observation: observer,
  });
  assert.equal(council.observation, observer, "the integration exposes the observer it was given");

  observer.onObservation({ boundary: "B08", route: "EP01", would: "allow", codes: [] });
  await council.flush();

  const listed = await observer.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1);
  const record = listed.records[0];
  assert.equal(record.schema, OBSERVATION_SCHEMA);
  assert.equal(record.population, "shadow_observation");
  assert.equal(record.scoringMode, "observation");
  assert.equal(record.currentDecision.decision, "refuse", "the live decision is recorded unchanged");
  assert.equal(record.proposedDecision.decision, "allow", "the shadow decision is recorded separately");
  assert.equal((await gaps.read()).gaps.length, 0, "a clean run records no capture gap");
});

test("the off path exposes the observer and its flush still drains it", async t => {
  const { stateRoot, codexHome } = await workspace(t);
  const root = path.join(stateRoot, "observation-off");
  const frozen = freezeObservationProtocol(protocolInput());
  const store = createObservationStore({ root });
  const gaps = createGapCounter({ root });
  const observer = createCouncilObservation({
    protocol: frozen.protocol, store, gaps,
    snapshots: () => createObservationSnapshot(snapshotInput({ recordId: "integrated-off" })),
  });
  const council = createCouncilIntegration({ activation: null, store: undefined, stateRoot, codexHome, lookup: LOOKUP, observation: observer });
  assert.equal(council.observation, observer);
  observer.onObservation({ boundary: "B08", route: "EP01", would: "allow", codes: [] });
  await council.flush();
  const listed = await observer.list();
  assert.equal(listed.ok, true);
  assert.equal(listed.records.length, 1, "the off path still drains the observer it was handed");
});

// A real checkout, because the host opens a task only on a captured baseline.
async function repository(base) {
  const repo = path.join(base, "repo");
  await mkdir(path.join(repo, "src"), { recursive: true });
  await writeFile(path.join(repo, "src", "main.txt"), "one\n");
  const git = (...args) => run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("commit", "-q", "-m", "base");
  return repo;
}

const TASK = "m02-task";
const openRequest = repo => ({ taskId: TASK, subject: "M02", checkout: { root: repo, resource: "resource-m02", kind: "isolated", scope: ["src"] } });
const m02 = declaration => {
  const { result, code, qualified } = evaluateCompatibility("M02", declaration);
  return [result, code, qualified];
};
const ABSENT = ["not_evaluable", "C5.3:absent", false];
const UNQUALIFIED = ["hold", "C5.3:unqualified", false];
const QUALIFIED = ["compatible", "C5.3:qualified", true];

async function hostFor(t, { mode, policyProvider }) {
  const { stateRoot, codexHome } = await workspace(t);
  const host = { lookup: LOOKUP, repo: await repository(stateRoot) };
  host.council = createCouncilIntegration({
    activation: mode === null ? null : isolatedActivation({ mode }), policyProvider,
    store: createAttemptStore({ records: [createRecord({ id: TASK, newDecision: true }).record], ledgers: [] }),
    stateRoot, codexHome, lookup: query => host.lookup(query),
  });
  return host;
}

function assertNoClaim(capability, mode) {
  assert.equal(capability.qualified, false);
  assert.ok(Object.keys(capability.boundaries).length > 0);
  for (const entry of Object.values(capability.boundaries)) assert.deepEqual(entry, { mode, qualified: false });
  assert.deepEqual(m02(capability), UNQUALIFIED);
}

test("M02 reports absent support while the council is off", async t => {
  const { council } = await hostFor(t, { mode: null });
  for (const capability of [council.capabilities(), council.capabilities(TASK)]) {
    assert.deepEqual(capability.boundaries, {});
    assert.equal(capability.qualified, false);
    assert.deepEqual(m02(capability), ABSENT);
  }
});

test("M02 claims qualification only for an open task with enforced boundaries", async t => {
  for (const mode of ["observe", "enforce"]) {
    const { council, repo } = await hostFor(t, { mode });
    assertNoClaim(council.capabilities(), mode);
    assertNoClaim(council.capabilities(TASK), mode);
    assert.equal((await council.controls.openTask(openRequest(repo))).ok, true, mode);

    for (const claim of [undefined, "other-task", { taskId: TASK, qualified: true }]) assertNoClaim(council.capabilities(claim), mode);
    const bound = council.capabilities(TASK);
    if (mode === "observe") assertNoClaim(bound, mode);
    else {
      assert.equal(bound.qualified, true);
      assert.deepEqual(m02(bound), QUALIFIED);
      for (const entry of Object.values(bound.boundaries)) assert.deepEqual(entry, { mode, qualified: true });
    }
  }
});

test("M02 follows the host's current policy lookup for the task", async t => {
  const host = await hostFor(t, { mode: "enforce" });
  assert.equal((await host.council.controls.openTask(openRequest(host.repo))).ok, true);
  const trusted = fields => () => ({ ok: true, trusted: true, overlay: null, acceptance: { known: true, accepted: false }, ...fields });
  const unestablished = {
    "failed lookup": () => ({ ok: false }),
    "throwing lookup": () => { throw new Error("lookup failed"); },
    "no answer": () => undefined,
    "overlay not read": trusted({ overlay: undefined }),
    "unsupported overlay": trusted({ overlay: {} }),
    "unknown acceptance": trusted({ acceptance: { known: false, accepted: false } }),
    "accepted overlay missing": trusted({ acceptance: { known: true, accepted: true } }),
  };
  for (const [name, lookup] of Object.entries(unestablished)) {
    host.lookup = lookup;
    assert.deepEqual(m02(host.council.capabilities(TASK)), UNQUALIFIED, name);
  }
  for (const lookup of [LOOKUP, trusted({ trusted: false })]) {
    host.lookup = lookup;
    assert.deepEqual(m02(host.council.capabilities(TASK)), QUALIFIED);
  }
});

test("M02 follows the host's effective policy for the task", async t => {
  let effective;
  const host = await hostFor(t, { mode: "enforce", policyProvider: query => effective(query) });
  assert.equal((await host.council.controls.openTask(openRequest(host.repo))).ok, true);
  for (const status of ["unavailable", "unsupported", "held_incompatible", "unrecognised"]) {
    effective = () => ({ status, projectPolicies: [] });
    assert.deepEqual(m02(host.council.capabilities(TASK)), UNQUALIFIED, status);
  }
  effective = () => null;
  assert.deepEqual(m02(host.council.capabilities(TASK)), UNQUALIFIED, "no effective policy");
  effective = () => { throw new Error("provider failed"); };
  assert.deepEqual(m02(host.council.capabilities(TASK)), UNQUALIFIED, "throwing provider");
  for (const status of ["baseline_only", "not_applicable"]) {
    effective = ({ parentTaskId }) => (parentTaskId === TASK ? { status, projectPolicies: [] } : null);
    assert.deepEqual(m02(host.council.capabilities(TASK)), QUALIFIED, status);
    assert.deepEqual(m02(host.council.capabilities()), UNQUALIFIED, "unbound");
  }
});
