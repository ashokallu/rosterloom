"use strict";

// This file is also staged as nativeSchema patch data. Keep build dependencies
// on patch execution paths so loading its pure exports needs no patch engine.
function recordStrategy(group, strategy) {
  return require("../../scripts/patches/strategy-telemetry.js").recordStrategy(group, strategy);
}

// Codex-facing ACP tools are injected into the app's own dynamic app-tool
// dispatcher. The dispatcher, not model arguments or the ACP panel, supplies
// the source call/host/thread/turn identity. The Electron host still checks
// the owner-committed turn grant and runtime readiness for every action.

const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { ROUTES } = require("./host-main-bridge.js");

const PATCH_MARKER = "codexLinuxAcpNativeAgentToolsV1";
const OPTICS_MARKER = "codexLinuxAcpNativeToolOpticsV1";
const CONTEXT_MARKER = "codexLinuxAcpNativeToolContextV1";
const APP_ASSET_PATTERN = /^app-initial-[^.]+\.js$/;
const ACTIVITY_ASSET_PATTERN = /^agent-activity-item-[^.]+\.js$/;
const CONVERSATION_ASSET_PATTERN = /^[A-Za-z0-9_-]+\.js$/;
const TOOL_ACTIONS = ["codexGrant", "codexGrantChanges", "codexProviderUsage", "codexRefreshAgentModels", "codexStartupStatus", "codexCheckFailedTurns", "codexList", "codexRead", "codexContextOccupancy", "codexPeek", "codexSend", "codexCancel", "codexManageQueued", "codexAutopilot",
  "codexPrepareTransfer", "codexDispatchTransfer", "codexReadTransfer", "codexSettleTransfer",
  "codexHostDiagnosticsGrant", "codexHostDiagnostics", "codexHostDiagnosticsRevoke"];

const terminalDefinitionPattern =
  /(?<toolNameVar>[A-Za-z_$][\w$]*)=`read_thread_terminal`,(?<toolDefinitionVar>[A-Za-z_$][\w$]*)=\{name:\k<toolNameVar>,description:`Read the current app terminal output[^`]*`,inputSchema:\{type:`object`,properties:\{\},additionalProperties:!1\}\}/g;
const terminalHandlerPattern =
  /case (?<toolNameVar>[A-Za-z_$][\w$]*):\{let (?<conversationVar>[A-Za-z_$][\w$]*)=(?<normalizeFn>[A-Za-z_$][\w$]*)\((?<threadVar>[A-Za-z_$][\w$]*)\);(?<resultVar>[A-Za-z_$][\w$]*)=await (?<handlerFn>[A-Za-z_$][\w$]*)\((?<callVar>[A-Za-z_$][\w$]*)\.arguments,(?<scopeVar>[A-Za-z_$][\w$]*)\.get\((?<mappingVar>[A-Za-z_$][\w$]*),\k<conversationVar>\)\?\?\k<conversationVar>\);break\}/g;
const claimPattern =
  /tryClaimExecution\(\{callId:(?<callVar>[A-Za-z_$][\w$]*)\.callId,hostId:(?<hostVar>[A-Za-z_$][\w$]*),threadId:(?<threadVar>[A-Za-z_$][\w$]*),turnId:\k<callVar>\.turnId\}\)/g;
const dispatcherPattern =
  /async function [A-Za-z_$][\w$]*\(\{scope:(?<scopeVar>[A-Za-z_$][\w$]*),serverRequest:(?<requestVar>[A-Za-z_$][\w$]*),hostId:(?<hostVar>[A-Za-z_$][\w$]*),queryClient:[A-Za-z_$][\w$]*,signal:(?<signalVar>[A-Za-z_$][\w$]*),transport:[A-Za-z_$][\w$]*\}\)/g;

function matches(source, pattern) {
  pattern.lastIndex = 0;
  return [...source.matchAll(pattern)];
}

function count(source, needle) {
  return source.split(needle).length - 1;
}

function warn(reason) {
  console.warn(`WARN: ${reason} - skipping ACP native agent tools patch`);
}

function alreadyPatchedCompletely(source) {
  return count(source, PATCH_MARKER) === 1 &&
    count(source, "codexLinuxAcpToolDefinitions()") === 2 &&
    count(source, "codexLinuxAcpToolNames()") === 2 &&
    source.includes('codexLinuxAcpToolCallWithAbort("codexObserve",') &&
    TOOL_ACTIONS.every((action) => source.includes(
      `codexLinuxAcpToolCallWithAbort(${JSON.stringify(action)},`,
    ));
}

// Only task-bound result metadata and the host's own `display` account -- a
// title and, when there is one, a bounded body such as the agent's reply --
// survive the signed renderer's dynamic-tool activity overlay. Raw message
// arrays never persist: only the exact prompt's bounded heading and role do.
// The body is composed by the host; the model-facing `report` is
// not rendered at all. This function is injected into signed bundles by
// source text, so every bound it uses is written inline.
function codexLinuxAcpActionTitle(value) {
  if (typeof value !== "string" || value.length > 65536) return null;
  value = value.replace(/^\uFEFF/, "");
  // Initial host prompts may wrap the assignment in host workspace context.
  if ((value.startsWith("Host-bound project context:\n") || value.startsWith("Host-bound workspace context:\n")) && value.includes("\nTask:\n")) {
    value = value.slice(value.indexOf("\nTask:\n") + 7);
  }
  // Internal role markers are not part of a human title. The host's own
  // activity heading and the ACP Sessions title already strip the
  // "[role:<role>]", "[task:<role>]" and bare "[<role>]" forms; this injected
  // copy has to do the same because it reads the raw prompt argument. A
  // marker-only line becomes empty and the next real line is the title.
  const marker = /^\[(?:role:|task:)?(?:investigator|planner|architect|workhorse|critic|code-reviewer)\](?:\s+|$)/i;
  const lines = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "")
    .split(/\r?\n/).map((part) => part.trim().replace(marker, ""));
  const first = lines.findIndex((part) => part.trim().length > 0);
  if (first < 0) return null;
  // Council briefs start with role frontmatter. Their body describes the role,
  // not the current assignment, so no line in that brief is a task title.
  if (lines[first].trim() === "---" &&
      /^role:\s*(investigator|planner|architect|workhorse|critic|code-reviewer)\s*$/.test(
        lines.slice(first + 1).find((part) => part.trim())?.trim() ?? "")) return null;
  const divider = /^([*_-])(?:\s*\1){2,}\s*$/;
  const line = lines.slice(first).find((part) => part.trim() && !divider.test(part.trim()));
  const title = line?.trim().replace(/^#{1,6}\s+/, "").replace(/\s+/g, " ").trim();
  if (!title) return null;
  if (title.length <= 120) return title;
  const end = /[\uD800-\uDBFF]/.test(title[118]) ? 118 : 119;
  return title.slice(0, end) + "…";
}

function codexLinuxAcpPurposeTitle(label) {
  if (typeof label !== "string") return null;
  return codexLinuxAcpActionTitle(label.replace(
    /^\[(?:role:|task:)?(?:investigator|planner|architect|workhorse|critic|code-reviewer)\]\s*/i, ""));
}

function codexLinuxAcpOpticsProjection(payload, tool) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const safe = (value, max) => typeof value === "string" && value.length > 0 &&
    value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
  const display = (value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const title = typeof value.title === "string"
      ? value.title.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
    if (title.length === 0 || title.length > 200) return null;
    const text = typeof value.body === "string"
      ? value.body.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim() : "";
    const body = text.length === 0 ? null : text.length > 1600 ? text.slice(0, 1599) + "…" : text;
    return { title, body, agent: safe(value.agent, 128) };
  };
  const status = (value) => typeof value === "string" &&
    /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;
  const child = payload.child !== null && typeof payload.child === "object" &&
    !Array.isArray(payload.child) ? payload.child : null;
  const observation = tool === "acp_observe_child_task" && payload.observation &&
    typeof payload.observation === "object" && !Array.isArray(payload.observation)
    ? payload.observation : null;
  const peek = tool === "acp_peek_child_task" && payload.peek &&
    typeof payload.peek === "object" && !Array.isArray(payload.peek)
    ? payload.peek : null;
  const messages = Array.isArray(child?.messages) && child.messages.length <= 10000 ? child.messages : null;
  const promptId = safe(child?.lastActivity?.messageId, 256);
  const prompt = promptId ? messages?.find((entry) => entry?.messageId === promptId &&
    ["codex", "user"].includes(entry.actor)) : null;
  const initialPrompt = prompt && messages?.find((entry) =>
    entry?.actor === "codex" || entry?.actor === "user") === prompt;
  const history = Array.isArray(child?.continuity?.history) && child.continuity.history.length <= 64
    ? child.continuity.history : [];
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const role = prompt ? history.find((entry) => entry?.messageId === promptId)?.role : null;
  const projected = {
    ok: payload.ok === true ? true : payload.ok === false ? false : null,
    code: status(payload.code),
    childId: safe(payload.childId ?? child?.childId ?? observation?.childId ?? peek?.childId, 256),
    status: status(payload.status ?? child?.status ?? observation?.status ?? peek?.status),
    agentKind: safe(payload.agentKind ?? child?.agentKind ?? observation?.agentKind ?? peek?.agentKind, 128),
    modelId: safe(child?.modelId, 256),
    effortId: child?.effortId === "" ? "" : safe(child?.effortId, 256),
    label: safe(payload.label ?? child?.label, 160),
    actionTitle: prompt ? (initialPrompt ? codexLinuxAcpPurposeTitle(child?.label) ||
      codexLinuxAcpActionTitle(prompt.text) : codexLinuxAcpActionTitle(prompt.text)) :
      observation ? codexLinuxAcpActionTitle(observation.actionTitle) :
      peek ? codexLinuxAcpActionTitle(peek.actionTitle) : null,
    councilRole: roles.includes(role) ? role :
      observation && roles.includes(observation.councilRole) ? observation.councilRole :
      peek && roles.includes(peek.councilRole) ? peek.councilRole : null,
    reopenedFromChildId: safe(payload.reopenedFromChildId ?? child?.reopenedFromChildId, 256),
    messageCount: messages?.length ?? null,
    agentReplyCount: messages?.filter((entry) => entry?.actor === "agent").length ?? null,
    childCount: Array.isArray(payload.children) && payload.children.length <= 10000 ? payload.children.length : null,
    cancelState: payload.code === "turn_cancelled" ?
      payload.message === "The exact ACP child was cancelled." ? "confirmed" :
      payload.message === "The invoking turn was cancelled; ACP child cancellation is not confirmed." ? "unconfirmed" :
      payload.message === "The invoking turn was cancelled before ACP dispatch." ? "before-dispatch" : null : null,
    agents: null,
    display: display(payload.display),
  };
  if (tool === "acp_get_turn_grant" && Array.isArray(payload.agents) && payload.agents.length <= 64) {
    projected.agents = payload.agents.map((agent) => ({
      kind: safe(agent?.kind, 128), modelId: safe(agent?.modelId, 256),
      effortId: agent?.effortId === "" ? "" : safe(agent?.effortId, 256),
      allowedReasoningEfforts: Array.isArray(agent?.allowedReasoningEfforts) && agent.allowedReasoningEfforts.length <= 33
        ? agent.allowedReasoningEfforts.map(id => safe(id, 256)).filter(id => id !== null) : [],
    })).filter((agent) => agent.kind !== null && agent.modelId !== null && agent.effortId !== null);
  }
  if (tool === "acp_get_grant_changes" && !projected.display && payload.changes?.baseline === "unavailable") {
    projected.display = display({ title: "Previous ACP grant unavailable for comparison",
      body: payload.changes.notice ?? "The previous grant was not recorded; changes cannot be determined." });
  }
  return projected;
}

// The result record outlives the turn. A history-hydrated dynamic-tool row
// carries no result for these tools (the signed app keeps `contentItems` and
// `success` only for create_thread and handoff_thread), so once the live turn
// state is gone the row's account of a call is this record or nothing. The
// five-minute, process-lifetime cache made every ACP row in a finished turn
// read "no host result". Entries are scope-exact (host, thread, turn), hold
// the projection only (scalars, plus the host's `display` object of scalars),
// and persist in the renderer's own profile storage under
// "codexLinuxAcpNativeToolResults.v1": at most 256 records, each kept 30 days.
// These functions are injected into signed bundles by source text, so the
// key and bounds are written inline rather than shared constants.
function codexLinuxAcpOpticsCache() {
  let cache = globalThis.__codexLinuxAcpNativeToolResults;
  if (cache instanceof Map) return cache;
  cache = globalThis.__codexLinuxAcpNativeToolResults = new Map();
  try {
    const raw = globalThis.localStorage?.getItem("codexLinuxAcpNativeToolResults.v1");
    const stored = typeof raw === "string" && raw.length <= 1024 * 1024 ? JSON.parse(raw) : null;
    if (!Array.isArray(stored)) return cache;
    const now = Date.now();
    for (const entry of stored.slice(-256)) {
      const [callId, record] = Array.isArray(entry) ? entry : [];
      const view = record?.view;
      if (typeof callId !== "string" || callId.length === 0 || callId.length > 256 ||
          record === null || typeof record !== "object" || typeof record.tool !== "string" ||
          !Array.isArray(record.scope) || record.scope.length !== 3 ||
          record.scope.some((part) => typeof part !== "string" || part.length === 0 || part.length > 256) ||
          typeof record.expiresAtMs !== "number" || record.expiresAtMs <= now ||
          !(view === null || (typeof view === "object" && !Array.isArray(view) &&
            Object.values(view).every((value) => value === null || Array.isArray(value) ||
              ["string", "number", "boolean"].includes(typeof value) ||
              (typeof value === "object" && Object.values(value).every((field) => field === null ||
                ["string", "number", "boolean"].includes(typeof field))))))) continue;
      cache.set(callId, { tool: record.tool, view, tooLarge: record.tooLarge === true,
        scope: record.scope, expiresAtMs: record.expiresAtMs });
    }
  } catch {}
  return cache;
}
function codexLinuxAcpPersistOptics(cache) {
  try { globalThis.localStorage?.setItem("codexLinuxAcpNativeToolResults.v1", JSON.stringify([...cache])); } catch {}
}

function codexLinuxAcpRememberOptics(result, source, tool) {
  const callId = source?.callId;
  if (typeof callId !== "string" || callId.length === 0 || callId.length > 256) return;
  const scope = [source?.hostId, source?.threadId, source?.turnId];
  if (scope.some((part) => typeof part !== "string" || part.length === 0 || part.length > 256)) return;
  if (globalThis.__codexLinuxAcpOpticsCacheDisabled === true) return;
  let seen = globalThis.__codexLinuxAcpOpticsSeenScopes;
  if (!(seen instanceof Map)) seen = globalThis.__codexLinuxAcpOpticsSeenScopes = new Map();
  const previousScope = seen.get(callId);
  if (seen.has(callId)) {
    if (previousScope === null) return;
    if (previousScope.some((part, index) => part !== scope[index])) {
      // Keep the collision tombstone for the renderer lifetime, even after
      // the short result entry expires or is evicted.
      seen.set(callId, null);
      globalThis.__codexLinuxAcpNativeToolResults?.delete(callId);
      return;
    }
  } else {
    if (seen.size >= 4096) {
      // Identity history must not be evicted: older activity rows may still
      // exist. Exhaustion disables the optional cache, not host tool calls.
      globalThis.__codexLinuxAcpOpticsCacheDisabled = true;
      globalThis.__codexLinuxAcpNativeToolResults?.clear();
      return;
    }
    seen.set(callId, scope);
  }
  let view = null;
  let tooLarge = false;
  const raw = Array.isArray(result?.contentItems) ?
    result.contentItems.find((item) => item?.type === "inputText")?.text : null;
  if (typeof raw === "string") {
    if (raw.length > 4 * 1024 * 1024) tooLarge = true;
    else try { view = codexLinuxAcpOpticsProjection(JSON.parse(raw), tool); } catch {}
  }
  const now = Date.now();
  const cache = codexLinuxAcpOpticsCache();
  for (const [key, record] of cache) if (record?.expiresAtMs <= now) cache.delete(key);
  cache.delete(callId);
  // The native row supplies its task context through the signed conversation
  // component. A record is shown only to a row in the same task whose context
  // contradicts none of it; the row's turn id is optional, because the signed
  // 26.915 turn component's `turnId` prop is the retry turn id, undefined for
  // every tool row (see applyAcpNativeToolContextSource).
  cache.set(callId, { tool, view, tooLarge, scope, expiresAtMs: now + 30 * 24 * 60 * 60 * 1000 });
  while (cache.size > 256) cache.delete(cache.keys().next().value);
  codexLinuxAcpPersistOptics(cache);
}

function toolRuntimeSource({ requestAsset, requestExportName, requestBinding, requestLoader, routes, parts = "all" }) {
  const names =
    `function codexLinuxAcpToolNames(){return${JSON.stringify(TOOL_CASES.map(([tool]) => tool))}}`;
  let definitions =
    `function codexLinuxAcpToolDefinitions(){let r={readOnlyHint:!0,destructiveHint:!1,idempotentHint:!0,openWorldHint:!1},w={readOnlyHint:!1,destructiveHint:!1,idempotentHint:!1,openWorldHint:!1},d={readOnlyHint:!1,destructiveHint:!0,idempotentHint:!1,openWorldHint:!1};return[` +
    `{name:"acp_get_turn_grant",description:"At task start, inspect this turn's exact ACP agent/model/effort grants and runtime readiness. Refresh on turn or selection changes; the host checks each send. An auto-approved selected council expresses owner intent unless directed otherwise. This read grants no effects. A nonempty agents list is a selection in project and projectless chats. When councilWorkflow.roleIntent.mode is unassigned, coordinate appropriate selected agents using their exact grants. Omit role fields and use the current ACP round-plan approval setting. mainMayExecute does not make the ACP selection empty. If autoApprovePlans:true, proceed within the grant; pending decisions and refusals hold. Otherwise post the ACP round plan and obtain explicit owner approval via request_user_decision in approval mode on its exact trimmed text. Approve dispatches; Decline means Main acts directly; Give feedback revises the plan. Silence and dismissal grant nothing. Missing capability holds dispatch. Main handles mainExecutionRoles and reads their briefs. Unknown seats are not rejections; recheck grant and readiness for dispatch. ACP sessions are never native Codex tasks. Configured seats are eligibility candidates, not role assignments. roleIntent is authoritative: unassigned mode omits council_role. Use the acp-client-orchestration skill. Read-only grants cannot implement edits. Use native task tools for native task requests.",inputSchema:{type:"object",properties:{},additionalProperties:!1},annotations:r},` +
    `{name:"acp_get_grant_changes",description:"On each user prompt, read host-recorded grant changes. New assigned roles or models steer applicable work, including review before build. Missing history is unknown; only the current grant authorizes dispatch.",inputSchema:{type:"object",properties:{},additionalProperties:!1},annotations:r},` +
    `{name:"acp_refresh_agent_models",description:"Refresh a granted agent's runtime and models without a child prompt. Check which exact approved choices are still offered on the current route. A compatible update needs no new grant. This tool preserves model, effort, access and target permissions.",inputSchema:{type:"object",properties:{agent_kind:{type:"string",maxLength:128}},required:["agent_kind"],additionalProperties:!1},annotations:w},` +
    `{name:"acp_check_failed_turns",description:"List failed or recovering ACP sessions across turns in this chat, including scheduled retry times. Read exact children with acp_read_child_task before taking recovery action.",inputSchema:{type:"object",properties:{limit:{type:"integer",minimum:1,maximum:20},offset:{type:"integer",minimum:0,maximum:1000000}},additionalProperties:!1},annotations:r},` +
    `{name:"acp_check_provider_usage",description:"On-demand usage limits for a currently granted Claude Code, Antigravity CLI, Muse Code, Grok Build, or MiniMax Code provider. Returns desktop CLI account usage and reset times when known. The selected ACP session can use a different account. Use only the applicable account to guide a routing choice, and treat unavailable as unknown. Does not prompt a model or launch an ACP session.",inputSchema:{type:"object",properties:{agent_kind:{type:"string",enum:["claude-code","agy","muse","grok-build","mcode"]}},required:["agent_kind"],additionalProperties:!1},annotations:{...r,openWorldHint:!0}},` +
    `{name:"acp_get_session_startup_status",description:"In-flight ACP sends: requested model, phase, elapsed time and known child ID. No journal or provider calls. Empty does not prove non-creation.",inputSchema:{type:"object",properties:{},additionalProperties:!1},annotations:r},` +
    `{name:"acp_list_child_tasks",description:"List this chat's ACP sessions, even deselected agents. Grant required. Use view summary (8 rows by default, max 20), exact roles and agent_kinds, statuses, activity times in Unix milliseconds, and sort to find candidates before pagination. Use session_state all for history. Read one exact child for a continuation decision. Recovery: session_state all, turn_scope all, follow nextOffset until null. Open excludes reconciliation-required; retained failed turns have turnStatus failed and needsAttention. recoveryPending is unconfirmed; read the child first. Absence does not prove non-creation.",inputSchema:{type:"object",properties:{session_state:{type:"string",enum:["open","closed","all"]},turn_scope:{type:"string",enum:["current","all"]},view:{type:"string",enum:["summary","compact","full"]},limit:{type:"integer",minimum:1,maximum:50},offset:{type:"integer",minimum:0,maximum:1000000},activity_after_ms:{type:"integer",minimum:0,description:"Inclusive lower bound in Unix epoch milliseconds on the latest recorded lifecycle, message, or creation time. Polling does not advance it. Sessions without a recorded timestamp are excluded. Must be at or below activity_before_ms if both are set."},activity_before_ms:{type:"integer",minimum:0,description:"Inclusive upper bound in Unix epoch milliseconds on the latest recorded lifecycle, message, or creation time. Sessions without a recorded timestamp are excluded. Must be at or above activity_after_ms if both are set."},roles:{type:"array",minItems:1,maxItems:7,items:{type:"string",enum:["investigator","planner","architect","workhorse","critic","code-reviewer","unassigned"]}},agent_kinds:{type:"array",minItems:1,maxItems:20,items:{type:"string",pattern:"^[a-z][a-z0-9-]{0,63}$"}},statuses:{type:"array",minItems:1,maxItems:9,items:{type:"string",enum:["open","recovering","active","idle","waiting-for-follow-up","failed-turns","failed-unavailable","cancelled","closed-unavailable"]}},sort:{type:"string",enum:["active","activity","message"]}},additionalProperties:!1},annotations:r},` +
    `{name:"acp_read_child_task",description:"Read the exact child with a current grant; no dispatch. Use session_preflight true with child_id for age, usage and continuation readiness without history. For a completed reply use child_id, complete:true and prompt_message_id (receipt messageId) or intent_id. Both selectors must match when supplied together. Check completeResult.identity.promptId and completeResult.complete before handoff. If requiresArtifactRead, read export.artifact.path once (host-chosen private file) and verify its UTF-8 bytes and SHA-256 instead of paging. history_view messages reads journal; timing gives timestamps. Set history_limit, message_actor, max_reply_bytes. Journal messages do not prove delivery. detailsRequired or entriesOmitted means evidence is NOT delivered; metadataIncomplete needs full history.",inputSchema:{type:"object",properties:{child_id:{type:"string"},session_preflight:{type:"boolean"},include_history:{type:"boolean"},history_before_seq:{type:"integer",minimum:1},history_limit:{type:"integer",minimum:1,maximum:128},history_view:{type:"string",enum:["timing","messages"]},message_actor:{type:"string",enum:["all","agent","codex"]},max_reply_bytes:{type:"integer",description:"Maximum UTF-8 bytes for this reply or artifact page.",minimum:2048,maximum:65536},artifact_sha256:{type:"string"},artifact_bytes:{type:"integer",description:"Exact total UTF-8 bytes from artifact metadata; this is not a page size.",minimum:1,maximum:16777216},artifact_offset:{type:"integer",description:"Next UTF-16 character offset from the preceding artifact page.",minimum:0},intent_id:{type:"string",maxLength:128},complete:{type:"boolean"},prompt_message_id:{type:"string",maxLength:256},inventory:{type:"boolean"}},required:[],additionalProperties:!1},annotations:r},` +
    `{name:"acp_read_context_occupancy",description:"Read the exact child's last known context occupancy and its freshness/source. known:true means provider-verified occupancy (context-occupancy meaning or verified ratio); known:false is unknown and must not be inferred from cumulative input, cost or output totals. percent is the verified occupancy; estimatedPercent is the host estimate when present. fresh/stale and compactedSince mark whether a later successful compaction invalidated the reading. autoCompactEligible reports the opt-in 35% at-or-above verified-occupancy rule queued for the next turn; a route without a verified occupancy falls back to the host's labelled last-measured request estimate at a 40% best-effort high-water only when the agent-reported window supplies the denominator (a local model-catalog limit alone is display-only and never schedules), and estimatedPercent carries that estimate. resumeCompactEligible reports the strictly-above-30% verified rule. To compact, send the literal /compact with acp_send_child_task to the same child_id via the normal follow-up path.",inputSchema:{type:"object",properties:{child_id:{type:"string"}},required:["child_id"],additionalProperties:!1},annotations:r},` +
    `{name:"acp_observe_child_task",description:"Observe without prompting or cancelling. Match the returned promptIdentity to the expected prompt before reading its result. On prompt-changed or cursor-reset reconcile the expected prompt first. A group can return authorized ready rows alongside retryable STORE_BUSY memberErrors. For the first ready of several sessions use child_ids (1-8) and until_ready:true; omit wait_seconds for the owner's model-specific wait policy, or set 5-3600 explicitly. Ready rows name their prompt identity, final UTF-8 size and checkout verdict; read each ready child complete:true and use its one-call export, then wait on the rest. Use child_id; cursor alone reads immediately. Eight waiters total; no polling. Current grant required. automaticResume shows retries; inspect held/exhausted sessions. Never auto-resume owner-cancelled sessions or replay uncertain messages; tool-call prompt attribution is a host hint, not verified provider origin; unknown or evicted updates stay unattributed, so silence is not completion.",inputSchema:{type:"object",properties:{child_id:{type:"string"},child_ids:{type:"array",minItems:1,maxItems:8,uniqueItems:!0,items:{type:"string"}},cursor:{type:"string",maxLength:256},wait_seconds:{type:"integer",minimum:5,maximum:3600},until_ready:{type:"boolean"}},additionalProperties:!1},annotations:r},` +
    `{name:"acp_peek_child_task",description:"Glance without waiting, prompting or cancelling. Returns phase, bounded tool kind/status, recent progress (limit_events, max 20) and output bytes only; never response, arguments, tool text or reasoning. Not final evidence; use observe then read.",inputSchema:{type:"object",properties:{child_id:{type:"string"},limit_events:{type:"integer",minimum:1,maximum:20}},required:["child_id"],additionalProperties:!1},annotations:r},` +
    `{name:"acp_send_child_task",description:"Send to an owner-granted exact ACP tuple, not a native task. Session status and prompt state are separate. For a nonterminal receipt observe the exact child and keep the expected prompt identity. Reconcile the original intent and queue before retrying uncertain delivery. An exact not-dispatched failure applies only to its attempt. One-click start: message plus agent_kind; omit agent_kind when exactly one agent is granted, omit target_mode for the granted target, and select model_id/effort_id when several choices are granted. First send: model_id and effort_id anchor the exact starting choice; optional session_effort_id applies before the first prompt. Idle child follow-up and prompt-free resume also accept session_effort_id. A verified resume choice carries into its next prompt while the exact grant and binding are current. The effort must be on this choice's allowedReasoningEfforts and advertised by the exact session; omission uses the starting effort. The host derives saved settings and access. A live child marked retainedPromptAccess can continue under its exact original access after a one-prompt grant. Retained access is for that child only. For every role, the exact selected access and target govern writes. Follow-ups and resumes inherit verified scope. To reassign an idle writer under its whole-target grant, send child_id, replace_write_scope (exact old scope), write_scope (new disjoint scope), a fresh intent_id and message with settled completion. Preserve prior work. Unassigned tuples use the granted access and the same round-plan approval rule as roles. Parallel read-only starts: completion dispatch in separate early-yield exec cells with unique intent_id values. If autoApprovePlans:true, proceed with the selected agents within the grant. Otherwise post the standalone ACP round plan with Objective, Council this turn, Who gets what, and why, Access, Bounds, each a top-level Markdown bullet beginning with a hyphen and a space, then obtain explicit owner approval via request_user_decision in approval mode for its exact trimmed hash. Prompt: Approve uses the council; Decline means Main handles the task directly without ACP dispatch. Give feedback is Revise; amend the plan and ask again. Missing required structured approval capability holds dispatch. An approved plan covers its bounded calls. When automatic approval is off, never call a Planner or Investigator to prepare an unapproved plan. Read-only audits use target_mode read-only without write_scope. Read-only selection_group_id resolves before contact. Follow-up: child_id, omit agent_kind, and use purpose_label for the current assignment; closed: reopen_child_id replaces (recovery_first:true rechecks recovery and derives the newest safely replayable prompt instead of using message); resume_child_id resumes; empty message opens without a prompt. Seats: eligibility only, never role assignments. Use council_role for enabled roleIntent.enabledRoles with phase_id, source_revision and [role]; never dispatch mainExecutionRoles. If roleIntent.mode is unassigned, omit council fields and role brief; use a neutral purpose_label. Never use [task:<council-role>] as a substitute. Writable targets need the owner's selected write access and main-owned core ingress. Every role follows the selected access and target. Whole-target grants can default scope. The host binds omitted intent_id with whole-target or exact proven retained scope. Supply exact narrower write_scope when required. Current-checkout writes require a supported selected target; files are shared; no prepared inputs. A council writer uses a configured Investigator, Workhorse, Planner, Architect, Critic or Code Reviewer role; an unassigned writer uses its granted target_mode with no council role; nested/renderer routes refuse. Critic writes only its own report and keeps independent judge lineage. Read-only sessions cannot become writers. For a follow-up to a busy child, use child_id, a unique intent_id, and completion: accepted to queue now. An accepted queued receipt confirms placement, not delivery. Track that message through dispatch and completion. The active prompt keeps running. Queue failure stops later sends without replay; independent children may run concurrently in separate exec cells. Receipt is not completion: read complete replies and verdicts before dependent work. Reconcile ambiguous delivery before replacement or writes. Pending replies do not end the round. Integrate replies before handoff; answer status questions briefly and continue. Silence or low CPU does not justify a fresh retry. Commits need separate authority. New writable sessions require settled; existing-child follow-ups may use accepted. dispatch is read-only and needs intent_id reserved before contact. accepted acknowledges locally and holds writer fences. Local write is not provider acceptance. An older host rejects these arguments. Owner-panel one-click sends reuse a receipt cache: reuse the same key for the same retained action (process-local, 10 minutes, max 256; not deduplicating agent retries).",inputSchema:{type:"object",properties:{target_mode:{type:"string",enum:["read-only","isolated-worktree","current-branch"]},access_mode:{type:"string",enum:["ordinary","sandboxed","trusted-full-host"]},agent_kind:{type:"string"},model_id:{type:"string"},effort_id:{type:"string"},session_effort_id:{type:"string",minLength:1,maxLength:256},selection_group_id:{type:"string",maxLength:64,pattern:"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"},message:{type:"string"},child_id:{type:"string"},project_folder:{type:"string",minLength:1,maxLength:512,description:"Start in a project-relative subfolder for this exact new agent. An exact manually granted scope is inherited. For a new scope, post the ACP round plan with a nested bullet in Access reading Project folder: <relative-path in backticks> · <target-mode> · <agent-kind> · <model-id> · <effort-id>. Obtain explicit owner approval with request_user_decision for the exact plan before sending. Automatic plan approval cannot authorize a folder. For sandboxed launches this folder is the workspace, so write_scope prefixes are relative to the folder, not the repository. For trusted full host it is the working directory."},refresh_workspace:{type:"boolean",description:"For an idle isolated child, update its workspace to the current committed project revision before this follow-up while keeping the same session. Supply a fresh intent_id. Conflicting or unmerged work blocks refresh."},reopen_child_id:{type:"string"},recovery_first:{type:"boolean",description:"With reopen_child_id, start a linked replacement only after the host rechecks live state, delivery and original-session recovery. The host derives the newest safely replayable prompt; message is ignored."},resume_child_id:{type:"string"},purpose_label:{type:"string",maxLength:160},council_role:{type:"string",enum:["investigator","planner","architect","workhorse","critic","code-reviewer"]},phase_id:{type:"string",maxLength:256},source_revision:{type:"string",maxLength:256},read_only_branch:{type:"string",minLength:1,maxLength:255,description:"Read the committed files from this local Git branch in a new sandboxed read-only project session. The grant still chooses the project and access. Omit to read the live project checkout."},completion:{type:"string",enum:["settled","dispatch","accepted"]},intent_id:{type:"string",maxLength:128,pattern:"^[A-Za-z0-9_-]{1,128}$",description:"Stable unique ID for this exact send. Use it for writable sends; the host can bind an omitted intent to a verified native call. It does not grant approval or access."},write_scope:{type:"object",properties:{prefixes:{type:"array",description:"Each entry is an exact repository-relative file or directory; it matches that path and descendants separated by /. Filename stems and globs do not match sibling files.",minItems:1,maxItems:64,items:{type:"string",maxLength:512}},ignoredPrefixes:{type:"array",maxItems:64,items:{type:"string",maxLength:512}}},description:"The exact selected writable mode governs scope for every role. An explicitly granted whole target can supply the default. Provide a narrower scope when required by the assignment or grant. Follow-ups inherit the recorded scope.",required:["prefixes"],additionalProperties:!1},replace_write_scope:{type:"object",description:"Explicitly retire this exact previous scope on an idle live child. Supply the new scope separately in write_scope. Not for queued sends, scoped workspaces, resume or reopen.",properties:{prefixes:{type:"array",minItems:1,maxItems:64,items:{type:"string",maxLength:512}},ignoredPrefixes:{type:"array",maxItems:64,items:{type:"string",maxLength:512}}},required:["prefixes"],additionalProperties:!1},inputs:{type:"array",maxItems:256,items:{type:"object",properties:{source:{type:"string",maxLength:512},destination:{type:"string",maxLength:512},purpose:{type:"string",enum:["working-baseline","evidence"]},expectedSha256:{type:"string",pattern:"^[a-f0-9]{64}$"},artifactChildId:{type:"string",maxLength:256},artifactSha256:{type:"string",pattern:"^[a-f0-9]{64}$"},artifactBytes:{type:"integer",minimum:1,maximum:8388608}},required:["destination","purpose"],additionalProperties:!1}}},required:[],additionalProperties:!1},annotations:w},` +
    `{name:"acp_cancel_child_task",description:"Cancel one exact owned ACP session only when the owner requested its closure. Never cancel to finish a turn, clean up a report or end a round. Does not cancel native tasks. Host checks ownership and current turn grant; read terminal state to confirm cleanup.",inputSchema:{type:"object",properties:{child_id:{type:"string"}},required:["child_id"],additionalProperties:!1},annotations:d},` +
    `{name:"acp_manage_queued_followup",description:"Edit, delete or read one exact queued follow-up by child_id and message_id. Read returns full text; edit needs message. Sending or uncertain messages refuse with no change. A retained one-prompt session can be read; edit/delete requires a current grant covering that exact child.",inputSchema:{type:"object",properties:{child_id:{type:"string"},message_id:{type:"string"},action:{type:"string",enum:["edit","delete","read"]},message:{type:"string",maxLength:32768},expected_revision:{type:"string",minLength:1,maxLength:128,description:"Required for edit: the exact revision returned by a full-text queued-message read. A stale revision refuses the edit; read and delete ignore this field."}},required:["child_id","message_id","action"],additionalProperties:!1},annotations:w},` +
    `{name:"acp_autopilot",description:"Autopilot controls selected live sessions from the latest grant. List/read/observe/send/cancel; never starts, reopens, resumes or transfers. Turning ACP off also turns Autopilot off; revoking an ordinary grant alone does not. Unavailable under background supervisor. Cancel only on owner request. Read follow-ups with complete:true and the receipt's messageId as prompt_message_id, or with intent_id. Follow artifact offsets.",inputSchema:{type:"object",properties:{action:{type:"string",enum:["list","read","observe","send","cancel"]},child_id:{type:"string"},message:{type:"string",maxLength:32768},completion:{type:"string",enum:["settled","dispatch","accepted"]},intent_id:{type:"string",maxLength:128,pattern:"^[A-Za-z0-9_-]{1,128}$"},write_scope:{type:"object",properties:{prefixes:{type:"array",minItems:1,maxItems:64,items:{type:"string",maxLength:512}},ignoredPrefixes:{type:"array",maxItems:64,items:{type:"string",maxLength:512}}},required:["prefixes"],additionalProperties:!1},limit:{type:"integer",minimum:1,maximum:50},offset:{type:"integer",minimum:0},cursor:{type:"string",maxLength:256},until_ready:{type:"boolean"},wait_seconds:{type:"integer",minimum:5,maximum:3600},complete:{type:"boolean"},prompt_message_id:{type:"string"},include_history:{type:"boolean"},history_view:{type:"string",enum:["timing","messages"]},message_actor:{type:"string",enum:["all","agent","codex"]},max_reply_bytes:{type:"integer",description:"Maximum UTF-8 bytes for this reply or artifact page.",minimum:2048,maximum:65536},history_before_seq:{type:"integer",minimum:1},history_limit:{type:"integer",minimum:1,maximum:128},artifact_sha256:{type:"string"},artifact_bytes:{type:"integer",description:"Exact total UTF-8 bytes from artifact metadata; this is not a page size.",minimum:1,maximum:16777216},artifact_offset:{type:"integer",description:"Next UTF-16 character offset from the preceding artifact page.",minimum:0}},required:["action"],additionalProperties:!1},annotations:w},` +
    `{name:"acp_prepare_child_transfer",description:"Reserve a read-only transfer from a terminal child with exact history head and fresh objective. The current grant selects the next ranked same-role tuple; no provider contact. A retained writer requires write_scope, confirmed cleanup and effects at preparation.",inputSchema:{type:"object",properties:{source_child_id:{type:"string"},expected_history_head:{type:"object",properties:{seq:{type:"integer"},hash:{type:"string"}},required:["seq","hash"],additionalProperties:!1},council_role:{type:"string",enum:["investigator","planner","architect","workhorse","critic","code-reviewer"]},phase_id:{type:"string"},source_revision:{type:"string"},idempotency_key:{type:"string"},objective:{type:"string"},acceptance:{type:"string"},write_scope:{type:"object",properties:{prefixes:{type:"array",description:"Each entry is an exact repository-relative file or directory; it matches that path and descendants separated by /. Filename stems and globs do not match sibling files.",minItems:1,maxItems:64,items:{type:"string",maxLength:512}},ignoredPrefixes:{type:"array",maxItems:64,items:{type:"string",maxLength:512}}},required:["prefixes"],additionalProperties:!1}},required:["source_child_id","expected_history_head","council_role","phase_id","source_revision","idempotency_key","objective","acceptance"],additionalProperties:!1},annotations:w},` +
    `{name:"acp_dispatch_child_transfer",description:"If the current grant reports autoApprovePlans:true, proceed directly within the owner's request and exact grant. Otherwise display the ACP round plan and obtain explicit owner approval via request_user_decision in approval mode for it. Recheck grant, source and runtime readiness. The destination is durably reserved; retries return its receipt without replay. Read the exact child for completion. Abort does not prove it stopped; reconcile transfer state.",inputSchema:{type:"object",properties:{transfer_id:{type:"string"},intent_id:{type:"string"},write_scope:{type:"object",properties:{prefixes:{type:"array",description:"Each entry is an exact repository-relative file or directory; it matches that path and descendants separated by /. Filename stems and globs do not match sibling files.",minItems:1,maxItems:64,items:{type:"string",maxLength:512}},ignoredPrefixes:{type:"array",maxItems:64,items:{type:"string",maxLength:512}}},required:["prefixes"],additionalProperties:!1}},required:["transfer_id"],additionalProperties:!1},annotations:w},` +
    `{name:"acp_read_child_transfer",description:"Read transfer state by transfer_id or original idempotency_key, including next safe action. Read-only; ambiguous dispatch is not replay authority. Reconcile the recorded destination child.",inputSchema:{type:"object",properties:{transfer_id:{type:"string"},idempotency_key:{type:"string"}},additionalProperties:!1},annotations:r},` +
    `{name:"acp_settle_child_transfer",description:"Record disposition after exact result and cleanup readback. Writers supply dispatch intent_id; the host verifies terminal cleanup and stable in-scope effects. This does not authorize integration.",inputSchema:{type:"object",properties:{transfer_id:{type:"string"},intent_id:{type:"string"},disposition:{type:"string",enum:["accepted","revised","failed","cancelled","abandoned"]}},required:["transfer_id","disposition"],additionalProperties:!1},annotations:w},` +
    `{name:"acp_grant_host_diagnostics",description:"Only owner-selected ACP grant categories authorize host diagnostics. This call always returns diagnostics_owner_grant_required; it grants no file, shell or network access.",inputSchema:{type:"object",properties:{child_id:{type:"string"}},required:["child_id"],additionalProperties:!1},annotations:r},` +
    `{name:"acp_read_host_diagnostics",description:"Read an owner-granted host category for a child. Results identify host/sandbox, time and unavailable metrics. A denial names its reason, not an empty result. No writes, commands or arbitrary files.",inputSchema:{type:"object",properties:{child_id:{type:"string"},operation:{type:"string",enum:["host-resource-summary","process-inventory","lifecycle-timing","diagnostic-events","network-health"]},filters:{type:"object",properties:{pids:{type:"array",maxItems:64,items:{type:"integer",minimum:1}},limit:{type:"integer",minimum:1,maximum:256},key:{type:"string",maxLength:128},detail:{type:"string",enum:["summary","stages"]},component:{type:"string",enum:["dispatch","startup","grant","session"]},since_ms:{type:"integer",minimum:0}},additionalProperties:!1}},required:["child_id","operation"],additionalProperties:!1},annotations:r},` +
    `{name:"acp_revoke_host_diagnostics",description:"Revoke this task/child's diagnostics under the owner selection. In-flight reads lose authority; future reads are denied until a new owner selection. Reports retired leases.",inputSchema:{type:"object",properties:{child_id:{type:"string"},conversationId:{type:"string"}},required:["child_id","conversationId"],additionalProperties:!1},annotations:w}` +
    `]}`;
  // From 26.924 the tool list and the dispatcher live in different chunks:
  // app-initial advertises only the definitions, the execution chunk dispatches.
  if (parts === "definitions") return `/*${PATCH_MARKER}*/` + definitions;
  requestLoader ??= requestBinding ? `Promise.resolve(${requestBinding})` : `import(${JSON.stringify("./" + requestAsset)})`;
  let source = `/*${PATCH_MARKER}*/` + names + (parts === "dispatch" ? "" : definitions) +
    `const codexLinuxAcpToolRoutes=${JSON.stringify(routes)};` +
    `let codexLinuxAcpRequestPending=null;` +
    `function codexLinuxAcpRequest(){if(codexLinuxAcpRequestPending===null)codexLinuxAcpRequestPending=${requestLoader}.then(function(m){let p=m&&m[${JSON.stringify(requestExportName)}];if(typeof p!=="function")throw Error("ACP host request module unavailable");return p});return codexLinuxAcpRequestPending}` +
    `function codexLinuxAcpToolResult(e,ok){let lead=typeof e?.report==="string"?{report:e.report}:{};return{contentItems:[{type:"inputText",text:JSON.stringify({...lead,...e})}],success:ok===!0}}` +
    codexLinuxAcpActionTitle.toString() + codexLinuxAcpPurposeTitle.toString() +
    codexLinuxAcpOpticsProjection.toString() + codexLinuxAcpOpticsCache.toString() +
    codexLinuxAcpPersistOptics.toString() + codexLinuxAcpRememberOptics.toString() +
    `function codexLinuxAcpToolFailure(code,message,extra){let body={ok:!1,code:code,message:message,...(extra||{})};if(typeof body.report!=="string"||!body.report)body.report=message;if(body.display===null||typeof body.display!=="object"||Array.isArray(body.display))body.display={title:message.length<=200?message:"This call failed.",body:null,agent:null};return codexLinuxAcpToolResult(body,!1)}` +
    `function codexLinuxAcpToolText(e,max){return typeof e==="string"&&e.trim().length>0&&e.length<=max?e:null}` +
    // An aborted turn tells the agent nothing about who aborted it: the core
    // labels any in-flight tool call "aborted by user after Ns" whatever the
    // origin, and the app interrupts turns by itself for model rebinds,
    // discarded ephemeral threads, descendant cleanup and follower stops.
    // Carry the signal's own reason through so the next occurrence is
    // attributable instead of guessed at.
    `function codexLinuxAcpAbortReason(signal){try{let r=signal?.reason;if(r==null)return null;if(typeof r==="string")return codexLinuxAcpToolText(r,256);let n=codexLinuxAcpToolText(r.name,64),m=codexLinuxAcpToolText(r.message,256);return m?(n?n+": "+m:m):n}catch{return null}}function codexLinuxAcpAbortAnnotation(source){let r=codexLinuxAcpAbortReason(source?.signal);return{abortOrigin:"unknown",...(r?{abortReason:r}:{})}}` +
    `async function codexLinuxAcpCancelAfterAbort(childId,source){try{let post=await codexLinuxAcpRequest(),response=await post(codexLinuxAcpToolRoutes.codexCancel,{params:{conversationId:source.threadId,sourceThreadId:source.threadId,sourceTurnId:source.turnId,sourceHostId:source.hostId,sourceCallId:source.callId,cancelSourceCall:!0,...(childId?{childId:childId}:{})}});return response?.ok===!0&&response.json?.cancelled===!0&&codexLinuxAcpToolText(response.json.childId,256)!==null&&(!childId||response.json.childId===childId)}catch{return!1}}` +
    `async function codexLinuxAcpToolCallWithAbort(action,args,source){if(action!=="codexSend")return codexLinuxAcpToolCall(action,args,source);let knownId=codexLinuxAcpToolText(args?.child_id,256),cancelPending=null,aborted=!1;function onAbort(){aborted=!0;if(cancelPending===null)cancelPending=codexLinuxAcpCancelAfterAbort(knownId,source)}if(source?.signal?.aborted)return codexLinuxAcpToolFailure("turn_cancelled","The invoking turn was cancelled before ACP dispatch. This is not evidence that the owner interrupted it.",codexLinuxAcpAbortAnnotation(source));if(typeof source?.signal?.addEventListener==="function")source.signal.addEventListener("abort",onAbort,{once:!0});try{let result=await codexLinuxAcpToolCall(action,args,source);try{let item=result?.contentItems?.[0],body=item?.type==="inputText"?JSON.parse(item.text):null,nextId=codexLinuxAcpToolText(body?.childId,256);if(nextId)knownId=nextId}catch{}if(aborted||source?.signal?.aborted){onAbort();let confirmed=cancelPending!==null&&await cancelPending;return codexLinuxAcpToolFailure("turn_cancelled",confirmed?"The exact ACP child was cancelled.":"The invoking turn was cancelled; ACP child cancellation is not confirmed.",{...codexLinuxAcpAbortAnnotation(source),...(knownId?{childId:knownId}:{})})}return result}finally{if(typeof source?.signal?.removeEventListener==="function")source.signal.removeEventListener("abort",onAbort)}}` +
    `function codexLinuxAcpCorrelation(params){` +
    `let correlation={};for(let key of ["childId","childIds","destinationChildId","transferId","intentId","idempotencyKey"])if(params[key]!=null)correlation[key]=params[key];return correlation}` +
    `function codexLinuxAcpRequestAborted(source,params,dispatched){` +
    `let correlation=codexLinuxAcpCorrelation(params);` +
    `return codexLinuxAcpToolFailure("turn_cancelled",dispatched?"The invoking turn was cancelled; the ACP host outcome is uncertain.":"The invoking turn was cancelled before ACP dispatch.",` +
    `{...codexLinuxAcpAbortAnnotation(source),...correlation,...(dispatched?{hostOutcome:"uncertain",sourceCallId:source.callId}:{})})}` +
    `async function codexLinuxAcpToolCall(action,args,source){if(source?.hostId!=="local"||!codexLinuxAcpToolText(source?.threadId,256)||!codexLinuxAcpToolText(source?.turnId,256)||!codexLinuxAcpToolText(source?.callId,256))return codexLinuxAcpToolFailure("source_unavailable","An exact local ACP tool-call identity is required.");if(source.signal?.aborted)return codexLinuxAcpToolFailure("turn_cancelled","The invoking turn was cancelled.",codexLinuxAcpAbortAnnotation(source));let input=args&&typeof args==="object"&&!Array.isArray(args)?args:{},params={conversationId:source.threadId,sourceThreadId:source.threadId,sourceTurnId:source.turnId,sourceHostId:source.hostId,sourceCallId:source.callId};if(action==="codexRefreshAgentModels"||action==="codexProviderUsage"){let kind=codexLinuxAcpToolText(input.agent_kind,128);if(!kind)return codexLinuxAcpToolFailure("invalid_agent","An agent kind is required.");params.kind=kind}if(action==="codexCheckFailedTurns"){if(input.limit!=null)params.limit=input.limit;if(input.offset!=null)params.offset=input.offset}if(action==="codexList"){if(input.session_state!=null)params.sessionState=input.session_state;if(input.turn_scope!=null)params.turnScope=input.turn_scope;if(input.view!=null)params.view=input.view;if(input.limit!=null)params.limit=input.limit;if(input.offset!=null)params.offset=input.offset;if(input.activity_after_ms!==undefined)params.activityAfterMs=input.activity_after_ms;if(input.activity_before_ms!==undefined)params.activityBeforeMs=input.activity_before_ms;if(input.roles!==undefined)params.roles=input.roles;if(input.agent_kinds!==undefined)params.agentKinds=input.agent_kinds;if(input.statuses!==undefined)params.statuses=input.statuses;if(input.sort!==undefined)params.sort=input.sort}if(action==="codexRead"||action==="codexContextOccupancy"||action==="codexObserve"||action==="codexPeek"||action==="codexCancel"){let id=codexLinuxAcpToolText(input.child_id,256),ids=action==="codexObserve"?input.child_ids:null;if(ids!=null&&(!Array.isArray(ids)||ids.length<1||ids.length>8||new Set(ids).size!==ids.length||ids.some(value=>!codexLinuxAcpToolText(value,256))||id))return codexLinuxAcpToolFailure("invalid_observation","Use one child_id or 1-8 distinct child_ids.");if(!id&&!ids&&!(action==="codexRead"&&codexLinuxAcpToolText(input.intent_id,128)))return codexLinuxAcpToolFailure("child_id_required","A valid child_id or child_ids is required.");if(id)params.childId=id;if(ids)params.childIds=ids.slice();if(action==="codexPeek"){if(input.limit_events!=null){if(!Number.isInteger(input.limit_events)||input.limit_events<1||input.limit_events>20)return codexLinuxAcpToolFailure("invalid_peek","limit_events must be 1-20.");params.limitEvents=input.limit_events}}else if(action==="codexRead"){if(!input.child_id&&!input.intent_id)return codexLinuxAcpToolFailure("invalid_child_id","child_id or intent_id is required.");if(input.intent_id!=null)params.intentId=input.intent_id;if(input.complete===!0)params.complete=!0;if(input.session_preflight===!0)params.sessionPreflight=!0;if(input.prompt_message_id!=null)params.promptMessageId=input.prompt_message_id;if(input.inventory===!0)params.inventory=!0;if(input.include_history!=null)params.includeHistory=input.include_history;if(input.history_view!=null){if(!["timing","messages"].includes(input.history_view))return codexLinuxAcpToolFailure("invalid_history_view","history_view must be timing or messages.");params.historyView=input.history_view}if(input.message_actor!=null){if(!["all","agent","codex"].includes(input.message_actor))return codexLinuxAcpToolFailure("invalid_message_actor","Invalid message actor.");params.messageActor=input.message_actor}if(input.max_reply_bytes!=null){if(!Number.isInteger(input.max_reply_bytes)||input.max_reply_bytes<2048||input.max_reply_bytes>65536)return codexLinuxAcpToolFailure("invalid_max_reply_bytes","max_reply_bytes must be between 2048 and 65536.");params.maxReplyBytes=input.max_reply_bytes}if(input.history_before_seq!=null)params.historyBeforeSeq=input.history_before_seq;if(input.history_limit!=null){if(!Number.isInteger(input.history_limit)||input.history_limit<1||input.history_limit>128)return codexLinuxAcpToolFailure("invalid_history_limit","history_limit must be between 1 and 128; follow nextBeforeSeq for more.");params.historyLimit=input.history_limit}if(input.artifact_sha256!=null)params.artifactSha256=input.artifact_sha256;if(input.artifact_bytes!=null)params.artifactBytes=input.artifact_bytes;if(input.artifact_offset!=null)params.artifactOffset=input.artifact_offset}else if(action==="codexObserve"){params.mode="observe";if(ids&&(input.cursor!=null||input.until_ready!==true))return codexLinuxAcpToolFailure("invalid_observation","Group observation requires until_ready:true without a cursor.");if(input.cursor!=null){if(typeof input.cursor!=="string"||input.cursor.length>256)return codexLinuxAcpToolFailure("invalid_observation","Invalid observation cursor.");params.cursor=input.cursor}if(input.until_ready!=null){if(typeof input.until_ready!=="boolean")return codexLinuxAcpToolFailure("invalid_observation","until_ready must be boolean.");params.untilReady=input.until_ready}if(input.wait_seconds!=null){if(!Number.isInteger(input.wait_seconds)||input.wait_seconds<5||input.wait_seconds>3600||!params.cursor&&params.untilReady!==true)return codexLinuxAcpToolFailure("invalid_observation","wait_seconds must be 5-3600 and requires a cursor or until_ready:true.");params.waitSeconds=input.wait_seconds}}}else if(action==="codexSend"){if(input.read_only_branch!=null)return codexLinuxAcpToolFailure("unattested_source","Read-only branch selection requires authenticated main-owned ingress.");if(input.project_folder!=null)return codexLinuxAcpToolFailure("unattested_source","Project folder scope requires the main-owned core ingress.");if(input.refresh_workspace===true)return codexLinuxAcpToolFailure("unattested_source","Workspace refresh requires the main-owned core ingress.");let kind=codexLinuxAcpToolText(input.agent_kind,128),group=codexLinuxAcpToolText(input.selection_group_id,64),message=codexLinuxAcpToolText(input.message,32768),label=codexLinuxAcpToolText(input.purpose_label,160),resumeOnly=typeof input.message==="string"&&input.message.length<=32768&&!input.message.trim()&&!!codexLinuxAcpToolText(input.resume_child_id,256);let recoveryOnly=input.recovery_first===true&&input.reopen_child_id!=null;if(!message&&!resumeOnly&&!recoveryOnly)return codexLinuxAcpToolFailure("invalid_send","A non-empty message of at most 32,768 characters is required, unless reopening a session without a prompt or using recovery_first.");if(input.selection_group_id!=null&&!group)return codexLinuxAcpToolFailure("invalid_send","selection_group_id is invalid.");if(group&&(kind||input.model_id!=null||input.effort_id!=null||input.child_id!=null||input.reopen_child_id!=null||input.resume_child_id!=null||input.council_role!=null||input.phase_id!=null||input.source_revision!=null||input.write_scope!=null||input.inputs!=null))return codexLinuxAcpToolFailure("invalid_send","selection_group_id cannot be combined with an exact child, tuple, role input, write scope, or prepared inputs.");if(input.model_id!=null)params.modelId=input.model_id;if(input.effort_id!=null)params.effortId=input.effort_id;if(input.session_effort_id!==undefined)params.sessionEffortId=input.session_effort_id;if(group)params.selectionGroupId=group;params.message=resumeOnly||recoveryOnly?"":message;if(input.completion!=null){if(input.completion!=="settled"&&input.completion!=="dispatch"&&input.completion!=="accepted")return codexLinuxAcpToolFailure("invalid_send","completion must be settled, dispatch or accepted.");params.completion=input.completion;if(input.completion==="dispatch"){let intent=codexLinuxAcpToolText(input.intent_id,128);if(!intent)return codexLinuxAcpToolFailure("invalid_send","dispatch completion requires intent_id and must not fall back to a raw send.");params.intentId=intent}}if(input.write_scope!=null)params.writeScope=input.write_scope;if(input.intent_id!=null){let intent=codexLinuxAcpToolText(input.intent_id,128);if(!intent)return codexLinuxAcpToolFailure("invalid_send","intent_id is invalid.");params.intentId=intent}if(Array.isArray(input.inputs))params.inputs=input.inputs;else if(input.inputs!=null)return codexLinuxAcpToolFailure("invalid_send","inputs must be an array.");if(input.council_role!=null)params.councilRole=input.council_role;if(input.phase_id!=null)params.phaseId=input.phase_id;if(input.source_revision!=null)params.sourceRevision=input.source_revision;if(input.target_mode!=null&&input.target_mode!=="read-only")return codexLinuxAcpToolFailure("unattested_source","Writable ACP dispatch requires the main-owned core ingress; this renderer or nested route is unsupported.");if(input.access_mode!=null){if(!["ordinary","sandboxed","trusted-full-host"].includes(input.access_mode))return codexLinuxAcpToolFailure("invalid_send","access_mode must be ordinary, sandboxed, or trusted-full-host.");params.accessMode=input.access_mode;}params.targetMode="read-only";params.acknowledgedDirectBranch=!1;params.actor="codex";if(kind)params.agentKind=kind;if(label)params.label=label;if(input.child_id!=null){let id=codexLinuxAcpToolText(input.child_id,256);if(!id)return codexLinuxAcpToolFailure("invalid_child_id","The child_id is invalid.");params.childId=id}if(input.reopen_child_id!=null){let id=codexLinuxAcpToolText(input.reopen_child_id,256);if(!id)return codexLinuxAcpToolFailure("invalid_reopen_child_id","The reopen_child_id is invalid.");if(params.childId)return codexLinuxAcpToolFailure("invalid_send","child_id and reopen_child_id are mutually exclusive.");params.reopenChildId=id}if(input.recovery_first!=null&&typeof input.recovery_first!=="boolean")return codexLinuxAcpToolFailure("invalid_recovery_first","recovery_first must be boolean.");if(input.recovery_first===true){if(!params.reopenChildId)return codexLinuxAcpToolFailure("invalid_recovery_first","recovery_first requires reopen_child_id.");params.recoveryFirst=true}if(input.resume_child_id!=null){let id=codexLinuxAcpToolText(input.resume_child_id,256);if(!id)return codexLinuxAcpToolFailure("invalid_resume_child_id","The resume_child_id is invalid.");if(params.childId||params.reopenChildId)return codexLinuxAcpToolFailure("invalid_send","child_id, reopen_child_id and resume_child_id are mutually exclusive.");params.resumeChildId=id}}if(action==="codexManageQueued"){let id=codexLinuxAcpToolText(input.child_id,256),mid=codexLinuxAcpToolText(input.message_id,256),act=codexLinuxAcpToolText(input.action,16);if(!id)return codexLinuxAcpToolFailure("child_id_required","A valid child_id is required.");if(!mid)return codexLinuxAcpToolFailure("message_id_required","An exact message_id is required.");if(act!=="edit"&&act!=="delete"&&act!=="read")return codexLinuxAcpToolFailure("invalid_queued_action","action must be edit, delete, or read.");params.childId=id;params.messageId=mid;params.action=act;if(act==="edit"){let m=codexLinuxAcpToolText(input.message,32768);if(!m)return codexLinuxAcpToolFailure("invalid_queued_edit","A non-empty message of at most 32,768 characters is required.");if(input.expected_revision==null)return codexLinuxAcpToolFailure("expected_revision_required","An exact expected_revision from a full-text queued-message read is required for edit.");let r=codexLinuxAcpToolText(input.expected_revision,128);if(!r)return codexLinuxAcpToolFailure("invalid_expected_revision","expected_revision must be a non-empty string of at most 128 characters.");params.message=m;params.expectedRevision=r}}else if(action==="codexPrepareTransfer"){params.sourceChildId=input.source_child_id;params.expectedHistoryHead=input.expected_history_head;params.councilRole=input.council_role;params.phaseId=input.phase_id;params.sourceRevision=input.source_revision;params.idempotencyKey=input.idempotency_key;params.objective=input.objective;params.acceptance=input.acceptance;params.writeScope=input.write_scope}else if(action==="codexHostDiagnosticsGrant"||action==="codexHostDiagnostics"||action==="codexHostDiagnosticsRevoke"){let id=codexLinuxAcpToolText(input.child_id,256);if(!id)return codexLinuxAcpToolFailure("child_id_required","A valid child_id is required.");params.childId=id;if(action==="codexHostDiagnosticsGrant"){if(!Array.isArray(input.categories)||input.categories.length<1||input.categories.length>5||input.categories.some(function(c){return typeof c!=="string"}))return codexLinuxAcpToolFailure("invalid_grant","categories must be a non-empty array of supported operations.");params.categories=input.categories;if(input.ttl_ms!=null){if(!Number.isInteger(input.ttl_ms)||input.ttl_ms<1000||input.ttl_ms>3600000)return codexLinuxAcpToolFailure("invalid_grant","ttl_ms must be 1000-3600000.");params.ttlMs=input.ttl_ms}}else if(action==="codexHostDiagnostics"){let op=codexLinuxAcpToolText(input.operation,64);if(!op)return codexLinuxAcpToolFailure("invalid_operation","operation is required.");params.operation=op;if(input.filters!=null){if(typeof input.filters!=="object"||Array.isArray(input.filters))return codexLinuxAcpToolFailure("invalid_filters","filters must be an object.");let f=input.filters,out={};if(f.pids!=null)out.pids=f.pids;if(f.limit!=null)out.limit=f.limit;if(f.key!=null)out.key=f.key;if(f.detail!=null)out.detail=f.detail;if(f.component!=null)out.component=f.component;if(f.since_ms!=null){if(!Number.isInteger(f.since_ms)||f.since_ms<0)return codexLinuxAcpToolFailure("invalid_filters","since_ms must be a non-negative integer.");out.sinceMs=f.since_ms}if(Object.keys(f).some(function(k){return ["pids","limit","key","detail","component","since_ms"].indexOf(k)<0}))return codexLinuxAcpToolFailure("invalid_filters","filters contains an unsupported field.");params.filters=out}}}else if(action==="codexDispatchTransfer"||action==="codexReadTransfer"||action==="codexSettleTransfer"){params.transferId=input.transfer_id;if(action==="codexDispatchTransfer"){params.intentId=input.intent_id;params.writeScope=input.write_scope}if(action==="codexReadTransfer")params.idempotencyKey=input.idempotency_key;if(action==="codexSettleTransfer"){params.disposition=input.disposition;params.intentId=input.intent_id}}let dispatched=!1;try{let post=await codexLinuxAcpRequest();if(source.signal?.aborted)return codexLinuxAcpRequestAborted(source,params,dispatched);dispatched=!0;let response=await post(codexLinuxAcpToolRoutes[action==="codexObserve"?"codexRead":action],{params:params,signal:source.signal});if(source.signal?.aborted){let childId=codexLinuxAcpToolText(response?.childId??response?.json?.childId??response?.json?.destinationChildId,256),transferId=action==="codexDispatchTransfer"?codexLinuxAcpToolText(params.transferId,256):null;return codexLinuxAcpToolFailure("turn_cancelled","The invoking turn was cancelled.",{...codexLinuxAcpAbortAnnotation(source),...(childId?{childId:childId}:{}),...(transferId?{transferId:transferId}:{})})}if(response===null||typeof response!=="object"||Array.isArray(response))return codexLinuxAcpToolFailure("host_response_invalid","The ACP host returned no usable response.");let json=response.json&&typeof response.json==="object"&&!Array.isArray(response.json)?response.json:null;if(response.ok===!1||json?.ok===!1){let refused=response.ok===!1?response:json,{ok:ignoredOk,code:hostCode,error:hostError,json:ignoredJson,message:ignoredMessage,...extra}=refused;return codexLinuxAcpToolFailure(typeof hostCode==="string"&&hostCode?hostCode:"host_refused",typeof hostError==="string"?hostError:"The ACP host refused the request.",extra)}if(json===null)return codexLinuxAcpToolFailure("host_response_invalid","The ACP host returned no usable result.");return codexLinuxAcpToolResult({ok:!0,...json},!0)}catch(e){codexLinuxAcpRequestPending=null;if(source.signal?.aborted)return codexLinuxAcpRequestAborted(source,params,dispatched);return codexLinuxAcpToolFailure("host_request_failed","The ACP host request failed.")}}`;
  return source;
}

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

// Each advertised tool name and the host action its dispatcher case invokes.
const TOOL_CASES = Object.freeze([
  ["acp_get_turn_grant", "codexGrant"],
  ["acp_get_grant_changes", "codexGrantChanges"],
  ["acp_check_provider_usage", "codexProviderUsage"],
  ["acp_refresh_agent_models", "codexRefreshAgentModels"],
  ["acp_check_failed_turns", "codexCheckFailedTurns"],
  ["acp_get_session_startup_status", "codexStartupStatus"],
  ["acp_list_child_tasks", "codexList"],
  ["acp_read_child_task", "codexRead"],
  ["acp_read_context_occupancy", "codexContextOccupancy"],
  ["acp_observe_child_task", "codexObserve"],
  ["acp_peek_child_task", "codexPeek"],
  ["acp_send_child_task", "codexSend"],
  ["acp_cancel_child_task", "codexCancel"],
  ["acp_manage_queued_followup", "codexManageQueued"],
  ["acp_autopilot", "codexAutopilot"],
  ["acp_prepare_child_transfer", "codexPrepareTransfer"],
  ["acp_dispatch_child_transfer", "codexDispatchTransfer"],
  ["acp_read_child_transfer", "codexReadTransfer"],
  ["acp_settle_child_transfer", "codexSettleTransfer"],
  // Read-only host diagnostics: a separate capability from project writes, so
  // the tool names say "host diagnostics" rather than implying file or shell
  // access. The grant is a separate owner action.
  ["acp_grant_host_diagnostics", "codexHostDiagnosticsGrant"],
  ["acp_read_host_diagnostics", "codexHostDiagnostics"],
  ["acp_revoke_host_diagnostics", "codexHostDiagnosticsRevoke"],
]);

function injectedToolCases(resultVar, callVar, context) {
  return TOOL_CASES.map(([tool, action]) => `case \`${tool}\`:${resultVar}=await codexLinuxAcpToolCallWithAbort(${JSON.stringify(action)},${callVar}.arguments,${context});codexLinuxAcpRememberOptics(${resultVar},${context},${JSON.stringify(tool)});break;`).join("");
}

function applyAcpNativeAgentToolsSource(source, request) {
  if (count(source, PATCH_MARKER) === 1) {
    if (!alreadyPatchedCompletely(source)) warn("Existing ACP native tool patch is incomplete");
    return source;
  }
  if (count(source, PATCH_MARKER) !== 0) {
    warn("ACP native tool marker is duplicated");
    return source;
  }
  if (!request || typeof request.assetName !== "string" || typeof request.exportName !== "string") {
    warn("ACP host request module was not isolated");
    return source;
  }
  const routes = Object.fromEntries(TOOL_ACTIONS.map((action) => [action, ROUTES[action]]));
  if (Object.values(routes).some((route) => typeof route !== "string" || route.length === 0)) {
    warn("ACP Codex host routes are incomplete");
    return source;
  }
  const definition = matches(source, terminalDefinitionPattern);
  const handler = matches(source, terminalHandlerPattern);
  const claim = matches(source, claimPattern);
  const dispatcher = matches(source, dispatcherPattern);
  if (definition.length !== 1 || handler.length !== 1 || claim.length !== 1 || dispatcher.length !== 1) {
    warn("Signed app-tool definition, dispatcher, or claim anchor is not unique");
    return source;
  }
  const def = definition[0].groups;
  const handle = handler[0].groups;
  const claimed = claim[0].groups;
  const dispatch = dispatcher[0].groups;
  if (
    def.toolNameVar !== handle.toolNameVar ||
    claimed.callVar !== handle.callVar ||
    claimed.threadVar !== handle.threadVar ||
    claimed.hostVar !== dispatch.hostVar ||
    handle.scopeVar !== dispatch.scopeVar ||
    !(dispatcher[0].index < claim[0].index && claim[0].index < handler[0].index)
  ) {
    warn("ACP app-tool identities do not share one claimed dispatcher");
    return source;
  }
  const toolListAnchor = `,${def.toolDefinitionVar},...`;
  const allowlists = matches(source, /(?<name>[A-Za-z_$][\w$]*)=new Set\(\[(?<tools>[^\]]{0,4000})\]\)/g)
    .filter(({ groups }) => groups.tools.split(",").includes(def.toolNameVar));
  if (count(source, toolListAnchor) !== 1 || allowlists.length !== 1) {
    warn("ACP app-tool list or allowlist is not unique");
    return source;
  }
  const schemaEnd = initializationBoundaryEnd(
    source,
    definition[0].index + definition[0][0].length,
  );
  if (schemaEnd === -1) {
    warn("ACP app-tool initialization boundary is missing");
    return source;
  }
  const context = `{threadId:${handle.threadVar},turnId:${handle.callVar}.turnId,hostId:${claimed.hostVar},callId:${handle.callVar}.callId,signal:${dispatch.signalVar}}`;
  const injectedCases = injectedToolCases(handle.resultVar, handle.callVar, context);
  let patched = source.slice(0, schemaEnd) + toolRuntimeSource({
    requestAsset: request.assetName,
    requestExportName: request.exportName,
    routes,
  }) + source.slice(schemaEnd);
  patched = patched.replace(toolListAnchor, () => `,${def.toolDefinitionVar},...codexLinuxAcpToolDefinitions(),...`);
  patched = patched.replace(allowlists[0][0], () => `${allowlists[0].groups.name}=new Set([${allowlists[0].groups.tools},...codexLinuxAcpToolNames()])`);
  patched = patched.replace(handler[0][0], () => `${handler[0][0]}${injectedCases}`);
  if (
    count(patched, PATCH_MARKER) !== 1 ||
    count(patched, "codexLinuxAcpToolDefinitions()") !== 2 ||
    count(patched, "codexLinuxAcpToolNames()") !== 2 ||
    TOOL_ACTIONS.some((action) => !patched.includes(routes[action])) ||
    !patched.includes(injectedCases)
  ) {
    warn("ACP native tool patch result is incomplete");
    return source;
  }
  return patched;
}

// Official 26.924 splits the app-tool path across three chunks. app-initial
// defines read_thread_terminal and builds the tool list; app-shared claims the
// call and lazily imports the execution chunk; the execution chunk's exported
// executeDynamicToolCallRequest dispatches through its allowlist and switch.
// The terminal tool's identity is followed across the chunk boundary: its
// app-initial binding, that binding's export name, and the execution import of
// that export must be the one handler case and allowlist entry.
const EXECUTION_ASSET_PATTERN = /^execution-[A-Za-z0-9_-]+\.js$/;
const SHARED_ASSET_PATTERN = /^app-shared-[^.]+\.js$/;
const EXECUTION_EXPORT = " as executeDynamicToolCallRequest";
const splitDispatcherPattern =
  /async function (?<fnName>[A-Za-z_$][\w$]*)\(\{scope:(?<scopeVar>[A-Za-z_$][\w$]*),serverRequest:(?<requestVar>[A-Za-z_$][\w$]*),hostId:(?<hostVar>[A-Za-z_$][\w$]*),queryClient:[A-Za-z_$][\w$]*,signal:(?<signalVar>[A-Za-z_$][\w$]*),transport:[A-Za-z_$][\w$]*(?:,callerSource:[A-Za-z_$][\w$]*=`[\w-]+`)?\}(?:,\{[^{}()]{0,400}\})?\)\{let\{id:[A-Za-z_$][\w$]*,params:(?<paramsVar>[A-Za-z_$][\w$]*)\}=\k<requestVar>,\{threadId:(?<threadVar>[A-Za-z_$][\w$]*),tool:[A-Za-z_$][\w$]*\}=\k<paramsVar>[,;]/g;

function splitModuleExports(source) {
  const match = /export\{(?<entries>[^{}]*)\};?\s*(?:\/\/# sourceMappingURL=[^\n]*\s*)?$/u.exec(source);
  if (match == null) return new Map();
  return new Map(match.groups.entries.split(",").map((entry) => {
    const parts = entry.trim().split(/\s+as\s+/u);
    return [parts[1] ?? parts[0], parts[0]];
  }));
}

function splitImportLocals(source, fromName, exportName) {
  const escaped = fromName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const clauses = matches(source, new RegExp(`import\\{(?<names>[^{}]*)\\}from"\\./${escaped}"`, "g"));
  if (clauses.length !== 1) return [];
  return clauses[0].groups.names.split(",").map((entry) => entry.trim().split(/\s+as\s+/u))
    .filter((parts) => parts[0] === exportName).map((parts) => parts[1] ?? parts[0]);
}

function alreadySplitPatchedCompletely(initial, execution) {
  return count(initial, PATCH_MARKER) === 1 && count(execution, PATCH_MARKER) === 1 &&
    count(initial, "codexLinuxAcpToolDefinitions()") === 2 &&
    count(initial, "codexLinuxAcpToolNames()") === 0 &&
    count(execution, "codexLinuxAcpToolNames()") === 2 &&
    count(execution, "codexLinuxAcpToolDefinitions()") === 0 &&
    // Every case label must stay bound to its own action exactly once, so a
    // renamed or swapped case is not mistaken for a complete patch.
    TOOL_CASES.every(([tool, action]) =>
      count(execution, `case \`${tool}\`:`) === 1 &&
      count(execution, `codexLinuxAcpToolCallWithAbort(${JSON.stringify(action)},`) === 1 &&
      matches(execution, new RegExp(
        `case \`${tool}\`:[A-Za-z_$][\\w$]*=await codexLinuxAcpToolCallWithAbort\\(${JSON.stringify(action)},` +
          `[A-Za-z_$][\\w$]*\\.arguments,[^;]*\\);codexLinuxAcpRememberOptics\\([^;]*,${JSON.stringify(tool)}\\);break;`,
        "g",
      )).length === 1);
}

// Returns the patched app-initial and execution sources, or null with a warning.
function applyAcpNativeAgentToolsSplitSources({ initial, shared, execution, terminal = initial }, request) {
  const markers = [count(initial.source, PATCH_MARKER), count(execution.source, PATCH_MARKER)];
  if (markers[0] !== 0 || markers[1] !== 0) {
    if (!alreadySplitPatchedCompletely(initial.source, execution.source)) warn("Existing ACP native tool patch is incomplete");
    return null;
  }
  if (!request || typeof request.assetName !== "string" || typeof request.exportName !== "string") {
    warn("ACP host request module was not isolated");
    return null;
  }
  const routes = Object.fromEntries(TOOL_ACTIONS.map((action) => [action, ROUTES[action]]));
  if (Object.values(routes).some((route) => typeof route !== "string" || route.length === 0)) {
    warn("ACP Codex host routes are incomplete");
    return null;
  }
  const definition = matches(terminal.source, terminalDefinitionPattern);
  const handler = matches(execution.source, terminalHandlerPattern);
  const dispatcher = matches(execution.source, splitDispatcherPattern);
  const claimOwners = [...new Set([initial, shared])].filter((chunk) => matches(chunk.source, claimPattern).length !== 0);
  const claimOwner = claimOwners.length === 1 ? claimOwners[0] : null;
  const claim = claimOwner ? matches(claimOwner.source, claimPattern) : [];
  const lazyImport = `import(\`./${execution.name}\`)`;
  if (definition.length !== 1 || handler.length !== 1 || dispatcher.length !== 1 || claim.length !== 1 ||
      [initial, shared].reduce((total, chunk) => total + count(chunk.source, "tryClaimExecution("), 0) !== 1 ||
      count(execution.source, "tryClaimExecution(") !== 0) {
    warn("Signed app-tool definition, dispatcher, or claim anchor is not unique");
    return null;
  }
  const def = definition[0].groups;
  const handle = handler[0].groups;
  const dispatch = dispatcher[0].groups;
  const toolExports = [...splitModuleExports(terminal.source)].filter(([, local]) => local === def.toolNameVar);
  const toolLocals = toolExports.length === 1
    ? splitImportLocals(execution.source, terminal.name, toolExports[0][0]) : [];
  const claimIndex = claim[0].index;
  // The legacy parent-pull service also loads this chunk. Bind the import to
  // the unique native claim function rather than counting all imports globally.
  const importIndex = claimOwner.source.indexOf(lazyImport, claimIndex);
  if (
    toolLocals.length !== 1 || toolLocals[0] !== handle.toolNameVar ||
    splitModuleExports(execution.source).get("executeDynamicToolCallRequest") !== dispatch.fnName ||
    handle.callVar !== dispatch.paramsVar ||
    handle.threadVar !== dispatch.threadVar ||
    handle.scopeVar !== dispatch.scopeVar ||
    execution.source.lastIndexOf("async function ", handler[0].index) !== dispatcher[0].index ||
    !(claimIndex < importIndex) ||
    claimOwner.source.lastIndexOf("async function ", claimIndex) !== claimOwner.source.lastIndexOf("async function ", importIndex) ||
    !claimOwner.source.slice(claimIndex, importIndex).includes("executeDynamicToolCallRequest:")
  ) {
    warn("ACP app-tool identities do not share one claimed dispatcher");
    return null;
  }
  const definitionExports = [...splitModuleExports(terminal.source)].filter(([, local]) => local === def.toolDefinitionVar);
  const listDefinition = terminal === initial ? def.toolDefinitionVar : definitionExports.length === 1
    ? splitImportLocals(initial.source, terminal.name, definitionExports[0][0])[0] : null;
  if (listDefinition == null) { warn("ACP terminal schema import is missing"); return null; }
  const toolListAnchor = `,${listDefinition},...`;
  const allowlists = matches(execution.source, /(?<name>[A-Za-z_$][\w$]*)=new Set\(\[(?<tools>[^\]]{0,4000})\]\)/g)
    .filter(({ groups }) => groups.tools.split(",").includes(handle.toolNameVar));
  if (count(initial.source, toolListAnchor) !== 1 || allowlists.length !== 1) {
    warn("ACP app-tool list or allowlist is not unique");
    return null;
  }
  const schemaEnd = terminal === initial ? initializationBoundaryEnd(initial.source, definition[0].index + definition[0][0].length) : 0;
  if (schemaEnd === -1) {
    warn("ACP app-tool initialization boundary is missing");
    return null;
  }
  const context = `{threadId:${dispatch.threadVar},turnId:${dispatch.paramsVar}.turnId,hostId:${dispatch.hostVar},callId:${dispatch.paramsVar}.callId,signal:${dispatch.signalVar}}`;
  const injectedCases = injectedToolCases(handle.resultVar, handle.callVar, context);
  let patchedInitial = initial.source.slice(0, schemaEnd) + toolRuntimeSource({
    requestAsset: request.assetName, requestExportName: request.exportName, routes, parts: "definitions",
  }) + initial.source.slice(schemaEnd);
  patchedInitial = patchedInitial.replace(toolListAnchor, () => `,${listDefinition},...codexLinuxAcpToolDefinitions(),...`);
  let patchedExecution = execution.source.slice(0, dispatcher[0].index) + toolRuntimeSource({
    requestAsset: request.assetName, requestExportName: request.exportName, routes, parts: "dispatch",
  }) + execution.source.slice(dispatcher[0].index);
  patchedExecution = patchedExecution.replace(allowlists[0][0],
    () => `${allowlists[0].groups.name}=new Set([${allowlists[0].groups.tools},...codexLinuxAcpToolNames()])`);
  patchedExecution = patchedExecution.replace(handler[0][0], () => `${handler[0][0]}${injectedCases}`);
  if (
    !alreadySplitPatchedCompletely(patchedInitial, patchedExecution) ||
    TOOL_ACTIONS.some((action) => !patchedExecution.includes(routes[action])) ||
    !patchedExecution.includes(injectedCases)
  ) {
    warn("ACP native tool patch result is incomplete");
    return null;
  }
  return { initial: patchedInitial, execution: patchedExecution };
}

function validateModuleSource(source) {
  const result = childProcess.spawnSync(process.execPath, ["--input-type=module", "--check"],
    { encoding: "utf8", input: source, maxBuffer: 16 * 1024 * 1024 });
  if (result.error != null) throw result.error;
  return result.status === 0;
}

function applyAcpNativeAgentToolsSplitPatch(assetsDir, names, executionChunks, request) {
  const shared = names.filter((name) => SHARED_ASSET_PATTERN.test(name));
  const apps = names.filter((name) => APP_ASSET_PATTERN.test(name));
  if (executionChunks.length !== 1 || shared.length !== 1 || apps.length !== 1) {
    recordStrategy("acp-task-native-agent-tools", "none");
    return { matched: 0, changed: 0, reason: "app-tool chunks not unique" };
  }
  const read = (name) => ({ name, filePath: path.join(assetsDir, name), source: fs.readFileSync(path.join(assetsDir, name), "utf8") });
  const chunks = { initial: read(apps[0]), shared: read(shared[0]), execution: executionChunks[0] };
  if (matches(chunks.initial.source, terminalDefinitionPattern).length === 0) {
    const hosts = names.filter(name => /^initialize-app-host-services-[^.]+\.js$/.test(name)).map(read)
      .filter(chunk => matches(chunk.source, claimPattern).length === 1 &&
        chunk.source.includes(`import(\`./${chunks.execution.name}\`)`));
    const terminals = names.filter(name => /^thread-terminal-[^.]+\.js$/.test(name)).map(read)
      .filter(chunk => matches(chunk.source, terminalDefinitionPattern).length === 1);
    if (hosts.length !== 1 || terminals.length !== 1)
      return { matched: 0, changed: 0, reason: "native ACP tool owners not unique" };
    chunks.initial = hosts[0]; chunks.terminal = terminals[0];
  }
  const markers = count(chunks.initial.source, PATCH_MARKER) + count(chunks.execution.source, PATCH_MARKER);
  if (markers !== 0) {
    const complete = alreadySplitPatchedCompletely(chunks.initial.source, chunks.execution.source);
    recordStrategy("acp-task-native-agent-tools", complete ? "already-applied" : "none");
    return complete
      ? { matched: 3, changed: 0, reason: null }
      : { matched: 3, changed: 0, reason: "existing ACP native tool patch is incomplete" };
  }
  const patched = applyAcpNativeAgentToolsSplitSources(chunks, request);
  if (patched == null) {
    recordStrategy("acp-task-native-agent-tools", "none");
    return { matched: 3, changed: 0, reason: "app-tool anchors unavailable" };
  }
  if (!validateModuleSource(patched.initial) || !validateModuleSource(patched.execution)) {
    recordStrategy("acp-task-native-agent-tools", "none");
    return { matched: 3, changed: 0, reason: "patched app-tool chunks failed syntax validation" };
  }
  // Both chunks are written or neither: the tool must never be advertised
  // without its dispatcher, nor dispatched without being advertised.
  const writes = [[chunks.initial, patched.initial], [chunks.execution, patched.execution]];
  const written = [];
  try {
    for (const [chunk, source] of writes) {
      fs.writeFileSync(chunk.filePath, source, "utf8");
      written.push(chunk);
    }
  } catch (error) {
    for (const chunk of written) fs.writeFileSync(chunk.filePath, chunk.source, "utf8");
    throw error;
  }
  recordStrategy("acp-task-native-agent-tools", "upstream");
  return { matched: 3, changed: 2, assetName: chunks.execution.name, assets: [chunks.initial.name, chunks.execution.name] };
}

function applyAcpNativeAgentToolsPatch(extractedDir) {
  const { findCodexRequestWebviewAsset } = require("../../scripts/patches/lib/assets.js");
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) {
    recordStrategy("acp-task-native-agent-tools", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  }
  const names = fs.readdirSync(assetsDir).sort();
  const apps = names.filter((name) => APP_ASSET_PATTERN.test(name));
  if (apps.length === 0) {
    const result = require("./rspack-native-tools.js").patchRspackNativeTools(extractedDir, {
      toolRuntimeSource, injectedToolCases, TOOL_ACTIONS, PATCH_MARKER, ROUTES,
    });
    if (result) {
      recordStrategy("acp-task-native-agent-tools", result.changed ? "upstream" : result.reason ? "none" : "already-applied");
      return result;
    }
  }
  if (apps.length !== 1) {
    recordStrategy("acp-task-native-agent-tools", "none");
    return { matched: apps.length, changed: 0, reason: "app-tool bundle not unique" };
  }
  const executionChunks = names.filter((name) => EXECUTION_ASSET_PATTERN.test(name))
    .map((name) => ({ name, filePath: path.join(assetsDir, name), source: fs.readFileSync(path.join(assetsDir, name), "utf8") }))
    .filter(({ source }) => count(source, EXECUTION_EXPORT) === 1);
  let request;
  try {
    request = findCodexRequestWebviewAsset(assetsDir);
  } catch (error) {
    recordStrategy("acp-task-native-agent-tools", "none");
    warn(error instanceof Error ? error.message : String(error));
    return { matched: 1, changed: 0, reason: "host request module not isolated" };
  }
  if (executionChunks.length !== 0) return applyAcpNativeAgentToolsSplitPatch(assetsDir, names, executionChunks, request);
  // The signed app may export the verified host-request wrapper from this
  // same bundle. The injected dynamic import is only called by a tool after
  // module evaluation, when importing its own URL yields its existing
  // namespace; this is not an eager circular import. Keep the exact export
  // resolved by findCodexRequestWebviewAsset rather than guessing a symbol.
  const assetPath = path.join(assetsDir, apps[0]);
  const source = fs.readFileSync(assetPath, "utf8");
  if (source.includes(PATCH_MARKER) && !alreadyPatchedCompletely(source)) {
    recordStrategy("acp-task-native-agent-tools", "none");
    return { matched: 1, changed: 0, reason: "existing ACP native tool patch is incomplete" };
  }
  const patched = applyAcpNativeAgentToolsSource(source, request);
  if (patched === source) {
    recordStrategy(
      "acp-task-native-agent-tools",
      source.includes(PATCH_MARKER) ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0, reason: source.includes(PATCH_MARKER) ? null : "app-tool anchors unavailable" };
  }
  fs.writeFileSync(assetPath, patched, "utf8");
  recordStrategy("acp-task-native-agent-tools", "upstream");
  return { matched: 1, changed: 1, assetName: apps[0] };
}

// The activity registry is one array literal of per-tool registries, spread in
// order. Since 26.1212 an inline entry can sit beside the spreads. Walk the
// elements exactly: every inline entry must name its own namespace and tool as
// direct properties, not inside nested metadata, and anything else, including a
// second assignment, leaves the registry unproved.
function activityRegistryAssignments(source, registry) {
  const { braceDepthAt, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const ownsKey = (entry, key) => matches(entry, new RegExp(`(?<=[{,])${key}:`, "g"))
    .filter(match => braceDepthAt(entry, 0, match.index) === 1).length === 1;
  const opening = new RegExp(`(?<![\\w$.])${registry.replace(/\$/g, "\\$")}=\\[`, "g");
  return matches(source, opening).map(match => {
    let at = match.index + match[0].length, spreads = 0;
    for (;;) {
      const spread = /^\.\.\.[A-Za-z_$][\w$]*/.exec(source.slice(at, at + 200));
      if (spread) {
        spreads += 1;
        at += spread[0].length;
      } else if (source[at] === "{") {
        const close = findMatchingBrace(source, at);
        const entry = close < 0 ? "" : source.slice(at, close + 1);
        if (!ownsKey(entry, "namespace") || !ownsKey(entry, "tool")) return null;
        at = close + 1;
      } else return null;
      if (source[at] === "]") return spreads >= 2 ? { start: match.index, text: source.slice(match.index, at + 1) } : null;
      if (source[at] !== ",") return null;
      at += 1;
    }
  });
}

function applyAcpNativeToolOpticsSource(source, rspack = false) {
  if (count(source, OPTICS_MARKER) === 1) return source;
  if (count(source, OPTICS_MARKER) !== 0) return source;
  // The current signed renderer collects separately initialized activity
  // registries into one spread array. Bind the same lookup and its unique
  // aggregate rather than a particular minified array owner.
  const lookupMatches = matches(source,
    /function (?<lookup>[A-Za-z_$][\w$]*)\(e\)\{return (?<registry>[A-Za-z_$][\w$]*)\.find\(t=>t\.namespace===e\.namespace&&t\.tool===e\.tool\)\}/g);
  let aggregate = null;
  if (lookupMatches.length === 1) {
    const lookupMatch = lookupMatches[0];
    const namespaceMatches = matches(source.slice(Math.max(0, lookupMatch.index - 500), lookupMatch.index),
      /\[\{namespace:([A-Za-z_$][\w$]*),render:[A-Za-z_$][\w$]*,renderAgentActivityIcon:[A-Za-z_$][\w$]*,tool:[A-Za-z_$][\w$]*\}/g);
    const assignments = activityRegistryAssignments(source, lookupMatch.groups.registry);
    const rspackNamespaces = [...new Set(matches(source, /\[([A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*),null\]\.map\([A-Za-z_$][\w$]*=>\(\{namespace:/g)
      .map(match => match[1]))];
    const namespace = rspack ? (rspackNamespaces.length === 1 ? rspackNamespaces[0] : null)
      : (namespaceMatches.length === 1 ? namespaceMatches[0][1] : null);
    if (namespace && assignments.length === 1 && assignments[0] !== null) {
      aggregate = { namespace,
        lookup: lookupMatch.groups.lookup, registry: lookupMatch.groups.registry,
        assignment: assignments[0] };
    }
  }
  // Activity argument schemas now live with their individual tools. Bind the
  // JSX factory through every native JSX alias used by this registry module.
  const jsxAliases = [...new Set(matches(source, /\(0,([\w$]+)\.jsx\)/g).map(match => match[1]))];
  const factories = jsxAliases.map(alias => matches(source,
    new RegExp(`(?<![\\w$])${alias.replace(/\$/g, "\\$")}=([\\w$]+)\\(\\)`, "g")));
  const factoryNames = new Set(factories.flatMap(entries => entries.map(match => match[1])));
  const rspackRuntime = rspack && jsxAliases.length === 1 &&
    new RegExp(`(?<![\\w$])${jsxAliases[0]}=[A-Za-z_$][\\w$]*\\("[^"]+"\\)`).test(source) ? jsxAliases[0] : null;
  if (!aggregate || (rspack ? !rspackRuntime : jsxAliases.length === 0 || factories.some(entries => entries.length !== 1) || factoryNames.size !== 1)) {
    warn("Signed ACP dynamic-tool activity anchors are not unique");
    return source;
  }
  const { namespace, lookup, registry } = aggregate;
  // Resolve the upstream JSX binding in module scope. A minified alias can
  // otherwise be shadowed by a renderer argument or one of its local values.
  const runtimeSource = rspack ? rspackRuntime : `${[...factoryNames][0]}()`;
  const runtime = "codexLinuxAcpJsxRuntime";
  const rendered = `/*${OPTICS_MARKER}*/` +
    `function codexLinuxAcpGetJsxRuntime(){return ${runtimeSource}}` + codexLinuxAcpActionTitle.toString() +
    codexLinuxAcpPurposeTitle.toString() + codexLinuxAcpOpticsProjection.toString() +
    codexLinuxAcpOpticsCache.toString() +
    `function codexLinuxAcpNativeToolOptics(e,t,icon,leading,context){` +
    `const ${runtime}=codexLinuxAcpGetJsxRuntime();` +
    `let names={acp_get_turn_grant:"Check this turn's ACP council",acp_get_grant_changes:"Check ACP grant changes",acp_get_session_startup_status:"Check session startup",acp_send_child_task:"Send message",acp_list_child_tasks:"List child tasks",acp_read_child_task:"Read child task",acp_read_context_occupancy:"Read context occupancy",acp_observe_child_task:"Observe child task",acp_peek_child_task:"Peek child task",acp_cancel_child_task:"Cancel child task",acp_manage_queued_followup:"Edit or delete queued message"},name=names[e.tool];if(!name)return null;` +
    `let args=e.arguments&&typeof e.arguments==="object"&&!Array.isArray(e.arguments)?e.arguments:{},` +
    `kind=typeof args.agent_kind==="string"&&args.agent_kind.length<=128?args.agent_kind:null,` +
    `child=typeof args.child_id==="string"&&args.child_id.length<=256?args.child_id:null,` +
    `groupCount=e.tool==="acp_observe_child_task"&&Array.isArray(args.child_ids)&&args.child_ids.length>0&&args.child_ids.length<=8?args.child_ids.length:0,` +
    `message=typeof args.message==="string"&&args.message.length<=32768?args.message:null,purpose=typeof args.purpose_label==="string"&&args.purpose_label.length<=160?args.purpose_label:null,reopen=typeof args.reopen_child_id==="string"&&args.reopen_child_id.length<=256?args.reopen_child_id:null,view=null;` +
    `try{let raw=Array.isArray(e.contentItems)?e.contentItems.find(x=>x?.type==="inputText")?.text:null,` +
    `mcp=e.result&&typeof e.result==="object"?e.result:e,` +
    `plain=Array.isArray(mcp?.content)?mcp.content.find(x=>x?.type==="text")?.text:null;` +
    `if(typeof raw!=="string")raw=plain;if(typeof raw==="string"&&raw.length<=4*1024*1024)view=codexLinuxAcpOpticsProjection(JSON.parse(raw),e.tool);` +
    `if(!view&&mcp?.structuredContent)view=codexLinuxAcpOpticsProjection(mcp.structuredContent,e.tool)}catch{}` +
    `let cache=codexLinuxAcpOpticsCache(),seen=globalThis.__codexLinuxAcpOpticsSeenScopes,candidate=typeof e.callId==="string"&&globalThis.__codexLinuxAcpOpticsCacheDisabled!==!0&&!(seen instanceof Map&&seen.get(e.callId)===null)?cache.get(e.callId):null,` +
    `scope=[context?.hostId,context?.threadId,context?.turnId],exact=x=>typeof x==="string"&&x.length>0&&x.length<=256,recorded=Array.isArray(candidate?.scope)&&candidate.scope.length===3?candidate.scope:null,` +
    `contradiction=recorded!==null&&scope.some((x,i)=>exact(x)&&exact(recorded[i])&&x!==recorded[i]),record=recorded!==null&&exact(scope[1])&&scope[1]===recorded[1]&&!contradiction?candidate:null;` +
    `if(!view&&record?.tool===e.tool&&record.expiresAtMs>Date.now())view=record.view;` +
    `let identityCache=globalThis.__codexLinuxAcpChildIdentity,taskChildren=identityCache instanceof Map&&typeof context?.threadId==="string"?identityCache.get(context.threadId):null,` +
    `actualChild=child||view?.childId||null,cachedIdentity=taskChildren instanceof Map&&actualChild?taskChildren.get(actualChild):null,` +
    `cachedObject=cachedIdentity!==null&&typeof cachedIdentity==="object"?cachedIdentity:null,` +
    `identityLabel=typeof cachedObject?.title==="string"?cachedObject.title:typeof cachedObject?.label==="string"?cachedObject.label:null,` +
    `identityTitle=identityLabel!==null?codexLinuxAcpActionTitle(identityLabel):null,` +
    `cachedRole=typeof cachedObject?.role==="string"?cachedObject.role:null,` +
    `actualKind=kind||view?.agentKind||(typeof cachedIdentity==="string"?cachedIdentity:cachedObject?.agentKind)||null,` +
    `target=view?.display?.agent||actualKind||(e.tool==="acp_cancel_child_task"?actualChild:null)||"ACP client",` +
    `operation=groupCount?"Wait for sessions":e.tool==="acp_send_child_task"&&child?"Follow up":e.tool==="acp_send_child_task"&&reopen?"Start linked replacement":""+name,` +
    `isChildCall=["acp_send_child_task","acp_read_child_task","acp_read_context_occupancy","acp_observe_child_task","acp_peek_child_task"].includes(e.tool),followUp=isChildCall&&e.tool==="acp_send_child_task"&&!!child,` +
    `identityPalette={agy:"#14b8a6","claude-code":"#f97316","codex-acp":"#22c55e","grok-build":"#ec4899",opencode:"#a855f7",pi:"#06b6d4",cursor:"#eab308",muse:"#6366f1",deepseek:"#268bff",mimo:"#ff87c2","qwen-code":"#63e2c0",vibe:"#a5b4fc",mcode:"#c18aff"},` +
    `roleNames={investigator:"Investigator",planner:"Planner",architect:"Architect",workhorse:"Workhorse",critic:"Critic","code-reviewer":"Code reviewer"},roleColors={investigator:"#22d3ee",planner:"#60a5fa",architect:"#c084fc",workhorse:"#4ade80",critic:"#fbbf24","code-reviewer":"#fb7185"},` +
    `roleCandidate=e.tool==="acp_send_child_task"?args.council_role:view?.councilRole,role=roleNames[roleCandidate]?roleCandidate:isChildCall&&roleNames[cachedRole]?cachedRole:null,` +
    `tone=c=>"color-mix(in srgb,"+c+" 55%,CanvasText)",roleColor=role?roleColors[role]:null,` +
    `actionTitle=e.tool==="acp_send_child_task"?(!child?codexLinuxAcpPurposeTitle(purpose||(reopen?view?.label:null))||codexLinuxAcpActionTitle(message):codexLinuxAcpActionTitle(message)):codexLinuxAcpActionTitle(view?.actionTitle),` +
    `rowTitle=groupCount?groupCount+" session"+(groupCount===1?"":"s"):followUp&&identityTitle?identityTitle:actionTitle||(isChildCall?identityTitle:null)||(!e.completed?"Task details pending":view?null:"Action unavailable"),` +
    `sessionTitleShown=!groupCount&&identityTitle!==null&&rowTitle===identityTitle&&(followUp||!actionTitle),` +
    `titleColor=sessionTitleShown?(roleColor||identityPalette[actualKind]||null):null,` +
    `showRole=isChildCall&&role!==null,showTitle=isChildCall&&rowTitle!==null,` +
    `roleBadge=showRole?${runtime}.jsx("span",{"aria-label":"Role: "+roleNames[role],style:{color:tone(roleColor),border:"1px solid currentColor",borderRadius:4,padding:"0 4px",fontSize:"0.8em",lineHeight:1.25,fontWeight:600,whiteSpace:"nowrap"},children:"Role: "+roleNames[role]}):null,` +
    `titleNode=showTitle?${runtime}.jsx("span",{dir:"auto",style:Object.assign({unicodeBidi:"isolate"},titleColor?{color:tone(titleColor)}:null),children:rowTitle}):null,` +
    `errorCode=view?.code||null,outcome=view?.ok===!0?"completed":view?.ok===!1?"failed":"unconfirmed",display=view?.display||null,` +
    `missing=candidate?contradiction?"this window recorded this call under another task or turn":"the recorded result belongs to no task this row can name":"this window recorded no host result for this call",` +
    `state=!e.completed?"Waiting for the ACP host.":outcome==="completed"?e.tool==="acp_get_turn_grant"?"ACP council for this turn":"Completed.":outcome==="failed"?errorCode==="council_empty"?"No council selected for this turn.":["council_not_recorded","council_revoked","council_turn_changed"].includes(errorCode)?"ACP is unavailable for this turn.":errorCode==="host_refused"?"The host refused this call.":errorCode==="host_request_failed"?"The ACP host request failed; the child outcome may still need verification.":"This call failed; no agent reply is implied.":record?.tooLarge?"Tool result exceeded the inline summary limit; open ACP activity for child detail.":e.success===!0?"Tool call completed. Its result is absent from this chat row; "+missing+". Inspect exact ACP activity for the outcome.":"This chat row has no host result; "+missing+". Inspect exact ACP activity before treating the request as delivered.";` +
    `if(t!=="row")return ${runtime}.jsxs("span",{children:["ACP · "+operation,showRole?" · ":null,roleBadge,showTitle?" · ":null,titleNode," · "+target]});` +
    `let severity=outcome!=="failed"||errorCode==="council_empty"?"neutral":["council_not_recorded","council_revoked","council_turn_changed"].includes(errorCode)?"warning":"error",rows=[${runtime}.jsx("div",{"data-acp-severity":severity,style:{fontWeight:650,color:severity==="error"?"color-mix(in srgb,#ef4444 70%,CanvasText)":severity==="warning"?"color-mix(in srgb,#d97706 80%,CanvasText)":"CanvasText"},children:display?display.title:state},"title")];` +
    `if(e.tool!=="acp_get_turn_grant"&&(actualKind||view?.modelId||typeof view?.effortId==="string")){let parts=[["Agent",actualKind,identityPalette[actualKind]||"#94a3b8"],[view?.modelId?"Model":"Requested model",view?.modelId||(e.tool==="acp_send_child_task"&&typeof args.model_id==="string"&&args.model_id.length<=256?args.model_id:null),"#60a5fa"],[typeof view?.effortId==="string"?"Effort":"Requested effort",typeof view?.effortId==="string"?view.effortId:e.tool==="acp_send_child_task"&&typeof args.effort_id==="string"&&args.effort_id.length<=256?args.effort_id:null,"#fbbf24"]].filter(p=>typeof p[1]==="string"),identity=parts.map(p=>p[0]+": "+(p[1]===""?"(empty)":p[1])).join(" · ");rows.push(${runtime}.jsx("div",{"aria-label":identity,style:{display:"flex",flexWrap:"wrap",gap:6,marginTop:6},children:parts.map(p=>${runtime}.jsx("span",{style:{padding:"2px 7px",borderRadius:6,overflowWrap:"anywhere",fontWeight:650,color:tone(p[2]),border:"1px solid color-mix(in srgb,CanvasText 18%,transparent)"},children:p[0]+": "+(p[1]===""?"(empty)":p[1])},p[0]))},"identity"));}` +
    `if(display?.body)rows.push(${runtime}.jsxs("section",{style:{marginTop:10,padding:"10px 12px",borderLeft:"3px solid color-mix(in srgb,#8b5cf6 68%,CanvasText)",borderRadius:8,background:"color-mix(in srgb,#8b5cf6 10%,Canvas)"},children:[${runtime}.jsx("strong",{style:{display:"block",marginBottom:6,fontSize:".82em",color:"color-mix(in srgb,#8b5cf6 68%,CanvasText)"},children:"ACP host report"}),${runtime}.jsx("pre",{style:{margin:0,maxHeight:288,overflow:"auto",whiteSpace:"pre-wrap",overflowWrap:"anywhere",font:"inherit",lineHeight:1.5},children:display.body})]},"body"));` +
    `if(view?.cancelState)rows.push(${runtime}.jsx("div",{children:view.cancelState==="confirmed"?"Exact ACP child cancellation was confirmed.":view.cancelState==="unconfirmed"?"ACP child cancellation is not confirmed; inspect exact activity before retrying.":"The turn was cancelled before ACP dispatch."},"cancel-state"));` +
    // Canonical harness colors are stable across ordering and model choices.
    // Text labels retain identity in forced-colors and for assistive technology.
    `if(e.tool==="acp_get_turn_grant"&&outcome==="completed"&&Array.isArray(view?.agents)){` +
    `let palette=identityPalette;` +
    `for(let [index,a] of view.agents.entries()){let color=palette[a.kind]||"#94a3b8",badge={padding:"2px 7px",borderRadius:6,overflowWrap:"anywhere",border:"1px solid color-mix(in srgb,CanvasText 18%,transparent)"};` +
    `rows.push(${runtime}.jsxs("div",{"aria-label":a.kind+" · "+a.modelId+" / "+a.effortId,style:{display:"flex",flexWrap:"wrap",gap:6,marginTop:6,borderLeft:"3px solid "+tone(color),paddingLeft:8},children:[` +
    `${runtime}.jsx("span",{style:{...badge,fontWeight:650,color:tone(color)},children:"Agent: "+a.kind}),` +
    `${runtime}.jsx("span",{style:{...badge,color:tone("#60a5fa")},children:"Model: "+a.modelId}),` +
    `${runtime}.jsx("span",{style:{...badge,color:tone("#fbbf24")},children:"Effort: "+(a.effortId===""?"(empty)":a.effortId)})]},"grant-"+JSON.stringify([a.kind,a.modelId,a.effortId,index])));}}` +
    `if(message!==null)rows.push(${runtime}.jsxs("section",{style:{marginTop:10,padding:"10px 12px",borderLeft:"3px solid Highlight",borderRadius:8,background:"color-mix(in srgb,Highlight 8%,Canvas)"},children:[${runtime}.jsx("strong",{style:{display:"block",marginBottom:6,fontSize:".82em",color:"Highlight"},children:"Prompt"}),${runtime}.jsx("pre",{style:{margin:0,maxHeight:192,overflow:"auto",whiteSpace:"pre-wrap",overflowWrap:"anywhere",font:"inherit",lineHeight:1.5},children:message})]},"message"));` +
    `if(reopen||view?.reopenedFromChildId)rows.push(${runtime}.jsx("div",{children:"Linked replacement for: "+(reopen||view.reopenedFromChildId)},"reopened-from"));` +
    `let meta=[actualChild,view?.status].filter(x=>typeof x==="string"&&x.length>0).join(" · ");` +
    `if(meta)rows.push(${runtime}.jsx("div",{style:{marginTop:10,paddingTop:8,borderTop:"1px solid color-mix(in srgb,CanvasText 14%,transparent)",fontSize:".78em",lineHeight:1.5,overflowWrap:"anywhere",color:"color-mix(in srgb,CanvasText 68%,Canvas)"},children:meta},"meta"));` +
    `return ${runtime}.jsxs("details",{className:"my-1 rounded-md border border-subtle text-size-chat",style:{padding:"8px 11px",lineHeight:1.45},children:[${runtime}.jsxs("summary",{className:"cursor-pointer focus-visible:outline focus-visible:outline-2",style:{fontWeight:600},children:[${runtime}.jsx("span",{style:{color:"Highlight"},children:"ACP"})," · ",operation,showRole?" · ":null,roleBadge,showTitle?" · ":null,titleNode," · ",${runtime}.jsx("span",{style:{color:"color-mix(in srgb,#8b5cf6 68%,CanvasText)"},children:target})]}),${runtime}.jsx("div",{style:{paddingTop:10},children:rows})]})}`;
  const entries = ["acp_get_turn_grant", "acp_get_grant_changes", "acp_refresh_agent_models", "acp_get_session_startup_status", "acp_send_child_task", "acp_list_child_tasks", "acp_read_child_task", "acp_read_context_occupancy", "acp_observe_child_task", "acp_peek_child_task", "acp_cancel_child_task"]
    .map((tool) => `,{namespace:${namespace},render:codexLinuxAcpNativeToolOptics,standaloneInConversation:!0,tool:${JSON.stringify(tool)}}`).join("");
  // Splice at the proven position: the same array text may also be assigned to
  // an unrelated name or property earlier in the module.
  const { start, text: original } = aggregate.assignment;
  const revised = original.slice(0, -1) + entries + "]";
  const updated = source.slice(0, start) + revised + source.slice(start + original.length);
  // A source map directive is a trailing line comment. Append before it so
  // the renderer is executable code rather than part of that comment.
  const sourceMap = /\n\/\/# sourceMappingURL=[^\n]*$/u.exec(updated);
  const patched = sourceMap
    ? updated.slice(0, sourceMap.index) + "\n" + rendered + updated.slice(sourceMap.index)
    : updated + "\n" + rendered;
  if (count(patched, OPTICS_MARKER) !== 1 ||
      count(patched, "standaloneInConversation:!0,tool:\"acp_send_child_task\"") !== 1 ||
      !patched.includes(`function ${lookup}(e){return ${registry}.find`)) {
    warn("ACP aggregate activity registry result is incomplete");
    return source;
  }
  return patched;
}

function applyAcpNativeToolOpticsPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) {
    recordStrategy("acp-task-native-tool-optics", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  }
  const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
  const { rspackModules, validateChunkSyntax } = require("./rspack-utils.js");
  const candidates = listWebviewScriptAssets(extractedDir).map(name => ({ name, filePath: path.join(assetsDir, name),
    source: fs.readFileSync(path.join(assetsDir, name), "utf8") }))
    .filter(asset => asset.source.includes(".find(t=>t.namespace===e.namespace&&t.tool===e.tool)") && asset.source.includes("__webpack_modules__={"));
  if (candidates.length) {
    const modules = candidates.map(asset => rspackModules(asset.source)
      .filter(module => module.body.includes(".find(t=>t.namespace===e.namespace&&t.tool===e.tool)")));
    if (modules.some(found => found.length !== 1) || new Set(modules.map(found => found[0].id)).size !== 1)
      return { matched: 0, changed: 0, reason: "native activity module not unique" };
    const edits = [];
    for (let i = 0; i < candidates.length; i++) {
      const asset = candidates[i], module = modules[i][0];
      if (module.body.includes(OPTICS_MARKER)) continue;
      const inner = module.body.slice(1, -1), patched = applyAcpNativeToolOpticsSource(inner, true);
      if (patched === inner) return { matched: 0, changed: 0, reason: "native activity anchors unavailable" };
      const next = asset.source.slice(0, module.start) + "{" + patched + "}" + asset.source.slice(module.end);
      validateChunkSyntax(next, asset.name);
      edits.push({ ...asset, next });
    }
    if (edits.length && edits.length !== candidates.length)
      return { matched: 0, changed: 0, reason: "partial native activity patch" };
    try { for (const edit of edits) fs.writeFileSync(edit.filePath, edit.next); }
    catch (error) { for (const edit of edits) fs.writeFileSync(edit.filePath, edit.source); throw error; }
    recordStrategy("acp-task-native-tool-optics", edits.length ? "upstream" : "already-applied");
    return { matched: candidates.length, changed: edits.length };
  }
  const names = fs.readdirSync(assetsDir).filter((name) => ACTIVITY_ASSET_PATTERN.test(name))
    .filter(name => fs.readFileSync(path.join(assetsDir, name), "utf8")
      .includes(".find(t=>t.namespace===e.namespace&&t.tool===e.tool)")).sort();
  if (names.length !== 1) {
    recordStrategy("acp-task-native-tool-optics", "none");
    return { matched: names.length, changed: 0, reason: "native activity bundle not unique" };
  }
  const assetPath = path.join(assetsDir, names[0]);
  const source = fs.readFileSync(assetPath, "utf8");
  const patched = applyAcpNativeToolOpticsSource(source);
  if (patched === source) {
    recordStrategy(
      "acp-task-native-tool-optics",
      source.includes(OPTICS_MARKER) ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0, reason: source.includes(OPTICS_MARKER) ? null : "native activity anchors unavailable" };
  }
  fs.writeFileSync(assetPath, patched, "utf8");
  recordStrategy("acp-task-native-tool-optics", "upstream");
  return { matched: 1, changed: 1, assetName: names[0] };
}

function applyAcpNativeToolContextSource(source) {
  if (count(source, CONTEXT_MARKER) === 1) {
    if (!alreadyContextPatchedCompletely(source)) warn("Existing ACP native context patch is incomplete");
    return source;
  }
  if (count(source, CONTEXT_MARKER) !== 0) {
    warn("ACP native context marker is duplicated");
    return source;
  }
  // The signed turn item owns the conversation and host identities. Pass them
  // through its dynamic-tool row rather than deriving scope from model
  // arguments. Its `turnId` prop is not the turn's id: the signed parent
  // passes `turnId: item.type === "system-error" ? retryTurnId : void 0`, so
  // the row sees undefined for every tool call and must not require it. It
  // is still passed so a defined value can contradict a cached record.
  const turnHeaders = matches(source,
    /function (?<name>[A-Za-z_$][\w$]*)\((?<props>[A-Za-z_$][\w$]*)\)\{(?:var [\w$,]+;)?let (?:[\w$]+,)*(?<memo>[A-Za-z_$][\w$]*)=\(0,[A-Za-z_$][\w$]*\.c\)\((?<slots>\d{1,4})\),\{item:(?<item>[A-Za-z_$][\w$]*),[^{}]{0,3500}?conversationId:(?<thread>[A-Za-z_$][\w$]*),[^{}]{0,3500}?hostId:(?<host>[A-Za-z_$][\w$]*),[^{}]{0,3500}?turnId:(?<turn>[A-Za-z_$][\w$]*),/g);
  const rowHeaders = matches(source,
    /function (?<name>[A-Za-z_$][\w$]*)\((?<props>[A-Za-z_$][\w$]*)\)\{let (?:[\w$]+,)*(?<memo>[A-Za-z_$][\w$]*)=\(0,[A-Za-z_$][\w$]*\.c\)\((?<slots>\d{1,4})\),\{conversationId:(?<thread>[A-Za-z_$][\w$]*),(?:enableTimelineTargets:[A-Za-z_$][\w$]*,)?agentActivityIcon:(?<icon>[A-Za-z_$][\w$]*),isLeadingSummaryPart:[A-Za-z_$][\w$]*,item:(?<item>[A-Za-z_$][\w$]*),variant:[A-Za-z_$][\w$]*\}=\k<props>,/g);
  const turnCases = matches(source,
    /case(?:`dynamic-tool-call`|"dynamic-tool-call"):\{(?:(?!case(?:`|"))[\s\S]){0,1800}?return (?<memo>[A-Za-z_$][\w$]*)\[(?<slot0>\d+)\]!==(?<icon>[A-Za-z_$][\w$]*)\|\|\k<memo>\[(?<slot1>\d+)\]!==(?<thread>[A-Za-z_$][\w$]*)(?:\|\|\k<memo>\[(?<slot2>\d+)\]!==(?<timeline>[A-Za-z_$][\w$]*))?\|\|\k<memo>\[(?<slot3>\d+)\]!==(?<item>[A-Za-z_$][\w$]*)\?\((?<result>[A-Za-z_$][\w$]*)=\(0,[A-Za-z_$][\w$]*\.jsx\)\((?<component>[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*),\{agentActivityIcon:\k<icon>,conversationId:\k<thread>,(?:enableTimelineTargets:\k<timeline>,)?item:\k<item>\}\),\k<memo>\[\k<slot0>\]=\k<icon>,\k<memo>\[\k<slot1>\]=\k<thread>,(?:\k<memo>\[\k<slot2>\]=\k<timeline>,)?\k<memo>\[\k<slot3>\]=\k<item>,\k<memo>\[(?<slot4>\d+)\]=\k<result>\):\k<result>=\k<memo>\[\k<slot4>\],\k<result>\}/g);
  // The signed row memoizes its inputs in a guarded block with an early-return
  // sentinel and a hidden-in-conversation gate.
  const rowRenderGuard = "(?<memo>[A-Za-z_$][\\w$]*)\\[(?<slot0>\\d+)\\]!==(?<icon>[A-Za-z_$][\\w$]*)" +
    "\\|\\|\\k<memo>\\[(?<slot1>\\d+)\\]!==(?<leading>[A-Za-z_$][\\w$]*)" +
    "\\|\\|\\k<memo>\\[(?<slot2>\\d+)\\]!==(?<item>[A-Za-z_$][\\w$]*)" +
    "\\|\\|\\k<memo>\\[(?<slot3>\\d+)\\]!==(?<variant>[A-Za-z_$][\\w$]*)";
  const rowRenderCall = "(?<result>[A-Za-z_$][\\w$]*)=(?<lookup>[A-Za-z_$][\\w$]*)(?:\\(\\k<item>\\))?" +
    "\\?\\.render\\?\\.\\(\\k<item>,\\k<variant>,\\k<icon>,\\k<leading>\\)";
  const rowRenderWrites = "\\k<memo>\\[\\k<slot0>\\]=\\k<icon>,\\k<memo>\\[\\k<slot1>\\]=\\k<leading>," +
    "\\k<memo>\\[\\k<slot2>\\]=\\k<item>,\\k<memo>\\[\\k<slot3>\\]=\\k<variant>," +
    "\\k<memo>\\[(?<slot4>\\d+)\\]=\\k<result>";
  const rowRenders = matches(source, new RegExp(rowRenderGuard + "(?<guardEnd>\\)\\{)[\\s\\S]{0,400}?" + rowRenderCall +
    "[\\s\\S]{0,200}?" + rowRenderWrites, "g"));
  if (turnHeaders.length !== 1 || rowHeaders.length !== 1 || turnCases.length !== 1 || rowRenders.length !== 1) {
    warn("Signed ACP turn, row, or renderer context anchor is not unique");
    return source;
  }
  const turn = turnHeaders[0].groups;
  const row = rowHeaders[0].groups;
  const call = turnCases[0].groups;
  const render = rowRenders[0].groups;
  const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
  const caseOpen = turnCases[0].index + turnCases[0][0].indexOf("{");
  if (findMatchingBrace(source, caseOpen) !== turnCases[0].index + turnCases[0][0].length - 1) {
    warn("ACP dynamic-tool row is outside its signed case");
    return source;
  }
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!/Symbol\.for\((?:`react\.early_return_sentinel`|"react\.early_return_sentinel")\)/.test(rowRenders[0][0]) ||
      !new RegExp(`${escape(render.lookup)}\\?\\.hiddenInConversation===!0`).test(rowRenders[0][0])) {
    warn("Signed ACP row sentinel or hidden-in-conversation gate is unavailable");
    return source;
  }
  let sameComponent = call.component === row.name;
  if (!sameComponent && call.component.includes(".") && source.includes("__webpack_modules__={")) {
    const [alias, exportName] = call.component.split(".");
    const { rspackModules } = require("./rspack-utils.js");
    const modules = rspackModules(source), owners = modules.filter(module => module.body.includes(rowHeaders[0][0])),
      callers = modules.filter(module => module.body.includes(turnCases[0][0]));
    if (owners.length === 1 && callers.length === 1) {
      const owner = owners[0], caller = callers[0];
      const exported = new RegExp(`(?:\\{|,)${escape(exportName)}:\\(\\)=>${escape(row.name)}(?=[,}])`).test(owner.body);
      const imported = new RegExp(`(?<![\\w$])${escape(alias)}=${escape(caller.params[2])}\\(${JSON.stringify(owner.id)}\\)`).test(caller.body);
      sameComponent = exported && imported;
    }
  }
  if (!sameComponent || call.memo !== turn.memo || call.item !== turn.item ||
      call.thread !== turn.thread || render.memo !== row.memo || render.item !== row.item ||
      render.icon !== row.icon || source.lastIndexOf("function ", turnCases[0].index) !== turnHeaders[0].index ||
      source.lastIndexOf("function ", rowRenders[0].index) !== rowHeaders[0].index ||
      Number(turn.slots) <= Number(call.slot4) || Number(row.slots) <= Number(render.slot4)) {
    warn("ACP activity context does not belong to one signed turn and row");
    return source;
  }
  const turnHostSlot = Number(turn.slots);
  const turnIdSlot = turnHostSlot + 1;
  const rowThreadSlot = Number(row.slots);
  const rowHostSlot = rowThreadSlot + 1;
  const rowTurnSlot = rowThreadSlot + 2;
  const hostName = "codexLinuxAcpOpticsHostId";
  const turnName = "codexLinuxAcpOpticsTurnId";
  const newTurnHeader = turnHeaders[0][0].replace(`.c)(${turn.slots})`, `.c)(${turnIdSlot + 1})`);
  const newRowHeader = rowHeaders[0][0]
    .replace(`.c)(${row.slots})`, `.c)(${rowTurnSlot + 1})`)
    .replace(`conversationId:${row.thread},`, () => `conversationId:${row.thread},hostId:${hostName},turnId:${turnName},`);
  const hasTimelineProp = turnCases[0][0].includes("enableTimelineTargets:");
  const hasTimelineSlot = call.timeline != null;
  if (hasTimelineProp !== hasTimelineSlot ||
      (hasTimelineSlot && !turnCases[0][0].includes(`${call.memo}[${call.slot2}]=${call.timeline},`))) {
    warn("ACP dynamic-tool row timeline slot mismatch");
    return source;
  }
  const newTurnCase = turnCases[0][0]
    .replace(`${turn.memo}[${call.slot3}]!==${call.item}?(`,
      () => `${turn.memo}[${call.slot3}]!==${call.item}||${turn.memo}[${turnHostSlot}]!==${turn.host}||${turn.memo}[${turnIdSlot}]!==${turn.turn}?(`)
    .replace(
      hasTimelineSlot
        ? `enableTimelineTargets:${call.timeline},item:${call.item}})`
        : `conversationId:${call.thread},item:${call.item}})`,
      () => hasTimelineSlot
        ? `enableTimelineTargets:${call.timeline},hostId:${turn.host},item:${call.item},turnId:${turn.turn}})`
        : `conversationId:${call.thread},hostId:${turn.host},item:${call.item},turnId:${turn.turn}})`,
    )
    .replace(`${turn.memo}[${call.slot4}]=${call.result}):`,
      () => `${turn.memo}[${call.slot4}]=${call.result},${turn.memo}[${turnHostSlot}]=${turn.host},${turn.memo}[${turnIdSlot}]=${turn.turn}):`);
  const newRowRender = rowRenders[0][0]
    .replace(`${row.memo}[${render.slot3}]!==${render.variant}${render.guardEnd}`,
      () => `${row.memo}[${render.slot3}]!==${render.variant}||${row.memo}[${rowThreadSlot}]!==${row.thread}||${row.memo}[${rowHostSlot}]!==${hostName}||${row.memo}[${rowTurnSlot}]!==${turnName}${render.guardEnd}`)
    .replace(`?.render?.(${render.item},${render.variant},${render.icon},${render.leading})`,
      () => `?.render?.(${render.item},${render.variant},${render.icon},${render.leading},{hostId:${hostName},threadId:${row.thread},turnId:${turnName}})`)
    .replace(`${row.memo}[${render.slot4}]=${render.result}`,
      () => `${row.memo}[${render.slot4}]=${render.result},${row.memo}[${rowThreadSlot}]=${row.thread},${row.memo}[${rowHostSlot}]=${hostName},${row.memo}[${rowTurnSlot}]=${turnName}`);
  if ([newTurnHeader, newRowHeader, newTurnCase, newRowRender].some((part, index) =>
      part === [turnHeaders[0][0], rowHeaders[0][0], turnCases[0][0], rowRenders[0][0]][index])) {
    warn("ACP signed activity context replacement was incomplete");
    return source;
  }
  let patched = source.replace(turnHeaders[0][0], () => newTurnHeader);
  patched = patched.replace(rowHeaders[0][0], () => `/*${CONTEXT_MARKER}*/${newRowHeader}`);
  patched = patched.replace(turnCases[0][0], () => newTurnCase);
  patched = patched.replace(rowRenders[0][0], () => newRowRender);
  if (count(patched, CONTEXT_MARKER) !== 1 ||
      !patched.includes(`?.render?.(${render.item},${render.variant},${render.icon},${render.leading},{hostId:${hostName},threadId:${row.thread},turnId:${turnName}})`)) {
    warn("ACP signed activity context result was incomplete");
    return source;
  }
  return patched;
}

function alreadyContextPatchedCompletely(source) {
  return count(source, CONTEXT_MARKER) === 1 &&
    /\.jsx\)\([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*,\{agentActivityIcon:[A-Za-z_$][\w$]*,conversationId:[A-Za-z_$][\w$]*,(?:enableTimelineTargets:[A-Za-z_$][\w$]*,)?hostId:[A-Za-z_$][\w$]*,item:[A-Za-z_$][\w$]*,turnId:[A-Za-z_$][\w$]*\}\)/.test(source) &&
    /\.render\?\.\([A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*,\{hostId:codexLinuxAcpOpticsHostId,threadId:[A-Za-z_$][\w$]*,turnId:codexLinuxAcpOpticsTurnId\}\)/.test(source) &&
    source.includes("hostId:codexLinuxAcpOpticsHostId,turnId:codexLinuxAcpOpticsTurnId");
}

function applyAcpNativeToolContextPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  if (!fs.existsSync(assetsDir)) {
    recordStrategy("acp-task-native-tool-context", "none");
    return { matched: 0, changed: 0, reason: "webview assets directory missing" };
  }
  const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
  const candidates = listWebviewScriptAssets(extractedDir)
    .map((name) => ({ name, source: fs.readFileSync(path.join(assetsDir, name), "utf8") }))
    .filter(({ source }) => source.includes("agentActivityIcon:") &&
      ((source.includes("enableTimelineTargets:") && source.includes("renderToolActivityInWorkMode:")) ||
        (source.includes("isLeadingSummaryPart:") && source.includes("hiddenInConversation") && source.includes("?.render?.("))));
  if (candidates.length !== 1) {
    recordStrategy("acp-task-native-tool-context", "none");
    return { matched: candidates.length, changed: 0, reason: "ACP activity context asset not unique" };
  }
  const { name, source } = candidates[0];
  const assetPath = path.join(assetsDir, name);
  if (source.includes(CONTEXT_MARKER) && !alreadyContextPatchedCompletely(source)) {
    recordStrategy("acp-task-native-tool-context", "none");
    return { matched: 1, changed: 0, reason: "existing ACP native context patch is incomplete" };
  }
  const patched = applyAcpNativeToolContextSource(source);
  if (patched === source) {
    recordStrategy(
      "acp-task-native-tool-context",
      source.includes(CONTEXT_MARKER) ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0, reason: source.includes(CONTEXT_MARKER) ? null : "native context anchors unavailable" };
  }
  fs.writeFileSync(assetPath, patched, "utf8");
  recordStrategy("acp-task-native-tool-context", "upstream");
  return { matched: 1, changed: 1, assetName: name };
}

const descriptors = [{
  id: "acp-task-native-agent-tools",
  phase: "extracted-app:post-webview",
  order: 20766,
  ciPolicy: "optional",
  skipDescription: "ACP Codex-native child-task app tools patch",
  apply: applyAcpNativeAgentToolsPatch,
  status: (result, warnings) => ({
    status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? warnings[0] ?? null,
  }),
}, {
  id: "acp-task-native-tool-optics",
  phase: "extracted-app:post-webview",
  order: 20767,
  ciPolicy: "optional",
  skipDescription: "expandable native ACP tool-call activity",
  apply: applyAcpNativeToolOpticsPatch,
  status: (result, warnings) => ({
    status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? warnings[0] ?? null,
  }),
}, {
  id: "acp-task-native-tool-context",
  phase: "extracted-app:post-webview",
  order: 20768,
  ciPolicy: "optional",
  skipDescription: "exact signed turn context for native ACP activity",
  apply: applyAcpNativeToolContextPatch,
  status: (result, warnings) => ({
    status: result?.changed ? "applied" : result?.matched && !result?.reason ? "already-applied" : "skipped-optional",
    reason: result?.reason ?? warnings[0] ?? null,
  }),
}];

module.exports = { PATCH_MARKER, OPTICS_MARKER, CONTEXT_MARKER, TOOL_ACTIONS, TOOL_CASES, toolRuntimeSource,
  codexLinuxAcpActionTitle, codexLinuxAcpPurposeTitle, codexLinuxAcpOpticsProjection, codexLinuxAcpRememberOptics, codexLinuxAcpOpticsCache,
  codexLinuxAcpPersistOptics,
  applyAcpNativeAgentToolsSource, applyAcpNativeAgentToolsSplitSources, applyAcpNativeAgentToolsPatch,
  applyAcpNativeToolOpticsSource, applyAcpNativeToolOpticsPatch,
  applyAcpNativeToolContextSource, applyAcpNativeToolContextPatch, descriptors };
