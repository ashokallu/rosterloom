"use strict";

const { nativeChunkSupport: chunkSupport } = require("./native-parent-child-relationships.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");

const MARKER = "codexLinuxNativeArchiveConvergenceV3";
const CURSOR_PREFIX = "codex-linux-archived-v3:";
const OVERLAY_STORAGE_KEY = "codex-linux-native-archive-overlay-v1";
const PUBLIC_NON_INTERACTIVE_SOURCE_KINDS = [
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
];
const PUBLIC_NON_INTERACTIVE_SOURCE_KINDS_SOURCE =
  PUBLIC_NON_INTERACTIVE_SOURCE_KINDS.map((kind) => `\`${kind}\``).join(",");

const RUNTIME_SOURCE = String.raw`/*${MARKER}*/
const codexLinuxNativeArchiveOverlayStorageKey="${OVERLAY_STORAGE_KEY}";
const codexLinuxNativeArchiveOverlayLimit=200;
function codexLinuxNativeArchiveOverlayLoad(){let e=Cb(codexLinuxNativeArchiveOverlayStorageKey,null);return e!=null&&e.schemaVersion===1&&e.hosts!=null&&typeof e.hosts==="object"?e:{schemaVersion:1,hosts:{}}}
function codexLinuxNativeArchiveOverlaySave(e){wb(codexLinuxNativeArchiveOverlayStorageKey,e)}
function codexLinuxNativeArchiveOverlayHostKey(e){return e??"local"}
function codexLinuxNativeArchiveOverlayEntries(e){let t=codexLinuxNativeArchiveOverlayLoad().hosts[codexLinuxNativeArchiveOverlayHostKey(e)];return t!=null&&typeof t==="object"?Object.values(t):[]}
function codexLinuxNativeArchiveOverlayWrite(e,t){let n=codexLinuxNativeArchiveOverlayLoad(),r=codexLinuxNativeArchiveOverlayHostKey(e),i={...(n.hosts[r]??{}),[t.id]:t},a=Object.values(i).sort((e,t)=>(t.updatedAt??0)-(e.updatedAt??0)).slice(0,codexLinuxNativeArchiveOverlayLimit);codexLinuxNativeArchiveOverlaySave({schemaVersion:1,hosts:{...n.hosts,[r]:Object.fromEntries(a.map(e=>[e.id,e]))}});return t}
function codexLinuxNativeArchiveOverlayDelete(e,t){let n=codexLinuxNativeArchiveOverlayLoad(),r=codexLinuxNativeArchiveOverlayHostKey(e),i=n.hosts[r];if(i==null||i[t]==null)return;let{[t]:a,...o}=i;codexLinuxNativeArchiveOverlaySave({schemaVersion:1,hosts:{...n.hosts,[r]:o}})}
function codexLinuxNativeArchivePathIsArchived(e){return typeof e==="string"&&/(^|[\\/])archived_sessions([\\/]|$)/.test(e)}
function codexLinuxNativeArchiveOverlayProjection(e,t){let n=Math.floor(Date.now()/1e3);return{id:Mm(t.id),name:typeof t.name==="string"&&t.name.trim()!==""?t.name:Mm(t.id),preview:"",status:{type:typeof t.status?.type==="string"?t.status.type:"notLoaded"},cwd:typeof t.cwd==="string"?t.cwd:"/",updatedAt:Number.isFinite(t.updatedAt)?t.updatedAt:n,recencyAt:Number.isFinite(t.recencyAt)?t.recencyAt:Number.isFinite(t.updatedAt)?t.updatedAt:n,hostId:e}}
async function codexLinuxNativeArchiveOverlayCapture(e,t,n){try{let{thread:r}=await e.readThread(n,{includeTurns:!1,requestOptions:{priority:"background",source:"thread_list"}});if(!codexLinuxNativeArchivePathIsArchived(r?.path)){codexLinuxNativeArchiveOverlayDelete(t,n);return null}return codexLinuxNativeArchiveOverlayWrite(t,codexLinuxNativeArchiveOverlayProjection(t,r))}catch{return null}}
async function codexLinuxNativeArchiveOverlayValidated(e,t){let n=[];for(let r of codexLinuxNativeArchiveOverlayEntries(t)){let i=await codexLinuxNativeArchiveOverlayCapture(e,t,r.id);i!=null&&n.push(i)}return n}
`;

const CURRENT_MANAGER_LIST =
  "async listArchivedThreads(){return this.listAllThreads({modelProviders:null,archived:!0})}";
const RECENCY_COMPARATOR =
  "(e,t)=>(t.recencyAt??t.updatedAt)-(e.recencyAt??e.updatedAt)";
const PATCHED_MANAGER_LIST =
  "async listArchivedThreads(){let e=await Promise.all([" +
  "this.listAllThreads({modelProviders:null,archived:!0})," +
  "this.listAllThreads({modelProviders:null,archived:!0,sourceKinds:[" +
  PUBLIC_NON_INTERACTIVE_SOURCE_KINDS_SOURCE +
  "]})]);" +
  "return Array.from(new Map(e.flat().map(e=>[e.id,e])).values()).sort(" +
  RECENCY_COMPARATOR +
  ")}";

function count(source, needle) { return source.split(needle).length - 1; }

// The signed upstream keeps archive convergence in three chunks: the manager's
// archived listing and mutation in app-initial and the public list tool in
// execution. Both overlays use the same persisted store.
const SPLIT_FEATURE = "Native archive convergence";
const CURRENT_SHARED_IMPORTS = [
  ["R7n", "codexLinuxArchiveStoreGet", "initial"],
  ["J7n", "codexLinuxArchiveStoreSet", "initial"],
  ["uSt", "codexLinuxArchiveThreadId", "shared"],
];
const CURRENT_RUNTIME_SOURCE = RUNTIME_SOURCE
  .replaceAll("Cb(", "codexLinuxArchiveStoreGet(")
  .replaceAll("wb(", "codexLinuxArchiveStoreSet(")
  .replaceAll("Mm(", "codexLinuxArchiveThreadId(");
const CURRENT_ARCHIVED_TOOL = "async function _d({scope:e,hostId:t,cursor:n,limit:r}){if(!yd(e).includes(t)||e.get(Ra,t).client==null)throw Error(`No connected Codex thread host found for hostId: ${t}`);let i=await bd(e,t,{archived:!0,cursor:n??null,limit:r});return{threads:i.threads.map(n=>Ed(e,kd(t,n))),nextCursor:i.nextCursor}}";
const PATCHED_ARCHIVED_TOOL = "async function _d({scope:e,hostId:t,cursor:n,limit:r}){if(!yd(e).includes(t)||e.get(Ra,t).client==null)throw Error(`No connected Codex thread host found for hostId: ${t}`);let i=n==null?0:n.startsWith(`codex-linux-archived-v3:`)?Number(n.slice(24)):NaN;if(!Number.isSafeInteger(i)||i<0)throw Error(`Invalid archived task cursor.`);let a=R(e,t),o=await Promise.all([a.listArchivedThreads(),codexLinuxNativeArchiveOverlayValidated(a,t)]),s=Array.from(new Map(o.flat().map(e=>[e.id,e])).values()).sort((e,t)=>(t.recencyAt??t.updatedAt)-(e.recencyAt??e.updatedAt)),c=s.slice(i,i+r),l=i+c.length;return{threads:c.map(n=>Ed(e,kd(t,n))),nextCursor:l<s.length?`codex-linux-archived-v3:${l}`:null}}";
const CURRENT_MUTATION_FUNCTION = "async function o5a({scope:e,archived:t,hostId:n,threadId:r,source:i=`codex`}){";
const CURRENT_ARCHIVE_MUTATION = "let{hostId:a}=await n5a({scope:e,preferredHostId:n,requestOptions:{priority:`background`,source:`tail_history`,timeoutMs:15e3},threadId:r}),o=Ws(r);return t?(await Ag(e,a).hydrateBackgroundThreads([o]),await Ag(e,a).archiveConversation(o,{useAppServerPins:e.get(LA),source:`dynamic_tool`})):await Ag(e,a).unarchiveConversation(o,{useAppServerPins:e.get(LA)}),{threadId:r,archived:t}}";
const PATCHED_ARCHIVE_MUTATION = "let{hostId:a}=await n5a({scope:e,preferredHostId:n,requestOptions:{priority:`background`,source:`tail_history`,timeoutMs:15e3},threadId:r}),o=Ws(r),s=Ag(e,a);t?(await s.hydrateBackgroundThreads([o]),await s.archiveConversation(o,{useAppServerPins:e.get(LA),source:`dynamic_tool`})):(await s.unarchiveConversation(o,{useAppServerPins:e.get(LA)}),codexLinuxNativeArchiveOverlayDelete(a,o));let c=Date.now()+5e3;for(;;){let e=(await s.listArchivedThreads()).some(e=>e?.id===o||e?.threadId===o||e?.id===r||e?.threadId===r);t&&!e&&(e=(await codexLinuxNativeArchiveOverlayCapture(s,a,o))!=null);if(e===t)return{threadId:r,archived:t};if(Date.now()>=c)throw Error(`Archive acknowledgement did not converge to the public archived task inventory.`);await new Promise(e=>setTimeout(e,250))}}";
const CURRENT_SHARED_PATCHES = [
  [CURRENT_MANAGER_LIST, `${PATCHED_MANAGER_LIST}/*${MARKER}*/`],
];
const CURRENT_EXECUTION_PATCHES = [
  [CURRENT_ARCHIVED_TOOL, CURRENT_RUNTIME_SOURCE + PATCHED_ARCHIVED_TOOL],
];
const CURRENT_INITIAL_PATCHES = [
  [CURRENT_MUTATION_FUNCTION, CURRENT_RUNTIME_SOURCE
    .replaceAll("codexLinuxArchiveStoreGet(", "vv(")
    .replaceAll("codexLinuxArchiveStoreSet(", "yv(")
    .replaceAll("codexLinuxArchiveThreadId(", "Ws(") + CURRENT_MUTATION_FUNCTION],
  [CURRENT_ARCHIVE_MUTATION, PATCHED_ARCHIVE_MUTATION],
];

const RSPACK_MANAGER_LIST_ANCHOR =
  /async listAllThreads\(\{modelProviders:(?<providers>[\w$]+),archived:(?<archived>[\w$]+)=!1\}\)\{return this\.threadStore\.listAllThreads\(\{modelProviders:\k<providers>,archived:\k<archived>\}\)\}/gu;
// The signed upstream removed the manager's `listArchivedThreads()`, so the
// patch reinstalls it on the manager facade next to its `listAllThreads`. The
// union keeps both upstream queries: every archived thread and the archived
// threads of the explicitly non-interactive source kinds.
const RSPACK_PATCHED_MANAGER_LIST =
  "async listArchivedThreads(){let e=await Promise.all([" +
  "this.threadStore.listAllThreads({modelProviders:null,archived:!0})," +
  "this.threadStore.listAllThreads({modelProviders:null,archived:!0,sourceKinds:[" +
  PUBLIC_NON_INTERACTIVE_SOURCE_KINDS_SOURCE +
  "]})]);" +
  "return Array.from(new Map(e.flat().map(e=>[e.id,e])).values()).sort(" +
  RECENCY_COMPARATOR +
  ")}";
const RSPACK_ARCHIVED_TOOL_ANCHOR =
  "async function tX({scope:e,hostId:t,cursor:r,limit:n}){return tH({scope:e,hostId:t,cursor:r,limit:n,archived:!0})}";
const RSPACK_ARCHIVE_MUTATION =
  "let{hostId:l}=await (0,f.l)({scope:e,preferredHostId:n,requestOptions:{priority:\"background\",source:\"tail_history\",timeoutMs:15e3},threadId:a}),c=(0,r.JXB)(a);return t?(await (0,i.V)(e,l).hydrateBackgroundThreads([c]),await (0,i.V)(e,l).archiveConversation(c,{useAppServerPins:e.get(d.XF),source:\"dynamic_tool\"})):await (0,i.V)(e,l).unarchiveConversation(c,{useAppServerPins:e.get(d.XF)}),{threadId:a,archived:t}";
const RSPACK_PATCHED_ARCHIVE_MUTATION =
  "let{hostId:codexLinuxArchiveHostId}=await (0,f.l)({scope:e,preferredHostId:n,requestOptions:{priority:\"background\",source:\"tail_history\",timeoutMs:15e3},threadId:a}),codexLinuxArchiveThreadId=(0,r.JXB)(a),codexLinuxArchiveManager=(0,i.V)(e,codexLinuxArchiveHostId);t?(await codexLinuxArchiveManager.hydrateBackgroundThreads([codexLinuxArchiveThreadId]),await codexLinuxArchiveManager.archiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:e.get(d.XF),source:\"dynamic_tool\"})):(await codexLinuxArchiveManager.unarchiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:e.get(d.XF)}),codexLinuxNativeArchiveOverlayDelete(codexLinuxArchiveHostId,codexLinuxArchiveThreadId));let codexLinuxArchiveDeadline=Date.now()+5e3;for(;;){let codexLinuxArchivePresent=(await codexLinuxArchiveManager.listArchivedThreads()).some(e=>e?.id===codexLinuxArchiveThreadId||e?.threadId===codexLinuxArchiveThreadId||e?.id===a||e?.threadId===a);t&&!codexLinuxArchivePresent&&(codexLinuxArchivePresent=(await codexLinuxNativeArchiveOverlayCapture(codexLinuxArchiveManager,codexLinuxArchiveHostId,codexLinuxArchiveThreadId))!=null);if(codexLinuxArchivePresent===t)return{threadId:a,archived:t};if(Date.now()>=codexLinuxArchiveDeadline)throw Error(\"Archive acknowledgement did not converge to the public archived task inventory.\");await new Promise(e=>setTimeout(e,250))}";

const RSPACK_ARCHIVED_TOOL =
  `async function tX({scope:e,hostId:t,cursor:r,limit:n}){if(!tW(e).includes(t)||null==e.get(tR.M4,t).client)throw Error("No connected Codex thread host found for hostId: "+t);let i=r==null?0:r.startsWith("${CURSOR_PREFIX}")?Number(r.slice(${CURSOR_PREFIX.length})):NaN;if(!Number.isSafeInteger(i)||i<0)throw Error("Invalid archived task cursor.");let codexLinuxArchiveManager=(0,L.V)(e,t),o=await Promise.all([codexLinuxArchiveManager.listArchivedThreads(),codexLinuxNativeArchiveOverlayValidated(codexLinuxArchiveManager,t)]),s=Array.from(new Map(o.flat().map(e=>[e.id,e])).values()).sort(${RECENCY_COMPARATOR}),c=s.slice(i,i+<LIMIT>),l=i+c.length;return{threads:c.map(r=>t0(e,t2(t,r))),nextCursor:l<s.length?"${CURSOR_PREFIX}"+l:null}}`;

// The current bundle inlines the archive-only adapter; its shared tO helper
// also serves active history, so only this adapter may be replaced.
const ID = "[\\w$]+";
const RSPACK_KNOWN_HOST_MUTATION_HEAD = new RegExp(
  `let (?<host>${ID})=(?<known>${ID})\\?\\?\\(await (?<resolve>${ID}\\.${ID})\\(\\{scope:e,preferredHostId:(?<preferred>${ID}),` +
  `requestOptions:\\{priority:"background",source:"tail_history",timeoutMs:15e3\\},threadId:(?<thread>${ID})\\}\\)\\)\\.hostId,` +
  `(?<threadId>${ID})=(?<normalize>${ID}\\.${ID})\\(\\k<thread>\\);return (?<archived>${ID})\\?\\(await (?<manager>${ID}\\.${ID})\\(e,\\k<host>\\)` +
  `\\.hydrateBackgroundThreads\\(\\[\\k<threadId>\\]\\),await (?:\\k<manager>\\(e,\\k<host>\\)\\.archiveConversation\\(\\k<threadId>,\\{useAppServerPins:(?<pins>${ID}\\.${ID}\\(\\)),source:"dynamic_tool"\\}\\)|(?<archHelper>${ID}\\.${ID})\\(e,\\{conversationId:\\k<threadId>,hostId:\\k<host>,source:"dynamic_tool"\\}\\)\\.archive\\(\\))\\):` +
  `await \\k<manager>\\(e,\\k<host>\\)\\.unarchiveConversation\\(\\k<threadId>,\\{useAppServerPins:(?<unarchivePins>${ID}\\.${ID}\\(\\))\\}\\)`, "gu");
const RSPACK_KNOWN_HOST_PATCHED_MUTATION_HEAD = new RegExp(
  `let codexLinuxArchiveHostId=(?<known>${ID})\\?\\?\\(await (?<resolve>${ID}\\.${ID})\\(\\{scope:e,preferredHostId:(?<preferred>${ID}),` +
  `requestOptions:\\{priority:"background",source:"tail_history",timeoutMs:15e3\\},threadId:(?<thread>${ID})\\}\\)\\)\\.hostId,` +
  `codexLinuxArchiveThreadId=(?<normalize>${ID}\\.${ID})\\(\\k<thread>\\),codexLinuxArchiveManager=(?<manager>${ID}\\.${ID})\\(e,codexLinuxArchiveHostId\\);` +
  `(?<archived>${ID})\\?\\(await codexLinuxArchiveManager\\.hydrateBackgroundThreads\\(\\[codexLinuxArchiveThreadId\\]\\),await (?:codexLinuxArchiveManager\\.archiveConversation\\(` +
  `codexLinuxArchiveThreadId,\\{useAppServerPins:(?<pins>${ID}\\.${ID}\\(\\)),source:"dynamic_tool"\\}\\)|(?<archHelper>${ID}\\.${ID})\\(e,\\{conversationId:codexLinuxArchiveThreadId,hostId:codexLinuxArchiveHostId,source:"dynamic_tool"\\}\\)\\.archive\\(\\))\\):` +
  `\\(await codexLinuxArchiveManager\\.unarchiveConversation\\(codexLinuxArchiveThreadId,\\{useAppServerPins:(?<unarchivePins>${ID}\\.${ID}\\(\\))\\}\\)`, "gu");

function knownHostMutationForms(g) {
  const resolve = `${g.known}??(await ${g.resolve}({scope:e,preferredHostId:${g.preferred},requestOptions:{priority:"background",source:"tail_history",timeoutMs:15e3},threadId:${g.thread}})).hostId`;
  const pins = g.pins ?? g.unarchivePins;
  const archiveCall = g.archHelper
    ? `await ${g.archHelper}(e,{conversationId:${g.threadId},hostId:${g.host},source:"dynamic_tool"}).archive()`
    : `await ${g.manager}(e,${g.host}).archiveConversation(${g.threadId},{useAppServerPins:${pins},source:"dynamic_tool"})`;
  const patchedArchiveCall = g.archHelper
    ? `await ${g.archHelper}(e,{conversationId:codexLinuxArchiveThreadId,hostId:codexLinuxArchiveHostId,source:"dynamic_tool"}).archive()`
    : `await codexLinuxArchiveManager.archiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:${pins},source:"dynamic_tool"})`;
  const mutation = `let ${g.host}=${resolve},${g.threadId}=${g.normalize}(${g.thread});return ${g.archived}?` +
    `(await ${g.manager}(e,${g.host}).hydrateBackgroundThreads([${g.threadId}]),${archiveCall}):` +
    `await ${g.manager}(e,${g.host}).unarchiveConversation(${g.threadId},{useAppServerPins:${pins}}),{threadId:${g.thread},archived:${g.archived}}`;
  const patchedMutation = `let codexLinuxArchiveHostId=${resolve},codexLinuxArchiveThreadId=${g.normalize}(${g.thread}),codexLinuxArchiveManager=${g.manager}(e,codexLinuxArchiveHostId);` +
    `${g.archived}?(await codexLinuxArchiveManager.hydrateBackgroundThreads([codexLinuxArchiveThreadId]),${patchedArchiveCall}):` +
    `(await codexLinuxArchiveManager.unarchiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:${pins}}),codexLinuxNativeArchiveOverlayDelete(codexLinuxArchiveHostId,codexLinuxArchiveThreadId));` +
    "let codexLinuxArchiveDeadline=Date.now()+5e3;for(;;){let codexLinuxArchivePresent=(await codexLinuxArchiveManager.listArchivedThreads()).some(e=>e?.id===codexLinuxArchiveThreadId||e?.threadId===codexLinuxArchiveThreadId||" +
    `e?.id===${g.thread}||e?.threadId===${g.thread});${g.archived}&&!codexLinuxArchivePresent&&(codexLinuxArchivePresent=(await codexLinuxNativeArchiveOverlayCapture(codexLinuxArchiveManager,codexLinuxArchiveHostId,codexLinuxArchiveThreadId))!=null);` +
    `if(codexLinuxArchivePresent===${g.archived})return{threadId:${g.thread},archived:${g.archived}};if(Date.now()>=codexLinuxArchiveDeadline)throw Error("Archive acknowledgement did not converge to the public archived task inventory.");await new Promise(e=>setTimeout(e,250))}`;
  return { mutation, patchedMutation, normalize: g.normalize };
}

// Returns the exact current and patched mutation text when the known-host
// shape is present exactly once in the given state, otherwise null.
function knownHostMutation(source, patched = false) {
  const heads = [...source.matchAll(patched ? RSPACK_KNOWN_HOST_PATCHED_MUTATION_HEAD : RSPACK_KNOWN_HOST_MUTATION_HEAD)];
  if (heads.length !== 1) return null;
  const forms = knownHostMutationForms({ host: "codexLinuxArchiveHostId", threadId: "codexLinuxArchiveThreadId", ...heads[0].groups });
  return count(source, patched ? forms.patchedMutation : forms.mutation) === 1 ? forms : null;
}

// The guard and the projection of the shared task listing function. The patch
// keeps both verbatim and moves the projection into the unarchived branch.
const LISTING_GUARD = /async function\(\{scope:e,hostId:t,cursor:r,limit:(?<limit>[\w$]+),archived:(?<archived>[\w$]+)\}\)\{if\(!(?<hosts>[\w$]+)\(e\)\.includes\(t\)\|\|null==e\.get\((?<host>[\w$]+\.[\w$]+),t\)\.client\)throw Error\(`No connected Codex thread host found for hostId: \$\{t\}`\);/u.source;
const LISTING_PROJECTION = String.raw`let (?<result>[\w$]+)=await (?<query>[\w$]+)\(e,t,\{archived:\k<archived>,cursor:r\?\?null,limit:\k<limit>\}\),(?<context>[\w$]+)=(?<contextRead>[\w$]+\.[\w$]+\(e\));return\{threads:\k<result>\.threads\.map\(r=>(?<project>[\w$]+)\(e,(?<normalize>[\w$]+)\(t,r\),\k<context>,\k<archived>\)\),nextCursor:\k<result>\.nextCursor\}`;
const LISTING_PROJECTION_META = String.raw`let (?<result>[\w$]+)=await (?<query>[\w$]+)\(e,t,\{archived:\k<archived>,cursor:r\?\?null,limit:\k<limit>\}\),(?<items>[\w$]+)=\k<result>\.threads\.map\((?<itemVar>[\w$]+)=>(?<normalize>[\w$]+)\(t,\k<itemVar>\)\),(?<meta>[\w$]+)=await (?<metaRead>[\w$]+(?:\.[\w$]+)?)\(e,\k<items>\);return\{threads:\k<items>\.map\((?<projVar>[\w$]+)=>(?<project>[\w$]+)\(e,\k<projVar>,\k<meta>,\k<archived>\)\),nextCursor:\k<result>\.nextCursor\}`;
const CURRENT_LISTING = new RegExp(`(?<guard>${LISTING_GUARD})(?<projection>${LISTING_PROJECTION})\\}`, "gu");
const PATCHED_LISTING = new RegExp(
  `(?<guard>${LISTING_GUARD})if\\(!\\k<archived>\\)\\{(?<projection>${LISTING_PROJECTION})\\}`, "gu");
const CURRENT_LISTING_META = new RegExp(`(?<guard>${LISTING_GUARD})(?<projection>${LISTING_PROJECTION_META})\\}`, "gu");
const PATCHED_LISTING_META = new RegExp(
  `(?<guard>${LISTING_GUARD})if\\(!\\k<archived>\\)\\{(?<projection>${LISTING_PROJECTION_META})\\}`, "gu");

// Every injected binding is prefixed: an unprefixed one could shadow a minified
// name the guard or projection reads and put it in its temporal dead zone.
function patchedArchiveListing({ guard, projection, archived, limit, contextRead, metaRead, project, normalize }, manager) {
  const tail = metaRead
    ? `codexLinuxArchiveNormalized=codexLinuxArchivePage.map(r=>${normalize}(t,r)),` +
      `codexLinuxArchiveProjectionContext=await ${metaRead}(e,codexLinuxArchiveNormalized);` +
      `return{threads:codexLinuxArchiveNormalized.map(r=>${project}(e,r,codexLinuxArchiveProjectionContext,${archived})),` +
      `nextCursor:codexLinuxArchiveNextOffset<codexLinuxArchiveTasks.length?"${CURSOR_PREFIX}"+codexLinuxArchiveNextOffset:null}}`
    : `codexLinuxArchiveProjectionContext=${contextRead};` +
      `return{threads:codexLinuxArchivePage.map(r=>${project}(e,${normalize}(t,r),codexLinuxArchiveProjectionContext,${archived})),` +
      `nextCursor:codexLinuxArchiveNextOffset<codexLinuxArchiveTasks.length?"${CURSOR_PREFIX}"+codexLinuxArchiveNextOffset:null}}`;
  return `${guard}if(!${archived}){${projection}}` +
    `let codexLinuxArchiveOffset=r==null?0:r.startsWith("${CURSOR_PREFIX}")?Number(r.slice(${CURSOR_PREFIX.length})):NaN;` +
    `if(!Number.isSafeInteger(codexLinuxArchiveOffset)||codexLinuxArchiveOffset<0)throw Error("Invalid archived task cursor.");` +
    `let codexLinuxArchiveManager=${manager}(e,t),` +
    `codexLinuxArchivePages=await Promise.all([codexLinuxArchiveManager.listArchivedThreads(),codexLinuxNativeArchiveOverlayValidated(codexLinuxArchiveManager,t)]),` +
    `codexLinuxArchiveTasks=Array.from(new Map(codexLinuxArchivePages.flat().map(e=>[e.id,e])).values()).sort(${RECENCY_COMPARATOR}),` +
    `codexLinuxArchivePage=codexLinuxArchiveTasks.slice(codexLinuxArchiveOffset,codexLinuxArchiveOffset+${limit}),` +
    `codexLinuxArchiveNextOffset=codexLinuxArchiveOffset+codexLinuxArchivePage.length,` +
    tail;
}

function inlineArchiveContracts(source, patched = false) {
  const feature = SPLIT_FEATURE;
  const legacyMatches = [...source.matchAll(patched ? PATCHED_LISTING : CURRENT_LISTING)];
  const metaMatches = [...source.matchAll(patched ? PATCHED_LISTING_META : CURRENT_LISTING_META)];
  const combined = [...legacyMatches, ...metaMatches];
  if (combined.length !== 1) throw chunkSupport.nativeChunkError(feature, "active history owner is missing or ambiguous");
  const list = combined[0];
  const query = chunkSupport.uniqueMatch(source, /async function (?<name>[\w$]+)\(e,t,\{archived:r,cursor:(?<cursor>[\w$]+),limit:(?<limit>[\w$]+)\}\)\{let (?<list>[\w$]+)=\[\],(?<cursorVar>[\w$]+)=\k<cursor>;for\(;\k<list>\.length<\k<limit>;\)\{let (?<response>[\w$]+)=await (?<manager>[\w$]+\.[\w$]+)\(e,t\)\.sendRequest\("thread\/list",\{archived:r,cursor:\k<cursorVar>,limit:\k<limit>-\k<list>\.length,modelProviders:null,sortKey:"updated_at",useStateDbOnly:!0\},\{priority:"background",source:"thread_list"\}\);if\(\k<list>\.push\(\.\.\.\k<response>\.data\.filter\([\w$]+\.[\w$]+\)\),null==\(\k<cursorVar>=\k<response>\.nextCursor\)\)break\}return\{threads:\k<list>,nextCursor:\k<cursorVar>\}\}/gu, "history query owner", feature);
  if (list.groups.query !== query.groups.name) throw chunkSupport.nativeChunkError(feature, "active history query binding changed");
  const patchedListing = patchedArchiveListing(list.groups, query.groups.manager);
  return { listing: `${list.groups.guard}${list.groups.projection}}`, patchedListing,
    listOwner: list[0], threadList: query[0] };
}

function rspackStoreAccessors({ storeId, readKey, writeKey }, requireName) {
  return `function codexLinuxArchiveStoreGet(key,fallback){return ${requireName}("${storeId}").${readKey}(key,fallback)}\n` +
    `function codexLinuxArchiveStoreSet(key,value){return ${requireName}("${storeId}").${writeKey}(key,value)}\n`;
}

function rspackRuntime(store, requireName, threadIdHelper) {
  return rspackStoreAccessors(store, requireName) +
    `function codexLinuxArchiveThreadId(value){return(0,${threadIdHelper})(value)}\n` +
    CURRENT_RUNTIME_SOURCE;
}

function rspackManagerListAnchor(source) {
  const matches = [...source.matchAll(RSPACK_MANAGER_LIST_ANCHOR)];
  return matches.length === 1 ? matches[0][0] : null;
}

function rspackArchiveState(chunks) {
  const markers = [chunks.initial, chunks.execution].map(({ source }) => count(source, MARKER));
  const aliased = CURRENT_SHARED_IMPORTS.every(([, alias]) =>
    count(chunks.execution.source, `function ${alias}(`) === 1);
  const oldCurrent = count(chunks.initial.source, RSPACK_ARCHIVE_MUTATION) === 1 &&
    count(chunks.execution.source, RSPACK_ARCHIVED_TOOL_ANCHOR) === 1;
  let contract;
  try { contract = inlineArchiveContracts(chunks.execution.source); } catch { /* A changed owner is drifted. */ }
  const knownHost = knownHostMutation(chunks.initial.source);
  const inlineCurrent = contract != null && knownHost != null &&
    count(chunks.execution.source, contract.listing) === 1 &&
    count(chunks.execution.source, contract.listOwner) === 1 &&
    count(chunks.execution.source, contract.threadList) === 1;
  const managerList = rspackManagerListAnchor(chunks.initial.source);
  if (markers.every((value) => value === 0) && managerList != null &&
      Number(oldCurrent) + Number(inlineCurrent) === 1) return "current";
  const oldPatched = count(chunks.initial.source, RSPACK_PATCHED_ARCHIVE_MUTATION) === 1 &&
    count(chunks.execution.source, RSPACK_ARCHIVED_TOOL) === 1;
  // Regenerate the whole listing from the bindings in place, so a damaged or
  // superseded archived branch is drift and never mistaken for this patch.
  const patchedMutation = knownHostMutation(chunks.initial.source, true)?.patchedMutation;
  let patchedListing;
  try { patchedListing = inlineArchiveContracts(chunks.execution.source, true).patchedListing; } catch { /* Not this patch. */ }
  const inlinePatched = patchedMutation != null && patchedListing != null &&
    count(chunks.execution.source, patchedListing) === 1;
  let store;
  try { store = chunkSupport.rspackPersistenceOwners(chunks.persistence?.source ?? chunks.initial.source, SPLIT_FEATURE); }
  catch { /* A changed store is drifted. */ }
  const storesBound = store != null && (inlinePatched || oldPatched) && [
    [chunks.initial.source, inlinePatched ? patchedMutation : RSPACK_PATCHED_ARCHIVE_MUTATION],
    [chunks.execution.source, inlinePatched ? patchedListing : RSPACK_ARCHIVED_TOOL],
  ].every(([source, anchor]) => {
    const { runtime } = chunkSupport.rspackModuleAtAnchor(source, anchor, SPLIT_FEATURE);
    return rspackStoreAccessors(store, runtime).trimEnd().split("\n").every((line) => count(source, line) === 1);
  });
  if (markers[0] === 2 && markers[1] === 1 &&
      count(chunks.initial.source, `${RSPACK_PATCHED_MANAGER_LIST}/*${MARKER}*/`) === 1 &&
      Number(oldPatched) + Number(inlinePatched) === 1 &&
      aliased && storesBound) return "patched";
  return "drifted";
}

function splitPatchState(source, patches, patched) {
  return patches.every(([before, after]) => patched
    ? count(source, after) === 1 && count(source, before) === (after.includes(before) ? 1 : 0)
    : count(source, before) === 1 && count(source, after) === 0);
}

function splitArchiveState(chunks) {
  const markers = [chunks.initial, chunks.shared, chunks.execution].map(({ source }) => count(source, MARKER));
  const groups = [
    [chunks.initial.source, CURRENT_SHARED_PATCHES],
    [chunks.execution.source, CURRENT_EXECUTION_PATCHES],
    [chunks.initial.source, CURRENT_INITIAL_PATCHES],
  ];
  const aliased = (source) => CURRENT_SHARED_IMPORTS.every(([exportName, alias]) =>
    count(source, `${exportName} as ${alias}}`) + count(source, `${exportName} as ${alias},`) === 1);
  if (markers.every((value) => value === 0) &&
      groups.every(([source, patches]) => splitPatchState(source, patches, false))) return "current";
  if (markers[0] === 2 && markers[1] === 0 && markers[2] === 1 &&
      groups.every(([source, patches]) => splitPatchState(source, patches, true)) &&
      aliased(chunks.execution.source)) return "patched";
  return "drifted";
}

function buildRspackArchivePatch(chunks) {
  const state = rspackArchiveState(chunks);
  if (state === "patched") return null;
  if (state !== "current") throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "partial, duplicated or drifted Rspack patch state");

  const store = chunkSupport.rspackPersistenceOwners(chunks.persistence?.source ?? chunks.initial.source, SPLIT_FEATURE);
  const knownHost = knownHostMutation(chunks.initial.source);
  const inline = knownHost != null;
  const contract = inline ? inlineArchiveContracts(chunks.execution.source) : null;
  const mutation = knownHost?.mutation ?? RSPACK_ARCHIVE_MUTATION;
  const patchedMutation = knownHost?.patchedMutation ?? RSPACK_PATCHED_ARCHIVE_MUTATION;
  const listing = inline ? contract.listing : RSPACK_ARCHIVED_TOOL_ANCHOR;
  const patchedListing = inline ? contract.patchedListing : RSPACK_ARCHIVED_TOOL;
  const managerList = rspackManagerListAnchor(chunks.initial.source);
  if (managerList == null) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archived manager listing is missing or ambiguous");
  }
  const mutationOwner = chunkSupport.rspackModuleAtAnchor(chunks.initial.source, mutation, SPLIT_FEATURE);
  const mutationModules = rspackModules(chunks.initial.source).filter((module) => module.id === mutationOwner.id);
  if (mutationModules.length !== 1) throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archived mutation module is missing or ambiguous");
  const mutationModule = mutationModules[0].body;
  chunkSupport.rspackModuleAtAnchor(chunks.initial.source, managerList, SPLIT_FEATURE);
  const owner = chunkSupport.rspackModuleAtAnchor(chunks.execution.source, listing, SPLIT_FEATURE);
  let threadIdHelper = "a.JXB";
  if (inline) {
    const listOwner = chunkSupport.rspackModuleAtAnchor(chunks.execution.source, contract.listOwner, SPLIT_FEATURE);
    const threadListOwner = chunkSupport.rspackModuleAtAnchor(chunks.execution.source, contract.threadList, SPLIT_FEATURE);
    const ownerModules = rspackModules(chunks.execution.source).filter((module) => module.id === owner.id);
    if (ownerModules.length !== 1) throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archived history module is missing or ambiguous");
    const module = ownerModules[0].body;
    threadIdHelper = chunkSupport.rspackThreadIdHelper(module, owner.runtime, SPLIT_FEATURE);
    if (listOwner.id !== owner.id || threadListOwner.id !== owner.id) {
      throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archived history helpers have different owners or bindings");
    }
  }

  let initial = chunkSupport.addRspackModulePreamble(
    chunks.initial.source,
    mutation,
    rspackRuntime(store, mutationOwner.runtime, inline
      ? chunkSupport.requireRspackBinding(mutationModule, mutationOwner.runtime, knownHost.normalize, SPLIT_FEATURE)
      : "r.JXB"),
    SPLIT_FEATURE,
  );
  initial = chunkSupport.replaceUnique(initial, [
    [managerList, `${managerList}${RSPACK_PATCHED_MANAGER_LIST}/*${MARKER}*/`],
    [mutation, patchedMutation],
  ], "Rspack app-server archive", SPLIT_FEATURE);

  let execution = chunkSupport.addRspackModulePreamble(
    chunks.execution.source,
    listing,
    rspackRuntime(store, owner.runtime, threadIdHelper),
    SPLIT_FEATURE,
  );
  execution = chunkSupport.replaceUnique(
    execution,
    [[listing, patchedListing]],
    "Rspack archived task listing",
    SPLIT_FEATURE,
  );

  const readback = {
    ...chunks,
    initial: { ...chunks.initial, source: initial },
    execution: { ...chunks.execution, source: execution },
  };
  if (rspackArchiveState(readback) !== "patched") {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "patched Rspack chunks failed readback");
  }
  return new Map([[chunks.initial.name, initial], [chunks.execution.name, execution]]);
}

// Builds all three patched sources without writing them.
function buildSplitArchivePatch(chunks) {
  if (chunks.layout === "rspack") return buildRspackArchivePatch(chunks);
  const state = splitArchiveState(chunks);
  if (state === "patched") return null;
  if (state !== "current") throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "partial, duplicated or drifted patch state");
  const initialSource = chunks.initial.source;
  if (chunkSupport.exportedLocal(chunks.initial, "R7n", SPLIT_FEATURE) !== "vv" ||
      chunkSupport.exportedLocal(chunks.initial, "J7n", SPLIT_FEATURE) !== "yv" ||
      count(initialSource, "uSt as Ws}") + count(initialSource, "uSt as Ws,") !== 1) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "initial persisted-store or thread-id binding changed");
  }
  const mutation = initialSource.indexOf(CURRENT_ARCHIVE_MUTATION);
  if (initialSource.lastIndexOf("async function ", mutation) !== initialSource.indexOf(CURRENT_MUTATION_FUNCTION)) {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archive mutation tail is not owned by its mutation function");
  }
  const shared = chunks.shared.source;
  const initial = chunkSupport.replaceUnique(initialSource,
    [...CURRENT_SHARED_PATCHES, ...CURRENT_INITIAL_PATCHES], "app-initial", SPLIT_FEATURE);
  let execution = chunks.execution.source;
  for (const role of ["initial", "shared"]) {
    execution = chunkSupport.addImportAliases(execution, chunks[role], CURRENT_SHARED_IMPORTS
      .filter((entry) => entry[2] === role).map(([name, alias]) => [name, alias]), SPLIT_FEATURE);
  }
  execution = chunkSupport.replaceUnique(execution, CURRENT_EXECUTION_PATCHES, "execution", SPLIT_FEATURE);
  const readback = {
    initial: { ...chunks.initial, source: initial },
    shared: { ...chunks.shared, source: shared },
    execution: { ...chunks.execution, source: execution },
  };
  if (splitArchiveState(readback) !== "patched") {
    throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "patched chunks failed readback");
  }
  return new Map([[chunks.initial.name, initial], [chunks.shared.name, shared], [chunks.execution.name, execution]]);
}

// Extracted-app entry point for the signed split and Rspack layouts.
function patchNativeArchiveConvergenceAssets(extractedDir) {
  let chunks;
  let patched;
  try {
    chunks = chunkSupport.readNativeChunks(extractedDir, SPLIT_FEATURE);
    patched = buildSplitArchivePatch(chunks);
  } catch (error) {
    recordStrategy("native-archive-convergence", "none");
    throw error;
  }
  if (patched == null) {
    // The split-chunk state function re-derived the patched layout, so this is
    // the patcher's own output rather than upstream drift.
    recordStrategy("native-archive-convergence", "already-applied");
    return { matched: 3, changed: 0 };
  }
  const targets = chunks.layout === "rspack"
    ? [chunks.initial, chunks.execution]
    : [chunks.initial, chunks.shared, chunks.execution];
  const written = chunkSupport.commitNativeChunks(targets, patched, SPLIT_FEATURE);
  recordStrategy("native-archive-convergence", "upstream");
  return { matched: 3, changed: written.length, assets: written };
}

module.exports = {
  CURRENT_ARCHIVED_TOOL,
  CURRENT_ARCHIVE_MUTATION,
  MARKER,
  buildSplitArchivePatch,
  patchNativeArchiveConvergenceAssets,
};
