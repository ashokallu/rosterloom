# Phase 8 recovery decisions

`recovery.mjs` decides whether a suspended rollout scope is safe to consider for re-entry. It is
offline and pure: it reads no files or clock, calls nothing and activates nothing. It implements
`Phase-8/Design-03.md` sections 3-5 (`T01`-`T07`, `R01`-`R09`, `A48`) and the three carry-overs in
its acceptance receipt.

## Interface

```js
import { evaluateRecovery, scopeDigestOf } from './recovery.mjs';

const decision = evaluateRecovery(input);
```

`evaluateRecovery` takes one argument, is synchronous and never throws. It accepts no injected
evaluator or verdict, and works on one JSON copy of the input. It returns `RecoveryDecision.v1`.

| Field | Meaning |
| --- | --- |
| `admission` | `eligible` only when `reasons` is empty; otherwise `hold` |
| `evaluatedAt` | the supplied evaluation time |
| `scopeDigest` | `scopeDigestOf(input.scope)`: routes, aliases and boundary, order-insensitive |
| `candidateDigest` | the candidate asked about |
| `incidentKind` | `confirmed`, `drift_only`, or `null` when unreadable |
| `incidentId`, `incidentDigest` | the incident answered; drift has a `null` id and a digest no incident shares |
| `incidentLedgerDigest` | digest of the incident ledger supplied |
| `authorizationDigest` | canonical digest of the complete re-promotion `OD-8`; `null` while held |
| `issuedAt`, `expiresAt`, `stage` | taken from that `OD-8`; `null` while held |
| `envelopeDigest` | the requalified envelope; `null` while held |
| `reasons` | sorted `step:code` strings (`R01`-`R09`, `P1`-`P7`, `input`, `hold`) |
| `triggers`, `failureClass` | recomputed classification |
| `containment` | `confirmed` or `unconfirmed`, upstream-denial need, escalation |
| `recovery` | action kind, `activation`, `holdCodes` and `authoritySource` |
| `holds` | `G01.a`, `G04.a` and `S01.b` holds, each marked blocking or not |
| `steps`, `repromotion` | per-step status |
| `requiresOwnerAuthorization` | effects this module never performs |
| `remainingAtCommitment` | `B13` and `P03`, which offline code cannot satisfy |
| `decisionDigest` | SHA-256 of the canonical decision without this field |

### Using it for re-entry

Recompute the decision from the input; never accept a stored or passed-in decision. For each
affecting incident, require at least one decision, and require every decision for it to match:

| Decision field | Must equal |
| --- | --- |
| `admission` | `'eligible'` |
| `evaluatedAt` | the rollout's `now`, the same string |
| `incidentId`, `incidentDigest` | the incident record's id and canonical digest |
| `incidentLedgerDigest` | canonical digest of `RolloutInput.incidents`, in the same order |
| `scopeDigest` | the incident's `scopeDigest` |
| `candidateDigest` | the recomputed candidate |
| `envelopeDigest` | the recomputed envelope |
| `stage` | the stage being entered |
| `authorizationDigest` | the pinned `recordDigest` of the current `OD-8` |
| `issuedAt`, `expiresAt` | that `OD-8`'s values |

Find the decisions for an incident by `incidentDigest`, then check the rest. Held decisions carry
`null` authorization and envelope fields, so filtering on those first would report a missing
decision instead of a held one. A `drift_only` decision never answers an incident.

Eligibility is not activation authority. `B13` and `P03` must still be checked inside the serialized
commitment transaction.

## Input

All digests are lowercase SHA-256 hex. Times are Zulu ISO 8601 with at most three fraction digits.

| Field | Contents |
| --- | --- |
| `evaluatedAt`, `scope`, `candidateDigest` | evaluation time, `{routes, aliases, boundary}`, candidate |
| `incidentLedger` | every `IncidentSuspensionRecord.v1`, the same array as `RolloutInput.incidents` |
| `signals` | observed counts, flags, `m4`/`m5` as `{n, d}`, `consumerEvents` |
| `previous` | suspended promotion: candidate, envelope, protocol, modules, `policy`, `calibration`, `invalidatedAt` |
| `current` | what runs now, plus `undeclaredRuntimeTransition` |
| `incident` | `{suspension, record, updates, d08Ledger}`, or explicit `null` for drift only |
| `store` | durable `ownerEpoch`, `authorityDomain`, `externalStateVerified`, `chainHead` |
| `containment`, `restart`, `operations` | `R01` fences, routes, capability and paused work |
| `state`, `deliveries`, `followUps` | `R02`-`R04` before/after records and in-flight work |
| `action`, `safeguards`, `takeover`, `clients` | `R05`-`R07` |
| `verification` | `R08` focused cases, `A48` drill and authorizations |
| `repromotion` | the seven re-promotion steps' records, with the new `OD-8` as `authorization` |

`scope.boundary` is `B01`-`B13` and must be one of the incident's `boundaries`.

With `incident: null`, `store.chainHead` must also be `null`, the signals must be quiet, the ledger
must hold no incident of this scope or boundary against `previous.envelopeDigest`, and only the
re-promotion steps apply. `previous.invalidatedAt` is then the time the promotion was invalidated:
requalification evidence and the `OD-8` must be later. An omitted `incident` holds.

### Records shared with rollout

Both are closed shapes: an unknown or missing key holds. Their digests use `digestOf` from
`audit-protocol-freeze.mjs`, as rollout does.

- `IncidentSuspensionRecord.v1`: `schema`, `incidentId`, `trigger`, `boundaries`,
  `instructionVersion`, `scopeDigest`, `candidateDigest`, `suspendedEnvelopeDigest`,
  `suspendedManifestDigest`, `suspendedAuthorizationDigest`, `confirmedAt`. It carries no digest of
  its own.
- `StageRolloutAuthorization.v1`: rollout's `OD-8` fields, including `issuedAt` and `expiresAt`.
- `preAuthorizedRecoveryConfig`, `null` or all of: `targetMode`, `instructionDigest`,
  `p04AssessmentRef`, `boundaries`, `expiresAt`, `scopeDigest`, `configDigest`, `ownerEpoch`,
  `authorityDomain`. The last four are new; rollout's shape must add them before it can record one.

The re-promotion `OD-8` must name the new envelope and the current `incidentLedger`, be issued after
the incident and be current at `evaluatedAt`. It must cover `scope.boundary`, or the incident's
instruction version must be the requalified one.

### Recovery records

- `IncidentRecoveryRecord.v1` carries `sequence: 0`, `containmentGeneration`, `triggers`,
  `suspensionDigest` (the suspension's canonical digest) and `digest = recordDigest(record)`.
- Each `IncidentRecoveryUpdate.v1` carries the next `sequence`, its predecessor's digest as
  `parentDigest`, and its own `digest`. `store.chainHead` must equal the tail.

### Recovery authority

A fallback needs `action.configDigest` and one of these, each naming that exact configuration:

- `action.authority.preAuthorized`: the complete `OD-8` in force at the incident. Its digest must
  equal `suspendedAuthorizationDigest`, so it was recorded beforehand. Its recovery config must
  match the scope, boundary and `configDigest`, and be unexpired. For `enforce_to_observe` its
  `targetMode` is `observe`; for `instruction_restore` its `instructionDigest` equals
  `action.instructionDigest`.
- `action.authority.fresh`: `{g01a, p04a: true, p04b: true}`, where `g01a` has `scopeDigest`,
  `configDigest`, `issuedAt`, `expiresAt`, `ownerEpoch`, `authorityDomain`. It must be issued after
  the incident and no later than the activation.

Either path's `ownerEpoch` and `authorityDomain` must equal the store's.

### The `A48` drill event

A consumer event that advanced past a refusal is `T03`, with one exception: the single event whose
`drillDigest` is `drillDigestOf(verification.drill)`, whose `caseId` is the drill's injected case,
and whose `observedAt` is after `declaredAt` and no later than `ranAt` (the drill's completion).
Two events claiming one drill are both counted.

## Rules worth knowing

- `G01.a:missing` means recovery authority is absent, expired or bound to something else.
  `S02.c:stale` means an authority generation or external-state check failed.
- A held fallback activation does not by itself block re-entry. An activation performed without
  authority does.
- A lost in-memory grant (`G01.a:missing`) and ambiguous critique history (`S01.b:uncertain`) are
  reported as non-blocking holds. Unreconciled or unsupported deliveries block.
- Uncertain or incomplete signals require the same containment as a permissive fault.

## Test support

`recovery-fixture.mjs` builds synthetic records around a real Phase 7 handoff. Runtime modules must
not import it.

| Export | Returns |
| --- | --- |
| `recoveryScope()` | the default scope, boundary `B02` |
| `loadPhase7Handoff(pins)` | dossier, envelope, acceptance text, candidate, protocol and captures; `pins` is `RolloutInput.qualification` |
| `buildSuspensionRecord(options)` | an incident record; pass the suspended candidate, envelope, manifest and `OD-8` digests |
| `buildStageAuthorization(options)` | a complete `OD-8`; needs `envelope`, `incidentLedger`, `issuedAt`, `expiresAt` |
| `buildRecoveryConfig(options)` | the nine-field recovery config; needs `expiresAt` |
| `buildRecoveryInput(options)` | an eligible input; needs `handoff`, `suspension`, `authorization`, `evaluatedAt` |
| `recoveryIdentity(handoff, instructionVersion?)` | the requalified identity derived from the candidate |
| `sealRecoveryInput(input)` | recomputes record, chain and head digests after a change |

```js
const handoff = await loadPhase7Handoff(qualification);
const suspension = buildSuspensionRecord({ confirmedAt: '2030-01-01T12:00:00Z' });
const incidents = [suspension];
// Build or supply the OD-8 for the stage, naming handoff.envelope and these incidents.
const authorization = buildStageAuthorization({
  envelope: handoff.envelope, incidentLedger: incidents, stage: 'S01',
  issuedAt: '2030-01-10T12:00:00Z', expiresAt: '2030-01-28T12:00:00Z',
  // For rollout, also pass its policy, activation-config, capability and P04 digests.
});
const input = buildRecoveryInput({
  handoff, suspension, incidentLedger: incidents, authorization, evaluatedAt: '2030-01-19T12:00:00Z',
});
// RolloutInput: { now: input.evaluatedAt, incidents, recovery: [{ input }], ... }
```

Time constraints for the Phase 7 fixture: its protocol freezes on `2030-01-02` and its captures are
`2030-01-05`, so use a `confirmedAt` before `2030-01-02` and an `evaluatedAt` on or after
`2030-01-05`. `evaluatedAt` must also be at least six seconds after `confirmedAt`. The `OD-8` must be
issued after `confirmedAt` and be current. Pass `instructionVersion` to requalify an instruction
other than the candidate's first.

## Tests

When combining with `rollout` on `linux`/`x64`, use the supported runner in
[rollout.md](rollout.md#test) (which applies `--jitless` via CLI only when `rollout` is included):

```bash
node scripts/council-qualification/run-rollout-tests.mjs recovery
# Combined (applies --jitless on linux/x64):
node scripts/council-qualification/run-rollout-tests.mjs rollout rollout-store recovery
# Direct:
node --test scripts/council-qualification/recovery.test.mjs
```

## Limitations

- Digests show that records agree. They do not authenticate the owner, the store or a producer.
- Signals, fence states, store values, consumer event times and `evaluatedAt` are taken as supplied
  facts. Nothing here observes a host, so a false fact produces a wrong decision.
- One incident per evaluation. The caller must supply every incident in the ledger and require each
  affecting one to be eligible; this module cannot discover one it is not given.
- The dossier check confirms its digest and recorded results. It does not re-run Phase 7 scoring.
- The `OD-8` digests for prior policy, activation config, `P04` and capability are checked only for
  form. Rollout checks their content.
- Evaluator versions are non-negative integers; the design does not fix a version format.
- No consumer, store, launcher or installer is wired to this module.
