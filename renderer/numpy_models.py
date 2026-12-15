"""Pure NumPy inference runtime for Split A and Split B trajectory CVAE models.

Eliminates the ~500 MB PyTorch CPU runtime dependency for standalone Release packaging
while preserving exact numerical equivalence (<1e-4 max abs diff) with PyTorch weights.
"""
from pathlib import Path
import json
import math
import numpy as np


def _sigmoid(x: np.ndarray) -> np.ndarray:
    x = np.clip(x, -40.0, 40.0)
    return 1.0 / (1.0 + np.exp(-x))


def _silu(x: np.ndarray) -> np.ndarray:
    return x * _sigmoid(x)


def _linear(x: np.ndarray, w: np.ndarray, b: np.ndarray) -> np.ndarray:
    return x @ w.T + b


def _layer_norm(x: np.ndarray, weight: np.ndarray, bias: np.ndarray, eps: float = 1e-5) -> np.ndarray:
    mean = x.mean(axis=-1, keepdims=True)
    var = ((x - mean) ** 2).mean(axis=-1, keepdims=True)
    return (x - mean) / np.sqrt(var + eps) * weight + bias


def _gru_layer(x: np.ndarray, w_ih: np.ndarray, w_hh: np.ndarray,
               b_ih: np.ndarray, b_hh: np.ndarray, reverse: bool = False) -> np.ndarray:
    """Single-direction PyTorch-compatible GRU forward pass. x: (B, L, D)."""
    B, L, _ = x.shape
    H = w_hh.shape[1]
    h = np.zeros((B, H), dtype=np.float32)
    out = np.empty((B, L, H), dtype=np.float32)
    # Precompute input projections for all time steps in one GEMM
    gx = x @ w_ih.T + b_ih  # (B, L, 3H)
    steps = range(L - 1, -1, -1) if reverse else range(L)
    for t in steps:
        gh = h @ w_hh.T + b_hh
        r = _sigmoid(gx[:, t, :H] + gh[:, :H])
        z = _sigmoid(gx[:, t, H:2 * H] + gh[:, H:2 * H])
        n = np.tanh(gx[:, t, 2 * H:] + r * gh[:, 2 * H:])
        h = (1.0 - z) * n + z * h
        out[:, t, :] = h
    return out


def _bigru(x: np.ndarray, weights: dict, prefix: str, num_layers: int = 2) -> np.ndarray:
    cur = x.astype(np.float32)
    for layer in range(num_layers):
        fwd = _gru_layer(
            cur,
            weights[f"{prefix}.weight_ih_l{layer}"],
            weights[f"{prefix}.weight_hh_l{layer}"],
            weights[f"{prefix}.bias_ih_l{layer}"],
            weights[f"{prefix}.bias_hh_l{layer}"],
            reverse=False,
        )
        bwd = _gru_layer(
            cur,
            weights[f"{prefix}.weight_ih_l{layer}_reverse"],
            weights[f"{prefix}.weight_hh_l{layer}_reverse"],
            weights[f"{prefix}.bias_ih_l{layer}_reverse"],
            weights[f"{prefix}.bias_hh_l{layer}_reverse"],
            reverse=True,
        )
        cur = np.concatenate([fwd, bwd], axis=-1)
    return cur


def _multihead_self_attn(x: np.ndarray, weights: dict, prefix: str, num_heads: int = 4) -> np.ndarray:
    """PyTorch-compatible nn.MultiheadAttention(batch_first=True) self-attention."""
    B, L, D = x.shape
    head_dim = D // num_heads
    qkv = _linear(x, weights[f"{prefix}.in_proj_weight"], weights[f"{prefix}.in_proj_bias"])
    q, k, v = np.split(qkv, 3, axis=-1)
    q = q.reshape(B, L, num_heads, head_dim).transpose(0, 2, 1, 3)  # (B, H, L, hd)
    k = k.reshape(B, L, num_heads, head_dim).transpose(0, 2, 1, 3)
    v = v.reshape(B, L, num_heads, head_dim).transpose(0, 2, 1, 3)
    scores = np.matmul(q, k.transpose(0, 1, 3, 2)) / math.sqrt(head_dim)
    scores -= scores.max(axis=-1, keepdims=True)
    attn = np.exp(scores)
    attn /= attn.sum(axis=-1, keepdims=True)
    ctx = np.matmul(attn, v).transpose(0, 2, 1, 3).reshape(B, L, D)
    return _linear(ctx, weights[f"{prefix}.out_proj.weight"], weights[f"{prefix}.out_proj.bias"])


def _smooth_within_strokes(disp: np.ndarray, up: np.ndarray, passes: int) -> np.ndarray:
    B, L, _ = disp.shape
    out = disp.copy()
    same_next = (1.0 - up[:, :-1])[..., None]
    same_prev = np.concatenate([np.zeros((B, 1, 1), dtype=np.float32), same_next], axis=1)
    same_nxt_pad = np.concatenate([same_next, np.zeros((B, 1, 1), dtype=np.float32)], axis=1)
    w_self = np.full_like(same_prev, 0.5)
    w_prev = 0.25 * same_prev
    w_next = 0.25 * same_nxt_pad
    denom = w_self + w_prev + w_next
    for _ in range(passes):
        prev_v = np.concatenate([out[:, :1, :], out[:, :-1, :]], axis=1)
        next_v = np.concatenate([out[:, 1:, :], out[:, -1:, :]], axis=1)
        out = (w_self * out + w_prev * prev_v + w_next * next_v) / denom
    return out


def resample_strokes_np(raw_strokes: list, norm_scale: float, seq_len: int):
    """Center and uniformly resample multi-stroke centerlines to seq_len."""
    pts_list = [np.asarray(st, dtype=np.float32)[:, :2] for st in raw_strokes if len(st) > 0]
    all_pts = np.concatenate(pts_list, axis=0)
    xmin, ymin = all_pts.min(axis=0)
    xmax, ymax = all_pts.max(axis=0)
    cx, cy = (xmin + xmax) / 2.0, (ymin + ymax) / 2.0
    norm_strokes = [(p - np.array([cx, cy], dtype=np.float32)) / float(norm_scale) for p in pts_list]

    lengths = [float(np.linalg.norm(np.diff(p, axis=0), axis=1).sum()) if len(p) > 1 else 0.0 for p in norm_strokes]
    n_s = len(norm_strokes)
    min_per = 2 if n_s * 2 <= seq_len else 1
    rem = max(0, seq_len - n_s * min_per)
    tot_len = sum(lengths)
    if tot_len < 1e-6:
        extras = [rem // n_s + (1 if i < rem % n_s else 0) for i in range(n_s)]
    else:
        raw_alloc = [rem * (l / tot_len) for l in lengths]
        extras = [int(math.floor(a)) for a in raw_alloc]
        leftover = rem - sum(extras)
        order = np.argsort([-(a - e) for a, e in zip(raw_alloc, extras)])
        for idx in order[:leftover]:
            extras[int(idx)] += 1
    counts = [min_per + e for e in extras]

    out_xy, out_up, out_prog = [], [], []
    for p, cnt in zip(norm_strokes, counts):
        if len(p) == 1 or np.linalg.norm(np.diff(p, axis=0), axis=1).sum() < 1e-6:
            pts = np.repeat(p[:1], cnt, axis=0)
        else:
            d = np.linalg.norm(np.diff(p, axis=0), axis=1)
            cum = np.concatenate([[0.0], np.cumsum(d)])
            ts = np.linspace(0.0, cum[-1], cnt)
            pts = np.stack([np.interp(ts, cum, p[:, 0]), np.interp(ts, cum, p[:, 1])], axis=1)
        up = np.zeros(cnt, dtype=np.float32)
        up[-1] = 1.0
        prog = np.linspace(0.0, 1.0, cnt, dtype=np.float32)
        out_xy.append(pts)
        out_up.append(up)
        out_prog.append(prog)

    xy = np.concatenate(out_xy, axis=0)[:seq_len].astype(np.float32)
    up = np.concatenate(out_up, axis=0)[:seq_len].astype(np.float32)
    up[-1] = 1.0
    prog = np.concatenate(out_prog, axis=0)[:seq_len].astype(np.float32)
    return xy, up, prog


def seq_to_strokes_np(xy: np.ndarray, up: np.ndarray, up_thresh: float = 0.5, max_seg_jump: float = 0.22):
    strokes, cur = [], []
    L = len(xy)
    for i in range(L):
        cur.append(xy[i])
        jump_far = (i < L - 1) and (float(np.linalg.norm(xy[i + 1] - xy[i])) > max_seg_jump)
        if up[i] >= up_thresh or jump_far or i == L - 1:
            if cur:
                strokes.append(np.asarray(cur, dtype=np.float32))
                cur = []
    return strokes


class NumpySplitACVAE:
    """Pure NumPy decoder for StrokeVariationCVAE (Split A)."""

    def __init__(self, npz_path: Path, meta_path: Path):
        data = np.load(npz_path)
        self.w = {k: data[k].astype(np.float32) for k in data.files}
        meta = json.loads(meta_path.read_text("utf8"))
        self.labels = meta["labels"]
        self.lbl_to_id = {c: i for i, c in enumerate(self.labels)}
        self.d_z = int(meta.get("d_z", 16))
        self.seq_len = int(meta.get("seq_len", 96))

    def decode_batch(self, ref_xy: np.ndarray, ref_up: np.ndarray, cls_ids: np.ndarray, z: np.ndarray):
        B, L, _ = ref_xy.shape
        dxy = np.zeros_like(ref_xy)
        dxy[:, 1:, :] = ref_xy[:, 1:, :] - ref_xy[:, :-1, :]
        prev_up = np.zeros_like(ref_up)
        prev_up[:, 1:] = ref_up[:, :-1]
        dxy *= (1.0 - prev_up[..., None])
        ref_feat = np.concatenate([ref_xy, dxy, ref_up[..., None]], axis=-1)

        emb = self.w["label_emb.weight"][cls_ids]  # (B, d_embed)
        emb_seq = np.broadcast_to(emb[:, None, :], (B, L, emb.shape[-1]))
        h_ref = _bigru(np.concatenate([ref_feat, emb_seq], axis=-1), self.w, "ref_enc", num_layers=2)
        g_ref = h_ref.mean(axis=1)

        aff_in = np.concatenate([g_ref, z, emb], axis=-1)
        aff_h = _silu(_linear(aff_in, self.w["affine_head.0.weight"], self.w["affine_head.0.bias"]))
        aff_raw = _linear(aff_h, self.w["affine_head.2.weight"], self.w["affine_head.2.bias"])
        da = 0.26 * np.tanh(aff_raw[:, :4]).reshape(B, 2, 2)
        dt = 0.14 * np.tanh(aff_raw[:, 4:])[:, None, :]
        eye = np.eye(2, dtype=np.float32)[None, :, :]
        base_xy = np.matmul(ref_xy, (eye + da).transpose(0, 2, 1)) + dt

        z_seq = np.broadcast_to(z[:, None, :], (B, L, z.shape[-1]))
        dec_out = _bigru(np.concatenate([h_ref, z_seq, ref_feat], axis=-1), self.w, "dec_gru", num_layers=2)
        dh = _silu(_linear(dec_out, self.w["disp_head.0.weight"], self.w["disp_head.0.bias"]))
        disp_raw = 0.38 * np.tanh(_linear(dh, self.w["disp_head.2.weight"], self.w["disp_head.2.bias"]))
        disp = _smooth_within_strokes(disp_raw, ref_up, passes=3)
        pred_xy = base_xy + disp

        uh = _silu(_linear(dec_out, self.w["up_head.0.weight"], self.w["up_head.0.bias"]))
        up_raw = _linear(uh, self.w["up_head.2.weight"], self.w["up_head.2.bias"]).squeeze(-1)
        seg_dist = np.zeros((B, L), dtype=np.float32)
        seg_dist[:, :-1] = np.linalg.norm(pred_xy[:, 1:, :] - pred_xy[:, :-1, :], axis=-1)
        far_jump = (seg_dist > 0.14).astype(np.float32)
        ref_logit = np.where(ref_up > 0.5, 4.2, -4.5).astype(np.float32)
        up_delta = 2.8 * np.tanh(up_raw) * (1.0 - far_jump)
        pred_up = _sigmoid(ref_logit + up_delta + 6.0 * far_jump * ref_up)
        return pred_xy, pred_up


class NumpySplitBCVAE:
    """Pure NumPy decoder for StrokePriorToPersonalCVAE (Split B unseen Han)."""

    def __init__(self, npz_path: Path):
        data = np.load(npz_path)
        self.w = {k: data[k].astype(np.float32) for k in data.files}
        self.d_z = 16
        self.seq_len = 112

    def decode_batch(self, p_xy: np.ndarray, p_up: np.ndarray, p_prog: np.ndarray, z: np.ndarray):
        B, L, _ = p_xy.shape
        dxy = np.zeros_like(p_xy)
        dxy[:, 1:, :] = p_xy[:, 1:, :] - p_xy[:, :-1, :]
        prev_up = np.zeros_like(p_up)
        prev_up[:, 1:] = p_up[:, :-1]
        dxy *= (1.0 - prev_up[..., None])
        tangent = dxy / (np.linalg.norm(dxy, axis=-1, keepdims=True) + 1e-4)

        jump = np.zeros_like(p_xy)
        jump[:, :-1, :] = (p_xy[:, 1:, :] - p_xy[:, :-1, :]) * p_up[:, :-1, None]
        jump_dist = np.linalg.norm(jump, axis=-1, keepdims=True)
        char_prog = np.broadcast_to(np.linspace(0.0, 1.0, L, dtype=np.float32)[None, :, None], (B, L, 1))
        p_feat = np.concatenate([
            p_xy, tangent, p_up[..., None], p_prog[..., None], char_prog, jump, jump_dist
        ], axis=-1)

        h = _bigru(p_feat, self.w, "prior_gru", num_layers=2)
        attn_out = _multihead_self_attn(h, self.w, "prior_attn", num_heads=4)
        h_prior = _layer_norm(h + attn_out, self.w["prior_norm.weight"], self.w["prior_norm.bias"])
        g_prior = h_prior.mean(axis=1)

        gh_in = np.concatenate([g_prior, z], axis=-1)
        gh_mid = _silu(_linear(gh_in, self.w["global_head.0.weight"], self.w["global_head.0.bias"]))
        aff_raw = _linear(gh_mid, self.w["global_head.2.weight"], self.w["global_head.2.bias"])
        da = 0.35 * np.tanh(aff_raw[:, :4]).reshape(B, 2, 2)
        dt = 0.14 * np.tanh(aff_raw[:, 4:])[:, None, :]
        eye = np.eye(2, dtype=np.float32)[None, :, :]
        base_xy = np.matmul(p_xy, (eye + da).transpose(0, 2, 1)) + dt

        z_seq = np.broadcast_to(z[:, None, :], (B, L, z.shape[-1]))
        dec_out = _bigru(np.concatenate([h_prior, z_seq, p_feat], axis=-1), self.w, "dec_gru", num_layers=2)
        dh = _silu(_linear(dec_out, self.w["disp_head.0.weight"], self.w["disp_head.0.bias"]))
        disp_raw = 0.36 * np.tanh(_linear(dh, self.w["disp_head.2.weight"], self.w["disp_head.2.bias"]))
        disp = _smooth_within_strokes(disp_raw, p_up, passes=4)
        pred_xy = base_xy + disp

        lh = _silu(_linear(dec_out, self.w["ligature_head.0.weight"], self.w["ligature_head.0.bias"]))
        lig_raw = _linear(lh, self.w["ligature_head.2.weight"], self.w["ligature_head.2.bias"]).squeeze(-1)
        seg_dist = np.zeros((B, L), dtype=np.float32)
        seg_dist[:, :-1] = np.linalg.norm(pred_xy[:, 1:, :] - pred_xy[:, :-1, :], axis=-1)
        near_up = ((p_up > 0.5) & (seg_dist < 0.18)).astype(np.float32)
        near_up[:, -1] = 0.0
        base_logit = np.where(p_up > 0.5, 4.0, -5.0).astype(np.float32)
        lig_delta = -5.5 * _sigmoid(lig_raw) * near_up
        pred_up = _sigmoid(base_logit + lig_delta)
        return pred_xy, pred_up
