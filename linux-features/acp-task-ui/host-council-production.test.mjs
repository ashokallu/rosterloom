import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { captureFacts, createHostAdmission } from "./host-council-admission.mjs";
import { OBSERVATION_SCHEMA } from "./host-council-observation.mjs";
import { createPolicySnapshot, mergePolicySnapshotIntoBase } from "./host-council-policy.mjs";
import { createProductionCouncil, createProtectedActEvidenceProducer, PRODUCTION_EVIDENCE_SCHEMA, readProductionEvidence } from "./host-council-production.mjs";
import { createCouncilRoutes } from "./host-council-routes.mjs";

const OBSERVE = '{"version":1,"mode":"observe"}';

async function rootWith(t, config = OBSERVE) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "council-production-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  if (config !== null) {
    await mkdir(path.join(rootDir, "council-production"), { mode: 0o700 });
    await writeFile(path.join(rootDir, "council-production", "config.json"), config, { mode: 0o600 });
  }
  return rootDir;
}
const evidence = rootDir => path.join(rootDir, "council-production", "evidence");
const segments = async rootDir => (await readdir(evidence(rootDir))).filter(name => name.endsWith(".jsonl")).sort();
const contents = async rootDir => (await Promise.all((await readdir(evidence(rootDir)))
  .map(name => readFile(path.join(evidence(rootDir), name), "utf8")))).join("");
const records = async rootDir => (await Promise.all((await segments(rootDir))
  .map(name => readFile(path.join(evidence(rootDir), name), "utf8")))).join("").split("\n").filter(Boolean).map(line => JSON.parse(line));
const event = (extra = {}) => ({ route: "EP02", stage: "prompt", outcome: "allow", ...extra });
const quiet = t => t.mock.method(console, "warn", () => {});

test("Council stays off without an exact owner-private request, and writes nothing", async t => {
  quiet(t);
  for (const config of [null, '{"version":1,"mode":"off"}', '{"version":2,"mode":"observe"}',
    '{"version":1,"mode":"observe","extra":true}', '{"version":1,"mode":"off","mode":"observe"}', "not json"]) {
    const rootDir = await rootWith(t, config);
    const council = createProductionCouncil({ rootDir });
    // The host stays wired, so a first enablement needs no restart, but the mode is off.
    assert.equal(council.mode(), "off", `config ${config}`);
    assert.equal(createPolicySnapshot({ activation: council.activation }).mode, "off");
    await assert.rejects(stat(evidence(rootDir)), { code: "ENOENT" });
  }
  const shared = await rootWith(t);
  await chmod(path.join(shared, "council-production", "config.json"), 0o640);
  assert.equal(createProductionCouncil({ rootDir: shared }).mode(), "off");
  assert.equal(createProductionCouncil(), null);
  assert.equal(createProductionCouncil({ rootDir: "relative" }), null);
  // An enforcing owner request is a Council of its own.
  const enforced = await rootWith(t, '{"version":1,"mode":"enforce"}');
  const council = createProductionCouncil({ rootDir: enforced });
  assert.equal(council.mode(), "enforce");
  assert.equal(council.activation.mode, "enforce");
});

test("an observing host satisfies the route options and changes no result", async t => {
  const rootDir = await rootWith(t), council = createProductionCouncil({ rootDir });
  assert.deepEqual(Object.keys(council).sort(), ["activation", "flush", "lookup", "mode", "onObservation", "policyProvider", "recordEvent"]);
  const { activation, lookup, policyProvider, onObservation } = council;
  assert.equal(createCouncilRoutes({ activation, lookup, policyProvider, onObservation }).controls.status().mode, "observe");

  const request = { projectRoot: "/synthetic/project" };
  const policy = mergePolicySnapshotIntoBase(createPolicySnapshot({ activation, lookup: lookup(request) }), policyProvider(request));
  const answer = createHostAdmission({ onObservation })
    .preview({ facts: captureFacts({ route: "EP02", request: {}, host: {}, policy, now: Date.now() }) });
  assert.deepEqual([answer.mode, answer.result, answer.proceed], ["observe", "allow", true]);

  await council.flush();
  const observed = (await records(rootDir)).filter(record => record.kind === "observation");
  assert.equal(observed.length, 1);
  assert.deepEqual([observed[0].route, observed[0].boundary, observed[0].would], ["EP02", "B02", answer.would]);
});

test("records keep code tokens and drop content, paths and identifiers", async t => {
  const rootDir = await rootWith(t), council = createProductionCouncil({ rootDir });
  const marker = "zzsecret", request = { projectRoot: `/home/${marker}/project`, message: `${marker} prompt`, parentTaskId: `${marker}-1234` };
  const child = `ct_${marker}_6a48c74b9d971456`;
  council.recordEvent(event({ request, child, reason: "G04.a:uncertain" }));
  council.recordEvent(event({ request, child, reason: `failed at /home/${marker}`, stage: "6a48c74b-9d97-1456-b33d-f5de21a287c1" }));
  council.recordEvent(event({ route: marker, request: { projectRoot: null } }));
  council.onObservation({ boundary: marker, route: JSON.stringify([marker]), would: marker, codes: [`${marker} text`], failed: false });

  assert.equal((await contents(rootDir)).includes(marker), false);
  const [, first, second, third, observed] = await records(rootDir);
  assert.deepEqual([first.reason, first.scope, second.reason, second.stage], ["G04.a:uncertain", "project", "unrecognized", "unrecognized"]);
  assert.deepEqual([second.requestRef, second.childRef], [first.requestRef, first.childRef]);
  assert.notEqual(third.requestRef, first.requestRef);
  assert.deepEqual([third.scope, third.route, third.childRef], ["projectless", "unknown", null]);
  assert.deepEqual([observed.boundary, observed.route, observed.would, observed.codes], ["unknown", "unknown", "unknown", ["unrecognized"]]);
});

test("a protected decision keeps its route and every reason code through the journal and drops content", async t => {
  const rootDir = await rootWith(t), council = createProductionCouncil({ rootDir });
  const marker = "zzsecret";
  // The shape the production routes send for a held protected act: both field names, one route.
  const reasons = ["P03.b:uncertain", "V01.a:missing", "S02.b:conflict"];
  council.onObservation({ route: "protected", boundary: "B10", stage: "mediated_check", mode: "enforce", result: "hold",
    would: "would_hold", primaryCode: reasons[0], reasonCodes: reasons, codes: reasons });
  council.onObservation({ route: "protected", boundary: "B10", would: "would_hold",
    codes: [...reasons, `${marker} text at /home/${marker}`, ...Array.from({ length: 20 }, (_, i) => `X${String(i).padStart(2, "0")}.a:held`)] });
  assert.equal((await contents(rootDir)).includes(marker), false);
  const all = await records(rootDir);
  const [multi, bounded] = all.filter(item => item.kind === "observation" && item.route === "protected");
  assert.deepEqual([multi.route, multi.boundary, multi.would, multi.codes, multi.codesOmitted],
    ["protected", "B10", "would_hold", reasons, 0]);
  assert.equal(bounded.codes.length, 16);
  assert.equal(bounded.codes[reasons.length], "unrecognized");
  assert.equal(bounded.codesOmitted, reasons.length + 1 + 20 - 16);
  // Another route name is still not an allowlisted route.
  council.onObservation({ route: `protected-${marker}`, boundary: "B10", codes: reasons });
  assert.equal((await contents(rootDir)).includes(marker), false);
  const unknownRoute = (await records(rootDir)).filter(item => item.kind === "observation").at(-1);
  assert.equal(unknownRoute.route, "unknown");
});

test("host and branch routes survive, and one child object keeps one number", async t => {
  const rootDir = await rootWith(t), council = createProductionCouncil({ rootDir }), child = Object.freeze({});
  council.recordEvent(event({ route: "host", stage: "gap", outcome: "unavailable", reason: "unmediated:agent_shell_and_network_effects" }));
  council.recordEvent(event({ route: "branch", request: Object.freeze({ projectRoot: null }), child }));
  council.recordEvent(event({ route: "STEER", request: Object.freeze({ projectRoot: null }), child }));
  const [, host, branch, steer] = await records(rootDir);
  assert.deepEqual([host.route, host.reason, branch.route, steer.route],
    ["host", "unmediated:agent_shell_and_network_effects", "branch", "STEER"]);
  assert.equal(steer.childRef, branch.childRef);
  assert.notEqual(steer.requestRef, branch.requestRef);
});

test("evidence is marked unqualified and never complete", async t => {
  const rootDir = await rootWith(t), council = createProductionCouncil({ rootDir });
  council.recordEvent(event());
  assert.notEqual(PRODUCTION_EVIDENCE_SCHEMA, OBSERVATION_SCHEMA);
  for (const record of await records(rootDir))
    assert.deepEqual([record.schema, record.qualification, record.d10Eligible, record.promotionEligible],
      [PRODUCTION_EVIDENCE_SCHEMA, "unqualified_diagnostic", false, false]);
  const summary = readProductionEvidence({ rootDir });
  assert.deepEqual([summary.integrity, summary.completeness, summary.d10Eligible, summary.promotionEligible], ["intact", "indeterminate", false, false]);
});

test("a restart continues the evidence in a new linked segment", async t => {
  const rootDir = await rootWith(t);
  createProductionCouncil({ rootDir }).recordEvent(event());
  const [first] = await segments(rootDir), before = await readFile(path.join(evidence(rootDir), first), "utf8");
  createProductionCouncil({ rootDir }).recordEvent(event());
  assert.equal(await readFile(path.join(evidence(rootDir), first), "utf8"), before);
  assert.deepEqual([(await segments(rootDir)).length, readProductionEvidence({ rootDir }).integrity, readProductionEvidence({ rootDir }).records], [2, "intact", 4]);

  await unlink(path.join(evidence(rootDir), first));
  assert.equal(readProductionEvidence({ rootDir }).integrity, "corrupt");
});

test("a torn or edited segment is reported, stays reported and is never appended to", async t => {
  quiet(t);
  for (const [integrity, damage] of [
    ["torn", file => appendFile(file, '{"schema":')],
    ["corrupt", async file => writeFile(file, (await readFile(file, "utf8")).replace('"stage":"prompt"', '"stage":"edited"'))],
  ]) {
    const rootDir = await rootWith(t);
    createProductionCouncil({ rootDir }).recordEvent(event());
    const file = path.join(evidence(rootDir), (await segments(rootDir))[0]);
    await damage(file);
    const damaged = await readFile(file, "utf8");
    assert.equal(readProductionEvidence({ rootDir }).integrity, integrity);
    createProductionCouncil({ rootDir }).recordEvent(event());
    assert.equal(await readFile(file, "utf8"), damaged);
    assert.equal(readProductionEvidence({ rootDir }).integrity, integrity);
  }
});

test("events past a limit are counted across restarts", async t => {
  const rootDir = await rootWith(t), limits = { records: 3, bytes: 65_536, files: 16 };
  const first = createProductionCouncil({ rootDir, limits });
  for (let index = 0; index < 4; index += 1) first.recordEvent(event());
  createProductionCouncil({ rootDir, limits }).recordEvent(event());
  const summary = readProductionEvidence({ rootDir });
  assert.deepEqual([summary.records, summary.gaps.capacity_reached, summary.integrity], [3, 3, "intact"]);
});

test("lost events stay counted when no segment may be added", async t => {
  const rootDir = await rootWith(t), limits = { records: 100, bytes: 65_536, files: 1 };
  createProductionCouncil({ rootDir, limits }).recordEvent(event());
  createProductionCouncil({ rootDir, limits }).recordEvent(event());
  createProductionCouncil({ rootDir, limits }).recordEvent(event());
  const summary = readProductionEvidence({ rootDir });
  assert.deepEqual([summary.segments, summary.gaps.capacity_reached, summary.integrity], [1, 2, "intact"]);
});

test("a second host records nothing until the writer is gone", async t => {
  quiet(t);
  const rootDir = await rootWith(t);
  const script = `import { createProductionCouncil } from ${JSON.stringify(new URL("./host-council-production.mjs", import.meta.url).href)};
    createProductionCouncil({ rootDir: process.argv[1] }).recordEvent({ route: "EP02", stage: "prompt" });
    process.stdout.write("ready");
    setInterval(() => {}, 1000);`;
  const other = spawn(process.execPath, ["--input-type=module", "--eval", script, rootDir], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => other.kill("SIGKILL"));
  await Promise.race([once(other.stdout, "data"), once(other, "exit").then(() => { throw new Error("the writer exited early"); })]);

  const council = createProductionCouncil({ rootDir });
  council.recordEvent(event());
  council.recordEvent(event());
  const during = readProductionEvidence({ rootDir });
  assert.deepEqual([during.records, during.segments, during.gaps.concurrent_host], [2, 1, 1]);

  const gone = once(other, "exit");
  other.kill("SIGKILL");
  await gone;
  council.recordEvent(event());
  const after = readProductionEvidence({ rootDir });
  assert.deepEqual([after.integrity, after.records, after.segments, after.gaps.concurrent_host], ["intact", 4, 2, 2]);
});

test("an interrupted or edited gap count stays visible", async t => {
  quiet(t);
  for (const [integrity, reason, file] of [["torn", "interrupted_gap_write", "gaps.json.tmp"], ["corrupt", "corrupt_gap_file", "gaps.json"]]) {
    const rootDir = await rootWith(t);
    createProductionCouncil({ rootDir }).recordEvent(event());
    await writeFile(path.join(evidence(rootDir), file), "{", { mode: 0o600 });
    createProductionCouncil({ rootDir }).recordEvent(event());
    const summary = readProductionEvidence({ rootDir });
    assert.deepEqual([summary.integrity, summary.gaps[reason]], [integrity, 1]);
  }
});

test("a reader without a usable or private root claims nothing", async t => {
  for (const rootDir of [undefined, "relative", 7]) assert.equal(readProductionEvidence({ rootDir }).integrity, "absent");
  const rootDir = await rootWith(t);
  createProductionCouncil({ rootDir }).recordEvent(event());
  await chmod(path.join(rootDir, "council-production"), 0o750);
  assert.equal(readProductionEvidence({ rootDir }).integrity, "unsafe");
});

test("a storage failure never throws and is counted once storage returns", { skip: process.getuid?.() === 0 }, async t => {
  const rootDir = await rootWith(t);
  createProductionCouncil({ rootDir }).recordEvent(event());
  const council = createProductionCouncil({ rootDir });
  await chmod(evidence(rootDir), 0o500);
  try {
    assert.doesNotThrow(() => council.recordEvent(event()));
    await council.flush();
  } finally { await chmod(evidence(rootDir), 0o700); }
  council.recordEvent(event());
  await council.flush();
  assert.equal(readProductionEvidence({ rootDir }).gaps.write_failed, 1);
});

test("malformed input is counted as a gap", async t => {
  const rootDir = await rootWith(t), council = createProductionCouncil({ rootDir });
  council.recordEvent(event());
  const hostile = { get route() { throw new Error("synthetic"); } };
  for (const input of [undefined, null, "text", hostile]) assert.doesNotThrow(() => council.recordEvent(input));
  assert.doesNotThrow(() => council.onObservation(null));
  assert.equal(readProductionEvidence({ rootDir }).gaps.invalid_input, 5);
});

test("unsafe evidence leaves the diagnostics off and the mode alone", async t => {
  quiet(t);
  const rootDir = await rootWith(t);
  createProductionCouncil({ rootDir }).recordEvent(event());
  await chmod(path.join(evidence(rootDir), (await segments(rootDir))[0]), 0o644);
  assert.equal(readProductionEvidence({ rootDir }).integrity, "unsafe");
  // The evidence is a diagnostic, never a prerequisite: the mode still works, and
  // nothing more is written there.
  const council = createProductionCouncil({ rootDir });
  assert.equal(council.mode(), "observe");
  const segment = path.join(evidence(rootDir), (await segments(rootDir))[0]);
  const before = await readFile(segment, "utf8");
  council.recordEvent(event());
  assert.equal(await readFile(segment, "utf8"), before);
  assert.equal((await segments(rootDir)).length, 1);
});

test("createProtectedActEvidenceProducer enforces mediated bindings, required parts, freshness, and checkout recovery", () => {
  const producer = createProtectedActEvidenceProducer();

  // Rejects missing required parts, non-adequate assessments, and automatic/unstructured decisions.
  assert.equal(producer.recordAssessment({ taskId: "t1", subObligation: "P01.a", candidate: "c1", policyVersion: "v1", adequate: true, parts: ["allow"] }).ok, false);
  assert.equal(producer.recordAssessment({ taskId: "t1", subObligation: "P01.a", candidate: "c1", policyVersion: "v1", adequate: false, parts: ["allow", "deny"] }).ok, false);
  assert.equal(producer.recordOwnerDecision({ taskId: "t1", kind: "acceptance", subject: "c1", version: "1", structured: true, automatic: true }).ok, false);
  assert.equal(producer.recordOwnerDecision({ taskId: "t1", kind: "acceptance", subject: "c1", version: "1", structured: false }).ok, false);

  // Accepts complete mediated assessment and structured explicit owner decision.
  assert.equal(producer.recordAssessment({
    taskId: "t1", subObligation: "P01.a", candidate: "c1", policyVersion: "v1", adequate: true, parts: ["allow", "deny"],
  }).ok, true);
  assert.equal(producer.recordOwnerDecision({
    taskId: "t1", kind: "acceptance", subject: "c1", version: "1", structured: true,
  }).ok, true);

  // Unmediated queries stay blocked (`commitmentCheck: false`, empty facts).
  const unmediated = producer.readFacts({ taskId: "t1", candidate: "c1", policyVersion: "v1", mediated: false });
  assert.equal(unmediated.mediated, false);
  assert.equal(unmediated.commitmentCheck, false);
  assert.deepEqual(unmediated.assessments, []);
  assert.deepEqual(unmediated.ownerDecisions, []);

  // Mediated queries match exact candidate and policyVersion only (stale candidate/policy excluded).
  const matched = producer.readFacts({ taskId: "t1", candidate: "c1", policyVersion: "v1", mediated: true });
  assert.equal(matched.mediated, true);
  assert.equal(matched.commitmentCheck, true);
  assert.equal(matched.assessments.length, 1);
  assert.equal(matched.ownerDecisions.length, 1);

  const staleCandidate = producer.readFacts({ taskId: "t1", candidate: "c2", policyVersion: "v1", mediated: true });
  assert.deepEqual(staleCandidate.assessments, []);
  const stalePolicy = producer.readFacts({ taskId: "t1", candidate: "c1", policyVersion: "v2", mediated: true });
  assert.deepEqual(stalePolicy.assessments, []);

  // Live-checkout recovery requires confined + ok + non-stale + zero rivals + reversible + scopeIsolated.
  assert.equal(producer.classifyCheckoutRecovery({
    confined: true,
    custody: { ok: true, stale: false, rivalCount: 0, recovery: { reversible: true, scopeIsolated: true, headCommit: "a".repeat(40) } },
  }).reversible, true);
  assert.equal(producer.classifyCheckoutRecovery({
    confined: false,
    custody: { ok: true, stale: false, rivalCount: 0, recovery: { reversible: true, scopeIsolated: true } },
  }).reversible, false);
  assert.equal(producer.classifyCheckoutRecovery({
    confined: true,
    custody: { ok: true, stale: false, rivalCount: 1, recovery: { reversible: true, scopeIsolated: true } },
  }).reversible, false);
  assert.equal(producer.classifyCheckoutRecovery({
    confined: true,
    custody: { ok: true, stale: false, rivalCount: 0, recovery: { reversible: false, scopeIsolated: false } },
  }).reversible, false);
});
