pub mod modules;

use modules::{agent, fs, git, history, lsp, net, pty, secrets, shell, workspace};
use std::sync::Mutex;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
#[cfg(target_os = "macos")]
use tauri::{PhysicalPosition, WindowEvent};
use tauri_plugin_window_state::StateFlags;

/// A `terax <path>` CLI launch target: a directory or a file.
#[derive(Clone, serde::Serialize)]
struct LaunchTarget {
    path: String,
    kind: LaunchKind,
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum LaunchKind {
    File,
    Dir,
}

/// Drained on first read so HMR / re-mounts can't replay the launch target.
#[derive(Default)]
struct LaunchDir(Mutex<Option<LaunchTarget>>);

/// Back-compat: the launch *directory* — the dir itself, or a file's parent.
/// Drains the shared state; the frontend uses `get_launch_target` instead.
#[tauri::command]
fn get_launch_dir(state: State<'_, LaunchDir>) -> Option<String> {
    state
        .0
        .lock()
        .expect("LaunchDir mutex poisoned")
        .take()
        .map(|t| launch_cwd_of(&t))
}

/// The full launch target (path + kind). Drained on first read.
#[tauri::command]
fn get_launch_target(state: State<'_, LaunchDir>) -> Option<LaunchTarget> {
    state.0.lock().expect("LaunchDir mutex poisoned").take()
}

/// The directory to treat as the launch cwd: the dir itself, or a file's parent.
fn launch_cwd_of(target: &LaunchTarget) -> String {
    match target.kind {
        LaunchKind::Dir => target.path.clone(),
        LaunchKind::File => std::path::Path::new(&target.path)
            .parent()
            .map(crate::modules::fs::to_canon)
            .unwrap_or_else(|| target.path.clone()),
    }
}

/// Parse the first non-flag argv entry that resolves to an existing dir or file.
/// `args` is a full argv (index 0 is the binary), matching both `std::env::args`
/// and the single-instance callback's `argv`.
fn parse_launch_target_from(args: &[String]) -> Option<LaunchTarget> {
    for arg in args.iter().skip(1) {
        if arg.starts_with('-') {
            continue;
        }
        let Ok(canon) = std::fs::canonicalize(arg) else {
            continue;
        };
        let path = crate::modules::fs::to_canon(&canon);
        if canon.is_dir() {
            return Some(LaunchTarget {
                path,
                kind: LaunchKind::Dir,
            });
        }
        if canon.is_file() {
            return Some(LaunchTarget {
                path,
                kind: LaunchKind::File,
            });
        }
    }
    None
}

fn parse_launch_target() -> Option<LaunchTarget> {
    let args: Vec<String> = std::env::args().collect();
    parse_launch_target_from(&args)
}

#[tauri::command]
async fn open_settings_window(app: tauri::AppHandle, tab: Option<String>) -> Result<(), String> {
    let url_path = match tab.as_deref() {
        Some(t) if !t.is_empty() => format!("settings.html?tab={}", t),
        _ => "settings.html".to_string(),
    };

    if let Some(window) = app.get_webview_window("settings") {
        let _ = window.set_always_on_top(true);
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(t) = tab.as_deref().filter(|s| !s.is_empty()) {
            // emit() serializes via JSON — no string-escape footgun, unlike
            // eval() with format!(). Frontend listens via Tauri event API.
            let _ = window.emit("terax:settings-tab", t);
        }
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App(url_path.into()))
        .title("Settings")
        .inner_size(900.0, 700.0)
        .min_inner_size(820.0, 620.0)
        .resizable(true)
        .visible(false)
        // Keep settings above the main app window so it doesn't get hidden
        // when the user clicks back into the editor or terminal (#33).
        .always_on_top(true);

    // Tie lifecycle to the main window so settings minimizes/closes with it.
    // macOS: skip parent() — child + always_on_top leaves the settings webview
    // behind the main window except while the parent is being dragged (#33).
    #[cfg(not(target_os = "macos"))]
    let builder = if let Some(main) = app.get_webview_window("main") {
        builder.parent(&main).map_err(|e| e.to_string())?
    } else {
        builder
    };

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    // On Linux/Windows we render our own titlebar, so drop native chrome
    // and make the window transparent.
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let builder = builder.decorations(false).transparent(true);

    let window = builder.build().map_err(|e| e.to_string())?;

    // Some Linux compositors (GNOME/Mutter with CSD-by-default) ignore the
    // builder-time decorations flag — re-assert it after realize.
    #[cfg(target_os = "linux")]
    {
        let _ = window.set_decorations(false);
    }

    #[cfg(target_os = "macos")]
    if let Some(main) = app.get_webview_window("main") {
        if let (Ok(main_pos), Ok(main_size), Ok(settings_size)) = (
            main.outer_position(),
            main.outer_size(),
            window.outer_size(),
        ) {
            let x = main_pos.x
                + ((main_size.width as i32).saturating_sub(settings_size.width as i32)) / 2;
            let y = main_pos.y
                + ((main_size.height as i32).saturating_sub(settings_size.height as i32)) / 2;
            let _ = window.set_position(PhysicalPosition::new(x, y));
        } else {
            let _ = window.center();
        }
    }

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().collect();
        if args.get(1).map(String::as_str) == Some("__terax_notify") {
            if let (Some(agent), Some(event)) = (args.get(2), args.get(3)) {
                agent::emit_conout_marker(agent, event);
            }
            use std::io::Write;
            let mut out = std::io::stdout();
            let _ = out.write_all(b"{}");
            let _ = out.flush();
            std::process::exit(0);
        }
    }

    let launch_target = parse_launch_target();
    let launch_cwd = launch_target.as_ref().map(launch_cwd_of);
    workspace::init_launch_cwd(launch_cwd.as_deref());

    let mut builder = tauri::Builder::default();

    // The single-instance plugin MUST be registered first so a second
    // `terax <path>` invocation forwards its argv to this running instance
    // (focus the window + emit `open-path`) instead of spawning a new app.
    // Desktop-only; matches the other desktop-gated plugins below.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(target) = parse_launch_target_from(&argv) {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.unminimize();
                    let _ = main.show();
                    let _ = main.set_focus();
                    // Window-scoped emit so the "settings" window never receives it.
                    let _ = main.emit("open-path", target);
                }
            }
        }));
    }

    #[cfg(target_os = "linux")]
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
    builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Skip restoring VISIBLE — frontend calls window.show() after first
        // paint so the user never sees a transparent window-shadow flash on
        // Windows/Linux.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::all() & !StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(tauri_plugin_log::log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .setup(|_app| {
            // macOS skips parent() for the settings window, so tie its lifecycle
            // to the main window here instead. Other platforms keep parent().
            #[cfg(target_os = "macos")]
            if let Some(main) = _app.get_webview_window("main") {
                let handle = _app.handle().clone();
                main.on_window_event(move |event| {
                    if matches!(
                        event,
                        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
                    ) {
                        if let Some(settings) = handle.get_webview_window("settings") {
                            let _ = settings.close();
                        }
                    }
                });
            }
            Ok(())
        })
        .manage(pty::PtyState::default())
        .manage(shell::ShellState::default())
        .manage(secrets::SecretsState::default())
        .manage(fs::watch::FsWatchState::default())
        .manage(history::HistoryState::default())
        .manage(lsp::LspState::default())
        .manage(fs::grep::ContentSearchState::default())
        .manage({
            let registry = workspace::WorkspaceRegistry::default();
            workspace::bootstrap_registry(&registry);
            if let Some(ref launch_dir) = launch_cwd {
                let _ = registry.authorize(launch_dir);
            }
            registry
        })
        .manage(LaunchDir(Mutex::new(launch_target)))
        .invoke_handler(tauri::generate_handler![
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            pty::pty_close_all,
            pty::pty_has_foreground_process,
            pty::pty_has_foreground_job,
            pty::pty_shell_name,
            pty::pty_list_shells,
            fs::tree::list_subdirs,
            fs::tree::fs_read_dir,
            fs::file::fs_read_file,
            fs::file::fs_write_file,
            fs::file::fs_stat,
            fs::file::fs_canonicalize,
            fs::mutate::fs_create_file,
            fs::mutate::fs_create_dir,
            fs::mutate::fs_rename,
            fs::mutate::fs_delete,
            fs::mutate::fs_copy,
            fs::watch::fs_watch_add,
            fs::watch::fs_watch_remove,
            lsp::lsp_detect,
            lsp::lsp_host_pid,
            lsp::lsp_resolve_root,
            lsp::lsp_spawn,
            lsp::lsp_send,
            lsp::lsp_kill,
            fs::search::fs_search,
            fs::search::fs_list_files,
            fs::grep::fs_grep,
            fs::grep::fs_grep_interactive,
            fs::grep::fs_glob,
            git::commands::git_resolve_repo,
            git::commands::git_discover_repos,
            git::commands::git_panel_snapshot,
            git::commands::git_status,
            git::commands::git_diff,
            git::commands::git_diff_content,
            git::commands::git_stage,
            git::commands::git_unstage,
            git::commands::git_discard,
            git::commands::git_commit,
            git::commands::git_fetch,
            git::commands::git_pull_ff_only,
            git::commands::git_push,
            git::commands::git_log,
            git::commands::git_show_commit,
            git::commands::git_commit_files,
            git::commands::git_commit_file_diff,
            git::commands::git_remote_url,
            git::commands::git_list_branches,
            git::commands::git_checkout_branch,
            shell::shell_run_command,
            shell::shell_session_open,
            shell::shell_session_run,
            shell::shell_session_close,
            shell::shell_bg_spawn,
            shell::shell_bg_logs,
            shell::shell_bg_kill,
            shell::shell_bg_list,
            workspace::wsl_list_distros,
            workspace::wsl_default_distro,
            workspace::wsl_home,
            workspace::workspace_authorize,
            workspace::workspace_current_dir,
            get_launch_dir,
            get_launch_target,
            open_settings_window,
            agent::agent_enable_hooks,
            agent::agent_hooks_status,
            secrets::secrets_get,
            secrets::secrets_set,
            secrets::secrets_delete,
            secrets::secrets_get_all,
            net::lm_ping,
            net::ai_http_request,
            net::ai_http_stream,
            history::history_suggest,
            history::history_commands,
            history::history_record,
            history::history_list,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Servers exit on stdin EOF, but destructors are not guaranteed
            // on process exit; kill explicitly.
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<lsp::LspState>() {
                    state.kill_all();
                }
            }
        });
}

#[cfg(test)]
mod launch_target_tests {
    use super::{parse_launch_target_from, LaunchKind};

    fn argv(path: &str) -> Vec<String> {
        // index 0 is the binary name, mirroring real argv.
        vec!["terax".to_string(), path.to_string()]
    }

    #[test]
    fn directory_arg_parses_as_dir() {
        let dir = std::env::temp_dir();
        let args = argv(&dir.to_string_lossy());
        let target = parse_launch_target_from(&args).expect("dir should parse");
        assert!(matches!(target.kind, LaunchKind::Dir));
    }

    #[test]
    fn file_arg_parses_as_file() {
        let mut path = std::env::temp_dir();
        path.push(format!("terax_launch_test_{}.txt", std::process::id()));
        std::fs::write(&path, b"x").expect("write temp file");
        let args = argv(&path.to_string_lossy());
        let target = parse_launch_target_from(&args).expect("file should parse");
        assert!(matches!(target.kind, LaunchKind::File));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn nonexistent_arg_is_none() {
        let args = argv("/no/such/path/terax_does_not_exist_xyzzy");
        assert!(parse_launch_target_from(&args).is_none());
    }

    #[test]
    fn flag_arg_is_skipped() {
        let args = argv("--some-flag");
        assert!(parse_launch_target_from(&args).is_none());
    }

    #[test]
    fn no_args_is_none() {
        assert!(parse_launch_target_from(&["terax".to_string()]).is_none());
        let empty: Vec<String> = Vec::new();
        assert!(parse_launch_target_from(&empty).is_none());
    }
}
