use super::*;
use std::time::Instant;

#[derive(Default)]
pub struct Renderer {
    child: Option<Child>,
    pub busy: bool,
    idle_since: Option<Instant>,
    generation: u64,
}

impl Renderer {
    pub fn stop(&mut self) {
        self.generation += 1;
        self.busy = false;
        self.idle_since = None;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn launch(&mut self, app: &AppHandle, p: &Paths) -> Result<()> {
        let exe = if PACKAGED {
            p.resources.join("engine/render_v2/render_v2.exe")
        } else {
            let release = p.root.join("renderer/native/target/release/render_v2.exe");
            if release.is_file() {
                release
            } else {
                p.root.join("renderer/native/target/debug/render_v2.exe")
            }
        };
        let mut child = command(exe)
            .arg("--worker")
            .current_dir(&p.resources)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        self.child = Some(child);
        let generation = self.generation;
        let h = app.clone();
        thread::spawn(move || {
            let errors =
                thread::spawn(move || BufReader::new(stderr).lines().map_while(Result::ok).last());
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Ok(evt) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let state = h.state::<State>();
                let mut r = state.render.lock().unwrap();
                if r.generation != generation {
                    return;
                }
                match evt["event"].as_str() {
                    Some("page") => {
                        if let Some(file) = evt["path"].as_str() {
                            let _ = h.asset_protocol_scope().allow_file(file);
                        }
                    }
                    Some("done" | "error") => {
                        r.busy = false;
                        r.idle_since = Some(Instant::now());
                    }
                    _ => (),
                }
                let _ = h.emit("render-event", evt);
            }
            let message = errors
                .join()
                .ok()
                .flatten()
                .unwrap_or_else(|| "渲染进程意外退出".into());
            let s = h.state::<State>();
            let mut r = s.render.lock().unwrap();
            if r.generation == generation {
                if r.busy {
                    let _ = h.emit("render-event", json!({"event":"error","message":message}));
                }
                r.stop();
            }
        });
        let h = app.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(5));
            let s = h.state::<State>();
            let mut r = s.render.lock().unwrap();
            if r.generation != generation {
                break;
            }
            if r.idle_since.is_some_and(|t| t.elapsed().as_secs() >= 300) {
                r.stop();
                break;
            }
        });
        Ok(())
    }

    pub fn start(&mut self, app: &AppHandle, p: &Paths, v: &Value) -> Result<Value> {
        ensure!(!self.busy, "请先等待渲染完成或取消。");
        let content = text(&v["content"])?;
        ensure!(
            !content.trim().is_empty() && v["layout"].is_array(),
            "请输入有效的 Markdown 文本"
        );
        fs::create_dir_all(&p.jobs)?;
        let source = v["sourceName"].as_str().unwrap_or("handwriting");
        let base: String = source
            .rsplit_once('.')
            .map(|(stem, _)| stem)
            .unwrap_or(source)
            .chars()
            .take(60)
            .map(|c| {
                if c.is_alphanumeric() || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let prefix = format!(
            "{}_{}-",
            base,
            chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S")
        );
        let dir = tempfile::Builder::new()
            .prefix(&prefix)
            .tempdir_in(&p.jobs)?
            .keep();
        let input = dir.join("input.md");
        let layout = dir.join("layout.json");
        fs::write(&input, content)?;
        fs::write(&layout, serde_json::to_vec(&v["layout"])?)?;
        let mut args = vec![
            "--input".into(),
            input,
            "--out".into(),
            dir.clone(),
            "--layout-json".into(),
            layout,
            "--root".into(),
            p.resources.clone(),
        ];
        for (key, flag, default) in [
            ("penPx", "--pen", "3.6"),
            ("hanGap", "--han-gap", "4.2"),
            ("jitter", "--jitter", "1.0"),
            ("plotStyle", "--plot-style", "natural"),
            ("paper", "--paper", "ruled"),
            ("inkColor", "--ink-color", "#007AFF"),
            ("inkAlpha", "--ink-alpha", "1.0"),
            ("seed", "--seed", "810"),
        ] {
            let value = match &v[key] {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                _ => default.into(),
            };
            args.extend([flag.into(), value.into()]);
        }
        args.extend([
            "--dot-period".into(),
            if v["dotPeriod"] == false { "0" } else { "1" }.into(),
        ]);
        if let Some(path) = v["profilePath"].as_str() {
            ensure!(
                files::profiles(p)?.iter().any(|x| x["filePath"] == path),
                "找不到所选字体，请重新载入。"
            );
            args.extend(["--profile".into(), path.into()]);
        }
        let line = serde_json::to_string(&args)?;
        if self.child.is_none() {
            self.launch(app, p)?;
        }
        self.busy = true;
        self.idle_since = None;
        if let Err(err) = writeln!(
            self.child.as_mut().unwrap().stdin.as_mut().unwrap(),
            "{}",
            line
        ) {
            self.stop();
            return Err(err.into());
        }
        Ok(json!({"jobDir":dir}))
    }
}
