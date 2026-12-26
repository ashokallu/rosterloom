"use strict";

const { extractedAppPatch, webviewAssetPatch } = require("../../scripts/patches/descriptor.js");
const {
  HIDDEN_SECONDARY_PANE_ASSET_NEEDLES,
  applyAnnotationMutationScanPatch,
  applyAnnotationSurfaceObserverPatch,
  applyBrowserRuntimeSnapshotPatch,
  applyBrowserSoftwareCompositingStatusPatch,
  applyBrowserSoftwareRedrawGuardPatch,
  applyHiddenSecondaryPanePatch,
  matchesHiddenSecondaryPaneContract,
} = require("./browser-performance.js");
const {
  IMAGE_EDITOR_CURSOR_ASSET_NEEDLES,
  SIDEBAR_ASSET_NEEDLES,
  SIDEBAR_PAGINATION_ASSET_NEEDLES,
  TAB_ASSET_NEEDLES,
  applyLinuxAppShellTabLayoutPerformancePatch,
  applyLinuxBackdropBlurStylesheetPatch,
  applyLinuxBrowserPagePerformancePatch,
  applyLinuxImageEditorCursorPatch,
  applyLinuxImageSheetBackdropStylesheetPatch,
  applyLinuxMarkdownAnimationStylesheetPatch,
  applyLinuxScrollFadeStylesheetPatch,
  applyLinuxSidebarPaginationPatch,
  applyLinuxSidebarScrollPerformancePatch,
  applyLinuxWorkedForDisclosureStylesheetPatch,
  matchesLinuxAppShellTabLayoutPerformanceContract,
  matchesLinuxImageEditorCursorContract,
  matchesLinuxSidebarPaginationContract,
  matchesLinuxSidebarScrollPerformanceContract,
} = require("./implementation.js");

module.exports = [
  webviewAssetPatch({
    id: "sidebar-scroll",
    phase: "webview-asset",
    order: 20_100,
    ciPolicy: "optional",
    assetNeedles: SIDEBAR_ASSET_NEEDLES,
    assetMatch: matchesLinuxSidebarScrollPerformanceContract,
    missingDescription: "main sidebar scroll bundle",
    skipDescription: "sidebar scroll performance workaround",
    apply: applyLinuxSidebarScrollPerformancePatch,
  }),
  webviewAssetPatch({
    id: "app-shell-tab-layout",
    phase: "webview-asset",
    order: 20_110,
    ciPolicy: "optional",
    assetNeedles: TAB_ASSET_NEEDLES,
    assetMatch: matchesLinuxAppShellTabLayoutPerformanceContract,
    missingDescription: "app-shell tab layout bundle",
    skipDescription: "app-shell tab layout performance workaround",
    apply: applyLinuxAppShellTabLayoutPerformancePatch,
  }),
  webviewAssetPatch({
    id: "hidden-secondary-pane",
    phase: "webview-asset",
    order: 20_115,
    ciPolicy: "optional",
    assetNeedles: HIDDEN_SECONDARY_PANE_ASSET_NEEDLES,
    assetMatch: matchesHiddenSecondaryPaneContract,
    missingDescription: "workspace secondary pane bundle",
    skipDescription: "hidden secondary pane workaround",
    apply: applyHiddenSecondaryPanePatch,
  }),
  // The rspack stylesheet lives in webview/assets/async/*.css, which the
  // script-only webview-asset index does not cover.
  extractedAppPatch({
    id: "markdown-animation",
    phase: "extracted-app:post-webview",
    order: 20_120,
    ciPolicy: "optional",
    apply: applyLinuxMarkdownAnimationStylesheetPatch,
  }),
  extractedAppPatch({
    id: "image-sheet-backdrop",
    phase: "extracted-app:post-webview",
    order: 20_130,
    ciPolicy: "optional",
    apply: applyLinuxImageSheetBackdropStylesheetPatch,
  }),
  // A guest without accelerated 3D rasterizes every backdrop blur on the CPU.
  extractedAppPatch({
    id: "backdrop-blur",
    phase: "extracted-app:post-webview",
    order: 20_140,
    ciPolicy: "optional",
    apply: applyLinuxBackdropBlurStylesheetPatch,
  }),
  // The integrated browser hosts a live page in its own document, so the
  // stylesheet sweep above cannot reach it. The browser page preload runs
  // inside that document and disables costly backdrop filters there.
  extractedAppPatch({
    id: "browser-page-performance",
    phase: "extracted-app:post-webview",
    order: 20_150,
    ciPolicy: "optional",
    apply: applyLinuxBrowserPagePerformancePatch,
  }),
  extractedAppPatch({
    id: "browser-runtime-snapshots",
    phase: "extracted-app:post-webview",
    order: 20_151,
    ciPolicy: "optional",
    apply: applyBrowserRuntimeSnapshotPatch,
  }),
  extractedAppPatch({
    id: "browser-annotation-surface-observer",
    phase: "extracted-app:post-webview",
    order: 20_152,
    ciPolicy: "optional",
    apply: applyAnnotationSurfaceObserverPatch,
  }),
  extractedAppPatch({
    id: "browser-annotation-mutation-scans",
    phase: "extracted-app:post-webview",
    order: 20_153,
    ciPolicy: "optional",
    apply: applyAnnotationMutationScanPatch,
  }),
  extractedAppPatch({
    id: "browser-software-compositing-status",
    phase: "extracted-app:post-webview",
    order: 20_154,
    ciPolicy: "optional",
    apply: applyBrowserSoftwareCompositingStatusPatch,
  }),
  extractedAppPatch({
    id: "browser-software-redraw-guard",
    phase: "extracted-app:post-webview",
    order: 20_155,
    ciPolicy: "optional",
    apply: applyBrowserSoftwareRedrawGuardPatch,
  }),
  // The attachment editor hides the native pointer while a brush tool is
  // active and draws its own ring instead. That ring is repositioned on every
  // pointermove, and each of those moves forces a composited frame whose cost
  // scales with the window area on Linux, so the compositor saturates and the
  // pointer trails the mouse. Keep a visible native cursor over the editor
  // surface; the brush ring still shows the brush size.
  webviewAssetPatch({
    id: "image-editor-cursor",
    phase: "webview-asset",
    order: 20_160,
    ciPolicy: "optional",
    assetNeedles: IMAGE_EDITOR_CURSOR_ASSET_NEEDLES,
    assetMatch: matchesLinuxImageEditorCursorContract,
    missingDescription: "attachment editor cursor bundle",
    skipDescription: "attachment editor cursor workaround",
    apply: applyLinuxImageEditorCursorPatch,
  }),
  // The sidebar thread list ends in an infinite-scroll sentinel that upstream
  // re-arms whenever the previous page request settles. A request that
  // returns nothing new leaves the sentinel in view, so the next request
  // goes out at once and the sentinel re-mounts about 36 times a second. Each
  // remount swaps the spinner row for the empty spacer and forces a style
  // and layout pass, which pins the renderer on a whole core. Gate the
  // request on the list having actually grown.
  webviewAssetPatch({
    id: "sidebar-pagination",
    phase: "webview-asset",
    order: 20_162,
    ciPolicy: "optional",
    assetNeedles: SIDEBAR_PAGINATION_ASSET_NEEDLES,
    assetMatch: matchesLinuxSidebarPaginationContract,
    allowMultipleAssets: true,
    missingDescription: "sidebar pagination bundle",
    skipDescription: "sidebar pagination retry guard",
    apply: applyLinuxSidebarPaginationPatch,
  }),
  // Expanding or collapsing a long "Worked for …" turn interpolates the height
  // of its whole activity body and blurs it on collapse, laying the turn out
  // again on every frame. In 26.1215+ the transition lives in CSS module
  // `.region-<hash>` stylesheets.
  extractedAppPatch({
    id: "worked-for-disclosure",
    phase: "extracted-app:post-webview",
    order: 20_164,
    ciPolicy: "optional",
    apply: applyLinuxWorkedForDisclosureStylesheetPatch,
  }),
  // The scroll-linked edge fades are scroll-driven animations, so the
  // compositor re-evaluates them while the page is idle and, on a guest
  // without accelerated compositing, each frame costs the GPU process a
  // software raster of the whole window. The fade rules live in a stylesheet
  // the script-only webview-asset index does not cover, so this workaround
  // discovers the stylesheets itself.
  extractedAppPatch({
    id: "scroll-fade",
    phase: "extracted-app:post-webview",
    order: 20_180,
    ciPolicy: "optional",
    apply: applyLinuxScrollFadeStylesheetPatch,
  }),
];
