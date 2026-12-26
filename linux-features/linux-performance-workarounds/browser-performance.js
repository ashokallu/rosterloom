"use strict";

const fs = require("node:fs");
const path = require("node:path");

const IDENT = "[A-Za-z_$][\\w$]*";
const BUILD_DIRECTORY = path.join(".vite", "build");
const PRELOAD = path.join(BUILD_DIRECTORY, "browser-page-preload.js");
const SNAPSHOT_FILTER = "codexLinuxBrowserRuntimeSnapshotFilter";
const START_SURFACE_OBSERVER = "codexLinuxStartAnnotationSurfaceObserver";
const MUTATION_ROOTS = "codexLinuxAnnotationMutationRoots";
const SOFTWARE_COMPOSITING_CHANNEL = "codex_desktop:linux-browser-software-compositing";
const SOFTWARE_COMPOSITING_HELPER = "codexLinuxIsSoftwareCompositing";
const SOFTWARE_REDRAW_GUARD_MARKER = "__codexLinuxBrowserSoftwareRedrawGuard";
const HIDDEN_SECONDARY_PANE_ASSET_NEEDLES = [
  "codex.appShell.resizeWorkspacePanes",
  "Secondary:function",
];
const BROWSER_PRELOAD_NEEDLES = [
  "codex_desktop:connect-browser-page",
  "codex_desktop:get-browser-annotation-api-policy",
  "ipcRenderer",
];

function createSnapshotFilter() {
  const { isDeepStrictEqual } = require("node:util");
  const lastByConnection = new WeakMap();
  return (connection, guest, message, current) => {
    if (!current || message.type !== "browser-sidebar-runtime-sync" || message.interactionMode !== "browse" ||
        !Array.isArray(message.comments) || message.comments.length !== 0 || message.activeDesignChange != null ||
        message.isAgentControllingBrowser !== false || message.isTweaksEditorOpen !== false ||
        message.isOriginalViewEnabled !== false || guest.isBeingCaptured()) {
      lastByConnection.delete(connection);
      return Boolean(current);
    }
    if (isDeepStrictEqual(lastByConnection.get(connection), message)) return false;
    try {
      // The next snapshot may share mutable nested values with this one.
      lastByConnection.set(connection, structuredClone(message));
    } catch {
      lastByConnection.delete(connection);
    }
    return true;
  };
}

function patchBrowserRuntimeSnapshots(source) {
  if (source.includes(SNAPSHOT_FILTER)) return null;
  const transport = new RegExp(String.raw`function ${IDENT}\((?<guest>${IDENT}),(?<message>${IDENT})\)\{var (?<view>${IDENT}),(?<alias>${IDENT});let (?<connection>${IDENT})=${IDENT}\.get\(\k<guest>\);if\(!\k<connection>\)\{(?<buffer>[\s\S]{0,2400}?)\}(?<current>\k<connection>\.current\(\))&&\(\k<view>=\k<connection>\.view,"browser-site-annotation-feature-preview"===\(\k<alias>=\k<message>\)\.type\?\k<view>\.previewAnnotation\(\k<alias>\.preview\):\k<view>\.receiveAnnotationMessage\(\k<alias>\)\)\.catch\(\(\)=>\k<connection>\.dispose\(\)\)\}`, "g");
  const matches = [...source.matchAll(transport)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { guest, message, connection, buffer, current } = match.groups;
  if (!["browser-sidebar-runtime-sync", "browser-sidebar-runtime-capture-text-selection"].every(type => buffer.includes(type))) return null;
  const guard = `${SNAPSHOT_FILTER}(${connection},${guest},${message},${current})`;
  const owner = match[0].replace(`${current}&&`, `${guard}&&`);
  const declaration = `const ${SNAPSHOT_FILTER}=(${createSnapshotFilter.toString()})();`;
  return source.slice(0, match.index) + declaration + owner + source.slice(match.index + match[0].length);
}

function quoteBinding(binding) {
  return binding.replace(/[$]/g, "\\$");
}

function patchAnnotationSurfaceObserver(source) {
  if (source.includes(START_SURFACE_OBSERVER)) return null;
  const observe = new RegExp(String.raw`let (?<observer>${IDENT})=new MutationObserver\((?<prune>\(\)=>\{for\(let (?<entry>${IDENT}) of (?<surfaces>${IDENT})\.values\(\)\)${IDENT}\(\k<entry>\.options\.element\)\|\|(?<remove>${IDENT})\(\k<entry>\)\})\);return \k<observer>\.observe\(document,\{childList:!0,subtree:!0\}\),!0;`, "g");
  const matches = [...source.matchAll(observe)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { observer, prune, surfaces, remove } = match.groups;
  const before = source.slice(Math.max(0, match.index - 2200), match.index);
  const afterStart = match.index + match[0].length;
  const after = source.slice(afterStart, afterStart + 5500);
  const register = new RegExp(String.raw`return ${quoteBinding(surfaces)}\.set\(${IDENT},${IDENT}\),(?=${IDENT}\("surfaces"\),${IDENT}\(${IDENT},"registered"\))`, "g");
  const cleanup = `${observer}.disconnect(),document.removeEventListener`;
  const unregister = new RegExp(String.raw`function ${quoteBinding(remove)}\((?<entry>${IDENT})\)\{${quoteBinding(surfaces)}\.delete\(\k<entry>\.options\.element\),[^;]{0,340}?,"disposed"\)\}`, "g");
  if (!before.includes('"registerSurface"') || [...before.matchAll(register)].length !== 1 ||
      before.split(cleanup).length !== 2 || [...after.matchAll(unregister)].length !== 1) return null;

  const installed = before.replace(register, `$&${START_SURFACE_OBSERVER}(),`)
    .replace(cleanup, `${observer}?.disconnect(),${observer}=null,document.removeEventListener`);
  const initializer = `let ${observer}=null;function ${START_SURFACE_OBSERVER}(){if(${observer}===null){` +
    `${observer}=new MutationObserver(${prune});${observer}.observe(document,{childList:!0,subtree:!0})}}return!0;`;
  const removed = after.replace(unregister, text => text.slice(0, -1) +
    `,0===${surfaces}.size&&(${observer}?.disconnect(),${observer}=null)}`);
  return source.slice(0, match.index - before.length) + installed + initializer + removed + source.slice(afterStart + after.length);
}

function codexLinuxAnnotationMutationRoots(records) {
  const additions = new Set();
  for (const record of records) {
    if (record.type === "attributes") continue;
    for (const node of record.addedNodes) {
      if (node instanceof Element && node.isConnected && node.ownerDocument === document) additions.add(node);
    }
  }
  if (additions.size < 2) return additions;

  const roots = new Set();
  for (const node of additions) {
    // Match querySelectorAll's tree boundary and use the node's current parent after moves.
    let ancestor = node.parentElement;
    while (ancestor !== null && !additions.has(ancestor)) ancestor = ancestor.parentElement;
    if (ancestor === null) roots.add(node);
  }
  return roots;
}

function patchAnnotationMutationScans(source) {
  if (source.includes(MUTATION_ROOTS)) return null;
  const detector = new RegExp([
    String.raw`(?<scan>${IDENT})=(?<root>${IDENT})=>\{\k<root>\.isConnected&&\k<root>\.ownerDocument===document&&\((?<track>${IDENT})\(\k<root>\),\k<root>\.querySelectorAll\("\*"\)\.forEach\(\k<track>\)\)\};`,
    String.raw`(?<handler>function (?<name>${IDENT})\((?<records>${IDENT})\)\{for\(let (?<record>${IDENT}) of \k<records>\)if\("attributes"===\k<record>\.type&&\k<record>\.target instanceof Element\)\k<track>\(\k<record>\.target\);`,
    String.raw`else for\(let (?<node>${IDENT}) of \k<record>\.addedNodes\)\k<node> instanceof Element&&\k<scan>\(\k<node>\);(?<reconcile>${IDENT})\(\)\})`,
    String.raw`(?=let ${IDENT}=${IDENT}=>\{let ${IDENT}=${IDENT}\.composedPath\(\)\[0\];[^{}]{1,180}\},(?<observer>${IDENT})=new MutationObserver\(\k<name>\);\k<observer>\.observe\(document,${IDENT}\))`,
  ].join(""), "g");
  const matches = [...source.matchAll(detector)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { scan, track, handler, name, records, record, node, reconcile } = match.groups;
  const roots = "codexLinuxPendingAnnotationRoots";
  if (source.includes(roots)) return null;
  const replacement = `${codexLinuxAnnotationMutationRoots.toString()}\n` +
    `function ${name}(${records}){const ${roots}=${MUTATION_ROOTS}(${records});` +
    `for(let ${record} of ${records})if("attributes"===${record}.type&&${record}.target instanceof Element)${track}(${record}.target);` +
    `else for(let ${node} of ${record}.addedNodes)${roots}.delete(${node})&&${scan}(${node});${reconcile}()}`;
  const start = match.index + match[0].length - handler.length;
  return source.slice(0, start) + replacement + source.slice(start + handler.length);
}

function applyBrowserRuntimeSnapshotPatch(extractedDir) {
  const buildDir = path.join(extractedDir, BUILD_DIRECTORY);
  if (!fs.existsSync(buildDir)) return { changed: false, assetNames: [] };
  const owners = [];
  for (const name of fs.readdirSync(buildDir)) {
    if (!name.endsWith(".js") || name === path.basename(PRELOAD)) continue;
    const relative = path.join(BUILD_DIRECTORY, name);
    const source = fs.readFileSync(path.join(extractedDir, relative), "utf8");
    if (!source.includes('"browser-site-annotation-feature-preview"')) continue;
    const patched = patchBrowserRuntimeSnapshots(source);
    if (patched !== null || source.includes(SNAPSHOT_FILTER)) owners.push({ relative, patched });
  }
  if (owners.length !== 1 || owners[0].patched === null) return { changed: false, assetNames: [] };
  const [{ relative, patched }] = owners;
  fs.writeFileSync(path.join(extractedDir, relative), patched, "utf8");
  return { changed: true, assetNames: [relative] };
}

function applyAnnotationSurfaceObserverPatch(extractedDir) {
  const file = path.join(extractedDir, PRELOAD);
  if (!fs.existsSync(file)) return { changed: false, assetNames: [] };
  const patched = patchAnnotationSurfaceObserver(fs.readFileSync(file, "utf8"));
  if (patched === null) return { changed: false, assetNames: [] };
  fs.writeFileSync(file, patched, "utf8");
  return { changed: true, assetNames: [PRELOAD] };
}

function applyAnnotationMutationScanPatch(extractedDir) {
  const file = path.join(extractedDir, PRELOAD);
  if (!fs.existsSync(file)) return { changed: false, assetNames: [] };
  const patched = patchAnnotationMutationScans(fs.readFileSync(file, "utf8"));
  if (patched === null) return { changed: false, assetNames: [] };
  fs.writeFileSync(file, patched, "utf8");
  return { changed: true, assetNames: [PRELOAD] };
}

function codexLinuxIsSoftwareCompositing(app) {
  try {
    const status = app && typeof app.getGPUFeatureStatus === "function"
      ? app.getGPUFeatureStatus()
      : null;
    const compositing = status && typeof status.gpu_compositing === "string"
      ? status.gpu_compositing
      : "";
    if (compositing) return !compositing.startsWith("enabled");
    const cmd = app && app.commandLine;
    if (cmd && typeof cmd.hasSwitch === "function") {
      return Boolean(cmd.hasSwitch("disable-gpu") || cmd.hasSwitch("disable-gpu-compositing"));
    }
  } catch {}
  return false;
}

function patchBrowserSoftwareCompositingStatus(source) {
  if (source.includes(SOFTWARE_COMPOSITING_CHANNEL) || source.includes(SOFTWARE_COMPOSITING_HELPER)) {
    return null;
  }
  const gpuCalls = [...source.matchAll(new RegExp(String.raw`(?<electron>${IDENT})\.app\.getGPUFeatureStatus\(\)`, "g"))];
  if (gpuCalls.length === 0) return null;
  const electronBindings = new Set(gpuCalls.map(match => match.groups.electron));
  if (electronBindings.size !== 1) return null;
  const [electron] = electronBindings;

  const listener = new RegExp(
    String.raw`(?<seen>${IDENT})\.has\((?<guest>${IDENT})\)\|\|\(\k<seen>\.add\(\k<guest>\),\k<guest>\.on\("ipc-message-sync",\((?<event>${IDENT}),(?<channel>${IDENT})\)=>\{(?<policyBranch>if\("codex_desktop:get-browser-annotation-api-policy"===\k<channel>\)\{)`,
    "g",
  );
  const matches = [...source.matchAll(listener)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const { event, channel, policyBranch } = match.groups;
  const statusBranch = `if(${JSON.stringify(SOFTWARE_COMPOSITING_CHANNEL)}===${channel}){` +
    `${event}.returnValue=(${codexLinuxIsSoftwareCompositing.toString()})(${electron}.app);return;}`;
  const replacement = match[0].slice(0, -policyBranch.length) + statusBranch + policyBranch;
  return source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length);
}

function installBrowserSoftwareRedrawGuard(channel, marker) {
  try {
    if (globalThis[marker]) return;
    let softwareCompositing = false;
    try {
      const electron = typeof require === "function" ? require("electron") : null;
      const ipc = electron && electron.ipcRenderer;
      if (ipc && typeof ipc.sendSync === "function") {
        softwareCompositing = ipc.sendSync(channel) === true;
      }
    } catch {}
    globalThis[marker] = true;
    if (!softwareCompositing || typeof document === "undefined" || !document) return;

    const ACTIVATION_WINDOW_MS = 1500;
    const STOPPED_PROPAGATION_WINDOW_MS = 100;
    const ANIMATION_SWEEP_INTERVAL_MS = 2000;
    const SHADOW_SCAN_SWEEP_BUDGET = 5000;
    const SHADOW_SCAN_LOAD_BUDGET = 20000;
    const MAX_WATCHED_SHADOW_ROOTS = 1000;
    const ACTIVATION_EVENTS = [
      "pointerdown", "pointerup", "mousedown", "mouseup", "click", "keydown", "keyup",
    ];
    const ACTIVATION_KEYS = new Set([
      "Enter", " ", "Spacebar", "k", "K", "m", "M", "p", "P", "MediaPlayPause", "MediaPlay",
    ]);
    const ACTIVATION_CODES = new Set([
      "Enter", "NumpadEnter", "Space", "KeyK", "KeyM", "KeyP", "MediaPlayPause", "MediaPlay",
    ]);
    const STOP_TAGS = new Set(["HTML", "MAIN"]);
    const START_CONTROL_TAGS = new Set(["BUTTON", "SUMMARY", "INPUT", "A"]);
    const CONTROL_CONTAINER_BOUNDARIES = new Set(["BODY", "HTML", "MAIN", "ARTICLE", "SECTION"]);
    const MEDIA_TESTID = /video|play|pause|mute|unmute|sound|volume|scrubber|gif|player/i;
    const MEDIA_LABEL = /\b(?:play|pause|mute|unmute|sound|audio|volume|video|gif|captions|fullscreen)\b/i;
    const MEDIA_CLASS = /\b(?:video-js|html5-video-player|ytp-)/i;

    const allowedVideos = new WeakSet();
    const attendedVideos = new WeakSet();
    const pausingVideos = new WeakSet();
    const pendingStarts = new WeakMap();
    const watchedShadowRoots = new Set();
    const listeningShadowRoots = new WeakSet();
    const dispatchesByEvent = new WeakMap();
    let lastTrustedActivationAt = 0;
    let lastTrustedInputAt = 0;
    let activeTrustedDispatches = [];

    function scheduleMicrotask(fn) {
      if (typeof queueMicrotask === "function") queueMicrotask(fn);
      else if (typeof Promise === "function") Promise.resolve().then(fn);
    }

    function tagOf(node) {
      return node && typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    }

    function isVideo(node) {
      return tagOf(node) === "VIDEO";
    }

    function attrOf(node, name) {
      try {
        return node && typeof node.getAttribute === "function" ? (node.getAttribute(name) || "") : "";
      } catch {
        return "";
      }
    }

    function collectVideos(root) {
      const found = [];
      const seen = new Set();
      const addFrom = (scope) => {
        if (!scope || typeof scope.querySelectorAll !== "function") return;
        try {
          for (const video of scope.querySelectorAll("video")) {
            if (isVideo(video) && !seen.has(video)) {
              seen.add(video);
              found.push(video);
            }
          }
        } catch {}
      };
      addFrom(document);
      for (const shadowRoot of watchedShadowRoots) addFrom(shadowRoot);
      if (root && root !== document) addFrom(root);
      return found;
    }

    function isMediaControl(node) {
      if (!node || typeof node !== "object") return false;
      if (isVideo(node)) return true;
      const testId = attrOf(node, "data-testid");
      if (testId && MEDIA_TESTID.test(testId)) return true;
      const label = `${attrOf(node, "aria-label")} ${attrOf(node, "title")}`.trim();
      if (label && MEDIA_LABEL.test(label)) return true;
      const className = typeof node.className === "string" ? node.className : "";
      if (className && MEDIA_CLASS.test(className)) return true;
      return false;
    }

    function allowVideo(video) {
      if (isVideo(video)) allowedVideos.add(video);
    }

    function allowVideosForControl(control) {
      let box = control;
      for (let depth = 0; box && depth < 6; depth += 1) {
        const tag = tagOf(box);
        if (STOP_TAGS.has(tag)) break;
        if (typeof box.querySelectorAll === "function") {
          const videos = box.querySelectorAll("video");
          const limit = tag === "BODY" ? 1 : 2;
          if (videos && videos.length > 0 && videos.length <= limit) {
            for (const video of videos) allowVideo(video);
            return;
          }
        }
        box = box.parentElement || box.parentNode || box.host;
      }
    }

    // Some players start their video a moment after the click. Remember the one
    // paused video that shares the control's own container, for one start only.
    function expectDeferredStart(target) {
      let node = target;
      for (let depth = 0; node && depth < 5; depth += 1) {
        if (START_CONTROL_TAGS.has(tagOf(node)) || attrOf(node, "role") === "button") break;
        node = node.parentElement || node.parentNode || node.host;
        if (depth === 4) node = null;
      }
      for (let depth = 0; node && depth < 6; depth += 1) {
        if (CONTROL_CONTAINER_BOUNDARIES.has(tagOf(node))) return;
        const videos = typeof node.querySelectorAll === "function" ? node.querySelectorAll("video") : [];
        if (videos.length > 0) {
          if (videos.length === 1 && videos[0].paused) pendingStarts.set(videos[0], Date.now());
          return;
        }
        node = node.parentElement || node.parentNode || node.host;
      }
    }

    function takeDeferredStart(video) {
      const armedAt = pendingStarts.get(video);
      pendingStarts.delete(video);
      return armedAt !== undefined && Date.now() - armedAt <= ACTIVATION_WINDOW_MS;
    }

    function commitTrustedDispatch(dispatch) {
      if (!dispatch) return;
      for (const video of collectVideos(dispatch.root)) {
        if (!video.paused && !dispatch.alreadyPlaying.has(video)) allowVideo(video);
      }
    }

    function cleanupTrustedDispatch(dispatch) {
      if (!dispatch || dispatch.cleaned) return;
      dispatch.cleaned = true;
      if (dispatch.timer != null && typeof clearTimeout === "function") {
        clearTimeout(dispatch.timer);
      }
      dispatch.timer = null;
      const index = activeTrustedDispatches.indexOf(dispatch);
      if (index !== -1) activeTrustedDispatches.splice(index, 1);
    }

    function beginTrustedDispatch(event, target) {
      const targetRoot = target && typeof target.getRootNode === "function"
        ? target.getRootNode()
        : null;
      const root = targetRoot && targetRoot !== document ? targetRoot : null;
      const alreadyPlaying = new Set();
      for (const video of collectVideos(root)) {
        if (!video.paused) alreadyPlaying.add(video);
      }
      const dispatch = {
        root,
        alreadyPlaying,
        startedAt: Date.now(),
        bubbled: false,
        cleaned: false,
        timer: null,
      };
      if (event && typeof event === "object") dispatchesByEvent.set(event, dispatch);
      activeTrustedDispatches.push(dispatch);
      // Fallback when target stops propagation before window bubble runs:
      // commit transitioned videos and expire at the next macrotask boundary.
      if (typeof setTimeout === "function") {
        dispatch.timer = setTimeout(() => {
          dispatch.timer = null;
          commitTrustedDispatch(dispatch);
          cleanupTrustedDispatch(dispatch);
        }, 0);
      }
    }

    function finishTrustedDispatch(event) {
      if (!event || typeof event !== "object") return;
      const dispatch = dispatchesByEvent.get(event);
      if (!dispatch || dispatch.bubbled) return;
      dispatch.bubbled = true;
      commitTrustedDispatch(dispatch);
      if (dispatch.timer != null && typeof clearTimeout === "function") {
        clearTimeout(dispatch.timer);
        dispatch.timer = null;
      }
      scheduleMicrotask(() => {
        commitTrustedDispatch(dispatch);
        cleanupTrustedDispatch(dispatch);
      });
    }

    function isTrustedVideoActivation(video) {
      const now = Date.now();
      for (const dispatch of activeTrustedDispatches) {
        if (!dispatch.cleaned && !dispatch.alreadyPlaying.has(video) &&
            now - dispatch.startedAt <= STOPPED_PROPAGATION_WINDOW_MS) {
          return true;
        }
      }
      return false;
    }

    function allowVideosFromInteraction(event) {
      if (!event || event.isTrusted !== true) return;
      lastTrustedInputAt = Date.now();
      if ((event.type === "keydown" || event.type === "keyup") &&
          !ACTIVATION_KEYS.has(event.key) && !ACTIVATION_CODES.has(event.code)) return;
      lastTrustedActivationAt = Date.now();
      let eventPath = [];
      if (typeof event.composedPath === "function") {
        try {
          eventPath = event.composedPath();
        } catch {}
      }
      // Outside an open shadow root event.target is only its host.
      const target = eventPath[0] || event.target;
      for (const node of eventPath) allowVideo(node);
      allowVideo(target);
      for (const node of eventPath) watchShadowRoot(node);
      beginTrustedDispatch(event, target);

      const hasPointerCoords =
        (event.type === "pointerdown" || event.type === "mousedown" ||
          (event.type === "click" && event.detail !== 0)) &&
        Number.isFinite(event.clientX) && Number.isFinite(event.clientY) &&
        (event.clientX !== 0 || event.clientY !== 0);
      if (hasPointerCoords) {
        for (const scope of [document, ...eventPath.filter(isOpenShadowRoot)]) {
          if (typeof scope.elementsFromPoint !== "function") continue;
          try {
            for (const node of scope.elementsFromPoint(event.clientX, event.clientY)) {
              allowVideo(node);
            }
          } catch {}
        }
      }

      let cursor = target;
      if (event.type === "keydown" || event.type === "keyup") {
        cursor = document.activeElement || target;
        while (cursor.shadowRoot && cursor.shadowRoot.activeElement) cursor = cursor.shadowRoot.activeElement;
      }
      expectDeferredStart(cursor);
      for (let depth = 0; cursor && depth < 5; depth += 1) {
        const tag = tagOf(cursor);
        if (isMediaControl(cursor)) {
          allowVideosForControl(cursor);
          break;
        }
        if (CONTROL_CONTAINER_BOUNDARIES.has(tag)) break;
        cursor = cursor.parentElement || cursor.parentNode || cursor.host;
      }
    }

    function isUnattendedVideo(video) {
      if (!isVideo(video)) return false;
      if (allowedVideos.has(video)) return false;
      if (video.srcObject != null) return false;
      const muted = Boolean(video.muted || video.defaultMuted || video.volume === 0);
      const looping = Boolean(video.loop);
      if (muted || looping) return true;
      const hasAutoplay = Boolean(
        video.autoplay || (typeof video.hasAttribute === "function" && video.hasAttribute("autoplay")),
      );
      if (!hasAutoplay) return false;
      const userActivated = Boolean(
        typeof navigator !== "undefined" && navigator && navigator.userActivation &&
        navigator.userActivation.hasBeenActive,
      );
      return !userActivated && (Date.now() - lastTrustedActivationAt > ACTIVATION_WINDOW_MS);
    }

    function guardVideo(video) {
      if (!isUnattendedVideo(video)) {
        if (isVideo(video) && !video.paused) attendedVideos.add(video);
        return false;
      }
      try {
        if (video.autoplay) video.autoplay = false;
        if (typeof video.removeAttribute === "function" && typeof video.hasAttribute === "function" &&
            video.hasAttribute("autoplay")) {
          video.removeAttribute("autoplay");
        }
      } catch {}
      if (!video.paused && !pausingVideos.has(video) && typeof video.pause === "function") {
        pausingVideos.add(video);
        try {
          video.pause();
        } catch {} finally {
          pausingVideos.delete(video);
        }
        return true;
      }
      return false;
    }

    function pauseInfiniteAnimations(list) {
      if (!list) return;
      for (const anim of list) {
        try {
          if (!anim || anim.playState !== "running" || typeof anim.pause !== "function") continue;
          const timing = anim.effect && typeof anim.effect.getTiming === "function"
            ? anim.effect.getTiming()
            : null;
          if (timing && timing.iterations === Infinity) anim.pause();
        } catch {}
      }
    }

    function pauseAnimationsIn(scope) {
      try {
        if (typeof scope.getAnimations === "function") pauseInfiniteAnimations(scope.getAnimations());
      } catch {}
    }

    function sweepAnimations() {
      pauseAnimationsIn(document);
      for (const shadowRoot of watchedShadowRoots) pauseAnimationsIn(shadowRoot);
    }

    function onMediaEvent(event) {
      const video = event && event.target;
      if (!isVideo(video)) return;
      if ((event.type === "play" || event.type === "playing") &&
          (isTrustedVideoActivation(video) || takeDeferredStart(video))) {
        allowVideo(video);
        return;
      }
      guardVideo(video);
    }

    function onVolumeChange(event) {
      const video = event && event.target;
      if (!isVideo(video)) return;
      if (!video.muted && video.volume > 0 &&
          Date.now() - lastTrustedActivationAt <= ACTIVATION_WINDOW_MS) {
        allowVideo(video);
      } else if (!video.paused && attendedVideos.has(video) &&
          Date.now() - lastTrustedInputAt <= ACTIVATION_WINDOW_MS) {
        // Muting a video the user is already watching must not stop it.
        allowVideo(video);
      } else {
        guardVideo(video);
      }
    }

    function listenForMedia(scope) {
      for (const type of ["play", "playing", "loadedmetadata", "canplay"]) {
        scope.addEventListener(type, onMediaEvent, true);
      }
      scope.addEventListener("volumechange", onVolumeChange, true);
      scope.addEventListener("animationstart", (event) => {
        const target = event && event.target;
        if (target) pauseAnimationsIn(target);
      }, true);
    }

    function isOpenShadowRoot(node) {
      return Boolean(node && node.nodeType === 11 && node.host);
    }

    // Media and animation events do not leave a shadow root, so each open root
    // needs its own listeners. Closed roots are not reachable and stay as is.
    function watchShadowRoot(node) {
      if (!isOpenShadowRoot(node) || watchedShadowRoots.has(node) ||
          watchedShadowRoots.size >= MAX_WATCHED_SHADOW_ROOTS) return false;
      watchedShadowRoots.add(node);
      if (!listeningShadowRoots.has(node)) {
        listeningShadowRoots.add(node);
        listenForMedia(node);
      }
      for (const video of node.querySelectorAll("video")) guardVideo(video);
      pauseAnimationsIn(node);
      return true;
    }

    // attachShadow() raises no event. Walk a bounded number of elements per
    // sweep and continue where the last one stopped.
    let shadowScanWalker = null;
    let shadowScanScopes = [];
    function scanShadowRoots(budget) {
      if (typeof document.createTreeWalker !== "function") return;
      try {
        for (const shadowRoot of watchedShadowRoots) {
          if (!shadowRoot.host.isConnected) watchedShadowRoots.delete(shadowRoot);
        }
        if (!shadowScanWalker && shadowScanScopes.length === 0) {
          shadowScanScopes = [document, ...watchedShadowRoots];
        }
        for (let left = budget; left > 0; left -= 1) {
          if (!shadowScanWalker) {
            if (shadowScanScopes.length === 0) return;
            shadowScanWalker = document.createTreeWalker(shadowScanScopes.shift(), 1);
          }
          const element = shadowScanWalker.nextNode();
          if (!element) shadowScanWalker = null;
          else if (watchShadowRoot(element.shadowRoot)) shadowScanScopes.push(element.shadowRoot);
        }
      } catch {
        shadowScanWalker = null;
      }
    }

    function sweepPeriodically() {
      scanShadowRoots(SHADOW_SCAN_SWEEP_BUDGET);
      sweepAnimations();
    }

    // Element.animate() and Animation.play() raise no DOM event, and the page's
    // own prototypes are out of reach from this isolated preload. A slow sweep
    // bounds how long such an animation can keep repainting, and stops while the
    // page is hidden.
    let animationSweepTimer = null;
    function syncAnimationSweep() {
      const wanted = document.visibilityState !== "hidden";
      if (wanted && animationSweepTimer === null && typeof setInterval === "function") {
        animationSweepTimer = setInterval(sweepPeriodically, ANIMATION_SWEEP_INTERVAL_MS);
      } else if (!wanted && animationSweepTimer !== null) {
        clearInterval(animationSweepTimer);
        animationSweepTimer = null;
      }
    }

    function sweepDocument() {
      try {
        if (typeof document.querySelectorAll === "function") {
          for (const video of collectVideos(null)) guardVideo(video);
        }
      } catch {}
      scanShadowRoots(SHADOW_SCAN_LOAD_BUDGET);
      sweepAnimations();
      syncAnimationSweep();
    }

    const hostWindow = typeof window !== "undefined" && window ? window : document;
    if (typeof hostWindow.addEventListener === "function") {
      for (const type of ACTIVATION_EVENTS) {
        hostWindow.addEventListener(type, allowVideosFromInteraction, true);
        hostWindow.addEventListener(type, finishTrustedDispatch, false);
      }
      hostWindow.addEventListener("load", sweepDocument);
    }
    if (typeof document.addEventListener === "function") {
      listenForMedia(document);
      document.addEventListener("visibilitychange", sweepDocument);
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", sweepDocument, { once: true });
      }
    }
    if (document.readyState !== "loading") sweepDocument();
  } catch {}
}

function createBrowserSoftwareRedrawGuardSource() {
  return `;(${installBrowserSoftwareRedrawGuard.toString()})(${JSON.stringify(SOFTWARE_COMPOSITING_CHANNEL)},${JSON.stringify(SOFTWARE_REDRAW_GUARD_MARKER)});`;
}

function patchBrowserSoftwareRedrawGuard(source) {
  if (source.includes(SOFTWARE_REDRAW_GUARD_MARKER)) return null;
  if (!BROWSER_PRELOAD_NEEDLES.every(needle => source.includes(needle))) return null;
  if (source.split("codex_desktop:connect-browser-page").length !== 2 ||
      source.split("codex_desktop:get-browser-annotation-api-policy").length !== 2) {
    return null;
  }
  const marker = source.lastIndexOf("\n//# sourceMappingURL=");
  const insertAt = marker === -1 ? source.length : marker;
  return source.slice(0, insertAt) + createBrowserSoftwareRedrawGuardSource() + source.slice(insertAt);
}

function findSecondaryHiddenPredicate(source) {
  const pattern = new RegExp(
    String.raw`(?<hidden>${IDENT})=(?<props>${IDENT})\.standalone\|\|(?:(?<retain>${IDENT})&&)?!\k<props>\.open;`,
    "g",
  );
  const found = [];
  for (const match of source.matchAll(pattern)) {
    const { hidden, props, retain } = match.groups;
    const after = source.slice(match.index, match.index + 1600);
    if (!after.includes(`hidden:${hidden}`)) continue;
    if (!after.includes(`...${props},`)) continue;
    const activity = new RegExp(
      String.raw`(?:(?<retainAlias>${IDENT})=(?:${retain || IDENT})[,;])?(?:(?<hiddenAlias>${IDENT})=${quoteBinding(hidden)}[,;])?${IDENT}=(?:\k<retainAlias>|${retain || IDENT})\?\(0,${IDENT}\.jsx\)\(${IDENT}\.${IDENT},\{mode:(?:\k<hiddenAlias>|${quoteBinding(hidden)})\?"hidden":"visible",children:${IDENT}\}\):!(?:\k<hiddenAlias>|${quoteBinding(hidden)})&&${IDENT}`,
    );
    if (!activity.test(after)) continue;
    found.push({
      start: match.index,
      end: match.index + match[0].length,
      replacement: `${hidden}=${props}.standalone||!${props}.open;`,
      patched: !retain,
    });
  }
  return found;
}

function findFallbackSecondaryBody(source) {
  const pattern = new RegExp(
    String.raw`(?<shown>${IDENT})=(?<open>${IDENT})&&!(?<standalone>${IDENT})[;,][\s\S]{0,160}?(?<result>${IDENT})=(?<retain>${IDENT})\?\(0,${IDENT}\.jsx\)\(${IDENT}\.${IDENT},\{mode:\k<shown>\?"visible":"hidden",children:(?<body>${IDENT})\}\):(?<fallback>!\k<standalone>|\k<shown>)&&\k<body>`,
    "g",
  );
  const found = [];
  for (const match of source.matchAll(pattern)) {
    const { shown, fallback, body } = match.groups;
    const suffix = `:${fallback}&&${body}`;
    const start = match.index + match[0].length - suffix.length;
    found.push({
      start,
      end: match.index + match[0].length,
      replacement: `:${shown}&&${body}`,
      patched: fallback === shown,
    });
  }
  return found;
}

function matchesHiddenSecondaryPaneContract(source) {
  return findSecondaryHiddenPredicate(source).length === 1 &&
    findFallbackSecondaryBody(source).length === 1;
}

function patchHiddenSecondaryPane(source) {
  const secondary = findSecondaryHiddenPredicate(source);
  const fallback = findFallbackSecondaryBody(source);
  if (secondary.length !== 1 || fallback.length !== 1) return null;
  const edits = [secondary[0], fallback[0]].filter(edit => !edit.patched);
  if (edits.length === 0) return source;
  edits.sort((a, b) => b.start - a.start);
  let patched = source;
  for (const edit of edits) {
    patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  }
  return patched;
}

function applyHiddenSecondaryPanePatch(source) {
  const patched = patchHiddenSecondaryPane(source);
  return patched === null ? source : patched;
}

function applyBrowserSoftwareCompositingStatusPatch(extractedDir) {
  const buildDir = path.join(extractedDir, BUILD_DIRECTORY);
  if (!fs.existsSync(buildDir)) return { changed: false, assetNames: [] };
  const owners = [];
  for (const name of fs.readdirSync(buildDir)) {
    if (!name.endsWith(".js") || name === path.basename(PRELOAD)) continue;
    const relative = path.join(BUILD_DIRECTORY, name);
    const source = fs.readFileSync(path.join(extractedDir, relative), "utf8");
    if (!source.includes('"codex_desktop:get-browser-annotation-api-policy"')) continue;
    const patched = patchBrowserSoftwareCompositingStatus(source);
    if (patched !== null || source.includes(SOFTWARE_COMPOSITING_CHANNEL)) owners.push({ relative, patched });
  }
  if (owners.length !== 1 || owners[0].patched === null) return { changed: false, assetNames: [] };
  const [{ relative, patched }] = owners;
  fs.writeFileSync(path.join(extractedDir, relative), patched, "utf8");
  return { changed: true, assetNames: [relative] };
}

function hasSoftwareCompositingHandler(extractedDir) {
  const buildDir = path.join(extractedDir, BUILD_DIRECTORY);
  return fs.readdirSync(buildDir).some(name => {
    if (!name.endsWith(".js") || name === path.basename(PRELOAD)) return false;
    const source = fs.readFileSync(path.join(buildDir, name), "utf8");
    return source.includes(SOFTWARE_COMPOSITING_CHANNEL) && source.includes(SOFTWARE_COMPOSITING_HELPER);
  });
}

function applyBrowserSoftwareRedrawGuardPatch(extractedDir) {
  const file = path.join(extractedDir, PRELOAD);
  if (!fs.existsSync(file)) return { changed: false, assetNames: [] };
  // The guard asks the main process synchronously on every page load. Without
  // the status handler that request has no reply, so leave the preload alone.
  if (!hasSoftwareCompositingHandler(extractedDir)) return { changed: false, assetNames: [] };
  const patched = patchBrowserSoftwareRedrawGuard(fs.readFileSync(file, "utf8"));
  if (patched === null) return { changed: false, assetNames: [] };
  fs.writeFileSync(file, patched, "utf8");
  return { changed: true, assetNames: [PRELOAD] };
}

module.exports = {
  HIDDEN_SECONDARY_PANE_ASSET_NEEDLES,
  SOFTWARE_COMPOSITING_CHANNEL,
  SOFTWARE_REDRAW_GUARD_MARKER,
  applyAnnotationMutationScanPatch,
  applyAnnotationSurfaceObserverPatch,
  applyBrowserRuntimeSnapshotPatch,
  applyBrowserSoftwareCompositingStatusPatch,
  applyBrowserSoftwareRedrawGuardPatch,
  applyHiddenSecondaryPanePatch,
  codexLinuxIsSoftwareCompositing,
  createBrowserSoftwareRedrawGuardSource,
  matchesHiddenSecondaryPaneContract,
  patchAnnotationMutationScans,
  patchAnnotationSurfaceObserver,
  patchBrowserRuntimeSnapshots,
  patchBrowserSoftwareCompositingStatus,
  patchBrowserSoftwareRedrawGuard,
  patchHiddenSecondaryPane,
};
