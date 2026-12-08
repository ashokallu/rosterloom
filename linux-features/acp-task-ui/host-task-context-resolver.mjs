// Host-only task-to-checkout resolution. This is deliberately not an ACP or
// renderer route: its caller must provide authenticated call identity from a
// first-party host seam, never from request parameters or a renderer header.

import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function validIdentity(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function validCwd(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 &&
    path.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

async function boundedGit(cwd, args) {
  const { stdout } = await execFileAsync("/usr/bin/git", ["-C", cwd, "rev-parse", ...args], {
    timeout: 5_000,
    maxBuffer: 4096,
    windowsHide: true,
    env: {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
    },
  });
  return stdout.replace(/\n$/, "");
}

function taskFromResult(result, expectedId) {
  const thread = result?.thread;
  if (thread?.id !== expectedId || !validCwd(thread.cwd)) {
    throw new Error("local task identity or checkout is unavailable");
  }
  return thread;
}

export async function identifyCheckout(root) {
  const gitPath = await boundedGit(root, ["--absolute-git-dir"]);
  if (!validCwd(gitPath)) throw new Error("local Git directory is unavailable");
  const gitDir = await realpath(gitPath);
  const identities = await Promise.all([root, gitDir].map(async (directory) => {
    const info = await lstat(directory, { bigint: true });
    if (!info.isDirectory()) throw new Error("local checkout directory changed");
    return `${info.dev}:${info.ino}`;
  }));
  return JSON.stringify([root, gitDir, ...identities]);
}

function callFromHost(call) {
  if (call?.sourceHostId !== "local" ||
      !validIdentity(call.parentTaskId, TASK_ID) ||
      !validIdentity(call.sourceCallId, CALL_ID)) {
    throw new Error("authenticated local source call is unavailable");
  }
  return call;
}

// getAuthenticatedCall must be a host-owned zero-argument callback. Taking it
// from a request, or creating one from renderer values, defeats this boundary.
export function createHostTaskContextResolver({ getAuthenticatedCall, readLocalThread,
  canonicalize = realpath, git = boundedGit, identify = identifyCheckout } = {}) {
  if (typeof getAuthenticatedCall !== "function" ||
      typeof readLocalThread !== "function") {
    throw new Error("authenticated task resolver dependencies are unavailable");
  }
  return async function resolveTaskCheckout(claim) {
    const call = callFromHost(await getAuthenticatedCall());
    if (claim === null || typeof claim !== "object" || Array.isArray(claim) ||
        Object.keys(claim).sort().join(",") !==
          "parentTaskId,sourceCallId,sourceHostId" ||
        claim.parentTaskId !== call.parentTaskId ||
        claim.sourceCallId !== call.sourceCallId ||
        claim.sourceHostId !== call.sourceHostId) {
      throw new Error("requested task does not match authenticated source call");
    }

    // This is the Electron main process's existing local app-server connection.
    // Its first-party readThread result is the sole source of task cwd.
    const first = taskFromResult(await readLocalThread(call.parentTaskId,
      { includeTurns: false }), call.parentTaskId);
    const cwd = await canonicalize(first.cwd);
    if (!validCwd(cwd)) throw new Error("canonical local task checkout is unavailable");
    const reportedRoot = await git(cwd, ["--show-toplevel"]);
    if (!validCwd(reportedRoot)) throw new Error("local Git checkout is unavailable");
    const checkoutRoot = await canonicalize(reportedRoot);
    if (!validCwd(checkoutRoot) ||
        !(cwd === checkoutRoot || cwd.startsWith(checkoutRoot + path.sep))) {
      throw new Error("task cwd is outside its canonical Git checkout");
    }
    const head = await git(checkoutRoot, ["--verify", "HEAD^{commit}"]);
    if (!HEAD.test(head)) throw new Error("local Git HEAD is unavailable");
    const checkoutIdentity = await identify(checkoutRoot);

    // Reject task relocation or HEAD movement during resolution. Consumers
    // must still recheck HEAD at their own effect boundary.
    const second = taskFromResult(await readLocalThread(call.parentTaskId,
      { includeTurns: false }), call.parentTaskId);
    const finalCwd = await canonicalize(second.cwd);
    const finalHead = await git(checkoutRoot, ["--verify", "HEAD^{commit}"]);
    const finalIdentity = await identify(checkoutRoot);
    const finalCall = callFromHost(await getAuthenticatedCall());
    if (finalCwd !== cwd || finalHead !== head || finalIdentity !== checkoutIdentity ||
        finalCall.parentTaskId !== call.parentTaskId ||
        finalCall.sourceCallId !== call.sourceCallId) {
      throw new Error("authenticated task checkout changed during resolution");
    }
    return Object.freeze({ parentTaskId: call.parentTaskId,
      sourceHostId: "local", sourceCallId: call.sourceCallId,
      cwd, checkoutRoot, checkoutIdentity, head });
  };
}
