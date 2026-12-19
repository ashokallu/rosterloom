"use strict";

const TERMINAL_INPUT_MAX_BYTES = 64 * 1024;
const TERMINAL_HOST_MARKER = "codexLinuxMultiTerminalHost";
const TERMINAL_LIST_METHOD = "codexLinuxListTerminalSessions";
const TERMINAL_BINDING_METHOD = "codexLinuxGetTerminalBinding";
const TERMINAL_WRITE_METHOD = "codexLinuxWriteTerminalInput";
const IDENT = "[A-Za-z_$][\\w$]*";

function terminalInputBytes(data, maxBytes) {
  return typeof data === "string" && data.length > 0 &&
    data.length <= maxBytes && data.isWellFormed()
    ? new TextEncoder().encode(data).length
    : 0;
}

// The host already knows when it has attached an exact PTY. A renderer can
// miss the edge-triggered event during subscription without losing ownership.
// Query the host state directly and invalidate staged bindings on reattach.
function patchTerminalHost(source) {
  // 26.1201 flushes pending output before forwarding a renderer write. The
  // optional prefix keeps that call intact; the RPC methods are inserted after it.
  const rpc = [...source.matchAll(new RegExp(
    `write\\((${IDENT}),(${IDENT})\\)\\{(?:this\\.flushOutput\\(\\),)?this\\.terminalManager\\.write\\(this\\.origin,\\1,\\2\\)\\}`, "g"))];
  const manager = [...source.matchAll(new RegExp(
    `flushInit\\((${IDENT}),${IDENT}=!1\\)\\{` +
    `(?:this\\.codexLinuxTerminalBindings\\.delete\\(\\1\\);)?let ${IDENT}=\\1\\.scrollback\\.read\\(\\);`, "g"))];
  const transfer = [...source.matchAll(new RegExp(
    `this\\.deleteConversationMapping\\(${IDENT}\\.id,String\\(${IDENT}\\),${IDENT}\\),(?:(?<cleared>${IDENT})\\.pendingActions\\.clear\\(\\),)?(?<session>${IDENT})\\.conversationId=${IDENT},` +
    `this\\.sessionsByWindowConversation\\.set\\(`, "g"))].filter(match => match.groups.cleared == null || match.groups.cleared === match.groups.session);
  if (rpc.length !== 1 || manager.length !== 1 || transfer.length !== 1) return null;
  // The native keyboard path destroys local shells on a write error. Match
  // its input-status handler specifically, leaving exit and resize handling alone.
  const keyboardWrite = [...source.matchAll(new RegExp(
    `catch\\((${IDENT})\\)\\{if\\(null==(${IDENT})\\.environmentId\\)throw \\1;` +
    `(${IDENT})=(\\(0,${IDENT}\\.${IDENT}\\)\\(\\1\\))\\}` +
    `(?=this\\.sessions\\.get\\(\\2\\.id\\)===\\2&&\\2\\.backend===${IDENT}&&\\2\\.inputError!==\\3)`, "g"))];
  if (keyboardWrite.length > 1) return null;
  if (source.includes(TERMINAL_HOST_MARKER)) {
    if (!(source.split(TERMINAL_HOST_MARKER).length === 2 &&
      source.split(TERMINAL_LIST_METHOD).length === 4 &&
      source.split(TERMINAL_BINDING_METHOD).length === 6 &&
      source.split(TERMINAL_WRITE_METHOD).length === 4 &&
      source.split("this.codexLinuxTerminalBindings.delete(").length === 3 &&
      source.includes(`this.codexLinuxTerminalBindings.delete(${transfer[0].groups.session}),${transfer[0][0]}`))) return null;
    return preserveKeyboardSession(source);
  }
  if ([TERMINAL_LIST_METHOD, TERMINAL_BINDING_METHOD, TERMINAL_WRITE_METHOD]
    .some(method => source.includes(method))) return null;

  const hostMethods = `
    /*${TERMINAL_HOST_MARKER}*/
    codexLinuxTerminalBindings = new WeakMap();
    ${TERMINAL_LIST_METHOD}(origin, conversationId) {
      if (this.disposed || origin.isDestroyed() || typeof conversationId !== "string") return [];
      return Array.from(this.sessions.values())
        .filter(session => session.owner === origin && session.ownerId === origin.id &&
          session.conversationId === conversationId && !session.controller.signal.aborted)
        .map(session => ({
          terminal_id: session.id, cwd: session.cwd, host_id: session.hostId ?? null,
          attached: this.${TERMINAL_BINDING_METHOD}(origin, conversationId, session.id) !== null,
        }));
    }
    ${TERMINAL_BINDING_METHOD}(origin, conversationId, sessionId) {
      const session = this.sessions.get(sessionId);
      if (this.disposed || !session?.attached || session.controller.signal.aborted ||
          origin.isDestroyed() || session.owner !== origin ||
          session.ownerId !== origin.id || session.conversationId !== conversationId ||
          this.pendingCreates.has(\`\${origin.id}:\${sessionId}\`) ||
          this.actionRestartPromises.has(sessionId)) return null;
      let binding = this.codexLinuxTerminalBindings.get(session);
      if (!binding || binding.backend !== session.backend || binding.owner !== origin ||
          binding.conversationId !== conversationId) {
        binding = { backend: session.backend, owner: origin, conversationId,
          generation: globalThis.crypto.randomUUID() };
        this.codexLinuxTerminalBindings.set(session, binding);
      }
      return binding.generation;
    }
    async ${TERMINAL_WRITE_METHOD}(origin, conversationId, sessionId, generation, data) {
      const bytes = (${terminalInputBytes})(data, ${TERMINAL_INPUT_MAX_BYTES});
      if (typeof generation !== "string" || bytes < 1 || bytes > ${TERMINAL_INPUT_MAX_BYTES} ||
          this.${TERMINAL_BINDING_METHOD}(origin, conversationId, sessionId) !== generation)
        return "rejected";
      const backend = this.sessions.get(sessionId).backend;
      try {
        await backend.write(data);
        return "delivered";
      } catch {
        return "uncertain";
      }
    }`;
  const rpcMethods = `
    ${TERMINAL_LIST_METHOD}(conversationId) {
      return this.terminalManager.${TERMINAL_LIST_METHOD}(this.origin, conversationId);
    }
    ${TERMINAL_BINDING_METHOD}(conversationId, sessionId) {
      return this.terminalManager.${TERMINAL_BINDING_METHOD}(this.origin, conversationId, sessionId);
    }
    ${TERMINAL_WRITE_METHOD}(conversationId, sessionId, generation, data) {
      return this.terminalManager.${TERMINAL_WRITE_METHOD}(this.origin, conversationId, sessionId, generation, data);
    }`;
  return preserveKeyboardSession(source.replace(rpc[0][0], match => match + rpcMethods)
    .replace(transfer[0][0], match => `this.codexLinuxTerminalBindings.delete(${transfer[0].groups.session}),${match}`)
    .replace(manager[0][0], match =>
      hostMethods + match.replace("{let ", `{this.codexLinuxTerminalBindings.delete(${manager[0][1]});let `)));

  function preserveKeyboardSession(patched) {
    if (!keyboardWrite.length) return patched;
    const [match, error, session, inputError, formatError] = keyboardWrite[0];
    // Do not log or replay potentially sensitive input. The existing renderer
    // input-status event tells the user that they may need to type it again.
    return patched.replace(match, `catch(${error}){${inputError}=null==${session}.environmentId?"Terminal input could not be delivered.":${formatError}}`);
  }
}

module.exports = {
  TERMINAL_BINDING_METHOD,
  TERMINAL_LIST_METHOD,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_WRITE_METHOD,
  patchTerminalHost,
  terminalInputBytes,
};
