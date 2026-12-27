"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  applyModernTaskOutcomeProducerPatch,
  MARKER: MODERN_TASK_OUTCOME_PRODUCER_MARKER,
  REMOTE_HELPERS,
  COMPACTION_HELPER,
} = require("./modern-producer.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { LINUX_ROUTE_CASES } = require("../../scripts/patches/lib/rspack-host-bridge.js");

const {
  extractedAppPatch,
  mainBundlePatch,
  webviewAssetPatch,
} = require("../../scripts/patches/descriptor.js");

const ATTENTION_SOUND_MARKER = "codexLinuxAttentionAlertPlay";
const ATTENTION_SOUND_STOP_MARKER = "codexLinuxAttentionAlertStop";
const ATTENTION_ACTIVE_EVENTS_MARKER = "codexLinuxAttentionAlertActiveEvents";
const ATTENTION_EVENT_MESSAGE_MARKER = "codex-linux-attention-event";
const TASK_ALERT_TRANSITIONS_MARKER = "codexLinuxTaskAlertTransitions";
const TASK_OUTCOME_STATUS_MARKER = "codexLinuxTaskOutcomeStatusPatchV1";
const TASK_OUTCOME_DISPATCH_MARKER = "codexLinuxAttentionDispatchMessage";
const AUTO_RESOLUTION_MARKER = "codexLinuxAttentionUserInputAutoResolveMs";
const IDENTIFIER = "[A-Za-z_$][\\w$]*";
const NOTIFICATION_SHOW_PREFIX =
  `showNotification\\((${IDENTIFIER}),(${IDENTIFIER}),(${IDENTIFIER}),(${IDENTIFIER})(?:,${IDENTIFIER}){0,2}\\)` +
  `\\{(?:(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*');)?` +
  `(?:let (?:(?!;)[\\s\\S]){0,300};)?`;

const CURRENT_NOTIFICATION_SHOW_PATTERN = new RegExp(
  NOTIFICATION_SHOW_PREFIX + `if\\(!this\\.isSupported\\(\\)\\)`,
  "gu",
);
const PATCHED_NOTIFICATION_SHOW_PATTERN = new RegExp(
  NOTIFICATION_SHOW_PREFIX + `if\\(\\1\\.kind!==\\x60turn-complete\\x60&&${ATTENTION_SOUND_MARKER}` +
    `\\(\\1\\.kind,\\1\\.codexLinuxTaskStatus,\\1\\.id,\\1\\.conversationId\\),` +
    `!this\\.isSupported\\(\\)\\)`,
  "gu",
);
// The signed window message handler groups the message types it ignores first.
// The Linux message cases follow that group, so the shared host request bridge
// can still add its own case ahead of it, after any opt-in Linux route cases.
const MESSAGE_HANDLER_ANCHOR =
  `async handleMessage\\((${IDENTIFIER}),(${IDENTIFIER})\\)\\{switch\\(\\2\\.type\\)\\{${LINUX_ROUTE_CASES}` +
  `(?:case"codex-linux-host-request":[^;]*;break;)?case"log-message":(?:case"[a-z-]+":)*break;`;
const MESSAGE_HANDLER_PATTERN = new RegExp(MESSAGE_HANDLER_ANCHOR, "gu");
const PATCHED_ATTENTION_MESSAGE_PATTERN = new RegExp(
  `${MESSAGE_HANDLER_ANCHOR}case\\x60${ATTENTION_EVENT_MESSAGE_MARKER}\\x60:[^;]+;` +
    `[^}]+${ATTENTION_SOUND_MARKER}\\([^;]+${ATTENTION_SOUND_STOP_MARKER}\\([^;]+;break\\}` +
    `case\\x60codex-linux-task-outcome\\x60:[^}]+${ATTENTION_SOUND_MARKER}\\(\\x60turn-complete\\x60,[^;]+;break\\}`,
  "gu",
);

const CURRENT_NOTIFICATION_REMOVE_PATTERN = new RegExp(
  `removeNotification\\((${IDENTIFIER})\\)\\{let (${IDENTIFIER})=this\\.notifications\\.get\\(\\1\\);`,
  "gu",
);
const PATCHED_NOTIFICATION_REMOVE_PATTERN = new RegExp(
  `removeNotification\\((${IDENTIFIER}),(${IDENTIFIER})\\)\\{\\2\\|\\|${ATTENTION_SOUND_STOP_MARKER}\\(\\1\\);` +
    `let (${IDENTIFIER})=this\\.notifications\\.get\\(\\1\\);`,
  "gu",
);
const CURRENT_NOTIFICATION_REPLACE_PATTERN = new RegExp(
  `(${IDENTIFIER})!=null&&\\(this\\.removeNotification\\((${IDENTIFIER})\\.id\\),` +
    `\\1\\.notification\\.close\\?\\.\\(\\)\\);`,
  "gu",
);
const CURRENT_NOTIFICATION_REPLACE_RSPACK_PATTERN = new RegExp(
  `null!=(${IDENTIFIER})&&\\(this\\.removeNotification\\((${IDENTIFIER})\\.id\\),` +
    `\\1\\.notification\\.close\\?\\.\\(\\)\\);`,
  "gu",
);
const PATCHED_NOTIFICATION_REPLACE_PATTERN = new RegExp(
  `(${IDENTIFIER})!=null&&\\(this\\.removeNotification\\((${IDENTIFIER})\\.id,!0\\),` +
    `\\1\\.notification\\.close\\?\\.\\(\\)\\);`,
  "gu",
);
const CURRENT_NOTIFICATION_CLICK_PATTERN = new RegExp(
  `(${IDENTIFIER})\\.on\\((?:\\x60click\\x60|"click"),\\(\\)=>\\{(?:let (${IDENTIFIER})=)?` +
    `(${IDENTIFIER})\\(\\{notificationId:(${IDENTIFIER})\\.id,`,
  "gu",
);
const PATCHED_NOTIFICATION_CLICK_PATTERN = new RegExp(
  `(${IDENTIFIER})\\.on\\(\\x60click\\x60,\\(\\)=>\\{${ATTENTION_SOUND_STOP_MARKER}` +
    `\\((${IDENTIFIER})\\.id\\);(?:let (${IDENTIFIER})=)?(${IDENTIFIER})\\(\\{notificationId:\\2\\.id,`,
  "gu",
);
const CURRENT_NOTIFICATION_ACTION_PATTERN = new RegExp(
  `(${IDENTIFIER})\\.on\\((?:\\x60action\\x60|"action"),\\((${IDENTIFIER}),(${IDENTIFIER})\\)=>\\{let ` +
    `(${IDENTIFIER})=(${IDENTIFIER})\\[\\3\\?\\?-1\\];`,
  "gu",
);
const PATCHED_NOTIFICATION_ACTION_PATTERN = new RegExp(
  `(${IDENTIFIER})\\.on\\(\\x60action\\x60,\\((${IDENTIFIER}),(${IDENTIFIER})\\)=>\\{` +
    `${ATTENTION_SOUND_STOP_MARKER}\\((${IDENTIFIER})\\.id\\);let (${IDENTIFIER})=` +
    `(${IDENTIFIER})\\[\\3\\?\\?-1\\];`,
  "gu",
);
const CURRENT_NOTIFICATION_REPLY_PATTERN = new RegExp(
  `(${IDENTIFIER})\\.on\\((?:\\x60reply\\x60|"reply"),\\((${IDENTIFIER}),(${IDENTIFIER})\\)=>\\{` +
    `(${IDENTIFIER})\\(\\{notificationId:(${IDENTIFIER})\\.id,`,
  "gu",
);
const PATCHED_NOTIFICATION_REPLY_PATTERN = new RegExp(
  `(${IDENTIFIER})\\.on\\(\\x60reply\\x60,\\((${IDENTIFIER}),(${IDENTIFIER})\\)=>\\{` +
    `${ATTENTION_SOUND_STOP_MARKER}\\((${IDENTIFIER})\\.id\\);(${IDENTIFIER})` +
    `\\(\\{notificationId:\\4\\.id,`,
  "gu",
);

const CURRENT_LOCAL_OUTCOME_PATTERN = new RegExp(
  `id:\\x60turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]+,(${IDENTIFIER})\\.conversationId,\\1\\.turnId\\]\\)\\}\\x60,` +
    `deduplicate:!0,kind:\\x60turn-complete\\x60,title:`,
  "gu",
);
const PATCHED_LOCAL_OUTCOME_PATTERN = new RegExp(
  `id:\\x60turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]+,(${IDENTIFIER})\\.conversationId,\\1\\.turnId\\]\\)\\}\\x60,` +
    `deduplicate:!0,kind:\\x60turn-complete\\x60,codexLinuxTaskStatus:\\1\\.status,title:`,
  "gu",
);
const CURRENT_REMOTE_OUTCOME_MODERN_PATTERN = new RegExp(
  `id:\\x60remote-turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]+,(${IDENTIFIER})\\.id,[^\\]]+\\]\\)\\}\\x60,` +
    `deduplicate:[^,]+,kind:\\x60turn-complete\\x60,title:`,
  "gu",
);
const PATCHED_REMOTE_OUTCOME_MODERN_PATTERN = new RegExp(
  `id:\\x60remote-turn-\\$\\{JSON\\.stringify\\(\\[[^\\]]+,(${IDENTIFIER})\\.id,[^\\]]+\\]\\)\\}\\x60,` +
    `deduplicate:[^,]+,kind:\\x60turn-complete\\x60,codexLinuxTaskStatus:\\1\\.task_status_display\\?\\.` +
    `latest_turn_status_display\\?\\.status\\?\\?null,title:`,
  "gu",
);

const CURRENT_AUTO_RESOLUTION_PATTERN = new RegExp(
  `observeServerRequest\\((${IDENTIFIER})\\)\\{if\\(\\1\\.method===\\x60item/tool/requestUserInput\\x60\\)` +
    `\\{let (${IDENTIFIER})=(${IDENTIFIER}(?:\\.${IDENTIFIER})?)\\(\\1\\.params\\.threadId\\);` +
    `if\\(\\1\\.params\\.isBlocking===!0\\)\\{this\\.removePendingRequest\\(\\2\\);return\\}` +
    `this\\.trackRequest\\(\\2,(${IDENTIFIER}(?:\\.${IDENTIFIER})?)\\(\\1\\.id\\),\\x60empty-user-input\\x60\\);return\\}`,
  "gu",
);
const RSPACK_AUTO_RESOLUTION_PATTERN = new RegExp(
  `observeServerRequest\\((${IDENTIFIER})\\)\\{if\\("item/tool/requestUserInput"===\\1\\.method\\)` +
    `\\{let (${IDENTIFIER})=(${IDENTIFIER}\\.${IDENTIFIER})\\(\\1\\.params\\.threadId\\);` +
    `return!0===\\1\\.params\\.isBlocking\\?void this\\.removePendingRequest\\(\\2\\):void this\\.trackRequest` +
    `\\(\\2,(${IDENTIFIER}\\.${IDENTIFIER})\\(\\1\\.id\\),"empty-user-input"\\)\\}`,
  "gu",
);
const RSPACK_REPLAY_AUTO_RESOLUTION_PATTERN = new RegExp(
  `observeServerRequest\\((${IDENTIFIER}),(${IDENTIFIER})\\)\\{if\\("item/tool/requestUserInput"===\\1\\.method\\)` +
    `\\{let (${IDENTIFIER})=(${IDENTIFIER}\\.${IDENTIFIER})\\(\\1\\.params\\.threadId\\);` +
    `return"skip"===\\2\\|\\|"retry"===\\2&&this\\.pendingRequestByConversationId\\.has\\(\\3\\)\\?void 0:` +
    `!0===\\1\\.params\\.isBlocking\\?void this\\.removePendingRequest\\(\\3\\):void this\\.trackRequest` +
    `\\(\\3,(${IDENTIFIER}\\.${IDENTIFIER})\\(\\1\\.id\\),"empty-user-input"\\)\\}`,
  "gu",
);
const HOST_AUTO_RESOLUTION_PATTERN = new RegExp(
  `observeServerRequest\\((${IDENTIFIER})\\)\\{if\\("item/tool/requestUserInput"===\\1\\.method\\)` +
    `\\{let (${IDENTIFIER})=\\1\\.params\\.threadId;` +
    `return!0===\\1\\.params\\.isBlocking\\?void this\\.removePendingRequest\\(\\2\\):void this\\.trackRequest` +
    `\\(\\2,\\1\\.id,"empty-user-input"\\)\\}`,
  "gu",
);
const AUTO_RESOLUTION_PATTERNS = [
  CURRENT_AUTO_RESOLUTION_PATTERN, RSPACK_AUTO_RESOLUTION_PATTERN, RSPACK_REPLAY_AUTO_RESOLUTION_PATTERN, HOST_AUTO_RESOLUTION_PATTERN,
];

const ATTENTION_SOUND_HELPER =
  `let ${ATTENTION_ACTIVE_EVENTS_MARKER}=new Map,codexLinuxAttentionAlertTimer=null,` +
  `codexLinuxAttentionAlertPlayer=null,codexLinuxAttentionAlertPulseCount=0,` +
  `codexLinuxAttentionAlertGraceMs=500;` +
  // A request is announced when it exists and withdrawn again when it is
  // resolved. The two travel over separate IPC paths, so a resolution can be
  // handled before the request that created it. The grace period only covers
  // a resolution that arrives after the request, so remember the withdrawn
  // requests as well: a request that was already resolved must never open an
  // episode, whatever order the two messages arrive in.
  `let codexLinuxAttentionAlertStoppedEvents=new Map,codexLinuxAttentionAlertStopTtlMs=6e4,` +
  `codexLinuxAttentionAlertEventAgeMs=6e4;` +
  `let ${TASK_ALERT_TRANSITIONS_MARKER}=new Map,codexLinuxTaskAlertTransitionTtlMs=18e5,` +
  `codexLinuxTaskAlertTransitionCap=512,codexLinuxAttentionAlertEventCap=512,` +
  `codexLinuxAttentionAlertBoundWebContents=new WeakSet;` +
  `function codexLinuxAttentionAlertSpawn(){` +
  `if(process.platform!==\`linux\`)return;` +
  `try{let r=require(\`node:fs\`),i=require(\`node:path\`),a=require(\`node:child_process\`),o=require(\`electron\`),` +
  `s=typeof process.resourcesPath===\`string\`?i.join(process.resourcesPath,\`codex-notification.wav\`):null,` +
  `c=s&&r.existsSync(s)?[[\`/usr/bin/paplay\`,[s]],[\`/usr/bin/pw-play\`,[s]],[\`/usr/bin/canberra-gtk-play\`,[\`-f\`,s]],[\`/usr/bin/aplay\`,[\`-q\`,s]]].find(([e])=>r.existsSync(e)):null;` +
  `if(c){let e=a.spawn(c[0],c[1],{stdio:\`ignore\`,detached:!0,windowsHide:!0});e.on(\`error\`,()=>{}),e.unref();return e}` +
  `o.shell?.beep?.();return null}catch{return null}}` +
  `function codexLinuxAttentionAlertEnd(){` +
  `codexLinuxAttentionAlertTimer!=null&&(clearTimeout(codexLinuxAttentionAlertTimer),codexLinuxAttentionAlertTimer=null);` +
  `try{codexLinuxAttentionAlertPlayer?.kill?.()}catch{}` +
  `codexLinuxAttentionAlertPlayer=null,codexLinuxAttentionAlertPulseCount=0}` +
  `function codexLinuxAttentionAlertTaskMode(task){` +
  `if(typeof task!==\`string\`||!/^[A-Za-z0-9:._-]{1,256}$/.test(task))return null;` +
  `try{let read=globalThis.__codexLinuxAcpTaskAttentionAlertMode;` +
  `if(typeof read===\`function\`){let mode=read(task);return mode===\`short\`||mode===\`standard\`?mode:null}` +
  `return globalThis.__codexLinuxAcpTaskAttentionAlertsEnabled?.(task)===true?\`standard\`:null}catch{return null}}` +
  `function codexLinuxAttentionAlertSilenceTask(task){` +
  `for(let[id,event]of ${ATTENTION_ACTIVE_EVENTS_MARKER})if(task===void 0||event.task===task)${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(id);` +
  `if(${ATTENTION_ACTIVE_EVENTS_MARKER}.size===0)codexLinuxAttentionAlertEnd()}` +
  `function codexLinuxAttentionAlertPulse(){` +
  // The task can be disabled while a request is waiting for the grace timer
  // or while an episode is repeating. Verify again before launching audio.
  // Count from the first audible pulse, after the request grace period.
  `let now=globalThis.performance.now();for(let[id,event]of ${ATTENTION_ACTIVE_EVENTS_MARKER}){` +
  `let mode=codexLinuxAttentionAlertTaskMode(event.task);event.firstPulseAt??=now;` +
  `if(!mode||mode===\`short\`&&now-event.firstPulseAt>=1e4)${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(id)}` +
  `if(${ATTENTION_ACTIVE_EVENTS_MARKER}.size===0){codexLinuxAttentionAlertEnd();return}` +
  `try{codexLinuxAttentionAlertPlayer?.kill?.()}catch{}` +
  `codexLinuxAttentionAlertPlayer=codexLinuxAttentionAlertSpawn(),codexLinuxAttentionAlertPulseCount+=1;` +
  `if(codexLinuxAttentionAlertPulseCount>=30){codexLinuxAttentionAlertTimer=null,codexLinuxAttentionAlertPulseCount=0;` +
  `for(let[e,t]of ${ATTENTION_ACTIVE_EVENTS_MARKER})t.kind===\`turn-complete\`&&${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(e);return}` +
  `codexLinuxAttentionAlertTimer=setTimeout(()=>{codexLinuxAttentionAlertTimer=null,codexLinuxAttentionAlertPulse()},1e3)}` +
  `function codexLinuxAttentionAlertStart(e,t,task){` +
  `let n=Date.now();` +
  `for(let[r,i]of codexLinuxAttentionAlertStoppedEvents)` +
  `n-i.at>codexLinuxAttentionAlertStopTtlMs&&codexLinuxAttentionAlertStoppedEvents.delete(r);` +
  `if(t!==\`turn-complete\`&&codexLinuxAttentionAlertStoppedEvents.has(e)){` +
  `codexLinuxAttentionAlertStoppedEvents.delete(e);return}` +
  // A request whose resolution never arrived would otherwise keep the episode
  // alive forever and keep the pulse loop running after nothing is pending.
  `for(let[r,i]of ${ATTENTION_ACTIVE_EVENTS_MARKER})` +
  `i.kind!==\`turn-complete\`&&n-i.at>codexLinuxAttentionAlertEventAgeMs&&${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(r);` +
  `if(${ATTENTION_ACTIVE_EVENTS_MARKER}.has(e))return;` +
  `${ATTENTION_ACTIVE_EVENTS_MARKER}.set(e,{kind:t,task,at:n});` +
  `while(${ATTENTION_ACTIVE_EVENTS_MARKER}.size>codexLinuxAttentionAlertEventCap)` +
  `${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(${ATTENTION_ACTIVE_EVENTS_MARKER}.keys().next().value);` +
  `if(codexLinuxAttentionAlertTimer!=null||codexLinuxAttentionAlertPulseCount!==0)return;` +
  // A question or approval is announced the moment the request exists and
  // withdrawn again on serverRequest/resolved. A request the client resolves
  // by itself - a remembered "always allow", a superseded or cancelled
  // request - is created and resolved without ever needing the user, and an
  // immediate first pulse made that inaudible race audible: one beep, no
  // pending question, nothing to acknowledge. Hold the first pulse for a
  // grace period so a request that resolves itself never sounds. A turn
  // outcome has no resolve path and keeps sounding immediately.
  `if(t===\`turn-complete\`){codexLinuxAttentionAlertPulse();return}` +
  `codexLinuxAttentionAlertTimer=setTimeout(()=>{codexLinuxAttentionAlertTimer=null,` +
  `codexLinuxAttentionAlertPulse()},codexLinuxAttentionAlertGraceMs)}` +
  `function ${ATTENTION_SOUND_STOP_MARKER}(e){` +
  `if(typeof e!==\`string\`||e.length===0||e.length>256)return;` +
  `let n=Date.now();` +
  `for(let[r,i]of codexLinuxAttentionAlertStoppedEvents)` +
  `n-i.at>codexLinuxAttentionAlertStopTtlMs&&codexLinuxAttentionAlertStoppedEvents.delete(r);` +
  `codexLinuxAttentionAlertStoppedEvents.set(e,{at:n});` +
  `while(codexLinuxAttentionAlertStoppedEvents.size>codexLinuxAttentionAlertEventCap)` +
  `codexLinuxAttentionAlertStoppedEvents.delete(codexLinuxAttentionAlertStoppedEvents.keys().next().value);` +
  `${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(e)&&${ATTENTION_ACTIVE_EVENTS_MARKER}.size===0&&codexLinuxAttentionAlertEnd()}` +
  `function codexLinuxAttentionAlertAcknowledgeCompletions(){` +
  `let e=!1;for(let[t,n]of ${ATTENTION_ACTIVE_EVENTS_MARKER})` +
  `n.kind===\`turn-complete\`&&(${ATTENTION_ACTIVE_EVENTS_MARKER}.delete(t),e=!0);` +
  `e&&${ATTENTION_ACTIVE_EVENTS_MARKER}.size===0&&codexLinuxAttentionAlertEnd()}` +
  `function codexLinuxAttentionAlertBindWebContents(e){` +
  `if(!e||codexLinuxAttentionAlertBoundWebContents.has(e)||typeof e.on!==\`function\`)return;` +
  `codexLinuxAttentionAlertBoundWebContents.add(e);let t=(e,t)=>{` +
  `(t?.type===\`keyDown\`||t?.type===\`rawKeyDown\`)&&codexLinuxAttentionAlertAcknowledgeCompletions()};` +
  `e.on(\`before-input-event\`,t),e.on(\`input-event\`,t)}` +
  `function codexLinuxAttentionAlertInstallInputAcknowledgement(){` +
  `if(process.platform!==\`linux\`)return;try{let{app:e,webContents:t,BrowserWindow:n}=require(\`electron\`),` +
  `r=()=>{t?.getAllWebContents?.().forEach(codexLinuxAttentionAlertBindWebContents),` +
  `n?.getAllWindows?.().forEach(e=>codexLinuxAttentionAlertBindWebContents(e?.webContents))};r(),` +
  `e?.on?.(\`web-contents-created\`,(e,t)=>codexLinuxAttentionAlertBindWebContents(t)),` +
  `e?.on?.(\`browser-window-created\`,(e,t)=>codexLinuxAttentionAlertBindWebContents(t?.webContents)),` +
  `e?.whenReady?.().then(r).catch(()=>{})}catch{}}` +
  `function codexLinuxTaskAlertCategory(e){` +
  `return e===\`completed\`?\`completion\`:e===\`failed\`?\`failure\`:` +
  `e===\`interrupted\`||e===\`cancelled\`?\`cancellation\`:null}` +
  `function ${ATTENTION_SOUND_MARKER}(e,t,n,task){` +
  `if(process.platform!==\`linux\`||typeof n!==\`string\`||n.length===0||n.length>256)return;` +
  `if(!codexLinuxAttentionAlertTaskMode(task))return;` +
  `if(e===\`turn-complete\`){` +
  `let r=String(process.env.CODEX_LINUX_TASK_ALERT_SOUND??\`all\`).trim().toLowerCase();` +
  `if(![\`all\`,\`completion\`,\`failure\`,\`cancellation\`,\`off\`].includes(r))r=\`off\`;` +
  `let i=codexLinuxTaskAlertCategory(t);` +
  `let a=t==null;if(r===\`off\`||(r===\`all\`?!a&&i==null:i==null||r!==i))return;` +
  `let o=Date.now();for(let[e,t]of ${TASK_ALERT_TRANSITIONS_MARKER})` +
  `o-t.at>codexLinuxTaskAlertTransitionTtlMs&&${TASK_ALERT_TRANSITIONS_MARKER}.delete(e);` +
  `if(${TASK_ALERT_TRANSITIONS_MARKER}.has(n))return;` +
  `${TASK_ALERT_TRANSITIONS_MARKER}.set(n,{status:i,at:o});` +
  `while(${TASK_ALERT_TRANSITIONS_MARKER}.size>codexLinuxTaskAlertTransitionCap)` +
  `${TASK_ALERT_TRANSITIONS_MARKER}.delete(${TASK_ALERT_TRANSITIONS_MARKER}.keys().next().value);` +
  `codexLinuxAttentionAlertStart(n,e,task);return}` +
  `let r=String(process.env.CODEX_LINUX_ATTENTION_ALERT_SOUND??\`questions-and-approvals\`).trim().toLowerCase();` +
  `if(r===\`off\`||r===\`0\`||e!==\`question\`&&!(e===\`permission\`&&r!==\`questions\`))return;` +
  `codexLinuxAttentionAlertStart(n,e,task)}` +
  `codexLinuxAttentionAlertInstallInputAcknowledgement();`;

const AUTO_RESOLUTION_HELPER =
  `function ${AUTO_RESOLUTION_MARKER}(){` +
  `let e=String(process.env.CODEX_LINUX_USER_INPUT_AUTO_RESOLVE_MS??\`never\`).trim().toLowerCase();` +
  `if(e===\`current\`)return void 0;` +
  `if(e===\`\`||e===\`never\`||e===\`off\`||e===\`0\`)return null;` +
  `let t=Number(e);return Number.isFinite(t)?Math.min(18e5,Math.max(5e3,Math.round(t))):null}`;

function countMatches(source, pattern) {
  pattern.lastIndex = 0;
  return [...source.matchAll(pattern)].length;
}

function insertAfterStrictDirective(source, helper) {
  const insertAt = source.startsWith('"use strict";')
    ? '"use strict";'.length
    : source.startsWith("'use strict';")
      ? "'use strict';".length
      : 0;
  return `${source.slice(0, insertAt)}${helper}${source.slice(insertAt)}`;
}

function notificationSoundContract(source) {
  if (typeof source !== "string") return "drifted";
  const currentCount = countMatches(source, CURRENT_NOTIFICATION_SHOW_PATTERN);
  const patchedCount = countMatches(source, PATCHED_NOTIFICATION_SHOW_PATTERN);
  const helperCount = source.split(`function ${ATTENTION_SOUND_MARKER}(`).length - 1;
  const currentMessageCount = countMatches(source, MESSAGE_HANDLER_PATTERN);
  const patchedMessageCount = source.split("case`codex-linux-task-outcome`:").length - 1;
  const attentionMessageCount = countMatches(source, PATCHED_ATTENTION_MESSAGE_PATTERN);
  const currentRemoveCount = countMatches(source, CURRENT_NOTIFICATION_REMOVE_PATTERN);
  const patchedRemoveCount = countMatches(source, PATCHED_NOTIFICATION_REMOVE_PATTERN);
  const currentReplaceCount = countMatches(source, CURRENT_NOTIFICATION_REPLACE_PATTERN) +
    countMatches(source, CURRENT_NOTIFICATION_REPLACE_RSPACK_PATTERN);
  const patchedReplaceCount = countMatches(source, PATCHED_NOTIFICATION_REPLACE_PATTERN);
  const currentClickCount = countMatches(source, CURRENT_NOTIFICATION_CLICK_PATTERN);
  const patchedClickCount = countMatches(source, PATCHED_NOTIFICATION_CLICK_PATTERN);
  const currentActionCount = countMatches(source, CURRENT_NOTIFICATION_ACTION_PATTERN);
  const patchedActionCount = countMatches(source, PATCHED_NOTIFICATION_ACTION_PATTERN);
  const currentReplyCount = countMatches(source, CURRENT_NOTIFICATION_REPLY_PATTERN);
  const patchedReplyCount = countMatches(source, PATCHED_NOTIFICATION_REPLY_PATTERN);
  if (currentCount === 1 && patchedCount === 0 && helperCount === 0 &&
      currentMessageCount === 1 && patchedMessageCount === 0 && attentionMessageCount === 0 &&
      currentRemoveCount === 1 && patchedRemoveCount === 0 &&
      currentReplaceCount === 1 && patchedReplaceCount === 0 && currentClickCount === 1 &&
      patchedClickCount === 0 && currentActionCount === 1 && patchedActionCount === 0 &&
      currentReplyCount === 1 && patchedReplyCount === 0) return "current";
  if (currentCount === 0 && patchedCount === 1 && helperCount === 1 &&
      currentMessageCount === 1 && patchedMessageCount === 1 && attentionMessageCount === 1 &&
      currentRemoveCount === 1 && patchedRemoveCount === 0 &&
      currentReplaceCount === 1 && patchedReplaceCount === 0 && currentClickCount === 0 &&
      patchedClickCount === 1 && currentActionCount === 0 && patchedActionCount === 1 &&
      currentReplyCount === 0 && patchedReplyCount === 1) return "patched";
  return "drifted";
}

function applyAttentionNotificationSoundPatch(source) {
  const contract = notificationSoundContract(source);
  if (contract === "patched") {
    recordStrategy("attention-notification-sound", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("attention-notification-sound", "none");
    console.warn(
      "WARN: Could not find the current desktop notification sound contract - skipping Attention Alerts sound patch",
    );
    return source;
  }

  CURRENT_NOTIFICATION_SHOW_PATTERN.lastIndex = 0;
  const patchedShow = source.replace(
    CURRENT_NOTIFICATION_SHOW_PATTERN,
    (match, notificationVar) =>
      match.slice(0, match.lastIndexOf("if(")) +
      `if(${notificationVar}.kind!==\`turn-complete\`&&${ATTENTION_SOUND_MARKER}` +
      `(${notificationVar}.kind,${notificationVar}.codexLinuxTaskStatus,${notificationVar}.id,${notificationVar}.conversationId),` +
      `!this.isSupported())`,
  );
  MESSAGE_HANDLER_PATTERN.lastIndex = 0;
  const patchedMessage = patchedShow.replace(
    MESSAGE_HANDLER_PATTERN,
    (match, _contentsVar, messageVar) => match +
      `case\`${ATTENTION_EVENT_MESSAGE_MARKER}\`:{let codexLinuxAttentionAction=${messageVar}.action??null,` +
      `codexLinuxAttentionKind=${messageVar}.kind??null,codexLinuxAttentionTransitionId=${messageVar}.transitionId;` +
      `if(typeof codexLinuxAttentionTransitionId===\`string\`&&codexLinuxAttentionTransitionId.length>0&&` +
      `codexLinuxAttentionTransitionId.length<=256)codexLinuxAttentionAction===\`start\`?` +
      `${ATTENTION_SOUND_MARKER}(codexLinuxAttentionKind,${messageVar}.status??null,codexLinuxAttentionTransitionId,${messageVar}.conversationId):` +
      `codexLinuxAttentionAction===\`stop\`&&${ATTENTION_SOUND_STOP_MARKER}(codexLinuxAttentionTransitionId);break}` +
      `case\`codex-linux-task-outcome\`:{let codexLinuxTaskStatus=${messageVar}.status??null,` +
      `codexLinuxTaskTransitionId=${messageVar}.transitionId;if(typeof codexLinuxTaskTransitionId===\`string\`&&` +
      `codexLinuxTaskTransitionId.length>0&&codexLinuxTaskTransitionId.length<=256)` +
      `${ATTENTION_SOUND_MARKER}(\`turn-complete\`,codexLinuxTaskStatus,codexLinuxTaskTransitionId,${messageVar}.conversationId);break}`,
  );
  CURRENT_NOTIFICATION_CLICK_PATTERN.lastIndex = 0;
  const clickMatches = [...patchedMessage.matchAll(CURRENT_NOTIFICATION_CLICK_PATTERN)];
  if (clickMatches.length !== 1) {
    recordStrategy("attention-notification-sound", "none");
    return source;
  }
  const notificationVar = clickMatches[0][4];
  let patchedAcknowledgements = patchedMessage.replace(
    CURRENT_NOTIFICATION_CLICK_PATTERN,
    (match, notificationObjectVar, resultVar, callbackVar) =>
      `${notificationObjectVar}.on(\`click\`,()=>{${ATTENTION_SOUND_STOP_MARKER}(${notificationVar}.id);` +
      `${resultVar ? `let ${resultVar}=` : ""}${callbackVar}({notificationId:${notificationVar}.id,`,
  );
  CURRENT_NOTIFICATION_ACTION_PATTERN.lastIndex = 0;
  patchedAcknowledgements = patchedAcknowledgements.replace(
    CURRENT_NOTIFICATION_ACTION_PATTERN,
    (match, notificationObjectVar, eventVar, indexVar, actionVar, actionsVar) =>
      `${notificationObjectVar}.on(\`action\`,(${eventVar},${indexVar})=>{` +
      `${ATTENTION_SOUND_STOP_MARKER}(${notificationVar}.id);let ${actionVar}=${actionsVar}[${indexVar}??-1];`,
  );
  CURRENT_NOTIFICATION_REPLY_PATTERN.lastIndex = 0;
  patchedAcknowledgements = patchedAcknowledgements.replace(
    CURRENT_NOTIFICATION_REPLY_PATTERN,
    (match, notificationObjectVar, eventVar, replyVar, callbackVar) =>
      `${notificationObjectVar}.on(\`reply\`,(${eventVar},${replyVar})=>{` +
      `${ATTENTION_SOUND_STOP_MARKER}(${notificationVar}.id);${callbackVar}({notificationId:${notificationVar}.id,`,
  );
  const patched = insertAfterStrictDirective(patchedAcknowledgements, ATTENTION_SOUND_HELPER);
  if (notificationSoundContract(patched) !== "patched") {
    recordStrategy("attention-notification-sound", "none");
    console.warn(
      "WARN: Desktop notification sound contract changed while patching - skipping Attention Alerts sound patch",
    );
    return source;
  }
  recordStrategy("attention-notification-sound", "upstream");
  return patched;
}

function taskOutcomeStatusContract(source, split = false) {
  if (typeof source !== "string") return "drifted";
  const markerCount = source.split(TASK_OUTCOME_STATUS_MARKER).length - 1;
  const currentLocal = countMatches(source, CURRENT_LOCAL_OUTCOME_PATTERN);
  const patchedLocal = countMatches(source, PATCHED_LOCAL_OUTCOME_PATTERN);
  const currentRemote = countMatches(source, CURRENT_REMOTE_OUTCOME_MODERN_PATTERN);
  const patchedRemote = countMatches(source, PATCHED_REMOTE_OUTCOME_MODERN_PATTERN);
  const legacyProducer = source.includes("codexLinuxTaskOutcomeProducerPatchV5") ||
    source.includes("codexLinuxTaskOutcomeProducerPatchV6") ||
    source.includes("codexLinuxTaskOutcomeProducerPatchV7") ||
    source.includes("codexLinuxAsyncQuestionProducerPatchV2") ||
    source.includes("codexLinuxAsyncQuestionRequestSuppressed:codexLinuxAttentionRequestSuppressed,");
  const modernProducerCount = source.split(MODERN_TASK_OUTCOME_PRODUCER_MARKER).length - 1;
  const bridgeCount = source.split(`function ${TASK_OUTCOME_DISPATCH_MARKER}(`).length - 1;
  const modernOutcomeDispatchCount = source.split(`${TASK_OUTCOME_DISPATCH_MARKER}("codex-linux-task-outcome"`).length - 1;
  const modernAttentionDispatchCount = source.split(`${TASK_OUTCOME_DISPATCH_MARKER}("${ATTENTION_EVENT_MESSAGE_MARKER}"`).length - 1;
  if (legacyProducer) return "drifted";
  if (markerCount === 0 && currentLocal === 1 && patchedLocal === 0 &&
      currentRemote === 1 && patchedRemote === 0 && modernProducerCount === 0 &&
      bridgeCount === 0 && modernOutcomeDispatchCount === 0 && modernAttentionDispatchCount === 0) return "current";
  if (markerCount === 1 && currentLocal === 0 && patchedLocal === 1 &&
      currentRemote === 0 && patchedRemote === 1 && modernProducerCount === 1 &&
      bridgeCount === (split ? 2 : 1) && modernOutcomeDispatchCount === 2 &&
      modernAttentionDispatchCount === 6 &&
      source.split(REMOTE_HELPERS).length === 2 &&
      source.split(COMPACTION_HELPER).length === 2 &&
      source.includes('includeCompletedTurn:!0,listener:({event:e,completedTurn:t})=>n({...e,codexLinuxCompactionOnly:codexLinuxAttentionCompactionOnly(t)})') &&
      source.includes('if(!t.codexLinuxCompactionOnly&&!codexLinuxAttentionTurnHard(t,r)') &&
      source.includes("codexLinuxAttentionRemoteTransition(codexLinuxRemotePrevious,r)") &&
      source.includes("function codexLinuxAttentionRemoteSnapshot(") &&
      source.includes("for(let t of e)n.set(t.id,codexLinuxAttentionRemoteSnapshot(t));") &&
      source.includes("let codexLinuxRemotePrevious=n.get(r.id),e=codexLinuxRemotePrevious?.unread??!1,i=r.has_unread_turn;") &&
      source.includes("codexLinuxAttentionTurnHard") &&
      source.includes("codexLinuxAttentionRequestDisabled")) return "patched";
  return "drifted";
}

function patchTaskOutcomeFields(source) {
  CURRENT_LOCAL_OUTCOME_PATTERN.lastIndex = 0;
  let patched = source.replace(CURRENT_LOCAL_OUTCOME_PATTERN, (match, eventVar) =>
    match.replace("kind:`turn-complete`,", `kind:\`turn-complete\`,codexLinuxTaskStatus:${eventVar}.status,`),
  );
  CURRENT_REMOTE_OUTCOME_MODERN_PATTERN.lastIndex = 0;
  patched = patched.replace(CURRENT_REMOTE_OUTCOME_MODERN_PATTERN, (match, taskVar) =>
    match.replace(
      "kind:`turn-complete`,",
      `kind:\`turn-complete\`,codexLinuxTaskStatus:${taskVar}.task_status_display?.latest_turn_status_display?.status??null,`,
    ),
  );
  patched = `/*${TASK_OUTCOME_STATUS_MARKER}*/${patched}`;
  return patched;
}

function applyTaskOutcomeStatusPatch(source) {
  const contract = taskOutcomeStatusContract(source);
  if (contract === "patched") {
    recordStrategy("task-outcome-status", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("task-outcome-status", "none");
    console.warn(
      "WARN: Could not find the current task outcome notification contracts - skipping task outcome status patch",
    );
    return source;
  }
  const patched = patchTaskOutcomeFields(source);
  const produced = applyModernTaskOutcomeProducerPatch(patched);
  if (taskOutcomeStatusContract(produced) !== "patched") {
    recordStrategy("task-outcome-status", "none");
    console.warn(
      "WARN: Task outcome producer contracts changed while patching - skipping task outcome sound patch",
    );
    return source;
  }
  recordStrategy("task-outcome-status", "upstream");
  return produced;
}

function autoResolutionContract(source) {
  if (typeof source !== "string") return "drifted";
  const currentCount = AUTO_RESOLUTION_PATTERNS.reduce((sum, pattern) => sum + countMatches(source, pattern), 0);
  const helperCount = source.split(`function ${AUTO_RESOLUTION_MARKER}(`).length - 1;
  const patchedCount = source.split(`${AUTO_RESOLUTION_MARKER}();if(`).length - 1;
  if (currentCount === 1 && helperCount === 0 && patchedCount === 0) return "current";
  if (currentCount === 0 && helperCount === 1 && patchedCount === 1) return "patched";
  return "drifted";
}

function applyAttentionUserInputAutoResolutionPatch(source) {
  const contract = autoResolutionContract(source);
  if (contract === "patched") return source;
  if (contract !== "current") return source;

  const pattern = AUTO_RESOLUTION_PATTERNS.find(candidate => countMatches(source, candidate) === 1);
  pattern.lastIndex = 0;
  const isHost = pattern === HOST_AUTO_RESOLUTION_PATTERN;
  const isReplay = pattern === RSPACK_REPLAY_AUTO_RESOLUTION_PATTERN;
  const patchedRequest = isReplay
    ? source.replace(
      pattern,
      (match, requestVar, replayVar, conversationVar, conversationFn, requestIdFn) =>
        `observeServerRequest(${requestVar},${replayVar}){if(${requestVar}.method===\`item/tool/requestUserInput\`)` +
        `{let ${conversationVar}=${conversationFn}(${requestVar}.params.threadId);` +
        `if("skip"===${replayVar}||"retry"===${replayVar}&&this.pendingRequestByConversationId.has(${conversationVar}))return;` +
        `let codexLinuxAttentionAutoResolveMs=${AUTO_RESOLUTION_MARKER}();` +
        `if(${requestVar}.params.isBlocking===!0||codexLinuxAttentionAutoResolveMs===null)` +
        `{this.removePendingRequest(${conversationVar});return}` +
        `this.trackRequest(${conversationVar},${requestIdFn}(${requestVar}.id),\`empty-user-input\`,` +
        `codexLinuxAttentionAutoResolveMs===void 0?void 0:codexLinuxAttentionAutoResolveMs);return}`,
    )
    : source.replace(
      pattern,
      (match, requestVar, conversationVar, conversationFn, requestIdFn) =>
        `observeServerRequest(${requestVar}){if(${requestVar}.method===\`item/tool/requestUserInput\`)` +
        `{let ${conversationVar}=${isHost ? `${requestVar}.params.threadId` : `${conversationFn}(${requestVar}.params.threadId)`},` +
        `codexLinuxAttentionAutoResolveMs=${AUTO_RESOLUTION_MARKER}();` +
        `if(${requestVar}.params.isBlocking===!0||codexLinuxAttentionAutoResolveMs===null)` +
        `{this.removePendingRequest(${conversationVar});return}` +
        `this.trackRequest(${conversationVar},${isHost ? `${requestVar}.id` : `${requestIdFn}(${requestVar}.id)`},\`empty-user-input\`,` +
        `codexLinuxAttentionAutoResolveMs===void 0?void 0:codexLinuxAttentionAutoResolveMs);return}`,
    );
  const patched = insertAfterStrictDirective(patchedRequest, AUTO_RESOLUTION_HELPER);
  return autoResolutionContract(patched) === "patched" ? patched : source;
}

function normalizeUserInputAutoResolveMs(value) {
  const normalized = String(value ?? "never").trim().toLowerCase();
  if (normalized === "current") return undefined;
  if (["", "never", "off", "0"].includes(normalized)) return null;
  const milliseconds = Number(normalized);
  return Number.isFinite(milliseconds)
    ? Math.min(1_800_000, Math.max(5_000, Math.round(milliseconds)))
    : null;
}

function patchAttentionAutoResolutionAssets(extractedDir) {
  const buildDir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(buildDir)) {
    const reason = `missing build directory ${buildDir}`;
    console.warn(`WARN: ${reason} - skipping Attention Alerts user-input timeout patch`);
    recordStrategy("attention-user-input-timeout", "none");
    return { matched: 0, changed: 0, reason };
  }

  const candidates = fs
    .readdirSync(buildDir)
    .filter((name) => /\.m?js$/u.test(name))
    .sort();
  const matches = [];
  for (const candidate of candidates) {
    const filePath = path.join(buildDir, candidate);
    const source = fs.readFileSync(filePath, "utf8");
    const contract = autoResolutionContract(source);
    if (contract !== "current" && contract !== "patched") continue;
    matches.push({
      filePath,
      source,
      contract,
      patched: applyAttentionUserInputAutoResolutionPatch(source),
    });
  }

  if (matches.length !== 1) {
    const reason = `expected one user-input auto-resolution bundle, found ${matches.length}`;
    console.warn(`WARN: ${reason} - skipping Attention Alerts user-input timeout patch`);
    recordStrategy("attention-user-input-timeout", "none");
    return { matched: matches.length, changed: 0, reason };
  }
  const [{ filePath, source, contract, patched }] = matches;
  if (patched === source) {
    recordStrategy(
      "attention-user-input-timeout",
      contract === "patched" ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0 };
  }
  fs.writeFileSync(filePath, patched, "utf8");
  recordStrategy("attention-user-input-timeout", "upstream");
  return { matched: 1, changed: 1 };
}

const descriptors = [
  mainBundlePatch({
    id: "attention-notification-sound",
    order: 20_970,
    ciPolicy: "optional",
    apply: applyAttentionNotificationSoundPatch,
  }),
  extractedAppPatch({
    id: "task-outcome-status",
    phase: "extracted-app:post-webview",
    order: 20_970,
    ciPolicy: "optional",
    skipDescription: "task outcome status patch",
    apply: extractedDir => require("./producer-assets.js").patchProducerAssets(extractedDir,
      { contract: taskOutcomeStatusContract, patchFields: patchTaskOutcomeFields }),
    status: result => ({ status: result?.reason != null ? "skipped-optional" : result?.changed ? "applied" : "already-applied", reason: result?.reason }),
  }),
  extractedAppPatch({
    id: "attention-user-input-timeout",
    phase: "extracted-app:post-webview",
    order: 20_971,
    ciPolicy: "optional",
    apply: patchAttentionAutoResolutionAssets,
    status: (result, warnings) => {
      if (result?.matched !== 1) {
        return { status: "skipped-optional", reason: result?.reason ?? warnings[0] ?? null };
      }
      return (result?.changed ?? 0) > 0 ? "applied" : "already-applied";
    },
  }),
];

module.exports = {
  ATTENTION_SOUND_HELPER,
  AUTO_RESOLUTION_HELPER,
  applyAttentionNotificationSoundPatch,
  applyAttentionUserInputAutoResolutionPatch,
  applyTaskOutcomeStatusPatch,
  autoResolutionContract,
  descriptors,
  normalizeUserInputAutoResolveMs,
  notificationSoundContract,
  patchAttentionAutoResolutionAssets,
  taskOutcomeStatusContract,
};
