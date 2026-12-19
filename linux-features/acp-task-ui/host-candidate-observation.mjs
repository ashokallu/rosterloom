// Host observation of one candidate: what changed, who changed it and what could not be
// seen. This module supplies facts. Rules stay in the evaluator, and acceptance stays in
// host-council-task-state.mjs.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { openVerifiedRelative, openVerifiedRoot } from './host-input-staging.mjs';
import { inventoryCheckout } from './host-output-inventory.mjs';

export const OBSERVATION_STAGES = Object.freeze(['submission', 'integration', 'resume', 'exposure', 'completion']);
export const DETECTED_RULES = Object.freeze(['P01', 'P02', 'P03', 'P04']);

const run = promisify(execFile);
const READ_LIMIT = 1024 * 1024;
const DEPENDENCY_LIMIT = 16 * 1024 * 1024;
const RANK = { unknown: 1, possible: 2, established: 3 };
const PATH_CLASSES = [
  ['lockfile', /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|flake\.lock|poetry\.lock|uv\.lock|go\.sum)$/u],
  ['manifest', /(?:^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml|go\.mod|flake\.nix|feature\.json|\.gitmodules)$/u],
  ['instructions', /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$|(?:^|\/)\.(?:codex|claude|agents|codex-council)\//u],
  ['workflow', /^\.github\/|(?:^|\/)\.gitlab-ci\.yml$/u],
  ['test', /(?:^|\/)tests?\/|\.test\.[cm]?[jt]sx?$/u],
  ['document', /\.(?:md|txt|rst)$/iu],
];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = value => isObject(value) ? value : {};
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' && value.trim() !== '';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const digestOf = value => sha256(JSON.stringify(canonical(value)) ?? 'undefined');

const within = (prefix, name) => prefix === '.' || name === prefix || name.startsWith(`${prefix.replace(/\/+$/u, '')}/`);
const safePath = name => text(name) && !name.includes('\\')
  && name.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
const classOf = name => PATH_CLASSES.find(([, pattern]) => pattern.test(name))?.[0] ?? 'source';

// Only this module can issue an observation, so a caller's look-alike object is never used.
const issued = new WeakSet();
const deepFreeze = value => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
};
const issue = observation => { issued.add(deepFreeze(observation)); return observation; };
export const isHostObservation = value => isObject(value) && issued.has(value);

async function committedPaths(root, base, head) {
  if (base === head) return new Set();
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  const { stdout } = await run('git', ['-C', root, '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff', '--no-textconv',
    '--name-only', '--no-renames', '-z', base, head], { env, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  return new Set(stdout.split('\0').filter(Boolean));
}

async function readBounded(rootHandle, name, limit, expected) {
  if (!safePath(name)) throw new Error('unsupported path');
  const opened = await openVerifiedRelative(rootHandle, name);
  try {
    const info = await opened.handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error('file cannot be read within the limit');
    const buffer = Buffer.alloc(info.size + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await opened.handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const bytes = buffer.subarray(0, size);
    if (size !== info.size || expected !== undefined && sha256(bytes) !== expected) throw new Error('file changed during observation');
    return bytes;
  } finally {
    await opened.handle.close();
    for (const parent of opened.parents.reverse()) await parent.close();
  }
}

const version = entry => !entry || entry.kind === 'deleted' ? null : `${entry.gitOid ?? entry.oid ?? entry.sha256}:${entry.mode ?? ''}`;

// Committing or staging the observed bytes keeps the same content. A staged or committed
// version that differs from the working file is kept, because either could be shipped.
function contentOf(change, committed) {
  const current = version(change.working), head = version(change.committed);
  const staged = change.index.length ? change.index.map(version) : [null];
  const other = [...(committed ? [head] : []), ...staged.filter(item => item !== head)].filter(item => item !== current);
  return { current, other: [...new Set(other)] };
}

function attribute(name, { isolated, dirtyBefore, otherClaims }) {
  if (dirtyBefore.has(name)) return 'mixed';
  if (otherClaims.some(prefix => within(prefix, name))) return 'other_assignment';
  return isolated ? 'assignment' : 'unattributed';
}

// A rule counts as inspected only when one of its detectors ran on every changed item.
async function runDetectors(rootHandle, items, detectors) {
  const usable = list(detectors).filter(item => text(item?.id) && DETECTED_RULES.includes(item.rule) && typeof item.detect === 'function');
  const failed = new Set(), matches = [];
  for (const item of items) {
    let bytes;
    const read = () => bytes ??= item.kind === 'deleted' ? Promise.resolve(null)
      : readBounded(rootHandle, item.path, READ_LIMIT, item.sha256);
    const input = Object.freeze({ path: item.path, pathClass: item.pathClass, kind: item.kind, read });
    for (const detector of usable) {
      let answer;
      try { answer = await detector.detect(input); } catch { failed.add(detector.rule); continue; }
      if (answer === null || answer === false) continue;
      if (answer !== 'direct' && answer !== 'mechanical') { failed.add(detector.rule); continue; }
      matches.push({ id: digestOf([detector.rule, detector.id, item.path]).slice(0, 32), rule: detector.rule, evidence: answer,
        detector: detector.id, pathDigest: item.pathDigest, pathClass: item.pathClass, content: item.content });
    }
  }
  const covered = new Set(usable.map(item => item.rule));
  return { matches, uninspectedRules: DETECTED_RULES.filter(rule => !covered.has(rule) || failed.has(rule)) };
}

async function observeDependencies(rootHandle, dependencies, gap) {
  if (!Array.isArray(dependencies)) { gap('dependencies:not_listed'); return []; }
  const seen = [];
  for (const item of dependencies.map(object)) {
    let found = null;
    if (text(item.path)) {
      try { found = sha256(await readBounded(rootHandle, item.path, DEPENDENCY_LIMIT)); } catch { gap('dependencies:unreadable'); }
    } else if (item.inspected === true && text(item.revision)) found = item.revision;
    else gap('dependencies:external_not_inspected');
    seen.push({ name: String(item.name ?? item.path ?? 'unnamed'), version: found });
  }
  return seen;
}

function observeConfiguration(configuration, gap) {
  const { digests, unavailable } = object(configuration);
  if (!isObject(digests) || !Object.values(digests).every(text)) gap('configuration:not_bound');
  if (list(unavailable).length) gap('configuration:effective_values_unavailable');
  return { digests: object(digests), unavailable: list(unavailable).map(String).sort() };
}

function observeExternalEffects(effects, gap) {
  if (!Array.isArray(effects)) { gap('effects:external_not_listed'); return []; }
  return effects.map(object).map(item => {
    if (item.attributed !== true) gap('effects:external_unattributed');
    const { name, target, irreversible, exposes, observedRevision, currentRevision } = item;
    return Object.fromEntries(Object.entries({ kind: 'external', name, target, irreversible, exposes, observedRevision, currentRevision })
      .filter(([, value]) => value !== undefined));
  });
}

const matchKey = match => `${match.id}|${match.content}`;
const changeKey = change => `${change.pathDigest}|${change.content}`;

/**
 * target   { subject, resource, root, kind: "isolated"|"shared" }. `resource` is the name
 *          custody claims and grants use for this checkout.
 * baseline captureBaseline(...) taken before admission.
 * context  { stage, scope: [prefix], baselineCapturedBeforeAdmission, writerActive?, otherClaims?: [prefix],
 *            dependencies: [{name, path} | {name, revision, inspected}], configuration: {digests, unavailable?},
 *            externalEffects: [...], integration?: {inputs: [Observation]}, destinations?, detectors }
 * Every field is a host fact. Nothing a child or Main declared belongs here.
 */
export async function observeCandidate(target, baseline, context) {
  const { subject, resource, root, kind } = object(target), ctx = object(context), gaps = new Set();
  const gap = code => gaps.add(code);
  const finish = (fields = {}) => {
    const body = { schema: 1, subject: text(subject) ? subject : null, stage: ctx.stage ?? null, candidate: null, coverage: 'unavailable',
      scope: 'candidate', supported: true, changeListKnown: false, destinations: [], uninspectedRules: [...DETECTED_RULES], matches: [],
      integrationOnly: [], integrationOnlyChanges: [], invalidations: [], changes: [], commits: 0, effects: [], dirty: null,
      ...fields, gaps: [...gaps].sort() };
    // Committing the same bytes is an operational fact, so it stays out of this digest.
    body.digest = digestOf([body.candidate?.id ?? null, body.coverage, body.scope, body.gaps, body.uninspectedRules, body.matches,
      body.effects, body.changes.map(item => [item.pathDigest, item.content, item.attribution, item.inScope])]);
    return issue(body);
  };
  const unavailable = (code, fields) => { gap(code); return finish(fields); };

  if (!text(subject) || !text(resource) || !OBSERVATION_STAGES.includes(ctx.stage)) return unavailable('target:invalid');
  if (!['isolated', 'shared'].includes(kind)) return unavailable('target:unsupported', { supported: false });
  if (baseline?.schema !== 1) return unavailable('base:missing');

  let seen, committed, opened;
  try {
    // No scope here: every change is observed, and the authorized scope is applied below.
    seen = await inventoryCheckout(root, baseline, { commitsAllowed: true, includeObservationDigest: true, writerActive: ctx.writerActive === true });
    if (!seen.ok) return unavailable(`content:${seen.reason}`);
    committed = await committedPaths(root, seen.baseHead, seen.head);
    opened = await openVerifiedRoot(root);
  } catch { return unavailable('content:unreadable'); }

  try {
    const isolated = kind === 'isolated', ignoredBefore = new Set(list(baseline.ignoredPaths));
    const dirtyBefore = new Set(Object.keys(object(baseline.states)).filter(name => !ignoredBefore.has(name)));
    const scope = list(ctx.scope).filter(text), otherClaims = list(ctx.otherClaims).filter(text);
    const relied = new Set(list(ctx.dependencies).map(item => item?.path).filter(text));
    const undeclaredIgnored = new Set(seen.outsideScope), at = name => name === '.' ? resource : `${resource}/${name}`;

    if (opened.identity !== baseline.rootIdentity) gap('base:root_identity_unproven');
    if (ctx.baselineCapturedBeforeAdmission !== true) gap('base:origin_unproven');
    if (baseline.ignoredCoverage !== 'complete') gap('effects:ignored_not_covered');
    if (!Array.isArray(ctx.scope)) gap('content:scope_not_established');
    if (seen.unstable) gap('content:unstable');
    if (seen.unsupported.length) gap('content:opaque_item');
    if (!isolated) gap('effects:shared_checkout_unattributed');

    const items = seen.changes.map(change => {
      const content = contentOf(change, committed.has(change.path)), ignored = undeclaredIgnored.has(change.path);
      const prefix = ignored ? undefined : scope.find(entry => within(entry, change.path));
      const attribution = attribute(change.path, { isolated, dirtyBefore, otherClaims });
      if (content.other.length) gap('content:divergent_versions');
      if (prefix !== undefined && ['mixed', 'unattributed'].includes(attribution)) gap(`dirty_baseline:${attribution}`);
      return { path: change.path, pathDigest: digestOf(change.path), pathClass: classOf(change.path), kind: change.kind, sha256: change.sha256,
        content: digestOf(content), ignored, prefix, inScope: prefix !== undefined, attribution };
    });

    const detected = await runDetectors(opened.handle, items, ctx.detectors);
    const dependencies = await observeDependencies(opened.handle, ctx.dependencies, gap);
    const configuration = observeConfiguration(ctx.configuration, gap);
    const external = observeExternalEffects(ctx.externalEffects, gap);

    const combined = ['integration', 'completion'].includes(ctx.stage);
    const listed = Array.isArray(ctx.integration?.inputs), inputs = list(ctx.integration?.inputs);
    if (combined && !listed) gap('content:integration_inputs_not_listed');
    if (inputs.some(input => !isHostObservation(input))) gap('content:integration_input_unverified');
    const known = inputs.filter(isHostObservation);
    const before = (pick, key) => new Set(known.flatMap(pick).map(key));
    const knownMatches = before(input => input.matches, matchKey), knownChanges = before(input => input.changes, changeKey);
    const integrationOnly = inputs.length ? detected.matches.filter(match => !knownMatches.has(matchKey(match))).map(match => match.id) : [];
    const integrationOnlyChanges = inputs.length ? items.filter(item => !knownChanges.has(changeKey(item))).map(item => item.pathDigest) : [];

    // An unstable or opaque item leaves no exact identity to bind evidence to.
    const parts = seen.observationDigest === null ? null : { subject: digestOf(subject),
      content: digestOf(items.filter(item => !item.ignored).map(item => [item.path, item.content])), base: seen.baseHead,
      dependencies: digestOf(dependencies), configuration: digestOf(configuration),
      dirtyBaseline: digestOf([...dirtyBefore].sort().map(name => [name, baseline.states[name], baseline.indexStates?.[name] ?? null])) };

    const effects = new Map();
    for (const item of items) if (item.inScope || ['assignment', 'mixed'].includes(item.attribution)) {
      const name = at(item.prefix ?? item.path);
      effects.set(name, { kind: 'product_write', target: name, isolated });
    }
    const changed = new Set(items.map(item => item.path));
    const dirty = [
      ...items.filter(item => item.attribution !== 'assignment')
        .map(item => ({ path: at(item.path), attribution: item.attribution, separated: !item.inScope && !relied.has(item.path) })),
      ...[...dirtyBefore].filter(name => !changed.has(name))
        .map(name => ({ path: at(name), attribution: 'owner_baseline', separated: !relied.has(name) })),
    ];
    const coverage = parts !== null && gaps.size === 0 ? 'complete' : 'partial';
    return finish({ candidate: parts && { id: digestOf(parts), ...parts }, coverage, scope: combined && listed ? 'integrated' : 'candidate',
      changeListKnown: !seen.unstable, ...detected, integrationOnly, integrationOnlyChanges,
      invalidations: integrationOnly.length || integrationOnlyChanges.length ? ['I-INT'] : [],
      destinations: coverage !== 'complete' ? [] : list(ctx.destinations).map(object)
        .filter(item => text(item.id) && text(item.observedRevision) && item.observedRevision === item.currentRevision).map(item => item.id),
      changes: items.map(({ prefix: _prefix, sha256: _sha256, ...item }) => item), commits: seen.commits.length,
      effects: [...effects.values(), ...external], dirty });
  } catch { return unavailable('content:unreadable'); } finally { await opened.handle.close(); }
}

/** The stored form: digests, path classes and detector IDs, with no path or file content. */
export function observationRecord(observation) {
  if (!isHostObservation(observation)) return null;
  const { schema, stage, candidate, coverage, scope, gaps, uninspectedRules, matches, integrationOnly, integrationOnlyChanges,
    invalidations, commits, digest } = observation;
  return { schema, stage, candidate, coverage, scope, gaps, uninspectedRules, matches, integrationOnly, integrationOnlyChanges, invalidations,
    commits, digest, changes: observation.changes.map(({ path: _path, ...item }) => item) };
}

/**
 * Adds the observed facts to the host's other trusted facts. Observed values always win.
 * `lastKnown` keeps the earlier identity when a later inspection failed, so settled duties
 * keep their evidence while the inspection itself holds.
 */
export function mergeHostFacts(trusted, observation, { lastKnown = null } = {}) {
  const own = object(trusted), { dirty: _dirty, ...custody } = object(own.custody);
  if (!isHostObservation(observation)) return { ...own, candidate: null, inspection: null, custody };
  const kept = observation.candidate === null && isHostObservation(lastKnown) && lastKnown.subject === observation.subject ? lastKnown.candidate : null;
  const candidate = observation.candidate ?? kept;
  return { ...own,
    candidate: candidate && { id: candidate.id, base: candidate.base, dependencies: candidate.dependencies },
    inspection: { candidate: candidate?.id ?? null, coverage: observation.candidate ? observation.coverage : 'unavailable', scope: observation.scope,
      supported: observation.supported, changeListKnown: observation.changeListKnown, destinations: [...observation.destinations],
      gaps: [...observation.gaps], uninspectedRules: [...observation.uninspectedRules],
      matches: observation.matches.map(({ id, rule, evidence }) => ({ id, rule, evidence })) },
    observedEffects: [...list(own.observedEffects), ...observation.effects],
    custody: { ...custody, ...(observation.dirty === null ? {} : { dirty: observation.dirty.map(item => ({ ...item })) }) } };
}

/** Trigger status only rises for one candidate and policy. A failed inspection changes nothing. */
export function accumulateTriggers(prior, observation, { policyVersion, independentOfChange = [] } = {}) {
  if (!isHostObservation(observation) || observation.candidate === null) return prior ?? null;
  const held = object(prior), candidate = observation.candidate.id, statuses = {};
  const same = held.candidate === candidate && held.policyVersion === policyVersion;
  for (const [rule, entry] of Object.entries(object(held.statuses)))
    if (same || independentOfChange.includes(rule)) statuses[rule] = { status: entry.status, matchIds: [...list(entry.matchIds)] };
  for (const { rule, evidence, id } of observation.matches) {
    const next = evidence === 'direct' ? 'established' : 'possible', entry = statuses[rule] ??= { status: next, matchIds: [] };
    if (RANK[next] > (RANK[entry.status] ?? 0)) entry.status = next;
    if (!entry.matchIds.includes(id)) entry.matchIds.push(id);
  }
  return { candidate, policyVersion, statuses, independentOfChange: [...independentOfChange] };
}

/** Compares an earlier observation or its stored form with a new one, before older work is reused. */
export function compareCandidate(earlier, observation) {
  const before = earlier?.candidate, after = isHostObservation(observation) ? observation.candidate : null;
  if (!isObject(before) || !after) return { same: false, code: null, changed: [], reason: 'identity_unavailable' };
  const changed = ['subject', 'content', 'base', 'dependencies', 'configuration', 'dirtyBaseline'].filter(key => before[key] !== after[key]);
  return { same: changed.length === 0, code: changed.length === 0 ? null : observation.invalidations[0] ?? 'I-CAND', changed,
    reason: changed.length === 0 ? null : 'candidate_changed' };
}
