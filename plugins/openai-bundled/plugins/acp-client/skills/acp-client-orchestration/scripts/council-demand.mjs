// Shared pure demand contract. Canonical source: shipped council-demand.mjs.
// Host config/continuity and the shipped resolver consume checked identical copies;
// ranking and assignment planning stay in council-round. Unknown is not empty, and a populated unavailable
// council is not a Main producer exception.
export const COUNCIL_ROLE_NAMES = Object.freeze([
  "investigator", "planner", "architect", "workhorse", "critic", "code-reviewer",
]);

// The Pi API-key adapter owns one billing turn per provider, across that
// provider's models and efforts. This is a planning ceiling for this known
// adapter, not evidence of an upstream provider limit or live availability.
// A contract test compares this list with the host's provider registry.
export const PI_API_KEY_SERIAL_PROVIDERS = Object.freeze([
  "deepseek", "xiaomi-token-plan-sgp", "kimi-coding", "minimax", "qwen-token-plan",
]);
const piSerialProviders = new Set(PI_API_KEY_SERIAL_PROVIDERS);
const exactSeatKey = seat => JSON.stringify([seat?.agent, seat?.model, seat?.["reasoning-effort"]]);

export function seatConcurrencyKey(seat) {
  if (seat?.agent !== "pi" || typeof seat.model !== "string") return null;
  const slash = seat.model.indexOf("/");
  const provider = slash > 0 ? seat.model.slice(0, slash) : null;
  return piSerialProviders.has(provider) ? `pi-api-key:${provider}` : null;
}

// Preserve assignment order and identity. A later non-conflicting seat may
// fill a wave, while a repeated exact seat or Pi provider waits for the next.
export function scheduleDemandWaves(seats, { capacity } = {}) {
  if (!Array.isArray(seats) || !Number.isSafeInteger(capacity) || capacity < 0 || (capacity === 0 && seats.length > 0))
    throw new TypeError("demand waves need nonnegative capacity, positive when seats are assigned");
  let pending = [...seats];
  const waves = [];
  while (pending.length) {
    const wave = [], remainder = [], usedSeats = new Set(), usedProviders = new Set();
    for (const seat of pending) {
      const key = exactSeatKey(seat), provider = seatConcurrencyKey(seat);
      if (wave.length >= capacity || usedSeats.has(key) || (provider !== null && usedProviders.has(provider))) {
        remainder.push(seat); continue;
      }
      wave.push(seat); usedSeats.add(key); if (provider !== null) usedProviders.add(provider);
    }
    waves.push(wave); pending = remainder;
  }
  return waves;
}

export function classifyDeclaredCouncil(config) {
  if(config?.ok!==true || !config.roles || COUNCIL_ROLE_NAMES.some(role=>!Array.isArray(config.roles[role]?.seats)))
    return {state:"unknown",mainMayExecute:false,held:true,reason:"missing, invalid or unknown council configuration"};
  const seats=COUNCIL_ROLE_NAMES.reduce((n,role)=>n+config.roles[role].seats.length,0);
  return seats ? {state:"populated",mainMayExecute:false,held:false,reason:"populated declaration; eligibility is separate"}
    : {state:"empty",mainMayExecute:true,held:false,reason:"valid declaration has zero seats across all roles"};
}

export function classifyEffectiveCouncil(config, resolved = null) {
  const declared=classifyDeclaredCouncil(config);
  if(declared.state!=="populated")return declared;
  if (!resolved?.roles) return {state:"unknown",mainMayExecute:false,held:true,reason:"eligibility snapshot missing"};
  const eligible = resolved?.roles
    ? COUNCIL_ROLE_NAMES.reduce((count, role) => count + (resolved.roles[role]?.availableCount ?? 0), 0)
    : null;
  if (eligible === 0) {
    return { state: "populated-unavailable", mainMayExecute: false, held: true,
      reason: "populated council has no eligible available seat" };
  }
  return { state: "populated", mainMayExecute: false, held: false, reason: "populated council", eligible };
}

export function demandWaves(eligibleSeats, { required, capacity, width, independent=true }) {
  if (!Number.isSafeInteger(required) || required < 0) return { ok: false, reason: "required coverage is invalid" };
  if (!Number.isSafeInteger(capacity) || capacity < 1) return { ok: false, reason: "capacity ceiling is invalid" };
  if (!Number.isSafeInteger(width) || width < 1) return { ok: false, reason: "width ceiling is invalid" };
  const pool = eligibleSeats.slice(0, width);
  if (required>0 && (pool.length===0 || independent && pool.length < required)) {
    return { ok: false, held: true, reason: "eligible coverage is short of required demand",
      required, eligible: pool.length, capacity, assigned: [], waves: [] };
  }
  const assigned = independent?pool.slice(0,required):Array.from({length:required},(_,i)=>pool[i%pool.length]);
  capacity=Math.min(capacity,Math.max(1,pool.length));
  const waves = scheduleDemandWaves(assigned,{capacity});
  return { ok: true, held: false, required, eligible: pool.length, capacity, assigned, waves };
}

// Explain the join without probing a provider or treating cached evidence as
// dispatch authority. The caller supplies only task-bound child observations.
export function explainCouncilSeats(roles, grants, observations, children, now=Date.now()) {
  return Object.fromEntries(Object.entries(roles).map(([role,block])=>[role,block.seats.map(seat=>{
    const grant=grants.find(g=>g.kind===seat.agent&&g.modelId===seat.model&&g.effortId===seat['reasoning-effort']);
    const observation=observations[seat.agent];
    const cacheCurrent=!!observation&&Number.isFinite(observation.observedAt)&&now>=observation.observedAt&&now-observation.observedAt<=30000;
    const matches=!!grant&&cacheCurrent&&observation.ready?.eligible===true&&observation.ready.catalogRevision===grant.catalogRevision&&observation.ready.runtimeRevision===grant.runtimeRevision;
    const matchingChildren=children.filter(c=>c.agentKind===seat.agent&&c.modelId===seat.model&&c.effortId===seat['reasoning-effort']);
    const busy=matchingChildren.filter(c=>c.busy===true).map(c=>c.childId);
    const idle=matchingChildren.filter(c=>c.healthyIdle===true).map(c=>c.childId);
    return {seat,granted:!!grant,readinessObservation:matches?'matching-observation':'unknown',observedAt:observation?.observedAt??null,
      busyChildIds:busy,idleChildIds:idle,
      reason:!grant?'not in current exact grant':busy.length?'task-owned tuple busy or unreconciled':
        matches?'candidate; host rechecks readiness at dispatch':'readiness not recently observed; this is not a rejection',
      readinessCheck:'required-at-dispatch'};
  })]));
}

// Judge selection (contract C9). Pure: it never widens the pool, adds a judge,
// or contacts a provider. Rerun it if family evidence or availability changes.
//
// Every input field is required; an empty list states that there are none.
//   count              judges still needed, at least 1
//   width              authorized number of ranked eligible seats to consider
//   named              seat IDs the owner chose
//   requiredExpertise  up to 8 tags; each needs at least one chosen judge
//   strict             { distinctFamilies, differsFromContributors } booleans
//   contributors       family evidence per material contributor; null if unknown
//   priorJudges        [{ lineage, family }] already counted for this candidate
//   seats              roster order: [{ id, lineage, eligible, independence,
//     availability: "ready"|"busy"|"unavailable", family, rank, expertise,
//     fit, continuity, cost, continuation, wait }]
//     - eligible: true only if authorized, supported and qualified for the role.
//     - independence / continuation: results of independenceOf / continuationOf.
//       An allowed continuation locks that returning judge.
//     - family: trusted { modelIdentity, familyIdentity, source, mappingVersion, status }.
//     - lower rank and cost win; higher fit and continuity win; missing ones lose.
//     - wait: { limitPassed, ownerChoseFallback, holderActive,
//       holderState: "uncertain"|"externally_held" }, facts about a busy seat.
//
// Returns { ok, held, kind, reason, chosen, disclosures, fallbacks, pool,
//   removed, width, request }. A hold chooses nobody; its kind is "missing",
//   "conflict" or "unknown", and it may name fields, affected, missingExpertise
//   or shortage.
//   chosen: [{ id, lineage, status: "ready"|"queued"|"unconfirmed",
//     lock: "named"|"returning"|null, continuationRef, addsIndependentLineage,
//     family, familyEvidence }]
//   disclosures: concentration, unconfirmed_diversity, reduced_diversity,
//     shares_contributor_family, contributor_difference_unconfirmed, queued,
//     readiness_unconfirmed, fallback_used
//   fallbacks: [{ preferred, used, reason }]
const MAX_REQUIRED_EXPERTISE = 8;
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = value => typeof value === "string" && value.trim() !== "";
const isPositive = value => Number.isSafeInteger(value) && value > 0;
const isUnique = list => new Set(list).size === list.length;
const isTextSet = value => Array.isArray(value) && value.every(isText) && isUnique(value);

function compareLists(a, b) {
  const index = a.findIndex((value, position) => value !== b[position]);
  return index < 0 ? 0 : a[index] < b[index] ? -1 : 1;
}

function invalidSelectionFields(input) {
  const { count, width, seats, named, requiredExpertise, strict, contributors, priorJudges } = input;
  const valid = {
    count: isPositive(count),
    width: isPositive(width),
    seats: Array.isArray(seats) && seats.every(seat => isRecord(seat) && isText(seat.id)) &&
      isUnique(seats.map(seat => seat.id)) && isUnique(seats.map(seat => seat.lineage).filter(isText)),
    named: isTextSet(named),
    requiredExpertise: isTextSet(requiredExpertise) && requiredExpertise.length <= MAX_REQUIRED_EXPERTISE,
    strict: isRecord(strict) && typeof strict.distinctFamilies === "boolean" &&
      typeof strict.differsFromContributors === "boolean",
    contributors: contributors === null || Array.isArray(contributors),
    priorJudges: Array.isArray(priorJudges) && priorJudges.every(isRecord) &&
      isTextSet(priorJudges.map(judge => judge.lineage)),
  };
  return Object.keys(valid).filter(field => !valid[field]);
}

// Family names compare only within one mapping version. A model with disputed
// evidence stays unknown, so an alias never becomes a second family.
function familyReader(entries) {
  const isKnown = entry => isRecord(entry) && entry.status === "known" &&
    [entry.modelIdentity, entry.familyIdentity, entry.source].every(isText) &&
    (isText(entry.mappingVersion) || Number.isSafeInteger(entry.mappingVersion));
  const mappings = new Set(entries.filter(isKnown).map(entry => JSON.stringify([entry.source, entry.mappingVersion])));
  return entry => {
    if (!isKnown(entry) || mappings.size > 1) return null;
    const disputed = entries.some(other => isRecord(other) && other.modelIdentity === entry.modelIdentity &&
      (other.status === "conflicting" || (isKnown(other) && other.familyIdentity !== entry.familyIdentity)));
    return disputed ? null : entry.familyIdentity;
  };
}

function removalReason(seat, countedLineages) {
  if (seat.eligible !== true) return "not_eligible";
  if (seat.availability === "unavailable") return "unavailable";
  if (!isText(seat.lineage)) return "judge_lineage_unknown";
  if (seat.independence?.eligible !== true)
    return isText(seat.independence?.reason) ? seat.independence.reason : "independence_unproven";
  if (countedLineages.includes(seat.lineage)) return "lineage_already_counted";
  if (seat.continuation?.allowed === true && !isText(seat.continuation.continuationRef)) return "continuation_incomplete";
  return null;
}

// An unknown finish time never justifies fallback; only these recorded facts do.
function fallbackReason(wait) {
  if (wait?.ownerChoseFallback === true) return "owner_chose_fallback";
  if (wait?.limitPassed === true) return "owner_wait_limit_passed";
  return wait?.holderActive === false && ["uncertain", "externally_held"].includes(wait.holderState)
    ? "slot_holder_inactive" : null;
}

function judgeCandidate(seat, index, { named, familyOf, contributorFamilies }) {
  const family = familyOf(seat.family);
  const status = seat.availability === "ready" ? "ready" : seat.availability === "busy" ? "queued" : "unconfirmed";
  const lowest = value => Number.isFinite(value) ? value : Infinity;
  const highest = value => Number.isFinite(value) ? -value : Infinity;
  return {
    id: seat.id, lineage: seat.lineage, family, status,
    familyEvidence: isRecord(seat.family) ? { ...seat.family } : null,
    named: named.includes(seat.id),
    continuationRef: seat.continuation?.allowed === true ? seat.continuation.continuationRef : null,
    expertise: Array.isArray(seat.expertise) ? seat.expertise : [],
    fallback: fallbackReason(seat.wait),
    differs: family !== null && contributorFamilies.length > 0 &&
      contributorFamilies.every(other => other !== null && other !== family),
    order: [lowest(seat.rank), highest(seat.fit), highest(seat.continuity),
      ["ready", "unconfirmed", "queued"].indexOf(status), lowest(seat.cost), index],
  };
}

const byRank = (a, b) => compareLists([a.order[0], a.order.at(-1)], [b.order[0], b.order.at(-1)]);

// C9.2 steps 6-9 as one list, smaller is better: known families, judges that
// differ from contributors, then each sorted preference, position by position.
function panelScore(panel, priorFamilies) {
  const families = new Set([...priorFamilies, ...panel.map(seat => seat.family)].filter(family => family !== null));
  const preferences = panel[0]?.order.map((_, position) =>
    panel.map(seat => seat.order[position]).sort((a, b) => a - b)) ?? [];
  return [-families.size, -panel.filter(seat => seat.differs).length, ...preferences.flat()];
}

// Adds seats to `locked` one family at a time, keeping only the best panel for
// each size and expertise coverage. Any later seat affects two such panels
// equally, so the result is exact without trying every combination.
function bestPanel(options, locked, { count, requiredExpertise, priorFamilies, distinct }) {
  const taken = [...priorFamilies, ...locked.map(seat => seat.family)];
  const keep = (states, panel) => {
    const key = `${panel.length}/${requiredExpertise.map(tag =>
      panel.some(seat => seat.expertise.includes(tag)) ? 1 : 0).join("")}`;
    const score = panelScore(panel, priorFamilies);
    if (!states.has(key) || compareLists(score, states.get(key).score) < 0) states.set(key, { panel, score });
  };
  const states = new Map();
  keep(states, locked);
  for (const family of new Set(options.map(seat => seat.family))) {
    if (distinct && (family === null || taken.includes(family))) continue;
    const extended = new Map();
    for (const seat of options.filter(option => option.family === family)) {
      const bases = [...states.values(), ...(distinct ? [] : extended.values())];
      for (const { panel } of bases) if (panel.length < count) keep(extended, [...panel, seat]);
    }
    for (const { panel } of extended.values()) keep(states, panel);
  }
  return states.get(`${count}/${"1".repeat(requiredExpertise.length)}`)?.panel ?? null;
}

function selectionDisclosures(panel, pool, { priorFamilies, contributorFamilies, contributorsKnown, fallbacks }) {
  const notes = [];
  const families = [...priorFamilies, ...panel.map(seat => seat.family)];
  const known = families.filter(family => family !== null);
  if (families.length > 1 && new Set(known).size < families.length) {
    const namedFamilies = panel.filter(seat => seat.named && seat.family !== null).map(seat => seat.family);
    if (!isUnique(namedFamilies)) notes.push("concentration");
    if (known.length < families.length) notes.push("unconfirmed_diversity");
    if (notes.length === 0) notes.push(pool.some(seat => seat.family === null) ? "unconfirmed_diversity" : "reduced_diversity");
  }
  if (panel.some(seat => seat.family !== null && contributorFamilies.includes(seat.family))) notes.push("shares_contributor_family");
  else if (!contributorsKnown || (contributorFamilies.length > 0 && panel.some(seat => !seat.differs)))
    notes.push("contributor_difference_unconfirmed");
  if (panel.some(seat => seat.status === "queued")) notes.push("queued");
  if (panel.some(seat => seat.status === "unconfirmed")) notes.push("readiness_unconfirmed");
  if (fallbacks.length > 0) notes.push("fallback_used");
  return notes;
}

export function selectJudges(input) {
  const facts = isRecord(input) ? input : {};
  const invalid = invalidSelectionFields(facts);
  const record = { pool: [], removed: [], width: null, request: null };
  const hold = (reason, kind, extra = {}) =>
    ({ ok: false, held: true, kind, reason, chosen: [], disclosures: [], fallbacks: [], ...record, ...extra });
  if (invalid.length > 0) return hold("selection_input_invalid", "unknown", { fields: invalid });

  const { count, width, seats, named, requiredExpertise, strict, contributors, priorJudges } = facts;
  const evidence = [...seats, ...priorJudges].map(entry => entry.family).concat(contributors ?? []);
  const familyOf = familyReader(evidence);
  const contributorFamilies = (contributors ?? []).map(familyOf);
  const priorFamilies = priorJudges.map(judge => familyOf(judge.family));
  const countedLineages = priorJudges.map(judge => judge.lineage);
  const candidates = [];
  seats.forEach((seat, index) => {
    const reason = removalReason(seat, countedLineages);
    if (reason) record.removed.push({ id: seat.id, reason });
    else candidates.push(judgeCandidate(seat, index, { named, familyOf, contributorFamilies }));
  });
  const pool = candidates.toSorted(byRank).slice(0, width);
  record.pool = pool.map(seat => seat.id);
  record.width = width;
  record.request = { count, named: [...named], requiredExpertise: [...requiredExpertise], strict: { ...strict } };

  // Locks come first. One that cannot be honored holds; nobody is substituted.
  const unable = named.filter(id => !candidates.some(seat => seat.id === id))
    .map(id => ({ id, reason: record.removed.find(seat => seat.id === id)?.reason ?? "not_listed" }));
  if (unable.length > 0) return hold("named_seat_cannot_run", "missing", { affected: unable });
  const isLocked = seat => seat.named || seat.continuationRef !== null;
  const outside = candidates.filter(seat => isLocked(seat) && !pool.includes(seat));
  if (outside.length > 0) return hold("locked_seat_outside_width", "conflict", { affected: outside.map(seat => ({ id: seat.id })) });
  const locked = pool.filter(isLocked);
  const affected = locked.map(seat => ({ id: seat.id }));
  if (locked.length > count) return hold("locks_exceed_count", "conflict", { affected });

  const distinct = strict.distinctFamilies && count + priorJudges.length > 1;
  const fixedFamilies = [...priorFamilies, ...locked.map(seat => seat.family)];
  if (distinct && !isUnique(fixedFamilies.filter(family => family !== null)))
    return hold("strict_diversity_conflicts_with_locks", "conflict", { affected });
  if (distinct && fixedFamilies.includes(null)) return hold("strict_diversity_unproven", "missing", { affected });
  const sameAsContributor = strict.differsFromContributors ? locked.filter(seat => !seat.differs) : [];
  if (sameAsContributor.length > 0) {
    const shared = sameAsContributor.some(seat => seat.family !== null && contributorFamilies.includes(seat.family));
    return shared ? hold("strict_difference_conflicts_with_locks", "conflict", { affected })
      : hold("strict_difference_unproven", "missing", { affected });
  }

  if (pool.length < count) return hold("judge_shortage", "missing", { shortage: { required: count, eligible: pool.length } });
  const missingExpertise = requiredExpertise.filter(tag => !pool.some(seat => seat.expertise.includes(tag)));
  if (missingExpertise.length > 0) return hold("required_expertise_missing", "missing", { missingExpertise });
  const unlocked = pool.filter(seat => !isLocked(seat));
  const options = unlocked.filter(seat => !strict.differsFromContributors || seat.differs);
  const rules = { count, requiredExpertise, priorFamilies, distinct };
  let panel = bestPanel(options, locked, rules);
  if (!panel) {
    return bestPanel(unlocked, locked, { ...rules, distinct: false })
      ? hold("strict_constraint_unmet", "missing") : hold("requirements_incompatible", "conflict", { affected });
  }

  // Busy seats queue. A recorded reason may replace one unnamed seat with one
  // that is not busy; every other place stays, and without a match it stays queued.
  const fallbacks = [];
  for (const seat of panel) {
    if (seat.status !== "queued" || seat.named || !seat.fallback) continue;
    const rest = panel.filter(other => other !== seat);
    const spare = options.filter(other => other.status !== "queued" && !rest.includes(other));
    const replaced = bestPanel(spare, rest, rules);
    if (!replaced) continue;
    fallbacks.push({ preferred: seat.id, used: replaced.find(other => !rest.includes(other)).id, reason: seat.fallback });
    panel = replaced;
  }

  return {
    ok: true, held: false, kind: null,
    reason: locked.length === count ? "locks_fill_every_place" : "best_permitted_arrangement",
    chosen: panel.toSorted(byRank).map(({ id, lineage, status, named: isNamed, continuationRef, family, familyEvidence }) => ({
      id, lineage, status,
      lock: isNamed ? "named" : continuationRef !== null ? "returning" : null,
      continuationRef, addsIndependentLineage: continuationRef === null, family, familyEvidence,
    })),
    disclosures: selectionDisclosures(panel, pool, {
      priorFamilies, contributorFamilies, contributorsKnown: contributors !== null, fallbacks,
    }),
    fallbacks, ...record,
  };
}
