use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{blocking::Client, redirect::Policy, Url};
use sha2::{Digest, Sha256};
use std::os::windows::fs::MetadataExt;
use std::{collections::HashSet, io::Read, time::Instant};

const RELEASES: &str = "https://github.com/Hanx16/HandWritingSimulator/releases";
const API: &str = "https://api.github.com/repos/Hanx16/HandWritingSimulator/releases/latest";
const SOURCES: [&str; 3] = ["GitHub", "ghproxy.net", "gh-proxy.com"];
const MIB: u64 = 1024 * 1024;
#[derive(Default)]
pub struct Updates {
    release: Mutex<Value>,
    pub installing: AtomicBool,
    pub cancel: AtomicBool,
}

fn version(tag: &str) -> Result<[u32; 3]> {
    let parts: Vec<_> = tag.strip_prefix('v').unwrap_or(tag).split('.').collect();
    ensure!((2..=3).contains(&parts.len()), "版本号格式不受支持");
    let mut out = [0; 3];
    for (i, s) in parts.iter().enumerate() {
        ensure!(
            s.len() <= 6
                && s.bytes().all(|b| b.is_ascii_digit())
                && !(s.len() > 1 && s.starts_with('0')),
            "版本号格式不受支持"
        );
        out[i] = s.parse()?;
    }
    Ok(out)
}
fn parse(data: Value, local: &str) -> Result<Value> {
    ensure!(
        data["draft"] == false && data["prerelease"] == false,
        "未找到稳定版本"
    );
    let tag = text(&data["tag_name"])?;
    let next = version(tag)?;
    let current = version(local.split('-').next().unwrap())?;
    let newer = next > current || (next == current && local.contains('-'));
    let name = format!(
        "HandWritingSimulator-{}.{}.{}-win.zip",
        next[0], next[1], next[2]
    );
    let url = format!("{RELEASES}/download/{tag}/{name}");
    let mut asset = Value::Null;
    if let Some(a) = data["assets"]
        .as_array()
        .and_then(|items| items.iter().find(|a| a["name"] == name))
    {
        let sha = a["digest"]
            .as_str()
            .and_then(|d| d.strip_prefix("sha256:"))
            .unwrap_or("");
        if a["state"] == "uploaded"
            && a["browser_download_url"] == url
            && a["size"].as_u64().is_some_and(|n| n > 0 && n <= 512 * MIB)
            && sha.len() == 64
            && sha
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            asset = json!({"url":url,"size":a["size"],"sha":sha});
        }
    }
    Ok(
        json!({"tag":tag,"newer":newer,"notes":data["body"].as_str().unwrap_or("").chars().take(6000).collect::<String>(),"asset":asset}),
    )
}
fn allowed(u: &Url) -> bool {
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return false;
    }
    match u.host_str() {
        Some("github.com") => u.as_str().starts_with(&format!("{RELEASES}/download/")),
        Some("ghproxy.net" | "gh-proxy.com") => {
            u.path().starts_with(&format!("/{RELEASES}/download/"))
        }
        Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com") => {
            let name = u.path().split('/').nth(1).unwrap_or("");
            name == "github-production-release-asset"
                || name
                    .strip_prefix("github-production-release-asset-")
                    .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_hexdigit()))
        }
        _ => false,
    }
}
fn client(seconds: u64, metadata: bool) -> Result<Client> {
    let redirects = if metadata {
        Policy::none()
    } else {
        Policy::custom(|attempt| {
            if attempt.previous().len() < 10 && allowed(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("不允许的更新重定向")
            }
        })
    };
    Ok(Client::builder()
        .user_agent(format!("HandWritingSimulator/{VERSION}"))
        .redirect(redirects)
        .timeout(Duration::from_secs(seconds))
        .connect_timeout(Duration::from_secs(10))
        .build()?)
}
fn latest() -> Result<Value> {
    let res = client(15, true)?
        .get(API)
        .header("Accept", "application/vnd.github+json")
        .send()?;
    ensure!(
        res.status() == 200,
        "GitHub 版本查询失败（{}）",
        res.status()
    );
    let mut bytes = vec![];
    res.take(MIB + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= MIB as usize, "版本信息过大");
    parse(serde_json::from_slice(&bytes)?, VERSION)
}
fn address(asset: &Value, line: &str) -> Result<String> {
    ensure!(SOURCES.contains(&line), "未知下载线路");
    let url = text(&asset["url"])?;
    Ok(if line == "GitHub" {
        url.into()
    } else {
        format!("https://{line}/{url}")
    })
}
fn probe(asset: &Value, line: &str) -> Result<u128> {
    let start = Instant::now();
    let mut res = client(8, false)?
        .get(address(asset, line)?)
        .header("Range", "bytes=0-4095")
        .send()?;
    ensure!(matches!(res.status().as_u16(), 200 | 206), "线路不可用");
    let mut head = [0; 4];
    res.read_exact(&mut head)?;
    ensure!(&head == b"PK\x03\x04", "返回内容无效");
    Ok(start.elapsed().as_millis())
}
fn safe(name: &str) -> bool {
    let lower = name.to_lowercase();
    !lower.starts_with("userdata")
        && !lower.starts_with(".hws-update-")
        && lower.split('/').all(|part| {
            let base = part.split('.').next().unwrap();
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part
                    .chars()
                    .any(|c| c.is_control() || "\\:*?\"<>|".contains(c))
                && !matches!(base, "con" | "prn" | "aux" | "nul")
                && !(base.len() == 4
                    && (base.starts_with("com") || base.starts_with("lpt"))
                    && base.as_bytes()[3].is_ascii_digit())
        })
}
pub fn unpack(file: fs::File, dir: &Path, cancel: &AtomicBool) -> Result<()> {
    let mut archive = zip::ZipArchive::new(file)?;
    ensure!(archive.len() <= 12000, "文件过多");
    let mut total = 0;
    for i in 0..archive.len() {
        ensure!(!cancel.load(Ordering::SeqCst), "更新已取消");
        let mut f = archive.by_index(i)?;
        let name = f.name().trim_end_matches('/');
        ensure!(
            safe(name) && !f.is_symlink() && f.size() <= 1500 * MIB - total,
            "异常文件或路径"
        );
        total += f.size();
        if f.is_dir() {
            continue;
        }
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap())?;
        let size = f.size();
        let written = std::io::copy(
            &mut f.by_ref().take(size + 1),
            &mut fs::File::create_new(path)?,
        )?;
        ensure!(written == size, "压缩文件大小不匹配");
    }
    Ok(())
}
fn no_links(dir: &Path, name: &str) -> Result<()> {
    let mut file = dir.to_path_buf();
    for part in name.split('/') {
        file.push(part);
        match file.symlink_metadata() {
            Ok(m) => ensure!(m.file_attributes() & 0x400 == 0, "更新路径包含链接"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
fn inventory(dir: &Path) -> Result<Vec<String>> {
    let names: Vec<String> =
        serde_json::from_reader(fs::File::open(dir.join("program-files.json"))?)?;
    ensure!(
        names.len() <= 12000
            && [
                "HandWritingSimulator.exe",
                "program-files.json",
                "resources/UpdateWorker.exe",
                "resources/engine/render_v2/render_v2.exe"
            ]
            .iter()
            .all(|n| names.iter().any(|s| s == n)),
        "程序清单不完整"
    );
    for name in &names {
        ensure!(
            safe(name)
                && (!name.contains('/')
                    || name.starts_with("resources/")
                    || name.starts_with("locales/")),
            "程序清单包含异常路径"
        );
        no_links(dir, name)?;
        ensure!(dir.join(name).is_file(), "程序文件缺失：{name}");
    }
    Ok(names)
}
fn plan(root: &Path, next: &Path) -> Result<[Vec<String>; 2]> {
    let old = inventory(root)?;
    let new = inventory(next)?;
    let known: HashSet<_> = old.iter().map(|s| s.to_lowercase()).collect();
    for name in &new {
        no_links(root, name)?;
        ensure!(
            known.contains(&name.to_lowercase()) || !root.join(name).exists(),
            "与已有文件冲突：{name}"
        );
    }
    Ok([old, new])
}
fn transfer(
    mut input: impl Read,
    mut output: impl Write,
    asset: &Value,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64),
) -> Result<()> {
    let size = asset["size"].as_u64().unwrap();
    let mut buf = [0u8; 65536];
    let (mut n, mut hash, mut percent) = (0, Sha256::new(), 0);
    loop {
        ensure!(!cancel.load(Ordering::SeqCst), "更新已取消");
        let count = input.read(&mut buf)?;
        if count == 0 {
            break;
        }
        n += count as u64;
        ensure!(n <= size, "文件超过官方大小");
        hash.update(&buf[..count]);
        output.write_all(&buf[..count])?;
        if n * 100 / size != percent {
            percent = n * 100 / size;
            progress(percent);
        }
    }
    ensure!(
        n == size && format!("{:x}", hash.finalize()) == asset["sha"],
        "下载大小或 SHA-256 与官方记录不符"
    );
    Ok(())
}
fn idle(s: &State) -> Result<()> {
    ensure!(
        !s.render.lock().unwrap().busy
            && !s.train.lock().unwrap().busy()
            && s.capture.lock().unwrap().is_none(),
        "请先停止采集并等待渲染和训练完成"
    );
    Ok(())
}
fn launch(root: &Path, stage: &Path) -> Result<()> {
    let lists = plan(root, &stage.join("next"))?;
    let worker = stage.join("UpdateWorker.exe");
    fs::copy(root.join("resources/UpdateWorker.exe"), &worker)?;
    let mut proc = command(worker)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = proc.stdin.take().unwrap();
    writeln!(input, "{}", std::process::id())?;
    for files in lists {
        writeln!(input, "{}", STANDARD.encode(files.join("\n")))?;
    }
    drop(input);
    let output = proc.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(BufReader::new(output).lines().next().and_then(Result::ok));
    });
    if rx
        .recv_timeout(Duration::from_secs(15))
        .ok()
        .flatten()
        .as_deref()
        != Some("READY")
    {
        let _ = proc.kill();
        let _ = proc.wait();
        bail!("更新助手未启动");
    }
    Ok(())
}
fn install(app: &AppHandle, p: &Paths, s: &State, line: &str) -> Result<Value> {
    idle(s)?;
    let target = s.updates.release.lock().unwrap().clone();
    let asset = &target["asset"];
    ensure!(
        PACKAGED && target["newer"] == true && asset.is_object() && SOURCES.contains(&line),
        "请先检查可用更新"
    );
    let current = latest()?;
    ensure!(
        current["tag"] == target["tag"] && current["asset"] == *asset,
        "发布信息已变化，请重新检查"
    );
    let cancel = &s.updates.cancel;
    let cache = p.user.join("update-cache");
    fs::create_dir_all(&cache)?;
    let file = cache.join(format!("{}.zip", text(&asset["sha"])?));
    let cached = fs::File::open(&file)
        .is_ok_and(|input| transfer(input, std::io::sink(), asset, cancel, |_| {}).is_ok());
    if !cached {
        ensure!(!cancel.load(Ordering::SeqCst), "已取消");
        let mut part = tempfile::NamedTempFile::new_in(&cache)?;
        let response = client(900, false)?.get(address(asset, line)?).send()?;
        ensure!(
            response.status() == 200,
            "下载失败（{}）",
            response.status()
        );
        transfer(response, &mut part, asset, cancel, |percent| {
            let _ = app.emit("update-progress", json!({"percent":percent}));
        })?;
        part.persist(&file)?;
    }
    app.emit("update-progress", json!({"cached":cached,"unpacking":true}))?;
    let stage = tempfile::Builder::new()
        .prefix(".hws-update-")
        .rand_bytes(6)
        .tempdir_in(&p.root)?;
    unpack(fs::File::open(file)?, &stage.path().join("next"), cancel)?;
    idle(s)?;
    let answer = rfd::MessageDialog::new()
        .set_title("重启更新")
        .set_description(
            "已验证更新。现在重启并替换程序文件？将保留 userdata，未保存的编辑内容会丢失。",
        )
        .set_buttons(rfd::MessageButtons::YesNo)
        .show();
    if answer != rfd::MessageDialogResult::Yes || cancel.load(Ordering::SeqCst) {
        return Ok(json!(false));
    }
    idle(s)?;
    launch(&p.root, stage.path())?;
    let _ = stage.keep();
    app.exit(0);
    Ok(json!(true))
}
pub fn cleanup(p: &Paths) {
    if !PACKAGED {
        return;
    }
    if let Ok(name) = std::env::var("HWS_CLEANUP") {
        if name
            .strip_prefix(".hws-update-")
            .is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            let folder = p.root.join(name);
            if folder
                .symlink_metadata()
                .is_ok_and(|m| m.file_attributes() & 0x400 == 0)
            {
                thread::spawn(move || {
                    thread::sleep(Duration::from_secs(4));
                    let _ = fs::remove_file(folder.join("UpdateWorker.exe"));
                    let _ = fs::remove_dir(folder);
                });
            }
            if std::env::var("HWS_ROLLBACK").as_deref() == Ok("1") {
                rfd::MessageDialog::new()
                    .set_title("更新未完成")
                    .set_description("已恢复旧版，请关闭占用程序文件的窗口后重试。")
                    .show();
            } else {
                prune(p);
            }
        }
    }
}
fn prune(p: &Paths) {
    if let Ok(files) = fs::read_dir(p.user.join("update-cache")) {
        for f in files.flatten() {
            let path = f.path();
            if path.extension().is_some_and(|e| e == "zip")
                && path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                let _ = fs::remove_file(path);
            }
        }
    }
}
pub fn handle(app: &AppHandle, p: &Paths, action: &str, data: &Value) -> Result<Value> {
    let s = app.state::<State>();
    let u = &s.updates;
    match action {
        "releases" => {
            command("explorer.exe").arg(RELEASES).spawn()?;
            Ok(json!(true))
        }
        "check" => {
            ensure!(!u.installing.load(Ordering::SeqCst), "正在安装");
            let release = latest()?;
            *u.release.lock().unwrap() = release.clone();
            Ok(release)
        }
        "probe" => {
            let target = u.release.lock().unwrap().clone();
            let asset = &target["asset"];
            ensure!(asset.is_object(), "请先检查更新");
            let results = thread::scope(|scope| {
                let jobs = SOURCES.map(|line| {
                    scope.spawn(move || json!({"line":line,"ms":probe(asset,line).ok()}))
                });
                jobs.map(|j| j.join().unwrap())
            });
            Ok(json!(results))
        }
        "cancelUpdate" => {
            u.cancel.store(true, Ordering::SeqCst);
            Ok(json!(true))
        }
        _ => {
            let line = text(data)?;
            ensure!(!u.installing.swap(true, Ordering::SeqCst), "正在安装");
            u.cancel.store(false, Ordering::SeqCst);
            let result = install(app, p, &s, line);
            u.installing.store(false, Ordering::SeqCst);
            if u.cancel.load(Ordering::SeqCst) {
                Ok(json!(false))
            } else {
                result
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_matching_stable_release_only() -> Result<()> {
        let name = "HandWritingSimulator-2.0.0-win.zip";
        let url = format!("{RELEASES}/download/v2.0/{name}");
        let mut release = json!({"draft":false,"prerelease":false,"tag_name":"v2.0","assets":[
            {"name":name,"browser_download_url":url,"state":"uploaded","size":32,"digest":format!("sha256:{}","a".repeat(64))}]});
        let expected = parse(release.clone(), "2.0.0-beta.1")?;
        assert_eq!(expected["newer"], true);
        assert_eq!(parse(release.clone(), "2.0.0")?["newer"], false);
        for line in SOURCES {
            assert!(allowed(&address(&expected["asset"], line)?.parse()?));
        }
        assert!(!allowed(&"https://example.org/download".parse()?));
        assert!(!allowed(
            &"http://github.com/Hanx16/HandWritingSimulator/releases/download/v2.0/win.zip"
                .parse()?
        ));
        release["assets"][0]["digest"] = Value::Null;
        assert!(parse(release.clone(), "1.3.0")?["asset"].is_null());
        release["prerelease"] = json!(true);
        assert!(parse(release, "1.3.0").is_err());
        Ok(())
    }

    #[test]
    fn checks_download_and_cache_bytes() {
        let data = b"archive";
        let target = json!({"size":data.len(),"sha":format!("{:x}",Sha256::digest(data))});
        let check = |input: &[u8], cancelled| {
            transfer(
                input,
                std::io::sink(),
                &target,
                &AtomicBool::new(cancelled),
                |_| {},
            )
        };
        assert!(check(data, false).is_ok());
        assert!(check(b"damaged", false).is_err());
        assert!(check(&data[..4], false).is_err());
        assert!(check(data, true).is_err());
    }

    #[test]
    fn rejects_unsafe_and_conflicting_install_paths() -> Result<()> {
        for path in [
            "../escape",
            "userdata/file",
            "Aux.txt",
            "dir/../a",
            "file:stream",
            "D:/file",
            "dir\\sub",
            "/abs",
            "file.",
        ] {
            assert!(!safe(path), "{path}");
        }
        let old = tempfile::tempdir()?;
        let new = tempfile::tempdir()?;
        let mut files = vec![
            "program-files.json",
            "HandWritingSimulator.exe",
            "resources/UpdateWorker.exe",
            "resources/engine/render_v2/render_v2.exe",
        ];
        for dir in [old.path(), new.path()] {
            fs::create_dir_all(dir.join("resources/engine/render_v2"))?;
            for f in &files {
                fs::write(dir.join(f), b"test")?;
            }
            fs::write(dir.join(files[0]), serde_json::to_vec(&files)?)?;
        }
        assert!(plan(old.path(), new.path()).is_ok());
        for dir in [old.path(), new.path()] {
            fs::write(dir.join("local.txt"), "user")?;
        }
        files.push("local.txt");
        fs::write(new.path().join(files[0]), serde_json::to_vec(&files)?)?;
        assert!(plan(old.path(), new.path()).is_err());
        Ok(())
    }
}
