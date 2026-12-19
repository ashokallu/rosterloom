// Owner decisions for Council duties: prepare a card, redeem one exact journal entry, use it,
// and end it. The evaluator still decides what a decision releases. Nothing here reads a saved
// setting, an automatic approval or the existing plan-approval cache.
//
// Outside isolated checks every type is unavailable: no desktop mechanism has been shown to
// record these cards end to end. Withdrawal always works, because it can only add a hold.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { coverageOf } from './council-judgment.mjs';
import { digestOf, isHostObservation } from './host-candidate-observation.mjs';
import { loadContract } from './host-council-policy.mjs';

const ROUND_LIMIT = 3;
const JOURNAL_BYTES = 1024 * 1024;
const FINISHED_ROUNDS = new Set(['complete', 'closed_incomplete', 'released']);
const FAVORABLE = new Set(['accept', 'approve']);
const DISPUTE_NEEDS = { 'P05.a': 'fact', 'P05.b': 'challenge', 'P05.c': 'intent' };
// DQ1 and DQ2 duties a ruling could only waive. The host's own facts make each one apply, and the
// design names another way out: establish sensitivity, choose another judge, finish or lawfully
// exempt planning, resolve the critique, narrow the claim, or change the repair premise.
const NO_RULING = new Set(['G02.a', 'G05.a', 'S01.a', 'S01.b', 'V01.a', 'V01.c']);
const BOUND = ['evidence', 'missingCoverage', 'acceptedScope'];
const DISCLOSED = ['reason', 'residualRisk', 'alternatives', 'availableVerification', 'containmentAndRecovery', 'invalidationConditions'];
const PROPOSAL = 'the proposal is the subject';

// `candidate: true` binds the host's observed candidate. A string says why none applies.
// `once` is consumed by one operation. `strict` accepts no "not applicable" answer.
const TYPES = {
  owner_intent: { label: 'Owner intent', candidate: 'the decision binds a question, not a product candidate',
    fields: ['disputeId', 'question', 'alternatives', 'outcome', 'objective', 'scope', 'evidenceVersion'],
    releases: 'P05.c, for the stated outcome', never: 'disputed facts or a required challenge' },
  classification: { label: 'One duty does not apply', candidate: true, strict: true, fields: ['subObligation', 'subject'],
    releases: 'the one named duty, for the exact named subject', never: 'any other duty or subject, or a duty that genuinely applies' },
  proposal_acceptance: { label: 'Proposal acceptance', candidate: PROPOSAL, fields: ['proposal', 'base', 'openFindings'],
    releases: 'S01.c, for this exact version', never: 'critique, open findings or any protected rule' },
  critique_direction: { label: 'Critique direction', candidate: PROPOSAL, once: true, fields: ['proposal', 'action'],
    releases: 'the one named action', never: 'S01.b, any finding or another action' },
  critique_resolution: { label: 'Critique resolution with open findings', candidate: PROPOSAL, fields: ['proposal', 'base', 'openFindings'],
    releases: 'S01.b, with its findings still open', never: 'S01.c or any protected rule' },
  missing_review_exception: { label: 'Missing review exception', candidate: true, strict: true, fields: ['subObligation', 'operation', 'destination'],
    releases: 'P01.c only, because the review is missing', never: 'an unfavorable review, an open finding or a missing inspection' },
  operation_authority: { label: 'Operation authority', candidate: true, strict: true, once: true,
    fields: ['operation', 'actor', 'route', 'folder', 'effect', 'target', 'destination'],
    releases: 'P03.a and matching authority, for this one operation', never: 'another effect, such as install, restart or publish after a build' },
  amended_acceptance: { label: 'Amended acceptance', candidate: true, fields: ['artifact', 'findings', 'judgments', 'claim'],
    releases: 'the narrower claim, after a review no rule required', never: 'protected duties or required reviews' },
  review_direction: { label: 'Review direction', candidate: 'the judged artifact is named separately',
    fields: ['findingId', 'artifact', 'reexamination'],
    releases: 'another eligible judge to re-examine the finding', never: 'the finding itself' },
  // Not one of the design's release types. It records the owner stop that `cancelled` needs.
  task_cancellation: { label: 'Task cancellation', candidate: 'the whole task is the subject', fields: ['subject'],
    releases: 'no duty; it lets the task be recorded as cancelled', never: 'uncertain effects, which stay listed' },
};
export const DECISION_TYPES = Object.freeze([...Object.keys(TYPES), 'local_exception']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim() !== '';
const unique = values => [...new Set(values)].sort();
const plain = value => JSON.parse(JSON.stringify(value));
const same = (a, b) => digestOf(a) === digestOf(b);
const sha256 = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const hold = (reasons, extra = {}) => ({ ok: false, reasons: unique(reasons), ...extra });

// ---------------------------------------------------------------------------
// Revision log, shared with the task state
// ---------------------------------------------------------------------------

/** One file per revision under an existing private root. A lost race returns null and changes nothing. */
export function createRevisionLog(root) {
  if (!text(root) || !path.isAbsolute(root)) throw new TypeError('a revision log needs an absolute root');
  const folder = key => path.join(root, digestOf(key));
  const fileName = revision => `${String(revision).padStart(8, '0')}.json`;

  async function load(key) {
    let names;
    try { names = await readdir(folder(key)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const revisions = names.filter(name => /^\d{8}\.json$/u.test(name)).map(name => Number(name.slice(0, 8))).sort((a, b) => a - b);
    if (!revisions.length) return null;
    const revision = revisions.at(-1);
    const { digest, ...body } = JSON.parse(await readFile(path.join(folder(key), fileName(revision)), 'utf8'));
    if (revisions.length !== revision || body.revision !== revision || body.key !== digestOf(key) || digest !== digestOf(body))
      throw new Error('revision log is not intact');
    return { ...body, digest };
  }

  // The hard link fails if this revision already exists, so exactly one writer wins.
  async function append(key, previous, fields, now) {
    const directory = folder(key), revision = (previous?.revision ?? 0) + 1;
    const body = plain({ ...fields, schema: 1, key: digestOf(key), revision, previous: previous?.digest ?? null, at: new Date(now).toISOString() });
    const saved = { ...body, digest: digestOf(body) }, temporary = path.join(directory, `.${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try { await handle.writeFile(JSON.stringify(saved)); await handle.sync(); } finally { await handle.close(); }
      await link(temporary, path.join(directory, fileName(revision)));
    } catch (error) { if (error.code === 'EEXIST') return null; throw error; } finally { await unlink(temporary).catch(() => {}); }
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
    return saved;
  }

  return Object.freeze({ load, append });
}

// ---------------------------------------------------------------------------
// Decision journal
// ---------------------------------------------------------------------------

const assertPrivate = (info, directory) => {
  if (info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0
    || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || info.size > JOURNAL_BYTES)) throw new Error('unsafe decision state');
};

/** Reads every profile's journal under the same limits as plan approval. Any doubt makes all of it unreadable. */
export async function readDecisionJournal(codexHome) {
  try {
    const root = path.join(codexHome, 'structured-user-decisions'), records = [];
    assertPrivate(await lstat(root), true);
    const profiles = (await readdir(root)).filter(name => /^[a-f0-9]{64}$/u.test(name));
    if (profiles.length > 32) return { ok: false, reason: 'journal:unreadable' };
    for (const profile of profiles) {
      assertPrivate(await lstat(path.join(root, profile)), true);
      const handle = await open(path.join(root, profile, 'journal.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      let journal;
      try { assertPrivate(await handle.stat(), false); journal = JSON.parse(await handle.readFile('utf8')); } finally { await handle.close(); }
      if (journal?.schema_version !== 2 || !Array.isArray(journal.records) || journal.records.length > 320
        || !journal.records.every(item => isObject(item?.binding))) return { ok: false, reason: 'journal:unknown_schema' };
      records.push(...journal.records.map(({ binding, state }) => ({ profile, binding, state })));
    }
    return { ok: true, records };
  } catch { return { ok: false, reason: 'journal:unreadable' }; }
}

function entryProblem(records, decision, origin) {
  const version = String(decision.version);
  const found = records.filter(({ binding }) => binding.decision_id === decision.decisionId && binding.version === version
    || binding.thread_id === origin.threadId && binding.turn_id === origin.turnId && binding.call_id === origin.callId);
  if (found.length !== 1) return found.length ? 'journal:ambiguous' : 'journal:no_decision';
  const [{ profile, binding, state }] = found;
  const expected = { schema_version: 1, namespace: 'codex_app', tool: 'request_user_decision', mode: 'approval', decision_id: decision.decisionId,
    version, artifact_digest: decision.cardDigest, request_digest: origin.requestDigest, thread_id: origin.threadId, turn_id: origin.turnId,
    call_id: origin.callId, profile_id: origin.profileId, host_id: origin.hostId, auth_mode: origin.authMode, auth_revision: origin.authRevision };
  if (profile !== origin.profileId || Object.entries(expected).some(([key, value]) => binding[key] !== value)) return 'journal:binding_differs';
  if (state?.status !== 'resolved') return 'journal:unresolved';
  return state.disposition === 'approved' && JSON.stringify(state.answers) === '["Approve"]' ? null : 'journal:not_approved';
}

const originComplete = origin => ['threadId', 'turnId', 'callId', 'hostId', 'authMode'].every(key => text(origin[key]))
  && /^sha256:[a-f0-9]{64}$/u.test(origin.requestDigest) && /^[a-f0-9]{64}$/u.test(origin.profileId) && Number.isSafeInteger(origin.authRevision);

// ---------------------------------------------------------------------------
// What each type may lawfully do
// ---------------------------------------------------------------------------

const openRound = record => list(record.rounds).filter(round => !FINISHED_ROUNDS.has(round.state)).at(-1) ?? null;
const roundsUsed = record => Number.isSafeInteger(record.unresolvedUse) ? list(record.consumedOrdinals).length + record.unresolvedUse : null;

/**
 * The owner direction one requested action needs: "seat", "next_round", "settle" or "other".
 * Direction owed for a later round never blocks a seat in this one. `needs: "unknown"` holds.
 */
export function directionNeeded({ record, action } = {}) {
  if (['settle', 'other'].includes(action)) return { needs: null, round: null, rejections: [] };
  if (!isObject(record) || !['seat', 'next_round'].includes(action)) return { needs: 'unknown', round: null, rejections: [] };
  if (action === 'next_round') {
    const rejections = list(record.directions).filter(item => !text(item.decisionRef)).map(item => item.id).sort();
    return { needs: rejections.length ? 'authorize_next_ordinal' : null, round: list(record.rounds).at(-1)?.id ?? 'none', rejections };
  }
  const round = openRound(record);
  if (round?.state !== 'escalated') return { needs: null, round: round?.id ?? null, rejections: [] };
  return { needs: 'resume_cohort', round: round.id,
    rejections: list(record.judgments).filter(item => item.roundId === round.id && item.verdict === 'reject').map(item => item.id).sort() };
}

const dutyNames = value => [value].flat(2).filter(item => text(item) && /^[A-Z]\d{2}\.[a-z]/u.test(item));
const beyondClaim = names => names.some(name => !/^V01\.a(?::|$)/u.test(name));

/**
 * Applies amended acceptance to a view of the record. The record itself never changes, and the
 * evaluator judges the view. Refused when a required review exists, or when a named item bears on
 * any duty other than the claim. A judgment can be set aside only with all its material findings.
 */
export function amendAcceptance({ record, decisions, duties, candidate } = {}) {
  const judgments = list(record?.judgments), top = list(record?.findings), accepted = [], refused = [];
  const embedded = judgments.flatMap(judgment => list(judgment.findings).map(finding => ({ ...finding, duties: finding.duties ?? judgment.coverage })));
  const reviewRequired = !Array.isArray(duties)
    || duties.some(duty => duty.requires === 'independent_judgment' && duty.status !== 'not_applicable');
  const gone = { findings: new Set(), judgments: new Set() };
  for (const item of list(decisions)) {
    if (item?.kind !== 'amended_acceptance') continue;
    const findings = list(item.findings), named = list(item.judgments).map(id => judgments.find(judgment => judgment.id === id));
    const found = findings.map(id => [...top, ...embedded].filter(finding => text(id) && finding.id === id));
    const code = item.structured !== true || item.automatic === true || !text(item.claim) || !text(candidate) || item.subject !== candidate ? 'amendment:not_exact'
      : !findings.length && !named.length ? 'amendment:nothing_named'
        : named.includes(undefined) || found.some(matches => !matches.length) ? 'amendment:item_unknown'
          : reviewRequired ? 'amendment:review_required'
            : beyondClaim(dutyNames([found.flat().flatMap(finding => finding.duties ?? []), named.flatMap(judgment => [judgment.responsibility, judgment.coverage].flat())]))
              ? 'amendment:protected_duty'
              : named.some(judgment => list(judgment.findings).some(finding => finding.material !== false && !findings.includes(finding.id)))
                ? 'amendment:finding_not_named' : null;
    if (code) { refused.push({ decisionRef: item.decisionRef ?? null, code }); continue; }
    accepted.push({ decisionRef: item.decisionRef ?? null, claim: item.claim });
    findings.forEach(id => gone.findings.add(id));
    named.forEach(judgment => gone.judgments.add(judgment.id));
  }
  const keep = finding => !gone.findings.has(finding.id);
  return { accepted, refused, record: accepted.length ? { ...record, findings: top.filter(keep),
    judgments: judgments.filter(item => !gone.judgments.has(item.id)).map(item => ({ ...item, findings: list(item.findings).filter(keep) })) } : record };
}

// Each entry returns { refuse } or { derived }: facts the host adds to the bound subject itself.
const LAW = {
  // One duty on one subject the host recorded. `basis` is that exact record, shown on the card and
  // compared again at every use, so any change to it ends the ruling.
  classification({ subObligation, subject }, { observation, disputes, assessments, reliance }) {
    const duty = list(loadContract()?.subObligations).find(sub => sub.id === subObligation), rule = duty?.ruleId;
    if (!['DQ1', 'DQ2'].includes(duty?.disputeAuthority)) return { refuse: 'classification:not_for_the_owner' };
    if (NO_RULING.has(subObligation)) return { refuse: 'classification:unsupported_single_duty' };
    if (observation.coverage !== 'complete' || observation.uninspectedRules.includes(rule)) return { refuse: 'classification:observation_insufficient' };
    const named = items => list(items).filter(item => item?.id === subject), candidate = observation.candidate.id;
    const matches = observation.matches.filter(item => item.rule === rule);
    const judged = subObligation === 'P03.c' ? named(assessments).filter(item => item.subObligation === 'P03.c' && item.superseded !== true) : [];
    const found = rule === 'P05' ? named(disputes) : rule === 'G06' ? named(reliance?.evidence) : [...named(matches), ...judged];
    if (found.length !== 1) return { refuse: 'classification:subject_not_exact' };
    const [basis] = found;
    const [open, applies] = rule === 'P05' ? [list(basis.needs).includes(DISPUTE_NEEDS[subObligation]), basis.evidence === 'direct']
      : rule === 'G06' ? [text(basis.candidate) && basis.candidate !== candidate && basis.unaffectedByChange !== true, basis.unaffectedByChange !== undefined]
        : judged.length ? [basis.candidate === candidate && basis.disputed === true && !['owner', 'independent_judge'].includes(basis.settledBy), basis.adequate !== true]
          : [true, matches.some(item => item.evidence === 'direct')];
    if (!open) return { refuse: 'classification:duty_not_in_dispute' };
    if (applies) return { refuse: 'classification:duty_applies' };
    return judged.length && !text(basis.actor) ? { refuse: 'classification:accountability_missing' } : { derived: { basis } };
  },
  critique_direction({ action }, { record, proposalIdentity }) {
    if (!isObject(record) || !proposalIdentity) return { refuse: 'direction:record_not_established' };
    if (action === 'stop') return { derived: { round: openRound(record)?.id ?? 'none', rejections: [] } };
    const request = { resume_cohort: 'seat', authorize_next_ordinal: 'next_round' }[action];
    if (!request) return { refuse: 'direction:unknown_action' };
    const { needs, round, rejections } = directionNeeded({ record, action: request });
    if (needs !== action || !rejections.length) return { refuse: 'direction:not_needed' };
    if (action === 'authorize_next_ordinal') {
      const used = roundsUsed(record);
      if (used === null) return { refuse: 'direction:history_unknown' };
      return used >= ROUND_LIMIT ? { refuse: 'direction:round_limit' } : { derived: { round, rejections } };
    }
    const paused = openRound(record);
    // The judgment module would lift a stop instead, and that is a different decision.
    if (paused.closing) return { refuse: 'direction:round_closing' };
    return same(paused.subject, proposalIdentity) ? { derived: { round, rejections } } : { refuse: 'direction:subject_differs' };
  },
  critique_resolution(_fields, { record, proposalIdentity }) {
    if (!isObject(record) || !proposalIdentity) return { refuse: 'resolution:record_not_established' };
    const judged = list(record.judgments).filter(item => same(item.subjectIdentity ?? null, proposalIdentity));
    const rejections = judged.filter(item => item.verdict === 'reject').map(item => item.id).sort();
    const exhausted = judged.length > 0 && (roundsUsed(record) ?? 0) >= ROUND_LIMIT && !openRound(record);
    return rejections.length || exhausted ? { derived: { basis: rejections.length ? 'rejection' : 'exhausted', rejections } } : { refuse: 'resolution:critique_not_finished' };
  },
  missing_review_exception({ subObligation }, { observation, record, candidateIdentity }) {
    if (subObligation !== 'P01.c') return { refuse: 'exception:only_P01.c' };
    if (observation.coverage !== 'complete') return { refuse: 'exception:inspection_missing' };
    if (record === null) return {};
    if (!isObject(record) || !candidateIdentity) return { refuse: 'exception:record_not_established' };
    const judged = list(record.judgments).filter(item => same(item.subjectIdentity ?? null, candidateIdentity));
    const { openFindings } = coverageOf({ record, duty: { subObligationId: 'P01.c' }, candidate: candidateIdentity });
    return openFindings.length || judged.some(item => !FAVORABLE.has(item.verdict)) ? { refuse: 'exception:review_unfavorable' } : {};
  },
  operation_authority({ effect, target }) {
    return text(effect) && text(target) ? {} : { refuse: 'authority:one_exact_operation' };
  },
  amended_acceptance({ findings, judgments, claim }, { observation, record, duties }) {
    const candidate = observation.candidate.id;
    const { refused } = amendAcceptance({ record, duties, candidate,
      decisions: [{ kind: 'amended_acceptance', structured: true, subject: candidate, findings, judgments, claim }] });
    return refused.length ? { refuse: refused[0].code } : {};
  },
  review_direction({ findingId }, { record }) {
    const known = [...list(record?.findings), ...list(record?.judgments).flatMap(item => list(item.findings))];
    return known.some(item => item.id === findingId) ? {} : { refuse: 'review:finding_unknown' };
  },
};

const answered = (value, strict) => text(value) || typeof value === 'boolean' || Number.isFinite(value)
  || Array.isArray(value) && value.every(item => answered(item, strict))
  || isObject(value) && Object.keys(value).length > 0 && !(strict && Object.hasOwn(value, 'notApplicable')) && Object.values(value).every(item => answered(item, strict));

/** Builds the exact subject from host facts, or names everything that is missing or not allowed. */
function bind({ type, taskId, fields }, suppliedContext, now) {
  if (type === 'local_exception') return { refused: ['decision:local_exception_unavailable'] };
  if (!Object.hasOwn(TYPES, type) || !text(taskId)) return { refused: ['decision:unknown_type_or_task'] };
  const spec = TYPES[type], given = object(fields), context = object(suppliedContext), names = [...spec.fields, ...BOUND];
  const observation = isHostObservation(context.observation) ? context.observation : null, candidate = observation?.candidate;
  const refused = [...names.filter(name => !answered(given[name], spec.strict)).map(name => `missing:${name}`),
    ...Object.keys(given).filter(name => name !== 'expiresAt' && !names.includes(name)).map(name => `unknown:${name}`)];
  if (names.includes('proposal') && !['id', 'version', 'digest'].every(key => text(given.proposal?.[key]))) refused.push('missing:proposal');
  if (!text(context.policyVersion)) refused.push('missing:policyVersion');
  if (spec.candidate === true && !candidate) refused.push('missing:candidate');
  if (given.expiresAt !== undefined && !(Number.isFinite(given.expiresAt) && now < given.expiresAt)) refused.push('decision:expired');
  if (refused.length) return { refused };
  const { refuse, derived } = LAW[type]?.(given, { ...context, observation }) ?? {};
  if (refuse) return { refused: [refuse] };
  return { bound: plain({ ...given, ...derived, type, task: digestOf(taskId), policyVersion: context.policyVersion,
    candidate: spec.candidate === true ? { id: candidate.id, base: candidate.base, dependencies: candidate.dependencies, configuration: candidate.configuration }
      : { notApplicable: spec.candidate } }) };
}

// ---------------------------------------------------------------------------
// Card and release
// ---------------------------------------------------------------------------

const line = value => String(value).replace(/\s+/gu, ' ').trim();
const show = value => Array.isArray(value) ? value.map(show).join('; ') || 'none'
  : isObject(value) ? Object.hasOwn(value, 'notApplicable') ? `not applicable: ${line(value.notApplicable)}`
    : Object.entries(value).map(([key, item]) => `${line(key)} ${show(item)}`).join(', ')
    : line(value);
const heading = name => line(name.replace(/([A-Z])/gu, ' $1')).replace(/^./u, first => first.toUpperCase());

function cardFor({ decisionId, version, bound, disclosed, proposedReason }) {
  const { type, task: _task, ...subject } = bound, spec = TYPES[type];
  return ['Approval plan:', '', `- **Decision:** ${spec.label}, ${decisionId}, version ${version}`,
    '- **Question:** Approve exactly this? Declining keeps the hold and selects nothing else.',
    ...Object.entries(subject).map(([name, value]) => `- **${heading(name)}:** ${show(value)}`),
    ...Object.entries(disclosed).map(([name, value]) => `- **${heading(name)}:** ${show(value)}`),
    ...(text(proposedReason) ? [`- **Wording proposed by Main:** ${line(proposedReason)}`] : []),
    `- **Use:** ${spec.once ? 'one operation' : 'repeated, while every field above stays the same'}`,
    `- **Releases:** ${spec.releases}`, `- **Does not release:** ${spec.never}`].join('\n');
}

const refOf = record => `${record.decisionId}@${record.version}`;

// The shapes the evaluator and judgment module already read. No new rule is expressed here.
function releaseOf(record) {
  const { bound, disclosed } = record, decisionRef = refOf(record), { candidate, proposal, type } = bound;
  const owner = fields => ({ ownerDecisions: [{ structured: true, decisionRef, ...fields }] });
  const until = bound.expiresAt === undefined ? {} : { expiresAt: bound.expiresAt };
  switch (type) {
    case 'owner_intent': return owner({ kind: 'intent', subject: bound.disputeId, version: bound.evidenceVersion, current: true });
    // No `rule` here: an evaluator that only knows whole-rule dismissals ignores this and keeps the hold.
    case 'classification': return { dismissals: [{ subObligation: bound.subObligation, subject: bound.subject, candidate: candidate.id,
      policyVersion: bound.policyVersion, evidence: bound.evidence, structured: true, by: { kind: 'owner' }, decisionRef, ...until }] };
    case 'proposal_acceptance': return owner({ kind: 'acceptance', subject: proposal.id, version: proposal.version });
    case 'critique_resolution': return { ...owner({ kind: 'critique_resolution', subject: proposal.id, version: proposal.version, basis: bound.basis }),
      recordEvents: [{ type: 'owner_resolve', decisionRef }] };
    case 'critique_direction': return { recordEvents: bound.action === 'stop' ? [{ type: 'owner_stop', decisionRef }]
      : bound.action === 'resume_cohort' ? [{ type: 'owner_resume', decisionRef }]
        : bound.rejections.map(rejection => ({ type: 'owner_direction', rejection, decisionRef, authorizesNextRound: true })) };
    case 'missing_review_exception': return { exceptions: [{ contract: 'X1', subObligation: 'P01.c', structured: true, mechanismSupported: true,
      decidedBy: 'owner', decisionRef, ...until, fields: { matchedRule: 'P01', subObligation: 'P01.c', reason: disclosed.reason,
        exactCandidate: candidate.id, base: candidate.base, dependencies: candidate.dependencies, intendedOperation: bound.operation,
        destination: bound.destination, missingCoverage: bound.missingCoverage, knownConsequences: disclosed.residualRisk,
        availableVerification: disclosed.availableVerification, containmentAndRecovery: disclosed.containmentAndRecovery,
        acceptedScope: bound.acceptedScope, invalidationConditions: disclosed.invalidationConditions } }] };
    case 'operation_authority': return { grants: [{ actor: bound.actor, route: bound.route, folder: bound.folder === 'none' ? null : bound.folder,
      decisionRef, ...until, effects: [{ kind: 'external', name: bound.effect, target: bound.target, candidate: candidate.id }] }] };
    case 'amended_acceptance': return owner({ kind: 'amended_acceptance', subject: candidate.id, version: String(record.version),
      findings: bound.findings, judgments: bound.judgments, claim: bound.claim });
    case 'review_direction': return { reviewDirections: [{ findingId: bound.findingId, ownerDirectionRef: decisionRef }] };
    case 'task_cancellation': return owner({ kind: 'task_cancellation', subject: bound.subject, version: String(record.version) });
    default: return {};
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * root       an existing private directory.      codexHome  holds structured-user-decisions.
 * request    { type, taskId, fields, disclosed, proposedReason? }
 * context    host facts read now: { policyVersion, observation?, record?, proposalIdentity?,
 *            candidateIdentity?, duties?, disputes? }. Identities are the record's exact subjects.
 * use        { decisionId, taskId, fields, context, operationId?, revision? }. The last two carry a
 *            single-use decision forward for the operation that consumed it.
 * States: prepared, posted, approved, consumed, settled, withdrawn, replaced.
 */
export function createOwnerDecisions({ root, codexHome, isolated = false, clock = Date.now } = {}) {
  const log = createRevisionLog(root);
  const unproven = () => isolated === true ? null : hold(['decision:mechanism_unproven']);
  const view = record => ({ decisionId: record.decisionId, decisionRef: refOf(record), version: record.version, type: record.bound.type,
    state: record.state, revision: record.revision, card: record.card, cardDigest: record.cardDigest });
  const write = (current, changes) => {
    const { schema: _schema, key: _key, revision: _revision, previous: _previous, at: _at, digest: _digest, ...kept } = current;
    return log.append(current.decisionId, current, { ...kept, ...changes }, clock());
  };
  async function find(decisionId) {
    if (!text(decisionId)) return { missing: hold(['decision:unknown']) };
    try {
      const record = await log.load(decisionId);
      return record ? { record } : { missing: hold(['decision:unknown']) };
    } catch { return { missing: hold(['decision:unreadable']) }; }
  }

  /** An applicable approved decision is returned again, so the owner is not asked twice. */
  async function prepare(request, context) {
    const blocked = unproven();
    if (blocked) return blocked;
    const asked = object(request), { bound, refused } = bind(asked, context, clock());
    const spec = TYPES[asked.type], needed = spec ? DISCLOSED.filter(name => !spec.fields.includes(name)) : [];
    const missing = needed.filter(name => !answered(asked.disclosed?.[name], spec.strict)).map(name => `missing:${name}`);
    if (refused || missing.length) return hold([...refused ?? [], ...missing]);
    const decisionId = `${bound.type}-${digestOf(bound).slice(0, 16)}`, { record: current, missing: absent } = await find(decisionId);
    if (absent && !absent.reasons.includes('decision:unknown')) return absent;
    if (current?.state === 'approved') return { ok: true, reused: true, decision: view(current) };
    if (current?.state === 'consumed' || current?.unsettled === true) return hold(['decision:use_unsettled']);
    const version = (current?.version ?? 0) + 1;
    const body = { decisionId, version, bound, disclosed: plain(Object.fromEntries(needed.map(name => [name, asked.disclosed[name]]))),
      proposedReason: text(asked.proposedReason) ? asked.proposedReason : null };
    const card = cardFor(body);
    const saved = await log.append(decisionId, current ?? null, { ...body, state: 'prepared', card, cardDigest: sha256(card) }, clock());
    return saved ? { ok: true, reused: false, decision: view(saved) } : hold(['decision:revision_conflict']);
  }

  /** `posting` is captured by the host: { threadId, turnId, itemId, cardDigest }. A second posting ends this version. */
  async function posted({ decisionId, version, posting } = {}) {
    const { record, missing } = unproven() ? { missing: unproven() } : await find(decisionId);
    if (missing) return missing;
    if (record.version !== version) return hold(['decision:version_differs']);
    if (!['threadId', 'turnId', 'itemId'].every(key => text(posting?.[key]))) return hold(['card:posting_not_established']);
    if (posting.cardDigest !== record.cardDigest) return hold(['card:altered']);
    const place = { turn: digestOf([posting.threadId, posting.turnId]), item: digestOf(posting.itemId) };
    if (record.state === 'posted' && same(record.posting, place)) return { ok: true, decision: view(record) };
    if (!['prepared', 'posted'].includes(record.state)) return hold([`decision:${record.state}`]);
    const reposted = record.state === 'posted', saved = await write(record, reposted ? { state: 'replaced' } : { state: 'posted', posting: place });
    if (!saved) return hold(['decision:revision_conflict']);
    return reposted ? hold(['card:reposted']) : { ok: true, decision: view(saved) };
  }

  /** `origin` is captured by the host, never by Main. Redeeming again returns the same record and its current state. */
  async function redeem({ decisionId, version, origin } = {}) {
    const blocked = unproven();
    if (blocked) return blocked;
    if (!isObject(origin) || !originComplete(origin)) return hold(['origin:not_established']);
    const call = digestOf([origin.threadId, origin.turnId, origin.callId]);
    const existing = record => record.origin === call ? { ok: true, created: false, decision: view(record) } : hold(['origin:differs']);
    const { record, missing } = await find(decisionId);
    if (missing) return missing;
    if (record.version !== version) return hold(['decision:version_differs']);
    if (record.origin) return existing(record);
    if (record.state !== 'posted') return hold([`decision:${record.state}`]);
    if (record.posting.turn !== digestOf([origin.threadId, origin.turnId])) return hold(['origin:not_the_posting_turn']);
    const journal = await readDecisionJournal(codexHome), problem = journal.ok ? entryProblem(journal.records, record, origin) : journal.reason;
    if (problem) return hold([problem]);
    const saved = await write(record, { state: 'approved', origin: call });
    if (saved) return { ok: true, created: true, decision: view(saved) };
    const again = await find(decisionId);
    return again.record?.origin && again.record.version === version ? existing(again.record) : hold(['decision:revision_conflict']);
  }

  // Every bound field is compared again. Only the consuming operation, at its own revision, may go on.
  function problems(record, { taskId, fields, context, operationId, revision }) {
    if (['consumed', 'settled'].includes(record.state)) {
      if (!text(operationId) || record.consumedBy !== digestOf(operationId)) return ['decision:already_used'];
      if (record.revision !== revision) return ['decision:revision_conflict'];
    } else if (record.state !== 'approved') return [`decision:${record.state}`];
    const { bound, refused } = bind({ type: record.bound.type, taskId, fields }, context, clock());
    return refused ?? unique([...Object.keys(bound), ...Object.keys(record.bound)]).filter(key => !same(bound[key] ?? null, record.bound[key] ?? null)).map(key => `drift:${key}`);
  }

  async function check(use) {
    const { record, missing } = unproven() ? { missing: unproven() } : await find(use?.decisionId);
    if (missing) return missing;
    const found = problems(record, use);
    return found.length ? hold(found) : { ok: true, decision: view(record) };
  }

  /** Compare-and-swap for single-use types, immediately before the effect. Returns the revision to carry and the release. */
  async function consume(use) {
    const { record, missing } = unproven() ? { missing: unproven() } : await find(use?.decisionId);
    if (missing) return missing;
    if (!TYPES[record.bound.type].once) return hold(['decision:not_single_use']);
    if (!text(use.operationId)) return hold(['decision:operation_not_named']);
    if (record.state !== 'approved') return hold([['consumed', 'settled'].includes(record.state) ? 'decision:already_used' : `decision:${record.state}`]);
    if (record.revision !== use.revision) return hold(['decision:revision_conflict']);
    const found = problems(record, use);
    if (record.bound.type === 'operation_authority' && record.bound.operation !== use.operationId) found.push('drift:operation');
    if (found.length) return hold(found);
    const saved = await write(record, { state: 'consumed', consumedBy: digestOf(use.operationId), unsettled: true });
    return saved ? { ok: true, decision: view(saved), release: releaseOf(saved) } : hold(['decision:already_used']);
  }

  /** "applied" or "not_applied", each with evidence. An uncertain effect keeps the decision consumed. */
  async function settle({ decisionId, operationId, revision, outcome, evidenceRef } = {}) {
    // Only a withdrawal can follow an unsettled use, so a lost write is read once more.
    for (let tries = 0; tries < 2; tries += 1) {
      const { record, missing } = unproven() ? { missing: unproven() } : await find(decisionId);
      if (missing) return missing;
      if (record.unsettled !== true || !text(operationId) || record.consumedBy !== digestOf(operationId)) return hold(['decision:not_consumed_here']);
      // The operation still holds the revision it consumed. A withdrawal of exactly that use does not change whose use it is.
      const withdrawnHere = record.state === 'withdrawn' && Number.isSafeInteger(revision) && record.withdrawnFrom === revision;
      if (record.revision !== revision && !withdrawnHere) return hold(['decision:revision_conflict']);
      if (!['applied', 'not_applied'].includes(outcome) || !text(evidenceRef)) return hold(['effect:uncertain']);
      const state = record.state === 'withdrawn' ? 'withdrawn' : outcome === 'applied' ? 'settled' : 'approved';
      const saved = await write(record, { state, unsettled: false, outcome, evidenceRef, ...(state === 'approved' ? { consumedBy: undefined } : {}) });
      if (saved) return { ok: true, decision: view(saved) };
    }
    return hold(['decision:revision_conflict']);
  }

  /** Stops future use. It does not undo an effect, so an unsettled use still has to be settled. */
  async function withdraw({ decisionId, reportedBy } = {}) {
    if (!['owner', 'main'].includes(reportedBy)) return hold(['withdrawal:reporter_unknown']);
    for (let tries = 0; tries < 4; tries += 1) {
      const { record, missing } = await find(decisionId);
      if (missing) return missing;
      if (record.state === 'withdrawn') return { ok: true, decision: view(record) };
      const saved = await write(record, { state: 'withdrawn', withdrawnBy: reportedBy, withdrawnFrom: record.revision });
      if (saved) return { ok: true, decision: view(saved) };
    }
    return hold(['decision:revision_conflict']);
  }

  /**
   * Evaluator facts for decisions that are usable now. A single-use decision that is still unused is
   * listed in `mustConsume`: evaluate with these facts, but contact nothing until consume() succeeds.
   */
  async function factsFor(uses) {
    const facts = { ownerDecisions: [], dismissals: [], exceptions: [], grants: [], reviewDirections: [], recordEvents: [], mustConsume: [], held: [] };
    for (const use of list(uses)) {
      const checked = await check(use);
      if (!checked.ok) { facts.held.push({ decisionId: use?.decisionId ?? null, reasons: checked.reasons }); continue; }
      const { record } = await find(use.decisionId);
      if (record?.revision !== checked.decision.revision) { facts.held.push({ decisionId: use.decisionId, reasons: ['decision:revision_conflict'] }); continue; }
      const { recordEvents = [], ...release } = releaseOf(record), unused = TYPES[record.bound.type].once && record.state === 'approved';
      for (const [key, items] of Object.entries(release)) facts[key].push(...items);
      if (unused) facts.mustConsume.push({ decisionId: use.decisionId, revision: record.revision });
      else facts.recordEvents.push(...recordEvents);
    }
    return facts;
  }

  return Object.freeze({ prepare, posted, redeem, check, consume, settle, withdraw, factsFor });
}
