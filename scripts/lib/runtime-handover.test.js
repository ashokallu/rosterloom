"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");
const helper = path.join(repoRoot, "scripts/lib/runtime-handover.py");
const installedApp = "/opt/codex-desktop";
const testUnitPattern = /^codex-handover-(?:test-[a-z0-9-]+|handover-[0-9]+-[0-9a-f]+)-(?:supervisor|candidate|fallback|old|manual)\.service$/u;

function run(command, args, options = {}) {
  return childProcess.spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    ...options,
  });
}

function helperCommand(args, options = {}) {
  return run("python3", [helper, ...args], options);
}

function systemdReady() {
  const manager = run("systemctl", ["--user", "is-system-running"]);
  const appArmor = run("aa-exec", ["-p", "codex-desktop", "--", "/bin/true"]);
  return manager.status === 0 && appArmor.status === 0;
}

const hasSystemdHarness = systemdReady();

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(message);
}

function processIdentity(appDir) {
  const result = run("python3", ["-c", [
    "from pathlib import Path",
    "import json, os, sys",
    `expected=${JSON.stringify(path.join(appDir, "ChatGPT"))}`,
    "found=[]",
    "for item in Path('/proc').iterdir():",
    "  if not item.name.isdigit(): continue",
    "  try:",
    "    if os.path.realpath(item / 'exe') != expected: continue",
    "    raw=(item / 'cmdline').read_bytes()",
    "    if b'--type=' in raw: continue",
    "    rest=(item / 'stat').read_text().rsplit(') ',1)[1].split()",
    "    found.append({'pid':int(item.name),'start_ticks':int(rest[19]),'exe':expected})",
    "  except (FileNotFoundError, PermissionError, ProcessLookupError): pass",
    "print(json.dumps(found))",
  ].join("\n")]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function processUnifiedCgroup(pid) {
  const rows = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split("\n");
  const unified = rows.find((row) => row.startsWith("0::"));
  assert.ok(unified, `process ${pid} has no unified cgroup`);
  return unified.slice(3);
}

function unitProperties(unit) {
  const result = run("systemctl", [
    "--user", "show", unit,
    "--property=LoadState", "--property=ActiveState", "--property=ControlGroup",
    "--property=MainPID", "--property=NRestarts",
  ]);
  const values = {};
  for (const line of result.stdout.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return values;
}

function assertTestUnit(unit) {
  assert.match(unit, testUnitPattern);
}

async function stopUnit(unit, appDir) {
  assertTestUnit(unit);
  if (appDir != null) fs.writeFileSync(path.join(appDir, "release"), "release\n");
  run("systemctl", ["--user", "stop", "--no-block", unit]);
  await waitFor(
    () => {
      const properties = unitProperties(unit);
      return properties.LoadState === "not-found" || properties.ActiveState === "inactive" || properties.ActiveState === "failed";
    },
    `unit did not stop: ${unit}`,
  );
  run("systemctl", ["--user", "reset-failed", unit]);
}

function makeDummyApp(root, name, {
  processMode = "normal",
  windowMode = "visible",
  startDelayMs = 0,
  holdLauncherAfterExit = false,
  migrateMainCgroup = false,
  windowIdentity = { app_id: "codex-desktop.desktop", wm_class: "codex-desktop" },
  launchedAppId = null,
  launchedDesktop = undefined,
} = {}) {
  const appDir = path.join(root, name);
  const helperDir = path.join(appDir, "resources/plugins/openai-bundled/plugins/unified-computer-use/bin");
  fs.mkdirSync(helperDir, { recursive: true });
  fs.copyFileSync("/bin/bash", path.join(appDir, "ChatGPT"));
  fs.chmodSync(path.join(appDir, "ChatGPT"), 0o755);
  fs.writeFileSync(path.join(appDir, "process-mode"), `${processMode}\n`);
  fs.writeFileSync(path.join(appDir, "window-mode"), `${windowMode}\n`);
  fs.writeFileSync(path.join(appDir, "start-delay-ms"), `${startDelayMs}\n`);
  fs.writeFileSync(path.join(appDir, "hold-launcher"), `${holdLauncherAfterExit ? "yes" : "no"}\n`);
  fs.writeFileSync(path.join(appDir, "migrate-main-cgroup"), `${migrateMainCgroup ? "yes" : "no"}\n`);
  fs.writeFileSync(path.join(appDir, "window-identity"), `${JSON.stringify(windowIdentity)}\n`);
  fs.writeFileSync(path.join(appDir, "launched-app-id"), `${launchedAppId ?? path.basename(appDir)}\n`);
  const desktopId = launchedDesktop === undefined
    ? `${launchedAppId ?? path.basename(appDir)}.desktop`
    : launchedDesktop;
  fs.writeFileSync(path.join(appDir, "launched-desktop"), `${desktopId ?? ""}\n`);
  fs.writeFileSync(path.join(appDir, "dummy-main.sh"), [
    "#!/bin/bash",
    "set -u",
    "app_dir=\"$(cd \"$(dirname \"$0\")\" && pwd)\"",
    "mode=\"$(tr -d '\\n' < \"$app_dir/process-mode\")\"",
    "case \"$mode\" in",
    "  ignore-term) trap '' TERM ;;",
    "  *) trap 'exit 0' TERM ;;",
    "esac",
    "if [ \"$mode\" = exit-after ]; then sleep 0.25; exit 0; fi",
    "while [ ! -e \"$app_dir/release\" ]; do sleep 0.05; done",
  ].join("\n") + "\n", { mode: 0o755 });
  fs.writeFileSync(path.join(appDir, "dummy-helper.sh"), [
    "#!/bin/bash",
    "set -u",
    "app_dir=\"$(cd \"$(dirname \"$0\")\" && pwd)\"",
    "trap '' TERM",
    "while [ ! -e \"$app_dir/release-helper\" ]; do sleep 0.05; done",
  ].join("\n") + "\n", { mode: 0o755 });
  fs.writeFileSync(path.join(appDir, "start.sh"), [
    "#!/bin/bash",
    "set -euo pipefail",
    "app_dir=\"$(cd \"$(dirname \"$0\")\" && pwd)\"",
    "delay=\"$(tr -d '\\n' < \"$app_dir/start-delay-ms\")\"",
    "if [ \"$delay\" != 0 ]; then python3 -c 'import sys,time; time.sleep(float(sys.argv[1])/1000)' \"$delay\"; fi",
    "export CODEX_LINUX_APP_ID=\"$(tr -d '\\n' < \"$app_dir/launched-app-id\")\"",
    "desktop_id=\"$(tr -d '\\n' < \"$app_dir/launched-desktop\")\"",
    "if [ -n \"$desktop_id\" ]; then export CHROME_DESKTOP=\"$desktop_id\"; fi",
    "printf 'launch:%s\\n' \"$*\" >> \"$app_dir/argv.log\"",
    "if [ \"$(tr -d '\\n' < \"$app_dir/migrate-main-cgroup\")\" = yes ]; then",
    "  systemd-run --user --scope --collect --unit=app-org.chromium.Chromium-$$.scope -- \"$app_dir/ChatGPT\" \"$app_dir/dummy-main.sh\" \"$@\"",
    "elif [ \"$(tr -d '\\n' < \"$app_dir/hold-launcher\")\" = yes ]; then",
    "  \"$app_dir/ChatGPT\" \"$app_dir/dummy-main.sh\" \"$@\"",
    "else",
    "  exec \"$app_dir/ChatGPT\" \"$app_dir/dummy-main.sh\" \"$@\"",
    "fi",
    "if [ \"$(tr -d '\\n' < \"$app_dir/hold-launcher\")\" = yes ]; then",
    "  while [ ! -e \"$app_dir/release-launcher\" ]; do sleep 0.05; done",
    "fi",
  ].join("\n") + "\n", { mode: 0o755 });
  fs.writeFileSync(path.join(helperDir, "codex-computer-use-linux"), [
    "#!/usr/bin/python3",
    "import json, os, sys, time",
    "from pathlib import Path",
    "app=Path(__file__).resolve().parents[6]",
    "mode=(app/'window-mode').read_text().strip()",
    "command=sys.argv[1] if len(sys.argv) > 1 else ''",
    "if command == 'desktop-context-ready':",
    "  if len(sys.argv) != 7: sys.exit(1)",
    "  context_counter=app/'context-counter'",
    "  try: context_count=int(context_counter.read_text())+1",
    "  except (FileNotFoundError, ValueError): context_count=1",
    "  context_counter.write_text(str(context_count))",
    "  if mode == 'context-timeout-flap' and context_count == 2: time.sleep(5.2)",
    "  ready=mode != 'visible-no-context' and not (mode == 'context-flap' and context_count == 2)",
    "  print(json.dumps({'ok':ready,'node_count':32}))",
    "  sys.exit(0 if ready else 1)",
    "if command != 'windows': sys.exit(1)",
    "counter=app/'window-counter'",
    "try: count=int(counter.read_text())+1",
    "except (FileNotFoundError, ValueError): count=1",
    "counter.write_text(str(count))",
    "if mode == 'error': sys.exit(1)",
    "if mode == 'invalid-json': print('not-json'); sys.exit(0)",
    "pids=[]",
    "for item in Path('/proc').iterdir():",
    "  if not item.name.isdigit(): continue",
    "  try:",
    "    if os.path.realpath(item/'exe') == str(app/'ChatGPT'): pids.append(int(item.name))",
    "  except (FileNotFoundError, PermissionError, ProcessLookupError): pass",
    "windows=[]",
    "if mode != 'empty':",
    "  hidden = mode == 'hidden' or (mode == 'visible-then-hidden' and count > 1)",
    "  identity=json.loads((app/'window-identity').read_text())",
    "  for pid in pids:",
    "    windows.append({'pid':pid,'app_id':identity['app_id'],'wm_class':identity['wm_class'],'hidden':hidden,'window_id':pid,'bounds':{'x':10,'y':20,'width':1000,'height':700}})",
    "    if mode == 'duplicate': windows.append({'pid':pid,'app_id':identity['app_id'],'wm_class':identity['wm_class'],'hidden':False,'window_id':pid+1000000,'bounds':{'x':10,'y':20,'width':1000,'height':700}})",
    "print(json.dumps({'backend':'dummy-fixed-verifier','windows':windows}))",
  ].join("\n") + "\n", { mode: 0o755 });
  return appDir;
}

function testId() {
  return `test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function startAppUnit(unit, appDir) {
  assertTestUnit(unit);
  const result = run("systemd-run", [
    "--user", `--unit=${unit}`, "--collect", "--service-type=exec",
    "--property=KillMode=control-group", "--property=SendSIGKILL=no", "--property=TimeoutStopSec=1s",
    "--", "aa-exec", "-p", "codex-desktop", "--", path.join(appDir, "start.sh"),
  ]);
  assert.equal(result.status, 0, result.stderr);
}

function startElectronHelperUnit(unit, appDir) {
  assertTestUnit(unit);
  const result = run("systemd-run", [
    "--user", `--unit=${unit}`, "--collect", "--service-type=exec",
    "--property=KillMode=control-group", "--property=SendSIGKILL=no", "--property=TimeoutStopSec=1s",
    "--", "aa-exec", "-p", "codex-desktop", "--",
    path.join(appDir, "ChatGPT"), path.join(appDir, "dummy-helper.sh"), "--type=renderer",
  ]);
  assert.equal(result.status, 0, result.stderr);
}

function prepareOperation(fixture, overrides = {}) {
  const mode = overrides.mode ?? "generated";
  const installedRestart = mode === "installed-restart";
  const args = [
    "prepare", "--state-root", fixture.stateRoot, "--operation-id", fixture.operationId,
    "--mode", mode,
    "--old-app", fixture.oldApp,
    "--candidate-app", installedRestart ? fixture.oldApp : fixture.candidateApp,
    "--fallback-app", installedRestart ? fixture.oldApp : fixture.fallbackApp,
    "--commit-timeout", String(overrides.commitTimeout ?? 1.2),
    "--stop-timeout", String(overrides.stopTimeout ?? 0.7),
    "--start-timeout", String(overrides.startTimeout ?? 0.8),
    "--probation", String(overrides.probation ?? 0.25),
    "--poll", String(overrides.poll ?? 0.03),
  ];
  if (overrides.apparmorProfile) args.push("--apparmor-profile", overrides.apparmorProfile);
  if (overrides.windowAppId) args.push("--window-app-id", overrides.windowAppId);
  if (overrides.windowWmClass) args.push("--window-wm-class", overrides.windowWmClass);
  if (overrides.cpuProfilePort) args.push("--cpu-profile-port", String(overrides.cpuProfilePort));
  const result = helperCommand(args, overrides.environment ? { env: { ...process.env, ...overrides.environment } } : {});
  assert.equal(result.status, 0, result.stderr);
  const prepared = JSON.parse(result.stdout);
  fixture.operationDir = prepared.operation_dir;
  fixture.units.push(...Object.values(prepared.units));
  return prepared;
}

function startSupervisor(prepared, extraEnvironment = {}) {
  const unit = prepared.units.supervisor;
  assertTestUnit(unit);
  const request = JSON.parse(fs.readFileSync(path.join(prepared.operation_dir, "request.json"), "utf8"));
  const environmentArgs = [
    "--setenv=CODEX_RUNTIME_HANDOVER_TEST_MODE=1",
    ...Object.entries(extraEnvironment).map(([key, value]) => `--setenv=${key}=${value}`),
  ];
  const result = run("systemd-run", [
    "--user", `--unit=${unit}`, "--collect", "--service-type=exec",
    "--property=Restart=on-failure", "--property=RestartSec=100ms", "--property=StartLimitIntervalSec=0",
    "--property=KillMode=process", "--property=SendSIGKILL=no", ...environmentArgs,
    "--", request.python, request.helper, "supervise", "--operation-dir", prepared.operation_dir,
  ]);
  assert.equal(result.status, 0, result.stderr);
}

function stateFor(fixture) {
  try {
    return JSON.parse(fs.readFileSync(path.join(fixture.operationDir, "state.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function waitPhase(fixture, phase, timeoutMs = 6000) {
  return waitFor(() => {
    const state = stateFor(fixture);
    return state?.phase === phase ? state : null;
  }, `operation did not reach ${phase}; last=${JSON.stringify(stateFor(fixture))}`, timeoutMs);
}

async function waitTerminal(fixture, timeoutMs = 8000) {
  return waitFor(() => {
    const state = stateFor(fixture);
    if (state?.terminal !== true) return null;
    const needsAttention = [
      "rollback_failed",
      "original_stop_timeout",
      "candidate_stop_timeout",
    ].includes(state.phase);
    return !needsAttention || state.terminal_alert != null ? state : null;
  }, `operation did not become terminal; last=${JSON.stringify(stateFor(fixture))}`, timeoutMs);
}

function commitOperation(fixture, generation) {
  return helperCommand(["commit", "--operation-dir", fixture.operationDir, "--generation", generation]);
}

async function cleanupFixture(fixture) {
  for (const app of fixture.apps) {
    try { fs.writeFileSync(path.join(app, "release"), "release\n"); } catch {}
    try { fs.writeFileSync(path.join(app, "release-helper"), "release\n"); } catch {}
    try { fs.writeFileSync(path.join(app, "release-launcher"), "release\n"); } catch {}
  }
  for (const unit of [...new Set(fixture.units)].reverse()) {
    if (!testUnitPattern.test(unit)) continue;
    try { await stopUnit(unit, null); } catch {}
  }
  if (fixture.operationDir != null && fs.existsSync(fixture.operationDir)) {
    const state = stateFor(fixture);
    if (state?.terminal === true) {
      const cleanupResult = helperCommand(["cleanup", "--operation-dir", fixture.operationDir]);
      assert.equal(cleanupResult.status, 0, cleanupResult.stderr);
      assert.equal(fs.existsSync(fixture.operationDir), false);
    }
  }
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

async function createFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runtime-handover-test-"));
  const operationId = testId();
  const fixture = {
    root,
    operationId,
    stateRoot: path.join(root, "state"),
    oldApp: makeDummyApp(root, options.oldAppName ?? "codex-desktop", options.old),
    candidateApp: makeDummyApp(root, options.candidateAppName ?? "candidate", options.candidate),
    fallbackApp: null,
    operationDir: null,
    units: [],
    apps: [],
  };
  fixture.fallbackApp = options.separateFallback
    ? makeDummyApp(root, "fallback", options.fallback)
    : fixture.oldApp;
  fixture.apps = [...new Set([fixture.oldApp, fixture.candidateApp, fixture.fallbackApp])];
  fixture.oldUnit = `codex-handover-${operationId}-old.service`;
  fixture.units.push(fixture.oldUnit);
  startAppUnit(fixture.oldUnit, fixture.oldApp);
  await waitFor(() => processIdentity(fixture.oldApp).length === 1, "old dummy app did not start");
  t.after(() => cleanupFixture(fixture));
  return fixture;
}

function installedMainIdentity() {
  return processIdentity(installedApp);
}

test("runtime handover exposes the closed controller and supervisor commands", () => {
  const result = helperCommand(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  for (const command of ["prepare", "supervise", "commit", "wait", "cleanup"]) {
    assert.match(result.stdout, new RegExp(`\\b${command}\\b`, "u"));
  }
});

test("production controller cannot signal processes or inject a readiness command", () => {
  const controller = fs.readFileSync(
    path.join(repoRoot, "scripts/run-generated-runtime-handover.sh"),
    "utf8",
  );
  const implementation = fs.readFileSync(helper, "utf8");
  assert.doesNotMatch(controller, /\b(?:kill|pkill|killall)\b|systemctl[^\n]*\bstop\b/u);
  assert.doesNotMatch(controller, /TEST_DISABLE_PIDFD|window-helper|readiness-command/u);
  assert.doesNotMatch(controller, /request\.json/u);
  assert.match(controller, /supervisor\.py/u);
  assert.match(controller, /Restart=on-failure/u);
  assert.match(controller, /SendSIGKILL=no/u);
  assert.match(implementation, /os\.pidfd_open/u);
  assert.match(implementation, /signal\.pidfd_send_signal/u);
  assert.match(implementation, /pidfd_sigkill\(descriptor\)/u);
  assert.doesNotMatch(implementation, /os\.kill\(|subprocess\.(?:run|Popen)\([^\n]*\bkill\b/u);
  assert.match(implementation, /FIXED_WINDOW_HELPER/u);
  assert.match(implementation, /desktop-context-ready/u);
});

test("production controller reaches generation-bound COMMIT through the independent supervisor", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const installedBefore = installedMainIdentity();
  const stateHome = path.join(fixture.root, "controller-state");
  const result = run("bash", [
    "scripts/run-generated-runtime-handover.sh",
    "--old-app", fixture.oldApp,
    "--candidate-app", fixture.candidateApp,
    "--fallback-app", fixture.fallbackApp,
  ], { env: { ...process.env, XDG_STATE_HOME: stateHome } });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.committed, true);
  fixture.operationDir = output.operation_dir;
  const request = JSON.parse(fs.readFileSync(path.join(fixture.operationDir, "request.json"), "utf8"));
  fixture.units.push(...Object.values(request.units));
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
  assert.equal(terminal.generation, output.generation);
  assert.equal(request.helper, path.join(fixture.operationDir, "supervisor.py"));
  assert.equal(request.timeouts.start, 60);
  assert.equal(request.timeouts.stop, 60);
  assert.deepEqual(installedMainIdentity(), installedBefore);
});

test("candidate desktop-context timeout resets probation and requires a fresh continuous interval", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { candidate: { windowMode: "context-timeout-flap" } });
  const prepared = prepareOperation(fixture, { startTimeout: 7.5, probation: 0.3 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture, 12_000);
  const contextCount = Number(fs.readFileSync(path.join(fixture.candidateApp, "context-counter"), "utf8"));
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify({ terminal, contextCount }));
  assert.ok(contextCount > 2);
});

test("pre-COMMIT expiry and unavailable pidfd never signal the original", { skip: !hasSystemdHarness }, async (t) => {
  const expiry = await createFixture(t);
  const original = processIdentity(expiry.oldApp)[0];
  const prepared = prepareOperation(expiry, { commitTimeout: 0.35 });
  startSupervisor(prepared);
  assert.equal((await waitTerminal(expiry)).phase, "expired");
  assert.deepEqual(processIdentity(expiry.oldApp), [original]);
  assert.equal(unitProperties(prepared.units.candidate).LoadState, "not-found");
  const expiryCleanup = helperCommand(["cleanup", "--operation-dir", expiry.operationDir]);
  assert.equal(expiryCleanup.status, 0, expiryCleanup.stderr);
  assert.equal(fs.existsSync(expiry.operationDir), false);
  assert.deepEqual(processIdentity(expiry.oldApp), [original]);

  const unavailable = await createFixture(t);
  const unavailableOriginal = processIdentity(unavailable.oldApp)[0];
  const unavailablePrepared = prepareOperation(unavailable);
  startSupervisor(unavailablePrepared, { CODEX_RUNTIME_HANDOVER_TEST_DISABLE_PIDFD: "1" });
  assert.equal((await waitTerminal(unavailable)).phase, "rejected");
  assert.deepEqual(processIdentity(unavailable.oldApp), [unavailableOriginal]);
});

test("identity replacement, duplicate candidate, and stale generation fail closed", { skip: !hasSystemdHarness }, async (t) => {
  const replaced = await createFixture(t);
  const prepared = prepareOperation(replaced);
  await stopUnit(replaced.oldUnit, replaced.oldApp);
  fs.rmSync(path.join(replaced.oldApp, "release"));
  const replacementUnit = `codex-handover-${replaced.operationId}-manual.service`;
  replaced.units.push(replacementUnit);
  startAppUnit(replacementUnit, replaced.oldApp);
  await waitFor(() => processIdentity(replaced.oldApp).length === 1, "replacement old app did not start");
  const replacement = processIdentity(replaced.oldApp)[0];
  startSupervisor(prepared);
  assert.equal((await waitTerminal(replaced)).phase, "rejected");
  assert.deepEqual(processIdentity(replaced.oldApp), [replacement]);

  const duplicate = await createFixture(t);
  const candidateUnit = `codex-handover-${duplicate.operationId}-candidate.service`;
  duplicate.units.push(candidateUnit);
  startAppUnit(candidateUnit, duplicate.candidateApp);
  await waitFor(() => processIdentity(duplicate.candidateApp).length === 1, "duplicate candidate did not start");
  const duplicateResult = helperCommand([
    "prepare", "--state-root", duplicate.stateRoot, "--operation-id", duplicate.operationId,
    "--old-app", duplicate.oldApp, "--candidate-app", duplicate.candidateApp, "--fallback-app", duplicate.fallbackApp,
  ]);
  assert.notEqual(duplicateResult.status, 0);
  assert.equal(processIdentity(duplicate.oldApp).length, 1);

  const appeared = await createFixture(t);
  const appearedPrepared = prepareOperation(appeared);
  const appearedCandidateUnit = `codex-handover-${appeared.operationId}-candidate.service`;
  startAppUnit(appearedCandidateUnit, appeared.candidateApp);
  await waitFor(() => processIdentity(appeared.candidateApp).length === 1, "candidate did not appear after prepare");
  startSupervisor(appearedPrepared);
  assert.equal((await waitTerminal(appeared)).phase, "rejected");
  assert.equal(processIdentity(appeared.oldApp).length, 1);

  const stale = await createFixture(t);
  const stalePrepared = prepareOperation(stale, { commitTimeout: 0.8 });
  startSupervisor(stalePrepared);
  const firstReady = await waitPhase(stale, "ready");
  run("systemctl", ["--user", "kill", "--kill-whom=main", "--signal=KILL", stalePrepared.units.supervisor]);
  const secondReady = await waitFor(() => {
    const state = stateFor(stale);
    return state?.phase === "ready" && state.generation !== firstReady.generation ? state : null;
  }, "supervisor restart did not issue a new READY generation");
  assert.notEqual(secondReady.generation, firstReady.generation);
  assert.notEqual(commitOperation(stale, firstReady.generation).status, 0);
  assert.equal((await waitTerminal(stale)).phase, "expired");
  assert.equal(processIdentity(stale.oldApp).length, 1);
});

test("missing helper and malformed request commit or state fail closed with durable terminal evidence", { skip: !hasSystemdHarness }, async (t) => {
  const missing = await createFixture(t);
  fs.rmSync(path.join(
    missing.candidateApp,
    "resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux",
  ));
  const missingResult = helperCommand([
    "prepare", "--state-root", missing.stateRoot, "--operation-id", missing.operationId,
    "--old-app", missing.oldApp, "--candidate-app", missing.candidateApp, "--fallback-app", missing.fallbackApp,
  ]);
  assert.notEqual(missingResult.status, 0);
  assert.equal(processIdentity(missing.oldApp).length, 1);

  const badRequest = await createFixture(t);
  const badRequestPrepared = prepareOperation(badRequest);
  const requestPath = path.join(badRequest.operationDir, "request.json");
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  request.units.candidate = badRequest.oldUnit;
  fs.writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { mode: 0o600 });
  startSupervisor(badRequestPrepared);
  assert.equal((await waitTerminal(badRequest)).phase, "rejected");
  assert.equal(processIdentity(badRequest.oldApp).length, 1);

  const badCommit = await createFixture(t);
  const badCommitPrepared = prepareOperation(badCommit);
  startSupervisor(badCommitPrepared);
  await waitPhase(badCommit, "ready");
  fs.writeFileSync(path.join(badCommit.operationDir, "commit.json"), "not-json\n", { mode: 0o600 });
  assert.equal((await waitTerminal(badCommit)).phase, "rejected");
  assert.equal(processIdentity(badCommit.oldApp).length, 1);

  const badState = await createFixture(t);
  const badStatePrepared = prepareOperation(badState, { commitTimeout: 0.35 });
  startSupervisor(badStatePrepared);
  await waitPhase(badState, "ready");
  fs.writeFileSync(path.join(badState.operationDir, "state.json"), "not-json\n", { mode: 0o600 });
  assert.equal((await waitTerminal(badState)).phase, "rejected");
  assert.equal(processIdentity(badState.oldApp).length, 1);
});

test("post-COMMIT invalid request or recovery state emits closed terminal attention", { skip: !hasSystemdHarness }, async (t) => {
  const invalidState = await createFixture(t);
  const invalidStatePrepared = prepareOperation(invalidState);
  startSupervisor(invalidStatePrepared);
  const invalidStateReady = await waitPhase(invalidState, "ready");
  await stopUnit(invalidStatePrepared.units.supervisor, null);
  assert.equal(commitOperation(invalidState, invalidStateReady.generation).status, 0);
  fs.writeFileSync(path.join(invalidState.operationDir, "state.json"), "not-json\n", { mode: 0o600 });
  startSupervisor(invalidStatePrepared);
  const invalidStateTerminal = await waitTerminal(invalidState);
  assert.equal(invalidStateTerminal.phase, "rollback_failed");
  assert.deepEqual(invalidStateTerminal.terminal_alert, {
    audio: "suppressed-test",
    notification: "suppressed-test",
  });
  assert.equal(processIdentity(invalidState.oldApp).length, 1);

  const invalidRequest = await createFixture(t);
  const invalidRequestPrepared = prepareOperation(invalidRequest);
  startSupervisor(invalidRequestPrepared);
  const invalidRequestReady = await waitPhase(invalidRequest, "ready");
  await stopUnit(invalidRequestPrepared.units.supervisor, null);
  assert.equal(commitOperation(invalidRequest, invalidRequestReady.generation).status, 0);
  const requestPath = path.join(invalidRequest.operationDir, "request.json");
  const originalRequest = fs.readFileSync(requestPath, "utf8");
  const corruptedRequest = JSON.parse(originalRequest);
  corruptedRequest.units.candidate = invalidRequest.oldUnit;
  fs.writeFileSync(requestPath, `${JSON.stringify(corruptedRequest)}\n`, { mode: 0o600 });
  startSupervisor(invalidRequestPrepared);
  const invalidRequestTerminal = await waitTerminal(invalidRequest);
  assert.equal(invalidRequestTerminal.phase, "rollback_failed");
  assert.deepEqual(invalidRequestTerminal.terminal_alert, {
    audio: "unavailable",
    notification: "suppressed-test",
  });
  assert.equal(processIdentity(invalidRequest.oldApp).length, 1);
  fs.writeFileSync(requestPath, originalRequest, { mode: 0o600 });
});

test("successful handover survives caller death and uses separate cgroups with probation", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const installedBefore = installedMainIdentity();
  const prepared = prepareOperation(fixture, { probation: 0.3 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  const callerMarker = path.join(fixture.root, "caller-committed");
  const caller = childProcess.spawn("bash", ["-c", [
    `python3 ${JSON.stringify(helper)} commit --operation-dir ${JSON.stringify(fixture.operationDir)} --generation ${JSON.stringify(ready.generation)}`,
    `touch ${JSON.stringify(callerMarker)}`,
    "sleep 60",
  ].join("\n")], { cwd: repoRoot, stdio: "ignore" });
  await waitFor(() => fs.existsSync(callerMarker), "caller did not write COMMIT");
  caller.kill("SIGTERM");
  await waitFor(() => caller.exitCode != null || caller.signalCode != null, "caller did not terminate after COMMIT");
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
  assert.equal(processIdentity(fixture.oldApp).length, 0);
  assert.equal(processIdentity(fixture.candidateApp).length, 1);
  const supervisorGroup = unitProperties(prepared.units.supervisor).ControlGroup;
  const candidateGroup = unitProperties(prepared.units.candidate).ControlGroup;
  assert.notEqual(supervisorGroup, candidateGroup);
  assert.match(candidateGroup, /candidate\.service$/u);
  assert.deepEqual(installedMainIdentity(), installedBefore);
});

test("Chromium main-process scope migration retains exact launcher ownership and readiness", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, {
    candidate: { migrateMainCgroup: true },
  });
  const prepared = prepareOperation(fixture, { probation: 0.3 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
  const [candidate] = processIdentity(fixture.candidateApp);
  assert.deepEqual(terminal.candidate_identity, {
    ...candidate,
    electron_helper: false,
    uid: process.getuid(),
  });
  assert.match(
    processUnifiedCgroup(candidate.pid),
    /\/app\.slice\/app-org\.chromium\.Chromium-[0-9]+\.scope$/u,
  );
  assert.notEqual(
    processUnifiedCgroup(candidate.pid),
    unitProperties(prepared.units.candidate).ControlGroup,
  );
});

test("rollback signals an exact Chromium-scope candidate by pidfd before launching fallback", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, {
    candidate: { migrateMainCgroup: true, windowMode: "empty" },
  });
  const prepared = prepareOperation(fixture, { startTimeout: 0.45, stopTimeout: 0.7 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "rollback_verified", JSON.stringify(terminal));
  assert.equal(processIdentity(fixture.candidateApp).length, 0);
  assert.equal(processIdentity(fixture.fallbackApp).length, 1);
});

test("non-cooperative original stays fail-closed while an unverified candidate is force-stopped exactly", { skip: !hasSystemdHarness }, async (t) => {
  const oldBlocked = await createFixture(t, { old: { processMode: "ignore-term" } });
  const oldPrepared = prepareOperation(oldBlocked, { stopTimeout: 0.35 });
  startSupervisor(oldPrepared);
  const oldReady = await waitPhase(oldBlocked, "ready");
  assert.equal(commitOperation(oldBlocked, oldReady.generation).status, 0);
  assert.equal((await waitTerminal(oldBlocked)).phase, "original_stop_timeout");
  assert.equal(processIdentity(oldBlocked.oldApp).length, 1);
  assert.equal(unitProperties(oldPrepared.units.candidate).LoadState, "not-found");

  const candidateBlocked = await createFixture(t, {
    candidate: { processMode: "ignore-term", windowMode: "empty" },
  });
  const candidatePrepared = prepareOperation(candidateBlocked, { startTimeout: 0.7, stopTimeout: 0.35 });
  startSupervisor(candidatePrepared);
  const candidateReady = await waitPhase(candidateBlocked, "ready");
  assert.equal(commitOperation(candidateBlocked, candidateReady.generation).status, 0);
  const candidateTerminal = await waitTerminal(candidateBlocked);
  assert.equal(candidateTerminal.phase, "rollback_verified", JSON.stringify(candidateTerminal));
  assert.equal(
    candidateTerminal.candidate_stop_detail,
    "forced exact unverified candidate stop after SIGTERM grace",
  );
  assert.equal(processIdentity(candidateBlocked.candidateApp).length, 0);
  assert.equal(processIdentity(candidateBlocked.fallbackApp).length, 1);
});

test("candidate never launches while an exact old-app Electron helper remains", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const helperUnit = `codex-handover-${fixture.operationId}-manual.service`;
  fixture.units.push(helperUnit);
  startElectronHelperUnit(helperUnit, fixture.oldApp);
  await waitFor(() => unitProperties(helperUnit).ActiveState === "active", "old helper unit did not start");
  const prepared = prepareOperation(fixture, { stopTimeout: 0.4 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "original_stop_timeout", JSON.stringify(terminal));
  assert.equal(unitProperties(prepared.units.candidate).LoadState, "not-found");
  assert.equal(unitProperties(helperUnit).ActiveState, "active");
});

test("fallback never launches while an exact candidate helper remains outside its launch unit", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { candidate: { windowMode: "empty" } });
  const prepared = prepareOperation(fixture, { startTimeout: 0.55, stopTimeout: 0.35 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  await waitPhase(fixture, "candidate_verifying");
  const helperUnit = `codex-handover-${fixture.operationId}-manual.service`;
  fixture.units.push(helperUnit);
  startElectronHelperUnit(helperUnit, fixture.candidateApp);
  await waitFor(() => unitProperties(helperUnit).ActiveState === "active", "candidate helper did not start");
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_stop_timeout", JSON.stringify(terminal));
  assert.equal(processIdentity(fixture.candidateApp).length, 0);
  assert.equal(unitProperties(helperUnit).ActiveState, "active");
  assert.equal(unitProperties(prepared.units.fallback).LoadState, "not-found");
  const cleanupResult = helperCommand(["cleanup", "--operation-dir", fixture.operationDir]);
  assert.notEqual(cleanupResult.status, 0);
  assert.match(cleanupResult.stderr, /Residual candidate app executable processes are still running/u);
  assert.equal(fs.existsSync(fixture.operationDir), true);
});

test("cleanup preserves evidence while a migrated non-cooperative candidate remains", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, {
    candidate: { migrateMainCgroup: true, processMode: "ignore-term", windowMode: "visible-then-hidden" },
  });
  const prepared = prepareOperation(fixture, { startTimeout: 0.4, stopTimeout: 0.35 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_stop_timeout", JSON.stringify(terminal));
  assert.equal(processIdentity(fixture.candidateApp).length, 1);
  const cleanupResult = helperCommand(["cleanup", "--operation-dir", fixture.operationDir]);
  assert.notEqual(cleanupResult.status, 0);
  assert.match(cleanupResult.stderr, /Bound candidate app process is still running/u);
  assert.equal(fs.existsSync(fixture.operationDir), true);
});

test("cleanup ignores a later replacement app after the exact verified candidate exits", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const prepared = prepareOperation(fixture);
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  assert.equal((await waitTerminal(fixture)).phase, "candidate_verified");
  fs.writeFileSync(path.join(fixture.candidateApp, "release"), "release\n");
  await waitFor(() => processIdentity(fixture.candidateApp).length === 0, "verified candidate did not exit");
  await stopUnit(prepared.units.candidate, null);

  const replacementUnit = `codex-handover-${fixture.operationId}-manual.service`;
  fixture.units.push(replacementUnit);
  startAppUnit(replacementUnit, fixture.oldApp);
  await waitFor(() => processIdentity(fixture.oldApp).length === 1, "later replacement app did not start");
  const replacement = processIdentity(fixture.oldApp)[0];

  const cleanupResult = helperCommand(["cleanup", "--operation-dir", fixture.operationDir]);
  assert.equal(cleanupResult.status, 0, cleanupResult.stderr);
  assert.equal(fs.existsSync(fixture.operationDir), false);
  assert.deepEqual(processIdentity(fixture.oldApp), [replacement]);
});

test("candidate never launches while the exact old start wrapper is running after-exit hooks", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { old: { holdLauncherAfterExit: true } });
  const prepared = prepareOperation(fixture, { stopTimeout: 0.4 });
  const request = JSON.parse(fs.readFileSync(path.join(fixture.operationDir, "request.json"), "utf8"));
  assert.equal(request.old_launcher_identity.launcher_script, path.join(fixture.oldApp, "start.sh"));
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "original_stop_timeout", JSON.stringify(terminal));
  assert.equal(unitProperties(prepared.units.candidate).LoadState, "not-found");
  assert.equal(unitProperties(fixture.oldUnit).ActiveState, "active");
});

for (const [label, candidateOptions] of [
  ["alive without a window", { windowMode: "empty" }],
  ["with a visible shell but no desktop context", { windowMode: "visible-no-context" }],
  ["with an ambiguous duplicate window", { windowMode: "duplicate" }],
  ["with an invalid verifier payload", { windowMode: "invalid-json" }],
  ["with a failing verifier backend", { windowMode: "error" }],
  ["window then exits", { processMode: "exit-after", windowMode: "visible" }],
  ["window then hides", { windowMode: "visible-then-hidden" }],
]) {
  test(`candidate ${label} during probation rolls back`, { skip: !hasSystemdHarness }, async (t) => {
    const fixture = await createFixture(t, { candidate: candidateOptions });
    const prepared = prepareOperation(fixture, { startTimeout: 0.8, probation: 0.35 });
    startSupervisor(prepared);
    const ready = await waitPhase(fixture, "ready");
    assert.equal(commitOperation(fixture, ready.generation).status, 0);
    const terminal = await waitTerminal(fixture);
    assert.equal(terminal.phase, "rollback_verified", JSON.stringify(terminal));
    assert.equal(processIdentity(fixture.candidateApp).length, 0);
    assert.equal(processIdentity(fixture.fallbackApp).length, 1);
  });
}

test("window mismatch state contains only bounded secret-safe identity evidence", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { candidate: { windowMode: "hidden" } });
  const prepared = prepareOperation(fixture, { startTimeout: 0.8, stopTimeout: 0.8 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "rollback_verified", JSON.stringify(terminal));
  assert.match(terminal.reason, /exact_pid_window_count=1/u);
  assert.match(terminal.reason, /"app_id":"codex-desktop\.desktop"/u);
  assert.match(terminal.reason, /"hidden":true/u);
  assert.doesNotMatch(terminal.reason, /title|windowTitle|text/u);
});

for (const [label, fallbackOptions] of [
  ["alive without a window", { windowMode: "empty" }],
  ["window then exits", { processMode: "exit-after", windowMode: "visible" }],
  ["window then hides", { windowMode: "visible-then-hidden" }],
]) {
  test(`fallback ${label} during probation is rollback_failed`, { skip: !hasSystemdHarness }, async (t) => {
    const fixture = await createFixture(t, {
      candidate: { windowMode: "empty" },
      separateFallback: true,
      fallback: fallbackOptions,
    });
    const prepared = prepareOperation(fixture, { startTimeout: 0.45, probation: 0.3 });
    startSupervisor(prepared);
    const ready = await waitPhase(fixture, "ready");
    assert.equal(commitOperation(fixture, ready.generation).status, 0);
    const terminal = await waitTerminal(fixture);
    assert.equal(terminal.phase, "rollback_failed", JSON.stringify(terminal));
  });
}

test("manual installed-app relaunch wins and only the owned candidate stops", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { candidate: { windowMode: "empty" } });
  const prepared = prepareOperation(fixture, { startTimeout: 1.2, probation: 0.25 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  await waitPhase(fixture, "candidate_verifying");
  const manualUnit = `codex-handover-${fixture.operationId}-manual.service`;
  fixture.units.push(manualUnit);
  fs.rmSync(path.join(fixture.oldApp, "release"), { force: true });
  startAppUnit(manualUnit, fixture.oldApp);
  await waitFor(() => processIdentity(fixture.oldApp).length === 1, "manual fallback did not appear");
  const manualIdentity = processIdentity(fixture.oldApp)[0];
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "rollback_verified", JSON.stringify(terminal));
  assert.deepEqual(processIdentity(fixture.oldApp), [manualIdentity]);
  assert.equal(processIdentity(fixture.candidateApp).length, 0);
});

for (const [label, targetPhase, options, expectedPhase] of [
  ["after COMMIT", "stopping_original", { old: { processMode: "ignore-term" } }, "candidate_verified"],
  ["after original exit", "launching_candidate", { candidate: { startDelayMs: 250 } }, "candidate_verified"],
  ["during candidate verification", "candidate_verifying", { candidate: { windowMode: "empty" } }, "rollback_verified"],
  ["before fallback verification", "fallback_verifying", {
    candidate: { windowMode: "empty" },
    separateFallback: true,
    fallback: { windowMode: "empty" },
  }, "rollback_failed"],
]) {
  test(`supervisor restart ${label} resumes from durable state`, { skip: !hasSystemdHarness }, async (t) => {
    const fixture = await createFixture(t, options);
    const prepared = prepareOperation(fixture, { startTimeout: 1.2, stopTimeout: 0.7 });
    startSupervisor(prepared);
    const ready = await waitPhase(fixture, "ready");
    assert.equal(commitOperation(fixture, ready.generation).status, 0);
    await waitPhase(fixture, targetPhase);
    const before = unitProperties(prepared.units.supervisor);
    const killed = run("systemctl", ["--user", "kill", "--kill-whom=main", "--signal=KILL", prepared.units.supervisor]);
    assert.equal(killed.status, 0, killed.stderr);
    await waitFor(() => {
      const after = unitProperties(prepared.units.supervisor);
      return Number(after.NRestarts ?? 0) > Number(before.NRestarts ?? 0) &&
        after.MainPID !== "0" && after.MainPID !== before.MainPID;
    }, `supervisor did not restart after ${label}`);
    if (label === "after COMMIT") fs.writeFileSync(path.join(fixture.oldApp, "release"), "release\n");
    const terminal = await waitTerminal(fixture, 10000);
    assert.equal(terminal.phase, expectedPhase, JSON.stringify(terminal));
  });
}

test("an installed restart reuses one install path and restarts the running app", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const prepared = prepareOperation(fixture, { mode: "installed-restart" });
  const request = JSON.parse(fs.readFileSync(path.join(prepared.operation_dir, "request.json"), "utf8"));
  assert.equal(request.mode, "installed-restart");
  assert.equal(request.apps.old, request.apps.candidate);
  assert.equal(request.apps.candidate, request.apps.fallback);
  assert.deepEqual(request.window_identity, { app_id: "codex-desktop.desktop", wm_class: "codex-desktop" });
  assert.equal(request.apparmor_profile, "codex-desktop");
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
  assert.equal(terminal.mode, "installed-restart");
  const running = processIdentity(fixture.oldApp);
  assert.equal(running.length, 1);
  assert.notEqual(running[0].pid, request.old_identity.pid);
});

test("an installed restart refuses any second install path", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const result = helperCommand([
    "prepare", "--state-root", fixture.stateRoot, "--operation-id", fixture.operationId,
    "--mode", "installed-restart",
    "--old-app", fixture.oldApp, "--candidate-app", fixture.candidateApp, "--fallback-app", fixture.oldApp,
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /one exact install path/u);
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});

test("a generated handover still refuses a candidate that equals the installed app", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const result = helperCommand([
    "prepare", "--state-root", fixture.stateRoot, "--operation-id", fixture.operationId,
    "--old-app", fixture.oldApp, "--candidate-app", fixture.oldApp, "--fallback-app", fixture.oldApp,
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must differ from old and fallback/u);
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});

test("the window identity comes from the app id and the profile from the running confinement", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, {
    oldAppName: "rosterloom",
    old: { launchedAppId: "rosterloom" },
  });
  const prepared = prepareOperation(fixture);
  const request = JSON.parse(fs.readFileSync(path.join(prepared.operation_dir, "request.json"), "utf8"));
  assert.deepEqual(request.window_identity, { app_id: "rosterloom.desktop", wm_class: "rosterloom" });
  // The dummy app runs confined by the profile the harness launches it with,
  // so the profile follows the confinement and not the app id.
  assert.equal(request.apparmor_profile, "codex-desktop");
  assert.equal(request.mode, "generated");
});

test("the generated identity does not depend on the candidate directory name", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { candidateAppName: "rosterloom-next" });
  const prepared = prepareOperation(fixture);
  const request = JSON.parse(fs.readFileSync(path.join(prepared.operation_dir, "request.json"), "utf8"));
  assert.equal(path.basename(fixture.candidateApp), "rosterloom-next");
  assert.deepEqual(request.window_identity, { app_id: "codex-desktop.desktop", wm_class: "codex-desktop" });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
});

test("a requested window identity that is not the installed app is refused", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const result = helperCommand([
    "prepare", "--state-root", fixture.stateRoot, "--operation-id", fixture.operationId,
    "--old-app", fixture.oldApp, "--candidate-app", fixture.candidateApp, "--fallback-app", fixture.fallbackApp,
    "--window-wm-class", "rosterloom",
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the installed app identity/u);
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});

test("a Rosterloom install restarts under its own exact window identity", { skip: !hasSystemdHarness }, async (t) => {
  const rosterloomIdentity = { app_id: "rosterloom.desktop", wm_class: "rosterloom" };
  const fixture = await createFixture(t, {
    oldAppName: "rosterloom",
    old: { launchedAppId: "rosterloom", windowIdentity: rosterloomIdentity },
  });
  const prepared = prepareOperation(fixture, { mode: "installed-restart", apparmorProfile: "codex-desktop" });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
});

test("a window identity that does not match the installed app fails closed", { skip: !hasSystemdHarness }, async (t) => {
  const otherIdentity = { app_id: "codex-desktop.desktop", wm_class: "codex-desktop" };
  const fixture = await createFixture(t, {
    oldAppName: "rosterloom",
    old: { launchedAppId: "rosterloom", windowIdentity: otherIdentity },
  });
  const prepared = prepareOperation(fixture, { mode: "installed-restart", apparmorProfile: "codex-desktop" });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "rollback_failed", JSON.stringify(terminal));
  assert.match(terminal.reason, /visible rosterloom window/u);
});

test("a profiled installed candidate carries one loopback endpoint in its launch argv", { skip: !hasSystemdHarness }, async (t) => {
  const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-runtime-handover-config-"));
  t.after(() => fs.rmSync(configHome, { recursive: true, force: true }));
  const fixture = await createFixture(t);
  const prepared = prepareOperation(fixture, {
    mode: "installed-restart",
    cpuProfilePort: 9222,
    environment: { XDG_CONFIG_HOME: configHome },
  });
  const request = JSON.parse(fs.readFileSync(path.join(prepared.operation_dir, "request.json"), "utf8"));
  // The immutable request pins the exact validated launch argv.
  assert.deepEqual(request.cpu_profile, {
    port: 9222,
    args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222"],
  });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "candidate_verified", JSON.stringify(terminal));
  assert.equal(terminal.cpu_profile_enabled, true);
  assert.equal(terminal.cpu_profile_port, 9222);
  const launches = fs.readFileSync(path.join(fixture.oldApp, "argv.log"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("launch:"));
  assert.ok(launches.length >= 2, launches.join(" | "));
  const profiled = launches.filter((line) => line.includes("--remote-debugging-port=9222"));
  assert.equal(profiled.length, 1, launches.join(" | "));
  assert.equal(profiled[0].includes("--remote-debugging-address=127.0.0.1"), true, profiled[0]);
  // No persistent configuration may exist for the app under test, whichever
  // app id it uses.
  const persistentFlags = [];
  const collectFlags = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) collectFlags(full);
      else if (entry.name === "electron-flags.conf") persistentFlags.push(full);
    }
  };
  collectFlags(configHome);
  assert.deepEqual(persistentFlags, []);
});

test("the fallback launch never carries the profiling endpoint", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { old: { windowMode: "empty" } });
  const prepared = prepareOperation(fixture, { mode: "installed-restart", cpuProfilePort: 9222 });
  startSupervisor(prepared);
  const ready = await waitPhase(fixture, "ready");
  assert.equal(commitOperation(fixture, ready.generation).status, 0);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "rollback_failed", JSON.stringify(terminal));
  // Every launch writes one marked record, so the fallback launch is visible
  // even though it carries no arguments at all.
  const launches = fs.readFileSync(path.join(fixture.oldApp, "argv.log"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("launch:"));
  assert.ok(launches.length >= 3, launches.join(" | "));
  // The durable state proves that the fallback launch was really attempted.
  assert.equal(typeof terminal.fallback_deadline_ms, "number", JSON.stringify(terminal));
  const profiled = launches.filter((line) => line.includes("--remote-debugging-port=9222"));
  assert.equal(profiled.length, 1, launches.join(" | "));
  const fallbackLaunch = launches[launches.length - 1];
  assert.notEqual(fallbackLaunch, profiled[0], "the fallback must be a later launch than the profiled candidate");
  assert.equal(fallbackLaunch.includes("--remote-debugging-port=9222"), false, fallbackLaunch);
  assert.equal(fallbackLaunch.includes("--remote-debugging-address=127.0.0.1"), false, fallbackLaunch);
});

test("a confinement profile that cannot be loaded is refused before the app is stopped", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const result = helperCommand([
    "prepare", "--state-root", fixture.stateRoot, "--operation-id", fixture.operationId,
    "--old-app", fixture.oldApp, "--candidate-app", fixture.candidateApp, "--fallback-app", fixture.fallbackApp,
    "--apparmor-profile", "definitely-missing-handover-profile",
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not be loaded/u);
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});

test("a requested window app id is refused when the running app names no desktop entry", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t, { old: { launchedDesktop: null } });
  const result = helperCommand([
    "prepare", "--state-root", fixture.stateRoot, "--operation-id", fixture.operationId,
    "--old-app", fixture.oldApp, "--candidate-app", fixture.candidateApp, "--fallback-app", fixture.fallbackApp,
    "--window-app-id", "other.desktop",
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not match the installed app identity/u);
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});

test("a schema one request is rejected with durable evidence and no signal", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  const prepared = prepareOperation(fixture);
  const requestPath = path.join(prepared.operation_dir, "request.json");
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  request.schema_version = 1;
  fs.writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { mode: 0o600 });
  const original = processIdentity(fixture.oldApp)[0];
  startSupervisor(prepared);
  const terminal = await waitTerminal(fixture);
  assert.equal(terminal.phase, "rejected", JSON.stringify(terminal));
  // The schema version is the only thing that changed, so the refusal is a
  // version refusal: the state records the version of the controller that
  // refused it, and the request still carries the older one.  The wording of
  // the reason is not the contract.
  assert.equal(request.schema_version, 1);
  assert.notEqual(terminal.schema_version, request.schema_version);
  // The refusal is durable and names the immutable request.
  assert.equal(terminal.terminal, true);
  assert.equal(typeof terminal.reason, "string");
  assert.match(terminal.reason, /request/iu, JSON.stringify(terminal));
  // A refused request must never have signalled the app.
  assert.deepEqual(processIdentity(fixture.oldApp), [original]);
});

function assertFixtureOnly(fixture) {
  // A shell level check must never be able to reach an installed app or the
  // supervisor of a real install, even if the controller regresses.
  for (const app of [fixture.oldApp, fixture.candidateApp, fixture.fallbackApp]) {
    assert.ok(app.startsWith(`${fixture.root}${path.sep}`), `not a fixture path: ${app}`);
    assert.equal(app.startsWith("/opt/"), false, `installed path in a test: ${app}`);
  }
}

test("the production controller refuses an installed restart that is not prepare only", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  assertFixtureOnly(fixture);
  const stateHome = path.join(fixture.root, "controller-state");
  const result = run("bash", [
    "scripts/run-generated-runtime-handover.sh",
    "--mode", "installed-restart",
    "--installed-app", fixture.oldApp,
  ], { env: { ...process.env, XDG_STATE_HOME: stateHome } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires --prepare-only/u);
  // The refusal happens before any prepare or systemd side effect.
  assert.equal(fs.existsSync(stateHome), false);
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});

test("the production controller prepares an installed restart without committing it", { skip: !hasSystemdHarness }, async (t) => {
  const fixture = await createFixture(t);
  assertFixtureOnly(fixture);
  const stateHome = path.join(fixture.root, "controller-state");
  const result = run("bash", [
    "scripts/run-generated-runtime-handover.sh",
    "--mode", "installed-restart",
    "--installed-app", fixture.oldApp,
    "--prepare-only",
    "--commit-timeout", "3",
  ], { env: { ...process.env, XDG_STATE_HOME: stateHome } });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.committed, false);
  assert.equal(output.status, "prepared-uncommitted");
  assert.equal(output.mode, "installed-restart");
  assert.ok(output.operation_dir.startsWith(`${stateHome}${path.sep}`), output.operation_dir);
  assert.equal(typeof output.generation, "string");
  assert.equal(typeof output.commit_deadline_ms, "number");
  fixture.operationDir = output.operation_dir;
  fixture.units.push(output.supervisor_unit);
  // No commit was written, and the supervisor expires safely on its own.
  assert.equal(fs.existsSync(path.join(output.operation_dir, "commit.json")), false);
  const terminal = await waitTerminal(fixture, 20000);
  assert.equal(terminal.phase, "expired", JSON.stringify(terminal));
  assert.equal(processIdentity(fixture.oldApp).length, 1);
});
