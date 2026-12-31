// Trusted full-host access: the authority contract, not the launch.
//
// The owner asked for an ACP session that can use host resources as the ordinary
// desktop user, comparable to Main. That is a broader authority than any current
// target mode, so the first thing this module fixes is the vocabulary: five
// distinct access modes, each with an explicit authority and an explicit list of
// what it does *not* imply. Nothing here can label a host-capable session as
// read-only, and nothing here can widen a confined one.
//
// The mechanism is deliberately provider-free and side-effect-free. It decides
// whether a session may act with host authority and reports what is uncertain; it
// never launches a process, never runs a command and never claims to have stopped
// one. A route is qualified only when the host registers it, so the default
// matrix grants nothing:
//
//   * authority is derived from a host-recorded owner selection and the live
//     session record, never from prompt text, a role label or a read-only proof;
//   * a selection is bound to the exact agent, model, effort, task, turn, boot
//     and owner epoch, and any mismatch is a refusal rather than a fallback;
//   * revocation stops new work immediately but reports termination as
//     unconfirmed until a process scan proves the owned group is empty;
//   * an escaped descendant or an ambiguous identity leaves cleanup uncertain
//     instead of being rounded to "stopped".

import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { resolveBrowserTransport } from './host-browser-access.mjs';

// Bind a host workspace to its physical directory across session launches.
export function trustedWorkspaceIdentity(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || realpathSync(root) !== root)
    throw Error('trusted-host workspace is not canonical');
  const info = lstatSync(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('trusted-host workspace is not a directory');
  return `${info.dev}:${info.ino}`;
}

export function assertTrustedWorkspaceIdentity(root, expected) {
  if (typeof expected !== 'string' || !/^[0-9]+:[0-9]+$/.test(expected) ||
      trustedWorkspaceIdentity(root) !== expected) throw Error('trusted-host workspace identity changed');
  return true;
}

export const TRUSTED_HOST_SCHEMA = 1;
export const TRUSTED_HOST_LAUNCH_HOLD =
  'P01 complete host scope and immutable at-exec runtime binding are not proven';
export const TRUSTED_HOST_LAUNCH_READY =
  'the pinned runtime launches as the ordinary desktop user; descendants outside the owned process group remain unobservable';

// Ordered from least to most authority. The order is used only to refuse a
// silent escalation; it is not a ranking the caller may trade against.
export const ACCESS_MODES = Object.freeze([
  'read-only', 'isolated-worktree', 'current-branch', 'host-diagnostics', 'trusted-full-host',
]);

// What each mode actually permits. `impliesRoot` is false everywhere: full host
// access is the user's ordinary OS authority, not elevated privilege.
export const ACCESS_AUTHORITY = Object.freeze({
  'read-only': Object.freeze({ readProject: true, writeProject: false, readHost: false, writeHost: false,
    runHostCommands: false, useHostNetwork: false, impliesRoot: false }),
  'isolated-worktree': Object.freeze({ readProject: true, writeProject: true, readHost: false, writeHost: false,
    runHostCommands: false, useHostNetwork: false, impliesRoot: false }),
  'current-branch': Object.freeze({ readProject: true, writeProject: true, readHost: false, writeHost: false,
    runHostCommands: false, useHostNetwork: false, impliesRoot: false }),
  'host-diagnostics': Object.freeze({ readProject: true, writeProject: false, readHost: true, writeHost: false,
    runHostCommands: false, useHostNetwork: false, impliesRoot: false }),
  'trusted-full-host': Object.freeze({ readProject: true, writeProject: true, readHost: true, writeHost: true,
    runHostCommands: true, useHostNetwork: true, impliesRoot: false }),
});

// What a mode must never be described as implying.
export const ACCESS_NON_IMPLICATIONS = Object.freeze({
  'read-only': Object.freeze(['live host visibility', 'host writes']),
  'isolated-worktree': Object.freeze(['main-checkout writes', 'host writes', 'live host visibility']),
  'current-branch': Object.freeze(['host writes outside the checkout', 'live host visibility']),
  'host-diagnostics': Object.freeze(['arbitrary host shell', 'host writes']),
  'trusted-full-host': Object.freeze(['root privileges', 'guaranteed tool parity for every harness']),
});

export const DENIAL_REASONS = Object.freeze([
  'malformed-request',
  'no-selection',
  'selection-unknown',
  'selection-expired',
  'selection-stale-boot',
  'selection-superseded',
  'route-mismatch',
  'agent-mismatch',
  'model-mismatch',
  'effort-mismatch',
  'task-mismatch',
  'turn-mismatch',
  'owner-epoch-mismatch',
  'access-mode-mismatch',
  'route-unavailable',
  'role-label-not-authority',
  'read-only-proof-not-authority',
  'grant-revoked',
  'os-identity-mismatch',
  'concurrency-refused',
  'host-admission-refused',
]);

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
// A model id is provider-qualified (`minimax/MiniMax-M3.1-Flash`), so it is
// validated by its own pattern rather than the identifier charset.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_./:@+\[\]-]{0,127}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Only an authorization this module granted may seed a launch plan. A caller can
// build an object with the same fields, so the brand is the proof.
const TRUSTED_HOST_AUTHORIZATIONS = new WeakSet();
const TRUSTED_HOST_SESSIONS = new WeakSet();
const TRUSTED_HOST_SELECTIONS = new WeakSet();

export function isTrustedHostAuthorization(value) {
  return value !== null && typeof value === 'object' && TRUSTED_HOST_AUTHORIZATIONS.has(value);
}

export function isTrustedHostSession(value) {
  return value !== null && typeof value === 'object' && TRUSTED_HOST_SESSIONS.has(value);
}

export function isTrustedHostSelection(value) {
  return value !== null && typeof value === 'object' && TRUSTED_HOST_SELECTIONS.has(value);
}

// The owner records an overlap authorization for a specific set of concurrent
// sessions. The digest binds it to those sessions, so a caller cannot reuse one
// authorization for a different overlap.
// The shared-browser capability is the owner's per-selection grant. It is read
// only from a selection this module created, and only while it is unrevoked. The
// returned check re-validates the grant on every browser call, and the
// selection's revocation signal stops a running browser as soon as the owner
// revokes the selection, instead of at the next browser call.
export function trustedHostBrowserAccess(selection) {
  if (!isTrustedHostSelection(selection)) return null;
  const saved = selection.snapshot();
  return saved.sharedBrowser === true && saved.revokedAt === null
    ? Object.freeze({
      sharedBrowser: true,
      assertCurrent: () => selection.assertCurrent(),
      // The transport is host-owned deployment state. It names the client that
      // drives the confined browser and never widens what the agent may name.
      transport: resolveBrowserTransport(),
      // The selection's own revocation signal. The browser and its
      // development server stop when the owner revokes this selection.
      signal: selection.signal,
    })
    : null;
}

export function overlapAuthorizationDigest(sessionIds) {
  const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .filter((id) => typeof id === 'string' && id.length > 0))].sort();
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}
const isId = (value) => typeof value === 'string' && ID.test(value);
const isModelId = (value) => typeof value === 'string' && MODEL_ID.test(value);

// The per-model workspace target is independent of process authority. A model
// chooses an isolated worktree or the current checkout; a trusted-full-host
// session then runs with the desktop user's authority *and* declares which
// workspace it was given. Two trusted sessions may coexist only when their
// declared working targets are distinct. A host-verified isolated copy can be
// a distinct Git working target even when it lives below the current checkout.
// This is not a proof that host-wide effects are disjoint; every grant says so
// through `overlapBasis` and `hostWideNonOverlapProven`.
export const WORKSPACE_TARGET_MODES = Object.freeze(['read-only', 'isolated-worktree', 'current-branch']);
export const WORKSPACE_CLAIM_BASIS = 'declared-workspace-claims';
const MAX_CLAIM_PATH = 4096;
// Process-local evidence, never inferred from an untrusted path or serialized
// claim. The host attaches it only after checking the child copy and its live
// writer authority; normalization preserves it across internal projections.
const isolatedCopyOrigins = new WeakMap();
const turnReservedCheckoutResolvers = new WeakMap();
const turnReservedCheckoutClaims = new WeakSet();

// The child service binds this resolver only after the durable checkout
// admission succeeds. Keep the binding out of caller-supplied workspace JSON.
export function bindTrustedHostCheckoutReservation(resolveSelection, childId, root) {
  turnReservedCheckoutResolvers.set(resolveSelection, { childId, root });
  return resolveSelection;
}

export function trustedHostCheckoutClaimForLaunch(claim, resolveSelection, childId) {
  const reservation = turnReservedCheckoutResolvers.get(resolveSelection);
  if (!reservation || reservation.childId !== childId || claim?.root !== reservation.root ||
      claim?.targetMode !== 'current-branch') return claim;
  const normalized = normalizeWorkspaceClaim(claim);
  if (!normalized.ok) return claim;
  turnReservedCheckoutClaims.add(normalized.claim);
  return normalized.claim;
}

// The host canonicalizes (realpath) the workspace before it records a claim.
// This only accepts an already canonical absolute path, so a relative path, a
// `..` segment, a trailing slash or a NUL byte is a refusal and never a guess.
export function normalizeWorkspaceClaim(value) {
  if (!isObject(value)) return { ok: false, reason: 'workspace-claim-missing', claim: null };
  const { targetMode, root } = value;
  if (!WORKSPACE_TARGET_MODES.includes(targetMode)) {
    return { ok: false, reason: 'workspace-target-unknown', claim: null };
  }
  if (typeof root !== 'string' || root.length === 0 || root.length > MAX_CLAIM_PATH ||
      root.includes('\0') || !path.posix.isAbsolute(root) ||
      path.posix.normalize(root) !== root || (root !== '/' && root.endsWith('/'))) {
    return { ok: false, reason: 'workspace-root-not-canonical', claim: null };
  }
  const claim = Object.freeze({ targetMode, root });
  const origin = isolatedCopyOrigins.get(value);
  if (origin) isolatedCopyOrigins.set(claim, origin);
  if (turnReservedCheckoutClaims.has(value)) turnReservedCheckoutClaims.add(claim);
  return { ok: true, reason: null, claim };
}

export function attestIsolatedWorkspaceClaim({ claim, sourceRoot, worktree, assertTargetCurrent } = {}) {
  const normalized = normalizeWorkspaceClaim(claim);
  const source = normalizeWorkspaceClaim({ targetMode: 'current-branch', root: sourceRoot });
  const creator = worktree?.creatorChildId;
  if (!normalized.ok || normalized.claim.targetMode !== 'isolated-worktree' || !source.ok ||
      typeof creator !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(creator) ||
      worktree?.lifecycleState !== 'active' || worktree.sourcePath !== sourceRoot ||
      worktree.path !== normalized.claim.root ||
      worktree.path !== path.join(sourceRoot, 'tmp', 'worktrees', creator) ||
      typeof assertTargetCurrent !== 'function') return { ok: false, reason: 'isolated-copy-unverified' };
  try {
    const current = assertTargetCurrent();
    if (current === false || (current && typeof current.then === 'function'))
      return { ok: false, reason: 'isolated-copy-unverified' };
  } catch { return { ok: false, reason: 'isolated-copy-unverified' }; }
  isolatedCopyOrigins.set(normalized.claim, sourceRoot);
  return { ok: true, claim: normalized.claim };
}

function rootContains(outer, inner) {
  return outer === '/' || inner === outer || inner.startsWith(`${outer}/`);
}

export function workspaceClaimsOverlap(left, right) {
  const distinctCopy = (checkout, copy) => ['current-branch', 'read-only'].includes(checkout.targetMode) &&
    copy.targetMode === 'isolated-worktree' && isolatedCopyOrigins.get(copy) === checkout.root;
  if (distinctCopy(left, right) || distinctCopy(right, left)) return false;
  return rootContains(left.root, right.root) || rootContains(right.root, left.root);
}

// A session in any of these states may still be acting on the host. Only a
// confirmed release removes it; an unconfirmed cleanup keeps blocking.
export const TRUSTED_HOST_BLOCKING_STATES = Object.freeze(['starting', 'running', 'cleanup-unconfirmed']);

// A prompt turn's effect on peers. Only a positive `idle` finding lets an open
// session share overlapping paths; a missing or unknown answer is `uncertain`.
export const TRUSTED_HOST_TURN_ACTIVITIES = Object.freeze(['idle', 'queued', 'starting', 'active', 'uncertain']);

function sharesReservedCheckout(left, right) {
  return left.root === right.root && turnReservedCheckoutClaims.has(left) && turnReservedCheckoutClaims.has(right);
}

// An idle session holds no turn, and must reacquire its workspace before the
// next one. Two sessions inside one isolated copy stay exclusive: that copy has
// a single custodian whether or not a turn is running.
function idlePeer(own, peer, entry) {
  return entry.state === 'running' && entry.turnActivity === 'idle' &&
    !(own.targetMode === 'isolated-worktree' && peer.targetMode === 'isolated-worktree');
}

// Decide which active trusted sessions block `claim`. A session whose own claim
// is missing or malformed cannot be shown to be disjoint, so it blocks.
export function findTrustedHostOverlap({ claim = null, sessionId, activeSessions = [] } = {}) {
  const own = claim === null ? { ok: false, reason: 'workspace-claim-missing' } : normalizeWorkspaceClaim(claim);
  const blocking = [];
  const coexisting = [];
  for (const entry of Array.isArray(activeSessions) ? activeSessions : []) {
    if (!isObject(entry) || entry.sessionId === sessionId || entry.accessMode !== 'trusted-full-host' ||
        entry.state === 'released' || entry.state === 'stopped') continue;
    const peer = normalizeWorkspaceClaim(entry.workspaceClaim);
    if (!own.ok) blocking.push({ sessionId: entry.sessionId, reason: own.reason });
    else if (!peer.ok) blocking.push({ sessionId: entry.sessionId, reason: `peer-${peer.reason}` });
    else if (workspaceClaimsOverlap(own.claim, peer.claim) &&
        !((['running', 'reserved'].includes(entry.state) || entry.joinsStartup === true) &&
          sharesReservedCheckout(own.claim, peer.claim)) &&
        !idlePeer(own.claim, peer.claim, entry)) {
      blocking.push({ sessionId: entry.sessionId, reason: 'workspace-overlap' });
    } else coexisting.push(entry.sessionId);
  }
  return { blocking, coexisting };
}

// Host-owned record of trusted sessions that may be acting on the host. The
// overlap check and the insertion happen in one synchronous step, so two
// launches that start together cannot both pass an empty registry.
export function createTrustedHostActiveRegistry({ now = () => Date.now(), readTurnActivity = null } = {}) {
  const entries = new Map();
  // Launches admitted before their session record exists. They block peers but
  // are not active sessions, so `list()` never reports them.
  const admissions = new Map();
  let admissionOrdinal = 0;
  function turnActivity(sessionId) {
    try {
      const value = readTurnActivity(sessionId);
      return TRUSTED_HOST_TURN_ACTIVITIES.includes(value) ? value : 'uncertain';
    } catch { return 'uncertain'; }
  }
  // `admitted` views are for a session that already holds its own workspace. It
  // may join a verified shared checkout whose other writer is still starting.
  const view = (entry, admitted = false) => {
    const activity = typeof readTurnActivity === 'function' && entry.state === 'running'
      ? turnActivity(entry.sessionId) : null;
    return Object.freeze({ sessionId: entry.sessionId, accessMode: 'trusted-full-host',
      state: entry.state, workspaceClaim: entry.workspaceClaim, routeId: entry.routeId,
      agentKind: entry.agentKind, modelId: entry.modelId, since: entry.since,
      settledReason: entry.settledReason,
      ...(admitted && entry.state === 'starting' ? { joinsStartup: true } : {}),
      ...(activity === null ? {} : { turnActivity: admitted && activity === 'queued' ? 'idle' : activity }) });
  };
  function admissionFor(sessionId, claim) {
    for (const admission of admissions.values()) {
      if (admission.boundSessionId !== sessionId) continue;
      const planned = admission.workspaceClaim;
      return claim && claim.targetMode === planned.targetMode && (claim.root === planned.root ||
        (claim.targetMode === 'isolated-worktree' && path.dirname(claim.root) === path.dirname(planned.root)))
        ? admission : null;
    }
    return null;
  }
  // An admitted launch already fences its peers' next turns. A message queued on
  // an idle peer after that admission waits, so it cannot refuse the launch.
  const list = ({ sessionId = null, workspaceClaim = null } = {}) => {
    const admitted = sessionId !== null && admissionFor(sessionId, workspaceClaim) !== null;
    return Object.freeze([...entries.values()].map(entry => view(entry, admitted)));
  };
  const reservedViews = (exceptSessionId) => [...admissions.values()]
    .filter(admission => admission.boundSessionId !== exceptSessionId)
    .map(admission => ({ sessionId: admission.id, accessMode: 'trusted-full-host', state: 'reserved',
      workspaceClaim: admission.workspaceClaim }));
  // Safe facts about a conflict. The workspace path is deliberately left out.
  const describe = (blocking) => Object.freeze(blocking.map(({ sessionId, reason }) => {
    const peer = entries.get(sessionId) ?? admissions.get(sessionId);
    const state = peer?.state === 'running' ? view(peer).turnActivity ?? 'uncertain'
      : peer?.state === 'cleanup-unconfirmed' ? peer.state : 'starting';
    return Object.freeze({ sessionId: admissions.has(sessionId) ? peer.boundSessionId : sessionId, reason, state,
      agentKind: peer?.agentKind ?? null, modelId: peer?.modelId ?? null,
      targetMode: peer?.workspaceClaim?.targetMode ?? null });
  }));
  // Verified writers in one shared checkout may start side by side.
  const withoutSharedStartup = (claim, blocking) => blocking.filter(({ sessionId }) => {
    const peer = entries.get(sessionId);
    return !(peer?.state === 'starting' && peer.workspaceClaim && sharesReservedCheckout(claim, peer.workspaceClaim));
  });
  // Claim the workspace before any session record exists. Check and insertion
  // are one synchronous step, as in `reserve`, which later consumes the claim.
  function admit({ sessionId = null, workspaceClaim, sourceRoot = null, sharedCheckout = false,
    agentKind = null, modelId = null } = {}) {
    const normalized = normalizeWorkspaceClaim(workspaceClaim);
    if (!normalized.ok) return { ok: false, reason: 'malformed-request', detail: normalized.reason, blocking: [] };
    const claim = normalized.claim;
    if (sharedCheckout === true && claim.targetMode === 'current-branch') turnReservedCheckoutClaims.add(claim);
    if (sourceRoot !== null && claim.targetMode === 'isolated-worktree' &&
        path.dirname(claim.root) === path.join(sourceRoot, 'tmp', 'worktrees')) isolatedCopyOrigins.set(claim, sourceRoot);
    const id = `admission:${++admissionOrdinal}`;
    const blocking = withoutSharedStartup(claim, findTrustedHostOverlap({ claim, sessionId: sessionId ?? id,
      activeSessions: [...list(), ...reservedViews(sessionId ?? id)] }).blocking);
    if (blocking.length) return { ok: false, reason: 'concurrency-refused', blocking: describe(blocking) };
    const admission = { id, boundSessionId: sessionId ?? id, state: 'reserved', workspaceClaim: claim, agentKind, modelId };
    admissions.set(id, admission);
    return { ok: true, reason: null, blocking: [], admission: Object.freeze({
      bind(childId) { if (admissions.get(id) === admission && isId(childId)) admission.boundSessionId = childId; },
      release() { if (admissions.get(id) === admission) admissions.delete(id); },
    }) };
  }
  // Conflicts that must hold an open session's next turn. A peer that only has
  // queued work has not started a turn, and waits here itself.
  function turnConflicts(sessionId) {
    const own = entries.get(sessionId);
    if (!own) return [];
    const { blocking } = findTrustedHostOverlap({ claim: own.workspaceClaim, sessionId,
      activeSessions: [...[...entries.values()].map(entry => view(entry, true)), ...reservedViews(sessionId)] });
    return describe(own.workspaceClaim === null ? blocking : withoutSharedStartup(own.workspaceClaim, blocking));
  }
  function reserve({ sessionId, workspaceClaim = null, routeId = null, agentKind = null, modelId = null } = {}) {
    if (!isId(sessionId)) return { ok: false, reason: 'malformed-request', detail: 'sessionId', lease: null };
    if (entries.has(sessionId)) return { ok: false, reason: 'concurrency-refused', detail: sessionId,
      blocking: [{ sessionId, reason: 'session-already-active' }], lease: null };
    let claim = null;
    if (workspaceClaim !== null) {
      const normalized = normalizeWorkspaceClaim(workspaceClaim);
      if (!normalized.ok) return { ok: false, reason: 'malformed-request', detail: normalized.reason, lease: null };
      claim = normalized.claim;
    }
    const overlap = findTrustedHostOverlap({ claim, sessionId,
      activeSessions: [...list({ sessionId, workspaceClaim: claim }), ...reservedViews(sessionId)] });
    if (overlap.blocking.length) {
      return { ok: false, reason: 'concurrency-refused',
        detail: overlap.blocking.map((entry) => entry.sessionId).join(','),
        blocking: overlap.blocking, lease: null };
    }
    const entry = { sessionId, state: 'starting', workspaceClaim: claim, routeId, agentKind, modelId,
      since: new Date(now()).toISOString(), settledReason: null };
    const startup = Promise.withResolvers();
    entry.startupFinished = startup.promise;
    entries.set(sessionId, entry);
    for (const [id, admission] of admissions) if (admission.boundSessionId === sessionId) admissions.delete(id);
    let settled = false;
    const lease = Object.freeze({
      sessionId,
      // The process is bound and the session may act.
      running() {
        if (settled || entries.get(sessionId) !== entry || entry.state !== 'starting') return;
        entry.state = 'running';
        startup.resolve();
      },
      // Only a confirmed empty owned scope releases the claim. An inconclusive
      // result keeps blocking until a later confirmation or owner resolution.
      settle({ confirmed = false, reason = null } = {}) {
        if (settled || entries.get(sessionId) !== entry) return;
        startup.resolve();
        if (confirmed === true) { settled = true; entries.delete(sessionId); return; }
        entry.state = 'cleanup-unconfirmed';
        entry.settledReason = typeof reason === 'string' && reason ? reason.slice(0, 160) : 'cleanup-unconfirmed';
      },
    });
    return { ok: true, reason: null, detail: null, lease };
  }
  // The owner's explicit decision that an unconfirmed session no longer blocks.
  // A starting or running session cannot be released this way.
  function resolveUnconfirmed(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry || entry.state !== 'cleanup-unconfirmed') return { ok: false, reason: 'not-unconfirmed' };
    entries.delete(sessionId);
    return { ok: true, reason: null };
  }
  async function waitForCheckoutStartup(claim, blocking, timeoutMs) {
    if (!turnReservedCheckoutClaims.has(claim) || !blocking?.length || timeoutMs <= 0) return false;
    const peers = blocking.map(conflict => conflict.reason === 'workspace-overlap' && entries.get(conflict.sessionId));
    if (!peers.every(peer => peer?.state === 'starting' && peer.workspaceClaim?.root === claim.root &&
        turnReservedCheckoutClaims.has(peer.workspaceClaim))) return false;
    let timeout;
    try {
      return await Promise.race([
        Promise.all(peers.map(peer => peer.startupFinished)).then(() => true),
        new Promise(resolve => { timeout = setTimeout(resolve, timeoutMs, false); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }
  return Object.freeze({ admit, reserve, list, turnConflicts, resolveUnconfirmed, waitForCheckoutStartup });
}

export function accessAuthority(mode) {
  const authority = ACCESS_AUTHORITY[mode];
  if (!authority) throw new Error(`unknown access mode: ${String(mode)}`);
  return authority;
}

// The honest description the UI and the activity record must use.
export function describeAccessMode(mode) {
  const authority = accessAuthority(mode);
  return {
    mode,
    label: mode === 'trusted-full-host' ? 'Trusted full host' : mode,
    authority: { ...authority },
    doesNotImply: [...ACCESS_NON_IMPLICATIONS[mode]],
    // A host-capable session is never described as read-only, whatever its role.
    readOnly: !authority.writeHost && !authority.writeProject,
    hostCapable: authority.readHost || authority.writeHost || authority.runHostCommands,
  };
}

// The effective access a session actually has, given its target mode and its
// selected access mode. The two are combined field by field rather than by
// ranking whole modes: `host-diagnostics` and `current-branch` are not
// comparable in one order, and picking the "broader" mode would drop a write
// permission the target granted or add a read permission it did not.
export function describeEffectiveAccess({ targetMode, accessMode } = {}) {
  if (!ACCESS_MODES.includes(targetMode) && !ACCESS_MODES.includes(accessMode)) {
    throw new Error('effective access needs a known target or access mode');
  }
  const target = ACCESS_MODES.includes(targetMode) ? targetMode : 'read-only';
  const selected = ACCESS_MODES.includes(accessMode) ? accessMode : null;
  const base = describeAccessMode(target);
  if (selected === null) return { targetMode: target, accessMode: null, effectiveMode: target,
    ...base, source: 'target-mode' };
  const extra = describeAccessMode(selected);
  // Each authority field is the union of what the two modes permit. The result
  // names both sources so a mismatch is visible rather than blended.
  const authority = Object.fromEntries(Object.keys(base.authority).map((key) =>
    [key, base.authority[key] === true || extra.authority[key] === true]));
  const effectiveMode = selected === target ? target : `${target}+${selected}`;
  const currentCheckout = target === 'current-branch' || selected === 'current-branch';
  // A limitation from one source is not true of the combination when the
  // other source grants that capability. Preserve unrelated limitations.
  const granted = {
    'live host visibility': authority.readHost,
    'host writes': authority.writeHost || currentCheckout,
    'main-checkout writes': authority.writeHost || currentCheckout,
    'host writes outside the checkout': authority.writeHost,
    'arbitrary host shell': authority.runHostCommands,
  };
  const doesNotImply = [...new Set([...base.doesNotImply, ...extra.doesNotImply])]
    .filter(limitation => granted[limitation] !== true);
  return { targetMode: target, accessMode: selected, effectiveMode,
    mode: effectiveMode, label: `${base.label} + ${extra.label}`,
    authority, doesNotImply,
    readOnly: !authority.writeHost && !authority.writeProject,
    hostCapable: authority.readHost || authority.writeHost || authority.runHostCommands,
    source: 'target-mode+access-selection' };
}

// Which tool classes a mode declares. This is an inventory the route promises,
// not proof that a provider implements it; parity is measured per harness.
export function hostToolInventory({ accessMode } = {}) {
  const authority = accessAuthority(accessMode);
  return Object.freeze({
    projectRead: true,
    projectWrite: authority.writeProject,
    hostProcessInspection: authority.readHost,
    hostFileRead: authority.readHost,
    hostFileWrite: authority.writeHost,
    hostCommand: authority.runHostCommands,
    hostNetwork: authority.useHostNetwork,
    hostServices: authority.writeHost,
  });
}

// The host registers only runtime routes it can actually launch. The registry
// carries no model qualification or signed evidence; the owner's selection
// and the live session remain the authority for a particular launch.
export const UNSUPPORTED_ROUTE_REASON = 'no trusted-host launch path exists for this harness';
export const UNREGISTERED_ROUTE_REASON = 'no trusted-host route is registered for this harness';

export function createTrustedHostRoutes() {
  const routes = new Map();
  const runtimeDescriptors = new Map();
  // A refresh changes which descriptor new grants use. Keep the previously
  // selected descriptor for already granted sessions until this host exits.
  const retainedRoutes = new Map();
  const retainedRuntimes = new Map();
  const unsupported = new Map();
  function routesOfKind(kind) { return [...routes.values()].filter(route => route.kind === kind); }
  // The truthful state of one harness. `ready` is the only selectable state; a
  // harness that is unsupported, unregistered or held is reported with its
  // reason rather than omitted, and none of them falls back to a sandbox.
  function support(kind) {
    if (!isId(kind)) throw new TypeError('harness kind is malformed');
    const declared = unsupported.get(kind);
    if (declared) return Object.freeze({ kind, state: 'unsupported', selectable: false, routeId: null,
      reason: declared.reason });
    const ofKind = routesOfKind(kind);
    const ready = ofKind.find(route => route.launchReady === true && route.accessModes.includes('trusted-full-host'));
    if (ready) return Object.freeze({ kind, state: 'ready', selectable: true, routeId: ready.routeId,
      reason: null });
    if (ofKind.length) {
      // A launch-ready route for another mode is not a full-host route, and its
      // "ready" reason must not be shown as if it were.
      const candidate = ofKind[0];
      return Object.freeze({ kind, state: 'held', selectable: false, routeId: candidate.routeId,
        reason: candidate.launchReady ? 'the route does not offer trusted-full-host access'
          : candidate.launchReason });
    }
    return Object.freeze({ kind, state: 'unregistered', selectable: false, routeId: null,
      reason: UNREGISTERED_ROUTE_REASON });
  }
  return Object.freeze({
    // A harness with no real host launch path is declared, not left implicit, so
    // the owner sees an unavailable route instead of a silent sandbox.
    declareUnsupported(kind, { reason = UNSUPPORTED_ROUTE_REASON } = {}) {
      if (!isId(kind)) throw new TypeError('harness kind is malformed');
      if (typeof reason !== 'string' || !reason.trim() || reason.length > 256)
        throw new TypeError('unsupported reason is malformed');
      if (routesOfKind(kind).length) throw new TypeError('harness already has a registered route');
      unsupported.set(kind, Object.freeze({ kind, reason: reason.trim() }));
      return unsupported.get(kind);
    },
    support,
    supportMatrix(kinds = []) {
      const all = [...new Set([...kinds, ...[...routes.values()].map(route => route.kind),
        ...unsupported.keys()])];
      return all.map(support);
    },
    register(kind, { routeId = kind, accessModes, runtimeDigest,
      runtimeDescriptor = null, launchReady = false, launchReason = null, replace = false } = {}) {
      if (!isId(kind) || !isId(routeId)) throw new TypeError('route identity is malformed');
      if (unsupported.has(kind)) throw new TypeError('harness is declared unsupported');
      if (!HASH.test(runtimeDigest ?? '')) throw new TypeError('route needs a retained-runtime digest');
      if (!Array.isArray(accessModes) || !accessModes.length ||
          accessModes.some(mode => !ACCESS_MODES.includes(mode))) throw new TypeError('route access modes are invalid');
      if (typeof launchReady !== 'boolean' ||
          launchReason !== null && (typeof launchReason !== 'string' || !launchReason.trim() || launchReason.length > 256))
        throw new TypeError('route launch state is malformed');
      if (launchReady && (!isObject(runtimeDescriptor) || runtimeDescriptor.runtimeDigest !== runtimeDigest))
        throw new TypeError('ready route requires its matching runtime descriptor');
      if (routes.has(routeId) && (!replace || routes.get(routeId).kind !== kind))
        throw new TypeError('route id is already registered');
      const previous = routes.get(routeId);
      if (previous?.launchReady && launchReady && previous.runtimeDigest !== runtimeDigest) {
        retainedRoutes.set(routeId + ':' + previous.runtimeDigest, previous);
        retainedRuntimes.set(routeId + ':' + previous.runtimeDigest, runtimeDescriptors.get(routeId));
      } else if (!launchReady) {
        for (const key of retainedRoutes.keys()) {
          if (key.startsWith(routeId + ':')) {
            retainedRoutes.delete(key);
            retainedRuntimes.delete(key);
          }
        }
      }
      const route = Object.freeze({ id: routeId, kind, routeId,
        accessModes: Object.freeze([...new Set(accessModes)]), runtimeDigest, launchReady,
        launchReason: launchReady ? (launchReason?.trim() || TRUSTED_HOST_LAUNCH_READY) :
          (launchReason?.trim() || TRUSTED_HOST_LAUNCH_HOLD) });
      routes.set(routeId, route);
      if (runtimeDescriptor !== null) runtimeDescriptors.set(routeId, runtimeDescriptor);
      else runtimeDescriptors.delete(routeId);
      return route;
    },
    get: (routeId, digest = null) => {
      const current = routes.get(routeId);
      return digest == null || current?.runtimeDigest === digest ? current ?? null
        : retainedRoutes.get(routeId + ':' + digest) ?? null;
    },
    list: () => [...routes.values()].map(route => ({ ...route })),
    runtime: (routeId, digest = null) => {
      const current = routes.get(routeId);
      return digest == null || current?.runtimeDigest === digest ? runtimeDescriptors.get(routeId) ?? null
        : retainedRuntimes.get(routeId + ':' + digest) ?? null;
    },
  });
}

// Mint one owner selection from host state after the existing turn grant has
// accepted the exact tuple. The caller supplies a current-grant reader, never a
// complete selection object. P01 and immutable at-exec runtime binding remain
// separate. Only a route explicitly marked launch-ready enters the ACP launch
// path; every other qualified route remains held.
const TRUSTED_HOST_SUCCESSORS = new WeakMap();

export function isTrustedHostSuccessor(successor, selection) {
  return selection != null && TRUSTED_HOST_SUCCESSORS.get(successor) === selection;
}

const PACKAGE_SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

// Deterministic SemVer 2.0.0 precedence comparison (build metadata ignored).
function comparePackageSemver(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return null;
  const a = PACKAGE_SEMVER.exec(left), b = PACKAGE_SEMVER.exec(right);
  if (!a || !b) return null;
  for (let i = 1; i <= 3; i++) {
    const la = BigInt(a[i]), lb = BigInt(b[i]);
    if (la !== lb) return la > lb ? 1 : -1;
  }
  const pa = a[4] ?? null, pb = b[4] ?? null;
  if (pa === null && pb === null) return 0;
  if (pa === null) return 1;
  if (pb === null) return -1;
  const ia = pa.split('.'), ib = pb.split('.');
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    if (ia[i] === ib[i]) continue;
    const na = /^\d+$/.test(ia[i]), nb = /^\d+$/.test(ib[i]);
    if (na && nb) {
      const va = BigInt(ia[i]), vb = BigInt(ib[i]);
      if (va !== vb) return va > vb ? 1 : -1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else {
      return ia[i] > ib[i] ? 1 : -1;
    }
  }
  return ia.length === ib.length ? 0 : (ia.length > ib.length ? 1 : -1);
}

// Package updates must never downgrade, and a digest change at the same
// precedence (including build-metadata-only swaps) fails closed.
function packageUpdateCompatible(before, after) {
  if (!before || !after || before.agentKind !== after.agentKind) return false;
  if (!HASH.test(before.executableSha256 ?? '') || before.executableSha256 !== after.executableSha256) return false;
  const from = before.updatePackages, to = after.updatePackages;
  const validPackages = value => value !== null && typeof value === 'object' &&
    HASH.test(value.cliDigest ?? '') && HASH.test(value.adapterDigest ?? '');
  if (!validPackages(from) || !validPackages(to)) return false;
  const cliCmp = comparePackageSemver(to.cliVersion, from.cliVersion);
  const adapterCmp = comparePackageSemver(to.adapterVersion, from.adapterVersion);
  if (cliCmp === null || cliCmp < 0 || (cliCmp === 0 && from.cliDigest !== to.cliDigest)) return false;
  if (adapterCmp === null || adapterCmp < 0 || (adapterCmp === 0 && from.adapterDigest !== to.adapterDigest)) return false;
  return true;
}

// Only the native Claude installer changes a launch path on update. Accept
// exactly its observed CLI, within the installer slot bound by both proofs.
function sameRouteAfterUpdate(before, after, modelId = null) {
  if (!before?.updateAnchor || !after?.updateAnchor) return false;
  if (!modelSettingsUnchanged(before.updateIdentity, after.updateIdentity, modelId)) return false;
  if (before.agentKind !== after.agentKind) return false;
  const claude = before.agentKind === 'claude-code';
  if ((claude || before.agentKind === 'codex-acp') && !packageUpdateCompatible(before, after)) return false;
  if (claude && !evaluateRuntimeUpdate(before.updateIdentity, after.updateIdentity, modelId).ok) return false;
  const fixed = value => {
    const env = { ...value.env };
    if (claude) {
      const cli = value.updateIdentity.components.find(entry => entry.name === 'cli');
      if (!cli || cli.path !== env.CLAUDE_CODE_EXECUTABLE) return null;
      env.CLAUDE_CODE_EXECUTABLE = cli.slot;
    }
    return JSON.stringify([value.agentKind, value.updateAnchor, value.command,
      value.args, value.cwd, value.cwdMode ?? 'fixed',
      Object.entries(env).sort(([left], [right]) => left.localeCompare(right))]);
  };
  const original = fixed(before);
  return original !== null && original === fixed(after);
}

// What an adapter's runtime observation says an official update may and may not
// change. `fixed` digests every non-replaceable input of the runtime revision,
// `account` the signed-in account or profile (null when the runtime cannot
// observe it), and each component is one installed executable or package with
// the install location and owner an update has to stay within. An adapter whose
// owner settings can change one model at a time reports them as
// `modelSettings`, and a session names the `modelId` it was launched with.
const COMPONENT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const modelText = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
function normalizeModelSettings(value) {
  const { availableModels, behavesAs, customModel } = value ?? {};
  if (!(availableModels === null || Array.isArray(availableModels) && availableModels.length <= 256 &&
        availableModels.every(modelText)) ||
      !Array.isArray(behavesAs) || behavesAs.length > 256 ||
      !behavesAs.every(row => Array.isArray(row) && row.length === 2 && row.every(modelText)) ||
      !(customModel === null || modelText(customModel))) return null;
  return Object.freeze({
    availableModels: availableModels === null ? null : Object.freeze([...availableModels].sort()),
    behavesAs: Object.freeze(behavesAs.map(row => Object.freeze([...row])).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    customModel });
}

// What an alias means is decided inside Claude, so its name alone never shows
// that a row is about another model. Only two different full model IDs, or two
// different family names, are certainly apart.
const FULL_CLAUDE_MODEL = /^claude-.*\d/u, CLAUDE_FAMILY = /^(?:opus|sonnet|haiku|fable)$/u;
function mayBeSameClaudeModel(left, right) {
  const [a, b] = [left, right].map(id => id.replace(/\[1m\]$/iu, '').toLowerCase());
  return a === b || ![FULL_CLAUDE_MODEL, CLAUDE_FAMILY].some(kind => kind.test(a) && kind.test(b));
}

// Whether the owner's model settings still mean the same for one model. Without
// a model, or when a setting may reach it indirectly, everything has to match.
function modelSettingsUnchanged(before, after, modelId = null) {
  const from = before?.modelSettings, to = after?.modelSettings;
  if (from === undefined && to === undefined) return true;
  if (from === undefined || to === undefined) return false;
  if (JSON.stringify(from) === JSON.stringify(to)) return true;
  if (!modelText(modelId)) return false;
  const effective = settings => JSON.stringify([
    settings.availableModels === null || settings.availableModels.includes(modelId) ? 'allowed' : settings.availableModels,
    settings.behavesAs.filter(([model]) => mayBeSameClaudeModel(model, modelId)),
    settings.customModel === modelId]);
  return effective(from) === effective(to);
}

export function normalizeRuntimeUpdateIdentity(value) {
  if (value === null || typeof value !== 'object' || !HASH.test(value.fixed ?? '') ||
      !(value.account === null || HASH.test(value.account ?? '')) ||
      !Array.isArray(value.components) || value.components.length < 1 || value.components.length > 16) return null;
  const absolute = file => typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file;
  const components = [];
  for (const entry of value.components) {
    if (!COMPONENT_NAME.test(entry?.name ?? '') || !absolute(entry.path) || !absolute(entry.slot) ||
        !(entry.path === entry.slot || entry.path.startsWith(entry.slot + path.sep)) ||
        !Number.isSafeInteger(entry.owner) || entry.owner < 0 || !HASH.test(entry.sha256 ?? '') ||
        components.some(seen => seen.name === entry.name || seen.path === entry.path)) return null;
    components.push(Object.freeze({ name: entry.name, path: entry.path, slot: entry.slot,
      owner: entry.owner, sha256: entry.sha256 }));
  }
  components.sort((left, right) => left.name < right.name ? -1 : 1);
  const modelSettings = value.modelSettings === undefined ? undefined : normalizeModelSettings(value.modelSettings);
  if (modelSettings === null || value.modelId !== undefined && !modelText(value.modelId)) return null;
  return Object.freeze({ fixed: value.fixed, account: value.account, components: Object.freeze(components),
    ...(modelSettings === undefined ? {} : { modelSettings }),
    ...(value.modelId === undefined ? {} : { modelId: value.modelId }) });
}

// The one policy for continuing a retained session across a runtime update,
// for every adapter and for both sandboxed and host-access sessions. Missing
// evidence is a refusal, never a provider exemption.
export function evaluateRuntimeUpdate(before, after, modelId = before?.modelId ?? null) {
  const refuse = reason => ({ ok: false, reason });
  const [from, to] = [before, after].map(value => normalizeRuntimeUpdateIdentity(value ?? null));
  if (from === null || to === null) return refuse('update-identity-unavailable');
  if (from.account === null || to.account === null) return refuse('account-evidence-unavailable');
  if (from.account !== to.account) return refuse('account-changed');
  if (from.fixed !== to.fixed) return refuse('fixed-inputs-changed');
  const places = identity => JSON.stringify(identity.components.map(({ name, slot, owner }) => [name, slot, owner]));
  if (places(from) !== places(to)) return refuse('component-location-changed');
  if (!modelSettingsUnchanged(from, to, modelId)) return refuse('model-settings-changed');
  return { ok: true, reason: null };
}

// A host route also binds its launch fields. A component's own path and digest
// may move with it wherever the launch names them; nothing else may.
function sameLaunchAfterUpdate(before, after, modelId) {
  if (!evaluateRuntimeUpdate(before?.updateIdentity, after?.updateIdentity, modelId).ok) return false;
  if (['claude-code', 'codex-acp'].includes(before.agentKind) && !packageUpdateCompatible(before, after)) return false;
  const shape = ({ updateIdentity: { components }, ...launch }) => {
    const moved = new Map(components.flatMap(entry =>
      [[entry.path, `component:${entry.name}`], [entry.sha256, `component:${entry.name}:sha256`]]));
    const fixed = value => moved.get(value) ?? value;
    return JSON.stringify([launch.agentKind, fixed(launch.command),
      moved.has(launch.command) ? null : launch.executableSha256, launch.args.map(fixed),
      launch.cwd, launch.cwdMode ?? 'fixed', Object.entries(launch.env)
        .map(([name, value]) => [name, fixed(value)]).sort(([left], [right]) => left < right ? -1 : 1)]);
  };
  return shape(before) === shape(after);
}

// Proof that a runtime revision belongs to an in-place update of the retained
// runtime a live session was launched on. Both that runtime and the target
// (the current route unless toDigest names a retained one) must still be
// launch-ready, so disabling the route ends continuation. Without `live` this
// answers whether the earlier grant may launch the updated runtime instead.
// A new turn may select an already refreshed executable while the picker
// still carries older catalog revisions. No executable changes in this case.
// Require the exact approved launch digest AND the adapter's fresh proof.
export function selectedRuntimeIsCurrent(routes, held, revision, freshlyVerified = false) {
  const route = routes?.get?.(held.routeId);
  if (!revision || !held.runtimeDigest || route?.launchReady !== true ||
      route.kind !== held.agentKind || !route.accessModes.includes('trusted-full-host') ||
      route.runtimeDigest !== held.runtimeDigest) return false;
  const descriptor = routes.runtime(held.routeId, held.runtimeDigest);
  return descriptor?.agentKind === held.agentKind &&
    (descriptor.runtimeRevision == null ? freshlyVerified === true : descriptor.runtimeRevision === revision);
}

export function isTrustedHostRuntimeUpdate({ routes, routeId, fromDigest, fromRevision,
  live = false, fromIdentity = null, toDigest = null, toRevision, modelId: selectedModel = null } = {}) {
  const current = routes?.get?.(routeId) ?? null;
  const from = routes?.get?.(routeId, fromDigest) ?? null;
  const to = toDigest === null ? current : routes?.get?.(routeId, toDigest) ?? null;
  if ([current, from, to].some(route => route?.launchReady !== true ||
      !route.accessModes?.includes('trusted-full-host'))) return false;
  const before = routes.runtime(routeId, from.runtimeDigest);
  const after = routes.runtime(routeId, to.runtimeDigest);
  // The same launch digest can be registered again under another account, so
  // the evidence the session itself was launched with has to agree.
  const { modelId = selectedModel, ...launchedIdentity } = fromIdentity ?? {};
  if (fromIdentity !== null && JSON.stringify(launchedIdentity) !== JSON.stringify(before?.updateIdentity)) return false;
  // updateAnchor only lets a new launch follow the update. It says nothing
  // about the account, so it never continues a live session.
  return (live ? sameLaunchAfterUpdate(before, after, modelId) : sameRouteAfterUpdate(before, after, modelId)) &&
    before.runtimeRevision !== undefined && before.runtimeRevision === fromRevision &&
    after.runtimeRevision !== undefined && after.runtimeRevision === toRevision;
}

// Derive launch authority for the same route after its executable was updated
// in place. The owner's selection is left untouched (live sessions stay on its
// retained runtime) and remains the only authority: the successor is current
// only while it is, and is revoked with it.
export function succeedTrustedHostSelection({ selection, routes, fromRevision, toRevision } = {}) {
  const refuse = reason => ({ ok: false, reason, selection: null });
  let held;
  try { selection.assertCurrent(); held = selection.snapshot(); }
  catch { return refuse('current-grant-mismatch'); }
  const route = routes?.get?.(held.routeId) ?? null;
  if (route?.launchReady !== true || route.kind !== held.agentKind ||
      !route.accessModes?.includes('trusted-full-host')) return refuse('route-unavailable');
  if (route.runtimeDigest === held.runtimeDigest) return refuse('route-runtime-unchanged');
  const before = routes.runtime(held.routeId, held.runtimeDigest);
  const after = routes.runtime(held.routeId, route.runtimeDigest);
  if (!before?.updateAnchor || !after?.updateAnchor) return refuse('update-identity-unavailable');
  if (!sameRouteAfterUpdate(before, after, held.modelId)) return refuse('runtime-changed-beyond-executable');
  if (before.runtimeRevision === undefined || before.runtimeRevision !== fromRevision ||
      after.runtimeRevision === undefined || after.runtimeRevision !== toRevision)
    return refuse('runtime-revision-mismatch');
  const agentConfig = { kind: held.agentKind, modelId: held.modelId, effortId: held.effortId,
    ...(Object.hasOwn(held, 'deepSeekTeamwork') ? { deepSeekTeamwork: held.deepSeekTeamwork } : {}) };
  const created = createTrustedHostSelection({
    currentGrant: () => {
      let active = true;
      try { selection.assertCurrent(); } catch { active = false; }
      return { active, taskId: held.taskId, turnId: held.turnId, ownerEpoch: held.ownerEpoch,
        agentConfigs: [agentConfig] };
    },
    route, agentConfig, osUid: held.osUid, bootId: held.bootId, sharedBrowser: held.sharedBrowser,
  });
  if (!created.ok) return refuse(created.reason);
  selection.signal.addEventListener('abort',
    () => created.selection.revoke('the owner revoked this trusted-host selection'), { once: true });
  TRUSTED_HOST_SUCCESSORS.set(created.selection, selection);
  return created;
}

export function createTrustedHostSelection({
  currentGrant, route, agentConfig, osUid, bootId,
  now = () => Date.now(), ttlMs = null, sharedBrowser = false,
} = {}) {
  if (typeof sharedBrowser !== 'boolean') return { ok: false, reason: 'malformed-host-selection', selection: null };
  if (typeof currentGrant !== 'function' || !Number.isSafeInteger(osUid) || osUid < 0 ||
      !isId(bootId) || ttlMs !== null && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) {
    return { ok: false, reason: 'malformed-host-selection', selection: null };
  }
  if (!isObject(agentConfig) || !isId(agentConfig.kind) ||
      !isModelId(agentConfig.modelId) || !isId(agentConfig.effortId)) {
    return { ok: false, reason: 'malformed-agent-config', selection: null };
  }
  const createdAt = now();
  if (!Number.isSafeInteger(createdAt) || ttlMs !== null && !Number.isSafeInteger(createdAt + ttlMs)) {
    return { ok: false, reason: 'host-clock-unavailable', selection: null };
  }
  if (!isObject(route) || !isId(route.routeId) || !isId(route.kind) ||
      route.kind !== agentConfig.kind || !Array.isArray(route.accessModes) ||
      !route.accessModes.includes('trusted-full-host') || route.launchReady !== true ||
      !HASH.test(route.runtimeDigest ?? '')) {
    return { ok: false, reason: 'route-unavailable', selection: null };
  }
  const grant = currentGrant();
  if (!isObject(grant) || grant.active !== true || !isId(grant.taskId) || !isId(grant.turnId) ||
      !Number.isSafeInteger(grant.ownerEpoch) || grant.ownerEpoch < 1 ||
      !Array.isArray(grant.agentConfigs) ||
      !grant.agentConfigs.some((config) => JSON.stringify(config) === JSON.stringify(agentConfig))) {
    return { ok: false, reason: 'current-grant-mismatch', selection: null };
  }
  const launchReady = route.launchReady === true;
  const state = {
    selectionId: `trusted_${randomUUID().replaceAll('-', '')}`,
    accessMode: 'trusted-full-host',
    routeId: route.routeId,
    agentKind: route.kind,
    modelId: agentConfig.modelId,
    effortId: agentConfig.effortId,
    ...(typeof agentConfig.deepSeekTeamwork === 'boolean' ? { deepSeekTeamwork: agentConfig.deepSeekTeamwork } : {}),
    taskId: grant.taskId,
    turnId: grant.turnId,
    bootId,
    ownerEpoch: grant.ownerEpoch,
    osUid,
    sharedBrowser,
    runtimeDigest: route.runtimeDigest,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: ttlMs === null ? Number.MAX_SAFE_INTEGER : createdAt + ttlMs,
    revokedAt: null,
    revokedReason: null,
    launchState: launchReady ? 'ready' : 'held',
    launchReason: launchReady ? (route.launchReason ?? TRUSTED_HOST_LAUNCH_READY) :
      TRUSTED_HOST_LAUNCH_HOLD,
  };
  function snapshot() { return Object.freeze({ ...state }); }
  // The selection's own revocation signal. A capability derived from this
  // selection stops when the owner revokes it, without waiting for another
  // browser call.
  const revocation = new AbortController();
  function revoke(reason = 'owner-revoked') {
    if (state.revokedAt === null) {
      state.revokedAt = new Date(now()).toISOString();
      state.revokedReason = trimmedReason(reason);
      state.launchState = 'revoked';
      state.launchReason = 'the owner revoked this trusted-host selection';
      try { revocation.abort(new Error('trusted-host selection was revoked')); } catch { /* already aborted */ }
    }
    return snapshot();
  }
  function assertCurrent() {
    if (state.revokedAt !== null) throw new Error('trusted-host selection was revoked');
    if (now() >= state.expiresAt) throw new Error('trusted-host selection expired');
    const observed = currentGrant();
    if (!isObject(observed) || observed.active !== true || observed.taskId !== state.taskId ||
        observed.turnId !== state.turnId || observed.ownerEpoch !== state.ownerEpoch ||
        !Array.isArray(observed.agentConfigs) ||
        !observed.agentConfigs.some((config) => config.kind === state.agentKind &&
          config.modelId === state.modelId && config.effortId === state.effortId &&
          (!Object.hasOwn(state, 'deepSeekTeamwork') || (config.deepSeekTeamwork === true) === state.deepSeekTeamwork))) {
      throw new Error('trusted-host selection current grant changed');
    }
    return true;
  }
  const handle = Object.freeze({ snapshot, revoke, assertCurrent, signal: revocation.signal });
  TRUSTED_HOST_SELECTIONS.add(handle);
  return { ok: true, reason: null, selection: handle };
}

function trimmedReason(value) {
  if (typeof value !== 'string') return 'owner-revoked';
  const reason = value.trim();
  return reason.length > 0 ? reason.slice(0, 160) : 'owner-revoked';
}

function deny(reason, detail, extra = {}) {
  return { ok: false, reason, detail: detail ?? null, accessMode: null, authority: null, inventory: null, ...extra };
}

// Authorize one action against the recorded selection and the live session.
//
// `selection` is host state: the owner's recorded choice. `session` is the live
// session record. `request` names only what is being attempted; anything in it
// that looks like authority is ignored, and a role label or read-only proof is
// an explicit refusal rather than a fallback.
export function authorizeTrustedHost({ selection, session, request, routes, now = () => Date.now(),
  activeSessions = [], hostAdmission = null } = {}) {
  if (!isObject(selection) && !isObject(session)) return deny('no-selection');
  if (!isObject(request) || !isId(request.operation)) return deny('malformed-request');
  // A role name, a prompt, or a read-only admission is never authority.
  if (request.roleLabel !== undefined && !isId(request.roleLabel)) return deny('malformed-request');
  if (!isObject(selection)) {
    if (request.roleLabel !== undefined) return deny('role-label-not-authority', request.roleLabel);
    if (request.readOnlyProof !== undefined) return deny('read-only-proof-not-authority');
    return deny('no-selection');
  }
  if (!isObject(session)) return deny('no-selection');
  // The live session is the host's record of the running conversation. A grant
  // that cannot name it cannot be reconciled against it later, so it is a
  // malformed request rather than a grant with an empty identifier.
  if (!isId(session.sessionId)) return deny('malformed-request', 'sessionId');

  const required = ['selectionId', 'routeId', 'agentKind', 'effortId', 'taskId', 'turnId', 'bootId'];
  for (const field of required) if (!isId(selection[field])) return deny('malformed-request', field);
  if (!isModelId(selection.modelId)) return deny('malformed-request', 'modelId');
  if (!ACCESS_MODES.includes(selection.accessMode)) return deny('malformed-request', 'accessMode');
  if (!Number.isSafeInteger(selection.ownerEpoch) || selection.ownerEpoch < 1) {
    return deny('malformed-request', 'ownerEpoch');
  }
  if (!Number.isSafeInteger(selection.expiresAt)) return deny('malformed-request', 'expiresAt');

  if (selection.revoked === true) return deny('grant-revoked', selection.selectionId);
  if (now() >= selection.expiresAt) return deny('selection-expired', selection.selectionId);
  // A selection recorded under another boot is not authority after a restart.
  if (selection.bootId !== session.bootId) return deny('selection-stale-boot', selection.bootId);
  if (isObject(session.supersededBy) && session.supersededBy.selectionId !== selection.selectionId) {
    return deny('selection-superseded', session.supersededBy.selectionId);
  }
  if (session.selectionId !== selection.selectionId) return deny('selection-unknown', session.selectionId ?? null);

  // Every binding must match exactly. A near miss is a refusal, not a fallback.
  for (const [field, reason] of [['routeId', 'route-mismatch'], ['agentKind', 'agent-mismatch'], ['modelId', 'model-mismatch'],
    ['effortId', 'effort-mismatch'], ['taskId', 'task-mismatch'], ['turnId', 'turn-mismatch']]) {
    if (selection[field] !== session[field]) return deny(reason, `${selection[field]} != ${session[field]}`);
  }
  if (selection.ownerEpoch !== session.ownerEpoch) return deny('owner-epoch-mismatch');
  if (request.accessMode !== undefined && request.accessMode !== selection.accessMode) {
    return deny('access-mode-mismatch', request.accessMode);
  }
  if (!isObject(session.osIdentity) || !Number.isSafeInteger(session.osIdentity.uid) ||
      session.osIdentity.uid < 0 || !isObject(request.osIdentity) ||
      request.osIdentity.uid !== session.osIdentity.uid) {
    return deny('os-identity-mismatch');
  }

  const route = routes?.get?.(selection.routeId, selection.runtimeDigest ?? null) ?? null;
  if (!route || route.launchReady !== true) return deny('route-unavailable', selection.agentKind);
  if (route.kind !== selection.agentKind || route.routeId !== selection.routeId) {
    return deny('route-mismatch', route.routeId);
  }
  if (!route.accessModes.includes(selection.accessMode)) return deny('route-unavailable', selection.accessMode);

  // Concurrent trusted sessions need distinct declared targets or an exact
  // shared checkout with host-managed prompt reservations. A public hash of
  // session IDs cannot confer overlap approval.
  let workspaceClaim = null;
  if (session.workspaceClaim !== undefined && session.workspaceClaim !== null) {
    const normalized = normalizeWorkspaceClaim(session.workspaceClaim);
    if (!normalized.ok) return deny('malformed-request', normalized.reason);
    workspaceClaim = normalized.claim;
  }
  const overlap = findTrustedHostOverlap({ claim: workspaceClaim, sessionId: session.sessionId,
    activeSessions });
  if (overlap.blocking.length) {
    return deny('concurrency-refused', overlap.blocking.map((entry) => entry.sessionId).join(','),
      { blocking: overlap.blocking });
  }

  // Host admission is the host's own decision about this exact launch. It is
  // synchronous and fails closed: a throw, a promise or anything other than an
  // explicit `ok: true` is a refusal.
  if (hostAdmission !== null) {
    let verdict = null;
    try {
      verdict = hostAdmission(Object.freeze({
        selectionId: selection.selectionId, routeId: selection.routeId, agentKind: selection.agentKind,
        modelId: selection.modelId, effortId: selection.effortId, taskId: selection.taskId,
        turnId: selection.turnId, sessionId: session.sessionId, accessMode: selection.accessMode,
        workspaceClaim, coexisting: Object.freeze([...overlap.coexisting]),
      }));
    } catch { verdict = null; }
    if (!isObject(verdict) || verdict.ok !== true || typeof verdict.then === 'function') {
      return deny('host-admission-refused',
        isObject(verdict) && typeof verdict.reason === 'string' ? verdict.reason.slice(0, 160) : null);
    }
  }

  const authority = accessAuthority(selection.accessMode);
  const granted = Object.freeze({
    ok: true,
    reason: null,
    detail: null,
    selectionId: selection.selectionId,
    routeId: selection.routeId,
    taskId: selection.taskId,
    turnId: selection.turnId,
    sessionId: session.sessionId,
    bootId: selection.bootId,
    ownerEpoch: selection.ownerEpoch,
    agentKind: selection.agentKind,
    modelId: selection.modelId,
    effortId: selection.effortId,
    osUid: session.osIdentity.uid,
    expiresAt: selection.expiresAt,
    accessMode: selection.accessMode,
    authority: Object.freeze({ ...authority }),
    inventory: hostToolInventory({ accessMode: selection.accessMode }),
    // Overlapping sessions are refused above, so this stays empty; the sessions
    // that were checked and found disjoint are listed separately.
    overlap: Object.freeze([]),
    coexisting: Object.freeze([...overlap.coexisting]),
    workspaceClaim,
    overlapBasis: WORKSPACE_CLAIM_BASIS,
    hostWideNonOverlapProven: false,
    runtimeDigest: route.runtimeDigest,
  });
  TRUSTED_HOST_AUTHORIZATIONS.add(granted);
  return granted;
}

// A launch must use the mode it was authorized for. A confined launch is never
// silently substituted for a host launch, and a failed host launch never falls
// back to a confined one.
export function assertLaunchAccess({ authorized, attempted } = {}) {
  if (!isObject(authorized) || authorized.ok !== true) {
    return { ok: false, reason: 'not-authorized', accessMode: null };
  }
  if (!ACCESS_MODES.includes(attempted)) return { ok: false, reason: 'unknown-attempted-mode', accessMode: null };
  if (attempted !== authorized.accessMode) {
    return { ok: false, reason: 'access-mode-mismatch', accessMode: attempted,
      authorizedMode: authorized.accessMode };
  }
  return { ok: true, reason: null, accessMode: attempted };
}

// A revoked selection stops new work at once, but an already running process is
// not stopped by that fact. Termination is a separate, observed claim.
export function createTrustedHostSession({ selection, session, now = () => Date.now() } = {}) {
  if (!isObject(selection) || !isObject(session)) throw new TypeError('session and selection are required');
  if (!isObject(session.osIdentity) || !Number.isSafeInteger(session.osIdentity.uid) || session.osIdentity.uid < 0)
    throw new TypeError('session requires an observed OS uid');
  if (!isId(session.sessionId)) throw new TypeError('session requires a session id');
  if (!isId(selection.routeId) || !isId(session.routeId) || selection.routeId !== session.routeId)
    throw new TypeError('session and selection require one exact route id');
  if (!ACCESS_MODES.includes(selection.accessMode)) throw new TypeError('selection requires a known access mode');
  let workspaceClaim = null;
  if (session.workspaceClaim !== undefined && session.workspaceClaim !== null) {
    const normalized = normalizeWorkspaceClaim(session.workspaceClaim);
    if (!normalized.ok) throw new TypeError(`session workspace claim is invalid: ${normalized.reason}`);
    workspaceClaim = normalized.claim;
  }
  const state = {
    selectionId: selection.selectionId,
    routeId: selection.routeId,
    sessionId: session.sessionId,
    workspaceClaim,
    taskId: selection.taskId,
    turnId: selection.turnId,
    bootId: session.bootId,
    ownerEpoch: session.ownerEpoch,
    agentKind: session.agentKind,
    modelId: session.modelId,
    effortId: session.effortId,
    osUid: session.osIdentity.uid,
    accessMode: selection.accessMode,
    startedAt: new Date(now()).toISOString(),
    revokedAt: null,
    process: null,
    termination: { confirmed: false, reason: 'not-attempted', observedAt: null },
  };

  function bindProcess({ pid, startTicks, bootId, processGroupId, sessionId: sid } = {}) {
    if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(startTicks) || startTicks < 1) {
      throw new TypeError('process identity needs a pid and start ticks');
    }
    if (state.revokedAt !== null) throw new Error('cannot bind a process after revocation');
    state.process = { pid, startTicks, bootId: bootId ?? session.bootId,
      processGroupId: processGroupId ?? pid, sessionId: sid ?? pid };
    return { ...state.process };
  }

  // Revocation is immediate for new work and says nothing about the process.
  function revoke() {
    if (state.revokedAt === null) state.revokedAt = new Date(now()).toISOString();
    return { revoked: true, revokedAt: state.revokedAt, terminationConfirmed: state.termination.confirmed };
  }

  function mayStartWork({ currentSelection = null } = {}) {
    if (state.revokedAt !== null || selection.revoked === true) return { ok: false, reason: 'grant-revoked' };
    for (const field of ['selectionId', 'routeId', 'taskId', 'turnId', 'bootId', 'ownerEpoch',
      'agentKind', 'modelId', 'effortId']) {
      if (selection[field] !== state[field] || session[field] !== state[field])
        return { ok: false, reason: 'session-binding-changed' };
    }
    if (session.osIdentity?.uid !== state.osUid || session.sessionId !== state.sessionId)
      return { ok: false, reason: 'session-binding-changed' };
    if (currentSelection === null) {
      if (now() >= selection.expiresAt) return { ok: false, reason: 'selection-expired' };
    } else {
      // The process and provider session survive a turn. New work needs a
      // fresh, host-minted grant for the same session identity, not the
      // expired or superseded selection that originally launched the process.
      if (!isTrustedHostSelection(currentSelection)) return { ok: false, reason: 'current-selection-invalid' };
      let current;
      try { currentSelection.assertCurrent(); current = currentSelection.snapshot(); }
      catch { return { ok: false, reason: 'current-selection-invalid' }; }
      if (current.launchState !== 'ready' || current.revokedAt !== null || now() >= current.expiresAt)
        return { ok: false, reason: 'current-selection-invalid' };
      for (const field of ['routeId', 'taskId', 'bootId', 'agentKind', 'modelId', 'effortId',
        'osUid', 'accessMode']) {
        if (current[field] !== state[field]) return { ok: false, reason: 'session-binding-changed' };
      }
    }
    return { ok: true, reason: null };
  }

  // `scan` is the host's owned-group observation. Without it, or with members or
  // conflicts still present, termination stays unconfirmed.
  function observeTermination({ scan, procRoot = '/proc' } = {}) {
    const observedAt = new Date(now()).toISOString();
    if (state.process === null) {
      state.termination = { confirmed: false, reason: 'no-bound-process', observedAt };
      return { ...state.termination };
    }
    if (typeof scan !== 'function') {
      state.termination = { confirmed: false, reason: 'no-observation', observedAt };
      return { ...state.termination };
    }
    let result;
    try {
      result = scan({ processGroupId: state.process.processGroupId, sessionId: state.process.sessionId, procRoot });
    } catch (error) {
      state.termination = { confirmed: false, reason: 'observation-failed', observedAt,
        detail: error instanceof Error ? error.message : String(error) };
      return { ...state.termination };
    }
    if (!isObject(result) || !Array.isArray(result.members) || !Array.isArray(result.conflicts)) {
      state.termination = { confirmed: false, reason: 'observation-malformed', observedAt };
      return { ...state.termination };
    }
    // A process that shares the group but not the session is not owned, so it
    // cannot be counted as clean either.
    if (result.conflicts.length) {
      state.termination = { confirmed: false, reason: 'ambiguous-identity', observedAt,
        conflicts: result.conflicts.length };
      return { ...state.termination };
    }
    if (result.members.length) {
      state.termination = { confirmed: false, reason: 'descendants-remain', observedAt,
        members: result.members.length };
      return { ...state.termination };
    }
    // A process in the same session but its own process group is a job-control
    // child the group signal does not reach. It is not proof of exit.
    if (Array.isArray(result.escaped) && result.escaped.length) {
      state.termination = { confirmed: false, reason: 'escaped-descendants', observedAt,
        escaped: result.escaped.length };
      return { ...state.termination };
    }
    // A bound process whose identity no longer matches is not proof of exit.
    if (state.process.bootId !== session.bootId) {
      state.termination = { confirmed: false, reason: 'stale-boot', observedAt };
      return { ...state.termination };
    }
    // A process can leave both its original session and process group with
    // setsid. Until the host records and scans a durable containment scope,
    // an empty process-group scan cannot prove that all descendants stopped.
    state.termination = { confirmed: false, reason: 'confinement-unproven', observedAt };
    return { ...state.termination };
  }

  const handle = Object.freeze({
    bindProcess,
    revoke,
    mayStartWork,
    observeTermination,
    snapshot: () => ({ ...state, process: state.process === null ? null : { ...state.process },
      termination: { ...state.termination } }),
  });
  TRUSTED_HOST_SESSIONS.add(handle);
  return handle;
}

// Shared adapter side of the policy. An adapter records what each process was
// launched from, reports it through these hooks, and asks before every prompt.
export function launchedRuntime(proof, trustedHost = null, modelId = undefined) {
  const held = trustedHost === null ? null : trustedHost.selection?.snapshot?.() ?? null;
  // A host session without a readable selection keeps hostAccess, so it can
  // never be continued under the sandboxed rule.
  return Object.freeze({ runtimeRevision: proof.runtimeRevision, hostAccess: trustedHost !== null,
    routeId: held?.routeId ?? null, runtimeDigest: held?.runtimeDigest ?? null,
    updateIdentity: normalizeRuntimeUpdateIdentity(proof.updateIdentity == null || modelId === undefined
      ? proof.updateIdentity ?? null : { ...proof.updateIdentity, modelId }) });
}

// `observe` returns the verified installed runtime proof, or null. Observing
// never adopts it.
export function liveRuntimeHooks({ liveSession, observe }) {
  return {
    liveHostRuntime: childId => {
      const session = liveSession(childId);
      return session?.launchedRuntime && !session.cancelIntent
        ? { sessionId: session.sessionId, ...session.launchedRuntime } : null;
    },
    installedHostRuntime: async childId => {
      const proof = liveSession(childId)?.launchedRuntime ? await observe() : null;
      return proof == null ? null
        : { runtimeRevision: proof.runtimeRevision, updateIdentity: proof.updateIdentity ?? null };
    },
  };
}

export async function liveRuntimeCurrent(launched, proof, verifyRuntimeUpdate) {
  return proof.runtimeRevision === launched.runtimeRevision ||
    (typeof verifyRuntimeUpdate === 'function' &&
      await verifyRuntimeUpdate(proof.runtimeRevision, proof.updateIdentity ?? null) === true);
}
