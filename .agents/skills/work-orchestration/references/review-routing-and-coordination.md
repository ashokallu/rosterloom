# Review Routing And Coordination

## Review Routing

- **Lane ID:** `review-routing`
- **Type:** decision gate
- **Use:** a stable local diff, named files, branch, commit, or other exact target
needs a judgment.
- **Skip:** the phase needs execution-based validation rather than review, or the
target is not yet stable.
- **Owner:** the current agent loading `reviewer` for a direct user-assigned local
review.
- **Does not own:** authoring fixes, validation, Git publication, or an invented
second reviewer.
- **Allowed effects:** read-only inspection of the exact target and explicitly
authorized focused tests in isolated scratch space.
- **Inputs:** target/base identities, changed inventory, user intent, governing
instructions, evidence boundary, and known gaps.
- **Exit:** a verdict for the exact target or a precise stability/evidence gap.
- **Output:** verdict, actionable findings ordered by severity, verification,
and residual gaps.
- **Re-enter:** target changes, fixes are authorized, new evidence arrives, or a
later publication phase begins.

Direct review is parent-owned even when commit follows unless the owner assigns
it elsewhere; add a reviewer only for requested independence or a mandatory contract.

Default to one review pass; after fixes review affected changes and consequences. Additional
full reviews need material changes or unresolved consequential risk. Each
selected review states purpose, interaction coverage and limits; preserve every
explicit whole-target requirement. No universal reviewer floor. Bind actual
content and relevant base/context, not patch-id alone; explicitly rebind judgment
after changes. Availability cannot silently reduce required demand.

## Upstream Freshness Before A Candidate Review

For a Rosterloom change intended for review, fetch the configured wrapper
upstream before preparing the candidate. Use the custom-build workflow to
verify the latest stable ChatGPT inputs from the signed package index. Bring
the authorized checkout up to date with the wrapper through the Git workflow,
preserve local changes, and resolve conflicts before porting or finishing the
candidate. If the signed input advances, adapt affected hooks and run focused
checks and strict inspection for the selected profile.

Before assigning review, confirm the recorded wrapper tip and signed package
version still match upstream. Integrate newly published changes and rerun
affected checks before freezing the exact review range. Bind every reviewer to
that same refreshed candidate and its upstream evidence. For a read-only review
of an owner-pinned target, record any upstream divergence with the verdict.

## Review Assignment And Coordination

- **Lane ID:** `review-coordination`
- **Type:** owning coordination lane
- **Use:** an explicitly authorized or required extra reviewer must be assigned,
observed, and joined.
- **Skip:** direct current-agent review is sufficient.
- **Owner:** the parent coordinator; each reviewer exclusively owns its assigned
verdict.
- **Does not own:** curating a reviewer toward a preferred outcome, duplicating
its inspection, or treating activity as completion.
- **Allowed effects:** read-only dispatch, bounded status reads, and result join;
reviewers remain read-only unless separately authorized.
- **Inputs:** why independence is required, exact target/base, immutable identity,
neutral scope, evidence boundary, requested output, and join rule.
- **Exit:** every required reviewer returns a readable non-empty terminal result,
or the exact dispatch/tooling blocker remains `Pending Verification`.
- **Output:** joined verdict inventory, disagreements, and parent disposition.
- **Re-enter:** target changes, a reviewer requests input, result transport is
ambiguous, or findings authorize a new authoring phase.

Pull progress sparingly. Preserve task and host identities and result cursors.
Do not reconstruct truncated or missing final output from status fragments.
Resolve disagreement by identifying the disputed assumption and requesting the
smallest discriminating test or source check; confidence and majority vote are
not acceptance evidence. Require concrete evidence and impact for findings.

## Reviewer Handoff

- **Lane ID:** `reviewer-handoff`
- **Type:** companion lane
- **Use:** a stable target is ready for an explicitly separate reviewer.
- **Skip:** the current agent is performing the direct review.
- **Owner:** the parent assembling a neutral packet.
- **Does not own:** limiting autonomous static inspection to likely problem areas
or hiding gaps.
- **Allowed effects:** read-only target stabilization and packet creation.
- **Inputs:** exact target/base, changed-file inventory, objective, accepted plan
if any, applicable instructions, static evidence, exclusions, and `Pending
Verification` items.
- **Exit:** reviewer can begin without guessing scope, identity, authority, or
expected output.
- **Output:** neutral reviewer packet and exact join identity.
- **Re-enter:** target or packet facts change.

Provide the review target, decision requested, and allowed actions, including
the exact authorized tests or a read-only limit. Include the
[reusable reviewer prompt](../../../../docs/agents/reusable-reviewer-prompt.md)
or direct the reviewer to it. Bind the prompt's verdict vocabulary to the
consumer's required output contract; it does not grant extra authority.

## Closeout Review

- **Lane ID:** `closeout-review`
- **Type:** optional companion lane
- **Use:** the user explicitly asks for a second closeout judgment after the
owning review, or a specialist contract requires it.
- **Skip:** it is merely a generic recommendation or substitute for direct review.
- **Owner:** the explicitly assigned independent reviewer.
- **Does not own:** final integration or publication.
- **Allowed effects:** read-only review of the stable final target.
- **Inputs:** prior verdict, dispositions, final identity, full changed inventory,
and remaining evidence gaps.
- **Exit:** independent final verdict is joined.
- **Output:** new findings or confirmation scoped to inspected evidence.
- **Re-enter:** target changes after verdict.
