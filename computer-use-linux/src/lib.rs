pub mod abs_pointer;
mod accessibility_guard;
mod appshot_capture;
pub mod atspi_tree;
mod cli;
mod command_runner;
mod diagnostics_cache;
mod ei_input;
mod http_listen;
mod hyprland_input;
pub mod indicator;
mod keyboard_keymap;
mod pixelflux;
mod pointer_path;

pub mod cosmic_helper;
mod desktop_context;
mod editor_buffer;
pub mod diagnostics;
pub mod gnome_extension;
pub mod identity;
pub mod legacy_thread_broker;
mod legacy_thread_identity;
mod legacy_thread_ledger;
pub mod legacy_thread_protocol;
pub mod remote_desktop;
pub mod screenshot;
mod screenshot_file;
pub mod server;
pub mod terminal;
#[cfg(test)]
mod test_sockets;
mod text_transaction;
pub(crate) mod tree_encoding;
pub(crate) mod tree_spill;
mod typing_target;
pub mod ui_lease;
pub mod windowing;
pub mod windows;
mod wlr_outputs;
mod x11_display;
pub(crate) mod ydotool;

pub fn desktop_context_ready(
    nodes: &[atspi_tree::AccessibilityNode],
    window_bounds: &windowing::WindowBounds,
) -> bool {
    let Ok(bounds) = desktop_context::DesktopContextBounds::from_window_bounds(Some(window_bounds))
    else {
        return false;
    };
    desktop_context::parse_desktop_context(nodes, &bounds).is_ok()
}

#[doc(hidden)]
pub async fn run_cli_from_env() -> anyhow::Result<()> {
    cli::run_from_env().await
}
