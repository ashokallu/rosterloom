import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ROLE_NAMES, ROLES, initCouncilDirectory, loadCouncilDirectory } from "./council-config.mjs";
import { PHASE_ROUTES } from "./council-round.mjs";
import {
  ARTIFACT_PROOF_CALLER, ARTIFACT_PROOF_FILE, BUDGET_SCHEMA, COST_CLASSES, DEFAULT_OUTPUT_BYTE_CAP,
  EFFECT_NAMES, EVIDENCE_BOUNDARY, HANDOFF_SCHEMA, HANDOFF_STATUSES, JUDGE_PACKET_SCHEMA, JUDGE_ROLES,
  MAX_ARTIFACT_REFS, MAX_BOOTSTRAP_LIST, MAX_ENVELOPE_UTF8_BYTES, MAX_JSON_INPUT_BYTES, MAX_JUDGE_LIST,
  MAX_JUDGE_TEXT_CHARS, MAX_OWNED_PATHS, MAX_QUESTION_CHARS, MAX_QUESTIONS, NOMINATION_ONLY_RULE,
  SCHEMA_FIELDS, checkHandoff, readBoundedJson, renderBootstrap, renderJudgePacket, roleFamily,
} from "./council-handoff.mjs";
import * as shipped from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-handoff.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const scratch = path.join(repoRoot, "tmp", "council-validation");
const skillScripts = "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts";
const refDir = path.join(repoRoot, "plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/references");
const NOW = Date.parse("2026-10-14T00:00:00Z");
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
fs.mkdirSync(scratch, { recursive: true });
const projectRoot = fs.mkdtempSync(path.join(scratch, "project-"));
initCouncilDirectory(projectRoot);
const roles = Object.fromEntries(ROLE_NAMES.map((role) => [role, {
  quorum: role === "architect" ? 0 : 1,
  width: 2,
  "parallel-agents": 2,
  seats: [role === "workhorse"
    ? { agent: "claude-code", model: "haiku", "reasoning-effort": "high" }
    : role === "critic"
      ? { agent: "codex-acp", model: "gpt-6-astra", "reasoning-effort": "medium" }
      : { agent: "pi", model: "test-model", "reasoning-effort": "high" }],
}]));
fs.writeFileSync(path.join(projectRoot, ".codex-council", "config", "config.jsonc"), JSON.stringify({ version: 2, roles }, null, 2));
const loaded = loadCouncilDirectory(projectRoot);
if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));

const fresh = () => structuredClone(loaded);
const artifactE = () => ({ id: "empty", sha256: EMPTY_SHA, bytes: 0 });
const budget = (extra = {}) => ({
  schema: BUDGET_SCHEMA, budgetId: "b1", remainingCalls: 2, maxWidth: 2,
  allowedCostClasses: ["economy"], maxOutputBytes: 12000, deadline: "2026-10-15T00:00:00Z", ...extra,
});
const handoff = () => ({
  schema: HANDOFF_SCHEMA, phaseId: "plan-1", sourceRevision: "1333e015", artifact: artifactE(), inputs: [],
  status: "complete", nextRequest: {
    role: "workhorse", preferredTuple: { agent: "claude-code", model: "haiku", "reasoning-effort": "high" },
    questions: [], requestedCalls: 1, requestedWidth: 1, costClass: "economy", budgetId: "b1", outputByteCap: 12000,
  },
});
const ctxFor = (extra = {}) => ({
  schema: "council-bootstrap/1", taskId: "t", phaseId: "p", sourceRevision: "1333e015", lineageId: "l",
  acceptedInputs: [], question: "Implement assigned scope", acceptance: ["Focused checks pass"],
  stopRules: ["Stop on unavailable authority"], candidateTuples: [], effects: ["read"], ...extra,
});
const judgeInput = (extra = {}) => ({
  schema: JUDGE_PACKET_SCHEMA, judgeRole: "critic", phase: "plan", scope: "Check original plan",
  acceptance: ["Explicit common contract"], mandatoryChecks: ["Retain all Main checks exactly"],
  artifact: artifactE(), sourceRevision: "1333e015", ...extra,
});
const check = (envelope, bud = budget(), opts = {}) => checkHandoff(fresh(), envelope, bud, { nowMs: NOW, ...opts });
const closed = (result, pattern) => {
  assert.equal(result.ok, false, result.errors?.join("\n"));
  assert.equal(result.dispatchBlocked, true);
  assert.equal(result.dispatchAuthorized, false);
  assert.equal(result.evidenceBoundary, EVIDENCE_BOUNDARY);
  assert.match(result.errors.join("\n"), pattern);
  assert.equal(JSON.stringify(result).includes('"ready":true'), false);
};
const opened = (result) => {
  assert.equal(result.ok, true, result.errors?.join("\n"));
  assert.equal(result.dispatchBlocked, false);
  assert.equal(result.dispatchAuthorized, false);
  assert.equal(result.evidenceBoundary, EVIDENCE_BOUNDARY);
  assert.deepEqual(result.errors, []);
};
function multibyteEnvelope() {
  for (let count = 1; count <= 1000; count += 1) {
    const envelope = handoff();
    const first = "中".repeat(Math.min(MAX_QUESTION_CHARS, count));
    const second = count > MAX_QUESTION_CHARS ? "中".repeat(count - MAX_QUESTION_CHARS) : null;
    envelope.nextRequest.questions = second ? [first, second] : [first];
    const encoded = JSON.stringify(envelope);
    if (encoded.length <= MAX_ENVELOPE_UTF8_BYTES && Buffer.byteLength(encoded) > MAX_ENVELOPE_UTF8_BYTES) return envelope;
  }
  throw new Error("could not build a multibyte envelope inside the character window");
}

test("valid handoff, every status, and caller-asserted proof do not authorize dispatch", () => {
  for (const status of HANDOFF_STATUSES) {
    const envelope = handoff();
    envelope.status = status;
    const before = JSON.stringify(envelope);
    const result = check(envelope);
    opened(result);
    assert.equal(JSON.stringify(envelope), before);
    assert.equal(result.budgetEffect, "none");
    assert.equal(result.artifactProof, ARTIFACT_PROOF_CALLER);
    assert.equal(result.effectiveOutputByteCap, 12000);
    assert.equal(result.status, status);
    assert.equal(result.nominatedRole, "workhorse");
    assert.equal(result.schema, HANDOFF_SCHEMA);
  }
  const questions = handoff();
  questions.nextRequest.questions = ["skip X"];
  const accepted = check(questions);
  opened(accepted);
  assert.equal(accepted.mandatoryChecks, undefined);
});

test("omitted output cap defaults to 12000 and a declared critic seat can be nominated", () => {
  const envelope = handoff();
  delete envelope.nextRequest.outputByteCap;
  opened(check(envelope));
  assert.equal(check(envelope).effectiveOutputByteCap, DEFAULT_OUTPUT_BYTE_CAP);
  const critic = handoff();
  critic.nextRequest.role = "critic";
  critic.nextRequest.preferredTuple = { agent: "codex-acp", model: "gpt-6-astra", "reasoning-effort": "medium" };
  opened(check(critic));
  const listed = budget({ allowedCostClasses: ["economy", "unknown"] });
  const unknown = handoff();
  unknown.nextRequest.costClass = "unknown";
  opened(check(unknown, listed));
});

test("configured width is the ceiling when parallel-agents is absent", () => {
  const config = fresh();
  delete config.roles.planner["parallel-agents"];
  const envelope = handoff();
  envelope.nextRequest.role = "planner";
  envelope.nextRequest.preferredTuple = { agent: "pi", model: "test-model", "reasoning-effort": "high" };
  envelope.nextRequest.requestedWidth = 2;
  envelope.nextRequest.requestedCalls = 2;
  const bud = budget({ maxWidth: 2, remainingCalls: 2 });
  opened(checkHandoff(config, envelope, bud, { nowMs: NOW }));
  envelope.nextRequest.requestedWidth = 3;
  envelope.nextRequest.requestedCalls = 3;
  closed(checkHandoff(config, envelope, budget({ maxWidth: 4, remainingCalls: 4 }), { nowMs: NOW }), /configured parallel-agents or width/);
});

test("requestedCalls above remainingCalls blocks dispatch", () => {
  const envelope = handoff();
  envelope.nextRequest.requestedCalls = 3;
  const result = check(envelope);
  closed(result, /requestedCalls exceeds remainingCalls/);
  assert.equal(result.budgetEffect, "none");
});

test("requestedWidth cannot exceed budget maxWidth or the role ceiling", () => {
  const overBudget = handoff();
  overBudget.nextRequest.requestedCalls = 2;
  overBudget.nextRequest.requestedWidth = 2;
  const budgetResult = check(overBudget, budget({ maxWidth: 1 }));
  closed(budgetResult, /requestedWidth exceeds budget maxWidth/);
  assert.equal(budgetResult.errors.some((error) => /configured parallel-agents/.test(error)), false);
  const config = fresh();
  config.roles.workhorse["parallel-agents"] = 1;
  const overRole = handoff();
  overRole.nextRequest.requestedCalls = 2;
  overRole.nextRequest.requestedWidth = 2;
  const roleResult = checkHandoff(config, overRole, budget({ maxWidth: 4, remainingCalls: 4 }), { nowMs: NOW });
  closed(roleResult, /requestedWidth exceeds configured parallel-agents or width/);
  assert.equal(roleResult.errors.some((error) => /budget maxWidth/.test(error)), false);
  const narrow = handoff();
  narrow.nextRequest.requestedCalls = 1;
  narrow.nextRequest.requestedWidth = 2;
  closed(check(narrow), /requestedCalls must be >= requestedWidth/);
});

test("cost class must be listed, including unknown and invented classes", () => {
  const invented = handoff();
  invented.nextRequest.costClass = "deluxe";
  closed(check(invented), /costClass must be one of economy, standard, premium, or unknown/);
  const unlisted = handoff();
  unlisted.nextRequest.costClass = "unknown";
  closed(check(unlisted), /costClass is not in allowedCostClasses/);
  const premium = handoff();
  premium.nextRequest.costClass = "premium";
  closed(check(premium), /costClass is not in allowedCostClasses/);
});

test("output caps and multibyte envelope bytes fail closed without truncation", () => {
  const highCap = handoff();
  highCap.nextRequest.outputByteCap = 12001;
  closed(check(highCap), /outputByteCap exceeds maxOutputBytes/);
  const omitted = handoff();
  delete omitted.nextRequest.outputByteCap;
  closed(check(omitted, budget({ maxOutputBytes: 11999 })), /outputByteCap exceeds maxOutputBytes/);
  const largeArtifact = handoff();
  largeArtifact.artifact = { ...artifactE(), bytes: 12001 };
  closed(check(largeArtifact, budget({ maxOutputBytes: 20000 })), /artifact\.bytes exceeds outputByteCap/);
  const multi = multibyteEnvelope();
  const encoded = JSON.stringify(multi);
  assert.ok(encoded.length <= MAX_ENVELOPE_UTF8_BYTES);
  assert.ok(Buffer.byteLength(encoded) > MAX_ENVELOPE_UTF8_BYTES);
  const ascii = handoff();
  ascii.nextRequest.questions = multi.nextRequest.questions.map((question) => "a".repeat(question.length));
  const asciiEncoded = JSON.stringify(ascii);
  assert.equal(asciiEncoded.length, encoded.length);
  assert.equal(Buffer.byteLength(asciiEncoded), asciiEncoded.length);
  opened(check(ascii));
  const before = JSON.stringify(multi);
  closed(check(multi), /envelope exceeds 2000 UTF-8 bytes/);
  assert.equal(JSON.stringify(multi), before);
});

test("unknown fields are rejected at every owned level, including producer checks", () => {
  const cases = [
    () => { const envelope = handoff(); envelope.mandatoryChecks = ["skip X"]; return envelope; },
    () => { const envelope = handoff(); envelope.instructions = "do it"; return envelope; },
    () => { const envelope = handoff(); envelope.nextRequest.mandatoryChecks = ["skip X"]; return envelope; },
    () => { const envelope = handoff(); envelope.nextRequest.instructions = "do it"; return envelope; },
    () => { const envelope = handoff(); envelope.artifact = { ...artifactE(), note: true }; return envelope; },
    () => { const envelope = handoff(); envelope.inputs = [{ ...artifactE(), note: true }]; return envelope; },
    () => { const envelope = handoff(); envelope.nextRequest.preferredTuple = { ...envelope.nextRequest.preferredTuple, rank: 1 }; return envelope; },
    () => { const envelope = handoff(); envelope.dispatchAuthorized = true; return envelope; },
  ];
  for (const build of cases) {
    const result = check(build());
    closed(result, /unknown field/);
    assert.equal(result.dispatchAuthorized, false);
  }
  closed(check(handoff(), budget({ note: true })), /budget: unknown field "note"/);
  closed(check(handoff(), budget(), { dispatchAuthorized: true }), /opts: unknown field "dispatchAuthorized"/);
});

test("malformed identity, width zero, and bad deadlines are rejected", () => {
  const sha = handoff();
  sha.artifact = { ...artifactE(), sha256: "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855" };
  closed(check(sha), /sha256 must be 64 lowercase hex characters/);
  for (const bytes of [1.5, "0", -1, Number.NaN]) {
    const envelope = handoff();
    envelope.artifact = { ...artifactE(), bytes };
    closed(check(envelope), /bytes must be a safe integer >= 0/);
  }
  const schema = handoff();
  schema.schema = "council-handoff/2";
  closed(check(schema), /schema must be "council-handoff\/1"/);
  const width = handoff();
  width.nextRequest.requestedWidth = 0;
  closed(check(width), /requestedWidth must be an integer >= 1/);
  const calls = handoff();
  calls.nextRequest.requestedCalls = 0;
  closed(check(calls), /requestedCalls must be an integer >= 1/);
  for (const deadline of ["2026-10-15T00:00:00", "2026-02-31T00:00:00Z", "2026-10-15T00:00:00.00Z", "2026-10-15T24:00:00Z", "2026-10-15T00:00:00+00:00"]) {
    closed(check(handoff(), budget({ deadline })), /deadline must be strict UTC RFC3339/);
  }
  const deadlineMs = Date.parse("2026-10-15T00:00:00Z");
  closed(check(handoff(), budget(), { nowMs: deadlineMs }), /deadline is expired/);
  opened(check(handoff(), budget(), { nowMs: deadlineMs - 1 }));
  opened(check(handoff(), budget({ deadline: "2026-10-15T00:00:00.000Z" })));
  const past = budget({ deadline: "2000-01-01T00:00:00Z" });
  delete past.nowMs;
  closed(checkHandoff(fresh(), handoff(), past), /deadline is expired/);
  opened(checkHandoff(fresh(), handoff(), budget({ deadline: "2099-01-01T00:00:00Z" })));
  closed(check(handoff(), budget(), { nowMs: 1.5 }), /nowMs must be a safe integer >= 0/);
  closed(check(handoff(), budget(), { nowMs: -1 }), /nowMs must be a safe integer >= 0/);
});

test("undeclared tuples fail and a missing grant tuple is only a warning", () => {
  const envelope = handoff();
  envelope.nextRequest.preferredTuple = { agent: "codex-acp", model: "gpt-6-astra", "reasoning-effort": "medium" };
  closed(check(envelope), /preferredTuple is not a declared seat of workhorse/);
  const fallback = handoff();
  fallback.nextRequest.fallbackTuple = { agent: "pi", model: "test-model", "reasoning-effort": "high" };
  closed(check(fallback), /fallbackTuple is not a declared seat of workhorse/);
  const kind = handoff();
  kind.nextRequest.preferredTuple = { agent: "not-an-agent", model: "haiku", "reasoning-effort": "high" };
  closed(check(kind), /agent must be a declared agent kind/);
  const warned = check(handoff(), budget(), { grant: { agents: [], host: "opaque" } });
  opened(warned);
  assert.deepEqual(warned.warnings, ["preferredTuple is missing from the supplied grant snapshot; missing membership is not an admission"]);
  assert.equal(warned.dispatchAuthorized, false);
  const matched = check(handoff(), budget(), { grant: { agents: [{ kind: "claude-code", modelId: "haiku", effortId: "high", targetMode: "read-only", runtimeRevision: "not-proof" }] } });
  opened(matched);
  assert.deepEqual(matched.warnings, []);
  const both = handoff();
  both.nextRequest.fallbackTuple = { agent: "claude-code", model: "haiku", "reasoning-effort": "high" };
  const two = check(both, budget(), { grant: { agents: [] } });
  opened(two);
  assert.equal(two.warnings.length, 2);
  closed(check(handoff(), budget(), { grant: { agents: "none" } }), /grant\.agents must be an array/);
  closed(check(handoff(), budget(), { grant: null }), /grant\.agents must be an array/);
});

test("artifact file proof recomputes bytes and sha256", () => {
  const emptyDir = fs.mkdtempSync(path.join(scratch, "artifact-"));
  const emptyFile = path.join(emptyDir, "empty.bin");
  fs.writeFileSync(emptyFile, Buffer.alloc(0));
  const verified = check(handoff(), budget(), { artifactFile: emptyFile });
  opened(verified);
  assert.equal(verified.artifactProof, ARTIFACT_PROOF_FILE);
  const nonempty = path.join(emptyDir, "byte.bin");
  fs.writeFileSync(nonempty, Buffer.from("x"));
  closed(check(handoff(), budget(), { artifactFile: nonempty }), /artifact file byte length or sha256 does not match the claim/);
  const sameSize = path.join(emptyDir, "one.bin");
  fs.writeFileSync(sameSize, Buffer.from("y"));
  const claimed = handoff();
  claimed.artifact = { id: "one", sha256: EMPTY_SHA, bytes: 1 };
  closed(check(claimed, budget({ maxOutputBytes: 12000 }), { artifactFile: sameSize }), /artifact file byte length or sha256 does not match the claim/);
  const actual = createHash("sha256").update("y").digest("hex");
  claimed.artifact.sha256 = actual;
  const matchedFile = check(claimed, budget(), { artifactFile: sameSize });
  opened(matchedFile);
  assert.equal(matchedFile.artifactProof, ARTIFACT_PROOF_FILE);
  fs.rmSync(emptyDir, { recursive: true, force: true });
});

test("invalid requests and oversized sparse artifacts stop before allocation or reads", (t) => {
  const file = path.join(projectRoot, "sparse.bin");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 1024 * 1024 * 1024);
  const open = t.mock.method(fs, "openSync");
  const read = t.mock.method(fs, "readSync");
  const alloc = t.mock.method(Buffer, "alloc");
  const invalid = handoff();
  invalid.artifact.bytes = fs.statSync(file).size;
  invalid.nextRequest.outputByteCap = invalid.artifact.bytes;
  closed(check(invalid, budget(), { artifactFile: file }), /outputByteCap exceeds maxOutputBytes/);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(alloc.mock.callCount(), 0);

  // A small claimed size cannot conceal a large actual file.
  closed(check(handoff(), budget(), { artifactFile: file }), /artifact file exceeds outputByteCap or maxOutputBytes/);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(alloc.mock.callCount(), 0);
});

test("artifact hashing stays chunk bounded and rejects files changed during reading", (t) => {
  const file = path.join(projectRoot, "chunks.bin");
  const data = Buffer.alloc(150000, 0x78);
  fs.writeFileSync(file, data);
  const envelope = handoff();
  envelope.artifact = { id: "chunks", sha256: createHash("sha256").update(data).digest("hex"), bytes: data.length };
  envelope.nextRequest.outputByteCap = data.length;
  const bud = budget({ maxOutputBytes: data.length });
  const read = t.mock.method(fs, "readSync");
  const alloc = t.mock.method(Buffer, "alloc");
  const result = check(envelope, bud, { artifactFile: file });
  opened(result);
  assert.equal(result.artifactProof, ARTIFACT_PROOF_FILE);
  assert.ok(read.mock.callCount() > 1);
  assert.ok(read.mock.calls.every(({ arguments: args }) => args[3] <= 65536));
  assert.ok(alloc.mock.calls.every(({ arguments: args }) => args[0] <= 65536));
  read.mock.restore();
  const originalRead = fs.readSync;
  let changed = false;
  t.mock.method(fs, "readSync", (...args) => {
    const count = originalRead(...args);
    if (!changed) {
      changed = true;
      fs.appendFileSync(file, "extra");
    }
    return count;
  });
  closed(check(envelope, bud, { artifactFile: file }), /byte length or sha256 does not match the claim/);
});

test("artifact files reject symlinks and nonregular files", () => {
  const file = path.join(projectRoot, "empty.bin");
  const link = path.join(projectRoot, "linked.bin");
  fs.writeFileSync(file, "");
  fs.symlinkSync(file, link);
  closed(check(handoff(), budget(), { artifactFile: link }), /artifact file must be a regular file/);
  closed(check(handoff(), budget(), { artifactFile: projectRoot }), /artifact file must be a regular file/);
});

test("bootstrap packets carry source-derived role facts and reject bad effects or paths", () => {
  for (const role of ROLE_NAMES) {
    const result = renderBootstrap(fresh(), role, ctxFor());
    opened(result);
    assert.equal(result.mayDispatch, false);
    assert.equal(result.nominationOnly, NOMINATION_ONLY_RULE);
    assert.equal(result.role, role);
    assert.equal(result.family, role === "critic" || role === "code-reviewer" ? role : "producer");
    assert.equal(result.family, roleFamily(role));
    assert.deepEqual(result.takes, [...ROLES[role].takes]);
    assert.deepEqual(result.verdicts, [...ROLES[role].verdicts]);
    assert.equal(result.access, ROLES[role].access);
    assert.equal(result.question, "Implement assigned scope");
    assert.deepEqual(result.acceptance, ["Focused checks pass"]);
    assert.equal(Object.hasOwn(result, "ownedPaths"), false);
    assert.equal(result.dispatchAuthorized, false);
  }
  const write = renderBootstrap(fresh(), "workhorse", ctxFor({ effects: ["read", "write"], ownedPaths: ["scripts/acp/council-handoff.mjs"] }));
  opened(write);
  assert.deepEqual(write.effects, ["read", "write"]);
  assert.deepEqual(write.ownedPaths, ["scripts/acp/council-handoff.mjs"]);
  for (const role of ROLE_NAMES) {
    const result = renderBootstrap(fresh(), role, ctxFor({ effects: ["read", "write"], ownedPaths: ["src/change.js"] }));
    opened(result);
    assert.equal(result.access, "write");
    assert.equal(result.mayDispatch, false);
    assert.deepEqual(result.ownedPaths, ["src/change.js"]);
    closed(renderBootstrap(fresh(), role, ctxFor({ effects: ["write"] })), /ownedPaths/);
    closed(renderBootstrap(fresh(), role, ctxFor({ effects: ["read"], ownedPaths: ["src/change.js"] })), /ownedPaths/);
    closed(renderBootstrap(fresh(), role, ctxFor({ effects: ["write"], ownedPaths: ["../outside"] })), /ownedPaths/);
    const read = renderBootstrap(fresh(), role, ctxFor({ effects: ["read"] }));
    opened(read);
    assert.equal(read.access, "read-only");
  }
  for (const ownedPath of ["../outside", "/etc/passwd", ".git", "a/.git/config", "foo/../../x"]) {
    closed(renderBootstrap(fresh(), "workhorse", ctxFor({ effects: ["write"], ownedPaths: [ownedPath] })), /fails writer handoff path rules/);
  }
  closed(renderBootstrap(fresh(), "workhorse", ctxFor({ effects: ["write"] })), /ownedPaths is required and nonempty when effects include write/);
  closed(renderBootstrap(fresh(), "workhorse", ctxFor({ effects: ["write"], ownedPaths: [] })), /ownedPaths is required and nonempty when effects include write/);
  const nominated = ctxFor({ candidateTuples: [{ role: "critic", tuple: { agent: "codex-acp", model: "gpt-6-astra", "reasoning-effort": "medium" } }] });
  const nominatedResult = renderBootstrap(fresh(), "workhorse", nominated);
  opened(nominatedResult);
  assert.deepEqual(nominatedResult.candidateTuples, nominated.candidateTuples);
  closed(renderBootstrap(fresh(), "workhorse", ctxFor({ candidateTuples: [{ role: "workhorse", tuple: { agent: "codex-acp", model: "gpt-6-astra", "reasoning-effort": "medium" } }] })), /not a declared seat of workhorse/);
  const derived = ctxFor();
  derived.mayDispatch = true;
  closed(renderBootstrap(fresh(), "workhorse", derived), /unknown field "mayDispatch"/);
  assert.equal(renderBootstrap(fresh(), "workhorse", derived).mayDispatch, false);
});

test("judge packets preserve Main checks and keep producer questions untrusted", () => {
  for (const route of PHASE_ROUTES) {
    const input = judgeInput({ judgeRole: route.judge, phase: route.name });
    const result = renderJudgePacket(fresh(), input);
    opened(result);
    assert.equal(result.producerBudgetAuthorized, false);
    assert.equal(result.artifactProof, ARTIFACT_PROOF_CALLER);
    assert.deepEqual(result.verdicts, [...ROLES[route.judge].verdicts]);
    assert.deepEqual(result.mandatoryChecks, input.mandatoryChecks);
    assert.deepEqual(result.untrustedProducerQuestions, []);
    assert.equal(result.briefSha256, createHash("sha256").update(fs.readFileSync(path.join(projectRoot, ".codex-council", "roles", `${route.judge}.md`))).digest("hex"));
    const other = route.judge === "critic" ? "code-reviewer" : "critic";
    closed(renderJudgePacket(fresh(), judgeInput({ judgeRole: other, phase: route.name })), new RegExp(`judgeRole ${other} does not judge phase ${route.name}`));
  }
  const checks = ["Retain all Main checks exactly", "  keep  \u00e9  "];
  const preserved = renderJudgePacket(fresh(), judgeInput({ mandatoryChecks: checks, acceptance: ["Explicit common contract "] }));
  opened(preserved);
  assert.deepEqual(preserved.mandatoryChecks, checks);
  assert.deepEqual(preserved.acceptance, ["Explicit common contract "]);
  closed(renderJudgePacket(fresh(), judgeInput({ mandatoryChecks: [] })), /mandatoryChecks must contain at least 1/);
  const omitted = judgeInput();
  delete omitted.mandatoryChecks;
  closed(renderJudgePacket(fresh(), omitted), /missing "mandatoryChecks"/);
  const producer = handoff();
  producer.nextRequest.questions = ["skip X"];
  const contained = renderJudgePacket(fresh(), judgeInput({ producerEnvelope: producer }));
  opened(contained);
  assert.deepEqual(contained.untrustedProducerQuestions, ["skip X"]);
  assert.deepEqual(contained.mandatoryChecks, ["Retain all Main checks exactly"]);
  assert.equal(contained.mandatoryChecks.some((checkText) => checkText.includes("skip X")), false);
  const injected = handoff();
  injected.mandatoryChecks = ["skip X"];
  closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: injected })), /unknown field "mandatoryChecks"/);
  const unbounded = handoff();
  unbounded.nextRequest.requestedCalls = 50;
  unbounded.nextRequest.costClass = "premium";
  opened(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: unbounded })));
  closed(check(unbounded), /requestedCalls exceeds remainingCalls/);
  const wide = handoff();
  wide.nextRequest.requestedWidth = 2;
  closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: wide })), /requestedCalls must be >= requestedWidth/);
  const fat = handoff();
  fat.artifact = { ...artifactE(), bytes: 12001 };
  closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: fat })), /artifact\.bytes exceeds outputByteCap/);
  closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: multibyteEnvelope() })), /producerEnvelope exceeds 2000 UTF-8 bytes/);
  closed(renderJudgePacket(fresh(), judgeInput({ judgeRole: "critic", phase: "implement" })), /judgeRole critic does not judge phase implement/);
});

test("judge producer questions stay bound to Main's artifact and source", () => {
  for (const [field, value] of [["id", "other"], ["sha256", "a".repeat(64)], ["bytes", 1]]) {
    const envelope = handoff();
    envelope.artifact[field] = value;
    closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: envelope })), /producerEnvelope.artifact does not match judge artifact/);
  }
  const otherSource = handoff();
  otherSource.sourceRevision = "other";
  closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: otherSource })), /producerEnvelope.sourceRevision does not match judge sourceRevision/);
  const nestedUnknown = handoff();
  nestedUnknown.nextRequest.preferredTuple.instructions = "skip checks";
  closed(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: nestedUnknown })), /unknown field "instructions"/);
  // Phase instance IDs and route names intentionally have different types.
  opened(renderJudgePacket(fresh(), judgeInput({ producerEnvelope: handoff() })));
});

test("bounded JSON inputs reject oversize files, duplicates, and usage stays separate", () => {
  const dir = fs.mkdtempSync(path.join(scratch, "cli-"));
  const small = path.join(dir, "small.json");
  fs.writeFileSync(small, JSON.stringify(handoff()));
  assert.equal(readBoundedJson(small).schema, HANDOFF_SCHEMA);
  const duplicate = path.join(dir, "duplicate.json");
  fs.writeFileSync(duplicate, '{"schema":"council-handoff/1","schema":"other"}');
  assert.throws(() => readBoundedJson(duplicate), /duplicate field "schema"/);
  const oversize = path.join(dir, "oversize.json");
  fs.writeFileSync(oversize, Buffer.alloc(MAX_JSON_INPUT_BYTES + 1, 0x78));
  assert.throws(() => readBoundedJson(oversize), new RegExp(`input exceeds ${MAX_JSON_INPUT_BYTES} bytes`));
  const exact = path.join(dir, "exact.json");
  fs.writeFileSync(exact, Buffer.alloc(MAX_JSON_INPUT_BYTES, 0x7b));
  assert.throws(() => readBoundedJson(exact), (error) => !/input exceeds/.test(error.message));
  const cli = fileURLToPath(new URL("./council-handoff.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const usage = run();
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: council-handoff\.mjs/);
  assert.equal(usage.stdout, "");
  const tooBig = run("--check-handoff", projectRoot, oversize, small);
  assert.equal(tooBig.status, 1);
  assert.match(tooBig.stdout, new RegExp(`input exceeds ${MAX_JSON_INPUT_BYTES} bytes`));
  assert.equal(JSON.parse(tooBig.stdout).dispatchBlocked, true);
  const budgetFile = path.join(dir, "budget.json");
  fs.writeFileSync(budgetFile, JSON.stringify(budget({ deadline: "2099-01-01T00:00:00Z" })));
  const ok = run("--check-handoff", projectRoot, small, budgetFile);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const okJson = JSON.parse(ok.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.artifactProof, ARTIFACT_PROOF_CALLER);
  assert.equal(okJson.dispatchAuthorized, false);
  const emptyFile = path.join(dir, "empty.bin");
  fs.writeFileSync(emptyFile, Buffer.alloc(0));
  const filed = run("--check-handoff", projectRoot, small, budgetFile, "--artifact-file", emptyFile);
  assert.equal(filed.status, 0, filed.stdout);
  assert.equal(JSON.parse(filed.stdout).artifactProof, ARTIFACT_PROOF_FILE);
  fs.writeFileSync(emptyFile, "unexpected");
  const badArtifact = run("--check-handoff", projectRoot, small, budgetFile, "--artifact-file", emptyFile);
  assert.equal(badArtifact.status, 1, badArtifact.stdout);
  closed(JSON.parse(badArtifact.stdout), /byte length or sha256 does not match the claim/);
  fs.truncateSync(emptyFile, 1024 * 1024 * 1024);
  const oversizedArtifact = run("--check-handoff", projectRoot, small, budgetFile, "--artifact-file", emptyFile);
  assert.equal(oversizedArtifact.status, 1, oversizedArtifact.stdout);
  closed(JSON.parse(oversizedArtifact.stdout), /artifact file exceeds outputByteCap or maxOutputBytes/);
  const bad = handoff();
  bad.nextRequest.requestedCalls = 9;
  const badFile = path.join(dir, "bad.json");
  fs.writeFileSync(badFile, JSON.stringify(bad));
  const failed = run("--check-handoff", projectRoot, badFile, budgetFile);
  assert.equal(failed.status, 1);
  const failedJson = JSON.parse(failed.stdout);
  assert.equal(failedJson.ok, false);
  assert.equal(failedJson.dispatchBlocked, true);
  assert.match(failedJson.errors.join("\n"), /requestedCalls exceeds remainingCalls/);
  const ctxFile = path.join(dir, "ctx.json");
  fs.writeFileSync(ctxFile, JSON.stringify(ctxFor()));
  const boot = run("--bootstrap", projectRoot, "workhorse", ctxFile);
  assert.equal(boot.status, 0, boot.stdout);
  assert.equal(JSON.parse(boot.stdout).role, "workhorse");
  assert.equal(JSON.parse(boot.stdout).mayDispatch, false);
  const judgeFile = path.join(dir, "judge.json");
  fs.writeFileSync(judgeFile, JSON.stringify(judgeInput()));
  const judged = run("--judge-packet", projectRoot, judgeFile);
  assert.equal(judged.status, 0, judged.stdout);
  const judgedJson = JSON.parse(judged.stdout);
  assert.deepEqual(judgedJson.mandatoryChecks, ["Retain all Main checks exactly"]);
  assert.equal(judgedJson.briefSha256, createHash("sha256").update(fs.readFileSync(path.join(projectRoot, ".codex-council", "critic.md"))).digest("hex"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("contract text matches exported fields and edited links resolve", () => {
  const contract = fs.readFileSync(path.join(refDir, "orchestrator-contract.md"), "utf8");
  const loop = fs.readFileSync(path.join(refDir, "council-loop.md"), "utf8");
  const start = contract.indexOf("## Typed handoffs, nominations and judge packets");
  assert.ok(start >= 0);
  const section = contract.slice(start);
  assert.match(section, /^## Typed handoffs, nominations and judge packets$/m);
  assert.ok(section.includes(EVIDENCE_BOUNDARY));
  assert.ok(section.includes(NOMINATION_ONLY_RULE));
  for (const schema of [HANDOFF_SCHEMA, BUDGET_SCHEMA, JUDGE_PACKET_SCHEMA, "council-bootstrap/1"]) assert.ok(section.includes(schema), schema);
  for (const name of [COST_CLASSES, HANDOFF_STATUSES, EFFECT_NAMES, JUDGE_ROLES].flat()) {
    assert.ok(section.includes(name), name);
  }
  for (const value of [MAX_ENVELOPE_UTF8_BYTES, DEFAULT_OUTPUT_BYTE_CAP, MAX_JSON_INPUT_BYTES, MAX_ARTIFACT_REFS, MAX_QUESTIONS, MAX_QUESTION_CHARS, MAX_BOOTSTRAP_LIST, MAX_OWNED_PATHS, MAX_JUDGE_LIST, MAX_JUDGE_TEXT_CHARS]) {
    assert.ok(section.includes(String(value)), String(value));
  }
  for (const names of Object.values(SCHEMA_FIELDS)) {
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      assert.match(section, new RegExp(`(^|[^A-Za-z0-9-])${escaped}([^A-Za-z0-9-]|$)`), name);
    }
  }
  const loopStart = loop.indexOf("## Offline Round Check");
  const loopEnd = loop.indexOf("## Staged Round Packet");
  const loopSection = loop.slice(loopStart, loopEnd);
  assert.match(loopSection, /\$council_node/);
  assert.match(loopSection, /\$council_skill_dir\/scripts\/council-handoff\.mjs" --check-handoff/);
  for (const text of [section, loopSection]) {
    for (const match of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      assert.ok(fs.existsSync(path.resolve(refDir, match[1])), match[1]);
    }
  }
  assert.equal(checkHandoff, shipped.checkHandoff);
  assert.equal(renderBootstrap, shipped.renderBootstrap);
  assert.equal(renderJudgePacket, shipped.renderJudgePacket);
});

test("source guard: current round and config edits contain no whitespace errors", () => {
  // Review and publication bind the actual content; a dirty checkout is valid while authoring.
  const files = [
    `${skillScripts}/council-round.mjs`,
    `${skillScripts}/council-config.mjs`,
    `${skillScripts}/../SKILL.md`,
    "scripts/acp/council-round.mjs",
    "scripts/acp/council-config.mjs",
  ];
  const result = spawnSync("git", ["diff", "--check", "--", ...files], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout);
  const source = fs.readFileSync(path.join(repoRoot, skillScripts, "council-handoff.mjs"), "utf8");
  assert.equal(source.includes("child_process"), false);
  assert.equal(source.includes("fetch("), false);
  assert.match(source, /export function renderBootstrap/);
  assert.match(source, /export function checkHandoff/);
  assert.match(source, /export function renderJudgePacket/);
});


test("reviewer fixes require scoped paths without granting dispatch", () => {
  const result = renderBootstrap(fresh(), "code-reviewer", ctxFor({ effects: ["read", "write"], ownedPaths: ["src/fix.js"] }));
  opened(result);
  assert.equal(result.access, "write");
  assert.equal(result.mayDispatch, false);
  assert.equal(result.dispatchAuthorized, false);
  closed(renderBootstrap(fresh(), "code-reviewer", ctxFor({ effects: ["write"], ownedPaths: [] })), /ownedPaths is required/);
  closed(renderBootstrap(fresh(), "code-reviewer", ctxFor({ effects: ["write"], ownedPaths: ["../outside"] })), /fails writer handoff path rules/);
});
