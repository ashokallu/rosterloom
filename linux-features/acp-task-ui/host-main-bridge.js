"use strict";
// This module also supplies the installed runtime's load witness. Only the
// source patching path may load the build-only telemetry module.
function recordStrategy(group, strategy) {
  return require("../../scripts/patches/strategy-telemetry.js").recordStrategy(group, strategy);
}

// Main-bundle half of the ACP child-task host bridge.
//
// Two fail-closed splices against semantic anchors (no minified names, no
// hashes, no offsets):
//
//   1. A loader is appended to the end of the main bundle after a newline, so
//      the upstream source-map comment cannot swallow it. It lazily imports
//      the staged `host-runtime.mjs` from
//      `<appDir>/.codex-linux/features/acp-task-ui/` and memoizes the router.
//   2. ACP routes are registered on the shared Linux host request bridge in
//      the signed window message handler, which forwards the owning handler
//      to the router.
//
// Every handler answers with an error when the loader is absent, so a partial
// or drifted patch can never look like a working bridge.

const HOST_MARKER = "codexLinuxAcpHostBridgeV1";
const ROUTE_GLOBAL = "__codexLinuxAcpHostRouteV1";
const ROUTE_PREFIX = "linux-acp-child-task";
const FEATURE_DIR_ENV = "CODEX_LINUX_ACP_TASK_UI_FEATURE_DIR";
const STAGED_FEATURE_RELATIVE_DIR = ".codex-linux/features/acp-task-ui";
const RUNTIME_MODULE = "host-runtime.mjs";
const COUNCIL_DEFAULTS_MODULE = "host-council-defaults.mjs";
const COUNCIL_SETTINGS_MODULE = "host-council-settings.mjs";
const COUNCIL_VIEW_MODULE = "host-council-view.mjs";
const EVIDENCE_POLICY_MODULE = "host-evidence-policy.mjs";
const WORKSPACE_TRUST_MODULE = "host-workspace-trust.mjs";
const CONNECTION_SHAPE_MODULE = "connection-shape.js";

// Build-only, like the telemetry module above: the installed app does not ship it.
function applyHostBridge(source) {
  return require("../../scripts/patches/lib/rspack-host-bridge.js").applyHostBridge(source);
}
function registerHostRoutesSource(routes) {
  return require("../../scripts/patches/lib/rspack-host-bridge.js").hostRouteRegistrationSource(routes);
}

// Turn history is read through the app server owner instead of the router.
const TURN_HISTORY_GLOBAL = "__codexLinuxAcpTurnHistoryRouteV1";
// Checkout rebinding runs through the local app-server owner directly, never
// touching the ACP router, grants, or child sessions.
const REBIND_CHECKOUT_GLOBAL = "__codexLinuxAcpRebindCheckoutRouteV1";

// Bridge action -> host request route.
const ROUTES = Object.freeze({
  acpStartupStatus: `${ROUTE_PREFIX}-startup-status`,
  setAcpStartupEnabled: `${ROUTE_PREFIX}-startup-set-enabled`,
  recordCouncilStartupReady: `${ROUTE_PREFIX}-startup-council-ready`,
  eligibleAgents: `${ROUTE_PREFIX}-agents`,
  checkProjectlessAgentWithRefresh: `${ROUTE_PREFIX}-check-projectless-agent`,
  loadCouncilDefaults: `${ROUTE_PREFIX}-load-project-council`,
  projectCouncilPresence: `${ROUTE_PREFIX}-project-council-presence`,
  projectCouncilFavourite: `${ROUTE_PREFIX}-project-council-favourite`,
  refreshAgentModels: `${ROUTE_PREFIX}-refresh-models`,
  refreshAgentAuth: `${ROUTE_PREFIX}-recheck-login`,
  setAgentAuthAutomatic: `${ROUTE_PREFIX}-auth-automatic`,
  readAgentAuthStatus: `${ROUTE_PREFIX}-auth-status`,
  checkProviderUsage: `${ROUTE_PREFIX}-provider-usage-check`,
  openClaudeSignIn: `${ROUTE_PREFIX}-claude-sign-in`,
  checkClaudeSignIn: `${ROUTE_PREFIX}-claude-sign-in-check`,
  trustedHostRoutes: `${ROUTE_PREFIX}-trusted-host-routes`,
  commitOwnerDirectSend: `${ROUTE_PREFIX}-owner-direct-send`,
  send: `${ROUTE_PREFIX}-send`,
  startGrantedChild: `${ROUTE_PREFIX}-granted-start`,
  sendGrantedFollowUp: `${ROUTE_PREFIX}-granted-follow-up`,
  findNativeSessions: `${ROUTE_PREFIX}-native-sessions-find`,
  branchNativeSession: `${ROUTE_PREFIX}-native-sessions-branch`,
  inspectLinkedReplacement: `${ROUTE_PREFIX}-linked-replacement-inspect`,
  startLinkedReplacement: `${ROUTE_PREFIX}-linked-replacement`,
  closeFailedTurn: `${ROUTE_PREFIX}-close-failed-turn`,
  list: `${ROUTE_PREFIX}-list`,
  turnHistory: `${ROUTE_PREFIX}-turn-history`,
  read: `${ROUTE_PREFIX}-read`,
  previewReply: `${ROUTE_PREFIX}-preview-reply`,
  sessionSlashCommands: `${ROUTE_PREFIX}-slash-commands`,
  cancel: `${ROUTE_PREFIX}-cancel`,
  reconcileSession: `${ROUTE_PREFIX}-reconcile-session`,
  interruptTurn: `${ROUTE_PREFIX}-interrupt-turn`,
  readQueuedFollowUpText: `${ROUTE_PREFIX}-queued-follow-up-read`,
  editQueuedFollowUp: `${ROUTE_PREFIX}-queued-follow-up-edit`,
  deleteQueuedFollowUp: `${ROUTE_PREFIX}-queued-follow-up-delete`,
  validateFolder: `${ROUTE_PREFIX}-folder-validate`,
  chooseFolder: `${ROUTE_PREFIX}-folder-choose`,
  rebindCheckout: `${ROUTE_PREFIX}-rebind-checkout`,
  prepareGrant: `${ROUTE_PREFIX}-grant-prepare`,
  abortGrant: `${ROUTE_PREFIX}-grant-abort`,
  grantCommit: `${ROUTE_PREFIX}-grant-commit`,
  revokeGrant: `${ROUTE_PREFIX}-grant-revoke`,
  readPlanAutoApproval: `${ROUTE_PREFIX}-plan-auto-approval-read`,
  readModelWaitPreferences: `${ROUTE_PREFIX}-model-wait-preferences-read`,
  setModelWaitPreference: `${ROUTE_PREFIX}-model-wait-preference-set`,
  readAutoCompactPreferences: `${ROUTE_PREFIX}-auto-compact-preferences-read`,
  setAutoCompactPreference: `${ROUTE_PREFIX}-auto-compact-preference-set`,
  readAcpCouncilLayout: `${ROUTE_PREFIX}-council-layout-read`,
  writeAcpCouncilLayout: `${ROUTE_PREFIX}-council-layout-write`,
  readCouncilProductionMode: `${ROUTE_PREFIX}-council-production-mode-read`,
  setCouncilProductionMode: `${ROUTE_PREFIX}-council-production-mode-set`,
  readContextOccupancy: `${ROUTE_PREFIX}-context-occupancy-read`,
  setPlanAutoApproval: `${ROUTE_PREFIX}-plan-auto-approval-set`,
  disablePlanAutoApproval: `${ROUTE_PREFIX}-plan-auto-approval-disable`,
  readAutopilotMode: `${ROUTE_PREFIX}-autopilot-read`,
  setAutopilotMode: `${ROUTE_PREFIX}-autopilot-set`,
  readTaskAttentionAlerts: `${ROUTE_PREFIX}-task-attention-alerts-read`,
  setTaskAttentionAlerts: `${ROUTE_PREFIX}-task-attention-alerts-set`,
  readTaskCouncil: `${ROUTE_PREFIX}-task-council-read`,
  revokeTaskCouncil: `${ROUTE_PREFIX}-task-council-revoke`,
  readCouncilActivityView: `${ROUTE_PREFIX}-council-activity-view-read`,
  subscribeCouncilActivityAuthzInvalidation: `${ROUTE_PREFIX}-council-activity-authz-subscribe`,
  inspectWorkflowReadiness: `${ROUTE_PREFIX}-readiness-inspect`,
  codexHostDiagnosticsGrant: `${ROUTE_PREFIX}-codex-host-diagnostics-grant`,
  codexHostDiagnostics: `${ROUTE_PREFIX}-codex-host-diagnostics`,
  codexHostDiagnosticsRevoke: `${ROUTE_PREFIX}-codex-host-diagnostics-revoke`,
  codexGrant: `${ROUTE_PREFIX}-codex-grant`,
  codexGrantChanges: `${ROUTE_PREFIX}-codex-grant-changes`,
  codexProviderUsage: `${ROUTE_PREFIX}-codex-provider-usage`,
  codexRefreshAgentModels: `${ROUTE_PREFIX}-codex-refresh-models`,
  codexStartupStatus: `${ROUTE_PREFIX}-codex-startup-status`,
  codexCheckFailedTurns: `${ROUTE_PREFIX}-codex-check-failed-turns`,
  codexList: `${ROUTE_PREFIX}-codex-list`,
  codexRead: `${ROUTE_PREFIX}-codex-read`,
  codexContextOccupancy: `${ROUTE_PREFIX}-codex-context-occupancy`,
  codexPeek: `${ROUTE_PREFIX}-codex-peek`,
  codexSend: `${ROUTE_PREFIX}-codex-send`,
  codexPrepareTransfer: `${ROUTE_PREFIX}-codex-transfer-prepare`,
  codexDispatchTransfer: `${ROUTE_PREFIX}-codex-transfer-dispatch`,
  codexReadTransfer: `${ROUTE_PREFIX}-codex-transfer-read`,
  codexSettleTransfer: `${ROUTE_PREFIX}-codex-transfer-settle`,
  codexCancel: `${ROUTE_PREFIX}-codex-cancel`,
  codexManageQueued: `${ROUTE_PREFIX}-codex-queued-manage`,
  codexAutopilot: `${ROUTE_PREFIX}-codex-autopilot`,
});

function countOccurrences(source, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function warn(message) {
  console.warn(`WARN: ${message} - skipping ACP child-task host bridge patch`);
}

// Serialized into the trusted main bootstrap before any feature import. This
// witnesses supplied module bytes; residual main-process assumptions are named.
function createLoadWitness(moduleApi, featureDirectory) {
  const fs = require("node:fs"), path = require("node:path"), url = require("node:url"), crypto = require("node:crypto");
  const nativeText = Function.prototype.toString, createHash = crypto.createHash;
  const generation = crypto.randomUUID(), receipts = new Map(), canaries = new Map();
  const trustAssumptions = Object.freeze(["trusted-main-assumed:pre-captured-registration",
    "trusted-main-assumed:compile-monkeypatch", "trusted-main-assumed:intrinsics"]);
  let root = null, poisoned = null, observer = null, observerAlive = false, epoch = 0, certificate = null;
  let probePending = null, probes = 0;
  let handlePrototype = null, deregister = null, deregisterDescriptor = null, mediatedDeregister = null;
  const preloaded = new Set();
  const digest = value => createHash("sha256").update(value).digest("hex");
  const original = moduleApi.registerHooks, descriptor = Object.getOwnPropertyDescriptor(moduleApi, "registerHooks");
  try { root = fs.realpathSync(featureDirectory); if (root !== featureDirectory) poisoned = "feature_path_redirected"; }
  catch { poisoned = "feature_path_unavailable"; }
  if (root) for (const file of Object.keys(require.cache)) if (file.startsWith(root + path.sep)) preloaded.add(file);
  function bytes(value) {
    if (typeof value === "string") return Buffer.from(value);
    if (value instanceof ArrayBuffer) return Buffer.from(value.slice(0));
    if (ArrayBuffer.isView(value)) return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    throw Error("source_not_supplied");
  }
  function load(resource, context, nextLoad) {
    const result = nextLoad(resource, context);
    let file = null, canary = canaries.get(resource);
    try {
      if (!canary && resource.startsWith("file:")) {
        const parsed = new URL(resource), candidate = url.fileURLToPath(parsed);
        if (root && (candidate === root || candidate.startsWith(root + path.sep))) {
          file = candidate;
          if (parsed.search || parsed.hash || fs.realpathSync(candidate) !== candidate) throw Error("protected_module_redirected");
        }
      }
      if (!file && !canary) return result;
      if (file && preloaded.has(file)) throw Error("protected_module_cached_before_bootstrap");
      // Synchronous require() can leave .js format unspecified. The reference
      // ingress is explicitly a CommonJS module in this execution partition;
      // supply that format to Node rather than asserting an inferred format.
      const format = result.format ?? (file === path.join(root, "host-native-origin.js") ? "commonjs" : null);
      if (!["module", "commonjs", "json"].includes(format)) throw Error("unsupported_source_format");
      const supplied = bytes(result.source), receipt = Object.freeze({ path: file, sha256: digest(supplied),
        format, generation, epoch });
      if (canary) canary.receipt = receipt;
      else if (receipts.has(file)) {
        const prior = receipts.get(file);
        // ESM can load a view of a previously witnessed CJS cache entry. Keep
        // the first receipt only when the supplied bytes and format agree.
        if (format !== "commonjs" || prior.format !== format || prior.sha256 !== receipt.sha256)
          throw Error("ambiguous_module_receipt");
      }
      else receipts.set(file, receipt);
      // The observer is outermost. Own binary storage so inner hooks cannot
      // mutate the evaluated buffer after their load callback returns.
      return typeof result.source === "string" && result.format === format ? result :
        { ...result, format, source: typeof result.source === "string" ? result.source : supplied };
    } catch (error) { poisoned = error.message; return result; }
  }
  function installObserver() {
    observer = original.call(moduleApi, { load }); observerAlive = true;
    // Node returns non-extensible handles. Preserve their identity and mediate
    // the configurable prototype method, including foreign deregistration.
    const prototype = Object.getPrototypeOf(observer);
    if (handlePrototype && prototype !== handlePrototype) { poisoned = "hook_handle_type_changed"; return; }
    if (!handlePrototype) {
      handlePrototype = prototype; deregisterDescriptor = Object.getOwnPropertyDescriptor(prototype, "deregister");
      deregister = deregisterDescriptor?.value;
      mediatedDeregister = function (...args) {
        const result = deregister.apply(this, args); epoch++; certificate = null;
        if (this === observer) { observerAlive = false; poisoned = "observer_deregistered"; }
        return result;
      };
      try { Object.defineProperty(prototype, "deregister", { ...deregisterDescriptor, value: mediatedDeregister }); }
      catch { poisoned = "hook_handle_unobservable"; }
    }
  }
  function coordinator(hooks) {
    if (observerAlive) { deregister.call(observer); observerAlive = false; }
    let handle;
    try {
      handle = original.call(moduleApi, hooks);
      epoch++; certificate = null;
      return handle;
    } finally { installObserver(); }
  }
  function check() {
    if (poisoned) throw Error(poisoned);
    const current = Object.getOwnPropertyDescriptor(moduleApi, "registerHooks");
    if (moduleApi.registerHooks !== coordinator || current?.value !== coordinator ||
        current.writable !== descriptor.writable || current.configurable !== descriptor.configurable || current.enumerable !== descriptor.enumerable)
      throw Error("hook_coordinator_replaced");
    if (!observerAlive || !observer) throw Error("observer_deregistered");
    const handleDescriptor = Object.getOwnPropertyDescriptor(handlePrototype, "deregister");
    if (handleDescriptor?.value !== mediatedDeregister || handleDescriptor.writable !== deregisterDescriptor.writable ||
        handleDescriptor.configurable !== deregisterDescriptor.configurable || handleDescriptor.enumerable !== deregisterDescriptor.enumerable)
      throw Error("hook_deregister_replaced");
    // Upstream telemetry replaces the ambient toString after this bootstrap.
    // Reflection uses our private original capture, so it cannot mask ingress
    // replacements; requiring the unused ambient slot to match breaks loading.
    if (crypto.createHash !== createHash)
      throw Error("bootstrap_intrinsic_changed");
  }
  try {
    if (typeof original !== "function" || !descriptor) throw Error("register_hooks_absent");
    Object.defineProperty(moduleApi, "registerHooks", { ...descriptor, value: coordinator });
    moduleApi.syncBuiltinESMExports?.(); installObserver();
  } catch (error) { poisoned = error.message; }
  async function probe() {
    check();
    if (certificate?.epoch === epoch) return certificate;
    if (probePending) return probePending;
    probePending = (async () => {
      check(); if (++probes > 128) throw Error("loading_canary_limit");
      const marker = "muse-loading-canary-" + generation + "-" + probes;
      const resource = "data:text/javascript," + encodeURIComponent("export default " + JSON.stringify("original-" + marker));
      const transformed = "export default " + JSON.stringify(marker), expected = digest(Buffer.from(transformed));
      const canary = {}; canaries.set(resource, canary);
      let handle;
      try {
        handle = coordinator({ load(candidate, context, nextLoad) {
          return candidate === resource ? { format: "module", source: transformed, shortCircuit: true } : nextLoad(candidate, context);
        } });
        const probeEpoch = epoch;
        const evaluated = await import(resource);
        check();
        if (epoch !== probeEpoch || evaluated.default !== marker || canary.receipt?.sha256 !== expected) throw Error("observer_not_outermost");
      } finally { try { handle?.deregister(); } finally { canaries.delete(resource); } }
      check();
      certificate = Object.freeze({ epoch, sha256: expected, generation, probe: probes, verified: true });
      return certificate;
    })();
    try { return await probePending; } catch (error) { poisoned = error.message; throw error; }
    finally { probePending = null; }
  }
  return Object.freeze({ generation, featureDir: root, trustAssumptions,
    check, probe, functionText: fn => nativeText.call(fn),
    of: file => receipts.get(file) ?? null,
    snapshot: () => Object.freeze({ state: poisoned ? "unavailable" : "proven", reason: poisoned,
      generation, epoch, certificate, receipts: [...receipts.values()], trustAssumptions }) });
}

// Appended verbatim to the main bundle. Plain ES5-compatible source: it is
// spliced into an already-bundled file, so nothing transforms it.
// Serialized into the Electron main process. Only display allowlisted
// counters and provider categories. Shutdown errors can contain prompts.
async function resolveDesktopQuit(app, dialog, router) {
  let restore = false;
  let inFlight = null;
  while (true) {
    let timer, result;
    try {
      // Reuse a slow shutdown on retry. A timeout never authorizes exit.
      inFlight ??= Promise.resolve().then(() => router.shutdown({ deadlineMs: 45000 }));
      result = await Promise.race([inFlight, new Promise(resolve => {
        timer = setTimeout(() => resolve({ timedOut: true }), 50000);
      })]);
      if (!result?.timedOut) inFlight = null;
    } catch {
      inFlight = null;
    } finally { clearTimeout(timer); }
    const detached = router.supervised === true && result?.detached === true &&
      result.durable === true && typeof result.generationId === "string" && result.generationId.length > 0;
    if (result?.confirmedEmpty === true || result?.confirmedDrainedWithHostHolds === true || detached)
      return restore ? "restore" : "quit";

    const reasons = [];
    if (result?.timedOut) reasons.push("Cleanup is still running.");
    if (result?.outputDurable === false) reasons.push("Agent output has not been saved.");
    if (result?.queueRetirementUnconfirmed) reasons.push("Queued follow-ups still need reconciliation.");
    if (result?.hostGroupsEmpty === false) reasons.push("Trusted host processes may still be running.");
    if (result?.cacheSettled === false) reasons.push("Readiness checks are still running.");
    for (const [key, label] of Object.entries({ pendingChildren: "Sessions", pendingStarts: "Starts",
      pendingOperations: "Operations", pendingDiagnostics: "Diagnostics", hostHoldCount: "Host holds" })) {
      if (Number.isSafeInteger(result?.[key]) && result[key] > 0) reasons.push(label + " " + result[key] + ".");
    }
    const providers = ["mcode","qwen-code","claude","codex","opencode","agy","grok","mimo","deepseek","pi","muse","vibe"];
    if (Array.isArray(result?.unconfirmedAdapters) && result.unconfirmedAdapters.length) {
      const names = providers.filter(name => result.unconfirmedAdapters.includes(name));
      reasons.push("Adapters awaiting cleanup " + (names.join(", ") || result.unconfirmedAdapters.length) + ".");
    }
    for (const name of ["openCode","grok","pi","muse","claude","codex","agy","native","mimo"]) {
      const rows = result?.runtimeCleanup?.[name];
      if (Array.isArray(rows) && rows.some(row => row?.confirmedEmpty !== true))
        reasons.push(name + " runtime cleanup is incomplete.");
    }
    if (!reasons.length) reasons.push("The ACP host could not confirm safe shutdown.");
    const detail = reasons.join(" ");
    console.error("ACP Desktop quit held for exact child cleanup: " + detail);
    if (!dialog?.showMessageBox) return "held";
    const choice = await dialog.showMessageBox({
      type: "warning", title: "Rosterloom", message: "Agent cleanup is incomplete",
      detail: detail + "\n\nNew ACP requests are paused. Retry to quit safely or finish cleanup and return to Desktop. Closed sessions will stay closed.",
      buttons: ["Retry Quit", "Recover ACP and Stay", "Keep Paused", "Force Quit…"],
      defaultId: 1, cancelId: 2, noLink: true,
    });
    if (choice.response === 0 || choice.response === 1) {
      restore = choice.response === 1;
      continue;
    }
    if (choice.response === 3) {
      const confirmation = await dialog.showMessageBox({
        type: "warning", title: "Rosterloom", message: "Force Quit Rosterloom?",
        detail: "Unsaved work may be lost. Agent processes may continue writing files. Check their status before retrying any work.",
        buttons: ["Cancel", "Force Quit"], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (confirmation.response === 1) { app.exit(1); return "forced"; }
      continue;
    }
    return "held";
  }
}

function hostLoaderSource() {
  return `
;globalThis.${ROUTE_GLOBAL}=(function ${HOST_MARKER}(){
var pending=null,activeHostRouter=null,storedActivityPending=null,storedCouncilViewPending=null;
var quitDrain=null,allowQuit=false,quitHookInstalled=false,quitHeld=false;
// This is process-local: every Desktop start requires a fresh opt-in.
// The app-wide bit stays the capability ceiling; the per-chat map scopes
// the chat panel switch. Runtime startup provides shared discovery without
// enabling any other chat. The legacy unscoped switch keeps its own default.
var acpStartupEnabled=false,acpStartupRevision=0,acpAutopilotGeneration=0,acpStartupPriorityKinds=[],acpStartupProjectRoot=null,acpStartupStartedAt=0,grantOperations=0,selectedTurns=new Set();
var acpDefaultEnabled=false,acpActiveChats=new Set();
var acpChatEnabled=new Map(),acpChatRevision=new Map(),acpChatOffCount=new Map();
var acpChatAvailabilityFile=null,acpCouncilLayout="classic",acpCouncilLayoutSource="default",acpCouncilLayoutFile=null;
var acpTaskAttentionAlertsFile=null;
try{
var nodePath=require("node:path"),nodeFs=require("node:fs");
var childStateRoot=process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT||nodePath.join(process.env.XDG_STATE_HOME||nodePath.join(process.env.HOME||"", ".local", "state"),"codex-desktop","acp-child-tasks");
acpChatAvailabilityFile=nodePath.join(childStateRoot,"acp-chat-availability.json");
acpCouncilLayoutFile=nodePath.join(childStateRoot,"acp-council-layout.json");
acpTaskAttentionAlertsFile=nodePath.join(childStateRoot,"acp-task-attention-alerts.json");
}catch(_){}
function loadAcpChatAvailability(){
try{
if(!acpChatAvailabilityFile||!require("node:fs").existsSync(acpChatAvailabilityFile))return;
var stored=JSON.parse(require("node:fs").readFileSync(acpChatAvailabilityFile,"utf8"));
if(!stored||typeof stored!=="object"||stored.version!==1||!stored.chats||typeof stored.chats!=="object"||Array.isArray(stored.chats))return;
for(var id of Object.keys(stored.chats)){if(!/^[A-Za-z0-9:._-]{1,256}$/.test(id))continue;var entry=stored.chats[id];if(!entry||typeof entry.enabled!=="boolean"||!Number.isSafeInteger(entry.revision)||entry.revision<0)continue;
if(acpChatEnabled.size>=4096)break;
acpChatEnabled.set(id,entry.enabled);acpChatRevision.set(id,entry.revision);}
}catch(_){}
}
function persistAcpChatAvailability(){
try{if(!acpChatAvailabilityFile)return false;var fs=require("node:fs"),path=require("node:path");var chats={};acpChatEnabled.forEach(function(enabled,key){chats[key]={enabled:enabled,revision:acpChatRevision.get(key)??0};});fs.mkdirSync(path.dirname(acpChatAvailabilityFile),{recursive:true,mode:0o700});var tmp=acpChatAvailabilityFile+".tmp-"+process.pid;fs.writeFileSync(tmp,JSON.stringify({version:1,chats:chats}),{mode:0o600});fs.renameSync(tmp,acpChatAvailabilityFile);return true;}catch(_){return false;}
}
loadAcpChatAvailability();
function loadAcpCouncilLayout(){
try{
if(!acpCouncilLayoutFile||!require("node:fs").existsSync(acpCouncilLayoutFile))return;
var stored=JSON.parse(require("node:fs").readFileSync(acpCouncilLayoutFile,"utf8"));
if(!stored||typeof stored!=="object"||Array.isArray(stored)||stored.version!==1)return;
if(stored.layout==="classic"||stored.layout==="ledger"){acpCouncilLayout=stored.layout;acpCouncilLayoutSource="file";}
}catch(_){}
}
function persistAcpCouncilLayout(layout){
try{if(!acpCouncilLayoutFile)return false;var fs=require("node:fs"),path=require("node:path");fs.mkdirSync(path.dirname(acpCouncilLayoutFile),{recursive:true,mode:0o700});var tmp=acpCouncilLayoutFile+".tmp-"+process.pid;fs.writeFileSync(tmp,JSON.stringify({version:1,layout:layout}),{mode:0o600});fs.renameSync(tmp,acpCouncilLayoutFile);return true;}catch(_){return false;}
}
loadAcpCouncilLayout();
function acpChatEffective(key){
if(!acpStartupEnabled)return false;
if(key==null)return true;
return acpDefaultEnabled?acpChatEnabled.get(key)!==false:acpActiveChats.has(key);
}
function acpChatGen(key){if(key===undefined)return acpAutopilotGeneration;return acpAutopilotGeneration+(acpChatOffCount.get(key)??0);}
function acpChatAvailabilitySnapshot(){
var chats={};var shown=0;
acpChatEnabled.forEach(function(enabled,key){if(shown>=4096)return;chats[key]={chatIntent:enabled,chatEnabled:acpChatEffective(key),chatRevision:acpChatRevision.get(key)??0};shown++;});
return chats;
}
function acpChatAvailabilityKey(key){return typeof key==="string"&&/^[A-Za-z0-9:._-]{1,256}$/.test(key)?key:null;}
function readTaskAttentionAlerts(){
if(!acpTaskAttentionAlertsFile)throw Error("Task attention alerts storage is unavailable");
try{
var stored=JSON.parse(nodeFs.readFileSync(acpTaskAttentionAlertsFile,"utf8"));
if(stored?.version!==1||!Array.isArray(stored.enabledTasks)||!stored.enabledTasks.every(acpChatAvailabilityKey))
throw Error("Task attention alerts storage is invalid");
var tasks=new Map(stored.enabledTasks.map(function(key){return [key,"standard"];}));
if(stored.shortTasks!==undefined){
if(!Array.isArray(stored.shortTasks)||!stored.shortTasks.every(function(key){return tasks.has(key);}))
throw Error("Task attention alerts storage is invalid");
for(var key of stored.shortTasks)tasks.set(key,"short");
}
return tasks;
}catch(error){if(error.code==="ENOENT")return new Map();throw error;}
}
globalThis.__codexLinuxAcpTaskAttentionAlertMode=function(conversationId){
try{
if(acpChatAvailabilityKey(conversationId)!==null&&acpChatEffective(conversationId))
return readTaskAttentionAlerts().get(conversationId)||"off";
}catch(_){}
return "off";
};
globalThis.__codexLinuxAcpTaskAttentionAlertsEnabled=function(conversationId){
return globalThis.__codexLinuxAcpTaskAttentionAlertMode(conversationId)!=="off";
};
var electronApp=null;
try{electronApp=require("electron").app;}catch(electronError){}
function stagedFeatureDir(){
var nodePath=require("node:path"),nodeFs=require("node:fs"),roots=[],relative=${JSON.stringify(
    STAGED_FEATURE_RELATIVE_DIR.split("/"),
  )};
var override=process.env.${FEATURE_DIR_ENV};
if(typeof override==="string"&&override.length>0)roots.push(override);
if(typeof process.resourcesPath==="string"&&process.resourcesPath.length>0)roots.push(nodePath.join.apply(nodePath,[nodePath.dirname(process.resourcesPath)].concat(relative)));
try{var electronApp=require("electron").app,appPath=electronApp&&typeof electronApp.getAppPath==="function"?electronApp.getAppPath():null;
if(typeof appPath==="string"&&appPath.length>0)roots.push(nodePath.join.apply(nodePath,[nodePath.dirname(nodePath.dirname(appPath))].concat(relative)));}catch(electronError){}
for(var index=0;index<roots.length;index++){try{if(nodeFs.existsSync(nodePath.join(roots[index],${JSON.stringify(
    RUNTIME_MODULE,
  )})))return roots[index];}catch(existsError){}}
return null;
}
var selectedFeatureDir=stagedFeatureDir();
// The Desktop registry hands out the public app-server client facade instead
// of the raw connection. Load the shared adapter so the turn-history route can
// project either shape onto the contract it needs. A missing adapter leaves
// the raw entry unchanged.
var stagedConnectionShape=null;
try{
var nodePath=require("node:path"),dir=stagedFeatureDir();
if(dir!==null){
var connectionShapeModule=require(nodePath.join(dir,${JSON.stringify(CONNECTION_SHAPE_MODULE)}));
if(connectionShapeModule&&typeof connectionShapeModule.adaptConnection==="function")stagedConnectionShape=connectionShapeModule;
}
}catch(connectionShapeError){}
globalThis.__codexLinuxAcpConnectionShapeV1=stagedConnectionShape;
var loadWitness=(${createLoadWitness.toString()})(require("node:module"),selectedFeatureDir);
function refuse(reason){return{available:false,reason:reason,route:function(action){if(action===${JSON.stringify(
    "eligibleAgents",
  )})return Promise.resolve({ok:true,json:{eligibleAgents:[],unavailable:reason}});return Promise.resolve({ok:false,error:reason});}};}
function describe(error){return error&&typeof error.message==="string"&&error.message.length>0?error.message:String(error);}
// The app-wide Council mode. The root is the host's own child task root, so a
// request can never point the mode at another folder, and the mode is not
// scoped to a chat. Enforce needs an explicit confirmation beside the mode.
async function councilProductionSettings(){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)return null;
var module=await import(nodeUrl.pathToFileURL(nodePath.join(dir,"host-council-settings.mjs")).href);
if(!module||typeof module.readCouncilProductionMode!=="function"||typeof module.setCouncilProductionMode!=="function")return null;
return module;
}
function councilModeRoot(){
return typeof childStateRoot==="string"&&childStateRoot!==""?childStateRoot:null;
}
async function readCouncilProductionMode(){
var rootDir=councilModeRoot();
if(rootDir===null)return{ok:false,error:"the Council mode is unavailable"};
try{
var module=await councilProductionSettings();
if(module===null)return{ok:false,error:"the Council mode is unavailable"};
return{ok:true,json:module.readCouncilProductionMode({rootDir:rootDir})};
}catch(error){
// An unexpected file error can carry a host path, so the surface gets a generic reason.
try{console.warn("the Council mode could not be read: " + describe(error));}catch(_){}
return{ok:false,error:"the Council mode could not be read"};
}
}
async function setCouncilProductionMode(params){
if(params===null||typeof params!=="object"||Array.isArray(params))return{ok:false,error:"the Council mode must be off, observe or enforce"};
if(params.rootDir!==undefined||params.path!==undefined||params.stateRoot!==undefined||params.childTaskRoot!==undefined)
return{ok:false,error:"the Council mode root is owned by the host"};
if(params.conversationId!==undefined||params.threadId!==undefined||params.childId!==undefined)
return{ok:false,error:"the Council mode is application-wide"};
var mode=params.mode;
if(mode!=="off"&&mode!=="observe"&&mode!=="enforce")return{ok:false,error:"the Council mode must be off, observe or enforce"};
var confirmEnforce=params.confirmEnforce===true;
if(mode==="enforce"&&confirmEnforce!==true)return{ok:false,error:"enforcement needs an explicit confirmation"};
var rootDir=councilModeRoot();
if(rootDir===null)return{ok:false,error:"the Council mode is unavailable"};
try{
var module=await councilProductionSettings();
if(module===null)return{ok:false,error:"the Council mode is unavailable"};
return{ok:true,json:module.setCouncilProductionMode({rootDir:rootDir,mode:mode,confirmEnforce:confirmEnforce})};
}catch(error){
// An unexpected file error can carry a host path, so the surface gets a generic reason.
try{console.warn("the Council mode could not be changed: " + describe(error));}catch(_){}
return{ok:false,error:"the Council mode could not be changed"};
}
}
async function loadCouncilDefaults(params){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)return{ok:false,error:"project council import is not staged in this runtime"};
try{
var module=await import(nodeUrl.pathToFileURL(nodePath.join(dir,${JSON.stringify(COUNCIL_DEFAULTS_MODULE)})).href);
if(!module||typeof module.loadProjectCouncilDefaults!=="function")return{ok:false,error:"project council import is not usable in this runtime"};
var council=await module.loadProjectCouncilDefaults(params??{});
return{ok:true,json:Object.assign({loaded:true},council)};
}catch(error){
var reason=describe(error).replace(/\s+/g," ").slice(0,1000);
console.warn("ACP project council was not loaded: "+reason);
return{ok:false,error:reason};
}}
async function projectCouncilPresence(params){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)return{ok:false,error:"project council status is unavailable"};
try{
var module=await import(nodeUrl.pathToFileURL(nodePath.join(dir,${JSON.stringify(COUNCIL_DEFAULTS_MODULE)})).href);
if(!module||typeof module.projectCouncilPresence!=="function")return{ok:false,error:"project council status is unavailable"};
return{ok:true,json:await module.projectCouncilPresence(params??{})};
}catch(error){return{ok:false,error:describe(error).replace(/\s+/g," ").slice(0,1000)};}
}
async function projectCouncilFavourite(params,owner){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)return{ok:false,error:"project favourite is unavailable"};
try{
var nodeFs=require("node:fs/promises"),root=params?.projectRoot,threadId=params?.conversationId;
if(typeof root!=="string"||!nodePath.isAbsolute(root)||root.length>4096||/[\\0\\r\\n]/.test(root))return{ok:false,error:"A local project is required"};
var canonical=await nodeFs.realpath(root);
if(canonical!==root)return{ok:false,error:"Use the project's canonical checkout path"};
if(threadId!=null){
if(typeof threadId!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(threadId))return{ok:false,error:"An exact local chat is required"};
var registry=owner?.appServerConnectionRegistry,registered=registry?.getMaybeConnection?.("local"),shape=globalThis.__codexLinuxAcpConnectionShapeV1;
var connection=shape&&registered&&typeof shape.adaptConnection==="function"?shape.adaptConnection(registered):registered;
if(!connection?.isLocalAppServerConnection?.()||connection.hostId!=="local"||!connection.connection||connection.disposed||typeof connection.readThread!=="function")return{ok:false,error:"The local chat project could not be verified"};
var transport=connection.connection,reply=await connection.readThread(threadId,{includeTurns:false}),thread=reply?.thread??reply;
if(thread?.id!==threadId||typeof thread.cwd!=="string"||!nodePath.isAbsolute(thread.cwd)||await nodeFs.realpath(thread.cwd)!==canonical||
registry.getMaybeConnection("local")!==registered||connection.connection!==transport||connection.disposed)return{ok:false,error:"The favourite project differs from the local chat checkout"};
}
if(params.preset!==undefined){
var electron=require("electron"),window=electron.BrowserWindow?.getFocusedWindow?.();
if(typeof electron.dialog?.showOpenDialog!=="function")return{ok:false,error:"The project folder picker is unavailable"};
var options={title:"Confirm the project for this Council favourite",defaultPath:canonical,properties:["openDirectory"]};
var pick=window?await electron.dialog.showOpenDialog(window,options):await electron.dialog.showOpenDialog(options);
if(pick?.canceled||!pick?.filePaths?.[0])return{ok:true,json:{canceled:true}};
if(await nodeFs.realpath(pick.filePaths[0])!==canonical)return{ok:false,error:"Choose the same project as the Council draft"};
}
var module=await import(nodeUrl.pathToFileURL(nodePath.join(dir,${JSON.stringify(COUNCIL_DEFAULTS_MODULE)})).href);
return{ok:true,json:await module.projectCouncilFavourite({projectRoot:canonical,preset:params.preset})};
}catch(error){return{ok:false,error:describe(error).replace(/\\s+/g," ").slice(0,1000)};}
}
// User-click folder picker for workspace/report selection. It only opens the
// native directory dialog and validates the picked folder through the owning
// validateFolder route; it never dispatches, grants, or writes a selection.
async function chooseFolder(params){
var nodePath=require("node:path");
if(params===null||typeof params!=="object"||Array.isArray(params))return{ok:false,error:"Choose a workspace or report folder"};
var kind=params.kind;
if(kind!=="workspace"&&kind!=="report")return{ok:false,error:"Choose a workspace or report folder"};
var conversationId=null;
if(params.conversationId!=null){if(typeof params.conversationId!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(params.conversationId))return{ok:false,error:"ACP chat scope is invalid"};conversationId=params.conversationId;}
var workspacePath=null;
if(params.workspace!=null){var workspace=params.workspace;if(typeof workspace!=="object"||Array.isArray(workspace))return{ok:false,error:"Workspace scope is invalid"};if(workspace.path!=null){if(typeof workspace.path!=="string"||workspace.path.length>4096||!nodePath.isAbsolute(workspace.path)||/[\\0\\r\\n]/.test(workspace.path))return{ok:false,error:"Workspace scope path is invalid"};workspacePath=workspace.path;}if(workspace.access!=null&&workspace.access!=="read-only"&&workspace.access!=="read-write")return{ok:false,error:"Workspace scope access is invalid"};}
var projectRoot=null;
if(params.projectRoot!=null){if(typeof params.projectRoot!=="string"||params.projectRoot.length>4096||!nodePath.isAbsolute(params.projectRoot)||/[\\0\\r\\n]/.test(params.projectRoot))return{ok:false,error:"ACP project checkout is invalid"};projectRoot=params.projectRoot;}
var defaultPath=null;
if(params.defaultPath!=null){if(typeof params.defaultPath!=="string"||params.defaultPath.length>4096||!nodePath.isAbsolute(params.defaultPath)||/[\\0\\r\\n]/.test(params.defaultPath))return{ok:false,error:"The starting folder is invalid"};defaultPath=params.defaultPath;}
var start=defaultPath||workspacePath||projectRoot;
var electron=null;
try{electron=require("electron");}catch(_){}
if(!electron||!electron.dialog||typeof electron.dialog.showOpenDialog!=="function")return{ok:false,error:"Folder picker is unavailable"};
var options={title:kind==="report"?"Choose report folder":"Choose workspace folder",properties:["openDirectory"]};
if(start!==null)options.defaultPath=start;
var parent=null;
try{var BrowserWindow=electron.BrowserWindow;if(BrowserWindow&&typeof BrowserWindow.getFocusedWindow==="function"){var candidate=BrowserWindow.getFocusedWindow();if(candidate&&typeof candidate.isDestroyed==="function"?!candidate.isDestroyed():candidate!==null){var visible=candidate&&typeof candidate.isVisible==="function"?candidate.isVisible():true;if(visible)parent=candidate;}}}catch(_){}
var picked;
try{picked=parent!==null?await electron.dialog.showOpenDialog(parent,options):await electron.dialog.showOpenDialog(options);}catch(_){return{ok:false,error:"Folder picker could not be opened"};}
var filePaths=picked&&Array.isArray(picked.filePaths)?picked.filePaths:[];
if(!picked||picked.canceled===true||filePaths.length===0)return{ok:true,json:{canceled:true,path:null}};
var folderPath=filePaths[0];
if(typeof folderPath!=="string"||folderPath.length===0||folderPath.length>4096||!nodePath.isAbsolute(folderPath)||/[\\0\\r\\n]/.test(folderPath))return{ok:false,error:"The picked folder is invalid"};
if(params.projectFolder===true){
// A project subfolder is confined by the host binder at Send; surface its
// refusals (symlink aliases, nested Git entries, depth and size) on selection.
if(projectRoot===null)return{ok:false,error:"A project folder needs a project"};
var projectRel=nodePath.relative(projectRoot,folderPath);
if(!projectRel||projectRel===".."||projectRel.startsWith(".."+nodePath.sep)||nodePath.isAbsolute(projectRel)||projectRel.split(nodePath.sep).length>32||Buffer.byteLength(projectRel)>512)return{ok:false,error:"Choose a folder inside this project"};
try{var projectFs=require("node:fs").promises,walk=projectRoot,parts=projectRel.split(nodePath.sep);
var rootInfo=await projectFs.lstat(projectRoot);
for(var partIndex=0;partIndex<parts.length;partIndex++){var projectPart=parts[partIndex];if(projectPart===".git")return{ok:false,error:"A project folder cannot be inside or contain Git metadata"};walk=nodePath.join(walk,projectPart);var walkInfo=await projectFs.lstat(walk);if(!walkInfo.isDirectory()||walkInfo.isSymbolicLink())return{ok:false,error:"A project folder must be a real directory inside the project"};
if(walkInfo.dev!==rootInfo.dev)return{ok:false,error:"A project folder must be on the same device as the project"};
if(partIndex<parts.length-1){var nestedGit=null;try{nestedGit=await projectFs.lstat(nodePath.join(walk,".git"));}catch(nestedError){if(!nestedError||nestedError.code!=="ENOENT")return{ok:false,error:"The project folder could not be inspected"};}
if(nestedGit!==null)return{ok:false,error:"A project folder cannot sit inside a nested Git repository"};}}
var gitEntry=null;try{gitEntry=await projectFs.lstat(nodePath.join(folderPath,".git"));}catch(gitError){if(!gitError||gitError.code!=="ENOENT")return{ok:false,error:"The project folder could not be inspected"};}
if(gitEntry!==null)return{ok:false,error:"A project folder cannot contain its own Git metadata"};}
catch(_){return{ok:false,error:"The project folder could not be inspected"};}
}
if(!acpChatEffective(conversationId)){
// ACP is off: apply the owning folder rules from their light modules, without
// loading the runtime. Loading it would start auth maintenance and startup
// work for a chat that disabled ACP.
try{var nodeFs=require("node:fs"),nodeUrl=require("node:url"),featureDir=stagedFeatureDir();
if(featureDir===null)return{ok:false,error:"Folder validation is unavailable"};
var folderInfo=await nodeFs.promises.lstat(folderPath);if(!folderInfo.isDirectory()||folderInfo.isSymbolicLink()||await nodeFs.promises.realpath(folderPath)!==folderPath)return{ok:false,error:"The picked folder could not be validated"};
var ruleModule=function(name){return import(nodeUrl.pathToFileURL(nodePath.join(featureDir,name)).href);};
if(kind==="workspace")await(await ruleModule("host-assigned-folder.mjs")).validateAssignedFolder({path:folderPath,access:"read-only"},{});
else(await ruleModule("host-output-folder.mjs")).inspectAgentOutputParent(folderPath);
if(params.projectFolder===true)await(await ruleModule("host-project-folder.mjs")).bindProjectFolder({projectRoot:projectRoot,relativePath:nodePath.relative(projectRoot,folderPath).split(nodePath.sep).join("/")});}
catch(_){return{ok:false,error:"The picked folder could not be validated"};}
return{ok:true,json:{canceled:false,path:folderPath,kind:kind,valid:true}};
}
var router;
try{router=await load();}catch(_){return{ok:false,error:"Folder validation is unavailable"};}
if(!router||typeof router.route!=="function")return{ok:false,error:"Folder validation is unavailable"};
var validation;
try{validation=await router.route("validateFolder",{kind:kind,path:folderPath,conversationId:conversationId});}catch(_){return{ok:false,error:"The picked folder could not be validated"};}
if(!validation||validation.ok!==true||!validation.json||validation.json.valid!==true)return{ok:false,error:validation&&typeof validation.error==="string"&&validation.error?validation.error:"The picked folder could not be validated"};
return{ok:true,json:{canceled:false,path:folderPath,kind:kind,valid:true}};
}
function load(){
if(pending!==null)return pending;
pending=(async function(){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)return refuse("the ACP child-task host runtime is not staged");
var runtime=await import(nodeUrl.pathToFileURL(nodePath.join(dir,${JSON.stringify(RUNTIME_MODULE)})).href);
if(!runtime||typeof runtime.createAcpChildTaskRouter!=="function")return refuse("the staged ACP child-task host runtime is not usable");
var activeRouter=await runtime.createAcpChildTaskRouter({featureDir:dir,loadWitness:loadWitness,enableAuthRefresh:true,paceDesktopStartup:true,startupPriorityKinds:acpStartupPriorityKinds,projectRoot:acpStartupProjectRoot,startupStartedAt:acpStartupStartedAt,
readAcpControlState:function(threadId){var key=typeof threadId==="string"?threadId:undefined;return{enabled:acpChatEffective(key),generation:acpChatGen(key)};},
checkPlanApproval:function(params,context){return typeof globalThis.__codexLinuxAcpCheckPlanApprovalV1==="function"&&globalThis.__codexLinuxAcpCheckPlanApprovalV1(params,undefined,context)===true;},
checkPlanFolderApproval:function(params,context){if(typeof globalThis.__codexLinuxAcpCheckPlanFolderApprovalV1!=="function")return false;var approved=globalThis.__codexLinuxAcpCheckPlanFolderApprovalV1(params,context);if(approved===true)return true;return context&&context.wantGeneration===true&&typeof approved==="string"&&/^sha256:[a-f0-9]{64}$/.test(approved)?approved:false;},
explainPlanApproval:function(params){return typeof globalThis.__codexLinuxAcpExplainPlanApprovalV1==="function"?globalThis.__codexLinuxAcpExplainPlanApprovalV1(params):"diagnostic-unavailable";}});
if(activeRouter&&activeRouter.available!==false&&((activeRouter.host&&typeof activeRouter.host.list==="function")||typeof activeRouter.route==="function")){var prevRouter=activeHostRouter;activeHostRouter=activeRouter;if(prevRouter!==activeRouter&&storedCouncilViewPending!==null)advanceCouncilAuthz();}
return activeRouter;
})().catch(function(error){pending=null;return refuse("the ACP child-task host runtime failed to load: "+describe(error));});
return pending;
}
async function createStoredActivity(){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)throw Error("the ACP activity store is not staged");
var runtime=await import(nodeUrl.pathToFileURL(nodePath.join(dir,${JSON.stringify(RUNTIME_MODULE)})).href);
if(!runtime||typeof runtime.createStoredAcpActivityReader!=="function")throw Error("the ACP activity reader is unavailable");
return runtime.createStoredAcpActivityReader({featureDir:dir});
}
function loadStoredActivity(){
if(storedActivityPending!==null)return storedActivityPending;
storedActivityPending=createStoredActivity().catch(function(error){storedActivityPending=null;throw error;});
return storedActivityPending;
}
// Read the already-running host's exact conversation list when a router has
// loaded; a cold host falls back to the stored reader and never starts ACP,
// a provider, or recovery work.
async function readActiveCouncilActivity(params){
var router=activeHostRouter;
if(!router||router.available===false||typeof router.host?.list!=="function")return null;
var conversationId=params&&typeof params==="object"?params.conversationId:null;
if(typeof conversationId!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(conversationId))return null;
try{
var result=await router.host.list({conversationId:conversationId},{deferRecovery:true,reconcileFirstLoad:false});
if(router!==activeHostRouter)return null;
if(!result||result.ok!==true||!result.json||!Array.isArray(result.json.children))return null;
var children=result.json.children.filter(function(child){return child&&typeof child==="object"&&child.parentTaskId===conversationId;});
return {ok:true,json:{children:children,storedOnly:result.json.storedOnly===true}};
}catch(_){return null;}
}
// Only the exact active host grant can report selected roles. The grant-only
// list performs no reconciliation, and its historical grant is never used.
async function readActiveCouncilWorkflow(params){
var router=activeHostRouter;
if(!router||router.available===false||typeof router.host?.list!=="function")return null;
var conversationId=params.conversationId;
if(params.taskId!==conversationId||!acpChatEffective(conversationId))return null;
var generation=acpChatGen(conversationId);
var result=await router.host.list({conversationId:conversationId,grantOnly:true},{deferRecovery:true,reconcileFirstLoad:false});
var grant=result?.json;
if(router!==activeHostRouter||!acpChatEffective(conversationId)||acpChatGen(conversationId)!==generation||
result?.ok!==true||grant?.threadId!==conversationId)return null;
var roles=grant.state==="active"?grant.roles:grant.councilGrantState==="active"?grant.currentCouncilRoles:null;
if(!Array.isArray(roles?.activeRoles)||!Array.isArray(roles.mainRoles))return null;
var mainRoles=[...new Set(roles.mainRoles)];
return {
enabledRoles:roles.activeRoles,
mainExecutionRoles:mainRoles,
selfReview:mainRoles.some(function(role){return role==="critic"||role==="code-reviewer";})&&
mainRoles.some(function(role){return role!=="critic"&&role!=="code-reviewer";}),
turnId:typeof grant.turnId==="string"&&grant.turnId.trim()!==""?grant.turnId:null
};
}
// Phase 5B stored-state Council activity projector wired to Phase 5A
// host-evidence-policy.mjs (G02), host-workspace-trust.mjs (trust epochs +
// revocation invalidation), and the host-owned stored activity reader.
// Nothing here calls load(), starts ACP, or contacts a provider.
async function createStoredCouncilView(){
var nodePath=require("node:path"),nodeUrl=require("node:url"),dir=stagedFeatureDir();
if(dir===null)throw Error("the council activity view module is not staged");
var loadMod=function(name){return import(nodeUrl.pathToFileURL(nodePath.join(dir,name)).href);};
var module=await loadMod(${JSON.stringify(COUNCIL_VIEW_MODULE)});
if(!module||typeof module.createStoredCouncilActivityView!=="function")throw Error("the council activity view projector is unavailable");
var evidencePolicyMod=null,workspaceTrustMod=null;
try{evidencePolicyMod=await loadMod(${JSON.stringify(EVIDENCE_POLICY_MODULE)});}catch(error){evidencePolicyMod=null;}
try{workspaceTrustMod=await loadMod(${JSON.stringify(WORKSPACE_TRUST_MODULE)});}catch(error){workspaceTrustMod=null;}
var trustStore=globalThis.__codexLinuxAcpWorkspaceTrustStoreV1||null;
if(!trustStore&&workspaceTrustMod&&typeof workspaceTrustMod.createWorkspaceTrustStore==="function"){
trustStore=workspaceTrustMod.createWorkspaceTrustStore();
globalThis.__codexLinuxAcpWorkspaceTrustStoreV1=trustStore;
}
var evidencePolicy=typeof module.createEvidencePolicyAdapter==="function"
?module.createEvidencePolicyAdapter(evidencePolicyMod)
:null;
var workspaceTrust=typeof module.createWorkspaceTrustAdapter==="function"
?module.createWorkspaceTrustAdapter({trustStore:trustStore,onInvalidated:function(){if(typeof globalThis.__codexLinuxAcpCouncilAuthzInvalidateV1==="function")globalThis.__codexLinuxAcpCouncilAuthzInvalidateV1();}})
:null;
var readStoredFacts=typeof module.createStoredCouncilFactsAdapter==="function"
?module.createStoredCouncilFactsAdapter({
readActivity:async function(params){var active=await readActiveCouncilActivity(params);if(active!==null)return active;var reader=await loadStoredActivity();return reader.list({conversationId:params.conversationId});},
readCouncilWorkflow:readActiveCouncilWorkflow,
readCouncilReporting:async function(params){
var router=activeHostRouter;
if(!router||router.available===false||params.taskId!==params.conversationId||typeof router.host?.readCouncilReporting!=="function")return null;
var report=await router.host.readCouncilReporting(params.conversationId);
return router===activeHostRouter?report:null;
},
getAcpEnabled:function(conversationId){return typeof acpStartupEnabled==="boolean"?acpChatEffective(conversationId??null):null;}
})
:null;
return module.createStoredCouncilActivityView({readStoredFacts:readStoredFacts,evidencePolicy:evidencePolicy,workspaceTrust:workspaceTrust});
}
function loadStoredCouncilView(){
if(storedCouncilViewPending!==null)return storedCouncilViewPending;
storedCouncilViewPending=createStoredCouncilView().catch(function(error){storedCouncilViewPending=null;throw error;});
return storedCouncilViewPending;
}
// Host-derived viewer identity for the Council activity view. The renderer
// payload carries only the view target; viewer authority comes exclusively
// from the live local sender (owner/webContents). A foreign, destroyed or
// unbound sender fails closed as denied.
function councilViewerOf(owner,webContents){
if(!webContents||(typeof webContents.isDestroyed==="function"&&webContents.isDestroyed()))return null;
var contentsId=typeof webContents.id==="number"&&Number.isSafeInteger(webContents.id)?webContents.id:null;
if(contentsId===null||owner==null)return null;
var registry=owner.appServerConnectionRegistry;
if(!registry||typeof registry.getMaybeConnection!=="function")return null;
var registered=registry.getMaybeConnection("local");
if(!registered)return null;
// Prove the local app-server host through the shared connection shape. The
// current Desktop build registers a public client facade that no longer
// carries the raw connection identity surface, so probing the raw registry
// entry denied every live local caller. The adapter refuses anything it
// cannot prove, so an unknown, foreign or disposed host still fails closed.
var shape=globalThis.__codexLinuxAcpConnectionShapeV1;
var connection=shape&&typeof shape.adaptConnection==="function"?shape.adaptConnection(registered):registered;
if(!connection)return null;
if(typeof connection.isLocalAppServerConnection!=="function"||!connection.isLocalAppServerConnection())return null;
if(connection.hostId!=="local")return null;
if(connection.disposed===true)return null;
var digest=require("node:crypto").createHash("sha256").update("council-view-viewer-v1|"+String(contentsId)).digest("hex").slice(0,16);
return{principalDigest:digest,authorizedProjects:[]};
}
var councilViewSubscribers=new Map();
function registerCouncilViewSubscriber(conversationId,owner,webContents){
var prior=councilViewSubscribers.get(conversationId);
if(prior&&prior.owner===owner&&prior.webContents===webContents)return;
councilViewSubscribers.set(conversationId,{owner:owner,webContents:webContents});
// A caller-to-task change advances the monotonic generation so the prior
// viewer's held invalidation subscription resolves and purges; the payload
// stays opaque ({ authzGeneration } only).
if(prior)advanceCouncilAuthz();
}
function advanceCouncilAuthz(){
return loadStoredCouncilView().then(function(projector){projector.advanceAuthzGeneration();}).catch(function(){});
}
// Host-workspace-trust integration seam (Phase 5A): revocation advances the
// generation and pushes the disclosure-safe invalidation through the held
// subscriptions, working with ACP off as well.
globalThis.__codexLinuxAcpCouncilAuthzInvalidateV1=function(){return advanceCouncilAuthz();};
if(electronApp&&typeof electronApp.on==="function"&&typeof electronApp.quit==="function"){
electronApp.on("before-quit",function(event){
if(allowQuit||pending===null||event.defaultPrevented)return;
event.preventDefault();
if(quitDrain!==null)return;
quitHeld=true;
quitDrain=load().then(function(router){
return (${resolveDesktopQuit.toString()})(electronApp,require("electron").dialog,router);
}).then(function(action){
if(action==="restore"){pending=null;activeHostRouter=null;quitHeld=false;advanceCouncilAuthz();return;}
if(action!=="quit")return;
allowQuit=true;
try{electronApp.quit();}finally{allowQuit=false;}
}).catch(function(){console.error("ACP Desktop quit held. Retry Quit to recover ACP.");})
.finally(function(){quitDrain=null;});
});
quitHookInstalled=true;
}
globalThis.__codexLinuxAcpCoreDispatchV1=async function(origin,args,witnesses){
if(!quitHookInstalled||quitDrain!==null||quitHeld)throw Error("ACP is paused. Choose Quit again to retry cleanup or recover ACP.");
if(!acpChatEffective(origin.threadId)&&(origin.tool!=="acp_cancel_child_task"||pending===null))throw Error("ACP is off; enable it before using Autopilot or starting an agent");
origin.assertCurrent();var router=await load();origin.assertCurrent();
if(!acpChatEffective(origin.threadId)&&origin.tool==="acp_autopilot")throw Error("ACP is off; Autopilot is disabled");
if(router.supervised===true||typeof router.dispatchNative!=="function")throw Error("ACP native origin route unavailable");
return router.dispatchNative(origin,args,witnesses);
};
return async function(action,params,owner,webContents){
if(!quitHookInstalled)return await refuse("the ACP Desktop quit hook is unavailable").route(action);
if(quitHeld||quitDrain!==null)return await refuse("ACP is paused for shutdown. Choose Quit again to retry cleanup or recover ACP.").route(action);
if(action==="readTaskAttentionAlerts"||action==="setTaskAttentionAlerts"){
var conversationId=acpChatAvailabilityKey(params?.conversationId);
if(conversationId===null)return{ok:false,error:"An exact task is required"};
try{
var tasks=readTaskAttentionAlerts();
if(action==="setTaskAttentionAlerts"){
if(typeof params.enabled!=="boolean"||(params.short!==undefined&&typeof params.short!=="boolean")||
  (params.short===true&&!params.enabled))return{ok:false,error:"An explicit attention alerts preference is required"};
if(params.enabled)tasks.set(conversationId,params.short===true?"short":"standard");else tasks.delete(conversationId);
nodeFs.mkdirSync(nodePath.dirname(acpTaskAttentionAlertsFile),{recursive:true,mode:0o700});
var tmp=acpTaskAttentionAlertsFile+".tmp-"+process.pid;
var shortTasks=[...tasks].filter(function(entry){return entry[1]==="short";}).map(function(entry){return entry[0];});
nodeFs.writeFileSync(tmp,JSON.stringify({version:1,enabledTasks:[...tasks.keys()],shortTasks:shortTasks}),{mode:0o600});
nodeFs.renameSync(tmp,acpTaskAttentionAlertsFile);
if(!params.enabled&&typeof codexLinuxAttentionAlertSilenceTask==="function")codexLinuxAttentionAlertSilenceTask(conversationId);
}
var preference={conversationId,enabled:tasks.has(conversationId)};
if(tasks.get(conversationId)==="short")preference.short=true;
return{ok:true,json:preference};
}catch(_){return{ok:false,error:"Task attention alerts preference is unavailable"};}
}
if(action==="acpStartupStatus"){var statusJson={enabled:acpStartupEnabled,defaultEnabled:acpDefaultEnabled,revision:acpStartupRevision};var chatKey=params&&typeof params.conversationId==="string"?acpChatAvailabilityKey(params.conversationId):null;statusJson.chats=acpChatAvailabilitySnapshot();
if(chatKey!==null){statusJson.chatEnabled=acpChatEffective(chatKey);statusJson.chatIntent=acpChatEnabled.has(chatKey)?acpChatEnabled.get(chatKey):null;statusJson.chatRevision=acpChatRevision.get(chatKey)??0;statusJson.conversationId=chatKey;}
return{ok:true,json:statusJson};}
if(action==="setAcpStartupEnabled"){
if(typeof params?.enabled!=="boolean")return{ok:false,error:"ACP startup selection must be true or false"};
if(params.conversationId!==undefined){
var chatKey=params.conversationId;
if(typeof chatKey!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(chatKey))return{ok:false,error:"ACP chat scope is invalid"};
if(params.priorityKinds!==undefined&&(!Array.isArray(params.priorityKinds)||params.priorityKinds.length>64||
params.priorityKinds.some(function(kind){return typeof kind!=="string"||!/^[a-z][a-z0-9-]{0,63}$/.test(kind);})||
new Set(params.priorityKinds).size!==params.priorityKinds.length))return{ok:false,error:"ACP startup priority is malformed"};
if(params.projectRoot!=null&&(typeof params.projectRoot!=="string"||params.projectRoot.length>4096||!require("node:path").isAbsolute(params.projectRoot)||/[\\0\\r\\n]/.test(params.projectRoot)))return{ok:false,error:"ACP project checkout is invalid"};
if(!acpChatEnabled.has(chatKey)&&acpChatEnabled.size>=4096){
var evictedChatKey=Array.from(acpChatEnabled.keys()).find(function(key){return !acpActiveChats.has(key);});
if(evictedChatKey===undefined)return{ok:false,error:"Too many enabled ACP chats"};
acpChatEnabled.delete(evictedChatKey);acpChatRevision.delete(evictedChatKey);
}
acpChatEnabled.set(chatKey,params.enabled===true);
if(params.enabled){
acpActiveChats.add(chatKey);
if(!acpStartupEnabled){
acpStartupEnabled=true;acpStartupStartedAt=Date.now();acpStartupProjectRoot=params.projectRoot||null;
acpStartupPriorityKinds=Array.isArray(params.priorityKinds)?params.priorityKinds.slice():[];
if(pending!==null)pending.then(function(router){router.setAuthMaintenanceActive?.(true);}).catch(function(){});
}
}else{
acpActiveChats.delete(chatKey);
if(typeof codexLinuxAttentionAlertSilenceTask==="function")codexLinuxAttentionAlertSilenceTask(chatKey);
}
acpStartupRevision++;
var chatRev=(acpChatRevision.get(chatKey)??0)+1;acpChatRevision.set(chatKey,chatRev);
var persisted=persistAcpChatAvailability();
var chatGen=acpChatGen(chatKey);
if(!params.enabled){var chatOffCount=(acpChatOffCount.get(chatKey)??0)+1;acpChatOffCount.set(chatKey,chatOffCount);chatGen=acpChatGen(chatKey);if(pending!==null)pending.then(function(router){router.disableAutopilotForThread?.(chatKey,chatGen);}).catch(function(){})}
if(params.enabled&&acpChatEffective(chatKey)){if(pending!==null)pending.then(function(router){router.resumeFollowUpQueues?.(chatKey);}).catch(function(){})}
if(storedCouncilViewPending!==null)advanceCouncilAuthz();
return{ok:true,json:{enabled:acpStartupEnabled,defaultEnabled:acpDefaultEnabled,revision:acpStartupRevision,chats:acpChatAvailabilitySnapshot(),chatEnabled:acpChatEffective(chatKey),chatIntent:params.enabled===true,chatRevision:chatRev,conversationId:chatKey,persisted:persisted}};
}
if(params.priorityKinds!==undefined&&(!Array.isArray(params.priorityKinds)||params.priorityKinds.length>64||
params.priorityKinds.some(function(kind){return typeof kind!=="string"||!/^[a-z][a-z0-9-]{0,63}$/.test(kind);})||
new Set(params.priorityKinds).size!==params.priorityKinds.length))return{ok:false,error:"ACP startup priority is malformed"};
if(params.projectRoot!=null&&(typeof params.projectRoot!=="string"||params.projectRoot.length>4096||!require("node:path").isAbsolute(params.projectRoot)||/[\\0\\r\\n]/.test(params.projectRoot)))return{ok:false,error:"ACP project checkout is invalid"};
if(params.draftOnly===true){
if(!params.enabled)return{ok:false,error:"Draft ACP startup requires enable"};
if(!acpStartupEnabled){
acpStartupEnabled=true;acpStartupRevision++;acpStartupStartedAt=Date.now();acpStartupProjectRoot=params.projectRoot||null;
acpStartupPriorityKinds=Array.isArray(params.priorityKinds)?params.priorityKinds.slice():[];
if(pending!==null)pending.then(function(router){router.setAuthMaintenanceActive?.(true);}).catch(function(){});
}
return{ok:true,json:{enabled:acpStartupEnabled,defaultEnabled:acpDefaultEnabled,revision:acpStartupRevision,chats:acpChatAvailabilitySnapshot()}};
}
if(params.enabled){if(params.projectRoot!==undefined)acpStartupProjectRoot=params.projectRoot;if(params.priorityKinds!==undefined)acpStartupPriorityKinds=params.priorityKinds.slice();if(!acpStartupEnabled)acpStartupStartedAt=Date.now();}
if(!params.enabled){acpAutopilotGeneration++;acpActiveChats.clear();}
acpDefaultEnabled=params.enabled;
acpStartupEnabled=params.enabled;acpStartupRevision++;
if(!params.enabled&&typeof codexLinuxAttentionAlertSilenceTask==="function")codexLinuxAttentionAlertSilenceTask();
var disabledAutopilotGeneration=acpAutopilotGeneration;
if(pending!==null)pending.then(function(router){
if(!params.enabled)router.disableAutopilotForAcpOff?.(disabledAutopilotGeneration);
if(params.enabled)router.resumeFollowUpQueues?.();
router.setAuthMaintenanceActive?.(acpStartupEnabled);
}).catch(function(){});
if(storedCouncilViewPending!==null)advanceCouncilAuthz();
return{ok:true,json:{enabled:acpStartupEnabled,defaultEnabled:acpDefaultEnabled,revision:acpStartupRevision,chats:acpChatAvailabilitySnapshot()}};
}
if(action==="readAcpCouncilLayout")return{ok:true,json:{layout:acpCouncilLayout,source:acpCouncilLayoutSource}};
if(action==="writeAcpCouncilLayout"){var nextLayout=params&&params.layout;if(nextLayout!=="classic"&&nextLayout!=="ledger")return{ok:false,error:"ACP council layout must be classic or ledger"};var layoutPersisted=persistAcpCouncilLayout(nextLayout);acpCouncilLayout=nextLayout;acpCouncilLayoutSource=layoutPersisted?"file":"memory";return{ok:true,json:{layout:acpCouncilLayout,source:acpCouncilLayoutSource,persisted:layoutPersisted}};}
if(action==="readCouncilProductionMode")return await readCouncilProductionMode();
if(action==="setCouncilProductionMode")return await setCouncilProductionMode(params);
if(action==="list"&&params?.storedFallback===true&&params?.grantOnly!==true){
try{return await (await loadStoredActivity()).list(params);}
catch(error){return{ok:false,error:"Stored ACP activity is unavailable"};}
}
// Phase 5B read-only Council activity projection: a stored-state
// short-circuit that answers while ACP is off app-wide, while startup is
// in progress and with a cold router. Zero router boot, zero auth refresh,
// zero catalog probes, zero grants/sessions/worktrees and zero provider
// contact. Format validation and sender-to-task ownership checks run inside
// this short-circuit; renderer-supplied viewer or project-authority fields
// are rejected (B07, B11).
if(action==="readCouncilActivityView"||action==="subscribeCouncilActivityAuthzInvalidation"){
var councilConversation=null,councilTask=null;
if(typeof params?.conversationId==="string"&&/^[A-Za-z0-9:._-]{1,256}$/.test(params.conversationId))councilConversation=params.conversationId;
if(councilConversation===null)return{ok:false,error:"An exact task is required"};
if(params?.taskId!==undefined&&params?.taskId!==null){
if(typeof params.taskId!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(params.taskId))return{ok:false,error:"An exact task is required"};
councilTask=params.taskId;
}
if(params?.viewerContext!==undefined||params?.authorizedProjects!==undefined||params?.authzGeneration!==undefined)
return{ok:false,error:"Viewer authority is host-derived"};
var councilViewer=councilViewerOf(owner,webContents);
if(councilViewer===null){
// An unauthorized caller is answered immediately. Pace the denied
// subscription: a client that re-arms on a denial (an older renderer bundle)
// must not turn one denied request into a host loop. The read stays fast.
if(action==="subscribeCouncilActivityAuthzInvalidation")await new Promise(function(resolve){setTimeout(resolve,1000);});
return{ok:false,error:"The task view is not available for this caller"};
}
registerCouncilViewSubscriber(councilConversation,owner,webContents);
if(action==="readCouncilActivityView"){
try{
var councilProjector=await loadStoredCouncilView();
return await councilProjector.readStoredView({conversationId:councilConversation,taskId:councilTask,viewerContext:councilViewer});
}catch(error){return{ok:false,error:"Council activity view is unavailable"};}
}
// Opaque invalidation subscription: resolves only with { authzGeneration }
// (or a benign heartbeat) and is bound to this sender. It is the disclosure-
// safe push channel; it can never dispatch work or leak root identities.
try{
var subProjector=await loadStoredCouncilView();
var subGeneration=subProjector.currentAuthzGeneration();
return await new Promise(function(resolve){
var settled=false,timer=null,unsubscribe=null;
function finish(payload){if(settled)return;settled=true;if(timer!==null)clearTimeout(timer);if(typeof unsubscribe==="function")unsubscribe();resolve(payload);}
timer=setTimeout(function(){finish({ok:true,json:{authzGeneration:subGeneration,heartbeat:true}});},25000);
unsubscribe=subProjector.subscribeInvalidation(function(signal){finish({ok:true,json:{authzGeneration:signal.authzGeneration}});});
});
}catch(error){return{ok:false,error:"Council activity view is unavailable"};}
}
if(action==="chooseFolder")return await chooseFolder(params);
// Project checkout metadata is a read-only stat and Git query, never an ACP authority,
// so it answers while ACP is off or still starting.
if(action==="projectCouncilPresence")return await projectCouncilPresence(params);
if(action==="projectCouncilFavourite")return await projectCouncilFavourite(params,owner);
var gateThread=params&&typeof params.conversationId==="string"&&/^[A-Za-z0-9:._-]{1,256}$/.test(params.conversationId)?params.conversationId:null;
if(action==="reconcileSession"){
var recoveryChildId=params?.childId,recoveryDisposition=params?.disposition;
if(gateThread===null||(owner?.hostId!=null&&owner.hostId!=="local")||
typeof recoveryChildId!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(recoveryChildId)||
!["recheck","abandon"].includes(recoveryDisposition))
return{ok:false,error:"An exact local conversation, session and cleanup action are required"};
var recoveryHead=params?.expectedHistoryHead;
params={conversationId:gateThread,childId:recoveryChildId,disposition:recoveryDisposition};
if(recoveryDisposition==="abandon"){
if(!Number.isSafeInteger(recoveryHead?.seq)||recoveryHead.seq<1||
typeof recoveryHead.hash!=="string"||!/^[a-f0-9]{64}$/.test(recoveryHead.hash))
return{ok:false,code:"session_changed",error:"Refresh the session before confirming abandonment"};
params.expectedHistoryHead={seq:recoveryHead.seq,hash:recoveryHead.hash};
}
}
if(action==="codexProviderUsage"){
var usageTurn=params?.sourceTurnId;
if(gateThread===null||params?.sourceThreadId!==gateThread||params?.sourceHostId!=="local"||
typeof usageTurn!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(usageTurn)||
!acpChatEffective(gateThread)||pending===null)
return{ok:false,error:"The current turn has no ACP grant for this provider."};
// A mobile Autopilot turn has no Desktop grant commit to record here. Only the
// host's own projection for this exact turn can authorize its provider check.
if(!selectedTurns.has(JSON.stringify([gateThread,usageTurn]))){
var usageKind=params.kind??params.agentKind,usageGrant=null;
try{usageGrant=await (await pending).route("codexGrant",params);}catch(_){}
if(usageGrant?.ok!==true||usageGrant.json?.acpEnabled===false||!acpChatEffective(gateThread)||
!usageGrant.json?.agents?.some(agent=>agent.kind===usageKind))
return{ok:false,error:"The current turn has no ACP grant for this provider."};
}
}
if(!acpChatEffective(gateThread)){
if(action==="list"&&params?.grantOnly!==true){
try{return await (await loadStoredActivity()).list(params);}
catch(error){return{ok:false,error:"Stored ACP activity is unavailable"};}
}
if(action==="read"){
try{
var stored=await (await loadStoredActivity()).read(params);
if(stored?.ok!==true||stored.json?.storedOnly!==true||params?.historyView!==undefined||
params?.includeHistory===true||pending===null||gateThread===null||stored.json.child?.childId!==params?.childId)return stored;
try{
var control=await (await pending).route("read",{conversationId:gateThread,childId:params.childId,interruptControlOnly:true});
if(control?.ok===true)return {...stored,json:{...stored.json,liveInterruptControl:control.json}};
}catch(_){}
return stored;
}catch(error){return{ok:false,error:"Saved ACP session details are unavailable"};}
}
if(action==="codexGrant"||action==="codexGrantChanges"){
var thread=params?.conversationId,turn=params?.sourceTurnId;
if(typeof thread!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(thread)||params?.sourceThreadId!==thread||
typeof turn!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(turn)||params?.sourceHostId!=="local")
return{ok:false,error:"the ACP grant query needs an exact current task and turn"};
var turnKey=JSON.stringify([thread,turn]);
if(!acpStartupEnabled&&pending===null&&process.env.CODEX_LINUX_ACP_SUPERVISOR==="1"&&process.env.CODEX_LINUX_ACP_BACKGROUND_SESSIONS==="1")
return{ok:false,code:"acp_background_state_unknown",error:"ACP is off and a background supervisor may retain an earlier turn. Enable ACP to inspect its current grant."};
if(action==="codexGrantChanges"&&(pending===null||!selectedTurns.has(turnKey)&&grantOperations===0))
return{ok:true,json:{acpEnabled:false,currentState:"disabled",source:"host-recorded-grants",grantsDispatchAuthority:false,
changes:{baseline:"unavailable",agentChanges:[],otherChanges:[],notice:"The previous grant is unavailable; changes cannot be determined."}}};
if(pending===null||!selectedTurns.has(turnKey)&&grantOperations===0)return{ok:true,json:{threadId:thread,turnId:turn,
acpEnabled:false,agents:[],selectionGroups:[],dispatchCapabilities:{dispatchTargets:[]},
orchestrationPolicy:{autoApprovePlans:false},councilWorkflow:{version:3,selection:"none",state:"disabled",held:false,
mainMayExecute:true,executionMode:"main-executor",roleIntent:{mode:"unassigned",enabledRoles:[],mainRoles:[]},
nextAction:acpStartupEnabled?"ACP is off for this chat. Continue ordinary authorized work; enable ACP in this chat before selecting agents.":"ACP is off app-wide. Continue ordinary authorized work; enable ACP app-wide before selecting agents."}}};
}
var existingRead=["codexGrant","codexGrantChanges","codexStartupStatus","codexCheckFailedTurns","codexList","codexRead","codexContextOccupancy","codexCancel","codexReadTransfer","read","readContextOccupancy","readQueuedFollowUpText","deleteQueuedFollowUp","list","cancel","reconcileSession","interruptTurn","previewReply","sessionSlashCommands","abortGrant","revokeGrant","disablePlanAutoApproval","readAutopilotMode","setAutopilotMode","inspectWorkflowReadiness"];
if(action==="setAutopilotMode"&&params?.enabled===true)return{ok:false,error:"ACP is off; Autopilot is disabled"};
if(pending===null||existingRead.indexOf(action)===-1)return{ok:false,error:"ACP is off; enable it before selecting or starting agents"};
}
if(action===${JSON.stringify("loadCouncilDefaults")})return await loadCouncilDefaults(params);
if(action===${JSON.stringify("projectCouncilPresence")})return await projectCouncilPresence(params);
var grantOperation=action==="prepareGrant"||action==="grantCommit";
if(grantOperation)grantOperations++;
try{
if(action==="reconcileSession"&&params?.disposition==="abandon"){
var electron=require("electron");
function recoveryWindow(){
if(!webContents||webContents.isDestroyed?.())return null;
var parent=webContents.getOwnerBrowserWindow?.()??electron.BrowserWindow?.fromWebContents?.(webContents);
return parent&&!parent.isDestroyed?.()?parent:null;
}
var parentWindow=recoveryWindow();
if(!parentWindow||typeof electron.dialog?.showMessageBox!=="function")
return{ok:false,error:"Desktop confirmation is unavailable"};
var confirmation=await electron.dialog.showMessageBox(parentWindow,{
type:"question",message:"Record this session as abandoned?",
detail:"Session "+params.childId+" in conversation "+params.conversationId+". Cleanup, delivery and write effects may still be unconfirmed.",
buttons:["Keep reviewing","Record abandonment"],defaultId:0,cancelId:0,noLink:true
});
if(confirmation?.response!==1)return{ok:false,code:"owner_declined",error:"Abandonment was dismissed"};
if(recoveryWindow()!==parentWindow)return{ok:false,code:"session_changed",error:"The initiating Desktop window changed. Reopen the session and try again"};
}
var router=await load();
if(router.supervised===true&&(action==="readAutopilotMode"||action==="setAutopilotMode"&&params?.enabled===true))
return{ok:false,error:"ACP Autopilot is unavailable with the background session supervisor"};
var result=await router.route(action,params);
if(action==="grantCommit"&&result?.ok===true&&result?.json?.committed===true&&
typeof params?.threadId==="string"&&typeof params?.turnId==="string"){
var selected=Array.isArray(params.agentConfigs)&&params.agentConfigs.length>0||
Array.isArray(params?.councilPreferences?.mainRoles)&&params.councilPreferences.mainRoles.length>0;
var key=JSON.stringify([params.threadId,params.turnId]);if(selected)selectedTurns.add(key);else selectedTurns.delete(key);
if(storedCouncilViewPending!==null)advanceCouncilAuthz();
}
if(action==="codexGrant"&&!acpChatEffective(params?.conversationId)&&result?.ok===true&&result?.json)
return{...result,json:{...result.json,acpEnabled:false,acpDisabledReason:"The existing turn grant is retained, but new ACP dispatch is disabled."}};
if(action==="codexGrantChanges"&&!acpChatEffective(params?.conversationId)&&result?.ok===true&&result?.json)
return{...result,json:{...result.json,acpEnabled:false}};
return result;
}finally{if(grantOperation)grantOperations--;}
};
})();
`;
}

// The app server owns turn order. Request only bounded turn metadata; never
// fetch message bodies just to populate the ACP activity filters.
async function readAcpTurnHistory(owner, params) {
  const threadId = params?.conversationId;
  const cursor = params?.cursor ?? null;
  if (typeof threadId !== "string" || !/^[A-Za-z0-9:._-]{1,256}$/.test(threadId) ||
      (cursor !== null && (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 4096))) {
    return { ok: false, error: "Invalid conversation or turn-history cursor" };
  }
  const registry = owner?.appServerConnectionRegistry;
  const registered = registry?.getMaybeConnection?.("local");
  const shape = globalThis.__codexLinuxAcpConnectionShapeV1;
  const connection = shape && registered && typeof shape.adaptConnection === "function"
    ? shape.adaptConnection(registered)
    : registered;
  if (!connection || connection.hostId !== "local" ||
      typeof connection.isLocalAppServerConnection !== "function" ||
      !connection.isLocalAppServerConnection() || typeof connection.listThreadTurns !== "function" ||
      !connection.connection || connection.disposed) {
    return { ok: false, error: "The local app-server turn history is unavailable" };
  }
  const transport = connection.connection;
  try {
    const page = await connection.listThreadTurns(threadId, { cursor, itemsView: "notLoaded", limit: 50 });
    if (connection.disposed || connection.connection !== transport ||
        registry.getMaybeConnection("local") !== registered) {
      return { ok: false, error: "The app-server connection changed while loading turn history" };
    }
    if (!Array.isArray(page?.data) || page.data.length > 50 ||
        page.data.some(turn => !turn || typeof turn.id !== "string" ||
          !/^[A-Za-z0-9:._-]{1,256}$/.test(turn.id) ||
          !["inProgress", "completed", "failed", "interrupted", "cancelled"].includes(turn.status)) ||
        (page.nextCursor != null && (typeof page.nextCursor !== "string" ||
          page.nextCursor.length === 0 || page.nextCursor.length > 4096 || page.nextCursor === cursor))) {
      return { ok: false, error: "The app server returned invalid turn-history metadata" };
    }
    return { ok: true, json: { turns: page.data.map(turn => ({ turnId: turn.id, status: turn.status })),
      nextCursor: page.nextCursor ?? null } };
  } catch {
    return { ok: false, error: "The local app-server turn history could not be loaded" };
  }
}

// Rebind an existing idle local conversation's working directory through the
// dedicated native `thread/settings/update` route:
//   1. `thread/read` precheck (exact id, persisted local rollout, old cwd match,
//      truly idle — allowing saved ACP snapshots while the native turn is idle),
//   2. for `notLoaded` only, resume the exact same `threadId` without cwd
//      override or prompt, then revalidate exact old binding and idle state,
//   3. `thread/settings/update({ threadId, cwd: canonical })` without
//      unsubscribing loaded threads or mutating Desktop workspace storage
//      manually (native Desktop handles `thread/settings/updated`),
//   4. wait for the matching `thread/settings/updated` signal and confirm both
//      `thread/read` and durable rollout `thread_settings_applied` readback.
// Never edits SQLite/rollouts directly, starts a turn, copies ACP grants, or
// touches child sessions.
async function rebindAcpCheckout(owner, params, deps) {
  const nodePath = require("node:path");
  const nodeOs = require("node:os");
  const nodeFs = require("node:fs");
  const fsPromises = require("node:fs/promises");
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const execFileAsync = promisify(execFile);

  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return { ok: false, error: "A valid checkout rebind request is required" };
  }
  if (params.hostId !== undefined && params.hostId !== "local") {
    return { ok: false, error: "Only local conversations can be rebound" };
  }
  const threadId = params.threadId;
  if (typeof threadId !== "string" || !/^[A-Za-z0-9:._-]{1,256}$/.test(threadId)) {
    return { ok: false, error: "An exact local conversation is required" };
  }
  const isCleanAbsolute = value =>
    typeof value === "string" && value.length > 0 && value.length <= 4096 &&
    nodePath.isAbsolute(value) && !/[\0\r\n]/.test(value) && nodePath.normalize(value) === value;
  const previousProjectRoot = params.previousProjectRoot;
  const projectRoot = params.projectRoot;
  if (!isCleanAbsolute(previousProjectRoot)) {
    return { ok: false, error: "The previous checkout path is invalid" };
  }
  if (!isCleanAbsolute(projectRoot)) {
    return { ok: false, error: "The target checkout must be a canonical absolute directory" };
  }
  if (previousProjectRoot === projectRoot) {
    return { ok: false, error: "Choose a different checkout directory to rebind this conversation" };
  }

  const ambientRoots = new Set(["/", "/home", "/tmp", "/var", "/usr", "/etc", nodeOs.homedir()]);
  if (ambientRoots.has(projectRoot)) {
    return { ok: false, error: "Target checkout must be a project repository, not a system or home directory" };
  }

  // Walk every path segment so symlinked ancestors are rejected even before
  // touching Git or the app server.
  let rootInfo;
  try {
    const parts = projectRoot.split(nodePath.sep).filter(Boolean);
    let cursor = nodePath.sep;
    for (const part of parts) {
      cursor = nodePath.join(cursor, part);
      const step = await fsPromises.lstat(cursor, { bigint: true });
      if (step.isSymbolicLink()) {
        return { ok: false, error: "Target checkout must use its canonical path without symlink aliases" };
      }
      if (!step.isDirectory()) {
        return { ok: false, error: "Target checkout must be a real directory" };
      }
      rootInfo = step;
    }
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { ok: false, error: "The target checkout directory does not exist" };
    }
    return { ok: false, error: "The target checkout directory could not be verified" };
  }
  if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    return { ok: false, error: "Target checkout must be a canonical directory" };
  }
  let canonical;
  try {
    canonical = await fsPromises.realpath(projectRoot);
  } catch {
    return { ok: false, error: "The target checkout directory could not be resolved" };
  }
  if (canonical !== projectRoot) {
    return { ok: false, error: "Target checkout must use its canonical path without symlink aliases" };
  }

  const dotGit = nodePath.join(canonical, ".git");
  let gitEntry;
  try {
    gitEntry = await fsPromises.lstat(dotGit, { bigint: true });
  } catch {
    return { ok: false, error: "Target checkout must be the top level of a Git repository" };
  }
  if (gitEntry.isSymbolicLink() || !(gitEntry.isDirectory() || gitEntry.isFile()) ||
      (gitEntry.isFile() && (gitEntry.nlink !== 1n || gitEntry.size === 0n || gitEntry.size > 16384n))) {
    return { ok: false, error: "Target checkout does not have a valid Git metadata entry" };
  }

  const runGit = typeof deps?.runGit === "function"
    ? deps.runGit
    : async (cwd, args) => {
      const { stdout } = await execFileAsync("/usr/bin/git", ["-C", cwd, ...args], {
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 16 * 1024,
        windowsHide: true,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_REPLACE_OBJECTS: "1",
        },
      });
      return stdout;
    };

  let gitLines;
  try {
    const stdout = await runGit(canonical, ["rev-parse", "--show-toplevel", "--is-inside-work-tree", "--absolute-git-dir"]);
    gitLines = String(stdout).replace(/\r\n/g, "\n").trim().split("\n");
  } catch {
    return { ok: false, error: "Target checkout is not a readable Git repository" };
  }
  if (gitLines.length !== 3 || gitLines[1] !== "true" ||
      !nodePath.isAbsolute(gitLines[0]) || !nodePath.isAbsolute(gitLines[2])) {
    return { ok: false, error: "Target checkout must be the top level of a Git work tree" };
  }
  try {
    if (await fsPromises.realpath(gitLines[0]) !== canonical) {
      return { ok: false, error: "Target checkout must be the repository top level" };
    }
    const resolvedGitDir = await fsPromises.realpath(gitLines[2]);
    if (!(await fsPromises.lstat(resolvedGitDir)).isDirectory()) {
      return { ok: false, error: "Target checkout Git directory is invalid" };
    }
  } catch {
    return { ok: false, error: "Target checkout Git repository could not be verified" };
  }

  const rootIdentity = `${rootInfo.dev}:${rootInfo.ino}`;
  const gitEntryIdentity = `${gitEntry.dev}:${gitEntry.ino}`;

  if (owner?.hostId != null && owner.hostId !== "local") {
    return { ok: false, error: "Only local conversations can be rebound" };
  }
  const registry = owner?.appServerConnectionRegistry;
  const registered = registry?.getMaybeConnection?.("local");
  const shape = globalThis.__codexLinuxAcpConnectionShapeV1;
  const connection = shape && registered && typeof shape.adaptConnection === "function"
    ? shape.adaptConnection(registered)
    : registered;
  if (!connection || connection.hostId !== "local" ||
      typeof connection.isLocalAppServerConnection !== "function" ||
      connection.isLocalAppServerConnection() !== true ||
      !connection.connection || connection.disposed ||
      typeof connection.readThread !== "function" ||
      typeof connection.sendAppServerRequest !== "function" ||
      typeof connection.registerInternalNotificationHandler !== "function") {
    return { ok: false, error: "The local app-server connection is unavailable for checkout rebinding" };
  }
  const transport = connection.connection;
  let lifetime = null;
  if (typeof connection.captureRequestLifetime === "function") {
    try {
      lifetime = connection.captureRequestLifetime();
    } catch {
      return { ok: false, error: "The local app-server connection is not ready" };
    }
  }
  const assertConnectionCurrent = () => {
    if (registry.getMaybeConnection("local") !== registered ||
        connection.disposed || connection.connection !== transport ||
        connection.hostId !== "local" || connection.isLocalAppServerConnection() !== true) {
      throw new Error("CONNECTION_CHANGED");
    }
    if (typeof lifetime === "function") lifetime();
  };

  const inFlight = globalThis.__codexLinuxAcpRebindInFlightV1 ||
    (globalThis.__codexLinuxAcpRebindInFlightV1 = new Set());
  if (inFlight.has(threadId)) {
    return { ok: false, error: "A checkout rebind is already in progress for this conversation" };
  }
  inFlight.add(threadId);

  const readDurableRolloutCwd = async (rolloutPath) => {
    const info = await fsPromises.lstat(rolloutPath);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    if (await fsPromises.realpath(rolloutPath) !== rolloutPath) return null;
    const flags = nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NOFOLLOW || 0);
    const handle = await fsPromises.open(rolloutPath, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0) return null;
      const tailLimit = 512 * 1024;
      const start = Math.max(0, stat.size - tailLimit);
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      let text = buffer.subarray(0, offset).toString("utf8");
      if (start > 0) {
        const firstNewline = text.indexOf("\n");
        if (firstNewline === -1) return null;
        text = text.slice(firstNewline + 1);
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record && record.type === "event_msg" &&
            record.payload && record.payload.type === "thread_settings_applied" &&
            record.payload.thread_id === threadId &&
            record.payload.thread_settings &&
            typeof record.payload.thread_settings.cwd === "string") {
          return record.payload.thread_settings.cwd;
        }
      }
      return null;
    } finally {
      await handle.close();
    }
  };

  let unsubscribe = null;
  try {
    assertConnectionCurrent();
    const beforeReply = await connection.readThread(threadId, { includeTurns: false });
    assertConnectionCurrent();
    const beforeThread = beforeReply?.thread ?? beforeReply;
    if (!beforeThread || typeof beforeThread !== "object" || beforeThread.id !== threadId) {
      return { ok: false, error: "The existing local conversation could not be found" };
    }
    if (beforeThread.ephemeral === true) {
      return { ok: false, error: "Only persisted local conversations can be rebound" };
    }
    if (beforeThread.parentThreadId != null || beforeThread.attachedToThreadId != null) {
      return { ok: false, error: "Only top-level local conversations can be rebound" };
    }
    if (typeof beforeThread.cwd !== "string" || beforeThread.cwd !== previousProjectRoot) {
      return { ok: false, error: "The conversation's saved checkout no longer matches the previous binding" };
    }
    const statusType = beforeThread.status?.type;
    if (statusType === "active") {
      return { ok: false, error: "Cannot rebind checkout while the conversation is running" };
    }
    if (statusType !== "idle" && statusType !== "notLoaded") {
      return { ok: false, error: "Only an idle local conversation can be rebound" };
    }
    const rolloutPath = beforeThread.path;
    if (!isCleanAbsolute(rolloutPath)) {
      return { ok: false, error: "The conversation does not have a persisted local history to rebind" };
    }
    try {
      const rolloutInfo = await fsPromises.lstat(rolloutPath);
      if (rolloutInfo.isSymbolicLink() || !rolloutInfo.isFile() ||
          await fsPromises.realpath(rolloutPath) !== rolloutPath) {
        return { ok: false, error: "The conversation's persisted history file is invalid" };
      }
    } catch {
      return { ok: false, error: "The conversation does not have a persisted local history to rebind" };
    }

    let idleRace = false;
    let observedSettingsCwd = null;
    let settingsConfirmed = false;
    let wakeWaiter = null;
    unsubscribe = connection.registerInternalNotificationHandler((event) => {
      const evParams = event?.params;
      if (!evParams || evParams.threadId !== threadId) return;
      if (event.method === "turn/started" ||
          (event.method === "thread/status/changed" && evParams.status?.type === "active")) {
        idleRace = true;
        wakeWaiter?.();
        return;
      }
      if (event.method === "thread/settings/updated") {
        const updatedCwd = evParams.threadSettings?.cwd;
        if (typeof updatedCwd === "string") {
          observedSettingsCwd = updatedCwd;
          if (updatedCwd === canonical) {
            settingsConfirmed = true;
            wakeWaiter?.();
          }
        }
      }
    });

    // Re-verify target checkout identity immediately before mutating.
    try {
      const recheckRoot = await fsPromises.lstat(canonical, { bigint: true });
      const recheckGit = await fsPromises.lstat(dotGit, { bigint: true });
      if (recheckRoot.isSymbolicLink() || !recheckRoot.isDirectory() ||
          `${recheckRoot.dev}:${recheckRoot.ino}` !== rootIdentity ||
          await fsPromises.realpath(canonical) !== canonical ||
          recheckGit.isSymbolicLink() || !(recheckGit.isDirectory() || recheckGit.isFile()) ||
          `${recheckGit.dev}:${recheckGit.ino}` !== gitEntryIdentity) {
        return { ok: false, error: "The target checkout changed before rebinding" };
      }
    } catch {
      return { ok: false, error: "The target checkout is no longer available" };
    }

    assertConnectionCurrent();
    if (idleRace) {
      return { ok: false, error: "Conversation became active during checkout rebind" };
    }

    // For an unloaded thread, load the exact same threadId without cwd override
    // or prompt and revalidate exact old binding and idle state before updating.
    if (statusType === "notLoaded") {
      const resumed = typeof connection.resumeThread === "function"
        ? await connection.resumeThread(threadId)
        : await connection.sendAppServerRequest("thread/resume", { threadId, excludeTurns: true });
      assertConnectionCurrent();
      if (idleRace) {
        return { ok: false, error: "Conversation became active during checkout rebind" };
      }
      const resumedThread = resumed?.thread ?? resumed;
      if (!resumedThread || resumedThread.id !== threadId || resumedThread.ephemeral === true) {
        return { ok: false, error: "The local conversation could not be loaded for rebinding" };
      }
      if (resumedThread.status?.type === "active") {
        return { ok: false, error: "Cannot rebind checkout while the conversation is running" };
      }
      if (resumedThread.status?.type !== "idle") {
        return { ok: false, error: "Only an idle local conversation can be rebound" };
      }
      if (resumedThread.cwd !== previousProjectRoot) {
        return { ok: false, error: "The conversation's saved checkout changed while loading" };
      }
      if (resumedThread.path != null && resumedThread.path !== rolloutPath) {
        return { ok: false, error: "The conversation history path changed unexpectedly while loading" };
      }
    }

    assertConnectionCurrent();
    if (idleRace) {
      return { ok: false, error: "Conversation became active during checkout rebind" };
    }

    // Apply dedicated native `thread/settings/update` without unsubscribing.
    // The immediate RPC reply is `{}` and `thread/read` can still return the
    // old cwd until `thread/settings/updated` settles; wait for that signal and
    // then confirm both live `thread/read` and durable rollout persistence.
    await connection.sendAppServerRequest("thread/settings/update", { threadId, cwd: canonical });
    assertConnectionCurrent();
    if (idleRace) {
      return { ok: false, error: "Conversation became active during checkout rebind" };
    }

    const notificationTimeoutMs = typeof deps?.notificationTimeoutMs === "number" && deps.notificationTimeoutMs > 0
      ? deps.notificationTimeoutMs
      : 5000;
    if (!settingsConfirmed && !idleRace) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { wakeWaiter = null; resolve(); }, notificationTimeoutMs);
        wakeWaiter = () => { clearTimeout(timer); wakeWaiter = null; resolve(); };
      });
    }
    assertConnectionCurrent();
    if (idleRace) {
      return { ok: false, error: "Conversation became active during checkout rebind" };
    }
    if (observedSettingsCwd !== canonical) {
      return { ok: false, error: "The app server did not confirm the live working directory update" };
    }

    const maxReadbackAttempts = typeof deps?.maxReadbackAttempts === "number" && deps.maxReadbackAttempts >= 1
      ? deps.maxReadbackAttempts
      : 6;
    const readbackDelayMs = typeof deps?.readbackDelayMs === "number" && deps.readbackDelayMs >= 0
      ? deps.readbackDelayMs
      : 40;
    for (let attempt = 0; attempt < maxReadbackAttempts; attempt++) {
      assertConnectionCurrent();
      if (idleRace) {
        return { ok: false, error: "Conversation became active during checkout rebind" };
      }
      const afterReply = await connection.readThread(threadId, { includeTurns: false });
      assertConnectionCurrent();
      if (idleRace) {
        return { ok: false, error: "Conversation became active during checkout rebind" };
      }
      const afterThread = afterReply?.thread ?? afterReply;
      if (afterThread?.status?.type === "active") {
        return { ok: false, error: "Conversation became active during checkout rebind" };
      }
      if (afterThread && afterThread.id === threadId && afterThread.ephemeral !== true &&
          afterThread.status?.type === "idle" && afterThread.cwd === canonical &&
          afterThread.path === rolloutPath) {
        const durableCwd = await readDurableRolloutCwd(rolloutPath);
        assertConnectionCurrent();
        if (idleRace) {
          return { ok: false, error: "Conversation became active during checkout rebind" };
        }
        if (durableCwd === canonical) {
          return { ok: true, json: { projectRoot: canonical } };
        }
      }
      if (attempt + 1 < maxReadbackAttempts && readbackDelayMs > 0) {
        await new Promise((resolve) => { setTimeout(resolve, readbackDelayMs); });
      }
    }
    return { ok: false, error: "The updated checkout could not be confirmed as both live and persisted" };
  } catch (error) {
    if (error && (error.message === "CONNECTION_CHANGED" || error.name === "AbortError")) {
      return { ok: false, error: "The local app-server connection changed during checkout rebind" };
    }
    return { ok: false, error: "The local conversation checkout could not be rebound" };
  } finally {
    if (typeof unsubscribe === "function") {
      try { unsubscribe(); } catch {}
    }
    inFlight.delete(threadId);
  }
}

// One registration statement for the shared Linux host request bridge. The
// dispatcher reads the registry at request time and forwards the owning
// message handler to the router.
function hostRouteRegistrationSource() {
  const routes = Object.fromEntries(Object.entries(ROUTES).map(([action, route]) => [route,
    action === "turnHistory"
      ? { global: TURN_HISTORY_GLOBAL, action }
      : action === "rebindCheckout"
        ? { global: REBIND_CHECKOUT_GLOBAL, action }
        : { global: ROUTE_GLOBAL, action }]));
  return `\n;var codexLinuxAcpReadTurnHistory=${readAcpTurnHistory.toString()};` +
    `\n;globalThis.${TURN_HISTORY_GLOBAL}=async function(action,params,owner){return await codexLinuxAcpReadTurnHistory(owner,params)};` +
    `\n;var codexLinuxAcpRebindCheckout=${rebindAcpCheckout.toString()};` +
    `\n;globalThis.${REBIND_CHECKOUT_GLOBAL}=async function(action,params,owner){return await codexLinuxAcpRebindCheckout(owner,params)};` +
    registerHostRoutesSource(routes);
}

function applyAcpHostMainBridgePatch(source) {
  if (source.indexOf(HOST_MARKER) !== -1) {
    // The registered routes are reachable only through a complete shared host
    // bridge (message-route case plus dispatcher), so verify that too.
    const complete = countOccurrences(source, HOST_MARKER) === 1 &&
      source.includes(hostLoaderSource()) && source.includes(hostRouteRegistrationSource()) &&
      applyHostBridge(source) === source;
    if (!complete) {
      recordStrategy("acp-task-host-main-bridge", "none");
      warn("Existing ACP child-task host bridge is incomplete");
    } else {
      recordStrategy("acp-task-host-main-bridge", "already-applied");
    }
    return source;
  }
  if (source.includes("codexLinuxAcpReadTurnHistory") || source.includes(TURN_HISTORY_GLOBAL) ||
      source.includes("codexLinuxAcpRebindCheckout") || source.includes(REBIND_CHECKOUT_GLOBAL)) {
    recordStrategy("acp-task-host-main-bridge", "none");
    warn("Existing ACP child-task host bridge is incomplete");
    return source;
  }
  const bridged = applyHostBridge(source);
  if (bridged === null) {
    recordStrategy("acp-task-host-main-bridge", "none");
    warn("Could not isolate the host request message route");
    return source;
  }
  const patched = bridged + hostLoaderSource() + hostRouteRegistrationSource();
  if (countOccurrences(patched, HOST_MARKER) !== 1 || !patched.includes(hostRouteRegistrationSource())) {
    recordStrategy("acp-task-host-main-bridge", "none");
    warn("Could not verify the ACP child-task host bridge result");
    return source;
  }
  recordStrategy("acp-task-host-main-bridge", "upstream");
  return patched;
}

const descriptors = [
  {
    id: "acp-task-host-main-bridge",
    phase: "main-bundle",
    order: 20762,
    ciPolicy: "optional",
    skipDescription: "ACP child-task host bridge patch",
    apply: applyAcpHostMainBridgePatch,
  },
];

module.exports = {
  HOST_MARKER,
  ROUTE_GLOBAL,
  TURN_HISTORY_GLOBAL,
  REBIND_CHECKOUT_GLOBAL,
  ROUTE_PREFIX,
  ROUTES,
  FEATURE_DIR_ENV,
  STAGED_FEATURE_RELATIVE_DIR,
  RUNTIME_MODULE,
  COUNCIL_DEFAULTS_MODULE,
  hostLoaderSource,
  createLoadWitness,
  hostRouteRegistrationSource,
  readAcpTurnHistory,
  rebindAcpCheckout,
  applyAcpHostMainBridgePatch,
  descriptors,
};
