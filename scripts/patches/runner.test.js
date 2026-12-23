"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  createPatchReport,
  enabledFeatureFailuresFromReport,
} = require("../lib/patch-report.js");
const {
  allPatchPolicies,
  corePatchDescriptors,
  createMainBundleContext,
  patchExtractedApp,
  requiredPatchNamesForProfile,
  snapshotJavaScriptAssets,
  validateChangedJavaScriptAssets,
} = require("./runner.js");
const { findMainProcessChunks } = require("./lib/assets.js");
const { findMatchingBrace } = require("./lib/minified-js.js");

const emptyConfig = path.join(__dirname, "..", "..", "linux-features", "features.example.json");

test("the official Linux baseline registers the required compatibility patch", () => {
  const expected = [
    { id: "shell-env-startup", phase: "extracted-app:pre-webview", ciPolicy: "required-upstream" },
  ];
  assert.deepEqual(corePatchDescriptors().map(({ id, phase, ciPolicy }) => ({ id, phase, ciPolicy })), expected);
  assert.deepEqual(allPatchPolicies({ featuresConfigPath: emptyConfig }), expected.map(({ id, ...rest }) => ({ name: id, ...rest })));
  assert.deepEqual(requiredPatchNamesForProfile("upstream-build", { featuresConfigPath: emptyConfig }), expected.map(({ id }) => id));
});

test("the signed baseline consumes quit approval and preserves shell readiness ordering", {
  skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null,
}, () => {
  const mainProcess = findMainProcessChunks(process.env.CODEX_SIGNED_EXTRACTED_APP);
  assert.ok(mainProcess, "Expected the verified main-process chunks");
  const chunks = mainProcess.chunks.map((name) => ({
    name,
    source: fs.readFileSync(path.join(mainProcess.buildDir, name), "utf8"),
  }));
  const uniqueOwner = (markers, description) => {
    const owners = chunks.filter(({ source }) =>
      markers.every((marker) => source.includes(marker)));
    assert.equal(
      owners.length,
      1,
      `Expected one ${description}; found ${owners.map(({ name }) => name).join(", ") || "none"}`,
    );
    return owners[0].source;
  };

  const quitOwner = uniqueOwner([
    "canQuitWithoutPrompt(){return this.allowQuitWithoutPrompt}",
    "markQuitApproved(){this.allowQuitWithoutPrompt=!0}",
    "hasPendingLocalGitReviewComments:",
    '.app.on("before-quit",',
  ], "native approved-quit lifecycle owner");
  const identifier = "[A-Za-z_$][\\w$]*";
  const lifecycleHeader = new RegExp(
    `function\\(\\{[^{}]*quitState:(?<quitState>${identifier}),` +
      `windows:(?<windows>${identifier}),[^{}]*` +
      `hasPendingLocalGitReviewComments:(?<pending>${identifier}),[^{}]*\\}\\)\\{`,
    "gu",
  );
  const lifecycleMatches = [...quitOwner.matchAll(lifecycleHeader)];
  assert.equal(lifecycleMatches.length, 1, "Expected one native quit lifecycle owner");
  const { quitState, windows, pending } = lifecycleMatches[0].groups;
  const lifecycleOpen = lifecycleMatches[0].index + lifecycleMatches[0][0].length - 1;
  const lifecycleClose = findMatchingBrace(quitOwner, lifecycleOpen);
  assert.ok(lifecycleClose > lifecycleOpen, "Expected a complete native quit lifecycle owner");
  const lifecycleBody = quitOwner.slice(lifecycleOpen, lifecycleClose + 1);
  const beforeQuitPattern = new RegExp(
    `${identifier}\\.app\\.on\\("before-quit",(?<event>${identifier})=>\\{`,
    "gu",
  );
  const beforeQuitMatches = [...lifecycleBody.matchAll(beforeQuitPattern)];
  assert.equal(beforeQuitMatches.length, 1, "Expected one native before-quit handler");
  const handlerOpen = beforeQuitMatches[0].index + beforeQuitMatches[0][0].length - 1;
  const handlerClose = findMatchingBrace(lifecycleBody, handlerOpen);
  assert.ok(handlerClose > handlerOpen, "Expected a complete native before-quit handler");
  const handlerBody = lifecycleBody.slice(handlerOpen, handlerClose + 1);
  const approvalGate = `!${quitState}.canQuitWithoutPrompt()`;
  const pendingCheck = `${pending}()`;
  const localApproval = `${quitState}.markQuitApproved()`;
  const quittingTransition = `${windows}.markAppQuitting()`;
  assert.equal(handlerBody.split(approvalGate).length - 1, 1);
  const pendingMatches = [...handlerBody.matchAll(new RegExp(`(?<![\\w$.])${pending}\\(\\)`, "g"))];
  assert.equal(pendingMatches.length, 1);
  const pendingResult = new RegExp(`(?<result>${identifier})=${pending}\\(\\)`, "u").exec(handlerBody)?.groups.result;
  assert.ok(pendingResult, "Expected the pending-review result to be retained for quit approval");
  assert.equal(handlerBody.split(localApproval).length - 1, 2);
  assert.match(
    handlerBody,
    new RegExp(`=>\\{${pendingResult}&&${quitState}\\.markQuitApproved\\(\\),${identifier}\\.app\\.quit\\(\\)\\}`, "u"),
  );
  assert.ok(
    handlerBody.includes(`:(${localApproval},!0)`),
    "Expected immediate approval after the native confirmation completes",
  );
  assert.equal(handlerBody.split(quittingTransition).length - 1, 1);
  assert.ok(handlerBody.indexOf(approvalGate) < pendingMatches[0].index);
  assert.ok(pendingMatches[0].index < handlerBody.indexOf(localApproval));
  assert.ok(handlerBody.lastIndexOf(localApproval) < handlerBody.indexOf(quittingTransition));

  const shellOwner = uniqueOwner([
    "main app.whenReady resolved",
    "shell environment hydrated",
  ], "upstream shell-startup owner");
  const readyPattern = new RegExp(
    `await ${identifier}\\.app\\.whenReady\\(\\),${identifier}\\(` +
      `"main app\\.whenReady resolved"`,
    "gu",
  );
  const shellStartPattern = new RegExp(
    `(?:let|const) ${identifier}=Date\\.now\\(\\),${identifier}=` +
      `${identifier}\\.${identifier}\\(\\),${identifier}=${identifier}=>\\{` +
      `${identifier}\\("shell environment hydrated"`,
    "gu",
  );
  const readyMatches = [...shellOwner.matchAll(readyPattern)];
  const shellStartMatches = [...shellOwner.matchAll(shellStartPattern)];
  assert.equal(readyMatches.length, 1, "Expected one awaited main app readiness boundary");
  assert.equal(shellStartMatches.length, 1, "Expected one shell-environment startup call");
  assert.ok(
    shellStartMatches[0].index > readyMatches[0].index,
    "Shell-environment startup must follow awaited app readiness",
  );
});

test("the signed fork placement path no longer depends on retired sidebar rollouts", {
  skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null,
}, () => {
  const buildDir = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite", "build");
  const chunks = fs.readdirSync(buildDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => ({
      name: entry.name,
      source: fs.readFileSync(path.join(buildDir, entry.name), "utf8"),
    }));
  const retiredGates = [
    "sidebarCustomSectionsEnabled",
    "useAppServerCustomSections",
    "codex-app-server-custom-sections",
  ];
  for (const gate of retiredGates) {
    assert.equal(
      chunks.some(({ source }) => source.includes(gate)),
      false,
      `Retired fork-placement gate returned: ${gate}`,
    );
  }

  assert.equal(
    chunks.some(({ source }) => source.includes("readPlacement:")),
    false,
    "Retired readPlacement fork contract returned",
  );

  const owners = chunks.filter(({ source }) =>
    source.includes('"codex-sidebar-sort-mode-v1"') &&
    source.includes('"flat-project-sidebar-preferences-v1"') &&
    source.includes("preparePlacement:") &&
    source.includes("Fork placement identity does not match its receiving owner") &&
    source.includes('updateGlobalState("sidebar-project-thread-orders"'));
  assert.equal(
    owners.length,
    1,
    `Expected one current fork placement owner; found ${owners.map(({ name }) => name).join(", ") || "none"}`,
  );
  const [{ source }] = owners;
  const identifier = "[A-Za-z_$][\\w$]*";
  const headers = [...source.matchAll(new RegExp(
    `preparePlacement:(?<request>${identifier})=>\\(function\\(` +
      `(?<context>${identifier}),(?<params>${identifier})\\)\\{`,
    "gu",
  ))];
  assert.equal(headers.length, 1, "Expected one preparePlacement implementation in its semantic owner");
  const header = headers[0];
  const bodyOpen = header.index + header[0].length - 1;
  const bodyClose = findMatchingBrace(source, bodyOpen);
  assert.ok(bodyClose > bodyOpen, "Expected a complete preparePlacement implementation");
  const body = source.slice(bodyOpen, bodyClose + 1);
  assert.doesNotMatch(body, /execution-config-loading|getReadyClient|checkGate/u);

  const { context, params } = header.groups;
  const placement = new RegExp(
    `${identifier}=${params}\\.ephemeral\\|\\|${params}\\.sideConversation` +
      `\\?null:${params}\\.placement\\?\\?\\(`,
    "u",
  ).exec(body);
  assert.ok(
    placement,
    "Expected ephemeral and side conversations to skip saved placement while explicit placement wins",
  );

  const storageContract = new RegExp(
    `(?<sort>${identifier})\\.safeParse\\((?<storage>${identifier})\\.storage\\.readValue\\("codex-sidebar-sort-mode-v1"\\)\\)\\.data,` +
      `(?<preferences>${identifier})=(?<schemas>${identifier})\\.${identifier}\\(\\{projectSortMode:\\k<sort>\\.optional\\(\\)\\}\\)\\.safeParse\\(\\k<storage>\\.storage\\.readValue\\("flat-project-sidebar-preferences-v1"\\)\\)\\.data`,
    "u",
  ).exec(body);
  assert.ok(storageContract, "Expected direct placement storage reads");
  assert.ok(
    body.includes(`${storageContract.groups.storage}=${context}`),
    "Expected placement storage reads to use the receiving owner context",
  );
  assert.equal(body.split('updateGlobalState("sidebar-project-thread-orders"').length - 1, 1);
  assert.equal(body.split("Fork placement account retired").length - 1, 3);
});

test("runner context exposes enabled feature IDs", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "runner-context-"));
  try {
    const config = path.join(temp, "features.json");
    fs.writeFileSync(config, '{"enabled":["frameless-titlebar"]}\n');
    const context = createMainBundleContext(null, { featuresConfigPath: config });
    assert.deepEqual(context.enabledFeatureIds, ["frameless-titlebar"]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("required core drift is reported without changing unmatched assets", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-baseline-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mainDir = path.join(root, ".vite", "build");
  const webviewDir = path.join(root, "webview", "assets");
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(webviewDir, { recursive: true });
  const main = path.join(mainDir, "early-bootstrap.js");
  const webview = path.join(webviewDir, "app-initial-A.js");
  fs.writeFileSync(main, "const officialMain=true;\n");
  fs.writeFileSync(webview, "official-webview\n");
  const mainBefore = fs.readFileSync(main);
  const webviewBefore = fs.readFileSync(webview);
  const report = createPatchReport();
  patchExtractedApp(root, { report, featuresConfigPath: emptyConfig });
  assert.deepEqual(fs.readFileSync(main), mainBefore);
  assert.deepEqual(fs.readFileSync(webview), webviewBefore);
  for (const name of ["shell-env-startup"]) {
    assert.equal(report.patches.find((patch) => patch.name === name)?.status, "failed-required");
  }
});

test("the portable core registry applies shell deferral", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-shell-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mainDir = path.join(root, ".vite", "build");
  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(path.join(mainDir, "early-bootstrap.js"), "const officialMain=true;");
  const shell = path.join(mainDir, "early-bootstrap-1-0123456789abcdef.js");
  fs.writeFileSync(shell, 'let load=async function(a,b){let abort,start=Date.now();e.app.isPackaged||clean();' +
    'let result=await(abort=new AbortController,spawn({interactive:!0,extraEnv:{},signal:abort.signal}));' +
    'let record={resultSource:"load"};log("Failed to load shell env",record);return result}');
  const report = createPatchReport();
  patchExtractedApp(root, { report, featuresConfigPath: emptyConfig });
  assert.match(fs.readFileSync(shell, "utf8"), /await new Promise\(setImmediate\)/);
  assert.equal(report.patches.find((patch) => patch.name === "shell-env-startup")?.status, "applied");
});

test("missing main bundle records enabled feature drift", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-missing-main-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "features.json");
  fs.writeFileSync(config, '{"enabled":["frameless-titlebar"]}\n');
  const report = createPatchReport();

  patchExtractedApp(root, { report, featuresConfigPath: config });

  const entry = report.patches.find((patch) =>
    patch.name === "feature:frameless-titlebar:main-process");
  assert.ok(entry);
  assert.equal(entry.status, "skipped-optional");
  assert.equal(entry.enforceWhenEnabled, true);
  assert.equal(entry.unavailable, true);
  assert.equal(
    enabledFeatureFailuresFromReport(report).some((failure) => failure.name === entry.name),
    true,
  );
});

test("changed JavaScript syntax validation accepts scripts and modules", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-syntax-valid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, "script.js");
  const module = path.join(root, "module.mjs");
  fs.writeFileSync(script, "const before = true;\n");
  fs.writeFileSync(module, "export const before = true;\n");
  const before = snapshotJavaScriptAssets(root);
  fs.writeFileSync(script, "const after = true;\n");
  fs.writeFileSync(module, "export const after = true;\n");
  assert.deepEqual(validateChangedJavaScriptAssets(root, before), ["module.mjs", "script.js"]);
});

test("changed JavaScript syntax validation rejects invalid output with a bounded path", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-syntax-invalid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "main.js");
  fs.writeFileSync(target, "const before = true;\n");
  const before = snapshotJavaScriptAssets(root);
  fs.writeFileSync(target, "const broken = :;\n");
  assert.throws(
    () => validateChangedJavaScriptAssets(root, before),
    /Patched JavaScript syntax validation failed for main\.js: SyntaxError:/u,
  );
});

test("syntax validation rejects removed assets but skips unchanged invalid upstream bytes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-syntax-removed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, "upstream.js");
  fs.writeFileSync(target, "const upstream = :;\n");
  const before = snapshotJavaScriptAssets(root);
  assert.deepEqual(validateChangedJavaScriptAssets(root, before), []);
  fs.rmSync(target);
  assert.throws(
    () => validateChangedJavaScriptAssets(root, before),
    /removed JavaScript assets: upstream\.js/u,
  );
});

test("main-process chunks are the rspack early-bootstrap entry and its numbered chunks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-rspack-chunks-"));
  try {
    const buildDir = path.join(root, ".vite", "build");
    fs.mkdirSync(buildDir, { recursive: true });
    for (const name of [
      "early-bootstrap.js",
      "early-bootstrap-916-2f6483d5bfd826f1.js",
      "early-bootstrap-87-929aa7e5d829f2a8.js",
      "worker.js",
      "worker-904-f6f849be9d0ea1f7.js",
      "preload.js",
      "main-legacy.js",
    ]) {
      fs.writeFileSync(path.join(buildDir, name), "");
    }
    assert.deepEqual(findMainProcessChunks(root), {
      buildDir,
      chunks: [
        "early-bootstrap-87-929aa7e5d829f2a8.js",
        "early-bootstrap-916-2f6483d5bfd826f1.js",
        "early-bootstrap.js",
      ],
    });
    assert.equal(findMainProcessChunks(path.join(root, "missing")), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
