use super::*;
use rfd::FileDialog;
use std::collections::HashSet;

pub fn profiles(p: &Paths) -> Result<Vec<Value>> {
    let mut seen = HashSet::new();
    let mut profiles = vec![];
    let builtin = p.resources.join(if PACKAGED {
        "models/profiles"
    } else {
        "models/release_profiles"
    });
    for (dir, user) in [(p.user.join("profiles"), true), (builtin, false)] {
        if !dir.exists() {
            continue;
        }
        let mut paths: Vec<_> = fs::read_dir(dir)?.flatten().map(|e| e.path()).collect();
        paths.sort();
        for path in paths {
            if path.extension().is_none_or(|e| e != "json") {
                continue;
            }
            if let Ok(mut v @ Value::Object(_)) = read_json(&path) {
                if !seen.insert(v["id"].as_str().unwrap_or_default().to_owned()) {
                    continue;
                }
                v["filePath"] = json!(path);
                v["isUserTrained"] = json!(user);
                profiles.push(v);
            }
        }
    }
    Ok(profiles)
}

fn import(p: &Paths, file: &Path) -> Result<Value> {
    let archive = file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("zip"));
    let label = file.file_stem().unwrap().to_string_lossy();
    let name: String = label
        .trim_end_matches(".hwmodel")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let dir = if archive {
        p.user.join("imported_models").join(&name)
    } else {
        file.parent().unwrap().to_owned()
    };
    let entries = if archive {
        ensure!(!dir.exists(), "同名模型包已存在，请重命名压缩包再导入。");
        let parent = dir.parent().unwrap();
        fs::create_dir_all(parent)?;
        let temp = tempfile::tempdir_in(parent)?;
        updates::unpack(fs::File::open(file)?, temp.path(), &AtomicBool::new(false))?;
        let mut manifest = read_json(&temp.path().join("manifest.json"))?;
        let profiles = manifest["profiles"].take();
        ensure!(
            profiles.as_array().is_some_and(|a| !a.is_empty()),
            "模型包未包含字体档位。"
        );
        fs::rename(temp.path(), &dir)?;
        profiles
    } else {
        json!([read_json(file)?])
    };
    let profiles_dir = p.user.join("profiles");
    fs::create_dir_all(&profiles_dir)?;
    let mut imported = vec![];
    for (i, mut profile) in entries.as_array().unwrap().iter().cloned().enumerate() {
        ensure!(profile.is_object(), "无效的模型档位");
        let id = profile["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{}_{}", name, i + 1));
        ensure!(
            id.len() <= 128
                && id != "builtin_kaiti"
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c)),
            "模型 ID 无效或已保留。"
        );
        let mut assets = json!({});
        if let Some(map) = profile["assets"].as_object() {
            for (k, v) in map {
                if let Some(rel) = v.as_str().filter(|s| !s.is_empty()) {
                    let abs = dir.join(rel);
                    if abs.is_file() {
                        assets[k] = json!(abs);
                    } else if !archive {
                        assets[k] = v.clone();
                    }
                }
            }
        }
        profile["id"] = json!(id);
        profile["assets"] = assets;
        profile["imported_from"] = json!(file);
        fs::write(
            profiles_dir.join(format!("{id}.json")),
            serde_json::to_vec_pretty(&profile)?,
        )?;
        imported.push(profile);
    }
    Ok(json!({"imported":imported,"profiles":profiles(p)?}))
}

fn document(file: &Path) -> Result<Value> {
    let ext = file
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    ensure!(
        matches!(ext.as_str(), "md" | "markdown" | "txt" | "svg"),
        "请打开 Markdown、文本或 SVG 文件。"
    );
    if ext == "svg" {
        ensure!(file.metadata()?.len() <= 1048576, "SVG 文件需小于 1 MiB");
    }
    Ok(
        json!({"filePath":file,"name":file.file_name().unwrap().to_string_lossy(),"content":fs::read_to_string(file)?}),
    )
}

fn svg(data: &Value) -> Result<Value> {
    let source = Path::new(
        data["source"]
            .as_str()
            .ok_or_else(|| anyhow!("引用 SVG 时请先打开 Markdown 文件"))?,
    );
    let name = text(&data["name"])?;
    ensure!(
        name.to_lowercase().ends_with(".svg")
            && !name.contains([':', '?', '#', '\0'])
            && Path::new(name).components().all(|c| matches!(
                c,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )),
        "仅可引用文档目录内的相对 .svg 路径"
    );
    let root = source.canonicalize()?.parent().unwrap().to_owned();
    let file = root.join(name).canonicalize()?;
    ensure!(
        file.starts_with(root)
            && file
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("svg")),
        "SVG 路径超出文档目录"
    );
    Ok(document(&file)?["content"].take())
}

pub fn handle(p: &Paths, action: &str, v: &Value) -> Result<Value> {
    match action {
        "profiles" => Ok(json!(profiles(p)?)),
        "prompt" => Ok(json!(fs::read_to_string(p.root.join("AI_PROMPT.md"))?)),
        "read" => document(Path::new(text(v)?)),
        "svg" => svg(v),
        "pickMarkdown" | "pickSvg" | "import" => {
            let dialog = FileDialog::new();
            let dialog = match action {
                "pickMarkdown" => dialog.add_filter("Markdown 文档", &["md", "txt", "markdown"]),
                "pickSvg" => dialog.add_filter("静态 SVG", &["svg"]),
                _ => dialog.add_filter("手写字体模型包", &["zip", "json"]),
            };
            let Some(file) = dialog.pick_file() else {
                return Ok(Value::Null);
            };
            match action {
                "import" => import(p, &file),
                "pickSvg" => Ok(document(&file)?["content"].take()),
                _ => document(&file),
            }
        }
        "export" => {
            let src = Path::new(text(&v["sourcePath"])?).canonicalize()?;
            let ext = text(&v["kind"])?;
            ensure!(
                src.starts_with(p.jobs.canonicalize()?)
                    && matches!(ext, "png" | "pdf" | "zip")
                    && src.extension().is_some_and(|e| e == ext),
                "待导出的文件不存在"
            );
            let name = Path::new(text(&v["defaultName"])?)
                .file_name()
                .unwrap_or_default();
            let Some(dest) = FileDialog::new()
                .add_filter(ext.to_uppercase(), &[ext])
                .set_file_name(name.to_string_lossy())
                .save_file()
            else {
                return Ok(Value::Null);
            };
            if dest.canonicalize().ok().as_ref() != Some(&src) {
                fs::copy(src, &dest)?;
            }
            Ok(json!(dest))
        }
        "open" => {
            let dir = Path::new(text(v)?);
            ensure!(
                dir.is_dir()
                    && [p.jobs.clone(), p.user.join("trained_models")]
                        .iter()
                        .any(|root| root
                            .canonicalize()
                            .is_ok_and(|r| dir.canonicalize().is_ok_and(|d| d.starts_with(r)))),
                "仅能打开任务或训练目录"
            );
            command("explorer.exe").arg(dir).spawn()?;
            Ok(json!(true))
        }
        _ => bail!("未知桌面操作"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_svg_stays_in_document_directory() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let doc = tmp.path().join("作业.md");
        fs::write(&doc, "")?;
        fs::write(tmp.path().join("图.svg"), "<svg/>")?;
        assert_eq!(svg(&json!({"source":doc,"name":"图.svg"}))?, "<svg/>");
        for name in ["../图.svg", "https://site/图.svg", "C:\\图.svg", "作业.md"] {
            assert!(svg(&json!({"source":doc,"name":name})).is_err());
        }
        Ok(())
    }
    #[test]
    fn import_model_pack_and_json() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().to_path_buf();
        let p = Paths {
            root: root.clone(),
            resources: root.clone(),
            user: root.join("userdata"),
            jobs: root.join("jobs"),
            capture: root.join("data"),
        };
        let file = root.join("test.hwmodel.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&file)?);
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("manifest.json", options)?;
        zip.write_all(&serde_json::to_vec(
            &json!({"profiles":[{"id":"example","assets":{"round1_jsonl":"samples.jsonl"}}]}),
        )?)?;
        zip.start_file("samples.jsonl", options)?;
        zip.finish()?;
        let result = import(&p, &file)?;
        assert!(Path::new(text(&result["imported"][0]["assets"]["round1_jsonl"])?).is_file());
        let config = root.join("plain.json");
        fs::write(&config, br#"{"id":"other","engine_mode":"kaiti"}"#)?;
        assert_eq!(
            import(&p, &config)?["profiles"].as_array().unwrap().len(),
            2
        );
        fs::write(&config, br#"{"id":"builtin_kaiti"}"#)?;
        assert!(import(&p, &config).is_err());
        Ok(())
    }
}
