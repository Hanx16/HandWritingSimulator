//! Reuse the renderer's native ILP64 OpenBLAS and float32 vector kernels.
//! No Python callbacks or Python objects are accessed during a decode.
use std::ffi::c_void;

type Gemm = unsafe extern "C" fn(
    i32,
    i32,
    i32,
    i64,
    i64,
    i64,
    f32,
    *const f32,
    i64,
    *const f32,
    i64,
    f32,
    *mut f32,
    i64,
);
type Gemv = unsafe extern "C" fn(
    i32,
    i32,
    i64,
    i64,
    f32,
    *const f32,
    i64,
    *const f32,
    i64,
    f32,
    *mut f32,
    i64,
);
type Loop = unsafe extern "C" fn(
    *mut c_void,
    *mut *mut f32,
    *const isize,
    *const isize,
    *mut c_void,
) -> i32;

#[repr(C)]
pub struct Unary {
    apply: Loop,
    context: *mut c_void,
    aux: *mut c_void,
}

impl Unary {
    pub fn run(&self, x: &mut [f32]) {
        let mut args = [x.as_mut_ptr(); 2];
        let len = x.len() as isize;
        let strides = [4isize; 2];
        // The host holds the versioned call-info capsule for this entire call.
        let status = unsafe {
            (self.apply)(
                self.context,
                args.as_mut_ptr(),
                &len,
                strides.as_ptr(),
                self.aux,
            )
        };
        assert_eq!(status, 0);
    }
}

#[repr(C)]
pub struct Kernels {
    gemm: Gemm,
    gemv: Gemv,
    pub exp: Unary,
    pub tanh: Unary,
}

// The host supplies independent GIL-free loops for each direction.
// A worker has exclusive use of its own context until it joins.
unsafe impl Send for Kernels {}

const ROW_MAJOR: i32 = 101;
const NORMAL: i32 = 111;
const TRANSPOSE: i32 = 112;

impl Kernels {
    pub fn sigmoid(&self, x: &mut [f32]) {
        for v in &mut *x {
            *v = -v.clamp(-40., 40.);
        }
        self.exp.run(x);
        for v in x {
            *v = 1. / (1. + *v);
        }
    }

    // All matrices are contiguous row-major. Retain the vector path for
    // singleton dimensions to match the reference's accumulation order.
    pub fn product(&self, a: &[f32], b: &[f32], out: &mut [f32], k: usize, transpose: bool) {
        let (m, n) = (a.len() / k, b.len() / k);
        assert!(m > 0 && n > 0 && a.len() == m * k && b.len() == n * k && out.len() == m * n);
        let (m, n, k) = (m as i64, n as i64, k as i64);
        unsafe {
            if transpose && (m == 1 || n == 1) {
                let (w, x) = if m == 1 { (b, a) } else { (a, b) };
                (self.gemv)(
                    ROW_MAJOR,
                    NORMAL,
                    m * n,
                    k,
                    1.,
                    w.as_ptr(),
                    k,
                    x.as_ptr(),
                    1,
                    0.,
                    out.as_mut_ptr(),
                    1,
                );
            } else {
                (self.gemm)(
                    ROW_MAJOR,
                    NORMAL,
                    if transpose { TRANSPOSE } else { NORMAL },
                    m,
                    n,
                    k,
                    1.,
                    a.as_ptr(),
                    k,
                    b.as_ptr(),
                    if transpose { k } else { n },
                    0.,
                    out.as_mut_ptr(),
                    n,
                );
            }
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
