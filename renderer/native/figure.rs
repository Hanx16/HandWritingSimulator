use super::*;
use layout::{Row,Run,Item,Kind,extent};
use sketch::{Figure,Label,Stroke};
use std::rc::Rc;
pub struct Part{pub name:String,pub paths:Vec<Stroke>,pub order:usize,pub min_scale:f64,pub origin:Point}

impl Renderer<'_>{
 fn label(&mut self,label:&Label)->Result<Run>{
    let mut row=vec![];let mut advance=0.;
    let runs=if !label.formula.is_null(){self.formula(&label.formula)?}
        else{label.text.chars().map(|ch|self.text(ch)).collect::<Result<Vec<_>>>()?};
    for (width,mut boxes) in runs{
        for v in &mut boxes{v.x+=advance;}
        row.append(&mut boxes);advance+=width;
    }
    Ok((advance,row))
 }
 pub fn figure(&mut self,obj:&Value)->Result<Row>{
    let mut f:Figure=serde_json::from_value(obj.clone())?;
    let name=f.diagram.clone();let j=self.cfg.j;
    let block=name=="block";
    if block||(name=="svg"&&j!=0.&&f.paths.iter().any(|p|p.rect.is_some())){
        for label in &mut f.labels{
            let run=self.label(label)?;
            if block&&label.tex.contains("frac"){label.size=46.;}
            if !run.1.is_empty(){let (l,t,r,b)=extent(&run.1);label.ink_width=(r-l)*label.size/(b-t).max(1.);}
            label.run=Some(run);
        }
        if block{blocks::arrange(&mut f)?;}
    }
    sketch::apply(&mut f,&mut self.sketch,j,&self.cfg.style);
    let (mut left,mut top,mut right,mut bottom)=bounds(f.paths.iter().flat_map(|s|s.points.iter().copied()));
    ensure!(left.is_finite(),"图表缺少有效路径");
    let mut items=HashMap::<usize,Row>::new();
    let mut taken:Vec<Rect>=vec![];
    if name=="plot"||name=="circuit"{for path in &f.paths{for p in path.points.windows(2){taken.push(bounds(p.iter().copied()));}}}
    f.labels.sort_by_key(|l|if l.crowded{2}else{l.order.unwrap_or(l.alternate.is_some()as usize)});
    for label in &mut f.labels{
        let (advance,run)=if let Some(run)=label.run.take(){run}else{self.label(label)?};
        if run.is_empty(){continue}
        let (l,lo,r,hi)=extent(&run);
        let scale=label.size/(hi-lo).max(if label.baseline{36.}else{1.});
        let mut options=vec![(label.x,label.y,label.anchor.as_str())];
        if let Some((x,y,a))=&label.alternate{options.push((*x,*y,a.as_str()));}
        if label.crowded{for (x,y,a) in options.clone(){options.push((x,y-52.,a));}}
        else if name=="plot"&&label.alternate.is_some(){
            for d in [13.,-13.,22.,-22.]{for i in 0..2{let (x,y,a)=options[i];options.push(if label.anchor=="middle"{(x+d,y,a)}else{(x,y+d,a)});}}
        }
        if name=="circuit"{for (x,y,a) in options.clone(){for d in [-15.,15.,-30.,30.]{options.push(if a=="middle"{(x+d,y,a)}else{(x,y+d,a)});}}}
        let mut best=None;
        for (x,y,a) in options{
            let anchor=match a{"middle"=>0.5,"end"=>1.,_=>0.};
            let dx=if label.block{x-(l+r)*scale*0.5}else{x-anchor*advance*scale};
            let dy=if label.baseline{y}else{y-(lo+hi)*scale*0.5};
            let rect=(dx,dy+lo*scale,dx+advance*scale,dy+hi*scale);
            let overlap=taken.iter().map(|&(l,t,r,b)|(rect.2.min(r+5.)-rect.0.max(l-5.)).max(0.)*(rect.3.min(b+5.)-rect.1.max(t-5.)).max(0.)).sum::<f64>();
            if best.is_none_or(|(s,_,_,_)|overlap<s){best=Some((overlap,dx,dy,rect));}
            if overlap==0.{break}
        }
        let (_,dx,dy,rect)=best.unwrap();taken.push(rect);
        for mut v in run{
            v.transform(dx,dy,scale,scale);left=left.min(v.x);top=top.min(v.y);right=right.max(v.x+v.w);bottom=bottom.max(v.y+v.h);
            items.entry(label.order.unwrap_or(0)).or_default().push(v);
        }
    }
    let (w,h)=((right-left).max(1.),(bottom-top).max(1.));
    let readable=18./f.labels.iter().map(|l|l.size).fold(f64::INFINITY,f64::min).max(1.);
    let target=match name.as_str(){"svg"=>600.,"plot"=>w.min(640.),"block"=>w.min(800.),_=>0.84*w};
    let ratio=f.width.filter(|v|*v>0.).map_or((target/w).min(680./h).max(readable.min(1.)),|v|v/w).min(1400./w).min(1080./h);
    let min_scale=(readable/ratio).clamp(0.6,1.);
    let room=W as f64-w*ratio;let (mut x,mut y)=(room/2.,-32.);
    if j>0.{x+=j.min(1.)*(room-220.)*(self.placement.u(0.12,0.44)-0.5);y+=self.placement.u(-9.,9.)*j.min(1.);}
    let mut groups=std::collections::BTreeMap::<usize,Vec<Stroke>>::new();
    for p in f.paths{groups.entry(p.order).or_default().push(p);}
    let mut row=vec![];
    for (order,paths) in groups{
        let part=Part{name:name.clone(),order,paths,min_scale,origin:(left,top)};
        row.push(Item{kind:Kind::Diagram(Rc::new(part)),x,y,w:w*ratio,h:h*ratio,sx:ratio,sy:ratio});
        for mut v in items.remove(&order).unwrap_or_default(){
            v.x-=left;v.y-=top;v.transform(x,y,ratio,ratio);row.push(v);
        }
    }
    Ok(row)
 }
}
