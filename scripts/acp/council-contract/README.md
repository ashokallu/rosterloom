# Council Shared Doctrine Contract (`v1`)

Standalone, versioned, machine-readable Phase 1 contract for the Rosterloom
Council doctrine, together with fail-closed integrity and decision-record shape
validation.

## Scope and Boundary

- **Owns:** One canonical definition of decision record tiers/groups/enums
  (`R0`–`R2`), accepted decisions (`D01`–`D10`), canonical rules (`G01`–`G06`,
  `S01`–`S02`, `P01`–`P06`, `V01`, `E01`), 36 ordered sub-obligations and their
  release/dispute/owner/exception rights (`DQ0`–`DQ4`, `OS0`–`OS4`, `X0`–`X2`),
  boundaries (`B01`–`B13`) and the single `C4.2` blocking map, rollout modes
  (`off`/`observe`/`enforce`) and 19 non-switchable `existing_active`
  safeguards, policy-provider and version-compatibility rules, custody and
  coordination domains (`D1`–`D6`), refined `D05`/`D07`/`D08`/`D10` contracts,
  open gates (`OD-1`–`OD-5`, `U-1`–`U-10`), and all 48 frozen acceptance
  scenarios (`A01`–`A48`) with their byte offsets, lengths, SHA-256 digests,
  and unambiguous expected decisions.
- **Does not own:** Runtime policy evaluation (Phase 2), durable host storage or
  custody enforcement (Phases 3–4), packaged instruction guidance, or live
  rollout activation. `status.enforcementActive` is `false` and
  `defaultRolloutMode` is `"off"`.

## Files

- `contract.v1.json`: Canonical machine-readable contract artifact (schema v1).
- `validate.mjs`: Zero-dependency ESM integrity validator
  (`validateContract`), canonical digest helper (`computeContractDigest`),
  reason-code validator (`validateReasonCode`), decision-record shape validator
  (`validateDecisionRecordShape`), and frozen loader (`loadContract`).
- `index.mjs`: Public read-only entrypoint exporting the validated, deep-frozen
  `CONTRACT`, `CONTRACT_DIGEST`, `CONTRACT_SUMMARY`, validators, and lookup
  helpers (`getRule`, `getSubObligation`, `getDecision`, `getBoundary`,
  `getScenario`, `getBlockingMarker`).
- `../council-contract.test.mjs`: Focused positive and fail-closed mutation test
  suite.

## Usage

```js
import {
  CONTRACT,
  CONTRACT_DIGEST,
  getSubObligation,
  getScenario,
  getBlockingMarker,
  validateContract,
  validateDecisionRecordShape,
  validateReasonCode,
} from "./council-contract/index.mjs";

const p01c = getSubObligation("P01.c"); // exceptionEligibility: "X1"
const b10Marker = getBlockingMarker("P02.c", "B10"); // "block"
const a41 = getScenario("A41"); // frozenSha256 + expectedDecision
const reason = validateReasonCode("G01.a:missing"); // { ok: true, ... }
```

Downstream consumers (Phases 2–8) should pin `CONTRACT_DIGEST` when recording
provenance, read rule order and blocking markers directly from `CONTRACT`, and
keep guidance/offline checks distinct from host-enforced proof.

## Integrity and Version Changes

`contract.v1.json` is the only policy source. `validate.mjs` protects it in two
ways, and both must pass before the contract loads:

- **Section digests** (`ACCEPTED_SECTION_DIGESTS`) pin the canonical SHA-256 of
  every top-level section for each `contractId`. Any change to accepted content,
  including a scenario hash or a decision, fails with
  `pinned_section_mismatch:<section>`.
- **Semantic checks** cover release rights (C2.3), the blocking map (C4.2),
  exception fields, finding closure and the refined contracts. They keep failing
  on a weakened rule even if someone also updates its digest.

A digest shows that content is unchanged, not that a change is acceptable. Once
this contract is accepted, publish a change as a new `contractId` with its own
reviewed digests instead of re-pinning `v1`. To compute a section digest, call
`computeContractDigest(contract[section])` on the parsed JSON.

## Decision Record Shape

`validateDecisionRecordShape(record, contract?)` reports `{ ok, errors }` and
never throws. It uses the canonical contract unless given another one that
passes `validateContract`. An omitted group is allowed, because C1.2 defines
what its absence holds; a supplied group must have the right type.

- **R0 and R1** may carry only the `objective` and `assessment` groups. They
  cannot use the `operate` outcome or a task state other than `open` or
  `cancelled`.
- **`excepted`** is limited to `P01.c` and `P06.a`. The obligation needs an
  `exceptionDecision` object with every `requiredStructuredFields` entry for its
  exception code, matching the duty and any recorded `effect`.
- **`owner_resolved`** is limited to `S01.b` and needs a non-empty
  `ownerDecisionRef` string on that obligation, naming the owner's decision.
- **`superseded`** needs a `successorDutyId` for a later instance of the same
  sub-obligation, such as `P01.c:v2`. The successor obligation carries that value
  as its `dutyId`. Duty IDs are optional elsewhere and must be unique.
- **`reasonCode`** must name the obligation that carries it.
- **`not_applicable`** on a `P01`–`P06` duty needs a `dismissed` or
  `none_observed` trigger (C3.3). The one exception is a delegated `P03.c`,
  described below.
- **`result.verification`** is text, an object, or a list whose items are
  non-empty text or objects.

### Delegating `P03.c`

A `P03.c` obligation with an `established` or `possible` trigger may be
`not_applicable` only through an explicit C2.4 link:

```js
{ subObligationId: "P03.c", triggerStatus: "established", resolution: "not_applicable",
  delegation: { dutyId: "P01.c:v1", candidate, operation, destination, consequence, boundary: "B10" } },
{ subObligationId: "P01.c", dutyId: "P01.c:v1", triggerStatus: "established", resolution: "satisfied",
  candidate, operation, destination, consequence, boundary: "B10" },
```

- The named duty is a `P01.c`, `P02.c` or `P04.b` obligation, never `P06.a`. Its
  trigger is `established` or `possible`, and its resolution is `outstanding`,
  `satisfied` or `excepted`.
- All five binding fields are non-empty and identical on both. `boundary` is a
  boundary ID where C4.2 can block both duties.
- The bindings match the record's `effect`, `result.candidateIdentity` and the
  named duty's `exceptionDecision` where those are recorded.

An eligible duty without this link, or a low `assessment.consequence`, is not
enough. Where C2.4 gives a low consequence no `P03.c` duty, record the trigger as
`dismissed` or `none_observed`. The link shows what was recorded, not that the
judgment examined that consequence.

### Final States

`verified` and `owner_accepted` additionally need all of the following:

- A `result` group with `candidateIdentity` and `verification`. C1.2 treats a
  missing result as not verified.
- A satisfied `G06.b` and no unreleased obligation. Each superseded duty must
  lead, through recorded `dutyId` values, to a released one.
- No recorded fact that contradicts completion:

  | Recorded fact | Rejected when |
  |---|---|
  | `execution.deliveryState`, `execution.observedEffects`, `result.effectState` | It contains `uncertain` or `unknown`, or contact was possible (`contactPossibility` is `true` or `possible`) and no delivery state is recorded |
  | `resources.reservationState` | `uncertain` |
  | `resources.dirtyAttribution` | It contains `mixed` or `unattributed`, which caps inspection at `partial` (C3.2) |
  | `inspectionCoverage` on `result`, `result.verification`, or a satisfied `G06.b` and its `evidence` | Recorded there without a `complete` value |
  | Any `result.verification` item, or its `status` or `state` | A C1.4 reason condition, `unknown`, `failed`, `not_verified` or `pending_verification`, ignoring case and separators |
  | `effect.candidate`, or `candidateIdentity`, `candidate` or `subjectIdentity` on any `result.verification` item | Differs from `result.candidateIdentity` |
  | `reasonCode` on a `satisfied` obligation | Always; each code names something unresolved |

- No unanswered unfavorable judgment:
  - One that names a duty in `responsibility` or `coverage` blocks that duty,
    recorded or not. If the duty is `not_applicable`, only a judgment of the
    current candidate blocks. After an objection, `owner_accepted` allows the
    C3.7 owner routes: `S01.b` `owner_resolved` and `P06.a` `excepted`.
  - One that names no duty and judges the current candidate blocks `verified` and
    every satisfied portable review duty except `S01.b`. Otherwise,
    `owner_accepted` needs `with_open_findings`.
  - The same judge can answer on the same subject with a `continuationRef`.
    Another judge cannot erase the verdict.
- No open finding for `verified`. `owner_accepted` may keep one only with the
  `with_open_findings` qualifier. A finding is open when it has no `disposition`
  or is deferred. A judgment's finding, an object or an ID string, takes the
  disposition of the `result.findingsAndDispositions` entry with the same `id`.
  Findings count as material unless they record `material: false`; those from a
  judgment of another subject count only with `material: true`.
- For `owner_accepted`, an `ownerAcceptedQualifiers` list that matches the
  recorded releases.

In every state, an exception's `exactCandidate` must match `effect.candidate` and
`result.candidateIdentity` where those are recorded. A `P01.c` exception is also
rejected while its candidate has any unanswered unfavorable judgment, whichever
duty that names, or an open finding (C2.5). Identities are compared as canonical
JSON, so record the same form everywhere. Values nested deeper inside a
verification item are not inspected; give each check its own list item.

`exceptionDecision`, `ownerDecisionRef`, `dutyId`, `successorDutyId`,
`ownerAcceptedQualifiers` and a finding's `id` and `material` are this module's
field names; the accepted contract defines their content, not their names. A valid
shape does not show that evidence is true, that a recorded disposition closed its
finding, that an owner made the decision, or that an exception is available.
Phase 2 evaluates those.

## Protected Invariants & Open Gates

- **Protected defaults:** Missing exception eligibility defaults to `X0` (none).
  Only `P01.c` may carry `X1` (missing review only, never overriding an
  objection), only `P06.a` may carry `X2` (when expressly permitted by a trusted
  overlay, never waiving portable duties), only `S01.b` allows `owner_resolved`,
  and `P03.c` never delegates to `P06.a`.
- **Unresolved gates:** `OD-1`, `OD-2`, `OD-4`, and `U-1`–`U-10` hold activation
  conservatively without altering frozen scenario targets. All coordination
  domains (`D1`–`D6`) remain `unqualified` or `none` in Phase 1, and all 48
  scenarios remain `currentHostProofStatus: "pending_verification"`.
- **Pre-activation governance:** The two local-exception / `P03.c` non-delegation
  provisions remain marked for favorable independent `P04.b` assessment before
  activation, and local exceptions stay unavailable until a supported structured
  binding mechanism exists.

## Validation

Run the focused test serially through the repository ACP test slot:

```bash
scripts/ci/acp-test-slot.sh node --test scripts/acp/council-contract.test.mjs
```
