"use strict";

const { nativeChunkSupport: chunkSupport } = require("./native-parent-child-relationships.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

function count(source, needle) { return source.split(needle).length - 1; }

const DISPATCH_RETENTION_TEMPLATE =
  "var codexLinuxDispatchedTurnNotificationTaps=new Set;" +
  "function codexLinuxAddDispatchedTurnNotificationTap(e){codexLinuxDispatchedTurnNotificationTaps.add(e);" +
  "return()=>{codexLinuxDispatchedTurnNotificationTaps?.delete(e)}}" +
  "function codexLinuxObserveDispatchedTurnNotification(e,t,n){if(codexLinuxDispatchedTurnNotificationTaps==null)return;" +
  "for(let r of[...codexLinuxDispatchedTurnNotificationTaps])try{r({hostId:e,method:t,params:n})}catch{}}" +
  "function codexLinuxBeginDispatchedTurnResultRetention(e,t,n){" +
  "let r=new Map,i=null,a=null,o=null,s=null,c=!1," +
  "l=()=>{if(c)return;c=!0,i?.(),i=null,o!=null&&globalThis.clearTimeout(o),o=null,s!=null&&globalThis.clearTimeout(s),s=null,r.clear()}," +
  "u=e=>{if(c||a==null||e!==a)return;let i=r.get(e);if(i==null)return;let o=i.item??" +
  "(i.deltaId!=null&&i.deltaText.length>0?{type:`agentMessage`,id:i.deltaId,text:i.deltaText,phase:i.deltaPhase??" +
  "(i.turn==null?`commentary`:`final_answer`)}:null),d=i.turn;if(o!=null&&typeof o.text===`string`&&o.text.length>0){" +
  "let f=d==null?{id:e,status:`inProgress`,error:null,startedAt:null,completedAt:null,durationMs:null,items:[o]}:" +
  "{...d,items:Array.isArray(d.items)&&d.items.some(e=>e?.type===`agentMessage`&&typeof e.text===`string`&&e.text.length>0)?" +
  "d.items:[...Array.isArray(d.items)?d.items:[],o]};" +
  "yti({afterCursor:null,completedTurn:f,hostId:t,observedStatus:d==null?{type:`active`,activeFlags:[`turn`]}:{type:`idle`},threadId:n})," +
  "d!=null&&(s!=null&&globalThis.clearTimeout(s),s=globalThis.setTimeout(l,1e3))}};" +
  "i=codexLinuxAddDispatchedTurnNotificationTap(e=>{" +
  "if(e.hostId!==t)return;let d=e.method===`turn/completed`?e.params.turn?.id:e.params.turnId;" +
  "if(e.params.threadId!==n||typeof d!==`string`)return;" +
  "let i=r.get(d)??{item:null,turn:null,deltaId:null,deltaText:``,deltaPhase:null};" +
  "if(e.method===`item/started`){if(e.params.item?.type!==`agentMessage`)return;let r=e.params.item.id;" +
  "i.deltaId!==r&&(i.item=null,i.deltaId=r,i.deltaText=``),i.deltaPhase=e.params.item.phase??i.deltaPhase}" +
  "else if(e.method===`item/agentMessage/delta`){let r=e.params.itemId;if(typeof r!==`string`||typeof e.params.delta!==`string`)return;" +
  "i.deltaId!==r&&(i.item=null,i.deltaId=r,i.deltaText=``),i.deltaText+=e.params.delta}" +
  "else if(e.method===`item/completed`){if(e.params.item?.type!==`agentMessage`)return;i.item=e.params.item," +
  "i.deltaId=e.params.item.id,i.deltaText=typeof e.params.item.text===`string`?e.params.item.text:i.deltaText," +
  "i.deltaPhase=e.params.item.phase??i.deltaPhase}" +
  "else if(e.method===`turn/completed`)i.turn=e.params.turn;else return;r.delete(d),r.set(d,i);if(r.size>8)for(let e of r.keys())" +
  "if(e!==a){r.delete(e);break}u(d)}),o=globalThis.setTimeout(l,12e4);" +
  "return{bind(e){c||(a=e,u(e))},cancel:l}}";


// The signed upstream splits the readback contract across three chunks. The
// poller class, completion callback, read result and poller cache (`uf`/`df`)
// live in the lazily loaded execution chunk; the app-server manager's raw
// notification reduction and follow-up steer function live in app-initial.
// App-shared is a chunk both others import,
// so the notification taps, retention and poller registry are injected there
// at top level and exported. The execution chunk hands its poller getter to
// the registry once it has evaluated, so committing a retained result still
// resolves or creates the scope's poller on demand.
const SPLIT_FEATURE = "Native completion-result readback";
const SPLIT_MARKER = "codexLinuxNativeCompletionResultReadbackV8";
// The prior single-bundle runtime created the scope's poller on demand.
// A cold renderer may not have evaluated the lazy execution
// chunk yet, so the commit loads it (as upstream's dynamic-tool dispatcher
// does) and replays a bounded queue in order. Two timed retries cover a lone
// terminal result after a transient failed import. On overflow, the oldest
// undelivered result is evicted so renderer memory stays bounded.
function officialThreadPollerRegistry(executionName) {
  return "var codexLinuxThreadPollers,codexLinuxThreadPollerFactory,codexLinuxThreadPollerLoad," +
    "codexLinuxThreadPollerPending=[],codexLinuxThreadPollerRetry=null,codexLinuxThreadPollerFailures=0," +
    "codexLinuxThreadPollerDraining=!1;" +
    "function codexLinuxRegisterThreadPoller(e){(codexLinuxThreadPollers??=new Set).add(new WeakRef(e))}" +
    "function codexLinuxRegisterThreadPollerFactory(e){if(typeof e!==`function`)return;" +
    "codexLinuxThreadPollerFactory=e;codexLinuxDrainThreadPollerPending()}" +
    "function codexLinuxReadThreadPollProjection(e,t){if(codexLinuxThreadPollers==null)return null;" +
    "for(let n of[...codexLinuxThreadPollers]){let r=n.deref();if(r==null){codexLinuxThreadPollers.delete(n);continue}" +
    "try{let n=r.getCachedThreadPollProjection(e,t);if(n!=null)return n}catch{}}return null}" +
    "function codexLinuxDrainThreadPollerPending(){if(codexLinuxThreadPollerDraining||" +
    "typeof codexLinuxThreadPollerFactory!==`function`)return;codexLinuxThreadPollerDraining=!0;" +
    "try{while(codexLinuxThreadPollerPending.length){let[e,t]=codexLinuxThreadPollerPending[0],n;" +
    "try{n=codexLinuxThreadPollerFactory(e)}catch{break}if(n==null)break;" +
    "try{let r=n.getPreferredThreadHost(t.hostId);if(r==null||" +
    "n.getCachedThreadPollResult({...t,manager:r.manager})==null)break}catch{break}" +
    "codexLinuxThreadPollerPending.shift()}}finally{" +
    "codexLinuxThreadPollerDraining=!1;if(!codexLinuxThreadPollerPending.length){" +
    "codexLinuxThreadPollerFailures=0;if(codexLinuxThreadPollerRetry!=null){" +
    "globalThis.clearTimeout(codexLinuxThreadPollerRetry),codexLinuxThreadPollerRetry=null}}}}" +
    "function codexLinuxLoadThreadPoller(){if(!codexLinuxThreadPollerPending.length||" +
    "codexLinuxThreadPollerFactory||codexLinuxThreadPollerLoad||codexLinuxThreadPollerRetry!=null)return;" +
    `codexLinuxThreadPollerLoad=import(\`./${executionName}\`).then(()=>{` +
    "codexLinuxThreadPollerLoad=null;codexLinuxDrainThreadPollerPending()},()=>{" +
    "codexLinuxThreadPollerLoad=null;if(codexLinuxThreadPollerPending.length&&" +
    "!codexLinuxThreadPollerFactory&&codexLinuxThreadPollerFailures<2){" +
    "let e=++codexLinuxThreadPollerFailures;codexLinuxThreadPollerRetry=globalThis.setTimeout(()=>{" +
    "codexLinuxThreadPollerRetry=null;codexLinuxLoadThreadPoller()},e*1e3)}})}" +
    "function codexLinuxCommitDispatchedTurnResult(e,t){if(!codexLinuxThreadPollerFactory&&" +
    "!codexLinuxThreadPollerLoad&&codexLinuxThreadPollerRetry==null&&" +
    "codexLinuxThreadPollerFailures>=2)codexLinuxThreadPollerFailures=0;" +
    "if(codexLinuxThreadPollerPending.length===16)" +
    "codexLinuxThreadPollerPending.splice(codexLinuxThreadPollerDraining?1:0,1);" +
    "codexLinuxThreadPollerPending.push([e,t]);codexLinuxDrainThreadPollerPending();" +
    "codexLinuxLoadThreadPoller()}";
}
function officialSharedRuntime(executionName) {
  return `/*${SPLIT_MARKER}*/` + officialThreadPollerRegistry(executionName) + DISPATCH_RETENTION_TEMPLATE
    .replace(
      "function codexLinuxBeginDispatchedTurnResultRetention(e,t,n){let r=new Map,",
      "function codexLinuxBeginDispatchedTurnResultRetention(e,t,n){let codexLinuxRetentionScope=e,r=new Map,",
    )
    .replaceAll("yti(", "codexLinuxCommitDispatchedTurnResult(codexLinuxRetentionScope,");
}
const CURRENT_SHARED_EXPORTS = [
  "codexLinuxBeginDispatchedTurnResultRetention",
  "codexLinuxReadThreadPollProjection",
  "codexLinuxRegisterThreadPoller",
  "codexLinuxRegisterThreadPollerFactory",
  "codexLinuxObserveDispatchedTurnNotification",
];
const CURRENT_STEER_FUNCTION = "async function f(";
// The execution chunk's root initializer call, bound to the end of its own
// lazy declaration. Sibling patches later add statements and export entries
// between it and the export clause, so the anchor excludes the export.
const CURRENT_EXECUTION_PATCHES = [
  [
    "u=t!=null&&l?.id===t.id&&l.itemsView===`full`&&t.itemsView!==`full`?{...t,items:l.items,itemsView:l.itemsView}:t",
    "u=t!=null&&l?.id===t.id&&l.itemsView===`full`&&((Array.isArray(l.items)&&l.items.length>0)||!Array.isArray(t.items)||t.items.length===0)?{...t,items:l.items,itemsView:l.itemsView}:t/*codexLinuxNativeCompletionResultReadbackV8*/"
  ],
  [
    "p=u!=null&&u.itemsView!==`full`&&d?.id===u.id&&f?.latestTurn?.id===d?.id",
    "p=d!=null&&f?.latestTurn?.id===d.id&&Wf(d,this.formatAssistantMessage)==null"
  ],
  [
    "e.latestTurn.status===`inProgress`||t&&qf(e)?null:{reason:`turnCompleted`,turnId:e.latestTurn.id}",
    "e.latestTurn.status===`inProgress`||e.latestTurn.status===`completed`&&e.latestAssistantMessage==null||t&&qf(e)?null:{reason:`turnCompleted`,turnId:e.latestTurn.id}"
  ],
  [
    "[`turn/completed`,`thread/status/changed`]",
    "[`turn/completed`,`thread/status/changed`,`item/completed`]"
  ],
  [
    "if(t.method===`turn/completed`){p=t.params.turn,b({reason:`turnCompleted`,turnId:t.params.turn.id});return}",
    "if(t.method===`item/completed`){if(t.params.item.type===`agentMessage`)try{this.getCachedThreadPollResult({afterCursor:e,completedTurn:{id:t.params.turnId,status:`inProgress`,error:null,startedAt:null,completedAt:null,durationMs:null,items:[t.params.item]},hostId:u.hostId,manager:u.manager,observedStatus:m,threadId:i})}catch{}return}if(t.method===`turn/completed`){p=t.params.turn;if(t.params.turn.status===`completed`&&Wf(t.params.turn,this.formatAssistantMessage)==null){S();return}b({reason:`turnCompleted`,turnId:t.params.turn.id});return}"
  ],
  [
    "op.set(e.node,t)}return t}",
    "op.set(e.node,t),codexLinuxRegisterThreadPoller(t)}return t}"
  ],
  [
    "return{schemaVersion:1,thread:{id:e.id,kind:`codex`,hostId:t,title:e.name,preview:e.preview,status:lp(e.status),cwd:e.cwd,createdAt:e.createdAt,updatedAt:e.updatedAt},page:{order:`newest_first`,limit:r,nextCursor:i,hasMore:a},turns:n.map(e=>up(e,o,s,c))}}",
    "let codexLinuxReadProjection=codexLinuxReadThreadPollProjection(t,e.id),codexLinuxReadAssistant=codexLinuxReadProjection?.latestAssistantMessage,codexLinuxReadTurn=codexLinuxReadProjection?.latestTurn;codexLinuxReadAssistant!=null&&codexLinuxReadTurn?.status===`completed`&&codexLinuxReadTurn.id===codexLinuxReadAssistant.turnId&&(n=n.map(e=>e.id===codexLinuxReadTurn.id&&e.status===`completed`&&Array.isArray(e.items)&&e.items.length===0?{...e,items:[{type:`agentMessage`,id:codexLinuxReadAssistant.id,text:codexLinuxReadAssistant.text,phase:codexLinuxReadAssistant.phase}],itemsView:`full`}:e));return{schemaVersion:1,thread:{id:e.id,kind:`codex`,hostId:t,title:e.name,preview:e.preview,status:lp(e.status),cwd:e.cwd,createdAt:e.createdAt,updatedAt:e.updatedAt},page:{order:`newest_first`,limit:r,nextCursor:i,hasMore:a},turns:(n).map(e=>up(e,o,s,c))}}"
  ],
  [
    "})))()}Pm();",
    "})))()}Pm();codexLinuxRegisterThreadPollerFactory(ap);"
  ]
];
const CURRENT_SHARED_PATCHES = [
  [
    "non(this.notificationReductionContext,e,t,n,i,r)}onRequest(e){",
    "codexLinuxObserveDispatchedTurnNotification(this.hostId,e,t),non(this.notificationReductionContext,e,t,n,i,r)}onRequest(e){"
  ]
];
const CURRENT_INITIAL_PATCHES = [
  [
    "if(s.prompt.trim().length===0)throw Error(`Cannot send an empty follow-up message.`);let c=u(e),l=!1,f=null;try{",
    "if(s.prompt.trim().length===0)throw Error(`Cannot send an empty follow-up message.`);var codexLinuxFollowUpRetention;let c=u(e),l=!1,f=null;try{codexLinuxFollowUpRetention=codexLinuxBeginDispatchedTurnResultRetention(e,r,a);/*codexLinuxNativeCompletionResultReadbackV8*/"
  ],
  [
    "f=await u.sendFollowUpMessage(a,{...s,useUserMessageAdmission:o(e,r),writingBlockContextPrepared:m!=null,additionalContext:d(a,m?.writingBlocks,s.additionalContext)}),c.trackMessageEvent",
    "f=await u.sendFollowUpMessage(a,{...s,useUserMessageAdmission:o(e,r),writingBlockContextPrepared:m!=null,additionalContext:d(a,m?.writingBlocks,s.additionalContext)}),codexLinuxFollowUpRetention.bind(f),c.trackMessageEvent"
  ],
  [
    "}catch(e){throw l&&c.trackMessageEvent(r,n.CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED,`steer`,{threadId:a,turnId:f}),e}",
    "}catch(e){throw codexLinuxFollowUpRetention?.cancel(),l&&c.trackMessageEvent(r,n.CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED,`steer`,{threadId:a,turnId:f}),e}"
  ]
];
const CURRENT_PATCHES = [
  ...CURRENT_EXECUTION_PATCHES,
  ...CURRENT_SHARED_PATCHES,
  ...CURRENT_INITIAL_PATCHES,
];

const RSPACK_EXECUTION_START = "r.d(t,{executeDynamicToolCallRequest:()=>aW});";
const RSPACK_ITEM_MERGE =
  "c=null!=t&&d?.id===t.id&&\"full\"===d.itemsView&&\"full\"!==t.itemsView?{...t,items:d.items,itemsView:d.itemsView}:t,";
const RSPACK_PROJECTION_FALLBACK =
  "h=null!=c&&\"full\"!==c.itemsView&&u?.id===c.id&&p?.latestTurn?.id===u?.id,";
const RSPACK_TERMINAL_TURN =
  "\"inProgress\"===e.latestTurn.status||t&&nb(e)?null:{reason:\"turnCompleted\",turnId:e.latestTurn.id}";
const RSPACK_NOTIFICATION_METHODS = "[\"turn/completed\",\"thread/status/changed\"]";
// The dispatched-turn notification reducer call. Signed 26.1209 runs one more
// comma operand (`a&&this.savedHistory?.reset(!0)`) between that call and the
// end of the enclosing method, so anchor on the call's own argument list and
// append the tap as the next comma operand instead of anchoring on the closing
// brace that follows it.
const RSPACK_NOTIFICATION_REDUCER = "(this.notificationReductionContext,e,t,n,i,r),";
const RSPACK_FOLLOW_UP_START =
  "if(0===u.prompt.trim().length)throw Error(\"Cannot send an empty follow-up message.\");let d=(0,a.Ax)(e),c=!1,p=null;try{";
const RSPACK_FOLLOW_UP_SEND =
  "p=await h.sendFollowUpMessage(n,{...u,useUserMessageAdmission:(0,o.S)(e,t),writingBlockContextPrepared:null!=f,additionalContext:(0,l.I)(n,f?.writingBlocks,u.additionalContext)}),d.trackMessageEvent";
const RSPACK_FOLLOW_UP_FAILURE =
  "throw c&&d.trackMessageEvent(t,i.CodexRemoteSshMessageResult.CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED,\"steer\",{threadId:n,turnId:p}),e";
const RSPACK_POLLER_CREATE = "nC.set(e.node,t)}return t}";
const RSPACK_INLINE_EXECUTION_START = "r.d(t,{executeDynamicToolCallRequest:()=>nJ});";
const RSPACK_INLINE_ITEM_MERGE =
  'u=null!=t&&d?.id===t.id&&"full"===d.itemsView&&"full"!==t.itemsView?{...t,items:d.items,itemsView:d.itemsView}:t,';
const RSPACK_INLINE_TERMINAL_TURN =
  '"inProgress"===e.latestTurn.status||t&&rH(e)?null:{reason:"turnCompleted",turnId:e.latestTurn.id}';
const RSPACK_INLINE_POLLER_CREATE = 'rJ.set(e.node,t)}return t}';

function rspackDispatchRuntime() {
  return String.raw`/*${SPLIT_MARKER}*/
var codexLinuxDispatchedTurnNotificationTaps=new Set,codexLinuxThreadPollers=new Set,
codexLinuxThreadPollerLoad=null,codexLinuxThreadPollerPending=[],codexLinuxThreadPollerRetry=null,
codexLinuxThreadPollerFailures=0,codexLinuxThreadPollerDraining=!1;
function codexLinuxAddDispatchedTurnNotificationTap(e){codexLinuxDispatchedTurnNotificationTaps.add(e);return()=>{codexLinuxDispatchedTurnNotificationTaps?.delete(e)}}
function codexLinuxObserveDispatchedTurnNotification(e,t,n){if(codexLinuxDispatchedTurnNotificationTaps==null)return;for(let r of[...codexLinuxDispatchedTurnNotificationTaps])try{r({hostId:e,method:t,params:n})}catch{}}
function codexLinuxRegisterThreadPoller(e){codexLinuxThreadPollers.add(new WeakRef(e));codexLinuxDrainThreadPollerPending()}
function codexLinuxReadThreadPollProjection(e,t){for(let n of[...codexLinuxThreadPollers]){let r=n.deref();if(r==null){codexLinuxThreadPollers.delete(n);continue}try{let n=r.getCachedThreadPollProjection(e,t);if(n!=null)return n}catch{}}return null}
function codexLinuxDrainThreadPollerPending(){if(codexLinuxThreadPollerDraining)return;codexLinuxThreadPollerDraining=!0;try{while(codexLinuxThreadPollerPending.length){let[e,t]=codexLinuxThreadPollerPending[0],n=!1;for(let r of[...codexLinuxThreadPollers]){let i=r.deref();if(i==null){codexLinuxThreadPollers.delete(r);continue}try{let r=i.getPreferredThreadHost(t.hostId);if(r!=null&&i.getCachedThreadPollResult({...t,manager:r.manager})!=null){n=!0;break}}catch{}}if(!n)break;codexLinuxThreadPollerPending.shift()}}finally{codexLinuxThreadPollerDraining=!1;if(!codexLinuxThreadPollerPending.length){codexLinuxThreadPollerFailures=0;if(codexLinuxThreadPollerRetry!=null)globalThis.clearTimeout(codexLinuxThreadPollerRetry),codexLinuxThreadPollerRetry=null}}}
function codexLinuxRetryThreadPollerLoad(){if(!codexLinuxThreadPollerPending.length||codexLinuxThreadPollerLoad||codexLinuxThreadPollerRetry!=null||codexLinuxThreadPollerFailures>=2)return;let e=++codexLinuxThreadPollerFailures;codexLinuxThreadPollerRetry=globalThis.setTimeout(()=>{codexLinuxThreadPollerRetry=null;codexLinuxLoadThreadPoller()},e*1e3)}
function codexLinuxLoadThreadPoller(){if(!codexLinuxThreadPollerPending.length||codexLinuxThreadPollerLoad||codexLinuxThreadPollerRetry!=null)return;let e=codexLinuxThreadPollerPending[0];if(e==null||typeof globalThis.codexLinuxNativeLoadExecution!=="function"){codexLinuxRetryThreadPollerLoad();return}codexLinuxThreadPollerLoad=Promise.resolve().then(()=>globalThis.codexLinuxNativeLoadExecution()).then(async t=>{if(typeof t?.codexLinuxEnsureThreadPoller==="function")await t.codexLinuxEnsureThreadPoller({scope:e[0],threadId:e[1].threadId,hostId:e[1].hostId});codexLinuxThreadPollerLoad=null;codexLinuxThreadPollerFailures=0;codexLinuxDrainThreadPollerPending()},()=>{codexLinuxThreadPollerLoad=null;codexLinuxRetryThreadPollerLoad()})}
function codexLinuxCommitDispatchedTurnResult(e,t){if(codexLinuxThreadPollerPending.length===16)codexLinuxThreadPollerPending.splice(codexLinuxThreadPollerDraining?1:0,1);codexLinuxThreadPollerPending.push([e,t]);codexLinuxDrainThreadPollerPending();codexLinuxLoadThreadPoller()}
function codexLinuxBeginDispatchedTurnResultRetention(e,t,n){let r=new Map,i=null,a=null,o=null,s=null,c=!1,
l=()=>{if(c)return;c=!0,i?.(),i=null,o!=null&&globalThis.clearTimeout(o),o=null,s!=null&&globalThis.clearTimeout(s),s=null,r.clear()},
u=e=>{if(c||a==null||e!==a)return;let i=r.get(e);if(i==null)return;let o=i.item??(i.deltaId!=null&&i.deltaText.length>0?{type:"agentMessage",id:i.deltaId,text:i.deltaText,phase:i.deltaPhase??(i.turn==null?"commentary":"final_answer")}:null),d=i.turn;if(o!=null&&typeof o.text==="string"&&o.text.length>0){let f=d==null?{id:e,status:"inProgress",error:null,startedAt:null,completedAt:null,durationMs:null,items:[o]}:{...d,items:Array.isArray(d.items)&&d.items.some(e=>e?.type==="agentMessage"&&typeof e.text==="string"&&e.text.length>0)?d.items:[...Array.isArray(d.items)?d.items:[],o]};globalThis.codexLinuxCommitDispatchedTurnResult(e,{afterCursor:null,completedTurn:f,hostId:t,observedStatus:d==null?{type:"active",activeFlags:["turn"]}:{type:"idle"},threadId:n}),d!=null&&(s!=null&&globalThis.clearTimeout(s),s=globalThis.setTimeout(l,1e3))}};
i=codexLinuxAddDispatchedTurnNotificationTap(e=>{if(e.hostId!==t)return;let d=e.method==="turn/completed"?e.params.turn?.id:e.params.turnId;if(e.params.threadId!==n||typeof d!=="string")return;let i=r.get(d)??{item:null,turn:null,deltaId:null,deltaText:"",deltaPhase:null};if(e.method==="item/started"){if(e.params.item?.type!=="agentMessage")return;let r=e.params.item.id;i.deltaId!==r&&(i.item=null,i.deltaId=r,i.deltaText=""),i.deltaPhase=e.params.item.phase??i.deltaPhase}else if(e.method==="item/agentMessage/delta"){let r=e.params.itemId;if(typeof r!=="string"||typeof e.params.delta!=="string")return;i.deltaId!==r&&(i.item=null,i.deltaId=r,i.deltaText=""),i.deltaText+=e.params.delta}else if(e.method==="item/completed"){if(e.params.item?.type!=="agentMessage")return;i.item=e.params.item,i.deltaId=e.params.item.id,i.deltaText=typeof e.params.item.text==="string"?e.params.item.text:i.deltaText,i.deltaPhase=e.params.item.phase??i.deltaPhase}else if(e.method==="turn/completed")i.turn=e.params.turn;else return;r.delete(d),r.set(d,i);if(r.size>8)for(let e of r.keys())if(e!==a){r.delete(e);break}u(d)}),o=globalThis.setTimeout(l,12e4);
return{bind(e){c||(a=e,u(e))},cancel:l}}
globalThis.codexLinuxAddDispatchedTurnNotificationTap=codexLinuxAddDispatchedTurnNotificationTap;
globalThis.codexLinuxObserveDispatchedTurnNotification=codexLinuxObserveDispatchedTurnNotification;
globalThis.codexLinuxRegisterThreadPoller=codexLinuxRegisterThreadPoller;
globalThis.codexLinuxReadThreadPollProjection=codexLinuxReadThreadPollProjection;
globalThis.codexLinuxCommitDispatchedTurnResult=codexLinuxCommitDispatchedTurnResult;
globalThis.codexLinuxBeginDispatchedTurnResultRetention=codexLinuxBeginDispatchedTurnResultRetention;
`;
}

function patchesInState(source, patches, patched) {
  return patches.every(([before, after]) => patched
    ? count(source, after) === 1 && count(source, before) === (after.includes(before) ? 1 : 0)
    : count(source, before) === 1 && count(source, after) === 0);
}

function splitCompletionState(chunks) {
  if (!chunks.steer) return "drifted";
  const markers = [chunks.steer, chunks.shared, chunks.execution].map(({ source }) => count(source, SPLIT_MARKER));
  const imports = (source, names) => names.every((name) =>
    count(source, `${name} as ${name}}`) + count(source, `${name} as ${name},`) === 1);
  if (markers.every((value) => value === 0) &&
      patchesInState(chunks.execution.source, CURRENT_EXECUTION_PATCHES, false) &&
      patchesInState(chunks.initial.source, CURRENT_SHARED_PATCHES, false) &&
      patchesInState(chunks.steer.source, CURRENT_INITIAL_PATCHES, false)) return "current";
  if (markers.every((value) => value === 1) &&
      patchesInState(chunks.execution.source, CURRENT_EXECUTION_PATCHES, true) &&
      patchesInState(chunks.initial.source, CURRENT_SHARED_PATCHES, true) &&
      patchesInState(chunks.steer.source, CURRENT_INITIAL_PATCHES, true) &&
      count(chunks.shared.source, "function codexLinuxCommitDispatchedTurnResult(") === 1 &&
      imports(chunks.initial.source, ["codexLinuxObserveDispatchedTurnNotification"]) &&
      imports(chunks.steer.source, ["codexLinuxBeginDispatchedTurnResultRetention"]) &&
      imports(chunks.execution.source, CURRENT_SHARED_EXPORTS.slice(1)) &&
      CURRENT_SHARED_EXPORTS.every((name) =>
        chunkSupport.exportedLocal(chunks.shared, name, SPLIT_FEATURE) === name)) return "patched";
  return "drifted";
}

// The signed upstream moved the codex read-result builder into the initial
// chunk, so the retained-result merge follows the builder. The merged
// upstream code and the merge semantics stay the same.
const RSPACK_READ_RESULT_OWNER =
  /(?:(?<export>[A-Za-z0-9_$]+):)?function\((?<param>[A-Za-z0-9_$]+)\)\{let\{thread:(?<thread>[A-Za-z0-9_$]+),hostId:(?<host>[A-Za-z0-9_$]+),turns:(?<turns>[A-Za-z0-9_$]+),turnLimit:[A-Za-z0-9_$]+,nextCursor:[A-Za-z0-9_$]+,hasMore:[A-Za-z0-9_$]+,itemPages:[A-Za-z0-9_$]+\}=\k<param>,/gu;
const RSPACK_READ_RESULT_ANCHOR =
  /return\{schemaVersion:1,thread:\{id:[A-Za-z0-9_$]+\.id,kind:(?:"codex"|`codex`),hostId:[A-Za-z0-9_$]+,/gu;

function rspackReadResultPatches(chunks) {
  const feature = SPLIT_FEATURE;
  for (const role of ["initial", "execution"]) {
    const source = chunks[role].source;
    const owners = [...source.matchAll(RSPACK_READ_RESULT_OWNER)];
    if (owners.length === 0) continue;
    if (owners.length !== 1) {
      throw chunkSupport.nativeChunkError(feature, "native read result owner is missing or ambiguous");
    }
    const { thread, host, turns } = owners[0].groups;
    const anchor = chunkSupport.uniqueMatch(source, RSPACK_READ_RESULT_ANCHOR, "native read result anchor", feature)[0];
    const merge =
      `let codexLinuxReadProjection=globalThis.codexLinuxReadThreadPollProjection(${host},${thread}.id),` +
      `codexLinuxReadAssistant=codexLinuxReadProjection?.latestAssistantMessage,` +
      `codexLinuxReadTurn=codexLinuxReadProjection?.latestTurn;` +
      `codexLinuxReadAssistant!=null&&codexLinuxReadTurn?.status==="completed"&&` +
      `codexLinuxReadTurn.id===codexLinuxReadAssistant.turnId&&` +
      `(${turns}=${turns}.map(e=>e.id===codexLinuxReadTurn.id&&e.status==="completed"&&Array.isArray(e.items)&&e.items.length===0?` +
      `{...e,items:[{type:"agentMessage",id:codexLinuxReadAssistant.id,text:codexLinuxReadAssistant.text,phase:codexLinuxReadAssistant.phase}],itemsView:"full"}:e));`;
    return { role, anchor, patched: `${merge}${anchor}` };
  }
  throw chunkSupport.nativeChunkError(feature, "native read result owner is missing or ambiguous");
}

function inlineExecutionPatches(source, patched = false) {
  const feature = SPLIT_FEATURE;
  if (/getCachedThreadActivity\([\w$]+,[\w$]+\)\{/.test(source)) return activityExecutionPatches(source, patched);
  const exported = chunkSupport.uniqueMatch(source, /r\.d\(t,\{executeDynamicToolCallRequest:\(\)=>(?<name>[\w$]+)(?:,codexLinuxEnsureThreadPoller:\(\)=>codexLinuxEnsureThreadPoller)?\}\);/gu, "native dispatcher export", feature).groups.name;
  const map = chunkSupport.uniqueMatch(source, /function codexLinuxNativeWaitThreads\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=(?<name>[\w$]+)\.get\(e\.node\);/gu, "native poller map", feature).groups.name;
  const formatter = chunkSupport.uniqueMatch(source, /latestAssistantMessage:(?<name>[\w$]+)\(c,this\.formatAssistantMessage\)/gu, "native assistant formatter", feature).groups.name;
  const projection = chunkSupport.uniqueMatch(source, patched
    ? new RegExp(`(?<slot>[\\w$]+)=null!=c&&(?<prior>[\\w$]+)\\?\\.latestTurn\\?\\.id===c\\.id&&${escapeRegExp(formatter)}\\(c,this\\.formatAssistantMessage\\)==null,`, "gu")
    : /(?<slot>[\w$]+)=null!=u&&"full"!==u\.itemsView&&c\?\.id===u\.id&&(?<prior>[\w$]+)\?\.latestTurn\?\.id===c\?\.id,/gu,
  "native projection fallback", feature).groups;
  const notification = chunkSupport.uniqueMatch(source, patched
    ? /if\("turn\/completed"===t\.method\)\{(?<turn>[\w$]+)=t\.params\.turn;if\(t\.params\.turn\.status==="completed"&&[\w$]+\(t\.params\.turn,this\.formatAssistantMessage\)==null\)\{b\(\);return\}(?<notify>[\w$]+)\(\{reason:"turnCompleted",turnId:t\.params\.turn\.id\}\);return\}/gu
    : /if\("turn\/completed"===t\.method\)\{(?<turn>[\w$]+)=t\.params\.turn,(?<notify>[\w$]+)\(\{reason:"turnCompleted",turnId:t\.params\.turn\.id\}\);return\}/gu,
  "native completion notification", feature).groups;
  const terminal = chunkSupport.uniqueMatch(source, patched
    ? /"inProgress"===e\.latestTurn\.status\|\|e\.latestTurn\.status==="completed"&&e\.latestAssistantMessage==null\|\|t&&(?<name>[\w$]+)\(e\)\?null:\{reason:"turnCompleted",turnId:e\.latestTurn\.id\}/gu
    : /"inProgress"===e\.latestTurn\.status\|\|t&&(?<name>[\w$]+)\(e\)\?null:\{reason:"turnCompleted",turnId:e\.latestTurn\.id\}/gu,
  "native terminal status", feature).groups.name;
  const owner = chunkSupport.rspackModuleAtAnchor(source, "executeDynamicToolCallRequest:()=>", feature);
  const moduleEnd = findMatchingBrace(source, owner.bodyStart - 1);
  const moduleSource = source.slice(owner.bodyStart, moduleEnd);
  const dispatcherSignature = `async function ${exported}({scope:e,serverRequest:t,hostId:`;
  const formatterStart = `function ${formatter}(e,t){if(null==e)return null;`;
  const formatterIndex = moduleSource.indexOf(formatterStart);
  const formatterEnd = findMatchingBrace(moduleSource, formatterIndex + formatterStart.indexOf("{"));
  const formatterBody = moduleSource.slice(formatterIndex, formatterEnd + 1);
  if (moduleEnd < owner.bodyStart || count(moduleSource, dispatcherSignature) !== 1 ||
      count(moduleSource, formatterStart) !== 1 || formatterEnd < formatterIndex ||
      !formatterBody.includes('type!=="agentMessage"') || !formatterBody.includes('turnId:e.id') ||
      count(moduleSource, `function ${terminal}(e){return!e.changed&&"idle"===e.thread.status.type`) !== 1) {
    throw chunkSupport.nativeChunkError(feature, "native completion bindings changed");
  }
  const exportStart = RSPACK_INLINE_EXECUTION_START.replace("nJ", exported);
  const terminalTurn = RSPACK_INLINE_TERMINAL_TURN.replace("rH(e)", `${terminal}(e)`);
  const pollerCreate = RSPACK_INLINE_POLLER_CREATE.replace("rJ.", `${map}.`);
  return [
    [exportStart, `r.d(t,{executeDynamicToolCallRequest:()=>${exported},codexLinuxEnsureThreadPoller:()=>codexLinuxEnsureThreadPoller});`],
    [RSPACK_INLINE_ITEM_MERGE,
      'u=null!=t&&d?.id===t.id&&"full"===d.itemsView&&((Array.isArray(d.items)&&d.items.length>0)||!Array.isArray(t.items)||t.items.length===0)?{...t,items:d.items,itemsView:d.itemsView}:t,'],
    [`${projection.slot}=null!=u&&"full"!==u.itemsView&&c?.id===u.id&&${projection.prior}?.latestTurn?.id===c?.id,`,
      `${projection.slot}=null!=c&&${projection.prior}?.latestTurn?.id===c.id&&${formatter}(c,this.formatAssistantMessage)==null,`],
    [terminalTurn,
      `"inProgress"===e.latestTurn.status||e.latestTurn.status==="completed"&&e.latestAssistantMessage==null||t&&${terminal}(e)?null:{reason:"turnCompleted",turnId:e.latestTurn.id}`],
    [RSPACK_NOTIFICATION_METHODS, '["turn/completed","thread/status/changed","item/completed"]'],
    [`if("turn/completed"===t.method){${notification.turn}=t.params.turn,${notification.notify}({reason:"turnCompleted",turnId:t.params.turn.id});return}`,
      `if("item/completed"===t.method){if(t.params.item.type==="agentMessage")try{this.getCachedThreadPollResult({afterCursor:e,completedTurn:{id:t.params.turnId,status:"inProgress",error:null,startedAt:null,completedAt:null,durationMs:null,items:[t.params.item]},hostId:u.hostId,manager:u.manager,observedStatus:f,threadId:a})}catch{}return}if("turn/completed"===t.method){${notification.turn}=t.params.turn;if(t.params.turn.status==="completed"&&${formatter}(t.params.turn,this.formatAssistantMessage)==null){b();return}${notification.notify}({reason:"turnCompleted",turnId:t.params.turn.id});return}`],
    [pollerCreate,
      `${map}.set(e.node,t),globalThis.codexLinuxRegisterThreadPoller?.(t)}return(globalThis.codexLinuxRegisterThreadPoller?.(t),t)}`],
  ];
}

function activityExecutionPatches(source, patched) {
  const feature = SPLIT_FEATURE;
  const one = (pattern, label) => chunkSupport.uniqueMatch(source, pattern, label, feature);
  const exported = one(/r\.d\(t,\{executeDynamicToolCallRequest:\(\)=>(?<name>[\w$]+)(?:,codexLinuxEnsureThreadPoller:\(\)=>codexLinuxEnsureThreadPoller)?\}\);/gu,
    "native dispatcher export").groups.name;
  const dispatcherSignatures = [...source.matchAll(
    /async function (?<name>[\w$]+)\([\w$]+,\{onToolResult:[^}]+\}\)\{let [\w$]+,\{scope:[\w$]+,params:[\w$]+,hostId:[\w$]+,queryClient:[\w$]+,signal:[\w$]+,transport:[\w$]+,callerSource:[^}]+\}=[\w$]+,\{threadId:[\w$]+\}=[\w$]+/gu)];
  if (dispatcherSignatures.length !== 1 || dispatcherSignatures[0].groups.name !== exported) {
    throw chunkSupport.nativeChunkError(feature, "native dispatcher export and signature disagree");
  }
  const map = one(/function codexLinuxNativeWaitThreads\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=(?<name>[\w$]+)\.get\(e\.node\);/gu,
    "native poller map").groups.name;
  const activity = one(/getCachedThreadActivity\((?<host>[\w$]+),(?<thread>[\w$]+)\)\{let (?<key>[\w$]+)=JSON\.stringify\(\[\k<host>,\k<thread>\]\),(?<state>[\w$]+)=this\.threadPollStates\.get\(\k<key>\);if\(null==\k<state>\)return null;let (?<manager>[\w$]+)=\k<state>\.manager\.deref\(\);return null!=\k<manager>&&this\.hosts\.getManagers\(\)\.includes\(\k<manager>\)\?\k<state>\.projection:\(this\.threadPollStates\.delete\(\k<key>\),null\)\}/gu,
    "native cached activity accessor")[0];
  const formatter = one(/![\w$]+&&[\w$]+&&(?<prior>[\w$]+)\.activityComplete\?\k<prior>:(?<project>[\w$]+\.[\w$]+)\((?<turn>[\w$]+)\.id,(?<items>[\w$]+)\.items,\{formatAssistantText:(?<format>[\w$]+)\}\);[\w$]+=\{\.\.\.\k<prior>,latestTurn:\k<turn>,latestAssistantMessage:/gu,
    "native activity projection").groups;
  const notification = one(patched
    ? /if\("turn\/completed"===(?<method>[\w$]+)\.method\)\{let (?<projTurn>[\w$]+)=(?<state>[\w$]+)\?\.projection\.latestTurn,\{turn:(?<turn>[\w$]+)\}=\k<method>\.params;if\(null!=\k<projTurn>&&(?<guard>[\w$]+)\(\k<projTurn>,\k<turn>\)\)return;(?<store>[\w$]+)=\k<turn>;if\(\k<turn>\.status==="completed"&&(?<project>[\w$]+\.[\w$]+)\(\k<turn>\.id,\k<turn>\.items,\{formatAssistantText:(?<format>[\w$]+)\}\)\.latestAssistantMessage==null\)\{(?<refresh>[\w$]+)\(\);return\}(?<notify>[\w$]+)\(\{reason:"turnCompleted",turnId:\k<turn>\.id\}\);return\}/gu
    : /if\("turn\/completed"===(?<method>[\w$]+)\.method\)\{let (?<projTurn>[\w$]+)=(?<state>[\w$]+)\?\.projection\.latestTurn,\{turn:(?<turn>[\w$]+)\}=\k<method>\.params;if\(null!=\k<projTurn>&&(?<guard>[\w$]+)\(\k<projTurn>,\k<turn>\)\)return;(?<store>[\w$]+)=\k<turn>,(?<notify>[\w$]+)\(\{reason:"turnCompleted",turnId:\k<turn>\.id\}\);return\}/gu,
  "native activity completion notification");
  const refresh = one(/"idle"===[\w$]+\.params\.status\.type&&(?<refresh>[\w$]+)\(\)\}/gu,
    "native activity refresh").groups.refresh;
  if (patched && refresh !== notification.groups.refresh) {
    throw chunkSupport.nativeChunkError(feature, "native activity refresh binding changed");
  }
  const { method, projTurn, state, turn, guard, store, notify } = notification.groups;
  const terminalGuard = '"inProgress"===e.latestTurn.status';
  const resultGuard = terminalGuard + '||e.latestTurn.status==="completed"&&e.latestAssistantMessage==null';
  const terminal = one(new RegExp(escapeRegExp(patched ? resultGuard : terminalGuard) +
    '\\|\\|t&&(?<name>[\\w$]+)\\(e\\)\\?null:\\{reason:"turnCompleted",turnId:e\\.latestTurn\\.id\\}', "gu"),
  "native activity terminal status").groups.name;
  const dispatcher = RSPACK_INLINE_EXECUTION_START.replace("nJ", exported);
  const poller = RSPACK_INLINE_POLLER_CREATE.replace("rJ.", `${map}.`);
  return [
    [dispatcher, dispatcher.replace("});", ",codexLinuxEnsureThreadPoller:()=>codexLinuxEnsureThreadPoller});")],
    [activity, "getCachedThreadPollProjection(hostId,threadId){return this.getCachedThreadActivity(hostId,threadId)}" + activity],
    [`if("turn/completed"===${method}.method){let ${projTurn}=${state}?.projection.latestTurn,{turn:${turn}}=${method}.params;if(null!=${projTurn}&&${guard}(${projTurn},${turn}))return;${store}=${turn},${notify}({reason:"turnCompleted",turnId:${turn}.id});return}`,
      `if("turn/completed"===${method}.method){let ${projTurn}=${state}?.projection.latestTurn,{turn:${turn}}=${method}.params;if(null!=${projTurn}&&${guard}(${projTurn},${turn}))return;${store}=${turn};if(${turn}.status==="completed"&&${formatter.project}(${turn}.id,${turn}.items,{formatAssistantText:${formatter.format}}).latestAssistantMessage==null){${refresh}();return}${notify}({reason:"turnCompleted",turnId:${turn}.id});return}`],
    [`${terminalGuard}||t&&${terminal}(e)?null:{reason:"turnCompleted",turnId:e.latestTurn.id}`,
      `${resultGuard}||t&&${terminal}(e)?null:{reason:"turnCompleted",turnId:e.latestTurn.id}`],
    [poller, `${map}.set(e.node,t),globalThis.codexLinuxRegisterThreadPoller?.(t)}return(globalThis.codexLinuxRegisterThreadPoller?.(t),t)}`],
  ];
}

function rspackCompletionState(chunks) {
  const markers = [chunks.initial, chunks.execution].map(({ source }) => count(source, SPLIT_MARKER));
  if (markers.every((value) => value === 0)) return "current";
  let inlinePatched = true;
  if (chunks.execution.source.includes("/*codexLinuxNativeWaitHelperV1*/")) {
    try { inlinePatched = patchesInState(chunks.execution.source, inlineExecutionPatches(chunks.execution.source, true), true); }
    catch { inlinePatched = false; }
  }
  let readResultPatched = false;
  try {
    const readResult = rspackReadResultPatches(chunks);
    readResultPatched = count(chunks[readResult.role].source, readResult.patched) === 1;
  } catch { /* A partial patch is drifted. */ }
  if (markers.every((value) => value === 1) &&
      count(chunks.initial.source, "globalThis.codexLinuxObserveDispatchedTurnNotification(this.hostId,e,t)") === 1 &&
      count(chunks.initial.source, "globalThis.codexLinuxBeginDispatchedTurnResultRetention(e,t,n)") === 1 &&
      count(chunks.execution.source, "codexLinuxEnsureThreadPoller:()=>codexLinuxEnsureThreadPoller") === 1 &&
      count(chunks.execution.source, "globalThis.codexLinuxRegisterThreadPoller?.(t)") === 2 &&
      (count(chunks.execution.source, "\"item/completed\"") > 0 ||
        count(chunks.initial.source, 'e.method==="item/completed"){if(e.params.item?.type!=="agentMessage")') === 1) &&
      count(chunks.initial.source, "export const __rspack_esm_runtime=") === 1 &&
      readResultPatched &&
      inlinePatched) return "patched";
  return "drifted";
}

function buildRspackCompletionPatch(chunks) {
  const state = rspackCompletionState(chunks);
  if (state === "patched") {
    if (chunks.execution.source.includes("/*codexLinuxNativeWaitHelperV1*/")) {
      chunkSupport.ensureRspackInlineWait(chunks.execution.source, SPLIT_FEATURE);
    }
    return null;
  }
  if (state !== "current") throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "partial, duplicated or drifted Rspack patch state");
  const runtime = rspackDispatchRuntime();

  let initial = chunks.initial.source;
  const attemptMatch = [...initial.matchAll(/(?<flag>[\w$]+)=!0;let (?<host>[\w$]+)=[\w$]+\.[\w$]+\(e,t\),(?<context>[\w$]+)=[\w$]+\.[\w$]+\([\w$]+,await \k<host>\.getFollowUpContext\(n,!0\),!1\);/gu)];
  const startMatch = [...initial.matchAll(/if\(0===(?<message>[\w$]+)\.prompt\.trim\(\)\.length\)throw Error\("Cannot send an empty follow-up message\."\);let (?<tracker>[\w$]+)=[\w$]+\.[\w$]+\(e\),(?<flag2>[\w$]+)=!1,(?<result>[\w$]+)=null;try\{/gu)];
  const sendMatch = [...initial.matchAll(/(?<result2>[\w$]+)=await (?<host2>[\w$]+)\.sendFollowUpMessage\(n,\{\.\.\.(?<message2>[\w$]+),useUserMessageAdmission:[\w$]+\.[\w$]+\(e,t\),writingBlockContextPrepared:null!=(?<context2>[\w$]+),additionalContext:[\w$]+\.[\w$]+\(n,\k<context2>\?\.writingBlocks,\k<message2>\.additionalContext\)\}\),(?<tracker2>[\w$]+)\.trackMessageEvent/gu)];
  const failureMatch = [...initial.matchAll(/throw (?<flag3>[\w$]+)&&(?<tracker3>[\w$]+)\.trackMessageEvent\(t,[\w$]+\.CodexRemoteSshMessageResult\.CODEX_REMOTE_SSH_MESSAGE_RESULT_FAILED,"steer",\{threadId:n,turnId:(?<result3>[\w$]+)\}\),e/gu)];
  if (attemptMatch.length !== 1 || startMatch.length !== 1 || sendMatch.length !== 1 || failureMatch.length !== 1) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "follow-up context owner is missing or ambiguous");
  }
  const flag = attemptMatch[0].groups.flag;
  const context = attemptMatch[0].groups.context;
  if (flag !== startMatch[0].groups.flag2 || sendMatch[0].groups.context2 !== context) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "follow-up context owner is missing or ambiguous");
  }
  const attempt = attemptMatch[0][0];
  const start = startMatch[0][0];
  const send = sendMatch[0][0];
  const failure = failureMatch[0][0];
  const tracker = startMatch[0].groups.tracker;
  const result = startMatch[0].groups.result;
  if (failureMatch[0].groups.result3 !== result || failureMatch[0].groups.tracker3 !== tracker || failureMatch[0].groups.flag3 !== flag) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "follow-up context owner is missing or ambiguous");
  }
  const patchedStart = start.replace('message.");let', 'message.");var codexLinuxFollowUpRetention;let');
  const patchedAttempt = attempt.replace(`${flag}=!0;`, `${flag}=!0,codexLinuxFollowUpRetention=globalThis.codexLinuxBeginDispatchedTurnResultRetention(e,t,n);`);
  const patchedSend = send.replace(`}),${tracker}.trackMessageEvent`, `}),codexLinuxFollowUpRetention.bind(${result}),${tracker}.trackMessageEvent`);
  const patchedFailure = failure.replace(/throw /, "throw codexLinuxFollowUpRetention?.cancel(),");
  const modulesStart = "export const __webpack_modules__={";
  if (count(initial, modulesStart) !== 1) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "Rspack modules entry is not unique");
  }
  initial = initial.replace(modulesStart, `${runtime}${modulesStart}`);
  const readResult = rspackReadResultPatches(chunks);
  const initialPatches = [
    [RSPACK_NOTIFICATION_REDUCER,
      `${RSPACK_NOTIFICATION_REDUCER}globalThis.codexLinuxObserveDispatchedTurnNotification(this.hostId,e,t),`],
    [start, patchedStart],
    [attempt, patchedAttempt],
    [send, patchedSend],
    [failure, patchedFailure],
  ];
  if (readResult.role === "initial") initialPatches.push([readResult.anchor, readResult.patched]);
  initial = chunkSupport.replaceUnique(initial, initialPatches, "Rspack initial readback", SPLIT_FEATURE);

  const ids = chunks.rspack?.loadChunkIds;
  const executionModuleId = chunks.rspack?.executionModuleId;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8 ||
      new Set(ids).size !== ids.length || !ids.every((id) => /^\d+$/u.test(id)) ||
      !/^[A-Za-z0-9_$]+$/u.test(executionModuleId ?? "")) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "Rspack lazy execution identity is unavailable");
  }
  const runtimeExport =
    `export const __rspack_esm_runtime=e=>{globalThis.codexLinuxNativeLoadExecution??=()=>Promise.all([${ids.map((id) => `e.e(${id})`).join(",")}]).then(()=>e("${executionModuleId}"))};\n`;
  const sourceMap = "\n//# sourceMappingURL=";
  initial = count(initial, sourceMap) === 1
    ? initial.replace(sourceMap, `${runtimeExport}${sourceMap}`)
    : `${initial}\n${runtimeExport}`;

  const inline = /function(?: codexLinuxNativeWaitThreads)?\(\{scope:e,\.\.\.t\}\)\{return\(function\(e\)\{let t=[\w$]+\.get\(e\.node\);/u.test(chunks.execution.source);
  const executionPreamble = inline
    ? `/*${SPLIT_MARKER}*/async function codexLinuxEnsureThreadPoller({scope,threadId,hostId}){await codexLinuxNativeWaitThreads({scope,targets:[{threadId,hostId}],timeoutMs:0})}\n`
    : `/*${SPLIT_MARKER}*/async function codexLinuxEnsureThreadPoller({scope,threadId,hostId}){let response=await at({scope,argumentsValue:{targets:[{threadId,hostId}],timeoutMs:0},sourceHostId:hostId,sourceThreadId:null});if(response?.success===false)throw Error("Thread poller initialization failed")}\n`;
  const executionInput = inline ? chunkSupport.ensureRspackInlineWait(chunks.execution.source, SPLIT_FEATURE) : chunks.execution.source;
  let execution = chunkSupport.addRspackModulePreamble(
    executionInput,
    inline ? "executeDynamicToolCallRequest:()=>" : RSPACK_EXECUTION_START,
    executionPreamble,
    SPLIT_FEATURE,
  );
  const inlinePatches = inline ? inlineExecutionPatches(execution) : null;
  if (inline) {
    const owner = chunkSupport.rspackModuleAtAnchor(execution, "executeDynamicToolCallRequest:()=>", SPLIT_FEATURE);
    for (const [before] of inlinePatches) {
      if (chunkSupport.rspackModuleAtAnchor(execution, before, SPLIT_FEATURE).id !== owner.id) {
        throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "native completion owners disagree");
      }
    }
  }
  const executionPatches = inline ? [...inlinePatches] : [
    [RSPACK_EXECUTION_START,
      "r.d(t,{executeDynamicToolCallRequest:()=>aW,codexLinuxEnsureThreadPoller:()=>codexLinuxEnsureThreadPoller});"],
    [RSPACK_ITEM_MERGE,
      "c=null!=t&&d?.id===t.id&&\"full\"===d.itemsView&&((Array.isArray(d.items)&&d.items.length>0)||!Array.isArray(t.items)||t.items.length===0)?{...t,items:d.items,itemsView:d.itemsView}:t,"],
    [RSPACK_PROJECTION_FALLBACK,
      "h=null!=d&&p?.latestTurn?.id===d.id&&n_(d,this.formatAssistantMessage)==null,"],
    [RSPACK_TERMINAL_TURN,
      "\"inProgress\"===e.latestTurn.status||e.latestTurn.status===\"completed\"&&e.latestAssistantMessage==null||t&&nb(e)?null:{reason:\"turnCompleted\",turnId:e.latestTurn.id}"],
    [RSPACK_NOTIFICATION_METHODS, "[\"turn/completed\",\"thread/status/changed\",\"item/completed\"]"],
    [
      "if(\"turn/completed\"===t.method){h=t.params.turn,b({reason:\"turnCompleted\",turnId:t.params.turn.id});return}",
      "if(\"item/completed\"===t.method){if(t.params.item.type===\"agentMessage\")try{this.getCachedThreadPollResult({afterCursor:e,completedTurn:{id:t.params.turnId,status:\"inProgress\",error:null,startedAt:null,completedAt:null,durationMs:null,items:[t.params.item]},hostId:c.hostId,manager:c.manager,observedStatus:m,threadId:a})}catch{}return}if(\"turn/completed\"===t.method){h=t.params.turn;if(t.params.turn.status===\"completed\"&&n_(t.params.turn,this.formatAssistantMessage)==null){y();return}b({reason:\"turnCompleted\",turnId:t.params.turn.id});return}",
    ],
    [RSPACK_POLLER_CREATE,
      "nC.set(e.node,t),globalThis.codexLinuxRegisterThreadPoller?.(t)}return(globalThis.codexLinuxRegisterThreadPoller?.(t),t)}"],
  ];
  if (readResult.role === "execution") executionPatches.push([readResult.anchor, readResult.patched]);
  execution = chunkSupport.replaceUnique(execution, executionPatches, "Rspack execution readback", SPLIT_FEATURE);

  const readback = {
    ...chunks,
    initial: { ...chunks.initial, source: initial },
    execution: { ...chunks.execution, source: execution },
  };
  if (rspackCompletionState(readback) !== "patched") {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "patched Rspack chunks failed readback");
  }
  return new Map([[chunks.initial.name, initial], [chunks.execution.name, execution]]);
}

// Builds the four patched module sources without writing them.
function buildSplitCompletionPatch(chunks) {
  if (chunks.layout === "rspack") return buildRspackCompletionPatch(chunks);
  const state = splitCompletionState(chunks);
  if (state === "patched") return null;
  if (state !== "current") throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "partial, duplicated or drifted patch state");
  const initialSource = chunks.initial.source;
  const steerSource = chunks.steer.source;
  const steer = steerSource.indexOf(CURRENT_STEER_FUNCTION);
  const nextFunction = steerSource.indexOf("function ", steer + CURRENT_STEER_FUNCTION.length);
  if (count(steerSource, CURRENT_STEER_FUNCTION) !== 1 ||
      CURRENT_INITIAL_PATCHES.some(([before]) => {
        const index = steerSource.indexOf(before);
        return index < steer || index > nextFunction;
      })) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "follow-up steer anchors are not owned by one function");
  }
  const execution = chunks.execution.source;
  if (count(execution, "function ap(e){let t=op.get(e.node);") !== 1 ||
      count(execution, "function Pm(){return(Pm=") !== 1 ||
      count(execution, "getCachedThreadPollResult(") < 1 ||
      count(execution, "getCachedThreadPollProjection(") < 1) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "execution poller identity changed");
  }
  let shared = chunks.shared.source;
  for (const name of CURRENT_SHARED_EXPORTS) {
    if (count(shared, name) !== 0) {
      throw chunkSupport.nativeChunkError(SPLIT_FEATURE, `${name} already exists in app-shared`);
    }
  }
  const tail = shared.lastIndexOf("export{");
  const sharedRuntime = officialSharedRuntime(chunks.execution.name);
  if (count(sharedRuntime, "function codexLinuxCommitDispatchedTurnResult(") !== 1 ||
      count(sharedRuntime, "var codexLinuxThreadPollers,") !== 1 ||
      count(sharedRuntime, "yti(") !== 0) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "poller registry initializer replacement failed");
  }
  shared = shared.slice(0, tail) + sharedRuntime + shared.slice(tail);
  shared = chunkSupport.addExports(shared, CURRENT_SHARED_EXPORTS, SPLIT_FEATURE);
  const exportedShared = { ...chunks.shared, source: shared };
  let initial = chunkSupport.addImportAliases(initialSource, exportedShared,
    [["codexLinuxObserveDispatchedTurnNotification", "codexLinuxObserveDispatchedTurnNotification"]], SPLIT_FEATURE);
  const patchedSteer = chunkSupport.replaceUnique(
    chunkSupport.addImportAliases(steerSource, exportedShared,
      [["codexLinuxBeginDispatchedTurnResultRetention", "codexLinuxBeginDispatchedTurnResultRetention"]], SPLIT_FEATURE),
    CURRENT_INITIAL_PATCHES, "follow-up message", SPLIT_FEATURE);
  initial = chunkSupport.replaceUnique(initial, CURRENT_SHARED_PATCHES, "app-initial notification reducer", SPLIT_FEATURE);
  const patchedExecution = chunkSupport.replaceUnique(
    chunkSupport.addImportAliases(execution, exportedShared,
      CURRENT_SHARED_EXPORTS.slice(1).map((name) => [name, name]), SPLIT_FEATURE),
    CURRENT_EXECUTION_PATCHES, "execution", SPLIT_FEATURE);
  const readback = {
    initial: { ...chunks.initial, source: initial },
    shared: exportedShared,
    execution: { ...chunks.execution, source: patchedExecution },
    steer: { ...chunks.steer, source: patchedSteer },
  };
  if (splitCompletionState(readback) !== "patched") {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "patched chunks failed readback");
  }
  return new Map([[chunks.initial.name, initial], [chunks.shared.name, shared], [chunks.execution.name, patchedExecution], [chunks.steer.name, patchedSteer]]);
}

// Extracted-app entry point for the signed split and Rspack layouts.
function patchNativeCompletionResultReadbackAssets(extractedDir) {
  let chunks;
  let patched;
  try {
    chunks = chunkSupport.readNativeChunks(extractedDir, SPLIT_FEATURE);
    patched = buildSplitCompletionPatch(chunks);
  } catch (error) {
    recordStrategy("native-completion-result-readback", "none");
    throw error;
  }
  if (patched == null) {
    // The split-chunk state function re-derived the patched layout, so this is
    // the patcher's own output rather than upstream drift.
    recordStrategy("native-completion-result-readback", "already-applied");
    return { matched: 3, changed: 0 };
  }
  const targets = chunks.layout === "rspack"
    ? [chunks.initial, chunks.execution]
    : [chunks.initial, chunks.shared, chunks.execution, chunks.steer];
  const written = chunkSupport.commitNativeChunks(targets, patched, SPLIT_FEATURE);
  recordStrategy("native-completion-result-readback", "upstream");
  return { matched: 3, changed: written.length, assets: written };
}

module.exports = {
  CURRENT_PATCHES,
  SPLIT_MARKER,
  buildSplitCompletionPatch,
  patchNativeCompletionResultReadbackAssets,
};
