// Project identity comes from the owner-facing composer, never model tool args.
import { lstat, realpath, readFile } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import os from "node:os";
import path from "node:path";
import { projectFolderReadOnlyMountArgs } from "./host-project-folder-launch.mjs";

function projectPath(value, { allowAmbient = false } = {}) {
  if (typeof value !== "string" || value.length > 4096 || !path.isAbsolute(value) ||
      /[\0\r\n]/.test(value) || path.normalize(value) !== value ||
      (!allowAmbient && ["/", "/home", "/tmp", "/var", "/usr", "/etc", os.homedir()].includes(value))) {
    throw new Error("ACP project must be an exact checkout directory, not an ambient filesystem root");
  }
  return value;
}

export async function validateProjectRoot(value) {
  const assigned = assignedWorkspaceLaunch.getStore()?.binding ?? null;
  if (value == null) {
    if (assigned) throw new Error("assigned workspace target changed");
    return null;
  }
  if (assigned && assigned.path !== value) throw new Error("assigned workspace target changed");
  const root = projectPath(value, { allowAmbient: assigned !== null });
  const info = await lstat(root, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root)
    throw new Error("ACP project must be a canonical directory without symlink aliases");
  if (assigned && (String(info.dev) !== assigned.identity.dev || String(info.ino) !== assigned.identity.ino))
    throw new Error("assigned workspace identity changed before sandbox launch");
  return root;
}

// Scope the exact owner grant to this launch, including asynchronous adapter
// startup. Parallel launches may select different folders without sharing a
// process-global current folder.
const assignedWorkspaceLaunch = new AsyncLocalStorage();
// Project-subfolder launch scope. Parallel to the assigned store: the
// grant project stays the exact owner selection while the sandbox mount
// and attestation use only the verified subfolder. Parent .git, linked
// auxiliary metadata, and siblings are never mounted.
const projectFolderLaunch = new AsyncLocalStorage();

function assertProjectFolderTarget(scope, targetPath) {
  if (targetPath !== scope.targetPath) throw new Error("project folder target changed");
  const { binding } = scope;
  for (const [directory, identity] of [[scope.projectRoot, binding.rootIdentity], [targetPath, binding.identity]]) {
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory() || realpathSync(directory) !== directory ||
        String(info.dev) !== identity?.dev || String(info.ino) !== identity?.ino)
      throw new Error("project folder directory changed before sandbox launch");
  }
}

export function withProjectFolderReadOnlyWorkspace({ projectRoot, targetPath, binding } = {}, action) {
  if (typeof action !== "function") throw new Error("project folder launch action is required");
  if (typeof projectRoot !== "string" || typeof targetPath !== "string" ||
      !path.isAbsolute(projectRoot) || !path.isAbsolute(targetPath) ||
      path.normalize(projectRoot) !== projectRoot || path.normalize(targetPath) !== targetPath ||
      !targetPath.startsWith(projectRoot + path.sep) || targetPath === projectRoot) {
    throw new Error("project folder launch scope is invalid");
  }
  if (binding === null || typeof binding !== "object" || binding.projectRoot !== projectRoot) {
    throw new Error("project folder launch binding is invalid");
  }
  return projectFolderLaunch.run({ projectRoot, targetPath, binding, readable: true }, action);
}

export function withProjectFolderWritableWorkspace({ projectRoot, targetPath, binding } = {}, action) {
  if (typeof action !== "function") throw new Error("project folder launch action is required");
  if (typeof projectRoot !== "string" || typeof targetPath !== "string" ||
      !path.isAbsolute(projectRoot) || !path.isAbsolute(targetPath) ||
      path.normalize(projectRoot) !== projectRoot || path.normalize(targetPath) !== targetPath ||
      !targetPath.startsWith(projectRoot + path.sep) || targetPath === projectRoot) {
    throw new Error("project folder launch scope is invalid");
  }
  if (binding === null || typeof binding !== "object" || binding.projectRoot !== projectRoot) {
    throw new Error("project folder launch binding is invalid");
  }
  return projectFolderLaunch.run({ projectRoot, targetPath, binding, readable: false }, action);
}
export function withAssignedReadOnlyWorkspace(binding, mountArgs, action) {
  if (binding?.access !== "read-only" || typeof binding.path !== "string" ||
      typeof binding.identity?.dev !== "string" || typeof binding.identity?.ino !== "string" ||
      typeof mountArgs !== "function" || typeof action !== "function")
    throw new Error("assigned read-only workspace binding is invalid");
  return assignedWorkspaceLaunch.run({ binding, mountArgs }, action);
}

export function withAssignedWritableWorkspace(binding, action) {
  if (binding?.access !== "read-write" || typeof binding.path !== "string" ||
      typeof binding.identity?.dev !== "string" || typeof binding.identity?.ino !== "string" ||
      typeof action !== "function") throw new Error("assigned writable workspace binding is invalid");
  return assignedWorkspaceLaunch.run({ binding, mountArgs: null }, action);
}

// Some launchers construct their own bubblewrap argument list. Give them a
// launch-bound provider so they recheck the grant when constructing it.
export function assignedReadOnlyMountProvider(projectRoot) {
  const scope = projectFolderLaunch.getStore();
  if (scope) {
    if (!scope.readable || scope.targetPath !== projectRoot) throw new Error("project folder target changed");
    return () => {
      assertProjectFolderTarget(scope, projectRoot);
      return projectFolderReadOnlyMountArgs(scope);
    };
  }
  const assigned = assignedWorkspaceLaunch.getStore();
  if (!assigned) return null;
  if (assigned.binding.access !== "read-only" || assigned.binding.path !== projectRoot)
    throw new Error("assigned workspace target changed");
  return () => assigned.mountArgs(assigned.binding);
}

export function assertAssignedWorkspaceIdentity(projectRoot, info) {
  const assigned = assignedWorkspaceLaunch.getStore()?.binding;
  if (assigned && (assigned.path !== projectRoot || String(info?.dev) !== assigned.identity.dev ||
      String(info?.ino) !== assigned.identity.ino))
    throw new Error("assigned workspace identity changed before sandbox launch");
}

export function projectReadOnlyMount(projectRoot) {
  if (projectRoot == null) {
    if (assignedWorkspaceLaunch.getStore() || projectFolderLaunch.getStore())
      throw new Error("assigned workspace target changed");
    return [];
  }
  const assignedMount = assignedReadOnlyMountProvider(projectRoot);
  if (assignedMount) return assignedMount();
  const root = projectPath(projectRoot);
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(root) !== root)
    throw new Error("ACP project directory changed before sandbox launch");
  return ["--ro-bind", root, "/workspace"];
}

const CHECKOUT_HEAD = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const CHECKOUT_RESERVED = ['/workspace', '/proc', '/dev', '/usr', '/bin', '/lib', '/lib64',
  '/etc', '/opt', '/sandbox-home', '/bridge', '/agy-bridge', '/config', '/data',
  '/state', '/cache', '/run', '/sys'];
const checkoutContained = (root, value) => value === root || value.startsWith(root + path.sep);
const safeCheckoutPath = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) &&
  path.normalize(value) === value && !/[\0\r\n]/.test(value) && value !== '/';

// A linked worktree's .git file names its original absolute gitdir. Project
// the common metadata at that path as an additional read-only mount.
export function currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof }) {
  const proof = checkoutWriterProof;
  const folderScope = projectFolderLaunch.getStore() ?? null;
  if (folderScope !== null) {
    // Writable subfolder: only a plain directory may be written. A Git
    // layout would need parent metadata, which must never be mounted.
    // Delegates to the plain proof path with the subfolder as both
    // target and root; any Git proof refuses closed.
    if (target !== folderScope.targetPath || proof?.checkoutPath !== folderScope.targetPath ||
        !(proof && proof.gitDirectory === null && proof.gitCommonDirectory === null && proof.headCommit === null)) {
      throw Error('CURRENT_CHECKOUT_TARGET_INVALID');
    }
    if (folderScope.readable) throw Error('CURRENT_CHECKOUT_TARGET_INVALID');
    assertProjectFolderTarget(folderScope, projectRoot);
    if (!safeCheckoutPath(target) ||
        !/^[0-9]+:[0-9]+$/.test(proof.rootIdentity ?? '') || proof.gitEntryIdentity !== null ||
        proof.gitEntrySha256 !== null || proof.gitCommonIdentity !== null || proof.gitDirectoryIdentity !== null ||
        proof.linkedWorktree !== false) throw Error('CURRENT_CHECKOUT_TARGET_INVALID');
    return ['--bind', folderScope.targetPath, '/workspace'];
  }
  // A plain-directory proof carries no Git layout: bind the folder read-write and nothing else.
  if (proof && proof.gitDirectory === null && proof.gitCommonDirectory === null && proof.headCommit === null) {
    if (target !== projectRoot || target !== proof.checkoutPath || !safeCheckoutPath(target) ||
        !/^[0-9]+:[0-9]+$/.test(proof.rootIdentity ?? '') || proof.gitEntryIdentity !== null ||
        proof.gitEntrySha256 !== null || proof.gitCommonIdentity !== null || proof.gitDirectoryIdentity !== null ||
        proof.linkedWorktree !== false) throw Error('CURRENT_CHECKOUT_TARGET_INVALID');
    return ['--bind', target, '/workspace'];
  }
  if (!proof || target !== projectRoot || target !== proof.checkoutPath || !safeCheckoutPath(target) ||
      !CHECKOUT_HEAD.test(proof.headCommit ?? '') || !/^[0-9]+:[0-9]+$/.test(proof.rootIdentity ?? '') ||
      !/^[0-9]+:[0-9]+$/.test(proof.gitEntryIdentity ?? '') ||
      !/^[0-9]+:[0-9]+$/.test(proof.gitDirectoryIdentity ?? '') ||
      !/^[0-9]+:[0-9]+$/.test(proof.gitCommonIdentity ?? '') ||
      (proof.linkedWorktree ? !/^[a-f0-9]{64}$/.test(proof.gitEntrySha256 ?? '') : proof.gitEntrySha256 !== null) ||
      typeof proof.linkedWorktree !== 'boolean' || !safeCheckoutPath(proof.gitCommonDirectory) ||
      !safeCheckoutPath(proof.gitDirectory)) throw Error('CURRENT_CHECKOUT_TARGET_INVALID');
  const args = ['--bind', target, '/workspace', '--ro-bind', path.join(target, '.git'), '/workspace/.git'];
  if (proof.linkedWorktree) {
    const common = proof.gitCommonDirectory;
    if (!checkoutContained(path.join(common, 'worktrees'), proof.gitDirectory) ||
        checkoutContained(target, common) || checkoutContained(common, target) ||
        CHECKOUT_RESERVED.some(reserved => checkoutContained(reserved, common) || checkoutContained(common, reserved)))
      throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
    const parents = [];
    for (let value = path.dirname(common); value !== '/'; value = path.dirname(value)) parents.push(value);
    for (const parent of parents.reverse()) args.push('--dir', parent);
    args.push('--ro-bind', common, common);
  } else if (proof.gitDirectory !== path.join(target, '.git') || proof.gitCommonDirectory !== proof.gitDirectory) {
    throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
  }
  return args;
}

export async function verifyCurrentCheckoutForLaunch(options) {
  if (options?.targetMode !== 'current-branch') return;
  if (typeof options.verifyCurrentCheckout !== 'function' ||
      JSON.stringify(await options.verifyCurrentCheckout()) !== JSON.stringify(options.checkoutWriterProof))
    throw Error('CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
  currentCheckoutMountArgs(options);
}

// The verifier belongs to this send, not the session that opened the checkout.
export async function assertCurrentCheckoutPrompt(expected, verifyCurrentCheckout) {
  if (!expected || typeof verifyCurrentCheckout !== 'function' ||
      JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(expected))
    throw Object.assign(new Error('CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED'), {
      code: 'CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED',
      failure: { refusal: 'current-checkout-changed' },
    });
}

// Bubblewrap may keep its supervisor outside the payload mount namespace.
// Inspect only the live descendant tree of the transport we own, with process
// birth identities checked again after reading the candidate mount table.
async function processIdentity(pid) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), born: fields[19] };
}
async function ownedProcesses(pid) {
  const queue = [{ pid, chain: [] }], result = [];
  while (queue.length && result.length < 128) {
    const item = queue.shift();
    try {
      const identity = await processIdentity(item.pid);
      if (item.chain.length && identity.parent !== item.chain.at(-1).pid) continue;
      const chain = [...item.chain, { pid: item.pid, ...identity }];
      result.push({ pid: item.pid, chain });
      if (chain.length < 8) {
        const children = await readFile(`/proc/${item.pid}/task/${item.pid}/children`, "utf8");
        for (const child of children.trim().split(/\s+/).filter(Boolean))
          queue.push({ pid: Number(child), chain });
      }
    } catch (error) { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; }
  }
  return result;
}
export async function attestProjectMount(pid, projectRoot, { writable = false, currentCheckout = null, projectView = null } = {}) {
  const assigned = assignedWorkspaceLaunch.getStore()?.binding ?? null;
  const folderScope = projectFolderLaunch.getStore() ?? null;
  if (projectRoot == null) {
    if (assigned) throw new Error("assigned workspace target changed");
    if (folderScope !== null) throw new Error("project folder target changed");
    return;
  }
  if (folderScope !== null) {
    if (writable === folderScope.readable) throw new Error("project folder target changed");
    if (projectView !== null) {
      // A filtered read-only view is mounted instead of the folder itself. The
      // view must be built from exactly the granted folder, whose live identity
      // is re-proved here, and the mount is attested against the view root.
      const granted = folderScope.binding?.identity;
      const grantedIdentity = typeof granted === "string" ? granted : `${granted?.dev}:${granted?.ino}`;
      const viewSource = projectView.sourceIdentity;
      if (writable || projectView.root !== projectRoot || projectView.projectRoot !== folderScope.targetPath ||
          viewSource == null || `${viewSource.dev}:${viewSource.ino}` !== grantedIdentity)
        throw new Error("project folder target changed");
      assertProjectFolderTarget(folderScope, folderScope.targetPath);
    } else assertProjectFolderTarget(folderScope, projectRoot);
    if (writable && currentCheckout !== null && currentCheckout.checkoutPath !== folderScope.targetPath)
      throw new Error("project folder target changed");
    if (!writable && currentCheckout !== null && projectView === null)
      throw new Error("project folder target changed");
  } else if (assigned) {
    if ((assigned.access === "read-write") !== writable ||
        projectView === null && assigned.path !== projectRoot ||
        projectView !== null && (writable || projectView.root !== projectRoot || projectView.projectRoot !== assigned.path))
      throw new Error("assigned workspace target changed");
    projectPath(projectRoot, { allowAmbient: true });
    if (await realpath(projectRoot) !== projectRoot) throw new Error("assigned workspace target changed");
  } else await validateProjectRoot(projectRoot);
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("ACP project mount has no live process identity");
  const sourceRoot = folderScope !== null && projectView === null ? folderScope.targetPath : projectRoot;
  const source = await lstat(sourceRoot, { bigint: true });
  if (assigned && projectView === null) assertAssignedWorkspaceIdentity(projectRoot, source);
  if (assigned && projectView !== null) {
    assertAssignedWorkspaceIdentity(assigned.path, projectView.sourceIdentity);
    assertAssignedWorkspaceIdentity(assigned.path, await lstat(assigned.path, { bigint: true }));
  }
  const leader = await processIdentity(pid);
  for (let attempt = 0; attempt < 40; attempt++) {
    for (const candidate of await ownedProcesses(pid)) {
      if (candidate.chain[0].born !== leader.born) throw new Error("ACP transport process identity changed");
      try {
        const mounted = await lstat(`/proc/${candidate.pid}/root/workspace`, { bigint: true });
        const table = await readFile(`/proc/${candidate.pid}/mountinfo`, "utf8");
        const mounts = table.trim().split("\n").map((line) => line.split(" "));
        const workspace = mounts.filter((fields) => fields[4] === "/workspace");
        if (source.dev !== mounted.dev || source.ino !== mounted.ino || workspace.length !== 1) continue;
        if (!mounts.filter(fields => fields[4] === "/workspace" || fields[4].startsWith("/workspace/"))
          .every(fields => fields[5].split(",").includes(writable && fields[4] === "/workspace" ? "rw" : "ro"))) continue;
        if (assigned?.kind === "git-worktree") {
          const common = assigned.git.gitCommonDirectory;
          const mountedCommon = await lstat(`/proc/${candidate.pid}/root${common}`, { bigint: true });
          const mountedGitDir = await lstat(`/proc/${candidate.pid}/root${assigned.git.gitDirectory}`, { bigint: true });
          const commonMount = mounts.filter(fields => fields[4].replace(/\\([0-7]{3})/g,
            (_match, octal) => String.fromCharCode(parseInt(octal, 8))) === common);
          if (commonMount.length !== 1 || !commonMount[0][5].split(',').includes('ro') ||
              String(mountedCommon.dev) !== assigned.git.gitCommonIdentity.dev ||
              String(mountedCommon.ino) !== assigned.git.gitCommonIdentity.ino ||
              String(mountedGitDir.dev) !== assigned.git.gitDirectoryIdentity.dev ||
              String(mountedGitDir.ino) !== assigned.git.gitDirectoryIdentity.ino) continue;
        }
        if (writable && currentCheckout && currentCheckout.gitDirectory === null) {
          // Plain directory: the sandbox must not expose any Git metadata mount.
          if (mounts.some(fields => fields[4] === "/workspace/.git" || fields[4].startsWith("/workspace/.git/"))) continue;
          const expectedCheckout = folderScope !== null ? folderScope.targetPath : projectRoot;
          if (currentCheckout.checkoutPath !== expectedCheckout || currentCheckout.rootIdentity !== `${source.dev}:${source.ino}`) continue;
        } else if (writable) {
          const metadata = mounts.filter(fields => fields[4] === "/workspace/.git");
          const expectedGit = await lstat(path.join(projectRoot, ".git"));
          const mountedGit = await lstat(`/proc/${candidate.pid}/root/workspace/.git`);
          const linked = currentCheckout?.linkedWorktree === true;
          if (metadata.length !== 1 || !(expectedGit.isDirectory() || linked && expectedGit.isFile()) || expectedGit.isSymbolicLink() ||
              expectedGit.dev !== mountedGit.dev || expectedGit.ino !== mountedGit.ino) continue;
          if (currentCheckout && (currentCheckout.checkoutPath !== projectRoot ||
              currentCheckout.rootIdentity !== `${source.dev}:${source.ino}` ||
              currentCheckout.gitEntryIdentity !== `${expectedGit.dev}:${expectedGit.ino}`)) continue;
          if (linked) {
            const common = currentCheckout.gitCommonDirectory;
            const commonMounts = mounts.filter(fields => fields[4].replace(/\\([0-7]{3})/g,
              (_match, octal) => String.fromCharCode(parseInt(octal, 8))) === common);
            const expectedCommon = await lstat(common);
            const mountedCommon = await lstat(`/proc/${candidate.pid}/root${common}`);
            const expectedGitDir = await lstat(currentCheckout.gitDirectory);
            const mountedGitDir = await lstat(`/proc/${candidate.pid}/root${currentCheckout.gitDirectory}`);
            if (commonMounts.length !== 1 || !commonMounts[0][5].split(',').includes('ro') ||
                !expectedCommon.isDirectory() || expectedCommon.isSymbolicLink() ||
                `${expectedCommon.dev}:${expectedCommon.ino}` !== currentCheckout.gitCommonIdentity ||
                `${expectedGitDir.dev}:${expectedGitDir.ino}` !== currentCheckout.gitDirectoryIdentity ||
                expectedCommon.dev !== mountedCommon.dev || expectedCommon.ino !== mountedCommon.ino ||
                expectedGitDir.dev !== mountedGitDir.dev || expectedGitDir.ino !== mountedGitDir.ino) continue;
          }
        }
        let stable = true;
        for (const process of candidate.chain) {
          const current = await processIdentity(process.pid);
          if (current.born !== process.born || current.parent !== process.parent) stable = false;
        }
        if (stable) return;
      } catch (error) { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("ACP project mount did not prove the exact checkout and read-only submounts");
}

export function projectBootstrap(projectRoot, agentKind, targetMode = "read-only", accessMode = null, { outputFolder = false } = {}) {
  if (projectRoot == null) return "";
  const context = accessMode === "trusted-full-host" && targetMode === "isolated-worktree"
    ? "The selected target is a host-owned isolated project copy; follow repository instructions and the assigned write scope."
    : accessMode === "trusted-full-host"
    ? `Project checkout: ${JSON.stringify(projectRoot)}. Follow repository instructions and the assigned scope.`
    : targetMode === "isolated-worktree"
    ? "Host-owned isolated copy at /workspace; follow repository instructions and the assigned write scope."
    : targetMode === "current-branch"
    ? "Current checkout at /workspace; follow repository instructions, stay within the assigned scope, and preserve unrelated changes."
    : "Project checkout at /workspace (read-only); follow repository instructions.";
  return [
    "Host-bound project context:",
    context,
    ...(outputFolder ? ["A separate owner-selected output folder is writable at /agent-output; place requested deliverables there."] : []),
    ...(agentKind === "qwen-code" ? ["Find the project shell, web search and host diagnostics with tool_search: codex-project-tools."] : []),
    "Task:",
    "",
  ].join("\n");
}
