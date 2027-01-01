// Test-only preload (`node --import`) for the CLI's argument-boundary tests.
// The real terminal and audit gates still run; only the host facts they read
// are synthetic. It refuses any command that names real build inputs.
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const scenario = process.env.BUILD_TERMINAL_FIXTURE;
if (process.argv[2] !== 'init' || process.argv.filter(arg => arg === '/unused-build-input').length !== 7 ||
    !['ready', 'outdated-audit'].includes(scenario)) throw Error('TEST_FIXTURE_ONLY');

const auditor = '/usr/local/libexec/rosterloom-build-process-audit.mjs';
const auditorPaths = new Set([auditor, '/usr/local/libexec', '/usr/local', '/usr']);
const self = `/proc/${process.pid}/`, desktop = '/proc/999999999/';
const { readFileSync, readlinkSync, lstatSync } = fs;

fs.readFileSync = (file, ...args) => {
  if (file === self + 'status') return 'NoNewPrivs:\t0\n';
  if (file === self + 'stat') return `${process.pid} (node) S 999999999 0 0 7 0`;
  if (file === desktop + 'stat') return '999999999 (ChatGPT) S 1 0 0 0 0';
  if (file === auditor) return scenario === 'ready' ?
    readFileSync(new URL('./build-process-audit.mjs', import.meta.url)) : Buffer.from('older helper');
  return readFileSync(file, ...args);
};
fs.readlinkSync = (file, ...args) => file === desktop + 'exe' ? '/opt/rosterloom/ChatGPT' : readlinkSync(file, ...args);
fs.lstatSync = (file, ...args) => auditorPaths.has(file) ?
  { uid: 0, mode: 0o755, isFile: () => file === auditor, isDirectory: () => file !== auditor } : lstatSync(file, ...args);
childProcess.spawnSync = (command, args) => {
  if (command !== '/usr/bin/sudo' || args.join(' ') !== '-n -- ' + auditor) throw Error('TEST_FIXTURE_ONLY');
  return { status: 0, signal: null, stdout: 'clear\n' };
};
syncBuiltinESMExports();
