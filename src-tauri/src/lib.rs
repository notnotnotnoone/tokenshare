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

use tokenshare_core::grant::{Grant, GrantPolicy, LocalProvider, PolicyMode, ProviderKind};
use tokenshare_core::provider_quota::QuotaReading;
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::scoreboard::MemberScore;
use tokenshare_core::t3_config::{
    default_t3_settings_path, remove_t3_acp_provider, t3_is_set_up, upsert_t3_acp_provider,
    upsert_t3_usage_source,
};
use tokenshare_core::ticket::GrantTicket;
use tokenshare_p2p::daemon::serve_daemon;
use tokenshare_p2p::p2p::{spawn_background_sync, TokenShareNode};
use tokenshare_p2p::quota_reader::{refresh_quotas, spawn_quota_reader};
use tokenshare_p2p::state::{ActiveSessionInfo, AppStore, BorrowedGrant};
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
    leaderboard: Vec<MemberScore>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateGrantInput {
    borrower_name: String,
    local_provider_id: String,
    mode: PolicyMode,
    max_cost_usd: Option<f64>,
    max_tokens: Option<u64>,
    lender_min_remaining_pct: Option<f64>,
    window_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateGrantOutput {
    grant: Grant,
    ticket_code: String,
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AcceptTicketOutput {
    #[serde(flatten)]
    borrowed: BorrowedGrant,
    /// Whether T3 Code will show how much of friends' plans is left.
    usage_connected: bool,
}

fn resolve_shim_path() -> PathBuf {
    let exe_name = if cfg!(windows) {
        "tokenshare-shim.exe"
    } else {
        "tokenshare-shim"
    };
    if let Ok(curr) = std::env::current_exe() {
        if let Some(dir) = curr.parent() {
            let sibling = dir.join(exe_name);
            if sibling.exists() {
                return sibling;
            }
        }
    }
    PathBuf::from(exe_name)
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
    let store = &rt.node.store;
    let provider = {
        let state = store.inner.read().await;
        let found = state.local_providers.iter().find(|p| p.id == provider_id);
        found.cloned().ok_or("That tool was removed.")?
    };
    let check = tools::check_tool(&provider, &store.data_dir).await;
    store.inner.write().await.tool_checks.insert(provider_id, check.clone());
    store.save().await.map_err(|e| e.to_string())?;
    Ok(check)
}

#[tauri::command]
async fn set_background(
    app: AppHandle,
    rt: State<'_, SharedRuntime>,
    keep_running: bool,
    start_with_computer: bool,
) -> Result<(), String> {
    rt.node.store.inner.write().await.keep_running = keep_running;
    rt.node.store.save().await.map_err(|e| e.to_string())?;
    if autostart_enabled(&app).is_some_and(|on| on != start_with_computer) {
        let autostart = app.autolaunch();
        let changed = if start_with_computer {
            autostart.enable()
        } else {
            autostart.disable()
        };
        changed.map_err(|e| e.to_string())?;
    }
    Ok(())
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
        lender_remaining_pct: guard.lender_remaining_pct,
        provider_quotas,
        quotas_url: quotas_url(port),
        shim_path: resolve_shim_path().to_string_lossy().to_string(),
        t3_settings_path: default_t3_settings_path().map(|p| p.to_string_lossy().to_string()),
        local_providers: guard.local_providers.clone(),
        issued_grants: guard.issued_grants.clone(),
        borrowed_grants: guard.borrowed_grants.clone(),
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

#[tauri::command]
async fn create_grant(
    rt: State<'_, SharedRuntime>,
    input: CreateGrantInput,
) -> Result<CreateGrantOutput, String> {
    let grant = {
        let mut guard = rt.node.store.inner.write().await;
        let provider = guard
            .local_providers
            .iter()
            .find(|p| p.id == input.local_provider_id)
            .cloned()
            .ok_or_else(|| format!("Local provider '{}' not found", input.local_provider_id))?;

        let policy = GrantPolicy {
            mode: input.mode,
            max_cost_usd: input.max_cost_usd,
            max_tokens: input.max_tokens,
            lender_min_remaining_pct: input.lender_min_remaining_pct,
            window_secs: input.window_secs,
        };
        let grant = Grant::new(
            guard.display_name.clone(),
            input.borrower_name,
            provider.display_name,
            provider.id,
            policy,
        );
        guard.issued_grants.push(grant.clone());
        grant
    };
    rt.node.store.save().await.map_err(|e| e.to_string())?;

    let ticket = rt
        .node
        .create_ticket_for_grant(&grant)
        .await
        .map_err(|e| e.to_string())?;
    let ticket_code = ticket.encode().map_err(|e| e.to_string())?;
    Ok(CreateGrantOutput { grant, ticket_code })
}

#[tauri::command]
async fn get_grant_ticket(rt: State<'_, SharedRuntime>, grant_id: String) -> Result<String, String> {
    let grant = {
        let guard = rt.node.store.inner.read().await;
        guard
            .issued_grants
            .iter()
            .find(|g| g.id == grant_id)
            .cloned()
            .ok_or_else(|| "Grant not found".to_string())?
    };
    let ticket = rt
        .node
        .create_ticket_for_grant(&grant)
        .await
        .map_err(|e| e.to_string())?;
    ticket.encode().map_err(|e| e.to_string())
}

#[tauri::command]
async fn revoke_grant(rt: State<'_, SharedRuntime>, grant_id: String) -> Result<(), String> {
    {
        let mut guard = rt.node.store.inner.write().await;
        if let Some(g) = guard.issued_grants.iter_mut().find(|g| g.id == grant_id) {
            g.revoked = true;
        }
    }
    rt.node.store.save().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn accept_ticket(
    rt: State<'_, SharedRuntime>,
    ticket_code: String,
    auto_configure_t3: bool,
) -> Result<AcceptTicketOutput, String> {
    let ticket = GrantTicket::decode(&ticket_code).map_err(|e| e.to_string())?;

    // Try live quota ping to lender right away; fall back to offline state if peer is asleep.
    let quota = match rt.node.ping_grant_quota(&ticket).await {
        Ok(q) => q,
        Err(_) => BorrowedGrantQuotaState {
            grant_id: ticket.grant_id.clone(),
            provider_instance_id: ticket.provider_instance_id.clone(),
            display_name: ticket.display_name.clone(),
            policy_mode: ticket.policy.mode,
            used_percent: 0.0,
            lender_remaining_pct: None,
            lender_floor_pct: ticket.policy.lender_min_remaining_pct,
            resets_at: None,
            online: false,
            revoked: false,
        },
    };

    let daemon_port = rt.node.store.inner.read().await.daemon_port;
    let mut t3_configured = false;
    let mut usage_connected = false;
    if auto_configure_t3 {
        if let Some(settings_path) = default_t3_settings_path() {
            let shim = resolve_shim_path();
            if upsert_t3_acp_provider(
                &settings_path,
                &ticket.provider_instance_id,
                &ticket.display_name,
                &shim,
                &ticket.grant_id,
                daemon_port,
            )
            .is_ok()
            {
                t3_configured = true;
            }
            let usage = upsert_t3_usage_source(&settings_path, &quotas_url(daemon_port));
            usage_connected = usage.is_ok();
        }
    }

    let borrowed = BorrowedGrant {
        ticket: ticket.clone(),
        quota,
        t3_configured,
        added_at: Utc::now(),
    };

    {
        let mut guard = rt.node.store.inner.write().await;
        guard
            .borrowed_grants
            .retain(|b| b.ticket.grant_id != ticket.grant_id);
        guard.borrowed_grants.push(borrowed.clone());
    }
    rt.node.store.save().await.map_err(|e| e.to_string())?;
    let _ = rt.node.gossip_sync_with_ticket(&ticket).await;
    Ok(AcceptTicketOutput { borrowed, usage_connected })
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
    let tickets: Vec<GrantTicket> = {
        let guard = rt.node.store.inner.read().await;
        guard
            .borrowed_grants
            .iter()
            .map(|b| b.ticket.clone())
            .collect()
    };
    for ticket in tickets {
        match rt.node.ping_grant_quota(&ticket).await {
            Ok(quota) => {
                let mut guard = rt.node.store.inner.write().await;
                if let Some(bg) = guard
                    .borrowed_grants
                    .iter_mut()
                    .find(|b| b.ticket.grant_id == ticket.grant_id)
                {
                    bg.quota = quota;
                }
            }
            Err(_) => {
                let mut guard = rt.node.store.inner.write().await;
                if let Some(bg) = guard
                    .borrowed_grants
                    .iter_mut()
                    .find(|b| b.ticket.grant_id == ticket.grant_id)
                {
                    bg.quota.online = false;
                }
            }
        }
        let _ = rt.node.gossip_sync_with_ticket(&ticket).await;
    }
    rt.node.store.save().await.map_err(|e| e.to_string())
}

pub fn run() {
    // First, because it changes the environment that every later thread reads.
    tools::adopt_shell_path();

    let _ = tracing_subscriber::fmt()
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
            let daemon_port = tauri::async_runtime::block_on(async {
                store.inner.read().await.daemon_port
            });
            let node = tauri::async_runtime::block_on(async {
                TokenShareNode::bind(store).await
            })?;
            let node = Arc::new(node);

            // Both call tokio::spawn, which needs the runtime that setup itself runs outside of.
            let background_node = node.clone();
            tauri::async_runtime::spawn(async move {
                spawn_quota_reader(background_node.store.clone());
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
            accept_ticket,
            remove_borrowed_grant,
            sync_all_peers,
            get_setup,
            install_claude_helper,
            test_tool,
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
