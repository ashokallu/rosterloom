"use strict";

// Single wiring point for the native Desktop host bridge slice.
//
// `patch.js` (owned by the panel slice) only needs to spread `descriptors`
// from here into its own descriptor array; everything else in this slice is
// reachable through these re-exports.
//
// Ordering matters and is encoded in the descriptor `order` values:
//   20760 acp-task-panel-shell            (panel slice, webview-asset)
//   20762 acp-task-host-main-bridge       (main-bundle host routes + loader)
//   20764 acp-task-host-renderer-bridge   (extracted-app:post-webview global)
//   20766 acp-task-native-agent-tools     (extracted-app:post-webview tools)
//
// The renderer bridge runs in the post-webview phase, which the patch runner
// applies after every webview-asset descriptor, so it always sees the panel
// marker the panel slice wrote — and refuses to install when it does not.

const mainBridge = require("./host-main-bridge.js");
const rendererBridge = require("./host-renderer-bridge.js");
const nativeAgentTools = require("./host-agent-tools.js");

const descriptors = [...mainBridge.descriptors, ...rendererBridge.descriptors, ...nativeAgentTools.descriptors,
  ...require("./host-native-origin.js").descriptors];

module.exports = {
  ROUTES: mainBridge.ROUTES,
  ROUTE_GLOBAL: mainBridge.ROUTE_GLOBAL,
  HOST_MARKER: mainBridge.HOST_MARKER,
  STAGED_FEATURE_RELATIVE_DIR: mainBridge.STAGED_FEATURE_RELATIVE_DIR,
  FEATURE_DIR_ENV: mainBridge.FEATURE_DIR_ENV,
  BRIDGE_GLOBAL: rendererBridge.BRIDGE_GLOBAL,
  BRIDGE_MARKER: rendererBridge.BRIDGE_MARKER,
  applyAcpHostMainBridgePatch: mainBridge.applyAcpHostMainBridgePatch,
  applyAcpHostRendererBridgePatch: rendererBridge.applyAcpHostRendererBridgePatch,
  hostLoaderSource: mainBridge.hostLoaderSource,
  hostRouteRegistrationSource: mainBridge.hostRouteRegistrationSource,
  rendererBridgeSource: rendererBridge.rendererBridgeSource,
  applyAcpNativeAgentToolsPatch: nativeAgentTools.applyAcpNativeAgentToolsPatch,
  descriptors,
};
