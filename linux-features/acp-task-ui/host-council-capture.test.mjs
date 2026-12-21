import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditProtocolFreeze, blindView } from "../../scripts/council-qualification/audit-protocol-freeze.mjs";
import { CAPTURE_DIR, CAPTURE_EXCLUDED_DIR, createProductionCapture, readCaptureRuntime } from "./host-council-capture.mjs";
import { createCaptureFixture, FIXTURE_BINDING, FIXTURE_STRATUM, fixtureAnswer, fixtureRequest, storedCaptures,
  writeAuditBundle } from "./host-council-capture.fixture.mjs";
import { assertNoBlindLeak, createGapCounter, PRODUCTION_CONSUMER_FILES } from "./host-council-observation.mjs";
import { PRODUCTION_CONFIG_FILE } from "./host-council-policy.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
// Areas of the audit that the capture and the owner inputs decide. The rest belongs to the assembler.
const CAPTURE_AREAS = /^(?:protocol|candidate|capture|runtime|authority|manifest|shard|io|privacy):/u;

function fixture(t, options) {
  const made = createCaptureFixture(options);
  t.after(made.cleanup);
  return made;
}

const excludedOf = made => storedCaptures(join(made.captureRoot, CAPTURE_EXCLUDED_DIR));
async function gapsOf(made) {
  const read = await createGapCounter({ root: made.captureRoot }).read();
  assert.equal(read.ok, true);
  return read.gaps;
}
const reasonsOf = record => record?.eligibilityAndSelectionLimits?.exclusionReasons ?? [];
const areaCodes = audit => [...new Set(audit.findings.map(finding => finding.code).filter(code => CAPTURE_AREAS.test(code)))].sort();

function decide(capture, request, { answer = fixtureAnswer(), route = "EP01", stage = "admission",
  binding = FIXTURE_BINDING, facts = { boundary: "B03" } } = {}) {
  capture.decided({ request, facts, answer, route, stage, binding });
}
const settle = (capture, request, outcome = "returned", { route = "EP01", stage = "prompt" } = {}) =>
  capture.settled(request, { route, stage, outcome });

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

test("capture is off unless the owner pins every input", t => {
  const warned = [];
  t.mock.method(console, "warn", message => warned.push(message));
  const off = fixture(t, { editConfig: config => { config.version = 1; delete config.protocolDigest; } });
  assert.equal(off.open(), null);
  assert.equal(createProductionCapture({ rootDir: join(off.home, "absent") }), null);
  assert.equal(fixture(t, { editConfig: config => { config.mode = "off"; delete config.protocolDigest; } }).open(), null);
  assert.equal(warned.length, 0);

  const stratum = declared => declared.strata[0];
  const refusals = [
    ["protocol:digest_mismatch", { editConfig: config => { config.protocolDigest = "f".repeat(64); } }],
    ["protocol:runtime_transitions_missing", { editProtocol: declared => { delete declared.permittedRuntimeTransitions; } }],
    ["protocol:classification_missing", { editProtocol: declared => { delete stratum(declared).entryPoints; } }],
    ["protocol:classification_invalid", { editProtocol: declared => { stratum(declared).taskClasses.push("direct_review"); } }],
    ["protocol:classification_ambiguous",
      { editProtocol: declared => { declared.strata.push({ ...stratum(declared), stratumId: "shadow-other" }); } }],
    ["protocol:retrospective_window",
      { editProtocol: declared => { declared.samplingWindow.startAt = "2025-01-01T00:00:00.000Z"; } }],
    ["protocol:client_version_not_supported", { editProtocol: declared => { declared.supportedClientVersions = ["9.9.9"]; } }],
    ["provenance:reference_mismatch", { editProtocol: declared => { declared.candidateProvenanceRef = "a".repeat(64); } }],
    ["provenance:executing_mismatch", { editIdentity: identity => { identity.executingDigests.policy = "b".repeat(64); } }],
    ["provenance:executing_incomplete", { editIdentity: identity => { delete identity.executingDigests["consumer:C-5"]; } }],
    ["provenance:instructions_missing", { editIdentity: identity => { identity.instructions = []; } }],
  ];
  for (const [code, options] of refusals) {
    warned.length = 0;
    assert.equal(fixture(t, options).open(), null, code);
    assert.ok(warned.length === 1 && warned[0].includes(code), code);
  }
});

test("a real send reaches the Phase 6 store as a capture the frozen audit accepts", async t => {
  const made = fixture(t);
  const capture = made.open();
  assert.ok(capture);
  const request = fixtureRequest("accepted");
  decide(capture, request);
  // The reservation that found nothing new confirms the admission. It is not an unknown decision.
  decide(capture, request, { answer: { mode: "observe", result: "allow", status: "reserved", proceed: true, reasons: [] },
    stage: "contact" });
  settle(capture, request);
  await capture.flush();

  const records = await storedCaptures(made.captureRoot);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.eligibility, "formal_eligible");
  assert.equal(record.provenanceRef, made.candidate.digest);
  assert.equal(record.stratum, FIXTURE_STRATUM);
  assert.equal(record.objectiveClass, "routine_change");
  assert.equal(record.units.assertions.length, 1);
  assert.equal(record.units.assertions[0].passedDutyBoundary, true);
  assert.equal(record.units.logicalTasks.length, 1);
  assert.equal((await excludedOf(made)).length, 0);
  assert.equal((await gapsOf(made)).length, 0);
  assert.equal((await readCaptureRuntime(made.captureRoot)).length, 1);

  const audit = auditProtocolFreeze(await writeAuditBundle(made));
  assert.deepEqual(areaCodes(audit), []);
  // Positive control: the audit does reach the last check made on this capture.
  const tampered = { ...record, versions: { ...record.versions, instructionVersion: "instructions-other" } };
  const refused = areaCodes(auditProtocolFreeze(await writeAuditBundle(made, { captures: [tampered] })));
  assert.equal(refused.includes("runtime:capture_version_mismatch"), true);

  // Adjudicators see nothing the evaluator proposed.
  const view = blindView(record);
  const keys = [];
  JSON.stringify(view, (key, value) => { keys.push(key); return value; });
  assert.equal(keys.filter(key => /^(?:proposed|would|shadow|evaluator|hostFindings)/iu.test(key)).length, 0);
  assert.equal(assertNoBlindLeak(view).ok, true);

  // Nothing the request carried is kept.
  const held = filesUnder(join(made.productionDir, CAPTURE_DIR)).map(path => readFileSync(path, "utf8")).join("\n");
  for (const secret of ["parent-fixture", "intent-accepted", "synthetic message"]) assert.equal(held.includes(secret), false);
});

test("an unknown is not eligible: it is kept apart and counted as a gap", async t => {
  const clean = { mode: "observe", result: "allow", proceed: true, reasons: [] };
  const cases = [
    ["instruction_binding_unmeasured", { binding: undefined }],
    ["instruction_binding_unmeasured", { binding: { ...FIXTURE_BINDING, instructionVersion: "not-pinned" } }],
    ["host_facts_missing", { answer: fixtureAnswer("allow", { reasons: ["route_unknown"] }) }],
    ["proposed_decision_unavailable", { answer: clean }],
    ["proposed_decision_unavailable", { answer: fixtureAnswer("hold", { failed: true }) }],
    ["proposed_decision_unavailable", { facts: null, answer: { mode: "observe", result: "allow", proceed: true,
      would: null, failed: true, primaryCode: null, reasons: [] } }],
    ["decision_incomplete", { facts: {}, answer: fixtureAnswer("allow", { boundary: undefined }) }],
    ["outcome_unknown", {}, "failed", "contact"],
    ["entry_point_not_in_protocol", { route: "EP09" }],
  ];
  for (const [index, [reason, decision, outcome = "returned", stage = "prompt"]] of cases.entries()) {
    const made = fixture(t);
    const capture = made.open();
    const request = fixtureRequest(`unknown-${index}`);
    // `binding: undefined` must reach the capture, so the default is not applied here.
    capture.decided({ request, facts: { boundary: "B03" }, answer: fixtureAnswer(), route: "EP01", stage: "admission",
      binding: FIXTURE_BINDING, ...decision });
    settle(capture, request, outcome, { route: decision.route ?? "EP01", stage });
    await capture.flush();

    assert.equal((await storedCaptures(made.captureRoot)).length, 0, reason);
    const excluded = await excludedOf(made);
    assert.equal(excluded.length, 1, reason);
    assert.equal(excluded[0].eligibility, "exploratory", reason);
    assert.equal(reasonsOf(excluded[0]).includes(reason), true, reason);
    const gaps = await gapsOf(made);
    // A send outside the pinned population is not a missing observation of it.
    assert.equal(gaps.length, reason === "entry_point_not_in_protocol" ? 0 : 1, reason);
    if (gaps.length) assert.equal(gaps[0].stratum, FIXTURE_STRATUM, reason);
    if (index === 0) {
      const audit = auditProtocolFreeze(await writeAuditBundle(made, { captures: excluded }));
      assert.equal(areaCodes(audit).includes("capture:exploratory_record"), true);
    }
  }
});

test("each boundary and stage keeps its decision, and a later hold is not dropped", async t => {
  const made = fixture(t);
  const capture = made.open();
  const request = fixtureRequest("boundaries");
  decide(capture, request);
  decide(capture, request, { answer: fixtureAnswer("hold", { boundary: "B05" }), facts: { boundary: "B05" }, stage: "contact" });
  settle(capture, request);
  await capture.flush();

  const [record] = await storedCaptures(made.captureRoot);
  assert.equal(record.units.assertions.length, 2);
  assert.equal(record.units.logicalTasks[0].wouldBlockByNewRule, true);
  assert.equal(record.currentDecision.boundary, "B05");
});

test("a queued send is recorded once, at its drain, also after a restart", async t => {
  for (const restart of [false, true]) {
    const made = fixture(t);
    let capture = made.open();
    const request = fixtureRequest("queued");
    decide(capture, request, { route: "EP06" });
    // The host ends the queueing phase on the same request object before it claims the message.
    settle(capture, request, "queued", { route: "EP06", stage: "queue" });
    if (restart) {
      await capture.flush();
      assert.equal((await storedCaptures(made.captureRoot)).length, 0);
      capture = made.open();
    }
    const drained = fixtureRequest("queued");
    const claim = restart ? drained : request;
    decide(capture, claim, { route: "EP07", stage: "queue_claim" });
    settle(capture, claim, "returned", { route: "EP07" });
    await capture.flush();

    const records = await storedCaptures(made.captureRoot);
    assert.equal(records.length, 1, `restart ${restart}`);
    assert.equal(records[0].entryPoint, "EP07", `restart ${restart}`);
    // The unfinished send was counted once when the first process stopped.
    assert.equal((await gapsOf(made)).length, restart ? 1 : 0, `restart ${restart}`);
  }
});

test("a send that outlived its process without a new decision is not eligible", async t => {
  const made = fixture(t);
  const first = made.open();
  decide(first, fixtureRequest("lost"));
  await first.flush();
  const second = made.open();
  settle(second, fixtureRequest("lost"));
  await second.flush();

  assert.equal((await storedCaptures(made.captureRoot)).length, 0);
  const excluded = await excludedOf(made);
  assert.equal(excluded.some(record => reasonsOf(record).includes("recovered_after_restart")), true);
  assert.equal((await gapsOf(made)).length, 1);
});

test("a delivered steer advanced, and a clean recheck adds no decision", async t => {
  const made = fixture(t);
  const capture = made.open();
  const request = fixtureRequest("steer");
  decide(capture, request);
  decide(capture, request, { answer: { mode: "observe", result: "allow", status: "current", reasons: [] }, stage: "prompt" });
  settle(capture, request, "confirmed", { stage: "steer" });
  await capture.flush();

  const [record] = await storedCaptures(made.captureRoot);
  assert.equal(record.units.assertions.length, 1);
  assert.equal(record.units.assertions[0].passedDutyBoundary, true);
  assert.equal(record.units.assertions[0].actualConsumerTransition.passedDutyBoundary, true);
});

test("a retry after a send that never left meets it, and repeats do not grow the queue", async t => {
  const made = fixture(t);
  const capture = made.open();
  const request = fixtureRequest("retried");
  decide(capture, request);
  for (let count = 0; count < 50; count += 1) settle(capture, request, "not_dispatched", { stage: "admission" });
  assert.equal(capture.queued() <= 2, true);
  const retry = fixtureRequest("retried");
  decide(capture, retry);
  settle(capture, retry);
  await capture.flush();

  const records = await storedCaptures(made.captureRoot);
  assert.equal(records.length, 1);
  assert.equal(records[0].units.assertions[0].passedDutyBoundary, true);
  assert.equal((await gapsOf(made)).length, 0);
});

test("a transfer check is kept apart and is not a missing send", async t => {
  const made = fixture(t);
  const capture = made.open();
  const request = fixtureRequest("check", { originTurnId: "turn-fixture" });
  decide(capture, request, { stage: "transfer_check" });
  decide(capture, request, { stage: "transfer_check" });
  await capture.flush();

  assert.equal((await storedCaptures(made.captureRoot)).length, 0);
  assert.equal((await excludedOf(made)).length, 1);
  assert.equal((await gapsOf(made)).length, 0);
});

test("a consumer file that changed after start excludes the send", async t => {
  const made = fixture(t);
  const capture = made.open();
  const request = fixtureRequest("drift");
  decide(capture, request);
  appendFileSync(join(made.runtimeDir, "council-adapters.mjs"), "\n// changed\n");
  settle(capture, request);
  await capture.flush();

  assert.equal((await storedCaptures(made.captureRoot)).length, 0);
  assert.equal(reasonsOf((await excludedOf(made))[0]).includes("runtime_drifted"), true);
});

test("a withdrawn config drops the send, and a bad call never throws", async t => {
  const made = fixture(t);
  const capture = made.open();
  const request = fixtureRequest("withdrawn");
  decide(capture, request);
  unlinkSync(join(made.productionDir, PRODUCTION_CONFIG_FILE));
  settle(capture, request);
  assert.doesNotThrow(() => { capture.decided(); capture.decided({ request: 4 }); capture.settled(); capture.settled(null); });
  await capture.flush();

  assert.equal((await storedCaptures(made.captureRoot)).length, 0);
  assert.equal((await excludedOf(made)).length, 0);
});

test("the shipped files and the wall clock accept the same enrollment", async t => {
  const made = fixture(t);
  // As the production factory creates it: the running files and no injected clock.
  const capture = createProductionCapture({ rootDir: made.rootDir });
  assert.ok(capture);
  // The host sends no binding yet.
  const unbound = fixtureRequest("shipped-unbound");
  capture.decided({ request: unbound, view: { route: "EP01" }, facts: { boundary: "B03" }, answer: fixtureAnswer(),
    route: "EP01", stage: "admission", site: "admission" });
  capture.settled(unbound, { route: "EP01", stage: "prompt", outcome: "returned", reason: null, child: null });
  const bound = fixtureRequest("shipped-bound");
  decide(capture, bound);
  settle(capture, bound);
  await capture.flush();

  assert.equal((await storedCaptures(made.captureRoot)).length, 1);
  const excluded = await excludedOf(made);
  assert.equal(excluded.length, 1);
  assert.equal(reasonsOf(excluded[0]).includes("instruction_binding_unmeasured"), true);
  assert.equal((await gapsOf(made)).length, 1);
  assert.deepEqual(areaCodes(auditProtocolFreeze(await writeAuditBundle(made))), []);
});

test("the pinned files include everything the Council decision modules import", () => {
  const listed = new Set(PRODUCTION_CONSUMER_FILES);
  const roots = ["admission", "policy", "attempts", "integration", "routes", "observation", "capture", "production",
    "production-routes"].map(name => `host-council-${name}.mjs`).concat("council-judgment.mjs");
  const seen = new Set(), queue = [...roots];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(join(HERE, file), "utf8");
    const imported = /(?:^(?:import|export)[^;]*?from\s+|import\()\s*["']\.\/([\w.-]+\.mjs)["']/gmu;
    for (const match of source.matchAll(imported)) queue.push(match[1]);
  }
  assert.deepEqual([...seen].filter(file => !listed.has(file)), []);
});
