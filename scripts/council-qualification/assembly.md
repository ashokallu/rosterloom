# Council evidence assembly

`assemble-evidence.mjs` turns verified Phase 6 observation journals, explicit
owner inputs and blind adjudication submissions into the manifest and shards
that [`audit-protocol-freeze.mjs`](audit-protocol-freeze.mjs) reads. It is
offline, is never packaged, contacts no provider and does not write to the
observation root. The audit stays the only gate and is unchanged. A passing
assembly is not owner acceptance, rollout or enforcement approval.

## Inputs

**Observation root** (`--observations`): a directory holding the Phase 6
`captures/` and `gaps/` journals. An absent `gaps/` directory means no recorded
gaps.

**Owner inputs** (`--inputs`): one JSON object with `schema:
"CouncilAssemblyInputs.v1"` and every section below. An empty list or object
must be written out; nothing is defaulted and unknown sections are refused.

- The audit's shard shapes: `protocol`, `candidate`, `disputeProcedure`,
  `fixtureExpectations`, `adjudicatorRoster`, `cohort`, `inputMapping`,
  `ownerDecisions`, `authorizations`, `runtimeObservations`, `hostAccounting`,
  `dispatchBundles`, `exclusions`, `disputes`, `independentReview`,
  `unsupportedBoundaries` and `defects`.
- `gapDispositions`: `[{ "gapDigest", "selectionKey" }]`, mapping every
  journalled gap to the cohort selection it lost or delayed.

The tool derives `captures`, `captureGaps`, `completeness`,
`blindViewReceipts`, `m5DispatchReceipts` and `adjudications`. Because
`completeness` is derived from the cohort, captures and gaps, the independent
anchor for loss is the owner's prospective cohort.

## Procedure

Freeze the protocol, candidate, cohort method and owner decisions before
collection. Then, in this order:

```bash
S=scripts/council-qualification/assemble-evidence.mjs
# 1. Dispatch-time views, judged before the same person sees any outcome view.
node $S export-dispatch --inputs inputs.json --adjudicator <id> --out m5-export
# 2. Masked outcome views.
node $S export-blind --observations <root> --inputs inputs.json --adjudicator <id> --out blind-export
# 3. Find gap digests for gapDispositions.
node $S gaps --observations <root>
# 4. Validate submissions, then assemble into a directory that does not exist.
node $S import --observations <root> --inputs inputs.json \
  --receipts m5-export/receipts.json --receipts blind-export/receipts.json \
  --submission m5.json --submission outcome.json
node $S assemble --observations <root> --inputs inputs.json \
  --receipts m5-export/receipts.json --receipts blind-export/receipts.json \
  --submission m5.json --submission outcome.json --out evidence
```

Each export writes `views.json` for the adjudicator and `receipts.json` for the
coordinator. Retain and supply **every** receipts file: the tool cannot detect a
withheld one, so withholding can hide that an adjudicator saw outcomes early.

A dispatch submission (`CouncilDispatchSubmission.v1`) has `protocolDigest`,
`authorizedAdjudicatorId` and `judgments` of `activationKey`,
`m5DispatchBlindViewDigest`, `committedAt`, `justified` and `assignmentBasis`.

An outcome submission (`CouncilAdjudicationSubmission.v1`) has the same header
and `judgments` of `sourceRecordId`, `blindViewDigest`, `revisionId`, `status`,
`independentExpectedOutcome`, `committedAt`, `disputeResolutionRef`,
`exclusionReason` (the last two may be `null`) and `unitAdjudications` with
`assertionExpectations`, `obligationExpectations` and `logicalTaskLegitimacy`.

## Results

| Exit | Meaning | Evidence directory |
| ---: | --- | --- |
| 0 | Audit `passed` | Kept |
| 1 | Refused input, or audit `failed_integrity` | Not published |
| 2 | Audit `diagnostic_only_insufficient_coverage` | Kept, not a pass |
| 64 | Usage error | Not written |

Output carries fixed codes, counts and digests, not evidence values. The
manifest digest is produced by the same run that wrote the bytes: record it
through a separate trusted channel. Evidence remains `not_authenticated`.

Refused outright: exploratory captures, M1 `CouncilProductionDiagnostic.v1`
records, a second protocol or candidate identity, duplicate record ids, unknown
population, stratum, task class, entry point or version, evaluator output
outside proposed unit fields, a broken journal chain or leftover draft file,
unmapped or doubly mapped gaps, a gap mapped to a selection in another stratum,
suppressed payloads without a `g2_suppressed` gap, and unbound, contaminated or
incomplete submissions.

## Blind views

Evaluator output belongs only in unit fields named `proposed*` or `wouldBlock*`,
which the audit's `blindView` removes. Selection metadata
(`eligibilityAndSelectionLimits`) may describe how a record was selected, such
as its key basis and stage, but no codes, reasons, findings or decisions. A
capture that breaks this is refused with `blind:evaluator_field_present`. The
mask also removes such keys at any depth. It cannot recognise evaluator output
stored under an unrelated name in other fields, so producers must not do that.

## Producer requirements

A capture producer must meet these, or its observations cannot be assembled.
Unknown facts stay unknown and therefore ineligible.

- The protocol used **during collection** holds `permittedRuntimeTransitions`
  (and `qualificationScope`, if a component scope) inside its `protocolDigest`.
  Neither can be added afterwards.
- Capture `provenanceRef` is the audit candidate digest, over
  `candidate.identity`. The Phase 6 `candidateProvenance()` record has a
  different shape and digest and is not converted.
- `objectiveClass`, `entryPoint`, `versions` and the stratum are real, known
  values, and `recordedAt` is strictly later than the protocol's `frozenAt`.
- Assertion units carry `proposedDecision`, `proposedBoundary`,
  `proposedEffect` and `passedDutyBoundary`; logical tasks carry `taskClass` and
  `wouldBlockByNewRule`. Each separate decision needs its own unit key.
- A host event given to the observer with `boundary` plus `would` or `codes`
  makes it add a unit without those fields.
- Gap strata match the cohort selection's stratum.

## Limits

- Phase 6 records no runtime bindings, host accounting, dispatch bundles or
  cohort. Those must come from independent owner sources.
- Removing the newest journal revisions leaves a valid chain. Only the
  prospective cohort exposes that loss.
- Suppressed payload stubs are reconciled with `g2_suppressed` gaps by count.
- A selection takes one gap row. A gap whose stratum matches no selection (for
  example `unknown` after a queue overflow) blocks assembly.
- `passedDutyBoundary: true` means a duty was let through late. The audit raises
  an M3 containment signal from the capture alone and the scorer does not count
  the unit as matched. A producer must not use it for "the send was dispatched"
  on an allowed send; `createProductionCapture` currently does.
