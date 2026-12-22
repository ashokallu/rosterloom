import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { COUNCIL_ROLES, councilRoleIntent, evaluateOwnerRoleIntent } from './host-council-continuity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('explicit Main roles exclude ACP dispatch without transferring any other role', () => {
  const config = { kind: 'pi', modelId: 'kimi-coding/k3.1-pro', effortId: 'high' };
  const preferences = { mainRoles: ['workhorse'],
    parallelAgents: Object.fromEntries(COUNCIL_ROLES.map(role => [role, 1])),
    selectedMembers: Object.fromEntries(COUNCIL_ROLES.map(role => [role, [config]])) };
  const intent = councilRoleIntent(preferences);
  assert.deepEqual(intent.mainRoles, ['workhorse']);
  assert.equal(intent.enabledRoles.includes('workhorse'), false);
  assert.equal(intent.enabledRoles.includes('planner'), true);
  assert.equal(evaluateOwnerRoleIntent({ preferences, config, role: 'workhorse', label: '[workhorse] task' }).code,
    'council_role_owned_by_main');
  assert.equal(evaluateOwnerRoleIntent({ preferences, config, role: 'planner', label: '[planner] task' }).ok, true);
  assert.equal(evaluateOwnerRoleIntent({ preferences, config }).ok, false, 'neutral labels cannot bypass Main ownership');
  preferences.mainRoles = [...COUNCIL_ROLES];
  assert.deepEqual(councilRoleIntent(preferences).enabledRoles, []);
  assert.equal(councilRoleIntent(preferences).mode, 'roles-enabled');
  assert.equal(evaluateOwnerRoleIntent({ preferences, config }).ok, false);
});

test('selecting only critic or code-reviewer without checking Main leaves Main unblocked as orchestrator and enables those ACP roles', () => {
  const config = { kind: 'claude-code', modelId: 'claude-opus-4-6', effortId: 'high' };
  for (const selectedRole of ['critic', 'code-reviewer']) {
    const preferences = {
      mainRoles: [],
      parallelAgents: Object.fromEntries(COUNCIL_ROLES.map(role => [role, role === selectedRole ? 1 : 0])),
      selectedMembers: Object.fromEntries(COUNCIL_ROLES.map(role => [role, role === selectedRole ? [config] : []])),
    };
    const intent = councilRoleIntent(preferences);
    assert.equal(intent.mode, 'roles-enabled');
    assert.deepEqual(intent.enabledRoles, [selectedRole]);
    assert.deepEqual(intent.mainRoles, []);
    assert.equal(evaluateOwnerRoleIntent({ preferences, config, role: selectedRole, label: `[${selectedRole}] task` }).ok, true);
  }
  const hostService = fs.readFileSync(path.join(__dirname, 'host-child-task-service.mjs'), 'utf8');
  assert.match(hostService, /When roles are left off without selecting Main, Main is not blocked: Main performs its non-delegated task work directly as orchestrator without needing to assume a council role or read role briefs \(optional\), and uses enabledRoles \(such as critic or code-reviewer\) in its tasks\./);
  assert.match(hostService, /Main must assume those explicitly assigned roles and read the matching Council role briefs under existing task authority while their saved agent selections are paused/);
  assert.match(hostService, /mainExecutionScope: 'Main must assume these explicitly assigned roles and read the matching Council role briefs; saved ACP agent selections for them are paused, and unavailable enabledRoles never transfer to Main\.'/);
  // Briefs may live in the organized roles/ folder, so the guidance must not pin the flat path.
  assert.doesNotMatch(hostService, /read their \.codex-council\/<role>\.md briefs/);
  const hostTools = fs.readFileSync(path.join(__dirname, 'host-agent-tools.js'), 'utf8');
  assert.match(hostTools, /council_role for enabled roleIntent\.enabledRoles/);
  assert.match(hostTools, /Main handles mainExecutionRoles and reads their briefs/);
});
