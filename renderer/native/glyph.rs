use super::*;
use font::Fonts;
use model::{Model,Sample,sample};
use rng::{Random,Latent};
use raster::Bitmap;
use std::{collections::VecDeque,rc::Rc};
use std::f64::consts::PI;

pub fn han(c:&str)->bool{c.len()==3 && ("一"..="鿿").contains(&c)}
pub fn alias(s:&str)->&str{match s{
 "⟹"=>"⇒","−"|"¯"|"\u{304}"|" \u{304}"=>"-","∣"=>"|","。"=>".","˙"|"\u{307}"|" \u{307}"=>"⋅","\u{308}"|" \u{308}"=>"¨",_=>s
}}
#[derive(Clone)]
pub struct Glyph{pub c:String,pub w:f64,pub h:f64,pub strokes:Vec<Vec<Point>>,pub bitmap:Option<Rc<Bitmap>>}

fn center(c:&str,mut strokes:Vec<Vec<Point>>,scale:f64)->Glyph{
 let (l,t,r,b)=bounds(strokes.iter().flatten().copied());
 for (x,y) in strokes.iter_mut().flatten(){*x=(*x-(l+r)/2.)*scale;*y=(*y-(t+b)/2.)*scale;}
 Glyph{c:c.into(),w:((r-l)*scale).max(0.5),h:((b-t)*scale).max(0.5),strokes,bitmap:None}
}
fn vary(g:&Glyph,rng:&mut Random)->Glyph{
 let sx=rng.u(0.965,1.035);let sy=rng.u(0.965,1.035);let slant=rng.u(-0.028,0.028);
 let (sin,cos)=rng.u(-0.022,0.022).sin_cos();
 let mut strokes=g.strokes.clone();
 for path in &mut strokes{
    let n=path.len();
    let (bx,by)=if n>=3{(rng.u(-0.65,0.65),rng.u(-0.65,0.65))}else{(0.,0.)};
    for (i,p) in path.iter_mut().enumerate(){
        let a=(PI*i as f64/(n-1).max(1)as f64).sin();
        let y=(p.1+by*a)*sy;let x=(p.0+bx*a)*sx+(p.1+by*a)*slant*sy;
        *p=(x*cos-y*sin,x*sin+y*cos);
    }
 }
 center(&g.c,strokes,1.)
}
fn decode(c:&str,xy:&[f32],up:&[f32])->Glyph{
 let mut paths=vec![];let mut path=vec![];
 for (i,&pen) in up.iter().enumerate(){
    let (x,y)=(xy[2*i],xy[2*i+1]);
    path.push(((x*36.)as f64,(y*36.)as f64));
    if pen>=0.5 || i+1==up.len() || {
        let (dx,dy)=(xy[2*i+2]-x,xy[2*i+3]-y);(dx*dx+dy*dy).sqrt()>0.22
    }{paths.push(std::mem::take(&mut path));}
 }
 let (l,t,r,b)=bounds(paths.iter().flatten().copied());
 for (x,y) in paths.iter_mut().flatten(){
    *x-=((l as f32+r as f32)*0.5)as f64;*y-=((t as f32+b as f32)*0.5)as f64;
 }
 Glyph{c:c.into(),strokes:paths,w:((r as f32-l as f32)as f64).max(0.5),h:((b as f32-t as f32)as f64).max(0.5),bitmap:None}
}
fn median(v:&mut [f64])->f64{
 v.sort_by(f64::total_cmp);(v[v.len()/2]+v[(v.len()-1)/2])*0.5
}
fn records(path:&Path)->Result<Vec<Value>>{
 if !path.is_file(){return Ok(vec![])}
 fs::read_to_string(path)?.lines().filter(|s|!s.trim().is_empty()).map(|s|Ok(serde_json::from_str(s)?)).collect()
}
fn strokes(v:&Value,key:&str)->Vec<Vec<Point>>{
 array(&v["strokes"]).iter().map(|s|array(&s[key]).iter().map(|p|(num(&p[0]),num(&p[1]))).collect::<Vec<_>>()).filter(|s|!s.is_empty()).collect()
}
type Batch=Rc<Vec<Glyph>>;
struct Prediction{ch:String,z:Vec<f32>,data:Batch}
pub struct Engine{
    fonts:Fonts, a:Option<Model>,b:Option<Model>,prior:Option<(PathBuf,PathBuf)>,
    refs:HashMap<String,Vec<(usize,Sample)>>,round:HashMap<String,Glyph>,
    legacy:HashMap<String,Vec<Glyph>>, medians:HashMap<String,Vec<Vec<Point>>>,
    cache:VecDeque<Prediction>,bank:HashMap<String,Batch>,last:HashMap<String,usize>,
    rng:Random,latent:Latent,jitter:f64,
    pub origins:Counts,pub unseen:Counts,pub hits:usize,pub misses:usize,pub seconds:f64
}
impl Engine{
 pub fn new(root:&Path,profile:&Value)->Result<Self>{
    let mut e=Self{fonts:Fonts::new()?,a:None,b:None,prior:None,refs:HashMap::new(),round:HashMap::new(),legacy:HashMap::new(),medians:HashMap::new(),cache:VecDeque::new(),bank:HashMap::new(),last:HashMap::new(),rng:Random::new(0),latent:Latent::new(0),jitter:0.,origins:Counts::new(),unseen:Counts::new(),hits:0,misses:0,seconds:0.};
    if profile["engine_mode"]=="kaiti"{return Ok(e)}
    let asset=|name:&str|root.join(profile["assets"][name].as_str().unwrap_or(""));
    let a=asset("split_a_npz");let meta=asset("split_a_meta");
    if a.is_file()&&meta.is_file(){e.a=Some(Model::load(&a,Some(&meta))?);}
    let b=asset("split_b_npz");let mut prior=asset("mmah_graphics");
    if prior==root{prior=root.join("experiments/priors/makemeahanzi/graphics.txt");}
    if b.is_file()&&prior.is_file(){e.prior=Some((b,prior));}
    let mut heights=vec![];let mut all=vec![];let mut refs=vec![];
    for v in records(&asset("round1_jsonl"))?{
        let paths=strokes(&v,"points");if paths.is_empty(){continue}
        let (_,t,_,b)=bounds(paths.iter().flatten().copied());all.push(b-t);
        if v["mode"]=="han"||v["mode"]=="freq"{heights.push(b-t);}
        let label=string(&v["label"]);
        if label.chars().count()==1{refs.push((label.to_owned(),paths));}
    }
    if heights.is_empty(){heights=all}
    if !heights.is_empty(){
        let scale=36./median(&mut heights).max(1.);
        for (label,paths) in refs{
            let c=alias(&label);
            if let Some(model)=&e.a{
                if let Some(&id)=model.labels.get(&label){e.refs.entry(c.into()).or_default().push((id,sample(&paths,33.,model.len)));}
            }
            e.round.entry(c.into()).or_insert_with(||center(c,paths,scale));
        }
    }
    let legacy=records(&asset("legacy_jsonl"))?;
    let mut sizes=HashMap::<String,Vec<f64>>::new();
    for v in &legacy{if han(string(&v["char"])){
        sizes.entry(v["source"].to_string()).or_default().push(num(&v["bbox"][3])-num(&v["bbox"][1]));
    }}
    let scales:HashMap<_,_>=sizes.into_iter().map(|(k,mut v)|(k,36./median(&mut v).max(1e-6))).collect();
    for v in legacy{
        if let Some(&s)=scales.get(&v["source"].to_string()){
            let c=alias(string(&v["char"]));let paths=strokes(&v,"xy");
            if !paths.is_empty(){e.legacy.entry(c.into()).or_default().push(center(c,paths,s));}
        }
    }
    Ok(e)
 }
 pub fn reset(&mut self,seed:u64,j:f64){
    self.rng=Random::new(seed);self.latent=Latent::new(seed);self.jitter=j;
    self.bank.clear();self.last.clear();self.origins.clear();self.unseen.clear();
    self.hits=0;self.misses=0;self.seconds=0.;
 }
 pub fn backend(&self)->Value{
    let mut out=json!({});if self.a.is_some(){out["split_a"]=json!("rust");}if self.b.is_some(){out["split_b"]=json!("rust");}out
 }
 fn predict(&mut self,c:&str,prior:bool)->Batch{
    let batch=if prior{1}else{16};
    let z=self.latent.draw(batch,if prior{0.75}else{0.90});
    if let Some(i)=self.cache.iter().position(|item|item.ch==c && item.z==z){
        self.hits+=1;let item=self.cache.remove(i).unwrap();let data=item.data.clone();self.cache.push_back(item);return data;
    }
    self.misses+=1;
    let model=if prior{self.b.as_ref()}else{self.a.as_ref()}.unwrap();
    let input;
    let refs=if prior{input=vec![(0,sample(&self.medians[c],760.,model.len))];&input}else{&self.refs[c]};
    let start=Instant::now();
    let (xy,up)=model.predict(refs,&z);
    self.seconds+=start.elapsed().as_secs_f64();
    let data:Batch=Rc::new(xy.chunks_exact(2*model.len).zip(up.chunks_exact(model.len)).map(|(p,v)|decode(c,p,v)).collect());
    self.cache.push_back(Prediction{ch:c.into(),z,data:data.clone()});if self.cache.len()>1024{self.cache.pop_front();}
    data
 }
 fn choose(&mut self,c:&str,n:usize)->usize{
    let mut i=self.rng.index(n);if n>1 && self.last.get(c)==Some(&i){i=(i+1)%n}
    self.last.insert(c.into(),i);i
 }
 pub fn get(&mut self,c:&str)->Result<Glyph>{
    let c=alias(c);
    if self.refs.contains_key(c){
        if !self.bank.contains_key(c){let data=self.predict(c,false);self.bank.insert(c.into(),data);}
        let i=self.choose(c,16);let g=&self.bank[c][i];inc(&mut self.origins,"cvae_a");
        return Ok(if han(c)||self.rng.random()<0.65{vary(g,&mut self.rng)}else{g.clone()})
    }
    if let Some(g)=self.round.get(c){inc(&mut self.origins,"round1_varied");return Ok(vary(g,&mut self.rng))}
    if let Some(n)=self.legacy.get(c).map(Vec::len){
        let i=self.choose(c,n);let g=&self.legacy[c][i];inc(&mut self.origins,"legacy");
        return Ok(if han(c){vary(g,&mut self.rng)}else{g.clone()})
    }
    if han(c){
        if let Some((model,path))=&self.prior{
            if self.b.is_none(){
                #[derive(serde::Deserialize)]struct Entry{character:String,medians:Vec<Vec<Point>>}
                let mut medians=HashMap::new();
                for line in fs::read_to_string(path)?.lines().filter(|l|!l.trim().is_empty()){
                    let mut entry:Entry=serde_json::from_str(line)?;
                    entry.medians.retain(|v|!v.is_empty());
                    for p in entry.medians.iter_mut().flatten(){p.1=900.-p.1;}
                    if !entry.medians.is_empty(){medians.insert(entry.character,entry.medians);}
                }
                self.b=Some(Model::load(model,None)?);self.medians=medians;
            }
            if self.medians.contains_key(c){
                inc(&mut self.origins,"cvae_b_unseen");inc(&mut self.unseen,c);
                return Ok(self.predict(c,true)[0].clone())
            }
        }
    }
    inc(&mut self.origins,"kaiti_builtin");Ok(self.fonts.glyph(c,self.jitter,&mut self.rng))
 }
}
