"use strict";

// The signed renderer no longer sends `vscode://codex/` host requests through
// a fetch message transport: every renderer request now goes through the
// main-backed HTTP service, which must never receive a local host route. This
// module installs the Linux host request bridge on the renderer transport
// module instead. One exported function sends a dedicated message on the
// official renderer host-message bus and resolves the main process reply, so
// the upstream HTTP path, the guest network and the message trust checks stay
// exactly as signed.

const { rspackModules, validateChunkSyntax } = require("./rspack-modules.js");
const { findMatchingBrace } = require("./minified-js.js");

const REQUEST_EXPORT = "codexDesktopLinuxRequest";
const HOST_REQUEST_TYPE = "codex-linux-host-request";
const HOST_RESPONSE_TYPE = "codex-linux-host-response";
const ROUTE_PREFIX = "vscode://codex/";
const BRIDGE_MARKER = "/*codexLinuxHostRequestBridgeV2*/";
// A reply can be lost after the host handled the request (the main bridge
// swallows send failures). There is no transport default deadline: settled
// sends, host-selected observation waits, sign-in and model discovery are
// legitimately unbounded at this layer. A caller whose route has a known bound
// opts in with `replyTimeoutMs`. Expiry only reports that the reply is
// unconfirmed; it never retries, because the host may still complete a
// state-changing request.
const HOST_REPLY_EXPIRED_CODE = "CODEX_LINUX_HOST_REPLY_EXPIRED";
// Also keeps the delay below the 2^31-1 ms limit that makes timers fire at once.
const HOST_REPLY_TIMEOUT_MAX_MS = 3_600_000;
// The renderer transport module is the one that performs every request through
// the main-backed HTTP service and refuses when that service is absent.
const TRANSPORT_ERROR = 'Error("HTTP fetch service is unavailable.")';
// The host-message singleton refuses to send without the signed bridge.
const HOST_MESSAGE_ERROR = '"VS Code API is unavailable"';

const ID = "[A-Za-z_$][\\w$]*";
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const count = (source, needle) => source.split(needle).length - 1;

// The injected renderer function. It keeps the previous call contract
// (`route`, `{params, select, signal, source, responsePriority}`) plus the
// optional `replyTimeoutMs`, resolves the parsed JSON body and rejects with the
// transport's own FetchError class on an error reply, with the abort reason
// when the caller cancels, or, only for an opted-in request, with a
// TimeoutError carrying HOST_REPLY_EXPIRED_CODE when no reply arrives in time.
// Every settlement removes the reply listener and any expiry timer.
function hostRequestSource({ hostMessageModuleId, requireName, fetchErrorAlias }) {
  return `${BRIDGE_MARKER}async function ${REQUEST_EXPORT}(...codexLinuxArgs){` +
    `let[codexLinuxRoute,codexLinuxOptions]=codexLinuxArgs,` +
    `{params:codexLinuxParams,select:codexLinuxSelect,signal:codexLinuxSignal,source:codexLinuxSource,` +
    `responsePriority:codexLinuxPriority,replyTimeoutMs:codexLinuxReplyTimeout}=codexLinuxOptions??{};` +
    `if(typeof codexLinuxRoute!=="string"||codexLinuxRoute.length===0||codexLinuxRoute.length>256)` +
    `throw Error("Invalid Codex Linux host route");` +
    `let codexLinuxMessages=${requireName}(${JSON.stringify(hostMessageModuleId)}).O1,` +
    `codexLinuxRequestId=crypto.randomUUID();` +
    `return new Promise((codexLinuxResolve,codexLinuxReject)=>{` +
    `let codexLinuxSettled=!1,codexLinuxUnsubscribe=null,codexLinuxOnAbort=null,codexLinuxTimer=null;` +
    `let codexLinuxCleanup=()=>{if(codexLinuxSettled)return;codexLinuxSettled=!0;` +
    `if(codexLinuxTimer!==null)clearTimeout(codexLinuxTimer);` +
    `if(typeof codexLinuxUnsubscribe==="function")codexLinuxUnsubscribe();` +
    `codexLinuxSignal?.removeEventListener("abort",codexLinuxOnAbort)};` +
    `codexLinuxUnsubscribe=codexLinuxMessages.subscribe(${JSON.stringify(HOST_RESPONSE_TYPE)},codexLinuxResponse=>{` +
    `if(codexLinuxSettled||codexLinuxResponse==null||codexLinuxResponse.type!==${JSON.stringify(HOST_RESPONSE_TYPE)}||` +
    `codexLinuxResponse.requestId!==codexLinuxRequestId)return;` +
    `codexLinuxCleanup();` +
    `try{` +
    `if("success"===codexLinuxResponse.responseType&&codexLinuxResponse.status>=200&&codexLinuxResponse.status<300){` +
    `let codexLinuxBody="body"in codexLinuxResponse?codexLinuxResponse.body:JSON.parse(codexLinuxResponse.bodyJsonString);` +
    `codexLinuxResolve(codexLinuxSelect?codexLinuxSelect(codexLinuxBody):codexLinuxBody)}` +
    `else codexLinuxReject(new ${fetchErrorAlias}.FetchError(` +
    `"error"===codexLinuxResponse.responseType?codexLinuxResponse.error:` +
    `"body"in codexLinuxResponse?JSON.stringify(codexLinuxResponse.body):codexLinuxResponse.bodyJsonString,` +
    `codexLinuxResponse.status,codexLinuxResponse.errorCode,codexLinuxResponse.responseStatus))` +
    `}catch(codexLinuxError){codexLinuxReject(codexLinuxError instanceof Error?codexLinuxError:Error(String(codexLinuxError)))}});` +
    `codexLinuxOnAbort=()=>{if(codexLinuxSettled)return;codexLinuxCleanup();` +
    `let codexLinuxReason=codexLinuxSignal?.reason;` +
    `codexLinuxReject(codexLinuxReason instanceof Error?codexLinuxReason:new DOMException("The operation was aborted","AbortError"))};` +
    `codexLinuxSignal?.addEventListener("abort",codexLinuxOnAbort,{once:!0});` +
    `if(codexLinuxSignal?.aborted)return codexLinuxOnAbort();` +
    `if(Number.isSafeInteger(codexLinuxReplyTimeout)&&codexLinuxReplyTimeout>0&&typeof setTimeout==="function")` +
    `codexLinuxTimer=setTimeout(()=>{if(codexLinuxSettled)return;codexLinuxCleanup();` +
    `let codexLinuxExpired=Error("The Codex Linux host did not reply in time; the request may still complete on the host");` +
    `codexLinuxExpired.name="TimeoutError";codexLinuxExpired.code=${JSON.stringify(HOST_REPLY_EXPIRED_CODE)};` +
    `codexLinuxReject(codexLinuxExpired)},Math.min(codexLinuxReplyTimeout,${HOST_REPLY_TIMEOUT_MAX_MS}));` +
    `try{codexLinuxMessages.dispatchMessage(${JSON.stringify(HOST_REQUEST_TYPE)},{requestId:codexLinuxRequestId,method:"POST",` +
    `url:${JSON.stringify(ROUTE_PREFIX)}+codexLinuxRoute,body:JSON.stringify(codexLinuxParams??null),` +
    `source:codexLinuxSource,responsePriority:codexLinuxPriority})}` +
    `catch(codexLinuxError){codexLinuxCleanup();` +
    `codexLinuxReject(codexLinuxError instanceof Error?codexLinuxError:Error(String(codexLinuxError)))}})}`;
}

// Resolve the module id of the signed host-message singleton. Renderer modules
// import it and call `<alias>.O1.dispatchMessage(`, and the definition module
// must export that initialized singleton as `O1`. Both halves must agree on
// one id, so a renamed or duplicated owner fails closed.
function findHostMessageModuleId(entries) {
  const ids = new Set();
  for (const { source } of entries) {
    if (!source.includes(".O1.dispatchMessage(") || !source.includes("__webpack_modules__={")) continue;
    for (const module of rspackModules(source)) {
      for (const match of module.body.matchAll(new RegExp(`(?<![\\w$.])(${ID})=(${ID})\\("([^"]+)"\\)`, "g"))) {
        if (new RegExp(`(?<![\\w$.])${escape(match[1])}\\.O1\\.dispatchMessage\\(`).test(module.body)) ids.add(match[3]);
      }
    }
  }
  if (ids.size !== 1) throw new Error("Could not isolate the Codex host message module");
  const [moduleId] = [...ids];
  let definitions = 0;
  for (const { source } of entries) {
    if (!source.includes(HOST_MESSAGE_ERROR) || !source.includes("hostMessageInterceptors")) continue;
    const headers = [...source.matchAll(new RegExp(`(?:^|[,{])${escape(moduleId)}(?::(?:function)?)?\\(((?:${ID}(?:,${ID}){0,2})?)\\)\\{`, "g"))];
    if (headers.length !== 1) continue;
    const open = headers[0].index + headers[0][0].length - 1;
    const close = findMatchingBrace(source, open);
    if (close < 0) continue;
    const body = source.slice(open, close + 1);
    const dispatch = new RegExp(`dispatchMessage\\((${ID}),(${ID})\\)\\{if\\(null==(${ID})\\.F\\)` +
      `throw Error\\(${escape(HOST_MESSAGE_ERROR)}\\);\\3\\.F\\.postMessage\\(\\{\\.\\.\\.\\2,type:\\1\\}\\)\\}`, "u").test(body);
    const subscribe = new RegExp(`subscribe\\((${ID}),(${ID})\\)\\{`, "u").test(body);
    const singleton = new RegExp(`let (${ID})=(${ID})\\.getInstance\\(\\);\\1\\.initialize\\(\\)`, "u").exec(body);
    if (dispatch && subscribe && singleton != null &&
        new RegExp(`(?<![\\w$])O1:${escape(singleton[1])}(?=[,}])`, "u").test(body)) definitions++;
  }
  if (definitions === 0) throw new Error("Could not prove the Codex host message module definition");
  return moduleId;
}

// Install (or verify) the bridge on the unique renderer transport module of one
// rspack chunk. Every anchor must be unique, so a reshaped transport fails
// closed instead of receiving a second request path.
function patchTransportModule(source, assetName, hostMessageModuleId) {
  const modules = rspackModules(source).filter(module => module.body.includes(TRANSPORT_ERROR));
  if (modules.length !== 1) throw new Error(`Codex request transport module is not unique in ${assetName}`);
  const [module] = modules;
  const [, exportsParam, requireName] = module.params;
  if (!exportsParam || !requireName || !module.body.includes("appServices?.httpFetch") ||
      !module.body.includes("crypto.randomUUID()")) {
    throw new Error(`Codex request transport contract changed in ${assetName}`);
  }
  const exportCalls = [...module.body.matchAll(new RegExp(
    `(?<![\\w$.])${escape(requireName)}\\.d\\(${escape(exportsParam)},\\{([^{}]*)\\}\\)`, "g"))];
  // The bridge itself constructs a FetchError, so the transport's own alias is
  // the one used before the bridge marker.
  const markerIndex = module.body.indexOf(BRIDGE_MARKER);
  const fetchErrors = [...module.body.matchAll(new RegExp(`new (${ID})\\.FetchError\\(`, "g"))]
    .filter((match) => markerIndex < 0 || match.index < markerIndex);
  if (exportCalls.length !== 1 || fetchErrors.length !== 1) {
    throw new Error(`Codex request transport exports are ambiguous in ${assetName}`);
  }
  const spec = { hostMessageModuleId, requireName, fetchErrorAlias: fetchErrors[0][1] };
  const bridge = hostRequestSource(spec);
  const exportEntry = `${REQUEST_EXPORT}:()=>${REQUEST_EXPORT}`;
  const markerCount = count(module.body, BRIDGE_MARKER);
  if (markerCount !== 0) {
    const complete = markerCount === 1 && count(module.body, bridge) === 1 &&
      count(module.body, exportEntry) === 1 && exportCalls[0][1].split(",").includes(exportEntry);
    if (!complete) throw new Error(`Incomplete Codex host request bridge in ${assetName}`);
    return { source, moduleId: module.id, exportName: REQUEST_EXPORT };
  }
  if (count(module.body, REQUEST_EXPORT) !== 0) {
    throw new Error(`Conflicting Codex host request export in ${assetName}`);
  }
  const entries = exportCalls[0][1].length === 0 ? exportEntry : `${exportCalls[0][1]},${exportEntry}`;
  const body = module.body
    .replace(exportCalls[0][0], () => `${requireName}.d(${exportsParam},{${entries}})`)
    .slice(0, -1) + ";" + bridge + "}";
  const patched = source.slice(0, module.start) + body + source.slice(module.end);
  validateChunkSyntax(patched, assetName);
  return { source: patched, moduleId: module.id, exportName: REQUEST_EXPORT };
}

module.exports = {
  BRIDGE_MARKER,
  HOST_MESSAGE_ERROR,
  HOST_REPLY_EXPIRED_CODE,
  HOST_REPLY_TIMEOUT_MAX_MS,
  HOST_REQUEST_TYPE,
  HOST_RESPONSE_TYPE,
  REQUEST_EXPORT,
  ROUTE_PREFIX,
  TRANSPORT_ERROR,
  findHostMessageModuleId,
  hostRequestSource,
  patchTransportModule,
};
