"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
// Identify as the signed Desktop this repository pins.
const { version: desktopVersion } = require("../../nix/upstream-linux-packages.json");

function sandbox(root, binary, args) {
  return ["--unshare-net", "--die-with-parent", "--ro-bind", "/", "/",
    "--dev", "/dev", "--proc", "/proc", "--bind", root, root, "--chdir", root,
    "--clearenv", "--setenv", "HOME", root, "--setenv", "CODEX_HOME", root,
    "--setenv", "PATH", "/usr/bin:/bin", binary, ...args];
}

function run(root, binary, args) {
  const result = spawnSync("/usr/bin/bwrap", sandbox(root, binary, args), {
    encoding: "utf8", timeout: 30000, maxBuffer: 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function startupConfig(root, binary, expectedVersion, invalidConfig = false) {
  const result = spawnSync("/usr/bin/bwrap", sandbox(root, binary, ["app-server", "--print-startup-config",
    "--startup-client-info", JSON.stringify({ name: "codex_desktop", title: "Codex Desktop", version: desktopVersion })]), {
    encoding: "utf8", timeout: 30000, maxBuffer: 1024 * 1024,
  });
  assert.ifError(result.error);
  const output = JSON.parse(result.stdout.trim());
  if (invalidConfig) {
    assert.notEqual(result.status, 0, "Invalid startup configuration must fail closed");
    assert.equal(typeof output.error.code, "number");
    assert.equal(typeof output.error.message, "string");
    assert.equal(output.configRequirements, undefined);
  } else {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(output.appServerVersion, expectedVersion);
    assert.ok(output.configRequirements);
    assert.ok(Object.hasOwn(output.configRequirements, "requirements"));
    assert.equal(output.error, undefined);
  }
  return output;
}

async function startup(root, binary, initialize) {
  const launchArgs = [
    "-c", "features.code_mode_host=true", "app-server", "--stdio",
    "--remote-control", "--analytics-default-enabled", "-c", "features.secret_auth_storage=true",
  ];
  const child = spawn("/usr/bin/bwrap", ["--info-fd", "3", ...sandbox(root, binary, launchArgs)],
    { stdio: ["pipe", "pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1, stderr = "", infoText = "", payloadPid, payloadStart;
  child.stdio[3].on("data", data => {
    infoText += data;
    try {
      payloadPid = JSON.parse(infoText)["child-pid"];
      const stat = fs.readFileSync(`/proc/${payloadPid}/stat`, "utf8");
      payloadStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    } catch { /* JSON may arrive in fragments; signaling still requires identity. */ }
  });
  const signalPayload = signal => {
    assert.ok(Number.isSafeInteger(payloadPid) && payloadPid > 1, "Sandbox payload identity missing");
    assert.equal(fs.realpathSync(`/proc/${payloadPid}/exe`), fs.realpathSync(binary));
    const stat = fs.readFileSync(`/proc/${payloadPid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    assert.ok(payloadStart, "Sandbox payload start identity missing");
    assert.equal(start, payloadStart, "Sandbox payload PID was reused");
    process.kill(payloadPid, signal);
  };
  child.stderr.on("data", data => { stderr = (stderr + data).slice(-8000); });
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const frame = JSON.parse(line), request = pending.get(frame.id);
      if (request) { pending.delete(frame.id); request.resolve(frame); }
    } catch (error) {
      for (const request of pending.values()) request.reject(error);
    }
  });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      for (const request of pending.values()) request.reject(new Error(`App-server exited: ${code}/${signal}`));
      resolve({ code, signal });
    });
  });
  const request = async (method, params) => {
    const id = nextId++;
    let timer;
    try {
      const response = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15000);
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
      assert.equal(response.id, id);
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response.result;
    } finally { clearTimeout(timer); pending.delete(id); }
  };
  try {
    assert.equal(typeof (await request("initialize", initialize)).userAgent, "string");
    child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    assert.ok((await request("config/read", { includeLayers: false })).config);
    assert.equal((await request("account/read", { refreshToken: false })).account, null);
    assert.deepEqual((await request("thread/list", { limit: 1, archived: false })).data, []);
  } finally {
    child.stdin.end();
    if (child.exitCode == null && child.signalCode == null) signalPayload("SIGINT");
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; signalPayload("SIGKILL"); }, 5000);
    try {
      const result = await exited;
      assert.equal(timedOut, false, `App-server shutdown timed out; ${stderr}`);
      assert.ok(result.code === 0 || result.code === 130 || result.signal === "SIGINT",
        `Unclean app-server shutdown: ${result.code}/${result.signal}; ${stderr}`);
    } finally { clearTimeout(timer); lines.close(); }
  }
}

async function checkLaunch(binary, markPhase) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cli-launch-"));
  const clientInfo = { name: "codex_desktop", title: "Codex Desktop", version: desktopVersion };
  try {
    markPhase("version");
    const version = /^codex-cli (\S+)$/.exec(run(root, binary, ["--version"]));
    assert.ok(version, "The candidate did not report a Codex CLI version");

    markPhase("startup arguments");
    for (const flag of ["--startup-oauth", "--startup-sign-out"]) {
      const help = run(root, binary, ["app-server", flag, "--help"]);
      assert.ok(help.includes(flag), "A Desktop startup option is unavailable");
    }

    markPhase("organization configuration startup");
    startupConfig(root, binary, version[1]);
    const config = path.join(root, "config.toml");
    fs.writeFileSync(config, "invalid = [");
    startupConfig(root, binary, version[1], true);
    fs.unlinkSync(config);

    markPhase("Desktop stdio launch and account RPC");
    await startup(root, binary, { clientInfo, capabilities: { experimentalApi: true } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = { desktopVersion, run, startupConfig, startup };

if (require.main === module) {
  let phase = "candidate input";
  const [binary] = process.argv.slice(2);
  if (process.argv.length !== 3 || !path.isAbsolute(binary)) {
    process.stderr.write("Usage: node native-launch-check.cjs ABSOLUTE_CODEX_CLI_PATH\n");
    process.exitCode = 2;
  } else {
    checkLaunch(binary, value => { phase = value; }).then(() => {
      process.stdout.write("Composed CLI startup settings, stdio launch and read-only account RPC passed\n");
    }).catch(error => {
      process.stderr.write(`Composed CLI launch check failed during ${phase} (${error.name})\n`);
      process.exitCode = 1;
    });
  }
}
