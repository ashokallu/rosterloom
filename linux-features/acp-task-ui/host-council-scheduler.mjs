// Pure choice of the next admissions (Phase 4 design, section 9).
//
// No I/O, clock or retained state: protection, service order and unsettled
// intents all come from the caller's durable records, so a restart changes
// nothing. A proposal grants no custody; only the store's commit does.

import { compatible, isCanonicalResource, overlaps, providerKey } from "./host-resource-identity.mjs";

const FINAL_STATES = new Set(["released", "transferred"]);
const WAITABLE_STATES = new Set(["reserved", "active"]);

function invalid(message) {
  throw new TypeError(message);
}

function count(value, label, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) invalid(`${label} must be a non-negative integer`);
  return value;
}

function ceiling(value, label) {
  return value === undefined || value === null ? null : count(value, label);
}

function amount(value, label) {
  if (value === undefined || value === null) return null;
  if (!Number.isFinite(value) || value < 0) invalid(`${label} must be a non-negative number`);
  return value;
}

function own(map, key) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function oldestFirst(a, b) {
  return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function checkDemand(demand) {
  if (!Array.isArray(demand)) invalid("demand must be a list");
  const seen = new Set();
  for (const item of demand) {
    for (const field of ["id", "taskId", "role", "intentKey"]) {
      if (typeof item?.[field] !== "string" || !item[field]) invalid(`demand ${field} is required`);
    }
    if (!Number.isFinite(item.order)) invalid("demand order is required");
    if (typeof item.mandatory !== "boolean") invalid("demand mandatory is required");
    if (seen.has(item.id)) invalid("demand ids must be unique");
    seen.add(item.id);
  }
}

// Readiness must be stated; an absent flag is not readiness.
function unreadyReason(item) {
  if (item.dependenciesMet !== true) return "dependencies";
  if (item.authorized !== true) return "authority";
  if (item.awaitingOwnerDecision) return "owner-decision";
  if (item.ready !== true) return "readiness";
  if (!Array.isArray(item.resources)) return "effects-unknown";
  if (item.provider != null && (!isCanonicalResource(item.provider) || item.provider.class !== "provider")) {
    return "provider-invalid";
  }
  if (item.replaces && !(item.replaces.reason && item.replaces.settled === true)) return "replacement-unproven";
  return null;
}

function usageOf(item) {
  return {
    ledgerIds: [...(item.ledgerIds ?? [])],
    calls: count(item.calls, "calls", 1),
    spend: amount(item.spend, "spend"),
    rounds: count(item.rounds, "rounds", 0),
  };
}

function ledgerState(ledgers) {
  return new Map(Object.entries(ledgers ?? {}).map(([id, ledger]) => [id, {
    calls: ceiling(ledger.calls, "ledger calls"),
    spend: amount(ledger.spend, "ledger spend"),
    rounds: ceiling(ledger.rounds, "ledger rounds"),
  }]));
}

// `mandatory` is every ready mandatory item that has not yet reserved usage.
function ledgerHold(item, mandatory, ledgers) {
  const usage = usageOf(item);
  for (const id of usage.ledgerIds) {
    const ledger = ledgers.get(id);
    if (!ledger) return "ledger-unknown";
    const owed = item.mandatory ? [] : mandatory
      .filter((other) => other.id !== item.id && (other.ledgerIds ?? []).includes(id))
      .map(usageOf);
    for (const dimension of ["calls", "spend", "rounds"]) {
      const remaining = ledger[dimension];
      if (remaining === null) continue;
      if (usage[dimension] === null) return "spend-unbounded";
      if (usage[dimension] > remaining) return dimension;
      if (owed.some((other) => other[dimension] === null)) return "mandatory-budget";
      const reserved = owed.reduce((sum, other) => sum + other[dimension], 0);
      if (usage[dimension] + reserved > remaining) return "mandatory-budget";
    }
  }
  return null;
}

/**
 * The call and spend invariant for the store's usage-reserving commit: run it
 * inside the store lock against current demand and ledger remainders.
 */
export function checkLedgers({ item, demand, ledgers }) {
  checkDemand(demand);
  const mandatory = demand.filter((other) => other.mandatory && !unreadyReason(other));
  const reason = ledgerHold(item, mandatory, ledgerState(ledgers));
  return { ok: reason === null, reason };
}

// Would `holder`'s access block `wanted`?
function blocks(holder, wanted) {
  return overlaps(holder.resource, wanted.resource) && !compatible(holder.mode, wanted.mode).allowed;
}

// Whether two demand items could not hold their resources at once.
function exclusive(a, b) {
  return a.resources.some((left) => b.resources.some((right) => blocks(left, right) || blocks(right, left)));
}

function ceilingsOf(item, limits) {
  const list = [];
  if (item.provider) {
    const key = providerKey(item.provider);
    const limit = own(limits.providers, key);
    if (limit !== undefined && limit !== null) list.push({ name: `provider:${key}`, reason: "provider", limit });
  }
  const role = own(limits.roles, item.role);
  if (role !== undefined && role !== null) list.push({ name: `role:${item.role}`, reason: "role-capacity", limit: role });
  if (limits.global !== null) list.push({ name: "global", reason: "global-capacity", limit: limits.global });
  return list;
}

function occupies(allocation, name) {
  if (name === "global") return true;
  if (name.startsWith("role:")) return name === `role:${allocation.role}`;
  return name === `provider:${allocation.providerKey}`;
}

// Units of a ceiling held back for waiting mandatory work. Items that exclude
// one another cannot run together, so they share one unit.
function heldUnits(waiting, name) {
  const counted = [];
  for (const entry of waiting) {
    if (!entry.ceilings.includes(name) || !(entry.protected || entry.fullCeilings.has(name))) continue;
    if (!counted.some((other) => exclusive(other.item, entry.item))) counted.push(entry);
  }
  return counted.length;
}

function sessionChoice(item, busy, held) {
  const request = item.session;
  if (!request) return { session: null };
  const retained = request.retained ?? [];
  const unavailable = (entry) => entry.busy === true || busy.has(entry.sessionId) || held.has(entry.sessionId);
  if (request.named) {
    // A named seat queues while busy and is never replaced automatically.
    const seat = retained.find((entry) => entry.sessionId === request.named);
    if (!seat || seat.compatible !== true) return { reason: "seat-unavailable", awaited: [] };
    if (unavailable(seat)) return { reason: "seat-busy", awaited: [seat.sessionId] };
    return { session: { mode: "retained", sessionId: seat.sessionId } };
  }
  const usable = retained.filter((entry) => entry.compatible === true);
  const free = usable.filter((entry) => !unavailable(entry))
    .sort((a, b) => (b.warmth ?? 0) - (a.warmth ?? 0) || String(a.sessionId).localeCompare(String(b.sessionId)));
  if (free.length) return { session: { mode: "retained", sessionId: free[0].sessionId } };
  if (request.newAllowed === true) return { session: { mode: "new" } };
  if (usable.length) return { reason: "session-busy", awaited: usable.map((entry) => entry.sessionId) };
  return { reason: "no-session", awaited: [] };
}

/**
 * Propose admissions in commit order. Commit them one at a time and, on the
 * first refused commit, discard the rest and select again.
 *
 * demand:   undispatched work (see the field list in the module contract below)
 * capacity: { global, roles: {role: n}, providers: {providerKey: n}, allocations }
 *   allocation: { holderId, intentKey, role, providerKey, providerSlot,
 *                 sessionId, state, capacityDependents }
 * claims:   { holderId, intentKey, sessionId, state, resources: [{resource, mode}] }
 * ledgers:  { id: { calls, spend, rounds } }, remaining; null means no ceiling
 * demand item: { id, revision, taskId, role, intentKey, order, mandatory,
 *   dependenciesMet, authorized, ready, awaitingOwnerDecision,
 *   resources: [{resource, mode}], provider, bypass: {count, protected},
 *   ledgerIds, calls, spend, rounds, replaces: {reason, settled},
 *   session: { named, newAllowed, retained: [{sessionId, compatible, busy, warmth}] } }
 */
export function selectAdmissions({
  demand,
  capacity = {},
  claims = [],
  ledgers = {},
  taskService = {},
  unsettledIntents = [],
  revision = null,
  now,
}) {
  checkDemand(demand);
  if (!Number.isFinite(now)) invalid("now is required");
  if (!Array.isArray(claims)) invalid("claims must be a list");
  const limits = {
    global: ceiling(capacity.global, "global capacity"),
    roles: capacity.roles ?? {},
    providers: capacity.providers ?? {},
  };
  for (const value of [...Object.values(limits.roles), ...Object.values(limits.providers)]) {
    ceiling(value, "capacity limit");
  }

  const holders = claims.filter((claim) => !FINAL_STATES.has(claim.state));
  // Capacity is released when no provider attempt depends on it, independently
  // of the holder's file claims.
  const allocations = (capacity.allocations ?? []).filter(
    (entry) => !(Array.isArray(entry.capacityDependents) && entry.capacityDependents.length === 0),
  );
  const unsettled = new Set(unsettledIntents);
  const busy = new Map();
  for (const holder of [...holders, ...allocations]) {
    if (holder.intentKey) unsettled.add(holder.intentKey);
    if (holder.sessionId) {
      const waitable = WAITABLE_STATES.has(holder.state) && busy.get(holder.sessionId) !== false;
      busy.set(holder.sessionId, waitable);
    }
  }

  const remaining = ledgerState(ledgers);
  const admissions = [];
  const held = new Map();
  const waiting = []; // mandatory items currently waiting on reserved or active holders
  const served = new Map();

  const hold = (item, reason, suspended = false) => {
    held.set(item.id, { demandId: item.id, reason, suspended });
  };
  const pending = [];
  for (const item of [...demand].sort(oldestFirst)) {
    const reason = unreadyReason(item);
    if (reason) hold(item, reason, true);
    else pending.push(item);
  }
  const owedMandatory = new Map(
    pending.filter((item) => item.mandatory && !unsettled.has(item.intentKey)).map((item) => [item.id, item]),
  );

  const consider = (item) => {
    if (unsettled.has(item.intentKey)) return hold(item, "intent-unsettled");
    const budget = ledgerHold(item, [...owedMandatory.values()], remaining);
    if (budget) return hold(item, budget, true);

    const reasons = [];
    const waitedResources = new Set();
    const fullCeilings = new Set();
    let suspended = false;

    item.resources.forEach((wanted, index) => {
      for (const claim of holders) {
        const entries = Array.isArray(claim.resources) ? claim.resources : [{}];
        if (!entries.some((entry) => blocks(entry, wanted))) continue;
        reasons.push("S02.a:conflict");
        waitedResources.add(index);
        if (!WAITABLE_STATES.has(claim.state)) suspended = true;
      }
      for (const entry of waiting) {
        const contested = entry.item.resources.some(
          (other, position) => (entry.protected || entry.waitedResources.has(position)) && blocks(wanted, other),
        );
        if (!contested) continue;
        reasons.push("reserved-for-mandatory");
        waitedResources.add(index);
      }
    });

    const ceilings = ceilingsOf(item, limits);
    for (const { name, reason, limit } of ceilings) {
      const users = allocations.filter((allocation) => occupies(allocation, name));
      const free = limit - users.length;
      if (free <= 0) {
        reasons.push(reason);
        fullCeilings.add(name);
        // A full ceiling with no waitable holder cannot be waited out.
        if (!users.some((user) => WAITABLE_STATES.has(user.state))) suspended = true;
      } else if (free <= heldUnits(waiting, name)) {
        reasons.push("reserved-for-mandatory");
        fullCeilings.add(name);
      }
    }

    const reservedSessions = new Set(waiting.flatMap((entry) => [...entry.sessions]));
    const choice = sessionChoice(item, busy, reservedSessions);
    if (choice.reason) {
      reasons.push(choice.reason);
      if (!choice.awaited.length || choice.awaited.some((id) => busy.get(id) === false)) suspended = true;
    }

    if (reasons.length) {
      hold(item, reasons[0], suspended);
      if (item.mandatory && !suspended) {
        waiting.push({
          item,
          waitedResources,
          fullCeilings,
          ceilings: ceilings.map((entry) => entry.name),
          sessions: new Set(choice.awaited ?? []),
          protected: item.bypass?.protected === true || (item.bypass?.count ?? 0) > 0,
        });
      }
      return undefined;
    }

    // Admission is possible. Record what it takes from waiting mandatory work.
    const lastUnits = ceilings
      .filter(({ name, limit }) =>
        limit - allocations.filter((allocation) => occupies(allocation, name)).length - 1 - heldUnits(waiting, name) <= 0)
      .map((entry) => entry.name);
    const bypassed = waiting.filter((entry) => !entry.protected && (
      entry.item.resources.some((other) => item.resources.some((wanted) => blocks(wanted, other)))
      || entry.ceilings.some((name) => lastUnits.includes(name))
      || (choice.session?.sessionId !== undefined && entry.item.session?.named === choice.session.sessionId)
    ));
    for (const entry of bypassed) entry.protected = true;

    const key = item.provider ? providerKey(item.provider) : null;
    let providerSlot = null;
    if (key !== null && own(limits.providers, key) != null) {
      const taken = new Set(allocations.filter((entry) => entry.providerKey === key).map((entry) => entry.providerSlot));
      providerSlot = 0;
      while (taken.has(providerSlot)) providerSlot += 1;
    }
    const usage = usageOf(item);
    for (const id of usage.ledgerIds) {
      const ledger = remaining.get(id);
      for (const dimension of ["calls", "spend", "rounds"]) {
        if (ledger[dimension] !== null) ledger[dimension] -= usage[dimension];
      }
    }
    const sessionId = choice.session?.sessionId;
    const holder = { holderId: item.id, intentKey: item.intentKey, sessionId, state: "reserved" };
    holders.push({ ...holder, resources: item.resources });
    allocations.push({ ...holder, role: item.role, providerKey: key, providerSlot });
    if (sessionId !== undefined) busy.set(sessionId, busy.get(sessionId) !== false);
    unsettled.add(item.intentKey);
    owedMandatory.delete(item.id);
    served.set(item.taskId, admissions.length);
    admissions.push({
      demandId: item.id,
      taskId: item.taskId,
      intentKey: item.intentKey,
      role: item.role,
      mandatory: item.mandatory,
      resources: item.resources,
      providerKey: key,
      providerSlot,
      session: choice.session,
      usage,
      // The commit that takes these claims also marks each as bypassed and protected.
      bypasses: bypassed.map((entry) => entry.item.id),
      expectedRevisions: Object.fromEntries(
        [item, ...bypassed.map((entry) => entry.item)].map((entry) => [entry.id, entry.revision ?? null]),
      ),
    });
    return undefined;
  };

  for (const item of pending.filter((entry) => entry.mandatory)) consider(item);

  // Optional work: the least recently served task first, then its oldest item.
  const optional = pending.filter((item) => !item.mandatory);
  const rank = (item) => (served.has(item.taskId)
    ? [1, served.get(item.taskId)]
    : [0, own(taskService, item.taskId) ?? Number.MIN_SAFE_INTEGER]);
  while (optional.length) {
    optional.sort((a, b) => {
      const left = rank(a);
      const right = rank(b);
      return left[0] - right[0] || left[1] - right[1] || oldestFirst(a, b);
    });
    consider(optional.shift());
  }

  const protectedIds = new Set(waiting.filter((entry) => entry.protected).map((entry) => entry.item.id));
  for (const item of demand) {
    if (item.bypass?.protected === true || (item.bypass?.count ?? 0) > 0) protectedIds.add(item.id);
  }
  return {
    revision,
    decidedAt: now,
    admissions,
    waiting: [...held.values()].map((entry) => ({ ...entry, protected: protectedIds.has(entry.demandId) })),
    notConfigured: limits.global === null ? ["global"] : [],
  };
}
