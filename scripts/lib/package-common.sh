#!/bin/bash

info() {
    echo "[INFO] $*" >&2
}

warn() {
    echo "[WARN] $*" >&2
}

error() {
    echo "[ERROR] $*" >&2
    exit 1
}

ensure_file_exists() {
    local path="$1"
    local label="$2"
    [ -f "$path" ] || error "Missing $label: $path"
}

ensure_app_layout() {
    [ -d "$APP_DIR" ] || error "Missing app directory: $APP_DIR. Run ./install.sh first."
    [ -x "$APP_DIR/start.sh" ] || error "Missing launcher: $APP_DIR/start.sh"
    [ -x "$APP_DIR/ChatGPT" ] || error "Missing official ChatGPT runtime: $APP_DIR/ChatGPT. Run ./install.sh first."
    [ -f "$APP_DIR/resources/app.asar" ] || error "Missing official app.asar: $APP_DIR/resources/app.asar. Run ./install.sh first."
    [ -x "$APP_DIR/resources/codex" ] || error "Missing bundled Codex CLI: $APP_DIR/resources/codex. Run ./install.sh first."
}

upstream_linux_control_field() {
    local field_name="$1"
    local control_file="$APP_DIR/.codex-linux/upstream-package/control"
    local node_bin

    ensure_file_exists "$control_file" "official Linux package control metadata"
    node_bin="$(package_node_binary)"
    "$node_bin" - "$control_file" "$field_name" <<'NODE'
const fs = require("node:fs");
const [controlPath, fieldName] = process.argv.slice(2);
const fields = new Map();
let current = null;
for (const line of fs.readFileSync(controlPath, "utf8").split(/\r?\n/)) {
  if (/^[ \t]/.test(line) && current != null) {
    fields.set(current, `${fields.get(current)} ${line.trim()}`);
    continue;
  }
  const separator = line.indexOf(":");
  if (separator < 1) {
    current = null;
    continue;
  }
  current = line.slice(0, separator);
  fields.set(current, line.slice(separator + 1).trim());
}
process.stdout.write(fields.get(fieldName) ?? "");
NODE
}

official_payload_deb_architecture() {
    local architecture
    architecture="$(upstream_linux_control_field Architecture)"
    case "$architecture" in
        amd64|arm64) printf '%s\n' "$architecture" ;;
        *) error "Unsupported official payload architecture '${architecture:-missing}'; expected amd64 or arm64" ;;
    esac
}

assert_official_payload_architecture() {
    local host_architecture="$1"
    local payload_architecture
    payload_architecture="$(official_payload_deb_architecture)"
    [ "$payload_architecture" = "$host_architecture" ] || \
        error "Official payload architecture is '$payload_architecture', but this package builder targets '$host_architecture'"
}

sed_escape_replacement() {
    printf '%s' "$1" | sed -e 's/[\/&]/\\&/g'
}

package_with_updater_enabled() {
    case "${PACKAGE_WITH_UPDATER:-1}" in
        1|true|True|TRUE|yes|Yes|YES|on|On|ON)
            return 0
            ;;
        0|false|False|FALSE|no|No|NO|off|Off|OFF)
            return 1
            ;;
        *)
            error "PACKAGE_WITH_UPDATER must be 1 or 0"
            ;;
    esac
}

package_node_binary() {
    command -v node >/dev/null 2>&1 || error "node is required"
    command -v node
}

linux_feature_enabled() {
    local feature_id="$1"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin
    local enabled_output

    [ -f "$helper" ] || error "Missing Linux features helper: $helper"
    node_bin="$(package_node_binary)"
    if ! enabled_output="$("$node_bin" "$helper" --enabled)"; then
        error "Failed to discover enabled Linux features"
    fi
    grep -Fxq "$feature_id" <<<"$enabled_output"
}

stage_update_builder_linux_features_config() {
    local update_builder_root="$1"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local target="$update_builder_root/linux-features/features.json"
    local node_bin

    [ -f "$helper" ] || error "Missing Linux features helper: $helper"

    node_bin="$(package_node_binary)"
    "$node_bin" - "$helper" "$target" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const helperPath = path.resolve(process.argv[2]);
const targetPath = path.resolve(process.argv[3]);
const { enabledLinuxFeaturesConfig } = require(helperPath);

const config = enabledLinuxFeaturesConfig();
if (config.enabled.length === 0) {
  fs.rmSync(targetPath, { force: true });
  process.exit(0);
}

fs.mkdirSync(path.dirname(targetPath), { recursive: true });
fs.writeFileSync(targetPath, `${JSON.stringify(config, null, 2)}\n`);
NODE
}

linux_features_root_path() {
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin

    [ -f "$helper" ] || error "Missing Linux features helper: $helper"

    node_bin="$(package_node_binary)"
    "$node_bin" "$helper" --features-root
}

remove_update_builder_test_files() {
    find "$1" -mindepth 1 \
        \( -name test.js -o -name '*.test.js' -o -name '*.test.mjs' \
           -o -name '*.test-helpers.js' -o -name '*.test-helpers.mjs' \
           -o -name '*.fixture.js' -o -name '*.fixture.mjs' \
           -o -name '*-bench.js' -o -name '*-bench.mjs' -o -name fixtures \) \
        -prune -exec rm -rf -- {} +
}

stage_update_builder_linux_features_tree() {
    local update_builder_root="$1"
    local source_root
    local target="$update_builder_root/linux-features"

    source_root="$(linux_features_root_path)"
    [ -d "$source_root" ] || error "Missing Linux features root: $source_root"

    mkdir -p "$target"
    cp "$source_root/features.example.json" "$target/features.example.json"
    cp "$source_root/compatibility.json" "$target/compatibility.json"

    local feature_id relative_dir source destination feature_dirs_file
    feature_dirs_file="$(mktemp "$target/.enabled-feature-dirs.XXXXXX")"
    if ! "$(package_node_binary)" "$REPO_DIR/scripts/lib/linux-features.js" \
        --enabled-feature-dirs0 > "$feature_dirs_file"; then
        rm -f "$feature_dirs_file"
        error "Failed to discover enabled Linux features for the update-builder"
    fi
    while IFS= read -r -d '' feature_id && IFS= read -r -d '' relative_dir; do
        source="$source_root/$relative_dir"
        destination="$target/$relative_dir"
        [ -d "$source" ] || error "Missing enabled Linux feature: $feature_id ($source)"
        mkdir -p "$(dirname "$destination")"
        # These independent runtime policies share one composed source CLI.
        # Both patch inputs are required to verify its receipt on updater rebuilds.
        if [ "$feature_id" = "structured-user-decisions" ] || [ "$feature_id" = "project-codex-skills-only" ]; then
            tar -C "$source_root" --exclude='*/target' -cf - structured-user-decisions project-codex-skills-only |
                tar -C "$target" -xf -
        fi
        # Exclude Cargo caches before copying, including for local features.
        tar -C "$source_root" --exclude='*/target' -cf - "$relative_dir" |
            tar -C "$target" -xf -
        # Protect both composed policy inputs even when only one is enabled.
        if [ "$feature_id" = "structured-user-decisions" ] || [ "$feature_id" = "project-codex-skills-only" ]; then
            for policy_dir in "$target/structured-user-decisions" "$target/project-codex-skills-only"; do
                find "$policy_dir" -type d -exec chmod go-w {} +
                find "$policy_dir" -type f -perm /111 -exec chmod go-w {} +
            done
        fi
        find "$destination" -type d -exec chmod go-w {} +
        find "$destination" -type f -perm /111 -exec chmod go-w {} +
        case "$relative_dir" in
            local/*) ;;
            *) remove_update_builder_test_files "$destination" ;;
        esac
        find "$destination" -type d -name target -prune -exec rm -rf {} +
        if [ "$feature_id" = "directory-only-working-tree-watch" ]; then
            rm -rf "$destination/acceptance"
        fi
        if [ "$feature_id" = "mcp-helper-reaper" ]; then
            rm -rf \
                "$destination/reaper/src" \
                "$destination/reaper/Cargo.toml" \
                "$destination/reaper/Cargo.lock"
        fi
        if [ "$feature_id" = "pet-overlay" ]; then
            rm -rf \
                "$destination/kwin-helper/src" \
                "$destination/kwin-helper/tests" \
                "$destination/kwin-helper/Cargo.toml" \
                "$destination/kwin-helper/Cargo.lock"
        fi
    done < "$feature_dirs_file"
    rm -f "$feature_dirs_file"

    # ACP assignments consume only the shared task-list storage core; keep
    # those sources in the updater even when its native UI feature is off.
    if linux_feature_enabled acp-task-ui; then
        for relative in coordinator.js store.js store-worker.js; do
            install -D -m 0644 "$source_root/live-task-list/$relative" \
                "$target/live-task-list/$relative"
        done
    fi
}

stage_update_builder_enabled_plugin_templates() {
    local update_builder_root="$1"
    local feature_id
    local plugin_id

    while IFS= read -r feature_id; do
        case "$feature_id" in
            acp-task-ui) plugin_id="acp-client" ;;
            computer-use-linux) plugin_id="computer-use" ;;
            read-aloud-mcp) plugin_id="read-aloud" ;;
            *) continue ;;
        esac
        local source="$REPO_DIR/plugins/openai-bundled/plugins/$plugin_id"
        local target="$update_builder_root/plugins/openai-bundled/plugins/$plugin_id"
        [ -d "$source" ] || error "Missing enabled Linux feature plugin template: $source"
        mkdir -p "$(dirname "$target")"
        cp -a "$source" "$target"
        stamp_plugin_template_cache_version "$source" "$target"
    done < <("$(package_node_binary)" "$REPO_DIR/scripts/lib/linux-features.js" --enabled)
}

# The installed tree and the update-builder stage plugin templates by
# different routes, so both call the one stamper and both digest the template
# in the repository rather than their own copy -- otherwise the same plugin
# would reach a machine under two cache keys. See
# scripts/lib/stamp-plugin-cache-version.js for why the key is derived at all.
stamp_plugin_template_cache_version() {
    local source="$1"
    local template="$2"

    # Only a template that ships skills can go stale in a way an agent reads.
    [ -d "$source/skills" ] || return 0
    [ -f "$template/.codex-plugin/plugin.json" ] ||
        error "Missing plugin template manifest: $template/.codex-plugin/plugin.json"
    "$(package_node_binary)" "$REPO_DIR/scripts/lib/stamp-plugin-cache-version.js" \
        "$source" "$template/.codex-plugin/plugin.json" >/dev/null
}

run_linux_feature_package_hooks() {
    local staging_root="$1"
    local package_format="$2"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin
    local feature_id
    local hook_path
    local hooks_output
    local app_dir="$staging_root/opt/$PACKAGE_NAME"

    [ -d "$staging_root" ] || error "Missing package staging root: $staging_root"
    [ -f "$helper" ] || error "Missing Linux features helper: $helper"

    node_bin="$(package_node_binary)"
    if ! hooks_output="$("$node_bin" "$helper" --package-hooks "$package_format" "$app_dir")"; then
        error "Failed to discover Linux feature package hooks for $package_format"
    fi

    while IFS=$'\t' read -r feature_id hook_path; do
        [ -n "${feature_id:-}" ] || continue
        [ -f "$hook_path" ] || error "Missing Linux feature package hook for $feature_id: $hook_path"

        info "Running Linux feature package hook ($package_format): $feature_id"
        REPO_DIR="$REPO_DIR" \
            SCRIPT_DIR="$REPO_DIR" \
            APP_DIR="$app_dir" \
            PACKAGE_APP_DIR="$app_dir" \
            PACKAGE_NAME="$PACKAGE_NAME" \
            PACKAGE_VERSION="$PACKAGE_VERSION" \
            PACKAGE_FORMAT="$package_format" \
            PACKAGE_ROOT="$staging_root" \
            PACKAGE_STAGING_ROOT="$staging_root" \
            bash "$hook_path"
    done <<< "$hooks_output"
}

stage_linux_feature_package_resources() {
    local staging_root="$1"
    local package_format="$2"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin
    local app_dir="$staging_root/opt/$PACKAGE_NAME"

    [ -d "$staging_root" ] || error "Missing package staging root: $staging_root"
    [ -f "$helper" ] || error "Missing Linux features helper: $helper"
    node_bin="$(package_node_binary)"
    "$node_bin" "$helper" --stage-package-resources "$package_format" "$staging_root" "$app_dir"
}

linux_feature_package_dependencies() {
    local package_format="$1"
    local app_dir="$2"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin

    [ -f "$helper" ] || error "Missing Linux features helper: $helper"
    node_bin="$(package_node_binary)"
    "$node_bin" "$helper" --package-dependencies "$package_format" "$app_dir"
}

linux_feature_package_files() {
    local package_format="$1"
    local app_dir="$2"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin

    [ -f "$helper" ] || error "Missing Linux features helper: $helper"
    node_bin="$(package_node_binary)"
    "$node_bin" "$helper" --package-files "$package_format" "$app_dir"
}

linux_feature_package_dependency_suffix() {
    local package_format="$1"
    local app_dir="$2"
    local dependencies_output
    local dependency
    local suffix=""

    if ! dependencies_output="$(linux_feature_package_dependencies "$package_format" "$app_dir")"; then
        return 1
    fi
    while IFS= read -r dependency; do
        [ -n "$dependency" ] || continue
        suffix+=", $dependency"
    done <<< "$dependencies_output"
    printf '%s' "$suffix"
}

replace_literal_file_token() {
    local target="$1"
    local token="$2"
    local replacement="$3"
    local node_bin

    node_bin="$(package_node_binary)"
    "$node_bin" - "$target" "$token" "$replacement" <<'NODE'
const fs = require("node:fs");
const [target, token, replacement] = process.argv.slice(2);
const source = fs.readFileSync(target, "utf8");
if (!source.includes(token)) {
  throw new Error(`Template token not found in ${target}: ${token}`);
}
fs.writeFileSync(target, source.split(token).join(replacement));
NODE
}

render_desktop_entry() {
    local target="$1"
    local package_name
    local display_name
    local comment
    local with_updater=0
    local rendered_target="$target.tmp"

    package_name="$(sed_escape_replacement "$PACKAGE_NAME")"
    display_name="$(sed_escape_replacement "${PACKAGE_DISPLAY_NAME:-Rosterloom}")"
    comment="$(sed_escape_replacement "${PACKAGE_COMMENT:-Rosterloom for OpenAI ChatGPT on Linux}")"

    awk \
        -v package_name="$package_name" \
        -v display_name="$display_name" \
        -v comment="$comment" '
            BEGIN { in_desktop_entry = 0 }
            /^\[Desktop Entry\]$/ {
                in_desktop_entry = 1
                gsub(/codex-desktop/, package_name)
                print
                next
            }
            /^\[/ {
                in_desktop_entry = 0
            }
            {
                gsub(/codex-desktop/, package_name)
                if (in_desktop_entry && /^Name=/) {
                    print "Name=" display_name
                    next
                }
                if (in_desktop_entry && /^Comment=/) {
                    print "Comment=" comment
                    next
                }
                print
            }
        ' "$DESKTOP_TEMPLATE" > "$rendered_target"
    if package_with_updater_enabled; then with_updater=1; fi
    filter_desktop_actions "$with_updater" < "$rendered_target" > "$target"
    rm -f "$rendered_target"
    chmod 0644 "$target"
}

filter_desktop_actions() {
    "$(package_node_binary)" "$REPO_DIR/packaging/linux/render-desktop-actions.js" \
        "$APP_DIR/.codex-linux/patch-report.json" "$1"
}

resolve_package_icon_source() {
    if [ -n "${PACKAGE_ICON_SOURCE:-}" ]; then
        printf '%s\n' "$PACKAGE_ICON_SOURCE"
        return 0
    fi
    printf '%s\n' "$REPO_DIR/assets/rosterloom.png"
}

render_packaged_runtime_helper() {
    local target="$1"
    local package_name

    package_name="$(sed_escape_replacement "$PACKAGE_NAME")"
    if ! package_with_updater_enabled; then
        cat > "$target" <<SCRIPT
#!/bin/bash

codex_packaged_runtime_export_env() {
    export CHROME_DESKTOP="$package_name.desktop"
    export BAMF_DESKTOP_FILE_HINT="/usr/share/applications/$package_name.desktop"
}
SCRIPT
        chmod 0644 "$target"
        return
    fi

    sed -e "s/codex-desktop/$package_name/g" "$PACKAGED_RUNTIME_SOURCE" > "$target"
    chmod 0644 "$target"
}

render_no_updater_transition_cleanup_helper() {
    local target="$1"

    cat > "$target" <<'SCRIPT'
#!/bin/sh

SERVICE_NAME="rosterloom-update-manager.service"

codex_no_updater_foreach_user_manager() {
    if ! command -v runuser >/dev/null 2>&1 ||
        ! command -v systemctl >/dev/null 2>&1 ||
        ! command -v getent >/dev/null 2>&1; then
        return
    fi

    for runtime_dir in /run/user/*; do
        [ -d "$runtime_dir" ] || continue

        uid="$(basename "$runtime_dir")"
        case "$uid" in
            ''|*[!0-9]*|0)
                continue
                ;;
        esac

        bus="$runtime_dir/bus"
        [ -S "$bus" ] || continue

        user_name="$(getent passwd "$uid" | cut -d: -f1 || true)"
        [ -n "$user_name" ] || continue

        "$@" "$user_name" "$runtime_dir" "$bus"
    done
}

codex_no_updater_run_systemctl_user() {
    user_name="$1"
    runtime_dir="$2"
    bus="$3"
    shift 3

    runuser -u "$user_name" -- env \
        XDG_RUNTIME_DIR="$runtime_dir" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" \
        systemctl --user "$@" >/dev/null 2>&1
}

codex_no_updater_cleanup_one_user_manager() {
    user_name="$1"
    runtime_dir="$2"
    bus="$3"

    codex_no_updater_run_systemctl_user "$user_name" "$runtime_dir" "$bus" stop "$SERVICE_NAME" || true
    codex_no_updater_run_systemctl_user "$user_name" "$runtime_dir" "$bus" disable "$SERVICE_NAME" || true
    codex_no_updater_run_systemctl_user "$user_name" "$runtime_dir" "$bus" daemon-reload || true
}

codex_no_updater_cleanup_user_enablement_links() {
    if ! command -v getent >/dev/null 2>&1 || ! command -v runuser >/dev/null 2>&1; then
        return
    fi

    getent passwd | while IFS=: read -r user_name _ uid _ _ home _; do
        case "$uid" in
            ''|*[!0-9]*|0)
                continue
                ;;
        esac

        [ -n "$home" ] || continue
        [ "$home" != "/" ] || continue

        wants_dir="$home/.config/systemd/user/default.target.wants"
        service_link="$wants_dir/$SERVICE_NAME"
        [ -L "$service_link" ] || continue

        runuser -u "$user_name" -- rm -f "$service_link" >/dev/null 2>&1 || true
    done
}

codex_no_updater_cleanup_update_manager_service() {
    codex_no_updater_foreach_user_manager codex_no_updater_cleanup_one_user_manager
    codex_no_updater_cleanup_user_enablement_links
}
SCRIPT
    chmod 0644 "$target"
}

render_desktop_entry_doctor_helper() {
    local target="$1"

    cp "$REPO_DIR/packaging/linux/codex-desktop-entry-doctor.sh" "$target"
    chmod 0644 "$target"
}

write_no_updater_deb_postinst() {
    local target="$1"
    local package_name

    package_name="$(sed_escape_replacement "$PACKAGE_NAME")"
    cat > "$target" <<SCRIPT
#!/bin/sh
set -eu

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi

CLEANUP_HELPER="/opt/$package_name/.codex-linux/codex-no-updater-transition-cleanup.sh"
DESKTOP_ENTRY_DOCTOR="/opt/$package_name/.codex-linux/codex-desktop-entry-doctor.sh"
if [ -f "\$CLEANUP_HELPER" ]; then
    # shellcheck source=/opt/$package_name/.codex-linux/codex-no-updater-transition-cleanup.sh
    . "\$CLEANUP_HELPER"
    codex_no_updater_cleanup_update_manager_service || true
fi
if [ -f "\$DESKTOP_ENTRY_DOCTOR" ]; then
    # shellcheck source=/opt/$package_name/.codex-linux/codex-desktop-entry-doctor.sh
    . "\$DESKTOP_ENTRY_DOCTOR"
    codex_desktop_repair_system_package_shadow_entries $package_name || true
fi

exit 0
SCRIPT
    chmod 0755 "$target"
}

prepend_deb_apparmor_postinst() {
    local target="$1"
    local package_name="$PACKAGE_NAME"
    local rendered="$target.apparmor"

    {
        head -n 1 "$target"
        cat <<SCRIPT

# The kernel module flag may describe the host rather than this namespace.
if [ "\${1:-}" = configure ] &&
   { grep -qx Y /sys/module/apparmor/parameters/enabled 2>/dev/null ||
     { command -v aa-enabled >/dev/null 2>&1 && aa-enabled --quiet; }; }; then
    if [ -w /sys/kernel/security/apparmor/.replace ]; then
        if ! command -v apparmor_parser >/dev/null 2>&1; then
            echo "Install the apparmor package, then retry $package_name configuration." >&2
            exit 1
        fi
        if ! apparmor_parser -r -W -T "/etc/apparmor.d/$package_name"; then
            echo "Failed to load the AppArmor profile for $package_name. Resolve the parser error and retry package configuration." >&2
            exit 1
        fi
    else
        echo "$package_name: AppArmor policy is managed outside this environment. Load the profile in the managing namespace before launching if required." >&2
    fi
fi

SCRIPT
        tail -n +2 "$target"
    } > "$rendered"
    chmod 0755 "$rendered"
    mv -f "$rendered" "$target"
}

stage_deb_maintainer_scripts() {
    local root="$1"
    local package_name="$2"
    local postinst_template="$3"
    local prerm_template="$4"
    local postrm_template="$5"

    mkdir -p "$root/DEBIAN"
    sed \
        -e "s|/opt/codex-desktop|/opt/$package_name|g" \
        -e "s|codex_desktop_repair_system_package_shadow_entries codex-desktop|codex_desktop_repair_system_package_shadow_entries $package_name|g" \
        "$postinst_template" > "$root/DEBIAN/postinst"
    cp "$prerm_template" "$root/DEBIAN/prerm"
    cp "$postrm_template" "$root/DEBIAN/postrm"
    chmod 0755 "$root/DEBIAN/postinst" "$root/DEBIAN/prerm" "$root/DEBIAN/postrm"
}

write_no_updater_deb_prerm() {
    local target="$1"
    local package_name

    package_name="$(sed_escape_replacement "$PACKAGE_NAME")"
    cat > "$target" <<SCRIPT
#!/bin/sh
set -eu

CLEANUP_HELPER="/opt/$package_name/.codex-linux/codex-no-updater-transition-cleanup.sh"
if [ -f "\$CLEANUP_HELPER" ]; then
    # shellcheck source=/opt/$package_name/.codex-linux/codex-no-updater-transition-cleanup.sh
    . "\$CLEANUP_HELPER"
    codex_no_updater_cleanup_update_manager_service || true
fi

exit 0
SCRIPT
    chmod 0755 "$target"
}

write_no_updater_pacman_install_hooks() {
    local target="$1"
    local package_name

    package_name="$(sed_escape_replacement "$PACKAGE_NAME")"
    cat > "$target" <<SCRIPT
CLEANUP_HELPER="/opt/$package_name/.codex-linux/codex-no-updater-transition-cleanup.sh"
DESKTOP_ENTRY_DOCTOR="/opt/$package_name/.codex-linux/codex-desktop-entry-doctor.sh"

codex_no_updater_cleanup_if_present() {
    if [ -f "\$CLEANUP_HELPER" ]; then
        # shellcheck source=/opt/$package_name/.codex-linux/codex-no-updater-transition-cleanup.sh
        . "\$CLEANUP_HELPER"
        codex_no_updater_cleanup_update_manager_service || true
    fi
}

codex_desktop_repair_if_present() {
    if [ -f "\$DESKTOP_ENTRY_DOCTOR" ]; then
        # shellcheck source=/opt/$package_name/.codex-linux/codex-desktop-entry-doctor.sh
        . "\$DESKTOP_ENTRY_DOCTOR"
        codex_desktop_repair_system_package_shadow_entries $package_name || true
    fi
}

post_install() {
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
    fi
    codex_desktop_repair_if_present
    codex_no_updater_cleanup_if_present
}

post_upgrade() {
    post_install
}

pre_remove() {
    codex_no_updater_cleanup_if_present
}
SCRIPT
    chmod 0644 "$target"
}

write_no_updater_deb_preinst() {
    local target="$1"

    cat > "$target" <<'SCRIPT'
#!/bin/sh
set -eu

exit 0
SCRIPT
    chmod 0755 "$target"
}

write_no_updater_deb_postrm() {
    local target="$1"

    cat > "$target" <<'SCRIPT'
#!/bin/sh
set -eu

exit 0
SCRIPT
    chmod 0755 "$target"
}

updater_binary_is_stale() {
    local binary="$1"

    [ -x "$binary" ] || return 0

    local source
    for source in "$REPO_DIR/Cargo.toml" "$REPO_DIR/Cargo.lock"; do
        if [ -f "$source" ] && [ "$source" -nt "$binary" ]; then
            return 0
        fi
    done

    while IFS= read -r -d '' source; do
        if [ "$source" -nt "$binary" ]; then
            return 0
        fi
    done < <(find "$REPO_DIR/updater" -type f -print0 2>/dev/null)

    return 1
}

find_cargo_command() {
    if command -v cargo >/dev/null 2>&1; then
        command -v cargo
        return 0
    fi

    if [ -x "$HOME/.cargo/bin/cargo" ]; then
        echo "$HOME/.cargo/bin/cargo"
        return 0
    fi

    return 1
}

updater_build_output_binary() {
    local target_dir="${CARGO_TARGET_DIR:-$REPO_DIR/target}"
    case "$target_dir" in
        /*) ;;
        *) target_dir="$REPO_DIR/$target_dir" ;;
    esac
    printf '%s\n' "$target_dir/release/rosterloom-update-manager"
}

ensure_updater_binary() {
    local cargo_cmd=""
    local built_binary=""
    local deleted_suffix=" (deleted)"
    local recovered_binary=""

    if ! package_with_updater_enabled; then
        return
    fi

    if [ ! -x "$UPDATER_BINARY_SOURCE" ]; then
        case "$UPDATER_BINARY_SOURCE" in
            *"$deleted_suffix")
                recovered_binary="${UPDATER_BINARY_SOURCE%"$deleted_suffix"}"
                if [ -x "$recovered_binary" ]; then
                    UPDATER_BINARY_SOURCE="$recovered_binary"
                fi
                ;;
        esac
    fi

    if [ -x "$UPDATER_BINARY_SOURCE" ] && ! updater_binary_is_stale "$UPDATER_BINARY_SOURCE"; then
        return
    fi

    if [ "${PACKAGE_PREBUILT_ONLY:-0}" = 1 ]; then
        error "Prebuilt-only packaging requires a current executable updater; compilation is disabled: $UPDATER_BINARY_SOURCE"
    fi

    [ -f "$REPO_DIR/Cargo.toml" ] || error "Missing updater binary: $UPDATER_BINARY_SOURCE"
    cargo_cmd="$(find_cargo_command)" || error "cargo is required to build rosterloom-update-manager.
Install the Rust toolchain:
  bash scripts/install-deps.sh        # auto-installs via rustup
  # or manually: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"

    info "Building rosterloom-update-manager release binary"
    "$cargo_cmd" build --release -p codex-update-manager >&2
    built_binary="$(updater_build_output_binary)"
    if [ -x "$built_binary" ]; then
        UPDATER_BINARY_SOURCE="$built_binary"
    fi
    [ -x "$UPDATER_BINARY_SOURCE" ] || error "Failed to build updater binary: $UPDATER_BINARY_SOURCE"
}

stage_update_builder_source_info() {
    local update_builder_root="$1"
    local info_dir="$update_builder_root/.codex-linux"
    local info_file="$info_dir/source-info.json"
    local node_bin

    node_bin="$(package_node_binary)"
    "$node_bin" - "$REPO_DIR" "$info_file" "$update_builder_root" <<'NODE'
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [repoDir, rawInfoFile, rawUpdateBuilderRoot] = process.argv.slice(2);
const infoFile = path.resolve(rawInfoFile);
const updateBuilderRoot = path.resolve(rawUpdateBuilderRoot);

function git(args) {
  const result = childProcess.spawnSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) {
    return null;
  }
  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

function isoTimestamp() {
  const rawEpoch = process.env.SOURCE_DATE_EPOCH?.trim();
  if (rawEpoch) {
    const epochSeconds = Number(rawEpoch);
    if (Number.isFinite(epochSeconds) && epochSeconds >= 0) {
      return new Date(Math.trunc(epochSeconds) * 1000).toISOString();
    }
  }
  return new Date().toISOString();
}

function sanitizeGitRemoteUrl(remote) {
  if (remote == null) {
    return null;
  }
  const value = String(remote).trim();
  if (value.length === 0 || path.isAbsolute(value) || value.startsWith("./") || value.startsWith("../")) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol === "file:") {
      return null;
    }
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.username = "";
      url.password = "";
      return url.toString();
    }
  } catch {
    return value;
  }
  return value;
}

function readBoundedFile(filePath, maximumBytes, missingOk, errorCode, requiredMode) {
  let fd;
  try {
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (missingOk && error.code === "ENOENT") return null;
      throw Error(errorCode);
    }
    try {
      if (!path.isAbsolute(filePath) || fs.realpathSync(filePath) !== path.resolve(filePath)) throw Error(errorCode);
    } catch { throw Error(errorCode); }
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n ||
        before.size > BigInt(maximumBytes) ||
        (requiredMode !== undefined && (before.mode & 0o7777n) !== BigInt(requiredMode)))
      throw Error(errorCode);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    let named;
    try { named = fs.lstatSync(filePath, { bigint: true }); }
    catch { throw Error(errorCode); }
    try {
      if (fs.realpathSync(filePath) !== path.resolve(filePath)) throw Error(errorCode);
    } catch { throw Error(errorCode); }
    const fields = ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"];
    if (BigInt(offset) !== before.size || !named.isFile() ||
        fields.some(field => before[field] !== after[field] || before[field] !== named[field]))
      throw Error(errorCode);
    return bytes.subarray(0, offset);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readJsonFile(filePath) {
  const bytes = readBoundedFile(filePath, 1024 * 1024, true, "BUILD_SOURCE_INFO_UNSAFE");
  if (bytes === null) return null;
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { return null; }
  return value != null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function parseWrapperVersion(content) {
  for (const line of content.split(/\r?\n/)) {
    const match = line.trim().match(/^version\s*=\s*"([^"]+)"/);
    if (match) {
      return match[1];
    }
  }
  return null;
}

function readWrapperVersion(repoDir) {
  try {
    return parseWrapperVersion(fs.readFileSync(path.join(repoDir, "updater", "Cargo.toml"), "utf8"));
  } catch {
    return null;
  }
}

function sanitizeSourceInfo(info) {
  const remote = sanitizeGitRemoteUrl(info.remote);
  return {
    ...info,
    version: info.version ?? readWrapperVersion(repoDir),
    remote,
    commitUrl: githubCommitUrl(remote, info.commit),
    provenance: info.provenance ?? "packaged-update-builder",
    recapturedAt: isoTimestamp(),
  };
}

function githubCommitUrl(remote, commit) {
  const sha = typeof commit === "string" ? commit.trim() : "";
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return null;
  }
  const value = sanitizeGitRemoteUrl(remote);
  if (value == null) {
    return null;
  }

  let ownerAndRepo = null;
  try {
    const url = new URL(value);
    if (url.hostname.toLowerCase() !== "github.com") {
      return null;
    }
    ownerAndRepo = url.pathname.replace(/^\/+/, "");
  } catch {
    const scpMatch = value.match(/^(?:[^@]+@)?github\.com:([^/]+\/[^/]+?)(?:\.git)?$/i);
    if (scpMatch) {
      ownerAndRepo = scpMatch[1];
    }
  }

  if (ownerAndRepo == null) {
    return null;
  }
  ownerAndRepo = ownerAndRepo.replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!/^[^/\s]+\/[^/\s]+$/.test(ownerAndRepo)) {
    return null;
  }
  return `https://github.com/${ownerAndRepo}/commit/${sha}`;
}

const stagedInfo = readJsonFile(path.join(repoDir, ".codex-linux", "source-info.json"));
const commit = process.env.CODEX_LINUX_SOURCE_COMMIT?.trim() || git(["rev-parse", "HEAD"]);
const statusResult = childProcess.spawnSync("git", ["-C", repoDir, "status", "--porcelain"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
});
const status = statusResult.status === 0 ? statusResult.stdout.trim() : null;
const remote = sanitizeGitRemoteUrl(process.env.CODEX_LINUX_SOURCE_REMOTE?.trim() || git(["remote", "get-url", "origin"]));
const info = stagedInfo?.commit
  ? sanitizeSourceInfo(stagedInfo)
  : {
      commit,
      shortCommit: commit == null ? null : commit.slice(0, 12),
      version: readWrapperVersion(repoDir),
      branch: process.env.CODEX_LINUX_SOURCE_BRANCH?.trim() || git(["branch", "--show-current"]),
      remote,
      commitUrl: githubCommitUrl(remote, commit),
      describe: process.env.CODEX_LINUX_SOURCE_DESCRIBE?.trim() || git(["describe", "--always", "--dirty", "--tags"]),
      dirty: status == null ? null : status.length > 0,
      provenance: "packaged-update-builder",
      capturedAt: isoTimestamp(),
    };

function validHelperRow(row) {
  return row != null && typeof row === "object" && !Array.isArray(row) &&
    Object.keys(row).sort().join(",") === "sha256,sourceCommit" &&
    /^[a-f0-9]{40}$/.test(row.sourceCommit ?? "") &&
    /^[a-f0-9]{64}$/.test(row.sha256 ?? "");
}

function validHelperSources(rows) {
  return rows != null && typeof rows === "object" && !Array.isArray(rows) &&
    Object.keys(rows).length > 0 &&
    Object.entries(rows).every(([id, row]) => /^[a-z][a-z0-9-]*$/.test(id) && validHelperRow(row));
}

const helperSources = process.env.CODEX_NATIVE_HELPER_SOURCES;
if (helperSources !== undefined) {
  let rows;
  try { rows = JSON.parse(helperSources); }
  catch { throw Error("BUILD_HELPER_PROVENANCE_INVALID"); }
  if (!validHelperSources(rows)) throw Error("BUILD_HELPER_PROVENANCE_INVALID");
  const stagedRows = stagedInfo?.helperSources;
  if (stagedRows !== undefined) {
    if (!validHelperSources(stagedRows)) throw Error("BUILD_HELPER_PROVENANCE_INVALID");
    const envGate = rows["acp-scope-gate"], stagedGate = stagedRows["acp-scope-gate"];
    if (envGate !== undefined && stagedGate !== undefined &&
        (envGate.sha256 !== stagedGate.sha256 || envGate.sourceCommit !== stagedGate.sourceCommit))
      throw Error("BUILD_HELPER_PROVENANCE_INVALID");
    if (envGate === undefined && stagedGate !== undefined) rows["acp-scope-gate"] = stagedGate;
  }
  info.helperSources = rows;
} else if (Object.hasOwn(info, "helperSources") && !validHelperSources(info.helperSources)) {
  throw Error("BUILD_HELPER_PROVENANCE_INVALID");
}

const scopeGateTarget = path.join(
  updateBuilderRoot,
  "linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate",
);
const scopeGateBytes = readBoundedFile(
  scopeGateTarget, 64 * 1024 * 1024, true, "BUILD_HELPER_PROVENANCE_INVALID", 0o755,
);
const gateStatus = process.env.CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS;
if (gateStatus !== undefined && !["enabled", "disabled"].includes(gateStatus))
  throw Error("BUILD_HELPER_PROVENANCE_INVALID");
if (gateStatus === "disabled") {
  if (scopeGateBytes !== null) throw Error("BUILD_HELPER_PROVENANCE_INVALID");
  if (info.helperSources) {
    delete info.helperSources["acp-scope-gate"];
    if (Object.keys(info.helperSources).length === 0) delete info.helperSources;
  }
} else if (gateStatus === "enabled" && scopeGateBytes === null) {
  throw Error("BUILD_HELPER_PROVENANCE_INVALID");
}
const scopeGateRow = info.helperSources?.["acp-scope-gate"];
if (scopeGateBytes !== null) {
  if (!validHelperRow(scopeGateRow)) throw Error("BUILD_HELPER_PROVENANCE_INVALID");
  let copiedRow;
  try { copiedRow = JSON.parse(process.env.CODEX_UPDATE_BUILDER_SCOPE_GATE_RECORD ?? ""); }
  catch { throw Error("BUILD_HELPER_PROVENANCE_INVALID"); }
  if (!validHelperRow(copiedRow) || copiedRow.sha256 !== scopeGateRow.sha256 ||
      copiedRow.sourceCommit !== scopeGateRow.sourceCommit) throw Error("BUILD_HELPER_PROVENANCE_INVALID");
  if (crypto.createHash("sha256").update(scopeGateBytes).digest("hex") !== scopeGateRow.sha256)
    throw Error("BUILD_HELPER_PROVENANCE_INVALID");
} else if (scopeGateRow !== undefined) {
  throw Error("BUILD_HELPER_PROVENANCE_INVALID");
}
function writeSourceInfo() {
  const fail = () => { throw Error("BUILD_SOURCE_INFO_DESTINATION_UNSAFE"); };
  if (!path.isAbsolute(updateBuilderRoot) || path.normalize(updateBuilderRoot) !== updateBuilderRoot ||
      infoFile !== path.join(updateBuilderRoot, ".codex-linux/source-info.json")) fail();
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const identityFields = ["dev", "ino", "mode", "uid", "gid"];
  const sameIdentity = (left, right) => identityFields.every(field => left[field] === right[field]);
  let rootFd, dirFd, fileFd;
  try {
    try {
      if (fs.realpathSync(updateBuilderRoot) !== updateBuilderRoot) fail();
      rootFd = fs.openSync(updateBuilderRoot, flags);
    } catch { fail(); }
    const rootStat = fs.fstatSync(rootFd, { bigint: true });
    const rootNamed = fs.lstatSync(updateBuilderRoot, { bigint: true });
    if (!rootStat.isDirectory() || !rootNamed.isDirectory() || !sameIdentity(rootStat, rootNamed)) fail();
    const anchoredDir = `/proc/self/fd/${rootFd}/.codex-linux`;
    try { dirFd = fs.openSync(anchoredDir, flags); }
    catch (error) {
      if (error.code !== "ENOENT") fail();
      try { fs.mkdirSync(anchoredDir, { mode: 0o755 }); }
      catch (mkdirError) { if (mkdirError.code !== "EEXIST") fail(); }
      try { dirFd = fs.openSync(anchoredDir, flags); } catch { fail(); }
    }
    const dirStat = fs.fstatSync(dirFd, { bigint: true });
    const dirPath = path.join(updateBuilderRoot, ".codex-linux");
    const checkDirectories = () => {
      const rootNow = fs.lstatSync(updateBuilderRoot, { bigint: true });
      const dirNow = fs.lstatSync(dirPath, { bigint: true });
      if (!rootNow.isDirectory() || !dirNow.isDirectory() ||
          !sameIdentity(rootStat, rootNow) || !sameIdentity(dirStat, dirNow)) fail();
    };
    if (!dirStat.isDirectory()) fail();
    checkDirectories();
    const target = `/proc/self/fd/${dirFd}/source-info.json`;
    let before;
    try { before = fs.lstatSync(target, { bigint: true }); }
    catch (error) { if (error.code !== "ENOENT") fail(); }
    try {
      fileFd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW |
        fs.constants.O_NONBLOCK | (before === undefined ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0), 0o644);
    } catch { fail(); }
    const opened = fs.fstatSync(fileFd, { bigint: true });
    const named = fs.lstatSync(target, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !named.isFile() || named.nlink !== 1n ||
        !sameIdentity(opened, named) || before && (before.nlink !== 1n || !sameIdentity(before, opened))) fail();
    checkDirectories();
    const bytes = Buffer.from(`${JSON.stringify(info, null, 2)}\n`, "utf8");
    fs.ftruncateSync(fileFd, 0);
    fs.writeFileSync(fileFd, bytes);
    fs.fsyncSync(fileFd);
    const written = fs.fstatSync(fileFd, { bigint: true });
    const after = fs.lstatSync(target, { bigint: true });
    if (!sameIdentity(opened, written) || !sameIdentity(written, after) ||
        written.nlink !== 1n || after.nlink !== 1n || written.size !== BigInt(bytes.length)) fail();
    checkDirectories();
  } catch (error) {
    if (error.message === "BUILD_SOURCE_INFO_DESTINATION_UNSAFE") throw error;
    fail();
  } finally {
    if (fileFd !== undefined) fs.closeSync(fileFd);
    if (dirFd !== undefined) fs.closeSync(dirFd);
    if (rootFd !== undefined) fs.closeSync(rootFd);
  }
}
writeSourceInfo();
NODE
}

write_update_builder_manifest() {
    local update_builder_root="$1"
    local manifest="$update_builder_root/.codex-linux/update-builder-manifest.txt"
    (
        cd "$update_builder_root"
        find . -mindepth 1 -type f \
            ! -path './.codex-linux/update-builder-manifest.txt' \
            -printf '%P\n' | LC_ALL=C sort > "$manifest"
    )
}

stage_update_builder_asar_toolchain() {
    local update_builder_root="$1"
    local target="$update_builder_root/asar-toolchain"
    local retained="$REPO_DIR/asar-toolchain"
    local bundled_node="$APP_DIR/resources/cua_node/bin/node"
    local tools_dir
    tools_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    local verifier="$tools_dir/verify-managed-asar.js"

    [ -x "$bundled_node" ] || error "Managed Debian packages need the app's bundled Node: $bundled_node"
    "$bundled_node" "$verifier" node
    mkdir -p "$target"
    if [ -e "$retained" ] || [ -L "$retained" ]; then
        "$bundled_node" "$verifier" verify "$retained"
        cp -a "$retained/." "$target/"
    else
        command -v npm >/dev/null 2>&1 || error "npm is required to stage ASAR for a managed Debian package"
        cp "$tools_dir/managed-asar-package.json" "$target/package.json"
        cp "$tools_dir/managed-asar-package-lock.json" "$target/package-lock.json"
        PATH="$(dirname "$bundled_node"):$PATH" npm ci --prefix "$target" \
            --engine-strict --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund
        cat > "$target/asar" <<'ASAR'
#!/bin/sh
exec node "$(dirname "$0")/node_modules/@electron/asar/bin/asar.mjs" "$@"
ASAR
        chmod 0755 "$target/asar"
        "$bundled_node" "$verifier" record "$target"
    fi
    "$bundled_node" "$verifier" probe "$target" "$bundled_node"
}

stage_common_package_files() {
    local root="$1"
    local app_root="$root/opt/$PACKAGE_NAME"
    local polkit_policy="$REPO_DIR/packaging/linux/io.github.ashokallu.rosterloom.update.policy"

    ensure_app_layout

    if package_with_updater_enabled; then
        ensure_file_exists "$polkit_policy" "polkit policy"
    fi

    mkdir -p \
        "$root/opt" \
        "$root/usr/bin" \
        "$root/usr/share/applications" \
        "$root/usr/share/icons/hicolor/256x256/apps" \
        "$root/etc/apparmor.d"
    if package_with_updater_enabled; then
        mkdir -p \
            "$root/usr/lib/systemd/user" \
            "$root/usr/share/polkit-1/actions"
    fi

    rm -rf "$app_root"
    cp -aT "$APP_DIR" "$app_root"
    mkdir -p "$app_root/.codex-linux"
    cp "$ICON_SOURCE" "$app_root/.codex-linux/$PACKAGE_NAME.png"
    cp "$ICON_SOURCE" "$app_root/resources/icon-chatgpt.png"
    render_desktop_entry_doctor_helper "$app_root/.codex-linux/codex-desktop-entry-doctor.sh"
    render_desktop_entry "$root/usr/share/applications/$PACKAGE_NAME.desktop"
    cp "$ICON_SOURCE" "$root/usr/share/icons/hicolor/256x256/apps/$PACKAGE_NAME.png"
    render_apparmor_profile "$root/etc/apparmor.d/$PACKAGE_NAME"
    if package_with_updater_enabled; then
        cp "$UPDATER_BINARY_SOURCE" "$root/usr/bin/rosterloom-update-manager"
        chmod 0755 "$root/usr/bin/rosterloom-update-manager"
        cp "$UPDATER_SERVICE_SOURCE" "$root/usr/lib/systemd/user/rosterloom-update-manager.service"
        chmod 0644 "$root/usr/lib/systemd/user/rosterloom-update-manager.service"
        cp "$polkit_policy" "$root/usr/share/polkit-1/actions/io.github.ashokallu.rosterloom.update.policy"
        chmod 0644 "$root/usr/share/polkit-1/actions/io.github.ashokallu.rosterloom.update.policy"
    else
        render_no_updater_transition_cleanup_helper \
            "$app_root/.codex-linux/codex-no-updater-transition-cleanup.sh"
    fi
    render_packaged_runtime_helper "$app_root/.codex-linux/codex-packaged-runtime.sh"
}

render_apparmor_profile() {
    local target="$1"
    cat > "$target" <<PROFILE
abi <abi/4.0>,
include <tunables/global>

profile $PACKAGE_NAME "/opt/$PACKAGE_NAME/ChatGPT" flags=(unconfined) {
  userns,
  include if exists <local/$PACKAGE_NAME>
}
PROFILE
    chmod 0644 "$target"
}

stage_update_builder_bundle() {
    local root="$1"
    local package_format="${2:-}"
    local update_builder_root="$root/opt/$PACKAGE_NAME/update-builder"
    local relative
    unset CODEX_UPDATE_BUILDER_SCOPE_GATE_RECORD
    unset CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS

    mkdir -p \
        "$update_builder_root/scripts/lib" \
        "$update_builder_root/scripts/patches" \
        "$update_builder_root/launcher" \
        "$update_builder_root/packaging/linux" \
        "$update_builder_root/assets"

    cp "$REPO_DIR/install.sh" "$update_builder_root/install.sh"
    cp "$REPO_DIR/launcher/start.sh.template" "$update_builder_root/launcher/start.sh.template"
    mkdir -p "$update_builder_root/launcher/sigchld-guard"
    cp "$REPO_DIR/launcher/sigchld-guard/sigchld-guard.c" \
        "$update_builder_root/launcher/sigchld-guard/sigchld-guard.c"
    stage_update_builder_sigchld_guard "$update_builder_root"
    cp "$REPO_DIR/scripts/build-deb.sh" "$update_builder_root/scripts/build-deb.sh"
    cp "$REPO_DIR/scripts/build-rpm.sh" "$update_builder_root/scripts/build-rpm.sh"
    cp "$REPO_DIR/scripts/build-pacman.sh" "$update_builder_root/scripts/build-pacman.sh"
    cp "$REPO_DIR/scripts/patch-linux-window-ui.js" "$update_builder_root/scripts/patch-linux-window-ui.js"
    cp -a "$REPO_DIR/scripts/patches/." "$update_builder_root/scripts/patches/"
    remove_update_builder_test_files "$update_builder_root/scripts/patches"

    for relative in \
        asar-patch.sh \
        build-info.js \
        build-info.sh \
        candidate-install.sh \
        candidate-promotion.py \
        install-helpers.sh \
        linux-features.js \
        gentoo-dependencies.js \
        linux-features.sh \
        linux-target-context.js \
        managed-asar-package.json \
        managed-asar-package-lock.json \
        package-common.sh \
        patch-report.js \
        patch-validation.js \
        process-detection.sh \
        sigchld-guard.sh \
        stamp-plugin-cache-version.js \
        stage-global-shortcuts.sh \
        upstream-linux-package.js \
        verify-rosterloom-deb.js \
        upstream-linux-package.sh \
        verify-managed-asar.js; do
        cp "$REPO_DIR/scripts/lib/$relative" "$update_builder_root/scripts/lib/$relative"
    done

    cp -a "$REPO_DIR/packaging/linux/." "$update_builder_root/packaging/linux/"
    cp "$REPO_DIR/assets/codex.png" "$update_builder_root/assets/codex.png"
    cp "$REPO_DIR/assets/rosterloom.png" "$update_builder_root/assets/rosterloom.png"
    cp "$REPO_DIR/assets/openai-codex-linux-repository-key.gpg.base64" \
        "$update_builder_root/assets/openai-codex-linux-repository-key.gpg.base64"

    stage_update_builder_linux_features_tree "$update_builder_root"
    stage_update_builder_desktop_provider_helpers "$update_builder_root"
    stage_update_builder_acp_core_closure "$update_builder_root"
    stage_update_builder_enabled_plugin_templates "$update_builder_root"
    stage_update_builder_linux_features_config "$update_builder_root"
    stage_enabled_native_feature_artifacts "$update_builder_root"
    stage_update_builder_source_info "$update_builder_root"
    if [ "$package_format" = deb ]; then
        stage_update_builder_asar_toolchain "$update_builder_root"
    fi
    write_update_builder_manifest "$update_builder_root"
}

stage_update_builder_desktop_provider_helpers() {
    local update_builder_root="$1"
    linux_feature_enabled desktop-custom-providers || return 0
    install -D -m 0644 "$REPO_DIR/scripts/acp/muse-credential.mjs" \
        "$update_builder_root/scripts/acp/muse-credential.mjs"
}

stage_update_builder_acp_core_closure() {
    local update_builder_root="$1"
    local manifest="$REPO_DIR/linux-features/acp-task-ui/acp-core-files.txt"
    local source_root="$REPO_DIR/scripts/acp"
    local staged_root="$APP_DIR/.codex-linux/features/acp-task-ui/acp"
    local target_root="$update_builder_root/scripts/acp"
    local relative

    linux_feature_enabled acp-task-ui || return 0
    [ -f "$manifest" ] && [ ! -L "$manifest" ] || error "ACP core closure manifest is missing or unsafe"
    while IFS= read -r relative || [ -n "$relative" ]; do
        [ -n "$relative" ] || continue
        if [[ ! "$relative" =~ ^[A-Za-z0-9._/-]+$ ]] || [[ "/$relative/" == *"/../"* ]] || [[ "/$relative/" == *"/./"* ]] || [[ "$relative" == /* ]]; then
            error "ACP core closure contains an unsafe path"
        fi
        [ -f "$source_root/$relative" ] && [ ! -L "$source_root/$relative" ] || \
            error "ACP core closure source is missing or unsafe: $relative"
        [ -f "$staged_root/$relative" ] && [ ! -L "$staged_root/$relative" ] || \
            error "ACP core closure was not staged in the app: $relative"
        cmp -s "$source_root/$relative" "$staged_root/$relative" || \
            error "ACP core closure differs from staged app: $relative"
        local mode=0644
        # Executables: the Pi RPC launcher and the owner tool with its subcommands
        # (keep in step with linux-features/acp-task-ui/stage.sh).
        case "$relative" in
            pi-rpc-launcher.mjs|pi-host-launcher.mjs|codex-desktop-acp|codex-desktop-acp.mjs|host-doctor.mjs|harness-updates.mjs| \
            stage-adapters.mjs|installed-inventory-probe.mjs|agy-owner-connect.mjs|muse-acp-agent.mjs) mode=0755 ;;
        esac
        install -D -m "$mode" "$source_root/$relative" "$target_root/$relative"
        cmp -s "$source_root/$relative" "$target_root/$relative" || \
            error "ACP core closure differs in update-builder: $relative"
    done < "$manifest"

    # Carry the verified bundle into updater rebuilds, which may be offline and
    # do not require npm or a compiler on the installed user's machine.
    local bundle_source="$APP_DIR/.codex-linux/features/acp-task-ui/project-tools-bundle.tar"
    local bundle_target="$update_builder_root/linux-features/acp-task-ui/project-tools-bundle.tar"
    [ -f "$bundle_source" ] && [ ! -L "$bundle_source" ] || error "ACP project-tools bundle is missing or unsafe"
    install -D -m 0644 "$bundle_source" "$bundle_target"
    cmp -s "$bundle_source" "$bundle_target" || error "ACP project-tools bundle differs in update-builder"
}

# Updater rebuilds run without a compiler; ship the staged guard so
# install.sh finds it under launcher/sigchld-guard/prebuilt.
stage_update_builder_sigchld_guard() {
    local update_builder_root="$1"
    local source="$APP_DIR/.codex-linux/lib/libcodex-sigchld-guard.so"
    local target="$update_builder_root/launcher/sigchld-guard/prebuilt/libcodex-sigchld-guard.so"

    [ -f "$source" ] && [ ! -L "$source" ] || error "Missing staged SIGCHLD guard library: $source"
    install -D -m 0644 "$source" "$target"
}

stage_update_builder_native_artifact() {
    local source="$1"
    local target="$2"
    local label="$3"

    [ -x "$source" ] || error "Missing staged native feature artifact for $label: $source"
    mkdir -p "$(dirname "$target")"
    install -m 0755 "$source" "$target"
}

# Carries the staged ACP scope-gate helper and its comparison metadata into the
# update-builder. The record binds bytes and tracked inputs; it is not binary
# provenance, a signature, or an admission.
stage_update_builder_acp_scope_gate() {
    local update_builder_root="$1"
    local source="$APP_DIR/.codex-linux/features/acp-task-ui/host-scope-gate"
    local target="$update_builder_root/linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate"
    local metadata_file="$REPO_DIR/.codex-linux/source-info.json"
    local copied_record

    if ! linux_feature_enabled acp-task-ui; then
        printf '%s\n' 'ACP feature changed during helper staging' >&2
        return 1
    fi
    unset CODEX_UPDATE_BUILDER_SCOPE_GATE_RECORD
    if ! copied_record="$("$(package_node_binary)" - "$source" "$target" "$metadata_file" "$update_builder_root" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [rawSource, rawTarget, rawMetadataFile, rawUpdateBuilderRoot] = process.argv.slice(2);
const source = path.resolve(rawSource);
const target = path.resolve(rawTarget);
const metadataFile = path.resolve(rawMetadataFile);
const updateBuilderRoot = path.resolve(rawUpdateBuilderRoot);
const helperId = "acp-scope-gate";
const maximumHelperBytes = 64 * 1024 * 1024;
const maximumMetadataBytes = 1024 * 1024;
const statFields = ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"];
const identityFields = ["dev", "ino", "mode", "uid", "gid", "nlink"];
const directoryFields = ["dev", "ino", "mode", "uid", "gid"];
const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

function fail(message) {
  throw new Error(`ACP scope-gate update-builder carry-forward: ${message}`);
}

function closeQuietly(fd) {
  if (fd === undefined) return;
  try { fs.closeSync(fd); } catch {}
}

function sameStat(left, right) {
  return statFields.every(field => left[field] === right[field]);
}

function sameIdentity(left, right) {
  return identityFields.every(field => left[field] === right[field]);
}

function sameDirectory(left, right) {
  return directoryFields.every(field => left[field] === right[field]) &&
    left.isDirectory() && right.isDirectory();
}

function readStableFile(file, label, maximumBytes, options = {}) {
  const { missingOk = false, executable = false } = options;
  let fd;
  try {
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (missingOk && error.code === "ENOENT") return null;
      fail(`missing or unsafe ${label}: ${file}`);
    }
    let resolved;
    try { resolved = fs.realpathSync(file); }
    catch { fail(`${label} disappeared while being read: ${file}`); }
    if (resolved !== path.resolve(file))
      fail(`${label} path traverses a symlink: ${file}`);
    const parent = path.dirname(file);
    const parentBefore = fs.lstatSync(parent, { bigint: true });
    if (!parentBefore.isDirectory()) fail(`${label} parent is unsafe: ${file}`);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n)
      fail(`${label} must be a single-link regular file: ${file}`);
    if (before.size < 1n || before.size > BigInt(maximumBytes))
      fail(`${label} has an invalid size: ${file}`);
    if (executable && (before.mode & 0o111n) === 0n)
      fail(`${label} must be executable: ${file}`);
    if (executable && (before.mode & 0o7777n) !== 0o555n)
      fail(`unsafe staged helper mode: ${file}`);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    let named, parentAfter, resolvedAfter;
    try {
      named = fs.lstatSync(file, { bigint: true });
      parentAfter = fs.lstatSync(parent, { bigint: true });
      resolvedAfter = fs.realpathSync(file);
    }
    catch { fail(`${label} disappeared while being read: ${file}`); }
    if (resolvedAfter !== path.resolve(file) || !sameDirectory(parentBefore, parentAfter))
      fail(`${label} path changed while being read: ${file}`);
    if (BigInt(offset) !== before.size || !named.isFile() ||
        !sameStat(before, after) || !sameStat(before, named))
      fail(`${label} changed while being read: ${file}`);
    return bytes.subarray(0, offset);
  } finally {
    closeQuietly(fd);
  }
}

function parseRow(value, label) {
  if (value == null || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "sha256,sourceCommit" ||
      !/^[a-f0-9]{64}$/.test(value.sha256 ?? "") ||
      !/^[a-f0-9]{40}$/.test(value.sourceCommit ?? ""))
    fail(`${label} must contain exactly sha256 and sourceCommit`);
  return { sha256: value.sha256, sourceCommit: value.sourceCommit };
}

function readMetadata() {
  const bytes = readStableFile(metadataFile, "source-info.json", maximumMetadataBytes, { missingOk: true });
  if (bytes === null) return null;
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { fail("source-info.json is malformed JSON"); }
  if (value == null || typeof value !== "object" || Array.isArray(value))
    fail("source-info.json must be a JSON object");
  return value;
}

let envRow = null;
if (process.env.CODEX_NATIVE_HELPER_SOURCES !== undefined) {
  let rows;
  try { rows = JSON.parse(process.env.CODEX_NATIVE_HELPER_SOURCES); }
  catch { fail("CODEX_NATIVE_HELPER_SOURCES is malformed JSON"); }
  if (rows == null || typeof rows !== "object" || Array.isArray(rows))
    fail("CODEX_NATIVE_HELPER_SOURCES must be an object");
  if (Object.hasOwn(rows, helperId))
    envRow = parseRow(rows[helperId], `CODEX_NATIVE_HELPER_SOURCES.${helperId}`);
}

const info = readMetadata();
let infoRow = null;
if (info !== null && Object.hasOwn(info, "helperSources")) {
  if (info.helperSources == null || typeof info.helperSources !== "object" ||
      Array.isArray(info.helperSources))
    fail("source-info.json.helperSources must be an object");
  if (Object.hasOwn(info.helperSources, helperId))
    infoRow = parseRow(info.helperSources[helperId], `source-info.json.helperSources.${helperId}`);
}
if (envRow !== null && infoRow !== null &&
    (envRow.sha256 !== infoRow.sha256 || envRow.sourceCommit !== infoRow.sourceCommit))
  fail(`conflicting metadata for ${helperId}`);
const expected = envRow ?? infoRow;
if (expected === null)
  fail(`missing expected sha256 and sourceCommit metadata for ${helperId}`);

const helperBytes = readStableFile(source, "staged helper", maximumHelperBytes, { executable: true });
if (crypto.createHash("sha256").update(helperBytes).digest("hex") !== expected.sha256)
  fail(`staged helper SHA-256 does not match recorded metadata: ${source}`);

const relativeTarget = path.relative(updateBuilderRoot, target);
if (relativeTarget === "" || relativeTarget === ".." ||
    relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget))
  fail(`destination is outside the update-builder: ${target}`);
const targetParts = relativeTarget.split(path.sep);
if (targetParts.some(part => part === "" || part === "." || part === ".." || part.includes("\0")))
  fail(`destination path contains an unsafe component: ${target}`);
const targetName = targetParts.pop();

function anchoredPath(directoryFd, name) {
  if (name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    fail(`destination path contains an unsafe component: ${name}`);
  return path.join("/proc/self/fd", String(directoryFd), name);
}

function openDirectory(originalPath, label) {
  let fd;
  try {
    fd = fs.openSync(originalPath, directoryFlags);
  } catch {
    fail(`${label} must be a real directory: ${originalPath}`);
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    let named;
    try { named = fs.lstatSync(originalPath, { bigint: true }); }
    catch { fail(`${label} changed while opening: ${originalPath}`); }
    if (!sameDirectory(opened, named))
      fail(`${label} changed while opening: ${originalPath}`);
    return { fd, originalPath };
  } catch (error) {
    closeQuietly(fd);
    throw error;
  }
}

function openChildDirectory(parent, name, label) {
  const originalPath = path.join(parent.originalPath, name);
  const anchored = anchoredPath(parent.fd, name);
  let existing;
  try { existing = fs.lstatSync(originalPath, { bigint: true }); }
  catch (error) {
    if (error.code !== "ENOENT") fail(`${label} cannot be inspected: ${originalPath}`);
  }
  if (existing?.isSymbolicLink()) fail(`destination path contains a symlink: ${originalPath}`);
  if (existing !== undefined && !existing.isDirectory())
    fail(`${label} is not a directory: ${originalPath}`);
  let fd;
  try {
    fd = fs.openSync(anchored, directoryFlags);
  } catch (error) {
    if (error.code !== "ENOENT") fail(`${label} is not a real directory: ${originalPath}`);
    try { fs.mkdirSync(anchored, { mode: 0o755 }); }
    catch (mkdirError) {
      if (mkdirError.code !== "EEXIST") fail(`${label} cannot be created: ${originalPath}`);
    }
    try { fd = fs.openSync(anchored, directoryFlags); }
    catch { fail(`${label} is not a real directory: ${originalPath}`); }
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    let named;
    try { named = fs.lstatSync(originalPath, { bigint: true }); }
    catch { fail(`${label} changed while opening: ${originalPath}`); }
    if (!sameDirectory(opened, named))
      fail(`${label} changed while opening: ${originalPath}`);
    return { fd, originalPath };
  } catch (error) {
    closeQuietly(fd);
    throw error;
  }
}

function assertDirectoryChain(chain) {
  for (const entry of chain) {
    const named = fs.lstatSync(entry.originalPath, { bigint: true });
    const opened = fs.fstatSync(entry.fd, { bigint: true });
    if (!sameDirectory(opened, named))
      fail(`destination parent changed: ${entry.originalPath}`);
  }
}

let resolvedRoot;
try { resolvedRoot = fs.realpathSync(updateBuilderRoot); }
catch { fail(`update-builder root must be a real directory: ${updateBuilderRoot}`); }
if (resolvedRoot !== updateBuilderRoot)
  fail(`update-builder root path traverses a symlink: ${updateBuilderRoot}`);

const directoryChain = [];
try {
  let parent = openDirectory(updateBuilderRoot, "update-builder root");
  directoryChain.push(parent);
  for (const part of targetParts) {
    parent = openChildDirectory(parent, part, "destination parent");
    directoryChain.push(parent);
  }
  assertDirectoryChain(directoryChain);

  const anchoredTarget = anchoredPath(parent.fd, targetName);
  let existing;
  try { existing = fs.lstatSync(anchoredTarget, { bigint: true }); }
  catch (error) {
    if (error.code !== "ENOENT") fail(`destination cannot be inspected: ${target}`);
  }
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) fail(`destination path contains a symlink: ${target}`);
    fail(`destination already exists: ${target}`);
  }

  let targetFd;
  let targetCreated = false;
  try {
    try {
      targetFd = fs.openSync(
        anchoredTarget,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o755,
      );
    } catch (error) {
      if (error.code === "EEXIST") fail(`destination already exists: ${target}`);
      fail(`destination cannot be created exclusively: ${target}`);
    }
    targetCreated = true;
    fs.fchmodSync(targetFd, 0o755);
    const opened = fs.fstatSync(targetFd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || (opened.mode & 0o7777n) !== 0o755n)
      fail(`copied helper is not a single-link 0755 regular file: ${target}`);
    fs.writeFileSync(targetFd, helperBytes);
    fs.fsyncSync(targetFd);
    const written = fs.fstatSync(targetFd, { bigint: true });
    if (!sameIdentity(opened, written) || written.size !== BigInt(helperBytes.length))
      fail(`copied helper changed while being written: ${target}`);
    closeQuietly(targetFd);
    targetFd = undefined;
    assertDirectoryChain(directoryChain);

    let readbackFd;
    try {
      readbackFd = fs.openSync(
        anchoredTarget,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      const beforeRead = fs.fstatSync(readbackFd, { bigint: true });
      if (!beforeRead.isFile() || beforeRead.nlink !== 1n ||
          (beforeRead.mode & 0o7777n) !== 0o755n ||
          beforeRead.size < 1n || beforeRead.size > BigInt(maximumHelperBytes) ||
          beforeRead.size !== BigInt(helperBytes.length))
        fail(`copied helper is not a single-link 0755 regular file: ${target}`);
      const copied = Buffer.alloc(Number(beforeRead.size) + 1);
      let offset = 0;
      while (offset < copied.length) {
        const count = fs.readSync(readbackFd, copied, offset, copied.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      const afterRead = fs.fstatSync(readbackFd, { bigint: true });
      let named;
      try { named = fs.lstatSync(anchoredTarget, { bigint: true }); }
      catch { fail(`copied helper disappeared while being read back: ${target}`); }
      if (BigInt(offset) !== beforeRead.size || !named.isFile() ||
          !sameStat(beforeRead, afterRead) || !sameStat(beforeRead, named))
        fail(`copied helper changed while being read back: ${target}`);
      if (crypto.createHash("sha256").update(copied.subarray(0, offset)).digest("hex") !== expected.sha256)
        fail(`copied helper SHA-256 does not match recorded metadata: ${target}`);
      assertDirectoryChain(directoryChain);
    } finally {
      closeQuietly(readbackFd);
    }
  } catch (error) {
    if (targetFd !== undefined) {
      closeQuietly(targetFd);
      targetFd = undefined;
    }
    if (targetCreated) {
      // Node has no atomic compare-and-unlink primitive. Never unlink the
      // caller-supplied pathname here: a replacement at that name may belong
      // to another actor. Leave the candidate for inspection instead.
      error.carryForward = {
        state: "unconfirmed",
        path: target,
        reason: "post-creation cleanup is intentionally not attempted",
      };
    }
    throw error;
  } finally {
    if (targetFd !== undefined) closeQuietly(targetFd);
  }
} finally {
  for (let index = directoryChain.length - 1; index >= 0; index -= 1)
    closeQuietly(directoryChain[index].fd);
}
process.stdout.write(JSON.stringify(expected));
NODE
    )"; then
        return 1
    fi
    CODEX_UPDATE_BUILDER_SCOPE_GATE_RECORD="$copied_record"
    export CODEX_UPDATE_BUILDER_SCOPE_GATE_RECORD
    CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS=enabled
    export CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS
}

stage_update_builder_structured_user_decisions_artifacts() {
    local update_builder_root="$1"
    local source_binary="$APP_DIR/resources/codex"
    local source_provenance="$APP_DIR/.codex-linux/features/structured-user-decisions/source-provenance.json"
    local target_dir="$update_builder_root/linux-features/structured-user-decisions/target/release"
    local expected_sha256="${CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256:-}"
    local provenance_sha256
    local actual_sha256

    [ -f "$source_binary" ] && [ -x "$source_binary" ] && [ ! -L "$source_binary" ] || \
        error "Missing safe staged native feature artifact for structured-user-decisions CLI: $source_binary"
    [ -f "$source_provenance" ] && [ ! -L "$source_provenance" ] || \
        error "Missing safe staged native feature provenance for structured-user-decisions: $source_provenance"
    [ -n "$expected_sha256" ] && [[ "$expected_sha256" =~ ^[0-9a-f]{64}$ ]] || \
        error "Packaging structured-user-decisions requires the independently recorded candidate SHA-256"

    provenance_sha256="$("$(package_node_binary)" - "$source_provenance" <<'NODE'
const fs = require("node:fs");
const provenance = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const sha256 = provenance?.sha256;
if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
  throw new Error("structured-user-decisions source provenance has an invalid sha256");
}
process.stdout.write(sha256);
NODE
)"
    [ "$provenance_sha256" = "$expected_sha256" ] || \
        error "Structured-user-decisions source provenance does not match the independently recorded candidate SHA-256"

    stage_update_builder_native_artifact \
        "$source_binary" \
        "$target_dir/codex" \
        "structured-user-decisions CLI"
    install -m 0600 "$source_provenance" "$target_dir/source-provenance.json"
    actual_sha256="$(sha256sum "$target_dir/codex" | awk '{print $1}')"
    [ "$actual_sha256" = "$expected_sha256" ] || \
        error "Packaged structured-user-decisions binary does not match the independently recorded candidate SHA-256"
    "$(package_node_binary)" - "$target_dir/source-provenance.json" "$expected_sha256" "$update_builder_root/linux-features" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const [receipt, sha256, root] = process.argv.slice(2);
const hash = crypto.createHash("sha256");
for (const id of ["structured-user-decisions", "project-codex-skills-only"]) {
  hash.update(fs.readFileSync(path.join(root, id, "codex-0.181.0-alpha.34.patch")));
}
const expected = {
  schemaVersion: 1,
  tag: "rust-v0.181.0-alpha.34",
  commit: "ca3330cf1adbff537f9e28969c3708981d73b88f",
  patchSha256: hash.digest("hex"),
  sha256,
};
if (JSON.stringify(JSON.parse(fs.readFileSync(receipt, "utf8"))) !== JSON.stringify(expected)) {
  throw new Error("Packaged composed CLI provenance does not match pinned source and patch inputs");
}
NODE
}

stage_enabled_native_feature_artifacts() {
    local update_builder_root="$1"
    local feature_id
    local enabled_features
    unset CODEX_UPDATE_BUILDER_SCOPE_GATE_RECORD
    unset CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS
    if ! enabled_features="$("$(package_node_binary)" "$REPO_DIR/scripts/lib/linux-features.js" --enabled)"; then
        printf '%s\n' 'update-builder feature discovery failed' >&2
        return 1
    fi
    CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS=disabled
    export CODEX_UPDATE_BUILDER_SCOPE_GATE_STATUS

    while IFS= read -r feature_id; do
        case "$feature_id" in
            live-task-list)
                [ -f "$APP_DIR/.codex-linux/features/live-task-list/task-list-peer-witness" ] && \
                    [ ! -L "$APP_DIR/.codex-linux/features/live-task-list/task-list-peer-witness" ] || \
                    error "Missing or unsafe staged task-list peer verifier"
                stage_update_builder_native_artifact \
                    "$APP_DIR/.codex-linux/features/live-task-list/task-list-peer-witness" \
                    "$update_builder_root/linux-features/live-task-list/prebuilt/task-list-peer-witness" \
                    "$feature_id peer verifier"
                cmp -s "$APP_DIR/.codex-linux/features/live-task-list/task-list-peer-witness" \
                    "$update_builder_root/linux-features/live-task-list/prebuilt/task-list-peer-witness" || \
                    error "Task-list peer verifier changed during updater staging"
                ;;
            acp-task-ui)
                stage_update_builder_acp_scope_gate "$update_builder_root" || return 1
                [ -f "$APP_DIR/.codex-linux/features/acp-task-ui/agy-peercred-verify" ] && \
                    [ ! -L "$APP_DIR/.codex-linux/features/acp-task-ui/agy-peercred-verify" ] || \
                    error "Missing or unsafe staged ACP assignment peer verifier"
                stage_update_builder_native_artifact \
                    "$APP_DIR/.codex-linux/features/acp-task-ui/agy-peercred-verify" \
                    "$update_builder_root/linux-features/acp-task-ui/agy-peercred/prebuilt/agy-peercred-verify" \
                    "$feature_id assignment peer verifier"
                cmp -s "$APP_DIR/.codex-linux/features/acp-task-ui/agy-peercred-verify" \
                    "$update_builder_root/linux-features/acp-task-ui/agy-peercred/prebuilt/agy-peercred-verify" || \
                    error "ACP assignment peer verifier changed during updater staging"
                # The pidfd helper is optional: an installation from before it
                # existed still updates, and the rebuild compiles the helper
                # from its tracked source. When the installed app has one, the
                # bytes are carried so the rebuild needs no compiler.
                pidfd_helper="$APP_DIR/.codex-linux/features/acp-task-ui/acp-pidfd-signal"
                if [ -e "$pidfd_helper" ] || [ -L "$pidfd_helper" ]; then
                    [ -f "$pidfd_helper" ] && [ ! -L "$pidfd_helper" ] || \
                        error "Missing or unsafe staged ACP pidfd helper"
                    stage_update_builder_native_artifact \
                        "$pidfd_helper" \
                        "$update_builder_root/linux-features/acp-task-ui/acp-pidfd-signal/target/release/acp-pidfd-signal" \
                        "$feature_id pidfd helper"
                    cmp -s "$pidfd_helper" \
                        "$update_builder_root/linux-features/acp-task-ui/acp-pidfd-signal/target/release/acp-pidfd-signal" || \
                        error "ACP pidfd helper changed during updater staging"
                fi
                ;;
            computer-use-linux)
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux" \
                    "$update_builder_root/target/release/codex-computer-use-linux" \
                    "$feature_id backend"
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-cosmic" \
                    "$update_builder_root/target/release/codex-computer-use-cosmic" \
                    "$feature_id COSMIC helper"
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-indicator" \
                    "$update_builder_root/target/release/codex-computer-use-indicator" \
                    "$feature_id activity indicator"
                ;;
            global-dictation|wayland-global-shortcuts)
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/native/codex-global-dictation-linux" \
                    "$update_builder_root/global-dictation-linux/target/release/codex-global-dictation-linux" \
                    "$feature_id helper"
                ;;
            pet-overlay)
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/native/codex-pet-kwin" \
                    "$update_builder_root/linux-features/pet-overlay/kwin-helper/target/release/codex-pet-kwin" \
                    "$feature_id helper"
                ;;
            mcp-helper-reaper)
                stage_update_builder_native_artifact \
                    "$APP_DIR/.codex-linux/mcp-helper-reaper/codex-mcp-helper-reaper" \
                    "$update_builder_root/linux-features/mcp-helper-reaper/reaper/target/release/codex-mcp-helper-reaper" \
                    "$feature_id helper"
                ;;
            read-aloud-mcp)
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/plugins/openai-bundled/plugins/read-aloud/bin/codex-read-aloud-linux" \
                    "$update_builder_root/target/release/codex-read-aloud-linux" \
                    "$feature_id backend"
                # Keep MCP's actual runners separate from an independently
                # selected UI feature, including with an alternate feature root.
                local plugin_bin="$APP_DIR/resources/plugins/openai-bundled/plugins/read-aloud/bin"
                local builder_plugin_bin="$update_builder_root/plugins/openai-bundled/plugins/read-aloud/bin"
                local resource
                mkdir -p "$builder_plugin_bin"
                for resource in kokoro-stdin kokoro_stdin.py; do
                    ensure_file_exists "$plugin_bin/$resource" "Read Aloud MCP runner"
                    cp -a "$plugin_bin/$resource" "$builder_plugin_bin/$resource"
                done
                if [ -f "$plugin_bin/install-kokoro-runtime.sh" ]; then
                    cp -a "$plugin_bin/install-kokoro-runtime.sh" "$builder_plugin_bin/install-kokoro-runtime.sh"
                else
                    rm -f "$builder_plugin_bin/install-kokoro-runtime.sh"
                fi
                ;;
            chronicle-skysight)
                stage_update_builder_native_artifact \
                    "$APP_DIR/resources/native/codex-record-replay-linux" \
                    "$update_builder_root/target/release/codex-record-replay-linux" \
                    "$feature_id backend"
                ;;
            structured-user-decisions|project-codex-skills-only)
                stage_update_builder_structured_user_decisions_artifacts "$update_builder_root"
                ;;
            *) continue ;;
        esac
    done <<< "$enabled_features"
}

stage_optional_update_builder_bundle() {
    if package_with_updater_enabled; then
        stage_update_builder_bundle "$@"
    else
        info "Skipping update-builder bundle (PACKAGE_WITH_UPDATER=0)"
    fi
}

restore_linux_feature_payload_permissions() {
    local root="$1"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local app_root="$root/opt/$PACKAGE_NAME"
    local node_bin
    local staged_files_json

    [ -d "$root" ] || error "Missing package root: $root"
    [ -d "$app_root" ] || error "Missing package app root: $app_root"
    [ -f "$helper" ] || error "Missing Linux features helper: $helper"

    node_bin="$(package_node_binary)"
    if ! staged_files_json="$("$node_bin" "$helper" --staged-files-json "$app_root")"; then
        error "Failed to read Linux feature staged file manifest"
    fi

    if ! "$node_bin" - "$app_root" "$staged_files_json" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const [appRoot, rawJson] = process.argv.slice(2);
const entries = JSON.parse(rawJson);

if (!Array.isArray(entries)) {
  throw new Error("Linux feature staged files payload must be an array");
}

function assertRelativeTarget(target) {
  if (typeof target !== "string" || target.length === 0) {
    throw new Error("Linux feature staged file target must be a relative path");
  }
  const parts = target.split(/[\\/]+/).filter(Boolean);
  if (path.isAbsolute(target) || parts.includes("..")) {
    throw new Error(`Unsafe Linux feature staged file target: ${target}`);
  }
  const resolved = path.resolve(appRoot, ...parts);
  const relative = path.relative(appRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Unsafe Linux feature staged file target: ${target}`);
  }
  return resolved;
}

function restoreMode(target, mode) {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    throw new Error(`Linux feature staged artifact must not be a symbolic link: ${target}`);
  }
  // Resource modes describe files; readable directories also need traversal.
  const directoryMode = mode |
    ((mode & 0o400) ? 0o100 : 0) |
    ((mode & 0o040) ? 0o010 : 0) |
    ((mode & 0o004) ? 0o001 : 0);
  fs.chmodSync(target, stat.isDirectory() ? directoryMode : mode);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      restoreMode(path.join(target, name), mode);
    }
  }
}

for (const entry of entries) {
  if (entry == null || typeof entry !== "object") {
    throw new Error("Linux feature staged file entry must be an object");
  }
  if (typeof entry.mode !== "string" || !/^[0-7]{3,4}$/.test(entry.mode)) {
    throw new Error(`Invalid Linux feature staged file mode for ${entry.target}: ${entry.mode}`);
  }
  const target = assertRelativeTarget(entry.target);
  if (!fs.existsSync(target)) {
    throw new Error(`Linux feature staged file is missing from package payload: ${entry.target}`);
  }
  restoreMode(target, Number.parseInt(entry.mode, 8));
}
NODE
    then
        error "Failed to restore Linux feature staged file permissions"
    fi
}

restore_linux_feature_package_resource_permissions() {
    local root="$1"
    local package_format="$2"
    local helper="$REPO_DIR/scripts/lib/linux-features.js"
    local node_bin
    local app_dir="$root/opt/$PACKAGE_NAME"

    [ -d "$root" ] || error "Missing package root: $root"
    [ -f "$helper" ] || error "Missing Linux features helper: $helper"

    node_bin="$(package_node_binary)"
    if ! "$node_bin" "$helper" \
        --restore-package-resource-permissions "$package_format" "$root" "$app_dir"; then
        error "Failed to restore Linux feature package resource permissions"
    fi
}

normalize_package_payload_permissions() {
    local root="$1"

    [ -d "$root" ] || error "Missing package root: $root"
    find "$root" -type d -exec chmod 0755 {} +
    find "$root" -type f \( -perm /u=x -o -perm /g=x -o -perm /o=x \) -exec chmod 0755 {} +
    find "$root" -type f ! \( -perm /u=x -o -perm /g=x -o -perm /o=x \) -exec chmod 0644 {} +
}

write_launcher_stub() {
    local root="$1"

    cat > "$root/usr/bin/$PACKAGE_NAME" <<SCRIPT
#!/usr/bin/env bash
exec /opt/$PACKAGE_NAME/start.sh "\$@"
SCRIPT
    chmod 0755 "$root/usr/bin/$PACKAGE_NAME"
}
