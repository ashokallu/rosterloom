"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");

const id = "acp-new-chat-draft";
const hook = "globalThis.__codexLinuxAcpTurnPicker?.beginNewChatDraft?.(),";
const assetNeedles = ["onFreshChatDraftCreated:", "startNewConversation:"];
// Both global and project-scoped New chat use this native navigation helper.
// Its guard also covers the case where the router declines the navigation.
// 26.1218 prepares the route with the literal path instead of a route-builder
// call, and applies the Codex app mode after an unrelated preferWorkMode
// statement, so both positions admit the current and the previous form.
const navigation = /\.prepareNavigation\((?:[\w$]+\.[\w$]+\("\/"\)|"\/"),[\w$]+\);\([\w$]+\|\|null!=[\w$]+\)&&\(\([\w$]+\?\.\(\),(?=[^;]{0,200}?[\w$]+\?\.codexAppMode!=null\)\?)/g;

function navigationMatches(source) {
  return [...source.matchAll(navigation)].filter(({ index }) =>
    source.slice(Math.max(0, index - 1000), index).includes("onFreshChatDraftCreated:") &&
    source.slice(index, index + 2300).includes("startNewConversation:"));
}

function apply(source) {
  if (source.includes(hook)) {
    recordStrategy(id, "already-applied");
    return source;
  }
  const matches = navigationMatches(source);
  if (matches.length !== 1) {
    console.warn("WARN: Could not uniquely locate the new conversation navigation - skipping ACP draft reset");
    recordStrategy(id, "none");
    return source;
  }
  const index = matches[0].index + matches[0][0].length;
  recordStrategy(id, "upstream");
  return source.slice(0, index) + hook + source.slice(index);
}

const descriptor = {
  id,
  phase: "webview-asset",
  order: 20757,
  ciPolicy: "optional",
  assetNeedles,
  assetMatch: source => assetNeedles.every(needle => source.includes(needle)) &&
    (source.includes(hook) || navigationMatches(source).length === 1),
  missingDescription: "native new conversation navigation",
  skipDescription: "ACP draft reset on New chat",
  apply,
};

module.exports = { descriptor };
