#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCouncilMigrationCli } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-migrate-layout.mjs";

export * from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-migrate-layout.mjs";

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = runCouncilMigrationCli(); }
  catch (error) {
    process.stderr.write(`council migration: ${error.message}\n`);
    process.exitCode = 1;
  }
}
