import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { CODEX_PROVIDER_USAGE_KINDS } from './host-runtime.mjs';

const require = createRequire(import.meta.url);
const { toolRuntimeSource } = require('./host-agent-tools.js');

// The native tool, the host route guard and the renderer usage route are three
// independent kind lists. A provider offered by one but refused by another
// yields a schema rejection or a misleading host error, so they must agree.
test('native, host and renderer provider usage checks accept the same providers', () => {
  assert.ok(Object.isFrozen(CODEX_PROVIDER_USAGE_KINDS));
  assert.ok(CODEX_PROVIDER_USAGE_KINDS.includes('mcode'));

  const context = vm.createContext({});
  new vm.Script(toolRuntimeSource({ requestAsset: 'unused.js', requestExportName: 'post',
    routes: { codexProviderUsage: '/usage' } })).runInContext(context);
  const usage = new vm.Script('codexLinuxAcpToolDefinitions()').runInContext(context)
    .find(entry => entry.name === 'acp_check_provider_usage');
  assert.deepEqual(Array.from(usage.inputSchema.properties.agent_kind.enum), [...CODEX_PROVIDER_USAGE_KINDS]);

  const renderer = readFileSync(new URL('./host-renderer-bridge.js', import.meta.url), 'utf8');
  const guards = [...renderer.matchAll(/if\(!(\[[^\]]*\])\.includes\(kind\)\|\|typeof ROUTES\.checkProviderUsage!=="string"\)/g)];
  assert.equal(guards.length, 1);
  assert.deepEqual(JSON.parse(guards[0][1]), [...CODEX_PROVIDER_USAGE_KINDS]);
});
