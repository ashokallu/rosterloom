"use strict";

// The ACP task UI slice is split by concern:
//   renderer/ - the code the app runs: the factories injected into the bundles
//   patches/  - the build-time slices that publish that code into the bundles
//   patch.js  - this composition root: the descriptor list and the public API
//
// Every factory is injected verbatim, so each one stays self-contained.

const { descriptors: hostBridgeDescriptors } = require("./host-descriptors.js");
const { descriptors: acpPluginGateDescriptors } = require("./plugin-gate.js");
const { findRspackLocalToolbar } = require("../../scripts/patches/lib/rspack-local-toolbar.js");

const {
  PATCH_MARKER,
  SHARE_ANCHOR,
  RSPACK_SHARE_ANCHOR,
  ACP_ACTION_ID,
  HOME_PATCH_MARKER,
  COMPOSER_PATCH_MARKER,
  COMPOSER_ROOT_ANCHOR,
  INLINE_PATCH_MARKER,
  LATEST_FOOTER_ANCHOR,
} = require("./patches/markers.js");
const { acpTaskUiFactory } = require("./renderer/task-ui.js");
const { acpTaskInlineFactory } = require("./renderer/task-inline.js");
const { acpTurnPickerFactory } = require("./renderer/turn-picker.js");
const { acpMarkdownFactory } = require("./renderer/markdown.js");
const { rendererSource, composerRendererSource } = require("./renderer/source.js");
const { applyAcpComposerPatch } = require("./patches/composer.js");
const { applyAcpTaskUiPatch } = require("./patches/task-panel.js");
const { applyAcpHomeTaskUiPatch } = require("./patches/home-task-ui.js");
const { descriptor: acpNewChatDraftDescriptor } = require("./patches/new-chat-draft.js");
const {
  applyAcpTaskInlinePatch,
  latestTurnFooterPairs,
  virtualizedTurnListSlots,
  workbenchServiceAlias,
} = require("./patches/inline-activity.js");
const {
  menuPatchStrategy,
  applyRecordedThreadMenuRefreshOptIn,
  applyRecordedMenuRefreshKeepsItemsPatch,
  applyRecordedCopyHoverPatch,
} = require("./patches/thread-menu.js");
const { descriptors: acpWorkbenchDescriptors } = require("./patches/workbench.js");
const { generalSettingsDescriptor } = require("./general-settings.js");

const descriptors = [
  ...acpPluginGateDescriptors,
  {
    id: "acp-home-new-task-entry",
    phase: "webview-asset",
    order: 20758,
    ciPolicy: "optional",
    pattern: /^(?:app-primary-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: source => source.includes("chatHomeState:") || source.includes(HOME_PATCH_MARKER),
    missingDescription: "current Home/new-task bundle",
    skipDescription: "ACP new-task header entry",
    apply: applyAcpHomeTaskUiPatch,
  },
  {
    id: "acp-task-composer-turn-picker",
    phase: "extracted-app:post-webview",
    order: 20759,
    ciPolicy: "optional",
    missingDescription: "current shared composer bundle",
    skipDescription: "ACP per-turn agent picker",
    apply: extractedDir => require("./composer-split.js").patchComposerAssets(extractedDir, applyAcpComposerPatch, composerRendererSource),
  },
  acpNewChatDraftDescriptor,
  {
    id: "acp-thread-menu-refresh-opt-in",
    phase: "webview-asset",
    order: 20762,
    ciPolicy: "optional",
    pattern: /^(?:\d+\.[^.]+)\.js$/,
    // Upstream emits several independently loaded copies of this thread
    // menu. The patch itself ties the callback to the thread shortcut map so
    // unrelated menus containing the same keys are left alone.
    assetNeedles: ["onBeforeOpen:", '{"archive-thread":', '"copy-working-directory":'],
    missingDescription: "thread action menu refresh callback",
    skipDescription: "thread action menu opts into stable refresh",
    apply: applyRecordedThreadMenuRefreshOptIn,
  },
  {
    id: "acp-thread-menu-refresh-keeps-items",
    phase: "webview-asset",
    order: 20763,
    ciPolicy: "optional",
    pattern: /^(?:\d+\.[^.]+)\.js$/,
    assetMatch: source => require("./chat-menu.js").matchesMenuRefreshAnchors(source),
    missingDescription: "shared action menu item refresh pass",
    skipDescription: "thread menu keeps visible items during refresh",
    apply: applyRecordedMenuRefreshKeepsItemsPatch,
  },
  {
    id: "acp-thread-menu-copy-hover",
    phase: "webview-asset",
    order: 20764,
    ciPolicy: "optional",
    pattern: /^(?:\d+\.[^.]+)\.js$/,
    assetMatch: source => require("./chat-menu.js").matchesCopyHoverAnchors(source),
    missingDescription: "thread Copy submenu hover handlers",
    skipDescription: "Copy submenu preserves hover on focus changes",
    apply: applyRecordedCopyHoverPatch,
  },
  {
    id: "acp-task-panel-shell",
    phase: "webview-asset",
    order: 20760,
    ciPolicy: "optional",
    pattern: /^(?:local-conversation-page-[^.]+|\d+\.[^.]+)\.js$/,
    // Official 26.915 split the page bundle in two. Select the chunk that owns
    // the share action so the sibling chunk is not reported as a skip.
    assetMatch: (source) => source.includes(SHARE_ANCHOR) || source.includes(RSPACK_SHARE_ANCHOR) ||
      source.includes(PATCH_MARKER) || findRspackLocalToolbar(source) !== null,
    missingDescription: "current local-conversation page bundle",
    skipDescription: "ACP child-task UI panel patch",
    apply: applyAcpTaskUiPatch,
  },
  {
    id: "acp-task-inline-activity",
    phase: "webview-asset",
    order: 20761,
    ciPolicy: "optional",
    pattern: /^(?:local-conversation-thread-[^.]+|\d+\.[^.]+)\.js$/,
    // The thread bundle is split into three chunks and more than one mentions
    // the footer key; only the chunk with both latest-turn paths owns the slot.
    assetMatch: (source) => latestTurnFooterPairs(source).length === 1 || virtualizedTurnListSlots(source).length === 1 ||
      source.includes(INLINE_PATCH_MARKER),
    missingDescription: "current local-conversation thread bundle",
    skipDescription: "persistent central ACP child activity row",
    apply: applyAcpTaskInlinePatch,
  },
  ...hostBridgeDescriptors,
  generalSettingsDescriptor,
  ...acpWorkbenchDescriptors,
];

module.exports = {
  PATCH_MARKER,
  SHARE_ANCHOR,
  ACP_ACTION_ID,
  HOME_PATCH_MARKER,
  COMPOSER_PATCH_MARKER,
  COMPOSER_ROOT_ANCHOR,
  INLINE_PATCH_MARKER,
  LATEST_FOOTER_ANCHOR,
  acpTaskUiFactory,
  acpTaskInlineFactory,
  acpTurnPickerFactory,
  acpMarkdownFactory,
  rendererSource,
  composerRendererSource,
  applyAcpComposerPatch,
  applyAcpTaskUiPatch,
  applyAcpHomeTaskUiPatch,
  applyAcpTaskInlinePatch,
  workbenchServiceAlias,
  descriptors,
};
