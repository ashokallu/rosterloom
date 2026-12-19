// Joins the real candidate observation (3A), owner decisions (3B) and task state to the Council
// routes of one isolated host. Nothing in production imports this file. Without an activation it
// returns inert routes and opens no store.
//
// readHost({ taskId, stage, view, operation, candidate }) is synchronous host code. It is asked again
// at every check and supplies only facts that have no module here. `stage` is dispatch, submission,
// integration, exposure, completion or result. A fourth field, `part`, names a separate input checkout, or
// is null for the task's own. `evidence`, `disputes`, `reliance`, `configuration` and `proposal` are facts of
// that checkout, so they
// must not differ between stages. It cannot supply a candidate, an inspection, observed effects,
// triggers, owner decisions, dismissals, exceptions or grants: those come from the modules below.
//
// capture.posting(params), capture.origin(params) and capture.costReport(params) are host captures.
// A control whose capture is absent is reported as unsupported.
import path from "node:path";
import { accumulateTriggers, digestOf, mergeHostFacts, observationRecord, observeCandidate } from "./host-candidate-observation.mjs";
import { evaluateHostBoundary } from "./host-council-admission.mjs";
import { createMigrationJournal } from "./host-council-compat.mjs";
import { COUNCIL_HOST_CAPABILITY, createPolicySnapshot, inspectCandidateWithPolicy, mergePolicySnapshotIntoBase, toObligationOverlay } from "./host-council-policy.mjs";
import { createCouncilRoutes, selectionsOf } from "./host-council-routes.mjs";
import { createCouncilTaskState } from "./host-council-task-state.mjs";
import { captureBaseline } from "./host-output-inventory.mjs";
import { createOwnerDecisions } from "./host-owner-decisions.mjs";

const BOUNDARY = { submission: "B08", integration: "B09", exposure: "B10", completion: "B11" };
const OBSERVED_AT = { dispatch: "resume", submission: "submission", integration: "integration", exposure: "exposure", completion: "completion" };
const HOST_FACTS = ["request", "evidence", "disputes", "repair", "reliance", "planning", "assessments", "requiredDecisions", "delegations",
  "contributions", "independenceClaims", "requiredLineages", "recordSupport", "custody"];
const LIFECYCLE = ["ledgerIds", "maxSpend", "lineage", "seat", "round", "roundId", "decisionRef", "selection", "demand"];
const OPERATION_KEYS = ["output", "destination", "performs", "judge", "consequence", "stableRead"];
const SINGLE_USE = new Set(["operation_authority", "critique_direction"]);
const RECORDED = new Set(["critique_direction", "critique_resolution"]);
const NEEDS_DUTIES = new Set(["amended_acceptance"]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const array = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" && value.trim() !== "";
const unique = values => [...new Set(values)].sort();
const pick = (source, keys) => Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

export const candidateIdentity = id => ({ kind: "candidate", id });
const proposalIdentity = proposal => isObject(proposal) && ["id", "version", "digest"].every(key => text(proposal[key]))
  ? { kind: "proposal", id: proposal.id, version: proposal.version, digest: proposal.digest } : null;

const favorable = found => found.result === "allow" && found.applied?.result === "allow";
const codesOf = found => unique([...array(found.reasonCodes), ...array(found.applied?.codes)]);
const releasesOf = released => ({ ownerDecisions: array(released.ownerDecisions), dismissals: array(released.dismissals), exceptions: array(released.exceptions) });
const reliesOn = ({ reliance, evidence }) => array(evidence).length > 0 || object(reliance).candidate === true || array(reliance?.evidence).length > 0
  || isObject(reliance?.proposal) || array(reliance?.premises).length > 0;

export function createCouncilIntegration({ activation, lookup, policyProvider = null, store, stateRoot, codexHome, detectors = [], readHost, capture = {},
  onObservation, observation = null, clock = Date.now, phase4 = null } = {}) {
  // The observer owns the sink when one is supplied, so the host wires it once
  // and the routes keep calling the same `onObservation` contract.
  const base = { activation, lookup, policyProvider, store, onObservation: observation ? observation.onObservation : onObservation, now: clock };
  // The real C5.3 capability declaration. `routes.status()` reports the version
  // alone; a client queries this declaration before relying on any protection
  // (`M02`), and an absent or unqualified boundary is never claimed as enforced.
  // `evidence` is the host's own policy read for one open task. A boundary is
  // qualified only where that read established the overlay and the evaluator
  // would qualify it: the `qualified` flag alone is also set on an unavailable
  // or unsupported overlay, and on a snapshot that looked nothing up.
  const declare = evidence => {
    const snap = evidence ?? createPolicySnapshot({ activation });
    const established = ["none", "applied", "not_applicable"].includes(evidence?.overlay?.status)
      && evidence.overlay.qualified === true && !array(evidence.unsupported).includes("P06.a");
    const boundaries = Object.fromEntries(unique(array(snap.modes).map(entry => entry.boundary)).map(boundary => {
      const entries = snap.modes.filter(entry => entry.boundary === boundary);
      const mode = entries.find(entry => entry.mode !== "enforce")?.mode ?? "enforce";
      return [boundary, Object.freeze({ mode, qualified: established && mode === "enforce" && entries.every(entry => entry.qualified === true) })];
    }));
    return Object.freeze({
      version: snap.capability?.version ?? COUNCIL_HOST_CAPABILITY,
      active: snap.mode !== "off",
      isolated: snap.capability?.isolated === true,
      mode: snap.mode,
      boundaries: Object.freeze(boundaries),
      qualified: Object.keys(boundaries).length > 0 && Object.values(boundaries).every(entry => entry.qualified),
      contractId: object(snap.contract).contractId ?? null,
      digest: typeof snap.digest === "string" ? snap.digest : null,
    });
  };
  // With no task bound there is no evidence, so nothing is qualified.
  const capabilities = () => declare(null);
  // Durable, reversible migration and restart recovery live beside the other
  // authoritative records, so an interrupted migration survives a restart.
  const migrationRoot = text(stateRoot) && path.isAbsolute(stateRoot) ? path.join(stateRoot, "council-migration") : null;
  const migration = migrationRoot === null ? null : createMigrationJournal({ root: migrationRoot, clock });
  const admissionUnavailable = Object.freeze({ evaluate: () => Object.freeze({ result: "not_evaluable", code: "C5.3:absent" }) });
  if (createPolicySnapshot({ activation }).mode === "off") {
    const routes = createCouncilRoutes(base), unsupported = boundary => async () => failure("council_boundary_unsupported", { boundary });
    const controls = Object.freeze({ ...routes.controls, openInput: unsupported("openInput"), integrate: unsupported("integrate") });
    return Object.freeze({
      routes: Object.freeze({ ...routes, controls }), controls, submissions: () => [], phase4: null, observation,
      flush: async () => { await observation?.flush?.(); },
      capabilities, admission: admissionUnavailable, migration, exposeIsolated: unsupported("exposeIsolated"),
    });
  }
  const p4 = phase4?.active === true ? phase4 : null;
  const { mode } = createPolicySnapshot({ activation });
  const tasks = new Map(), registry = new Map(), revisions = new WeakMap();
  // `epoch` moves before a withdrawal or a record change starts, so synchronous checks drop older releases.
  let host = null, counter = 0, epoch = 0;

  const decisions = createOwnerDecisions({ root: path.join(stateRoot, "decisions"), codexHome, isolated: true, clock });
  const states = createCouncilTaskState({ root: path.join(stateRoot, "tasks"), collect, isolated: true, clock });

  // -------------------------------------------------------------------------
  // Authoritative sources, read again for every check
  // -------------------------------------------------------------------------

  function policyFor(taskId) {
    let found;
    try { found = lookup?.({ parentTaskId: taskId }); } catch { /* a failed lookup is unavailable, never none */ }
    const snap = createPolicySnapshot({ activation, lookup: found });
    if (typeof policyProvider !== "function") return snap;
    let effectivePolicy = null;
    try { effectivePolicy = policyProvider({ parentTaskId: taskId, task: tasks.get(taskId) ?? null }) ?? null; } catch {
      return mergePolicySnapshotIntoBase(snap, null, { providerError: true });
    }
    if (!effectivePolicy) return mergePolicySnapshotIntoBase(snap, null, { providerError: true });
    return mergePolicySnapshotIntoBase(snap, effectivePolicy);
  }

  // The identifier only selects an open task; a caller supplies no qualification.
  const taskCapabilities = taskId => declare(tasks.has(taskId) ? policyFor(taskId) : null);

  function revisionOf(source) {
    if (!isObject(source)) return source ?? "none";
    if (!revisions.has(source)) revisions.set(source, `grant/${counter += 1}`);
    return revisions.get(source);
  }

  /** The service's own grant state. Without a view this is Main's active turn. */
  function authorityFor(taskId, view) {
    if (view && view.sender !== "codex") return { state: "live", revision: "owner-direct", roles: null, owner: true };
    const found = object(host?.authority?.(taskId, view === null || view.route === "EP07" ? null : view.originTurnId ?? null));
    return { state: ["live", "revoked"].includes(found.state) ? found.state : "ended", revision: revisionOf(found.source), roles: found.roles ?? null, owner: false };
  }

  function ask(taskId, detail) {
    try { return object(readHost?.({ taskId, view: null, operation: null, candidate: null, part: null, ...detail })); } catch { return {}; }
  }

  function sources(taskId, stage, { view = null, asked = null, observation = null, part = null } = {}) {
    const candidate = observation?.candidate?.id ?? null, own = { ...ask(taskId, { stage, view, part, operation: asked, candidate }) };
    // A part is judged only on assessments of its own candidate.
    if (part !== null) own.assessments = array(own.assessments).filter(item => candidate !== null && item?.candidate === candidate);
    const { record, ledgers } = store.read({ recordId: taskId, ledgerIds: array(own.ledgerIds) });
    // Only a complete record with no repair history proves that no repair applies.
    if (own.repair === undefined && Array.isArray(record?.repairs) && record.repairs.length === 0) own.repair = null;
    return { own, record, ledgers, authority: authorityFor(taskId, view), policy: policyFor(taskId),
      bound: digestOf([own.evidence ?? null, own.disputes ?? null, own.reliance ?? null, own.proposal ?? null, own.assessments ?? null,
        policyFor(taskId).policy?.version ?? null,
        ["judgments", "findings", "directions", "stopped", "resolution"].map(key => record?.[key] ?? null)]) };
  }

  const subjectsOf = (observation, proposal) => [
    ...(observation?.candidate ? [{ id: observation.candidate.id, identity: candidateIdentity(observation.candidate.id) }] : []),
    ...(proposalIdentity(proposal) ? [{ id: proposal.id, proposal: proposal.id, identity: proposalIdentity(proposal) }] : [])];

  const contextOf = ({ own, record, policy }, observation) => ({ policyVersion: policy.policy?.version, observation, record,
    proposalIdentity: proposalIdentity(own.proposal), candidateIdentity: observation?.candidate ? candidateIdentity(observation.candidate.id) : null,
    disputes: own.disputes, assessments: own.assessments, reliance: own.reliance });

  /** `place` is the task's own checkout or one separate input. Each keeps its own baseline and triggers. */
  async function observe(task, stage, own, { operation = null, attemptId = null, place = task, inputs = [] } = {}) {
    const { root, resource, kind, scope } = place.checkout;
    const writing = () => {
      const attempts = store.read({ recordId: task.id }).record?.attempts;
      return !Array.isArray(attempts) || attempts.some(item => item.state !== "settled" && item.id !== attemptId);
    };
    const writerActive = writing();
    const observation = await observeCandidate({ subject: task.subject, resource, root, kind }, place.baseline, {
      stage: OBSERVED_AT[stage], scope, writerActive, detectors, baselineCapturedBeforeAdmission: place.baselineFirst,
      otherClaims: array(own.otherClaims), dependencies: array(own.dependencies), configuration: own.configuration ?? { digests: {} },
      externalEffects: array(own.externalEffects), integration: { inputs },
      // The caller's observed revision is compared with the revision the host reads now.
      destinations: array(own.destinations).map(object).map(item => ({ id: item.id, currentRevision: item.currentRevision,
        observedRevision: item.id === operation?.destination ? operation.observedRevision : item.observedRevision })) });
    if (!writerActive && writing()) throw new Error("a writer started during the observation");
    place.triggers = accumulateTriggers(place.triggers, observation, { policyVersion: policyFor(task.id).policy?.version });
    return observation;
  }

  /**
   * The inputs of the combined result, each read again from its own files. A null is added while no
   * recorded integration covers exactly these inputs. 3A then reports partial coverage, so no
   * favorable state can be recorded or shown.
   */
  async function inputsFor(task, stage, names) {
    if (!["integration", "completion"].includes(stage)) return [];
    if (task.sources.size === 0) return task.inputs;
    const recorded = task.integration, used = names ?? [...(recorded?.inputs.keys() ?? [])], found = [];
    for (const name of used)
      found.push(await observe(task, "submission", ask(task.id, { stage: "submission", part: name }), { place: task.sources.get(name) }));
    const covered = names !== undefined || recorded !== null
      && [...task.sources.keys()].every(name => recorded.inputs.has(name) || recorded.excluded.has(name))
      && used.every((name, index) => found[index].coverage === "complete" && found[index].candidate.id === recorded.inputs.get(name));
    return covered ? found : [...found, null];
  }

  // -------------------------------------------------------------------------
  // Owner decisions
  // -------------------------------------------------------------------------

  const operationFields = (task, { id, name, target, destination }) => ({ operation: id, actor: "main", route: "main",
    folder: task.checkout.resource, effect: name, target, destination });

  /** The host's current records with exactly this ID. A ruling on one of them ends when that record changes. */
  const recordsAbout = (subject, own, observation) => [...array(own.disputes), ...array(own.reliance?.evidence), ...array(own.assessments),
    ...array(observation?.matches)].filter(item => item?.id === subject);

  /** The evidence a decision is bound to is always read by the host, never taken from the request. */
  const fieldsOf = (entry, task, own, observation = null) => ({ ...entry.given, ...(entry.operation ? operationFields(task, entry.operation) : {}),
    evidence: [...array(own.evidence), ...(entry.operation ? array(own.assessments) : []),
      ...(entry.type === "classification" ? recordsAbout(entry.given.subject, own, observation) : [])].map(digestOf) });

  // Single-use authority is offered only to its own operation, and never to a send.
  const usesFor = (task, own, context, operationId = null, carry = null) => [...registry]
    .filter(([, entry]) => entry.taskId === task.id
      && (!SINGLE_USE.has(entry.type) || entry.type === "operation_authority" && operationId !== null && entry.operation.id === operationId))
    .map(([decisionId, entry]) => ({ decisionId, taskId: task.id, fields: fieldsOf(entry, task, own, context.observation), context,
      ...(carry?.decisionId === decisionId ? { operationId: carry.operationId, revision: carry.revision } : {}) }));

  // -------------------------------------------------------------------------
  // Evaluation outside a send: submission, exposure and completion
  // -------------------------------------------------------------------------

  function operationOf(task, stage, { own, policy }, { view, asked, part, place }) {
    const told = object(own.operation), matrix = object(policy.contract?.activationPredicates?.d04OutputMatrix), folder = place.checkout.resource;
    const common = { judge: false, destination: null, performs: [], ...pick(told, OPERATION_KEYS), folder };
    if (stage === "submission") return { output: matrix[view.role]?.normalOutputs?.[0], ...common, id: view.intent, actor: view.actor, role: view.role,
      route: view.route, effects: [{ kind: "read" }] };
    const main = { output: "integration", ...common, actor: "main", role: "main", route: "main" };
    if (stage !== "exposure") return { ...main, id: [stage, task.id, ...(part === null ? [] : [part])].join("/"), effects: [{ kind: "read" }] };
    const current = array(own.destinations).find(item => item?.id === asked.destination)?.currentRevision;
    return { ...main, id: asked.id, destination: asked.destination, performs: ["P03"], effects: [{ kind: "read" }, { kind: "external", name: asked.name,
      target: asked.target, observedRevision: asked.observedRevision, currentRevision: current, irreversible: told.irreversible !== false }] };
  }

  function build(task, stage, source, observation, released, { view, asked, part, place, before }) {
    const { own, record, ledgers, authority, policy } = source, { resource, scope, kind } = place.checkout, isolated = kind === "isolated";
    const operation = operationOf(task, stage, source, { view, asked, part, place }), { actor, role, route, folder } = operation;
    const matrix = object(policy.contract?.activationPredicates?.d04OutputMatrix), chosen = authority.owner && role !== "neutral";
    const writes = view === null || view.targetMode !== "read-only";
    const effects = [{ kind: "read" }, ...(writes ? scope.map(name => ({ kind: "product_write", target: name === "." ? resource : `${resource}/${name}`,
      ...(isolated ? { isolated: true } : {}) })) : [])];
    const council = authority.roles !== null || chosen;
    const trusted = { ...pick(own, HOST_FACTS), request: { ...object(own.request), kind: "fresh" }, operation,
      roles: { workflow: council ? "council" : "neutral", declaration: council ? "populated" : "empty", assignments: [],
        selections: { ...selectionsOf(authority.roles, matrix), ...(chosen ? { [role]: "enabled_acp" } : {}) } },
      authority: { state: authority.state, evaluatedRevision: before.revision, currentRevision: authority.revision, ownerAssignments: [],
        grants: authority.state === "live" ? [{ actor, route, folder, effects }, ...array(released.grants)] : [] },
      ...(record ? { deliveries: record.attempts.map(({ id, state }) => ({ id, state })) } : {}),
      // Claims on a shared checkout need a host fact. An isolated copy has one holder.
      ...(own.custody === undefined && isolated ? { custody: { claims: [], dirty: [] } } : {}),
      ...(place.triggers ? { priorTriggers: place.triggers } : {}), ...releasesOf(released),
      policy: policy.policy,
      overlays: policy.effectivePolicy
        ? toObligationOverlay(policy.effectivePolicy, {
            matchedRuleIds: observation?.coverage === "complete"
              ? inspectCandidateWithPolicy({
                  candidate: {
                    digest: observation?.candidate?.id ?? observation?.digest ?? null,
                    changedPaths: array(observation?.changes).map(item => item?.path ?? item?.relativePath).filter(text),
                  },
                  policySnapshot: policy.effectivePolicy,
                  stage,
                  inspectionAvailable: true,
                }).matchedLocalRules.map(item => (item.projectRootKey ? `${item.projectRootKey}:${item.ruleId}` : item.ruleId))
              : null,
          })
        : policy.overlays,
      unsupported: array(policy.unsupported) };
    return { trusted, observation, declared: object(own.declared), record, ledgers, subjects: subjectsOf(observation, own.proposal),
      selection: own.selection, demand: own.demand, modes: policy.modes, authority };
  }

  const judge = (boundary, { trusted, observation, authority: _authority, ...facts }) =>
    evaluateHostBoundary({ ...facts, boundary, trusted: mergeHostFacts(trusted, observation), now: clock() });

  async function factsAt(task, stage, { view = null, asked = null, carry = null, duties = false, part = null, names } = {}) {
    const place = part === null ? task : task.sources.get(part);
    const started = epoch, before = authorityFor(task.id, view), options = { view, asked, part, place };
    const inputs = part === null ? await inputsFor(task, stage, names) : [];
    const look = items => observe(task, stage, ask(task.id, { stage, view, part, operation: asked }),
      { operation: asked, attemptId: view?.attemptId ?? null, place, inputs: items });
    let observation = await look(inputs);
    // A combined result that changed after its integration was recorded needs a new one.
    if (stage === "completion" && part === null && task.sources.size > 0 && !inputs.includes(null) && observation.candidate?.id !== task.integration?.candidate)
      observation = await look([...inputs, null]);
    const first = sources(task.id, stage, { ...options, observation }), context = contextOf(first, observation);
    if (duties || [...registry.values()].some(entry => entry.taskId === task.id && NEEDS_DUTIES.has(entry.type)))
      context.duties = judge(BOUNDARY[stage], build(task, stage, first, observation, {}, { ...options, before })).duties;
    const uses = usesFor(task, first.own, context, asked?.id ?? null, carry), answer = await decisions.factsFor(uses);
    // The last read follows the last await. A release bound to older facts is dropped.
    const last = sources(task.id, stage, { ...options, observation });
    const released = started === epoch && last.bound === first.bound ? answer : {};
    return { ...build(task, stage, last, observation, released, { ...options, before }), own: last.own, context, uses, released, epoch, inputs };
  }

  // Task state calls this for every transition and every read, so each input and part is read again.
  async function collect({ taskId, state, parts }) {
    const task = tasks.get(taskId);
    if (!task) return null;
    if (state === "open") return { subject: task.subject };
    if (state === "partially_verified") {
      const found = [];
      // An unknown name keeps its place without an observation, which holds the state.
      for (const name of array(parts)) found.push({ ...(task.sources.has(name) ? await factsAt(task, "completion", { part: name }) : {}), name });
      return { subject: task.subject, parts: found };
    }
    return { ...await factsAt(task, "completion"), subject: task.subject, parts: [] };
  }

  // -------------------------------------------------------------------------
  // Route hooks
  // -------------------------------------------------------------------------

  const hooks = {
    async refresh(view) {
      const task = tasks.get(view.parentTaskId);
      if (!task) return null;
      const started = epoch, own = ask(task.id, { stage: "dispatch", view });
      const observation = reliesOn(own) ? await observe(task, "dispatch", own, { attemptId: view.attemptId }) : null;
      const source = sources(task.id, "dispatch", { view, observation });
      const released = await decisions.factsFor(usesFor(task, source.own, contextOf(source, observation)));
      return { epoch: started, bound: source.bound, observation, released };
    },

    facts(view, snapshot) {
      const observation = snapshot?.observation ?? null, { own, bound } = sources(view.parentTaskId, "dispatch", { view, observation });
      const triggers = observation ? tasks.get(view.parentTaskId)?.triggers : null;
      // Observed effects belong to earlier work, so they are not effects of this send.
      return { ...pick(own, [...HOST_FACTS, "operation", "packetVersion", "declared"]),
        ...(observation ? pick(mergeHostFacts({}, observation), ["candidate", "inspection"]) : {}), ...(triggers ? { priorTriggers: triggers } : {}),
        ...releasesOf(snapshot && snapshot.epoch === epoch && snapshot.bound === bound ? snapshot.released : {}) };
    },

    lifecycle(view, snapshot) {
      const observation = snapshot?.observation ?? null, { own } = sources(view.parentTaskId, "dispatch", { view, observation });
      return { ...pick(own, LIFECYCLE), subjects: subjectsOf(observation, own.proposal) };
    },

    result: view => pick(ask(view.parentTaskId, { stage: "result", view }), ["spend", "judgment"]),

    /** The submission step. It labels the preserved result and never changes or discards it. */
    async observed({ view, attemptId }) {
      const task = tasks.get(view.parentTaskId);
      if (!task || ["STEER", "EP09"].includes(view.route)) return null;
      let label = { state: "held", codes: ["council_submission_unavailable"], notices: [], candidate: null };
      try {
        // Nothing shows which checkout the agent wrote to, so every open one is inspected.
        const looks = [];
        for (const part of [null, ...task.sources.keys()]) {
          const facts = await factsAt(task, "submission", { view, part });
          looks.push({ part, facts, found: judge(BOUNDARY.submission, facts), candidate: facts.observation.candidate?.id ?? null });
        }
        const [{ facts: { observation }, candidate }, ...others] = looks;
        if (observation.candidate) task.inputs = [observation];
        label = { state: looks.every(({ facts, found }) => favorable(found) && facts.epoch === epoch) ? "submitted" : "held",
          codes: unique(looks.flatMap(({ found }) => codesOf(found))), notices: unique(looks.flatMap(({ found }) => array(found.notices))), candidate,
          ...(others.length ? { inputs: others.map(look => ({ name: look.part, candidate: look.candidate })) } : {}) };
      } catch { /* an observation that cannot finish leaves the label held */ }
      task.submissions.push({ attemptId, ...label });
      return label;
    },
  };

  // -------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------

  const guard = work => async params => {
    try { return await work(object(params)); } catch { return failure("council_check_failed"); }
  };
  const onTask = work => guard(params => {
    const task = tasks.get(params.taskId);
    return task ? work(task, params) : failure("council_task_not_open");
  });
  const onDecision = work => guard(params => {
    const entry = registry.get(params.decisionId);
    return entry ? work(entry, params) : failure("council_decision_unknown");
  });
  const settle = (decisionId, operationId, outcome, evidenceRef) =>
    decisions.settle({ decisionId, operationId, revision: registry.get(decisionId).revision, outcome, evidenceRef });

  /** A checkout with the baseline read from it now. The baseline counts only before the task's first attempt. */
  async function placeOf(taskId, checkout) {
    const { root, resource, kind, scope, ignoredPrefixes } = object(checkout);
    if (![root, resource].every(text) || !["isolated", "shared"].includes(kind) || !array(scope).length || !scope.every(text)) return null;
    const untouched = () => store.read({ recordId: taskId }).record?.attempts?.length === 0, first = untouched();
    const baseline = await captureBaseline(root, { ignoredPrefixes: array(ignoredPrefixes) });
    return { checkout: Object.freeze({ root, resource, kind, scope: [...scope] }), baseline, baselineFirst: first && untouched(), triggers: null };
  }

  hooks.openTask = guard(async ({ taskId, subject, checkout }) => {
    const place = [taskId, subject].every(text) ? await placeOf(taskId, checkout) : null;
    if (!place) return failure("council_request_invalid");
    if (tasks.has(taskId)) return failure("council_task_already_open");
    // `sources` are the separate input checkouts. `integration` is the last combination that was observed without a hold.
    const task = { id: taskId, subject, ...place, inputs: [], submissions: [], sources: new Map(), integration: null };
    tasks.set(taskId, task);
    const opened = await states.transition(taskId, 0, { state: "open" });
    if (!opened.ok) tasks.delete(taskId);
    return opened;
  });

  hooks.readTask = onTask(async task => ({ ok: true, task: await states.read(task.id), submissions: structuredClone(task.submissions) }));
  /** Opens a separate checkout whose work will be combined into the task's own. It is also a part that can be verified alone. */
  const openInput = onTask(async (task, { name, checkout }) => {
    const place = text(name) ? await placeOf(task.id, checkout) : null;
    if (!place) return failure("council_request_invalid");
    if (task.sources.has(name) || [task, ...task.sources.values()].some(other => other.baseline.rootIdentity === place.baseline.rootIdentity
      || other.checkout.resource === place.checkout.resource)) return failure("council_input_not_separate");
    task.sources.set(name, place);
    return { ok: true };
  });

  /**
   * B09. Main has already combined the work, by any means. This reads the result and every input, and
   * neither runs nor blocks a merge. It records no task state: "observed" only lets B11 be evaluated.
   */
  const integrate = onTask(async (task, { excluded }) => {
    const left = new Set(array(excluded)), names = [...task.sources.keys()].filter(name => !left.has(name));
    if (!names.length || ![...left].every(name => task.sources.has(name))) return failure("council_request_invalid");
    // The earlier answer ends here, so a failure below leaves every favorable state withheld.
    task.integration = null;
    const facts = await factsAt(task, "integration", { names }), found = judge(BOUNDARY.integration, facts), { observation, inputs } = facts;
    const combined = new Set(observation.changes.map(item => item.pathDigest));
    const gaps = [...(inputs.some(input => input.coverage !== "complete") ? ["integration:input_incomplete"] : []),
      ...(inputs.some(input => input.changes.some(item => !item.ignored && !combined.has(item.pathDigest))) ? ["integration:input_not_combined"] : []),
      ...(task.sources.size !== names.length + left.size ? ["integration:input_undecided"] : [])];
    const held = !favorable(found) || gaps.length > 0 || facts.epoch !== epoch, candidate = observation.candidate?.id ?? null;
    if (!held) task.integration = { candidate, inputs: new Map(names.map((name, index) => [name, inputs[index].candidate.id])), excluded: left };
    return { ok: !held, ...(held ? { code: "council_integration_held" } : {}), state: held ? "held" : "observed", mediated: false,
      codes: unique([...codesOf(found), ...gaps]), notices: array(found.notices), candidate,
      inputs: names.map((name, index) => ({ name, candidate: inputs[index].candidate?.id ?? null, coverage: inputs[index].coverage })),
      invalidations: [...observation.invalidations], integrationOnly: [...observation.integrationOnly],
      integrationOnlyChanges: [...observation.integrationOnlyChanges] };
  });

  hooks.transition = onTask((task, { expectedRevision, state, remaining, parts }) => {
    // An input that was not asked for is always listed as unfinished.
    const listed = array(remaining).filter(text);
    const rest = state === "partially_verified" && listed.length ? [...task.sources.keys()].filter(name => !array(parts).includes(name)) : [];
    return states.transition(task.id, expectedRevision, { state, parts, remaining: unique([...listed, ...rest]) });
  });
  hooks.observeCandidate = onTask(async task => ({ ok: true,
    observation: observationRecord(await observe(task, "submission", ask(task.id, { stage: "submission" }))) }));

  const exposureOf = value => {
    const asked = pick(object(value), ["id", "destination", "name", "target", "observedRevision"]);
    return Object.keys(asked).length === 5 && Object.values(asked).every(text) ? asked : null;
  };

  hooks.prepareDecision = onTask(async (task, { type, fields, disclosed, proposedReason, operation }) => {
    const asked = type === "operation_authority" ? exposureOf(operation) : null;
    if (type === "operation_authority" && !asked) return failure("council_request_invalid");
    const { evidence: _evidence, ...given } = object(fields), entry = { taskId: task.id, type, given, operation: asked, revision: null };
    const { own, context } = await factsAt(task, asked ? "exposure" : "completion", { asked, duties: NEEDS_DUTIES.has(type) });
    const prepared = await decisions.prepare({ type, taskId: task.id, fields: fieldsOf(entry, task, own, context.observation), disclosed, proposedReason }, context);
    if (prepared.ok) registry.set(prepared.decision.decisionId, { ...entry, revision: prepared.decision.revision });
    return prepared;
  });
  if (typeof capture.posting === "function") hooks.recordPosting = onDecision((_entry, { decisionId, version }) =>
    decisions.posted({ decisionId, version, posting: capture.posting({ decisionId, version }) }));
  if (typeof capture.origin === "function") hooks.redeemDecision = onDecision((_entry, { decisionId, version }) =>
    decisions.redeem({ decisionId, version, origin: capture.origin({ decisionId, version }) }));
  hooks.withdrawDecision = onDecision(async (entry, { decisionId, reportedBy }) => {
    epoch += 1;
    const withdrawn = await decisions.withdraw({ decisionId, reportedBy });
    if (withdrawn.ok) entry.revision = withdrawn.decision.revision;
    return withdrawn;
  });

  /** Writes a critique decision's events to the attempt record. A direction is consumed first. */
  hooks.applyDecision = onDecision(async (entry, { decisionId }) => {
    const task = tasks.get(entry.taskId);
    if (!RECORDED.has(entry.type)) return failure("council_request_invalid");
    const { own, context } = await factsAt(task, "completion"), operationId = `apply/${decisionId}`, once = SINGLE_USE.has(entry.type);
    const use = { decisionId, taskId: task.id, fields: fieldsOf(entry, task, own), context }, checked = await decisions.check(use);
    if (!checked.ok) return checked;
    let events;
    if (once) {
      const taken = await decisions.consume({ ...use, operationId, revision: checked.decision.revision });
      if (!taken.ok) return taken;
      entry.revision = taken.decision.revision;
      events = array(taken.release.recordEvents);
    } else events = (await decisions.factsFor([use])).recordEvents;
    epoch += 1;
    let applied = 0, reason = null;
    for (const event of events) {
      const done = store.recordEvent({ recordId: task.id, event });
      if (!done.ok) { reason = done.reason; break; }
      applied += 1;
    }
    const complete = events.length > 0 && applied === events.length;
    // A partly written direction stays consumed, because repeating it could apply an event twice.
    if (once && (complete || applied === 0)) await settle(decisionId, operationId, complete ? "applied" : "not_applied", complete ? "attempt_record" : "attempt_record_refused");
    return complete ? { ok: true, applied } : failure("council_record_refused", { reason, applied });
  });

  if (typeof capture.costReport === "function") hooks.reportCost = onTask((task, params) => {
    const { reportId, total, covers, named, proven, shares } = object(capture.costReport(params));
    return shares !== undefined ? store.itemizeCost({ reportId, shares })
      : store.recordCost({ reportId, total, named, proven: proven === true, covers: array(covers).map(attemptId => ({ recordId: task.id, attemptId })) });
  });

  /**
   * The isolated consumer of operation authority. `commit` runs at most once, after the decision is
   * consumed and every fact is read again. It answers { applied, evidenceRef }. Anything else is uncertain.
   */
  const exposeWork = async (task, { operation, commit, target }) => {
    const asked = exposureOf(operation);
    if (mode !== "enforce") return failure("council_boundary_unsupported", { boundary: "expose" });
    if (!asked || typeof commit !== "function") return failure("council_request_invalid");
    const held = (found, facts) => failure("council_exposure_held", { codes: codesOf(found), held: array(facts.released.held) });
    const first = await factsAt(task, "exposure", { asked }), found = judge(BOUNDARY.exposure, first);
    const [single] = array(first.released.mustConsume);
    if (!favorable(found) || !single || first.epoch !== epoch) return held(found, first);
    const taken = await decisions.consume({ ...first.uses.find(use => use.decisionId === single.decisionId), operationId: asked.id, revision: single.revision });
    if (!taken.ok) return taken;
    registry.get(single.decisionId).revision = taken.decision.revision;

    let facts = null, again = null;
    try {
      facts = await factsAt(task, "exposure", { asked, carry: { decisionId: single.decisionId, operationId: asked.id, revision: taken.decision.revision } });
      again = judge(BOUNDARY.exposure, facts);
    } catch { /* a failed recheck is refused below */ }
    const { state, revision } = authorityFor(task.id, null);
    if (!again || !favorable(again) || facts.epoch !== epoch || state !== "live" || revision !== facts.authority.revision) {
      await settle(single.decisionId, asked.id, "not_applied", "host_recheck_refused");
      return again ? held(again, facts) : failure("council_check_failed");
    }
    // When Phase 4 is active, missing/malformed custody refuses the protected operation
    // and settles the consumed decision without invoking commit() (Plan Criterion #1 / Design-04 §13 #1).
    if (p4) {
      if (!target || typeof target !== "object" || !target.claimId || !target.resource ||
          !Number.isSafeInteger(target.token) || target.token < 1) {
        const settled = await settle(single.decisionId, asked.id, "not_applied", "phase4_custody_missing");
        return failure("council_custody_missing", { settled: settled.ok, code: "council_custody_missing" });
      }
      const mut = await p4.executeMediatedMutation({
        effectId: `eff-${asked.id}`,
        claimId: target.claimId,
        token: target.token,
        holder: target.holder,
        attemptId: target.attemptId,
        grantId: target.grantId,
        taskId: task.id,
        resource: target.resource,
        previousCanonical: target.previousCanonical ?? null,
        expectedVersion: target.expectedVersion,
        readVersion: target.readVersion ?? null,
        supportsConditionalMutation: target.supportsConditionalMutation !== false,
        mutate: async () => object(await commit()),
        readback: target.readback ?? null,
        decisionId: single.decisionId,
      });
      if (!mut.ok) {
        const ref = mut.result?.evidenceRef ?? mut.code ?? "phase4_mutation_held";
        await settle(single.decisionId, asked.id, mut.outcome === "rejected_stale" || mut.outcome === "not_performed" ? "not_applied" : "uncertain", ref);
        return { ok: false, code: mut.code ?? "council_effect_uncertain", outcome: mut.outcome, phase4: mut };
      }
      const evidenceRef = mut.result?.evidenceRef ?? `phase4-${asked.id}`;
      const settled = await settle(single.decisionId, asked.id, "applied", evidenceRef);
      return { ok: true, settled: settled.ok, phase4: mut };
    }
    // No await separates the last check from this call.
    let outcome = null;
    try { outcome = object(await commit()); } catch { /* the effect is uncertain */ }
    if (typeof outcome?.applied !== "boolean" || !text(outcome.evidenceRef)) return failure("council_effect_uncertain");
    const settled = await settle(single.decisionId, asked.id, outcome.applied ? "applied" : "not_applied", outcome.evidenceRef);
    return { ok: outcome.applied, ...(outcome.applied ? {} : { code: "council_effect_not_applied" }), settled: settled.ok };
  };
  hooks.expose = onTask(exposeWork);

  // EP16 is the isolated integration/exposure consumer: controlled
  // qualification only, never ordinary live sampling. It reaches the same
  // mediated exposure path as every other consumer, so it cannot bypass the
  // admission, custody or single-use checks, and it stays unsupported unless
  // the caller names the isolated qualification explicitly.
  const exposeIsolated = guard(async ({ taskId, isolated, operation, commit, target }) => {
    const marker = object(isolated);
    if (marker.qualification !== true || marker.consumer !== "EP16") return failure("council_ep16_not_isolated");
    if (mode !== "enforce") return failure("council_boundary_unsupported", { boundary: "expose" });
    const task = tasks.get(taskId);
    if (!task) return failure("council_task_not_open");
    return exposeWork(task, { operation, commit, target });
  });

  const routes = createCouncilRoutes({ ...base, hooks, phase4: p4 }), controls = Object.freeze({ ...routes.controls, openInput, integrate });
  return Object.freeze({
    routes: Object.freeze({ ...routes, controls, connect(reader) { host = reader; routes.connect(reader); } }),
    controls,
    submissions: taskId => structuredClone(tasks.get(taskId)?.submissions ?? []),
    phase4: p4,
    observation,
    flush: async () => { await routes.flush(); await observation?.flush?.(); },
    capabilities: taskCapabilities,
    admission: Object.freeze({ evaluate: (boundary, facts) => judge(boundary, object(facts)) }),
    migration,
    exposeIsolated,
  });
}
