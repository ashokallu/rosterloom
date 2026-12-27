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
    const cmd = app && app.commandLine;
    if (cmd && typeof cmd.hasSwitch === "function" &&
        (cmd.hasSwitch("disable-gpu") || cmd.hasSwitch("disable-gpu-compositing"))) return true;
  } catch {}
  try {
    const status = app && typeof app.getGPUFeatureStatus === "function"
      ? app.getGPUFeatureStatus()
      : null;
    if (typeof status?.gpu_compositing === "string") {
      if (status.gpu_compositing.startsWith("enabled")) return false;
      if (/^(disabled|unavailable)_/.test(status.gpu_compositing)) return true;
    }
  } catch {}
  // Electron can report no status before gpu-info-update.
  return null;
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

function installBrowserSoftwareRedrawGuard(channel, marker, activate) {
  try {
    if (globalThis[marker] || typeof document === "undefined" || !document) return;
    const electron = typeof require === "function" ? require("electron") : null;
    const ipc = electron?.ipcRenderer;
    if (typeof ipc?.sendSync !== "function") return;
    globalThis[marker] = "checking";
    let attempts = 0;
    let timer = null;
    let listening = false;

    function check() {
      timer = null;
      if (document.visibilityState !== "hidden") {
        let status;
        try { status = ipc.sendSync(channel); } catch {}
        if (status === true || status === false) {
          if (listening) document.removeEventListener("visibilitychange", onVisibility);
          globalThis[marker] = status === true && activate() ? "active" : "inactive";
          return;
        }
        if (++attempts < 6) timer = setTimeout(check, 500);
      }
      if (!listening) {
        document.addEventListener("visibilitychange", onVisibility);
        listening = true;
      }
    }

    function onVisibility(event) {
      if (event.isTrusted !== true) return;
      if (timer !== null) clearTimeout(timer);
      attempts = 0;
      check();
    }
    check();
  } catch {}
}

function startBrowserSoftwareRedrawGuard() {
  try {
    const ACTIVATION_WINDOW_MS = 1500;
    const REDRAW_SWEEP_INTERVAL_MS = 2000;
    const DECORATIVE_RESTART_WINDOW_MS = 2500;
    const MAX_TRACKED_VIDEOS = 512;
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
    const VOLUME_KEYS = new Set(["ArrowDown", "ArrowUp", "AudioVolumeDown", "AudioVolumeUp", "AudioVolumeMute"]);
    const CONTROL_CONTAINER_BOUNDARIES = new Set(["BODY", "HTML", "MAIN", "ARTICLE", "SECTION"]);
    const CONTROL_INPUT_TYPES = new Set(["button", "submit", "reset", "image", "range", "checkbox", "radio"]);
    const MEDIA_TESTID = /video|play|pause|mute|unmute|sound|volume|scrubber|gif|player/i;
    const MEDIA_LABEL = /\b(?:play|pause|mute|unmute|sound|audio|volume|video|gif|captions|fullscreen)\b/i;
    const MEDIA_CLASS = /\b(?:video-js|vjs-play-control|vjs-big-play-button|html5-video-player|ytp-)/i;
    const INTERACTIVE_ANCESTOR = "a[href],button,input,select,textarea,summary,video,audio,canvas," +
      "[contenteditable],[tabindex],[role=button],[role=link],[role=switch]," +
      "[role=slider],[role=progressbar],[aria-live]";

    const allowedVideos = new WeakSet();
    const pausingVideos = new WeakSet();
    const suppressedAutoplay = new WeakMap();
    const pendingStarts = new WeakMap();
    const pendingMutes = new WeakMap();
    const mutedPlayback = new WeakMap();
    const playingVideos = new Set();
    const watchedShadowRoots = new Set();
    const listeningShadowRoots = new WeakSet();
    const decorativeStarts = new WeakMap();
    let lastGuestActivityAt = -Infinity;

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

    function collectVideos() {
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
      allowedVideos.add(video);
      suppressedAutoplay.delete(video);
      pendingStarts.delete(video);
      pendingMutes.delete(video);
      mutedPlayback.delete(video);
      playingVideos.delete(video);
    }

    function authorizeVideo(video) {
      if (!isVideo(video) || video.isConnected === false) return;
      if (video.paused || video.ended) pendingStarts.set(video, Date.now());
      else allowVideo(video);
    }

    function parentOf(node) {
      return node?.parentElement || node?.parentNode || node?.host;
    }

    function isTypingTarget(node) {
      const tag = tagOf(node);
      const role = attrOf(node, "role");
      return node?.isContentEditable || tag === "TEXTAREA" || role === "textbox" || role === "searchbox" ||
        (tag === "INPUT" && !CONTROL_INPUT_TYPES.has(node.type || attrOf(node, "type")));
    }

    function isControl(node) {
      const tag = tagOf(node);
      const role = attrOf(node, "role");
      return tag === "BUTTON" || tag === "INPUT" || tag === "A" || tag === "SUMMARY" ||
        role === "button" || role === "link" || role === "slider" || role === "switch";
    }

    function videoForControl(control, mediaControl) {
      const references = attrOf(control, "aria-controls").trim();
      if (references) {
        // ID references are local to the control's own document or shadow root.
        const root = control.getRootNode?.() || document;
        const videos = new Set();
        for (const id of references.split(/\s+/)) {
          const linked = root.getElementById?.(id);
          if (isVideo(linked)) videos.add(linked);
          else if (mediaControl || isMediaControl(linked)) {
            for (const video of linked?.querySelectorAll?.("video") || []) videos.add(video);
          }
          if (videos.size > 1) return null;
        }
        return videos.values().next().value;
      }

      // A plain or localized button can start the one paused video in its
      // nearest local container, including when it is nested in a control bar.
      const parent = parentOf(control);
      let box = mediaControl ? control : parent;
      for (let depth = 0; box && depth < 6; depth += 1) {
        const tag = tagOf(box);
        const boundary = CONTROL_CONTAINER_BOUNDARIES.has(tag);
        // A semantic player wrapper can pair siblings without opening up an
        // ancestor search through the surrounding article or section.
        if (boundary && !(box === parent && (tag === "ARTICLE" || tag === "SECTION"))) return null;
        const videos = box.querySelectorAll?.("video");
        if (videos?.length) {
          if (videos.length !== 1) return null;
          const video = videos[0];
          return parentOf(video) === box || (!boundary && (mediaControl || video.paused)) ? video : null;
        }
        if (boundary) return null;
        box = parentOf(box);
      }
      return null;
    }

    function isUnmodifiedKeyDown(event) {
      return event.type === "keydown" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        document.visibilityState !== "hidden";
    }

    function isVolumeKey(event) {
      return VOLUME_KEYS.has(event.key) || VOLUME_KEYS.has(event.code);
    }

    function videoSource(video) {
      return video.src || video.currentSrc || "";
    }

    function isVideoVisible(video) {
      if (typeof video.checkVisibility === "function" &&
          !video.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const bounds = video.getBoundingClientRect?.();
      return bounds && bounds.width > 0 && bounds.height > 0 &&
        bounds.right > 0 && bounds.bottom > 0 && bounds.left < window.innerWidth && bounds.top < window.innerHeight;
    }

    function rememberMuteShortcut(event) {
      if (!isUnmodifiedKeyDown(event) || !(event.code === "KeyM" || event.key === "m" || isVolumeKey(event))) return;
      const watched = collectVideos().filter(video =>
        video.isConnected !== false && !video.paused && !video.ended && !video.muted && video.volume > 0 && isVideoVisible(video));
      if (watched.length !== 1) return;
      const [video] = watched;
      pendingMutes.set(video, { at: Date.now(), source: videoSource(video) });
    }

    function authorizeBodyShortcut(event, target) {
      if (document.activeElement !== target || !isUnmodifiedKeyDown(event) || event.repeat) return;
      const playKey = event.code === "KeyK" || event.key === "k" ||
        event.key === "MediaPlay" || event.key === "MediaPlayPause";
      if (!playKey) return;
      const videos = collectVideos().filter(video => video.isConnected !== false);
      if (videos.length !== 1) return;
      const [video] = videos;
      if (video.paused && video.srcObject == null && isVideoVisible(video)) authorizeVideo(video);
    }

    function allowVideosFromInteraction(event) {
      if (!event || event.isTrusted !== true) return;
      lastGuestActivityAt = Date.now();
      const keyboard = event.type === "keydown" || event.type === "keyup";
      const volumeKey = keyboard && isVolumeKey(event);
      if (keyboard && !volumeKey && !ACTIVATION_KEYS.has(event.key) && !ACTIVATION_CODES.has(event.code)) return;
      const activatesButton = !keyboard || event.key === "Enter" || event.key === " " ||
        event.key === "Spacebar" || event.code === "Enter" || event.code === "NumpadEnter" || event.code === "Space";
      let eventPath = [];
      if (typeof event.composedPath === "function") {
        try {
          eventPath = event.composedPath();
        } catch {}
      }
      // Outside an open shadow root event.target is only its host.
      let target = eventPath[0] || event.target;
      if (keyboard && !eventPath.length) {
        target = document.activeElement || target;
        while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
      }
      if (isTypingTarget(target) || isTypingTarget(event.target) || eventPath.some(isTypingTarget)) return;
      for (const node of eventPath) watchShadowRoot(node);
      const directVideo = isVideo(target) ? target : eventPath.find(isVideo);
      if (directVideo) {
        authorizeVideo(directVideo);
        return;
      }
      if (target === document.body) {
        if (document.activeElement === target) rememberMuteShortcut(event);
        authorizeBodyShortcut(event, target);
        return;
      }

      const controls = [];
      for (let control = target, depth = 0; control && depth < 5; control = parentOf(control), depth += 1) {
        if (CONTROL_CONTAINER_BOUNDARIES.has(tagOf(control)) || isTypingTarget(control)) break;
        controls.push(control);
      }
      // A decorative icon's media hint cannot override its button's exact target.
      const owner = controls.find(control => isControl(control) || attrOf(control, "aria-controls"));
      if (owner && attrOf(owner, "aria-controls")) {
        const video = videoForControl(owner, isMediaControl(owner));
        if (video) authorizeVideo(video);
        return;
      }

      let handledControl = false;
      for (const control of controls) {
        const mediaControl = isMediaControl(control);
        const linked = Boolean(attrOf(control, "aria-controls"));
        const interactive = isControl(control);
        if (mediaControl || linked || interactive) {
          handledControl = true;
          const button = ["BUTTON", "INPUT"].includes(tagOf(control)) || attrOf(control, "role") === "button";
          if (mediaControl || linked || (activatesButton && button)) {
            const video = videoForControl(control, mediaControl);
            if (video) {
              authorizeVideo(video);
              return;
            }
          }
          if (linked || (mediaControl && interactive)) return;
        }
      }
      rememberMuteShortcut(event);
      if (handledControl) return;
      const hasPointerCoords =
        (event.type === "pointerdown" || event.type === "mousedown" ||
          (event.type === "click" && event.detail !== 0)) &&
        Number.isFinite(event.clientX) && Number.isFinite(event.clientY) &&
        (event.clientX !== 0 || event.clientY !== 0);
      if (hasPointerCoords) {
        for (const scope of [document, ...eventPath.filter(isOpenShadowRoot)]) {
          if (typeof scope.elementsFromPoint !== "function") continue;
          try {
            const stack = scope.elementsFromPoint(event.clientX, event.clientY);
            const overlay = stack.indexOf(target);
            if (overlay !== -1 && isVideo(stack[overlay + 1])) {
              authorizeVideo(stack[overlay + 1]);
              return;
            }
          } catch {}
        }
      }

    }

    function hasAutoplay(video) {
      return Boolean(
        video.autoplay || (typeof video.hasAttribute === "function" && video.hasAttribute("autoplay")),
      );
    }

    function autoplayWasSuppressed(video, source) {
      const previous = suppressedAutoplay.get(video);
      if (previous === undefined) return false;
      // A <source> can be selected after the initial sweep strips autoplay.
      if (source && previous === "") suppressedAutoplay.set(video, source);
      else if (source && previous !== source) {
        suppressedAutoplay.delete(video);
        return false;
      }
      return true;
    }

    function guardVideo(video) {
      if (!isVideo(video) || document.visibilityState === "hidden") return false;
      if (video.isConnected === false) {
        playingVideos.delete(video);
        pendingMutes.delete(video);
        mutedPlayback.delete(video);
        return false;
      }
      const armedAt = pendingStarts.get(video);
      if (armedAt !== undefined) {
        if (Date.now() - armedAt <= ACTIVATION_WINDOW_MS) {
          if (!video.paused && !video.ended) allowVideo(video);
          return false;
        }
        pendingStarts.delete(video);
      }
      const source = videoSource(video);
      const mutedSource = mutedPlayback.get(video);
      if (mutedSource !== undefined && mutedSource !== source) mutedPlayback.delete(video);
      const watchedMute = mutedSource === source;
      if (video.paused || video.ended || allowedVideos.has(video) || watchedMute || video.srcObject != null) {
        playingVideos.delete(video);
      } else if (playingVideos.size < MAX_TRACKED_VIDEOS) {
        playingVideos.add(video);
      }
      if (allowedVideos.has(video) || watchedMute || video.srcObject != null) return false;
      const autoplay = hasAutoplay(video);
      // Removing the attribute must not make a script retry look intentional.
      if (autoplay) suppressedAutoplay.set(video, source);
      const suppressed = autoplayWasSuppressed(video, source);
      const silent = video.muted || video.volume === 0;
      const pendingMute = pendingMutes.get(video);
      if (silent && pendingMute) {
        pendingMutes.delete(video);
        const elapsed = Date.now() - pendingMute.at;
        if (pendingMute.source === source && elapsed >= 0 && elapsed <= ACTIVATION_WINDOW_MS &&
            !video.paused && !video.ended && !suppressed && !video.loop) {
          mutedPlayback.set(video, source);
          playingVideos.delete(video);
          return false;
        }
      }
      if (!suppressed && !silent && !video.defaultMuted && !video.loop) return false;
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
        if (video.paused) playingVideos.delete(video);
        return true;
      }
      return false;
    }

    function pauseContinuousAnimations(list, repeated) {
      if (!list) return;
      for (const anim of list) {
        try {
          if (!anim || anim.playState !== "running" || typeof anim.pause !== "function") continue;
          // Scroll- and view-driven timelines are part of the page's interaction.
          if (anim.timeline && document.timeline && anim.timeline !== document.timeline) continue;
          const timing = anim.effect && typeof anim.effect.getTiming === "function"
            ? anim.effect.getTiming()
            : null;
          const repeatedDecoration = repeated && anim.animationName === repeated.animationName &&
            (anim.effect?.pseudoElement || "") === (repeated.pseudoElement || "");
          if (timing?.iterations === Infinity || repeatedDecoration) anim.pause();
        } catch {}
      }
    }

    function pauseAnimationsIn(scope, repeated) {
      if (document.visibilityState === "hidden") return;
      try {
        if (typeof scope.getAnimations === "function") {
          pauseContinuousAnimations(scope.getAnimations(), repeated);
        } else if (isOpenShadowRoot(scope)) {
          for (const child of scope.children || []) {
            pauseContinuousAnimations(child.getAnimations({ subtree: true }));
          }
        }
      } catch {}
    }

    function isDecorativeTarget(target) {
      let decorative = false;
      for (let node = target; typeof node?.closest === "function"; node = node.getRootNode?.()?.host) {
        if (node.isContentEditable || node.closest(INTERACTIVE_ANCESTOR)) return false;
        decorative ||= Boolean(node.closest('[aria-hidden="true"]'));
      }
      return decorative && !target.querySelector?.(INTERACTIVE_ANCESTOR);
    }

    function onAnimationStart(event) {
      const target = event?.target;
      if (!target || document.visibilityState === "hidden") return;
      let repeated = null;
      if (event.isTrusted === true && event.animationName && isDecorativeTarget(target)) {
        const now = Date.now();
        const last = decorativeStarts.get(target);
        const count = last?.name === event.animationName && last.pseudo === event.pseudoElement &&
          now - last.at <= DECORATIVE_RESTART_WINDOW_MS ? last.count + 1 : 1;
        decorativeStarts.set(target, { name: event.animationName, pseudo: event.pseudoElement, at: now, count });
        if (count >= 3 && now - lastGuestActivityAt > ACTIVATION_WINDOW_MS) repeated = event;
      }
      pauseAnimationsIn(target, repeated);
    }

    function sweepAnimations() {
      pauseAnimationsIn(document);
      for (const shadowRoot of watchedShadowRoots) pauseAnimationsIn(shadowRoot);
    }

    function listenForMedia(scope) {
      scope.addEventListener("play", event => {
        pendingMutes.delete(event.target);
        mutedPlayback.delete(event.target);
        guardVideo(event.target);
      }, true);
      for (const type of ["playing", "loadedmetadata", "canplay", "volumechange"]) {
        scope.addEventListener(type, event => guardVideo(event.target), true);
      }
      for (const type of ["pause", "ended", "emptied"]) {
        scope.addEventListener(type, event => {
          playingVideos.delete(event.target);
          pendingMutes.delete(event.target);
          mutedPlayback.delete(event.target);
        }, true);
      }
      scope.addEventListener("animationstart", onAnimationStart, true);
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
      for (const video of playingVideos) guardVideo(video);
      scanShadowRoots(SHADOW_SCAN_SWEEP_BUDGET);
      sweepAnimations();
    }

    // Element.animate() and Animation.play() raise no DOM event, and the page's
    // own prototypes are out of reach from this isolated preload. A slow sweep
    // bounds how long such an animation can keep repainting. The same sweep
    // catches playback that becomes unattended without another media event.
    let redrawSweepTimer = null;
    function syncRedrawSweep() {
      const wanted = document.visibilityState !== "hidden";
      if (wanted && redrawSweepTimer === null && typeof setInterval === "function") {
        redrawSweepTimer = setInterval(sweepPeriodically, REDRAW_SWEEP_INTERVAL_MS);
      } else if (!wanted && redrawSweepTimer !== null) {
        clearInterval(redrawSweepTimer);
        redrawSweepTimer = null;
      }
    }

    function sweepDocument() {
      syncRedrawSweep();
      if (document.visibilityState === "hidden") return;
      try {
        if (typeof document.querySelectorAll === "function") {
          for (const video of collectVideos()) guardVideo(video);
        }
      } catch {}
      scanShadowRoots(SHADOW_SCAN_LOAD_BUDGET);
      sweepAnimations();
    }

    const hostWindow = typeof window !== "undefined" && window ? window : document;
    if (typeof hostWindow.addEventListener === "function") {
      for (const type of ACTIVATION_EVENTS) {
        hostWindow.addEventListener(type, allowVideosFromInteraction, true);
      }
      for (const type of ["pointermove", "touchmove", "wheel", "scroll"]) {
        hostWindow.addEventListener(type, event => {
          if (event.isTrusted === true) lastGuestActivityAt = Date.now();
        }, { capture: true, passive: true });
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
    return true;
  } catch {}
}

function createBrowserSoftwareRedrawGuardSource() {
  return `;(${installBrowserSoftwareRedrawGuard.toString()})(${JSON.stringify(SOFTWARE_COMPOSITING_CHANNEL)},${JSON.stringify(SOFTWARE_REDRAW_GUARD_MARKER)},${startBrowserSoftwareRedrawGuard.toString()});`;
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
