"use strict";

const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const { escapeRegExp, findMatchingBrace } = require("../../scripts/patches/lib/minified-js.js");

const vm = require("node:vm");

const MARKER = "codexLinuxSettingsContextBindingV1";
const RENDERER_MARKER = "codexLinuxSettingsContextRendererV1";
const ENTRY_ROUTING_MARKER = "codexLinuxSettingsEntryRoutingV1";
const SPLIT_SHOW_SETTINGS_PATTERN = new RegExp([
  'if\\("open-in-new-window"===(?<message>[\\w$]+)\\.type\\)\\{',
  'if\\(![\\w$]+\\(\\k<message>\\.path\\)\\)return;await [\\w$]+\\(\\k<message>\\.path,',
  '[\\w$]+\\.BrowserWindow\\.fromWebContents\\((?<event>[\\w$]+)\\.sender\\)\\?\\?void 0\\);return\\}',
  'if\\("show-settings"===\\k<message>\\.type\\)\\{let (?<window>[\\w$]+)=await [\\w$]+\\(\\);',
  'if\\(!\\k<window>\\)return;\\k<window>\\.isMinimized\\(\\)&&\\k<window>\\.restore\\(\\),',
  '\\k<window>\\.show\\(\\),\\k<window>\\.focus\\(\\),[\\w$]+\\(\\k<window>,',
  '`\\/settings\\/\\$\\{\\k<message>\\.section\\}`,\\k<message>\\.state\\);return\\}',
].join(""), "g");
const SHOW_SETTINGS_PATTERN = /if\(([A-Za-z_$][\w$]*)\.type===`show-settings`\)\{([A-Za-z_$][\w$]*)\.hide\(\);let ([A-Za-z_$][\w$]*)=await ([A-Za-z_$][\w$]*)\(\);if\(!\3\)return;\3\.isMinimized\(\)&&\3\.restore\(\),\3\.show\(\),\3\.focus\(\),([A-Za-z_$][\w$]*)\(\3,`\/settings\/\$\{\1\.section\}`,\1\.state\);return\}/gu;
const RSPACK_SHOW_SETTINGS_PATTERN = /if\("show-settings"===([A-Za-z_$][\w$]*)\.type\)\{([A-Za-z_$][\w$]*)\.hide\(\);let ([A-Za-z_$][\w$]*)=await ([A-Za-z_$][\w$]*)\(\);if\(!\3\)return;\3\.isMinimized\(\)&&\3\.restore\(\),\3\.show\(\),\3\.focus\(\),([A-Za-z_$][\w$]*)\(\3,`\/settings\/\$\{\1\.section\}`,\1\.state\);return\}/gu;
const RENDERER_NAVIGATE_PATTERN = /\(0,([A-Za-z_$][\w$]*)\.flushSync\)\(\(\)=>\{([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\.path,\{replace:\3\.replace,state:\3\.state\}\)\}\)/gu;
const RENDERER_NAVIGATE_MODERN_PATTERN =
  /\(0,([A-Za-z_$][\w$]*)\.flushSync\)\(\(\)=>\{([A-Za-z_$][\w$]*)\.path!==`\/cloud-environments\/new`/gu;
const RENDERER_NAVIGATE_RSPACK_PATTERN =
  /\(0,([A-Za-z_$][\w$]*)\.flushSync\)\(\(\)=>\{if\("\/cloud-environments\/new"!==([A-Za-z_$][\w$]*)\.path/gu;
const RENDERER_NAVIGATE_DEFERRED_PATTERN = /let (?<cloud>[A-Za-z_$][\w$]*)="\/cloud-environments\/new"===(?<path>[A-Za-z_$][\w$]*)\?\(0,[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\)\([A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\):void 0;(?<hook>codexLinuxSettingsContextNavigation\(\{path:(?<hookPath>[A-Za-z_$][\w$]*),state:(?<hookMessage>[A-Za-z_$][\w$]*)\.state\}\);)?(?<navigate>[A-Za-z_$][\w$]*)\(\k<path>,\{replace:null==\k<cloud>&&(?<message>[A-Za-z_$][\w$]*)\.replace,state:"\/cloud-environments\/new"===\k<path>\?\k<cloud>:\k<message>\.state\}\)/gu;
const RENDERER_NAVIGATE_OPTIONS_PATTERN = /let (?<cloud>[\w$]+)="\/cloud-environments\/new"===(?<path>[\w$]+)\?\(0,[\w$]+\.[\w$]+\)\([\w$]+,[\w$]+\):void 0,[\w$]+=\{replace:null==\k<cloud>&&(?<message>[\w$]+)\.replace,state:"\/cloud-environments\/new"===\k<path>\?\k<cloud>:\k<message>\.state\};/gu;
const PROFILE_SETTINGS_ENTRY_PATTERN = /([A-Za-z_$][\w$]*)\(`\/settings\/profile`,\{state:([A-Za-z_$][\w$]*)\}\)/gu;
const GENERAL_SETTINGS_ENTRY_PATTERN = /([A-Za-z_$][\w$]*)\(`\/settings\/`\+([A-Za-z_$][\w$]*),\{state:([A-Za-z_$][\w$]*)\}\)/gu;
const FOOTER_SETTINGS_ENTRY_PATTERN = /([A-Za-z_$][\w$]*)\(`\/settings\/`\+([A-Za-z_$][\w$]*)\)/gu;
const USAGE_SETTINGS_ENTRY_PATTERN = /([A-Za-z_$][\w$]*)\.dispatchHostMessage\(\{type:`navigate-to-route`,path:`\/settings\/usage`\}\)/gu;
const NATIVE_SETTINGS_ENTRY_PATTERN = /([A-Za-z_$][\w$]*)=\(\)=>\{([A-Za-z_$][\w$]*)\.dispatchHostMessage\(\{type:`navigate-to-route`,path:`\/settings`\}\)\}/gu;
const NATIVE_SETTINGS_RSPACK_PATTERN = /\["settings",\(\)=>\{[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.dispatchHostMessage\(\{type:"navigate-to-route",path:"\/settings"\}\)\}\]/gu;
// 26.924 keeps the primary Settings action on the host route. Its account
// entry became a router redirect and its footer remains an in-window route;
// neither carries the old cross-window state that this patch used to bridge.
const NATIVE_PROFILE_REDIRECT_PATTERN = /\{pathname:`\/settings\/profile`,search:([A-Za-z_$][\w$]*),hash:([A-Za-z_$][\w$]*)\}/gu;
// Official 26.915 made the profile entry conditional: the same control now
// navigates to the web profile (`/profile` or `/u/<username>`) when the v2
// profile flag is on, and only falls back to `/settings/profile` otherwise.
// Reroute just the Settings destination and leave the web branch alone.
const PROFILE_SETTINGS_WEB_ENTRY_PATTERN =
  /(?<path>[A-Za-z_$][\w$]*)=`\/settings\/profile`;(?<web>[A-Za-z_$][\w$]*)&&\((?<alt>\k<path>=[\s\S]{0,240}?)\),(?<navigate>[A-Za-z_$][\w$]*)\(\k<path>,\{state:\k<web>\?void 0:(?<state>[A-Za-z_$][\w$]*)\}\)/gu;
const PROFILE_SETTINGS_WEB_ROUTED_PATTERN =
  /(?<web>[A-Za-z_$][\w$]*)\?(?<navigate>[A-Za-z_$][\w$]*)\((?<path>[A-Za-z_$][\w$]*),\{state:void 0\}\):(?<bridge>[A-Za-z_$][\w$]*)\.dispatchMessage\(`show-settings`,\{section:`profile`,state:codexLinuxSettingsEntryContextState\((?<state>[A-Za-z_$][\w$]*)\)\}\)/gu;
const PROFILE_SETTINGS_ROUTED_PATTERN = /([A-Za-z_$][\w$]*)\.dispatchMessage\(`show-settings`,\{section:`profile`,state:codexLinuxSettingsEntryContextState\(([A-Za-z_$][\w$]*)\)\}\)/gu;
const GENERAL_SETTINGS_ROUTED_PATTERN = /([A-Za-z_$][\w$]*)\.dispatchMessage\(`show-settings`,\{section:([A-Za-z_$][\w$]*),state:codexLinuxSettingsEntryContextState\(((?!null\))[A-Za-z_$][\w$]*)\)\}\)/gu;
const FOOTER_SETTINGS_ROUTED_PATTERN = /([A-Za-z_$][\w$]*)\.dispatchMessage\(`show-settings`,\{section:([A-Za-z_$][\w$]*),state:codexLinuxSettingsEntryContextState\(null\)\}\)/gu;
const SETTINGS_ENTRY_PROXIMITY = 1_200;

function settingsEntryMatches(source, pattern) {
  pattern.lastIndex = 0;
  return [...source.matchAll(pattern)];
}

function codexLinuxSettingsEntryContextState(incomingState, root = globalThis) {
  const claimKey = "codexLinuxSettingsContextClaim";
  const clean = incomingState != null && typeof incomingState === "object" &&
    !Array.isArray(incomingState) ? { ...incomingState } : {};
  delete clean[claimKey];
  try {
    const runtime = root.__codexLinuxDesktopContextMarkerV1;
    const marker = runtime?.marker;
    const all = root.document?.querySelectorAll?.("#codex-linux-desktop-context");
    if (marker == null || all?.length !== 1 || all[0] !== marker ||
        marker.isConnected !== true || marker.getAttribute?.("role") !== "group" ||
        marker.getAttribute?.("aria-description") !==
          "Codex Linux desktop task context v1") return clean;
    const label = marker.getAttribute?.("aria-label");
    const prefix = "codex-linux-desktop-context:v1:";
    if (typeof label !== "string" || !label.startsWith(prefix)) return clean;
    const encoded = label.slice(prefix.length);
    if (encoded.startsWith("pending:")) return clean;
    let normalized = encoded.replaceAll("-", "+").replaceAll("_", "/");
    while (normalized.length % 4) normalized += "=";
    const binary = root.atob(normalized);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const payload = JSON.parse(new root.TextDecoder().decode(bytes));
    const rendererInstance = marker.getAttribute(
      "data-codex-linux-renderer-instance",
    );
    const generation = Number(marker.getAttribute("data-codex-linux-generation"));
    const canonical = (value) => typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
    const client = (value) => typeof value === "string" &&
      value.startsWith("client-new-thread:") && value.length <= 128 &&
      /^[A-Za-z0-9._:-]+$/u.test(value);
    const sourceKind = payload?.route_kind;
    const sourceThreadId = payload?.visible_thread_id;
    const validRoute = sourceKind === "client-local-thread" ? client(sourceThreadId) :
      ["local-thread", "remote-thread", "chatgpt-thread"].includes(sourceKind) &&
        canonical(sourceThreadId);
    if (!validRoute || payload?.schema_version !== 1 || payload?.state !== "ready" ||
        !canonical(rendererInstance) || rendererInstance !== payload?.renderer_instance ||
        !Number.isSafeInteger(generation) || generation < 1 ||
        generation !== payload?.generation || runtime?.rendererInstance !== rendererInstance ||
        runtime?.generation !== generation) return clean;
    clean[claimKey] = {
      claimedAtMs: (root.Date ?? Date).now(),
      generation,
      rendererInstance,
      schemaVersion: 1,
      sourceKind,
      sourceThreadId,
      state: "ready",
    };
  } catch {}
  return clean;
}

function codexLinuxSettingsContextNavigation(message, root = globalThis) {
  const path = typeof message?.path === "string" ? message.path : "";
  const settingsRoute = path === "/settings" || path.startsWith("/settings/");
  const bindingKey = "__codexLinuxPendingSettingsBindingV1";
  const pathKey = "__codexLinuxPendingSettingsPathV1";
  if (!settingsRoute) {
    delete root[bindingKey];
    delete root[pathKey];
    return;
  }
  root[pathKey] = path;
  const state = message?.state;
  const binding = state != null && typeof state === "object" &&
    !Array.isArray(state) ? state.codexLinuxSettingsBinding : null;
  if (binding == null) {
    delete root[bindingKey];
    return;
  }
  root[bindingKey] = binding;
}

async function codexLinuxSettingsContextState(
  sourceWebContents,
  targetWindow,
  incomingState,
  electronModule = require("electron"),
) {
  const trace = {
    schemaVersion: 1,
    event: "settings-context-binding",
    sourceId: Number.isSafeInteger(sourceWebContents?.id) ? sourceWebContents.id : null,
    targetId: Number.isSafeInteger(targetWindow?.webContents?.id)
      ? targetWindow.webContents.id : null,
  };
  const emitTrace = (decision, detail = {}) => {
    try {
      const line = JSON.stringify({
        ...trace,
        ...detail,
        decision,
      });
      console.error("[codex-linux-settings-context-trace] " + line);
      const stateDir = process.env.CODEX_LINUX_APP_STATE_DIR;
      if (typeof stateDir !== "string" || !stateDir.startsWith("/") ||
          stateDir.length > 4_096) return;
      const fs = require("node:fs");
      const traceDir = require("node:path").join(stateDir, "diagnostics");
      const tracePath = require("node:path").join(traceDir, "settings-context-trace.jsonl");
      fs.mkdirSync(traceDir, { mode: 0o700, recursive: true });
      const flags = fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(tracePath, flags, 0o600);
      try {
        if (fs.fstatSync(fd).size > 262_144) fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, line + "\n", null, "utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  };
  const clean = incomingState != null && typeof incomingState === "object" &&
    !Array.isArray(incomingState) ? { ...incomingState } : {};
  delete clean.codexLinuxSettingsBinding;
  delete clean.codexLinuxSettingsContextClaim;
  if (sourceWebContents == null || targetWindow?.webContents == null ||
      sourceWebContents.isDestroyed?.() || targetWindow.webContents.isDestroyed?.()) {
    emitTrace("invalid-endpoint");
    return clean;
  }
  const target = targetWindow.webContents;
  const focused = electronModule?.webContents?.getFocusedWebContents?.();
  const now = Date.now();
  const canonical = (value) => typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
  const client = (value) => typeof value === "string" &&
    value.startsWith("client-new-thread:") && value.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/.test(value);
  const rootOf = (contents) => {
    const visited = new Set();
    let current = contents;
    for (let depth = 0; depth <= 8; depth += 1) {
      if (current == null || current.isDestroyed?.() || visited.has(current)) return null;
      visited.add(current);
      const host = current.hostWebContents;
      if (host == null) return current;
      current = host;
    }
    return null;
  };
  const windowOf = (contents) => {
    if (contents == null || contents.isDestroyed?.()) return null;
    try {
      return electronModule?.BrowserWindow?.fromWebContents?.(contents) ?? null;
    } catch {
      return null;
    }
  };
  const sourceRoot = rootOf(sourceWebContents);
  const targetRoot = rootOf(target);
  const focusedRoot = rootOf(focused);
  const sourceWindow = windowOf(sourceWebContents) ??
    (sourceWebContents === target ? targetWindow : null);
  const targetOwnerWindow = windowOf(target) ?? targetWindow;
  const focusedWindow = windowOf(focused);
  const belongsToSourceSurface = (contents) => {
    if (contents == null || contents.isDestroyed?.()) return false;
    const root = rootOf(contents);
    if (root != null && root === sourceRoot) return true;
    const owner = windowOf(contents);
    return sourceWindow != null && owner != null && owner === sourceWindow;
  };
  const executionTargetsFor = (contents) => {
    const fallback = () => typeof contents?.executeJavaScript === "function"
      ? [{ contents, frame: null, execute: (expression) =>
        contents.executeJavaScript(expression, true) }]
      : [];
    let mainFrame;
    try {
      mainFrame = contents?.mainFrame ?? null;
    } catch {
      return [];
    }
    if (mainFrame == null) return fallback();
    let frames;
    try {
      frames = mainFrame.framesInSubtree;
    } catch {
      return [];
    }
    if (!Array.isArray(frames) || frames.length === 0) frames = [mainFrame];
    return frames
      .filter((frame) => frame != null && !frame.isDestroyed?.() &&
        typeof frame.executeJavaScript === "function")
      .map((frame) => ({
        contents,
        frame,
        execute: (expression) => frame.executeJavaScript(expression, true),
      }));
  };
  trace.focusedId = Number.isSafeInteger(focused?.id) ? focused.id : null;
  trace.sourceRootId = Number.isSafeInteger(sourceRoot?.id) ? sourceRoot.id : null;
  trace.targetRootId = Number.isSafeInteger(targetRoot?.id) ? targetRoot.id : null;
  trace.focusedRootId = Number.isSafeInteger(focusedRoot?.id) ? focusedRoot.id : null;
  trace.sourceWindowId = Number.isSafeInteger(sourceWindow?.id) ? sourceWindow.id : null;
  trace.targetWindowId = Number.isSafeInteger(targetOwnerWindow?.id)
    ? targetOwnerWindow.id : null;
  trace.focusedWindowId = Number.isSafeInteger(focusedWindow?.id) ? focusedWindow.id : null;
  if (sourceRoot == null || focused == null || targetRoot !== target ||
      targetOwnerWindow !== targetWindow || !belongsToSourceSurface(sourceWebContents) ||
      !belongsToSourceSurface(focused)) {
    emitTrace("topology-rejected", {
      focusedBelongsToSourceSurface: belongsToSourceSurface(focused),
      sourceBelongsToSourceSurface: belongsToSourceSurface(sourceWebContents),
      targetOwnerMatches: targetOwnerWindow === targetWindow,
      targetIsTopLevel: targetRoot === target,
    });
    return clean;
  }
  const validateObservation = (observed) => {
    const kind = observed?.sourceKind;
    const threadId = observed?.sourceThreadId;
    const validRoute = kind === "client-local-thread" ? client(threadId) :
      ["local-thread", "remote-thread", "chatgpt-thread"].includes(kind) &&
        canonical(threadId);
    return {
      kind,
      threadId,
      valid: validRoute && observed?.schemaVersion === 1 &&
        observed?.state === "ready" && canonical(observed?.rendererInstance) &&
        Number.isSafeInteger(observed?.generation) && observed.generation >= 1,
      validRoute,
    };
  };
  const claim = incomingState?.codexLinuxSettingsContextClaim;
  if (claim != null) {
    const expectedClaimKeys = [
      "claimedAtMs",
      "generation",
      "rendererInstance",
      "schemaVersion",
      "sourceKind",
      "sourceThreadId",
      "state",
    ];
    const claimShapeValid = typeof claim === "object" && !Array.isArray(claim) &&
      JSON.stringify(Object.keys(claim).sort()) === JSON.stringify(expectedClaimKeys);
    const claimAgeMs = now - claim?.claimedAtMs;
    const validatedClaim = validateObservation(claim);
    const claimValid = claimShapeValid && Number.isSafeInteger(claim.claimedAtMs) &&
      claimAgeMs >= 0 && claimAgeMs <= 5_000 && validatedClaim.valid;
    if (!claimValid) {
      emitTrace("renderer-claim-rejected", {
        claimAgeValid: Number.isSafeInteger(claim?.claimedAtMs) &&
          claimAgeMs >= 0 && claimAgeMs <= 5_000,
        claimRouteKind: typeof validatedClaim.kind === "string"
          ? validatedClaim.kind : null,
        claimRouteValid: validatedClaim.validRoute,
        claimShapeValid,
      });
      return clean;
    }
    const observations = [{ contents: sourceWebContents, observed: claim }];
    return bindObservation(observations, [], "renderer-claim");
  }
  const candidates = [];
  const seen = new Set();
  const topology = [];
  for (const contents of [
    sourceWebContents,
    target,
    focused,
    ...(electronModule?.webContents?.getAllWebContents?.() ?? []),
  ]) {
    if (!Number.isSafeInteger(contents?.id) || contents.id <= 0 || seen.has(contents.id)) continue;
    seen.add(contents.id);
    const root = rootOf(contents);
    topology.push({
      id: contents.id,
      rootId: Number.isSafeInteger(root?.id) ? root.id : null,
      focused: contents === focused,
      sourceWindow: windowOf(contents) === sourceWindow,
      sourceRoot: root === sourceRoot,
      target: contents === target,
    });
    if (!belongsToSourceSurface(contents)) continue;
    candidates.push(contents);
  }
  trace.topology = topology;
  const expression =
    "(()=>{let d=document,m=d?.getElementById?.(`codex-linux-desktop-context`),a=d?.querySelectorAll?.(`#codex-linux-desktop-context`);if(m==null||a?.length!==1||m.isConnected!==true||m.getAttribute?.(`role`)!==`group`||m.getAttribute?.(`aria-description`)!==`Codex Linux desktop task context v1`)return null;let l=m.getAttribute?.(`aria-label`),p=`codex-linux-desktop-context:v1:`;if(typeof l!==`string`||!l.startsWith(p))return null;let e=l.slice(p.length);if(e.startsWith(`pending:`))return null;try{let n=e.replaceAll(`-`,`+`).replaceAll(`_`,`/`);for(;n.length%4;)n+=`=`;let b=atob(n),u=Uint8Array.from(b,c=>c.charCodeAt(0)),q=JSON.parse(new TextDecoder().decode(u)),r=m.getAttribute?.(`data-codex-linux-renderer-instance`),g=Number(m.getAttribute?.(`data-codex-linux-generation`));return{runtimeRendererInstance:r,runtimeGeneration:g,schemaVersion:q?.schema_version,state:q?.state,rendererInstance:q?.renderer_instance,generation:q?.generation,sourceKind:q?.route_kind,sourceThreadId:q?.visible_thread_id}}catch{return null}})()";
  const observations = [];
  const candidateOutcomes = [];
  const seenExecutionTargets = new Set();
  for (const contents of candidates) {
    const executionTargets = executionTargetsFor(contents);
    if (executionTargets.length === 0) {
      candidateOutcomes.push({ id: contents.id, outcome: "frame-enumeration-error" });
      continue;
    }
    for (const executionTarget of executionTargets) {
      const identity = executionTarget.frame ?? executionTarget.contents;
      if (seenExecutionTargets.has(identity)) continue;
      seenExecutionTargets.add(identity);
      const frameProcessId = Number.isSafeInteger(executionTarget.frame?.processId)
        ? executionTarget.frame.processId : null;
      const frameRoutingId = Number.isSafeInteger(executionTarget.frame?.routingId)
        ? executionTarget.frame.routingId : null;
      let observed;
      try {
        observed = await executionTarget.execute(expression);
      } catch {
        candidateOutcomes.push({
          id: contents.id,
          frameProcessId,
          frameRoutingId,
          outcome: "execution-error",
        });
        continue;
      }
      const validated = validateObservation(observed);
      const kind = validated.kind;
      const valid = validated.valid &&
        observed.runtimeRendererInstance === observed.rendererInstance &&
        observed.runtimeGeneration === observed.generation;
      candidateOutcomes.push({
        id: contents.id,
        frameProcessId,
        frameRoutingId,
        outcome: valid ? "valid" : observed == null ? "no-marker" : "invalid-marker",
        routeKind: typeof kind === "string" ? kind : null,
        schemaValid: observed?.schemaVersion === 1,
        stateReady: observed?.state === "ready",
        rendererValid: canonical(observed?.rendererInstance),
        rendererMatches: observed?.runtimeRendererInstance === observed?.rendererInstance,
        generationValid: Number.isSafeInteger(observed?.generation) && observed.generation >= 1,
        generationMatches: observed?.runtimeGeneration === observed?.generation,
        routeValid: validated.validRoute,
      });
      if (!valid) continue;
      observations.push({ contents, observed });
    }
  }
  return bindObservation(observations, candidateOutcomes, "frame-scan");

  function bindObservation(observations, candidateOutcomes, source) {
    if (observations.length !== 1) {
      emitTrace("observation-count-rejected", {
        candidateOutcomes,
        source,
        validObservationCount: observations.length,
      });
      return clean;
    }
    const [{ contents: ownerContents, observed }] = observations;
    const kind = observed?.sourceKind;
    const threadId = observed?.sourceThreadId;
    const key = `${sourceWebContents.id}:${ownerContents.id}:${observed.rendererInstance}:` +
      `${observed.generation}:${threadId}`;
    const bindings = codexLinuxSettingsContextState.bindings ??=
      new WeakMap();
    const existing = bindings.get(target);
    if (existing != null && now - existing.issuedAtMs <= 15_000 && existing.key !== key) {
      emitTrace("conflicting-binding-rejected", { candidateOutcomes });
      return clean;
    }
    let binding = existing?.key === key && now - existing.issuedAtMs <= 15_000
      ? existing.binding
      : null;
    if (binding == null) {
      const bindingId = require("node:crypto").randomUUID();
      binding = {
        bindingId,
        issuedAtMs: now,
        sourceKind: kind,
        sourceThreadId: threadId,
        sourceWebContentsId: sourceWebContents.id,
        targetWebContentsId: target.id,
      };
      bindings.set(target, { binding, issuedAtMs: now, key });
      target.once?.("destroyed", () => bindings.delete(target));
    }
    emitTrace("bound", {
      candidateOutcomes,
      reused: existing?.key === key && now - existing.issuedAtMs <= 15_000,
      source,
    });
    return { ...clean, codexLinuxSettingsBinding: binding };
  }
}

function settingsEntryRoutingContract(source) {
  if (typeof source !== "string") return "drifted";
  const markerCount = source.split(ENTRY_ROUTING_MARKER).length - 1;
  const directProfileDirect = settingsEntryMatches(source, PROFILE_SETTINGS_ENTRY_PATTERN);
  const directProfileWeb = settingsEntryMatches(source, PROFILE_SETTINGS_WEB_ENTRY_PATTERN);
  const routedProfileWeb = settingsEntryMatches(source, PROFILE_SETTINGS_WEB_ROUTED_PATTERN);
  // A rerouted conditional entry ends with the same host dispatch the direct
  // shape produces, so drop direct matches that are part of one.
  const routedProfileDirect = settingsEntryMatches(source, PROFILE_SETTINGS_ROUTED_PATTERN)
    .filter((match) => !routedProfileWeb.some((web) =>
      match.index >= web.index && match.index < web.index + web[0].length));
  // Exactly one profile entry shape may be present.
  if (directProfileDirect.length > 0 && directProfileWeb.length > 0) return "drifted";
  if (routedProfileDirect.length > 0 && routedProfileWeb.length > 0) return "drifted";
  const direct = {
    profile: [...directProfileDirect, ...directProfileWeb],
    general: settingsEntryMatches(source, GENERAL_SETTINGS_ENTRY_PATTERN),
    footer: settingsEntryMatches(source, FOOTER_SETTINGS_ENTRY_PATTERN),
  };
  const routed = {
    profile: [...routedProfileDirect, ...routedProfileWeb],
    general: settingsEntryMatches(source, GENERAL_SETTINGS_ROUTED_PATTERN),
    footer: settingsEntryMatches(source, FOOTER_SETTINGS_ROUTED_PATTERN),
  };
  const native = settingsEntryMatches(source, NATIVE_SETTINGS_ENTRY_PATTERN);
  const nativeRspack = settingsEntryMatches(source, NATIVE_SETTINGS_RSPACK_PATTERN);
  const nativeProfileRedirect = settingsEntryMatches(source, NATIVE_PROFILE_REDIRECT_PATTERN);
  const nativeUsage = settingsEntryMatches(source, USAGE_SETTINGS_ENTRY_PATTERN);
  if (markerCount === 0 && nativeRspack.length === 1 && native.length === 0 &&
      direct.profile.length === 0 && direct.general.length === 0 &&
      routed.profile.length === 0 && routed.general.length === 0 &&
      routed.footer.length === 0) return "native";
  if (markerCount === 0 && direct.profile.length === 0 &&
      direct.general.length === 0 && direct.footer.length === 1 &&
      routed.profile.length === 0 && routed.general.length === 0 &&
      routed.footer.length === 0 && native.length === 1 &&
      nativeProfileRedirect.length === 1 && nativeUsage.length === 1 &&
      !source.includes("show-settings")) return "native";
  if (markerCount === 0 && direct.profile.length === 0 &&
      direct.general.length === 0 && direct.footer.length === 0 &&
      routed.profile.length === 0 && routed.general.length === 0 &&
      routed.footer.length === 0 && native.length === 1) return "native";
  if (markerCount === 0 && direct.profile.length === 1 &&
      direct.general.length === 1 && direct.footer.length === 1 &&
      routed.profile.length === 0 && routed.general.length === 0 &&
      routed.footer.length === 0) {
    const profileGroups = direct.profile[0].groups;
    const profileNavigate = profileGroups?.navigate ?? direct.profile[0][1];
    const profileState = profileGroups?.state ?? direct.profile[0][2];
    const [, generalNavigate, section, generalState] = direct.general[0];
    const [, footerNavigate, footerSection] = direct.footer[0];
    if (profileNavigate !== generalNavigate || profileState !== generalState ||
        section !== footerSection || footerNavigate === generalNavigate) return "drifted";
    const proximityStart = Math.max(0, direct.general[0].index - SETTINGS_ENTRY_PROXIMITY);
    const proximityEnd = direct.general[0].index + direct.general[0][0].length +
      SETTINGS_ENTRY_PROXIMITY;
    const nearbyUsage = settingsEntryMatches(
      source.slice(proximityStart, proximityEnd),
      USAGE_SETTINGS_ENTRY_PATTERN,
    );
    return nearbyUsage.length === 1 ? "current" : "drifted";
  }
  if (markerCount === 1 && direct.profile.length === 0 &&
      direct.general.length === 0 && direct.footer.length === 0 &&
      routed.profile.length === 1 && routed.general.length === 1 &&
      routed.footer.length === 1) {
    const routedGroups = routed.profile[0].groups;
    const profileBridge = routedGroups?.bridge ?? routed.profile[0][1];
    const profileState = routedGroups?.state ?? routed.profile[0][2];
    const [, generalBridge, section, generalState] = routed.general[0];
    const [, footerBridge, footerSection] = routed.footer[0];
    return profileBridge === generalBridge && generalBridge === footerBridge &&
      profileState === generalState && section === footerSection
      ? "patched" : "drifted";
  }
  return "drifted";
}

function applySettingsEntryRoutingPatch(source) {
  const contract = settingsEntryRoutingContract(source);
  if (contract === "patched" || contract === "native") {
    recordStrategy("settings-entry-routing", contract === "native" ? "upstream-native" : "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("settings-entry-routing", "none");
    return source;
  }
  const general = settingsEntryMatches(source, GENERAL_SETTINGS_ENTRY_PATTERN)[0];
  const proximityStart = Math.max(0, general.index - SETTINGS_ENTRY_PROXIMITY);
  const proximityEnd = general.index + general[0].length + SETTINGS_ENTRY_PROXIMITY;
  const bridge = settingsEntryMatches(
    source.slice(proximityStart, proximityEnd),
    USAGE_SETTINGS_ENTRY_PATTERN,
  )[0][1];
  const profileRoute = (state) =>
    `${bridge}.dispatchMessage(\`show-settings\`,{section:\`profile\`,` +
    `state:codexLinuxSettingsEntryContextState(${state})})`;
  let patched = source
    .replace(PROFILE_SETTINGS_ENTRY_PATTERN, (_match, _navigate, state) => profileRoute(state))
    // Keep the web-profile destination on the router and reroute only the
    // Settings destination through the host.
    .replace(PROFILE_SETTINGS_WEB_ENTRY_PATTERN, (...args) => {
      const { path, web, alt, navigate, state } = args.at(-1);
      return `${path}=\`/settings/profile\`;${web}&&(${alt}),` +
        `${web}?${navigate}(${path},{state:void 0}):${profileRoute(state)}`;
    })
    .replace(GENERAL_SETTINGS_ENTRY_PATTERN, (_match, _navigate, section, state) =>
      `${bridge}.dispatchMessage(\`show-settings\`,{section:${section},` +
      `state:codexLinuxSettingsEntryContextState(${state})})`)
    .replace(FOOTER_SETTINGS_ENTRY_PATTERN, (_match, _navigate, section) =>
      `${bridge}.dispatchMessage(\`show-settings\`,{section:${section},` +
      `state:codexLinuxSettingsEntryContextState(null)})`);
  const strict = patched.startsWith('"use strict";') ? '"use strict";'.length : 0;
  patched = patched.slice(0, strict) + `/*${ENTRY_ROUTING_MARKER}*/` +
    codexLinuxSettingsEntryContextState.toString() +
    patched.slice(strict);
  try {
    const routedExpressions = [
      ...settingsEntryMatches(patched, PROFILE_SETTINGS_ROUTED_PATTERN),
      ...settingsEntryMatches(patched, PROFILE_SETTINGS_WEB_ROUTED_PATTERN),
      ...settingsEntryMatches(patched, GENERAL_SETTINGS_ROUTED_PATTERN),
      ...settingsEntryMatches(patched, FOOTER_SETTINGS_ROUTED_PATTERN),
    ].map((match) => match[0]);
    new vm.Script(`function settingsEntryRoutingSyntax(){${routedExpressions.join(";")}}`, {
      filename: "linux-settings-entry-routing.js",
    });
  } catch {
    recordStrategy("settings-entry-routing", "none");
    return source;
  }
  const valid = settingsEntryRoutingContract(patched) === "patched";
  recordStrategy("settings-entry-routing", valid ? "upstream" : "none");
  return valid ? patched : source;
}

function settingsContextContract(source) {
  if (typeof source !== "string") return "drifted";
  const markerCount = source.split(MARKER).length - 1;
  SHOW_SETTINGS_PATTERN.lastIndex = 0;
  RSPACK_SHOW_SETTINGS_PATTERN.lastIndex = 0;
  const currentCount = [...source.matchAll(SHOW_SETTINGS_PATTERN)].length +
    [...source.matchAll(RSPACK_SHOW_SETTINGS_PATTERN)].length + [...source.matchAll(SPLIT_SHOW_SETTINGS_PATTERN)].length;
  const patchedCount = (source.match(/codexLinuxSettingsContextState\([\w$]+\.sender,[A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\.state\)/g) ?? []).length;
  if (markerCount === 0 && currentCount === 1 && patchedCount === 0) return "current";
  if (markerCount === 1 && currentCount === 0 && patchedCount === 1) return "patched";
  return "drifted";
}

function deferredRendererNavigation(source) {
  const identifier = "[A-Za-z_$][\\w$]*";
  const results = [];
  const candidates = [...source.matchAll(RENDERER_NAVIGATE_DEFERRED_PATTERN), ...source.matchAll(RENDERER_NAVIGATE_OPTIONS_PATTERN)];
  if (candidates.length !== 1) return results;
  for (const match of candidates) {
    const { message, hook, hookPath, hookMessage, path: route } = match.groups;
    if (hook != null && (hookPath !== route || hookMessage !== message)) continue;
    const before = source.slice(0, match.index);
    // The handler either takes the navigation message directly (26.1201) or
    // takes a raw event and declares the message as its first local (26.1204).
    const handlers = [...before.matchAll(new RegExp(
      `(?<handler>${identifier})=async function\\((?<param>${identifier})\\)\\{(?<local>let ${escapeRegExp(message)},)?`, "g"))]
      .filter(candidate => candidate.groups.param === message || candidate.groups.local != null);
    const handler = handlers.at(-1);
    if (handler == null) continue;
    const handlerClose = findMatchingBrace(source, handler.index + handler[0].indexOf("{"));
    if (handlerClose < match.index) continue;
    const callbacks = [...source.slice(handler.index, match.index).matchAll(new RegExp(`let (?<callback>${identifier})=\\(\\)=>\\{`, "g"))];
    const callback = callbacks.at(-1);
    if (callback == null) continue;
    const callbackOpen = handler.index + callback.index + callback[0].length - 1;
    const callbackClose = findMatchingBrace(source, callbackOpen);
    // The navigation options are computed either after the deferred callback
    // (26.1201) or inside it (26.1204); the callback must still be the one the
    // handler schedules through the host flush below.
    const optionsInsideCallback = callbackOpen < match.index && callbackClose > match.index;
    if ((callbackClose >= match.index && !optionsInsideCallback) || callbackClose > handlerClose) continue;
    const schedule = new RegExp(
      `\\(0,${identifier}\\.${identifier}\\)\\("navigation\\.hostFlushSync",\\(\\)=>` +
      `\\(0,${identifier}\\.flushSync\\)\\(${escapeRegExp(callback.groups.callback)}\\)\\)`, "g");
    if ([...source.slice(callbackClose + 1, handlerClose).matchAll(schedule)].length !== 1) continue;
    const registration = new RegExp(
      `let (?<alias>${identifier})=${escapeRegExp(handler.groups.handler)};[\\s\\S]{0,500}?` +
      `(?<forward>${identifier})=(?<event>${identifier})=>\\{\\k<alias>\\(\\k<event>\\)\\}` +
      `[\\s\\S]{0,300}?\\("navigate-to-route",\\k<forward>\\)`, "g");
    if ([...source.slice(handlerClose + 1, handlerClose + 1500).matchAll(registration)].length !== 1) continue;
    results.push(match);
  }
  return results;
}

function settingsContextRendererContract(source) {
  if (typeof source !== "string") return "drifted";
  const markerCount = source.split(RENDERER_MARKER).length - 1;
  RENDERER_NAVIGATE_PATTERN.lastIndex = 0;
  RENDERER_NAVIGATE_MODERN_PATTERN.lastIndex = 0;
  RENDERER_NAVIGATE_RSPACK_PATTERN.lastIndex = 0;
  const directCount = [...source.matchAll(RENDERER_NAVIGATE_PATTERN)].length;
  const modernCount = [...source.matchAll(RENDERER_NAVIGATE_MODERN_PATTERN)].length;
  const rspackCount = [...source.matchAll(RENDERER_NAVIGATE_RSPACK_PATTERN)].length;
  const deferredCount = deferredRendererNavigation(source).length;
  const deferredCandidates = [...source.matchAll(RENDERER_NAVIGATE_DEFERRED_PATTERN), ...source.matchAll(RENDERER_NAVIGATE_OPTIONS_PATTERN)];
  if (deferredCandidates.length !== deferredCount) return "drifted";
  // Current upstream also has a direct flushSync for an early home-only
  // return. Settings goes through the Rspack handler below it.
  const currentCount = (rspackCount === 1 && deferredCount === 0 || deferredCount === 1 && rspackCount === 0) &&
    modernCount === 0 && directCount <= 1 ? 1 : directCount + modernCount + rspackCount + deferredCount;
  const patchedCount = (source.match(
    /codexLinuxSettingsContextNavigation\([A-Za-z_$][\w$]*\);\(0,[A-Za-z_$][\w$]*\.flushSync\)/g,
  ) ?? []).length + (source.match(
    /codexLinuxSettingsContextNavigation\(\{path:[A-Za-z_$][\w$]*,state:[A-Za-z_$][\w$]*\.state\}\);/g,
  ) ?? []).length;
  if (markerCount === 0 && currentCount === 1 && patchedCount === 0) return "current";
  if (markerCount === 1 && currentCount === 1 && patchedCount === 1) return "patched";
  return "drifted";
}

function applySettingsContextBindingPatch(source) {
  const contract = settingsContextContract(source);
  if (contract === "patched") {
    recordStrategy("settings-context-binding", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("settings-context-binding", "none");
    return source;
  }
  SHOW_SETTINGS_PATTERN.lastIndex = 0;
  RSPACK_SHOW_SETTINGS_PATTERN.lastIndex = 0;
  const pattern = SHOW_SETTINGS_PATTERN.test(source) ? SHOW_SETTINGS_PATTERN : RSPACK_SHOW_SETTINGS_PATTERN;
  pattern.lastIndex = 0;
  let patchedHandler = source.replace(
    pattern,
    (match, messageVar, trayVar, windowVar, getWindowVar, navigateVar) =>
      `if(${messageVar}.type===\`show-settings\`){${trayVar}.hide();let ${windowVar}=await ${getWindowVar}();` +
      `if(!${windowVar})return;let codexLinuxSettingsState=await codexLinuxSettingsContextState(` +
      `t.sender,${windowVar},${messageVar}.state);${windowVar}.isMinimized()&&${windowVar}.restore(),` +
      `${windowVar}.show(),${windowVar}.focus(),${navigateVar}(${windowVar},` +
      `\`/settings/\${${messageVar}.section}\`,codexLinuxSettingsState);return}`,
  );
  if (patchedHandler === source) {
    patchedHandler = source.replace(SPLIT_SHOW_SETTINGS_PATTERN, (handler, ...captures) => {
      const { message, event, window } = captures.at(-1);
      const state = `${message}.state`;
      return handler.replace(state, `await codexLinuxSettingsContextState(${event}.sender,${window},${state})`);
    });
  }
  const strict = patchedHandler.startsWith('"use strict";') ? '"use strict";'.length : 0;
  const patched = patchedHandler.slice(0, strict) + `/*${MARKER}*/` +
    codexLinuxSettingsContextState.toString() + patchedHandler.slice(strict);
  try {
    new vm.Script(patched, { filename: "linux-settings-context-main.js" });
  } catch {
    recordStrategy("settings-context-binding", "none");
    return source;
  }
  if (settingsContextContract(patched) !== "patched") {
    recordStrategy("settings-context-binding", "none");
    return source;
  }
  recordStrategy("settings-context-binding", "upstream");
  return patched;
}

function applySettingsContextRendererPatch(source) {
  const contract = settingsContextRendererContract(source);
  if (contract === "patched") {
    recordStrategy("settings-context-renderer", "already-applied");
    return source;
  }
  if (contract !== "current") {
    recordStrategy("settings-context-renderer", "none");
    return source;
  }
  const deferred = deferredRendererNavigation(source);
  let patchedHandler = source;
  if (deferred.length === 1) {
    const match = deferred[0];
    const at = match.index + (match.groups.navigate
      ? match[0].lastIndexOf(`${match.groups.navigate}(`) : match[0].length);
    patchedHandler = source.slice(0, at) +
      `codexLinuxSettingsContextNavigation({path:${match.groups.path},state:${match.groups.message}.state});` +
      source.slice(at);
  }
  RENDERER_NAVIGATE_RSPACK_PATTERN.lastIndex = 0;
  if (patchedHandler === source) patchedHandler = source.replace(
    RENDERER_NAVIGATE_RSPACK_PATTERN,
    (match, _flushModule, messageVar) =>
      `codexLinuxSettingsContextNavigation(${messageVar});${match}`,
  );
  RENDERER_NAVIGATE_PATTERN.lastIndex = 0;
  if (patchedHandler === source) patchedHandler = source.replace(
    RENDERER_NAVIGATE_PATTERN,
    (match, flushModule, navigateVar, messageVar) =>
      `codexLinuxSettingsContextNavigation(${messageVar});` +
      `(0,${flushModule}.flushSync)(()=>{${navigateVar}(${messageVar}.path,` +
      `{replace:${messageVar}.replace,state:${messageVar}.state})})`,
  );
  if (patchedHandler === source) {
    patchedHandler = source.replace(
      RENDERER_NAVIGATE_MODERN_PATTERN,
      (match, _flushModule, messageVar) =>
        `codexLinuxSettingsContextNavigation(${messageVar});${match}`,
    );
  }
  const strict = patchedHandler.startsWith('"use strict";') ? '"use strict";'.length : 0;
  const patched = patchedHandler.slice(0, strict) + `/*${RENDERER_MARKER}*/` +
    codexLinuxSettingsContextNavigation.toString() + patchedHandler.slice(strict);
  if (settingsContextRendererContract(patched) !== "patched") {
    recordStrategy("settings-context-renderer", "none");
    return source;
  }
  recordStrategy("settings-context-renderer", "upstream");
  return patched;
}

module.exports = {
  ENTRY_ROUTING_MARKER,
  MARKER,
  RENDERER_MARKER,
  applySettingsContextBindingPatch,
  applySettingsContextRendererPatch,
  applySettingsEntryRoutingPatch,
  codexLinuxSettingsEntryContextState,
  codexLinuxSettingsContextState,
  codexLinuxSettingsContextNavigation,
  settingsContextContract,
  settingsContextRendererContract,
  settingsEntryRoutingContract,
};
