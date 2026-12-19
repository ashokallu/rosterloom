"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { recordStrategy } = require("../strategy-telemetry.js");

const COMPUTER_USE_UI_ENV_VAR = "CODEX_LINUX_ENABLE_COMPUTER_USE_UI";
const COMPUTER_USE_UI_SETTINGS_KEY = "codex-linux-computer-use-ui-enabled";
const COMPUTER_USE_CURSOR_HANDLER_MARKER =
  "setRemoteHostedPIPContentComputerUseCursorLocationHandler";
const LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER =
  "codexLinuxRegisterComputerUseCursorHandler";
const LINUX_COMPUTER_USE_DESKTOP_CONTEXT_MARKER =
  "codexLinuxDesktopContextBootstrapPatchV1";

function codexLinuxInstallDesktopContextMarker(runSummary, root = globalThis) {
  const markerId = "codex-linux-desktop-context";
  const markerPrefix = "codex-linux-desktop-context:v1:";
  const markerDescription = "Codex Linux desktop task context v1";
  const threadPickerOpenActionId = "codex-linux-thread-picker-open-action";
  const threadPickerOpenActionName = "Codex Linux open task reference picker v1";
  const threadPickerClearActionId = "codex-linux-thread-picker-clear-action";
  const threadPickerClearActionName = "Codex Linux clear task reference picker v1";
  const threadPickerStatusId = "codex-linux-thread-picker-status";
  const threadPickerStatusPrefix = "codex-linux-thread-picker-status:v1:";
  const runtimeKey = "__codexLinuxDesktopContextMarkerV1";
  const pendingSettingsBindingKey = "__codexLinuxPendingSettingsBindingV1";
  const pendingSettingsPathKey = "__codexLinuxPendingSettingsPathV1";
  const canonicalRouteHeartbeatMs = 5_000;
  const canonicalRouteMaxAgeMs = 15_000;
  const transitionPollMs = 250;
  const transitionTimeoutMs = 15_000;
  const sidebarContainerAttribute = "data-app-action-sidebar-scroll";
  const sidebarContainerSelector = `[${sidebarContainerAttribute}]`;
  const activeSidebarRowSelector =
    "[data-app-action-sidebar-thread-row][data-app-action-sidebar-thread-active=\"true\"][aria-current=\"page\"]";

  if (root[runtimeKey]?.marker != null) return root[runtimeKey];
  const document = root.document;
  const history = root.history;
  if (document == null || history == null || typeof runSummary !== "function") return null;
  const rendererInstance = root.crypto?.randomUUID?.();
  if (typeof rendererInstance !== "string" ||
      typeof root.TextEncoder !== "function" || typeof root.btoa !== "function") return null;
  if (document.getElementById?.(markerId) != null ||
      document.getElementById?.(threadPickerOpenActionId) != null ||
      document.getElementById?.(threadPickerClearActionId) != null ||
      document.getElementById?.(threadPickerStatusId) != null) return null;

  const marker = document.createElement?.("div");
  const parent = document.body || document.documentElement;
  if (marker == null || parent?.appendChild == null) return null;
  marker.id = markerId;
  marker.textContent = "";
  marker.setAttribute("role", "group");
  marker.setAttribute("aria-description", markerDescription);
  Object.assign(marker.style, {
    clipPath: "inset(50%)",
    height: "1px",
    left: "-10000px",
    overflow: "hidden",
    pointerEvents: "none",
    position: "fixed",
    top: "0",
    whiteSpace: "nowrap",
    width: "1px",
  });
  parent.appendChild(marker);

  const runtime = {
    activeRequest: 0,
    canonicalRouteHeartbeat: null,
    generation: 0,
    lastCanonicalRoute: null,
    marker,
    observer: null,
    pollTimer: null,
    rendererInstance,
    threadPickerClearAction: null,
    threadPickerMountedThreadId: null,
    threadPickerMountedRoute: null,
    threadPickerOpenAction: null,
    threadPickerOwnedThreadId: null,
    threadPickerStatus: null,
    transitionDeadlineMs: 0,
  };
  root[runtimeKey] = runtime;
  const now = () => (root.Date ?? Date).now();

  const encode = (value) => {
    const bytes = new root.TextEncoder().encode(JSON.stringify(value));
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return root.btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  };
  const decodeRouteSegment = (value) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) return null;
    try {
      const decoded = decodeURIComponent(value);
      if (decoded.length === 0 || decoded.length > 256 ||
          decoded.includes("/") || decoded.includes("\\") ||
          [...decoded].some((character) => /\p{C}/u.test(character))) return null;
      return decoded;
    } catch {
      return null;
    }
  };
  const canonicalThreadId = (value) =>
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
  const clientThreadId = (value) =>
    typeof value === "string" &&
    value.startsWith("client-new-thread:") &&
    value.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/u.test(value);
  const validHostId = (value) =>
    typeof value === "string" &&
    value.length > 0 && value.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/u.test(value);
  const storedCanonicalRoute = () => {
    try {
      const hasPending = Object.prototype.hasOwnProperty.call(
        root,
        pendingSettingsBindingKey,
      );
      const value = hasPending
        ? root[pendingSettingsBindingKey]
        : history.state?.codexLinuxSettingsBinding;
      if (hasPending) delete root[pendingSettingsBindingKey];
      const expectedKeys = [
        "bindingId",
        "issuedAtMs",
        "sourceKind",
        "sourceThreadId",
        "sourceWebContentsId",
        "targetWebContentsId",
      ];
      if (value == null || typeof value !== "object" || Array.isArray(value) ||
          JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expectedKeys)) return null;
      const kind = value.sourceKind;
      const visibleThreadId = value.sourceThreadId;
      const recordedAtMs = value.issuedAtMs;
      const currentTimeMs = root.Date?.now?.() ?? Date.now();
      const ageMs = currentTimeMs - recordedAtMs;
      if (!Number.isSafeInteger(recordedAtMs) || !Number.isSafeInteger(currentTimeMs) ||
          ageMs < 0 || ageMs > canonicalRouteMaxAgeMs ||
          !canonicalThreadId(value.bindingId) ||
          !Number.isSafeInteger(value.sourceWebContentsId) || value.sourceWebContentsId <= 0 ||
          !Number.isSafeInteger(value.targetWebContentsId) || value.targetWebContentsId <= 0) return null;
      const local = kind === "local-thread" && canonicalThreadId(visibleThreadId);
      const client = kind === "client-local-thread" && clientThreadId(visibleThreadId);
      const remote = (kind === "remote-thread" || kind === "chatgpt-thread") &&
        canonicalThreadId(visibleThreadId);
      if (!local && !client && !remote) return null;
      return {
        kind,
        pathname: typeof value.pathname === "string" ? value.pathname : "",
        token: visibleThreadId,
        visibleThreadId,
      };
    } catch {
      return null;
    }
  };
  const storedSettingsPath = () => {
    try {
      const value = root[pendingSettingsPathKey];
      return typeof value === "string" &&
        (value === "/settings" || value.startsWith("/settings/")) &&
        value.length <= 128 &&
        ![...value].some((character) => /\p{C}/u.test(character))
        ? value
        : null;
    } catch {
      return null;
    }
  };
  const clearCanonicalRoute = () => {
    runtime.lastCanonicalRoute = null;
    if (runtime.canonicalRouteHeartbeat != null) {
      root.clearInterval?.(runtime.canonicalRouteHeartbeat);
      runtime.canonicalRouteHeartbeat = null;
    }
  };
  runtime.lastCanonicalRoute = storedCanonicalRoute();
  const parseActiveSidebarRoute = () => {
    if (typeof document.querySelectorAll !== "function") return null;
    const containers = [...document.querySelectorAll(sidebarContainerSelector)]
      .filter((container) => container?.isConnected !== false);
    if (containers.length !== 1) return null;
    const [container] = containers;
    if (typeof container.querySelectorAll !== "function") return null;
    const rows = [...container.querySelectorAll(activeSidebarRowSelector)]
      .filter((row) => row?.isConnected !== false);
    if (rows.length !== 1) return null;
    const [row] = rows;
    if (row.closest?.(sidebarContainerSelector) !== container ||
        row.getAttribute?.("data-app-action-sidebar-thread-row") !== "" ||
        row.getAttribute?.("data-app-action-sidebar-thread-active") !== "true" ||
        row.getAttribute?.("aria-current") !== "page") return null;
    const kind = row.getAttribute("data-app-action-sidebar-thread-kind");
    const hostId = row.getAttribute("data-app-action-sidebar-thread-host-id");
    const key = row.getAttribute("data-app-action-sidebar-thread-id");
    if (kind === "local" && validHostId(hostId) && key?.startsWith("local:")) {
      const token = key.slice("local:".length);
      if (!canonicalThreadId(token) && !clientThreadId(token)) return null;
      return {
        kind: clientThreadId(token) ? "client-local-thread" : "local-thread",
        pathname: "/",
        token,
        visibleThreadId: token,
      };
    }
    if (kind === "remote" && hostId === "" && key?.startsWith("remote:")) {
      const token = key.slice("remote:".length);
      if (!canonicalThreadId(token)) return null;
      return {
        kind: "remote-thread",
        pathname: "/",
        token,
        visibleThreadId: token,
      };
    }
    return null;
  };
  const rememberCanonicalRoute = (route) => {
    if (route?.kind === "local-thread" || route?.kind === "client-local-thread" ||
        route?.kind === "remote-thread" || route?.kind === "chatgpt-thread") {
      runtime.lastCanonicalRoute = { ...route };
      if (runtime.canonicalRouteHeartbeat == null && typeof root.setInterval === "function") {
        runtime.canonicalRouteHeartbeat = root.setInterval(
          scheduleRefresh,
          canonicalRouteHeartbeatMs,
        );
      }
    }
    return route;
  };
  const parseDomRoute = () => {
    const pathname = root.location?.pathname;
    if (typeof pathname !== "string") return null;
    const carriedSettingsPath = storedSettingsPath();
    if (pathname === "/index.html" && carriedSettingsPath != null) {
      const active = parseActiveSidebarRoute();
      if (active != null) {
        delete root[pendingSettingsBindingKey];
        delete root[pendingSettingsPathKey];
        return rememberCanonicalRoute(active);
      }
      const carried = storedCanonicalRoute();
      if (carried != null) rememberCanonicalRoute(carried);
      const source = runtime.lastCanonicalRoute;
      return source == null
        ? {
            kind: "other",
            pathname: carriedSettingsPath,
            token: carriedSettingsPath,
            visibleThreadId: null,
          }
        : {
            kind: "task-settings",
            pathname: carriedSettingsPath,
            token: carriedSettingsPath,
            visibleThreadId: source.visibleThreadId,
          };
    }
    if (pathname === "/") {
      const active = parseActiveSidebarRoute();
      if (active != null) return rememberCanonicalRoute(active);
      if (runtime.lastCanonicalRoute != null && now() < runtime.transitionDeadlineMs) {
        return {
          kind: "transition-pending",
          pathname,
          token: "transition-pending",
          visibleThreadId: null,
        };
      }
      clearCanonicalRoute();
      return { kind: "home", pathname, token: "home", visibleThreadId: null };
    }
    if (pathname === "/hotkey-window" || pathname === "/projects") {
      clearCanonicalRoute();
      return { kind: "home", pathname, token: "home", visibleThreadId: null };
    }
    if (pathname === "/hotkey-window/new-thread" || pathname === "/extension/panel/new") {
      clearCanonicalRoute();
      return {
        kind: "new-thread-panel",
        pathname,
        token: "new-thread-panel",
        visibleThreadId: null,
      };
    }
    if (pathname === "/settings" || pathname.startsWith("/settings/")) {
      const carried = storedCanonicalRoute();
      if (carried != null) rememberCanonicalRoute(carried);
      const active = parseActiveSidebarRoute();
      if (active != null) rememberCanonicalRoute(active);
      const source = active ?? runtime.lastCanonicalRoute;
      return source == null
        ? { kind: "other", pathname, token: pathname, visibleThreadId: null }
        : {
            kind: "task-settings",
            pathname,
            token: pathname,
            visibleThreadId: source.visibleThreadId,
          };
    }
    const patterns = [
      [/^\/local\/([^/]+)$/u, "local-thread"],
      [/^\/hotkey-window\/thread\/([^/]+)$/u, "local-thread"],
      [/^\/work\/conversation\/([^/]+)$/u, "chatgpt-thread"],
      [/^\/remote\/([^/]+)$/u, "remote-thread"],
      [/^\/hotkey-window\/remote\/([^/]+)$/u, "remote-thread"],
    ];
    for (const [pattern, canonicalKind] of patterns) {
      const match = pathname.match(pattern);
      if (match == null) continue;
      const token = decodeRouteSegment(match[1]);
      if (token == null) return null;
      const kind = canonicalKind === "local-thread" && token.startsWith("client-new-thread:")
        ? "client-local-thread"
        : canonicalKind;
      return rememberCanonicalRoute({ kind, pathname, token, visibleThreadId: token });
    }
    return null;
  };
  const composerText = (composer) =>
    String(composer?.textContent ?? "").replaceAll("\u200b", "");
  const currentComposer = () => {
    if (typeof document.querySelectorAll !== "function") return null;
    const candidates = [...document.querySelectorAll(
      'div.ProseMirror[contenteditable="true"][role="textbox"]',
    )].filter((candidate) =>
      candidate?.isConnected !== false &&
      candidate.getAttribute?.("aria-disabled") !== "true" &&
      (typeof candidate.getClientRects !== "function" || candidate.getClientRects().length > 0));
    return candidates.length === 1 ? candidates[0] : null;
  };
  const replaceComposerText = (composer, text) => {
    try {
      composer.focus?.({ preventScroll: true });
      const selection = root.getSelection?.();
      const range = document.createRange?.();
      if (selection == null || range == null || typeof document.execCommand !== "function") {
        return false;
      }
      range.selectNodeContents(composer);
      selection.removeAllRanges();
      selection.addRange(range);
      const accepted = text === ""
        ? document.execCommand("delete", false)
        : document.execCommand("insertText", false, text);
      selection.removeAllRanges();
      return accepted === true && composerText(composer) === text;
    } catch {
      return false;
    }
  };
  const writeThreadPickerStatus = ({ state, requestId, route, operation, errorCode = null }) => {
    runtime.threadPickerStatus?.setAttribute?.(
      "aria-label",
      threadPickerStatusPrefix + encode({
        schema_version: 1,
        state,
        request_id: requestId,
        visible_thread_id: route?.visibleThreadId ?? null,
        operation,
        error_code: errorCode,
      }),
    );
  };
  const removeThreadPickerBridge = () => {
    for (const element of [
      runtime.threadPickerOpenAction,
      runtime.threadPickerClearAction,
      runtime.threadPickerStatus,
    ]) {
      try {
        if (typeof element?.remove === "function") element.remove();
        else element?.parentNode?.removeChild?.(element);
      } catch {
        // Best-effort removal only; the exact accessibility transaction still
        // rejects duplicate or stale actions.
      }
    }
    runtime.threadPickerOpenAction = null;
    runtime.threadPickerClearAction = null;
    runtime.threadPickerStatus = null;
    runtime.threadPickerMountedThreadId = null;
    runtime.threadPickerMountedRoute = null;
    runtime.threadPickerOwnedThreadId = null;
  };
  const processThreadPickerOperation = (operation) => {
    const requestId = root.crypto?.randomUUID?.();
    const domRoute = parseDomRoute();
    const mountedRoute = runtime.threadPickerMountedRoute;
    const route = domRoute ?? (
      mountedRoute?.generation === runtime.generation &&
      mountedRoute.visibleThreadId === runtime.threadPickerMountedThreadId &&
      runtime.threadPickerOpenAction?.isConnected !== false &&
      runtime.threadPickerClearAction?.isConnected !== false &&
      runtime.threadPickerStatus?.isConnected !== false
        ? mountedRoute
        : null
    );
    const supportedRoute = route?.kind === "local-thread" ||
      route?.kind === "remote-thread" || route?.kind === "chatgpt-thread";
    const reject = (errorCode) => writeThreadPickerStatus({
      state: "rejected",
      requestId: canonicalThreadId(requestId) ? requestId : null,
      route,
      operation,
      errorCode,
    });
    if (!canonicalThreadId(requestId)) {
      reject("request_id_unavailable");
      return;
    }
    if (!supportedRoute || route.visibleThreadId !== runtime.threadPickerMountedThreadId) {
      reject("thread_mismatch");
      return;
    }
    if (document.hasFocus?.() === false) {
      reject("document_not_focused");
      return;
    }
    const composer = currentComposer();
    if (composer == null) {
      reject("composer_ambiguous");
      return;
    }
    const currentText = composerText(composer);
    if (operation === "open-thread-picker" && currentText !== "") {
      reject("composer_not_empty");
      return;
    }
    if (operation === "clear-owned-trigger" &&
        (runtime.threadPickerOwnedThreadId !== route.visibleThreadId || currentText !== "@")) {
      reject("draft_not_owned");
      return;
    }
    const nextText = operation === "open-thread-picker" ? "@" : "";
    if (!replaceComposerText(composer, nextText)) {
      reject("mutation_rejected");
      return;
    }
    runtime.threadPickerOwnedThreadId = nextText === "@" ? route.visibleThreadId : null;
    writeThreadPickerStatus({
      state: "applied",
      requestId,
      route,
      operation,
    });
  };
  const installThreadPickerBridge = (route) => {
    const openAction = document.createElement?.("button");
    const clearAction = document.createElement?.("button");
    const status = document.createElement?.("div");
    if (openAction == null || clearAction == null || status == null ||
        typeof openAction.addEventListener !== "function" ||
        typeof clearAction.addEventListener !== "function") return;
    const actionStyle = {
      height: "1px",
      left: "0",
      opacity: "0.001",
      overflow: "hidden",
      pointerEvents: "none",
      position: "fixed",
      top: "0",
      width: "1px",
      zIndex: "0",
    };
    for (const [element, id, name, operation] of [
      [openAction, threadPickerOpenActionId, threadPickerOpenActionName, "open-thread-picker"],
      [clearAction, threadPickerClearActionId, threadPickerClearActionName, "clear-owned-trigger"],
    ]) {
      element.id = id;
      element.type = "button";
      element.tabIndex = -1;
      element.textContent = "";
      element.setAttribute("aria-label", name);
      element.setAttribute("data-codex-linux-thread-picker-operation", operation);
      Object.assign(element.style, actionStyle);
      element.addEventListener("click", (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        processThreadPickerOperation(operation);
      });
    }
    status.id = threadPickerStatusId;
    status.textContent = "";
    status.setAttribute("role", "group");
    Object.assign(status.style, actionStyle);
    parent.appendChild(openAction);
    parent.appendChild(clearAction);
    parent.appendChild(status);
    runtime.threadPickerOpenAction = openAction;
    runtime.threadPickerClearAction = clearAction;
    runtime.threadPickerStatus = status;
    runtime.threadPickerMountedThreadId = route.visibleThreadId;
    runtime.threadPickerMountedRoute = {
      generation: runtime.generation,
      kind: route.kind,
      visibleThreadId: route.visibleThreadId,
    };
    writeThreadPickerStatus({
      state: "idle",
      requestId: null,
      route,
      operation: null,
    });
  };
  const syncThreadPickerBridge = (route, threadId) => {
    const supportedRoute = route?.kind === "local-thread" ||
      route?.kind === "remote-thread" || route?.kind === "chatgpt-thread";
    if (!supportedRoute || !canonicalThreadId(threadId) || currentComposer() == null) {
      removeThreadPickerBridge();
      return;
    }
    const mounted = runtime.threadPickerMountedThreadId === threadId &&
      runtime.threadPickerOpenAction?.isConnected !== false &&
      runtime.threadPickerClearAction?.isConnected !== false &&
      runtime.threadPickerStatus?.isConnected !== false;
    if (mounted) return;
    removeThreadPickerBridge();
    installThreadPickerBridge({ ...route, visibleThreadId: threadId });
  };
  const routeToken = (route, thread) => {
    if (route?.kind === "client-local-thread") {
      const token = String(route.pathname ?? "").split("/").filter(Boolean).at(-1);
      if (token != null) {
        try {
          return decodeURIComponent(token);
        } catch {
          return token;
        }
      }
    }
    if (typeof thread?.id === "string" && thread.id.length > 0) return thread.id;
    if (route?.kind === "home" || route?.kind === "new-thread-panel") return route.kind;
    return typeof route?.kind === "string" ? route.kind : "other";
  };
  const visibleThreadId = (route, thread, token) => {
    if (route?.kind === "client-local-thread") return token;
    return typeof thread?.id === "string" && thread.id.length > 0 ? thread.id : null;
  };
  const clearPoll = () => {
    if (runtime.pollTimer == null) return;
    root.clearTimeout(runtime.pollTimer);
    runtime.pollTimer = null;
  };
  const scheduleBoundedRefresh = () => {
    clearPoll();
    if (now() < runtime.transitionDeadlineMs) {
      runtime.pollTimer = root.setTimeout(refresh, transitionPollMs);
    }
  };
  const writePending = () => {
    marker.setAttribute("data-codex-linux-renderer-instance", rendererInstance);
    marker.setAttribute("data-codex-linux-generation", String(runtime.generation));
    marker.setAttribute(
      "aria-label",
      `${markerPrefix}pending:${rendererInstance}:${runtime.generation}`,
    );
  };
  const invalidate = () => {
    runtime.generation += 1;
    runtime.activeRequest += 1;
    removeThreadPickerBridge();
    runtime.transitionDeadlineMs = now() + transitionTimeoutMs;
    clearPoll();
    writePending();
  };
  const isProvisional = (route, threadId) =>
    route?.kind === "new-thread-panel" ||
    (route?.kind === "other" &&
      (route.pathname === "/settings" || route.pathname?.startsWith("/settings/"))) ||
    (route?.kind === "client-local-thread" &&
      typeof threadId === "string" &&
      threadId.startsWith("client-new-thread:"));

  let refresh;
  const scheduleRefresh = () => {
    const enqueue = root.queueMicrotask ?? ((callback) => Promise.resolve().then(callback));
    enqueue(() => refresh());
  };
  refresh = async () => {
    const request = ++runtime.activeRequest;
    try {
      const domRoute = parseDomRoute();
      if (domRoute?.kind === "transition-pending") {
        writePending();
        scheduleBoundedRefresh();
        return;
      }
      const summary = domRoute == null
        ? await runSummary({ type: "app.get_summary" })
        : null;
      if (request !== runtime.activeRequest) return;
      const windowSummary = summary?.window ?? null;
      const route = domRoute ?? windowSummary?.route ?? null;
      if (route == null || (domRoute == null && windowSummary == null)) {
        writePending();
        scheduleBoundedRefresh();
        return;
      }
      const thread = domRoute == null ? windowSummary?.thread ?? null : null;
      const token = domRoute?.token ?? routeToken(route, thread);
      const threadId = domRoute?.visibleThreadId ?? visibleThreadId(route, thread, token);
      marker.setAttribute("data-codex-linux-renderer-instance", rendererInstance);
      marker.setAttribute("data-codex-linux-generation", String(runtime.generation));
      marker.setAttribute(
        "aria-label",
        markerPrefix + encode({
          schema_version: 1,
          renderer_instance: rendererInstance,
          generation: runtime.generation,
          state: "ready",
          route_kind: typeof route?.kind === "string" ? route.kind : "other",
          route_token: token,
          visible_thread_id: threadId,
        }),
      );
      syncThreadPickerBridge(route, threadId);
      clearPoll();
      if (isProvisional(route, threadId)) scheduleBoundedRefresh();
    } catch {
      if (request === runtime.activeRequest) {
        writePending();
        scheduleBoundedRefresh();
      }
    }
  };

  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    if (typeof original !== "function") continue;
    history[method] = function codexLinuxDesktopContextNavigation(...args) {
      invalidate();
      try {
        return Reflect.apply(original, this, args);
      } finally {
        scheduleRefresh();
      }
    };
  }
  for (const eventName of ["popstate", "hashchange"]) {
    root.addEventListener?.(eventName, () => {
      invalidate();
      scheduleRefresh();
    });
  }
  root.addEventListener?.("focus", scheduleRefresh);

  const elementIsWithinSidebarIdentity = (element) => {
    if (element?.nodeType !== 1) return false;
    if (element.matches?.(sidebarContainerSelector) ||
        element.matches?.(activeSidebarRowSelector)) return true;
    return element.closest?.(sidebarContainerSelector) != null;
  };
  const elementTouchesSidebarIdentity = (element) => {
    if (element?.nodeType !== 1) return false;
    if (elementIsWithinSidebarIdentity(element)) return true;
    return element.querySelector?.(sidebarContainerSelector) != null ||
      element.querySelector?.(activeSidebarRowSelector) != null;
  };
  // The sidebar re-renders unrelated nodes (loading placeholders, separators)
  // dozens of times per second. Refresh when the active row or a sidebar
  // container changes, since route resolution requires exactly one container.
  const mutationsTouchSidebarIdentity = (mutations) => mutations.some((mutation) => {
    if (mutation.type === "attributes") {
      if (mutation.oldValue === mutation.target.getAttribute(mutation.attributeName)) return false;
      return mutation.attributeName === sidebarContainerAttribute ||
        elementTouchesSidebarIdentity(mutation.target);
    }
    if (mutation.type !== "childList") return false;
    return [...mutation.addedNodes, ...mutation.removedNodes].some((node) =>
      node?.nodeType === 1 &&
      (node.matches?.(sidebarContainerSelector) ||
        node.matches?.(activeSidebarRowSelector) ||
        node.querySelector?.(sidebarContainerSelector) != null ||
        node.querySelector?.(activeSidebarRowSelector) != null));
  });
  if (typeof root.MutationObserver === "function" && document.documentElement != null) {
    const observer = new root.MutationObserver((mutations) => {
      if (!mutationsTouchSidebarIdentity(mutations)) return;
      invalidate();
      scheduleRefresh();
    });
    observer.observe(document.documentElement, {
      attributeFilter: [
        "aria-current",
        sidebarContainerAttribute,
        "data-app-action-sidebar-thread-active",
        "data-app-action-sidebar-thread-host-id",
        "data-app-action-sidebar-thread-id",
        "data-app-action-sidebar-thread-kind",
        "data-app-action-sidebar-thread-row",
      ],
      attributeOldValue: true,
      attributes: true,
      childList: true,
      subtree: true,
    });
    runtime.observer = observer;
  }

  root.addEventListener?.("pagehide", () => {
    runtime.observer?.disconnect?.();
    if (runtime.canonicalRouteHeartbeat != null) {
      root.clearInterval?.(runtime.canonicalRouteHeartbeat);
      runtime.canonicalRouteHeartbeat = null;
    }
    removeThreadPickerBridge();
  }, { once: true });

  const start = () => {
    runtime.generation += 1;
    runtime.transitionDeadlineMs = now() + transitionTimeoutMs;
    writePending();
    scheduleRefresh();
  };
  if (document.readyState === "loading") {
    document.addEventListener?.("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
  return runtime;
}

function findComputerUseAppSummaryContract(source) {
  const pattern = /function ([A-Za-z_$][\w$]*)\(e,\{sourceHostId:([A-Za-z_$][\w$]*),sourceThreadId:([A-Za-z_$][\w$]*)\}=\{\}\)\{let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*(?:\.appServices)?)\.appActions;if\((?:\4==null|null==\4)\)throw Error\([`"]App actions are unavailable in this host[`"]\);return \4\.runInPrimaryWindow\(\{action:e,sourceHostId:\2,sourceThreadId:\3\}\)\}/gu;
  return [...source.matchAll(pattern)];
}

function findComputerUseAppSummaryExport(source) {
  // Rspack now exports the same app-action function inline. Bind the export
  // to its module's imported app services before introducing a local name.
  // Official 26.1215+ imports a second error-helper module and throws via
  // `<errors>.<fn>("actionsUnavailable")`.
  const pattern = /(?<header>(?:^|[,{])(?:"[^"]+"|[\w$]+)(?::\(?function)?\((?<module>[\w$]+),(?<exports>[\w$]+),(?<require>[\w$]+)\)\{var (?<v1>[\w$]+)=\k<require>\("[^"]+"\)(?:,(?<v2>[\w$]+)=\k<require>\("[^"]+"\))?;)(?<registration>\k<require>\.d\(\k<exports>,\{\},\{[\w$]+:)(?<fn>function\((?<action>[\w$]+),\{sourceHostId:(?<host>[\w$]+),sourceThreadId:(?<thread>[\w$]+)\}=\{\}\)\{let (?<apps>[\w$]+)=(?:\k<v1>|\k<v2>)\.appServices\.appActions;if\(null==\k<apps>\)throw (?:Error\("App actions are unavailable in this host"\)|(?:\k<v1>|\k<v2>)\.[\w$]+\("actionsUnavailable"\));return \k<apps>\.runInPrimaryWindow\(\{action:\k<action>,sourceHostId:\k<host>,sourceThreadId:\k<thread>\}\)\})/gu;
  return [...source.matchAll(pattern)];
}

function matchesLinuxComputerUseDesktopContextContract(currentSource) {
  return currentSource.includes(LINUX_COMPUTER_USE_DESKTOP_CONTEXT_MARKER) ||
    findComputerUseAppSummaryContract(currentSource).length +
      findComputerUseAppSummaryExport(currentSource).length === 1;
}

function applyLinuxComputerUseDesktopContextMarkerPatch(currentSource) {
  const markerCount = currentSource.split(LINUX_COMPUTER_USE_DESKTOP_CONTEXT_MARKER).length - 1;
  if (markerCount === 1) {
    recordStrategy("desktop-context-marker", "already-applied");
    return currentSource;
  }
  if (markerCount > 1) {
    console.warn(
      `WARN: Found ${markerCount} desktop-context marker patches - skipping Linux Computer Use desktop-context patch`,
    );
    recordStrategy("desktop-context-marker", "none");
    return currentSource;
  }
  const matches = findComputerUseAppSummaryContract(currentSource);
  const exports = findComputerUseAppSummaryExport(currentSource);
  const count = matches.length + exports.length;
  if (count !== 1) {
    console.warn(
      count === 0
        ? "WARN: Could not find the app-summary contract - skipping Linux Computer Use desktop-context patch"
        : `WARN: Found ${count} app-summary contracts - skipping Linux Computer Use desktop-context patch`,
    );
    recordStrategy("desktop-context-marker", "none");
    return currentSource;
  }
  const match = matches[0] ?? exports[0];
  const runSummaryName = matches.length === 1 ? match[1] : "codexLinuxRunAppSummary";
  if (exports.length === 1 && currentSource.includes(runSummaryName)) {
    recordStrategy("desktop-context-marker", "none");
    return currentSource;
  }
  const insertion =
    `/*${LINUX_COMPUTER_USE_DESKTOP_CONTEXT_MARKER}*/` +
    `(${codexLinuxInstallDesktopContextMarker.toString()})(${runSummaryName},globalThis);`;
  let patched;
  if (matches.length === 1) {
    const insertAt = match.index + match[0].length;
    patched = currentSource.slice(0, insertAt) + insertion + currentSource.slice(insertAt);
  } else {
    const insertAt = match.index + match.groups.header.length;
    const functionAt = insertAt + match.groups.registration.length;
    const declaration = match.groups.fn.replace("function(", `function ${runSummaryName}(`);
    patched = currentSource.slice(0, insertAt) + declaration + insertion +
      currentSource.slice(insertAt, functionAt) + runSummaryName +
      currentSource.slice(functionAt + match.groups.fn.length);
  }
  if (patched.split(LINUX_COMPUTER_USE_DESKTOP_CONTEXT_MARKER).length - 1 !== 1) {
    recordStrategy("desktop-context-marker", "none");
    return currentSource;
  }
  recordStrategy("desktop-context-marker", "upstream");
  return patched;
}

function linuxComputerUseCursorBridgeRuntimeSource() {
  return [
    "function codexLinuxComputerUseCursorComponent(e){return typeof e==`string`&&e!==`.`&&e!==`..`&&/^[A-Za-z0-9._-]+$/.test(e)}function codexLinuxComputerUseCursorSocketPath(){let e=process.env.XDG_RUNTIME_DIR?.trim();if(!e)return null;let t=require(`node:path`);if(!t.isAbsolute(e))return null;let n=(process.env.CODEX_LINUX_APP_ID||process.env.CODEX_APP_ID||`codex-desktop`).trim();codexLinuxComputerUseCursorComponent(n)||(n=`codex-desktop`);let r=process.env.CODEX_LINUX_INSTANCE_ID?.trim()||``;if(r&&!codexLinuxComputerUseCursorComponent(r))return null;let i=r?t.join(e,n,`instances`,r,`computer-use-cursor.sock`):t.join(e,n,`computer-use-cursor.sock`);return Buffer.byteLength(i,`utf8`)<=100?i:null}",
    "function codexLinuxRegisterComputerUseCursorHandler(e){let t=codexLinuxRegisterComputerUseCursorHandler;t.handler=e;if(t.server!=null)return!0;let n=codexLinuxComputerUseCursorSocketPath();if(n==null)return!1;try{let r=require(`node:path`),i=require(`node:fs`),a=require(`node:net`),o=require(`electron`),s=r.dirname(n),l=typeof process.getuid==`function`?process.getuid():null,u=i.lstatSync(process.env.XDG_RUNTIME_DIR.trim());if(!u.isDirectory()||u.isSymbolicLink()||l!=null&&u.uid!==l||(u.mode&63)!==0)return!1;i.mkdirSync(s,{recursive:!0,mode:448});let c=i.lstatSync(s);if(!c.isDirectory()||c.isSymbolicLink()||l!=null&&c.uid!==l)return!1;i.chmodSync(s,448);if(i.existsSync(n)){let e=i.lstatSync(n);if(!(e.isSocket()||e.isSymbolicLink())||l!=null&&e.uid!==l)return!1;i.unlinkSync(n)}let d=()=>{let e=t.socketIdentity;t.socketIdentity=null;if(e==null)return;try{let r=i.lstatSync(n);r.dev===e.dev&&r.ino===e.ino&&r.isSocket()&&i.unlinkSync(n)}catch{}},p=()=>{t.timer!=null&&(clearTimeout(t.timer),t.timer=null);let e=t.server;t.server=null;try{e?.close()}catch{}d()},m=()=>{try{let e=t.handler;if(typeof e!=`function`)return;let n=o.screen.getCursorScreenPoint();e({isActive:!0,x:n.x,y:n.y}),t.timer!=null&&clearTimeout(t.timer),t.timer=setTimeout(()=>{try{let e=t.handler;typeof e==`function`&&e({isActive:!1,x:n.x,y:n.y})}catch{}finally{t.timer=null}},900),t.timer.unref?.()}catch{}},f=a.createServer(e=>{let t=``,n=!1;e.setEncoding(`utf8`),e.setTimeout(250,()=>e.destroy()),e.on(`error`,()=>{}),e.on(`data`,r=>{if(n)return;t+=r;if(t.length>64){n=!0,e.destroy();return}if(t.includes(`\n`)){n=!0,t.trim()===`pointer`&&m(),e.end()}})});return t.server=f,f.on(`error`,()=>{t.server===f&&(t.server=null),d()}),f.listen(n,()=>{try{i.chmodSync(n,384);let e=i.lstatSync(n);if(!e.isSocket()||l!=null&&e.uid!==l)throw Error(`unsafe cursor socket`);t.socketIdentity={dev:e.dev,ino:e.ino},f.unref()}catch{p()}}),t.cleanupRegistered||(t.cleanupRegistered=!0,o.app.once(`before-quit`,p)),!0}catch{return t.server=null,!1}}",
  ].join("");
}

// The rspack main process inlines the macOS cursor-location registration as an
// anonymous function inside the avatar overlay constructor. Since 26.1201 that
// function delegates the platform check and addon load to one shared helper,
// `function lg({addon:e,…,platform:r=process.platform,…},i){if("darwin"!==r)return!1;…}`,
// as `function(e,t={}){lg(t,t=>t.<marker>(e))}`. Function declarations cannot
// be inserted there, so the bridge runtime is prepended to the CommonJS chunk
// and the registration gains a Linux branch ahead of the darwin-only helper.
const COMPUTER_USE_CURSOR_REGISTRATION_PATTERN = new RegExp(
  String.raw`function(?: [\w$]+)?\((?<handler>[\w$]+),(?<options>[\w$]+)=\{\}\)\{` +
    String.raw`(?<linux>if\("linux"===\(\k<options>\.platform\?\?process\.platform\)\)return ${LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER}\(\k<handler>\);)?` +
    String.raw`(?<body>(?:return )?(?<helper>[\w$]+)\(\k<options>,(?<addon>[\w$]+)=>\k<addon>\.${COMPUTER_USE_CURSOR_HANDLER_MARKER}\(\k<handler>\)\))\}`,
  "g",
);
const COMPUTER_USE_CURSOR_DIRECT_PATTERN = new RegExp(
  String.raw`(?<![:\w$])(?<helper>[\w$]+)\((?<addon>[\w$]+)=>\k<addon>\.${COMPUTER_USE_CURSOR_HANDLER_MARKER}\((?<handler>[\w$]+)\)\)`,
  "g",
);
const COMPUTER_USE_CURSOR_DIRECT_PATCHED_PATTERN = new RegExp(
  String.raw`\("linux"===process\.platform\?${LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER}\((?<handler>[\w$]+)\):` +
    String.raw`(?<helper>[\w$]+)\((?<addon>[\w$]+)=>\k<addon>\.${COMPUTER_USE_CURSOR_HANDLER_MARKER}\(\k<handler>\)\)\)`,
  "g",
);

function darwinAddonHelperPattern(helper) {
  const name = helper.replace(/\$/g, "\\$");
  return new RegExp(
    String.raw`function ${name}\(\{(?:addon:[\w$]+,)?(?:electronAppPath:[\w$]+,)?platform:(?<platform>[\w$]+)=process\.platform(?:,resourcesPath:[\w$]+=process\.resourcesPath)?\}(?:=\{\})?,[\w$]+\)\{if\("darwin"!==\k<platform>\)return!1;try\{`,
    "g",
  );
}

function callbackDarwinAddonHelperPattern(helper) {
  const name = helper.replace(/\$/g, "\\$");
  return new RegExp(
    String.raw`function ${name}\([\w$]+,\{addon:[\w$]+,electronAppPath:[\w$]+,platform:(?<platform>[\w$]+)=process\.platform,resourcesPath:[\w$]+=process\.resourcesPath\}=\{\}\)\{if\("darwin"!==\k<platform>\)return!1;try\{`,
    "g",
  );
}

function countOccurrences(source, needle) {
  return source.split(needle).length - 1;
}

function applyLinuxComputerUseAvatarCursorBridgePatch(currentSource) {
  const skip = (reason) => {
    console.warn(`WARN: ${reason} - skipping Linux avatar cursor bridge patch`);
    recordStrategy("avatar-cursor", "none");
    return currentSource;
  };
  const markerCount = countOccurrences(currentSource, COMPUTER_USE_CURSOR_HANDLER_MARKER);
  if (markerCount === 0) {
    return skip("Could not find the Computer Use cursor handler marker");
  }
  const registrations = [...currentSource.matchAll(COMPUTER_USE_CURSOR_REGISTRATION_PATTERN)];
  const direct = [...currentSource.matchAll(COMPUTER_USE_CURSOR_DIRECT_PATTERN)];
  const directPatched = [...currentSource.matchAll(COMPUTER_USE_CURSOR_DIRECT_PATCHED_PATTERN)];
  const runtime = linuxComputerUseCursorBridgeRuntimeSource();
  const runtimeCount = countOccurrences(currentSource, runtime);
  const bridgeCount = countOccurrences(currentSource, LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER);
  if (registrations.length === 0 && direct.length + directPatched.length === 1) {
    const registration = direct[0] ?? directPatched[0];
    if ([...currentSource.matchAll(callbackDarwinAddonHelperPattern(registration.groups.helper))].length !== 1) {
      return skip("Could not identify the callback-style darwin-only Computer Use addon helper");
    }
    if (directPatched.length === 1) {
      if (runtimeCount === 1 && bridgeCount === countOccurrences(runtime, LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER) + 1) {
        recordStrategy("avatar-cursor", "already-applied");
        return currentSource;
      }
      return skip("Computer Use cursor bridge is partially applied");
    }
    if (runtimeCount !== 0 || bridgeCount !== 0) return skip("Computer Use cursor bridge is partially applied");
    const replacement = `("linux"===process.platform?${LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER}(${registration.groups.handler}):${registration[0]})`;
    recordStrategy("avatar-cursor", "upstream");
    return runtime + currentSource.slice(0, registration.index) + replacement +
      currentSource.slice(registration.index + registration[0].length);
  }
  if (markerCount !== 1 || registrations.length !== 1) {
    return skip("Could not identify the Computer Use cursor registration function");
  }

  const [registration] = registrations;
  if ([...currentSource.matchAll(darwinAddonHelperPattern(registration.groups.helper))].length !== 1) {
    return skip("Could not identify the darwin-only Computer Use addon helper");
  }

  if (registration.groups.linux != null) {
    // Runtime: two declarations plus three self references; guard: one call.
    if (runtimeCount === 1 && bridgeCount === countOccurrences(runtime, LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER) + 1) {
      recordStrategy("avatar-cursor", "already-applied");
      return currentSource;
    }
    return skip("Computer Use cursor bridge is partially applied");
  }
  if (runtimeCount !== 0 || bridgeCount !== 0) {
    return skip("Computer Use cursor bridge is partially applied");
  }

  const { handler, options, body } = registration.groups;
  const bodyIndex = registration.index + registration[0].length - 1 - body.length;
  const patched = currentSource.slice(0, bodyIndex) +
    `if("linux"===(${options}.platform??process.platform))return ${LINUX_COMPUTER_USE_CURSOR_BRIDGE_MARKER}(${handler});` +
    currentSource.slice(bodyIndex);
  // Chunk files are CommonJS modules; top-level declarations are visible to
  // every module factory in the chunk and may use Node's require directly.
  recordStrategy("avatar-cursor", "upstream");
  return runtime + patched;
}

// Computer Use has two postures: the bundled plugin gate is default-on Linux
// platform glue; the visible UI gates remain opt-in because they bypass rollout
// checks in upstream webview code.
function isComputerUseUiEnabled(env = process.env) {
  if (env[COMPUTER_USE_UI_ENV_VAR] === "1") {
    return true;
  }
  return readComputerUseUiSettingsFlag(env);
}

function readComputerUseUiSettingsFlag(env) {
  const settingsPath = computerUseUiSettingsPath(env);
  if (settingsPath == null) {
    return false;
  }
  try {
    if (!fs.existsSync(settingsPath)) {
      return false;
    }
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    return parsed[COMPUTER_USE_UI_SETTINGS_KEY] === true;
  } catch {
    return false;
  }
}

function computerUseUiSettingsPath(env) {
  const override = env.CODEX_LINUX_SETTINGS_FILE;
  if (typeof override === "string" && override.length > 0) {
    return override;
  }
  const xdgConfig = env.XDG_CONFIG_HOME;
  const home = env.HOME;
  const configHome = (xdgConfig && xdgConfig.length > 0)
    ? xdgConfig
    : home
      ? path.join(home, ".config")
      : null;
  if (configHome == null) {
    return null;
  }
  const appId = computerUseUiSettingsAppId(env);
  return path.join(configHome, appId, "settings.json");
}

function computerUseUiSettingsAppId(env) {
  const appId = env.CODEX_LINUX_APP_ID || env.CODEX_APP_ID || "codex-desktop";
  return /^[A-Za-z0-9._-]+$/.test(appId) ? appId : "codex-desktop";
}

// Lookback/lookahead windows used when searching for the nearest minified
// identifier or surrounding context around a regex anchor in the bundle.
// Sized empirically to the typical distance between a feature's anchor and
// the helper aliases it depends on.
const TRAY_GUARD_LOOKAHEAD = 1200;
const CLOSE_GATE_PREFIX_LOOKBACK = 8000;
const HANDLER_PREFIX_LOOKBACK = 12000;
const DIRECT_HANDLER_PROXIMITY = 1200;

const linuxSettingsKeys = {
  promptWindow: "codex-linux-prompt-window-enabled",
  systemTray: "codex-linux-system-tray-enabled",
  warmStart: "codex-linux-warm-start-enabled",
};

function applyLinuxComputerUseFeaturePatch(currentSource) {
  const identifier = "[A-Za-z_$][\\w$]*";
  const windowsOverride = (platformVar, envVar, featuresVar, featuresRef) =>
    `"win32"===${platformVar}&&"1"===${envVar}\\.CODEX_ELECTRON_ENABLE_WINDOWS_COMPUTER_USE\\?` +
    `\\{\\.\\.\\.${featuresVar},computerUse:!0\\}:${featuresRef},`;
  const currentPattern = new RegExp(
    `let (${identifier})=` +
      windowsOverride(`(${identifier})`, `(${identifier})`, `(${identifier})`, "\\4"),
    "g",
  );
  const patchedPattern = new RegExp(
    `let (${identifier})="linux"===(${identifier})\\?\\{\\.\\.\\.(${identifier}),computerUse:!0\\}:` +
      windowsOverride("\\2", `(${identifier})`, "\\3", "\\3"),
    "g",
  );
  const current = [...currentSource.matchAll(currentPattern)];
  const patched = [...currentSource.matchAll(patchedPattern)];
  if (patched.length === 1 && current.length === 0) {
    recordStrategy("ui-feature", "already-applied");
    return currentSource;
  }
  if (current.length === 1 && patched.length === 0) {
    const match = current[0];
    const [, gateVar, platformVar, envVar, featuresVar] = match;
    const replacement =
      `let ${gateVar}="linux"===${platformVar}?{...${featuresVar},computerUse:!0}:` +
      `"win32"===${platformVar}&&"1"===${envVar}.CODEX_ELECTRON_ENABLE_WINDOWS_COMPUTER_USE?` +
      `{...${featuresVar},computerUse:!0}:${featuresVar},`;
    recordStrategy("ui-feature", "upstream");
    return currentSource.slice(0, match.index) + replacement +
      currentSource.slice(match.index + match[0].length);
  }

  console.warn(
    "WARN: Could not find Computer Use desktop feature gate — skipping Linux Computer Use feature patch",
  );
  recordStrategy("ui-feature", "none");

  return currentSource;
}

// The rspack/SWC renderer inlines the computer_use availability reducer as an
// IIFE whose argument object carries an inline host platform expression:
// `isHostCompatiblePlatform:"macOS"===S||"windows"===S`.
const COMPUTER_USE_HOST_PLATFORM_LOOKBACK = 4000;

function applyCurrentComputerUseHostPlatformContract(currentSource) {
  const contractPattern =
    /\(\{areRequirementsPending:[A-Za-z_$][\w$]*,areRequiredFeaturesEnabled:[A-Za-z_$][\w$]*,enabled:[A-Za-z_$][\w$]*,isBrowserAndComputerUseAllowed:[A-Za-z_$][\w$]*,isAnyFeatureLoading:[A-Za-z_$][\w$]*,isComputerUseGateEnabled:[A-Za-z_$][\w$]*,isHostCompatiblePlatform:([^,{}]+),isPlatformLoading:[A-Za-z_$][\w$]*,windowType:"electron"\}\)/g;
  const candidates = [];
  for (const match of currentSource.matchAll(contractPattern)) {
    const context = currentSource.slice(
      Math.max(0, match.index - COMPUTER_USE_HOST_PLATFORM_LOOKBACK),
      match.index,
    );
    if (!context.includes('featureName:"computer_use"')) {
      continue;
    }

    const hostExpression = match[1];
    const pristine = hostExpression.match(
      /^"macOS"===([A-Za-z_$][\w$]*)\|\|"windows"===\1$/,
    );
    const patched = hostExpression.match(
      /^"linux"===([A-Za-z_$][\w$]*)\|\|"macOS"===\1\|\|"windows"===\1$/,
    );
    let kind = "malformed";
    let platformVar = null;
    if (pristine != null) {
      kind = "pristine";
      platformVar = pristine[1];
    } else if (patched != null) {
      kind = "patched";
      platformVar = patched[1];
    }
    candidates.push({ hostExpression, kind, match, platformVar });
  }

  if (candidates.length !== 1 || candidates[0].kind === "malformed") {
    return null;
  }

  const candidate = candidates[0];
  if (candidate.kind === "patched") {
    return { source: currentSource, kind: "patched" };
  }

  const hostExpressionStart = candidate.match.index +
    candidate.match[0].indexOf(candidate.hostExpression);
  const hostExpressionEnd = hostExpressionStart + candidate.hostExpression.length;
  return {
    source: currentSource.slice(0, hostExpressionStart) +
      `"linux"===${candidate.platformVar}||${candidate.hostExpression}` +
      currentSource.slice(hostExpressionEnd),
    kind: "pristine",
  };
}

function matchesLinuxComputerUseHostPlatformContract(currentSource) {
  return applyCurrentComputerUseHostPlatformContract(currentSource) != null;
}

function applyLinuxComputerUseHostPlatformPatch(currentSource) {
  const contract = applyCurrentComputerUseHostPlatformContract(currentSource);
  if (contract != null) {
    if (contract.kind === "patched") {
      recordStrategy("host-platform", "already-applied");
      return contract.source;
    }
    recordStrategy("host-platform", "upstream");
    return contract.source;
  }

  console.warn(
    "WARN: Could not find current Computer Use host-platform gate — skipping Linux Computer Use host-platform patch",
  );
  recordStrategy("host-platform", "none");
  return currentSource;
}

module.exports = {
  COMPUTER_USE_UI_ENV_VAR,
  COMPUTER_USE_UI_SETTINGS_KEY,
  applyLinuxComputerUseAvatarCursorBridgePatch,
  applyLinuxComputerUseDesktopContextMarkerPatch,
  applyLinuxComputerUseFeaturePatch,
  applyLinuxComputerUseHostPlatformPatch,
  codexLinuxInstallDesktopContextMarker,
  isComputerUseUiEnabled,
  linuxComputerUseCursorBridgeRuntimeSource,
  matchesLinuxComputerUseDesktopContextContract,
  matchesLinuxComputerUseHostPlatformContract,
};
