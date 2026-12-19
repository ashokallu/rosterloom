import {
  CONTRACT_PATH,
  CONTRACT_SCHEMA_VERSION,
  computeContractDigest,
  loadContract,
  validateContract,
  validateDecisionRecordShape,
  validateReasonCode,
} from "./validate.mjs";

const LOADED = loadContract();
const RULE_BY_ID = new Map(LOADED.contract.rules.map((r) => [r.id, r]));
const SUB_BY_ID = new Map(LOADED.contract.subObligations.map((s) => [s.id, s]));
const DECISION_BY_ID = new Map(LOADED.contract.decisions.map((d) => [d.id, d]));
const BOUNDARY_BY_ID = new Map(LOADED.contract.boundaries.list.map((b) => [b.id, b]));
const SCENARIO_BY_ID = new Map(LOADED.contract.scenarios.map((s) => [s.id, s]));

export const CONTRACT = LOADED.contract;
export const CONTRACT_DIGEST = LOADED.digest;
export const CONTRACT_SUMMARY = LOADED.summary;

export {
  CONTRACT_PATH,
  CONTRACT_SCHEMA_VERSION,
  computeContractDigest,
  loadContract,
  validateContract,
  validateDecisionRecordShape,
  validateReasonCode,
};

export function getRule(ruleId) {
  return RULE_BY_ID.get(ruleId) ?? null;
}

export function getSubObligation(subObligationId) {
  return SUB_BY_ID.get(subObligationId) ?? null;
}

export function getDecision(decisionId) {
  return DECISION_BY_ID.get(decisionId) ?? null;
}

export function getBoundary(boundaryId) {
  return BOUNDARY_BY_ID.get(boundaryId) ?? null;
}

export function getScenario(scenarioId) {
  return SCENARIO_BY_ID.get(scenarioId) ?? null;
}

export function getBlockingMarker(subObligationId, boundaryColumn) {
  if (typeof subObligationId !== "string" || typeof boundaryColumn !== "string") return null;
  const map = LOADED.contract.boundaries.blockingMap;
  const row = Object.hasOwn(map, subObligationId) ? map[subObligationId] : null;
  return row && Object.hasOwn(row, boundaryColumn) ? row[boundaryColumn] : null;
}
