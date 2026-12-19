#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { writePreview } = require("./preview.cjs");

// Runs in the page. Reads the spans that paint the text: their wrappers inherit
// the row colour, so comparing wrappers says nothing about what is visible.
function memberFieldProblems() {
  const problems = [], seen = new Map();
  const rows = [...document.querySelectorAll('[data-acp-member-role] [data-acp-model-chip]')].filter(row => row.checkVisibility());
  const add = (key, node) => seen.set(key, (seen.get(key) || new Set()).add(getComputedStyle(node).color));
  for (const row of rows) {
    for (const field of ['model', 'effort', 'access'])
      if (!row.querySelector('[data-acp-member-field=' + field + ']')?.textContent) problems.push('Row without a ' + field + ' field');
    const access = row.querySelector('[data-acp-member-field=access]');
    if (access?.dataset.acpMemberFieldState !== 'pending' && !row.querySelector('[data-acp-member-field=workspace]')?.textContent)
      problems.push('Row without a workspace field');
    for (const node of row.querySelectorAll('[data-acp-member-field]'))
      add([node.dataset.acpMemberField, node.dataset.acpMemberFieldState].filter(Boolean).join(':'), node);
    for (const node of row.querySelectorAll('[data-acp-member-separator]')) add('separator', node);
    const status = row.querySelector('[data-acp-role-write-state]');
    if (status) add('status:' + status.dataset.acpSeverity, status);
  }
  for (const [key, colors] of seen) if (colors.size !== 1) problems.push(key + ' has ' + colors.size + ' colors across role rows');
  const color = key => [...seen.get(key) || []][0];
  for (const [a, b] of [['model', 'effort'], ['model', 'separator'], ['effort', 'separator'],
    ['access:trusted', 'access:sandboxed'], ['status:neutral', 'status:success'], ['status:neutral', 'model']])
    if (seen.has(a) && seen.has(b) && color(a) === color(b)) problems.push(a + ' and ' + b + ' share a color');
  return { problems, rows: rows.length, fields: [...seen.keys()].sort() };
}

// Focused run: every role card open, with one model held as a trusted and a sandboxed choice.
async function checkMemberFields(browser, file) {
  const results = [];
  for (const theme of ['dark', 'light']) for (const width of [1100, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await context.newPage();
      await page.goto(pathToFileURL(file).href);
      await page.evaluate(scheme => {
        document.documentElement.style.colorScheme = scheme;
        const host = window.__codexLinuxAcpTaskUiBridge, load = host.loadCouncilDefaults;
        host.loadCouncilDefaults = async () => {
          const policy = structuredClone(await load());
          policy.defaults[0].access = { mode: 'trusted-full-host', target: 'current-branch' };
          return policy;
        };
      }, theme);
      await page.locator('summary').first().click();
      await page.getByRole('button', { name: 'Load project council', exact: true }).click();
      await page.locator('[data-acp-focus="muse:settings-toggle"]').click();
      await page.locator('[data-acp-focus="muse:choice:0:twin"]').click();
      await page.locator('[data-acp-focus="role-roster-toggle"]').click();
      for (const role of ['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer'])
        await page.locator('[data-acp-focus="role-toggle-' + role + '"]').click();
      const facts = await page.evaluate(memberFieldProblems);
      // Four agents plus the second access choice, in each of six roles.
      if (facts.rows !== 30) facts.problems.push('Expected 30 visible role rows, found ' + facts.rows);
      for (const field of ['access:trusted', 'access:sandboxed', 'workspace:set', 'separator', 'status:neutral'])
        if (!facts.fields.includes(field)) facts.problems.push('Fixture did not show ' + field);
      results.push({ name: theme + '-' + width, passed: !facts.problems.length, ...facts });
    } catch (error) { results.push({ name: theme + '-' + width, passed: false, error: error.message }); }
    finally { await context.close(); }
  }
  return results;
}

async function main() {
  const memberFieldsOnly = process.argv[2] === "--member-fields";
  if (memberFieldsOnly) process.argv.splice(2, 1);
  const out = process.argv[2];
  if (!out || process.argv.length !== 3) throw Error("Usage: node scripts/ui/check-council-preview.cjs [--member-fields] <absolute-output-dir>");
  const file = writePreview("council", out);
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true,
    ...(process.env.PLAYWRIGHT_BROWSER_CHANNEL ? { channel: process.env.PLAYWRIGHT_BROWSER_CHANNEL } : {}) });
  const cases = [
    { name: "desktop", width: 1100 }, { name: "narrow-panel", width: 1100, panel: 420 },
    { name: "mobile", width: 390 }, { name: "zoom-light", width: 390, zoom: 1.5, light: true },
    { name: "desktop-light", width: 1100, light: true },
  ], results = [];
  try {
    if (memberFieldsOnly) results.push(...await checkMemberFields(browser, file));
    else for (const spec of cases) {
      const context = await browser.newContext({ viewport: { width: spec.width, height: 1000 } });
      try {
        const page = await context.newPage(), errors = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(pathToFileURL(file).href);
        if (spec.panel) await page.locator("main").evaluate((node, width) => { node.style.maxWidth = width + "px"; }, spec.panel);
        if (spec.zoom) await page.evaluate(zoom => { document.body.style.zoom = zoom; }, spec.zoom);
        if (spec.light) await page.evaluate(() => { document.documentElement.style.colorScheme = "light"; document.body.style.background = "#fff"; document.body.style.color = "#171717"; });
        await page.locator("summary").first().click();
        const information = await page.evaluate(() => {
          const panel = document.querySelector("[data-codex-acp-turn-picker] > details");
          const preview = panel.querySelector("[data-acp-access-preview]");
          const hint = panel.querySelector("[data-acp-council-hint]");
          const access = panel.querySelector("[data-acp-current-access]");
          const groups = [...preview.querySelectorAll('[data-acp-access-group]')].map(group => ({
            tag: group.tagName, legend: group.querySelector('legend')?.firstChild?.textContent,
            border: getComputedStyle(group).borderTopWidth,
          }));
          return { groups,
            helpHidden: getComputedStyle(hint.querySelector('[role=tooltip]')).display === 'none',
            helpLabel: hint.getAttribute('aria-label'), accessColor: getComputedStyle(access).color, foreground: getComputedStyle(panel).color,
            toolbarBeforeRoles: !!(hint.compareDocumentPosition(panel.querySelector('[data-acp-picker-rows]')) & Node.DOCUMENT_POSITION_FOLLOWING),
            horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 2 };
        });
        if (information.groups.length !== 2 || information.groups.some((group, index) => group.tag !== 'FIELDSET' ||
            group.legend !== ['Next Send', 'Current access'][index] || !(parseFloat(group.border) > 0 && parseFloat(group.border) <= 1)) ||
            !information.helpHidden || information.helpLabel !== 'How ACP council selection works' ||
            information.accessColor === information.foreground || !information.toolbarBeforeRoles || information.horizontalOverflow)
          throw Error("Information hierarchy: " + JSON.stringify(information));
        await page.screenshot({ path: path.join(out, spec.name + "-empty.png"), fullPage: true });
        // Exercise manual selection before importing a project roster: the production regression.
        await page.locator('[data-acp-focus="muse:select-agent"]').check();
        const unassignedToggle = page.locator('[data-acp-role-toggle="unassigned"]');
        if (await unassignedToggle.getAttribute('aria-expanded') === 'false') await unassignedToggle.click();
        const manualUnassigned = page.locator('[data-acp-unassigned-model] input');
        await manualUnassigned.waitFor();
        await page.waitForFunction(() => { const input = document.querySelector('[data-acp-unassigned-model] input'); return input && !input.disabled; });
        if (await manualUnassigned.count() !== 1 || !await manualUnassigned.isChecked()) throw Error('Manual model must start checked and editable in Unassigned');
        if (await page.getByRole('button', { name: 'Assign all to roles', exact: true }).isDisabled()) throw Error('Custom bulk assignment is disabled');
        const headingWeight = await page.locator('[data-acp-unassigned-list] legend h3').evaluate(node => Number(getComputedStyle(node).fontWeight));
        if (headingWeight < 600) throw Error('Unassigned heading must be bold');
        // A pointer click may retain focus through a redraw. It must not pin
        // the tooltip after the pointer leaves, unlike real keyboard focus.
        for (let click = 0; click < 2; click++) {
          await manualUnassigned.click();
          const id = await manualUnassigned.getAttribute('aria-describedby');
          await page.mouse.move(spec.width - 1, 999);
          await page.locator('[id="' + id + '"]').waitFor({ state: 'hidden', timeout: 1500 });
        }
        if (!await manualUnassigned.isChecked()) throw Error('Tooltip checks changed the final unassigned selection');
        const typography = await page.locator('[data-acp-role-intent=unassigned]').evaluate(node => {
          const style = getComputedStyle(node), scope = document.querySelector('[data-acp-selection-scope]');
          return { font: style.fontSize, scopeFont: getComputedStyle(scope).fontSize,
            fullWidth: node.getBoundingClientRect().width >= node.parentElement.clientWidth - 2 };
        });
        if (typography.font !== typography.scopeFont || !typography.fullWidth)
          throw Error('Unassigned explanation must match compact help typography and span the grid: ' + JSON.stringify(typography));
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(spec.width - 1, 999);
        await page.screenshot({ path: path.join(out, spec.name + '-unassigned.png'), fullPage: true });
        await manualUnassigned.uncheck();
        const manualRoles = page.locator('[data-acp-role-member]');
        if (await manualRoles.count() !== 6) throw Error('Manual selection must not import project models');
        for (const input of await manualRoles.all()) if (!await input.isChecked()) throw Error('Manual model must select all six roles');
        await page.mouse.move(5, 5); await page.locator('summary').first().focus();
        await page.screenshot({ path: path.join(out, spec.name + '-manual-custom.png'), fullPage: true });
        for (const input of await manualRoles.all()) await input.uncheck();
        if (!await manualUnassigned.isChecked()) throw Error('Clearing the last manual role must restore Unassigned');
        // Sparse project membership catches accidental expansion to every selected model.
        await page.evaluate(() => {
          const host = window.__codexLinuxAcpTaskUiBridge, load = host.loadCouncilDefaults;
          host.loadCouncilDefaults = async params => {
            const policy = structuredClone(await load(params));
            policy.defaults[0].roles = ['investigator'];
            policy.roleSeats = policy.roleSeats.filter(seat => seat.kind !== 'muse' || seat.role === 'investigator');
            return policy;
          };
        });
        await page.getByRole("button", { name: "Load project council", exact: true }).click();
        const critic = page.locator('[data-acp-member-role="critic"]');
        await critic.locator('[data-acp-role-readiness][data-acp-role-state="Blocked"]').waitFor();
        async function visitWriteChoices(check) {
          for (const kind of ['muse', 'claude-code', 'codex-acp', 'opencode']) {
            const card = page.locator('[data-acp-agent-card="' + kind + '"]');
            const toggle = card.locator('[data-acp-agent-toggle]');
            if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
            const choice = card.locator('[data-acp-model-choice-toggle]').first();
            if (await choice.getAttribute('aria-expanded') === 'false') await choice.click();
            const input = card.getByRole('radio', { name: /^Edit in an isolated worktree/ });
            if (await input.count() !== 1) throw Error('Fixture did not render the exact write choice for ' + kind);
            if (check) await input.check();
            else if (!await input.isChecked()) throw Error('Metadata refresh changed write consent for ' + kind);
          }
        }
        await visitWriteChoices(true);
        await critic.locator('[data-acp-role-readiness][data-acp-role-state="Ready"]').waitFor();
        const roleColorsMatch = await page.evaluate(() => ['investigator','planner','architect','workhorse','critic','code-reviewer'].every(role => {
          const heading = document.querySelector('[data-acp-member-role="' + role + '"] h3');
          const label = document.querySelector('[data-acp-preview-role="' + role + '"] [data-acp-preview-role-name]');
          return heading && label && getComputedStyle(heading).color === getComputedStyle(label).color;
        }));
        if (!roleColorsMatch) throw Error('Role card headings must match their role selection colors');
        const bulk = page.locator('[data-acp-unassigned-model] input');
        if (await bulk.count() !== 0 || await page.locator('[data-acp-unassigned-list]').count() !== 0) throw Error('Project council must not list assigned models as Unassigned');
        const firstRoleChoices = page.getByRole('checkbox', { name: /^Allow Muse Wonder Full 1.0 \/ max as / });
        if (await firstRoleChoices.count() !== 1 || !await firstRoleChoices.first().isChecked()) throw Error('Project council must show only configured role members');
        const plannerRole = page.locator('[data-acp-member-role="planner"]');
        await page.mouse.move(5, 5); await page.locator('summary').first().focus();
        await page.locator('[data-acp-member-role="investigator"]').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, spec.name + '-project-compact.png'), fullPage: true });
        const editPlanner = plannerRole.locator('[data-acp-edit-members="planner"]');
        await editPlanner.focus(); await page.keyboard.press('Enter');
        const musePlanner = plannerRole.getByRole('checkbox', { name: 'Allow Muse Wonder Full 1.0 / max as Planner', exact: true });
        if (await musePlanner.isChecked() || await editPlanner.getAttribute('aria-expanded') !== 'true') throw Error('Edit members must reveal unchecked candidates without selecting them');
        await page.mouse.move(5, 5); await page.locator('summary').first().focus();
        await page.locator('[data-acp-member-role="planner"]').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, spec.name + '-project-edit-members.png'), fullPage: true });
        await musePlanner.check(); await editPlanner.click();
        if (await firstRoleChoices.count() !== 2 || !await musePlanner.isChecked()) throw Error('Done must preserve newly selected role members');
        await musePlanner.click();
        await musePlanner.waitFor({ state: 'detached' });
        if (await musePlanner.count() !== 0 || await bulk.count() !== 0) throw Error('Project role must hide a removed member that still belongs to another role');
        await firstRoleChoices.first().click();
        if (await bulk.count() !== 1 || !await bulk.first().isChecked()) throw Error('Only genuinely unassigned models belong in the project Unassigned list');
        await page.mouse.move(5, 5); await page.locator('summary').first().focus();
        await page.locator('[data-acp-unassigned-list]').scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, spec.name + '-project-unassigned.png'), fullPage: true });
        await bulk.first().click();
        if (await bulk.count() !== 0 || await firstRoleChoices.count() !== 6) throw Error('Assigning an unassigned project model must populate all six roles and remove its Unassigned row');
        const mainWorkhorse = page.getByRole('checkbox', { name: 'Main owns Workhorse', exact: true });
        const mainCritic = page.getByRole('checkbox', { name: 'Main owns Critic', exact: true });
        await mainWorkhorse.check(); await mainCritic.check();
        const workhorseMembers = page.locator('[data-acp-role-member="workhorse"]');
        for (const member of await workhorseMembers.all()) if (!await member.isChecked() || !await member.isDisabled()) throw Error('Main must pause and preserve saved agent choices');
        if (!/self-review/i.test(await page.locator('[data-acp-self-review]').innerText())) throw Error('Main self-review must remain explicit');
        await page.screenshot({ path: path.join(out, spec.name + '-bulk-main.png'), fullPage: true });
        await mainWorkhorse.uncheck(); await mainCritic.uncheck();
        for (const member of await workhorseMembers.all()) if (!await member.isChecked() || await member.isDisabled()) throw Error('Clearing Main must restore saved agent choices');
        await page.getByRole('button', { name: 'Refresh council', exact: true }).click();
        await page.getByRole('button', { name: 'Refresh council', exact: true }).waitFor();
        await visitWriteChoices(false);
        const planner = page.getByRole("combobox", { name: "Planner parallel agents", exact: true });
        const newPlan = page.getByRole("checkbox", { name: "New planning task", exact: true });
        if (await newPlan.isDisabled() || await newPlan.isChecked()) throw Error("New planning hint should be available but off");
        await newPlan.focus(); await page.keyboard.press("Space");
        if (!await newPlan.isChecked()) throw Error("Keyboard could not select the planning hint");
        await planner.selectOption("2");
        if (!await newPlan.isDisabled() || await newPlan.isChecked()) throw Error("Planner threshold did not clear the planning hint");
        await planner.selectOption("4");
        if (await newPlan.isDisabled() || await newPlan.isChecked()) throw Error("Raising Planner count restored a stale hint");
        const roleToggles = page.getByRole('checkbox', { name: /^Use .* role$/ });
        if (await roleToggles.count() !== 6) throw Error('Expected six project-role checkboxes');
        await planner.selectOption('2');
        const usePlanner = page.getByRole('checkbox', { name: 'Use Planner role', exact: true });
        await usePlanner.focus(); await page.keyboard.press('Space');
        if (await usePlanner.isChecked()) throw Error('Role checkbox did not turn Planner off');
        await page.locator('[data-acp-member-role="planner"]').waitFor({ state: 'detached' });
        await usePlanner.focus(); await page.keyboard.press('Space');
        if (await planner.inputValue() !== '2') throw Error('Role checkbox did not restore the nonzero count');
        for (const role of ['Investigator', 'Architect', 'Workhorse', 'Code reviewer'])
          await page.getByRole('checkbox', { name: 'Use ' + role + ' role', exact: true }).uncheck();
        if (!await usePlanner.isChecked() || !await page.getByRole('checkbox', { name: 'Use Critic role', exact: true }).isChecked())
          throw Error('Next Send did not preserve the requested Planner and Critic roles');
        for (const role of ['Investigator', 'Architect', 'Workhorse', 'Code reviewer'])
          if (await page.getByRole('checkbox', { name: 'Use ' + role + ' role', exact: true }).isChecked())
            throw Error('Next Send unexpectedly enabled ' + role);
        await page.keyboard.press('Escape');
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(spec.width - 1, 999);
        await page.locator('[data-codex-acp-turn-picker] > details').evaluate(panel => {
          panel.scrollTop += (panel.querySelector('[data-acp-ready-state]').getBoundingClientRect().top -
            panel.querySelector('summary').getBoundingClientRect().bottom) / (parseFloat(document.body.style.zoom) || 1) - 8;
        });
        await page.locator('[data-codex-acp-turn-picker] > details').screenshot({ path: path.join(out, spec.name + '-planner-critic.png') });
        for (const input of await roleToggles.all()) await input.check();
        await planner.selectOption('4');
        const tooltipProof = [];
        // Reproduce the original containing-block bug before checking the repair.
        const selectionHelp = page.locator('[data-acp-focus="selection-help"]');
        const selectionTip = selectionHelp.getByRole('tooltip');
        await selectionHelp.evaluate(node => { node.style.filter = 'brightness(1.12)'; });
        await selectionHelp.hover();
        const filteredHover = await selectionTip.boundingBox();
        if (!filteredHover || filteredHover.width < 180 || !await selectionTip.evaluate(node => node.matches(':popover-open')))
          throw Error('Top-layer help was constrained by a filtered parent');
        await selectionHelp.evaluate(node => { node.style.removeProperty('filter'); });
        const repairedHover = await selectionTip.boundingBox();
        if (!repairedHover || repairedHover.width < 180) throw Error('Removing the filter did not repair tooltip width');
        const hoverRegression = { filteredWidth: filteredHover.width, unfilteredWidth: repairedHover.width, topLayer: true };
        await page.keyboard.press('Escape');
        // Keep pointer re-entry from competing with the keyboard-only check.
        await page.mouse.move(spec.width - 1, 999);
        for (const focus of ["edit-members-planner", "quorum-planner", "width-planner", "parallel-planner", "cap-planner", "new-planning-task", "selection-help"]) {
          const control = page.locator('[data-acp-focus="' + focus + '"]');
          await page.keyboard.press('Tab');
          await control.focus();
          const id = await control.getAttribute("aria-describedby");
          if (!id) throw Error("Missing accessible tooltip description for " + focus);
          const tooltip = page.locator('[id="' + id + '"]');
          if (await tooltip.getAttribute("role") !== "tooltip" || !await tooltip.isVisible())
            throw Error("Keyboard focus did not reveal tooltip for " + focus);
          const text = await tooltip.innerText();
          if (!text || /minimum valid responses/i.test(text)) throw Error("Tooltip has incorrect semantics: " + focus);
          const bounds = await tooltip.boundingBox();
          if (!bounds || bounds.x < 0 || bounds.x + bounds.width > spec.width + 2 || bounds.y < 0 || bounds.y + bounds.height > 1002)
            throw Error("Tooltip overflowed the viewport: " + focus);
          if (!await tooltip.evaluate(node => {
            const rect = node.getBoundingClientRect(), hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return node === hit || node.contains(hit);
          })) throw Error('Tooltip is clipped or covered by its scroll container: ' + focus);
          await page.keyboard.press("Escape");
          await tooltip.waitFor({ state: "hidden", timeout: 1500 });
          await control.hover();
          await tooltip.waitFor({ state: "visible", timeout: 1500 });
          const hoverBounds = await tooltip.boundingBox();
          if (!hoverBounds || hoverBounds.width < 180 || hoverBounds.x < 0 || hoverBounds.x + hoverBounds.width > spec.width + 2 || hoverBounds.y < 0 || hoverBounds.y + hoverBounds.height > 1002)
            throw Error('Hover tooltip collapsed or overflowed: ' + focus);
          if (await control.evaluate(node => getComputedStyle(node).filter) !== 'none')
            throw Error('Hover filter changes tooltip positioning: ' + focus);
          await page.keyboard.press("Escape");
          await tooltip.waitFor({ state: "hidden", timeout: 1500 });
          await page.mouse.move(spec.width - 1, 999);
          tooltipProof.push({ focus, text, keyboardVisible: true, escapeDismissed: true, hoverEscapeDismissed: true, hoverWidth: hoverBounds.width });
        }
        await planner.focus(); await page.keyboard.press("Home"); await page.keyboard.press("Tab");
        await page.locator('[data-acp-member-role="planner"]').waitFor({ state: 'detached' });
        if (await usePlanner.isChecked()) throw Error("Keyboard could not disable Planner");
        await usePlanner.check();
        await planner.selectOption("4");
        await page.keyboard.press("Escape");
        const facts = await page.evaluate(() => {
          const panel = document.querySelector("[data-codex-acp-turn-picker] > details"), problems = [];
          for (const node of panel.querySelectorAll("[data-acp-member-role], [data-acp-model-chip], [data-acp-role-controls], select")) {
            if (node.scrollWidth > node.clientWidth + 2) problems.push(node.getAttribute("data-acp-member-role") || node.tagName);
          }
          const sections = [...panel.querySelectorAll("[data-acp-member-role]")];
          const overlaps = [];
          for (const section of sections) for (const row of section.querySelectorAll("[data-acp-model-chip]")) {
            const children = [...row.children].map(node => node.getBoundingClientRect());
            for (let i = 1; i < children.length; i++) if (children[i - 1].right > children[i].left + 1) overlaps.push(section.getAttribute("data-acp-member-role"));
          }
          const roleBorders = sections.every(section => {
            const css = getComputedStyle(section);
            return ['Top', 'Right', 'Bottom', 'Left'].every(edge => parseFloat(css['border' + edge + 'Width']) > 0.5 && css['border' + edge + 'Style'] === 'solid') && css.borderRadius === '8px';
          });
          const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
          canvas.width = canvas.height = 1;
          function luminance(color) {
            ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
            const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => {
              v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
            });
            return .2126 * r + .7152 * g + .0722 * b;
          }
          function contrast(a, b) { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); }
          const probe = document.createElement('small'); sections[0].appendChild(probe);
          const background = getComputedStyle(sections[0]).backgroundColor, palette = [];
          const darkSurface = getComputedStyle(document.documentElement).colorScheme === 'dark';
          const panelBackground = getComputedStyle(panel).backgroundColor, pageBackground = getComputedStyle(document.body).backgroundColor;
          const nearBlackSurfaces = !darkSurface || luminance(panelBackground) < .004 && luminance(background) < .02;
          const surfaceSeparation = !darkSurface || panelBackground !== pageBackground && background !== pageBackground &&
            contrast(panelBackground, background) >= 1.15;
          for (let i = 0; i < 12; i++) {
            probe.setAttribute('data-acp-model-color', String(i));
            palette.push({ model: i, color: getComputedStyle(probe).color, contrast: contrast(getComputedStyle(probe).color, background) });
          }
          probe.removeAttribute('data-acp-model-color');
          for (const severity of ['success', 'warning', 'error']) {
            probe.setAttribute('data-acp-severity', severity);
            const css = getComputedStyle(probe);
            palette.push({ severity, color: css.color, contrast: contrast(css.color, background), opacity: css.opacity });
          }
          probe.remove();
          const tooltip = panel.querySelector('[data-acp-council-hint] [role=tooltip]'), tipCss = getComputedStyle(tooltip);
          const tooltipContrast = contrast(tipCss.color, tipCss.backgroundColor);
          const themedTooltip = (luminance(tipCss.backgroundColor) < .1) === (getComputedStyle(document.documentElement).colorScheme === 'dark');
          const primary = getComputedStyle(panel.querySelector('[data-acp-preset-action=project-council]'));
          const summaryPalette = [...panel.querySelectorAll('[data-acp-access-preview] [data-acp-preview-part]')].map(node => ({
            part: node.getAttribute('data-acp-preview-part'), color: getComputedStyle(node).color,
            contrast: contrast(getComputedStyle(node).color, getComputedStyle(node.closest('[data-acp-access-group]')).backgroundColor) }));
          const draftColor = getComputedStyle(panel.querySelector('[data-acp-preview-part=draft]')).color;
          if (draftColor === getComputedStyle(panel.querySelector('[data-acp-preview-part=selection]')).color ||
              draftColor === getComputedStyle(panel.querySelector('[data-acp-access-group=next-send] legend')).color)
            problems.push('Draft and next-send selection have indistinguishable colors');
          const rolePalette = [...panel.querySelectorAll('[data-acp-preview-role-name]')].map(node => ({
            name: node.textContent, color: getComputedStyle(node).color,
            contrast: contrast(getComputedStyle(node).color, getComputedStyle(node.parentElement).backgroundColor) }));
          return { problems, overlaps, roleBorders, palette, rolePalette, tooltipContrast, themedTooltip, nearBlackSurfaces,
            surfaceSeparation, panelBackground, cardBackground: background, pageBackground,
            summaryPalette,
            primaryContrast: contrast(primary.color, primary.backgroundColor), roleCount: sections.length, maxBlockSize: getComputedStyle(panel).maxBlockSize,
            panelHeight: panel.clientHeight, viewportHeight: innerHeight, horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 2 };
        });
        const memberFields = await page.evaluate(memberFieldProblems);
        if (!memberFields.rows || memberFields.problems.length) throw Error("Member field colors: " + JSON.stringify(memberFields));
        if (facts.roleCount !== 6 || !facts.roleBorders || facts.problems.length || facts.overlaps.length || facts.horizontalOverflow) throw Error("Layout: " + JSON.stringify(facts));
        if (facts.rolePalette.length !== 6 || new Set(facts.rolePalette.map(role => role.color)).size !== 6 ||
            facts.rolePalette.some(role => role.contrast < 4.5)) throw Error('Next Send role identities need six readable colors: ' + JSON.stringify(facts.rolePalette));
        if (!facts.themedTooltip || !facts.nearBlackSurfaces || !facts.surfaceSeparation || facts.tooltipContrast < 4.5 || facts.primaryContrast < 4.5 ||
            facts.palette.some(row => row.contrast < 4.5 || row.opacity && row.opacity !== '1') ||
            facts.summaryPalette.some(row => row.contrast < 4.5)) throw Error('Palette contrast: ' + JSON.stringify(facts));
        if (facts.panelHeight > Math.min(520, 34 * 16) + 2) throw Error("The existing panel height ceiling grew");
        await page.locator("[data-codex-acp-turn-picker] > details").evaluate(node => { node.scrollTop = 0; });
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(spec.width - 1, 999);
        await page.screenshot({ path: path.join(out, spec.name + ".png"), fullPage: true });
        await page.locator('[data-acp-focus="selection-help"]').focus();
        await page.screenshot({ path: path.join(out, spec.name + '-help.png'), fullPage: true });
        await page.keyboard.press('Escape');
        await page.locator('[data-codex-acp-turn-picker] > details').evaluate(panel => {
          const title = panel.querySelector('[data-acp-ready-state]');
          panel.scrollTop += (title.getBoundingClientRect().top - panel.querySelector('summary').getBoundingClientRect().bottom) / (parseFloat(document.body.style.zoom) || 1) - 8;
        });
        await page.locator('[data-codex-acp-turn-picker] > details').screenshot({ path: path.join(out, spec.name + '-roles.png') });
        for (const mode of ['expired', 'missing-write', 'long-name', 'checking', 'granted', 'access-error']) {
          await page.evaluate(mode => window.setCouncilFixture(mode), mode);
          if (mode === 'expired') await page.locator('summary[data-acp-severity="error"]').waitFor();
          if (mode === 'missing-write') await page.locator('[data-acp-role-write-state="unavailable"]').first().waitFor();
          if (mode === 'long-name') await page.getByText('ExceptionallyLongUnbrokenModelIdentifierForLayoutVerification0123456789', { exact: true }).first().waitFor();
          if (mode === 'checking') await page.locator('[data-acp-role-state="Checking"]').first().waitFor();
          if (mode === 'granted' || mode === 'access-error') {
            await page.getByRole('button', { name: 'Refresh council', exact: true }).click();
            if (mode === 'granted') {
              await page.locator('[data-acp-current-access]').filter({ hasText: /1 choice.*1 write-enabled/ }).waitFor();
              const accessColors = await page.locator('[data-acp-current-access]').evaluate(node => ({
                state: node.getAttribute('data-acp-access-state'),
                layout: getComputedStyle(node).display, gap: parseFloat(getComputedStyle(node).columnGap),
                values: [getComputedStyle(node.closest('[data-acp-access-group]').querySelector('legend')).color,
                  ...['access', 'writes', 'turn'].map(part => getComputedStyle(node.querySelector('[data-acp-preview-part="' + part + '"]')).color)] }));
              if (accessColors.state !== 'active' || accessColors.layout !== 'flex' || !(accessColors.gap > 0) || new Set(accessColors.values).size !== 4)
                throw Error('Confirmed access, write permissions and turn identity need distinct colors');
              const revoke = page.getByRole('button', { name: "Revoke this turn's ACP access", exact: true });
              if (await revoke.locator('..').getAttribute('data-acp-revoke-actions') !== '')
                throw Error('Revocation was not separated from draft actions');
            } else {
              const failedAccess = page.locator('[data-acp-current-access][data-acp-severity="error"]');
              await failedAccess.waitFor();
              if (await failedAccess.getAttribute('data-acp-access-state') !== 'error') throw Error('Failed access check retained active colors');
            }
          }
          const overflow = await page.locator('[data-codex-acp-turn-picker] > details').evaluate(panel =>
            [...panel.querySelectorAll('[data-acp-member-role], [data-acp-model-chip], [data-acp-role-controls]')].some(node => node.scrollWidth > node.clientWidth + 2));
          if (overflow) throw Error('Adverse-state layout overflow: ' + mode);
          await page.locator('[data-codex-acp-turn-picker] > details').evaluate(node => { node.scrollTop = 0; });
          await page.evaluate(() => document.activeElement?.blur());
          await page.mouse.move(spec.width - 1, 999);
          await page.screenshot({ path: path.join(out, spec.name + '-' + mode + '.png'), fullPage: true });
        }
        await page.evaluate(() => window.setCouncilFixture('ready'));
        await page.getByRole('button', { name: 'Refresh council', exact: true }).click();
        await page.getByRole("button", { name: "Reset all", exact: true }).click();
        if ((await page.locator('[data-acp-access-group=next-send] legend').evaluate(node => node.firstChild?.textContent)) !== 'Next Send' ||
            !/^no agents$/.test((await page.locator('[data-acp-turn-status]').innerText()).trim())) throw Error("Reset retained selections");
        await page.locator('[data-acp-focus="muse:select-agent"]').check();
        await page.getByLabel('Muse model', { exact: true }).selectOption('');
        if (await page.locator('[data-acp-selection-scope]').count() !== 1 ||
            await page.getByRole('button', { name: 'Save current council as favourite', exact: true }).count() !== 1)
          throw Error('Empty model grouping must preserve the existing controls');
        await page.locator('[data-codex-acp-turn-picker] > details').evaluate(node => { node.scrollTop = 0; });
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(spec.width - 1, 999);
        await page.screenshot({ path: path.join(out, spec.name + '-empty-model.png'), fullPage: true });
        if (errors.length) throw Error(errors.join("; "));
        results.push({ name: spec.name, passed: true, information, typography, hoverRegression, tooltipProof, ...facts });
      } catch (error) { results.push({ name: spec.name, passed: false, error: error.message }); }
      finally { await context.close(); }
    }
  } finally { await browser.close(); }
  const report = { proofLayer: "source-renderer-fixture", providerCalls: 0, installedAcceptance: false, results };
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report));
  if (results.some(row => !row.passed)) process.exitCode = 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
