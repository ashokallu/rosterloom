import { inspectAcpBuildReleases } from './acp-build-releases.mjs';
import { inspectRuntimeConsumers } from './acp-runtime-consumers.mjs';

// A CLI and its adapter share the same Desktop grant. Replacing either
// invalidates the binding, even between turns in another conversation.
export async function checkAcpRefresh(featureDir, versions, {
  releases = inspectAcpBuildReleases, consumers = inspectRuntimeConsumers,
} = {}) {
  const inventory = await releases(featureDir, versions);
  const pending = inventory.components.filter(row => row.status === 'version-drift');
  const unresolved = [
    ...versions.components.filter(row => !['verified', 'not-installed'].includes(row.status)),
    ...inventory.components.filter(row => row.status === 'release-unverified'),
  ];
  const affected = [...pending, ...unresolved];
  const summary = affected.map(({ kind, component, status }) => ({ kind, component, status }));
  if (!affected.length && versions.passed && inventory.passed)
    return { inventory, summary, state: 'ACP_REFRESH_NOT_REQUIRED' };

  // Sample as late as possible, after network release lookups. Never reuse
  // a previous build's evidence or emit paths, session IDs or chat content.
  let live;
  try { live = await consumers(); } catch { /* unknown ownership blocks mutation */ }
  if (!live?.verified || !live.counts || typeof live.counts !== 'object' ||
      Array.isArray(live.counts) || Object.values(live.counts).some(n => !Number.isSafeInteger(n) || n < 0))
    return { inventory, summary, state: 'BUILD_ACP_CONSUMERS_UNVERIFIED' };
  for (const row of summary) row.openSessions = live.counts[row.kind] ?? 0;
  const state = summary.some(row => row.openSessions > 0) ? 'BUILD_ACP_RUNTIME_IN_USE'
    : unresolved.length || !versions.passed || (!pending.length && !inventory.passed)
      ? 'BUILD_ACP_REFRESH_UNVERIFIED' : 'ACP_REFRESH_SAFE_TO_UPDATE';
  return { inventory, summary, state };
}
