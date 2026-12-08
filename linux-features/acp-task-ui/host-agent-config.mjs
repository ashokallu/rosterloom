import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

export const ACP_AGENT_KINDS = Object.freeze(['agy', 'claude-code', 'codex-acp', 'deepseek',
  'grok-build', 'mcode', 'mimo', 'muse', 'opencode', 'pi', 'qwen-code', 'vibe']);
const states = new Set(['enabled', 'disabled', 'paused']);
const empty = () => Object.fromEntries(ACP_AGENT_KINDS.map(kind => [kind, 'disabled']));
const available = () => Object.fromEntries(ACP_AGENT_KINDS.map(kind => [kind, 'enabled']));

export function parseAgentConfig(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw Error('ACP agent config is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1 ||
      Object.keys(value).some(key => !['schemaVersion', 'agents'].includes(key)) ||
      !value.agents || typeof value.agents !== 'object' || Array.isArray(value.agents))
    throw Error('ACP agent config is invalid');
  const result = empty();
  for (const [kind, state] of Object.entries(value.agents)) {
    if (kind === 'cursor' && states.has(state)) continue; // Retired entry in an existing owner config.
    if (!ACP_AGENT_KINDS.includes(kind) || !states.has(state)) throw Error('ACP agent config contains an unknown agent or state');
    result[kind] = state;
  }
  return Object.freeze(result);
}

// agents.json lives in config/, or at the top level in earlier councils. A new
// file follows an existing config/ directory. Two copies are an error.
export async function resolveAgentConfigPath(directory) {
  const entry = file => lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  const flat = path.join(directory, 'agents.json'), folder = path.join(directory, 'config');
  const info = await entry(folder);
  if (!info) return flat;
  if (!info.isDirectory()) throw Error('ACP council config directory is not exact');
  const organized = path.join(folder, 'agents.json');
  if (!await entry(flat)) return organized;
  if (await entry(organized)) throw Error('ACP council has both agents.json and config/agents.json; keep only one');
  return flat;
}

export async function readProjectAgentSettings(projectRoot, { requireFile = false } = {}) {
  if (projectRoot == null) return { agentStates: Object.freeze(available()), councilPresent: false };
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || path.normalize(projectRoot) !== projectRoot ||
      await realpath(projectRoot) !== projectRoot) throw Error('ACP agent config needs the exact project checkout');
  const dir = path.join(projectRoot, '.codex-council');
  let councilPresent = false;
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(dir) !== dir) throw Error('ACP council directory is not exact');
    councilPresent = true;
    const file = await open(await resolveAgentConfigPath(dir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 16384) throw Error('ACP agent config is not a bounded file');
      const bytes = Buffer.alloc(16385);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const after = await file.stat();
      if (bytesRead > 16384 || after.size !== bytesRead || after.mtimeMs !== info.mtimeMs ||
          after.ino !== info.ino || after.dev !== info.dev) throw Error('ACP agent config changed while reading');
      return { agentStates: parseAgentConfig(bytes.subarray(0, bytesRead).toString('utf8')), councilPresent };
    } finally { await file.close(); }
  } catch (error) {
    // Project council configuration is optional. An existing agents.json is
    // still authoritative, including its disabled, paused and omitted entries.
    if (error.code === 'ENOENT') {
      if (requireFile) throw Error('ACP project agents.json is required for this operation');
      return { agentStates: Object.freeze(available()), councilPresent };
    }
    throw error;
  }
}

export async function readProjectAgentConfig(projectRoot, options) {
  return (await readProjectAgentSettings(projectRoot, options)).agentStates;
}
