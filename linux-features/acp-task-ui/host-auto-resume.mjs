// Reopen a stopped transport only. This scheduler never sends or replays a
// prompt, and its authority is limited to the originating active host turn.
const PERMANENT_REFUSALS = new Set(['project_agent_unavailable', 'resume_policy_rejected', 'resume_binding_missing',
  'resume_home_unavailable', 'resume_worktree_unavailable', 'resume_workspace_identity_unavailable',
  'resume_tuple_mismatch', 'resume_already_consumed', 'route_paused', 'pause_policy_unavailable',
  'session_owner_unavailable', 'trusted_host_adapter_unavailable', 'trusted_host_target_unavailable',
  'trusted_host_selection_mismatch', 'trusted_host_selection_revoked', 'trusted_host_selection_changed',
  'resume_scope_unavailable', 'resume_workspace_custody_unverified', 'intent-held', 'checkout_writer_busy']);

export function canRetryResumeRefusal({ status, delivery, code, hasRecoveryHold, releaseNextAction } = {}) {
  if (status !== 'failed' || delivery !== 'not-dispatched' || hasRecoveryHold !== false ||
      typeof code !== 'string') return false;
  // A writer hold can settle asynchronously only when the release inspection
  // expects output to drain. Any other next action (retain-and-inspect,
  // requalify-route, owner-reconcile-effect) needs an external change, so
  // re-attempting without one would just burn the resume attempts. Default
  // (unknown/absent next action) holds rather than gambling on settlement.
  if (code === 'prior_writer_unreconciled' || code === 'checkout_ownership_fenced')
    return releaseNextAction === 'await-output-drain';
  return !PERMANENT_REFUSALS.has(code);
}

// A checkout release can settle asynchronously. Retrying that local check is
// useful, but another provider request cannot make it settle.
export function shouldProbeResumeProvider(previousReason) {
  return previousReason !== 'prior_writer_unreconciled' &&
    previousReason !== 'checkout_ownership_fenced';
}

export function createAutoResumeSupervisor({ onUpdate = () => {}, clock = {} } = {}) {
  const jobs = new Map();
  const now = clock.now ?? Date.now;
  const random = clock.random ?? Math.random;
  const scheduleTimer = clock.schedule ?? ((fn, ms) => {
    const timer = setTimeout(() => { void fn(); }, ms);
    timer.unref?.();
    return timer;
  });
  const cancelTimer = clock.cancel ?? clearTimeout;
  const maxAttempts = 5;
  const maxLocalRechecks = 3;
  const active = job => jobs.get(job.childId) === job && job.running;
  const publish = job => {
    try { onUpdate(job.childId); } catch { /* status must not control recovery */ }
  };
  // Public follow-up evidence is only phase/delivery: transport-write, live
  // working and prompt-specific observed proof, bound to one attempt token.
  // Working never upgrades delivery, and only a recovered job is completed.
  const followUpView = job => {
    const evidence = job.followUpEvidence;
    const delivery = evidence?.observed === true ? 'observed' : 'unconfirmed';
    if (job.status === 'recovered') return { phase: 'completed', delivery };
    if (evidence?.sent === true && evidence?.working === true && job.inFlight === true)
      return { phase: 'working', delivery };
    if (evidence?.sent === true) return { phase: 'sent', delivery };
    return { phase: 'preparing', delivery };
  };
  const snapshot = job => job ? { status: job.status, attempts: job.attempts, maxAttempts: job.attemptLimit ?? maxAttempts,
    nextAttemptAt: job.nextAttemptAt ?? null, attemptStartedAt: job.attemptStartedAt ?? null,
    inFlight: job.inFlight === true, reason: job.reason ?? null,
    ...(job.kind === 'empty-result-follow-up' ? { kind: job.kind, followUp: followUpView(job) } : {}) } : null;
  function reserveStatusSlot(childId) {
    if (jobs.has(childId) || jobs.size < 512) return true;
    const old = [...jobs].find(([, job]) => !job.running && !job.inFlight);
    if (!old) return false;
    jobs.delete(old[0]);
    return true;
  }
  function finish(job, status, reason = null) {
    if (!active(job)) return;
    job.running = false;
    if (job.timer != null) cancelTimer(job.timer);
    job.timer = null; job.timerTicket = null; job.nextAttemptAt = null; job.status = status; job.reason = reason;
    try { job.abort?.abort(); } catch { /* cancellation never authorizes another attempt */ }
    job.abort = null;
    try { job.dispose?.(); } catch { /* a retired lease never authorizes another attempt */ }
    publish(job);
  }
  function queue(job, { providerUnavailable = false, localRecheck = false } = {}) {
    if (!active(job)) return;
    const delayCap = 5 * 60_000;
    const baseDelay = Math.min(delayCap, 30_000 * 2 ** job.attempts);
    const jitter = providerUnavailable || job.kind === 'empty-result-follow-up'
      ? 0 : Math.max(0, Math.min(1, Number(random()) || 0));
    const delay = localRecheck ? 1_000 * 2 ** (job.localRechecks - 1) :
      job.immediate && job.attempts === 0 ? 0 :
        Math.min(delayCap, baseDelay + Math.floor(jitter * baseDelay / 2));
    job.status = 'waiting'; job.nextAttemptAt = new Date(now() + delay).toISOString();
    const ticket = {};
    job.timerTicket = ticket;
    job.timer = scheduleTimer(() => {
      if (job.timerTicket !== ticket) return;
      job.timerTicket = null;
      return run(job);
    }, delay);
    publish(job);
  }
  async function run(job) {
    if (!active(job) || job.inFlight) return;
    job.timer = null; job.nextAttemptAt = null; job.status = 'attempting'; job.attempts++; job.inFlight = true;
    job.attemptStartedAt = new Date(now()).toISOString();
    // A new attempt generation discards every prior attempt's evidence.
    if (job.kind === 'empty-result-follow-up') {
      job.followUpEvidence = { sent: false, working: false, observed: false, promptMessageId: null };
      job.followUpAttemptToken = {};
    }
    const abort = new AbortController();
    job.abort = abort;
    publish(job);
    let result;
    try { result = await job.attempt({ number: job.attempts, previousReason: job.reason ?? null, isCurrent: () => active(job),
      signal: abort.signal, attemptToken: job.followUpAttemptToken ?? null }); }
    catch { result = { outcome: 'held', reason: 'recovery-error' }; }
    job.abort = null;
    job.inFlight = false;
    if (!active(job)) { publish(job); return; }
    const reason = typeof result?.reason === 'string' && /^[a-z0-9_-]{1,80}$/.test(result.reason)
      ? result.reason : null;
    if (result?.outcome === 'recovered') return finish(job, 'recovered');
    if (result?.outcome === 'defer' && job.followUpEvidence?.sent !== true && job.followUpEvidence?.observed !== true) {
      // The caller found an in-process fence before adapter contact. Give it
      // time to settle without spending a reconnect or continuation attempt.
      job.attempts -= 1;
      job.localRechecks = (job.localRechecks ?? 0) + 1;
      if (job.localRechecks > maxLocalRechecks) return finish(job, 'held', reason ?? 'local-settlement-pending');
      job.reason = reason;
      return queue(job, { localRecheck: true });
    }
    if (result?.outcome !== 'retry') return finish(job, 'held', reason ?? 'recovery-unconfirmed');
    if (job.attempts >= job.attemptLimit) return finish(job, 'exhausted', reason ?? 'retry-limit');
    job.reason = reason;
    queue(job, { providerUnavailable: result?.healthUnavailable === true });
  }
  return Object.freeze({
    prepare(childId) {
      if (typeof childId !== 'string' || !childId) throw new TypeError('invalid recovery job');
      const existing = jobs.get(childId);
      if (existing?.running || existing?.inFlight || !reserveStatusSlot(childId)) return null;
      const job = { childId, running: true, attempts: 0, timer: null, status: 'preparing' };
      jobs.set(childId, job); publish(job); return job;
    },
    isCurrent(job) { return !!job && active(job); },
    finishPreparation(job, reason = 'recovery-unavailable') {
      if (job?.status === 'preparing') finish(job, 'held', reason);
    },
    start({ childId, attempt, dispose, prepared = null, immediate = false, attemptLimit = immediate ? 1 : maxAttempts,
      kind = 'resume' }) {
      if (typeof childId !== 'string' || !childId || typeof attempt !== 'function') throw new TypeError('invalid recovery job');
      if (!Number.isInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > maxAttempts)
        throw new RangeError('invalid recovery attempt limit');
      if (prepared !== null) {
        if (prepared.childId !== childId || prepared.status !== 'preparing' || !active(prepared)) return false;
        Object.assign(prepared, { attempt, dispose, immediate, attemptLimit, kind });
        queue(prepared); return true;
      }
      const existing = jobs.get(childId);
      if (existing?.running || existing?.inFlight) return false;
      // Keep bounded status history without evicting in-flight recoveries.
      if (!reserveStatusSlot(childId)) return false;
      const job = { childId, attempt, dispose, immediate, attemptLimit, kind, running: true, attempts: 0, timer: null };
      jobs.set(childId, job); queue(job); return true;
    },
    // Evidence is accepted only for the exact live attempt token and, when a
    // prompt id is supplied, only for that attempt's one prompt. Raw ids are
    // retained privately and never appear in a snapshot.
    // Internal only: the exact prompt id bound to this bounded job state.
    // Callers must not expose it in any public view.
    followUpPromptMessageId(childId) {
      const job = jobs.get(childId);
      return job?.kind === 'empty-result-follow-up' ? (job.followUpEvidence?.promptMessageId ?? null) : null;
    },
    noteFollowUp(childId, attemptToken, evidence = {}) {
      const job = jobs.get(childId);
      if (!job || job.kind !== 'empty-result-follow-up' || !active(job) ||
          attemptToken == null || job.followUpAttemptToken !== attemptToken) return false;
      if (!job.followUpEvidence)
        job.followUpEvidence = { sent: false, working: false, observed: false, promptMessageId: null };
      const stored = job.followUpEvidence;
      const promptMessageId = typeof evidence.promptMessageId === 'string' && evidence.promptMessageId
        ? evidence.promptMessageId : null;
      if (promptMessageId !== null && stored.promptMessageId !== null && stored.promptMessageId !== promptMessageId)
        return false;
      if (promptMessageId !== null) stored.promptMessageId = promptMessageId;
      if (stored.promptMessageId === null && (evidence.sent === true || evidence.working === true || evidence.observed === true))
        return false;
      let changed = false;
      for (const key of ['sent', 'working', 'observed']) {
        if (evidence[key] === true && stored[key] !== true) { stored[key] = true; changed = true; }
      }
      if (changed) publish(job);
      return changed;
    },
    status(childId) { return snapshot(jobs.get(childId)); },
    hold(childId, reason) {
      const existing = jobs.get(childId);
      if (existing?.running || existing?.inFlight ||
          ['recovered', 'exhausted', 'held', 'cancelled'].includes(existing?.status)) return;
      if (!reserveStatusSlot(childId)) return;
      const job = { childId, running: false, attempts: 0, status: 'held',
        reason: typeof reason === 'string' && /^[a-z0-9_-]{1,80}$/.test(reason) ? reason : 'recovery-unavailable' };
      jobs.set(childId, job); publish(job);
    },
    stop(childId, reason = 'cancelled') {
      const job = jobs.get(childId);
      if (!job?.running) return false;
      finish(job, 'cancelled', reason); return true;
    },
    clear(childId) {
      const job = jobs.get(childId);
      if (!job || job.running || job.inFlight) return false;
      jobs.delete(childId); publish(job); return true;
    },
    shutdown() {
      for (const job of jobs.values()) if (job.running) finish(job, 'held', 'host-stopped');
    },
  });
}
