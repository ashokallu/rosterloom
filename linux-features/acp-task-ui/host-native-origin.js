"use strict";
// Installed admission checks import the ingress reference functions here.
// Keep the patch engine dependency on the source patching path only.
function recordStrategy(group, strategy) {
  return require("../../scripts/patches/strategy-telemetry.js").recordStrategy(group, strategy);
}

const fs = require("node:fs");
const path = require("node:path");
const { createReplayIndex: codexLinuxAcpCreateReplayIndex } = require("./replay-index.js");
const { createAcpNativeMainRelay, createAcpNativeUtilityRelay } = require("./host-native-relay.js");
const MARKER = "codexLinuxAcpCoreIngressV3";
const MCP_MARKER = "codexLinuxAcpMcpIngressV2";

// The decoder retains exact replay tombstones in an unlinked private file,
// keeping memory bounded for a long-lived Desktop connection.
function codexLinuxAcpReplayIndex(connection) {
  const indexes = coreIngress.replayIndices ??= new WeakMap();
  let index = indexes.get(connection);
  if (index) return index;
  const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), process = require("node:process");
  const cache = process.env.XDG_CACHE_HOME || path.join(process.env.HOME || os.homedir(), ".cache");
  if (!path.isAbsolute(cache)) throw Error("ACP replay cache is unavailable");
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const base = fs.realpathSync(cache), root = path.join(base, "codex-desktop", "acp-origin-replay");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(root) !== root) throw Error("ACP replay cache is unsafe");
  index = codexLinuxAcpCreateReplayIndex(root);
  indexes.set(connection, index);
  const finalizer = coreIngress.replayFinalizer ??= new FinalizationRegistry(value => { try { value.close(); } catch {} });
  finalizer.register(connection, index);
  return index;
}

function codexLinuxAcpReplaySet(index, namespace) {
  return { has: key => index.get(namespace, key) !== undefined, add: key => index.set(namespace, key) };
}

function codexLinuxAcpReplayMap(index, namespace) {
  return { get: key => index.get(namespace, key), set: (key, value) => index.set(namespace, key, value) };
}
// Serialized into the main decoder. Neither the model nor a renderer RPC can
// populate this ledger. A native UI response alone is insufficient: the core's
// resolved structured-decision journal must bind it to the displayed artifact.
function observePlanApproval(connection, event, response = false) {
  if (connection.hostId !== "local" || connection.isLocalAppServerConnection() !== true) return;
  const states = observePlanApproval.connections ??= new WeakMap();
  let state = states.get(connection);
  if (!state || state.transport !== connection.connection) {
    if (state) state.valid = false;
    states.set(connection, state = { transport: connection.connection, valid: true,
      turns: new Map(), requests: new Map() });
  }
  const id = value => typeof value === "string" && value.length > 0 && value.length <= 256;
  const params = event?.params;
  if (response) {
    const pending = state.requests.get(event?.id);
    if (!pending) return;
    state.requests.delete(event.id);
    const turn = state.turns.get(pending.threadId);
    if (turn !== pending.turn) return;
    if (turn.pending === pending) {
      turn.pending = null;
      turn.resolvedWithoutAnswer = false;
      if (pending.requestId !== undefined && pending.inputFingerprint !== null) {
        if (turn.completedInputs.size >= 64 && !turn.completedInputs.has(pending.requestId)) { state.valid = false; return; }
        turn.completedInputs.set(pending.requestId, { fingerprint: pending.inputFingerprint, digest: pending.digest, planItemId: pending.planItemId });
      }
      if (!pending.approvalRequest) {
        // A positively answered approval before any ACP plan belongs to
        // another artifact and is not a refusal. Declines, feedback, malformed
        // answers and unbound decisions after a plan remain fail-closed.
        const answers = event?.result?.answers;
        const approvedBeforePlan = !pending.planItemId && !pending.digest && answers &&
          Object.keys(answers).length === 1 &&
          JSON.stringify(answers.decision?.answers) === '["Approve"]';
        // Picking one of a blocking choice's own options, such as which ACP
        // session to reuse, answers that question and refuses nothing. Feedback,
        // free text, an offered negative choice such as "Decline" or "Cancel" and
        // any other answer stay fail-closed.
        const picked = answers && Object.keys(answers).length === 1 &&
          Array.isArray(answers.decision?.answers) && answers.decision.answers.length === 1
          ? answers.decision.answers[0] : null;
        const answeredChoice = Array.isArray(pending.choiceLabels) && typeof picked === "string" &&
          pending.choiceLabels.includes(picked);
        if (pending.approvalLike && !approvedBeforePlan && !answeredChoice) turn.explicitRefusal = true;
        return;
      }
      if (!turn.plan || turn.plan.itemId !== pending.planItemId || turn.plan.digest !== pending.digest) {
        // A decision for an earlier message cannot approve a new plan item,
        // even if the text and its digest happen to be identical.
        turn.explicitRefusal = true;
        return;
      }
      const answers = event?.result?.answers;
      if (answers && Object.keys(answers).length === 1 &&
          JSON.stringify(answers.decision?.answers) === '["Approve"]') {
        turn.approval = { callId: pending.callId, digest: pending.digest, verified: false };
      } else {
        turn.explicitRefusal = true;
      }
      return;
    }
    const retiredIndex = pending.retired === true && Array.isArray(turn.resolvedPending)
      ? turn.resolvedPending.indexOf(pending) : -1;
    if (retiredIndex < 0) return;
    const answers = event?.result?.answers;
    if (!pending.approvalRequest) {
      turn.resolvedPending.splice(retiredIndex, 1);
      const approvedBeforePlan = !pending.planItemId && !pending.digest && answers &&
        Object.keys(answers).length === 1 &&
        JSON.stringify(answers.decision?.answers) === '["Approve"]';
      const picked = answers && Object.keys(answers).length === 1 &&
        Array.isArray(answers.decision?.answers) && answers.decision.answers.length === 1
        ? answers.decision.answers[0] : null;
      const answeredChoice = Array.isArray(pending.choiceLabels) && typeof picked === "string" &&
        pending.choiceLabels.includes(picked);
      // A refusal that arrives after an approval withdraws it. Otherwise
      // verifying that earlier approval would clear the later refusal.
      if (pending.approvalLike && !approvedBeforePlan && !answeredChoice) { turn.explicitRefusal = true; turn.approval = null; }
      return;
    }
    const approved = answers && Object.keys(answers).length === 1 &&
      JSON.stringify(answers.decision?.answers) === '["Approve"]';
    if (!approved) {
      turn.resolvedPending.splice(retiredIndex, 1);
      turn.explicitRefusal = true; turn.approval = null;
    } else {
      // A positive response has arrived. The retired request stays for journal verification, which
      // judges it against its own recorded decision: when a later plan superseded it, the verifier
      // treats it as superseded, neither refusing nor authorizing the revised plan, while a declined
      // or unverified record still holds. The late response is no longer waiting and never becomes
      // this turn's approval.
      pending.responded = true;
    }
    return;
  }
  if (event.method === "account/updated" || event.method === "account/login/completed") {
    state.valid = false;
    state.turns.clear(); state.requests.clear(); states.delete(connection);
    return;
  }
  // A remote answer may be observed as a resolution before the local client
  // response. The notification carries no answer and grants no authority.
  if (event.method === "serverRequest/resolved") {
    const pending = state.requests.get(params?.requestId);
    if (pending && pending.requestId != null && pending.turn.pending === pending &&
        state.turns.get(pending.threadId) === pending.turn &&
        (params.threadId == null || params.threadId === pending.threadId) &&
        (params.turnId == null || params.turnId === pending.turn.id))
      pending.turn.resolvedWithoutAnswer = true;
    return;
  }
  if (!id(params?.threadId)) return;
  if (event.method === "turn/started") {
    if (!id(params.turn?.id) || params.turn.status !== "inProgress" || !state.valid) return;
    if (state.turns.get(params.threadId)?.id === params.turn.id) return;
    if (state.turns.size >= 512) { state.valid = false; return; }
    const turn = { id: params.turn.id, plan: null, approval: null, pending: null, resolvedWithoutAnswer: false, resolvedPending: [], message: null, explicitRefusal: false, inputConflict: false, completedInputs: new Map() };
    state.turns.set(params.threadId, turn);
    const checks = observePlanApproval.checks ??= new Map();
    // One live check per chat, bounded without evicting an active proof.
    if (!checks.has(params.threadId) && checks.size >= 512) { state.valid = false; return; }
    checks.set(params.threadId, { connection, state, turn });
    return;
  }
  const turn = state.turns.get(params.threadId);
  if (!turn) return;
  if (event.method === "turn/completed" && params.turn?.id === turn.id) {
    state.turns.delete(params.threadId);
    if (observePlanApproval.checks?.get(params.threadId)?.turn === turn)
      observePlanApproval.checks.delete(params.threadId);
    for (const [key, pending] of state.requests) if (pending.turn === turn) state.requests.delete(key);
    return;
  }
  if (params.turnId !== turn.id) return;
  // Both standalone headings are valid. A card wrapping a complete ACP
  // round plan still binds only the embedded text, as before.
  const approvalCard = /^(?:\*\*)?Approval plan:(?:\*\*)?[ \t]*\n(?:[ \t]*\n)*(?=(?:\*\*)?ACP round plan:)/;
  const planStart = /^(?:\*\*)?(?:ACP round plan:|Approval plan:(?:\*\*)?[ \t]*\n(?:[ \t]*\n)*- (?:\*\*)?Objective:)/;
  if (event.method === "item/agentMessage/delta" && turn.message?.id === params.itemId) {
    turn.message.text = (turn.message.text + (typeof params.delta === "string" ? params.delta : "")).slice(0, 32768);
    if (planStart.test(turn.message.text.trim().replace(approvalCard, ""))) {
      turn.approval = null; turn.plan = null;
    }
    return;
  }
  if (["item/started", "item/completed"].includes(event.method) && params.item?.type === "agentMessage") {
    const text = typeof params.item.text === "string" ? params.item.text.trim().replace(approvalCard, "") : "";
    if (event.method === "item/started") turn.message = { id: params.item.id, text };
    else if (turn.message?.id === params.item.id) turn.message = null;
    // Beginning a revised plan retires approval immediately, including while
    // that message is streaming. Ordinary progress updates retain it.
    // Strip heading emphasis only outside code spans: a literal `**` inside a
    // backticked path is part of the displayed (and digested) folder name.
    const structure = text.split("\n").map(line => line.split("`")
      .map((part, index) => index % 2 ? part : part.replace(/\*\*([^\n*]+)\*\*/g, "$1")).join("`")).join("\n");
    if (!planStart.test(structure)) return;
    const lines = structure.split("\n");
    const heading = lines[0];
    if (event.method !== "item/completed" || Buffer.byteLength(text) > 32768 ||
        !id(params.item.id) || !["ACP round plan:", "Approval plan:"].includes(heading) || /^\s*(```|~~~)/m.test(text)) {
      turn.approval = null; turn.plan = null; return;
    }
    const fields = ["Objective", "Council this turn", "Who gets what,? and why", "Access", "Bounds"];
    if (!fields.every(field => {
      const header = new RegExp("^- " + field + ":[ \\t]*(.*)$");
      const index = lines.findIndex(line => header.test(line));
      if (index < 0) return false;
      if (header.exec(lines[index])[1].trim()) return true;
      // A nested list is a normal way to assign work to multiple agents.
      // Another top-level field does not count as this field's value.
      for (let i = index + 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        return /^[ \t]+(?:[-*]|[0-9]+[.)])[ \t]+\S/.test(lines[i]);
      }
      return false;
    })) { turn.approval = null; turn.plan = null; return; }
    const digest = "sha256:" + require("node:crypto").createHash("sha256").update(text).digest("hex");
    if (turn.plan?.itemId === params.item.id && turn.plan.digest === digest) return;
    turn.approval = null;
    // Exact nested Access grammar for approved project folders; self-contained
    // because this function is injected as source. Only lines nested under the
    // top-level Access field count. Any nested line that mentions a project
    // folder but misses the grammar poisons folder approval for this plan
    // without affecting ordinary plan approval.
    const folders = []; let folderParseError = false;
    const accessAt = lines.findIndex(line => /^- Access:/.test(line));
    const folderLine = /^[ \t]+- Project folder: `([^`\n]+)` · (read-only|isolated-worktree|current-branch) · ([a-z][a-z0-9_-]{0,63}) · ([A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}) · ([a-z0-9][a-z0-9_-]{0,31})$/;
    for (let i = accessAt + 1; accessAt >= 0 && i < lines.length && !/^- \S/.test(lines[i]); i++) {
      if (!/project[ \t]+folder/i.test(lines[i])) continue;
      const m = folderLine.exec(lines[i]);
      const rel = m?.[1];
      if (!m || Buffer.byteLength(rel) > 512 || rel.split("/").length > 32 || /[\u0000-\u001f\u007f-\u009f\\]/.test(rel) || rel.startsWith("/") ||
          rel.startsWith("~") || rel.split("/").some(part => !part || part === "." || part === "..") ||
          folders.length >= 16) { folderParseError = true; continue; }
      folders.push({ relativePath: rel, targetMode: m[2], agentKind: m[3], modelId: m[4], effortId: m[5] });
    }
    turn.plan = { itemId: params.item.id, digest, folders: folderParseError ? [] : folders, folderParseError };
    return;
  }
  if (event.method !== "item/tool/requestUserInput") return;
  let inputFingerprint = null;
  try { inputFingerprint = JSON.stringify({ id: event.id, params }); } catch {}
  if (typeof inputFingerprint !== "string" || inputFingerprint.length > 32768) inputFingerprint = null;
  const completedInput = event.id === undefined ? null : turn.completedInputs.get(event.id);
  if (completedInput && inputFingerprint !== null && completedInput.fingerprint === inputFingerprint &&
      completedInput.digest === turn.plan?.digest && completedInput.planItemId === turn.plan?.itemId) return;
  if (completedInput) {
    // A completed transport request ID cannot become a new decision for a
    // later plan, even when both messages have the same text and digest.
    turn.approval = null; turn.inputConflict = true; return;
  }
  if (turn.pending && event.id !== undefined && turn.pending.requestId === event.id &&
      inputFingerprint !== null && turn.pending.inputFingerprint === inputFingerprint &&
      turn.pending.digest === turn.plan?.digest && turn.pending.planItemId === turn.plan?.itemId) return;
  // Every new input request retires the previous approval. Feedback and
  // unrelated questions cannot be reinterpreted as approval of an older plan.
  turn.approval = null;
  if (turn.pending) {
    // A remotely resolved input still requires trusted-journal verification,
    // but retiring it into turn.resolvedPending lets a subsequent distinct
    // question proceed without setting inputConflict while keeping replay and
    // refusal/unverified checks intact.
    if (turn.resolvedWithoutAnswer === true && turn.pending.requestId != null &&
        turn.pending.inputFingerprint !== null && turn.pending.requestId !== event.id &&
        Array.isArray(turn.resolvedPending) && turn.resolvedPending.length < 16) {
      if (turn.completedInputs.size >= 64 && !turn.completedInputs.has(turn.pending.requestId)) {
        state.valid = false; return;
      }
      turn.completedInputs.set(turn.pending.requestId, {
        fingerprint: turn.pending.inputFingerprint,
        digest: turn.pending.digest,
        planItemId: turn.pending.planItemId,
      });
      turn.pending.retired = true;
      turn.resolvedPending.push(turn.pending);
      turn.pending = null;
      turn.resolvedWithoutAnswer = false;
    } else {
      turn.inputConflict = true; return;
    }
  }
  const questions = params.questions;
  // The app-server carries the calling tool's id as itemId, and the Desktop
  // names that same value callId in the transcript. A request that does not
  // carry it cannot be bound to a resolved decision, so it grants nothing.
  const callId = params.itemId;
  const question = Array.isArray(questions) && questions.length === 1 ? questions[0] : null;
  // request_user_decision blocking_input with options: the core's "decision"
  // question under an "Input" header, ending in its reserved feedback choice.
  const choiceLabels = question?.id === "decision" && question.header === "Input" &&
    question.isOther !== true && question.isSecret !== true && Array.isArray(question.options) &&
    question.options.length > 1 && question.options.every(option => typeof option?.label === "string") &&
    question.options[question.options.length - 1].label === "Give feedback"
    ? question.options.slice(0, -1).map(option => option.label)
      // A label that opens with a refusal answers "no", whatever follows it.
      .filter(label => label !== "Give feedback" &&
        !/^(?:abort|cancel|decline|deny|dismiss|do not|don['\u2019]?t|hold|neither|never|no|none|nope|not|pause|quit|refuse|reject|skip|stop|wait)\b/iu.test(label.trim()))
    : null;
  const approvalRequest = !!turn.plan && id(callId) && question?.id === "decision" &&
    question.header === "Approval" && question.isOther !== true && question.isSecret !== true &&
    JSON.stringify(question.options?.map(option => option.label)) === '["Approve","Decline","Give feedback"]';
  if (state.requests.size >= 64) { state.valid = false; return; }
  // Any unresolved user question holds an automatic send. Only the exact
  // structured approval shape can establish a decision for this plan.
  const pending = { threadId: params.threadId, turn, callId, requestId: event.id, inputFingerprint,
    digest: turn.plan?.digest, planItemId: turn.plan?.itemId, approvalRequest, choiceLabels,
    approvalLike: Array.isArray(questions) && questions.some(item => item?.id === "decision" || item?.header === "Approval") };
  turn.resolvedWithoutAnswer = false;
  turn.pending = pending; state.requests.set(event.id, pending);
}

function readVerifiedDecisionRecord(threadId, turnId, callId, codexHome) {
  const validId = value => typeof value === "string" && value.length > 0 && value.length <= 256;
  if (!validId(threadId) || !validId(turnId) || !validId(callId)) return { ok: false };
  // Same-user private core state is a trust assumption, as for the existing
  // admission store. Never accept a model-supplied path, receipt or approved flag.
  const fs = require("node:fs"), path = require("node:path");
  const home = codexHome ?? process.env.CODEX_HOME ?? path.join(require("node:os").homedir(), ".codex");
  if (typeof home !== "string" || !home) return { ok: false };
  const root = path.join(home, "structured-user-decisions");
  const privateEntry = (entry, directory) => {
    const stat = fs.lstatSync(entry);
    if (stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1 || stat.size > 1048576))
      throw Error("unsafe decision state");
  };
  try {
    privateEntry(root, true);
    const profiles = fs.readdirSync(root).filter(name => /^[a-f0-9]{64}$/.test(name));
    if (profiles.length > 32) return { ok: false };
    let matches = 0, matched = null;
    for (const profile of profiles) {
      const dir = path.join(root, profile), file = path.join(dir, "journal.json");
      privateEntry(dir, true); privateEntry(file, false);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let journal;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
            stat.nlink !== 1 || stat.size > 1048576) return { ok: false };
        journal = JSON.parse(fs.readFileSync(fd, "utf8"));
      } finally { fs.closeSync(fd); }
      if (journal?.schema_version !== 2 || !Array.isArray(journal.records) || journal.records.length > 320)
        return { ok: false };
      for (const record of journal.records) {
        const binding = record?.binding, resolution = record?.state;
        if (binding?.thread_id !== threadId || binding?.turn_id !== turnId || binding?.call_id !== callId) continue;
        if (binding.schema_version !== 1 || binding.namespace !== "codex_app" ||
            binding.tool !== "request_user_decision" ||
            (binding.mode !== "approval" && binding.mode !== "blocking_input") ||
            binding.profile_id !== profile || typeof binding.artifact_digest !== "string" ||
            !/^sha256:[a-f0-9]{64}$/.test(binding.artifact_digest) ||
            !binding.host_id || !binding.auth_mode || !Number.isSafeInteger(binding.auth_revision) ||
            !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(binding.decision_id) || !binding.version ||
            !/^sha256:[a-f0-9]{64}$/.test(binding.request_digest) ||
            resolution?.status !== "resolved" || !Array.isArray(resolution.answers)) return { ok: false };
        matches++;
        matched = { binding, resolution };
      }
    }
    return matches === 1 ? { ok: true, binding: matched.binding, resolution: matched.resolution } : { ok: false };
  } catch { return { ok: false }; }
}

// An entry held in `resolvedPending` is retired by construction. The caller states that explicitly so
// the verdict never depends on a flag a projection of the turn could omit.
function verifyResolvedPendingEntry(pending, turn, threadId, codexHome, { retired = false } = {}) {
  if (!pending || typeof pending !== "object" || typeof pending.callId !== "string" ||
      pending.callId.length === 0 || pending.callId.length > 256)
    return "input-answer-unverified";
  const entry = readVerifiedDecisionRecord(threadId, turn.id, pending.callId, codexHome);
  if (!entry.ok) return "input-answer-unverified";
  const { binding, resolution } = entry;
  if (pending.approvalRequest === true) {
    if (binding.mode !== "approval") return "input-answer-unverified";
    const approved = resolution.disposition === "approved" && JSON.stringify(resolution.answers) === '["Approve"]';
    if (!approved) {
      if (resolution.disposition === "declined" || resolution.disposition === "feedback") return "explicit-refusal";
      return "input-answer-unverified";
    }
    // The still-current request keeps refusing after its plan is revised. A request that a later input
    // already retired is superseded: its verified approval of the earlier plan neither refuses nor
    // authorizes the revised plan, and a declined or unverified decision is refused above.
    if (!turn.plan || turn.plan.itemId !== pending.planItemId || turn.plan.digest !== pending.digest)
      return retired || pending.retired === true ? "verified-auto-only" : "explicit-refusal";
    if (binding.artifact_digest !== turn.plan.digest) return "verified-auto-only";
    return pending.responded === true ? "verified-auto-only" : "verified-plan-auto-only";
  }
  if (binding.mode === "approval") {
    if (pending.approvalLike !== true) return "input-answer-unverified";
    if (resolution.disposition === "declined" || resolution.disposition === "feedback") return "explicit-refusal";
    if (resolution.disposition !== "approved" || JSON.stringify(resolution.answers) !== '["Approve"]')
      return "input-answer-unverified";
    return !pending.planItemId && !pending.digest ? "verified-auto-only" : "explicit-refusal";
  }
  if (binding.mode === "blocking_input") {
    if (resolution.disposition === "feedback" || resolution.disposition === "declined") return "explicit-refusal";
    if (resolution.disposition === "answered") {
      const picked = resolution.answers.length === 1 ? resolution.answers[0] : null;
      const answeredChoice = Array.isArray(pending.choiceLabels) && typeof picked === "string" &&
        pending.choiceLabels.includes(picked);
      if (answeredChoice) return "verified-auto-only";
      if (pending.approvalLike === true) return "explicit-refusal";
    }
    return "input-answer-unverified";
  }
  return "input-answer-unverified";
}

function verifyResolvedPendingInput(turn, threadId, codexHome) {
  let planPending = false;
  if (Array.isArray(turn.resolvedPending)) {
    for (const retired of turn.resolvedPending) {
      const status = verifyResolvedPendingEntry(retired, turn, threadId, codexHome, { retired: true });
      if (status === "verified-plan-auto-only") { planPending = true; continue; }
      if (status !== "verified-auto-only") return status;
    }
  }
  if (!turn.pending) {
    if (!Array.isArray(turn.resolvedPending) || turn.resolvedPending.length === 0) return null;
    return planPending ? "verified-plan-auto-only" : "retired-verified";
  }
  if (turn.resolvedWithoutAnswer !== true) return "input-pending";
  const status = verifyResolvedPendingEntry(turn.pending, turn, threadId, codexHome);
  if (status === "verified-plan-auto-only") return "verified-plan-auto-only";
  if (status !== "verified-auto-only") return status;
  return planPending ? "verified-plan-auto-only" : "verified-auto-only";
}

function checkPlanApproval(params, codexHome, { autoApprove = false } = {}) {
  const threadId = params?.sourceThreadId ?? params?.threadId;
  const proof = observePlanApproval.checks?.get(threadId);
  if (!proof) return false;
  const { connection, state, turn } = proof;
  if (!state.valid || connection.disposed || !state.transport || connection.connection !== state.transport ||
      turn.id !== (params?.sourceTurnId ?? params?.turnId) || turn.inputConflict) return false;
  const pendingStatus = (turn.pending || (Array.isArray(turn.resolvedPending) && turn.resolvedPending.length > 0))
    ? verifyResolvedPendingInput(turn, threadId, codexHome) : null;
  if (pendingStatus !== null && pendingStatus !== "retired-verified") {
    if (pendingStatus !== "verified-auto-only" && pendingStatus !== "verified-plan-auto-only") return false;
    if (autoApprove === true && !turn.approval && !turn.explicitRefusal) return true;
    // A retired, verified request never authorizes anything itself. A separate current approval is
    // still judged by its own journal record below, so the retired entry cannot mask or replace it.
    if (!turn.approval) return false;
  }
  // Only the host's captured, current-turn owner selection may supply this.
  // Automatic approval can authorize the owner's requested ACP work directly;
  // a pending question or an explicit refusal still holds dispatch.
  if (autoApprove === true && !turn.approval && !turn.explicitRefusal) return true;
  if (!turn.plan || !turn.approval || turn.plan.digest !== turn.approval.digest) return false;
  if (turn.approval.verified) return !turn.explicitRefusal;
  const entry = readVerifiedDecisionRecord(threadId, turn.id, turn.approval.callId, codexHome);
  if (!entry.ok || entry.binding.mode !== "approval" || entry.resolution.disposition !== "approved" ||
      JSON.stringify(entry.resolution.answers) !== '["Approve"]') return false;
  // A verified approval for a separate artifact cannot authorize this ACP
  // plan, but it must not mask an independently current automatic grant.
  if (entry.binding.artifact_digest !== turn.plan.digest) return autoApprove === true && !turn.explicitRefusal;
  turn.approval.verified = true;
  turn.explicitRefusal = false;
  return true;
}


// A project folder is granted only by an owner-approved, journal-verified
// current plan whose Access field names the exact folder tuple. Automatic
// approval, role plans and model-supplied flags can never satisfy this.
function checkPlanFolderApproval(params, folder, codexHome) {
  const turn = observePlanApproval.checks?.get(params?.sourceThreadId ?? params?.threadId)?.turn;
  if (!turn?.plan || turn.plan.folderParseError || !Array.isArray(turn.plan.folders) || !folder ||
      typeof folder !== "object") return false;
  if (checkPlanApproval(params, codexHome, { autoApprove: false }) !== true ||
      turn.approval?.verified !== true || turn.explicitRefusal) return false;
  const exact = turn.plan.folders.filter(entry =>
    entry.relativePath === folder.relativePath && entry.targetMode === folder.targetMode &&
    entry.agentKind === folder.agentKind && entry.modelId === folder.modelId &&
    entry.effortId === folder.effortId).length === 1;
  if (!exact) return false;
  // A caller that must hold the SAME approval across an await asks for its
  // generation: the plan item, plan digest and the approving decision call.
  // A revised plan or a fresh decision yields a different value, so a later
  // matching row from another approval cannot stand in for this one.
  if (folder.wantGeneration === true) {
    return "sha256:" + require("node:crypto").createHash("sha256").update(JSON.stringify([
      turn.id, turn.plan.itemId, turn.plan.digest, turn.approval.callId, folder.relativePath, folder.targetMode,
      folder.agentKind, folder.modelId, folder.effortId])).digest("hex");
  }
  return true;
}

// Expose only fixed status codes, never plan text, decision data or identifiers.
// This is diagnostic only and cannot make a refused check succeed.
function explainPlanApproval(params, codexHome) {
  const threadId = params?.sourceThreadId ?? params?.threadId;
  const proof = observePlanApproval.checks?.get(threadId);
  if (!proof) return "observer-not-active";
  const { connection, state, turn } = proof;
  if (!state.valid || connection.disposed || !state.transport || connection.connection !== state.transport ||
      turn.id !== (params?.sourceTurnId ?? params?.turnId)) return "observer-stale";
  if (turn.inputConflict) return "input-conflict";
  const pendingStatus = (turn.pending || (Array.isArray(turn.resolvedPending) && turn.resolvedPending.length > 0))
    ? verifyResolvedPendingInput(turn, threadId, codexHome) : null;
  if (pendingStatus === "verified-plan-auto-only" && !turn.approval) {
    return turn.explicitRefusal ? "explicit-refusal" : "approval-response-pending";
  }
  if (pendingStatus !== null && pendingStatus !== "verified-auto-only" && pendingStatus !== "retired-verified" &&
      pendingStatus !== "verified-plan-auto-only") {
    return pendingStatus;
  }
  if (turn.explicitRefusal) return "explicit-refusal";
  if (!turn.plan) return "plan-not-observed";
  if (!turn.approval) return "approval-not-observed";
  if (turn.plan.digest !== turn.approval.digest) return "plan-changed";
  return "decision-not-verified";
}

// Called only by the main decoder after it recognizes a server notification.
// The main UI store drops item/started for unloaded conversations. Authority
// therefore follows the authenticated wire events, not that optional store.
function observeMcpSource(connection, event) {
  if (connection.hostId !== "local" || connection.isLocalAppServerConnection() !== true) return;
  const states = coreIngress.mcpSources ??= new WeakMap();
  let state = states.get(connection);
  if (!state || state.transport !== connection.connection) {
    const previous = state;
    let index, generation;
    try {
      index = codexLinuxAcpReplayIndex(connection);
      generation = require("node:crypto").randomBytes(16).toString("hex");
    }
    catch {
      if (previous) previous.saturated = true;
      states.set(connection, { transport: connection.connection, turns: new Map(),
        saturated: true, failureReason: "source_replay_unavailable", waiters: new Set() });
      for (const waiter of [...(previous?.waiters ?? [])]) waiter.wake();
      return;
    }
    states.set(connection, state = { transport: connection.connection, turns: new Map(), index, generation,
      closedTurns: codexLinuxAcpReplaySet(index, "mcp-closed"), saturated: false, waiters: new Set() });
    // A new transport cannot supply proof to any request on the old one.
    for (const waiter of [...(previous?.waiters ?? [])]) waiter.wake();
  }
  const p = event?.params, id = (v) => typeof v === "string" && v.length > 0 &&
    v.length <= 256 && !/[\x00-\x1f]/.test(v);
  if (!id(p?.threadId) || !state.transport || state.saturated) return;
  if (!["turn/started", "turn/completed", "item/started", "item/completed"].includes(event.method)) return;
  try {
    const closeTurn = (turn) => {
      state.closedTurns.add(JSON.stringify([p.threadId, turn.id]));
      state.turns.delete(p.threadId);
    };
    if (event.method === "turn/started") {
      if (!id(p.turn?.id)) return;
      const current = state.turns.get(p.threadId);
      if (p.turn.status !== "inProgress") {
        if (current?.id === p.turn.id) closeTurn(current);
        return;
      }
      if (state.closedTurns.has(JSON.stringify([p.threadId, p.turn.id]))) return;
      if (!state.turns.has(p.threadId) && state.turns.size >= 512) {
        // The untracked turn must stay rejected even after a slot frees up.
        // Keep other active threads usable unless the replay index fails.
        state.closedTurns.add(JSON.stringify([p.threadId, p.turn.id]));
        return;
      }
      if (current?.id !== p.turn.id) {
        if (current) closeTurn(current);
        if (!state.saturated) state.turns.set(p.threadId, { id: p.turn.id,
          items: codexLinuxAcpReplayMap(state.index, `mcp-items:${state.generation}:${JSON.stringify([p.threadId, p.turn.id])}`), saturated: false });
      }
      return;
    }
    const turn = state.turns.get(p.threadId);
    if (!turn) return;
    if (event.method === "turn/completed") {
      if (p.turn?.id === turn.id) closeTurn(turn);
      return;
    }
    // A retired or unverifiable turn never supplies proof for a new call.
    if (turn.saturated || p.turnId !== turn.id || !id(p.item?.id)) return;
    const item = p.item;
    const previous = turn.items.get(item.id);
    const tools = ["acp_send_child_task", "acp_cancel_child_task", "acp_dispatch_child_transfer", "acp_autopilot"];
    const awaited = [...state.waiters].some((waiter) => waiter.threadId === p.threadId &&
      waiter.turnId === turn.id && waiter.callId === item.id);
    // Ordinary typed items and fully named MCP tools outside this feature do
    // not crowd its proof ledger. Opaque shapes and recognizable ACP candidates
    // are conservative tombstones, even when they precede the pipe request.
    const candidate = previous || awaited || tools.includes(item.tool) ||
      typeof item.type !== "string" || (item.type === "mcpToolCall" &&
        (typeof item.server !== "string" || typeof item.tool !== "string"));
    if (!candidate) return;
    const remember = (record) => {
      turn.items.set(item.id, record);
    };
    if (event.method === "item/completed") { remember({ retired: true }); return; }
    if (previous?.retired || previous?.ambiguous) return;
    const invalidate = () => remember({ ambiguous: true });
    if (item.type !== "mcpToolCall" || item.server !== "codex_app" ||
        !tools.includes(item.tool) || item.status !== "inProgress") {
      invalidate(); return;
    }
    let argumentsJson;
    try {
      if (!item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments)) { invalidate(); return; }
      argumentsJson = JSON.stringify(item.arguments, function (_key, entry) {
        return entry && typeof entry === "object" && !Array.isArray(entry)
          ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]])) : entry;
      });
      if (Buffer.byteLength(argumentsJson) > 128 * 1024) { invalidate(); return; }
    } catch { invalidate(); return; }
    const digest = require("node:crypto").createHash("sha256").update(argumentsJson).digest("hex");
    if (previous && (previous.tool !== item.tool || previous.digest !== digest)) {
      turn.items.set(item.id, { ambiguous: true }); return;
    }
    if (!previous) turn.items.set(item.id, Object.freeze({ tool: item.tool, digest }));
  } catch {
    // A broken index holds ACP calls without interrupting the app's decoder.
    state.saturated = true;
    state.failureReason = "source_replay_unavailable";
  } finally {
    // Wake after the observer has updated its private state, independently
    // of UI visibility or the order of other notification handlers.
    for (const waiter of [...state.waiters]) {
      if (state.saturated || waiter.threadId === p.threadId) waiter.wake();
    }
  }
}

// This function is injected only into the main-process connection decoder.
// It never appears in the renderer route map. A connection owns its consumed
// IDs for its lifetime in a private replay index. An unavailable index refuses
// ACP calls without evicting replay protection. No bearer token crosses a process boundary.
function coreIngress(connection, request, dispatch, assertSelectedConnection) {
  const p = request?.params;
  if (request?.method !== "item/tool/call" || p?.namespace !== "codex_app" ||
      !["acp_send_child_task", "acp_cancel_child_task", "acp_dispatch_child_transfer", "acp_autopilot"].includes(p?.tool)) return null;
  if (p.tool === "acp_send_child_task" && p.arguments?.read_only_branch == null &&
      !["isolated-worktree", "current-branch"].includes(p.arguments?.target_mode) &&
      !(p.arguments?.completion === "dispatch" && p.arguments?.target_mode === "read-only") &&
      !((p.arguments?.target_mode == null || p.arguments?.target_mode === "read-only") &&
        (typeof p.arguments?.child_id === "string" || typeof p.arguments?.reopen_child_id === "string" || typeof p.arguments?.resume_child_id === "string"))) return null;
  let source = {};
  const failure = (message, code, dispatched = false) => {
    const body = { ok: false, error: message, code, operation: p.tool, projection: "compact-failure", source,
      delivery: dispatched ? "uncertain" : "not-dispatched",
      nextAction: code === "intent_id_required"
        ? "Add intent_id for this exact send, preserve its tuple and write_scope, then submit the corrected call under the approved plan. Do not change the plan merely to repair this argument."
        : code === "core_replay_unavailable" ? "Replay protection is unavailable or its connection limit was reached. Restart the app; if it persists, check storage space and Desktop cache permissions. This call was not sent."
        : dispatched ? "Reconcile delivery and effects through the current turn grant before retrying."
        : "Use a current local core request with a fresh call ID and valid arguments.",
      errorTextComplete: true, diagnosticTextOmitted: dispatched };
    const result = { success: false, contentItems: [{ type: "inputText", text: JSON.stringify(body) }] };
    // Exact validated IDs outrank the target; unusually escaped identities can
    // exceed it. Never hide that floor or attach an unverified input child ID.
    if (Buffer.byteLength(JSON.stringify(result)) > 2048) {
      body.budgetFloorExceeded = true;
      result.contentItems[0].text = JSON.stringify(body);
    }
    return result;
  };
  const id = (value) => typeof value === "string" && value.length > 0 &&
    value.length <= 256 && !/[\x00-\x1f]/.test(value);
  if (connection.isLocalAppServerConnection() !== true || connection.hostId !== "local" ||
      !id(p.threadId) || !id(p.turnId) || !id(p.callId) ||
      !(typeof request.id === "string" || Number.isSafeInteger(request.id))) {
    return Promise.resolve(failure("ACP native origin is not an exact local core request", "core_origin_invalid"));
  }
  source = { threadId: p.threadId, turnId: p.turnId, callId: p.callId };
  // A resume without a message sends no prompt, so it has no intent to bind. The
  // host still checks its grant, checkout and saved scope.
  const promptFreeResume = typeof p.arguments?.resume_child_id === "string" && p.arguments.intent_id == null &&
    (p.arguments.message == null || (typeof p.arguments.message === "string" && p.arguments.message.trim() === ""));
  // Isolated sends bind intent in the host, the same way for every role.
  if (p.tool === "acp_send_child_task" && !promptFreeResume &&
      p.arguments?.target_mode === "current-branch" && p.arguments?.council_role != null &&
      (typeof p.arguments?.intent_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(p.arguments.intent_id))) {
    return Promise.resolve(failure("This writer requires intent_id: choose one stable unique ID containing letters, digits, underscores or hyphens, and retain the explicit write_scope. No provider prompt was sent.", "intent_id_required"));
  }
  const state = coreIngress.connections ??= new WeakMap();
  let seen = state.get(connection);
  if (!seen) {
    try { state.set(connection, seen = codexLinuxAcpReplaySet(codexLinuxAcpReplayIndex(connection), "core")); }
    catch { return Promise.resolve(failure("ACP replay protection is unavailable", "core_replay_unavailable")); }
  }
  const key = JSON.stringify([p.threadId, p.turnId, p.callId]);
  const requestKey = JSON.stringify([typeof request.id, request.id]);
  try {
    if (seen.has(requestKey)) return Promise.resolve(undefined);
    if (seen.has(key)) return Promise.resolve(failure("ACP core request already consumed", "core_request_consumed"));
    seen.add(requestKey); seen.add(key);
  } catch { return Promise.resolve(failure("ACP replay protection is unavailable", "core_replay_unavailable")); }
  let assertCurrent, assertConnectionCurrent, acquireFollowUpTurnLease, args, unobserve = () => {}, retired = false;
  try {
    const lifetime = connection.captureRequestLifetime(), transport = connection.connection;
    assertConnectionCurrent = () => {
      assertSelectedConnection?.();
      lifetime();
      if (connection.disposed || connection.connection !== transport || !transport ||
          connection.hostId !== "local" || connection.isLocalAppServerConnection() !== true)
        throw Error("core connection retired");
    };
    assertCurrent = () => {
      assertConnectionCurrent();
      if (retired) throw Error("core connection retired");
    };
    unobserve = connection.registerInternalNotificationHandler((event) => {
      const params = event?.params;
      if ((event.method === "serverRequest/resolved" && params?.requestId === request.id) ||
          (params?.threadId === p.threadId &&
           ((event.method === "turn/completed" && params?.turn?.id === p.turnId) ||
            (event.method === "turn/started" && params?.turn?.id !== p.turnId)))) retired = true;
    });
    assertCurrent();
    // A queued follow-up is an already admitted, exact message. Its tool call
    // may return before dispatch, so retain the turn and connection rather
    // than pretending that the completed tool call itself remains live.
    acquireFollowUpTurnLease = (getCommittedTurnId) => {
      assertCurrent();
      // A later native turn on the parent thread is ordinary settlement, not
      // revocation: the owner did not withdraw the accepted message. The
      // queued view therefore stays valid for any turn of this thread that the
      // lease observed; the host's grant state (revocation, selection change,
      // pending intent, ACP off, cancellation, session and scope) decides
      // whether that turn still authorizes delivery. Only a released lease or
      // a retired connection invalidates the view itself.
      let released = false, turnRetired = false, remove = () => {};
      const observedTurns = new Set([p.turnId]);
      const check = (turnId) => {
        assertConnectionCurrent();
        if (released || (turnId === undefined ? turnRetired : !observedTurns.has(turnId)))
          throw Error("follow-up turn lease retired");
      };
      remove = connection.registerInternalNotificationHandler((event) => {
        const params = event?.params;
        if (params?.threadId !== p.threadId) return;
        try { assertConnectionCurrent(); }
        catch { released = true; remove(); return; }
        if (event.method === "turn/completed" && params?.turn?.id === p.turnId) turnRetired = true;
        if (event.method === "turn/started" && params?.turn?.id !== p.turnId) {
          if (id(params?.turn?.id) && (params.turn.status == null || params.turn.status === "inProgress")) {
            // Keep the origin and the observed turn backing the current grant.
            // A grant can protect existing evidence, never insert evidence.
            if (observedTurns.size >= 64 && !observedTurns.has(params.turn.id)) {
              const committed = getCommittedTurnId?.();
              for (const turn of observedTurns) {
                if (turn !== p.turnId && turn !== committed) { observedTurns.delete(turn); break; }
              }
            }
            observedTurns.add(params.turn.id);
          }
          turnRetired = true;
        }
      });
      try { check(); } catch (error) { remove(); throw error; }
      const reader = (assertCurrent) => async (threadId, options) => {
        assertCurrent();
        if (threadId !== p.threadId) throw Error("follow-up thread mismatch");
        const result = await connection.readThread(threadId, options);
        assertCurrent();
        return { thread: result };
      };
      return Object.freeze({
        assertCurrent: () => check(),
        readThread: reader(() => check()),
        // Only the admitted queue uses this view, after checking the current
        // owner grant. A retired or replaced connection never gains a lease.
        forQueuedFollowUpTurn: (turnId) => {
          if (!id(turnId)) throw Error("follow-up turn lease retired");
          const assertCurrent = () => check(turnId);
          assertCurrent();
          return Object.freeze({ assertCurrent, readThread: reader(assertCurrent) });
        },
        release: () => { if (!released) { released = true; remove(); } },
      });
    };
    args = JSON.parse(JSON.stringify(p.arguments));
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Buffer.byteLength(JSON.stringify(args)) > 128 * 1024) throw Error("invalid arguments");
  } catch { unobserve(); return Promise.resolve(failure("ACP core request is retired or malformed",
    "core_request_retired_or_malformed")); }
  const origin = Object.freeze({ hostId: "local", threadId: p.threadId,
    turnId: p.turnId, callId: p.callId, tool: p.tool, assertCurrent, acquireFollowUpTurnLease,
    inheritCodexProject: async (providerThreadId, assertConnection = null) => {
      // The trusted Codex adapter uses the same durable thread IDs as Desktop.
      // Preserve an explicit assignment and leave projectless parents alone.
      const membership = connection.threadWorkspaceStorage?.threadProjectAssignments;
      if (typeof providerThreadId !== "string" || providerThreadId === p.threadId ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(providerThreadId) ||
          typeof connection.getThreadProjectAssignment !== "function" ||
          typeof membership?.assignIfUnassigned !== "function") return;
      assertCurrent();
      const assignment = await connection.getThreadProjectAssignment(p.threadId);
      if (assignment?.projectKind !== "local" ||
          typeof assignment.projectId !== "string" || !assignment.projectId) return;
      assertConnectionCurrent();
      if (typeof assertConnection === "function") assertConnection();
      if (connection.threadWorkspaceStorage?.threadProjectAssignments !== membership)
        throw Error("core connection retired");
      await membership.assignIfUnassigned([{ threadId: providerThreadId, assignment, projectless: false }]);
    },
    readThread: async (threadId, options) => {
      assertCurrent();
      const result = await connection.readThread(threadId, options);
      assertCurrent();
      // AppServerConnection.readThread unwraps the protocol response to Thread
      // (or null). The host resolver consumes the protocol-shaped envelope.
      return { thread: result };
    } });
  let dispatched = false;
  return Promise.resolve().then(() => {
    assertCurrent();
    dispatched = true;
    return dispatch(origin, args, Object.freeze({ core: coreIngress, observe: observeMcpSource,
      allow: allowCoreResponse, send: sendCoreResponse }));
  }).then((result) => ({ success: result?.ok === true,
    contentItems: [{ type: "inputText", text: JSON.stringify(result?.json ?? result) }] }),
  () => failure(dispatched ? "ACP native dispatch failed; reconcile delivery and effects before retrying"
    : "ACP core request retired before dispatch", dispatched ? "core_dispatch_failed" : "core_request_retired",
    dispatched)).finally(() => { retired = true; unobserve(); });
}

function allowCoreResponse(connection, response) {
  const key = JSON.stringify([typeof response.id, response.id]);
  if (coreIngress.responses?.delete(response) === true) return true;
  try { return !coreIngress.connections?.get(connection)?.has(key); }
  catch { return false; }
}

function sendCoreResponse(connection, request, result, transport) {
  if (result === undefined) return;
  const response = { id: request.id, result };
  (coreIngress.responses ??= new WeakSet()).add(response);
  return connection.handleClientResponse(response, () => connection.connection === transport);
}

// The MCP pipe is a main-process entry point, but its metadata is not origin
// proof (Linux's upstream peer authorizer permits same-user pipe clients).
// Bind it to main-owned server notifications before sharing the
// decoder's replay protection and native dispatcher. Never export this to IPC.
function mcpIngress(getConnection, request, signal, dispatch, ingress) {
  const p = request?.params;
  if (p?.namespace !== "codex_app" ||
      !["acp_send_child_task", "acp_cancel_child_task", "acp_dispatch_child_transfer", "acp_autopilot"].includes(p?.tool)) return null;
  if (p.tool === "acp_send_child_task" && p.arguments?.read_only_branch == null &&
      !["isolated-worktree", "current-branch"].includes(p.arguments?.target_mode) &&
      !(p.arguments?.completion === "dispatch" && p.arguments?.target_mode === "read-only") &&
      !((p.arguments?.target_mode == null || p.arguments?.target_mode === "read-only") &&
        (typeof p.arguments?.child_id === "string" || typeof p.arguments?.reopen_child_id === "string" || typeof p.arguments?.resume_child_id === "string"))) return null;
  let registration;
  const failure = (code, reason) => ({ success: false, contentItems: [{ type: "inputText",
    text: JSON.stringify({ ok: false, code, ...(reason ? { reason } : {}), delivery: "not-dispatched",
      ...(registration ? { registration } : {}),
      error: reason === "source_replay_unavailable"
        ? "ACP replay protection is unavailable or its connection limit was reached. Restart the app; if the problem persists, check free space and permissions in the Desktop cache."
        : "ACP MCP invocation has no matching active local core call." }) }] });
  const id = (value) => typeof value === "string" && value.length > 0 &&
    value.length <= 256 && !/[\x00-\x1f]/.test(value);
  if (request.callerSource !== "codex" || request.hostId !== "local" ||
      !id(p.threadId) || !id(p.turnId) || !id(p.callId) ||
      !signal || typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function" ||
      typeof ingress !== "function") return Promise.resolve(failure("mcp_origin_invalid"));
  let connection, transport, lifetime, params, retired = false, connectionRetired = false, unobserve = () => {};
  const assertConnectionCurrent = () => {
    if (connectionRetired) throw Error("MCP source retired");
    try {
      lifetime();
      if (connection.disposed || connection.connection !== transport || !transport ||
          connection.hostId !== "local" || connection.isLocalAppServerConnection() !== true ||
          getConnection() !== connection) throw Error("MCP source retired");
    } catch (error) {
      connectionRetired = true;
      throw error;
    }
  };
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (retired) throw Error("MCP source retired");
    assertConnectionCurrent();
  };
  const canonical = (value) => JSON.stringify(value, function (_key, entry) {
    return entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, entry[key]])) : entry;
  });
  try {
    connection = getConnection();
    if (connection.hostId !== "local" || connection.isLocalAppServerConnection() !== true)
      throw Error("foreign MCP connection");
    transport = connection.connection; lifetime = connection.captureRequestLifetime();
    params = JSON.parse(JSON.stringify(p));
    if (!params.arguments || typeof params.arguments !== "object" ||
        Array.isArray(params.arguments) || Buffer.byteLength(JSON.stringify(params.arguments)) > 128 * 1024)
      throw Error("invalid MCP arguments");
    unobserve = connection.registerInternalNotificationHandler((event) => {
      if (event?.params?.threadId !== params.threadId) return;
      if ((event.method === "turn/completed" && event.params.turn?.id === params.turnId) ||
          (event.method === "turn/started" && event.params.turn?.id !== params.turnId) ||
          (event.method === "item/completed" && event.params.turnId === params.turnId &&
           event.params.item?.id === params.callId)) retired = true;
    });
    assertCurrent();
  } catch { unobserve(); return Promise.resolve(failure("mcp_origin_invalid")); }
  const assertSource = () => {
    assertCurrent();
    const state = ingress.mcpSources?.get(connection);
    const reject = (reason) => { throw Object.assign(Error("MCP source unverified"), { sourceReason: reason }); };
    if (!state || state.transport !== transport) reject("source_not_observed");
    if (state.saturated) reject(state.failureReason ?? "source_capacity");
    const turn = state.turns.get(params.threadId);
    if (turn?.id !== params.turnId) reject("turn_not_active");
    if (turn.saturated) reject("source_capacity");
    let item;
    try { item = turn.items.get(params.callId); }
    catch {
      state.saturated = true; state.failureReason = "source_replay_unavailable";
      for (const waiter of [...state.waiters]) waiter.wake();
      reject(state.failureReason);
    }
    if (!item) reject("call_not_observed");
    if (item.retired) reject("call_completed");
    if (item.ambiguous) reject("call_ambiguous");
    if (item.tool !== params.tool) reject("tool_mismatch");
    const digest = require("node:crypto").createHash("sha256").update(canonical(params.arguments)).digest("hex");
    if (item.digest !== digest) reject("arguments_mismatch");
  };
  const awaitRegistration = () => {
    try { assertSource(); return Promise.resolve(); } catch (error) {
      // Only an absent item in an already observed matching active turn may
      // wait. Wrong identities, retired calls and capacity never wait.
      if (error.sourceReason !== "call_not_observed") return Promise.reject(error);
    }
    const state = ingress.mcpSources.get(connection);
    if (state.waiters.size >= 64) return Promise.reject(Object.assign(Error("MCP waiter capacity"),
      { sourceReason: "source_capacity" }));
    const now = () => require("node:perf_hooks").performance.now();
    const startedAt = now(), deadlineMs = 1000;
    return new Promise((resolve, reject) => {
      let timer, finished = false;
      const waiter = { threadId: params.threadId, turnId: params.turnId, callId: params.callId,
        wake: () => {
          if (finished) return;
          try {
            assertCurrent();
            if (now() - startedAt >= deadlineMs) {
              finish(Object.assign(Error("MCP registration deadline"), { sourceReason: "call_not_observed" }), "timed-out");
              return;
            }
            assertSource(); finish(null, "observed-after-wait");
          } catch (error) {
            if (error.sourceReason !== "call_not_observed") finish(error, "refused");
          }
        } };
      const finish = (error, outcome) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer); state.waiters.delete(waiter);
        signal.removeEventListener("abort", waiter.wake);
        registration = { outcome, waitedMs: Math.max(0, Math.floor(now() - startedAt)), deadlineMs };
        // Best-effort, content-free evidence distinguishes arrival from absence
        // within the deadline. Never log prompt text, arguments or credentials.
        try { connection.logger?.info("acp_mcp_source_registration", { safe: {
          threadId: params.threadId, turnId: params.turnId, callId: params.callId, ...registration,
          ...(error ? { reason: error.sourceReason ?? "source_retired" } : {}) } }); } catch {}
        if (error) reject(error); else resolve();
      };
      const onDeadline = () => {
        waiter.wake();
        // Timer delivery may be rounded early. Keep the monotonic deadline
        // authoritative and retain a timer until the request is settled.
        if (!finished) timer = setTimeout(onDeadline, Math.max(1, Math.ceil(deadlineMs - (now() - startedAt))));
      };
      state.waiters.add(waiter);
      try {
        signal.addEventListener("abort", waiter.wake, { once: true });
        timer = setTimeout(onDeadline, deadlineMs);
        waiter.wake(); // Register before rechecking: an arrival cannot be lost.
      } catch (error) { finish(error, "refused"); }
    });
  };
  return Promise.resolve().then(async () => {
    try { await awaitRegistration(); } catch (error) {
      return failure("mcp_source_unverified", error.sourceReason ?? "source_retired");
    }
    // The request ID is main-owned. Metadata cannot select a server request
    // ID or complete a decoder request through the renderer response route.
    const coreRequest = { id: "acp-mcp:" + JSON.stringify([params.threadId, params.turnId, params.callId]),
      method: "item/tool/call", params };
    const result = await ingress(connection, coreRequest, async (origin, args, coreWitnesses) => {
      await assertSource(); origin.assertCurrent();
      const current = origin.assertCurrent;
      return dispatch(Object.freeze({ ...origin, assertSource,
        assertCurrent: () => { current(); assertCurrent(); },
        acquireFollowUpTurnLease: (getCommittedTurnId) => {
          assertSource();
          return origin.acquireFollowUpTurnLease(getCommittedTurnId);
        },
        ...(typeof origin.inheritCodexProject === "function"
          ? { inheritCodexProject: async (providerThreadId) => {
              assertCurrent();
              return origin.inheritCodexProject(providerThreadId, assertConnectionCurrent);
            } }
          : {}) }), args,
        Object.freeze({ ...coreWitnesses, mcp: mcpIngress }));
    }, assertConnectionCurrent);
    return result ?? failure("core_request_consumed");
  }).finally(() => { retired = true; unobserve(); });
}

function authoritySource() {
  return `\nconst codexLinuxAcpCreateReplayIndex=${codexLinuxAcpCreateReplayIndex.toString()};\n${codexLinuxAcpReplayIndex.toString()}\n${codexLinuxAcpReplaySet.toString()}\n${codexLinuxAcpReplayMap.toString()}\n${coreIngress.toString()}\n${observeMcpSource.toString()}\n${allowCoreResponse.toString()}\n${sendCoreResponse.toString()}\n${observePlanApproval.toString()}\n${readVerifiedDecisionRecord.toString()}\n${verifyResolvedPendingEntry.toString()}\n${verifyResolvedPendingInput.toString()}\n${checkPlanApproval.toString()}\n${checkPlanFolderApproval.toString()}\n${explainPlanApproval.toString()}\nglobalThis.__codexLinuxAcpCheckPlanApprovalV1=checkPlanApproval;\nglobalThis.__codexLinuxAcpCheckPlanFolderApprovalV1=checkPlanFolderApproval;\nglobalThis.__codexLinuxAcpExplainPlanApprovalV1=explainPlanApproval;\nexports.codexLinuxAcpCoreIngressV1=coreIngress;\nglobalThis.__codexLinuxAcpCoreIngressV1=coreIngress;\n`;
}

function patchUtilityRelay(source) {
  const receive = /process\.parentPort\.on\("message",([\w$]+)=>\{let [\w$]+=[\w$]+\.parse\(\1\.data\),([\w$]+)=\1\.ports\[0\];/g;
  const open = /return ([\w$]+)\.set\(([\w$]+),([\w$]+)\),void ([\w$]+)\.once\("close",/g;
  const receives = [...source.matchAll(receive)], opens = [...source.matchAll(open)];
  if (receives.length !== 1 || opens.length !== 1 || receives[0][2] !== opens[0][4])
    throw Error("ACP native utility relay anchors are unavailable");
  return source.replace(receive, (match, event) => match.slice(0, -1) + `,codexAcpRelayPort=${event}.ports[1];`)
    .replace(open, (_, registry, host, owner, ownerPort) =>
      `return ${registry}.set(${host},${owner}),${host}==="local"&&codexAcpUtilityRelay.bind(codexAcpRelayPort,()=>${owner}.host?.connection,${ownerPort}),void ${ownerPort}.once("close",`);
}

function patchMainRelay(source) {
  const open = /([\w$]+)\.worker\.postMessage\(\{type:"open-connection",hostId:([\w$]+)\},\[([\w$]+)\.port2\]\)/g;
  const bind = /([\w$]+)\.openConnection\(this\.hostId,this\.desktop\);/g;
  if ([...source.matchAll(open)].length !== 1 || [...source.matchAll(bind)].length !== 1)
    throw Error("ACP native Desktop relay anchors are unavailable");
  return source.replace(open, (_, host, hostId, channel) =>
    `${host}.worker.postMessage({type:"open-connection",hostId:${hostId}},[${channel}.port2,...codexAcpMainRelay.createPort(${hostId},${host}.exit.signal,${channel}.port1)])`)
    .replace(bind, (match) => match + "codexAcpMainRelay.bind(this);");
}

function applyCoreIngressSource(source) {
  if (["/*codexLinuxAcpCoreIngressV1*/", "/*codexLinuxAcpCoreIngressV2*/"].some(marker => source.includes(marker)))
    throw Error("stale ACP core ingress injection");
  if (source.includes(MARKER)) {
    recordStrategy("acp-task-core-origin", "already-applied");
    return source;
  }
  // Semantic main decoder boundary, before all internal handlers and broadcast.
  const observeServerRequestArgs = String.raw`\(([$\w]+)(?:,[^()]*?(?:\([^()]*\)[^()]*?)*)?\)`;
  const pattern = new RegExp(
    `this\\.requestUserInputAutoResolution\\.observeServerRequest${observeServerRequestArgs};for\\(let\\{methods:([$\\w]+),handler:([$\\w]+)\\}of this\\.internalServerRequestHandlers\\)`,
    "g",
  );
  const matches = [...source.matchAll(pattern)];
  // Current rspack bundles put the same upstream observations in the
  // iterable's comma expression immediately before the handler loop.
  const rspackPattern = new RegExp(
    `for\\(let\\{methods:([$\\w]+),handler:([$\\w]+)\\}of\\(([^;]{0,2000}?this\\.requestUserInputAutoResolution\\.observeServerRequest${observeServerRequestArgs},)this\\.internalServerRequestHandlers\\)\\)`,
    "g",
  );
  const rspackMatches = [...source.matchAll(rspackPattern)];
  const notificationPattern = /this\.requestUserInputAutoResolution\.observeServerNotification\(([$\w]+)\)/g;
  const notifications = [...source.matchAll(notificationPattern)];
  // The response handler removes user verification first; upstream 26.1002
  // dropped the getBackendResponseRouting prelude and added a third parameter.
  // Bind the handler name plus the first-call removal, tolerating arity drift.
  const responsePattern = /async handleClientResponse\(([$\w]+)(?:,[$\w]+){1,2}\)\{this\.userVerification\.remove\(\1\.id\)/g;
  const responses = [...source.matchAll(responsePattern)];
  if (matches.length + rspackMatches.length !== 1 || responses.length !== 1 || notifications.length !== 1) {
    recordStrategy("acp-task-core-origin", "none");
    return source;
  }
  const split = source.includes('process.parentPort.on("message"') && source.includes('"open-connection"');
  if (split) source = patchUtilityRelay(source);
  const observe = (request, kind) => split
    ? `codexAcpUtilityRelay.observe(this,${request},"${kind}")`
    : `observePlanApproval(this,${request}${kind === "response" ? ",true" : ""})`;
  const match = matches[0] ?? rspackMatches[0], request = matches.length ? match[1] : match[4];
  const injection = `let codexAcpCoreWork=coreIngress(this,${request},(origin,args,witnesses)=>${split
    ? `codexAcpUtilityRelay.dispatch(this,${request})`
    : 'globalThis.__codexLinuxAcpCoreDispatchV1?.(origin,args,witnesses)??Promise.reject(Error("ACP main dispatch unavailable"))'});if(codexAcpCoreWork!==null){let codexAcpConnection=this.connection;codexAcpCoreWork.then(result=>sendCoreResponse(this,${request},result,codexAcpConnection)).catch(()=>{});return{routeKind:\`server_request_internal\`,method:${request}.method}}`;
  const requestHook = matches.length
    ? match[0].replace(";for(", () => `;${observe(request, "request")};${injection}for(`)
    : `${match[3].slice(0, -1)};${observe(request, "request")};${injection}for(let{methods:${match[1]},handler:${match[2]}}of this.internalServerRequestHandlers)`;
  const replaced = source.replace(match[0], () => requestHook)
    .replace(notifications[0][0], () => `(${observe(notifications[0][1], "notification")},observeMcpSource(this,${notifications[0][1]}),${notifications[0][0]})`)
    .replace(responses[0][0], () => responses[0][0].replace("{", () => `{if(!allowCoreResponse(this,${responses[0][1]}))return;${observe(responses[0][1], "response")};`));
  recordStrategy("acp-task-core-origin", "upstream");
  return replaced + `\n/*${MARKER}*/` + authoritySource() + (split
    ? `\nconst codexAcpUtilityRelay=(${createAcpNativeUtilityRelay.toString()})(observePlanApproval);\n` : "");
}

function applyMcpIngressSource(source, bootstrapName) {
  if (source.includes(MCP_MARKER)) {
    recordStrategy("acp-task-mcp-origin", "already-applied");
    return source;
  }
  if (source.includes("/*codexLinuxAcpMcpIngressV1*/")) throw Error("stale ACP MCP ingress injection");
  const escaped = bootstrapName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const imports = [...source.matchAll(new RegExp(`([$\\w]+)=require\\(["\x60]\\./${escaped}["\x60]\\)`, "g"))];
  const pattern = /async callDynamicAppTool\(([$\w]+),([$\w]+)\)\{return \2\.throwIfAborted\(\),/g;
  const matches = [...source.matchAll(pattern)];
  const rspackPattern = /async callDynamicAppTool\(([$\w]+),([$\w]+)\)\{var [$\w]+(?:,[$\w]+)*;return\(\2\.throwIfAborted\(\),/g;
  // Official 26.1218 decides the codex_app namespace through an inline function
  // expression instead of a named predicate, so the operand of `null!=` is no
  // longer a bare identifier call. Keep the namespace prelude and the manager
  // control lookup that follows it as the identifying anchors.
  const splitRspackPattern = /async callDynamicAppTool\(([$\w]+),([$\w]+)\)\{var [$\w]+(?:,[$\w]+)*;if\(\2\.throwIfAborted\(\),\("codex_app"===\1\.params\.namespace\|\|null==\1\.params\.namespace\)&&null!=[\s\S]{0,4000}?\(\1\.params\)\)\{let [$\w]+=this\.hostAppServerManagers\.getCurrent\(\1\.hostId\)\?\.resource\?\.control;/g;
  const rspackMatches = source.includes("exports.modules={")
    ? [...source.matchAll(rspackPattern), ...source.matchAll(splitRspackPattern)] : [];
  const legacy = imports.length === 1 && matches.length === 1 && rspackMatches.length === 0;
  const rspack = imports.length === 0 && matches.length === 0 && rspackMatches.length === 1;
  if ((!legacy && !rspack) || !source.includes("getLocalAppServerClient(){")) {
    recordStrategy("acp-task-mcp-origin", "none");
    return source;
  }
  const match = legacy ? matches[0] : rspackMatches[0], request = match[1], signal = match[2];
  const split = rspack && splitRspackPattern.test(source);
  if (split) source = patchMainRelay(source);
  const ingress = legacy ? `${imports[0][1]}.codexLinuxAcpCoreIngressV1` :
    split ? "coreIngress" : "globalThis.__codexLinuxAcpCoreIngressV1";
  const connection = split ? "codexAcpMainRelay.connection(this.getLocalAppServerClient())" : "this.getLocalAppServerClient()";
  const injected = `${rspack ? `${signal}.throwIfAborted();` : ""}let codexAcpMcpWork=mcpIngress(()=>${connection},${request},${signal},(origin,args,witnesses)=>globalThis.__codexLinuxAcpCoreDispatchV1?.(origin,args,witnesses)??Promise.reject(Error("ACP main dispatch unavailable")),${ingress});if(codexAcpMcpWork!==null)return await codexAcpMcpWork;`;
  recordStrategy("acp-task-mcp-origin", "upstream");
  return source.replace(match[0], () => match[0].replace("{", `{${injected}`)) +
    `\n/*${MCP_MARKER}*/${mcpIngress.toString()}\n` + (split ? authoritySource() +
    `\nconst codexAcpMainRelay=(${createAcpNativeMainRelay.toString()})(observePlanApproval,observeMcpSource,coreIngress);\n` : "");
}

function applyMcpIngress(extractedDir) {
  const dir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(dir)) {
    recordStrategy("acp-task-mcp-origin", "none");
    return { matched: 0, changed: 0, reason: "main assets absent" };
  }
  const assets = fs.readdirSync(dir).filter((name) => /^[\w-]+\.js$/.test(name))
    .map((name) => ({ name, source: fs.readFileSync(path.join(dir, name), "utf8") }));
  const core = assets.filter(({ source }) => source.includes(MARKER) &&
    source.includes("exports.codexLinuxAcpCoreIngressV1=coreIngress;"));
  const main = assets.filter(({ source }) => source.includes("async callDynamicAppTool("));
  if (core.length !== 1 || main.length !== 1) {
    recordStrategy("acp-task-mcp-origin", "none");
    return { matched: main.length, changed: 0,
      reason: "MCP ingress or private core export not unique" };
  }
  const [{ name, source }] = main, patched = applyMcpIngressSource(source, core[0].name);
  if (patched === source) {
    recordStrategy(
      "acp-task-mcp-origin",
      source.includes(MCP_MARKER) ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0,
      reason: source.includes(MCP_MARKER) ? null : "MCP ingress anchors not unique" };
  }
  fs.writeFileSync(path.join(dir, name), patched);
  recordStrategy("acp-task-mcp-origin", "upstream");
  return { matched: 1, changed: 1 };
}

function applyCoreIngress(extractedDir) {
  const dir = path.join(extractedDir, ".vite", "build");
  if (!fs.existsSync(dir)) {
    recordStrategy("acp-task-core-origin", "none");
    return { matched: 0, changed: 0, reason: "main assets absent" };
  }
  // Discover the main decoder by its semantic anchor; the owning Rolldown
  // chunk name changes between signed releases.
  const matches = fs.readdirSync(dir).filter((name) => /^[\w-]+\.js$/.test(name))
    .map((name) => ({ name, source: fs.readFileSync(path.join(dir, name), "utf8") }))
    .filter(({ source }) => source.includes("this.requestUserInputAutoResolution.observeServerRequest("));
  if (matches.length !== 1) {
    recordStrategy("acp-task-core-origin", "none");
    return { matched: matches.length, changed: 0, reason: "core ingress asset not unique" };
  }
  const { name, source } = matches[0], patched = applyCoreIngressSource(source);
  if (patched === source) {
    recordStrategy(
      "acp-task-core-origin",
      source.includes(MARKER) ? "already-applied" : "none",
    );
    return { matched: 1, changed: 0, reason: source.includes(MARKER) ? null : "core ingress anchor not unique" };
  }
  fs.writeFileSync(path.join(dir, name), patched);
  recordStrategy("acp-task-core-origin", "upstream");
  return { matched: 1, changed: 1 };
}

module.exports = { observePlanApproval, checkPlanApproval, checkPlanFolderApproval, explainPlanApproval, coreIngress, mcpIngress, observeMcpSource, allowCoreResponse, sendCoreResponse, applyCoreIngressSource,
  applyMcpIngressSource, descriptors: [{
  id: "acp-task-core-origin", phase: "extracted-app:post-webview", order: 20769,
  ciPolicy: "optional", apply: applyCoreIngress,
  status: (r) => ({ status: r?.changed ? "applied" : r?.matched && !r?.reason ? "already-applied" : "skipped-optional", reason: r?.reason ?? null }),
}, {
  id: "acp-task-mcp-origin", phase: "extracted-app:post-webview", order: 20770,
  ciPolicy: "optional", apply: applyMcpIngress,
  status: (r) => ({ status: r?.changed ? "applied" : r?.matched && !r?.reason ? "already-applied" : "skipped-optional", reason: r?.reason ?? null }),
}] };
