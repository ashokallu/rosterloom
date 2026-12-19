// The only writer of authoritative task state. Each revision is a new file, so a lost race
// cannot overwrite a newer state, and earlier revisions stay readable.
import path from 'node:path';
import { coverageOf } from './council-judgment.mjs';
import { digestOf, isHostObservation, mergeHostFacts, observationRecord } from './host-candidate-observation.mjs';
import { evaluateHostBoundary } from './host-council-admission.mjs';
import { amendAcceptance, createRevisionLog } from './host-owner-decisions.mjs';

export const TASK_STATES = Object.freeze(['open', 'held', 'partially_verified', 'verified', 'owner_accepted', 'cancelled']);
const FAVORABLE = new Set(['partially_verified', 'verified', 'owner_accepted']);
// S01.b binds to a proposal, so the evaluator checks it against that subject.
const REVIEW_DUTIES = ['P01.c', 'P02.c', 'P03.c', 'P04.b', 'P05.b', 'P06.a'];
const QUALIFIERS = {
  without_independent_review: 'without independent review',
  with_open_findings: 'with open findings',
  with_recorded_local_exception: 'with recorded local exception',
};

const CANDIDATE_RECORDS = ['evidence', 'judgment', 'approval', 'dismissal', 'exception'];
const DEPENDENTS = null; // Every kind is affected unless the item shows it does not depend on the change.
const INVALIDATES = {
  'I-CAND': CANDIDATE_RECORDS,
  'I-INT': CANDIDATE_RECORDS,
  'I-AUTH': ['admission', 'approval'],
  'I-POL': ['obligation', 'acceptance'],
  'I-FACT': DEPENDENTS,
  'I-DES': DEPENDENTS,
  'I-OBJ': DEPENDENTS,
  'I-RES': ['readiness', 'freshness'],
};
export const INVALIDATION_CODES = Object.freeze(Object.keys(INVALIDATES));

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim() !== '';
const unique = values => [...new Set(values)].sort();
const live = (item, now) => item?.invalidated !== true && (item?.expiresAt === undefined || Number.isFinite(item.expiresAt) && now < item.expiresAt);

/**
 * Marks affected records stale and never deletes one. An item escapes only on recorded proof:
 * `independentOf` lists this change, `dependsOn` is a list without it, or (I-AUTH) its
 * operation is outside the affected ones. Unproven independence means affected.
 */
export function markInvalidated(items, change) {
  const { code, id, operations } = object(change);
  if (!INVALIDATION_CODES.includes(code) || !text(id)) throw new TypeError('an invalidation needs a known code and a change ID');
  const kinds = INVALIDATES[code];
  return list(items).map(item => {
    const entry = object(item);
    const unaffected = kinds !== DEPENDENTS && text(entry.kind) && !kinds.includes(entry.kind)
      || list(entry.independentOf).includes(id)
      || kinds === DEPENDENTS && Array.isArray(entry.dependsOn) && !entry.dependsOn.includes(id)
      || code === 'I-AUTH' && Array.isArray(operations) && text(entry.operation) && !operations.includes(entry.operation);
    return unaffected ? item : { ...entry, stale: true, staleBy: [...list(entry.staleBy), { code, id }] };
  });
}

function openFindingCodes({ record, subjects, observation }) {
  if (record === null) return [];
  const identities = new Map(list(subjects).filter(row => row?.id === observation.candidate?.id && (row.proposal ?? null) === null)
    .map(row => [digestOf(row.identity), row.identity]));
  if (!isObject(record) || identities.size !== 1) return ['V01.a:uncertain'];
  const [candidate] = identities.values();
  try {
    return REVIEW_DUTIES.filter(subObligationId => coverageOf({ record, candidate, duty: { subObligationId } }).openFindings.length > 0)
      .map(sub => `${sub}:conflict`);
  } catch { return ['V01.a:uncertain']; }
}

// Delivery and custody must be settled both when a state is recorded and when it is read.
function unsettled(trusted) {
  const { deliveries, custody } = object(trusted), claims = custody?.claims;
  return [...(Array.isArray(deliveries) && deliveries.every(item => item?.state === 'settled') ? [] : ['G04.a:uncertain']),
    ...(Array.isArray(claims) && claims.every(item => text(item?.state) && item.state !== 'uncertain') ? [] : ['S02.a:uncertain'])];
}

function qualifiersOf(duties, trusted) {
  const accepted = duties.filter(duty => ['excepted', 'owner_resolved'].includes(duty.resolution));
  const reviewed = duties.some(duty => duty.requires === 'independent_judgment' && duty.resolution === 'satisfied');
  const found = accepted.flatMap(duty => {
    if (duty.subObligation !== 'P06.a') return [{ id: duty.qualifier }];
    const rule = duty.dutyId.split('/')[1];
    const fields = object(list(trusted?.exceptions).find(item => item?.contract === 'X2' && item.fields?.localObligation === rule)?.fields);
    return [{ id: duty.qualifier, obligation: duty.dutyId, authority: fields.decidingAuthority ?? null, scope: fields.destination ?? null },
      ...(duty.requires === 'independent_judgment' && !reviewed ? [{ id: 'without_independent_review' }] : [])];
  }).map(item => ({ ...item, label: QUALIFIERS[item.id] ?? 'with an unnamed exception' }));
  return { accepted: accepted.map(duty => duty.dutyId), qualifiers: [...new Map(found.map(item => [digestOf(item), item])).values()] };
}

// The evaluator's contract decision is `result`. `applied` only says what current modes
// impose, so an "allow" there never establishes a state.
async function assess(facts, subject, now) {
  const { observation, trusted, subjects } = facts;
  const evaluate = async record => {
    try {
      const found = await evaluateHostBoundary({ boundary: 'B11', trusted: mergeHostFacts(trusted, observation), declared: object(facts.declared),
        record, subjects: list(subjects), ledgers: facts.ledgers, selection: facts.selection, modes: facts.modes, safeguards: facts.safeguards, now });
      return isObject(found) && Array.isArray(found.duties) && isObject(found.applied) ? found : null;
    } catch { return null; } // An evaluator that cannot run holds below.
  };
  let evaluation = await evaluate(facts.record), findings = openFindingCodes(facts), amended = [];
  // The owner may narrow the claim after a review no rule required. The evaluator judges the rest again.
  if (evaluation && isObject(facts.record) && (findings.length || evaluation.result !== 'allow')) {
    const view = amendAcceptance({ record: facts.record, decisions: trusted?.ownerDecisions, duties: evaluation.duties, candidate: observation.candidate?.id });
    if (view.accepted.length) {
      amended = view.accepted;
      evaluation = await evaluate(view.record);
      findings = openFindingCodes({ ...facts, record: view.record });
    }
  }
  const blocking = [...unsettled(trusted), ...findings];
  if (observation.subject !== subject) blocking.push('task:subject_changed');
  if (observation.candidate === null || observation.coverage !== 'complete' || observation.scope !== 'integrated') blocking.push('G06.b:missing');
  if (!evaluation)
    return { blocking: unique([...blocking, 'evaluator:unavailable']), accepted: [], qualifiers: [], explanation: null };
  if (evaluation.result !== 'allow') blocking.push(...(list(evaluation.reasonCodes).length ? evaluation.reasonCodes : ['evaluator:not_evaluable']));
  if (evaluation.applied.result !== 'allow') blocking.push(...(list(evaluation.applied.codes).length ? evaluation.applied.codes : ['safeguard:unidentified']));
  if (evaluation.advisory === true || evaluation.simulated === true) blocking.push('evaluator:advisory');
  if (evaluation.candidate !== (observation.candidate?.id ?? null)) blocking.push('evaluator:candidate_mismatch');
  const { accepted, qualifiers } = qualifiersOf(evaluation.duties, trusted);
  return { blocking: unique(blocking), accepted: amended.length ? [...accepted, 'V01.a'] : accepted,
    qualifiers: [...qualifiers, ...amended.map(({ claim }) => ({ id: 'with_open_findings', label: QUALIFIERS.with_open_findings, claim }))],
    explanation: { primaryCode: evaluation.primaryCode ?? null, releasePath: evaluation.releasePath ?? null, unaffectedWork: evaluation.unaffectedWork ?? null } };
}

function decisionDigests({ trusted, observation }, now) {
  const { exceptions, dismissals, ownerDecisions } = object(trusted), id = observation.candidate?.id;
  const bound = [...list(exceptions), ...list(dismissals)].filter(item => (item?.candidate ?? item?.fields?.exactCandidate ?? id) === id);
  return unique([...bound, ...list(ownerDecisions)].filter(item => live(item, now)).map(digestOf));
}

// Ledger and record revisions are left out on purpose: a late cost must not reopen a task.
function reliedOn(facts, now) {
  const { observation, record } = facts, trusted = object(facts.trusted), id = observation.candidate?.id ?? null;
  const { judgments, findings, contributions, repairs } = object(record);
  return { candidate: id, inspection: observation.digest,
    policy: digestOf([trusted.policy ?? null, trusted.overlays ?? null]),
    objective: digestOf(trusted.request?.objective ?? null),
    design: digestOf([trusted.planning?.version ?? null, trusted.planning?.acceptedVersion ?? null]),
    facts: digestOf([unique(list(trusted.assessments).filter(item => item?.candidate === id).map(digestOf)), trusted.disputes ?? null,
      judgments ?? null, findings ?? null, contributions ?? null, repairs ?? null]),
    decisions: decisionDigests(facts, now) };
}

function staleCodes(relied, facts, now) {
  const { observation, trusted } = facts, current = reliedOn(facts, now), codes = unsettled(trusted);
  if (current.candidate === null) codes.push('G06.b:missing');
  else if (current.candidate !== relied.candidate) codes.push(observation.invalidations[0] ?? 'I-CAND');
  else {
    if (current.inspection !== relied.inspection) codes.push(observation.coverage === 'complete' ? 'I-FACT' : 'G06.b:missing');
    if (current.facts !== relied.facts) codes.push('I-FACT');
    if (!relied.decisions.every(item => current.decisions.includes(item))) codes.push('I-AUTH');
  }
  for (const [key, code] of [['policy', 'I-POL'], ['objective', 'I-OBJ'], ['design', 'I-DES']]) if (current[key] !== relied[key]) codes.push(code);
  if (trusted?.authority?.state === 'revoked') codes.push('I-AUTH');
  return unique(codes);
}

function outstandingEffects({ trusted, observation }) {
  const short = item => digestOf(item ?? null).slice(0, 16);
  return { deliveries: trusted.deliveries.filter(item => item?.state !== 'settled').map(item => short(item?.id)),
    claims: trusted.custody.claims.filter(item => ['held', 'uncertain'].includes(item?.state)).map(item => short(item?.resource)),
    changes: isHostObservation(observation) && observation.coverage !== 'unavailable' ? observation.changes.length : 'not_observed',
    externalEffects: isHostObservation(observation) ? observation.effects.filter(item => item.kind === 'external').length : 'not_observed' };
}

/**
 * root     an existing private directory for state records.
 * collect  async ({ taskId, state, parts }) => host facts read now. `parts` are the names asked for, or
 *          the recorded ones on a read: { subject, observation, trusted, declared?, record,
 *          subjects, ledgers?, selection?, modes?, safeguards?, parts? }. Observe with stage "completion".
 *          `record` is null when the host looked and no judgment record exists.
 * isolated true only in controlled tests. Otherwise no favorable state is recorded or shown.
 */
export function createCouncilTaskState({ root, collect, isolated = false, clock = Date.now } = {}) {
  if (!text(root) || !path.isAbsolute(root) || typeof collect !== 'function') throw new TypeError('task state needs an absolute root and a host fact reader');
  const qualification = isolated === true ? 'isolated_test' : 'not_qualified';
  const log = createRevisionLog(root);

  async function load(taskId) {
    const record = await log.load(taskId);
    if (record && !TASK_STATES.includes(record.state)) throw new Error('task state record is not intact');
    return record;
  }

  const save = (taskId, previous, fields, now) =>
    log.append(taskId, previous, { qualification, blocking: [], qualifiers: [], acceptedGaps: [], ...fields }, now);

  async function gather(taskId, state, parts) {
    try { const facts = await collect({ taskId, state, parts }); return isObject(facts) ? facts : null; } catch { return null; }
  }

  const hold = (blocking, current = null, explanation = null) =>
    ({ ok: false, hold: { blocking, explanation, revision: current?.revision ?? 0, recordedState: current?.state ?? null } });
  const publicState = record => {
    const { key: _key, relied: _relied, ...view } = record;
    return { ...view, recordedState: record.state, qualification, heldBecause: [] };
  };
  const shownHeld = (record, heldBecause) => ({ ...publicState(record), state: 'held', heldBecause });

  async function commit(taskId, current, fields, now) {
    const saved = await save(taskId, current, fields, now);
    return saved ? { ok: true, task: publicState(saved) } : hold(['record:revision_conflict'], current);
  }

  async function partialFields(facts, requested, now) {
    const parts = list(facts.parts).filter(isObject), remaining = list(requested.remaining).filter(text), blocking = [];
    if (!parts.length || new Set(parts.map(part => part.name)).size !== parts.length || !parts.every(part => text(part.name))) blocking.push('parts:not_named');
    if (!remaining.length) blocking.push('parts:remaining_not_listed');
    const relied = [], observations = [];
    for (const part of parts) {
      if (!isHostObservation(part.observation)) { blocking.push('G06.b:missing'); continue; }
      const result = await assess(part, facts.subject, now);
      blocking.push(...result.blocking, ...(result.accepted.length ? ['state:owner_acceptance_required'] : []));
      relied.push({ name: part.name, ...reliedOn(part, now) });
      observations.push({ name: part.name, ...observationRecord(part.observation) });
    }
    return blocking.length ? { blocking: unique(blocking) }
      : { fields: { state: 'partially_verified', parts: parts.map(part => part.name), remaining, relied, observations } };
  }

  async function favorableFields(state, facts, now) {
    if (!isHostObservation(facts.observation)) return { blocking: ['G06.b:missing'] };
    const { blocking, accepted, qualifiers, explanation } = await assess(facts, facts.subject, now);
    if (blocking.length) return { blocking, explanation };
    if (state === 'verified' && accepted.length) return { blocking: ['state:owner_acceptance_required'], explanation };
    if (state === 'owner_accepted' && !accepted.length) return { blocking: ['state:no_accepted_gap'], explanation };
    return { fields: { state, qualifiers, acceptedGaps: accepted, relied: [{ name: null, ...reliedOn(facts, now) }],
      observations: [{ name: null, ...observationRecord(facts.observation) }] } };
  }

  async function heldFields(facts, now) {
    const { blocking, explanation } = isHostObservation(facts.observation) ? await assess(facts, facts.subject, now)
      : { blocking: ['G06.b:missing'], explanation: null };
    return blocking.length ? { fields: { state: 'held', blocking, explanation } } : { blocking: ['state:nothing_blocks'] };
  }

  function cancelledFields(facts, now) {
    const stopped = list(facts.trusted?.ownerDecisions).some(item => item?.kind === 'task_cancellation' && item.subject === facts.subject
      && item.structured === true && item.automatic !== true && live(item, now));
    if (!stopped) return { blocking: ['state:owner_stop_missing'] };
    if (!Array.isArray(facts.trusted.deliveries) || !Array.isArray(facts.trusted.custody?.claims)) return { blocking: ['state:effects_not_listed'] };
    return { fields: { state: 'cancelled', outstanding: outstandingEffects(facts) } };
  }

  async function transition(taskId, expectedRevision, requested) {
    const request = object(requested), { state } = request;
    if (!text(taskId) || !TASK_STATES.includes(state)) return hold(['request:invalid']);
    let current;
    try { current = await load(taskId); } catch { return hold(['record:unreadable']); }
    if ((current?.revision ?? 0) !== expectedRevision) return hold(['record:revision_conflict'], current);
    if (current?.state === 'cancelled') return hold(['record:cancelled'], current);
    if (!current && state !== 'open') return hold(['record:not_open']);
    if (FAVORABLE.has(state) && isolated !== true) return hold(['state:not_qualified'], current);
    const facts = await gather(taskId, state, request.parts), now = clock();
    if (!text(facts?.subject)) return hold(['task:subject_not_established'], current);
    const subject = digestOf(facts.subject);
    if (current && current.subject !== subject) return hold(['task:subject_changed'], current);
    const outcome = state === 'open' ? { fields: { state } }
      : state === 'cancelled' ? cancelledFields(facts, now)
        : state === 'held' ? await heldFields(facts, now)
          : state === 'partially_verified' ? await partialFields(facts, request, now)
            : await favorableFields(state, facts, now);
    return outcome.fields ? commit(taskId, current, { ...outcome.fields, subject }, now) : hold(outcome.blocking, current, outcome.explanation ?? null);
  }

  /** Records a known material change. Reads would show it anyway; this makes it durable. */
  async function invalidate(taskId, expectedRevision, change) {
    const { code, id } = object(change);
    if (!text(taskId) || !INVALIDATION_CODES.includes(code) || !text(id)) return hold(['request:invalid']);
    let current;
    try { current = await load(taskId); } catch { return hold(['record:unreadable']); }
    if (!current || current.revision !== expectedRevision) return hold(['record:revision_conflict'], current);
    if (!FAVORABLE.has(current.state)) return { ok: true, task: publicState(current) };
    return commit(taskId, current, { state: 'held', subject: current.subject, blocking: [code], invalidatedBy: { code, change: digestOf(id) } }, clock());
  }

  /** Returns null when no task exists. A favorable state is shown only while everything it relied on still holds. */
  async function read(taskId) {
    let current;
    try { current = await load(taskId); } catch {
      return { state: 'held', recordedState: null, revision: null, qualification, blocking: [], qualifiers: [], heldBecause: ['record:unreadable'] };
    }
    if (!current) return null;
    if (!FAVORABLE.has(current.state)) return publicState(current);
    if (isolated !== true || current.qualification !== 'isolated_test') return shownHeld(current, ['state:not_qualified']);
    const facts = await gather(taskId, current.state, current.parts), now = clock();
    if (!text(facts?.subject) || digestOf(facts.subject) !== current.subject) return shownHeld(current, ['task:subject_not_established']);
    const codes = current.relied.flatMap(relied => {
      const scope = relied.name === null ? facts : list(facts.parts).find(part => part?.name === relied.name);
      return isHostObservation(scope?.observation) ? staleCodes(relied, scope, now) : ['G06.b:missing'];
    });
    return codes.length ? shownHeld(current, unique(codes)) : publicState(current);
  }

  return Object.freeze({ transition, invalidate, read });
}
