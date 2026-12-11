"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");

// Renderer calls for Apps choices reach the main process on the shared Linux host
// request bridge, not the app-server. The bridge hangs off the window message
// handler, behind upstream's trusted-IPC check, answers only the sending view and
// runs only registered routes. This module registers the single Apps route there.
const APPS_ROUTE = "codex-linux-desktop-apps";
const APPS_CHANNEL_URL = `vscode://codex/${APPS_ROUTE}`;
const ROUTE_GLOBAL = "__codexLinuxDesktopAppsRouteV1";

const handlerSource = `\n;globalThis.${ROUTE_GLOBAL}=async function codexLinuxDesktopAppsHostRouteV1(action,params){if(action!=="serve")throw Error("unknown Desktop Apps action");return require(process.env.CODEX_LINUX_APP_DIR+"/.codex-linux/features/desktop-custom-providers/main-runtime.cjs").getRuntime().appsControl.serve(params)};`;

// Adds the bridge (or reuses a complete one) and the route registration once. Any
// partial or ambiguous state is refused unchanged.
function applyAppsFetchRoutePatch(source) {
  // Loaded on use, so the other provider descriptors do not depend on the bridge.
  const { applyHostBridge, hostRouteRegistrationSource } =
    require("../../scripts/patches/lib/rspack-host-bridge.js");
  const appended = handlerSource +
    hostRouteRegistrationSource({ [APPS_ROUTE]: { global: ROUTE_GLOBAL, action: "serve" } });
  const bridged = applyHostBridge(source);
  if (source.includes(ROUTE_GLOBAL)) {
    const verified = bridged === source && source.split(appended).length === 2;
    recordStrategy("desktop-apps-fetch-route", verified ? "already-applied" : "none");
    return source;
  }
  if (bridged === null) {
    recordStrategy("desktop-apps-fetch-route", "none");
    return source;
  }
  recordStrategy("desktop-apps-fetch-route", "applied");
  return bridged + appended;
}

module.exports = { applyAppsFetchRoutePatch, APPS_CHANNEL_URL };
