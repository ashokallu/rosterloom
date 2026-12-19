"use strict";

// Main-decoder hook for the Desktop task list. ACP owns its existing route;
// this hook gets first refusal only for a tool claimed by the installed
// task-list ingress (globalThis.__codexLinuxLiveTaskListIngressV1). Without
// that global the hook is inert (handle returns null) and upstream routing
// is unchanged. The hook never invents a policy witness; the ingress
// enforces origin authority (feature enablement + authenticated origin).
const fs = require("node:fs");
const path = require("node:path");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const ID = "[A-Za-z_$][\\w$]*";
const markers = Object.freeze({ request: "codexLinuxTaskListCoreRequestV1",
  notification: "codexLinuxTaskListCoreNotificationV1", response: "codexLinuxTaskListCoreResponseV1" });
const count = (source, value) => source.split(value).length - 1;
const all = (source, expression) => [...source.matchAll(expression)];

function requestHook(request) {
  return `/*${markers.request}*/let codexTaskIngress=globalThis.__codexLinuxLiveTaskListIngressV1,` +
    `codexTaskWork=codexTaskIngress?.handle(this,${request})??null;` +
    `if(codexTaskWork!==null){let codexTaskTransport=this.connection;Promise.resolve(codexTaskWork).then(` +
    `result=>codexTaskIngress.sendResponse(this,${request},result,codexTaskTransport),` +
    `()=>codexTaskIngress.sendResponse(this,${request},{success:!1,contentItems:[{type:"inputText",` +
    `text:JSON.stringify({ok:!1,code:"request_unavailable",delivery:"unknown"})}]},codexTaskTransport)).catch(()=>{});` +
    `return{routeKind:\`server_request_internal\`,method:${request}.method}}`;
}
function notificationHook(notification) {
  return `/*${markers.notification}*/(()=>{let ingress=globalThis.__codexLinuxLiveTaskListIngressV1;` +
    `try{ingress?.observe(this,${notification})}catch{try{ingress?.invalidate(this)}catch{}}})()`;
}
function responseHook(response) {
  return `/*${markers.response}*/if(globalThis.__codexLinuxLiveTaskListIngressV1?.allowResponse(this,${response})===!1)return;`;
}

const OBSERVE_SERVER_REQUEST_ARGS = `(?:,[^()]*?(?:\\([^()]*\\)[^()]*?)*)?`;

function applyCoreHookSource(source) {
  const requestObservations = all(source, new RegExp(`this\\.requestUserInputAutoResolution\\.observeServerRequest\\((${ID})${OBSERVE_SERVER_REQUEST_ARGS}\\)`, "g"));
  const notifications = all(source, new RegExp(`this\\.requestUserInputAutoResolution\\.observeServerNotification\\((${ID})\\)`, "g"));
  const responses = all(source, new RegExp(`async handleClientResponse\\((${ID})(?:,${ID}){1,2}\\)\\{`, "g"));
  if (requestObservations.length !== 1 || notifications.length !== 1 || responses.length !== 1) {
    if (Object.values(markers).some(marker => source.includes(`/*${marker}*/`))) throw Error("incomplete task-list core hook");
    return source;
  }
  const request = requestObservations[0][1], notification = notifications[0][1], response = responses[0][1];
  const responseOpen = responses[0].index + responses[0][0].length - 1;
  const responseEnd = findMatchingBrace(source, responseOpen);
  if (responseEnd < responseOpen || !source.slice(responseOpen, responseEnd).includes(`this.userVerification.remove(${response}.id)`))
    return source;
  const hook = requestHook(request), notify = notificationHook(notification), guard = responseHook(response);
  const present = Object.values(markers).map(marker => count(source, `/*${marker}*/`));
  if (present.some(Boolean)) {
    const requestTail = source.slice(requestObservations[0].index + requestObservations[0][0].length);
    const requestBound = requestTail.startsWith(`;${hook}for(`) ||
      requestTail.startsWith(`;observePlanApproval(this,${request});${hook}let codexAcpCoreWork=coreIngress(this,${request},`) ||
      requestTail.startsWith(`;codexAcpUtilityRelay.observe(this,${request},"request");${hook}let codexAcpCoreWork=coreIngress(this,${request},`);
    const intact = present.every(value => value === 1) && count(source, hook) === 1 &&
      requestBound &&
      source.includes(`(${notify},${notifications[0][0]})`) && source.includes(responses[0][0] + guard);
    if (!intact) throw Error("incomplete task-list core hook");
    return source;
  }
  if (["codexTaskIngress", "codexTaskWork", "codexTaskTransport"].some(name => source.includes(name))) return source;

  const acp = all(source, new RegExp(`let codexAcpCoreWork=coreIngress\\(this,(${ID}),`, "g"));
  const ordinary = all(source, new RegExp(`this\\.requestUserInputAutoResolution\\.observeServerRequest\\((${ID})${OBSERVE_SERVER_REQUEST_ARGS}\\);for\\(let\\{methods:(${ID}),handler:(${ID})\\}of this\\.internalServerRequestHandlers\\)`, "g"));
  const rspack = all(source, new RegExp(`for\\(let\\{methods:(${ID}),handler:(${ID})\\}of\\(([^;]{0,2000}?this\\.requestUserInputAutoResolution\\.observeServerRequest\\((${ID})${OBSERVE_SERVER_REQUEST_ARGS}\\),)this\\.internalServerRequestHandlers\\)\\)`, "g"));
  if (acp.length + ordinary.length + rspack.length !== 1 ||
      (acp[0]?.[1] ?? ordinary[0]?.[1] ?? rspack[0]?.[4]) !== request) return source;
  let next;
  if (acp.length) next = source.replace(acp[0][0], hook + acp[0][0]);
  else if (ordinary.length) next = source.replace(ordinary[0][0], ordinary[0][0].replace(";for(", `;${hook}for(`));
  else {
    const match = rspack[0];
    next = source.replace(match[0], `${match[3].slice(0, -1)};${hook}` +
      `for(let{methods:${match[1]},handler:${match[2]}}of this.internalServerRequestHandlers)`);
  }
  return next.replace(notifications[0][0], `(${notify},${notifications[0][0]})`)
    .replace(responses[0][0], responses[0][0] + guard);
}

function applyCoreHook(extractedDir) {
  const dir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(dir)) return { matched: 0, changed: 0, reason: "main assets absent" };
  const matches = fs.readdirSync(dir).filter(name => /^[\w-]+\.js$/.test(name))
    .map(name => ({ name, source: fs.readFileSync(path.join(dir, name), "utf8") }))
    .filter(({ source }) => source.includes("this.requestUserInputAutoResolution.observeServerRequest("));
  if (matches.length !== 1) return { matched: matches.length, changed: 0, reason: "core ingress asset not unique" };
  const { name, source } = matches[0];
  const already = Object.values(markers).some(marker => source.includes(`/*${marker}*/`));
  let patched;
  try { patched = applyCoreHookSource(source); }
  catch (error) { return { matched: 1, changed: 0, reason: error.message }; }
  if (patched === source) return { matched: 1, changed: 0, reason: already ? null : "core ingress anchor not unique" };
  fs.writeFileSync(path.join(dir, name), patched);
  return { matched: 1, changed: 1 };
}

const descriptors = [{
  id: "live-task-list-core-hook",
  phase: "extracted-app:post-webview",
  order: 20772,
  ciPolicy: "optional",
  skipDescription: "live task list main-decoder hook",
  apply: applyCoreHook,
  status: result => ({ status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? null }),
}];

module.exports = { applyCoreHookSource, applyCoreHook, markers, descriptors };
