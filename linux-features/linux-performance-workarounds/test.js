"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const manifest = require("./feature.json");
const descriptors = require("./patch.js");
const { HIDDEN_SECONDARY_PANE_ASSET_NEEDLES } = require("./browser-performance.js");
const { findWebviewAssetsContaining } = require("../../scripts/patches/lib/assets.js");
const { javascriptSourceParses } = require("../../scripts/patches/lib/javascript-syntax.js");
const {
  BROWSER_PAGE_PERFORMANCE_CSS,
  BROWSER_PAGE_PERFORMANCE_INJECTOR,
  BROWSER_PAGE_PERFORMANCE_STYLE_ID,
  IMAGE_EDITOR_CURSOR_ASSET_NEEDLES,
  MARKDOWN_STYLESHEET_NEEDLES,
  SCROLL_FADE_STYLESHEET_NEEDLES,
  SIDEBAR_ASSET_NEEDLES,
  SIDEBAR_PAGINATION_ASSET_NEEDLES,
  TAB_ASSET_NEEDLES,
  WORKED_FOR_DISCLOSURE_ASSET_NEEDLES,
  applyLinuxAppShellTabLayoutPerformancePatch,
  applyLinuxBackdropBlurStylesheetPatch,
  applyLinuxBrowserPagePerformancePatch,
  applyLinuxImageEditorCursorPatch,
  applyLinuxWorkedForDisclosurePatch,
  applyLinuxMarkdownAnimationPerformancePatch,
  applyLinuxMarkdownAnimationStylesheetPatch,
  applyLinuxScrollFadePerformancePatch,
  applyLinuxScrollFadeStylesheetPatch,
  applyLinuxSidebarPaginationPatch,
  matchesLinuxAppShellTabLayoutPerformanceContract,
  matchesLinuxImageEditorCursorContract,
  matchesLinuxWorkedForDisclosureContract,
  matchesLinuxMarkdownAnimationPerformanceContract,
  matchesLinuxScrollFadePerformanceContract,
  matchesLinuxSidebarPaginationContract,
  patchBackdropBlurStylesheet,
} = require("./implementation.js");

// Shapes below follow the current signed rspack webview.
function currentAppShellTabLayoutFixture() {
  return 'function tabs(){let e8=!0,ez=!0,eN=!1,t$=ew.map((e,t)=>{let n=t===eW,i=e.render({disabled:e.disabled,isActive:n,isClosable:e.isClosable,isRenaming:ta===e.id,animateLayout:e8,animateExit:ez&&!eN,animatePosition:ez&&eN,animateWidth:tA,layoutTransition:tB,closeButtonTabIndex:-1,controller:eF,dragActivator:"tab",shortcutHint:null});return i});return t$}';
}

function currentSidebarFixture() {
  return '(0,r.jsxs)("div",{...pi.rW.sidebarScroll,className:(0,o.A)("relative isolate flex min-h-0 flex-1 flex-col gap-(--sidebar-section-gap) overflow-x-hidden overflow-y-auto contain-pane-overscroll scroll-pb-[var(--padding-row-x)] pt-(--sidebar-scroll-content-top-padding) pb-row-x [--radius-token-row:10px] [contain:layout_paint]",pL.A.threadScroller,Z?pL.A.footerFadeMask:[pL.A.headerFadeMask,pL.A.withoutFooterFade],null!=O?"pt-nav-row-gap":"pt-(--sidebar-scroll-content-top-padding)",U&&pL.A.stickySectionHeaders),ref:P,onScroll:e=>{if(P.current!==e.currentTarget)return;let t=Q.current;(null==t||e.timeStamp-t>=250)&&((0,lZ.e)(),Q.current=e.timeStamp),(0,pR.yg)();let{scrollTop:n}=e.currentTarget;j?.(n>0),K||(Y.current.skipRepeatReveal=!0,_(n))},children:[]})';
}

// A bundle that an earlier release of this workaround already patched, before
// the scrollbar gutter was reserved.
function legacySidebarFixture() {
  return currentSidebarFixture().replace(
    '),ref:P,onScroll:',
    '),style:{animationName:"none",animationTimeline:"auto","--bottom-fade":"calc(var(--spacing) * 10)"},ref:P,onScroll:',
  );
}

function currentMarkdownStylesheetFixture() {
  return ".MarkdownRoot-rZKhxa[data-markdown-animated] .FadeIn-RqQvGR,.MarkdownRoot-rZKhxa[data-markdown-animated] .HorizontalRule-ByOEk_,.MarkdownRoot-rZKhxa[data-markdown-animated]:where(:not(.AdaptiveStreaming-uuYOZc)) .ListItem-ncLgmg,.MarkdownRoot-rZKhxa[data-markdown-animated]:where(:not(.AdaptiveStreaming-uuYOZc)) .TableRow-ENsaGm,.MarkdownRoot-rZKhxa[data-markdown-animated]:where(:not(.AdaptiveStreaming-uuYOZc)) .Blockquote-EqEEot{opacity:1;animation:var(--motion-fade-in) var(--duration,var(--transition-duration-basic)) var(--fade-easing,cubic-bezier(.37, .55, .86, .88)) both;animation-delay:var(--fade-delay,0s)}.MarkdownRoot-rZKhxa[data-markdown-animated] .FadeListDecoration-F9SN5z::marker{animation:fade-in-marker-re9IOT var(--duration,var(--transition-duration-basic)) var(--fade-easing,cubic-bezier(.37, .55, .86, .88)) forwards;animation-delay:var(--fade-delay,0s)}.MarkdownRoot-rZKhxa.AdaptiveStreaming-uuYOZc .FadeIn-RqQvGR,.MarkdownRoot-rZKhxa.AdaptiveStreaming-uuYOZc .FadeListDecoration-F9SN5z::marker{--duration:var(--animation-duration-streaming-text)}.MarkdownRoot-rZKhxa[data-markdown-animated] .ImageEnter-TCwnvk{transform-origin:50%;animation:.18s ease-out both image-enter-VfEUgK}";
}

// The attachment editor surface from the signed 26.1117.41037 rspack webview.
// The surface hides the native pointer while a brush tool is active and draws
// its own brush ring instead.
function currentImageEditorCursorFixture() {
  return '(0,r.jsxs)("div",{ref:C,"data-sketch-canvas-surface":"",className:(0,s.A)("Surface-F_RywP",!g&&"comment"===tv.activeTool&&"CommentMode-P65cye",h),style:{backgroundColor:u??void 0,cursor:g?null==n?"default":"inherit":tM?"none":null!=n&&"select"===tv.activeTool&&null==tv.selectionId&&"default"===tv.cursor?"inherit":"comment"===tv.activeTool?"crosshair"===tv.cursor?void 0:tv.cursor:tc??tv.cursor},onContextMenu:t=>{g||eq(t.target)||t.preventDefault()}});(0,r.jsx)("div",{ref:z,"aria-hidden":!0,"data-sketch-brush-cursor":tv.activeTool,className:"BrushCursor-wXnSKM",style:{visibility:"hidden",width:tO,height:tO}})';
}

function withExtractedApp(files, callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "linux-performance-workarounds-"));
  try {
    for (const [name, contents] of Object.entries(files)) {
      const target = path.join(root, "webview", "assets", name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    }
    return callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Writes files at their real paths inside the extracted app, so a patch that
// works outside webview/assets can be exercised too.
function withExtractedFiles(files, callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "linux-performance-workarounds-"));
  try {
    for (const [name, contents] of Object.entries(files)) {
      const target = path.join(root, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    }
    return callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Backdrop blur workaround also drops the browser window menu and modal blurs", () => {
  const source = [
    ":root[data-codex-window-type=browser]{--menu-backdrop-filter:blur(var(--blur-lg))}",
    ".menu{backdrop-filter:var(--menu-backdrop-filter,none)}",
    ":root{--modal-backdrop-fade-filter:blur(1px)}",
    ".modal{backdrop-filter:var(--modal-backdrop-fade-filter)}",
    ":root{--dialog-backdrop-fade-filter:var(--modal-backdrop-fade-filter)}",
    ".dialog{backdrop-filter:var(--dialog-backdrop-fade-filter)}",
    ":root[data-codex-window-type=electron]{--image-viewer-transparent-backdrop-filter:blur(var(--blur-xs))}",
    ".viewer{backdrop-filter:var(--image-viewer-transparent-backdrop-filter,var(--dialog-backdrop-fade-filter))}",
  ].join("");
  const { source: patched, matched } = patchBackdropBlurStylesheet(source);
  assert.ok(matched);
  assert.equal(patched.includes("blur("), false, "no blur function survives");
  assert.ok(patched.includes("--menu-backdrop-filter:none"));
  assert.ok(patched.includes("--modal-backdrop-fade-filter:none"));
  assert.ok(patched.includes("--dialog-backdrop-fade-filter:none"));
  assert.ok(patched.includes("--image-viewer-transparent-backdrop-filter:none"));
  assert.equal(patched.includes("backdrop-filter:var(--menu-backdrop-filter"), false);
  assert.equal(patched.includes("backdrop-filter:var(--modal-backdrop-fade-filter)"), false);
  assert.equal(patched.includes("backdrop-filter:var(--dialog-backdrop-fade-filter)"), false);
  assert.equal(patchBackdropBlurStylesheet(patched).source, patched);
});

test("Integrated browser page workaround installs the performance rules inside the hosted page", () => {
  const preload = [
    'const channel="browser-sidebar-runtime";',
    'require("browser-page-preload");',
    "//# sourceMappingURL=browser-page-preload.js.m",
  ].join("\n");
  withExtractedFiles({ ".vite/build/browser-page-preload.js": preload }, (root) => {
    assert.deepEqual(applyLinuxBrowserPagePerformancePatch(root), {
      changed: true,
      assetNames: [".vite/build/browser-page-preload.js"],
    });
    const patched = fs.readFileSync(
      path.join(root, ".vite", "build", "browser-page-preload.js"), "utf8");
    assert.ok(patched.includes(BROWSER_PAGE_PERFORMANCE_STYLE_ID), "the installer is present");
    assert.ok(patched.includes("backdrop-filter:none!important"), "the blur rule is installed");
    assert.doesNotMatch(patched, /(?:animation-duration|transition-duration|scroll-behavior):/);
    assert.ok(
      patched.indexOf(BROWSER_PAGE_PERFORMANCE_STYLE_ID) < patched.indexOf("//# sourceMappingURL="),
      "the source map comment stays last",
    );
    // A second run must not install the rules twice.
    assert.deepEqual(applyLinuxBrowserPagePerformancePatch(root), {
      changed: false,
      assetNames: [],
    });
  });
});

test("Integrated browser page workaround fails closed when the preload is not the browser page preload", () => {
  assert.doesNotThrow(() => new Function(BROWSER_PAGE_PERFORMANCE_INJECTOR));
  withExtractedFiles({ ".vite/build/some-other-preload.js": "console.log(1);\n" }, (root) => {
    const { warnings } = captureWarnings(() => applyLinuxBrowserPagePerformancePatch(root));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /browser page preload/);
  });
  withExtractedFiles({
    ".vite/build/browser-page-preload.js": "const other=1;\n//# sourceMappingURL=browser-page-preload.js.m\n",
  }, (root) => {
    const { warnings } = captureWarnings(() => applyLinuxBrowserPagePerformancePatch(root));
    assert.equal(warnings.length, 1);
    const patched = fs.readFileSync(
      path.join(root, ".vite", "build", "browser-page-preload.js"), "utf8");
    assert.equal(patched.includes(BROWSER_PAGE_PERFORMANCE_STYLE_ID), false);
  });
});

test("Integrated browser page removes backdrop filters while preserving page timing", () => {
  assert.ok(BROWSER_PAGE_PERFORMANCE_CSS.includes("backdrop-filter:none!important"));
  assert.ok(BROWSER_PAGE_PERFORMANCE_CSS.includes("-webkit-backdrop-filter:none!important"));
  assert.doesNotMatch(BROWSER_PAGE_PERFORMANCE_CSS, /(?:animation-|transition-|scroll-behavior)/);
});

function captureWarnings(callback) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  try {
    return { value: callback(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

test("linux-performance-workarounds remains an opt-in renderer-only feature", () => {
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(
    descriptors.map(({ id, phase }) => [id, phase]),
    [
      ["sidebar-scroll", "webview-asset"],
      ["app-shell-tab-layout", "webview-asset"],
      ["hidden-secondary-pane", "webview-asset"],
      ["markdown-animation", "extracted-app:post-webview"],
      ["image-sheet-backdrop", "extracted-app:post-webview"],
      ["backdrop-blur", "extracted-app:post-webview"],
      ["browser-page-performance", "extracted-app:post-webview"],
      ["browser-runtime-snapshots", "extracted-app:post-webview"],
      ["browser-annotation-surface-observer", "extracted-app:post-webview"],
      ["browser-annotation-mutation-scans", "extracted-app:post-webview"],
      ["browser-software-compositing-status", "extracted-app:post-webview"],
      ["browser-software-redraw-guard", "extracted-app:post-webview"],
      ["image-editor-cursor", "webview-asset"],
      ["sidebar-pagination", "webview-asset"],
      ["worked-for-disclosure", "extracted-app:post-webview"],
      ["scroll-fade", "extracted-app:post-webview"],
    ],
  );
  const byId = (id) => descriptors.find((descriptor) => descriptor.id === id);
  assert.deepEqual(byId("sidebar-scroll").assetNeedles, SIDEBAR_ASSET_NEEDLES);
  assert.deepEqual(byId("hidden-secondary-pane").assetNeedles, HIDDEN_SECONDARY_PANE_ASSET_NEEDLES);
  assert.deepEqual(byId("app-shell-tab-layout").assetNeedles, TAB_ASSET_NEEDLES);
  assert.deepEqual(byId("image-editor-cursor").assetNeedles, IMAGE_EDITOR_CURSOR_ASSET_NEEDLES);
  assert.deepEqual(byId("sidebar-pagination").assetNeedles, SIDEBAR_PAGINATION_ASSET_NEEDLES);
  assert.equal(byId("sidebar-pagination").allowMultipleAssets, true);
  assert.ok(descriptors.every(({ pattern }) => pattern == null));
  for (const needle of SIDEBAR_ASSET_NEEDLES) assert.ok(currentSidebarFixture().includes(needle), needle);
  for (const needle of TAB_ASSET_NEEDLES) assert.ok(currentAppShellTabLayoutFixture().includes(needle), needle);
  for (const needle of MARKDOWN_STYLESHEET_NEEDLES) assert.ok(currentMarkdownStylesheetFixture().includes(needle), needle);
  for (const needle of IMAGE_EDITOR_CURSOR_ASSET_NEEDLES) {
    assert.ok(currentImageEditorCursorFixture().includes(needle), needle);
  }
});

test("sidebar workaround locates the current semantic container after asset moves", () => {
  const source = currentSidebarFixture();
  assert.equal(descriptors[0].assetMatch(source), true);
  const patched = descriptors[0].apply(source);
  assert.match(
    patched,
    /,style:\{scrollbarGutter:"stable",animationName:"none",animationTimeline:"auto","--bottom-fade":"calc\(var\(--spacing\) \* 10\)"\},ref:P,onScroll:/u,
  );
  assert.doesNotThrow(() => new Function(patched));
  assert.equal(descriptors[0].assetMatch(patched), true);
  assert.equal(descriptors[0].apply(patched), patched);
});

test("sidebar workaround reserves the scrollbar gutter so the nav column cannot reflow itself", () => {
  const patched = descriptors[0].apply(currentSidebarFixture());
  // The upstream container scrolls with `scrollbar-gutter: auto`, so a
  // scrollbar that appears or disappears changes the content width, re-wraps
  // the nav titles and brings the scrollbar back.
  assert.match(patched, /scrollbarGutter:"stable"/u);
  assert.doesNotMatch(currentSidebarFixture(), /scrollbarGutter/u);
  // The gutter must be reserved even when the container does not overflow.
  assert.match(patched, /scrollbarGutter:"stable",animationName:"none"/u);
});

test("sidebar workaround upgrades a bundle that an earlier release patched", () => {
  const legacy = legacySidebarFixture();
  assert.notEqual(legacy, currentSidebarFixture());
  assert.equal(descriptors[0].assetMatch(legacy), true);
  const patched = descriptors[0].apply(legacy);
  assert.match(patched, /scrollbarGutter:"stable",animationName:"none"/u);
  assert.doesNotMatch(patched, /,style:\{animationName/u);
  assert.doesNotThrow(() => new Function(patched));
  assert.equal(descriptors[0].assetMatch(patched), true);
  assert.equal(descriptors[0].apply(patched), patched);
});

test("sidebar workaround fails closed for a style it did not write", () => {
  const foreign = currentSidebarFixture().replace(
    '),ref:P,onScroll:',
    '),style:{opacity:0},ref:P,onScroll:',
  );
  assert.equal(descriptors[0].assetMatch(foreign), false);
  const result = captureWarnings(() => descriptors[0].apply(foreign));
  assert.equal(result.value, foreign);
  assert.equal(result.warnings.length, 1);
});

test("sidebar workaround fails closed for duplicate or drifted containers", () => {
  const source = currentSidebarFixture();
  for (const drifted of [
    source + source,
    source.replace("if(P.current!==e.currentTarget)return;", ""),
    source.replace("P.current!==e.currentTarget", "other.current!==e.currentTarget"),
    source.replace("P.current!==e.currentTarget", "P.current!==other.currentTarget"),
    source.replace("}=e.currentTarget;", "}=other.currentTarget;"),
    source.replace("[contain:layout_paint]", "[contain:paint]"),
    source.replace("Y.current.skipRepeatReveal=!0,", ""),
    // 26.1204-shaped handler and class list are no longer accepted.
    source.replace("skipRepeatReveal=!0", "revealCanceledByScroll=!0"),
    source.replace("Z?pL.A.footerFadeMask:[pL.A.headerFadeMask,pL.A.withoutFooterFade]", "pL.A.headerFadeMask,pL.A.withoutFooterFade"),
  ]) {
    assert.equal(descriptors[0].assetMatch(drifted), false);
    const result = captureWarnings(() => descriptors[0].apply(drifted));
    assert.equal(result.value, drifted);
  }
});

test("attachment editor cursor workaround keeps a visible native pointer", () => {
  const source = currentImageEditorCursorFixture();
  assert.equal(matchesLinuxImageEditorCursorContract(source), true);
  const patched = applyLinuxImageEditorCursorPatch(source);
  assert.notEqual(patched, source);
  // The surface must not hide the pointer while a brush tool is active.
  assert.match(patched, /tM\?"crosshair":null!=n&&"select"===tv\.activeTool/u);
  assert.doesNotMatch(patched, /tM\?"none"/u);
  // The editor still draws its own brush ring, so the brush size stays visible.
  assert.match(patched, /BrushCursor-wXnSKM/u);
  assert.doesNotThrow(() => new Function(patched));
  assert.equal(matchesLinuxImageEditorCursorContract(patched), true);
  assert.equal(applyLinuxImageEditorCursorPatch(patched), patched);

  const renamed = source.replace(/\b(?:tM|tv|n)\b/g, name => ({ tM: "$brush", tv: "view", n: "selection" }[name]));
  assert.equal(applyLinuxImageEditorCursorPatch(renamed), renamed.replace('$brush?"none"', '$brush?"crosshair"'));
});

test("attachment editor cursor workaround fails closed for a drifted or duplicated contract", () => {
  const source = currentImageEditorCursorFixture();
  for (const drifted of [
    source.replace('tM?"none"', 'tM?"hidden"'),
    source.replace('tM?"none"', 'tM?"none"&&null'),
    source + source,
    source + applyLinuxImageEditorCursorPatch(source),
    source.replace('style:{backgroundColor:', 'cursorOptions:{backgroundColor:'),
  ]) {
    assert.equal(matchesLinuxImageEditorCursorContract(drifted), false);
    const result = captureWarnings(() => applyLinuxImageEditorCursorPatch(drifted));
    assert.equal(result.value, drifted);
    assert.equal(result.warnings.length, 1);
  }
  // An asset that does not carry the editor contract is not ours to touch.
  const foreign = "var x=1;";
  const result = captureWarnings(() => applyLinuxImageEditorCursorPatch(foreign));
  assert.equal(result.value, foreign);
  assert.equal(result.warnings.length, 0);
});

test("attachment editor cursor descriptor patches the single upstream editor bundle", () => {
  const source = currentImageEditorCursorFixture();
  const descriptor = descriptors.find(({ id }) => id === "image-editor-cursor");
  assert.ok(descriptor);
  assert.equal(descriptor.id, "image-editor-cursor");
  assert.equal(descriptor.assetMatch(source), true);
  const patched = descriptor.apply(source);
  assert.match(patched, /tM\?"crosshair"/u);
  // Only the editor bundle carries the contract, so exactly one asset matches.
  withExtractedApp({ "async/a.js": source, "async/b.js": "var y=2;" }, (root) => {
    assert.deepEqual(
      findWebviewAssetsContaining(root, IMAGE_EDITOR_CURSOR_ASSET_NEEDLES),
      ["async/a.js"],
    );
  });
});

test("current app-shell tab workaround disables tab layout animation", () => {
  const source = currentAppShellTabLayoutFixture();
  assert.equal(matchesLinuxAppShellTabLayoutPerformanceContract(source), true);
  const patched = applyLinuxAppShellTabLayoutPerformancePatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /animateLayout:!1,animateExit:ez&&!eN,animatePosition:ez&&eN,animateWidth:tA/u);
  assert.doesNotThrow(() => new Function(patched));
  assert.equal(matchesLinuxAppShellTabLayoutPerformanceContract(patched), true);
  assert.equal(applyLinuxAppShellTabLayoutPerformancePatch(patched), patched);
  // The flag name can occur elsewhere in the matched call, e.g. "tab" in tab.render.
  const collision = source.replace("animateLayout:e8", "animateLayout:e");
  assert.equal(applyLinuxAppShellTabLayoutPerformancePatch(collision), collision.replace("animateLayout:e,", "animateLayout:!1,"));
});

test("app-shell tab workaround fails closed for missing, duplicate, mixed, and partial owners", () => {
  const owner = currentAppShellTabLayoutFixture();
  const patched = applyLinuxAppShellTabLayoutPerformancePatch(owner);
  const renamed = owner.replaceAll("Qe", "Xe").replaceAll("map", "tabsById");
  const cases = [
    owner.replace("disabled:e.disabled", "disabled:!1"),
    owner + renamed,
    patched + renamed,
    owner.replace("animateWidth:tA", "layoutWidth:tA"),
  ];
  for (const source of cases) {
    assert.equal(matchesLinuxAppShellTabLayoutPerformanceContract(source), false);
    assert.equal(applyLinuxAppShellTabLayoutPerformancePatch(source), source);
  }
});

test("current Markdown animation workaround disables streaming fades", () => {
  const source = currentMarkdownStylesheetFixture();

  assert.equal(matchesLinuxMarkdownAnimationPerformanceContract(source), true);
  const patched = applyLinuxMarkdownAnimationPerformancePatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /\.Blockquote-EqEEot\{opacity:1;animation:none\}/u);
  assert.match(patched, /FadeListDecoration-F9SN5z::marker\{animation:none\}/u);
  assert.match(patched, /AdaptiveStreaming-uuYOZc \.FadeIn-RqQvGR/u);
  assert.match(patched, /ImageEnter-TCwnvk\{transform-origin:50%;animation:\.18s ease-out both image-enter-VfEUgK\}/u);
  assert.equal(matchesLinuxMarkdownAnimationPerformanceContract(patched), true);
  assert.equal(applyLinuxMarkdownAnimationPerformancePatch(patched), patched);
});

test("Markdown animation workaround rejects drifted rules and duplicate owners", () => {
  const source = currentMarkdownStylesheetFixture();
  for (const drifted of [
    source.replace("both image-enter-VfEUgK", "both image-pop-VfEUgK"),
    source.replace("--motion-fade-in", "--motion-pop-in"),
    source.replace("fade-in-marker-re9IOT", "fade-in-list-re9IOT"),
    source.replace("fade-in-marker-re9IOT var(--duration,", "fade-in-marker-re9IOT var(--different-duration,"),
    source.replace(":where(:not(.AdaptiveStreaming-uuYOZc)) ", " "),
    source.replace("[data-markdown-animated]:where", "[data-markdown-animated-legacy]:where"),
    source.replace(":where(:not(.AdaptiveStreaming-uuYOZc)) .Blockquote-", ":where(:not(.AdaptiveStreaming-other1)) .Blockquote-"),
    source.replace(
      ".MarkdownRoot-rZKhxa[data-markdown-animated] .FadeIn-RqQvGR,.MarkdownRoot-rZKhxa[data-markdown-animated] .HorizontalRule-ByOEk_,",
      ".MarkdownRoot-rZKhxa[data-markdown-animated] :is(.FadeIn-RqQvGR,.HorizontalRule-ByOEk_),",
    ),
    source + source,
  ]) {
    assert.equal(matchesLinuxMarkdownAnimationPerformanceContract(drifted), false);
    const result = captureWarnings(() => applyLinuxMarkdownAnimationPerformancePatch(drifted));
    assert.equal(result.value, drifted);
    assert.equal(result.warnings.length, 1);
  }
});

test("Markdown stylesheet descriptor patches every async CSS copy of the module", () => {
  const source = currentMarkdownStylesheetFixture();
  const patched = applyLinuxMarkdownAnimationPerformancePatch(source);
  withExtractedApp({
    "async/2e1cf03fbc98.css": `.Other-a1{color:red}${source}`,
    "async/709e2416485c.css": source,
    "async/0ac173e0555e.css": ".MarkdownRoot-rZKhxa[data-markdown-animated]{color:red}",
    "async/24191.7b05d5cf83.js": source,
  }, (root) => {
    const read = (name) => fs.readFileSync(path.join(root, "webview/assets", name), "utf8");
    assert.deepEqual(applyLinuxMarkdownAnimationStylesheetPatch(root), {
      changed: true,
      assetNames: ["async/2e1cf03fbc98.css", "async/709e2416485c.css"],
    });
    assert.equal(read("async/2e1cf03fbc98.css"), `.Other-a1{color:red}${patched}`);
    assert.equal(read("async/709e2416485c.css"), patched);
    assert.equal(read("async/24191.7b05d5cf83.js"), source);
    assert.deepEqual(applyLinuxMarkdownAnimationStylesheetPatch(root), { changed: false, assetNames: [] });
  });
  withExtractedApp({ "async/a.css": patched, "async/b.css": source }, (root) => {
    assert.deepEqual(applyLinuxMarkdownAnimationStylesheetPatch(root), { changed: true, assetNames: ["async/b.css"] });
  });
});

test("Markdown stylesheet descriptor writes nothing when any copy drifted or none exists", () => {
  const source = currentMarkdownStylesheetFixture();
  const drifted = source.replace("both image-enter-VfEUgK", "both image-pop-VfEUgK");
  for (const files of [{}, { "async/a.css": source, "async/b.css": drifted }, { "async/a.css": source + source }]) {
    withExtractedApp(files, (root) => {
      const result = captureWarnings(() => applyLinuxMarkdownAnimationStylesheetPatch(root));
      assert.deepEqual(result.value, { changed: false, assetNames: [] });
      assert.equal(result.warnings.length, 1);
      for (const [name, contents] of Object.entries(files)) {
        assert.equal(fs.readFileSync(path.join(root, "webview/assets", name), "utf8"), contents);
      }
    });
  }
});

test("Backdrop blur workaround drops CPU-rasterized blurs from every stylesheet copy", () => {
  const source = [
    ".ComposerLayoutRoot-XCKS7O{--composer-layout-surface-fill:red;--composer-layout-surface-backdrop-filter:none}",
    "[data-composer-backdrop] .ComposerLayoutRoot-XCKS7O[data-composer-surface-variant=default]" +
      ":not([data-composer-drag-active]){--composer-layout-surface-backdrop-filter:blur(12px)}",
    ".ComposerLayoutBody-uBBf1A{backdrop-filter:var(--composer-layout-surface-backdrop-filter);background-color:red}",
    ".controlSurface-VUAmap:not(:where([data-codex-window-type=browser] *))" +
      "{--tw-backdrop-blur:blur(var(--blur-xl,24px));backdrop-filter:var(--tw-backdrop-blur, ) " +
      "var(--tw-backdrop-brightness, );box-shadow:var(--shadow-viewer-surface)}",
    ".Sidebar-BrIv_Z[data-sidebar-sweep]{backdrop-filter: saturate(180%) blur(calc(15px + 5px)) contrast(1.04) !important}",
    ".keep{--custom-backdrop-brightness:brightness(1.2);backdrop-filter:var(--custom-backdrop-brightness);filter:blur(2px)}",
  ].join("");
  const crossChunk = ".consumer{backdrop-filter:var(--composer-layout-surface-backdrop-filter)}";
  withExtractedApp({ "async/a.css": source, "async/b.css": source, "async/consumer.css": crossChunk }, (root) => {
    assert.deepEqual(applyLinuxBackdropBlurStylesheetPatch(root), {
      changed: true,
      assetNames: ["async/a.css", "async/b.css", "async/consumer.css"],
    });
    const patched = fs.readFileSync(path.join(root, "webview", "assets", "async", "a.css"), "utf8");
    assert.ok(patched.includes("--composer-layout-surface-backdrop-filter:none"));
    assert.ok(patched.includes("--tw-backdrop-blur: ;"));
    assert.ok(patched.includes("backdrop-filter:none"));
    assert.ok(patched.includes("backdrop-filter:var(--tw-backdrop-brightness, )"));
    assert.ok(patched.includes("backdrop-filter: saturate(180%)  contrast(1.04) !important"));
    assert.ok(patched.includes("backdrop-filter:var(--custom-backdrop-brightness);filter:blur(2px)"));
    assert.equal(
      fs.readFileSync(path.join(root, "webview", "assets", "async", "consumer.css"), "utf8"),
      ".consumer{backdrop-filter:none}",
    );
    assert.ok(patched.includes("--composer-layout-surface-fill:red"));
    assert.ok(patched.includes("background-color:red"));
    assert.ok(patched.includes("box-shadow:var(--shadow-viewer-surface)"));
    assert.deepEqual(applyLinuxBackdropBlurStylesheetPatch(root), { changed: false, assetNames: [] });
  });
});

test(
  "performance workarounds match the signed release",
  { skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null },
  () => {
    const root = process.env.CODEX_SIGNED_EXTRACTED_APP;
    const assetsDir = path.join(root, "webview", "assets");
    for (const descriptor of descriptors.filter(({ assetNeedles }) => assetNeedles != null)) {
      const owners = findWebviewAssetsContaining(root, descriptor.assetNeedles)
        .filter((name) => descriptor.assetMatch(fs.readFileSync(path.join(assetsDir, name), "utf8")));
      if (descriptor.allowMultipleAssets) assert.ok(owners.length > 0, descriptor.id);
      else assert.equal(owners.length, 1, descriptor.id);
      for (const owner of owners) {
        const source = fs.readFileSync(path.join(assetsDir, owner), "utf8");
        const patched = descriptor.apply(source);
        assert.notEqual(patched, source, descriptor.id);
        assert.equal(descriptor.apply(patched), patched, descriptor.id);
      }
    }
    const stylesheets = ["", "async"].flatMap((directory) =>
      fs.readdirSync(path.join(assetsDir, directory))
        .filter((name) => name.endsWith(".css"))
        .map((name) => fs.readFileSync(path.join(assetsDir, directory, name), "utf8")));
    const markdown = stylesheets.filter((source) => MARKDOWN_STYLESHEET_NEEDLES.every((needle) => source.includes(needle)));
    assert.ok(markdown.length > 0);
    assert.ok(markdown.every((source) => matchesLinuxMarkdownAnimationPerformanceContract(source)));
    const composer = stylesheets.filter((source) => source.includes("--composer-layout-surface-backdrop-filter:blur("));
    assert.ok(composer.length > 0, "the signed composer backdrop blur is present");
    for (const original of composer) {
      const { source, matched } = patchBackdropBlurStylesheet(original);
      assert.ok(matched);
      assert.notEqual(source, original);
      assert.equal(source.includes("--composer-layout-surface-backdrop-filter:blur("), false);
      assert.equal(source.includes("backdrop-filter:var(--composer-layout-surface-backdrop-filter)"), false);
      assert.equal(patchBackdropBlurStylesheet(source).source, source);
    }
  },
);

// The upstream sidebar pagination sentinel: an IntersectionObserver that asks
// for the next page on its first report and is re-armed every time
// `isFetchingNextPage` changes. The fixture keeps the upstream shape so the
// patch is exercised against the code the app actually ships.
function paginationSentinelFixture() {
  // The shipped chunks hoist the predicate and pass it by name.
  return "function s(e){return e.isIntersecting}" + [
    'var codexLinuxSpacer="min-h-px w-full";',
    'var v=function(){codexLinuxCalls++;};',
    'function codexLinuxSentinel({loadingPlaceholder:p,hasNextPage:f,isFetchingNextPage:m,',
    'onLoadNextPage:h,rootMargin:g,rootRef:x}){',
    'let e=codexLinuxTarget;',
    'let t=new IntersectionObserver(entries=>{entries.some(s)&&(t.disconnect(),v())},',
    '{root:x?.current,rootMargin:g});',
    't.observe(e);',
    'return t;',
    '}',
  ].join("");
}

function paginationSentinelSandbox(rows = 3, groups = rows) {
  const owner = {
    children: { length: groups },
    querySelectorAll: (selector) => {
      if (selector !== '[role="listitem"]') throw new Error(`unexpected selector ${selector}`);
      return { length: rows };
    },
    getAttribute: (name) => (name === "role" ? "list" : null),
  };
  const target = { parentElement: { parentElement: owner } };
  const sandbox = {
    codexLinuxCalls: 0,
    codexLinuxTarget: target,
    codexLinuxObserver: null,
    IntersectionObserver: class {
      constructor(callback, options) {
        sandbox.codexLinuxObserver = { callback, options, disconnected: false };
      }
      observe() {}
      disconnect() {
        sandbox.codexLinuxObserver.disconnected = true;
      }
    },
  };
  sandbox.globalThis = sandbox;
  return { sandbox, owner, target };
}

test("sidebar pagination guard stops the next-page request when the list did not grow", () => {
  const source = paginationSentinelFixture();
  assert.equal(matchesLinuxSidebarPaginationContract(source), true);
  const patched = applyLinuxSidebarPaginationPatch(source);
  assert.notEqual(patched, source);

  const { sandbox, owner, target } = paginationSentinelSandbox(3);
  vm.runInNewContext(patched, sandbox);
  sandbox.codexLinuxSentinel({ rootMargin: "200px", rootRef: { current: {} } });
  const report = () => sandbox.codexLinuxObserver.callback([{ target, isIntersecting: true }]);

  report();
  assert.equal(sandbox.codexLinuxCalls, 1, "the first request still goes out");
  report();
  report();
  assert.equal(sandbox.codexLinuxCalls, 1, "an unchanged list must not request the next page again");

  owner.querySelectorAll = () => ({ length: 4 });
  report();
  assert.equal(sandbox.codexLinuxCalls, 2, "a list that grew still requests the next page");
});

test("sidebar pagination guard counts rows in a grouped sidebar list", () => {
  const source = paginationSentinelFixture();
  const patched = applyLinuxSidebarPaginationPatch(source);
  // The sidebar groups its threads under section containers, so the owner's
  // element children stay the same while the row count grows.
  const { sandbox, owner, target } = paginationSentinelSandbox(11, 2);
  vm.runInNewContext(patched, sandbox);
  sandbox.codexLinuxSentinel({ rootMargin: "200px", rootRef: { current: {} } });
  const report = () => sandbox.codexLinuxObserver.callback([{ target, isIntersecting: true }]);
  report();
  assert.equal(sandbox.codexLinuxCalls, 1);
  report();
  assert.equal(sandbox.codexLinuxCalls, 1, "an unchanged grouped list must not request the next page again");
  owner.querySelectorAll = () => ({ length: 21 });
  report();
  assert.equal(sandbox.codexLinuxCalls, 2, "a grouped list that grew still requests the next page");
  assert.equal(owner.children.length, 2, "the grouped element children never changed");
});

test("sidebar pagination guard keeps upstream behaviour when the owner is not a list", () => {
  const source = paginationSentinelFixture();
  const patched = applyLinuxSidebarPaginationPatch(source);
  const { sandbox, owner, target } = paginationSentinelSandbox(3);
  owner.getAttribute = () => null;
  vm.runInNewContext(patched, sandbox);
  sandbox.codexLinuxSentinel({ rootMargin: "200px", rootRef: { current: {} } });
  const report = () => sandbox.codexLinuxObserver.callback([{ target, isIntersecting: true }]);
  report();
  report();
  assert.equal(sandbox.codexLinuxCalls, 2, "an unknown owner keeps the upstream request behaviour");
});

test("sidebar pagination guard leaves the patched source valid JavaScript", () => {
  const source = paginationSentinelFixture();
  const patched = applyLinuxSidebarPaginationPatch(source);
  assert.equal(javascriptSourceParses(patched), true);
  assert.equal(javascriptSourceParses(source), true);
  assert.equal(applyLinuxSidebarPaginationPatch(patched), patched, "the patch is idempotent");
  assert.equal(matchesLinuxSidebarPaginationContract(patched), true);
});

test("sidebar pagination guard fails closed on a source without the upstream sentinel", () => {
  const foreign = 'function other(){}';
  assert.equal(matchesLinuxSidebarPaginationContract(foreign), false);
  assert.equal(applyLinuxSidebarPaginationPatch(foreign), foreign);
});

// The upstream scroll-linked edge fade rules. The fade distances are
// registered custom properties with an initial value of 0, so switching the
// animation off keeps the mask applied without the gradient.
function scrollFadeStylesheetFixture() {
  return [
    "@supports (animation-timeline:--scroll-fade){",
    ".horizontal-scroll-fade-mask{",
    "-webkit-mask:linear-gradient(to right in oklch, oklch(60% 0 0/0), oklch(85% 0 0) var(--left-fade) calc(100% - var(--right-fade)), oklch(60% 0 0/0));",
    "mask:linear-gradient(to right in oklch, oklch(60% 0 0/0), oklch(85% 0 0) var(--left-fade) calc(100% - var(--right-fade)), oklch(60% 0 0/0));",
    "animation-name:edge-fade-horizontal;",
    "animation-timing-function:linear;",
    "animation-fill-mode:both;",
    "animation-timeline:scroll(self x)}",
    ".horizontal-scroll-fade-mask:dir(rtl){animation-direction:reverse}}",
    "@supports (animation-timeline:--scroll-fade){",
    ".vertical-scroll-fade-mask,.vertical-scroll-fade-mask-top,.vertical-scroll-fade-mask-bottom{",
    "--edge-fade-fixed-top:initial;",
    "animation-name:edge-fade;",
    "animation-timing-function:linear;",
    "animation-fill-mode:both;",
    "animation-timeline:scroll(self y)}",
    ".vertical-scroll-fade-mask{",
    "mask:linear-gradient(to bottom in oklch, oklch(60% 0 0/0), oklch(85% 0 0) var(--top-fade) calc(100% - var(--bottom-fade)), oklch(60% 0 0/0))}}",
  ].join("");
}

test("scroll fade workaround disables the scroll-linked edge fade animations", () => {
  const source = scrollFadeStylesheetFixture();
  for (const needle of SCROLL_FADE_STYLESHEET_NEEDLES) assert.ok(source.includes(needle), needle);
  assert.equal(matchesLinuxScrollFadePerformanceContract(source), true);
  const patched = applyLinuxScrollFadePerformancePatch(source);
  assert.doesNotMatch(patched, /animation-name:edge-fade/u);
  assert.equal((patched.match(/animation-name:none/g) || []).length, 2);
  // The mask and the rest of the rule stay untouched, so the element keeps
  // its mask without the scroll-linked gradient.
  assert.match(patched, /mask:linear-gradient\(to right in oklch/u);
  assert.match(patched, /mask:linear-gradient\(to bottom in oklch/u);
  assert.match(patched, /animation-timeline:scroll\(self x\)/u);
  assert.match(patched, /animation-timeline:scroll\(self y\)/u);
  // The patch is idempotent.
  assert.equal(applyLinuxScrollFadePerformancePatch(patched), patched);
});

test("scroll fade workaround fails closed for a stylesheet it did not write", () => {
  const drifted = scrollFadeStylesheetFixture().replace("animation-name:edge-fade;", "animation-name:edge-fade-vertical;");
  assert.equal(matchesLinuxScrollFadePerformanceContract(drifted), false);
  assert.equal(applyLinuxScrollFadePerformancePatch(drifted), drifted);
  const foreign = ".horizontal-scroll-fade-mask{animation-name:none}";
  assert.equal(matchesLinuxScrollFadePerformanceContract(foreign), false);
  assert.equal(applyLinuxScrollFadePerformancePatch(foreign), foreign);
});

test("scroll fade workaround patches the owning stylesheet and leaves the rest alone", () => {
  const owner = scrollFadeStylesheetFixture();
  const other = ".unrelated{color:red}";
  withExtractedFiles({
    "webview/assets/async/owner.css": owner,
    "webview/assets/async/other.css": other,
  }, (root) => {
    const result = applyLinuxScrollFadeStylesheetPatch(root);
    assert.equal(result.changed, true);
    assert.deepEqual(result.assetNames, ["async/owner.css"]);
    const patched = fs.readFileSync(path.join(root, "webview/assets/async/owner.css"), "utf8");
    assert.doesNotMatch(patched, /animation-name:edge-fade/u);
    assert.equal(fs.readFileSync(path.join(root, "webview/assets/async/other.css"), "utf8"), other);
  });
});

test("scroll fade workaround writes nothing when no stylesheet carries the rules", () => {
  withExtractedFiles({
    "webview/assets/async/other.css": ".unrelated{color:red}",
  }, (root) => {
    const result = captureWarnings(() => applyLinuxScrollFadeStylesheetPatch(root));
    assert.equal(result.value.changed, false);
    assert.deepEqual(result.value.assetNames, []);
    assert.equal(result.warnings.length, 1);
  });
});

test("Neon threadScroller sidebar passes the guarded repeat and rejects drift", t => {
  const engine = require("../../scripts/patches/engine.js");
  const { createPatchReport, enabledFeatureFailuresFromReport } = require("../../scripts/lib/patch-report.js");
  const sidebar = require("./patch.js").find(item => item.id === "sidebar-scroll");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "current-sidebar-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = path.join(root, "webview", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const file = path.join(assets, "sidebar.js");
  const source = currentSidebarFixture().replace("vertical-scroll-fade-mask", "contain-pane-overscroll [&_.threadScroller]");
  fs.writeFileSync(file, source);
  const run = () => {
    const report = createPatchReport();
    report.enabledFeatures = ["linux-performance-workarounds"];
    engine.applyWebviewAssetPatchDescriptors(root, [{ ...sidebar, sourceKind: "feature", featureId: "linux-performance-workarounds" }], {}, report);
    return report;
  };
  assert.equal(run().patches[0].status, "applied");
  const repeat = run();
  assert.equal(repeat.patches[0].status, "already-applied");
  assert.equal(enabledFeatureFailuresFromReport(repeat).length, 0);
  const damaged = fs.readFileSync(file, "utf8").replace(".threadScroller", ".otherScroller");
  fs.writeFileSync(file, damaged);
  assert.equal(enabledFeatureFailuresFromReport(run()).length, 1);
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
});

// The activity body of a turn disclosure, reduced to the values it hands to the
// motion element. Symbols differ from upstream on purpose.
function workedForDisclosureFixture() {
  return [
    'function Body(p){let{activityRef:qa,animateTransition:qb,isCollapsed:qd,onAnimationComplete:qe,shouldUseReducedMotion:qf}=p,qg=qd||qf?.15:M.base.duration;',
    'let blur=qd&&qb&&!qf?"blur(1px)":void 0,overflow=qd||qb?"hidden":"visible";',
    'let initial=!!qb&&!qd&&{height:qf?"auto":0,opacity:0};',
    'let variants={collapsed:{height:qf&&qb?"auto":0,opacity:0},expanded:{height:"auto",opacity:1}};',
    'let qh=qb?qg:0,qi=qd?M.exit:M.base.ease,qj;',
    'return(qj=qb&&qd&&!qf&&{height:{delay:.2-.15,duration:.15,ease:M.exit},opacity:{duration:.15,ease:"easeIn"}},p),',
    '{ref:qa,style:{filter:blur,overflow},inert:qd,initial,animate:qd?"collapsed":"expanded",variants,',
    'onAnimationComplete:qe,transition:{...M.base,duration:qh,ease:qi,...qj}}}',
    'function reveal(n){n.querySelector("[data-auto-review-denied]")}',
  ].join("");
}

function renderDisclosureBody(source, props) {
  const motion = { base: { duration: 0.3, ease: "base" }, exit: "exit" };
  return new Function("M", `${source};return Body`)(motion)(props);
}

test("Worked for disclosure resizes once and keeps every other body contract", () => {
  const source = workedForDisclosureFixture();
  assert.equal(matchesLinuxWorkedForDisclosureContract(source), true);
  const patched = applyLinuxWorkedForDisclosurePatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyLinuxWorkedForDisclosurePatch(patched), patched);
  const onAnimationComplete = () => {};
  for (const isCollapsed of [false, true]) {
    for (const animateTransition of [false, true]) {
      for (const shouldUseReducedMotion of [false, true]) {
        const props = { isCollapsed, animateTransition, shouldUseReducedMotion, onAnimationComplete };
        const before = renderDisclosureBody(source, props);
        const after = renderDisclosureBody(patched, props);
        const { filter, ...style } = after.style;
        assert.equal(filter, undefined);
        assert.deepEqual(style, { overflow: before.style.overflow });
        for (const key of ["inert", "initial", "animate", "variants", "onAnimationComplete"]) {
          assert.deepEqual(after[key], before[key], key);
        }
        const { height, opacity, ...shared } = after.transition;
        assert.equal(shared.duration, before.transition.duration);
        assert.equal(shared.ease, before.transition.ease);
        if (!animateTransition) {
          assert.deepEqual(after.transition, before.transition);
        } else if (!isCollapsed) {
          assert.deepEqual(height, { duration: 0 });
          assert.equal(opacity, undefined);
        } else if (!shouldUseReducedMotion) {
          assert.deepEqual(height, { delay: 0.15, duration: 0 });
          assert.deepEqual(opacity, before.transition.opacity);
        } else {
          assert.deepEqual(after.transition, before.transition);
        }
      }
    }
  }
});

test("Worked for disclosure workaround fails closed on drift, ambiguity and half patches", () => {
  const source = workedForDisclosureFixture();
  const patched = applyLinuxWorkedForDisclosurePatch(source);
  const drifted = [
    source.replace("duration:.15,ease:M.exit", "duration:.25,ease:M.exit"),
    source.replace("...qj}}}", "}}}"),
    source + source,
    source.replace('qd&&qb&&!qf?"blur(1px)":void 0', "void 0"),
    patched.replace("let blur=void 0", 'let blur=qd&&qb&&!qf?"blur(1px)":void 0'),
  ];
  for (const candidate of drifted) {
    assert.notEqual(candidate, source);
    const { value, warnings } = captureWarnings(() => applyLinuxWorkedForDisclosurePatch(candidate));
    assert.equal(value, candidate);
    assert.equal(warnings.length, 1);
    assert.equal(matchesLinuxWorkedForDisclosureContract(candidate), false);
  }
  const unrelated = captureWarnings(() => applyLinuxWorkedForDisclosurePatch("var y=2;"));
  assert.deepEqual(unrelated, { value: "var y=2;", warnings: [] });
});

test("Worked for disclosure descriptor patches CSS disclosure stylesheets idempotently and fails closed", () => {
  const descriptor = descriptors.find(({ id }) => id === "worked-for-disclosure");
  assert.equal(descriptor.phase, "extracted-app:post-webview");
  const cssSample = ".region-abc123{interpolate-size:allow-keywords;min-width:0;height:auto;transition:height var(--transition-duration-basic) var(--ease-enter-snappy), opacity var(--transition-duration-basic) var(--ease-enter-snappy)}.region-abc123[hidden]{display:none}.region-abc123[data-open=false]{opacity:0;height:0;transition:none;overflow-y:clip}.region-abc123[data-closing]{filter:blur(1px);max-height:100vh;transition:height var(--transition-duration-basic) var(--ease-enter-snappy) calc(var(--transition-duration-moderate) - var(--transition-duration-basic)), opacity var(--transition-duration-basic) ease-in, visibility var(--transition-duration-moderate)}.region-abc123[data-instant]{transition:none}";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-worked-for-css-"));
  try {
    const asyncDir = path.join(root, "webview", "assets", "async");
    fs.mkdirSync(asyncDir, { recursive: true });
    const cssPath = path.join(asyncDir, "a.css");
    fs.writeFileSync(cssPath, cssSample, "utf8");
    const first = descriptor.apply(root);
    assert.equal(first.matched, 1);
    assert.equal(first.changed, 1);
    const patched = fs.readFileSync(cssPath, "utf8");
    assert.ok(patched.includes("transition:height 0s, opacity var(--transition-duration-basic)"));
    assert.ok(!patched.includes("filter:blur(1px)"));
    const second = descriptor.apply(root);
    assert.equal(second.matched, 1);
    assert.equal(second.changed, 0);
    assert.equal(fs.readFileSync(cssPath, "utf8"), patched);
    // Negative fail-closed case: drifted stylesheet writes nothing.
    fs.writeFileSync(cssPath, ".region-abc123{interpolate-size:allow-keywords}[data-closing]{opacity:0}[data-instant]{transition:none}", "utf8");
    const drifted = descriptor.apply(root);
    assert.equal(drifted.matched, 0);
    assert.equal(drifted.changed, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Repeated-observer reproduction for the sidebar pagination guard. The sentinel
// is re-armed after every settled request, so each pass builds a new observer
// from the generated code and reports one entry to it.
const PAGINATION_PREDICATES = {
  hoisted: { expression: "isShown", declaration: "function isShown(e){return e.isIntersecting}" },
  inline: { expression: "e=>e.isIntersecting", declaration: "" },
};

function paginationReproductionSource({ expression, declaration }) {
  return (
    `${declaration};function arm({hasNextPage:p,isFetchingNextPage:g,onLoadNextPage:m,rootRef:v,rootMargin:f},el){` +
    `let t=new IntersectionObserver(e=>{e.some(${expression})&&(t.disconnect(),m())},{root:v?.current,rootMargin:f});` +
    `t.observe(el);return t}const spacer="min-h-px w-full";`
  );
}

function runPaginationReproduction(source, scenario) {
  const { passes = 50, role = "list", rows = 21, rowless = false, grow = false, visible, sameObserver = false } = scenario;
  const owner = {
    rows,
    getAttribute: () => role,
    querySelectorAll(selector) {
      if (selector === "*") return { length: this.rows + 3 };
      return { length: rowless ? 0 : this.rows };
    },
  };
  const target = { parentElement: { parentElement: owner } };
  let callback = null;
  let connected = false;
  const sandbox = {
    IntersectionObserver: class {
      constructor(report) { callback = report; }
      observe() { connected = true; }
      disconnect() { connected = false; }
    },
  };
  vm.runInNewContext(source, sandbox);
  const loadedOn = [];
  let pass = 0;
  const props = {
    onLoadNextPage: () => {
      loadedOn.push(pass);
      if (grow) owner.rows += 1;
    },
    rootRef: { current: null },
    rootMargin: "0px",
  };
  for (; pass < passes; pass += 1) {
    if (pass === 0 || !sameObserver) sandbox.arm(props, target);
    if (connected) callback([{ target, isIntersecting: visible(pass) }]);
  }
  return loadedOn;
}

for (const [form, predicate] of Object.entries(PAGINATION_PREDICATES)) {
  const upstream = paginationReproductionSource(predicate);
  const offscreen = () => false;
  const onscreen = () => true;
  const loads = (scenario) =>
    runPaginationReproduction(applyLinuxSidebarPaginationPatch(upstream), scenario).length;

  test(`sidebar pagination repeated observer never loads offscreen (${form} predicate)`, () => {
    assert.notEqual(applyLinuxSidebarPaginationPatch(upstream), upstream);
    for (const scenario of [
      {},
      { grow: true },
      { role: null },
      { rowless: true, grow: true },
    ]) {
      assert.equal(loads({ ...scenario, visible: offscreen }), 0);
    }
  });

  test(`sidebar pagination repeated observer keeps legitimate loading (${form} predicate)`, () => {
    // Proven list owner: an empty result is requested once, growth keeps paging.
    assert.equal(loads({ visible: onscreen }), 1);
    assert.equal(loads({ grow: true, visible: onscreen }), 50);
    // Other callers keep the upstream cadence.
    assert.equal(loads({ role: null, visible: onscreen }), 50);
    // A list without listitem rows pages while its content grows.
    assert.equal(loads({ rowless: true, grow: true, visible: onscreen }), 50);
    assert.equal(loads({ rowless: true, visible: onscreen }), 1);
    // One observer that starts offscreen loads when the sentinel scrolls in.
    assert.deepEqual(
      runPaginationReproduction(applyLinuxSidebarPaginationPatch(upstream), {
        sameObserver: true,
        visible: (pass) => pass >= 10,
      }),
      [10],
    );
  });
}

test("sidebar pagination guard leaves unknown predicate forms untouched", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const unknown = [
    "e=>!e.isIntersecting",
    "e=>e.intersectionRatio>0",
    "e=>e.isIntersecting&&armed",
    "e=>other.isIntersecting",
    "predicates.visible",
  ];
  for (const expression of unknown) {
    const source = paginationReproductionSource({ expression, declaration: "" });
    assert.equal(applyLinuxSidebarPaginationPatch(source), source);
  }
  assert.equal(warn.mock.callCount(), unknown.length);
});
