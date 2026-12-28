import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { transferLaneKey } from './host-child-transfer-ledger.mjs';
import { councilPreferencesPolicy, loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
const execFile = promisify(execFileCallback);

test('one terminal council assignment transfers to a ranked different agent without prompt replay', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-service-'));
  const projectRoot = path.join(rootDir, 'project');
  const stateRoot = path.join(rootDir, 'state');
  const kinds = ['agy', 'claude-code'];
  const option = { id: 'model', label: 'Model', effortOptions: [{ id: 'high', label: 'High' }] };
  const options = [option];
  let destinationOptions = options;
  const catalogRevision = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  const configs = kinds.map((kind) => ({ kind, modelId: 'model', effortId: 'high',
    catalogRevision, runtimeRevision: 'a'.repeat(64) }));
  const calls = [];
  let mutateLaneOnNextSend = false;
  let agyEligible = true;
  let rejectClaudeTarget = false;
  let agyFailure = null;
  try {
    await mkdir(path.join(projectRoot, '.codex-council'), { recursive: true });
    const roles = Object.fromEntries(['investigator','planner','critic','architect','workhorse','code-reviewer']
      .map((role) => [role, { quorum: 1, width: 2, 'parallel-agents': 1,
        seats: role === 'investigator' ? kinds.map((agent, index) => ({ agent, model: 'model',
          'reasoning-effort': 'high', rank: (index + 1) * 10 })) : [] }]));
    await writeFile(path.join(projectRoot, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
    await writeFile(path.join(projectRoot, '.codex-council/investigator.md'),
      '# Investigator\nInvestigate the assigned evidence and report independently.\n');
    await execFile('git', ['init', '-q', projectRoot]);
    await execFile('git', ['-C', projectRoot, 'add', '.codex-council']);
    await execFile('git', ['-C', projectRoot, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-qm', 'fixture']);
    const trustedHostRoutes = createTrustedHostRoutes();
    trustedHostRoutes.register('agy', { routeId: 'agy-host', accessModes: ['trusted-full-host'],
      runtimeDigest: 'a'.repeat(64), launchReady: true, runtimeDescriptor: { runtimeDigest: 'a'.repeat(64) } });
    const host = createAcpChildTaskHost({ rootDir: stateRoot, storeFactory: createChildTaskStore, trustedHostRoutes });
    for (const kind of kinds) host.registerAgentAdapter({ kind, label: kind,
      trustedHost: kind === 'agy',
      readOnlyRole: { roleId: 'read' },
      readinessCheck: async () => ({ eligible: kind !== 'agy' || agyEligible,
        status: kind !== 'agy' || agyEligible ? 'ready' : 'unavailable',
        expectedVersion: '1', installedVersion: '1',
        expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true,
        confinementVerified: true, runtimeRevision: 'a'.repeat(64),
        modelOptions: kind === 'claude-code' ? destinationOptions : options,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => {
        if (kind === 'claude-code' && rejectClaudeTarget) throw new Error('target unavailable');
        return { target: '/workspace' };
      },
      createSession: async () => ({ sessionId: `${kind}-session`, connectionId: `${kind}-connection`,
        jobId: `${kind}-job`, provider: kind, model: 'model' }),
      sendMessage: async (request) => {
        calls.push({ kind, childId: request.childId, text: request.text });
        if (kind === 'agy' && agyFailure) return { messages: [], turnComplete: false,
          sessionClosed: agyFailure === 'closed', cleanupComplete: agyFailure === 'closed',
          sessionRetained: agyFailure === 'retained', nextJobId: 'agy-next-job',
          terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } };
        if (mutateLaneOnNextSend) {
          mutateLaneOnNextSend = false;
          const key = transferLaneKey({ parentTaskId: 'parent-1', role: 'investigator',
            phaseId: 'race-phase', logicalSeatId: request.childId });
          const laneFile = path.join(stateRoot, 'transfer-lanes', `${key}.json`);
          const { integrity, ...lane } = JSON.parse(await readFile(laneFile, 'utf8'));
          lane.epoch += 1;
          await writeFile(laneFile, JSON.stringify({ ...lane,
            integrity: createHash('sha256').update(JSON.stringify(lane)).digest('hex') }));
        }
        return { messages: [{ messageId: `${kind}-reply`, actor: 'agent', text: `${kind} replied` }],
          turnComplete: true, sessionClosed: true, cleanupComplete: true };
      },
      cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }),
    });
    const turnPolicy = councilPreferencesPolicy((await loadProjectCouncilDefaults({ projectRoot })).roles);
    const councilPreferences = { version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(Object.keys(roles).map(role => [role, role === 'investigator' ? 1 : 0])) };
    const selection = { conversationId: 'parent-1', projectRoot, agentKinds: kinds, agentConfigs: configs,
      councilPreferences };
    const preparedGrant = await host.prepareGrant(selection);
    assert.equal(preparedGrant.ok, true, preparedGrant.error);
    const committed = await host.grantCommit({ ...selection, threadId: 'parent-1', turnId: 'turn-1',
      intentId: preparedGrant.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    const origin = (call) => ({ conversationId: 'parent-1', sourceThreadId: 'parent-1',
      sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: call });
    const first = await host.codexSend({ ...origin('source'), agentKind: 'agy',
      modelId: 'model', effortId: 'high', message: 'Inspect the original issue',
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1' });
    assert.equal(first.ok, true, first.error);
    const sourceRead = await host.codexRead({ ...origin('read'), childId: first.json.childId });
    assert.equal(sourceRead.ok, true, sourceRead.error);
    const healthyRefusal = await host.codexPrepareTransfer({ ...origin('healthy-source'),
      sourceChildId: first.json.childId, expectedHistoryHead: sourceRead.json.child.historyHead,
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'healthy-source', objective: 'New task', acceptance: 'Evidence' });
    assert.equal(healthyRefusal.ok, false);
    assert.match(healthyRefusal.error, /source route remains granted and ready/);
    // AGY remains in the owner grant, but its runtime is no longer ready.
    // The prepared transfer must use the next ready seat.
    const sourceOnlyPreferences = { ...councilPreferences,
      parallelAgents: { ...councilPreferences.parallelAgents, investigator: 0 },
      selectedMembers: Object.fromEntries(Object.keys(roles).map(role =>
      [role, []])) };
    const regrant = async (preferences, withUnrelatedHost = false) => {
      preferences = { ...preferences, revision: councilPreferencesPolicy(
        (await loadProjectCouncilDefaults({ projectRoot })).roles).revision };
      const hostChoices = withUnrelatedHost ? [{ agentKind: 'agy', modelId: 'model', effortId: 'high',
        accessMode: 'trusted-full-host', routeId: 'agy-host' }] : [];
      // A fresh policy needs a fresh eligible grant. Restore the simulated
      // readiness loss afterwards so transfer selection still tests that loss.
      const priorEligibility = agyEligible;
      agyEligible = true;
      try {
        const prepared = await host.prepareGrant({ ...selection, councilPreferences: preferences, trustedHosts: hostChoices });
        assert.equal(prepared.ok, true, prepared.error);
        const committed = await host.grantCommit({ ...selection, councilPreferences: preferences, trustedHosts: hostChoices,
          threadId: 'parent-1', turnId: 'turn-1', intentId: prepared.json.intentId });
        assert.equal(committed.ok, true, committed.error);
      } finally { agyEligible = priorEligibility; }
    };
    await regrant(sourceOnlyPreferences);
    const callsBeforeNarrow = calls.length;
    const uncheckedTransfer = await host.codexPrepareTransfer({ ...origin('unchecked-transfer'),
      sourceChildId: first.json.childId, expectedHistoryHead: sourceRead.json.child.historyHead,
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'unchecked-destination', objective: 'Next evidence', acceptance: 'Return evidence' });
    assert.equal(uncheckedTransfer.ok, false); assert.match(uncheckedTransfer.error, /without enabling the investigator role/);
    assert.equal(calls.length, callsBeforeNarrow);
    const destinationOnly = { ...sourceOnlyPreferences,
      parallelAgents: { ...sourceOnlyPreferences.parallelAgents, investigator: 1 },
      selectedMembers: { ...sourceOnlyPreferences.selectedMembers,
      investigator: [{ kind: 'claude-code', modelId: 'model', effortId: 'high' }] } };
    await regrant(destinationOnly);
    const selectedTransfer = await host.codexPrepareTransfer({ ...origin('selected-transfer'),
      sourceChildId: first.json.childId, expectedHistoryHead: sourceRead.json.child.historyHead,
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'selected-destination', objective: 'Next evidence', acceptance: 'Return evidence' });
    assert.equal(selectedTransfer.ok, true, selectedTransfer.error);
    assert.equal(selectedTransfer.json.destination.agentKind, 'claude-code');
    await regrant(sourceOnlyPreferences, true);
    const uncheckedDispatch = await host.codexDispatchTransfer({ ...origin('unchecked-destination-dispatch'), transferId: selectedTransfer.json.transferId });
    assert.equal(uncheckedDispatch.ok, false); assert.equal(uncheckedDispatch.code, 'council_role_intent_required');
    assert.equal(calls.length, callsBeforeNarrow, 'changed role selection stops transfer before provider contact');
    assert.equal((await host.codexSettleTransfer({ ...origin('abandon-uncontacted-selection'),
      transferId: selectedTransfer.json.transferId, disposition: 'abandoned' })).ok, true);
    await regrant(councilPreferences);
    agyEligible = false;
    const originalSeats = roles.investigator.seats;
    roles.investigator.seats = [originalSeats[0]];
    await writeFile(path.join(projectRoot, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
    await regrant(councilPreferences);
    const smallRefusal = await host.codexPrepareTransfer({ ...origin('small-no-replacement'),
      sourceChildId: first.json.childId, expectedHistoryHead: sourceRead.json.child.historyHead,
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'small-unavailable-replacement', objective: 'Inspect a fresh failure', acceptance: 'Evidence' });
    const sourceReasons = [{ agent: 'agy', reason: 'source exact route is no longer ready' },
      { agent: 'agy', reason: 'source exact route needs replacement' }];
    assert.equal(smallRefusal.ok, false);
    assert.deepEqual(smallRefusal.skipped, sourceReasons, 'small refusal keeps actionable reasons without an artifact');
    assert.equal(smallRefusal.skippedComplete, true);
    assert.equal(smallRefusal.details, undefined);
    const unavailableSeats = Array.from({ length: 150 }, (_, index) => ({ agent: 'pi',
      model: `ungranted-${index}`, 'reasoning-effort': 'high', rank: index + 20 }));
    roles.investigator.seats = [originalSeats[0], ...unavailableSeats];
    await writeFile(path.join(projectRoot, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
    await regrant(councilPreferences);
    const noReplacement = await host.codexPrepareTransfer({ ...origin('no-replacement'),
      sourceChildId: first.json.childId, expectedHistoryHead: sourceRead.json.child.historyHead,
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'unavailable-replacement', objective: 'Inspect a fresh failure',
      acceptance: 'Return independent evidence' });
    assert.equal(noReplacement.ok, false);
    assert.equal(noReplacement.skippedCount, unavailableSeats.length + 2);
    assert.deepEqual(noReplacement.skipped, sourceReasons, 'large refusal retains useful first reasons');
    assert.equal(noReplacement.skippedComplete, false);
    assert.equal(noReplacement.budgetFloorExceeded, undefined, 'bulk diagnostics are not a safety floor');
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(noReplacement) }] }));
    assert.ok(envelopeBytes <= 2048, envelopeBytes);
    assert.equal(noReplacement.details.childId, first.json.childId, 'explicit source owns full diagnostics');
    let offset = 0, text = '';
    do {
      const page = await host.codexRead({ ...origin(`no-replacement-page-${offset}`), childId: first.json.childId,
        artifactSha256: noReplacement.details.sha256, artifactBytes: noReplacement.details.bytes, artifactOffset: offset });
      assert.equal(page.ok, true, page.error);
      text += page.json.artifact.text; offset = page.json.artifact.nextOffset;
    } while (offset !== null);
    assert.equal(Buffer.byteLength(text), noReplacement.details.bytes);
    assert.equal(createHash('sha256').update(text).digest('hex'), noReplacement.details.sha256);
    assert.equal(JSON.parse(text).skipped.length, unavailableSeats.length + 2);
    const artifactsBeforeDenial = await readdir(path.join(stateRoot, 'artifacts', first.json.childId));
    const denied = await host.codexRead({ ...origin('denied-source-detail'), sourceTurnId: 'foreign-turn',
      childId: first.json.childId, artifactSha256: noReplacement.details.sha256, artifactBytes: noReplacement.details.bytes });
    assert.equal(denied.ok, false); assert.equal(denied.details, undefined);
    const foreignSource = await host.codexPrepareTransfer({ ...origin('foreign-source'),
      sourceChildId: 'foreign-child', expectedHistoryHead: sourceRead.json.child.historyHead,
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'foreign-replacement', objective: 'Inspect a fresh failure', acceptance: 'Evidence' });
    assert.equal(foreignSource.ok, false); assert.equal(foreignSource.details, undefined);
    assert.deepEqual(await readdir(path.join(stateRoot, 'artifacts', first.json.childId)), artifactsBeforeDenial,
      'denied or unknown sources cannot mint diagnostics for another child');
    roles.investigator.seats = originalSeats;
    await writeFile(path.join(projectRoot, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
    await regrant(councilPreferences);
    let prepare = await host.codexPrepareTransfer({ ...origin('prepare'),
      sourceChildId: first.json.childId, expectedHistoryHead: {
        hash: sourceRead.json.child.historyHead.hash, seq: sourceRead.json.child.historyHead.seq },
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'replacement-1', objective: 'Investigate the next failing case',
      acceptance: 'Return evidence and a clear finding' });
    assert.equal(prepare.ok, true, prepare.error);

    assert.equal(prepare.json.destination.agentKind, 'claude-code');
    const byKey = await host.codexReadTransfer({ ...origin('read-key'), idempotencyKey: 'replacement-1' });
    assert.equal(byKey.ok, true, byKey.error);
    assert.equal(byKey.json.transferId, prepare.json.transferId);
    const fenced = await host.codexSend({ ...origin('old-reopen'), reopenChildId: first.json.childId,
      message: 'Do not send this', label: 'old route' });
    assert.equal(fenced.ok, false);
    assert.equal(calls.length, 1);
    const driftPath = path.join(projectRoot, 'changed-after-prepare.txt');
    await writeFile(driftPath, 'new content');
    const stale = await host.codexDispatchTransfer({ ...origin('stale'), transferId: prepare.json.transferId });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /source checkout content changed/);
    assert.equal(calls.length, 1);
    await rm(driftPath);
    rejectClaudeTarget = true;
    const refused = await host.codexDispatchTransfer({ ...origin('target-refusal'),
      transferId: prepare.json.transferId });
    assert.equal(refused.ok, false);
    assert.equal(refused.state, 'blocked');
    assert.equal(refused.delivery, 'not-attempted');
    assert.equal(calls.length, 1);
    const abandoned = await host.codexSettleTransfer({ ...origin('abandon'),
      transferId: prepare.json.transferId, disposition: 'abandoned' });
    assert.equal(abandoned.ok, true, abandoned.error);
    rejectClaudeTarget = false;
    prepare = await host.codexPrepareTransfer({ ...origin('prepare-next'),
      sourceChildId: first.json.childId, expectedHistoryHead: {
        hash: sourceRead.json.child.historyHead.hash, seq: sourceRead.json.child.historyHead.seq },
      councilRole: 'investigator', phaseId: 'phase-1', sourceRevision: 'revision-1',
      idempotencyKey: 'replacement-2', objective: 'Investigate the next failing case',
      acceptance: 'Return evidence and a clear finding' });
    assert.equal(prepare.ok, true, prepare.error);
    // The destination's own model changing after the transfer was prepared stops
    // it before contact; a change to its other models does not.
    destinationOptions = [{ ...option, contextLimit: 1000 }];
    const drifted = await host.codexDispatchTransfer({ ...origin('drifted'), transferId: prepare.json.transferId });
    assert.equal(drifted.ok, false);
    assert.match(drifted.error, /destination runtime readiness changed before dispatch/);
    assert.equal(calls.length, 1);
    destinationOptions = [{ ...option, id: 'added-later' }, option];
    const dispatches = await Promise.all([
      host.codexDispatchTransfer({ ...origin('dispatch'), transferId: prepare.json.transferId }),
      host.codexDispatchTransfer({ ...origin('competing-dispatch'), transferId: prepare.json.transferId }),
    ]);
    const dispatch = dispatches.find((item) => item.json?.childId);
    const competingDispatch = dispatches.find((item) => item !== dispatch);
    assert.ok(dispatch);
    assert.equal(dispatch.ok, true, dispatch.error);
    assert.equal(competingDispatch.ok, true, competingDispatch.error);
    assert.equal(competingDispatch.json.destinationChildId, dispatch.json.childId);
    assert.equal(calls.length, 2);
    assert.match(calls[1].text, /Current task: Investigate the next failing case/);
    assert.match(calls[1].text, /Read and follow \`\.codex-council\/investigator\.md\`/);
    assert.equal(calls[1].text.split(".codex-council/investigator.md").length, 2);
    assert.ok(!calls[1].text.includes('Investigate the assigned evidence and report independently.'));
    assert.ok(calls[1].text.includes('[Retained in source session history.]'));
    const earlyFollowup = await host.codexSend({ ...origin('early-followup'),
      childId: dispatch.json.childId, message: 'Send before settlement' });
    assert.equal(earlyFollowup.ok, false);
    assert.equal(calls.length, 2);
    const retry = await host.codexDispatchTransfer({ ...origin('retry'), transferId: prepare.json.transferId });
    assert.equal(retry.ok, true, retry.error);
    assert.equal(calls.length, 2);
    const next = await host.codexRead({ ...origin('read-next'), childId: dispatch.json.childId });
    assert.equal(next.ok, true, next.error);
    assert.equal(next.json.sessionContinuation.underTwoDays, true);
    const preflight = await host.codexRead({ ...origin('read-preflight'),
      childId: dispatch.json.childId, sessionPreflight: true });
    assert.equal(preflight.ok, true, preflight.error);
    assert.equal(preflight.json.sessionContinuation.underTwoDays, true);
    assert.equal(preflight.json.child.childId, dispatch.json.childId);
    assert.equal(preflight.json.child.messages?.length ?? 0, 0);
    assert.equal(calls.length, 2, 'checking whether the exact child can continue sends no prompt');
    assert.equal(next.json.child.continuity.lineageId, first.json.childId);
    assert.equal(next.json.child.reopenedFromChildId, first.json.childId);
    const settle = await host.codexSettleTransfer({ ...origin('settle'), transferId: prepare.json.transferId,
      disposition: 'accepted' });
    assert.equal(settle.ok, true, settle.error);
    mutateLaneOnNextSend = true;
    const receipt = await host.codexSend({ ...origin('release-race'), agentKind: 'claude-code',
      modelId: 'model', effortId: 'high', message: 'Report the independent result',
      councilRole: 'investigator', phaseId: 'race-phase', sourceRevision: 'revision-1' });
    assert.equal(receipt.ok, true, receipt.error);
    assert.match(receipt.json.childId, /^ct_/);
    assert.equal(receipt.laneReleaseUncertain, true);
    assert.match(receipt.json.report, /lane release is uncertain/);
    agyEligible = true;
    for (const mode of ['closed', 'retained']) {
      agyFailure = mode;
      const failed = await host.codexSend({ ...origin('failed-' + mode), agentKind: 'agy',
        modelId: 'model', effortId: 'high', message: 'Fresh bounded request',
        councilRole: 'investigator', phaseId: 'failure-' + mode, sourceRevision: 'revision-1' });
      assert.equal(failed.ok, false);
      const childId = failed.childId;
      let read = await host.codexRead({ ...origin('failed-read-' + mode), childId });
      assert.equal(read.ok, true, read.error);
      if (mode === 'retained') {
        const liveRefusal = await host.codexPrepareTransfer({ ...origin('live-failure'), sourceChildId: childId,
          expectedHistoryHead: read.json.child.historyHead, councilRole: 'investigator', phaseId: 'failure-' + mode,
          sourceRevision: 'revision-1', idempotencyKey: 'live-failure', objective: 'Recover', acceptance: 'Evidence' });
        assert.equal(liveRefusal.ok, false);
        assert.match(liveRefusal.error, /source session is live or its cleanup is unresolved/);
        const cancelled = await host.codexCancel({ ...origin('cancel-failure'), childId });
        assert.equal(cancelled.ok, true, cancelled.error);
        read = await host.codexRead({ ...origin('cancelled-read'), childId });
      }
      const before = calls.length;
      const transfer = await host.codexPrepareTransfer({ ...origin('recover-' + mode), sourceChildId: childId,
        expectedHistoryHead: read.json.child.historyHead, councilRole: 'investigator', phaseId: 'failure-' + mode,
        sourceRevision: 'revision-1', idempotencyKey: 'recover-' + mode,
        objective: 'Recover the failed responsibility', acceptance: 'Return a complete fresh result' });
      assert.equal(transfer.ok, true, transfer.error);
      assert.equal(transfer.json.destination.agentKind, 'claude-code');
      assert.match(transfer.json.skipped[0].reason, /failed turn; exact route remains ready/);
      assert.equal(calls.length, before, 'prepare never contacts a provider or replays the failed prompt');
      const dispatched = await host.codexDispatchTransfer({ ...origin('recover-dispatch-' + mode), transferId: transfer.json.transferId });
      assert.equal(dispatched.ok, true, dispatched.error);
      assert.equal(calls.length, before + 1);
      assert.match(calls.at(-1).text, /Recover the failed responsibility/);
      assert.equal((await host.codexSettleTransfer({ ...origin('recover-settle-' + mode),
        transferId: transfer.json.transferId, disposition: 'accepted' })).ok, true);
    }
    await host.shutdown();
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});
