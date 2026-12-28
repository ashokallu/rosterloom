#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { writePreview } = require("./preview.cjs");

const cases = {
  desktop: { width: 1100 }, tablet: { width: 768 }, mobile: { width: 390 }, "narrow-panel": { width: 1100, panel: 420 },
  unconfirmed: {}, "refresh-error": {}, reconciliation: {}, empty: {},
  "pace-background": {}, "pace-active": {}, "pace-complete": {}, "pace-unknown": {},
  "failure-filter": { failures: true }, "failure-filter-mobile": { failures: true, width: 390 },
  "failure-filter-zoom": { failures: true, width: 390, zoom: 1.5, light: true },
  "activity-team": { activity: true }, "activity-team-mobile": { activity: true, width: 390 },
  "activity-team-zoom": { activity: true, width: 390, zoom: 1.5, light: true },
  "last-turn": { lastTurn: true }, "last-turn-mobile": { lastTurn: true, width: 390 },
  "session-states": { sessionStates: true }, "session-states-mobile": { sessionStates: true, width: 390 },
  "session-states-zoom": { sessionStates: true, width: 390, zoom: 1.5, light: true },
  "copy-diagnostics": { diagnostics: true }, "copy-diagnostics-mobile": { diagnostics: true, width: 390 },
  "copy-diagnostics-zoom": { diagnostics: true, width: 390, zoom: 1.5, light: true },
  "role-grid-workbench": { grid: "workbench", width: 1400 }, "role-grid-inline": { grid: "", width: 1400 },
};

// Mounts the real renderer once more on the requested surface with three role
// cards and one failed session, then measures the grid on both sides of every
// container threshold. Stylesheet text alone cannot prove these widths.
async function checkRoleGrid(page, surface) {
  await page.evaluate(async surface => {
    const bridge = window.__codexLinuxAcpTaskUiBridge, list = bridge.list;
    bridge.list = async payload => {
      const result = await list(payload), roles = new Set();
      const children = result.children.filter(item => {
        const role = /^\[([^\]]+)\]/.exec(item.label || "")?.[1];
        return role && (roles.has(role) || roles.size < 3) && roles.add(role);
      });
      return { ...result, children: children.concat({ ...children[0], childId: "ct_grid_failed", turnStatus: "failed" }) };
    };
    window.setFixture("activity");
    const taskId = document.querySelector("[data-acp-task-id]").dataset.acpTaskId;
    const root = document.createElement("div");
    root.id = "role-grid-check";
    const main = document.querySelector("main");
    main.style.maxWidth = "none";
    main.replaceChildren(root);
    window.acpTaskInlineFactory().mount(root, taskId, [], undefined, surface || undefined);
  }, surface);
  const root = page.locator("#role-grid-check");
  // Failed turns are hidden by default; use the panel's own control.
  await root.locator("[data-acp-activity-mini-group]").nth(2).waitFor({ state: "attached" });
  await root.locator("button", { hasText: /^Show closed/ }).evaluate(button => button.click());
  await root.locator("[data-acp-failed-card]").waitFor({ state: "attached" });
  await page.evaluate(() => {
    for (const details of document.querySelectorAll("#role-grid-check details"))
      if (details.querySelector("[data-acp-sessions-grid]")) details.open = true;
  });
  await root.locator("[data-acp-failed-card]").waitFor();
  const layouts = {};
  for (const rem of [36.5, 37.5, 55.5, 56.5, 74.5, 75.5]) {
    const layout = await page.evaluate(rem => {
      const grid = document.querySelector("#role-grid-check [data-acp-sessions-grid]");
      let body = grid.parentElement;
      while (getComputedStyle(body).containerName !== "acp-sessions") body = body.parentElement;
      Object.assign(body.style, { boxSizing: "content-box", width: rem * 16 + "px", maxWidth: "none" });
      const cards = [...grid.querySelectorAll("[data-acp-activity-mini-group]")];
      // One collapsed card makes the heights unequal, so a stretched row shows.
      cards.forEach((card, index) => { card.open = index !== 0; });
      const box = node => node.getBoundingClientRect();
      const failed = box(grid.querySelector("[data-acp-failed-card]")), rows = new Map();
      for (const card of cards) rows.set(Math.round(box(card).top), [...(rows.get(Math.round(box(card).top)) || []), card]);
      const all = [...cards.map(box), failed];
      return { surface: grid.dataset.acpSessionsGrid, cards: cards.length,
        rowSizes: [...rows.values()].map(row => row.length),
        widths: cards.map(card => Math.round(box(card).width)),
        fillsRow: Math.abs(Math.max(...cards.map(card => box(card).right)) - box(grid).right) <= 1,
        naturalHeight: box(cards[0]).height < box(cards[1]).height - 8,
        failedBelow: failed.top >= Math.max(...cards.map(card => box(card).bottom)) - 1,
        spill: all.some(rect => rect.right > box(grid).right + 1 || rect.left < box(grid).left - 1) };
    }, rem);
    const wanted = rem < 37 ? [1, 1, 1] : rem < 56 ? [2, 1] : [3];
    // Three Workbench cards share the full row. Conversation cards stop at 22rem.
    const wide = surface === "workbench" || rem < 75;
    if (layout.surface !== surface || layout.cards !== 3 || JSON.stringify(layout.rowSizes) !== JSON.stringify(wanted) ||
        Math.max(...layout.widths) - Math.min(...layout.widths) > 1 || !layout.naturalHeight || !layout.failedBelow || layout.spill ||
        (surface === "workbench" && rem > 37 && !layout.fillsRow) || (!wide && layout.fillsRow) ||
        (surface !== "workbench" && Math.max(...layout.widths) > 353))
      throw new Error("Role grid layout at " + rem + "rem: " + JSON.stringify(layout));
    layouts[rem] = layout.widths;
  }
  return layouts;
}

async function runCase(page, name, config, file, out) {
  await page.setViewportSize({ width: config.width || 1100, height: 1000 });
  await page.goto(pathToFileURL(file).href);
  if (config.grid !== undefined) {
    const roleGrid = await checkRoleGrid(page, config.grid);
    await page.locator("#role-grid-check").screenshot({ path: path.join(out, name + ".png") });
    return { roleGrid };
  }
  const activity = page.locator("[data-acp-task-id] > details > summary");
  await activity.click();
  const more = page.locator('[data-acp-activity-more]');
  if (!await more.evaluate(details => details.open))
    await more.locator(':scope > [data-acp-activity-more-summary]').click();
  const sessions = page.locator("[data-acp-task-id] summary").filter({ hasText: /^\s*Sessions\b/i }).first();
  if (!(await sessions.evaluate(summary => summary.parentElement.open))) await sessions.click();
  await page.locator('[data-acp-session-card="ct_fixture_muse"] > summary').click();
  await page.getByText("Conversation up to date", { exact: true }).waitFor();
  if (config.panel) await page.evaluate(width => { document.querySelector("main").style.maxWidth = width + "px"; }, config.panel);
  if (config.zoom) await page.evaluate(zoom => { document.body.style.zoom = zoom; }, config.zoom);
  if (config.light) await page.evaluate(() => {
    document.documentElement.style.colorScheme = "light";
    document.body.style.background = "#fff"; document.body.style.color = "#171717";
  });
  if (config.diagnostics) {
    const collapsedModel = page.locator('[data-acp-session-card="ct_fixture_grok"] > summary [data-acp-session-model]');
    if (!await collapsedModel.isVisible() || await collapsedModel.innerText() !== "grok-4.7 / xhigh")
      throw Error("Collapsed session is missing its model/effort without a detail read");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
      value: { writeText: async value => { window.copiedDiagnostics = value; } } }));
    await page.getByRole("button", { name: "Copy diagnostics for this ACP session", exact: true }).click();
    await page.getByText("Copied to clipboard.", { exact: true }).waitFor();
    const report = await page.evaluate(() => window.copiedDiagnostics);
    if (!report.startsWith("# ACP Session Diagnostics") || !report.includes("ct_fixture_muse") ||
        report.includes("Overlapping background tools") || report.includes("Review model timing and qualification boundaries"))
      throw Error("Diagnostics copy lost identity or included message bodies");
  }
  if (config.activity) {
    await page.evaluate(() => window.setFixture("activity"));
    const ids = () => page.locator("[data-acp-session-card]").evaluateAll(nodes => nodes.map(node => node.dataset.acpSessionCard));
    if ((await ids())[0] !== "ct_activity_architect") throw new Error("In-flight sessions were not sorted first");
    const team = page.getByRole("checkbox", { name: "Show role-assigned sessions for the current turn", exact: true });
    const active = page.getByRole("checkbox", { name: "Show only ACP sessions working now", exact: true });
    await team.check();
    if ((await ids()).length !== 6) throw new Error("Current team lost reused sessions or included unassigned sessions");
    await active.focus(); await page.keyboard.press("Space");
    if (!await active.isChecked()) throw new Error("Keyboard did not enable active-session filter");
    if ((await ids()).sort().join(",") !== "ct_activity_architect,ct_activity_investigator") throw new Error("Active filter mismatch: " + JSON.stringify({
      ids: await ids(), checked: await active.isChecked(), timings: await page.locator("[data-acp-session-timing]").allTextContents() }));
    await page.locator("[data-acp-role-filters]>summary").click();
    await page.getByRole("checkbox", { name: "All roles", exact: true }).uncheck();
    await page.getByRole("checkbox", { name: "Include Planner sessions", exact: true }).check();
    if ((await ids()).length) throw new Error("Role filter did not intersect active work");
    await active.uncheck();
    if ((await ids()).join(",") !== "ct_activity_planner") throw new Error("Idle current-turn planner was lost");
    if (!/Idle since .*Last message/.test(await page.locator("[data-acp-session-timing]").innerText())) throw new Error("Collapsed timing is missing");
    await page.getByRole("checkbox", { name: "All roles", exact: true }).check();
    await page.getByRole("combobox", { name: "Sort ACP sessions", exact: true }).selectOption("message");
    if ((await ids()).length !== 6) throw new Error("All roles did not restore the current team");
    await page.getByRole("combobox", { name: "Sort ACP sessions", exact: true }).selectOption("active");
  }
  if (config.lastTurn) {
    await page.evaluate(() => window.setFixture("last-turn"));
    await page.waitForFunction(() => document.querySelector('[data-acp-session-card="ct_fixture_previous_reused"]'));
    const last = page.getByRole("checkbox", { name: "Show only ACP sessions for the last turn", exact: true });
    const current = page.getByRole("checkbox", { name: "Show only ACP sessions for the current turn", exact: true });
    await last.focus(); await page.keyboard.press("Space");
    const ids = () => page.locator("[data-acp-session-card]").evaluateAll(nodes => nodes.map(node => node.dataset.acpSessionCard).sort());
    if ((await ids()).join(",") !== "ct_fixture_previous_closed,ct_fixture_previous_reused")
      throw Error("Last-turn scope did not include exactly the previous turn's sessions");
    const closed = page.locator('[data-acp-session-link="ct_fixture_previous_closed"]');
    if (/ · (Idle|Working)$/.test(await closed.innerText())) throw Error("Unavailable session was presented as active or idle");
    await current.check();
    if (await last.isChecked() || (await ids()).join(",") !== "ct_fixture_pi")
      throw Error("Current and previous turn scopes did not switch exclusively");
    await last.check();
  }
  if (config.failures) {
    await page.evaluate(() => window.setFixture("filters"));
    const filter = page.getByRole("button", { name: "Filter failed or unavailable ACP sessions", exact: true });
    const cancelled = page.getByRole("button", { name: "Filter cancelled ACP sessions", exact: true });
    await filter.focus(); await page.keyboard.press("Space");
    if (await filter.getAttribute("aria-pressed") !== "true") throw new Error("Keyboard did not enable failure filter");
    const ids = () => page.locator("[data-acp-session-card]").evaluateAll(nodes => nodes.map(node => node.dataset.acpSessionCard).sort().join(","));
    const all = ["ct_fixture_failed", "ct_fixture_cancelled", "ct_fixture_unavailable", "ct_fixture_retained"].sort().join(",");
    if (await ids() !== all.split(",").filter(id => id !== "ct_fixture_cancelled").join(",")) throw new Error("Failure filter included cancellation");
    await cancelled.click();
    if (await ids() !== all) throw new Error("Failure filter included healthy/successful sessions or lost a failure");
    const current = page.getByRole("checkbox", { name: "Show only ACP sessions for the current turn", exact: true });
    await current.check();
    if (await ids() !== all.split(",").filter(id => id !== "ct_fixture_cancelled").join(",")) throw new Error("This turn did not intersect failures");
    if (await page.locator('[data-acp-overview] [data-acp-info-field="Known cost"]>span').innerText() !== "$3.0000") throw new Error("Filtered cost included hidden sessions");
    await current.uncheck();
    if (await ids() !== all) throw new Error("Unchecked This turn did not restore all failures");
    await page.evaluate(() => window.setFixture("empty"));
    await page.getByText("No failed, cancelled, or unavailable sessions", { exact: true }).waitFor();
    await filter.focus(); await page.keyboard.press("Space");
    if (await filter.getAttribute("aria-pressed") !== "false") throw new Error("Empty failure filter could not be disabled");
    await page.evaluate(() => window.setFixture("filters"));
    await filter.click(); await current.check();
  }
  if (config.sessionStates) {
    await page.evaluate(() => window.setFixture("session-states"));
    const ids = () => page.locator("[data-acp-session-card]").evaluateAll(nodes => nodes.map(node => node.dataset.acpSessionCard).sort());
    const open = page.getByRole("button", { name: "Filter open ACP sessions", exact: true });
    const idle = page.getByRole("button", { name: "Filter idle now ACP sessions", exact: true });
    const waiting = page.getByRole("button", { name: "Filter waiting for follow-up ACP sessions", exact: true });
    const checkIds = async expected => {
      if (JSON.stringify(await ids()) !== JSON.stringify(expected.slice().sort())) throw new Error("Session state filter mismatch: " + JSON.stringify(await ids()));
    };
    await open.focus(); await page.keyboard.press("Space");
    if (await open.getAttribute("aria-pressed") !== "true") throw new Error("Keyboard did not select open sessions");
    await checkIds(["ct_state_idle", "ct_state_working", "ct_state_stale", "ct_state_retained"]);
    await idle.click(); await open.click();
    await checkIds(["ct_state_idle", "ct_state_retained"]);
    await idle.click(); await waiting.focus(); await page.keyboard.press("Space");
    await checkIds(["ct_state_idle", "ct_state_stale"]);
    if (!/Activity status stale/.test(await page.locator('[data-acp-session-card="ct_state_stale"]').innerText())) throw new Error("Saved waiting filter certified stale activity");
    if (await page.locator('[data-acp-overview] [data-acp-info-field="Known cost"]>span').innerText() !== "$2.0000") throw new Error("Waiting cost included hidden sessions");
    await page.locator("[data-acp-role-filters]>summary").click();
    await page.getByRole("checkbox", { name: "All roles", exact: true }).uncheck();
    await page.getByRole("checkbox", { name: "Include Critic sessions", exact: true }).check();
    await checkIds(["ct_state_stale"]);
    await page.getByRole("checkbox", { name: "All roles", exact: true }).check();
    await page.locator("[data-acp-role-filters]>summary").click();
    const current = page.getByRole("checkbox", { name: "Show only ACP sessions for the current turn", exact: true });
    await current.check(); await checkIds(["ct_state_idle"]); await current.uncheck();
    const failed = page.getByRole("button", { name: "Filter failed or unavailable ACP sessions", exact: true });
    const cancelled = page.getByRole("button", { name: "Filter cancelled ACP sessions", exact: true });
    await failed.click(); await cancelled.click();
    await checkIds(["ct_state_idle", "ct_state_stale", "ct_state_retained", "ct_state_failed", "ct_state_cancelled"]);
    await failed.click(); await cancelled.click();
    await page.evaluate(() => window.setFixture("empty"));
    await page.getByText("No sessions matching the selected status filters", { exact: true }).waitFor();
    if (!await waiting.isEnabled()) throw new Error("Empty waiting filter cannot be cleared");
    await page.evaluate(() => window.setFixture("session-states"));
    await checkIds(["ct_state_idle", "ct_state_stale"]);
  }
  if (name === "unconfirmed") {
    await page.evaluate(() => window.setFixture("unconfirmed"));
    await page.getByText("Local write callback unconfirmed; no proof of failed send", { exact: true }).waitFor();
  } else if (name === "refresh-error") {
    await page.evaluate(() => window.setFixture("error"));
    await page.getByText("ACP activity refresh failed: Host temporarily unavailable", { exact: true }).waitFor();
    if (!await page.getByText("Review model timing and qualification boundaries. Keep this fixture read-only.", { exact: true }).isVisible()) throw new Error("Error erased the prior conversation");
  } else if (name === "reconciliation") {
    await page.evaluate(() => window.setFixture("failed"));
    await page.locator('[data-acp-session-card="ct_fixture_muse"]').getByText("Session needs reconciliation", { exact: true }).waitFor();
  } else if (name === "empty") {
    await page.evaluate(() => window.setFixture("empty"));
    await page.getByText("0 sessions", { exact: true }).waitFor();
    if (await page.locator("[data-acp-session-links]").isVisible()) throw new Error("Stale shortcuts survived the empty list");
  }
  if (name.startsWith("pace-")) {
    const mode = name.slice(5) === "active" ? "live" : name.slice(5);
    await page.evaluate(mode => window.setStatsFixture(mode), mode);
    const pace = page.locator('[data-cell="pace"] .rail-val');
    const before = await pace.innerText();
    if (mode === "unknown") {
      if (before !== "—") throw new Error("Missing turn timing invented Pace");
    } else {
      if (before !== "~50.0") throw new Error("Background overlap inflated Pace: " + before);
      await page.evaluate(() => window.advanceStatsClock(1000));
      const after = await pace.innerText();
      if (after !== (mode === "complete" ? "~50.0" : "~47.6")) throw new Error("Live/frozen boundary was incorrect: " + after);
    }
  }
  const facts = await page.evaluate(() => {
    const root = document.querySelector("[data-acp-task-id]");
    const nodes = [...document.querySelectorAll("button,select,[data-acp-role-filters] label,[data-acp-session-timing],[data-acp-info-field],[data-acp-session-field],.rail-fig")]
      .filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    return { overflow: document.documentElement.scrollWidth > innerWidth,
      clipped: nodes.filter(node => { const r = node.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth; }).map(node => node.textContent),
      rawIdsVisible: /ct_fixture_|m_fixture_|fixture-turn-id|fixture-tool-call-id/.test(root.innerText),
      sources: window.previewSources };
  });
  if (facts.overflow || facts.clipped.length || facts.rawIdsVisible) throw new Error("Layout or diagnostics failure: " + JSON.stringify(facts));
  await page.screenshot({ path: path.join(out, name + ".png"), fullPage: true });
  return facts;
}

async function main() {
  let out, selected = [];
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out") out = args[++i];
    else if (args[i] === "--case") selected.push(args[++i]);
    else throw new Error("Usage: node scripts/ui/check-preview.cjs --out <absolute-dir> [--case <name> ...]");
  }
  if (!selected.length) selected = Object.keys(cases);
  for (const name of selected) if (!Object.hasOwn(cases, name)) throw new Error("Unknown case: " + name);
  if (!out) throw new Error("--out is required");
  const file = writePreview("both", out);
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true,
    ...(process.env.PLAYWRIGHT_BROWSER_CHANNEL ? { channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL } : {}) });
  const results = [];
  try {
    for (const name of selected) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage(), errors = [];
        page.setDefaultTimeout(10000);
        page.on("pageerror", error => errors.push(error.message));
        const facts = await runCase(page, name, cases[name], file, out);
        if (errors.length) throw new Error(errors.join("; "));
        results.push({ name, passed: true, ...facts });
      } catch (error) { results.push({ name, passed: false, error: error.message }); }
      finally { await context.close(); }
    }
  } finally { await browser.close(); }
  const report = { proofLayer: "source-renderer-fixture", providerCalls: 0, installedAcceptance: false, results };
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed), output: out }));
  if (results.some(r => !r.passed)) process.exitCode = 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
