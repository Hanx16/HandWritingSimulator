use super::*;
use std::collections::VecDeque;

#[derive(Default)]
pub struct Training {
    busy: bool,
    child: Option<Child>,
    generation: u64,
    logs: VecDeque<String>,
    phase: String,
}
impl Training {
    pub fn busy(&self) -> bool {
        self.busy
    }
    pub fn stop(&mut self) {
        self.generation += 1;
        self.busy = false;
        if let Some(mut c) = self.child.take() {
            if matches!(c.try_wait(), Ok(None)) {
                let _ = command("taskkill.exe")
                    .args(["/PID", &c.id().to_string(), "/T", "/F"])
                    .output();
                let _ = c.kill();
            }
            let _ = c.wait();
        }
    }
}
fn output(cmd: &mut Command) -> String {
    let Ok(mut child) = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else {
        return String::new();
    };
    for _ in 0..150 {
        if let Ok(Some(_)) = child.try_wait() {
            return child
                .wait_with_output()
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
                .unwrap_or_default();
        }
        thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
    String::new()
}
fn find(name: &str) -> String {
    output(command("where.exe").arg(name))
        .lines()
        .find(|p| !p.contains("WindowsApps"))
        .unwrap_or_default()
        .to_owned()
}
fn probe(path: &Path) -> Option<Value> {
    if !path.is_file() {
        return None;
    }
    let code = r#"import json,sys,os
d=dict(py=sys.executable,py_ver=sys.version.split()[0],cuda=False,gpu=None,numpy=False,pil=False,torch=None)
for name,key in [('numpy','numpy'),('PIL','pil'),('torch','torch')]:
 try:
  m=__import__(name)
  d[key]=m.__version__ if name=='torch' else True
 except Exception as exc:
  d[key+'_err']=str(exc)
if d['torch']:
 import torch
 d['cuda']=torch.cuda.is_available()
 if d['cuda']: d['gpu']=torch.cuda.get_device_name(0)
d['ok']=bool(d['torch'] and d['numpy'] and d['pil'])
print(json.dumps(d),flush=True)
os._exit(0)"#;
    let raw = output(command(path).args(["-X", "utf8", "-c", code]));
    serde_json::from_str(raw.lines().last()?).ok()
}

fn environment(p: &Paths) -> Value {
    let gpu = output(command("nvidia-smi.exe").args([
        "--query-gpu=name,driver_version,memory.total",
        "--format=csv,noheader",
    ]));
    let py = find("python.exe");
    let custom = read_json(&p.user.join("train_settings.json")).unwrap_or_default();
    let mut all = vec![];
    let mut best = Value::Null;
    for (tag, path, preferred) in [
        (
            "手动指定 Python",
            PathBuf::from(custom["customPython"].as_str().unwrap_or("")),
            true,
        ),
        (
            "应用训练环境",
            p.user.join("train_venv/Scripts/python.exe"),
            false,
        ),
        (
            "项目 GPU 环境",
            p.resources.join(".gpu/Scripts/python.exe"),
            false,
        ),
        (
            "项目环境",
            p.resources.join(".venv/Scripts/python.exe"),
            false,
        ),
        ("系统 Python", PathBuf::from(&py), false),
    ] {
        if all.iter().any(|c: &Value| c["path"] == json!(path)) {
            continue;
        }
        if let Some(mut info) = probe(&path) {
            info["path"] = json!(path);
            info["tag"] = json!(tag);
            info["preferred"] = json!(preferred);
            if info["ok"] == true
                && (best.is_null()
                    || (best["preferred"] != true && info["cuda"] == true && best["cuda"] != true))
            {
                best = info.clone();
            }
            all.push(info);
        }
    }
    json!({"ready":!best.is_null(),"active":best,"candidates":all,"nvidiaSmi":gpu,"hasNvidiaGpu":!gpu.is_empty(),
       "uvPath":find("uv.exe"),"sysPython":py,"targetVenvDir":p.user.join("train_venv"),
       "isPackaged":PACKAGED,"resRoot":p.resources,"userRoot":p.user,"platform":"Windows x64"})
}
fn datasets(p: &Paths) -> Vec<Value> {
    let mut out = vec![];
    for s in capture::sessions(p) {
        let id = s["id"].as_str().unwrap();
        let Ok(dir) = capture::session(p, id) else {
            continue;
        };
        let file = dir.join("samples.jsonl");
        let db = dir.join("ink.sqlite").is_file();
        if !db && !file.is_file() {
            continue;
        }
        let n = fs::read_to_string(&file)
            .ok()
            .map(|s| s.lines().filter(|l| !l.is_empty()).count());
        let desc = n
            .map(|n| format!("已导出 {n} 份"))
            .unwrap_or("训练前自动从 SQLite 导出".into());
        out.push(json!({"id":format!("session_{id}"),"label":format!("采集会话：{id} ({desc})"),"sessionDir":dir,"samplesPath":file,"needsExport":db,"count":n}));
    }
    out
}

fn setup(env: &Value, v: &Value) -> Result<Vec<Command>> {
    let uv = text(&env["uvPath"])?;
    let sys = text(&env["sysPython"])?;
    let dir = Path::new(text(&env["targetVenvDir"])?);
    let exe = dir.join("Scripts/python.exe");
    let cuda = match v["accel"].as_str() {
        Some("cpu") => false,
        Some("cuda") => true,
        _ => env["hasNvidiaGpu"] == true,
    };
    let index = if cuda {
        "https://download.pytorch.org/whl/cu126"
    } else {
        "https://download.pytorch.org/whl/cpu"
    };
    let mut steps = vec![];
    if !exe.exists() {
        if !uv.is_empty() {
            let mut c = command(uv);
            c.arg("venv").arg(dir).args(["--python", "3.12"]);
            steps.push(c);
        } else {
            ensure!(
                !sys.is_empty(),
                "未找到 uv 或系统 Python，请先准备 Python 3.12。"
            );
            let mut c = command(sys);
            c.args(["-m", "venv"]).arg(dir);
            steps.push(c);
        }
    }
    for args in [vec!["numpy", "pillow"], vec!["torch", "--index-url", index]] {
        let mut c = if uv.is_empty() {
            command(&exe)
        } else {
            command(uv)
        };
        if uv.is_empty() {
            c.args(["-m", "pip", "install"]);
        } else {
            c.args(["pip", "install", "--python"]).arg(&exe);
        }
        c.args(args);
        steps.push(c);
    }
    Ok(steps)
}

fn train(p: &Paths, v: &Value, env: &Value) -> Result<(Command, Value)> {
    ensure!(env["ready"] == true, "未检测到可用的 PyTorch 环境。");
    let ds = datasets(p)
        .into_iter()
        .find(|d| d["id"] == v["datasetId"])
        .ok_or_else(|| anyhow!("未找到所选训练素材"))?;
    if ds["needsExport"] == true {
        capture::export(Path::new(text(&ds["sessionDir"])?))?;
    }
    let id = format!("custom_{}", chrono::Utc::now().timestamp_millis());
    let name = v["profileName"].as_str().unwrap_or("").trim();
    let name = if name.is_empty() {
        format!("自定义手写_{}", chrono::Local::now().format("%m%d%H%M"))
    } else {
        name.to_owned()
    };
    let mut c = command(text(&env["active"]["path"])?);
    c.args(["-u", "-X", "utf8"])
        .arg(p.resources.join(if PACKAGED {
            "training/train_pipeline.py"
        } else {
            "experiments/train_pipeline.py"
        }))
        .args(["--samples", text(&ds["samplesPath"])?, "--res-root"])
        .arg(&p.resources)
        .arg("--out-root")
        .arg(&p.user)
        .args([
            "--profile-id",
            &id,
            "--profile-name",
            &name,
            "--mode",
            v["mode"].as_str().unwrap_or("both"),
            "--epochs-a",
            &v["epochsA"].as_u64().unwrap_or(220).to_string(),
            "--epochs-b",
            &v["epochsB"].as_u64().unwrap_or(180).to_string(),
            "--use-legacy",
            if v["useLegacy"] == true { "1" } else { "0" },
            "--progress-jsonl",
        ]);
    Ok((c, json!({"profileId":id,"profileName":name})))
}

fn prompt(t: &Training, env: &Value, msg: &str) -> String {
    format!("请诊断 HandWritingSimulator 的 Python 训练环境，检查 PyTorch、CUDA、NumPy 和 Pillow 并验证导入。保留原始采集库和 round1 冻结快照。\n环境信息\n{env}\n阶段 {}\n错误 {msg}\n最近日志\n{}",t.phase,t.logs.iter().cloned().collect::<Vec<_>>().join("\n"))
}

fn execute(app: &AppHandle, generation: u64, steps: Vec<Command>) -> Result<Value> {
    let p = app.state::<Paths>();
    let s = app.state::<State>();
    let mut done = Value::Null;
    for mut cmd in steps {
        let mut t = s.train.lock().unwrap();
        ensure!(t.generation == generation, "任务已取消");
        t.logs.push_back(format!("{cmd:?}"));
        let mut child = cmd
            .current_dir(&p.resources)
            .env("PYTHONUTF8", "1")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        t.child = Some(child);
        drop(t);
        let (tx, rx) = std::sync::mpsc::channel();
        for stream in [
            Box::new(stdout) as Box<dyn std::io::Read + Send>,
            Box::new(stderr),
        ] {
            let tx = tx.clone();
            thread::spawn(move || {
                for line in BufReader::new(stream).split(b'\n').map_while(Result::ok) {
                    if tx
                        .send(String::from_utf8_lossy(&line).trim().to_owned())
                        .is_err()
                    {
                        break;
                    }
                }
            });
        }
        drop(tx);
        for line in rx {
            let mut t = s.train.lock().unwrap();
            ensure!(t.generation == generation, "任务已取消");
            if line.is_empty() {
                continue;
            }
            t.logs.push_back(line.clone());
            if t.logs.len() > 140 {
                t.logs.pop_front();
            }
            let evt = serde_json::from_str::<Value>(&line)
                .unwrap_or_else(|_| json!({"event":"log","message":line}));
            if evt["event"] == "done" {
                done = evt;
            } else {
                let _ = app.emit("train-event", evt);
            }
        }
        let mut t = s.train.lock().unwrap();
        ensure!(t.generation == generation, "任务已取消");
        let status = t.child.take().unwrap().wait()?;
        if done.is_null() {
            ensure!(status.success(), "训练或环境准备进程退出：{status}");
        } else {
            // The Python pipeline emits done after committing its profile. Some CUDA
            // runtimes return a nonzero status during teardown after that event.
            let path = Path::new(text(&done["profile_path"])?);
            ensure!(
                read_json(path)?["id"] == done["profile"]["id"],
                "训练档位未成功写入"
            );
            for key in ["split_a_npz", "split_a_meta", "split_b_npz", "round1_jsonl"] {
                if let Some(file) = done["profile"]["assets"][key].as_str() {
                    ensure!(Path::new(file).is_file(), "缺少训练输出 {key}");
                }
            }
            let root = p.user.join("trained_models").canonicalize()?;
            if let Some(previews) = done["previews"].as_array() {
                for preview in previews {
                    let image = Path::new(text(&preview["path"])?);
                    ensure!(
                        image.canonicalize()?.starts_with(&root)
                            && image.extension().is_some_and(|v| v == "png"),
                        "预览图路径无效"
                    );
                    app.asset_protocol_scope().allow_file(image)?;
                }
            }
            if !status.success() {
                done["exitWarning"] = json!(format!(
                    "模型已写入，但 Python 退出状态异常（{status}）。建议生成一页试写。"
                ));
            }
        }
    }
    Ok(done)
}

pub fn handle(app: &AppHandle, p: &Paths, action: &str, v: &Value) -> Result<Value> {
    let s = app.state::<State>();
    if action == "cancelTrain" {
        let mut t = s.train.lock().unwrap();
        let busy = t.busy;
        if busy {
            t.stop();
            app.emit("train-event", json!({"event":"cancelled"}))?;
        }
        return Ok(json!(busy));
    }
    if action == "pickPython" {
        let Some(path) = rfd::FileDialog::new()
            .add_filter("Python 解释器", &["exe"])
            .pick_file()
        else {
            return Ok(Value::Null);
        };
        ensure!(
            probe(&path).is_some_and(|e| e["ok"] == true),
            "所选 Python 缺少 PyTorch、NumPy 或 Pillow。"
        );
        fs::write(
            p.user.join("train_settings.json"),
            json!({"customPython":path}).to_string(),
        )?;
        return Ok(json!({"picked":path,"env":environment(p)}));
    }
    if action == "trainEnv" {
        return Ok(
            json!({"env":environment(p),"datasets":datasets(p),"running":s.train.lock().unwrap().busy}),
        );
    }
    if action == "fixPrompt" {
        let env = environment(p);
        return Ok(json!(prompt(
            &s.train.lock().unwrap(),
            &env,
            v.as_str().unwrap_or("")
        )));
    }
    let installing = action == "setup";
    let mut t = s.train.lock().unwrap();
    ensure!(!t.busy, "已有训练或环境任务正在运行。");
    t.busy = true;
    t.logs.clear();
    t.phase = if installing {
        "环境准备"
    } else {
        "模型训练"
    }
    .into();
    let generation = t.generation;
    drop(t);
    let env = environment(p);
    let prepared = if installing {
        setup(&env, v).map(|steps| (steps, json!(true)))
    } else {
        train(p, v, &env).map(|(cmd, r)| (vec![cmd], r))
    };
    let (steps, reply) = match prepared {
        Ok(pair) => pair,
        Err(e) => {
            let mut t = s.train.lock().unwrap();
            if t.generation == generation {
                t.busy = false;
            }
            return Err(e);
        }
    };
    let h = app.clone();
    thread::spawn(move || {
        let result = execute(&h, generation, steps);
        let s = h.state::<State>();
        let mut t = s.train.lock().unwrap();
        if t.generation != generation {
            return;
        }
        t.busy = false;
        let evt = match result {
            Ok(_) if installing => {
                drop(t);
                json!({"event":"env_ready","env":environment(&h.state::<Paths>())})
            }
            Ok(evt) if !evt.is_null() => evt,
            other => {
                let msg = other
                    .err()
                    .map(|e| e.to_string())
                    .unwrap_or("训练没有返回结果".into());
                json!({"event":"error","message":msg,"fixPrompt":prompt(&t,&env,&msg)})
            }
        };
        let _ = h.emit("train-event", evt);
    });
    Ok(reply)
}
