//! Native menu arming starts with a menu event observed by Rust. The document relay
//! receives the nonce for that click. Code running in the document's JavaScript realm
//! can still instrument the relay during a real click (handoff plan, ruling 10).
//!
//! Assistant arming has a separate trust boundary. Send, plugin enablement and the
//! per-tool invocation ID live in the document controller. The arm IPC carries neither
//! a Rust-observed Send nor the authenticated MCP session and pending call that dispatched
//! the tool. An installed manifest proves the package declares the tool and permissions.
//! Withdrawing a plugin's menus retires its assistant arms. The menu model itself is
//! synchronized by the renderer, and plugins can also declare tools without menus.
//! A compromised main realm can therefore claim a call without a live invocation,
//! misrepresent a disabled plugin's menu registration, and use a remembered approval.
//! The nonce, launch gate and deadline restrict an issued arm's use. Authenticating
//! the start requires a native dispatch proof and a trusted plugin lifecycle signal.

mod arming;
mod catalog;
mod command_line;
mod consent;
mod dialogs;
pub(crate) mod endpoint;
mod identity;
mod picker;
mod retry;
mod runner;
mod setup;
mod temp_files;
mod wire;
mod workspace;

#[cfg(target_os = "macos")]
#[path = "dialogs/foreground_macos.rs"]
mod dialog_foreground;
#[cfg(windows)]
#[path = "dialogs/foreground_windows.rs"]
mod dialog_foreground;

#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows_process;
#[cfg(test)]
mod wire_tests;

pub(crate) use arming::MenuInvocation;
pub(crate) use dialogs::{Action as DialogAction, KIND as DIALOG_KIND};
pub(crate) use endpoint::{arm_native_menu, cleanup, State};

pub(crate) fn registration_policy(identifier: &str) -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let allow_sideload = catalog::is_development_build(identifier);
    // The synchronous renderer registration gate mirrors native policy. Native calls still read
    // build identity and installed provenance directly.
    tauri::plugin::Builder::new("app-handoff-registration")
        .js_init_script(format!(
            "Object.defineProperty(window, '__CHEMDRAFT_HANDOFF_SIDELOAD_ALLOWED__', {{ value: {allow_sideload} }});"
        ))
        .build()
}

fn plugin_id_valid(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && !id.ends_with('.')
        && !id.contains("..")
        && !temp_files::reserved_name(id)
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'_' | b'-'))
}
