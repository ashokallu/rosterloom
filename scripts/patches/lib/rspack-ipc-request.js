"use strict";

const { rspackModules, validateChunkSyntax } = require("./rspack-modules.js");
const { findMatchingBrace, braceDepthAt } = require("./minified-js.js");

const REQUEST_EXPORT = "codexDesktopLinuxRequest";
const ID = "[A-Za-z_$][\\w$]*";
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const sendRequestOpening = `async sendRequest\\((${ID}),(${ID}),(${ID})\\)\\{if\\("/codex/dictation-stream-connect-info"!==\\2`;
const extensionRoute = url => `&&!(typeof ${url}==="string"&&${url}.startsWith("vscode://codex/"))`;

function hasPostContract(body, open, close) {
  const methods = [...body.slice(open + 1, close).matchAll(new RegExp(
    `async post\\(((?:${ID},){4,}${ID})\\)\\{return this\\.sendRequest\\("POST",(${ID}),\\{((?:${ID}:${ID},)*${ID}:${ID})\\}\\)\\}`,
    "g",
  ))].filter(method => braceDepthAt(body, open, open + 1 + method.index) === 1);
  if (methods.length !== 1) return false;
  const [, args, url, options] = methods[0];
  const [postUrl, payload, headers, signal, priority] = args.split(",");
  const entries = options.split(",").map(entry => entry.split(":"));
  const fields = new Map(entries);
  return url === postUrl && fields.size === entries.length && fields.get("body") === payload &&
    fields.get("headers") === headers && fields.get("signal") === signal && fields.get("responsePriority") === priority;
}

function requestClient(module, patched) {
  const [, exportsParam, requireParam] = module.params;
  if (!requireParam || !module.body.includes('subscribe("fetch-response"') ||
      !module.body.includes('dispatchMessage("fetch",') ||
      !module.body.includes("this.pendingRequests.set(")) return null;
  const widened = patched ? escape(extensionRoute("URL")).replaceAll("URL", "\\2") : "";
  const guards = [...module.body.matchAll(new RegExp(
    `${sendRequestOpening}${widened}\\)return this\\.fetchJson\\(\\2,`, "g",
  ))];
  const classes = [...module.body.matchAll(new RegExp(`\\bclass (${ID})\\{`, "g"))];
  if (guards.length !== 1 || classes.length !== 1) return null;
  const [guard] = guards, [clientClass] = classes;
  const open = clientClass.index + clientClass[0].length - 1;
  const close = findMatchingBrace(module.body, open);
  if (guard.index <= open || guard.index >= close ||
      braceDepthAt(module.body, open, guard.index) !== 1 ||
      !hasPostContract(module.body, open, close) ||
      !module.body.slice(open, close).includes("static getInstance(")) return null;
  const client = clientClass[1];
  // The module's export call opens its body in 26.1201 and closes it in
  // 26.1204; either way it must be the single top-level export call.
  const exportCall = `${requireParam}.d(${exportsParam},{`;
  const exportCalls = [];
  for (let at = module.body.indexOf(exportCall); at >= 0; at = module.body.indexOf(exportCall, at + 1)) {
    if (braceDepthAt(module.body, 0, at) === 1) exportCalls.push(at);
  }
  if (exportCalls.length !== 1 || !new RegExp(
    `[,{]${ID}:\\(\\)=>${escape(client)}(?=[,}])`,
  ).test(module.body)) return null;
  return { module, guard, client, exportOpening: exportCall, exportAt: exportCalls[0] };
}

function requestSource(client) {
  return `async function codexDesktopLinuxRawRequest(route,params,select,signal,source,responsePriority){` +
    `let body=(await ${client}.getInstance().post(\`vscode://codex/\${route}\`,JSON.stringify(params),void 0,signal,responsePriority)).body;return select?select(body):body}` +
    `async function ${REQUEST_EXPORT}(...args){let[route,options]=args,` +
    `{params:params,select:select,signal:signal,source:source,responsePriority:responsePriority}=options??{};` +
    `return codexDesktopLinuxRawRequest(route,params,select,signal,source,responsePriority)}`;
}

function verifyRspackIpcRequest(source, moduleId) {
  const modules = rspackModules(source).filter(module => module.id === moduleId);
  if (modules.length !== 1) return false;
  const match = requestClient(modules[0], true);
  return match != null && match.module.body.endsWith(requestSource(match.client) + "}");
}

// The current renderer sends its normal HTTP requests through fetchJson.
// Its dictation request still uses the Electron message transport and
// correlates replies, aborts and failures on the same request ID. Reuse
// that transport for the existing Desktop host extension routes.
function adaptRspackIpcRequest(source, assetName) {
  if (!source.includes('"/codex/dictation-stream-connect-info"') ||
      !source.includes('dispatchMessage("cancel-fetch"')) return null;
  const candidates = rspackModules(source).map(module => requestClient(module, false)).filter(Boolean);
  if (candidates.length !== 1) return null;
  const { module, guard, client, exportOpening, exportAt } = candidates[0];
  if (module.body.includes(REQUEST_EXPORT)) return null;
  const [, , url] = guard;
  const ipcGuard = guard[0].replace(`!==${url})`,
    () => `!==${url}${extensionRoute(url)})`);
  const exported = module.body.slice(0, exportAt + exportOpening.length) +
    `${REQUEST_EXPORT}:()=>${REQUEST_EXPORT},` + module.body.slice(exportAt + exportOpening.length);
  const body = exported.replace(guard[0], () => ipcGuard);
  const patched = source.slice(0, module.start) + body.slice(0, -1) + ";" + requestSource(client) + "}" + source.slice(module.end);
  validateChunkSyntax(patched, assetName);
  return { source: patched, moduleId: module.id, exportName: REQUEST_EXPORT };
}

module.exports = { adaptRspackIpcRequest, verifyRspackIpcRequest, REQUEST_EXPORT };
