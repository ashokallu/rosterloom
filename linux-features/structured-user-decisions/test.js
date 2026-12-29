"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const {
  enabledLinuxFeatureInstallPlan,
  loadEnabledLinuxFeatures,
} = require("../../scripts/lib/linux-features.js");

const featureDir = __dirname;
const repoDir = path.resolve(featureDir, "../..");
const patchPath = path.join(featureDir, "codex-0.181.0-alpha.34.patch");
const skillsPatchPath = path.join(featureDir, "../project-codex-skills-only/codex-0.181.0-alpha.34.patch");
const candidateVersion = "codex-cli 0.181.0-alpha.34";
const upstreamVersion = "codex-cli 0.180.0-alpha.5.1";

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", ...options });
}

function writeFakeCodex(filePath, marker, version = candidateVersion) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then printf '%s\\n' '${version}'; else printf '%s\\n' '${marker}'; fi\n`, { mode: 0o755 });
}

function writeSourceProvenance(binaryPath) {
  const sha256 = candidateSha256(binaryPath);
  fs.writeFileSync(
    path.join(path.dirname(binaryPath), "source-provenance.json"),
    `${JSON.stringify({
      schemaVersion: 1,
      tag: "rust-v0.181.0-alpha.34",
      commit: "ca3330cf1adbff537f9e28969c3708981d73b88f",
      patchSha256: require("node:crypto")
        .createHash("sha256")
        .update(fs.readFileSync(patchPath))
        .update(fs.readFileSync(skillsPatchPath))
        .digest("hex"),
      sha256,
    })}\n`,
    { mode: 0o600 },
  );
}

function candidateSha256(binaryPath) {
  return require("node:crypto")
    .createHash("sha256")
    .update(fs.readFileSync(binaryPath))
    .digest("hex");
}

test("manifest is opt-in, depends on attention alerts, and owns only staging plus one launcher hook", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(featureDir, "feature.json"), "utf8"));
  assert.equal(manifest.id, "structured-user-decisions");
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(manifest.requires, ["attention-alerts"]);
  assert.deepEqual(manifest.entrypoints, { stageHook: "./stage.sh" });
  assert.deepEqual(manifest.runtimeHooks, {
    launcher: { source: "launcher-hook.sh", name: "enable.sh", mode: "0755" },
  });
});

test("feature composition expands attention alerts before the decision feature", () => {
  const options = {
    featuresRoot: path.join(repoDir, "linux-features"),
    enabledFeatureIds: ["structured-user-decisions"],
  };
  assert.deepEqual(
    loadEnabledLinuxFeatures(options).map((feature) => feature.id),
    ["attention-alerts", "structured-user-decisions"],
  );
  assert.deepEqual(
    enabledLinuxFeatureInstallPlan(options).runtimeHooks.map((hook) => [hook.id, hook.key]),
    [["structured-user-decisions", "launcher"]],
  );
});

test("source build is pinned and staging never invokes Cargo", () => {
  const build = fs.readFileSync(path.join(featureDir, "build-source.sh"), "utf8");
  const stage = fs.readFileSync(path.join(featureDir, "stage.sh"), "utf8");
  const patch = fs.readFileSync(patchPath, "utf8");
  const version = candidateVersion.split(" ")[1];
  assert.ok(build.includes(`source_tag="rust-v${version}"`));
  assert.match(build, /ca3330cf1adbff537f9e28969c3708981d73b88f/);
  const lockedWorkspaceVersions = [...patch.matchAll(/^-version = "0\.0\.0"\n\+version = "([^"]+)"/gm)]
    .map(([, lockedVersion]) => lockedVersion);
  assert.deepEqual([...new Set(lockedWorkspaceVersions)], [version]);
  assert.equal(fs.readFileSync(path.join(featureDir, "rust-toolchain-version"), "utf8").trim(), "1.99.1");
  assert.match(build, /rustc \$required_rust/);
  assert.match(build, /git -C "\$source_dir" apply --check/);
  const commands = build.replace(/[ \t]*\\\n[ \t]*/g, " ");
  const wrapper = /^cargo_report\(\) \{\n([\s\S]*?)^\}/m.exec(commands)?.[1];
  assert.ok(wrapper);
  assert.match(wrapper, /^[ \t]+cargo_reports\+=\("\$report"\)$/m);
  assert.match(wrapper, /^[ \t]+CARGO_TARGET_DIR="\$target_dir" cargo "\$command" --message-format=json-render-diagnostics "\$@" >"\$report"$/m);
  const cargoSteps = [...commands.matchAll(
    /^[ \t]*cargo_report (test|build) --locked --manifest-path "\$source_dir\/codex-rs\/Cargo\.toml" --release ([^\n]+)/gm,
  )].map(([, command, args]) => `${command} ${args}`);
  assert.deepEqual(cargoSteps, [
    'test -p codex-core --lib -- --list >"$work_dir/test-list"',
    'test -p codex-core --lib "$test_filter"',
    'test -p codex-skills-extension --lib -- --list >"$work_dir/test-list"',
    'test -p codex-skills-extension --lib "$skills_test" -- --exact',
    "build --bin codex",
  ]);
  assert.match(commands, /^for test_filter in structured_ request_user_decision auth_bound flattened_mcp_; do$/m);
  assert.doesNotMatch(commands, /^[ \t]*(?:CARGO_TARGET_DIR=\S+[ \t]+)?cargo[ \t]+(?:build|test)\b/m);
  const evidenceInput = '"$repository_dir" "$work_dir/artifacts-before.json"';
  const begin = commands.indexOf('\n    node "$evidence_tool" begin ' + evidenceInput + " ||");
  const record = commands.indexOf('\n    node "$evidence_tool" record ' + evidenceInput +
    ' "$source_sha256" "${cargo_reports[@]}"');
  const published = commands.indexOf('\nmv -f "$temporary_provenance" "$output_dir/source-provenance.json"\n');
  assert.ok(begin >= 0 && begin < commands.indexOf("\ncargo_report test --locked"));
  assert.ok(published >= 0 && record > published);
  assert.match(build, /--release/);
  assert.match(build, /source-provenance\.json/);
  assert.doesNotMatch(stage, /cargo\s+(?:build|install|test)|cargo_report/);
  assert.match(stage, /codex\.upstream/);
  assert.match(stage, /mv -f "\$temporary" "\$target_binary"/);
  assert.match(patch, /const GIVE_FEEDBACK_LABEL: &str = "Give feedback"/);
  assert.match(patch, /InitialResponse::RequestFeedback/);
  assert.match(patch, /DecisionDisposition::Feedback/);
  assert.match(patch, /if should_record_guardian_evidence\(&resolution\)/);
  assert.match(patch, /resolution\.disposition != DecisionDisposition::Feedback/);
  assert.match(patch, /schema_version: JOURNAL_SCHEMA_VERSION/);
  assert.match(patch, /let question = decision_question_text\(args\);/);
  assert.match(
    patch,
    /What would you like changed about the action described above\?/,
  );
  assert.doesNotMatch(patch, /Decision: \{\}\\nVersion: \{\}/);
  assert.doesNotMatch(patch, /Authorize only the exact decision/);
});

for (const [name, evidenceFails, groupWritable] of [
  ["continues without cleanup evidence when it cannot start", true, false],
  ["records cleanup evidence", false, false],
  ["continues in a group-writable checkout that the real evidence tool rejects", true, true],
]) {
  test(`source build ${name}`, (t) => {
    const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "codex-desktop-dev");
    fs.mkdirSync(cache, { recursive: true });
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(cache, "cli-build-test-")));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const write = (file, content) => {
      const target = path.join(repo, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { mode: 0o755 });
    };
    const feature = path.join(repo, "linux-features/structured-user-decisions");
    fs.mkdirSync(feature, { recursive: true });
    for (const file of ["build-source.sh", "rust-toolchain-version"])
      fs.copyFileSync(path.join(featureDir, file), path.join(feature, file));
    write("linux-features/structured-user-decisions/codex-0.181.0-alpha.34.patch", "");
    write("linux-features/project-codex-skills-only/codex-0.181.0-alpha.34.patch", "");
    write("linux-features/structured-user-decisions/patch-digest.sh", "echo digest\n");
    write("linux-features/structured-user-decisions/native-launch-check.cjs", "");
    const log = path.join(repo, "steps.log");
    write("scripts/lib/cli-artifact-cleanup.mjs", `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");
if (${evidenceFails}) { console.error("unsafe-path"); process.exit(1); }
`);
    if (groupWritable) {
      const tool = path.join(featureDir, "../../scripts/lib/cli-artifact-cleanup.mjs");
      write("scripts/lib/cli-artifact-cleanup.mjs", `import fs from "node:fs";
import { spawnSync } from "node:child_process";
fs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");
process.exitCode = spawnSync(process.execPath, [${JSON.stringify(tool)}, ...process.argv.slice(2)],
  { stdio: "inherit" }).status;
`);
      fs.chmodSync(repo, 0o775);
    }
    write("bin/rustc", "#!/bin/bash\necho 'rustc 1.99.1 (fixture)'\n");
    write("bin/git", `#!/bin/bash
case "$*" in
  clone*) mkdir -p "\${@: -1}/codex-rs" ;;
  *rev-parse*) echo ca3330cf1adbff537f9e28969c3708981d73b88f ;;
  *write-tree*) echo tree ;;
esac
`);
    // Cargo runs only while the producer lock is held.
    write("bin/cargo", `#!/bin/bash
flock -n "$CARGO_TARGET_DIR" true && { echo "producer lock is free" >&2; exit 1; }
echo cargo >>${JSON.stringify(log)}
echo '{"reason":"build-finished","success":true}'
if [[ "$1" == build ]]; then
  mkdir -p "$CARGO_TARGET_DIR/release"
  printf '#!/bin/bash\\necho "${candidateVersion}"\\n' >"$CARGO_TARGET_DIR/release/codex"
  chmod 755 "$CARGO_TARGET_DIR/release/codex"
elif [[ "$*" == *--list ]]; then
  printf '%s: test\\n' structured_a request_user_decision_a auth_bound_a flattened_mcp_a \\
    host_roots::project_skill_directory_policy_is_scoped_and_opt_in
fi
`);
    write("tmp/.keep", "");
    const env = { ...process.env, PATH: `${path.join(repo, "bin")}:${process.env.PATH}`, TMPDIR: path.join(repo, "tmp") };
    for (const name of ["CARGO_TARGET_DIR", "CODEX_STRUCTURED_USER_DECISIONS_OUTPUT_DIR",
      "CODEX_STRUCTURED_USER_DECISIONS_PREPARED_SOURCE_DIR", "CODEX_STRUCTURED_USER_DECISIONS_SOURCE_DIR"]) delete env[name];
    const alias = run("bash", [path.join(feature, "build-source.sh")],
      { env: { ...env, CARGO_TARGET_DIR: path.join(repo, "target/structured-user-decisions-cli") + "/" } });
    assert.equal(alias.status, 1);
    assert.match(alias.stderr, /must be a canonical path/);
    assert.equal(fs.existsSync(log), false);
    const result = run("bash", [path.join(feature, "build-source.sh")], { env });
    assert.equal(result.status, 0, result.stderr);
    const steps = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(steps, ["begin", ...Array(8).fill("cargo"), ...(evidenceFails ? [] : ["record"])]);
    assert.equal(/evidence could not be initialized/.test(result.stderr), evidenceFails);
    assert.equal(/^unsafe-path$/m.test(result.stderr), evidenceFails);
    assert.ok(fs.existsSync(path.join(feature, "target/release/codex")));
    assert.ok(fs.existsSync(path.join(feature, "target/release/source-provenance.json")));
  });
}

for (const missing of [patchPath, skillsPatchPath]) {
  const relative = path.relative(repoDir, missing);
  test(`source build rejects a missing ${path.basename(path.dirname(missing))} patch before running Git`, (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cli-missing-patch-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (file, content) => {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { mode: 0o755 });
    };
    const feature = path.relative(repoDir, featureDir);
    for (const file of ["build-source.sh", "rust-toolchain-version"])
      write(path.join(feature, file), fs.readFileSync(path.join(featureDir, file)));
    for (const patch of [patchPath, skillsPatchPath])
      if (patch !== missing) write(path.relative(repoDir, patch), "");
    const log = path.join(root, "git.log");
    write("bin/rustc", "#!/bin/bash\necho 'rustc 1.99.1 (fixture)'\n");
    write("bin/git", `#!/bin/bash\necho git >>${JSON.stringify(log)}\nexit 1\n`);
    write("tmp/.keep", "");
    const env = { ...process.env, PATH: `${path.join(root, "bin")}:${process.env.PATH}`, TMPDIR: path.join(root, "tmp") };
    delete env.CODEX_STRUCTURED_USER_DECISIONS_PREPARED_SOURCE_DIR;
    const result = run("bash", [path.join(root, feature, "build-source.sh")], { env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /source patch is missing/);
    assert.ok(result.stderr.includes(path.basename(path.dirname(relative))));
    assert.equal(fs.existsSync(log), false, "Git must not run before both patches are present");
    assert.deepEqual(fs.readdirSync(path.join(root, "tmp")), [".keep"]);
  });
}

test("launcher enables only the explicit runtime gate", () => {
  const result = run("bash", [path.join(featureDir, "launcher-hook.sh")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "env CODEX_STRUCTURED_USER_DECISIONS_ENABLED=1\n");
});

test("native launch gate rejects a CLI that advertises flags but cannot start Desktop stdio", {
  skip: !fs.existsSync("/usr/bin/bwrap"),
}, () => {
  const { version: desktopVersion } = require("../../nix/upstream-linux-packages.json");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-launch-"));
  try {
    const binary = path.join(root, "codex");
    fs.writeFileSync(binary, `#!/bin/sh
case " $* " in
  *" --version "*) printf '%s\\n' 'codex-cli 0.181.0-alpha.34';;
  *" --help "*) printf '%s\\n' '--startup-oauth --startup-sign-out';;
  *" --print-startup-config "*)
    case "$*" in *'"version":"${desktopVersion}"'*) ;; *) exit 65;; esac
    if [ -f "$HOME/config.toml" ]; then
      printf '%s\\n' '{"error":{"code":-32603,"message":"invalid configuration"}}'
      exit 78
    fi
    printf '%s\\n' '{"appServerVersion":"0.181.0-alpha.34","configRequirements":{"requirements":null}}';;
  *) exit 64;;
esac
`, { mode: 0o755 });
    const { spawnSync } = require("node:child_process");
    const result = spawnSync(process.execPath, [path.join(featureDir, "native-launch-check.cjs"), binary], {
      encoding: "utf8", timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /failed during Desktop stdio launch and account RPC/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stage fails closed without the prebuilt binary", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-missing-"));
  try {
    const result = run("bash", [path.join(featureDir, "stage.sh")], {
      env: {
        ...process.env,
        SCRIPT_DIR: repoDir,
        INSTALL_DIR: path.join(root, "install"),
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: path.join(root, "missing"),
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /require a prebuilt source-pinned CLI/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const stageIds of [["structured-user-decisions"], ["project-codex-skills-only"], ["structured-user-decisions", "project-codex-skills-only"], ["project-codex-skills-only", "structured-user-decisions"]]) {
test(`composed staging preserves upstream and provenance: ${stageIds.join(",")}`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-stage-"));
  const installDir = path.join(root, "install");
  const upstream = path.join(installDir, "resources", "codex");
  const source = path.join(root, "patched-codex");
  try {
    writeFakeCodex(upstream, "upstream", upstreamVersion);
    const upstreamSha256 = candidateSha256(upstream);
    writeFakeCodex(source, "patched");
    writeSourceProvenance(source);
    for (const stageId of stageIds) {
    const result = run("bash", [path.join(repoDir, "linux-features", stageId, "stage.sh")], {
      env: {
        ...process.env,
        SCRIPT_DIR: repoDir,
        INSTALL_DIR: installDir,
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: source,
        CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: candidateSha256(source),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    }
    const stateDir = path.join(installDir, ".codex-linux", "features", "structured-user-decisions");
    assert.equal(run(upstream, []).stdout, "patched\n");
    assert.equal(run(path.join(stateDir, "codex.upstream"), []).stdout, "upstream\n");
    assert.equal(run(path.join(stateDir, "codex.upstream"), ["--version"]).stdout, `${upstreamVersion}\n`);
    assert.equal(run(upstream, ["--version"]).stdout, `${candidateVersion}\n`);
    assert.equal(candidateSha256(path.join(stateDir, "codex.upstream")), upstreamSha256);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stateDir, "upstream-provenance.json"), "utf8")),
      { schemaVersion: 1, version: upstreamVersion, sha256: upstreamSha256 });
    assert.equal(fs.statSync(upstream).mode & 0o777, 0o755);
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(stateDir, "source-provenance.json")).mode & 0o777, 0o600);
    const provenance = JSON.parse(fs.readFileSync(path.join(stateDir, "source-provenance.json"), "utf8"));
    assert.equal(provenance.schemaVersion, 1);
    assert.equal(provenance.tag, "rust-v0.181.0-alpha.34");
    assert.equal(provenance.commit, "ca3330cf1adbff537f9e28969c3708981d73b88f");
    assert.match(provenance.patchSha256, /^[0-9a-f]{64}$/);
    assert.match(provenance.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readdirSync(path.join(installDir, "resources")).some((name) => name.includes(".tmp.")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

}

test("stage rejects a source binary without exact build provenance", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-provenance-"));
  const installDir = path.join(root, "install");
  const upstream = path.join(installDir, "resources", "codex");
  const source = path.join(root, "patched-codex");
  try {
    writeFakeCodex(upstream, "upstream", upstreamVersion);
    writeFakeCodex(source, "patched");
    writeSourceProvenance(source);
    const provenance = path.join(root, "source-provenance.json");
    const parsed = JSON.parse(fs.readFileSync(provenance, "utf8"));
    parsed.commit = "0".repeat(40);
    fs.writeFileSync(provenance, `${JSON.stringify(parsed)}\n`);
    const result = run("bash", [path.join(featureDir, "stage.sh")], {
      env: {
        ...process.env,
        SCRIPT_DIR: repoDir,
        INSTALL_DIR: installDir,
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: source,
        CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: candidateSha256(source),
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /source provenance mismatch/);
    assert.equal(run(upstream, []).stdout, "upstream\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stage rejects a forged self-consistent receipt before executing the candidate", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-forged-"));
  const installDir = path.join(root, "install");
  const upstream = path.join(installDir, "resources", "codex");
  const trusted = path.join(root, "trusted", "codex");
  const forged = path.join(root, "forged", "codex");
  const executed = path.join(root, "forged-executed");
  try {
    writeFakeCodex(upstream, "upstream", upstreamVersion);
    writeFakeCodex(trusted, "trusted");
    fs.mkdirSync(path.dirname(forged), { recursive: true });
    fs.writeFileSync(
      forged,
      `#!/usr/bin/env bash\nprintf x >${JSON.stringify(executed)}\nprintf '%s\\n' 'codex-cli 0.181.0-alpha.34'\n`,
      { mode: 0o755 },
    );
    writeSourceProvenance(forged);
    const result = run("bash", [path.join(featureDir, "stage.sh")], {
      env: {
        ...process.env,
        SCRIPT_DIR: repoDir,
        INSTALL_DIR: installDir,
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: forged,
        CODEX_STRUCTURED_USER_DECISIONS_PROVENANCE: path.join(
          path.dirname(forged),
          "source-provenance.json",
        ),
        CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: candidateSha256(trusted),
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /candidate digest mismatch/);
    assert.equal(fs.existsSync(executed), false);
    assert.equal(run(upstream, []).stdout, "upstream\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stage executes and installs the same digest-bound immutable copy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-swap-"));
  const installDir = path.join(root, "install");
  const upstream = path.join(installDir, "resources", "codex");
  const source = path.join(root, "candidate", "codex");
  try {
    writeFakeCodex(upstream, "upstream", upstreamVersion);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(
      source,
      `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then printf '%s\\n' changed >${JSON.stringify(source)}; chmod 0755 ${JSON.stringify(source)}; printf '%s\\n' 'codex-cli 0.181.0-alpha.34'; fi\n`,
      { mode: 0o755 },
    );
    writeSourceProvenance(source);
    const expectedSha256 = candidateSha256(source);
    const result = run("bash", [path.join(featureDir, "stage.sh")], {
      env: {
        ...process.env,
        SCRIPT_DIR: repoDir,
        INSTALL_DIR: installDir,
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: source,
        CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: expectedSha256,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(candidateSha256(source), expectedSha256);
    assert.equal(candidateSha256(upstream), expectedSha256);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("both tracked patches apply to the exact clean source when supplied", { skip: !process.env.CODEX_STRUCTURED_USER_DECISIONS_TEST_SOURCE }, () => {
  assert.equal(fs.existsSync(patchPath), true);
  const source = process.env.CODEX_STRUCTURED_USER_DECISIONS_TEST_SOURCE;
  const ref = "refs/tags/rust-v0.181.0-alpha.34";
  const commit = "ca3330cf1adbff537f9e28969c3708981d73b88f";
  const revision = (name) => run("git", ["-C", source, "rev-parse", name]).stdout.trim();
  assert.equal(revision(ref), "c665c81e556be4f14d0720e9c2290c03db85bf41");
  assert.equal(revision(ref + "^{commit}"), commit);
  assert.equal(revision("HEAD"), commit);
  const status = run("git", ["-C", source, "status", "--porcelain"]);
  assert.equal(status.status, 0);
  assert.equal(status.stdout.trim(), "");
  const result = run("git", ["-C", source, "apply", "--check", patchPath, skillsPatchPath]);
  assert.equal(result.status, 0, result.stderr);
});

for (const [name,fixtureUpstreamVersion,fixtureCandidateVersion] of [
  ["replacement offered as signed upstream", candidateVersion, candidateVersion],
  ["superseded patch upstream", "codex-cli 0.160.0", "codex-cli 0.181.0-alpha.34"],
  ["superseded upstream", "codex-cli 0.159.2", "codex-cli 0.181.0-alpha.34"],
  ["prior signed stable upstream", "codex-cli 0.159.0-alpha.12.1", "codex-cli 0.181.0-alpha.34"],
  ["superseded signed stable upstream", "codex-cli 0.162.0-alpha.2", "codex-cli 0.181.0-alpha.34"],
  ["previous signed stable upstream", "codex-cli 0.162.0-alpha.17.2", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1013 upstream", "codex-cli 0.163.0-alpha.10.2", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1016 upstream", "codex-cli 0.163.0-alpha.11", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1021 upstream", "codex-cli 0.164.0-alpha.11.1", "codex-cli 0.181.0-alpha.34"],
  ["previous signed upstream", "codex-cli 0.166.0-alpha.6", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1204 upstream", "codex-cli 0.176.0-alpha.10", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1209.21633 upstream", "codex-cli 0.177.0-alpha.2.1", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1215.41732 upstream", "codex-cli 0.179.0-alpha.5.1", "codex-cli 0.181.0-alpha.34"],
  ["superseded 26.1215.61830 upstream", "codex-cli 0.179.0", "codex-cli 0.181.0-alpha.34"],
  ["superseded signed upstream", "codex-cli 0.167.0-alpha.4.1", candidateVersion],
  ["previous candidate", upstreamVersion, "codex-cli 0.166.0-alpha.6"],
  ["previous composed CLI", upstreamVersion, "codex-cli 0.171.0"],
  ["previous alpha candidate", upstreamVersion, "codex-cli 0.181.0-alpha.33"],
  ["wrong candidate", upstreamVersion, "codex-cli 0.159.2"],
  ["prior structured candidate", upstreamVersion, "codex-cli 0.167.0-alpha.3.2"],
]) {
  test(`staging rejects ${name} without replacing upstream`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-versions-"));
    try {
      const installDir = path.join(root, "install");
      const upstream = path.join(installDir, "resources", "codex");
      const source = path.join(root, "candidate", "codex");
      writeFakeCodex(upstream, "upstream", fixtureUpstreamVersion);
      writeFakeCodex(source, "candidate", fixtureCandidateVersion);
      writeSourceProvenance(source);
      const original = fs.readFileSync(upstream);
      const result = run("bash", [path.join(featureDir, "stage.sh")], {
        env: { ...process.env, SCRIPT_DIR: repoDir, INSTALL_DIR: installDir,
          CODEX_STRUCTURED_USER_DECISIONS_SOURCE: source,
          CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: candidateSha256(source) },
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /CLI version mismatch/);
      assert.deepEqual(fs.readFileSync(upstream), original);
      assert.equal(fs.existsSync(path.join(installDir, ".codex-linux", "features", "structured-user-decisions", "codex.upstream")), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

for (const target of ["backup", "candidate"]) {
  test(`repeated staging rejects a changed ${target}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-repeat-"));
    try {
      const installDir = path.join(root, "install");
      const upstream = path.join(installDir, "resources", "codex");
      const source = path.join(root, "candidate", "codex");
      writeFakeCodex(upstream, "upstream", upstreamVersion);
      writeFakeCodex(source, "candidate");
      writeSourceProvenance(source);
      const options = { env: { ...process.env, SCRIPT_DIR: repoDir, INSTALL_DIR: installDir,
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: source,
        CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: candidateSha256(source) } };
      assert.equal(run("bash", [path.join(featureDir, "stage.sh")], options).status, 0);
      const backup = path.join(installDir, ".codex-linux", "features", "structured-user-decisions", "codex.upstream");
      writeFakeCodex(target === "backup" ? backup : upstream, "changed", target === "backup" ? upstreamVersion : candidateVersion);
      const before = [fs.readFileSync(upstream), fs.readFileSync(backup)];
      const result = run("bash", [path.join(featureDir, "stage.sh")], options);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, target === "backup" ? /upstream backup is invalid/ : /not the exact digest-bound CLI/);
      assert.deepEqual([fs.readFileSync(upstream), fs.readFileSync(backup)], before);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

for (const [name, mutate] of [
  ["version", value => { value.version = "codex-cli 0.167.0-alpha.3.2"; }],
  ["digest", value => { value.sha256 = "0".repeat(64); }],
  ["extra field", value => { value.extra = true; }],
]) {
  test(`repeated staging rejects changed upstream provenance ${name}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "structured-decisions-upstream-receipt-"));
    try {
      const installDir = path.join(root, "install");
      const upstream = path.join(installDir, "resources", "codex");
      const source = path.join(root, "candidate", "codex");
      writeFakeCodex(upstream, "upstream", upstreamVersion);
      writeFakeCodex(source, "candidate");
      writeSourceProvenance(source);
      const options = { env: { ...process.env, SCRIPT_DIR: repoDir, INSTALL_DIR: installDir,
        CODEX_STRUCTURED_USER_DECISIONS_SOURCE: source,
        CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256: candidateSha256(source) } };
      assert.equal(run("bash", [path.join(featureDir, "stage.sh")], options).status, 0);
      const stateDir = path.join(installDir, ".codex-linux", "features", "structured-user-decisions");
      const backup = path.join(stateDir, "codex.upstream");
      const receipt = path.join(stateDir, "upstream-provenance.json");
      const value = JSON.parse(fs.readFileSync(receipt, "utf8"));
      mutate(value);
      fs.writeFileSync(receipt, JSON.stringify(value));
      const before = [fs.readFileSync(upstream), fs.readFileSync(backup), fs.readFileSync(receipt)];
      const result = run("bash", [path.join(featureDir, "stage.sh")], options);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /upstream backup is invalid/);
      assert.deepEqual([fs.readFileSync(upstream), fs.readFileSync(backup), fs.readFileSync(receipt)], before);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test("bundled CLI readiness stops a mismatched signed input before app extraction", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bundled-cli-readiness-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const payload = path.join(scratch, "payload");
  const bundledCli = path.join(payload, "usr/lib/chatgpt/resources/codex");
  fs.mkdirSync(path.dirname(bundledCli), { recursive: true });
  const archive = path.join(scratch, "data.tar");
  const config = path.join(scratch, "features.json");
  fs.writeFileSync(config, JSON.stringify({ enabled: ["attention-alerts", "structured-user-decisions"] }));

  const check = (version) => {
    fs.writeFileSync(bundledCli, "#!/bin/sh\nprintf '%s\\n' '" + version + "'\n", { mode: 0o755 });
    assert.equal(spawnSync("tar", ["-cf", archive, "-C", payload, "."]).status, 0);
    return spawnSync("bash", ["-c", [
      'source "$1/install.sh"',
      'fixture_archive="$2"',
      'resolve_upstream_linux_package() { UPSTREAM_DEB_PATH="$fixture_archive"; }',
      'dpkg-deb() { [ "$1" = --fsys-tarfile ] && cat "$2"; }',
      'extract_upstream_linux_package() { printf "full extraction reached\\n"; exit 0; }',
      'if build_from_upstream_package; then exit 0; else exit 1; fi',
    ].join("\n"), "bundled-cli-readiness", repoDir, archive], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: scratch, CODEX_INSTALLER_SOURCE_ONLY: "1", CODEX_LINUX_FEATURES_CONFIG: config },
    });
  };

  const mismatch = check("codex-cli 0.0.0");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /version mismatch; expected .*found codex-cli 0\.0\.0/);
  assert.doesNotMatch(mismatch.stdout, /full extraction reached/);

  const compatible = check(upstreamVersion);
  assert.equal(compatible.status, 0);
  assert.match(compatible.stdout, /full extraction reached/);
});
