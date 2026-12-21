# Offline rollout and recovery store (`rollout-store.mjs`)

`scripts/council-qualification/rollout-store.mjs` implements the offline M3 durable rollout and
recovery store for Phase 8 stages `S01`–`S06`. It executes the real `evaluateRollout` and
`evaluateRecovery` evaluators inside a serialized, locked, symlink-safe, write-ahead-logged
transaction against an explicit private child-task root.

Enforcement is physically locked off: `enforcementEnabled` is always `false` in every persisted
record, returned summary, transaction result, and CLI response. No request, file, environment
variable, or CLI flag can enable enforcement. A separate explicit future release decision is
required even after live qualification completes.

## Storage layout

Under an explicit absolute private `rootDir` (owner-matched, not group/world-writable, no symlinks
at any path segment; `council-production/` and everything below it must be strictly owner-private
`0700` directories and `0600` single-link regular files):

- `council-production/rollout/state.json` — atomic compact `0600` committed snapshot bounded to
  the shared `1 MiB` (`1048576` bytes) cap (`MAX_STATE_BYTES`). Safe bounded reads reject oversized
  files, hard links, duplicate keys, prototype keys, and depth `> 16`; oversized writes are
  refused before any journal entry, intent, or temp file is written. Top-level keys are the exact
  7-field `CouncilRollout.v1` summary plus `details` (all additional audit, ledger, recovery,
  custody, and integrity metadata lives strictly under `details`).
- `council-production/rollout/journal/<seq12>.json` — append-only, hash-chained `0600` transaction
  entries containing each committed `postState` and its SHA-256 digest.
- `council-production/rollout/pending/intent.json` — transient write-ahead intent used to detect
  and replay torn commits.
- `council-production/rollout/quarantine/` — preserves corrupt or torn `state.json` bytes during
  explicit recovery; corrupt evidence is never silently deleted.
- `council-production/rollout/store.lock` — exclusive `O_CREAT|O_EXCL|O_NOFOLLOW` lock file.

## API

- `loadRolloutRecord({ rootDir })` — read-only loader returning `null` if absent, or the frozen
  7-field summary:
  `{ schema: 'CouncilRollout.v1', generation, stage, status, candidateDigest, minimumEvaluatorVersion, enforcementEnabled: false }`.
  Throws on symlinks, unsafe ownership/permissions, corrupt JSON, unexpected top-level keys,
  `enforcementEnabled !== false`, or `details.stateIntegrityDigest` mismatch.
- `inspectRolloutStore({ rootDir })` — read-only full inspection including journal chain validity,
  pending intent, orphan temp files, and lock state.
- `prepareRolloutStage({ rootDir, expectedGeneration, evaluatorVersion, minimumEvaluatorVersion, expectedCandidateDigest, rolloutInput, now, lockTimeoutMs })`
  — serialized transaction enforcing optimistic generation (`STALE_GENERATION`), immutable
  append-only incident ledger prefix (`INCIDENT_LEDGER_MUTATION`), no stage skipping, predecessor
  digest consistency, `minSafeEvaluatorVersion` floor compatibility, real `evaluateRollout`
  (Phase 7 re-verification + `evaluateRecovery`), and WAL durability. Failed re-promotions while
  `contained` or `rolled_back` never clear that containment state.
- `recordIncident({ rootDir, expectedGeneration, incident, containment, recoveryInput, evaluatorVersion, preservedCustody, lockTimeoutMs })`
  — appends a closed single-boundary `IncidentSuspensionRecord.v1` to the ledger, marks affected
  prepared stages, optionally evaluates `recoveryInput` via real `evaluateRecovery`, and commits
  `status: 'contained'`.
- `recordRollback({ rootDir, expectedGeneration, incidentId, reason, recoveryInput, drill, evaluatorVersion, now, lockTimeoutMs })`
  — requires an existing incident and runs real `evaluateRecovery` inside the lock. Transitions to
  `rolled_back` only when containment is confirmed, `recoveryInput.verification.drill` passes
  `evaluateRecovery` (outer `drill.drillDigest` cannot bypass it), and any present
  `takeover.minSafeEvaluatorVersion` is a valid non-negative integer; preserves all incidents,
  custody metadata, and a bounded append of prior `recoveryDecisions` (up to `32` in `state.json`).
- `recoverRolloutStore({ rootDir, restoreFromJournal, reclaimStaleLock, lockTimeoutMs })` — cleans
  orphan temp files, optionally reclaims a verified dead-PID or PID-reused stale lock, replays
  matching pending WAL intents, and (only with `restoreFromJournal: true`) restores externally
  corrupted, missing, or journal-lagging `state.json` (including Step-1-to-Step-2 crashes where
  journal `N+1` exists without `pending/intent.json`) from the verified hash-chained journal while
  quarantining the replaced bytes.

## CLI commands

All commands require an explicit absolute private `--root <dir>`. Unknown flags (including any
`--enforce` or `--activate` flag) are rejected with exit code `1`.

```bash
node scripts/council-qualification/rollout-store.mjs status --root <abs-private-dir>
node scripts/council-qualification/rollout-store.mjs prepare --root <abs-private-dir> --input <json-file> --expected-generation <n> --evaluator-version <n> [--now <iso>]
node scripts/council-qualification/rollout-store.mjs incident --root <abs-private-dir> --input <json-file> --expected-generation <n> [--evaluator-version <n>]
node scripts/council-qualification/rollout-store.mjs rollback --root <abs-private-dir> --input <json-file> --expected-generation <n> [--evaluator-version <n>] [--now <iso>]
node scripts/council-qualification/rollout-store.mjs recover --root <abs-private-dir> [--restore-from-journal] [--reclaim-stale-lock]
```

## Tests

Run only with low priority and a private disk-backed `TMPDIR`. When combining with `rollout` on
`linux`/`x64`, use the supported runner in [rollout.md](rollout.md#test) (which applies `--jitless`
via CLI only when `rollout` is included):

```bash
node scripts/council-qualification/run-rollout-tests.mjs rollout-store
# Combined (applies --jitless on linux/x64):
node scripts/council-qualification/run-rollout-tests.mjs rollout rollout-store recovery
# Direct:
TMPDIR=<private-disk-dir> nice -n 19 node --test scripts/council-qualification/rollout-store.test.mjs
```

`rollout-store.mjs` does not import `linux-features/acp-task-ui/host-council-rollout.mjs` or any
test fixture module. The test suite dynamically imports `host-council-rollout.mjs` to exercise
`evaluateRolloutReadiness` against emitted records when that sibling module is present, and
explicitly skips that subtest when absent.

## Reach and limitations

- Offline qualification/preparation store only. No runtime caller, host daemon, settings file, or
  M1/M2 path is changed or activated.
- Digests and journal hashes detect accidental corruption and uncoordinated tampering, not an
  attacker who can write the entire private root, evidence, pins, and journal together.
- `evaluateRollout` and `evaluateRecovery` treat supplied clocks, signals, and owner records as
  unauthenticated caller inputs; this store adds serialized durability, ordering, and lock-off
  enforcement, not cryptographic owner identity.
- Package proof and recovery `takeover.minSafeEvaluatorVersion` must be non-negative integer
  tokens (e.g. `"1"`) to participate in numeric evaluator-version comparison; non-numeric tokens
  hold cleanly (and keep `recordRollback` in `contained`).
- `state.json` keeps at most the latest `32` deduplicated `recoveryDecisions` summaries to stay
  well within the `1 MiB` bound; full per-transaction history remains in `journal/`.
- Stale-lock reclamation checks same-host `ESRCH` or Linux `/proc/<pid>/stat` start-time mismatch
  (PID reuse) plus matching token before unlinking; do not share one store across hosts on a
  network filesystem.
- Synthetic test fixtures qualify nothing for live rollout.
