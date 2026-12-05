// SPDX-License-Identifier: GPL-2.0-or-later
//! The tray icon: Open ViaLink and Quit. While the MCP server is on (the "MCP
//! server for AI apps" extension, switched in the Extensions dialog), closing
//! the window hides it and ViaLink keeps running in the tray, so AI apps can
//! still reach the keyboard (lib.rs, on_window_event).
//!
//! On Linux the tray needs libayatana-appindicator (or libappindicator) at
//! run time; tray-icon loads it on first use and panics when it is missing
//! (an abort, in release builds), so `build` checks for it first and leaves
//! the tray out without it. Then closing the window quits ViaLink, as before.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{App, Manager, Wry};

/// The library names libappindicator-sys tries, in its order.
#[cfg(target_os = "linux")]
const APPINDICATOR_LIBRARIES: [&str; 2] =
    ["libayatana-appindicator3.so.1", "libappindicator3.so.1"];

/// Whether the tray can be shown: on Linux, whether an appindicator library loads.
fn tray_supported() -> bool {
    #[cfg(target_os = "linux")]
    {
        APPINDICATOR_LIBRARIES.iter().any(|name| {
            let Ok(name) = std::ffi::CString::new(*name) else {
                return false;
            };
            // SAFETY: a NUL-terminated name; the handle is closed again at once.
            let handle = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_LAZY) };
            if handle.is_null() {
                return false;
            }
            unsafe { libc::dlclose(handle) };
            true
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

/// Puts the tray icon up. Errs when this system can't show one.
pub fn build(app: &App<Wry>) -> Result<(), String> {
    if !tray_supported() {
        return Err("no appindicator library (install libayatana-appindicator3-1)".into());
    }
    build_tray(app).map_err(|e| e.to_string())
}

fn build_tray(app: &App<Wry>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open ViaLink", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit ViaLink", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &separator, &quit])?;
    let mut tray = TrayIconBuilder::with_id("vialink")
        .tooltip("ViaLink")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => crate::show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}
