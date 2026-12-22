import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { createPlanApprovalStore } from './host-plan-approval-store.mjs';

test('grant preparation blocks mismatched active roles before agent readiness', async t => {
  const root = await mkdtemp(join(tmpdir(), 'role-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  const seat = { agent: 'muse', model: 'model', 'reasoning-effort': 'high' };
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 1, width: 1, seats: [seat] }])) }));
  const council = await loadProjectCouncilDefaults({ projectRoot: root });
  const revision = 'a'.repeat(64), modelOptions = [{ id: 'model', label: 'Model',
    effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const choice = { kind: 'muse', modelId: 'model', effortId: 'high', catalogRevision, runtimeRevision: revision, targetMode: 'read-only' };
  let readinessCalls = 0, projectAgentState = 'enabled';
  const delivered = [];
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore,
    readProjectAgentConfig: async () => ({ muse: projectAgentState }) });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'muse', label: 'Muse',
    admission: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    readOnlyRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    worktreeRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    nativeCurrentBranchRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    readinessCheck: async () => { readinessCalls++; return { eligible: true, status: 'ready',
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision, catalogRevision,
      modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }; },
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => ({ sessionId: 'test-session', connectionId: 'test-connection', jobId: 'test-job', provider: 'muse', model: 'model' }),
    sendMessage: async ({ text }) => { delivered.push(text); return { turnComplete: true, sessionClosed: false,
      nextJobId: 'test-job', messages: [{ messageId: `reply-${delivered.length}`, actor: 'agent', text: 'answer' }] }; },
    cancel: async () => ({ cancelled: true, reconciled: true }), shutdown: async () => ({ confirmedEmpty: true }) });
  const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(roles.map(role => [role, role === 'workhorse' ? 1 : 0])),
    selectedMembers: Object.fromEntries(roles.map(role => [role, []])) };
  const request = { conversationId: 'parent', projectRoot: root, agentKinds: ['muse'], agentConfigs: [choice],
    councilPreferences: preferences };
  let result = await host.prepareGrant(request);
  assert.equal(result.code, 'council_role_selection_invalid');
  assert.equal(result.blockers[0].code, 'council_role_model_required');
  assert.equal(readinessCalls, 0);
  preferences.selectedMembers.workhorse = [{ kind: 'muse', modelId: 'model', effortId: 'high' }];
  preferences.parallelAgents.workhorse = 0;
  result = await host.prepareGrant(request);
  assert.equal(result.ok, true, result.error);
  const off = await host.grantCommit({ ...request, threadId: 'parent', turnId: 'off-turn', intentId: result.json.intentId });
  assert.equal(off.ok, true, off.error);
  const offGrant = (await host.codexGrant({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'off-turn', sourceHostId: 'local' })).json;
  assert.equal(offGrant.agents.length, 1);
  assert.equal(offGrant.councilWorkflow.state, 'unassigned');
  assert.equal(offGrant.councilWorkflow.executionMode, 'orchestrator');
  assert.equal(offGrant.councilWorkflow.held, false);
  assert.ok(!offGrant.councilWorkflow.roleIntent.enabledRoles.includes('workhorse'));
  assert.deepEqual(offGrant.councilWorkflow.turnPreferences.selectedMembers.workhorse, preferences.selectedMembers.workhorse);
  const initial = await host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'off-turn',
    sourceHostId: 'local', sourceCallId: 'first-send', agentKind: 'muse', modelId: 'model', effortId: 'high',
    targetMode: 'read-only', message: 'first' });
  assert.equal(initial.ok, true, initial.error);
  // The grant is for the exact target mode: it never widens a read-only choice to a write.
  const widened = await host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'off-turn',
    sourceHostId: 'local', sourceCallId: 'ungranted-write', agentKind: 'muse', modelId: 'model', effortId: 'high',
    targetMode: 'isolated-worktree', message: 'write' });
  assert.equal(widened.ok, false);
  assert.equal(widened.code ?? widened.json?.code, 'grant_tuple_missing');
  assert.equal(delivered.length, 1, 'an ungranted target mode never reaches the provider');
  projectAgentState = 'paused';
  const pausedFollowUp = await host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'off-turn',
    sourceHostId: 'local', sourceCallId: 'paused-follow-up', agentKind: 'muse', childId: initial.json.childId,
    targetMode: 'read-only', message: 'second' });
  assert.equal(pausedFollowUp.ok, false);
  assert.equal(pausedFollowUp.code ?? pausedFollowUp.json?.code, 'project_agent_unavailable');
  assert.equal(delivered.length, 1, 'paused follow-up never reaches the provider');
  assert.match(delivered[0], /first$/);
  projectAgentState = 'enabled';
  preferences.parallelAgents.workhorse = 1;
  result = await host.prepareGrant(request);
  assert.equal(result.ok, true, result.error);
  assert.ok(readinessCalls > 0);
  projectAgentState = 'paused';
  const stale = await host.grantCommit({ ...request, threadId: 'parent', turnId: 'turn', intentId: result.json.intentId });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /disabled or paused/);
  projectAgentState = 'enabled';
  result = await host.prepareGrant(request);
  const committed = await host.grantCommit({ ...request, threadId: 'parent', turnId: 'turn', intentId: result.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  projectAgentState = 'disabled';
  const blocked = await host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'paused-send', agentKind: 'muse', modelId: 'model', effortId: 'high',
    targetMode: 'read-only', message: 'fixture' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code ?? blocked.json?.code, 'project_agent_unavailable');
  assert.equal(blocked.delivery ?? blocked.json?.delivery, 'not-dispatched');
  projectAgentState = 'enabled';
  delete preferences.selectedMembers;
  result = await host.prepareGrant(request);
  assert.equal(result.ok, true, result.error);
  assert.equal((await host.grantCommit({ ...request, threadId: 'parent', turnId: 'legacy',
    intentId: result.json.intentId })).ok, true);
  const legacy = await host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'legacy',
    sourceHostId: 'local', sourceCallId: 'legacy-send', agentKind: 'muse', modelId: 'model', effortId: 'high',
    targetMode: 'read-only', message: 'fixture' });
  assert.equal(legacy.code ?? legacy.json?.code, 'council_role_intent_required');
  assert.equal(delivered.length, 1, 'legacy role membership cannot bypass the role gate');
});

test('Main-only ownership retains the project, pauses saved seats and grants no ACP role', async t => {
  const root = await mkdtemp(join(tmpdir(), 'main-role-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  const seat = { agent: 'muse', model: 'saved-model', 'reasoning-effort': 'max' };
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 1, width: 1, seats: [seat] }])) }));
  const council = await loadProjectCouncilDefaults({ projectRoot: root });
  const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false,
    mainRoles: ['workhorse', 'code-reviewer'], parallelAgents: Object.fromEntries(roles.map(role =>
      [role, ['workhorse', 'code-reviewer'].includes(role) ? 1 : 0])),
    selectedMembers: Object.fromEntries(roles.map(role => [role, [{ kind: 'muse', modelId: seat.model, effortId: 'max' }]])) };
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore });
  t.after(() => host.shutdown());
  const selection = { conversationId: 'parent', projectRoot: root, agentKinds: [], agentConfigs: [], councilPreferences: preferences };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const grant = (await host.codexGrant({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn', sourceHostId: 'local' })).json;
  assert.equal(grant.projectRoot, root);
  assert.equal(grant.councilWorkflow.selection, 'selected');
  assert.equal(grant.councilWorkflow.mainMayExecute, true);
  assert.deepEqual(grant.councilWorkflow.mainExecutionRoles, ['workhorse', 'code-reviewer']);
  assert.deepEqual(grant.councilWorkflow.roleIntent.enabledRoles, []);
  assert.equal(grant.councilWorkflow.selfReview, true);
  assert.deepEqual(grant.councilWorkflow.turnPreferences.selectedMembers, preferences.selectedMembers);
  assert.deepEqual(grant.agents, []);
});

test('a home intent cannot borrow automatic approval from a returned task', async t => {
  const root = await mkdtemp(join(tmpdir(), 'home-plan-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 0, width: 1, seats: [] }])) }));
  const council = await loadProjectCouncilDefaults({ projectRoot: root });
  const planApprovalStore = createPlanApprovalStore({ rootDir: join(root, 'children') });
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore, planApprovalStore });
  t.after(() => host.shutdown());
  const taskId = 'returned-task';
  assert.equal(host.setPlanAutoApproval({ conversationId: taskId, enabled: true,
    expectedRevision: host.readPlanAutoApproval({ conversationId: taskId }).json.revision, operationId: 'a'.repeat(32) }).ok, true);
  const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false,
    mainRoles: ['workhorse'], autoApprovePlans: true,
    parallelAgents: Object.fromEntries(roles.map(role => [role, role === 'workhorse' ? 1 : 0])) };
  const selection = { conversationId: null, projectRoot: root, agentKinds: [], agentConfigs: [], councilPreferences: preferences };
  let prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  let committed = await host.grantCommit({ ...selection, conversationId: taskId, threadId: taskId, turnId: 'first', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.autoApprovePlans, false, 'a home draft never acquires a task setting');
  assert.equal(host.readPlanAutoApproval({ conversationId: taskId }).json.enabled, true, 'the existing task choice is preserved');
  prepared = await host.prepareGrant({ ...selection, conversationId: taskId });
  assert.equal(prepared.ok, true, prepared.error);
  committed = await host.grantCommit({ ...selection, conversationId: taskId, threadId: taskId, turnId: 'next', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.autoApprovePlans, true, 'the following task-bound Send can use the saved choice');
});

test('the explicitly checked home choice applies to the confirmed first turn and persists for its task', async t => {
  const root = await mkdtemp(join(tmpdir(), 'new-task-plan-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 0, width: 1, seats: [] }])) }));
  const council = await loadProjectCouncilDefaults({ projectRoot: root });
  const planApprovalStore = createPlanApprovalStore({ rootDir: join(root, 'children') });
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore, planApprovalStore });
  t.after(() => host.shutdown());
  const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false,
    mainRoles: ['workhorse'], autoApprovePlans: true,
    parallelAgents: Object.fromEntries(roles.map(role => [role, role === 'workhorse' ? 1 : 0])) };
  const draft = { conversationId: null, projectRoot: root, agentKinds: [], agentConfigs: [], councilPreferences: preferences };
  const invalid = await host.prepareGrant(draft);
  const invalidCommit = await host.grantCommit({ ...draft, conversationId: 'invalid-task', threadId: 'invalid-task', turnId: 'first',
    intentId: invalid.json.intentId, newTaskCreation: { status: 'created', conversationId: 'invalid-task',
      firstTurn: { status: 'accepted', turnId: 'different-turn' } } });
  assert.equal(invalidCommit.json.autoApprovePlans, false);
  assert.equal(host.readPlanAutoApproval({ conversationId: 'invalid-task' }).json.enabled, false);
  const revoked = await host.prepareGrant(draft);
  assert.equal(host.disablePlanAutoApproval({ conversationId: null, intentId: revoked.json.intentId }).ok, true);
  const revokedCommit = await host.grantCommit({ ...draft, conversationId: 'revoked-task', threadId: 'revoked-task', turnId: 'first',
    intentId: revoked.json.intentId, newTaskCreation: { status: 'created', conversationId: 'revoked-task',
      firstTurn: { status: 'accepted', turnId: 'first' } } });
  assert.equal(revokedCommit.json.autoApprovePlans, false);
  assert.equal(host.readPlanAutoApproval({ conversationId: 'revoked-task' }).json.enabled, false);
  const prepared = await host.prepareGrant(draft);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...draft, conversationId: 'new-task', threadId: 'new-task', turnId: 'first',
    intentId: prepared.json.intentId, newTaskCreation: { status: 'created', conversationId: 'new-task',
      firstTurn: { status: 'accepted', turnId: 'first' } } });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.json.autoApprovePlans, true);
  assert.equal(host.readPlanAutoApproval({ conversationId: 'new-task' }).json.enabled, true);
  assert.ok(committed.json.planAutoApprovalRevision);
  const firstGrant = await host.codexGrant({ conversationId: 'new-task', sourceThreadId: 'new-task',
    sourceTurnId: 'first', sourceHostId: 'local' });
  assert.equal(firstGrant.ok, true, firstGrant.error);
  assert.equal(firstGrant.json.orchestrationPolicy.autoApprovePlans, true);
  assert.match(firstGrant.json.orchestrationPolicy.planApproval, /owner enabled automatic ACP plan approval for this turn/);
  assert.match(firstGrant.json.orchestrationPolicy.planApproval, /A pending decision or explicit refusal still holds dispatch/);
  const next = await host.prepareGrant({ ...draft, conversationId: 'new-task' });
  assert.equal(next.ok, true, next.error);
  assert.equal((await host.grantCommit({ ...draft, conversationId: 'new-task', threadId: 'new-task',
    turnId: 'next', intentId: next.json.intentId })).json.autoApprovePlans, true);
});

test('automatic plan approval comes only from the current committed owner selection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'auto-plan-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  const configFile = join(root, '.codex-council/config.jsonc');
  const configText = JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 0, width: 1, seats: [] }])) });
  await writeFile(configFile, configText);
  const council = await loadProjectCouncilDefaults({ projectRoot: root }), seen = [];
  const planApprovalStore = createPlanApprovalStore({ rootDir: join(root, 'children') });
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore, planApprovalStore,
    checkPlanApproval: (_params, context) => { seen.push(context.autoApprove); return false; } });
  t.after(() => host.shutdown());
  const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false,
    mainRoles: ['workhorse'], autoApprovePlans: true,
    parallelAgents: Object.fromEntries(roles.map(role => [role, role === 'workhorse' ? 1 : 0])) };
  const selection = { conversationId: 'parent', projectRoot: root, agentKinds: [], agentConfigs: [],
    councilPreferences: preferences };
  const source = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'call', agentKind: 'muse', message: 'fixture',
    councilRole: 'workhorse', autoApprovePlans: true };
  await host.codexSend(source);
  assert.equal(seen.at(-1), false, 'a model argument is not owner consent');
  assert.equal(host.setPlanAutoApproval({ conversationId: 'parent', enabled: true, expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision, operationId: 'a'.repeat(32) }).ok, true);
  let prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId })).ok, true);
  const automatic = (await host.codexGrant(source)).json.orchestrationPolicy;
  assert.equal(automatic.autoApprovePlans, true);
  assert.match(automatic.sessionSelection, /acp_list_child_tasks to check this chat's open sessions across turns/);
  assert.match(automatic.planApproval, /without posting an approval plan or requesting a decision/);
  await host.codexSend(source);
  assert.equal(seen.at(-1), true);
  const overlappingHost = createPlanApprovalStore({ rootDir: join(root, 'children') });
  assert.equal(overlappingHost.close(), true);
  assert.equal(planApprovalStore.get('parent'), false, 'overlap recovery clears the saved choice');
  assert.equal(host.setPlanAutoApproval({ conversationId: 'parent', enabled: true,
    expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision, operationId: 'd'.repeat(32) }).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false,
    'a re-check cannot reactivate a grant from before overlap recovery');
  await host.codexSend(source); assert.equal(seen.at(-1), false);
  prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId })).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, true,
    'a new Send can capture the fresh owner choice');
  // Grant reads no longer query the child list. Start a grant read and revoke
  // while its async policy check is pending instead of waiting on that old seam.
  const staleQuery = host.codexGrant(source);
  assert.equal(host.disablePlanAutoApproval({ conversationId: 'parent', expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision }).ok, true);
  assert.equal(host.setPlanAutoApproval({ conversationId: 'parent', enabled: true,
    expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision, operationId: 'b'.repeat(32) }).ok, true);
  const raced = await staleQuery;
  assert.ok(!raced.ok || raced.json.orchestrationPolicy.autoApprovePlans === false,
    'a racing read cannot report the revoked active-turn approval');
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false,
    'a re-check applies to the next Send, not the revoked active-turn approval');
  assert.equal(host.disablePlanAutoApproval({ conversationId: 'parent', expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision }).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false);
  await host.codexSend(source);
  assert.equal(seen.at(-1), false, 'unchecking immediately revokes auto-approval for the active turn');
  prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(host.disablePlanAutoApproval({ conversationId: 'parent', intentId: prepared.json.intentId, expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision }).ok, true);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId })).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false,
    'unchecking also retires a pending grant prepared before the click');
  prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committing = host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(host.disablePlanAutoApproval({ conversationId: 'parent', intentId: prepared.json.intentId, expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision }).ok, true);
  assert.equal((await committing).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false,
    'unchecking while commit awaits verification must win');
  assert.equal(host.setPlanAutoApproval({ conversationId: 'parent', enabled: true, expectedRevision: host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision, operationId: 'a'.repeat(32) }).ok, true);
  prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId })).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, true,
    'a later explicit check can prepare a new turn selection');
  const olderRevision = host.readPlanAutoApproval({ conversationId: 'parent' }).json.revision;
  assert.equal(host.setPlanAutoApproval({ conversationId: 'parent', enabled: true,
    expectedRevision: olderRevision, operationId: 'c'.repeat(32) }).ok, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false,
    'a re-check cannot leave an earlier turn automatic even if an uncheck never reached the host');
  prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId })).ok, true);
  const staleDisable = host.disablePlanAutoApproval({ conversationId: 'parent', expectedRevision: olderRevision });
  assert.equal(staleDisable.json.conflict, true);
  assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, true,
    'a stale disable does not revoke the newer active grant');
  await rm(configFile);
  assert.equal((await host.codexGrant(source)).json.councilWorkflow.held, true);
  await host.codexSend(source);
  assert.equal(seen.at(-1), false, 'missing council policy revokes automatic approval immediately');
  await writeFile(configFile, configText);
  preferences.autoApprovePlans = false;
  prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  await host.codexSend(source);
  assert.equal(seen.at(-1), false, 'a pending owner change suspends the previous choice');
  assert.equal((await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
    intentId: prepared.json.intentId })).ok, true);
  await host.codexSend(source);
  assert.equal(seen.at(-1), false, 'unchecking revokes automatic approval on the next Send');
});

test('overlap at consent capture cannot revive either a new or a steered turn', async t => {
  for (const mode of ['new', 'steer']) {
    const root = await mkdtemp(join(tmpdir(), 'auto-plan-capture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
    const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
    await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
      roles: Object.fromEntries(roles.map(role => [role, { quorum: 0, width: 1, seats: [] }])) }));
    const council = await loadProjectCouncilDefaults({ projectRoot: root });
    const rawStore = createPlanApprovalStore({ rootDir: join(root, 'children') });
    let overlapAfterRead = false, overlapDuringDecision = false, observedAuto = null;
    function overlap() { const other = createPlanApprovalStore({ rootDir: join(root, 'children') }); assert.equal(other.close(), true); }
    const planApprovalStore = { ...rawStore,
      get(task) { const value = rawStore.get(task); if (overlapAfterRead) { overlapAfterRead = false; overlap(); } return value; },
      snapshot(task) { const value = rawStore.snapshot(task); if (overlapAfterRead) { overlapAfterRead = false; overlap(); } return value; } };
    const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore, planApprovalStore,
      checkPlanApproval: (_params, context) => { observedAuto = context.autoApprove;
        if (overlapDuringDecision) { overlapDuringDecision = false; overlap(); return true; } return false; } });
    t.after(() => host.shutdown());
    const preferences = { version: 1, revision: council.turnPolicy.revision, rankWorkhorses: false, mainRoles: ['workhorse'],
      autoApprovePlans: true, parallelAgents: Object.fromEntries(roles.map(role => [role, role === 'workhorse' ? 1 : 0])) };
    const selection = { conversationId: 'parent', projectRoot: root, agentKinds: [], agentConfigs: [], councilPreferences: preferences };
    function enable() { const read = host.readPlanAutoApproval({ conversationId: 'parent' }).json;
      assert.equal(host.setPlanAutoApproval({ conversationId: 'parent', enabled: true, expectedRevision: read.revision, operationId: 'a'.repeat(32) }).ok, true); }
    async function commit(turn) { const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
      return host.grantCommit({ ...selection, threadId: 'parent', turnId: turn, intentId: prepared.json.intentId }); }
    const source = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'race', sourceHostId: 'local', sourceCallId: 'call', agentKind: 'muse', councilRole: 'workhorse', message: 'fixture' };
    enable(); assert.equal((await commit(mode === 'steer' ? 'race' : 'previous')).ok, true);
    const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
    overlapAfterRead = true;
    const result = await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'race', intentId: prepared.json.intentId });
    assert.equal(result.ok, true, result.error); assert.equal(result.json.autoApprovePlans, false);
    enable();
    assert.equal((await host.codexGrant(source)).json.orchestrationPolicy.autoApprovePlans, false,
      mode + ' turn cannot regain approval after a later re-check');
    assert.equal((await commit('race')).json.autoApprovePlans, true, 'a new Send can capture the fresh choice');
    overlapDuringDecision = true;
    const refused = await host.codexSend(source);
    assert.equal(observedAuto, true); assert.equal(refused.ok, false);
    assert.equal(refused.code ?? refused.json?.code, 'council_plan_approval_required',
      'recovery during the final approval observer revokes automatic authority');
  }
});

async function createCouncilPreferencesGrant(t) {
  const root = await mkdtemp(join(tmpdir(), 'council-turn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  const seat = { agent: 'muse', model: 'muse-wonder-1.0', 'reasoning-effort': 'max' };
  const config = { version: 2, roles: Object.fromEntries(roles.map(role => [role,
    { quorum: 1, width: 3, 'parallel-agents': 2, seats: [seat] }])) };
  const file = join(root, '.codex-council/config.jsonc');
  await writeFile(file, JSON.stringify(config));
  const policy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const preferences = { version: 1, revision: policy.revision, rankWorkhorses: true, newPlanningTask: false,
    parallelAgents: Object.fromEntries(roles.map(role => [role, 1])) };
  preferences.parallelAgents.architect = 0;
  // Workhorse is disabled here so the read-only hint can be tested; workhorse
  // write access is covered by the dedicated Haiku test. Preserve read-only for other roles.
  preferences.parallelAgents.workhorse = 0;
  const modelOptions = [{ id: seat.model, label: 'Muse', effortOptions: [{ id: 'max', label: 'Max' }] }];
  let providerCalls = 0;
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'muse', label: 'Muse',
    admission: { admittedBy: 'fixture', roleId: 'read', evidence: 'fixture' },
    readOnlyRole: { admittedBy: 'fixture', roleId: 'read', evidence: 'fixture' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeIdentityVerified: true,
      confinementVerified: true, expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeRevision: 'a'.repeat(64), modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => { providerCalls++; throw Error('must not dispatch'); },
    sendMessage: async () => { providerCalls++; throw Error('must not dispatch'); },
    cancel: async () => ({}), shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: 'parent', projectRoot: root, agentKinds: ['muse'],
    agentConfigs: [{ kind: 'muse', modelId: seat.model, effortId: 'max', runtimeRevision: 'a'.repeat(64),
      catalogRevision: createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex') }],
    councilPreferences: preferences };
  const prepare = () => host.prepareGrant(selection);
  const grantStatus = () => host.list({ conversationId: 'parent', grantOnly: true });
  assert.equal((await grantStatus()).json.state, 'none');
  const commit = intentId => host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId,
    councilPreferences: { ...preferences, rankWorkhorses: false } });
  const source = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn', sourceHostId: 'local' };
  return { commit, config, file, grantStatus, host, policy, preferences, prepare, providerCalls, roles, root, seat, selection, source };
}

test("Autopilot retires the last grant's live selection after council policy changes", async t => {
  const { commit, file, host, prepare, source } = await createCouncilPreferencesGrant(t);
  const { parseCouncilRolePolicy } = await import("./host-council-defaults.mjs");
  const prepared = await prepare();
  assert.equal(prepared.ok, true);
  assert.equal((await commit(prepared.json.intentId)).json.committed, true);
  const task = { conversationId: source.conversationId };
  const mode = host.readAutopilotMode(task);
  assert.equal(mode.ok, true);
  const shown = host.setAutopilotMode({ ...task, expectedRevision: mode.json.revision,
    enabled: true, includeUnstarted: true, allowAll: false, choices: [] });
  assert.equal(shown.ok, true);
  const before = host.readAutopilotMode(task);
  assert.ok(before.json.choices.length > 0);

  const roles = structuredClone(parseCouncilRolePolicy(null).roles);
  roles.planner.quorum = 2;
  await writeFile(join(dirname(file), "role-policy.jsonc"), JSON.stringify({ version: 1, roles }));
  const after = host.readAutopilotMode(task);
  assert.equal(after.json.choices.length, 0);
  assert.notEqual(after.json.revision, before.json.revision);
  const { kind, modelId, effortId } = before.json.choices[0];
  assert.equal(host.setAutopilotMode({ ...task, expectedRevision: after.json.revision,
    enabled: true, includeUnstarted: true, allowAll: false, choices: [{ kind, modelId, effortId }] }).ok, false);
});

test('turn settings reach the exact grant, survive steering, never expand writes and reject policy drift', async t => {
  const { commit, file, grantStatus, host, policy, preferences, prepare, providerCalls, roles, root, seat, selection, source } = await createCouncilPreferencesGrant(t);
  const prepared = await prepare(); assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await commit(prepared.json.intentId)).ok, true);
  const status = (await grantStatus()).json;
  assert.equal(status.state, 'active'); assert.equal(status.turnId, 'turn');
  // The grant status carries the checkout the grant names as display evidence
  // for the panel's current-branch confirmation comparison; dispatch still
  // derives the target from the host-recorded grant.
  assert.deepEqual(status.agents, [{kind:'muse',modelId:seat.model,effortId:'max',targetMode:'read-only',accessMode:'ordinary',toolNetwork:"enabled",workspace:null,projectRoot:root}]);
  assert.equal((await host.list({ conversationId: 'another-parent', grantOnly: true })).json.state, 'none');
  let grant = (await host.codexGrant(source)).json;
  assert.match(grant.orchestrationPolicy.planApproval, /Decline means Main handles the task directly/);
  assert.match(grant.orchestrationPolicy.planApproval, /Give feedback is Revise: use its input to update the plan and ask again/);
  assert.deepEqual(grant.councilWorkflow.turnPreferences, { ...preferences, rankWorkhorses: false },
    'the host retains turn settings but retires the old ranking preference');
  assert.equal(grant.councilWorkflow.capacity.architect.parallel, 0);
  assert.equal(grant.councilWorkflow.capacity.architect.quorum, 1);
  assert.equal(grant.councilWorkflow.mainMayExecute, false);
  assert.equal(grant.councilWorkflow.executionMode, 'orchestrator');
  assert.equal(grant.councilWorkflow.selection, 'selected');
  assert.equal(grant.councilWorkflow.dispatch.state, 'host-check-required');
  assert.equal(grant.councilWorkflow.ranking.grantsDispatchAuthority, false);
  assert.equal(Object.hasOwn(grant.councilWorkflow.ranking, 'dispatchAuthorized'), false);
  assert.equal(grant.agents[0].targetMode, 'read-only');
  // The host captures exact per-role choices. A caller cannot replace them at commit.
  preferences.selectedMembers = Object.fromEntries(roles.map(role => [role,
    ['planner', 'architect'].includes(role) ? [] : [{ kind: 'muse', modelId: seat.model, effortId: 'max' }]]));
  const invalid = await prepare();
  assert.equal(invalid.code, 'council_role_selection_invalid');
  assert.ok(invalid.blockers.some(item => item.role === 'planner' && item.code === 'council_role_model_required'));
  preferences.parallelAgents.planner = 0;
  preferences.rankWorkhorses = false;
  const narrowed = await prepare(); assert.equal(narrowed.ok, true, narrowed.error);
  assert.equal((await commit(narrowed.json.intentId)).ok, true);
  const narrowedGrant = (await host.codexGrant(source)).json;
  assert.equal(narrowedGrant.councilWorkflow.mainMayExecute, false, 'an empty selected role is not an empty declaration');
  assert.deepEqual(narrowedGrant.councilWorkflow.turnPreferences.selectedMembers.planner, []);
  const refused = await host.codexSend({ ...source, sourceCallId: 'unchecked-planner', agentKind: 'muse', modelId: seat.model, effortId: 'max',
    councilRole: 'planner', phaseId: 'plan', sourceRevision: 'fixture', label: '[planner] bounded plan', message: 'fixture' });
  assert.equal(refused.ok, false); assert.equal(refused.code, 'council_role_intent_required');
  assert.ok(!narrowedGrant.councilWorkflow.roleIntent.enabledRoles.includes('planner'));
  assert.equal(providerCalls, 0, 'unchecked tuple stops before adapter contact');
  delete preferences.selectedMembers;
  preferences.parallelAgents.planner = 1;
  preferences.rankWorkhorses = false;
  const steered = await prepare(); assert.equal(steered.ok, true, steered.error);
  assert.equal((await commit(steered.json.intentId)).ok, true);
  assert.equal((await host.codexGrant(source)).json.councilWorkflow.turnPreferences.rankWorkhorses, false);
  const parallel = { ...preferences.parallelAgents };
  for (const role of roles) preferences.parallelAgents[role] = 0;
  const unassigned = await prepare(); assert.equal(unassigned.ok, true, unassigned.error);
  assert.equal((await commit(unassigned.json.intentId)).ok, true);
  const neutralGrant = (await host.codexGrant(source)).json;
  assert.equal(neutralGrant.councilWorkflow.roleIntent.mode, 'unassigned');
  // Unassigned agents need the same plan approval; the role-free send shape stays in the policy.
  assert.match(neutralGrant.councilWorkflow.dispatch.nextAction, /post the ACP round plan and request owner approval/);
  assert.match(neutralGrant.orchestrationPolicy.customReadOnly, /omit council_role, phase_id and source_revision/);
  Object.assign(preferences.parallelAgents, parallel);
  // The cap comes from the role policy; the obsolete width keys in config.jsonc set nothing.
  preferences.parallelAgents.workhorse = policy.roles.workhorse.parallelAgents + 1;
  assert.equal((await prepare()).ok, false, 'cannot exceed project cap');
  preferences.parallelAgents.workhorse = 0;
  // Drift must hold a grant that depends on roles, so make a role grant current first.
  const roleGrant = await prepare(); assert.equal(roleGrant.ok, true, roleGrant.error);
  assert.equal((await commit(roleGrant.json.intentId)).ok, true);
  assert.equal((await host.codexGrant(source)).json.councilWorkflow.held, false);
  const stale = await prepare(); assert.equal(stale.ok, true, stale.error);
  const drifted = Object.fromEntries(roles.map(role => [role, { quorum: role === 'planner' ? 2 : 1, width: 4, 'parallel-agents': 4 }]));
  await writeFile(join(dirname(file), 'role-policy.jsonc'), JSON.stringify({ version: 1, roles: drifted }));
  assert.equal((await commit(stale.json.intentId)).ok, false, 'policy drift refuses commit');
  grant = (await host.codexGrant(source)).json;
  assert.equal(grant.councilWorkflow.held, true);
  assert.equal(grant.councilWorkflow.state, 'unknown');
  assert.equal(grant.councilWorkflow.executionMode, 'held');
  assert.equal(providerCalls, 0);
  assert.equal(host.revokeGrant({ conversationId:'parent', threadId:'parent', turnId:'turn' }).ok, true);
  assert.equal((await grantStatus()).json.state, 'none');
});

test('new planning task is captured only for the actual admitted Planner selection and never dispatches', async t => {
  const root = await mkdtemp(join(tmpdir(), 'planner-hint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  const seats = ['a', 'b', 'c'].map(model => ({ agent: 'muse', model, 'reasoning-effort': 'max' }));
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: role === 'planner' ? 1 : 0,
      width: 3, 'parallel-agents': 3, seats: role === 'planner' ? seats : [] }])) }));
  const policy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const preferences = { version: 1, revision: policy.revision, rankWorkhorses: false, newPlanningTask: true,
    parallelAgents: Object.fromEntries(roles.map(role => [role, role === 'planner' ? 3 : 0])) };
  let offered = seats.map(seat => ({ id: seat.model, label: seat.model, effortOptions: [{ id: 'max', label: 'Max' }] }));
  let providerCalls = 0;
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'muse', label: 'Muse',
    admission: { admittedBy: 'fixture', roleId: 'read', evidence: 'fixture' },
    readOnlyRole: { admittedBy: 'fixture', roleId: 'read', evidence: 'fixture' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeIdentityVerified: true,
      confinementVerified: true, expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeRevision: 'a'.repeat(64), modelOptions: offered,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: true }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => { providerCalls++; throw Error('must not dispatch'); },
    sendMessage: async () => { providerCalls++; throw Error('must not dispatch'); },
    cancel: async () => ({}), shutdown: async () => ({ confirmedEmpty: true }) });
  const selection = { conversationId: 'parent', projectRoot: root, agentKinds: ['muse'],
    agentConfigs: seats.map(seat => ({ kind: 'muse', modelId: seat.model, effortId: 'max',
      runtimeRevision: 'a'.repeat(64), catalogRevision: createHash('sha256').update(JSON.stringify(offered)).digest('hex') })),
    councilPreferences: preferences };
  const prepare = patch => host.prepareGrant({ ...selection, ...patch });
  assert.equal((await prepare({ agentConfigs: selection.agentConfigs.slice(0, 2) })).ok, false,
    'three roster seats cannot stand in for two actual selected choices');
  for (const planner of [0, 1, 2]) assert.equal((await prepare({ councilPreferences: { ...preferences,
    parallelAgents: { ...preferences.parallelAgents, planner } } })).ok, false);
  for (const newPlanningTask of ['true', 1, null])
    assert.equal((await prepare({ councilPreferences: { ...preferences, newPlanningTask } })).ok, false);
  assert.equal((await prepare({ councilPreferences: { ...preferences, newTask: true } })).ok, false);
  const prepared = await prepare(); assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.json.councilPreferences.newPlanningTask, true);
  const committed = await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId,
    councilPreferences: { ...preferences, newPlanningTask: false } });
  assert.equal(committed.ok, true, committed.error);
  const grant = await host.codexGrant({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn', sourceHostId: 'local' });
  assert.equal(grant.ok, true, grant.error);
  assert.equal(grant.json.councilWorkflow.turnPreferences.newPlanningTask, true, 'commit uses captured intent, not replacement hints');
  assert.equal(grant.json.councilWorkflow.capacity.planner.parallel, 3);
  assert.equal(grant.json.agents.length, 3);
  assert.ok(grant.json.agents.every(agent => agent.targetMode === 'read-only'), 'the hint grants no write access');
  offered = offered.slice(0, 2);
  // Send reuses the host's verified catalog lease until explicit discovery
  // observes a replacement; mutating the adapter alone is not that observation.
  const refreshed = await host.refreshAgentModels({ agentKind: 'muse' });
  assert.equal(refreshed.ok, true, refreshed.error);
  assert.equal(refreshed.json.modelOptions.length, 2);
  assert.equal((await prepare()).ok, false, 'a withdrawn observed catalog choice cannot count as a Planner');
  const revised = selection.agentConfigs.slice(0, 2).map(config => ({ ...config, catalogRevision: refreshed.json.catalogRevision }));
  assert.equal((await prepare({ agentConfigs: revised })).ok, false,
    'two currently admitted choices still cannot enable the hint after refresh');
  assert.equal(providerCalls, 0);
});

test('grant validation treats every role alike for read-only and writable choices', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workhorse-haiku-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]); await mkdir(join(root, '.codex-council'));
  const roles = ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'];
  const haikuSeat = { agent: 'claude-code', model: 'haiku', 'reasoning-effort': 'high' };
  await writeFile(join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2,
    roles: Object.fromEntries(roles.map(role => [role, { quorum: 1, width: 1, seats: [haikuSeat] }])) }));
  const policy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const member = { kind: 'claude-code', modelId: 'haiku', effortId: 'high' };
  const preferencesFor = role => ({ version: 1, revision: policy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(roles.map(name => [name, name === role ? 1 : 0])),
    selectedMembers: Object.fromEntries(roles.map(name => [name, name === role ? [member] : []])) });
  const modelOptions = [{ id: 'haiku', label: 'Haiku', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'a'.repeat(64);
  const readOnlyChoice = { kind: 'claude-code', modelId: 'haiku', effortId: 'high', catalogRevision, runtimeRevision };
  const isolatedChoice = { ...readOnlyChoice, targetMode: 'isolated-worktree' };
  const currentChoice = { ...readOnlyChoice, targetMode: 'current-branch' };
  let providerCalls = 0;
  const host = createAcpChildTaskHost({ rootDir: join(root, 'children'), storeFactory: createChildTaskStore });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'claude-code', label: 'Claude Code',
    admission: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    readOnlyRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    worktreeRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    nativeCurrentBranchRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeIdentityVerified: true,
      confinementVerified: true, expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeRevision, catalogRevision,
      modelOptions, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => { providerCalls++; return { sessionId: 's', connectionId: 'c', jobId: 'j', provider: 'claude-code', model: 'haiku' }; },
    sendMessage: async () => { providerCalls++; return { turnComplete: true, sessionClosed: false, nextJobId: 'j', messages: [] }; },
    cancel: async () => ({ cancelled: true, reconciled: true }), shutdown: async () => ({ confirmedEmpty: true }) });
  host.registerCheckoutWriterProver('claude-code', async () => ({ verified: true, writerId: 'fixture-writer' }));
  const choices = { 'read-only': readOnlyChoice, 'isolated-worktree': isolatedChoice, 'current-branch': currentChoice };
  for (const role of roles) for (const [mode, choice] of Object.entries(choices)) {
    const label = `${role} ${mode}`, conversationId = `parent-${role}-${mode}`, turnId = `turn-${role}-${mode}`;
    const before = structuredClone(choice);
    const selection = { conversationId, projectRoot: root, agentKinds: ['claude-code'],
      agentConfigs: [choice], councilPreferences: preferencesFor(role) };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, `${label}: ${prepared.error}`);
    const committed = await host.grantCommit({ ...selection, threadId: conversationId, turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, `${label}: ${committed.error}`);
    const manual = await host.codexGrant({ conversationId, sourceThreadId: conversationId,
      sourceTurnId: turnId, sourceHostId: 'local' });
    assert.equal(manual.ok, true, `${label}: ${manual.error}`);
    assert.deepEqual(manual.json.councilWorkflow.roleIntent.enabledRoles, [role], label);
    assert.equal(manual.json.orchestrationPolicy.autoApprovePlans, false, label);
    assert.match(manual.json.orchestrationPolicy.sessionSelection, /acp_list_child_tasks to check this chat's open sessions across turns/);
    assert.match(manual.json.councilWorkflow.dispatch.nextAction, /request owner approval before starting the assignment/);
    assert.match(manual.json.orchestrationPolicy.planApproval, /Pending approval keeps the assignment with ACP/);
    assert.deepEqual(choice, before, `${label}: the selected access is never rewritten`);
  }
  assert.equal(providerCalls, 0);
});

test("unassigned agents use the host round-plan gate without a council file", async t => {
  const root = await mkdtemp(join(tmpdir(), "unassigned-approval-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const revision = "a".repeat(64);
  const modelOptions = [{ id: "model", label: "Model", effortOptions: [{ id: "high", label: "High" }] }];
  const catalogRevision = createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex");
  const seen = [];
  let launches = 0;
  const planApprovalStore = createPlanApprovalStore({ rootDir: join(root, "preferences") });
  const host = createAcpChildTaskHost({
    rootDir: join(root, "children"), storeFactory: createChildTaskStore, planApprovalStore,
    checkPlanApproval: (_params, options) => { seen.push(options.autoApprove); return false; },
  });
  t.after(() => host.shutdown());
  host.registerAgentAdapter({ kind: 'muse', label: 'Muse',
    admission: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    readOnlyRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    worktreeRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    nativeCurrentBranchRole: { admittedBy: 'test', roleId: 'test', evidence: 'mock' },
    readinessCheck: async () => { return { eligible: true, status: 'ready',
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision, catalogRevision,
      modelOptions,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }; },
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: '/workspace' }),
    createSession: async () => { launches++; throw new Error("Unexpected launch"); },
    sendMessage: async () => { throw new Error("Unexpected send"); },
    cancel: async () => ({ cancelled: true, reconciled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const conversationId = "unassigned-chat";
  const choice = { kind: "muse", modelId: "model", effortId: "high", catalogRevision,
    runtimeRevision: revision, targetMode: "read-only" };
  const request = { conversationId, projectRoot: root, agentKinds: ["muse"], agentConfigs: [choice] };

  async function submit(turnId, autoApprovePlans, newThreadId = null) {
    const threadId = newThreadId ?? conversationId;
    const prepared = await host.prepareGrant({
      ...request, conversationId: newThreadId ? null : conversationId, autoApprovePlans,
    });
    assert.ok(prepared.ok, prepared.error);
    const source = { conversationId: threadId, sourceThreadId: threadId, sourceTurnId: turnId,
      sourceHostId: "local", sourceCallId: "send-" + turnId, agentKind: "muse", message: "Fixture" };
    const earlySend = newThreadId ? host.codexSend(source) : null;
    const committed = await host.grantCommit({
      ...request, conversationId: threadId, threadId, turnId, intentId: prepared.json.intentId,
      ...(newThreadId && { newTaskCreation: { status: "created", conversationId: newThreadId,
        firstTurn: { status: "accepted", turnId } } }),
    });
    assert.ok(committed.ok, committed.error);
    const grant = await host.codexGrant(source);
    assert.ok(grant.ok, grant.error);
    assert.equal(grant.json.councilWorkflow.roleIntent.mode, "unassigned");
    assert.equal(grant.json.orchestrationPolicy.autoApprovePlans, autoApprovePlans);
    const response = await (earlySend ?? host.codexSend(source));
    assert.equal(response.ok, false);
    assert.equal(seen.at(-1), autoApprovePlans);
  }

  await submit("manual-turn", false);
  assert.equal(host.setPlanAutoApproval({ conversationId, enabled: true,
    expectedRevision: host.readPlanAutoApproval({ conversationId }).json.revision,
    operationId: "1".repeat(32) }).ok, true);
  await submit("automatic-turn", true);
  await submit("first-turn", true, "unassigned-new-chat");
  assert.equal(launches, 0);
});
