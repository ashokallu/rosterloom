#!/usr/bin/env node
// Repository entrypoint; the implementation also ships with the ACP harness.
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { COUNCIL_DIRECTORY, councilFilePath, runCouncilConfigCli } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs";
export * from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs";

// Repository checks name this project's council documents by their top-level
// path. Read each from wherever the checkout keeps it, still refusing links
// inside the council and a second copy.
export function repositoryDocumentPath(repository, document) {
  const prefix = `${COUNCIL_DIRECTORY}/`;
  if (!document.startsWith(prefix)) return resolve(repository, document);
  const council = resolve(realpathSync(repository), COUNCIL_DIRECTORY);
  const file = councilFilePath(council, document.slice(prefix.length));
  return resolve(repository, COUNCIL_DIRECTORY, relative(council, file));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCouncilConfigCli();
}
