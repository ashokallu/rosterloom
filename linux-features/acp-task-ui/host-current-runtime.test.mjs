import assert from 'node:assert/strict';
import test from 'node:test';
import { selectedRuntimeIsCurrent } from './host-trusted-host-access.mjs';

test('fresh launches accept an already selected verified runtime across providers independent of tested versions', () => {
  for (const kind of ['agy','codex-acp','claude-code','grok','pi','mcode','deepseek','mimo','opencode','qwen','muse','vibe']) {
    const held = { agentKind: kind, routeId: kind, runtimeDigest: 'selected' };
    const route = { kind, launchReady: true, accessModes: ['trusted-full-host'], runtimeDigest: 'selected' };
    const routes = { get: () => route, runtime: () => ({ agentKind: kind, runtimeRevision: 'verified' }) };
    assert.ok(selectedRuntimeIsCurrent(routes, held, 'verified'));
    assert.equal(selectedRuntimeIsCurrent(routes, held, 'other', true), false);
    const separate = { ...routes, runtime: () => ({ agentKind: kind }) };
    assert.equal(selectedRuntimeIsCurrent(separate, held, 'verified'), false);
    assert.ok(selectedRuntimeIsCurrent(separate, held, 'verified', true));
    assert.equal(selectedRuntimeIsCurrent(routes, held, 'other'), false);
    assert.equal(selectedRuntimeIsCurrent(routes, { ...held, runtimeDigest: 'other' }, 'verified'), false);
    route.launchReady = false;
    assert.equal(selectedRuntimeIsCurrent(routes, held, 'verified'), false);
    route.launchReady = true;
    route.accessModes = [];
    assert.equal(selectedRuntimeIsCurrent(routes, held, 'verified'), false);
  }
});
