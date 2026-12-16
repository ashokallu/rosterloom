import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');

import { createAcpChildTaskHost, inspectResumeAvailability } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { isCatalogSelectionRefused } from './host-catalog-lease.mjs';
import { createAcpChildTaskRouter, createOpenCodeRegisteredAdapter } from './host-runtime.mjs';

import {
  WORKFLOW_ACTIONS,
  READINESS_LEVELS,
  HOST_READINESS_DISCLAIMER,
  evaluateHostWorkflowReadiness,
  evaluateStartReadiness,
  evaluateSendReadiness,
  evaluateResumeReadiness,
  inspectHostWorkflowReadiness,
  inspectStartReadiness,
  inspectSendReadiness,
  inspectResumeReadiness,
} from './host-workflow-readiness.mjs';

function fullyVerifiedBase({ workflow = WORKFLOW_ACTIONS.START, ...overrides } = {}) {
  const targetMode = overrides.targetMode ?? 'read-only';
  const accessMode = overrides.accessMode ?? (overrides.trustedHost ? 'trusted-full-host' : 'ordinary');
  const defaultAgent = { kind: 'test-agent', modelId: 'model-1', effortId: 'effort-1', targetMode, accessMode };
  const agent = overrides.agent !== undefined ? overrides.agent : defaultAgent;
  const kind = agent?.kind ?? 'test-agent';
  const modelId = agent?.modelId ?? 'model-1';
  const effortId = agent?.effortId ?? 'effort-1';
  const tupleKey = JSON.stringify([kind, modelId, effortId]);
  return {
    workflow,
    draining: false,
    grant: {
      revoked: false,
      agentKinds: new Set([kind]),
      agentConfigs: new Map([
        [tupleKey, { kind, modelId, effortId, targetMode, accessMode }],
        [kind, { kind, modelId, effortId, targetMode, accessMode }],
      ]),
    },
    grantStatus: 'active',
    grantVerified: true,
    agent,
    routePaused: false,
    targetMode,
    projectRoot: '/test/project',
    projectRootVerified: true,
    projectRootValid: true,
    projectRootExists: true,
    sandbox: { confinementAvailable: true, confinementVerified: true },
    sandboxVerified: true,
    adapter: { status: 'ready' },
    adapterVerified: true,
    retainedFailure: false,
    retainedFailureObserved: true,
    checkoutLockedByOther: false,
    checkoutLockObserved: true,
    cleanupStatus: 'confirmed-empty',
    cleanupVerified: true,
    deliveryStatus: 'complete',
    deliveryVerified: true,
    startPrerequisitesVerified: true,
    ...overrides,
  };
}

// A fully verified resume evaluation: cleanup and delivery evidence still
// apply to a resume, and the prior session must be closed with resume proof.
function fullyVerifiedResumeBase(overrides = {}) {
  return fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: 'prior-child-1',
    session: { childId: 'prior-child-1', status: 'succeeded', binding: { sessionId: 'saved-session' } },
    resumeVerified: true,
    sessionHomeIdentityValid: true,
    bindingMismatch: false,
    ...overrides,
  });
}

// -----------------------------------------------------------------------------
// Core contract & invariants
// -----------------------------------------------------------------------------
test('unsupported or unspecified workflow action returns LOW', () => {
  const result = evaluateHostWorkflowReadiness({ workflow: 'invalid-action' });
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.match(result.reasons[0], /Unsupported or unspecified/);
  assert.equal(result.providerAcceptance, 'unconfirmed');
  assert.equal(result.restorationGuaranteed, false);
});

test('host draining forces LOW even when all other prerequisites are met', () => {
  const input = fullyVerifiedBase({ draining: true });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('draining')));
});

test('evaluator never implies provider acceptance or guaranteed restoration', () => {
  const input = fullyVerifiedBase();
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.equal(result.providerAcceptance, 'unconfirmed');
  assert.equal(result.restorationGuaranteed, false);
  assert.equal(result.disclaimer, HOST_READINESS_DISCLAIMER);
  assert.ok(result.reasons.includes(HOST_READINESS_DISCLAIMER));
});

// -----------------------------------------------------------------------------
// Sandbox & Trusted-Host selections
// -----------------------------------------------------------------------------
test('sandbox selection: verified confinement returns HIGH', () => {
  const input = fullyVerifiedBase({
    accessMode: 'ordinary',
    sandbox: { confinementAvailable: true, confinementVerified: true },
    sandboxVerified: true,
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.ok(result.verifiedPrerequisites.some(p => p.includes('Sandbox process confinement verified')));
});

test('sandbox selection: failed or unavailable confinement returns LOW', () => {
  const input = fullyVerifiedBase({
    accessMode: 'ordinary',
    sandbox: { confinementAvailable: false, confinementFailed: true },
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Sandbox confinement environment is unavailable or failed')));
});

test('sandbox selection: unverified confinement returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    accessMode: 'ordinary',
    sandbox: { confinementAvailable: true },
    sandboxVerified: false,
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('Sandbox confinement environment is unverified')));
});

test('trusted-host selection: verified route, digest, OS UID, boot ID and workspace identity return HIGH', () => {
  const input = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      runtimeDigestVerified: true,
      osUidValid: true,
      bootIdValid: true,
      workspaceIdentityValid: true,
    },
    trustedHostVerified: true,
  });
  input.grant.trustedHosts = new Map([[JSON.stringify([input.agent.kind, input.agent.modelId, input.agent.effortId]), {}]]);
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.ok(result.verifiedPrerequisites.some(p => p.includes('Trusted-host route, digests, OS identity and workspace verified')));
});

test('trusted-host selection: route not launch-ready returns LOW with reason', () => {
  const input = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: false,
      launchReason: 'route hold active for inspection',
      runtimeDigestVerified: true,
      osUidValid: true,
      bootIdValid: true,
    },
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('route hold active for inspection')));
});

test('trusted-host selection: digest mismatch returns LOW', () => {
  const input = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      digestMismatch: true,
      osUidValid: true,
      bootIdValid: true,
    },
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('runtime digest mismatch')));
});

test('trusted-host selection: invalid host OS UID or changed boot ID returns LOW', () => {
  const inputUid = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      runtimeDigestVerified: true,
      osUidValid: false,
      bootIdValid: true,
    },
  });
  assert.equal(evaluateHostWorkflowReadiness(inputUid).level, READINESS_LEVELS.LOW);

  const inputBoot = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      runtimeDigestVerified: true,
      osUidValid: true,
      bootIdValid: false,
    },
  });
  assert.equal(evaluateHostWorkflowReadiness(inputBoot).level, READINESS_LEVELS.LOW);
});

test('trusted-host selection: changed workspace identity returns LOW', () => {
  const input = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      runtimeDigestVerified: true,
      osUidValid: true,
      bootIdValid: true,
      workspaceIdentityChanged: true,
    },
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('workspace identity is invalid or changed')));
});

test('trusted-host selection: unverified launch readiness returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      // runtimeDigestVerified is omitted/unknown
      osUidValid: true,
      bootIdValid: true,
    },
    trustedHostVerified: false,
  });
  input.grant.trustedHosts = new Map([[JSON.stringify([input.agent.kind, input.agent.modelId, input.agent.effortId]), {}]]);
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('Trusted-host route launch readiness or runtime digest unconfirmed')));
});

// -----------------------------------------------------------------------------
// Missing or changed grants
// -----------------------------------------------------------------------------
test('missing grant returns LOW', () => {
  const inputNull = fullyVerifiedBase({ grant: null, grantStatus: 'missing' });
  const resultNull = evaluateHostWorkflowReadiness(inputNull);
  assert.equal(resultNull.level, READINESS_LEVELS.LOW);
  assert.ok(resultNull.blockers.some(b => b.includes('ACP turn grant is missing')));

  const inputOmitted = fullyVerifiedBase({ grant: undefined, grantStatus: undefined });
  assert.equal(evaluateHostWorkflowReadiness(inputOmitted).level, READINESS_LEVELS.LOW);
});

test('revoked grant returns LOW', () => {
  const inputRevoked = fullyVerifiedBase({
    grant: { revoked: true, agentKinds: ['test-agent'] },
  });
  const result = evaluateHostWorkflowReadiness(inputRevoked);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('revoked')));
});

test('superseded grant returns LOW', () => {
  const input = fullyVerifiedBase({ grantStatus: 'superseded' });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('superseded')));
});

test('grant missing the requested agent kind or model returns LOW', () => {
  const inputAgent = fullyVerifiedBase({
    grant: { revoked: false, agentKinds: ['other-agent'], agentConfigs: [] },
    agent: { kind: 'unauthorized-agent', modelId: 'model-1' },
  });
  const resAgent = evaluateHostWorkflowReadiness(inputAgent);
  assert.equal(resAgent.level, READINESS_LEVELS.LOW);
  assert.ok(resAgent.blockers.some(b => b.includes('not authorized by the current grant')));

  const inputModel = fullyVerifiedBase({
    grant: {
      revoked: false,
      agentKinds: ['test-agent'],
      agentConfigs: [{ kind: 'test-agent', modelId: 'granted-model' }],
    },
    agent: { kind: 'test-agent', modelId: 'different-model' },
  });
  const resModel = evaluateHostWorkflowReadiness(inputModel);
  assert.equal(resModel.level, READINESS_LEVELS.LOW);
  assert.ok(resModel.blockers.some(b => b.includes('does not match granted model')));
});

test('granted agent with an ungranted effort returns LOW', () => {
  const input = fullyVerifiedBase({
    grant: {
      revoked: false,
      agentKinds: new Set(['test-agent']),
      agentConfigs: new Map([
        [JSON.stringify(['test-agent', 'model-1', 'high']), { kind: 'test-agent', modelId: 'model-1', effortId: 'high' }],
      ]),
    },
    agent: { kind: 'test-agent', modelId: 'model-1', effortId: 'low' },
  });
  const res = evaluateHostWorkflowReadiness(input);
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('Reasoning effort "low" is not authorized')));
});

test('granted agent with mismatched target mode returns LOW', () => {
  const input = fullyVerifiedBase({
    grant: {
      revoked: false,
      agentKinds: new Set(['test-agent']),
      agentConfigs: new Map([
        [JSON.stringify(['test-agent', 'model-1', 'high']), { kind: 'test-agent', modelId: 'model-1', effortId: 'high', targetMode: 'isolated-worktree' }],
      ]),
    },
    agent: { kind: 'test-agent', modelId: 'model-1', effortId: 'high' },
    targetMode: 'current-branch',
  });
  const res = evaluateHostWorkflowReadiness(input);
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('Requested target mode "current-branch" does not match granted target mode "isolated-worktree"')));
});

test('granted agent with mismatched access mode returns LOW', () => {
  const input = fullyVerifiedBase({
    grant: {
      revoked: false,
      agentKinds: new Set(['test-agent']),
      agentConfigs: new Map([
        [JSON.stringify(['test-agent', 'model-1', 'high']), { kind: 'test-agent', modelId: 'model-1', effortId: 'high', accessMode: 'ordinary' }],
      ]),
    },
    agent: { kind: 'test-agent', modelId: 'model-1', effortId: 'high' },
    accessMode: 'trusted-full-host',
  });
  const res = evaluateHostWorkflowReadiness(input);
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('does not match granted access mode')));
});

test('incomplete agent selection (omitted model or effort) returns MEDIUM (never HIGH)', () => {
  const inputNoEffort = fullyVerifiedBase({
    grant: {
      revoked: false,
      agentKinds: new Set(['test-agent']),
      agentConfigs: new Map([
        [JSON.stringify(['test-agent', 'model-1', 'high']), { kind: 'test-agent', modelId: 'model-1', effortId: 'high' }],
      ]),
    },
    agent: { kind: 'test-agent', modelId: 'model-1' }, // effortId omitted
  });
  const resNoEffort = evaluateHostWorkflowReadiness(inputNoEffort);
  assert.equal(resNoEffort.level, READINESS_LEVELS.MEDIUM);
  assert.ok(resNoEffort.unknownEvidence.some(u => u.includes('selection is incomplete')));

  const inputNoModel = fullyVerifiedBase({
    grant: {
      revoked: false,
      agentKinds: new Set(['test-agent']),
      agentConfigs: new Map([
        [JSON.stringify(['test-agent', 'model-1', 'high']), { kind: 'test-agent', modelId: 'model-1', effortId: 'high' }],
      ]),
    },
    agent: { kind: 'test-agent' }, // modelId and effortId omitted
  });
  const resNoModel = evaluateHostWorkflowReadiness(inputNoModel);
  assert.equal(resNoModel.level, READINESS_LEVELS.MEDIUM);
  assert.ok(resNoModel.unknownEvidence.some(u => u.includes('selection is incomplete')));
});

test('changed grant requiring approval returns LOW', () => {
  const input = fullyVerifiedBase({
    grantStatus: 'changed',
    grantChangedWithoutApproval: true,
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('requires explicit approval')));
});

test('changed grant with unverified baseline comparison returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    grantStatus: 'changed',
    grantBaselineVerified: false,
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('change comparison is pending review')));
});

test('unconfirmed grant status returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    grantVerified: false,
    grantStatus: 'pending',
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('Turn grant validity is unconfirmed')));
});

// -----------------------------------------------------------------------------
// Retained failures
// -----------------------------------------------------------------------------
test('retained failure flag forces LOW', () => {
  const input = fullyVerifiedBase({ retainedFailure: true });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('reconciliation required')));
});

test('unreconciled prior writer holding checkout fences dispatch and forces LOW', () => {
  const input = fullyVerifiedBase({ priorWriterUnreconciled: true });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('unreconciled prior writer')));
});

test('session status reconciliation-required forces LOW', () => {
  const input = fullyVerifiedBase({
    session: { childId: 'child-1', status: 'reconciliation-required' },
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('reconciliation before dispatch')));
});

test('unverified failure retention status returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    retainedFailure: undefined,
    retainedFailureObserved: undefined,
    evidence: { noRetainedFailure: undefined },
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('failure retention status is unverified')));
});

test('retainedFailure: false alone is not an observation and caps at MEDIUM', () => {
  const input = fullyVerifiedBase({ retainedFailure: false, retainedFailureObserved: undefined });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('failure retention status is unverified')));
  assert.equal(result.verifiedPrerequisites.some(p => p.includes('No unreconciled prior failure')), false);

  const forgedEvidence = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.START,
    retainedFailure: false,
    retainedFailureObserved: undefined,
    evidence: { noRetainedFailure: true },
  });
  assert.equal(evaluateHostWorkflowReadiness(forgedEvidence).level, READINESS_LEVELS.MEDIUM);
});

test('an observed absence of retained failure verifies the prerequisite', () => {
  const input = fullyVerifiedBase({ retainedFailure: false, retainedFailureObserved: true });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.ok(result.verifiedPrerequisites.some(p => p.includes('No unreconciled prior failure')));
});

// -----------------------------------------------------------------------------
// Cleanup (resume continues a prior session; start/send do not require cleanup)
// -----------------------------------------------------------------------------
test('cleanup failure returns LOW', () => {
  const input = fullyVerifiedResumeBase({ cleanupStatus: 'failed' });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Prior session cleanup failed')));
});

test('held cleanup obligations return LOW', () => {
  const input = fullyVerifiedResumeBase({ cleanupStatus: 'held' });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('cleanup obligations are held')));
});

test('cleanup in-progress or uncertain returns MEDIUM (never HIGH)', () => {
  const inputProgress = fullyVerifiedResumeBase({ cleanupStatus: 'in-progress' });
  assert.equal(evaluateHostWorkflowReadiness(inputProgress).level, READINESS_LEVELS.MEDIUM);

  const inputUncertain = fullyVerifiedResumeBase({ cleanupStatus: 'uncertain' });
  assert.equal(evaluateHostWorkflowReadiness(inputUncertain).level, READINESS_LEVELS.MEDIUM);
});

test('confirmed-empty cleanup returns HIGH when all prerequisites are met', () => {
  const input = fullyVerifiedResumeBase({ cleanupStatus: 'confirmed-empty', cleanupVerified: true });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.ok(result.verifiedPrerequisites.some(p => p.includes('Session cleanup confirmed complete')));
});

test('start and send workflows do not require prior-session cleanup evidence', () => {
  const start = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.START,
    cleanupStatus: 'failed',
    cleanupVerified: false,
  });
  const startResult = evaluateStartReadiness(start);
  assert.equal(startResult.level, READINESS_LEVELS.HIGH);
  assert.equal(startResult.blockers.some(b => b.includes('cleanup')), false);

  const send = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'running' },
    sessionVerified: true,
    cleanupStatus: 'failed',
    cleanupVerified: false,
  });
  const sendResult = evaluateSendReadiness(send);
  assert.equal(sendResult.level, READINESS_LEVELS.HIGH);
  assert.equal(sendResult.blockers.some(b => b.includes('cleanup')), false);
});

// -----------------------------------------------------------------------------
// Uncertain delivery (send/resume only; start has no prior delivery)
// -----------------------------------------------------------------------------
test('uncertain delivery status returns MEDIUM (never HIGH)', () => {
  for (const status of ['uncertain', 'invoked-unconfirmed', 'local-write-unconfirmed']) {
    const input = fullyVerifiedResumeBase({ deliveryStatus: status });
    const result = evaluateHostWorkflowReadiness(input);
    assert.equal(result.level, READINESS_LEVELS.MEDIUM, `status "${status}" must produce MEDIUM`);
    assert.ok(result.unknownEvidence.some(e => e.includes('Prompt delivery is uncertain')));
  }
});

test('explicit uncertain: true flag returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedResumeBase({ uncertain: true, deliveryStatus: 'complete' });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('Prompt delivery is uncertain')));
});

test('failed delivery returns LOW', () => {
  const input = fullyVerifiedResumeBase({ deliveryStatus: 'failed' });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('delivery failed at host transport layer')));
});

test('settled and confirmed delivery returns HIGH when all prerequisites are met', () => {
  for (const status of ['complete', 'delivered', 'response-observed', 'local-write-complete']) {
    const input = fullyVerifiedResumeBase({ deliveryStatus: status, deliveryVerified: true });
    const result = evaluateHostWorkflowReadiness(input);
    assert.equal(result.level, READINESS_LEVELS.HIGH, `status "${status}" must produce HIGH`);
    assert.ok(result.verifiedPrerequisites.some(p => p.includes('Prompt delivery settled and confirmed')));
  }
});

test('start workflow does not require a prior prompt delivery confirmation', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.START,
    deliveryStatus: 'unknown',
    deliveryVerified: false,
    uncertain: true,
  });
  const result = evaluateStartReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.equal(result.blockers.some(b => b.includes('delivery')), false);
});

// -----------------------------------------------------------------------------
// Workflows: Start, Send, Resume
// -----------------------------------------------------------------------------
test('start workflow: fully verified returns HIGH', () => {
  const input = fullyVerifiedBase({ workflow: WORKFLOW_ACTIONS.START });
  const result = evaluateStartReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.ok(result.verifiedPrerequisites.some(p => p.includes('Start parameters and run target resolved')));
});

test('send workflow: missing child/session returns LOW', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    childId: null,
    session: null,
  });
  const result = evaluateSendReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Send requires an active session or child ID')));
});

test('send workflow: cancelled or failed session returns LOW', () => {
  const inputCancelled = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'cancelled' },
  });
  assert.equal(evaluateSendReadiness(inputCancelled).level, READINESS_LEVELS.LOW);

  const inputFailed = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'failed' },
  });
  assert.equal(evaluateSendReadiness(inputFailed).level, READINESS_LEVELS.LOW);
});

test('send workflow: checkout lock held by another writer returns LOW', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'running' },
    checkoutLockedByOther: true,
  });
  const result = evaluateSendReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Checkout lock is held by another active writer')));
});

test('send workflow: unobserved checkout lock state caps at MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'running' },
    sessionVerified: true,
    checkoutLockedByOther: false,
    checkoutLockObserved: false,
  });
  const result = evaluateSendReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('Checkout lock ownership')));
});

test('send workflow: closed or succeeded session cannot receive a follow-up', () => {
  for (const status of ['succeeded', 'closed', 'completed']) {
    const input = fullyVerifiedBase({
      workflow: WORKFLOW_ACTIONS.SEND,
      session: { childId: 'c1', status },
      sessionVerified: true,
    });
    const result = evaluateSendReadiness(input);
    assert.equal(result.level, READINESS_LEVELS.LOW, `status "${status}" must be a SEND blocker`);
    assert.ok(result.blockers.some(b => b.includes('closed session cannot receive a follow-up')));
  }

  const flagged = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'running' },
    sessionClosed: true,
  });
  assert.equal(evaluateSendReadiness(flagged).level, READINESS_LEVELS.LOW);
});

test('send workflow: verified active session returns HIGH', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.SEND,
    session: { childId: 'c1', status: 'running' },
    sessionVerified: true,
  });
  const result = evaluateSendReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.ok(result.verifiedPrerequisites.some(p => p.includes('Active session binding confirmed')));
});

test('resume workflow: missing prior child returns LOW', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: null,
    session: null,
    priorChild: null,
  });
  const result = evaluateResumeReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Resume requires an existing prior child task')));
});

test('resume workflow: binding mismatch returns LOW', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: 'c1',
    bindingMismatch: true,
  });
  const result = evaluateResumeReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('binding does not match')));
});

test('resume workflow: session home identity changed or invalid returns LOW', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: 'c1',
    sessionHomeIdentityChanged: true,
  });
  const result = evaluateResumeReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Session home identity changed or unavailable')));
});

test('resume workflow: attempting to resume an actively running session returns LOW', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: 'c1',
    session: { childId: 'c1', status: 'running' },
  });
  const result = evaluateResumeReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Cannot resume a session that is actively running')));
});

test('resume workflow: verified prior child returns HIGH with explicit unconfirmed provider restoration', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: 'c1',
    session: { childId: 'c1', status: 'succeeded' },
    resumeVerified: true,
  });
  const result = evaluateResumeReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.equal(result.restorationGuaranteed, false);
  assert.equal(result.providerAcceptance, 'unconfirmed');
  assert.ok(result.reasons.includes(HOST_READINESS_DISCLAIMER));
});

test('resume workflow: a host resume-unavailable hint is a LOW blocker', () => {
  for (const hint of [true, 'the saved provider session is gone']) {
    const input = fullyVerifiedBase({
      workflow: WORKFLOW_ACTIONS.RESUME,
      resumeChildId: 'c1',
      session: { childId: 'c1', status: 'succeeded' },
      resumeVerified: true,
      resumeUnavailable: hint,
    });
    const result = evaluateResumeReadiness(input);
    assert.equal(result.level, READINESS_LEVELS.LOW, `hint "${String(hint)}" must produce LOW`);
    assert.ok(result.blockers.some(b => b.includes('Resume is unavailable')));
  }
});

test('resume workflow: missing resume proof never produces HIGH', () => {
  const input = fullyVerifiedBase({
    workflow: WORKFLOW_ACTIONS.RESUME,
    resumeChildId: 'c1',
    session: { childId: 'c1', status: 'succeeded' },
  });
  const result = evaluateResumeReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('session home identity is unconfirmed')));
});

// -----------------------------------------------------------------------------
// Unknown evidence must never produce HIGH
// -----------------------------------------------------------------------------
test('unknown evidence never produces HIGH across all omitted verification flags', () => {
  const requiredFlags = [
    { label: 'grantVerified', base: fullyVerifiedBase, overrides: { grantVerified: false } },
    { label: 'projectRootVerified', base: fullyVerifiedBase, overrides: { projectRootVerified: false } },
    { label: 'sandboxVerified', base: fullyVerifiedBase, overrides: { sandboxVerified: false } },
    { label: 'adapterVerified', base: fullyVerifiedBase, overrides: { adapterVerified: false } },
    { label: 'cleanup verification', base: fullyVerifiedResumeBase, overrides: { cleanupStatus: 'unknown', cleanupVerified: false } },
    { label: 'delivery verification', base: fullyVerifiedResumeBase, overrides: { deliveryStatus: 'unknown', deliveryVerified: false } },
    { label: 'startPrerequisitesVerified', base: fullyVerifiedBase, overrides: { startPrerequisitesVerified: false } },
  ];

  for (const { label, base, overrides } of requiredFlags) {
    const input = base(overrides);
    const result = evaluateHostWorkflowReadiness(input);
    assert.equal(
      result.level,
      READINESS_LEVELS.MEDIUM,
      `Unverified ${label} must yield MEDIUM, got ${result.level}`
    );
    assert.ok(result.unknownEvidence.length > 0);
  }
});

// -----------------------------------------------------------------------------
// Current-branch & Project root validation
// -----------------------------------------------------------------------------
test('current-branch target mode: missing direct branch proof returns LOW', () => {
  const input = fullyVerifiedBase({
    targetMode: 'current-branch',
    directBranchProof: null,
    currentCheckoutValid: false,
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Current-branch target mode requires verified direct branch checkout proof')));
});

test('current-branch target mode: direct branch proof mismatch returns LOW', () => {
  const input = fullyVerifiedBase({
    targetMode: 'current-branch',
    directBranchProof: { checkoutPath: '/path/a' },
    directBranchProofMismatch: true,
  });
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.LOW);
  assert.ok(result.blockers.some(b => b.includes('Resolved run target does not match proven branch checkout')));
});

test('project root: invalid, non-existent or identity-changed returns LOW', () => {
  const inputInvalid = fullyVerifiedBase({ projectRootValid: false });
  assert.equal(evaluateHostWorkflowReadiness(inputInvalid).level, READINESS_LEVELS.LOW);

  const inputMissing = fullyVerifiedBase({ projectRootExists: false });
  assert.equal(evaluateHostWorkflowReadiness(inputMissing).level, READINESS_LEVELS.LOW);

  const inputChanged = fullyVerifiedBase({ projectRootIdentityChanged: true });
  assert.equal(evaluateHostWorkflowReadiness(inputChanged).level, READINESS_LEVELS.LOW);
});

// -----------------------------------------------------------------------------
// Route pause & Adapter readiness states
// -----------------------------------------------------------------------------
test('route pause policy: paused route returns LOW', () => {
  const inputFlag = fullyVerifiedBase({ routePaused: true });
  assert.equal(evaluateHostWorkflowReadiness(inputFlag).level, READINESS_LEVELS.LOW);

  const inputAdapter = fullyVerifiedBase({ adapter: { paused: true, status: 'ready' } });
  assert.equal(evaluateHostWorkflowReadiness(inputAdapter).level, READINESS_LEVELS.LOW);
});

test('adapter readiness: failed checks return LOW; pending/timed-out checks return MEDIUM', () => {
  const inputFailed = fullyVerifiedBase({
    adapter: { status: 'failed', reason: 'CLI binary not executable' },
  });
  const resFailed = evaluateHostWorkflowReadiness(inputFailed);
  assert.equal(resFailed.level, READINESS_LEVELS.LOW);
  assert.ok(resFailed.blockers.some(b => b.includes('CLI binary not executable')));

  const inputTimedOut = fullyVerifiedBase({
    adapter: { status: 'readiness-check-timed-out' },
  });
  const resTimedOut = evaluateHostWorkflowReadiness(inputTimedOut);
  assert.equal(resTimedOut.level, READINESS_LEVELS.MEDIUM);
  assert.ok(resTimedOut.unknownEvidence.some(e => e.includes('readiness-check-timed-out')));
});

// -----------------------------------------------------------------------------
// Explicit evidence map
// -----------------------------------------------------------------------------
test('evidence map: explicit evidence flags verify prerequisites', () => {
  const input = {
    workflow: WORKFLOW_ACTIONS.START,
    grant: { revoked: false },
    grantStatus: 'active',
    retainedFailureObserved: true,
    evidence: {
      hostRunning: true,
      grant: true,
      routeNotPaused: true,
      sandbox: true,
      adapter: true,
      cleanup: true,
      delivery: true,
      start: true,
    },
  };
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.HIGH);
  assert.equal(result.blockers.length, 0);
  assert.equal(result.unknownEvidence.length, 0);
});

// -----------------------------------------------------------------------------
// Read-only host readiness inspection tests
// -----------------------------------------------------------------------------
test('inspectHostWorkflowReadiness: detects unregistered agent adapter as LOW blocker', async () => {
  const host = {
    hasAgentAdapter: (kind) => kind === 'known-agent',
    isAgentGranted: () => true,
  };
  const res = await inspectHostWorkflowReadiness(host, {
    agentKind: 'unregistered-agent',
    workflow: 'start',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('not registered on this host')));
  assert.ok(res.gaps.some(g => g.includes('not registered on this host')));
});

test('inspectHostWorkflowReadiness: detects paused route as LOW blocker', async () => {
  const host = {
    hasAgentAdapter: () => true,
    agentRetryStatus: () => ({ state: 'paused', reason: 'owner paused agent' }),
    isAgentGranted: () => true,
  };
  const res = await inspectHostWorkflowReadiness(host, {
    agentKind: 'paused-agent',
    workflow: 'start',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('Agent route is paused')));
});

test('inspectHostWorkflowReadiness: detects draining host as LOW blocker', async () => {
  const host = {
    isDraining: () => true,
    hasAgentAdapter: () => true,
    isAgentGranted: () => true,
  };
  const res = await inspectHostWorkflowReadiness(host, {
    agentKind: 'test-agent',
    workflow: 'start',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('draining')));
});

test('inspectHostWorkflowReadiness: ungranted agent produces LOW with missing grant blocker', async () => {
  const host = {
    hasAgentAdapter: () => true,
    isAgentGranted: () => false,
    readTaskCouncil: async () => ({ ok: false }),
  };
  const res = await inspectHostWorkflowReadiness(host, {
    conversationId: 't1',
    agentKind: 'test-agent',
    workflow: 'start',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('ACP turn grant is missing')));
  assert.ok(res.gaps.length > 0);
});

test('inspectHostWorkflowReadiness: unknown evidence never produces HIGH; gaps are populated', async () => {
  const host = {
    hasAgentAdapter: () => true,
    isAgentGranted: () => true,
    agentRetryStatus: () => ({ state: 'unpaused' }),
  };
  // Calling inspection without full proof flags yields MEDIUM with explicit gaps
  const res = await inspectStartReadiness(host, {
    conversationId: 't1',
    agentKind: 'test-agent',
    projectRoot: '/test/repo',
  });
  assert.equal(res.level, READINESS_LEVELS.MEDIUM);
  assert.equal(res.providerAcceptance, 'unconfirmed');
  assert.equal(res.restorationGuaranteed, false);
  assert.ok(res.gaps.length > 0, 'gaps must be populated for MEDIUM');
  assert.ok(res.unknownEvidence.length > 0);
});

test('inspectHostWorkflowReadiness: verified host state produces HIGH with empty gaps and disclaimer', async () => {
  const host = {
    isDraining: () => false,
    hasAgentAdapter: () => true,
    isAgentGranted: () => true,
    agentRetryStatus: () => ({ state: 'unpaused' }),
  };
  const res = await inspectStartReadiness(host, {
    conversationId: 't1',
    agentKind: 'test-agent',
    projectRoot: '/test/repo',
    projectRootValid: true,
    projectRootExists: true,
    projectRootVerified: true,
    sandboxVerified: true,
    adapterVerified: true,
    routePaused: false,
    retainedFailureObserved: true,
    cleanupVerified: true,
    deliveryVerified: true,
    startPrerequisitesVerified: true,
  });
  assert.equal(res.level, READINESS_LEVELS.HIGH);
  assert.equal(res.gaps.length, 0);
  assert.equal(res.blockers.length, 0);
  assert.equal(res.providerAcceptance, 'unconfirmed');
  assert.equal(res.restorationGuaranteed, false);
  assert.equal(res.disclaimer, HOST_READINESS_DISCLAIMER);
});

test('inspectSendReadiness: non-existent child returns LOW with child not found', async () => {
  const host = {
    read: async () => ({ child: null }),
  };
  const res = await inspectSendReadiness(host, {
    childId: 'missing-child',
    conversationId: 't1',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.gaps.some(g => g.includes('Send requires an active session') || g.includes('missing')));
});

test('inspectSendReadiness: active running session with verified binding returns HIGH', async () => {
  const host = {
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'running',
        binding: { sessionId: 's1', connectionId: 'c1', jobId: 'j1' },
      },
    }),
  };
  const res = await inspectSendReadiness(host, {
    childId: 'child-1',
    conversationId: 't1',
    agentKind: 'test-agent',
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    routePaused: false,
    retainedFailureObserved: true,
    checkoutLockedByOther: false,
    checkoutLockObserved: true,
    evidence: {
      hostRunning: true,
      sandbox: true,
      adapter: true,
      delivery: true,
      session: true,
    },
  });
  assert.equal(res.level, READINESS_LEVELS.HIGH);
  assert.equal(res.gaps.length, 0);
});

test('inspectResumeReadiness: missing prior child returns LOW', async () => {
  const host = {
    read: async () => ({ child: null }),
  };
  const res = await inspectResumeReadiness(host, {
    resumeChildId: 'missing-prior',
    conversationId: 't1',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('was not found on host') || b.includes('existing prior child task')));
});

test('inspectResumeReadiness: running prior child returns LOW', async () => {
  const host = {
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'running',
        binding: { sessionId: 's1' },
      },
    }),
  };
  const res = await inspectResumeReadiness(host, {
    resumeChildId: 'running-child',
    conversationId: 't1',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('Cannot resume a session that is actively running')));
});

test('inspectResumeReadiness: verified prior child returns HIGH with explicit unconfirmed restoration', async () => {
  const host = {
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'succeeded',
        binding: { sessionId: 's1' },
      },
    }),
  };
  const res = await inspectResumeReadiness(host, {
    resumeChildId: 'prior-child-1',
    conversationId: 't1',
    agentKind: 'test-agent',
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    resumeVerified: true,
    sessionHomeIdentityValid: true,
    bindingMismatch: false,
    resumeUnavailable: false,
    routePaused: false,
    retainedFailureObserved: true,
    evidence: {
      hostRunning: true,
      sandbox: true,
      adapter: true,
      cleanup: true,
      delivery: true,
    },
  });
  assert.equal(res.level, READINESS_LEVELS.HIGH);
  assert.equal(res.restorationGuaranteed, false);
  assert.equal(res.providerAcceptance, 'unconfirmed');
  assert.ok(res.reasons.includes(HOST_READINESS_DISCLAIMER));
});

test('inspectResumeReadiness: host resume-unavailable hint returns LOW', async () => {
  const host = {
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'succeeded',
        binding: { sessionId: 's1' },
      },
    }),
  };
  const res = await inspectResumeReadiness(host, {
    resumeChildId: 'prior-child-1',
    conversationId: 't1',
    agentKind: 'test-agent',
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    resumeVerified: true,
    sessionHomeIdentityValid: true,
    bindingMismatch: false,
    resumeUnavailable: 'the saved provider session is gone',
    routePaused: false,
    retainedFailureObserved: true,
    evidence: {
      hostRunning: true,
      sandbox: true,
      adapter: true,
      cleanup: true,
      delivery: true,
    },
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.ok(res.blockers.some(b => b.includes('Resume is unavailable')));
});

// -----------------------------------------------------------------------------
// WP2 inspection truthfulness: pause, revision, selection, malformed workflow,
// closed sessions and hostless callers
// -----------------------------------------------------------------------------
test('WP2-12 exact routePaused tuple: false verifies, true blocks, kind-level only stays unknown', async () => {
  const baseHost = {
    isDraining: () => false,
    hasAgentAdapter: () => true,
    isAgentGranted: () => true,
    agentRetryStatus: () => ({ state: 'unpaused' }),
  };
  const verifiedParams = {
    conversationId: 't1',
    agentKind: 'test-agent',
    projectRoot: '/test/repo',
    projectRootValid: true,
    projectRootExists: true,
    projectRootVerified: true,
    sandboxVerified: true,
    adapterVerified: true,
    retainedFailureObserved: true,
    startPrerequisitesVerified: true,
  };

  const exactFalse = await inspectStartReadiness(baseHost, { ...verifiedParams, routePaused: false });
  assert.equal(exactFalse.level, READINESS_LEVELS.HIGH);
  assert.ok(exactFalse.verifiedPrerequisites.some(p => p.includes('Agent route is not paused')));

  const exactTrue = await inspectStartReadiness(baseHost, { ...verifiedParams, routePaused: true });
  assert.equal(exactTrue.level, READINESS_LEVELS.LOW);
  assert.ok(exactTrue.blockers.some(b => b.includes('Agent route is paused')));

  const kindLevelOnly = await inspectStartReadiness(baseHost, { ...verifiedParams });
  assert.equal(kindLevelOnly.level, READINESS_LEVELS.MEDIUM);
  assert.ok(kindLevelOnly.unknownEvidence.some(e => e.includes('route pause check is unconfirmed')));
  assert.equal(kindLevelOnly.verifiedPrerequisites.some(p => p.includes('Agent route is not paused')), false);
});

test('WP2-11 runtime revision: mismatch fails the adapter, expected without observation never verifies', async () => {
  const expected = 'a'.repeat(64);
  const observed = 'b'.repeat(64);
  const host = {
    isDraining: () => false,
    hasAgentAdapter: () => true,
    isAgentGranted: () => true,
  };
  const verifiedParams = {
    conversationId: 't1',
    agentKind: 'test-agent',
    projectRoot: '/test/repo',
    projectRootValid: true,
    projectRootExists: true,
    projectRootVerified: true,
    sandboxVerified: true,
    adapterVerified: true,
    routePaused: false,
    retainedFailureObserved: true,
    startPrerequisitesVerified: true,
  };

  const matching = await inspectStartReadiness(host, {
    ...verifiedParams, runtimeRevision: expected, observedRuntimeRevision: expected,
  });
  assert.equal(matching.level, READINESS_LEVELS.HIGH);

  const mismatched = await inspectStartReadiness(host, {
    ...verifiedParams, runtimeRevision: expected, observedRuntimeRevision: observed,
  });
  assert.equal(mismatched.level, READINESS_LEVELS.LOW);
  assert.ok(mismatched.blockers.some(b => b.includes('runtime revision') && b.includes(expected) && b.includes(observed)));

  const unobserved = await inspectStartReadiness(host, {
    ...verifiedParams, runtimeRevision: expected,
  });
  assert.equal(unobserved.level, READINESS_LEVELS.MEDIUM);
  assert.ok(unobserved.unknownEvidence.some(e => e.includes('Adapter host interface readiness is unverified')));
});

test('WP2-10 send selection mismatch between request and saved child is a LOW blocker', async () => {
  const host = {
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'running',
        agentKind: 'test-agent',
        modelId: 'model-high',
        effortId: 'effort-high',
        targetMode: 'read-only',
        accessMode: 'ordinary',
        binding: { sessionId: 's1', connectionId: 'c1', jobId: 'j1' },
      },
    }),
  };
  const verifiedParams = {
    childId: 'child-1',
    conversationId: 't1',
    workflow: 'send',
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    routePaused: false,
    retainedFailureObserved: true,
    checkoutLockedByOther: false,
    checkoutLockObserved: true,
    evidence: {
      hostRunning: true,
      sandbox: true,
      adapter: true,
      delivery: true,
      session: true,
    },
  };

  const mismatched = await inspectSendReadiness(host, {
    ...verifiedParams,
    agentKind: 'test-agent',
    modelId: 'model-low',
    effortId: 'effort-high',
  });
  assert.equal(mismatched.level, READINESS_LEVELS.LOW);
  assert.ok(mismatched.blockers.some(b =>
    b.includes('modelId') && b.includes('model-low') && b.includes('model-high')));

  const matching = await inspectSendReadiness(host, {
    ...verifiedParams,
    agentKind: 'test-agent',
    modelId: 'model-high',
    effortId: 'effort-high',
    targetMode: 'read-only',
    accessMode: 'ordinary',
  });
  assert.equal(matching.level, READINESS_LEVELS.HIGH);
  assert.equal(matching.blockers.length, 0);
  assert.deepEqual(matching.evaluatedSelection, {
    agentKind: 'test-agent',
    modelId: 'model-high',
    effortId: 'effort-high',
    targetMode: 'read-only',
    accessMode: 'ordinary',
  });
});

test('WP2-10 resume selection mismatch between request and saved child is a LOW blocker', async () => {
  const host = {
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'succeeded',
        agentKind: 'test-agent',
        modelId: 'model-high',
        effortId: 'effort-high',
        targetMode: 'read-only',
        accessMode: 'ordinary',
        binding: { sessionId: 's1' },
      },
    }),
  };
  const verifiedParams = {
    resumeChildId: 'prior-child-1',
    conversationId: 't1',
    workflow: 'resume',
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    resumeVerified: true,
    sessionHomeIdentityValid: true,
    bindingMismatch: false,
    resumeUnavailable: false,
    routePaused: false,
    retainedFailureObserved: true,
    evidence: {
      hostRunning: true,
      sandbox: true,
      adapter: true,
      cleanup: true,
      delivery: true,
    },
  };

  const mismatched = await inspectResumeReadiness(host, {
    ...verifiedParams,
    agentKind: 'test-agent',
    modelId: 'model-low',
    effortId: 'effort-high',
  });
  assert.equal(mismatched.level, READINESS_LEVELS.LOW);
  assert.ok(mismatched.blockers.some(b =>
    b.includes('modelId') && b.includes('model-low') && b.includes('model-high')));

  const matching = await inspectResumeReadiness(host, {
    ...verifiedParams,
    agentKind: 'test-agent',
    modelId: 'model-high',
    effortId: 'effort-high',
    targetMode: 'read-only',
    accessMode: 'ordinary',
  });
  assert.equal(matching.level, READINESS_LEVELS.HIGH);
  assert.deepEqual(matching.evaluatedSelection, {
    agentKind: 'test-agent',
    modelId: 'model-high',
    effortId: 'effort-high',
    targetMode: 'read-only',
    accessMode: 'ordinary',
  });
});

test('WP2-17 an explicitly malformed workflow is LOW and never coerced to START', async () => {
  const host = {
    isDraining: () => false,
    hasAgentAdapter: () => true,
    isAgentGranted: () => true,
  };
  const res = await inspectHostWorkflowReadiness(host, {
    workflow: 'grant-everything',
    conversationId: 't1',
    agentKind: 'test-agent',
  });
  assert.equal(res.level, READINESS_LEVELS.LOW);
  assert.equal(res.workflow, null);
  assert.ok(res.blockers.some(b => b.includes('Invalid ACP workflow action') && b.includes('grant-everything')));
  assert.equal(res.verifiedPrerequisites.length, 0);

  const malformedAction = await inspectHostWorkflowReadiness(host, { action: 'resume-ish', childId: 'child-1' });
  assert.equal(malformedAction.level, READINESS_LEVELS.LOW);
  assert.ok(malformedAction.blockers.some(b => b.includes('Invalid ACP workflow action')));

  // Only an absent workflow is inferred from the query shape.
  const inferredStart = await inspectHostWorkflowReadiness(host, { conversationId: 't1' });
  assert.equal(inferredStart.workflow, WORKFLOW_ACTIONS.START);
  const inferredSend = await inspectHostWorkflowReadiness({ read: async () => ({ child: null }) }, { childId: 'child-1' });
  assert.equal(inferredSend.workflow, WORKFLOW_ACTIONS.SEND);
});

test('WP2-19 a hostless caller cannot reach HIGH from asserted evidence and flags', async () => {
  const forged = {
    workflow: 'start',
    conversationId: 't1',
    agentKind: 'test-agent',
    draining: false,
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    routePaused: false,
    retainedFailure: false,
    retainedFailureObserved: true,
    cleanupVerified: true,
    deliveryVerified: true,
    startPrerequisitesVerified: true,
    sandboxVerified: true,
    adapterVerified: true,
    sessionVerified: true,
    evidence: {
      hostRunning: true,
      grant: true,
      routeNotPaused: true,
      sandbox: true,
      adapter: true,
      noRetainedFailure: true,
      cleanup: true,
      delivery: true,
      start: true,
    },
  };
  const res = await inspectHostWorkflowReadiness({}, forged);
  assert.notEqual(res.level, READINESS_LEVELS.HIGH);
  assert.equal(res.level, READINESS_LEVELS.MEDIUM);
  assert.ok(res.unknownEvidence.length > 0);
  assert.equal(res.verifiedPrerequisites.length, 0);
  assert.equal(res.gaps.length > 0, true);
});

// -----------------------------------------------------------------------------
// Live Host Service & IPC Bridge Integration Tests
// -----------------------------------------------------------------------------
test('host service integration: inspectWorkflowReadiness accurately tracks grant lifecycle and session state', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-host-test-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });

  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'a'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  try {
    // 1. Unregistered agent kind yields LOW
    const resUnregistered = await service.inspectWorkflowReadiness({ conversationId: 'c1', agentKind: 'unknown-agent' });
    assert.equal(resUnregistered.ok, true);
    assert.equal(resUnregistered.json.level, READINESS_LEVELS.LOW);
    assert.ok(resUnregistered.json.blockers.some(b => b.includes('not registered on this host')));

    // 2. Uncommitted grant yields LOW
    const resNoGrant = await service.inspectWorkflowReadiness({ conversationId: 'c1', turnId: 't1', agentKind: 'test-agent' });
    assert.equal(resNoGrant.ok, true);
    assert.equal(resNoGrant.json.level, READINESS_LEVELS.LOW);
    assert.ok(resNoGrant.json.blockers.some(b => b.includes('ACP turn grant is missing')));

    // 3. Prepare and commit grant
    const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision };
    const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config] });
    assert.equal(prep.ok, true);
    const commit = await service.grantCommit({
      conversationId: 'c1', threadId: 'c1', turnId: 't1',
      intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config],
    });
    assert.equal(commit.ok, true);

    // 4. Committed grant inspected -> grant verified
    const resGranted = await service.inspectWorkflowReadiness({ conversationId: 'c1', turnId: 't1', agentKind: 'test-agent' });
    assert.equal(resGranted.ok, true);
    assert.ok(resGranted.json.verifiedPrerequisites.some(p => p.includes('Active non-revoked turn grant committed')));

    // 5. Revoking the grant updates inspection to LOW
    await service.revokeGrant({ conversationId: 'c1', threadId: 'c1', turnId: 't1' });
    const resRevoked = await service.inspectWorkflowReadiness({ conversationId: 'c1', turnId: 't1', agentKind: 'test-agent' });
    assert.equal(resRevoked.ok, true);
    assert.equal(resRevoked.json.level, READINESS_LEVELS.LOW);
    assert.ok(resRevoked.json.blockers.some(b => b.includes('ACP turn grant has been revoked')));

    // 6. Send inspection on non-existent child returns LOW
    const resMissingChild = await service.inspectWorkflowReadiness({ conversationId: 'c1', childId: 'non-existent-child', workflow: 'send' });
    assert.equal(resMissingChild.ok, true);
    assert.equal(resMissingChild.json.level, READINESS_LEVELS.LOW);
    assert.ok(resMissingChild.json.blockers.some(b => b.includes('was not found on host')));

    // 7. Commit new turn grant and store a child task to inspect send readiness
    const prep2 = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config] });
    assert.equal(prep2.ok, true);
    const commit2 = await service.grantCommit({
      conversationId: 'c1', threadId: 'c1', turnId: 't2',
      intentId: prep2.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config],
    });
    assert.equal(commit2.ok, true);

    // 7. Commit new turn grant and start a child task to inspect send readiness
    const started = await service.startGrantedChild({
      conversationId: 'c1', turnId: 't2', agentKind: 'test-agent', message: 'Review the task',
    });
    assert.equal(started.ok, true);

    const resSend = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't2', childId: started.json.childId, workflow: 'send',
      agentKind: 'test-agent',
      sandboxVerified: true, cleanupVerified: true, deliveryVerified: true,
      evidence: { hostRunning: true, routeNotPaused: true, session: true },
    });
    assert.equal(resSend.ok, true);
    // The host observed the child/binding/retention facts, but a read-only
    // child has no checkout-ownership observation, so the unobserved lock
    // state must cap confidence at MEDIUM (WP2-27) rather than HIGH.
    assert.equal(resSend.json.level, READINESS_LEVELS.MEDIUM);
    assert.ok(resSend.json.unknownEvidence.some(u => u.includes('Checkout lock ownership')));
    assert.ok(resSend.json.verifiedPrerequisites.some(p => p.includes('Active session binding confirmed')));
    assert.equal(resSend.json.providerAcceptance, 'unconfirmed');
    assert.equal(resSend.json.restorationGuaranteed, false);
    // WP2-10: the verdict carries the evaluated selection fingerprint.
    assert.deepEqual(resSend.json.evaluatedSelection, {
      agentKind: 'test-agent',
      modelId: 'test-model',
      effortId: 'high',
      targetMode: 'read-only',
      accessMode: 'ordinary',
    });

    // WP2-10: a SEND request that selects a different run target than the
    // saved child session is a blocker, never a HIGH verdict.
    const resMismatchedTarget = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't2', childId: started.json.childId, workflow: 'send',
      agentKind: 'test-agent', targetMode: 'current-branch',
    });
    assert.equal(resMismatchedTarget.ok, true);
    assert.equal(resMismatchedTarget.json.level, READINESS_LEVELS.LOW);
    assert.ok(resMismatchedTarget.json.blockers.some(b =>
      b.includes('targetMode') && b.includes('current-branch') && b.includes('read-only')));
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('bridge integration: renderer bridge dispatches inspectWorkflowReadiness without dispatch gates', async () => {
  const calls = [];
  const mockPost = async (route, { params }) => {
    calls.push({ route, params });
    if (route === ROUTES.inspectWorkflowReadiness) {
      if (params.agentKind === 'blocked-agent') {
        return {
          ok: true,
          json: {
            level: READINESS_LEVELS.LOW,
            reasons: ['Agent blocked by host policy'],
            blockers: ['Agent blocked by host policy'],
            gaps: ['Agent blocked by host policy'],
            disclaimer: HOST_READINESS_DISCLAIMER,
            providerAcceptance: 'unconfirmed',
            restorationGuaranteed: false,
          },
        };
      }
      return {
        ok: true,
        json: {
          level: READINESS_LEVELS.HIGH,
          reasons: ['Host prerequisites verified', HOST_READINESS_DISCLAIMER],
          blockers: [],
          gaps: [],
          disclaimer: HOST_READINESS_DISCLAIMER,
          providerAcceptance: 'unconfirmed',
          restorationGuaranteed: false,
        },
      };
    }
    return { ok: false, error: 'unknown route' };
  };

  const context = { post: mockPost, setTimeout, clearTimeout };
  vm.runInNewContext(
    rendererBridgeSource({
      initialEnabledForTests: true,
      requestAsset: 'fake.js',
      requestExportName: 'post',
    }).replace('import("./fake.js")', 'Promise.resolve({post:post})'),
    context
  );

  const bridgeApi = context.__codexLinuxAcpTaskUiBridge;
  assert.equal(typeof bridgeApi.inspectWorkflowReadiness, 'function');

  // Verify successful high-readiness query crossing bridge
  const highResult = await bridgeApi.inspectWorkflowReadiness({
    conversationId: 'c1',
    agentKind: 'test-agent',
    workflow: 'start',
  });
  assert.equal(highResult.level, READINESS_LEVELS.HIGH);
  assert.equal(highResult.providerAcceptance, 'unconfirmed');
  assert.equal(highResult.restorationGuaranteed, false);
  const readinessCalls = calls.filter(c => c.route === ROUTES.inspectWorkflowReadiness);
  assert.equal(readinessCalls.length, 1);
  assert.equal(readinessCalls[0].params.agentKind, 'test-agent');

  // Verify blocked query crossing bridge
  const lowResult = await bridgeApi.inspectWorkflowReadiness({
    conversationId: 'c1',
    agentKind: 'blocked-agent',
    workflow: 'start',
  });
  assert.equal(lowResult.level, READINESS_LEVELS.LOW);
  assert.ok(lowResult.blockers.includes('Agent blocked by host policy'));
});

test('host service: rejects caller-supplied forged grant, grantStatus, grantVerified and adapter fields', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-forged-test-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });

  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'b'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  service.registerAgentAdapter({
    kind: 'failing-agent', label: 'Failing agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: false, status: 'failed', reason: 'Required toolchain binary missing',
      expectedVersion: '1', installedVersion: null,
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async () => { throw new Error('not callable'); },
    sendMessage: async () => { throw new Error('not callable'); },
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  try {
    // 1. Forged grant on conversation without committed grant is rejected
    const forgedGrantRes = await service.inspectWorkflowReadiness({
      conversationId: 'chat-without-grant',
      agentKind: 'test-agent',
      workflow: 'start',
      grant: { revoked: false, agentKinds: ['test-agent'] },
      grantStatus: 'active',
      grantVerified: true,
    });
    assert.equal(forgedGrantRes.ok, true);
    assert.equal(forgedGrantRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedGrantRes.json.blockers.some(b => b.includes('ACP turn grant is missing')));

    // 2. Forged active grant when host grant is revoked is rejected
    const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision };
    const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config] });
    assert.equal(prep.ok, true);
    await service.grantCommit({
      conversationId: 'c1', threadId: 'c1', turnId: 't1',
      intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config],
    });
    await service.revokeGrant({ conversationId: 'c1', threadId: 'c1', turnId: 't1' });

    const forgedRevokedRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', workflow: 'start',
      grant: { revoked: false, agentKinds: ['test-agent'] },
      grantStatus: 'active',
      grantVerified: true,
    });
    assert.equal(forgedRevokedRes.ok, true);
    assert.equal(forgedRevokedRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedRevokedRes.json.blockers.some(b => b.includes('ACP turn grant has been revoked')));

    // 3. Forged ready adapter on unregistered agent kind is rejected
    const forgedUnregisteredRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'unregistered-agent', workflow: 'start',
      adapter: { status: 'ready' },
      adapterVerified: true,
    });
    assert.equal(forgedUnregisteredRes.ok, true);
    assert.equal(forgedUnregisteredRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedUnregisteredRes.json.blockers.some(b => b.includes('not registered on this host')));

    // 4. Forged ready adapter on failed agent is rejected
    await service.eligibleAgents();
    const forgedFailedRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'failing-agent', workflow: 'start',
      adapter: { status: 'ready' },
      adapterVerified: true,
    });
    assert.equal(forgedFailedRes.ok, true);
    assert.equal(forgedFailedRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedFailedRes.json.blockers.some(b => b.includes('Required toolchain binary missing')));
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('host service: keeps missing readiness observations unknown (never ready or HIGH)', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-unobserved-test-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });

  const modelOptions = [{ id: 'test-model', label: 'Test model' }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'c'.repeat(64);

  // Register adapter without running readiness checks or discovery
  service.registerAgentAdapter({
    kind: 'fresh-unobserved-agent', label: 'Fresh unobserved agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeRevision }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async () => ({ sessionId: 's1' }),
    sendMessage: async () => ({ turnComplete: true }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  try {
    // 1. Missing observation must be treated as unknown, never ready or HIGH
    const unobservedRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', agentKind: 'fresh-unobserved-agent', workflow: 'start',
      sandboxVerified: true, cleanupVerified: true, deliveryVerified: true,
    });
    assert.equal(unobservedRes.ok, true);
    assert.notEqual(unobservedRes.json.level, READINESS_LEVELS.HIGH);
    assert.ok(unobservedRes.json.unknownEvidence.some(u => u.includes('Adapter host interface readiness is unverified')));

    // 2. Forged caller-supplied adapter: { status: 'ready' } cannot override missing observation
    const forgedObsRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', agentKind: 'fresh-unobserved-agent', workflow: 'start',
      adapter: { status: 'ready' },
      adapterVerified: true,
      sandboxVerified: true, cleanupVerified: true, deliveryVerified: true,
    });
    assert.equal(forgedObsRes.ok, true);
    assert.notEqual(forgedObsRes.json.level, READINESS_LEVELS.HIGH);
    assert.ok(forgedObsRes.json.unknownEvidence.some(u => u.includes('Adapter host interface readiness is unverified')));
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('host service: refuses and hides child sessions from other chats and unbound queries', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-cross-chat-test-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });

  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'd'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const project = mkdtempSync(path.join(rootDir, 'project-'));
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision, projectRoot: project };

  // Prepare and commit grants for chat-1 and chat-2
  const prep1 = await service.prepareGrant({ conversationId: 'chat-1', agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: project });
  await service.grantCommit({
    conversationId: 'chat-1', threadId: 'chat-1', turnId: 't1',
    intentId: prep1.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: project,
  });
  const prep2 = await service.prepareGrant({ conversationId: 'chat-2', agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: project });
  await service.grantCommit({
    conversationId: 'chat-2', threadId: 'chat-2', turnId: 't1',
    intentId: prep2.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: project,
  });

  // Start child task belonging to chat-1
  const started = await service.startGrantedChild({
    conversationId: 'chat-1', turnId: 't1', agentKind: 'test-agent', message: 'Review change in chat-1',
  });
  assert.equal(started.ok, true);
  const childId = started.json.childId;

  try {
    // 1. Cross-chat send inspection: chat-2 queries child belonging to chat-1
    const crossChatSend = await service.inspectWorkflowReadiness({
      conversationId: 'chat-2', turnId: 't1', childId, workflow: 'send', agentKind: 'test-agent',
    });
    assert.equal(crossChatSend.ok, true);
    assert.equal(crossChatSend.json.level, READINESS_LEVELS.LOW);
    assert.ok(crossChatSend.json.blockers.some(b => b.includes('was not found on host')));

    // 2. Cross-chat send inspection with caller-supplied forged session: must still be refused and hidden
    const forgedCrossChatSend = await service.inspectWorkflowReadiness({
      conversationId: 'chat-2', turnId: 't1', childId, workflow: 'send', agentKind: 'test-agent',
      session: { childId, status: 'running', binding: { sessionId: 'fake-session' } },
      sessionVerified: true,
    });
    assert.equal(forgedCrossChatSend.ok, true);
    assert.equal(forgedCrossChatSend.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedCrossChatSend.json.blockers.some(b => b.includes('was not found on host')));

    // 3. Unbound query without conversationId must refuse and hide child
    const unboundSend = await service.inspectWorkflowReadiness({
      childId, workflow: 'send', agentKind: 'test-agent',
    });
    assert.equal(unboundSend.ok, true);
    assert.equal(unboundSend.json.level, READINESS_LEVELS.LOW);

    // 4. Cross-chat resume inspection: chat-2 queries resume of child belonging to chat-1
    const crossChatResume = await service.inspectWorkflowReadiness({
      conversationId: 'chat-2', turnId: 't1', resumeChildId: childId, workflow: 'resume', agentKind: 'test-agent',
    });
    assert.equal(crossChatResume.ok, true);
    assert.equal(crossChatResume.json.level, READINESS_LEVELS.LOW);
    assert.ok(crossChatResume.json.blockers.some(b => b.includes('was not found on host') || b.includes('existing prior child task')));
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('host service: rejects caller-supplied forged projectRoot, host/service overrides, sandbox, and verification inputs', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-forged-inputs-test-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });

  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'f'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const validProject = mkdtempSync(path.join(rootDir, 'valid-project-'));
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision, projectRoot: validProject };

  const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject });
  await service.grantCommit({
    conversationId: 'c1', threadId: 'c1', turnId: 't1',
    intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject,
  });

  try {
    // 1. A caller-supplied projectRoot never overrides the grant's checkout
    // authority (WP2-26): the forged invalid root and its forged validation
    // flags cannot lower or raise readiness for the grant's valid root.
    const nonexistentPath = path.join(rootDir, 'definitely-nonexistent-path-12345');
    const forgedProjectRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', workflow: 'start',
      projectRoot: nonexistentPath,
      projectRootValid: true,
      projectRootExists: true,
      projectRootVerified: true,
    });
    assert.equal(forgedProjectRes.ok, true);
    assert.equal(forgedProjectRes.json.blockers.some(b => b.includes('Project root directory is invalid or inaccessible')), false);
    assert.equal(forgedProjectRes.json.verifiedPrerequisites.some(p => p.includes('Project root directory validated and accessible')), true);

    // 2. Forged host/service overrides cannot hijack host inspection
    const forgedHostOverrideRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'unregistered-agent', workflow: 'start',
      host: {
        hasAgentAdapter: () => true,
        isDraining: () => false,
      },
      service: {
        hasAgentAdapter: () => true,
      },
    });
    assert.equal(forgedHostOverrideRes.ok, true);
    assert.equal(forgedHostOverrideRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedHostOverrideRes.json.blockers.some(b => b.includes('not registered on this host')));

    // 3. Forged sandboxVerified / sandbox object cannot forge confinement on unverified agent
    service.registerAgentAdapter({
      kind: 'unverified-sandbox-agent', label: 'Unverified Sandbox Agent',
      readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
      worktreeRole: { admittedBy: 'test', roleId: 'r2' },
      readinessCheck: async () => ({
        eligible: true, status: 'ready', runtimeRevision, modelOptions,
        expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
        runtimeIdentityVerified: true, confinementVerified: false,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
      }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: '/test' }),
      createSession: async () => ({ sessionId: 's1' }),
      sendMessage: async () => ({ turnComplete: true }),
      cancel: async () => ({ cancelled: true }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });

    const forgedSandboxRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'unverified-sandbox-agent', workflow: 'start',
      sandboxVerified: true,
      sandbox: { confinementAvailable: true, confinementVerified: true },
    });
    assert.equal(forgedSandboxRes.ok, true);
    assert.notEqual(forgedSandboxRes.json.level, READINESS_LEVELS.HIGH);
    assert.ok(!forgedSandboxRes.json.verifiedPrerequisites.some(p => p.includes('Sandbox process confinement verified')));

    // 4. Forged startPrerequisitesVerified on ungranted conversation is rejected
    const forgedStartPrereqRes = await service.inspectWorkflowReadiness({
      conversationId: 'ungranted-chat', turnId: 't1', agentKind: 'test-agent', workflow: 'start',
      startPrerequisitesVerified: true,
      cleanupVerified: true,
      deliveryVerified: true,
    });
    assert.equal(forgedStartPrereqRes.ok, true);
    assert.equal(forgedStartPrereqRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(forgedStartPrereqRes.json.blockers.some(b => b.includes('ACP turn grant is missing')));

    // 5. Direct inspectHostWorkflowReadiness rejects host/service overrides and non-existent projectRoot
    const realHost = {
      hasAgentAdapter: (kind) => kind === 'test-agent',
      validateProjectRoot: async () => { throw new Error('ENOENT'); },
    };
    const directRes = await inspectHostWorkflowReadiness(realHost, {
      host: { hasAgentAdapter: () => true },
      service: { hasAgentAdapter: () => true },
      agentKind: 'unregistered-agent',
      projectRoot: '/fake/path',
      projectRootValid: true,
      projectRootVerified: true,
    });
    assert.equal(directRes.level, READINESS_LEVELS.LOW);
    assert.ok(directRes.blockers.some(b => b.includes('not registered on this host')));
    assert.ok(directRes.blockers.some(b => b.includes('Project root directory is invalid or inaccessible')));
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('host service: missing host evidence for cleanup, delivery, confinement or trusted-host produces MEDIUM, never HIGH', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-missing-evidence-test-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });

  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'e'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const validProject = mkdtempSync(path.join(rootDir, 'valid-project-'));
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision, projectRoot: validProject };

  const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject });
  await service.grantCommit({
    conversationId: 'c1', threadId: 'c1', turnId: 't1',
    intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject,
  });

  try {
    // 1. Start workflow with active grant but unobserved adapter, confinement and
    // retention facts: readiness stays MEDIUM, never HIGH.
    const startRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.json.level, READINESS_LEVELS.MEDIUM);
    // A fresh start has no prior child record on this host, so the host
    // observes that no retained failure can fence it; retention is not an
    // unknown for START. The missing adapter/confinement evidence still keeps
    // the result at MEDIUM.
    assert.ok(startRes.json.verifiedPrerequisites.some(p =>
      p.includes('No unreconciled prior failure')) ||
      startRes.json.unknownEvidence.some(u => u.includes('failure retention status is unverified')));
    assert.ok(startRes.json.unknownEvidence.some(u =>
      u.includes('Start parameters and initial target resolution are unverified') ||
      u.includes('selection is incomplete')));
    assert.ok(startRes.json.gaps.length > 0);

    // 2. Adapter with ready report but unverified confinement does not produce HIGH
    service.registerAgentAdapter({
      kind: 'ready-unconfined-agent', label: 'Ready Unconfined Agent',
      readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
      worktreeRole: { admittedBy: 'test', roleId: 'r2' },
      readinessCheck: async () => ({
        eligible: true, status: 'ready', runtimeRevision, modelOptions,
        expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
        runtimeIdentityVerified: true, confinementVerified: false,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
      }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: '/test' }),
      createSession: async () => ({ sessionId: 's1' }),
      sendMessage: async () => ({ turnComplete: true }),
      cancel: async () => ({ cancelled: true }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });

    await service.eligibleAgents();
    const unconfinedRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'ready-unconfined-agent', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(unconfinedRes.ok, true);
    assert.notEqual(unconfinedRes.json.level, READINESS_LEVELS.HIGH);
    assert.ok(
      unconfinedRes.json.unknownEvidence.some(u => u.includes('Sandbox confinement environment is unverified') || u.includes('Adapter host interface readiness is unverified')) ||
      unconfinedRes.json.blockers.some(b => b.includes('not authorized') || b.includes('confinement') || b.includes('failed'))
    );

    // 3. Trusted-host selection with missing workspace root or invalid boot identity does not produce HIGH
    const trustedRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', workflow: 'start',
      accessMode: 'trusted-full-host',
      projectRoot: null,
    });
    assert.equal(trustedRes.ok, true);
    assert.notEqual(trustedRes.json.level, READINESS_LEVELS.HIGH);
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('trusted-host selection: missing workspace identity observation returns MEDIUM (never HIGH)', () => {
  const input = fullyVerifiedBase({
    accessMode: 'trusted-full-host',
    trustedHost: {
      routeId: 'route-test',
      launchReady: true,
      runtimeDigestVerified: true,
      osUidValid: true,
      bootIdValid: true,
      // workspaceIdentityValid is undefined/omitted
    },
    trustedHostVerified: undefined,
  });
  input.grant.trustedHosts = new Map([[JSON.stringify([input.agent.kind, input.agent.modelId, input.agent.effortId]), {}]]);
  const result = evaluateHostWorkflowReadiness(input);
  assert.equal(result.level, READINESS_LEVELS.MEDIUM);
  assert.ok(result.unknownEvidence.some(e => e.includes('Trusted-host route launch readiness or runtime digest unconfirmed')));
});

test('host service: send workflow without explicit agentKind derives agent and verified prerequisites from active child session', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-test-send-derive-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({
    rootDir,
    storeFactory: () => store,
    logLevel: 'silent',
  });

  const modelOptions = [{ id: 'test-model', label: 'Test Model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'e'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const validProject = mkdtempSync(path.join(rootDir, 'valid-project-'));
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision, projectRoot: validProject };

  const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject });
  await service.grantCommit({
    conversationId: 'c1', threadId: 'c1', turnId: 't1',
    intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject,
  });

  try {
    const startRes = await service.startGrantedChild({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', message: 'hello',
    });
    assert.equal(startRes.ok, true);
    const childId = startRes.json.childId;

    // Send readiness query without agentKind: host inspects child session, derives test-agent
    const sendRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', childId, workflow: 'send',
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.json.verifiedPrerequisites.some(v => v.includes('Active session binding confirmed')), true);
    assert.equal(sendRes.json.verifiedPrerequisites.some(v => v.includes('Adapter host readiness check passed')), true);
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('host service: exact selection, ungranted model/effort, and access/target mismatch checks', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-test-exact-selection-'));
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({
    rootDir,
    storeFactory: () => store,
    logLevel: 'silent',
  });

  const modelOptions = [{ id: 'test-model', label: 'Test Model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'e'.repeat(64);

  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });

  const validProject = mkdtempSync(path.join(rootDir, 'valid-project-'));
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', targetMode: 'isolated-worktree', catalogRevision, runtimeRevision, projectRoot: validProject };

  const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject });
  await service.grantCommit({
    conversationId: 'c1', threadId: 'c1', turnId: 't1',
    intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config], projectRoot: validProject,
  });

  try {
    // 1. Ungranted model returns LOW
    const ungrantedModelRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', modelId: 'unsupported-model', effortId: 'high', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(ungrantedModelRes.ok, true);
    assert.equal(ungrantedModelRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(ungrantedModelRes.json.blockers.some(b => b.includes('does not match granted model')));

    // 2. Ungranted effort returns LOW
    const ungrantedEffortRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', modelId: 'test-model', effortId: 'low', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(ungrantedEffortRes.ok, true);
    assert.equal(ungrantedEffortRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(ungrantedEffortRes.json.blockers.some(b => b.includes('Reasoning effort "low" is not authorized')));

    // 3. Mismatched target mode returns LOW
    const mismatchedTargetRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', modelId: 'test-model', effortId: 'high', targetMode: 'current-branch', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(mismatchedTargetRes.ok, true);
    assert.equal(mismatchedTargetRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(mismatchedTargetRes.json.blockers.some(b => b.includes('does not match granted target mode')));

    // 4. Mismatched access mode returns LOW
    const mismatchedAccessRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', modelId: 'test-model', effortId: 'high', accessMode: 'trusted-full-host', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(mismatchedAccessRes.ok, true);
    assert.equal(mismatchedAccessRes.json.level, READINESS_LEVELS.LOW);
    assert.ok(mismatchedAccessRes.json.blockers.some(b => b.includes('does not match granted access mode')));

    // 5. Incomplete selection (omitted effortId) leaves readiness unknown (MEDIUM, never HIGH)
    const incompleteRes = await service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', workflow: 'start', projectRoot: validProject,
    });
    assert.equal(incompleteRes.ok, true);
    assert.equal(incompleteRes.json.level, READINESS_LEVELS.MEDIUM);
    assert.ok(incompleteRes.json.unknownEvidence.some(u => u.includes('selection is incomplete')));
  } finally {
    await service.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});


test('trusted-host readiness uses the exact model and effort selection', () => {
  const input = fullyVerifiedBase();
  const first = input.agent;
  const firstKey = JSON.stringify([first.kind, first.modelId, first.effortId]);
  const second = { ...first, modelId: `${first.modelId}-other`, accessMode: 'ordinary' };
  const secondKey = JSON.stringify([second.kind, second.modelId, second.effortId]);
  const firstConfig = input.grant.agentConfigs.get(firstKey);
  input.grant.agentConfigs.set(secondKey, { ...firstConfig, ...second });
  input.grant.trustedHosts = new Map([[firstKey, {}]]);
  input.grant.trustedHost = { snapshot: () => ({ agentKind: first.kind }) };
  input.agent = second;
  input.accessMode = 'ordinary';
  const ordinary = evaluateHostWorkflowReadiness(input);
  assert.equal(ordinary.blockers.some((reason) => reason.includes('access mode')), false);

  input.accessMode = 'trusted-full-host';
  const ungranted = evaluateHostWorkflowReadiness(input);
  assert.equal(ungranted.level, READINESS_LEVELS.LOW);
  assert.ok(ungranted.blockers.some((reason) => reason.includes('access mode')));
});

test('a saved session ID alone does not verify resume readiness', async () => {
  const input = fullyVerifiedBase({ workflow: WORKFLOW_ACTIONS.RESUME });
  input.conversationId = 'readiness-parent';
  input.resumeChildId = 'readiness-child';
  const host = {
    read: async () => ({ child: {
      childId: input.resumeChildId,
      status: 'failed',
      binding: { sessionId: 'saved-provider-session' },
    } }),
  };
  const result = await inspectHostWorkflowReadiness(host, input);
  assert.ok(result.unknownEvidence.some((reason) => reason.includes('session home identity')));
  assert.equal(result.verifiedPrerequisites.some((reason) => reason.includes('session home verified')), false);
});

// An isolated-worktree writer resumes only from its own active worktree
// record. The inspection and the dispatch-side gate must agree.
test('inspectResumeReadiness: isolated-worktree resume needs an active worktree record', async () => {
  const resumeHost = (worktree) => ({
    read: async ({ childId }) => ({
      child: {
        childId,
        status: 'succeeded',
        targetMode: 'isolated-worktree',
        accessMode: 'ordinary',
        binding: { sessionId: 's1' },
        ...(worktree === undefined ? {} : { worktree }),
      },
    }),
  });
  const params = {
    resumeChildId: 'prior-child-1',
    conversationId: 't1',
    agentKind: 'test-agent',
    grant: { revoked: false },
    grantStatus: 'active',
    grantVerified: true,
    resumeVerified: true,
    sessionHomeIdentityValid: true,
    bindingMismatch: false,
    routePaused: false,
    retainedFailureObserved: true,
    evidence: { hostRunning: true, sandbox: true, adapter: true, cleanup: true, delivery: true },
  };
  for (const worktree of [{ path: '/w/child-1', lifecycleState: 'removed' },
    { path: '/w/child-1', lifecycleState: 'invalid' }, { path: '', lifecycleState: 'active' }, undefined]) {
    const res = await inspectResumeReadiness(resumeHost(worktree), params);
    assert.equal(res.level, READINESS_LEVELS.LOW);
    assert.ok(res.blockers.some((b) => b.includes('worktree-not-reconciled')), 'blocker names the worktree reason');
  }
  const active = await inspectResumeReadiness(resumeHost({ path: '/w/child-1', lifecycleState: 'active' }), params);
  assert.equal(active.level, READINESS_LEVELS.HIGH);
  assert.deepEqual(active.blockers, []);
});

test('inspectResumeAvailability: unreconciled isolated worktree is not resumable', async () => {
  const base = { status: 'succeeded', targetMode: 'isolated-worktree', accessMode: 'ordinary' };
  const args = { childId: 'child-1', parentTaskId: 'task-1', rootDir: os.tmpdir() };
  for (const worktree of [undefined, null, { path: '', lifecycleState: 'active' }, { path: '/w/child-1', lifecycleState: 'removed' }]) {
    const child = worktree === undefined ? base : { ...base, worktree };
    assert.equal(await inspectResumeAvailability({ ...args, child }), 'worktree-not-reconciled');
  }
  assert.equal(await inspectResumeAvailability({ ...args, child: { ...base, worktree: { path: '/w/child-1', lifecycleState: 'active' } } }), null);
});

// --- P4-03: grant states are judged by route, as dispatch judges them ---
// Dispatch sends an ordinary saved-session follow-up from its saved settings, so a
// revoked, superseded or missing grant only changes the receipt's grantState there.
// Trusted access, START and grant-derived routes still need the live grant.
const GRANT_ROUTE_SAVED_ORDINARY = { childId: 'child-saved', status: 'running', accessMode: 'ordinary',
  agentKind: 'test-agent', modelId: 'model-1', effortId: 'effort-1', targetMode: 'read-only',
  binding: { sessionId: 'saved-session' } };
const GRANT_ROUTE_SAVED_TRUSTED = { ...GRANT_ROUTE_SAVED_ORDINARY, accessMode: 'trusted-full-host' };
const GRANT_STATE_INPUTS = {
  active: (base) => base,
  partial: (base) => ({ ...base, grant: { revoked: false, agentKinds: new Set(['test-agent']),
    agentConfigs: new Map([['other', { kind: 'test-agent', modelId: 'model-2', effortId: 'effort-2',
      targetMode: 'read-only', accessMode: 'ordinary' }]]) } }),
  changed: (base) => ({ ...base, grantStatus: 'changed' }),
  revoked: (base) => ({ ...base, grant: { ...base.grant, revoked: true }, grantStatus: 'revoked' }),
  superseded: (base) => ({ ...base, grantStatus: 'superseded' }),
  missing: (base) => ({ ...base, grant: null, grantStatus: 'missing' }),
};
const GRANT_ROUTE_CASES = [
  { route: 'START', workflow: WORKFLOW_ACTIONS.START, saved: null, expect: {
    active: 'HIGH', partial: 'LOW', changed: 'MEDIUM', revoked: 'LOW', superseded: 'LOW', missing: 'LOW' } },
  { route: 'SEND with a saved ordinary session', workflow: WORKFLOW_ACTIONS.SEND, saved: GRANT_ROUTE_SAVED_ORDINARY, expect: {
    active: 'HIGH', partial: 'MEDIUM', changed: 'MEDIUM', revoked: 'not-low', superseded: 'not-low', missing: 'not-low' } },
  { route: 'SEND with a saved trusted session', workflow: WORKFLOW_ACTIONS.SEND, saved: GRANT_ROUTE_SAVED_TRUSTED, expect: {
    active: 'HIGH', partial: 'LOW', changed: 'MEDIUM', revoked: 'LOW', superseded: 'LOW', missing: 'LOW' } },
  // SEND needs an active child, so a grant state cannot rescue a send without one.
  { route: 'SEND without an active session', workflow: WORKFLOW_ACTIONS.SEND, saved: null, expect: {
    active: 'LOW', partial: 'LOW', changed: 'LOW', revoked: 'LOW', superseded: 'LOW', missing: 'LOW' } },
];
for (const routeCase of GRANT_ROUTE_CASES) {
  for (const [state, expected] of Object.entries(routeCase.expect)) {
    test(`grant ${state} on ${routeCase.route} is judged ${expected}`, () => {
      const base = fullyVerifiedBase({ workflow: routeCase.workflow,
        ...(routeCase.saved === null ? {} : { session: routeCase.saved, resumeVerified: true,
          sessionHomeIdentityValid: true, bindingMismatch: false, sessionVerified: true }) });
      const result = evaluateHostWorkflowReadiness(GRANT_STATE_INPUTS[state](base));
      if (expected === 'not-low') {
        assert.notEqual(result.level, READINESS_LEVELS.LOW, 'a saved ordinary follow-up does not depend on the live grant');
        assert.equal(result.blockers.some((b) => /grant/i.test(b)), false, 'no grant blocker is raised on this route');
      } else {
        assert.equal(result.level, READINESS_LEVELS[expected]);
      }
    });
  }
}

// --- P4-02: a current-branch START derives its checkout proof from the grant's project root ---
async function startCurrentBranchFixture(t, prover) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-start-proof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Readiness Test',
    '-c', 'user.email=readiness@test.invalid', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'README.md'), 'start proof fixture\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'start proof fixture');
  const rootDir = path.join(root, 'state');
  const store = createChildTaskStore({ rootDir });
  const service = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  t.after(() => service.shutdown());
  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'a'.repeat(64);
  const role = { admittedBy: 'test', roleId: 'current-branch' };
  service.registerAgentAdapter({ kind: 'test-agent', label: 'Test agent', readOnlyRole: role, worktreeRole: role,
    nativeCurrentBranchRole: role,
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: repo }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
      jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  if (prover) service.registerCheckoutWriterProver('test-agent', prover);
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision,
    targetMode: 'current-branch' };
  const selection = { conversationId: 'start-proof-task', projectRoot: repo, agentKinds: ['test-agent'], agentConfigs: [config] };
  const prep = await service.prepareGrant(selection);
  assert.equal(prep.ok, true, 'the current-branch grant is prepared');
  const commit = await service.grantCommit({ ...selection, threadId: 'start-proof-task', turnId: 'start-proof-turn',
    intentId: prep.json.intentId });
  assert.equal(commit.ok, true, 'the current-branch grant is committed');
  return { service, repo, selection };
}
const START_PROOF_PARAMS = { conversationId: 'start-proof-task', turnId: 'start-proof-turn', workflow: 'start',
  agentKind: 'test-agent', modelId: 'test-model', effortId: 'high', targetMode: 'current-branch', accessMode: 'ordinary' };
const hasProofBlocker = (res) => res.json.blockers.some((b) => b.includes('requires verified direct branch checkout proof'));

test('P4-02: a current-branch START with a registered prover gets its checkout proof from the grant project root', async (t) => {
  const { service } = await startCurrentBranchFixture(t, async ({ checkout }) => ({
    verified: true, writerId: 'start-writer', checkoutPath: checkout.checkoutRoot, headCommit: checkout.head }));
  // The active grant confirms this start (see P4-03), so the proof assertions below run on a confirmed start.
  const res = await service.inspectWorkflowReadiness(START_PROOF_PARAMS);
  assert.equal(hasProofBlocker(res), false, 'the derived checkout proof satisfies the START prerequisite');
  assert.ok(res.json.verifiedPrerequisites.includes('Direct branch checkout proof matches target checkout'),
    'the grant project root is verified as the proven checkout');
  assert.equal(res.json.level, READINESS_LEVELS.HIGH);
});

test('P4-02: an unverified START prover leaves the proof absent, and a caller-supplied proof is never read', async (t) => {
  const { service } = await startCurrentBranchFixture(t, async () => ({ verified: false, writerId: 'start-writer', checkoutPath: '/unverified', headCommit: 'c'.repeat(40) }));
  const res = await service.inspectWorkflowReadiness({ ...START_PROOF_PARAMS,
    directBranchProof: { writerId: 'forged', checkoutPath: '/forged', headCommit: 'f'.repeat(40) }, currentCheckoutValid: true });
  assert.equal(res.json.level, READINESS_LEVELS.LOW);
  assert.equal(hasProofBlocker(res), true, 'the caller-supplied proof is ignored');
  assert.equal(res.json.verifiedPrerequisites.includes('Direct branch checkout proof matches target checkout'), false);
});

test('P4-02: a prover that names another checkout leaves the START proof absent', async (t) => {
  const { service } = await startCurrentBranchFixture(t, async () => ({
    verified: true, writerId: 'start-writer', checkoutPath: '/elsewhere', headCommit: 'b'.repeat(40) }));
  const res = await service.inspectWorkflowReadiness(START_PROOF_PARAMS);
  assert.equal(hasProofBlocker(res), true, 'a proof for another checkout is refused');
  assert.equal(res.json.verifiedPrerequisites.includes('Direct branch checkout proof matches target checkout'), false);
});

// --- P4-03: a current-branch START is confirmed by the granted start or the explicit per-send acknowledgement ---

const verifyStartCheckout = async ({ checkout }) => ({
  verified: true, writerId: 'start-writer', checkoutPath: checkout.checkoutRoot, headCommit: checkout.head });
const START_GATE = 'requires a host-verified grant confirmation or the per-send direct-branch acknowledgement';
const gateHeld = (blockers) => blockers.some((b) => b.includes(START_GATE));
const GRANT_LINE = 'Host-verified turn grant confirms the current checkout for this start';
const EXPLICIT_LINE = 'Per-send direct-branch acknowledgement is present for this start';

test('P4-03 evaluator: a current-branch START is confirmed only by a grant or an explicit acknowledgement source', () => {
  const verifiedCurrentBranch = { targetMode: 'current-branch', directBranchProof: { checkoutPath: '/path/a' }, currentCheckoutValid: true };
  const granted = evaluateHostWorkflowReadiness(fullyVerifiedBase({ ...verifiedCurrentBranch, directBranchConfirmation: 'grant' }));
  assert.equal(gateHeld(granted.blockers), false, 'a host-derived grant confirmation clears the gate');
  assert.ok(granted.verifiedPrerequisites.includes(GRANT_LINE));
  assert.equal(granted.level, READINESS_LEVELS.HIGH);
  const explicit = evaluateHostWorkflowReadiness(fullyVerifiedBase({ ...verifiedCurrentBranch, directBranchConfirmation: 'explicit' }));
  assert.equal(gateHeld(explicit.blockers), false, 'a host-derived explicit acknowledgement clears the gate');
  assert.ok(explicit.verifiedPrerequisites.includes(EXPLICIT_LINE));
  assert.equal(explicit.level, READINESS_LEVELS.HIGH);
  for (const value of [undefined, null, false, true, 'true', 1]) {
    const res = evaluateHostWorkflowReadiness(fullyVerifiedBase({ ...verifiedCurrentBranch, directBranchConfirmation: value }));
    assert.equal(gateHeld(res.blockers), true, 'anything other than a host-derived confirmation is held');
    assert.equal(res.level, READINESS_LEVELS.LOW);
  }
});

test('P4-03 evaluator: the confirmation gate applies only to START, not SEND or RESUME', () => {
  for (const workflow of [WORKFLOW_ACTIONS.SEND, WORKFLOW_ACTIONS.RESUME]) {
    const res = evaluateHostWorkflowReadiness(fullyVerifiedBase({ workflow, targetMode: 'current-branch',
      directBranchProof: { checkoutPath: '/path/a' }, currentCheckoutValid: true }));
    assert.equal(gateHeld(res.blockers), false, workflow + ' keeps its own acknowledgement semantics');
  }
});

test('P4-03 service: the granted start confirms a current-branch START without a per-send acknowledgement', async (t) => {
  const { service } = await startCurrentBranchFixture(t, verifyStartCheckout);
  const res = await service.inspectWorkflowReadiness(START_PROOF_PARAMS);
  assert.equal(gateHeld(res.json.blockers), false, 'the granted start is confirmed by its grant');
  assert.ok(res.json.verifiedPrerequisites.includes(GRANT_LINE));
  assert.equal(res.json.level, READINESS_LEVELS.HIGH);
});

test('P4-03 service: the granted start ignores the per-send flag, so a revoked grant stays held', async (t) => {
  const { service } = await startCurrentBranchFixture(t, verifyStartCheckout);
  const revoked = await service.revokeGrant({ conversationId: 'start-proof-task', threadId: 'start-proof-task', turnId: 'start-proof-turn' });
  assert.equal(revoked.ok, true, 'the active grant is revoked');
  const acknowledged = await service.inspectWorkflowReadiness({ ...START_PROOF_PARAMS, acknowledgedDirectBranch: true });
  assert.equal(gateHeld(acknowledged.json.blockers), true, 'the per-send flag cannot confirm a granted start');
  assert.equal(acknowledged.json.level, READINESS_LEVELS.LOW);
  assert.ok(acknowledged.json.blockers.some((b) => b.includes('revoked')));
});

test('P4-03 service: the explicit route is confirmed only by a boolean true acknowledgement for a tuple the grant does not record', async (t) => {
  const { service } = await startCurrentBranchFixture(t, verifyStartCheckout);
  const ungranted = { ...START_PROOF_PARAMS, modelId: 'other-model' };
  const held = await service.inspectWorkflowReadiness(ungranted);
  assert.equal(gateHeld(held.json.blockers), true, 'without the acknowledgement the explicit route is held');
  for (const value of [false, 'true', 1, null]) {
    const res = await service.inspectWorkflowReadiness({ ...ungranted, acknowledgedDirectBranch: value });
    assert.equal(gateHeld(res.json.blockers), true, 'a non-boolean acknowledgement is held');
  }
  const acknowledged = await service.inspectWorkflowReadiness({ ...ungranted, acknowledgedDirectBranch: true });
  assert.equal(gateHeld(acknowledged.json.blockers), false, 'a boolean true acknowledgement confirms the explicit route');
  assert.ok(acknowledged.json.verifiedPrerequisites.includes(EXPLICIT_LINE));
  assert.equal(acknowledged.json.level, READINESS_LEVELS.LOW, 'an ungranted tuple still lacks grant authorization');
});

test('P4-03 service: caller-supplied confirmation fields are never read', async (t) => {
  const { service } = await startCurrentBranchFixture(t, verifyStartCheckout);
  const forged = { ...START_PROOF_PARAMS, conversationId: 'forged-task', threadId: 'forged-task', turnId: 'forged-turn',
    directBranchConfirmation: 'grant', grantConfirmed: true, directBranchGrantConfirmed: true,
    directBranchProof: { checkoutPath: '/forged' } };
  const res = await service.inspectWorkflowReadiness(forged);
  assert.equal(res.json.level, READINESS_LEVELS.LOW, 'a thread without a host grant stays held');
  assert.equal(gateHeld(res.json.blockers), true, 'forged confirmation fields do not clear the gate');
  assert.equal(res.json.verifiedPrerequisites.includes(GRANT_LINE), false);
});

test('P4-03 service: a superseded turn holds the START, and the newer active grant decides for its own turn', async (t) => {
  const { service, selection } = await startCurrentBranchFixture(t, verifyStartCheckout);
  const next = await service.prepareGrant(selection);
  assert.equal(next.ok, true, 'the replacement grant is prepared');
  const commit = await service.grantCommit({ ...selection, threadId: 'start-proof-task', turnId: 'start-proof-turn-2',
    intentId: next.json.intentId });
  assert.equal(commit.ok, true, 'the replacement grant is committed');
  const superseded = await service.inspectWorkflowReadiness(START_PROOF_PARAMS);
  assert.equal(superseded.json.level, READINESS_LEVELS.LOW, 'the superseded turn is not confirmed');
  assert.equal(gateHeld(superseded.json.blockers), true);
  const current = await service.inspectWorkflowReadiness({ ...START_PROOF_PARAMS, turnId: 'start-proof-turn-2' });
  assert.equal(gateHeld(current.json.blockers), false, 'the active grant confirms its own checkout');
  assert.equal(current.json.level, READINESS_LEVELS.HIGH);
});

test('host service: inspectWorkflowReadiness uses single metadata-only readSnapshot, coalesces send+resume, and reports STORE_BUSY', async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'acp-readiness-meta-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let readCalls = 0;
  let readSnapshotCalls = [];
  let forceBusy = false;
  const service = createAcpChildTaskHost({
    rootDir,
    storeFactory: (options) => {
      const store = createChildTaskStore(options);
      return {
        ...store,
        read: async (args) => {
          readCalls += 1;
          return store.read(args);
        },
        readSnapshot: async (args) => {
          readSnapshotCalls.push({ ...args });
          if (forceBusy) throw Object.assign(new Error('Journal writer busy'), { code: 'STORE_BUSY' });
          return store.readSnapshot(args);
        },
      };
    },
  });
  t.after(async () => { await service.shutdown(); });

  const modelOptions = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex');
  const runtimeRevision = 'b'.repeat(64);
  service.registerAgentAdapter({
    kind: 'test-agent', label: 'Test agent',
    readOnlyRole: { admittedBy: 'test', roleId: 'r1' },
    worktreeRole: { admittedBy: 'test', roleId: 'r2' },
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision, modelOptions,
      expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1', installedCliVersion: '1',
      runtimeIdentityVerified: true, confinementVerified: true,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: '/test' }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`, jobId: `job-${childId}`, provider: 'test-agent', model: 'test-model' }),
    sendMessage: async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'job-2', messages: [] }),
    cancel: async () => ({ cancelled: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision };
  const prep = await service.prepareGrant({ conversationId: 'c1', agentKinds: ['test-agent'], agentConfigs: [config] });
  assert.equal(prep.ok, true);
  const commit = await service.grantCommit({
    conversationId: 'c1', threadId: 'c1', turnId: 't1',
    intentId: prep.json.intentId, agentKinds: ['test-agent'], agentConfigs: [config],
  });
  assert.equal(commit.ok, true);
  const started = await service.startGrantedChild({
    conversationId: 'c1', turnId: 't1', agentKind: 'test-agent', message: 'Check readiness metadata',
  });
  assert.equal(started.ok, true);

  readCalls = 0;
  readSnapshotCalls = [];
  const single = await service.inspectWorkflowReadiness({
    conversationId: 'c1', turnId: 't1', childId: started.json.childId, workflow: 'send',
    agentKind: 'test-agent',
  });
  assert.equal(single.ok, true);
  assert.equal(readCalls, 0, 'readiness must not trigger full store.read hydration');
  assert.equal(readSnapshotCalls.length, 1, 'hostContext.read must reuse the initial readiness child read');
  assert.equal(readSnapshotCalls[0].metadataOnly, true, 'readiness inspection requests metadataOnly snapshot');

  readCalls = 0;
  readSnapshotCalls = [];
  const [sendRes, resumeRes] = await Promise.all([
    service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', childId: started.json.childId, workflow: 'send',
      agentKind: 'test-agent',
    }),
    service.inspectWorkflowReadiness({
      conversationId: 'c1', turnId: 't1', resumeChildId: started.json.childId, workflow: 'resume',
      agentKind: 'test-agent',
    }),
  ]);
  assert.equal(sendRes.ok, true);
  assert.equal(resumeRes.ok, true);
  assert.equal(readCalls, 0);
  assert.equal(readSnapshotCalls.length, 2, 'one metadata snapshot per inspect call, never doubled');

  forceBusy = true;
  const busyRes = await service.inspectWorkflowReadiness({
    conversationId: 'c1', turnId: 't1', childId: started.json.childId, workflow: 'send',
    agentKind: 'test-agent',
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.code, 'STORE_BUSY');
});

test('OpenCode registered adapter routes CLI freshness, readiness, and createSession per project while preserving revision and legacy resume contracts', async () => {
  const projectA = '/tmp/opencode-checkout-a';
  const projectB = '/tmp/opencode-checkout-b';
  const symlinkA = '/tmp/opencode-checkout-a-link';
  const runtimeRevision = 'a'.repeat(64);
  const catalogRevision = 'b'.repeat(64);
  const allOptions = [
    'shared-provider/shared-model',
    'shared-provider/only-a',
    'shared-provider/only-b',
    'shared-provider/only-link',
  ].map((id) => ({
    id,
    label: id,
    effortOptions: [{ id: 'default', label: 'Default' }],
  }));

  const runScenario = async (warmFirst, secondProject) => {
    const snapshots = new Map([
      [warmFirst, {
        models: [
          { id: 'shared-provider/shared-model', label: 'Shared' },
          { id: warmFirst === projectA ? 'shared-provider/only-a' : 'shared-provider/only-b', label: 'First' },
        ],
        observedAt: new Date().toISOString(),
      }],
    ]);
    const refreshCalls = [];
    const readinessCalls = [];
    const discoverCalls = [];
    const createCalls = [];
    const resumeCalls = [];
    const recordingAdapter = {
      readinessCheck: async (context) => {
        readinessCalls.push(context ?? null);
        return {
          eligible: true,
          runtimeRevision,
          catalogRevision,
          modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
          modelOptions: allOptions,
        };
      },
      discoverModelOptions: async (options) => {
        discoverCalls.push(options ?? null);
        return { refreshed: true };
      },
      createSession: async (request) => {
        createCalls.push(request);
        return { sessionId: 'created-' + request.childId };
      },
      resumeSession: async (request) => {
        resumeCalls.push(request);
        return { sessionId: request.sessionId };
      },
    };
    const adapter = createOpenCodeRegisteredAdapter(recordingAdapter, {
      getCliCatalog: (projectRoot) => snapshots.get(projectRoot) ?? null,
      refreshCliCatalog: async (projectRoot) => {
        refreshCalls.push(projectRoot);
        const exclusiveId = projectRoot === projectB ? 'shared-provider/only-b'
          : projectRoot === symlinkA ? 'shared-provider/only-link'
            : 'shared-provider/only-a';
        snapshots.set(projectRoot, {
          models: [
            { id: 'shared-provider/shared-model', label: 'Shared' },
            { id: exclusiveId, label: exclusiveId },
          ],
          observedAt: new Date().toISOString(),
        });
      },
    });

    await adapter.discoverModelOptions({ projectRoot: warmFirst });
    assert.deepEqual(refreshCalls, [], 'warm project must keep its fresh CLI snapshot');

    await adapter.discoverModelOptions({ projectRoot: secondProject });
    assert.deepEqual(refreshCalls, [secondProject], 'warm first project must not suppress second project refresh');

    const readySecond = await adapter.readinessCheck({ projectRoot: secondProject });
    const readyFirst = await adapter.readinessCheck({ projectRoot: warmFirst });
    assert.equal(readySecond.catalogRevision, catalogRevision, 'registered readiness must preserve existing catalogRevision contract');
    const secondExclusive = secondProject === projectB ? 'shared-provider/only-b' : 'shared-provider/only-a';
    const firstExclusive = warmFirst === projectA ? 'shared-provider/only-a' : 'shared-provider/only-b';
    assert.deepEqual(readySecond.modelOptions.map((model) => model.id), ['shared-provider/shared-model', secondExclusive]);
    assert.deepEqual(readyFirst.modelOptions.map((model) => model.id), ['shared-provider/shared-model', firstExclusive]);

    await adapter.discoverModelOptions({ projectRoot: secondProject, modelIds: [secondExclusive] });
    assert.deepEqual(discoverCalls.at(-1)?.modelIds, [secondExclusive], 'selected-only discovery preserves modelIds');

    await assert.rejects(adapter.createSession({
      childId: 'wrong-project-model',
      projectRoot: secondProject,
      selection: { modelId: firstExclusive, effortId: 'default' },
    }), (error) => isCatalogSelectionRefused(error) && /no longer lists/.test(error.message));
    assert.equal(createCalls.length, 0);

    await adapter.createSession({
      childId: 'right-project-model',
      projectRoot: secondProject,
      selection: { modelId: secondExclusive, effortId: 'default' },
    });
    assert.equal(readinessCalls.at(-1)?.projectRoot, secondProject);
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].selection.catalogRevision, catalogRevision);
    assert.deepEqual(refreshCalls, [secondProject], 'session creation must not invoke extra CLI listing subprocesses');

    // Accepted symlink context and valid legacy resume remain permitted.
    await adapter.discoverModelOptions({ projectRoot: symlinkA });
    const readySymlink = await adapter.readinessCheck({ projectRoot: symlinkA });
    assert.deepEqual(readySymlink.modelOptions.map((model) => model.id),
      ['shared-provider/shared-model', 'shared-provider/only-link']);
    const resumed = await adapter.resumeSession({
      childId: 'legacy-child',
      sessionId: 'legacy-sess-1',
      selection: {
        modelId: 'shared-provider/retired-saved-model',
        effortId: 'default',
        catalogRevision: 'c'.repeat(64),
        runtimeRevision: 'd'.repeat(64),
      },
    });
    assert.equal(resumed.sessionId, 'legacy-sess-1');
    assert.equal(resumeCalls.length, 1);
  };

  await runScenario(projectA, projectB);
  await runScenario(projectB, projectA);
});

test('OpenCode router isolates project catalogs, single-flight refreshes, grant readiness, and dispatch across distinct checkouts', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-opencode-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectA = path.join(dir, 'checkout-a');
  const projectB = path.join(dir, 'checkout-b');
  const symlinkB = path.join(dir, 'checkout-b-link');
  const projectDisabled = path.join(dir, 'checkout-disabled');
  mkdirSync(projectA);
  mkdirSync(projectB);
  symlinkSync(projectB, symlinkB);
  mkdirSync(path.join(projectDisabled, '.codex-council'), { recursive: true });
  writeFileSync(path.join(projectDisabled, '.codex-council', 'agents.json'), JSON.stringify({
    schemaVersion: 1,
    agents: { opencode: 'disabled' },
  }));

  const stateKey = 'acpOpenCodeWorkflowTest:' + dir;
  const fixtureState = {
    started: [],
    registrations: [],
    adapters: [],
    projectDiscoveries: [],
    created2012Runtimes: [],
    extendedReadinessCalls: [],
    extendedDiscoverCalls: [],
    dispatchedSessions: [],
    discoveryWaitForProject: null,
  };
  globalThis[stateKey] = fixtureState;
  t.after(() => { delete globalThis[stateKey]; });

  const access = `globalThis[${JSON.stringify(stateKey)}]`;
  const put = (name, content) => writeFileSync(path.join(dir, name), content);
  for (const name of ['host-pi-api-key-providers.mjs', 'host-vibe-catalog.mjs']) {
    put(name, readFileSync(new URL(name, import.meta.url), 'utf8'));
  }
  put('child-task-store-v2.mjs', 'export function createChildTaskStore() {}');
  put('host-credential-expiry.mjs', 'export async function readRouteCredentialExpiry() { return null; }');
  put('host-trusted-host-mcp.mjs', 'export async function attachTrustedHostMcp(transport) { return transport; }');
  put('host-claude-candidate.mjs', `export async function describeClaudeCandidate() {
    return { kind: 'claude-code', label: 'Claude', eligible: false }; }`);
  put('host-claude-runtime.mjs', `export function createClaudeRuntime() {
    return { verifyRuntime: async () => ({ eligible: false }), shutdown: async () => ({ confirmedEmpty: true }) }; }`);
  for (const [file, kind, label, name] of [
    ['codex', 'codex-acp', 'Codex CLI', 'Codex'],
    ['cursor', 'cursor', 'Cursor CLI', 'Cursor'],
    ['agy', 'agy', 'Antigravity CLI', 'Agy'],
    ['grok', 'grok-build', 'Grok Build', 'Grok'],
    ['opencode', 'opencode', 'OpenCode', 'OpenCode'],
    ['pi', 'pi', 'Pi', 'Pi'],
  ]) {
    put(`host-${file}-candidate.mjs`, `export async function describe${name}Candidate() {
      return ${JSON.stringify({
        kind, label, eligible: false, status: 'not-ready', reason: 'fixture',
        components: { adapter: {}, cli: {}, server: {} },
      })}; }`);
  }
  for (const [file, factory] of [
    ['codex', 'createCodexRuntime'],
    ['cursor', 'createCursorRuntime'],
    ['agy', 'createAgy111CandidateRuntime'],
    ['grok', 'createGrokRuntime'],
  ]) {
    put(`host-${file}-runtime.mjs`, `export function ${factory}() {
      return {
        verifyRuntime: async () => ({ eligible: false, prerequisitesVerified: false, confinementVerified: false }),
        trustedHostRuntimeDescriptor: async () => ({ ok: false, reason: 'fixture' }),
        shutdown: async () => ({ confirmedEmpty: true }),
        drainRetainedStarts: async () => ({ confirmedEmpty: true }),
      }; }
      export function cursorAdmissionPrerequisites() { return { ready: false, reason: 'fixture' }; }
      export function agyAdmissionPrerequisites() { return { ready: false, reason: 'fixture' }; }`);
  }
  put('host-opencode-runtime.mjs', `import { createHash } from 'node:crypto';
    export function createOpenCode2012RouteRuntime({ modelId, route, getListedModelIds }) {
      const runtime = {
        modelId,
        getListedSnapshot: () => getListedModelIds?.() ?? [],
        verifyRuntime: async () => ({
          eligible: true,
          runtimeRevision: createHash('sha256').update(modelId + ':' + (route?.baseURL ?? '')).digest('hex'),
        }),
        trustedHostRuntimeDescriptor: async () => ({ ok: false, reason: 'fixture' }),
        drainRetainedInstances: async () => ({ confirmedEmpty: true }),
      };
      ${access}.created2012Runtimes.push(runtime);
      return runtime;
    }
    export async function discoverOpenCodeProviderRoutes({ projectRoot, models }) {
      ${access}.projectDiscoveries.push({ projectRoot: projectRoot ?? null, models: models.map((m) => m.id) });
      const wait = ${access}.discoveryWaitForProject?.(projectRoot ?? null);
      if (wait) await wait;
      const status = models.length ? 'available' : 'empty';
      const providers = status === 'empty' ? [] : [...new Set(models.map((m) => m.id.split('/')[0]))]
        .map((id) => ({ id, label: id, reason: null }));
      const routes = status === 'empty' ? [] : models.map((model) => ({
        modelId: model.id,
        authority: 'api.shared.example.com:443',
        route: {
          provider: 'shared-provider', authority: 'api.shared.example.com:443',
          baseURL: 'https://shared.example.com/v1', credential: 'direct-key',
          credentialSource: 'stored', env: [], npm: null, dynamic: true,
        },
      }));
      return {
        status, providers, routes,
        providerOptions: providers.map((p) => ({ ...p, eligible: false, reason: 'Catalog only' })),
      };
    }`);
  put('host-opencode-extended-adapter.mjs', `import { createHash } from 'node:crypto';
    export async function createOpenCodeExtendedMultiReadOnlyAdapter({ existingRoutes, getConfiguredProviderIds }) {
      ${access}.extendedAdapterSeq = (${access}.extendedAdapterSeq || 0) + 1;
      const adapterId = ${access}.extendedAdapterSeq;
      let routes = [...existingRoutes];
      let providerOptions = getConfiguredProviderIds?.() ?? null;
      const modelOptionsFromRoutes = () => routes.map((route) => ({
        id: route.modelId, label: route.modelId,
        effortOptions: [{ id: 'default', label: 'Default' }, { id: 'high', label: 'High' }],
      }));
      const computeRuntimeRevision = () => createHash('sha256').update(
        JSON.stringify(routes.map((route) => route.modelId).sort())).digest('hex');
      return {
        kind: 'opencode',
        label: 'OpenCode',
        resumeNeedsSessionHome: true,
        trustedHost: routes.length > 0,
        trustedHostTargetModes: routes.length > 0 ? ['read-only', 'isolated-worktree', 'current-branch'] : [],
        get inventoryModelIds() { return routes.map((route) => route.modelId); },
        get inventoryRuntimeRevision() { return computeRuntimeRevision(); },
        readinessCheck: async (context) => {
          const modelOptions = modelOptionsFromRoutes();
          ${access}.extendedReadinessCalls.push({ adapterId, context: context ?? null, models: modelOptions.map((m) => m.id) });
          const eligible = modelOptions.length > 0;
          return {
            eligible,
            status: eligible ? 'ready' : 'not-ready',
            runtimeRevision: computeRuntimeRevision(),
            catalogRevision: eligible ? createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex') : null,
            installedCliVersion: '2.2.7',
            expectedCliVersion: '2.2.7',
            modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
            modelOptions,
          };
        },
        discoverModelOptions: async (options) => {
          ${access}.extendedDiscoverCalls.push({ adapterId, options: options ?? null, routeModels: routes.map((r) => r.modelId) });
          return { refreshed: true };
        },
        retireRoutes: (modelIds) => {
          routes = routes.filter((route) => !modelIds.includes(route.modelId));
          return { retired: modelIds };
        },
        replaceRoutes: async ({ existingRoutes: nextRoutes, configuredProviderIds }) => {
          routes = [...nextRoutes];
          providerOptions = configuredProviderIds ?? providerOptions;
          return { modelIds: routes.map((route) => route.modelId), runtimeRevision: computeRuntimeRevision() };
        },
        providerOptions: () => providerOptions ?? [],
        resolveTarget: () => ({ target: '/workspace' }),
        createSession: async (request) => {
          ${access}.dispatchedSessions.push({ adapterId, op: 'createSession', childId: request.childId,
            projectRoot: request.projectRoot ?? null, selection: request.selection });
          return { childId: request.childId, sessionId: 'sess-' + request.childId };
        },
        resumeSession: async (request) => {
          ${access}.dispatchedSessions.push({ adapterId, op: 'resumeSession', childId: request.childId,
            projectRoot: request.projectRoot ?? null, selection: request.selection });
          return { childId: request.childId, sessionId: request.sessionId };
        },
        sendMessage: async () => ({ sessionClosed: true }),
        sessionRuntime: async childId => ({ launched: adapterId, installed: childId }),
        cancel: async () => ({ cancelled: false, reconciled: true }),
        shutdown: async () => ({ confirmedEmpty: true, cleanedChildIds: [], unconfirmedChildIds: [] }),
      };
    }`);
  put('host-child-task-service.mjs', `export function createAcpChildTaskHost(options) {
    const candidates = new Map(options.agentCandidates.map((c) => [c.kind, c]));
    const adaptersByKind = new Map();
    const grants = new Map();
    let grantSeq = 0;
    return {
      async recoverUnboundTrustedHostCleanup() { return true; },
      registerCheckoutWriterProver() {},
      registerAgentAdapter(adapter) {
        adaptersByKind.set(adapter.kind, adapter);
        ${access}.registrations.push(adapter.kind);
        ${access}.adapters.push(adapter);
      },
      hasAgentAdapter(kind) { return adaptersByKind.has(kind); },
      agentRetryStatus() { return { state: 'unpaused' }; },
      updateAgentCandidate(candidate) { candidates.set(candidate.kind, candidate); },
      trustedHostRoutes() { return { ok: true, json: { routes: options.trustedHostRoutes.list() } }; },
      async refreshAgentModels(params = {}) {
        const adapter = adaptersByKind.get(params.kind);
        if (!adapter) return { ok: false, error: 'adapter is not registered' };
        const refreshed = await adapter.discoverModelOptions({
          ...(params.modelIds !== undefined ? { modelIds: params.modelIds } : {}),
          forceRefresh: params.kind === 'opencode' && (params.automatic !== true || params.modelIds !== undefined),
        });
        if (refreshed?.refreshed !== true) return { ok: false, error: refreshed?.reason ?? 'discovery failed' };
        const readiness = await adapter.readinessCheck();
        if (!readiness?.eligible) return { ok: false, error: readiness?.reason ?? 'OpenCode not ready' };
        return { ok: true, json: { agent: { kind: params.kind, eligible: true }, readiness } };
      },
      async prepareGrant(params = {}) {
        const kind = params.agentKinds?.[0] ?? 'opencode';
        const adapter = adaptersByKind.get(kind);
        if (!adapter) return { ok: false, error: 'adapter missing' };
        const modelId = params.modelId;
        const effortId = params.effortId ?? 'default';
        if (params.discoverFirst === true) {
          const discovered = await adapter.discoverModelOptions(modelId ? { modelIds: [modelId] } : {});
          if (discovered?.refreshed !== true) return { ok: false, error: discovered?.reason ?? 'discovery failed' };
        }
        const readiness = await adapter.readinessCheck(modelId ? { modelId } : undefined);
        const option = readiness?.modelOptions?.find((entry) => entry.id === modelId);
        const effort = option?.effortOptions?.find((entry) => entry.id === effortId);
        if (readiness?.eligible !== true || !option || !effort) {
          return { ok: false, error: readiness?.reason ?? 'selected OpenCode model is unavailable for this project' };
        }
        const grantId = 'grant-' + (++grantSeq);
        const selection = {
          modelId: option.id,
          effortId: effort.id,
          runtimeRevision: readiness.runtimeRevision,
          catalogRevision: readiness.catalogRevision,
        };
        grants.set(grantId, { kind, projectRoot: params.projectRoot ?? null, selection });
        return { ok: true, json: { grantId, readiness, selection } };
      },
      async startGrantedChild(params = {}) {
        const grant = grants.get(params.grantId);
        if (!grant) return { ok: false, error: 'grant not found' };
        const adapter = adaptersByKind.get(grant.kind);
        const request = {
          childId: params.childId,
          ...(params.resume === true ? { sessionId: params.sessionId } : {}),
          targetMode: 'read-only',
          accessMode: 'confined',
          selection: grant.selection,
          projectRoot: Object.hasOwn(params, 'projectRoot') ? params.projectRoot : grant.projectRoot,
        };
        const opened = params.resume === true
          ? await adapter.resumeSession(request)
          : await adapter.createSession(request);
        return { ok: true, json: opened };
      },
      async list() { return { ok: true, json: { children: [] } }; },
      async shutdown() {
        for (const adapter of adaptersByKind.values()) {
          if (typeof adapter.shutdown === 'function') await adapter.shutdown();
        }
        return { confirmedEmpty: true };
      },
      async eligibleAgents(params = {}) {
        const agents = [...candidates.values()].filter((c) => (!params.kind || c.kind === params.kind) &&
          (!params.agentStates || params.agentStates[c.kind] !== 'disabled')).map((c) => params.agentStates?.[c.kind] === 'paused'
          ? { ...c, eligible: false, status: 'paused', pausePolicy: { state: 'paused', scope: 'all' } }
          : adaptersByKind.has(c.kind) ? { ...c, eligible: true, status: 'ready' } : c);
        return { ok: true, json: { agents, eligibleAgents: agents.filter((a) => a.eligible) } };
      },
    };
  }`);

  const cliCalls = [];
  const catalogByProject = new Map([
    [projectA, [
      { id: 'shared-provider/shared-model', label: 'Shared' },
      { id: 'shared-provider/only-a', label: 'Only A' },
    ]],
    [projectB, [
      { id: 'shared-provider/shared-model', label: 'Shared' },
      { id: 'shared-provider/only-b', label: 'Only B' },
    ]],
    [symlinkB, [
      { id: 'shared-provider/shared-model', label: 'Shared' },
      { id: 'shared-provider/only-symlink', label: 'Only Symlink' },
    ]],
  ]);
  const router = await createAcpChildTaskRouter({
    featureDir: dir,
    rootDir: dir,
    env: {},
    projectRoot: projectA,
    startupPriorityKinds: ['opencode'],
    loadOpenCodeModels: async ({ projectRoot }) => {
      cliCalls.push(projectRoot ?? null);
      return catalogByProject.get(projectRoot) ?? [];
    },
  });
  t.after(async () => { await router.shutdown(); });

  const deadline = Date.now() + 5_000;
  while ((await router.route('eligibleAgents', {})).json?.startupPending) {
    if (Date.now() >= deadline) throw Error('OpenCode workflow fixture did not settle startup');
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(cliCalls, [projectA]);

  let releaseA, releaseB;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  let enteredA = 0, enteredB = 0;
  fixtureState.discoveryWaitForProject = (projectRoot) => {
    if (projectRoot === projectA) { enteredA++; return gateA; }
    if (projectRoot === projectB) { enteredB++; return gateB; }
    return null;
  };

  const refreshA1 = router.route('refreshAgentModels', { kind: 'opencode', projectRoot: projectA });
  const refreshA2 = router.route('refreshAgentModels', { kind: 'opencode', projectRoot: projectA });
  const refreshB = router.route('refreshAgentModels', { kind: 'opencode', projectRoot: projectB, automatic: true });
  while (enteredA < 1 || enteredB < 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  releaseB();
  const resB = await refreshB;
  assert.equal(resB.ok, true, 'checkout B automatic refresh completes without coalescing with checkout A');
  assert.equal(enteredA, 1, 'overlapping refreshes within checkout A coalesce');

  releaseA();
  const [resA1, resA2] = await Promise.all([refreshA1, refreshA2]);
  assert.equal(resA1.ok, true);
  assert.equal(resA2.ok, true);
  fixtureState.discoveryWaitForProject = null;

  assert.deepEqual(
    fixtureState.created2012Runtimes[0].getListedSnapshot(),
    ['shared-provider/shared-model', 'shared-provider/only-a'],
    'reused provider routes on checkout A must not capture checkout B models',
  );

  const grantB = await router.route('prepareGrant', {
    projectRoot: projectB,
    agentKinds: ['opencode'],
    modelId: 'shared-provider/only-b',
    effortId: 'high',
    discoverFirst: true,
  });
  assert.equal(grantB.ok, true, grantB.error);
  assert.deepEqual(fixtureState.extendedDiscoverCalls.at(-1)?.options?.modelIds, ['shared-provider/only-b'],
    'selected-only Send preparation preserves requested modelIds');

  const crossModelB = await router.route('prepareGrant', {
    projectRoot: projectB,
    agentKinds: ['opencode'],
    modelId: 'shared-provider/only-a',
    effortId: 'high',
  });
  assert.equal(crossModelB.ok, false, 'checkout A model is refused in checkout B grant preparation');

  const grantA = await router.route('prepareGrant', {
    projectRoot: projectA,
    agentKinds: ['opencode'],
    modelId: 'shared-provider/only-a',
    effortId: 'high',
  });
  assert.equal(grantA.ok, true, grantA.error);
  assert.notEqual(grantA.json.selection.catalogRevision, grantB.json.selection.catalogRevision);

  const cliBeforeDispatch = cliCalls.length;
  const discoveriesBeforeDispatch = fixtureState.projectDiscoveries.length;
  const startA = await router.route('startGrantedChild', { grantId: grantA.json.grantId, childId: 'child-a' });
  const startB = await router.route('startGrantedChild', { grantId: grantB.json.grantId, childId: 'child-b' });
  const legacyResume = await router.route('startGrantedChild', {
    grantId: grantA.json.grantId,
    childId: 'child-legacy-resume',
    resume: true,
    sessionId: 'prior-legacy-a',
    projectRoot: null,
  });
  assert.equal(startA.ok, true, startA.error);
  assert.equal(startB.ok, true, startB.error);
  // The project adapter that opened a session answers for its runtime.
  const facade = fixtureState.adapters.find((entry) => entry.kind === 'opencode');
  for (const childId of ['child-a', 'child-b']) assert.deepEqual({ ...await facade.sessionRuntime(childId) }, { installed: childId,
    launched: fixtureState.dispatchedSessions.find((entry) => entry.childId === childId).adapterId });
  assert.equal(await facade.sessionRuntime('child-unknown'), null);
  assert.equal(legacyResume.ok, true, legacyResume.error);
  assert.equal(cliCalls.length, cliBeforeDispatch, 'session start/resume must not spawn extra CLI subprocesses');
  assert.equal(fixtureState.projectDiscoveries.length, discoveriesBeforeDispatch);

  const dispA = fixtureState.dispatchedSessions.find((entry) => entry.childId === 'child-a');
  const dispB = fixtureState.dispatchedSessions.find((entry) => entry.childId === 'child-b');
  assert.notEqual(dispA.adapterId, dispB.adapterId, 'distinct projects dispatch to independent adapter instances');

  const openCodeAdapter = fixtureState.adapters.find((entry) => entry.kind === 'opencode');
  const symlinkReadiness = await openCodeAdapter.readinessCheck({ projectRoot: symlinkB });
  assert.deepEqual(symlinkReadiness.modelOptions.map((model) => model.id),
    ['shared-provider/shared-model', 'shared-provider/only-symlink'],
    'an uninitialized root materializes its own catalog without leaking checkout A');
  const symlinkDiscover = await openCodeAdapter.discoverModelOptions({ projectRoot: symlinkB });
  assert.equal(symlinkDiscover.refreshed, true);
  const symlinkReady = await openCodeAdapter.readinessCheck({ projectRoot: symlinkB });
  assert.deepEqual(symlinkReady.modelOptions.map((model) => model.id),
    ['shared-provider/shared-model', 'shared-provider/only-symlink']);
  await openCodeAdapter.createSession({
    childId: 'child-symlink',
    projectRoot: symlinkB,
    selection: { modelId: 'shared-provider/only-symlink', effortId: 'default' },
  });
  const dispSymlink = fixtureState.dispatchedSessions.find((entry) => entry.childId === 'child-symlink');
  assert.notEqual(dispSymlink.adapterId, dispA.adapterId);
  assert.notEqual(dispSymlink.adapterId, dispB.adapterId);

  const disabledRes = await router.route('refreshAgentModels', {
    kind: 'opencode',
    projectRoot: projectDisabled,
  });
  assert.equal(disabledRes.ok, false);
  assert.match(disabledRes.error, /disabled or paused/);
});
