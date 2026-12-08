import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureProjectAgents, AGENT_EXECUTABLES } from './council-agents.mjs';
import { parseAgentConfig, resolveAgentConfigPath } from '../../linux-features/acp-task-ui/host-agent-config.mjs';
import { resolveSystemExecutable } from '../../linux-features/acp-task-ui/host-system-runtime.mjs';
import { initCouncilDirectory } from '../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-agents-'));
  await mkdir(path.join(root, '.codex-council'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const resolver = installed => async name => {
  if (!installed.includes(name)) throw Error('missing');
  return `/fixture/${name}`;
};

test('detects unspecified commands and preserves existing project choices', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, agents: { muse: 'paused', mimo: 'enabled', 'qwen-code': 'disabled' } }));
  const result = await configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveAgentConfigPath,
    resolveExecutable: resolver(['muse', 'qwen', 'grok']) });
  assert.equal(result.agents.muse, 'paused');
  assert.equal(result.agents.mimo, 'enabled');
  assert.equal(result.agents['qwen-code'], 'disabled');
  assert.equal(result.agents['grok-build'], 'enabled');
  assert.equal(Object.hasOwn(result.agents, 'cursor'), false);
  assert.equal(result.agents.agy, 'disabled');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).agents, result.agents);
  assert.deepEqual(Object.keys(result.agents), Object.keys(AGENT_EXECUTABLES));
});

test('an agent requiring an ACP adapter is detected only when both commands exist', async t => {
  const root = await fixture(t);
  const result = await configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveAgentConfigPath,
    resolveExecutable: resolver(['pi', 'claude', 'claude-agent-acp', 'codex', 'codex-acp']) });
  assert.equal(result.agents.pi, 'disabled');
  assert.equal(result.agents['claude-code'], 'enabled');
  assert.equal(result.agents['codex-acp'], 'enabled');
});

const configure = (projectRoot, installed, enable) => configureProjectAgents({ projectRoot, parseAgentConfig, resolveAgentConfigPath,
  resolveExecutable: resolver(installed), enable });
async function initialized(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  initCouncilDirectory(root);
  return root;
}

test('no optional agents leaves missing and freshly initialized entries disabled', async t => {
  for (const root of [await fixture(t), await initialized(t)]) {
    const { agents } = await configure(root, []);
    assert.deepEqual(Object.keys(agents), Object.keys(AGENT_EXECUTABLES));
    assert.ok(Object.values(agents).every(state => state === 'disabled'));
  }
});

test('after a fresh init only --enable turns on an installed agent', async t => {
  const root = await initialized(t), installed = ['muse', 'grok'];
  assert.equal((await configure(root, installed)).agents.muse, 'disabled');
  const { agents } = await configure(root, installed, ['muse']);
  assert.deepEqual(Object.keys(agents).filter(kind => agents[kind] !== 'disabled'), ['muse']);
  assert.equal(agents.muse, 'enabled');
  assert.deepEqual((await configure(root, installed)).agents, agents);
});

test('--enable leaves other unlisted agents unlisted', async t => {
  const root = await fixture(t);
  assert.deepEqual((await configure(root, ['muse', 'grok'], ['muse'])).agents, { muse: 'enabled' });
});

test('--enable refuses paused, missing and unknown agents without writing', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  const before = JSON.stringify({ schemaVersion: 1, agents: { muse: 'paused', 'grok-build': 'disabled' } });
  await writeFile(file, before);
  await assert.rejects(configure(root, ['muse', 'grok'], ['grok-build', 'muse']), /paused/);
  await assert.rejects(configure(root, ['muse'], ['grok-build']), /not installed/);
  await assert.rejects(configure(root, ['muse'], ['cursor']), /unknown agent/);
  assert.equal(await readFile(file, 'utf8'), before);
});

test('Antigravity is detected from its CLI or from the server with its companion', async t => {
  const root = await fixture(t);
  const state = async names => {
    const home = await mkdtemp(path.join(root, 'home-')), bin = path.join(home, '.local/bin');
    await mkdir(bin, { recursive: true });
    for (const name of names) { await writeFile(path.join(bin, name), ''); await chmod(path.join(bin, name), 0o755); }
    await rm(path.join(root, '.codex-council/agents.json'), { force: true });
    return (await configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveAgentConfigPath,
      resolveExecutable: resolveSystemExecutable, home, env: { PATH: bin } })).agents.agy;
  };
  assert.equal(await state(['agy']), 'enabled');
  assert.equal(await state(['agy_acp_server.par', 'localharness_external']), 'enabled');
  assert.equal(await state(['agy_acp_server.par']), 'disabled');
  assert.equal(await state([]), 'disabled');
});

test('does not overwrite a config changed while discovery runs', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  const before = JSON.stringify({ schemaVersion: 1, agents: {} });
  const after = JSON.stringify({ schemaVersion: 1, agents: { pi: 'paused' } });
  await writeFile(file, before);
  let changed = false;
  await assert.rejects(configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveAgentConfigPath,
    resolveExecutable: async () => { if (!changed) { changed = true; await writeFile(file, after); } throw Error('missing'); } }), /changed while detecting/);
  assert.equal(await readFile(file, 'utf8'), after);
});

test('rejects symlink targets and invalid owner configuration', async t => {
  const root = await fixture(t), file = path.join(root, '.codex-council/agents.json');
  const outside = path.join(root, 'outside'); await writeFile(outside, 'keep');
  await symlink(outside, file);
  await assert.rejects(configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveAgentConfigPath, resolveExecutable: resolver([]) }));
  assert.equal(await readFile(outside, 'utf8'), 'keep');
  await rm(file); await writeFile(file, '{ malformed');
  await assert.rejects(configureProjectAgents({ projectRoot: root, parseAgentConfig, resolveAgentConfigPath, resolveExecutable: resolver([]) }), /not valid JSON/);
  assert.equal(await readFile(file, 'utf8'), '{ malformed');
});

test('an organized council reads and writes config/agents.json and rejects a second copy', async t => {
  const root = await fixture(t), council = path.join(root, '.codex-council');
  await mkdir(path.join(council, 'config'));
  const organized = path.join(council, 'config/agents.json'), flat = path.join(council, 'agents.json');
  assert.equal((await configure(root, [], [])).path, organized);
  await assert.rejects(readFile(flat), { code: 'ENOENT' });
  await writeFile(flat, await readFile(organized));
  await assert.rejects(configure(root, [], []), /keep only one/);
});
