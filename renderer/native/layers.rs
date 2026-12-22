use crate::math::{sum, Kernels};

const H: usize = 128;
pub const D: usize = 2 * H;

impl Kernels {
    fn direction(
        &self,
        x: &[f32],
        batch: usize,
        len: usize,
        w: &[&[f32]],
        reverse: bool,
        out: &mut [f32],
    ) {
        // For each direction the host supplies W_ih, b_ih, W_hh, b_hh in PyTorch gate order.
        let gx = self.linear(x, batch, w);
        let mut hidden = vec![0.; batch * H];
        let mut gh = vec![0.; batch * 3 * H];
        let mut gates = vec![0.; batch * D];
        let mut candidate = vec![0.; batch * H];
        for step in 0..len {
            let t = if reverse { len - 1 - step } else { step };
            self.product(&hidden, w[2], &mut gh, H, true);
            for b in 0..batch {
                let input = &gx[(b * len + t) * 3 * H..][..3 * H];
                let rec = &mut gh[b * 3 * H..][..3 * H];
                for (v, bias) in rec.iter_mut().zip(w[3]) {
                    *v += bias;
                }
                let rz = &mut gates[b * D..][..D];
                for i in 0..D {
                    rz[i] = input[i] + rec[i];
                }
            }
            self.sigmoid(&mut gates);
            for b in 0..batch {
                let input = &gx[(b * len + t) * 3 * H + D..][..H];
                let rec = &gh[b * 3 * H + D..][..H];
                let reset = &gates[b * D..][..H];
                let n = &mut candidate[b * H..][..H];
                for i in 0..H {
                    n[i] = input[i] + reset[i] * rec[i];
                }
            }
            self.tanh.run(&mut candidate);
            for b in 0..batch {
                let update = &gates[b * D + H..][..H];
                let n = &candidate[b * H..][..H];
                let h = &mut hidden[b * H..][..H];
                for i in 0..H {
                    h[i] = (1. - update[i]) * n[i] + update[i] * h[i];
                }
                let offset = (b * len + t) * D + usize::from(reverse) * H;
                out[offset..offset + H].copy_from_slice(h);
            }
        }
    }

    pub fn bigru(
        &self,
        worker: &mut Kernels,
        mut x: Vec<f32>,
        batch: usize,
        len: usize,
        w: &[&[f32]],
    ) -> Vec<f32> {
        for layer in w.as_chunks::<8>().0 {
            let mut out = vec![0.; batch * len * D];
            if batch == 1 {
                self.direction(&x, batch, len, layer, false, &mut out);
                self.direction(&x, batch, len, &layer[4..], true, &mut out);
            } else {
                // Run the two independent directions concurrently on multi-variant batches.
                let mut backward = vec![0.; batch * len * D];
                std::thread::scope(|scope| {
                    scope.spawn(|| {
                        let ctx = &mut *worker;
                        ctx.direction(&x, batch, len, &layer[4..], true, &mut backward);
                    });
                    self.direction(&x, batch, len, layer, false, &mut out);
                });
                for (row, rev) in out
                    .as_chunks_mut::<D>()
                    .0
                    .iter_mut()
                    .zip(backward.as_chunks::<D>().0)
                {
                    row[H..].copy_from_slice(&rev[H..]);
                }
            }
            x = out;
        }
        x
    }

    pub fn attention(&self, x: &mut [f32], len: usize, w: &[&[f32]]) {
        const HD: usize = D / 4;
        let qkv = self.linear(x, 1, w);
        let mut ctx = vec![0.; len * D];
        let mut scores = vec![0.; len * len];
        let mut head = vec![0.; len * HD];
        for offset in (0..D).step_by(HD) {
            let gather = |start: usize| -> Vec<f32> {
                qkv.as_chunks::<{ 3 * D }>()
                    .0
                    .iter()
                    .flat_map(|row| &row[start..start + HD])
                    .copied()
                    .collect()
            };
            self.product(&gather(offset), &gather(D + offset), &mut scores, HD, true);
            for row in scores.chunks_exact_mut(len) {
                let max = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                for v in row {
                    *v = (*v - max) / 8.;
                }
            }
            self.exp.run(&mut scores);
            for row in scores.chunks_exact_mut(len) {
                let total = sum(row);
                for v in row {
                    *v /= total;
                }
            }
            self.product(&scores, &gather(2 * D + offset), &mut head, len, false);
            for (row, values) in ctx
                .as_chunks_mut::<D>()
                .0
                .iter_mut()
                .zip(head.as_chunks::<HD>().0)
            {
                row[offset..offset + HD].copy_from_slice(values);
            }
        }
        let residual = self.linear(&ctx, 1, &w[2..]);
        for (v, r) in x.iter_mut().zip(residual) {
            *v += r;
        }
        for row in x.as_chunks_mut::<D>().0 {
            let mean = sum(row) / D as f32;
            let mut squared = [0.; D];
            for i in 0..D {
                row[i] -= mean;
                squared[i] = row[i] * row[i];
            }
            let scale = (sum(&squared) / D as f32 + 1e-5).sqrt();
            for i in 0..D {
                row[i] = row[i] / scale * w[4][i] + w[5][i];
            }
        }
    }

    pub fn head(&self, x: &[f32], batch: usize, w: &[&[f32]]) -> Vec<f32> {
        let mut mid = self.linear(x, batch, w);
        let mut activation = mid.clone();
        self.sigmoid(&mut activation);
        for (v, a) in mid.iter_mut().zip(activation) {
            *v *= a;
        }
        self.linear(&mid, batch, &w[2..])
    }
}
