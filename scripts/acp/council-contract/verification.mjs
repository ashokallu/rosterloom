// Offline verification only. Never use the reference answers to make runtime decisions.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { CONTRACT, CONTRACT_DIGEST, getScenario } from './index.mjs';

const catalog = JSON.parse(readFileSync(new URL('verification.v1.json', import.meta.url), 'utf8'));
const packets = new Map();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

if (catalog.version !== 1 || catalog.contractSchemaVersion !== CONTRACT.contractSchemaVersion)
  throw new Error('Verification contract mismatch');

for (const [key, prefix, count, fields] of [
  ['cases', 'A', 48, ['objective', 'selection', 'obligation', 'expectedRoute', 'forbidden', 'proof', 'recovery']],
  ['pairs', 'X', 16, ['name', 'first', 'contrast']],
  ['races', 'N', 16, ['event', 'required']],
]) {
  if (catalog[key].length !== count) throw new Error('Incomplete verification catalog');
  for (const [index, row] of catalog[key].entries()) {
    const { id, kind, mechanism, levels = ['L1'] } = row;
    if (id !== prefix + String(index + 1).padStart(2, '0') || !['D', 'X'].includes(kind)
        || !levels.length || levels.some(level => !['L1','L2','L3'].includes(level))
        || !['mechanism', ...fields].every(field => typeof row[field] === 'string' && row[field].trim()))
      throw new Error('Invalid verification case ' + id);
    const scenario = getScenario(id);
    if (prefix === 'A' && !scenario) throw new Error('Missing frozen scenario');
    const boundaries = scenario?.boundaries ?? row.boundaries;
    const rules = scenario?.rules ?? row.rules;
    if (!boundaries?.length || !rules?.length ||
        boundaries.some(b => !CONTRACT.boundaries.list.some(item => item.id === b)) ||
        rules.some(r => !CONTRACT.rules.some(item => item.id === r)))
      throw new Error('Missing or unknown verification mapping ' + id);
    const input = {
      id, kind, levels, mechanism, owner: catalog.owner, defaults: catalog.defaults,
      versions: CONTRACT.versions, contractDigest: CONTRACT_DIGEST,
      scenarioDigest: scenario?.frozenSha256 ?? null,
      boundaries,
      question: row.objective ?? row.event ?? row.name,
    };
    const reference = { ...row, rules, decisions: scenario?.decisions ?? [] };
    packets.set(id, { input, evidenceDigest: digest({ input, rules, row }), reference });
  }
}

export const caseIds = Object.freeze([...packets.keys()]);
export function packet(id, { blind = true } = {}) {
  const entry = packets.get(id);
  if (!entry) throw new RangeError('Unknown verification case');
  const { input, evidenceDigest } = entry;
  return structuredClone(blind ? { input, evidenceDigest } : entry);
}

// A declaration alone is never host proof. Retain disagreement for adjudication.
export function recordJudgment(id, { evidenceDigest, author, adjudicator, answer, uncertainty, disagreement }) {
  const frozen = packet(id);
  if (frozen.input.kind !== 'X' || evidenceDigest !== frozen.evidenceDigest ||
      ![author, adjudicator, answer].every(value => typeof value === 'string' && value.trim()) ||
      author.trim() === adjudicator.trim() ||
      typeof uncertainty !== 'boolean' || typeof disagreement !== 'boolean')
    throw new Error('Invalid or stale adjudication');
  return { id, evidenceDigest, adjudicator, answer, uncertainty, disagreement,
    status: uncertainty || disagreement ? 'held' : 'recorded' };
}

// Count only observed, paired L1 results. The catalog itself proves no release.
export function coverage(observations = []) {
  return CONTRACT.subObligations.map(({ id }) => {
    const observed = observations.filter(o => {
      const spec = packets.get(o.caseId);
      return o.subObligationId === id && spec?.input.levels.includes('L1') &&
        spec.reference.rules.includes(id.split('.')[0]) && spec.input.boundaries.includes(o.boundary) &&
        o.actual === o.expected && o.evidenceDigest === spec.evidenceDigest;
    });
    const paired = ['release', 'block'].every(result => observed.some(o => o.actual === result));
    return { id, L1: paired ? 'paired' : 'unsupported', L2: 'not demonstrated', L3: 'not demonstrated' };
  });
}
