// Improve settlement for the known Pi adapter layouts without changing the
// installed file. Other system adapter layouts run as supplied by the vendor;
// they are not rejected merely because their source has changed.
export function preparePiAcpSource(source) {
  if (typeof source !== 'string') throw TypeError('Pi adapter source must be text');
  const pendingTurnDeclarations = [
    '    this.pendingTurn = { resolve: t.resolve, reject: t.reject };',
    '    this.pendingTurn = { title: t.title, resolve: t.resolve, reject: t.reject };',
  ].filter(declaration => source.includes(declaration));
  if (pendingTurnDeclarations.length > 1) return source;
  return replaceExactly(source, pendingTurnDeclarations.length === 1
    ? sessionStopReplacements(pendingTurnDeclarations[0]) : turnStopReplacements());
}

// Every marker must occur exactly once. A partial match is an unknown layout,
// and so is a source that was already prepared.
function replaceExactly(source, replacements) {
  if (replacements.some(([before]) => source.split(before).length !== 2)) return source;
  for (const [before, after] of replacements) source = source.replace(before, () => after);
  return source;
}

const toolResultReplacements = [
    ['      title: bashCommand(params.args) ?? params.toolName,\n      kind: "execute",',
      '      title: bashCommand(params.args) ?? params.toolName,\n      rawInput: params.args,\n      kind: "execute",'],
    ['  return typeof exitCode === "number" ? exitCode : isError ? 1 : 0;',
      '  return Number.isSafeInteger(exitCode) ? exitCode : null;'],
];

// Adapters whose session settles with one inferred stop reason.
function sessionStopReplacements(pendingTurn) {
  return [
    ...toolResultReplacements,
    ['  lastEmit = Promise.resolve();',
      '  lastEmit = Promise.resolve();\n  nativeReplyText = "";\n  nativeAgentStop = "error";'],
    ['    const reason = this.cancelRequested ? "cancelled" : "end_turn";',
      '    const reason = this.cancelRequested ? "cancelled" : this.nativeAgentStop;'],
    [pendingTurn,
      '    this.nativeReplyText = "";\n    this.nativeAgentStop = "error";\n' + pendingTurn],
    ['      case "message_update": {',
      `      case "message_start": {
        if (ev.message?.role === "assistant") {
          this.nativeReplyText = "";
          this.nativeAgentStop = "error";
        }
        break;
      }
      case "message_end": {
        if (ev.message?.role !== "assistant") break;
        const text = Array.isArray(ev.message.content) ? ev.message.content
          .filter(part => part?.type === "text" && typeof part.text === "string")
          .map(part => part.text).join("") : "";
        if (Buffer.byteLength(text) > 16 * 1024 * 1024 || !text.startsWith(this.nativeReplyText)) {
          this.nativeAgentStop = "error";
          break;
        }
        const tail = text.slice(this.nativeReplyText.length);
        if (tail) this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
        this.nativeReplyText = text;
        this.nativeAgentStop = ev.message.stopReason === "length" ? "max_tokens"
          : ev.message.stopReason === "toolUse" || ev.message.stopReason === "stop" && text.length > 0 ? "end_turn" : "error";
        break;
      }
      case "message_update": {`],
    ['        if (ame?.type === "text_delta" && typeof ame.delta === "string") {',
      `        if (ame?.type === "text_delta" && typeof ame.delta === "string") {
          if (Buffer.byteLength(this.nativeReplyText) + Buffer.byteLength(ame.delta) > 16 * 1024 * 1024) {
            this.nativeAgentStop = "error";
            break;
          }
          this.nativeReplyText += ame.delta;`],
    ['    const stopReason = result === "error" ? session.wasCancelRequested() ? "cancelled" : "end_turn" : result;',
      '    if (result === "error" && !session.wasCancelRequested()) throw RequestError3.internalError({}, "PI_NATIVE_AGENT_ERROR");\n    const stopReason = result === "error" ? "cancelled" : result;'],
  ];
}

// pi-acp 0.0.36 records the stop reason on each turn and forwards provider
// error text. A turn completes only after a final assistant reply proves it.
function turnStopReplacements() {
  return [
    ...toolResultReplacements,
    ['  lastEmit = Promise.resolve();',
      '  lastEmit = Promise.resolve();\n  nativeReplyText = "";\n  nativeReplyBytes = 0;\n  nativeReplySplit = false;'],
    [`    const turn = {
      modelStarted: false,
      title: t.title,
      resolve: t.resolve,
      reject: t.reject,
      completionReason: "end_turn"
    };`,
    `    this.nativeReplyText = "";
    this.nativeReplyBytes = 0;
    this.nativeReplySplit = false;
    const turn = {
      modelStarted: false,
      title: t.title,
      resolve: t.resolve,
      reject: t.reject,
      completionReason: "error"
    };`],
    [`      case "message_start": {
        this.messageHasThinking = false;
        this.answerShown = false;`,
    `      case "message_start": {
        this.messageHasThinking = false;
        this.answerShown = false;
        if (ev.message?.role === "assistant") {
          this.nativeReplyText = "";
          this.nativeReplyBytes = 0;
          this.nativeReplySplit = false;
          if (this.pendingTurn && !this.pendingTurn.piSettled) this.pendingTurn.completionReason = "error";
        }`],
    [`        if (!this.pendingTurn || this.pendingTurn.piSettled || !message || typeof message !== "object" || !("role" in message) || message.role !== "assistant")
          break;`,
    // The adapter's own guard comes first: without an unsettled turn, final text
    // is late and must not be shown.
    `        if (!this.pendingTurn || this.pendingTurn.piSettled || !message || typeof message !== "object" || !("role" in message) || message.role !== "assistant")
          break;
        let nativeStop = "error";
        const nativeText = Array.isArray(message.content) ? message.content
          .filter(part => part?.type === "text" && typeof part.text === "string")
          .map(part => part.text).join("") : "";
        if (Buffer.byteLength(nativeText) <= 16 * 1024 * 1024 && nativeText.startsWith(this.nativeReplyText)) {
          const tail = nativeText.slice(this.nativeReplyText.length);
          if (tail) this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
          this.nativeReplyText = nativeText;
          nativeStop = message.stopReason === "length" ? "max_tokens"
            : message.stopReason === "toolUse" || message.stopReason === "stop" && nativeText.length > 0 ? "end_turn" : "error";
        }`],
    ['        this.pendingTurn.completionReason = reason === "length" ? "max_tokens" : "end_turn";',
      '        this.pendingTurn.completionReason = nativeStop;'],
    ['        if (ame?.type === "text_delta" && typeof ame.delta === "string") {',
      `        if (ame?.type === "text_delta" && typeof ame.delta === "string") {
          // Halves of one character count 3 bytes each apart, but 4 together.
          const nativeBytes = this.nativeReplyBytes + Buffer.byteLength(ame.delta)
            - (this.nativeReplySplit && /^[\\udc00-\\udfff]/.test(ame.delta) ? 2 : 0);
          if (nativeBytes > 16 * 1024 * 1024) break;
          this.nativeReplyBytes = nativeBytes;
          if (ame.delta) this.nativeReplySplit = (ame.delta.charCodeAt(ame.delta.length - 1) & 0xfc00) === 0xd800;
          this.nativeReplyText += ame.delta;`],
    // A command handled by an extension never starts the model, so it has no reply.
    ['    const reason = this.cancelRequested ? "cancelled" : turn.completionReason;',
      `    if (!this.cancelRequested && !handled && turn.completionReason === "error") {
      this.settleTurns(new Error("PI_NATIVE_AGENT_ERROR"));
      return;
    }
    const reason = this.cancelRequested ? "cancelled" : handled ? "end_turn" : turn.completionReason;`],
    // Keep the sign-in error code, but forward no provider error text.
    [`    return {
      stopReason: await session.prompt(commandText(message), images, promptToSessionTitle(params.prompt) ?? void 0)
    };`,
    `    try {
      return {
        stopReason: await session.prompt(commandText(message), images, promptToSessionTitle(params.prompt) ?? void 0)
      };
    } catch (error) {
      if (error?.code === -32000) throw RequestError4.authRequired({}, "PI_AUTH_REQUIRED");
      throw RequestError4.internalError({}, "PI_NATIVE_AGENT_ERROR");
    }`],
  ];
}
