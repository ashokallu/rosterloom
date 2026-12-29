// Read the user's DSH web provider definitions without loading the installed
// CLI's YAML parser into the Desktop host. Credentials stay in the host and
// are never included in the ACP model catalog or the sandbox profile.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

const MAX_PROFILE_BYTES = 256 * 1024;
// The installed DSH timeout schema caps an idle watchdog at the Node timer maximum.
export const DEEPSEEK_MAX_STREAM_IDLE_MS = 2_147_483_647;
const MAX_PROVIDERS = 128;
const MAX_MODELS = 512;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,79}$/u;
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const APIS = new Set(['openai-completions', 'openai-responses', 'anthropic-messages']);
const OPENCODE_GO = 'opencode-go';
// DSH 0.3.0-rc.5 and its installed pi-ai provider use this native reference.
const OPENCODE_GO_CREDENTIAL = 'OPENCODE_API_KEY';
const profileFields = ['displayName', 'api', 'baseURL', 'apiKeyEnv',
  'compat', 'defaultContextWindow', 'defaultMaxTokens', 'defaultInput', 'headers', 'reasoning',
  'thinkingBudgets', 'cacheRetention', 'transport', 'timeoutMs', 'websocketConnectTimeoutMs',
  'streamIdleTimeoutMs', 'maxRequestImageBytes', 'maxRequestImages', 'imageOffloadCountQuantum',
  'requestImagePixelBudget', 'requestImageMaxBytes', 'retryPolicy'];
const modelFields = ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'];

const validText = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  !/[\x00-\x1f\x7f]/u.test(value);

export function validDeepSeekProviderHeaders(headers) {
  return headers === undefined || headers !== null && typeof headers === 'object' &&
    !Array.isArray(headers) && Object.entries(headers).every(([key, value]) =>
      /^[A-Za-z0-9-]{1,128}$/u.test(key) && typeof value === 'string' && value.length <= 8192 &&
      !/[\r\n\0]/u.test(value) && !/^(host|connection|content-length|transfer-encoding|authorization|x-api-key)$/iu.test(key));
}

export function deepSeekCustomModelId(provider, model) {
  if (!PROVIDER_ID.test(provider ?? '') || !validText(model) || `${provider}/${model}`.length > 256) return null;
  return `${provider}/${model}`;
}

// Every setting the owner wrote for one provider, including fields this host
// does not interpret but dsh may. Key order carries no meaning in the profile.
export function deepSeekProviderSourceDigest(source) {
  const ordered = value => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === 'object'
      ? { entries: Object.keys(value).sort().map(key => [key, ordered(value[key])]) }
      : value;
  return createHash('sha256').update(JSON.stringify(ordered(source ?? null))).digest('hex');
}

export function deepSeekProviderDigest(profile) {
  return createHash('sha256').update(JSON.stringify(profile ?? null)).digest('hex');
}

export function deepSeekCustomEndpoint(baseURL, api) {
  if (typeof baseURL !== 'string' || baseURL.length > 2048 || !APIS.has(api)) return null;
  let url;
  try { url = new URL(baseURL); } catch { return null; }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback) ||
      url.username || url.password || url.search || url.hash) return null;
  const root = url.pathname.replace(/\/+$/u, '');
  url.pathname = root + (api === 'openai-completions' ? '/chat/completions' :
    api === 'openai-responses' ? '/responses' : root.endsWith('/v1') ? '/messages' : '/v1/messages');
  return url.toString();
}

function isOpenCodeGoCatalogRoute(model) {
  if (!deepSeekCustomEndpoint(model.baseUrl, model.api)) return false;
  const url = new URL(model.baseUrl);
  return url.origin === 'https://opencode.ai' && url.pathname.startsWith('/inference/go/');
}

export function normalizeDeepSeekProviderProfiles(value, installedBuiltins = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > MAX_PROVIDERS)
    throw Error('DeepSeek custom provider configuration is invalid');
  const providers = {}, publicRows = [];
  let modelCount = 0, omitted = 0;
  for (const [id, source] of Object.entries(value)) {
    if (!PROVIDER_ID.test(id) || id === 'deepseek-official' || !source || typeof source !== 'object' ||
        Array.isArray(source) ||
        source.apiKeyEnv !== undefined && !CREDENTIAL_REF.test(source.apiKeyEnv) ||
        !validDeepSeekProviderHeaders(source.headers) ||
        source.models !== undefined && !Array.isArray(source.models) ||
        source.models?.length && Object.keys(source.modelOverrides ?? {}).length) { omitted++; continue; }
    const builtin = Object.hasOwn(installedBuiltins, id) ? installedBuiltins[id] : undefined;
    // OpenCode Go's inherited routes must come from its allowlisted per-model endpoints.
    const providerDefaults = id === OPENCODE_GO ? undefined : builtin;
    const catalog = new Map((builtin?.models ?? [])
      .filter(model => validText(model?.id) && (id !== OPENCODE_GO || isOpenCodeGoCatalogRoute(model)))
      .map(model => [model.id, model]));
    const fromOverrides = builtin && !source.models?.length &&
      source.modelOverrides && typeof source.modelOverrides === 'object' && !Array.isArray(source.modelOverrides);
    const inherited = builtin && (fromOverrides || source.api === undefined || source.baseURL === undefined);
    const configured = fromOverrides
      ? Object.entries(source.modelOverrides).flatMap(([modelId, override]) =>
        catalog.has(modelId) && override && typeof override === 'object' && !Array.isArray(override) &&
        !Object.hasOwn(override, 'id') ? [{ ...override, id: modelId }] : [])
      : source.models ?? [];
    const models = [], routes = [];
    for (const model of configured) {
      if (!model || typeof model !== 'object' || Array.isArray(model) || !deepSeekCustomModelId(id, model.id)) continue;
      const base = inherited ? catalog.get(model.id) : undefined;
      // DSH uses the named model first, then a provider-wide default if it exists.
      const api = source.api === undefined ? base?.api ?? providerDefaults?.api : source.api;
      const baseURL = source.baseURL === undefined ? base?.baseUrl ?? providerDefaults?.baseURL : source.baseURL;
      if (!deepSeekCustomEndpoint(baseURL, api)) continue;
      if (++modelCount > MAX_MODELS) throw Error('DeepSeek custom model catalog exceeds its limit');
      models.push(Object.fromEntries(modelFields.filter(key => Object.hasOwn(model, key)).map(key => [key, model[key]])));
      if (inherited) {
        routes.push([model.id, { api, baseURL, maxTokens: base?.maxTokens,
          maxTokensField: base?.api === api ? base.compat?.maxTokensField : undefined,
          reasoning: base?.reasoning, thinkingLevelMap: base?.thinkingLevelMap }]);
      }
      publicRows.push({ id: deepSeekCustomModelId(id, model.id), provider: id, model: model.id });
    }
    if (!models.length) { omitted++; continue; }
    const profile = Object.fromEntries(profileFields.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
    profile.models = models;
    if (inherited) {
      profile.modelRoutes = Object.fromEntries(routes);
      // An explicit endpoint keeps its existing credential policy.
      if (id === OPENCODE_GO && source.baseURL === undefined && source.apiKeyEnv === undefined)
        profile.apiKeyEnv = OPENCODE_GO_CREDENTIAL;
    }
    providers[id] = profile;
  }
  // This identity is kept inside the host. It is not returned to the renderer;
  // provider-specific headers can be sensitive even if the profile has no key.
  const digest = createHash('sha256').update(JSON.stringify(providers)).digest('hex');
  const providerDigests = Object.fromEntries(Object.entries(providers).map(([id, profile]) => [id, deepSeekProviderDigest(profile)]));
  return { providers, publicRows, omitted, digest, providerDigests };
}

export function deepSeekCustomModelRoute(profile, modelId) {
  const model = profile?.models?.find(entry => entry.id === modelId);
  if (!model) return null;
  const route = Object.hasOwn(profile.modelRoutes ?? {}, modelId) ? profile.modelRoutes[modelId] : null;
  const api = route?.api ?? profile.api;
  return {
    api,
    endpoint: deepSeekCustomEndpoint(route?.baseURL ?? profile.baseURL, api),
    maxTokens: model.maxTokens ?? route?.maxTokens ?? profile.defaultMaxTokens ?? 128000,
    maxTokensField: model.compat?.maxTokensField ?? profile.compat?.maxTokensField ?? route?.maxTokensField,
  };
}

const parserProgram = `import fs from 'node:fs';import {createRequire} from 'node:module';
const yaml=createRequire('/opt/dsh/package.json')('yaml');
const value=yaml.parse(fs.readFileSync(0,'utf8'),{maxAliasCount:100});
if(!Array.isArray(value))throw Error('invalid profile');
const rows=value.filter(row=>row&&row.id==='llm-pi-ai');
if(rows.length>1)throw Error('ambiguous profile');
const providers=rows[0]?.config?.providers??{};
const requests=Object.entries(providers).filter(([,profile])=>profile&&
  (profile.models?.length ? profile.api===undefined||profile.baseURL===undefined : profile.modelOverrides));
let installedBuiltins={};
if(requests.length){
  try{
    const catalogURL=import.meta.resolve('@earendil-works/pi-ai/providers/all',
      'file:///opt/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/provider-row.js');
    const {builtinProviders,getBuiltinModels}=await import(catalogURL);
    const catalog=new Map(builtinProviders().map(provider=>[provider.id,provider]));
    installedBuiltins=Object.fromEntries(requests.flatMap(([id,profile])=>{
      const provider=catalog.get(id);
      if(!provider)return [];
      const models=getBuiltinModels(id);
      // Determine ambiguity from the entire provider catalog before projecting the requested models.
      const apis=new Set(models.map(model=>model.api));
      const requested=new Set(Array.isArray(profile.models)&&profile.models.length
        ? profile.models.map(model=>model?.id) : Object.keys(profile.modelOverrides??{}));
      return [[id,{baseURL:provider.baseUrl,api:apis.size===1?[...apis][0]:undefined,
        models:models.filter(model=>requested.has(model.id))
          .map(({id,api,baseUrl,maxTokens,compat,reasoning,thinkingLevelMap})=>
            ({id,api,baseUrl,maxTokens,compat,reasoning,thinkingLevelMap}))}]];
    }));
  }catch{}
}
process.stdout.write(JSON.stringify({providers,installedBuiltins}));`;

async function parseWithInstalledDsh(text, files) {
  if (![files?.bwrap, files?.node, files?.cliRoot].every(p => typeof p === 'string' && path.isAbsolute(p)))
    throw Error('DeepSeek custom provider parser is unavailable');
  const args = ['--die-with-parent', '--unshare-user', '--unshare-net', '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/opt', '--ro-bind', files.cliRoot, '/opt/dsh',
    '--ro-bind', files.node, '/opt/node', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
    '--', '/opt/node', '--input-type=module', '--experimental-import-meta-resolve', '-e', parserProgram];
  return await new Promise((resolve, reject) => {
    const child = spawn(files.bwrap, args, { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } });
    const chunks = []; let bytes = 0, finished = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
    const finish = (error, result) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_PROFILE_BYTES) { child.kill('SIGKILL'); return; }
      chunks.push(chunk);
    });
    child.once('error', () => finish(Error('DeepSeek custom provider parser could not start')));
    child.once('close', code => {
      if (code !== 0 || bytes > MAX_PROFILE_BYTES) return finish(Error('DeepSeek custom provider profile could not be parsed'));
      try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { finish(Error('DeepSeek custom provider profile could not be parsed')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

export async function readDeepSeekProviderProfiles({ home, files, parse, includeSourceBytes = false } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || parse !== undefined && typeof parse !== 'function')
    throw Error('DeepSeek custom provider profile path is invalid');
  const file = path.join(home, '.dsh/profiles/web/cordis.patch.yml');
  let handle;
  try {
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error?.code === 'ENOENT') return normalizeDeepSeekProviderProfiles({}); throw error; }
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) || info.size > MAX_PROFILE_BYTES)
      throw Error('DeepSeek custom provider profile must be a private owner-controlled regular file (chmod 600)');
    const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const bytes = buffer.subarray(0, length);
    const after = await handle.stat();
    if (bytes.length > MAX_PROFILE_BYTES || info.size !== after.size || info.mtimeMs !== after.mtimeMs ||
        info.ctimeMs !== after.ctimeMs || info.dev !== after.dev || info.ino !== after.ino)
      throw Error('DeepSeek custom provider profile changed while it was read');
    const text = bytes.toString('utf8');
    const parsed = parse ? { providers: await parse(text, files) } : await parseWithInstalledDsh(text, files);
    return { ...normalizeDeepSeekProviderProfiles(parsed.providers, parsed.installedBuiltins),
      providerSourceDigests: Object.fromEntries(Object.entries(parsed.providers)
        .map(([id, source]) => [id, deepSeekProviderSourceDigest(source)])),
      sourceDigest: createHash('sha256').update(bytes).digest('hex'), sourcePath: file,
      ...(includeSourceBytes ? { sourceBytes: bytes } : {}) };
  } catch (error) {
    if (String(error?.message ?? '').startsWith('DeepSeek custom')) throw error;
    throw Error('DeepSeek custom provider profile could not be read');
  } finally { await handle?.close(); }
}

export function deepSeekGuestCustomProviders(providers, baseURL) {
  return Object.fromEntries(Object.entries(providers).map(([id, profile]) => {
    const { headers, modelRoutes, ...safe } = profile;
    return [id, { streamIdleTimeoutMs: DEEPSEEK_MAX_STREAM_IDLE_MS, ...safe, apiKeyEnv: 'DEEPSEEK_API_KEY', transport: 'sse',
      baseURL: `${baseURL}/custom/${encodeURIComponent(id)}` }];
  }));
}
