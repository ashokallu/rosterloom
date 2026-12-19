"use strict";

// Main-process half of the Linux host request bridge.
//
// The signed main process no longer routes renderer requests through a fetch
// message handler. Renderer messages still arrive on the one trusted IPC entry
// and reach the window message handler, whose class owns the chunked message
// sender used to answer a view. This module adds one dedicated message case to
// that handler and one dispatcher that answers only registered local routes.
// Upstream messages, the authenticated HTTP path and the trusted-event check
// stay exactly as signed.

const { findMatchingBrace } = require("./minified-js.js");

const HOST_BRIDGE_MARKER = "/*codexLinuxHostBridgeV1*/";
const HOST_ROUTES_GLOBAL = "__codexLinuxHostRoutesV1";
const HOST_REQUEST_TYPE = "codex-linux-host-request";
const HOST_RESPONSE_TYPE = "codex-linux-host-response";
const ROUTE_PREFIX = "vscode://codex/";

const ID = "[A-Za-z_$][\\w$]*";
// Opt-in features own private view messages as complete marked cases at the
// head of the same switch. Each case body must end at its own `break;` and may
// not contain another case, so an upstream case there still reads as drift.
const LINUX_ROUTE_CASES =
  '(?:\\/\\*codex-linux-[a-z-]+-route\\*\\/case"codex-linux-[a-z-]+":(?:(?!case"|\\/\\*codex-linux-)[^\\n]){0,4000}?break;)*';
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const count = (source, needle) => source.split(needle).length - 1;

// Appended verbatim to the main chunk. It resolves the route from the request
// URL, refuses every unregistered route and every malformed request id, and
// always answers through the owner's view message sender.
function hostBridgeSource(sender = "chunkedMessageSender") {
  return `async function codexLinuxHostBridge(owner,webContents,message){` +
    `var requestId=message==null?null:message.requestId;` +
    `function reply(payload){try{owner.${sender}.sendInlineMessageForView(webContents,` +
    `Object.assign({type:${JSON.stringify(HOST_RESPONSE_TYPE)},requestId:requestId},payload));}catch(sendError){}}` +
    `if(typeof requestId!=="string"||requestId.length===0||requestId.length>128)return;` +
    `var url=message.url,prefix=${JSON.stringify(ROUTE_PREFIX)};` +
    `if(typeof url!=="string"||!url.startsWith(prefix)){reply({responseType:"error",status:400,error:"invalid codex-linux host request"});return;}` +
    `var route=url.slice(prefix.length),routes=globalThis.${HOST_ROUTES_GLOBAL};` +
    `var entry=typeof routes==="object"&&routes!==null&&Object.prototype.hasOwnProperty.call(routes,route)?routes[route]:null;` +
    `if(entry==null||typeof globalThis[entry.global]!=="function"){reply({responseType:"error",status:404,error:"unknown codex-linux host route"});return;}` +
    `var params;` +
    `try{var body=message.body;params=typeof body==="string"&&body.length?JSON.parse(body):body==null?{}:body;}` +
    `catch(parseError){reply({responseType:"error",status:400,error:"invalid codex-linux host request body"});return;}` +
    `try{var result=await globalThis[entry.global](entry.action,params,owner,webContents);` +
    `reply({responseType:"success",status:200,headers:{"content-type":"application/json"},bodyJsonString:JSON.stringify(result==null?null:result)});}` +
    `catch(error){reply({responseType:"error",status:500,error:error instanceof Error?error.message:String(error)});}}`;
}

// One registration statement per feature. The dispatcher reads the registry at
// request time, so features register independently and in any order.
function hostRouteRegistrationSource(routes) {
  return `\n;Object.assign(globalThis.${HOST_ROUTES_GLOBAL}||(globalThis.${HOST_ROUTES_GLOBAL}={}),${JSON.stringify(routes)});`;
}

function hostBridgeCaseSource({ webContents, message }) {
  return `case${JSON.stringify(HOST_REQUEST_TYPE)}:${HOST_BRIDGE_MARKER}await codexLinuxHostBridge(this,${webContents},${message});break;`;
}

// The window message handler is the class method that switches on the message
// type for a web contents. Its class must own the global state and either the
// chunked message sender or window manager, so the reply path is the signed one.
function findHostBridgeClause(source) {
  const matches = [...source.matchAll(new RegExp(
    `async handleMessage\\((${ID}),(${ID})\\)\\{switch\\(\\2\\.type\\)\\{${LINUX_ROUTE_CASES}` +
    `(?:case${escape(JSON.stringify(HOST_REQUEST_TYPE))}:${escape(HOST_BRIDGE_MARKER)}` +
    `await codexLinuxHostBridge\\(this,\\1,\\2\\);break;)?case"log-message":`, "g"))];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const owners = [...source.slice(0, match.index)
    .matchAll(/class [A-Za-z_$][\w$]*(?: extends [A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)?\{/g)]
    .map((owner) => owner.index + owner[0].length - 1)
    .map((open) => {
      const close = findMatchingBrace(source, open);
      if (close <= match.index) return null;
      const fields = source.slice(open, Math.min(open + 2000, close)).split(/[(=]/, 1)[0];
      if (!fields.includes("globalState;")) return null;
      const sender = fields.includes("chunkedMessageSender;") ||
          source.slice(open, Math.min(open + 5000, close)).includes("this.chunkedMessageSender.sendInlineMessageForView(")
        ? "chunkedMessageSender"
        : fields.includes("windowManager;") ? "windowManager" : null;
      return sender == null ? null : { open, sender };
    })
    .filter(Boolean);
  if (owners.length !== 1) return null;
  return { index: match.index + match[0].indexOf('case"log-message":'), webContents: match[1], message: match[2], sender: owners[0].sender };
}

// Returns the patched chunk, the unchanged chunk when the bridge is already
// complete, or null when the signed handler cannot be proved.
function applyHostBridge(source) {
  const markerCount = count(source, HOST_BRIDGE_MARKER);
  if (markerCount !== 0) {
    const clause = findHostBridgeClause(source);
    const bridge = clause == null ? null : hostBridgeSource(clause.sender);
    const complete = markerCount === 1 && bridge != null && count(source, bridge) === 1 &&
      source.includes(hostBridgeCaseSource(clause));
    return complete ? source : null;
  }
  if (source.includes("codexLinuxHostBridge") || source.includes(HOST_ROUTES_GLOBAL)) return null;
  const clause = findHostBridgeClause(source);
  if (clause == null) return null;
  const bridge = hostBridgeSource(clause.sender);
  return source.slice(0, clause.index) + hostBridgeCaseSource(clause) + source.slice(clause.index) + "\n" + bridge;
}

module.exports = {
  HOST_BRIDGE_MARKER,
  HOST_REQUEST_TYPE,
  HOST_RESPONSE_TYPE,
  HOST_ROUTES_GLOBAL,
  LINUX_ROUTE_CASES,
  ROUTE_PREFIX,
  applyHostBridge,
  findHostBridgeClause,
  hostBridgeCaseSource,
  hostBridgeSource,
  hostRouteRegistrationSource,
};
