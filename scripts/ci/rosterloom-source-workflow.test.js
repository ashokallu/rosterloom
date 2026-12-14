"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

test("Rosterloom CI runs only source checks with read-only repository access", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../../.github/workflows/ci.yml"), "utf8");
  assert.match(workflow, /^on: \[push, pull_request\]$/m);
  assert.match(workflow, /^permissions:\n  contents: read\n\njobs:\n  source:\n/m);
  const jobs = workflow.split(/^jobs:\n/m)[1];
  assert.deepEqual([...jobs.matchAll(/^  ([\w-]+):/gm)].map((match) => match[1]), ["source"]);
  assert.deepEqual([...jobs.matchAll(/^\s*- uses: (.+)$/gm)].map((match) => match[1]), [
    "actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7",
    "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7",
  ]);
  assert.match(jobs, /persist-credentials: false/);
  assert.deepEqual([...jobs.matchAll(/^\s*(?:- )?run: (.+)$/gm)].map((match) => match[1]), [
    "node --test scripts/ci/rosterloom-source-workflow.test.js",
    "bash -n install.sh",
    "node --test scripts/lib/upstream-linux-package.test.js",
    "node --test scripts/lib/rosterloom-deb.test.js",
    "node --test scripts/lib/rosterloom-helper-records.test.mjs",
    "node --test scripts/lib/acp-build-releases.test.mjs",
    "python3 -B scripts/feature-picker.test.py FeaturePickerModelTests.test_release_profile_seeds_picker_first_save FeaturePickerModelTests.test_release_profile_seeds_terminal_wizard_first_save",
  ]);
});
