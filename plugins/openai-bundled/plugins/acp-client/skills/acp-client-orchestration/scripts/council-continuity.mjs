// Offline routing evidence only. Host reads and grants must be refreshed before
// dispatch; a cache or caller-supplied snapshot never grants access.
import { createHash } from "node:crypto";
import { ROLES } from "./council-config.mjs";
const key = (s) => JSON.stringify([s?.agent, s?.model, s?.["reasoning-effort"]]);
const tuple = (s) => ({ agent: s.agentKind, model: s.modelId, "reasoning-effort": s.effortId });
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const text = (v) => typeof v === "string" && v.length > 0 && v.length <= 4096;
const family=role=>["investigator","planner","architect","workhorse"].includes(role)?"producer":role;
const producers = new Set(["investigator", "planner", "architect", "workhorse"]);
const SUPPORTED_TARGET_MODES = new Set(["read-only", "isolated-worktree", "current-branch"]);

// Legacy implementation slices are writes. Explicit assignments carry their own effects.
const legacyRoleWrite = (input, role) =>
  role === "workhorse" && (input.outcome === "implement" || input.slices?.length > 0);

export function assignmentWrites(input, row) {
  return row.effects === undefined ? legacyRoleWrite(input, row.role)
    : Array.isArray(row.effects) && row.effects.includes("write");
}

export function needsWriteTarget(input, role) {
  if (!Array.isArray(input.assignments)) return legacyRoleWrite(input, role);
  return input.assignments.some(row => row?.role === role && assignmentWrites(input, row));
}

// Only a role whose every assignment writes may drop its read-only seats and
// sessions up front. A mixed role keeps them for its read assignments.
export function everyAssignmentWrites(input, role) {
  if (!Array.isArray(input.assignments)) return legacyRoleWrite(input, role);
  const rows = input.assignments.filter(row => row?.role === role);
  return rows.length > 0 && rows.every(row => assignmentWrites(input, row));
}

export function sessionSatisfiesRoleAccess(session, role, input = {}) {
  return Object.hasOwn(ROLES, role) && SUPPORTED_TARGET_MODES.has(session?.targetMode) &&
    (!everyAssignmentWrites(input, role) || session.targetMode !== "read-only");
}

export function targetModeCovered(grantMode, sessionMode) {
  if (!SUPPORTED_TARGET_MODES.has(grantMode) || !SUPPORTED_TARGET_MODES.has(sessionMode)) {
    return false;
  }
  if (grantMode === sessionMode) return true;
  return ["isolated-worktree", "current-branch"].includes(grantMode) && sessionMode === "read-only";
}

export function continuitySnapshotUsable(session, input) {
  const c = input.continuity;
  const history = session?.continuity?.history;
  const grant = input.grant?.agents?.find((g) => g.kind === session?.agentKind &&
    g.modelId === session?.modelId && g.effortId === session?.effortId);
  return !!(c && session?.parentTaskId === input.threadId && session.projectRoot === c.projectRoot &&
    session.status === "running" && session.progress?.status === "idle" &&
    session.lastActivity?.stage === "complete" && session.continuity?.version === 1 &&
    text(session.continuity.lineageId) && Array.isArray(history) && history.length > 0 && history.length <= 64 &&
    text(history.at(-1).sourceRevision) &&
    Array.isArray(session.continuity.rolesSeen) && session.continuity.rolesSeen.length > 0 &&
    session.continuity.rolesSeen.every((r) => family(r) === family(history.at(-1).role)) &&
    grant && targetModeCovered(grant.targetMode, session?.targetMode) &&
    grant.catalogRevision === session.catalogRevision &&
    grant.runtimeRevision === session.runtimeRevision);
}

function routeDemandContinuity(resolved,config,input,sessions) {
 const c=input.continuity;
 for(const [role,block] of Object.entries(resolved.roles)){
  if (!block.usable) continue;
  const eligible=block.selection.filter(r=>!["rejected","skipped"].includes(r.status));
  const incumbents=sessions.filter(s=>s.continuity.history.at(-1).role===role&&s.continuity.history.at(-1).phaseId===c.phaseIds[role]&&sessionSatisfiesRoleAccess(s,role,input)&&eligible.some(r=>key(r.seat)===key(tuple(s))));
  if(incumbents.length>block.width||new Set(incumbents.map(s=>key(tuple(s)))).size!==incumbents.length)
    return {ok:false,errors:[`${role}: ambiguous same-phase incumbents`],dispatchBlocked:true};
  const busy=input.continuity.sessions.filter(s=>s.parentTaskId===input.threadId&&s.projectRoot===c.projectRoot&&
    ["running","starting","cancelling","reconciliation-required"].includes(s.status)&&!continuitySnapshotUsable(s,input)&&s.continuity?.history?.at(-1)?.role===role);
  const occupied=seat=>busy.filter(s=>key(tuple(s))===key(seat));
  const pinned=incumbents.map(s=>eligible.find(r=>key(r.seat)===key(tuple(s))).seat);
  // Lock incumbents and the authorized ranked pool before considering
  // availability. A busy reviewer keeps their place and queues.
  const rest=eligible.map(r=>r.seat).filter(seat=>!pinned.some(p=>key(p)===key(seat)))
    .slice(0,block.width-pinned.length);
  const judge=role==="critic"||role==="code-reviewer";
  block.candidates=judge ? [...pinned,...rest]
    : [...pinned,...rest.filter(s=>!occupied(s).length),...rest.filter(s=>occupied(s).length)];
  block.sessionChoices=block.candidates.map(seat=>{
    const existing=incumbents.find(s=>key(tuple(s))===key(seat));
    const compatible=sessions.filter(s=>key(tuple(s))===key(seat)&&sessionSatisfiesRoleAccess(s,role,input)&&config.roles[role]["reuse-from"]?.includes(s.continuity.history.at(-1).role));
    const reused=existing??(compatible.length===1?compatible[0]:null),busyRows=occupied(seat);
    return {seat,childId:reused?.childId??null,action:busyRows.length?"queue":reused?"continue":"create",busyChildIds:busyRows.map(s=>s.childId),
      contextRefreshRequired:!!reused&&reused.continuity.history.at(-1).sourceRevision!==c.sourceRevision,sourceRevision:c.sourceRevision,
      reason:busyRows.length?"eligible tuple has an unresolved active assignment":existing?"healthy eligible same-phase incumbent":reused?"configured compatible producer transition":"no unique healthy compatible session"};
  });
  block.seats=block.sessionChoices.filter(c=>c.action!=="queue").slice(0,block["parallel-agents"]).map(c=>c.seat);
  block.runnableCount=block.sessionChoices.filter(c=>c.action!=="queue").length;
  block.standby=block.candidates.filter(s=>!block.seats.some(p=>key(p)===key(s)));
  block.selectionReason=judge ? "healthy incumbent, then ranked reviewers including busy seats"
    : "healthy incumbent, available ranked tuples, then queued eligible tuples";
 }
 return {...resolved,continuity:{version:1,sourceRevision:c.sourceRevision,objectiveId:c.objectiveId,projectRoot:c.projectRoot,
   configDigest:hash(config.roles),briefDigest:c.briefDigest}};
}

export function routeContinuity(resolved, config, input) {
  const c = input.continuity;
  if (c === undefined) return resolved;
  if (!text(c?.projectRoot) || !text(c.objectiveId) || !text(c.sourceRevision) || !text(c.briefDigest) ||
      !c.phaseIds || typeof c.phaseIds !== "object" || Array.isArray(c.phaseIds) ||
      !Array.isArray(c.sessions) || c.sessions.length > 128 ||
      c.sessions.some((s) => !text(s?.childId)) || new Set(c.sessions.map((s) => s.childId)).size !== c.sessions.length) {
    return { ok: false, errors: ["invalid bounded continuity context"], dispatchBlocked: true };
  }
  const sessions = c.sessions.filter((s) => continuitySnapshotUsable(s, input))
    .sort((a, b) => a.childId.localeCompare(b.childId));
  if(input.version===3)return routeDemandContinuity(resolved,config,input,sessions);
  for (const [role, block] of Object.entries(resolved.roles)) {
    if (!block.usable) continue;
    const eligible = block.selection.filter((r) => !["rejected", "skipped", "quorum-blocked"].includes(r.status));
    const incumbents = sessions.filter((s) => {
      const prior = s.continuity.history.at(-1);
      return prior.role === role && prior.phaseId === c.phaseIds[role] &&
        sessionSatisfiesRoleAccess(s, role, input) &&
        eligible.some((r) => key(r.seat) === key(tuple(s)));
    });
    // Ambiguous incumbents must not silently select one of two writers.
    if (incumbents.length > block["parallel-agents"] || new Set(incumbents.map((s) => key(tuple(s)))).size !== incumbents.length) {
      return { ok: false, errors: [`${role}: ambiguous same-phase incumbents`], dispatchBlocked: true };
    }
    const pinned = incumbents.map((s) => eligible.find((r) => key(r.seat) === key(tuple(s))).seat);
    block.seats = [...pinned, ...block.seats.filter((s) => !pinned.some((p) => key(p) === key(s)))].slice(0, block["parallel-agents"]);
    block.sessionChoices = block.seats.map((seat) => {
      const existing = incumbents.find((s) => key(tuple(s)) === key(seat));
      const compatible = sessions.filter((s) => key(tuple(s)) === key(seat) &&
        sessionSatisfiesRoleAccess(s, role, input) && config.roles[role]["reuse-from"]?.includes(s.continuity.history.at(-1).role));
      const reused = existing ?? (compatible.length === 1 ? compatible[0] : null);
      return { seat, childId: reused?.childId ?? null, action: reused ? "continue" : "create",
        contextRefreshRequired: !!reused && reused.continuity.history.at(-1).sourceRevision !== c.sourceRevision,
        priorSourceRevision: reused?.continuity.history.at(-1).sourceRevision ?? null,
        sourceRevision: c.sourceRevision,
        reason: existing ? "healthy eligible same-phase incumbent" : reused ? "ranked destination tuple; configured producer transition" : "no unique compatible healthy session" };
    });
    if (pinned.length) {
      block.selectionReason = "retain eligible same-phase incumbents, then rank";
      block.candidates = [...pinned, ...eligible.map((row) => row.seat)
        .filter((seat) => !pinned.some((p) => key(p) === key(seat)))].slice(0, block.width);
      block.availableSeats = block.seats;
      block.standby = block.candidates.filter((seat) => !block.seats.some((s) => key(s) === key(seat)));
      for (const row of eligible) {
        row.status = block.seats.some((s) => key(s) === key(row.seat)) ? "selected"
          : block.standby.some((s) => key(s) === key(row.seat)) ? "standby" : "beyond-width";
        row.reason = row.status === "selected" ? block.selectionReason : row.status === "standby"
          ? "outside continuity-adjusted dispatch" : "outside continuity-adjusted width";
      }
    }
  }
  const identity = { threadId: input.threadId, projectRoot: c.projectRoot, objectiveId: c.objectiveId,
    configDigest: hash(config.roles), briefDigest: c.briefDigest, sourceRevision: c.sourceRevision };
  const cache = c.cache;
  const now = Date.now();
  const reuse = cache?.version === 1 && Number.isFinite(cache.savedAt) && cache.savedAt <= now &&
    now - cache.savedAt < 24 * 60 * 60 * 1000 && Object.entries(identity).every(([k, v]) => cache[k] === v) &&
    Array.isArray(cache.evidenceRefs) && cache.evidenceRefs.length <= 64 && cache.evidenceRefs.every(text);
  resolved.continuity = { reuseScouting: reuse, reason: reuse ? "unchanged context; current eligibility recomputed" : "context changed, expired or absent",
    cache: { version: 1, ...identity, savedAt: now, evidenceRefs: reuse ? cache.evidenceRefs : [] },
    rejectedSessions: c.sessions.filter((s) => !sessions.includes(s)).map((s) => s.childId),
    evidenceBoundary: "references only; re-read host session and current grant before each send" };
  return resolved;
}

// Construct a bounded handoff without copying the entire conversation. This is
// context for a NEW admitted writer, never an access escalation or safe replay.
export function writerHandoff({ objective, sourceRevision, acceptedArtifacts, ownedPaths, acceptance }) {
  if (![objective, sourceRevision, acceptance].every(text) || !Array.isArray(acceptedArtifacts) ||
      !acceptedArtifacts.length || acceptedArtifacts.length > 32 || !acceptedArtifacts.every(text) ||
      !Array.isArray(ownedPaths) || !ownedPaths.length || ownedPaths.length > 64 ||
      !ownedPaths.every((p) => text(p) && !p.startsWith("/") && !p.includes("\\") &&
        p.split("/").every((part) => part && part !== "." && part !== ".." && part !== ".git"))) {
    throw new Error("invalid bounded writer handoff");
  }
  return { version: 1, objective, sourceRevision, acceptedArtifacts, ownedPaths, acceptance,
    executionAuthorized: false, requiresFreshAdmittedWriter: true, automaticReplay: false };
}
