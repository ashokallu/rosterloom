"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  findMatchingBrace,
} = require("../../scripts/patches/lib/minified-js.js");
const { recordStrategy } = require("../../scripts/patches/strategy-telemetry.js");
const JS_IDENT = "[A-Za-z_$][\\w$]*";
// rspack references imported bindings as member chains such as `x.It`.
const JS_MEMBER = `${JS_IDENT}(?:\\.${JS_IDENT})*`;
// rspack CSS modules emit `.Name-hash` class names and `name-hash` keyframes.
const CSS_HASH = "[A-Za-z0-9_-]+";

// The sidebar nav scroll container lets its scrollbar gutter toggle between 0
// and 7px. Every toggle re-wraps the nav titles, which changes the content
// height, which brings the scrollbar back: a self-sustaining ~12Hz loop that
// slides the whole nav column sideways. Reserving the gutter unconditionally
// keeps the content width constant, so the column can no longer reflow itself.
// `scrollbar-gutter: stable` is the standard fix for exactly this feedback.
const SIDEBAR_STYLE =
  '{scrollbarGutter:"stable",animationName:"none",animationTimeline:"auto","--bottom-fade":"calc(var(--spacing) * 10)"}';

// Releases of this workaround that shipped before the gutter fix. A bundle
// that an earlier build already patched still carries one of these, so the
// patch has to upgrade it in place rather than skip it.
const LEGACY_SIDEBAR_STYLES = [
  '{animationName:"none",animationTimeline:"auto","--bottom-fade":"calc(var(--spacing) * 10)"}',
];

const SIDEBAR_ASSET_NEEDLES = [".sidebarScroll,className:", "skipRepeatReveal", "[contain:layout_paint]"];
const TAB_ASSET_NEEDLES = [".render({disabled:", "animateLayout:", "animatePosition:"];
const MARKDOWN_STYLESHEET_NEEDLES = ["[data-markdown-animated]", ".FadeListDecoration-", ".ImageEnter-"];
const WEBVIEW_STYLESHEET_DIRECTORIES = ["", "async"];
// The integrated browser hosts a live page inside an Electron <webview>. On a
// guest without accelerated 3D that page is rasterised by the same software
// compositor as the app, so a site's backdrop filters can consume much of the
// frame budget. The browser page preload applies the workaround in the hosted
// document.
const BROWSER_PAGE_PRELOAD_RELATIVE_PATH = path.join(".vite", "build", "browser-page-preload.js");
const BROWSER_PAGE_PRELOAD_NEEDLES = ["browser-page-preload", "browser-sidebar-runtime"];
const BROWSER_PAGE_PERFORMANCE_STYLE_ID = "codex-linux-browser-page-performance-v1";
const BROWSER_PAGE_PERFORMANCE_CSS = [
  "*,*::before,*::after{",
  "backdrop-filter:none!important;",
  "-webkit-backdrop-filter:none!important;",
  "}",
].join("");
const BROWSER_PAGE_PERFORMANCE_INJECTOR = [
  ";(()=>{try{",
  `var id=${JSON.stringify(BROWSER_PAGE_PERFORMANCE_STYLE_ID)};`,
  `var css=${JSON.stringify(BROWSER_PAGE_PERFORMANCE_CSS)};`,
  "var install=function(){try{",
  "if(!document||!document.documentElement)return;",
  "if(document.getElementById(id))return;",
  'var s=document.createElement("style");',
  "s.id=id;",
  "s.textContent=css;",
  "(document.head||document.documentElement).appendChild(s);",
  "}catch(e){}};",
  "install();",
  'if(document.readyState==="loading"){',
  'document.addEventListener("DOMContentLoaded",install,{once:true});',
  "}",
  "}catch(e){}})();",
].join("");
const SIDEBAR_WARNING =
  "WARN: Could not uniquely identify the main sidebar scroll container — skipping Linux sidebar scroll performance patch";
const TAB_WARNING =
  "WARN: Could not uniquely identify the current app-shell tab layout contract — skipping Linux tab layout performance patch";
const MARKDOWN_WARNING =
  "WARN: Could not uniquely identify the streaming Markdown animation contract — skipping Linux Markdown animation performance patch";
const BROWSER_PAGE_WARNING =
  "WARN: Could not identify the browser page preload — skipping Linux browser page performance patch";

function markdownRules(source) {
  const root = (group) => `\\.MarkdownRoot-${group}\\[data-markdown-animated\\]`;
  // Inline blocks always fade; list items, table rows and blockquotes fade
  // only outside adaptive streaming roots.
  // The current stylesheet minifier expands each selector instead of
  // grouping the descendants with `:is(...)`.
  const adaptive = `${root("\\2")}:where\\(:not\\(\\.AdaptiveStreaming-(${CSS_HASH})\\)\\)`;
  const fadeSelector =
    `${root(`(${CSS_HASH})`)} \\.FadeIn-${CSS_HASH},` +
    `${root("\\2")} \\.HorizontalRule-${CSS_HASH},` +
    `${adaptive} \\.ListItem-${CSS_HASH},` +
    `${root("\\2")}:where\\(:not\\(\\.AdaptiveStreaming-\\3\\)\\) \\.TableRow-${CSS_HASH},` +
    `${root("\\2")}:where\\(:not\\(\\.AdaptiveStreaming-\\3\\)\\) \\.Blockquote-${CSS_HASH}`;
  const unpatched = new RegExp(
    `(${fadeSelector})\\{opacity:1;animation:var\\(--motion-fade-in\\) (?<timing>[^{};]+) both;animation-delay:var\\(--fade-delay,0s\\)\\}` +
      `(${root("\\2")} \\.FadeListDecoration-${CSS_HASH}::marker)\\{animation:fade-in-marker-${CSS_HASH} \\k<timing> forwards;animation-delay:var\\(--fade-delay,0s\\)\\}`,
    "gu",
  );
  const patched = new RegExp(
    `(${fadeSelector})\\{opacity:1;animation:none\\}` +
      `(${root("\\2")} \\.FadeListDecoration-${CSS_HASH}::marker)\\{animation:none\\}`,
    "gu",
  );
  const imageRule = (rootHash) =>
    `${root(rootHash)} \\.ImageEnter-${CSS_HASH}\\{transform-origin:50%;animation:\\.18s ease-out both image-enter-${CSS_HASH}\\}`;
  const candidates = [];
  for (const match of source.matchAll(unpatched)) {
    const tail = source.slice(match.index + match[0].length, match.index + match[0].length + 1000);
    const image = tail.match(new RegExp(`^([\\s\\S]*?)(${imageRule(match[2])})`, "u"));
    if (image == null) continue;
    candidates.push({
      start: match.index,
      end: match.index + match[0].length + image[0].length,
      patched: false,
      replacement: `${match[1]}{opacity:1;animation:none}${match[5]}{animation:none}${image[1]}${image[2]}`,
    });
  }
  for (const match of source.matchAll(patched)) {
    const tail = source.slice(match.index + match[0].length, match.index + match[0].length + 1000);
    const image = tail.match(new RegExp(`^[\\s\\S]*?${imageRule(match[2])}`, "u"));
    if (image != null) candidates.push({ start: match.index, end: match.index + match[0].length + image[0].length, patched: true, replacement: match[0] + image[0] });
  }
  return candidates;
}

function matchesLinuxMarkdownAnimationPerformanceContract(source) {
  return markdownRules(source).length === 1;
}

function applyLinuxMarkdownAnimationPerformancePatch(source) {
  const candidates = markdownRules(source);
  if (candidates.length === 1) {
    const candidate = candidates[0];
    return candidate.patched
      ? source
      : source.slice(0, candidate.start) + candidate.replacement + source.slice(candidate.end);
  }
  if (MARKDOWN_STYLESHEET_NEEDLES.every((needle) => source.includes(needle))) {
    console.warn(MARKDOWN_WARNING);
  }
  return source;
}

function listWebviewStylesheets(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const names = [];
  for (const directory of WEBVIEW_STYLESHEET_DIRECTORIES) {
    const dir = path.join(assetsDir, directory);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".css")) {
        names.push(directory === "" ? entry.name : `${directory}/${entry.name}`);
      }
    }
  }
  return names.sort();
}

// rspack duplicates a CSS module into every async stylesheet of the chunk
// groups that use it, so the Markdown rules occur once in each of several
// CSS files. The webview-asset phase indexes scripts only; this workaround
// discovers the stylesheets itself and patches all of them or none.
function applyLinuxMarkdownAnimationStylesheetPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const owners = listWebviewStylesheets(extractedDir)
    .map((assetName) => ({ assetName, source: fs.readFileSync(path.join(assetsDir, assetName), "utf8") }))
    .filter(({ source }) => MARKDOWN_STYLESHEET_NEEDLES.every((needle) => source.includes(needle)));
  const drifted = owners.filter(({ source }) => !matchesLinuxMarkdownAnimationPerformanceContract(source));
  if (owners.length === 0 || drifted.length > 0) {
    console.warn(
      `WARN: Could not identify the streaming Markdown animation stylesheets in ${assetsDir} ` +
        `(${owners.length} found, ${drifted.length} drifted${drifted.length ? `: ${drifted.map(({ assetName }) => assetName).join(", ")}` : ""}) — skipping Markdown animation performance workaround`,
    );
    return { changed: false, assetNames: [] };
  }
  const writes = owners
    .map(({ assetName, source }) => ({ assetName, source, patched: applyLinuxMarkdownAnimationPerformancePatch(source) }))
    .filter(({ source, patched }) => patched !== source);
  for (const { assetName, patched } of writes) {
    fs.writeFileSync(path.join(assetsDir, assetName), patched, "utf8");
  }
  return { changed: writes.length > 0, assetNames: writes.map(({ assetName }) => assetName) };
}

function applyLinuxImageSheetBackdropStylesheetPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const selector = String.raw`\.imageSheetOverlay-[A-Za-z0-9_-]+\.codex-dialog-overlay`;
  const owner = new RegExp(selector, "u");
  const original = new RegExp(`(${selector})\\{--tw-backdrop-blur:blur\\([^;]+;backdrop-filter:[^{}]+\\}`, "gu");
  const replacement = "{background-color:rgb(0 0 0 / .72);backdrop-filter:none}";
  const patched = new RegExp(selector + String.raw`\{background-color:rgb\(0 0 0 / \.72\);backdrop-filter:none\}`, "u");
  const writes = [];
  for (const assetName of listWebviewStylesheets(extractedDir)) {
    const assetPath = path.join(assetsDir, assetName);
    const source = fs.readFileSync(assetPath, "utf8");
    if (!owner.test(source)) continue;
    const matches = [...source.matchAll(original)];
    if (matches.length === 1) {
      writes.push({ assetName, assetPath, patched: source.replace(original, `$1${replacement}`) });
    } else if (matches.length !== 0 || !patched.test(source)) {
      console.warn("WARN: Attachment editor backdrop style changed; skipping its performance workaround");
      return { changed: false, assetNames: [] };
    }
  }
  for (const { assetPath, patched } of writes) fs.writeFileSync(assetPath, patched, "utf8");
  return { changed: writes.length > 0, assetNames: writes.map(({ assetName }) => assetName) };
}

// A guest without accelerated 3D renders every backdrop-filter blur on the
// CPU. On a VMware guest without 3D acceleration the composer blur alone kept
// one core busy and dropped the UI to roughly ten frames per second on a
// 7.7 MP window, so drop backdrop blurs from the upstream stylesheets.
// These variables are dedicated blur layers in the signed webview. Other
// backdrop variables (brightness, saturation, and so on) stay intact.
const BACKDROP_BLUR_VARIABLES = new Set([
  "--composer-layout-surface-backdrop-filter",
  "--popcorn-presentation-thumbnail-backdrop-filter",
  "--tw-backdrop-blur",
  // The browser window type, the modal surfaces and the image viewer declare
  // their blur in a custom property, so the declaration itself never names
  // `blur(` and used to survive the sweep.
  "--menu-backdrop-filter",
  "--modal-backdrop-fade-filter",
  "--dialog-backdrop-fade-filter",
  "--image-viewer-transparent-backdrop-filter",
]);
const CSS_TOKENS = /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[-a-z_][\w-]*\(|[(){};]/giu;
const CSS_OPEN_FUNCTION = /^(?:[-a-z_][\w-]*)?\($/iu;
const CSS_DECLARATION = /^((?:\s|\/\*[\s\S]*?\*\/)*)([-\w]+)(\s*:\s*)([\s\S]*)$/u;

function withoutBackdropBlur(value, property) {
  const priority = value.match(/\s*!\s*important(?:\s|\/\*[\s\S]*?\*\/)*$/iu)?.[0] ?? "";
  const filters = value.slice(0, value.length - priority.length);
  let depth = 0;
  let start = 0;
  let name = "";
  let copied = 0;
  let result = "";
  for (const { 0: token, index } of filters.matchAll(CSS_TOKENS)) {
    if (CSS_OPEN_FUNCTION.test(token)) {
      if (depth++ === 0) {
        start = index;
        name = token.toLowerCase();
      }
    } else if (token === ")" && depth > 0 && --depth === 0) {
      const end = index + 1;
      const variable = name === "var("
        ? filters.slice(start, end).match(/^var\(\s*(--[\w-]+)\s*(?:,\s*(?:none\s*)?)?\)$/iu)?.[1]
        : undefined;
      if (name === "blur(" || BACKDROP_BLUR_VARIABLES.has(variable)) {
        result += filters.slice(copied, start);
        copied = end;
      }
    }
  }
  if (copied === 0) return value;
  const remaining = (result + filters.slice(copied)).trim();
  if (remaining.replace(/\/\*[\s\S]*?\*\//gu, "").trim()) return remaining + priority;
  return (property === "--tw-backdrop-blur" ? " " : "none") + priority;
}

function patchBackdropBlurStylesheet(source) {
  let matched = false;
  if (!/backdrop-filter|--tw-backdrop-blur/iu.test(source)) return { source, matched };
  let depth = 0;
  let start = 0;
  let copied = 0;
  let result = "";
  for (const { 0: token, index } of source.matchAll(CSS_TOKENS)) {
    if (CSS_OPEN_FUNCTION.test(token)) {
      depth += 1;
    } else if (token === ")" && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && (token === ";" || token === "}" || token === "{")) {
      const declaration = token === "{" ? null : source.slice(start, index).match(CSS_DECLARATION);
      if (declaration) {
        const [, space, name, colon, value] = declaration;
        const property = name.toLowerCase();
        if (property === "backdrop-filter" || property === "-webkit-backdrop-filter" ||
            BACKDROP_BLUR_VARIABLES.has(name)) {
          matched = true;
          const patched = withoutBackdropBlur(value, property);
          if (patched !== value) {
            result += source.slice(copied, start) + space + name + colon + patched;
            copied = index;
          }
        }
      }
      start = index + 1;
    }
  }
  return { source: copied === 0 ? source : result + source.slice(copied), matched };
}

function applyLinuxBackdropBlurStylesheetPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const writes = [];
  let matched = false;
  for (const assetName of listWebviewStylesheets(extractedDir)) {
    const assetPath = path.join(assetsDir, assetName);
    const source = fs.readFileSync(assetPath, "utf8");
    const rewritten = patchBackdropBlurStylesheet(source);
    matched ||= rewritten.matched;
    const patched = rewritten.source;
    if (patched !== source) writes.push({ assetName, assetPath, patched });
  }
  if (!matched) console.warn("WARN: No backdrop-filter declarations found; skipping the backdrop blur workaround");
  for (const { assetPath, patched } of writes) fs.writeFileSync(assetPath, patched, "utf8");
  return { changed: writes.length > 0, assetNames: writes.map(({ assetName }) => assetName) };
}

// The integrated browser renders a live page inside an Electron <webview>, and
// that page is rasterised by the same software compositor as the app. The
// stylesheet sweep above cannot reach it: the hosted page is a separate
// document whose styles come from the site itself. The browser page preload
// applies the backdrop-filter rule inside the document. Page animation and
// transition timing are left to the site because scripts can depend on them.
function applyLinuxBrowserPagePerformancePatch(extractedDir) {
  const preloadPath = path.join(extractedDir, BROWSER_PAGE_PRELOAD_RELATIVE_PATH);
  if (!fs.existsSync(preloadPath)) {
    console.warn(BROWSER_PAGE_WARNING);
    return { changed: false, assetNames: [] };
  }
  const source = fs.readFileSync(preloadPath, "utf8");
  if (source.includes(BROWSER_PAGE_PERFORMANCE_STYLE_ID)) {
    return { changed: false, assetNames: [] };
  }
  if (!BROWSER_PAGE_PRELOAD_NEEDLES.every((needle) => source.includes(needle))) {
    console.warn(BROWSER_PAGE_WARNING);
    return { changed: false, assetNames: [] };
  }
  // Keep the source map comment last so the bundle stays loadable as shipped.
  const marker = source.lastIndexOf("\n//# sourceMappingURL=");
  const insertAt = marker === -1 ? source.length : marker;
  const patched = source.slice(0, insertAt) + BROWSER_PAGE_PERFORMANCE_INJECTOR + source.slice(insertAt);
  fs.writeFileSync(preloadPath, patched, "utf8");
  return { changed: true, assetNames: [BROWSER_PAGE_PRELOAD_RELATIVE_PATH] };
}

function layoutAnimationFlags(source) {
  // Official 26.1204 dropped the `isPresented` tab prop; keep it optional so
  // both the 26.1201 and current render calls resolve to the same flag.
  const pattern = new RegExp(
    `(?<prefix>(?<tab>${JS_IDENT})\\.render\\(\\{disabled:\\k<tab>\\.disabled,isActive:${JS_IDENT},` +
      `isClosable:\\k<tab>\\.isClosable,(?:isPresented:[^,]+,)?isRenaming:[^,]+,` +
      `animateLayout:)(?<expression>${JS_IDENT}|!1),animateExit:[^,]+,animatePosition:[^,]+,animateWidth:`,
    "gu",
  );
  return [...source.matchAll(pattern)].map((match) => {
    const start = match.index + match.groups.prefix.length;
    return { start, end: start + match.groups.expression.length, patched: match.groups.expression === "!1" };
  });
}

function matchesLinuxAppShellTabLayoutPerformanceContract(source) {
  const flags = layoutAnimationFlags(source);
  return flags.length === 1;
}

function applyLinuxAppShellTabLayoutPerformancePatch(source) {
  const flags = layoutAnimationFlags(source);
  if (flags.length === 1) {
    const flag = flags[0];
    return flag.patched
      ? source
      : source.slice(0, flag.start) + "!1" + source.slice(flag.end);
  }
  if (TAB_ASSET_NEEDLES.every((needle) => source.includes(needle))) {
    console.warn(TAB_WARNING);
  }
  return source;
}

function sidebarContainers(source) {
  const anchors = new RegExp(`\\{\\.\\.\\.${JS_MEMBER}\\.sidebarScroll,className:`, "gu");
  const containers = [];
  for (const anchor of source.matchAll(anchors)) {
    const tail = source.slice(anchor.index, anchor.index + 4000);
    const props = tail.match(/\)(?:,style:(\{[^{}]*\}))?,ref:([A-Za-z_$][\w$]*),onScroll:([A-Za-z_$][\w$]*)=>\{/u);
    if (props?.index == null) continue;
    const className = tail.slice(0, props.index + 1);
    if (!className.includes("contain-pane-overscroll") || !className.includes("[contain:layout_paint]") ||
        !className.includes(".threadScroller") || !className.includes(".footerFadeMask") ||
        !className.includes(".headerFadeMask")) continue;
    const open = anchor.index + props.index + props[0].lastIndexOf("{");
    const close = findMatchingBrace(source, open);
    if (close === -1) continue;
    const handler = source.slice(open, close + 1);
    const guard = handler.match(/if\(([A-Za-z_$][\w$]*)\.current!==([A-Za-z_$][\w$]*)\.currentTarget\)return;/u);
    const scroll = handler.match(/let\{scrollTop:[A-Za-z_$][\w$]*\}=([A-Za-z_$][\w$]*)\.currentTarget;/u);
    // Official 26.1209 renamed the scroll-driven reveal suppression flag from
    // `revealCanceledByScroll` to `skipRepeatReveal`; the handler still has to
    // set it for this to be the nav scroll container.
    if (guard?.[1] !== props[2] || guard[2] !== props[3] || scroll?.[1] !== props[3] ||
        !/\.skipRepeatReveal=!0/u.test(handler)) continue;
    const style = props[1] ?? null;
    const styleStart = style == null ? -1 : anchor.index + props.index + props[0].indexOf(",style:");
    const styleEnd = style == null ? -1 : styleStart + ",style:".length + style.length;
    const styleComplete =
      style == null || style === SIDEBAR_STYLE || LEGACY_SIDEBAR_STYLES.includes(style);
    containers.push({
      classNameEnd: anchor.index + props.index + 1,
      style,
      styleStart,
      styleEnd,
      styleComplete,
    });
  }
  return containers;
}

function matchesLinuxSidebarScrollPerformanceContract(source) {
  const containers = sidebarContainers(source);
  return containers.length === 1 && containers[0].styleComplete;
}

function applyLinuxSidebarScrollPerformancePatch(source) {
  const containers = sidebarContainers(source);
  if (containers.length === 1 && containers[0].styleComplete) {
    const container = containers[0];
    recordStrategy("sidebar-scroll", container.style === SIDEBAR_STYLE ? "already-applied" : "upstream");
    if (container.style === SIDEBAR_STYLE) return source;
    if (container.style == null) {
      return source.slice(0, container.classNameEnd) + `,style:${SIDEBAR_STYLE}` + source.slice(container.classNameEnd);
    }
    return source.slice(0, container.styleStart) + `,style:${SIDEBAR_STYLE}` + source.slice(container.styleEnd);
  }
  recordStrategy("sidebar-scroll", "none");
  if (containers.some(({ styleComplete }) => !styleComplete)) {
    console.warn("WARN: Found incomplete Linux sidebar scroll performance patch — skipping");
  } else if (SIDEBAR_ASSET_NEEDLES.every((needle) => source.includes(needle))) {
    console.warn(SIDEBAR_WARNING);
  }
  return source;
}

// Keep the native pointer visible while the brush ring depends on the
// editor's repaint. Leave the remaining tool cursors and the ring intact.
const IMAGE_EDITOR_CURSOR_ASSET_NEEDLES = ["data-sketch-canvas-surface", "data-sketch-brush-cursor"];
const IMAGE_EDITOR_SURFACE = '"data-sketch-canvas-surface":""';
const IMAGE_EDITOR_CURSOR_RULE = new RegExp(
  String.raw`(?<prefix>${IMAGE_EDITOR_SURFACE},[^{}]{0,384}?\bstyle:\{[^{}]{0,192}?\bcursor:${JS_IDENT}\?null==(?<selection>${JS_IDENT})\?"default":"inherit":${JS_IDENT}\?")` +
  String.raw`(?<brushCursor>none|crosshair)"(?=:null!=\k<selection>&&"select"===(?<state>${JS_IDENT})\.activeTool&&null==\k<state>\.selectionId&&"default"===\k<state>\.cursor\?"inherit":"comment"===\k<state>\.activeTool\?)`,
);
const IMAGE_EDITOR_CURSOR_WARNING =
  "WARN: Could not identify the attachment editor cursor contract — skipping the attachment editor cursor workaround";

function imageEditorCursorRule(source) {
  if (!IMAGE_EDITOR_CURSOR_ASSET_NEEDLES.every(needle => source.includes(needle))) return null;
  if (source.indexOf(IMAGE_EDITOR_SURFACE) !== source.lastIndexOf(IMAGE_EDITOR_SURFACE)) return null;
  return IMAGE_EDITOR_CURSOR_RULE.exec(source);
}

function matchesLinuxImageEditorCursorContract(source) {
  return imageEditorCursorRule(source) !== null;
}

function applyLinuxImageEditorCursorPatch(source) {
  const rule = imageEditorCursorRule(source);
  if (!rule) {
    if (IMAGE_EDITOR_CURSOR_ASSET_NEEDLES.every((needle) => source.includes(needle))) {
      console.warn(IMAGE_EDITOR_CURSOR_WARNING);
    }
    return source;
  }
  const { prefix, brushCursor } = rule.groups;
  if (brushCursor === "crosshair") {
    recordStrategy("image-editor-cursor", "already-applied");
    return source;
  }
  const start = rule.index + prefix.length;
  return source.slice(0, start) + "crosshair" + source.slice(start + brushCursor.length);
}

// The sidebar thread list ends in an infinite-scroll sentinel. Upstream
// disconnects its IntersectionObserver after the first report and re-creates
// it whenever `isFetchingNextPage` changes, so a page request that returns
// nothing new leaves the sentinel in view and the next request goes out
// straight away. The sentinel then swaps its 39px spinner row for its 1px
// spacer on every pass, and each swap changes the list height and forces a
// style and layout pass: measured at ~36 remounts, ~59 layouts and ~170 DOM
// mutations a second, with the renderer main thread saturated and the whole
// process pinned on one core while the sidebar looks frozen.
// Gate the request on the list having actually grown, so a request that
// delivers nothing stops the loop while real pagination still advances.
const SIDEBAR_PAGINATION_ASSET_NEEDLES = [
  "isFetchingNextPage:",
  "onLoadNextPage:",
  "rootRef:",
  "rootMargin:",
  "min-h-px w-full",
];
const SIDEBAR_PAGINATION_OBSERVER_SOURCE =
  String.raw`new IntersectionObserver\((?<entries>${JS_IDENT})=>(?:\{)` +
  // Only the two predicate forms that are known to test intersection: a named
  // function (the shipped, hoisted form) and an inline arrow. Anything else is
  // left as upstream wrote it.
  String.raw`(?<test>\k<entries>\.some\((?:${JS_IDENT}|(?<entry>${JS_IDENT})=>\k<entry>\.isIntersecting)\))` +
  String.raw`&&\((?<observer>${JS_IDENT})\.disconnect\(\),(?<load>${JS_IDENT})\(\)\)\}` +
  String.raw`,\{root:(?<root>${JS_IDENT})\?\.current,rootMargin:(?<margin>${JS_IDENT})\}\)`;
const SIDEBAR_PAGINATION_MARKER = "__codexLinuxSidebarPaginationRows";
const SIDEBAR_PAGINATION_WARNING =
  "WARN: Could not identify the sidebar pagination contract — skipping the sidebar pagination retry guard";

function sidebarPaginationObserver(source) {
  if (!SIDEBAR_PAGINATION_ASSET_NEEDLES.every((needle) => source.includes(needle))) return null;
  return new RegExp(SIDEBAR_PAGINATION_OBSERVER_SOURCE).exec(source);
}

function matchesLinuxSidebarPaginationContract(source) {
  return sidebarPaginationObserver(source) !== null
    || source.includes(SIDEBAR_PAGINATION_MARKER);
}

// Gate the request behind the upstream intersection test, which is kept byte
// for byte: the shipped chunks pass a hoisted predicate by name, so rewriting
// the callback around that name would drop the test and load offscreen.
// The gate only holds back a repeat request for a sentinel owned by a list.
// The owner is the list container the sentinel sits in; its row count is stable
// while the spinner and the spacer trade places, so an unchanged count means the
// last request delivered nothing. Rows are counted rather than element children
// because the sidebar groups its threads under section containers. A list with
// no `role="listitem"` rows may use other markup for them, so there the total
// descendant count has to stay unchanged too before a request is held back.
function sidebarPaginationReplacement(match) {
  const { entries, test, observer, load, root, margin } = match.groups;
  const gate =
    "(codexLinuxPaginationElement=>{" +
    "let codexLinuxPaginationOwner=codexLinuxPaginationElement&&codexLinuxPaginationElement.parentElement" +
    "&&codexLinuxPaginationElement.parentElement.parentElement;" +
    `if(!codexLinuxPaginationOwner||"list"!==codexLinuxPaginationOwner.getAttribute("role"))return!0;` +
    "let codexLinuxPaginationRows=codexLinuxPaginationOwner.querySelectorAll('[role=\"listitem\"]').length," +
    "codexLinuxPaginationSize=codexLinuxPaginationRows?0:codexLinuxPaginationOwner.querySelectorAll(\"*\").length;" +
    "if(null!=codexLinuxPaginationOwner.__codexLinuxSidebarPaginationRows" +
    "&&codexLinuxPaginationRows<=codexLinuxPaginationOwner.__codexLinuxSidebarPaginationRows" +
    "&&(codexLinuxPaginationRows||codexLinuxPaginationSize<=codexLinuxPaginationOwner.__codexLinuxSidebarPaginationSize))" +
    "return!1;" +
    "codexLinuxPaginationOwner.__codexLinuxSidebarPaginationRows=codexLinuxPaginationRows;" +
    "codexLinuxPaginationOwner.__codexLinuxSidebarPaginationSize=codexLinuxPaginationSize;" +
    `return!0})(${entries}[0].target)`;
  return (
    `new IntersectionObserver(${entries}=>{${test}&&${gate}&&(${observer}.disconnect(),${load}())}` +
    `,{root:${root}?.current,rootMargin:${margin}})`
  );
}

function applyLinuxSidebarPaginationPatch(source) {
  if (source.includes(SIDEBAR_PAGINATION_MARKER)) {
    recordStrategy("sidebar-pagination", "already-applied");
    return source;
  }
  const rule = sidebarPaginationObserver(source);
  if (!rule) {
    if (SIDEBAR_PAGINATION_ASSET_NEEDLES.every((needle) => source.includes(needle))) {
      console.warn(SIDEBAR_PAGINATION_WARNING);
    }
    return source;
  }
  const pattern = new RegExp(SIDEBAR_PAGINATION_OBSERVER_SOURCE, "g");
  let patched = "";
  let copied = 0;
  let changed = 0;
  for (const match of source.matchAll(pattern)) {
    patched += source.slice(copied, match.index);
    patched += sidebarPaginationReplacement(match);
    copied = match.index + match[0].length;
    changed += 1;
  }
  if (changed === 0) {
    console.warn(SIDEBAR_PAGINATION_WARNING);
    return source;
  }
  patched += source.slice(copied);
  recordStrategy("sidebar-pagination", "upstream");
  return patched;
}

// The scroll-linked edge fades keep the compositor producing frames even when
// the page is idle. The fade is a scroll-driven animation, so the compositor
// re-evaluates it as the scroll position moves, and on a guest without
// accelerated compositing every one of those frames costs the GPU process a
// software raster of the whole window. Measured on that guest: cancelling the
// scroll-driven fades dropped the GPU process from 28-43% of a core to 0.6%.
// Disable the scroll-driven fade animations. The fade distances are
// registered custom properties with an initial value of 0, so the mask stays
// applied but without the gradient, which is what upstream serves to browsers
// that do not support scroll-driven animations.
const SCROLL_FADE_STYLESHEET_NEEDLES = [
  "animation-name:edge-fade-horizontal",
  "animation-name:edge-fade;",
  "animation-timeline:scroll(self x)",
  "animation-timeline:scroll(self y)",
];
const SCROLL_FADE_ANIMATION = /animation-name:edge-fade(-horizontal)?(?![\w-])/g;
const SCROLL_FADE_WARNING =
  "WARN: Could not identify the scroll-linked edge fade rules — skipping the scroll fade performance workaround";

function scrollFadeAnimationCount(source) {
  return (source.match(/animation-name:edge-fade(-horizontal)?(?![\w-])/g) || []).length;
}

function matchesLinuxScrollFadePerformanceContract(source) {
  if (!SCROLL_FADE_STYLESHEET_NEEDLES.every((needle) => source.includes(needle))) return false;
  return scrollFadeAnimationCount(source) === 2;
}

function applyLinuxScrollFadePerformancePatch(source) {
  if (!matchesLinuxScrollFadePerformanceContract(source)) return source;
  return source.replace(SCROLL_FADE_ANIMATION, "animation-name:none");
}

// The scroll-linked fade rules live in a stylesheet the script-only
// webview-asset index does not cover, so this workaround discovers the
// stylesheets itself and patches every owner or none.
function applyLinuxScrollFadeStylesheetPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const owners = listWebviewStylesheets(extractedDir)
    .map((assetName) => ({ assetName, source: fs.readFileSync(path.join(assetsDir, assetName), "utf8") }))
    .filter(({ source }) => SCROLL_FADE_STYLESHEET_NEEDLES.every((needle) => source.includes(needle)));
  const drifted = owners.filter(({ source }) => !matchesLinuxScrollFadePerformanceContract(source));
  if (owners.length === 0 || drifted.length > 0) {
    console.warn(
      `WARN: Could not identify the scroll-linked edge fade stylesheets in ${assetsDir} ` +
        `(${owners.length} found, ${drifted.length} drifted${drifted.length ? `: ${drifted.map(({ assetName }) => assetName).join(", ")}` : ""}) — skipping scroll fade performance workaround`,
    );
    return { changed: false, assetNames: [] };
  }
  const writes = owners.map(({ assetName, source }) => ({
    assetName,
    patched: applyLinuxScrollFadePerformancePatch(source),
  }));
  for (const { assetName, patched } of writes) {
    fs.writeFileSync(path.join(assetsDir, assetName), patched, "utf8");
  }
  recordStrategy("scroll-fade", "upstream");
  return { changed: true, assetNames: writes.map(({ assetName }) => assetName) };
}

// The "Worked for …" turn disclosure animates its activity body between zero
// and `auto` height. Every frame of that interpolation lays out the whole turn
// again, and the click handler's scroll anchor re-measures and re-scrolls on
// each of those resizes. Collapsing also blurs the entire body. Change the
// height in one step instead: at the start when expanding, and after the
// upstream 150 ms fade when collapsing. Opacity, translation and the
// completion callback are left to upstream.
const WORKED_FOR_DISCLOSURE_ASSET_NEEDLES = [
  "animateTransition:",
  "shouldUseReducedMotion:",
  "data-auto-review-denied",
];
const SAME_FUNCTION_GAP = (limit) => String.raw`(?:(?!function )[\s\S]){0,${limit}}?`;
const WORKED_FOR_DISCLOSURE_RULE = new RegExp(
  String.raw`(?<head>\{activityRef:${JS_IDENT},animateTransition:(?<animate>${JS_IDENT}),` +
  String.raw`isCollapsed:(?<collapsed>${JS_IDENT}),onAnimationComplete:${JS_IDENT},` +
  String.raw`shouldUseReducedMotion:(?<reduced>${JS_IDENT})\}=${JS_IDENT},` +
  SAME_FUNCTION_GAP(400) +
  String.raw`\b${JS_IDENT}=)` +
  String.raw`(?<blur>\k<collapsed>&&\k<animate>&&!\k<reduced>\?"blur\(1px\)":void 0|void 0)` +
  String.raw`(?<middle>,` +
  SAME_FUNCTION_GAP(900) +
  String.raw`\((?<perValue>${JS_IDENT})=)` +
  String.raw`(?<transition>\k<animate>&&(?:` +
  String.raw`\k<collapsed>&&!\k<reduced>&&\{height:\{delay:\.2-\.15,duration:\.15,ease:(?<ease>${JS_MEMBER})\},` +
  String.raw`opacity:\{duration:\.15,ease:"easeIn"\}\}` +
  String.raw`|\(\k<collapsed>\?!\k<reduced>&&\{height:\{delay:\.15,duration:0\},opacity:\{duration:\.15,ease:"easeIn"\}\}` +
  String.raw`:\{height:\{duration:0\}\}\)))` +
  String.raw`(?=,` + SAME_FUNCTION_GAP(160) +
  String.raw`\{\.\.\.${JS_MEMBER},duration:${JS_IDENT},ease:${JS_IDENT},\.\.\.\k<perValue>\})`,
  "gu",
);
const WORKED_FOR_DISCLOSURE_WARNING =
  "WARN: Could not identify the turn activity disclosure contract — skipping the Worked for disclosure workaround";

function workedForDisclosureRule(source) {
  if (!WORKED_FOR_DISCLOSURE_ASSET_NEEDLES.every((needle) => source.includes(needle))) return null;
  const matches = [...source.matchAll(WORKED_FOR_DISCLOSURE_RULE)];
  if (matches.length !== 1) return null;
  const { blur, transition } = matches[0].groups;
  // A half-patched body is drift, not a state to complete or accept.
  const blurApplied = blur === "void 0";
  const transitionApplied = transition.includes("{height:{duration:0}}");
  return blurApplied === transitionApplied ? { match: matches[0], applied: blurApplied } : null;
}

function matchesLinuxWorkedForDisclosureContract(source) {
  return workedForDisclosureRule(source) !== null;
}

function applyLinuxWorkedForDisclosurePatch(source) {
  const rule = workedForDisclosureRule(source);
  if (!rule) {
    if (WORKED_FOR_DISCLOSURE_ASSET_NEEDLES.every((needle) => source.includes(needle))) {
      console.warn(WORKED_FOR_DISCLOSURE_WARNING);
    }
    return source;
  }
  if (rule.applied) {
    recordStrategy("worked-for-disclosure", "already-applied");
    return source;
  }
  const { match } = rule;
  const { head, middle, animate, collapsed, reduced } = match.groups;
  const transition =
    `${animate}&&(${collapsed}?!${reduced}&&{height:{delay:.15,duration:0},opacity:{duration:.15,ease:"easeIn"}}` +
    ":{height:{duration:0}})";
  recordStrategy("worked-for-disclosure", "upstream");
  return (
    source.slice(0, match.index) + head + "void 0" + middle + transition +
    source.slice(match.index + match[0].length)
  );
}

// Official 26.1215+ moves the Worked for disclosure height interpolation and
// collapse blur from Framer Motion JS into CSS module `.region-<hash>` rules.
const WORKED_FOR_DISCLOSURE_STYLESHEET_NEEDLES = [
  "interpolate-size:allow-keywords",
  "[data-closing]{",
  "[data-instant]{transition:none}",
];
const WORKED_FOR_DISCLOSURE_CSS_RULE = new RegExp(
  String.raw`(?<head>\.(?<cls>region-[A-Za-z0-9_-]+)\{interpolate-size:allow-keywords;min-width:0;height:auto;transition:)` +
  String.raw`(?<openHeight>height var\(--transition-duration-basic\) var\(--ease-enter-snappy\)|height 0s)` +
  String.raw`(?<mid>, ?opacity var\(--transition-duration-basic\) var\(--ease-enter-snappy\)\}` +
  String.raw`\.\k<cls>\[hidden\]\{display:none\}` +
  String.raw`\.\k<cls>\[data-open=false\]\{opacity:0;height:0;transition:none;overflow-y:clip\}` +
  String.raw`\.\k<cls>\[data-closing\]\{)` +
  String.raw`(?<blur>filter:blur\(1px\);|)` +
  String.raw`(?<closeHead>max-height:100vh;transition:)` +
  String.raw`(?<closeHeight>height var\(--transition-duration-basic\) var\(--ease-enter-snappy\)|height 0s)` +
  String.raw`(?<tail> calc\(var\(--transition-duration-moderate\) - var\(--transition-duration-basic\)\), ?opacity var\(--transition-duration-basic\) ease-in, ?visibility var\(--transition-duration-moderate\)\})`,
  "gu",
);

function workedForDisclosureStylesheetRule(source) {
  if (!WORKED_FOR_DISCLOSURE_STYLESHEET_NEEDLES.every((needle) => source.includes(needle))) return null;
  const matches = [...source.matchAll(WORKED_FOR_DISCLOSURE_CSS_RULE)];
  if (matches.length !== 1) return null;
  const { openHeight, blur, closeHeight } = matches[0].groups;
  const openApplied = openHeight === "height 0s";
  const blurApplied = blur === "";
  const closeApplied = closeHeight === "height 0s";
  if (openApplied !== blurApplied || openApplied !== closeApplied) return null;
  return { match: matches[0], applied: openApplied };
}

function matchesLinuxWorkedForDisclosureStylesheetContract(source) {
  return workedForDisclosureStylesheetRule(source) !== null;
}

function applyLinuxWorkedForDisclosureStylesheetRule(source) {
  const rule = workedForDisclosureStylesheetRule(source);
  if (!rule) return source;
  if (rule.applied) return source;
  const { match } = rule;
  const { head, mid, closeHead, tail } = match.groups;
  return (
    source.slice(0, match.index) +
    head + "height 0s" + mid + closeHead + "height 0s" + tail +
    source.slice(match.index + match[0].length)
  );
}

function applyLinuxWorkedForDisclosureStylesheetPatch(extractedDir) {
  const assetsDir = path.join(extractedDir, "webview", "assets");
  const owners = listWebviewStylesheets(extractedDir)
    .map((assetName) => ({ assetName, source: fs.readFileSync(path.join(assetsDir, assetName), "utf8") }))
    .filter(({ source }) => WORKED_FOR_DISCLOSURE_STYLESHEET_NEEDLES.every((needle) => source.includes(needle)));
  const analyzed = owners.map((owner) => ({
    ...owner,
    rule: workedForDisclosureStylesheetRule(owner.source),
  }));
  const drifted = analyzed.filter(({ rule }) => rule === null);
  if (owners.length === 0 || drifted.length > 0) {
    console.warn(
      `WARN: Could not identify the Worked for disclosure stylesheets in ${assetsDir} ` +
        `(${owners.length} found, ${drifted.length} drifted${drifted.length ? `: ${drifted.map(({ assetName }) => assetName).join(", ")}` : ""}) — skipping the Worked for disclosure workaround`,
    );
    recordStrategy("worked-for-disclosure", "none");
    return { matched: 0, changed: 0, assetNames: [] };
  }
  const allApplied = analyzed.every(({ rule }) => rule.applied);
  const noneApplied = analyzed.every(({ rule }) => !rule.applied);
  if (!allApplied && !noneApplied) {
    console.warn(
      `WARN: Mixed patched and unpatched Worked for disclosure stylesheets in ${assetsDir} — skipping`,
    );
    recordStrategy("worked-for-disclosure", "none");
    return { matched: 0, changed: 0, assetNames: [] };
  }
  if (allApplied) {
    recordStrategy("worked-for-disclosure", "already-applied");
    return { matched: owners.length, changed: 0, assetNames: owners.map(({ assetName }) => assetName) };
  }
  const writes = analyzed.map(({ assetName, source }) => ({
    assetName,
    patched: applyLinuxWorkedForDisclosureStylesheetRule(source),
  }));
  for (const { assetName, patched } of writes) {
    fs.writeFileSync(path.join(assetsDir, assetName), patched, "utf8");
  }
  recordStrategy("worked-for-disclosure", "upstream");
  return { matched: writes.length, changed: writes.length, assetNames: writes.map(({ assetName }) => assetName) };
}

module.exports = {
  BACKDROP_BLUR_VARIABLES,
  BROWSER_PAGE_PERFORMANCE_CSS,
  BROWSER_PAGE_PERFORMANCE_INJECTOR,
  BROWSER_PAGE_PERFORMANCE_STYLE_ID,
  BROWSER_PAGE_PRELOAD_NEEDLES,
  BROWSER_PAGE_PRELOAD_RELATIVE_PATH,
  IMAGE_EDITOR_CURSOR_ASSET_NEEDLES,
  LEGACY_SIDEBAR_STYLES,
  MARKDOWN_STYLESHEET_NEEDLES,
  SIDEBAR_ASSET_NEEDLES,
  SCROLL_FADE_STYLESHEET_NEEDLES,
  SIDEBAR_PAGINATION_ASSET_NEEDLES,
  TAB_ASSET_NEEDLES,
  WORKED_FOR_DISCLOSURE_ASSET_NEEDLES,
  WORKED_FOR_DISCLOSURE_STYLESHEET_NEEDLES,
  applyLinuxAppShellTabLayoutPerformancePatch,
  applyLinuxBackdropBlurStylesheetPatch,
  applyLinuxBrowserPagePerformancePatch,
  applyLinuxImageEditorCursorPatch,
  applyLinuxImageSheetBackdropStylesheetPatch,
  applyLinuxMarkdownAnimationPerformancePatch,
  applyLinuxMarkdownAnimationStylesheetPatch,
  applyLinuxScrollFadePerformancePatch,
  applyLinuxScrollFadeStylesheetPatch,
  applyLinuxSidebarPaginationPatch,
  applyLinuxSidebarScrollPerformancePatch,
  applyLinuxWorkedForDisclosurePatch,
  applyLinuxWorkedForDisclosureStylesheetPatch,
  applyLinuxWorkedForDisclosureStylesheetRule,
  matchesLinuxAppShellTabLayoutPerformanceContract,
  matchesLinuxImageEditorCursorContract,
  matchesLinuxMarkdownAnimationPerformanceContract,
  matchesLinuxScrollFadePerformanceContract,
  matchesLinuxSidebarPaginationContract,
  matchesLinuxSidebarScrollPerformanceContract,
  matchesLinuxWorkedForDisclosureContract,
  matchesLinuxWorkedForDisclosureStylesheetContract,
  patchBackdropBlurStylesheet,
};
