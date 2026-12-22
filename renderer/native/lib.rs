//! Forward pass for the two trajectory CVAEs exported by train_pipeline.py.
mod layers;
mod math;

use layers::D;
use math::Kernels;
use std::slice;

const Z: usize = 16;
const EMB: usize = 48;

fn distance(x: f32, y: f32) -> f32 {
    (x * x + y * y).sqrt()
}

fn features(xy: &[f32], up: &[f32], condition: &[f32], len: usize, prior: bool) -> Vec<f32> {
    let mut out = Vec::with_capacity(up.len() * if prior { 10 } else { 5 });
    for (i, &pen) in up.iter().enumerate() {
        let t = i % len;
        let (x, y) = (xy[2 * i], xy[2 * i + 1]);
        let (dx, dy) = if t == 0 {
            (0., 0.)
        } else {
            (
                (x - xy[2 * i - 2]) * (1. - up[i - 1]),
                (y - xy[2 * i - 1]) * (1. - up[i - 1]),
            )
        };
        if prior {
            let norm = distance(dx, dy) + 1e-4;
            let (jx, jy) = if t + 1 == len {
                (0., 0.)
            } else {
                ((xy[2 * i + 2] - x) * pen, (xy[2 * i + 3] - y) * pen)
            };
            out.extend([
                x,
                y,
                dx / norm,
                dy / norm,
                pen,
                condition[i],
                t as f32 / (len - 1).max(1) as f32,
                jx,
                jy,
                distance(jx, jy),
            ]);
        } else {
            out.extend([x, y, dx, dy, pen]);
        }
    }
    out
}

fn smooth(values: &mut Vec<f32>, up: &[f32], len: usize, passes: usize) {
    let mut next = vec![0.; values.len()];
    for _ in 0..passes {
        for (i, &pen) in up.iter().enumerate() {
            let prev = if i % len == 0 {
                0.
            } else {
                0.25 * (1. - up[i - 1])
            };
            let post = if i % len == len - 1 {
                0.
            } else {
                0.25 * (1. - pen)
            };
            for j in 2 * i..2 * i + 2 {
                let left = values[j.saturating_sub(2)];
                let right = values[(j + 2).min(values.len() - 1)];
                next[j] = (0.5 * values[j] + prev * left + post * right) / (0.5 + prev + post);
            }
        }
        std::mem::swap(values, &mut next);
    }
}

impl Kernels {
    fn decode(
        &self,
        worker: &mut Kernels,
        prior: bool,
        tensors: &[&[f32]],
        out_xy: &mut [f32],
        out_up: &mut [f32],
    ) {
        let (xy, up, condition, z) = (tensors[0], tensors[1], tensors[2], tensors[3]);
        // Tensor order is defined in native_models.weight_shapes.
        let w = &tensors[4..];
        let batch = z.len() / Z;
        let len = up.len() / batch;
        let width = if prior { 10 } else { 5 };
        let feat = features(xy, up, condition, len, prior);
        let input = if prior {
            feat.clone()
        } else {
            let mut x = Vec::with_capacity(up.len() * (width + EMB));
            for (i, point) in feat.chunks_exact(width).enumerate() {
                x.extend_from_slice(point);
                x.extend_from_slice(&condition[i / len * EMB..][..EMB]);
            }
            x
        };
        let mut encoded = self.bigru(worker, input, batch, len, &w[..16]);
        if prior {
            for seq in encoded.chunks_exact_mut(len * D) {
                self.attention(seq, len, &w[44..]);
            }
        }
        let mut global = Vec::new();
        let mut decoder = Vec::with_capacity(up.len() * (D + Z + width));
        for (b, seq) in encoded.chunks_exact(len * D).enumerate() {
            let latent = &z[b * Z..][..Z];
            let mut mean = [0.; D];
            for (t, row) in seq.as_chunks::<D>().0.iter().enumerate() {
                for i in 0..D {
                    mean[i] += row[i];
                }
                decoder.extend_from_slice(row);
                decoder.extend_from_slice(latent);
                decoder.extend_from_slice(&feat[(b * len + t) * width..][..width]);
            }
            global.extend(mean.map(|v| v / len as f32));
            global.extend_from_slice(latent);
            if !prior {
                global.extend_from_slice(&condition[b * EMB..][..EMB]);
            }
        }
        let mut affine = self.head(&global, 1, &w[32..]);
        self.tanh.run(&mut affine);
        let decoded = self.bigru(worker, decoder, batch, len, &w[16..32]);
        let mut disp = self.head(&decoded, batch, &w[36..]);
        self.tanh.run(&mut disp);
        for v in &mut disp {
            *v *= if prior { 0.36 } else { 0.38 };
        }
        smooth(&mut disp, up, len, if prior { 4 } else { 3 });
        for (b, a) in affine.as_chunks::<6>().0.iter().enumerate() {
            let s = if prior { 0.35 } else { 0.26 };
            let matrix = [1. + s * a[0], s * a[1], s * a[2], 1. + s * a[3]];
            let range = b * len * 2..(b + 1) * len * 2;
            self.product(
                &xy[range.clone()],
                &matrix,
                &mut out_xy[range.clone()],
                2,
                true,
            );
            for j in range {
                out_xy[j] = out_xy[j] + 0.14 * a[4 + j % 2] + disp[j];
            }
        }

        let mut logits = self.head(&decoded, batch, &w[40..]);
        if prior {
            self.sigmoid(&mut logits);
        } else {
            self.tanh.run(&mut logits);
        }
        for (i, &pen) in up.iter().enumerate() {
            let last = i % len == len - 1;
            let dist = if last {
                0.
            } else {
                distance(
                    out_xy[2 * i + 2] - out_xy[2 * i],
                    out_xy[2 * i + 3] - out_xy[2 * i + 1],
                )
            };
            out_up[i] = if prior {
                let near = pen > 0.5 && !last && dist < 0.18;
                (if pen > 0.5 { 4. } else { -5. }) - if near { 5.5 * logits[i] } else { 0. }
            } else {
                (if pen > 0.5 { 4.2 } else { -4.5 })
                    + if dist > 0.14 {
                        6. * pen
                    } else {
                        2.8 * logits[i]
                    }
            };
        }
        self.sigmoid(out_up);
    }
}

#[repr(C)]
pub struct Tensor {
    data: *const f32,
    len: usize,
}

/// # Safety
/// The host owns the kernel pointers, contiguous float32 inputs and disjoint
/// outputs (2 * points and points float32 values) until this call returns.
/// Both kernel sets must have separate, GIL-free vector loop contexts.
#[no_mangle]
pub unsafe extern "C" fn hws_decode_v1(
    kernels: &Kernels,
    worker: *mut Kernels,
    prior: bool,
    tensors: *const Tensor,
    count: usize,
    points: usize,
    xy: *mut f32,
    up: *mut f32,
) -> i32 {
    std::panic::catch_unwind(|| {
        let arrays: Vec<_> = slice::from_raw_parts(tensors, count)
            .iter()
            .map(|t| slice::from_raw_parts(t.data, t.len))
            .collect();
        kernels.decode(
            &mut *worker,
            prior,
            &arrays,
            slice::from_raw_parts_mut(xy, 2 * points),
            slice::from_raw_parts_mut(up, points),
        );
    })
    .map_or(-1, |_| 0)
}
