// Exact-session ACP compaction evidence and thresholds.
//
// The only provider-verified context occupancy is the agent-reported
// `used` value whose route meaning is `context-occupancy` (currently
// MiniMax Code) or a host-verified `ratio`. Cumulative input, cost and
// output buckets are never occupancies. The host reconstruction of the
// last measured request (`estimatedTokens`) is exposed separately as an
// estimate and never marks a session known or stale-free.
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AGENT_USAGE_ARTIFACT_KINDS, AGENT_USAGE_ARTIFACT_KIND_BY_ADAPTER,
  agentReportedUsageMeaning } from './host-usage-tokens.mjs';

export const COMPACT_MESSAGE = '/compact';
// Normal automatic compaction high-water default. The opt-in trigger is 35%
// of provider-verified context occupancy, queued for the next eligible turn.
// A route whose reported pair is not a provider-verified occupancy (Claude
// Code turn totals, Codex request totals, AGY deltas, OpenCode session
// counts) is scheduled from the host's own last-measured request estimate at
// a higher 40% best-effort high-water. The estimate is a labelled fallback,
// never a claim that the context is occupied by that exact fraction. It only
// schedules when the route's agent-reported window supplies the denominator:
// a local model-catalog limit alone is an unverified estimate and never
// queues an automatic compaction.
// Distinct from the 30% resume rule below.
export const AUTO_COMPACT_THRESHOLD_PERCENT = 35;
export const AUTO_COMPACT_THRESHOLD = AUTO_COMPACT_THRESHOLD_PERCENT / 100;
export const AUTO_COMPACT_ESTIMATE_THRESHOLD_PERCENT = 40;
export const AUTO_COMPACT_ESTIMATE_THRESHOLD = AUTO_COMPACT_ESTIMATE_THRESHOLD_PERCENT / 100;
// Resume rule: queue /compact as the first new follow-up only when reliable
// last known occupancy is strictly greater than 30%.
export const RESUME_COMPACT_THRESHOLD_PERCENT = 30;
// Recent-session outer limit for the resume rule and for measurement
// freshness. No repository recent-session bound for compaction was found;
// 48 hours is the owner-specified outer limit.
export const RESUME_COMPACT_RECENT_MS = 48 * 60 * 60 * 1000;
export const AUTO_COMPACT_FRESH_MS = RESUME_COMPACT_RECENT_MS;

function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isCompactMessage(message) {
  return typeof message === 'string' && message.trim() === COMPACT_MESSAGE;
}

// The only adapters that pass `allowSilentCompact: true` to the core for
// exact /compact prompts. Only these can produce a provider-confirmed
// silent compaction (verified SUCCEEDED/END_TURN with clean evidence).
export const SILENT_COMPACT_KINDS = new Set(['codex-acp', 'vibe', 'agy', 'muse']);
export function isSilentCompactKind(agentKind) {
  return typeof agentKind === 'string' && SILENT_COMPACT_KINDS.has(agentKind);
}

// A /compact outcome counts as verified only when the provider confirmed
// compaction for that prompt: a silent success on an opt-in route, or a
// provider-reported occupancy drop measured after the turn. An ordinary
// text reply (`delivered`) never verifies on completion alone.
export function isVerifiedCompactOutcome(outcome, { agentKind = null, messagesEmpty = null, occupancyDropped = false } = {}) {
  if (outcome === 'silent-success') {
    return isSilentCompactKind(agentKind) && messagesEmpty !== false;
  }
  if (outcome === 'delivered') return occupancyDropped === true;
  return false;
}

// Provider-verified occupancy from a context window. Returns `known: false`
// with `percent: null` whenever no verified numerator and capacity exist.
export function contextOccupancyFromWindow(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    return { known: false, ratio: null, percent: null, estimatedPercent: null,
      estimated: false, estimateWindowSource: null, observedAt: null, source: null,
      reportedMeaning: null, capacity: null, numerator: null, stale: true };
  }
  const reportedWindow = isCount(context.reportedWindowTokens) && context.reportedWindowTokens > 0
    ? context.reportedWindowTokens : null;
  const modelLimit = isCount(context.modelLimitTokens) && context.modelLimitTokens > 0
    ? context.modelLimitTokens : null;
  const capacity = reportedWindow ?? modelLimit;
  const observedAt = typeof context.observedAt === 'string' && Number.isFinite(Date.parse(context.observedAt))
    ? context.observedAt : null;
  const source = typeof context.source === 'string' ? context.source : null;
  const reportedMeaning = typeof context.reportedMeaning === 'string' ? context.reportedMeaning : null;
  let percent = null;
  let numerator = null;
  let known = false;
  if (reportedMeaning === 'context-occupancy' && isCount(context.reportedTokens) && capacity !== null) {
    numerator = context.reportedTokens;
    percent = (numerator / capacity) * 100;
    if (Number.isFinite(percent)) known = true;
    else { percent = null; numerator = null; }
  }
  if (!known && context.occupancyKnown === true &&
      typeof context.ratio === 'number' && Number.isFinite(context.ratio) && context.ratio >= 0) {
    percent = context.ratio * 100;
    if (Number.isFinite(percent)) {
      known = true;
      numerator = capacity !== null ? percent * capacity / 100 : null;
    } else percent = null;
  }
  if (!known) { percent = null; numerator = null; }
  const ratio = known && percent !== null ? percent / 100 : null;
  let estimatedPercent = null;
  let estimated = false;
  let estimateWindowSource = null;
  if (!known && capacity !== null && isCount(context.estimatedTokens)) {
    estimatedPercent = (context.estimatedTokens / capacity) * 100;
    if (Number.isFinite(estimatedPercent)) {
      estimated = true;
      // The audited estimate basis divides by the window the agent reported
      // for its own model. A catalogue limit is a local fallback and is
      // surfaced as such; it cannot substantiate an automatic trigger.
      estimateWindowSource = reportedWindow !== null ? 'provider-window' : 'model-catalog';
    } else estimatedPercent = null;
  }
  return { known, ratio, percent, estimatedPercent, estimated, estimateWindowSource,
    observedAt, source, reportedMeaning, capacity, numerator,
    stale: observedAt === null };
}

export function isFreshObservedAt(observedAt, now = Date.now(), maxAgeMs = AUTO_COMPACT_FRESH_MS) {
  if (typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))) return false;
  const at = Date.parse(observedAt);
  if (!Number.isFinite(at)) return false;
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  return nowMs >= at - 5_000 && nowMs - at <= maxAgeMs;
}

// Last activity time of a child record, or null when unknown.
export function lastActivityAt(child) {
  const candidates = [];
  if (child && typeof child === 'object') {
    if (typeof child.lastActivity?.at === 'string') candidates.push(Date.parse(child.lastActivity.at));
    if (Array.isArray(child.messages)) {
      for (const message of child.messages) {
        if (message && typeof message.createdAt === 'string') {
          const at = Date.parse(message.createdAt);
          if (Number.isFinite(at)) candidates.push(at);
        }
      }
    }
    if (typeof child.createdAt === 'string') {
      const at = Date.parse(child.createdAt);
      if (Number.isFinite(at)) candidates.push(at);
    }
  }
  const finite = candidates.filter(Number.isFinite);
  return finite.length ? Math.max(...finite) : null;
}

export function isRecentlyActive(child, now = Date.now(), maxAgeMs = RESUME_COMPACT_RECENT_MS) {
  const at = lastActivityAt(child);
  if (at === null) return false;
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  return nowMs >= at && nowMs - at <= maxAgeMs;
}

// Last successful /compact completion time from durable child history.
// Only provider-confirmed silent compactions count: opt-in routes with a
// complete/response-observed activity and no agent text reply to that
// prompt. Text replies, steering and local-write acknowledgements are not
// compaction proof, and failed/unconfirmed prompts never invalidate.
export function lastSuccessfulCompactAt(child) {
  if (!child || typeof child !== 'object') return null;
  if (!isSilentCompactKind(child.agentKind)) return null;
  const prompts = new Map();
  if (Array.isArray(child.messages)) {
    for (const message of child.messages) {
      if (!message || typeof message.messageId !== 'string') continue;
      if (isCompactMessage(message.text)) {
        const at = typeof message.createdAt === 'string' ? Date.parse(message.createdAt) : NaN;
        prompts.set(message.messageId, Number.isFinite(at) ? at : null);
      }
    }
  }
  if (prompts.size === 0) return null;
  const agentReplies = Array.isArray(child.messages) ? child.messages.filter(message =>
    message && message.actor === 'agent' && typeof message.text === 'string' && message.text.length > 0 &&
    typeof message.createdAt === 'string' && Number.isFinite(Date.parse(message.createdAt))) : [];
  let latest = null;
  if (Array.isArray(child.activity)) {
    // Only each prompt's latest activity proves its fate; an earlier
    // `response-observed` followed by `failed-after-response` is a failure.
    const byPrompt = new Map();
    for (const entry of child.activity) {
      if (!entry || typeof entry.messageId !== 'string') continue;
      if (!prompts.has(entry.messageId)) continue;
      const at = typeof entry.at === 'string' ? Date.parse(entry.at) : (prompts.get(entry.messageId) ?? NaN);
      if (!Number.isFinite(at)) continue;
      const prev = byPrompt.get(entry.messageId);
      if (!prev || at >= prev.at) byPrompt.set(entry.messageId, { stage: entry.stage, at });
    }
    for (const [messageId, entry] of byPrompt) {
      if (entry.stage !== 'complete') continue;
      const at = entry.at;
      const promptAt = prompts.get(messageId);
      const hasTextReply = agentReplies.some(message => {
        const replyAt = Date.parse(message.createdAt);
        return Number.isFinite(promptAt) && replyAt >= promptAt && replyAt <= at;
      });
      if (hasTextReply) continue;
      if (latest === null || at > latest) latest = at;
    }
  }
  if (latest === null) return null;
  return new Date(latest).toISOString();
}

function compactedSince(observedAt, lastCompactAt) {
  if (typeof observedAt !== 'string' || typeof lastCompactAt !== 'string') return false;
  const observed = Date.parse(observedAt);
  const compact = Date.parse(lastCompactAt);
  return Number.isFinite(observed) && Number.isFinite(compact) && compact > observed;
}

// Resume eligibility: known occupancy strictly above 30%, fresh, recently
// active, and not invalidated by a later successful compaction.
export function resumeCompactEligibility({ child, occupancy, lastCompactAt = null, now = Date.now() }) {
  const occ = occupancy ?? { known: false, percent: null, observedAt: null };
  const percent = occ.known === true && typeof occ.percent === 'number' && Number.isFinite(occ.percent)
    ? occ.percent : null;
  const observedAt = typeof occ.observedAt === 'string' ? occ.observedAt : null;
  const recentlyActive = isRecentlyActive(child ?? null, now);
  const fresh = isFreshObservedAt(observedAt, now);
  const invalidated = compactedSince(observedAt, lastCompactAt ?? null);
  let reason = 'unknown';
  if (invalidated) reason = 'compacted-since-measurement';
  else if (percent === null) reason = 'unknown';
  else if (!recentlyActive) reason = 'not-recent';
  else if (!fresh) reason = 'stale';
  else if (!(percent > RESUME_COMPACT_THRESHOLD_PERCENT)) reason = 'at-or-below-threshold';
  else reason = 'eligible';
  return { eligible: reason === 'eligible', reason, percent, observedAt,
    recentlyActive, fresh, compactedSince: invalidated, source: occ.source ?? null,
    reportedMeaning: occ.reportedMeaning ?? null };
}

// Automatic eligibility. A provider-verified occupancy triggers at the 35%
// high-water. A route that cannot report a verified occupancy falls back to
// the host's last-measured request estimate at the 40% best-effort
// high-water, but only when the route's agent-reported window supplies the
// denominator the audit samples; a local model-catalogue limit is displayed
// as an unverified estimate and never schedules. A verified reading is
// authoritative and is never replaced by an estimate. Evidence must be fresh
// and no later successful compaction may invalidate it.
export function autoCompactEligibility({ occupancy, lastCompactAt = null, now = Date.now(), autoEnabled = false }) {
  const occ = occupancy ?? { known: false, percent: null, observedAt: null };
  const percent = occ.known === true && typeof occ.percent === 'number' && Number.isFinite(occ.percent)
    ? occ.percent : null;
  // The estimate is only ever a fallback: the context reconstructor sets
  // `estimatedPercent` from the host's last-measured request, and only when
  // no provider-verified occupancy exists for the same sample. Automatic
  // scheduling additionally requires the audited provider-window denominator:
  // the same reported window the audit counts, never the local catalogue limit.
  const providerWindowEstimate = percent === null && occ.estimateWindowSource === 'provider-window' &&
    typeof occ.estimatedPercent === 'number' && Number.isFinite(occ.estimatedPercent);
  const estimatedPercent = providerWindowEstimate ? occ.estimatedPercent : null;
  const catalogDenominatedEstimate = percent === null && estimatedPercent === null &&
    typeof occ.estimatedPercent === 'number' && Number.isFinite(occ.estimatedPercent);
  const basis = percent !== null ? 'verified' : estimatedPercent !== null ? 'estimate' : null;
  const observedAt = typeof occ.observedAt === 'string' ? occ.observedAt : null;
  const fresh = isFreshObservedAt(observedAt, now);
  const invalidated = compactedSince(observedAt, lastCompactAt ?? null);
  let reason = 'unknown';
  if (autoEnabled !== true) reason = 'opt-out';
  else if (invalidated) reason = 'compacted-since-measurement';
  else if (basis === null) reason = catalogDenominatedEstimate
    ? 'estimate-denominator-unavailable' : 'unknown';
  else if (!fresh) reason = 'stale';
  else if (basis === 'verified'
    ? percent < AUTO_COMPACT_THRESHOLD_PERCENT
    : estimatedPercent < AUTO_COMPACT_ESTIMATE_THRESHOLD_PERCENT) reason = 'below-threshold';
  else reason = 'eligible';
  return { eligible: reason === 'eligible', reason, percent, estimatedPercent, basis, observedAt,
    fresh, compactedSince: invalidated, estimateWindowSource: occ.estimateWindowSource ?? null,
    source: occ.source ?? null, reportedMeaning: occ.reportedMeaning ?? null };
}

// Route measurement sources for automatic compaction. Automatic compaction
// needs either a provider-verified occupancy (the route's reported pair means
// `context-occupancy`) or the host's labelled last-request estimate, and the
// estimate is only available when the route publishes a settled usage
// artifact whose reader reports the last request's prompt size. Both facts are
// declared by the host's own measurement registries, so a route is unsupported
// only when no reader serves it. A pre-session surface can therefore disable
// the opt-in from capability evidence instead of a provider denylist.
const ARTIFACT_MEASUREMENT_KINDS = new Set(AGENT_USAGE_ARTIFACT_KINDS);

export function autoCompactMeasurementSources(agentKind) {
  if (typeof agentKind !== 'string' || agentKind.length === 0) {
    return Object.freeze({ agentKind: null, artifactKind: null, reportedMeaning: null,
      providerVerified: false, estimate: false, supported: false });
  }
  const readerKind = AGENT_USAGE_ARTIFACT_KIND_BY_ADAPTER[agentKind] ?? agentKind;
  // A stale alias fails closed: the target must still name a reader.
  const artifactKind = ARTIFACT_MEASUREMENT_KINDS.has(readerKind) ? readerKind : null;
  const reportedMeaning = agentReportedUsageMeaning(agentKind);
  const providerVerified = reportedMeaning === 'context-occupancy';
  const estimate = artifactKind !== null;
  return Object.freeze({ agentKind, artifactKind, reportedMeaning,
    providerVerified, estimate, supported: providerVerified || estimate });
}

// Stable, route-based auto-compact eligibility. This is not measured from the
// current turn: the audit that produced AUTO_COMPACT_ROUTE_EVIDENCE read
// retained ACP child-task journals once, offline, and a route is supported only
// when the host's declared measurement contract can serve it and the audit
// observed real samples for that contract. The checkbox and the durable
// preference therefore keep the same decision across turns, refreshes and
// restarts; fresh measurement evidence gates only the actual /compact
// scheduling.
export const AUTO_COMPACT_ROUTE_STATES = Object.freeze(['supported', 'unknown', 'unavailable']);

// Counts copied from auto-compact-route-evidence.json (aggregate-only audit;
// see audit-auto-compact-evidence.mjs). A basis of verified-occupancy requires
// the route's declared pair meaning to be context-occupancy; estimate requires
// a settled usage-artifact reader that supplies a last-request total and a
// provider-reported denominator. Automatic scheduling enforces the same
// denominator rule: only a sample measured against the agent-reported window
// can queue /compact. Those contracts are re-validated below and by tests so
// drift fails closed instead of silently enabling a route.
export const AUTO_COMPACT_ROUTE_EVIDENCE = Object.freeze({
  mcode: Object.freeze({ basis: 'verified-occupancy', retainedSamples: 47,
    verifiedSamples: 23, verifiedFreshSamples: 0, estimateSamples: 0,
    estimateFreshSamples: 0, distinctModels: 1 }),
  'claude-code': Object.freeze({ basis: 'estimate', retainedSamples: 68,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 34,
    estimateFreshSamples: 1, distinctModels: 3 }),
  'codex-acp': Object.freeze({ basis: 'estimate', retainedSamples: 51,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 33,
    estimateFreshSamples: 0, distinctModels: 4 }),
  deepseek: Object.freeze({ basis: 'estimate', retainedSamples: 99,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 52,
    estimateFreshSamples: 23, distinctModels: 7 }),
  agy: Object.freeze({ basis: 'estimate', retainedSamples: 84,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 54,
    estimateFreshSamples: 7, distinctModels: 6 }),
  opencode: Object.freeze({ basis: 'estimate', retainedSamples: 31,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 13,
    estimateFreshSamples: 1, distinctModels: 9 }),
  pi: Object.freeze({ basis: 'estimate', retainedSamples: 16,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 4,
    estimateFreshSamples: 0, distinctModels: 5 }),
  'qwen-code': Object.freeze({ basis: 'estimate', retainedSamples: 10,
    verifiedSamples: 0, verifiedFreshSamples: 0, estimateSamples: 2,
    estimateFreshSamples: 0, distinctModels: 3 }),
});

const ROUTE_ELIGIBILITY_UNAVAILABLE =
  'This agent does not report a context measurement the host can queue from.';
const ROUTE_ELIGIBILITY_UNKNOWN =
  'No retained measurement evidence has verified this agent yet.';
const ROUTE_ELIGIBILITY_CONTRACT_DRIFT =
  'The agent measurement contract no longer matches its audited capability.';

export function autoCompactRouteEligibility(agentKind) {
  const sources = autoCompactMeasurementSources(agentKind);
  const audited = typeof agentKind === 'string' &&
    Object.prototype.hasOwnProperty.call(AUTO_COMPACT_ROUTE_EVIDENCE, agentKind)
    ? AUTO_COMPACT_ROUTE_EVIDENCE[agentKind] : null;
  if (!sources.supported || audited === null) {
    // A declared contract without retained evidence is honestly unknown, not
    // inferred support; without a contract it is unavailable.
    return Object.freeze({ state: sources.supported ? 'unknown' : 'unavailable',
      supported: false, defaultOn: false, basis: audited?.basis ?? null,
      reason: sources.supported ? ROUTE_ELIGIBILITY_UNKNOWN : ROUTE_ELIGIBILITY_UNAVAILABLE });
  }
  const contractValid = audited.basis === 'verified-occupancy'
    ? sources.providerVerified === true
    : audited.basis === 'estimate' && sources.estimate === true;
  if (!contractValid) {
    return Object.freeze({ state: 'unavailable', supported: false, defaultOn: false,
      basis: audited.basis, reason: ROUTE_ELIGIBILITY_CONTRACT_DRIFT });
  }
  return Object.freeze({ state: 'supported', supported: true, defaultOn: true,
    basis: audited.basis, reason: null });
}

// Absent preference means the route default, explicit true/false always wins.
// Unsupported or unknown routes never run. Their stored decision is retained so
// a later support change restores a decision the owner made while the route was
// supported; the renderer keeps the control disabled for a route that is not
// supported, so it does not record a new explicit off for one that never was.
export function autoCompactEffectiveDecision(support, decision) {
  if (support === null || typeof support !== 'object' || support.supported !== true) {
    return Object.freeze({ enabled: false, source: 'unsupported' });
  }
  if (decision === true) return Object.freeze({ enabled: true, source: 'explicit-on' });
  if (decision === false) return Object.freeze({ enabled: false, source: 'explicit-off' });
  return Object.freeze({ enabled: support.defaultOn === true,
    source: support.defaultOn === true ? 'default-on' : 'default-off' });
}

const COMPACTION_MAX_BYTES = 256 * 1024;
const COMPACTION_MAX_RECORDS = 1024;
function validChildId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value);
}
function validIso(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function validOutcome(value) {
  return ['silent-success', 'delivered', 'ambiguous', 'failed'].includes(value);
}

export function createCompactionState(rootDir, ownerUid = process.getuid()) {
  if (!path.isAbsolute(rootDir ?? '')) throw Error('Compaction state root is invalid');
  const directory = path.join(path.resolve(rootDir), 'compaction-state');
  const file = path.join(directory, 'compaction.json');
  let cachedSnapshot = null;
  function statIdentity(info) {
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  }
  function checkedDirectory(create = false) {
    if (!existsSync(directory)) {
      if (!create) return null;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || Number(info.uid) !== ownerUid ||
        (Number(info.mode) & 0o077) !== 0 || realpathSync(directory) !== directory)
      throw Error('Compaction state directory is unsafe');
    return statIdentity(info);
  }
  function read() {
    const dirId = checkedDirectory();
    if (!dirId) { cachedSnapshot = null; return {}; }
    let info;
    try { info = lstatSync(file, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') { cachedSnapshot = null; return {}; } throw error; }
    if (!info.isFile() || info.isSymbolicLink() || Number(info.uid) !== ownerUid || info.nlink !== 1n ||
        (Number(info.mode) & 0o077) !== 0 || info.size > BigInt(COMPACTION_MAX_BYTES))
      throw Error('Compaction state is unsafe');
    const fileId = statIdentity(info);
    if (cachedSnapshot && cachedSnapshot.dirId === dirId && cachedSnapshot.fileId === fileId) {
      return { ...cachedSnapshot.records };
    }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes;
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
        throw Error('Compaction state changed while reading');
      bytes = readFileSync(fd);
      const after = fstatSync(fd, { bigint: true });
      if (bytes.length > COMPACTION_MAX_BYTES || after.size !== info.size || after.mtimeNs !== info.mtimeNs)
        throw Error('Compaction state changed while reading');
    } finally { closeSync(fd); }
    const record = JSON.parse(bytes.toString('utf8'));
    if (!record || record.version !== 1 || !record.records || typeof record.records !== 'object' ||
        Array.isArray(record.records) ||
        Object.keys(record.records).length > COMPACTION_MAX_RECORDS)
      throw Error('Compaction state is invalid');
    for (const [childId, entry] of Object.entries(record.records)) {
      if (!validChildId(childId) || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
          !validIso(entry.lastCompactAt) || !validOutcome(entry.lastCompactOutcome) ||
          (entry.lastVerifiedAt !== undefined && entry.lastVerifiedAt !== null && !validIso(entry.lastVerifiedAt)))
        throw Error('Compaction state is invalid');
    }
    cachedSnapshot = { dirId, fileId, records: record.records };
    return { ...record.records };
  }
  function get(childId) {
    try { return read()[childId] ?? null; } catch { return null; }
  }
  // One coherent read for callers that need every child (list polling).
  // The returned map is a single point-in-time snapshot; the next call
  // re-reads, so a recordCompact between lists is visible next poll. A
  // failed read yields an empty snapshot instead of throwing into the poll.
  function getSnapshot() {
    try { return read(); } catch { return {}; }
  }
  function recordCompact(childId, { messageId = null, outcome = 'delivered', evidenceAt = null, verified = undefined, verifiedAt = undefined } = {}) {
    if (!validChildId(childId)) throw Error('Compaction child is invalid');
    if (!validOutcome(outcome)) throw Error('Compaction outcome is invalid');
    if (verified !== undefined && typeof verified !== 'boolean') throw Error('Compaction verified flag is invalid');
    if (verifiedAt !== undefined && verifiedAt !== null && !validIso(verifiedAt)) throw Error('Compaction verified time is invalid');
    checkedDirectory(true);
    const records = read();
    const at = new Date().toISOString();
    const previous = records[childId] ?? null;
    const isVerified = verified === undefined
      ? outcome === 'silent-success' : verified === true;
    records[childId] = { lastCompactAt: at,
      lastCompactMessageId: typeof messageId === 'string' ? messageId : null,
      lastCompactOutcome: outcome,
      lastCompactEvidenceAt: validIso(evidenceAt) ? evidenceAt : null,
      // Invalidation anchors to the prompt's submission time so a usage
      // sample reported during the /compact turn itself stays valid.
      lastVerifiedAt: isVerified ? (validIso(verifiedAt) ? verifiedAt : at) : (previous?.lastVerifiedAt ?? null) };
    const entries = Object.entries(records).slice(-COMPACTION_MAX_RECORDS);
    const data = Buffer.from(JSON.stringify({ version: 1, records: Object.fromEntries(entries) }) + '\n');
    if (data.length > COMPACTION_MAX_BYTES) throw Error('Compaction state is too large');
    const temporary = path.join(directory, `.pending-${process.pid}-${randomUUID()}`);
    let fd = null, renamed = false;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = null;
      renameSync(temporary, file); renamed = true;
      const directoryFd = openSync(directory, 'r');
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      return records[childId];
    } finally {
      if (fd !== null) closeSync(fd);
      if (!renamed) try { unlinkSync(temporary); } catch {}
    }
  }
  return Object.freeze({ get, getSnapshot, recordCompact });
}

// Persistent opt-in per-model automatic compaction. Same safe-file pattern
// as the slow-model preference, stored next to it under rootDir.
const AUTO_MAX_ENTRIES = 256;
const AUTO_MAX_BYTES = 128 * 1024;
const validKind = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const validModel = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);

export function createAutoCompactPreferences(rootDir, ownerUid = process.getuid()) {
  if (!path.isAbsolute(rootDir ?? '')) throw Error('Auto-compact preference root is invalid');
  const directory = path.join(path.resolve(rootDir), 'auto-compact-preferences');
  const file = path.join(directory, 'auto-compact.json');
  function checkedDirectory(create = false) {
    if (!existsSync(directory)) {
      if (!create) return false;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== ownerUid ||
        (info.mode & 0o077) !== 0 || realpathSync(directory) !== directory)
      throw Error('Auto-compact preference directory is unsafe');
    return true;
  }
  function validDecisionList(decisions) {
    return Array.isArray(decisions) && decisions.length <= AUTO_MAX_ENTRIES &&
      decisions.every(item => item !== null && typeof item === 'object' &&
        validKind(item.kind) && validModel(item.modelId) && typeof item.enabled === 'boolean') &&
      new Set(decisions.map(item => JSON.stringify([item.kind, item.modelId]))).size === decisions.length;
  }
  function normalizeRecord(record) {
    if (!record || typeof record !== 'object') throw Error('Auto-compact preferences are invalid');
    if (record.version === 1 && Array.isArray(record.models) &&
        record.models.length <= AUTO_MAX_ENTRIES &&
        record.models.every(item => item !== null && typeof item === 'object' &&
          validKind(item.kind) && validModel(item.modelId)) &&
        new Set(record.models.map(item => JSON.stringify([item.kind, item.modelId]))).size ===
          record.models.length) {
      // v1 stored opt-ins only; a missing entry never carried an explicit-off
      // signal, so absence stays absent and the new route default applies.
      return { version: 2, migratedFromVersion1: true,
        decisions: record.models.map(({ kind, modelId }) => ({ kind, modelId, enabled: true })) };
    }
    if (record.version === 2 && validDecisionList(record.decisions)) {
      return { version: 2, migratedFromVersion1: false,
        decisions: record.decisions.map(({ kind, modelId, enabled }) => ({ kind, modelId, enabled })) };
    }
    throw Error('Auto-compact preferences are invalid');
  }
  function sorted(decisions) {
    return decisions.slice().sort((left, right) => {
      const a = left.kind + '\u0000' + left.modelId;
      const b = right.kind + '\u0000' + right.modelId;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  }
  function read() {
    if (!checkedDirectory()) return { version: 2, migratedFromVersion1: false, decisions: [] };
    let info;
    try { info = lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT') return { version: 2, migratedFromVersion1: false, decisions: [] };
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== ownerUid || info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 || info.size > AUTO_MAX_BYTES)
      throw Error('Auto-compact preferences are unsafe');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
        throw Error('Auto-compact preferences changed while reading');
      bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if (bytes.length > AUTO_MAX_BYTES || after.size !== info.size || after.mtimeMs !== info.mtimeMs)
        throw Error('Auto-compact preferences changed while reading');
    } finally { closeSync(fd); }
    const record = normalizeRecord(JSON.parse(bytes.toString('utf8')));
    return { version: 2, migratedFromVersion1: record.migratedFromVersion1,
      decisions: sorted(record.decisions) };
  }
  function decision(kind, modelId) {
    if (!validKind(kind) || !validModel(modelId)) return null;
    const found = read().decisions.find(item => item.kind === kind && item.modelId === modelId);
    return found === undefined ? null : found.enabled;
  }
  function set(kind, modelId, enabled) {
    if (!validKind(kind) || !validModel(modelId) || typeof enabled !== 'boolean')
      throw Error('Choose an exact agent and model');
    checkedDirectory(true);
    const decisions = read().decisions.filter(item => item.kind !== kind || item.modelId !== modelId);
    decisions.push({ kind, modelId, enabled });
    if (decisions.length > AUTO_MAX_ENTRIES) throw Error('Too many auto-compact models');
    const data = Buffer.from(JSON.stringify({ version: 2,
      decisions: sorted(decisions) }) + '\n');
    if (data.length > AUTO_MAX_BYTES) throw Error('Auto-compact preferences are too large');
    const temporary = path.join(directory, `.pending-${process.pid}-${randomUUID()}`);
    let fd = null, renamed = false;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = null;
      renameSync(temporary, file); renamed = true;
      const directoryFd = openSync(directory, 'r');
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      return read();
    } finally {
      if (fd !== null) closeSync(fd);
      if (!renamed) try { unlinkSync(temporary); } catch {}
    }
  }
  return Object.freeze({ read, decision, set });
}
