"use strict";

// The request class follows the signed host request shape. The Electron
// transport records calls in memory and has no external effects.
const ipcModule = `Ipc(e,t,n){n.d(t,{client:()=>Client});class Client{
static getInstance(){return new Client}
constructor(){this.pendingRequests=new Map;bridge.subscribe("fetch-response",()=>{})}
async post(e,t,n,i,r,o,a,s){return this.sendRequest("POST",e,{body:t,headers:n,signal:i,responsePriority:r,assertRequestCurrent:o,expectedIdentity:a,onResponseHeaders:s})}
async sendRequest(m,u,o){if("/codex/dictation-stream-connect-info"!==u)return this.fetchJson(u,o);this.pendingRequests.set(u,o);bridge.dispatchMessage("fetch",u,o);return{body:{ok:true,json:{accepted:true}}}}
cancel(u){bridge.dispatchMessage("cancel-fetch",u)}
fetchJson(){return{body:{http:true}}}
}let tail=1}`;

const ipcChunk = `export const __rspack_esm_id=17;export const __webpack_modules__={${ipcModule}};`;

// The current package's renderer transport module: every request goes through
// the main-backed HTTP service. The Linux host request bridge is installed on
// this module, never on the HTTP path.
const transportModule = (moduleId = "oOly") =>
  `${moduleId}(e,t,n){n.d(t,{D:()=>l});var r=n("meUz"),i=n("lkCH"),o=n("CkWc"),a=n("GaA7"),s=n("eShZ");` +
  `async function l(e,t,n){t?.throwIfAborted();let h=a.appServices?.httpFetch;if(null==h)throw Error("HTTP fetch service is unavailable.");` +
  `let O=crypto.randomUUID(),g=h.fetch(O,e,n);try{let n=await g;if(!("response"in n))throw new s.FetchError(n.error,n.status,n.errorCode,n.responseStatus,n.errorKind);return n.response}catch(e){throw g[Symbol.dispose](),e}}}`;

// A renderer module that sends on the signed host-message singleton.
const consumerModule = (id = "TL6G") =>
  `Use(e,t,n){var m=n(${JSON.stringify(id)});function go(e,a){return m.O1.dispatchMessage(e,a)}n.d(t,{go:()=>go})}`;

// The signed host-message singleton module of an entry chunk.
const hostMessageModule = (id = "TL6G") =>
  `${id}(e,a,c){var t=c("SITX");class r{static instance=null;static getInstance(){return null==this.instance&&(this.instance=new r),this.instance}` +
  `handlers=Object.create(null);hostMessageInterceptors=new Set;` +
  `dispatchMessage(e,a){if(null==t.F)throw Error("VS Code API is unavailable");t.F.postMessage({...a,type:e})}` +
  `subscribe(e,a){null==this.handlers[e]&&(this.handlers[e]=new Set),this.handlers[e].add(a);return()=>{this.handlers[e].delete(a)}}}` +
  `let s=r.getInstance();s.initialize(),c.d(a,{},{O1:s,QY:r})}`;

const hostMessageEntry = (id = "TL6G") => `var e,a,c,i={${hostMessageModule(id)},Other(e,a,c){a.x=1}};`;

const transportChunk = (id = 897228, ...modules) =>
  `export const __rspack_esm_id=${id};export const __rspack_esm_ids=[${id}];export const __webpack_modules__={${modules.join(",")}};`;

module.exports = { ipcModule, ipcChunk, transportModule, consumerModule, hostMessageModule, hostMessageEntry, transportChunk };
