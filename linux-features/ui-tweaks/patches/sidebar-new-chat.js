"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { braceDepthAt, findMatchingBrace } = require("../../../scripts/patches/lib/minified-js.js");

const PATCH_ID = "sidebar-new-chat";
const ASSET_NEEDLES = [
  'animatedIcon:"sidebar-new-chat"',
  "sidebarElectron.workNewChatNavLink",
];

// The button and the newTask keyboard command share one click handler, and its
// helper derives selectChat from the absence of a target. Mark only the button's
// call, and keep selectChat for the target it supplies.
const MARKER = "codexLinuxProjectlessNewChat";
const SELECT_FLAG = "codexLinuxSelectChat";
const CLICK_HANDLER = /\(([\w$]+)=\(\)=>\{("chat"!==[\w$]+\|\|\(0,[\w$]+\.[\w$]+\)\([\w$]+\)\?)([\w$]+)\(\)(:\(0,[\w$]+\.[\w$]+\)\([\w$]+,[\w$]+\))\}/g;
// The target helper still derives selectChat from the absence of a target, but
// official 26.1209 hands the resolver the sidebar mode and the two start
// callbacks instead of the projectless-chat capability query.
const TARGET_HELPER = /(\(([\w$]+)=([\w$]+)=>\{let [\w$]+=null==\3)(;\(0,[\w$]+\.[\w$]+\)\([\w$]+,\{sidebarMode:)/g;
const BUTTON = /(animatedIcon:"sidebar-new-chat",excludeFromNavigation:!0,icon:[\w$]+\.[\w$]+,isActive:[\w$]+,label:[\w$]+,onClick:)([\w$]+)(,interactiveTrailing:)/g;
// Dropping content on the same button previews and forwards a resolved target.
const DROP_ROUTE = /(\.get,\{canStartProjectlessChat:[\w$]+\([\w$]+\.[\w$]+\),currentThreadKey:[\w$]+\([\w$]+\.[\w$]+\),localProjectActionsEnabled:[\w$]+\([\w$]+\.[\w$]+\))(,projectless:!0)?(\}\):null;switch\([\w$]+\?\.kind\)\{case"group":)/g;

const ID = "[A-Za-z_$][\\w$]*";
const escapeName = value => value.replaceAll("$", "\\$");
// Memo-cache writes that may follow a value inside its recompute branch.
const STORES = `(?:,${ID}\\[\\d+\\]=${ID})*`;
const memoEpilogue = value => `${STORES},(${ID})\\[(\\d+)\\]=${value}\\):${value}=\\1\\[\\2\\];`;

function stickyMatch(source, at, pattern) {
  const expression = new RegExp(pattern, "y");
  expression.lastIndex = at;
  const found = expression.exec(source);
  return found && { found, end: expression.lastIndex };
}

// True only when nothing in `body` besides its single `let` can rebind `local`.
function boundOnlyOnce(body, local) {
  const name = `(?<![\\w$.])${escapeName(local)}(?![\\w$])`;
  const count = pattern => [...body.matchAll(new RegExp(pattern, "g"))].length;
  return count(`\\b(?:let|const|var|function|class)\\s+${name}`) === 1 &&
    count(`${name}\\s*=(?![=>])`) === 1 &&
    count(`\\b(?:let|const|var)\\s[^;{}()=]*,\\s*${name}\\s*(?=[,;])`) === 0 &&
    count(`[\\[{][^\\[\\]{}()]*${name}[^\\[\\]{}()]*[\\]}]\\s*=(?![=>])`) === 0 &&
    count(`${name}\\s*=>`) === 0 &&
    count(`(?<!\\b(?:if|while|switch))\\([^()]*${name}[^()]*\\)\\s*(?:=>|\\{)`) === 0 &&
    count(`[(,]\\s*${name}\\s*\\)\\s*(?:=>|\\{)`) === 0;
}

// The button must still resolve its callback to the binding declared before it:
// same enclosing function body, with no redeclaration or shadow in that body.
function sharesFunctionBody(source, declaration, use, local) {
  for (let open = source.lastIndexOf("{", declaration - 1); open > 0; open = source.lastIndexOf("{", open - 1)) {
    if (braceDepthAt(source, open, declaration) !== 1) continue;
    if (!/(?:\)|=>)$/.test(source.slice(open - 2, open)) || braceDepthAt(source, open, use) < 1) return false;
    const close = findMatchingBrace(source, open);
    return close >= 0 && boundOnlyOnce(source.slice(open, close + 1), local);
  }
  return false;
}

// Walk one contiguous statement chain from the patched target helper to the
// button's callback: helper -> stable wrapper -> click handler calling that
// wrapper -> stable callback. No gap exists where another binding could enter.
function provesButtonUsesHelper(source, helper, click, button) {
  const brace = source.indexOf("{", helper.index);
  const helperEnd = findMatchingBrace(source, brace);
  if (helperEnd < 0) return false;
  const wrapped = stickyMatch(source, helperEnd + 1, `${memoEpilogue(escapeName(helper[2]))}let (${ID})=` +
    `\\(0,${ID}\\.${ID}\\)\\(${escapeName(helper[2])}\\);`);
  if (!wrapped || wrapped.found[3] !== click[3]) return false;
  const guard = stickyMatch(source, wrapped.end,
    `${ID}\\[\\d+\\]!==${ID}(?:\\|\\|${ID}\\[\\d+\\]!==${ID})*\\?`);
  if (!guard || guard.end !== click.index) return false;
  const callback = stickyMatch(source, click.index + click[0].length, `${memoEpilogue(escapeName(click[1]))}` +
    `let (${ID})=\\(0,${ID}\\.${ID}\\)\\(${escapeName(click[1])}\\);`);
  if (!callback || callback.found[3] !== button[2] || callback.end > button.index) return false;
  const declared = click.index + click[0].length + callback.found[0].lastIndexOf("let ");
  return sharesFunctionBody(source, declared, button.index, button[2]);
}

function applySidebarNewChatPatch(source) {
  const drops = [...source.matchAll(DROP_ROUTE)];
  if (source.includes(MARKER) && source.includes(SELECT_FLAG) && drops.length === 1 && drops[0][2]) {
    recordStrategy(PATCH_ID, "already-applied");
    return source;
  }

  const clicks = [...source.matchAll(CLICK_HANDLER)];
  const helpers = [...source.matchAll(TARGET_HELPER)];
  const buttons = [...source.matchAll(BUTTON)];
  if ([clicks, helpers, buttons, drops].some(matches => matches.length !== 1) ||
      source.includes(MARKER) || drops[0][2] || !provesButtonUsesHelper(source, helpers[0], clicks[0], buttons[0])) {
    console.warn("WARN: Could not uniquely locate both sidebar New chat routes - skipping ui-tweaks patch");
    recordStrategy(PATCH_ID, "none");
    return source;
  }

  recordStrategy(PATCH_ID, "upstream");
  return source
    .replace(CLICK_HANDLER, (_match, handler, branch, open, other) =>
      `(${handler}=codexLinuxSource=>{${branch}${open}("${MARKER}"===codexLinuxSource?` +
      `{kind:"projectless",assignment:null,${SELECT_FLAG}:!0}:void 0)${other}}`)
    .replace(TARGET_HELPER, `$1||!0===$3?.${SELECT_FLAG}$4`)
    .replace(BUTTON, `$1()=>$2("${MARKER}")$3`)
    .replace(DROP_ROUTE, "$1,projectless:!0$3");
}

const descriptors = [
  {
    id: PATCH_ID,
    phase: "webview-asset",
    order: 20_800,
    ciPolicy: "optional",
    assetNeedles: ASSET_NEEDLES,
    missingDescription: "top-level sidebar New chat bundle",
    skipDescription: "ui-tweaks projectless sidebar New chat patch",
    assetMatch: (source) => ASSET_NEEDLES.every((needle) => source.includes(needle)),
    apply: applySidebarNewChatPatch,
  },
];

module.exports = { descriptors };
