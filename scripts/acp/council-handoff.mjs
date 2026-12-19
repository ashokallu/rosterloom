#!/usr/bin/env node
// Repository entrypoint; the implementation also ships with the ACP harness.
import { CONTRACT } from "./council-contract/index.mjs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCouncilHandoffCli } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-handoff.mjs";
export * from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-handoff.mjs";

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCouncilHandoffCli(undefined, { contract: CONTRACT });
}
