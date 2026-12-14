# Sync upstream into Rosterloom

GitHub's fork comparison follows commit ancestry. Compare the verified
upstream tip to both development and public `main`. A commit can be present in
development and still appear behind on public `main` if a publication copied
its files without recording the upstream parent.

## Verify the source and public tree

1. Read the live `main` refs from the configured `upstream` and `origin`
   remotes. Refresh the remote-tracking refs and record their exact commits.
   Work from a clean, pinned development commit.
2. Check that the verified upstream tip is an ancestor of development. If it
   is missing, integrate it into development first, resolve conflicts and
   validate the result. Publish only the upstream revision that was integrated
   and verified.
3. Start the public candidate from the current remote `main`. Stage the
   approved development changes and Rosterloom release overlays there.
   Compare the upstream changes since the last common ancestor against this
   staged tree. Record which changes match upstream, which were adapted, and
   which repository-specific paths were deliberately omitted. Keep
   Rosterloom's source-check workflow unless a workflow change was authorized.
4. Scan the exact staged tree for private content and run the applicable
   focused checks, including public-only fixtures affected by the change.

## Record and verify the merge

If the approved upstream tip is already an ancestor of public `main`, use a
normal public commit for later changes. Otherwise create a merge with public
`main` first and the exact integrated upstream tip second. The merge tree
must be the reconciled tree from the preceding checks. A private development
commit must never appear as a public parent.

After setting `public_base` and `upstream_tip` to the verified full hashes,
the following records the staged tree in the release checkout. Stop if any
check fails.

```sh
approved_tree=$(git write-tree)
candidate=$(git commit-tree "$approved_tree" -p "$public_base" -p "$upstream_tip" \
  -m "Sync reviewed upstream changes into Rosterloom")
test "$(git show -s --format=%P "$candidate")" = "$public_base $upstream_tip"
test "$(git rev-parse "$candidate^{tree}")" = "$approved_tree"
test "$(git rev-list "$candidate" --not "$public_base" "$upstream_tip")" = "$candidate"
```

Before an authorized push, confirm the two remote refs still match the inputs
and run the publication guard. Push only the approved public candidate. Read
back remote `main` and compare it with the live upstream tip using
`git rev-list --left-right --count "$published_main...$live_upstream"`. The
second count is how many upstream commits are missing from public history. If upstream advances during the operation,
report the new commits separately from the integrated revision. Existing
preview tags are immutable.
