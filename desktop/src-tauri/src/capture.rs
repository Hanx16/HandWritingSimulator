use super::*;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use rusqlite::{params, Connection, OptionalExtension};
use std::{io::Read, net::Ipv4Addr, sync::Arc};
use tiny_http::{Header, Request, Response, Server};

const GROUPS: &str = include_str!("../../dist/tasks.json");
const MATH: &[u8] = include_bytes!("../../dist/mathjax.js");

fn interfaces() -> Vec<Value> {
    let mut out = vec![];
    for net in if_addrs::get_if_addrs().unwrap_or_default() {
        if let std::net::IpAddr::V4(ip) = net.ip() {
            if ip.is_private() {
                let name = net.name.to_lowercase();
                let wifi = ["wi-fi", "wifi", "wireless", "wlan", "无线"]
                    .iter()
                    .any(|s| name.contains(s));
                out.push(json!({"name":net.name,"address":ip,"isWlan":wifi}));
            }
        }
    }
    out.sort_by_key(|i| i["isWlan"] != true);
    out.push(json!({"name":"本地回环 (USB adb reverse)","address":"127.0.0.1","isWlan":false}));
    out
}
pub fn session(p: &Paths, id: &str) -> Result<PathBuf> {
    let id = id.trim();
    if id.is_empty() || id == "default" {
        return Ok(p.capture.clone());
    }
    ensure!(
        id.len() <= 40
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c)),
        "会话名称仅支持字母、数字、下划线与连字符。"
    );
    ensure!(
        !matches!(id.to_lowercase().as_str(), "round1" | "backups"),
        "冻结快照和备份禁止在线写入。"
    );
    let dir = p.capture.join(id);
    ensure!(!dir.is_symlink(), "不能使用链接目录。");
    Ok(dir)
}
pub fn sessions(p: &Paths) -> Vec<Value> {
    let mut list = vec![json!({"id":"default","label":"默认采集库","frozen":false})];
    if let Ok(dirs) = fs::read_dir(&p.capture) {
        for item in dirs
            .flatten()
            .filter(|d| d.file_type().is_ok_and(|t| t.is_dir()))
        {
            let id = item.file_name().to_string_lossy().into_owned();
            if id.eq_ignore_ascii_case("backups") || id == "default" {
                continue;
            }
            let frozen = id.eq_ignore_ascii_case("round1");
            let label = if frozen {
                format!("{id} (冻结快照 · 只读保护)")
            } else {
                id.clone()
            };
            list.push(json!({"id":id,"label":label,"frozen":frozen}));
        }
    }
    list
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    let body: String = r.get(4)?;
    Ok(
        json!({"id":r.get::<_,String>(0)?,"rev":r.get::<_,i64>(1)?,"uid":r.get::<_,String>(2)?,
        "updated":r.get::<_,String>(3)?,"body":serde_json::from_str::<Value>(&body).map_err(|e|rusqlite::Error::FromSqlConversionFailure(4,rusqlite::types::Type::Text,Box::new(e)))?}),
    )
}

pub fn export(dir: &Path) -> Result<Value> {
    ensure!(dir.join("ink.sqlite").is_file(), "该会话尚无采集数据库。");
    let db = Connection::open(dir.join("ink.sqlite"))?;
    let mut stmt = db.prepare("SELECT * FROM pages ORDER BY updated")?;
    let dest = dir.join("samples.jsonl");
    let mut output = tempfile::NamedTempFile::new_in(dir)?;
    let mut count = 0;
    for record in stmt.query_map([], row)? {
        let r = record?;
        for mut s in r["body"]["samples"].as_array().unwrap().iter().cloned() {
            if s["strokes"].as_array().is_none_or(Vec::is_empty) {
                continue;
            }
            s["mode"] = json!(text(&r["id"])?.split('-').next());
            s["device"] = r["body"]["device"].clone();
            s["updated"] = r["updated"].clone();
            s["revision"] = r["rev"].clone();
            s["pointFields"] = json!([
                "x", "y", "timeMs", "pressure", "tiltX", "tiltY", "twist", "altitude", "azimuth"
            ]);
            writeln!(output, "{s}")?;
            count += 1;
        }
    }
    output.persist(&dest)?;
    Ok(json!({"file":dest,"output":format!("{} samples -> {}",count,dest.display())}))
}

fn status(id: &Value, rev: &Value, body: &Value) -> Value {
    let (mut n, mut weak) = (0, 0);
    for s in body["samples"].as_array().unwrap() {
        let strokes = s["strokes"].as_array().unwrap();
        if strokes.is_empty() {
            continue;
        }
        n += 1;
        if strokes.iter().all(|st| {
            let pts = st["points"].as_array().unwrap();
            let val = |p: &Value, i: usize| p[i].as_f64().unwrap_or_default();
            pts.len() < 3
                || pts
                    .iter()
                    .all(|p| (val(p, 0) - val(&pts[0], 0)).hypot(val(p, 1) - val(&pts[0], 1)) < 3.)
        }) {
            weak += 1;
        }
    }
    json!({"id":id,"rev":rev,"n":n,"weak":weak})
}

struct Tasks {
    groups: Vec<Value>,
    config: Value,
}
impl Tasks {
    fn pages(&self) -> impl Iterator<Item = &Value> {
        self.groups
            .iter()
            .flat_map(|g| g["pages"].as_array().unwrap())
    }
    fn state(&self, db: &Connection) -> Result<Value> {
        let mut stmt = db.prepare("SELECT * FROM pages ORDER BY updated")?;
        let mut progress = vec![];
        let (mut done, mut strokes, mut points) = (0, 0, 0);
        let (mut device, mut updated) = (Value::Null, Value::Null);
        for record in stmt.query_map([], row)? {
            let r = record?;
            updated = r["updated"].clone();
            let body = &r["body"];
            if !body["device"].is_null() {
                device = body["device"].clone();
            }
            let st = status(&r["id"], &r["rev"], body);
            done += st["n"].as_i64().unwrap();
            progress.push(st);
            for s in body["samples"].as_array().unwrap() {
                for t in s["strokes"].as_array().unwrap() {
                    strokes += 1;
                    points += t["points"].as_array().unwrap().len();
                }
            }
        }
        let total: usize = self
            .pages()
            .map(|p| p["items"].as_array().unwrap().len())
            .sum();
        Ok(
            json!({"groups":self.groups,"progress":progress,"config":self.config,
          "summary":{"doneSamples":done,"totalItems":total,"totalStrokes":strokes,"totalPoints":points,"lastDevice":device,"lastUpdated":updated}}),
        )
    }
}

fn valid(page: &Value, body: &Value) -> bool {
    let Some(samples) = body["samples"].as_array() else {
        return false;
    };
    let items = page["items"].as_array().unwrap();
    samples.len() == items.len()
        && samples.iter().zip(items).all(|(s, item)| {
            s["id"] == item["id"]
                && s["label"] == item["label"]
                && ["width", "height"]
                    .iter()
                    .all(|k| s[*k].as_f64().is_some_and(|n| n > 0.))
                && s["strokes"].as_array().is_some_and(|strokes| {
                    strokes.iter().all(|t| {
                        matches!(t["type"].as_str(), Some("pen" | "mouse" | "touch"))
                            && t["start"].is_number()
                            && t["points"].as_array().is_some_and(|pts| {
                                !pts.is_empty()
                                    && pts.iter().enumerate().all(|(i, p)| {
                                        p.as_array().is_some_and(|a| {
                                            a.len() == 9
                                                && a[..3].iter().all(Value::is_number)
                                                && a[3..]
                                                    .iter()
                                                    .all(|v| v.is_null() || v.is_number())
                                                && a[2].as_f64().unwrap()
                                                    >= if i == 0 {
                                                        0.
                                                    } else {
                                                        pts[i - 1][2]
                                                            .as_f64()
                                                            .unwrap_or(f64::INFINITY)
                                                    }
                                        })
                                    })
                            })
                    })
                })
        })
}

fn api(req: &mut Request, db: &Connection, tasks: &Tasks, token: &str) -> Result<(u16, Value)> {
    if header(req, "Authorization") != Some(format!("Bearer {token}").as_str()) {
        return Ok((401, json!({})));
    }
    let url = req.url().to_owned();
    if req.method().as_str() == "GET" && url == "/api/state" {
        return Ok((200, tasks.state(db)?));
    }
    let id = url.strip_prefix("/api/page/").unwrap_or("");
    let Some(page) = tasks.pages().find(|p| p["id"] == id) else {
        return Ok((404, json!({})));
    };
    let cur = db
        .query_row("SELECT * FROM pages WHERE id=?", [id], row)
        .optional()?
        .unwrap_or_else(|| json!({"id":id,"rev":0,"uid":"","body":{"samples":[]}}));
    match req.method().as_str() {
        "GET" => return Ok((200, cur)),
        "PUT" => (),
        _ => return Ok((405, json!({}))),
    }
    let mut bytes = vec![];
    req.as_reader().take(8000001).read_to_end(&mut bytes)?;
    if bytes.len() > 8000000 {
        return Ok((413, json!({})));
    }
    let v: Value = serde_json::from_slice(&bytes)?;
    let uid = v["uid"].as_str().unwrap_or("");
    if !valid(page, &v["body"]) || uid.len() < 10 {
        return Ok((422, json!({})));
    }
    if cur["uid"] == uid {
        return Ok((200, status(&cur["id"], &cur["rev"], &cur["body"])));
    }
    if cur["rev"] != v["rev"] {
        return Ok((409, json!({})));
    }
    let rev = cur["rev"].as_i64().unwrap() + 1;
    db.execute(
        "INSERT OR REPLACE INTO pages VALUES (?,?,?,?,?)",
        params![
            id,
            rev,
            uid,
            chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            v["body"].to_string()
        ],
    )?;
    Ok((200, status(&cur["id"], &json!(rev), &v["body"])))
}
fn header<'a>(req: &'a Request, key: &'static str) -> Option<&'a str> {
    req.headers()
        .iter()
        .find(|h| h.field.equiv(key))
        .map(|h| h.value.as_str())
}
fn serve(mut req: Request, db: &Connection, tasks: &Tasks, hosts: &[String], token: &str) {
    let allowed = header(&req, "Host").is_some_and(|h| hosts.iter().any(|s| s == h))
        && header(&req, "Origin").is_none_or(|o| hosts.iter().any(|h| o == format!("http://{h}")));
    let resource: Option<(&str, &[u8])> = match req.url() {
        "/" => Some((
            "text/html; charset=utf-8",
            include_bytes!("../../../capture/index.html"),
        )),
        "/style.css" => Some(("text/css", include_bytes!("../../../capture/style.css"))),
        "/app.js" => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../../capture/app.js"),
        )),
        "/mathjax.js" => Some(("text/javascript", MATH)),
        _ => None,
    };
    let (code, mime, bytes) = if let Some((mime, bytes)) =
        resource.filter(|_| allowed && req.method().as_str() == "GET")
    {
        (200, mime, bytes.to_vec())
    } else {
        let (code, data) = if allowed {
            api(&mut req, db, tasks, token).unwrap_or((400, json!({})))
        } else {
            (403, json!({}))
        };
        (
            code,
            "application/json; charset=utf-8",
            data.to_string().into_bytes(),
        )
    };
    let mut response = Response::from_data(bytes).with_status_code(code);
    for (key, value) in [
        ("Content-Type", mime),
        ("Cache-Control", "no-store"),
        ("Referrer-Policy", "no-referrer"),
        ("X-Content-Type-Options", "nosniff"),
        ("X-Frame-Options", "DENY"),
    ] {
        response.add_header(Header::from_bytes(key, value).unwrap());
    }
    let _ = req.respond(response);
}

pub struct Service {
    meta: Value,
    db: Connection,
    tasks: Arc<Tasks>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for Service {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        let _ = self.db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
}
fn start(p: &Paths, v: &Value) -> Result<Service> {
    let ip: Ipv4Addr = text(&v["ip"])?.parse()?;
    ensure!(
        ip.is_private() || ip.is_loopback(),
        "请选择局域网或回环地址。"
    );
    let port = v["port"].as_u64().unwrap_or(8765).clamp(1024, 65535) as u16;
    let session_id = v["session"].as_str().unwrap_or("default");
    let dir = session(p, session_id)?;
    fs::create_dir_all(&dir)?;
    let server = Server::http((ip, port)).map_err(|e| anyhow!("无法启动采集服务：{e}"))?;
    let file = dir.join("key");
    if !file.exists() {
        fs::File::create_new(&file)?.write_all(
            URL_SAFE_NO_PAD
                .encode(rand::random::<[u8; 16]>())
                .as_bytes(),
        )?;
    }
    let token = fs::read_to_string(file)?.trim().to_owned();
    ensure!(token.len() >= 16, "请先轮换配对密钥");
    let link = format!("http://{ip}:{port}/#{token}");
    let qr = qrcode::QrCode::new(&link)?
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(320, 320)
        .build();
    let qr_url = format!("data:image/svg+xml;base64,{}", STANDARD.encode(qr));
    let filter = v["taskFilter"].as_str().unwrap_or("all");
    let mut groups: Vec<Value> = serde_json::from_str(GROUPS)?;
    groups.retain(|g| filter == "all" || filter.split(',').any(|k| g["key"] == k));
    ensure!(!groups.is_empty(), "未知采集任务");
    let mode = match v["inputMode"].as_str() {
        Some("all" | "stylus-compat") => text(&v["inputMode"])?,
        _ => "pen",
    };
    let config = json!({"inputMode":mode,"taskFilter":filter,"penWidth":v["penWidth"].as_f64().unwrap_or(2.65).clamp(1.2,6.),
       "palmCooldownMs":v["palmCooldownMs"].as_u64().unwrap_or(500).min(2000)});
    let meta = json!({"ip":ip,"port":port,"session":session_id,"sessionDir":dir,"link":link,"token":token,
        "qrDataUrl":qr_url,"adbLink":format!("http://localhost:{port}/#{token}"),"config":config});
    let db = Connection::open(dir.join("ink.sqlite"))?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pages(id TEXT PRIMARY KEY,rev INTEGER,uid TEXT,updated TEXT,body TEXT);")?;
    let reader = Connection::open(dir.join("ink.sqlite"))?;
    fs::write(dir.join("link.txt"), link)?;
    let tasks = Arc::new(Tasks { groups, config });
    let stop = Arc::new(AtomicBool::new(false));
    let signal = stop.clone();
    let shared = tasks.clone();
    let hosts = [
        format!("{ip}:{port}"),
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
    ];
    let thread = thread::spawn(move || {
        while !signal.load(Ordering::SeqCst) {
            match server.recv_timeout(Duration::from_millis(150)) {
                Ok(Some(req)) => serve(req, &db, &shared, &hosts, &token),
                Ok(None) => (),
                Err(_) => break,
            }
        }
    });
    Ok(Service {
        meta,
        db: reader,
        tasks,
        stop,
        thread: Some(thread),
    })
}
pub fn handle(app: &AppHandle, p: &Paths, action: &str, v: &Value) -> Result<Value> {
    let s = app.state::<State>();
    let mut guard = s.capture.lock().unwrap();
    if guard
        .as_ref()
        .is_some_and(|c| c.thread.as_ref().unwrap().is_finished())
    {
        guard.take();
        app.emit("capture-stopped", json!({"error":"采集服务已退出"}))?;
    }
    match action {
        "captureInfo" => Ok(
            json!({"interfaces":interfaces(),"sessions":sessions(p),"running":guard.is_some(),"meta":guard.as_ref().map(|c|&c.meta)}),
        ),
        "captureStart" => {
            guard.take();
            let service = start(p, v)?;
            let meta = service.meta.clone();
            *guard = Some(service);
            Ok(meta)
        }
        "captureStop" => {
            guard.take();
            Ok(json!(true))
        }
        "capturePoll" => {
            if let Some(c) = guard.as_ref() {
                let mut value = c.tasks.state(&c.db)?;
                value["running"] = json!(true);
                value.as_object_mut().unwrap().remove("groups");
                Ok(value)
            } else {
                Ok(json!({"running":false}))
            }
        }
        "rotateKey" => {
            ensure!(guard.is_none(), "请先关闭采集服务再轮换配对密钥。");
            let dir = session(p, text(v)?)?;
            for name in ["key", "link.txt", "qr.png"] {
                if dir.join(name).exists() {
                    fs::remove_file(dir.join(name))?;
                }
            }
            Ok(json!(true))
        }
        _ => export(&session(p, text(v)?)?),
    }
}
