// Attach the same host-owned, turn-leased MCP brokers to an already admitted
// trusted-host ACP transport. The host process has no sandbox /opt mounts, so
// its clients use the real private socket and the packaged Desktop Node.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isHostAssignment } from './host-assignment-registration.mjs';

export async function attachTrustedHostMcp(transport, {
  featureDir, coreDir, workspaceClaim, projectRoot = null, childId, route, diagnostics = null,
  assertTargetCurrent = null, env = process.env, browserAccess = null,
} = {}) {
  const target = workspaceClaim?.root;
  const targetMode = workspaceClaim?.targetMode;
  if (!transport || typeof target !== 'string' || !path.isAbsolute(target) ||
      !['read-only', 'isolated-worktree', 'current-branch'].includes(targetMode) ||
      typeof childId !== 'string' || !childId || typeof route !== 'string' ||
      typeof featureDir !== 'string' || !path.isAbsolute(featureDir) ||
      typeof coreDir !== 'string' || !path.isAbsolute(coreDir)) {
    throw Error('ACP_HOST_MCP_TARGET_INVALID');
  }
  const configTarget = projectRoot ?? target;
  const { startProjectTools, resolveDesktopProjectToolsNode, validateBrowserAccess } = await import(
    pathToFileURL(path.join(coreDir, 'project-tools.mjs')).href);
  // A malformed or forged owner browser grant is refused here, before a shell,
  // a sandbox or a browser exists.
  const browser = validateBrowserAccess(browserAccess);
  if (typeof configTarget !== 'string' || !path.isAbsolute(configTarget) ||
      fs.realpathSync(configTarget) !== configTarget)
    throw Error('ACP_HOST_MCP_PROJECT_INVALID');
  const client = path.join(featureDir, 'host-owner-mcp-client.mjs');
  const clientInfo = fs.lstatSync(client);
  if (!clientInfo.isFile() || clientInfo.isSymbolicLink() || fs.realpathSync(client) !== client)
    throw Error('ACP_HOST_MCP_CLIENT_INVALID');
  const { beforePromptWriteRefusal } = await import(pathToFileURL(path.join(coreDir, 'core.mjs')).href);
  const node = resolveDesktopProjectToolsNode(coreDir);
  const { resolveProjectBubblewrap } = await import(pathToFileURL(path.join(coreDir, 'opencode-shell-broker.mjs')).href);
  const bwrap = await resolveProjectBubblewrap();
  const writable = targetMode !== 'read-only';
  let gitPlaceholder = null;
  if (writable) {
    // A scoped project folder is a plain directory with no parent or nested
    // .git entry. Protect a real Git entry read-only when present; an absent
    // one is the verified plain-folder mount, checked again by project tools.
    const candidate = path.join(target, '.git');
    let gitInfo = null;
    try { gitInfo = fs.lstatSync(candidate); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    if (gitInfo !== null) {
      if (gitInfo.isSymbolicLink() || !(gitInfo.isFile() || gitInfo.isDirectory()))
        throw Error('ACP_HOST_MCP_GIT_TARGET_INVALID');
      gitPlaceholder = candidate;
    }
  }
  const assertTarget = typeof assertTargetCurrent === 'function' ? assertTargetCurrent : () => {};
  assertTarget();
  const tools = await startProjectTools({
    workspace: target, writable, gitPlaceholder, coreDir, node: node.path,
    expectedNodeSha256: node.sha256, diagnostics, assertTarget, bwrap, browserAccess: browser,
  });
  let ownerMcp = null;
  try {
    const { prepareOwnerMcpFromConfig } = await import(
      pathToFileURL(path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
    ownerMcp = await prepareOwnerMcpFromConfig({
      env, home: typeof env.HOME === 'string' && env.HOME ? env.HOME : os.homedir(),
      childId, route, targetMode, target: configTarget, bwrap,
    });
    const config = Object.freeze({
      name: 'codex-project-tools', command: node.path, args: Object.freeze([client]),
      env: Object.freeze([
        Object.freeze({ name: 'ACP_OWNER_MCP_SOCKET', value: tools.socketPath }),
        Object.freeze({ name: 'ACP_OWNER_MCP_TOKEN', value: tools.token }),
      ]),
    });
    const ownerConfigs = ownerMcp?.hostConfigs(node.path) ?? [];
    let prompt = null, cleanupFailure = null, reapPromise = null;
    const ownerMcpServers = ownerMcp === null ? null : Object.freeze(ownerMcp.servers.map(server => server.name));
    const revoke = async terminate => {
      await Promise.all([tools.revoke(), ...(ownerMcp ? [ownerMcp.revoke({ terminate })] : [])]);
    };
    const overrides = {
      projectToolsEnabled: true,
      get projectToolsDiagnosticsEnabled() { return diagnostics !== null; },
      get projectToolsBrowserEnabled() { return browser !== null; },
      get ownerMcpEnabled() { return ownerMcp !== null; },
      get ownerMcpServers() { return ownerMcpServers; },
      send(frame) {
        if (prompt === null && frame?.method !== 'session/cancel') transport.assertSendReady?.();
        if (['session/new', 'session/load', 'session/resume'].includes(frame?.method)) {
          // Outer host wrappers may have appended the allowlisted
          // assignment entry; anything else is caller injection. Pin the entry
          // shape/command/args/env defense-in-depth: a name-only check would
          // let a caller inject an arbitrary command under the trusted name.
          const incoming = frame.params?.mcpServers;
          const isHostOwnedAssignment = (server) => {
            if (!isHostAssignment(server) || server.name !== 'codex-assignment') return false;
            // Must carry exactly the host-built assignment transport shape.
            const keys = Object.keys(server).sort().join(',');
            if (keys !== 'args,command,env,name' || server.command !== node.path ||
                !Array.isArray(server.args) || server.args.length !== 1 ||
                server.args[0] !== path.join(featureDir, 'host-assignment-mcp-client.mjs') ||
                !Array.isArray(server.env) || server.env.length !== 2) return false;
            const socketEntry = server.env.find(e => e?.name === 'ACP_ASSIGNMENT_MCP_SOCKET');
            const tokenEntry = server.env.find(e => e?.name === 'ACP_ASSIGNMENT_MCP_TOKEN');
            return Boolean(socketEntry && tokenEntry && path.isAbsolute(socketEntry.value) &&
              /^[a-f0-9]{64}$/.test(tokenEntry.value));
          };
          if (!Array.isArray(incoming) || incoming.some(server => !isHostOwnedAssignment(server)))
            throw Error('ACP_TOOLS_UNTRUSTED_MCP');
          // Forward only an exact config minted by the host assignment stack.
          const hostAssignmentServers = incoming.filter(server => server?.name === 'codex-assignment').map(server => ({
            name: server.name,
            command: server.command,
            args: server.args === undefined ? undefined : Object.freeze([...server.args]),
            env: server.env === undefined ? undefined : Object.freeze(server.env.map(e => Object.freeze({ name: e.name, value: e.value }))),
          }));
          const meta = frame.params._meta;
          frame = { ...frame, params: { ...frame.params, mcpServers: [...hostAssignmentServers, config, ...ownerConfigs],
            ...(meta?.claudeCode?.options ? { _meta: { ...meta, claudeCode: { ...meta.claudeCode,
              options: { ...meta.claudeCode.options, allowedTools: [
                'mcp__codex-project-tools__shell', 'mcp__codex-project-tools__web_search',
                ...(diagnostics === null ? [] : ['mcp__codex-project-tools__host_diagnostics']),
                ...(browser === null ? [] : ['mcp__codex-project-tools__browser']),
                ...tools.memoryToolNames.map(name => `mcp__codex-project-tools__${name}`),
                ...(incoming.some(server => server?.name === 'codex-assignment')
                  ? ['mcp__codex-assignment__task_assignment_read', 'mcp__codex-assignment__task_assignment_report'] : []),
                ...(ownerMcp === null ? [] : ownerMcp.servers.map(server => `mcp__${server.name}__*`)),
              ] } } } } : {}) } };
        }
        if (frame?.method === 'session/prompt') {
          // A failure here precedes broker activation and the transport write.
          // Failures from the later send remain uncertain until cleanup.
          if (typeof transport.assertPromptAuthority === 'function') {
            try { transport.assertPromptAuthority(); }
            catch (error) { throw beforePromptWriteRefusal(error); }
          }
          ownerMcp?.activate(frame.params.sessionId);
          try { tools.activate(frame.params.sessionId); }
          catch (error) {
            // A failed tools activation may be rejecting an existing prompt.
            // Retire only the owner lease created by this attempted prompt.
            if (ownerMcp) void ownerMcp.revoke({ terminate: false }).catch(failure => { cleanupFailure = failure; });
            throw error;
          }
          prompt = frame.id;
        } else if (frame?.method === 'session/cancel') {
          void revoke(true).catch(error => { cleanupFailure = error; });
        }
        try { return transport.send(frame); }
        catch (error) {
          void revoke(frame?.method === 'session/cancel').catch(failure => { cleanupFailure = failure; });
          throw error;
        }
      },
      onMessage(handler) {
        transport.onMessage(frame => {
          if (prompt !== null && frame?.id === prompt &&
              (Object.hasOwn(frame, 'result') || Object.hasOwn(frame, 'error'))) {
            prompt = null;
            void revoke(false).then(() => handler(frame), error => {
              cleanupFailure = error; transport.close('project tool cleanup failed');
            });
          } else handler(frame);
        });
      },
      onClose(handler) {
        transport.onClose(detail => {
          void revoke(true).catch(error => { cleanupFailure = error; });
          handler(detail);
        });
      },
      reap(...args) {
        // Do not release the host workspace claim until the independent MCP
        // brokers have retired their work and removed their private sockets.
        if (reapPromise === null) {
          const pending = (async () => {
            transport.close();
            await revoke(true);
            const cleanup = await tools.close();
            const ownerCleanup = ownerMcp === null ? null : await ownerMcp.close();
            if (cleanupFailure || !cleanup.closed || cleanup.workers || cleanup.peers || !cleanup.socketRemoved)
              throw Error('ACP_TOOLS_CLEANUP_UNCONFIRMED');
            if (ownerCleanup !== null && (!ownerCleanup.closed || ownerCleanup.workers || ownerCleanup.peers ||
                !ownerCleanup.socketRemoved)) throw Error('ACP_OWNER_MCP_CLEANUP_UNCONFIRMED');
            return transport.reap(...args);
          })();
          reapPromise = pending;
          pending.then(result => {
            if (result?.status !== 'CONFIRMED_EMPTY' && reapPromise === pending) reapPromise = null;
          }, () => { if (reapPromise === pending) reapPromise = null; });
        }
        return reapPromise;
      },
    };
    return new Proxy(transport, { get(targetObject, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property];
      const value = Reflect.get(targetObject, property, targetObject);
      return typeof value === 'function' ? value.bind(targetObject) : value;
    }, set(targetObject, property, value) {
      if (Object.hasOwn(overrides, property)) { overrides[property] = value; return true; }
      return Reflect.set(targetObject, property, value, targetObject);
    } });
  } catch (error) {
    // Preserve both broker handles across an inconclusive close. A successful
    // promise is only a proof if its receipt also confirms empty resources.
    let toolsClosed = false;
    let ownerClosed = ownerMcp === null && typeof error?.retryCleanup !== 'function';
    let pending = null;
    const retryCleanup = () => {
      if (toolsClosed && ownerClosed) return Promise.resolve(true);
      if (pending) return pending;
      pending = (async () => {
        const cleanup = await Promise.allSettled([
          toolsClosed ? null : Promise.resolve().then(() => tools.close()),
          ownerClosed ? null : Promise.resolve().then(() => ownerMcp ? ownerMcp.close() : error.retryCleanup()),
        ]);
        if (!toolsClosed && cleanup[0].status === 'fulfilled') {
          const receipt = cleanup[0].value;
          toolsClosed = receipt?.closed === true && receipt.workers === 0 && receipt.peers === 0 && receipt.socketRemoved === true;
        }
        if (!ownerClosed && cleanup[1].status === 'fulfilled') {
          const receipt = cleanup[1].value;
          ownerClosed = ownerMcp === null ? receipt === true :
            receipt?.closed === true && receipt.workers === 0 && receipt.peers === 0 && receipt.socketRemoved === true;
        }
        return toolsClosed && ownerClosed;
      })().finally(() => { pending = null; });
      return pending;
    };
    if (!await retryCleanup()) {
      const held = new Error('ACP_HOST_MCP_STARTUP_CLEANUP_UNCONFIRMED', { cause: error });
      held.retryCleanup = retryCleanup;
      throw held;
    }
    throw error;
  }
}
