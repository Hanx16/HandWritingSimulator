use super::*;
use raster::Bitmap;
use std::io::{Seek,BufWriter};
use zip::{write::SimpleFileOptions,CompressionMethod,ZipWriter};

pub struct Pages{
 pub files:Vec<PathBuf>,pub mask:Bitmap,pub sw:f64,
 root:PathBuf, paper:Vec<u8>,ink:[f32;3],alpha:f32,progress:bool
}
fn rgb(hex:&str)->Option<[f32;3]>{
 let mut s=hex.trim().trim_start_matches('#').to_string();
 if s.len()==3{s=s.chars().flat_map(|c|[c,c]).collect();}
 if !s.is_ascii()||s.len()!=6{return None}
 let v=u32::from_str_radix(&s,16).ok()?;
 Some([v>>16,v>>8,v].map(|u|(u&255)as f32))
}
impl Pages{
 pub fn new(out:&Path,path:&Path,cfg:&Config,progress:bool)->Result<Self>{
    let paper=if cfg.paper=="blank"||!path.is_file(){[250,248,238].repeat(W*H)}
    else{
        let img=image::open(path)?.into_rgb8();
        if img.dimensions()==(W as u32,H as u32){img.into_raw()}else{
            let mut out=vec![0;W*H*3];
            for i in 0..3{
                let src=Bitmap{w:img.width()as usize,h:img.height()as usize,pixels:img.pixels().map(|p|p.0[i]).collect()};
                for (dst,v) in out.chunks_exact_mut(3).zip(src.resize(W,H).pixels){dst[i]=v;}
            }
            out
        }
    };
    Ok(Self{files:vec![],mask:Bitmap::new(W*4,H*4),sw:0.,root:out.into(),paper,ink:rgb(&cfg.ink).unwrap_or([0.,122.,255.]),alpha:cfg.alpha as f32,progress})
 }
 pub fn save(&mut self)->Result<()>{
    let mask=self.mask.resize(W,H).pixels;
    self.mask.pixels.fill(0);
    if self.files.is_empty(){
        let(mut area,mut perim)=(0u32,0u32);
        for (i,&a) in mask.iter().enumerate(){if a>=72{
            area+=1;perim+=(i<W||mask[i-W]<72)as u32+(i+W>=mask.len()||mask[i+W]<72)as u32+
                (i%W==0||mask[i-1]<72)as u32+(i%W==W-1||mask[i+1]<72)as u32;
        }}
        self.sw=(200.*area as f64/perim.max(1)as f64).round()/100.;
    }
    let mut rgb=self.paper.clone();
    for (p,m) in rgb.chunks_exact_mut(3).zip(mask){
        if m!=0{let a=m as f32/255.*self.alpha;for (v,k) in p.iter_mut().zip(self.ink){*v=(*v as f32*(1.-a)+k*a)as u8;}}
    }
    let idx=self.files.len()+1;let path=self.root.join(format!("page-{idx:02}.png"));
    {
        let mut enc=png::Encoder::new(BufWriter::new(fs::File::create(&path)?),W as _,H as _);
        enc.set_color(png::ColorType::Rgb);enc.set_depth(png::BitDepth::Eight);enc.set_compression(png::Compression::Fast);
        let mut writer=enc.write_header()?;writer.write_image_data(&rgb)?;writer.finish()?;
    }
    if self.progress{send(json!({"event":"page","index":idx,"path":path}));}
    self.files.push(path);Ok(())
 }
 pub fn finish(&self)->Result<(PathBuf,PathBuf)>{
    let stem=self.root.file_name().context("无效的输出路径")?.to_string_lossy();
    let pdf=self.root.join(format!("{stem}.pdf"));let zip=self.root.join(format!("{stem}-png.zip"));
    let mut archive=ZipWriter::new(BufWriter::new(fs::File::create(&zip)?));
    let mut out=BufWriter::new(fs::File::create(&pdf)?);
    out.write_all(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")?;
    let mut offsets=vec![];
    let mut object=|out:&mut BufWriter<fs::File>|->Result<()>{
        offsets.push(out.stream_position()?);writeln!(out,"{} 0 obj",offsets.len())?;Ok(())
    };
    object(&mut out)?;writeln!(out,"<< /Type /Catalog /Pages 2 0 R >>\nendobj")?;
    object(&mut out)?;write!(out,"<< /Type /Pages /Count {} /Kids [",self.files.len())?;
    for i in 0..self.files.len(){write!(out,"{} 0 R ",3+i*3)?;}
    writeln!(out,"] >>\nendobj")?;
    let (w,h)=(W as f64*72./263.93,H as f64*72./263.93);
    for (i,p) in self.files.iter().enumerate(){
        let page=fs::read(p)?;
        archive.start_file(p.file_name().unwrap().to_string_lossy(),SimpleFileOptions::default().compression_method(CompressionMethod::Stored))?;
        archive.write_all(&page)?;
        let id=3+i*3;
        object(&mut out)?;
        writeln!(out,"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w:0.5} {h:0.5}] /Resources << /XObject << /I {} 0 R >> >> /Contents {} 0 R >>\nendobj",id+2,id+1)?;
        let draw=format!("q {w:0.5} 0 0 {h:0.5} 0 0 cm /I Do Q");
        object(&mut out)?;writeln!(out,"<< /Length {} >>\nstream\n{draw}\nendstream\nendobj",draw.len())?;
        // The RGB PNG already contains one zlib stream with per-row PNG filters.
        let mut bytes=&page[8..];let mut data=vec![];
        while bytes.len()>=12{
            let n=u32::from_be_bytes(bytes[..4].try_into()?)as usize;
            ensure!(n+12<=bytes.len(),"PNG 数据不完整");
            if &bytes[4..8]==b"IDAT"{data.extend_from_slice(&bytes[8..8+n]);}
            bytes=&bytes[n+12..];
        }
        object(&mut out)?;
        writeln!(out,"<< /Type /XObject /Subtype /Image /Width {W} /Height {H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Columns {W} /Colors 3 /BitsPerComponent 8 >> /Length {} >>\nstream",data.len())?;
        out.write_all(&data)?;writeln!(out,"\nendstream\nendobj")?;
    }
    let xref=out.stream_position()?;let size=offsets.len()+1;
    writeln!(out,"xref\n0 {size}\n0000000000 65535 f ")?;
    for pos in offsets{writeln!(out,"{pos:010} 00000 n ")?;}
    writeln!(out,"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF")?;
    out.flush()?;archive.finish()?.flush()?;Ok((pdf,zip))
 }
}
