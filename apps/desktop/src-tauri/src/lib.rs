pub mod sidecar;

use std::sync::Mutex;
use sidecar::{DeepLinkIntent, SidecarConfig};
use tauri::{Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

pub struct SidecarState {
    pub config: SidecarConfig,
    pub managed: Mutex<bool>,
    pub child: Mutex<Option<CommandChild>>,
}

impl SidecarState {
    pub fn new(config: SidecarConfig) -> Self {
        Self {
            config,
            managed: Mutex::new(false),
            child: Mutex::new(None),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct DaemonConnection {
    pub url: String,
    pub ws_url: String,
    pub token: String,
    pub managed: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "intent", rename_all = "snake_case")]
pub enum DeepLinkPayload {
    Install {
        kind: String,
        id: String,
        source: Option<String>,
        scope: Option<String>,
    },
    OAuthCallback {
        code: String,
        state: String,
    },
}

impl From<DeepLinkIntent> for DeepLinkPayload {
    fn from(intent: DeepLinkIntent) -> Self {
        match intent {
            DeepLinkIntent::Install {
                kind,
                id,
                source,
                scope,
            } => Self::Install {
                kind,
                id,
                source,
                scope,
            },
            DeepLinkIntent::OAuthCallback { code, state } => Self::OAuthCallback { code, state },
        }
    }
}

#[tauri::command]
pub fn get_daemon_connection(
    state: tauri::State<'_, SidecarState>,
) -> Result<DaemonConnection, String> {
    let alive = sidecar::probe_daemon_tcp(
        &state.config.daemon_host,
        state.config.daemon_port,
        250,
    );
    let is_managed = *state.managed.lock().map_err(|e| e.to_string())?;
    Ok(DaemonConnection {
        url: state.config.http_url(),
        ws_url: state.config.ws_url(),
        token: state.config.boot_token.clone(),
        managed: alive && is_managed,
    })
}

#[tauri::command]
pub fn parse_harness_deep_link(uri: String) -> Result<DeepLinkPayload, String> {
    sidecar::parse_deep_link(&uri).map(DeepLinkPayload::from)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .manage(SidecarState::new(SidecarConfig::default()))
        .setup(|app| {
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    let raw = url.as_str();
                    match sidecar::parse_deep_link(raw) {
                        Ok(intent) => {
                            let payload = DeepLinkPayload::from(intent);
                            let _ = handle.emit("harness://deep-link", payload);
                        }
                        Err(err) => {
                            eprintln!("Rejected invalid harness:// deep link '{raw}': {err}");
                        }
                    }
                }
            });

            let state = app.state::<SidecarState>();
            let already_running = sidecar::probe_daemon_tcp(
                &state.config.daemon_host,
                state.config.daemon_port,
                250,
            );

            if !already_running {
                let port_str = state.config.daemon_port.to_string();
                match app.shell().sidecar("harness-daemon") {
                    Ok(cmd) => {
                        match cmd
                            .args([
                                "gateway",
                                "--host",
                                &state.config.daemon_host,
                                "--port",
                                &port_str,
                                "--token",
                                &state.config.boot_token,
                            ])
                            .env("HARNESS_DAEMON_TOKEN", &state.config.boot_token)
                            .spawn()
                        {
                            Ok((_rx, child)) => {
                                if let Ok(mut child_slot) = state.child.lock() {
                                    *child_slot = Some(child);
                                }
                                if let Ok(mut managed_flag) = state.managed.lock() {
                                    *managed_flag = true;
                                }
                            }
                            Err(err) => {
                                eprintln!("Warning: failed to spawn harness-daemon sidecar: {err}");
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("Warning: harness-daemon sidecar not configured/bundled: {err}");
                    }
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_daemon_connection,
            parse_harness_deep_link
        ])
        .run(tauri::generate_context!())
        .expect("error while running Harness desktop application");
}
