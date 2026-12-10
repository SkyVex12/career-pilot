use super::*;

// Run explicitly from an interactive Windows desktop with two physical displays.
#[test]
#[ignore = "requires two connected displays"]
fn follows_the_workspace_between_native_displays() {
    fn check(app: &AppHandle) -> Res<()> {
        let blank = || WebviewUrl::External("about:blank".parse().unwrap());
        let window = |label| {
            WebviewWindowBuilder::new(app, label, blank())
                .visible(false)
                .decorations(false)
                .inner_size(360.0, 260.0)
                .skip_taskbar(true)
                .build()
                .map_err(|e| e.to_string())
        };
        let workspace = window("workspace")?;
        let overlay = window("overlay")?;
        let displays = workspace.available_monitors().map_err(|e| e.to_string())?;
        if displays.len() < 2 {
            return Err("The native placement check requires two displays".into());
        }
        let layouts = Default::default();
        for target in [&displays[0], &displays[1], &displays[0]] {
            let expected = monitor_info(target);
            set_overlay_frame(&workspace, &expected.placement(&layouts))?;
            let actual =
                workspace.current_monitor().map_err(|e| e.to_string())?.ok_or("missing workspace display")?;
            let target = monitor_info(&actual);
            assert_eq!((target.x, target.y), (expected.x, expected.y));
            let placement = target.placement(&layouts);
            set_overlay_frame(&overlay, &placement)?;
            let display =
                overlay.current_monitor().map_err(|e| e.to_string())?.ok_or("missing overlay display")?;
            assert_eq!(monitor_info(&display), target);
            let (x, y, width, height) = overlay_frame(&overlay).ok_or("missing overlay frame")?;
            assert!(x >= target.x && y >= target.y);
            assert!(
                x + width as i32 <= target.x + target.w as i32
                    && y + height as i32 <= target.y + target.h as i32
            );
        }
        Ok(())
    }

    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "com.xruby.overlay-display-test".into();
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default().any_thread().build(context).unwrap();
    let result = Arc::new(Mutex::new(None));
    let checked = result.clone();
    app.run_return(move |handle, event| {
        if let tauri::RunEvent::Ready = event {
            *checked.lock().unwrap() = Some(check(handle));
            handle.exit(0);
        }
    });
    result.lock().unwrap().take().expect("window loop did not start").unwrap();
}
