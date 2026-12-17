// Reconciliation progress is a host bookkeeping state, not a session outcome.
// The host owns this vocabulary because the reason text is what a durable
// record keeps: a row that carries the app-restart reason was closed by the
// restart, not by the turn that happened to be current when it was written.
//
// The app-restart reason is the one reconciliation the host itself infers.
// A session the current turn never used can be closed by a restart, so the
// reason must not be read as a session event in that turn. Every other
// reconciliation reason names a real event of the work it describes and keeps
// its turn evidence.
export const RECONCILIATION_PROGRESS = Object.freeze({
  APP_RESTARTED: "Session unavailable: the app restarted without resuming this ACP connection",
  APP_RESTART_INTERRUPTED_COMPLETE: "App restart interrupted the session; its last turn was confirmed complete",
  CHECKPOINT_UNAVAILABLE: "Session needs recovery: the completed turn's checkpoint could not be saved",
  ADAPTER_REJECTED: "Session unavailable: the ACP adapter failed; delivery or cleanup needs review",
  SESSION_CREATE_FAILED: "Session unavailable: ACP creation or cleanup needs review",
  UNCLASSIFIED_RECONCILIATION: "Session needs reconciliation",
  BOUND_STARTUP_SETTLED: "Startup transport drained; reopen the saved session before sending a message",
  SESSION_NOT_LIVE: "Session unavailable: the bound ACP connection is not live in this app run",
  HOST_DESCENDANTS_UNCONFIRMED: "Host process group stopped; descendants outside it remain unconfirmed",
});

export function isHistoricalCleanupStatus(status) {
  return ['reconciliation-required', 'failed', 'cancelled', 'succeeded'].includes(status);
}

// The app restart closed an ACP connection the current turn never used. A row
// in this state keeps a reconciliation stamp, not a session outcome in that
// turn, so the stamp must not be read as a turn event. This also covers the
// confirmed-complete settlement, which closes a restart orphan as failed
// rather than as reconciliation-required; the restart is still the only
// event, so its stamp carries no turn evidence either.
export function isAppRestartReconciliation(progress) {
  return !!progress && typeof progress === "object" &&
    (progress.title === RECONCILIATION_PROGRESS.APP_RESTARTED ||
     progress.title === RECONCILIATION_PROGRESS.APP_RESTART_INTERRUPTED_COMPLETE);
}

export function isResumeAttemptFailureProgress(progress) {
  return !!progress && typeof progress === "object" &&
    progress.title === RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED;
}

export function isResumeClaimAwaitingRetirement(record, { allowAttemptFailure = false, verifiedStartupFence = false } = {}) {
  return record?.resumeState?.phase === "starting" &&
    (record.status === "starting" || (record.status === "reconciliation-required" &&
      (record.progress?.title === RECONCILIATION_PROGRESS.APP_RESTARTED ||
       (allowAttemptFailure === true &&
        (isResumeAttemptFailureProgress(record.progress) || verifiedStartupFence ||
         record.recoveryFence?.reason === "TRUSTED_HOST_SCOPE_CLEANUP")))));
}
