"use strict";

const { applyLinuxComputerUsePluginGatePatch } = require("./plugin-gate.js");

const {
  extractedAppPatch,
  mainBundlePatch,
  webviewAssetPatch,
} = require("../../scripts/patches/descriptor.js");
const {
  applyParentPullOrchestrationPatch,
  matchesParentPullOrchestrationContract,
} = require("./parent-pull-orchestration.js");
const {
  patchNativeParentChildRelationshipsAssets,
} = require("./native-parent-child-relationships.js");
const {
  patchNativeCompletionResultReadbackAssets,
} = require("./native-completion-result-readback.js");
const {
  patchNativeArchiveConvergenceAssets,
} = require("./native-archive-convergence.js");
const {
  applySettingsContextBindingPatch,
  applySettingsContextRendererPatch,
  applySettingsEntryRoutingPatch,
  settingsContextRendererContract,
  settingsEntryRoutingContract,
} = require("./settings-context-binding.js");
const {
  applyLinuxComputerUseDesktopContextMarkerPatch,
  applyLinuxComputerUseFeaturePatch,
  applyLinuxComputerUseHostPlatformPatch,
  matchesLinuxComputerUseDesktopContextContract,
  matchesLinuxComputerUseHostPlatformContract,
} = require("../../scripts/patches/impl/computer-use.js");
const {
  applyLinuxComputerUseAvatarCursorBridgePatch,
} = require("./avatar-cursor.js");

const {
  NATIVE_SETTINGS_VISIBILITY_NEEDLES,
  applyNativeSettingsAvailabilityPatch,
  applyNativeSettingsVisibilityPatch,
} = require("./settings.js");
const { applyUnifiedComputerUsePatch } = require("./unified.js");
const { applyNativeApplicationsPatch } = require("./native-applications.js");

module.exports = [
  mainBundlePatch({
    id: "unified-runtime",
    order: 20_115,
    apply: applyUnifiedComputerUsePatch,
  }),
  mainBundlePatch({
    id: "avatar-cursor",
    phase: "main-bundle",
    // A feature that does not author an order is placed by the feature loader
    // at 20_000 + featureIndex * 100 + index * 10, so every slot it can take
    // ends in a zero. This descriptor owns the main bundle, so it must never
    // share a slot with one of them: it sits just below that band instead.
    order: 20_099,
    ciPolicy: "optional",
    apply: applyLinuxComputerUseAvatarCursorBridgePatch,
  }),
  mainBundlePatch({
    id: "ui-feature",
    phase: "main-bundle",
    order: 20_110,
    ciPolicy: "optional",
    apply: applyLinuxComputerUseFeaturePatch,
  }),
  mainBundlePatch({
    id: "plugin-gate",
    phase: "main-bundle",
    order: 20_120,
    ciPolicy: "optional",
    apply: applyLinuxComputerUsePluginGatePatch,
  }),
  mainBundlePatch({
    id: "native-applications",
    order: 20_130,
    apply: applyNativeApplicationsPatch,
  }),
  mainBundlePatch({
    id: "settings-context-binding",
    phase: "main-bundle",
    order: 20_135,
    ciPolicy: "optional",
    apply: applySettingsContextBindingPatch,
  }),
  webviewAssetPatch({
    id: "ui-availability",
    phase: "webview-asset",
    order: 20_140,
    ciPolicy: "optional",
    // The Settings → Computer use page owner. It owns that page's bundle and
    // no other, so it may share its order with a descriptor that owns a
    // different Settings bundle.
    patchScope: "webview:computer-use-settings",
    assetNeedles: ["settings.computerUse.subtitle", "computerUseAvailability:"],
    missingDescription: "Computer Use availability bundle",
    skipDescription: "Linux Computer Use UI availability patch",
    apply: applyNativeSettingsAvailabilityPatch,
  }),
  webviewAssetPatch({
    id: "settings-entry-routing",
    phase: "webview-asset",
    order: 20_143,
    ciPolicy: "optional",
    pattern: /^(?:app-(?:initial|primary)-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: (source) => settingsEntryRoutingContract(source) !== "drifted",
    missingDescription: "current Settings entry navigation contract",
    skipDescription: "Linux Computer Use Settings entry routing patch",
    apply: applySettingsEntryRoutingPatch,
  }),
  webviewAssetPatch({
    id: "desktop-context-marker",
    phase: "webview-asset",
    order: 20_145,
    ciPolicy: "optional",
    // The current webview duplicates the app-action module in two chunks.
    assetNeedles: ["appServices.appActions", "runInPrimaryWindow("],
    assetMatch: matchesLinuxComputerUseDesktopContextContract,
    allowMultipleAssets: true,
    missingDescription: "current primary-window app-action contract",
    skipDescription: "Linux Computer Use desktop-context marker patch",
    apply: applyLinuxComputerUseDesktopContextMarkerPatch,
  }),
  webviewAssetPatch({
    id: "settings-context-renderer",
    order: 20_146,
    ciPolicy: "optional",
    pattern: /^(?:app-runtime-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: source => settingsContextRendererContract(source) !== "drifted",
    missingDescription: "current Settings renderer navigation contract",
    skipDescription: "Linux Computer Use Settings context renderer patch",
    apply: applySettingsContextRendererPatch,
  }),
  webviewAssetPatch({
    id: "host-platform",
    phase: "webview-asset",
    order: 20_150,
    ciPolicy: "optional",
    assetNeedles: ['featureName:"computer_use"', "isHostCompatiblePlatform:"],
    assetMatch: matchesLinuxComputerUseHostPlatformContract,
    missingDescription: "current Computer Use host-platform contract",
    skipDescription: "Linux Computer Use host-platform patch",
    apply: applyLinuxComputerUseHostPlatformPatch,
  }),
  webviewAssetPatch({
    id: "native-settings-visibility",
    order: 20_160,
    // rspack duplicates the Plugins presentation module into several lazy
    // chunks; every copy must hide the native component, so no assetMatch.
    // It owns the Plugins presentation copies and no other bundle, so it may
    // share its order with a descriptor that owns a different bundle.
    patchScope: "webview:plugins-presentation",
    assetNeedles: NATIVE_SETTINGS_VISIBILITY_NEEDLES,
    missingDescription: "Plugins presentation filter",
    skipDescription: "Linux native Settings visibility patch",
    apply: applyNativeSettingsVisibilityPatch,
  }),
  webviewAssetPatch({
    id: "parent-pull-orchestration",
    phase: "webview-asset",
    order: 20_170,
    ciPolicy: "optional",
    // Upstream 26.1002 relocated the orchestration instructions from the
    // app-initial chunk to app-shared; the contract still requires uniqueness.
    pattern: /^(?:app-(?:initial|shared)-[^.]+|\d+\.[^.]+)\.js$/,
    assetMatch: matchesParentPullOrchestrationContract,
    missingDescription: "native task orchestration instructions",
    skipDescription: "parent-pull orchestration patch",
    apply: applyParentPullOrchestrationPatch,
  }),
  extractedAppPatch({
    id: "native-parent-child-relationships",
    phase: "extracted-app:post-webview",
    order: 20_165,
    ciPolicy: "optional",
    apply: patchNativeParentChildRelationshipsAssets,
    status: (result) => result?.changed ? "applied" : "already-applied",
  }),
  extractedAppPatch({
    id: "native-completion-result-readback",
    phase: "extracted-app:post-webview",
    order: 20_167,
    ciPolicy: "optional",
    apply: patchNativeCompletionResultReadbackAssets,
    status: (result) => result?.changed ? "applied" : "already-applied",
  }),
  extractedAppPatch({
    id: "native-archive-convergence",
    phase: "extracted-app:post-webview",
    order: 20_168,
    ciPolicy: "optional",
    apply: patchNativeArchiveConvergenceAssets,
    status: (result) => result?.changed ? "applied" : "already-applied",
  }),
];
