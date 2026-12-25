mod logs;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tracing_subscriber::EnvFilter;

use tokenshare_core::grant::{Grant, LocalProvider, ProviderKind};
use tokenshare_core::provider_quota::QuotaReading;
use tokenshare_core::scoreboard::MemberScore;
use tokenshare_core::t3_config::{default_t3_settings_path, remove_t3_acp_provider, t3_is_set_up};
use tokenshare_p2p::codes::{self, CodePreview, CreateGrantInput, CreatedCode, Redeemed};
use tokenshare_p2p::daemon::serve_daemon;
use tokenshare_p2p::doctor::{self, Exam, Goal, Report};
use tokenshare_p2p::local;
use tokenshare_p2p::p2p::{spawn_background_sync, TokenShareNode};
use tokenshare_p2p::quota_reader::{refresh_quotas, spawn_quota_reader};
use tokenshare_p2p::squads::{self, ContributeInput, SquadView};
use tokenshare_p2p::state::{default_data_dir, ActiveSessionInfo, AppStore, BorrowedGrant};
use tokenshare_p2p::tools::{self, ToolCheck};

/// Passed when the app starts with the computer, so it goes to the tray without a window.
const HIDDEN: &str = "--hidden";

struct SharedRuntime {
    node: Arc<TokenShareNode>,
}

/// One tool's own plan limits, with what is left on the tightest of them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderQuota {
    #[serde(flatten)]
    reading: QuotaReading,
    remaining_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DashboardSnapshot {
    node_id: String,
    display_name: String,
    lending_enabled: bool,
    daemon_port: u16,
    /// Why T3 Code can't reach TokenShare on this computer, while it can't.
    port_problem: Option<String>,
    /// Typed in by the lender. Used only for tools missing from `provider_quotas`.
    lender_remaining_pct: Option<f64>,
    provider_quotas: HashMap<String, ProviderQuota>,
    quotas_url: String,
    shim_path: String,
    t3_settings_path: Option<String>,
    local_providers: Vec<LocalProvider>,
    issued_grants: Vec<Grant>,
    borrowed_grants: Vec<BorrowedGrant>,
    active_sessions: Vec<ActiveSessionInfo>,
    /// Friends' shares this computer is running on now, by grant id.
    using_grants: Vec<String>,
    leaderboard: Vec<MemberScore>,
    squads: Vec<SquadView>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddProviderInput {
    display_name: String,
    kind: ProviderKind,
    command_path: String,
    command_args: Vec<String>,
}

/// Whether one tool can be shared, and what is missing if not.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolSetup {
    id: String,
    found: bool,
    needs_download: bool,
    /// `None` if it was never tested.
    check: Option<ToolCheck>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    tools: Vec<ToolSetup>,
    t3_installed: bool,
    keep_running: bool,
    /// `None` where it can't be turned on.
    start_with_computer: Option<bool>,
}

/// The connector and the `tokenshare` command are installed next to the app.
fn programs_folder() -> PathBuf {
    let app = std::env::current_exe().ok();
    app.and_then(|a| a.parent().map(PathBuf::from)).unwrap_or_default()
}

fn resolve_shim_path() -> PathBuf {
    doctor::program(&programs_folder(), "tokenshare-shim")
}

fn quotas_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/quotas")
}

fn autostart_enabled(app: &AppHandle) -> Option<bool> {
    // A development build only runs next to its dev server.
    if cfg!(debug_assertions) {
        return None;
    }
    app.autolaunch().is_enabled().ok()
}

#[tauri::command]
async fn get_setup(app: AppHandle, rt: State<'_, SharedRuntime>) -> Result<Setup, String> {
    let store = &rt.node.store;
    let state = store.inner.read().await;
    let tools = state
        .local_providers
        .iter()
        .map(|p| ToolSetup {
            id: p.id.clone(),
            found: tools::is_on_this_computer(p, &store.data_dir),
            needs_download: tools::needs_helper(p, &store.data_dir),
            check: state.tool_checks.get(&p.id).cloned(),
        })
        .collect();
    Ok(Setup {
        tools,
        t3_installed: t3_is_set_up(),
        keep_running: state.keep_running,
        start_with_computer: autostart_enabled(&app),
    })
}

/// Downloads what TokenShare needs to run Claude Code for friends.
#[tauri::command]
async fn install_claude_helper(rt: State<'_, SharedRuntime>) -> Result<(), String> {
    tools::install_claude_helper(&rt.node.store.data_dir)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// Starts a tool the way a friend's session would, and remembers how it went.
#[tauri::command]
async fn test_tool(rt: State<'_, SharedRuntime>, provider_id: String) -> Result<ToolCheck, String> {
    local::test_tool(&rt.node.store, &provider_id).await.map_err(told)
}

async fn examine(app: &AppHandle, rt: &SharedRuntime, goal: Goal, grant: Option<String>) -> Report {
    let store = &rt.node.store;
    let state = store.inner.read().await.clone();
    doctor::examine(Exam {
        data_dir: store.data_dir.clone(),
        programs: programs_folder(),
        state: Ok(state),
        goal,
        grant,
        deep: false,
        start_with_computer: autostart_enabled(app),
    })
    .await
}

/// What is ready and what is in the way. Contacts a friend only when given their grant.
#[tauri::command]
async fn get_checks(
    app: AppHandle,
    rt: State<'_, SharedRuntime>,
    goal: Goal,
    grant_id: Option<String>,
) -> Result<serde_json::Value, String> {
    Ok(examine(&app, &rt, goal, grant_id).await.to_json())
}

/// A brief for the user's own agent, with what is wrong right now.
#[tauri::command]
async fn get_agent_prompt(
    app: AppHandle,
    rt: State<'_, SharedRuntime>,
    goal: Goal,
    problem: Option<String>,
    grant_id: Option<String>,
) -> Result<String, String> {
    let report = examine(&app, &rt, goal, grant_id.clone()).await;
    Ok(doctor::agent_prompt(&report, problem.as_deref(), grant_id.as_deref()))
}

#[tauri::command]
async fn set_background(
    app: AppHandle,
    rt: State<'_, SharedRuntime>,
    keep_running: bool,
    start_with_computer: bool,
) -> Result<(), String> {
    // Left alone where it can't be changed, such as in a development build.
    let start = autostart_enabled(&app).map(|_| start_with_computer);
    local::set_background(&rt.node.store, Some(keep_running), start).await.map_err(told)
}

fn change_autostart(app: &AppHandle, start: bool) -> Result<(), String> {
    match autostart_enabled(app) {
        None => Err("This build of TokenShare can't start with the computer.".into()),
        Some(on) if on == start => Ok(()),
        Some(_) if start => app.autolaunch().enable().map_err(|e| e.to_string()),
        Some(_) => app.autolaunch().disable().map_err(|e| e.to_string()),
    }
}

fn show_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[tauri::command]
async fn get_dashboard(rt: State<'_, SharedRuntime>) -> Result<DashboardSnapshot, String> {
    let guard = rt.node.store.inner.read().await;
    let active = rt.node.store.active_sessions.read().await.clone();
    let port = guard.daemon_port;
    let now = Utc::now();
    let provider_quotas = rt
        .node
        .store
        .quota_readings()
        .into_iter()
        .map(|(id, reading)| {
            let remaining_pct = reading.remaining_pct(now);
            (id, ProviderQuota { reading, remaining_pct })
        })
        .collect();
    Ok(DashboardSnapshot {
        node_id: rt.node.node_id_string(),
        display_name: guard.display_name.clone(),
        lending_enabled: guard.lending_enabled,
        daemon_port: port,
        port_problem: rt.node.store.port_problem.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        lender_remaining_pct: guard.lender_remaining_pct,
        provider_quotas,
        quotas_url: quotas_url(port),
        shim_path: resolve_shim_path().to_string_lossy().to_string(),
        t3_settings_path: default_t3_settings_path().map(|p| p.to_string_lossy().to_string()),
        local_providers: guard.local_providers.clone(),
        issued_grants: guard.issued_grants.clone(),
        borrowed_grants: guard.borrowed_grants.clone(),
        squads: squads::views(&rt.node, &guard, &active),
        using_grants: rt.node.store.using(),
        active_sessions: active,
        leaderboard: guard.ledger.leaderboard(),
    })
}

#[tauri::command]
async fn set_profile(
    rt: State<'_, SharedRuntime>,
    display_name: String,
    lender_remaining_pct: Option<f64>,
) -> Result<(), String> {
    {
        let mut guard = rt.node.store.inner.write().await;
        if !display_name.trim().is_empty() {
            guard.display_name = display_name.trim().to_string();
        }
        guard.lender_remaining_pct = lender_remaining_pct.map(|p| p.clamp(0.0, 100.0));
    }
    rt.node.store.save().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_lending_enabled(rt: State<'_, SharedRuntime>, enabled: bool) -> Result<(), String> {
    {
        let mut guard = rt.node.store.inner.write().await;
        guard.lending_enabled = enabled;
    }
    rt.node.store.save().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn add_local_provider(
    rt: State<'_, SharedRuntime>,
    input: AddProviderInput,
) -> Result<LocalProvider, String> {
    let id = tokenshare_core::grant::sanitize_t3_id(&input.display_name);
    let provider = LocalProvider {
        id,
        display_name: input.display_name,
        kind: input.kind,
        command_path: input.command_path,
        command_args: input.command_args,
        enabled: true,
    };
    {
        let mut guard = rt.node.store.inner.write().await;
        guard.local_providers.retain(|p| p.id != provider.id);
        // The last test was of the old command.
        guard.tool_checks.remove(&provider.id);
        guard.local_providers.push(provider.clone());
    }
    rt.node.store.save().await.map_err(|e| e.to_string())?;
    Ok(provider)
}

/// Shows the whole chain of what went wrong.
fn told(error: anyhow::Error) -> String {
    format!("{error:#}")
}

#[tauri::command]
async fn create_grant(
    rt: State<'_, SharedRuntime>,
    input: CreateGrantInput,
) -> Result<CreatedCode, String> {
    codes::create(&rt.node, input).await.map_err(told)
}

#[tauri::command]
async fn get_grant_ticket(rt: State<'_, SharedRuntime>, grant_id: String) -> Result<String, String> {
    codes::code_for(&rt.node, &grant_id).await.map_err(told)
}

#[tauri::command]
async fn revoke_grant(rt: State<'_, SharedRuntime>, grant_id: String) -> Result<(), String> {
    codes::revoke(&rt.node, &grant_id).await.map_err(told)
}

#[tauri::command]
fn preview_code(code: String) -> Result<CodePreview, String> {
    codes::preview(&code).map_err(told)
}

#[tauri::command]
async fn redeem_code(
    rt: State<'_, SharedRuntime>,
    code: String,
    auto_configure_t3: bool,
) -> Result<Redeemed, String> {
    codes::redeem(&rt.node, &code, auto_configure_t3).await.map_err(told)
}

#[tauri::command]
async fn create_squad(rt: State<'_, SharedRuntime>, name: String) -> Result<SquadView, String> {
    squads::create(&rt.node, &name).await.map_err(told)
}

#[tauri::command]
async fn get_squad_code(rt: State<'_, SharedRuntime>, squad_id: String) -> Result<String, String> {
    squads::invite_code(&rt.node, &squad_id).await.map_err(told)
}

#[tauri::command]
async fn contribute_to_squad(
    rt: State<'_, SharedRuntime>,
    input: ContributeInput,
) -> Result<(), String> {
    squads::contribute(&rt.node, input).await.map_err(told)
}

#[tauri::command]
async fn take_back_from_squad(
    rt: State<'_, SharedRuntime>,
    squad_id: String,
    grant_id: Option<String>,
) -> Result<(), String> {
    squads::take_back(&rt.node, &squad_id, grant_id.as_deref()).await.map_err(told)
}

#[tauri::command]
async fn leave_squad(rt: State<'_, SharedRuntime>, squad_id: String) -> Result<(), String> {
    squads::leave(&rt.node, &squad_id).await.map_err(told)
}

#[tauri::command]
async fn remove_borrowed_grant(
    rt: State<'_, SharedRuntime>,
    grant_id: String,
) -> Result<(), String> {
    let removed = {
        let mut guard = rt.node.store.inner.write().await;
        let idx = guard
            .borrowed_grants
            .iter()
            .position(|b| b.ticket.grant_id == grant_id);
        idx.map(|i| guard.borrowed_grants.remove(i))
    };
    if let Some(bg) = removed {
        if let Some(settings_path) = default_t3_settings_path() {
            let _ = remove_t3_acp_provider(&settings_path, &bg.ticket.provider_instance_id);
        }
    }
    rt.node.store.save().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn sync_all_peers(rt: State<'_, SharedRuntime>) -> Result<(), String> {
    refresh_quotas(&rt.node.store, 30, true).await;
    rt.node.sync_everyone().await;
    rt.node.store.save().await.map_err(|e| e.to_string())
}

pub fn run() {
    // First, because it changes the environment that every later thread reads.
    tools::adopt_shell_path();

    let _ = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(logs::Log::open(&doctor::log_path(&default_data_dir())))
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse().unwrap()))
        .try_init();

    tauri::Builder::default()
        // A second copy would fight over the same identity, port and saved state.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_window(app)))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN]),
        ))
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let node = window.state::<SharedRuntime>().node.clone();
                let keep_running = tauri::async_runtime::block_on(async move {
                    node.store.inner.read().await.keep_running
                });
                if keep_running {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let store = AppStore::load(None)?;
            if let Err(e) = store.hold() {
                tracing::error!("{e:#}");
            }
            let _ = store.shim_path.set(resolve_shim_path());
            let handle = app.handle().clone();
            let _ = store.autostart.set(Box::new(move |start| {
                if let Some(start) = start {
                    change_autostart(&handle, start)?;
                }
                Ok(autostart_enabled(&handle))
            }));
            let daemon_port = tauri::async_runtime::block_on(async {
                store.inner.read().await.daemon_port
            });
            let node = tauri::async_runtime::block_on(async {
                TokenShareNode::bind(store).await
            })?;
            let node = Arc::new(node);

            // These call tokio::spawn, which needs the runtime that setup itself runs outside of.
            let background_node = node.clone();
            tauri::async_runtime::spawn(async move {
                spawn_quota_reader(background_node.store.clone());
                tools::spawn_helper_updates(background_node.store.data_dir.clone());
                spawn_background_sync(background_node);
            });
            let daemon_node = node.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = serve_daemon(daemon_node, daemon_port).await {
                    tracing::error!("local daemon error: {e:#}");
                }
            });

            app.manage(SharedRuntime { node });

            // System tray menu
            let show_i = MenuItem::with_id(app, "show", "Open TokenShare", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;
            let icon = app.default_window_icon().cloned().ok_or("no app icon")?;
            let _tray = TrayIconBuilder::new()
                .icon(icon)
                .menu(&menu)
                // Mac menu bar icons open their menu on a left click.
                .show_menu_on_left_click(cfg!(target_os = "macos"))
                .tooltip("TokenShare")
                .on_tray_icon_event(|tray, event| {
                    if cfg!(target_os = "macos") {
                        return;
                    }
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_window(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            if !std::env::args().any(|a| a == HIDDEN) {
                show_window(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_dashboard,
            set_profile,
            set_lending_enabled,
            add_local_provider,
            create_grant,
            get_grant_ticket,
            revoke_grant,
            preview_code,
            redeem_code,
            create_squad,
            get_squad_code,
            contribute_to_squad,
            take_back_from_squad,
            leave_squad,
            remove_borrowed_grant,
            sync_all_peers,
            get_setup,
            install_claude_helper,
            test_tool,
            get_checks,
            get_agent_prompt,
            set_background,
        ])
        .build(tauri::generate_context!())
        .expect("error while running TokenShare")
        .run(|_app, _event| {
            // Clicking the Dock icon after the window was closed to the menu bar.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                show_window(_app);
            }
        });
}
