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
const RSPACK_INLINE_ARCHIVED_TOOL_ANCHOR =
  "async function({scope:e,hostId:t,cursor:r,limit:<LIMIT>}){return tO({scope:e,hostId:t,cursor:r,limit:<LIMIT>,archived:!0})}";
const RSPACK_INLINE_ARCHIVED_TOOL =
  `async function({scope:e,hostId:t,cursor:r,limit:<LIMIT>}){if(!tk(e).includes(t)||null==e.get(tc.M4,t).client)throw Error("No connected Codex thread host found for hostId: "+t);let i=r==null?0:r.startsWith("${CURSOR_PREFIX}")?Number(r.slice(${CURSOR_PREFIX.length})):NaN;if(!Number.isSafeInteger(i)||i<0)throw Error("Invalid archived task cursor.");let codexLinuxArchiveManager=(0,L.V)(e,t),o=await Promise.all([codexLinuxArchiveManager.listArchivedThreads(),codexLinuxNativeArchiveOverlayValidated(codexLinuxArchiveManager,t)]),s=Array.from(new Map(o.flat().map(e=>[e.id,e])).values()).sort(${RECENCY_COMPARATOR}),c=s.slice(i,i+<LIMIT>),l=i+c.length;return{threads:c.map(r=>tR(e,tD(t,r))),nextCursor:l<s.length?"${CURSOR_PREFIX}"+l:null}}`;
const RSPACK_INLINE_ARCHIVE_MUTATION =
  'let{hostId:o}=await (0,v.l)({scope:e,preferredHostId:n,requestOptions:{priority:"background",source:"tail_history",timeoutMs:15e3},threadId:i}),l=(0,r.JXB)(i);return t?(await (0,s.V)(e,o).hydrateBackgroundThreads([l]),await (0,s.V)(e,o).archiveConversation(l,{useAppServerPins:e.get(m.XF),source:"dynamic_tool"})):await (0,s.V)(e,o).unarchiveConversation(l,{useAppServerPins:e.get(m.XF)}),{threadId:i,archived:t}';
const RSPACK_INLINE_PATCHED_ARCHIVE_MUTATION =
  'let{hostId:codexLinuxArchiveHostId}=await (0,v.l)({scope:e,preferredHostId:n,requestOptions:{priority:"background",source:"tail_history",timeoutMs:15e3},threadId:i}),codexLinuxArchiveThreadId=(0,r.JXB)(i),codexLinuxArchiveManager=(0,s.V)(e,codexLinuxArchiveHostId);t?(await codexLinuxArchiveManager.hydrateBackgroundThreads([codexLinuxArchiveThreadId]),await codexLinuxArchiveManager.archiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:e.get(m.XF),source:"dynamic_tool"})):(await codexLinuxArchiveManager.unarchiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:e.get(m.XF)}),codexLinuxNativeArchiveOverlayDelete(codexLinuxArchiveHostId,codexLinuxArchiveThreadId));let codexLinuxArchiveDeadline=Date.now()+5e3;for(;;){let codexLinuxArchivePresent=(await codexLinuxArchiveManager.listArchivedThreads()).some(e=>e?.id===codexLinuxArchiveThreadId||e?.threadId===codexLinuxArchiveThreadId||e?.id===i||e?.threadId===i);t&&!codexLinuxArchivePresent&&(codexLinuxArchivePresent=(await codexLinuxNativeArchiveOverlayCapture(codexLinuxArchiveManager,codexLinuxArchiveHostId,codexLinuxArchiveThreadId))!=null);if(codexLinuxArchivePresent===t)return{threadId:i,archived:t};if(Date.now()>=codexLinuxArchiveDeadline)throw Error("Archive acknowledgement did not converge to the public archived task inventory.");await new Promise(e=>setTimeout(e,250))}';
// Official 26.1204 resolves the archive host from an optional known host id and
// lets the minifier pick every binding, so the mutation is matched by shape and
// both the current and the patched text are rebuilt from the captured names.
const ID = "[\\w$]+";
const RSPACK_KNOWN_HOST_MUTATION_HEAD = new RegExp(
  `let (?<host>${ID})=(?<known>${ID})\\?\\?\\(await \\(0,(?<resolve>${ID}\\.${ID})\\)\\(\\{scope:e,preferredHostId:(?<preferred>${ID}),` +
  `requestOptions:\\{priority:"background",source:"tail_history",timeoutMs:15e3\\},threadId:(?<thread>${ID})\\}\\)\\)\\.hostId,` +
  `(?<threadId>${ID})=\\(0,(?<normalize>${ID}\\.${ID})\\)\\(\\k<thread>\\);return (?<archived>${ID})\\?\\(await \\(0,(?<manager>${ID}\\.${ID})\\)\\(e,\\k<host>\\)` +
  `\\.hydrateBackgroundThreads\\(\\[\\k<threadId>\\]\\),await \\(0,\\k<manager>\\)\\(e,\\k<host>\\)\\.archiveConversation\\(\\k<threadId>,\\{useAppServerPins:e\\.get\\((?<pins>${ID}\\.${ID})\\),source:"dynamic_tool"\\}\\)\\)`, "gu");
const RSPACK_KNOWN_HOST_PATCHED_MUTATION_HEAD = new RegExp(
  `let codexLinuxArchiveHostId=(?<known>${ID})\\?\\?\\(await \\(0,(?<resolve>${ID}\\.${ID})\\)\\(\\{scope:e,preferredHostId:(?<preferred>${ID}),` +
  `requestOptions:\\{priority:"background",source:"tail_history",timeoutMs:15e3\\},threadId:(?<thread>${ID})\\}\\)\\)\\.hostId,` +
  `codexLinuxArchiveThreadId=\\(0,(?<normalize>${ID}\\.${ID})\\)\\(\\k<thread>\\),codexLinuxArchiveManager=\\(0,(?<manager>${ID}\\.${ID})\\)\\(e,codexLinuxArchiveHostId\\);` +
  `(?<archived>${ID})\\?\\(await codexLinuxArchiveManager\\.hydrateBackgroundThreads\\(\\[codexLinuxArchiveThreadId\\]\\),await codexLinuxArchiveManager\\.archiveConversation\\(` +
  `codexLinuxArchiveThreadId,\\{useAppServerPins:e\\.get\\((?<pins>${ID}\\.${ID})\\),source:"dynamic_tool"\\}\\)\\)`, "gu");

function knownHostMutationForms(g) {
  const resolve = `${g.known}??(await (0,${g.resolve})({scope:e,preferredHostId:${g.preferred},requestOptions:{priority:"background",source:"tail_history",timeoutMs:15e3},threadId:${g.thread}})).hostId`;
  const mutation = `let ${g.host}=${resolve},${g.threadId}=(0,${g.normalize})(${g.thread});return ${g.archived}?` +
    `(await (0,${g.manager})(e,${g.host}).hydrateBackgroundThreads([${g.threadId}]),await (0,${g.manager})(e,${g.host}).archiveConversation(${g.threadId},{useAppServerPins:e.get(${g.pins}),source:"dynamic_tool"})):` +
    `await (0,${g.manager})(e,${g.host}).unarchiveConversation(${g.threadId},{useAppServerPins:e.get(${g.pins})}),{threadId:${g.thread},archived:${g.archived}}`;
  const patchedMutation = `let codexLinuxArchiveHostId=${resolve},codexLinuxArchiveThreadId=(0,${g.normalize})(${g.thread}),codexLinuxArchiveManager=(0,${g.manager})(e,codexLinuxArchiveHostId);` +
    `${g.archived}?(await codexLinuxArchiveManager.hydrateBackgroundThreads([codexLinuxArchiveThreadId]),await codexLinuxArchiveManager.archiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:e.get(${g.pins}),source:"dynamic_tool"})):` +
    `(await codexLinuxArchiveManager.unarchiveConversation(codexLinuxArchiveThreadId,{useAppServerPins:e.get(${g.pins})}),codexLinuxNativeArchiveOverlayDelete(codexLinuxArchiveHostId,codexLinuxArchiveThreadId));` +
    "let codexLinuxArchiveDeadline=Date.now()+5e3;for(;;){let codexLinuxArchivePresent=(await codexLinuxArchiveManager.listArchivedThreads()).some(e=>e?.id===codexLinuxArchiveThreadId||e?.threadId===codexLinuxArchiveThreadId||" +
    `e?.id===${g.thread}||e?.threadId===${g.thread});${g.archived}&&!codexLinuxArchivePresent&&(codexLinuxArchivePresent=(await codexLinuxNativeArchiveOverlayCapture(codexLinuxArchiveManager,codexLinuxArchiveHostId,codexLinuxArchiveThreadId))!=null);` +
    `if(codexLinuxArchivePresent===${g.archived})return{threadId:${g.thread},archived:${g.archived}};if(Date.now()>=codexLinuxArchiveDeadline)throw Error("Archive acknowledgement did not converge to the public archived task inventory.");await new Promise(e=>setTimeout(e,250))}`;
  return { mutation, patchedMutation };
}

// Returns the exact current and patched mutation text when the known-host
// shape is present exactly once in the given state, otherwise null.
function knownHostMutation(source, patched = false) {
  const heads = [...source.matchAll(patched ? RSPACK_KNOWN_HOST_PATCHED_MUTATION_HEAD : RSPACK_KNOWN_HOST_MUTATION_HEAD)];
  if (heads.length !== 1) return null;
  const forms = knownHostMutationForms({ host: "codexLinuxArchiveHostId", threadId: "codexLinuxArchiveThreadId", ...heads[0].groups });
  return count(source, patched ? forms.patchedMutation : forms.mutation) === 1 ? forms : null;
}

function inlineArchiveContracts(source) {
  const feature = SPLIT_FEATURE;
  const list = chunkSupport.uniqueMatch(source, /async function\(\{scope:e,hostId:t,cursor:r,limit:(?<limit>[\w$]+),archived:(?<archived>[\w$]+)\}\)\{if\(!(?<hosts>[\w$]+)\(e\)\.includes\(t\)\|\|null==e\.get\((?<host>[\w$]+)\.M4,t\)\.client\)throw Error\(`No connected Codex thread host found for hostId: \$\{t\}`\);let (?<result>[\w$]+)=await (?<query>[\w$]+)\(e,t,\{archived:\k<archived>,cursor:r\?\?null,limit:\k<limit>\}\);return\{threads:\k<result>\.threads\.map\(r=>(?<project>[\w$]+)\(e,(?<normalize>[\w$]+)\(t,r\),\k<archived>\)\),nextCursor:\k<result>\.nextCursor\}\}/gu, "active history owner", feature);
  const query = chunkSupport.uniqueMatch(source, /async function (?<name>[\w$]+)\(e,t,\{archived:r,cursor:(?<cursor>[\w$]+),limit:(?<limit>[\w$]+)\}\)\{let (?<list>[\w$]+)=\[\],(?<cursorVar>[\w$]+)=\k<cursor>;for\(;\k<list>\.length<\k<limit>;\)\{let (?<response>[\w$]+)=await \(0,(?<manager>[\w$]+)\.V\)\(e,t\)\.sendRequest\("thread\/list",\{archived:r,cursor:\k<cursorVar>,limit:\k<limit>-\k<list>\.length,modelProviders:null,sortKey:"updated_at",useStateDbOnly:!0\},\{priority:"background",source:"thread_list"\}\);if\(\k<list>\.push\(\.\.\.\k<response>\.data\.filter\([\w$]+\.l\)\),null==\(\k<cursorVar>=\k<response>\.nextCursor\)\)break\}return\{threads:\k<list>,nextCursor:\k<cursorVar>\}\}/gu, "history query owner", feature);
  if (list.groups.query !== query.groups.name) throw chunkSupport.nativeChunkError(feature, "active history query binding changed");
  const aliases = { tk: list.groups.hosts, tc: list.groups.host,
    tR: list.groups.project, tD: list.groups.normalize, L: query.groups.manager };
  const bind = value => value.replace(/(?<![\w$])[\w$]+(?![\w$])/gu, name => aliases[name] ?? name);
  const bindLimit = value => value.replaceAll("<LIMIT>", list.groups.limit);
  const listing = list[0];
  const guardEnd = listing.indexOf(");let ") + 2;
  if (guardEnd < 2) throw chunkSupport.nativeChunkError(feature, "active history owner is missing or ambiguous");
  const activeTail = listing.slice(guardEnd);
  const patchedListing =
    listing.slice(0, guardEnd) +
    `if(!${list.groups.archived}){${activeTail.slice(0, -1)}}` +
    `let i=r==null?0:r.startsWith("${CURSOR_PREFIX}")?Number(r.slice(${CURSOR_PREFIX.length})):NaN;` +
    `if(!Number.isSafeInteger(i)||i<0)throw Error("Invalid archived task cursor.");` +
    `let codexLinuxArchiveManager=(0,${query.groups.manager}.V)(e,t),` +
    `o=await Promise.all([codexLinuxArchiveManager.listArchivedThreads(),codexLinuxNativeArchiveOverlayValidated(codexLinuxArchiveManager,t)]),` +
    `s=Array.from(new Map(o.flat().map(e=>[e.id,e])).values()).sort(${RECENCY_COMPARATOR}),` +
    `c=s.slice(i,i+${list.groups.limit}),l=i+c.length;` +
    `return{threads:c.map(r=>${list.groups.project}(e,${list.groups.normalize}(t,r),${list.groups.archived})),nextCursor:l<s.length?"${CURSOR_PREFIX}"+l:null}}`;
  return { listing, patchedListing,
    listOwner: list[0], threadList: query[0] };
}

function rspackInitialRuntime(storeId, requireName = "n", threadIdModule = "r") {
  return `function codexLinuxArchiveStoreGet(key,fallback){return ${requireName}("${storeId}").TB(key,fallback)}\n` +
    `function codexLinuxArchiveStoreSet(key,value){return ${requireName}("${storeId}").jx(key,value)}\n` +
    `function codexLinuxArchiveThreadId(value){return(0,${threadIdModule}.JXB)(value)}\n` +
    CURRENT_RUNTIME_SOURCE;
}

function rspackExecutionRuntime(storeId, threadIdModule = "a", requireName = "r") {
  return `function codexLinuxArchiveStoreGet(key,fallback){return ${requireName}("${storeId}").TB(key,fallback)}\n` +
    `function codexLinuxArchiveStoreSet(key,value){return ${requireName}("${storeId}").jx(key,value)}\n` +
    `function codexLinuxArchiveThreadId(value){return(0,${threadIdModule}.JXB)(value)}\n` +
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
  const inlineCurrent = contract != null &&
    Number(count(chunks.initial.source, RSPACK_INLINE_ARCHIVE_MUTATION) === 1) + Number(knownHost != null) === 1 &&
    count(chunks.execution.source, contract.listing) === 1 &&
    count(chunks.execution.source, contract.listOwner) === 1 &&
    count(chunks.execution.source, contract.threadList) === 1;
  const managerList = rspackManagerListAnchor(chunks.initial.source);
  if (markers.every((value) => value === 0) && managerList != null &&
      Number(oldCurrent) + Number(inlineCurrent) === 1) return "current";
  const oldPatched = count(chunks.initial.source, RSPACK_PATCHED_ARCHIVE_MUTATION) === 1 &&
    count(chunks.execution.source, RSPACK_ARCHIVED_TOOL) === 1;
  const inlinePatched =
    Number(count(chunks.initial.source, RSPACK_INLINE_PATCHED_ARCHIVE_MUTATION) === 1) +
      Number(knownHostMutation(chunks.initial.source, true) != null) === 1 &&
    count(chunks.execution.source, "codexLinuxNativeArchiveOverlayValidated") >= 1 &&
    count(chunks.execution.source, CURSOR_PREFIX) >= 1;
  let storeId;
  try { ({ storeId } = chunkSupport.rspackPersistenceOwners(chunks.persistence?.source ?? chunks.initial.source, SPLIT_FEATURE)); }
  catch { /* A changed store is drifted. */ }
  const storesBound = storeId != null && [
    [chunks.initial.source, "n"], [chunks.execution.source, "r"],
  ].every(([source, runtime]) =>
    count(source, `function codexLinuxArchiveStoreGet(key,fallback){return ${runtime}("${storeId}").TB(key,fallback)}`) === 1 &&
    count(source, `function codexLinuxArchiveStoreSet(key,value){return ${runtime}("${storeId}").jx(key,value)}`) === 1);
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

  const { storeId } = chunkSupport.rspackPersistenceOwners(chunks.persistence?.source ?? chunks.initial.source, SPLIT_FEATURE);
  const knownHost = knownHostMutation(chunks.initial.source);
  const inline = knownHost != null || count(chunks.initial.source, RSPACK_INLINE_ARCHIVE_MUTATION) === 1;
  const contract = inline ? inlineArchiveContracts(chunks.execution.source) : null;
  const mutation = knownHost?.mutation ?? (inline ? RSPACK_INLINE_ARCHIVE_MUTATION : RSPACK_ARCHIVE_MUTATION);
  const patchedMutation = knownHost?.patchedMutation ?? (inline ? RSPACK_INLINE_PATCHED_ARCHIVE_MUTATION : RSPACK_PATCHED_ARCHIVE_MUTATION);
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
  let threadIdModule = "a";
  if (inline) {
    const listOwner = chunkSupport.rspackModuleAtAnchor(chunks.execution.source, contract.listOwner, SPLIT_FEATURE);
    const threadListOwner = chunkSupport.rspackModuleAtAnchor(chunks.execution.source, contract.threadList, SPLIT_FEATURE);
    const ownerModules = rspackModules(chunks.execution.source).filter((module) => module.id === owner.id);
    if (ownerModules.length !== 1) throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archived history module is missing or ambiguous");
    const module = ownerModules[0].body;
    threadIdModule = chunkSupport.rspackThreadIdAlias(module, owner.runtime, SPLIT_FEATURE);
    if (listOwner.id !== owner.id || threadListOwner.id !== owner.id) {
      throw chunkSupport.nativeChunkError(SPLIT_FEATURE, "archived history helpers have different owners or bindings");
    }
  }

  let initial = chunkSupport.addRspackModulePreamble(
    chunks.initial.source,
    mutation,
    rspackInitialRuntime(storeId, mutationOwner.runtime,
      chunkSupport.rspackThreadIdAlias(mutationModule, mutationOwner.runtime, SPLIT_FEATURE)),
    SPLIT_FEATURE,
  );
  initial = chunkSupport.replaceUnique(initial, [
    [managerList, `${managerList}${RSPACK_PATCHED_MANAGER_LIST}/*${MARKER}*/`],
    [mutation, patchedMutation],
  ], "Rspack app-server archive", SPLIT_FEATURE);

  let execution = chunkSupport.addRspackModulePreamble(
    chunks.execution.source,
    listing,
    rspackExecutionRuntime(storeId, threadIdModule),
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
