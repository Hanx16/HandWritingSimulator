"""Unified streaming training pipeline for desktop UI integration.

Trains Split A (intra-character variation CVAE) and/or Split B (unseen Chinese
character vector-prior CVAE) on any captured samples.jsonl session, exports
lightweight pure-NumPy .npz weights, renders visual inspection sheets, and
registers a ready-to-use model profile JSON for immediate use in the Generate page.
"""
from collections import defaultdict
from pathlib import Path
import argparse
import json
import math
import os
import random
import sys
import time

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image, ImageDraw, ImageFont

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from split_a_cvae import (
    StrokeVariationCVAE,
    resample_strokes_to_seq as resample_a,
    seq_to_strokes as seq_to_strokes_a,
    soft_rasterize as soft_rast_a,
    symmetric_chamfer as chamfer_a,
    draw_strokes_aa,
    SEQ_LEN as SEQ_A,
    NORM_SCALE as NORM_R1,
    PEN_PX,
    H_REF,
    BLUE,
    PAPER_BG,
)
from split_b_unseen import (
    StrokePriorToPersonalCVAE,
    resample_strokes_to_seq as resample_b,
    seq_to_strokes as seq_to_strokes_b,
    soft_rasterize as soft_rast_b,
    symmetric_chamfer as chamfer_b,
    SEQ_LEN as SEQ_B,
    MMAH_SCALE,
)

def is_han(c: str) -> bool:
    return len(c) == 1 and "\u4e00" <= c <= "\u9fff"


def emit_event(obj: dict, stream: bool):
    if stream:
        print(json.dumps(obj, ensure_ascii=False), flush=True)
    else:
        if obj.get("event") in ("stage", "epoch", "done", "warn"):
            print(obj, flush=True)


def export_split_a_npz(model: StrokeVariationCVAE, labels: list, out_npz: Path, out_meta: Path):
    sd = model.state_dict()
    keep = {
        k: v.detach().cpu().numpy().astype(np.float32)
        for k, v in sd.items()
        if k.startswith(("label_emb.", "ref_enc.", "affine_head.", "dec_gru.", "disp_head.", "up_head."))
    }
    np.savez_compressed(out_npz, **keep)
    out_meta.write_text(json.dumps({
        "labels": labels,
        "seq_len": SEQ_A,
        "norm_scale": NORM_R1,
        "d_z": model.d_z,
    }, ensure_ascii=False, indent=2), encoding="utf8")


def export_split_b_npz(model: StrokePriorToPersonalCVAE, out_npz: Path):
    sd = model.state_dict()
    keep = {
        k: v.detach().cpu().numpy().astype(np.float32)
        for k, v in sd.items()
        if k.startswith(("prior_gru.", "prior_attn.", "prior_norm.", "global_head.", "dec_gru.", "disp_head.", "ligature_head."))
    }
    np.savez_compressed(out_npz, **keep)


def render_split_a_preview(model: StrokeVariationCVAE, by_lbl: dict, labels: list,
                           lbl_to_id: dict, device: torch.device, out_path: Path):
    """Render a compact visual inspection board of up to 12 trained characters (Real vs 4 Samples)."""
    model.eval()
    han_lbls = [c for c in labels if is_han(c) and len(by_lbl[c]) >= 2]
    other_lbls = [c for c in labels if not is_han(c) and len(by_lbl[c]) >= 2]
    showcase = (han_lbls[:8] + other_lbls[:4]) or labels[:10]
    K = 4
    AA = 3
    cell = 68
    hdr = 52
    cols = 2
    rows = (len(showcase) + cols - 1) // cols
    bw = 42 + (K + 1) * cell + 14
    W_s = cols * bw + 20
    H_s = hdr + rows * cell + 16
    im = Image.new("RGB", (W_s * AA, H_s * AA), PAPER_BG)
    dr = ImageDraw.Draw(im)
    font_h = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 18 * AA)
    font_s = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 12 * AA)
    dr.text((14 * AA, 10 * AA), "Split A Training Preview: Real Sample (Red) vs 4 Generated Variants (Blue)",
            fill=(15, 23, 42), font=font_h)

    for idx, c in enumerate(showcase):
        cb = idx // rows
        ri = idx % rows
        bx = 12 + cb * bw
        by = hdr + ri * cell
        dr.rectangle((bx * AA, by * AA, (bx + bw - 10) * AA, (by + cell) * AA), outline=(215, 220, 226), width=AA)
        dr.text(((bx + 8) * AA, (by + 20) * AA), c, fill=(30, 41, 59), font=font_h)

        entries = by_lbl[c]
        ref0 = entries[0]
        vx0 = bx + 40
        dr.rectangle((vx0 * AA, (by + 2) * AA, (vx0 + cell) * AA, (by + cell - 2) * AA), fill=(255, 244, 240))
        v_sts = [st * H_REF + [vx0 + cell / 2.0, by + cell / 2.0] for st in seq_to_strokes_a(ref0["xy"], ref0["up"], 0.5)]
        draw_strokes_aa(dr, v_sts, PEN_PX, aa=AA, color=(190, 45, 45))

        with torch.no_grad():
            for k_i in range(K):
                e = entries[k_i % len(entries)]
                r_xy = torch.tensor(e["xy"], device=device).unsqueeze(0)
                r_up = torch.tensor(e["up"], device=device).unsqueeze(0)
                c_t = torch.tensor([lbl_to_id[c]], dtype=torch.long, device=device)
                rf, emb, hr, gr = model._encode_ref(r_xy, r_up, c_t)
                z = torch.randn(1, model.d_z, device=device) * 0.9
                pxy, pup_l = model.decode(r_xy, r_up, rf, hr, gr, emb, z)
                sts = seq_to_strokes_a(pxy[0].cpu().numpy(), torch.sigmoid(pup_l[0]).cpu().numpy(), 0.5)
                gx0 = bx + 40 + (k_i + 1) * cell
                draw_strokes_aa(dr, [st * H_REF + [gx0 + cell / 2.0, by + cell / 2.0] for st in sts],
                                PEN_PX, aa=AA, color=BLUE)

    im.resize((W_s, H_s), Image.Resampling.LANCZOS).save(out_path, compress_level=3)


def render_split_b_preview(model: StrokePriorToPersonalCVAE, priors: dict, preview_chars: list,
                           device: torch.device, out_path: Path):
    """Render zero-shot unseen character preview board (Vector Prior Gray vs 4 Personal Blue)."""
    model.eval()
    showcase = [c for c in preview_chars if c in priors][:10]
    if not showcase:
        return
    K = 4
    AA = 3
    cell = 68
    hdr = 52
    cols = 2
    rows = (len(showcase) + cols - 1) // cols
    bw = 42 + (K + 1) * cell + 14
    W_s = cols * bw + 20
    H_s = hdr + rows * cell + 16
    im = Image.new("RGB", (W_s * AA, H_s * AA), PAPER_BG)
    dr = ImageDraw.Draw(im)
    font_h = ImageFont.truetype("C:/Windows/Fonts/msyh.ttc", 18 * AA)
    dr.text((14 * AA, 10 * AA), "Split B Zero-Shot Unseen Han Preview: Vector Prior (Gray) vs 4 Personal Draws (Blue)",
            fill=(15, 23, 42), font=font_h)

    for idx, ch in enumerate(showcase):
        cb = idx // rows
        ri = idx % rows
        bx = 12 + cb * bw
        by = hdr + ri * cell
        dr.rectangle((bx * AA, by * AA, (bx + bw - 10) * AA, (by + cell) * AA), outline=(215, 220, 226), width=AA)
        dr.text(((bx + 8) * AA, (by + 20) * AA), ch, fill=(30, 41, 59), font=font_h)

        pr = priors[ch]
        px0 = bx + 40
        dr.rectangle((px0 * AA, (by + 2) * AA, (px0 + cell) * AA, (by + cell - 2) * AA), fill=(241, 245, 249))
        pr_sts = seq_to_strokes_b(pr["xy"], pr["up"], 0.5)
        draw_strokes_aa(dr, [st * H_REF + [px0 + cell / 2.0, by + cell / 2.0] for st in pr_sts],
                        2.5, aa=AA, color=(110, 120, 135))

        with torch.no_grad():
            pxy = torch.tensor(pr["xy"], device=device).unsqueeze(0)
            pup = torch.tensor(pr["up"], device=device).unsqueeze(0)
            ppr = torch.tensor(pr["prog"], device=device).unsqueeze(0)
            p_feat, hp, gp = model.encode_prior(pxy, pup, ppr)
            for k_i in range(K):
                z = torch.zeros(1, model.d_z, device=device) if k_i == 0 else torch.randn(1, model.d_z, device=device) * 0.75
                pred_xy, pred_up_l = model.decode(pxy, pup, p_feat, hp, gp, z)
                sts = seq_to_strokes_b(pred_xy[0].cpu().numpy(), torch.sigmoid(pred_up_l[0]).cpu().numpy(), 0.5)
                gx0 = bx + 40 + (k_i + 1) * cell
                draw_strokes_aa(dr, [st * H_REF + [gx0 + cell / 2.0, by + cell / 2.0] for st in sts],
                                PEN_PX, aa=AA, color=BLUE)

    im.resize((W_s, H_s), Image.Resampling.LANCZOS).save(out_path, compress_level=3)


def train_split_a(r1_records: list, epochs: int, device: torch.device,
                  out_dir: Path, stream: bool):
    by_lbl = defaultdict(list)
    for rec in r1_records:
        if len(rec.get("label", "")) != 1:
            continue
        if not rec.get("strokes"):
            continue
        xy, up, n_st = resample_a([st["points"] for st in rec["strokes"]], SEQ_A)
        by_lbl[rec["label"]].append({"xy": xy, "up": up, "n_strokes": n_st})

    labels = sorted(by_lbl.keys())
    if len(labels) < 2:
        raise RuntimeError(f"可用于 Split A 训练的单字标签不足（仅 {len(labels)} 个），请先在采集页录入更多样本。")
    lbl_to_id = {c: i for i, c in enumerate(labels)}

    pairs = []
    for c, entries in by_lbl.items():
        if len(entries) >= 2:
            for i in range(len(entries)):
                for j in range(len(entries)):
                    if i != j:
                        pairs.append((entries[i], entries[j], lbl_to_id[c]))
            for i in range(len(entries)):
                pairs.append((entries[i], entries[i], lbl_to_id[c]))
        else:
            pairs.append((entries[0], entries[0], lbl_to_id[c]))

    emit_event({
        "event": "stage",
        "stage": "split_a",
        "message": f"开始训练 Split A 同字变化模型（{len(labels)} 类 / {len(pairs)} 训练对 / {epochs} 轮 / 设备 {device}）",
    }, stream)

    ref_xy_all = torch.tensor(np.stack([p[0]["xy"] for p in pairs]), device=device)
    ref_up_all = torch.tensor(np.stack([p[0]["up"] for p in pairs]), device=device)
    tgt_xy_all = torch.tensor(np.stack([p[1]["xy"] for p in pairs]), device=device)
    tgt_up_all = torch.tensor(np.stack([p[1]["up"] for p in pairs]), device=device)
    cls_all = torch.tensor([p[2] for p in pairs], dtype=torch.long, device=device)
    same_n_all = torch.tensor([1.0 if p[0]["n_strokes"] == p[1]["n_strokes"] else 0.0 for p in pairs], device=device)

    with torch.no_grad():
        tgt_r_fine = soft_rast_a(tgt_xy_all, tgt_up_all, grid_size=32, sigma=0.055)
        tgt_r_broad = soft_rast_a(tgt_xy_all, tgt_up_all, grid_size=32, sigma=0.115)

    model = StrokeVariationCVAE(num_classes=len(labels), d_embed=48, d_hidden=128, d_z=16).to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=1.8e-3, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=max(1, epochs), eta_min=1e-4)

    N = len(pairs)
    bs = 64
    t_start = time.time()
    report_every = max(1, epochs // 20)
    last_metrics = {}

    for ep in range(1, epochs + 1):
        model.train()
        perm = torch.randperm(N, device=device)
        beta_kl = 0.004 * min(1.0, ep / max(1.0, epochs * 0.3))
        tot_loss = tot_cham = tot_rast = 0.0
        nb = 0
        for s in range(0, N, bs):
            idx = perm[s:s + bs]
            r_xy, r_up = ref_xy_all[idx], ref_up_all[idx]
            t_xy, t_up = tgt_xy_all[idx], tgt_up_all[idx]
            c_id = cls_all[idx]
            same_n = same_n_all[idx]

            p_xy, p_up_l, mu, logvar = model(r_xy + torch.randn_like(r_xy) * 0.008, r_up, t_xy, t_up, c_id)
            p_up = torch.sigmoid(p_up_l)

            loss_cham = chamfer_a(p_xy, t_xy)
            if same_n.sum() > 0:
                m = same_n.view(-1, 1, 1)
                loss_pt = (F.smooth_l1_loss(p_xy, t_xy, reduction="none") * m).sum() / (m.sum() * SEQ_A * 2 + 1e-6)
                dp, dt = p_xy[:, 1:] - p_xy[:, :-1], t_xy[:, 1:] - t_xy[:, :-1]
                in_st = (1.0 - t_up[:, :-1]).unsqueeze(-1) * m
                loss_vel = (F.smooth_l1_loss(dp, dt, reduction="none") * in_st).sum() / (in_st.sum() * 2 + 1e-6)
                loss_up = (F.binary_cross_entropy_with_logits(p_up_l, t_up, reduction="none") * same_n.unsqueeze(-1)).sum() / (same_n.sum() * SEQ_A + 1e-6)
            else:
                loss_pt = loss_vel = loss_up = torch.tensor(0.0, device=device)

            loss_up_reg = F.binary_cross_entropy_with_logits(p_up_l, r_up)
            pr_f = soft_rast_a(p_xy, p_up, grid_size=32, sigma=0.055)
            pr_b = soft_rast_a(p_xy, p_up, grid_size=32, sigma=0.115)
            loss_rast = F.l1_loss(pr_f, tgt_r_fine[idx]) + 0.7 * F.l1_loss(pr_b, tgt_r_broad[idx])

            disp = p_xy - r_xy
            d2 = disp[:, 2:] - 2.0 * disp[:, 1:-1] + disp[:, :-2]
            cont = ((1.0 - r_up[:, :-2]) * (1.0 - r_up[:, 1:-1])).unsqueeze(-1)
            loss_smooth = (d2.pow(2) * cont).sum() / (cont.sum() * 2 + 1e-6)

            kl_dim = -0.5 * (1.0 + logvar - mu.pow(2) - logvar.exp())
            kl_loss = torch.clamp(kl_dim, min=0.05).sum(dim=-1).mean()

            loss = 2.5 * loss_cham + 1.8 * loss_pt + 2.0 * loss_vel + 2.8 * loss_rast + 1.2 * loss_up + 0.35 * loss_up_reg + 4.0 * loss_smooth + beta_kl * kl_loss
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()

            tot_loss += float(loss.item())
            tot_cham += float(loss_cham.item())
            tot_rast += float(loss_rast.item())
            nb += 1
        sched.step()

        if ep == 1 or ep % report_every == 0 or ep == epochs:
            elapsed = time.time() - t_start
            eta = (elapsed / ep) * (epochs - ep)
            last_metrics = {
                "loss": round(tot_loss / nb, 4),
                "chamfer": round(tot_cham / nb, 4),
                "raster": round(tot_rast / nb, 4),
            }
            emit_event({
                "event": "epoch",
                "stage": "split_a",
                "epoch": ep,
                "total": epochs,
                "eta_s": round(eta, 1),
                **last_metrics,
            }, stream)

    npz_path = out_dir / "split_a_np.npz"
    meta_path = out_dir / "split_a_meta.json"
    preview_path = out_dir / "preview_split_a.png"
    export_split_a_npz(model, labels, npz_path, meta_path)
    render_split_a_preview(model, by_lbl, labels, lbl_to_id, device, preview_path)
    return {"npz": npz_path, "meta": meta_path, "preview": preview_path, "metrics": last_metrics, "n_classes": len(labels)}


def train_split_b(r1_records: list, legacy_path: Path | None, mmah_path: Path,
                  epochs: int, device: torch.device, out_dir: Path, stream: bool):
    # Load MakeMeAHanzi priors
    mmah_raw = {}
    for line in mmah_path.read_text("utf8").splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        mmah_raw[obj["character"]] = obj["medians"]

    items = []
    seen_han = set()
    for rec in r1_records:
        ch = rec.get("label", "")
        if not is_han(ch) or ch not in mmah_raw or not rec.get("strokes"):
            continue
        xy, up, _ = resample_b([st["points"] for st in rec["strokes"]], NORM_R1, SEQ_B)
        items.append({"char": ch, "xy": xy, "up": up, "weight": 2.2})
        seen_han.add(ch)

    if legacy_path and legacy_path.exists():
        leg_recs = [json.loads(l) for l in legacy_path.read_text("utf8").splitlines()]
        src_hs = defaultdict(list)
        for r in leg_recs:
            if is_han(r["char"]):
                src_hs[r["source"]].append(float(r["bbox"][3] - r["bbox"][1]))
        src_sc = {s: float(np.median(hs)) for s, hs in src_hs.items()}
        for r in leg_recs:
            ch = r["char"]
            if not is_han(ch) or ch not in mmah_raw:
                continue
            xy, up, _ = resample_b([st["xy"] for st in r["strokes"]], src_sc[r["source"]], SEQ_B)
            items.append({"char": ch, "xy": xy, "up": up, "weight": 1.0})
            seen_han.add(ch)

    if len(items) < 20:
        raise RuntimeError(f"可用于 Split B 训练的汉字样本不足（仅 {len(items)} 份），请至少采集 20 份汉字样本。")

    # Precompute MakeMeAHanzi sequences for training chars + unseen preview chars
    preview_candidates = list("便携免安装桌面测试验证效果统")
    needed = seen_han | set(preview_candidates)
    priors = {}
    for ch in needed:
        if ch not in mmah_raw:
            continue
        sts = []
        for med in mmah_raw[ch]:
            arr = np.asarray(med, dtype=np.float32)
            arr[:, 1] = 900.0 - arr[:, 1]
            sts.append(arr)
        pxy, pup, ppr = resample_b(sts, MMAH_SCALE, SEQ_B)
        priors[ch] = {"xy": pxy, "up": pup, "prog": ppr}

    emit_event({
        "event": "stage",
        "stage": "split_b",
        "message": f"开始训练 Split B 未见汉字生成模型（{len(seen_han)} 种汉字 / {len(items)} 样本 / {epochs} 轮 / 设备 {device}）",
    }, stream)

    p_xy_all = torch.tensor(np.stack([priors[it["char"]]["xy"] for it in items]), device=device)
    p_up_all = torch.tensor(np.stack([priors[it["char"]]["up"] for it in items]), device=device)
    p_pr_all = torch.tensor(np.stack([priors[it["char"]]["prog"] for it in items]), device=device)
    t_xy_all = torch.tensor(np.stack([it["xy"] for it in items]), device=device)
    t_up_all = torch.tensor(np.stack([it["up"] for it in items]), device=device)
    w_all = torch.tensor([it["weight"] for it in items], dtype=torch.float32, device=device)

    with torch.no_grad():
        tgt_r_fine = soft_rast_b(t_xy_all, t_up_all, grid_size=32, sigma=0.055)
        tgt_r_broad = soft_rast_b(t_xy_all, t_up_all, grid_size=32, sigma=0.115)

    model = StrokePriorToPersonalCVAE(d_hidden=128, d_z=16).to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=1.5e-3, weight_decay=2e-4)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=max(1, epochs), eta_min=1e-4)

    N = len(items)
    bs = 64
    t_start = time.time()
    report_every = max(1, epochs // 20)
    last_metrics = {}

    for ep in range(1, epochs + 1):
        model.train()
        perm = torch.randperm(N, device=device)
        beta_kl = 0.008 * min(1.0, ep / max(1.0, epochs * 0.3))
        tot_loss = tot_cham = tot_rast = 0.0
        nb = 0
        for s in range(0, N, bs):
            idx = perm[s:s + bs]
            pxy, pup, ppr = p_xy_all[idx], p_up_all[idx], p_pr_all[idx]
            txy, tup, w = t_xy_all[idx], t_up_all[idx], w_all[idx]

            pxy_in = pxy * torch.empty(len(idx), 1, 2, device=device).uniform_(0.94, 1.06) if random.random() < 0.5 else pxy
            pred_xy, pred_up_l, mu, logvar = model(pxy_in, pup, ppr, txy, tup)
            pred_up = torch.sigmoid(pred_up_l)

            loss_cham = chamfer_b(pred_xy, txy, weights=w)
            pr_f = soft_rast_b(pred_xy, pred_up, grid_size=32, sigma=0.055)
            pr_b = soft_rast_b(pred_xy, pred_up, grid_size=32, sigma=0.115)
            w4 = w.view(-1, 1, 1, 1)
            loss_rast = (((pr_f - tgt_r_fine[idx]).abs() * w4).mean() + 0.75 * ((pr_b - tgt_r_broad[idx]).abs() * w4).mean()) / w.mean()

            disp = pred_xy - pxy_in
            d2 = disp[:, 2:] - 2.0 * disp[:, 1:-1] + disp[:, :-2]
            cont2 = ((1.0 - pup[:, :-2]) * (1.0 - pup[:, 1:-1])).unsqueeze(-1)
            loss_smooth = (d2.pow(2) * cont2).sum() / (cont2.sum() * 2 + 1e-6)

            in_st = (1.0 - pup[:, :-1]).unsqueeze(-1)
            loss_rel = (((pred_xy[:, 1:] - pred_xy[:, :-1]) - (pxy_in[:, 1:] - pxy_in[:, :-1])).pow(2) * in_st).sum() / (in_st.sum() * 2 + 1e-6)

            kl_dim = -0.5 * (1.0 + logvar - mu.pow(2) - logvar.exp())
            kl_loss = torch.clamp(kl_dim, min=0.06).sum(dim=-1).mean()

            loss = 2.6 * loss_cham + 3.2 * loss_rast + 5.0 * loss_smooth + 2.4 * loss_rel + beta_kl * kl_loss
            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            opt.step()

            tot_loss += float(loss.item())
            tot_cham += float(loss_cham.item())
            tot_rast += float(loss_rast.item())
            nb += 1
        sched.step()

        if ep == 1 or ep % report_every == 0 or ep == epochs:
            elapsed = time.time() - t_start
            eta = (elapsed / ep) * (epochs - ep)
            last_metrics = {
                "loss": round(tot_loss / nb, 4),
                "chamfer": round(tot_cham / nb, 4),
                "raster": round(tot_rast / nb, 4),
            }
            emit_event({
                "event": "epoch",
                "stage": "split_b",
                "epoch": ep,
                "total": epochs,
                "eta_s": round(eta, 1),
                **last_metrics,
            }, stream)

    npz_path = out_dir / "split_b_np.npz"
    preview_path = out_dir / "preview_split_b.png"
    export_split_b_npz(model, npz_path)
    unseen_preview = [c for c in preview_candidates if c not in seen_han] or preview_candidates
    render_split_b_preview(model, priors, unseen_preview, device, preview_path)
    return {"npz": npz_path, "preview": preview_path, "metrics": last_metrics, "n_han": len(seen_han)}


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="Unified streaming handwriting CVAE training pipeline.")
    parser.add_argument("--samples", required=True, help="Path to exported samples.jsonl")
    parser.add_argument("--res-root", required=True, help="Read-only resource root (contains library, priors, base models)")
    parser.add_argument("--out-root", required=True, help="Writable user root (for trained_models/ and profiles/)")
    parser.add_argument("--profile-id", required=True, help="Alphanumeric profile identifier")
    parser.add_argument("--profile-name", required=True, help="Human-readable display name")
    parser.add_argument("--mode", choices=("both", "split_a", "split_b"), default="split_a")
    parser.add_argument("--epochs-a", type=int, default=220)
    parser.add_argument("--epochs-b", type=int, default=180)
    parser.add_argument("--use-legacy", type=int, choices=(0, 1), default=0)
    parser.add_argument("--progress-jsonl", action="store_true")
    args = parser.parse_args()

    t0 = time.time()
    torch.manual_seed(42)
    np.random.seed(42)
    random.seed(42)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    dev_name = torch.cuda.get_device_name(0) if device.type == "cuda" else "CPU"
    emit_event({
        "event": "stage",
        "stage": "init",
        "message": f"训练后端初始化完成：PyTorch {torch.__version__} · {dev_name}",
        "device": str(device),
        "device_name": dev_name,
    }, args.progress_jsonl)

    samples_path = Path(args.samples).resolve()
    res_root = Path(args.res_root).resolve()
    out_root = Path(args.out_root).resolve()
    if not samples_path.exists():
        raise FileNotFoundError(f"未找到训练样本文件：{samples_path}")

    r1_records = [json.loads(l) for l in samples_path.read_text("utf8").splitlines() if l.strip()]
    if not r1_records:
        raise RuntimeError("samples.jsonl 为空，请先完成手写采集并导出。")

    model_dir = out_root / "trained_models" / args.profile_id
    profiles_dir = out_root / "profiles"
    model_dir.mkdir(parents=True, exist_ok=True)
    profiles_dir.mkdir(parents=True, exist_ok=True)

    # Copy training samples snapshot into model_dir so the trained profile stays self-contained
    snap_samples = model_dir / "samples.jsonl"
    snap_samples.write_text(samples_path.read_text("utf8"), encoding="utf8")

    # Optional default asset paths only if present in res_root (sanitized Release omits personal data)
    assets = {
        "round1_jsonl": str(snap_samples.resolve()),
        "mmah_graphics": str((res_root / "experiments/priors/makemeahanzi/graphics.txt").resolve()),
        "paper_ruled": str((res_root / "assets/paper_ruled.png").resolve()),
    }
    if args.use_legacy and (res_root / "library/glyphs.jsonl").is_file():
        assets["legacy_jsonl"] = str((res_root / "library/glyphs.jsonl").resolve())
    if args.mode in ("both", "split_b") and not Path(assets["mmah_graphics"]).is_file():
        raise FileNotFoundError("Split B 需要 MakeMeAHanzi。请按使用指南安装笔顺数据，或选择仅训练 Split A。")

    previews = []
    summary = {"device": dev_name, "mode": args.mode}

    if args.mode in ("both", "split_a"):
        res_a = train_split_a(r1_records, args.epochs_a, device, model_dir, args.progress_jsonl)
        assets["split_a_npz"] = str(res_a["npz"].resolve())
        assets["split_a_meta"] = str(res_a["meta"].resolve())
        previews.append({"title": "Split A 同字变化预览", "path": str(res_a["preview"].resolve())})
        summary["split_a"] = res_a["metrics"]

    if args.mode in ("both", "split_b"):
        leg_p = (res_root / "library/glyphs.jsonl") if args.use_legacy else None
        mmah_p = res_root / "experiments/priors/makemeahanzi/graphics.txt"
        res_b = train_split_b(r1_records, leg_p, mmah_p, args.epochs_b, device, model_dir, args.progress_jsonl)
        assets["split_b_npz"] = str(res_b["npz"].resolve())
        previews.append({"title": "Split B 未见汉字预览", "path": str(res_b["preview"].resolve())})
        summary["split_b"] = res_b["metrics"]

    elapsed = round(time.time() - t0, 1)
    summary["elapsed_s"] = elapsed

    profile_obj = {
        "id": args.profile_id,
        "name": args.profile_name,
        "description": f"自定义训练模型（{args.mode} · {dev_name} · 用时 {elapsed}s · 样本 {len(r1_records)} 份）",
        "engine": "render_v2",
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "defaults": {
            "pen_px": 3.6,
            "han_gap": 4.2,
            "jitter": 1.0,
            "dot_period": True,
            "paper": "ruled",
            "seed": 810,
        },
        "assets": assets,
        "training_summary": summary,
    }
    profile_file = profiles_dir / f"{args.profile_id}.json"
    profile_file.write_text(json.dumps(profile_obj, ensure_ascii=False, indent=2), encoding="utf8")

    emit_event({
        "event": "done",
        "elapsed_s": elapsed,
        "profile_path": str(profile_file.resolve()),
        "profile": profile_obj,
        "previews": previews,
        "summary": summary,
    }, args.progress_jsonl)
    if device.type == "cuda":
        torch.cuda.synchronize()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
