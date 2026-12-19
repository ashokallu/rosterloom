"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { drainStrategies } = require("./strategy-telemetry.js");

const { patchFilesChangedTrigger, TRIGGER_ATTRIBUTE } = require("../../linux-features/ui-tweaks/patches/hover-persistence.js");
const { descriptors: modelPickerDescriptors } = require("../../linux-features/ui-tweaks/patches/model-picker-placement.js");
const { applyActiveRoutePatch } = require("../../linux-features/composer-stats-bar/patch.js");
const {
  applyLinuxComputerUseAvatarCursorBridgePatch,
  applyLinuxComputerUseDesktopContextMarkerPatch,
} = require("./impl/computer-use.js");
const { patchTerminalHost } = require("../../linux-features/multi-terminal-tools-linux/host-terminal.js");
const { applyAttentionUserInputAutoResolutionPatch } = require("../../linux-features/attention-alerts/patch.js");
const { applyAcpTaskCoreOriginPatch } = require("../../linux-features/acp-task-ui/host-native-origin.js");
const { applyCoreHookPatch } = require("../../linux-features/live-task-list/core-hook.js");
const { applyAcpTaskInlinePatch } = require("../../linux-features/acp-task-ui/patches/inline-activity.js");
const {
  applyRecordedThreadMenuRefreshOptIn,
  applyRecordedCopyHoverPatch,
} = require("../../linux-features/acp-task-ui/patches/thread-menu.js");
const {
  applyAutomationReadProjectionPatch,
  matchesAutomationReadProjectionContract,
} = require("../../linux-features/automation-extensions/read-projection.js");
const { descriptors: acpAgentToolDescriptors } = require("../../linux-features/acp-task-ui/host-agent-tools.js");
const { descriptors: desktopProviderDescriptors } = require("../../linux-features/desktop-custom-providers/patch.js");

test("26.1215 hoisted files-changed-hover-trigger patches idempotently and fails closed", () => {
  const sample =
    'let n=h.formatMessage(ey.filesChanged,{fileCount:j});' +
    'return(0,a.jsx)(r.m.Root,{disableHoverableContent:!1,children:[' +
    '(0,a.jsx)(r.m.Trigger,{children:(0,a.jsxs)("button",{type:"button",className:x,children:[' +
    '(0,a.jsx)("span",{className:"truncate-text",children:n}),' +
    '(0,a.jsx)(D,{animated:!0,linesAdded:1,linesRemoved:2})]})}),' +
    '(0,a.jsx)(r.m.Content,{align:"center",side:"top",sideOffset:4,onMouseDown:em,children:z})]})';
  drainStrategies();
  const p1 = patchFilesChangedTrigger(sample);
  assert.notEqual(p1, sample);
  assert.ok(p1.includes(TRIGGER_ATTRIBUTE));
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = patchFilesChangedTrigger(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("linesRemoved:2", "otherProp:2");
  drainStrategies();
  assert.equal(patchFilesChangedTrigger(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 model-picker-shared-side-top supports capture handlers and fails closed", () => {
  const desc = modelPickerDescriptors.find(d => d.id === "model-picker-shared-side-top");
  const sample =
    '(0,a.jsx)(r.X,{submenuLabel:b,submenuAriaLabel:c,submenuTriggerRef:d,guide:e,align:f,sideOffset:g,' +
    'contentClassName:$,contentRef:i,portalContainer:j,contentStyle:k,disabled:l,open:m,' +
    'onContentKeyDownCapture:n,onContentPointerDownCapture:o,triggerButton:p,onCloseAutoFocus:q,' +
    'onEscapeKeyDown:s,onInteractOutside:t,onOpenChange:u,children:v})';
  drainStrategies();
  assert.equal(desc.assetMatch(sample), true);
  const p1 = desc.apply(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = desc.apply(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("portalContainer:j,", "");
  drainStrategies();
  assert.equal(desc.assetMatch(drifted), false);
  assert.equal(desc.apply(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 stats-bar-active-route handles this.listeners.emit and fails closed", () => {
  const sample =
    'class R{publish(e){this.previous=this.active,this.active=e,this.listeners.emit()}' +
    'get location(){return this.active.history.entries[this.active.history.index]}}';
  drainStrategies();
  const p1 = applyActiveRoutePatch(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyActiveRoutePatch(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("this.listeners.emit()", "this.notifyAll()");
  drainStrategies();
  assert.equal(applyActiveRoutePatch(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 avatar-cursor two-letter minified helper is idempotent and fails closed", () => {
  const sample =
    'function dP(e,{addon:t,electronAppPath:n,platform:r=process.platform,resourcesPath:o=process.resourcesPath}={}){if("darwin"!==r)return!1;try{return e(t)}catch{return!1}}' +
    'const x=dP(a=>a.setRemoteHostedPIPContentComputerUseCursorLocationHandler(h));';
  drainStrategies();
  const p1 = applyLinuxComputerUseAvatarCursorBridgePatch(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyLinuxComputerUseAvatarCursorBridgePatch(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("if(\"darwin\"!==r)", "if(\"win32\"!==r)");
  drainStrategies();
  assert.equal(applyLinuxComputerUseAvatarCursorBridgePatch(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 desktop-context-marker supports two-import actionsUnavailable module and fails closed", () => {
  const sample =
    'export const __webpack_modules__={abc1:(function(e,t,n){var o=n("err1"),r=n("svc1");' +
    'n.d(t,{},{run:function(e,{sourceHostId:t,sourceThreadId:n}={}){let i=r.appServices.appActions;' +
    'if(null==i)throw o.x("actionsUnavailable");' +
    'return i.runInPrimaryWindow({action:e,sourceHostId:t,sourceThreadId:n})}})})};';
  drainStrategies();
  const p1 = applyLinuxComputerUseDesktopContextMarkerPatch(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyLinuxComputerUseDesktopContextMarkerPatch(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("actionsUnavailable", "differentError");
  drainStrategies();
  assert.equal(applyLinuxComputerUseDesktopContextMarkerPatch(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 observeServerRequest 2-arg attention-user-input-timeout is idempotent and fails closed", () => {
  const sample =
    'class H{observeServerRequest(e,t){if("item/tool/requestUserInput"===e.method){' +
    'let r=u.norm(e.params.threadId);' +
    'return"skip"===t||"retry"===t&&this.pendingRequestByConversationId.has(r)?void 0:' +
    '!0===e.params.isBlocking?void this.removePendingRequest(r):void this.trackRequest(r,u.id(e.id),"empty-user-input")}}}';
  const att1 = applyAttentionUserInputAutoResolutionPatch(sample);
  assert.notEqual(att1, sample);
  assert.ok(att1.includes('"skip"===t||"retry"===t'));
  const att2 = applyAttentionUserInputAutoResolutionPatch(att1);
  assert.equal(att2, att1);

  const driftedAtt = sample.replace('"skip"===t||"retry"===t', '"other"===t');
  assert.equal(applyAttentionUserInputAutoResolutionPatch(driftedAtt), driftedAtt);
});

test("26.1215 automation-read-projection handles spread projection and fails closed", () => {
  const sample =
    'export const __webpack_modules__={m1(e,t,n){var z=n("zod1");let a=z.object({readOnlyHint:z.boolean(),destructiveHint:z.boolean(),idempotentHint:z.boolean(),openWorldHint:z.boolean()});' +
    'let s=z.object({automationId:z.string().trim().min(1),mode:z.enum(["create","update","delete"]).optional(),deleteStatus:z.enum(["deleted","not_found"]).optional(),snapshot:x.nullable().optional()}).strip();' +
    'let p=e=>({result:{...e,mode:e.mode??null,snapshot:e.snapshot??null,deleteStatus:e.deleteStatus}});}};';
  drainStrategies();
  assert.equal(matchesAutomationReadProjectionContract(sample), true);
  const p1 = applyAutomationReadProjectionPatch(sample);
  assert.notEqual(p1, sample);
  assert.ok(p1.includes('"view","create","update","delete"'));
  assert.ok(p1.includes("exists:e.exists,status:e.status,hasNextRun:e.hasNextRun,"));
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyAutomationReadProjectionPatch(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("deleteStatus:e.deleteStatus", "other:e.other");
  drainStrategies();
  assert.equal(matchesAutomationReadProjectionContract(drifted), false);
  assert.equal(applyAutomationReadProjectionPatch(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 acp-task-inline-activity supports retainedTurnKeys and fails closed", () => {
  const sample =
    'export const __webpack_modules__={t1(e,t,n){var s=n("svc1");let _=s.appServices.appActions;' +
    'return(0,a.jsx)(X,{children:[(0,a.jsx)(W,{status:st,waiting:w,children:(0,a.jsx)(L,{ref:r,entries:es,listRef:lr,scrollController:sc,usesNativeHistoryTimeline:u,children:u?(0,a.jsx)(N,{conversationId:cid,entries:es,retainedTurnKeys:rk,initialScrollOffset:io,extra:1}):(0,a.jsx)(V,{mode:"virtualized",rows:es,extra:2})},cid)})]})}};';
  drainStrategies();
  const p1 = applyAcpTaskInlinePatch(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyAcpTaskInlinePatch(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace('mode:"virtualized"', 'mode:"flat"');
  drainStrategies();
  assert.equal(applyAcpTaskInlinePatch(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 acp-thread-menu-refresh-opt-in supports nested braces in onBeforeOpen and fails closed", () => {
  const sample =
    'function f(){let y;c[0]!==a?(y={"archive-thread":k1,"copy-working-directory":k2},c[0]=a,c[1]=y):y=c[1];let x=y;' +
    'return(0,a.jsx)(M,{onBeforeOpen:()=>{if(ok)return Promise.allSettled([fn(e=>{let{id:t}=e;return t})]).then(done)},shortcuts:x,trigger:"click"})}';
  drainStrategies();
  const p1 = applyRecordedThreadMenuRefreshOptIn(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyRecordedThreadMenuRefreshOptIn(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace('trigger:"click"', 'trigger:"hover"');
  drainStrategies();
  assert.equal(applyRecordedThreadMenuRefreshOptIn(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 acp-thread-menu-copy-hover supports hoisted onPointerLeave and fails closed", () => {
  const sample =
    'function Sub(e){let r=e,ref=m.P(a,trigRef);return c[0]!==x?(leaveFn=ev=>{close(),flag&&ev.preventDefault()},c[0]=x,c[1]=leaveFn):leaveFn=c[1],' +
    '(0,a.jsx)(T,{onPointerEnter:enterFn,onPointerMove:enterFn,onPointerLeave:leaveFn,onKeyDown:k}),' +
    '(0,a.jsx)(C,{onInteractOutside:outFn,onEscapeKeyDown:escFn})}' +
    'function Row(i){return(0,a.jsx)(r.X.FlyoutSubmenuItem,{onContentKeyDownCapture:k,defaultOpen:i.id===cur,label:"Copy"})}';
  drainStrategies();
  const p1 = applyRecordedCopyHoverPatch(sample);
  assert.notEqual(p1, sample);
  assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
  const p2 = applyRecordedCopyHoverPatch(p1);
  assert.equal(p2, p1);
  assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");

  const drifted = sample.replace("flag&&ev.preventDefault()", "otherFn()");
  drainStrategies();
  assert.equal(applyRecordedCopyHoverPatch(drifted), drifted);
  assert.equal(drainStrategies().at(-1)?.strategy, "none");
});

test("26.1215 host-terminal fails closed on incomplete or drifted lifecycle", () => {
  const sample =
    'class M{' +
    'write(e){let t=this.sessions.get(e.sessionId);if(t)return t.flushPendingOutput(),t.write(e.data)}' +
    'transfer(e){let s=this.sessions.get(e.sessionId);if(!s)return!1;this.deleteConversationMapping(s.conversationId,e.sessionId),s.pendingActions.clear(),s.conversationId=e.toConversationId,this.addConversationMapping(e.toConversationId,e.sessionId);return!0}' +
    'deleteConversationMapping(e,t){this.byConv.delete(e)}}';
  assert.equal(patchTerminalHost(sample), null);
});

test("26.1215 acp-task-native-tool-context patches without enableTimelineTargets, rejects sibling chunk, and fails closed", () => {
  const desc = acpAgentToolDescriptors.find(d => d.id === "acp-task-native-tool-context");
  const ownerChunk =
    'export const __webpack_modules__={' +
    'FeeC(e,t,n){n.d(t,{w:()=>A});function A(e){let r,o,i,c=(0,a.c)(16),{conversationId:s,agentActivityIcon:u,isLeadingSummaryPart:l,item:d,variant:p}=e,x=0;' +
    'if(c[0]!==u||c[1]!==l||c[2]!==d||c[3]!==p){r=Symbol.for("react.early_return_sentinel");if(reg?.hiddenInConversation===!0)return null;' +
    'o=reg?.render?.(d,p,u,l);c[0]=u,c[1]=l,c[2]=d,c[3]=p,c[4]=o}return o}},' +
    'htbW(e,t,n){var ty=n("FeeC");function T(e){let r,c=(0,a.c)(20),{item:i,conversationId:s,hostId:h,turnId:u,agentActivityIcon:ic}=e;' +
    'switch(i.type){case"dynamic-tool-call":{let k;return c[10]!==ic||c[11]!==s||c[12]!==i?' +
    '(k=(0,a.jsx)(ty.w,{agentActivityIcon:ic,conversationId:s,item:i}),c[10]=ic,c[11]=s,c[12]=i,c[13]=k):k=c[13],k}}}}};';
  // Sibling chunk has agentActivityIcon & hiddenInConversation but no ?.render?.( — must be ignored.
  const siblingChunk =
    'export const __webpack_modules__={GGXQ(e,t,n){const x={agentActivityIcon:1,isLeadingSummaryPart:2,hiddenInConversation:!0};}};';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-ntc-261215-"));
  try {
    const asyncDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(asyncDir, { recursive: true });
    const ownerPath = path.join(asyncDir, "16798.test.js");
    const siblingPath = path.join(asyncDir, "990214.test.js");
    fs.writeFileSync(ownerPath, ownerChunk, "utf8");
    fs.writeFileSync(siblingPath, siblingChunk, "utf8");

    drainStrategies();
    const r1 = desc.apply(root);
    assert.equal(r1.matched, 1);
    assert.equal(r1.changed, 1);
    assert.equal(r1.assetName, "async/16798.test.js");
    assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
    const patched = fs.readFileSync(ownerPath, "utf8");
    assert.ok(patched.includes("codexLinuxAcpNativeToolContextV1"));
    assert.ok(patched.includes("hostId:h,item:i,turnId:u})"));
    assert.ok(patched.includes("{hostId:codexLinuxAcpOpticsHostId,threadId:s,turnId:codexLinuxAcpOpticsTurnId}"));
    assert.equal(fs.readFileSync(siblingPath, "utf8"), siblingChunk);

    drainStrategies();
    const r2 = desc.apply(root);
    assert.equal(r2.matched, 1);
    assert.equal(r2.changed, 0);
    assert.equal(r2.reason, null);
    assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");
    assert.equal(fs.readFileSync(ownerPath, "utf8"), patched);

    // Negative fail-closed case: mismatched timeline slot vs prop leaves file untouched.
    const drifted = ownerChunk.replace("c[11]!==s||c[12]!==i?", "c[11]!==s||c[19]!==tl||c[12]!==i?");
    fs.writeFileSync(ownerPath, drifted, "utf8");
    drainStrategies();
    const rNeg = desc.apply(root);
    assert.equal(rNeg.changed, 0);
    assert.equal(drainStrategies().at(-1)?.strategy, "none");
    assert.equal(fs.readFileSync(ownerPath, "utf8"), drifted);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("26.1215 desktop-provider-main-routing split bundle reports applied/already-applied via descriptor.status and fails closed on partial/duplicate", () => {
  const desc = desktopProviderDescriptors.find(d => d.id === "desktop-provider-main-routing");
  const hostSource =
    'const chunks={890:"f477712b5e7fdd3f"};' +
    'class M{' +
    'async prewarmConversation(e,t,n){let r=async()=>{if(v.Z(this.params.hostId))return{params:{...e,personality:await x()}};return{params:e}},m=this.params.prewarmedThreadManager,p=m.getPrewarmedThreadPromise();return p}' +
    'async prewarmCloudConversation(e,t,n){let r=this.getRequestedThreadHistoryMode("default");return this.params.prewarmedThreadManager.prewarmCloudThread(r)}' +
    'init(c){return{writeModel:(e,t,n)=>c.sendRequest("config/batchWrite",b.X(e,t,n))}}' +
    'async writeServiceTier(e,t){return c.sendRequest("config/batchWrite",{edits:[{keyPath:null==t?"service_tier":`profiles.${t}.service_tier`,value:e??"default",mergeStrategy:"upsert"}],filePath:null,expectedVersion:null,reloadUserConfig:!0})}}';
  const sendSource =
    'class C{async sendRequest(e,t,n,r){return await this.send(this.createRequest(e,t,n?.trace,n?.requestId),n,!1,"thread/start"===e||"turn/start"===e,r)}}';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-dpmr-261215-"));
  try {
    const buildDir = path.join(root, ".vite", "build");
    fs.mkdirSync(buildDir, { recursive: true });
    const hostPath = path.join(buildDir, "app-server-host.js");
    const sendPath = path.join(buildDir, "app-server-host-890-f477712b5e7fdd3f.js");
    fs.writeFileSync(hostPath, hostSource, "utf8");
    fs.writeFileSync(sendPath, sendSource, "utf8");

    drainStrategies();
    const r1 = desc.apply(root);
    assert.equal(r1.matched, 1);
    assert.equal(r1.changed, 1);
    assert.equal(desc.status(r1, []), "applied");
    assert.equal(drainStrategies().at(-1)?.strategy, "upstream");
    const patchedHost = fs.readFileSync(hostPath, "utf8");
    const patchedSend = fs.readFileSync(sendPath, "utf8");

    drainStrategies();
    const r2 = desc.apply(root);
    assert.equal(r2.matched, 1);
    assert.equal(r2.changed, 0);
    assert.equal(desc.status(r2, []), "already-applied");
    assert.equal(drainStrategies().at(-1)?.strategy, "already-applied");
    assert.equal(fs.readFileSync(hostPath, "utf8"), patchedHost);
    assert.equal(fs.readFileSync(sendPath, "utf8"), patchedSend);

    // Negative fail-closed case 1: half-patched split state writes neither file and skips.
    fs.writeFileSync(hostPath, hostSource, "utf8");
    fs.writeFileSync(sendPath, patchedSend, "utf8");
    drainStrategies();
    const rHalf = desc.apply(root);
    assert.equal(rHalf.matched, 0);
    assert.equal(rHalf.changed, 0);
    assert.equal(desc.status(rHalf, []).status, "skipped-optional");
    assert.equal(drainStrategies().at(-1)?.strategy, "none");
    assert.equal(fs.readFileSync(hostPath, "utf8"), hostSource);

    // Negative fail-closed case 2: stray marker in unrelated bundle fails closed.
    fs.writeFileSync(hostPath, hostSource, "utf8");
    fs.writeFileSync(sendPath, sendSource, "utf8");
    const strayPath = path.join(buildDir, "other-bundle.js");
    fs.writeFileSync(strayPath, "/*codexLinuxDesktopProviderMainV1*/", "utf8");
    drainStrategies();
    const rStray = desc.apply(root);
    assert.equal(rStray.matched, 0);
    assert.equal(rStray.changed, 0);
    assert.equal(desc.status(rStray, []).status, "skipped-optional");
    assert.equal(drainStrategies().at(-1)?.strategy, "none");
    assert.equal(fs.readFileSync(hostPath, "utf8"), hostSource);
    assert.equal(fs.readFileSync(sendPath, "utf8"), sendSource);
    fs.rmSync(strayPath);

    // Negative fail-closed case 3: duplicate send chunk fails closed.
    const dupSendPath = path.join(buildDir, "app-server-host-891-deadbeef.js");
    fs.writeFileSync(hostPath, hostSource.replace('890:"f477712b5e7fdd3f"', '890:"f477712b5e7fdd3f",891:"deadbeef"'), "utf8");
    fs.writeFileSync(dupSendPath, sendSource, "utf8");
    drainStrategies();
    const rDup = desc.apply(root);
    assert.equal(rDup.matched, 0);
    assert.equal(rDup.changed, 0);
    assert.equal(desc.status(rDup, []).status, "skipped-optional");
    assert.equal(drainStrategies().at(-1)?.strategy, "none");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("26.1215 host-terminal deletes actual session binding with and without pendingActions.clear and fails closed on mismatch or corrupt delete", () => {
  const vm = require("node:vm");
  const makeHost = (pendingClearPrefix) => `
class HostRpc {
  constructor(origin, terminalManager) { this.origin = origin; this.terminalManager = terminalManager; }
  flushOutput() {}
  write(a,b){this.flushOutput(),this.terminalManager.write(this.origin,a,b)}
}
class HostManager {
  constructor() {
    this.disposed = false;
    this.sessions = new Map();
    this.sessionsByWindowConversation = new Map();
  }
  deleteConversationMapping() {}
  transfer(s, prevConv, nextConv, win) {
    this.deleteConversationMapping(s.id,String(prevConv),win),${pendingClearPrefix}s.conversationId=nextConv,this.sessionsByWindowConversation.set(nextConv,s);
  }
  flushInit(s,f=!1){let b=s.scrollback.read();return b;}
}
`;

  for (const [label, prefix, expectCleared] of [
    ["without-pendingActions", "", false],
    ["with-pendingActions", "s.pendingActions.clear(),", true],
  ]) {
    const src = makeHost(prefix);
    const patched = patchTerminalHost(src);
    assert.ok(patched, `expected patchTerminalHost to succeed for ${label}`);
    assert.equal(patched.includes("this.codexLinuxTerminalBindings.delete(undefined)"), false);
    assert.equal(patched.includes("this.codexLinuxTerminalBindings.delete(s),this.deleteConversationMapping("), true);
    assert.equal(patchTerminalHost(patched), patched, `expected idempotence for ${label}`);

    const sandbox = {};
    vm.runInNewContext(`${patched};this.HostManager = HostManager;`, sandbox);
    const mgr = new sandbox.HostManager();
    let cleared = false;
    const session = { id: "s1", conversationId: "c1", pendingActions: { clear() { cleared = true; } }, scrollback: { read: () => "" } };
    mgr.codexLinuxTerminalBindings.set(session, { generation: 1 });
    assert.equal(mgr.codexLinuxTerminalBindings.has(session), true);
    mgr.transfer(session, "c1", "c2", 1);
    assert.equal(mgr.codexLinuxTerminalBindings.has(session), false, `expected transfer to delete binding for ${label}`);
    assert.equal(cleared, expectCleared, `expected pendingActions.clear=${expectCleared} for ${label}`);
    assert.equal(session.conversationId, "c2");
  }

  // Mismatched pendingActions owner fails closed
  assert.equal(patchTerminalHost(makeHost("other.pendingActions.clear(),")), null);

  // Corrupted prior patch with delete(undefined) fails closed on re-entry
  const validPatched = patchTerminalHost(makeHost(""));
  const corrupted = validPatched.replace(
    "this.codexLinuxTerminalBindings.delete(s),this.deleteConversationMapping(",
    "this.codexLinuxTerminalBindings.delete(undefined),this.deleteConversationMapping(",
  );
  assert.notEqual(corrupted, validPatched);
  assert.equal(patchTerminalHost(corrupted), null);
});
