#!/usr/bin/env node
// Offline council planning and evidence checks. No providers, admission writes,
// child creation or Git effects. Supplied snapshots are evidence to inspect,
// never capabilities: the host must recheck the live grant before every send.
import * as adapters from "./council-adapters.mjs";
import * as obligations from "./council-obligations.mjs";
import * as judgment from "./council-judgment.mjs";
import { routeContinuity, continuitySnapshotUsable, everyAssignmentWrites,
  assignmentWrites } from "./council-continuity.mjs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadCouncilDirectory, parseCouncilConfig, parseCouncilRolePolicy, CONFIG_VERSION, ROLE_NAMES } from "./council-config.mjs";

import { classifyEffectiveCouncil, demandWaves as computeDemandWaves, scheduleDemandWaves,
  seatConcurrencyKey } from "./council-demand.mjs";

const text = (value) => typeof value === "string" && value.trim().length > 0;
const seatKey = (seat) => JSON.stringify([seat?.agent, seat?.model, seat?.["reasoning-effort"]]);
const sameSeat = (left, right) => seatKey(left) === seatKey(right);
const artifactBinding = (artifact) => artifact ? JSON.stringify([artifact.sha256, artifact.bytes,
  artifact.baseRevision, artifact.sourceRevision, artifact.contextDigest]) : null;
const validArtifact = (artifact) => artifact && /^[a-f0-9]{64}$/.test(artifact.sha256 ?? "") &&
  Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0 && text(artifact.baseRevision) &&
  text(artifact.sourceRevision) && /^[a-f0-9]{64}$/.test(artifact.contextDigest ?? "") && artifact.complete === true;
const producersOf = (artifact) => artifact?.producers !== undefined
  ? (Array.isArray(artifact.producers) ? artifact.producers : [])
  : [{ childId: artifact?.producerChildId, seat: artifact?.producerSeat, complete: true }];
const failure = (...errors) => ({ ok: false, readyToClose: false, dispatchBlocked: true, errors });
const TIERS = ["trivial", "bounded", "council-worthy"];
const ROLE_NOT_ENABLED_THIS_TURN = "ROLE_NOT_ENABLED_THIS_TURN";
const ZERO_DEMAND_ZERO_CAPACITY = "ZERO_DEMAND_ZERO_CAPACITY";
const ZERO_DEMAND = "ZERO_DEMAND";
const NO_ELIGIBLE_SEAT = "NO_ELIGIBLE_SEAT";
const INSUFFICIENT_ELIGIBLE_COVERAGE = "INSUFFICIENT_ELIGIBLE_COVERAGE";

// Mirror the host's councilRoleIntent predicate exactly. Configured width and
// parallel-agents are ceilings, not owner intent: only a captured turn
// preference with a positive safe-integer count enables a role for this turn.
export function councilRoleIntent(preferences) {
  // Mirror the host predicate: a Main-owned role also needs a positive
  // safe-integer parallel count in the captured turn preferences.
  // The host grant validates an array here, so a hand-authored value of
  // another type must not substring-match a role or throw.
  const requestedMainRoles = Array.isArray(preferences?.mainRoles) ? preferences.mainRoles : [];
  const mainRoles = ROLE_NAMES.filter((role) => requestedMainRoles.includes(role) &&
    Number.isSafeInteger(preferences?.parallelAgents?.[role]) && preferences.parallelAgents[role] > 0);
  const enabledRoles = preferences && typeof preferences.parallelAgents === "object" &&
    preferences.parallelAgents !== null
    ? ROLE_NAMES.filter((role) => !mainRoles.includes(role) &&
      Number.isSafeInteger(preferences.parallelAgents[role]) &&
      preferences.parallelAgents[role] > 0 &&
      (preferences.selectedMembers === undefined || preferences.selectedMembers[role]?.length > 0))
    : [];
  return {
    mode: enabledRoles.length || mainRoles.length ? "roles-enabled" : "unassigned",
    enabledRoles,
    ...(preferences?.mainRoles !== undefined ? { mainRoles } : {}),
  };
}

function hasCapturedRoleCounts(preferences) {
  return !!(preferences && typeof preferences.parallelAgents === "object" &&
    preferences.parallelAgents !== null);
}

function validRoleMembers(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === ROLE_NAMES.length && Object.keys(value).every(role => ROLE_NAMES.includes(role)) &&
    ROLE_NAMES.every(role => {
      const members = value[role];
      return Array.isArray(members) && members.length <= 64 && members.every(member => member &&
        typeof member === "object" && !Array.isArray(member) && Object.keys(member).sort().join(",") === "effortId,kind,modelId" &&
        text(member.kind) && text(member.modelId) && typeof member.effortId === "string") &&
        new Set(members.map(member => JSON.stringify([member.kind, member.modelId, member.effortId]))).size === members.length;
    });
}

// Bind completed evidence to the public grant, not a harness-wide CLI version.
// One harness can expose independently verified model routes on different
// runtimes. Their admission/catalog revisions, and the exact selected tuple,
// are what must remain unchanged between dispatch and close.
function grantBinding(grant) {
  if (!text(grant?.threadId) || !text(grant?.turnId) || !Array.isArray(grant?.agents)) return null;
  const projectRoot = grant.projectRoot ?? null;
  if (projectRoot !== null && !text(projectRoot)) return null;
  const rows = [];
  for (const entry of grant.agents) {
    if (!text(entry?.kind) || !text(entry?.modelId) || typeof entry?.effortId !== "string" ||
        !text(entry?.catalogRevision) || !text(entry?.runtimeRevision) ||
        !["read-only", "isolated-worktree", "current-branch"].includes(entry?.targetMode)) return null;
    if (entry.accessMode !== undefined && !["ordinary", "trusted-full-host"].includes(entry.accessMode)) return null;
    if (entry.toolNetworkDisabled !== undefined && typeof entry.toolNetworkDisabled !== "boolean") return null;
    if (entry.deepSeekTeamwork !== undefined && typeof entry.deepSeekTeamwork !== "boolean") return null;
    if (entry.workspace != null && (!text(entry.workspace.path) || !text(entry.workspace.access))) return null;
    rows.push([entry.kind, entry.modelId, entry.effortId, entry.catalogRevision,
      entry.runtimeRevision, entry.targetMode, entry.accessMode ?? null,
      entry.toolNetworkDisabled === true, entry.deepSeekTeamwork === true,
      entry.workspace == null ? null : [entry.workspace.path, entry.workspace.access],
      entry.trustedHostRouteId ?? null, entry.paused === true, entry.pauseDecisionUnavailable === true]);
  }
  if (new Set(rows.map((row) => JSON.stringify(row.slice(0, 3)))).size !== rows.length) return null;
  rows.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  const preferences = grant.councilWorkflow?.turnPreferences;
  if (preferences?.selectedMembers !== undefined && !validRoleMembers(preferences.selectedMembers)) return null;
  return JSON.stringify([grant.threadId, grant.turnId, projectRoot, rows,
    ...(preferences?.parallelAgents ? ['role-parallel', ROLE_NAMES.map(role => [role, preferences.parallelAgents[role]])] : []),
    ...(preferences?.selectedMembers ? ['role-members', ROLE_NAMES.map(role => [role,
      (preferences.selectedMembers[role] ?? []).map(member => [member.kind, member.modelId, member.effortId])])] : []),
    ...(Array.isArray(preferences?.mainRoles) && preferences.mainRoles.length ? ['main-roles', ROLE_NAMES.filter(role => preferences.mainRoles.includes(role))] : [])]);
}

// The host grant binds the selected access mode and runtime for this turn.
function seatUnavailable(seat, role, grant, context) {
  const selected = grant.agents.filter((entry) => entry.kind === seat.agent &&
    entry.modelId === seat.model && entry.effortId === seat["reasoning-effort"]);
  if (selected.length !== 1) return "not selected uniquely by the owner for this turn";
  const entry = selected[0];
  if (entry.paused === true) return "agent is paused in the current grant";
  if (entry.pauseDecisionUnavailable === true) return "agent pause state is unavailable";
  if (entry.modelId !== seat.model || entry.effortId !== seat["reasoning-effort"]) {
    return "model or reasoning effort differs from the current turn grant";
  }
  if (!text(entry.catalogRevision) || !text(entry.runtimeRevision) ||
      !["read-only", "isolated-worktree", "current-branch"].includes(entry.targetMode)) {
    return "missing current runtime, catalog revision or target";
  }
  const failed = context.seatFailures?.find((row) => row.role === role && sameSeat(row.seat, seat));
  if (failed) return `observed session/route failure: ${failed.reason}`;
  if (!everyAssignmentWrites(context, role)) return null;
  return ["isolated-worktree", "current-branch"].includes(entry.targetMode)
    ? null : "write access was not selected for this agent";
}

function revalidateCouncil(config) {
  // The loader has already merged role-policy.jsonc. The membership parser
  // deliberately ignores inline limits, so revalidate the effective policy
  // separately instead of replacing it with the project creation defaults.
  const limits = {};
  const implicitCaps = [];
  const defaults = parseCouncilRolePolicy(null).roles;
  for (const role of ROLE_NAMES) {
    const block = config.roles?.[role];
    if (!block || typeof block !== "object") return failure("invalid council role");
    if (block.width === undefined && block.quorum === undefined &&
        block["parallel-agents"] === undefined && block["auto-writes"] === undefined) {
      limits[role] = defaults[role];
      continue;
    }
    if (block["parallel-agents"] === undefined) implicitCaps.push(role);
    limits[role] = {
      quorum: block.quorum, width: block.width,
      "parallel-agents": block["parallel-agents"] === undefined ? block.width : block["parallel-agents"],
      ...(Object.hasOwn(block, "auto-writes") ? { "auto-writes": block["auto-writes"] } : {}),
    };
  }
  const policy = parseCouncilRolePolicy(JSON.stringify({ version: 1, roles: limits }));
  if (!policy.ok) return failure(...policy.errors);
  // Legacy programmatic inputs without an explicit cap use the tier heuristic.
  for (const role of implicitCaps) delete policy.roles[role]["parallel-agents"];
  return parseCouncilConfig(JSON.stringify({ version: CONFIG_VERSION, roles: config.roles }),
    { rolePolicy: policy.roles });
}

export function resolveCouncil(config, grant, context) {
  if (config?.ok !== true) return failure("council configuration is invalid");
  const checked = revalidateCouncil(config);
  if (!checked.ok) return checked;
  if (!text(context?.threadId) || !text(context?.turnId) ||
      grant?.threadId !== context.threadId || grant?.turnId !== context.turnId ||
      !Array.isArray(grant?.agents)) return failure("grant does not match the exact task and turn");
  if (grant.agents.some((entry) => entry === null || typeof entry !== "object")) {
    return failure("invalid grant agent record");
  }
  const selectedMembers = grant.councilWorkflow?.turnPreferences?.selectedMembers;
  if (selectedMembers !== undefined && !validRoleMembers(selectedMembers)) return failure("invalid selected role members");
  const failures = context.seatFailures === undefined ? [] : context.seatFailures;
  if (!Array.isArray(failures) || failures.some((row) =>
    !ROLE_NAMES.includes(row?.role) || !(checked.roles[row.role].seats.some((seat) => sameSeat(seat, row?.seat)) ||
      selectedMembers?.[row.role]?.some(member => sameSeat({agent:member.kind,model:member.modelId,"reasoning-effort":member.effortId},row?.seat))) ||
    !text(row?.reason) || !text(row?.evidence) || row?.threadId !== context.threadId || row?.turnId !== context.turnId ||
    (row.role === "workhorse" && !["released", "not-started", "uncertain"].includes(row.writerState))) ||
    new Set(failures.map((row) => `${row.role}:${seatKey(row.seat)}`)).size !== failures.length) {
    return failure("seatFailures need unique configured role/seat, reason, evidence, current task/turn and worker release state");
  }
  const roles = {};
  const unavailable = [];
  for (const role of ROLE_NAMES) {
    const block = checked.roles[role];
    const members = selectedMembers === undefined ? null : selectedMembers?.[role];
    // Match the host's selectedCouncilRoles: the current role's selection, not
    // global eligibility, determines the candidate roster. Selected tuples may
    // be added for this turn even when absent from the project defaults.
    const mainOwned = councilRoleIntent(grant.councilWorkflow?.turnPreferences).mainRoles?.includes(role) === true;
    const roleSeats = mainOwned ? [] : members === null ? block.seats : members.map((member, index) =>
      block.seats.find(seat => seat.agent === member.kind && seat.model === member.modelId &&
        seat["reasoning-effort"] === member.effortId) ??
      { agent: member.kind, model: member.modelId, "reasoning-effort": member.effortId, rank: (index + 1) * 10 });
    const ordered = roleSeats.map((seat, index) => ({ seat, index }))
      .sort((a, b) => (a.seat.rank ?? Infinity) - (b.seat.rank ?? Infinity) || a.index - b.index);
    const decisions = ordered.map(({ seat, index }, order) => {
      const reason = seatUnavailable(seat, role, grant, context);
      if (reason) unavailable.push({ role, seat, reason });
      return { seat, index, rank: seat.rank ?? null, order: order + 1,
        status: reason ? "rejected" : "eligible", reason };
    });
    const eligible = decisions.filter((row) => row.status === "eligible");
    const parallelExplicit = Object.hasOwn(block, "parallel-agents");
    const boundedPlanner = role === "planner" && context.tier === "bounded";
    const requestedParallel = grant.councilWorkflow?.turnPreferences?.parallelAgents?.[role];
    const legacyBound = boundedPlanner && !parallelExplicit && requestedParallel === undefined;
    // Keep the legacy single-start ceiling. V3 may meet quorum in waves;
    // a legacy one-shot round must hold rather than silently start more.
    const width = legacyBound ? Math.max(1, block.quorum) : block.width;
    const configuredParallel = parallelExplicit ? block["parallel-agents"] : legacyBound ? 1 : width;
    if (requestedParallel !== undefined && (!Number.isSafeInteger(requestedParallel) ||
        requestedParallel < 0 || requestedParallel > (block["parallel-agents"] ?? block.width)))
      return failure(`invalid turn parallel count for ${role}`);
    const parallel = requestedParallel ?? configuredParallel;
    const off = parallel === 0;
    const candidates = eligible.slice(0, width);
    const chosen = candidates.slice(0, parallel);
    const seats = chosen.map((row) => row.seat);
    const skipped = role === "architect" && block.quorum === 0;
    // Quorum never excuses a missing selected result or lowers an owner's gate.
    const usable = !off && !skipped && (context.version === 3 ? candidates.length : seats.length) >= Math.max(1, block.quorum);
    const reason = off ? "role not requested for this turn; required gates remain held"
      : skipped ? "architecture disabled by quorum zero"
      : !usable && block.quorum > parallel ? "quorum exceeds effective parallel"
      : !usable ? "eligible selected seats below quorum" : null;
    for (const row of eligible) {
      row.status = skipped ? "skipped" : !candidates.includes(row) ? "beyond-width"
        : !chosen.includes(row) ? "standby" : usable ? "selected" : "quorum-blocked";
      row.reason = row.status === "beyond-width" ? "outside ranked width limit"
        : row.status === "standby" ? off ? reason : "outside parallel-agents limit"
        : row.status === "skipped" || row.status === "quorum-blocked" ? reason : null;
    }
    roles[role] = { quorum: block.quorum, width, seats: usable ? seats : [],
      availableSeats: seats, availableCount: eligible.length, usable, skipped,
      configuredWidth: block.width, "parallel-agents": parallel, parallelExplicit,
      configuredParallel,
      rankingSource: "project", rankingReason: "configured project order",
      selectionReason: requestedParallel !== undefined ? "owner turn parallel limit" : boundedPlanner ? parallelExplicit
        ? "explicit parallel-agents overrides bounded planner heuristic"
        : "legacy bounded planner selects the minimum qualifying width" : "rank then configuration order",
      reason, candidates: candidates.map((row) => row.seat),
      standby: skipped ? [] : candidates.slice(parallel).map((row) => row.seat),
      selection: decisions };

  }
  return routeContinuity({ ok: true, roles, unavailable, errors: [] }, checked, { ...context, grant });
}

function validOwnedPath(file) {
  return text(file) && !file.startsWith("/") && !file.includes("\\") &&
    !/[\x00-\x1f*?\[\]{}]/.test(file) &&
    file.split("/").every((part) => part && part !== "." && part !== ".." && part !== ".git");
}

export function validateSlices(slices) {
  if (!Array.isArray(slices) || !slices.length) return failure("at least one slice is required");
  const errors = [];
  const ids = new Set();
  const owners = [];
  for (const slice of slices) {
    if (!text(slice?.id) || ids.has(slice.id)) errors.push("slice IDs must be non-empty and unique");
    ids.add(slice?.id);
    if (!text(slice?.acceptance)) errors.push(`${slice?.id}: acceptance is required`);
    if (!Array.isArray(slice?.files) || !slice.files.length) {
      errors.push(`${slice?.id}: explicit owned paths are required`);
      continue;
    }
    for (const file of slice.files) {
      if (!validOwnedPath(file)) { errors.push(`${slice.id}: invalid owned path ${JSON.stringify(file)}`); continue; }
      for (const owner of owners) {
        if (file === owner.file || file.startsWith(owner.file + "/") || owner.file.startsWith(file + "/")) {
          errors.push(`${slice.id}: ${file} overlaps ${owner.id}: ${owner.file}`);
        }
      }
      owners.push({ id: slice.id, file });
    }
    if (slice.dependsOn !== undefined && (!Array.isArray(slice.dependsOn) ||
        slice.dependsOn.some((id) => !text(id)) || new Set(slice.dependsOn).size !== slice.dependsOn.length)) {
      errors.push(`${slice.id}: dependsOn must be unique slice IDs`);
    }
  }
  if (errors.length) return failure(...errors);
  const prior = new Set();
  for (const slice of slices) {
    if ((slice.dependsOn ?? []).some((id) => !prior.has(id))) {
      errors.push(`${slice.id}: dependencies must name earlier slices`);
    }
    prior.add(slice.id);
  }
  return { ok: errors.length === 0, errors };
}

// The routing table owns phase order and producer/judge boundaries. A verdict
// is part of its producing phase; no dependent dispatch precedes that verdict.
export const PHASE_ROUTES = Object.freeze([
  Object.freeze({ name: "investigation", producer: "investigator", judge: "critic" }),
  Object.freeze({ name: "plan", producer: "planner", judge: "critic" }),
  Object.freeze({ name: "architecture", producer: "architect", judge: "critic" }),
  Object.freeze({ name: "implement", producer: "workhorse", judge: "code-reviewer" }),
]);
const PRODUCER_ROLES = PHASE_ROUTES.map((phase) => phase.producer);
function parentExceptions(input) {
  const exceptions = input.parentExceptions === undefined ? [] : input.parentExceptions;
  if (!Array.isArray(exceptions)) return failure("parentExceptions must be an array");
  const roles = new Set();
  for (const exception of exceptions) {
    if (!PRODUCER_ROLES.includes(exception?.role) || roles.has(exception.role) ||
        !text(exception?.authority) || !text(exception?.reason) ||
        exception?.threadId !== input.threadId || exception?.turnId !== input.turnId) {
      return failure("parent exceptions need one exact producer role, reason and task/turn-bound owner authority; judges cannot be excepted");
    }
    roles.add(exception.role);
  }
  return { ok: true, roles };
}

// Recovery is evidence, not an extra permission prompt. Standing workflow
// policy permits local fallback after bounded diagnosis, within task authority.
function recoveryRecords(input) {
  const rows = input.recovery === undefined ? [] : input.recovery;
  if (!Array.isArray(rows)) return failure("recovery must be an array");
  const roles = new Map();
  for (const row of rows) {
    if (!ROLE_NAMES.includes(row?.role) || roles.has(row.role) || !text(row?.reason) ||
        !text(row?.diagnosis) || !text(row?.evidence) ||
        !["attempt-failed", "not-applicable"].includes(row?.outcome) ||
        row?.attempts !== (row.outcome === "attempt-failed" ? 1 : 0) ||
        row?.threadId !== input.threadId || row?.turnId !== input.turnId ||
        (row.role === "workhorse" && !["released", "not-started", "uncertain"].includes(row.writerState))) {
      return failure("recovery needs unique role, reason, diagnosis, evidence, bounded attempt/outcome, current task/turn and worker release state");
    }
    roles.set(row.role, row);
  }
  return { ok: true, roles };
}

function demandWaves(seats,required,capacity,width,independent) {
  return computeDemandWaves(seats,{required,capacity,width,independent});
}

function eligibleSeats(resolved, role) {
  if(resolved.roles[role]?.sessionChoices)return resolved.roles[role].candidates;
  return (resolved.roles[role]?.selection ?? [])
    .filter((row) => row.status === "selected" || row.status === "standby")
    .map((row) => row.seat);
}

export const classifyDemandCouncil=classifyEffectiveCouncil;

function assignmentGraph(input) {
  const rows=input.assignments;
  if(!Array.isArray(rows)||!rows.length)return failure("assignments must declare the selected strategy, owners and coverage");
  const ids=new Set(),counts={},errors=[];
  const externalTargets=input.externalTargets??[];
  if(!Array.isArray(externalTargets))return failure("externalTargets must be an array of Main-authored artifacts");
  const external=new Map();
  for(const target of externalTargets){
    if(!text(target?.id)||external.has(target.id)||target.producerChildId!=="parent:codex"||
        !text(target.producerLineageId)||!validArtifact(target.artifact))
      errors.push("external targets need a unique id, Main producer lineage and complete artifact identity");
    external.set(target?.id,target);
  }
  for(const row of rows){
    if(!text(row?.id)||ids.has(row.id)||external.has(row.id)||!ROLE_NAMES.includes(row.role)||!text(row.purpose)||!text(row.acceptance)||
        !Array.isArray(row.scope)||!row.scope.length||row.scope.some(p=>!validOwnedPath(p))||
        !Array.isArray(row.dependsOn)||!Array.isArray(row.reviews))errors.push("each assignment needs a unique id, role, purpose, acceptance, safe scope, dependencies and review targets");
    if(row?.effects!==undefined&&(!Array.isArray(row.effects)||row.effects.some(effect=>!["read","write"].includes(effect))))
      errors.push("assignment effects must contain only read or write");
    ids.add(row?.id);counts[row?.role]=(counts[row?.role]??0)+1;
  }
  for(const role of ROLE_NAMES)if((counts[role]??0)!==(input.demand[role]??0))errors.push(`${role}: assignment count differs from required demand`);
  if(errors.length)return failure(...errors);
  const byId=new Map(rows.map(r=>[r.id,r])),visiting=new Set(),visited=new Set();
  const depends=(a,b,seen=new Set())=>!seen.has(a.id)&&(seen.add(a.id),a.dependsOn?.some(id=>id===b.id || (byId.has(id)&&depends(byId.get(id),b,seen))));
  for(let i=0;i<rows.length;i++)for(const other of rows.slice(i+1)){
    const row=rows[i],writer=a=>Array.isArray(a.effects)&&a.effects.includes("write");
    if(writer(row)&&writer(other)&&row.scope?.some(a=>other.scope?.some(b=>a===b||a.startsWith(b+"/")||b.startsWith(a+"/")))&&
      !depends(row,other)&&!depends(other,row)&&input.comparison!==true)errors.push("overlapping writers must be sequenced or explicitly isolated comparison alternatives");
  }
  function visit(id){if(visiting.has(id)){errors.push("assignment dependency cycle");return;}if(visited.has(id))return;
    visiting.add(id);for(const dep of byId.get(id)?.dependsOn??[]){if(!byId.has(dep)&&!external.has(dep))errors.push("unknown dependency");else if(byId.has(dep))visit(dep);}visiting.delete(id);visited.add(id);}
  for(const row of rows){visit(row.id);for(const target of row.reviews??[])if((!byId.has(target)&&!external.has(target))||target===row.id||!row.dependsOn?.includes(target))errors.push("review target must be another declared dependency");
    if(["critic","code-reviewer"].includes(row.role)&&!row.reviews?.length&&!row.effects?.includes("write"))errors.push("judges need explicit coverage");
    if(row.reviews?.length&&row.effects?.includes("write")&&!rows.some(other=>other.id!==row.id&&["critic","code-reviewer"].includes(other.role)&&other.reviews?.includes(row.id)))
      errors.push("a reviewer-authored fix needs a separate independent judge");
    if(!["critic","code-reviewer"].includes(row.role)&&row.reviews?.length)errors.push("producer cannot claim independent judgement");}
  if(input.architectureRequired && !(counts.architect>0))errors.push("required architecture has no assignment");
  return errors.length?failure(...errors):{ok:true,assignments:structuredClone(rows),externalTargets:structuredClone(externalTargets)};
}

function demandActions(plan,completed=new Map(),running=[],blocked=new Set()) {
 const used={},active=new Set(running.map(r=>r.id)),activeSeats=new Set(running.filter(r=>r.seat).map(r=>seatKey(r.seat)));
 const activeProviders=new Set(running.map(r=>seatConcurrencyKey(r.seat)).filter(Boolean));
 const external=new Set(plan.externalTargets.map(target=>target.id));
 for(const row of running){const a=plan.assignments.find(a=>a.id===row.id);if(a)used[a.role]=(used[a.role]??0)+1;}
 const nextActions=[],queuedActions=[];
 for(const a of plan.assignments){
  if(completed.has(a.id))continue;
  let reason=blocked.has(a.id)?"negative-review":active.has(a.id)?"running":!a.dependsOn.every(id=>completed.has(id)||external.has(id))?"dependency":a.action==="queue"?"busy":a.seat&&activeSeats.has(seatKey(a.seat))?"seat":
    seatConcurrencyKey(a.seat)&&activeProviders.has(seatConcurrencyKey(a.seat))?"provider-capacity":
    !plan.coverage[a.role]?.main&&(used[a.role]??0)>=(plan.coverage[a.role]?.capacity??1)?"capacity":null;
  const action={action:"execute",assignmentId:a.id,role:a.role,seat:a.seat,childId:a.childId??null,sessionAction:a.action??"create"};
  if(reason)queuedActions.push({...action,action:"queue",reason});else{nextActions.push(action);used[a.role]=(used[a.role]??0)+1;if(a.seat)activeSeats.add(seatKey(a.seat));
    const provider=seatConcurrencyKey(a.seat);if(provider)activeProviders.add(provider);}
 }
 return {nextActions,nextAction:nextActions[0]??null,queuedActions};
}

function checkDemandRound(config,input) {
  const plan=planDemandRound(config,input);if(!plan.ok)return plan;
  if(!input.completion)return {...plan,readyToClose:false,closeBlocked:false,dispatchBlocked:false,...demandActions(plan)};
  const done=input.completion,errors=[],pending=[],negativeVerdicts=[];
  const running=done.running??[];
  if(!Array.isArray(running))return failure("completion.running must contain accepted active assignments");
  if(grantBinding(done.grant)===null||grantBinding(done.grant)!==grantBinding(input.grant))errors.push("completion grant differs from current task/turn/tuple/runtime");
  if(!Array.isArray(done.results))return failure("completion needs attributed assignment results");
  const byId=new Map(),children=new Map(),lineages=new Map(),judgeLineages=new Set();
  const external=new Map(plan.externalTargets.map(target=>[target.id,target]));
  const assignmentById=new Map(plan.assignments.map(a=>[a.id,a]));
  const dependsOnAssignment=(row,target,seen=new Set())=>{
    if(!row||seen.has(row.id))return false;
    seen.add(row.id);
    return (row.dependsOn??[]).some(id=>id===target.id || dependsOnAssignment(assignmentById.get(id),target,seen));
  };
  const explicitlySequential=(left,right)=>!!left&&!!right&&(dependsOnAssignment(left,right)||dependsOnAssignment(right,left));
  // Sequencing relaxes producer reuse only. A judge never shares a child or
  // lineage with another assignment, including one of its own role, so a later
  // verdict cannot inherit an earlier judge's session.
  const reuseAllowed=(prior,row)=>!["critic","code-reviewer"].includes(prior?.role??"") &&
    !["critic","code-reviewer"].includes(row?.role??"") &&
    (prior?.role===row?.role || config?.roles?.[row?.role]?.["reuse-from"]?.includes(prior?.role)===true);
  for(const result of done.results){if(byId.has(result?.id))errors.push("duplicate assignment result");byId.set(result?.id,result);}
  for(const assignment of plan.assignments){
    const r=byId.get(assignment.id);if(!r){pending.push(assignment);continue;}
    const main=plan.council.state==="empty"||plan.coverage[assignment.role]?.main===true;
    const isJudge=assignment.reviews?.length > 0;
    if(!text(r.childId)||!text(r.lineageId)||!text(r.promptMessageId)||r.complete!==true||!validArtifact(r.artifact))errors.push(`${assignment.id}: complete attributed artifact identity required`);
    if(!main&&!sameSeat(r.seat,assignment.seat))errors.push(`${assignment.id}: result tuple differs from selected owner`);
    if(main&&r.childId!=="parent:codex")errors.push("empty council result must identify Main");
    // Every earlier result of the same child or lineage constrains this one,
    // as the running path already does for an in-flight assignment. The most
    // recent result alone would let a reuse between two earlier assignments
    // of a longer lineage pass unnoticed.
    const priors=[...new Set([...(children.get(r.childId)??[]),...(lineages.get(r.lineageId)??[])])];
    for(const prior of priors){
      const priorAssignment=assignmentById.get(prior.id);
      if(prior.promptMessageId===r.promptMessageId ||
          !explicitlySequential(priorAssignment,assignment) || !reuseAllowed(priorAssignment,assignment))
        errors.push("judge independence or dispatch identity reused");
    }
    children.set(r.childId,[...(children.get(r.childId)??[]),r]);
    lineages.set(r.lineageId,[...(lineages.get(r.lineageId)??[]),r]);    for(const dependency of assignment.dependsOn){const d=byId.get(dependency)??external.get(dependency);if(!d||r.inputs?.[dependency]!==artifactBinding(d.artifact))errors.push(`${assignment.id}: dependency content/base/context differs`);}
    if(isJudge){
      const tokens=assignment.role==="critic"?["accept","revise","reject"]:["approve","changes-requested","blocking"];
      if(!tokens.includes(r.verdict)||!text(r.coverage)||!text(r.limits))errors.push(`${assignment.id}: proper verdict and coverage required`);
      if(judgeLineages.has(r.lineageId))errors.push("independent judges cannot share a producer or judge lineage");
      judgeLineages.add(r.lineageId);
      if(plan.assignments.some(a=>!a.reviews?.length&&(byId.get(a.id)?.lineageId===r.lineageId||byId.get(a.id)?.childId===r.childId)))errors.push("producer family cannot supply an independent judge");
      for(const target of assignment.reviews){const producer=byId.get(target)??external.get(target);if(producer&&((producer.childId??producer.producerChildId)===r.childId||(producer.lineageId??producer.producerLineageId)===r.lineageId))errors.push(`${assignment.id}: producer lineage cannot judge itself`);}
      if(tokens.includes(r.verdict) && r.verdict!==(assignment.role==="critic"?"accept":"approve"))
        negativeVerdicts.push({ assignment, verdict: r.verdict });
    }
  }
  for(const id of byId.keys())if(!plan.assignments.some(a=>a.id===id))errors.push("unknown assignment result");
  const activeIds=new Set(),activeChildren=new Set(),activeProviders=new Set(),counts={};
  for(const r of running){const a=plan.assignments.find(a=>a.id===r?.id);
    if(!a||activeIds.has(r.id)||byId.has(r.id)||!text(r.childId)||!text(r.promptMessageId)||activeChildren.has(r.childId)||!sameSeat(a.seat,r.seat))errors.push("running assignment must have one exact accepted owner and prompt");
    for(const previous of done.results.filter(result=>result.childId===r.childId)){
      const priorAssignment=plan.assignments.find(item=>item.id===previous.id);
      if(previous.promptMessageId===r.promptMessageId ||
          !explicitlySequential(priorAssignment,a) || !reuseAllowed(priorAssignment,a))
        errors.push("running assignment cannot reuse a producer or judge child or prompt");
    }
    if(a){activeIds.add(r.id);activeChildren.add(r.childId);counts[a.role]=(counts[a.role]??0)+1;
      const provider=seatConcurrencyKey(a.seat);if(provider&&activeProviders.has(provider))errors.push("Pi provider capacity exceeded; reconcile before dispatch");
      if(provider)activeProviders.add(provider);}
  }
  for(const [role,count] of Object.entries(counts))if(!plan.coverage[role]?.main&&count>(plan.coverage[role]?.capacity??1))errors.push(`${role}: running assignments exceed capacity; reconcile before dispatch`);
  const checks=done.verification;
  const final=pending.length===0;
  if(final&&(!Array.isArray(checks)||!checks.length||checks.some(c=>!text(c.command)||c.passed!==true||!text(c.evidence))))errors.push("verification evidence is mandatory");
  for(const required of input.requiredChecks??[])if(final&&!checks?.some(c=>c.command===required&&c.passed===true))errors.push(`required check missing: ${required}`);
  if(final&&done.effectsReconciled!==true)errors.push("effect ownership must be reconciled before acceptance");
  if(final)for(const a of plan.assignments.filter(a=>!["critic","code-reviewer"].includes(a.role)||(Array.isArray(a.effects)&&a.effects.includes("write"))))if(!checks?.some(c=>c.passed===true&&c.targets?.[a.id]===artifactBinding(byId.get(a.id)?.artifact)))errors.push(`${a.id}: verification targets a different artifact/base/context`);
  if(final)for(const target of plan.externalTargets.filter(t=>plan.assignments.some(a=>a.reviews.includes(t.id))))if(!checks?.some(c=>c.passed===true&&c.targets?.[target.id]===artifactBinding(target.artifact)))errors.push(`${target.id}: verification targets a different Main artifact/base/context`);
  let negativeAction = null;
  const blockedAssignments = new Set();
  if (errors.length === 0 && negativeVerdicts.length > 0) {
    const severity = { blocking: 4, reject: 3, "changes-requested": 2, revise: 1 };
    negativeVerdicts.sort((a, b) => severity[b.verdict] - severity[a.verdict]);
    const states = { blocking: "blocked-owner-decision", reject: "rejected",
      "changes-requested": "changes-requested", revise: "revision-required" };
    // Every negatively judged target keeps its own action. A multi-target review
    // or several negative verdicts must not drop a producer revision because the
    // highest-severity decision routes to the owner.
    const byArtifact = new Map();
    for (const negative of negativeVerdicts) {
      const reviewed = negative.assignment.reviews?.length ? negative.assignment.reviews : [null];
      for (const artifactId of reviewed) {
        const producer = artifactId === null ? undefined : plan.assignments.find(a => a.id === artifactId);
        const ownerDecision = ["blocking", "reject"].includes(negative.verdict);
        const kept = byArtifact.get(artifactId);
        if (kept && severity[kept.verdict] >= severity[negative.verdict]) continue;
        byArtifact.set(artifactId, { action: "resolve", state: states[negative.verdict],
          role: ownerDecision ? "owner" : producer?.role ?? "Codex",
          artifactId, ...(producer ? { assignmentId: producer.id } : {}),
          verdict: negative.verdict, judgeAssignmentId: negative.assignment.id });
      }
    }
    const targets = [...byArtifact.values()].sort((a, b) => severity[b.verdict] - severity[a.verdict]);
    const primary = targets[0];
    negativeAction = { action: "resolve", state: primary.state, role: primary.role,
      artifactId: primary.artifactId,
      ...(primary.assignmentId ? { assignmentId: primary.assignmentId } : {}), targets };
    // A negative review blocks the reviewed artifact and every assignment that
    // depends on that review/artifact. Independent assignments may continue.
    for (const negative of negativeVerdicts) {
      blockedAssignments.add(negative.assignment.id);
      for (const id of negative.assignment.reviews ?? []) blockedAssignments.add(id);
    }
    for (let changed = true; changed;) {
      changed = false;
      for (const assignment of plan.assignments) {
        if (!blockedAssignments.has(assignment.id) &&
            (assignment.dependsOn ?? []).some(id => blockedAssignments.has(id))) {
          blockedAssignments.add(assignment.id);
          changed = true;
        }
      }
    }
  }
  const actions=errors.length?{nextActions:[],nextAction:null,queuedActions:[]}:demandActions(plan,byId,running,blockedAssignments);
  const dispatchBlocked=errors.length>0 || (negativeAction!==null && actions.nextActions.length===0);
  return {...plan,ok:errors.length===0,errors,
    readyToClose:final&&errors.length===0&&negativeAction===null,
    closeBlocked:errors.length>0||negativeAction!==null,dispatchBlocked,...actions,
    ...(negativeAction===null?{}:{resolution:negativeAction,nextAction:actions.nextAction??negativeAction})};
}

// Version 3 keeps config version 2 and owner ranks. Width and parallel-agents
// are ceilings. Required coverage is never reduced to current capacity.
export function planDemandRound(config, input) {
  if (input?.version !== 3 || !["investigate", "plan", "implement"].includes(input?.outcome) ||
      !["low", "medium", "high"].includes(input?.complexity) || !["low", "medium", "high"].includes(input?.risk) ||
      !text(input?.rationale) || !text(input?.complexityReason) || !text(input?.riskReason) || typeof input?.architectureRequired !== "boolean") {
    return failure("demand packet version 3 needs outcome, separate complexity and risk, rationale and architectureRequired");
  }
  if (input.parentExceptions?.length) return failure("new packet rejects parent fallback");
  if (input.recovery?.length) return failure("new packet rejects self-review fallback");
  if (input.tier !== undefined) return failure("demand packet explains complexity and risk separately; tier is legacy");
  const demand = input.demand;
  if (demand === null || typeof demand !== "object" || Array.isArray(demand)) return failure("demand coverage is required");
  for (const [role, count] of Object.entries(demand)) {
    if (!ROLE_NAMES.includes(role) || !Number.isSafeInteger(count) || count < 0) return failure("demand counts must name configured roles");
  }
  const reviewerDemand = demand["code-reviewer"] ?? 0;
  if (reviewerDemand === 0 && input.verification?.present !== true) {
    return failure("zero discretionary reviewers require recorded verification");
  }
  const graph=assignmentGraph(input);if(!graph.ok)return graph;
  if(input.requiredChecks!==undefined && (!Array.isArray(input.requiredChecks)||input.requiredChecks.some(c=>!text(c))))return failure("requiredChecks must name binding safety/domain checks");
  const resolved = resolveCouncil(config, input.grant, input);
  if (!resolved.ok) return resolved;
  // A seat has exactly one grant entry, so write access is one fact per seat.
  const seatWrites = seat => input.grant.agents.some(entry => entry.kind === seat.agent &&
    entry.modelId === seat.model && entry.effortId === seat["reasoning-effort"] &&
    ["isolated-worktree", "current-branch"].includes(entry.targetMode));
  const writesFor = role => graph.assignments.some(row => row.role === role && assignmentWrites(input, row));
  const effectiveConfig = { ...config, roles: Object.fromEntries(ROLE_NAMES.map(role => [role,
    { ...config.roles[role], seats: resolved.roles[role].selection.map(row => row.seat) }])) };
  const council = classifyDemandCouncil(effectiveConfig, resolved);
  const preferences = input.grant?.councilWorkflow?.turnPreferences;
  const roleIntent = councilRoleIntent(preferences);
  const onlyMainDemand = Object.entries(demand).every(([role,count]) => count === 0 || roleIntent.mainRoles?.includes(role));
  if (council.state === "unknown" || council.state === "populated-unavailable" && !onlyMainDemand) {
    return { ...failure(council.reason), council, held: true };
  }
  const capturedCounts = hasCapturedRoleCounts(preferences);
  const coverage = {};
  for (const role of ROLE_NAMES) {
    if (!Object.hasOwn(demand, role)) continue;
    const block = resolved.roles[role];
    const capacity = block["parallel-agents"] ?? block.width;
    // Zero demand is satisfied before capacity is judged: an explicitly
    // disabled role is a no-op, not a capacity error.
    if (demand[role] === 0) {
      coverage[role] = { ok: true, code: capacity === 0 ? ZERO_DEMAND_ZERO_CAPACITY : ZERO_DEMAND,
        required: 0, capacity, assigned: [], waves: [], noOp: true };
      continue;
    }
    const explicitlyMainOwned = roleIntent.mainRoles?.includes(role) === true;
    if (council.state === "empty" && !explicitlyMainOwned && ["critic", "code-reviewer"].includes(role)) {
      return { ...failure(`${role}: independent judge is not selected`), council, coverage, roleIntent, held: true };
    }
    if (council.state === "empty" || explicitlyMainOwned) {
      // A validated empty declaration or an explicitly Main-owned role executes
      // through Main, not an ACP role dispatch, so child-role counts do not gate it.
      coverage[role] = { ok: true, code: explicitlyMainOwned ? "MAIN_EXECUTES_ROLE" : null,
        required: demand[role], assigned: [], waves: [], main: true,
        roleBriefRequired: explicitlyMainOwned };
      continue;
    }
    if (!roleIntent.enabledRoles.includes(role)) {
      const reason = capturedCounts
        ? `the owner selected ACP members without enabling the ${role} role for this turn; turnPreferences.parallelAgents does not give it a positive integer count`
        : `the packet carries no host-captured turnPreferences.parallelAgents; the ${role} role is not enabled for this turn`;
      coverage[role] = { ok: false, code: ROLE_NOT_ENABLED_THIS_TURN, required: demand[role],
        capacity, assigned: [], waves: [], held: true, reason };
      return { ...failure(`${role}: ${ROLE_NOT_ENABLED_THIS_TURN}: ${reason}`),
        council, coverage, roleIntent, held: true };
    }
    // A role must qualify before any wave or retained session can be used.
    // Quorum counts eligible candidates within width, not simultaneous starts.
    if (block.skipped || !block.usable) {
      const reason = block.skipped ? "architecture disabled by quorum zero" : "eligible candidates below quorum";
      const code = block.availableCount === 0 ? NO_ELIGIBLE_SEAT : INSUFFICIENT_ELIGIBLE_COVERAGE;
      coverage[role] = { ok: false, code, required: demand[role], capacity,
        assigned: [], waves: [], held: true, reason };
      return { ...failure(`${role}: ${code}: ${reason}`), council, coverage, roleIntent, held: true };
    }
    const wave = demandWaves(eligibleSeats(resolved, role), demand[role], capacity, block.width,
      ["critic","code-reviewer"].includes(role)||input.comparison===true);
    coverage[role] = { ...wave, code: wave.ok ? null
      : wave.eligible === 0 ? NO_ELIGIBLE_SEAT : INSUFFICIENT_ELIGIBLE_COVERAGE };
    if (wave.ok && writesFor(role) && !eligibleSeats(resolved, role).slice(0, block.width).some(seatWrites)) {
      coverage[role] = { ...coverage[role], ok: false, held: true, code: INSUFFICIENT_ELIGIBLE_COVERAGE,
        reason: "no eligible seat has write access for a write assignment" };
    }
    if (!coverage[role].ok) {
      return { ...failure(`${role}: ${coverage[role].code}: ${coverage[role].reason}`),
        council, coverage, roleIntent, held: true };
    }
  }
  // Accepted receipts freeze existing owners; a later busy/idle snapshot must
  // not reassign work that has already started or completed.
  if(input.completion && (!Array.isArray(input.completion.results)||input.completion.running!==undefined&&!Array.isArray(input.completion.running)))return failure("completion results and running must be arrays");
  const receipts=[...(input.completion?.results??[]),...(input.completion?.running??[])];
  const owners=new Map(),used={};
  for(const receipt of receipts){const a=graph.assignments.find(a=>a.id===receipt?.id);if(!a)continue;
    if(owners.has(a.id))return failure("duplicate accepted owner binding");
    const pool=eligibleSeats(resolved,a.role).slice(0,resolved.roles[a.role].width);
    if(!coverage[a.role]?.main&&!pool.some(s=>sameSeat(s,receipt.seat)))return failure(`${a.id}: accepted owner is no longer eligible; hold rather than reassign`);
    used[a.role]??=new Set();const key=seatKey(receipt.seat);
    if(!coverage[a.role]?.main&&used[a.role].has(key)&&(["critic","code-reviewer"].includes(a.role)||input.comparison===true))return failure("required distinct role coverage cannot reuse one owner tuple");
    used[a.role].add(key);owners.set(a.id,receipt.seat??null);
  }
  const assignments=[];
  // Writes choose first so a read assignment cannot take the only writable seat.
  const seats=new Map();
  for(const row of [...graph.assignments].sort((x,y)=>Number(assignmentWrites(input,y))-Number(assignmentWrites(input,x)))){used[row.role]??=new Set();
    if(coverage[row.role]?.main===true){seats.set(row.id,null);used[row.role].add(seatKey(null));continue;}
    const writes=assignmentWrites(input,row),single=["critic","code-reviewer"].includes(row.role)||input.comparison===true;
    let seat=owners.get(row.id);
    if(!owners.has(row.id)){
      const pool=eligibleSeats(resolved,row.role),window=pool.slice(0,resolved.roles[row.role].width),mixed=writesFor(row.role);
      const suitable=!mixed?window:writes?window.filter(seatWrites):[...window.filter(s=>!seatWrites(s)),...window.filter(seatWrites)];
      seat=suitable.find(s=>!used[row.role].has(seatKey(s)))??(single?null:(mixed?suitable[0]:pool[0])??null);
      if(seat===null&&writes)return {...failure(`${row.role}: ${INSUFFICIENT_ELIGIBLE_COVERAGE}: no seat with write access remains for ${row.id}`),council,coverage,roleIntent,held:true};
    }
    seats.set(row.id,seat);used[row.role].add(seatKey(seat));
  }
  for(const row of graph.assignments){
    const isMain=coverage[row.role]?.main===true,seat=seats.get(row.id);
    let choice=isMain?null:resolved.roles[row.role]?.sessionChoices?.find(c=>sameSeat(c.seat,seat));
    // A retained read-only session cannot take write work; start a writable one.
    if(choice?.childId&&assignmentWrites(input,row)&&input.continuity?.sessions?.find(s=>s.childId===choice.childId)?.targetMode==="read-only")choice=null;
    assignments.push({...row,seat,childId:isMain?"parent:codex":choice?.childId??null,action:isMain?"main":choice?.action??"create",contextRefreshRequired:choice?.contextRefreshRequired??false});
  }
  // Treat a writable assignment as a potential writer whatever its role.
  // Explicit reads can safely overlap. Legacy rows use the selected target.
  const writer = row => {
    if (Array.isArray(row.effects)) return row.effects.includes("write");
    if (coverage[row.role]?.main) return true;
    const entry = input.grant.agents.find(g => g.kind === row.seat?.agent &&
      g.modelId === row.seat?.model && g.effortId === row.seat?.["reasoning-effort"]);
    return ["isolated-worktree", "current-branch"].includes(entry?.targetMode);
  };
  const byAssignment = new Map(assignments.map(row => [row.id, row]));
  const dependsOn = (row, other, seen = new Set()) => !seen.has(row.id) &&
    (seen.add(row.id), row.dependsOn.some(id => id === other.id ||
      (byAssignment.has(id) && dependsOn(byAssignment.get(id), other, seen))));
  for (let i = 0; i < assignments.length; i++) for (const other of assignments.slice(i + 1)) {
    const row = assignments[i];
    if (writer(row) && writer(other) &&
        row.scope.some(a => other.scope.some(b => a === b || a.startsWith(b + "/") || b.startsWith(a + "/"))) &&
        !dependsOn(row, other) && !dependsOn(other, row) && input.comparison !== true)
      return failure("overlapping writers must be sequenced or explicitly isolated comparison alternatives");
  }
  // Role waves are per-role previews, not a combined dispatch schedule.
  // demandActions applies the shared provider ceiling across all roles.
  for(const [role,block] of Object.entries(coverage))if(!block.main){block.assigned=assignments.filter(a=>a.role===role).map(a=>a.seat);
    block.waves=scheduleDemandWaves(block.assigned,{capacity:block.capacity});}
  const waves = coverage.workhorse?.waves ?? [];
  const mainTargets=new Set([...assignments.filter(a=>a.childId==="parent:codex").map(a=>a.id),...graph.externalTargets.map(a=>a.id)]);
  const selfReview=assignments.some(a=>a.childId==="parent:codex"&&["critic","code-reviewer"].includes(a.role)&&a.reviews.some(id=>mainTargets.has(id)));
  if (selfReview) return { ...failure("self-review cannot supply an independent verdict; assign an ACP critic or code reviewer, or hold independent approval"), selfReview: true, roleIntent, council, coverage, assignments, externalTargets: graph.externalTargets };
  return { ok: true, errors: [], version: 3, complexity: input.complexity, risk: input.risk, rationale: input.rationale,
    council, coverage, waves, assignments, externalTargets: graph.externalTargets, discretionaryReviewers: reviewerDemand, roleIntent,
    parentFallback: false, selfReview, held: false,
    firstLine: council.state === "empty"
      ? "Valid empty council; Main may execute within existing authority."
      : "Codex orchestrates required demand in a capacity-bounded rolling queue; specialists own the assigned work." };
}

function routeRound(config, input, context, legacy) {
  return adapters.checkRound({
    ...context, obligations, judgment, packet: input,
    checkLegacy: packet => legacy(config, packet),
    planSeats: packet => planDemandRound(config, packet),
  });
}

export function planCouncilRound(config, input, context = {}) {
  return routeRound(config, input, context, planLegacyRound);
}

function planLegacyRound(config,input) {
  if(input?.version===3)return planDemandRound(config,input);
  return {...inspectLegacyPlan(config,input),firstLine:"Historical inspection only; do not dispatch or accept.",legacyInspection:true,executable:false,dispatchBlocked:true,closeBlocked:true,readyToClose:false};
}

export function inspectLegacyPlan(config, input) {
  if (input?.version !== 2 || !["investigate", "plan", "implement"].includes(input?.outcome) ||
      !TIERS.includes(input?.tier) || !text(input?.rationale) || typeof input?.architectureRequired !== "boolean") {
    return failure("round version 2 needs outcome (investigate/plan/implement), complexity tier, rationale and architectureRequired boolean");
  }
  const investigation = input.investigation;
  if (typeof investigation?.required !== "boolean" || !text(investigation.reason) ||
      (input.outcome === "investigate" && !investigation.required)) {
    return failure("investigation requires an explicit required boolean and reason; investigate outcome cannot skip it");
  }
  if ((input.tier === "trivial" || input.outcome === "investigate") && input.architectureRequired) {
    return failure("architecture requires a planned outcome and non-trivial tier");
  }
  if (input.outcome !== "implement" && input.slices !== undefined) {
    return failure("only implement outcomes accept slices; do not invent slices for early investigation/planning");
  }
  if (input.slices !== undefined) {
    const checked = validateSlices(input.slices);
    if (!checked.ok) return checked;
  }
  const exceptions = parentExceptions(input);
  if (!exceptions.ok) return exceptions;
  const resolved = resolveCouncil(config, input.grant, input);
  if (!resolved.ok) return resolved;
  const roles = resolved.roles;
  const recovery = recoveryRecords(input);
  if (!recovery.ok) return recovery;
  const fallbackRoles = ROLE_NAMES.filter((role) => !roles[role].usable && !roles[role].skipped &&
    roles[role].availableCount < Math.max(1, roles[role].quorum) && recovery.roles.has(role));
  const active = {
    investigation: investigation.required,
    plan: input.outcome !== "investigate" && (input.tier !== "trivial" || input.outcome === "plan"),
    architecture: input.architectureRequired,
    implement: input.outcome === "implement",
  };
  const phases = PHASE_ROUTES.map((phase) => ({ ...phase, required: active[phase.name],
    parent: exceptions.roles.has(phase.producer) || fallbackRoles.includes(phase.producer),
    selfReview: fallbackRoles.includes(phase.judge) }));
  if ([...exceptions.roles].some((role) => !phases.some((phase) => phase.required && phase.producer === role))) {
    return failure("parent exception must name an active producing role");
  }
  const blockers = [];
  const recoveryNeeded = new Set();
  const pendingVerification = [];
  for (const phase of phases.filter((phase) => phase.required)) {
    if (!phase.parent && !roles[phase.producer].usable) recoveryNeeded.add(phase.producer);
    if (!phase.selfReview && !roles[phase.judge].usable) recoveryNeeded.add(phase.judge);
    if (phase.selfReview) pendingVerification.push(`${phase.name}: independent ${phase.judge} unavailable; parent self-review only`);
    if (phase.producer === "workhorse" && (
        recovery.roles.get("workhorse")?.writerState === "uncertain" ||
        (input.seatFailures ?? []).some((row) => row.role === "workhorse" && row.writerState === "uncertain"))) {
      blockers.push("workhorse: previous writer state is uncertain; reconcile before replacement or parent writes");
    }
  }
  for (const role of recoveryNeeded) blockers.push(`${role}: bounded availability diagnosis required before automatic fallback`);
  const parentWrites = active.implement && phases.find((phase) => phase.name === "implement").parent;
  const firstLine = parentWrites
    ? exceptions.roles.has("workhorse") ? "Codex writes this round under the explicit owner exception for workhorse."
      : "Codex writes this round after bounded council recovery; specialist capability is unavailable."
    : "Codex orchestrates; specialists own investigation, plans, design, implementation and judgment.";
  const batches = [];
  const batchOf = new Map();
  const width = parentWrites ? 1 : Math.max(1, roles.workhorse.seats.length);
  for (const slice of input.slices ?? []) {
    const earliest = Math.max(0, ...(slice.dependsOn ?? []).map((id) => batchOf.get(id) + 1));
    let batch = earliest;
    while ((batches[batch]?.length ?? 0) >= width) batch += 1;
    batches[batch] ??= [];
    const seat = parentWrites ? null : roles.workhorse.seats[batches[batch].length] ?? null;
    const target = seat && input.grant.agents.find(entry => entry.kind === seat.agent &&
      entry.modelId === seat.model && entry.effortId === seat["reasoning-effort"])?.targetMode;
    batches[batch].push({ ...slice, writer: seat,
      targetMode: parentWrites ? "parent" : seat ? target : "unavailable",
      requiresFreshChild: !parentWrites });
    batchOf.set(slice.id, batch);
  }
  return { ok: true, errors: [], firstLine, tier: input.tier, outcome: input.outcome, rationale: input.rationale,
    roles, unavailable: resolved.unavailable, continuity: resolved.continuity, batches, phases,
    dispatchOrder: "fan-out independent work, join before dependencies", pendingVerification, fallbackRoles, recoveryNeeded: [...recoveryNeeded], blockers: [...new Set(blockers)],
    closeBlocked: blockers.length > 0,
    architectureSkipped: !input.architectureRequired };
}

// Gate evidence binds a judgment to one immutable artifact version and a fresh
// judge session. Changing the artifact requires collecting new judgments.
export function checkCouncilGate({ kind, artifact, judgements, seats, quorum }) {
  if (!["investigation", "plan", "architecture", "slice"].includes(kind) ||
      !text(artifact?.id) || !producersOf(artifact).length ||
      producersOf(artifact).some((producer) => !text(producer?.childId) || producer?.complete !== true) ||
      !Array.isArray(judgements) || !Array.isArray(seats) ||
      !Number.isSafeInteger(quorum) || quorum < 0) return failure("invalid gate input");
  const verdicts = kind === "slice" ? ["approve", "changes-requested", "blocking"] : ["accept", "revise", "reject"];
  const errors = [];
  const children = new Set();
  const seatKeys = new Set();
  const weakerIndependence = [];
  for (const judgement of judgements) {
    if (!text(judgement?.childId) || judgement.childId === "parent:codex" || children.has(judgement.childId) ||
        producersOf(artifact).some((producer) => producer.childId === judgement.childId)) errors.push("a judge must use a distinct, unique child session");
    children.add(judgement?.childId);
    if (judgement?.artifactId !== artifact.id || judgement?.complete !== true || !text(judgement?.reason)) {
      errors.push("judgment must completely read back the exact artifact version and include a reason");
    }
    const key = seatKey(judgement?.seat);
    if (!seats.some((seat) => sameSeat(seat, judgement?.seat)) || seatKeys.has(key)) {
      errors.push("judgment seat must be unique and currently eligible");
    }
    seatKeys.add(key);
    if (!verdicts.includes(judgement?.verdict)) errors.push("unknown gate verdict");
    if (judgement?.seat && producersOf(artifact).some((producer) => producer.seat?.agent === judgement.seat.agent &&
        producer.seat?.model === judgement.seat.model)) {
      weakerIndependence.push(judgement.childId);
    }
  }
  if (judgements.length < Math.max(1, quorum)) errors.push("judge quorum not met; close remains blocked");
  if (seats.some((seat) => !judgements.some((judgement) => sameSeat(seat, judgement?.seat)))) {
    errors.push("every selected judge must return a complete verdict; quorum does not hide missing dissent");
  }
  if (errors.length) return failure(...errors);
  const seen = judgements.map((entry) => entry.verdict);
  let state = "passed";
  if (seen.includes("reject")) state = "rejected";
  else if (seen.includes("blocking")) state = "blocked-owner-decision";
  else if (seen.includes("revise")) state = "revision-required";
  else if (seen.includes("changes-requested")) state = "changes-requested";
  return { ok: true, errors: [], state, weakerIndependence,
    overrideReason: null };
}

export function checkCouncilRound(config, input, context = {}) {
  return routeRound(config, input, context, checkLegacyRound);
}

function checkLegacyRound(config,input) {
  if(input?.version===3)return checkDemandRound(config,input);
  return {...failure("legacy v2 rounds are inspection-only; declare version 3 demand before execution or acceptance"),legacyInspection:true};
}

export function inspectLegacyRound(config, input) {
  const plan = inspectLegacyPlan(config, input);
  if (!plan.ok) return plan;
  const completion = input.completion === undefined ? {} : input.completion;
  if (completion === null || typeof completion !== "object" || Array.isArray(completion) ||
      (completion.slices !== undefined && !Array.isArray(completion.slices))) {
    return failure("completion must be an object with optional slice results");
  }
  const errors = [];
  const gates = [];
  let nextAction = null;
  if (input.completion !== undefined && (grantBinding(completion.grant) === null ||
      grantBinding(completion.grant) !== grantBinding(input.grant))) {
    errors.push("completion grant differs from the current task/turn, selected tuple, target or runtime/catalog revisions; refresh the round evidence");
  }
  const allowed = new Set(["grant", "slices", "effects", ...PHASE_ROUTES.filter((p) => p.name !== "implement").map((p) => p.name)]);
  for (const key of Object.keys(completion)) if (!allowed.has(key)) errors.push(`unknown completion field: ${key}`);
  const allEvidence = [completion.investigation, completion.plan, completion.architecture, ...(completion.slices ?? [])].filter(Boolean);
  const producerIds = allEvidence.flatMap((phase) => producersOf(phase?.artifact).map((row) => row?.childId))
    .filter((child) => child && child !== "parent:codex");
  const producerChildren = new Set(producerIds);
  const sessionFor = (id) => input.continuity?.sessions?.find((s) => s.childId === id);
  const lineageFor = (id) => sessionFor(id)?.continuity?.lineageId ?? id;
  const producerLineages = new Set(producerIds.map(lineageFor));
  function historyProves(id, role, dispatchMessageId, sourceRevision = input.continuity?.sourceRevision) {
    const session = sessionFor(id);
    return continuitySnapshotUsable(session, input) && typeof dispatchMessageId === "string" &&
      session.continuity.history.some((row) => row.role === role && row.messageId === dispatchMessageId &&
        row.sourceRevision === sourceRevision);
  }
  if (producerChildren.size !== producerIds.length) {
    for (const [field, ev] of [["investigator", completion.investigation], ["planner", completion.plan],
      ["architect", completion.architecture], ...(completion.slices ?? []).map((v) => ["workhorse", v])]) {
      if (!ev) continue;
      for (const producer of producersOf(ev.artifact)) {
        if (producerIds.filter((id) => id === producer.childId).length > 1 &&
            !historyProves(producer.childId, field, producer.dispatchMessageId ?? ev.artifact.dispatchMessageId, ev.artifact.sourceRevision)) {
          errors.push("each producing phase and slice needs fresh child sessions or host role history bound to each dispatch message");
        }
      }
    }
  }
  const artifactIds = allEvidence.map((evidence) => evidence?.artifact?.id).filter(text);
  if (new Set(artifactIds).size !== artifactIds.length) errors.push("produced artifact IDs must be unique across phases and slices");
  const judgeChildren = new Set();
  const judgeUses = allEvidence.flatMap((e) => Array.isArray(e.judgements) ? e.judgements : []);
  const judgeDispatches = new Set();
  function gate(kind, evidence, route, inputs, expectedWriter) {
    if (nextAction) {
      if (evidence) errors.push(`${kind}: dependent work appeared before ${nextAction.phase} completed its required gate`);
      return false;
    }
    if (!evidence) {
      nextAction = { phase: kind, role: route.parent ? "Codex" : route.producer, action: "produce", inputs };
      return false;
    }
    const artifact = evidence.artifact;
    const producers = producersOf(artifact);
    const producer = plan.roles[route.producer];
    const isParent = producers.length === 1 && producers[0]?.childId === "parent:codex";
    if (route.parent ? !isParent : isParent || !producer.usable || producers.some((row) =>
      !producer.seats.some((seat) => sameSeat(seat, row?.seat)))) errors.push(`${kind}: producer does not match the round plan or lacks an explicit owner exception`);
    if (kind === "slice" && (producers.length !== 1 || (!route.parent && !sameSeat(expectedWriter, producers[0]?.seat)))) {
      errors.push("slice: exactly one assigned writer must produce the artifact");
    }
    if (!route.parent && kind !== "slice" && (producers.length !== producer.seats.length ||
        producer.seats.some((seat) => !producers.some((row) => row?.complete === true && sameSeat(seat, row?.seat))))) {
      errors.push(`${kind}: all selected producers need complete, independent result readback`);
    }
    if (!text(artifact?.id) || !producers.length || producers.some((row) => !text(row?.childId) || row?.complete !== true)) {
      errors.push(`${kind}: artifact identity and complete producer readback required`);
    }
    if (!Array.isArray(artifact?.inputs) || JSON.stringify(artifact.inputs) !== JSON.stringify(inputs)) {
      errors.push(`${kind}: artifact inputs must match exact accepted upstream artifact IDs in order`);
    }
    if (kind === "investigation" && (typeof evidence.readyForPlanning !== "boolean" || !text(evidence.summary))) {
      errors.push("investigation: readiness for planning and an evidence summary are required");
    }
    if (route.selfReview) {
      // Retained dissent cannot be erased by calling the producer its own judge.
      // Partial independent replies remain evidence, never an invented quorum.
      const prior = evidence.judgements ?? [];
      if (!Array.isArray(prior) || prior.some((row) =>
          !text(row?.childId) || row.childId === "parent:codex" || producerChildren.has(row.childId) ||
          row.artifactId !== artifact?.id || row.complete !== true || !text(row.reason) ||
          !config.roles[route.judge].seats.some((seat) => sameSeat(seat, row.seat)) ||
          row.verdict !== (kind === "slice" ? "approve" : "accept"))) {
        errors.push(`${kind}: unresolved or invalid independent findings cannot be bypassed by fallback`);
      }
      const retainedChildren = new Set();
      const retainedSeats = new Set();
      for (const row of Array.isArray(prior) ? prior : []) {
        if (retainedChildren.has(row?.childId) || judgeChildren.has(row?.childId) || retainedSeats.has(seatKey(row?.seat))) {
          errors.push(`${kind}: retained judges must use unique seats and fresh child sessions`);
        }
        retainedChildren.add(row?.childId);
        retainedSeats.add(seatKey(row?.seat));
        judgeChildren.add(row?.childId);
      }
      const healthy = plan.roles[route.judge].availableSeats;
      if (healthy.some((seat) => !Array.isArray(prior) || !prior.some((row) => sameSeat(seat, row?.seat)))) {
        nextAction = { phase: kind, role: route.judge, action: "judge", artifactId: artifact?.id };
        return false;
      }
      const review = evidence.selfReview;
      if (review === undefined) {
        nextAction = { phase: kind, role: "Codex", action: "self-review", artifactId: artifact?.id };
        return false;
      }
      if (review?.artifactId !== artifact?.id || review?.complete !== true || !text(review?.reason) ||
          !["pass", "revise"].includes(review?.verdict) || !Array.isArray(review?.checks) || !review.checks.length ||
          review.checks.some((check) => !text(check?.check) || !["passed", "failed", "not-run"].includes(check?.result))) {
        errors.push(`${kind}: self-review needs exact artifact, completion, reason, verdict and observed checks`);
        return false;
      }
      gates.push({ kind, artifactId: artifact.id, state: "self-reviewed", independent: false });
      if (review.verdict !== "pass" || review.checks.some((check) => check.result !== "passed")) {
        nextAction = { phase: kind, role: route.parent ? "Codex" : route.producer, action: "resolve", state: "self-review-revision" };
        return false;
      }
      return true;
    }
    if (evidence.selfReview !== undefined) errors.push(`${kind}: available independent judges cannot be replaced by parent self-review`);
    if (evidence.judgements === undefined || (Array.isArray(evidence.judgements) && !evidence.judgements.length)) {
      nextAction = { phase: kind, role: route.judge, action: "judge", artifactId: artifact?.id };
      return false;
    }
    const judge = plan.roles[route.judge];
    const result = checkCouncilGate({ ...evidence, kind, seats: judge.seats, quorum: judge.quorum });
    for (const judgment of Array.isArray(evidence.judgements) ? evidence.judgements : []) {
      const reusedJudge = judgeUses.filter((row) => row?.childId === judgment?.childId).length > 1;
      const dispatchKey = JSON.stringify([judgment?.childId, judgment?.dispatchMessageId]);
      if (reusedJudge && (!historyProves(judgment.childId, route.judge, judgment.dispatchMessageId, artifact.sourceRevision) ||
          judgeDispatches.has(dispatchKey))) errors.push(`${kind}: each judged artifact requires a distinct host dispatch identity`);
      if (reusedJudge) judgeDispatches.add(dispatchKey);
      if ((judgeChildren.has(judgment?.childId) && !historyProves(judgment.childId, route.judge, judgment.dispatchMessageId, artifact.sourceRevision)) || producerLineages.has(lineageFor(judgment?.childId))) {
        errors.push(`${kind}: a judging child needs same-role history and must not share producer lineage`);
      }
      judgeChildren.add(judgment?.childId);
    }
    gates.push({ kind, artifactId: artifact?.id, ...result });
    if (!result.ok) errors.push(...result.errors.map((error) => `${kind}: ${error}`));
    if (!result.ok || result.state !== "passed") {
      nextAction = { phase: kind, role: ["rejected", "blocked-owner-decision"].includes(result.state) ? "owner" : route.parent ? "Codex" : route.producer,
        action: "resolve", state: result.state ?? "incomplete", artifactId: artifact?.id };
      return false;
    }
    return true;
  }
  let inputs = [];
  for (const route of plan.phases.filter((phase) => phase.name !== "implement")) {
    if (!route.required) {
      if (completion[route.name] !== undefined) errors.push(`${route.name}: evidence supplied for a skipped phase`);
      continue;
    }
    const evidence = completion[route.name];
    if (gate(route.name, evidence, route, inputs)) {
      inputs = [evidence.artifact.id];
      if (route.name === "investigation" && input.outcome !== "investigate" && !evidence.readyForPlanning) {
        nextAction = { phase: "investigation", role: route.parent ? "Codex" : "investigator", action: "resolve", state: "inconclusive" };
      }
    }
  }
  const assignments = plan.batches.flat();
  const results = completion.slices ?? [];
  const resultIds = results.map((slice) => slice?.id);
  if (new Set(resultIds).size !== resultIds.length || resultIds.some((id) => !assignments.some((slice) => slice.id === id))) {
    errors.push("slice results must match planned slices exactly once");
  }
  const route = plan.phases.find((phase) => phase.name === "implement");
  if (route.required && !assignments.length && !nextAction) nextAction = { phase: "implement", role: "Codex", action: "prepare-slices", inputs };
  const worktrees = new Set();
  const nextActions = [];
  for (const batch of plan.batches) {
    const prerequisiteAction = nextAction;
    const batchActions = [];
    for (const slice of batch) {
      nextAction = prerequisiteAction;
      const evidence = results.find((entry) => entry?.id === slice.id);
      const upstream = [...inputs, ...(slice.dependsOn ?? []).map((id) => results.find((row) => row?.id === id)?.artifact?.id)];
      const priorAction = nextAction;
      gate("slice", evidence, route, upstream, slice.writer);
      if (!priorAction && nextAction) {
        nextAction.sliceId = slice.id;
        batchActions.push(nextAction);
      }
      if (!evidence) continue;
      const result = evidence.worktree;
      if (!text(result?.path) || result.path === "/" || resolve(result.path) !== result.path || (!route.parent && [...worktrees].some((root) =>
        typeof root === "string" && (root === result.path || root.startsWith(result.path + "/") || result.path.startsWith(root + "/")))) ||
          !text(result?.baseCommit) || !text(result?.headCommit) || !text(result?.branch) ||
          evidence.artifact?.baseCommit !== result?.baseCommit || evidence.artifact?.headCommit !== result?.headCommit ||
          (!route.parent && result?.isolatedClone !== true) || result?.complete !== true ||
          !Array.isArray(result?.changedFiles) || !result.changedFiles.length ||
          result.changedFiles.some((file) => !validOwnedPath(file) ||
            !slice.files.some((owned) => file === owned || file.startsWith(owned + "/")))) {
        errors.push(`${slice.id}: incomplete checkout readback, overlapping ACP clones, or writes outside ownership`);
      }
      worktrees.add(result?.path);
    }
    nextAction = prerequisiteAction ?? batchActions[0] ?? null;
    if (!prerequisiteAction) nextActions.push(...batchActions);
  }
  if (input.outcome !== "implement" && completion.slices !== undefined) errors.push("read-only outcomes cannot contain slice results");
  const effects = completion.effects === undefined ? [] : completion.effects;
  if (!Array.isArray(effects) || effects.some((effect) =>
    !["commit", "merge", "push", "pull-request", "ci-monitor"].includes(effect?.effect) ||
    effect?.authorized !== true || !text(effect?.target) || !text(effect?.authority) ||
    effect?.threadId !== input.threadId || effect?.turnId !== input.turnId ||
    !Array.isArray(effect?.artifactIds) || JSON.stringify(effect.artifactIds) !== JSON.stringify(results.map((row) => row?.artifact?.id)))) {
    errors.push("each requested close effect needs exact reviewed artifacts, target and current-turn owner authority");
  }
  if (Array.isArray(effects) && effects.length && (nextAction || input.outcome !== "implement")) errors.push("effects require completed implementation and all applicable gates");
  if (Array.isArray(effects) && effects.some((effect) => effect?.requiresIndependentReview !== undefined &&
      typeof effect.requiresIndependentReview !== "boolean")) errors.push("requiresIndependentReview must be a boolean when supplied");
  const localWorkComplete = errors.length === 0 && !plan.closeBlocked && !nextAction;
  const independentReviewComplete = localWorkComplete && plan.pendingVerification.length === 0;
  const effectsBlocked = Array.isArray(effects) && effects.some((effect) =>
    effect?.requiresIndependentReview !== false && !independentReviewComplete);
  const readyToClose = localWorkComplete && errors.length === 0 && !effectsBlocked;
  const blocked = plan.closeBlocked || errors.length > 0 || effectsBlocked || nextAction?.action === "resolve" ||
    nextActions.some((action) => action.action === "resolve");
  if (plan.recoveryNeeded.length && !allEvidence.length) {
    nextAction = { phase: "recovery", role: "Codex", action: "diagnose-availability", roles: plan.recoveryNeeded };
    nextActions.splice(0, nextActions.length, nextAction);
  }
  return { ...plan, ok: errors.length === 0, errors, gates, nextAction, nextActions: nextActions.length ? nextActions : nextAction ? [nextAction] : [], readyToClose,
    localWorkComplete: localWorkComplete && errors.length === 0, independentReviewComplete: independentReviewComplete && errors.length === 0,
    effectsBlocked, verification: independentReviewComplete ? "independently-reviewed" : localWorkComplete ? "self-reviewed-only" : "incomplete",
    dispatchBlocked: blocked, phase: readyToClose ? "complete" : blocked ? "blocked" : "in-progress",
    evidenceBoundary: "offline checks only; refresh live grants, artifacts and effect authority before acting" };
}

// The printed check result is bounded. Packet text is echoed into errors and
// next actions, so one long string or a very long list must not flood the output
// the coordinator reads. Structure and leading text stay; the exit code still
// comes from the unbounded result.
const CHECK_OUTPUT_TEXT = 1000;
const CHECK_OUTPUT_ITEMS = 200;
const CHECK_OUTPUT_NODES = 512;
const CHECK_OUTPUT_DEPTH = 8;
const CHECK_OUTPUT_BYTES = 12 * 1024;
export function boundCheckOutput(value) {
  let remaining = CHECK_OUTPUT_NODES;
  const seen = new WeakSet();
  function visit(item, depth) {
    if (remaining-- <= 0 || depth > CHECK_OUTPUT_DEPTH) return "[additional output omitted]";
    if (typeof item === "string") return item.length <= CHECK_OUTPUT_TEXT ? item
      : `${item.slice(0, CHECK_OUTPUT_TEXT)}...[${item.length - CHECK_OUTPUT_TEXT} characters omitted]`;
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[repeated output omitted]";
    seen.add(item);
    if (Array.isArray(item)) {
      const values = [];
      for (const entry of item.slice(0, CHECK_OUTPUT_ITEMS)) {
        if (remaining <= 0) break;
        values.push(visit(entry, depth + 1));
      }
      return item.length > values.length
        ? [...values, `...[${item.length - values.length} items omitted]`] : values;
    }
    const sourceEntries = Object.entries(item), entries = [];
    for (const [key, entry] of sourceEntries.slice(0, CHECK_OUTPUT_ITEMS)) {
      if (remaining <= 0) break;
      entries.push([key.slice(0, CHECK_OUTPUT_TEXT), visit(entry, depth + 1)]);
    }
    if (entries.length < sourceEntries.length) {
      let key = "__outputOmitted";
      while (entries.some(([existing]) => existing === key)) key += "_";
      entries.push([key, `${sourceEntries.length - entries.length} properties omitted`]);
    }
    return Object.fromEntries(entries);
  }
  return visit(value, 0);
}

export function stringifyCheckOutput(result) {
  const output = JSON.stringify(boundCheckOutput(result), null, 2);
  if (Buffer.byteLength(output, "utf8") <= CHECK_OUTPUT_BYTES) return output;
  return JSON.stringify({ ok: result?.ok === true,
    ...(typeof result?.readyToClose === "boolean" ? { readyToClose: result.readyToClose } : {}),
    ...(Array.isArray(result?.errors) ? { errorCount: result.errors.length,
      errors: result.errors.slice(0, 3).map(error => typeof error === "string"
        ? error.slice(0, 300) : "[structured error omitted]") } : {}),
    outputTruncated: true, message: "Check result exceeded the output limit." });
}

export function runCouncilRoundCli(args = process.argv.slice(2), context = {}) {
  try {
    const [mode, directory, packet, ...extra] = args;
    const requireReady = extra.length === 1 && extra[0] === "--require-ready";
    if (mode !== "--check" || !directory || !packet || (extra.length && !requireReady)) {
      throw new Error("usage: council-round.mjs --check <project-root-or-council-dir> <round.json> [--require-ready]");
    }
    const result = checkCouncilRound(loadCouncilDirectory(directory), JSON.parse(readFileSync(packet, "utf8")), context);
    process.stdout.write(stringifyCheckOutput(result) + "\n");
    if (!result.ok || (requireReady && result.readyToClose !== true)) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(String(error?.message ?? error).slice(0, CHECK_OUTPUT_TEXT) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCouncilRoundCli();
}
