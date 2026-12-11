import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, readFile, writeFile, chmod } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startMcodeBroker, probeMcodeProviderHealth, MCODE_MESSAGES_URL, MCODE_MAX_OUTPUT_TOKENS, MCODE_REFUSAL_REASONS } from './host-mcode-broker.mjs';
import { readAgentLiveUsageArtifact } from './host-usage-tokens.mjs';
import { mcodeProfilePatch, mcodeSandboxArgs, readMcodeApiKey, readMcodeCredential, classifyMcodeCredentialRotation, mcodeInstallPaths, writeMcodeGuestConfig } from './host-mcode-runtime.mjs';
import { createMcodeCredentialGuard, MCODE_CREDENTIAL_MAX_GENERATION_GAP, MCODE_CREDENTIAL_REFUSALS, MCODE_CREDENTIAL_ERRORS } from './host-mcode-credential.mjs';
import { mcodeFailureSignals, mcodeModelValue } from './host-mcode-adapter.mjs';
import { normalizeMcodeNativeUpdate, mcodeNativePermission } from './host-mcode-native.mjs';

test('MiniMax recovery probe sends one tool-free request for the selected model and effort', async () => {
  const calls = [];
  const result = await probeMcodeProviderHealth({ modelId: 'minimax/new-model', effortId: 'future-effort',
    credentialReader: async () => ({ key: 'synthetic-secret' }),
    createUpstream: async () => ({
      fetchUpstream: async (url, options) => { calls.push({ url, options });
        return new Response('data: {"type":"message_stop"}\n\n', { status: 200 }); },
      close: async () => ({ confirmedEmpty: true }),
    }) });
  assert.deepEqual(result, { status: 'healthy' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, MCODE_MESSAGES_URL);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'new-model');
  assert.equal(body.output_config.effort, 'future-effort');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Reply OK.' }]);
  assert.equal(Object.hasOwn(body, 'tools'), false);
  assert(!JSON.stringify(result).includes('synthetic-secret'));
});

test('MiniMax recovery probe distinguishes outage, authentication and unknown failures', async () => {
  const probe = (response, close = async () => ({ confirmedEmpty: true })) => probeMcodeProviderHealth({
    modelId: 'minimax/new-model', effortId: 'max', credentialReader: async () => ({ key: 'synthetic-secret' }),
    createUpstream: async () => ({ fetchUpstream: async () => response, close }) });
  assert.deepEqual(await probe(new Response('', { status: 503 })),
    { status: 'unavailable', reason: 'provider-unavailable' });
  assert.deepEqual(await probe(new Response('', { status: 429 })),
    { status: 'unavailable', reason: 'rate-limited' });
  assert.deepEqual(await probe(new Response('', { status: 401 })), { status: 'auth-required' });
  assert.deepEqual(await probe(new Response('', { status: 400 })), { status: 'unknown' });
  assert.deepEqual(await probe(new Response('data: {"type":"error","error":{"code":50113}}\n\n')),
    { status: 'unavailable', reason: 'provider-unavailable' });
  assert.deepEqual(await probe(new Response('data: {"type":"error"}\n\n')), { status: 'unknown' });
  assert.deepEqual(await probe(new Response('data: {"type":"message_stop"}\n\n'), async () => { throw Error(); }),
    { status: 'held', reason: 'probe-cleanup-unconfirmed' });
  const controller = new AbortController(); controller.abort();
  let contacted = false;
  assert.deepEqual(await probeMcodeProviderHealth({ modelId: 'minimax/new-model', effortId: 'max',
    signal: controller.signal, credentialReader: async () => { contacted = true; } }), { status: 'unknown' });
  assert.equal(contacted, false);
  let current = true;
  assert.deepEqual(await probeMcodeProviderHealth({ modelId: 'minimax/new-model', effortId: 'max',
    isCurrent: () => current, credentialReader: async () => { current = false; return { key: 'fixture' }; },
    createUpstream: async () => { contacted = true; } }), { status: 'unknown' });
  assert.equal(contacted, false, 'retired recovery cannot contact the provider');
});

test('failed MiniMax turns retain only bounded broker counter deltas', () => {
  const before = { requests: 4, rejected: 2, upstreamErrors: 1, secret: 'must-not-appear' };
  const after = { requests: 7, rejected: 3, upstreamErrors: 2, secret: 'must-not-appear' };
  const signals = mcodeFailureSignals(before, after);
  assert.deepEqual(signals, { provider: { requests: 3, brokerRefusals: 1, upstreamFailures: 1, responses: [] } });
  assert(!JSON.stringify(signals).includes('must-not-appear'));
  assert.equal(mcodeFailureSignals(null, after), null);
  assert.equal(mcodeFailureSignals(after, before).provider.requests, null);
});
test('MiniMax runtime keeps the owner credential path independent of the installation', () => {
  const files = mcodeInstallPaths('/owner');
  assert.equal(files.cliRoot, null);
  assert.equal(files.node, null);
  assert.equal(files.credential, '/owner/.minimax/auth/prod/en/mcode-public/auth.json');
});
test('MiniMax wire values identify native models without a model allowlist', () => {
  assert.equal(mcodeModelValue('minimax/MiniMax-M4'), 'minimax/MiniMax-M4');
  assert.equal(mcodeModelValue('minimax/MiniMax-M3#thinking'), 'minimax/MiniMax-M3');
  assert.equal(mcodeModelValue('m:minimax:MiniMax-M3.1-Flash:v:thinking'), 'minimax/MiniMax-M3.1-Flash');
  assert.equal(mcodeModelValue('m:minimax:MiniMax-M3:v:'), 'minimax/MiniMax-M3');
  assert.equal(mcodeModelValue('m:minimax:New.Model-4:v:thinking'), 'minimax/New.Model-4');
  for (const value of ['minimax/bad/name', 'other/MiniMax-M3', 'm:other:MiniMax-M3:v:thinking', 'm:minimax:bad/name:v:thinking'])
    assert.equal(mcodeModelValue(value), null);
});
test('generated profile and sandbox keep owner files and network out of the guest', () => {
  const config = mcodeProfilePatch(); assert.equal(config.memory.enabled, false); assert.equal(config.dataContribution, false);
  assert.equal(config.minimaxModelSource, 'minimax_api_key');
  assert.equal(config.minimax_api.baseURL, 'http://127.0.0.1:38131/v1');
  assert.equal(config.provider.minimax.options.baseURL, 'http://127.0.0.1:38131/v1');
  assert.equal(config.provider.minimax.models, undefined);
  const files = mcodeInstallPaths('/owner', '/system/node', '/system/mcode'); const args = mcodeSandboxArgs(files, '/run/private');
  assert.ok(args.includes('--unshare-net')); assert.ok(!args.includes('/owner/.minimax')); assert.ok(!args.includes(files.credential));
  const writable = mcodeSandboxArgs(files, '/run/private', { targetMode: 'isolated-worktree', target: '/clone', worktree: { path: '/clone', lifecycleState: 'active' } });
  assert.ok(writable.includes('/clone/.git')); assert.throws(() => mcodeSandboxArgs(files, '/run/private', { targetMode: 'current-branch' }));
});
test('credential reads reject stale, non-private, wrong-namespace and malformed managed records', async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'mc-key-'));const files=mcodeInstallPaths(root);
  await mkdir(path.dirname(files.credential),{recursive:true});
  const key='com.minimax.mcode.oauth.prod.en\0'+createHash('sha256').update(files.authHome+'\0mcode-public').digest('base64url');
  const row={schemaVersion:1,accessToken:'unit-parent-secret',refreshToken:'unit-refresh-secret',tokenType:'Bearer',clientId:'mcode-public',scopes:['agent.default'],audience:'agent-backend',generation:1,loginEpoch:'epoch-test',expiresAtMs:Date.now()+600000};
  const put=async r=>writeFile(files.credential,JSON.stringify({schemaVersion:1,records:{[key]:r}}),{mode:0o600});
  try{await put(row);assert.equal(await readMcodeApiKey(files),'unit-parent-secret');
    await put({...row,expiresAtMs:Date.now()+60_000});assert.equal(await readMcodeApiKey(files),'unit-parent-secret');
    await put({...row,expiresAtMs:Date.now()-1000});await assert.rejects(readMcodeApiKey(files),/EXPIRED/);
    await put({...row,clientId:'other'});await assert.rejects(readMcodeApiKey(files),/UNAVAILABLE/);
    await put(row);await chmod(files.credential,0o644);await assert.rejects(readMcodeApiKey(files),/private/);
  }finally{await rm(root,{recursive:true});}
});
test('partial lowercase tool updates correlate final input and result; permission mapping preserves scope',()=>{
  const start={sessionUpdate:'tool_call',toolCallId:'one',name:'write',title:'write',kind:'edit'};
  const end={sessionUpdate:'tool_call_update',toolCallId:'one',status:'completed',rawInput:{path:'out.txt',content:'fixture'}};
  assert.equal(normalizeMcodeNativeUpdate(start).title,'Write');
  assert.deepEqual(normalizeMcodeNativeUpdate(end).rawInput,{content:'fixture',file_path:'/workspace/out.txt'});
  const permission={sessionId:'s',toolCall:{...start,toolCallId:'permission-request',status:'pending',rawInput:{path:'out.txt',content:'fixture'}}};
  const job={sessionId:'s',jobId:'j'}, updates=[{jobId:'j',update:normalizeMcodeNativeUpdate({...start,status:'pending',rawInput:permission.toolCall.rawInput})}];
  assert.equal(mcodeNativePermission(permission,job,updates).toolCall.name,'Write');
  assert.equal(mcodeNativePermission(permission,job,updates).toolCall.toolCallId,'one');
  assert.equal(mcodeNativePermission(permission,{sessionId:'other'}),null);
  assert.throws(()=>normalizeMcodeNativeUpdate({...start,name:'web',title:'web'}),/UNSUPPORTED/);
});
test('permission request ids bind only one live tool with identical input in the current job',()=>{
  const job={sessionId:'s',jobId:'j'}, rawInput={command:'node check.cjs',description:'check fixture',timeout:10000};
  const permission={sessionId:'s',toolCall:{toolCallId:'permission-request',name:'bash',title:'Run check',kind:'execute',status:'pending',rawInput},
    options:[{kind:'allow_once',optionId:'allow'},{kind:'reject_once',optionId:'deny'}]};
  const start={jobId:'j',update:normalizeMcodeNativeUpdate({sessionUpdate:'tool_call',toolCallId:'native-tool',name:'bash',kind:'execute',status:'pending',rawInput})};
  const mapped=mcodeNativePermission(permission,job,[start]);
  assert.equal(mapped.toolCall.toolCallId,'native-tool');
  assert.deepEqual(mapped.toolCall.rawInput,rawInput);
  assert.equal(mapped.options,permission.options);
  assert.equal(permission.toolCall.toolCallId,'permission-request','wire request is unchanged');
  const changed=(patch)=>({...start,update:{...start.update,...patch}});
  for(const events of [[],[{...start,jobId:'foreign'}],[changed({rawInput:{...rawInput,command:'node other.cjs'}})],
    [changed({kind:'edit'})],[changed({name:'Write'})],[changed({status:'completed'})],
    [start,{jobId:'j',update:{sessionUpdate:'tool_call_update',toolCallId:'native-tool',status:'failed'}}],
    [start,changed({toolCallId:'second-tool'})],[start,start],
    [{jobId:'j',update:{...start.update,sessionUpdate:'tool_call_update'}}]])
    assert.equal(mcodeNativePermission(permission,job,events),null);
  assert.equal(mcodeNativePermission({...permission,sessionId:'foreign'},job,[start]),null);
  assert.equal(mcodeNativePermission({...permission,toolCall:{...permission.toolCall,rawInput:{path:'x',file_path:'x'}}},job,[start]),null);
  const split=[changed({rawInput:undefined}),{jobId:'j',update:{sessionUpdate:'tool_call_update',toolCallId:'native-tool',status:'in_progress',rawInput}}];
  assert.equal(mcodeNativePermission(permission,job,split).toolCall.toolCallId,'native-tool');
});
test('native read-only searches do not become mutation permission requests',()=>{
  for(const nativeName of ['glob','grep']) {
    const event={sessionUpdate:'tool_call',toolCallId:'search',name:nativeName,status:'pending',
      rawInput:{path:'/workspace',pattern:'DENIAL_PROBE'}};
    const update=normalizeMcodeNativeUpdate(event);
    assert.equal(update.kind,'search');assert.equal(update.name,nativeName==='glob'?'Glob':'Grep');
    assert.deepEqual(update.rawInput,{file_path:'/workspace',pattern:'DENIAL_PROBE'});
    const job={sessionId:'s',jobId:'j'};
    assert.equal(mcodeNativePermission({sessionId:'s',toolCall:event},job,[{jobId:'j',update}]),null);
  }
  assert.throws(()=>normalizeMcodeNativeUpdate({sessionUpdate:'tool_call',name:'web'}),/^Error: NATIVE_MCODE_TOOL_UNSUPPORTED$/);
});
function post(socketPath, body, { method = 'POST', url = '/v1/messages', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ socketPath, method, path: url, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } }, response => {
      const chunks = []; response.on('data', c => chunks.push(c));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(payload);
  });
}
await mkdir(path.join(os.homedir(), '.cache/codex-desktop-dev'), { recursive: true });
const body = () => ({ model: 'MiniMax-M3.1-Flash', stream: true, max_tokens: 128, thinking: { type: 'adaptive' }, output_config: { effort: 'max' }, messages: [{ role: 'user', content: 'unit fixture' }] });
test('broker measures output per request without changing the streamed response', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-speed-')), socketPath = path.join(root, 'b');
  let ticks = 0;
  const event = 'data: {"type":"message_delta","usage":{"output_tokens":200}}\n\ndata: [DONE]\n\n';
  const broker = await startMcodeBroker({ socketPath, key: 'fixture-key', maxOutputTokens: 128,
    clock: () => (ticks++ * 1000), fetchUpstream: async () => new Response(event, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const response = await post(socketPath, body());
    assert.equal(response.status, 200);
    assert.equal(response.body, event);
    assert.deepEqual(broker.requestSpeed(), { meanTokensPerSecond: 200, medianTokensPerSecond: 200, requestCount: 1 });
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('a running MiniMax request publishes the prompt side of its usage for the panel', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-live-')), socketPath = path.join(root, 'b');
  // The route publishes the running request in a host-owned home of its own,
  // because the harness can write into the home that holds its own artifact.
  const liveHome = path.join(root, 'live-home');
  const usageRoot = path.join(liveHome, 'usage');
  await mkdir(usageRoot, { recursive: true });
  const companion = path.join(usageRoot, 'live.json');
  const encoder = new TextEncoder();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // The provider reports the prompt side with its first event and keeps the
  // completion count for the end of the response, so the stream stays open
  // after the prompt side is known.
  const upstream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":25,"cache_read_input_tokens":1024,"cache_creation_input_tokens":64,"output_tokens":1}}}\n\n'));
      gate.then(() => {
        controller.enqueue(encoder.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n'));
        controller.close();
      });
    }
  });
  const broker = await startMcodeBroker({ socketPath, key: 'unit-key', maxOutputTokens: 128, usageRoot,
    fetchUpstream: async () => new Response(upstream, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    const pending = post(socketPath, body());
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(companion)) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(existsSync(companion), true, 'the running request published its live companion');
    const published = JSON.parse((await readFile(companion, 'utf8')).trim());
    assert.equal(published.requests.length, 1, 'one running request is one live entry');
    assert.equal(published.requests[0].usage.input_tokens, 25);
    assert.equal(published.requests[0].usage.cache_read_input_tokens, 1024);
    assert.equal(published.requests[0].usage.cache_creation_input_tokens, 64);
    assert.equal(published.requests[0].usage.output_tokens, undefined,
      'the completion count stays with the settled record');
    assert.equal(Number.isSafeInteger(published.requests[0].elapsedMs), true);
    // The host reads the companion from the host's own home for this route,
    // so the broker's write path and the reader's read path are the same path.
    const read = await readAgentLiveUsageArtifact({ agentKind: 'mcode', root: liveHome });
    assert.equal(read.buckets.inputTokens, 25, "the reader sees the running request's prompt side");
    assert.equal(read.buckets.cacheReadTokens, 1024);
    assert.equal(read.buckets.outputTokens, null,
      'the completion count stays with the settled record');
    release();
    await pending;
    // The request leaves the companion before the response ends, so a reader
    // never counts one request on both sides.
    assert.equal(existsSync(companion), false, 'the ended request left the live companion');
  } finally { release(); await broker.close(); await rm(root, { recursive: true }); }
});

test('broker caps requests at the supported maximum and rejects a higher configured ceiling', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-max-')), socketPath = path.join(root, 'b');
  let forwarded;
  const broker = await startMcodeBroker({ socketPath, key: 'unit-key', maxOutputTokens: MCODE_MAX_OUTPUT_TOKENS,
    fetchUpstream: async (_url, options) => {
      forwarded = JSON.parse(options.body);
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  try {
    assert.equal((await post(socketPath, { ...body(), max_tokens: MCODE_MAX_OUTPUT_TOKENS })).status, 200);
    assert.equal(forwarded.max_tokens, MCODE_MAX_OUTPUT_TOKENS);
    assert.equal(broker.snapshot().maxOutputTokens, MCODE_MAX_OUTPUT_TOKENS);
    assert.equal((await post(socketPath, { ...body(), max_tokens: MCODE_MAX_OUTPUT_TOKENS + 1 })).status, 200);
    assert.equal(forwarded.max_tokens, MCODE_MAX_OUTPUT_TOKENS);
    await assert.rejects(startMcodeBroker({ socketPath, key: 'unit-key', maxOutputTokens: MCODE_MAX_OUTPUT_TOKENS + 1 }));
    assert.equal(broker.snapshot().requests, 2);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('broker does not impose a 128-request default limit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-unlimited-')), socketPath = path.join(root, 'b');
  let forwarded = 0;
  const broker = await startMcodeBroker({ socketPath, key: 'fixture-key',
    fetchUpstream: async () => { forwarded += 1; return new Response('data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }); } });
  try {
    for (let index = 0; index < 130; index += 1) assert.equal((await post(socketPath, body())).status, 200);
    assert.equal(forwarded, 130);
    assert.equal(broker.snapshot().maxRequestsPerPrompt, null);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('broker injects only the parent key, fixes destination, and enforces one-request budget', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-')), socketPath = path.join(root, 'b');
  const seen = [];
  const broker = await startMcodeBroker({ socketPath, key: 'unit-parent-key', maxRequests: 1, maxOutputTokens: 128,
    fetchUpstream: async (url, options) => { seen.push({ url, options }); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); } });
  try {
    assert.equal((await post(socketPath, body(), { headers: { 'x-api-key': 'untrusted-child-key', authorization: 'ignored' } })).status, 200);
    assert.equal(seen[0].url, MCODE_MESSAGES_URL);
    assert.equal(seen[0].options.headers['x-api-key'], 'desktop-parent-broker-placeholder');
    assert.equal(seen[0].options.headers.authorization, 'Bearer unit-parent-key');
    assert.equal((await post(socketPath, body())).status, 403);
    assert.equal(seen.length, 1);
    broker.resetPromptRequests();
    assert.equal((await post(socketPath, body())).status, 200);
    assert.equal(seen.length, 2);
    assert.equal(broker.snapshot().requests, 2);
    assert.equal(broker.snapshot().promptRequests, 1);
    broker.revokeRequests();
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
  } finally { assert.equal((await broker.close()).socketRemoved, true); await rm(root, { recursive: true }); }
});
test('broker refuses other routes, invalid output, session-log upload and malformed JSON', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-')), socketPath = path.join(root, 'b');
  let forwards = 0;
  const broker = await startMcodeBroker({ socketPath, key: 'unit-key', maxOutputTokens: 128,
    fetchUpstream: async () => { forwards++; throw Error('must not run'); } });
  try {
    for (const [payload, options] of [[body(), { method: 'GET' }], [body(), { url: '/v1/files' }],
      [{ ...body(), max_tokens: 0 }], [{ ...body(), dsh_session_log: {} }], ['invalid JSON']]) {
      assert.ok((await post(socketPath, payload, options)).status >= 400);
    }
    assert.equal(forwards, 0);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('every broker refusal path records a bounded reason and a new prompt clears it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-refusal-')), socketPath = path.join(root, 'b');
  const broker = await startMcodeBroker({ socketPath, key: 'unit-key', maxOutputTokens: 128, maxBodyBytes: 512,
    fetchUpstream: async () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
  const refusals = [
    ['route', [body(), { method: 'GET' }]],
    ['route', [body(), { url: '/v1/files' }]],
    ['bad-json', ['not json']],
    ['bad-body', ['[]']],
    ['output', [{ ...body(), max_tokens: 0 }]],
    ['stream', [{ ...body(), stream: false }]],
  ];
  try {
    for (const [expected, [payload, options]] of refusals) {
      assert.ok((await post(socketPath, payload, options)).status >= 400);
      assert.equal(broker.snapshot().lastRefusal, expected);
      assert.ok(MCODE_REFUSAL_REASONS.includes(broker.snapshot().lastRefusal));
    }
    // A new prompt starts without the previous prompt's reason, and a
    // successful request does not invent one.
    broker.resetPromptRequests();
    assert.equal(broker.snapshot().lastRefusal, null);
    assert.equal((await post(socketPath, body())).status, 200);
    assert.equal(broker.snapshot().lastRefusal, null);
    // A refusal inside the prompt is recorded for that prompt.
    assert.ok((await post(socketPath, 'not json')).status >= 400);
    assert.equal(broker.snapshot().lastRefusal, 'bad-json');
    broker.resetPromptRequests();
    assert.equal(broker.snapshot().lastRefusal, null);
    assert.equal(broker.snapshot().lastRejectedRoute, null);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('the credential refusals are drawn from the broker vocabulary so no reason is dropped', async () => {
  // The adapter filters a broker refusal against this same list. A credential
  // reason outside it would be recorded by the broker and lost on the way out.
  for (const reason of MCODE_CREDENTIAL_REFUSALS) assert.ok(MCODE_REFUSAL_REASONS.includes(reason));
  assert.ok(MCODE_CREDENTIAL_REFUSALS.includes('credential-expired'));
  assert.ok(MCODE_CREDENTIAL_REFUSALS.includes('credential-replaced'));
  assert.ok(MCODE_CREDENTIAL_REFUSALS.includes('credential-generation-gap'));
  assert.ok(MCODE_CREDENTIAL_REFUSALS.includes('credential-unreadable'));
});
test('broker never returns provider error bodies or fetch exceptions', async () => {  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-test-')), socketPath = path.join(root, 'b');
  const broker = await startMcodeBroker({ socketPath, key: 'unit-parent-secret', maxRequests: 2,
    fetchUpstream: async () => new Response('unit-parent-secret', { status: 401 }) });
  try { const result = await post(socketPath, body()); assert.equal(result.status, 401); assert.ok(!result.body.includes('unit-parent-secret')); }
  finally { await broker.close(); await rm(root, { recursive: true }); }
});
test('asynchronous reservations cannot exceed the HTTP ceiling under concurrent requests', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-reserve-')), socketPath = path.join(root, 'b');
  let enter, release, contacts = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const broker = await startMcodeBroker({ socketPath, key: 'fixture-key', maxRequests: 1,
    reserveRequest: async () => { enter(); await pending; return true; },
    fetchUpstream: async () => { contacts++; return new Response('data: unit-only\n\n', { status: 200 }); } });
  try {
    const first = post(socketPath, body()); await entered;
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    assert.equal((await post(socketPath, body())).status, 403);
    release(); assert.equal((await first).status, 200);
    assert.equal(contacts, 1); assert.equal(broker.snapshot().requests, 1);
  } finally { release(); await broker.close(); await rm(root, { recursive: true }); }
});
test('broker revocation aborts the active request and refuses a racing request before contact', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-cancel-'));
  const socketPath = path.join(root, 'b');
  let entered, aborted = false, contacts = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const broker = await startMcodeBroker({ socketPath, key: 'fixture-key', maxRequests: 2,
    fetchUpstream: async (_url, { signal }) => {
      contacts++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(Error('revoked')); }, { once: true });
        entered();
      });
    } });
  try {
    const sending = post(socketPath, body());
    await started;
    assert.throws(() => broker.resetPromptRequests(), /NOT_QUIESCENT/);
    assert.deepEqual(broker.revokeRequests(), { revoked: true, activeRequests: 1 });
    assert.equal((await post(socketPath, body())).status, 403);
    assert.equal((await sending).status, 502);
    assert.equal(aborted, true);
    assert.equal(contacts, 1);
    assert.equal(broker.snapshot().requests, 1);
    assert.equal(broker.snapshot().activeRequests, 0);
  } finally { assert.equal((await broker.close()).activePeers, 0); await rm(root, { recursive: true }); }
});

test('broker revocation while reading a partial body cannot reach the provider', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-revoke-'));
  const socketPath = path.join(root, 'b');
  let contacts = 0;
  const broker = await startMcodeBroker({ socketPath, key: 'fixture-key',
    fetchUpstream: async () => { contacts++; throw Error('must not contact'); } });
  let req;
  try {
    const payload = JSON.stringify(body());
    const received = new Promise((resolve, reject) => {
      req = request({ socketPath, method: 'POST', path: '/v1/messages', agent: false,
        headers: { 'content-length': Buffer.byteLength(payload) } }, response => {
        response.resume(); response.on('error', reject);
        response.on('end', () => resolve(response.statusCode));
      });
      req.on('error', reject); req.write(payload.slice(0, 1));
    });
    for (let i = 0; i < 100 && broker.snapshot().activeRequests !== 1; i++)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(broker.snapshot().activeRequests, 1);
    broker.revokeRequests();
    req.end(payload.slice(1));
    assert.equal(await received, 403);
    assert.equal(contacts, 0);
    assert.equal(broker.snapshot().requests, 0);
  } finally { req?.destroy(); await broker.close(); await rm(root, { recursive: true }); }
});

test('native shell exit proof requires matching execution and process evidence', () => {
  const rawOutput = { details: { execution: { reason: 'exited', exitCode: 0 },
    processOutput: { exitCode: 0, interrupted: false } } };
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 's', status: 'completed', rawOutput };
  assert.equal(normalizeMcodeNativeUpdate(update).rawOutput.exitCode,0);
  const changed=structuredClone(update);changed.rawOutput.details.processOutput.exitCode=1;
  assert.equal(normalizeMcodeNativeUpdate(changed).rawOutput.exitCode,undefined);
});
test('selected workspace mode controls the Mcode guest permission mode', async () => {
  const { mcodeLaunchPermissionMode } = await import('./host-mcode-runtime.mjs');
  assert.equal(mcodeLaunchPermissionMode({ writable: true }), 'bypassPermissions');
  assert.equal(mcodeLaunchPermissionMode({ writable: false }), 'auto');
});

// A managed credential file for the guard tests: private mode, canonical
// path, one record under the owner's namespace.
async function credentialFixture(root) {
  const { realpath } = await import('node:fs/promises');
  const base = await realpath(root);
  const authHome = path.join(base, 'auth');
  const credentialPath = path.join(authHome, 'prod/en/mcode-public/auth.json');
  await mkdir(path.dirname(credentialPath), { recursive: true });
  const namespace = 'com.minimax.mcode.oauth.prod.en\0' +
    createHash('sha256').update(authHome + '\0mcode-public').digest('base64url');
  const write = async (generation, loginEpoch, token, expiresAtMs = Date.now() + 3_600_000) => {
    await writeFile(credentialPath, JSON.stringify({ schemaVersion: 1, records: { [namespace]: {
      schemaVersion: 1, clientId: 'mcode-public', scopes: ['agent.default'], audience: 'agent-backend',
      tokenType: 'Bearer', expiresAtMs, generation, loginEpoch, accessToken: token,
      refreshToken: 'unit-refresh' } } }), { mode: 0o600 });
  };
  return { authHome, credential: credentialPath, write };
}

test('the credential guard rebinds a rotation of the same login epoch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    const first = await guard.admit();
    assert.equal(first.ok, true);
    assert.equal(first.rotated, false);
    assert.equal(first.key, 'token-a');
    // The host's own maintenance lane refreshes the token in place.
    await files.write(101, 'epoch-a', 'token-b');
    const rotated = await guard.admit();
    assert.equal(rotated.ok, true);
    assert.equal(rotated.rotated, true);
    assert.equal(rotated.key, 'token-b');
    assert.equal(guard.key, 'token-b');
    assert.equal(guard.generation, 101);
    // A second rotation also rebinds.
    await files.write(102, 'epoch-a', 'token-c');
    assert.equal((await guard.admit()).key, 'token-c');
    assert.equal(guard.generation, 102);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the credential guard refuses a credential that is not a rotation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-replace-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    // Another account: a new login epoch is a replaced credential.
    await files.write(101, 'epoch-b', 'token-other');
    const replaced = await guard.admit();
    assert.equal(replaced.ok, false);
    assert.equal(replaced.reason, 'credential-replaced');
    assert.equal(guard.key, 'token-a');
    // A generation that did not advance is not a rotation either.
    await files.write(100, 'epoch-a', 'token-stale');
    assert.equal((await guard.admit()).reason, 'credential-replaced');
    // A generation that jumped past the accepted gap is a rewritten file.
    await files.write(100 + MCODE_CREDENTIAL_MAX_GENERATION_GAP + 1, 'epoch-a', 'token-far');
    assert.equal((await guard.admit()).reason, 'credential-generation-gap');
    assert.equal(guard.key, 'token-a');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the credential guard refuses an unreadable or expired credential', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-unreadable-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    // An expired record cannot be used, even unchanged. The CLI may still
    // renew it, so expiry alone does not prove that sign-in is required.
    await files.write(100, 'epoch-a', 'token-a', Date.now() - 1000);
    const expired = await guard.admit();
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, 'credential-expired');
    // A missing file is equally unreadable.
    await rm(files.credential);
    assert.equal((await guard.admit()).reason, 'credential-unreadable');
    assert.equal(guard.key, 'token-a');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the credential guard keeps its baseline across a same-key refresh and a changed epoch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-samekey-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    // A refresh that returns the same token under a higher generation is still
    // the host's own maintenance lane. The baseline must advance with it, or a
    // later real rotation would be measured from a stale generation.
    await files.write(101, 'epoch-a', 'token-a');
    const same = await guard.admit();
    assert.equal(same.ok, true);
    assert.equal(same.rotated, false);
    assert.equal(guard.generation, 101);
    // The next real rotation is then one generation away, not two.
    await files.write(102, 'epoch-a', 'token-b');
    assert.equal((await guard.admit()).key, 'token-b');
    assert.equal(guard.generation, 102);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the credential guard refuses a changed login epoch even when the key repeats', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-epoch-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    // The same access token under another account is a different credential.
    await files.write(101, 'epoch-b', 'token-a');
    const refused = await guard.admit();
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'credential-replaced');
    assert.equal(guard.key, 'token-a');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the credential guard refuses a same-key refresh that jumps past the accepted gap', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-gap-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    await files.write(100 + MCODE_CREDENTIAL_MAX_GENERATION_GAP + 1, 'epoch-a', 'token-a');
    const refused = await guard.admit();
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'credential-generation-gap');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the credential guard serializes concurrent reads and does not misclassify a stale rotation', async () => {
  let calls = 0;
  const reads = [];
  const readCredential = async () => {
    calls += 1;
    const value = calls === 1
      ? { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' }
      : { key: 'token-b', generation: 101, loginEpoch: 'epoch-a' };
    if (calls === 1) await new Promise(resolve => setTimeout(resolve, 25));
    reads.push([calls, value.key]);
    return value;
  };
  const guard = createMcodeCredentialGuard({ files: {},
    launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' }, readCredential });
  const [first, second] = await Promise.all([guard.admit(), guard.admit()]);
  assert.deepEqual(first, { ok: true, key: 'token-a', rotated: false,
    credential: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
  assert.deepEqual(second, { ok: true, key: 'token-b', rotated: true,
    credential: { key: 'token-b', generation: 101, loginEpoch: 'epoch-a' } });
  assert.equal(guard.key, 'token-b');
  assert.equal(guard.generation, 101);
  assert.deepEqual(reads, [[1, 'token-a'], [2, 'token-b']],
    'the second read must not start before the first admission settles');
});

test('the managed credential refuses a missing or empty login epoch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-epoch-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, '', 'token-a');
    await assert.rejects(readMcodeCredential(files), { code: MCODE_CREDENTIAL_ERRORS.epoch });
    await files.write(100, undefined, 'token-a');
    await assert.rejects(readMcodeCredential(files), { code: MCODE_CREDENTIAL_ERRORS.epoch });
    assert.equal(classifyMcodeCredentialRotation({ generation: 100, loginEpoch: '' },
      { generation: 101, loginEpoch: '' }), 'replace');
    const guard = createMcodeCredentialGuard({ files: {},
      launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' },
      readCredential: async () => ({ key: 'token-b', generation: 101, loginEpoch: '' }) });
    assert.equal((await guard.admit()).reason, 'credential-replaced');
    assert.throws(() => createMcodeCredentialGuard({ files: {},
      launch: { key: 'token-a', generation: 100, loginEpoch: '' } }), /MCODE_CREDENTIAL_GUARD_INVALID/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the broker forwards the guarded key and follows a rotation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-broker-'));
  try {
    const files = await credentialFixture(root);
    await files.write(100, 'epoch-a', 'token-a');
    const guard = createMcodeCredentialGuard({ files, launch: { key: 'token-a', generation: 100, loginEpoch: 'epoch-a' } });
    const seen = [];
    const broker = await startMcodeBroker({ socketPath: path.join(root, 'b'), credentialGuard: guard,
      maxOutputTokens: MCODE_MAX_OUTPUT_TOKENS,
      fetchUpstream: async (_url, options) => {
        seen.push(options.headers.authorization);
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      } });
    try {
      assert.equal((await post(path.join(root, 'b'), body())).status, 200);
      await files.write(101, 'epoch-a', 'token-b');
      assert.equal((await post(path.join(root, 'b'), body())).status, 200);
      assert.deepEqual(seen, ['Bearer token-a', 'Bearer token-b']);
    } finally { await broker.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the broker refuses a replaced credential with a bounded reason', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-refused-'));
  const socketPath = path.join(root, 'b');
  const refusals = [];
  let contacted = false;
  const broker = await startMcodeBroker({ socketPath,
    credentialGuard: { admit: async () => ({ ok: false, reason: 'credential-replaced' }) },
    onRefusal: reason => { refusals.push(reason); },
    fetchUpstream: async () => { contacted = true; throw Error('must not run'); } });
  try {
    assert.equal((await post(socketPath, body())).status, 403);
    assert.deepEqual(refusals, ['credential-replaced']);
    assert.equal(broker.snapshot().lastRefusal, 'credential-replaced');
    assert.equal(contacted, false);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});

test('the broker requires a static key or a credential guard', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ds-guard-required-'));
  await assert.rejects(startMcodeBroker({ socketPath: path.join(root, 'b') }));
  await assert.rejects(startMcodeBroker({ socketPath: path.join(root, 'b'), credentialGuard: { admit: 'nope' } }));
  await rm(root, { recursive: true });
});

test('broker forwards CLI-selected models and efforts and applies the output ceiling', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mc-catalog-')), socketPath = path.join(root, 'b');
  const forwarded = [];
  const broker = await startMcodeBroker({ socketPath, key: 'unit-key', maxOutputTokens: 128,
    fetchUpstream: async (_url, options) => {
      forwarded.push(JSON.parse(options.body));
      return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  try {
    for (const payload of [
      { ...body(), model: 'MiniMax-M3', thinking: { type: 'disabled' }, output_config: undefined, max_tokens: 999 },
      { ...body(), model: 'new-catalog-model', output_config: { effort: 'xhigh' } },
      { ...body(), output_config: undefined },
    ]) assert.equal((await post(socketPath, payload)).status, 200);
    assert.equal(forwarded[0].model, 'MiniMax-M3');
    assert.equal(forwarded[0].max_tokens, 128);
    assert.equal(forwarded[0].thinking.type, 'disabled');
    assert.equal(forwarded[1].model, 'new-catalog-model');
    assert.equal(forwarded[1].output_config.effort, 'xhigh');
    assert.equal(forwarded[2].output_config, undefined);
  } finally { await broker.close(); await rm(root, { recursive: true }); }
});
