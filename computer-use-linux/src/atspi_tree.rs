use crate::diagnostics::hydrate_session_bus_env;
use anyhow::{anyhow, bail, Context, Result};
use atspi::{
    proxy::{
        accessible::{AccessibleProxy, ObjectRefExt},
        action::ActionProxy,
        editable_text::EditableTextProxy,
        proxy_ext::{Proxies, ProxyExt},
        text::TextProxy,
    },
    CoordType, ObjectRef, ObjectRefOwned, Role, State, StateSet,
};
// Direct dependency (p2p feature off) — see Cargo.toml for why we bypass
// atspi's "connection" re-export.
use atspi_connection::AccessibilityConnection;
use futures_util::{stream, StreamExt};
use schemars::JsonSchema;
use serde::Serialize;
use std::{collections::{BTreeSet, HashMap, VecDeque}, future::Future, sync::Mutex, time::Duration};
use tokio::time::{sleep, sleep_until, timeout, timeout_at, Instant};
use zbus::{
    fdo::DBusProxy,
    names::{BusName, UniqueName},
    zvariant::{ObjectPath, OwnedObjectPath},
};

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct AccessibleAppSummary {
    pub object_ref: String,
    pub name: Option<String>,
    pub pid: Option<u32>,
    pub role: String,
    pub child_count: i32,
    pub bounds: Option<Bounds>,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct AccessibilityNode {
    pub index: u32,
    pub parent_index: Option<u32>,
    pub depth: u32,
    pub object_ref: String,
    pub role: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub child_count: i32,
    pub bounds: Option<Bounds>,
    pub states: Vec<String>,
    pub actions: Vec<AccessibilityAction>,
    pub value: Option<AccessibilityValue>,
    pub text: Option<AccessibilityText>,
    pub supports_editable_text: bool,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct AccessibilityAction {
    pub index: i32,
    pub name: String,
    pub description: String,
    pub keybinding: String,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct AccessibilityValue {
    pub current: f64,
    pub minimum: f64,
    pub maximum: f64,
    pub minimum_increment: f64,
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct AccessibilityText {
    pub character_count: i32,
    pub caret_offset: Option<i32>,
    pub content: Option<String>,
    pub truncated: bool,
    pub selections: Vec<AccessibilityTextSelection>,
}

#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct AccessibilityTextSelection {
    pub start_offset: i32,
    pub end_offset: i32,
}

/// The complete editable text, caret and selection state used as the
/// compare-and-swap baseline for a target-owned bulk edit. The snapshot
/// readback is deliberately not reused: it is capped at 4096 characters and
/// cannot prove an exact draft.
#[derive(Debug, Clone)]
pub struct EditableTextState {
    pub content: String,
    pub character_count: i32,
    pub caret_offset: Option<i32>,
    pub selections: Vec<AccessibilityTextSelection>,
}

// Scoped to an individual asynchronous test task; never compiled into the
// desktop backend. These let transaction tests exercise failed AT-SPI reads
// without sending input to a real editor.
#[cfg(test)]
tokio::task_local! {
    pub(crate) static TEST_EDITABLE_TEXT_STATE: std::result::Result<EditableTextState, String>;
    pub(crate) static TEST_ACCESSIBLE_FOCUS: bool;
    pub(crate) static TEST_ACCESSIBLE_SELECTION: bool;
}

#[derive(Debug, Clone)]
pub struct ActionInvocation {
    pub action_index: i32,
    pub action_name: Option<String>,
    pub ok: bool,
}

#[derive(Debug, Clone)]
pub enum ValueSetInvocation {
    Numeric { value: f64 },
    EditableText { outcome: EditableTextSetOutcome },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditableTextSetOutcome {
    Verified,
    MismatchAfterDeadline,
    ReadbackFailed,
    ReadbackTimedOut,
    PasswordUnverifiable,
}

pub const MAX_TEXT_READBACK_CHARS: i32 = 4096;
const EDITABLE_TEXT_READ_CHUNK_UNITS: usize = 4096;
const EDITABLE_TEXT_VERIFY_TIMEOUT: Duration = Duration::from_secs(1);
const EDITABLE_TEXT_VERIFY_INTERVAL: Duration = Duration::from_millis(50);
const MAX_TEXT_SELECTIONS: i32 = 8;

/// A raw AT-SPI selection count that can be bound exactly: unreadable-shape
/// evidence fails the read. Counts above the supported bound are rejected,
/// never silently truncated into an "exact" baseline.
fn validate_selection_count(count: i32) -> Result<usize> {
    if !(0..=MAX_TEXT_SELECTIONS).contains(&count) {
        return Err(anyhow!(
            "AT-SPI reported {count} selections, outside the supported maximum of {MAX_TEXT_SELECTIONS}"
        ));
    }
    Ok(count as usize)
}

fn validate_editable_character_count(count: i32, maximum: usize) -> Result<i32> {
    if count < 0 {
        return Err(anyhow!(
            "AT-SPI returned a negative character count; the draft cannot be bound exactly"
        ));
    }
    if count as usize > maximum || count as usize > MAX_EDITABLE_TEXT_CHARS {
        return Err(anyhow!(
            "the editable text is {count} characters, exceeding the safe readback limit"
        ));
    }
    Ok(count)
}

// Keep the caret and every selection in one fallible observation. A failed
// accessibility call must never become an apparently empty selection.
async fn read_text_selection_state<C, CF, N, NF, S, SF>(
    character_count: i32,
    read_caret: C,
    read_count: N,
    read_selection: S,
) -> Result<(Option<i32>, Vec<AccessibilityTextSelection>)>
where
    C: FnOnce() -> CF,
    CF: Future<Output = Result<i32>>,
    N: FnOnce() -> NF,
    NF: Future<Output = Result<i32>>,
    S: Fn(i32) -> SF,
    SF: Future<Output = Result<(i32, i32)>>,
{
    let caret_offset = Some(
        read_caret()
            .await
            .context("failed to read the AT-SPI caret offset")?,
    );
    let selection_count = validate_selection_count(
        read_count()
            .await
            .context("failed to read the AT-SPI selection count")?,
    )?;
    let mut selections = Vec::new();
    for index in 0..selection_count {
        let (start_offset, end_offset) = read_selection(index as i32)
            .await
            .context("failed to read an AT-SPI selection")?;
        if start_offset < 0 || end_offset < start_offset || end_offset > character_count {
            return Err(anyhow!(
                "AT-SPI returned an invalid selection ({start_offset}..{end_offset}) for a {character_count}-character draft"
            ));
        }
        selections.push(AccessibilityTextSelection {
            start_offset,
            end_offset,
        });
    }
    Ok((caret_offset, selections))
}

/// Full editable-text reads used by the bulk transaction must fit the same
/// host payload ceiling as the staged text itself.
pub const MAX_EDITABLE_TEXT_CHARS: usize = 1024 * 1024;
const MAX_ACTIONS_PER_OBJECT: i32 = 64;
const ACTION_QUERY_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_SNAPSHOT_MAX_NODES: usize = 1_000;
// Larger trees are opt-in; the default and the 10-second deadline stay unchanged.
const HARD_SNAPSHOT_MAX_NODES: usize = 10_000;
const DEFAULT_SNAPSHOT_MAX_DEPTH: u32 = 32;
const HARD_SNAPSHOT_MAX_DEPTH: u32 = 64;
const CHILD_READ_CONCURRENCY: usize = 16;
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(10);
/// Time past `SNAPSHOT_TIMEOUT` for the node being read to finish; a node still
/// reading after it is dropped and the tree is returned truncated.
const SNAPSHOT_HARD_GRACE: Duration = Duration::from_secs(2);
const MAX_DISCOVERY_ROOTS: usize = 256;
const ROOT_MATCH_CHILD_LIMIT: usize = 8;
const MAX_DISCOVERY_CHILD_READS: usize = MAX_DISCOVERY_ROOTS * ROOT_MATCH_CHILD_LIMIT;

fn snapshot_child_read_budgets(max_nodes: usize) -> (usize, usize, usize) {
    (MAX_DISCOVERY_ROOTS, MAX_DISCOVERY_CHILD_READS, max_nodes)
}

pub fn snapshot_limits(
    requested_max_nodes: Option<usize>,
    requested_max_depth: Option<u32>,
) -> (usize, u32) {
    (
        requested_max_nodes
            .unwrap_or(DEFAULT_SNAPSHOT_MAX_NODES)
            .clamp(1, HARD_SNAPSHOT_MAX_NODES),
        requested_max_depth
            .unwrap_or(DEFAULT_SNAPSHOT_MAX_DEPTH)
            .min(HARD_SNAPSHOT_MAX_DEPTH),
    )
}

struct BoundedTraversal<T> {
    queue: VecDeque<T>,
    attempted: usize,
    max_items: usize,
    /// Set once an enqueue had to drop offered items for lack of capacity.
    dropped: bool,
}

impl<T> BoundedTraversal<T> {
    fn new(max_items: usize) -> Self {
        Self {
            queue: VecDeque::new(),
            attempted: 0,
            max_items,
            dropped: false,
        }
    }

    fn enqueue(&mut self, items: impl IntoIterator<Item = T>) {
        let capacity = self.remaining_capacity();
        let mut items = items.into_iter();
        self.queue.extend(items.by_ref().take(capacity));
        if items.next().is_some() {
            self.dropped = true;
        }
    }

    fn pop(&mut self) -> Option<T> {
        if self.attempted >= self.max_items {
            return None;
        }
        let item = self.queue.pop_front()?;
        self.attempted += 1;
        Some(item)
    }

    /// Count items that were read outside the queue.
    fn spend(&mut self, items: usize) {
        self.attempted = self.attempted.saturating_add(items);
    }

    fn remaining_capacity(&self) -> usize {
        self.max_items
            .saturating_sub(self.attempted.saturating_add(self.queue.len()))
    }

    /// Drop pending and earlier dropped work, keeping the spent budget, so the
    /// rest of the budget goes to the subtree enqueued next.
    fn narrow(&mut self) {
        self.queue.clear();
        self.dropped = false;
    }

    /// True when the budget stopped work that was actually offered. `enqueue`
    /// is the only gate: it never exceeds `remaining_capacity`, so
    /// `attempted + queue.len() <= max_items` always holds and the queue can
    /// never be non-empty at the attempt cap. Dropped items are the whole story.
    fn truncated(&self) -> bool {
        self.dropped
    }
}

fn bounded_child_count(reported: i32, limit: usize) -> usize {
    usize::try_from(reported).unwrap_or_default().min(limit)
}

struct IndexedReadBatch<T> {
    items: Vec<T>,
    attempted: usize,
    /// True when a child was not attempted or its indexed read failed.
    incomplete: bool,
}

impl<T> IndexedReadBatch<T> {
    fn all_failed(&self) -> bool {
        self.attempted > 0 && self.items.is_empty()
    }
}

async fn fetch_indexed_up_to<T, E, F, Fut>(
    reported: i32,
    limit: usize,
    remaining_attempts: &mut usize,
    fetch: F,
) -> IndexedReadBatch<T>
where
    F: Fn(i32) -> Fut,
    Fut: Future<Output = std::result::Result<T, E>>,
{
    let attempt_count = bounded_child_count(reported, limit).min(*remaining_attempts);
    *remaining_attempts = (*remaining_attempts).saturating_sub(attempt_count);
    let end_index = i32::try_from(attempt_count).unwrap_or(i32::MAX);

    let items: Vec<T> = stream::iter(0..end_index)
        .map(fetch)
        .buffered(CHILD_READ_CONCURRENCY)
        .filter_map(|result| async move { result.ok() })
        .collect()
        .await;

    let incomplete = attempt_count < usize::try_from(reported).unwrap_or_default()
        || items.len() != attempt_count;
    IndexedReadBatch {
        items,
        attempted: attempt_count,
        incomplete,
    }
}

async fn children_up_to(
    proxy: &AccessibleProxy<'_>,
    limit: usize,
    remaining_attempts: &mut usize,
) -> zbus::Result<IndexedReadBatch<ObjectRefOwned>> {
    if limit == 0 || *remaining_attempts == 0 {
        // Budget already spent: stay I/O-free. `incomplete` is false here because
        // nothing was asked of the parent; callers that already hold the node's
        // child_count (snapshot_tree_inner) derive truncation from that instead.
        return Ok(IndexedReadBatch {
            items: Vec::new(),
            attempted: 0,
            incomplete: false,
        });
    }

    let child_count = proxy.child_count().await?;
    Ok(
        fetch_indexed_up_to(child_count, limit, remaining_attempts, |index| {
            child_at_index(proxy, index)
        })
        .await,
    )
}

async fn child_at_index(proxy: &AccessibleProxy<'_>, index: i32) -> zbus::Result<ObjectRefOwned> {
    // WebKit sockets return a well-known bus name. atspi's ObjectRef decoder
    // only accepts unique names, so resolve the wire reference before using it.
    let (name, path): (String, OwnedObjectPath) =
        proxy.inner().call("GetChildAtIndex", &(index,)).await?;
    if path.as_str() == "/org/a11y/atspi/null" {
        return Ok(ObjectRef::Null.into());
    }
    match BusName::try_from(name)? {
        BusName::Unique(name) => Ok(ObjectRef::new_owned(name, path)),
        name => {
            let owner = DBusProxy::new(proxy.inner().connection())
                .await?
                .get_name_owner(name)
                .await?;
            Ok(ObjectRef::new_owned(owner, path))
        }
    }
}

pub async fn list_accessible_apps(limit: usize) -> Result<Vec<AccessibleAppSummary>> {
    let conn = connect().await?;
    let mut remaining_child_reads = limit;
    let roots = registry_children(&conn, limit, &mut remaining_child_reads).await?;
    let dbus = DBusProxy::new(conn.connection()).await.ok();
    let mut apps = Vec::new();

    for object_ref in roots.into_iter().take(limit) {
        if let Ok(proxy) = open_accessible(&conn, &object_ref).await {
            apps.push(read_app_summary(&proxy, &object_ref, dbus.as_ref()).await);
        }
    }

    Ok(apps)
}

#[derive(Debug, Clone)]
pub(crate) struct AccessibilitySnapshot {
    pub nodes: Vec<AccessibilityNode>,
    /// True when the read was constrained to an app, pid, or window target.
    pub scoped: bool,
    /// The pid every root belongs to, when roots were matched by pid. None
    /// when they were matched by app name alone or not filtered at all: those
    /// roots can belong to any app, so no single pid describes the tree.
    pub root_pid: Option<u32>,
    pub app_filter_matched: bool,
    /// True when limits, deadlines, or failed reads left elements unread.
    pub truncated: bool,
    /// Name of the AT-SPI window uniquely matched across the selected roots.
    pub window_scope: Option<String>,
    pub window_scope_error: Option<&'static str>,
    /// True when no application had the requested name and the roots were
    /// found through a window title that contains it. The tree then holds
    /// only those windows of an application the caller did not name.
    pub matched_by_window_title: bool,
}

impl AccessibilitySnapshot {
    fn withheld_window(note: &'static str, truncated: bool) -> Self {
        Self {
            nodes: Vec::new(),
            scoped: true,
            root_pid: None,
            app_filter_matched: false,
            truncated,
            window_scope: None,
            window_scope_error: Some(note),
            matched_by_window_title: false,
        }
    }
}

pub async fn snapshot_tree(
    app_name_or_bundle_identifier: Option<&str>,
    target_pid: Option<u32>,
    max_nodes: usize,
    max_depth: u32,
) -> Result<Vec<AccessibilityNode>> {
    Ok(snapshot_accessibility_tree(
        app_name_or_bundle_identifier,
        target_pid,
        WindowTreeTarget::App,
        None,
        TreeLimits {
            max_nodes,
            max_depth,
            visible_only: false,
            wake_page: false,
        },
    )
    .await?
    .nodes)
}

/// What a window the compositor listed gives to find its app by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AppLookup {
    /// The window title, compared with the names of windows.
    Title(String),
    /// The class or app id of a window without a title, compared with the
    /// names of applications.
    App(String),
}

/// How much of the tree a snapshot reads.
#[derive(Debug, Clone, Copy)]
pub(crate) struct TreeLimits {
    pub max_nodes: usize,
    pub max_depth: u32,
    /// Below a web page, read only the controls and headings that are on
    /// screen, when the app answers AT-SPI Collection queries.
    pub visible_only: bool,
    /// Ask a Chromium window that shows no page for it. That turns on its
    /// accessibility until it exits, which slows pages that change a lot.
    pub wake_page: bool,
}

#[derive(Clone, Copy)]
pub(crate) enum WindowTreeTarget<'a> {
    App,
    Title(&'a str),
    Untitled,
}

impl<'a> WindowTreeTarget<'a> {
    pub(crate) fn from_request(window_id_requested: bool, title: Option<&'a str>) -> Self {
        match title {
            Some(title) => Self::Title(title),
            None if window_id_requested => Self::Untitled,
            None => Self::App,
        }
    }

    pub(crate) fn diagnostic(self) -> Option<&'static str> {
        matches!(self, Self::Untitled).then_some(WindowScopeError::Untitled.note())
    }
}

/// Read the accessibility tree of the matching app roots. With
/// `window_title`, an app root is read through the window whose name matches
/// it, with associated popups and dialogs where the toolkit exposes them beside it.
/// `window_lookup` is taken from a window the compositor listed: it
/// finds the window's app when `target_pid` owns no root, or when the window
/// has no pid and there is no app name to go by.
pub(crate) async fn snapshot_accessibility_tree(
    app_name_or_bundle_identifier: Option<&str>,
    target_pid: Option<u32>,
    window: WindowTreeTarget<'_>,
    window_lookup: Option<&AppLookup>,
    limits: TreeLimits,
) -> Result<AccessibilitySnapshot> {
    let window_title = match window {
        WindowTreeTarget::App => None,
        WindowTreeTarget::Title(title) => Some(title),
        WindowTreeTarget::Untitled => {
            return Ok(AccessibilitySnapshot::withheld_window(
                WindowScopeError::Untitled.note(),
                false,
            ));
        }
    };
    snapshot_with_pid_policy(
        app_name_or_bundle_identifier,
        target_pid,
        false,
        window_title,
        window_lookup,
        limits,
    )
    .await
}

/// Security-sensitive semantic transactions may not fall back to another app.
pub async fn snapshot_tree_for_exact_pid(
    target_pid: u32,
    max_nodes: usize,
    max_depth: u32,
) -> Result<Vec<AccessibilityNode>> {
    Ok(
        snapshot_with_pid_policy(None, Some(target_pid), true, None, None, TreeLimits { max_nodes, max_depth, visible_only: false, wake_page: false })
            .await?
            .nodes,
    )
}

/// Whether an exact-tree snapshot is complete enough to prove uniqueness.
/// A truncated tree may omit a second frame or menu with the same label, so
/// callers that select by title must refuse it.
pub(crate) fn require_complete_snapshot(snapshot: &AccessibilitySnapshot) -> Result<()> {
    if snapshot.truncated {
        bail!("the target window accessibility tree is incomplete");
    }
    Ok(())
}

/// A Sublime frame/menu target needs a complete tree to prove exactly one
/// frame shows the document. A partial tree is not evidence that no other
/// frame with the same title exists.
pub async fn snapshot_tree_for_exact_pid_complete(
    target_pid: u32,
    max_nodes: usize,
    max_depth: u32,
) -> Result<Vec<AccessibilityNode>> {
    let snapshot = snapshot_with_pid_policy(None, Some(target_pid), true, None, None, TreeLimits { max_nodes, max_depth, visible_only: false, wake_page: false })
        .await?;
    require_complete_snapshot(&snapshot)?;
    Ok(snapshot.nodes)
}

pub(crate) struct NativeFrameEntryFocus {
    pub frame_ref: String,
    pub focused: bool,
}

/// Observe the native toolbars of one process's top-level frames without
/// entering a renderer document or an embedded accessibility subtree.
pub(crate) async fn native_frame_entry_focus(
    target_pid: u32,
    matches_title: impl Fn(&str) -> bool,
) -> Result<Vec<NativeFrameEntryFocus>> {
    timeout(SNAPSHOT_TIMEOUT, async {
        let conn = connect().await?;
        let (mut registry_budget, mut filter_budget, mut child_budget) =
            snapshot_child_read_budgets(1_024);
        let (roots, registry_incomplete) = registry_children_with_completeness(
            &conn, MAX_DISCOVERY_ROOTS, &mut registry_budget,
        ).await?;
        let selected = select_roots(
            &conn, roots, None, Some(target_pid), None, &mut filter_budget,
        ).await;
        anyhow::ensure!(!registry_incomplete && !selected.incomplete && selected.pid == Some(target_pid),
            "the native frame roots are incomplete for the exact process");

        let mut entries = Vec::new();
        for root_ref in selected.roots {
            let root = open_accessible(&conn, &root_ref).await?;
            anyhow::ensure!(child_budget > 0, "the native frame read budget was exhausted");
            let frames = children_up_to(&root, 128, &mut child_budget).await?;
            anyhow::ensure!(!frames.incomplete, "the process's native frames are incomplete");
            for frame_ref in frames.items {
                let frame = open_accessible(&conn, &frame_ref).await?;
                if !matches!(frame.get_role().await?, atspi::Role::Frame | atspi::Role::Window) {
                    continue;
                }
                if !matches_title(&frame.name().await?) {
                    continue;
                }
                drop(frame);
                entries.extend(native_toolbar_entries(&conn, frame_ref, &mut child_budget).await?);
            }
        }
        Ok(entries)
    }).await.context("the native frame focus observation timed out")?
}

async fn native_toolbar_entries(
    conn: &AccessibilityConnection,
    frame_ref: ObjectRefOwned,
    child_budget: &mut usize,
) -> Result<Vec<NativeFrameEntryFocus>> {
    use atspi::Role;

    let frame_id = object_ref_id(&frame_ref);
    let mut pending = vec![(frame_ref, false, 0_u8)];
    let mut entries = Vec::new();
    while let Some((node_ref, in_toolbar, depth)) = pending.pop() {
        let node = open_accessible(conn, &node_ref).await?;
        let role = node.get_role().await?;
        if role == Role::Entry && in_toolbar {
            entries.push(NativeFrameEntryFocus {
                frame_ref: frame_id.clone(),
                focused: node.get_state().await?.contains(atspi::State::Focused),
            });
            continue;
        }
        // Chrome wraps the toolbar and omnibox in native panels. Expanding
        // only these containers excludes document and embedded web content.
        if depth != 0 && !matches!(role, Role::Panel | Role::Filler | Role::Grouping | Role::ToolBar) {
            continue;
        }
        anyhow::ensure!(depth < 12 && *child_budget > 0, "the native toolbar read budget was exhausted");
        let children = children_up_to(&node, 128, child_budget).await?;
        anyhow::ensure!(!children.incomplete, "the frame's native toolbar controls are incomplete");
        let in_toolbar = in_toolbar || role == Role::ToolBar;
        pending.extend(children.items.into_iter().map(|child| (child, in_toolbar, depth + 1)));
    }
    Ok(entries)
}

/// A bulk-edit target needs a complete tree to prove its selectors are
/// unique and to bind the editor to the chosen window. A partial tree is not
/// evidence that no matching editor or window exists elsewhere.
pub async fn snapshot_tree_for_exact_text_window(
    target_pid: u32,
    window_title: &str,
    max_nodes: usize,
    max_depth: u32,
) -> Result<Vec<AccessibilityNode>> {
    if window_title.trim().is_empty() {
        bail!("the exact target window has no title");
    }
    let snapshot = snapshot_with_pid_policy(
        None, Some(target_pid), true, Some(window_title), None, TreeLimits { max_nodes, max_depth, visible_only: false, wake_page: false },
    ).await?;
    if let Some(note) = snapshot.window_scope_error {
        bail!("{note}");
    }
    if snapshot.truncated || snapshot.root_pid != Some(target_pid) {
        bail!("the target window accessibility tree is incomplete");
    }
    Ok(snapshot.nodes)
}

async fn snapshot_with_pid_policy(
    app_name_or_bundle_identifier: Option<&str>,
    target_pid: Option<u32>,
    require_target_pid: bool,
    window_title: Option<&str>,
    window_lookup: Option<&AppLookup>,
    limits: TreeLimits,
) -> Result<AccessibilitySnapshot> {
    let (max_nodes, max_depth) = snapshot_limits(Some(limits.max_nodes), Some(limits.max_depth));
    let limits = TreeLimits {
        max_nodes,
        max_depth,
        ..limits
    };
    // Traversal stops at the deadline and returns what it read, marked truncated.
    // The outer timeout only bounds app discovery, which runs before any node
    // is read; the traversal itself ends by `stop_reading` plus the grace.
    let stop_reading = Instant::now() + SNAPSHOT_TIMEOUT;
    timeout(
        SNAPSHOT_TIMEOUT + SNAPSHOT_HARD_GRACE + SNAPSHOT_HARD_GRACE,
        snapshot_tree_inner(
            app_name_or_bundle_identifier,
            target_pid,
            require_target_pid,
            window_title
                .map(str::trim)
                .filter(|title| !title.is_empty()),
            window_lookup,
            limits,
            stop_reading,
        ),
    )
    .await
    .context("AT-SPI snapshot could not find its target before the deadline")?
}

async fn snapshot_tree_inner(
    app_name_or_bundle_identifier: Option<&str>,
    target_pid: Option<u32>,
    require_target_pid: bool,
    window_title: Option<&str>,
    window_lookup: Option<&AppLookup>,
    limits: TreeLimits,
    stop_reading: Instant,
) -> Result<AccessibilitySnapshot> {
    let TreeLimits {
        max_nodes,
        max_depth,
        visible_only,
        wake_page,
    } = limits;
    let conn = connect().await?;
    // App discovery is bounded independently so a tiny requested tree still
    // finds a target registered after the first accessibility root.
    let (mut remaining_registry_reads, mut remaining_filter_reads, mut remaining_traversal_reads) =
        snapshot_child_read_budgets(max_nodes);
    let (roots, registry_incomplete) = registry_children_with_completeness(
        &conn,
        MAX_DISCOVERY_ROOTS,
        &mut remaining_registry_reads,
    )
    .await?;
    let selected_roots = select_roots(
        &conn,
        roots,
        app_name_or_bundle_identifier,
        target_pid,
        window_lookup,
        &mut remaining_filter_reads,
    )
    .await;
    if require_target_pid && selected_roots.pid != target_pid {
        bail!("the exact target process has no matching accessibility root");
    }
    let scoped = selected_roots.scoped || window_title.is_some();
    let root_pid = selected_roots.pid;
    let app_filter_matched = selected_roots.app_filter_matched;
    let window_needle = selected_roots.window_needle;
    let mut truncated = registry_incomplete || selected_roots.incomplete;
    let (roots, mut scoped_children, window_scope) = if let Some(title) = window_title {
        let matched = if truncated {
            Err(WindowScopeError::Incomplete)
        } else {
            timeout_at(
                stop_reading,
                select_window_root(&conn, selected_roots.roots, title, &mut remaining_filter_reads),
            )
            .await
            .unwrap_or(Err(WindowScopeError::Incomplete))
        };
        match matched {
            Ok(window) => (vec![window.root], Some(window.children), Some(window.name)),
            Err(error) => return Ok(AccessibilitySnapshot::withheld_window(
                error.note(), error == WindowScopeError::Incomplete,
            )),
        }
    } else {
        (selected_roots.roots, None, None)
    };
    if scoped && wake_page {
        wake_pages(&conn, &roots).await;
    }
    let mut nodes = Vec::new();
    let mut traversal = BoundedTraversal::new(max_nodes);

    traversal.enqueue(
        roots
            .into_iter()
            .map(|object_ref| (object_ref, 0_u32, None)),
    );

    // Each node's reads may run past `stop_reading` by the grace, never more: a
    // slow action query (up to ACTION_QUERY_TIMEOUT) near the deadline cuts the
    // tree there instead of losing it to the outer timeout.
    let node_cutoff = stop_reading + SNAPSHOT_HARD_GRACE;
    while let Some((object_ref, depth, parent_index)) = traversal.pop() {
        if Instant::now() >= stop_reading {
            truncated = true;
            break;
        }
        let index = nodes.len() as u32;
        let remaining = traversal.remaining_capacity();
        let read = timeout_at(node_cutoff, async {
            let Ok(proxy) = open_accessible(&conn, &object_ref).await else {
                return None;
            };
            let node = read_node(&proxy, &object_ref, index, parent_index, depth).await;
            let cut;
            if visible_only && scoped_children.is_none() && depth < max_depth && remaining > 0 && node.child_count > 0 {
                if let Some(found) = visible_in_page(&proxy, &object_ref).await {
                    // A control that hangs must not take the time of what comes
                    // after the page, such as the browser's toolbar.
                    let now = Instant::now();
                    let half = now + stop_reading.saturating_duration_since(now) / 2;
                    let (controls, cut) =
                        read_in_page(conn.connection(), &node, found, remaining, half).await;
                    return Some((node, Vec::new(), cut, controls));
                }
            }
            let child_refs = if depth >= max_depth || remaining == 0 {
                // Depth or node cap reached: any child this node reports is unread.
                cut = node.child_count > 0;
                Vec::new()
            } else if let Some(children) = scoped_children.take() {
                // This list already belongs to the one selected root.
                cut = false;
                children
            } else {
                match children_up_to(&proxy, remaining, &mut remaining_traversal_reads).await {
                    Ok(batch) => {
                        // A read-budget cut inside the fetch reports `incomplete`; an
                        // already-exhausted budget returns the I/O-free empty batch, so
                        // fall back to the child_count read_node already fetched.
                        cut = batch.incomplete || (batch.attempted == 0 && node.child_count > 0);
                        match (depth, window_needle.as_deref()) {
                            (0, Some(needle)) => {
                                windows_titled(&conn, batch.items, needle).await
                            }
                            _ => batch.items,
                        }
                    }
                    Err(_) => {
                        cut = true;
                        Vec::new()
                    },
                }
            };
            Some((
                node,
                child_refs,
                cut,
                Vec::<AccessibilityNode>::new(),
            ))
        })
        .await;
        let Ok(read) = read else {
            truncated = true;
            break;
        };
        let Some((node, child_refs, cut, controls)) = read else {
            truncated = true;
            continue;
        };
        truncated |= cut;
        nodes.push(node);
        traversal.spend(controls.len());
        nodes.extend(controls);

        traversal.enqueue(
            child_refs
                .into_iter()
                .map(|child| (child, depth + 1, Some(index))),
        );
    }
    truncated |= traversal.truncated();

    Ok(AccessibilitySnapshot {
        nodes,
        scoped,
        root_pid,
        app_filter_matched,
        truncated,
        window_scope,
        window_scope_error: None,
        matched_by_window_title: window_needle.is_some(),
    })
}

const COLLECTION: &str = "org.a11y.atspi.Collection";
const MATCH_ALL: i32 = 1;
const MATCH_ANY: i32 = 2;
const SORT_CANONICAL: u32 = 1;
/// What a person can act on in a page, and the headings that say where. A
/// query carries 128 role bits, so newer roles such as PushButtonMenu cannot
/// be asked for.
const PAGE_ROLES: &[Role] = &[
    Role::Link,
    Role::Button,
    Role::ToggleButton,
    Role::Entry,
    Role::PasswordText,
    Role::CheckBox,
    Role::RadioButton,
    Role::ComboBox,
    Role::Slider,
    Role::SpinButton,
    Role::PageTab,
    Role::MenuItem,
    Role::CheckMenuItem,
    Role::RadioMenuItem,
    Role::Heading,
];
/// Options of a list box and rows of a tree. A bulleted list has the same role
/// but cannot be selected.
const PAGE_OPTION_ROLES: &[Role] = &[Role::ListItem, Role::TreeItem];

/// Set bits as the 32-bit words AT-SPI sends state and role sets in.
fn bit_words<const WORDS: usize>(bits: impl IntoIterator<Item = u32>) -> Vec<i32> {
    let mut words = [0_u32; WORDS];
    for bit in bits {
        words[(bit / 32) as usize] |= 1 << (bit % 32);
    }
    words.into_iter().map(u32::cast_signed).collect()
}

/// Descendants of `object_ref` that have every one of `states` and any of
/// `roles` (any role when empty), in one call. None when the app has no
/// Collection interface or refuses the query.
async fn matching_descendants(
    conn: &zbus::Connection,
    object_ref: &ObjectRefOwned,
    states: &[State],
    roles: &[Role],
) -> Option<Vec<ObjectRefOwned>> {
    let rule = (
        bit_words::<2>(states.iter().map(|state| (*state as u64).trailing_zeros())),
        MATCH_ALL,
        HashMap::<&str, &str>::new(),
        MATCH_ALL,
        bit_words::<4>(roles.iter().map(|role| *role as u32)),
        if roles.is_empty() {
            MATCH_ALL
        } else {
            MATCH_ANY
        },
        Vec::<&str>::new(),
        MATCH_ALL,
        false,
    );
    let reply = conn
        .call_method(
            object_ref.name().map(UniqueName::as_str),
            object_ref.path(),
            Some(COLLECTION),
            "GetMatches",
            &(rule, SORT_CANONICAL, 0_i32, true),
        )
        .await
        .ok()?;
    let found: Vec<(String, OwnedObjectPath)> = reply.body().deserialize().ok()?;
    Some(
        found
            .into_iter()
            .filter_map(|(name, path)| {
                let name = UniqueName::try_from(name).ok()?;
                Some(ObjectRef::new_owned(name, path))
            })
            .collect(),
    )
}

/// The controls and headings of a web page that are on screen, and all of its
/// text fields: which one text belongs in depends on those out of view too. A
/// long article has thousands of elements, and walking to these takes seconds.
/// None when this is no web page, or the page cannot be asked and has to be
/// walked. A page that shows only text has none of them.
async fn visible_in_page(
    proxy: &AccessibleProxy<'_>,
    object_ref: &ObjectRefOwned,
) -> Option<Vec<ObjectRefOwned>> {
    if role_number(proxy).await != Some(Role::DocumentWeb as u32) {
        return None;
    }
    let conn = proxy.inner().connection();
    let options = [State::Showing, State::Selectable];
    // A rich text editor is often a plain section that can be edited. So is
    // every paragraph in it, but only the editor takes the focus.
    let fields = [State::Editable, State::Focusable];
    let (controls, options, fields) = tokio::join!(
        matching_descendants(conn, object_ref, &[State::Showing], PAGE_ROLES),
        matching_descendants(conn, object_ref, &options, PAGE_OPTION_ROLES),
        matching_descendants(conn, object_ref, &fields, &[]),
    );
    let mut found = controls?;
    // A query that failed must not pass for a page without fields.
    for item in options?.into_iter().chain(fields?) {
        if !found.contains(&item) {
            found.push(item);
        }
    }
    found.retain(|item| item != object_ref);
    Some(found)
}

/// How long one control of a page may take to answer. A busy page stalls for
/// well under a second.
const PAGE_ITEM_TIMEOUT: Duration = Duration::from_secs(2);

/// Reads what `visible_in_page` found below `page`, at most `limit` nodes, and
/// says whether something was left out. Nothing below them is read, so they
/// need not wait for each other, and one that hangs costs only itself.
async fn read_in_page(
    conn: &zbus::Connection,
    page: &AccessibilityNode,
    found: Vec<ObjectRefOwned>,
    limit: usize,
    stop_reading: Instant,
) -> (Vec<AccessibilityNode>, bool) {
    let mut cut = found.len() > limit;
    let read = |item: ObjectRefOwned| async move {
        let proxy = item.as_accessible_proxy(conn).await.ok()?;
        let node = read_node(&proxy, &item, 0, Some(page.index), page.depth + 1).await;
        let editor = if is_editable(&node) {
            editor_around(conn, page, &item).await
        } else {
            None
        };
        Some((node, editor))
    };
    let read_all = |items: Vec<ObjectRefOwned>| async move {
        let mut done: Vec<_> = stream::iter(items.into_iter().enumerate())
            .map(|(at, item)| async move {
                let stop = stop_reading.min(Instant::now() + PAGE_ITEM_TIMEOUT);
                (at, timeout_at(stop, read(item)).await)
            })
            .buffer_unordered(CHILD_READ_CONCURRENCY)
            .collect()
            .await;
        done.sort_by_key(|(at, _)| *at);
        let late = done.iter().any(|(_, read)| read.is_err());
        let nodes: Vec<_> = done
            .into_iter()
            .filter_map(|(_, read)| read.ok().flatten())
            .collect();
        (nodes, late)
    };
    let (tops, late) = read_all(found.into_iter().take(limit).collect()).await;
    cut |= late;
    let mut inside: HashMap<String, Vec<AccessibilityNode>> = HashMap::new();
    let mut unread: Vec<ObjectRefOwned> = Vec::new();
    let known: BTreeSet<String> = tops
        .iter()
        .map(|(node, _)| node.object_ref.clone())
        .collect();
    let mut order = Vec::new();
    for (node, editor) in tops {
        let Some(editor) = editor else {
            order.push(node);
            continue;
        };
        let id = object_ref_id(&editor);
        if !known.contains(&id) && !inside.contains_key(&id) {
            unread.push(editor);
        }
        inside.entry(id).or_default().push(node);
    }
    if !unread.is_empty() {
        let (editors, late) = read_all(unread).await;
        cut |= late;
        order.extend(editors.into_iter().map(|(node, _)| node));
    }
    let mut nodes = Vec::new();
    for mut node in order {
        let at = page.index + 1 + nodes.len() as u32;
        let parts = inside.remove(&node.object_ref).unwrap_or_default();
        node.index = at;
        nodes.push(node);
        for (index, mut part) in (at + 1..).zip(parts) {
            part.index = index;
            part.parent_index = Some(at);
            part.depth += 1;
            nodes.push(part);
        }
    }
    // What is in an editor that was not read has no place.
    cut |= !inside.is_empty() || nodes.len() > limit;
    nodes.truncate(limit);
    (nodes, cut)
}

fn is_editable(node: &AccessibilityNode) -> bool {
    node.states.iter().any(|state| state == "editable")
}

/// The editor that `item` is a part of: its outermost ancestor in a row of
/// editable ones. None for a field of its own, and when the page itself is the
/// editor.
async fn editor_around(
    conn: &zbus::Connection,
    page: &AccessibilityNode,
    item: &ObjectRefOwned,
) -> Option<ObjectRefOwned> {
    let mut current = item.clone();
    let mut editor = None;
    for _ in 0..64 {
        let Ok(proxy) = current.as_accessible_proxy(conn).await else {
            break;
        };
        let Some(parent) = proxy.parent().await.ok().filter(|parent| !parent.is_null()) else {
            break;
        };
        if object_ref_id(&parent) == page.object_ref {
            return editor.filter(|_| !is_editable(page));
        }
        let editable = match parent.as_accessible_proxy(conn).await {
            Ok(proxy) => proxy
                .get_state()
                .await
                .is_ok_and(|states| states.contains(State::Editable)),
            Err(_) => false,
        };
        if !editable {
            break;
        }
        editor = Some(parent.clone());
        current = parent;
    }
    editor
}

const WAKE_TIMEOUT: Duration = Duration::from_millis(1500);
const WAKE_INTERVAL: Duration = Duration::from_millis(50);
/// Windows that showed a page or took the request for one. One that stays
/// without a page is not waited for again.
static WOKEN: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Wakes every root within one time limit, so an app that does not answer
/// cannot use up the time for the tree or keep another one asleep.
async fn wake_pages(conn: &AccessibilityConnection, roots: &[ObjectRefOwned]) {
    let wake = stream::iter(roots).for_each_concurrent(None, |root| wake_chromium(conn, root));
    let _ = timeout(WAKE_TIMEOUT, wake).await;
}

fn remember_woken(window: &ObjectRefOwned) {
    if let Ok(mut woken) = WOKEN.lock() {
        woken.insert(object_ref_id(window));
    }
}

/// Reads an object's relations, as a screen reader would. False when the call
/// fails.
async fn request_relations(conn: &zbus::Connection, object: &ObjectRefOwned) -> bool {
    conn.call_method(
        object.name().map(UniqueName::as_str),
        object.path(),
        Some("org.a11y.atspi.Accessible"),
        "GetRelationSet",
        &(),
    )
    .await
    .is_ok()
}

/// Chromium and Electron show only an empty shell of a window until a client
/// reads something a screen reader would, such as an element's relations. Do
/// that for windows without a page, and wait for it.
async fn wake_chromium(conn: &AccessibilityConnection, root: &ObjectRefOwned) {
    let bus = conn.connection();
    let Ok(app) = open_accessible(conn, root).await else {
        return;
    };
    let toolkit = async {
        let proxies = app.proxies().await.ok()?;
        let application = proxies.application().await.ok()?;
        application.toolkit_name().await.ok()
    };
    if !toolkit
        .await
        .is_some_and(|name| name.eq_ignore_ascii_case("chromium"))
    {
        return;
    }
    let mut reads = ROOT_MATCH_CHILD_LIMIT;
    let Ok(windows) = children_up_to(&app, ROOT_MATCH_CHILD_LIMIT, &mut reads).await else {
        return;
    };
    let mut asleep = Vec::new();
    for window in windows.items {
        if WOKEN
            .lock()
            .is_ok_and(|woken| woken.contains(&object_ref_id(&window)))
        {
            continue;
        }
        if page_is_read(conn, &window).await {
            remember_woken(&window);
        } else {
            asleep.push(window);
        }
    }
    if asleep.is_empty() {
        return;
    }
    request_relations(bus, root).await;
    let mut asked = Vec::new();
    for window in asleep {
        // A window that did not take the request is asked again next time.
        if request_relations(bus, &window).await {
            remember_woken(&window);
            asked.push(window);
        }
    }
    for window in &asked {
        // The page comes from another process, after the window around it.
        while matching_descendants(bus, window, &[State::Showing], PAGE_ROLES)
            .await
            .is_none_or(|found| found.is_empty())
            || !page_is_read(conn, window).await
        {
            sleep(WAKE_INTERVAL).await;
        }
    }
}

/// Whether a window's web page, if it has one, has content yet.
async fn page_is_read(conn: &AccessibilityConnection, window: &ObjectRefOwned) -> bool {
    let pages = matching_descendants(
        conn.connection(),
        window,
        &[State::Showing],
        &[Role::DocumentWeb],
    )
    .await
    .unwrap_or_default();
    let Some(page) = pages.first() else {
        return false;
    };
    match open_accessible(conn, page).await {
        Ok(proxy) => proxy.child_count().await.unwrap_or_default() > 0,
        Err(_) => false,
    }
}

/// The `(role, name)` of one direct app-root child.
async fn child_label(
    conn: &AccessibilityConnection,
    child: &ObjectRefOwned,
) -> Option<(String, Option<String>)> {
    let proxy = open_accessible(conn, child).await.ok()?;
    let role = role_name(&proxy).await;
    if role == UNKNOWN_ROLE || role.is_empty() {
        return None;
    }
    let name = proxy.name().await.ok()?;
    Some((role, optional_string(Some(name))))
}

#[derive(Debug, PartialEq, Eq)]
enum WindowScopeError {
    Untitled,
    Missing,
    Ambiguous,
    Incomplete,
}

impl WindowScopeError {
    fn note(&self) -> &'static str {
        match self {
            Self::Untitled => "The requested window has no usable title to match its accessibility subtree.",
            Self::Missing => "No accessibility window matched the requested title. The app's other content was withheld.",
            Self::Ambiguous => "More than one accessibility window matched the requested title. The app's content was withheld.",
            Self::Incomplete => "The accessibility window list was incomplete. A unique title match could not be verified.",
        }
    }
}

struct ScopedWindow {
    root: ObjectRefOwned,
    children: Vec<ObjectRefOwned>,
    name: String,
}

const MUTTER_DECORATION_APP: &str = "mutter-x11-frames";

/// Prove one window match across the selected roots before reading any subtree.
async fn select_window_root(
    conn: &AccessibilityConnection,
    roots: Vec<ObjectRefOwned>,
    title: &str,
    remaining_child_reads: &mut usize,
) -> std::result::Result<ScopedWindow, WindowScopeError> {
    let mut matched = None;
    for root in roots {
        let proxy = open_accessible(conn, &root).await.map_err(|_| WindowScopeError::Incomplete)?;
        let app_name = proxy.name().await.map_err(|_| WindowScopeError::Incomplete)?;
        if app_name == MUTTER_DECORATION_APP {
            continue;
        }
        if *remaining_child_reads == 0 {
            return Err(WindowScopeError::Incomplete);
        }
        let batch = children_up_to(&proxy, MAX_DISCOVERY_ROOTS, remaining_child_reads)
            .await.map_err(|_| WindowScopeError::Incomplete)?;
        if batch.incomplete {
            return Err(WindowScopeError::Incomplete);
        }
        let mut labels = Vec::with_capacity(batch.items.len());
        for child in &batch.items {
            labels.push(child_label(conn, child).await.ok_or(WindowScopeError::Incomplete)?);
        }
        let chosen = match window_match(&labels, title) {
            Ok(chosen) => chosen,
            Err(WindowScopeError::Missing) => continue,
            Err(error) => return Err(error),
        };
        if matched.is_some() {
            return Err(WindowScopeError::Ambiguous);
        }
        let name = labels[chosen].1.clone().ok_or(WindowScopeError::Missing)?;
        let children = batch.items.into_iter().zip(kept_beside_window(&labels, chosen))
            .filter_map(|(child, keep)| keep.then_some(child)).collect();
        matched = Some(ScopedWindow { root, children, name });
    }
    matched.ok_or(WindowScopeError::Missing)
}

/// Which app root children (`(role, name)`) stay when `chosen` is the targeted
/// window: it, and every child that is not another named top-level window.
/// GTK 3, Qt and Chromium give a top-level window the role `frame`, and
/// Chromium gives its popups the role `window`, so beside a `frame` a named
/// `window` stays. GTK 4 gives a top-level window the role `window`, so
/// beside a `window`, or a dialog of an app that has no `frame`, the other
/// named ones are the app's other windows.
fn kept_beside_window(children: &[(String, Option<String>)], chosen: usize) -> Vec<bool> {
    // GTK can export a top-level window as `application`. Only the matched
    // subtree is attributable to that window.
    let application_window = children[chosen].0 == "application";
    let window_is_top_level =
        children[chosen].0 == "window" || children.iter().all(|(role, _)| role != "frame");
    children
        .iter()
        .enumerate()
        .map(|(index, (role, name))| {
            if index == chosen {
                return true;
            }
            if application_window || role == "application" {
                return false;
            }
            !(role == "frame" || (window_is_top_level && role == "window"))
                || name.as_deref().is_none_or(|name| name.trim().is_empty())
        })
        .collect()
}

/// Read only matching windows when an app root was found through a title.
async fn windows_titled(
    conn: &AccessibilityConnection,
    children: Vec<ObjectRefOwned>,
    needle: &str,
) -> Vec<ObjectRefOwned> {
    let mut labels = Vec::with_capacity(children.len());
    for child in &children {
        labels.push(child_label(conn, child).await.unwrap_or_default());
    }
    children
        .into_iter()
        .zip(kept_for_window_needle(&labels, needle))
        .filter_map(|(child, keep)| keep.then_some(child))
        .collect()
}

/// A title match grants access only to the matching direct window subtrees.
fn kept_for_window_needle(children: &[(String, Option<String>)], needle: &str) -> Vec<bool> {
    children
        .iter()
        .map(|(role, name)| {
            is_app_child_window_role(role)
                && name.as_deref().is_some_and(|name| name.to_ascii_lowercase().contains(needle))
        })
        .collect()
}

/// Whether `name` holds `needle` (lower case) as whole words: "Google Chrome"
/// has "chrome", "ghostwriter" does not have "writer".
pub(crate) fn has_whole_name(name: &str, needle: &str) -> bool {
    let name = name.to_ascii_lowercase();
    !needle.is_empty()
        && name.match_indices(needle).any(|(start, found)| {
            !name[..start].ends_with(char::is_alphanumeric)
                && !name[start + found.len()..].starts_with(char::is_alphanumeric)
        })
}

pub(crate) fn is_window_role(role: &str) -> bool {
    matches!(role, "frame" | "window" | "dialog" | "file chooser")
}

// Only direct children of a registered app root can use the GTK window alias.
fn is_app_child_window_role(role: &str) -> bool {
    is_window_role(role) || role == "application"
}

/// Index of the one window among an app root's children (`(role, name)`)
/// that `title` names. An exact name wins, then a case-insensitive one, then
/// the one name that contains `title`, ignoring case. A tie at the first rule
/// that matches returns `None`. With no match at all, the longest name
/// that `title` starts with, followed by a decoration (` (...)` or
/// ` - ...`), wins: a compositor title such as Chromium's
/// "PlanetScale - Chromium (Profile 1)" decorates the AT-SPI frame name
/// "PlanetScale - Chromium".
fn matching_window(children: &[(String, Option<String>)], title: &str) -> Option<usize> {
    window_match(children, title).ok()
}

fn window_match(children: &[(String, Option<String>)], title: &str) -> std::result::Result<usize, WindowScopeError> {
    let windows: Vec<(usize, &str)> = children
        .iter()
        .enumerate()
        .filter(|(_, (role, _))| is_app_child_window_role(role))
        .map(|(index, (_, name))| (index, name.as_deref().unwrap_or_default().trim()))
        .collect();
    let title = title.trim();
    if title.is_empty() {
        return Err(WindowScopeError::Missing);
    }
    let lowered = title.to_lowercase();
    let rules: [&dyn Fn(&str) -> bool; 3] = [
        &|name| name == title,
        &|name| name.to_lowercase() == lowered,
        &|name| name.to_lowercase().contains(&lowered),
    ];
    for rule in rules {
        let mut matches = windows.iter().filter(|(_, name)| rule(name));
        if let Some((index, _)) = matches.next() {
            return matches.next().is_none().then_some(*index).ok_or(WindowScopeError::Ambiguous);
        }
    }
    let decorated = |name: &str| {
        let name = name.to_lowercase();
        !name.is_empty()
            && lowered.strip_prefix(&name).is_some_and(|rest| {
                rest.starts_with(" (") || rest.starts_with(" - ") || rest.starts_with(" \u{2014} ")
            })
    };
    let decorated_matches = windows.iter().filter(|(_, name)| decorated(name));
    let longest = decorated_matches
        .clone()
        .map(|(_, name)| name.len())
        .max().ok_or(WindowScopeError::Missing)?;
    let mut longest_matches = decorated_matches.filter(|(_, name)| name.len() == longest);
    let (index, _) = longest_matches.next().ok_or(WindowScopeError::Missing)?;
    longest_matches.next().is_none().then_some(*index).ok_or(WindowScopeError::Ambiguous)
}

/// Compact description of the AT-SPI element that currently holds keyboard
/// focus, used as post-input feedback for type_text/press_key.
#[derive(Debug, Clone, Serialize, JsonSchema)]
pub struct FocusedElementSummary {
    pub role: String,
    pub name: Option<String>,
    pub editable: bool,
    pub states: Vec<String>,
    /// AT-SPI `Role::Terminal`, read from the role enum rather than the
    /// localized role name. Internal routing only; not part of the output.
    #[serde(skip)]
    #[schemars(skip)]
    pub is_terminal: bool,
}

impl FocusedElementSummary {
    /// A field that takes typed text: editable, or a text-entry role.
    pub(crate) fn accepts_text(&self) -> bool {
        self.editable
            || self.states.iter().any(|state| state == "editable")
            || matches!(
                self.role.as_str(),
                "text" | "entry" | "password text" | "combo box"
            )
    }
}

const FOCUS_PROBE_MAX_NODES: usize = 400;
const FOCUS_PROBE_MAX_DEPTH: u32 = 16;

/// Find the element with the `focused` state inside the target app (by pid) or
/// across all apps. Best-effort and bounded: returns Ok(None) when no focused
/// element is reachable through AT-SPI (common for apps without accessibility
/// support, e.g. Electron without --force-renderer-accessibility).
/// Outcome of the bounded focused-element search.
#[derive(Debug, Clone)]
pub(crate) enum FocusProbe {
    Found(FocusedElementSummary),
    /// The search covered the target's whole tree and nothing holds focus.
    NoneFocused,
    /// A complete scoped search saw only window/menu chrome, no content.
    ShellOnly,
    /// A node, depth, or read limit stopped the search before it finished, so
    /// the focused element may exist past the limit.
    Incomplete,
    /// A pid was given but no AT-SPI app belongs to it (xterm, or Electron
    /// without --force-renderer-accessibility), so focus cannot be read.
    NoAccessibleApp,
}

/// Focused element in the app owning `target_pid`, or across all apps when no
/// pid is given. With a pid, only that app's tree is searched: falling back to
/// every other app would report some unrelated widget as the focus.
pub(crate) async fn probe_focused_element(target_pid: Option<u32>) -> Result<FocusProbe> {
    focused_element_probe(target_pid, target_pid.is_some()).await
}

/// The focused element in the app that owns `target_pid`, for callers that
/// only need an answer when one exists. Every non-`Found` probe result maps to
/// `None`; see [`probe_focused_element`] for the distinctions.
pub(crate) async fn focused_element_summary_in_app(
    target_pid: u32,
) -> Result<Option<FocusedElementSummary>> {
    Ok(match focused_element_probe(Some(target_pid), true).await? {
        FocusProbe::Found(summary) => Some(summary),
        _ => None,
    })
}

async fn focused_element_probe(
    target_pid: Option<u32>,
    require_scoped: bool,
) -> Result<FocusProbe> {
    let conn = connect().await?;
    Ok(focused_element_search(&conn, target_pid, require_scoped)
        .await?
        .0)
}

/// The bounded focus search. A `Found` result for a non-container element
/// also returns that element's reference.
async fn focused_element_search(
    conn: &AccessibilityConnection,
    target_pid: Option<u32>,
    require_scoped: bool,
) -> Result<(FocusProbe, Option<ObjectRefOwned>)> {
    let mut remaining_registry_reads = MAX_DISCOVERY_ROOTS;
    let roots = registry_children(conn, MAX_DISCOVERY_ROOTS, &mut remaining_registry_reads).await?;
    let mut remaining_filter_reads = MAX_DISCOVERY_CHILD_READS;
    let selected_roots = select_roots(
        conn,
        roots,
        None,
        target_pid,
        None,
        &mut remaining_filter_reads,
    )
    .await;
    if require_scoped && selected_roots.pid != target_pid {
        return Ok((FocusProbe::NoAccessibleApp, None));
    }
    focused_element_search_from(conn, selected_roots.roots, require_scoped).await
}

/// The focus search below `roots`.
async fn focused_element_search_from(
    conn: &AccessibilityConnection,
    roots: Vec<ObjectRefOwned>,
    require_scoped: bool,
) -> Result<(FocusProbe, Option<ObjectRefOwned>)> {
    let mut traversal = BoundedTraversal::new(FOCUS_PROBE_MAX_NODES);
    let mut remaining_traversal_reads = FOCUS_PROBE_MAX_NODES;
    let mut incomplete = false;
    let mut shell_only = true;
    let mut observed_nodes = 0;
    let mut focused_container = None;
    let mut depth_base = 0_u32;

    traversal.enqueue(
        roots
            .into_iter()
            .map(|object_ref| (object_ref, 0_u32, false)),
    );

    while let Some((object_ref, depth, in_menu)) = traversal.pop() {
        let Ok(proxy) = open_accessible(conn, &object_ref).await else {
            incomplete = true;
            continue;
        };
        let Ok(state) = proxy.get_state().await else {
            incomplete = true;
            continue;
        };
        observed_nodes += 1;
        let mut child_menu = false;
        if shell_only {
            match accessibility_chrome_context(&role_name(&proxy).await, in_menu) {
                Some(menu) => child_menu = menu,
                None => shell_only = false,
            }
        }
        if state.contains(atspi::State::Focused) {
            let (proxies, role) = tokio::join!(proxy.proxies(), role_number(&proxy));
            let proxies = proxies.ok();
            let is_terminal = role == Some(atspi::Role::Terminal as u32);
            let summary = FocusedElementSummary {
                role: role_name_for(&proxy, role).await,
                name: optional_string(proxy.name().await.ok()),
                editable: supports_editable_text(proxies.as_ref()).await,
                states: state_labels(state),
                is_terminal,
            };
            // Chromium can mark both a document and its contenteditable entry
            // focused. Do not stop at the ancestor before visiting the editor:
            // the focus is inside it, so the rest of the budget searches only
            // its subtree, and nodes left unread elsewhere no longer matter.
            if focus_is_container(&summary) {
                focused_container = Some(summary);
                // Only within one app: across apps a stale focused document in
                // another app must not hide the real focus.
                if require_scoped {
                    traversal.narrow();
                    // The discarded queue had spent its child reads; the subtree
                    // gets the rest of the node budget, and its depth counts from
                    // the container.
                    remaining_traversal_reads = traversal.remaining_capacity();
                    depth_base = depth;
                    incomplete = false;
                }
            } else {
                return Ok((FocusProbe::Found(summary), Some(object_ref.clone())));
            }
        }
        let remaining = traversal.remaining_capacity();
        if depth - depth_base < FOCUS_PROBE_MAX_DEPTH && remaining > 0 {
            if let Ok(batch) =
                children_up_to(&proxy, remaining, &mut remaining_traversal_reads).await
            {
                incomplete |= batch.incomplete;
                // An exhausted shared read budget takes children_up_to's
                // I/O-free path (attempted 0, incomplete false), so the node's
                // own child count has to say whether children went unread.
                // With budget left, attempted 0 just means a leaf: no read.
                if batch.attempted == 0 && remaining_traversal_reads == 0 && !incomplete {
                    incomplete = proxy.child_count().await.map_or(true, |count| count > 0);
                }
                traversal.enqueue(
                    batch
                        .items
                        .into_iter()
                        .map(|child| (child, depth + 1, child_menu)),
                );
            } else {
                incomplete = true;
            }
        } else if !incomplete {
            // Depth or node cap: any child this node reports goes unread. One
            // child-count read settles it, and only until the first cut is seen.
            incomplete = proxy.child_count().await.map_or(true, |count| count > 0);
        }
    }
    Ok((
        finish_focus_probe(
            incomplete || traversal.truncated(),
            require_scoped && shell_only && observed_nodes > 0,
            focused_container,
        ),
        None,
    ))
}

pub(crate) fn focus_is_container(element: &FocusedElementSummary) -> bool {
    !element.editable
        && !element.states.iter().any(|state| state == "editable")
        && !element.is_terminal
        && matches!(
            element.role.as_str(),
            "application"
                | "frame"
                | "window"
                | "panel"
                | "filler"
                | "section"
                | "document web"
                | "document frame"
                | "document text"
        )
}

fn finish_focus_probe(
    incomplete: bool,
    shell_only: bool,
    focused_container: Option<FocusedElementSummary>,
) -> FocusProbe {
    // A focused container is not a definitive recipient if descendants were
    // unread. Preserve uncertainty rather than reporting a non-editable field.
    if incomplete {
        FocusProbe::Incomplete
    } else if let Some(container) = focused_container {
        FocusProbe::Found(container)
    } else if shell_only {
        FocusProbe::ShellOnly
    } else {
        FocusProbe::NoneFocused
    }
}

/// Window and native menu chrome can exist without Electron renderer content.
/// This is evidence about tree coverage, not positive Electron detection.
pub(crate) fn accessibility_chrome_context(role: &str, in_menu: bool) -> Option<bool> {
    match role {
        "application" | "frame" | "window" | "panel" | "filler" | "separator" => Some(in_menu),
        "menu bar" | "menu" | "menu item" | "check menu item" | "radio menu item"
        | "tearoff menu item" => Some(true),
        // Electron's native menu buttons are exposed as buttons, not menu items.
        "button" | "push button" | "label" | "static" | "image" | "icon" if in_menu => Some(true),
        _ => None,
    }
}

pub async fn perform_action(
    object_ref_id: &str,
    requested_action: Option<&str>,
) -> Result<ActionInvocation> {
    perform_action_inner(object_ref_id, requested_action, false).await
}

pub(crate) async fn perform_named_action(
    object_ref_id: &str,
    name: &str,
) -> Result<ActionInvocation> {
    perform_action_inner(object_ref_id, Some(name), true).await
}

async fn perform_action_inner(
    object_ref_id: &str,
    requested_action: Option<&str>,
    name_only: bool,
) -> Result<ActionInvocation> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let action = proxy
        .proxies()
        .await?
        .action()
        .await
        .context("element does not expose the AT-SPI Action interface")?;
    let actions = read_actions(&action).await?;
    let action_index = if name_only {
        select_named_action_index(&actions, requested_action.unwrap_or_default())?
    } else {
        select_action_index(&actions, requested_action)?
    };
    let action_name = actions
        .get(action_index as usize)
        .map(|action| action.name.clone());
    let ok = action
        .do_action(action_index)
        .await
        .with_context(|| format!("failed to invoke AT-SPI action {action_index}"))?;

    Ok(ActionInvocation {
        action_index,
        action_name,
        ok,
    })
}

pub(crate) async fn accessible_button_is_showing(
    object_ref_id: &str,
    expected_name: &str,
) -> bool {
    matches!(
        timeout(Duration::from_millis(350), async {
            let conn = connect().await?;
            let object_ref = object_ref_from_id(object_ref_id)?;
            let proxy = open_accessible(&conn, &object_ref).await?;
            let name = proxy.name().await?;
            let states = states_from_proxy(&proxy).await;
            Ok::<_, anyhow::Error>(
                name == expected_name
                    && role_name(&proxy).await == "push button"
                    && ["enabled", "sensitive", "showing", "visible"]
                        .iter()
                        .all(|required| states.iter().any(|state| state == required)),
            )
        })
        .await,
        Ok(Ok(true))
    )
}

pub async fn wait_for_accessible_name_change(
    object_ref_id: &str,
    previous_name: &str,
    wait_bound: Duration,
) -> Result<bool> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    match timeout(wait_bound, async {
        loop {
            let current_name = proxy
                .name()
                .await
                .with_context(|| format!("failed to read AT-SPI name for {object_ref_id}"))?;
            if current_name != previous_name {
                return Ok::<_, anyhow::Error>(true);
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    {
        Ok(result) => result,
        Err(_) => Ok(false),
    }
}

pub async fn set_element_value(object_ref_id: &str, value: &str) -> Result<ValueSetInvocation> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let proxies = proxy.proxies().await?;
    set_element_value_with_proxies(&proxy, &proxies, value).await
}

async fn set_element_value_with_proxies(
    proxy: &AccessibleProxy<'_>,
    proxies: &Proxies<'_>,
    value: &str,
) -> Result<ValueSetInvocation> {
    if let Ok(numeric_value) = value.parse::<f64>() {
        if let Ok(value_proxy) = proxies.value().await {
            value_proxy
                .set_current_value(numeric_value)
                .await
                .with_context(|| {
                    format!("failed to set AT-SPI numeric value to {numeric_value}")
                })?;
            return Ok(ValueSetInvocation::Numeric {
                value: numeric_value,
            });
        }
    }

    if let Ok(editable_text) = proxies.editable_text().await {
        return set_editable_text_contents(proxy, proxies, &editable_text, value).await;
    }

    if value.parse::<f64>().is_err() && proxies.value().await.is_ok() {
        return Err(anyhow!(
            "element exposes the AT-SPI Value interface, but the requested value is not numeric"
        ));
    }

    Err(anyhow!(
        "element does not expose AT-SPI Value or EditableText interfaces"
    ))
}

async fn set_editable_text_contents(
    proxy: &AccessibleProxy<'_>,
    proxies: &Proxies<'_>,
    editable_text: &EditableTextProxy<'_>,
    value: &str,
) -> Result<ValueSetInvocation> {
    let ok = editable_text
        .set_text_contents(value)
        .await
        .context("failed to set AT-SPI editable text contents")?;
    if !ok {
        return Err(anyhow!("AT-SPI EditableText rejected the new contents"));
    }

    let outcome = verify_editable_text_contents(proxy, proxies, value).await;
    Ok(ValueSetInvocation::EditableText { outcome })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EditableTextReadbackError {
    Failed,
    TimedOut,
}

async fn readback_within<T, E>(
    deadline: Instant,
    read: impl Future<Output = std::result::Result<T, E>>,
) -> std::result::Result<T, EditableTextReadbackError> {
    timeout_at(deadline, read)
        .await
        .map_err(|_| EditableTextReadbackError::TimedOut)?
        .map_err(|_| EditableTextReadbackError::Failed)
}

async fn text_readback_matches(
    text: &TextProxy<'_>,
    requested: &str,
    deadline: Instant,
) -> std::result::Result<bool, EditableTextReadbackError> {
    let character_count = readback_within(deadline, text.character_count()).await?;
    if character_count < 0 {
        return Err(EditableTextReadbackError::Failed);
    }
    if character_count as usize == requested.chars().count() {
        return unicode_scalar_text_readback_matches(text, 0, requested, deadline).await;
    }

    let requested_utf16 = requested.encode_utf16().collect::<Vec<_>>();
    if character_count as usize != requested_utf16.len() {
        return Ok(false);
    }
    utf16_text_readback_matches(text, 0, &requested_utf16, deadline).await
}

/// Whether the text from offset `base` on starts with `requested`, with
/// offsets counted in Unicode scalars.
async fn unicode_scalar_text_readback_matches(
    text: &TextProxy<'_>,
    base: usize,
    requested: &str,
    deadline: Instant,
) -> std::result::Result<bool, EditableTextReadbackError> {
    let requested_chars = requested.chars().collect::<Vec<_>>();
    let mut offset = 0;
    while offset < requested_chars.len() {
        let end = offset
            .saturating_add(EDITABLE_TEXT_READ_CHUNK_UNITS)
            .min(requested_chars.len());
        let chunk = readback_within(
            deadline,
            text.get_text((base + offset) as i32, (base + end) as i32),
        )
        .await?;
        if !chunk
            .chars()
            .eq(requested_chars[offset..end].iter().copied())
        {
            return Ok(false);
        }
        offset = end;
    }

    Ok(true)
}

/// The same check with offsets counted in UTF-16 code units.
async fn utf16_text_readback_matches(
    text: &TextProxy<'_>,
    base: usize,
    requested: &[u16],
    deadline: Instant,
) -> std::result::Result<bool, EditableTextReadbackError> {
    let mut offset = 0;
    while offset < requested.len() {
        let mut end = offset
            .saturating_add(EDITABLE_TEXT_READ_CHUNK_UNITS)
            .min(requested.len());
        if end < requested.len() && (0xD800..=0xDBFF).contains(&requested[end - 1]) {
            end -= 1;
        }
        let chunk = readback_within(
            deadline,
            text.get_text((base + offset) as i32, (base + end) as i32),
        )
        .await?;
        if !chunk
            .encode_utf16()
            .eq(requested[offset..end].iter().copied())
        {
            return Ok(false);
        }
        offset = end;
    }

    Ok(true)
}

async fn verify_editable_text_contents(
    proxy: &AccessibleProxy<'_>,
    proxies: &Proxies<'_>,
    requested: &str,
) -> EditableTextSetOutcome {
    let deadline = Instant::now() + EDITABLE_TEXT_VERIFY_TIMEOUT;
    match readback_within(deadline, proxy.get_role()).await {
        Ok(atspi::Role::PasswordText) => return EditableTextSetOutcome::PasswordUnverifiable,
        Ok(_) => {}
        Err(EditableTextReadbackError::Failed) => {
            return EditableTextSetOutcome::ReadbackFailed;
        }
        Err(EditableTextReadbackError::TimedOut) => {
            return EditableTextSetOutcome::ReadbackTimedOut;
        }
    }
    let text = match readback_within(deadline, proxies.text()).await {
        Ok(text) => text,
        Err(EditableTextReadbackError::Failed) => {
            return EditableTextSetOutcome::ReadbackFailed;
        }
        Err(EditableTextReadbackError::TimedOut) => {
            return EditableTextSetOutcome::ReadbackTimedOut;
        }
    };

    loop {
        match text_readback_matches(&text, requested, deadline).await {
            Ok(true) => return EditableTextSetOutcome::Verified,
            Ok(false) => {}
            Err(EditableTextReadbackError::Failed) => {
                return EditableTextSetOutcome::ReadbackFailed;
            }
            Err(EditableTextReadbackError::TimedOut) => {
                return EditableTextSetOutcome::ReadbackTimedOut;
            }
        }

        let now = Instant::now();
        if now >= deadline {
            return EditableTextSetOutcome::MismatchAfterDeadline;
        }
        sleep_until((now + EDITABLE_TEXT_VERIFY_INTERVAL).min(deadline)).await;
        if Instant::now() >= deadline {
            return EditableTextSetOutcome::MismatchAfterDeadline;
        }
    }
}

/// Read the complete draft, caret and selections of an object that exposes
/// both AT-SPI `Text` and `EditableText`. A truncated, mismatched, or oversized
/// read is refused rather than treated as a baseline. This is a read-only
/// observation; the caller must still prove a target-owned conditional
/// transaction before mutating.
pub async fn read_editable_text_state(
    object_ref_id: &str,
    max_characters: usize,
) -> Result<EditableTextState> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let proxies = proxy.proxies().await?;
    let _editable_text = proxies
        .editable_text()
        .await
        .context("the resolved editor does not expose AT-SPI EditableText")?;
    read_text_state_from_proxies(&proxies, object_ref_id, max_characters).await
}

/// Read complete draft/caret/selections from any object that exposes the
/// AT-SPI Text interface. Chromium and Electron editors expose Text but not
/// EditableText; a caller may use this observation for a practical,
/// focus- and readback-checked edit even though it is not an atomic
/// target-owned transaction.
pub async fn read_accessible_text_state(
    object_ref_id: &str,
    max_characters: usize,
) -> Result<EditableTextState> {
    #[cfg(test)]
    if let Ok(result) = TEST_EDITABLE_TEXT_STATE.try_with(Clone::clone) {
        return result.map_err(anyhow::Error::msg);
    }
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let proxies = proxy.proxies().await?;
    read_text_state_from_proxies(&proxies, object_ref_id, max_characters).await
}

pub(crate) async fn read_accessible_document_uri(object_ref_id: &str) -> Result<String> {
    let connection = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let accessible = open_accessible(&connection, &object_ref).await?;
    let proxies = accessible.proxies().await?;
    Ok(proxies.document().await?.get_attribute_value("URI").await?)
}

async fn read_text_state_from_proxies(
    proxies: &atspi::proxy::proxy_ext::Proxies<'_>,
    _object_ref_id: &str,
    max_characters: usize,
) -> Result<EditableTextState> {
    let text = proxies
        .text()
        .await
        .context("the resolved editor does not expose AT-SPI Text")?;
    let character_count = validate_editable_character_count(
        text.character_count()
            .await
            .context("failed to read the AT-SPI character count")?,
        max_characters,
    )?;
    let content = if character_count == 0 {
        String::new()
    } else {
        text.get_text(0, character_count)
            .await
            .context("failed to read the complete AT-SPI editable text")?
    };
    if content.chars().count() != character_count as usize {
        return Err(anyhow!(
            "AT-SPI returned {count} characters for an object that reports {character_count}; the draft cannot be bound exactly",
            count = content.chars().count()
        ));
    }
    // Unreadable caret/selection evidence fails the read: callers must not
    // treat a suppressed failure as an empty selection at a proven position.
    let (caret_offset, selections) = read_text_selection_state(
        character_count,
        || async { text.caret_offset().await.map_err(Into::into) },
        || async { text_selection_count(&text).await.map_err(Into::into) },
        |index| {
            let text = &text;
            async move { text.get_selection(index).await.map_err(Into::into) }
        },
    ).await?;
    Ok(EditableTextState {
        content,
        character_count,
        caret_offset,
        selections,
    })
}

/// Whether the object exposes the practical Text+Component route used for
/// ordinary browser and Electron fields that do not implement EditableText.
pub async fn accessible_text_write_available(object_ref_id: &str) -> Result<bool> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let proxies = proxy.proxies().await?;
    Ok(proxies.text().await.is_ok() && proxies.component().await.is_ok())
}

pub async fn accessible_object_supports_text(object_ref_id: &str) -> Result<bool> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    Ok(proxy.proxies().await?.text().await.is_ok())
}

pub async fn accessible_object_is_focused(object_ref_id: &str) -> Result<bool> {
    #[cfg(test)]
    if let Ok(focused) = TEST_ACCESSIBLE_FOCUS.try_with(|value| *value) {
        return Ok(focused);
    }
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    Ok(proxy
        .get_state()
        .await
        .context("failed to read AT-SPI focus state")?
        .contains(atspi::State::Focused))
}

pub async fn focus_accessible_object(object_ref_id: &str) -> Result<bool> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let component = proxy
        .proxies()
        .await?
        .component()
        .await
        .context("the resolved editor does not expose AT-SPI Component")?;
    component
        .grab_focus()
        .await
        .context("AT-SPI Component.GrabFocus failed")
}

/// Set the exact insertion caret or authorized selection and verify what the
/// target actually accepted. A collapsed caret has no AT-SPI GetSelection
/// entry on Chromium, so this verifies the cleared selection. Callers verify
/// the caret offset through the full text state before delivery.
pub async fn set_accessible_text_selection(
    object_ref_id: &str,
    start_offset: i32,
    end_offset: i32,
    character_count: i32,
) -> Result<()> {
    if start_offset < 0 || end_offset < start_offset || end_offset > character_count {
        bail!("requested AT-SPI selection is outside the bound text");
    }
    #[cfg(test)]
    if let Ok(accepted) = TEST_ACCESSIBLE_SELECTION.try_with(|accepted| *accepted) {
        if accepted {
            return Ok(());
        }
        bail!("fixture selection refused");
    }
    let conn = connect().await?;
    let object_ref = object_ref_from_id(object_ref_id)?;
    let proxy = open_accessible(&conn, &object_ref)
        .await
        .with_context(|| format!("failed to open AT-SPI object {object_ref_id}"))?;
    let text = proxy
        .proxies()
        .await?
        .text()
        .await
        .context("the resolved editor does not expose AT-SPI Text")?;
    if start_offset == end_offset {
        // A zero-length SetSelection clears an existing selection on both
        // Chromium and Electron. SetCaretOffset alone does not clear a
        // selection in VS Code, so use SetSelection first and fall back only
        // when the target rejects the collapsed range.
        match text.set_selection(0, start_offset, start_offset).await {
            Ok(true) => {}
            Ok(false) | Err(_) => {
                let accepted = text
                    .set_caret_offset(start_offset)
                    .await
                    .context("failed to set the AT-SPI caret")?;
                if !accepted {
                    bail!("AT-SPI Text.SetCaretOffset was rejected");
                }
            }
        }
        let retained = text_selection_count(&text)
            .await
            .context("failed to verify the caret cleared the selection")?;
        if retained != 0 {
            bail!("the target retained a selection after the caret was set");
        }
        return Ok(());
    }
    let accepted = text
        .set_selection(0, start_offset, end_offset)
        .await
        .context("failed to set the AT-SPI selection")?;
    if !accepted {
        bail!("AT-SPI Text.SetSelection was rejected");
    }
    let actual = text
        .get_selection(0)
        .await
        .context("failed to read back the AT-SPI selection")?;
    if actual != (start_offset, end_offset) {
        bail!("the target selection changed while it was being set");
    }
    Ok(())
}

/// Characters of a mismatched readback that a failure report quotes.
const MAX_REPORTED_READBACK_CHARS: usize = 256;

/// Outcome of [`insert_text_at_focus`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FocusedTextInsert {
    /// The field reads the text at the insertion point and has the expected
    /// length.
    Verified {
        role: String,
        replaced_selection: bool,
        /// The caret is after the inserted text, where typing leaves it.
        caret_after_text: bool,
    },
    /// No text was changed. The focus is not a field this route can fill; the
    /// string says why.
    NotEditable(String),
    /// No text was changed. The focused element is a password field.
    PasswordField,
    /// The app took the edit, but the field does not read back the text at
    /// the insertion point.
    Mismatch {
        expected_count: i32,
        read_count: i32,
        /// The text read from the insertion point.
        read_text: String,
        read_truncated: bool,
    },
    ReadbackFailed,
    ReadbackTimedOut,
    /// The app refused or failed an edit call.
    EditFailed {
        reason: String,
        may_have_changed: bool,
    },
}

/// Insert `text` at the caret of the focused element in the target window,
/// through AT-SPI EditableText, and read it back. The window is the app
/// root's window named `window_title` (any title works when the app has one
/// window), and it must be active. A selection is replaced, as typing would.
/// An empty or fully selected field gets its contents set, the same call
/// set_value makes. `Err` means nothing was changed.
pub(crate) async fn insert_text_at_focus(
    target_pid: u32,
    window_title: Option<&str>,
    text: &str,
) -> Result<FocusedTextInsert> {
    let conn = connect().await?;
    insert_text_at_focus_on(&conn, target_pid, window_title, text).await
}

pub(crate) async fn insert_text_at_focus_on(
    conn: &AccessibilityConnection,
    target_pid: u32,
    window_title: Option<&str>,
    text: &str,
) -> Result<FocusedTextInsert> {
    let window = timeout(
        ACTION_QUERY_TIMEOUT,
        target_window_root(conn, target_pid, window_title),
    )
    .await
    .context("finding the target window in AT-SPI exceeded its 5-second deadline")??;
    let window = match window {
        Ok(window) => window,
        Err(reason) => return Ok(FocusedTextInsert::NotEditable(reason)),
    };
    let (probe, object_ref) = timeout(
        ACTION_QUERY_TIMEOUT,
        focused_element_search_from(conn, vec![window], true),
    )
    .await
    .context("the AT-SPI focus search exceeded its 5-second deadline")??;
    let (summary, object_ref) = match (probe, object_ref) {
        (FocusProbe::Found(summary), Some(object_ref)) => (summary, object_ref),
        (FocusProbe::Found(summary), None) => {
            return Ok(FocusedTextInsert::NotEditable(format!(
                "keyboard focus is on a {} container, not on a text field",
                summary.role
            )))
        }
        (FocusProbe::NoneFocused | FocusProbe::ShellOnly, _) => {
            return Ok(FocusedTextInsert::NotEditable(
                "no element in the target window has keyboard focus".to_string(),
            ))
        }
        (FocusProbe::Incomplete, _) => {
            return Ok(FocusedTextInsert::NotEditable(
                "the focused element was not found within the AT-SPI search limits".to_string(),
            ))
        }
        (FocusProbe::NoAccessibleApp, _) => {
            return Ok(FocusedTextInsert::NotEditable(
                "the target app exposes no AT-SPI tree".to_string(),
            ))
        }
    };
    let proxy = open_accessible(conn, &object_ref)
        .await
        .context("failed to open the focused AT-SPI element")?;
    let proxies = proxy
        .proxies()
        .await
        .context("failed to read the focused element's interfaces")?;
    insert_text_with_proxies(&proxy, &proxies, &summary, text, false).await
}

/// Insert only on the explicitly bound object. Never search for a replacement
/// focus target if this field has disappeared or lost focus.
pub(crate) async fn insert_text_at_bound_field(
    field: &AccessibilityNode,
    text: &str,
) -> Result<FocusedTextInsert> {
    let conn = connect().await?;
    let object_ref = object_ref_from_id(&field.object_ref)?;
    let proxy = open_accessible(&conn, &object_ref).await?;
    let proxies = proxy.proxies().await?;
    let summary = FocusedElementSummary {
        role: field.role.clone(),
        name: None,
        editable: field.supports_editable_text,
        states: field.states.clone(),
        is_terminal: false,
    };
    insert_text_with_proxies(&proxy, &proxies, &summary, text, true).await
}

/// The AT-SPI window of the app owning `target_pid` that matches the verified
/// compositor window, or why none can be proven to. One app root can hold
/// several windows (Chromium holds them all), and its AT-SPI focus can lag
/// behind the compositor's, so a focused field elsewhere in the app is not
/// the target. The window must be active.
async fn target_window_root(
    conn: &AccessibilityConnection,
    target_pid: u32,
    window_title: Option<&str>,
) -> Result<std::result::Result<ObjectRefOwned, String>> {
    let mut remaining_registry_reads = MAX_DISCOVERY_ROOTS;
    let roots = registry_children(conn, MAX_DISCOVERY_ROOTS, &mut remaining_registry_reads).await?;
    let mut remaining_filter_reads = MAX_DISCOVERY_CHILD_READS;
    let selected = select_roots(
        conn,
        roots,
        None,
        Some(target_pid),
        None,
        &mut remaining_filter_reads,
    )
    .await;
    if selected.pid != Some(target_pid) {
        return Ok(Err("the target app exposes no AT-SPI tree".to_string()));
    }
    let mut windows = Vec::new();
    let mut labels = Vec::new();
    let mut remaining_child_reads = MAX_DISCOVERY_CHILD_READS;
    for root in &selected.roots {
        let Ok(root) = open_accessible(conn, root).await else {
            continue;
        };
        let Ok(batch) =
            children_up_to(&root, MAX_DISCOVERY_ROOTS, &mut remaining_child_reads).await
        else {
            continue;
        };
        for child in batch.items {
            let Ok(proxy) = open_accessible(conn, &child).await else {
                continue;
            };
            let role = role_name(&proxy).await;
            if !is_window_role(&role) {
                continue;
            }
            let name = optional_string(proxy.name().await.ok());
            let active = proxy
                .get_state()
                .await
                .is_ok_and(|state| state.contains(atspi::State::Active));
            labels.push((role, name));
            windows.push((child, active));
        }
    }
    let chosen = match windows.len() {
        0 => return Ok(Err("the target app exposes no AT-SPI window".to_string())),
        1 => 0,
        count => {
            let Some(chosen) = window_title.and_then(|title| matching_window(&labels, title))
            else {
                return Ok(Err(format!(
                    "the target window could not be matched to one of the app's {count} AT-SPI windows"
                )));
            };
            chosen
        }
    };
    let (window, active) = windows.swap_remove(chosen);
    if !active {
        return Ok(Err(format!(
            "the target window's AT-SPI {} is not active, so its focus may be stale",
            labels[chosen].0
        )));
    }
    Ok(Ok(window))
}

async fn read_before_edit<T, E: std::fmt::Display>(
    deadline: Instant,
    read: impl Future<Output = std::result::Result<T, E>>,
    what: &str,
) -> Result<T> {
    match timeout_at(deadline, read).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(anyhow!("failed to read the field's {what}: {error}")),
        Err(_) => Err(anyhow!("reading the field's {what} timed out")),
    }
}

/// InsertText's length argument for `requested`. GTK and the other ATK
/// bridges count it in bytes, as the AT-SPI documentation does. Qt's bridge
/// resizes the text to that many UTF-16 code units, padding a longer text.
/// ASCII text has one length in every unit; other text needs the app's
/// toolkit, and the error explains a toolkit that cannot be read.
async fn insert_text_length(
    proxy: &AccessibleProxy<'_>,
    requested: &str,
    deadline: Instant,
) -> std::result::Result<i32, String> {
    let too_long = |_| "the text is too long for AT-SPI InsertText".to_string();
    if requested.is_ascii() {
        return i32::try_from(requested.len()).map_err(too_long);
    }
    let Some(toolkit) = toolkit_name(proxy, deadline).await else {
        return Err("the app's toolkit could not be read, and InsertText counts the length of non-ASCII text differently per toolkit".to_string());
    };
    if toolkit.trim().to_ascii_lowercase().starts_with("qt") {
        i32::try_from(requested.encode_utf16().count()).map_err(too_long)
    } else {
        i32::try_from(requested.len()).map_err(too_long)
    }
}

/// `ToolkitName` of the element's application: its `GetApplication` root, or
/// else the root on the element's own connection.
async fn toolkit_name(proxy: &AccessibleProxy<'_>, deadline: Instant) -> Option<String> {
    let connection = proxy.inner().connection();
    let application = timeout_at(deadline, proxy.get_application())
        .await
        .ok()
        .and_then(|reply| reply.ok())
        .filter(|application| !application.is_null());
    let (name, path) = match &application {
        Some(application) => (
            application.name_as_str()?.to_string(),
            application.path_as_str().to_string(),
        ),
        None => (
            proxy.inner().destination().to_string(),
            "/org/a11y/atspi/accessible/root".to_string(),
        ),
    };
    let app = atspi::proxy::application::ApplicationProxy::builder(connection)
        .destination(name)
        .ok()?
        .path(path)
        .ok()?
        .cache_properties(zbus::proxy::CacheProperties::No)
        .build()
        .await
        .ok()?;
    timeout_at(deadline, app.toolkit_name()).await.ok()?.ok()
}

async fn insert_text_with_proxies(
    proxy: &AccessibleProxy<'_>,
    proxies: &Proxies<'_>,
    summary: &FocusedElementSummary,
    requested: &str,
    bound_field: bool,
) -> Result<FocusedTextInsert> {
    let deadline = Instant::now() + ACTION_QUERY_TIMEOUT;
    let role = read_before_edit(deadline, proxy.get_role(), "role").await?;
    if role == atspi::Role::PasswordText || summary.role.to_ascii_lowercase().contains("password") {
        return Ok(FocusedTextInsert::PasswordField);
    }
    if summary.is_terminal || role == atspi::Role::Terminal {
        return Ok(FocusedTextInsert::NotEditable(
            "the focused element is a terminal".to_string(),
        ));
    }
    if matches!(role, atspi::Role::Invalid | atspi::Role::Unknown) {
        return Ok(FocusedTextInsert::NotEditable(
            "the focused element's role does not show whether it hides input".to_string(),
        ));
    }
    if !summary.states.iter().any(|state| state == "editable") {
        return Ok(FocusedTextInsert::NotEditable(format!(
            "the focused {} is not editable",
            summary.role
        )));
    }
    let Ok(editable) = proxies.editable_text().await else {
        return Ok(FocusedTextInsert::NotEditable(format!(
            "the focused {} does not expose AT-SPI EditableText",
            summary.role
        )));
    };
    let Ok(text) = proxies.text().await else {
        return Ok(FocusedTextInsert::NotEditable(format!(
            "the focused {} does not expose AT-SPI Text, so the result could not be read back",
            summary.role
        )));
    };
    let count = read_before_edit(deadline, text.character_count(), "character count").await?;
    let caret = read_before_edit(deadline, text.caret_offset(), "caret offset").await?;
    let selections =
        read_before_edit(deadline, text_selection_count(&text), "selection count").await?;
    let (start, end) = match selections {
        ..=0 => (caret, caret),
        1 => {
            let (a, b) = read_before_edit(deadline, text.get_selection(0), "selection").await?;
            (a.min(b), a.max(b))
        }
        n => {
            return Ok(FocusedTextInsert::NotEditable(format!(
                "the field has {n} selections, so the insertion point is ambiguous"
            )))
        }
    };
    if count < 0 || start < 0 || end > count {
        return Err(anyhow!(
            "the field reported an insertion point ({start}..{end}) outside its {count} characters"
        ));
    }
    if bound_field && (selections != 0 || count > MAX_TEXT_READBACK_CHARS) {
        return Ok(FocusedTextInsert::NotEditable(
            "the field has a selection or exceeds the complete readback limit".to_string(),
        ));
    }

    let replaced_selection = start < end;
    let whole_field = start == 0 && end == count;
    // Rewriting the whole field for a partial edit would flatten embedded
    // objects and formatting, so a partial edit always uses InsertText.
    let insert_length = if whole_field {
        None
    } else {
        match insert_text_length(proxy, requested, deadline).await {
            Ok(length) => Some(length),
            Err(reason) => return Ok(FocusedTextInsert::NotEditable(reason)),
        }
    };
    let untouched = read_untouched_text(&text, start, end, count, deadline).await?;
    if bound_field {
        let current = read_untouched_text(&text, start, end, count, deadline).await?;
        let caret_unchanged = read_before_edit(deadline, text.caret_offset(), "caret").await? == caret;
        let no_selections = read_before_edit(deadline, text_selection_count(&text), "selections").await? == 0;
        let count_unchanged = read_before_edit(deadline, text.character_count(), "character count").await? == count;
        let state = read_before_edit(deadline, proxy.get_state(), "focus state").await?;
        if current != untouched || !caret_unchanged || !no_selections || !count_unchanged
            || !state.contains(atspi::State::Focused) || !state.contains(atspi::State::Editable)
            || state.contains(atspi::State::Defunct)
        {
            return Ok(FocusedTextInsert::NotEditable(
                "the exact field, draft, or caret changed before insertion".to_string(),
            ));
        }
    }

    if let Some(length) = insert_length {
        if replaced_selection {
            match edit_call(editable.delete_text(start, end), "DeleteText").await {
                Ok(()) => {}
                Err(EditCallError::Refused) => {
                    return Ok(FocusedTextInsert::EditFailed {
                        reason: "the app refused to delete the selection".to_string(),
                        may_have_changed: false,
                    })
                }
                Err(EditCallError::Failed(reason)) => {
                    return Ok(FocusedTextInsert::EditFailed {
                        reason,
                        may_have_changed: true,
                    })
                }
            }
        }
        match edit_call(editable.insert_text(start, requested, length), "InsertText").await {
            Ok(()) => {}
            Err(EditCallError::Refused) => {
                return Ok(FocusedTextInsert::EditFailed {
                    reason: if replaced_selection {
                        "the app deleted the selection but refused InsertText".to_string()
                    } else {
                        "the app refused InsertText".to_string()
                    },
                    may_have_changed: replaced_selection,
                })
            }
            Err(EditCallError::Failed(reason)) => {
                return Ok(FocusedTextInsert::EditFailed {
                    reason,
                    may_have_changed: true,
                })
            }
        }
    } else {
        match edit_call(editable.set_text_contents(requested), "SetTextContents").await {
            Ok(()) => {}
            Err(EditCallError::Refused) => {
                return Ok(FocusedTextInsert::EditFailed {
                    reason: "the app refused SetTextContents".to_string(),
                    may_have_changed: false,
                })
            }
            Err(EditCallError::Failed(reason)) => {
                return Ok(FocusedTextInsert::EditFailed {
                    reason,
                    may_have_changed: true,
                })
            }
        }
    }

    verify_inserted_text(&text, start, count - (end - start), requested, &untouched, !bound_field)
        .await
        .map(|outcome| match outcome {
            InsertReadback::Verified { caret_after_text } => FocusedTextInsert::Verified {
                role: summary.role.clone(),
                replaced_selection,
                caret_after_text,
            },
            InsertReadback::Other(outcome) => outcome,
        })
}

enum EditCallError {
    /// The app answered false: it did not make the edit.
    Refused,
    /// The call failed or timed out, so the edit may have happened.
    Failed(String),
}

/// One EditableText call, bounded like the other AT-SPI calls.
async fn edit_call(
    call: impl Future<Output = zbus::Result<bool>>,
    name: &str,
) -> std::result::Result<(), EditCallError> {
    match timeout(ACTION_QUERY_TIMEOUT, call).await {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err(EditCallError::Refused),
        Ok(Err(error)) => Err(EditCallError::Failed(format!("{name} failed: {error}"))),
        Err(_) => Err(EditCallError::Failed(format!(
            "{name} did not answer within 5 seconds"
        ))),
    }
}

/// Characters on each side of the edit that a large field's readback checks.
const UNTOUCHED_SPAN_UNITS: i32 = 32;

/// The text an edit of `start..end` must leave alone, read before the edit.
#[derive(PartialEq, Eq)]
enum UntouchedText {
    /// A field of at most `MAX_TEXT_READBACK_CHARS`: everything before and
    /// after the edit.
    Whole { before: String, after: String },
    /// A larger field: the spans just before and after the edit.
    Spans {
        before: String,
        before_units: i32,
        after: String,
        after_units: i32,
    },
}

async fn read_untouched_text(
    text: &TextProxy<'_>,
    start: i32,
    end: i32,
    count: i32,
    deadline: Instant,
) -> Result<UntouchedText> {
    if count <= MAX_TEXT_READBACK_CHARS {
        return Ok(UntouchedText::Whole {
            before: read_before_edit(deadline, text.get_text(0, start), "text").await?,
            after: read_before_edit(deadline, text.get_text(end, count), "text").await?,
        });
    }
    let before_units = start.min(UNTOUCHED_SPAN_UNITS);
    let after_units = (count - end).min(UNTOUCHED_SPAN_UNITS);
    Ok(UntouchedText::Spans {
        before: read_before_edit(deadline, text.get_text(start - before_units, start), "text")
            .await?,
        before_units,
        after: read_before_edit(deadline, text.get_text(end, end + after_units), "text").await?,
        after_units,
    })
}

enum InsertReadback {
    Verified { caret_after_text: bool },
    Other(FocusedTextInsert),
}

/// Whether the field holds `requested` at `start`, `units` long in the app's
/// offsets, with the untouched text unchanged around it.
async fn edit_reads_back(
    text: &TextProxy<'_>,
    start: i32,
    units: i32,
    read_count: i32,
    requested: &str,
    untouched: &UntouchedText,
    deadline: Instant,
) -> std::result::Result<bool, EditableTextReadbackError> {
    match untouched {
        UntouchedText::Whole { before, after } => {
            let contents = readback_within(deadline, text.get_text(0, read_count)).await?;
            Ok(
                contents.len() == before.len() + requested.len() + after.len()
                    && contents.starts_with(before.as_str())
                    && contents[before.len()..].starts_with(requested)
                    && contents.ends_with(after.as_str()),
            )
        }
        UntouchedText::Spans {
            before,
            before_units,
            after,
            after_units,
        } => {
            let inserted = readback_within(deadline, text.get_text(start, start + units)).await?;
            if inserted != requested {
                return Ok(false);
            }
            let read_before =
                readback_within(deadline, text.get_text(start - before_units, start)).await?;
            let after_start = start + units;
            let read_after = readback_within(
                deadline,
                text.get_text(after_start, after_start + after_units),
            )
            .await?;
            Ok(&read_before == before && &read_after == after)
        }
    }
}

/// Poll until the edit reads back: `requested` at `start`, `kept` other
/// characters in Unicode scalars or UTF-16 code units (whichever the app
/// counts in), and the untouched text unchanged. Then put the caret after the
/// text.
async fn verify_inserted_text(
    text: &TextProxy<'_>,
    start: i32,
    kept: i32,
    requested: &str,
    untouched: &UntouchedText,
    move_caret: bool,
) -> Result<InsertReadback> {
    let deadline = Instant::now() + EDITABLE_TEXT_VERIFY_TIMEOUT;
    let scalars = requested.chars().count() as i64;
    let utf16 = requested.encode_utf16().count() as i64;
    let mut read_count = 0;
    // A read cut by the deadline after the field already read back wrong is
    // a mismatch, not a readback timeout.
    let mut mismatched = false;
    loop {
        let count = match readback_within(deadline, text.character_count()).await {
            Ok(count) => count,
            Err(EditableTextReadbackError::Failed) => {
                return Ok(InsertReadback::Other(FocusedTextInsert::ReadbackFailed))
            }
            Err(EditableTextReadbackError::TimedOut) => {
                if mismatched {
                    break;
                }
                return Ok(InsertReadback::Other(FocusedTextInsert::ReadbackTimedOut));
            }
        };
        read_count = count;
        let units = i64::from(read_count) - i64::from(kept);
        let matched = if units == scalars || units == utf16 {
            edit_reads_back(
                text,
                start,
                units as i32,
                read_count,
                requested,
                untouched,
                deadline,
            )
            .await
            .map(|matched| matched.then_some(units))
        } else {
            Ok(None)
        };
        match matched {
            Ok(Some(units)) => {
                let after = (i64::from(start) + units) as i32;
                let caret_deadline = Instant::now() + EDITABLE_TEXT_VERIFY_TIMEOUT;
                let caret_after_text =
                    match readback_within(caret_deadline, text.caret_offset()).await {
                        Ok(caret) if caret == after => true,
                        _ if move_caret => matches!(
                            readback_within(caret_deadline, text.set_caret_offset(after)).await,
                            Ok(true)
                        ),
                        _ => false,
                    };
                return Ok(InsertReadback::Verified { caret_after_text });
            }
            Ok(None) => mismatched = true,
            Err(EditableTextReadbackError::Failed) => {
                return Ok(InsertReadback::Other(FocusedTextInsert::ReadbackFailed))
            }
            Err(EditableTextReadbackError::TimedOut) => {
                if mismatched {
                    break;
                }
                return Ok(InsertReadback::Other(FocusedTextInsert::ReadbackTimedOut));
            }
        }
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        sleep_until((now + EDITABLE_TEXT_VERIFY_INTERVAL).min(deadline)).await;
        if Instant::now() >= deadline {
            break;
        }
    }

    // Quote what the field holds where the text should be.
    let wanted = scalars.max(utf16);
    let shown = wanted.min(MAX_REPORTED_READBACK_CHARS as i64);
    let read_end = (i64::from(start) + shown).min(i64::from(read_count.max(0)));
    let read_text = if read_end > i64::from(start) {
        let quote_deadline = Instant::now() + EDITABLE_TEXT_VERIFY_TIMEOUT;
        readback_within(quote_deadline, text.get_text(start, read_end as i32))
            .await
            .unwrap_or_default()
    } else {
        String::new()
    };
    let read_truncated = wanted > shown;
    Ok(InsertReadback::Other(FocusedTextInsert::Mismatch {
        expected_count: (i64::from(kept) + scalars) as i32,
        read_count,
        read_text,
        read_truncated,
    }))
}

async fn connect() -> Result<AccessibilityConnection> {
    hydrate_session_bus_env();
    AccessibilityConnection::new()
        .await
        .context("failed to connect to AT-SPI bus")
}

/// Open a fresh AT-SPI bus connection for a target-owned transaction
/// adapter. Callers must not reuse this connection as state authority.
pub(crate) async fn accessibility_connection() -> Result<AccessibilityConnection> {
    connect().await
}

/// Split an AT-SPI object reference into its bus name and object path.
pub(crate) fn object_ref_parts(object_ref_id: &str) -> Result<(&str, &str)> {
    split_object_ref_id(object_ref_id)
}

/// Open an `AccessibleProxy` for an object on the a11y bus.
///
/// We deliberately avoid `AccessibilityConnection::object_as_accessible` (the
/// `P2P` trait). For apps that advertise a peer-to-peer bus address it routes
/// reads over that socket, but for apps that don't (notably GTK4 apps such as
/// Nautilus / Text Editor / baobab, which don't implement the legacy
/// `GetApplicationBusAddress`) it falls back to a proxy built with only a path
/// and *no destination*. On the shared a11y bus that proxy can't address the
/// app and every call fails with `ServiceUnknown`, which surfaces as an empty
/// tree (`role: "unknown"`, `child_count: 0`). `as_accessible_proxy` always
/// pins the destination to the object's bus name, so it works for every app
/// regardless of P2P support. See issue #31.
async fn open_accessible<'r>(
    conn: &AccessibilityConnection,
    object_ref: &'r ObjectRefOwned,
) -> Result<AccessibleProxy<'r>, atspi::AtspiError> {
    object_ref.as_accessible_proxy(conn.connection()).await
}

async fn registry_children(
    conn: &AccessibilityConnection,
    limit: usize,
    remaining_child_reads: &mut usize,
) -> Result<Vec<ObjectRefOwned>> {
    Ok(registry_children_with_completeness(conn, limit, remaining_child_reads)
        .await?
        .0)
}

async fn registry_children_with_completeness(
    conn: &AccessibilityConnection,
    limit: usize,
    remaining_child_reads: &mut usize,
) -> Result<(Vec<ObjectRefOwned>, bool)> {
    let root = conn
        .root_accessible_on_registry()
        .await
        .context("failed to open AT-SPI registry root")?;
    let batch = children_up_to(&root, limit, remaining_child_reads)
        .await
        .context("failed to read AT-SPI registry children")?;
    if batch.all_failed() {
        return Err(anyhow!(
            "AT-SPI registry reported children, but every indexed child read failed"
        ));
    }
    Ok((batch.items, batch.incomplete))
}

struct SelectedRoots {
    roots: Vec<ObjectRefOwned>,
    scoped: bool,
    /// Set only when the roots were chosen because they belong to this pid.
    pid: Option<u32>,
    app_filter_matched: bool,
    /// Some roots could not be assigned to a process and might match the target.
    incomplete: bool,
    /// The requested name, when no application had it and the roots were
    /// found through a window title that contains it.
    window_needle: Option<String>,
}

/// Normalized app-name filter, or `None` when the caller passed nothing usable.
/// A `None` needle without a PID target means the snapshot covers the whole desktop.
fn app_name_needle(app_name_or_bundle_identifier: Option<&str>) -> Option<String> {
    app_name_or_bundle_identifier
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_ascii_lowercase())
}

async fn select_roots(
    conn: &AccessibilityConnection,
    roots: Vec<ObjectRefOwned>,
    app_name_or_bundle_identifier: Option<&str>,
    target_pid: Option<u32>,
    window_lookup: Option<&AppLookup>,
    remaining_child_reads: &mut usize,
) -> SelectedRoots {
    let needle = app_name_needle(app_name_or_bundle_identifier);
    let dbus = DBusProxy::new(conn.connection()).await.ok();
    let mut remaining = roots;
    let mut incomplete = false;

    if let Some(target_pid) = target_pid {
        let mut pid_and_filter_matches = Vec::new();
        let mut pid_matches = Vec::new();
        let mut non_pid_matches = Vec::new();

        for object_ref in remaining {
            let pid = object_ref_pid(dbus.as_ref(), &object_ref).await;
            incomplete |= pid.is_none();
            if pid == Some(target_pid) {
                if let Some(needle) = needle.as_deref() {
                    if root_matches(conn, &object_ref, needle, remaining_child_reads).await {
                        pid_and_filter_matches.push(object_ref);
                    } else {
                        pid_matches.push(object_ref);
                    }
                } else {
                    pid_matches.push(object_ref);
                }
            } else {
                non_pid_matches.push(object_ref);
            }
        }

        if !pid_and_filter_matches.is_empty() {
            return SelectedRoots {
                roots: pid_and_filter_matches,
                scoped: true,
                pid: Some(target_pid),
                app_filter_matched: true,
                incomplete,
                window_needle: None,
            };
        }
        if !pid_matches.is_empty() {
            return SelectedRoots {
                roots: pid_matches,
                scoped: true,
                pid: Some(target_pid),
                app_filter_matched: needle.is_none(),
                incomplete,
                window_needle: None,
            };
        }

        if needle.is_none() {
            // A listed window's pid can own no root: a Flatpak app registers
            // through xdg-dbus-proxy. Its title then finds the root, and the
            // tree records no pid, so element calls check each node's owner.
            if let Some(lookup) = window_lookup {
                let selected =
                    looked_up_roots(conn, non_pid_matches, lookup, remaining_child_reads).await;
                if !selected.is_empty() {
                    return SelectedRoots {
                        roots: selected,
                        scoped: true,
                        pid: None,
                        app_filter_matched: true,
                        incomplete,
                        window_needle: None,
                    };
                }
            }
            // A PID-only target that disappeared must not widen to the desktop.
            return SelectedRoots {
                roots: Vec::new(),
                scoped: true,
                pid: None,
                app_filter_matched: false,
                incomplete,
                window_needle: None,
            };
        }

        remaining = non_pid_matches;
    }

    let Some(needle) = needle.as_deref() else {
        if let Some(lookup) = window_lookup {
            let selected = looked_up_roots(conn, remaining, lookup, remaining_child_reads).await;
            return SelectedRoots {
                app_filter_matched: !selected.is_empty(),
                roots: selected,
                scoped: true,
                pid: None,
                incomplete,
                window_needle: None,
            };
        }
        return SelectedRoots {
            roots: remaining,
            scoped: false,
            pid: None,
            app_filter_matched: true,
            incomplete,
            window_needle: None,
        };
    };

    // An application that has the name wins, before one that has it inside
    // another word. Window titles are read only when no application has it,
    // since a title can hold any text: a terminal that shows the name is not
    // the app.
    let mut named = Vec::new();
    let mut partly_named = Vec::new();
    let mut unnamed = Vec::new();
    for object_ref in remaining {
        match root_name_match(conn, &object_ref, needle).await {
            NameMatch::Whole => named.push(object_ref),
            NameMatch::Partial => partly_named.push(object_ref),
            NameMatch::None => unnamed.push(object_ref),
        }
    }
    if named.is_empty() {
        named = partly_named;
    }
    if !named.is_empty() {
        return SelectedRoots {
            roots: named,
            scoped: true,
            pid: None,
            app_filter_matched: true,
            incomplete,
            window_needle: None,
        };
    }

    let has_needle = |name: &str| name.to_ascii_lowercase().contains(needle);
    let mut selected = Vec::new();
    for object_ref in unnamed {
        if has_window(conn, &object_ref, has_needle, true, remaining_child_reads).await {
            selected.push(object_ref);
        }
    }

    SelectedRoots {
        app_filter_matched: !selected.is_empty(),
        window_needle: (!selected.is_empty()).then(|| needle.to_string()),
        roots: selected,
        scoped: true,
        pid: None,
        incomplete,
    }
}

/// Whether an app root, or one of its first windows, carries `needle`. For
/// roots that are already the target's own, such as those of its pid.
async fn root_matches(
    conn: &AccessibilityConnection,
    object_ref: &ObjectRefOwned,
    needle: &str,
    remaining_child_reads: &mut usize,
) -> bool {
    root_name_match(conn, object_ref, needle).await != NameMatch::None
        || has_window(
            conn,
            object_ref,
            |name| name.to_ascii_lowercase().contains(needle),
            true,
            remaining_child_reads,
        )
        .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NameMatch {
    /// The name has the needle as whole words, or the needle is the app's
    /// AT-SPI reference.
    Whole,
    /// The name has the needle inside another word.
    Partial,
    None,
}

/// How an app root matches `needle` (lower case): by its name, or by a
/// reference (`:1.41/org/a11y/atspi/accessible/root`) on its bus name.
async fn root_name_match(
    conn: &AccessibilityConnection,
    object_ref: &ObjectRefOwned,
    needle: &str,
) -> NameMatch {
    if needle.starts_with(':') {
        let bus_name = |id: &str| id.split('/').next().unwrap_or_default().to_string();
        return if bus_name(&object_ref_id(object_ref)) == bus_name(needle) {
            NameMatch::Whole
        } else {
            NameMatch::None
        };
    }
    let Ok(proxy) = open_accessible(conn, object_ref).await else {
        return NameMatch::None;
    };
    let name = proxy.name().await.unwrap_or_default();
    if has_whole_name(&name, needle) {
        NameMatch::Whole
    } else if name.to_ascii_lowercase().contains(needle) {
        NameMatch::Partial
    } else {
        NameMatch::None
    }
}

/// The app roots of a window the compositor listed: those with a window of
/// exactly its title, or, for a window without one, those that have its class
/// as a word of their name. Nothing else ties the window to an app here, so a
/// name that is only a part of the title, or an app named like the title, can
/// belong to any other window.
async fn looked_up_roots(
    conn: &AccessibilityConnection,
    roots: Vec<ObjectRefOwned>,
    lookup: &AppLookup,
    remaining_child_reads: &mut usize,
) -> Vec<ObjectRefOwned> {
    let mut selected = Vec::new();
    for object_ref in roots {
        let found = match lookup {
            AppLookup::Title(title) => {
                let title = title.trim().to_lowercase();
                let is_title = |name: &str| name.trim().to_lowercase() == title;
                // A title alone must not bind an explicit window to another
                // process through the GTK role alias.
                has_window(conn, &object_ref, is_title, false, remaining_child_reads).await
            }
            AppLookup::App(app) => {
                let app = app.trim().to_ascii_lowercase();
                root_name_match(conn, &object_ref, &app).await == NameMatch::Whole
            }
        };
        if found {
            selected.push(object_ref);
        }
    }
    selected
}

/// Whether one of an app root's first children is a window whose name
/// satisfies `matches`.
async fn has_window(
    conn: &AccessibilityConnection,
    object_ref: &ObjectRefOwned,
    matches: impl Fn(&str) -> bool,
    allow_application_window: bool,
    remaining_child_reads: &mut usize,
) -> bool {
    let Ok(proxy) = open_accessible(conn, object_ref).await else {
        return false;
    };
    // Mutter mirrors other processes' window titles in its decoration tree.
    // Reject the root before matching any child role.
    if !proxy.name().await.is_ok_and(|name| name != MUTTER_DECORATION_APP) {
        return false;
    }
    for child_ref in children_up_to(&proxy, ROOT_MATCH_CHILD_LIMIT, remaining_child_reads)
        .await
        .map(|batch| batch.items)
        .unwrap_or_default()
    {
        let Ok(child) = open_accessible(conn, &child_ref).await else {
            continue;
        };
        if !matches(&child.name().await.unwrap_or_default()) {
            continue;
        }
        let role = role_name(&child).await;
        if is_window_role(&role) || (allow_application_window && role == "application") {
            return true;
        }
    }
    false
}

async fn read_app_summary(
    proxy: &AccessibleProxy<'_>,
    object_ref: &ObjectRefOwned,
    dbus: Option<&DBusProxy<'_>>,
) -> AccessibleAppSummary {
    AccessibleAppSummary {
        object_ref: object_ref_id(object_ref),
        name: optional_string(proxy.name().await.ok()),
        pid: object_ref_pid(dbus, object_ref).await,
        role: role_name(proxy).await,
        child_count: proxy.child_count().await.unwrap_or_default(),
        bounds: bounds(proxy).await,
    }
}

async fn read_node(
    proxy: &AccessibleProxy<'_>,
    object_ref: &ObjectRefOwned,
    index: u32,
    parent_index: Option<u32>,
    depth: u32,
) -> AccessibilityNode {
    // Both reads are safe on any role. Sent together, the numeric role costs
    // no extra wait.
    let (proxies, role) = tokio::join!(proxy.proxies(), role_number(proxy));
    let proxies = proxies.ok();

    AccessibilityNode {
        index,
        parent_index,
        depth,
        object_ref: object_ref_id(object_ref),
        role: role_name_for(proxy, role).await,
        name: optional_string(proxy.name().await.ok()),
        description: optional_string(proxy.description().await.ok()),
        child_count: proxy.child_count().await.unwrap_or_default(),
        bounds: bounds_from_proxies(proxies.as_ref(), proxy).await,
        states: states_from_proxy(proxy).await,
        actions: actions_from_proxies(proxies.as_ref()).await,
        value: value_from_proxies(proxies.as_ref()).await,
        text: text_from_proxies(proxies.as_ref()).await,
        supports_editable_text: supports_editable_text(proxies.as_ref()).await,
    }
}

/// Role reported when the AT-SPI role cannot be read.
pub(crate) const UNKNOWN_ROLE: &str = "unknown";

/// The numeric role as sent, so that a role newer than `atspi::Role` still
/// counts as read. None when the app did not answer.
async fn role_number(proxy: &AccessibleProxy<'_>) -> Option<u32> {
    proxy.inner().call("GetRole", &()).await.ok()
}

async fn role_name(proxy: &AccessibleProxy<'_>) -> String {
    role_name_for(proxy, role_number(proxy).await).await
}

/// The role name of an element whose numeric role is `number`. GetRoleName
/// aborts WebKitGTK's web process on a table header
/// (<https://bugs.webkit.org/show_bug.cgi?id=327543>), so headers are named
/// here, and an element whose numeric role is unread stays unknown.
async fn role_name_for(proxy: &AccessibleProxy<'_>, number: Option<u32>) -> String {
    use atspi::Role;
    let Some(number) = number else {
        return UNKNOWN_ROLE.to_string();
    };
    let role = Role::try_from(number).ok();
    if let Some(
        header @ (Role::ColumnHeader
        | Role::RowHeader
        | Role::TableColumnHeader
        | Role::TableRowHeader),
    ) = role
    {
        return header.name().to_string();
    }
    match proxy.get_role_name().await {
        Ok(name) if !name.trim().is_empty() => name,
        _ => role.map_or_else(|| UNKNOWN_ROLE.to_string(), |role| format!("{role:?}")),
    }
}

async fn bounds(proxy: &AccessibleProxy<'_>) -> Option<Bounds> {
    bounds_from_proxies(proxy.proxies().await.ok().as_ref(), proxy).await
}

pub(crate) async fn accessible_window_relative_bounds(object_ref_id: &str) -> Result<Option<Bounds>> {
    let object_ref = object_ref_from_id(object_ref_id)?;
    let conn = connect().await?;
    let proxy = open_accessible(&conn, &object_ref).await?;
    let proxies = proxy.proxies().await?;
    let component = proxies.component().await?;
    let (x, y, width, height) = component.get_extents(CoordType::Window).await?;
    Ok(normalize_bounds(Bounds { x, y, width, height }))
}

/// Pid of the process that owns an AT-SPI object ref (`:bus/path`), from the
/// accessibility bus. `None` when the owner is gone or the bus cannot say.
pub(crate) async fn object_ref_owner_pid(object_ref_id: &str) -> Result<Option<u32>> {
    let object_ref = object_ref_from_id(object_ref_id)?;
    let conn = connect().await?;
    let dbus = DBusProxy::new(conn.connection()).await.ok();
    Ok(object_ref_pid(dbus.as_ref(), &object_ref).await)
}

pub(crate) async fn current_frame_title(id: &str) -> Result<Option<String>> {
    let object = object_ref_from_id(id)?;
    let conn = connect().await?;
    timeout(ACTION_QUERY_TIMEOUT, async {
        let proxy = open_accessible(&conn, &object).await?;
        anyhow::Ok(optional_string(Some(proxy.name().await?)))
    })
    .await
    .context("window title query timed out")?
}

/// Current extents of an AT-SPI object in its own window's coordinates.
pub(crate) async fn object_ref_window_extents(object_ref_id: &str) -> Result<Bounds> {
    let object_ref = object_ref_from_id(object_ref_id)?;
    let conn = connect().await?;
    timeout(ACTION_QUERY_TIMEOUT, async {
        let proxy = open_accessible(&conn, &object_ref).await?;
        let component = proxy.proxies().await?.component().await?;
        let (x, y, width, height) = component.get_extents(CoordType::Window).await?;
        normalize_bounds(Bounds {
            x,
            y,
            width,
            height,
        })
        .context("the element has no usable extents")
    })
    .await
    .context("the application did not answer in time")?
}

/// Read the active states of the exact object without querying its role or
/// actions. GNOME element mapping needs current visibility before pointer input.
pub(crate) async fn object_ref_states(object_ref_id: &str) -> Result<Vec<String>> {
    let object_ref = object_ref_from_id(object_ref_id)?;
    let conn = connect().await?;
    timeout(ACTION_QUERY_TIMEOUT, async {
        let proxy = open_accessible(&conn, &object_ref).await?;
        anyhow::Ok(state_labels(proxy.get_state().await?))
    })
    .await
    .context("the element state query timed out")?
}

/// Whether a scroll bar is among the first or last two children, or, down
/// to `depth` levels, among theirs. Qt puts the scroll bars of a scroll area
/// in a container of their own.
async fn has_scroll_bar(
    conn: &AccessibilityConnection,
    proxy: &AccessibleProxy<'_>,
    depth: u8,
) -> bool {
    let Ok(count) = proxy.child_count().await else {
        return false;
    };
    if count <= 0 {
        return false;
    }
    let mut indices = vec![0, 1, count - 2, count - 1];
    indices.retain(|index| (0..count).contains(index));
    indices.dedup();
    for index in indices {
        let Ok(child) = child_at_index(proxy, index).await else {
            continue;
        };
        let Ok(child) = open_accessible(conn, &child).await else {
            continue;
        };
        match child.get_role().await {
            Ok(atspi::Role::ScrollBar) => return true,
            Ok(atspi::Role::Filler | atspi::Role::Panel)
                if depth > 1 && Box::pin(has_scroll_bar(conn, &child, depth - 1)).await =>
            {
                return true
            }
            _ => {}
        }
    }
    false
}

/// Window extents of the element's ancestors that scroll it, up to its
/// window or popup. A scrolled view has a scroll bar among its first or last
/// children. Trees given to clients leave out many of these ancestors, so
/// they are read from the application. None when the element is in a GTK 3
/// popover, whose content reports extents relative to the popover.
pub(crate) async fn object_ref_scrolled_view_extents(
    object_ref_id: &str,
) -> Result<Option<Vec<Bounds>>> {
    let mut current = object_ref_from_id(object_ref_id)?;
    let conn = connect().await?;
    timeout(ACTION_QUERY_TIMEOUT, async {
        let mut views = Vec::new();
        for _ in 0..64 {
            let parent = open_accessible(&conn, &current).await?.parent().await?;
            if parent.is_null() {
                break;
            }
            let proxy = open_accessible(&conn, &parent).await?;
            let role = proxy.get_role().await?;
            // A GTK 3 popover is a panel whose parent is the widget it
            // points at, such as a label or a button.
            if role == atspi::Role::Panel {
                let anchor = proxy.parent().await?;
                if !anchor.is_null()
                    && matches!(
                        open_accessible(&conn, &anchor).await?.get_role().await?,
                        atspi::Role::Label
                            | atspi::Role::Button
                            | atspi::Role::ToggleButton
                            | atspi::Role::Entry
                            | atspi::Role::Text
                            | atspi::Role::Image
                            | atspi::Role::ComboBox
                    )
                {
                    return anyhow::Ok(None);
                }
            }
            if matches!(
                role,
                atspi::Role::Application
                    | atspi::Role::Frame
                    | atspi::Role::Window
                    | atspi::Role::Dialog
                    | atspi::Role::Menu
                    | atspi::Role::PopupMenu
                    | atspi::Role::ToolTip
            ) {
                break;
            }
            if has_scroll_bar(&conn, &proxy, 2).await {
                let (x, y, width, height) = proxy
                    .proxies()
                    .await?
                    .component()
                    .await?
                    .get_extents(CoordType::Window)
                    .await?;
                views.push(Bounds {
                    x,
                    y,
                    width,
                    height,
                });
            }
            current = parent;
        }
        anyhow::Ok(Some(views))
    })
    .await
    .context("the application did not answer in time")?
}

/// PID of the application root, which may differ from an embedded element's process.
pub(crate) async fn object_ref_application_pid(object_ref_id: &str) -> Result<Option<u32>> {
    let object_ref = object_ref_from_id(object_ref_id)?;
    let conn = connect().await?;
    let application = timeout(ACTION_QUERY_TIMEOUT, async {
        let proxy = open_accessible(&conn, &object_ref).await.ok()?;
        proxy.get_application().await.ok()
    })
    .await
    .ok()
    .flatten()
    .filter(|application| !application.is_null());
    let dbus = DBusProxy::new(conn.connection()).await.ok();
    Ok(object_ref_pid(dbus.as_ref(), application.as_ref().unwrap_or(&object_ref)).await)
}

async fn object_ref_pid(dbus: Option<&DBusProxy<'_>>, object_ref: &ObjectRefOwned) -> Option<u32> {
    let dbus = dbus?;
    let bus_name = BusName::try_from(object_ref.name_as_str()?.to_string()).ok()?;
    dbus.get_connection_unix_process_id(bus_name).await.ok()
}

async fn bounds_from_proxies(
    proxies: Option<&atspi::proxy::proxy_ext::Proxies<'_>>,
    proxy: &AccessibleProxy<'_>,
) -> Option<Bounds> {
    let owned_proxies;
    let proxies = if let Some(proxies) = proxies {
        proxies
    } else {
        owned_proxies = proxy.proxies().await.ok()?;
        &owned_proxies
    };
    let component = proxies.component().await.ok()?;
    let (x, y, width, height) = component.get_extents(CoordType::Screen).await.ok()?;
    normalize_bounds(Bounds {
        x,
        y,
        width,
        height,
    })
}

fn normalize_bounds(bounds: Bounds) -> Option<Bounds> {
    if bounds.width <= 0 || bounds.height <= 0 {
        return None;
    }
    if bounds.x <= i32::MIN / 2 || bounds.y <= i32::MIN / 2 {
        return None;
    }
    Some(bounds)
}

async fn actions_from_proxies(
    proxies: Option<&atspi::proxy::proxy_ext::Proxies<'_>>,
) -> Vec<AccessibilityAction> {
    let Some(proxies) = proxies else {
        return Vec::new();
    };
    let Ok(action_proxy) = proxies.action().await else {
        return Vec::new();
    };

    read_actions(&action_proxy)
        .await
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(index, action)| AccessibilityAction {
            index: index as i32,
            name: action.name,
            description: action.description,
            keybinding: action.keybinding,
        })
        .collect()
}

async fn read_actions(proxy: &ActionProxy<'_>) -> Result<Vec<atspi::Action>> {
    // WebKit can advertise GetActions without replying to it. The indexed
    // methods work, and must also be used when revalidating a cached action.
    // Keep the wire spelling: the current atspi binding asks for "Nactions".
    timeout(ACTION_QUERY_TIMEOUT, async {
        let count = proxy
            .inner()
            .get_property::<i32>("NActions")
            .await
            .context("failed to read AT-SPI action count")?;
        if count > MAX_ACTIONS_PER_OBJECT {
            return Err(anyhow!(
                "AT-SPI action count {count} exceeds the {MAX_ACTIONS_PER_OBJECT}-action read budget"
            ));
        }
        if count < 0 {
            return Err(anyhow!("invalid negative AT-SPI action count {count}"));
        }
        Ok(stream::iter(0..count)
            .map(|index| async move {
                let (name, description, keybinding) = tokio::join!(
                    proxy.get_name(index),
                    proxy.get_description(index),
                    proxy.get_key_binding(index),
                );
                atspi::Action {
                    name: name.unwrap_or_default(),
                    description: description.unwrap_or_default(),
                    keybinding: keybinding.unwrap_or_default(),
                }
            })
            .buffered(CHILD_READ_CONCURRENCY)
            .collect()
            .await)
    })
    .await
    .context("AT-SPI action reads exceeded their 5-second deadline")?
}

async fn states_from_proxy(proxy: &AccessibleProxy<'_>) -> Vec<String> {
    proxy
        .get_state()
        .await
        .map(state_labels)
        .unwrap_or_default()
}

async fn value_from_proxies(
    proxies: Option<&atspi::proxy::proxy_ext::Proxies<'_>>,
) -> Option<AccessibilityValue> {
    let value = proxies?.value().await.ok()?;
    Some(AccessibilityValue {
        current: value.current_value().await.ok()?,
        minimum: value.minimum_value().await.ok()?,
        maximum: value.maximum_value().await.ok()?,
        minimum_increment: value.minimum_increment().await.ok()?,
        text: optional_string(value.text().await.ok()),
    })
}

/// `GetNSelections`. The generated proxy method calls `GetNselections`,
/// which no toolkit implements, so call the method by its real name.
async fn text_selection_count(text: &TextProxy<'_>) -> zbus::Result<i32> {
    text.inner()
        .call_method("GetNSelections", &())
        .await?
        .body()
        .deserialize()
}

async fn text_from_proxies(
    proxies: Option<&atspi::proxy::proxy_ext::Proxies<'_>>,
) -> Option<AccessibilityText> {
    let text = proxies?.text().await.ok()?;
    let character_count = text.character_count().await.ok()?.max(0);
    let caret_offset = text.caret_offset().await.ok();
    let capped_count = character_count.min(MAX_TEXT_READBACK_CHARS);
    let content = if capped_count > 0 {
        optional_string(text.get_text(0, capped_count).await.ok())
    } else {
        None
    };
    let selection_count = text_selection_count(&text)
        .await
        .unwrap_or_default()
        .clamp(0, MAX_TEXT_SELECTIONS);
    let mut selections = Vec::new();
    for index in 0..selection_count {
        if let Ok((start_offset, end_offset)) = text.get_selection(index).await {
            selections.push(AccessibilityTextSelection {
                start_offset,
                end_offset,
            });
        }
    }

    Some(AccessibilityText {
        character_count,
        caret_offset,
        content,
        truncated: character_count > MAX_TEXT_READBACK_CHARS,
        selections,
    })
}

async fn supports_editable_text(proxies: Option<&atspi::proxy::proxy_ext::Proxies<'_>>) -> bool {
    let Some(proxies) = proxies else {
        return false;
    };
    proxies.editable_text().await.is_ok()
}

fn state_labels(state_set: StateSet) -> Vec<String> {
    state_set.iter().map(|state| state.to_string()).collect()
}

fn select_action_index(actions: &[atspi::Action], requested_action: Option<&str>) -> Result<i32> {
    if actions.is_empty() {
        return Err(anyhow!("element exposes no AT-SPI actions"));
    }

    if let Some(requested_action) = requested_action
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let requested_action = requested_action.to_ascii_lowercase();
        if let Some((index, _)) = actions.iter().enumerate().find(|(_, action)| {
            action.name.to_ascii_lowercase() == requested_action
                || action.description.to_ascii_lowercase() == requested_action
        }) {
            return Ok(index as i32);
        }

        if let Ok(index) = requested_action.parse::<usize>() {
            if index < actions.len() {
                return Ok(index as i32);
            }
        }

        return Err(anyhow!(
            "requested AT-SPI action was not found; available actions: {}",
            actions
                .iter()
                .map(|action| action.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    Ok(if actions.len() > 1 { 1 } else { 0 })
}

fn select_named_action_index(actions: &[atspi::Action], name: &str) -> Result<i32> {
    actions
        .iter()
        .position(|action| action.name.eq_ignore_ascii_case(name))
        .map(|index| index as i32)
        .ok_or_else(|| {
            anyhow!("cached AT-SPI action name is no longer available; refresh get_app_state")
        })
}

fn optional_string(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn object_ref_from_id(object_ref_id: &str) -> Result<ObjectRefOwned> {
    let (name, path) = split_object_ref_id(object_ref_id)?;
    let name = UniqueName::try_from(name.to_string())
        .with_context(|| format!("invalid AT-SPI bus name in object ref {object_ref_id}"))?;
    let path = ObjectPath::try_from(path.to_string())
        .with_context(|| format!("invalid AT-SPI object path in object ref {object_ref_id}"))?;
    Ok(ObjectRef::new_owned(name, path))
}

fn split_object_ref_id(object_ref_id: &str) -> Result<(&str, &str)> {
    let Some(path_start) = object_ref_id.find('/') else {
        return Err(anyhow!(
            "invalid AT-SPI object ref '{object_ref_id}'; expected ':bus/path'"
        ));
    };
    let (name, path) = object_ref_id.split_at(path_start);
    if name.is_empty() || path.is_empty() {
        return Err(anyhow!(
            "invalid AT-SPI object ref '{object_ref_id}'; expected ':bus/path'"
        ));
    }
    Ok((name, path))
}

fn object_ref_id(object_ref: &ObjectRefOwned) -> String {
    format!(
        "{}{}",
        object_ref.name_as_str().unwrap_or(""),
        object_ref.path_as_str()
    )
}

#[cfg(test)]
mod tests {
    use super::insert_fixture::*;
    use super::*;
    use crate::test_sockets::PrivateBus;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };

    const EDITABLE_FIXTURE_PATH: &str = "/editable";

    #[derive(Default)]
    struct FakeEditableState {
        contents: String,
        mutations: usize,
        character_count_reads: usize,
        get_text_reads: usize,
        numeric_value: f64,
        numeric_writes: usize,
    }

    #[derive(Clone, Copy)]
    enum FakeMutation {
        Apply,
        NoOp,
        Delayed,
        Normalize,
        Mask,
        Reject,
        Fail,
    }

    #[derive(Clone, Copy, Debug)]
    enum FakeTextOffsetModel {
        UnicodeScalars,
        Utf16CodeUnits,
    }

    #[derive(Clone, Copy)]
    enum FakeTextBehavior {
        Normal,
        CharacterCountError,
        GetTextError,
        NegativeCount,
        StallCharacterCount,
    }

    #[derive(Clone, Copy)]
    struct FakeEditableConfig {
        mutation: FakeMutation,
        text: FakeTextBehavior,
        text_offset_model: FakeTextOffsetModel,
        role: atspi::Role,
        has_text: bool,
        has_value: bool,
    }

    impl Default for FakeEditableConfig {
        fn default() -> Self {
            Self {
                mutation: FakeMutation::Apply,
                text: FakeTextBehavior::Normal,
                text_offset_model: FakeTextOffsetModel::Utf16CodeUnits,
                role: atspi::Role::Text,
                has_text: true,
                has_value: false,
            }
        }
    }

    struct FakeEditableAccessible(FakeEditableConfig);

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl FakeEditableAccessible {
        #[zbus(property)]
        fn child_count(&self) -> i32 {
            0
        }

        fn get_interfaces(&self) -> Vec<&str> {
            let mut interfaces = vec!["org.a11y.atspi.Accessible", "org.a11y.atspi.EditableText"];
            if self.0.has_text {
                interfaces.push("org.a11y.atspi.Text");
            }
            if self.0.has_value {
                interfaces.push("org.a11y.atspi.Value");
            }
            interfaces
        }

        fn get_role(&self) -> atspi::Role {
            self.0.role
        }
    }

    struct FakeEditableText {
        state: Arc<Mutex<FakeEditableState>>,
        mutation: FakeMutation,
    }

    #[zbus::interface(name = "org.a11y.atspi.EditableText")]
    impl FakeEditableText {
        fn set_text_contents(&self, new_contents: &str) -> zbus::fdo::Result<bool> {
            self.state.lock().unwrap().mutations += 1;
            match self.mutation {
                FakeMutation::Apply => {
                    self.state.lock().unwrap().contents = new_contents.to_string();
                }
                FakeMutation::NoOp => {}
                FakeMutation::Delayed => {
                    let state = Arc::clone(&self.state);
                    let new_contents = new_contents.to_string();
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        state.lock().unwrap().contents = new_contents;
                    });
                }
                FakeMutation::Normalize => {
                    self.state.lock().unwrap().contents = new_contents.replace("\r\n", "\n");
                }
                FakeMutation::Mask => {
                    self.state.lock().unwrap().contents = "•".repeat(new_contents.chars().count());
                }
                FakeMutation::Reject => return Ok(false),
                FakeMutation::Fail => {
                    return Err(zbus::fdo::Error::Failed(
                        "injected SetTextContents failure".into(),
                    ));
                }
            }
            Ok(true)
        }
    }

    fn unicode_scalar_offset_to_byte_index(contents: &str, offset: usize) -> Option<usize> {
        contents
            .char_indices()
            .map(|(byte_index, _)| byte_index)
            .chain(std::iter::once(contents.len()))
            .nth(offset)
    }

    fn utf16_offset_to_byte_index(contents: &str, offset: usize) -> Option<usize> {
        let mut utf16_offset = 0;
        for (byte_index, character) in contents.char_indices() {
            if utf16_offset == offset {
                return Some(byte_index);
            }
            utf16_offset += character.len_utf16();
        }
        (utf16_offset == offset).then_some(contents.len())
    }

    struct FakeText {
        state: Arc<Mutex<FakeEditableState>>,
        behavior: FakeTextBehavior,
        text_offset_model: FakeTextOffsetModel,
    }

    #[zbus::interface(name = "org.a11y.atspi.Text")]
    impl FakeText {
        #[zbus(property)]
        async fn character_count(&self) -> zbus::fdo::Result<i32> {
            self.state.lock().unwrap().character_count_reads += 1;
            match self.behavior {
                FakeTextBehavior::CharacterCountError => Err(zbus::fdo::Error::Failed(
                    "injected CharacterCount failure".into(),
                )),
                FakeTextBehavior::NegativeCount => Ok(-1),
                FakeTextBehavior::StallCharacterCount => std::future::pending().await,
                _ => {
                    let state = self.state.lock().unwrap();
                    let count = match self.text_offset_model {
                        FakeTextOffsetModel::UnicodeScalars => state.contents.chars().count(),
                        FakeTextOffsetModel::Utf16CodeUnits => {
                            state.contents.encode_utf16().count()
                        }
                    };
                    Ok(count as i32)
                }
            }
        }

        fn get_text(&self, start_offset: i32, end_offset: i32) -> zbus::fdo::Result<String> {
            let mut state = self.state.lock().unwrap();
            state.get_text_reads += 1;
            if matches!(self.behavior, FakeTextBehavior::GetTextError) {
                return Err(zbus::fdo::Error::Failed("injected GetText failure".into()));
            }
            if start_offset < 0 || end_offset < start_offset {
                return Err(zbus::fdo::Error::InvalidArgs("invalid text offsets".into()));
            }
            let offset_to_byte_index = match self.text_offset_model {
                FakeTextOffsetModel::UnicodeScalars => unicode_scalar_offset_to_byte_index,
                FakeTextOffsetModel::Utf16CodeUnits => utf16_offset_to_byte_index,
            };
            let start = offset_to_byte_index(&state.contents, start_offset as usize)
                .ok_or_else(|| zbus::fdo::Error::InvalidArgs("invalid text offsets".into()))?;
            let end = offset_to_byte_index(&state.contents, end_offset as usize)
                .ok_or_else(|| zbus::fdo::Error::InvalidArgs("invalid text offsets".into()))?;
            Ok(state.contents[start..end].to_string())
        }
    }

    struct FakeValue(Arc<Mutex<FakeEditableState>>);

    #[zbus::interface(name = "org.a11y.atspi.Value")]
    impl FakeValue {
        #[zbus(property)]
        fn current_value(&self) -> f64 {
            self.0.lock().unwrap().numeric_value
        }

        #[zbus(property)]
        fn set_current_value(&self, value: f64) {
            let mut state = self.0.lock().unwrap();
            state.numeric_value = value;
            state.numeric_writes += 1;
        }
    }

    async fn start_editable_fixture(
        initial_contents: &str,
        config: FakeEditableConfig,
    ) -> (
        PrivateBus,
        zbus::Connection,
        zbus::Connection,
        Arc<Mutex<FakeEditableState>>,
    ) {
        let bus = PrivateBus::start("cul-atspi-bus");
        let address = bus.address();
        let state = Arc::new(Mutex::new(FakeEditableState {
            contents: initial_contents.to_string(),
            ..Default::default()
        }));
        let mut builder = zbus::connection::Builder::address(address)
            .unwrap()
            .serve_at(EDITABLE_FIXTURE_PATH, FakeEditableAccessible(config))
            .unwrap()
            .serve_at(
                EDITABLE_FIXTURE_PATH,
                FakeEditableText {
                    state: Arc::clone(&state),
                    mutation: config.mutation,
                },
            )
            .unwrap();
        if config.has_text {
            builder = builder
                .serve_at(
                    EDITABLE_FIXTURE_PATH,
                    FakeText {
                        state: Arc::clone(&state),
                        behavior: config.text,
                        text_offset_model: config.text_offset_model,
                    },
                )
                .unwrap();
        }
        if config.has_value {
            builder = builder
                .serve_at(EDITABLE_FIXTURE_PATH, FakeValue(Arc::clone(&state)))
                .unwrap();
        }
        let peer = builder.build().await.unwrap();
        let client = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();
        (bus, peer, client, state)
    }

    async fn dispatch_editable_fixture(
        client: &zbus::Connection,
        peer: &zbus::Connection,
        value: &str,
    ) -> Result<ValueSetInvocation> {
        let proxy = AccessibleProxy::builder(client)
            .destination(peer.unique_name().unwrap().clone())
            .unwrap()
            .path(EDITABLE_FIXTURE_PATH)
            .unwrap()
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .await
            .unwrap();
        let proxies = proxy.proxies().await.unwrap();
        set_element_value_with_proxies(&proxy, &proxies, value).await
    }

    fn editable_outcome(invocation: ValueSetInvocation) -> EditableTextSetOutcome {
        match invocation {
            ValueSetInvocation::EditableText { outcome } => outcome,
            ValueSetInvocation::Numeric { .. } => panic!("expected editable-text dispatch"),
        }
    }

    struct FakeAccessible {
        role: atspi::Role,
        name: String,
        children: Vec<(String, OwnedObjectPath)>,
        has_action: bool,
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl FakeAccessible {
        fn get_role(&self) -> u32 {
            self.role as u32
        }

        fn get_role_name(&self) -> &str {
            self.role.name()
        }

        #[zbus(property)]
        fn child_count(&self) -> i32 {
            self.children.len() as i32
        }

        #[zbus(property)]
        fn name(&self) -> &str {
            &self.name
        }

        fn get_interfaces(&self) -> Vec<&str> {
            let mut interfaces = vec!["org.a11y.atspi.Accessible"];
            if self.has_action {
                interfaces.push("org.a11y.atspi.Action");
            }
            interfaces
        }

        fn get_child_at_index(
            &self,
            index: i32,
        ) -> zbus::fdo::Result<((String, OwnedObjectPath),)> {
            self.children
                .get(index as usize)
                .cloned()
                .map(|child| (child,))
                .ok_or_else(|| zbus::fdo::Error::InvalidArgs("invalid child index".into()))
        }
    }

    #[derive(Default)]
    struct FakePage {
        role: u32,
        states: StateSet,
        parent: (String, OwnedObjectPath),
        hangs: bool,
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl FakePage {
        async fn get_role(&self) -> u32 {
            if self.hangs {
                std::future::pending::<()>().await;
            }
            self.role
        }

        fn get_state(&self) -> StateSet {
            self.states
        }

        #[zbus(property)]
        fn parent(&self) -> (String, OwnedObjectPath) {
            self.parent.clone()
        }
    }

    type MatchRule = (
        Vec<i32>,
        i32,
        std::collections::HashMap<String, String>,
        i32,
        Vec<i32>,
        i32,
        Vec<String>,
        i32,
        bool,
    );

    struct FakeCollection {
        owner: String,
        empty: bool,
        fields_fail: bool,
    }

    #[zbus::interface(name = "org.a11y.atspi.Collection")]
    impl FakeCollection {
        fn get_matches(
            &self,
            rule: MatchRule,
            _sort: u32,
            count: i32,
            traverse: bool,
        ) -> zbus::fdo::Result<(Vec<(String, OwnedObjectPath)>,)> {
            let (states, _, _, _, roles, ..) = rule;
            assert!(count == 0 && traverse);
            let (showing, editable) = (states[0] & (1 << 25) != 0, states[0] & (1 << 7) != 0);
            assert_ne!(showing, editable, "what shows, and every text field");
            if editable && self.fields_fail {
                return Err(zbus::fdo::Error::Failed("busy".into()));
            }
            let paths: &[&str] = if self.empty {
                &[]
            } else if roles[88 / 32] & (1 << (88 % 32)) != 0 {
                &["/link", "/entry"]
            } else if roles[1] & 1 != 0 {
                &["/option"]
            } else {
                assert!(editable, "the last query is for text fields");
                &["/page", "/entry", "/editor", "/below"]
            };
            let found = paths
                .iter()
                .map(|path| (self.owner.clone(), (*path).try_into().unwrap()))
                .collect();
            Ok((found,))
        }
    }

    #[test]
    fn page_queries_fit_the_role_bits_of_at_spi() {
        for role in PAGE_ROLES.iter().chain(PAGE_OPTION_ROLES) {
            assert!((*role as u32) < 128, "{role:?}");
        }
        assert_eq!(bit_words::<2>([25, 7, 33]), [(1 << 25) | (1 << 7), 2]);
        assert_eq!(bit_words::<4>([95]), [0, 0, i32::MIN, 0]);
    }

    #[tokio::test]
    async fn a_page_answers_with_the_controls_that_are_showing() {
        let bus = PrivateBus::start("cul-atspi-page");
        let address = bus.address();
        let app = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();
        let owner = app.unique_name().unwrap().to_string();
        let page = Role::DocumentWeb as u32;
        for (path, role, asks) in [
            ("/page", page, true),
            ("/plain", page, false),
            ("/panel", Role::Panel as u32, true),
            ("/text", page, true),
            ("/busy", page, true),
        ] {
            app.object_server()
                .at(
                    path,
                    FakePage {
                        role,
                        ..FakePage::default()
                    },
                )
                .await
                .unwrap();
            if asks {
                let owner = owner.clone();
                let collection = FakeCollection {
                    owner,
                    empty: path == "/text",
                    fields_fail: path == "/busy",
                };
                app.object_server().at(path, collection).await.unwrap();
            }
        }
        let client = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();
        let mut found = Vec::new();
        for path in ["/page", "/plain", "/panel", "/text", "/busy"] {
            let name = UniqueName::try_from(owner.clone()).unwrap();
            let path = OwnedObjectPath::try_from(path).unwrap();
            let object: ObjectRefOwned = ObjectRef::new_owned(name, path);
            let proxy = object.as_accessible_proxy(&client).await.unwrap();
            found.push(visible_in_page(&proxy, &object).await.map(|items| {
                items
                    .iter()
                    .map(|item| item.path_as_str().to_string())
                    .collect::<Vec<_>>()
            }));
        }
        let controls = ["/link", "/entry", "/option", "/editor", "/below"].map(String::from);
        let expected = [Some(controls.to_vec()), None, None, Some(Vec::new()), None];
        assert_eq!(found, expected);
    }

    #[tokio::test]
    async fn page_controls_keep_their_editor_and_survive_one_that_hangs() {
        let bus = PrivateBus::start("cul-atspi-editor");
        let address = bus.address();
        let connect = || async {
            let builder = zbus::connection::Builder::address(address).unwrap();
            builder.build().await.unwrap()
        };
        let (app, client) = (connect().await, connect().await);
        let owner = app.unique_name().unwrap().to_string();
        let field = State::Editable | State::Focusable;
        for (path, parent, role, states) in [
            ("/page", "/window", Role::DocumentWeb, State::Showing.into()),
            ("/link", "/page", Role::Link, State::Showing.into()),
            ("/stuck", "/page", Role::Button, State::Showing.into()),
            ("/editor", "/page", Role::Section, field),
            ("/part", "/editor", Role::Paragraph, State::Editable.into()),
            (
                "/inner",
                "/part",
                Role::Link,
                State::Editable | State::Showing,
            ),
            ("/section", "/page", Role::Section, State::Showing.into()),
            ("/below", "/section", Role::Entry, field),
        ] {
            let node = FakePage {
                role: role as u32,
                states: StateSet::new(states),
                parent: (owner.clone(), parent.try_into().unwrap()),
                hangs: path == "/stuck",
            };
            app.object_server().at(path, node).await.unwrap();
        }
        let object = |path: &str| -> ObjectRefOwned {
            let name = UniqueName::try_from(owner.clone()).unwrap();
            ObjectRef::new_owned(name, OwnedObjectPath::try_from(path).unwrap())
        };
        let page = object("/page");
        let proxy = page.as_accessible_proxy(&client).await.unwrap();
        let page = read_node(&proxy, &page, 5, Some(4), 2).await;
        for (asked, limit, expected, cut) in [
            (
                &["/link", "/stuck", "/inner", "/editor", "/below"][..],
                9,
                &[("/link", 5), ("/editor", 5), ("/inner", 7), ("/below", 5)][..],
                true,
            ),
            // One that hangs leaves time to read the editor around another.
            (
                &["/stuck", "/inner"],
                9,
                &[("/editor", 5), ("/inner", 6)],
                true,
            ),
            // The editor belongs to the tree also when only a part of it was found.
            (&["/inner"], 9, &[("/editor", 5), ("/inner", 6)], false),
            (&["/link", "/below"], 1, &[("/link", 5)], true),
        ] {
            let found = asked.iter().map(|path| object(path)).collect();
            let stop = Instant::now() + 2 * PAGE_ITEM_TIMEOUT;
            let (nodes, was_cut) = read_in_page(&client, &page, found, limit, stop).await;
            let got: Vec<_> = nodes
                .iter()
                .map(|node| {
                    let path = node.object_ref.strip_prefix(&owner).unwrap();
                    (path, node.parent_index.unwrap())
                })
                .collect();
            assert_eq!((got.as_slice(), was_cut), (expected, cut));
            assert!(nodes
                .iter()
                .map(|node| node.index)
                .eq(6..6 + nodes.len() as u32));
        }
    }

    struct FakeWebKitAction {
        count: i32,
        stall_indexed_reads: bool,
        name_reads: Arc<AtomicUsize>,
    }

    impl Default for FakeWebKitAction {
        fn default() -> Self {
            Self {
                count: 1,
                stall_indexed_reads: false,
                name_reads: Arc::default(),
            }
        }
    }

    #[zbus::interface(name = "org.a11y.atspi.Action")]
    impl FakeWebKitAction {
        async fn get_actions(&self) -> Vec<atspi::Action> {
            std::future::pending().await
        }

        #[zbus(property, name = "NActions")]
        fn nactions(&self) -> i32 {
            self.count
        }

        async fn get_name(&self, index: i32) -> &str {
            assert!((0..self.count).contains(&index));
            self.name_reads.fetch_add(1, Ordering::SeqCst);
            if self.stall_indexed_reads {
                std::future::pending::<()>().await;
            }
            "click"
        }

        async fn get_localized_name(&self, index: i32) -> &str {
            assert!((0..self.count).contains(&index));
            "Activate"
        }

        fn get_description(&self, index: i32) -> &str {
            assert!((0..self.count).contains(&index));
            "Activate the control"
        }

        fn get_key_binding(&self, index: i32) -> &str {
            assert!((0..self.count).contains(&index));
            "Return"
        }

        fn do_action(&self, index: i32) -> bool {
            index == 0
        }
    }

    struct FakeQtAction;

    #[zbus::interface(name = "org.a11y.atspi.Action")]
    impl FakeQtAction {
        #[zbus(property, name = "NActions")]
        fn nactions(&self) -> i32 {
            2
        }

        fn get_name(&self, index: i32) -> &str {
            match index {
                0 => "Press",
                1 => "Set Focus",
                _ => panic!("invalid action index"),
            }
        }

        fn get_description(&self, index: i32) -> &str {
            match index {
                0 => "Eylemi tetikler",
                1 => "Odağı ayarlar",
                _ => panic!("invalid action index"),
            }
        }

        fn get_key_binding(&self, _index: i32) -> &str {
            ""
        }
    }

    #[tokio::test]
    async fn editable_text_true_without_publication_is_mismatch_and_mutates_once() {
        let (_bus, peer, client, state) = start_editable_fixture(
            "original",
            FakeEditableConfig {
                mutation: FakeMutation::NoOp,
                ..Default::default()
            },
        )
        .await;

        let outcome = editable_outcome(
            dispatch_editable_fixture(&client, &peer, "modified")
                .await
                .unwrap(),
        );

        // A last poll can cross the same fixed deadline. Both outcomes mean
        // an unverified write; neither permits verification or replay.
        assert!(
            matches!(
                outcome,
                EditableTextSetOutcome::MismatchAfterDeadline
                    | EditableTextSetOutcome::ReadbackTimedOut
            ),
            "{outcome:?}"
        );
        let state = state.lock().unwrap();
        assert_eq!(state.mutations, 1);
        assert!(state.character_count_reads > 1);
        assert!(state.get_text_reads > 1);
        assert_eq!(state.contents, "original");
    }

    #[tokio::test]
    async fn editable_text_exact_readback_accepts_empty_whitespace_and_trailing_newline() {
        let (_bus, peer, client, state) =
            start_editable_fixture("initial", FakeEditableConfig::default()).await;
        let values = [
            "",
            " \t\n",
            "  leading and trailing\t \n",
            "trailing newline\n",
            "Case and unicode € 内容 😀🦀𐐷",
        ];

        for value in values {
            let outcome = editable_outcome(
                dispatch_editable_fixture(&client, &peer, value)
                    .await
                    .unwrap(),
            );
            assert_eq!(outcome, EditableTextSetOutcome::Verified);
            assert_eq!(state.lock().unwrap().contents, value);
        }
        assert_eq!(state.lock().unwrap().mutations, values.len());
    }

    #[tokio::test]
    async fn editable_text_non_bmp_readback_supports_scalar_and_utf16_peers() {
        let requested = "🦀 GTK verified ";
        for text_offset_model in [
            FakeTextOffsetModel::UnicodeScalars,
            FakeTextOffsetModel::Utf16CodeUnits,
        ] {
            let (_bus, peer, client, state) = start_editable_fixture(
                "",
                FakeEditableConfig {
                    text_offset_model,
                    ..Default::default()
                },
            )
            .await;

            let outcome = editable_outcome(
                dispatch_editable_fixture(&client, &peer, requested)
                    .await
                    .unwrap(),
            );

            assert_eq!(
                outcome,
                EditableTextSetOutcome::Verified,
                "{text_offset_model:?}"
            );
            let state = state.lock().unwrap();
            assert_eq!(state.mutations, 1);
            assert_eq!(state.contents, requested);
        }
    }

    #[tokio::test]
    async fn editable_text_non_bmp_matching_count_does_not_accept_different_content() {
        let requested = "🦀 GTK verified ";
        let published = "🦀 GTK verified!";
        assert_eq!(requested.chars().count(), published.chars().count());
        assert_eq!(
            requested.encode_utf16().count(),
            published.encode_utf16().count()
        );
        for text_offset_model in [
            FakeTextOffsetModel::UnicodeScalars,
            FakeTextOffsetModel::Utf16CodeUnits,
        ] {
            let (_bus, peer, client, state) = start_editable_fixture(
                published,
                FakeEditableConfig {
                    mutation: FakeMutation::NoOp,
                    text_offset_model,
                    ..Default::default()
                },
            )
            .await;

            let outcome = editable_outcome(
                dispatch_editable_fixture(&client, &peer, requested)
                    .await
                    .unwrap(),
            );

            // A last poll can cross the same fixed deadline. Both outcomes
            // leave the write unverified without extending its deadline.
            assert!(
                matches!(
                    outcome,
                    EditableTextSetOutcome::MismatchAfterDeadline
                        | EditableTextSetOutcome::ReadbackTimedOut
                ),
                "{text_offset_model:?}: {outcome:?}"
            );
            let state = state.lock().unwrap();
            assert_eq!(state.mutations, 1);
            assert!(state.get_text_reads > 0, "{text_offset_model:?}");
            assert_eq!(state.contents, published);
        }
    }

    #[tokio::test]
    async fn editable_text_readback_chunks_utf16_without_splitting_non_bmp() {
        let (_bus, peer, client, state) = start_editable_fixture(
            "",
            FakeEditableConfig {
                text_offset_model: FakeTextOffsetModel::Utf16CodeUnits,
                ..Default::default()
            },
        )
        .await;
        let mut expected = "a".repeat(EDITABLE_TEXT_READ_CHUNK_UNITS - 1);
        // The crab's surrogate pair straddles the first 4096-unit read boundary.
        expected.push_str("🦀é");
        expected.push_str(&"内容\n".repeat(1_200));
        assert!(expected.encode_utf16().count() > MAX_TEXT_READBACK_CHARS as usize);

        let outcome = editable_outcome(
            dispatch_editable_fixture(&client, &peer, &expected)
                .await
                .unwrap(),
        );

        assert_eq!(outcome, EditableTextSetOutcome::Verified);
        let state = state.lock().unwrap();
        assert_eq!(state.mutations, 1);
        assert!(state.get_text_reads >= 2);
        assert_eq!(state.contents, expected);
    }

    #[tokio::test]
    async fn editable_text_readback_waits_for_async_publication() {
        let (_bus, peer, client, state) = start_editable_fixture(
            "pending",
            FakeEditableConfig {
                mutation: FakeMutation::Delayed,
                ..Default::default()
            },
        )
        .await;

        let outcome = editable_outcome(
            dispatch_editable_fixture(&client, &peer, "published asynchronously")
                .await
                .unwrap(),
        );

        assert_eq!(outcome, EditableTextSetOutcome::Verified);
        let state = state.lock().unwrap();
        assert_eq!(state.mutations, 1);
        assert!(state.character_count_reads > 1);
        assert_eq!(state.contents, "published asynchronously");
    }

    #[tokio::test]
    async fn editable_text_normalization_mismatch_is_not_verified() {
        let (_bus, peer, client, state) = start_editable_fixture(
            "",
            FakeEditableConfig {
                mutation: FakeMutation::Normalize,
                ..Default::default()
            },
        )
        .await;

        let outcome = editable_outcome(
            dispatch_editable_fixture(&client, &peer, "first\r\nsecond\n")
                .await
                .unwrap(),
        );

        // A last poll can cross the same fixed deadline. Both outcomes mean
        // an unverified write; neither permits verification or replay.
        assert!(
            matches!(
                outcome,
                EditableTextSetOutcome::MismatchAfterDeadline
                    | EditableTextSetOutcome::ReadbackTimedOut
            ),
            "{outcome:?}"
        );
        let state = state.lock().unwrap();
        assert_eq!(state.mutations, 1);
        assert!(state.character_count_reads > 1);
        assert_eq!(state.contents, "first\nsecond\n");
    }

    #[tokio::test]
    async fn password_text_is_unverifiable_even_when_requested_text_is_bullets() {
        let (_bus, peer, client, state) = start_editable_fixture(
            "",
            FakeEditableConfig {
                mutation: FakeMutation::Mask,
                role: atspi::Role::PasswordText,
                ..Default::default()
            },
        )
        .await;

        let outcome = editable_outcome(
            dispatch_editable_fixture(&client, &peer, "••••••••")
                .await
                .unwrap(),
        );

        assert_eq!(outcome, EditableTextSetOutcome::PasswordUnverifiable);
        let state = state.lock().unwrap();
        assert_eq!(state.mutations, 1);
        assert_eq!(state.character_count_reads, 0);
        assert_eq!(state.contents, "••••••••");
    }

    #[tokio::test]
    async fn editable_text_missing_text_and_read_errors_are_structured_outcomes() {
        let configs = [
            FakeEditableConfig {
                has_text: false,
                ..Default::default()
            },
            FakeEditableConfig {
                text: FakeTextBehavior::CharacterCountError,
                ..Default::default()
            },
            FakeEditableConfig {
                text: FakeTextBehavior::GetTextError,
                ..Default::default()
            },
        ];

        for config in configs {
            let (_bus, peer, client, state) = start_editable_fixture("before", config).await;
            let outcome = editable_outcome(
                dispatch_editable_fixture(&client, &peer, "readback may have changed")
                    .await
                    .unwrap(),
            );
            assert_eq!(outcome, EditableTextSetOutcome::ReadbackFailed);
            assert_eq!(state.lock().unwrap().mutations, 1);
        }
    }

    #[tokio::test]
    async fn editable_text_negative_counts_and_stalled_readback_are_structured_outcomes() {
        let cases = [
            (
                FakeTextBehavior::NegativeCount,
                EditableTextSetOutcome::ReadbackFailed,
            ),
            (
                FakeTextBehavior::StallCharacterCount,
                EditableTextSetOutcome::ReadbackTimedOut,
            ),
        ];

        for (text, expected) in cases {
            let (_bus, peer, client, state) = start_editable_fixture(
                "before",
                FakeEditableConfig {
                    text,
                    ..Default::default()
                },
            )
            .await;
            let outcome = editable_outcome(
                dispatch_editable_fixture(&client, &peer, "after")
                    .await
                    .unwrap(),
            );
            assert_eq!(outcome, expected);
            let state = state.lock().unwrap();
            assert_eq!(state.mutations, 1);
            assert_eq!(state.get_text_reads, 0);
        }
    }

    #[tokio::test]
    async fn editable_text_rejection_and_mutation_errors_remain_errors() {
        let cases = [
            (FakeMutation::Reject, "rejected"),
            (FakeMutation::Fail, "failed to set"),
        ];

        for (mutation, expected_error) in cases {
            let (_bus, peer, client, state) = start_editable_fixture(
                "before",
                FakeEditableConfig {
                    mutation,
                    ..Default::default()
                },
            )
            .await;
            let error = dispatch_editable_fixture(&client, &peer, "after")
                .await
                .unwrap_err();
            assert!(error.to_string().contains(expected_error));
            let state = state.lock().unwrap();
            assert_eq!(state.mutations, 1);
            assert_eq!(state.character_count_reads, 0);
        }
    }

    #[tokio::test]
    async fn numeric_value_dispatch_remains_isolated_from_editable_text() {
        let (_bus, peer, client, state) = start_editable_fixture(
            "unchanged",
            FakeEditableConfig {
                has_value: true,
                ..Default::default()
            },
        )
        .await;

        let invocation = dispatch_editable_fixture(&client, &peer, "42.5")
            .await
            .unwrap();

        match invocation {
            ValueSetInvocation::Numeric { value } => assert_eq!(value, 42.5),
            ValueSetInvocation::EditableText { .. } => panic!("expected numeric dispatch"),
        }
        let state = state.lock().unwrap();
        assert_eq!(state.numeric_value, 42.5);
        assert_eq!(state.numeric_writes, 1);
        assert_eq!(state.mutations, 0);
        assert_eq!(state.character_count_reads, 0);
        assert_eq!(state.contents, "unchanged");
    }

    #[tokio::test]
    async fn qt_action_names_do_not_depend_on_localized_names() {
        let bus = PrivateBus::start("cul-atspi-bus");
        let address = bus.address();
        let peer = zbus::connection::Builder::address(address)
            .unwrap()
            .serve_at("/actions/qt", FakeQtAction)
            .unwrap()
            .build()
            .await
            .unwrap();
        let client = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();
        let action = ActionProxy::builder(&client)
            .destination(peer.unique_name().unwrap().clone())
            .unwrap()
            .path("/actions/qt")
            .unwrap()
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .await
            .unwrap();

        let actions = timeout(Duration::from_secs(1), read_actions(&action))
            .await
            .expect("Qt action reads must not require GetLocalizedName")
            .unwrap();

        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].name, "Press");
        assert_eq!(actions[0].description, "Eylemi tetikler");
        assert_eq!(actions[1].name, "Set Focus");
        assert_eq!(actions[1].description, "Odağı ayarlar");
        assert_eq!(select_named_action_index(&actions, "press").unwrap(), 0);
    }

    #[tokio::test]
    async fn pid_roots_keep_all_toolkits_and_a_missing_pid_stays_empty() {
        let bus = PrivateBus::start("cul-atspi-roots");
        let root_path = "/org/a11y/atspi/accessible/root";
        let mut peers = Vec::new();
        for child_count in [0, 1] {
            let children = (0..child_count)
                .map(|_| (String::new(), "/child".try_into().unwrap()))
                .collect();
            peers.push(
                zbus::connection::Builder::address(bus.address())
                    .unwrap()
                    .serve_at(
                        root_path,
                        FakeAccessible {
                            role: atspi::Role::Application,
                            name: "qt-app".into(),
                            children,
                            has_action: false,
                        },
                    )
                    .unwrap()
                    .build()
                    .await
                    .unwrap(),
            );
        }
        let conn = AccessibilityConnection::from_address(bus.address().parse().unwrap())
            .await
            .unwrap();
        let roots = peers
            .iter()
            .map(|peer| {
                object_ref_from_id(&format!("{}{root_path}", peer.unique_name().unwrap())).unwrap()
            })
            .collect::<Vec<_>>();
        let pid = std::process::id();
        let mut budget = MAX_DISCOVERY_CHILD_READS;
        let selected = select_roots(&conn, roots.clone(), None, Some(pid), None, &mut budget).await;
        assert_eq!(selected.roots, roots);
        assert_eq!(selected.pid, Some(pid));
        assert!(selected.scoped);
        assert!(selected.app_filter_matched);

        let explicit = object_ref_id(&roots[1]);
        let selected = select_roots(
            &conn,
            roots.clone(),
            Some(&explicit),
            Some(pid),
            None,
            &mut budget,
        )
        .await;
        assert_eq!(selected.roots, vec![roots[1].clone()]);
        assert_eq!(selected.pid, Some(pid));
        assert!(selected.app_filter_matched);

        let selected = select_roots(
            &conn,
            roots.clone(),
            None,
            Some(u32::MAX),
            None,
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());
        assert_eq!(selected.pid, None);
        assert!(selected.scoped);
        assert!(!selected.app_filter_matched);

        // An app named like a listed window's title is not that window's app.
        let selected = select_roots(
            &conn,
            roots.clone(),
            None,
            Some(u32::MAX),
            Some(&AppLookup::Title("qt-app".into())),
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());
        assert_eq!(selected.pid, None);
        assert!(selected.scoped);

        // The title is a fallback only: the pid's own roots win.
        let selected = select_roots(
            &conn,
            roots.clone(),
            None,
            Some(pid),
            Some(&AppLookup::Title("no such window".into())),
            &mut budget,
        )
        .await;
        assert_eq!(selected.roots, roots);
        assert_eq!(selected.pid, Some(pid));

        let selected = select_roots(
            &conn,
            roots,
            None,
            Some(u32::MAX),
            Some(&AppLookup::Title("no such window".into())),
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());
        assert!(!selected.app_filter_matched);
    }

    #[tokio::test]
    async fn indexed_children_resolve_webkit_names_on_the_accessibility_bus() {
        let bus = PrivateBus::start("cul-atspi-bus");
        let address = bus.address();

        let webkit_name = "org.webkit.MockWebProcess";
        let child_path = "/org/a11y/webkit/accessible/child";
        let webkit = zbus::connection::Builder::address(address)
            .unwrap()
            .name(webkit_name)
            .unwrap()
            .serve_at(
                child_path,
                FakeAccessible {
                    role: atspi::Role::Application,
                    name: "WebKit page".into(),
                    children: Vec::new(),
                    has_action: true,
                },
            )
            .unwrap()
            .serve_at(child_path, FakeWebKitAction::default())
            .unwrap()
            .build()
            .await
            .unwrap();
        let owner = webkit.unique_name().unwrap().to_string();
        let gtk = zbus::connection::Builder::address(address)
            .unwrap()
            .serve_at(
                "/org/a11y/atspi/accessible/root",
                FakeAccessible {
                    role: atspi::Role::Application,
                    name: "GTK socket".into(),
                    has_action: false,
                    children: vec![
                        (webkit_name.into(), child_path.try_into().unwrap()),
                        (owner.clone(), child_path.try_into().unwrap()),
                        (String::new(), "/org/a11y/atspi/null".try_into().unwrap()),
                        (
                            "org.webkit.UnownedWebProcess".into(),
                            child_path.try_into().unwrap(),
                        ),
                    ],
                },
            )
            .unwrap()
            .build()
            .await
            .unwrap();
        let client = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();
        let proxy = AccessibleProxy::builder(&client)
            .destination(gtk.unique_name().unwrap().clone())
            .unwrap()
            .path("/org/a11y/atspi/accessible/root")
            .unwrap()
            .build()
            .await
            .unwrap();
        let mut remaining = 4;
        let reply = proxy
            .inner()
            .call_method("GetChildAtIndex", &(0_i32,))
            .await
            .unwrap();
        assert_eq!(reply.body().signature().to_string(), "(so)");
        let batch = children_up_to(&proxy, 4, &mut remaining).await.unwrap();

        assert_eq!(batch.attempted, 4);
        assert_eq!(remaining, 0);
        assert!(batch.incomplete, "an unresolved child must mark the exact tree incomplete");
        assert_eq!(batch.items.len(), 3, "only the unowned name should fail");
        assert_eq!(batch.items[0].name_as_str(), Some(owner.as_str()));
        assert_eq!(batch.items[0].path_as_str(), child_path);
        assert_eq!(batch.items[0], batch.items[1]);
        assert!(batch.items[2].is_null());

        // The canonical reference remains usable by the normal read/action path.
        let child = batch.items[0].as_accessible_proxy(&client).await.unwrap();
        assert_eq!(child.name().await.unwrap(), "WebKit page");
        assert_eq!(
            object_ref_from_id(&object_ref_id(&batch.items[0])).unwrap(),
            batch.items[0]
        );
        let action = child.proxies().await.unwrap().action().await.unwrap();
        let actions = timeout(Duration::from_secs(1), read_actions(&action))
            .await
            .expect("indexed action reads must not wait for GetActions")
            .unwrap();
        assert_eq!(actions.len(), 1);
        assert_eq!(actions[0].name, "click");
        assert_eq!(actions[0].description, "Activate the control");
        assert_eq!(actions[0].keybinding, "Return");
        assert_eq!(select_named_action_index(&actions, "click").unwrap(), 0);
        assert!(action.do_action(0).await.unwrap());
    }

    #[tokio::test]
    async fn indexed_actions_bound_untrusted_counts_before_reading_indices() {
        let bus = PrivateBus::start("cul-atspi-bus");
        let address = bus.address();
        let name_reads = Arc::new(AtomicUsize::new(0));
        let counts = [
            -1,
            MAX_ACTIONS_PER_OBJECT + 1,
            i32::MAX,
            0,
            MAX_ACTIONS_PER_OBJECT,
        ];
        let mut builder = zbus::connection::Builder::address(address).unwrap();
        for (index, count) in counts.iter().enumerate() {
            builder = builder
                .serve_at(
                    format!("/actions/{index}"),
                    FakeWebKitAction {
                        count: *count,
                        name_reads: Arc::clone(&name_reads),
                        ..Default::default()
                    },
                )
                .unwrap();
        }
        let peer = builder.build().await.unwrap();
        let client = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();

        for (index, count) in counts.iter().enumerate() {
            let action = ActionProxy::builder(&client)
                .destination(peer.unique_name().unwrap().clone())
                .unwrap()
                .path(format!("/actions/{index}"))
                .unwrap()
                .cache_properties(zbus::proxy::CacheProperties::No)
                .build()
                .await
                .unwrap();
            let result = timeout(Duration::from_secs(1), read_actions(&action))
                .await
                .expect("untrusted counts must not cause unbounded work");
            if (0..=MAX_ACTIONS_PER_OBJECT).contains(count) {
                assert_eq!(result.unwrap().len(), *count as usize);
            } else {
                let error = result.unwrap_err().to_string();
                assert!(error.contains("action count"), "{error}");
                assert_eq!(name_reads.load(Ordering::SeqCst), 0);
            }
        }
        assert_eq!(
            name_reads.load(Ordering::SeqCst),
            MAX_ACTIONS_PER_OBJECT as usize
        );
    }

    #[tokio::test]
    async fn indexed_actions_time_out_the_entire_read() {
        let bus = PrivateBus::start("cul-atspi-bus");
        let address = bus.address();
        let name_reads = Arc::new(AtomicUsize::new(0));
        let peer = zbus::connection::Builder::address(address)
            .unwrap()
            .serve_at(
                "/actions/stalled",
                FakeWebKitAction {
                    stall_indexed_reads: true,
                    name_reads: Arc::clone(&name_reads),
                    ..Default::default()
                },
            )
            .unwrap()
            .build()
            .await
            .unwrap();
        let client = zbus::connection::Builder::address(address)
            .unwrap()
            .build()
            .await
            .unwrap();
        let action = ActionProxy::builder(&client)
            .destination(peer.unique_name().unwrap().clone())
            .unwrap()
            .path("/actions/stalled")
            .unwrap()
            .cache_properties(zbus::proxy::CacheProperties::No)
            .build()
            .await
            .unwrap();

        let error = timeout(
            ACTION_QUERY_TIMEOUT + Duration::from_secs(1),
            read_actions(&action),
        )
        .await
        .expect("indexed reads must have an overall deadline")
        .unwrap_err();
        assert!(error.to_string().contains("5-second deadline"));
        assert_eq!(name_reads.load(Ordering::SeqCst), 1);
    }

    fn app_children(children: &[(&str, &str)]) -> Vec<(String, Option<String>)> {
        children
            .iter()
            .map(|(role, name)| (role.to_string(), Some(name.to_string())))
            .collect()
    }

    #[test]
    fn a_window_title_picks_one_of_several_app_windows() {
        let chromium = app_children(&[
            ("frame", "GitHub - Chromium"),
            ("frame", "PlanetScale - Chromium"),
            ("menu", ""),
        ]);
        assert_eq!(
            matching_window(&chromium, "PlanetScale - Chromium"),
            Some(1)
        );
        assert_eq!(
            matching_window(&chromium, "planetscale - chromium"),
            Some(1)
        );
        // A title substring, as a caller passes it.
        assert_eq!(matching_window(&chromium, "PlanetScale"), Some(1));
        // Matches every window: keep them all.
        assert_eq!(matching_window(&chromium, "Chromium"), None);
        assert_eq!(matching_window(&chromium, "Gmail"), None);
    }

    #[test]
    fn selection_counts_above_the_bound_fail_rather_than_truncate() {
        assert_eq!(validate_selection_count(0).unwrap(), 0);
        assert_eq!(validate_selection_count(1).unwrap(), 1);
        assert_eq!(validate_selection_count(MAX_TEXT_SELECTIONS).unwrap(), 8);
        // Above the bound, a truncated prefix would be presented as the
        // complete baseline: it must fail the read instead.
        assert!(validate_selection_count(MAX_TEXT_SELECTIONS + 1).is_err());
        assert!(validate_selection_count(100).is_err());
        assert!(validate_selection_count(-1).is_err());
        assert!(validate_selection_count(i32::MIN).is_err());
    }

    #[test]
    fn invalid_editable_character_count_is_not_an_empty_draft() {
        assert!(validate_editable_character_count(-1, 20).is_err());
        assert_eq!(validate_editable_character_count(0, 20).unwrap(), 0);
        assert!(validate_editable_character_count(21, 20).is_err());
    }

    #[tokio::test]
    async fn selection_observation_propagates_each_accessibility_failure() {
        let caret_error = read_text_selection_state(
            4,
            || async { Err(anyhow!("caret unavailable")) },
            || async { Ok(0) },
            |_| async { Ok((0, 0)) },
        ).await.unwrap_err();
        assert!(format!("{caret_error:#}").contains("caret unavailable"));

        let count_error = read_text_selection_state(
            4,
            || async { Ok(2) },
            || async { Err(anyhow!("selection count unavailable")) },
            |_| async { Ok((0, 0)) },
        ).await.unwrap_err();
        assert!(format!("{count_error:#}").contains("selection count unavailable"));

        let selection_error = read_text_selection_state(
            4,
            || async { Ok(2) },
            || async { Ok(2) },
            |index| async move {
                if index == 1 { Err(anyhow!("selection unavailable")) } else { Ok((0, 1)) }
            },
        ).await.unwrap_err();
        assert!(format!("{selection_error:#}").contains("selection unavailable"));

        let invalid = read_text_selection_state(
            4, || async { Ok(2) }, || async { Ok(1) }, |_| async { Ok((1, 5)) },
        ).await;
        assert!(invalid.is_err());
        let (caret, selections) = read_text_selection_state(
            4, || async { Ok(2) }, || async { Ok(1) }, |_| async { Ok((1, 3)) },
        ).await.unwrap();
        assert_eq!(caret, Some(2));
        assert_eq!((selections[0].start_offset, selections[0].end_offset), (1, 3));
    }

    #[test]
    fn truncated_snapshot_is_not_proof_of_uniqueness() {
        let complete = AccessibilitySnapshot {
            nodes: Vec::new(),
            scoped: true,
            root_pid: Some(4242),
            app_filter_matched: true,
            truncated: false,
            window_scope: None,
            window_scope_error: None,
            matched_by_window_title: false,
        };
        assert!(require_complete_snapshot(&complete).is_ok());
        let truncated = AccessibilitySnapshot {
            truncated: true,
            ..complete
        };
        assert!(
            require_complete_snapshot(&truncated).is_err(),
            "a truncated tree may omit a duplicate frame or menu"
        );
    }

    #[test]
    fn a_decorated_compositor_title_picks_the_frame_it_decorates() {
        let chromium = app_children(&[
            ("frame", "GitHub - Chromium"),
            ("frame", "PlanetScale - Chromium"),
        ]);
        assert_eq!(
            matching_window(&chromium, "PlanetScale - Chromium (Profile 1)"),
            Some(1)
        );
        // Both names are decorated prefixes: the longest wins.
        let nested = app_children(&[("frame", "Docs"), ("frame", "Docs - Settings")]);
        assert_eq!(
            matching_window(&nested, "Docs - Settings (Profile 1)"),
            Some(1)
        );
        // A name inside the title but not its prefix is not a decoration.
        let generic = app_children(&[("frame", "Settings"), ("frame", "Mail")]);
        assert_eq!(
            matching_window(&generic, "Docs - Settings (Profile 1)"),
            None
        );
        assert_eq!(matching_window(&generic, "Mailbox"), None);
    }

    #[test]
    fn an_exact_window_name_wins_over_a_substring_match() {
        let windows = app_children(&[("frame", "Docs"), ("frame", "Docs - Settings")]);
        assert_eq!(matching_window(&windows, "Docs"), Some(0));
    }

    #[test]
    fn narrowing_keeps_popups_and_dialogs_beside_the_window() {
        let chromium = app_children(&[
            ("frame", "GitHub - Chromium"),
            ("frame", "PlanetScale - Chromium"),
            ("window", ""),
            ("dialog", "Open File"),
            ("menu", ""),
        ]);
        let chosen = matching_window(&chromium, "PlanetScale").unwrap();
        assert_eq!(
            kept_beside_window(&chromium, chosen),
            [false, true, true, true, true]
        );
    }

    #[test]
    fn narrowing_a_gtk4_window_drops_the_apps_other_windows() {
        // GTK 4 gives every top-level window the role `window`.
        let gtk4 = app_children(&[
            ("window", "Fixture Window A"),
            ("window", "Fixture Window B"),
            ("window", ""),
            ("dialog", "Open File"),
        ]);
        let chosen = matching_window(&gtk4, "Fixture Window A").unwrap();
        assert_eq!(kept_beside_window(&gtk4, chosen), [true, false, true, true]);
        // Beside a `frame`, a named `window` is a popup of the app and stays.
        let chromium = app_children(&[
            ("frame", "GitHub - Chromium"),
            ("frame", "PlanetScale - Chromium"),
            ("window", "Bookmarks"),
        ]);
        let chosen = matching_window(&chromium, "GitHub").unwrap();
        assert_eq!(kept_beside_window(&chromium, chosen), [true, false, true]);
    }

    #[test]
    fn a_root_found_through_a_window_title_keeps_only_those_windows() {
        let terminal = app_children(&[
            ("frame", "dev@host: ~/myapp"),
            ("frame", "dev@host: ~/secrets"),
            ("window", "Bookmarks"),
            ("frame", ""),
            ("dialog", "Preferences"),
            ("file chooser", "Open File"),
        ]);
        assert_eq!(
            kept_for_window_needle(&terminal, "myapp"),
            [true, false, false, false, false, false]
        );
        // Without a `frame`, a named `window` is one of the app's windows.
        let gtk4 = app_children(&[("window", "myapp"), ("window", "secrets"), ("window", "")]);
        assert_eq!(kept_for_window_needle(&gtk4, "myapp"), [true, false, false]);
    }

    #[test]
    fn gtk_application_role_windows_are_scoped_as_app_children() {
        let children = [
            ("application".into(), Some("Window A".into())),
            ("application".into(), Some("Window B".into())),
            ("application".into(), None),
            ("panel".into(), Some("Window A".into())),
        ];

        assert!(!is_window_role("application"));
        assert_eq!(matching_window(&children, "Window A"), Some(0));
        assert_eq!(kept_beside_window(&children, 0), [true, false, false, false]);
        assert_eq!(
            kept_for_window_needle(&children, "window b"),
            [false, true, false, false]
        );
        assert_eq!(matching_window(&children, "Window"), None);
        assert_eq!(
            kept_for_window_needle(&children, "missing"),
            [false, false, false, false]
        );
    }

    #[test]
    fn a_dialog_target_of_a_gtk4_app_drops_the_apps_windows() {
        let gtk4 = app_children(&[
            ("window", "Main A"),
            ("window", "Main B"),
            ("dialog", "Preferences"),
        ]);
        let chosen = matching_window(&gtk4, "Preferences").unwrap();
        assert_eq!(kept_beside_window(&gtk4, chosen), [false, false, true]);
    }

    #[test]
    fn a_whole_name_is_not_part_of_another_word() {
        assert!(has_whole_name("Google Chrome", "chrome"));
        assert!(has_whole_name("org.gnome.Nautilus", "nautilus"));
        assert!(!has_whole_name("ghostwriter", "writer"));
        assert!(!has_whole_name("Résumé", "sum"));
        assert!(!has_whole_name("anything", ""));
    }

    async fn serve_scope_root(
        bus: &PrivateBus,
        name: &str,
        windows: &[(&str, atspi::Role)],
    ) -> (zbus::Connection, ObjectRefOwned) {
        let root_path = "/org/a11y/atspi/accessible/root";
        let peer = zbus::connection::Builder::address(bus.address())
            .unwrap().build().await.unwrap();
        let unique = peer.unique_name().unwrap().to_string();
        let mut children = Vec::new();
        for (index, (title, role)) in windows.iter().enumerate() {
            let path = format!("/org/a11y/atspi/accessible/window{index}");
            peer.object_server().at(path.as_str(), FakeAccessible {
                role: *role,
                name: (*title).into(),
                children: Vec::new(),
                has_action: false,
            }).await.unwrap();
            children.push((unique.clone(), path.as_str().try_into().unwrap()));
        }
        peer.object_server().at(root_path, FakeAccessible {
            role: atspi::Role::Application,
            name: name.into(),
            children,
            has_action: false,
        }).await.unwrap();
        (peer, object_ref_from_id(&format!("{unique}{root_path}")).unwrap())
    }

    #[tokio::test]
    async fn decoration_roots_are_excluded_from_both_title_lookups_for_all_roles() {
        use atspi::Role::{Application, Frame, Window};

        let bus = PrivateBus::start("cul-decorations");
        let windows = [("Decorated window", Window), ("Decorated frame", Frame), ("Decorated GTK window", Application)];
        let (_peer, root) = serve_scope_root(&bus, MUTTER_DECORATION_APP, &windows).await;
        let conn = AccessibilityConnection::from_address(bus.address().parse().unwrap()).await.unwrap();
        for (title, _) in windows {
            let mut reads = MAX_DISCOVERY_CHILD_READS;
            let selected = select_roots(&conn, vec![root.clone()], None, None,
                Some(&AppLookup::Title(title.into())), &mut reads).await;
            assert!(selected.roots.is_empty());
            let selected = select_roots(&conn, vec![root.clone()], Some(title), None, None, &mut reads).await;
            assert!(selected.roots.is_empty());
            assert_eq!(reads, MAX_DISCOVERY_CHILD_READS);
        }
    }

    #[tokio::test]
    async fn window_scope_resolves_a_unique_match_across_all_candidate_roots() {
        use atspi::Role::{Application, Frame, Window};

        let bus = PrivateBus::start("cul-window-roots");
        let (_first, first) = serve_scope_root(&bus, "editor", &[("Main window", Frame), ("Shared", Window)]).await;
        let (_second, second) = serve_scope_root(&bus, "editor", &[("Focused document", Application), ("Shared", Application)]).await;
        let (_unnamed, unnamed) = serve_scope_root(&bus, "blank editor", &[("", Frame)]).await;
        let conn = AccessibilityConnection::from_address(bus.address().parse().unwrap()).await.unwrap();
        for (app, pid) in [(Some("editor"), None), (None, Some(std::process::id()))] {
            let mut reads = MAX_DISCOVERY_CHILD_READS;
            let selected = select_roots(&conn, vec![first.clone(), second.clone()], app, pid, None, &mut reads).await;
            assert_eq!(selected.roots.len(), 2);
            let matched = select_window_root(&conn, selected.roots.clone(), "Focused document", &mut reads).await.unwrap();
            assert!(matched.root == second);
            assert_eq!(matched.children.len(), 1);
            assert!(matches!(select_window_root(&conn, selected.roots.clone(), "Shared", &mut reads).await,
                Err(WindowScopeError::Ambiguous)));
            assert!(matches!(select_window_root(&conn, selected.roots, "Focused document", &mut 2).await,
                Err(WindowScopeError::Incomplete)));
        }
        let mut reads = MAX_DISCOVERY_CHILD_READS;
        for only_root in [first, unnamed] {
            assert!(matches!(select_window_root(&conn, vec![only_root], "Compositor title", &mut reads).await,
                Err(WindowScopeError::Missing)));
        }
    }

    const WAKE_REFUSED: usize = 0;
    const WAKE_HANGS: usize = 1;
    const WAKE_TAKEN: usize = 2;

    /// The app root or a window of a Chromium app without a page.
    struct AsleepChromium {
        children: Vec<(String, OwnedObjectPath)>,
        relations: Arc<AtomicUsize>,
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl AsleepChromium {
        #[zbus(property)]
        fn child_count(&self) -> i32 {
            self.children.len() as i32
        }

        fn get_interfaces(&self) -> Vec<&str> {
            vec!["org.a11y.atspi.Accessible", "org.a11y.atspi.Application"]
        }

        fn get_child_at_index(&self, index: i32) -> ((String, OwnedObjectPath),) {
            (self.children[index as usize].clone(),)
        }

        async fn get_relation_set(&self) -> zbus::fdo::Result<Vec<u32>> {
            match self.relations.load(Ordering::SeqCst) {
                WAKE_REFUSED => Err(zbus::fdo::Error::Failed("not now".into())),
                WAKE_HANGS => std::future::pending().await,
                _ => Ok(Vec::new()),
            }
        }
    }

    struct ChromiumApplication;

    #[zbus::interface(name = "org.a11y.atspi.Application")]
    impl ChromiumApplication {
        #[zbus(property)]
        fn toolkit_name(&self) -> &str {
            "Chromium"
        }
    }

    #[tokio::test]
    async fn a_window_is_woken_once_it_takes_the_request() {
        let bus = PrivateBus::start("cul-atspi-wake");
        let app = zbus::connection::Builder::address(bus.address())
            .unwrap()
            .build()
            .await
            .unwrap();
        let unique = app.unique_name().unwrap().to_string();
        let relations = Arc::new(AtomicUsize::new(WAKE_REFUSED));
        let server = app.object_server();
        for (path, children, relations) in [
            ("/window", Vec::new(), Arc::clone(&relations)),
            (
                "/app",
                vec![(unique.clone(), "/window".try_into().unwrap())],
                Arc::new(AtomicUsize::new(WAKE_TAKEN)),
            ),
        ] {
            let node = AsleepChromium {
                children,
                relations,
            };
            server.at(path, node).await.unwrap();
        }
        server.at("/app", ChromiumApplication).await.unwrap();
        let conn = AccessibilityConnection::from_address(bus.address().parse().unwrap())
            .await
            .unwrap();
        let roots = [object_ref_from_id(&format!("{unique}/app")).unwrap()];
        let window = format!("{unique}/window");
        let woken = || WOKEN.lock().unwrap().contains(&window);

        // A refused request, and one that is cut off, leave the window to be
        // asked again. The app that hangs is given up on.
        wake_pages(&conn, &roots).await;
        assert!(!woken());
        relations.store(WAKE_HANGS, Ordering::SeqCst);
        timeout(WAKE_TIMEOUT * 4, wake_pages(&conn, &roots))
            .await
            .expect("waking an app that hangs did not stop");
        assert!(!woken());

        relations.store(WAKE_TAKEN, Ordering::SeqCst);
        wake_pages(&conn, &roots).await;
        assert!(woken());
    }

    #[tokio::test]
    async fn a_name_in_a_window_title_is_not_the_app() {
        let bus = PrivateBus::start("cul-atspi-titles");
        let root_path = "/org/a11y/atspi/accessible/root";
        // An app named for what it is, and a terminal whose windows show the
        // other app's name in their titles.
        let mut peers = Vec::new();
        let frame = atspi::Role::Frame;
        for (app, role, titles) in [
            ("myapp", frame, vec!["MyApp"]),
            (
                "ptyxis",
                frame,
                vec!["dev@host: ~/myapp", "dev@host: ~/secrets"],
            ),
            ("code", frame, vec!["main.rs"]),
            ("console", frame, vec!["code"]),
            ("Terminal", frame, vec!["Terminal"]),
            (
                "Firefox",
                frame,
                vec!["Terminal - Wikipedia \u{2014} Mozilla Firefox"],
            ),
            ("ghostcode", frame, vec!["Untitled"]),
            ("panel", atspi::Role::Menu, vec!["Signal"]),
        ] {
            let peer = zbus::connection::Builder::address(bus.address())
                .unwrap()
                .build()
                .await
                .unwrap();
            let unique = peer.unique_name().unwrap().to_string();
            let mut children = Vec::new();
            for (index, title) in titles.into_iter().enumerate() {
                let path = format!("/org/a11y/atspi/accessible/window{index}");
                peer.object_server()
                    .at(
                        path.as_str(),
                        FakeAccessible {
                            role,
                            name: title.into(),
                            children: Vec::new(),
                            has_action: false,
                        },
                    )
                    .await
                    .unwrap();
                children.push((unique.clone(), path.as_str().try_into().unwrap()));
            }
            peer.object_server()
                .at(
                    root_path,
                    FakeAccessible {
                        role: atspi::Role::Application,
                        name: app.into(),
                        children,
                        has_action: false,
                    },
                )
                .await
                .unwrap();
            peers.push(peer);
        }
        let conn = AccessibilityConnection::from_address(bus.address().parse().unwrap())
            .await
            .unwrap();
        let roots = peers
            .iter()
            .map(|peer| {
                object_ref_from_id(&format!("{}{root_path}", peer.unique_name().unwrap())).unwrap()
            })
            .collect::<Vec<_>>();
        let (app, terminal) = (roots[0].clone(), roots[1].clone());
        let mut budget = MAX_DISCOVERY_CHILD_READS;

        // The app that has the name wins over a window title that contains it.
        let selected =
            select_roots(&conn, roots.clone(), Some("MyApp"), None, None, &mut budget).await;
        assert_eq!(selected.roots, vec![app.clone()]);
        assert!(selected.app_filter_matched);
        assert_eq!(selected.window_needle, None);

        // With no such app, the title finds the terminal, and the snapshot
        // records that, so only the windows with the name are read.
        let selected = select_roots(
            &conn,
            vec![terminal.clone()],
            Some("MyApp"),
            None,
            None,
            &mut budget,
        )
        .await;
        assert_eq!(selected.roots, vec![terminal.clone()]);
        assert_eq!(selected.window_needle.as_deref(), Some("myapp"));

        // A listed window whose pid owns no root finds its app by its whole
        // title, never a terminal whose title contains it.
        let selected = select_roots(
            &conn,
            roots.clone(),
            None,
            Some(u32::MAX),
            Some(&AppLookup::Title("MyApp".into())),
            &mut budget,
        )
        .await;
        assert_eq!(selected.roots, vec![app]);
        let selected = select_roots(
            &conn,
            vec![terminal.clone()],
            None,
            Some(u32::MAX),
            Some(&AppLookup::Title("MyApp".into())),
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());
        assert!(selected.scoped);
        assert!(!selected.app_filter_matched);

        // Only a window with exactly that title counts: not an app that is
        // named like it, nor a window named like the start of it.
        for (title, expected) in [
            ("code", &roots[3]),
            ("Terminal - Wikipedia \u{2014} Mozilla Firefox", &roots[5]),
        ] {
            for pid in [None, Some(u32::MAX)] {
                let mut budget = MAX_DISCOVERY_CHILD_READS;
                let selected = select_roots(
                    &conn,
                    roots.clone(),
                    None,
                    pid,
                    Some(&AppLookup::Title(title.into())),
                    &mut budget,
                )
                .await;
                assert_eq!(selected.roots, vec![expected.clone()], "{title} {pid:?}");
                assert!(selected.scoped);
            }
        }
        // A listed window whose app is not there gets no other app's tree,
        // and does not widen to the desktop.
        for title in ["Terminal - Something", "ptyxis", "no such window"] {
            for pid in [None, Some(u32::MAX)] {
                let mut budget = MAX_DISCOVERY_CHILD_READS;
                let selected = select_roots(
                    &conn,
                    roots.clone(),
                    None,
                    pid,
                    Some(&AppLookup::Title(title.into())),
                    &mut budget,
                )
                .await;
                assert!(selected.roots.is_empty(), "{title} {pid:?}");
                assert!(selected.scoped);
            }
        }
        // A window without a title is found by its class among app names.
        let class = AppLookup::App("Firefox".into());
        let mut budget = MAX_DISCOVERY_CHILD_READS;
        let selected = select_roots(
            &conn,
            roots.clone(),
            None,
            Some(u32::MAX),
            Some(&class),
            &mut budget,
        )
        .await;
        assert_eq!(selected.roots, vec![roots[5].clone()]);
        // A window titled like the class is another app's.
        let class = AppLookup::App("Untitled".into());
        let selected = select_roots(
            &conn,
            roots.clone(),
            None,
            Some(u32::MAX),
            Some(&class),
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());

        // A menu is no window.
        let selected = select_roots(
            &conn,
            roots.clone(),
            Some("signal"),
            None,
            None,
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());

        // An app name goes to the app that has it as a word, not to one that
        // has it inside another word, and never to every root by its role.
        let selected =
            select_roots(&conn, roots.clone(), Some("code"), None, None, &mut budget).await;
        assert_eq!(selected.roots, vec![roots[2].clone()]);
        let selected =
            select_roots(&conn, roots.clone(), Some("ghost"), None, None, &mut budget).await;
        assert_eq!(selected.roots, vec![roots[6].clone()]);
        assert_eq!(selected.window_needle, None);
        let selected = select_roots(
            &conn,
            roots.clone(),
            Some("application"),
            None,
            None,
            &mut budget,
        )
        .await;
        assert!(selected.roots.is_empty());

        // A window's own reference selects its app.
        let window_ref = format!(
            "{}/org/a11y/atspi/accessible/window0",
            peers[1].unique_name().unwrap()
        );
        let selected = select_roots(
            &conn,
            roots.clone(),
            Some(&window_ref),
            None,
            None,
            &mut budget,
        )
        .await;
        assert_eq!(selected.roots, vec![roots[1].clone()]);
    }

    #[test]
    fn one_window_is_narrowed_when_its_title_matches() {
        let single = app_children(&[("frame", "PlanetScale - Chromium"), ("menu", "")]);
        assert_eq!(matching_window(&single, "PlanetScale"), Some(0));
        assert_eq!(matching_window(&single, "Other"), None);
    }

    #[test]
    fn split_object_ref_id_separates_bus_name_and_path() {
        let (name, path) = split_object_ref_id(":1.42/org/a11y/atspi/accessible/7").unwrap();

        assert_eq!(name, ":1.42");
        assert_eq!(path, "/org/a11y/atspi/accessible/7");
    }

    #[test]
    fn select_action_index_uses_named_action() {
        let actions = vec![
            atspi::Action {
                name: "click".to_string(),
                description: "Clicks".to_string(),
                keybinding: String::new(),
            },
            atspi::Action {
                name: "show-menu".to_string(),
                description: "Shows menu".to_string(),
                keybinding: String::new(),
            },
        ];

        assert_eq!(select_action_index(&actions, Some("show-menu")).unwrap(), 1);
    }

    #[test]
    fn cached_action_name_is_revalidated_against_current_actions() {
        let mut actions = vec![atspi::Action {
            name: "show-menu".into(),
            description: "Click".into(),
            keybinding: String::new(),
        }];
        // Neither a stale index nor a matching description may invoke another action.
        assert!(select_named_action_index(&actions, "Click").is_err());
        actions.push(atspi::Action {
            name: "click".into(),
            description: String::new(),
            keybinding: String::new(),
        });
        assert_eq!(select_named_action_index(&actions, "Click").unwrap(), 1);
    }

    #[test]
    fn select_action_index_defaults_to_secondary_when_available() {
        let actions = vec![
            atspi::Action {
                name: "click".to_string(),
                description: String::new(),
                keybinding: String::new(),
            },
            atspi::Action {
                name: "show-menu".to_string(),
                description: String::new(),
                keybinding: String::new(),
            },
        ];

        assert_eq!(select_action_index(&actions, None).unwrap(), 1);
    }

    #[test]
    fn state_labels_serialize_in_bit_order() {
        let labels = state_labels(StateSet::new(atspi::State::Focused | atspi::State::Checked));

        assert_eq!(labels, vec!["checked".to_string(), "focused".to_string()]);
    }

    #[test]
    fn default_snapshot_limits_cover_deep_gtk4_trees() {
        // Nautilus 50 places file-list cells below depth 20 and can expose
        // more than 850 raw nodes. Keep the defaults above that known shape.
        assert_eq!(snapshot_limits(None, None), (1_000, 32));
    }

    #[test]
    fn app_name_needle_ignores_blank_values_and_normalizes_the_rest() {
        assert_eq!(app_name_needle(None), None);
        assert_eq!(app_name_needle(Some("")), None);
        assert_eq!(app_name_needle(Some("   ")), None);
        assert_eq!(
            app_name_needle(Some("Calculator")).as_deref(),
            Some("calculator")
        );
        assert_eq!(
            app_name_needle(Some(" :1.64/org/a11y/atspi/accessible/root ")).as_deref(),
            Some(":1.64/org/a11y/atspi/accessible/root")
        );
    }

    #[test]
    fn requested_snapshot_limits_remain_bounded() {
        assert_eq!(snapshot_limits(Some(0), Some(0)), (1, 0));
        assert_eq!(snapshot_limits(Some(100_000), Some(128)), (10_000, 64));
    }

    #[test]
    fn app_discovery_budget_is_independent_of_requested_tree_size() {
        assert_eq!(snapshot_child_read_budgets(1), (256, 2_048, 1));
    }

    #[test]
    fn traversal_attempts_and_queue_share_one_work_budget() {
        let mut traversal = BoundedTraversal::new(4);
        traversal.enqueue([1]);

        assert_eq!(traversal.pop(), Some(1));
        traversal.enqueue(2..=10_000);
        assert_eq!(traversal.queue, VecDeque::from([2, 3, 4]));

        assert_eq!(traversal.pop(), Some(2));
        traversal.enqueue(5..=10_000);
        assert_eq!(traversal.queue, VecDeque::from([3, 4]));
        assert_eq!(traversal.pop(), Some(3));
        assert_eq!(traversal.pop(), Some(4));
        assert_eq!(traversal.pop(), None);
        assert_eq!(traversal.attempted, 4);
        assert!(
            traversal.truncated(),
            "dropped enqueue items must be reported"
        );
    }

    #[test]
    fn traversal_that_drains_within_budget_is_not_truncated() {
        let mut traversal = BoundedTraversal::new(3);
        traversal.enqueue([1, 2, 3]);
        assert_eq!(traversal.pop(), Some(1));
        assert_eq!(traversal.pop(), Some(2));
        assert_eq!(traversal.pop(), Some(3));
        assert_eq!(traversal.pop(), None);
        assert!(
            !traversal.truncated(),
            "exactly max_items real nodes is complete"
        );
    }

    #[test]
    fn enqueue_at_zero_capacity_marks_the_traversal_truncated() {
        let mut traversal = BoundedTraversal::new(2);
        traversal.enqueue([1, 2]);
        assert_eq!(traversal.pop(), Some(1));
        assert_eq!(traversal.pop(), Some(2));
        assert!(!traversal.truncated(), "nothing dropped yet");
        // Capacity is zero; the offered item is dropped, which is the only
        // path that can mark truncation.
        traversal.enqueue([3]);
        assert!(traversal.queue.is_empty());
        assert_eq!(traversal.pop(), None);
        assert!(traversal.truncated());
    }

    #[test]
    fn child_count_is_clamped_before_indexed_reads() {
        assert_eq!(bounded_child_count(-1, 4), 0);
        assert_eq!(bounded_child_count(3, 4), 3);
        assert_eq!(bounded_child_count(i32::MAX, 4), 4);
    }

    #[tokio::test]
    async fn indexed_child_reads_consume_attempts_even_when_one_fails() {
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut remaining_attempts = 3;
        let batch = fetch_indexed_up_to(100, 10, &mut remaining_attempts, {
            let calls = calls.clone();
            move |index| {
                let calls = calls.clone();
                async move {
                    calls.lock().unwrap().push(index);
                    if index == 1 {
                        Err(())
                    } else {
                        Ok(index)
                    }
                }
            }
        })
        .await;

        assert_eq!(batch.items, vec![0, 2]);
        assert_eq!(batch.attempted, 3);
        assert!(
            batch.incomplete,
            "100 reported children, 3 attempted: budget cut must be reported"
        );
        assert!(!batch.all_failed());
        assert_eq!(*calls.lock().unwrap(), vec![0, 1, 2]);
        assert_eq!(remaining_attempts, 0);

        let no_children = fetch_indexed_up_to(100, 10, &mut remaining_attempts, |_| async {
            Ok::<_, ()>(99)
        })
        .await;
        assert!(no_children.items.is_empty());
        assert_eq!(no_children.attempted, 0);
        assert!(!no_children.all_failed());

        let mut failed_attempts = 2;
        let all_failed =
            fetch_indexed_up_to(2, 2, &mut failed_attempts, |_| async { Err::<i32, _>(()) }).await;
        assert!(all_failed.all_failed());
        assert!(all_failed.incomplete);

        let mut partial_attempts = 2;
        let partial = fetch_indexed_up_to(2, 2, &mut partial_attempts, |index| async move {
            if index == 0 {
                Ok(index)
            } else {
                Err(())
            }
        })
        .await;
        assert_eq!(partial.items, vec![0]);
        assert!(
            partial.incomplete,
            "a failed child read must mark the tree incomplete even without a budget cut"
        );
    }

    fn document() -> FocusedElementSummary {
        FocusedElementSummary {
            role: "document web".into(),
            name: Some("Synthetic editor host".into()),
            editable: false,
            states: vec!["focused".into()],
            is_terminal: false,
        }
    }

    #[test]
    fn focused_document_does_not_end_the_search_before_contenteditable() {
        assert!(focus_is_container(&document()));
        let mut entry = document();
        entry.role = "entry".into();
        entry.states.push("editable".into());
        // Chromium need not implement EditableText for keyboard input.
        assert!(!entry.editable);
        assert!(!focus_is_container(&entry));
    }

    #[test]
    fn incomplete_descendants_do_not_make_the_document_a_definitive_recipient() {
        assert!(matches!(
            finish_focus_probe(true, false, Some(document())),
            FocusProbe::Incomplete
        ));
        assert!(matches!(
            finish_focus_probe(false, false, Some(document())),
            FocusProbe::Found(_)
        ));
    }

    #[test]
    fn opt_in_snapshot_budget_reaches_controls_after_embedded_browser_content() {
        let (limit, _) = snapshot_limits(Some(4_000), None);
        assert_eq!(limit, 4_000);
        let mut traversal = BoundedTraversal::new(limit);
        traversal.enqueue(0..3_000);
        let mut reached_editor = false;
        while let Some(node) = traversal.pop() {
            reached_editor |= node == 2_500;
        }
        assert!(reached_editor);
        assert!(!traversal.truncated());
        let (default, _) = snapshot_limits(None, None);
        assert_eq!(default, 1_000);
    }

    #[test]
    fn narrowing_keeps_the_spent_budget_and_forgets_dropped_work() {
        let mut traversal = BoundedTraversal::new(4);
        traversal.enqueue(0..6);
        assert!(traversal.truncated());
        assert_eq!(traversal.pop(), Some(0));
        traversal.narrow();
        assert!(
            !traversal.truncated(),
            "work dropped outside the subtree no longer counts"
        );
        assert_eq!(traversal.pop(), None);
        traversal.enqueue([10, 11, 12, 13]);
        assert_eq!(traversal.pop(), Some(10));
        assert_eq!(traversal.pop(), Some(11));
        assert_eq!(traversal.pop(), Some(12));
        assert_eq!(
            traversal.pop(),
            None,
            "the budget spent before narrowing still counts"
        );
        assert!(traversal.truncated());
    }

    /// GetRoleName on a table header aborts WebKitGTK's web process (#591).
    #[tokio::test]
    async fn table_headers_are_named_without_get_role_name() {
        const CALLED: &str = "GetRoleName was called";
        for (role, expected) in [
            (atspi::Role::ColumnHeader, "column header"),
            (atspi::Role::RowHeader, "row header"),
            (atspi::Role::TableColumnHeader, "table column header"),
            (atspi::Role::TableRowHeader, "table row header"),
            // Any other role keeps the name the app gives it.
            (atspi::Role::TableCell, CALLED),
        ] {
            let running = start_field_fixture(FieldFixture {
                role,
                role_name: CALLED,
                ..Default::default()
            })
            .await;
            let field = &running.fields[0].0;
            let proxy = open_accessible(&running.conn, field).await.unwrap();
            let node = read_node(&proxy, field, 0, None, 0).await;
            assert_eq!(node.role, expected);
            assert_eq!(role_name(&proxy).await, expected);
        }
    }

    #[tokio::test]
    async fn text_snapshot_reads_selections_through_get_n_selections() {
        let running = start_field_fixture(FieldFixture {
            contents: "/tmp/old",
            caret: 8,
            selection: Some((5, 8)),
            ..Default::default()
        })
        .await;
        let proxy = open_accessible(&running.conn, &running.fields[0].0)
            .await
            .unwrap();
        let proxies = proxy.proxies().await.unwrap();
        let text = text_from_proxies(Some(&proxies)).await.unwrap();
        assert_eq!(text.content.as_deref(), Some("/tmp/old"));
        assert_eq!(text.selections.len(), 1);
        assert_eq!(
            (
                text.selections[0].start_offset,
                text.selections[0].end_offset
            ),
            (5, 8)
        );
    }

    fn verified(replaced_selection: bool) -> FocusedTextInsert {
        FocusedTextInsert::Verified {
            role: "text".to_string(),
            replaced_selection,
            caret_after_text: true,
        }
    }

    #[tokio::test]
    async fn focused_field_insert_lands_at_the_caret_and_reads_back() {
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "/home/",
                caret: 6,
                ..Default::default()
            },
            "x/doc",
        )
        .await;
        assert_eq!(outcome.unwrap(), verified(false));
        assert_eq!(state.contents, "/home/x/doc");
        assert_eq!(state.calls, ["insert", "caret"]);
        assert_eq!(state.caret, 11, "the caret ends after the text");

        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "ab",
                caret: 1,
                ..Default::default()
            },
            "שלום",
        )
        .await;
        assert_eq!(outcome.unwrap(), verified(false));
        assert_eq!(state.contents, "aשלוםb");
        assert_eq!(state.caret, 5);
        assert_eq!(state.calls, ["insert", "caret"]);

        // A partial edit never rewrites the field, so embedded objects stay.
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "\u{fffc}\u{fffc}",
                caret: 1,
                ..Default::default()
            },
            "שלום",
        )
        .await;
        assert_eq!(outcome.unwrap(), verified(false));
        assert_eq!(state.contents, "\u{fffc}שלום\u{fffc}");
        assert_eq!(state.calls, ["insert", "caret"]);
    }

    #[tokio::test]
    async fn focused_field_insert_is_exact_under_qt_length_rules() {
        for (text, selection, expected) in [
            ("x/doc", None, "/home/x/doc"),
            ("שלום", None, "/home/שלום"),
            ("שלום", Some((1, 5)), "/שלום/"),
        ] {
            let (outcome, state) = insert_into_fixture(
                FieldFixture {
                    contents: "/home/",
                    caret: 6,
                    selection,
                    edit: FieldEdit::QtLength,
                    toolkit: Some("Qt"),
                    ..Default::default()
                },
                text,
            )
            .await;
            assert_eq!(outcome.unwrap(), verified(selection.is_some()), "{text}");
            assert_eq!(state.contents, expected);
        }
    }

    #[tokio::test]
    async fn focused_field_insert_needs_the_toolkit_for_non_ascii_text() {
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "/home/",
                caret: 6,
                toolkit: None,
                ..Default::default()
            },
            "שלום",
        )
        .await;
        assert!(
            matches!(&outcome, Ok(FocusedTextInsert::NotEditable(reason)) if reason.contains("toolkit")),
            "{outcome:?}"
        );
        assert_eq!(state.contents, "/home/");
        assert!(state.calls.is_empty(), "{:?}", state.calls);

        // ASCII text has one length in every unit.
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "/home/",
                caret: 6,
                toolkit: None,
                ..Default::default()
            },
            "x",
        )
        .await;
        assert_eq!(outcome.unwrap(), verified(false));
        assert_eq!(state.contents, "/home/x");
    }

    #[tokio::test]
    async fn focused_field_insert_replaces_the_selection() {
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "/tmp/old/x",
                caret: 8,
                selection: Some((8, 5)),
                ..Default::default()
            },
            "new",
        )
        .await;
        assert_eq!(outcome.unwrap(), verified(true));
        assert_eq!(state.contents, "/tmp/new/x");
        assert_eq!(state.calls, ["delete", "insert", "caret"]);

        // An empty or fully selected field gets its contents set, as set_value does.
        for (contents, selection) in [("", None), ("/old/path", Some((0, 9)))] {
            let (outcome, state) = insert_into_fixture(
                FieldFixture {
                    contents,
                    caret: contents.chars().count() as i32,
                    selection,
                    ..Default::default()
                },
                "/home/x",
            )
            .await;
            assert_eq!(outcome.unwrap(), verified(selection.is_some()));
            assert_eq!(state.contents, "/home/x");
            assert_eq!(state.calls, ["set", "caret"]);
            assert_eq!(state.caret, 7);
        }
    }

    #[tokio::test]
    async fn focused_field_insert_needs_a_focused_editable_field() {
        let unfocused = StateSet::new(atspi::State::Editable | atspi::State::Showing);
        let read_only = StateSet::new(atspi::State::Focused | atspi::State::Showing);
        for states in [unfocused, read_only] {
            let (outcome, state) = insert_into_fixture(
                FieldFixture {
                    contents: "keep",
                    caret: 4,
                    states,
                    ..Default::default()
                },
                "x",
            )
            .await;
            assert!(
                matches!(outcome.unwrap(), FocusedTextInsert::NotEditable(_)),
                "{states:?}"
            );
            assert_eq!(state.contents, "keep");
            assert!(state.calls.is_empty(), "{:?}", state.calls);
        }
    }

    fn entry(contents: &'static str, focused: bool) -> FieldFixture {
        let mut states = StateSet::new(atspi::State::Editable | atspi::State::Showing);
        if focused {
            states.insert(atspi::State::Focused);
        }
        FieldFixture {
            contents,
            caret: contents.chars().count() as i32,
            states,
            ..Default::default()
        }
    }

    /// Chromium puts every window under one app root, and AT-SPI focus can
    /// lag behind the compositor: a field still marked focused in another
    /// window is not the target.
    #[tokio::test]
    async fn focused_field_insert_stays_in_the_target_window() {
        let stale_and_target = |target_focused, target_active| {
            vec![
                FixtureWindow {
                    name: "Inbox",
                    active: false,
                    field: entry("stale", true),
                },
                FixtureWindow {
                    name: "Compose",
                    active: target_active,
                    field: entry("to: ", target_focused),
                },
            ]
        };
        let running = start_windows_fixture(stale_and_target(true, true)).await;
        let outcome =
            insert_text_at_focus_on(&running.conn, std::process::id(), Some("Compose"), "x").await;
        assert_eq!(outcome.unwrap(), verified(false));
        assert_eq!(running.take_state(0).contents, "stale");
        assert_eq!(running.take_state(1).contents, "to: x");

        for (target_focused, target_active, title, why) in [
            (false, true, Some("Compose"), "has keyboard focus"),
            (true, false, Some("Compose"), "not active"),
            (true, true, Some("Drafts"), "could not be matched"),
            (true, true, None, "could not be matched"),
        ] {
            let running =
                start_windows_fixture(stale_and_target(target_focused, target_active)).await;
            let outcome =
                insert_text_at_focus_on(&running.conn, std::process::id(), title, "x").await;
            assert!(
                matches!(&outcome, Ok(FocusedTextInsert::NotEditable(reason)) if reason.contains(why)),
                "{title:?} focused={target_focused} active={target_active}: {outcome:?}"
            );
            for index in 0..2 {
                let state = running.take_state(index);
                assert!(state.calls.is_empty(), "{:?}", state.calls);
            }
        }
    }

    #[tokio::test]
    async fn focused_field_insert_checks_the_untouched_text() {
        // Inserting "y" at 1 gives "xyyx"; appending gives "xyxy", which has
        // "y" at 1 and the right length too.
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "xyx",
                caret: 1,
                edit: FieldEdit::AppendAtEnd,
                ..Default::default()
            },
            "y",
        )
        .await;
        assert!(
            matches!(outcome, Ok(FocusedTextInsert::Mismatch { .. })),
            "{outcome:?}"
        );
        assert_eq!(state.contents, "xyxy");
    }

    #[tokio::test]
    async fn focused_field_insert_bounds_each_edit_call() {
        let (outcome, state) = timeout(
            ACTION_QUERY_TIMEOUT + Duration::from_secs(3),
            insert_into_fixture(
                FieldFixture {
                    contents: "/home/",
                    caret: 6,
                    edit: FieldEdit::StallInsert,
                    ..Default::default()
                },
                "x",
            ),
        )
        .await
        .expect("a stalled InsertText must not hold the call");
        assert!(
            matches!(
                &outcome,
                Ok(FocusedTextInsert::EditFailed { reason, may_have_changed: true })
                    if reason.contains("did not answer")
            ),
            "{outcome:?}"
        );
        assert_eq!(state.contents, "/home/");
    }

    #[tokio::test]
    async fn focused_field_insert_skips_password_fields() {
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                role: atspi::Role::PasswordText,
                role_name: "password text",
                ..Default::default()
            },
            "hunter2",
        )
        .await;
        assert_eq!(outcome.unwrap(), FocusedTextInsert::PasswordField);
        assert_eq!(state.contents, "");
        assert!(state.calls.is_empty(), "{:?}", state.calls);
    }

    #[tokio::test]
    async fn focused_field_insert_reports_a_readback_mismatch() {
        let (outcome, state) = insert_into_fixture(
            FieldFixture {
                contents: "/home/",
                caret: 6,
                edit: FieldEdit::DropLastChar,
                ..Default::default()
            },
            "xyz",
        )
        .await;
        assert_eq!(
            outcome.unwrap(),
            FocusedTextInsert::Mismatch {
                expected_count: 9,
                read_count: 8,
                read_text: "xy".to_string(),
                read_truncated: false,
            }
        );
        assert_eq!(state.contents, "/home/xy");
        assert!(!state.calls.contains(&"caret"), "{:?}", state.calls);
    }
}

/// Private-bus AT-SPI fixture for the type_text insert route: a registry, one
/// app owned by this process, its windows, and one text field in each.
#[cfg(test)]
pub(crate) mod insert_fixture {
    use super::*;
    use crate::test_sockets::PrivateBus;
    use std::sync::{Arc, Mutex};

    const FOCUS_ROOT_PATH: &str = "/org/a11y/atspi/accessible/root";

    #[derive(Default)]
    pub(crate) struct FieldState {
        pub(crate) contents: String,
        pub(crate) caret: i32,
        pub(crate) selection: Option<(i32, i32)>,
        pub(crate) calls: Vec<&'static str>,
    }

    #[derive(Clone, Copy, PartialEq)]
    pub(crate) enum FieldEdit {
        Apply,
        /// Qt's bridge: InsertText resizes the text to `length` UTF-16 code
        /// units, padding with NUL.
        QtLength,
        /// The app keeps all but the last inserted character.
        DropLastChar,
        /// The app appends inserted text at the end, ignoring the position.
        AppendAtEnd,
        /// InsertText never answers.
        StallInsert,
    }

    struct FocusNode {
        name: &'static str,
        role: atspi::Role,
        role_name: &'static str,
        states: StateSet,
        children: Vec<(String, OwnedObjectPath)>,
        text_field: bool,
    }

    #[zbus::interface(name = "org.a11y.atspi.Accessible")]
    impl FocusNode {
        #[zbus(property)]
        fn child_count(&self) -> i32 {
            self.children.len() as i32
        }

        #[zbus(property)]
        fn name(&self) -> &str {
            self.name
        }

        fn get_role(&self) -> atspi::Role {
            self.role
        }

        fn get_role_name(&self) -> &str {
            self.role_name
        }

        fn get_state(&self) -> StateSet {
            self.states
        }

        fn get_interfaces(&self) -> Vec<&str> {
            let mut interfaces = vec!["org.a11y.atspi.Accessible"];
            if self.text_field {
                interfaces.extend(["org.a11y.atspi.EditableText", "org.a11y.atspi.Text"]);
            }
            interfaces
        }

        fn get_child_at_index(
            &self,
            index: i32,
        ) -> zbus::fdo::Result<((String, OwnedObjectPath),)> {
            self.children
                .get(index as usize)
                .cloned()
                .map(|child| (child,))
                .ok_or_else(|| zbus::fdo::Error::InvalidArgs("invalid child index".into()))
        }
    }

    fn char_byte(contents: &str, offset: i32) -> zbus::fdo::Result<usize> {
        if offset < 0 {
            return Err(zbus::fdo::Error::InvalidArgs("invalid text offset".into()));
        }
        contents
            .char_indices()
            .map(|(byte_index, _)| byte_index)
            .chain(std::iter::once(contents.len()))
            .nth(offset as usize)
            .ok_or_else(|| zbus::fdo::Error::InvalidArgs("invalid text offset".into()))
    }

    struct FieldText(Arc<Mutex<FieldState>>);

    #[zbus::interface(name = "org.a11y.atspi.Text")]
    impl FieldText {
        #[zbus(property)]
        fn character_count(&self) -> i32 {
            self.0.lock().unwrap().contents.chars().count() as i32
        }

        #[zbus(property)]
        fn caret_offset(&self) -> i32 {
            self.0.lock().unwrap().caret
        }

        #[zbus(name = "GetNSelections")]
        fn get_n_selections(&self) -> i32 {
            i32::from(self.0.lock().unwrap().selection.is_some())
        }

        fn get_selection(&self, index: i32) -> zbus::fdo::Result<(i32, i32)> {
            let state = self.0.lock().unwrap();
            state
                .selection
                .filter(|_| index == 0)
                .ok_or_else(|| zbus::fdo::Error::InvalidArgs("no such selection".into()))
        }

        fn get_text(&self, start_offset: i32, end_offset: i32) -> zbus::fdo::Result<String> {
            let state = self.0.lock().unwrap();
            let start = char_byte(&state.contents, start_offset)?;
            let end = char_byte(&state.contents, end_offset)?;
            if end < start {
                return Err(zbus::fdo::Error::InvalidArgs("invalid text offsets".into()));
            }
            Ok(state.contents[start..end].to_string())
        }

        fn set_caret_offset(&self, offset: i32) -> bool {
            let mut state = self.0.lock().unwrap();
            state.calls.push("caret");
            state.caret = offset;
            true
        }
    }

    struct FixtureApplication(&'static str);

    #[zbus::interface(name = "org.a11y.atspi.Application")]
    impl FixtureApplication {
        #[zbus(property)]
        fn toolkit_name(&self) -> &str {
            self.0
        }
    }

    struct FieldEditable {
        state: Arc<Mutex<FieldState>>,
        edit: FieldEdit,
    }

    impl FieldEditable {
        fn apply(&self, text: &str) -> String {
            let mut text = text.to_string();
            if self.edit == FieldEdit::DropLastChar {
                text.pop();
            }
            text
        }
    }

    #[zbus::interface(name = "org.a11y.atspi.EditableText")]
    impl FieldEditable {
        async fn insert_text(
            &self,
            position: i32,
            text: &str,
            length: i32,
        ) -> zbus::fdo::Result<bool> {
            if self.edit == FieldEdit::StallInsert {
                std::future::pending::<()>().await;
            }
            let text = if self.edit == FieldEdit::QtLength {
                let mut units = text.encode_utf16().collect::<Vec<_>>();
                units.resize(length.max(0) as usize, 0);
                String::from_utf16_lossy(&units)
            } else {
                // Bytes, as the AT-SPI documentation and GTK count them.
                let take = (length.max(0) as usize).min(text.len());
                self.apply(text.get(..take).unwrap_or(text))
            };
            let mut state = self.state.lock().unwrap();
            state.calls.push("insert");
            let at = if self.edit == FieldEdit::AppendAtEnd {
                state.contents.len()
            } else {
                char_byte(&state.contents, position)?
            };
            state.contents.insert_str(at, &text);
            // Like a GTK entry, an insert does not move the caret.
            state.selection = None;
            Ok(true)
        }

        fn delete_text(&self, start_pos: i32, end_pos: i32) -> zbus::fdo::Result<bool> {
            let mut state = self.state.lock().unwrap();
            state.calls.push("delete");
            let start = char_byte(&state.contents, start_pos)?;
            let end = char_byte(&state.contents, end_pos)?;
            state.contents.replace_range(start..end, "");
            state.caret = start_pos;
            state.selection = None;
            Ok(true)
        }

        fn set_text_contents(&self, new_contents: &str) -> bool {
            let text = self.apply(new_contents);
            let mut state = self.state.lock().unwrap();
            state.calls.push("set");
            state.contents = text;
            state.caret = 0;
            state.selection = None;
            true
        }
    }

    pub(crate) struct FieldFixture {
        pub(crate) role: atspi::Role,
        pub(crate) role_name: &'static str,
        pub(crate) states: StateSet,
        pub(crate) contents: &'static str,
        pub(crate) caret: i32,
        pub(crate) selection: Option<(i32, i32)>,
        pub(crate) edit: FieldEdit,
        /// The app root's ToolkitName; `None` serves no Application interface.
        /// The first window's field sets it.
        pub(crate) toolkit: Option<&'static str>,
    }

    impl Default for FieldFixture {
        fn default() -> Self {
            Self {
                role: atspi::Role::Text,
                role_name: "text",
                states: StateSet::new(
                    atspi::State::Focused
                        | atspi::State::Focusable
                        | atspi::State::Editable
                        | atspi::State::Showing,
                ),
                contents: "",
                caret: 0,
                selection: None,
                edit: FieldEdit::Apply,
                toolkit: Some("GTK"),
            }
        }
    }

    pub(crate) struct FixtureWindow {
        pub(crate) name: &'static str,
        pub(crate) active: bool,
        pub(crate) field: FieldFixture,
    }

    pub(crate) struct RunningFields {
        // Dropped last: the bus outlives the peers.
        _peers: [zbus::Connection; 2],
        pub(crate) conn: AccessibilityConnection,
        pub(crate) fields: Vec<(ObjectRefOwned, Arc<Mutex<FieldState>>)>,
        _bus: PrivateBus,
    }

    impl RunningFields {
        pub(crate) fn take_state(&self, index: usize) -> FieldState {
            std::mem::take(&mut *self.fields[index].1.lock().unwrap())
        }
    }

    pub(crate) const FIXTURE_WINDOW: &str = "Files";

    pub(crate) async fn start_windows_fixture(windows: Vec<FixtureWindow>) -> RunningFields {
        let bus = PrivateBus::start("cul-atspi-insert");
        let app = zbus::connection::Builder::address(bus.address())
            .unwrap()
            .build()
            .await
            .unwrap();
        let app_name = app.unique_name().unwrap().to_string();
        let toolkit = windows.first().and_then(|window| window.field.toolkit);
        let path = |kind: &str, index: usize| -> OwnedObjectPath {
            format!("/{kind}{index}").try_into().unwrap()
        };
        app.object_server()
            .at(
                FOCUS_ROOT_PATH,
                FocusNode {
                    name: "fixture-app",
                    role: atspi::Role::Application,
                    role_name: "application",
                    states: StateSet::empty(),
                    children: (0..windows.len())
                        .map(|index| (app_name.clone(), path("frame", index)))
                        .collect(),
                    text_field: false,
                },
            )
            .await
            .unwrap();
        if let Some(toolkit) = toolkit {
            app.object_server()
                .at(FOCUS_ROOT_PATH, FixtureApplication(toolkit))
                .await
                .unwrap();
        }
        let mut fields = Vec::new();
        for (index, window) in windows.into_iter().enumerate() {
            let mut frame_states = StateSet::new(atspi::State::Showing);
            if window.active {
                frame_states.insert(atspi::State::Active);
            }
            app.object_server()
                .at(
                    path("frame", index),
                    FocusNode {
                        name: window.name,
                        role: atspi::Role::Frame,
                        role_name: "frame",
                        states: frame_states,
                        children: vec![(app_name.clone(), path("field", index))],
                        text_field: false,
                    },
                )
                .await
                .unwrap();
            let fixture = window.field;
            let state = Arc::new(Mutex::new(FieldState {
                contents: fixture.contents.to_string(),
                caret: fixture.caret,
                selection: fixture.selection,
                calls: Vec::new(),
            }));
            let field_path = path("field", index);
            app.object_server()
                .at(
                    field_path.clone(),
                    FocusNode {
                        name: "Location",
                        role: fixture.role,
                        role_name: fixture.role_name,
                        states: fixture.states,
                        children: Vec::new(),
                        text_field: true,
                    },
                )
                .await
                .unwrap();
            app.object_server()
                .at(field_path.clone(), FieldText(Arc::clone(&state)))
                .await
                .unwrap();
            app.object_server()
                .at(
                    field_path.clone(),
                    FieldEditable {
                        state: Arc::clone(&state),
                        edit: fixture.edit,
                    },
                )
                .await
                .unwrap();
            let field = object_ref_from_id(&format!("{app_name}{}", field_path.as_str())).unwrap();
            fields.push((field, state));
        }
        let registry = zbus::connection::Builder::address(bus.address())
            .unwrap()
            .name("org.a11y.atspi.Registry")
            .unwrap()
            .serve_at(
                FOCUS_ROOT_PATH,
                FocusNode {
                    name: "main",
                    role: atspi::Role::DesktopFrame,
                    role_name: "desktop frame",
                    states: StateSet::empty(),
                    children: vec![(app_name, FOCUS_ROOT_PATH.try_into().unwrap())],
                    text_field: false,
                },
            )
            .unwrap()
            .build()
            .await
            .unwrap();
        let conn = AccessibilityConnection::from_address(bus.address().parse().unwrap())
            .await
            .unwrap();
        RunningFields {
            _peers: [app, registry],
            conn,
            fields,
            _bus: bus,
        }
    }

    /// One active window, [`FIXTURE_WINDOW`], holding `field`.
    pub(crate) async fn start_field_fixture(field: FieldFixture) -> RunningFields {
        start_windows_fixture(vec![FixtureWindow {
            name: FIXTURE_WINDOW,
            active: true,
            field,
        }])
        .await
    }

    /// Insert into a fresh one-window fixture. Returns the outcome and the
    /// field's state afterwards.
    pub(crate) async fn insert_into_fixture(
        field: FieldFixture,
        text: &str,
    ) -> (Result<FocusedTextInsert>, FieldState) {
        let running = start_field_fixture(field).await;
        let outcome = insert_text_at_focus_on(
            &running.conn,
            std::process::id(),
            Some(FIXTURE_WINDOW),
            text,
        )
        .await;
        (outcome, running.take_state(0))
    }
}
