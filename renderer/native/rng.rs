//! Reproduce random.Random and default_rng so old profile seeds remain usable.
use crate::ziggurat::{KI,WI,FI};

pub struct Random{mt:[u32;624], i:usize}
impl Random{
 pub fn new(seed:u64)->Self{
    let mut mt=[0u32;624];mt[0]=19650218;
    for i in 1..624 {mt[i]=1812433253u32.wrapping_mul(mt[i-1]^(mt[i-1]>>30)).wrapping_add(i as u32);}
    let key=[seed as u32,(seed>>32) as u32];let n=if key[1]==0{1}else{2};
    let mut i=1;
    for k in 0..1247{
        let last=mt[i-1]^(mt[i-1]>>30);
        mt[i]=if k<624{(mt[i]^last.wrapping_mul(1664525)).wrapping_add(key[k%n]).wrapping_add((k%n) as u32)}
              else{(mt[i]^last.wrapping_mul(1566083941)).wrapping_sub(i as u32)};
        i+=1;
        if i==624{mt[0]=mt[623];i=1;}
    }
    mt[0]=1<<31;Self{mt,i:624}
 }
 // CPython hashes positive phase angles modulo 2^61-1 before seeding.
 pub fn phase(x:f64)->Self{
    if x==0.{return Self::new(0)}
    let bits=x.to_bits();let m=(bits & ((1<<52)-1))|(1<<52);
    let s=((bits>>52) as i32-1023-52).rem_euclid(61);
    Self::new((((m as u128)<<s)%((1u128<<61)-1))as u64)
 }
 fn word(&mut self)->u32{
    if self.i==624{
        for i in 0..624{
            let y=(self.mt[i]&0x80000000)|(self.mt[(i+1)%624]&0x7fffffff);
            self.mt[i]=self.mt[(i+397)%624]^(y>>1)^if y&1!=0{0x9908b0df}else{0};
        }
        self.i=0;
    }
    let mut y=self.mt[self.i];self.i+=1;
    y^=y>>11;y^=(y<<7)&0x9d2c5680;y^=(y<<15)&0xefc60000;y^(y>>18)
 }
 pub fn random(&mut self)->f64{(((self.word()>>5)as u64)<<26 | (self.word()>>6) as u64)as f64/9007199254740992.}
 pub fn u(&mut self,a:f64,b:f64)->f64{a+(b-a)*self.random()}
 pub fn index(&mut self,n:usize)->usize{
    assert!(n>0 && n<=u32::MAX as usize);
    loop{let v=(self.word()>>(n as u32).leading_zeros())as usize;if v<n{return v}}
 }
}

pub struct Latent{state:u128,inc:u128}
impl Latent{
 pub fn new(seed:u64)->Self{
    // NumPy SeedSequence, default four-word pool.
    let mut c=0x43b0d7e5u32;
    let mut hash=|v:u32|{let x=v^c;c=c.wrapping_mul(0x931e8875);let x=x.wrapping_mul(c);x^(x>>16)};
    let mut p=[seed as u32,(seed>>32)as u32,0,0].map(&mut hash);
    for i in 0..4{for j in 0..4{if i!=j{
        let v=p[j].wrapping_mul(0xca01f9dd).wrapping_sub(hash(p[i]).wrapping_mul(0x4973f715));p[j]=v^(v>>16);
    }}}
    let mut c=0x8b51f9ddu32;
    let words:[u32;8]=std::array::from_fn(|i|{let x=p[i%4]^c;c=c.wrapping_mul(0x58f38ded);let v=x.wrapping_mul(c);v^(v>>16)});
    let read=|i:usize|words[i]as u128|((words[i+1]as u128)<<32);
    let init=(read(0)<<64)|read(2);
    let inc=(((read(4)<<64)|read(6))<<1)|1;
    let mut rng=Self{state:inc.wrapping_add(init),inc};rng.next();rng
 }
 fn next(&mut self)->u64{
    self.state=self.state.wrapping_mul(0x2360ed051fc65da44385df649fccf645).wrapping_add(self.inc);
    ((self.state>>64)as u64^self.state as u64).rotate_right((self.state>>122)as u32)
 }
 fn uniform(&mut self)->f64{(self.next()>>11)as f64/9007199254740992.}
 fn normal(&mut self)->f64{
    loop{
        let r=self.next();let i=r as u8 as usize;let a=(r>>9)&0xfffffffffffff;
        let x=if r&256==0{1.}else{-1.}*a as f64*WI[i];
        if a<KI[i]{return x;}
        if i==0{loop{
            let t=-0.2736612373297583*(-self.uniform()).ln_1p();
            if -2.*(-self.uniform()).ln_1p()>t*t{return (3.654152885361009+t)*if a&256!=0{-1.}else{1.}}
        }}
        if (FI[i-1]-FI[i])*self.uniform()+FI[i]<(-0.5*x*x).exp(){return x;}
    }
 }
 pub fn draw(&mut self,batch:usize,scale:f64)->Vec<f32>{(0..16*batch).map(|_|(self.normal()*scale)as f32).collect()}
}
#[test]
fn reference_sequences(){
 assert_eq!(Random::new(810).random(),0.7146382396744336);
 assert_eq!(Random::phase(1.2).random(),0.24751702373640583);
 assert_eq!(&Latent::new(852).draw(1,1.)[..6],&[0.90613898,-2.52274716,0.3335282,0.1081146,-1.92196214,-0.71075044]);
}
