"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { listWebviewScriptAssets } = require("../../scripts/patches/lib/assets.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const { rspackModules } = require("../../scripts/patches/lib/rspack-modules.js");
const { lexicalScope } = require("../../scripts/patches/lib/lexical-bindings.js");
const { COMPACTION_HELPER } = require("./modern-producer.js");

const SERVICE_MARKER = "codexLinuxAttentionRspackProducerV1";
const QUESTION_MARKER = "codexLinuxAttentionRspackQuestionV1";
const OUTCOME_STOP = "codexLinuxAttentionOutcomeStop";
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

function questionContracts(source) {
  const header = unique(source, `function (?<fn>${ID})\\(\\{scope:(?<scope>${ID}),hostId:(?<host>${ID}),shouldSuppress:(?<suppress>${ID}),getNavigation:(?<nav>${ID}),showNotification:(?<show>${ID})\\}\\)`);
  const guard = unique(source, `(?<stream>${ID})\\?\\.role==="follower"\\|\\|void 0===(?<thread>${ID})\\|\\|`) ??
    unique(source, `\\|\\|void 0===(?<thread>${ID})(?=\\)return;let ${ID}=\\k<thread>\\?\\.entityKey;)`);
  const stop = unique(source, `if\\(!(?<map>${ID})\\.delete\\((?<key>${ID})\\)\\)return;`);
  const start = unique(source, `(?<flag>${ID})\\|\\|\\(\\k<flag>=!0,(?<show>${ID})\\(\\{id:(?<key>${ID}),kind:"question"`);
  if (![header, guard, stop, start].every(Boolean) || header.groups.show !== start.groups.show || stop.groups.key !== start.groups.key) return null;
  return { header, guard, stop, start };
}

// The renderer reaches the main process through the host message bus
// (`<alias>.O`), proved from the module's own dispatches and its single import.
function hostMessageBus(source, requireName) {
  const aliases = new Set([...source.matchAll(new RegExp(`(?<![\\w$.])(${ID})\\.O\\.dispatchMessage\\(`, "gu"))]
    .map(match => match[1]));
  if (aliases.size !== 1) return null;
  const [alias] = aliases;
  const imported = unique(source, `(?<![\\w$])${escape(alias)}=${escape(requireName)}\\("[^"\\\\]+"\\)`);
  return imported ? `${alias}.O` : null;
}

// One upstream handler serves completed turns and early "ready" results. Its
// turn-completed subscription cannot also request the completed turn, because
// that option drops the ready results, so task outcomes get their own
// subscription. Every anchor must be unique; any drift refuses the whole patch.
function patchService(source, requireName) {
  const intro = unique(source, `\\(function\\((?<host>${ID}),(?<options>${ID})\\)\\{(?<log>${ID}(?:\\.${ID})*)\\.info\\("\\[desktop-notifications\\] service starting"\\)`);
  const abort = intro && unique(source, `\\.info\\("\\[desktop-notifications\\] service starting"\\);let\\{scope:${ID}\\}=${escape(intro.groups.options)},(?<abort>${ID})=new AbortController,`);
  const teardown = abort && unique(source, `(?<=[;}]\\s*)return\\(\\)=>\\{${escape(abort.groups.abort)}\\.abort\\(\\),`);
  const turn = unique(source, `(?<upstream>${ID})=(?<subscribe>${ID})\\(\\((?<source>${ID}),(?<listener>${ID})\\)=>\\k<source>\\.subscribe\\(\\{type:"event",key:\\{hostId:(?<host>${ID})\\},event:"turn-completed",includeReadyResult:!0,listener:\\k<listener>\\}\\),function\\((?<event>${ID}),(?<thread>${ID}),${ID}\\)\\{(?:var ${ID}(?:,${ID})*;|let\\{conversationId:(?<convId>${ID}),turnId:(?<turnId>${ID})\\}=\\k<event>,)(?:let )?${ID}="summary"in \\k<event>;if\\((?<hard>${ID})\\(\\k<event>,\\k<thread>\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed task notification",`);
  const hard = turn && unique(source, `function ${escape(turn.groups.hard)}\\((?<event>${ID}),(?<thread>${ID})\\)\\{(?<preamble>(?:if\\("status"in \\k<event>&&\\(\\k<event>\\.stoppedByUser\\|\\|\\k<event>\\.hasPendingContinuation\\)\\)return!0;)?(?:let\\{[^}]+\\}=\\k<thread>\\?\\?\\{\\};)?)return(?<predicate>[\\s\\S]{1,1200}?)\\|\\|(?<focus>${ID})\\(\\)(?<postPredicate>(?:\\|\\|[\\s\\S]{1,300}?)?)\\}`);
  // The trailing clause must be the off/focused mode check, which the sound
  // deliberately ignores so that focused tasks still alert.
  const focus = hard && intro && unique(source, `function ${escape(hard.groups.focus)}\\(\\)\\{let (?<mode>${ID})=${escape(intro.groups.options)}\\.getTurnMode\\?\\.\\(\\)\\?\\?"unfocused";return"off"===\\k<mode>\\|\\|(?:"always"!==|"unfocused"===)\\k<mode>&&${escape(intro.groups.options)}\\.getIsWindowFocused\\(\\)\\}`);
  const quiet = turn && unique(source, `:\\{body:(?<fn>${ID})\\(${escape(turn.groups.event)}\\),fallbackTitle:"Turn complete",idPrefix:"turn",replyPlaceholder:"[^"]*"\\};if\\(null==${ID}\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed quiet turn-complete"`);
  const quietDefinition = quiet && unique(source, `function ${escape(quiet.groups.fn)}\\((?<arg>${ID})\\)\\{`);
  const hidden = unique(source, `${ID}\\.signal\\.aborted\\|\\|(?<thread>${ID})\\?\\.threadAccess==="shared"\\|\\|\\k<thread>\\?\\.isSubagent\\|\\|`);
  const approval = unique(source, `\\((?<request>${ID}),(?<thread>${ID})\\)=>\\{if\\((?<guard>${ID})\\(\\k<request>\\.conversationId\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed approval"`);
  const question = unique(source, `\\((?<request>${ID}),(?<thread>${ID})\\)=>\\{var ${ID};if\\((?<guard>${ID})\\(\\k<request>\\.conversationId\\)\\)return void ${ID}(?:\\.${ID})*\\.debug\\("\\[desktop-notifications\\] suppressed question"`);
  const stop = unique(source, `(?<request>${ID})=>\\{for\\(let ${ID} of\\["approval","question"\\]\\)`);
  const questionCall = unique(source, `(?<![\\w$.])(?<alias>${ID})\\.(?<export>${ID})\\(\\{scope:(?<scope>${ID}),hostId:(?<host>${ID}),shouldSuppress:(?<guard>${ID}),getNavigation:(?<nav>${ID}),showNotification:(?<show>${ID})\\}\\)`);
  const bus = hostMessageBus(source, requireName);
  const localField = turn && (turn.groups.convId && turn.groups.turnId
    ? unique(source, `id:\x60\\$\\{${ID}\\}-\\$\\{JSON\\.stringify\\(\\[[^\\]]{1,500},${escape(turn.groups.convId)},${escape(turn.groups.turnId)}(?:,${ID})?\\]\\)\\}\\x60,deduplicate:!0,kind:"turn-complete",`)
    : unique(source, `id:\x60\\$\\{${ID}\\}-\\$\\{JSON\\.stringify\\(\\[[^\\]]{1,500},(?<event>${ID})\\.conversationId,\\k<event>\\.turnId\\]\\)\\}\\x60,deduplicate:!0,kind:"turn-complete",`));
  if (![intro, abort, teardown, turn, hard, focus, quiet, quietDefinition, hidden, approval, question, stop,
    questionCall, bus, localField].every(Boolean) ||
      approval.groups.guard !== question.groups.guard || question.groups.guard !== questionCall.groups.guard ||
      questionCall.groups.host !== intro.groups.host || turn.groups.host !== intro.groups.host ||
      (localField.groups?.event != null && localField.groups.event !== turn.groups.event)) return null;
  const quietOpen = quietDefinition.index + quietDefinition[0].length - 1;
  const quietClose = findMatchingBrace(source, quietOpen);
  const quietBody = quietClose < 0 ? "" : source.slice(quietOpen, quietClose);
  if (!quietBody.includes("lastAgentMessage") || !quietBody.includes("DONT_NOTIFY") ||
      !`${hard.groups.preamble ?? ""}${hard.groups.predicate}`.includes("hasPendingContinuation")) return null;
  const { host, options } = intro.groups;
  // Injected code reads the service's own host, subscription helper and quiet
  // check from several handlers. Each must still reach the binding the turn
  // subscription uses, whatever the minifier names that handler's parameters.
  const scope = lexicalScope(source, 0, ["", "", requireName]);
  const sameBinding = (name, sites) => {
    const declared = sites.map(({ index }) => scope?.declaration(name, index + 1) ?? null);
    return declared.every(at => at !== null && at === declared[0]);
  };
  const turnKey = { index: turn.index + turn[0].indexOf(`hostId:${host}}`) + "hostId:".length - 1 };
  const inside = match => ({ index: match.index + match[0].indexOf("{") });
  if (!sameBinding(host, [turnKey, teardown, inside(approval), inside(question), inside(stop)]) ||
      !sameBinding(turn.groups.subscribe, [{ index: turn.index + turn.groups.upstream.length }, teardown]) ||
      !sameBinding(quiet.groups.fn, [{ index: quiet.index + ":{body:".length - 1 }, teardown])) return null;
  const importMatch = unique(source, `(?<![\\w$])${escape(questionCall.groups.alias)}=${escape(requireName)}\\("(?<id>[^"\\\\]+)"\\)`);
  if (!importMatch) return null;
  const h = hard.groups;
  const helper = `function codexLinuxAttentionTurnHard(${h.event},${h.thread}){${h.preamble ?? ""}return${h.predicate}${h.postPredicate ?? ""}}` +
    `function codexLinuxAttentionTurnModeOff(){return(${options}.getTurnMode?.()??"unfocused")==="off"}` +
    `function codexLinuxAttentionRequestDisabled(codexLinuxKind){return(codexLinuxKind==="permission"?${options}.getPermissionsEnabled?.():${options}.getQuestionsEnabled?.())===!1}` +
    `function codexLinuxAttentionHidden(codexLinuxThread){return codexLinuxThread?.threadAccess==="shared"||codexLinuxThread?.isSubagent===!0}`;
  const turnEvent = "codexLinuxEvent", turnThread = "codexLinuxThread";
  const outcome = dispatch("codex-linux-task-outcome", `{conversationId:${turnEvent}.conversationId,transitionId:"turn-"+${turnEvent}.turnId,status:${turnEvent}.turn?.status??${turnEvent}.status??null}`);
  const trigger = `if(!${turnEvent}.codexLinuxCompactionOnly&&!codexLinuxAttentionTurnHard(${turnEvent},${turnThread})&&!codexLinuxAttentionTurnModeOff()&&!codexLinuxAttentionHidden(${turnThread})&&${quiet.groups.fn}(${turnEvent})!=null&&typeof ${turnEvent}.turnId==="string"&&${turnEvent}.turnId.length>0)${outcome}`;
  const { subscribe } = turn.groups;
  // A statement of its own beside the teardown that releases it, so nothing is
  // assumed about the declaration holding the upstream subscription.
  const outcomeSubscription = `let ${OUTCOME_STOP}=${subscribe}((codexLinuxSource,codexLinuxListener)=>codexLinuxSource.subscribe({type:"event",key:{hostId:${host}},event:"turn-completed",includeCompletedTurn:!0,` +
    `listener:({event:codexLinuxTurn,completedTurn:codexLinuxCompletedTurn})=>codexLinuxListener({...codexLinuxTurn,codexLinuxCompactionOnly:codexLinuxAttentionCompactionOnly(codexLinuxCompletedTurn)})}),(${turnEvent},${turnThread})=>{${trigger}});`;
  const edits = [
    [intro[0], intro[0].replace(`{${intro.groups.log}.info`, () => `{${helper}${intro.groups.log}.info`)],
    [teardown[0], `${outcomeSubscription}${teardown[0]}${OUTCOME_STOP}(),`],
    [localField[0], `${localField[0]}codexLinuxTaskStatus:${localField.groups?.event ?? turn.groups.event}.status,`],
  ];
  for (const [item, kind] of [[approval, "permission"], [question, "question"]]) {
    const g = item.groups;
    const start = dispatch("codex-linux-attention-event", `{action:"start",kind:${JSON.stringify(kind)},conversationId:${g.request}.conversationId,transitionId:${JSON.stringify(kind === "permission" ? "approval-" : "question-")}+${host}+"-"+${g.request}.requestId}`);
    edits.push([item[0], item[0].replace(`if(${g.guard}`, () => `!codexLinuxAttentionRequestDisabled(${JSON.stringify(kind)})&&!codexLinuxAttentionHidden(${g.thread})&&${start};if(${g.guard}`)]);
  }
  const stopRequest = stop.groups.request;
  edits.push([stop[0], `${stopRequest}=>{${dispatch("codex-linux-attention-event", `{action:"stop",transitionId:"approval-"+${host}+"-"+${stopRequest}.params.requestId}`)};${dispatch("codex-linux-attention-event", `{action:"stop",transitionId:"question-"+${host}+"-"+${stopRequest}.params.requestId}`)};for(${stop[0].split("for(")[1]}`]);
  const call = questionCall.groups;
  edits.push([questionCall[0], questionCall[0].replace(`shouldSuppress:${call.guard},`, () =>
    `shouldSuppress:codexLinuxQuestionThreadId=>codexLinuxAttentionRequestDisabled("question"),codexLinuxAttentionDispatch:codexLinuxAttentionDispatchMessage,codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden,`)]);
  let patched = source;
  for (const [before, after] of edits) {
    patched = replace(patched, before, after);
    if (patched === null) return null;
  }
  const runtime = `/*${SERVICE_MARKER}*/${COMPACTION_HELPER}` +
    `function codexLinuxAttentionDispatchMessage(codexLinuxType,codexLinuxPayload){${bus}.dispatchMessage(codexLinuxType,codexLinuxPayload)}`;
  return { body: patched.slice(0, -1) + `;${runtime}}`, questionModuleId: importMatch.groups.id };
}

function patchQuestion(source) {
  const c = questionContracts(source);
  if (!c) return null;
  const { header, guard, stop, start } = c;
  const stopEvent = `codexLinuxAttentionDispatch("codex-linux-attention-event",{action:"stop",transitionId:${stop.groups.key}});`;
  const startEvent = 'codexLinuxAttentionDispatch("codex-linux-attention-event",{action:"start",kind:"question",conversationId:notification.conversationId,transitionId:notification.id})';
  const suppressed = `codexLinuxAttentionRequestSuppressed(${guard.groups.thread})`;
  const edits = [
    [header[0], header[0].replace(`showNotification:${header.groups.show}}`, () => `showNotification:${header.groups.show},codexLinuxAttentionDispatch,codexLinuxAttentionRequestSuppressed}`)],
    [guard[0], guard[0] + (guard.groups.stream ? `${suppressed}||` : `||${suppressed}`)],
    [stop[0], stop[0] + stopEvent],
    [start[0], start[0].replace(`${start.groups.show}({`, () => `((notification,...args)=>{${startEvent};return ${start.groups.show}(notification,...args)})({`)],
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
  const patchedCall = marker ? unique(service.body, `(?<![\\w$.])(?<alias>${ID})\\.${ID}\\(\\{scope:${ID},hostId:${ID},shouldSuppress:${ID}=>codexLinuxAttentionRequestDisabled\\("question"\\),codexLinuxAttentionDispatch:codexLinuxAttentionDispatchMessage,codexLinuxAttentionRequestSuppressed:codexLinuxAttentionHidden,`) : null;
  const patchedImport = patchedCall && unique(service.body, `(?<![\\w$])${escape(patchedCall.groups.alias)}=${escape(service.params[2])}\\("(?<id>[^"\\\\]+)"\\)`);
  const questionId = marker ? patchedImport?.groups.id : servicePatch?.questionModuleId;
  const questions = modules.filter(module => module.id === questionId && module.body.includes("notifications.asyncQuestion"));
  if (!questionId || questions.length === 0)
    return { matched: 0, changed: 0, reason: "async question module copies are unavailable" };
  if (marker) {
    const complete = questions.every(module => module.body.includes(QUESTION_MARKER)) &&
      service.body.includes("codexLinuxAttentionTurnHard") && service.body.includes(OUTCOME_STOP) &&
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
