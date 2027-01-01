#!/usr/bin/node
// Standalone read-only checker. The installed copy must never import checkout code.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const gone = error => error.code === 'ENOENT' || error.code === 'ESRCH';
const denied = error => error.code === 'EACCES' || error.code === 'EPERM';

// Every path a visible process holds open, maps, runs from or names.
export function processUse(target, procRoot = '/proc') {
  let incomplete = false;
  let busy = false;
  const pids = fs.readdirSync(procRoot).filter(name => /^\d+$/.test(name));
  if (procRoot === '/proc') {
    // hidepid can omit processes rather than returning a permission error.
    // Real proc always exposes init in a complete view.
    incomplete = !pids.includes('1');
    if (process.getuid() !== 0) {
      try {
        const mount = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(line => {
          const [left, right] = line.split(' - ');
          return left.split(' ')[4] === '/proc' && right?.startsWith('proc ');
        });
        incomplete ||= !mount || /(?:[ ,])hidepid=(?!0(?:[ ,]|$)|off(?:[ ,]|$))/.test(mount);
      } catch (error) {
        if (!denied(error) && !gone(error)) throw error;
        incomplete = true;
      }
    }
  }
  function record(value) {
    const file = value.replace(/ \(deleted\)$/, '');
    if (file === target || file.startsWith(target + path.sep)) busy = true;
  }
  for (const pid of pids) {
    const base = path.join(procRoot, pid);
    let blocked = false;
    const attempt = read => {
      try { return read(); }
      catch (error) {
        if (denied(error)) blocked = true; else if (!gone(error)) throw error;
        return null;
      }
    };
    const link = file => { const value = attempt(() => fs.readlinkSync(file)); if (value) record(value); };
    for (const name of ['cwd', 'exe', 'root']) link(path.join(base, name));
    for (const fd of attempt(() => fs.readdirSync(path.join(base, 'fd'))) ?? []) link(path.join(base, 'fd', fd));
    for (const line of (attempt(() => fs.readFileSync(path.join(base, 'maps'), 'utf8')) ?? '').split('\n')) {
      const start = line.indexOf('/');
      if (start !== -1) record(line.slice(start));
    }
    for (const arg of (attempt(() => fs.readFileSync(path.join(base, 'cmdline'), 'utf8')) ?? '').split('\0')) {
      if (!arg) continue;
      record(arg);
      if (arg.includes('=')) record(arg.slice(arg.indexOf('=') + 1));
    }
    if (blocked) {
      try { fs.statSync(base); incomplete = true; }
      catch (error) { if (!gone(error)) throw error; }
    }
  }
  let sockets = '';
  try { sockets = fs.readFileSync(path.join(procRoot, 'net/unix'), 'utf8'); }
  catch (error) { if (denied(error)) incomplete = true; else if (!gone(error)) throw error; }
  for (const line of sockets.split('\n')) {
    const start = line.indexOf('/');
    if (start !== -1) record(line.slice(start));
  }
  return busy ? 'in-use' : incomplete ? 'incomplete-process-audit' : 'clear';
}

// Never accept a proc root, options, or code from the caller. Only report a
// verdict for the caller's own build outputs or versioned runtime directories.
// Never accept an arbitrary install root or inspect credentials.
export function runtimeAuditPath(target) {
  return /^\/home\/[^/]+\/\.local\/(?:lib\/qwen-code-\d+\.\d+\.\d+(?:\.[A-Za-z0-9]{8})?|share\/opencode-cli\/\d+\.\d+\.\d+\.[A-Za-z0-9]{8}|share\/antigravity-acp\/\d+\.\d+\.\d+)$/.test(target);
}

export function auditRequest(target, uid) {
  const cliDeps = target.endsWith('/target/structured-user-decisions-cli/release/deps');
  if (!Number.isSafeInteger(uid) || uid <= 0 || !path.isAbsolute(target) ||
      !(cliDeps || runtimeAuditPath(target) ||
        /(?:\/(?:codex-app|deb-root)-build-[0-9a-f]{8}-[^/]+|\/(?:codex-desktop-dev|codex-builds)\/.+\/(?:t\/[^/]+|work\/verify))$/.test(target)) ||
      fs.realpathSync(target) !== target || fs.lstatSync(target).uid !== uid ||
      cliDeps && !fs.lstatSync(target).isDirectory())
    throw Error('invalid-target');
  return processUse(target);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.getuid() !== 0 || process.argv.length !== 2) throw Error();
    const input = Buffer.alloc(4097);
    const size = fs.readSync(0, input, 0, input.length, null);
    if (size > 4096) throw Error();
    const target = JSON.parse(input.toString('utf8', 0, size));
    console.log(auditRequest(target, Number(process.env.SUDO_UID)));
  } catch {
    process.exitCode = 1;
  }
}
