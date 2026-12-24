import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedAudit } from './build-cleanup.mjs';

const desktop = new Set(['/opt/rosterloom/ChatGPT', '/opt/codex-desktop/ChatGPT']);
const unreadableProcess = error => ['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code);

function processInfo(pid) {
  let stat;
  try { stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (error) { if (unreadableProcess(error)) return null; throw error; }
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const parent = Number(fields[1]), tty = Number(fields[4]);
  if (!Number.isSafeInteger(parent) || parent < 0 || !Number.isSafeInteger(tty)) return null;
  let exe;
  try { exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ''); }
  catch { /* sudo and runuser may hide their own executable */ }
  return { exe, parent, tty };
}

// A controlling terminal survives output redirection. A standalone PTY or
// inherited environment variable alone does not identify a Workbench shell.
export function checkLineage(pid, info, status) {
  if (!/^NoNewPrivs:\s*0$/m.test(status)) return false;
  const terminals = new Set();
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    const ancestor = info(pid);
    if (!ancestor) return false;
    const { exe, parent, tty } = ancestor;
    if (desktop.has(exe)) return depth > 0 && !terminals.has(tty);
    if (depth === 0 && !tty) return false;
    if (tty) terminals.add(tty);
    pid = parent;
  }
  return false;
}

export function probeAudit(root, audit) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(root), 'codex-app-build-00000000-'));
  try {
    const result = audit(dir);
    if (result !== 'clear') throw Error('BUILD_AUDIT_REQUIRED:' + result);
  } finally {
    fs.rmdirSync(dir);
  }
}

function requireBuildLineage(pid) {
  let status = '';
  try { if (pid > 1) status = fs.readFileSync(`/proc/${pid}/status`, 'utf8'); }
  catch (error) { if (!unreadableProcess(error)) throw error; }
  if (!checkLineage(pid, processInfo, status)) throw Error('BUILD_INTEGRATED_TERMINAL_REQUIRED');
}

// The launcher creates a new session for the worker. Its attached parent is
// the guard process that admitted the command from the Workbench terminal.
export function requireGuardedBuildLineage(launcherPid) {
  requireBuildLineage(processInfo(launcherPid)?.parent);
}

export function requireBuildTerminal() {
  requireBuildLineage(process.pid);
  probeAudit(os.userInfo().homedir, installedAudit);
}
