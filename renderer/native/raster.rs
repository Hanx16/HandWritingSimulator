//! Four-times coverage masks, Pillow-compatible Lanczos and bicubic sampling.
use super::*;
use rayon::prelude::*;
use std::f64::consts::PI;

#[repr(C)]
struct Mask{w:i32,h:i32,data:*mut u8}
extern "C"{
 fn mask_line(m:&mut Mask,x:i32,y:i32,u:i32,v:i32,width:i32);
 fn mask_disc(m:&mut Mask,x:i32,y:i32,d:i32,start:f32,end:f32);
 fn mask_polygon(m:&mut Mask,n:i32,points:*const [i32;2],ink:u8);
}

pub struct Bitmap{pub w:usize,pub h:usize,pub pixels:Vec<u8>}
fn weights(src:usize,dst:usize)->Vec<(usize,Vec<i32>)>{
 let scale=src as f64/dst as f64;let fs=scale.max(1.);
 let sinc=|x:f64|if x==0.{1.}else{(PI*x).sin()/(PI*x)};
 (0..dst).map(|i|{
    let c=(i as f64+0.5)*scale;
    let l=(c-3.*fs+0.5) as usize;
    let r=src.min((c+3.*fs+0.5) as usize);
    let w:Vec<_>=(l..r).map(|j|{let x=(j as f64-c+0.5)/fs;sinc(x)*sinc(x/3.)}).collect();
    let sum=w.iter().sum::<f64>();
    (l,w.iter().map(|v|(v/sum*4194304.).round()as i32).collect())
 }).collect()
}
fn clip(v:i32)->u8{((v+(1<<21))>>22).clamp(0,255)as u8}
fn cubic([a,b,c,d]:[f64;4],t:f64)->f64{
 b+t*(-a+c+t*(2.*(a-b)+c-d+t*(-a+b-c+d)))
}
fn point(p:Point)->[i32;2]{[p.0,p.1].map(|v|(4.*v).round_ties_even().clamp(-100000.,100000.)as i32)}
impl Bitmap{
 pub fn new(w:usize,h:usize)->Self{Self{w,h,pixels:vec![0;w*h]}}
 pub fn crop(self)->Option<Self>{
    let (mut l,mut t,mut r,mut b)=(self.w,self.h,0,0);
    for (y,row) in self.pixels.chunks_exact(self.w).enumerate(){
        if let Some(x)=row.iter().position(|v|*v!=0){
            l=l.min(x);r=r.max(row.iter().rposition(|v|*v!=0).unwrap()+1);t=t.min(y);b=y+1;
        }
    }
    if b<=t{return None;}
    let mut out=Self::new(r-l,b-t);
    for (i,row) in out.pixels.chunks_exact_mut(r-l).enumerate(){row.copy_from_slice(&self.pixels[(t+i)*self.w+l..][..r-l]);}
    Some(out)
 }
 pub fn rotate(&self,angle:f64)->Option<Self>{
    let (s,c)=angle.to_radians().sin_cos();
    let (w,h)=(self.w as f64,self.h as f64);
    let expand=|a:f64,b:f64|a as usize+2*((a*c+b*s.abs()-a)*0.5).ceil()as usize;
    let mut dst=Self::new(expand(w,h),expand(h,w));
    for y in 0..dst.h{
        for x in 0..dst.w{
            let (u,v)=(x as f64+0.5-dst.w as f64*0.5,y as f64+0.5-dst.h as f64*0.5);
            let (a,b)=(c*u-s*v+w*0.5,s*u+c*v+h*0.5);
            if a<0.||a>=w||b<0.||b>=h{continue}
            let (a,b)=(a-0.5,b-0.5);
            let (ix,iy)=(a.floor()as isize-1,b.floor()as isize-1);
            let rows=std::array::from_fn(|j|{
                let row=(iy+j as isize).clamp(0,self.h as isize-1)as usize*self.w;
                let p=std::array::from_fn(|i|self.pixels[row+(ix+i as isize).clamp(0,self.w as isize-1)as usize]as f64);
                cubic(p,a-a.floor())
            });
            dst.pixels[y*dst.w+x]=cubic(rows,b-b.floor())as u8;
        }
    }
    dst.crop()
 }
 pub fn resize(&self,w:usize,h:usize)->Self{
    let mut tmp=Self::new(w,self.h);
    let xs=weights(self.w,w);
    let horizontal=|(row,dst):(&[u8],&mut [u8])|{
        if row.iter().all(|v|*v==0){return}
        for (out,(start,coeff)) in dst.iter_mut().zip(&xs){
            let p=&row[*start..][..coeff.len()];
            *out=clip(p.iter().zip(coeff).map(|(&v,c)|v as i32*c).sum());
        }
    };
    let large=w*h>200000;
    if large{self.pixels.par_chunks_exact(self.w).zip(tmp.pixels.par_chunks_exact_mut(w)).for_each(horizontal)}
    else{self.pixels.chunks_exact(self.w).zip(tmp.pixels.chunks_exact_mut(w)).for_each(horizontal)}
    let ys=weights(self.h,h);
    let mut dst=Self::new(w,h);
    let vertical=|(row,(start,coeff)):(&mut[u8],&(usize,Vec<i32>))|{
        let mut acc=vec![0i32;w];
        for (src,&c) in tmp.pixels[*start*w..].chunks_exact(w).zip(coeff){
            for (v,&p) in acc.iter_mut().zip(src){*v+=p as i32*c;}
        }
        for (v,sum) in row.iter_mut().zip(acc){*v=clip(sum);}
    };
    if large{dst.pixels.par_chunks_exact_mut(w).zip(&ys).for_each(vertical)}
    else{dst.pixels.chunks_exact_mut(w).zip(&ys).for_each(vertical)}
    dst
 }
 pub fn paste(&mut self,src:&Self,x:f64,y:f64,w:f64,h:f64){
    let [x,y]=point((x,y));let [w,h]=point((w,h));
    let tile=src.resize(w.clamp(2,self.w as i32)as usize,h.clamp(2,self.h as i32)as usize);
    let x=x.max(0)as usize;
    if x>=self.w{return}
    for (dest,src) in self.pixels.chunks_exact_mut(self.w).skip(y.max(0)as usize).zip(tile.pixels.chunks_exact(tile.w)){
        for (d,s) in dest[x..].iter_mut().zip(src){*d=(*d).max(*s);}
    }
 }
 fn mask(&mut self)->Mask{Mask{w:self.w as i32,h:self.h as i32,data:self.pixels.as_mut_ptr()}}
 pub fn polygon(&mut self,pts:&[Point],hollow:bool){
    let xy:Vec<_>=pts.iter().copied().map(point).collect();
    // mask.c clips all writes to the contiguous w*h coverage plane.
    unsafe{mask_polygon(&mut self.mask(),xy.len()as i32,xy.as_ptr(),if hollow{0}else{255});}
 }
 pub fn stroke(&mut self,pts:&[Point],pen:f64){
    if pts.is_empty(){return}
    let pts:Vec<_>=pts.iter().copied().map(point).collect();
    let pw=(pen*4.).round_ties_even().clamp(2.,1024.)as i32;
    let mut m=self.mask();
    // The mask and the input points live throughout these synchronous calls.
    unsafe{
        for q in pts.windows(2){let [x,y]=q[0];let [u,v]=q[1];mask_line(&mut m,x,y,u,v,pw);}
        if pw>4{
            let angle=|[x,y]:[i32;2],[u,v]:[i32;2]|((u-x)as f64).atan2((y-v)as f64).to_degrees().rem_euclid(360.);
            for q in pts.windows(3){
                let [x,y]=q[1];
                let (a,b)=(angle(q[0],q[1]),angle(q[1],q[2]));
                if a==b{continue}
                let flip=b>a && b-180.>a || b<a && b+180.>a;
                let (start,end)=if flip{(b,a)}else{(a-180.,b-180.)};
                let r=pw as f64/2.-1.;
                mask_disc(&mut m,(x as f64-r)as i32,(y as f64-r)as i32,pw-2,start as f32,end as f32);
                if pw>8{
                    let offset=|theta:f64|{let (s,c)=(theta-if flip{0.}else{180.}).to_radians().sin_cos();(x+(r*c)as i32,y+(r*s)as i32)};
                    let (u,v)=offset(a);let (l,t)=offset(b);
                    mask_line(&mut m,u,v,x,y,3);mask_line(&mut m,x,y,l,t,3);
                }
            }
        }
        for &[x,y] in [pts.first().unwrap(),pts.last().unwrap()]{
            mask_disc(&mut m,x-pw/2,y-pw/2,pw-1,0.,360.);
        }
    }
 }
}
