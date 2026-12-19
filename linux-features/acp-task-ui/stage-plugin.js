"use strict";

const fs = require("node:fs");
const path = require("node:path");

const source = path.join(process.env.SCRIPT_DIR ?? "", "plugins/openai-bundled/plugins/acp-client");
const target = path.join(process.env.INSTALL_DIR ?? "", "resources/plugins/openai-bundled/plugins/acp-client");
const marketplacePath = path.join(process.env.INSTALL_DIR ?? "", "resources/plugins/openai-bundled/.agents/plugins/marketplace.json");

if (!process.env.SCRIPT_DIR || !process.env.INSTALL_DIR) {
  throw new Error("ACP plugin staging requires SCRIPT_DIR and INSTALL_DIR");
}
const manifest = JSON.parse(fs.readFileSync(path.join(source, ".codex-plugin/plugin.json"), "utf8"));
const skillRoot = path.join(source, "skills/acp-client-orchestration");
// Required files are the explicit template inventory plus every reference
// SKILL.md links and every brief council-config's init hard-depends on.
// Deriving the linked set keeps the guard from silently missing a new
// linked reference the whole-tree copy would otherwise stage.
const skillEntry = fs.readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
const linkedReferences = [...skillEntry.matchAll(/\]\(references\/([^)#\s]+\.md)(?:#[^)]*)?\)/gu)]
  .map((match) => `references/${match[1]}`);
const required = [...new Set(["SKILL.md", "references/council-setup.md", "references/council-loop.md",
  "references/council-routing.md", "references/installed-diagnostics.md", "references/acp-troubleshooting.md",
  "references/authority-and-targets.md", "references/dispatch-and-acceptance.md",
  "scripts/council-config.mjs", "scripts/council-migrate-layout.mjs",
  "scripts/council-round.mjs", "scripts/council-handoff.mjs",
  "scripts/council-adapters.mjs", "scripts/council-obligations.mjs", "scripts/council-judgment.mjs",
  "scripts/council-continuity.mjs", "scripts/council-demand.mjs", "scripts/workspace-progress.mjs", "briefs/orchestrator.md",
  "briefs/README.md", "briefs/ACP-INSTALL.md", "briefs/local.jsonc.example", "briefs/principles.md", "briefs/references/paired-role-workflow.md",
  "briefs/references/authority-and-targets.md", "briefs/references/parallel-dispatch.md",
  "briefs/references/workhorse-recovery.md",
  ...["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"].map((role) => `briefs/${role}.md`),
  ...linkedReferences])];
if (manifest.name !== "acp-client" || manifest.skills !== "./skills/" ||
    required.some((relative) => {
      const file = path.join(skillRoot, relative);
      return !fs.existsSync(file) || !fs.lstatSync(file).isFile();
    })) {
  throw new Error("ACP plugin template is incomplete");
}
// Validate the whole template before copying anything into the candidate.
const { digestTemplate, stampPluginCacheVersion } = require(path.join(process.env.SCRIPT_DIR,
  "scripts/lib/stamp-plugin-cache-version.js"));
digestTemplate(source);
const marketplace = JSON.parse(fs.readFileSync(marketplacePath, "utf8"));
if (!Array.isArray(marketplace.plugins)) throw new Error("ACP marketplace is malformed");
const existing = marketplace.plugins.filter((entry) => entry?.name === "acp-client");
if (existing.some((entry) => entry.source?.source !== "local" || entry.source?.path !== "./plugins/acp-client")) {
  throw new Error("ACP marketplace name collides with another source");
}

fs.mkdirSync(path.dirname(target), { recursive: true });
fs.cpSync(source, target, { recursive: true, force: true });
// The runtime caches this plugin by the version in its manifest and never
// compares contents, so an edited skill under an unchanged version is
// installed and never read. Derive the cache key from the template.
stampPluginCacheVersion(source, path.join(target, ".codex-plugin/plugin.json"));
marketplace.plugins = marketplace.plugins.filter((entry) => entry?.name !== "acp-client");
marketplace.plugins.push({
  name: "acp-client",
  source: { source: "local", path: "./plugins/acp-client" },
  policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
  category: "Productivity",
});
fs.writeFileSync(marketplacePath, `${JSON.stringify(marketplace, null, 2)}\n`);
