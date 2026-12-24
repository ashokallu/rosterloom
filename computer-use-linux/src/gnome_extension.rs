use crate::diagnostics::hydrate_session_bus_env;
use crate::identity;
use crate::windowing::backends::gnome::{extension_activity_state, list_extension_windows};
use crate::windows::{window_permission_hint, WindowInfo};
use schemars::JsonSchema;
use serde::Serialize;
use std::{
    collections::HashMap,
    env,
    ffi::OsString,
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

pub const UUID: &str = identity::GNOME_EXTENSION_UUID;
pub const EXTENSION_CONTRACT_VERSION: &str = "computer-use-gnome-alpha118-resume-shortcut-v2";
/// Earlier authenticated policies remain usable for the lease purposes and
/// native decisions they support while the new generation is staged.
pub const COMPATIBLE_EXTENSION_CONTRACT_VERSIONS: &[&str] = &[
    EXTENSION_CONTRACT_VERSION,
    "computer-use-gnome-alpha118-resume-shortcut-v1",
    "computer-use-gnome-alpha106-recovery-v1",
    "computer-use-gnome-alpha105-bulk-text-v1",
    "computer-use-gnome-alpha104-pause-v2",
];

pub fn extension_contract_compatible(observed: &str) -> bool {
    COMPATIBLE_EXTENSION_CONTRACT_VERSIONS.contains(&observed)
}

fn extension_contract_current(observed: &str) -> bool {
    observed == EXTENSION_CONTRACT_VERSION
}
const METADATA_JSON: &str = include_str!("../gnome-shell-extension/metadata.json");
const EXTENSION_JS: &str = include_str!("../gnome-shell-extension/extension.js");
const ACTIVITY_POLICY_MJS: &str = include_str!("../gnome-shell-extension/activity-policy.mjs");
const PAUSE_STORE_MJS: &str = include_str!("../gnome-shell-extension/pause-store.mjs");
const SYSTEM_EXTENSIONS_DIR: &str = "/usr/share/gnome-shell/extensions";
/// metadata.json fields whose values GNOME Shell only displays. The Shell
/// reads metadata.json when it loads an extension and imports extension.js
/// once per session. It requires name and description to be strings and acts
/// on uuid, shell-version, session-modes and version. The Extension base
/// class reads uuid and gettext-domain, and name only as the getLogger
/// prefix, which extension.js does not use. A change to these fields alone
/// needs no reload.
pub(crate) const DISPLAY_ONLY_METADATA: &[&str] =
    &["name", "description", "url", "version-name", "donations"];

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct WindowTargetingSetupReport {
    pub extension_dir: String,
    pub wrote_files: bool,
    pub enable_command: SetupCommandReport,
    pub windows: Vec<WindowInfo>,
    pub windows_error: Option<String>,
    pub permissions_hint: Option<String>,
    pub requires_shell_reload: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct SetupCommandReport {
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrelaunchSyncReport {
    pub ok: bool,
    pub status: String,
    pub changed_files: bool,
    pub requires_shell_reload: bool,
    pub expected_contract: String,
    pub observed_contract: Option<String>,
}

pub async fn prelaunch_sync_report() -> PrelaunchSyncReport {
    hydrate_session_bus_env();
    let extension_dir = match selected_extension_dir() {
        Ok(path) => path,
        Err(status) => return quarantined_report(status, false, None),
    };
    let changed_files = extension_files_changed(&extension_dir);
    let _maintenance = match crate::ui_lease::try_acquire_maintenance_guard() {
        Ok(Some(guard)) => guard,
        Ok(None) => return quarantined_report("maintenance_busy", changed_files, None),
        Err(_) => return quarantined_report("maintenance_lock_failed", changed_files, None),
    };
    let enabled = gnome_extension_enabled();
    let before = extension_activity_state().await.ok();
    let busy = before.as_ref().is_some_and(|state| {
        state.active_lease_id.is_some() || state.takeover_latched || state.pause_id.is_some()
    });
    let loaded_current = before
        .as_ref()
        .is_some_and(|state| extension_contract_current(&state.extension_contract_version))
        && loaded_extension_path().await.as_deref() == Some(extension_dir.as_path());
    match prelaunch_gate(
        enabled,
        before.is_some(),
        busy,
        changed_files,
        loaded_current,
    ) {
        "activity_state_unavailable" => {
            return quarantined_report("activity_state_unavailable", changed_files, None);
        }
        "lease_or_pause_active" => {
            // A paused Shell must retain its latch and notification. Staging
            // files does not reload its already imported ES modules, and lets
            // the next login load the new policy instead of requiring another
            // app launch/logout cycle. Never replace files during a live lease.
            if can_stage_paused_generation(
                changed_files,
                before
                    .as_ref()
                    .is_some_and(|state| state.active_lease_id.is_some()),
            ) {
                let report = stage_paused_generation(
                    &extension_dir,
                    before.map(|state| state.extension_contract_version),
                );
                let _ = write_quarantine(&report);
                return report;
            }
            return quarantined_report(
                "lease_or_pause_active",
                changed_files,
                before.map(|state| state.extension_contract_version),
            );
        }
        "already_current" => {
            clear_quarantine();
            return PrelaunchSyncReport {
                ok: true,
                status: "already_current".to_string(),
                changed_files: false,
                requires_shell_reload: false,
                expected_contract: EXTENSION_CONTRACT_VERSION.to_string(),
                observed_contract: before.map(|state| state.extension_contract_version),
            };
        }
        "activate" => {}
        _ => unreachable!("closed prelaunch disposition"),
    }
    let old_session = before.as_ref().map(|state| state.session_marker.clone());
    if before.is_some() {
        let disabled = run_gnome_extensions_action("disable");
        if !disabled.ok || !wait_for_extension_owner_loss().await {
            return quarantined_report(
                "safe_disable_failed",
                changed_files,
                before.map(|state| state.extension_contract_version),
            );
        }
    }
    let write_report = match write_extension_files(&extension_dir) {
        Ok(report) if report.wrote_files => report,
        Ok(_) | Err(_) => {
            return quarantined_report("atomic_generation_failed", changed_files, None);
        }
    };
    let enabled_report = run_gnome_extensions_enable();
    if !enabled_report.ok {
        return quarantined_report("enable_failed", changed_files, None);
    }
    let after = wait_for_expected_contract(old_session.as_deref()).await;
    let Some(after) = after else {
        return quarantined_report("loaded_identity_mismatch", changed_files, None);
    };
    if loaded_extension_path().await.as_deref() != Some(extension_dir.as_path()) {
        return quarantined_report(
            "loaded_extension_path_mismatch",
            changed_files,
            Some(after.extension_contract_version),
        );
    }
    clear_quarantine();
    PrelaunchSyncReport {
        ok: true,
        status: "generation_activated".to_string(),
        changed_files: write_report.changed_files,
        requires_shell_reload: false,
        expected_contract: EXTENSION_CONTRACT_VERSION.to_string(),
        observed_contract: Some(after.extension_contract_version),
    }
}

fn can_stage_paused_generation(changed_files: bool, active_lease: bool) -> bool {
    changed_files && !active_lease
}

fn stage_paused_generation(
    extension_dir: &Path,
    observed_contract: Option<String>,
) -> PrelaunchSyncReport {
    let (status, changed_files) = match write_extension_files(extension_dir) {
        Ok(report) if report.wrote_files => (
            "generation_staged_shell_reload_required",
            report.changed_files,
        ),
        Ok(_) | Err(_) => ("atomic_generation_failed", true),
    };
    PrelaunchSyncReport {
        ok: false,
        status: status.to_string(),
        changed_files,
        requires_shell_reload: true,
        expected_contract: EXTENSION_CONTRACT_VERSION.to_string(),
        observed_contract,
    }
}

fn prelaunch_gate(
    enabled: bool,
    activity_available: bool,
    busy: bool,
    changed_files: bool,
    loaded_current: bool,
) -> &'static str {
    if enabled && !activity_available {
        "activity_state_unavailable"
    } else if busy {
        "lease_or_pause_active"
    } else if !changed_files && loaded_current {
        "already_current"
    } else {
        "activate"
    }
}

async fn wait_for_extension_owner_loss() -> bool {
    for _ in 0..20 {
        if extension_activity_state().await.is_err() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

async fn wait_for_expected_contract(
    old_session: Option<&str>,
) -> Option<crate::windowing::backends::gnome::ExtensionActivityState> {
    for _ in 0..30 {
        if let Ok(state) = extension_activity_state().await {
            let session_changed = old_session.is_none_or(|old| state.session_marker != old);
            if session_changed
                && extension_contract_current(&state.extension_contract_version)
                && state.input_monitor_scope == "pointer_and_focus_only"
                && state.active_lease_id.is_none()
                && !state.takeover_latched
                && state.pause_id.is_none()
            {
                return Some(state);
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

fn quarantined_report(
    status: &str,
    changed_files: bool,
    observed_contract: Option<String>,
) -> PrelaunchSyncReport {
    let report = PrelaunchSyncReport {
        ok: false,
        status: status.to_string(),
        changed_files,
        requires_shell_reload: true,
        expected_contract: EXTENSION_CONTRACT_VERSION.to_string(),
        observed_contract,
    };
    let _ = write_quarantine(&report);
    report
}

pub fn quarantine_reason() -> Option<String> {
    let path = quarantine_path()?;
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some("unsafe_quarantine_state".to_string()),
    };
    if !metadata.file_type().is_file()
        || metadata.file_type().is_symlink()
        || metadata.permissions().mode() & 0o077 != 0
    {
        return Some("unsafe_quarantine_state".to_string());
    }
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(_) => return Some("unsafe_quarantine_state".to_string()),
    };
    let value: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return Some("unsafe_quarantine_state".to_string()),
    };
    match value.get("status").and_then(serde_json::Value::as_str) {
        Some(status)
            if status.len() <= 64
                && status.chars().all(|character| {
                    character.is_ascii_lowercase() || character.is_ascii_digit() || character == '_'
                }) =>
        {
            Some(status.to_string())
        }
        _ => Some("unsafe_quarantine_state".to_string()),
    }
}

fn write_quarantine(report: &PrelaunchSyncReport) -> Result<(), String> {
    let path = quarantine_path().ok_or_else(|| "state directory unavailable".to_string())?;
    let parent = path
        .parent()
        .ok_or_else(|| "quarantine parent unavailable".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create quarantine directory: {error}"))?;
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("failed to secure quarantine directory: {error}"))?;
    let temporary = parent.join(format!(
        ".gnome-extension-quarantine.{}.tmp",
        std::process::id()
    ));
    let bytes = serde_json::to_vec(report).map_err(|error| error.to_string())?;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|error| format!("failed to open quarantine temp file: {error}"))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("failed to write quarantine state: {error}"))?;
    fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("failed to secure quarantine state: {error}"))?;
    fs::rename(&temporary, &path)
        .map_err(|error| format!("failed to commit quarantine state: {error}"))?;
    Ok(())
}

fn clear_quarantine() {
    if let Some(path) = quarantine_path() {
        let _ = fs::remove_file(path);
    }
}

fn quarantine_path() -> Option<PathBuf> {
    let state = env::var("CODEX_LINUX_APP_STATE_DIR")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            env::var("CODEX_LINUX_STATE_DIR")
                .ok()
                .filter(|value| !value.is_empty())
        })
        .map(PathBuf::from)
        .or_else(|| {
            env::var("XDG_STATE_HOME")
                .ok()
                .map(|value| PathBuf::from(value).join("codex-desktop"))
        })
        .or_else(|| {
            env::var("HOME")
                .ok()
                .map(|value| PathBuf::from(value).join(".local/state/codex-desktop"))
        })?;
    state
        .is_absolute()
        .then(|| state.join("computer-use/gnome-extension-quarantine.json"))
}

pub async fn setup_window_targeting_report() -> WindowTargetingSetupReport {
    let extension_dir = selected_extension_dir().unwrap_or_else(|_| extension_dir());
    let sync = prelaunch_sync_report().await;
    let enable_command = SetupCommandReport {
        ok: sync.ok,
        detail: sync.status.clone(),
    };

    let (windows, windows_error, permissions_hint) = match list_extension_windows().await {
        Ok(windows) => (windows, None, None),
        Err(error) => {
            let error = format!("{error:#}");
            let hint = window_permission_hint(&error);
            (Vec::new(), Some(error), hint)
        }
    };

    let requires_shell_reload = sync.requires_shell_reload || windows_error.is_some();
    let message = if sync.ok && windows_error.is_none() {
        "Codex GNOME Shell extension is active and window targeting is available.".to_string()
    } else if matches!(
        sync.status.as_str(),
        "system_extension_generation_mismatch" | "user_extension_shadows_system"
    ) {
        format!(
            "Computer Use extension setup is quarantined ({}). Reconcile the packaged system and user extension generations before reloading GNOME Shell; no extension copy was removed.",
            sync.status
        )
    } else {
        format!(
            "Computer Use extension maintenance is quarantined ({}). ChatGPT remains available; log out or reboot before retrying Computer Use.",
            sync.status
        )
    };

    WindowTargetingSetupReport {
        extension_dir: extension_dir.display().to_string(),
        wrote_files: sync.ok,
        enable_command,
        windows,
        windows_error,
        permissions_hint,
        requires_shell_reload,
        message,
    }
}

struct ExtensionWriteReport {
    wrote_files: bool,
    changed_files: bool,
}

fn extension_files_changed(extension_dir: &Path) -> bool {
    file_content_changed(
        &extension_dir.join("metadata.json"),
        &render_extension_asset(METADATA_JSON),
    ) || file_content_changed(
        &extension_dir.join("extension.js"),
        &render_extension_asset(EXTENSION_JS),
    ) || file_content_changed(
        &extension_dir.join("activity-policy.mjs"),
        &render_extension_asset(ACTIVITY_POLICY_MJS),
    ) || file_content_changed(
        &extension_dir.join("pause-store.mjs"),
        &render_extension_asset(PAUSE_STORE_MJS),
    )
}

fn write_extension_files(extension_dir: &Path) -> Result<ExtensionWriteReport, String> {
    let parent = extension_dir.parent().ok_or_else(|| {
        format!(
            "extension directory {} has no parent",
            extension_dir.display()
        )
    })?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create {}: {error}", parent.display()))?;
    let metadata_json = render_extension_asset(METADATA_JSON);
    let extension_js = render_extension_asset(EXTENSION_JS);
    let activity_policy_mjs = render_extension_asset(ACTIVITY_POLICY_MJS);
    let pause_store_mjs = render_extension_asset(PAUSE_STORE_MJS);
    let changed_files = extension_files_changed(extension_dir);

    if !changed_files {
        return Ok(ExtensionWriteReport {
            wrote_files: true,
            changed_files: false,
        });
    }
    let stage = parent.join(format!(".{UUID}.stage-{}", std::process::id()));
    let backup = parent.join(format!(".{UUID}.backup-{}", std::process::id()));
    let _ = fs::remove_dir_all(&stage);
    let _ = fs::remove_dir_all(&backup);
    fs::create_dir(&stage)
        .map_err(|error| format!("failed to create {}: {error}", stage.display()))?;
    fs::set_permissions(&stage, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("failed to secure {}: {error}", stage.display()))?;
    for (name, contents) in [
        ("metadata.json", metadata_json.as_str()),
        ("extension.js", extension_js.as_str()),
        ("activity-policy.mjs", activity_policy_mjs.as_str()),
        ("pause-store.mjs", pause_store_mjs.as_str()),
    ] {
        let path = stage.join(name);
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .map_err(|error| format!("failed to create {}: {error}", path.display()))?;
        file.write_all(contents.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("failed to write {}: {error}", path.display()))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))
            .map_err(|error| format!("failed to set mode on {}: {error}", path.display()))?;
    }
    let had_previous = extension_dir.exists();
    if had_previous {
        fs::rename(extension_dir, &backup).map_err(|error| {
            format!(
                "failed to stage existing {}: {error}",
                extension_dir.display()
            )
        })?;
    }
    if let Err(error) = fs::rename(&stage, extension_dir) {
        if had_previous {
            let _ = fs::rename(&backup, extension_dir);
        }
        let _ = fs::remove_dir_all(&stage);
        return Err(format!(
            "failed to commit extension generation {}: {error}",
            extension_dir.display()
        ));
    }
    if had_previous {
        fs::remove_dir_all(&backup)
            .map_err(|error| format!("failed to remove {}: {error}", backup.display()))?;
    }
    Ok(ExtensionWriteReport {
        wrote_files: true,
        changed_files,
    })
}

fn selected_extension_dir() -> Result<PathBuf, &'static str> {
    select_extension_dir(
        &extension_dir(),
        &Path::new(SYSTEM_EXTENSIONS_DIR).join(UUID),
    )
}

fn select_extension_dir(user_dir: &Path, system_dir: &Path) -> Result<PathBuf, &'static str> {
    if !system_dir.join("metadata.json").exists() {
        return Ok(user_dir.to_path_buf());
    }
    if extension_files_changed(system_dir) {
        return Err("system_extension_generation_mismatch");
    }
    // Never remove a shadowing generation while it may own a lease or pause.
    // System/user migration requires separate custody and reload verification.
    if user_dir.exists() {
        return Err("user_extension_shadows_system");
    }
    Ok(system_dir.to_path_buf())
}

/// The copy of the extension GNOME Shell loaded.
#[derive(Debug, PartialEq)]
struct LoadedExtension {
    path: PathBuf,
    /// The Shell found it in its user extension dir, not a system one.
    per_user: bool,
}

/// `ExtensionType.PER_USER` in GNOME Shell's `js/misc/extensionUtils.js`.
/// `GetExtensionInfo` sends numbers as doubles.
const PER_USER_EXTENSION: f64 = 2.0;

async fn loaded_extension() -> Option<LoadedExtension> {
    tokio::time::timeout(Duration::from_secs(2), async {
        let connection = zbus::Connection::session().await.ok()?;
        loaded_extension_on_connection(&connection)
            .await
            .ok()
            .flatten()
    })
    .await
    .ok()
    .flatten()
}

async fn loaded_extension_path() -> Option<PathBuf> {
    loaded_extension().await.map(|extension| extension.path)
}

#[cfg(test)]
async fn loaded_extension_path_on_connection(
    connection: &zbus::Connection,
) -> Result<Option<PathBuf>, zbus::Error> {
    Ok(loaded_extension_on_connection(connection)
        .await?
        .map(|extension| extension.path))
}

async fn loaded_extension_on_connection(
    connection: &zbus::Connection,
) -> Result<Option<LoadedExtension>, zbus::Error> {
    let proxy = zbus::Proxy::new(
        connection,
        "org.gnome.Shell",
        "/org/gnome/Shell",
        "org.gnome.Shell.Extensions",
    )
    .await?;
    let info: HashMap<String, zbus::zvariant::OwnedValue> =
        proxy.call("GetExtensionInfo", &(UUID,)).await?;
    let per_user =
        info.get("type").and_then(|value| f64::try_from(value).ok()) == Some(PER_USER_EXTENSION);
    Ok(info
        .get("path")
        .and_then(|value| <&str>::try_from(value).ok())
        .map(|path| LoadedExtension {
            path: PathBuf::from(path),
            per_user,
        }))
}

fn file_content_changed(path: &Path, expected: &str) -> bool {
    match fs::read_to_string(path) {
        Ok(current) => current != expected,
        Err(_) => true,
    }
}

fn render_extension_asset(asset: &str) -> String {
    asset
        .replace(
            identity::DEFAULT_GNOME_EXTENSION_UUID,
            identity::GNOME_EXTENSION_UUID,
        )
        .replace(identity::DEFAULT_DBUS_SERVICE, identity::DBUS_SERVICE)
        .replace(
            identity::DEFAULT_DBUS_OBJECT_PATH,
            identity::DBUS_OBJECT_PATH,
        )
        .replace(
            &caller_prefix_line(identity::DEFAULT_CALLER_EXECUTABLE_PREFIX),
            &caller_prefix_line(identity::CALLER_EXECUTABLE_PREFIX),
        )
}

/// The extension.js line that names the allowed caller executables. Only
/// this line is replaced: the prefix also appears in other text.
fn caller_prefix_line(prefix: &str) -> String {
    format!("const CALLER_EXECUTABLE_PREFIX = '{prefix}';")
}

fn run_gnome_extensions_enable() -> SetupCommandReport {
    let primary = run_gnome_extensions_action("enable");
    if primary.ok {
        return primary;
    }

    let fallback = run_gsettings_enable_fallback();
    if fallback.ok {
        SetupCommandReport {
            ok: true,
            detail: format!(
                "gnome-extensions enable failed: {}; {detail}",
                primary.detail,
                detail = fallback.detail
            ),
        }
    } else {
        SetupCommandReport {
            ok: false,
            detail: format!(
                "gnome-extensions enable failed: {}; gsettings fallback failed: {}",
                primary.detail, fallback.detail
            ),
        }
    }
}

fn run_gnome_extensions_action(action: &str) -> SetupCommandReport {
    let mut command = Command::new("gnome-extensions");
    command.args([action, UUID]);
    add_session_env(&mut command);

    match command.output() {
        Ok(output) if output.status.success() => SetupCommandReport {
            ok: true,
            detail: output_detail(
                &output.stdout,
                &output.stderr,
                &format!("gnome-extensions {action} ok"),
            ),
        },
        Ok(output) => SetupCommandReport {
            ok: false,
            detail: output_detail(
                &output.stdout,
                &output.stderr,
                &format!("gnome-extensions {action} exited with {}", output.status),
            ),
        },
        Err(error) => SetupCommandReport {
            ok: false,
            detail: format!("failed to run gnome-extensions {action}: {error}"),
        },
    }
}

fn run_gsettings_enable_fallback() -> SetupCommandReport {
    let mut get_command = Command::new("gsettings");
    get_command.args(["get", "org.gnome.shell", "enabled-extensions"]);
    add_session_env(&mut get_command);
    let current = match get_command.output() {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
        Ok(output) => {
            return SetupCommandReport {
                ok: false,
                detail: output_detail(&output.stdout, &output.stderr, "gsettings get failed"),
            }
        }
        Err(error) => {
            return SetupCommandReport {
                ok: false,
                detail: format!("failed to run gsettings get: {error}"),
            }
        }
    };

    let Some(updated) = enabled_extensions_literal(&current) else {
        return SetupCommandReport {
            ok: false,
            detail: format!("could not parse enabled-extensions value: {current}"),
        };
    };
    if updated == current {
        return SetupCommandReport {
            ok: true,
            detail: format!("{UUID} already present in org.gnome.shell enabled-extensions"),
        };
    }

    let mut set_command = Command::new("gsettings");
    set_command.args(["set", "org.gnome.shell", "enabled-extensions", &updated]);
    add_session_env(&mut set_command);
    match set_command.output() {
        Ok(output) if output.status.success() => SetupCommandReport {
            ok: true,
            detail: format!(
                "added {UUID} to org.gnome.shell enabled-extensions for the next GNOME Shell load"
            ),
        },
        Ok(output) => SetupCommandReport {
            ok: false,
            detail: output_detail(&output.stdout, &output.stderr, "gsettings set failed"),
        },
        Err(error) => SetupCommandReport {
            ok: false,
            detail: format!("failed to run gsettings set: {error}"),
        },
    }
}

fn gnome_extension_enabled() -> bool {
    let mut command = Command::new("gsettings");
    command.args(["get", "org.gnome.shell", "enabled-extensions"]);
    add_session_env(&mut command);
    let Ok(output) = command.output() else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    let current = String::from_utf8_lossy(&output.stdout);
    enabled_extensions_contains_uuid(&current)
}

fn enabled_extensions_contains_uuid(current: &str) -> bool {
    let quoted = format!("'{UUID}'");
    current.trim().contains(&quoted)
}

fn enabled_extensions_literal(current: &str) -> Option<String> {
    let trimmed = current.trim();
    if enabled_extensions_contains_uuid(trimmed) {
        return Some(trimmed.to_string());
    }

    let quoted = format!("'{UUID}'");

    let list = if trimmed == "@as []" { "[]" } else { trimmed };
    if list == "[]" {
        return Some(format!("[{quoted}]"));
    }

    let prefix = list.strip_suffix(']')?;
    Some(format!("{prefix}, {quoted}]"))
}

fn add_session_env(command: &mut Command) {
    if let Some(address) = env::var("DBUS_SESSION_BUS_ADDRESS")
        .ok()
        .filter(|value| !value.trim().is_empty())
    {
        command.env("DBUS_SESSION_BUS_ADDRESS", address);
    }
    if let Some(runtime) = env::var("XDG_RUNTIME_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
    {
        command.env("XDG_RUNTIME_DIR", runtime);
    }
}

fn output_detail(stdout: &[u8], stderr: &[u8], fallback: &str) -> String {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(stdout).trim().to_string();
    if !stdout.is_empty() {
        return stdout;
    }
    fallback.to_string()
}

/// The user copy GNOME Shell loads: `extensions/UUID` under
/// `g_get_user_data_dir()/gnome-shell`.
fn extension_dir() -> PathBuf {
    user_extension_dir(env::var_os("XDG_DATA_HOME"), env::var_os("HOME"))
}

/// GLib's user data dir is `XDG_DATA_HOME` when it is set and not empty,
/// else `HOME/.local/share`.
fn user_extension_dir(data_home: Option<OsString>, home: Option<OsString>) -> PathBuf {
    data_home
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(home.unwrap_or_else(|| ".".into())).join(".local/share"))
        .join("gnome-shell/extensions")
        .join(UUID)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enabled_extensions_literal_adds_uuid_to_existing_list() {
        assert_eq!(
            enabled_extensions_literal("['ubuntu-dock@ubuntu.com']").unwrap(),
            format!("['ubuntu-dock@ubuntu.com', '{UUID}']")
        );
    }

    #[test]
    fn enabled_extensions_literal_handles_empty_typed_array() {
        assert_eq!(
            enabled_extensions_literal("@as []").unwrap(),
            format!("['{UUID}']")
        );
    }

    #[test]
    fn enabled_extensions_literal_is_idempotent() {
        let value = format!("['{UUID}']");

        assert_eq!(enabled_extensions_literal(&value).unwrap(), value);
    }

    #[test]
    fn enabled_extensions_contains_uuid_matches_quoted_entry() {
        assert!(enabled_extensions_contains_uuid(&format!(
            "['other@example.com', '{UUID}']"
        )));
        assert!(!enabled_extensions_contains_uuid(&format!(
            "['{UUID}.suffix']"
        )));
    }

    #[test]
    fn write_extension_files_reports_changed_assets() {
        let extension_dir =
            env::temp_dir().join(format!("codex-gnome-extension-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&extension_dir);

        let first = write_extension_files(&extension_dir).unwrap();
        assert!(first.wrote_files);
        assert!(first.changed_files);
        assert_eq!(
            fs::read_to_string(extension_dir.join("activity-policy.mjs")).unwrap(),
            render_extension_asset(ACTIVITY_POLICY_MJS)
        );
        assert_eq!(
            fs::read_to_string(extension_dir.join("pause-store.mjs")).unwrap(),
            render_extension_asset(PAUSE_STORE_MJS)
        );

        let second = write_extension_files(&extension_dir).unwrap();
        assert!(second.wrote_files);
        assert!(!second.changed_files);

        fs::write(extension_dir.join("extension.js"), "// stale extension").unwrap();
        let third = write_extension_files(&extension_dir).unwrap();
        assert!(third.wrote_files);
        assert!(third.changed_files);

        let _ = fs::remove_dir_all(&extension_dir);
    }

    #[test]
    fn system_generation_requires_all_custom_assets_and_never_deletes_shadowing_copy() {
        let root = env::temp_dir().join(format!("gnome-system-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let user = root.join("user");
        let system = root.join("system");
        assert_eq!(select_extension_dir(&user, &system), Ok(user.clone()));

        write_extension_files(&system).unwrap();
        assert_eq!(select_extension_dir(&user, &system), Ok(system.clone()));
        fs::write(system.join("pause-store.mjs"), "// stale pause policy").unwrap();
        assert_eq!(
            select_extension_dir(&user, &system),
            Err("system_extension_generation_mismatch")
        );

        write_extension_files(&system).unwrap();
        fs::create_dir_all(&user).unwrap();
        fs::write(user.join("owner-evidence"), "preserve").unwrap();
        assert_eq!(
            select_extension_dir(&user, &system),
            Err("user_extension_shadows_system")
        );
        assert_eq!(
            fs::read_to_string(user.join("owner-evidence")).unwrap(),
            "preserve"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn user_copy_falls_back_to_home_when_xdg_data_home_is_unset_or_empty() {
        let home = || Some(OsString::from("/home/u"));
        let fallback = Path::new("/home/u/.local/share/gnome-shell/extensions").join(UUID);
        assert_eq!(user_extension_dir(None, home()), fallback);
        assert_eq!(user_extension_dir(Some("".into()), home()), fallback);
        assert_eq!(
            user_extension_dir(Some("/data".into()), home()),
            Path::new("/data/gnome-shell/extensions").join(UUID)
        );
    }

    struct FakeShellExtensions {
        path: std::sync::Arc<std::sync::Mutex<PathBuf>>,
    }

    #[zbus::interface(name = "org.gnome.Shell.Extensions")]
    impl FakeShellExtensions {
        fn get_extension_info(&self, uuid: &str) -> HashMap<String, zbus::zvariant::OwnedValue> {
            assert_eq!(uuid, UUID);
            HashMap::from([(
                "path".to_string(),
                zbus::zvariant::OwnedValue::from(zbus::zvariant::Str::from(
                    self.path.lock().unwrap().to_string_lossy().as_ref(),
                )),
            )])
        }
    }

    #[tokio::test]
    async fn loaded_path_remains_old_until_shell_reports_the_new_generation() {
        let bus = crate::test_sockets::PrivateBus::start("cul-ext-bus");
        let old_path = PathBuf::from("/old/extension");
        let new_path = PathBuf::from("/new/extension");
        let path = std::sync::Arc::new(std::sync::Mutex::new(old_path.clone()));
        let _service = zbus::connection::Builder::address(bus.address())
            .unwrap()
            .name("org.gnome.Shell")
            .unwrap()
            .serve_at(
                "/org/gnome/Shell",
                FakeShellExtensions { path: path.clone() },
            )
            .unwrap()
            .build()
            .await
            .unwrap();
        let client = zbus::connection::Builder::address(bus.address())
            .unwrap()
            .build()
            .await
            .unwrap();
        for _ in 0..2 {
            assert_eq!(
                loaded_extension_path_on_connection(&client).await.unwrap(),
                Some(old_path.clone())
            );
        }
        *path.lock().unwrap() = new_path.clone();
        assert_eq!(
            loaded_extension_path_on_connection(&client).await.unwrap(),
            Some(new_path)
        );
    }

    #[test]
    fn paused_generation_stages_new_files_without_claiming_live_activation() {
        let root = env::temp_dir().join(format!(
            "codex-gnome-paused-stage-test-{}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let extension_dir = root.join("extension");
        fs::create_dir_all(&extension_dir).unwrap();
        fs::write(extension_dir.join("extension.js"), "// old generation").unwrap();
        let pause = root.join("pause.json");
        fs::write(&pause, "owner pause fixture").unwrap();
        let report = stage_paused_generation(&extension_dir, Some("previous-contract".to_string()));
        assert!(!report.ok);
        assert_eq!(report.status, "generation_staged_shell_reload_required");
        assert!(report.changed_files);
        assert!(report.requires_shell_reload);
        assert_eq!(
            report.observed_contract.as_deref(),
            Some("previous-contract")
        );
        assert!(!extension_files_changed(&extension_dir));
        assert_eq!(fs::read_to_string(pause).unwrap(), "owner pause fixture");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn prelaunch_gate_never_mutates_unknown_or_busy_live_extension() {
        assert_eq!(
            prelaunch_gate(true, false, false, true, false),
            "activity_state_unavailable"
        );
        for changed in [false, true] {
            for current in [false, true] {
                assert_eq!(
                    prelaunch_gate(true, true, true, changed, current),
                    "lease_or_pause_active"
                );
            }
        }
        assert_eq!(
            prelaunch_gate(true, true, false, false, true),
            "already_current"
        );
        assert_eq!(prelaunch_gate(false, false, false, true, false), "activate");
        assert!(can_stage_paused_generation(true, false));
        assert!(!can_stage_paused_generation(true, true));
        assert!(!can_stage_paused_generation(false, false));
    }

    #[test]
    fn explicit_setup_reuses_the_same_maintenance_guarded_sync_path() {
        let source = include_str!("gnome_extension.rs");
        let start = source
            .find("pub async fn setup_window_targeting_report")
            .unwrap();
        let end = source[start..]
            .find("struct ExtensionWriteReport")
            .map(|offset| start + offset)
            .unwrap();
        let setup = &source[start..end];
        assert!(setup.contains("prelaunch_sync_report().await"));
        assert!(!setup.contains("write_extension_files("));
        let prelaunch_start = source.find("pub async fn prelaunch_sync_report").unwrap();
        let prelaunch_end = source[prelaunch_start..]
            .find("fn prelaunch_gate")
            .map(|offset| prelaunch_start + offset)
            .unwrap();
        let prelaunch = &source[prelaunch_start..prelaunch_end];
        assert!(prelaunch.contains("try_acquire_maintenance_guard"));
        assert!(
            prelaunch.find("try_acquire_maintenance_guard").unwrap()
                < prelaunch.find("gnome_extension_enabled()").unwrap()
        );
    }

    #[test]
    fn rendered_metadata_uses_build_identity() {
        let rendered = render_extension_asset(METADATA_JSON);

        assert!(rendered.contains(&format!("\"uuid\": \"{UUID}\"")));
    }

    #[test]
    fn rendered_extension_uses_build_identity() {
        let rendered = render_extension_asset(EXTENSION_JS);

        assert!(rendered.contains(&format!(
            "const SERVICE_NAME = '{service}'",
            service = identity::DBUS_SERVICE
        )));
        assert!(rendered.contains(&format!(
            "const OBJECT_PATH = '{path}'",
            path = identity::DBUS_OBJECT_PATH
        )));
        assert!(rendered.contains(&caller_prefix_line(identity::CALLER_EXECUTABLE_PREFIX)));
        assert!(EXTENSION_JS.contains(&caller_prefix_line(
            identity::DEFAULT_CALLER_EXECUTABLE_PREFIX
        )));
    }

    #[test]
    fn rendered_extension_exposes_screenshot_capture() {
        let rendered = render_extension_asset(EXTENSION_JS);

        assert!(rendered.contains("<method name=\"CaptureScreenshot\">"));
        assert!(rendered.contains("CaptureScreenshotAsync"));
    }

    #[test]
    fn previous_pause_contract_is_compatible_only_without_bulk_lease_support() {
        assert!(extension_contract_compatible("computer-use-gnome-alpha118-resume-shortcut-v1"));
        assert!(!extension_contract_current("computer-use-gnome-alpha118-resume-shortcut-v1"));
        assert!(extension_contract_current(EXTENSION_CONTRACT_VERSION));
        assert!(extension_contract_compatible(EXTENSION_CONTRACT_VERSION));
        assert!(extension_contract_compatible("computer-use-gnome-alpha106-recovery-v1"));
        assert!(!extension_contract_current("computer-use-gnome-alpha106-recovery-v1"));
        assert!(extension_contract_compatible("computer-use-gnome-alpha105-bulk-text-v1"));
        assert!(extension_contract_compatible("computer-use-gnome-alpha104-pause-v2"));
        assert!(!extension_contract_compatible("unknown-contract"));

        for previous in ["computer-use-gnome-alpha105-bulk-text-v1", "computer-use-gnome-alpha104-pause-v2"] {
            assert_eq!(prelaunch_gate(true, true, false, false, extension_contract_current(previous)), "activate");
            assert_eq!(prelaunch_gate(true, true, true, false, extension_contract_current(previous)), "lease_or_pause_active");
        }
        assert_eq!(prelaunch_gate(true, true, false, false, extension_contract_current(EXTENSION_CONTRACT_VERSION)), "already_current");
    }

    #[test]
    fn rendered_extension_exposes_user_only_human_control_contract() {
        let rendered = render_extension_asset(EXTENSION_JS);

        for method in [
            "GetActivityState",
            "BeginInputLease",
            "EndInputLease",
            "ArmExpectedPointerSequence",
            "CancelExpectedPointerSequence",
            "AuthorizeSyntheticScroll",
            "ConfirmSyntheticScroll",
            "NotifyDiscreteScroll",
            "NotifyAbsoluteMotion",
            "PresentHumanControlNotification",
            "RecoverHumanControlNotification",
            "ConsumeHumanControlDecision",
        ] {
            assert!(rendered.contains(&format!("<method name=\"{method}\">")));
        }
        assert!(!rendered.contains("SetHumanControlDecision"));
        assert!(!rendered.contains("AcknowledgeHumanControl"));
    }

    #[test]
    fn rendered_extension_validates_private_screenshot_paths() {
        let rendered = render_extension_asset(EXTENSION_JS);

        assert!(rendered.contains("GLib.canonicalize_filename(path, null)"));
        assert!(rendered.contains("const parent = GLib.path_get_dirname(canonicalPath)"));
        assert!(rendered.contains("parent !== tmpDir"));
        assert!(rendered.contains("GLib.canonicalize_filename(GLib.get_user_runtime_dir(), null)"));
        assert!(rendered.contains("Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS"));
        assert!(rendered.contains("Gio.FileType.DIRECTORY"));
        assert!(rendered.contains("base !== runtimeDir && base !== tmpDir"));
        assert!(rendered.contains("file.create(Gio.FileCreateFlags.PRIVATE"));
        assert!(rendered.contains("basename.startsWith('computer-use-linux-gnome-extension-')"));
    }
}
