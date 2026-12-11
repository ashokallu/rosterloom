"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { extractedAppPatch } = require("../../scripts/patches/descriptor.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

// The signed 26.1201 tray builder destructures the thread lists without a
// usage section; only the running-thread count anchors the patch.
const TRAY_COUNT_ANCHOR =
  /getNativeTrayMenuItems\(\)\{let\{pinnedThreads:[A-Za-z_$][\w$]*,recentThreads:[A-Za-z_$][\w$]*,runningThreads:([A-Za-z_$][\w$]*),unreadThreads:[A-Za-z_$][\w$]*\}=this\.trayMenuThreads,/g;
const TRAY_USAGE_RETURN_BOUNDARY = ";return[";
const TRAY_ACTIVITY_MARKER = "codexLinuxTrayActivityPatchV1";
const TRAY_COUNT_MENU_MARKER = "codexLinuxTrayCountMenuPatchV1";
// The signed 26.1209 main process no longer routes tray threads through a
// `tray-menu-threads-changed` message on the tray manager. The native tray
// manager now updates its thread lists through `setThreads(message)`, and the
// renderer badge request arrives through the `setBadgeCount` entry of the
// window message handler map. Only those two bodies are rewritten, so keep
// requiring exactly one current form of each.
const TRAY_ACTIVITY_HANDLER_ANCHOR =
  /setThreads\(([A-Za-z_$][\w$]*)\)\{this\.trayMenuThreads=\1\.trayMenuThreads,this\.refreshMenu\(\)\}/g;
const PATCHED_ACTIVITY_HANDLER_ANCHOR =
  /setThreads\(([A-Za-z_$][\w$]*)\)\{this\.trayMenuThreads=\1\.trayMenuThreads,codexLinuxTrayActivityUpdate\(this,\1\),this\.refreshMenu\(\)\}/g;
const OFFICIAL_BADGE_HANDLER =
  /setBadgeCount:([A-Za-z_$][\w$]*)=>\{this\.windowManager\.setAppBadgeCount\(([A-Za-z_$][\w$]*),\1\.count\)\}/g;
const LINUX_ACTIVE_BADGE_HANDLER =
  /setBadgeCount:([A-Za-z_$][\w$]*)=>\{process\.platform!==`linux`&&this\.windowManager\.setAppBadgeCount\(([A-Za-z_$][\w$]*),\1\.count\)\}/g;

const codexLinuxTrayActivityStates = new WeakMap();

const { resolveDesktopName } = require("../../scripts/patches/lib/desktop-name.js");

function trayDesktopIdentityContract(packageJson, desktopName = resolveDesktopName()) {
  if (packageJson == null || typeof packageJson !== "object" || Array.isArray(packageJson)) {
    return "drifted";
  }
  if (packageJson.codexAppBrand != null && packageJson.codexAppBrand !== "chatgpt") {
    return "drifted";
  }
  if (packageJson.desktopName === "chatgpt.desktop") return "current";
  if (packageJson.desktopName === desktopName) return "patched";
  return "drifted";
}

function applyTrayDesktopIdentityPatch(extractedDir) {
  const packageJsonPath = path.join(extractedDir, "package.json");
  if (!fs.existsSync(packageJsonPath)) {
    recordStrategy("linux-tray-desktop-identity", "none");
    return { matched: 0, changed: 0, reason: "extracted app package.json is missing" };
  }
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  } catch {
    recordStrategy("linux-tray-desktop-identity", "none");
    return { matched: 0, changed: 0, reason: "extracted app package.json is unreadable" };
  }
  const desktopName = resolveDesktopName();
  const contract = trayDesktopIdentityContract(packageJson, desktopName);
  if (contract === "patched") {
    recordStrategy("linux-tray-desktop-identity", "already-applied");
    return { matched: 1, changed: 0 };
  }
  if (contract !== "current") {
    recordStrategy("linux-tray-desktop-identity", "none");
    return {
      matched: 0,
      changed: 0,
      reason: `unexpected desktopName ${JSON.stringify(packageJson.desktopName ?? null)}`,
    };
  }
  packageJson.desktopName = desktopName;
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");
  recordStrategy("linux-tray-desktop-identity", "upstream");
  return { matched: 1, changed: 1 };
}

function codexLinuxTrayActivityUpdate(manager, message, runtime = null) {
  if (process.platform !== "linux") return { updated: false, reason: "platform" };
  const runningThreads = message?.trayMenuThreads?.runningThreads;
  if (!Array.isArray(runningThreads)) return { updated: false, reason: "invalid" };
  let electron = runtime;
  if (electron == null) {
    try {
      electron = require("electron");
    } catch {
      return { updated: false, reason: "runtime" };
    }
  }

  const count = runningThreads.length;
  try {
    electron.app?.setBadgeCount?.(count);
  } catch {}
  const previous = codexLinuxTrayActivityStates.get(manager);
  const state = {
    count,
    delivery: previous?.delivery ?? "none",
    notification: previous?.notification ?? null,
  };
  codexLinuxTrayActivityStates.set(manager, state);
  const noun = count === 1 ? "task" : "tasks";
  try {
    manager.tray?.setToolTip?.(`Codex: ${count} active ${noun}`);
  } catch {}
  if (previous == null) return { updated: true, count, notified: false, reason: "baseline" };
  if (count <= previous.count) {
    if (count < previous.count && state.notification != null) {
      try {
        state.notification.close?.();
      } catch {}
      if (state.notification != null) {
        state.notification = null;
        state.delivery = state.delivery === "shown" ? "shown-closed" : "closed-before-show";
      }
    }
    return { updated: true, count, notified: false, reason: "not-increased" };
  }
  let focused = false;
  try {
    focused = (electron.BrowserWindow?.getAllWindows?.() ?? []).some(
      (window) => !window.isDestroyed?.() && window.isFocused?.(),
    );
  } catch {
    return { updated: true, count, notified: false, reason: "focus-unknown" };
  }
  if (focused) return { updated: true, count, notified: false, reason: "focused" };
  try {
    try {
      state.notification?.close?.();
    } catch {}
    const notification = new electron.Notification({
      title: "Codex task activity",
      body: `${count} Codex ${noun} running.`,
      silent: true,
      urgency: "normal",
      timeoutType: "default",
    });
    state.delivery = "pending";
    state.notification = notification;
    notification.on?.("click", () => manager.onOpenMainWindow?.());
    notification.on?.("show", () => {
      const current = codexLinuxTrayActivityStates.get(manager);
      if (current?.notification !== notification) return;
      current.delivery = "shown";
    });
    notification.on?.("close", () => {
      const current = codexLinuxTrayActivityStates.get(manager);
      if (current?.notification !== notification) return;
      current.notification = null;
      current.delivery = current.delivery === "shown" ? "shown-closed" : "closed-before-show";
    });
    notification.on?.("failed", () => {
      const current = codexLinuxTrayActivityStates.get(manager);
      if (current?.notification !== notification) return;
      current.notification = null;
      current.delivery = "failed";
    });
    notification.show?.();
    return state.delivery === "shown"
      ? { updated: true, count, notified: true, reason: "increased-background" }
      : { updated: true, count, notified: false, reason: "notification-pending" };
  } catch {
    state.notification = null;
    state.delivery = "failed";
    return { updated: true, count, notified: false, reason: "notification-unavailable" };
  }
}

function codexLinuxTrayActiveCountItem(runningThreads) {
  const count = Array.isArray(runningThreads) ? runningThreads.length : 0;
  return {
    label: `Codex: ${count} active ${count === 1 ? "task" : "tasks"}`,
    enabled: false,
  };
}

function trayActivityMainContract(source) {
  if (typeof source !== "string") return "drifted";
  const markerCount = source.split(TRAY_ACTIVITY_MARKER).length - 1;
  TRAY_ACTIVITY_HANDLER_ANCHOR.lastIndex = 0;
  const currentHandlers = [...source.matchAll(TRAY_ACTIVITY_HANDLER_ANCHOR)].length;
  PATCHED_ACTIVITY_HANDLER_ANCHOR.lastIndex = 0;
  const patchedHandlers = [...source.matchAll(PATCHED_ACTIVITY_HANDLER_ANCHOR)].length;
  OFFICIAL_BADGE_HANDLER.lastIndex = 0;
  LINUX_ACTIVE_BADGE_HANDLER.lastIndex = 0;
  const currentBadges = [...source.matchAll(OFFICIAL_BADGE_HANDLER)].length;
  const patchedBadges = [...source.matchAll(LINUX_ACTIVE_BADGE_HANDLER)].length;
  if (markerCount === 0 && currentHandlers === 1 && patchedHandlers === 0 &&
      currentBadges === 1 && patchedBadges === 0) return "current";
  if (markerCount === 1 && currentHandlers === 0 && patchedHandlers === 1 &&
      currentBadges === 0 && patchedBadges === 1) return "patched";
  return "drifted";
}

function applyTrayActivityMainPatch(source) {
  const contract = trayActivityMainContract(source);
  if (contract === "patched") {
    recordStrategy("linux-tray-task-activity", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("linux-tray-task-activity", "none");
    console.warn(
      "WARN: Could not find the current Linux tray-activity contracts - skipping tray activity patch",
    );
    return source;
  }

  TRAY_ACTIVITY_HANDLER_ANCHOR.lastIndex = 0;
  const handler = TRAY_ACTIVITY_HANDLER_ANCHOR.exec(source);
  if (handler == null) {
    recordStrategy("linux-tray-task-activity", "none");
    return source;
  }
  const messageAlias = handler[1];
  const patchedHandler = handler[0].replace(
    "this.trayMenuThreads=" + messageAlias + ".trayMenuThreads,this.refreshMenu()",
    "this.trayMenuThreads=" + messageAlias + ".trayMenuThreads,codexLinuxTrayActivityUpdate(this," +
      messageAlias + "),this.refreshMenu()",
  );
  let patched = source.slice(0, handler.index) + patchedHandler +
    source.slice(handler.index + handler[0].length);
  OFFICIAL_BADGE_HANDLER.lastIndex = 0;
  patched = patched.replace(
    OFFICIAL_BADGE_HANDLER,
    (match) => match.replace("this.windowManager.setAppBadgeCount", "process.platform!==`linux`&&this.windowManager.setAppBadgeCount"),
  );
  const runtimeSource =
    `/*${TRAY_ACTIVITY_MARKER}*/` +
    `var codexLinuxTrayActivityStates=new WeakMap;` +
    codexLinuxTrayActivityUpdate.toString();
  patched = runtimeSource + patched;
  try {
    new vm.Script(patched, { filename: "linux-tray-task-activity-main.js" });
  } catch {
    recordStrategy("linux-tray-task-activity", "none");
    console.warn(
      "WARN: Linux tray-activity patch produced invalid JavaScript - skipping tray activity patch",
    );
    return source;
  }
  if (trayActivityMainContract(patched) !== "patched") {
    recordStrategy("linux-tray-task-activity", "none");
    console.warn(
      "WARN: Linux tray-activity contracts changed while patching - skipping tray activity patch",
    );
    return source;
  }
  recordStrategy("linux-tray-task-activity", "upstream");
  return patched;
}

// The count gates are provably inside getNativeTrayMenuItems: the search is
// bounded by the method body, the return must sit directly in the method,
// and the New Chat item must lie inside the returned array. The same bounds
// drive the patched-state check.
function trayCountGates(source, patched) {
  if (typeof source !== "string") return [];
  TRAY_COUNT_ANCHOR.lastIndex = 0;
  const matches = [];

  for (const anchor of source.matchAll(TRAY_COUNT_ANCHOR)) {
    const runningThreadsAlias = anchor[1];
    const open = source.indexOf("{", anchor.index);
    const close = open === -1 ? -1 : findMatchingBrace(source, open);
    if (close === -1) continue;
    const method = source.slice(open, close + 1);
    if (method.includes("trayMenu.usage")) continue;
    const returnBoundary = method.indexOf(TRAY_USAGE_RETURN_BOUNDARY);
    if (returnBoundary === -1) continue;
    const returnItemsIndex = open + returnBoundary + TRAY_USAGE_RETURN_BOUNDARY.length;
    // The return is direct only at method depth 1: a nested callback's
    // return would leave the running-thread alias out of scope.
    const depth = braceDepth(method, returnBoundary);
    if (depth !== 1) continue;
    const arrayEnd = arrayEndAfter(method, returnBoundary + TRAY_USAGE_RETURN_BOUNDARY.length);
    if (arrayEnd === -1) continue;
    const arrayRegion = method.slice(returnBoundary, arrayEnd + 1);
    if (
      !arrayRegion.includes("messageId:\"trayMenu.newChat\"") &&
      !arrayRegion.includes("messageId:`trayMenu.newChat`")
    ) continue;
    const countUse = source.startsWith(
      `codexLinuxTrayActiveCountItem(${runningThreadsAlias}),`,
      returnItemsIndex,
    );
    if (patched !== countUse) continue;
    matches.push({ index: returnItemsIndex, runningThreadsAlias });
  }

  return matches;
}

// Brace depth of method at its `;return[` boundary (method open = depth 0).
function braceDepth(method, boundary) {
  let depth = 0;
  for (let i = 0; i < boundary; i += 1) {
    const c = method[i];
    if (c === "{") depth += 1;
    else if (c === "}") depth -= 1;
  }
  return depth;
}

// Index of the `]` matching the `[` of `return[`, skipping string literals.
// `start` sits just after that `[`, so depth begins at 1.
function arrayEndAfter(method, start) {
  let depth = 1;
  for (let i = start; i < method.length; i += 1) {
    const c = method[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i += 1;
      while (i < method.length && method[i] !== quote) {
        if (method[i] === "\\") i += 1;
        i += 1;
      }
      continue;
    }
    if (c === "[") depth += 1;
    else if (c === "]") {
      depth -= 1;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function trayUsageMainContract(source) {
  const countCurrent = trayCountGates(source, false).length;
  const countPatched = trayCountGates(source, true).length;
  const markerCount = source.split(TRAY_COUNT_MENU_MARKER).length - 1;
  const countItemUses = (source.match(/return\[codexLinuxTrayActiveCountItem\([A-Za-z_$][\w$]*\),/g) ?? []).length;
  if (countCurrent === 1 && countPatched === 0 && markerCount === 0 && countItemUses === 0) return "current";
  if (countCurrent === 0 && countPatched === 1 && markerCount === 1 && countItemUses === 1) return "patched";
  return "drifted";
}

function applyTrayUsageMainPatch(source) {
  const contract = trayUsageMainContract(source);
  if (contract === "patched") {
    recordStrategy("linux-tray-usage-main-process", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("linux-tray-usage-main-process", "none");
    console.warn(
      "WARN: Could not find the current Linux tray-usage main-process contract - skipping tray usage patch",
    );
    return source;
  }

  const [gate] = trayCountGates(source, false);
  const counted = source.slice(0, gate.index) +
    `codexLinuxTrayActiveCountItem(${gate.runningThreadsAlias}),` +
    source.slice(gate.index);
  const patched = `/*${TRAY_COUNT_MENU_MARKER}*/${codexLinuxTrayActiveCountItem.toString()}` + counted;
  if (trayUsageMainContract(patched) !== "patched") {
    recordStrategy("linux-tray-usage-main-process", "none");
    console.warn(
      "WARN: Linux tray-usage main-process contract changed while patching - skipping tray usage patch",
    );
    return source;
  }
  recordStrategy("linux-tray-usage-main-process", "upstream");
  return patched;
}

const descriptors = [
  extractedAppPatch({
    id: "linux-tray-desktop-identity",
    phase: "extracted-app:pre-webview",
    order: 20_950,
    ciPolicy: "optional",
    apply: applyTrayDesktopIdentityPatch,
    status: (result, warnings) => {
      if (result?.matched !== 1) {
        return { status: "skipped-optional", reason: result?.reason ?? warnings[0] ?? null };
      }
      return result.changed === 1 ? "applied" : "already-applied";
    },
  }),
  {
    id: "linux-tray-usage-main-process",
    phase: "main-bundle",
    order: 20_960,
    ciPolicy: "optional",
    apply: applyTrayUsageMainPatch,
  },
  {
    id: "linux-tray-task-activity",
    phase: "main-bundle",
    order: 20_972,
    ciPolicy: "optional",
    apply: applyTrayActivityMainPatch,
  },
];

module.exports = {
  applyTrayDesktopIdentityPatch,
  applyTrayActivityMainPatch,
  applyTrayUsageMainPatch,
  codexLinuxTrayActiveCountItem,
  codexLinuxTrayActivityUpdate,
  descriptors,
  trayDesktopIdentityContract,
  trayActivityMainContract,
  trayUsageMainContract,
};
