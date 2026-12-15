"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { patchTaskHeader, MARKER } = require("./toolbar-patch.js");
const { applyAcpTaskUiPatch } = require("../acp-task-ui/patch.js");
const source = "function render(o){let r=o.id,ee=Y(va),g=Y(!1)," +
  "me=g?`full-bleed`:`thread-edge-scroll`,ve=g?null:(0,Q.jsx)(Jl,{});" +
  "return MainContentLayout({conversationId:o.id,onOpenSubagentsPanel:o.open," +
  "node:(r==null||ee||g?null:(0,Q.jsx)(On.HeaderAction,{" +
  "actionId:`codex-conversation-share`,align:`end`,order:100," +
  "children:(0,Q.jsx)(Ui,{conversationId:r,hostId:_})}),t[51]=r)})}";

test("task-list toolbar patches the task header without requiring ACP", () => {
  const result = patchTaskHeader(source);
  assert.ok(result && result.changed === 1);
  assert.ok(result.source.includes(MARKER));
  assert.match(result.source, /CodexLinuxLiveTaskListToolbar\.Entry,\{threadId:r/);
  assert.match(result.source, /node:\(\/\*codexLinuxTaskListHeaderV1\*\/g\?null:/);
  assert.equal(patchTaskHeader(result.source).changed, 0);
  assert.doesNotThrow(() => new Function(result.source));
});

test("task-list toolbar composes with the existing ACP header action", () => {
  const acp = applyAcpTaskUiPatch(source);
  assert.match(acp, /,hideLegacyEntry:true\}/);
  for (const header of [acp, acp.replace(",hideLegacyEntry:true", "")]) {
    const result = patchTaskHeader(header);
    assert.ok(result && result.changed === 1);
    assert.ok(result.source.includes("__codexLinuxAcpTaskUi.Entry"));
    assert.ok(result.source.includes("CodexLinuxLiveTaskListToolbar.Entry"));
    assert.doesNotThrow(() => new Function(result.source));
  }
});

test("task-list toolbar refuses ambiguous or unrelated header anchors", () => {
  assert.equal(patchTaskHeader(source + source), null);
  assert.equal(patchTaskHeader(source.replace("onOpenSubagentsPanel", "other")), null);
});

test("Tasks joins the local header group after the thread summary entry", () => {
  const header = [
    'function View(){let x=(0,l.jsx)(ea.G.MainContentLayout,{layout:full?"full-bleed":"thread-edge-scroll"}),',
    'y={isReadOnly:preview,renderComposer:draw};',
    'return null==thread||preview||full?null:(0,l.jsxs)(l.Fragment,{children:[',
    'voice?(0,l.jsxs)(l.Fragment,{children:[(0,l.jsx)(ea.G.HeaderAction,{actionId:"orbit-voice-call",align:"end",',
    'order:330,unifiedSlotPosition:"thread",children:(0,l.jsx)(eU.X,{conversationId:thread})}),(0,l.jsx)(Rule,{})]}):null,',
    '(0,l.jsx)(Summary,{conversationId:thread,isChatPaneHidden:hidden,onOpenBackgroundAgent:agent,',
    'onOpenPullRequestSidePanel:pr,onOpenSubagentsPanel:agents})]})}',
  ].join("");
  const result = patchTaskHeader(header);
  assert.equal(result.changed, 1);
  assert.ok(result.source.includes(`onOpenSubagentsPanel:agents}),/*${MARKER}*/(0,l.jsx)(CodexLinuxLiveTaskListToolbar.Entry,` +
    '{threadId:thread,jsx:l.jsx,HeaderAction:ea.G.HeaderAction})]})}'));
  assert.equal(patchTaskHeader(result.source).changed, 0);
  for (const [from, to] of [
    ['unifiedSlotPosition:"thread"', 'unifiedSlotPosition:"other"'],
    ["(0,l.jsx)(Summary", "summary&&(0,l.jsx)(Summary"],
    ["isReadOnly:preview,", "isReadOnly:other,"],
    ['full?"full-bleed"', 'other?"full-bleed"'],
    ["{conversationId:thread,isChatPaneHidden", "{conversationId:other,isChatPaneHidden"],
    ['actionId:"orbit-voice-call"', 'actionId:"other"'],
  ]) {
    const drifted = header.replace(from, to);
    assert.notEqual(drifted, header);
    assert.equal(patchTaskHeader(drifted), null);
  }
  assert.equal(patchTaskHeader(header + header), null);
});
