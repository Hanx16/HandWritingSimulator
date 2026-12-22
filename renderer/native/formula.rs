use super::*;
use layout::{procedural,Item,Kind,Run};
use glyph::alias;

#[derive(Clone,serde::Deserialize)]
struct Symbol{
 #[serde(rename="char")] c:String,x:f64,y:f64,w:f64,h:f64,#[serde(skip)] vinc:bool
}
impl Symbol{
 fn mid(&self)->f64{self.x+self.w*0.5}
 fn base(&self)->Option<&'static str>{
    ["⎧⎨⎩⎪","⎫⎬⎭","⎛⎜⎝","⎞⎟⎠","⎡⎢⎣","⎤⎥⎦"].iter().position(|s|s.contains(&self.c)).map(|i|["{","}","(",")","[","]"][i])
 }
 fn extension(&self)->bool{"⎪⎜⎟⎢⎥".contains(&self.c)}
}
fn merge(glyphs:Vec<Symbol>)->Vec<Symbol>{
 let (mut pieces,mut out):(Vec<_>,Vec<_>)=glyphs.into_iter().partition(|g|g.base().is_some());
 if pieces.is_empty(){return out}
 pieces.sort_by(|a,b|a.mid().total_cmp(&b.mid()).then(a.y.total_cmp(&b.y)));
 let mut groups:Vec<Vec<Symbol>>=vec![];
 for p in pieces{
    let group=groups.iter_mut().find(|cl|{
        let x=cl.iter().map(Symbol::mid).sum::<f64>()/cl.len()as f64;
        (p.mid()-x).abs()<420.&&(p.extension()||cl.iter().all(Symbol::extension)||cl.iter().any(|q|!q.extension()&&q.base()==p.base()))
    });
    if let Some(cl)=group{cl.push(p);}else{groups.push(vec![p]);}
 }
 for cl in groups{
    let base=cl.iter().find(|p|!p.extension()).unwrap_or(&cl[0]).base().unwrap();
    let (x,y,r,b)=bounds(cl.iter().flat_map(|g|[(g.x,g.y),(g.x+g.w,g.y+g.h)]));
    out.push(Symbol{c:base.into(),x,y,w:r-x,h:b-y,vinc:false});
 }
 out.sort_by(|a,b|a.x.total_cmp(&b.x));out
}
fn calibrate(gs:&mut [Symbol]){
 for i in 0..gs.len(){
    if gs[i].c=="rect"{
        gs[i].vinc=gs.iter().any(|g|g.c=="√"&&(gs[i].x-(g.x+g.w)).abs()<180.&&(gs[i].y-g.y).abs()<160.);
    }
 }
 for (name,threshold,f) in [("∑",1050.,0.76),("∫",1500.,0.68)]{
    for i in 0..gs.len(){
        let old=gs[i].clone();if old.c!=name||old.h<=threshold{continue}
        let cy=(old.y+old.y+old.h)/2.;let h=old.h*f;let y=cy-h/2.;
        gs[i].y=y;gs[i].h=h;
        for (j,g) in gs.iter_mut().enumerate(){
            if i==j{continue}
            let mx=g.mid();
            if name=="∑"{
                if mx<old.x-260.||mx>old.x+old.w+260.{continue}
                if g.y+g.h<=old.y+80.{g.y+=y-old.y+120.;}
                else if g.y>=old.y+old.h-80.{g.y+=y+h-(old.y+old.h)-160.;}
            }else if mx>=old.x+old.w*0.4&&mx<=old.x+old.w+1600.&&(g.y+g.h< -650.||g.y>350.){
                g.y=cy+(g.y+g.h/2.-cy)*0.72-g.h/2.;
            }
        }
    }
 }
 for i in 0..gs.len(){
    let bar=gs[i].clone();if bar.c!="rect"||bar.vinc{continue}
    let mut groups=[vec![],vec![]];let mut gaps=[f64::INFINITY;2];
    for (k,g) in gs.iter().enumerate(){
        if g.c=="rect"||g.mid()<bar.x-80.||g.mid()>bar.x+bar.w+80.{continue}
        let (side,gap)=if g.y+g.h<=bar.y+40.{(0,bar.y-(g.y+g.h))}
            else if g.y>=bar.y+bar.h-40.{(1,g.y-(bar.y+bar.h))}else{continue};
        groups[side].push(k);gaps[side]=gaps[side].min(gap);
    }
    for k in 0..2{if gaps[k]>160.{for &idx in &groups[k]{gs[idx].y+=(gaps[k]-135.).min(160.)*if k==0{1.}else{-1.};}}}
 }
}
fn split(gs:&[Symbol],left:f64,right:f64)->f64{
 let mut best=None;
 for g in gs{
    let x=g.x;
    let priority=match g.c.as_str(){"⟹"=>2,","=>1,"="=>0,_=>continue};
    if x-left<=9000.||x-left>=35000.{continue}
    if if g.c==","{g.y.abs()>300.}else{(g.y+g.h*0.5+250.).abs()>40.}{continue}
    if gs.iter().any(|a|a.x<x&&x<a.x+a.w){continue}
    let candidate=(priority,(x-left).min(right-x),if g.c==","{x+g.w}else{x});
    if best.is_none_or(|v|candidate>v){best=Some(candidate)}
 }
 best.map_or(right+1.,|(_,_,v)|v)
}
impl Renderer<'_>{
 pub fn formula(&mut self,obj:&Value)->Result<Vec<Run>>{
    let mut gs:Vec<Symbol>=serde_json::from_value(obj["glyphs"].clone())?;
    gs.retain(|g|!g.c.trim().is_empty()&&g.c!="\u{2061}");
    gs=merge(gs);calibrate(&mut gs);
    let tex=string(&obj["tex"]);let breaks=tex.matches(r"\\").count();
    let multi=breaks>0||["cases","aligned","array","matrix","pmatrix","bmatrix"].iter().any(|n|tex.contains(&format!("\\begin{{{n}}}")));
    let mut runs=vec![];
    while !gs.is_empty(){
        let (left,_,right,_)=bounds(gs.iter().flat_map(|g|[(g.x,0.),(g.x+g.w,0.)]));
        let stop=if !multi&&right-left>39500.{split(&gs,left,right)}else{right+1.};
        let (part,rest):(Vec<_>,Vec<_>)=gs.into_iter().partition(|g|g.x<stop);
        ensure!(!part.is_empty(),"公式布局异常");gs=rest;
        let (_,top,right,bottom)=bounds(part.iter().flat_map(|p|[(p.x,p.y),(p.x+p.w,p.y+p.h)]));
        let length=right-left;let mut sx=0.0345f64.min(1380./length.max(1.));
        let sy=sx.min(86.*if multi{(breaks+1).max(2)as f64}else{1.}/(bottom-top).max(1.));
        if multi{sx=sx.min(sy*1.08);}
        let mut row=vec![];
        for p in part{
            let c=alias(&p.c);let (x,y,w,h)=((p.x-left)*sx,p.y*sy,p.w*sx,p.h*sy);
            if procedural(c){row.push(Item::new(Kind::Proc(c.into(),p.vinc),x,y,w,h));continue}
            let gl=self.engine.get(c)?;let (gw,gh)=(gl.w.max(1.),gl.h.max(1.));
            let both=|s|(s,s);
            let (a,b)=match c{
                "-"|"="=>{let s=w/gw;let cap=(h*2.2).max(10.);both(if gl.h*s>cap{cap/gh}else{s})},
                "("|")"|"["|"]"|"{"|"}"|"|"=>{
                    let b=h/gh;let cap=if matches!(c,"{"|"}"){(w*1.25).max(24.)}else{(w*1.15).max(15.)};
                    (if h>42.{(gl.w*b).min(cap)/gw}else{b},b)
                },
                ","|"."=>both(h.max(if c=="."{4.}else{9.})/gh),
                "√"=>((h/gh).min(w*1.15/gw),h/gh),
                _=>{let s=if h<13.{h.max((h*1.14).min(12.5))}else{h}/gh;both(if gl.w*s>w*1.05{w*1.05/gw}else{s})}
            };
            let j=if h<16.{0.5}else{1.}*self.cfg.j;
            let (dw,dh)=(gl.w*a,gl.h*b);
            row.push(Item{kind:Kind::Glyph(gl),x:x+(w-dw)/2.+self.rng.u(-0.85,0.85)*j,y:y+(h-dh)/2.+self.rng.u(-1.95,1.95)*j,w:dw,h:dh,sx:a,sy:b});
        }
        runs.push((length*sx+10.,row));
    }
    Ok(runs)
 }
}
