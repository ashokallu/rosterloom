"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { findRspackLocalToolbar, LOCAL_PAGE_ANCHOR, LOCAL_TOOLBAR_ACTION } = require("./rspack-local-toolbar.js");

// Reduced model of the current signed local conversation page.
const toolbar = 'null==b||R||z?null:(0,l.jsxs)(l.Fragment,{children:[B?(0,l.jsxs)(l.Fragment,{children:[' +
  '(0,l.jsx)(es.G.HeaderAction,{actionId:"orbit-voice-call",align:"end",order:330,unifiedSlotPosition:"thread",' +
  'children:(0,l.jsx)(e_.X,{conversationId:b})}),(0,l.jsx)(eA,{})]}):null,' +
  '(0,l.jsx)(tS,{conversationId:b,isChatPaneHidden:J,onOpenBackgroundAgent:ep,onOpenPullRequestSidePanel:ej,onOpenSubagentsPanel:ey})]})';
const page = `page(e,t,n){let ${LOCAL_PAGE_ANCHOR}=1;function P(){let y=f({isReadOnly:R,renderComposer:c});` +
  `return[y,{showSummaryPanel:!R&&!z,showMessagingRoom:q||z,},${toolbar}]}}`;
const chunk = (...modules) => `var __webpack_modules__={${modules.join(",")}};`;

test("the local toolbar is found by the current page layout", () => {
  const source = chunk("other(e,t,n){}", page);
  const found = findRspackLocalToolbar(source);
  assert.deepEqual({ ...found, insertAt: null }, { thread: "b", jsx: "l", header: "es.G", insertAt: null });
  assert.equal(source.slice(found.insertAt, found.insertAt + 4), "]})]");
  assert.ok(source.slice(0, found.insertAt).endsWith("onOpenSubagentsPanel:ey})"));
});

test("a changed or ambiguous local page is refused", () => {
  for (const [from, to] of [
    [LOCAL_PAGE_ANCHOR, "Other"],
    ["showSummaryPanel:!R&&!z,", "showSummaryPanel:!R,"],
    ["showMessagingRoom:q||z,", "showMessagingRoom:q||w,"],
    ["isReadOnly:R,", "isReadOnly:w,"],
    ["isChatPaneHidden:J,", ""],
    [toolbar, `${toolbar},${toolbar}`],
  ]) {
    assert.ok(page.includes(from), from);
    assert.equal(findRspackLocalToolbar(chunk(page.replace(from, () => to))), null, to);
  }
});

test("the current signed app has one local toolbar owner", { skip: !process.env.CODEX_SIGNED_EXTRACTED_APP }, () => {
  const directory = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, "webview", "assets", "async");
  const owners = fs.readdirSync(directory).filter(name => name.endsWith(".js"))
    .map(name => fs.readFileSync(path.join(directory, name), "utf8"))
    .filter(source => source.includes(LOCAL_TOOLBAR_ACTION) && findRspackLocalToolbar(source) != null);
  assert.equal(owners.length, 1);
});
