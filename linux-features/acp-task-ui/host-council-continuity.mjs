import {classifyDeclaredCouncil} from "./host-council-demand.mjs";
import { classifyDeliveryProof, isOutputInvalidatedFailure, isPreWritePromptRefusalFailure,
  latestSubmittedPrompt } from "./host-recovery-policy.mjs";

// Role metadata records host-accepted dispatches, never permission or a verdict.
// Keep producer/judge ancestry permanently even when the display tail is bounded.
export const COUNCIL_ROLES = Object.freeze([
  "investigator", "planner", "architect", "workhorse", "critic", "code-reviewer",
]);
const COUNCIL_ROLE_NAMES = new Set(COUNCIL_ROLES);
const ROLE_PURPOSE_LABEL = /^\[(investigator|planner|architect|workhorse|critic|code-reviewer)\]\s+/;
const TASK_ROLE_PURPOSE_LABEL = /^\[task:(investigator|planner|architect|workhorse|critic|code-reviewer)\]\s+/;
const family=role=>["investigator","planner","architect","workhorse"].includes(role)?"producer":role;
const producers = new Set(COUNCIL_ROLES.slice(0, 4));
const text = (s) => typeof s === "string" && s.length > 0 && s.length <= 256 && !/[\x00-\x1f]/.test(s);

// Configured role membership is eligibility. Only a captured turn preference
// with a positive count records owner intent to use that role in this turn.
export function councilRoleIntent(preferences) {
  // A hand-authored value of another type must not substring-match a role.
  const requestedMainRoles = Array.isArray(preferences?.mainRoles) ? preferences.mainRoles : [];
  const mainRoles = COUNCIL_ROLES.filter(role => requestedMainRoles.includes(role) &&
    Number.isSafeInteger(preferences?.parallelAgents?.[role]) && preferences.parallelAgents[role] > 0);
  const enabledRoles = preferences && typeof preferences.parallelAgents === "object" &&
    preferences.parallelAgents !== null
    ? COUNCIL_ROLES.filter((role) => Number.isSafeInteger(preferences.parallelAgents[role]) &&
      preferences.parallelAgents[role] > 0 && !mainRoles.includes(role) &&
      (preferences.selectedMembers === undefined || preferences.selectedMembers[role]?.length > 0))
    : [];
  return { mode: enabledRoles.length || mainRoles.length ? "roles-enabled" : "unassigned", enabledRoles,
    ...(preferences?.mainRoles !== undefined ? { mainRoles } : {}) };
}

export function purposeLabelRole(label) {
  if (typeof label !== "string") return null;
  const role = ROLE_PURPOSE_LABEL.exec(label);
  if (role) return { role: role[1], form: "council" };
  const task = TASK_ROLE_PURPOSE_LABEL.exec(label);
  return task ? { role: task[1], form: "task" } : null;
}

// Missing member settings are the legacy project roster. An explicit empty
// list holds that role; it never turns a populated council into Main work.
export function councilMemberSelected(preferences, role, config) {
  return preferences?.selectedMembers === undefined ||
    (Array.isArray(preferences.selectedMembers?.[role]) && preferences.selectedMembers[role].some(member =>
      member.kind === config?.kind && member.modelId === config?.modelId && member.effortId === config?.effortId));
}

export function evaluateOwnerRoleIntent({ role = undefined, preferences = null, label = null, config = null,
  legacyRoleMembers = null } = {}) {
  const intent = councilRoleIntent(preferences);
  const labelRole = purposeLabelRole(typeof label === "string" ? label.trim() : label);
  if (labelRole?.form === "task") {
    return { ok: false, code: "council_role_intent_required",
      error: `[task:${labelRole.role}] cannot substitute for owner role intent; use a neutral unassigned label or enable that role for this turn`,
      intent };
  }
  if (role === undefined) {
    // A tuple outside the owner's active role selections remains unassigned
    // regardless of its access mode. Membership in an enabled or Main-owned
    // role still cannot be bypassed by omitting the role.
    const members = preferences?.selectedMembers ?? legacyRoleMembers;
    const memberOfOwnedRole = members && [...intent.enabledRoles, ...(intent.mainRoles ?? [])].some(role =>
      Array.isArray(members[role]) && members[role].some(member => member.kind === config?.kind &&
        member.modelId === config?.modelId && member.effortId === config?.effortId));
    if (config && members && intent.mode === "roles-enabled" &&
        memberOfOwnedRole) {
      return { ok: false, code: "council_role_intent_required",
        error: "the owner selected members by council role; supply an enabled role and its exact selected tuple", intent };
    }
    if (labelRole?.form === "council") {
      return { ok: false, code: "council_role_intent_required",
        error: `[${labelRole.role}] is a council role label, not an assignment; omit it for an unassigned contribution or enable that role for this turn`,
        intent };
    }
    return { ok: true, intent };
  }
  if (!COUNCIL_ROLE_NAMES.has(role)) {
    return { ok: false, code: "council_role_intent_required",
      error: "the requested council role is invalid", intent };
  }
  if (intent.mainRoles?.includes(role)) {
    return { ok: false, code: "council_role_owned_by_main",
      error: `the owner assigned ${role} to Main for this turn; do not dispatch an ACP agent for this role`, intent };
  }
  if (!intent.enabledRoles.includes(role)) {
    return { ok: false, code: "council_role_intent_required",
      error: `the owner selected ACP members without enabling the ${role} role for this turn; use an unassigned read-only contribution or enable that role`,
      intent };
  }
  if (config && !councilMemberSelected(preferences, role, config)) {
    return { ok: false, code: "council_member_not_selected",
      error: `the owner did not select this exact model and effort for the ${role} role this turn`, intent };
  }
  // A Workhorse must have write access. Preserve read-only use for other roles.
  // Honor valid isolated-worktree and supported current-checkout write modes.
  // Never grant or change permissions automatically.
  if (role === "workhorse" && config) {
    const writable = ["isolated-worktree", "current-branch"].includes(config.targetMode) ||
      config.assignedWorkspace?.access === "read-write";
    if (!writable) {
      const effective = config.targetMode ?? config.assignedWorkspace?.access ?? "read-only";
      return { ok: false, code: "workhorse_write_access_required",
        error: `workhorse: the selected Workhorse tuple (${config.kind} / ${config.modelId} / ${config.effortId}) has effective access '${effective}', but Workhorse requires an isolated-worktree or supported current-branch write target. Re-select the tuple with targetMode 'isolated-worktree' or 'current-branch' (or a writable assigned folder), or disable the Workhorse role for this turn. No permissions were changed automatically.`,
        intent };
    }
  }
  if (labelRole?.form === "council" && labelRole.role !== role) {
    return { ok: false, code: "council_role_intent_required",
      error: `the purpose label names ${labelRole.role} but the owner enabled ${role} for this assignment`,
      intent };
  }
  return { ok: true, intent };
}

function retainedReadTurn(child, role, sourceRevision) {
  const prior = child.continuity?.history?.at(-1), failure = child.lastFailure;
  const diagnostic = failure?.diagnostic, rpc = diagnostic?.agentSignals?.rpc;
  return child.agentKind === 'muse' && child.targetMode === 'read-only' && child.status === 'running' &&
    prior?.role === role && prior.sourceRevision === sourceRevision &&
    ['failed-unconfirmed', 'failed-after-response'].includes(child.lastActivity?.stage) &&
    failure?.promptMessageId === child.lastActivity?.messageId && diagnostic?.sessionRetained === true &&
    diagnostic.sessionClosed === false && diagnostic.reason === 'REMOTE_ERROR' &&
    rpc?.completion === 'failed' && rpc.sessionRetained === true;
}

function settledSameRoleFailure(child, role, sourceRevision, config, targetMode) {
  const prior = child.continuity?.history?.at(-1);
  const failure = child.lastFailure;
  const diagnostic = failure?.diagnostic;
  const prompt = latestSubmittedPrompt(child);
  if (child.status !== "running" || child.recoveryFence || isOutputInvalidatedFailure(child) ||
      prior?.role !== role || prior.sourceRevision !== sourceRevision ||
      child.targetMode !== targetMode || child.agentKind !== config.kind ||
      child.modelId !== config.modelId || child.effortId !== config.effortId ||
      prompt == null || prior.messageId !== prompt.messageId || child.lastActivity?.messageId !== prompt.messageId ||
      failure?.promptMessageId !== prompt.messageId ||
      diagnostic?.sessionRetained !== true || diagnostic.sessionClosed !== false ||
      diagnostic.agentSignals?.rpc?.completion === "unproved") return false;
  const proof = classifyDeliveryProof(child, prompt);
  return (child.lastActivity.stage === "failed-after-response" && proof === "observed") ||
    (child.lastActivity.stage === "failed-unconfirmed" && proof === "not-dispatched" &&
      isPreWritePromptRefusalFailure(diagnostic));
}

function freshlyResumedIdleSession(child, role, sourceRevision) {
  const prior = child.continuity?.history?.at(-1);
  const resume = child.resumeState;
  const lastPrompt = child.messages?.findLast(message => message.actor !== 'agent');
  return child.status === 'running' && child.progress?.status === 'idle' &&
    prior?.role === role && prior.sourceRevision === sourceRevision &&
    resume?.phase === 'open' && text(resume.attemptId) && text(resume.connectionId) &&
    resume.connectionId === child.binding?.connectionId && text(resume.lastPromptMessageId) &&
    resume.lastPromptMessageId === lastPrompt?.messageId;
}

// A bounded, read-only projection. Never borrow the session's last reply for
// another prompt, or interpret a reusable idle session as active work.
export function councilAssignments(record) {
  const messages = record.messages ?? [];
  const latestPrompt = messages.findLast((m) => m.actor !== "agent")?.messageId;
  return (record.continuity?.history ?? []).filter((assignment) =>
    assignment.childId !== undefined ? assignment.childId === record.childId :
      messages.some((m) => m.messageId === assignment.messageId && m.actor !== "agent")
  ).map((assignment) => {
    const activity = (record.activity ?? []).findLast((a) =>
      a.messageId === assignment.messageId && a.sourceTurnId === assignment.turnId);
    const index = messages.findIndex((m) => m.messageId === assignment.messageId && m.actor !== "agent");
    let reply = null;
    if (index >= 0) for (let i = index + 1; i < messages.length && messages[i].actor === "agent"; i++) {
      if (messages[i].text?.trim()) { reply = messages[i]; break; }
    }
    const current = assignment.messageId === latestPrompt;
    const failed = ["failed-unconfirmed", "failed-after-response", "write-denied"].includes(activity?.stage);
    const terminal = current && ["failed", "cancelled", "cancelling", "reconciliation-required"].includes(record.status);
    const settled = activity?.stage === "complete" && reply && !terminal &&
      (!current || record.status === "succeeded" || record.status === "running" && record.progress?.status === "idle");
    return { ...assignment, stage: activity?.stage ?? null, current,
      state: settled ? "reply-ready" : "unavailable",
      reason: settled ? "Complete reply stored for this prompt" : failed ? activity.stage
        : terminal ? record.status : "Operation evidence unavailable or no complete reply",
      replyMessageId: reply?.messageId ?? null };
  });
}

export function validateContinuity(value) {
  if (value === undefined) return;
  if (value?.version !== 1 || !text(value.lineageId) ||
      !Array.isArray(value.rolesSeen) || !value.rolesSeen.length ||
      value.rolesSeen.some((r) => !COUNCIL_ROLES.includes(r)) ||
      new Set(value.rolesSeen).size !== value.rolesSeen.length ||
      !Array.isArray(value.history) || !value.history.length || value.history.length > 64 ||
      value.history.some((row) => !value.rolesSeen.includes(row?.role) ||
        !text(row.phaseId) || !text(row.sourceRevision) || !text(row.messageId) ||
        !text(row.turnId) || row.childId !== undefined && !text(row.childId) || !Number.isFinite(Date.parse(row.at))) ||
      value.rolesSeen.some((r) => producers.has(r)) && value.rolesSeen.some((r) => !producers.has(r))) {
    throw new Error("invalid council continuity provenance");
  }
}

export function nextContinuity(previous, assignment, { childId, messageId, turnId, at }) {
  validateContinuity(previous);
  if (!assignment) return previous;
  if (!COUNCIL_ROLES.includes(assignment.role) || !text(assignment.phaseId) ||
      !text(assignment.sourceRevision)) throw new Error("invalid council role assignment");
  const result = { version: 1, lineageId: previous?.lineageId ?? childId,
    rolesSeen: [...new Set([...(previous?.rolesSeen ?? []), assignment.role])],
    history: [...(previous?.history ?? []), { role: assignment.role,
      phaseId: assignment.phaseId, sourceRevision: assignment.sourceRevision,
      childId, messageId, turnId, at }].slice(-64) };
  validateContinuity(result);
  if(new Set(result.rolesSeen.map(family)).size!==1)throw new Error("producer, Critic and Code Reviewer families stay separate");
  return result;
}

// Config and current grants are loaded by the host, never supplied by a caller.
// Ranking is enforced by the round coordinator; this gate enforces compatibility.
export function checkRoleAssignment({ role, phaseId, sourceRevision, child, roles, config, targetMode = child?.targetMode }) {
  if (!COUNCIL_ROLES.includes(role) || !text(phaseId) || !text(sourceRevision)) {
    throw new Error("council role requires a valid role, phase ID and source revision");
  }
  const declaration=classifyDeclaredCouncil({ok:true,roles});
  if(declaration.held || declaration.state==="empty")throw new Error("council role needs a valid populated declaration");
  const block = roles?.[role];
  // The effective roster already removes off and Main-owned roles. A zero
  // quorum makes a role optional and its exact granted seats remain usable.
  if (!block || !block.seats.some((seat) =>
    seat.agent === config.kind && seat.model === config.modelId && seat["reasoning-effort"] === config.effortId)) {
    throw new Error("exact tuple is not configured for the requested council role");
  }
  if (role === "workhorse" && !["isolated-worktree", "current-branch"].includes(targetMode)) {
    const tuple = config ? `${config.kind} / ${config.modelId} / ${config.effortId}` : "the selected Workhorse tuple";
    const effective = targetMode ?? config?.targetMode ?? config?.assignedWorkspace?.access ?? "read-only";
    const granted = config?.targetMode ?? config?.assignedWorkspace?.access ?? targetMode ?? "read-only";
    const err = new Error(`workhorse: the selected Workhorse tuple ${tuple} has effective access '${effective}' with granted access '${granted}', but Workhorse requires an isolated-worktree or supported current-branch write target. Re-select the tuple with targetMode 'isolated-worktree' or 'current-branch' (or a writable assigned folder), or dispatch this tuple unassigned with its current read-only access. No permissions were changed automatically.`);
    err.code = "workhorse_write_access_required";
    throw err;
  }
  // Also enforce the grant's stored access: a caller-supplied writable targetMode
  // must not mask a read-only grant. Honor valid isolated-worktree and supported
  // current-checkout write modes; read-only is preserved for other roles.
  if (role === "workhorse" && config && !["isolated-worktree", "current-branch"].includes(config.targetMode) &&
      config.assignedWorkspace?.access !== "read-write") {
    const tuple = `${config.kind} / ${config.modelId} / ${config.effortId}`;
    const effective = config.targetMode ?? config.assignedWorkspace?.access ?? "read-only";
    const err = new Error(`workhorse: the selected Workhorse tuple ${tuple} is granted read-only access '${effective}', but Workhorse requires write access. Re-select the tuple with targetMode 'isolated-worktree' or a supported 'current-branch' write target, or disable the Workhorse role for this turn. No permissions were changed automatically.`);
    err.code = "workhorse_write_access_required";
    throw err;
  }
  if (child) {
    validateContinuity(child.continuity);
    if (!child.continuity && (role !== "investigator" || targetMode !== "read-only" || child.targetMode !== "read-only")) {
      throw new Error("unassigned session can only be reused as a read-only investigator");
    }
    if ((child.lastActivity?.stage !== "complete" && !retainedReadTurn(child, role, sourceRevision) &&
        !settledSameRoleFailure(child, role, sourceRevision, config, targetMode) &&
        !freshlyResumedIdleSession(child, role, sourceRevision)) || child.progress?.status !== "idle") {
      throw new Error("council reuse requires a complete operation and a healthy idle session");
    }
    if (child.continuity) {
      const seen = child.continuity.rolesSeen;
      if (seen.some((r) => family(r) !== family(role))) {
        throw new Error("producer and judge lineage cannot be mixed");
      }
      const prior = child.continuity.history.at(-1);
      if (prior.role !== role && !block["reuse-from"]?.includes(prior.role)) {
        throw new Error("producer role transition is not explicitly configured");
      }
    }
  }
  return { role, phaseId, sourceRevision };
}
