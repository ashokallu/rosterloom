"use strict";

// Source-preview generator for Phase 5B Council activity states. It embeds
// the real production factories freshly from source (the ACP activity row
// factory with the Phase 5B hook, and the Council activity view surface) plus
// the synthetic fixture, and writes a fresh HTML plus capture manifest under
// output/playwright/<slug>/. Rerun after any source edit; the capture helper
// binds PNG digests to these sources.

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const ROOT = path.resolve(__dirname, "../../../..");
const slug = process.argv[2] || "council-activity-view-5b";
if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug)) throw new Error("Usage: node generate.cjs <task-slug>");
const outDir = path.join(ROOT, "output", "playwright", slug);
if (fs.existsSync(outDir)) throw new Error("Evidence directory already exists; choose a new slug");
fs.mkdirSync(outDir, { recursive: true });

function fresh(relative) {
  const file = path.join(ROOT, relative);
  delete require.cache[require.resolve(file)];
  return require(file);
}

const SOURCES = [
  "linux-features/acp-task-ui/renderer/council-activity-view.js",
  "linux-features/acp-task-ui/renderer/task-inline.js",
  "linux-features/acp-task-ui/renderer/task-ui.js",
  "linux-features/acp-task-ui/patch.js",
  "linux-features/acp-task-ui/preview.cjs",
  "linux-features/acp-task-ui/test-fixtures/council-activity-view-preview/fixture.cjs",
];

const sources = {};
const scriptParts = [];
function add(file, code) {
  sources[file] = createHash("sha256").update(fs.readFileSync(path.join(ROOT, file))).digest("hex");
  scriptParts.push(code);
}

add("linux-features/acp-task-ui/patch.js",
  "window.__codexLinuxAcpMarkdown=(" + fresh("linux-features/acp-task-ui/patch.js").acpMarkdownFactory.toString() + ")();" +
  "window.acpTaskInlineFactory=" + fresh("linux-features/acp-task-ui/patch.js").acpTaskInlineFactory.toString() + ";");
add("linux-features/acp-task-ui/renderer/council-activity-view.js",
  "window.acpCouncilActivityViewFactory=" + fresh("linux-features/acp-task-ui/renderer/council-activity-view.js").acpCouncilActivityViewFactory.toString() + ";" +
  "window.__codexLinuxAcpCouncilActivityView=(window.acpCouncilActivityViewFactory)();");
add("linux-features/acp-task-ui/preview.cjs",
  "(" + fresh("linux-features/acp-task-ui/preview.cjs").toString() + ")();");
add("linux-features/acp-task-ui/test-fixtures/council-activity-view-preview/fixture.cjs",
  "(" + fresh("linux-features/acp-task-ui/test-fixtures/council-activity-view-preview/fixture.cjs").toString() + ")();");

const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; script-src &#39;unsafe-inline&#39;; style-src &#39;unsafe-inline&#39;; img-src data:; connect-src &#39;none&#39;; frame-src &#39;none&#39;; form-action &#39;none&#39;; base-uri &#39;none&#39;">' +
  '<title>Phase 5B council activity view preview</title><style>:root{color-scheme:dark}body{margin:0;background:#181818;color:#ededed;font:14px Arial,sans-serif;letter-spacing:0}' +
  'main{max-width:960px;margin:20px auto;padding:0 16px}p{margin:8px 0}button,summary{font:inherit}' +
  '[data-preview-seam-placeholder]{border:1px dashed #666;border-radius:12px;padding:10px 12px;margin:10px 0;color:#aaa;font-size:12px}' +
  '</style></head><body><main>' +
  '<div id="activity"></div>' +
  '<div id="panel-seam" data-preview-seam-placeholder="task-ui.js dialog seam">Panel seam placeholder (task-ui.js dialog). The addition below is the Phase 5B availability band:<div id="panel-band"></div></div>' +
  '</main><script>window.previewSources=' + JSON.stringify(sources) + ';\n' +
  scriptParts.join("\n").replace(/<\/script/gi, "<\\/script") +
  '</script></body></html>';

fs.writeFileSync(path.join(outDir, "preview.html"), html, { flag: "wx", mode: 0o600 });

const darkStates = [
  "b01-quiet-direct",
  "b02-panel-availability",
  "b03-main-owned",
  "b03b-self-review",
  "b04-same-model-fallback",
  "b05-round-active",
  "b05b-round-reserved",
  "b05c-round-exhausted",
  "b05d-round-inherited",
  "b06-delayed-assessment",
  "b07-acp-off-held",
  "b07b-unfavorable-verdict",
  "b08-dirty-custody",
  "b09-unsupported-enforcement",
  "b10-qualified-acceptance",
  "b10b-uncertain-effect",
  "b11-revoked-fresh",
  "b11b-drawer-expanded"
];
const cases = darkStates.map((state) => ({ id: state + "-dark-1440", width: 1440, height: 1100, theme: "dark", state }));
cases.push({ id: "b05c-round-exhausted-dark-420", width: 420, height: 1000, theme: "dark", state: "b05c-round-exhausted" });
cases.push({ id: "b10-qualified-acceptance-light-1440", width: 1440, height: 1100, theme: "light", state: "b10-qualified-acceptance" });

// The capture helper accepts 1–12 named cases per manifest, so the plates
// run across two manifests with separate exclusive capture directories.
const half = Math.ceil(cases.length / 2);
for (const [index, chunk] of [cases.slice(0, half), cases.slice(half)].entries()) {
  const captureName = "captures-" + (index + 1);
  const manifest = {
    schemaVersion: 1,
    synthetic: true,
    html: "output/playwright/" + slug + "/preview.html",
    output: "output/playwright/" + slug + "/" + captureName,
    canvas: "#activity",
    timeZone: "Asia/Calcutta",
    sourceFiles: SOURCES,
    cases: chunk
  };
  const manifestName = "manifest-" + (index + 1) + ".json";
  fs.writeFileSync(path.join(outDir, manifestName), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log("output/playwright/" + slug + "/" + manifestName);
}
