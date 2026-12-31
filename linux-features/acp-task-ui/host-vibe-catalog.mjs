// The Mistral Vibe ACP route's provider-free catalog and effort policy.
//
// Vibe ACP advertises two select options Desktop must read as protocol facts,
// not as a generic thought-level picker:
//
//   * `model`   - every value is a config *alias*. A catalog entry sets
//                 `alias = entry.id`, but a locally configured model may carry
//                 any alias, and `catalog_model_aliases` adds more. The Mistral
//                 API slug is therefore an input to resolve, never an
//                 assumption about what the selector accepts.
//   * `thinking` - the options are the *active model's* `thinking_levels`, so
//                 they change when the model changes. `none` on the wire is
//                 `off` here; every other wire value names its own level.
//
// Observed in the installed 3.0.4 candidate source (`vibe/acp/utils.py`,
// `vibe/core/config/layers/model_catalog.py`, `vibe/core/config/models.py`):
// a catalog entry with `parameters.reasoning` keeps every listed level, and one
// without it keeps the CLI's default five. The catalog determines which
// models and levels are exposed; unsupported wire values are not invented.

export const VIBE_ACP_KIND = 'vibe';
export const VIBE_ACP_LABEL = 'Mistral Vibe';
export const VIBE_ACP_CLI_VERSION = '3.2.10';
export const VIBE_CATALOG_MAX_AGE_MS = 5 * 60 * 60_000;

// Legacy location retained for migration and retained-session compatibility.
// New sessions use the user's installed Vibe command and observed identity.
export const VIBE_ACP_INSTALL_ROOT = '.local/share/codex-desktop/acp-agents/vibe-acp';

// The ACP selector ids. Both are asserted, not guessed: a route that renames
// either one is a changed catalog, not a silently degraded session.
export const VIBE_MODEL_OPTION_ID = 'model';
export const VIBE_THINKING_OPTION_ID = 'thinking';

const freeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

// Both lists come from the installed Vibe and its Mistral SDK. The SDK drops
// unknown wire values, so a catalog value alone is not proof it will be sent.
export function normalizeVibeEffortCapabilities(value) {
  const valid = list => Array.isArray(list) && list.length > 0 && list.length <= 32 &&
    list.every(item => typeof item === 'string' && item.length > 0 && item.length <= 64 &&
      item === item.trim() && !/[\x00-\x1f\x7f]/u.test(item)) && new Set(list).size === list.length;
  if (!value || !valid(value.standardLevels) || !valid(value.defaultLevels) || !valid(value.wireEfforts))
    throw Error('VIBE_EFFORT_CAPABILITIES_UNAVAILABLE');
  return freeze({ standardLevels: [...value.standardLevels], defaultLevels: [...value.defaultLevels],
    wireEfforts: [...value.wireEfforts] });
}

// Vibe names a thinking level `level.capitalize()` in the ACP selector.
export function vibeLevelLabel(level) {
  return level.charAt(0).toUpperCase() + level.slice(1);
}

// `off` is the local name for the wire's `none`; every other value is itself.
export function vibeWireEffort(level) {
  return level === 'off' ? 'none' : level;
}

export function vibeLevelFromWire(effort) {
  return effort === 'none' ? 'off' : effort;
}

// `ModelConfig._empty_set_offers_off` plus `_standard_case`: an empty list means
// "no thinking control" and offers `off`; duplicates collapse in first-seen
// order and the standard levels are lowercased.
function normalizeLevels(raw, standardLevels) {
  const levels = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const written = vibeLevelFromWire(value.trim());
    const lower = written.toLowerCase();
    const level = standardLevels.includes(lower) ? lower : written;
    if (!levels.includes(level)) levels.push(level);
  }
  return levels.length ? levels : ['off'];
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.trim()) : [];
}

// Parse the CLI's `/model-catalog` payload without maintaining a model list.
export function normalizeVibeCatalog(payload, capabilities) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload) ||
      !Array.isArray(payload.models)) throw Error('VIBE_CATALOG_PAYLOAD_INVALID');
  const supported = normalizeVibeEffortCapabilities(capabilities);
  const models = [], skipped = [];
  for (const entry of payload.models) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.id !== 'string' || !entry.id.trim() ||
        typeof entry.label !== 'string' || !entry.label.trim()) {
      skipped.push({ id: null, reason: 'malformed' });
      continue;
    }
    const capabilities = entry.capabilities && typeof entry.capabilities === 'object' ? entry.capabilities : {};
    const parameters = entry.parameters && typeof entry.parameters === 'object' ? entry.parameters : {};
    // An uncurated entry keeps the CLI default five; a curated one keeps exactly
    // what the catalog wrote.
    const levels = parameters.reasoning == null
      ? [...supported.defaultLevels]
      : normalizeLevels(stringList(parameters.reasoning), supported.standardLevels);
    models.push(freeze({
      id: entry.id,
      label: entry.label,
      aliases: [...stringList(entry.aliases)],
      advertisedLevels: levels,
      wireEfforts: [...supported.wireEfforts],
      curated: parameters.reasoning != null,
      functionCalling: capabilities.function_calling === true,
      vision: capabilities.vision === true,
      maxContextLength: Number.isSafeInteger(entry.max_context_length) && entry.max_context_length > 0
        ? entry.max_context_length : null,
    }));
  }
  return freeze({ models, skipped });
}

// A requested identity must name exactly one catalog row, whether by ID or by
// alias. Preferring the first row (or an exact ID over a conflicting alias)
// could silently select a different model when the catalog is ambiguous.
function matchVibeModel(models, slug) {
  const list = Array.isArray(models) ? models : [];
  const matches = list.filter((entry) => entry && (entry.id === slug ||
    (Array.isArray(entry.aliases) && entry.aliases.includes(slug))));
  if (matches.length === 0) return { entry: null, reason: 'VIBE_MODEL_NOT_ADVERTISED' };
  if (matches.length !== 1) return { entry: null, reason: 'VIBE_MODEL_IDENTITY_AMBIGUOUS' };
  return { entry: matches[0], reason: null };
}

export function findVibeModel(models, slug) {
  return matchVibeModel(models, slug).entry;
}

// Only levels the catalog advertises and the CLI can send on the wire.
export function vibeEffortOptions(entry) {
  return (entry?.advertisedLevels ?? [])
    .filter((level) => Array.isArray(entry?.wireEfforts) && entry.wireEfforts.includes(vibeWireEffort(level)))
    .map((level) => freeze({ id: level, label: vibeLevelLabel(level) }));
}

// The picker reflects every unambiguous catalog row.
export function vibeModelOptions(models) {
  return (Array.isArray(models) ? models : []).map((entry) => {
    const match = matchVibeModel(models, entry.id);
    const effortOptions = match.entry ? vibeEffortOptions(entry) : [];
    return freeze({
      id: entry.id,
      label: entry.label,
      alias: match.entry ? entry.id : null,
      advertisedLevels: [...entry.advertisedLevels],
      effortOptions,
      unsupported: match.entry ? [] : [{ model: entry.id, effort: null, reason: match.reason }],
      available: Boolean(match.entry) && effortOptions.length > 0,
    });
  });
}

// Resolve one requested (model, effort) pair against the advertised route.
//
// Returns a decision, never a substitute: `ok: false` names the exact reason and
// carries what the route does offer, so the caller reports an unsupported
// combination instead of clamping it.
export function resolveVibeSelection({ slug, effortId, models } = {}) {
  const { entry, reason } = matchVibeModel(models, slug);
  if (!entry) return freeze({ ok: false, slug, effortId: effortId ?? null,
    reason });
  if (!entry.advertisedLevels.includes(effortId)) {
    return freeze({ ok: false, slug, effortId, displayName: entry.label, alias: entry.id,
      advertisedLevels: [...entry.advertisedLevels], reason: 'VIBE_EFFORT_NOT_ADVERTISED' });
  }
  const effectiveEffort = vibeWireEffort(effortId);
  // A level the Mistral SDK would drop is not an effective selection, even when
  // the model lists it: the request would go out with no thinking level at all.
  if (!Array.isArray(entry.wireEfforts) || !entry.wireEfforts.includes(effectiveEffort)) {
    return freeze({ ok: false, slug, effortId, displayName: entry.label, alias: entry.id,
      advertisedLevels: [...entry.advertisedLevels], reason: 'VIBE_EFFORT_NOT_ON_WIRE' });
  }
  return freeze({ ok: true, slug, effortId, displayName: entry.label, alias: entry.id,
    advertisedLevels: [...entry.advertisedLevels], effectiveEffort, wireEffort: effectiveEffort });
}

// What one model's catalog entry says, apart from its display label. Every row
// that answers to the same name is included, so a new conflicting alias counts
// as a change. `payload` is the raw catalog, which can carry routing fields this
// module does not interpret.
export function vibeModelFingerprint({ models, payload, slug }) {
  const named = row => row && typeof row === 'object' && (row.id === slug ||
    Array.isArray(row.aliases) && row.aliases.includes(slug));
  const unlabelled = rows => rows.filter(named).map(({ label, ...row }) => row);
  const { models: rows, ...shared } = payload;
  return JSON.stringify({ schema: 1, slug, models: unlabelled(models), rows: unlabelled(rows), shared });
}

// Array boundaries and SDK wire capabilities are part of catalog identity.
export function vibeCatalogFingerprint(models) {
  const rows = (Array.isArray(models) ? models : [])
    .map((entry) => [entry.id, [...entry.advertisedLevels], [...entry.aliases].sort(), [...(entry.wireEfforts ?? [])].sort()])
    .sort((a, b) => {
      const left = JSON.stringify(a), right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  return JSON.stringify({ schema: 3, models: rows });
}

// Changed-catalog detection. `added`/`removed` name models, `changed` names the
// models whose advertised levels or aliases moved.
export function diffVibeCatalog(pinned, observed) {
  function byId(models) {
    const result = new Map();
    for (const entry of Array.isArray(models) ? models : []) {
      if (result.has(entry.id)) throw Error('VIBE_CATALOG_DUPLICATE_ID');
      result.set(entry.id, entry);
    }
    return result;
  }
  const before = byId(pinned);
  const after = byId(observed);
  const added = [], removed = [], changed = [];
  for (const id of after.keys()) if (!before.has(id)) added.push(id);
  for (const [id, entry] of before) {
    const next = after.get(id);
    if (!next) { removed.push(id); continue; }
    const levelsMoved = JSON.stringify(entry.advertisedLevels) !== JSON.stringify(next.advertisedLevels);
    const wireMoved = JSON.stringify(vibeEffortOptions(entry)) !== JSON.stringify(vibeEffortOptions(next));
    const aliasesMoved = JSON.stringify([...entry.aliases].sort()) !== JSON.stringify([...next.aliases].sort());
    if (levelsMoved || aliasesMoved || wireMoved) {
      changed.push({ id, before: { advertisedLevels: [...entry.advertisedLevels], aliases: [...entry.aliases] },
        after: { advertisedLevels: [...next.advertisedLevels], aliases: [...next.aliases] } });
    }
  }
  added.sort(); removed.sort(); changed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return freeze({ added, removed, changed,
    unchanged: added.length === 0 && removed.length === 0 && changed.length === 0 });
}
