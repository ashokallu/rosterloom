import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCouncilConfig, ROLE_NAMES } from './council-config.mjs';
import { resolveCouncil } from './council-round.mjs';
import { writerHandoff, continuitySnapshotUsable, targetModeCovered, sessionSatisfiesRoleAccess } from '../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-continuity.mjs';
const a={agent:'pi',model:'a','reasoning-effort':'high',rank:1};
const b={agent:'codex-acp',model:'b','reasoning-effort':'high',rank:2};
function fixture(){
 const config=parseCouncilConfig(JSON.stringify({version:2,roles:Object.fromEntries(ROLE_NAMES.map(r=>[r,{seats:[a,b],...(r==='planner'?{'reuse-from':['investigator']}:{})}]))}), {
    rolePolicy: Object.fromEntries(ROLE_NAMES.map(role => [role, {
      quorum: 1, width: 2, "parallel-agents": 1,
    }])),
  });
 const grant={threadId:'task',turnId:'turn2',agents:[a,b].map(s=>({kind:s.agent,modelId:s.model,effortId:s['reasoning-effort'],targetMode:'read-only',runtimeRevision:'a',catalogRevision:'c'}))};
 const session={childId:'ct_b',parentTaskId:'task',projectRoot:'/repo',agentKind:b.agent,modelId:b.model,effortId:'high',targetMode:'read-only',runtimeRevision:'a',catalogRevision:'c',status:'running',progress:{status:'idle'},lastActivity:{stage:'complete'},continuity:{version:1,lineageId:'ct_b',rolesSeen:['planner'],history:[{role:'planner',phaseId:'plan',sourceRevision:'head:diff',messageId:'m'}]}};
 const input={threadId:'task',turnId:'turn2',grant,continuity:{projectRoot:'/repo',objectiveId:'fix',sourceRevision:'head:diff',briefDigest:'brief',phaseIds:{planner:'plan'},sessions:[session]}};
 return {config,grant,input,session};
}
test('same-phase incumbent survives recovered higher rank, but new phase uses destination rank',()=>{
 const {config,grant,input}=fixture();let result=resolveCouncil(config,grant,input);
 assert.deepEqual(result.roles.planner.seats,[b]);assert.equal(result.roles.planner.sessionChoices[0].childId,'ct_b');
 input.continuity.phaseIds.planner='new-plan';result=resolveCouncil(config,grant,input);
 assert.deepEqual(result.roles.planner.seats,[a]);assert.equal(result.roles.planner.sessionChoices[0].action,'create');
});
test('ranked producer transition is opt in and never selects lower rank merely to reuse',()=>{
 const {config,grant,input,session}=fixture();session.agentKind=a.agent;session.modelId=a.model;
 session.continuity.rolesSeen=['investigator'];session.continuity.history[0].role='investigator';
 assert.equal(resolveCouncil(config,grant,input).roles.planner.sessionChoices[0].action,'continue');
 delete config.roles.planner['reuse-from'];
 assert.equal(resolveCouncil(config,grant,input).roles.planner.sessionChoices[0].action,'create');
});
test('source, health, target, admission and revoked grant prevent reuse',()=>{
 for(const [field,value] of [['status','reconciliation-required'],['targetMode','isolated-worktree'],['runtimeRevision','changed'],['catalogRevision','changed'],['parentTaskId','other']]){
 const {config,grant,input,session}=fixture();session[field]=value;
 assert.equal(resolveCouncil(config,grant,input).roles.planner.sessionChoices[0].action,'create',field);
 }
 const {config,grant,input}=fixture();const cache=resolveCouncil(config,grant,input).continuity.cache;cache.evidenceRefs=['artifact:sha'];
 input.continuity.cache=cache;assert.equal(resolveCouncil(config,grant,input).continuity.reuseScouting,true);
 grant.turnId=input.turnId='turn3';grant.agents.pop();const result=resolveCouncil(config,grant,input);
 assert.equal(result.continuity.reuseScouting,true);assert.deepEqual(result.roles.planner.seats,[a]);
 input.continuity.sourceRevision='changed';assert.equal(resolveCouncil(config,grant,input).continuity.reuseScouting,false);
});
test('writer handoff contains references and cannot authorize execution',()=>{
 const good={objective:'fix',sourceRevision:'head:diff',acceptedArtifacts:['sha'],ownedPaths:['src/file.js'],acceptance:'tests pass'};
 assert.equal(writerHandoff(good).executionAuthorized,false);
 assert.throws(()=>writerHandoff({...good,ownedPaths:['../outside']}));
});

test('changed source invalidates evidence but retains the healthy same-phase incumbent',()=>{
 const {config,grant,input}=fixture();
 input.continuity.cache=resolveCouncil(config,grant,input).continuity.cache;
 input.continuity.sourceRevision='revised-head:new-diff';
 const result=resolveCouncil(config,grant,input);
 assert.deepEqual(result.roles.planner.seats,[b]);
 assert.equal(result.roles.planner.sessionChoices[0].childId,'ct_b');
 assert.equal(result.roles.planner.sessionChoices[0].contextRefreshRequired,true);
 assert.equal(result.roles.planner.sessionChoices[0].priorSourceRevision,'head:diff');
 assert.equal(result.continuity.reuseScouting,false);
});

test('incumbent selection updates candidates, standbys and width explanations consistently',()=>{
 const {config,grant,input}=fixture();
 let block=resolveCouncil(config,grant,input).roles.planner;
 assert.deepEqual(block.candidates,[b,a]);assert.deepEqual(block.standby,[a]);assert.deepEqual(block.availableSeats,[b]);
 config.roles.planner.width=1;
 block=resolveCouncil(config,grant,input).roles.planner;
 assert.deepEqual(block.candidates,[b]);assert.deepEqual(block.standby,[]);
 assert.equal(block.selection.find(row=>row.seat.agent===a.agent).status,'beyond-width');
});

test('targetModeCovered enforces exact modes, stronger write ceiling, and fails closed', () => {
  assert.equal(targetModeCovered('read-only', 'read-only'), true);
  assert.equal(targetModeCovered('isolated-worktree', 'isolated-worktree'), true);
  assert.equal(targetModeCovered('isolated-worktree', 'read-only'), true);
  assert.equal(targetModeCovered('current-branch', 'current-branch'), true);
  assert.equal(targetModeCovered('current-branch', 'read-only'), true);
  assert.equal(targetModeCovered('current-branch', 'isolated-worktree'), false);
  assert.equal(targetModeCovered('isolated-worktree', 'current-branch'), false);
  assert.equal(sessionSatisfiesRoleAccess({ targetMode: 'current-branch' }, 'workhorse'), true);
  assert.equal(targetModeCovered('read-only', 'isolated-worktree'), false);
  for (const invalid of ['unknown', 'custom-mode', '', null, undefined]) {
    assert.equal(targetModeCovered(invalid, 'read-only'), false);
    assert.equal(targetModeCovered('read-only', invalid), false);
    assert.equal(targetModeCovered(invalid, 'isolated-worktree'), false);
    assert.equal(targetModeCovered('isolated-worktree', invalid), false);
  }
});

test('healthy read-only incumbent with stronger isolated-worktree write ceiling is usable while retaining read-only target', () => {
  const { config, grant, input, session } = fixture();
  assert.equal(continuitySnapshotUsable(session, input), true, 'unmodified baseline positive control');

  const grantAgent = grant.agents.find(g => g.kind === b.agent && g.modelId === b.model);
  grantAgent.targetMode = 'isolated-worktree';
  grantAgent.writeRuntimeRevision = 'signed-write-1';
  assert.equal(session.targetMode, 'read-only');

  assert.equal(continuitySnapshotUsable(session, input), true, 'usable under stronger write ceiling');
  assert.equal(session.targetMode, 'read-only', 'retained target remains immutable read-only');

  const result = resolveCouncil(config, grant, input);
  assert.deepEqual(result.roles.planner.seats, [b]);
  assert.equal(result.roles.planner.sessionChoices[0].childId, 'ct_b');
  assert.equal(result.roles.planner.sessionChoices[0].action, 'continue');
});

test('read-only ceiling never authorizes a retained isolated writer', () => {
  const { config, grant, input, session } = fixture();
  assert.equal(continuitySnapshotUsable(session, input), true, 'unmodified baseline positive control');

  const grantAgent = grant.agents.find(g => g.kind === b.agent && g.modelId === b.model);
  grantAgent.targetMode = 'read-only';
  session.targetMode = 'isolated-worktree';

  assert.equal(continuitySnapshotUsable(session, input), false);

  const result = resolveCouncil(config, grant, input);
  assert.equal(result.roles.planner.sessionChoices[0].action, 'create');
});

test('unknown and invalid target modes on session and grant are rejected with positive controls', () => {
  for (const badMode of ['unknown', 'custom-mode', '', null, undefined]) {
    const { input: sessInput, session: badSession } = fixture();
    assert.equal(continuitySnapshotUsable(badSession, sessInput), true, 'positive control before session mode mutation');
    badSession.targetMode = badMode;
    assert.equal(continuitySnapshotUsable(badSession, sessInput), false, `session mode: ${badMode}`);

    const { grant: badGrant, input: grantInput, session: goodSession } = fixture();
    assert.equal(continuitySnapshotUsable(goodSession, grantInput), true, 'positive control before grant mode mutation');
    const ga = badGrant.agents.find(g => g.kind === b.agent && g.modelId === b.model);
    ga.targetMode = badMode;
    assert.equal(continuitySnapshotUsable(goodSession, grantInput), false, `grant mode: ${badMode}`);
  }
});

test('mismatched task, project, tuple, catalog, or read-admission bindings are rejected individually with positive controls', () => {
  // parentTaskId mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before task mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, parentTaskId: 'other-task' }, input), false);
  }
  // projectRoot mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before project mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, projectRoot: '/different/repo' }, input), false);
  }
  // agentKind mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before agentKind mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, agentKind: 'unmatched-agent' }, input), false);
  }
  // modelId mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before modelId mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, modelId: 'unmatched-model' }, input), false);
  }
  // effortId mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before effortId mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, effortId: 'low' }, input), false);
  }
  // catalogRevision mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before catalogRevision mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, catalogRevision: 'mismatched-catalog' }, input), false);
  }
  // runtimeRevision mismatch
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before runtimeRevision mismatch');
    assert.equal(continuitySnapshotUsable({ ...session, runtimeRevision: 'mismatched-admission' }, input), false);
  }
});

test('session health, non-idle progress, incomplete activity, and family mismatches are rejected individually with positive controls', () => {
  for (const st of ['reconciliation-required', 'starting', 'cancelling', 'failed', 'stopped']) {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before status mutation');
    assert.equal(continuitySnapshotUsable({ ...session, status: st }, input), false, `status: ${st}`);
  }
  for (const ps of ['running', 'busy', null, undefined]) {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before progress mutation');
    assert.equal(continuitySnapshotUsable({ ...session, progress: { status: ps } }, input), false, `progress: ${ps}`);
  }
  for (const stage of ['adapter-invoked', 'in-progress', null, undefined]) {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before lastActivity mutation');
    assert.equal(continuitySnapshotUsable({ ...session, lastActivity: { stage } }, input), false, `lastActivity stage: ${stage}`);
  }
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before family mutation');
    assert.equal(continuitySnapshotUsable({ ...session, continuity: { ...session.continuity, rolesSeen: ['critic'] } }, input), false);
  }
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before lineageId mutation');
    assert.equal(continuitySnapshotUsable({ ...session, continuity: { ...session.continuity, lineageId: '' } }, input), false);
  }
  {
    const { input, session } = fixture();
    assert.equal(continuitySnapshotUsable(session, input), true, 'positive control before history mutation');
    assert.equal(continuitySnapshotUsable({ ...session, continuity: { ...session.continuity, history: [{ role: 'planner', phaseId: 'plan' }] } }, input), false);
  }
});

test('sessionSatisfiesRoleAccess accepts read-only defaults and explicit writable role sessions', () => {
  // Positive controls
  assert.equal(sessionSatisfiesRoleAccess({ targetMode: 'isolated-worktree' }, 'workhorse'), true, 'workhorse requires isolated-worktree');
  for (const roRole of ['code-reviewer', 'planner', 'investigator', 'critic', 'architect']) {
    assert.equal(sessionSatisfiesRoleAccess({ targetMode: 'read-only' }, roRole), true, `${roRole} accepts read-only`);
  }

  // A read-only session cannot satisfy a write-required role. Roles with
  // mayWriteOwnWorktree accept a selected writer; investigator does not.
  assert.equal(sessionSatisfiesRoleAccess({ targetMode: 'read-only' }, 'workhorse'), false, 'read-only session cannot satisfy writable workhorse');
  for (const writableRole of ['planner', 'critic', 'architect']) {
    for (const mode of ['isolated-worktree', 'current-branch']) {
      assert.equal(sessionSatisfiesRoleAccess({ targetMode: mode }, writableRole), true,
        `${writableRole} may use ${mode} for its own artifacts`);
    }
  }
  assert.equal(sessionSatisfiesRoleAccess({ targetMode: 'isolated-worktree' }, 'investigator'), false,
    'investigator remains read-only by default');
  for (const mode of ['isolated-worktree', 'current-branch']) {
    assert.equal(sessionSatisfiesRoleAccess({ targetMode: mode }, 'code-reviewer'), true, `reviewer may use ${mode} when granted`);
    assert.equal(targetModeCovered('read-only', mode), false, `read-only grant cannot authorize ${mode}`);
    assert.equal(targetModeCovered(mode, mode), true, `matching grant covers ${mode}`);
  }

  // Invalid / missing mode rejections
  for (const bad of ['unknown', 'custom', '', null, undefined]) {
    assert.equal(sessionSatisfiesRoleAccess({ targetMode: bad }, 'workhorse'), false, `bad targetMode ${bad} for workhorse`);
    assert.equal(sessionSatisfiesRoleAccess({ targetMode: bad }, 'code-reviewer'), false, `bad targetMode ${bad} for code-reviewer`);
  }
  assert.equal(sessionSatisfiesRoleAccess(null, 'workhorse'), false);
  assert.equal(sessionSatisfiesRoleAccess(undefined, 'code-reviewer'), false);
});

test('writable reviewer continuity requires the same current grant and target', () => {
  for (const mode of ['isolated-worktree', 'current-branch']) {
    const { grant, input, session } = fixture();
    session.targetMode = mode;
    session.continuity.rolesSeen = ['code-reviewer'];
    session.continuity.history[0].role = 'code-reviewer';
    assert.equal(continuitySnapshotUsable(session, input), false, `${mode} is not covered by the read-only grant`);
    const selected = grant.agents.find(row => row.kind === session.agentKind && row.modelId === session.modelId);
    selected.targetMode = mode;
    assert.equal(continuitySnapshotUsable(session, input), true, `matching ${mode} grant permits continuity`);
    selected.runtimeRevision = 'changed';
    assert.equal(continuitySnapshotUsable(session, input), false, 'changed runtime still prevents continuity');
  }
});

test('continuity routing refuses to continue a healthy read-only incumbent as writer under write grant', () => {
  const { config, grant, input } = fixture();
  // Grant workhorse isolated-worktree write route
  const grantAgent = grant.agents.find(g => g.kind === b.agent && g.modelId === b.model);
  grantAgent.targetMode = 'isolated-worktree';
  grantAgent.writeRuntimeRevision = 'signed-write-1';

  // Healthy read-only incumbent for workhorse
  const roWorkhorseSession = {
    childId: 'ct_wh_ro',
    parentTaskId: 'task',
    projectRoot: '/repo',
    agentKind: b.agent,
    modelId: b.model,
    effortId: 'high',
    targetMode: 'read-only',
    runtimeRevision: 'a',
    catalogRevision: 'c',
    status: 'running',
    progress: { status: 'idle' },
    lastActivity: { stage: 'complete' },
    continuity: {
      version: 1,
      lineageId: 'ct_wh_ro',
      rolesSeen: ['workhorse'],
      history: [{ role: 'workhorse', phaseId: 'workhorse-phase', sourceRevision: 'head:diff', messageId: 'm' }],
    },
  };
  input.continuity.phaseIds.workhorse = 'workhorse-phase';
  input.continuity.sessions = [roWorkhorseSession];

  // Snapshot itself is usable under stronger write grant ceiling
  assert.equal(continuitySnapshotUsable(roWorkhorseSession, input), true, 'read-only snapshot usable under isolated-worktree grant');

  // But routing MUST NOT continue read-only session as writer
  const result = resolveCouncil(config, grant, input);
  const choice = result.roles.workhorse.sessionChoices[0];
  assert.equal(choice.action, 'create', 'cannot continue read-only child as writer');
  assert.equal(choice.childId, null);
  assert.equal(choice.reason, 'no unique compatible healthy session');

  // Positive writer control: genuine isolated-worktree writer incumbent DOES continue
  const writerSession = { ...roWorkhorseSession, childId: 'ct_wh_writer', targetMode: 'isolated-worktree' };
  input.continuity.sessions = [writerSession];
  assert.equal(continuitySnapshotUsable(writerSession, input), true, 'writer snapshot usable');
  const writerResult = resolveCouncil(config, grant, input);
  const writerChoice = writerResult.roles.workhorse.sessionChoices[0];
  assert.equal(writerChoice.action, 'continue', 'isolated writer incumbent continues');
  assert.equal(writerChoice.childId, 'ct_wh_writer');
});
