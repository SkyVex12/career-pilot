//! The standard AppKit menu actions simulate clicks on native title-bar buttons.
//! CoRuby supplies its own title bar, so activate the same Tauri operations as its buttons.

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Manager, Wry};

const CLOSE: &str = "coruby-close-window";
const MINIMIZE: &str = "coruby-minimize-window";

pub(crate) fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    // Predefined items have generated IDs. Muda strips mnemonic markers when it attaches
    // an item to AppKit, so compare the displayed titles supplied by the same native roles.
    let close_title = PredefinedMenuItem::close_window(app, None)?.text()?.replace('&', "");
    let minimize_title = PredefinedMenuItem::minimize(app, None)?.text()?.replace('&', "");
    let close = MenuItem::with_id(app, CLOSE, &close_title, true, Some("Cmd+W"))?;
    let minimize = MenuItem::with_id(app, MINIMIZE, &minimize_title, true, Some("Cmd+M"))?;
    // The default menu includes Close Window in both File and Window. Replace both so the
    // disabled performClose: shortcut cannot compete with our working accelerator.
    for entry in menu.items()? {
        let Some(submenu) = entry.as_submenu() else { continue };
        for (index, item) in submenu.items()?.into_iter().enumerate() {
            let Some(predefined) = item.as_predefined_menuitem() else { continue };
            let title = predefined.text()?.replace('&', "");
            let replacement = if title == close_title {
                &close
            } else if title == minimize_title {
                &minimize
            } else {
                continue;
            };
            submenu.remove(&item)?;
            submenu.insert(replacement, index)?;
        }
    }
    Ok(menu)
}

pub(crate) fn handle(app: &AppHandle, event: MenuEvent) {
    let command = event.id().as_ref();
    if !matches!(command, CLOSE | MINIMIZE) {
        return;
    }
    let Some(window) =
        app.webview_windows().into_values().find(|window| matches!(window.is_focused(), Ok(true)))
    else {
        return;
    };
    let result = if command == CLOSE { window.close() } else { window.minimize() };
    if let Err(error) = result {
        tracing::warn!("Could not apply {command} to {}: {error}", window.label());
    }
}
