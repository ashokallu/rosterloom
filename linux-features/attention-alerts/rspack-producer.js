"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { REMOTE_HELPERS, COMPACTION_HELPER } = require("./modern-producer.js");

const SERVICE_MARKER = "codexLinuxAttentionRspackProducerV1";
const QUESTION_MARKER = "codexLinuxAttentionRspackQuestionV1";
const ID = "[A-Za-z_$][\\w$]*";
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unique = (source, pattern) => {
  const matches = [...source.matchAll(new RegExp(pattern, "gu"))];
  return matches.length === 1 ? matches[0] : null;
};
const replace = (source, before, after) => {
  const at = source.indexOf(before);
  if (at < 0 || source.indexOf(before, at + before.length) !== -1) return null;
  return source.slice(0, at) + after + source.slice(at + before.length);
};
const dispatch = (kind, payload) => `codexLinuxAttentionDispatchMessage(${JSON.stringify(kind)},${payload})`;

function remoteContract(source) {
  const prefix = `let (?<focused>${ID})=!1!==${ID}\\.current,(?<mode>${ID})=${ID}\\?\\?"unfocused",(?<suppressed>${ID})="off"===\\k<mode>\\|\\|"unfocused"===\\k<mode>&&\\k<focused>;for\\(let (?<task>${ID}) of (?<list>${ID})\\)\\{let (?<previous>${ID})=(?<map>${ID})\\.get\\(\\k<task>\\.id\\)\\?\\?!1,(?<unread>${ID})=\\k<task>\\.has_unread_turn;\\k<map>\\.set\\(\\k<task>\\.id,\\k<unread>\\),\\k<previous>\\|\\|!\\k<unread>\\|\\|\\k<suppressed>\\|\\|`;
  const namedMatches = [...source.matchAll(new RegExp(`${prefix}(?<notify>${ID})\\(\\{scope:(?<scope>${ID}),task:\\k<task>\\}\\)\\}`, "gu"))];
  const inlineMatches = [...source.matchAll(new RegExp(`${prefix}async function\\(\\{scope:(?<callbackScope>${ID}),task:(?<callbackTask>${ID})\\}\\)\\{`, "gu"))];
  if (namedMatches.length + inlineMatches.length !== 1) return null;
  const [named] = namedMatches, [inline] = inlineMatches;
  if (named) return named;
  if (!inline) return null;
  const open = inline.index + inline[0].length - 1;
  const close = findMatchingBrace(source, open);
  if (close < 0) return null;
  const tail = new RegExp(`^\\(\\{scope:(?<scope>${ID}),task:${escape(inline.groups.task)}\\}\\)\\}`).exec(source.slice(close + 1, close + 200));
  if (!tail || !source.slice(open, close + 1).includes("[desktop-notifications] remote task details unavailable")) return null;
  const result = [source.slice(inline.index, close + 1 + tail[0].length)];
  result.index = inline.index;
  result.groups = { ...inline.groups, scope: tail.groups.scope };
  result.inlineBody = { open, close };
  return result;
}

function serviceContracts(source, requireName) {
  const intro = unique(source, `\\(function\\((?<host>${ID}),(?<options>${ID})\\)\\{(?<log>${ID}(?:\\.${ID})*)\\.info\\("\\[desktop-notifications\\] service starting"\\)`);
  const quiet = unique(source, `let (?<quiet>${ID})=function\\((?<arg>${ID})\\)\\{(?<body>[\\s\\S]{1,1800}?)\\}\\((?<event>${ID})\\);if\\(null==\\k<quiet>\\)return void`);
  const hard = unique(source, `\\((?<event>${ID}),(?<thread>${ID})\\)=>\\{var (?<decl>${ID}(?:,${ID})*);if\\((?<eventAlias>${ID})=\\k<event>,(?<threadAlias>${ID})=\\k<thread>,(?<hard>[\\s\\S]{1,1600}?)\\|\\|(?<focus>${ID})\\(\\)\\)return void (?<log>${ID}(?:\\.${ID})*)\\.debug\\("\\[desktop-notifications\\] suppressed turn-complete"`);
  const hidden = unique(source, `(?<thread>${ID})\\?\\.threadAccess==="shared"\\|\\|\\k<thread>\\?\\.parentThreadId!=null\\|\\|\\(0,(?<module>${ID})\\.(?<fn>${ID})\\)\\(\\k<thread>\\?\\.source\\)\\?\\.parentThreadId!=null`);
  const approval = unique(source, `\\((?<request>${ID}),(?<thread>${ID})\\)=>\\{if\\((?<guard>${ID})\\(\\k<request>\\.conversationId\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed approval"`);
  const question = unique(source, `\\((?<request>${ID}),(?<thread>${ID})\\)=>\\{var ${ID};if\\((?<guard>${ID})\\(\\k<request>\\.conversationId\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed question"`);
  const stop = unique(source, `(?<request>${ID})=>\\{for\\(let ${ID} of\\["approval","question"\\]\\)`);
  const seed = unique(source, `for\\(let (?<task>${ID}) of\\((?<map>${ID})\\.clear\\(\\),(?<list>${ID})\\)\\)\\k<map>\\.set\\(\\k<task>\\.id,\\k<task>\\.has_unread_turn\\);`);
  const remote = remoteContract(source);
  const questionCall = unique(source, `\\(0,(?<alias>${ID})\\.(?<export>${ID})\\)\\(\\{scope:(?<scope>${ID}),hostId:(?<host>${ID}),shouldSuppress:(?<guard>${ID}),getNavigation:(?<nav>${ID}),showNotification:(?<show>${ID})\\}\\)`);
  const badge = unique(source, `(${ID}(?:\\.${ID})*)\\.dispatchMessage\\("electron-set-badge-count",\\{count:`);
  const subscribe = unique(source, `event:"turn-completed",listener:(?<listener>${ID})\\}`);
  const localField = unique(source, `id:\x60turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]{1,500},(?<event>${ID})\\.conversationId,\\k<event>\\.turnId\\]\\)\\}\\x60,deduplicate:!0,kind:"turn-complete",`);
  const remoteField = unique(source, `id:\x60remote-turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]{1,500},(?<task>${ID})\\.id,[^\\]]{1,500}\\]\\)\\}\\x60,deduplicate:[^,]+,kind:"turn-complete",`);
  if (![intro, quiet, hard, hidden, approval, question, stop, seed, remote, questionCall, badge, subscribe, localField, remoteField].every(Boolean)) return null;
  if (quiet.groups.event !== hard.groups.event || localField.groups.event !== hard.groups.event ||
      approval.groups.guard !== question.groups.guard || question.groups.guard !== questionCall.groups.guard ||
      questionCall.groups.host !== intro.groups.host || seed.groups.map !== remote.groups.map ||
      seed.groups.list !== remote.groups.list ||
      remote.inlineBody && (remoteField.index < remote.inlineBody.open || remoteField.index >= remote.inlineBody.close ||
        remoteField.groups.task !== remote.groups.callbackTask)) return null;
  const importMatch = unique(source, `(?<![\\w$])${escape(questionCall.groups.alias)}=${escape(requireName)}\\("(?<id>[^"\\\\]+)"\\)`);
  if (!importMatch) return null;
  return { intro, quiet, hard, hidden, approval, question, stop, seed, remote, questionCall, badge, subscribe, localField, remoteField, questionModuleId: importMatch.groups.id };
}

function questionContracts(source) {
  const header = unique(source, `function (?<fn>${ID})\\(\\{scope:(?<scope>${ID}),hostId:(?<host>${ID}),shouldSuppress:(?<suppress>${ID}),getNavigation:(?<nav>${ID}),showNotification:(?<show>${ID})\\}\\)`);
  const guard = unique(source, `(?<stream>${ID})\\?\\.role==="follower"\\|\\|void 0===(?<thread>${ID})\\|\\|`) ??
    unique(source, `\\|\\|void 0===(?<thread>${ID})(?=\\)return;let ${ID}=\\k<thread>\\?\\.entityKey;)`);
  const stop = unique(source, `if\\(!(?<map>${ID})\\.delete\\((?<key>${ID})\\)\\)return;`);
  const start = unique(source, `(?<flag>${ID})\\|\\|\\(\\k<flag>=!0,(?<show>${ID})\\(\\{id:(?<key>${ID}),kind:"question"`);
  if (![header, guard, stop, start].every(Boolean) || header.groups.show !== start.groups.show || stop.groups.key !== start.groups.key) return null;
  return { header, guard, stop, start };
}

// The signed renderer reaches the main process through the host message bus
// (`<alias>.O1`). The badge count now goes through an app service, so the bus
// is proved from the module's other dispatches and its single import.
function hostMessageBus(source, requireName) {
  const aliases = new Set([...source.matchAll(new RegExp(`(?<![\\w$.])(${ID})\\.O1\\.dispatchMessage\\(`, "gu"))]
    .map(match => match[1]));
  if (aliases.size !== 1) return null;
  const [alias] = aliases;
  const imported = unique(source, `(?<![\\w$])${escape(alias)}=${escape(requireName)}\\("[^"\\\\]+"\\)`);
  return imported ? `${alias}.O1` : null;
}

// Newer upstream builds route turn outcomes through a shared suppression
// function and no longer contain the remote-task unread notification producer.
// Match that complete shape separately: if any old remote producer remains,
// refuse this route rather than silently discarding its alerts.
function patchCurrentService(source, requireName) {
  if (source.includes("has_unread_turn") || source.includes("remote-turn-") ||
      source.includes("remote task details unavailable")) return null;
  const intro = unique(source, `\\(function\\((?<host>${ID}),(?<options>${ID})\\)\\{(?<log>${ID}(?:\\.${ID})*)\\.info\\("\\[desktop-notifications\\] service starting"\\)`);
  const turn = unique(source, `\\((?<event>${ID}),(?<thread>${ID}),(?<context>${ID})\\)=>\\{var (?<decl>${ID}(?:,${ID})*);if\\((?<hard>${ID})\\(\\k<event>,\\k<thread>\\)\\)return void (?<log>${ID}(?:\\.${ID})*)\\.debug\\("\\[desktop-notifications\\] suppressed turn-complete"`);
  const hard = turn && unique(source, `function ${escape(turn.groups.hard)}\\((?<event>${ID}),(?<thread>${ID})\\)\\{return(?<predicate>[\\s\\S]{1,1200}?)\\|\\|(?<focus>${ID})\\(\\)\\}`);
  const quiet = turn && unique(source, `let (?<result>${ID})=(?<fn>${ID})\\(${escape(turn.groups.event)}\\);if\\(null==\\k<result>\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed quiet turn-complete"`);
  const quietDefinition = quiet && unique(source, `function ${escape(quiet.groups.fn)}\\((?<arg>${ID})\\)\\{`);
  const legacyHidden = unique(source, `(?<thread>${ID})\\?\\.threadAccess==="shared"\\|\\|\\k<thread>\\?\\.parentThreadId!=null\\|\\|\\(0,(?<module>${ID})\\.(?<fn>${ID})\\)\\(\\k<thread>\\?\\.source\\)\\?\\.parentThreadId!=null`);
  const hidden = legacyHidden ?? unique(source,
    `${ID}\\.signal\\.aborted\\|\\|(?<thread>${ID})\\?\\.threadAccess==="shared"\\|\\|\\k<thread>\\?\\.isSubagent\\|\\|`);
  const approval = unique(source, `\\((?<request>${ID}),(?<thread>${ID})\\)=>\\{if\\((?<guard>${ID})\\(\\k<request>\\.conversationId\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed approval"`);
  const question = unique(source, `\\((?<request>${ID}),(?<thread>${ID})\\)=>\\{var ${ID};if\\((?<guard>${ID})\\(\\k<request>\\.conversationId\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed question"`);
  const stop = unique(source, `(?<request>${ID})=>\\{for\\(let ${ID} of\\["approval","question"\\]\\)`);
  const questionCall = unique(source, `\\(0,(?<alias>${ID})\\.(?<export>${ID})\\)\\(\\{scope:(?<scope>${ID}),hostId:(?<host>${ID}),shouldSuppress:(?<guard>${ID}),getNavigation:(?<nav>${ID}),showNotification:(?<show>${ID})\\}\\)`);
  const bus = hostMessageBus(source, requireName);
  const subscribe = unique(source, `event:"turn-completed",listener:(?<listener>${ID})\\}`);
  const localField = unique(source, `id:\x60turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]{1,500},(?<event>${ID})\\.conversationId,\\k<event>\\.turnId\\]\\)\\}\\x60,deduplicate:!0,kind:"turn-complete",`);
  if (![intro, turn, hard, quiet, quietDefinition, hidden, approval, question, stop, questionCall, bus, subscribe, localField].every(Boolean) ||
      approval.groups.guard !== question.groups.guard || question.groups.guard !== questionCall.groups.guard ||
      questionCall.groups.host !== intro.groups.host || localField.groups.event !== turn.groups.event) return null;
  const quietOpen = quietDefinition.index + quietDefinition[0].length - 1;
  const quietClose = findMatchingBrace(source, quietOpen);
  const quietBody = quietClose < 0 ? "" : source.slice(quietOpen, quietClose);
  if (!quietBody.includes("lastAgentMessage") || !quietBody.includes("DONT_NOTIFY") ||
      !hard.groups.predicate.includes("hasPendingContinuation")) return null;
  const importMatch = unique(source, `(?<![\\w$])${escape(questionCall.groups.alias)}=${escape(requireName)}\\("(?<id>[^"\\\\]+)"\\)`);
  if (!importMatch) return null;
  const { host, options } = intro.groups, h = hard.groups, t = turn.groups, hiddenFields = hidden.groups;
  const subagent = legacyHidden
    ? `e?.parentThreadId!=null||(0,${hiddenFields.module}.${hiddenFields.fn})(e?.source)?.parentThreadId!=null`
    : "e?.isSubagent===!0";
  const helper = `function codexLinuxAttentionTurnHard(${h.event},${h.thread}){return${h.predicate}}` +
    `function codexLinuxAttentionTurnModeOff(){return(${options}.getTurnMode?.()??"unfocused")==="off"}` +
    `function codexLinuxAttentionRequestDisabled(e){return(e==="permission"?${options}.getPermissionsEnabled?.():${options}.getQuestionsEnabled?.())===!1}` +
    `function codexLinuxAttentionHidden(e){return e?.threadAccess==="shared"||${subagent}}`;
  const outcome = dispatch("codex-linux-task-outcome", `{conversationId:${t.event}.conversationId,transitionId:"turn-"+${t.event}.turnId,status:${t.event}.turn?.status??${t.event}.status??null}`);
  const trigger = `if(!${t.event}.codexLinuxCompactionOnly&&!codexLinuxAttentionTurnHard(${t.event},${t.thread})&&!codexLinuxAttentionTurnModeOff()&&!codexLinuxAttentionHidden(${t.thread})&&${quiet.groups.fn}(${t.event})!=null&&typeof ${t.event}.turnId==="string"&&${t.event}.turnId.length>0)${outcome};`;
  const edits = [
    [intro[0], intro[0].replace(`{${intro.groups.log}.info`, `{${helper}${intro.groups.log}.info`)],
    [turn[0], turn[0].replace(`;if(${t.hard}`, `;${trigger}if(${t.hard}`)],
    [subscribe[0], `event:"turn-completed",includeCompletedTurn:!0,listener:({event:e,completedTurn:t})=>${subscribe.groups.listener}({...e,codexLinuxCompactionOnly:codexLinuxAttentionCompactionOnly(t)})}`],
    [localField[0], `${localField[0]}codexLinuxTaskStatus:${localField.groups.event}.status,`],
  ];
  for (const [item, kind] of [[approval, "permission"], [question, "question"]]) {
    const g = item.groups;
    const start = dispatch("codex-linux-attention-event", `{action:"start",kind:${JSON.stringify(kind)},conversationId:${g.request}.conversationId,transitionId:${JSON.stringify(kind === "permission" ? "approval-" : "question-")}+${host}+"-"+${g.request}.requestId}`);
    edits.push([item[0], item[0].replace(`if(${g.guard}`, `!codexLinuxAttentionRequestDisabled(${JSON.stringify(kind)})&&!codexLinuxAttentionHidden(${g.thread})&&${start};if(${g.guard}`)]);
  }
  const stopRequest = stop.groups.request;
  edits.push([stop[0], `${stopRequest}=>{${dispatch("codex-linux-attention-event", `{action:"stop",transitionId:"approval-"+${host}+"-"+${stopRequest}.params.requestId}`)};${dispatch("codex-linux-attention-event", `{action:"stop",transitionId:"question-"+${host}+"-"+${stopRequest}.params.requestId}`)};${stop[0].slice(stop[0].indexOf("for("))}`]);
  const call = questionCall.groups;
  edits.push([questionCall[0], questionCall[0].replace(`shouldSuppress:${call.guard},`,
    `shouldSuppress:codexLinuxQuestionThreadId=>codexLinuxAttentionRequestDisabled("question"),codexLinuxAttentionDispatch:codexLinuxAttentionDispatchMessage,codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden,`)]);
  let patched = source;
  for (const [before, after] of edits) {
    patched = replace(patched, before, after);
    if (patched === null) return null;
  }
  const runtime = `/*${SERVICE_MARKER}*/${REMOTE_HELPERS}${COMPACTION_HELPER}` +
    `function codexLinuxAttentionDispatchMessage(e,t){${bus}.dispatchMessage(e,t)}`;
  return { body: patched.slice(0, -1) + `;${runtime}}`, questionModuleId: importMatch.groups.id };
}

function patchService(source, requireName) {
  const c = serviceContracts(source, requireName);
  if (!c) return patchCurrentService(source, requireName);
  const { host, options } = c.intro.groups;
  const h = c.hard.groups, q = c.quiet.groups, hidden = c.hidden.groups;
  const helper = `function codexLinuxAttentionTurnHard(${h.eventAlias},${h.threadAlias}){return ${h.hard}}` +
    `function codexLinuxAttentionTurnText(${q.arg}){${q.body}}` +
    `function codexLinuxAttentionTurnModeOff(){return(${options}.getTurnMode?.()??"unfocused")==="off"}` +
    `function codexLinuxAttentionRequestDisabled(e){return(e==="permission"?${options}.getPermissionsEnabled?.():${options}.getQuestionsEnabled?.())===!1}` +
    `function codexLinuxAttentionHidden(e){return e?.threadAccess==="shared"||e?.parentThreadId!=null||(0,${hidden.module}.${hidden.fn})(e?.source)?.parentThreadId!=null}`;
  const outcome = dispatch("codex-linux-task-outcome", `{conversationId:${h.event}.conversationId,transitionId:"turn-"+${h.event}.turnId,status:${h.event}.turn?.status??${h.event}.status??null}`);
  const hardReplacement = `(${h.event},${h.thread})=>{var ${h.decl};let codexLinuxAttentionHard=codexLinuxAttentionTurnHard(${h.event},${h.thread});` +
    `if(!${h.event}.codexLinuxCompactionOnly&&!codexLinuxAttentionHard&&!codexLinuxAttentionTurnModeOff()&&!codexLinuxAttentionHidden(${h.thread})&&codexLinuxAttentionTurnText(${h.event})!=null&&typeof ${h.event}.turnId==="string"&&${h.event}.turnId.length>0)${outcome};` +
    `if(${h.eventAlias}=${h.event},${h.threadAlias}=${h.thread},codexLinuxAttentionHard||${h.focus}())return void ${h.log}.debug("[desktop-notifications] suppressed turn-complete"`;
  const edits = [[c.intro[0], c.intro[0].replace(`{${c.intro.groups.log}.info`, `{${helper}${c.intro.groups.log}.info`)],
    [c.hard[0], hardReplacement],
    [c.quiet[0], c.quiet[0].replace(`function(${q.arg}){${q.body}}(${q.event})`, `codexLinuxAttentionTurnText(${q.event})`)],
    [c.subscribe[0], `event:"turn-completed",includeCompletedTurn:!0,listener:({event:e,completedTurn:t})=>${c.subscribe.groups.listener}({...e,codexLinuxCompactionOnly:codexLinuxAttentionCompactionOnly(t)})}`],
    [c.localField[0], `${c.localField[0]}codexLinuxTaskStatus:${c.localField.groups.event}.status,`]];
  for (const [item, kind] of [[c.approval, "permission"], [c.question, "question"]]) {
    const g = item.groups;
    const start = dispatch("codex-linux-attention-event", `{action:"start",kind:${JSON.stringify(kind)},conversationId:${g.request}.conversationId,transitionId:${JSON.stringify(kind === "permission" ? "approval-" : "question-")}+${host}+"-"+${g.request}.requestId}`);
    edits.push([item[0], item[0].replace(`if(${g.guard}`, `!codexLinuxAttentionRequestDisabled(${JSON.stringify(kind)})&&!codexLinuxAttentionHidden(${g.thread})&&${start};if(${g.guard}`)]);
  }
  const stop = c.stop.groups.request;
  edits.push([c.stop[0], `${stop}=>{${dispatch("codex-linux-attention-event", `{action:"stop",transitionId:"approval-"+${host}+"-"+${stop}.params.requestId}`)};${dispatch("codex-linux-attention-event", `{action:"stop",transitionId:"question-"+${host}+"-"+${stop}.params.requestId}`)};${c.stop[0].slice(c.stop[0].indexOf("for("))}`]);
  const call = c.questionCall.groups;
  edits.push([c.questionCall[0], c.questionCall[0].replace(`shouldSuppress:${call.guard},`,
    `shouldSuppress:codexLinuxQuestionThreadId=>codexLinuxAttentionRequestDisabled("question"),codexLinuxAttentionDispatch:codexLinuxAttentionDispatchMessage,codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden,`)]);
  const seed = c.seed.groups, r = c.remote.groups;
  edits.push([c.seed[0], `for(let ${seed.task} of(${seed.map}.clear(),${seed.list}))${seed.map}.set(${seed.task}.id,codexLinuxAttentionRemoteSnapshot(${seed.task}));`]);
  const previous = "codexLinuxRemotePrevious";
  const remoteMode = "codexLinuxRemoteTurnMode";
  const remoteAlert = dispatch("codex-linux-task-outcome", `{conversationId:${r.task}.id,transitionId:"remote-turn-"+${r.task}.id+"-"+${r.task}.task_status_display.latest_turn_status_display.turn_id,status:${r.task}.task_status_display.latest_turn_status_display.status??null}`);
  let remoteReplacement = c.remote[0]
    .replace(`;for(let ${r.task} of ${r.list})`, `;let ${remoteMode}=${r.mode};for(let ${r.task} of ${r.list})`)
    .replace(`let ${r.previous}=${r.map}.get(${r.task}.id)??!1,`, `let ${previous}=${r.map}.get(${r.task}.id),${r.previous}=${previous}?.unread??!1,`)
    .replace(`${r.map}.set(${r.task}.id,${r.unread}),`, `${r.map}.set(${r.task}.id,codexLinuxAttentionRemoteSnapshot(${r.task})),!${r.previous}&&${r.unread}&&codexLinuxAttentionRemoteTransition(${previous},${r.task})&&${remoteMode}!=="off"&&${remoteAlert},`);
  const remoteField = `${c.remoteField[0]}codexLinuxTaskStatus:${c.remoteField.groups.task}.task_status_display?.latest_turn_status_display?.status??null,`;
  if (c.remote.inlineBody) {
    remoteReplacement = replace(remoteReplacement, c.remoteField[0], remoteField);
    if (remoteReplacement === null) return null;
  } else {
    edits.push([c.remoteField[0], remoteField]);
  }
  edits.push([c.remote[0], remoteReplacement]);
  let patched = source;
  for (const [before, after] of edits) {
    patched = replace(patched, before, after);
    if (patched === null) return null;
  }
  const runtime = `/*${SERVICE_MARKER}*/${REMOTE_HELPERS}${COMPACTION_HELPER}` +
    `function codexLinuxAttentionDispatchMessage(e,t){${c.badge[1]}.dispatchMessage(e,t)}`;
  return { body: patched.slice(0, -1) + `;${runtime}}`, questionModuleId: c.questionModuleId };
}

function patchQuestion(source) {
  const c = questionContracts(source);
  if (!c) return null;
  const { header, guard, stop, start } = c;
  const stopEvent = `codexLinuxAttentionDispatch("codex-linux-attention-event",{action:"stop",transitionId:${stop.groups.key}});`;
  const startEvent = 'codexLinuxAttentionDispatch("codex-linux-attention-event",{action:"start",kind:"question",conversationId:notification.conversationId,transitionId:notification.id})';
  const suppressed = `codexLinuxAttentionRequestSuppressed(${guard.groups.thread})`;
  const edits = [
    [header[0], header[0].replace(`showNotification:${header.groups.show}}`, `showNotification:${header.groups.show},codexLinuxAttentionDispatch,codexLinuxAttentionRequestSuppressed}`)],
    [guard[0], guard[0] + (guard.groups.stream ? `${suppressed}||` : `||${suppressed}`)],
    [stop[0], stop[0] + stopEvent],
    [start[0], start[0].replace(`${start.groups.show}({`, `((notification,...args)=>{${startEvent};return ${start.groups.show}(notification,...args)})({`)],
  ];
  let patched = source;
  for (const [before, after] of edits) {
    patched = replace(patched, before, after);
    if (patched === null) return null;
  }
  return patched.slice(0, -1) + `;/*${QUESTION_MARKER}*/}`;
}

// Return null when this is not an Rspack layout, so the old layout can be
// handled by its existing producer patch.
function patchRspackProducerAssets(extractedDir) {
  const root = path.join(extractedDir, "webview", "assets");
  const candidates = [];
  for (const name of listWebviewScriptAssets(extractedDir)) {
    const file = path.join(root, name), source = fs.readFileSync(file, "utf8");
    if (source.includes("[desktop-notifications] service starting") ||
        source.includes("notifications.asyncQuestion") && source.includes("shouldSuppress:"))
      candidates.push({ name, file, source });
  }
  if (!candidates.some(asset => asset.source.includes("__webpack_modules__={"))) return null;
  const modules = candidates.flatMap(asset => rspackModules(asset.source).map(module => ({ ...module, asset })));
  const services = modules.filter(module => module.body.includes("[desktop-notifications] service starting"));
  if (services.length !== 1) return { matched: 0, changed: 0, reason: "notification service module is not unique" };
  const service = services[0];
  const marker = service.body.includes(SERVICE_MARKER);
  const servicePatch = marker ? null : patchService(service.body, service.params[2]);
  if (!marker && !servicePatch)
    return { matched: 0, changed: 0, reason: "current notification producer contracts changed" };
  const patchedCall = marker ? unique(service.body, `\\(0,(?<alias>${ID})\\.${ID}\\)\\(\\{scope:${ID},hostId:${ID},shouldSuppress:${ID}=>codexLinuxAttentionRequestDisabled\\("question"\\),codexLinuxAttentionDispatch:codexLinuxAttentionDispatchMessage,codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden,`) : null;
  const patchedImport = patchedCall && unique(service.body, `(?<![\\w$])${escape(patchedCall.groups.alias)}=${escape(service.params[2])}\\("(?<id>[^"\\\\]+)"\\)`);
  const questionId = marker ? patchedImport?.groups.id : servicePatch?.questionModuleId;
  const questions = modules.filter(module => module.id === questionId && module.body.includes("notifications.asyncQuestion"));
  if (!questionId || questions.length === 0)
    return { matched: 0, changed: 0, reason: "async question module copies are unavailable" };
  if (marker) {
    const complete = questions.every(module => module.body.includes(QUESTION_MARKER)) &&
      service.body.includes("codexLinuxAttentionTurnHard") && service.body.includes("codexLinuxAttentionRemoteTransition") &&
      service.body.includes("codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden");
    return complete ? { matched: 1, changed: 0 } : { matched: 0, changed: 0, reason: "partial Rspack notification patch" };
  }
  const questionBodies = questions.map(module => patchQuestion(module.body));
  if (!servicePatch || questionBodies.some(body => body === null))
    return { matched: 0, changed: 0, reason: "current notification producer contracts changed" };
  const writes = new Map();
  for (const [module, body] of [[service, servicePatch.body], ...questions.map((module, index) => [module, questionBodies[index]])]) {
    if (!writes.has(module.asset.file)) writes.set(module.asset.file, { ...module.asset, edits: [] });
    writes.get(module.asset.file).edits.push({ start: module.start, end: module.end, body });
  }
  for (const asset of writes.values()) {
    asset.patched = asset.source;
    for (const edit of asset.edits.sort((a, b) => b.start - a.start))
      asset.patched = asset.patched.slice(0, edit.start) + edit.body + asset.patched.slice(edit.end);
    if (!javascriptSourceParses(asset.patched)) throw new Error(`Notification producer syntax failed: ${asset.name}`);
  }
  const written = [];
  try {
    for (const asset of writes.values()) { fs.writeFileSync(asset.file, asset.patched); written.push(asset); }
  } catch (error) {
    for (const asset of written) fs.writeFileSync(asset.file, asset.source);
    throw error;
  }
  return { matched: 1, changed: writes.size, assets: [...writes.values()].map(asset => asset.name) };
}

module.exports = { patchRspackProducerAssets, patchService, patchQuestion, SERVICE_MARKER, QUESTION_MARKER };
