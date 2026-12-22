use super::*;
use freetype_sys as ft;
use std::ptr::null_mut;
use raster::Bitmap;
use glyph::{Glyph,han};
use rng::Random;
use std::rc::Rc;

struct Face{ptr:ft::FT_Face,_data:Vec<u8>}
impl Drop for Face{fn drop(&mut self){unsafe{ft::FT_Done_Face(self.ptr);}}}
pub struct Fonts{
 faces:Vec<Option<Face>>,library:ft::FT_Library,cache:HashMap<String,Rc<Bitmap>>
}
impl Drop for Fonts{fn drop(&mut self){self.faces.clear();unsafe{ft::FT_Done_FreeType(self.library);}}}
impl Fonts{
 pub fn new()->Result<Self>{
    let root=PathBuf::from(std::env::var_os("WINDIR").unwrap_or_else(||"C:/Windows".into())).join("Fonts");
    let mut library=null_mut();
    ensure!(unsafe{ft::FT_Init_FreeType(&mut library)}==0,"字体引擎初始化失败");
    let faces=["simkai.ttf","STKAITI.TTF","msyh.ttc","cambria.ttc","seguisym.ttf","times.ttf"].map(|name|{
        let data=fs::read(root.join(name)).ok()?;
        let mut ptr=null_mut();
        // Each Face owns its backing bytes, and is dropped before the library.
        unsafe{
            if ft::FT_New_Memory_Face(library,data.as_ptr(),data.len() as _,0,&mut ptr)!=0{return None;}
            let face=Face{ptr,_data:data};
            if ft::FT_Set_Pixel_Sizes(ptr,0,160)!=0{return None;}
            Some(face)
        }
    }).into_iter().collect();
    Ok(Self{faces,library,cache:HashMap::new()})
 }
 fn render(&self,text:&str)->Bitmap{
    let math=text.chars().any(|c|!c.is_ascii() && !('\u{4e00}'..='\u{9fff}').contains(&c) && !"，。、；：？！（）【】《》“”‘’—…·".contains(c));
    let order:&[usize]=if math{&[3,4,5,2,0]}else{&[0,1,2,3,4,5]};
    'face:for &i in order{
        let Some(face)=&self.faces[i] else{continue};
        let mut canvas=Bitmap::new(480,480);
        let mut x=160;
        // FT_LOAD_RENDER produces a grayscale bitmap owned by the current glyph slot.
        unsafe{
            let baseline=160+((*(*face.ptr).size).metrics.ascender>>6)as i32;
            for ch in text.chars(){
                if ft::FT_Load_Char(face.ptr,ch as _,ft::FT_LOAD_RENDER)!=0{continue 'face}
                let slot=&*(*face.ptr).glyph;
                let bm=&slot.bitmap;
                if bm.width>0 && bm.rows>0{
                    if bm.pixel_mode as u32!=ft::FT_PIXEL_MODE_GRAY || bm.pitch<bm.width{continue 'face}
                    for row in 0..bm.rows{
                        let y=baseline-slot.bitmap_top+row;
                        if !(0..480).contains(&y){continue}
                        let src=std::slice::from_raw_parts(bm.buffer.add((row*bm.pitch)as usize),bm.width as usize);
                        for (j,&v) in src.iter().enumerate(){
                            let u=x+slot.bitmap_left+j as i32;
                            if (0..480).contains(&u){let p=&mut canvas.pixels[(y*480+u)as usize];*p=(*p).max(v);}
                        }
                    }
                }
                x+=((slot.advance.x+32)>>6)as i32;
            }
        }
        if let Some(b)=canvas.crop(){
            let (w,h)=(b.w,b.h);
            if h>12 && w>8 && !"口回日田目国四".contains(text){
                let mean=|x1:usize,y1:usize,x2:usize,y2:usize|{
                    let sum:u32=(y1..y2).map(|y|b.pixels[y*w+x1..y*w+x2].iter().map(|v|*v as u32).sum::<u32>()).sum();
                    sum as f64/((x2-x1)*(y2-y1))as f64
                };
                if mean(0,0,w,2)>90. && mean(0,h-2,w,h)>90. && mean(0,0,2,h)>90. && mean(w-2,0,w,h)>90. && mean(w/4,h/4,3*w/4,3*h/4)<20.{continue;}
            }
            return b
        }
    }
    let mut b=Bitmap::new(24,24);b.stroke(&[(3.,3.)],4.25);b
 }
 pub fn glyph(&mut self,c:&str,j:f64,rng:&mut Random)->Glyph{
    if !self.cache.contains_key(c){self.cache.insert(c.into(),Rc::new(self.render(c)));}
    let mut img=self.cache[c].clone();
    let scale=36./if han(c){126.}else if ".,;:".contains(c){130.}else if "-=−+×÷<>≤≥≈≠±".contains(c){138.}else{132.};
    let (mut w,mut h)=((img.w as f64*scale).max(2.),(img.h as f64*scale).max(2.));
    if j>0.01 && (han(c)||c.chars().all(char::is_alphanumeric)){
        let a=rng.u(-1.9,1.9)*j.min(1.);
        if j>=0.4{w*=rng.u(0.965,1.035);h*=rng.u(0.965,1.035);}
        if a.abs()>0.15{if let Some(rot)=img.rotate(a){img=Rc::new(rot);}}
    }
    Glyph{c:c.into(),w:w.max(1.5),h:h.max(1.5),bitmap:Some(img),strokes:vec![]}
 }
}
