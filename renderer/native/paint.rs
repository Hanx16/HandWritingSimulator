use super::*;
use layout::{Item,Kind};
use std::f64::consts::{PI,TAU};
use sketch::Stroke;

fn pen(base:f64,h:f64)->f64{base*(h.min(26.)/24.).powf(0.22).clamp(0.82,1.)}
impl Renderer<'_>{
 pub fn paint(&mut self,item:Item,baseline:f64)->Result<()>{
    let Item{kind,x,y,w,h,sx,sy}=item;let y=baseline+y;
    ensure!(x>4.&&x+w<W as f64-4.&&y>5.&&y+h<H as f64-4.,"内容超出纸张边界 ({x}, {y}, {w}, {h})");
    let (cx,cy)=(x+w*0.5,y+h*0.5);
    let base=self.cfg.pen;let j=self.cfg.j;
    match kind{
        Kind::Icon(mut icon)=>{
            inc(&mut self.procs,"icon");icon["diagram"]=json!("svg");icon["width"]=json!(40);
            let mut f:sketch::Figure=serde_json::from_value(icon)?;
            sketch::apply(&mut f,&mut self.sketch,j*0.4,"classic");
            self.paths(&f.paths,(x,y),sx,(0.,0.),"icon");
        }
        Kind::Diagram(d)=>{
            if d.order==0{inc(&mut self.procs,&d.name);}
            self.paths(&d.paths,(x,y),sx,d.origin,&d.name);
        }
        Kind::Glyph(g)=>{
            if let Some(img)=g.bitmap{self.pages.mask.paste(&img,x,y,w,h)}
            else{
                for st in g.strokes{
                    let pts:Vec<_>=st.into_iter().map(|(u,v)|(u*sx+cx,v*sy+cy)).collect();
                    self.pages.mask.stroke(&pts,pen(base,h));
                }
            }
        }
        Kind::Proc(c,vinc)=>{
            inc(&mut self.procs,&c);
            let mask=&mut self.pages.mask;let r=&mut self.rng;
            let p=pen(base,h.max(14.));
            match c.as_str(){
                "rect"=>{
                    let adj=(w/50.).clamp(0.25,1.);
                    let l=if vinc{2.5}else{r.u(-0.8,3.)*adj*j};
                    let ww=(w+l+r.u(-0.8,3.5)*adj*j).max(6.);
                    let s=(ww/95.).clamp(0.28,1.)*j;
                    let tilt=(r.u(-0.025,0.015)*ww*j).clamp(-3.6,2.8);
                    let bow=r.u(-2.2,2.2)*s;let wave=r.u(-1.05,1.05)*s;let end=r.u(-0.7,0.7)*s;
                    let path=std::array::from_fn::<_,17,_>(|i|{let t=i as f64/16.;
                        (x-l+t*ww,cy+(t-0.5)*tilt+bow*(t*PI).sin()+wave*(t*TAU).sin()+end*(t*t*t-0.5*t))});
                    mask.stroke(&path,base*if vinc{0.82}else{0.88});
                }
                "|"=>{let lean=r.u(-1.8,0.8)*(h/32.).min(1.)*j;let bow=r.u(-1.3,1.3)*(h/32.).min(1.)*j;let dy=r.u(-0.8,0.8)*j;
                    let path=std::array::from_fn::<_,9,_>(|i|{let t=i as f64/8.;(cx+(0.5-t)*lean+bow*(t*PI).sin(),y+t*h+dy)});
                    mask.stroke(&path,p);
                }
                "∘"=>{let path=std::array::from_fn::<_,24,_>(|i|{let t=(TAU+0.25)*i as f64/23.;(cx+(w*0.46).max(3.5)*t.cos(),cy+(h*0.46).max(3.5)*t.sin())});mask.stroke(&path,p*0.92);}
                "⋅"=>mask.stroke(&[(cx,cy),(cx+0.3,cy+0.3)],base*0.95),
                "¨"=>for dx in [-1.,1.]{let px=cx+dx*(w*0.28).max(2.2);mask.stroke(&[(px,cy),(px+0.3,cy+0.3)],base*0.9);},
                "..."=>for f in [0.16,0.5,0.84]{let u=x+f*w;let v=y+h*0.72+r.u(-0.5,0.5);mask.stroke(&[(u,v),(u+0.3,v+0.3)],base*0.9);},
                "∥"=>for dx in [-w*0.28,w*0.28]{mask.stroke(&[(cx+dx+1.2,y),(cx+dx-1.2,y+h)],p);},
                "、"=>mask.stroke(&[(cx-0.42*w,cy-0.35*h),(cx+0.42*w,cy+0.35*h)],p),
                ";"=>{mask.stroke(&[(cx+0.1*w,cy-0.45*h),(cx+0.12*w,cy-0.40*h)],p);mask.stroke(&[(cx+0.1*w,cy+0.10*h),(cx+0.05*w,cy+0.35*h),(cx-0.25*w,cy+0.50*h)],p);}
                _=>bail!("未知符号 {c}")
            }
        }
    }
    Ok(())
 }
 fn paths(&mut self,paths:&[Stroke],(x,y):Point,scale:f64,origin:Point,name:&str){
    let pen=self.cfg.pen*if name=="icon"{0.88}else{0.95};let mask=&mut self.pages.mask;
    for path in paths{
        let pts:Vec<_>=path.points.iter().map(|(u,v)|(x+(u-origin.0)*scale,y+(v-origin.1)*scale)).collect();
        if path.fill||path.hollow{mask.polygon(&pts,path.hollow);if name=="circuit"{continue}}
        let mut width=pen*path.pressure;if path.hollow{width=width.min(4.*scale);}
        if self.cfg.j==0.||pts.len()<5{mask.stroke(&pts,width);continue}
        let (mut start,mut d,mut last)=(0,0.,0.);
        for i in 1..pts.len(){d+=sketch::dist(pts[i-1],pts[i]);if d-last>=9.||i+1==pts.len(){
            let pressure=1.+0.14*self.cfg.j*(path.phase+d/25.).sin();
            mask.stroke(&pts[start..=i],width*pressure);start=i;last=d;
        }}
    }
 }
}
