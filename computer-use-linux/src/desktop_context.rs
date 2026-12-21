use crate::atspi_tree::{AccessibilityAction, AccessibilityNode, Bounds};
use crate::windowing::WindowBounds;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rmcp::model::RequestMetaObject as Meta;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MARKER_PREFIX: &str = "codex-linux-desktop-context:v1:";
const MARKER_DESCRIPTION: &str = "Codex Linux desktop task context v1";
/// Chromium exposes the off-screen marker node with exactly two context-menu
/// metadata actions. Neither of them is a direct activation of the marker node,
/// so the pair stays acceptable, but only in this exact order and with empty
/// descriptions and keybindings. Chromium action names are stable identifiers,
/// while descriptions and keybindings are localized, so a populated one fails
/// closed.
const MARKER_CHROMIUM_ACTION_NAMES: [&str; 2] = ["clickAncestor", "showContextMenu"];
const CONTEXT_CURSOR_DOMAIN_V2: &[u8] = b"codex-linux-desktop-context-cursor:v2\0";
const MAX_MARKER_NAME_BYTES: usize = 1_536;
const MAX_CONTEXT_COMPONENT_BYTES: usize = 256;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct MarkerPayload {
    schema_version: u8,
    renderer_instance: String,
    generation: u64,
    state: String,
    route_kind: String,
    route_token: String,
    visible_thread_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DesktopContext {
    pub renderer_instance: String,
    pub generation: u64,
    pub route_kind: String,
    pub route_token: String,
    pub visible_thread_id: Option<String>,
    pub context_cursor: String,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DesktopContextStatusCode {
    Ready,
    Pending,
    Missing,
    Duplicate,
    Invalid,
    CallerMetadataMissing,
    CallerMetadataInvalid,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub(crate) struct DesktopContextOutput {
    pub available: bool,
    pub status_code: DesktopContextStatusCode,
    pub caller_thread_id: Option<String>,
    pub visible_thread_id: Option<String>,
    pub matches_caller: Option<bool>,
    pub route_kind: Option<String>,
    pub route_token: Option<String>,
    pub context_cursor: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DesktopContextError {
    Pending,
    Missing,
    Duplicate,
    Invalid(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DesktopContextBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl DesktopContextBounds {
    pub(crate) fn from_window_bounds(
        bounds: Option<&WindowBounds>,
    ) -> Result<Self, DesktopContextError> {
        let bounds = bounds.ok_or(DesktopContextError::Invalid(
            "the exact compositor window did not expose bounds",
        ))?;
        let x = bounds.x.ok_or(DesktopContextError::Invalid(
            "the exact compositor window did not expose an x coordinate",
        ))?;
        let y = bounds.y.ok_or(DesktopContextError::Invalid(
            "the exact compositor window did not expose a y coordinate",
        ))?;
        if bounds.width == 0
            || bounds.height == 0
            || bounds.width > i32::MAX as u32
            || bounds.height > i32::MAX as u32
        {
            return Err(DesktopContextError::Invalid(
                "the exact compositor window bounds are invalid",
            ));
        }
        Ok(Self {
            x,
            y,
            width: bounds.width,
            height: bounds.height,
        })
    }

    fn matches_atspi_bounds(&self, bounds: &Bounds) -> bool {
        bounds.width > 0
            && bounds.height > 0
            && bounds.x == self.x
            && bounds.y == self.y
            && bounds.width as u32 == self.width
            && bounds.height as u32 == self.height
    }
}

struct ValidatedMarker<'a> {
    name: &'a str,
    payload: MarkerPayload,
    frame_bounds: &'a Bounds,
}

pub(crate) fn request_thread_id(meta: &Meta) -> Result<String, DesktopContextStatusCode> {
    let Some(value) = meta.0.get("threadId") else {
        return Err(DesktopContextStatusCode::CallerMetadataMissing);
    };
    let Some(thread_id) = value.as_str() else {
        return Err(DesktopContextStatusCode::CallerMetadataInvalid);
    };
    if !valid_canonical_thread_id(thread_id) {
        return Err(DesktopContextStatusCode::CallerMetadataInvalid);
    }
    Ok(thread_id.to_string())
}

/// The host-supplied turn identity for operations that must be bound to one
/// exact turn. It is never accepted from model-visible tool parameters.
pub(crate) fn request_turn_id(meta: &Meta) -> Result<String, DesktopContextStatusCode> {
    let Some(value) = meta.0.get("turnId") else {
        return Err(DesktopContextStatusCode::CallerMetadataMissing);
    };
    let Some(turn_id) = value.as_str() else {
        return Err(DesktopContextStatusCode::CallerMetadataInvalid);
    };
    if !valid_canonical_thread_id(turn_id) {
        return Err(DesktopContextStatusCode::CallerMetadataInvalid);
    }
    Ok(turn_id.to_string())
}

pub(crate) fn inspect_desktop_context(
    nodes: &[AccessibilityNode],
    meta: &Meta,
    window_bounds: Option<&WindowBounds>,
) -> DesktopContextOutput {
    let caller_thread_id = match request_thread_id(meta) {
        Ok(thread_id) => thread_id,
        Err(status_code) => {
            return DesktopContextOutput {
                available: false,
                status_code,
                caller_thread_id: None,
                visible_thread_id: None,
                matches_caller: None,
                route_kind: None,
                route_token: None,
                context_cursor: None,
                message: "The host did not provide a valid request-bound Codex task id. Desktop context is unavailable and must not authorize input."
                    .to_string(),
            };
        }
    };

    let target_bounds = match DesktopContextBounds::from_window_bounds(window_bounds) {
        Ok(bounds) => bounds,
        Err(error) => {
            return DesktopContextOutput {
                available: false,
                status_code: DesktopContextStatusCode::Invalid,
                caller_thread_id: None,
                visible_thread_id: None,
                matches_caller: None,
                route_kind: None,
                route_token: None,
                context_cursor: None,
                message: desktop_context_error_message(&error).to_string(),
            };
        }
    };

    match parse_desktop_context(nodes, &target_bounds) {
        Ok(context) => {
            let matches_caller =
                context.visible_thread_id.as_deref() == Some(caller_thread_id.as_str());
            if matches_caller {
                DesktopContextOutput {
                    available: true,
                    status_code: DesktopContextStatusCode::Ready,
                    caller_thread_id: Some(caller_thread_id),
                    visible_thread_id: context.visible_thread_id,
                    matches_caller: Some(true),
                    route_kind: Some(context.route_kind),
                    route_token: Some(context.route_token),
                    context_cursor: Some(context.context_cursor),
                    message:
                        "The exact PID-scoped accessibility tree exposed one valid desktop context marker bound to the exact compositor window."
                            .to_string(),
                }
            } else {
                DesktopContextOutput {
                    available: true,
                    status_code: DesktopContextStatusCode::Ready,
                    caller_thread_id: None,
                    visible_thread_id: None,
                    matches_caller: Some(false),
                    route_kind: Some(context.route_kind),
                    route_token: None,
                    context_cursor: None,
                    message:
                        "The visible window belongs to a different desktop context; unrelated thread identifiers were redacted."
                            .to_string(),
                }
            }
        }
        Err(error) => DesktopContextOutput {
            available: false,
            status_code: match error {
                DesktopContextError::Pending => DesktopContextStatusCode::Pending,
                DesktopContextError::Missing => DesktopContextStatusCode::Missing,
                DesktopContextError::Duplicate => DesktopContextStatusCode::Duplicate,
                DesktopContextError::Invalid(_) => DesktopContextStatusCode::Invalid,
            },
            caller_thread_id: None,
            visible_thread_id: None,
            matches_caller: None,
            route_kind: None,
            route_token: None,
            context_cursor: None,
            message: desktop_context_error_message(&error).to_string(),
        },
    }
}

pub(crate) fn redact_desktop_context_markers(nodes: &mut [AccessibilityNode]) {
    for node in nodes {
        let is_marker = node
            .name
            .as_deref()
            .is_some_and(|name| name.starts_with(MARKER_PREFIX))
            || node.description.as_deref() == Some(MARKER_DESCRIPTION);
        if !is_marker {
            continue;
        }
        node.name = Some(format!("{MARKER_PREFIX}<redacted>"));
        if let Some(text) = node.text.as_mut() {
            text.content = None;
            text.character_count = 0;
            text.caret_offset = None;
            text.selections.clear();
            text.truncated = false;
        }
    }
}

pub(crate) fn parse_desktop_context(
    nodes: &[AccessibilityNode],
    target_bounds: &DesktopContextBounds,
) -> Result<DesktopContext, DesktopContextError> {
    let candidates = nodes
        .iter()
        .filter(|node| {
            node.name
                .as_deref()
                .is_some_and(|name| name.starts_with(MARKER_PREFIX))
                || node.description.as_deref() == Some(MARKER_DESCRIPTION)
        })
        .collect::<Vec<_>>();
    if candidates.is_empty() {
        return Err(DesktopContextError::Missing);
    }

    let mut matching = Vec::new();
    for node in candidates {
        let candidate = validate_marker_candidate(nodes, node)?;
        if target_bounds.matches_atspi_bounds(candidate.frame_bounds) {
            matching.push(candidate);
        }
    }
    let selected = match matching.as_slice() {
        [] => {
            return Err(DesktopContextError::Invalid(
                "no desktop context marker belongs to the exact compositor window",
            ));
        }
        [selected] => selected,
        _ => return Err(DesktopContextError::Duplicate),
    };
    let context_cursor = bound_context_cursor(selected.name, target_bounds);
    Ok(DesktopContext {
        renderer_instance: selected.payload.renderer_instance.clone(),
        generation: selected.payload.generation,
        route_kind: selected.payload.route_kind.clone(),
        route_token: selected.payload.route_token.clone(),
        visible_thread_id: selected.payload.visible_thread_id.clone(),
        context_cursor,
    })
}

fn validate_marker_candidate<'a>(
    nodes: &'a [AccessibilityNode],
    node: &'a AccessibilityNode,
) -> Result<ValidatedMarker<'a>, DesktopContextError> {
    let frame_bounds = validate_marker_node(nodes, node)?;
    let name = node.name.as_deref().ok_or(DesktopContextError::Invalid(
        "desktop context marker name is missing",
    ))?;
    if name.len() > MAX_MARKER_NAME_BYTES {
        return Err(DesktopContextError::Invalid(
            "desktop context marker is oversized",
        ));
    }
    let encoded = name
        .strip_prefix(MARKER_PREFIX)
        .ok_or(DesktopContextError::Invalid(
            "desktop context marker prefix is invalid",
        ))?;
    if encoded.starts_with("pending:") {
        return Err(DesktopContextError::Pending);
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| DesktopContextError::Invalid("desktop context encoding is invalid"))?;
    let payload: MarkerPayload = serde_json::from_slice(&decoded)
        .map_err(|_| DesktopContextError::Invalid("desktop context payload is invalid"))?;
    validate_payload(&payload)?;
    Ok(ValidatedMarker {
        name,
        payload,
        frame_bounds,
    })
}

pub(crate) fn valid_canonical_thread_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(index, byte)| match index {
        8 | 13 | 18 | 23 => *byte == b'-',
        _ => byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'),
    })
}

pub(crate) fn validate_source_context(
    context: &DesktopContext,
    expected_cursor: &str,
    caller_thread_id: &str,
) -> Result<(), &'static str> {
    if context.context_cursor != expected_cursor {
        return Err("the source desktop context cursor changed");
    }
    if context.visible_thread_id.as_deref() != Some(caller_thread_id) {
        return Err("the visible task does not match the request-bound caller task");
    }
    if !is_source_task_route(&context.route_kind) || !valid_canonical_thread_id(caller_thread_id) {
        return Err("the source desktop context is not a canonical task route");
    }
    Ok(())
}

pub(crate) fn validate_new_task_context(
    source: &DesktopContext,
    next: &DesktopContext,
    caller_thread_id: &str,
) -> Result<(), &'static str> {
    if next.renderer_instance != source.renderer_instance {
        return Err("the renderer instance changed during fresh-task creation");
    }
    if next.generation <= source.generation || next.context_cursor == source.context_cursor {
        return Err("the desktop context did not advance after the New task action");
    }
    if next.visible_thread_id.as_deref() == Some(caller_thread_id) {
        return Err("the New task action still exposes the caller task");
    }
    if !matches!(
        next.route_kind.as_str(),
        "client-local-thread" | "home" | "new-thread-panel"
    ) {
        return Err("the New task action reached an unsupported route");
    }
    if next.route_kind == "client-local-thread"
        && !next
            .visible_thread_id
            .as_deref()
            .is_some_and(|value| value.starts_with("client-new-thread:"))
    {
        return Err("the New task action did not reach a provisional client task");
    }
    if matches!(next.route_kind.as_str(), "home" | "new-thread-panel")
        && next.visible_thread_id.is_some()
    {
        return Err("the New task home route unexpectedly exposed an existing task id");
    }
    Ok(())
}

pub(crate) fn stable_created_thread_id(
    caller_thread_id: &str,
    first: &DesktopContext,
    second: &DesktopContext,
) -> Result<String, &'static str> {
    if first.renderer_instance != second.renderer_instance
        || first.generation != second.generation
        || first.context_cursor != second.context_cursor
        || first.route_kind != second.route_kind
        || first.visible_thread_id != second.visible_thread_id
    {
        return Err("created task observations were not consecutive and identical");
    }
    if !is_canonical_task_route(&first.route_kind) {
        return Err("created task did not reach a canonical task route");
    }
    let created = first
        .visible_thread_id
        .as_deref()
        .ok_or("created task id is missing")?;
    if !valid_canonical_thread_id(created) || created == caller_thread_id {
        return Err("created task id is invalid or still names the caller task");
    }
    Ok(created.to_string())
}

fn validate_marker_node<'a>(
    nodes: &'a [AccessibilityNode],
    node: &'a AccessibilityNode,
) -> Result<&'a Bounds, DesktopContextError> {
    if !matches!(node.role.as_str(), "group" | "grouping" | "panel")
        || node.description.as_deref() != Some(MARKER_DESCRIPTION)
        || node.child_count != 0
        || !marker_actions_are_noninteractive(node)
        || node.value.is_some()
        || node.supports_editable_text
        || node
            .states
            .iter()
            .any(|state| matches!(state.as_str(), "editable" | "focusable" | "focused"))
    {
        return Err(DesktopContextError::Invalid(
            "desktop context marker signature is invalid",
        ));
    }
    if node.depth == 0 || node.depth > 12 {
        return Err(DesktopContextError::Invalid(
            "desktop context marker depth is invalid",
        ));
    }
    let mut parent_index = node.parent_index;
    let mut remaining = 12_usize;
    let mut saw_application = false;
    let mut saw_document = false;
    let mut top_level_frame = None;
    while let Some(index) = parent_index {
        if remaining == 0 {
            return Err(DesktopContextError::Invalid(
                "desktop context marker ancestry is too deep",
            ));
        }
        remaining -= 1;
        let parent = nodes
            .iter()
            .find(|candidate| candidate.index == index)
            .ok_or(DesktopContextError::Invalid(
                "desktop context marker ancestry is broken",
            ))?;
        saw_application |= parent.role == "application";
        saw_document |= matches!(parent.role.as_str(), "document web" | "web document");
        if parent.role == "frame" {
            let frame_parent_index = parent.parent_index.ok_or(DesktopContextError::Invalid(
                "desktop context top-level frame ancestry is broken",
            ))?;
            let frame_parent = nodes
                .iter()
                .find(|candidate| candidate.index == frame_parent_index)
                .ok_or(DesktopContextError::Invalid(
                    "desktop context top-level frame ancestry is broken",
                ))?;
            if frame_parent.role == "application" && top_level_frame.replace(parent).is_some() {
                return Err(DesktopContextError::Invalid(
                    "desktop context marker has multiple top-level frames",
                ));
            }
        }
        parent_index = parent.parent_index;
    }
    if !saw_application || !saw_document {
        return Err(DesktopContextError::Invalid(
            "desktop context marker ancestry is not app-owned",
        ));
    }
    let frame = top_level_frame.ok_or(DesktopContextError::Invalid(
        "desktop context marker has no top-level app frame",
    ))?;
    frame.bounds.as_ref().ok_or(DesktopContextError::Invalid(
        "desktop context top-level frame has no bounds",
    ))
}

fn marker_actions_are_noninteractive(node: &AccessibilityNode) -> bool {
    node.actions.is_empty() || marker_actions_are_metadata_only(&node.actions)
}

/// The marker may expose no action at all, two unnamed metadata actions, or the
/// exact Chromium metadata pair. Every other shape leaves the marker directly
/// activatable, reordered, localized, or ambiguous, and fails closed.
fn marker_actions_are_metadata_only(actions: &[AccessibilityAction]) -> bool {
    if actions.len() != 2 {
        return false;
    }
    if !actions.iter().enumerate().all(|(index, action)| {
        action.index == index as i32
            && action.description.is_empty()
            && action.keybinding.is_empty()
    }) {
        return false;
    }
    let names = actions
        .iter()
        .map(|action| action.name.as_str())
        .collect::<Vec<_>>();
    names.iter().all(|name| name.is_empty()) || names == MARKER_CHROMIUM_ACTION_NAMES
}

fn validate_payload(payload: &MarkerPayload) -> Result<(), DesktopContextError> {
    if payload.schema_version != 1
        || payload.state != "ready"
        || !valid_uuid(&payload.renderer_instance)
        || payload.generation == 0
        || !valid_route_kind(&payload.route_kind)
        || !valid_component(&payload.route_token, MAX_CONTEXT_COMPONENT_BYTES)
        || payload
            .visible_thread_id
            .as_deref()
            .is_some_and(|value| !valid_thread_token(value))
    {
        return Err(DesktopContextError::Invalid(
            "desktop context payload contract is invalid",
        ));
    }
    Ok(())
}

fn valid_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn valid_route_kind(value: &str) -> bool {
    matches!(
        value,
        "chatgpt-thread"
            | "client-local-thread"
            | "home"
            | "local-thread"
            | "new-thread-panel"
            | "other"
            | "remote-thread"
            | "task-settings"
    )
}

fn is_source_task_route(value: &str) -> bool {
    is_canonical_task_route(value) || value == "task-settings"
}

fn is_canonical_task_route(value: &str) -> bool {
    matches!(value, "chatgpt-thread" | "local-thread" | "remote-thread")
}

fn valid_thread_token(value: &str) -> bool {
    valid_component(value, 128)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.'))
}

fn valid_component(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value.chars().all(|character| !character.is_control())
}

fn bound_context_cursor(marker_name: &str, bounds: &DesktopContextBounds) -> String {
    let mut hasher = Sha256::new();
    hasher.update(CONTEXT_CURSOR_DOMAIN_V2);
    hasher.update((marker_name.len() as u64).to_be_bytes());
    hasher.update(marker_name.as_bytes());
    hasher.update(bounds.x.to_be_bytes());
    hasher.update(bounds.y.to_be_bytes());
    hasher.update(bounds.width.to_be_bytes());
    hasher.update(bounds.height.to_be_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn desktop_context_error_message(error: &DesktopContextError) -> &'static str {
    match error {
        DesktopContextError::Pending => {
            "The desktop context marker is navigation-pending and must not authorize input."
        }
        DesktopContextError::Missing => {
            "The exact PID-scoped accessibility tree exposed no desktop context marker."
        }
        DesktopContextError::Duplicate => {
            "The exact PID-scoped accessibility tree exposed multiple desktop context markers."
        }
        DesktopContextError::Invalid(reason) => reason,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CALLER: &str = "00dc7289-3600-7000-8000-000000000001";

    fn meta(value: serde_json::Value) -> Meta {
        Meta::from(value.as_object().cloned().unwrap_or_default())
    }

    fn node(index: u32, parent_index: Option<u32>, depth: u32, role: &str) -> AccessibilityNode {
        AccessibilityNode {
            index,
            parent_index,
            depth,
            object_ref: format!(":1.1/{index}"),
            role: role.to_string(),
            name: None,
            description: None,
            child_count: 0,
            bounds: None,
            states: Vec::new(),
            actions: Vec::new(),
            value: None,
            text: None,
            supports_editable_text: false,
        }
    }

    fn encoded_marker(generation: u64, visible_thread_id: Option<&str>) -> String {
        let payload = json!({
            "schema_version": 1,
            "renderer_instance": "11111111-2222-4333-8444-555555555555",
            "generation": generation,
            "state": "ready",
            "route_kind": "local-thread",
            "route_token": visible_thread_id.unwrap_or("home"),
            "visible_thread_id": visible_thread_id,
        });
        format!(
            "{MARKER_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap())
        )
    }

    fn window_bounds(x: i32, y: i32, width: u32, height: u32) -> WindowBounds {
        WindowBounds {
            x: Some(x),
            y: Some(y),
            width,
            height,
        }
    }

    fn target_window_bounds() -> WindowBounds {
        window_bounds(66, 32, 3_774, 2_051)
    }

    fn target_bounds() -> DesktopContextBounds {
        DesktopContextBounds::from_window_bounds(Some(&target_window_bounds())).unwrap()
    }

    fn atspi_bounds(x: i32, y: i32, width: i32, height: i32) -> Bounds {
        Bounds {
            x,
            y,
            width,
            height,
        }
    }

    fn marker_node(
        index: u32,
        parent_index: u32,
        depth: u32,
        marker_name: &str,
    ) -> AccessibilityNode {
        let mut marker = node(index, Some(parent_index), depth, "panel");
        marker.name = Some(marker_name.to_string());
        marker.description = Some(MARKER_DESCRIPTION.to_string());
        marker
    }

    fn tree(marker_name: &str) -> Vec<AccessibilityNode> {
        let mut application = node(0, None, 0, "application");
        application.child_count = 1;
        let mut frame = node(1, Some(0), 1, "frame");
        frame.bounds = Some(atspi_bounds(66, 32, 3_774, 2_051));
        frame.child_count = 1;
        let mut document = node(2, Some(1), 2, "document web");
        document.child_count = 1;
        let mut section = node(3, Some(2), 3, "section");
        section.child_count = 1;
        let marker = marker_node(4, 3, 4, marker_name);
        vec![application, frame, document, section, marker]
    }

    fn two_frame_tree(first_marker: &str, second_marker: &str) -> Vec<AccessibilityNode> {
        let mut nodes = tree(first_marker);
        nodes[0].child_count = 2;
        let mut frame = node(5, Some(0), 1, "frame");
        frame.bounds = Some(atspi_bounds(1_660, 680, 408, 400));
        frame.child_count = 1;
        let mut document = node(6, Some(5), 2, "document web");
        document.states.push("focused".to_string());
        document.child_count = 1;
        let mut section = node(7, Some(6), 3, "section");
        section.child_count = 1;
        let mut marker = marker_node(8, 7, 4, second_marker);
        marker.actions = vec![
            AccessibilityAction {
                index: 0,
                name: String::new(),
                description: String::new(),
                keybinding: String::new(),
            },
            AccessibilityAction {
                index: 1,
                name: String::new(),
                description: String::new(),
                keybinding: String::new(),
            },
        ];
        nodes.extend([frame, document, section, marker]);
        nodes
    }

    /// The metadata pair the live Chromium marker exposes: index 0 is
    /// `clickAncestor`, index 1 is `showContextMenu`, and both descriptions and
    /// keybindings are empty.
    fn chromium_marker_actions() -> Vec<AccessibilityAction> {
        vec![
            AccessibilityAction {
                index: 0,
                name: "clickAncestor".to_string(),
                description: String::new(),
                keybinding: String::new(),
            },
            AccessibilityAction {
                index: 1,
                name: "showContextMenu".to_string(),
                description: String::new(),
                keybinding: String::new(),
            },
        ]
    }

    /// The unnamed metadata pair that a toolkit reports when it does not answer
    /// the indexed action-name read.
    fn unnamed_marker_actions() -> Vec<AccessibilityAction> {
        vec![
            AccessibilityAction {
                index: 0,
                name: String::new(),
                description: String::new(),
                keybinding: String::new(),
            },
            AccessibilityAction {
                index: 1,
                name: String::new(),
                description: String::new(),
                keybinding: String::new(),
            },
        ]
    }

    fn tree_with_marker_actions(
        marker_name: &str,
        actions: Vec<AccessibilityAction>,
    ) -> Vec<AccessibilityNode> {
        let mut nodes = tree(marker_name);
        nodes[4].actions = actions;
        nodes
    }

    #[test]
    fn request_metadata_copies_only_a_valid_canonical_thread_id() {
        let value =
            meta(json!({"threadId": CALLER, "x-codex-turn-metadata": {"secret": "ignored"}}));
        assert_eq!(request_thread_id(&value).unwrap(), CALLER);
        assert!(matches!(
            request_thread_id(&meta(json!({}))),
            Err(DesktopContextStatusCode::CallerMetadataMissing)
        ));
        assert!(matches!(
            request_thread_id(&meta(json!({"threadId": "client-new-thread:fake"}))),
            Err(DesktopContextStatusCode::CallerMetadataInvalid)
        ));
    }

    #[test]
    fn ready_marker_returns_a_stable_cursor_and_exact_match() {
        let first = inspect_desktop_context(
            &tree(&encoded_marker(7, Some(CALLER))),
            &meta(json!({"threadId": CALLER})),
            Some(&target_window_bounds()),
        );
        let second = inspect_desktop_context(
            &tree(&encoded_marker(7, Some(CALLER))),
            &meta(json!({"threadId": CALLER})),
            Some(&target_window_bounds()),
        );
        assert!(first.available);
        assert_eq!(first.matches_caller, Some(true));
        assert_eq!(first.context_cursor, second.context_cursor);
        let changed = inspect_desktop_context(
            &tree(&encoded_marker(8, Some(CALLER))),
            &meta(json!({"threadId": CALLER})),
            Some(&target_window_bounds()),
        );
        assert_ne!(first.context_cursor, changed.context_cursor);
    }

    #[test]
    fn marker_redaction_removes_payload_and_nonce_from_returned_nodes() {
        let marker = encoded_marker(7, Some(CALLER));
        let mut nodes = tree(&marker);
        let context = parse_desktop_context(&nodes, &target_bounds()).unwrap();
        assert!(context.context_cursor.len() == 64);

        redact_desktop_context_markers(&mut nodes);
        let serialized = serde_json::to_string(&nodes).unwrap();
        assert!(!serialized.contains("11111111-2222-4333-8444-555555555555"));
        assert!(!serialized.contains(&marker));
        assert!(serialized.contains("codex-linux-desktop-context:v1:<redacted>"));
    }

    #[test]
    fn pending_duplicate_and_spoofed_markers_fail_closed() {
        let pending = tree(&format!(
            "{MARKER_PREFIX}pending:11111111-2222-4333-8444-555555555555:3"
        ));
        assert!(matches!(
            parse_desktop_context(&pending, &target_bounds()),
            Err(DesktopContextError::Pending)
        ));

        let mut duplicate = tree(&encoded_marker(3, Some(CALLER)));
        let mut second = duplicate[4].clone();
        second.index = 9;
        second.object_ref = ":1.1/9".to_string();
        duplicate.push(second);
        assert!(matches!(
            parse_desktop_context(&duplicate, &target_bounds()),
            Err(DesktopContextError::Duplicate)
        ));

        let mut spoofed = tree(&encoded_marker(3, Some(CALLER)));
        spoofed[4].actions.push(AccessibilityAction {
            index: 0,
            name: "click".to_string(),
            description: String::new(),
            keybinding: String::new(),
        });
        assert!(matches!(
            parse_desktop_context(&spoofed, &target_bounds()),
            Err(DesktopContextError::Invalid(_))
        ));
    }

    #[test]
    fn malformed_payload_and_broken_ancestry_fail_closed() {
        let malformed = tree(&format!("{MARKER_PREFIX}not-base64"));
        assert!(matches!(
            parse_desktop_context(&malformed, &target_bounds()),
            Err(DesktopContextError::Invalid(_))
        ));

        let mut broken = tree(&encoded_marker(3, Some(CALLER)));
        broken[4].parent_index = Some(99);
        assert!(matches!(
            parse_desktop_context(&broken, &target_bounds()),
            Err(DesktopContextError::Invalid(_))
        ));
    }

    #[test]
    fn exact_window_bounds_select_one_valid_renderer_and_bind_the_cursor() {
        let marker = encoded_marker(3, Some(CALLER));
        let nodes = two_frame_tree(&marker, &marker);
        let full = parse_desktop_context(&nodes, &target_bounds()).unwrap();
        let auxiliary_bounds =
            DesktopContextBounds::from_window_bounds(Some(&window_bounds(1_660, 680, 408, 400)))
                .unwrap();
        let auxiliary = parse_desktop_context(&nodes, &auxiliary_bounds).unwrap();
        assert_eq!(full.visible_thread_id.as_deref(), Some(CALLER));
        assert_eq!(auxiliary.visible_thread_id.as_deref(), Some(CALLER));
        assert_ne!(full.context_cursor, auxiliary.context_cursor);

        let moved =
            DesktopContextBounds::from_window_bounds(Some(&window_bounds(67, 32, 3_774, 2_051)))
                .unwrap();
        assert!(matches!(
            parse_desktop_context(&nodes, &moved),
            Err(DesktopContextError::Invalid(_))
        ));
    }

    #[test]
    fn bounds_cursor_canonicalization_is_versioned_and_byte_stable() {
        assert_eq!(
            bound_context_cursor("marker", &target_bounds()),
            "3f497b22727cdb3bd6c62f7872ab98fbe1b2f0923424d0d915636d2e607eb5b1"
        );
    }

    #[test]
    fn malformed_auxiliary_marker_and_same_frame_duplicates_fail_closed() {
        let marker = encoded_marker(3, Some(CALLER));
        let malformed = two_frame_tree(&marker, &format!("{MARKER_PREFIX}not-base64"));
        assert!(matches!(
            parse_desktop_context(&malformed, &target_bounds()),
            Err(DesktopContextError::Invalid(_))
        ));

        let mut duplicate = two_frame_tree(&marker, &marker);
        let mut extra = duplicate[4].clone();
        extra.index = 9;
        extra.object_ref = ":1.1/9".to_string();
        duplicate.push(extra);
        assert!(matches!(
            parse_desktop_context(&duplicate, &target_bounds()),
            Err(DesktopContextError::Duplicate)
        ));
    }

    #[test]
    fn missing_or_invalid_compositor_bounds_fail_closed() {
        assert!(matches!(
            DesktopContextBounds::from_window_bounds(None),
            Err(DesktopContextError::Invalid(_))
        ));
        assert!(matches!(
            DesktopContextBounds::from_window_bounds(Some(&window_bounds(0, 0, 0, 10))),
            Err(DesktopContextError::Invalid(_))
        ));
        let mut missing_x = target_window_bounds();
        missing_x.x = None;
        assert!(matches!(
            DesktopContextBounds::from_window_bounds(Some(&missing_x)),
            Err(DesktopContextError::Invalid(_))
        ));
        let mut missing_y = target_window_bounds();
        missing_y.y = None;
        assert!(matches!(
            DesktopContextBounds::from_window_bounds(Some(&missing_y)),
            Err(DesktopContextError::Invalid(_))
        ));
        assert!(matches!(
            DesktopContextBounds::from_window_bounds(Some(&window_bounds(
                0,
                0,
                i32::MAX as u32 + 1,
                10,
            ))),
            Err(DesktopContextError::Invalid(_))
        ));
        let unavailable = inspect_desktop_context(
            &tree(&encoded_marker(3, Some(CALLER))),
            &meta(json!({"threadId": CALLER})),
            None,
        );
        assert!(!unavailable.available);
        assert!(matches!(
            unavailable.status_code,
            DesktopContextStatusCode::Invalid
        ));
    }

    #[test]
    fn source_new_and_stable_context_rules_bind_the_exact_task_transition() {
        let source =
            parse_desktop_context(&tree(&encoded_marker(3, Some(CALLER))), &target_bounds())
                .unwrap();
        validate_source_context(&source, &source.context_cursor, CALLER).unwrap();
        assert!(validate_source_context(&source, "stale", CALLER).is_err());

        let mut settings_tree = tree(&encoded_marker(4, Some(CALLER)));
        let settings_payload = json!({
            "schema_version": 1,
            "renderer_instance": "11111111-2222-4333-8444-555555555555",
            "generation": 4,
            "state": "ready",
            "route_kind": "task-settings",
            "route_token": "/settings/appearance",
            "visible_thread_id": CALLER,
        });
        settings_tree[4].name = Some(format!(
            "{MARKER_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&settings_payload).unwrap())
        ));
        let settings = parse_desktop_context(&settings_tree, &target_bounds()).unwrap();
        validate_source_context(&settings, &settings.context_cursor, CALLER).unwrap();
        assert!(stable_created_thread_id(CALLER, &settings, &settings).is_err());

        let client_id = "client-new-thread:created";
        let mut client_tree = tree(&encoded_marker(4, Some(client_id)));
        let client_payload = json!({
            "schema_version": 1,
            "renderer_instance": "11111111-2222-4333-8444-555555555555",
            "generation": 4,
            "state": "ready",
            "route_kind": "client-local-thread",
            "route_token": client_id,
            "visible_thread_id": client_id,
        });
        client_tree[4].name = Some(format!(
            "{MARKER_PREFIX}{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&client_payload).unwrap())
        ));
        let next = parse_desktop_context(&client_tree, &target_bounds()).unwrap();
        validate_new_task_context(&source, &next, CALLER).unwrap();

        let unrelated = parse_desktop_context(
            &tree(&encoded_marker(
                4,
                Some("00dc7289-3600-7000-8000-000000000004"),
            )),
            &target_bounds(),
        )
        .unwrap();
        assert!(validate_new_task_context(&source, &unrelated, CALLER).is_err());

        let created = "00dc7289-3600-7000-8000-000000000004";
        let first =
            parse_desktop_context(&tree(&encoded_marker(5, Some(created))), &target_bounds())
                .unwrap();
        let second =
            parse_desktop_context(&tree(&encoded_marker(5, Some(created))), &target_bounds())
                .unwrap();
        assert_eq!(
            stable_created_thread_id(CALLER, &first, &second).unwrap(),
            created
        );
        assert!(stable_created_thread_id(created, &first, &second).is_err());
    }

    #[test]
    fn missing_or_mismatched_context_redacts_thread_identifiers() {
        let missing = inspect_desktop_context(
            &[node(0, None, 0, "application")],
            &meta(json!({"threadId": CALLER})),
            Some(&target_window_bounds()),
        );
        assert!(!missing.available);
        assert!(matches!(missing.status_code, DesktopContextStatusCode::Missing));
        assert_eq!(missing.caller_thread_id, None);
        assert_eq!(missing.visible_thread_id, None);
        assert_eq!(missing.route_token, None);
        assert_eq!(missing.context_cursor, None);

        let other_thread = "00dc7289-3600-7000-8000-000000000004";
        let mismatched = inspect_desktop_context(
            &tree(&encoded_marker(9, Some(other_thread))),
            &meta(json!({"threadId": CALLER})),
            Some(&target_window_bounds()),
        );
        assert!(mismatched.available);
        assert_eq!(mismatched.matches_caller, Some(false));
        assert_eq!(mismatched.route_kind.as_deref(), Some("local-thread"));
        assert_eq!(mismatched.caller_thread_id, None);
        assert_eq!(mismatched.visible_thread_id, None);
        assert_eq!(mismatched.route_token, None);
        assert_eq!(mismatched.context_cursor, None);
    }

    #[test]
    fn observed_chromium_context_menu_metadata_pair_is_accepted() {
        let marker = encoded_marker(7, Some(CALLER));
        let nodes = tree_with_marker_actions(&marker, chromium_marker_actions());
        let context = parse_desktop_context(&nodes, &target_bounds()).unwrap();
        assert_eq!(context.visible_thread_id.as_deref(), Some(CALLER));
        assert_eq!(context.route_kind, "local-thread");

        let ready = inspect_desktop_context(
            &nodes,
            &meta(json!({"threadId": CALLER})),
            Some(&target_window_bounds()),
        );
        assert!(ready.available);
        assert!(matches!(ready.status_code, DesktopContextStatusCode::Ready));
        assert_eq!(ready.matches_caller, Some(true));
        assert_eq!(ready.visible_thread_id.as_deref(), Some(CALLER));
    }

    #[test]
    fn unnamed_metadata_action_pair_is_still_accepted() {
        let marker = encoded_marker(7, Some(CALLER));
        let nodes = tree_with_marker_actions(&marker, unnamed_marker_actions());
        let context = parse_desktop_context(&nodes, &target_bounds()).unwrap();
        assert_eq!(context.visible_thread_id.as_deref(), Some(CALLER));
    }

    #[test]
    fn marker_action_shapes_other_than_the_metadata_pairs_fail_closed() {
        let marker = encoded_marker(3, Some(CALLER));

        // A real direct click on the marker is never acceptable.
        let direct_click = vec![AccessibilityAction {
            index: 0,
            name: "click".to_string(),
            description: String::new(),
            keybinding: String::new(),
        }];
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, direct_click),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        // The Chromium pair may not carry a direct click in either slot.
        let mut click_first = chromium_marker_actions();
        click_first[0].name = "click".to_string();
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, click_first),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        let mut click_last = chromium_marker_actions();
        click_last[1].name = "click".to_string();
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, click_last),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        // The pair order is fixed: clickAncestor is index 0.
        let reordered = vec![
            AccessibilityAction {
                index: 0,
                name: "showContextMenu".to_string(),
                description: String::new(),
                keybinding: String::new(),
            },
            AccessibilityAction {
                index: 1,
                name: "clickAncestor".to_string(),
                description: String::new(),
                keybinding: String::new(),
            },
        ];
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, reordered),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        // A keybinding or a description makes the metadata shape ambiguous.
        let mut keyed = chromium_marker_actions();
        keyed[1].keybinding = "Menu".to_string();
        assert!(matches!(
            parse_desktop_context(&tree_with_marker_actions(&marker, keyed), &target_bounds()),
            Err(DesktopContextError::Invalid(_))
        ));

        let mut described = chromium_marker_actions();
        described[0].description = "Activates the ancestor".to_string();
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, described),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        // A half-named pair matches neither supported shape.
        let mut half_named = chromium_marker_actions();
        half_named[1].name = String::new();
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, half_named),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        // The reported indices must match the action positions.
        let mut misindexed = chromium_marker_actions();
        misindexed[0].index = 1;
        misindexed[1].index = 0;
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, misindexed),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));

        // An extra action alongside the pair is not the observed shape.
        let mut extended = chromium_marker_actions();
        extended.push(AccessibilityAction {
            index: 2,
            name: "click".to_string(),
            description: String::new(),
            keybinding: String::new(),
        });
        assert!(matches!(
            parse_desktop_context(
                &tree_with_marker_actions(&marker, extended),
                &target_bounds()
            ),
            Err(DesktopContextError::Invalid(_))
        ));
    }
}
