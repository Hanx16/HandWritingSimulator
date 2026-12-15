"""Same-character stroke variation model."""
import math

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SEQ_LEN = 96
NORM_SCALE = 33.0   # Uniform scale in CSS px (preserves real aspect ratio & size)
BLUE = (0, 122, 255)
PAPER_BG = (250, 248, 238)
PEN_PX = 3.6        # Default pen width at 1668x2157
H_REF = 36.0
HAN_GAP = 4.2


def resample_strokes_to_seq(raw_strokes: list, seq_len: int = SEQ_LEN):
    """Resample multi-stroke centerline into fixed length (L, 3): [x, y, pen_up].

    Coordinates are centered at the glyph bbox midpoint and divided by NORM_SCALE
    so original aspect ratios and relative character sizes are preserved.
    """
    pts_list = [np.asarray(st, dtype=np.float32)[:, :2] for st in raw_strokes if len(st) > 0]
    all_pts = np.concatenate(pts_list, axis=0)
    xmin, ymin = all_pts.min(axis=0)
    xmax, ymax = all_pts.max(axis=0)
    cx, cy = (xmin + xmax) / 2.0, (ymin + ymax) / 2.0
    norm_strokes = [(p - np.array([cx, cy], dtype=np.float32)) / NORM_SCALE for p in pts_list]

    # Allocate sample points proportional to stroke arc lengths (min 2 points per stroke).
    lengths = []
    for p in norm_strokes:
        if len(p) > 1:
            seg = np.linalg.norm(np.diff(p, axis=0), axis=1)
            lengths.append(float(seg.sum()))
        else:
            lengths.append(0.0)
    n_s = len(norm_strokes)
    # If too many strokes (> seq_len // 2), fall back to 1 pt min (never happens here; max=12).
    min_per = 2 if n_s * 2 <= seq_len else 1
    rem = seq_len - n_s * min_per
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

    out_xy = []
    out_up = []
    for p, cnt in zip(norm_strokes, counts):
        if len(p) == 1 or np.linalg.norm(np.diff(p, axis=0), axis=1).sum() < 1e-6:
            pts = np.repeat(p[:1], cnt, axis=0)
        else:
            d = np.linalg.norm(np.diff(p, axis=0), axis=1)
            cum = np.concatenate([[0.0], np.cumsum(d)])
            ts = np.linspace(0.0, cum[-1], cnt)
            xs = np.interp(ts, cum, p[:, 0])
            ys = np.interp(ts, cum, p[:, 1])
            pts = np.stack([xs, ys], axis=1)
        up = np.zeros(cnt, dtype=np.float32)
        up[-1] = 1.0
        out_xy.append(pts)
        out_up.append(up)

    xy = np.concatenate(out_xy, axis=0).astype(np.float32)
    up = np.concatenate(out_up, axis=0).astype(np.float32)
    assert len(xy) == seq_len
    return xy, up, len(norm_strokes)


def seq_to_strokes(xy: np.ndarray, up: np.ndarray, up_thresh: float = 0.5, max_seg_jump: float = 0.22):
    """Decode (L, 2) + pen_up probabilities back into centerline strokes.

    Guards against spurious long straight jump lines across disconnected strokes.
    """
    strokes = []
    cur = []
    L = len(xy)
    for i in range(L):
        cur.append(xy[i])
        jump_too_far = (i < L - 1) and (float(np.linalg.norm(xy[i + 1] - xy[i])) > max_seg_jump)
        if up[i] >= up_thresh or jump_too_far or i == L - 1:
            if cur:
                strokes.append(np.asarray(cur, dtype=np.float32))
                cur = []
    return strokes


def build_features(xy: torch.Tensor, up: torch.Tensor) -> torch.Tensor:
    """Build 5-channel sequence tensor [x, y, dx, dy, pen_up]."""
    B, L, _ = xy.shape
    dxy = torch.zeros_like(xy)
    dxy[:, 1:, :] = xy[:, 1:, :] - xy[:, :-1, :]
    # Zero out jump velocity right after pen-up so encoder focuses on in-stroke velocity.
    prev_up = torch.zeros_like(up)
    prev_up[:, 1:] = up[:, :-1]
    dxy = dxy * (1.0 - prev_up.unsqueeze(-1))
    return torch.cat([xy, dxy, up.unsqueeze(-1)], dim=-1)


def soft_rasterize(xy: torch.Tensor, up: torch.Tensor, grid_size: int = 32,
                   extent: float = 1.15, sigma: float = 0.065) -> torch.Tensor:
    """Fast differentiable centerline rasterizer via segment midpoint cdist."""
    B, L, _ = xy.shape
    device = xy.device
    coords = torch.linspace(-extent, extent, grid_size, device=device)
    gy, gx = torch.meshgrid(coords, coords, indexing="ij")
    grid = torch.stack([gx, gy], dim=-1).reshape(1, grid_size * grid_size, 2).expand(B, -1, -1)

    # Sample active segment midpoints (since L=96 is already dense along strokes)
    mids = 0.5 * (xy[:, :-1, :] + xy[:, 1:, :])  # (B, L-1, 2)
    active = (1.0 - up[:, :-1]).unsqueeze(-1)     # (B, L-1, 1)
    # torch.cdist uses fused GEMM kernels on CUDA -> >30x faster than 4D broadcast
    dist2 = torch.cdist(mids, grid, p=2).pow(2)   # (B, L-1, G*G)
    ink = (torch.exp(-dist2 / (2.0 * sigma * sigma)) * active).sum(dim=1)
    canvas = 1.0 - torch.exp(-1.35 * ink)
    return canvas.reshape(B, 1, grid_size, grid_size)


def symmetric_chamfer(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
    """Symmetric L2 Chamfer distance between point sequences a, b of shape (B, L, 2)."""
    d = torch.cdist(a, b, p=2)  # (B, L, L)
    return 0.5 * (d.min(dim=2).values.mean(dim=1) + d.min(dim=1).values.mean(dim=1)).mean()


class StrokeVariationCVAE(nn.Module):
    """Conditional trajectory VAE learning personal intra-character variation."""

    def __init__(self, num_classes: int, d_embed: int = 48, d_hidden: int = 128, d_z: int = 16):
        super().__init__()
        self.d_z = d_z
        self.label_emb = nn.Embedding(num_classes, d_embed)

        self.ref_enc = nn.GRU(5 + d_embed, d_hidden, num_layers=2, batch_first=True,
                              bidirectional=True, dropout=0.1)
        self.tgt_enc = nn.GRU(5 + d_embed, d_hidden, num_layers=2, batch_first=True,
                              bidirectional=True, dropout=0.1)

        # Posterior q(z | tgt, ref, c)
        self.post_mlp = nn.Sequential(
            nn.Linear(d_hidden * 4 + d_embed, 256),
            nn.SiLU(),
            nn.Linear(256, 128),
            nn.SiLU(),
            nn.Linear(128, d_z * 2),
        )

        # Global style affine perturbation head (scale, shear, mild rotation, shift)
        self.affine_head = nn.Sequential(
            nn.Linear(d_hidden * 2 + d_z + d_embed, 128),
            nn.SiLU(),
            nn.Linear(128, 6),
        )
        nn.init.zeros_(self.affine_head[-1].weight)
        nn.init.zeros_(self.affine_head[-1].bias)

        # Point-wise non-rigid stroke deformation decoder
        self.dec_gru = nn.GRU(d_hidden * 2 + d_z + 5, d_hidden, num_layers=2,
                              batch_first=True, bidirectional=True, dropout=0.1)
        self.disp_head = nn.Sequential(
            nn.Linear(d_hidden * 2, 64),
            nn.SiLU(),
            nn.Linear(64, 2),
        )
        nn.init.zeros_(self.disp_head[-1].weight)
        nn.init.zeros_(self.disp_head[-1].bias)

        # Pen-up delta head (allows learning natural stroke merging/splitting)
        self.up_head = nn.Sequential(
            nn.Linear(d_hidden * 2, 64),
            nn.SiLU(),
            nn.Linear(64, 1),
        )
        nn.init.zeros_(self.up_head[-1].weight)
        nn.init.zeros_(self.up_head[-1].bias)

        # Fixed Gaussian smoothing kernel along sequence for natural wrist smoothness
        k = torch.tensor([0.06, 0.24, 0.40, 0.24, 0.06], dtype=torch.float32)
        self.register_buffer("smooth_k", k.view(1, 1, 5).repeat(2, 1, 1))

    def _encode_ref(self, ref_xy, ref_up, label_idx):
        B, L, _ = ref_xy.shape
        feat = build_features(ref_xy, ref_up)
        emb = self.label_emb(label_idx)
        emb_seq = emb.unsqueeze(1).expand(B, L, -1)
        h_seq, _ = self.ref_enc(torch.cat([feat, emb_seq], dim=-1))
        g_ref = h_seq.mean(dim=1)
        return feat, emb, h_seq, g_ref

    def encode_posterior(self, tgt_xy, tgt_up, g_ref, emb):
        B, L, _ = tgt_xy.shape
        feat = build_features(tgt_xy, tgt_up)
        emb_seq = emb.unsqueeze(1).expand(B, L, -1)
        h_tgt, _ = self.tgt_enc(torch.cat([feat, emb_seq], dim=-1))
        g_tgt = h_tgt.mean(dim=1)
        stats = self.post_mlp(torch.cat([g_tgt, g_ref, emb], dim=-1))
        mu, logvar = stats.chunk(2, dim=-1)
        logvar = logvar.clamp(-6.0, 2.0)
        return mu, logvar

    def _smooth_within_strokes(self, disp: torch.Tensor, ref_up: torch.Tensor) -> torch.Tensor:
        """Apply multi-pass 1D smoothing strictly inside each stroke (zero bleed across pen lifts)."""
        B, L, _ = disp.shape
        out = disp
        same_next = (1.0 - ref_up[:, :-1]).unsqueeze(-1)  # (B, L-1, 1)
        same_prev = torch.cat([torch.zeros(B, 1, 1, device=disp.device), same_next], dim=1)
        same_nxt_pad = torch.cat([same_next, torch.zeros(B, 1, 1, device=disp.device)], dim=1)
        for _ in range(3):
            prev_v = torch.cat([out[:, :1, :], out[:, :-1, :]], dim=1)
            next_v = torch.cat([out[:, 1:, :], out[:, -1:, :]], dim=1)
            w_self = torch.ones_like(same_prev) * 0.5
            w_prev = 0.25 * same_prev
            w_next = 0.25 * same_nxt_pad
            out = (w_self * out + w_prev * prev_v + w_next * next_v) / (w_self + w_prev + w_next)
        return out

    def decode(self, ref_xy, ref_up, ref_feat, h_ref, g_ref, emb, z):
        B, L, _ = ref_xy.shape
        aff_raw = self.affine_head(torch.cat([g_ref, z, emb], dim=-1))
        # Natural global variation: scale/shear within +-26%, shift within +-0.14
        da = 0.26 * torch.tanh(aff_raw[:, :4]).reshape(B, 2, 2)
        dt = 0.14 * torch.tanh(aff_raw[:, 4:]).unsqueeze(1)
        eye = torch.eye(2, device=ref_xy.device).unsqueeze(0)
        base_xy = torch.bmm(ref_xy, (eye + da).transpose(1, 2)) + dt

        z_seq = z.unsqueeze(1).expand(B, L, -1)
        dec_out, _ = self.dec_gru(torch.cat([h_ref, z_seq, ref_feat], dim=-1))
        disp_raw = 0.38 * torch.tanh(self.disp_head(dec_out))
        disp = self._smooth_within_strokes(disp_raw, ref_up)
        pred_xy = base_xy + disp

        # Only allow mild pen-up adjustment on very close stroke transitions; never bridge far jumps.
        seg_dist = torch.zeros(B, L, device=ref_xy.device)
        seg_dist[:, :-1] = torch.linalg.norm(pred_xy[:, 1:, :] - pred_xy[:, :-1, :], dim=-1)
        far_jump = (seg_dist > 0.14).float()
        ref_logit = torch.where(ref_up > 0.5, torch.full_like(ref_up, 4.2), torch.full_like(ref_up, -4.5))
        up_delta = 2.8 * torch.tanh(self.up_head(dec_out).squeeze(-1)) * (1.0 - far_jump)
        pred_up_logit = ref_logit + up_delta + 6.0 * far_jump * ref_up
        return pred_xy, pred_up_logit

    def forward(self, ref_xy, ref_up, tgt_xy, tgt_up, label_idx):
        ref_feat, emb, h_ref, g_ref = self._encode_ref(ref_xy, ref_up, label_idx)
        mu, logvar = self.encode_posterior(tgt_xy, tgt_up, g_ref, emb)
        std = torch.exp(0.5 * logvar)
        z = mu + std * torch.randn_like(std)
        pred_xy, pred_up_logit = self.decode(ref_xy, ref_up, ref_feat, h_ref, g_ref, emb, z)
        return pred_xy, pred_up_logit, mu, logvar

    @torch.no_grad()
    def sample(self, ref_xy, ref_up, label_idx, temp: float = 1.0):
        ref_feat, emb, h_ref, g_ref = self._encode_ref(ref_xy, ref_up, label_idx)
        z = torch.randn(ref_xy.size(0), self.d_z, device=ref_xy.device) * temp
        pred_xy, pred_up_logit = self.decode(ref_xy, ref_up, ref_feat, h_ref, g_ref, emb, z)
        return pred_xy, torch.sigmoid(pred_up_logit)


def render_mask_64(strokes_norm: list) -> np.ndarray:
    """Render normalized strokes onto a 64x64 blurred unit vector using PIL."""
    pts = np.concatenate(strokes_norm, axis=0)
    center = (pts.max(axis=0) + pts.min(axis=0)) / 2.0
    span = max(float(np.ptp(pts, axis=0).max()), 1e-4)
    img = Image.new("L", (64, 64), 0)
    dr = ImageDraw.Draw(img)
    for st in strokes_norm:
        p = [(float(q[0]), float(q[1])) for q in ((st - center) * (52.0 / span) + 31.5)]
        if len(p) == 1:
            x, y = p[0]
            dr.ellipse((x - 1.5, y - 1.5, x + 1.5, y + 1.5), fill=255)
        else:
            dr.line(p, fill=255, width=3, joint="curve")
    img = img.filter(ImageFilter.GaussianBlur(radius=2.0))
    v = np.asarray(img, dtype=np.float32).flatten()
    n = float(np.linalg.norm(v))
    return v / max(n, 1e-8)


def draw_strokes_aa(draw: ImageDraw.ImageDraw, strokes_px: list, pen_px: float, aa: int = 4, color=BLUE):
    pw = max(2, round(pen_px * aa))
    r = (pw - 1) / 2.0
    for st in strokes_px:
        scaled = [(round(float(x) * aa), round(float(y) * aa)) for x, y in st]
        if len(scaled) == 1 or all(p == scaled[0] for p in scaled):
            x, y = scaled[0]
            draw.ellipse((x - r, y - r, x + r, y + r), fill=color)
        else:
            draw.line(scaled, fill=color, width=pw, joint="curve")
            for x, y in (scaled[0], scaled[-1]):
                draw.ellipse((x - r, y - r, x + r, y + r), fill=color)


def chamfer_np(a_xy: np.ndarray, b_xy: np.ndarray) -> float:
    d = np.linalg.norm(a_xy[:, None, :] - b_xy[None, :, :], axis=-1)
    return float(0.5 * (d.min(axis=1).mean() + d.min(axis=0).mean()))
