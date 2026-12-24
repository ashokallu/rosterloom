import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedAudit } from './build-cleanup.mjs';

const desktop = new Set(['/opt/rosterloom/ChatGPT', '/opt/codex-desktop/ChatGPT']);

function processInfo(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  let exe;
  try { exe = fs.readlinkSync(`/proc/${pid}/exe`); }
  catch { /* sudo and runuser may hide their own executable */ }
  return { exe, parent: Number(fields[1]), tty: Number(fields[4]) };
}

// A controlling terminal survives output redirection. A standalone PTY or
// inherited environment variable alone does not identify a Workbench shell.
export function checkLineage(pid, info, status) {
  if (!/^NoNewPrivs:\s*0$/m.test(status)) return false;
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    const { exe, parent, tty } = info(pid);
    if (desktop.has(exe)) return depth > 0;
    if (!tty) return false;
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

export function requireBuildTerminal() {
  if (!checkLineage(process.pid, processInfo, fs.readFileSync('/proc/self/status', 'utf8')))
    throw Error('BUILD_INTEGRATED_TERMINAL_REQUIRED');
  probeAudit(os.homedir(), installedAudit);
}
