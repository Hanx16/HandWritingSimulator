mod math;
mod layers;
mod decoder;
mod model;
mod rng;
mod ziggurat;
mod font;
mod raster;
mod glyph;
mod output;
mod layout;
mod formula;
mod figure;
mod sketch;
mod blocks;
mod circuit;
mod paint;

use std::{fs,io::{self,BufRead,Write},path::{Path,PathBuf},time::Instant,collections::HashMap};
use serde_json::{Value,json};
use anyhow::{Result,Context,ensure,bail};
use sha2::{Sha256,Digest};
use glyph::Engine;
use layout::Renderer;
use rng::Random;

const W:usize=1668;
const H:usize=2157;
type Point=(f64,f64);
type Rect=(f64,f64,f64,f64);
type Counts=HashMap<String,usize>;
fn inc(m:&mut Counts,c:&str){*m.entry(c.into()).or_default()+=1;}
fn bounds(it:impl Iterator<Item=Point>)->Rect{
 it.fold((f64::INFINITY,f64::INFINITY,f64::NEG_INFINITY,f64::NEG_INFINITY),|(l,t,r,b),(x,y)|(l.min(x),t.min(y),r.max(x),b.max(y)))
}
fn read_json(path:&Path)->Result<Value>{Ok(serde_json::from_slice(&fs::read(path)?)?)}
fn num(v:&Value)->f64{v.as_f64().unwrap_or(0.)}
fn string(v:&Value)->&str{v.as_str().unwrap_or("")}
fn array(v:&Value)->&[Value]{v.as_array().map(Vec::as_slice).unwrap_or_default()}
fn send(event:Value){println!("{event}");let _=io::stdout().flush();}

struct Config{seed:u64,pen:f64,gap:f64,j:f64,dot:bool,style:String,paper:String,ink:String,alpha:f64}
#[derive(Default)]
struct Session{current:Option<(Value,Engine)>}
impl Session{
 fn render(&mut self,args:&[String],worker:bool)->Result<()>{
    let start=Instant::now();
    let arg=|k:&str|args.windows(2).find(|a|a[0]==k).map(|a|a[1].as_str());
    let progress=worker||args.iter().any(|v|v=="--progress-jsonl");
    let emit=|e|if progress{send(e)};
    let root=PathBuf::from(arg("--root").unwrap_or(".")).canonicalize()?;
    let input=PathBuf::from(arg("--input").context("缺少输入文件")?);
    let out=PathBuf::from(arg("--out").context("缺少输出目录")?);
    let path=PathBuf::from(arg("--layout-json").context("未找到排版数据")?);
    let profile=if let Some(p)=arg("--profile"){read_json(Path::new(p))?}else{json!({"id":"builtin_kaiti","engine_mode":"kaiti"})};
    let defaults=&profile["defaults"];
    let text=|k:&str,d:&str|arg(k).or_else(||defaults[k[2..].replace('-',"_")].as_str()).unwrap_or(d).to_string();
    let number=|k:&str,d:f64|->Result<f64>{
        let v=if let Some(s)=arg(k){s.parse()?}else{defaults[k[2..].replace('-',"_")].as_f64().unwrap_or(d)};
        ensure!(v.is_finite(),"无效的渲染参数");Ok(v)
    };
    let style=text("--plot-style","natural");
    ensure!(matches!(style.as_str(),"precise"|"classic"|"natural"|"neat"|"rough"),"无效的图表风格");
    let cfg=Config{pen:number("--pen",3.6)?,gap:number("--han-gap",4.2)?,j:number("--jitter",1.)?.max(0.),
        seed:arg("--seed").map(str::parse).transpose()?.or(defaults["seed"].as_u64()).unwrap_or(810),
        dot:arg("--dot-period").map(|v|v!="0").or(defaults["dot_period"].as_bool()).unwrap_or(true),
        paper:text("--paper","ruled"),ink:text("--ink-color","#007AFF"),alpha:number("--ink-alpha",1.)?.clamp(0.05,1.),style};
    let sha=format!("{:x}",Sha256::digest(fs::read(&input)?));
    emit(json!({"event":"stage","stage":"layout","message":"正在解析 Markdown 与 LaTeX 公式..."}));
    let raw=fs::read(&path).context("未找到排版数据")?;
    let lines:Vec<Vec<Value>>=serde_json::from_slice(&raw)?;
    fs::create_dir_all(&out)?;
    let target=out.join("layout.json");
    if path!=target && (!target.exists()||target.canonicalize()?!=path.canonicalize()?){fs::write(target,raw)?;}
    let count=|key:&str|lines.iter().flatten().filter(|s|s.get(key).is_some()).count();
    let (formulas,diagrams,icons)=(count("tex"),count("diagram"),count("icon"));
    emit(json!({"event":"layout_done","paragraphs":lines.len(),"formulas":formulas,"diagrams":diagrams,"icons":icons}));
    emit(json!({"event":"stage","stage":"model","message":"正在加载手写轨迹模型与字库..."}));
    let assets=&profile["assets"];
    let mut signature=vec![json!(root),profile.clone()];
    for key in ["round1_jsonl","legacy_jsonl","split_a_npz","split_a_meta","split_b_npz","mmah_graphics"]{
        let p=assets[key].as_str().unwrap_or(if key=="mmah_graphics"{"experiments/priors/makemeahanzi/graphics.txt"}else{""});
        if !p.is_empty(){
            signature.push(fs::metadata(root.join(p)).map(|m|json!([m.len(),m.modified().ok(),m.created().ok()])).unwrap_or_default());
        }
    }
    let sig=Value::Array(signature);
    if self.current.as_ref().is_none_or(|(s,_)|*s!=sig){self.current=Some((sig,Engine::new(&root,&profile)?));}
    let engine=&mut self.current.as_mut().unwrap().1;engine.reset(cfg.seed.wrapping_add(42),cfg.j);
    let paper=root.join(assets["paper_ruled"].as_str().unwrap_or("assets/paper_ruled.png"));
    let mut doc=Renderer::new(&cfg,engine,output::Pages::new(&out,&paper,&cfg,progress)?);
    doc.compose(&lines)?;
    let (pdf,zip)=doc.pages.finish()?;
    let mut chars=Counts::new();
    for s in lines.iter().flatten(){
        for label in std::iter::once(string(s)).chain(array(&s["labels"]).iter().map(|l|string(&l["text"]))){
            for ch in label.chars().filter(|c|('\u{4e00}'..='\u{9fff}').contains(c)){inc(&mut chars,&ch.to_string());}
        }
    }
    let mut pitches=vec![];let mut skipped=0;
    for p in doc.rows.windows(2){if p[0].0==p[1].0{skipped+=p[1].1.saturating_sub(p[0].1+1);pitches.push(p[1].2-p[0].2);}}
    pitches.sort_by(f64::total_cmp);let n=pitches.len();
    let median=if n>0{(pitches[n/2]+pitches[(n-1)/2])*0.5}else{0.};
    let engine=&doc.engine;
    let report=json!({
        "source":input.strip_prefix(&root).unwrap_or(&input),"sha256":sha,"profile":profile["id"].as_str().unwrap_or("default"),
        "elapsed_s":start.elapsed().as_secs_f64(),"inference_cache":{"hits":engine.hits,"misses":engine.misses},
        "inference_backend":engine.backend(),"inference_seconds":engine.seconds,"renderer":"rust",
        "config":{"h_ref":36.,"pen_px":cfg.pen,"han_gap":cfg.gap,"jitter":cfg.j,"plot_style":cfg.style,"dot_period":cfg.dot,
            "paper":cfg.paper,"ink_color":cfg.ink,"ink_alpha":cfg.alpha,"seed":cfg.seed,"cal_base_scale":0.0345,"aa":4},
        "pages":doc.pages.files.len(),"questions":doc.questions,"paragraphs":lines.len(),"formulas":formulas,"diagrams":diagrams,"icons":icons,
        "rows":doc.rows.len(),"skipped_grid_rows":skipped,"avg_baseline_pitch_px":(pitches.iter().sum::<f64>()*100./n.max(1)as f64).round()/100.,
        "median_baseline_pitch_px":(median*100.).round()/100.,"page1_measured_stroke_w_px":doc.pages.sw,
        "han_total":chars.values().sum::<usize>(),"han_unique":chars.len(),"glyph_origins":engine.origins,
        "procedural_counts":doc.procs,"unseen_han_generated":engine.unseen,"total_instances":engine.origins.values().chain(doc.procs.values()).sum::<usize>()
    });
    fs::write(out.join("coverage.json"),serde_json::to_vec_pretty(&report)?)?;
    if progress{send(json!({"event":"done","pdf":pdf,"zip":zip,"pages":doc.pages.files,"coverage":report}));}else{send(report)}
    Ok(())
 }
}
fn main()->Result<()>{
 let args:Vec<_>=std::env::args().skip(1).collect();
 let mut session=Session::default();
 if args!=["--worker"]{return session.render(&args,false)}
 for line in io::stdin().lock().lines(){
    let line=line?;
    let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(||->Result<()>{
        let argv:Vec<String>=serde_json::from_str(&line)?;session.render(&argv,true)
    })).unwrap_or_else(|_|{session.current=None;Err(anyhow::anyhow!("渲染数据异常，请检查模型和排版内容"))});
    if let Err(e)=result{send(json!({"event":"error","message":format!("{e:#}")}));}
 }
 Ok(())
}
