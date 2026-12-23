"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const {
  TERMINAL_BINDING_METHOD, TERMINAL_INPUT_MAX_BYTES, TERMINAL_LIST_METHOD, TERMINAL_WRITE_METHOD, patchTerminalHost, terminalInputBytes,
} = require("./host-terminal.js");

const fs = require("node:fs");
const path = require("node:path");

const PATCH_MARKER = "codexLinuxMultiTerminalTools";
const TERMINAL_SNAPSHOT_CAPACITY = 131072;
const DEFAULT_TERMINAL_READ_CHARS = 16000;

const readTerminalToolPattern =
  /(?<toolNameVar>[A-Za-z_$][\w$]*)=`read_thread_terminal`,(?<toolDefinitionVar>[A-Za-z_$][\w$]*)=\{name:\k<toolNameVar>,description:`Read the current app terminal output[^`]*`,inputSchema:\{type:`object`,properties:\{\},additionalProperties:!1\}\}/g;

const readTerminalHandlerPattern =
  /case (?<toolNameVar>[A-Za-z_$][\w$]*):\{let (?<conversationVar>[A-Za-z_$][\w$]*)=(?<normalizeFn>[A-Za-z_$][\w$]*)\((?<threadVar>[A-Za-z_$][\w$]*)\);(?<resultVar>[A-Za-z_$][\w$]*)=await (?<handlerFn>[A-Za-z_$][\w$]*)\((?<callVar>[A-Za-z_$][\w$]*)\.arguments,(?<scopeVar>[A-Za-z_$][\w$]*)\.get\((?<mappingVar>[A-Za-z_$][\w$]*),\k<conversationVar>\)\?\?\k<conversationVar>\);break\}case (?<nextToolVar>[A-Za-z_$][\w$]*):/g;

const requiredContractNeedles = [
  "getConversationSnapshot",
  "getSnapshotForConversation",
  "getSnapshot",
  "addSessionForConversation",
  "closeSessionForConversation",
  "subscribeToSessionSnapshot",
  "isSessionStarted",
  "hasUserInteraction",
  "getWorkspaceBinding",
  "getPreservedAlternateScreenMode",
  "appendSnapshotBuffer",
  "init-log",
  "attached",
  "sessionSnapshots",
  "conversationSessions",
  "activeSessionId",
  "sessionIds",
  "tabTitlesBySessionId",
  "cwdBySessionId",
  "background-terminal:",
  "terminal:",
  "routeKind",
  "local-thread",
];

// Official bundles close a module initializer either eagerly (`}));`) or, from
// 26.915, lazily (`})))()}`). The injected runtime must land at bundle top
// level immediately after the initializer that declares the tool, so the
// manager and dispatcher declarations stay in scope. A boundary further than
// this window is a different module and must fail closed rather than inject
// into a foreign scope.
const INITIALIZATION_BOUNDARIES = ["}));", "})))()}"];
const INITIALIZATION_BOUNDARY_WINDOW = 500;

function initializationBoundaryEnd(source, from) {
  let end = -1;
  for (const boundary of INITIALIZATION_BOUNDARIES) {
    const index = source.indexOf(boundary, from);
    if (index === -1 || index - from > INITIALIZATION_BOUNDARY_WINDOW) continue;
    if (end === -1 || index + boundary.length < end) end = index + boundary.length;
  }
  return end;
}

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

function uniqueMatches(source, pattern) {
  pattern.lastIndex = 0;
  return [...source.matchAll(pattern)];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const TERMINAL_STATE_SOURCE =
  `const codexLinuxTerminalStages=new Map;` +
  `const codexLinuxCreatedTerminals=new Map;`;

const TERMINAL_TOOL_NAMES_SOURCE =
  `function codexLinuxTerminalToolNames(){return["list_thread_terminals","create_thread_terminal","show_thread_terminal","read_thread_terminal_by_id","wait_thread_terminal","stage_thread_terminal_input","submit_thread_terminal_input","close_thread_terminal","get_desktop_context"]}`;

function toolDefinitionsSource() {
  return `function codexLinuxTerminalToolDefinitions(){let r={readOnlyHint:!0,destructiveHint:!1,idempotentHint:!0,openWorldHint:!1},w={readOnlyHint:!1,destructiveHint:!1,idempotentHint:!1,openWorldHint:!1},d={readOnlyHint:!1,destructiveHint:!0,idempotentHint:!1,openWorldHint:!1};return[` +
    `{name:"list_thread_terminals",description:"List every integrated terminal owned by this desktop thread, including tool-creation provenance. Use terminal_id for every later operation; never infer terminal identity from tab position or focus.",inputSchema:{type:"object",properties:{},additionalProperties:!1},annotations:r},` +
    `{name:"create_thread_terminal",description:"Create a new integrated terminal owned by this desktop thread without using Computer Use. The panel value right is the side panel and is the default; use bottom only when the owner asked for the bottom panel by name. The terminal is shown and activated whenever this thread is visible on a terminal-capable route; pass activate false only when the owner asked for a background terminal. Keep it open for the rest of the task unless the owner says otherwise.",inputSchema:{type:"object",properties:{cwd:{type:"string"},title:{type:"string"},panel:{type:"string",enum:["right","bottom"]},activate:{type:"boolean"}},additionalProperties:!1},annotations:w},` +
    `{name:"show_thread_terminal",description:"Show and activate one exact terminal owned by this thread through the native Codex panel action. The panel value right is the side panel and is the default; use bottom only when the owner asked for the bottom panel by name. This does not send terminal input.",inputSchema:{type:"object",properties:{terminal_id:{type:"string"},panel:{type:"string",enum:["right","bottom"]}},required:["terminal_id"],additionalProperties:!1},annotations:w},` +
    `{name:"read_thread_terminal_by_id",description:"Read the app-owned copied output buffer for one exact integrated terminal in this thread without consuming PTY bytes.",inputSchema:{type:"object",properties:{terminal_id:{type:"string"},max_chars:{type:"integer",minimum:1,maximum:${TERMINAL_SNAPSHOT_CAPACITY}}},additionalProperties:!1},annotations:r},` +
    `{name:"wait_thread_terminal",description:"Wait for one exact terminal snapshot to change without polling the desktop or consuming PTY bytes.",inputSchema:{type:"object",properties:{terminal_id:{type:"string"},after_cursor:{type:"string"},timeout_ms:{type:"integer",minimum:250,maximum:30000}},required:["terminal_id"],additionalProperties:!1},annotations:r},` +
    `{name:"stage_thread_terminal_input",description:"Stage exact input for one terminal and return a short-lived single-use token. Set allow_output_change only for a live alternate-screen TUI whose output may repaint between stage and submit. This does not write to the terminal.",inputSchema:{type:"object",properties:{terminal_id:{type:"string"},data:{type:"string"},append_newline:{type:"boolean"},allow_output_change:{type:"boolean"}},required:["terminal_id","data"],additionalProperties:!1},annotations:{...r,idempotentHint:!1}},` +
    `{name:"submit_thread_terminal_input",description:"Submit previously staged exact input after revalidating thread ownership, terminal identity, expiry, and either unchanged output or unchanged alternate-screen identity. Call only with authority for the staged input.",inputSchema:{type:"object",properties:{stage_token:{type:"string"}},required:["stage_token"],additionalProperties:!1},annotations:d},` +
    `{name:"close_thread_terminal",description:"Close one exact integrated terminal owned by this thread.",inputSchema:{type:"object",properties:{terminal_id:{type:"string"}},required:["terminal_id"],additionalProperties:!1},annotations:d},` +
    `{name:"get_desktop_context",description:"Compare this invoking thread with the thread currently visible in the desktop route before any headed Computer Use action.",inputSchema:{type:"object",properties:{},additionalProperties:!1},annotations:r}` +
    `]}`;
}

function terminalHandlersSource({ managerVar, reverseMappingVar, summaryRunner, exactHost = false }) {
  const readiness = exactHost ? `
    async function codexLinuxTerminalHostBinding(threadId, terminalId) {
      const host = ${managerVar}.getHostService();
      const request = host.${TERMINAL_BINDING_METHOD}(threadId, terminalId);
      try {
        const generation = await request;
        if (generation === null) return null;
        if (typeof generation !== "string") throw Error("Invalid terminal host binding");
        return { host, generation };
      } finally {
        request?.[Symbol.dispose]?.();
      }
    }
    async function codexLinuxTerminalAttached(threadId, terminalId) {
      try {
        return (await codexLinuxTerminalHostBinding(threadId, terminalId)) !== null;
      } catch {
        return null;
      }
    }` : `
    async function codexLinuxTerminalAttached(threadId, terminalId) {
      return ${managerVar}.attachedSessionIds?.has?.(terminalId) ?? null;
    }`;
  const stageBinding = exactHost ? `
      let binding;
      try {
        binding = await codexLinuxTerminalHostBinding(t, r);
        if (binding !== null && binding.host !== ${managerVar}.getHostService())
          return codexLinuxTerminalFailure("terminal_host_changed","Terminal host changed while staging.");
      } catch {
        return codexLinuxTerminalFailure("terminal_readiness_unavailable","Terminal host readiness could not be confirmed.");
      }
      if (codexLinuxOwnedTerminal(t,r)==null)
        return codexLinuxTerminalFailure("terminal_not_owned","Terminal is no longer owned by this thread.");
      if (binding === null)
        return codexLinuxTerminalFailure("terminal_not_attached","Terminal host session is not attached yet.");
  ` : "";
  const submitBinding = exactHost ? "" :
    `if(!${managerVar}.attachedSessionIds?.has?.(r.terminal_id))return codexLinuxTerminalFailure("terminal_not_attached","Terminal host session is not attached yet; wait and stage again.");`;
  const submitWrite = exactHost ? `
      if (r.binding.host !== ${managerVar}.getHostService())
        return codexLinuxTerminalFailure("terminal_host_changed","Terminal host changed after staging.");
      const request = r.binding.host.${TERMINAL_WRITE_METHOD}(t,r.terminal_id,r.binding.generation,r.data);
      let delivery;
      try {
        delivery = await request;
      } finally {
        request?.[Symbol.dispose]?.();
      }
      if (delivery === "rejected")
        return codexLinuxTerminalFailure("terminal_session_changed","The terminal host rejected the staged binding before writing.");
      if (delivery !== "delivered")
        return codexLinuxTerminalFailure("terminal_write_uncertain","Terminal delivery is uncertain. Inspect the exact session before taking further action.");
  ` : `await ${managerVar}.getHostService().write(r.terminal_id,r.data);`;
  return `function codexLinuxTerminalResult(e,t=!0){return{contentItems:[{type:"inputText",text:JSON.stringify(e)}],success:t}}` +
    readiness +
    `function codexLinuxTerminalFailure(e,t){return codexLinuxTerminalResult({ok:!1,code:e,message:t},!1)}` +
    `function codexLinuxTerminalArguments(e){return e&&typeof e==="object"&&!Array.isArray(e)?e:{}}` +
    `function codexLinuxCreatedTerminalSet(e){let t=codexLinuxCreatedTerminals.get(e);return t??(t=new Set,codexLinuxCreatedTerminals.set(e,t)),t}` +
    `function codexLinuxTerminalCursor(e){let t=String(e?.buffer??"")+"\\0"+String(e?.cwd??"")+"\\0"+String(e?.shell??"")+"\\0"+String(e?.title??"")+"\\0"+String(e?.truncated===!0),n=2166136261;for(let e=0;e<t.length;e+=1)n=Math.imul(n^t.charCodeAt(e),16777619)>>>0;return n.toString(16).padStart(8,"0")+":"+String(e?.buffer?.length??0)}` +
    `function codexLinuxVisibleThreadId(e){let t=e?.kind;if(!t)return null;if(t==="client-local-thread"){let t=String(e.pathname??"").split("/").filter(Boolean).at(-1);if(t)try{return decodeURIComponent(t)}catch{return t}}return e.thread_id??null}` +
    `async function codexLinuxVisibleDesktop(e,t){try{let n=await ${summaryRunner}({type:"app.get_summary"},{sourceThreadId:e}),r=n?.window??null,i=r?.route??null,a=typeof t?.get==="function"?t.get(${reverseMappingVar},e)??null:null;return{thread_id:codexLinuxVisibleThreadId({...i,thread_id:r?.thread?.id??null}),mapped_thread_id:a,route:i}}catch(t){return{thread_id:null,mapped_thread_id:null,route:null,error:t instanceof Error?t.message:String(t)}}}` +
    `function codexLinuxTerminalPanelRoute(e){let t=e?.kind;return t==="local-thread"||t==="home"}` +
    `function codexLinuxTerminalConversation(e){return ${managerVar}.getConversationSnapshot(e)??null}` +
    `function codexLinuxOwnedTerminal(e,t){let n=codexLinuxTerminalConversation(e);return typeof t==="string"&&n?.sessionIds?.includes(t)===!0?t:null}` +
    `async function codexLinuxTerminalInventory(preferred, canonical) {
      const keys = new Map([[preferred, null], [canonical, null]]);
      for (const { key, id } of ${managerVar}.codexLinuxWorkbenchTerminals?.(canonical) ?? []) {
        if (!keys.has(key)) keys.set(key, new Set());
        keys.get(key)?.add(id);
      }
      return Promise.all([...keys].map(async ([key, exactIds]) => {
        let live = [];
        ${exactHost ? `
        try {
          const request = ${managerVar}.getHostService().${TERMINAL_LIST_METHOD}(key);
          try {
            const result = await request;
            if (Array.isArray(result)) live = result;
          } finally { request?.[Symbol.dispose]?.(); }
        } catch { /* Renderer history can still describe an unavailable session. */ }
        ` : ""}
        const snapshot = codexLinuxTerminalConversation(key) ?? {};
        if (exactIds) {
          return { key, snapshot: { ...snapshot, sessionIds: (snapshot.sessionIds ?? []).filter(id => exactIds.has(id)) },
            live: live.filter(row => exactIds.has(row.terminal_id)) };
        }
        return { key, snapshot, live };
      }));
    }` +
    `async function codexLinuxResolveTerminalKey(tool, input, preferred, canonical) {
      const args = codexLinuxTerminalArguments(input);
      if (tool === "submit_thread_terminal_input") {
        const stage = codexLinuxTerminalStages.get(args.stage_token);
        if (stage?.thread_id === canonical) return canonical;
        const scoped = ${managerVar}.codexLinuxWorkbenchTerminals?.(canonical) ?? [];
        return scoped.find(({ id, key }) => id === stage?.terminal_id && key === stage?.thread_id)?.key ?? preferred;
      }
      const id = args.terminal_id;
      if (typeof id !== "string") return preferred;
      const groups = await codexLinuxTerminalInventory(preferred, canonical);
      const native = groups.find(group => group.live.some(row => row.terminal_id === id));
      const owned = native ?? groups.find(group => group.snapshot.sessionIds?.includes(id));
      if (!owned) return preferred;
      if ((tool === "show_thread_terminal" || tool === "stage_thread_terminal_input") &&
          typeof ${managerVar}.attachExistingForConversation === "function" &&
          (!codexLinuxOwnedTerminal(owned.key, id) || !${managerVar}.isSessionStarted(id) ||
            await codexLinuxTerminalAttached(owned.key, id) === false)) {
        const row = owned.live.find(row => row.terminal_id === id);
        const workspace = ${managerVar}.getWorkspaceBinding?.(id);
        const cwd = row?.cwd ?? workspace?.workspaceRoot ?? owned.snapshot.cwdBySessionId?.[id];
        if (typeof cwd === "string" && cwd.startsWith("/")) {
          await ${managerVar}.attachExistingForConversation(owned.key, id, {
            cwd, hostId: row ? row.host_id : workspace?.hostId,
          }, () => false);
        }
      }
      return owned.key;
    }` +
    `async function codexLinuxTerminalEntry(e,t,n,r){let i=${managerVar}.getSnapshot(t),a=${managerVar}.getWorkspaceBinding?.(t)??null;return{terminal_id:t,position:n,active:e.activeSessionId===t,created_by_tool:codexLinuxCreatedTerminals.get(r)?.has(t)===!0,title:i?.title??e.tabTitlesBySessionId?.[t]??null,cwd:i?.cwd??e.cwdBySessionId?.[t]??"",shell:i?.shell??"unknown",started:${managerVar}.isSessionStarted(t),attached:await codexLinuxTerminalAttached(r,t),user_interacted:${managerVar}.hasUserInteraction(t),alternate_screen:${managerVar}.getPreservedAlternateScreenMode(t)!=null,host_id:a?.hostId??null,workspace_root:a?.workspaceRoot??null,output_cursor:codexLinuxTerminalCursor(i),copied_output_chars:i?.buffer?.length??0,truncated:i?.truncated===!0}}` +
    `async function codexLinuxListThreadTerminals(input, preferred, canonical = preferred) {
      const groups = await codexLinuxTerminalInventory(preferred, canonical);
      const entries = new Map();
      for (const { key, snapshot, live } of groups) {
        for (const id of snapshot.sessionIds ?? []) {
          if (!entries.has(id)) entries.set(id, await codexLinuxTerminalEntry(snapshot, id, entries.size, key));
        }
        for (const row of live) {
          const id = row.terminal_id;
          const entry = await codexLinuxTerminalEntry(snapshot, id, entries.get(id)?.position ?? entries.size, key);
          entries.set(id, { ...entry, cwd: entry.cwd || row.cwd, host_id: entry.host_id ?? row.host_id,
            started: true, attached: row.attached });
        }
      }
      const terminals = [...entries.values()];
      const attached = terminals.filter(row => row.attached);
      const active = attached.find(row => row.active) ??
        (attached.length === 1 ? attached[0] : attached.length === 0 ? terminals.find(row => row.active) : null);
      return codexLinuxTerminalResult({ok:!0,thread_id:preferred,active_terminal_id:active?.terminal_id??null,
        created_terminal_ids:[...new Set(groups.flatMap(({key})=>[...codexLinuxCreatedTerminalSet(key)]))],terminals});
    }` +
    `async function codexLinuxCreateThreadTerminal(e,t,n,caller=t){let r=codexLinuxTerminalArguments(e),i=codexLinuxTerminalConversation(t),a=typeof r.cwd==="string"&&r.cwd.trim()?r.cwd.trim():i?.activeSessionId?${managerVar}.getSnapshot(i.activeSessionId)?.cwd??null:null;if(!a)return codexLinuxTerminalFailure("cwd_required","Creating the first or a background terminal requires an explicit absolute cwd.");if(!a.startsWith("/"))return codexLinuxTerminalFailure("cwd_not_absolute","Terminal cwd must be an absolute path.");let o=r.panel??"right";if(o!=="right"&&o!=="bottom")return codexLinuxTerminalFailure("invalid_panel","Terminal panel must be right or bottom.");let s=${managerVar}.addSessionForConversation(t);try{${managerVar}.create({conversationId:t,conversationTitle:null,hostId:null,cwd:a,workspaceRoot:a,sessionId:s}),typeof r.title==="string"&&r.title.trim()&&${managerVar}.setTitle(s,r.title.trim());let e=await codexLinuxVisibleDesktop(caller,n),l=e.thread_id===caller||caller.startsWith("client-new-thread:")&&e.mapped_thread_id!=null&&e.thread_id===e.mapped_thread_id,d=codexLinuxTerminalPanelRoute(e.route),u=null;if(l&&d&&r.activate!==!1){u=await ${summaryRunner}({type:"windows.tabs.open",windowId:"current",threadId:e.thread_id,target:{type:"terminal",sessionId:s},placement:o},{sourceThreadId:caller});if(u?.tabId!=="terminal:"+s||u?.type!=="terminal"||u?.placement!==o||u?.status!=="opened"&&u?.status!=="existing")throw Error("Codex terminal tab open was not confirmed.")}codexLinuxCreatedTerminalSet(t).add(s);let i=codexLinuxTerminalConversation(t);return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal:await codexLinuxTerminalEntry(i,s,i.sessionIds.indexOf(s),t),visible_thread:l,terminal_panel_route:d,activated:u!=null,open_status:u})}catch(e){try{${managerVar}.closeSessionForConversation(t,s)}catch{}return codexLinuxTerminalFailure("create_failed",e instanceof Error?e.message:String(e))}}` +
    `async function codexLinuxShowThreadTerminal(e,t,n,caller=t){let r=codexLinuxTerminalArguments(e),i=codexLinuxOwnedTerminal(t,r.terminal_id);if(i==null)return codexLinuxTerminalFailure("terminal_not_owned","Terminal id is not owned by this thread.");let a=r.panel??"right";if(a!=="right"&&a!=="bottom")return codexLinuxTerminalFailure("invalid_panel","Terminal panel must be right or bottom.");let o=await codexLinuxVisibleDesktop(caller,n),s=o.thread_id===caller||caller.startsWith("client-new-thread:")&&o.mapped_thread_id!=null&&o.thread_id===o.mapped_thread_id;if(!s)return codexLinuxTerminalFailure("thread_not_visible","This thread is not visible in the desktop.");if(!codexLinuxTerminalPanelRoute(o.route))return codexLinuxTerminalFailure("terminal_panel_unavailable","The visible desktop route cannot host integrated terminal tabs.");let c=await ${summaryRunner}({type:"windows.tabs.open",windowId:"current",threadId:o.thread_id,target:{type:"terminal",sessionId:i},placement:a},{sourceThreadId:caller});if(c?.tabId!=="terminal:"+i||c?.type!=="terminal"||c?.placement!==a||c?.status!=="opened"&&c?.status!=="existing")return codexLinuxTerminalFailure("terminal_tab_unconfirmed","Codex terminal tab activation was not confirmed.");${managerVar}.setActiveSessionForConversation(t,i);return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:i,activated:!0,open_status:c})}` +
    `async function codexLinuxReadThreadTerminalById(e,t){let n=codexLinuxTerminalArguments(e),r=codexLinuxTerminalConversation(t),i=codexLinuxOwnedTerminal(t,n.terminal_id??r?.activeSessionId);if(i==null)return codexLinuxTerminalFailure("terminal_not_owned","Terminal id is missing or is not owned by this thread.");let a=${managerVar}.getSnapshot(i),o=Number.isInteger(n.max_chars)?Math.max(1,Math.min(${TERMINAL_SNAPSHOT_CAPACITY},n.max_chars)):${DEFAULT_TERMINAL_READ_CHARS},s=String(a?.buffer??"");return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:i,cwd:a?.cwd??"",shell:a?.shell??"unknown",title:a?.title??null,output:s.slice(-o),output_cursor:codexLinuxTerminalCursor(a),truncated:a?.truncated===!0||s.length>o})}` +
    `async function codexLinuxWaitThreadTerminal(e,t){let n=codexLinuxTerminalArguments(e),r=codexLinuxOwnedTerminal(t,n.terminal_id);if(r==null)return codexLinuxTerminalFailure("terminal_not_owned","Terminal id is not owned by this thread.");let i=${managerVar}.getSnapshot(r),a=codexLinuxTerminalCursor(i);if(typeof n.after_cursor!=="string"||n.after_cursor!==a)return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:r,changed:!0,closed:i==null,output_cursor:a});let o=Number.isInteger(n.timeout_ms)?Math.max(250,Math.min(30000,n.timeout_ms)):10000;return await new Promise(e=>{let n=!1,i=()=>{},a=setTimeout(()=>s(!1),o),s=o=>{if(n)return;n=!0,clearTimeout(a),i();let s=${managerVar}.getSnapshot(r);e(codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:r,changed:o,closed:s==null,output_cursor:codexLinuxTerminalCursor(s)}))};i=${managerVar}.subscribeToSessionSnapshot(r,()=>s(!0))})}` +
    `function codexLinuxPruneTerminalStages(){let e=Date.now();for(let[t,n]of codexLinuxTerminalStages)n.expires_at<=e&&codexLinuxTerminalStages.delete(t)}` +
    `async function codexLinuxStageThreadTerminalInput(e,t,canonical=t){
      codexLinuxPruneTerminalStages();
      const n=codexLinuxTerminalArguments(e),r=codexLinuxOwnedTerminal(t,n.terminal_id);
      if(r==null)return codexLinuxTerminalFailure("terminal_not_owned","Terminal id is not owned by this thread.");
      if(!${managerVar}.isSessionStarted(r))
        return codexLinuxTerminalFailure("terminal_not_started","Terminal session has not started yet.");
      const o=typeof n.data==="string"&&n.data.length>0?n.data+(n.append_newline===!0?"\\r":""):null;
      const bytes=(${terminalInputBytes})(o,${TERMINAL_INPUT_MAX_BYTES});
      if(bytes<1||bytes>${TERMINAL_INPUT_MAX_BYTES})
        return codexLinuxTerminalFailure("invalid_input","Terminal input must be well-formed UTF-8 and contain 1 to ${TERMINAL_INPUT_MAX_BYTES} bytes including any appended Enter.");
      ${stageBinding}
      const i=n.allow_output_change===!0,a=${managerVar}.getPreservedAlternateScreenMode(r);
      if(i&&a==null)
        return codexLinuxTerminalFailure("alternate_screen_required","Output changes may be allowed only for an active alternate-screen terminal.");
      const s=crypto.randomUUID(),c=Date.now()+30000,l=codexLinuxTerminalCursor(${managerVar}.getSnapshot(r));
      codexLinuxTerminalStages.set(s,{thread_id:t,canonical_thread_id:canonical,terminal_id:r,data:o,cursor:l,allow_output_change:i,alternate_screen:a,expires_at:c${exactHost?",binding":""}});
      return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:r,stage_token:s,expires_at:c,characters:o.length,input_bytes:bytes,preview:o.slice(0,500),output_cursor:l,allow_output_change:i,alternate_screen:a});
    }` +
    `async function codexLinuxSubmitThreadTerminalInput(e,t,canonical=t){
      codexLinuxPruneTerminalStages();
      const n=codexLinuxTerminalArguments(e),r=typeof n.stage_token==="string"?codexLinuxTerminalStages.get(n.stage_token):null;
      if(r==null)return codexLinuxTerminalFailure("stage_missing","Input stage is missing, expired, or already used.");
      codexLinuxTerminalStages.delete(n.stage_token);
      if(r.thread_id!==t||r.canonical_thread_id!==canonical)return codexLinuxTerminalFailure("thread_changed","Input stage belongs to another thread.");
      if(codexLinuxOwnedTerminal(t,r.terminal_id)==null)
        return codexLinuxTerminalFailure("terminal_not_owned","Terminal is no longer owned by this thread.");
      if(!${managerVar}.isSessionStarted(r.terminal_id))
        return codexLinuxTerminalFailure("terminal_not_started","Terminal session is no longer running.");
      ${submitBinding}
      const i=codexLinuxTerminalCursor(${managerVar}.getSnapshot(r.terminal_id)),a=${managerVar}.getPreservedAlternateScreenMode(r.terminal_id);
      if(r.allow_output_change){
        if(a==null||a!==r.alternate_screen)
          return codexLinuxTerminalFailure("terminal_mode_changed","Alternate-screen identity changed after staging; inspect and stage again.");
      }else if(i!==r.cursor){
        return codexLinuxTerminalFailure("terminal_changed","Terminal output changed after staging; inspect and stage the input again.");
      }
      try {
        ${submitWrite}
      } catch(e) {
        return codexLinuxTerminalFailure(${exactHost?'"terminal_write_uncertain","Terminal delivery is uncertain. Inspect the exact session before taking further action."':'"terminal_write_failed",e instanceof Error?e.message:String(e)'});
      }
      ${managerVar}.recordUserInteraction(r.terminal_id);
      return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:r.terminal_id,submitted:!0,delivered:!0,output_changed_during_stage:i!==r.cursor,characters:r.data.length});
    }` +
    `async function codexLinuxCloseThreadTerminal(e,t){let n=codexLinuxTerminalArguments(e),r=codexLinuxOwnedTerminal(t,n.terminal_id);if(r==null)return codexLinuxTerminalFailure("terminal_not_owned","Terminal id is not owned by this thread.");${managerVar}.closeSessionForConversation(t,r),codexLinuxCreatedTerminalSet(t).delete(r);return codexLinuxTerminalResult({ok:!0,thread_id:t,terminal_id:r,closed:!0})}` +
    `async function codexLinuxGetDesktopContext(e,t,n,o=t){let r=await codexLinuxVisibleDesktop(o,n),i=r.route,a=r.thread_id===o||o.startsWith("client-new-thread:")&&r.mapped_thread_id!=null&&r.thread_id===r.mapped_thread_id;return codexLinuxTerminalResult({ok:!0,current_thread_id:o,mapped_thread_id:r.mapped_thread_id,visible_thread_id:r.thread_id,matches:a,route_kind:i?.kind??null,route_token:codexLinuxTerminalCursor({buffer:JSON.stringify(i??null)}),error:r.error??null})}`;
}

function runtimeSource(options) {
  return `/*${PATCH_MARKER}*/` +
    TERMINAL_STATE_SOURCE +
    TERMINAL_TOOL_NAMES_SOURCE +
    toolDefinitionsSource() +
    terminalHandlersSource(options);
}

const INJECTED_DISPATCH_CASES = [
  ["list_thread_terminals", "codexLinuxListThreadTerminals", false],
  ["create_thread_terminal", "codexLinuxCreateThreadTerminal", true],
  ["show_thread_terminal", "codexLinuxShowThreadTerminal", true],
  ["read_thread_terminal_by_id", "codexLinuxReadThreadTerminalById", false],
  ["wait_thread_terminal", "codexLinuxWaitThreadTerminal", false],
  ["stage_thread_terminal_input", "codexLinuxStageThreadTerminalInput", false],
  ["submit_thread_terminal_input", "codexLinuxSubmitThreadTerminalInput", false],
  ["close_thread_terminal", "codexLinuxCloseThreadTerminal", false],
  ["get_desktop_context", "codexLinuxGetDesktopContext", true],
];

// Rewrites the matched native read_thread_terminal case so the injected cases
// follow it and precede the next native case, reusing the native case's own
// thread normalization and client-to-server mapping lookup.
function dispatchCasesReplacement(handlerMatch, reverseMappingVar) {
  const handler = handlerMatch.groups;
  const existingCase = handlerMatch[0].slice(
    0,
    -`case ${handler.nextToolVar}:`.length,
  );
  return `${existingCase}${injectedDispatchCases(handler, reverseMappingVar)}case ${handler.nextToolVar}:`;
}

function injectedDispatchCases(handler, reverseMappingVar) {
  // Match the app's own local-thread route: a client key is valid only when
  // the reverse mapping still binds it to this exact canonical conversation.
  // A stale one-way mapping otherwise rebinds the tab and loses tool ownership.
  return INJECTED_DISPATCH_CASES
    .map(([name, fn, passScope]) => {
      const usesPreferred = ["create_thread_terminal", "list_thread_terminals", "get_desktop_context"].includes(name);
      const contextExpression = usesPreferred ? "codexLinuxTerminalKey" :
        `await codexLinuxResolveTerminalKey(${JSON.stringify(name)},${handler.callVar}.arguments,codexLinuxTerminalKey,${handler.conversationVar})`;
      const args =
        `${handler.callVar}.arguments,${contextExpression}` +
        (passScope ? `,${handler.scopeVar}` : "") +
        (["create_thread_terminal", "list_thread_terminals", "show_thread_terminal", "get_desktop_context",
          "stage_thread_terminal_input", "submit_thread_terminal_input"].includes(name) ? `,${handler.conversationVar}` : "");
      return (
        `case \`${name}\`:{let ${handler.conversationVar}=` +
        `${handler.normalizeFn}(${handler.threadVar}),` +
        `codexLinuxTerminalCandidate=${handler.scopeVar}.get(${handler.mappingVar},${handler.conversationVar}),` +
        `codexLinuxTerminalKey=codexLinuxTerminalCandidate!=null&&${handler.scopeVar}.get(${reverseMappingVar},codexLinuxTerminalCandidate)===${handler.conversationVar}?codexLinuxTerminalCandidate:${handler.conversationVar};` +
        `${handler.resultVar}=await ${fn}(${args});break}`
      );
    })
    .join("");
}

function applyMultiTerminalToolsLinuxPatch(source) {
  const markerCount = countOccurrences(source, PATCH_MARKER);
  if (markerCount === 1) return source;
  if (markerCount > 1) {
    console.warn(
      `WARN: Found ${markerCount} Linux multi-terminal patch markers - skipping multi-terminal tools patch`,
    );
    return source;
  }

  const toolMatches = uniqueMatches(source, readTerminalToolPattern);
  const handlerMatches = uniqueMatches(source, readTerminalHandlerPattern);
  const summaryMatches = uniqueMatches(
    source,
    /\.parse\(await (?<summaryRunner>[A-Za-z_$][\w$]*)\(\{type:`app\.get_summary`\}/g,
  );
  const reverseMappingMatches = uniqueMatches(
    source,
    new RegExp(`case\\\`local-thread\\\`:\\{let [A-Za-z_$][\\w$]*=[A-Za-z_$][\\w$]*\\(${escapeRegExp(handlerMatches[0]?.groups.mappingVar ?? "__missing__")},[A-Za-z_$][\\w$]*\\.conversationId\\);return [A-Za-z_$][\\w$]*\\([^)]*?&&[A-Za-z_$][\\w$]*\\((?<reverseMappingVar>[A-Za-z_$][\\w$]*),[A-Za-z_$][\\w$]*\\)===`, "g"),
  );
  if (toolMatches.length !== 1 || handlerMatches.length !== 1 || summaryMatches.length !== 1 || reverseMappingMatches.length !== 1) {
    console.warn(
      "WARN: Could not prove unique integrated-terminal app-tool anchors - skipping multi-terminal tools patch",
    );
    return source;
  }

  const tool = toolMatches[0].groups;
  const handler = handlerMatches[0].groups;
  if (tool.toolNameVar !== handler.toolNameVar) {
    console.warn(
      "WARN: Integrated-terminal tool definition and dispatcher disagree - skipping multi-terminal tools patch",
    );
    return source;
  }

  const managerMatches = [...source.matchAll(/([A-Za-z_$][\w$]*)\.getSnapshotForConversation\([A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\)\)/g)];
  const managerVar = managerMatches[0]?.[1];
  // A `16e3` declaration alone does not identify the copied-output limit.
  // Official 26.915 added a dictation path whose one-letter `a=16e3` audio
  // sample rate satisfies any loose substring probe in a 12 MB bundle, which
  // made the old two-probe filter ambiguous and skipped this feature. Require
  // the exact snapshot-buffer contract instead: the truncation helper's
  // `length<=<var>)return` and `length<=<var>*2`, the copied-append guard, and
  // the replace guard, each exactly once.
  const snapshotLimitMatches = uniqueMatches(
    source,
    /(?<limitVar>[A-Za-z_$][\w$]*)=16e3/g,
  ).filter(({ groups }) => {
    const limit = groups.limitVar;
    return countOccurrences(source, `length<=${limit})return`) === 1 &&
      countOccurrences(source, `length<=${limit}*2`) === 1 &&
      countOccurrences(source, `length>=${limit}`) === 1 &&
      countOccurrences(source, `.length+t.length>${limit}`) === 1;
  });
  const toolListAnchor = `,${tool.toolDefinitionVar},...`;
  const allowlistMatches = [
    ...source.matchAll(
      /(?<allowlistVar>[A-Za-z_$][\w$]*)=new Set\(\[(?<tools>[^\]]{0,3000})\]\)/g,
    ),
  ].filter(({ groups }) =>
    groups.tools.split(",").some((entry) => entry === tool.toolNameVar),
  );
  const completeContract =
    managerMatches.length === 1 &&
    managerVar != null &&
    snapshotLimitMatches.length === 1 &&
    countOccurrences(source, toolListAnchor) === 1 &&
    allowlistMatches.length === 1 &&
    requiredContractNeedles.every((needle) => source.includes(needle));
  if (!completeContract) {
    console.warn(
      "WARN: Could not prove the complete integrated-terminal manager contract - skipping multi-terminal tools patch",
    );
    return source;
  }

  const schemaBlockEnd = initializationBoundaryEnd(
    source,
    toolMatches[0].index + toolMatches[0][0].length,
  );
  if (schemaBlockEnd === -1) {
    console.warn(
      "WARN: Could not find the integrated-terminal tool initialization boundary - skipping multi-terminal tools patch",
    );
    return source;
  }

  let patched =
    source.slice(0, schemaBlockEnd) +
    runtimeSource({ managerVar, reverseMappingVar: reverseMappingMatches[0].groups.reverseMappingVar, summaryRunner: summaryMatches[0].groups.summaryRunner }) +
    source.slice(schemaBlockEnd);
  patched = patched.replace(
    toolListAnchor,
    `,${tool.toolDefinitionVar},...codexLinuxTerminalToolDefinitions(),...`,
  );
  const allowlist = allowlistMatches[0];
  patched = patched.replace(
    allowlist[0],
    `${allowlist.groups.allowlistVar}=new Set([${allowlist.groups.tools},...codexLinuxTerminalToolNames()])`,
  );

  patched = patched.replace(
    handlerMatches[0][0],
    dispatchCasesReplacement(handlerMatches[0], reverseMappingMatches[0].groups.reverseMappingVar),
  );
  patched = patched.replace(
    snapshotLimitMatches[0][0],
    `${snapshotLimitMatches[0].groups.limitVar}=${TERMINAL_SNAPSHOT_CAPACITY}`,
  );

  if (
    countOccurrences(patched, PATCH_MARKER) !== 1 ||
    countOccurrences(patched, "codexLinuxTerminalToolDefinitions()") !== 2 ||
    countOccurrences(
      patched,
      `${snapshotLimitMatches[0].groups.limitVar}=${TERMINAL_SNAPSHOT_CAPACITY}`,
    ) !== 1 ||
    patched.includes(snapshotLimitMatches[0][0]) ||
    !codexLinuxMultiTerminalResultLooksComplete(patched)
  ) {
    console.warn(
      "WARN: Could not verify the Linux multi-terminal patch result - skipping multi-terminal tools patch",
    );
    return source;
  }
  return patched;
}

function codexLinuxMultiTerminalResultLooksComplete(source) {
  return [
    "codexLinuxListThreadTerminals",
    "codexLinuxCreateThreadTerminal",
    "codexLinuxShowThreadTerminal",
    "codexLinuxReadThreadTerminalById",
    "codexLinuxWaitThreadTerminal",
    "codexLinuxStageThreadTerminalInput",
    "codexLinuxSubmitThreadTerminalInput",
    "codexLinuxCloseThreadTerminal",
    "codexLinuxGetDesktopContext",
  ].every((name) => source.includes(name));
}

// Official 26.924 split the integrated-terminal app-tool surface across three
// signed chunks. app-initial still declares read_thread_terminal and builds
// the dynamic tool list; execution-* now owns the dispatcher and its
// allowlist and reaches the terminal manager, the client-to-server mapping,
// and the app summary runner only through ES imports; app-shared owns the
// terminal manager and the copied-output limit. Every cross-chunk identity is
// resolved through the exact export and import aliases of these chunks rather
// than minified names, and the three chunks are written together or not at
// all.
const SNAPSHOT_CAPACITY_MARKER = "codexLinuxMultiTerminalSnapshotCapacity";
const APP_ASSET_PATTERN = /^app-initial-[^.]+\.js$/;
const SHARED_ASSET_PATTERN = /^app-shared-[^.]+\.js$/;
const EXECUTION_ASSET_PATTERN = /^execution-[A-Za-z0-9_-]+\.js$/;
const EXECUTION_EXPORT_NEEDLE = " as executeDynamicToolCallRequest";
const EXECUTION_EXPORT_PATTERN =
  /(?<statement>export\{(?<dispatcher>[A-Za-z_$][\w$]*) as executeDynamicToolCallRequest(?:,[A-Za-z_$][\w$]*(?: as [A-Za-z_$][\w$]*)?)*\})/g;
const REVERSE_MAPPING_IMPORT_ALIAS = "codexLinuxTerminalReverseMapping";
const SUMMARY_RUNNER_IMPORT_ALIAS = "codexLinuxTerminalSummaryRunner";
const SPLIT_MANAGER_NEEDLES = [
  "setActiveSessionForConversation",
  "getHostService",
  "recordUserInteraction",
  "attachedSessionIds",
];

function replaceUnique(source, needle, replacement) {
  const index = source.indexOf(needle);
  if (index === -1 || source.indexOf(needle, index + 1) !== -1) return null;
  return source.slice(0, index) + replacement + source.slice(index + needle.length);
}

function allowlistsContaining(source, toolNameVar) {
  return [
    ...source.matchAll(
      /(?<allowlistVar>[A-Za-z_$][\w$]*)=new Set\(\[(?<tools>[^\]]{0,3000})\]\)/g,
    ),
  ].filter(({ groups }) =>
    groups.tools.split(",").some((entry) => entry === toolNameVar),
  );
}

// Maps each local binding to the name a chunk exports it under.
function exportedNamesByLocal(source) {
  const exported = new Map();
  for (const statement of source.matchAll(/export\{(?<specifiers>[^}]*)\}/g)) {
    for (const specifier of statement.groups.specifiers.split(",")) {
      const [local, name = local] = specifier.split(" as ");
      exported.set(local, name);
    }
  }
  return exported;
}

// Returns the single named-import statement a chunk uses for a sibling chunk,
// with its specifiers mapped from exported name to local binding.
function siblingImport(source, assetName) {
  const statements = [
    ...source.matchAll(
      new RegExp(`import\\{(?<specifiers>[^}]*)\\}from"\\./${escapeRegExp(assetName)}";`, "g"),
    ),
  ];
  if (statements.length !== 1) return null;
  const locals = new Map();
  for (const specifier of statements[0].groups.specifiers.split(",")) {
    const [name, local = name] = specifier.split(" as ");
    locals.set(name, local);
  }
  return { statement: statements[0][0], locals };
}

function localForExport(exportedByLocal, exportedName) {
  const locals = [...exportedByLocal].filter(([, name]) => name === exportedName);
  return locals.length === 1 ? locals[0][0] : null;
}

function exportForImportedLocal(imported, local) {
  const names = [...imported.locals].filter(([, value]) => value === local);
  return names.length === 1 ? names[0][0] : null;
}

function appToolDefinitionsRuntimeSource() {
  return `/*${PATCH_MARKER}*/` + toolDefinitionsSource();
}

function executionRuntimeSource(options) {
  return `/*${PATCH_MARKER}*/` +
    TERMINAL_STATE_SOURCE +
    TERMINAL_TOOL_NAMES_SOURCE +
    terminalHandlersSource(options);
}

function snapshotCapacitySource(limitVar) {
  return `${limitVar}=${TERMINAL_SNAPSHOT_CAPACITY}/*${SNAPSHOT_CAPACITY_MARKER}*/`;
}

function splitAppPatchedCompletely(source) {
  return countOccurrences(source, PATCH_MARKER) === 1 &&
    countOccurrences(source, "codexLinuxTerminalToolDefinitions()") === 2 &&
    !source.includes("codexLinuxListThreadTerminals");
}

function splitExecutionPatchedCompletely(source) {
  return countOccurrences(source, PATCH_MARKER) === 1 &&
    countOccurrences(source, "codexLinuxTerminalToolNames()") === 2 &&
    !source.includes("codexLinuxTerminalToolDefinitions") &&
    codexLinuxMultiTerminalResultLooksComplete(source) &&
    INJECTED_DISPATCH_CASES.every(([name, fn]) =>
      countOccurrences(source, `case \`${name}\`:`) === 1 &&
      countOccurrences(source, `=await ${fn}(`) === 1);
}

function splitSharedPatchedCompletely(source) {
  return countOccurrences(source, SNAPSHOT_CAPACITY_MARKER) === 1 &&
    new RegExp(
      `[A-Za-z_$][\\w$]*=${TERMINAL_SNAPSHOT_CAPACITY}\\/\\*${SNAPSHOT_CAPACITY_MARKER}\\*\\/`,
    ).test(source);
}

function splitWarn(reason) {
  console.warn(`WARN: ${reason} - skipping multi-terminal tools patch`);
  return null;
}

// Proves and patches the 26.924 split layout. `app`, `shared`, and
// `execution` are `{ assetName, source }`. Returns the three resulting
// sources (unchanged when already patched), or null after a warning when any
// part of the cross-chunk contract cannot be proved exactly.
function applyMultiTerminalToolsLinuxSplitPatch({ app, shared, execution, tools = app, terminal = app, summary = app }) {
  const markers = [
    countOccurrences(tools.source, PATCH_MARKER),
    countOccurrences(execution.source, PATCH_MARKER),
    countOccurrences(app.source + shared.source, SNAPSHOT_CAPACITY_MARKER),
  ];
  if (markers.some((count) => count !== 0)) {
    if (
      splitAppPatchedCompletely(tools.source) &&
      splitExecutionPatchedCompletely(execution.source) &&
      splitSharedPatchedCompletely(app.source + shared.source)
    ) {
      return { app: app.source, shared: shared.source, execution: execution.source, ...(tools !== app ? { tools: tools.source } : {}) };
    }
    return splitWarn("Found a partial Linux multi-terminal split-chunk patch");
  }

  // app-initial: the tool definition and the dynamic tool list only.
  const toolMatches = uniqueMatches(terminal.source, readTerminalToolPattern);
  if (toolMatches.length !== 1) {
    return splitWarn("Could not prove a unique integrated-terminal tool definition in app-initial");
  }
  const tool = toolMatches[0].groups;
  const definitionExports = exportedNamesByLocal(terminal.source);
  const definitionImport = tools === terminal ? null : siblingImport(tools.source, terminal.assetName);
  const listDefinition = tools === terminal ? tool.toolDefinitionVar :
    definitionImport?.locals.get(definitionExports.get(tool.toolDefinitionVar));
  if (listDefinition == null) return splitWarn("Native terminal definition is not imported by the tool-list owner");
  const toolListAnchor = `,${listDefinition},...`;
  const appSummaryMatches = uniqueMatches(
    summary.source,
    /\.parse\(await (?<summaryRunner>[A-Za-z_$][\w$]*)\(\{type:`app\.get_summary`\}/g,
  );
  if (summary !== app) {
    const runners = uniqueMatches(summary.source, /function (?<summaryRunner>[A-Za-z_$][\w$]*)\([A-Za-z_$][\w$]*,\{sourceHostId:[A-Za-z_$][\w$]*,sourceThreadId:[A-Za-z_$][\w$]*\}=\{\}\)\{let [A-Za-z_$][\w$]*=[A-Za-z_$][\w$]*\.appActions;[^{}]{0,180}return [A-Za-z_$][\w$]*\.runInPrimaryWindow\(\{action:[A-Za-z_$][\w$]*,sourceHostId:[A-Za-z_$][\w$]*,sourceThreadId:[A-Za-z_$][\w$]*\}\)\}/g);
    appSummaryMatches.splice(0, appSummaryMatches.length, ...runners);
  }
  if (
    countOccurrences(tools.source, toolListAnchor) !== 1 ||
    uniqueMatches(app.source, readTerminalHandlerPattern).length !== 0 ||
    allowlistsContaining(app.source, tool.toolNameVar).length !== 0 ||
    appSummaryMatches.length !== 1
  ) {
    return splitWarn(
      "Could not prove that app-initial owns only the integrated-terminal tool list",
    );
  }
  const appBoundary = initializationBoundaryEnd(
    terminal.source,
    toolMatches[0].index + toolMatches[0][0].length,
  );
  if (appBoundary === -1) {
    return splitWarn("Could not find the integrated-terminal tool initialization boundary");
  }
  const toolExport = definitionExports.get(tool.toolNameVar);
  const summaryExport = exportedNamesByLocal(summary.source).get(appSummaryMatches[0].groups.summaryRunner);
  if (toolExport == null || summaryExport == null) {
    return splitWarn("app-initial does not export the terminal tool name and summary runner");
  }

  // execution-*: the dispatcher, its allowlist, and the imported bindings.
  const terminalImport = siblingImport(execution.source, terminal.assetName);
  const appImport = siblingImport(execution.source, app.assetName);
  const sharedImport = siblingImport(execution.source, shared.assetName);
  if (terminalImport == null || appImport == null || sharedImport == null) {
    return splitWarn("execution chunk does not import app-initial and app-shared exactly once");
  }
  const handlerMatches = uniqueMatches(execution.source, readTerminalHandlerPattern);
  if (
    handlerMatches.length !== 1 ||
    uniqueMatches(execution.source, readTerminalToolPattern).length !== 0
  ) {
    return splitWarn("Could not prove a unique integrated-terminal dispatcher case in execution");
  }
  const handler = handlerMatches[0].groups;
  if (terminalImport.locals.get(toolExport) !== handler.toolNameVar) {
    return splitWarn("Integrated-terminal tool definition and dispatcher disagree across chunks");
  }
  const allowlistMatches = allowlistsContaining(execution.source, handler.toolNameVar);
  const exportMatches = uniqueMatches(execution.source, EXECUTION_EXPORT_PATTERN);
  if (allowlistMatches.length !== 1 || exportMatches.length !== 1) {
    return splitWarn("Could not prove the execution allowlist and dispatcher export");
  }
  const dispatcher = exportMatches[0].groups.dispatcher;
  const dispatcherIndex = execution.source.indexOf(`async function ${dispatcher}(`);
  if (
    dispatcherIndex === -1 ||
    execution.source.indexOf(`async function ${dispatcher}(`, dispatcherIndex + 1) !== -1 ||
    dispatcherIndex > handlerMatches[0].index ||
    !execution.source
      .slice(dispatcherIndex, handlerMatches[0].index)
      .includes(`${allowlistMatches[0].groups.allowlistVar}.has(`)
  ) {
    return splitWarn("Integrated-terminal case is not inside the allowlisted exported dispatcher");
  }
  const managerMatches = uniqueMatches(
    execution.source,
    new RegExp(
      `function ${escapeRegExp(handler.handlerFn)}\\([A-Za-z_$][\\w$]*,(?<threadArg>[A-Za-z_$][\\w$]*)\\)\\{` +
        `(?:[^{}]{0,120}\\{){0,3}[^{}]{0,120}?` +
        `(?<managerVar>[A-Za-z_$][\\w$]*)\\.getSnapshotForConversation\\(` +
        `${escapeRegExp(handler.normalizeFn)}\\(\\k<threadArg>\\)\\)`,
      "g",
    ),
  );
  if (
    managerMatches.length !== 1 ||
    countOccurrences(execution.source, ".getSnapshotForConversation(") !== 1
  ) {
    return splitWarn("Could not bind the execution read handler to one terminal manager");
  }
  const managerVar = managerMatches[0].groups.managerVar;
  const owners = [[app, appImport], [shared, sharedImport]].filter(([, imported]) =>
    exportForImportedLocal(imported, managerVar) != null &&
    exportForImportedLocal(imported, handler.mappingVar) != null);
  if (owners.length !== 1) {
    return splitWarn("Terminal manager and thread mapping do not have one imported owner");
  }
  const [managerOwner, managerImport] = owners[0];
  const managerExport = exportForImportedLocal(managerImport, managerVar);
  const mappingExport = exportForImportedLocal(managerImport, handler.mappingVar);

  // Bind all terminal primitives to the same imported owner.
  const sharedExports = exportedNamesByLocal(managerOwner.source);
  const managerLocal = localForExport(sharedExports, managerExport);
  const mappingLocal = localForExport(sharedExports, mappingExport);
  if (
    managerLocal == null ||
    mappingLocal == null ||
    uniqueMatches(
      managerOwner.source,
      new RegExp(`(?:^|[^\\w$])${escapeRegExp(managerLocal)}=new [A-Za-z_$]`, "g"),
    ).length !== 1
  ) {
    return splitWarn("Could not resolve the app-shared terminal manager and thread mapping");
  }
  const reverseMappingMatches = uniqueMatches(
    managerOwner.source,
    new RegExp(`case\\\`local-thread\\\`:\\{let [A-Za-z_$][\\w$]*=[A-Za-z_$][\\w$]*\\(${escapeRegExp(mappingLocal)},[A-Za-z_$][\\w$]*\\.conversationId\\);return [A-Za-z_$][\\w$]*\\([^)]*?&&[A-Za-z_$][\\w$]*\\((?<reverseMappingVar>[A-Za-z_$][\\w$]*),[A-Za-z_$][\\w$]*\\)===`, "g"),
  );
  if (reverseMappingMatches.length !== 1) {
    return splitWarn("Could not prove the app-shared reverse thread mapping");
  }
  const reverseMappingExport = sharedExports.get(
    reverseMappingMatches[0].groups.reverseMappingVar,
  );
  const snapshotLimitMatches = uniqueMatches(
    managerOwner.source,
    /(?<limitVar>[A-Za-z_$][\w$]*)=16e3/g,
  ).filter(({ groups }) => {
    const limit = groups.limitVar;
    return countOccurrences(managerOwner.source, `length<=${limit})return`) === 1 &&
      countOccurrences(managerOwner.source, `length<=${limit}*2`) === 1 &&
      countOccurrences(managerOwner.source, `length>=${limit}`) === 1 &&
      countOccurrences(managerOwner.source, `.length+t.length>${limit}`) === 1;
  });
  const contractSource = app.source + shared.source + execution.source + tools.source + terminal.source;
  if (
    reverseMappingExport == null ||
    snapshotLimitMatches.length !== 1 ||
    !requiredContractNeedles.every((needle) => contractSource.includes(needle)) ||
    !SPLIT_MANAGER_NEEDLES.every((needle) => managerOwner.source.includes(needle))
  ) {
    return splitWarn("Could not prove the complete split integrated-terminal manager contract");
  }

  // Bind the reverse mapping and summary runner inside execution, reusing an
  // existing import when the signed chunk already has one.
  let executionSource = execution.source;
  const importedAliases = [];
  const importAlias = (imported, exportName, alias) => {
    const existing = imported.locals.get(exportName);
    if (existing != null) return existing;
    if (executionSource.includes(alias)) return null;
    importedAliases.push({ imported, specifier: `${exportName} as ${alias}` });
    return alias;
  };
  const reverseMappingVar = importAlias(
    managerImport,
    reverseMappingExport,
    REVERSE_MAPPING_IMPORT_ALIAS,
  );
  const summaryImport = summary === app ? appImport : siblingImport(execution.source, summary.assetName) ??
    { statement: null, locals: new Map(), assetName: summary.assetName };
  const summaryRunner = importAlias(summaryImport, summaryExport, SUMMARY_RUNNER_IMPORT_ALIAS);
  if (reverseMappingVar == null || summaryRunner == null) {
    return splitWarn("Could not bind the reverse mapping and summary runner in execution");
  }

  const exportStatement = exportMatches[0].groups.statement;
  executionSource = replaceUnique(
    executionSource,
    exportStatement,
    executionRuntimeSource({ managerVar, reverseMappingVar, summaryRunner }) + exportStatement,
  );
  executionSource = executionSource && replaceUnique(
    executionSource,
    allowlistMatches[0][0],
    `${allowlistMatches[0].groups.allowlistVar}=new Set([${allowlistMatches[0].groups.tools},...codexLinuxTerminalToolNames()])`,
  );
  executionSource = executionSource && replaceUnique(
    executionSource,
    handlerMatches[0][0],
    dispatchCasesReplacement(handlerMatches[0], reverseMappingVar),
  );
  for (const imported of new Set(importedAliases.map((entry) => entry.imported))) {
    const specifiers = importedAliases.filter((entry) => entry.imported === imported).map((entry) => entry.specifier);
    executionSource = imported.statement == null
      ? `import{${specifiers.join(",")}}from"./${imported.assetName}";` + executionSource
      : executionSource && replaceUnique(executionSource, imported.statement,
          imported.statement.replace(/^import\{/, () => `import{${specifiers.join(",")},`));
  }

  const definitionBoundary = tools === terminal ? appBoundary : 0;
  let toolsSource = tools.source.slice(0, definitionBoundary) + appToolDefinitionsRuntimeSource() +
    tools.source.slice(definitionBoundary);
  toolsSource = replaceUnique(toolsSource, toolListAnchor,
    `,${listDefinition},...codexLinuxTerminalToolDefinitions(),...`);
  if (toolsSource == null) return splitWarn("Could not patch the terminal tool list");
  let appSource = tools === app ? toolsSource : app.source;
  const capacitySource = replaceUnique(
    managerOwner === app ? appSource : shared.source,
    snapshotLimitMatches[0][0],
    snapshotCapacitySource(snapshotLimitMatches[0].groups.limitVar),
  );
  if (managerOwner === app) appSource = capacitySource;
  const sharedSource = managerOwner === shared ? capacitySource : shared.source;

  if (
    appSource == null ||
    sharedSource == null ||
    executionSource == null ||
    !splitAppPatchedCompletely(tools === app ? appSource : toolsSource) ||
    !splitExecutionPatchedCompletely(executionSource) ||
    !splitSharedPatchedCompletely(appSource + sharedSource) ||
    (managerOwner === app ? appSource : sharedSource).includes(snapshotLimitMatches[0][0]) ||
    importedAliases.some(({ specifier }) => countOccurrences(executionSource, specifier) !== 1)
  ) {
    return splitWarn("Could not verify the Linux multi-terminal split-chunk patch result");
  }
  return { app: appSource, shared: sharedSource, execution: executionSource, ...(tools !== app ? { tools: toolsSource } : {}) };
}

function readAsset(assetsDir, assetName) {
  return { assetName, source: fs.readFileSync(path.join(assetsDir, assetName), "utf8") };
}

function writeAssetsTogether(assetsDir, writes) {
  const written = [];
  try {
    for (const write of writes) {
      fs.writeFileSync(path.join(write.dir ?? assetsDir, write.assetName), write.patched, "utf8");
      written.push(write);
    }
  } catch (error) {
    for (const write of written) {
      fs.writeFileSync(path.join(write.dir ?? assetsDir, write.assetName), write.source, "utf8");
    }
    throw error;
  }
}

// Rspack stores the same owners as module factories in content-addressed
// chunks. Resolve their imports rather than relying on minified names.

const RSPACK_IDENT = "[A-Za-z_$][\\w$]*";
function rspackImport(module, ownerId) {
  const requireName = module.params[2];
  if (!requireName) return null;
  const matches = uniqueMatches(module.body,
    new RegExp(`(?<![\\w$])(${RSPACK_IDENT})=${escapeRegExp(requireName)}\\(${escapeRegExp(JSON.stringify(ownerId))}\\)`, "g"));
  return matches.length === 1 ? matches[0][1] : null;
}

// The advertised tool list spreads either the exported tool itself or, since
// 26.1218, that tool's `definition` member. Exactly one of those anchors may
// exist in a module that imports the terminal, so the list builder stays unique
// and an unrelated reader of the same export cannot qualify.
function rspackToolListAnchor(module, alias, schemaExport) {
  const anchors = [`,${alias}.${schemaExport},...`, `,${alias}.${schemaExport}.definition,...`];
  const counts = anchors.map(anchor => countOccurrences(module.body, anchor));
  const present = anchors.filter((_anchor, index) => counts[index] > 0);
  // Exactly one form may exist, and it may exist exactly once: a repeated
  // anchor would be patched at its first occurrence only.
  if (present.length !== 1) return null;
  return counts[anchors.indexOf(present[0])] === 1 ? present[0] : null;
}

function rspackExport(body, local) {
  const matches = uniqueMatches(body,
    new RegExp(`(?:\\{|,)(${RSPACK_IDENT}):\\(\\)=>${escapeRegExp(local)}(?=[,}])`, "g"));
  return matches.length === 1 ? matches[0][1] : null;
}

function rspackValueExports(module, local) {
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const [, exportsParam, requireParam] = module.params;
  if (!exportsParam || !requireParam) return null;
  const registrations = uniqueMatches(module.body, new RegExp(
    `(?<![\\w$.])${escapeRegExp(requireParam)}\\.d\\(${escapeRegExp(exportsParam)},\\{\\},\\{`, "g"));
  if (registrations.length > 1) return null;
  if (registrations.length === 0) return [];
  const open = registrations[0].index + registrations[0][0].length - 1;
  const close = findMatchingBrace(module.body, open);
  if (close < 0) return null;
  const object = module.body.slice(open, close + 1);
  return uniqueMatches(object, new RegExp(
    `(?:\\{|,)(${RSPACK_IDENT}):${escapeRegExp(local)}(?=[,}])`, "g"))
    .filter(match => findMatchingBrace(`${object.slice(0, match.index + 1)}}`, 0) === match.index + 1)
    .map(match => match[1]);
}

const WORKBENCH_TERMINAL_MARKER = "codex-linux-workbench-terminal-binding";

function preserveWorkbenchTerminalAttachment(managerBody) {
  const matches = uniqueMatches(managerBody, new RegExp(
    `(?<prefix>addSessionForConversation\\((?<key>${RSPACK_IDENT}),(?<id>${RSPACK_IDENT})=this\\.makeId\\(\\),(?<options>${RSPACK_IDENT})\\)\\{return this\\.setSessionMapping\\(\\k<id>,\\k<key>,\\k<options>\\),)` +
    `(?<guard>this\\.startedSessionIds\\.has\\(\\k<id>\\)\\|\\|\\()?` +
    `(?<reset>this\\.attachedSessionIds\\.delete\\(\\k<id>\\),this\\.screens\\.delete\\(\\k<id>\\))` +
    `(?<close>\\))?,\\k<id>\\}`, "g"));
  if (matches.length !== 1) return null;
  const { prefix, guard, reset, close, id } = matches[0].groups;
  if (!!guard !== !!close) return null;
  if (guard) return managerBody;
  // Workbench can register a session after its host attachment event. Clearing
  // the renderer flag at that point queues every key until an event that will
  // never arrive, because the terminal panel sees the session as already started.
  return managerBody.replace(matches[0][0], `${prefix}this.startedSessionIds.has(${id})||(${reset}),${id}}`);
}

function patchWorkbenchTerminalModules(managerBody, workbenchBody, managerRef) {
  const attachmentPatch = preserveWorkbenchTerminalAttachment(managerBody);
  if (attachmentPatch === null) return null;
  if (managerBody.includes(WORKBENCH_TERMINAL_MARKER) || workbenchBody.includes(WORKBENCH_TERMINAL_MARKER)) {
    return countOccurrences(managerBody, WORKBENCH_TERMINAL_MARKER) === 1 &&
      countOccurrences(workbenchBody, WORKBENCH_TERMINAL_MARKER) === 1 &&
      managerBody.includes("codexLinuxWorkbenchTerminals(canonical)") &&
      workbenchBody.includes(`${managerRef}.codexLinuxBindWorkbenchTerminal(`)
      ? { managerBody: attachmentPatch, workbenchBody, alreadyApplied: attachmentPatch === managerBody } : null;
  }
  const sessionMap = "sessionConversations=new Map;";
  const setMapping = uniqueMatches(managerBody,
    new RegExp(`setSessionMapping\\((${RSPACK_IDENT}),(${RSPACK_IDENT}),${RSPACK_IDENT}\\)\\{`, "g"));
  const deleteMapping = uniqueMatches(managerBody,
    new RegExp(`deleteSessionMapping\\((${RSPACK_IDENT}),${RSPACK_IDENT}\\)\\{`, "g"));
  const route = uniqueMatches(workbenchBody, new RegExp(
    `case["\\x60]local-thread["\\x60]:\\{[^;]{0,700};return\\{conversationId:${RSPACK_IDENT}\\.${RSPACK_IDENT}\\((?<scope>${RSPACK_IDENT}),\\k<scope>\\.value\\.conversationId\\),`, "g"));
  const claim = uniqueMatches(workbenchBody, new RegExp(
    `${escapeRegExp(managerRef)}\\.claimPreloadedSessionForConversation\\((?<target>${RSPACK_IDENT})\\.conversationId,(?<id>${RSPACK_IDENT})\\)`, "g"));
  if (countOccurrences(managerBody, sessionMap) !== 1 || setMapping.length !== 1 ||
      deleteMapping.length !== 1 || route.length !== 1 || claim.length !== 1) return null;

  const registry = `
    /*${WORKBENCH_TERMINAL_MARKER}*/
    codexLinuxWorkbenchBindings = new Map();
    codexLinuxBindWorkbenchTerminal(canonical, conversation, id) {
      const key = String(conversation);
      if (typeof canonical === "string" && this.sessionConversations.get(id) === key)
        this.codexLinuxWorkbenchBindings.set(id, { canonical, key, id });
    }
    codexLinuxWorkbenchTerminals(canonical) {
      return [...this.codexLinuxWorkbenchBindings.values()].filter(
        entry => entry.canonical === canonical && this.sessionConversations.get(entry.id) === entry.key);
    }
  `;
  const [set, setId, setKey] = setMapping[0];
  const [remove, removeId] = deleteMapping[0];
  const { scope } = route[0].groups;
  const { target, id } = claim[0].groups;
  return {
    alreadyApplied: false,
    managerBody: attachmentPatch.replace(sessionMap, sessionMap + registry)
      .replace(set, set + `if(this.codexLinuxWorkbenchBindings.get(${setId})?.key!==String(${setKey}))this.codexLinuxWorkbenchBindings.delete(${setId});`)
      .replace(remove, remove + `this.codexLinuxWorkbenchBindings.delete(${removeId});`),
    workbenchBody: workbenchBody.replace(route[0][0],
      route[0][0] + `/*${WORKBENCH_TERMINAL_MARKER}*/codexLinuxCanonicalThreadId:${scope}.value.conversationId,`)
      .replace(claim[0][0],
        `${managerRef}.codexLinuxBindWorkbenchTerminal(${target}.codexLinuxCanonicalThreadId,${target}.conversationId,${id}),${claim[0][0]}`),
  };
}

// Official 26.1201 no longer writes the reverse thread mapping directly beside
// the early return. It writes from a nested request function that receives the
// client id on an options object: `fn(e,t,C)` with `C={clientThreadId:<client>,...}`
// and destructures `{clientThreadId:<alias>}` back out. Prove that chain, so the
// written client is the same value the early return checked.
function rspackReverseWriteProved(body, { scope, reverse, client, server }) {
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const writes = [...body.matchAll(new RegExp(
    `${escapeRegExp(scope)}\\.set\\(${escapeRegExp(reverse)},(${RSPACK_IDENT}),${escapeRegExp(server)}\\)`, "g"))];
  if (writes.length !== 1) return false;
  const alias = writes[0][1];
  const headers = [...body.matchAll(new RegExp(
    `function\\((${RSPACK_IDENT}),(${RSPACK_IDENT}),(${RSPACK_IDENT})\\)\\{let\\{clientThreadId:${escapeRegExp(alias)}(?:,[\\w$:,]*)?\\}=\\3[,;]`, "g"))];
  const holders = [...body.matchAll(new RegExp(
    `(?<![\\w$])(${RSPACK_IDENT})=\\{clientThreadId:${escapeRegExp(client)},`, "g"))];
  if (holders.length !== 1) return false;
  const holder = holders[0][1];
  // The write and the holder invocation must belong to the same function: the
  // write sits inside the header function's body and the call to the checked
  // holder directly follows that function's closing brace.
  const invocation = new RegExp(`^\\}\\(${RSPACK_IDENT},${RSPACK_IDENT},${escapeRegExp(holder)}\\)`);
  const invoked = headers.filter((header) => {
    const open = header.index + header[0].indexOf("){") + 1;
    const close = findMatchingBrace(body, open);
    return typeof close === "number" && close > open &&
      writes[0].index > open && writes[0].index < close &&
      invocation.test(body.slice(close));
  });
  return invoked.length === 1;
}

// The manager keeps the last 16e3 characters of each session and derives the
// screen state from the output on either side of that cut. Every one of those
// literals must move to the larger capacity together, or the retained buffer and
// the screen state would describe different ranges. Match each owner exactly and
// return how many literals they hold; a missing or repeated owner returns null.
function snapshotCapacityLiteralCount(body) {
  const id = RSPACK_IDENT;
  const limit = `(?:16e3|${TERMINAL_SNAPSHOT_CAPACITY}(?:\\/\\*${SNAPSHOT_CAPACITY_MARKER}\\*\\/)?)`;
  const owners = [
    // Screen state for a whole buffer: before the cut, then after it.
    [`let (${id})=(${id})\\(\\{\\},(${id})\\.slice\\(0,-${limit}\\)\\),${id}=\\2\\(\\1,\\3\\.slice\\(-${limit}\\)\\);`, 2],
    // The retained tail.
    [`function ${id}\\((${id})\\)\\{if\\(\\1\\.length<=${limit}\\)return \\1;let ${id}=\\1\\.slice\\(-${limit}\\);`, 2],
    // Append: clear offsets shift by exactly the characters that fall off.
    // Official 26.1215 simplifies the remaining-room calculation to a single
    // `Math.max(0, 16e3 - (buffer.length + (pending?.length ?? 0)))` literal.
    [[
      [`(${id})=Math\\.min\\(${limit},${id}\\.buffer\\.length\\+\\(${id}\\?\\.length\\?\\?0\\)\\),${id}=this\\.sessionScreens\\(${id}\\),` +
        `(${id})=Math\\.max\\(0,\\1\\+${id}\\.length-${limit}\\);if\\(\\2>0&&this\\.shiftClearOffsets\\(`, 2],
      [`(${id})=Math\\.max\\(0,${limit}-\\(${id}\\.buffer\\.length\\+\\(${id}\\?\\.length\\?\\?0\\)\\)\\),${id}=this\\.sessionScreens\\(${id}\\),` +
        `(${id})=(${id})\\.length>\\1;if\\(\\2&&this\\.shiftClearOffsets\\(${id},\\1-\\3\\.length\\),`, 1],
    ]],
    // Append: output that replaces the whole tail.
    [`(${id})\\.length>=${limit}\\)\\{let ${id}=${id}\\(\\1\\);(${id})\\.start=${id}\\(\\2\\.end,\\1\\.slice\\(0,-${limit}\\)\\)`, 2],
    // Append: pending output is folded in once it could fill the tail.
    [`\\((${id})\\.length>=${limit}\\|\\|\\1\\.chunks\\.length>=64\\)&&this\\.readSessionSnapshot\\(`, 1],
    // Read: fold pending output into the tail.
    [`(${id})\\.start=${id}\\(\\1\\.start,(${id})\\.slice\\(0,-${limit}\\)\\);let ${id}=\\{\\.\\.\\.${id},buffer:${id}\\(\\2\\),truncated:\\2\\.length>${limit}\\}`, 2],
    // Replace: a restored buffer.
    [`truncated:${id}\\.length>${limit}\\}\\),this\\.notifySessionSnapshotListeners\\(`, 1],
  ];
  let literals = 0;
  for (const entry of owners) {
    if (Array.isArray(entry[0])) {
      const matched = entry[0].filter(([pattern]) => uniqueMatches(body, new RegExp(pattern, "g")).length === 1);
      if (matched.length !== 1) return null;
      literals += matched[0][1];
    } else {
      const [pattern, held] = entry;
      if (uniqueMatches(body, new RegExp(pattern, "g")).length !== 1) return null;
      literals += held;
    }
  }
  return literals;
}

function applyMultiTerminalRspackAssets(extractedDir) {
  const { findMainProcessChunks, listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
  const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const assets = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const asset = readAsset(assetsDir, name);
    if (["Read the current app terminal output", "executeDynamicToolCallRequest:",
      "appendSnapshotBuffer", "App actions are unavailable in this host", "getThreadScopeRouteId:()=>",
      "claimPreloadedSessionForConversation("].some(needle => asset.source.includes(needle))) assets.push(asset);
  }
  if (assets.length === 0) return null;
  const modules = assets.flatMap(asset => rspackModules(asset.source).map(module => ({ ...module, asset })));
  const terminals = modules.filter(module => module.body.includes('"read_thread_terminal"') &&
    module.body.includes("Read the current app terminal output"));
  const executions = modules.filter(module => /executeDynamicToolCallRequest:\(\)=>/.test(module.body));
  const fail = reason => ({ matched: 0, changed: 0, reason });
  if (terminals.length !== 1 || executions.length !== 1) return fail("Rspack terminal owners not unique");
  const terminal = terminals[0], execution = executions[0];
  const { findRspackTerminalExports } = require("../../scripts/patches/lib/rspack-terminal.js");
  const terminalExports = findRspackTerminalExports(terminal);
  if (!terminalExports) return fail("Rspack terminal exports unavailable");
  const execAlias = rspackImport(execution, terminal.id);
  const initialCandidates = modules.flatMap(module => {
    const alias = rspackImport(module, terminal.id);
    const listAnchor = alias && rspackToolListAnchor(module, alias, terminalExports.schemaExport);
    return listAnchor ? [{ module, listAnchor }] : [];
  });
  if (!execAlias || initialCandidates.length !== 1) return fail("Rspack terminal imports unavailable");
  const { module: initial, listAnchor } = initialCandidates[0];
  const terminalRef = `${execAlias}.${terminalExports.nameExport}`;
  const casePattern = new RegExp(
    `case (?<toolNameVar>${RSPACK_IDENT}\\.${RSPACK_IDENT}):\\{(?:var ${RSPACK_IDENT}(?:,${RSPACK_IDENT})*;)?` +
    `let (?<conversationVar>${RSPACK_IDENT})=(?<normalizeFn>${RSPACK_IDENT}\\.${RSPACK_IDENT})` +
    `\\((?<threadVar>${RSPACK_IDENT})\\);(?<resultVar>${RSPACK_IDENT})=await \\(` +
    `${RSPACK_IDENT}=(?<callVar>${RSPACK_IDENT})\\.arguments,${RSPACK_IDENT}=(?<scopeVar>${RSPACK_IDENT})\\.get` +
    `\\((?<mappingVar>${RSPACK_IDENT}\\.${RSPACK_IDENT}),\\k<conversationVar>\\)\\?\\?\\k<conversationVar>,`, "g");
  const cases = uniqueMatches(execution.body, casePattern).filter(match => match.groups.toolNameVar === terminalRef);
  if (cases.length !== 1) return fail("Rspack terminal dispatch case unavailable");
  const handler = cases[0].groups;
  const nativeCaseEnd = execution.body.indexOf(";break}case ", cases[0].index);
  const nativeCase = execution.body.slice(cases[0].index, nativeCaseEnd);
  const managerMatches = uniqueMatches(nativeCase, /([A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*)\.getSnapshotForConversation\(/g);
  if (nativeCaseEnd < 0 || managerMatches.length !== 1) return fail("Rspack terminal manager unavailable");
  const managerVar = managerMatches[0][1], [managerAlias, managerKey] = managerVar.split(".");
  const importId = alias => {
    const matches = uniqueMatches(execution.body, new RegExp(`(?<![\\w$])${escapeRegExp(alias)}=${escapeRegExp(execution.params[2])}\\("([^"]+)"\\)`, "g"));
    return matches.length === 1 ? matches[0][1] : null;
  };
  const managerId = importId(managerAlias), mappingAlias = handler.mappingVar.split(".")[0];
  const mappingId = importId(mappingAlias);
  const managerOwners = modules.filter(module => module.id === managerId && module.body.includes("appendSnapshotBuffer"));
  const mappingOwners = modules.filter(module => module.id === mappingId && module.body.includes("clientThreadId"));
  if (managerOwners.length !== 1 || mappingOwners.length !== 1) return fail("Rspack manager or mapping owner unavailable");
  const manager = managerOwners[0], mapping = mappingOwners[0];
  const managerLocal = uniqueMatches(manager.body,
    new RegExp(`(?:\\{|,)${escapeRegExp(managerKey)}:\\(\\)=>(${RSPACK_IDENT})(?=[,}])`, "g"));
  if (managerLocal.length !== 1 || !new RegExp(`(?<![\\w$])${escapeRegExp(managerLocal[0][1])}=new class\\{`).test(manager.body) ||
      !requiredContractNeedles.slice(0, 19).every(needle => manager.body.includes(needle)) ||
      !SPLIT_MANAGER_NEEDLES.every(needle => manager.body.includes(needle))) return fail("Rspack terminal manager contract changed");
  const main = findMainProcessChunks(extractedDir);
  const exactHost = main !== null || manager.body.includes("handleHostEvent");
  let hostWrite = null;
  const workbenchPatches = [];
  if (exactHost) {
    const candidates = main?.chunks.map(name => readAsset(main.buildDir, name))
      .filter(asset => asset.source.includes("this.terminalManager.write(this.origin,") ||
        asset.source.includes("this.codexLinuxTerminalBindings")) ?? [];
    if (candidates.length !== 1) return fail("Rspack terminal host owner not unique");
    const host = candidates[0], patched = patchTerminalHost(host.source);
    if (patched === null) return fail("Rspack terminal host lifecycle contract changed");
    hostWrite = { ...host, dir: main.buildDir, patched };
    const workbenchOwners = modules.filter(module => module.body.includes("claimPreloadedSessionForConversation(") &&
      module.body.includes("onNewTerminalTab:"));
    if (new Set(workbenchOwners.map(module => module.id)).size !== 1)
      return fail("Rspack terminal Workbench owner not unique");
    // Different renderer entry points carry copies of the same Workbench module.
    for (const workbench of workbenchOwners) {
      const alias = rspackImport(workbench, manager.id);
      if (!alias) return fail("Rspack terminal Workbench manager unavailable");
      const patch = patchWorkbenchTerminalModules(manager.body, workbench.body, `${alias}.${managerKey}`);
      if (!patch) return fail("Rspack terminal Workbench binding contract changed");
      workbenchPatches.push({ workbench, ...patch });
    }
  }
  const reverseMatches = uniqueMatches(mapping.body,
    /if\((?<scope>[\w$]+)\.get\((?<reverse>[\w$]+),(?<client>[\w$]+)\)!==(?<server>[\w$]+)\|\|[^;]{0,150}?\.clientThreadId!==\k<client>\)/g);
  reverseMatches.push(...uniqueMatches(mapping.body,
    /(?<linked>[\w$]+)=[\w$]+\((?<route>[\w$]+),(?<host>[\w$]+)\)\?\.clientThreadId===(?<client>[\w$]+)\|\|null==\k<host>&&\k<route>\?\.byHost!=null&&null!=[\w$]+\((?<scope>[\w$]+)\.get,(?<server>[\w$]+),\k<client>\);if\(\k<scope>\.get\((?<reverse>[\w$]+),\k<client>\)===\k<server>&&\k<linked>\)return;/g));
  if (reverseMatches.length !== 1) return fail("Rspack reverse thread mapping unavailable");
  const reverse = reverseMatches[0].groups;
  if (!rspackReverseWriteProved(mapping.body, reverse))
    return fail("Rspack reverse thread mapping changed");
  const reverseExport = rspackExport(mapping.body, reverse.reverse);
  if (!reverseExport) return fail("Rspack reverse thread mapping is not exported");
  const summaryOwners = modules.filter(module => module.id !== execution.id && module.asset.assetName === execution.asset.assetName &&
    module.body.includes(".appServices.appActions") &&
    (module.body.includes("App actions are unavailable in this host") || module.body.includes('"actionsUnavailable"')) &&
    module.body.includes(".runInPrimaryWindow("));
  if (summaryOwners.length !== 1) return fail("Rspack primary-window runner unavailable");
  const summary = summaryOwners[0];
  const runnerMatches = uniqueMatches(summary.body, new RegExp(
    `function (${RSPACK_IDENT})\\(${RSPACK_IDENT},\\{sourceHostId:${RSPACK_IDENT},sourceThreadId:${RSPACK_IDENT}\\}=\\{\\}\\)` +
    `\\{let ${RSPACK_IDENT}=${RSPACK_IDENT}\\.appServices\\.appActions;[^{}]{0,200}return ${RSPACK_IDENT}\\.runInPrimaryWindow\\(`, "g"));
  const inlineRunners = uniqueMatches(summary.body, new RegExp(
    `(?<![\\w$.])${escapeRegExp(summary.params[2])}\\.d\\(${escapeRegExp(summary.params[1])},\\{\\},\\{` +
    `(?<exportName>${RSPACK_IDENT}):function\\((?<action>${RSPACK_IDENT}),` +
    `\\{sourceHostId:(?<host>${RSPACK_IDENT}),sourceThreadId:(?<thread>${RSPACK_IDENT})\\}=\\{\\}\\)` +
    `\\{let (?<service>${RSPACK_IDENT})=${RSPACK_IDENT}\\.appServices\\.appActions;` +
    `if\\(null==\\k<service>\\)throw (?:Error\\("App actions are unavailable in this host"\\)|${RSPACK_IDENT}\\.${RSPACK_IDENT}\\("actionsUnavailable"\\));` +
    `return \\k<service>\\.runInPrimaryWindow\\(\\{action:\\k<action>,` +
    `sourceHostId:\\k<host>,sourceThreadId:\\k<thread>\\}\\)\\}`, "g"));
  const summaryAlias = rspackImport(execution, summary.id);
  const namedValues = runnerMatches.length === 1 ? rspackValueExports(summary, runnerMatches[0][1]) : [];
  if (runnerMatches.length > 1 || inlineRunners.length > 1 || namedValues == null ||
      (runnerMatches.length !== 0 && inlineRunners.length !== 0)) return fail("Rspack primary-window runner import unavailable");
  const namedGetters = runnerMatches.length === 1 ? uniqueMatches(summary.body,
    new RegExp(`(?:\\{|,)(${RSPACK_IDENT}):\\(\\)=>${escapeRegExp(runnerMatches[0][1])}(?=[,}])`, "g")) : [];
  const exports = [...namedGetters.map(match => match[1]), ...namedValues,
    ...inlineRunners.map(match => match.groups.exportName)];
  const summaryExport = exports.length === 1 ? exports[0] : null;
  if (!summaryAlias || !summaryExport) return fail("Rspack primary-window runner import unavailable");
  // The eager names are the Set that the tool-list builder receives as
  // eagerToolNames. The terminal tool is no longer one of its members, so the
  // consumer names the set instead of a member proving it.
  const eagerRefs = uniqueMatches(initial.body, new RegExp(`eagerToolNames:(${RSPACK_IDENT})(?=[,}])`, "g"));
  const eager = eagerRefs.length === 1 ? uniqueMatches(initial.body, new RegExp(
    `(?<![\\w$.])(${escapeRegExp(eagerRefs[0][1])})=new Set\\(\\[([^\\]]{0,8000})\\]\\)`, "g")) : [];
  const allow = uniqueMatches(execution.body, /([A-Za-z_$][\w$]*)=new Set\(\[([^\]]{0,8000})\]\)/g)
    .filter(match => match[2].split(",").includes(terminalRef));
  if (eager.length !== 1 || allow.length !== 1) return fail("Rspack terminal allowlists unavailable");
  const capacityCount = snapshotCapacityLiteralCount(manager.body);
  if (capacityCount === null) return fail("Rspack terminal snapshot capacity changed");
  const marked = [initial.body.includes(PATCH_MARKER), execution.body.includes(PATCH_MARKER),
    manager.body.includes(SNAPSHOT_CAPACITY_MARKER)];
  if (marked.every(Boolean)) {
    const complete = countOccurrences(initial.body, PATCH_MARKER) === 1 &&
      countOccurrences(initial.body, "codexLinuxTerminalToolDefinitions()") === 3 &&
      countOccurrences(execution.body, PATCH_MARKER) === 1 &&
      countOccurrences(execution.body, "codexLinuxTerminalToolNames()") === 2 &&
      (!exactHost || hostWrite.source === hostWrite.patched && workbenchPatches.every(patch => patch.alreadyApplied) &&
        execution.body.includes(`.${TERMINAL_WRITE_METHOD}(`)) &&
      codexLinuxMultiTerminalResultLooksComplete(execution.body) &&
      INJECTED_DISPATCH_CASES.every(([name, fn]) =>
        countOccurrences(execution.body, `case \`${name}\`:`) === 1 &&
        countOccurrences(execution.body, `=await ${fn}(`) === 1) &&
      countOccurrences(manager.body, SNAPSHOT_CAPACITY_MARKER) === 1 &&
      countOccurrences(manager.body, String(TERMINAL_SNAPSHOT_CAPACITY)) === capacityCount &&
      countOccurrences(manager.body, String(TERMINAL_SNAPSHOT_CAPACITY * 2)) === 1;
    return complete ? { matched: 1, changed: 0, layout: "rspack" } : fail("Rspack multi-terminal patch is incomplete");
  }
  if (marked.some(Boolean)) return fail("Rspack multi-terminal patch is partial");
  if (hostWrite && hostWrite.source === hostWrite.patched) return fail("Rspack terminal host patch is partial");
  if (workbenchPatches.some(patch => patch.alreadyApplied)) return fail("Rspack terminal Workbench patch is partial");
  if (countOccurrences(manager.body, "16e3") !== capacityCount || countOccurrences(manager.body, "32e3") !== 1 ||
      !/function [\w$]+\([\w$]+\)\{if\([\w$]+\.length<=16e3\)return [\w$]+;let [\w$]+=[\w$]+\.slice\(-16e3\);return [\w$]+\.length<=32e3\?/.test(manager.body))
    return fail("Rspack terminal snapshot capacity changed");
  let initialBody = initial.body.replace(listAnchor, () => `${listAnchor}codexLinuxTerminalToolDefinitions(),...`);
  initialBody = initialBody.replace(eager[0][0], `${eager[0][1]}=new Set([${eager[0][2]},...codexLinuxTerminalToolDefinitions().map(x=>x.name)])`);
  initialBody = initialBody.slice(0, -1) + ";" + appToolDefinitionsRuntimeSource() + "}";
  let executionBody = execution.body.replace(allow[0][0], `${allow[0][1]}=new Set([${allow[0][2]},...codexLinuxTerminalToolNames()])`);
  executionBody = executionBody.replace(`case ${terminalRef}:`, injectedDispatchCases(handler, `${mappingAlias}.${reverseExport}`) + `case ${terminalRef}:`);
  executionBody = executionBody.slice(0, -1) + ";" + executionRuntimeSource({ managerVar,
    reverseMappingVar: `${mappingAlias}.${reverseExport}`, summaryRunner: `(0,${summaryAlias}.${summaryExport})`, exactHost }) + "}";
  let managerBody = (workbenchPatches[0]?.managerBody ?? manager.body).replace("16e3", `${TERMINAL_SNAPSHOT_CAPACITY}/*${SNAPSHOT_CAPACITY_MARKER}*/`)
    .replaceAll("16e3", String(TERMINAL_SNAPSHOT_CAPACITY)).replace("32e3", String(TERMINAL_SNAPSHOT_CAPACITY * 2));
  const grouped = new Map();
  const edits = [[initial, initialBody], [execution, executionBody], [manager, managerBody]];
  for (const patch of workbenchPatches) edits.push([patch.workbench, patch.workbenchBody]);
  for (const [module, body] of edits) {
    if (!grouped.has(module.asset.assetName)) grouped.set(module.asset.assetName, { ...module.asset, edits: [] });
    grouped.get(module.asset.assetName).edits.push({ start: module.start, end: module.end, body });
  }
  const writes = [...grouped.values()].map(asset => {
    let patched = asset.source;
    for (const edit of asset.edits.sort((a, b) => b.start - a.start))
      patched = patched.slice(0, edit.start) + edit.body + patched.slice(edit.end);
    return { ...asset, patched };
  });
  if (hostWrite) writes.push(hostWrite);
  if (writes.some(asset => !javascriptSourceParses(asset.patched))) return fail("Rspack terminal patch produced invalid JavaScript");
  writeAssetsTogether(assetsDir, writes);
  return { matched: 1, changed: writes.length, layout: "rspack", assetNames: writes.map(asset => asset.assetName) };
}

// Owns the multi-terminal patch for every supported layout. The single-chunk
// layout (through 26.917) is proved and patched in app-initial alone; the
// split layout (26.924) is proved across app-initial, app-shared, and the
// execution chunk that exports the dynamic-tool dispatcher.
function applyMultiTerminalToolsLinuxAssets(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) {
    recordStrategy("multi-terminal-app-tools", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  }
  const names = fs.readdirSync(assetsDir).sort();
  const appNames = names.filter((name) => APP_ASSET_PATTERN.test(name));
  if (appNames.length !== 1) {
    const rspack = applyMultiTerminalRspackAssets(extractedDir);
    if (rspack !== null) {
      recordStrategy("multi-terminal-app-tools", rspack.changed ? "upstream" : rspack.reason ? "none" : "already-applied");
      return rspack;
    }
    recordStrategy("multi-terminal-app-tools", "none");
    return { matched: appNames.length, changed: 0, reason: "app-initial bundle not unique" };
  }
  const app = readAsset(assetsDir, appNames[0]);

  const singleChunk = uniqueMatches(app.source, readTerminalHandlerPattern).length > 0 ||
    app.source.includes("codexLinuxListThreadTerminals");
  if (singleChunk) {
    const patched = applyMultiTerminalToolsLinuxPatch(app.source);
    if (patched !== app.source) {
      writeAssetsTogether(assetsDir, [{ ...app, patched }]);
      recordStrategy("multi-terminal-app-tools", "upstream");
      return { matched: 1, changed: 1, layout: "single-chunk", assetNames: [app.assetName] };
    }
    const complete = countOccurrences(app.source, PATCH_MARKER) === 1 &&
      codexLinuxMultiTerminalResultLooksComplete(app.source);
    recordStrategy("multi-terminal-app-tools", complete ? "already-applied" : "none");
    return {
      matched: 1,
      changed: 0,
      layout: "single-chunk",
      reason: complete ? null : "single-chunk integrated-terminal contract unavailable",
    };
  }

  const sharedNames = names.filter((name) => SHARED_ASSET_PATTERN.test(name));
  const executionNames = names
    .filter((name) => EXECUTION_ASSET_PATTERN.test(name))
    .filter((name) => readAsset(assetsDir, name).source.includes(EXECUTION_EXPORT_NEEDLE));
  if (sharedNames.length !== 1 || executionNames.length !== 1) {
    recordStrategy("multi-terminal-app-tools", "none");
    return {
      matched: 1,
      changed: 0,
      layout: "split-chunk",
      reason: "app-shared or dynamic-tool execution chunk not unique",
    };
  }
  const assets = {
    app,
    shared: readAsset(assetsDir, sharedNames[0]),
    execution: readAsset(assetsDir, executionNames[0]),
  };
  // Current signed bundles advertise terminal tools in a host-services module,
  // while the terminal schema and the app-action runner have dedicated owners.
  if (uniqueMatches(app.source, readTerminalToolPattern).length === 0) {
    const select = (pattern, predicate) => names.filter(name => pattern.test(name))
      .map(name => readAsset(assetsDir, name)).filter(asset => predicate(asset.source));
    const tools = select(/^initialize-app-host-services-[^.]+\.js$/, source => source.includes("forkThreadEnabled:"));
    const terminal = select(/^thread-terminal-[^.]+\.js$/, source => uniqueMatches(source, readTerminalToolPattern).length === 1);
    const summary = select(/^run-app-action-in-primary-window-[^.]+\.js$/, source => source.includes(".runInPrimaryWindow("));
    if (tools.length !== 1 || terminal.length !== 1 || summary.length !== 1)
      return { matched: 0, changed: 0, reason: "current terminal owners not unique" };
    Object.assign(assets, { tools: tools[0], terminal: terminal[0], summary: summary[0] });
  }
  const patched = applyMultiTerminalToolsLinuxSplitPatch(assets);
  if (patched == null) {
    recordStrategy("multi-terminal-app-tools", "none");
    return {
      matched: 1,
      changed: 0,
      layout: "split-chunk",
      reason: "split integrated-terminal contract unavailable",
    };
  }
  const writes = Object.entries(assets)
    .map(([role, asset]) => ({ ...asset, patched: patched[role] ?? asset.source }))
    .filter(({ source, patched: result }) => result !== source);
  writeAssetsTogether(assetsDir, writes);
  recordStrategy("multi-terminal-app-tools", writes.length === 0 ? "already-applied" : "upstream");
  return {
    matched: 1,
    changed: writes.length,
    layout: "split-chunk",
    assetNames: writes.map(({ assetName }) => assetName),
  };
}

// The descriptor runs in the post-webview phase because the split layout
// needs all three chunks at once. Its order stays ahead of the ACP native
// tool descriptors (20766+), which append cases directly after the same
// read_thread_terminal dispatcher case this patch rewrites.
const descriptors = [
  {
    id: "multi-terminal-app-tools",
    phase: "extracted-app:post-webview",
    order: 20_763,
    ciPolicy: "optional",
    skipDescription: "Linux multi-terminal app tools patch",
    apply: applyMultiTerminalToolsLinuxAssets,
    status: (result, warnings) => ({
      status: result?.changed
        ? "applied"
        : result?.matched === 1 && result?.reason == null
          ? "already-applied"
          : "skipped-optional",
      reason: result?.reason ?? warnings[0] ?? null,
    }),
  },
];

module.exports = {
  PATCH_MARKER,
  SNAPSHOT_CAPACITY_MARKER,
  applyMultiTerminalToolsLinuxAssets,
  applyMultiTerminalToolsLinuxPatch,
  applyMultiTerminalToolsLinuxSplitPatch,
  descriptors,
  preserveWorkbenchTerminalAttachment,
  rspackReverseWriteProved,
  rspackToolListAnchor,
  runtimeSource,
};
