use crate::diagnostics::hydrate_session_bus_env;
use crate::identity;
use crate::terminal::enrich_terminal_windows;
use crate::windowing::registry::BackendProbe;
use crate::windowing::types::{WindowBounds, WindowInfo};
use anyhow::{bail, Context, Result};
use std::{collections::HashMap, process::Command};
use tokio::sync::OnceCell;
use zbus::{
    names::{BusName, OwnedUniqueName},
    zvariant::OwnedValue,
    Proxy,
};

pub const GNOME_SHELL_INTROSPECT_BACKEND: &str = "gnome-shell-introspect";
pub const GNOME_SHELL_EXTENSION_BACKEND: &str = "gnome-shell-extension";
pub const GNOME_SHELL_EXTENSION_SERVICE: &str = identity::DBUS_SERVICE;
pub const GNOME_SHELL_EXTENSION_OBJECT_PATH: &str = identity::DBUS_OBJECT_PATH;
const GNOME_SHELL_SERVICE: &str = "org.gnome.Shell";
/// gdbus waited this long for the same probe.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(25);

static EXTENSION_CONNECTION: OnceCell<zbus::Connection> = OnceCell::const_new();

async fn extension_connection() -> Result<&'static zbus::Connection> {
    hydrate_session_bus_env();
    EXTENSION_CONNECTION
        .get_or_try_init(|| async {
            zbus::Connection::session()
                .await
                .context("failed to connect to the persistent Computer Use session-bus channel")
        })
        .await
}

async fn authenticated_extension_proxy(connection: &zbus::Connection) -> Result<Proxy<'_>> {
    verified_extension_proxy(connection).await
}

fn extension_owner_matches_shell(extension_owner: &str, shell_owner: &str) -> bool {
    extension_owner.starts_with(':')
        && shell_owner.starts_with(':')
        && extension_owner == shell_owner
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionPointerState {
    pub x: Option<f64>,
    pub y: Option<f64>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionFocusState {
    pub window_id: Option<u64>,
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionExpectationState {
    pub action_id: String,
    pub lease_id: String,
    pub status: String,
    pub next_index: usize,
    pub event_count: usize,
    pub armed_at_ms: u64,
    pub deadline_ms: u64,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionSyntheticScrollState {
    pub action_id: String,
    pub lease_id: String,
    pub event_index: usize,
    pub source_device: String,
    pub authorized_at_ms: u64,
    pub deadline_ms: u64,
    pub confirmed: bool,
    pub advanced: bool,
    pub advanced_by: Option<String>,
    pub echo_observed: bool,
    pub echo_count: u64,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionFocusExpectationState {
    pub window_id: u64,
    pub pid: Option<u32>,
    pub deadline_ms: u64,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionVirtualInputDeliveryState {
    pub sequence: u64,
    #[serde(rename = "class")]
    pub event_class: String,
    pub requested_at_ms: u64,
    pub echo_observed: bool,
    pub echo_at_ms: Option<u64>,
    pub echo_direction: Option<String>,
    pub echo_source_device: Option<String>,
    pub echo_count: u64,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct ExtensionActivityState {
    #[serde(default)]
    pub extension_contract_version: String,
    pub session_marker: String,
    pub input_monitor_scope: String,
    pub unexpected_generation: u64,
    pub pointer: ExtensionPointerState,
    pub sampled_pointer: ExtensionPointerState,
    pub virtual_input_delivery: Option<ExtensionVirtualInputDeliveryState>,
    pub focus: ExtensionFocusState,
    pub expectation: Option<ExtensionExpectationState>,
    #[serde(default)]
    pub synthetic_scroll: Option<ExtensionSyntheticScrollState>,
    pub focus_expectation: Option<ExtensionFocusExpectationState>,
    pub last_reason: Option<String>,
    pub active_lease_id: Option<String>,
    pub active_purpose_code: Option<String>,
    pub caller_authority_bound: bool,
    pub takeover_latched: bool,
    pub pause_id: Option<String>,
    pub pause_persisted: bool,
    pub notification_delivery: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ExpectedPointerEvent {
    pub class: &'static str,
    pub x: i32,
    pub y: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub button: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll_direction: Option<&'static str>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ExpectedPointerSequence {
    pub events: Vec<ExpectedPointerEvent>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct HumanControlDecision {
    pub session_marker: String,
    pub pause_id: String,
    pub decision: Option<String>,
    pub resume_token: Option<String>,
    #[serde(default)]
    pub caller_authorized: Option<bool>,
}

pub fn probe_extension() -> BackendProbe {
    hydrate_session_bus_env();
    let extension_owner = gdbus_name_owner(GNOME_SHELL_EXTENSION_SERVICE);
    let shell_owner = gdbus_name_owner("org.gnome.Shell");
    let authenticated_owner = extension_owner
        .owner
        .as_deref()
        .zip(shell_owner.owner.as_deref())
        .is_some_and(|(extension, shell)| extension_owner_matches_shell(extension, shell));
    let authenticated_destination = extension_owner
        .owner
        .as_deref()
        .filter(|_| authenticated_owner);
    let (windows, activity, begin, end, consume) = match authenticated_destination {
        Some(destination) => (
            probe_extension_method(destination, "ListWindows"),
            probe_extension_method(destination, "GetActivityState"),
            gdbus_introspect_contains(
                destination,
                GNOME_SHELL_EXTENSION_OBJECT_PATH,
                GNOME_SHELL_EXTENSION_SERVICE,
                "BeginInputLease",
            ),
            gdbus_introspect_contains(
                destination,
                GNOME_SHELL_EXTENSION_OBJECT_PATH,
                GNOME_SHELL_EXTENSION_SERVICE,
                "EndInputLease",
            ),
            gdbus_introspect_contains(
                destination,
                GNOME_SHELL_EXTENSION_OBJECT_PATH,
                GNOME_SHELL_EXTENSION_SERVICE,
                "ConsumeHumanControlDecision",
            ),
        ),
        None => (
            failed_probe_check("extension owner is not the current GNOME Shell"),
            failed_probe_check("extension owner is not the current GNOME Shell"),
            failed_probe_check("extension owner is not the current GNOME Shell"),
            failed_probe_check("extension owner is not the current GNOME Shell"),
            failed_probe_check("extension owner is not the current GNOME Shell"),
        ),
    };
    let complete_monitor_contract =
        activity.ok && begin.ok && end.ok && consume.ok && authenticated_owner;
    BackendProbe {
        id: GNOME_SHELL_EXTENSION_BACKEND,
        ok: windows.ok && complete_monitor_contract,
        can_list_windows: windows.ok,
        can_focus_apps: windows.ok,
        can_focus_windows: windows.ok,
        detail: format!(
            "windows=[{}]; activity=[{}]; begin=[{}]; end=[{}]; consume=[{}]; owner=[extension={}, shell={}, authenticated={}]",
            windows.detail,
            activity.detail,
            begin.detail,
            end.detail,
            consume.detail,
            extension_owner.detail,
            shell_owner.detail,
            authenticated_owner
        ),
    }
}

pub fn probe_extension_screenshot() -> BackendProbe {
    let extension_owner = gdbus_name_owner(GNOME_SHELL_EXTENSION_SERVICE);
    let shell_owner = gdbus_name_owner("org.gnome.Shell");
    let authenticated_owner = extension_owner
        .owner
        .as_deref()
        .zip(shell_owner.owner.as_deref())
        .is_some_and(|(extension, shell)| extension_owner_matches_shell(extension, shell));
    let capture = match extension_owner
        .owner
        .as_deref()
        .filter(|_| authenticated_owner)
    {
        Some(destination) => gdbus_introspect_contains(
            destination,
            GNOME_SHELL_EXTENSION_OBJECT_PATH,
            GNOME_SHELL_EXTENSION_SERVICE,
            "CaptureScreenshot",
        ),
        None => failed_probe_check("extension owner is not the current GNOME Shell"),
    };
    BackendProbe {
        id: "gnome-shell-extension-screenshot",
        ok: authenticated_owner && capture.ok,
        can_list_windows: false,
        can_focus_apps: false,
        can_focus_windows: false,
        detail: format!(
            "capture=[{}]; owner=[extension={}, shell={}, authenticated={}]",
            capture.detail, extension_owner.detail, shell_owner.detail, authenticated_owner
        ),
    }
}

/// Calls ListWindows on the verified extension from this process. The
/// extension serves only codex-computer-use executables, so the probe cannot
/// go through gdbus.
fn probe_extension_method(destination: &str, method: &str) -> ProbeCheck {
    // The blocking client starts a runtime. Keep it off the Tokio thread
    // and call from the backend executable so the extension can verify it.
    let destination = destination.to_owned();
    let method = method.to_owned();
    match std::thread::spawn(move || call_extension_probe(&destination, &method)).join() {
        Ok(Ok(detail)) => ProbeCheck { ok: true, detail },
        Ok(Err(error)) => failed_probe_check(&error),
        Err(_) => failed_probe_check("the GNOME Shell extension probe panicked"),
    }
}

fn call_extension_probe(destination: &str, method: &str) -> std::result::Result<String, String> {
    let connection = zbus::blocking::connection::Builder::session()
        .map(|builder| builder.method_timeout(PROBE_TIMEOUT))
        .and_then(|builder| builder.build())
        .map_err(|error| format!("failed to connect to session bus: {error}"))?;
    let dbus = zbus::blocking::fdo::DBusProxy::new(&connection)
        .map_err(|error| format!("failed to create session-bus identity proxy: {error}"))?;
    let owner = |name: &str| {
        BusName::try_from(name)
            .map_err(|error| error.to_string())
            .and_then(|bus_name| {
                dbus.get_name_owner(bus_name)
                    .map_err(|error| format!("failed to resolve D-Bus owner for {name}: {error}"))
            })
    };
    let extension_owner = owner(GNOME_SHELL_EXTENSION_SERVICE)?;
    let shell_owner = owner(GNOME_SHELL_SERVICE)?;
    ensure_extension_owner_matches_shell(extension_owner.as_str(), shell_owner.as_str())
        .map_err(|error| error.to_string())?;
    if extension_owner.as_str() != destination {
        return Err("GNOME Shell extension owner changed during the probe".into());
    }
    let proxy = zbus::blocking::Proxy::new(
        &connection,
        extension_owner,
        GNOME_SHELL_EXTENSION_OBJECT_PATH,
        GNOME_SHELL_EXTENSION_SERVICE,
    )
    .map_err(|error| error.to_string())?;
    proxy
        .call(method, &())
        .map_err(|error| error.to_string())
}

pub fn probe_introspect() -> BackendProbe {
    let list = gdbus_call_check(
        "org.gnome.Shell",
        "/org/gnome/Shell/Introspect",
        "org.gnome.Shell.Introspect.GetWindows",
        &[],
    );
    BackendProbe {
        id: GNOME_SHELL_INTROSPECT_BACKEND,
        ok: list.ok,
        can_list_windows: list.ok,
        can_focus_apps: false,
        can_focus_windows: false,
        detail: list.detail,
    }
}

pub async fn list_introspect_windows() -> Result<Vec<WindowInfo>> {
    hydrate_session_bus_env();

    let connection = zbus::Connection::session()
        .await
        .context("failed to connect to session bus")?;
    let proxy = Proxy::new(
        &connection,
        "org.gnome.Shell",
        "/org/gnome/Shell/Introspect",
        "org.gnome.Shell.Introspect",
    )
    .await
    .context("failed to create GNOME Shell introspection proxy")?;
    let windows: HashMap<u64, HashMap<String, OwnedValue>> = proxy
        .call("GetWindows", &())
        .await
        .context("GNOME Shell GetWindows call failed")?;

    let mut windows = windows
        .into_iter()
        .map(|(window_id, properties)| window_from_properties(window_id, &properties))
        .collect::<Vec<_>>();
    windows.sort_by_key(|window| window.window_id);
    enrich_terminal_windows(&mut windows);
    Ok(windows)
}

pub async fn list_extension_windows() -> Result<Vec<WindowInfo>> {
    let json = call_extension_json("ListWindows").await?;
    let mut windows: Vec<WindowInfo> =
        serde_json::from_str(&json).context("Codex GNOME Shell extension returned invalid JSON")?;
    for window in &mut windows {
        window.backend = GNOME_SHELL_EXTENSION_BACKEND.to_string();
    }
    // The extension returns Mutter's bottom-to-top actor order. Preserve it so
    // consumers can select the highest stacked eligible external window
    // instead of guessing from unrelated window IDs.
    enrich_terminal_windows(&mut windows);
    Ok(windows)
}

async fn call_extension_json(method: &str) -> Result<String> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let json: String = proxy
        .call(method, &())
        .await
        .with_context(|| format!("Codex GNOME Shell extension {method} call failed"))?;
    Ok(json)
}

pub async fn extension_activity_state() -> Result<ExtensionActivityState> {
    let json = call_extension_json("GetActivityState")
        .await
        .context("computer-use-linux GNOME Shell extension activity query failed")?;
    serde_json::from_str(&json)
        .context("computer-use-linux GNOME Shell extension returned invalid activity JSON")
}

pub async fn begin_input_lease(
    lease_id: &str,
    purpose_code: &str,
    runtime_session_marker: &str,
) -> Result<String> {
    extension_control_op(
        "BeginInputLease",
        &(lease_id, purpose_code, runtime_session_marker),
    )
    .await
}

pub async fn end_input_lease(lease_id: &str) -> Result<String> {
    extension_control_op("EndInputLease", &(lease_id)).await
}

pub async fn arm_expected_pointer_sequence(
    action_id: &str,
    lease_id: &str,
    expected: &ExpectedPointerSequence,
) -> Result<String> {
    let expected_json = serde_json::to_string(expected)
        .context("failed to encode expected Computer Use pointer sequence")?;
    extension_control_op(
        "ArmExpectedPointerSequence",
        &(action_id, lease_id, expected_json),
    )
    .await
}

pub async fn cancel_expected_pointer_sequence(action_id: &str, lease_id: &str) -> Result<String> {
    extension_control_op("CancelExpectedPointerSequence", &(action_id, lease_id)).await
}

pub async fn authorize_synthetic_scroll(
    action_id: &str,
    lease_id: &str,
    event_index: usize,
    source_device: &str,
) -> Result<String> {
    let event_index = u32::try_from(event_index)
        .context("synthetic scroll event index exceeded the D-Bus contract")?;
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let (ok, authorization_id, message): (bool, String, String) = proxy
        .call(
            "AuthorizeSyntheticScroll",
            &(action_id, lease_id, event_index, source_device),
        )
        .await
        .map_err(map_unknown_method)
        .context("computer-use-linux GNOME Shell extension AuthorizeSyntheticScroll call failed")?;
    if !ok || authorization_id.is_empty() {
        bail!("{message}");
    }
    Ok(authorization_id)
}

pub async fn confirm_synthetic_scroll(
    authorization_id: &str,
    action_id: &str,
    lease_id: &str,
    event_index: usize,
) -> Result<String> {
    let event_index = u32::try_from(event_index)
        .context("synthetic scroll event index exceeded the D-Bus contract")?;
    extension_control_op(
        "ConfirmSyntheticScroll",
        &(authorization_id, action_id, lease_id, event_index),
    )
    .await
}

pub async fn notify_discrete_scroll(direction: &str) -> Result<String> {
    extension_control_op("NotifyDiscreteScroll", &(direction)).await
}

pub async fn notify_absolute_motion(x: f64, y: f64) -> Result<String> {
    extension_control_op("NotifyAbsoluteMotion", &(x, y)).await
}

pub async fn notify_pointer_button(button: u32, pressed: bool) -> Result<String> {
    extension_control_op("NotifyPointerButton", &(button, pressed)).await
}

pub async fn present_human_control_notification(
    pause_id: &str,
    purpose_code: &str,
    runtime_session_marker: &str,
) -> Result<String> {
    extension_control_op(
        "PresentHumanControlNotification",
        &(pause_id, purpose_code, runtime_session_marker),
    )
    .await
}

pub async fn recover_human_control_notification(
    pause_id: &str,
    purpose_code: &str,
    runtime_session_marker: &str,
) -> Result<String> {
    extension_control_op(
        "RecoverHumanControlNotification",
        &(pause_id, purpose_code, runtime_session_marker),
    )
    .await
}

pub async fn consume_human_control_decision(
    pause_id: &str,
    extension_session_marker: &str,
    runtime_session_marker: &str,
) -> Result<HumanControlDecision> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let json: String = proxy
        .call(
            "ConsumeHumanControlDecision",
            &(pause_id, extension_session_marker, runtime_session_marker),
        )
        .await
        .map_err(map_unknown_method)
        .context(
            "computer-use-linux GNOME Shell extension ConsumeHumanControlDecision call failed",
        )?;
    serde_json::from_str(&json)
        .context("computer-use-linux GNOME Shell extension returned invalid decision JSON")
}

async fn extension_control_op<B: serde::Serialize + zbus::zvariant::DynamicType>(
    method: &str,
    body: &B,
) -> Result<String> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let (ok, message): (bool, String) = proxy
        .call(method, body)
        .await
        .map_err(map_unknown_method)
        .with_context(|| {
            format!("computer-use-linux GNOME Shell extension {method} call failed")
        })?;
    if ok {
        Ok(message)
    } else {
        bail!("computer-use-linux GNOME Shell extension refused {method}: {message}")
    }
}

/// Logical monitor geometry reported by the GNOME Shell extension.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize, schemars::JsonSchema)]
pub struct MonitorInfo {
    pub index: i32,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
    #[serde(default)]
    pub scale: f64,
}

const EXTENSION_OUTDATED_HINT: &str = "the installed Codex GNOME Shell extension predates this method; rerun setup_window_targeting, then log out and back in to reload GNOME Shell";

fn map_unknown_method(error: zbus::Error) -> anyhow::Error {
    let text = error.to_string();
    if text.contains("UnknownMethod") || text.contains("No such method") {
        anyhow::anyhow!("{text} ({EXTENSION_OUTDATED_HINT})")
    } else {
        anyhow::anyhow!(text)
    }
}

pub async fn extension_monitor_layout() -> Result<Vec<MonitorInfo>> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let json: String = proxy
        .call("GetMonitorLayout", &())
        .await
        .map_err(map_unknown_method)
        .context("Codex GNOME Shell extension GetMonitorLayout call failed")?;
    serde_json::from_str(&json).context("Codex GNOME Shell extension returned invalid monitor JSON")
}

pub async fn capture_extension_screenshot(filename: &str) -> Result<String> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let (ok, message): (bool, String) = proxy
        .call("CaptureScreenshot", &(filename))
        .await
        .map_err(map_unknown_method)
        .context("Codex GNOME Shell extension CaptureScreenshot call failed")?;
    if ok {
        Ok(message)
    } else {
        bail!("Codex GNOME Shell extension refused screenshot: {message}")
    }
}

pub(crate) async fn move_extension_window(window_id: u64, x: i32, y: i32) -> Result<String> {
    extension_window_op("MoveWindow", &(window_id, x, y)).await
}

pub(crate) async fn resize_extension_window(
    window_id: u64,
    width: i32,
    height: i32,
) -> Result<String> {
    extension_window_op("ResizeWindow", &(window_id, width, height)).await
}

async fn extension_window_op<B: serde::Serialize + zbus::zvariant::DynamicType>(
    method: &str,
    body: &B,
) -> Result<String> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let (ok, message): (bool, String) = proxy
        .call(method, body)
        .await
        .map_err(map_unknown_method)
        .with_context(|| format!("Codex GNOME Shell extension {method} call failed"))?;
    if ok {
        Ok(message)
    } else {
        bail!("Codex GNOME Shell extension refused {method}: {message}");
    }
}

pub(crate) async fn activate_extension_window(window_id: u64) -> Result<()> {
    let connection = extension_connection().await?;
    let proxy = authenticated_extension_proxy(connection).await?;
    let (ok, message): (bool, String) = proxy
        .call("ActivateWindow", &(window_id))
        .await
        .with_context(|| {
            format!("Codex GNOME Shell extension ActivateWindow failed for {window_id}")
        })?;
    if ok {
        Ok(())
    } else {
        bail!("Codex GNOME Shell extension refused activation: {message}");
    }
}

pub(crate) async fn verified_extension_proxy(connection: &zbus::Connection) -> Result<Proxy<'_>> {
    let owner = verified_extension_owner(connection).await?;
    Proxy::new(
        connection,
        owner,
        GNOME_SHELL_EXTENSION_OBJECT_PATH,
        GNOME_SHELL_EXTENSION_SERVICE,
    )
    .await
    .context("failed to create verified Codex GNOME Shell extension proxy")
}

async fn verified_extension_owner(connection: &zbus::Connection) -> Result<OwnedUniqueName> {
    let dbus = zbus::fdo::DBusProxy::new(connection)
        .await
        .context("failed to create session-bus identity proxy")?;
    let extension_owner = dbus
        .get_name_owner(BusName::try_from(GNOME_SHELL_EXTENSION_SERVICE)?)
        .await
        .context("failed to resolve the GNOME Shell extension bus owner")?;
    let shell_owner = dbus
        .get_name_owner(BusName::try_from(GNOME_SHELL_SERVICE)?)
        .await
        .context("failed to resolve the GNOME Shell bus owner")?;
    ensure_extension_owner_matches_shell(extension_owner.as_str(), shell_owner.as_str())?;
    Ok(extension_owner)
}

fn ensure_extension_owner_matches_shell(extension_owner: &str, shell_owner: &str) -> Result<()> {
    if !extension_owner_matches_shell(extension_owner, shell_owner) {
        bail!(
            "GNOME Shell extension bus owner {extension_owner} does not match GNOME Shell owner {shell_owner}"
        );
    }
    Ok(())
}

fn parse_gdbus_unique_name(output: &str) -> Option<String> {
    let start = output.find("':")? + 1;
    let remainder = &output[start..];
    let end = remainder.find('\'')?;
    let candidate = &remainder[..end];
    OwnedUniqueName::try_from(candidate).ok()?;
    Some(candidate.to_string())
}

pub(crate) fn window_from_properties(
    window_id: u64,
    properties: &HashMap<String, OwnedValue>,
) -> WindowInfo {
    let width = get_u32(properties, "width");
    let height = get_u32(properties, "height");
    let bounds = width.zip(height).map(|(width, height)| WindowBounds {
        x: get_i32(properties, "x"),
        y: get_i32(properties, "y"),
        width,
        height,
    });

    WindowInfo {
        window_id,
        title: get_string(properties, "title"),
        app_id: get_string(properties, "app-id"),
        wm_class: get_string(properties, "wm-class"),
        pid: get_u32(properties, "pid"),
        bounds,
        workspace: get_i32(properties, "workspace"),
        focused: get_bool(properties, "has-focus").unwrap_or(false),
        hidden: get_bool(properties, "is-hidden").unwrap_or(false),
        client_type: get_u32(properties, "client-type").map(client_type_name),
        backend: GNOME_SHELL_INTROSPECT_BACKEND.to_string(),
        terminal: None,
    }
}

fn get_string(properties: &HashMap<String, OwnedValue>, key: &str) -> Option<String> {
    properties
        .get(key)
        .and_then(|value| <&str>::try_from(value).ok())
        .map(ToOwned::to_owned)
}

fn get_bool(properties: &HashMap<String, OwnedValue>, key: &str) -> Option<bool> {
    properties
        .get(key)
        .and_then(|value| bool::try_from(value).ok())
}

fn get_u32(properties: &HashMap<String, OwnedValue>, key: &str) -> Option<u32> {
    properties
        .get(key)
        .and_then(|value| u32::try_from(value).ok())
}

fn get_i32(properties: &HashMap<String, OwnedValue>, key: &str) -> Option<i32> {
    properties.get(key).and_then(|value| {
        i32::try_from(value).ok().or_else(|| {
            u32::try_from(value)
                .ok()
                .and_then(|value| value.try_into().ok())
        })
    })
}

fn client_type_name(value: u32) -> String {
    match value {
        0 => "wayland",
        1 => "x11",
        _ => "unknown",
    }
    .to_string()
}

struct ProbeCheck {
    ok: bool,
    detail: String,
}

fn failed_probe_check(detail: &str) -> ProbeCheck {
    ProbeCheck {
        ok: false,
        detail: detail.to_string(),
    }
}

struct NameOwnerProbe {
    owner: Option<String>,
    detail: String,
}

fn gdbus_name_owner(name: &str) -> NameOwnerProbe {
    let check = gdbus_call_check(
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.GetNameOwner",
        &[name],
    );
    let owner = check
        .ok
        .then(|| parse_gdbus_name_owner(&check.detail))
        .flatten();
    NameOwnerProbe {
        detail: check.detail,
        owner,
    }
}

fn parse_gdbus_name_owner(detail: &str) -> Option<String> {
    parse_gdbus_unique_name(detail)
}

fn gdbus_call_check(
    destination: &str,
    object_path: &str,
    method: &str,
    args: &[&str],
) -> ProbeCheck {
    let mut command = Command::new("gdbus");
    command.args([
        "call",
        "--session",
        "--dest",
        destination,
        "--object-path",
        object_path,
        "--method",
        method,
    ]);
    command.args(args);
    run_probe_command(command)
}

fn gdbus_introspect_contains(
    destination: &str,
    object_path: &str,
    interface: &str,
    member: &str,
) -> ProbeCheck {
    let check = run_probe_command({
        let mut command = Command::new("gdbus");
        command.args([
            "introspect",
            "--session",
            "--dest",
            destination,
            "--object-path",
            object_path,
        ]);
        command
    });
    if !check.ok {
        return check;
    }
    let needle = format!("{interface}.{member}");
    ProbeCheck {
        ok: check.detail.contains(&needle) || check.detail.contains(member),
        detail: if check.detail.contains(&needle) || check.detail.contains(member) {
            format!("{interface}.{member} is present")
        } else {
            format!("{interface}.{member} not found")
        },
    }
}

fn run_probe_command(mut command: Command) -> ProbeCheck {
    match command.output() {
        Ok(output) if output.status.success() => ProbeCheck {
            ok: true,
            detail: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        },
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            ProbeCheck {
                ok: false,
                detail: if stderr.is_empty() { stdout } else { stderr },
            }
        }
        Err(error) => ProbeCheck {
            ok: false,
            detail: error.to_string(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_owner_must_be_the_exact_unique_gnome_shell_owner() {
        assert!(extension_owner_matches_shell(":1.42", ":1.42"));
        assert!(!extension_owner_matches_shell(":1.42", ":1.43"));
        assert!(!extension_owner_matches_shell(
            "com.openai.Codex.WindowControl",
            "com.openai.Codex.WindowControl"
        ));
        assert!(!extension_owner_matches_shell("", ""));
        assert_eq!(
            parse_gdbus_name_owner("(':1.42',)"),
            Some(":1.42".to_string())
        );
        assert_eq!(parse_gdbus_name_owner("(false,)"), None);
    }

    #[test]
    fn activity_state_accepts_fresh_null_and_fractional_pointer_coordinates() {
        let fresh: ExtensionActivityState = serde_json::from_value(serde_json::json!({
            "session_marker": "session-1",
            "input_monitor_scope": "pointer_and_focus_only",
            "unexpected_generation": 0,
            "pointer": {"x": null, "y": null},
            "sampled_pointer": {"x": null, "y": null},
            "virtual_input_delivery": null,
            "focus": {"window_id": null, "pid": null},
            "expectation": null,
            "focus_expectation": null,
            "last_reason": null,
            "active_lease_id": null,
            "active_purpose_code": null,
            "caller_authority_bound": false,
            "takeover_latched": false,
            "pause_id": null,
            "pause_persisted": false,
            "notification_delivery": "not_attempted"
        }))
        .unwrap();
        assert_eq!(fresh.pointer.x, None);

        let mut fractional_value = serde_json::to_value(&fresh).unwrap();
        fractional_value.as_object_mut().unwrap().insert(
            "pointer".to_string(),
            serde_json::json!({"x": 12.5, "y": -3.25}),
        );
        let fractional: ExtensionActivityState = serde_json::from_value(fractional_value).unwrap();
        assert_eq!(fractional.pointer.x, Some(12.5));
        assert_eq!(fractional.pointer.y, Some(-3.25));
    }

    #[test]
    fn extension_owner_must_match_shell_owner() {
        assert!(ensure_extension_owner_matches_shell(":1.42", ":1.42").is_ok());
        assert!(ensure_extension_owner_matches_shell(":1.42", ":1.99").is_err());
    }
}
