#!/usr/bin/env bash
set -Eeuo pipefail

feature_dir="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
required_rust="$(<"$feature_dir/rust-toolchain-version")"
check_rust_toolchain() {
    [[ "$(rustc --version)" == "rustc $required_rust "* ]] || {
        echo "The pinned CLI source requires Rust $required_rust. Select it before preparing the source." >&2
        exit 1
    }
}
check_rust_toolchain

repository_dir="$(CDPATH='' cd -- "$feature_dir/../.." && pwd)"
patch_path="$feature_dir/codex-0.181.0-alpha.34.patch"
skills_patch_path="$feature_dir/../project-codex-skills-only/codex-0.181.0-alpha.34.patch"
source_url="https://github.com/openai/codex.git"
source_tag="rust-v0.181.0-alpha.34"
source_commit="ca3330cf1adbff537f9e28969c3708981d73b88f"
output_dir="${CODEX_STRUCTURED_USER_DECISIONS_OUTPUT_DIR:-$feature_dir/target/release}"
canonical_target="$repository_dir/target/structured-user-decisions-cli"
target_dir="${CARGO_TARGET_DIR:-$canonical_target}"
prepared_source="${CODEX_STRUCTURED_USER_DECISIONS_PREPARED_SOURCE_DIR:-}"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/codex-structured-user-decisions.XXXXXX")"
source_dir="$work_dir/source"

cleanup() {
    rm -f -- "${temporary:-}" "${temporary_provenance:-}"
    rm -rf -- "$work_dir"
}
trap cleanup EXIT

for required_patch in "$patch_path" "$skills_patch_path"; do
    [ -f "$required_patch" ] || {
        echo "Composed CLI source patch is missing: $required_patch" >&2
        exit 1
    }
done

if [ -n "$prepared_source" ]; then
    [[ "$prepared_source" == "$repository_dir/tmp/worktrees/"* && -d "$prepared_source/.git" && ! -L "$prepared_source" ]] || {
        echo "Prepared CLI source must be an owned checkout under this project's tmp/worktrees." >&2
        exit 1
    }
    source_dir="$(CDPATH='' cd -- "$prepared_source" && pwd -P)"
    [ "$source_dir" = "$prepared_source" ] && [ -O "$source_dir" ] || exit 1
elif [ -n "${CODEX_STRUCTURED_USER_DECISIONS_SOURCE_DIR:-}" ]; then
    git -C "$CODEX_STRUCTURED_USER_DECISIONS_SOURCE_DIR" rev-parse --git-dir >/dev/null
    git clone --quiet --local --no-hardlinks "$CODEX_STRUCTURED_USER_DECISIONS_SOURCE_DIR" "$source_dir"
    git -C "$source_dir" checkout --quiet --detach "$source_commit"
else
    git clone --quiet --filter=blob:none --branch "$source_tag" --single-branch "$source_url" "$source_dir"
fi

actual_commit="$(git -C "$source_dir" rev-parse HEAD)"
[ "$actual_commit" = "$source_commit" ] || {
    echo "Structured user decision source commit mismatch: expected $source_commit, found $actual_commit" >&2
    exit 1
}
git -C "$source_dir" show-ref --verify --quiet "refs/tags/$source_tag" || {
    echo "Structured user decision source tag is missing: $source_tag" >&2
    exit 1
}
[ "$(git -C "$source_dir" rev-parse "$source_tag^{commit}")" = "$source_commit" ] || {
    echo "Structured user decision source tag does not resolve to the pinned commit" >&2
    exit 1
}
if [ -z "$prepared_source" ]; then
    git -C "$source_dir" diff --quiet
    [ -z "$(git -C "$source_dir" status --short --untracked-files=all)" ] || {
        echo "Structured user decision source checkout is not clean" >&2
        exit 1
    }
    git -C "$source_dir" apply --check "$patch_path"
    git -C "$source_dir" apply "$patch_path"
    git -C "$source_dir" apply --check "$skills_patch_path"
    git -C "$source_dir" apply "$skills_patch_path"
fi

# Compare complete trees through private indexes. A prepared checkout may reuse
# Cargo artifacts, but may contain no edits beyond the two pinned patches.
verify_source_tree() {
    local expected_index="$work_dir/expected.index"
    local actual_index="$work_dir/actual.index"
    GIT_INDEX_FILE="$expected_index" git -C "$source_dir" read-tree "$source_commit"
    GIT_INDEX_FILE="$expected_index" git -C "$source_dir" apply --cached "$patch_path" "$skills_patch_path"
    local expected_tree actual_tree
    expected_tree="$(GIT_INDEX_FILE="$expected_index" git -C "$source_dir" write-tree)"
    GIT_INDEX_FILE="$actual_index" git -C "$source_dir" read-tree "$source_commit"
    GIT_INDEX_FILE="$actual_index" git -C "$source_dir" add --all -- .
    actual_tree="$(GIT_INDEX_FILE="$actual_index" git -C "$source_dir" write-tree)"
    [ "$actual_tree" = "$expected_tree" ] || {
        echo "Prepared CLI source differs from the exact pinned patches." >&2
        exit 1
    }
}
verify_source_tree

[[ "$target_dir" == "$repository_dir/target/"* ]] || {
    echo "CLI Cargo artifacts must stay under this repository's target directory." >&2
    exit 1
}
# A target alias must not bypass the producer lock or publish proof for a
# different cache. Hold the directory lock across the entire test/build chain.
[[ "$(realpath -m -- "$target_dir")" == "$target_dir" ]] || {
    echo "CLI Cargo target directory must be a canonical path: no symlinks, '..' or trailing slash. Unset CARGO_TARGET_DIR, or run from the real checkout path." >&2
    exit 1
}
evidence_tool="$repository_dir/scripts/lib/cli-artifact-cleanup.mjs"
evidence_ready=true
if [[ "$target_dir" == "$canonical_target" ]]; then
    mkdir -p -- "$target_dir"
    exec 9<"$target_dir"
    flock -x 9
    [[ "$target_dir" -ef "/proc/$$/fd/9" ]] || {
        echo "CLI Cargo target directory was replaced while it was being locked." >&2
        exit 1
    }
    # Evidence only permits later cleanup. Failing to collect it must not stop the build.
    node "$evidence_tool" begin "$repository_dir" "$work_dir/artifacts-before.json" || {
        evidence_ready=false
        echo "CLI artifact evidence could not be initialized; building without it, and cleanup stays disabled for this cache." >&2
    }
fi
cd "$source_dir/codex-rs"
check_rust_toolchain
# Retain code-generation artifacts across an authorized retry, without retaining
# multi-gigabyte debug information in the distributable helper.
export CARGO_PROFILE_RELEASE_DEBUG=0
export CARGO_PROFILE_RELEASE_STRIP=debuginfo

# Compile crate test code as well as the CLI, and exercise both composed policies.
# libtest's thread stack is smaller than the upstream nextest runner's stack.
export RUST_MIN_STACK="${RUST_MIN_STACK:-16777216}"
cargo_reports=()
cargo_report() {
    local command="$1" report="$work_dir/cargo-${#cargo_reports[@]}.jsonl"
    shift
    cargo_reports+=("$report")
    CARGO_TARGET_DIR="$target_dir" cargo "$command" --message-format=json-render-diagnostics "$@" >"$report"
    # Cargo's JSON stream ends before the test binary writes its output.
    awk 'finished { print } /^\{"reason":"build-finished",/ { finished = 1 }' "$report"
}

cargo_report test --locked \
    --manifest-path "$source_dir/codex-rs/Cargo.toml" \
    --release -p codex-core --lib -- --list >"$work_dir/test-list"
core_tests="$(<"$work_dir/test-list")"
for test_filter in structured_ request_user_decision auth_bound flattened_mcp_; do
    printf '%s\n' "$core_tests" | awk -v filter="$test_filter" \
        'index($0, filter) && /: test$/ { count++ } END { exit count < 1 }' || {
        echo "Required native test filter discovered no cases: $test_filter" >&2
        exit 1
    }
    cargo_report test --locked \
        --manifest-path "$source_dir/codex-rs/Cargo.toml" \
        --release -p codex-core --lib "$test_filter"
done
skills_test="host_roots::project_skill_directory_policy_is_scoped_and_opt_in"
cargo_report test --locked \
    --manifest-path "$source_dir/codex-rs/Cargo.toml" \
    --release -p codex-skills-extension --lib -- --list >"$work_dir/test-list"
skills_tests="$(<"$work_dir/test-list")"
printf '%s\n' "$skills_tests" | awk -v expected="$skills_test: test" \
    '$0 == expected { count++ } END { exit count != 1 }' || {
    echo "Project skill-root policy test was not discovered exactly once" >&2
    exit 1
}
cargo_report test --locked \
    --manifest-path "$source_dir/codex-rs/Cargo.toml" \
    --release -p codex-skills-extension --lib "$skills_test" -- --exact

cargo_report build --locked \
    --manifest-path "$source_dir/codex-rs/Cargo.toml" \
    --release \
    --bin codex

verify_source_tree
built_binary="$target_dir/release/codex"
[ -x "$built_binary" ] || {
    echo "Structured user decision Codex build did not produce an executable" >&2
    exit 1
}
[ "$($built_binary --version)" = "codex-cli 0.181.0-alpha.34" ] || {
    echo "Structured user decision Codex build produced an unexpected version" >&2
    exit 1
}
node "$feature_dir/native-launch-check.cjs" "$built_binary"

mkdir -p "$output_dir"
temporary="$output_dir/.codex.tmp.$$"
install -m 0755 "$built_binary" "$temporary"
mv -f "$temporary" "$output_dir/codex"
source_sha256="$(sha256sum "$output_dir/codex" | awk '{print $1}')"
patch_sha256="$(bash "$feature_dir/patch-digest.sh")"
temporary_provenance="$output_dir/.source-provenance.json.tmp.$$"
printf '%s\n' "{\"schemaVersion\":1,\"tag\":\"$source_tag\",\"commit\":\"$source_commit\",\"patchSha256\":\"$patch_sha256\",\"sha256\":\"$source_sha256\"}" >"$temporary_provenance"
chmod 0600 "$temporary_provenance"
mv -f "$temporary_provenance" "$output_dir/source-provenance.json"
if [[ "$target_dir" == "$canonical_target" && "$evidence_ready" == true ]]; then
    node "$evidence_tool" record "$repository_dir" "$work_dir/artifacts-before.json" "$source_sha256" "${cargo_reports[@]}" ||
        echo "Current CLI artifact evidence unavailable; maintainer cleanup will skip this cache." >&2
fi
echo "Structured user decision Codex CLI built from $source_tag ($source_commit): $output_dir/codex" >&2
echo "Operator-bound candidate SHA-256: $source_sha256" >&2
