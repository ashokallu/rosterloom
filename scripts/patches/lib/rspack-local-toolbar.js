"use strict";

const { rspackModules } = require("./rspack-modules.js");

// The voice-call action sits in the toolbar itself. The summary-panel toggle
// moved to a separate shell chunk in 26.1212, so it cannot select this module.
const LOCAL_TOOLBAR_ACTION = 'actionId:"orbit-voice-call"';
const LOCAL_TOOLBAR = new RegExp([
  'null==(?<thread>[\\w$]+)\\|\\|(?<preview>[\\w$]+)\\|\\|(?<fullBleed>[\\w$]+)\\?null:',
  '\\(0,(?<jsx>[\\w$]+)\\.jsxs\\)\\(\\k<jsx>\\.Fragment,\\{children:\\[',
  '[\\w$]+\\?\\(0,\\k<jsx>\\.jsxs\\)\\(\\k<jsx>\\.Fragment,\\{children:\\[',
  '\\(0,\\k<jsx>\\.jsx\\)\\((?<header>[\\w$]+\\.[\\w$]+)\\.HeaderAction,\\{',
  'actionId:"orbit-voice-call",align:"end",order:330,unifiedSlotPosition:"thread",',
  'children:\\(0,\\k<jsx>\\.jsx\\)\\([\\w$]+\\.[\\w$]+,\\{conversationId:\\k<thread>\\}\\)\\}\\),',
  '\\(0,\\k<jsx>\\.jsx\\)\\([\\w$]+,\\{\\}\\)\\]\\}\\):null,',
  '\\(0,\\k<jsx>\\.jsx\\)\\([\\w$]+,\\{conversationId:\\k<thread>,isChatPaneHidden:[\\w$]+,',
  'onOpenBackgroundAgent:[\\w$]+,onOpenPullRequestSidePanel:[\\w$]+,',
  'onOpenSubagentsPanel:[\\w$]+\\}\\)\\]\\}\\)',
].join(""), "g");

// The local conversation page owns the side-chat tab context in every signed
// build; 26.1204 dropped the MainContentLayout wrapper this used to prove with.
const LOCAL_PAGE_ANCHOR = "LocalConversationSideChatTabContext";

// Either layout proof identifies the local conversation page.
function hasLocalPageAnchor(source) {
  return source.includes(LOCAL_PAGE_ANCHOR) || source.includes("MainContentLayout");
}

function findRspackLocalToolbar(source) {
  if (source.split(LOCAL_TOOLBAR_ACTION).length !== 2 || !hasLocalPageAnchor(source)) return null;
  let owner = { start: 0, body: source };
  if (source.includes("__webpack_modules__={")) {
    const owners = rspackModules(source).filter(module => module.body.includes(LOCAL_TOOLBAR_ACTION));
    if (owners.length !== 1) return null;
    [owner] = owners;
  }

  const matches = [...owner.body.matchAll(LOCAL_TOOLBAR)];
  if (matches.length !== 1) return null;
  const match = matches[0];
  const { thread, preview, fullBleed, jsx, header } = match.groups;
  // The full-bleed flag either selects the MainContentLayout mode (26.1201) or
  // hides the summary panel and selects the messaging room (26.1204).
  const escapedFullBleed = fullBleed.replace(/\$/g, "\\$");
  const legacyLayout = owner.body.includes("MainContentLayout") &&
    owner.body.includes(`${fullBleed}?"full-bleed":"thread-edge-scroll"`);
  const currentLayout = owner.body.includes(LOCAL_PAGE_ANCHOR) &&
    owner.body.includes(`showSummaryPanel:!${preview}&&!${fullBleed},`) &&
    new RegExp(`showMessagingRoom:[\\w$]+\\|\\|${escapedFullBleed},`).test(owner.body);
  if (!(legacyLayout || currentLayout) ||
      !owner.body.includes(`isReadOnly:${preview},renderComposer:`)) return null;

  return { thread, jsx, header, insertAt: owner.start + match.index + match[0].length - "]})".length };
}

module.exports = { findRspackLocalToolbar, hasLocalPageAnchor, LOCAL_PAGE_ANCHOR, LOCAL_TOOLBAR_ACTION };
