// Prospective capture: hands real host decisions and their outcomes to the Phase 6 observer and
// store. Off unless the owner's version 2 config pins one frozen protocol and one candidate.
//
// `<root>/captures` holds only records the offline audit can use: a pinned task class, a measured
// instruction binding, a complete decision and a known outcome. Every other send goes to
// `<root>/excluded`, and counts as a gap when it belongs to the owner's pinned population.
// A request is read for its identity and never kept or written.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { digestOf } from "./host-candidate-observation.mjs";
import { createCouncilObservation, createGapCounter, createObservationSnapshot, createObservationStore, DECISIONS,
  freezeObservationProtocol, NEW_MANDATORY_CONTROLS, OBSERVATION_LIMITS, PRODUCTION_CONSUMER_FILES,
  PROVENANCE_SCHEMA, stableUnitKey } from "./host-council-observation.mjs";
import { createPolicySnapshot, isOwnerPrivate, loadContract, loadProductionActivation, PRODUCTION_CONFIG_FILE,
  PRODUCTION_DIR, readOwnerPrivate } from "./host-council-policy.mjs";

export const CAPTURE_DIR = "capture";
export const CAPTURE_PROTOCOL_FILE = "protocol.json";
export const CAPTURE_PROVENANCE_FILE = "provenance.json";
export const CAPTURE_EXCLUDED_DIR = "excluded";
export const CAPTURE_RUNTIME_DIR = "runtime";
export const CAPTURE_PENDING_SCHEMA = "CouncilCapturePending.v1";
export const CAPTURE_ACTIVATION_VERSION = "council-production-observe.v2";
export const CAPTURE_LIMITS = Object.freeze({ inputBytes: 64 * 1024, pending: 256, queue: 256, decisions: 16 });

// Production observes beside the live route. It is not a pilot and not enforcement.
const POPULATION = "shadow_observation", SCORING_MODE = "observation";
// The offline audit refuses a candidate without these, so collection does not start without them.
export const CAPTURE_EXECUTING_ROLES = Object.freeze(["checker", "consumer:C-1", "consumer:C-2", "consumer:C-3",
  "consumer:C-4", "consumer:C-5", "ipcBridge", "policy", "capability"]);
const BOUNDARY_IDS = Array.from({ length: 13 }, (_item, index) => `B${String(index + 1).padStart(2, "0")}`);
const ENTRY_POINT = /^EP(?:0[1-9]|1[0-5])$/u;
const UNKNOWN = new Set(["unknown", "unversioned", "unclassified"]);
// Host findings that say a decision was made without a fact it needed.
const MISSING_FACT = /(?:_unknown|_missing|_unavailable)$/u;
const SENT = new Set(["returned", "completed", "cancelled", "incomplete", "confirmed"]);
// Outcomes that leave the logical send unfinished: a retry or a queued message's drain ends it.
const RESUMABLE = new Set(["not_dispatched", "queued"]);
const STRICTNESS = ["allow", "not_evaluable", "hold", "refuse"];
const PENDING_NAME = /^([0-9a-f]{64})\.json$/u, MAX_PENDING_BYTES = 64 * 1024;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const id = value => typeof value === "string" && value !== "" ? value : null;
const sha256 = data => createHash("sha256").update(data).digest("hex");
const hex = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const token = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
const known = value => token(value) && !UNKNOWN.has(value);
// Short machine codes only: a message, a path or an identifier is not one.
const codeOf = value => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u.test(value)
  && !/ct_[0-9a-f]{8}|[0-9a-f]{12}/iu.test(value) ? value : null;
const routeOf = value => typeof value === "string" && /^(?:EP\d{2}|STEER|host|branch)$/u.test(value) ? value : "unknown";
const stricter = (next, held) => STRICTNESS.indexOf(next) > STRICTNESS.indexOf(held);
const stampOf = stat => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

function startOf(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch { return null; }
}

const SELF = Object.freeze({ pid: process.pid, start: startOf(process.pid) });
const alive = owner => Number.isSafeInteger(owner?.pid) && owner.start !== null && startOf(owner.pid) === owner.start;

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || !isOwnerPrivate(stat)) throw new Error("capture folder is not owner-private");
  return directory;
}

/** The secret that keeps send keys opaque and the same across restarts. */
function sendSecret(directory) {
  const read = () => {
    const secret = readOwnerPrivate(directory, "key", 64).toString("utf8");
    if (!hex(secret)) throw new Error("capture key is not usable");
    return secret;
  };
  try { return read(); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const draft = join(directory, `.${randomUUID()}.tmp`);
  writeFileSync(draft, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  try { linkSync(draft, join(directory, "key")); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  finally { unlinkSync(draft); }
  return read();
}

/** The task class of each entry point, as the owner froze it into the protocol before collection. */
function classification(protocol, refuse) {
  const classes = new Map();
  for (const stratum of protocol.strata) {
    const { stratumId, population, scoringMode, taskClasses, entryPoints } = stratum;
    if (population !== POPULATION || scoringMode !== SCORING_MODE || entryPoints === undefined) continue;
    if (!known(stratumId) || !Array.isArray(taskClasses) || taskClasses.length !== 1 || !known(taskClasses[0])
      || !Array.isArray(entryPoints) || !entryPoints.every(entry => ENTRY_POINT.test(entry))) refuse("protocol:classification_invalid");
    for (const entryPoint of entryPoints) {
      if (classes.has(entryPoint)) refuse("protocol:classification_ambiguous");
      classes.set(entryPoint, Object.freeze({ stratum: stratumId, taskClass: taskClasses[0] }));
    }
  }
  if (!classes.size) refuse("protocol:classification_missing");
  return classes;
}

/** Validates the owner's pinned protocol and candidate against the files that are running. */
function loadInputs({ directory, protocolDigest, runtimeDir, activation, now }) {
  const refuse = captureCode => { throw Object.assign(new Error(captureCode), { captureCode }); };
  const watched = [join(directory, CAPTURE_PROTOCOL_FILE), join(directory, CAPTURE_PROVENANCE_FILE),
    ...PRODUCTION_CONSUMER_FILES.map(file => join(runtimeDir, file))];
  // Stamped before reading, so that a change made meanwhile is seen later.
  const stats = watched.map(file => lstatSync(file));
  if (!stats.every(stat => stat.isFile())) refuse("provenance:file_not_regular");
  const read = name => JSON.parse(readOwnerPrivate(directory, name, CAPTURE_LIMITS.inputBytes));
  const declared = read(CAPTURE_PROTOCOL_FILE), candidate = read(CAPTURE_PROVENANCE_FILE);

  const frozen = freezeObservationProtocol(declared);
  if (!frozen.ok) refuse(frozen.code);
  const { protocol } = frozen;
  if (protocol.protocolDigest !== protocolDigest) refuse("protocol:digest_mismatch");
  // Prospective only: frozen before now, with a window that opens no earlier than the freeze.
  const frozenAt = Date.parse(declared.frozenAt);
  if (protocol.frozenAt !== declared.frozenAt) refuse("protocol:frozen_at_invalid");
  if (!(frozenAt < now)) refuse("protocol:not_yet_frozen");
  if (!(Date.parse(protocol.samplingWindow.startAt) >= frozenAt)) refuse("protocol:retrospective_window");
  if (!protocol.eligiblePopulation.includes(POPULATION)) refuse("protocol:population_not_eligible");
  if (!Array.isArray(protocol.permittedRuntimeTransitions)) refuse("protocol:runtime_transitions_missing");
  const classes = classification(protocol, refuse);

  // The candidate is the record the offline audit reads, so one digest names it everywhere.
  const identity = candidate?.identity;
  if (candidate?.schema !== PROVENANCE_SCHEMA || !isObject(identity) || candidate.digest !== digestOf(identity)
    || candidate.candidateDigest !== candidate.digest
    || !/^[0-9a-f]{40,64}$/u.test(identity.sourceCommit) || identity.rollback === undefined
    || !["sourceDigests", "stagedDigests", "packageDigests"].every(layer => isObject(identity[layer])
      && Object.values(identity[layer]).every(hex))) refuse("provenance:candidate_invalid");
  if (protocol.candidateProvenanceRef !== candidate.digest) refuse("provenance:reference_mismatch");

  const measured = Object.fromEntries(PRODUCTION_CONSUMER_FILES.map(file => [file, sha256(readFileSync(join(runtimeDir, file)))]));
  const covers = layer => isObject(identity[layer]) && PRODUCTION_CONSUMER_FILES.every(file => identity[layer][file] === measured[file]);
  // Installed and executing maps are copied into runtime bindings, so no entry may go unmeasured.
  // An entry is a file name, or a module role that the candidate maps to a file.
  const roles = isObject(identity.moduleFiles) ? identity.moduleFiles : {};
  const fileOf = name => Object.hasOwn(roles, name) ? roles[name] : name;
  const measuredOnly = layer => covers(layer) && Object.entries(identity[layer]).every(([name, value]) =>
    Object.hasOwn(measured, fileOf(name)) && measured[fileOf(name)] === value);
  if (!["sourceDigests", "stagedDigests", "packageDigests"].every(covers)) refuse("provenance:layer_mismatch");
  if (!measuredOnly("installedDigests")) refuse("provenance:installed_mismatch");
  if (!measuredOnly("executingDigests")) refuse("provenance:executing_mismatch");
  if (!CAPTURE_EXECUTING_ROLES.every(role => hex(identity.executingDigests[role]))) refuse("provenance:executing_incomplete");
  if (digestOf(identity.packageDigests) !== digestOf(identity.installedDigests)) refuse("provenance:installed_mismatch");

  const ruleCatalogVersion = loadContract().contractId;
  if (identity.policy?.ruleCatalogVersion !== ruleCatalogVersion
    || identity.policy?.activationVersion !== CAPTURE_ACTIVATION_VERSION) refuse("provenance:policy_mismatch");
  const { instructions } = identity;
  if (!Array.isArray(instructions) || !instructions.length || !instructions.every(item =>
    known(item?.instructionVersion) && hex(item?.boundBriefDigest))) refuse("provenance:instructions_missing");
  const clientVersion = identity.clientVersion;
  if (!token(clientVersion) || !protocol.supportedClientVersions.includes(clientVersion))
    refuse("protocol:client_version_not_supported");

  const defaults = createPolicySnapshot({});
  if (!NEW_MANDATORY_CONTROLS.length || !BOUNDARY_IDS.every(boundary => defaults.modeAt(boundary) === "off"))
    refuse("provenance:mode_default_not_off");
  const runtime = Object.freeze({
    ownerEpoch: String(Math.trunc(performance.timeOrigin)),
    authorityDomain: `domain-${sha256(runtimeDir).slice(0, 32)}`,
    modeTable: Object.freeze(Object.fromEntries(BOUNDARY_IDS.map(boundary =>
      [boundary, activation.boundaries.includes(boundary) ? activation.mode : "off"]))),
    installedDigests: identity.installedDigests,
    executingDigests: identity.executingDigests,
  });
  return { protocol, frozenAt, classes, instructions, clientVersion, ruleCatalogVersion, runtime,
    candidateRef: candidate.digest, watched, stamp: stats.map(stampOf).join() };
}

/** What identifies one logical send across its attempts and across restarts. */
function sendIdentity(request) {
  const parent = id(request.parentTaskId), intent = id(request.intentId);
  if (intent) return ["intent", parent, intent];
  const call = id(request.originCallKey) ?? id(request.originCallId);
  if (call) return ["origin_call", parent, call];
  const turn = id(request.originTurnId), message = id(request.message);
  if (parent && turn && message) return ["content", parent, turn,
    id(request.resumeChildId) ?? id(request.reopenChildId) ?? id(request.childId), sha256(message)];
  return ["instance", randomUUID()];
}

/** Copies the safe parts of a decision at once, before the host can change what it came from. */
function freezeDecision(facts, answer) {
  const given = isObject(answer) ? answer : {}, seen = isObject(facts) ? facts : {};
  const boundary = given.boundary ?? seen.boundary;
  let proposed = given.mode === "observe" && DECISIONS.includes(given.would) ? given.would : null;
  // An evaluation that could not be made also reads `hold`. It is not scored as a proposed hold.
  if (proposed && proposed !== "refuse" && (given.failed === true || given.status === "not_evaluable"
    || given.evaluation?.result === "not_evaluable")) proposed = "not_evaluable";
  return {
    boundary: typeof boundary === "string" && /^B\d{2}$/u.test(boundary) ? boundary : "unknown",
    current: DECISIONS.includes(given.result) ? given.result : "not_evaluable",
    proposed,
    code: proposed ? codeOf(given.primaryCode) : null,
    missingFact: Array.isArray(given.reasons) && given.reasons.some(reason => typeof reason === "string" && MISSING_FACT.test(reason)),
  };
}

/** A recheck or a reservation that found nothing new only confirms an earlier decision. */
const confirmsOnly = answer => (answer?.status === "current" || answer?.status === "reserved")
  && !DECISIONS.includes(answer.would);

const freshSend = (key, basis, route, at) => ({ key, basis, route, at, decisions: [], outcome: null, lastStage: null,
  binding: null, unbound: false, bindingChanged: false, undecided: false, incomplete: false, missingFact: false,
  overflowed: false, gapped: false, accounted: false });

function addBinding(send, binding) {
  if (!send.binding) send.binding = binding;
  else if (digestOf(send.binding) !== digestOf(binding)) send.bindingChanged = true;
}

/** One decision for each entry point, stage and boundary. Anything unknown marks the whole send. */
function addDecision(send, { route, stage, decision, binding, limit }) {
  if (binding) addBinding(send, binding);
  else send.unbound = true;
  if (decision.proposed === null || decision.proposed === "not_evaluable") send.undecided = true;
  if (decision.boundary === "unknown" || decision.current === "not_evaluable") send.incomplete = true;
  if (decision.missingFact) send.missingFact = true;
  const { missingFact: _flag, ...entry } = decision;
  const held = send.decisions.find(item => item.route === route && item.stage === stage && item.boundary === entry.boundary);
  if (!held) {
    if (send.decisions.length >= limit) send.overflowed = true;
    else send.decisions.push({ route, stage, ...entry });
    return;
  }
  if (stricter(entry.proposed, held.proposed)) Object.assign(held, { proposed: entry.proposed, code: entry.code });
  if (stricter(entry.current, held.current)) held.current = entry.current;
}

const strictest = decisions => decisions.reduce((held, item) => stricter(item.proposed, held.proposed) ? item : held,
  decisions[0] ?? { boundary: "unknown", current: "not_evaluable", proposed: null, code: null });

/** Whether the send got past the boundary it was evaluated at; null when that is not known. */
function passedDuty(status, lastStage) {
  if (SENT.has(status) || (status === "failed" && lastStage === "prompt")) return true;
  return status === "not_dispatched" ? false : null;
}

function exclusionsOf(send, status, classified) {
  if (send.basis === "check") return ["evaluation_only"];
  return [
    !classified && "entry_point_not_in_protocol",
    send.recovered && "recovered_after_restart",
    !send.decisions.length && "decision_missing",
    send.unbound && "instruction_binding_unmeasured",
    send.bindingChanged && "instruction_binding_changed",
    send.undecided && "proposed_decision_unavailable",
    send.incomplete && "decision_incomplete",
    send.missingFact && "host_facts_missing",
    send.overflowed && "decision_limit_reached",
    passedDuty(status, send.lastStage) === null && "outcome_unknown",
  ].filter(Boolean);
}

/**
 * The measured runtime bindings of the eligible captures under `root`, in the audit's
 * `runtimeObservations` shape. The owner's `authorizationId` is added when given.
 */
export async function readCaptureRuntime(root, { authorizationId } = {}) {
  const listed = await createObservationStore({ root }).list();
  if (!listed.ok) throw new Error(listed.code);
  const ids = new Set(listed.records.filter(record => record.payloadSuppressed !== true).map(record => record.recordId));
  return Promise.all([...ids].map(async recordId => {
    if (!hex(recordId)) throw new Error("capture record id is not usable");
    const saved = JSON.parse(await readFile(join(root, CAPTURE_RUNTIME_DIR, `${recordId}.json`), "utf8"));
    return authorizationId ? { ...saved, authorizationId } : saved;
  }));
}

/**
 * Answers null unless the owner asked for capture and every pinned input verifies. Otherwise
 * { decided, settled, flush, queued }. No method throws, and only `flush` waits for storage.
 * `now`, `runtimeDir` and `limits` exist for isolated tests; production passes `rootDir` alone.
 */
export function createProductionCapture({ rootDir, now = Date.now, runtimeDir = MODULE_DIR, limits: changed = {} } = {}) {
  const limits = { ...CAPTURE_LIMITS, ...changed };
  let inputs, secret, root, pendingDirectory, configFile, configStamp;
  try {
    const activation = loadProductionActivation({ rootDir });
    if (activation.status !== "observe" || activation.version !== 2) return null;
    const directory = join(rootDir, PRODUCTION_DIR);
    configFile = join(directory, PRODUCTION_CONFIG_FILE);
    configStamp = stampOf(lstatSync(configFile));
    inputs = loadInputs({ directory, protocolDigest: activation.protocolDigest, runtimeDir,
      activation: activation.activation, now: now() });
    const base = privateDirectory(join(directory, CAPTURE_DIR));
    secret = sendSecret(base);
    root = privateDirectory(join(base, inputs.protocol.protocolDigest));
    pendingDirectory = privateDirectory(join(root, "pending"));
    privateDirectory(join(root, CAPTURE_RUNTIME_DIR));
  } catch (error) {
    console.warn(`Council capture is off: ${codeOf(error?.captureCode) ?? "unreadable_input"}.`);
    return null;
  }

  const { protocol, frozenAt, classes, instructions, clientVersion, ruleCatalogVersion, runtime, candidateRef,
    watched, stamp } = inputs;
  const { protocolDigest } = protocol;
  const opensAt = Date.parse(protocol.samplingWindow.startAt), closesAt = Date.parse(protocol.samplingWindow.endAt);
  const store = createObservationStore({ root, clock: now });
  const gaps = createGapCounter({ root, clock: now });
  const shared = { protocol, clock: now, provenanceRef: candidateRef, clientVersion };
  const observer = createCouncilObservation({ ...shared, store, gaps });
  const excluded = createCouncilObservation({ ...shared,
    store: createObservationStore({ root: join(root, CAPTURE_EXCLUDED_DIR), clock: now }) });

  const pendingFile = key => join(pendingDirectory, `${key}.json`);
  const bySend = new WeakMap(), open = new Map(), captured = new Set(), checked = new Set(), gappedKeys = new Set();
  const lost = new Map();
  let chain = Promise.resolve(), depth = 0;

  const inWindow = at => at > frozenAt && at >= opensAt && at <= closesAt;
  const keyOf = identity => createHmac("sha256", secret).update(JSON.stringify(["council-send", ...identity])).digest("hex");
  const stratumOf = route => classes.get(route)?.stratum ?? "unknown";

  /** `withdrawn` when the owner no longer asks for this protocol, `drifted` when a pinned file moved. */
  async function standing() {
    try {
      const seen = stampOf(await lstat(configFile));
      if (seen !== configStamp) {
        const activation = loadProductionActivation({ rootDir });
        if (activation.status !== "observe" || activation.protocolDigest !== protocolDigest) return "withdrawn";
        configStamp = seen;
      }
    } catch { return "withdrawn"; }
    try {
      const stats = await Promise.all(watched.map(file => lstat(file)));
      return stats.map(stampOf).join() === stamp ? "current" : "drifted";
    } catch { return "drifted"; }
  }

  async function recordLosses() {
    while (lost.size) {
      const [name, count] = lost.entries().next().value;
      lost.delete(name);
      const [stratum, errorClass] = name.split(" ");
      for (let index = 0; index < count; index += 1) {
        if (!(await gaps.record({ stratum, errorClass })).ok) break;
      }
    }
  }
  /** Counts a missing observation. The Phase 6 gap records are written behind the queue. */
  function lose(stratum, errorClass) {
    const name = `${stratum} ${errorClass}`;
    if (!lost.size) chain = chain.then(recordLosses).catch(() => {});
    lost.set(name, Math.min((lost.get(name) ?? 0) + 1, OBSERVATION_LIMITS.maxRecordsPerJournal));
  }
  function enqueue(work, stratum) {
    depth += 1;
    chain = chain.then(work).catch(() => lose(stratum, "observer_exception")).finally(() => { depth -= 1; });
  }

  async function save(file, value) {
    const draft = join(dirname(file), `.${randomUUID()}.tmp`);
    await writeFile(draft, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(draft, file);
  }
  const forget = key => unlink(pendingFile(key)).catch(() => {});
  function savePending(send) {
    const { done: _done, saving: _saving, recovered: _recovered, ...kept } = send;
    // Losing this copy only matters if the process dies before the send is recorded.
    return save(pendingFile(send.key), { schema: CAPTURE_PENDING_SCHEMA, owner: SELF, send: kept }).catch(() => {});
  }
  /** Keeps an open send on disk. At most one such write per send waits in the queue. */
  function keep(send) {
    if (send.saving) return;
    send.saving = true;
    enqueue(async () => {
      send.saving = false;
      if (!send.done && (await standing()) === "current") await savePending(send);
    }, stratumOf(send.route));
  }

  function snapshotOf(send, status, classified, reasons) {
    const passed = passedDuty(status, send.lastStage);
    const worst = strictest(send.decisions);
    const current = send.decisions.reduce((held, item) => stricter(item.current, held) ? item.current : held, worst.current);
    const bound = reasons.length ? null : send.binding;
    const blocked = send.decisions.some(item => item.proposed === "hold" || item.proposed === "refuse");
    // No key holds anything the evaluator answered: blind views carry these keys.
    const unit = (kind, extra) => stableUnitKey(kind, { send: send.key, ...extra }, { protocolDigest });
    return createObservationSnapshot({
      recordId: send.key,
      route: send.route,
      boundary: worst.boundary,
      population: POPULATION,
      scoringMode: SCORING_MODE,
      objectiveClass: classified?.taskClass ?? "unclassified",
      stratum: classified?.stratum ?? send.route,
      entryPoint: send.route,
      clientVersion,
      provenanceRef: candidateRef,
      capturedAt: send.at,
      ...(reasons.length ? { eligibility: "exploratory" } : {}),
      versions: { ruleCatalogVersion, activationVersion: CAPTURE_ACTIVATION_VERSION,
        instructionVersion: bound?.instructionVersion ?? "unversioned",
        boundBriefDigest: bound?.boundBriefDigest ?? "unversioned", briefAttributionMatch: bound !== null },
      decision: { decision: current, boundary: worst.boundary, code: null },
      consumerTransition: passed === true ? "advanced" : "unchanged",
      effect: null,
      units: {
        assertions: send.decisions.filter(item => item.proposed).map(item => ({
          assertionKey: unit("assertion", { entryPoint: item.route, stage: item.stage, boundary: item.boundary }),
          entryPoint: item.route, stage: item.stage, boundary: item.boundary,
          proposedBoundary: item.boundary, proposedDecision: item.proposed, proposedReasonCode: item.code,
          proposedEffect: null, actualDecision: item.current, actualBoundary: item.boundary, actualReasonCode: null,
          actualEffect: null, passedDutyBoundary: passed,
          actualConsumerTransition: { boundary: item.boundary, passedDutyBoundary: passed },
        })),
        logicalTasks: reasons.length ? [] : [{ logicalTaskKey: unit("logical_task"), taskClass: classified.taskClass,
          wouldBlockByNewRule: blocked, wouldBlockReasonCode: blocked ? worst.code : null, actualBlockedByNewRule: false }],
      },
      // Blind views carry this as it is, so it says nothing about what the evaluator answered.
      eligibilityAndSelectionLimits: reasons.length ? { sendKeyBasis: send.basis, exclusionReasons: reasons }
        : { sendKeyBasis: send.basis, classificationBasis: "owner_pinned_stratum", bindingBasis: "host_measured" },
      completionOrRecoveryStatus: send.recovered ? `recovered_${status}` : status,
    });
  }
  const eventOf = send => {
    const worst = strictest(send.decisions);
    return worst.proposed ? { shadowWould: worst.proposed, evaluation: { primaryCode: worst.code } } : null;
  };

  /** `final` closes the send. Otherwise it is accounted as it stands and stays open. */
  async function write(send, status, final) {
    if (captured.has(send.key)) return final ? forget(send.key) : undefined;
    const state = await standing();
    if (state === "withdrawn") return forget(send.key);
    const classified = classes.get(send.route);
    const reasons = exclusionsOf(send, status, classified);
    if (state === "drifted") reasons.push("runtime_drifted");
    if (!reasons.length) {
      const binding = { ...runtime, ...send.binding };
      await save(join(root, CAPTURE_RUNTIME_DIR, `${send.key}.json`),
        { recordId: send.key, beforeRuntimeBinding: binding, afterRuntimeBinding: binding, transitionId: null });
      // A failed capture is already counted as a gap by the observer.
      if ((await observer.capture(snapshotOf(send, status, classified, reasons), eventOf(send))).ok) captured.add(send.key);
    } else {
      await excluded.capture(snapshotOf(send, status, classified, reasons), eventOf(send));
      // A send of the pinned population without an eligible record is a missing observation.
      if (classified && send.basis !== "check" && !send.gapped && !gappedKeys.has(send.key)) {
        send.gapped = true;
        if (gappedKeys.size >= OBSERVATION_LIMITS.maxRecordsPerJournal) gappedKeys.clear();
        gappedKeys.add(send.key);
        await gaps.record({ stratum: classified.stratum, errorClass: "serialization_failed", at: send.at });
      }
    }
    return final ? forget(send.key) : savePending(send);
  }

  function finalize(send, status) {
    send.done = true;
    open.delete(send.key);
    enqueue(() => write(send, status, true), stratumOf(send.route));
  }
  /** Records an unfinished send once, without closing it to a later drain or retry. */
  function account(send, status) {
    if (send.accounted) return;
    send.accounted = true;
    // A send that moved on meanwhile is no longer accounted, and is left to its own outcome.
    enqueue(async () => { if (!send.done && send.accounted) await write(send, status, false); }, stratumOf(send.route));
  }

  // Read before any call can arrive, so a retry always meets the send it continues.
  try {
    for (const name of readdirSync(pendingDirectory)) {
      const key = PENDING_NAME.exec(name)?.[1];
      if (!key) continue;
      if (open.size >= limits.pending) { lose("unknown", "queue_overflow"); break; }
      try {
        const saved = JSON.parse(readOwnerPrivate(pendingDirectory, name, MAX_PENDING_BYTES));
        if (saved.schema !== CAPTURE_PENDING_SCHEMA || saved.send?.key !== key || !Array.isArray(saved.send.decisions))
          throw new Error("unusable pending send");
        // Another live process still owns it.
        if (saved.owner?.pid !== process.pid && alive(saved.owner)) continue;
        open.set(key, { ...saved.send, recovered: true });
      } catch (error) {
        if (error.code === "ENOENT") continue;
        lose("unknown", "serialization_failed");
        unlinkSync(pendingFile(key));
      }
    }
  } catch { lose("unknown", "observer_exception"); }

  enqueue(async () => {
    const listed = await store.list();
    if (listed.ok) for (const record of listed.records) captured.add(record.recordId);
    for (const send of [...open.values()]) {
      if (!send.recovered) continue;
      if (captured.has(send.key)) { open.delete(send.key); await forget(send.key); }
      else account(send, send.outcome ?? "unsettled");
    }
  }, "unknown");

  return Object.freeze({
    /**
     * `binding` is { instructionVersion, boundBriefDigest } as the host measured it for this send.
     * It is never read from the request. Without a pinned binding the send is not eligible.
     */
    decided({ request, facts, answer, route, stage, binding } = {}) {
      try {
        if (!isObject(request)) return;
        const at = now();
        if (!inWindow(at)) return;
        const entryPoint = routeOf(route), step = codeOf(stage) ?? "unknown";
        const drains = entryPoint === "EP07" || step === "queue_claim";
        const confirmation = confirmsOnly(answer);
        const pinned = instructions.find(item => item.instructionVersion === binding?.instructionVersion
          && item.boundBriefDigest === binding?.boundBriefDigest);
        const bound = pinned ? { instructionVersion: pinned.instructionVersion, boundBriefDigest: pinned.boundBriefDigest } : null;
        const added = () => ({ route: entryPoint, stage: step, decision: freezeDecision(facts, answer), binding: bound,
          limit: limits.decisions });

        if (step === "transfer_check") {
          // Not a send: one excluded record per turn and route, with nothing to wait for.
          const key = keyOf(["check", id(request.parentTaskId), id(request.originTurnId) ?? randomUUID(), entryPoint]);
          if (confirmation || checked.has(key)) return;
          if (depth >= limits.queue) return lose(stratumOf(entryPoint), "queue_overflow");
          if (checked.size >= limits.pending) checked.clear();
          checked.add(key);
          const check = freshSend(key, "check", entryPoint, new Date(at).toISOString());
          addDecision(check, added());
          return enqueue(() => write(check, "evaluation_only", true), stratumOf(entryPoint));
        }

        let send = bySend.get(request);
        if (!send) {
          const identity = sendIdentity(request), key = keyOf(identity);
          send = open.get(key) ?? (captured.has(key) ? { done: true } : null);
          if (!send) {
            // A confirmation alone is no decision to record.
            if (confirmation) return;
            if (depth >= limits.queue) return lose(stratumOf(entryPoint), "queue_overflow");
            send = freshSend(key, identity[0], entryPoint, new Date(at).toISOString());
            open.set(key, send);
          }
          bySend.set(request, send);
        }
        if (send.done) return;
        if (confirmation) {
          if (bound) addBinding(send, bound);
          if (drains) send.route = "EP07";
          return keep(send);
        }
        // An earlier process's decisions came from a runtime that cannot be measured again.
        if (send.recovered) {
          const { gapped } = send;
          Object.assign(send, freshSend(send.key, send.basis, send.route, new Date(at).toISOString()), { gapped, recovered: false });
        }
        addDecision(send, added());
        // A queued send is dispatched when it drains, so the drain names its entry point.
        if (drains) send.route = "EP07";
        keep(send);
        if (open.size > limits.pending) finalize(open.values().next().value, "evicted_unsettled");
      } catch { lose("unknown", "observer_exception"); }
    },

    /** `outcome` is how this attempt ended. A send that is queued or never left stays open. */
    settled(request, { route, stage, outcome } = {}) {
      try {
        if (!isObject(request)) return;
        let send = bySend.get(request);
        if (!send) {
          const key = keyOf(sendIdentity(request));
          if (captured.has(key)) return;
          send = open.get(key);
          // Its decision was never seen, so there is nothing truthful to record but the loss.
          if (!send) {
            const classified = classes.get(routeOf(route));
            if (classified && inWindow(now())) lose(classified.stratum, "observer_exception");
            return;
          }
        }
        const status = codeOf(outcome) ?? "unknown";
        // `accepted` means the turn is still running.
        if (send.done || status === "accepted") return;
        if (routeOf(route) === "EP07") send.route = "EP07";
        send.outcome = status;
        send.lastStage = codeOf(stage);
        if (RESUMABLE.has(status)) keep(send);
        else finalize(send, status);
      } catch { lose("unknown", "observer_exception"); }
    },

    /** Closes sends whose outcome is known, accounts the others, then waits for storage. */
    async flush() {
      try {
        for (const send of [...open.values()]) {
          // A message still waiting in the queue may be drained by a later process.
          if (send.outcome && send.outcome !== "queued" && !send.recovered) finalize(send, send.outcome);
          else account(send, send.outcome ?? "unsettled_at_flush");
        }
        let last;
        do { last = chain; await last; } while (last !== chain);
        await observer.flush();
        await excluded.flush();
      } catch { /* capture never fails the host */ }
    },

    /** Storage jobs that have not finished. */
    queued: () => depth,
  });
}
