// Pure comparison of host-recorded grant snapshots. This is informational;
// only the current host grant can authorize an ACP action.
const identity = agent => JSON.stringify([agent.kind, agent.modelId, agent.effortId]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fieldNames = ['targetMode', 'accessMode', 'workspace', 'projectFolder', 'outputFolder', 'toolNetwork', 'deepSeekTeamwork'];

function severity(field, before, after) {
  if (field === 'accessMode' && before !== 'trusted-full-host' && after === 'trusted-full-host') return 'warning';
  if (field === 'targetMode' && before === 'read-only' && after !== 'read-only') return 'warning';
  if (field === 'workspace' && after?.access === 'read-write' && before?.access !== 'read-write') return 'warning';
  if (field === 'outputFolder' && after != null && !same(before, after)) return 'warning';
  if (field === 'toolNetwork' && before === 'disabled' && after === 'enabled') return 'warning';
  if (field === 'autoApproval' && before !== true && after === true) return 'warning';
  return 'change';
}

export function compareHostGrants(previous, current) {
  if (!previous) return { baseline: 'unavailable', agentChanges: [], otherChanges: [],
    notice: 'The previous grant was not recorded by this host; changes cannot be determined.' };
  const beforeAgents = new Map(previous.agents.map(agent => [identity(agent), agent]));
  const afterAgents = new Map(current.agents.map(agent => [identity(agent), agent]));
  const agentChanges = [];
  for (const key of [...new Set([...beforeAgents.keys(), ...afterAgents.keys()])].sort()) {
    const before = beforeAgents.get(key), after = afterAgents.get(key);
    const agent = after ?? before;
    const tuple = { kind: agent.kind, modelId: agent.modelId, effortId: agent.effortId };
    if (!before || !after) {
      const added = !!after;
      const warnings = added && (after.accessMode === 'trusted-full-host' || after.targetMode !== 'read-only' ||
        after.workspace?.access === 'read-write' || after.outputFolder != null);
      agentChanges.push({ ...tuple, type: added ? 'added' : 'removed',
        severity: warnings ? 'warning' : added ? 'change' : 'restriction', before: before ?? null, after: after ?? null });
      continue;
    }
    const changes = fieldNames.filter(field => !same(before[field] ?? null, after[field] ?? null))
      .map(field => ({ field, before: before[field] ?? null, after: after[field] ?? null,
        severity: severity(field, before[field], after[field]) }));
    if (changes.length) agentChanges.push({ ...tuple, type: 'modified',
      severity: changes.some(change => change.severity === 'warning') ? 'warning' : 'change', changes });
  }
  const otherChanges = ['projectRoot', 'roles', 'scope', 'autoApproval', 'diagnostics']
    .filter(field => !same(previous[field] ?? null, current[field] ?? null))
    .map(field => ({ field, before: previous[field] ?? null, after: current[field] ?? null,
      severity: severity(field, previous[field], current[field]) }));
  return { baseline: 'recorded', agentChanges, otherChanges };
}
