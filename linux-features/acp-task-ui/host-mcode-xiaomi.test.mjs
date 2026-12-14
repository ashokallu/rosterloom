import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mcodeModelValue } from './host-mcode-adapter.mjs';
import { startMcodeBroker } from './host-mcode-broker.mjs';
import { mcodeProfilePatch } from './host-mcode-runtime.mjs';
import { MCODE_XIAOMI_BASE, MCODE_XIAOMI_MODEL_IDS, MCODE_XIAOMI_URL,
  mcodeXiaomiGuestProvider, parseMcodeOfficialModels, parseMcodeXiaomiProfile,
  readMcodeOfficialModels } from './host-mcode-xiaomi.mjs';

const fixtureKey = 'synthetic-credential-for-test';
const models = Object.keys(MCODE_XIAOMI_MODEL_IDS);

test('MiniMax sandbox projects newly managed models without copying account configuration', async t => {
  const latest = `provider:
  minimax:
    options:
      apiKey: synthetic-owner-value
      baseURL: https://example.invalid
    models:
      DeepSeek-Flash:
        name: DeepSeek-Flash
        limit:
          context: 400000
          output: 128000
        options:
          baseURL: https://example.invalid
        thinking_config:
          mode: forced_on
        thinking:
          effortOptions:
            - high
            - max
          defaultEffort: high
        variants:
          thinking:
            thinking:
              type: adaptive
`;
  const initial = mcodeProfilePatch({ officialModels: parseMcodeOfficialModels('provider: {}') });
  const updated = mcodeProfilePatch({ officialModels: parseMcodeOfficialModels(latest) });
  const spaced = latest.replace('provider:', 'provider:\n\n# managed catalog');
  assert.deepEqual(parseMcodeOfficialModels(spaced), updated.provider.minimax.models);
  assert.equal(parseMcodeOfficialModels(latest.replace('        name:', '        name: Duplicate\n        name:')), null);
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcode-catalog-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = path.join(home, '.minimax');
  const file = path.join(directory, 'config.yaml');
  await mkdir(directory, { mode: 0o700 });
  await writeFile(file, latest, { mode: 0o600 });
  assert.deepEqual(await readMcodeOfficialModels(home), updated.provider.minimax.models);
  await chmod(file, 0o640);
  assert.equal(await readMcodeOfficialModels(home), null);
  await rm(file);
  const other = path.join(home, 'other.yaml');
  await writeFile(other, latest, { mode: 0o600 });
  await symlink(other, file);
  assert.equal(await readMcodeOfficialModels(home), null);
  assert.equal(initial.minimaxModelSource, 'minimax_api_key');
  assert.equal(updated.minimaxModelSource, 'token_plan');
  assert.deepEqual(updated.provider.minimax.models['DeepSeek-Flash'], {
    name: 'DeepSeek-Flash', limit: { context: 400000, output: 128000 },
    thinking_config: { mode: 'forced_on' },
    thinking: { effortOptions: ['high', 'max'], defaultEffort: 'high' },
    variants: { thinking: { thinking: { type: 'adaptive' } } },
  });
  assert.equal(updated.provider.minimax.options.baseURL, initial.provider.minimax.options.baseURL);
  assert.equal(updated.provider.minimax.options.apiKey, initial.provider.minimax.options.apiKey);
});
const config = [
  'custom_provider:',
  '  provider-example:',
  '    kind: custom',
  '    enabled: true',
  '    api: openai-completions',
  '    options:',
  '      baseURL: ' + MCODE_XIAOMI_BASE,
  '      authMode: api-key',
  '      apiKey: ' + fixtureKey,
  '    models:',
  ...models.flatMap(model => ['      ' + model + ':', '        name: Test model']),
].join('\n');

test('mcode Xiaomi config projects only the approved models into the guest', () => {
  const profile = parseMcodeXiaomiProfile(config);
  assert.deepEqual(profile?.models, models);
  const guest = mcodeXiaomiGuestProvider(profile, 38131);
  assert.equal(JSON.stringify(guest).includes(fixtureKey), false);
  assert.deepEqual(Object.keys(guest[profile.id].models), models);
  for (const slug of models) {
    const wire = `m:custom_provider%3Aprovider-example:${slug}:v:thinking`;
    assert.equal(mcodeModelValue(wire, profile), `xiaomi-token-plan-sgp/${slug}`);
    assert.equal(mcodeModelValue(wire.replace('provider-example', 'provider-other'), profile), null);
  }
  assert.equal(parseMcodeXiaomiProfile(config.replace(MCODE_XIAOMI_BASE, 'https://example.invalid/v1')), null);
  assert.equal(parseMcodeXiaomiProfile(config.replace('enabled: true', 'enabled: false')), null);
  assert.equal(parseMcodeXiaomiProfile(config.replace('    options:', '    options: {}')), null);
  assert.equal(parseMcodeXiaomiProfile(config + '\n' + config), null);
});

function post(socketPath, route, body) {
  return new Promise((resolve, reject) => {
    const req = request({ method: 'POST', socketPath, path: route }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('mcode Xiaomi broker pins URL, selected model, streaming and output limit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-xiaomi-'));
  const socketPath = path.join(root, 'b');
  let broker;
  const forwarded = [];
  const model = models[2];
  try {
    broker = await startMcodeBroker({ socketPath, xiaomiModel: model, key: fixtureKey, maxOutputTokens: 512,
      fetchUpstream: async (url, options) => {
        forwarded.push({ url, usedHostKey: options.headers.authorization === 'Bearer ' + fixtureKey,
          usedMiniMaxHeaders: 'anthropic-version' in options.headers, body: JSON.parse(options.body) });
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      } });
    const body = { model, stream: true, max_tokens: 2048 };
    assert.equal(await post(socketPath, '/v1/messages', body), 403);
    assert.equal(await post(socketPath, '/v1/chat/completions', { ...body, model: models[0] }), 403);
    assert.equal(await post(socketPath, '/v1/chat/completions', { ...body, stream: false }), 403);
    assert.equal(await post(socketPath, '/v1/chat/completions', { ...body, n: 2 }), 403);
    assert.equal(forwarded.length, 0);
    assert.equal(await post(socketPath, '/v1/chat/completions', body), 200);
    assert.deepEqual(forwarded, [{ url: MCODE_XIAOMI_URL, usedHostKey: true,
      usedMiniMaxHeaders: false, body: { ...body, max_tokens: 512 } }]);
  } finally {
    await broker?.close();
    await rm(root, { recursive: true, force: true });
  }
});
