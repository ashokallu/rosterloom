# Offline rollout decision (Phase 8, `S01`–`S06`)

`rollout.mjs` answers whether one stage activation is `eligible` or must `hold`. It reads the
pinned Phase 7 evidence root and the `OD-7` record file. It activates nothing, writes nothing, reads
no clock and has no runtime caller.

## Call

```js
import { evaluateRollout } from './rollout.mjs';

const decision = await evaluateRollout(input);
```

The decision is `RolloutDecision.v1`: `admission`, `stage`, `scopeDigest`, `candidateDigest`,
`envelopeDigest`, `activationConfigDigest`, `reentry`, `gates`, `holds` (`gate:reason` codes),
`trust`, `activates: false` and `decisionDigest`. It never throws; a malformed input returns `hold`.

`evaluateRollout` takes one argument. It imports `evaluateRecovery` from `./recovery.mjs` and
accepts no replacement evaluator or recovery verdict.

## Input

`RolloutInput.v1` is closed: an unknown or missing key is refused, so a caller cannot pass in a
verdict, scorecard, dossier, envelope or recovery decision.

| Key | Content |
|---|---|
| `schema`, `now`, `stage` | `RolloutInput.v1`, UTC time from a trusted source, `S01`–`S06` |
| `activation` | `boundaries` (`B01`–`B13`), `exposure`, `visibleUi`, `changesDefaultEnabled`, `supportedClientVersions` |
| `controls.instruction` | `instructionVersion`, `boundBriefDigest` |
| `controls.mode` | `boundaries: [{ boundary, current, proposed }]`, `ruleCatalogVersion`, `activationVersion`, `overlayVersion`, `sharedCheckoutS02a` |
| `controls.capability` | `boundaries: [{ boundary, modes }]` |
| `priorAcceptedPolicyDigest` | Digest of the policy in force |
| `qualification` | `root`, `manifestDigest`, `ownerAcceptancePath`, `ownerAcceptanceDigest` (Phase 7 inputs) |
| `authorization` | Pinned `StageRolloutAuthorization.v1` (`OD-8`) |
| `p04Assessment` | Pinned `P04Assessment.v1` |
| `packageProof` | Pinned `PackageConsumerProof.v1` |
| `exposureProof` | Pinned `ExposureProof.v1` (`P03`), or `null` when `exposure` is `none` |
| `priorStages` | One `{ authorization, activation }` pinned pair for each earlier stage |
| `incidents` | The complete ledger of `IncidentSuspensionRecord.v1` |
| `recovery` | `[{ input }]`, one `evaluateRecovery` input per affecting incident (see `recovery.md`) |

A pinned record is `{ record, recordDigest }`, where `recordDigest = recordDigest(record)`: SHA-256
of key-sorted JSON. Exact record fields are the shape constants at the top of `rollout.mjs`.
There is one `OD-8` shape, shared with `recovery.mjs`. Its `preAuthorizedRecoveryConfig` is `null` or
all nine of `targetMode`, `instructionDigest`, `p04AssessmentRef`, `boundaries`, `expiresAt`,
`scopeDigest`, `configDigest`, `ownerEpoch` and `authorityDomain`.
`activationConfigDigest(input)`, `capabilityDeclarationDigest(controls.capability)` and
`incidentLedgerDigest(incidents)` produce the values that records must bind.

## What must hold

- **Qualification:** the Phase 7 verifier and scorer run again on the pinned root. They must give a
  passed full-scope audit, a `positive` scorecard, no open containment, a dossier and an envelope
  assembled with the `OD-7` record.
- **Candidate:** policy versions, instruction pack and client versions match the frozen candidate.
  The package proof's packaged, installed, executing and before/after digests match it too.
- **Controls:** instruction, mode and capability are gated separately. `S01` never enforces and may
  observe any boundary. Later stages take each boundary from `observe` to `enforce`; a boundary an
  earlier stage already enforced is stated as `enforce`. Only an incident reopens either rule.
  Restrictions belong to recovery.
- **Authority:** `OD-8` binds the stage, envelope, configuration, boundaries, `P04` assessment,
  capability, incident ledger and the stage's owner decisions.
- **Order:** every earlier stage is authorized, activated and not suspended since. An owner
  decision ID is never reused.

## Incidents and re-promotion

### One boundary per record

Each `IncidentSuspensionRecord.v1` names exactly one boundary, because it carries one `scopeDigest`
and recovery verifies one scope. An empty or repeated boundary list, or an identical record twice,
is invalid input. Two or more boundaries anywhere in the ledger hold as
`reentry:incident_boundary_ambiguous`, even when the activation does not touch them.

Split an incident that spans several boundaries into one record per boundary, each with its own
`incidentId`, `boundaries: [boundary]` and the `scopeDigest` of that boundary's recovery scope. Do
this when recording it. Replacing a record already in a ledger changes the ledger digest, so it
needs a new `OD-8` and new recovery inputs.

`recovery.mjs` still accepts a multi-boundary record on its own; do not treat its `eligible` as
re-entry authority without this module.

### Instruction-wide suspension

A record with an `instructionVersion` suspends that instruction pack, not only its boundary. To
activate the same pack again:

- every activation boundary needs its own record naming that version, or the decision holds as
  `reentry:instruction_suspension_uncovered`;
- every record naming that version needs its own recovery decision, including records for
  boundaries outside the activation; and
- an earlier stage authorized before the incident counts as suspended.

### Re-entry checks

An incident affects an activation that shares a boundary or its instruction version. Re-entry then
requires, all newer than or different from the incident: envelope, manifest, every evidence
capture, `OD-8`, `P04` assessment and package proof.

Rollout also recomputes every `recovery` input. For each affecting incident it needs at least one
decision whose `incidentDigest` is that incident record's digest, and every such decision must have:

| Decision field | Must equal |
|---|---|
| `admission` | `eligible` |
| `incidentId` | the incident's |
| `evaluatedAt` | `now`, the same string |
| The recovery input's `scope.boundary` | the incident's one boundary |
| `incidentLedgerDigest` | digest of `incidents` |
| `scopeDigest` | the incident's `scopeDigest` |
| `candidateDigest`, `envelopeDigest` | the recomputed candidate and envelope |
| `stage` | the stage being entered |
| `authorizationDigest` | digest of the complete current `OD-8` record |
| `issuedAt`, `expiresAt` | that `OD-8`'s values |

A decision for another incident, or a drift-only decision, names a different digest and answers
nothing. Incidents are never removed or marked resolved; each later activation of that scope repeats
this check. Incident ids must be unique.

## Limits

- Pins and Phase 7 evidence are unauthenticated. Whoever can write the evidence, records and pins
  can produce `eligible`.
- The ledger, `now`, `priorAcceptedPolicyDigest`, `exposure`, `visibleUi` and prior-stage records
  are only as complete and true as their source. `OD-8` binds the ledger, `exposure` and
  `visibleUi`, but cannot prove them.
- Nothing is revalidated at commitment. A future durable store must run this inside the same
  serialized transaction that commits the activation.
- Stricter than the design: any runtime binding difference holds (no
  `permittedRuntimeTransitions`), and re-entry needs every capture to be fresh, not only the
  affected measures.
- Package results (`A48`, release paths, `R08` drill) are recorded claims with distinct evidence
  digests. The referenced evidence is not opened, and `minSafeEvaluatorVersion` is not compared.
- Incidents scoped to a rule or heuristic must be recorded against their boundaries.

## Test

Use the supported runner, which runs `process.execPath` directly through
`scripts/ci/acp-test-slot.sh` (disk-backed `TMPDIR` and serialization) and adds `--jitless` on
`linux`/`x64` via CLI only when the declared scope includes `rollout`:

```bash
node scripts/council-qualification/run-rollout-tests.mjs
# Combined allowlisted scope:
node scripts/council-qualification/run-rollout-tests.mjs rollout rollout-store recovery
# Dry-run readback of exact driver, version, flags, and command:
node scripts/council-qualification/run-rollout-tests.mjs --dry-run
```

The runner defaults to all 26 checks in `rollout.test.mjs`, allows only `rollout`, `rollout-store`,
and `recovery` scopes, performs no version guessing, override, or fallback, sets no global options,
prints transparent driver/version/flags readback to stderr, and propagates exit codes and signals
(including `SIGSEGV` as `128 + signal`) with zero retries or skips.

Both Node `v24.18.0` and bundled `/opt/rosterloom/resources/node` (`v24.24.0`) hit `SIGSEGV` in
`rollout.test.mjs`; switching Node versions is not an adequate mitigation. On project Node
`v24.18.0`, `--jitless` passed 26/26 in `271s` vs `140s` normal — an observed mitigation that is
slower, with no proven root cause. See
[the accepted-risk record](../../docs/acp-pi-test-worker-sigsegv-accepted-risk.md) and the
JavaScript worker `SIGSEGV` row in
[failure-signatures.md](../../.codex/skills/codex-desktop-custom-build/references/failure-signatures.md).

Direct forensic reproduction remains untouched and exposed to the `SIGSEGV`:

```bash
node --test scripts/council-qualification/rollout.test.mjs
```

Its data is synthetic and qualifies nothing.
