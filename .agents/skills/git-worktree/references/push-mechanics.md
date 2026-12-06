# Push Mechanics And Proof

## Push admission

- **Contract ID:** `push-admission`
- **Type:** gate
- **Use:** Before every push, including a retry or remote history rewrite.
  For a Rosterloom preview publication, complete the
  [preview gate](#rosterloom-preview-publication).
- **Inputs:** Push authority, exact remote/refspec/upstream, fetch freshness,
  authentication, local/remote SHAs, workflow/hooks, predictable effects,
  force/lease state.
- **Owner:** `git-worktree`
- **Does not own:** PR metadata, CI interpretation, deployment approval, or
  remote service operations beyond the Git ref.
- **Effect:** `admit-push`
- **Exit:** `push-admission-record`
- **Re-entry:** Re-enter `push-admission` after fetch, ref drift, auth change,
  workflow change, or failed/ambiguous push.
- **Output:** Exact destination, expected ref transition, effect classification,
  mechanics, lease, and terminal readback.
- **Tripwire:** Commit authority, an upstream name, or a previous fetch never
  implies current push authority or safe remote state.

Resolve the remote URL without exposing credentials and bind one explicit
refspec. Fetch or query current remote state immediately before admission.
Inspect hooks/workflows whose normal success can trigger external effects and
require current authority for those predictable effects. A force operation
requires explicit force authority and `--force-with-lease` against the observed
remote SHA; never use unqualified force.

## Rosterloom preview publication

Complete this gate before publishing a new Rosterloom preview.

1. Fetch public Rosterloom `main` and its fork upstream,
   `ilysenko/codex-desktop-linux:main`. Record both exact tips. Merge the
   upstream tip into the candidate when it is missing from the candidate's
   ancestry.
2. Inspect the merge and preserve Rosterloom's branding, build profile, and
   local fixes. When the release already carries the upstream fixes, check for
   any remaining upstream changes before retaining the tested Rosterloom tree
   in the merge. Verify the preserved tree or the intended source delta.
3. Wait for the required [GitHub CI checks](../../github-workflow/references/actions-and-pr-operations.md#github-state-separation)
   to pass on the exact candidate commit. Use a candidate branch or PR when
   CI needs a remote ref. Recheck both remote tips before publication and
   confirm they are ancestors of the candidate. Integrate missing commits
   and verify CI again on the resulting candidate.
4. Record the remote preview tag refs and their peeled commit IDs. Pick a new
   tag name that is absent locally and remotely. Tag the CI-verified commit,
   push the explicit new tag refspec, and fast-forward public `main` to the
   same commit. Keep every published preview tag pinned. Use a new tag when
   publishing a corrected preview.
5. Read back public `main`, the new tag's peeled commit, and the existing
   preview refs. Verify that both new refs resolve to the checked commit,
   public `main` contains the recorded upstream tip, and the previous tag
   objects and commit targets match the pre-publication record.

## Push mechanics

- **Contract ID:** `push-mechanics`
- **Type:** lane
- **Use:** Execute one admitted push to the exact remote/refspec.
- **Inputs:** Push admission record, local SHA, observed remote SHA, auth
  readiness, force/lease mode.
- **Owner:** `git-worktree`
- **Does not own:** GitHub objects, CI results, publication content,
  deployments, install, or runtime.
- **Effect:** `push-ref`
- **Exit:** `remote-ref-readback`
- **Re-entry:** Re-enter `git-recovery` on ambiguous execution and
  `push-admission` on rejection or remote drift.
- **Output:** Push receipt plus queried server ref, tracking relation, and
  local/remote SHA comparison.
- **Tripwire:** Push command success text or a local tracking ref is not
  server-ref proof and never proves CI, PR, deployment, install, or runtime
  state.

Use noninteractive, non-force mechanics unless the admitted record explicitly
selects lease-protected force. Query the exact server ref after the push and
compare it to local HEAD and any tracking ref. Treat rejection, timeout, or an
unexpected ref value as recovery or renewed admission, not success.

## Git closeout

- **Contract ID:** `git-closeout`
- **Type:** companion
- **Use:** Before reporting completion of any Git operation or handing its
  result to another owner.
- **Inputs:** Operation contract, exit proof, repository/ref identity, HEAD,
  status, index, worktrees, local/remote refs, adjacent proof states.
- **Owner:** `git-worktree`
- **Does not own:** Creating missing validation, review, CI, publication,
  install, or runtime evidence.
- **Effect:** `classify-git-completion`
- **Exit:** `git-closeout-record`
- **Re-entry:** Re-enter `git-readiness` or the owning Git gate when exact proof
  is missing, stale, contradictory, or partial.
- **Output:** Atomic completed, failed, partial, ambiguous, not-run, and Pending
  Verification claims with exact evidence.
- **Tripwire:** Local SHA, clean status, remote equality, CI, publication,
  installation, and runtime acceptance are independent claims.

Name what changed, exact proof for that layer, what did not run, and which
adjacent states remain `Pending Verification`. Never upgrade deterministic
policy cases into proof that real Git mutations, provider behavior, or live
runtime behavior occurred.
