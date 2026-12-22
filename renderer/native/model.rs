use super::*;
use std::io::Read;
use crate::math::Kernels;
use zip::ZipArchive;

pub struct Model{
    weights:Vec<Vec<f32>>,
    embedding:Vec<f32>,
    pub labels:HashMap<String,usize>,
    pub len:usize,
}
pub type Sample=(Vec<f32>,Vec<f32>,Vec<f32>);

// The trainer writes np.savez_compressed with C-order float32 matrices.
fn tensor(z:&mut ZipArchive<fs::File>,key:&str,shape:&[usize])->Result<Vec<f32>>{
    let mut file=z.by_name(&format!("{key}.npy")).with_context(||format!("缺少权重 {key}"))?;
    let mut prefix=[0;8];file.read_exact(&mut prefix)?;
    ensure!(prefix.starts_with(b"\x93NUMPY"),"无效的 NPY 文件");
    let mut len=[0;4];file.read_exact(&mut len[..if prefix[6]==1{2}else{4}])?;
    let len=u32::from_le_bytes(len) as usize;
    ensure!(len<=65536,"NPY 头过长");
    let mut header=vec![0;len];file.read_exact(&mut header)?;
    let h=std::str::from_utf8(&header)?;
    let dims=h.split_once("'shape'").and_then(|(_,a)|a.split_once('(')).and_then(|(_,a)|a.split_once(')')).context("无效的模型形状")?.0
        .split(',').map(str::trim).filter(|s|!s.is_empty()).map(str::parse).collect::<std::result::Result<Vec<usize>,_>>()?;
    ensure!(dims==shape && h.contains("False"),"{key} 权重形状不兼容 {dims:?}，需要 {shape:?}");
    let bytes=if h.contains("<f4"){4}else if h.contains("<f8"){8}else{bail!("{key} 需要浮点权重")};
    let mut raw=vec![0;shape.iter().product::<usize>()*bytes];
    file.read_exact(&mut raw)?;
    ensure!(file.read(&mut [0])?==0,"权重长度错误");
    Ok(if bytes==4{raw.as_chunks::<4>().0.iter().map(|v|f32::from_le_bytes(*v)).collect()}
       else{raw.as_chunks::<8>().0.iter().map(|v|f64::from_le_bytes(*v)as f32).collect()})
}
impl Model{
 pub fn load(file:&Path,meta:Option<&Path>)->Result<Self>{
    let prior=meta.is_none();
    let mut z=ZipArchive::new(fs::File::open(file)?)?;
    let mut labels=HashMap::new();let mut embedding=vec![];let mut len=112;
    if let Some(path)=meta{
        let md=read_json(path)?;
        let list=md["labels"].as_array().context("缺少模型标签")?;
        ensure!(list.len()<=100000 && md["d_z"].as_u64().unwrap_or(16)==16,"不兼容的 Split A 模型");
        len=md["seq_len"].as_u64().unwrap_or(96) as usize;
        ensure!((2..=4096).contains(&len),"序列长度超出范围");
        for (i,s) in list.iter().enumerate(){labels.insert(s.as_str().context("无效的模型标签")?.to_owned(),i);}
        embedding=tensor(&mut z,"label_emb.weight",&[list.len(),48])?;
    }
    let mut weights=vec![];
    let mut push=|k:&str,s:&[usize]|->Result<()>{
        weights.push(tensor(&mut z,k,s)?);Ok(())
    };
    for (name,width) in [if prior{("prior_gru",10)}else{("ref_enc",53)},("dec_gru",if prior{282}else{277})]{
        for layer in 0..2{for suffix in ["","_reverse"]{
            for (part,size) in [("ih",if layer==0{width}else{256}),("hh",128)]{
                let tag=format!("{part}_l{layer}{suffix}");
                push(&format!("{name}.weight_{tag}"),&[384,size])?;
                push(&format!("{name}.bias_{tag}"),&[384])?;
            }
        }}
    }
    for (name,a,b,c) in [if prior{("global_head",272,128,6)}else{("affine_head",320,128,6)},("disp_head",256,64,2),(if prior{"ligature_head"}else{"up_head"},256,64,1)]{
        for (layer,input,output) in [(0,a,b),(2,b,c)]{
            push(&format!("{name}.{layer}.weight"),&[output,input])?;
            push(&format!("{name}.{layer}.bias"),&[output])?;
        }
    }
    if prior{
        push("prior_attn.in_proj_weight",&[768,256])?;push("prior_attn.in_proj_bias",&[768])?;
        push("prior_attn.out_proj.weight",&[256,256])?;push("prior_attn.out_proj.bias",&[256])?;
        push("prior_norm.weight",&[256])?;push("prior_norm.bias",&[256])?;
    }
    Ok(Self{weights,embedding,labels,len})
 }
 pub fn predict(&self,refs:&[(usize,Sample)],z:&[f32])->(Vec<f32>,Vec<f32>){
    let prior=self.embedding.is_empty();
    let mut xy=vec![];let mut up=vec![];let mut cond=vec![];
    for (id,(pts,pen,prog)) in refs.iter().cycle().take(z.len()/16){
        xy.extend_from_slice(pts);up.extend_from_slice(pen);
        cond.extend_from_slice(if prior{prog}else{&self.embedding[id*48..][..48]});
    }
    let mut data=vec![xy.as_slice(),&up,&cond,z];
    data.extend(self.weights.iter().map(Vec::as_slice));
    let mut coords=vec![0.;xy.len()];let mut probs=vec![0.;up.len()];
    Kernels.decode(prior,&data,&mut coords,&mut probs);
    (coords,probs)
 }
}

pub fn sample(strokes:&[Vec<Point>],scale:f32,len:usize)->Sample{
 let (l,t,r,b)=bounds(strokes.iter().flatten().copied());
 let (cx,cy)=((l as f32+r as f32)*0.5,(t as f32+b as f32)*0.5);
 let mut lengths=vec![];let mut paths=vec![];
 for stroke in strokes.iter().filter(|s|!s.is_empty()){
    let mut path=vec![];let mut d=0f32;let mut diffs=vec![];
    let(mut x0,mut y0)=(0f32,0f32);
    for &(u,v) in stroke{
        let (x,y)=((u as f32-cx)/scale,(v as f32-cy)/scale);
        if !path.is_empty(){let dx=x-x0;let dy=y-y0;let step=(dx*dx+dy*dy).sqrt();diffs.push(step);d+=step;}
        path.push((x as f64,y as f64,d as f64));x0=x;y0=y;
    }
    lengths.push(crate::math::sum(&diffs)as f64);paths.push(path);
 }
 let n=paths.len();let base=if 2*n<=len{2}else{1};
 let rem=len.saturating_sub(n*base);let total=lengths.iter().sum::<f64>();
 let portion=|i:usize|if total<1e-6{rem as f64/n as f64}else{rem as f64*(lengths[i]/total)};
 let mut counts:Vec<_>=(0..n).map(|i|base+portion(i)as usize).collect();
 let mut order:Vec<_>=(0..n).collect();
 order.sort_by(|&a,&b|portion(b).fract().total_cmp(&portion(a).fract()));
 for &i in order.iter().take(len.saturating_sub(counts.iter().sum())){counts[i]+=1;}
 let (mut xy,mut pen,mut prog)=(vec![],vec![],vec![]);
 for (p,count) in paths.iter().zip(counts){
    let end=p.last().unwrap().2;let mut j=0;
    for i in 0..count{
        if pen.len()>=len{break;}
        let ratio=i as f64/(count-1).max(1) as f64;
        let target=ratio*end;
        while j+1<p.len() && p[j+1].2<=target{j+=1;}
        let (x,y,d)=p[j];let (u,v,e)=p[(j+1).min(p.len()-1)];
        let a=if e>d{(target-d)/(e-d)}else{0.};
        xy.extend([(x+(u-x)*a)as f32,(y+(v-y)*a)as f32]);pen.push(if i+1==count{1.}else{0.});prog.push(ratio as f32);
    }
 }
 pen[len-1]=1.;(xy,pen,prog)
}
