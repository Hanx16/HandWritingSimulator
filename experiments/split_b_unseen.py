"""Conditioned stroke model using MakeMeAHanzi median vectors."""
import math

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SEQ_LEN = 112
NORM_SCALE_R1 = 33.0
MMAH_SCALE = 760.0
BLUE = (0, 122, 255)
PAPER_BG = (250, 248, 238)
PEN_PX = 3.6
H_REF = 36.0
HAN_GAP = 4.2


def is_han(c: str) -> bool:
    return len(c) == 1 and "\u4e00" <= c <= "\u9fff"


def resample_strokes_to_seq(raw_strokes: list, norm_scale: float, seq_len: int = SEQ_LEN):
    """Center multi-stroke centerline at bbox midpoint and uniformly resample to seq_len."""
    pts_list = [np.asarray(st, dtype=np.float32)[:, :2] for st in raw_strokes if len(st) > 0]
    all_pts = np.concatenate(pts_list, axis=0)
    xmin, ymin = all_pts.min(axis=0)
    xmax, ymax = all_pts.max(axis=0)
    cx, cy = (xmin + xmax) / 2.0, (ymin + ymax) / 2.0
    norm_strokes = [(p - np.array([cx, cy], dtype=np.float32)) / float(norm_scale) for p in pts_list]

    lengths = []
    for p in norm_strokes:
        if len(p) > 1:
            lengths.append(float(np.linalg.norm(np.diff(p, axis=0), axis=1).sum()))
        else:
            lengths.append(0.0)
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


def build_prior_features(xy: torch.Tensor, up: torch.Tensor, prog: torch.Tensor) -> torch.Tensor:
    """Build rich 10-dim stroke-order prior feature tensor [B, L, 10]."""
    B, L, _ = xy.shape
    device = xy.device
    dxy = torch.zeros_like(xy)
    dxy[:, 1:, :] = xy[:, 1:, :] - xy[:, :-1, :]
    prev_up = torch.zeros_like(up)
    prev_up[:, 1:] = up[:, :-1]
    dxy = dxy * (1.0 - prev_up.unsqueeze(-1))
    # Unit tangent direction
    tangent = dxy / (torch.linalg.norm(dxy, dim=-1, keepdim=True) + 1e-4)

    # Next-step jump vector (non-zero at pen-up transitions to guide ligature learning)
    jump = torch.zeros_like(xy)
    jump[:, :-1, :] = (xy[:, 1:, :] - xy[:, :-1, :]) * up[:, :-1].unsqueeze(-1)
    jump_dist = torch.linalg.norm(jump, dim=-1, keepdim=True)

    char_prog = torch.linspace(0.0, 1.0, L, device=device).view(1, L, 1).expand(B, -1, -1)
    return torch.cat([
        xy, tangent, up.unsqueeze(-1), prog.unsqueeze(-1), char_prog, jump, jump_dist
    ], dim=-1)


def build_tgt_features(xy: torch.Tensor, up: torch.Tensor) -> torch.Tensor:
    dxy = torch.zeros_like(xy)
    dxy[:, 1:, :] = xy[:, 1:, :] - xy[:, :-1, :]
    prev_up = torch.zeros_like(up)
    prev_up[:, 1:] = up[:, :-1]
    dxy = dxy * (1.0 - prev_up.unsqueeze(-1))
    return torch.cat([xy, dxy, up.unsqueeze(-1)], dim=-1)


def soft_rasterize(xy: torch.Tensor, up: torch.Tensor, grid_size: int = 32,
                   extent: float = 1.15, sigma: float = 0.06) -> torch.Tensor:
    B, L, _ = xy.shape
    device = xy.device
    coords = torch.linspace(-extent, extent, grid_size, device=device)
    gy, gx = torch.meshgrid(coords, coords, indexing="ij")
    grid = torch.stack([gx, gy], dim=-1).reshape(1, grid_size * grid_size, 2).expand(B, -1, -1)
    mids = 0.5 * (xy[:, :-1, :] + xy[:, 1:, :])
    active = (1.0 - up[:, :-1]).unsqueeze(-1)
    dist2 = torch.cdist(mids, grid, p=2).pow(2)
    ink = (torch.exp(-dist2 / (2.0 * sigma * sigma)) * active).sum(dim=1)
    canvas = 1.0 - torch.exp(-1.35 * ink)
    return canvas.reshape(B, 1, grid_size, grid_size)


def symmetric_chamfer(a: torch.Tensor, b: torch.Tensor, weights: torch.Tensor | None = None) -> torch.Tensor:
    d = torch.cdist(a, b, p=2)
    per_sample = 0.5 * (d.min(dim=2).values.mean(dim=1) + d.min(dim=1).values.mean(dim=1))
    if weights is not None:
        return (per_sample * weights).sum() / weights.sum()
    return per_sample.mean()


def seq_to_strokes(xy: np.ndarray, up: np.ndarray, up_thresh: float = 0.5, max_seg_jump: float = 0.22):
    strokes = []
    cur = []
    L = len(xy)
    for i in range(L):
        cur.append(xy[i])
        jump_far = (i < L - 1) and (float(np.linalg.norm(xy[i + 1] - xy[i])) > max_seg_jump)
        if up[i] >= up_thresh or jump_far or i == L - 1:
            if cur:
                strokes.append(np.asarray(cur, dtype=np.float32))
                cur = []
    return strokes


def render_mask_64(strokes_norm: list) -> np.ndarray:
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
    return v / max(float(np.linalg.norm(v)), 1e-8)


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


class StrokePriorToPersonalCVAE(nn.Module):
    """Maps standard vector stroke-order centerlines to personal handwriting trajectories."""

    def __init__(self, d_hidden: int = 128, d_z: int = 16):
        super().__init__()
        self.d_z = d_z
        # Prior encoder: BiGRU + Self-Attention to capture global radical/component layout
        self.prior_gru = nn.GRU(10, d_hidden, num_layers=2, batch_first=True,
                                bidirectional=True, dropout=0.1)
        self.prior_attn = nn.MultiheadAttention(d_hidden * 2, num_heads=4, dropout=0.1, batch_first=True)
        self.prior_norm = nn.LayerNorm(d_hidden * 2)

        # Posterior encoder q(z | personal_tgt, prior)
        self.tgt_gru = nn.GRU(5, d_hidden, num_layers=2, batch_first=True,
                              bidirectional=True, dropout=0.1)
        self.post_mlp = nn.Sequential(
            nn.Linear(d_hidden * 4, 256),
            nn.SiLU(),
            nn.Linear(256, 128),
            nn.SiLU(),
            nn.Linear(128, d_z * 2),
        )

        # Global personal posture head (learns user's natural aspect ratio, slant & scale)
        self.global_head = nn.Sequential(
            nn.Linear(d_hidden * 2 + d_z, 128),
            nn.SiLU(),
            nn.Linear(128, 6),
        )
        nn.init.zeros_(self.global_head[-1].weight)
        nn.init.zeros_(self.global_head[-1].bias)

        # Stroke-aware residual deformation decoder
        self.dec_gru = nn.GRU(d_hidden * 2 + d_z + 10, d_hidden, num_layers=2,
                              batch_first=True, bidirectional=True, dropout=0.1)
        self.disp_head = nn.Sequential(
            nn.Linear(d_hidden * 2, 64),
            nn.SiLU(),
            nn.Linear(64, 2),
        )
        nn.init.zeros_(self.disp_head[-1].weight)
        nn.init.zeros_(self.disp_head[-1].bias)

        # Ligature gate (learns when close stroke transitions connect naturally)
        self.ligature_head = nn.Sequential(
            nn.Linear(d_hidden * 2, 64),
            nn.SiLU(),
            nn.Linear(64, 1),
        )
        nn.init.zeros_(self.ligature_head[-1].weight)
        nn.init.zeros_(self.ligature_head[-1].bias)

    def encode_prior(self, p_xy, p_up, p_prog):
        feat = build_prior_features(p_xy, p_up, p_prog)
        h, _ = self.prior_gru(feat)
        attn_out, _ = self.prior_attn(h, h, h)
        h = self.prior_norm(h + attn_out)
        g = h.mean(dim=1)
        return feat, h, g

    def encode_posterior(self, t_xy, t_up, g_prior):
        t_feat = build_tgt_features(t_xy, t_up)
        ht, _ = self.tgt_gru(t_feat)
        gt = ht.mean(dim=1)
        stats = self.post_mlp(torch.cat([gt, g_prior], dim=-1))
        mu, logvar = stats.chunk(2, dim=-1)
        return mu, logvar.clamp(-6.0, 2.0)

    def _smooth_within_strokes(self, disp: torch.Tensor, p_up: torch.Tensor) -> torch.Tensor:
        B, L, _ = disp.shape
        out = disp
        same_next = (1.0 - p_up[:, :-1]).unsqueeze(-1)
        same_prev = torch.cat([torch.zeros(B, 1, 1, device=disp.device), same_next], dim=1)
        same_nxt_pad = torch.cat([same_next, torch.zeros(B, 1, 1, device=disp.device)], dim=1)
        for _ in range(4):
            prev_v = torch.cat([out[:, :1, :], out[:, :-1, :]], dim=1)
            next_v = torch.cat([out[:, 1:, :], out[:, -1:, :]], dim=1)
            w_self = torch.ones_like(same_prev) * 0.5
            w_prev = 0.25 * same_prev
            w_next = 0.25 * same_nxt_pad
            out = (w_self * out + w_prev * prev_v + w_next * next_v) / (w_self + w_prev + w_next)
        return out

    def decode(self, p_xy, p_up, p_feat, h_prior, g_prior, z):
        B, L, _ = p_xy.shape
        aff_raw = self.global_head(torch.cat([g_prior, z], dim=-1))
        da = 0.35 * torch.tanh(aff_raw[:, :4]).reshape(B, 2, 2)
        dt = 0.14 * torch.tanh(aff_raw[:, 4:]).unsqueeze(1)
        eye = torch.eye(2, device=p_xy.device).unsqueeze(0)
        base_xy = torch.bmm(p_xy, (eye + da).transpose(1, 2)) + dt

        z_seq = z.unsqueeze(1).expand(B, L, -1)
        dec_out, _ = self.dec_gru(torch.cat([h_prior, z_seq, p_feat], dim=-1))
        disp_raw = 0.36 * torch.tanh(self.disp_head(dec_out))
        disp = self._smooth_within_strokes(disp_raw, p_up)
        pred_xy = base_xy + disp

        # Ligature gate: only allow connecting nearby pen-up transitions (<0.18 dist)
        seg_dist = torch.zeros(B, L, device=p_xy.device)
        seg_dist[:, :-1] = torch.linalg.norm(pred_xy[:, 1:, :] - pred_xy[:, :-1, :], dim=-1)
        near_up = ((p_up > 0.5) & (seg_dist < 0.18)).float()
        near_up[:, -1] = 0.0
        base_logit = torch.where(p_up > 0.5, torch.full_like(p_up, 4.0), torch.full_like(p_up, -5.0))
        lig_delta = -5.5 * torch.sigmoid(self.ligature_head(dec_out).squeeze(-1)) * near_up
        pred_up_logit = base_logit + lig_delta
        return pred_xy, pred_up_logit

    def forward(self, p_xy, p_up, p_prog, t_xy, t_up):
        p_feat, h_prior, g_prior = self.encode_prior(p_xy, p_up, p_prog)
        mu, logvar = self.encode_posterior(t_xy, t_up, g_prior)
        z = mu + torch.exp(0.5 * logvar) * torch.randn_like(logvar)
        pred_xy, pred_up_logit = self.decode(p_xy, p_up, p_feat, h_prior, g_prior, z)
        return pred_xy, pred_up_logit, mu, logvar
