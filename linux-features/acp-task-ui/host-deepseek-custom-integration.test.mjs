import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeepSeekAdapter } from './host-deepseek-adapter.mjs';
import { createDeepSeekRuntime } from './host-deepseek-runtime.mjs';

test('installed DeepSeek discovers inherited OpenCode Go models without a credential or prompt', {
  skip: process.env.CODEX_DEEPSEEK_RUNTIME_INTEGRATION !== '1'
    ? 'set CODEX_DEEPSEEK_RUNTIME_INTEGRATION=1' : false,
  timeout: 120000,
}, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dh-go-'));
  const stateVariable = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(home, 'state');
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const coreDir = path.resolve(featureDir, '../../scripts/acp');
  let adapter, runtime;
  const modelIds = [
    'claude-haiku-5-5', 'minimax-m3', 'minimax-m4', 'qwen3.7-plus',
    'deepseek-v4-pro', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-fast',
    'glm-5.3', 'glm-5.3-fast', 'glm-5.3-flash', 'gpt-5.6-luna', 'gpt-6-luna', 'grok-4.7',
  ];
  try {
    const web = path.join(home, '.dsh/profiles/web');
    await mkdir(web, { recursive: true, mode: 0o700 });
    const patch = [{ id: 'llm-pi-ai', config: { providers: {
      'opencode-go': { models: modelIds.map(id => id === 'gpt-6-luna'
        ? { id, reasoningEfforts: { high: 'high' } } : { id }) },
    } } }];
    await writeFile(path.join(web, 'cordis.patch.yml'), JSON.stringify(patch), { mode: 0o600 });
    runtime = createDeepSeekRuntime({ featureDir, coreDir, home, env: { PATH: process.env.PATH } });
    adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime });
    const discovery = await adapter.discoverModelOptions();
    assert.equal(discovery.refreshed, true, String(discovery.reason ?? '').replaceAll(home, '<fixture-home>'));
    const ready = await adapter.readinessCheck();
    const models = ready.modelOptions.filter(row => row.id.startsWith('opencode-go/'));
    assert.deepEqual(models.map(row => row.id).sort(), modelIds.map(id => 'opencode-go/' + id).sort());
    const reasoning = models.find(row => row.id === 'opencode-go/gpt-6-luna').effortOptions;
    assert.ok(reasoning.some(effort => effort.id === 'high'));
    assert.ok(!reasoning.some(effort => effort.id === 'low'));
  } finally {
    await adapter?.shutdown();
    await runtime?.shutdown();
    if (stateVariable === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = stateVariable;
    await rm(home, { recursive: true, force: true });
  }
});

// Optional machine integration: the installed DSH talks only to this fake
// loopback service, with a synthetic home and credentials, never a provider.
test('installed DeepSeek sends custom chat and responses models through the host broker', {
  skip: process.env.CODEX_DEEPSEEK_RUNTIME_INTEGRATION !== '1'
    ? 'requires the installed DeepSeek harness and CODEX_DEEPSEEK_RUNTIME_INTEGRATION=1'
    : false, timeout: 120000,
}, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'dh-'));
  const stateVariable = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
  process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = path.join(home, 'state');
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const coreDir = path.resolve(featureDir, '../../scripts/acp');
  let adapter, runtime;
  const received = [];
  const provider = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      received.push({ path: req.url, authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks)) });
      const frame = (delta, finishReason) => JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk',
        created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finishReason }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (req.url.endsWith('/responses')) {
        const item = { id: 'message-fixture', type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'fixture reply', annotations: [] }] };
        const events = [
          { type: 'response.created', response: { id: 'response-fixture' } },
          { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'fixture reply' },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'response-fixture', status: 'completed', output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
        ];
        res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      } else res.end(`data: ${frame({ role: 'assistant', content: 'fixture reply' }, null)}\n\ndata: ${frame({}, 'stop')}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  try {
    const web = path.join(home, '.dsh/profiles/web');
    await mkdir(web, { recursive: true, mode: 0o700 });
    const profile = path.join(web, 'cordis.patch.yml');
    const configured = [{ id: 'llm-pi-ai', config: { providers: {
      fixture: { api: 'openai-completions', baseURL: `http://127.0.0.1:${provider.address().port}/v1`,
        apiKeyEnv: 'FIXTURE_KEY', compat: { supportsDeveloperRole: false },
        models: [{ id: 'fixture-model', name: 'Fixture model',
          contextWindow: 4096, maxTokens: 512, reasoningEfforts: { high: 'high' } }] },
      'fixture-responses': { api: 'openai-responses', baseURL: `http://127.0.0.1:${provider.address().port}/v1`,
        apiKeyEnv: 'RESPONSES_KEY', models: [{ id: 'response-model', name: 'Responses model',
          contextWindow: 1000000, maxTokens: 393216, reasoningEfforts: { high: 'high' } }] },
    } } }];
    await writeFile(profile, JSON.stringify(configured), { mode: 0o600 });
    await writeFile(path.join(home, '.dsh/.credentials.yaml'),
      'refs:\n  FIXTURE_KEY: fixture-secret\n  RESPONSES_KEY: responses-secret\n', { mode: 0o600 });
    runtime = createDeepSeekRuntime({ featureDir, coreDir, home });
    adapter = await createDeepSeekAdapter({ featureDir, coreDir, runtime });
    const discovery = await adapter.discoverModelOptions();
    assert.equal(discovery.refreshed, true, String(discovery.reason ?? '').replaceAll(home, '<fixture-home>')
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gu, '<fixture-id>'));
    const ready = await adapter.readinessCheck();
    const first = ready.modelOptions.find(row => row.id === 'fixture/fixture-model');
    assert.ok(first);
    const stale = structuredClone(configured);
    stale[0].config.providers.fixture.apiKeyEnv = 'CHANGED_KEY';
    await writeFile(profile, JSON.stringify(stale));
    await assert.rejects(adapter.createSession({ childId: 'fixture-stale', targetMode: 'read-only', target: '/workspace',
      selection: { modelId: first.id, effortId: first.effortOptions[0].id,
        catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision } }), /provider settings changed/u);
    assert.equal(received.length, 0);
    await writeFile(profile, JSON.stringify(configured));
    for (const [index, [id, expectedPath, expectedKey, expectedModel]] of [
      ['fixture/fixture-model', '/v1/chat/completions', 'fixture-secret', 'fixture-model'],
      ['fixture-responses/response-model', '/v1/responses', 'responses-secret', 'response-model'],
    ].entries()) {
      const model = ready.modelOptions.find(row => row.id === id);
      assert.ok(model);
      const selection = { modelId: model.id, effortId: model.effortOptions[0].id,
        catalogRevision: ready.catalogRevision, runtimeRevision: ready.runtimeRevision };
      const childId = `fixture-child-${index}`;
      const session = await adapter.createSession({ childId, targetMode: 'read-only', target: '/workspace', selection });
      const reply = await adapter.sendMessage({ childId, ...session, text: 'Say the fixture reply.' });
      assert.equal(reply.turnComplete, true);
      assert.equal(reply.messages[0].text, 'fixture reply');
      assert.equal(received[index].path, expectedPath);
      assert.equal(received[index].authorization, `Bearer ${expectedKey}`);
      assert.equal(received[index].body.model, expectedModel);
      if (index === 0) {
        assert.ok(received[index].body.messages.some(message => message.role === 'system'));
        assert.ok(received[index].body.messages.every(message => message.role !== 'developer'));
      }
      if (index === 1) assert.equal(received[index].body.max_output_tokens, 393216);
      await adapter.cancel({ childId, ...session, jobId: reply.nextJobId });
    }
  } finally {
    await adapter?.shutdown();
    await runtime?.shutdown();
    await new Promise(resolve => provider.close(resolve));
    if (stateVariable === undefined) delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    else process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT = stateVariable;
    await rm(home, { recursive: true, force: true });
  }
});
