//! Portable Rust matrix multiplication with runtime CPU dispatch.
pub struct Kernels;
impl Kernels {
    pub fn tanh(&self,x:&mut [f32]) {for v in x{*v=v.tanh();}}
    pub fn exp(&self,x:&mut [f32]) {for v in x{*v=v.exp();}}
    pub fn sigmoid(&self,x:&mut [f32]) {
        for v in x{*v=1./(1.+(-v.clamp(-40.,40.)).exp());}
    }
    pub fn product(&self,a:&[f32],b:&[f32],out:&mut [f32],k:usize,transpose:bool){
        let (m,n)=(a.len()/k,b.len()/k);
        assert!(m>0 && n>0 && a.len()==m*k && b.len()==n*k && out.len()==m*n);
        if transpose && (m==1 || n==1) {
            let (w,x)=if m==1 {(b,a)} else {(a,b)};
            for (row,dst) in w.chunks_exact(k).zip(out){
                let mut accum=[0.;8];
                for (a,b) in row.as_chunks::<8>().0.iter().zip(x.as_chunks::<8>().0){
                    for j in 0..8 {accum[j]+=a[j]*b[j];}
                }
                *dst=accum.iter().sum();
                for j in k/8*8..k{*dst+=row[j]*x[j];}
            }
        }else{
            let (rs,cs)=if transpose {(1,k as isize)}else{(n as isize,1)};
            // Both complete input matrices are contiguous, with disjoint output.
            unsafe {matrixmultiply::sgemm(m,k,n,1.,a.as_ptr(),k as isize,1,b.as_ptr(),rs,cs,0.,out.as_mut_ptr(),n as isize,1);}
        }
    }
    pub fn linear(&self, x: &[f32], batch: usize, weights: &[&[f32]]) -> Vec<f32> {
        let (w, b) = (weights[0], weights[1]);
        let k = w.len() / b.len();
        let mut out = vec![0.; x.len() / k * b.len()];
        let rows = x.len() / k / batch;
        for (input, output) in x
            .chunks_exact(rows * k)
            .zip(out.chunks_exact_mut(rows * b.len()))
        {
            self.product(input, w, output, k, true);
            for row in output.chunks_exact_mut(b.len()) {
                for (v, bias) in row.iter_mut().zip(b) {
                    *v += bias;
                }
            }
        }
        out
    }
}

// Match the eight-lane pairwise reduction for contiguous float32 axes.
pub fn sum(x: &[f32]) -> f32 {
    if x.len() > 128 {
        let mid = x.len() / 16 * 8;
        return sum(&x[..mid]) + sum(&x[mid..]);
    }
    let mut a = [0.; 8];
    let (chunks, tail) = x.as_chunks::<8>();
    for row in chunks {
        for i in 0..8 {
            a[i] += row[i];
        }
    }
    let s = ((a[0] + a[1]) + (a[2] + a[3])) + ((a[4] + a[5]) + (a[6] + a[7]));
    tail.iter().fold(s, |a, b| a + b)
}
