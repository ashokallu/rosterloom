import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ACP_AGENT_KINDS, parseAgentConfig, readProjectAgentConfig } from './host-agent-config.mjs';

test('agent config defaults unspecified agents to disabled and keeps explicit paused and enabled states', () => {
  const config = parseAgentConfig(JSON.stringify({schemaVersion: 1, agents: {muse: 'enabled', 'claude-code': 'paused'}}));
  assert.equal(config.muse, 'enabled'); assert.equal(config['claude-code'], 'paused');
  assert.ok(ACP_AGENT_KINDS.filter(kind => !['muse', 'claude-code'].includes(kind)).every(kind => config[kind] === 'disabled'));
  for (const value of [{schemaVersion: 1, agents: {muse: 'unknown'}}, {schemaVersion: 1, agents: {unknown: 'enabled'}}, {schemaVersion: 2, agents: {}}])
    assert.throws(() => parseAgentConfig(JSON.stringify(value)));
});

test('agent config reads the exact project file and refuses symlinked files', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-agent-config-'));
  t.after(() => rm(root, {recursive: true}));
  assert.ok(Object.values(await readProjectAgentConfig(null)).every(state => state === 'enabled'));
  assert.ok(Object.values(await readProjectAgentConfig(root)).every(state => state === 'enabled'));
  await assert.rejects(readProjectAgentConfig(root, { requireFile: true }), /agents.json is required/);
  await mkdir(path.join(root, '.codex-council'));
  assert.ok(Object.values(await readProjectAgentConfig(root)).every(state => state === 'enabled'));
  const file = path.join(root, '.codex-council', 'agents.json');
  await writeFile(file, JSON.stringify({schemaVersion: 1, agents: {muse: 'enabled'}}));
  assert.equal((await readProjectAgentConfig(root)).muse, 'enabled');
  assert.equal((await readProjectAgentConfig(root, { requireFile: true })).muse, 'enabled');
  await rm(file); await symlink('/dev/null', file);
  await assert.rejects(readProjectAgentConfig(root));
});

test('agent config reads config/agents.json and refuses duplicate or linked layouts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-agent-layout-'));
  t.after(() => rm(root, {recursive: true}));
  const council = path.join(root, '.codex-council'), folder = path.join(council, 'config');
  await mkdir(folder, {recursive: true});
  const text = JSON.stringify({schemaVersion: 1, agents: {muse: 'enabled'}});
  await writeFile(path.join(folder, 'agents.json'), text);
  assert.equal((await readProjectAgentConfig(root, { requireFile: true })).muse, 'enabled');
  await writeFile(path.join(council, 'agents.json'), text);
  await assert.rejects(readProjectAgentConfig(root), /keep only one/);
  await rm(folder, {recursive: true}); await symlink(council, folder);
  await assert.rejects(readProjectAgentConfig(root), /not exact/);
});
