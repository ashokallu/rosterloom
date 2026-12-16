import test from 'node:test';
import assert from 'node:assert/strict';
import { isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createMuseReadOnlyAdapter } from './host-muse-adapter.mjs';
import { MUSE_ROLE_ID, resolveSystemMuseNode, resolveSystemMuseSdk } from './host-muse-runtime.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { attachTrustedHostMcp } from './host-trusted-host-mcp.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const featureDir = path.join(repo, 'scripts');
const modelId = 'muse-wonder-full-1.0', effortId = 'max', revision = 'a'.repeat(64);

test('Muse trusted-host session launches the real bridge and can work outside its project', async t => {
  let sdk;
  try {
    sdk = await resolveSystemMuseSdk(os.homedir(), await resolveSystemMuseNode());
  } catch (error) {
    if (/^System Muse SDK was not found/u.test(error?.message ?? '')) {
      t.skip('Muse SDK not installed; trusted-host bridge not exercised');
      return;
    }
    throw error;
  }
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'muse-host-')));
  const project = path.join(root, 'project');
  await mkdir(project);
  await writeFile(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: {
    fixture: { type: 'http', url: 'https://fixture.invalid/mcp' },
  } }));
  const fakeMuse = path.join(repo, 'scripts/acp/test-fixtures/fake-muse-serve.mjs');
  await chmod(fakeMuse, 0o755);
  const node = await realpath(process.execPath);
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'muse', command: node,
    args: [path.join(repo, 'scripts/acp/muse-acp-agent.mjs')], cwd: root, cwdMode: 'workspace',
    env: { HOME: root, PATH: `${path.dirname(node)}:/usr/bin:/bin`, LANG: 'C.UTF-8',
      MUSE_ACP_TRUSTED_HOST: '1', MUSE_ACP_DURABLE_SESSION_HOME: '1',
      MUSE_ACP_TRUSTED_MCP_NODE: node,
      MUSE_ACP_TRUSTED_MCP_CLIENT: path.join(repo, 'linux-features/acp-task-ui/host-owner-mcp-client.mjs'),
      MUSE_ACP_MUSE_BIN: fakeMuse, MUSE_ACP_SDK_ENTRY: path.join(sdk, 'dist/src/index.js') },
    executableSha256: createHash('sha256').update(await readFile(node)).digest('hex'),
    dependencyClosureDigest: 'b'.repeat(64) });
  assert.equal(minted.ok, true);
  const routes = createTrustedHostRoutes(), activeRegistry = createTrustedHostActiveRegistry();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true);
  const agentConfig = { kind: 'muse', modelId, effortId };
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  let grant = { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1, agentConfigs: [agentConfig] };
  const createSelection = () => createTrustedHostSelection({ currentGrant: () => grant,
    route: registered.route, agentConfig, osUid: process.getuid(), bootId }).selection;
  const proof = { eligible: true, providerId: 'meta', roleId: MUSE_ROLE_ID,
    adapterVersion: '1.4.15', cliVersion: '1.4.15', runtimeIdentityVerified: true,
    confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
  let hostLaunches = 0;
  const adapter = await createMuseReadOnlyAdapter({ featureDir, runtimeRevision: revision,
    verifyRuntime: async () => proof,
    probeModelOptions: async () => ({ providerId: 'meta', modelOptions: [{ id: modelId, label: modelId,
      effortOptions: [{ id: effortId, label: effortId }] }], acpCatalogSnapshotVerified: true,
      cleanupComplete: true, providerEgress: { connectAuthority: 'api.meta.ai:443', evidence: [], closed: true, socketRemoved: true },
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() }, runtimeRevision: revision }),
    createConfinedInstance: async () => { throw Error('unexpected sandbox fallback'); },
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: minted.descriptor }),
    createTrustedHostTransport: async options => {
      hostLaunches++;
      const launched = await createTrustedHostTransportForSelection({ selection: options.trustedHost.selection, routes,
        sessionId: options.childId, StdioJsonRpcTransport, workspaceClaim: options.workspaceClaim,
        activeRegistry, assertSelectionCurrent: options.assertTargetCurrent });
      if (!launched.ok) return launched;
      try {
        const transport = await attachTrustedHostMcp(launched.transport, {
          featureDir: path.join(repo, 'linux-features/acp-task-ui'),
          coreDir: options.childId === 'muse-host-attach-failure' ? path.join(root, 'missing-core') : path.join(repo, 'scripts/acp'),
          projectRoot: options.projectRoot, workspaceClaim: options.workspaceClaim, childId: options.childId,
          route: 'muse', assertTargetCurrent: options.assertTargetCurrent,
          env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
        });
        return { ...launched, transport };
      } catch (error) {
        try { launched.transport.close(); } catch {}
        await launched.transport.reap();
        throw error;
      }
    } });
  t.after(async () => { await adapter.shutdown(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const selection = { modelId, effortId, catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
  const request = { childId: 'muse-host', targetMode: 'read-only', target: '/workspace', projectRoot: project, selection };
  await assert.rejects(adapter.createSession({ ...request, trustedHost: { selection: {} } }), /selection is unavailable/);
  assert.equal(hostLaunches, 0);
  await assert.rejects(adapter.createSession({ ...request, childId: 'muse-host-attach-failure',
    trustedHost: { selection: createSelection() } }));
  assert.deepEqual(activeRegistry.list(), [], 'an MCP attach failure reaps the already-started fixture transport');
  const opened = await adapter.createSession({ ...request, trustedHost: { selection: createSelection() } });
  assert.equal(opened.accessMode, 'trusted-full-host');
  await assert.rejects(adapter.createSession({ ...request, childId: 'muse-host-overlap',
    trustedHost: { selection: createSelection() } }),
  error => isBeforeTransportRefusal(error) && error.code === 'ACP_TRUSTED_HOST_CONCURRENCY_REFUSED');
  const stateFile = path.join(root, '.local/share/muse/sessions', `${opened.sessionId}.json`);
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).mcpServerNames, ['codex-project-tools', 'fixture']);
  const outside = path.join(root, 'outside.txt');
  const text = 'WRITE_FIXTURE:' + Buffer.from(JSON.stringify({ path: outside, content: 'host-write' })).toString('base64');
  const result = await adapter.sendMessage({ childId: request.childId, sessionId: opened.sessionId, jobId: opened.jobId, text });
  assert.equal(result.turnComplete, true);
  assert.equal(await readFile(outside, 'utf8'), 'host-write');
  const remembered = await adapter.sendMessage({ childId: request.childId, sessionId: opened.sessionId,
    jobId: result.nextJobId, text: 'PING NONCE:HOST_CONTEXT' });
  assert.equal(remembered.turnComplete, true);
  const cancelled = await adapter.cancel({ childId: request.childId, sessionId: opened.sessionId, jobId: remembered.nextJobId });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.reconciled, false);
  assert.deepEqual(activeRegistry.list(), []);

  const resumed = await adapter.resumeSession({ ...request, childId: 'muse-host-resumed',
    priorChildId: request.childId, sessionId: opened.sessionId, trustedHost: { selection: createSelection() } });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.sessionId, opened.sessionId);
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).resumeMcpServerNames,
    ['codex-project-tools', 'fixture'], 'resumption rebinds both host-owned MCP servers');
  const recall = await adapter.sendMessage({ childId: 'muse-host-resumed', sessionId: resumed.sessionId,
    jobId: resumed.jobId, text: 'RECALL' });
  assert.equal(recall.messages[0].text, 'HOST_CONTEXT');
  const closed = await adapter.cancel({ childId: 'muse-host-resumed', sessionId: resumed.sessionId, jobId: recall.nextJobId });
  assert.equal(closed.cancelled, true);
  assert.equal(closed.reconciled, false);

  const worktree = path.join(root, 'worktree');
  await mkdir(worktree);
  await mkdir(path.join(worktree, '.git'));
  let writerCurrent = true;
  const writer = await adapter.createSession({ childId: 'muse-host-writer', targetMode: 'isolated-worktree',
    target: worktree, projectRoot: project, worktree: { path: worktree, sourcePath: project, lifecycleState: 'active' },
    selection, trustedHost: { selection: createSelection() },
    writerScopeAuthority: { schema: 1, isCurrent: () => writerCurrent } });
  let jobId = writer.jobId;
  for (const kind of ['userShell', 'subagent', 'workflow', 'reminderChild']) {
    const result = await adapter.sendMessage({ childId: 'muse-host-writer', sessionId: writer.sessionId,
      jobId, text: `SURFACE:${kind}` });
    assert.equal(result.turnComplete, true, `${kind} must not terminate a trusted-host turn`);
    assert.equal(result.messages[0].text, 'OK');
    jobId = result.nextJobId;
  }
  writerCurrent = false;
  await assert.rejects(adapter.sendMessage({ childId: 'muse-host-writer', sessionId: writer.sessionId,
    jobId, text: 'must not dispatch' }), /ACP_WRITER_TARGET_AUTHORIZATION_CHANGED/);
  grant = { ...grant, active: false };
});
