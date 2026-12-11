"use strict";

// Main-bundle half of the live-task-list host bridge.
//
// Two fail-closed splices against semantic anchors (no minified names,
// no hashes, no offsets), mirroring the ACP child-task bridge:
//   1. A loader is appended to the main bundle. It synchronously loads the
//      staged `host-desktop.js` and installs the task-list host at startup
//      (which sets `__codexLinuxLiveTaskListIngressV1`). The loader memoizes
//      the installed host; every route answers with an error when the
//      loader is absent, so a partial patch never looks like a working
//      bridge.
//   2. The task-list routes are registered on the shared Linux host request
//      bridge in the signed window message handler. The bridge forwards the
//      per-request owner to the local connection registry and answers only
//      registered routes.
//
// The model tool route uses the origin and feature authority in
// TASK_LIST_POLICY_STATUS; this bridge never invents a policy witness.

const {
  applyHostBridge,
  hostRouteRegistrationSource: registerHostRoutesSource,
} = require("../../scripts/patches/lib/rspack-host-bridge.js");

const HOST_MARKER = "codexLinuxLiveTaskListBridgeV1";
const ROUTE_GLOBAL = "__codexLinuxLiveTaskListRouteV1";
const ROUTE_PREFIX = "linux-live-task-list";
const FEATURE_DIR_ENV = "CODEX_LINUX_TASK_LIST_FEATURE_DIR";
const STAGED_FEATURE_RELATIVE_DIR = ".codex-linux/features/live-task-list";
const RUNTIME_MODULE = "host-desktop.js";
const CONNECTION_SHAPE_MODULE = "connection-shape.js";

const ROUTES = Object.freeze({
  read: `${ROUTE_PREFIX}-read`,
  status: `${ROUTE_PREFIX}-status`,
  remindersRead: `${ROUTE_PREFIX}-reminders-read`,
  remindersMutate: `${ROUTE_PREFIX}-reminders-mutate`,
});

function countOccurrences(source, needle) {
  if (needle.length === 0) return 0;
  let count = 0, index = 0;
  while ((index = source.indexOf(needle, index)) !== -1) { count += 1; index += needle.length; }
  return count;
}

function warn(message) {
  console.warn(`WARN: ${message} - skipping task-list host bridge patch`);
}

// Appended verbatim to the main bundle. Plain ES5-compatible source:
// it is spliced into an already-bundled file, so nothing transforms it.
function hostLoaderSource() {
  return `
;globalThis.${ROUTE_GLOBAL}=(function ${HOST_MARKER}(){
var pending=null,installed=false;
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
function describe(error){return error&&typeof error.message==="string"&&error.message.length>0?error.message:String(error);}
function refuse(reason){return{available:false,reason:reason};}
function stagedModule(name){
try{
var dir=stagedFeatureDir();
if(dir===null)return null;
var nodePath=require("node:path");
return require(nodePath.join(dir,name));
}catch(e){return null;}
}
function localConnection(owner,action,params){
try{
var registry=owner?.appServerConnectionRegistry;
var connection=registry?.getMaybeConnection?.("local");
if(!connection)return null;
var shape=stagedModule(${JSON.stringify(CONNECTION_SHAPE_MODULE)});
if(!shape||typeof shape.adaptConnection!=="function")return null;
var adapted=shape.adaptConnection(connection);
if(!adapted||adapted.hostId!=="local"||typeof adapted.isLocalAppServerConnection!=="function"||
!adapted.isLocalAppServerConnection()||adapted.disposed||!adapted.connection)return null;
return adapted;
}catch(e){return null;}
}
function load(){
if(pending!==null)return pending;
try{
var nodePath=require("node:path"),dir=stagedFeatureDir();
if(dir===null)return Promise.resolve(refuse("the task-list host runtime is not staged"));
var runtime=require(nodePath.join(dir,${JSON.stringify(RUNTIME_MODULE)}));
if(!runtime||typeof runtime.installTaskListHost!=="function")return Promise.resolve(refuse("the staged task-list host runtime is not usable"));
var electron=require("electron"),profile=electron&&electron.app&&electron.app.getPath("userData");
if(typeof profile!=="string"||!nodePath.isAbsolute(profile))return Promise.resolve(refuse("the Desktop profile is unavailable"));
var memoryPath=nodePath.join(nodePath.dirname(dir),"memory-access","memory-reader.js"),memoryReader=null;
if(require("node:fs").existsSync(memoryPath)){
var memoryModule=require(memoryPath);
if(typeof memoryModule?.createMemoryReader!=="function")return Promise.resolve(refuse("the staged memory reader is not usable"));
memoryReader=memoryModule.createMemoryReader();
}
var host=runtime.installTaskListHost({profile:nodePath.normalize(profile),memoryReader:memoryReader});
installed=true;pending=Promise.resolve(host);return pending;
}catch(error){pending=null;installed=false;return Promise.resolve(refuse("the task-list host runtime failed to load: "+describe(error)));}
}
// Install before any turn-start notification can reach the decoder. A view
// request must not be required to activate the native tool.
void load();
return async function(action,params,owner){
if(action===${JSON.stringify("status")}){
var host=await load();
if(!host||typeof host!=="object"||!host.stateRoot)return{ok:false,error:(host&&host.reason)||"the task-list host is not installed"};
return{ok:true,json:{installed:true,policyHeld:host.policyStatus?.held===true,reason:host.policyStatus?.reason||null}};
}
if(action===${JSON.stringify("read")}){
var host2=await load();
if(!host2||typeof host2.readSnapshot!=="function")return{ok:false,error:(host2&&host2.reason)||"the task-list host is not installed"};
var connection=localConnection(owner,action,params);
if(!connection)return{ok:false,error:"The local app-server connection is unavailable"};
var threadId=params?.threadId??params?.conversationId,offset=params?.offset,limit=params?.limit;
try{var snapshot=await host2.readSnapshot({threadId:threadId,offset:offset,limit:limit,connection:connection,perf:params?.perf});
return{ok:true,json:snapshot};}
catch(error){return{ok:false,code:error&&error.code||"request_unavailable",error:describe(error)};}
}
if(action===${JSON.stringify("remindersRead")}){
var host3=await load();
if(!host3||typeof host3.readRemindersSnapshot!=="function")return{ok:false,error:(host3&&host3.reason)||"the task-list host is not installed"};
var connection3=localConnection(owner,action,params);
if(!connection3)return{ok:false,error:"The local app-server connection is unavailable"};
var threadId3=params?.threadId??params?.conversationId;
try{var snapshot3=await host3.readRemindersSnapshot({threadId:threadId3,offset:params?.offset,limit:params?.limit,connection:connection3});
return{ok:true,json:snapshot3};}
catch(error3){return{ok:false,code:error3&&error3.code||"request_unavailable",error:describe(error3)};}
}
if(action===${JSON.stringify("remindersMutate")}){
var host4=await load();
if(!host4||typeof host4.mutateReminders!=="function")return{ok:false,error:(host4&&host4.reason)||"the task-list host is not installed"};
var connection4=localConnection(owner,action,params);
if(!connection4)return{ok:false,error:"The local app-server connection is unavailable"};
var threadId4=params?.threadId??params?.conversationId;
if(!params||typeof params.input!=="object"||!params.input||Array.isArray(params.input))return{ok:false,code:"invalid_request",error:"invalid reminders mutation"};
try{var snapshot4=await host4.mutateReminders({threadId:threadId4,input:params.input,connection:connection4});
return{ok:true,json:snapshot4};}
catch(error4){return{ok:false,code:error4&&error4.code||"request_unavailable",delivery:error4&&error4.delivery||"not_applied",error:describe(error4)};}
}
return{ok:false,error:"unknown task-list action"};
};
})();
`;
}

// One registration statement for the shared Linux host request bridge. The
// dispatcher reads the registry at request time and forwards the owning
// message handler to the route global.
function hostRouteRegistrationSource() {
  const routes = Object.fromEntries(Object.entries(ROUTES)
    .map(([action, route]) => [route, { global: ROUTE_GLOBAL, action }]));
  return registerHostRoutesSource(routes);
}

function applyTaskListMainBridgePatch(source) {
  if (source.indexOf(HOST_MARKER) !== -1) {
    // The registered routes are reachable only through a complete shared host
    // bridge (message-route case plus dispatcher), so verify that too.
    if (countOccurrences(source, HOST_MARKER) !== 1 || !source.includes(hostLoaderSource()) ||
        !source.includes(hostRouteRegistrationSource()) || applyHostBridge(source) !== source) {
      warn("Existing task-list host bridge is incomplete");
    }
    return source;
  }
  const bridged = applyHostBridge(source);
  if (bridged === null) {
    warn("Could not isolate the host request message route");
    return source;
  }
  const patched = bridged + hostLoaderSource() + hostRouteRegistrationSource();
  if (countOccurrences(patched, HOST_MARKER) !== 1 || !patched.includes(hostRouteRegistrationSource())) {
    warn("Could not verify the task-list host bridge result");
    return source;
  }
  return patched;
}

const descriptors = [{
  id: "live-task-list-main-bridge",
  phase: "main-bundle",
  order: 20763,
  ciPolicy: "optional",
  skipDescription: "live task list host bridge patch",
  apply: applyTaskListMainBridgePatch,
}];

module.exports = {
  HOST_MARKER, ROUTE_GLOBAL, ROUTE_PREFIX, ROUTES,
  FEATURE_DIR_ENV, STAGED_FEATURE_RELATIVE_DIR, RUNTIME_MODULE, CONNECTION_SHAPE_MODULE,
  hostLoaderSource, hostRouteRegistrationSource,
  applyTaskListMainBridgePatch, descriptors,
};
