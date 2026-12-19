#!/usr/bin/env bash
set -Eeuo pipefail

expected_upstream_version="codex-cli 0.179.0-alpha.5.1"

check_upstream_cli_version() {
    local cli="$1"
    local actual_version
    if [ ! -f "$cli" ] || [ -L "$cli" ] || [ ! -x "$cli" ]; then
        printf '%s\n' 'Official bundled Codex CLI must be a regular executable.' >&2
        return 1
    fi
    if ! actual_version="$("$cli" --version)"; then
        printf 'Could not identify official bundled Codex CLI; expected %s\n' "$expected_upstream_version" >&2
        return 1
    fi
    if [ "$actual_version" != "$expected_upstream_version" ]; then
        printf 'Official bundled Codex CLI version mismatch; expected %s, found %s\n' \
            "$expected_upstream_version" "$actual_version" >&2
        return 1
    fi
}

if [ "${1:-}" = "--check-upstream" ]; then
    if [ "$#" -ne 2 ]; then
        printf 'Usage: %s --check-upstream BUNDLED_CODEX\n' "$0" >&2
        exit 2
    fi
    check_upstream_cli_version "$2"
    exit
fi

feature_dir="$SCRIPT_DIR/linux-features/structured-user-decisions"
source_binary="${CODEX_STRUCTURED_USER_DECISIONS_SOURCE:-$feature_dir/target/release/codex}"
source_provenance="${CODEX_STRUCTURED_USER_DECISIONS_PROVENANCE:-$(dirname -- "$source_binary")/source-provenance.json}"
expected_sha256="${CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256:-}"
target_binary="$INSTALL_DIR/resources/codex"
state_dir="$INSTALL_DIR/.codex-linux/features/structured-user-decisions"
backup_binary="$state_dir/codex.upstream"
upstream_provenance="$state_dir/upstream-provenance.json"
expected_candidate_version="codex-cli 0.179.0-alpha.5.1"
temporary="$INSTALL_DIR/resources/.codex.structured-user-decisions.tmp.$$"
temporary_provenance="$state_dir/.source-provenance.json.tmp.$$"
temporary_upstream_provenance="$state_dir/.upstream-provenance.json.tmp.$$"

cleanup() {
    rm -f -- "$temporary" "$temporary_provenance" "$temporary_upstream_provenance"
}
trap cleanup EXIT

if [ ! -x "$source_binary" ] || [ ! -f "$source_binary" ] || [ -L "$source_binary" ]; then
    echo "Structured user decisions require a prebuilt source-pinned CLI: $source_binary" >&2
    echo "Run linux-features/structured-user-decisions/build-source.sh first, or set CODEX_STRUCTURED_USER_DECISIONS_SOURCE." >&2
    exit 1
fi
if [ ! -f "$source_provenance" ] || [ -L "$source_provenance" ]; then
    echo "Structured user decision source provenance is missing or unsafe: $source_provenance" >&2
    exit 1
fi
if [ -z "$expected_sha256" ] || [[ ! "$expected_sha256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Structured user decisions require an independently recorded candidate SHA-256." >&2
    echo "Set CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256 to the exact digest emitted by build-source.sh." >&2
    exit 1
fi
[ -x "$target_binary" ] || {
    echo "Official bundled Codex CLI is missing: $target_binary" >&2
    exit 1
}
# Either policy may stage the same composed candidate again. An existing backup
# admits only the exact candidate already paired with that latest upstream CLI.
verify_upstream_backup() {
    [ -f "$backup_binary" ] && [ ! -L "$backup_binary" ] && [ -x "$backup_binary" ] &&
    [ -f "$upstream_provenance" ] && [ ! -L "$upstream_provenance" ] || return 1
    node - "$upstream_provenance" "$expected_upstream_version" "$(sha256sum "$backup_binary" | awk '{print $1}')" <<'NODE'
const fs = require("node:fs");
try {
  const [file, version, sha256] = process.argv.slice(2), info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 1024) process.exit(1);
  const value = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Object.keys(value).sort().join(",") !== "schemaVersion,sha256,version" ||
      value.schemaVersion !== 1 || value.version !== version || value.sha256 !== sha256) process.exit(1);
} catch { process.exit(1); }
NODE
}
if [ -e "$backup_binary" ] || [ -L "$backup_binary" ]; then
    if ! verify_upstream_backup ||
       ! check_upstream_cli_version "$backup_binary"; then
        echo "Structured user decision upstream backup is invalid: $backup_binary" >&2
        exit 1
    fi
    [ "$(sha256sum "$target_binary" | awk '{print $1}')" = "$expected_sha256" ] &&
    [ "$($target_binary --version)" = "$expected_candidate_version" ] || {
        echo "Structured user decision staged candidate is not the exact digest-bound CLI." >&2
        exit 1
    }
else
    if [ -e "$upstream_provenance" ] || [ -L "$upstream_provenance" ] ||
       [ "$(sha256sum "$target_binary" | awk '{print $1}')" = "$expected_sha256" ]; then
        echo "Structured user decision upstream backup is invalid or missing." >&2
        exit 1
    fi
    check_upstream_cli_version "$target_binary"
fi

patch_sha256="$(bash "$feature_dir/patch-digest.sh")"
node - "$source_binary" "$temporary" "$expected_sha256" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const [source, destination, expectedSha256] = process.argv.slice(2);
const noFollow = fs.constants.O_NOFOLLOW || 0;
let sourceFd;
let destinationFd;
try {
  sourceFd = fs.openSync(source, fs.constants.O_RDONLY | noFollow);
  if (!fs.fstatSync(sourceFd).isFile()) {
    throw new Error("structured user decision candidate is not a regular file");
  }
  destinationFd = fs.openSync(
    destination,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
    0o700,
  );
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const bytesRead = fs.readSync(sourceFd, buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    let written = 0;
    while (written < bytesRead) {
      written += fs.writeSync(destinationFd, buffer, written, bytesRead - written);
    }
  }
  fs.fchmodSync(destinationFd, 0o755);
  fs.fsyncSync(destinationFd);
  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error("structured user decision candidate digest mismatch");
  }
} finally {
  if (destinationFd !== undefined) fs.closeSync(destinationFd);
  if (sourceFd !== undefined) fs.closeSync(sourceFd);
}
NODE

node - "$source_provenance" "$expected_sha256" "$patch_sha256" <<'NODE'
const fs = require("node:fs");
const [file, sha256, patchSha256] = process.argv.slice(2);
const provenance = JSON.parse(fs.readFileSync(file, "utf8"));
const expected = {
  schemaVersion: 1,
  tag: "rust-v0.179.0-alpha.5.1",
  commit: "57b32ed83238b3c8fdad56b4049dc4e7534ce341",
  patchSha256,
  sha256,
};
if (JSON.stringify(provenance) !== JSON.stringify(expected)) {
  throw new Error("structured user decision source provenance mismatch");
}
NODE

[ "$($temporary --version)" = "$expected_candidate_version" ] || {
    echo "Structured user decision CLI version mismatch; expected $expected_candidate_version" >&2
    exit 1
}

mkdir -p "$state_dir"
chmod 0700 "$state_dir"
if [ ! -e "$backup_binary" ]; then
    upstream_sha256="$(sha256sum "$target_binary" | awk '{print $1}')"
    install -m 0755 "$target_binary" "$backup_binary"
    [ "$(sha256sum "$backup_binary" | awk '{print $1}')" = "$upstream_sha256" ] || exit 1
    printf '%s\n' '{"schemaVersion":1,"version":"'"$expected_upstream_version"'","sha256":"'"$upstream_sha256"'"}' >"$temporary_upstream_provenance"
    chmod 0600 "$temporary_upstream_provenance"
    mv -f "$temporary_upstream_provenance" "$upstream_provenance"
elif ! verify_upstream_backup || ! check_upstream_cli_version "$backup_binary"; then
    echo "Structured user decision upstream backup is invalid: $backup_binary" >&2
    exit 1
fi

mv -f "$temporary" "$target_binary"
[ "$(sha256sum "$target_binary" | awk '{print $1}')" = "$expected_sha256" ] || {
    echo "Installed structured user decision CLI digest changed after staging" >&2
    exit 1
}

printf '%s\n' '{"schemaVersion":1,"tag":"rust-v0.179.0-alpha.5.1","commit":"57b32ed83238b3c8fdad56b4049dc4e7534ce341","patchSha256":"'"$patch_sha256"'","sha256":"'"$expected_sha256"'"}' >"$temporary_provenance"
chmod 0600 "$temporary_provenance"
mv -f "$temporary_provenance" "$state_dir/source-provenance.json"
trap - EXIT
echo "Structured user decision Codex CLI staged with an upstream rollback copy" >&2
