"use strict";

const { recordStrategy } = require("../../../scripts/patches/strategy-telemetry.js");
const { lexicalScope } = require("../../../scripts/patches/lib/lexical-bindings.js");
const { rspackModules } = require("../../../scripts/patches/lib/rspack-modules.js");

const PATCH_ID = "sidebar-new-chat";
const ASSET_NEEDLES = [
  'animatedIcon:"sidebar-new-chat"',
  "sidebarElectron.workNewChatNavLink",
];

// The button and the newTask keyboard command share one stable callback. Only
// the button passes the marker, so the command keeps the upstream behavior.
const MARKER = "codexLinuxProjectlessNewChat";
const SOURCE_PARAMETER = "codexLinuxSource";
const SELECT_FLAG = "codexLinuxSelectChat";
const PROJECTLESS = `{kind:"projectless",assignment:null}`;
const BUTTON_TARGET = `{kind:"projectless",assignment:null,${SELECT_FLAG}:!0}`;

const ID = "[A-Za-z_$][\\w$]*";
const MEMBER = `${ID}\\.${ID}`;

// The sidebar component's memoized start callback and its newTask registration.
const CLICK_HANDLER = new RegExp(
  `\\((${ID})=\\(\\)=>(${ID})\\.(${ID})\\((${ID}),\\{sidebarMode:(${ID})\\}\\),` +
  `(${ID}\\[\\d+\\]=\\4,${ID}\\[\\d+\\]=\\5,${ID}\\[\\d+\\]=\\1\\):\\1=${ID}\\[\\d+\\];)` +
  `(let (${ID})=${MEMBER}\\(\\1\\);${MEMBER}\\("newTask",\\8\\),)`,
  "g",
);
// The shared start helper owns both the ChatGPT chat-mode shortcut, which only
// runs without a target, and the derivation of selectChat from that absence.
const HELPER_HEAD =
  `(\\{(${ID}):function\\((${ID}),\\{projectId:${ID},sidebarMode:(${ID})=[^{}]{0,80},target:(${ID})\\}\\)\\{` +
  `[^{}]{0,60}\\{chatGptProjectId:${ID},sidebarProjectChat:!0\\};if\\()`;
const HELPER_CHAT =
  `(&&"chatgpt"===\\4&&"chat"===${ID}\\.get\\(${MEMBER}\\)&&!${MEMBER}\\(\\3\\)\\)` +
  `return void ${MEMBER}\\(\\3,${ID}\\);let ${ID}=\\{\\.\\.\\.${ID},selectChat:)`;
const HELPER_TAIL = `(\\};${MEMBER}\\(\\3,\\{sidebarMode:\\4,target:\\5,)`;
const TARGET_HELPER = new RegExp(`${HELPER_HEAD}null==\\5${HELPER_CHAT}null==\\5${HELPER_TAIL}`, "g");
const APPLIED_HELPER = new RegExp(
  `${HELPER_HEAD}\\(null==\\5\\|\\|\\5\\.${SELECT_FLAG}\\)${HELPER_CHAT}` +
  `null==\\5\\|\\|!0===\\5\\?\\.${SELECT_FLAG}${HELPER_TAIL}`,
  "g",
);
const BUTTON_HEAD =
  `(animatedIcon:"sidebar-new-chat",excludeFromNavigation:!0,icon:${MEMBER},isActive:${ID},label:${ID},onClick:)`;
const BUTTON = new RegExp(`${BUTTON_HEAD}(${ID})(,interactiveTrailing:)`, "g");
const APPLIED_BUTTON = new RegExp(`${BUTTON_HEAD}\\(\\)=>(${ID})\\("${MARKER}"\\)(,interactiveTrailing:)`, "g");
// Dropping content on the same button previews and forwards a resolved target.
const DROP_HEAD = `(let (${ID})="chat"!==${ID}\\|\\|${MEMBER}\\(${ID}\\)\\?)`;
const DROP_TAIL = `(:null;switch\\(\\2\\?\\.kind\\)\\{)`;
const DROP_ROUTE = new RegExp(
  `${DROP_HEAD}${MEMBER}\\(${ID}\\.get,\\{canStartProjectlessChat:${ID}\\(${MEMBER}\\),` +
  `currentThreadKey:${ID}\\(${MEMBER}\\),localProjectActionsEnabled:${ID}\\(${MEMBER}\\)\\}\\)${DROP_TAIL}`,
  "g",
);
const APPLIED_DROP = new RegExp(
  `${DROP_HEAD}\\{kind:"projectless",assignment:null\\}${DROP_TAIL}`,
  "g",
);

// The callback must call the export of the very rspack module that holds the
// patched helper, and the button must receive that callback. Both names are
// resolved from their use, so a shadowed or reassigned alias proves nothing.
function provesButtonUsesHelper(source, helper, click, button) {
  const modules = rspackModules(source);
  const owner = offset => modules.find(({ start, end }) => start < offset && offset < end);
  const helperModule = owner(helper.index);
  const sidebarModule = owner(click.index);
  if (!helperModule || !sidebarModule || owner(button.index) !== sidebarModule) return false;
  const scope = lexicalScope(source, sidebarModule.start, sidebarModule.params);
  if (!scope) return false;
  const [, , namespace, exported] = click;
  const call = click.index + click[0].indexOf(`=>${namespace}.${exported}(`) + 2;
  if (exported !== helper[2] || scope.importedModule(namespace, call) !== helperModule.id) return false;
  const callback = click[8];
  const declared = click.index + click[0].indexOf(`let ${callback}=`) + 4;
  return callback === button[2] &&
    scope.declaration(callback, button.index + button[1].length) === declared;
}

function isApplied(source) {
  return [APPLIED_HELPER, APPLIED_BUTTON, APPLIED_DROP]
    .every(pattern => [...source.matchAll(pattern)].length === 1) &&
    source.split(`"${MARKER}"===${SOURCE_PARAMETER}?${BUTTON_TARGET}:void 0`).length === 2;
}

function applySidebarNewChatPatch(source) {
  if (source.includes(MARKER) && isApplied(source)) {
    recordStrategy(PATCH_ID, "already-applied");
    return source;
  }

  const [clicks, helpers, buttons, drops] =
    [CLICK_HANDLER, TARGET_HELPER, BUTTON, DROP_ROUTE].map(pattern => [...source.matchAll(pattern)]);
  if ([clicks, helpers, buttons, drops].some(matches => matches.length !== 1) ||
      source.includes(MARKER) || source.includes(SELECT_FLAG) ||
      !provesButtonUsesHelper(source, helpers[0], clicks[0], buttons[0])) {
    console.warn("WARN: Could not uniquely locate both sidebar New chat routes - skipping ui-tweaks patch");
    recordStrategy(PATCH_ID, "none");
    return source;
  }

  recordStrategy(PATCH_ID, "upstream");
  return source
    .replace(CLICK_HANDLER, (_match, handler, object, method, scope, mode, stores, registration) =>
      `(${handler}=${SOURCE_PARAMETER}=>${object}.${method}(${scope},{sidebarMode:${mode},target:` +
      `"${MARKER}"===${SOURCE_PARAMETER}?${BUTTON_TARGET}:void 0}),${stores}${registration}`)
    .replace(TARGET_HELPER, (_match, head, _name, _scope, _mode, target, chat, tail) =>
      `${head}(null==${target}||${target}.${SELECT_FLAG})${chat}` +
      `null==${target}||!0===${target}?.${SELECT_FLAG}${tail}`)
    .replace(BUTTON, (_match, head, callback, tail) => `${head}()=>${callback}("${MARKER}")${tail}`)
    .replace(DROP_ROUTE, (_match, head, _result, tail) => `${head}${PROJECTLESS}${tail}`);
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
