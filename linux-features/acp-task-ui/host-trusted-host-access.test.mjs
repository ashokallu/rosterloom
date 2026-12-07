import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ACCESS_AUTHORITY, ACCESS_MODES, DENIAL_REASONS, TRUSTED_HOST_SCHEMA,
  accessAuthority, assertLaunchAccess, authorizeTrustedHost, createTrustedHostRoutes,
  createTrustedHostSelection, createTrustedHostSession, describeAccessMode, describeEffectiveAccess, hostToolInventory,
  isTrustedHostSession,
  overlapAuthorizationDigest,
  bindTrustedHostCheckoutReservation, trustedHostCheckoutClaimForLaunch,
  TRUSTED_HOST_BLOCKING_STATES, WORKSPACE_TARGET_MODES, createTrustedHostActiveRegistry,
  attestIsolatedWorkspaceClaim, findTrustedHostOverlap, normalizeWorkspaceClaim, workspaceClaimsOverlap,
  trustedWorkspaceIdentity, assertTrustedWorkspaceIdentity,
} from './host-trusted-host-access.mjs';

test('a trusted workspace identity rejects replacement at the same path', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'checkout');
  await mkdir(checkout);
  const identity = trustedWorkspaceIdentity(checkout);
  assert.equal(assertTrustedWorkspaceIdentity(checkout, identity), true);
  await rename(checkout, path.join(root, 'previous'));
  await mkdir(checkout);
  assert.throws(() => assertTrustedWorkspaceIdentity(checkout, identity), /identity changed/);
  assert.throws(() => assertTrustedWorkspaceIdentity(checkout, undefined), /identity changed/);
});

const HASH = 'a'.repeat(64);
const BOOT = 'boot-9c1f';

function routes() {
  const registry = createTrustedHostRoutes();
  registry.register('mcode', { routeId: 'mcode-trusted', runtimeDigest: HASH,
    accessModes: ['trusted-full-host', 'host-diagnostics'],
    runtimeDescriptor: { runtimeDigest: HASH }, launchReady: true });
  return registry;
}

function selection(overrides = {}) {
  return {
    selectionId: 'sel-1', routeId: 'mcode-trusted', agentKind: 'mcode',
    modelId: 'minimax/MiniMax-M3.1-Flash',
    effortId: 'max', taskId: 'task-1', turnId: 'turn-1', bootId: BOOT,
    accessMode: 'trusted-full-host', ownerEpoch: 2, expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

function session(overrides = {}) {
  return {
    sessionId: 'sess-1', selectionId: 'sel-1', routeId: 'mcode-trusted', agentKind: 'mcode',
    modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max', taskId: 'task-1', turnId: 'turn-1',
    bootId: BOOT, ownerEpoch: 2, osIdentity: { uid: 1000 }, state: 'running',
    ...overrides,
  };
}

// The session records an OS identity, so every request must match it.
const request = (overrides = {}) => ({ operation: 'host-command', osIdentity: { uid: 1000 }, ...overrides });

test('the access vocabulary is fixed and every mode declares what it does not imply', () => {
  assert.equal(TRUSTED_HOST_SCHEMA, 1);
  assert.deepEqual([...ACCESS_MODES], ['read-only', 'isolated-worktree', 'current-branch',
    'host-diagnostics', 'trusted-full-host']);
  for (const mode of ACCESS_MODES) {
    const described = describeAccessMode(mode);
    assert.equal(described.mode, mode);
    assert.ok(described.doesNotImply.length > 0, mode);
    // Full host is the user's ordinary authority, never root.
    assert.equal(described.authority.impliesRoot, false, mode);
  }
  // The three confined modes cannot reach the host.
  for (const mode of ['read-only', 'isolated-worktree', 'current-branch']) {
    const authority = accessAuthority(mode);
    assert.equal(authority.readHost, false, mode);
    assert.equal(authority.runHostCommands, false, mode);
  }
  assert.equal(accessAuthority('host-diagnostics').readHost, true);
  assert.equal(accessAuthority('host-diagnostics').writeHost, false);
  assert.equal(accessAuthority('trusted-full-host').writeHost, true);
  assert.throws(() => accessAuthority('root'), /unknown access mode/);
  assert.ok(DENIAL_REASONS.includes('role-label-not-authority'));
  assert.ok(DENIAL_REASONS.includes('read-only-proof-not-authority'));
});

test('a host-capable session is never described as read-only', () => {
  const full = describeAccessMode('trusted-full-host');
  assert.equal(full.readOnly, false);
  assert.equal(full.hostCapable, true);
  // The diagnostics mode reads the host but writes nothing, so it is read-only
  // in the only sense that matters: no writes anywhere.
  const diagnostics = describeAccessMode('host-diagnostics');
  assert.equal(diagnostics.readOnly, true);
  assert.equal(diagnostics.hostCapable, true);
  // An effective-access description names which mode supplied the authority.
  const effective = describeEffectiveAccess({ targetMode: 'read-only', accessMode: 'trusted-full-host' });
  // The effective mode names both sources; a single mode label would hide
  // which one granted which authority.
  assert.equal(effective.effectiveMode, 'read-only+trusted-full-host');
  assert.equal(effective.source, 'target-mode+access-selection');
  assert.equal(effective.readOnly, false);
  const confined = describeEffectiveAccess({ targetMode: 'isolated-worktree', accessMode: 'isolated-worktree' });
  assert.equal(confined.effectiveMode, 'isolated-worktree');
  assert.equal(confined.source, 'target-mode+access-selection');
  assert.equal(confined.hostCapable, false);
  assert.throws(() => describeEffectiveAccess({ targetMode: 'nope' }), /known target or access mode/);
});

test('combined access never lists granted authority as a non-implication', () => {
  const full = describeEffectiveAccess({ targetMode: 'isolated-worktree', accessMode: 'trusted-full-host' });
  assert.equal(full.authority.writeHost, true);
  assert.equal(full.authority.readHost, true);
  assert.equal(full.authority.runHostCommands, true);
  for (const contradicted of ['host writes', 'live host visibility', 'main-checkout writes', 'arbitrary host shell']) {
    assert.equal(full.doesNotImply.includes(contradicted), false, contradicted);
  }
  assert.ok(full.doesNotImply.includes('root privileges'));

  const diagnostics = describeEffectiveAccess({ targetMode: 'isolated-worktree', accessMode: 'host-diagnostics' });
  assert.equal(diagnostics.authority.readHost, true);
  assert.equal(diagnostics.doesNotImply.includes('live host visibility'), false);
  assert.ok(diagnostics.doesNotImply.includes('host writes'));
  assert.ok(diagnostics.doesNotImply.includes('main-checkout writes'));
  assert.ok(diagnostics.doesNotImply.includes('arbitrary host shell'));

  const checkout = describeEffectiveAccess({ targetMode: 'isolated-worktree', accessMode: 'current-branch' });
  assert.equal(checkout.doesNotImply.includes('main-checkout writes'), false);
  assert.ok(checkout.doesNotImply.includes('host writes outside the checkout'));

  const direct = describeEffectiveAccess({ targetMode: 'read-only', accessMode: 'current-branch' });
  assert.equal(direct.doesNotImply.includes('host writes'), false);
  assert.ok(direct.doesNotImply.includes('host writes outside the checkout'));
});

test('the declared tool inventory follows the mode, not a promise of parity', () => {
  const full = hostToolInventory({ accessMode: 'trusted-full-host' });
  assert.deepEqual({ ...full }, { projectRead: true, projectWrite: true, hostProcessInspection: true,
    hostFileRead: true, hostFileWrite: true, hostCommand: true, hostNetwork: true, hostServices: true });
  const diagnostics = hostToolInventory({ accessMode: 'host-diagnostics' });
  assert.equal(diagnostics.hostProcessInspection, true);
  assert.equal(diagnostics.hostFileWrite, false);
  assert.equal(diagnostics.hostCommand, false);
  const confined = hostToolInventory({ accessMode: 'isolated-worktree' });
  assert.equal(confined.hostProcessInspection, false);
  assert.equal(confined.projectWrite, true);
});

test('an explicit selection grants host authority for the exact binding', () => {
  const decision = authorizeTrustedHost({ selection: selection(), session: session(),
    request: request(), routes: routes() });
  assert.equal(decision.ok, true);
  assert.equal(decision.accessMode, 'trusted-full-host');
  assert.equal(decision.authority.writeHost, true);
  assert.equal(decision.authority.runHostCommands, true);
  assert.equal(decision.inventory.hostCommand, true);
  assert.equal(decision.taskId, 'task-1');
});

test('an absent selection is denied, and a role label or read-only proof cannot stand in', () => {
  const base = { session: session(), request: request(), routes: routes() };
  assert.equal(authorizeTrustedHost(base).reason, 'no-selection');
  assert.equal(authorizeTrustedHost({ ...base, request: request({ roleLabel: 'investigator' }) }).reason,
    'role-label-not-authority');
  assert.equal(authorizeTrustedHost({ ...base, request: request({ readOnlyProof: HASH }) }).reason,
    'read-only-proof-not-authority');
  // A selection without a live session is not authority either.
  assert.equal(authorizeTrustedHost({ selection: selection(), request: request(), routes: routes() }).reason,
    'no-selection');
});

test('a stale or revoked selection is denied', () => {
  const base = { request: request(), routes: routes() };
  const expired = authorizeTrustedHost({ ...base, selection: selection({ expiresAt: Date.now() - 1 }),
    session: session() });
  assert.equal(expired.reason, 'selection-expired');
  const revoked = authorizeTrustedHost({ ...base, selection: selection({ revoked: true }), session: session() });
  assert.equal(revoked.reason, 'grant-revoked');
  // A selection recorded under another boot does not survive a restart.
  const restarted = authorizeTrustedHost({ ...base, selection: selection(), session: session({ bootId: 'boot-new' }) });
  assert.equal(restarted.reason, 'selection-stale-boot');
  // A session that names another selection cannot borrow this one.
  const unknown = authorizeTrustedHost({ ...base, selection: selection(), session: session({ selectionId: 'sel-2' }) });
  assert.equal(unknown.reason, 'selection-unknown');
  const superseded = authorizeTrustedHost({ ...base, selection: selection(),
    session: session({ supersededBy: { selectionId: 'sel-9' } }) });
  assert.equal(superseded.reason, 'selection-superseded');
});

test('every binding mismatch is a refusal, never a fallback', () => {
  const base = { selection: selection(), request: request(), routes: routes() };
  for (const [field, value, reason] of [
    ['routeId', 'other-route', 'route-mismatch'],
    ['agentKind', 'pi', 'agent-mismatch'],
    ['modelId', 'other-model', 'model-mismatch'],
    ['effortId', 'high', 'effort-mismatch'],
    ['taskId', 'task-2', 'task-mismatch'],
    ['turnId', 'turn-2', 'turn-mismatch'],
    ['ownerEpoch', 3, 'owner-epoch-mismatch'],
  ]) {
    assert.equal(authorizeTrustedHost({ ...base, session: session({ [field]: value }) }).reason, reason, field);
  }
  // A request that names a different mode cannot widen or narrow the selection.
  assert.equal(authorizeTrustedHost({ ...base, session: session(),
    request: request({ accessMode: 'host-diagnostics' }) }).reason, 'access-mode-mismatch');
  // An OS identity that is not the session's is not authority.
  assert.equal(authorizeTrustedHost({ ...base, session: session(),
    request: request({ osIdentity: { uid: 0 } }) }).reason, 'os-identity-mismatch');
});











test('concurrent full-host work is surfaced, not hidden behind a checkout lock', () => {
  const activeSessions = [{ sessionId: 'sess-2', accessMode: 'trusted-full-host', state: 'running' }];
  const refused = authorizeTrustedHost({ selection: selection(), session: session(), request: request(),
    routes: routes(), activeSessions });
  assert.equal(refused.reason, 'concurrency-refused');
  assert.equal(refused.detail, 'sess-2');
  // A reproducible digest is not a host-issued overlap decision.
  const forged = authorizeTrustedHost({ selection: selection(), session: session(),
    request: request({ overlapAuthorization: overlapAuthorizationDigest(['sess-2']) }),
    routes: routes(), activeSessions });
  assert.equal(forged.reason, 'concurrency-refused');
  // A confined session does not count as overlap.
  const confined = authorizeTrustedHost({ selection: selection(), session: session(), request: request(),
    routes: routes(), activeSessions: [{ sessionId: 'sess-3', accessMode: 'read-only', state: 'running' }] });
  assert.equal(confined.ok, true);
});

test('a session without an observed OS uid cannot authorize or start work', () => {
  const withoutUid = session({ osIdentity: undefined });
  assert.equal(authorizeTrustedHost({ selection: selection(), session: withoutUid,
    request: request(), routes: routes() }).reason, 'os-identity-mismatch');
  assert.throws(() => createTrustedHostSession({ selection: selection(), session: withoutUid }), /OS uid/u);
});

test('a grant that cannot name the live session is malformed, not an empty grant', () => {
  const withoutId = session({ sessionId: undefined });
  assert.equal(authorizeTrustedHost({ selection: selection(), session: withoutId,
    request: request(), routes: routes() }).reason, 'malformed-request');
  assert.throws(() => createTrustedHostSession({ selection: selection(), session: withoutId }),
    /session id/u);
  // The access mode of the selection is part of the grant and must be known.
  assert.throws(() => createTrustedHostSession({ selection: selection({ accessMode: 'root' }),
    session: session() }), /known access mode/u);
});

test('a launch must use the authorized mode; no silent downgrade or escalation', () => {
  const authorized = authorizeTrustedHost({ selection: selection(), session: session(), request: request(),
    routes: routes() });
  assert.equal(assertLaunchAccess({ authorized, attempted: 'trusted-full-host' }).ok, true);
  // Falling back to a confined launch after a host authorization is refused.
  assert.equal(assertLaunchAccess({ authorized, attempted: 'isolated-worktree' }).reason, 'access-mode-mismatch');
  // Escalating a confined authorization to host is refused as well.
  const confined = authorizeTrustedHost({ selection: selection({ accessMode: 'host-diagnostics' }),
    session: session({ accessMode: 'host-diagnostics' }), request: request(), routes: routes() });
  assert.equal(confined.ok, true);
  assert.equal(assertLaunchAccess({ authorized: confined, attempted: 'trusted-full-host' }).reason,
    'access-mode-mismatch');
  assert.equal(assertLaunchAccess({ authorized: confined, attempted: 'host-diagnostics' }).ok, true);
  // An unauthorized decision cannot launch anything.
  assert.equal(assertLaunchAccess({ authorized: { ok: false }, attempted: 'trusted-full-host' }).reason,
    'not-authorized');
  assert.equal(assertLaunchAccess({ authorized, attempted: 'root' }).reason, 'unknown-attempted-mode');
});

test('revocation stops new work at once and never claims the process stopped', () => {
  const host = createTrustedHostSession({ selection: selection(), session: session() });
  host.bindProcess({ pid: 4242, startTicks: 900 });
  assert.equal(host.mayStartWork().ok, true);
  const revoked = host.revoke();
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.terminationConfirmed, false, 'revocation is not termination');
  assert.equal(host.mayStartWork().reason, 'grant-revoked');
});

test('a fresh exact grant can authorize an existing session after its launch grant expires', () => {
  let clock = 1000;
  const host = createTrustedHostSession({ selection: selection({ expiresAt: 1500 }), session: session(), now: () => clock });
  clock = 2000;
  assert.equal(host.mayStartWork().reason, 'selection-expired');
  const config = { kind: 'mcode', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' };
  const grant = { active: true, taskId: 'task-1', turnId: 'turn-2', ownerEpoch: 3, agentConfigs: [config] };
  const result = createTrustedHostSelection({ currentGrant: () => grant, route: routes().get('mcode-trusted'),
    agentConfig: config, osUid: 1000, bootId: BOOT, now: () => clock, ttlMs: 1000 });
  assert.equal(result.ok, true, result.reason);
  assert.equal(host.mayStartWork({ currentSelection: result.selection }).ok, true);
  assert.equal(host.mayStartWork({ currentSelection: { ...result.selection } }).reason, 'current-selection-invalid');
  grant.active = false;
  assert.equal(host.mayStartWork({ currentSelection: result.selection }).reason, 'current-selection-invalid');
  grant.active = true;
  host.revoke();
  assert.equal(host.mayStartWork({ currentSelection: result.selection }).reason, 'grant-revoked');
});

test('a default trusted-host grant supports long work but still responds to revocation', () => {
  let clock = 1000;
  const config = { kind: 'mcode', modelId: 'minimax/MiniMax-M3.1-Flash', effortId: 'max' };
  const grant = { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 2, agentConfigs: [config] };
  const result = createTrustedHostSelection({ currentGrant: () => grant, route: routes().get('mcode-trusted'),
    agentConfig: config, osUid: 1000, bootId: BOOT, now: () => clock });
  assert.equal(result.ok, true, result.reason);
  clock += 3 * 24 * 60 * 60 * 1000;
  assert.doesNotThrow(() => result.selection.assertCurrent());
  grant.active = false;
  assert.throws(() => result.selection.assertCurrent(), /grant/);
  grant.active = true;
  result.selection.revoke();
  assert.throws(() => result.selection.assertCurrent(), /revoked/);
});

test('a route refresh preserves already bound versions but a held route revokes them', () => {
  const registry = routes();
  const fresh = 'b'.repeat(64);
  registry.register('mcode', { routeId: 'mcode-trusted', runtimeDigest: fresh,
    accessModes: ['trusted-full-host'], runtimeDescriptor: { runtimeDigest: fresh }, launchReady: true, replace: true });
  assert.equal(registry.get('mcode-trusted').runtimeDigest, fresh);
  assert.equal(registry.get('mcode-trusted', HASH).runtimeDigest, HASH);
  assert.equal(registry.runtime('mcode-trusted', HASH).runtimeDigest, HASH);
  const permitted = authorizeTrustedHost({ selection: selection({ runtimeDigest: HASH }), session: session(),
    request: request(), routes: registry });
  assert.equal(permitted.ok, true, permitted.reason);
  registry.register('mcode', { routeId: 'mcode-trusted', runtimeDigest: fresh,
    accessModes: ['trusted-full-host'], launchReady: false, replace: true });
  assert.equal(registry.get('mcode-trusted', HASH), null);
  assert.equal(authorizeTrustedHost({ selection: selection({ runtimeDigest: HASH }), session: session(),
    request: request(), routes: registry }).reason, 'route-unavailable');
});

test('an empty process group alone cannot confirm termination', () => {
  const host = createTrustedHostSession({ selection: selection(), session: session() });
  host.bindProcess({ pid: 4242, startTicks: 900 });
  // No observation at all is not proof.
  assert.equal(host.observeTermination().reason, 'no-observation');
  // A surviving descendant holds.
  const survivors = host.observeTermination({ scan: () => ({ members: [{ pid: 4243 }], conflicts: [] }) });
  assert.deepEqual({ confirmed: survivors.confirmed, reason: survivors.reason, members: survivors.members },
    { confirmed: false, reason: 'descendants-remain', members: 1 });
  // A process sharing the group but not the session is ambiguous, not clean.
  const ambiguous = host.observeTermination({ scan: () => ({ members: [], conflicts: [{ pid: 9 }] }) });
  assert.equal(ambiguous.reason, 'ambiguous-identity');
  // A failed observation is not proof either.
  assert.equal(host.observeTermination({ scan: () => { throw new Error('proc unavailable'); } }).reason,
    'observation-failed');
  assert.equal(host.observeTermination({ scan: () => null }).reason, 'observation-malformed');
  // A setsid descendant can escape both the observed group and session.
  const confirmed = host.observeTermination({ scan: () => ({ members: [], conflicts: [] }) });
  assert.deepEqual({ confirmed: confirmed.confirmed, reason: confirmed.reason },
    { confirmed: false, reason: 'confinement-unproven' });
});

test('an escaped descendant keeps cleanup uncertain after revocation', () => {
  const host = createTrustedHostSession({ selection: selection(), session: session() });
  host.bindProcess({ pid: 4242, startTicks: 900 });
  host.revoke();
  // The escaped process left the group, so the group scan is empty while the
  // process still exists. The scan alone cannot see it, and the session says so.
  const escaped = host.observeTermination({ scan: () => ({ members: [], conflicts: [] }) });
  assert.equal(escaped.confirmed, false, 'an empty group cannot prove the escape stopped');
  // The snapshot keeps the revocation and the observation separate so a reader
  // cannot mistake one for the other.
  const snapshot = host.snapshot();
  assert.equal(snapshot.revokedAt !== null, true);
  assert.equal(snapshot.termination.reason, 'confinement-unproven');
  assert.equal(snapshot.process.pid, 4242);
});

test('a stale boot cannot confirm termination', () => {
  const host = createTrustedHostSession({ selection: selection(), session: session() });
  host.bindProcess({ pid: 4242, startTicks: 900, bootId: 'boot-old' });
  const result = host.observeTermination({ scan: () => ({ members: [], conflicts: [] }) });
  assert.equal(result.confirmed, false);
  assert.equal(result.reason, 'stale-boot');
});

test('a process cannot be bound after revocation, and an unbound session says so', () => {
  const host = createTrustedHostSession({ selection: selection(), session: session() });
  assert.equal(host.observeTermination({ scan: () => ({ members: [], conflicts: [] }) }).reason, 'no-bound-process');
  assert.throws(() => host.bindProcess({ pid: 0, startTicks: 1 }), /process identity/);
  assert.throws(() => host.bindProcess({ pid: 1 }), /process identity/);
  host.revoke();
  assert.throws(() => host.bindProcess({ pid: 4242, startTicks: 900 }), /after revocation/);
  assert.throws(() => createTrustedHostSession({}), /session and selection/);
});

test('a malformed request is refused before any authority is considered', () => {
  const base = { selection: selection(), session: session(), routes: routes() };
  assert.equal(authorizeTrustedHost({ ...base, request: null }).reason, 'malformed-request');
  assert.equal(authorizeTrustedHost({ ...base, request: { operation: 'bad op' } }).reason, 'malformed-request');
  assert.equal(authorizeTrustedHost({ ...base, request: request({ roleLabel: 'bad label' }) }).reason,
    'malformed-request');
  for (const field of ['selectionId', 'routeId', 'agentKind', 'modelId', 'effortId', 'taskId', 'turnId', 'bootId']) {
    assert.equal(authorizeTrustedHost({ ...base, selection: selection({ [field]: undefined }),
      request: request() }).reason, 'malformed-request', field);
  }
  assert.equal(authorizeTrustedHost({ ...base, selection: selection({ accessMode: 'root' }),
    request: request() }).reason, 'malformed-request');
  assert.equal(authorizeTrustedHost({ ...base, selection: selection({ ownerEpoch: 0 }),
    request: request() }).reason, 'malformed-request');
});

test('the module belongs to the installed resource closure', async () => {
  const manifest = JSON.parse(await readFile(new URL('./feature.json', import.meta.url), 'utf8'));
  assert.ok(manifest.resources.some((row) => row.source === 'host-trusted-host-access.mjs' &&
    row.target === '.codex-linux/features/acp-task-ui/host-trusted-host-access.mjs'));
});

test('the existing target modes are unchanged by this module', async () => {
  // The capability is a separate contract; it does not silently add a target
  // mode that existing grant, dispatch and store consumers would not understand.
  const { ACP_TARGET_MODES } = await import('./host-child-task-service.mjs');
  assert.deepEqual([...ACP_TARGET_MODES], ['read-only', 'isolated-worktree', 'current-branch']);
  assert.equal(ACP_TARGET_MODES.includes('trusted-full-host'), false);
});



test('the dispatch path refuses an unauthorized access mode instead of ignoring it', async () => {
  const service = await readFile(new URL('./host-child-task-service.mjs', import.meta.url), 'utf8');
  // The dispatch path refuses an access mode, and it does not consult the
  // authorizer with caller-supplied selection or session: those are host state
  // by contract, and nothing in this host owns them yet.
  assert.match(service, /code: 'access_mode_not_authorized'/u);
  assert.doesNotMatch(service, /selection: params\.accessSelection/u);
  assert.doesNotMatch(service, /session: params\.accessSession/u);
  // The registry starts empty, so every full-host request is refused until a
  // route is registered with evidence.
  assert.match(service, /const trustedHostRoutes = options\.trustedHostRoutes \?\? createTrustedHostRoutes\(\);/u);
  // A request that names no access mode is unaffected.
  const guard = service.indexOf("if (params?.accessMode !== undefined && params.accessMode !== null)");
  const targetCheck = service.indexOf('if (targetMode === null || !TARGET_MODES.includes(targetMode))');
  assert.ok(guard > targetCheck, 'the access-mode check follows the target-mode check');
});

// --- Workspace target is independent of process authority -------------------

const worktreeClaim = (root = '/work/wt-a') => ({ targetMode: 'isolated-worktree', root });
const checkoutClaim = (root = '/work/main') => ({ targetMode: 'current-branch', root });
const peer = (id, workspaceClaim, state = 'running') =>
  ({ sessionId: id, accessMode: 'trusted-full-host', state, workspaceClaim });

test('a workspace claim must be a canonical absolute path and a known target', () => {
  assert.deepEqual([...WORKSPACE_TARGET_MODES], ['read-only', 'isolated-worktree', 'current-branch']);
  assert.equal(normalizeWorkspaceClaim(worktreeClaim()).ok, true);
  assert.equal(normalizeWorkspaceClaim(checkoutClaim('/')).ok, true);
  for (const root of ['relative/path', './x', '/a/../b', '/a//b', '/a/b/', '', '/a\0b', 7, null]) {
    const result = normalizeWorkspaceClaim({ targetMode: 'isolated-worktree', root });
    assert.equal(result.ok, false, String(root));
    assert.equal(result.reason, 'workspace-root-not-canonical', String(root));
  }
  assert.equal(normalizeWorkspaceClaim({ targetMode: 'read-only', root: '/a' }).ok, true);
  assert.equal(normalizeWorkspaceClaim({ targetMode: 'trusted-full-host', root: '/a' }).ok, false);
  assert.equal(normalizeWorkspaceClaim(undefined).reason, 'workspace-claim-missing');
  assert.equal(normalizeWorkspaceClaim('/a').reason, 'workspace-claim-missing');
});

test('workspace overlap is containment on whole path segments', () => {
  const a = (root) => ({ root });
  assert.equal(workspaceClaimsOverlap(a('/w/a'), a('/w/a')), true);
  assert.equal(workspaceClaimsOverlap(a('/w/a'), a('/w/a/b')), true);
  assert.equal(workspaceClaimsOverlap(a('/w/a/b'), a('/w/a')), true);
  // A shared prefix that is not a path segment is not containment.
  assert.equal(workspaceClaimsOverlap(a('/w/a'), a('/w/ab')), false);
  assert.equal(workspaceClaimsOverlap(a('/w/a'), a('/w/b')), false);
  assert.equal(workspaceClaimsOverlap(a('/'), a('/anything/at/all')), true);
  assert.equal(workspaceClaimsOverlap(a('/anything'), a('/')), true);
});

test('only a host-attested isolated copy can coexist with its containing checkout', () => {
  const sourceRoot = '/work/main';
  const root = `${sourceRoot}/tmp/worktrees/child-one`;
  const claim = worktreeClaim(root);
  const worktree = { path: root, sourcePath: sourceRoot, lifecycleState: 'active', creatorChildId: 'child-one' };
  const attest = (overrides = {}) => attestIsolatedWorkspaceClaim({ claim, sourceRoot, worktree,
    assertTargetCurrent: () => {}, ...overrides });
  const checkout = checkoutClaim(sourceRoot);
  const peerCheckout = [peer('checkout', checkout)];
  assert.equal(findTrustedHostOverlap({ claim, sessionId: 'copy', activeSessions: peerCheckout }).blocking.length, 1,
    'the nested path alone is not evidence of an isolated copy');
  for (const overrides of [
    { worktree: { ...worktree, sourcePath: '/other' } },
    { worktree: { ...worktree, lifecycleState: 'retired' } },
    { worktree: { ...worktree, creatorChildId: '../other' } },
    { assertTargetCurrent: () => { throw Error('stale'); } },
    { assertTargetCurrent: () => false },
    { assertTargetCurrent: () => Promise.resolve(true) },
  ]) assert.equal(attest(overrides).ok, false);
  const verified = attest();
  assert.equal(verified.ok, true);
  assert.deepEqual(findTrustedHostOverlap({ claim: verified.claim, sessionId: 'copy', activeSessions: peerCheckout }).coexisting,
    ['checkout']);
  assert.deepEqual(findTrustedHostOverlap({ claim: checkout, sessionId: 'checkout',
    activeSessions: [peer('copy', verified.claim)] }).coexisting, ['copy']);
  const readOnlyCheckout = { targetMode: 'read-only', root: sourceRoot };
  assert.deepEqual(findTrustedHostOverlap({ claim: verified.claim, sessionId: 'copy',
    activeSessions: [peer('reader', readOnlyCheckout)] }).coexisting, ['reader']);
  assert.deepEqual(findTrustedHostOverlap({ claim: readOnlyCheckout, sessionId: 'reader',
    activeSessions: [peer('copy', verified.claim)] }).coexisting, ['copy']);
  assert.equal(findTrustedHostOverlap({ claim, sessionId: 'copy',
    activeSessions: [peer('reader', readOnlyCheckout)] }).blocking.length, 1,
    'a nested path without host attestation still overlaps a reader');
  assert.equal(findTrustedHostOverlap({ claim: { targetMode: 'read-only', root: '/work' }, sessionId: 'ancestor-reader',
    activeSessions: [peer('copy', verified.claim)] }).blocking.length, 1,
    'only the verified source checkout is disjoint');
  assert.equal(findTrustedHostOverlap({ claim: checkoutClaim('/work'), sessionId: 'ancestor',
    activeSessions: [peer('copy', verified.claim)] }).blocking.length, 1);
  assert.equal(findTrustedHostOverlap({ claim: worktreeClaim(root), sessionId: 'same',
    activeSessions: [peer('copy', verified.claim)] }).blocking.length, 1);
  assert.equal(findTrustedHostOverlap({ claim: { ...verified.claim }, sessionId: 'copy',
    activeSessions: peerCheckout }).blocking.length, 1, 'serialized claims do not retain the host attestation');
});

test('trusted sessions on disjoint workspaces coexist, whatever their target mix', () => {
  const activeSessions = [peer('sess-2', checkoutClaim('/work/main'))];
  const granted = authorizeTrustedHost({ selection: selection(),
    session: session({ workspaceClaim: worktreeClaim('/work/wt-a') }), request: request(),
    routes: routes(), activeSessions });
  assert.equal(granted.ok, true, granted.reason);
  assert.deepEqual([...granted.coexisting], ['sess-2']);
  assert.deepEqual([...granted.overlap], []);
  assert.deepEqual(granted.workspaceClaim, worktreeClaim('/work/wt-a'));
  // Disjoint declared workspaces are not a host-wide non-overlap proof.
  assert.equal(granted.overlapBasis, 'declared-workspace-claims');
  assert.equal(granted.hostWideNonOverlapProven, false);
  // The workspace target does not change the process authority.
  assert.equal(granted.accessMode, 'trusted-full-host');
  assert.equal(granted.authority.writeHost, true);
  const other = authorizeTrustedHost({ selection: selection(),
    session: session({ workspaceClaim: checkoutClaim('/work/main') }), request: request(),
    routes: routes(), activeSessions: [peer('sess-3', worktreeClaim('/work/wt-b'))] });
  assert.equal(other.ok, true, other.reason);
});

test('overlapping, undeclared or malformed workspaces are refused with the reason', () => {
  const run = (own, activeSessions) => authorizeTrustedHost({ selection: selection(),
    session: session(own === undefined ? {} : { workspaceClaim: own }), request: request(),
    routes: routes(), activeSessions });
  const overlap = run(worktreeClaim('/work/main/wt'), [peer('sess-2', checkoutClaim('/work/main'))]);
  assert.equal(overlap.reason, 'concurrency-refused');
  assert.equal(overlap.detail, 'sess-2');
  assert.deepEqual(overlap.blocking, [{ sessionId: 'sess-2', reason: 'workspace-overlap' }]);
  const peerless = run(worktreeClaim(), [peer('sess-2', undefined)]);
  assert.equal(peerless.reason, 'concurrency-refused');
  assert.deepEqual(peerless.blocking, [{ sessionId: 'sess-2', reason: 'peer-workspace-claim-missing' }]);
  const undeclared = run(undefined, [peer('sess-2', checkoutClaim())]);
  assert.equal(undeclared.reason, 'concurrency-refused');
  assert.deepEqual(undeclared.blocking, [{ sessionId: 'sess-2', reason: 'workspace-claim-missing' }]);
  const malformed = run({ targetMode: 'isolated-worktree', root: '../x' }, []);
  assert.equal(malformed.reason, 'malformed-request');
  // With no peer, an undeclared workspace is not blocking.
  assert.equal(run(undefined, []).ok, true);
});

test('a session that may still be acting keeps blocking until cleanup is confirmed', () => {
  assert.deepEqual([...TRUSTED_HOST_BLOCKING_STATES], ['starting', 'running', 'cleanup-unconfirmed']);
  const own = worktreeClaim('/work/wt-a');
  for (const state of TRUSTED_HOST_BLOCKING_STATES) {
    const result = findTrustedHostOverlap({ claim: own, sessionId: 'sess-1',
      activeSessions: [peer('sess-2', own, state)] });
    assert.equal(result.blocking.length, 1, state);
  }
  for (const state of ['released', 'stopped']) {
    const result = findTrustedHostOverlap({ claim: own, sessionId: 'sess-1',
      activeSessions: [peer('sess-2', own, state)] });
    assert.equal(result.blocking.length, 0, String(state));
  }
  const unknown = { sessionId: 'sess-2', accessMode: 'trusted-full-host', workspaceClaim: own };
  assert.equal(findTrustedHostOverlap({ claim: own, sessionId: 'sess-1', activeSessions: [unknown] }).blocking.length, 1);
  // A session never blocks itself, and a confined session never counts.
  assert.equal(findTrustedHostOverlap({ claim: own, sessionId: 'sess-2',
    activeSessions: [peer('sess-2', own)] }).blocking.length, 0);
  assert.equal(findTrustedHostOverlap({ claim: own, sessionId: 'sess-1',
    activeSessions: [{ sessionId: 'sess-4', accessMode: 'isolated-worktree', state: 'running',
      workspaceClaim: own }] }).blocking.length, 0);
});

test('host admission is a synchronous, fail-closed host decision about the exact launch', () => {
  const run = (hostAdmission) => authorizeTrustedHost({ selection: selection(),
    session: session({ workspaceClaim: worktreeClaim() }), request: request(), routes: routes(),
    activeSessions: [peer('sess-2', checkoutClaim())], hostAdmission });
  let seen = null;
  const admitted = run((context) => { seen = context; return { ok: true }; });
  assert.equal(admitted.ok, true, admitted.reason);
  assert.equal(seen.sessionId, 'sess-1');
  assert.equal(seen.routeId, 'mcode-trusted');
  assert.equal(seen.modelId, 'minimax/MiniMax-M3.1-Flash');
  assert.deepEqual(seen.workspaceClaim, worktreeClaim());
  assert.deepEqual([...seen.coexisting], ['sess-2']);
  assert.throws(() => { seen.sessionId = 'x'; }, TypeError);
  const refused = run(() => ({ ok: false, reason: 'owner-limit' }));
  assert.equal(refused.reason, 'host-admission-refused');
  assert.equal(refused.detail, 'owner-limit');
  assert.equal(run(() => { throw new Error('boom'); }).reason, 'host-admission-refused');
  assert.equal(run(() => ({ ok: 'yes' })).reason, 'host-admission-refused');
  assert.equal(run(() => undefined).reason, 'host-admission-refused');
  assert.equal(run(() => Promise.resolve({ ok: true })).reason, 'host-admission-refused');
  assert.equal(run('not-a-function').reason, 'host-admission-refused');
  assert.ok(DENIAL_REASONS.includes('host-admission-refused'));
  // Overlap is refused before admission is consulted.
  let consulted = false;
  const overlapped = authorizeTrustedHost({ selection: selection(),
    session: session({ workspaceClaim: worktreeClaim('/work/main/x') }), request: request(),
    routes: routes(), activeSessions: [peer('sess-2', checkoutClaim())],
    hostAdmission: () => { consulted = true; return { ok: true }; } });
  assert.equal(overlapped.reason, 'concurrency-refused');
  assert.equal(consulted, false);
});

test('checkout overlap needs host reservations and still holds unconfirmed cleanup', () => {
  const registry = createTrustedHostActiveRegistry();
  const root = '/work/shared';
  const rawClaim = { targetMode: 'current-branch', root, turnReserved: true };
  const claim = sessionId => trustedHostCheckoutClaimForLaunch(rawClaim,
    bindTrustedHostCheckoutReservation(() => null, sessionId, root), sessionId);
  const first = registry.reserve({ sessionId: 'first-writer', workspaceClaim: claim('first-writer') });
  assert.ok(first.ok);
  assert.equal(registry.reserve({ sessionId: 'starting-peer', workspaceClaim: claim('starting-peer') }).ok, false);
  first.lease.running();
  assert.equal(registry.reserve({ sessionId: 'unbound-peer', workspaceClaim: rawClaim }).ok, false);
  const second = registry.reserve({ sessionId: 'second-writer', workspaceClaim: claim('second-writer') });
  assert.ok(second.ok);
  second.lease.running();
  first.lease.settle({ confirmed: false, reason: 'descendants-remain' });
  assert.equal(registry.reserve({ sessionId: 'third-writer', workspaceClaim: claim('third-writer') }).ok, false);
});

test('the active registry admits and records in one step and releases only on confirmed cleanup', () => {
  const registry = createTrustedHostActiveRegistry();
  const first = registry.reserve({ sessionId: 'sess-1', workspaceClaim: worktreeClaim('/work/wt-a') });
  assert.equal(first.ok, true, first.reason);
  assert.equal(registry.list()[0].state, 'starting');
  // Two launches racing in one tick: the second sees the first.
  const overlapping = registry.reserve({ sessionId: 'sess-2', workspaceClaim: worktreeClaim('/work/wt-a/sub') });
  assert.equal(overlapping.ok, false);
  assert.equal(overlapping.reason, 'concurrency-refused');
  assert.equal(overlapping.lease, null);
  const disjoint = registry.reserve({ sessionId: 'sess-3', workspaceClaim: checkoutClaim('/work/main') });
  assert.equal(disjoint.ok, true, disjoint.reason);
  // Undeclared work cannot be shown disjoint from the running sessions.
  assert.equal(registry.reserve({ sessionId: 'sess-4' }).reason, 'concurrency-refused');
  assert.equal(registry.reserve({ sessionId: 'sess-1', workspaceClaim: worktreeClaim('/x') }).reason,
    'concurrency-refused');
  assert.equal(registry.reserve({ sessionId: 'bad id' }).reason, 'malformed-request');
  assert.equal(registry.reserve({ sessionId: 'sess-5',
    workspaceClaim: { targetMode: 'isolated-worktree', root: 'rel' } }).reason, 'malformed-request');

  first.lease.running();
  assert.equal(registry.list().find((row) => row.sessionId === 'sess-1').state, 'running');
  // An active session cannot be waved away by the owner.
  assert.deepEqual(registry.resolveUnconfirmed('sess-1'), { ok: false, reason: 'not-unconfirmed' });
  // An unconfirmed cleanup keeps blocking.
  first.lease.settle({ confirmed: false, reason: 'descendants-remain' });
  const kept = registry.list().find((row) => row.sessionId === 'sess-1');
  assert.equal(kept.state, 'cleanup-unconfirmed');
  assert.equal(kept.settledReason, 'descendants-remain');
  assert.equal(registry.reserve({ sessionId: 'sess-6', workspaceClaim: worktreeClaim('/work/wt-a') }).ok, false);
  // An unconfirmed lease cannot resume work, but a fresh positive cleanup
  // observation can release it without an owner having to clear a dead lock.
  first.lease.running();
  assert.equal(registry.list().find((row) => row.sessionId === 'sess-1').state, 'cleanup-unconfirmed');
  first.lease.settle({ confirmed: true, reason: 'owned-process-group-empty' });
  assert.equal(registry.list().some((row) => row.sessionId === 'sess-1'), false);
  assert.equal(registry.reserve({ sessionId: 'sess-6', workspaceClaim: worktreeClaim('/work/wt-a') }).ok, true);
  // A stale lease cannot release a new owner after explicit resolution.
  const stale = registry.reserve({ sessionId: 'sess-stale', workspaceClaim: worktreeClaim('/work/wt-stale') });
  stale.lease.settle({ confirmed: false });
  assert.deepEqual(registry.resolveUnconfirmed('sess-stale'), { ok: true, reason: null });
  const replacement = registry.reserve({ sessionId: 'sess-stale', workspaceClaim: worktreeClaim('/work/wt-stale') });
  stale.lease.settle({ confirmed: true });
  assert.equal(registry.list().find((row) => row.sessionId === 'sess-stale').state, 'starting');
  replacement.lease.settle({ confirmed: true });
  // A confirmed cleanup releases immediately.
  disjoint.lease.running();
  disjoint.lease.settle({ confirmed: true, reason: 'owned-process-group-empty' });
  assert.equal(registry.list().some((row) => row.sessionId === 'sess-3'), false);
  assert.equal(registry.reserve({ sessionId: 'sess-7', workspaceClaim: checkoutClaim('/work/main') }).ok, true);
});

test('the route registry reports every harness truthfully and never labels an unproven route ready', () => {
  const registry = createTrustedHostRoutes();
  registry.register('mcode', { routeId: 'mcode-trusted', runtimeDigest: HASH,
    accessModes: ['trusted-full-host'], runtimeDescriptor: { runtimeDigest: HASH }, launchReady: true });
  registry.register('deepseek', { routeId: 'deepseek-trusted', runtimeDigest: HASH,
    accessModes: ['trusted-full-host'], launchReady: false, launchReason: 'the retained runtime is not proven' });
  registry.register('claude-code', { routeId: 'claude-diagnostics', runtimeDigest: HASH,
    accessModes: ['host-diagnostics'], runtimeDescriptor: { runtimeDigest: HASH }, launchReady: true });
  registry.declareUnsupported('pi', { reason: 'Pi has no host launch path' });
  registry.declareUnsupported('qwen-code');
  assert.deepEqual({ ...registry.support('mcode') }, { kind: 'mcode', state: 'ready', selectable: true,
    routeId: 'mcode-trusted', reason: null });
  const held = registry.support('deepseek');
  assert.equal(held.state, 'held');
  assert.equal(held.selectable, false);
  assert.equal(held.reason, 'the retained runtime is not proven');
  // A ready route that lacks the full-host mode is not a full-host route.
  assert.equal(registry.support('claude-code').state, 'held');
  assert.equal(registry.support('claude-code').selectable, false);
  assert.equal(registry.support('claude-code').reason, 'the route does not offer trusted-full-host access');
  assert.equal(registry.support('pi').state, 'unsupported');
  assert.equal(registry.support('pi').reason, 'Pi has no host launch path');
  assert.equal(registry.support('qwen-code').reason, 'no trusted-host launch path exists for this harness');
  const missing = registry.support('grok');
  assert.equal(missing.state, 'unregistered');
  assert.equal(missing.selectable, false);
  const matrix = registry.supportMatrix(['grok', 'mcode']);
  assert.deepEqual(matrix.map((row) => row.kind).sort(),
    ['claude-code', 'deepseek', 'grok', 'mcode', 'pi', 'qwen-code']);
  assert.deepEqual(matrix.filter((row) => row.selectable).map((row) => row.kind), ['mcode']);
  // A declaration cannot coexist with a route for the same harness.
  assert.throws(() => registry.declareUnsupported('mcode'), /already has a registered route/u);
  assert.throws(() => registry.register('pi', { routeId: 'pi-trusted', runtimeDigest: HASH,
    accessModes: ['trusted-full-host'] }), /declared unsupported/u);
  assert.throws(() => registry.declareUnsupported('pi', { reason: '' }), /reason is malformed/u);
  assert.throws(() => registry.support('bad kind'), /malformed/u);
});

test('a DeepSeek trusted-host selection preserves and enforces its teamwork mode in assertCurrent', () => {
  const registry = createTrustedHostRoutes();
  registry.register('deepseek', { routeId: 'deepseek-teamwork-trusted-host', runtimeDigest: HASH,
    accessModes: ['trusted-full-host'], runtimeDescriptor: { runtimeDigest: HASH }, launchReady: true });
  const config = { kind: 'deepseek', modelId: 'deepseek-chat', effortId: 'high', deepSeekTeamwork: true };
  const grant = { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1, agentConfigs: [config] };
  const created = createTrustedHostSelection({ currentGrant: () => grant,
    route: registry.get('deepseek-teamwork-trusted-host'), agentConfig: config, osUid: 1000, bootId: BOOT });
  assert.equal(created.ok, true, created.reason);
  assert.equal(created.selection.snapshot().deepSeekTeamwork, true);
  assert.equal(created.selection.assertCurrent(), true);
  grant.agentConfigs = [{ kind: 'deepseek', modelId: 'deepseek-chat', effortId: 'high', deepSeekTeamwork: false }];
  assert.throws(() => created.selection.assertCurrent(), /grant changed/u);
});
