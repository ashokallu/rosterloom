"use strict";
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");


// Renderer half of the ACP child-task host bridge.
//
// Installs `globalThis.__codexLinuxAcpTaskUiBridge` for the task panel and
// shared composer. The panel marker must exist, but the bridge is appended
// to the shared composer bundle so new and existing tasks can read eligibility.
// It talks to the host only
// over the app's current request route (`vscode://codex/<route>`) through the
// bundle's own request module, which is captured from source here rather than
// hard-coded.
//
// The renderer never fabricates an agent, a session, or a child ID. Anything
// the host does not positively return is surfaced as an error.

const fs = require("node:fs");
const path = require("node:path");
const { createWebviewAssetEdits, listWebviewScriptAssets, stageCodexRequestWebviewAsset } = require("../../scripts/patches/lib/assets.js");
const { ROUTES } = require("./host-main-bridge.js");

const BRIDGE_MARKER = "codexLinuxAcpTaskUiHostBridgeV1";
// Set by the panel patch; the bridge is only installed alongside it.
const PANEL_MARKER = "codexLinuxAcpTaskUiV1";
const COMPOSER_MARKER = "codexLinuxAcpTurnPickerV1";
const PANEL_ASSET_PATTERN = /^local-conversation-page-[^.]+\.js$/;
const COMPOSER_ASSET_PATTERN = /^codex-composer-adapter-[^.]+\.js$/;
const BRIDGE_GLOBAL = "__codexLinuxAcpTaskUiBridge";

function warn(message) {
  console.warn(`WARN: ${message} - skipping ACP child-task host bridge renderer patch`);
}

// Renderer installer. Self-contained: no require(), no shell, no filesystem,
// no credentials, no provider list.
// The original 45s clock includes lazy host initialization and inventory.
// Expiry releases the UI wait but retains the real request until settlement.
const INVENTORY_TIMEOUT_MS = 45_000;

function rendererBridgeSource({ requestAsset, requestExportName, requestModuleId, requestChunkId, requireName,
    inventoryTimeoutMs = INVENTORY_TIMEOUT_MS,
    firstFlightGraceWindows = 3, initialEnabledForTests = false }) {
  const inventoryTimeout = Number.isSafeInteger(inventoryTimeoutMs) && inventoryTimeoutMs > 0
    ? inventoryTimeoutMs : INVENTORY_TIMEOUT_MS;
  const firstFlightGrace = Number.isSafeInteger(firstFlightGraceWindows)
    ? Math.min(Math.max(firstFlightGraceWindows, 0), 12) : 3;
  const requestLoader = requireName
    ? `${requireName}.e(${requestChunkId}).then(function(){return ${requireName}(${JSON.stringify(requestModuleId)});})`
    : `import(${JSON.stringify("./" + requestAsset)})`;
  return `
;(function ${BRIDGE_MARKER}(){
"use strict";
if(globalThis.${BRIDGE_GLOBAL}!==null&&typeof globalThis.${BRIDGE_GLOBAL}==="object")return;
var ROUTES=${JSON.stringify(ROUTES)};
var INVENTORY_TIMEOUT_MS=${inventoryTimeout};
var FIRST_FLIGHT_GRACE_WINDOWS=${firstFlightGrace};
var CATALOG_QUIET_MS=5*60*60*1000;
var acpStartupEnabled=${initialEnabledForTests === true ? "true" : "false"},acpStartupEpoch=0,acpStartupRevision=0,acpStartupError=null;
var acpStartups=new Map(),acpStatusFlights=new Map();
function acpGlobalStartupPending(){return acpStartups.get("global")??null;}
function acpChatStartupPending(key){return acpStartups.get(key)??null;}
var acpDefaultEnabled=acpStartupEnabled,acpChatEnabled=new Map();
function rememberChatAvailability(key,intent,enabled){
var effective=typeof enabled==="boolean"?enabled:null;
var previous=acpChatEnabled.get(key);
if(previous?.intent===intent&&previous.enabled===effective)return false;
if(!acpChatEnabled.has(key)&&acpChatEnabled.size>=4096)acpChatEnabled.delete(acpChatEnabled.keys().next().value);
acpChatEnabled.set(key,{intent:intent,enabled:effective});
return true;
}
function applyChatAvailabilitySnapshot(chats){
if(!chats||typeof chats!=="object")return false;
var changed=false,authoritative=new Set();
for(var key of Object.keys(chats)){
if(!/^[A-Za-z0-9:._-]{1,256}$/.test(key))continue;
var entry=chats[key];
if(!entry||typeof entry.chatIntent!=="boolean")continue;
authoritative.add(key);
if(rememberChatAvailability(key,entry.chatIntent,entry.chatEnabled))changed=true;
}
for(var key of acpChatEnabled.keys())if(!authoritative.has(key)){acpChatEnabled.delete(key);changed=true;}
return changed;
}
var startupReadyReported=false,startupReadyFlight=null,startupPriorityKinds=[],selectedStartupFlights=Object.create(null),selectedStartupCursor=0;
var requestPending=null;
function hostRequest(){
if(requestPending===null)requestPending=${requestLoader}.then(function(module){
var post=module&&module[${JSON.stringify(requestExportName)}];
if(typeof post!=="function")throw new Error("the host request module is unavailable");
return post;});
return requestPending;
}
function describe(error){return error&&typeof error.message==="string"&&error.message.length>0?error.message:String(error);}
function panelTimingOf(value){
if(value==null||typeof value!=="object")return null;
var out={};
var renderMs=Number(value.renderMs),listMs=Number(value.listMs);
if(isFinite(renderMs)&&renderMs>=0)out.renderMs=renderMs;
if(isFinite(listMs)&&listMs>=0)out.listMs=listMs;
if(Number.isSafeInteger(value.cards)&&value.cards>=0)out.cards=value.cards;
if(Number.isSafeInteger(value.rebuilt)&&value.rebuilt>=0)out.rebuilt=value.rebuilt;
return out.renderMs===undefined?null:out;
}
function sanitizeResumeTurnIds(value,resumed){
  if(resumed!==true||!Array.isArray(value))return undefined;
  var out=[],seen=new Set();
  for(var i=0;i<value.length;i++){
    var id=firstText(value[i]);
    if(id===null||id!==value[i]||!/^[A-Za-z0-9:._-]{1,256}$/.test(id))continue;
    if(seen.has(id)){var idx=out.indexOf(id);if(idx>=0)out.splice(idx,1);}
    seen.add(id);out.push(id);
  }
  return out.length>64?out.slice(-64):out;
}
function sanitizeRecoveryAction(value){
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  var out={allowed:value.allowed===true,reasonCode:firstText(value.reasonCode)?.slice(0,80)??"unknown",reason:typeof value.reason==="string"?value.reason.slice(0,512):""};
  if(typeof value.mode==="string")out.mode=value.mode.slice(0,48);
  if(typeof value.label==="string")out.label=value.label.slice(0,64);
  if(typeof value.manualOnly==="boolean")out.manualOnly=value.manualOnly;
  if(typeof value.requiresCloseFirst==="boolean")out.requiresCloseFirst=value.requiresCloseFirst;
  if(Object.prototype.hasOwnProperty.call(value,"grantsResumeAuthority"))out.grantsResumeAuthority=false;
  return out;
}
function sanitizeRecoveryDecision(value){
  if(!value||typeof value!=="object"||Array.isArray(value)||value.schema!==1)return undefined;
  var classes=["none","pre-dispatch-refusal","live-idle-nudge","prompt-free-reattach","bound-exceeded-partial-output","output-invalidated-hold","uncertain-delivery-live-or-bound","uncertain-delivery-drained","provider-drift","reconciliation-hold"];
  var deliverySet=["not-dispatched","observed","uncertain","unknown"];
  var transportSet=["live-open-idle","live-busy","bound-scope","closed-drained","unstarted","unproven"];
  if(classes.indexOf(value.recoveryClass)===-1||!value.proof||typeof value.proof!=="object"||!value.actions||typeof value.actions!=="object")return undefined;
  if(deliverySet.indexOf(value.proof.delivery)===-1||transportSet.indexOf(value.proof.transport)===-1)return undefined;
  var followUpNudge=sanitizeRecoveryAction(value.actions.followUpNudge);
  var resume=sanitizeRecoveryAction(value.actions.resume);
  var cancelOrCloseFence=sanitizeRecoveryAction(value.actions.cancelOrCloseFence);
  var closeForReplacement=sanitizeRecoveryAction(value.actions.closeForReplacement);
  var linkedReplacementReplay=sanitizeRecoveryAction(value.actions.linkedReplacementReplay);
  var linkedReplacementNewPrompt=sanitizeRecoveryAction(value.actions.linkedReplacementNewPrompt);
  if(!followUpNudge||!resume||!cancelOrCloseFence||!closeForReplacement||!linkedReplacementReplay||!linkedReplacementNewPrompt)return undefined;
  cancelOrCloseFence.grantsResumeAuthority=false;
  return{
    schema:1,
    recoveryClass:value.recoveryClass,
    summary:typeof value.summary==="string"?value.summary.slice(0,320):"",
    proof:{
      delivery:value.proof.delivery,
      transport:value.proof.transport,
      cleanupProven:value.proof.cleanupProven===true,
      partialOutput:value.proof.partialOutput===true,
      outputInvalidated:value.proof.outputInvalidated===true,
      checkoutReady:value.proof.checkoutReady===true,
      hasSuccessor:value.proof.hasSuccessor===true,
      queueBlocked:value.proof.queueBlocked===true,
      authorityMatches:value.proof.authorityMatches===true
    },
    actions:{
      followUpNudge:followUpNudge,
      resume:resume,
      cancelOrCloseFence:cancelOrCloseFence,
      closeForReplacement:closeForReplacement,
      linkedReplacementReplay:linkedReplacementReplay,
      linkedReplacementNewPrompt:linkedReplacementNewPrompt
    }
  };
}
function sanitizeChildResumeTurns(child){
  if(!child||typeof child!=="object"||Array.isArray(child))return child;
  var hasField=Object.prototype.hasOwnProperty.call(child,"resumeTurnIds");
  var clean=sanitizeResumeTurnIds(child.resumeTurnIds,child.resumed===true);
  var hasDecision=Object.prototype.hasOwnProperty.call(child,"recoveryDecision");
  var cleanDecision=hasDecision?sanitizeRecoveryDecision(child.recoveryDecision):undefined;
  var next=child;
  if(clean!==undefined&&clean.length>0){
    if(!Array.isArray(child.resumeTurnIds)||child.resumeTurnIds.length!==clean.length||!child.resumeTurnIds.every(function(id,i){return child.resumeTurnIds[i]===id;})){
      next=Object.assign({},next,{resumeTurnIds:clean});
    }
  }else if(hasField){
    next=Object.assign({},next);delete next.resumeTurnIds;
  }
  if(hasDecision){
    if(cleanDecision!==undefined){
      if(next===child)next=Object.assign({},next);
      next.recoveryDecision=cleanDecision;
    }else{
      if(next===child)next=Object.assign({},next);
      delete next.recoveryDecision;
    }
  }
  return next;
}
function firstText(){for(var i=0;i<arguments.length;i++){var value=arguments[i];if(typeof value==="string"&&value.trim().length>0)return value.trim();}return null;}
function validateGrantChoices(agentKinds,agentConfigs){
if(agentConfigs.length>64)return "ACP supports at most 64 choices per Send";
var counts=new Map();
for(var config of agentConfigs){
if(!config||typeof config!=="object"||agentKinds.indexOf(config.kind)===-1||
firstText(config.modelId)===null||firstText(config.effortId)===null||
firstText(config.catalogRevision)===null||firstText(config.runtimeRevision)===null)
return "each selected agent needs an exact model, effort, catalog revision, and runtime revision";
counts.set(config.kind,(counts.get(config.kind)||0)+1);
}
for(var kind of agentKinds){
var count=counts.get(kind)||0;
if(count===0)return kind+" needs at least one exact model and effort choice";
}
return null;
}
function validTurnId(value){var text=firstText(value);return text!==null&&text!=="unknown"&&/^[A-Za-z0-9:._-]{1,256}$/.test(text)?text:null;}
function replacementOutcome(value){
if(value===null||typeof value!=="object"||Array.isArray(value)||
(value.blocked!==true&&value.available!==false))return null;
return{available:value.available!==true?false:true,blocked:value.blocked===true,
code:firstText(value.code),reason:firstText(value.reason),action:firstText(value.action),
retryAt:firstText(value.retryAt),recoveryLabel:firstText(value.recoveryLabel),
successorChildId:firstText(value.successorChildId),
promptMessageId:firstText(value.promptMessageId),promptDigest:firstText(value.promptDigest),
promptObserved:value.promptObserved===true,safeToReplay:false,
promptText:typeof value.promptText==="string"?value.promptText.slice(0,4096):null};
}
function diagnosticSelection(value){
if(value==null)return[];
if(!Array.isArray(value)||value.length>64||value.some(function(item){return typeof item!=="string"||!/^[a-z][a-z0-9-]{0,63}$/.test(item);})||new Set(value).size!==value.length)return null;
return value.slice();
}
function confirmedDiagnostics(requested,echo){
return Array.isArray(echo)&&echo.length===requested.length&&new Set(echo).size===echo.length&&echo.every(function(item){return requested.indexOf(item)!==-1;});
}
function confirmedWorkspace(requested,echo){
if(requested==null)return echo==null;
return !!echo&&requested.path===echo.path&&requested.access===echo.access;
}
function confirmedOutputFolder(requested,echo){
if(requested==null)return echo==null;
return !!echo&&requested.path===echo.parentPath&&/^[0-9]+:[0-9]+$/.test(echo.parentIdentity||"");
}
// Prepare may refresh a selected catalog in the host. The original
// selection supplies every field except the freshly verified revisions.
function confirmedPreparedAgentConfigs(requested,echoed){
if(!Array.isArray(echoed)||echoed.length!==requested.length)return {configs:null};
var remaining=echoed.slice(), confirmed=[];
for(var config of requested){
var index=remaining.findIndex(function(echo){
return echo&&echo.kind===config.kind&&echo.modelId===config.modelId&&echo.effortId===config.effortId&&
(echo.fastMode===true)===(config.fastMode===true)&&
(echo.targetMode||"read-only")===(config.targetMode||"read-only")&&
(echo.accessMode||"sandboxed")===(config.accessMode||"sandboxed")&&
(echo.toolNetworkDisabled===true)===(config.toolNetworkDisabled===true)&&
(echo.deepSeekTeamwork===true)===(config.deepSeekTeamwork===true)&&
confirmedWorkspace(config.workspace,echo.assignedWorkspace)&&confirmedOutputFolder(config.outputFolder,echo.outputFolder);
});
if(index<0)return {configs:null,kind:config.kind};
var echo=remaining.splice(index,1)[0];
for(var field of ["catalogRevision","runtimeRevision"]){
if(echo[field]!==config[field]&&(typeof echo[field]!=="string"||!/^[0-9a-f]{64}$/.test(echo[field])))return {configs:null,kind:config.kind};
}
confirmed.push({...config,catalogRevision:echo.catalogRevision,runtimeRevision:echo.runtimeRevision});
}
return {configs:confirmed};
}
function trustedHostRequest(value){
if(value==null)return{ok:true,value:null};
if(typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(function(key){return key!=="accessMode"&&key!=="routeId"&&key!=="sharedBrowser";})||value.accessMode!=="trusted-full-host"||typeof value.routeId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.routeId)||(value.sharedBrowser!==undefined&&typeof value.sharedBrowser!=="boolean"))return{ok:false,error:"trusted host must name one exact route and trusted-full-host"};
return{ok:true,value:{accessMode:"trusted-full-host",routeId:value.routeId,sharedBrowser:value.sharedBrowser===true}};
}
function trustedHostsRequest(value,legacy){
if(value==null)return{ok:true,value:[]};
if(legacy!==null&&Array.isArray(value)&&value.length===0)return{ok:true,value:[]};
if(legacy!==null||!Array.isArray(value)||value.length>64)return{ok:false,error:"trustedHosts must be a bounded per-model selection"};
var keys=["agentKind","modelId","effortId","accessMode","routeId","sharedBrowser"],seen=new Set(),rows=[];
for(var i=0;i<value.length;i++){var item=value[i];
if(!item||typeof item!=="object"||Array.isArray(item)||Object.keys(item).some(function(key){return keys.indexOf(key)===-1;})||
typeof item.agentKind!=="string"||!/^[a-z][a-z0-9-]{0,63}$/.test(item.agentKind)||
firstText(item.modelId)!==item.modelId||item.modelId.length>256||firstText(item.effortId)!==item.effortId||item.effortId.length>128||
item.accessMode!=="trusted-full-host"||typeof item.routeId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(item.routeId)||
(item.sharedBrowser!==undefined&&typeof item.sharedBrowser!=="boolean"))
return{ok:false,error:"each trustedHosts choice needs an exact agent, model, effort and route"};
var key=JSON.stringify([item.agentKind,item.modelId,item.effortId]);if(seen.has(key))return{ok:false,error:"trustedHosts contains a duplicate tuple"};seen.add(key);
rows.push({agentKind:item.agentKind,modelId:item.modelId,effortId:item.effortId,accessMode:item.accessMode,routeId:item.routeId,sharedBrowser:item.sharedBrowser===true});}
return{ok:true,value:rows};
}
// The owner's shared-browser grant names the exact agent tuples that may use
// the confined browser. The panel collects it beside the agent selection and
// it crosses to the host with the same submission, so the host commits one
// grant rather than a browser flag an agent could ask for on its own. The
// tuples are exact: a kind, a model and an effort, never a wildcard.
function browserAgentsRequest(value){
if(value==null)return[];
if(!Array.isArray(value)||value.length>64)return null;
var seen=new Set(),rows=[];
for(var i=0;i<value.length;i++){var item=value[i];
if(!item||typeof item!=="object"||Array.isArray(item))return null;
var keys=Object.keys(item);
if(keys.length!==3||keys.indexOf("kind")===-1||keys.indexOf("modelId")===-1||keys.indexOf("effortId")===-1)return null;
if(typeof item.kind!=="string"||!/^[a-z][a-z0-9-]{0,31}$/.test(item.kind))return null;
if(typeof item.modelId!=="string"||firstText(item.modelId)!==item.modelId||item.modelId.length>256)return null;
if(typeof item.effortId!=="string"||firstText(item.effortId)!==item.effortId||item.effortId.length>128)return null;
var key=JSON.stringify([item.kind,item.modelId,item.effortId]);if(seen.has(key))return null;seen.add(key);
rows.push({kind:item.kind,modelId:item.modelId,effortId:item.effortId});}
return rows;
}
// The host must confirm the exact browser tuples the owner selected. The host
// sorts them, so the comparison is by tuple and not by position.
function confirmedBrowserAgents(requested,echo){
if(!Array.isArray(echo)||echo.length!==requested.length)return false;
return requested.every(function(row){return echo.some(function(item){return item&&item.kind===row.kind&&item.modelId===row.modelId&&item.effortId===row.effortId;});});
}
function trustedHostsConfirmed(requested,echo,legacy,committed,threadId,turnId){
if(legacy!==null&&requested.length===0)return true;
if(echo==null)return requested.length===0;
if(!Array.isArray(echo)||echo.length!==requested.length)return false;
return requested.every(function(row){return echo.some(function(item){var selected=committed?trustedHostSelection(item):null;return item&&item.agentKind===row.agentKind&&item.modelId===row.modelId&&item.effortId===row.effortId&&item.accessMode===row.accessMode&&item.routeId===row.routeId&&
item.launchState==="ready"&&typeof item.runtimeDigest==="string"&&/^[a-f0-9]{64}$/.test(item.runtimeDigest)&&firstText(item.launchReason)!==null&&(!committed||selected!==null&&selected.taskId===threadId&&selected.turnId===turnId);});});
}
function trustedHostRoute(value){
if(!value||typeof value!=="object"||Array.isArray(value)||typeof value.routeId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.routeId)||typeof value.agentKind!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.agentKind)||!Array.isArray(value.accessModes)||value.accessModes.indexOf("trusted-full-host")===-1||typeof value.selectable!=="boolean"||typeof value.runtimeDigest!=="string"||!/^[a-f0-9]{64}$/.test(value.runtimeDigest)||!["ready","held"].includes(value.launchState)||firstText(value.launchReason)===null)return null;
var targets=value.targetModes===undefined?["read-only"]:value.targetModes;
if(!Array.isArray(targets)||targets.some(function(mode){return !["read-only","isolated-worktree","current-branch"].includes(mode);})||new Set(targets).size!==targets.length)return null;
return{routeId:firstText(value.routeId),agentKind:firstText(value.agentKind),accessModes:value.accessModes.slice(),targetModes:targets.slice(),selectable:value.selectable,runtimeDigest:value.runtimeDigest,launchState:value.launchState,launchReason:firstText(value.launchReason)};
}
function trustedHostSelection(value){
if(value==null)return null;
if(typeof value!=="object"||Array.isArray(value)||value.accessMode!=="trusted-full-host"||firstText(value.selectionId)===null||firstText(value.routeId)===null||firstText(value.agentKind)===null||firstText(value.modelId)===null||firstText(value.effortId)===null||firstText(value.taskId)===null||firstText(value.turnId)===null||!Number.isSafeInteger(value.ownerEpoch)||value.ownerEpoch<1||typeof value.runtimeDigest!=="string"||!/^[a-f0-9]{64}$/.test(value.runtimeDigest)||firstText(value.createdAt)===null||!Number.isFinite(value.expiresAt)||!["ready","held","revoked"].includes(value.launchState)||firstText(value.launchReason)===null)return null;
return{selectionId:firstText(value.selectionId),accessMode:"trusted-full-host",routeId:firstText(value.routeId),agentKind:firstText(value.agentKind),modelId:firstText(value.modelId),effortId:firstText(value.effortId),taskId:firstText(value.taskId),turnId:firstText(value.turnId),ownerEpoch:value.ownerEpoch,runtimeDigest:firstText(value.runtimeDigest),createdAt:firstText(value.createdAt),expiresAt:value.expiresAt,revokedAt:firstText(value.revokedAt),revokedReason:firstText(value.revokedReason),launchState:value.launchState,launchReason:firstText(value.launchReason)};
}
function trustedHostConfirmed(requested,echo){
if(requested==null)return echo==null;
if(!echo||echo.accessMode!==requested.accessMode||echo.routeId!==requested.routeId||typeof echo.agentKind!=="string"||typeof echo.modelId!=="string"||typeof echo.effortId!=="string"||!["ready","held"].includes(echo.launchState)||firstText(echo.launchReason)===null)return false;
return true;
}
function normalize(response){
if(response===null||typeof response!=="object"||Array.isArray(response))return{ok:false,error:"the host returned no usable response",transportFailure:true};
var json=response.json!==null&&typeof response.json==="object"&&!Array.isArray(response.json)?response.json:null;
if(response.ok===false||(json!==null&&json.ok===false)){
var refused=response.ok===false?response:json;
var childId=firstText(refused&&refused.childId),status=firstText(refused&&refused.status),messageId=firstText(refused&&refused.messageId,refused&&refused.promptMessageId),delivery=firstText(refused&&refused.delivery),code=firstText(refused&&refused.code);
var replacement=replacementOutcome(refused&&refused.replacement);return{ok:false,error:firstText(response.error,json&&json.error,response.message,"the host refused the request"),...(childId===null?{}:{childId:childId}),...(status===null?{}:{status:status}),...(messageId===null?{}:{messageId:messageId}),...(delivery===null?{}:{delivery:delivery}),...(code===null?{}:{code:code}),...(response.deduplicated===true?{deduplicated:true}:{}),...(json!==null&&json.deduplicated===true?{deduplicated:true}:{}),...(refused&&refused.uncertain===true?{uncertain:true}:{}),...(refused&&refused.intentPersistenceUncertain===true?{intentPersistenceUncertain:true}:{}),...(json&&Object.prototype.hasOwnProperty.call(json,"credentialExpiry")?{credentialExpiry:json.credentialExpiry}:{}),...(json&&json.authRefresh?{authRefresh:authState(json.authRefresh)}:{}),...(replacement===null?{}:{replacement:replacement})};
}
return{ok:true,json:json===null?{}:json,...(response.deduplicated===true?{deduplicated:true}:{}),...(json!==null&&json.deduplicated===true?{deduplicated:true}:{})};
}
function taskAttentionAlerts(action,payload){
var conversationId=payload?.conversationId,write=action==="setTaskAttentionAlerts";
if(typeof conversationId!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(conversationId)||
(write&&(typeof payload.enabled!=="boolean"||(payload.short!==undefined&&typeof payload.short!=="boolean")||
  (payload.short===true&&!payload.enabled))))return Promise.resolve(bridgeError("an exact task and preference are required"));
var params={conversationId:conversationId};
if(write){params.enabled=payload.enabled;if(payload.short===true)params.short=true;}
return call(action,params).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
var short=json?.short===true;
if(json?.conversationId!==conversationId||typeof json.enabled!=="boolean"||
  (json.short!==undefined&&typeof json.short!=="boolean")||(short&&!json.enabled)||
  (write&&(json.enabled!==params.enabled||short!==(params.short===true))))
return bridgeError("the host did not confirm the task's attention alerts preference");
return short?{conversationId:conversationId,enabled:true,short:true}:{conversationId:conversationId,enabled:json.enabled};
});
}
// Opaque authz invalidation channel (Phase 5B). One stored-state subscription
// per conversation re-arms on every settlement; the only cross-IPC payload is
// { authzGeneration } (plus a benign heartbeat), never root identities or
// trust metadata. Display surfaces call the stored read route only: this
// channel cannot dispatch work, start ACP or refresh auth (B11).
var councilAuthzListeners=[],councilAuthzRefCount=new Map(),councilAuthzArmed=new Set(),councilAuthzRetry=new Map(),councilAuthzBurst=new Map(),councilAuthzLastGen=null;
// Long-poll discipline for the Council activity authorization subscription.
//
// The host answers a caller that has no viewer authority immediately, so a
// fulfilled denial (or any reply that does not confirm the subscription) must
// never re-arm the poll: that turns one denied request into a tight host loop.
// A denial purges the stale view and backs off like a transport failure; only
// a confirmed subscription re-arms at once.
//
// A burst of replies is bounded by a short backoff, never by the denial
// backoff: while the poll is parked the host holds no subscriber, so a long
// park would hide a revocation until the poll resumes.
var COUNCIL_AUTHZ_RETRY_MS=15000;
var COUNCIL_AUTHZ_BURST_MS=1000;
var COUNCIL_AUTHZ_MIN_HOLD_MS=1000;
var COUNCIL_AUTHZ_MAX_RAPID=5;
var councilAuthzRapid=new Map();
// A host invalidation advances the shared generation and stays global. A
// renderer-local purge (this caller lost authority for one task) is scoped to
// that conversation and is marked as a purge: it must not clear another
// task's view, and it must cancel that view's reads.
function signalCouncilAuthzInvalidation(authzGeneration,scope){
if(!Number.isSafeInteger(authzGeneration))return;
var detail={authzGeneration:authzGeneration};
if(scope&&typeof scope.conversationId==="string")detail.conversationId=scope.conversationId;
if(scope&&scope.purge===true)detail.purge=true;
try{
if(typeof document!=="undefined"&&document&&typeof document.dispatchEvent==="function"&&typeof CustomEvent==="function")
document.dispatchEvent(new CustomEvent("codex-council-activity-authz-invalidated",{detail:detail}));
}catch(_){/* A detached renderer has no listeners. */}
for(var i=0;i<councilAuthzListeners.length;i++){try{councilAuthzListeners[i]({authzGeneration:detail.authzGeneration,conversationId:detail.conversationId,purge:detail.purge});}catch(_){}}
}
function observeCouncilAuthzGeneration(authzGeneration,heartbeat){
if(!Number.isSafeInteger(authzGeneration))return;
if(councilAuthzLastGen===null){
councilAuthzLastGen=authzGeneration;
if(!heartbeat)signalCouncilAuthzInvalidation(authzGeneration);
return;
}
if(authzGeneration>councilAuthzLastGen){
councilAuthzLastGen=authzGeneration;
signalCouncilAuthzInvalidation(authzGeneration);
return;
}
if(!heartbeat&&authzGeneration===councilAuthzLastGen)signalCouncilAuthzInvalidation(authzGeneration);
}
// "confirmed" is the only reply that proves the host still holds the
// subscription. A reply that carries an error is a denial; anything else is
// malformed. Neither is a confirmation, and neither may re-arm the poll.
function councilAuthzReplyKind(result){
if(!result||typeof result!=="object")return "malformed";
if(typeof result.error==="string"&&result.error.length>0)return "denied";
if(!Number.isSafeInteger(result.authzGeneration))return "malformed";
return "confirmed";
}
// The caller is not authorized for this task any more: the last rendered view
// is stale for this caller and must not survive the denial.
function purgeCouncilAuthzView(conversationId){
signalCouncilAuthzInvalidation(Number.isSafeInteger(councilAuthzLastGen)?councilAuthzLastGen:0,{conversationId:conversationId,purge:true});
}
function scheduleCouncilAuthzRetry(conversationId){
if((councilAuthzRefCount.get(conversationId)||0)<=0)return;
if(councilAuthzRetry.get(conversationId)!=null)return;
if(typeof setTimeout!=="function")return;
councilAuthzRetry.set(conversationId,setTimeout(function(){
councilAuthzRetry.delete(conversationId);
councilAuthzRapid.delete(conversationId);
if((councilAuthzRefCount.get(conversationId)||0)>0)pollCouncilActivityAuthzSubscription(conversationId);
},COUNCIL_AUTHZ_RETRY_MS));
}
// The burst backoff is short on purpose. The host holds no subscriber while
// the poll is parked, so a long park would keep a revocation unobserved.
function scheduleCouncilAuthzBurst(conversationId){
if((councilAuthzRefCount.get(conversationId)||0)<=0)return;
if(councilAuthzBurst.get(conversationId)!=null)return;
if(typeof setTimeout!=="function")return;
councilAuthzBurst.set(conversationId,setTimeout(function(){
councilAuthzBurst.delete(conversationId);
councilAuthzRapid.delete(conversationId);
if((councilAuthzRefCount.get(conversationId)||0)>0)pollCouncilActivityAuthzSubscription(conversationId);
},COUNCIL_AUTHZ_BURST_MS));
}
function pollCouncilActivityAuthzSubscription(conversationId){
if((councilAuthzRefCount.get(conversationId)||0)<=0||councilAuthzArmed.has(conversationId))return;
if(councilAuthzRetry.get(conversationId)!=null||councilAuthzBurst.get(conversationId)!=null)return;
councilAuthzArmed.add(conversationId);
var startedAt=Date.now();
bridge.subscribeCouncilActivityAuthzInvalidation({conversationId:conversationId}).then(function(result){
councilAuthzArmed.delete(conversationId);
if(councilAuthzReplyKind(result)!=="confirmed"){
// Not a confirmation: purge the stale view and back off instead of re-arming
// into an immediate denial loop.
purgeCouncilAuthzView(conversationId);
scheduleCouncilAuthzRetry(conversationId);
return;
}
var rapid=Date.now()-startedAt<COUNCIL_AUTHZ_MIN_HOLD_MS;
var rapidCount=rapid?(councilAuthzRapid.get(conversationId)||0)+1:0;
councilAuthzRapid.set(conversationId,rapidCount);
observeCouncilAuthzGeneration(result.authzGeneration,result.heartbeat===true);
if(rapidCount>=COUNCIL_AUTHZ_MAX_RAPID){scheduleCouncilAuthzBurst(conversationId);return;}
if((councilAuthzRefCount.get(conversationId)||0)>0)pollCouncilActivityAuthzSubscription(conversationId);
},function(){
councilAuthzArmed.delete(conversationId);
scheduleCouncilAuthzRetry(conversationId);
});
}
function armCouncilActivityAuthzSubscription(conversationId){
if(typeof conversationId!=="string"||conversationId.length===0)return;
councilAuthzRefCount.set(conversationId,(councilAuthzRefCount.get(conversationId)||0)+1);
pollCouncilActivityAuthzSubscription(conversationId);
}
function stopCouncilActivityAuthzSubscription(conversationId){
if(typeof conversationId!=="string"||conversationId.length===0)return;
var next=(councilAuthzRefCount.get(conversationId)||0)-1;
if(next>0){councilAuthzRefCount.set(conversationId,next);return;}
councilAuthzRefCount.delete(conversationId);
councilAuthzRapid.delete(conversationId);
var retry=councilAuthzRetry.get(conversationId);
if(retry!=null){clearTimeout(retry);councilAuthzRetry.delete(conversationId);}
var burst=councilAuthzBurst.get(conversationId);
if(burst!=null){clearTimeout(burst);councilAuthzBurst.delete(conversationId);}
}
function onCouncilActivityAuthzInvalidation(listener){
if(typeof listener!=="function")return function(){};
councilAuthzListeners.push(listener);
return function(){var index=councilAuthzListeners.indexOf(listener);if(index>=0)councilAuthzListeners.splice(index,1);};
}
function call(action,params){
var storedRead=action==="turnHistory"||(!acpStartupEnabled&&acpGlobalStartupPending()===null&&
  (action==="read"||(action==="list"&&params?.grantOnly!==true)));
if((!acpStartupEnabled||acpGlobalStartupPending()!==null)&&!storedRead&&!["interruptTurn","reconcileSession","setAcpStartupEnabled","acpStartupStatus","readAcpCouncilLayout","writeAcpCouncilLayout","abortGrant","revokeGrant","disablePlanAutoApproval","readAutopilotMode","setAutopilotMode","readCouncilProductionMode","setCouncilProductionMode","readQueuedFollowUpText","deleteQueuedFollowUp","chooseFolder","projectCouncilPresence","rebindCheckout","readCouncilActivityView","subscribeCouncilActivityAuthzInvalidation"].includes(action))
return Promise.resolve({ok:false,error:"ACP is off; enable it to use the council"});
var preparing=action==="prepareGrant";
if(preparing)foregroundGrantRequests++;
// Only grant preparation opts in to reply expiry: Send abandons it after at most
// 120 s yet keeps listening so a late intent can be aborted, and the host stops
// preparing after its 70 s preparation deadline. A lost reply must not hold the
// foreground counter forever. Sends, observation waits, sign-in and discovery
// stay unbounded here.
var options={params:params===null||typeof params!=="object"?{}:params};
if(preparing)options.replyTimeoutMs=300000;
var request=hostRequest().then(function(post){return post(ROUTES[action],options);}).then(normalize,function(error){requestPending=null;return{ok:false,error:describe(error),transportFailure:true};});
return preparing?request.finally(function(){
if(--foregroundGrantRequests===0)scheduleStartupCatalogs([]);
}):request;
}
function rejectUnconfirmedPreparation(intentId,kind){
var message="the host did not confirm this pre-submit ACP selection";
if(typeof kind==="string"&&/^[a-z][a-z0-9-]{0,31}$/.test(kind))
message+=" for "+(kind==="mcode"?"MiniMax Code":kind)+". Review its selected model, effort, access and workspace.";
if(intentId===null||intentId.length>256)return Promise.resolve(bridgeError(message));
var abort=call("abortGrant",{intentId:intentId,reason:"pre-submit selection readback did not match"}).then(function(result){
return result.ok&&result.json.aborted===true&&firstText(result.json.intentId)===intentId;
});
if(typeof setTimeout!=="function"||typeof clearTimeout!=="function")return abort.then(function(ok){return bridgeError(message+(ok?"":"; intent cleanup was not confirmed"));});
var timer;
return Promise.race([abort,new Promise(function(resolve){timer=setTimeout(function(){resolve(false);},5000);})]).then(function(ok){
clearTimeout(timer);return bridgeError(message+(ok?"":"; intent cleanup was not confirmed"));
});
}
var admitted=[];
var inventory=[];
var unavailable=null;
var agyConnectUnavailable="Open Antigravity settings and expand Auth help for terminal sign-in.";
var agyConnectAdmitted="AGY is ready.";
function authState(value){
if(!value||value.supported!==true||typeof value.automatic!=="boolean")return null;
var states=["unknown","current","refreshing","refreshed","needs-login","retry-later","paused"];
var result={supported:true,automatic:value.automatic,status:states.includes(value.status)?value.status:"unknown",ownerLoginRequired:value.ownerLoginRequired===true,cleanupUnconfirmed:value.cleanupUnconfirmed===true};
["expiresAt","lastCheckedAt","lastRefreshedAt"].forEach(function(key){if(typeof value[key]==="string"&&isFinite(Date.parse(value[key])))result[key]=value[key];});
if(typeof value.reasonCode==="string"&&/^[A-Z_]{1,80}$/.test(value.reasonCode))result.reasonCode=value.reasonCode;
return result;
}
// Every sign-in update is recorded for the account as well as the visible row,
// so a project without that row loaded cannot drop it. A row missing from the
// active inventory is therefore read back from this record.
function knownAuth(kind){return inventory.find(function(row){return row.kind===kind;})||accountAuth[kind]||null;}
function recordAccountAuth(kind,row){
authVersions[kind]=(authVersions[kind]||0)+1;
accountAuth[kind]={version:authVersions[kind],authRefresh:row.authRefresh,credentialExpiry:row.credentialExpiry};
}
function updateAuth(kind,value,expiry){
var beforeSignature=signaledInventorySignature;
function update(row){if(row.kind!==kind)return row;var next=Object.assign({},row,{authRefresh:authState(value)});if(expiry!==undefined){var normalized=normalizeAgent(Object.assign({},next,{credentialExpiry:expiry}),false);next.credentialExpiry=normalized?normalized.row.credentialExpiry:null;}return next;}
recordAccountAuth(kind,update(inventory.find(function(row){return row.kind===kind;})||Object.assign({kind:kind,label:kind},accountAuth[kind])));
inventory=inventory.map(update);admitted=admitted.map(update);
if(beforeSignature===null||inventorySemanticSignature()!==beforeSignature)signalInventory();
}
function agyConnectPhase(value){var phase=value&&typeof value==="object"&&typeof value.phase==="string"?value.phase:"";return /^[a-z][a-z-]{0,31}$/.test(phase)?phase:"unavailable";}
var agentRefreshPromise=null;
var inventoryFlight=null,authStatusFlight=null,operationSequence=0,modelOperations=Object.create(null),authVersions=Object.create(null),accountAuth=Object.create(null),authChoices=Object.create(null);
var STARTUP_BACKOFF_MS=[1000,2000,5000];
var agentLoaded=false,agentStartupPending=false,hostStartupPending=false,startupReadinessManaged=false,startupRefreshTimer=null,startupRefreshDelayMs=STARTUP_BACKOFF_MS[0],startupRefreshTimerDelayMs=0,startupRefreshDeferredHidden=false,unchangedStartupPolls=0,slowPiPolls=0,piInventoryFlight=null,pausePolicyRevision=null,pausePolicyPoll=null,signaledInventorySignature=null;
var agentProjectRoot=null,agentStates=null,projectInventories=new Map();
function projectInventorySnapshot(){return{agentStates:agentStates,agents:inventory.slice(),eligibleAgents:admitted.slice(),
unavailableReason:unavailable,ready:agentLoaded,initializing:agentStartupPending,hostStartupPending:hostStartupPending,
authVersions:Object.assign({},authVersions)};}
// Sign-in state belongs to the account, not the project. A restored project
// snapshot older than an agent's latest sign-in update takes that update from
// the account record, whichever projects were shown in between. Nothing is
// fetched, and a newer expired or signed-out result is carried just the same.
function carryAccountAuth(rows,seen){return rows.map(function(row){
var latest=row&&accountAuth[row.kind];
if(!latest||latest.version<=((seen&&seen[row.kind])||0))return row;
var next=Object.assign({},row);
["authRefresh","credentialExpiry"].forEach(function(key){if(key in row&&latest[key]!==undefined)next[key]=latest[key];});return next;});}
var agentAttempted=false;
var modelRefreshes=Object.create(null),modelRefreshKeys=Object.create(null),modelRefreshModes=Object.create(null);
var modelSuccessAt=Object.create(null),modelInventoryUpdatedAtMs=0;
// Recheck retained catalogs and bootstrap missing catalogs only after the
// host verifies the runtime. Keep background concurrency and retries bounded.
var rendererStartedAt=Date.now(),startupCatalogSeen=new Map(),startupCatalogQueue=[],startupCatalogTimer=null,foregroundGrantRequests=0;
function inQuietWindow(observedAt){return Number.isFinite(observedAt)&&observedAt>0&&Date.now()>=observedAt&&Date.now()-observedAt<CATALOG_QUIET_MS;}
function startupCatalogNeedsRefresh(row){
if(!row||row.kind==="pi")return false; // Pi owns its provider discovery and retry lifecycle.
if(row.catalogBootstrapReady===true&&["model-discovery-required","readiness-check-timed-out"].includes(row.status))return true;
var observed=Date.parse(row.modelDiscovery&&row.modelDiscovery.observedAt);
return row.eligible===true&&Number.isFinite(observed)&&observed<rendererStartedAt&&
  (Number.isFinite(row.modelDiscovery?.limitedUntilMs)?Date.now()>=row.modelDiscovery.limitedUntilMs:!inQuietWindow(observed));
}
function startupCatalogRetryable(reason){
return typeof reason==="string"&&!/credential|auth|confinement|identity|revision|signature|cleanup/i.test(reason)&&
/timed? out|timeout|did not finish within|request still running|temporarily unavailable|network error|connection reset|rate limit/i.test(reason);
}
function scheduleStartupCatalogs(rows){
if(startupReadinessManaged||!acpStartupEnabled||acpGlobalStartupPending()!==null||typeof setTimeout!=="function")return;
var root=agentProjectRoot,seen=startupCatalogSeen.get(root);
startupCatalogQueue=startupCatalogQueue.filter(function(entry){return entry.root===root&&entry.epoch===acpStartupEpoch;});
if(!seen){seen=new Set();startupCatalogSeen.set(root,seen);if(startupCatalogSeen.size>16)startupCatalogSeen.delete(startupCatalogSeen.keys().next().value);}
rows.forEach(function(row){
if(!startupCatalogNeedsRefresh(row)||seen.has(row.kind)||
agentStates&&["disabled","paused"].includes(agentStates[row.kind])||
startupCatalogQueue.some(function(entry){return entry.root===root&&entry.kind===row.kind;}))return;
startupCatalogQueue.push({root:root,kind:row.kind,epoch:acpStartupEpoch});
});
if(startupCatalogQueue.length&&startupCatalogTimer===null){
startupCatalogTimer=setTimeout(pumpStartupCatalogs,0);
if(startupCatalogTimer&&typeof startupCatalogTimer.unref==="function")startupCatalogTimer.unref();
}
}
function pumpStartupCatalogs(){
startupCatalogTimer=null;
if(startupReadinessManaged){startupCatalogQueue=[];return;}
if(foregroundGrantRequests>0||Object.keys(modelRefreshKeys).some(function(kind){return modelRefreshKeys[kind]==="send";}))return;
startupCatalogQueue.sort(function(a,b){
var x=startupPriorityKinds.indexOf(a.kind),y=startupPriorityKinds.indexOf(b.kind);
return (x<0?startupPriorityKinds.length:x)-(y<0?startupPriorityKinds.length:y);
});
while(startupCatalogQueue.length){
var entry=startupCatalogQueue.shift();
if(!acpStartupEnabled||acpGlobalStartupPending()!==null||entry.epoch!==acpStartupEpoch||entry.root!==agentProjectRoot)continue;
var seen=startupCatalogSeen.get(entry.root),row=inventory.find(function(item){return item.kind===entry.kind;});
if(!seen||(seen.has(entry.kind)&&entry.retry!==true)||!startupCatalogNeedsRefresh(row)||
agentStates&&["disabled","paused"].includes(agentStates[entry.kind]))continue;
seen.add(entry.kind);
(function(entry){Promise.resolve().then(function(){return bridge.refreshAgentModels({kind:entry.kind,startup:true});}).then(function(result){
if(result&&result.superseded===true)startupCatalogSeen.get(entry.root)?.delete(entry.kind);
else if(result?.retryAfterMs>0||entry.retry!==true&&startupCatalogRetryable(result&&(result.error||result.warning))){
var deferred=result?.retryAfterMs>0;
var retry=setTimeout(function(){
if(!acpStartupEnabled||acpGlobalStartupPending()!==null||entry.epoch!==acpStartupEpoch||entry.root!==agentProjectRoot||
startupCatalogQueue.some(function(next){return next.root===entry.root&&next.kind===entry.kind;}))return;
if(deferred&&entry.retry!==true)startupCatalogSeen.get(entry.root)?.delete(entry.kind);
startupCatalogQueue.push({root:entry.root,kind:entry.kind,epoch:entry.epoch,retry:!deferred||entry.retry===true});
if(startupCatalogTimer===null){startupCatalogTimer=setTimeout(pumpStartupCatalogs,0);
if(startupCatalogTimer&&typeof startupCatalogTimer.unref==="function")startupCatalogTimer.unref();}
},result?.retryAfterMs||5000);
if(retry&&typeof retry.unref==="function")retry.unref();
}
},function(){}).then(function(){
scheduleStartupCatalogs(inventory);
});})(entry);
}
}
// What the clock changes about each stored deadline: the expired side, and the
// countdown minute inside the 30-minute warning window. A passive poll that
// reads the same deadline signals nothing, so the clock has to repaint it.
var signaledExpiryClock="";
function expiryClock(){var now=Date.now();return inventory.map(function(row){var left=Date.parse(row.credentialExpiry?.expiresAt??"")-now;return Number.isFinite(left)?row.kind+":"+(left<=0?"expired":left<=1800000?"soon"+Math.ceil(left/60000):"ok"):"";}).join("|");}
function semanticAgentRow(row){
if(!row||typeof row!=="object")return row;
var copy=Object.assign({},row);
delete copy.catalogRefreshedAtMs;
delete copy.availableModelCatalogObservedAt;
if(copy.modelDiscovery&&typeof copy.modelDiscovery==="object"){
var md=Object.assign({},copy.modelDiscovery);
delete md.observedAt;
if(Number.isFinite(md.limitedUntilMs))md.limitedExpired=Date.now()>=md.limitedUntilMs;
copy.modelDiscovery=md;
}
if(copy.credentialExpiry&&typeof copy.credentialExpiry==="object"){
var ce=Object.assign({},copy.credentialExpiry);
delete ce.observedAt;
copy.credentialExpiry=ce;
}
if(copy.authRefresh&&typeof copy.authRefresh==="object"){
var ar=Object.assign({},copy.authRefresh);
delete ar.lastCheckedAt;
copy.authRefresh=ar;
}
return copy;
}
function sortedObjectEntries(value){
if(!value||typeof value!=="object")return null;
return Object.keys(value).sort().map(function(key){return[key,value[key]];});
}
function inventorySemanticSignature(){
return JSON.stringify({
ready:agentLoaded,
initializing:agentStartupPending,
hostStartupPending:hostStartupPending,
startupReadinessManaged:startupReadinessManaged,
unavailable:unavailable,
trustedHostRoutesRevision:trustedHostRoutesRevision,
pausePolicyRevision:pausePolicyRevision,
projectRoot:agentProjectRoot,
agentStates:sortedObjectEntries(agentStates),
hostCapabilities:hostCapabilities,
hostDispatchCapabilities:hostDispatchCapabilities,
expiryClock:expiryClock(),
admitted:admitted,
inventory:inventory.map(semanticAgentRow)
});
}
function signalInventory(){
signaledExpiryClock=expiryClock();
signaledInventorySignature=inventorySemanticSignature();
if(typeof document==="undefined"||!document||typeof document.dispatchEvent!=="function"||typeof Event!=="function")return;
try{document.dispatchEvent(new Event("codex-acp-inventory-change"));}catch(_){/* A detached renderer has no listeners. */}
}
function normalizeAutoCompactProjection(value){
if(value===null||typeof value!=="object"||Array.isArray(value))return null;
var availability=firstText(value.availability);
if(["supported","unknown","unavailable"].indexOf(availability)===-1)return null;
var models=value.models!==null&&typeof value.models==="object"&&!Array.isArray(value.models)?value.models:null;
var normalizedModels=null;
if(models!==null){
normalizedModels={};
var count=0;
for(var modelId in models){
if(!Object.prototype.hasOwnProperty.call(models,modelId))continue;
if(count>=256||modelId.length===0||modelId.length>256||/[\u0000-\u001f\u007f]/.test(modelId))continue;
var entry=models[modelId];
if(entry===null||typeof entry!=="object"||Array.isArray(entry))continue;
var decision=firstText(entry.decision);
if(["absent","opt-in","opt-out"].indexOf(decision)===-1)continue;
var source=firstText(entry.source);
if(["default-on","default-off","explicit-on","explicit-off","unsupported"].indexOf(source)===-1)continue;
normalizedModels[modelId]={decision:decision,enabled:entry.enabled===true,source:source};
count++;
}
}
return {supported:value.supported===true,defaultOn:value.defaultOn===true,availability:availability,
basis:firstText(value.basis),reason:firstText(value.reason),models:normalizedModels};
}
function normalizeAgent(item,hostEligible){
if(item===null||typeof item!=="object"||Array.isArray(item)||typeof item.kind!=="string"||item.kind===""||typeof item.label!=="string"||item.label==="")return null;
var caps=item.capabilities!==null&&typeof item.capabilities==="object"?item.capabilities:{};
var components=item.components!==null&&typeof item.components==="object"?item.components:{};
var cli=components.cli!==null&&typeof components.cli==="object"?components.cli:{};
var server=components.server!==null&&typeof components.server==="object"?components.server:{};
var rawModels=Array.isArray(item.modelOptions)?item.modelOptions:[],models=[];
for(var m=0;m<rawModels.length&&m<512;m++){
var model=rawModels[m],modelId=firstText(model&&model.id),modelLabel=firstText(model&&model.label);
if(modelId===null||modelLabel===null)continue;
var rawEfforts=Array.isArray(model.effortOptions)?model.effortOptions:[],efforts=[];
for(var e=0;e<rawEfforts.length&&e<50;e++){var effort=rawEfforts[e],effortId=firstText(effort&&effort.id),effortLabel=firstText(effort&&effort.label);if(effortId!==null&&effortLabel!==null)efforts.push({id:effortId,label:effortLabel});}
var verificationStatus=model.verificationStatus==="experimental"?"experimental":model.verificationStatus==="live-verified"?"live-verified":null;
var fastModeOptions=Array.isArray(model.fastModeOptions)?model.fastModeOptions.filter(function(option){return option&&(option.id==="on"||option.id==="off")&&typeof option.label==="string";}).map(function(option){return {id:option.id,label:option.label};}):[];
models.push({id:modelId,label:modelLabel,effortOptions:efforts,verificationStatus:verificationStatus,...(typeof model.supportsFastMode==="boolean"?{supportsFastMode:model.supportsFastMode}:{}),...(fastModeOptions.length?{fastModeOptions:fastModeOptions}:{})});
}
var discovery=item.modelDiscovery!==null&&typeof item.modelDiscovery==="object"?item.modelDiscovery:{};
var rawExpiry=item.credentialExpiry!==null&&typeof item.credentialExpiry==="object"?item.credentialExpiry:null,expiry=null;
if(rawExpiry!==null){var rawEntries=Array.isArray(rawExpiry.entries)?rawExpiry.entries:[],entries=[];
for(var x=0;x<rawEntries.length&&x<128;x++){var entry=rawEntries[x],entryLabel=firstText(entry&&entry.label),entryAt=firstText(entry&&entry.expiresAt);if(entryLabel!==null&&entryAt!==null&&isFinite(Date.parse(entryAt)))entries.push({label:entryLabel,expiresAt:entryAt});}
var earliestAt=firstText(rawExpiry.expiresAt);if(earliestAt!==null&&!isFinite(Date.parse(earliestAt)))earliestAt=null;
// Pi's current routes and provider inventory, not a packaged list, decide
// which saved login deadlines are relevant to this row.
if(item.kind==="pi"&&rawEntries.length){var piProviderIds=new Set();
models.forEach(function(model){var slash=model.id.indexOf("/");if(slash>0)piProviderIds.add(model.id.slice(0,slash));});
(Array.isArray(item.routeStates)?item.routeStates:[]).forEach(function(row){if(row&&typeof row.providerId==="string")piProviderIds.add(row.providerId);});
(Array.isArray(item.availableProviderCatalog)?item.availableProviderCatalog:[]).forEach(function(row){if(row&&typeof row.id==="string")piProviderIds.add(row.id);});
entries=entries.filter(function(entry){return piProviderIds.has(entry.label);});earliestAt=entries.reduce(function(at,entry){return at===null||Date.parse(entry.expiresAt)<Date.parse(at)?entry.expiresAt:at;},null);}
expiry={file:firstText(rawExpiry.file),reauth:firstText(rawExpiry.reauth),observedAt:firstText(rawExpiry.observedAt),expiresAt:earliestAt,entries:entries,reason:firstText(rawExpiry.reason)};
// Shows a Claude access renewal only; it is never a login deadline.
var accessAt=item.kind==="claude-code"?firstText(rawExpiry.accessExpiresAt):null;
if(accessAt!==null&&isFinite(Date.parse(accessAt)))expiry.accessExpiresAt=accessAt;}
var rawCatalog=Array.isArray(item.availableModelCatalog)?item.availableModelCatalog:[],catalog=[];
// Claude marks a context-window variant with a bracketed suffix, such as
// claude-fable-5-2[1m]. Keep in step with the host service's catalog check.
var catalogIdPattern=item.kind==="claude-code"?/^[A-Za-z0-9._~:/[\\]-]+$/:/^[A-Za-z0-9._~:/-]+$/;
for(var c=0;c<rawCatalog.length&&c<512;c++){var candidate=rawCatalog[c],candidateId=firstText(candidate&&candidate.id),candidateLabel=firstText(candidate&&candidate.label);if(candidateId!==null&&candidateLabel!==null&&candidateId.length<=256&&candidateLabel.length<=256&&catalogIdPattern.test(candidateId)){var row={id:candidateId,label:candidateLabel},failure=candidate.selectionFailure,remoteCode=failure&&failure.remoteCode;if(failure&&failure.code==="REMOTE_ERROR"&&(remoteCode===null||(Number.isSafeInteger(remoteCode)&&remoteCode>=-2147483648&&remoteCode<=2147483647)))row.selectionFailure={code:"REMOTE_ERROR",remoteCode:remoteCode};catalog.push(row);}}
var rawProviders=Array.isArray(item.availableProviderCatalog)?item.availableProviderCatalog:[],providers=[];
for(var p=0;p<rawProviders.length&&p<128;p++){var provider=rawProviders[p],providerId=firstText(provider&&provider.id),providerLabel=firstText(provider&&provider.label),providerReason=firstText(provider&&provider.reason);if(providerId!==null&&providerLabel!==null&&providerReason!==null&&providerId.length<=64&&providerLabel.length<=128&&providerReason.length<=512&&/^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(providerId)&&provider.eligible===false)providers.push({id:providerId,label:providerLabel,eligible:false,reason:providerReason});}
var discoverySource=discovery.source==="acp-session-config"||(item.kind==="grok-build"&&(discovery.source==="grok-initialize-model-state"||discovery.source==="grok-initialize-model-state+current-cli-list"))?discovery.source:null;
var piWriteState=item.kind==="pi"&&["available","checking","needs-refresh","unknown","unavailable"].includes(item.writeState)?item.writeState:null;
var piRouteStates=item.kind==="pi"&&Array.isArray(item.routeStates)?item.routeStates.slice(0,128).filter(function(row){return row&&typeof row.providerId==="string"&&/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(row.providerId)&&["ready","model-discovery-required","auth-failed","cleanup-required","pending","unavailable","readiness-check-failed","shutting-down"].includes(row.state);}).map(function(row){return{providerId:row.providerId,state:row.state,timedOut:row.timedOut===true};}):[];
var offered=item.eligible===true&&hostEligible===true&&firstText(item.status)==="ready"&&models.length>0&&models.every(function(model){return model.effortOptions.length>0;});
var rawPause=item.pausePolicy&&typeof item.pausePolicy==="object"?item.pausePolicy:{};
var pauseState=["none","paused","invalid"].includes(rawPause.state)?rawPause.state:"none";
var pauseScope=["none","some","all"].includes(rawPause.scope)?rawPause.scope:"none";
var pause={state:pauseState,scope:pauseScope};
var dCaps=item.dispatchCapabilities&&item.dispatchCapabilities.followUps;
var steerCap=typeof caps.followUpSteering==="boolean"?caps.followUpSteering:(caps.steering===true||caps.steer===true||(dCaps&&(dCaps.steer===true||dCaps.steering===true)));
var queueCap=typeof caps.followUpQueue==="boolean"?caps.followUpQueue:(caps.queueing===true||caps.queue===true||(dCaps&&(dCaps.queue===true||dCaps.queueing===true)));
return{offered:offered,row:{kind:item.kind,label:item.label,pausePolicy:pause,eligible:offered,status:firstText(item.status),reason:firstText(item.reason),projectlessCheckRequired:item.projectlessCheckRequired===true,projectlessBlocked:item.projectlessBlocked===true,evaluated:item.evaluated?{blocked:item.evaluated.blocked===true,versionState:firstText(item.evaluated.versionState),reason:firstText(item.evaluated.reason)}:null,catalogBootstrapReady:item.catalogBootstrapReady===true,writeState:piWriteState,routeStates:piRouteStates,expectedVersion:firstText(item.expectedVersion),installedVersion:firstText(item.installedVersion),expectedCliVersion:firstText(cli.expectedVersion),cliInstalledVersion:firstText(item.cliInstalledVersion)||firstText(cli.installedVersion),serverInstalledVersion:firstText(server.installedVersion),expectedServerVersion:firstText(server.expectedVersion),modelOptions:models,availableModelCatalog:catalog,availableProviderCatalog:providers,availableModelCatalogObservedAt:firstText(item.availableModelCatalogObservedAt),modelDiscovery:discoverySource===null?null:{source:discoverySource,observedAt:firstText(discovery.observedAt),...(item.kind==="claude-code"&&Number.isFinite(discovery.limitedUntilMs)?{limitedUntilMs:discovery.limitedUntilMs}:{})},catalogRevision:firstText(item.catalogRevision),runtimeRevision:firstText(item.runtimeRevision),credentialExpiry:expiry,authRefresh:authState(item.authRefresh),ownerConnect:item.kind==="agy"?{available:false,phase:agyConnectPhase(item.ownerConnect),reason:agyConnectPhase(item.ownerConnect)==="ready"?agyConnectAdmitted:agyConnectUnavailable}:null,dispatchCapabilities:item.dispatchCapabilities||null,capabilities:{readOnly:caps.readOnly===true,sessionEffort:caps.sessionEffort===true,isolatedWorktree:caps.isolatedWorktree===true,currentBranch:caps.currentBranch===true,nativeCurrentBranch:caps.nativeCurrentBranch===true,assignedFolderWriter:caps.assignedFolderWriter===true,toolNetworkIsolation:caps.toolNetworkIsolation===true,toolNetworkPolicyPending:caps.toolNetworkPolicyPending===true,steering:steerCap,queueing:queueCap,autoCompact:normalizeAutoCompactProjection(caps.autoCompact)}}};
}
var inventoryObservedAtMs=0;
var trustedHostRoutesRevision=0;
var hostCapabilities={};
var hostDispatchCapabilities=null;
function noteHostCapabilities(json){
if(json&&typeof json.dispatchCapabilities==="object"&&json.dispatchCapabilities!==null&&json.dispatchCapabilities.followUps){
var fu=json.dispatchCapabilities.followUps;
hostDispatchCapabilities=json.dispatchCapabilities;
hostCapabilities={steering:fu.steer===true||fu.steering===true,queueing:fu.queue===true||fu.queueing===true,followUps:fu};
}else if(json&&typeof json.capabilities==="object"&&json.capabilities!==null){
hostCapabilities={steering:json.capabilities.steering===true||json.capabilities.steer===true,queueing:json.capabilities.queueing===true||json.capabilities.queue===true};
}
}
function noteTrustedHostRoutesRevision(json){
var revision=json&&json.trustedHostRoutesRevision;
if(Number.isSafeInteger(revision)&&revision>=0)trustedHostRoutesRevision=Math.max(trustedHostRoutesRevision,revision);
}
function piPendingRoutes(rows){
return rows.filter(function(row){return row.kind==="pi";}).flatMap(function(row){return row.routeStates.filter(function(route){return route.state==="pending";});});
}
function isTimedOutPiOnly(rows){
var list=rows||inventory;
var rowsPending=list.some(function(row){return row.status==="startup-pending";});
var piPending=piPendingRoutes(list);
return !hostStartupPending&&!rowsPending&&piPending.length>0&&piPending.every(function(route){return route.timedOut;});
}
function clearStartupRefreshTimer(){
if(startupRefreshTimer!==null&&typeof clearTimeout==="function")clearTimeout(startupRefreshTimer);
startupRefreshTimer=null;
startupRefreshTimerDelayMs=0;
}
function recordStartupPollOutcome(changed,rows){
if(!agentStartupPending){
slowPiPolls=0;unchangedStartupPolls=0;startupRefreshDelayMs=STARTUP_BACKOFF_MS[0];
return;
}
// A Pi timeout releases the caller, not the underlying check. Keep polling
// until it settles, backing off when every remaining route has timed out.
if(isTimedOutPiOnly(rows)){
unchangedStartupPolls=0;
startupRefreshDelayMs=Math.min(30000,5000*Math.pow(2,Math.min(slowPiPolls++,3)));
return;
}
slowPiPolls=0;
if(changed){
unchangedStartupPolls=0;
startupRefreshDelayMs=STARTUP_BACKOFF_MS[0];
if(startupRefreshTimer!==null&&startupRefreshTimerDelayMs!==startupRefreshDelayMs)clearStartupRefreshTimer();
}else{
unchangedStartupPolls=Math.min(unchangedStartupPolls+1,STARTUP_BACKOFF_MS.length-1);
startupRefreshDelayMs=STARTUP_BACKOFF_MS[unchangedStartupPolls];
}
}
function updateStartupPending(json,rows,deferDelay){
noteTrustedHostRoutesRevision(json);
noteHostCapabilities(json);
if(json.startupReadinessManaged===true)startupReadinessManaged=true;
var piPending=piPendingRoutes(rows);
hostStartupPending=json.startupPending===true;
// A scoped response can report that the host has finished while other rows
// still contain their initial snapshots. Keep refreshing those rows as well.
var rowsPending=rows.some(function(row){return row.status==="startup-pending";});
agentStartupPending=hostStartupPending||piPending.length>0||rowsPending;
if(!agentStartupPending){
clearStartupRefreshTimer();
startupRefreshDeferredHidden=false;
slowPiPolls=0;unchangedStartupPolls=0;startupRefreshDelayMs=STARTUP_BACKOFF_MS[0];
return;
}
if(deferDelay===true)return;
recordStartupPollOutcome(true,rows);
}
function applyInventory(json,operation,authSnapshot){
agentStates=json&&json.agentStates&&typeof json.agentStates==='object'?json.agentStates:null;
noteHostCapabilities(json);
var raw=Array.isArray(json&&json.eligibleAgents)?json.eligibleAgents:[],hostEligible=[];
for(var i=0;i<raw.length;i++){var entry=raw[i];if(entry!==null&&typeof entry==="object"&&!Array.isArray(entry)&&typeof entry.kind==="string"&&entry.kind!==""&&typeof entry.label==="string"&&entry.label!=="")hostEligible.push(entry.kind);}
var all=Array.isArray(json&&json.agents)?json.agents:[],next=[],rows=[];
for(var j=0;j<all.length;j++){var normalized=normalizeAgent(all[j],hostEligible.indexOf(all[j]&&all[j].kind)!==-1);if(normalized===null)continue;if(normalized.offered)next.push({kind:normalized.row.kind,label:normalized.row.label,capabilities:normalized.row.capabilities});rows.push(normalized.row);}
// A later per-kind refresh owns that row, including its failure state. Keep
// its position from the host inventory instead of appending it at the end.
var retained=Object.create(null);
rows=rows.map(function(row){
if(!(modelOperations[row.kind]>operation))return row;
var prior=inventory.find(function(item){return item.kind===row.kind;});
if(!prior||retained[row.kind])return null;
retained[row.kind]=true;return prior;
}).filter(Boolean);
for(var k=0;k<inventory.length;k++)if(modelOperations[inventory[k].kind]>operation&&!retained[inventory[k].kind]){
retained[inventory[k].kind]=true;rows.push(inventory[k]);
}
// A full inventory begun before an auth update must not overwrite that update,
// even when the update arrived before this project had a row for the agent.
rows=rows.map(function(row){var prior=knownAuth(row.kind);
if(prior&&(authVersions[row.kind]||0)!==(authSnapshot[row.kind]||0))return Object.assign({},row,{authRefresh:prior.authRefresh,credentialExpiry:prior.credentialExpiry});
if(!(modelOperations[row.kind]>operation))recordAccountAuth(row.kind,row);return row;});
next=rows.filter(function(row){return row.eligible===true;}).map(function(row){return{kind:row.kind,label:row.label,capabilities:row.capabilities};});
admitted=next;inventory=rows;
rows.forEach(function(row){
if(row.eligible&&!(modelOperations[row.kind]>operation)){
row.catalogRefreshedAtMs=modelSuccessAt[row.kind]=Date.now();
}
});
agentLoaded=true;updateStartupPending(json,rows,true);
if(typeof json.pausePolicyRevision==="string"&&/^[a-f0-9]{64}$/.test(json.pausePolicyRevision))pausePolicyRevision=json.pausePolicyRevision;
inventoryObservedAtMs=Math.max(Date.now(),inventoryObservedAtMs+1);
var changed=inventorySemanticSignature()!==signaledInventorySignature;
recordStartupPollOutcome(changed,rows);
if(changed)signalInventory();
scheduleStartupCatalogs(rows);
}
function applyScopedInventory(json,kind,operation,authSnapshot,allowMissing,options){
var all=Array.isArray(json&&json.agents)?json.agents:[],eligible=Array.isArray(json&&json.eligibleAgents)?json.eligibleAgents:null;
if(all.length!==1||all[0]&&all[0].kind!==kind||eligible===null||eligible.length>1||
eligible.some(function(row){return !row||row.kind!==kind;}))return false;
var normalized=normalizeAgent(all[0],eligible.some(function(row){return row.kind===kind;}));
var prior=inventory.findIndex(function(row){return row.kind===kind;});
if(!normalized||normalized.row.kind!==kind||(prior===-1&&allowMissing!==true))return false;
if(modelOperations[kind]>operation)return false;
var scopedState=json&&json.agentStates&&json.agentStates[kind];
if(["enabled","paused","disabled"].includes(scopedState)){
agentStates=Object.assign({},agentStates||{});agentStates[kind]=scopedState;
}
modelOperations[kind]=operation;
var previous=inventory[prior]||accountAuth[kind]||{};
if((authVersions[kind]||0)!==authSnapshot)normalized.row=Object.assign({},normalized.row,
{authRefresh:previous.authRefresh,credentialExpiry:previous.credentialExpiry});
else {
if(!Object.prototype.hasOwnProperty.call(all[0],"authRefresh"))normalized.row.authRefresh=previous.authRefresh;
recordAccountAuth(kind,normalized.row);
}
if(Number.isFinite(previous.catalogRefreshedAtMs))normalized.row.catalogRefreshedAtMs=previous.catalogRefreshedAtMs;
if(prior===-1)inventory.push(normalized.row);
else inventory.splice(prior,1,normalized.row);
admitted=inventory.filter(function(row){return row.eligible===true;}).map(function(row){return{kind:row.kind,label:row.label,capabilities:row.capabilities};});
updateStartupPending(json,inventory,true);
var changed=inventorySemanticSignature()!==signaledInventorySignature;
if(options&&typeof options.onChanged==="function"){
options.onChanged(changed);
if(changed)recordStartupPollOutcome(true,inventory);
}else{
recordStartupPollOutcome(changed,inventory);
}
if(changed)signalInventory();
scheduleStartupCatalogs([normalized.row]);return true;
}
function applyAgentRefresh(json,kind,authVersion){
var eligibleAgent=json&&json.eligibleAgent,rawAgent=json&&json.agent;
if(eligibleAgent===null||typeof eligibleAgent!=="object"||firstText(eligibleAgent.kind)!==kind||firstText(eligibleAgent.label)===null)return false;
var normalized=normalizeAgent(rawAgent,true);
if(normalized===null||normalized.row.kind!==kind||!normalized.offered)return false;
var prior=inventory.findIndex(function(agent){return agent.kind===kind;});
// Model discovery returns a partial agent: auth state belongs to the host's
// separate maintenance service and must survive replacement of the row.
if(prior!==-1&&!Object.prototype.hasOwnProperty.call(rawAgent,"authRefresh"))normalized.row.authRefresh=inventory[prior].authRefresh;
if(kind==="claude-code"){
var currentAuthVersion=authVersions[kind]||0;
var knownClaude=knownAuth(kind);
if(knownClaude&&(authVersion!==currentAuthVersion||normalized.row.credentialExpiry===null))normalized.row.credentialExpiry=knownClaude.credentialExpiry??null;
else if(normalized.row.credentialExpiry!==null)recordAccountAuth(kind,normalized.row);
}
if(prior===-1)inventory.push(normalized.row);else inventory.splice(prior,1,normalized.row);
var eligibleRow={kind:normalized.row.kind,label:normalized.row.label,capabilities:normalized.row.capabilities};
var priorEligible=admitted.findIndex(function(agent){return agent.kind===kind;});
if(priorEligible===-1)admitted.push(eligibleRow);else admitted.splice(priorEligible,1,eligibleRow);
normalized.row.catalogRefreshedAtMs=modelSuccessAt[kind]=modelInventoryUpdatedAtMs=Date.now();
noteTrustedHostRoutesRevision(json);
if(inventorySemanticSignature()!==signaledInventorySignature)signalInventory();
return true;
}
function runStartupRefreshPoll(){
if(!acpStartupEnabled||!agentStartupPending)return;
if(startupReadinessManaged){refreshAgents(false,false,true);return;}
if(!refreshStartupRows()){if(hostStartupPending)refreshAgents(false,false,true);else refreshPendingPi();}
}
function scheduleStartupRefresh(){
if(!acpStartupEnabled||!agentStartupPending||startupRefreshTimer!==null||typeof setTimeout!=="function")return;
if(typeof document!=="undefined"&&document&&document.visibilityState==="hidden"){
startupRefreshDeferredHidden=true;
return;
}
startupRefreshDeferredHidden=false;
var delayMs=startupRefreshDelayMs;
startupRefreshTimerDelayMs=delayMs;
startupRefreshTimer=setTimeout(function(){startupRefreshTimer=null;startupRefreshTimerDelayMs=0;
if(!acpStartupEnabled||!agentStartupPending)return;
if(typeof document!=="undefined"&&document&&document.visibilityState==="hidden"){
startupRefreshDeferredHidden=true;
return;
}
runStartupRefreshPoll();
},delayMs);
if(startupRefreshTimer&&typeof startupRefreshTimer.unref==="function")startupRefreshTimer.unref();
}
function resumeStartupRefreshOnVisible(){
if(!acpStartupEnabled||!agentStartupPending)return;
if(typeof document!=="undefined"&&document&&document.visibilityState==="hidden")return;
if(startupRefreshDeferredHidden){
startupRefreshDeferredHidden=false;
unchangedStartupPolls=0;
clearStartupRefreshTimer();
if(!isTimedOutPiOnly())startupRefreshDelayMs=STARTUP_BACKOFF_MS[0];
runStartupRefreshPoll();
return;
}
if(startupRefreshTimer===null&&inventoryFlight===null&&piInventoryFlight===null&&!Object.keys(selectedStartupFlights).length){
scheduleStartupRefresh();
}
}
function refreshStartupRows(){
var pending=inventory.filter(function(row){return row.status==="startup-pending";}).map(function(row){return row.kind;});
if(!pending.length)return false;
var selected=pending.filter(function(kind){return startupPriorityKinds.includes(kind);});
var background=pending.filter(function(kind){return !startupPriorityKinds.includes(kind);});
function rotate(kinds){var offset=selectedStartupCursor%Math.max(1,kinds.length);return kinds.slice(offset).concat(kinds.slice(0,offset));}
var ordered=rotate(selected).concat(rotate(background));
selectedStartupCursor++;
var slots=Math.max(0,4-Object.keys(selectedStartupFlights).length);
var toLaunch=ordered.filter(function(kind){return !selectedStartupFlights[kind]&&!modelRefreshes[kind];}).slice(0,slots);
if(!toLaunch.length){scheduleStartupRefresh();return true;}
var waveChanged=false,remaining=toLaunch.length,waveEpoch=acpStartupEpoch,hasOverflow=pending.length>toLaunch.length;
toLaunch.forEach(function(kind){
if(selectedStartupFlights[kind]||modelRefreshes[kind]){remaining--;return;}
var operation=++operationSequence,epoch=acpStartupEpoch,authSnapshot=authVersions[kind]||0;
modelOperations[kind]=operation;
var flight=call("eligibleAgents",{kind:kind,preferCached:true,projectRoot:agentProjectRoot}).then(function(result){
if(epoch===acpStartupEpoch&&acpStartupEnabled&&result.ok)applyScopedInventory(result.json,kind,operation,authSnapshot,false,{onChanged:function(changed){if(changed)waveChanged=true;}});
}).catch(function(){}).then(function(){
if(selectedStartupFlights[kind]===flight)delete selectedStartupFlights[kind];
remaining--;
if(waveEpoch!==acpStartupEpoch||!acpStartupEnabled)return;
if(remaining<=0){
if(!waveChanged)recordStartupPollOutcome(false,inventory);
scheduleStartupRefresh();
}else if(hasOverflow){
scheduleStartupRefresh();
}
});
selectedStartupFlights[kind]=flight;
});
if(remaining<=0)scheduleStartupRefresh();
return true;
}
function refreshPendingPi(){
if(!acpStartupEnabled||!agentStartupPending)return;
if(inventoryFlight||piInventoryFlight||modelRefreshes.pi){scheduleStartupRefresh();return;}
var operation=++operationSequence,epoch=acpStartupEpoch,authSnapshot=authVersions.pi||0;
modelOperations.pi=operation;
var flight=call("eligibleAgents",{kind:"pi",preferCached:true,projectRoot:agentProjectRoot}).then(function(result){
if(epoch!==acpStartupEpoch||!acpStartupEnabled)return;
if(!result.ok||!applyScopedInventory(result.json,"pi",operation,authSnapshot))
startupRefreshDelayMs=Math.min(30000,Math.max(5000,startupRefreshDelayMs*2));
}).catch(function(){if(epoch===acpStartupEpoch&&acpStartupEnabled)
startupRefreshDelayMs=Math.min(30000,Math.max(5000,startupRefreshDelayMs*2));
}).then(function(){if(piInventoryFlight===flight)piInventoryFlight=null;scheduleStartupRefresh();});
piInventoryFlight=flight;
}
function refreshAgents(automatic,forceFresh,isStartupPoll){
if(!acpStartupEnabled||acpGlobalStartupPending()!==null)return Promise.resolve([]);
if(agentRefreshPromise!==null)return agentRefreshPromise;
if(automatic===true&&agentLoaded&&inQuietWindow(Math.max(inventoryObservedAtMs,modelInventoryUpdatedAtMs)))return Promise.resolve(admitted.slice());
agentAttempted=true;
var flight={id:++operationSequence,epoch:acpStartupEpoch,root:agentProjectRoot,timer:null,authSnapshot:Object.assign({},authVersions)};
inventoryFlight=flight;
// Finish existing manual per-kind checks before a full inventory can replace
// them. Background catalog probes must not block council inventory; their
// row guards still prevent a stale inventory from clobbering a manual check,
// and a background result applies when it settles. A user retry stays in the
// wait set because it owns the same row.
var pendingModels=Object.keys(modelRefreshes).filter(function(kind){return modelRefreshModes[kind]==="manual"||modelRefreshKeys[kind]==="retry";}).map(function(kind){return modelRefreshes[kind];});
var request=Promise.allSettled(pendingModels).then(function(){
if(inventoryFlight!==flight||flight.epoch!==acpStartupEpoch)return{ok:false,error:"inventory superseded"};
Object.keys(modelOperations).forEach(function(kind){if(modelOperations[kind]<flight.id)modelOperations[kind]=flight.id;});
return call("eligibleAgents",Object.assign({projectRoot:flight.root},forceFresh?{refreshReadiness:true}:{preferCached:true}));
}).then(function(result){
if(inventoryFlight!==flight||flight.epoch!==acpStartupEpoch||!acpStartupEnabled)return admitted.slice();
unavailable=!result.ok?result.error:firstText(result.json.unavailable);
if(result.ok&&!Array.isArray(result.json.eligibleAgents))unavailable="the host returned no usable eligible-agent list";
if(result.ok&&Array.isArray(result.json.eligibleAgents)){applyInventory(result.json,flight.id,flight.authSnapshot);}
else{
var errChanged=inventorySemanticSignature()!==signaledInventorySignature;
if(isStartupPoll===true)recordStartupPollOutcome(errChanged,inventory);
if(errChanged)signalInventory();
}
return admitted.slice();
},function(error){if(inventoryFlight===flight&&flight.epoch===acpStartupEpoch&&acpStartupEnabled){unavailable=describe(error);var catchChanged=inventorySemanticSignature()!==signaledInventorySignature;if(isStartupPoll===true)recordStartupPollOutcome(catchChanged,inventory);if(catchChanged)signalInventory();}return admitted.slice();}).then(function(result){
if(flight.timer!==null&&typeof clearTimeout==="function")clearTimeout(flight.timer);
if(inventoryFlight===flight){inventoryFlight=null;agentRefreshPromise=null;
if(acpStartupEnabled&&!agentAttempted)Promise.resolve().then(function(){refreshAgents();});
else scheduleStartupRefresh();}
return result;
});
// Timing out releases the UI wait, not ownership of the real host request.
// Manual retries reuse this flight until it settles, without resetting its clock.
// Before the first snapshot, timeouts re-arm silently within a bounded grace
// budget: cold host startup verifies every runtime before the router exists
// and routinely exceeds one window. Erroring then would condemn every slow
// launch. Past the budget with zero snapshots the host is wedged: report it.
var timeout=typeof setTimeout!=="function"?request:new Promise(function(resolve){
var graceLeft=FIRST_FLIGHT_GRACE_WINDOWS;
flight.retire=function(){if(flight.timer!==null&&typeof clearTimeout==="function")clearTimeout(flight.timer);flight.timer=null;resolve([]);};
flight.timer=setTimeout(function onInventoryTimeout(){
if(inventoryFlight!==flight){resolve(admitted.slice());return;}
if(!agentLoaded&&graceLeft>0){graceLeft--;flight.timer=setTimeout(onInventoryTimeout,INVENTORY_TIMEOUT_MS);resolve(admitted.slice());return;}
if(inventoryFlight===flight){unavailable=!agentLoaded?"the host produced no agent inventory within "+Math.max(1,Math.round(INVENTORY_TIMEOUT_MS*(1+FIRST_FLIGHT_GRACE_WINDOWS)/1000))+"s of startup; request still running":"the host did not finish the agent inventory within "+Math.max(1,Math.round(INVENTORY_TIMEOUT_MS/1000))+"s; request still running";signalInventory();}
resolve(admitted.slice());
},INVENTORY_TIMEOUT_MS);
});
agentRefreshPromise=Promise.race([request,timeout]);
flight.request=request;
return agentRefreshPromise;
}
function ensureAgents(){return agentRefreshPromise!==null?agentRefreshPromise:
  agentLoaded||agentAttempted?Promise.resolve(admitted.slice()):refreshAgents();}
function checkPausePolicy(){
if(!agentLoaded||pausePolicyPoll!==null||typeof pausePolicyRevision!=="string"||
  typeof document!=="undefined"&&document.visibilityState==="hidden")return;
pausePolicyPoll=call("eligibleAgents",{pausePolicyOnly:true}).then(function(result){
var revision=result.ok&&result.json&&result.json.pausePolicyRevision;
if(typeof revision==="string"&&/^[a-f0-9]{64}$/.test(revision)&&revision!==pausePolicyRevision)refreshAgents();
},function(){}).then(function(){pausePolicyPoll=null;});
}
var projectAgentSettingsPoll=null;
var invalidProjectAgentSettings="Check the project council agents.json for invalid ACP agent settings.";
function checkProjectAgentSettings(){
if(!acpStartupEnabled||typeof agentProjectRoot!=="string"||projectAgentSettingsPoll!==null||
  agentRefreshPromise!==null||typeof document!=="undefined"&&document.visibilityState==="hidden")return;
var root=agentProjectRoot,epoch=acpStartupEpoch;
projectAgentSettingsPoll=call("eligibleAgents",{projectRoot:root,projectAgentSettingsOnly:true}).then(function(result){
if(epoch!==acpStartupEpoch||root!==agentProjectRoot||agentRefreshPromise!==null)return;
var settings=result.ok&&result.json;
if(!settings||!settings.agentStates)return;
var states=settings.agentStates;
var unchanged=agentStates&&Object.keys(states).every(function(kind){return agentStates[kind]===states[kind];});
if(settings.agentConfigInvalid===true){
  if(unchanged&&unavailable===invalidProjectAgentSettings)return;
  agentStates=states;inventory=[];admitted=[];unavailable=invalidProjectAgentSettings;signalInventory();return;
}
if(unchanged&&unavailable!==invalidProjectAgentSettings)return;
agentStates=states;
inventory=inventory.filter(function(row){return states[row.kind]!=="disabled";});
admitted=admitted.filter(function(row){return states[row.kind]==="enabled";});
signalInventory();
refreshAgents();
},function(){}).finally(function(){projectAgentSettingsPoll=null;});
}
var parents=Object.create(null);
function parentFor(params){
var explicit=firstText(params&&params.conversationId);
if(explicit!==null)return explicit;
var childId=firstText(params&&params.childId);
if(childId!==null&&typeof parents[childId]==="string")return parents[childId];
return null;
}
function bridgeError(reason,code){return code?{error:reason,code:code}:{error:reason};}
function applyAcpStartup(enabled,revision,defaultEnabled){
if(typeof enabled!=="boolean"||!Number.isSafeInteger(revision)||revision<0)return false;
if(revision<acpStartupRevision)return true;
if(revision===acpStartupRevision&&enabled!==acpStartupEnabled)return false;
acpStartupRevision=revision;
acpDefaultEnabled=typeof defaultEnabled==="boolean"?defaultEnabled:enabled;
if(acpStartupEnabled===enabled)return true;
acpStartupEnabled=enabled;acpStartupEpoch++;
admitted=[];inventory=[];unavailable=null;agentLoaded=false;agentAttempted=false;agentStartupPending=false;hostStartupPending=false;slowPiPolls=0;unchangedStartupPolls=0;startupRefreshDelayMs=STARTUP_BACKOFF_MS[0];startupRefreshDeferredHidden=false;signaledInventorySignature=null;pausePolicyRevision=null;
agentStates=null;projectInventories.clear();
trustedHostRoutesRevision=0;
clearStartupRefreshTimer();
if(inventoryFlight&&typeof inventoryFlight.retire==="function")inventoryFlight.retire();
inventoryFlight=null;authStatusFlight=null;agentRefreshPromise=null;piInventoryFlight=null;
Object.keys(modelOperations).forEach(function(kind){modelOperations[kind]=++operationSequence;});
modelRefreshes=Object.create(null);modelRefreshKeys=Object.create(null);modelRefreshModes=Object.create(null);selectedStartupFlights=Object.create(null);
Object.keys(authVersions).forEach(function(kind){authVersions[kind]++;});
signalInventory();
if(acpStartupEnabled&&acpGlobalStartupPending()===null)refreshAgents();
return true;
}
function syncAcpEnabled(conversationId){
function chatKey(id){return typeof id==="string"?id:null;}
var key=chatKey(conversationId);
var scopeKey=key!==null?key:"global";
var scopePending=acpStartups.get(scopeKey)??null;
if(scopePending!==null)return scopePending.promise.then(function(result){return result&&result.error?result:{enabled:acpStartupEnabled};});
var existingFlight=acpStatusFlights.get(scopeKey)??null;
if(existingFlight!==null)return existingFlight;
var timer=null;
var request=call("acpStartupStatus",key!==null?{conversationId:key}:{});
var bounded=typeof setTimeout!=="function"?request:Promise.race([request,new Promise(function(resolve){
timer=setTimeout(function(){resolve({ok:false,error:"ACP switch status did not respond; try Send again"});},1500);
})]);
var flight=bounded.then(function(result){
if(timer!==null&&typeof clearTimeout==="function")clearTimeout(timer);
var previousDefault=acpDefaultEnabled;
if(!result.ok||!applyAcpStartup(result.json.enabled,result.json.revision,result.json.defaultEnabled))return bridgeError(result.error||"ACP switch status could not be confirmed");
if(result.json.revision===acpStartupRevision){
var chatsChanged=applyChatAvailabilitySnapshot(result.json.chats);
if(key!==null){
if(result.json.chatIntent===null){if(acpChatEnabled.delete(key))chatsChanged=true;}
else if(typeof result.json.chatIntent==="boolean"&&rememberChatAvailability(key,result.json.chatIntent,result.json.chatEnabled))chatsChanged=true;
}
if(chatsChanged||previousDefault!==acpDefaultEnabled)signalInventory();
}
return{enabled:acpStartupEnabled};
},function(error){return bridgeError(describe(error));}).then(function(result){if(acpStatusFlights.get(scopeKey)===flight)acpStatusFlights.delete(scopeKey);return result;});
acpStatusFlights.set(scopeKey,flight);return flight;
}
function ownerSendOutcome(result,expectedChildId){
if(!result.ok){var refusedDelivery=firstText(result.delivery);return{error:result.error,childId:firstText(result.childId,expectedChildId),messageId:firstText(result.messageId),code:firstText(result.code),delivery:refusedDelivery,uncertain:result.transportFailure===true||result.uncertain===true||result.intentPersistenceUncertain===true||["uncertain","invoked-unconfirmed","local-write-unconfirmed"].includes(refusedDelivery),deduplicated:result.deduplicated===true};}
var childId=firstText(result.json.childId);
if(childId===null)return{error:"the host did not return a stable child ID",childId:expectedChildId,uncertain:true};
var delivery=firstText(result.json.delivery);
var isLocalWriteComplete=delivery==="local-write-complete";
var isInvokedUnconfirmed=delivery==="invoked-unconfirmed";
var isUncertain=result.json.uncertain===true||result.json.intentPersistenceUncertain===true||isInvokedUnconfirmed||delivery==="uncertain"||delivery==="local-write-unconfirmed";
var isUnconfirmed=result.json.unconfirmed===true||firstText(result.json.status)==="unconfirmed"||delivery==="unconfirmed"||isUncertain;
var isDelivered=result.json.delivered===true||delivery==="delivered"||delivery==="response-observed"||delivery==="complete"||isLocalWriteComplete;
var isAccepted=result.json.accepted===true||result.json.status==="accepted";
var isQueued=result.json.queued===true||delivery==="queued"||result.json.status==="queued";
return{childId:childId,status:firstText(result.json.status),...(firstText(result.json.observedEffortId)===null?{}:{observedEffortId:firstText(result.json.observedEffortId)}),resumed:result.json.resumed===true,delivery:delivery,delivered:isDelivered,accepted:isAccepted,queued:isQueued,steered:result.json.steered===true,unconfirmed:isUnconfirmed,uncertain:isUncertain,completion:firstText(result.json.completion),stage:firstText(result.json.stage),phase:firstText(result.json.phase),providerAcceptance:result.json.providerAcceptance===true&&!isLocalWriteComplete,messageId:firstText(result.json.messageId),deduplicated:result.deduplicated===true,queuePosition:typeof result.json.queuePosition==="number"?result.json.queuePosition:null,queueLength:typeof result.json.queueLength==="number"?result.json.queueLength:null};
}
function grantedStartDetails(value){
if(value===null||typeof value!=="object"||Array.isArray(value))return null;
var agentKind=firstText(value.agentKind),modelId=firstText(value.modelId),effortId=firstText(value.effortId);
if(agentKind===null||modelId===null||effortId===null||
!["read-only","isolated-worktree","current-branch"].includes(value.targetMode)||
!["ordinary","trusted-full-host"].includes(value.accessMode))return null;
if(value.workspace===null)return{agentKind:agentKind,modelId:modelId,effortId:effortId,targetMode:value.targetMode,accessMode:value.accessMode,workspace:null};
if(typeof value.workspace!=="object"||Array.isArray(value.workspace)||typeof value.workspace.path!=="string"||
!["read-only","read-write"].includes(value.workspace.access))return null;
return{agentKind:agentKind,modelId:modelId,effortId:effortId,targetMode:value.targetMode,accessMode:value.accessMode,workspace:{path:value.workspace.path,access:value.workspace.access}};
}
function grantedFollowUpDetails(value){
if(value===null||typeof value!=="object"||Array.isArray(value))return null;
var childId=firstText(value.childId),agentKind=firstText(value.agentKind),modelId=firstText(value.modelId),effortId=firstText(value.effortId);
if(childId===null||agentKind===null||modelId===null||effortId===null||
!["read-only","isolated-worktree","current-branch"].includes(value.targetMode)||
!["ordinary","trusted-full-host"].includes(value.accessMode)||
!["active","partial","none"].includes(value.grantState))return null;
return{childId:childId,agentKind:agentKind,modelId:modelId,effortId:effortId,targetMode:value.targetMode,accessMode:value.accessMode,grantState:value.grantState};
}
var bridge={
get acpEnabled(){return acpStartupEnabled&&acpGlobalStartupPending()===null;},
get acpAppWideEnabled(){return acpDefaultEnabled;},
get acpStartupPending(){return acpGlobalStartupPending()!==null;},
get acpStartupPendingTarget(){var pending=acpGlobalStartupPending();return pending?pending.target:undefined;},
get acpStartupError(){return acpStartupError;},
get agentStates(){return agentStates;},
get agentProjectRoot(){return agentProjectRoot;},
agentInventoryForProject:function(root){
if(root!==null&&typeof root!=="string")return null;
if(root===agentProjectRoot)return projectInventorySnapshot();
var saved=projectInventories.get(root);
return saved?Object.assign({},saved,{agents:carryAccountAuth(saved.agents,saved.authVersions)}):null;
},
setAgentProjectRoot:function(root){
if(root!==null&&(typeof root!=="string"||root.charAt(0)!=="/"||root.length>4096||/[\\0\\r\\n]/.test(root))||root===agentProjectRoot)return;
if(agentLoaded){projectInventories.delete(agentProjectRoot);projectInventories.set(agentProjectRoot,projectInventorySnapshot());
if(projectInventories.size>16)projectInventories.delete(projectInventories.keys().next().value);}
var saved=projectInventories.get(root)||null;
// In-flight inventory and discovery belong to their originating project.
// Detach them before starting work for the new project; their completions
// carry the old epoch and must not alter the new project's snapshot.
if(inventoryFlight&&typeof inventoryFlight.retire==="function")inventoryFlight.retire();
clearStartupRefreshTimer();
startupRefreshDeferredHidden=false;slowPiPolls=0;unchangedStartupPolls=0;startupRefreshDelayMs=STARTUP_BACKOFF_MS[0];signaledInventorySignature=null;
inventoryFlight=null;agentRefreshPromise=null;piInventoryFlight=null;
selectedStartupFlights=Object.create(null);modelRefreshes=Object.create(null);modelRefreshKeys=Object.create(null);modelRefreshModes=Object.create(null);
modelOperations=Object.create(null);modelSuccessAt=Object.create(null);modelInventoryUpdatedAtMs=0;
agentProjectRoot=root;agentStates=saved?saved.agentStates:null;admitted=saved?saved.eligibleAgents.slice():[];
inventory=saved?carryAccountAuth(saved.agents,saved.authVersions):[];unavailable=saved?saved.unavailableReason:null;agentLoaded=saved?saved.ready:false;
agentStartupPending=saved?saved.initializing:false;hostStartupPending=saved?saved.hostStartupPending:false;agentAttempted=false;acpStartupEpoch++;
if(acpStartupEnabled&&acpGlobalStartupPending()===null)refreshAgents();signalInventory();
},
syncAcpEnabled:syncAcpEnabled,
setAcpEnabled:function(payload){
var enabled=payload&&payload.enabled;
if(typeof enabled!=="boolean")return Promise.resolve(bridgeError("ACP startup selection must be true or false"));
// An app-wide change from the application settings carries no chat
// selection, so it keeps the startup order the owner already has instead
// of clearing it.
var priorityKinds=payload&&Array.isArray(payload.priorityKinds)?payload.priorityKinds:startupPriorityKinds.slice();
if(priorityKinds.length>64||new Set(priorityKinds).size!==priorityKinds.length||priorityKinds.some(function(kind){return typeof kind!=="string"||!/^[a-z][a-z0-9-]{0,63}$/.test(kind);}))return Promise.resolve(bridgeError("ACP startup priority is malformed"));
var chatKey=payload&&typeof payload.conversationId==="string"?payload.conversationId:null;
if(chatKey!==null&&!/^[A-Za-z0-9:._-]{1,256}$/.test(chatKey))return Promise.resolve(bridgeError("ACP chat scope is invalid"));
var scopeKey=chatKey!==null?chatKey:"global";
var scopeExisting=acpStartups.get(scopeKey)??null;
if(scopeExisting!==null)return scopeExisting.promise;
acpStartupError=null;
// A caller that names no root and no priority keeps the host values: the
// app-wide switch in the settings must not clear what the owner chose.
var root=payload&&Object.prototype.hasOwnProperty.call(payload,"projectRoot")?payload.projectRoot:agentProjectRoot;
var namedRoot=payload&&Object.prototype.hasOwnProperty.call(payload,"projectRoot");
var namedPriority=payload&&Object.prototype.hasOwnProperty.call(payload,"priorityKinds");
if(root!==null&&(typeof root!=="string"||root.charAt(0)!=="/"||root.length>4096||/[\\0\\r\\n]/.test(root)))return Promise.resolve(bridgeError("ACP project must be an absolute path or null"));
if(enabled&&!acpStartupEnabled)bridge.setAgentProjectRoot(root);
var scope=chatKey!==null?{conversationId:chatKey}:payload?.draftOnly===true?{draftOnly:true}:{};
var request={enabled:enabled};
if(namedPriority)request.priorityKinds=priorityKinds;
if(namedRoot)request.projectRoot=root;
var operation=call("setAcpStartupEnabled",Object.assign(request,scope)).then(function(result){
if(!result.ok){acpStartupError=result.error||"the host did not confirm the ACP switch";return bridgeError(acpStartupError);}
if(chatKey!==null){
var chatConfirm=typeof result.json.chatIntent==="boolean"?result.json.chatIntent:(result.json.chatEnabled!==undefined?result.json.chatEnabled===true:result.json.enabled===true);
var chatIntent=chatConfirm===true;
if(chatConfirm!==enabled){acpStartupError=result.error||"the host did not confirm the ACP switch";return bridgeError(acpStartupError);}
if(!applyAcpStartup(result.json.enabled,result.json.revision,result.json.defaultEnabled)){acpStartupError=result.error||"the host did not confirm the ACP switch";return bridgeError(acpStartupError);}
if(result.json.revision===acpStartupRevision){
applyChatAvailabilitySnapshot(result.json.chats);
rememberChatAvailability(chatKey,chatIntent,result.json.chatEnabled);
}
if(result.json.persisted===false)acpStartupError="the ACP chat choice was applied but could not be persisted";
if(enabled&&acpStartupEnabled){startupReadyReported=false;startupPriorityKinds=priorityKinds.slice();selectedStartupCursor=0;}
return{enabled:enabled,conversationId:chatKey,chatEnabled:result.json.chatEnabled,chatIntent:chatIntent};
}
if(result.json.enabled!==enabled||!applyAcpStartup(result.json.enabled,result.json.revision,result.json.defaultEnabled)||acpStartupEnabled!==enabled){acpStartupError=result.error||"the host did not confirm the ACP switch";return bridgeError(acpStartupError);}
if(result.json.revision===acpStartupRevision)applyChatAvailabilitySnapshot(result.json.chats);
if(enabled){startupReadyReported=false;startupPriorityKinds=priorityKinds.slice();selectedStartupCursor=0;}
return{enabled:enabled};
},function(error){acpStartupError=describe(error);return bridgeError(acpStartupError);}).then(function(result){
var current=acpStartups.get(scopeKey)??null;
if(current!==null&&current.promise===operation)acpStartups.delete(scopeKey);
signalInventory();
if(acpStartupEnabled)refreshAgents();
return result;
});
acpStartups.set(scopeKey,{promise:operation,target:enabled});signalInventory();return operation;
},
acpEnabledForChat:function(conversationId){
if(!acpStartupEnabled)return false;
if(typeof conversationId!=="string")return true;
var entry=acpChatEnabled.get(conversationId);
return entry?.enabled??(acpDefaultEnabled&&entry?.intent!==false);
},
acpChatIntentForChat:function(conversationId){
if(typeof conversationId!=="string")return null;
var entry=acpChatEnabled.get(conversationId);
return entry?.intent??null;
},
acpStartupPendingForChat:function(conversationId){
var key=typeof conversationId==="string"?conversationId:"global";
return acpStartups.has(key);
},
acpStartupPendingTargetForChat:function(conversationId){
var key=typeof conversationId==="string"?conversationId:"global";
var entry=acpStartups.get(key)??null;
return entry?entry.target:undefined;
},
get eligibleAgents(){if(acpStartupEnabled&&acpGlobalStartupPending()===null&&!agentAttempted)refreshAgents();return admitted.slice();},
get agents(){if(acpStartupEnabled&&acpGlobalStartupPending()===null&&!agentAttempted)refreshAgents();return inventory.slice();},
get unavailableReason(){if(acpStartupEnabled&&acpGlobalStartupPending()===null&&!agentAttempted)refreshAgents();return unavailable;},
get agentInventoryReady(){return agentLoaded;},
get agentInventoryInitializing(){return agentStartupPending;},
get agentInventoryStartupSettled(){
if(!agentLoaded)return unavailable!==null;
if(hostStartupPending)return false;
return inventory.every(function(row){return row.status!=="startup-pending"&&
(row.kind!=="pi"||row.routeStates.every(function(route){return route.state!=="pending"||route.timedOut===true;}));});
},
get agentInventoryPending(){return inventoryFlight!==null;},
get agentInventoryObservedAtMs(){return inventoryObservedAtMs;},
get trustedHostRoutesRevision(){return trustedHostRoutesRevision;},
get pausePolicyRevision(){return pausePolicyRevision;},
get supportsSteering(){return hostCapabilities.steering===true;},
get supportsQueueing(){return hostCapabilities.queueing===true;},
get dispatchCapabilities(){return hostDispatchCapabilities;},
recordCouncilStartupReady:function(payload){
var kinds=payload&&payload.kinds;
if(!acpStartupEnabled||startupReadyReported||startupReadyFlight!==null||!Array.isArray(kinds)||!kinds.length||kinds.length>64||
new Set(kinds).size!==kinds.length||kinds.some(function(kind){return typeof kind!=="string"||!/^[a-z][a-z0-9-]{0,63}$/.test(kind);}))return;
var epoch=acpStartupEpoch;
startupReadyFlight=call("recordCouncilStartupReady",{kinds:kinds.slice()}).then(function(result){
if(epoch===acpStartupEpoch&&result.ok&&result.json.recorded===true)startupReadyReported=true;
}).catch(function(){}).then(function(){startupReadyFlight=null;});
},
refreshEligibleAgents:function(payload){
var result=payload&&payload.force===true?refreshAgents(false,true):payload&&payload.refresh===true?refreshAgents(true):ensureAgents();
return payload&&payload.waitForCompletion===true&&inventoryFlight!==null?inventoryFlight.request:result;
},
checkProjectlessAgent:function(payload){
var kind=firstText(payload&&payload.kind);
if(!acpStartupEnabled||acpGlobalStartupPending()!==null||agentProjectRoot!==null||
  kind===null||!inventory.some(function(row){return row.kind===kind;}))
  return Promise.resolve(bridgeError("Choose a visible ACP agent in a projectless chat"));
if(modelRefreshes[kind])return modelRefreshes[kind];
var operation=++operationSequence,epoch=acpStartupEpoch,authSnapshot=authVersions[kind]||0;
modelOperations[kind]=operation;
var pending=call("checkProjectlessAgentWithRefresh",{kind:kind,projectRoot:null}).then(function(result){
if(epoch!==acpStartupEpoch)return bridgeError("The ACP project changed during the check");
if(!result.ok)return result;
if(!applyScopedInventory(result.json.inventory,kind,operation,authSnapshot,false))
  return bridgeError("The host did not return this agent's eligibility");
return result;
},function(error){return bridgeError(describe(error));}).finally(function(){
if(modelRefreshes[kind]===pending){delete modelRefreshes[kind];delete modelRefreshModes[kind];}
});
modelRefreshes[kind]=pending;modelRefreshModes[kind]="manual";return pending;
},
retryAgent:function(payload){
if(!acpStartupEnabled||acpGlobalStartupPending()!==null)return Promise.resolve(bridgeError("ACP is off; enable it to retry an agent"));
var kind=firstText(payload&&payload.kind);
var forSend=payload&&payload.forSend===true;
if(kind===null||(!forSend&&!inventory.some(function(row){return row.kind===kind;})))return Promise.resolve(bridgeError("an exact visible ACP agent is required"));
if(modelRefreshes[kind])return modelRefreshes[kind];
var operation=++operationSequence,epoch=acpStartupEpoch,authSnapshot=authVersions[kind]||0;
var root=agentProjectRoot;
modelOperations[kind]=operation;
var request=forSend?{kind:kind,preferCached:true,projectRoot:root}:{kind:kind,retry:true,projectRoot:root};
var pending=call("eligibleAgents",request).then(function(result){
if(epoch!==acpStartupEpoch||root!==agentProjectRoot||!acpStartupEnabled||modelOperations[kind]!==operation)return{superseded:true,kind:kind};
if(!result.ok)return bridgeError(result.error);
if(!applyScopedInventory(result.json,kind,operation,authSnapshot,forSend))return bridgeError("the host did not return this agent's readiness");
var row=inventory.find(function(item){return item.kind===kind;});
return row&&row.eligible?{refreshed:true,kind:kind}:bridgeError(row&&row.reason||"this agent remains unavailable");
},function(error){return epoch!==acpStartupEpoch?{superseded:true,kind:kind}:bridgeError(describe(error));}).then(function(result){if(modelRefreshes[kind]===pending){delete modelRefreshes[kind];delete modelRefreshKeys[kind];delete modelRefreshModes[kind];}if(forSend)scheduleStartupCatalogs([]);return result;});
modelRefreshes[kind]=pending;modelRefreshKeys[kind]=forSend?"send":"retry";modelRefreshModes[kind]="automatic";return pending;
},
readProjectAgentSettings:function(payload){
var projectRoot=firstText(payload&&payload.projectRoot);
if(projectRoot===null||projectRoot.length>4096||projectRoot.charAt(0)!=="/"||/[\\0\\r\\n]/.test(projectRoot))return Promise.resolve(bridgeError("ACP agent settings need a project"));
return call("eligibleAgents",{projectRoot:projectRoot,projectAgentSettingsOnly:true}).then(function(result){
if(!result.ok)return bridgeError(result.error);
if(result.json?.agentConfigInvalid===true)return bridgeError(invalidProjectAgentSettings);
var states=result.json?.agentStates;
return states&&typeof states==="object"&&!Array.isArray(states)?{agentStates:states}:bridgeError("Project agent settings are unavailable");
});
},
loadCouncilDefaults:function(payload){
var projectRoot=firstText(payload&&payload.projectRoot);
if(projectRoot===null||projectRoot.length>4096||projectRoot.charAt(0)!=="/"||/[\\0\\r\\n]/.test(projectRoot))return Promise.resolve(bridgeError("this task does not expose an absolute local project checkout"));
if(typeof ROUTES.loadCouncilDefaults!=="string")return Promise.resolve(bridgeError("project council import is unavailable in this host"));
return call("loadCouncilDefaults",{projectRoot:projectRoot}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var raw=Array.isArray(result.json.defaults)?result.json.defaults:null;
if(result.json.loaded!==true||raw===null||raw.length>64)return bridgeError("the host did not return a usable project council");
var defaults=[];
for(var i=0;i<raw.length;i++){
var item=raw[i],kind=firstText(item&&item.kind),modelId=firstText(item&&item.modelId),effortId=item&&typeof item.effortId==="string"?item.effortId:null,roles=Array.isArray(item&&item.roles)?item.roles:[];
if(kind===null||!${JSON.stringify(["agy","claude-code","codex-acp","cursor","deepseek","grok-build","mcode","qwen-code","mimo","muse","opencode","pi","vibe"])}.includes(kind)||modelId===null||modelId.length>256||/[\\0\\r\\n]/.test(modelId)||effortId===null||effortId.length>64||/[\\0\\r\\n]/.test(effortId)||roles.length>6||roles.some(function(role){return typeof role!=="string"||!${JSON.stringify(["investigator","planner","critic","architect","workhorse","code-reviewer"])}.includes(role);}))return bridgeError("the host returned an invalid project council tuple");
var access=item.access;
if(access!==undefined&&(!access||!["sandboxed","trusted-full-host"].includes(access.mode)||!["read-only","isolated-worktree","current-branch"].includes(access.target)))return bridgeError("the host returned an invalid project council access setting");
defaults.push({kind:kind,modelId:modelId,effortId:effortId,roles:roles.slice(),
...(access===undefined?{}:{access:{mode:access.mode,target:access.target}}),
...(item.accessConflict===true?{accessConflict:true}:{})});
}
var roleSeats=[];
${JSON.stringify(["investigator","planner","architect","workhorse","critic","code-reviewer"])}.forEach(function(role){
var seats=result.json.roles&&result.json.roles[role]&&result.json.roles[role].seats;
if(!Array.isArray(seats)||seats.length>64)return;
seats.forEach(function(seat,index){
if(!seat||!defaults.some(function(item){return item.kind===seat.agent&&item.modelId===seat.model&&item.effortId===seat["reasoning-effort"]&&item.roles.includes(role);}))return;
roleSeats.push({role:role,kind:seat.agent,modelId:seat.model,effortId:seat["reasoning-effort"],rank:Number.isSafeInteger(seat.rank)&&seat.rank>0?seat.rank:null,order:index});
});
});
return{loaded:true,defaults:defaults,roleSeats:roleSeats,turnPolicy:result.json.turnPolicy||null,autoWorkhorseWrites:result.json.autoWorkhorseWrites===true,roleCount:Number.isSafeInteger(result.json.roleCount)?result.json.roleCount:null};
});
},
projectCouncilFavourite:function(payload){
var projectRoot=firstText(payload&&payload.projectRoot);
if(projectRoot===null||typeof ROUTES.projectCouncilFavourite!=="string")return Promise.resolve(bridgeError("project favourite is unavailable"));
return call("projectCouncilFavourite",{projectRoot:projectRoot,conversationId:payload.conversationId,preset:payload.preset}).then(function(result){
return result.ok?result.json:bridgeError(result.error);
},function(){return bridgeError("project favourite request failed");});
},
projectCouncilPresence:function(payload){
var projectRoot=firstText(payload&&payload.projectRoot);
if(projectRoot===null||projectRoot.length>4096||projectRoot.charAt(0)!=="/"||/[\\0\\r\\n]/.test(projectRoot))return Promise.resolve(bridgeError("an absolute project directory is required"));
if(typeof ROUTES.projectCouncilPresence!=="string")return Promise.resolve(bridgeError("project council status is unavailable"));
return call("projectCouncilPresence",{projectRoot:projectRoot,...(payload.checkFiles===true?{checkFiles:true}:{})}).then(function(result){
if(payload.checkFiles===true){
if(result.ok&&result.json?.present===false)return{present:false};
var files=result.json?.councilFiles;
if(result.ok&&result.json?.present===true&&files&&[files.roster,files.policy,files.favourite].every(value=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value)))
return{present:true,councilFiles:{roster:files.roster,policy:files.policy,favourite:files.favourite}};
return bridgeError(result.error||"project council files could not be checked");
}
return result.ok&&typeof result.json?.present==="boolean"?{present:result.json.present,gitCheckout:result.json.gitCheckout===true,projectBranch:firstText(result.json.projectBranch),branchState:["branch","detached","unavailable"].includes(result.json.branchState)?result.json.branchState:null}:bridgeError(result.error||"project council status is unavailable");
});
},
refreshAgentModels:function(payload){
if(!acpStartupEnabled||acpGlobalStartupPending()!==null)return Promise.resolve(bridgeError("ACP is off; enable it to use the council"));
var kind=firstText(payload&&payload.kind);
if(kind===null)return Promise.resolve(bridgeError("an exact ACP agent is required"));
if(typeof ROUTES.refreshAgentModels!=="string")return Promise.resolve(bridgeError("ACP model discovery is unavailable in this host"));
var requestedIds=Array.isArray(payload&&payload.modelIds)?payload.modelIds:null;
var exactOpenCode=kind==="opencode"&&requestedIds!==null;
var automaticRefresh=!!(payload&&(payload.automatic===true||payload.startup===true));
var background=payload?.startup===true||payload?.background===true;
if(exactOpenCode&&(!requestedIds.length||requestedIds.length>16||requestedIds.some(function(id){return typeof id!=="string"||!id.trim()||id.length>256;})))
return Promise.resolve(bridgeError("model refresh requires a bounded exact model ID list"));
var refreshKey=exactOpenCode?JSON.stringify(requestedIds.slice().sort()):"all";
if(!background&&modelRefreshes[kind]&&(modelRefreshModes[kind]==="background"||
  kind==="opencode"&&!automaticRefresh&&modelRefreshModes[kind]==="automatic"))
return modelRefreshes[kind].then(function(){return bridge.refreshAgentModels(payload);});
if(modelRefreshes[kind]&&(kind!=="opencode"||modelRefreshKeys[kind]===refreshKey||
  (!exactOpenCode&&payload&&(payload.automatic===true||payload.startup===true))))return modelRefreshes[kind];
// A success timestamp is reusable only while its checked catalog is still offered.
var usableCatalog=inventory.some(function(row){return row.kind===kind&&row.eligible===true&&
  Date.now()<(row.modelDiscovery?.limitedUntilMs??Infinity);});
if(payload?.automatic===true&&payload.startup!==true&&!exactOpenCode&&usableCatalog&&inQuietWindow(modelSuccessAt[kind]))return Promise.resolve({cached:true,fresh:true,kind:kind});
var operation=++operationSequence,epoch=acpStartupEpoch,authVersion=authVersions[kind]||0;
modelOperations[kind]=operation;
function modelFailure(reason){
if(epoch!==acpStartupEpoch||!acpStartupEnabled||modelOperations[kind]!==operation)return{superseded:true,kind:kind};
if(epoch===acpStartupEpoch&&acpStartupEnabled&&modelOperations[kind]===operation){
var cached=inventory.find(function(row){return row.kind===kind&&row.eligible;});
// A cold provider lookup is scoped to that provider. A failed probe does
// not invalidate a catalog which contains only already-verified siblings.
if(exactOpenCode&&cached&&cached.modelOptions.every(function(model){
return !requestedIds.some(function(id){return id.split("/")[0]===model.id.split("/")[0];});
})){
signalInventory();
return{refreshed:false,kind:kind,error:reason};
}
var retryable=!/credential|auth|confinement|identity|revision|signature|cleanup/i.test(reason)&&
/timed? out|timeout|request still running|temporarily unavailable|network error|connection reset|rate limit/i.test(reason);
// Discovery transport failures do not revoke a checked catalog. The host
// rechecks runtime readiness and selected access at prepare and dispatch.
if(kind!=="pi"&&cached&&/^[a-f0-9]{64}$/.test(cached.catalogRevision||"")&&/^[a-f0-9]{64}$/.test(cached.runtimeRevision||"")&&
retryable){
signalInventory();
return{cached:true,kind:kind,warning:reason};
}
admitted=admitted.filter(function(row){return row.kind!==kind;});
// Credential and runtime failures need repair, not another eager catalog probe.
// Keep its previous options visible without making any choice callable.
inventory=inventory.map(function(row){return row.kind===kind?Object.assign({},row,{eligible:false,status:retryable&&/timed? out|timeout/i.test(reason)?"readiness-check-timed-out":kind==="pi"&&!retryable?"not-ready":"model-discovery-required",reason:reason},kind==="pi"&&retryable?{}:{modelOptions:[]}):row;});
signalInventory();
}
return bridgeError(reason);
}
var pending=call("refreshAgentModels",Object.assign({kind:kind,projectRoot:agentProjectRoot,automatic:automaticRefresh,background:background},Array.isArray(payload&&payload.modelIds)?{modelIds:payload.modelIds}:{})).then(function(result){
if(epoch!==acpStartupEpoch||!acpStartupEnabled||modelOperations[kind]!==operation)return{superseded:true,kind:kind};
if(!result.ok)return modelFailure(result.error);
if(result.json.retryAfterMs>0)return{retryAfterMs:result.json.retryAfterMs,kind:kind};
if(result.json.refreshed!==true||firstText(result.json.kind)!==kind)return modelFailure("the host did not confirm model discovery for this agent");
if(!applyAgentRefresh(result.json,kind,authVersion))return modelFailure("the host did not return a usable model catalog for this agent");
return{refreshed:true,kind:kind};
}).then(function(outcome){if(modelRefreshes[kind]===pending){delete modelRefreshes[kind];delete modelRefreshKeys[kind];delete modelRefreshModes[kind];}return outcome;},function(error){if(modelRefreshes[kind]===pending){delete modelRefreshes[kind];delete modelRefreshKeys[kind];delete modelRefreshModes[kind];}var outcome=modelFailure(describe(error));return outcome;});
modelRefreshes[kind]=pending;modelRefreshKeys[kind]=refreshKey;modelRefreshModes[kind]=background?"background":automaticRefresh?"automatic":"manual";
return modelRefreshes[kind];
},
checkProviderUsage:function(payload){
var kind=firstText(payload&&payload.kind);
if(!["claude-code","agy","muse","grok-build","mcode"].includes(kind)||typeof ROUTES.checkProviderUsage!=="string")return Promise.resolve(bridgeError("Usage limits are unavailable"));
return call("checkProviderUsage",{kind:kind});
},
openClaudeSignIn:function(){
if(typeof ROUTES.openClaudeSignIn!=="string")return Promise.resolve(bridgeError("Claude sign-in is unavailable"));
return call("openClaudeSignIn",{});
},
checkClaudeSignIn:function(){
if(typeof ROUTES.checkClaudeSignIn!=="string")return Promise.resolve(bridgeError("Claude sign-in status is unavailable"));
return call("checkClaudeSignIn",{}).then(async function(result){
if(result.ok)await bridge.refreshAgentAuthStatus({afterCurrent:true}).catch(function(){});
return result;
});
},
refreshAgentAuth:function(payload){
var kind=firstText(payload&&payload.kind);
if(kind!=="grok-build"&&kind!=="mcode")return Promise.resolve(bridgeError("this agent does not support auth refresh"));
if(typeof ROUTES.refreshAgentAuth!=="string")return Promise.resolve(bridgeError("Auth refresh is unavailable in this host"));
var operation=++operationSequence,epoch=acpStartupEpoch;
modelOperations[kind]=operation;
var authVersion=authVersions[kind]||0,authChoice=authChoices[kind]||0;
return call("refreshAgentAuth",{kind:kind}).then(function(result){
if(epoch!==acpStartupEpoch||!acpStartupEnabled||modelOperations[kind]!==operation)return{superseded:true,kind:kind};
if(result.authRefresh){if((authVersions[kind]||0)===authVersion&&(authChoices[kind]||0)===authChoice)updateAuth(kind,result.authRefresh,result.credentialExpiry);return Object.assign(bridgeError(result.error),{authRefresh:result.authRefresh});}
if(result.ok&&result.json.authRefresh){
if((authVersions[kind]||0)===authVersion&&(authChoices[kind]||0)===authChoice)updateAuth(kind,result.json.authRefresh,result.json.credentialExpiry);
if(result.json.routeReady&&result.json.agent)applyAgentRefresh(result.json,kind);
return{refreshed:true,kind:kind,authRefreshed:result.json.authRefreshed===true,routeReady:result.json.routeReady===true,authRefresh:authState(result.json.authRefresh)};
}
if(!result.ok){
admitted=admitted.filter(function(row){return row.kind!==kind;});
inventory=inventory.map(function(row){if(row.kind!==kind)return row;var next=Object.assign({},row,{eligible:false,status:/subscription login is absent|auth expired/i.test(result.error)?"authentication-unavailable":"runtime-unavailable",reason:result.error});if(Object.prototype.hasOwnProperty.call(result,"credentialExpiry")){var normalized=normalizeAgent(Object.assign({},next,{credentialExpiry:result.credentialExpiry}),false);next.credentialExpiry=normalized?normalized.row.credentialExpiry:null;}return next;});
signalInventory();
return bridgeError(result.error);
}
if(result.json.refreshed!==true||firstText(result.json.kind)!==kind)return bridgeError("the host did not confirm Grok login and model discovery");
return applyAgentRefresh(result.json,kind)?{refreshed:true,kind:kind}:bridgeError("the host did not return a usable Grok model catalog");
});
},
setAgentAuthAutomatic:function(payload){
var kind=firstText(payload&&payload.kind);
if(!["grok-build","mcode"].includes(kind)||typeof(payload&&payload.enabled)!=="boolean")return Promise.resolve(bridgeError("invalid auth refresh setting"));
var operation=++operationSequence;
authChoices[kind]=operation;
return call("setAgentAuthAutomatic",{kind:kind,enabled:payload.enabled}).then(function(result){
if(!result.ok)return bridgeError(result.error);
if(!authState(result.json.authRefresh))return bridgeError("host did not confirm auth refresh setting");
if(authChoices[kind]===operation)updateAuth(kind,result.json.authRefresh);return{configured:true,authRefresh:authState(result.json.authRefresh)};
});
},
refreshAgentAuthStatus:function(options){
if(!acpStartupEnabled)return Promise.resolve(false);
var epoch=acpStartupEpoch;
if(authStatusFlight){
if(options?.afterCurrent!==true)return authStatusFlight;
return authStatusFlight.catch(function(){}).then(function(){
return epoch===acpStartupEpoch&&bridge.refreshAgentAuthStatus();
});
}
var authSnapshot=Object.assign({},authVersions),flight=call("readAgentAuthStatus",{}).then(function(result){
if(epoch!==acpStartupEpoch||!acpStartupEnabled)return false;
if(result.ok&&Array.isArray(result.json.entries))result.json.entries.slice(0,3).forEach(function(row){
if((authVersions[row.kind]||0)!==(authSnapshot[row.kind]||0))return;
var current=inventory.find(function(item){return item.kind===row.kind;});
if(row.kind==="claude-code"){
var expiry=row.credentialExpiry;
var known=knownAuth(row.kind);
if(expiry&&((expiry.expiresAt??null)!==(known?.credentialExpiry?.expiresAt??null)||(expiry.accessExpiresAt??null)!==(known?.credentialExpiry?.accessExpiresAt??null)||(expiry.reason??null)!==(known?.credentialExpiry?.reason??null)))updateAuth(row.kind,known?.authRefresh,expiry);
return;
}
if(!["grok-build","mcode"].includes(row.kind)||!authState(row.authRefresh))return;
if(row.agent&&(!current||!current.eligible||current.catalogRevision!==row.agent.catalogRevision))applyAgentRefresh(row,row.kind);
updateAuth(row.kind,row.authRefresh,row.credentialExpiry);
});
return result.ok;
}).finally(function(){if(authStatusFlight===flight)authStatusFlight=null;});
authStatusFlight=flight;
return flight;
},
trustedHostRoutes:function(options){
if(typeof ROUTES.trustedHostRoutes!=="string")return Promise.resolve(bridgeError("trusted-host route inventory is unavailable in this host"));
var request={refresh:options?.refresh===true};
if(request.refresh&&typeof options.kind==="string")request.kind=options.kind;
if(request.refresh&&(typeof options.projectRoot==="string"||options.projectRoot===null))request.projectRoot=options.projectRoot;
return call("trustedHostRoutes",request).then(function(result){
if(!result.ok)return bridgeError(result.error);
if(!Array.isArray(result.json.routes)||result.json.routes.length>64||!["ready","held"].includes(result.json.launchState)||firstText(result.json.launchReason)===null)return bridgeError("the host did not return a usable trusted-host route inventory");
var routes=[];
for(var i=0;i<result.json.routes.length;i++){var route=trustedHostRoute(result.json.routes[i]);if(route===null)return bridgeError("the host returned an invalid trusted-host route");routes.push(route);}
var checkingAgents=Array.isArray(result.json.checkingAgents)?result.json.checkingAgents.slice(0,32).filter(function(kind){return typeof kind==="string"&&/^[a-z][a-z0-9-]{0,63}$/.test(kind);}):[];
return{routes:routes,launchState:result.json.launchState,launchReason:firstText(result.json.launchReason),checkingAgents:checkingAgents};
});
},
send:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var exact={conversationId:conversationId,agentKind:request.agentKind,message:request.message,targetMode:request.targetMode,acknowledgedDirectBranch:request.acknowledgedDirectBranch===true,sourceCheckout:firstText(request.sourceCheckout),projectRoot:firstText(request.projectRoot),childId:firstText(request.childId),reopenChildId:firstText(request.reopenChildId),resumeChildId:firstText(request.resumeChildId),sessionEffortId:request.sessionEffortId,label:firstText(request.label),agentConfig:request.agentConfig};
var cleanOriginTurnId=firstText(request.originTurnId);
if(cleanOriginTurnId!==null&&cleanOriginTurnId!=="unknown"&&/^[A-Za-z0-9:._-]{1,256}$/.test(cleanOriginTurnId)){
  exact.originTurnId=cleanOriginTurnId;
}
if(request.steer===true)exact.steer=true;
if(request.queue===true)exact.queue=true;
if(typeof request.mode==="string"&&request.mode)exact.mode=request.mode;
if(typeof request.completion==="string"&&request.completion)exact.completion=request.completion;
return call("commitOwnerDirectSend",exact).then(function(commit){
if(!commit.ok)return ownerSendOutcome(commit,exact.childId);
var ownerDirectToken=firstText(commit.json.ownerDirectToken);
if(ownerDirectToken===null)return bridgeError("the host did not confirm this direct send");
return call("send",Object.assign({},exact,{ownerDirectToken:ownerDirectToken})).then(function(result){
var outcome=ownerSendOutcome(result,exact.childId);
if(outcome.error===undefined&&exact.resumeChildId!==null&&(outcome.childId!==exact.resumeChildId||result.json.resumed!==true))return{
error:"the host did not confirm the requested session resume",childId:exact.resumeChildId,
code:firstText(result.json.code,result.code),status:firstText(result.json.status,result.status),
delivery:firstText(result.json.delivery,result.delivery),uncertain:true};
if(outcome.error===undefined)parents[outcome.childId]=conversationId;
return outcome;
});
});
},
startGrantedChild:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var agentKind=firstText(request.agentKind);
if(agentKind===null||!/^[a-z][a-z0-9-]{0,31}$/.test(agentKind))return Promise.resolve(bridgeError("an exact ACP agent is required"));
if(typeof request.message!=="string"||request.message.trim().length===0)return Promise.resolve(bridgeError("a prepared message is required"));
var modelId=firstText(request.modelId),effortId=firstText(request.effortId);
if((modelId===null)!==(effortId===null))return Promise.resolve(bridgeError("modelId and effortId must be supplied together"));
var exact={conversationId:conversationId,agentKind:agentKind,message:request.message};
if(modelId!==null){exact.modelId=modelId;exact.effortId=effortId;}
if(request.targetMode!=null){if(!["read-only","isolated-worktree","current-branch"].includes(request.targetMode))return Promise.resolve(bridgeError("targetMode is invalid"));exact.targetMode=request.targetMode;}
if(request.accessMode!=null){if(!["ordinary","sandboxed","trusted-full-host"].includes(request.accessMode))return Promise.resolve(bridgeError("accessMode is invalid"));exact.accessMode=request.accessMode;}
if(firstText(request.label)!==null)exact.label=firstText(request.label);
if(request.idempotencyKey!=null){var idempotencyKey=firstText(request.idempotencyKey);
if(idempotencyKey===null||!/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey))return Promise.resolve(bridgeError("idempotencyKey must be a bounded opaque token"));
exact.idempotencyKey=idempotencyKey;}
return call("startGrantedChild",exact).then(function(result){
var outcome=ownerSendOutcome(result,undefined);
if(outcome.error!==undefined)return outcome;
var granted=grantedStartDetails(result.json.grantedStart);
if(granted===null||granted.agentKind!==agentKind||(modelId!==null&&(granted.modelId!==modelId||granted.effortId!==effortId))||(exact.targetMode!==undefined&&granted.targetMode!==exact.targetMode)||(exact.accessMode!==undefined&&granted.accessMode!==(exact.accessMode==="trusted-full-host"?"trusted-full-host":"ordinary")))return{error:"the host did not confirm the granted start details",childId:outcome.childId,uncertain:true};
parents[outcome.childId]=conversationId;
outcome.grantedStart=granted;
return outcome;
});
},
sendGrantedFollowUp:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var childId=firstText(request.childId);
if(childId===null)return Promise.resolve(bridgeError("an exact child session is required"));
if(typeof request.message!=="string"||request.message.trim().length===0)return Promise.resolve(bridgeError("a prepared message is required"));
var exact={conversationId:conversationId,childId:childId,message:request.message};
if(firstText(request.steerTurnMessageId)!==null)exact.steerTurnMessageId=firstText(request.steerTurnMessageId);
if(request.sessionEffortId!==undefined)exact.sessionEffortId=request.sessionEffortId;
if(firstText(request.label)!==null)exact.label=firstText(request.label);
if(request.acknowledgedDirectBranch===true)exact.acknowledgedDirectBranch=true;
if(request.queueCompact===true)exact.queueCompact=true;
if(request.compactNow===true)exact.compactNow=true;
if(request.idempotencyKey!=null){var idempotencyKey=firstText(request.idempotencyKey);
if(idempotencyKey===null||!/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey))return Promise.resolve(bridgeError("idempotencyKey must be a bounded opaque token"));
exact.idempotencyKey=idempotencyKey;}
return call("sendGrantedFollowUp",exact).then(function(result){
var outcome=ownerSendOutcome(result,childId);
if(outcome.error!==undefined)return outcome;
var granted=grantedFollowUpDetails(result.json.grantedFollowUp);
if(granted===null||granted.childId!==childId)return{error:"the host did not confirm the granted follow-up details",childId:childId,uncertain:true};
parents[childId]=conversationId;
outcome.grantedFollowUp=granted;
return outcome;
});
},
findNativeSessions:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var agentKind=firstText(request.agentKind)??"codex-acp";
if(typeof ROUTES.findNativeSessions!=="string")return Promise.resolve(bridgeError("native session history is unavailable in this host"));
var exact={conversationId:conversationId,agentKind:agentKind};
if(firstText(request.cursor)!==null)exact.cursor=firstText(request.cursor);
return call("findNativeSessions",exact).then(function(result){
if(!result||typeof result!=="object")return bridgeError("the host did not return a native session result");
if(!result.ok)return bridgeError(firstText(result.error)??"the host could not find native sessions",firstText(result.code));
var json=result.json&&typeof result.json==="object"&&!Array.isArray(result.json)?result.json:null;
if(json===null||!Array.isArray(json.sessions)||json.sessions.length>128)return bridgeError("the host returned an invalid native session result");
var sessions=[];
for(var i=0;i<json.sessions.length;i++){var row=json.sessions[i];
var sessionId=firstText(row&&row.sessionId),childId=firstText(row&&row.childId),provider=firstText(row&&row.agentKind),checkout=firstText(row&&row.checkout),projectRoot=firstText(row&&row.projectRoot);
if(sessionId===null||childId===null||provider===null||checkout===null||projectRoot===null)return bridgeError("the host returned an invalid native session result");
sessions.push({sessionId:sessionId,childId:childId,agentKind:provider,provider:provider,
title:firstText(row.title),updatedAt:firstText(row.updatedAt),projectRoot:projectRoot,checkout:checkout,
targetMode:firstText(row.targetMode),modelId:firstText(row.modelId),effortId:firstText(row.effortId),
status:firstText(row.status),canResume:row.canResume===true,
branch:{available:row.branch&&row.branch.available===true,adapterProven:row.branch&&row.branch.adapterProven===true,reason:firstText(row.branch&&row.branch.reason)}});}
return{sessions:sessions,nextCursor:firstText(json.nextCursor),provider:firstText(json.provider,agentKind),
held:json.held===true,partial:json.partial===true,code:firstText(json.code),heldScopeCount:json.heldScopeCount|0,unavailableHomeCount:json.unavailableHomeCount|0,unavailableScopeCount:json.unavailableScopeCount|0,outOfScopeCount:json.outOfScopeCount|0};});
},
branchNativeSession:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var childId=firstText(request.childId);
if(childId===null)return Promise.resolve(bridgeError("an exact original session is required"));
var agentKind=firstText(request.agentKind)??"codex-acp";
if(typeof ROUTES.branchNativeSession!=="string")return Promise.resolve(bridgeError("native branching is unavailable in this host"));
var exact={conversationId:conversationId,agentKind:agentKind,childId:childId};
return call("branchNativeSession",exact).then(function(result){
if(!result||typeof result!=="object")return bridgeError("the host did not return a native branch result");
if(!result.ok)return bridgeError(firstText(result.error)??"the host could not branch the native session",firstText(result.code));
var json=result.json&&typeof result.json==="object"&&!Array.isArray(result.json)?result.json:null;
var newChildId=firstText(json&&json.childId);
if(json===null||newChildId===null||newChildId===childId)return bridgeError("the host returned an invalid native branch result");
return{childId:newChildId,branchedFromChildId:firstText(json.branchedFromChildId),agentKind:firstText(json.agentKind,agentKind),provider:firstText(json.provider,agentKind),projectRoot:firstText(json.projectRoot),checkout:firstText(json.checkout),targetMode:firstText(json.targetMode),canResume:json.canResume===true};});
},
inspectLinkedReplacement:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var childId=firstText(request.childId);
if(childId===null)return Promise.resolve(bridgeError("an exact original session is required"));
var exact={conversationId:conversationId,childId:childId};
if(request.acknowledgedDirectBranch===true)exact.acknowledgedDirectBranch=true;
return call("inspectLinkedReplacement",exact).then(function(result){
if(!result||typeof result!=="object")return bridgeError("the host did not return a linked replacement availability result");
if(!result.ok)return bridgeError(firstText(result.error)??"the host could not inspect linked replacement availability");
var json=result.json&&typeof result.json==="object"&&!Array.isArray(result.json)?result.json:null;
if(json===null||typeof json.available!=="boolean")return bridgeError("the host returned an invalid linked replacement availability result");
return{available:json.available,requiresRepair:json.requiresRepair===true,childId:firstText(json.childId,childId),
status:firstText(json.status),code:firstText(json.code),reason:firstText(json.reason),
action:firstText(json.action),retryAt:firstText(json.retryAt),
recoveryLabel:firstText(json.recoveryLabel),successorChildId:firstText(json.successorChildId),
promptObserved:json.promptObserved===true,promptMessageId:firstText(json.promptMessageId),
promptDigest:firstText(json.promptDigest),agentKind:firstText(json.agentKind),
modelId:firstText(json.modelId),effortId:firstText(json.effortId),
targetMode:firstText(json.targetMode)};
});
},
startLinkedReplacement:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var childId=firstText(request.childId);
if(childId===null)return Promise.resolve(bridgeError("an exact predecessor session is required"));
var exact={conversationId:conversationId,childId:childId};
if(request.acknowledgedDirectBranch===true)exact.acknowledgedDirectBranch=true;
if(request.idempotencyKey!=null){var idempotencyKey=firstText(request.idempotencyKey);
if(idempotencyKey===null||!/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey))return Promise.resolve(bridgeError("idempotencyKey must be a bounded opaque token"));
exact.idempotencyKey=idempotencyKey;}
return call("startLinkedReplacement",exact).then(function(result){
if(result===null||typeof result!=="object")return bridgeError("the host did not return a linked replacement result");
if(!result.ok){
var replacement=result.replacement&&typeof result.replacement==="object"&&!Array.isArray(result.replacement)?result.replacement:null;
var outcome={error:firstText(result.error)??"the linked replacement was refused",
childId:firstText(result.childId,childId),code:firstText(result.code),delivery:firstText(result.delivery),
uncertain:result.uncertain===true||["uncertain","invoked-unconfirmed","local-write-unconfirmed"].includes(firstText(result.delivery))};
var safeReplacement=replacementOutcome(replacement);
if(safeReplacement!==null){outcome.blocked=safeReplacement.blocked;outcome.replacement=safeReplacement;}
return outcome;
}
var json=result.json&&typeof result.json==="object"&&!Array.isArray(result.json)?result.json:null;
if(json===null||firstText(json.childId)===null||firstText(json.reopenedFromChildId)!==childId||firstText(json.childId)===childId)
return {error:"the host did not confirm the exact linked replacement child",childId:firstText(json&&json.childId),uncertain:true};
parents[json.childId]=conversationId;
return {childId:json.childId,status:firstText(json.status),delivery:firstText(json.delivery)??"accepted",
reopenedFromChildId:childId,linkedReplacement:true,deduplicated:json.deduplicated===true,
promptMessageId:firstText(json.promptMessageId),promptDigest:firstText(json.promptDigest),
uncertain:json.uncertain===true||["uncertain","invoked-unconfirmed","local-write-unconfirmed"].includes(firstText(json.delivery))};
});
},
closeFailedTurn:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
var conversationId=firstText(request.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
var childId=firstText(request.childId);
if(childId===null)return Promise.resolve(bridgeError("an exact child session is required"));
if(typeof ROUTES.closeFailedTurn!=="string")return Promise.resolve(bridgeError("verified failure closure is unavailable in this host"));
return call("closeFailedTurn",{conversationId:conversationId,childId:childId}).then(function(result){
if(!result||typeof result!=="object")return bridgeError("the host did not return a closure result");
if(!result.ok)return bridgeError(firstText(result.error)??"verified closure was refused",firstText(result.code));
var json=result.json&&typeof result.json==="object"&&!Array.isArray(result.json)?result.json:null;
if(!json||json.childId!==childId||json.closedForReplacement!==true||json.status!=="failed")
return bridgeError("the host did not confirm verified failure closure");
var out={childId:childId,status:"failed",closedForReplacement:true,replayAllowed:json.replayAllowed===true,partialOutputPreserved:json.partialOutputPreserved===true};
var cleanDecision=sanitizeRecoveryDecision(json.recoveryDecision);
if(cleanDecision!==undefined)out.recoveryDecision=cleanDecision;
return out;
});
},
getGrantStatus:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
return call("list",{conversationId:conversationId,grantOnly:true}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(value.threadId!==conversationId||!["active","none"].includes(value.state)||!Number.isFinite(Date.parse(value.observedAt))||!Array.isArray(value.agents)||value.agents.length>64||value.agents.some(function(agent){return !agent||firstText(agent.kind)===null||firstText(agent.modelId)===null||firstText(agent.effortId)===null||!["read-only","isolated-worktree","current-branch"].includes(agent.targetMode);})||(value.state==="active"&&(firstText(value.turnId)===null||!value.agents.length))||(value.state==="none"&&value.agents.length))return bridgeError("the host did not confirm current ACP access");
var diagnostics=value.diagnostics==null?null:diagnosticSelection(value.diagnostics);
if(value.diagnostics!=null&&(diagnostics===null||diagnostics.some(function(item){return ["host-resource-summary","process-inventory","lifecycle-timing","diagnostic-events","network-health"].indexOf(item)===-1;})||(value.state==="none"&&diagnostics.length)))return bridgeError("the host did not confirm current diagnostics selection");
var trustedHost=value.trustedHost==null?null:trustedHostSelection(value.trustedHost);
if(value.trustedHost!=null&&(trustedHost===null||value.state==="none"))return bridgeError("the host did not confirm the current trusted-host selection");
var trustedHosts=value.trustedHosts==null?[]:value.trustedHosts;
if(!Array.isArray(trustedHosts)||trustedHosts.length>64||new Set(trustedHosts.map(function(item){return JSON.stringify([item&&item.agentKind,item&&item.modelId,item&&item.effortId]);})).size!==trustedHosts.length||trustedHosts.some(function(item){var selected=trustedHostSelection(item);return selected===null||selected.taskId!==conversationId||selected.turnId!==value.turnId||!value.agents.some(function(agent){return agent.kind===item.agentKind&&agent.modelId===item.modelId&&agent.effortId===item.effortId;});})||(value.state==="none"&&trustedHosts.length))return bridgeError("the host did not confirm the per-model trusted-host selections");
var autoApproval=value.autoApproval==null?null:value.autoApproval;
if(autoApproval!==null&&(!autoApproval||typeof autoApproval.selectedForTurn!=="boolean"||
  ![null,"explicit-refusal","input-conflict","input-pending","observer-not-active","observer-stale","diagnostic-unavailable"].includes(autoApproval.hold)))
  return bridgeError("the host did not confirm current automatic approval status");
noteHostCapabilities(value);
var grantOut={threadId:conversationId,turnId:value.turnId,state:value.state,observedAt:value.observedAt,agents:value.agents,diagnostics:diagnostics,trustedHost:trustedHost,trustedHosts:trustedHosts.map(trustedHostSelection),autoApproval:autoApproval,dispatchCapabilities:value.dispatchCapabilities??null};
if(Number.isSafeInteger(value.retainedForkCount)&&value.retainedForkCount>=0&&Array.isArray(value.retainedForks)&&value.retainedForks.length<=50)
  Object.assign(grantOut,{retainedForkCount:value.retainedForkCount,retainedForks:value.retainedForks});
var retainedSessions=value.retainedSessions==null?[]:value.retainedSessions;
if(!Array.isArray(retainedSessions)||retainedSessions.length>64||(value.state!=="none"&&retainedSessions.length>0)||
  new Set(retainedSessions.map(function(item){return item&&item.childId;})).size!==retainedSessions.length||
  retainedSessions.some(function(item){var workspace=item&&item.workspace;return !item||firstText(item.childId)===null||firstText(item.agentKind)===null||
    firstText(item.modelId)===null||firstText(item.effortId)===null||!["read-only","isolated-worktree","current-branch"].includes(item.targetMode)||
    item.accessMode!=="trusted-full-host"||firstText(item.routeId)===null||
    (item.projectRoot!==null&&typeof item.projectRoot!=="string")||
    (workspace!==null&&(!workspace||firstText(workspace.path)===null||!["read-only","read-write"].includes(workspace.access)));}))
  return bridgeError("the host did not confirm retained session access");
grantOut.retainedSessions=retainedSessions.map(function(item){return{childId:item.childId,agentKind:item.agentKind,modelId:item.modelId,
  effortId:item.effortId,targetMode:item.targetMode,accessMode:item.accessMode,routeId:item.routeId,projectRoot:item.projectRoot,
  workspace:item.workspace===null?null:{path:item.workspace.path,access:item.workspace.access}};});
if(value.lastAgentGrant!=null){
var last=value.lastAgentGrant;
if(!last||last.threadId!==conversationId||firstText(last.turnId)===null||!Array.isArray(last.agents)||!last.agents.length||last.agents.length>64||
last.agents.some(function(agent){return !agent||firstText(agent.kind)===null||firstText(agent.modelId)===null||firstText(agent.effortId)===null||
!["read-only","isolated-worktree","current-branch"].includes(agent.targetMode)||!["ordinary","trusted-full-host"].includes(agent.accessMode)||
!["enabled","disabled"].includes(agent.toolNetwork)||(agent.workspace!==null&&(!agent.workspace||typeof agent.workspace.path!=="string"||!["read-only","read-write"].includes(agent.workspace.access)));})||
!last.roles||!Array.isArray(last.roles.activeRoles)||!Array.isArray(last.roles.mainRoles)||!last.roles.parallelCounts||!last.roles.roster||
(last.scope!==undefined&&last.scope!=="task"&&last.scope!=="turn")||(last.autoApproval!==undefined&&typeof last.autoApproval!=="boolean")||
!Array.isArray(last.diagnostics)||last.diagnostics.some(function(item){return ["host-resource-summary","process-inventory","lifecycle-timing","diagnostic-events","network-health"].indexOf(item)===-1;}))
return bridgeError("the host did not confirm the previous ACP grant");
grantOut.lastAgentGrant=last;
}
if(value.roles!==undefined)grantOut.roles=value.roles;
if(value.councilPreferences!==undefined)grantOut.councilPreferences=value.councilPreferences;
if(value.scope!==undefined)grantOut.scope=value.scope;
return grantOut;
});
},
list:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("a parent conversation is required"));
// The panel reports what its last poll cost it, so the host can show the
// panel's own share of a poll. The report holds durations and counts.
var panelTiming=panelTimingOf(payload&&payload.panelTiming);
var sourceTurnId=validTurnId(payload&&payload.sourceTurnId);
var request={conversationId:conversationId};
if(sourceTurnId!==null)request.sourceTurnId=sourceTurnId;
if(panelTiming)request.panelTiming=panelTiming;
if(payload&&payload.storedFallback===true){
request.storedFallback=true;
if(payload.freshStored===true)request.freshStored=true;
}
return call("list",request).then(function(result){
if(!result.ok)return{...bridgeError(result.error),...(typeof result.code==="string"?{code:result.code}:{})};
if(!Array.isArray(result.json?.children)||result.json.children.some(function(child){return child?.parentTaskId!==conversationId;}))
return bridgeError("the host returned no verified session list for this conversation");
noteHostCapabilities(result.json);
var children=result.json.children.map(sanitizeChildResumeTurns);
for(var i=0;i<children.length;i++){var id=firstText(children[i]&&children[i].childId);if(id!==null)parents[id]=conversationId;}
return{children:children,costSummary:result.json.costSummary??null,dispatchCapabilities:result.json.dispatchCapabilities??null,storedOnly:result.json.storedOnly===true};
});
},
turnHistory:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
var cursor=payload&&payload.cursor!=null?firstText(payload.cursor):null;
if(conversationId===null||(payload&&payload.cursor!=null&&cursor===null))return Promise.resolve(bridgeError("a parent conversation and valid cursor are required"));
return call("turnHistory",{conversationId:conversationId,cursor:cursor}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(!Array.isArray(value.turns)||value.turns.length>50||value.turns.some(function(turn){return !turn||firstText(turn.turnId)===null||!["inProgress","completed","failed","interrupted","cancelled"].includes(turn.status);})||
(value.nextCursor!==null&&(firstText(value.nextCursor)===null||value.nextCursor===cursor)))return bridgeError("the host returned invalid turn history");
return{turns:value.turns,nextCursor:value.nextCursor};
});
},
read:function(payload){
var childId=firstText(payload&&payload.childId);
if(childId===null)return Promise.resolve(bridgeError("a childId is required"));
var conversationId=parentFor(payload);
if(conversationId===null)return Promise.resolve(bridgeError("the parent conversation for this child task is unknown"));
var args={childId:childId,conversationId:conversationId};
if(payload?.resumePreflight===true)args.resumePreflight=true;
if(payload&&payload.includeHistory===true){
args.includeHistory=true;
if(payload.historyBeforeSeq!==undefined&&Number.isSafeInteger(payload.historyBeforeSeq))args.historyBeforeSeq=payload.historyBeforeSeq;
if(payload.historyLimit!==undefined&&Number.isSafeInteger(payload.historyLimit))args.historyLimit=payload.historyLimit;
// The continuation cursor is bound to the head it was taken at.
if(payload.historyExpectSeq!==undefined&&Number.isSafeInteger(payload.historyExpectSeq))args.historyExpectSeq=payload.historyExpectSeq;
if(payload.historyExpectHash!==undefined&&typeof payload.historyExpectHash==="string")args.historyExpectHash=payload.historyExpectHash;
}
if(payload&&payload.historyView!==undefined){
args.historyView=payload.historyView;
if(payload.historyBeforeSeq!==undefined&&Number.isSafeInteger(payload.historyBeforeSeq))args.historyBeforeSeq=payload.historyBeforeSeq;
if(payload.historyLimit!==undefined&&Number.isSafeInteger(payload.historyLimit))args.historyLimit=payload.historyLimit;
}
return call("read",args).then(function(result){
if(!result.ok)return bridgeError(result.error,result.code);
var out={child:sanitizeChildResumeTurns(result.json.child),storedOnly:result.json.storedOnly===true};
var control=result.json.liveInterruptControl;
if(out.storedOnly&&out.child?.childId===childId&&control?.childId===childId&&control.conversationId===conversationId&&
typeof control.messageId==="string"&&/^[A-Za-z0-9:._-]{1,256}$/.test(control.messageId)&&
typeof control.interrupt==="boolean"&&typeof control.interrupting==="boolean"&&(control.interrupt||control.interrupting))
out.liveInterruptControl={messageId:control.messageId,interrupt:control.interrupt,interrupting:control.interrupting};
if(result.json.history!==undefined)out.history=result.json.history;
// The journal position of the retained messages, so the panel can place a
// projection row exactly among the journal-ordered rows.
if(result.json.messagePositions!==undefined)out.messagePositions=result.json.messagePositions;
// The message total of the snapshot the raw page was read at. A total from
// another snapshot cannot certify the page's head.
if(result.json.historyTotal!==undefined)out.historyTotal=result.json.historyTotal;
// The timing metadata is not the stored conversation. A page that could not
// be read is reported as incomplete instead of failing the whole read.
if(result.json.historyIncomplete!==undefined)out.historyIncomplete=result.json.historyIncomplete===true;
if(result.json.followUps!==undefined)out.followUps=result.json.followUps;
if(result.json.dispatchCapabilities!==undefined)out.dispatchCapabilities=result.json.dispatchCapabilities;
if(result.json.capabilities!==undefined)out.capabilities=result.json.capabilities;
if(out.child&&typeof out.child==="object"){
if(result.json.followUps!==undefined&&out.child.followUps===undefined)out.child.followUps=result.json.followUps;
if(result.json.history!==undefined&&out.child.history===undefined)out.child.history=result.json.history;
}
return out;
});
},
sessionSlashCommands:function(payload){
var childId=firstText(payload&&payload.childId);
var conversationId=parentFor(payload);
if(childId===null||conversationId===null)return Promise.resolve(bridgeError("an exact session is required"));
return call("sessionSlashCommands",{childId:childId,conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(!value||value.childId!==childId||value.sessionId!==null&&firstText(value.sessionId)===null)
return bridgeError("the host did not confirm the exact session");
var rows=Array.isArray(value.commands)?value.commands:null;
if(rows===null||rows.length>256||value.sessionId===null&&rows.length>0||
!Number.isSafeInteger(value.revision)||value.revision<0)
return bridgeError("the host returned an invalid slash command catalog");
var commands=[];
for(var i=0;i<rows.length;i++){
var row=rows[i];
if(!row||typeof row!=="object"||typeof row.name!=="string"||typeof row.description!=="string"||
typeof row.hint!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.name)||
row.description.length>1024||row.hint.length>256)
return bridgeError("the host returned an invalid slash command");
commands.push({name:row.name,description:row.description,hint:row.hint});
}
return{childId:childId,sessionId:value.sessionId===null?null:firstText(value.sessionId),commands:commands,
revision:value.revision,observedAt:typeof value.observedAt==="string"?value.observedAt:null};
});
},
previewReply:function(payload){
var childId=firstText(payload&&payload.childId),messageId=firstText(payload&&payload.messageId);
var conversationId=parentFor(payload);
if(childId===null||messageId===null||conversationId===null)return Promise.resolve(bridgeError("a conversation, child and reply are required"));
return call("previewReply",{childId:childId,messageId:messageId,conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var path=firstText(result.json.path);
return path!==null&&path.startsWith("/")?{path:path}:bridgeError("the host did not provide a preview file");
});
},
interruptTurn:function(payload){
var childId=firstText(payload&&payload.childId);
var conversationId=parentFor(payload);
var messageId=firstText(payload&&payload.messageId);
if(childId===null||conversationId===null||messageId===null)
return Promise.resolve(bridgeError("an exact running child turn is required"));
return call("interruptTurn",{childId:childId,conversationId:conversationId,messageId:messageId}).then(function(result){
if(!result.ok)return bridgeError(result.error,result.code);
if(result.json?.childId!==childId||result.json.interrupted!==true||result.json.sessionRetained!==true)
return bridgeError("the host did not confirm interruption on the selected session");
return{childId:childId,interrupted:true,sessionRetained:true};
});
},
reconcileSession:function(payload){
var childId=firstText(payload&&payload.childId),conversationId=parentFor(payload);
var disposition=payload?.disposition;
if(childId===null||conversationId===null||!["recheck","abandon"].includes(disposition))
return Promise.resolve(bridgeError("an exact parent, child and cleanup action are required"));
return call("reconcileSession",{childId:childId,conversationId:conversationId,disposition:disposition,
...(disposition==="abandon"?{expectedHistoryHead:payload.expectedHistoryHead}:{})}).then(function(result){
if(!result.ok)return bridgeError(result.error,result.code);
var receipt=result.json?.cleanupReconciliation;
if(result.json?.childId!==childId||!["confirmed","unconfirmed"].includes(receipt?.transport)||
![null,"abandoned"].includes(receipt.disposition)||(disposition==="abandon"&&receipt.disposition!=="abandoned"))
return bridgeError("the host did not confirm the selected session's cleanup observation");
return{childId:childId,cleanupReconciliation:{transport:receipt.transport,disposition:receipt.disposition}};
});
},
cancel:function(payload){
var childId=firstText(payload&&payload.childId);
if(childId===null)return Promise.resolve(bridgeError("a childId is required"));
var conversationId=parentFor(payload);
if(conversationId===null)return Promise.resolve(bridgeError("the parent conversation for this child task is unknown"));
var sourceTurnId=validTurnId(payload&&payload.sourceTurnId);
return call("cancel",{childId:childId,conversationId:conversationId,...(payload&&payload.stopAutomaticFollowUp===true?{stopAutomaticFollowUp:true}:{}),...(sourceTurnId===null?{}:{sourceTurnId:sourceTurnId})}).then(function(result){
if(!result.ok)return result.childId===childId&&result.status==="cancelling"
?{childId:childId,status:"cancelling",cancelled:false,pending:true,automaticResumeStopped:result.automaticResumeStopped===true,resumeAuthorized:false,error:result.error}:bridgeError(result.error);
var fenced=result.json.closedAndFenced===true;
var stoppedRetry=result.json.automaticResumeStopped===true;
var alreadyTerminal=result.json.alreadyTerminal===true;
if(result.json.cancelled!==true&&!fenced&&!stoppedRetry&&!alreadyTerminal)return bridgeError("the host did not confirm cancellation");
return{childId:childId,cancelled:result.json.cancelled===true,closedAndFenced:fenced,transportDrained:result.json.transportDrained===true,resumeAuthorized:false,status:firstText(result.json.status),automaticResumeStopped:stoppedRetry,alreadyTerminal:alreadyTerminal,cleanupConfirmed:result.json.cleanupConfirmed===true};
});
},
readQueuedFollowUpText:function(payload){
var childId=firstText(payload&&payload.childId),messageId=firstText(payload&&payload.messageId);
if(childId===null||messageId===null)return Promise.resolve(bridgeError("an exact child and queued message are required"));
var conversationId=parentFor(payload);
if(conversationId===null)return Promise.resolve(bridgeError("the parent conversation for this child task is unknown"));
return call("readQueuedFollowUpText",{childId:childId,messageId:messageId,conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
return result.json&&result.json.childId===childId&&result.json.messageId===messageId&&typeof result.json.text==="string"&&result.json.textComplete===true?{childId:childId,messageId:messageId,text:result.json.text,textBytes:result.json.textBytes,textComplete:true,revision:firstText(result.json.revision),queuedAt:result.json.queuedAt||null,state:result.json.state||null,delivery:result.json.delivery||null}:bridgeError("the host did not confirm the full queued message");
});
},
editQueuedFollowUp:function(payload){
var childId=firstText(payload&&payload.childId),messageId=firstText(payload&&payload.messageId),message=payload&&typeof payload.message==="string"?payload.message:"";
if(childId===null||messageId===null)return Promise.resolve(bridgeError("an exact child and queued message are required"));
if(!message.trim())return Promise.resolve(bridgeError("a replacement message is required"));
var conversationId=parentFor(payload);
if(conversationId===null)return Promise.resolve(bridgeError("the parent conversation for this child task is unknown"));
var editParams={childId:childId,messageId:messageId,message:message,conversationId:conversationId};
var expectedRevision=firstText(payload&&payload.expectedRevision);
if(expectedRevision!==null)editParams.expectedRevision=expectedRevision;
return call("editQueuedFollowUp",editParams).then(function(result){
if(!result.ok)return bridgeError(result.error);
return result.json&&result.json.edited===true&&result.json.childId===childId&&result.json.messageId===messageId?{edited:true,childId:childId,messageId:messageId,text:result.json.text,revision:firstText(result.json.revision),state:result.json.state,delivery:result.json.delivery,queuedAt:result.json.queuedAt||null}:bridgeError("the host did not confirm this queued edit");
});
},
deleteQueuedFollowUp:function(payload){
var childId=firstText(payload&&payload.childId),messageId=firstText(payload&&payload.messageId);
if(childId===null||messageId===null)return Promise.resolve(bridgeError("an exact child and queued message are required"));
var conversationId=parentFor(payload);
if(conversationId===null)return Promise.resolve(bridgeError("the parent conversation for this child task is unknown"));
return call("deleteQueuedFollowUp",{childId:childId,messageId:messageId,conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
return result.json&&result.json.deleted===true&&result.json.childId===childId&&result.json.messageId===messageId?{deleted:true,alreadyDeleted:result.json.alreadyDeleted===true,childId:childId,messageId:messageId}:bridgeError("the host did not confirm this queued delete");
});
},
validateFolder:function(payload){
if(typeof ROUTES.validateFolder!=="string")return Promise.resolve(bridgeError("Folder validation is unavailable"));
return call("validateFolder",{conversationId:firstText(payload&&payload.conversationId),
kind:payload&&payload.kind,path:payload&&payload.path}).then(function(result){
return result.ok&&result.json?.valid===true?{valid:true}:bridgeError(result.error||"The folder could not be validated");
});
},
// User-click folder picker only: one host call, no grant/dispatch/selection
// write. The host validates the picked folder before returning it.
chooseFolder:function(payload){
if(typeof ROUTES.chooseFolder!=="string")return Promise.resolve(bridgeError("Folder picker is unavailable"));
var kind=payload&&payload.kind;
if(kind!=="workspace"&&kind!=="report")return Promise.resolve(bridgeError("Choose a workspace or report folder"));
var conversationId=payload&&payload.conversationId;
if(conversationId!=null&&!/^[A-Za-z0-9:._-]{1,256}$/.test(conversationId))return Promise.resolve(bridgeError("ACP chat scope is invalid"));
var rawWorkspace=payload&&Object.prototype.hasOwnProperty.call(payload,"workspace")?payload.workspace:null;
var workspace=null;
if(rawWorkspace!=null){if(typeof rawWorkspace!=="object"||Array.isArray(rawWorkspace))return Promise.resolve(bridgeError("Workspace scope is invalid"));var workspacePath=firstText(rawWorkspace.path);var workspaceAccess=rawWorkspace.access;if(rawWorkspace.path!=null&&workspacePath===null)return Promise.resolve(bridgeError("Workspace scope path is invalid"));if(workspacePath!==null&&(workspacePath.charAt(0)!=="/"||workspacePath.length>4096||/[\\0\\r\\n]/.test(workspacePath)))return Promise.resolve(bridgeError("Workspace scope path is invalid"));if(workspaceAccess!=null&&workspaceAccess!=="read-only"&&workspaceAccess!=="read-write")return Promise.resolve(bridgeError("Workspace scope access is invalid"));workspace={};if(workspacePath!==null)workspace.path=workspacePath;if(workspaceAccess!=null)workspace.access=workspaceAccess;}
var projectRoot=payload&&Object.prototype.hasOwnProperty.call(payload,"projectRoot")?payload.projectRoot:null;
if(projectRoot!==null&&(typeof projectRoot!=="string"||projectRoot.charAt(0)!=="/"||projectRoot.length>4096||/[\\0\\r\\n]/.test(projectRoot)))return Promise.resolve(bridgeError("ACP project checkout is invalid"));
var defaultPath=payload&&Object.prototype.hasOwnProperty.call(payload,"defaultPath")?payload.defaultPath:null;
if(defaultPath!==null&&(typeof defaultPath!=="string"||defaultPath.charAt(0)!=="/"||defaultPath.length>4096||/[\\0\\r\\n]/.test(defaultPath)))return Promise.resolve(bridgeError("The starting folder is invalid"));
var chooseParams={conversationId:firstText(conversationId),kind:kind,workspace:workspace,projectRoot:projectRoot,defaultPath:defaultPath};
if(payload&&payload.projectFolder===true)chooseParams.projectFolder=true;
return call("chooseFolder",chooseParams).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
if(json&&json.canceled===true&&json.path==null)return{canceled:true};
if(json&&json.canceled===false&&typeof json.path==="string"&&json.path.charAt(0)==="/"&&json.kind===kind&&json.valid===true)return{canceled:false,path:json.path,kind:json.kind,valid:true};
return bridgeError("the host did not confirm the folder selection");
});
},
prepareGrant:function(payload){
var browserAgents=browserAgentsRequest(payload&&payload.browserAgents);
if(browserAgents===null)return Promise.resolve(bridgeError("browserAgents must name exact agent, model and effort tuples"));
var conversationId=firstText(payload&&payload.conversationId);
var agentKinds=payload&&Array.isArray(payload.agentKinds)?payload.agentKinds:[];
var agentConfigs=payload&&Array.isArray(payload.agentConfigs)?payload.agentConfigs:[];
var councilSelectionScope=payload&&payload.councilSelectionScope!=null?payload.councilSelectionScope:"turn";
var selectionGroups=payload&&Array.isArray(payload.selectionGroups)?payload.selectionGroups:[];
var diagnostics=diagnosticSelection(payload&&payload.diagnostics);
var trustedHost=trustedHostRequest(payload&&payload.trustedHost);
var trustedHosts=trustedHostsRequest(payload&&payload.trustedHosts,trustedHost.value);
if(diagnostics===null)return Promise.resolve(bridgeError("diagnostics must be a distinct list of category names"));
if(!trustedHost.ok)return Promise.resolve(bridgeError(trustedHost.error));
if(!trustedHosts.ok)return Promise.resolve(bridgeError(trustedHosts.error));
if(councilSelectionScope!=="task"&&councilSelectionScope!=="turn"&&councilSelectionScope!=="prompt")return Promise.resolve(bridgeError("Invalid council selection scope"));
if(agentKinds.some(function(kind){return typeof kind!=="string"||kind==="";}))return Promise.resolve(bridgeError("every selected agent needs an exact kind"));
var choiceError=validateGrantChoices(agentKinds,agentConfigs);
if(choiceError!==null)return Promise.resolve(bridgeError(choiceError));
return call("prepareGrant",{conversationId:conversationId,agentKinds:agentKinds,agentConfigs:agentConfigs,selectionGroups:selectionGroups,diagnostics:diagnostics,trustedHost:trustedHost.value,trustedHosts:trustedHosts.value,browserAgents:browserAgents,projectRoot:payload&&payload.projectRoot||null,councilPreferences:payload&&payload.councilPreferences||null,autoApprovePlans:payload?.autoApprovePlans,councilSelectionScope:councilSelectionScope,rendererPreflightMs:Number.isSafeInteger(payload&&payload.rendererPreflightMs)?payload.rendererPreflightMs:null}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json,intentId=firstText(json.intentId);
if(!confirmedBrowserAgents(browserAgents,json.browserAgents))return rejectUnconfirmedPreparation(json.prepared===true?intentId:null);
var preparedSelection=confirmedPreparedAgentConfigs(agentConfigs,json.agentConfigs);
if(json.prepared!==true||intentId===null||!Number.isFinite(json.expiresAtMs)||!confirmedDiagnostics(diagnostics,json.diagnostics)||json.councilSelectionScope!==councilSelectionScope||!trustedHostConfirmed(trustedHost.value,json.trustedHost)||!trustedHostsConfirmed(trustedHosts.value,json.trustedHosts,trustedHost.value,false)||!Array.isArray(json.agentKinds)||json.agentKinds.length!==agentKinds.length||agentKinds.some(function(kind){return json.agentKinds.indexOf(kind)===-1;})||preparedSelection.configs===null||JSON.stringify(json.selectionGroups||[])!==JSON.stringify(selectionGroups))return rejectUnconfirmedPreparation(json.prepared===true?intentId:null,preparedSelection.kind);
return{prepared:true,intentId:intentId,expiresAtMs:json.expiresAtMs,agentKinds:agentKinds.slice(),agentConfigs:preparedSelection.configs,selectionGroups:selectionGroups.slice(),diagnostics:diagnostics.slice(),browserAgents:browserAgents.slice(),councilSelectionScope:councilSelectionScope,trustedHosts:trustedHosts.value.slice(),trustedHost:trustedHost.value===null?null:{accessMode:"trusted-full-host",routeId:json.trustedHost.routeId,agentKind:json.trustedHost.agentKind,modelId:json.trustedHost.modelId,effortId:json.trustedHost.effortId,launchState:json.trustedHost.launchState,launchReason:firstText(json.trustedHost.launchReason)}};
});
},
abortGrant:function(payload){
var intentId=firstText(payload&&payload.intentId);
if(intentId===null)return Promise.resolve(bridgeError("an exact ACP submission intent is required"));
// The reason is a bounded diagnostic line for the host's grant record; it carries no authority.
var reason=firstText(payload&&payload.reason);
return call("abortGrant",reason===null?{intentId:intentId}:{intentId:intentId,reason:reason.replace(/\s+/g," ").slice(0,240)}).then(function(result){
if(!result.ok)return bridgeError(result.error);
return result.json.aborted===true&&firstText(result.json.intentId)===intentId?{aborted:true,intentId:intentId}:bridgeError("the host did not confirm this ACP intent abort");
});
},
grantCommit:function(payload){
var browserAgents=browserAgentsRequest(payload&&payload.browserAgents);
if(browserAgents===null)return Promise.resolve(bridgeError("browserAgents must name exact agent, model and effort tuples"));
var conversationId=firstText(payload&&payload.conversationId),threadId=firstText(payload&&payload.threadId),turnId=firstText(payload&&payload.turnId);
var newTaskCreation=payload&&payload.newTaskCreation||null;
var intentId=firstText(payload&&payload.intentId);
var agentKinds=payload&&Array.isArray(payload.agentKinds)?payload.agentKinds:[];
var agentConfigs=payload&&Array.isArray(payload.agentConfigs)?payload.agentConfigs:[];
var councilSelectionScope=payload&&payload.councilSelectionScope!=null?payload.councilSelectionScope:"turn";
var selectionGroups=payload&&Array.isArray(payload.selectionGroups)?payload.selectionGroups:[];
var diagnostics=diagnosticSelection(payload&&payload.diagnostics);
var trustedHost=trustedHostRequest(payload&&payload.trustedHost);
var trustedHosts=trustedHostsRequest(payload&&payload.trustedHosts,trustedHost.value);
if(diagnostics===null)return Promise.resolve(bridgeError("diagnostics must be a distinct list of category names"));
if(!trustedHost.ok)return Promise.resolve(bridgeError(trustedHost.error));
if(!trustedHosts.ok)return Promise.resolve(bridgeError(trustedHosts.error));
if(councilSelectionScope!=="task"&&councilSelectionScope!=="turn"&&councilSelectionScope!=="prompt")return Promise.resolve(bridgeError("Invalid council selection scope"));
if(conversationId===null||threadId===null||turnId===null||intentId===null||conversationId!==threadId)return Promise.resolve(bridgeError("an exact parent task, turn, and pre-submit intent are required"));
if(newTaskCreation!==null&&(newTaskCreation.status!=="created"||newTaskCreation.conversationId!==threadId||newTaskCreation.firstTurn?.status!=="accepted"||newTaskCreation.firstTurn.turnId!==turnId))return Promise.resolve(bridgeError("the new task creation does not match this turn"));
if(agentKinds.some(function(kind){return typeof kind!=="string"||kind==="";}))return Promise.resolve(bridgeError("every selected agent needs an exact kind"));
var choiceError=validateGrantChoices(agentKinds,agentConfigs);
if(choiceError!==null)return Promise.resolve(bridgeError(choiceError));
return call("grantCommit",{conversationId:conversationId,threadId:threadId,turnId:turnId,intentId:intentId,agentKinds:agentKinds,agentConfigs:agentConfigs,selectionGroups:selectionGroups,diagnostics:diagnostics,trustedHost:trustedHost.value,trustedHosts:trustedHosts.value,browserAgents:browserAgents,councilSelectionScope:councilSelectionScope,newTaskCreation:newTaskCreation,rendererSubmitMs:Number.isSafeInteger(payload&&payload.rendererSubmitMs)?payload.rendererSubmitMs:null}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
if(!confirmedBrowserAgents(browserAgents,json.browserAgents))return bridgeError("the host did not confirm this exact turn grant, trusted-host selection, and model configuration");
if(json.committed!==true||firstText(json.threadId)!==threadId||firstText(json.turnId)!==turnId||!confirmedDiagnostics(diagnostics,json.diagnostics)||json.councilSelectionScope!==councilSelectionScope||!Array.isArray(json.agentKinds)||json.agentKinds.length!==agentKinds.length||agentKinds.some(function(kind){return json.agentKinds.indexOf(kind)===-1;})||!Array.isArray(json.agentConfigs)||json.agentConfigs.length!==agentConfigs.length||agentConfigs.some(function(config){return !json.agentConfigs.some(function(echo){return echo.kind===config.kind&&echo.modelId===config.modelId&&echo.effortId===config.effortId&&(echo.fastMode===true)===(config.fastMode===true)&&echo.catalogRevision===config.catalogRevision&&echo.runtimeRevision===config.runtimeRevision&&(echo.targetMode||"read-only")===(config.targetMode||"read-only")&&(echo.accessMode||"sandboxed")===(config.accessMode||"sandboxed")&&(echo.toolNetworkDisabled===true)===(config.toolNetworkDisabled===true)&&(echo.deepSeekTeamwork===true)===(config.deepSeekTeamwork===true)&&confirmedWorkspace(config.workspace,echo.assignedWorkspace)&&confirmedOutputFolder(config.outputFolder,echo.outputFolder);});})||JSON.stringify(json.selectionGroups||[])!==JSON.stringify(selectionGroups)||(trustedHost.value===null&&json.trustedHost!=null)||(trustedHost.value!==null&&(!trustedHostConfirmed(trustedHost.value,json.trustedHost)||trustedHostSelection(json.trustedHost)===null))||!trustedHostsConfirmed(trustedHosts.value,json.trustedHosts,trustedHost.value,true,threadId,turnId))return bridgeError("the host did not confirm this exact turn grant, trusted-host selection, and model configuration");
var taskCouncil=null;
if(councilSelectionScope==="task"){
if(!json.taskCouncil||typeof json.taskCouncil!=="object"||typeof json.taskCouncil.saved!=="boolean")return bridgeError("the host did not confirm the task council state");
if(json.taskCouncil.saved===true&&(firstText(json.taskCouncil.revision)===null||!/^[0-9a-f-]{36}$/.test(json.taskCouncil.revision)))return bridgeError("the host did not confirm the saved task council revision");
taskCouncil=json.taskCouncil.saved===true?{saved:true,revision:json.taskCouncil.revision}:{saved:false,reason:firstText(json.taskCouncil.reason)};
}
return{committed:true,threadId:threadId,turnId:turnId,agentKinds:agentKinds.slice(),agentConfigs:agentConfigs.slice(),selectionGroups:selectionGroups.slice(),diagnostics:diagnostics.slice(),browserAgents:browserAgents.slice(),trustedHost:trustedHostSelection(json.trustedHost),trustedHosts:trustedHosts.value.length?(json.trustedHosts||[]).map(trustedHostSelection):[],councilSelectionScope:councilSelectionScope,
...(taskCouncil===null?{}:{taskCouncil:taskCouncil}),
...(typeof json.autoApprovePlans==="boolean"?{autoApprovePlans:json.autoApprovePlans}:{}),
...(typeof json.planAutoApprovalRevision==="string"&&/^[a-f0-9-]{36}$/.test(json.planAutoApprovalRevision)?{planAutoApprovalRevision:json.planAutoApprovalRevision}:{})};
});
},
readModelWaitPreferences:function(){
return call("readModelWaitPreferences",{}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var models=result.json&&result.json.models;
return Array.isArray(models)&&models.length<=256&&models.every(function(item){return item&&typeof item.kind==="string"&&typeof item.modelId==="string";})
?{models:models}:bridgeError("the host did not confirm slow-model preferences");
});
},
setModelWaitPreference:function(payload){
var kind=firstText(payload&&payload.kind),modelId=firstText(payload&&payload.modelId);
if(kind===null||modelId===null||typeof(payload&&payload.slow)!=="boolean")return Promise.resolve(bridgeError("an exact agent and model are required"));
return call("setModelWaitPreference",{kind:kind,modelId:modelId,slow:payload.slow}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var models=result.json&&result.json.models;
return Array.isArray(models)&&models.length<=256&&models.every(function(item){return item&&typeof item.kind==="string"&&typeof item.modelId==="string";})
?{models:models}:bridgeError("the host did not confirm the slow-model preference");
});
},
readAutoCompactPreferences:function(){
return call("readAutoCompactPreferences",{}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json&&typeof result.json==="object"?result.json:{};
var decisions=json.decisions;
return Array.isArray(decisions)&&decisions.length<=256&&decisions.every(function(item){return item&&typeof item.kind==="string"&&typeof item.modelId==="string"&&typeof item.enabled==="boolean";})
?{version:2,decisions:decisions,migratedFromVersion1:json.migratedFromVersion1===true}:bridgeError("the host did not confirm auto-compact preferences");
});
},
setAutoCompactPreference:function(payload){
var kind=firstText(payload&&payload.kind),modelId=firstText(payload&&payload.modelId);
if(kind===null||modelId===null||typeof(payload&&payload.enabled)!=="boolean")return Promise.resolve(bridgeError("an exact agent and model are required"));
return call("setAutoCompactPreference",{kind:kind,modelId:modelId,enabled:payload.enabled}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json&&typeof result.json==="object"?result.json:{};
var decisions=json.decisions;
return Array.isArray(decisions)&&decisions.length<=256&&decisions.every(function(item){return item&&typeof item.kind==="string"&&typeof item.modelId==="string"&&typeof item.enabled==="boolean";})
?{version:2,decisions:decisions,migratedFromVersion1:json.migratedFromVersion1===true}:bridgeError("the host did not confirm auto-compact preferences");
});
},
readAcpAppWideState:function(){
// The application settings need the app-wide ACP state in one answer. It
// is the host's own startup status without a chat scope, so it is never a
// per-chat answer.
return call("acpStartupStatus",{}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
if(!json||typeof json.enabled!=="boolean"||typeof json.defaultEnabled!=="boolean"||
!Number.isSafeInteger(json.revision)||json.revision<0)
return bridgeError("the host did not confirm the app-wide ACP state");
// Keep the bridge cache on the revision the host just reported, and
// answer the freshest state it holds, so a caller never sees an older
// revision than the bridge already has.
applyAcpStartup(json.enabled,json.revision,json.defaultEnabled);
return {enabled:acpStartupEnabled,defaultEnabled:acpDefaultEnabled,revision:acpStartupRevision};
});
},
readAcpCouncilLayout:function(){return call("readAcpCouncilLayout",{}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var layout=result.json&&result.json.layout;
var out={layout:layout};
if(result.json&&["default","file","memory"].includes(result.json.source))out.source=result.json.source;
return layout==="classic"||layout==="ledger"?out:bridgeError("the host did not confirm the ACP council layout");
});
},
writeAcpCouncilLayout:function(payload){
var layout=payload&&payload.layout;
if(layout!=="classic"&&layout!=="ledger")return Promise.resolve(bridgeError("ACP council layout must be classic or ledger"));
return call("writeAcpCouncilLayout",{layout:layout}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var confirmed=result.json&&result.json.layout;
var out={layout:confirmed,persisted:result.json.persisted!==false};
if(result.json&&["default","file","memory"].includes(result.json.source))out.source=result.json.source;
return confirmed==="classic"||confirmed==="ledger"
?out
:bridgeError("the host did not confirm the ACP council layout");
});
},
readCouncilProductionMode:function(){
return call("readCouncilProductionMode",{}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
var mode=json&&json.mode;
if(!["off","observe","enforce"].includes(mode))return bridgeError("the host did not confirm the Council mode");
var out={mode:mode,status:["off","observe","enforce","invalid"].includes(json.status)?json.status:"off"};
if(typeof json.version==="number")out.version=json.version;
out.protocolPinned=json.protocolPinned===true;
return out;
});
},
setCouncilProductionMode:function(payload){
var mode=payload&&payload.mode;
if(!["off","observe","enforce"].includes(mode))return Promise.resolve(bridgeError("the Council mode must be off, observe or enforce"));
var confirmEnforce=payload&&payload.confirmEnforce===true;
return call("setCouncilProductionMode",{mode:mode,confirmEnforce:confirmEnforce}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
if(!["off","observe","enforce"].includes(json&&json.mode))return bridgeError("the host did not confirm the new Council mode");
return {mode:json.mode,status:["off","observe","enforce","invalid"].includes(json.status)?json.status:"off",
changed:json.changed===true,previous:["off","observe","enforce"].includes(json.previous)?json.previous:null,
version:typeof json.version==="number"?json.version:null,protocolPinned:json.protocolPinned===true};
});
},
readContextOccupancy:function(payload){
var childId=firstText(payload&&payload.childId);
if(childId===null)return Promise.resolve(bridgeError("an exact child session is required"));
var conversationId=parentFor(payload);
if(conversationId===null)return Promise.resolve(bridgeError("the parent conversation for this child task is unknown"));
return call("readContextOccupancy",{childId:childId,conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
if(json===null||typeof json!=="object"||Array.isArray(json)||firstText(json.childId)!==childId||typeof json.known!=="boolean"||(json.percent!==null&&typeof json.percent!=="number")||(json.observedAt!==null&&typeof json.observedAt!=="string")||typeof json.fresh!=="boolean"||typeof json.stale!=="boolean")return bridgeError("the host did not confirm context occupancy");
return json;
});
},
readPlanAutoApproval:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("an exact task is required"));
return call("readPlanAutoApproval",{conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var revision=result.json.revision;
return result.json.conversationId===conversationId&&typeof result.json.enabled==="boolean"&&typeof result.json.available==="boolean"&&
((result.json.available===true&&typeof revision==="string"&&/^[0-9a-f-]{36}$/.test(revision))||(result.json.available===false&&revision===null))
?{conversationId:conversationId,enabled:result.json.enabled,available:result.json.available,revision:revision}:bridgeError("the host did not confirm the task's automatic approval setting");
});
},
readTaskAttentionAlerts:function(payload){
return taskAttentionAlerts("readTaskAttentionAlerts",payload);
},
setTaskAttentionAlerts:function(payload){
return taskAttentionAlerts("setTaskAttentionAlerts",payload);
},
readAutopilotMode:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("an exact task is required"));
return call("readAutopilotMode",{conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
function invalid(){return bridgeError("the host did not confirm ACP Autopilot state");}
if(!json||typeof json!=="object"||Array.isArray(json))return invalid();
if(json.conversationId!==conversationId||typeof json.enabled!=="boolean"||typeof json.allowAll!=="boolean"||
(json.includeUnstarted!==undefined&&typeof json.includeUnstarted!=="boolean")||
typeof json.revision!=="string"||!/^[0-9a-f-]{36}$/.test(json.revision))return invalid();
// The host repeats one agent, model and effort across access modes and targets.
function rowKey(row){return JSON.stringify([row.kind,row.modelId,row.effortId,row.accessMode,row.targetMode]);}
function parseChoices(list){
if(!Array.isArray(list))return null;
var out=[],seen=new Set();
for(var i=0;i<list.length;i++){
var choice=list[i];
if(!choice||typeof choice!=="object"||Array.isArray(choice)||
typeof choice.kind!=="string"||!choice.kind||
typeof choice.modelId!=="string"||!choice.modelId||
typeof choice.effortId!=="string"||!choice.effortId||
!["read-only","isolated-worktree","current-branch"].includes(choice.targetMode)||
!["ordinary","trusted-full-host"].includes(choice.accessMode)||
typeof choice.toolNetworkDisabled!=="boolean"||
typeof choice.deepSeekTeamwork!=="boolean"||
!Number.isSafeInteger(choice.liveSessionCount)||choice.liveSessionCount<0||
typeof choice.selected!=="boolean")return null;
var id=rowKey(choice);
if(seen.has(id))return null;
seen.add(id);
out.push({kind:choice.kind,modelId:choice.modelId,effortId:choice.effortId,
targetMode:choice.targetMode,accessMode:choice.accessMode,
toolNetworkDisabled:choice.toolNetworkDisabled,deepSeekTeamwork:choice.deepSeekTeamwork,
liveSessionCount:choice.liveSessionCount,selected:choice.selected});
}
return out;
}
var choices=parseChoices(json.choices),availableChoices=parseChoices(json.availableChoices);
if(choices===null||availableChoices===null)return invalid();
var includeUnstarted=json.includeUnstarted===true;
var availableByKey=new Map(),expectedCount=0;
for(var j=0;j<availableChoices.length;j++){
var row=availableChoices[j];
availableByKey.set(rowKey(row),row);
if(includeUnstarted||row.liveSessionCount>0)expectedCount++;
}
if(choices.length!==expectedCount)return invalid();
for(var k=0;k<choices.length;k++){
var item=choices[k],match=availableByKey.get(rowKey(item));
if(!match||(!includeUnstarted&&item.liveSessionCount===0)||
item.targetMode!==match.targetMode||item.accessMode!==match.accessMode||
item.toolNetworkDisabled!==match.toolNetworkDisabled||item.deepSeekTeamwork!==match.deepSeekTeamwork||
item.liveSessionCount!==match.liveSessionCount||item.selected!==match.selected)return invalid();
}
return{conversationId:conversationId,enabled:json.enabled,revision:json.revision,allowAll:json.allowAll,
includeUnstarted:includeUnstarted,choices:choices,availableChoices:availableChoices};
});
},
setAutopilotMode:function(payload){
var conversationId=firstText(payload&&payload.conversationId),revision=firstText(payload&&payload.expectedRevision);
if(conversationId===null||typeof payload?.enabled!=="boolean"||typeof payload?.allowAll!=="boolean"||
 (payload?.includeUnstarted!==undefined&&typeof payload.includeUnstarted!=="boolean")||
!Array.isArray(payload?.choices)||payload.choices.length>64||payload.enabled&&(revision===null||!/^[0-9a-f-]{36}$/.test(revision)))
return Promise.resolve(bridgeError("an exact task, selection and current Autopilot revision are required"));
return call("setAutopilotMode",{conversationId:conversationId,enabled:payload.enabled,allowAll:payload.allowAll,
includeUnstarted:payload.includeUnstarted===true,choices:payload.choices,expectedRevision:revision}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var json=result.json;
return json.conversationId===conversationId&&typeof json.enabled==="boolean"&&typeof json.revision==="string"&&/^[0-9a-f-]{36}$/.test(json.revision)&&typeof json.conflict==="boolean"
?{conversationId:conversationId,enabled:json.enabled,revision:json.revision,conflict:json.conflict}:bridgeError("the host did not confirm ACP Autopilot state");
});
},
setPlanAutoApproval:function(payload){
var conversationId=firstText(payload&&payload.conversationId),expectedRevision=firstText(payload&&payload.expectedRevision),operationId=firstText(payload&&payload.operationId);
if(conversationId===null||!payload||payload.enabled!==true||!expectedRevision||!/^[0-9a-f-]{36}$/.test(expectedRevision)||!operationId||!/^[0-9a-f]{32}$/.test(operationId))return Promise.resolve(bridgeError("an exact task, explicit enable and current preference revision are required"));
return call("setPlanAutoApproval",{conversationId:conversationId,enabled:true,expectedRevision:expectedRevision,operationId:operationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var revision=result.json.revision;
return result.json.conversationId===conversationId&&result.json.enabled===true&&typeof revision==="string"&&/^[0-9a-f-]{36}$/.test(revision)&&revision!==expectedRevision
?{conversationId:conversationId,enabled:true,revision:revision}:bridgeError("the host did not confirm automatic approval was enabled");
});
},
disablePlanAutoApproval:function(payload){
var conversationId=firstText(payload&&payload.conversationId),intentId=firstText(payload&&payload.intentId),expectedRevision=firstText(payload&&payload.expectedRevision),relatedOperationId=firstText(payload&&payload.relatedOperationId);
if(conversationId===null&&intentId===null||conversationId!==null&&(!expectedRevision||!/^[0-9a-f-]{36}$/.test(expectedRevision))||relatedOperationId!==null&&!/^[0-9a-f]{32}$/.test(relatedOperationId))return Promise.resolve(bridgeError("an exact task revision or pending ACP intent is required"));
return call("disablePlanAutoApproval",{conversationId:conversationId,intentId:intentId,expectedRevision:expectedRevision,relatedOperationId:relatedOperationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var revision=result.json.revision;
if(result.json.conflict===true&&result.json.conversationId===conversationId&&result.json.intentId===intentId&&typeof result.json.enabled==="boolean"&&(revision===null||typeof revision==="string"&&/^[0-9a-f-]{36}$/.test(revision)))return{disabled:false,conflict:true,conversationId:conversationId,intentId:intentId,revision:revision,enabled:result.json.enabled};
return result.json.disabled===true&&result.json.conversationId===conversationId&&result.json.intentId===intentId&&
((conversationId===null&&revision===null)||(conversationId!==null&&typeof revision==="string"&&/^[0-9a-f-]{36}$/.test(revision)))
?{disabled:true,conversationId:conversationId,intentId:intentId,revision:revision}:bridgeError("the host did not confirm automatic approval was disabled");
});
},
revokeGrant:function(payload){
var conversationId=firstText(payload&&payload.conversationId),threadId=firstText(payload&&payload.threadId),turnId=firstText(payload&&payload.turnId);
if(conversationId===null||threadId===null||turnId===null||conversationId!==threadId)return Promise.resolve(bridgeError("an exact parent task and turn are required"));
return call("revokeGrant",{conversationId:conversationId,threadId:threadId,turnId:turnId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var trustedHost=result.json.trustedHost==null?null:trustedHostSelection(result.json.trustedHost);
if(result.json.trustedHost!=null&&trustedHost===null)return bridgeError("the host did not confirm revocation of the trusted-host selection");
return result.json.revoked===true&&firstText(result.json.threadId)===threadId&&firstText(result.json.turnId)===turnId?{revoked:true,threadId:threadId,turnId:turnId,trustedHost:trustedHost}:bridgeError("the host did not confirm revocation");
});
},
readTaskCouncil:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("an exact task is required"));
return call("readTaskCouncil",{conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(!value||value.conversationId!==conversationId||!["none","saved","stale","revoked","invalid"].includes(value.state)||
value.dispatchAuthorized!==false||value.revalidationRequired!==true||
(value.revision!==null&&(typeof value.revision!=="string"||!/^[0-9a-f-]{36}$/.test(value.revision))))return bridgeError("the host did not confirm the saved task council");
return{conversationId:conversationId,state:value.state,revision:value.revision,
dispatchAuthorized:false,revalidationRequired:true,
reason:firstText(value.reason),savedAt:firstText(value.savedAt),revokedAt:firstText(value.revokedAt)};
});
},
readCouncilActivityView:function(payload){
var conversationId=firstText(payload&&payload.conversationId),taskId=payload&&payload.taskId!=null?firstText(payload.taskId):null;
if(conversationId===null)return Promise.resolve(bridgeError("an exact task is required"));
if(payload&&payload.taskId!=null&&taskId===null)return Promise.resolve(bridgeError("an exact task is required"));
return call("readCouncilActivityView",taskId===null?{conversationId:conversationId}:{conversationId:conversationId,taskId:taskId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(!value||value.schema!=="CouncilActivityView.v1"||!value.binding||value.binding.taskId!==(taskId===null?conversationId:taskId)||
!Number.isSafeInteger(value.binding.snapshotRevision)||!Number.isSafeInteger(value.binding.authzGeneration)||
!Array.isArray(value.binding.authorizedTrustEpochs)||value.binding.sourceCapabilities===null||typeof value.binding.sourceCapabilities!=="object"||
value.quiet===null||typeof value.quiet!=="object"||typeof value.quiet.inlineQuiet!=="boolean")
return bridgeError("the host did not confirm the council activity view");
if(councilAuthzLastGen===null)councilAuthzLastGen=value.binding.authzGeneration;
else if(value.binding.authzGeneration>councilAuthzLastGen){councilAuthzLastGen=value.binding.authzGeneration;signalCouncilAuthzInvalidation(value.binding.authzGeneration);}
return value;
});
},
subscribeCouncilActivityAuthzInvalidation:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
if(conversationId===null)return Promise.resolve(bridgeError("an exact task is required"));
return call("subscribeCouncilActivityAuthzInvalidation",{conversationId:conversationId}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(!value||!Number.isSafeInteger(value.authzGeneration))return bridgeError("the host did not confirm the authz invalidation subscription");
return{authzGeneration:value.authzGeneration,heartbeat:value.heartbeat===true};
});
},
onCouncilActivityAuthzInvalidation:function(listener){return onCouncilActivityAuthzInvalidation(listener);},
armCouncilActivityAuthzInvalidation:function(conversationId){armCouncilActivityAuthzSubscription(conversationId);},
stopCouncilActivityAuthzInvalidation:function(conversationId){stopCouncilActivityAuthzSubscription(conversationId);},
revokeTaskCouncil:function(payload){
var conversationId=firstText(payload&&payload.conversationId);
var expectedRevision=payload&&payload.expectedRevision==null?null:firstText(payload.expectedRevision);
if(conversationId===null||(expectedRevision!==null&&!/^[0-9a-f-]{36}$/.test(expectedRevision)))return Promise.resolve(bridgeError("an exact task and current saved-council revision are required"));
return call("revokeTaskCouncil",{conversationId:conversationId,expectedRevision:expectedRevision}).then(function(result){
if(!result.ok)return bridgeError(result.error);
var value=result.json;
if(!value||value.conversationId!==conversationId||value.revoked!==true||
(value.revision!==null&&(typeof value.revision!=="string"||!/^[0-9a-f-]{36}$/.test(value.revision))))return bridgeError("the host did not confirm task council revocation");
return{conversationId:conversationId,revoked:true,revision:value.revision,
alreadyAbsent:value.alreadyAbsent===true,alreadyRevoked:value.alreadyRevoked===true};
});
},
inspectWorkflowReadiness:function(payload){
var request=payload===null||typeof payload!=="object"?{}:payload;
return call("inspectWorkflowReadiness",request).then(function(result){
if(!result.ok)return bridgeError(result.error);
return result.json;
});
},
rebindCheckout:function(payload){
if(payload===null||typeof payload!=="object"||Array.isArray(payload))return Promise.resolve({ok:false,error:"A valid checkout rebind request is required"});
if(payload.hostId!==undefined&&payload.hostId!=="local")return Promise.resolve({ok:false,error:"Only local conversations can be rebound"});
var threadId=payload.threadId;
if(typeof threadId!=="string"||!/^[A-Za-z0-9:._-]{1,256}$/.test(threadId))return Promise.resolve({ok:false,error:"An exact local conversation is required"});
var previousProjectRoot=payload.previousProjectRoot;
if(typeof previousProjectRoot!=="string"||previousProjectRoot.length===0||previousProjectRoot.length>4096||previousProjectRoot.charAt(0)!=="/"||/[\\0\\r\\n]/.test(previousProjectRoot)||(previousProjectRoot.length>1&&previousProjectRoot.endsWith("/")))return Promise.resolve({ok:false,error:"The previous checkout path is invalid"});
var projectRoot=payload.projectRoot;
if(typeof projectRoot!=="string"||projectRoot.length===0||projectRoot.length>4096||projectRoot.charAt(0)!=="/"||/[\\0\\r\\n]/.test(projectRoot)||(projectRoot.length>1&&projectRoot.endsWith("/")))return Promise.resolve({ok:false,error:"The target checkout must be a canonical absolute directory"});
if(previousProjectRoot===projectRoot)return Promise.resolve({ok:false,error:"Choose a different checkout directory to rebind this conversation"});
if(typeof ROUTES.rebindCheckout!=="string")return Promise.resolve({ok:false,error:"Checkout rebinding is unavailable in this host"});
return call("rebindCheckout",{threadId:threadId,previousProjectRoot:previousProjectRoot,projectRoot:projectRoot}).then(function(result){
if(!result||result.ok!==true)return{ok:false,error:firstText(result&&result.error)||"Checkout rebind failed"};
var confirmed=result.json&&result.json.projectRoot;
if(typeof confirmed!=="string"||confirmed.length===0||confirmed.length>4096||confirmed.charAt(0)!=="/"||/[\\0\\r\\n]/.test(confirmed)||confirmed!==projectRoot)return{ok:false,error:"The host did not confirm the updated checkout binding"};
projectInventories.delete(previousProjectRoot);
if(agentProjectRoot===previousProjectRoot)bridge.setAgentProjectRoot(confirmed);
return{ok:true,projectRoot:confirmed};
},function(){return{ok:false,error:"Checkout rebind request failed"};});
}
};
// Background auth changes need only a tiny metadata read, not another full
// model discovery or writer verification campaign.
function handleDocumentVisibilityChange(){
if(typeof document==="undefined"||!document)return;
if(document.visibilityState==="hidden"){
if(acpStartupEnabled&&agentStartupPending){
startupRefreshDeferredHidden=true;
clearStartupRefreshTimer();
}
return;
}
if(acpStartupEnabled&&expiryClock()!==signaledExpiryClock)signalInventory();
resumeStartupRefreshOnVisible();
}
var authStatusTimer=null,pausePolicyTimer=null,projectAgentSettingsTimer=null;
function checkAgentAuthStatus(){
if(typeof document!=="undefined"&&document.visibilityState==="hidden")return;
if(acpStartupEnabled&&expiryClock()!==signaledExpiryClock)signalInventory();
if(inventory.some(function(row){return ["grok-build","mcode","claude-code"].includes(row.kind);}))bridge.refreshAgentAuthStatus().catch(function(){});
}
if(typeof setInterval==="function"){
authStatusTimer=setInterval(checkAgentAuthStatus,60000);
pausePolicyTimer=setInterval(checkPausePolicy,30000);
projectAgentSettingsTimer=setInterval(checkProjectAgentSettings,15000);
if(authStatusTimer&&typeof authStatusTimer.unref==="function")authStatusTimer.unref();
if(pausePolicyTimer&&typeof pausePolicyTimer.unref==="function")pausePolicyTimer.unref();
if(projectAgentSettingsTimer&&typeof projectAgentSettingsTimer.unref==="function")projectAgentSettingsTimer.unref();
}
if(typeof document!=="undefined"&&document&&typeof document.addEventListener==="function"){
document.addEventListener("visibilitychange",handleDocumentVisibilityChange);
}
if(typeof globalThis.addEventListener==="function"){
globalThis.addEventListener("focus",function(){
if(typeof document!=="undefined"&&document&&document.visibilityState==="hidden")return;
if(acpStartupEnabled&&expiryClock()!==signaledExpiryClock)signalInventory();
resumeStartupRefreshOnVisible();
if(authStatusTimer!==null||pausePolicyTimer!==null||projectAgentSettingsTimer!==null){
syncAcpEnabled().then(function(){checkPausePolicy();checkAgentAuthStatus();});
checkProjectAgentSettings();
}
});
globalThis.addEventListener("pagehide",function(){
clearStartupRefreshTimer();
if(authStatusTimer!==null&&typeof clearInterval==="function")clearInterval(authStatusTimer);
if(pausePolicyTimer!==null&&typeof clearInterval==="function")clearInterval(pausePolicyTimer);
if(projectAgentSettingsTimer!==null&&typeof clearInterval==="function")clearInterval(projectAgentSettingsTimer);
if(typeof document!=="undefined"&&document&&typeof document.removeEventListener==="function")document.removeEventListener("visibilitychange",handleDocumentVisibilityChange);
},{once:true});
}
Object.defineProperty(globalThis,${JSON.stringify(BRIDGE_GLOBAL)},{value:bridge,writable:false,configurable:false,enumerable:false});

if(acpStartupEnabled)refreshAgents();else syncAcpEnabled();
})();
`;
}

function markedAssets(extractedDir, marker) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  return listWebviewScriptAssets(extractedDir)
    .filter(name => fs.readFileSync(path.join(assetsDir, name), "utf8").includes(marker));
}

function applyAcpHostRendererBridgePatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory not found" };
  }

  const panels = markedAssets(extractedDir, PANEL_MARKER);
  if (panels.length === 0) {
    // The panel patch drifted or was skipped. Without the panel there is
    // deliberately no bridge.
    recordStrategy("acp-task-host-renderer-bridge", "none");
    return { matched: 0, changed: 0, reason: "ACP child-task panel marker not found" };
  }
  if (panels.length > 1) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    warn("Found multiple ACP child-task panel bundles");
    return { matched: 0, changed: 0, reason: "multiple ACP child-task panel bundles" };
  }

  const composerAssets = markedAssets(extractedDir, COMPOSER_MARKER);
  if (composerAssets.length === 0) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    warn("Could not isolate the shared task composer bundle");
    return { matched: 0, changed: 0, reason: "shared task composer bundle not isolated" };
  }
  const rspack = require("./rspack-utils.js");
  const pending = createWebviewAssetEdits(assetsDir);
  const composerSources = composerAssets.map(name => ({ name, source: pending.read(name) }));
  const composerModules = source => rspack.rspackModules(source)
    .filter(module => module.body.includes("CodexComposerAdapter:") && module.body.includes("__codexLinuxAcpTurnPicker.Entry"));
  const modules = composerSources.map(asset => composerModules(asset.source));
  if (modules.every(found => found.length === 1)) {
    if (new Set(modules.map(found => found[0].id)).size !== 1) {
      recordStrategy("acp-task-host-renderer-bridge", "none");
      return { matched: 0, changed: 0, reason: "shared task composer module not unique" };
    }
    let request;
    try { request = stageCodexRequestWebviewAsset(assetsDir, pending); }
    catch (error) {
      recordStrategy("acp-task-host-renderer-bridge", "none");
      warn(error instanceof Error ? error.message : String(error));
      return { matched: 0, changed: 0, reason: "host request module not isolated" };
    }
    let composerChanges = 0;
    for (let i = 0; i < composerSources.length; i++) {
      const { name } = composerSources[i];
      const source = name === request.assetName ? pending.read(name) : composerSources[i].source;
      const current = source === composerSources[i].source ? modules[i] : composerModules(source);
      if (current.length !== 1) return { matched: 0, changed: 0, reason: "shared task composer module not unique" };
      const [module] = current;
      const requireName = module.params[2];
      if (!requireName) return { matched: 0, changed: 0, reason: "shared composer request binding unavailable" };
      const bridge = rendererBridgeSource({ requireName, requestModuleId: request.moduleId,
        requestChunkId: request.chunkId, requestExportName: request.exportName });
      if (source.includes(BRIDGE_MARKER)) {
        if (!module.body.includes(bridge)) return { matched: 0, changed: 0, reason: "incomplete ACP renderer bridge" };
        continue;
      }
      const next = source.slice(0, module.end - 1) + bridge + source.slice(module.end - 1);
      rspack.validateChunkSyntax(next, name);
      pending.stage(name, source, next);
      composerChanges++;
    }
    if (composerChanges && composerChanges !== composerSources.length)
      return { matched: 0, changed: 0, reason: "partial ACP renderer bridge" };
    const changed = pending.commit();
    recordStrategy("acp-task-host-renderer-bridge", changed ? "upstream" : "already-applied");
    return { matched: composerSources.length, changed };
  }
  if (composerAssets.length !== 1) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    return { matched: 0, changed: 0, reason: "shared task composer bundle not isolated" };
  }
  const assetPath = path.join(assetsDir, composerAssets[0]);
  const source = fs.readFileSync(assetPath, "utf8");
  if (!source.includes(COMPOSER_MARKER)) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    warn("The ACP turn picker is missing from the shared composer bundle");
    return { matched: 0, changed: 0, reason: "ACP turn picker marker not found" };
  }
  if (source.includes(BRIDGE_MARKER)) {
    recordStrategy("acp-task-host-renderer-bridge", "already-applied");
    return { matched: 1, changed: 0, assetName: composerAssets[0] };
  }

  let request;
  try {
    request = stageCodexRequestWebviewAsset(assetsDir, pending);
  } catch (error) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    warn(error instanceof Error ? error.message : String(error));
    return { matched: 1, changed: 0, reason: "host request module not isolated" };
  }
  if (request.assetName === composerAssets[0]) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    warn("The host request module and the ACP child-task panel are the same bundle");
    return { matched: 1, changed: 0, reason: "host request module not isolated" };
  }

  // Appended after a newline so the upstream source-map comment cannot
  // swallow it, matching the panel patch.
  const patched = source + rendererBridgeSource({
    requestAsset: request.assetName,
    requestExportName: request.exportName,
  });
  if (patched.split(BRIDGE_MARKER).length - 1 !== 1) {
    recordStrategy("acp-task-host-renderer-bridge", "none");
    warn("Could not verify the ACP child-task host bridge renderer result");
    return { matched: 1, changed: 0, reason: "bridge marker verification failed" };
  }
  pending.stage(composerAssets[0], source, patched);
  const changed = pending.commit();
  recordStrategy("acp-task-host-renderer-bridge", "upstream");
  return { matched: 1, changed, assetName: composerAssets[0] };
}

const descriptors = [
  {
    id: "acp-task-host-renderer-bridge",
    phase: "extracted-app:post-webview",
    order: 20764,
    ciPolicy: "optional",
    skipDescription: "ACP child-task host bridge renderer patch",
    apply: applyAcpHostRendererBridgePatch,
    status: (result, warnings) => ({
      status: result?.changed
        ? "applied"
        : result?.matched && !result?.reason
          ? "already-applied"
          : "skipped-optional",
      reason: result?.reason ?? warnings[0] ?? null,
    }),
  },
];

module.exports = {
  BRIDGE_GLOBAL,
  BRIDGE_MARKER,
  PANEL_MARKER,
  COMPOSER_MARKER,
  PANEL_ASSET_PATTERN,
  COMPOSER_ASSET_PATTERN,
  rendererBridgeSource,
  applyAcpHostRendererBridgePatch,
  descriptors,
};
