//! Native menu arming starts with a menu event observed by Rust. The document relay
//! receives the nonce for that click. Code running in the document's JavaScript realm
//! can still instrument the relay during a real click (handoff plan, ruling 10).
//!
//! The owner accepted this residual risk for 1.2.4 on 2026-12-06. The document
//! controller supplies assistant invocations and plugin menu state, so a compromised
//! main webview can mint an assistant arm and reuse a remembered approval.
//! Write scopes protect the consent file, and catalog commits share the launch gate.
//! The renderer still supplies the catalog and staged manifests.
//! Revisit before the Crystal Builder plugin ships.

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
pub(crate) use catalog::ordered_filesystem;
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
