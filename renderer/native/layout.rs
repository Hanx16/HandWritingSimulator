use super::*;
use glyph::{alias,han,Glyph};
use std::{rc::Rc,f64::consts::TAU};
use unicode_normalization::UnicodeNormalization;
use figure::Part;

#[derive(Clone)]
pub enum Kind{Glyph(Glyph),Proc(String,bool),Diagram(Rc<Part>),Icon(Value)}
#[derive(Clone)]
pub struct Item{pub kind:Kind,pub x:f64,pub y:f64,pub w:f64,pub h:f64,pub sx:f64,pub sy:f64}
pub type Row=Vec<Item>;
pub type Run=(f64,Row);
impl Item{
 pub fn new(kind:Kind,x:f64,y:f64,w:f64,h:f64)->Self{Self{kind,x,y,w,h,sx:1.,sy:1.}}
 pub fn transform(&mut self,x:f64,y:f64,sx:f64,sy:f64){
    self.x=x+self.x*sx;self.y=y+self.y*sy;self.w*=sx;self.h*=sy;self.sx*=sx;self.sy*=sy;
 }
}
pub fn procedural(c:&str)->bool{matches!(c,"|"|"∘"|"、"|";"|"rect"|"∥"|"..."|"⋅"|"¨")}
pub fn extent(row:&Row)->Rect{bounds(row.iter().flat_map(|p|[(p.x,p.y),(p.x+p.w,p.y+p.h)]))}
pub struct Renderer<'a>{
 pub cfg:&'a Config,pub engine:&'a mut Engine,pub pages:output::Pages,pub rng:Random,pub sketch:Random,pub placement:Random,
 pub procs:Counts,pub rows:Vec<(usize,usize,f64)>,pub questions:usize,dy:f64,line:usize,sky:Vec<f64>
}
fn tail(rows:&mut Vec<Row>){
 let n=rows.len();if n<2{return}
 let (prev,last)=(&rows[n-2],&rows[n-1]);
 if last.len()>3 ||prev.iter().chain(last).any(|b|matches!(b.kind,Kind::Icon(_))){return}
 let (left,_,right,_)=extent(prev);let (l,_,r,_)=extent(last);let shift=right+4.2-l;
 let factor=((W as f64-40.-left)/(r+shift-left)).min(1.);
 if factor<0.95{return}
 let last=rows.pop().unwrap();let prev=rows.last_mut().unwrap();
 for mut p in last{p.x+=shift;prev.push(p);}
 for p in prev{p.transform(left*(1.-factor),0.,factor,1.);}
}
struct Plan{row:usize,sky:Vec<f64>,entries:Vec<(usize,f64,f64)>}
fn plan(rows:&[&Row],mut row:usize,mut sky:Vec<f64>,compact:Option<f64>)->Option<Plan>{
 let mut entries=vec![];
 for &boxes in rows{
    let head=&boxes[0];let mut factor=1.;
    let mut bottom=extent(boxes).3;
    let baseline=if let Kind::Diagram(part)=&head.kind{
        let previous=sky.iter().copied().fold(0.,f64::max);
        let first=previous+30.;let full=first.max(182.+row as f64*91.64+head.y);
        let top=if let Some(f)=compact{
            factor=f.max(part.min_scale);(previous+24.).max(150.)
        }else if full+head.h<=H as f64-15.{full}
        else if first+head.h<=H as f64-15.{first}
        else{factor=(H as f64-48.-first)/head.h;if factor<part.min_scale{return None}first};
        if top+head.h*factor>H as f64-15.{return None}
        bottom=head.y+(bottom-head.y)*factor;top-head.y
    }else{
        let mut needed=15f64;
        for p in boxes.iter(){
            let l=(p.x.floor()-12.)as usize;let r=W.min((p.x+p.w+12.).ceil()as usize);
            if r>l{needed=needed.max(sky[l..r].iter().copied().fold(0.,f64::max)+7.-p.y);}
        }
        while row<=21 && needed>182.+row as f64*91.64+22.{row+=1;}
        let b=needed.max(182.+row as f64*91.64);if row>21||b+bottom>H as f64-15.{return None}b
    };
    entries.push((row,baseline,factor));
    let center=head.x+head.w*0.5;
    for p in boxes.iter(){
        let x=center+(p.x-center)*factor;
        let l=x.floor()as usize;let r=W.min((x+p.w*factor).ceil()as usize);
        if r>l{
            let b=baseline+head.y+(p.y+p.h-head.y)*factor;
            for v in &mut sky[l..r]{*v=v.max(b);}
        }
    }
    row=(row+1).max((((baseline+bottom-182.+38.)/91.64).floor()+1.)as usize);
 }
 Some(Plan{row,sky,entries})
}
impl<'a> Renderer<'a>{
 pub fn new(cfg:&'a Config,engine:&'a mut Engine,pages:output::Pages)->Self{
    Self{cfg,engine,pages,rng:Random::new(cfg.seed),sketch:Random::new(cfg.seed),placement:Random::new(cfg.seed),
        procs:Counts::new(),rows:vec![],questions:0,dy:0.,line:0,sky:vec![15.;W]}
 }
 pub fn text(&mut self,ch:char)->Result<Run>{
    let norm:String=std::iter::once(ch).nfkc().collect();
    if norm.trim().is_empty(){return Ok((10.,vec![]))}
    if norm=="。"&&!self.cfg.dot{return Ok((16.,vec![Item::new(Kind::Proc("∘".into(),false),2.,-10.,9.5,9.5)]))}
    let c=alias(&norm);
    if procedural(c){
        let (w,h,y,adv)=match c{"、"=>(8.5,9.,-10.5,15.),";"=>(8.,22.,-21.,14.),"|"=>(6.,35.,-34.,12.),_=>(9.,9.,-10.,15.)};
        return Ok((adv,vec![Item::new(Kind::Proc(c.into(),false),1.5,y,w,h)]))
    }
    let g=self.engine.get(c)?;
    let (w,h)=(g.w,g.h);
    let (scale,x,y,gap)=if han(c){
        self.dy=0.35*self.dy+0.65*(self.rng.u(-2.6,2.6)*self.cfg.j);
        (1.,0.,-0.52*36.+self.dy-h*0.5,self.cfg.gap+self.rng.u(-1.25,1.25)*self.cfg.j)
    }else{match c{
        "."=>{let s=(4.2/h.max(1.)).min(1.);(s,3.,-(h*s).max(2.2)-4.,11.)},
        ","=>{let s=(12./h.max(1.)).min(1.);(s,2.,-h*s-1.,9.)},
        ":"=>{let s=(20./h.max(1.)).min(1.);(s,4.5,-h*s-5.,13.)},
        "-"|"+"|"="=>{let minus=c=="-";let s=((if minus{18.}else{22.})/w.max(1.)).min(1.);(s,if minus{1.}else{1.5},-0.45*36.-h*s*0.5,if minus{4.5}else{6.})},
        "("|")"=>{let s=(34./h.max(1.)).clamp(0.75,1.15);(s,1.,-18.-h*s*0.5,4.)},
        _=>(1.,0.5,-h+if "gjpqy".contains(c){0.25*h}else{0.}-1.,3.5)
    }};
    let min=if c=="."{2.2}else{0.};
    let mut item=Item::new(Kind::Glyph(g),x,y,(w*scale).max(min),(h*scale).max(min));
    item.sx=scale;item.sy=scale;
    Ok((item.w+gap,vec![item]))
 }
 fn drift(&mut self,row:&mut Row){
    let l=extent(row).0;let j=self.cfg.j;let r=&mut self.rng;
    let start=r.u(-2.6,2.6)*j;let slope=r.u(-0.0042,0.0032)*j;
    let a=r.u(1.3,2.8)*j;let p=r.u(460.,820.);let phi=r.u(0.,TAU);
    let b=r.u(0.6,1.4)*j;let q=r.u(210.,350.);let psi=r.u(0.,TAU);
    for v in row{let x=v.x+v.w*0.5-l;v.y+=(start+slope*x+a*(TAU*x/p+phi).sin()+b*(TAU*x/q+psi).sin()).clamp(-5.5*j,5.5*j);}
 }
 fn place(&mut self,units:Vec<Vec<Row>>)->Result<()>{
    let rows:Vec<_>=units.iter().flatten().collect();
    if rows.is_empty(){return Ok(())}
    let mut result=plan(&rows,self.line,self.sky.clone(),None);
    if result.is_none()&&self.line<20&&matches!(rows.last().unwrap()[0].kind,Kind::Diagram(_)){
        for n in (12..=20).rev(){
            result=plan(&rows,self.line,self.sky.clone(),Some(n as f64/20.));if result.is_some(){break}
        }
        if result.is_none()&&units.len()>1{
            for u in units{self.place(vec![u])?;}return Ok(())
        }
    }
    if result.is_none()&&self.line>0{
        result=plan(&rows,0,vec![15.;W],None);
        if result.is_some(){self.pages.save()?;}
    }
    let Some(p)=result else{
        if units.len()>1{for u in units{self.place(vec![u])?;}}
        else if rows.len()>1{for r in units.into_iter().flatten(){self.place(vec![vec![r]])?;}}
        else{bail!("单行内容超出页面可用高度")}
        return Ok(())
    };
    self.line=p.row;self.sky=p.sky;
    for (mut items,(idx,base,f)) in units.into_iter().flatten().zip(p.entries){
        if f!=1.{
            let cx=items[0].x+items[0].w/2.;let top=items[0].y;
            for v in &mut items{v.transform(cx*(1.-f),top*(1.-f),f,f);}
        }
        for item in items{self.paint(item,base)?;}
        self.rows.push((self.pages.files.len()+1,idx,(base*10.).round_ties_even()/10.));
    }
    Ok(())
 }
 fn paragraph(&mut self,line:&[Value],question:bool)->Result<Vec<Row>>{
    let mut x=if question{self.rng.u(42.,56.)}else{self.rng.u(116.,134.)};
    let mut rows=vec![];let mut row=Row::new();let mut join=false;let mut last_han=false;
    let finish=|row:&mut Row,rows:&mut Vec<Row>|if !row.is_empty(){rows.push(std::mem::take(row))};
    for (idx,span) in line.iter().enumerate(){
        if let Some(text)=span.as_str(){
            if idx>0&&!row.is_empty()&&text.chars().next().is_some_and(|c|!"。，,:;；、）) ".contains(c)){x+=5.;}
            for ch in text.chars(){
                let (width,mut items)=self.text(ch)?;
                if x+width>1604. && (items.is_empty()||!"。,:;），、；".contains(ch)||x+width>=1643.){
                    finish(&mut row,&mut rows);join=true;x=self.rng.u(116.,134.);
                }
                for v in &mut items{v.x+=x;}
                row.extend(items);x+=width;last_han=('一'..='鿿').contains(&ch);
            }
        }else if span.get("icon").is_some(){
            join=false;
            if x+48.>1604.{finish(&mut row,&mut rows);x=self.rng.u(116.,134.);}
            row.push(Item::new(Kind::Icon(span.clone()),x+4.,-38.,40.,40.));x+=48.;last_han=false;
        }else{
            if idx>0&&!row.is_empty()&&last_han{x+=6.;}
            let runs=self.formula(span)?;let single=runs.len()==1;
            for (i,(mut width,mut items)) in runs.into_iter().enumerate(){
                if i==0&&!row.is_empty()&&x+width>1604.&&x<380.{
                    let f=(1602.-x)/width;
                    if f>0.88{for v in &mut items{v.transform(0.,0.,f,1.);}width*=f;}
                }
                if (x+width>1604.||i>0)&&!row.is_empty(){
                    let paren=if matches!(&row.last().unwrap().kind,Kind::Glyph(g) if g.c=="("){row.pop()}else{None};
                    join=single;finish(&mut row,&mut rows);x=self.rng.u(116.,134.);
                    if let Some(mut p)=paren{p.x=x+1.;x+=p.w+4.;row.push(p);}
                }
                for v in &mut items{v.x+=x;}
                row.extend(items);x+=width;last_han=false;
            }
        }
    }
    if !row.is_empty(){rows.push(row);if join{tail(&mut rows);}}
    for r in &mut rows{self.drift(r)}
    Ok(rows)
 }
 pub fn compose(&mut self,lines:&[Vec<Value>])->Result<()>{
    let mut pending=vec![];let mut figures=vec![];let mut group=None;
    let diagram=|s:&Value|s.get("diagram").is_some();
    for (i,line) in lines.iter().enumerate(){
        if line.is_empty(){continue}
        if diagram(&line[0]){
            pending.push(self.figure(&line[0])?);figures.push(std::mem::take(&mut pending));continue
        }
        let caption=lines.get(i+1).and_then(|l|l.first()).is_some_and(diagram);
        let s=string(&line[0]);let title=s.trim();
        let key=title.strip_prefix('图').filter(|_|caption).map(|t|{
            t.trim_start().split(|c:char|!c.is_ascii_digit()&&c!='-'&&c!='.').next().unwrap_or("").trim_end_matches(['.','-'])
        });
        if !figures.is_empty()&&(key.is_none()||key!=group){self.place(std::mem::take(&mut figures))?;}
        group=key;
        let q=|s:&str,strict:bool|s.split_once('-').is_some_and(|(a,b)|!a.is_empty()&&a.chars().all(|v|v.is_ascii_digit())&&b.starts_with(|c:char|c.is_ascii_digit())&&(!strict||b.chars().all(|v|v.is_ascii_digit())));
        let question=q(s,false);self.questions+=question as usize;
        let mut rows=self.paragraph(line,question)?;
        if caption&&key.is_none()&&rows.len()>1{
            for r in rows.drain(..rows.len()-1){pending.push(r);self.place(vec![std::mem::take(&mut pending)])?;}
        }
        if caption||(line.len()==1&&q(title,true)){pending.extend(rows);continue}
        for row in rows{pending.push(row);self.place(vec![std::mem::take(&mut pending)])?;}
    }
    if !figures.is_empty(){self.place(figures)?;}
    if !pending.is_empty(){self.place(vec![pending])?;}
    self.pages.save()
 }
}
