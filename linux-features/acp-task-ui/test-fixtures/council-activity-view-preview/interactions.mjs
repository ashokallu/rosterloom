"use strict";

// Zero-dispatch interaction check for the Phase 5B Council activity surface
// (B11, Plan.md:591 "Verify that opening a panel or changing a display state
// does not dispatch work"). It drives the real preview page in a sandboxed
// browser and asserts that every host call made by display interactions is
// one of the stored-state read/invalidation routes, and that the disclosure
// is keyboard-operable with correct aria state.
//
// Usage: UI_NODE=<node> UI_NODE_MODULES=<node_modules> UI_BROWSER=<chrome> \
//   node interactions.mjs <preview.html>

const path = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { createRequire } = await import("node:module");

const args = process.argv.slice(2);
const html = args[0];
let modulesRoot = null;
let browserPath = null;
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--modules") modulesRoot = args[++i];
  else if (args[i] === "--browser") browserPath = args[++i];
}
if (!html || !modulesRoot || !browserPath) {
  throw new Error("Usage: node interactions.mjs <preview.html> --modules <node_modules> --browser <chrome>");
}

const requireFrom = createRequire(path.join(modulesRoot, "noop.js"));
const { chromium } = requireFrom("playwright-core");

const ALLOWED_HOST_CALLS = new Set([
  "readCouncilActivityView",
  "subscribeCouncilActivityAuthzInvalidation",
  "onCouncilActivityAuthzInvalidation",
  "armCouncilActivityAuthzInvalidation",
  "stopCouncilActivityAuthzInvalidation",
]);

function assert(condition, label) {
  if (!condition) {
    console.error("INTERACTION_FAIL " + label);
    process.exitCode = 1;
    throw new Error(label);
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: browserPath });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  await page.goto(pathToFileURL(path.resolve(html)).href);
  await page.waitForFunction(() => typeof window.setPreviewState === "function");

  const forbidden = new Set(["inspectWorkflowReadiness", "prepareGrant", "grantCommit", "startGrantedChild",
    "sendGrantedFollowUp", "revokeGrant", "rebindCheckout", "setAcpStartupEnabled"]);

  async function checkState(state, sentencePattern) {
    await page.evaluate((name) => window.setPreviewState(name), state);
    const summary = await page.locator("[data-council-summary]").first().textContent().catch(() => null);
    if (sentencePattern) assert(summary && sentencePattern.test(summary), state + " summary copy");
    const calls = await page.evaluate(() => window.__councilHostCalls.slice());
    const unexpected = calls.filter((name) => !ALLOWED_HOST_CALLS.has(name) || forbidden.has(name));
    assert(unexpected.length === 0, state + " display events made no dispatch/readiness calls: " + unexpected.join(","));
    console.log("INTERACTION_OK " + state + " hostCalls=" + calls.length);
  }

  // B07: held with ACP off — the drawer is keyboard-operable and display
  // events stay on the stored-state routes.
  await checkState("b07-acp-off-held", /Protected acceptance held/);
  const summaryControl = page.locator("[data-council-details] > summary").first();
  await page.evaluate(() => {
    window.__toggleLog = [];
    document.querySelectorAll("[data-council-details]").forEach((el) =>
      el.addEventListener("toggle", () => window.__toggleLog.push(el.open)));
  });
  await summaryControl.focus();
  // The fixture leaves this drawer open: Enter must close it and report the
  // change, then reopen it — keyboard operability in both directions.
  await page.keyboard.press("Enter");
  await page.waitForTimeout(80);
  let expanded = await summaryControl.getAttribute("aria-expanded");
  let open = await page.evaluate(() => Array.from(document.querySelectorAll("[data-council-details]")).map((el) => el.open));
  let toggleLog = await page.evaluate(() => window.__toggleLog.slice());
  console.log("INTERACTION_DIAG afterFirstEnter aria=" + expanded + " openStates=" + JSON.stringify(open) + " toggles=" + JSON.stringify(toggleLog));
  assert(expanded === "false" && open[0] === false, "keyboard closes the drawer and reports aria-expanded=false");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(80);
  expanded = await summaryControl.getAttribute("aria-expanded");
  open = await page.evaluate(() => Array.from(document.querySelectorAll("[data-council-details]")).map((el) => el.open));
  console.log("INTERACTION_DIAG afterSecondEnter aria=" + expanded + " openStates=" + JSON.stringify(open));
  assert(expanded === "true" && open[0] === true, "keyboard reopens the drawer and reports aria-expanded=true");

  // B05: counters render and display changes stay read-only.
  await checkState("b05-round-active", /Critique round 2 of 3/);
  const counters = await page.locator("[data-council-counter]").allTextContents();
  assert(counters.some((text) => /Round 2 of 3/.test(text)), "round counter badge present");
  assert(counters.some((text) => /Usage: 4 calls/.test(text)), "usage counter badge present");

  // B02: the opened panel band shows availability while the inline seam
  // stays quiet.
  await checkState("b02-panel-availability", /Baseline only · 3 roles enabled, none needed for this request\./);
  const inlineChildren = await page.evaluate(() =>
    document.querySelectorAll("#activity [data-acp-council-activity-band] [data-council-activity-view]").length);
  assert(inlineChildren === 0, "quiet inline seam renders no band (B01/B02)");

  // B11: revocation invalidation is display-side only.
  await checkState("b11-revoked-fresh", null);
  await checkState("b01-quiet-direct", null);

    console.log("INTERACTION_ALL_OK");
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error("INTERACTION_FAIL " + (error && error.message ? error.message : String(error)));
  process.exitCode = 1;
});
