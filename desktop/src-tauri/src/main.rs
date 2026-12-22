#![windows_subsystem = "windows"]

mod capture;
mod files;
mod render;
mod training;
mod updates;

use anyhow::{anyhow, bail, ensure, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const PACKAGED: bool = !cfg!(debug_assertions);

struct Paths {
    root: PathBuf,
    resources: PathBuf,
    user: PathBuf,
    jobs: PathBuf,
    capture: PathBuf,
}
impl Paths {
    fn new(app: &AppHandle) -> Result<Self> {
        let root = if PACKAGED {
            std::env::current_exe()?.parent().unwrap().to_owned()
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .to_owned()
        };
        let (resources, user, jobs, capture) = if PACKAGED {
            let mut user = root.join("userdata");
            if fs::create_dir_all(&user).is_err() || tempfile::tempfile_in(&user).is_err() {
                user = app.path().app_data_dir()?;
            }
            (
                root.join("resources"),
                user.clone(),
                user.join("jobs"),
                user.join("capture_data"),
            )
        } else {
            (
                root.clone(),
                root.join("output/desktop_training"),
                root.join("output/desktop_jobs"),
                root.join("capture/data"),
            )
        };
        fs::create_dir_all(&user)?;
        Ok(Self {
            root,
            resources,
            user,
            jobs,
            capture,
        })
    }
}

#[derive(Default)]
struct State {
    render: Mutex<render::Renderer>,
    train: Mutex<training::Training>,
    capture: Mutex<Option<capture::Service>>,
    updates: updates::Updates,
}

fn command(exe: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(exe);
    c.creation_flags(0x08000000).stdin(Stdio::null());
    c
}
fn text(v: &Value) -> Result<&str> {
    v.as_str().ok_or_else(|| anyhow!("缺少必要参数"))
}
fn read_json(path: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn shutdown(app: &AppHandle) {
    let s = app.state::<State>();
    s.render.lock().unwrap().stop();
    s.train.lock().unwrap().stop();
    s.capture.lock().unwrap().take();
}

#[tauri::command]
async fn desktop(app: AppHandle, action: String, data: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || dispatch(&app, &action, data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

fn dispatch(app: &AppHandle, action: &str, data: Value) -> Result<Value> {
    let p = app.state::<Paths>();
    let s = app.state::<State>();
    if matches!(
        action,
        "render" | "train" | "setup" | "captureStart" | "import"
    ) {
        ensure!(
            !s.updates.installing.load(Ordering::SeqCst),
            "请等待更新完成或取消更新。"
        );
    }
    match action {
        "about" => Ok(json!({"version":VERSION,"arch":"x64","packaged":PACKAGED})),
        "render" => s.render.lock().unwrap().start(app, &p, &data),
        "cancelRender" => {
            let mut r = s.render.lock().unwrap();
            let busy = r.busy;
            if busy {
                r.stop();
                app.emit("render-event", json!({"event":"cancelled"}))?;
            }
            Ok(json!(busy))
        }
        "captureInfo" | "captureStart" | "captureStop" | "capturePoll" | "rotateKey"
        | "exportCapture" => capture::handle(app, &p, action, &data),
        "trainEnv" | "pickPython" | "setup" | "train" | "cancelTrain" | "fixPrompt" => {
            training::handle(app, &p, action, &data)
        }
        "check" | "probe" | "install" | "cancelUpdate" | "releases" => {
            updates::handle(app, &p, action, &data)
        }
        _ => files::handle(&p, action, &data),
    }
}

fn main() {
    let mut builder = tauri::Builder::default();
    if PACKAGED && std::env::var("HWS_ALLOW_MULTI").as_deref() != Ok("1") {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }));
    }
    builder
        .manage(State::default())
        .setup(|app| {
            let paths = Paths::new(app.handle())?;
            updates::cleanup(&paths);
            app.manage(paths);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![desktop])
        .on_window_event(|win, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                let state = win.state::<State>();
                if state.updates.installing.load(Ordering::SeqCst) {
                    state.updates.cancel.store(true, Ordering::SeqCst);
                    api.prevent_close();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("无法启动手写工作台")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                shutdown(app)
            }
        });
}
