"""Render text and inline LaTeX via MathJax layout and local font or stroke profiles."""
from collections import Counter, defaultdict, OrderedDict
from dataclasses import dataclass
from pathlib import Path
from zipfile import ZipFile
import argparse
import gc
import hashlib
import json
import math
import random
import re
import subprocess
import sys
import time
import unicodedata

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from sketch import PLOT_STYLES, sketch
from blocks import layout_blocks
from native_models import select_decoder
from numpy_models import (
    NumpySplitACVAE,
    NumpySplitBCVAE,
    resample_strokes_np,
    seq_to_strokes_np,
)

CVAE_A_LEN = 96
CVAE_B_LEN = 112
NORM_SCALE_R1 = 33.0
MMAH_SCALE = 760.0

PAPER_RULED_PNG = ROOT / "assets/paper_ruled.png"

W, H = 1668, 2157
BLUE = (0, 122, 255)
AA = 4

# Layout defaults
H_REF = 36.0
PEN_PX = 3.6
HAN_GAP = 4.2
CAL_BASE_SCALE = 0.0345

CHAR_ALIAS = {
    "⟹": "⇒",
    "−": "-",
    "∣": "|",
    "。": ".",
    " \u0307": "⋅",
    "˙": "⋅",
    "\u0307": "⋅",
    " \u0308": "¨",
    "\u0308": "¨",
    " \u0304": "-",
    "¯": "-",
    "\u0304": "-",
}

PROCEDURAL_SHAPES = {"|", "∘", "、", ";", "rect", "∥", "...", "⋅", "¨"}
FLAT_MATH_CHARS = {"-", "−", "="}
TALL_DELIM_CHARS = {"(", ")", "[", "]", "{", "}", "|"}

DELIM_PIECE_TO_BASE = {
    "⎧": "{", "⎨": "{", "⎩": "{", "⎪": "{",
    "⎫": "}", "⎬": "}", "⎭": "}",
    "⎛": "(", "⎜": "(", "⎝": "(",
    "⎞": ")", "⎟": ")", "⎠": ")",
    "⎡": "[", "⎢": "[", "⎣": "[",
    "⎤": "]", "⎥": "]", "⎦": "]",
}
DELIM_EXTENSION_PIECES = {"⎪", "⎜", "⎟", "⎢", "⎥"}


def is_han(c: str) -> bool:
    return len(c) == 1 and "\u4e00" <= c <= "\u9fff"


@dataclass
class CenterlineGlyph:
    char: str
    origin: str          # "cvae_a", "round1", "legacy", "cvae_b_unseen", "kaiti_builtin"
    strokes: list        # list of (N, 2) float arrays centered at (0, 0) in page px
    w: float
    h: float
    bitmap: Image.Image | None = None


def parse_hex_color(hex_str: str | None, fallback: tuple[int, int, int] = BLUE) -> tuple[int, int, int]:
    if not hex_str:
        return fallback
    s = str(hex_str).strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        return fallback
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
    except ValueError:
        return fallback


class KaitiFontProvider:
    """Renders crisp regular-script (Kaiti) & math fallback glyphs as high-res alpha bitmaps."""

    def __init__(self, jitter: float = 0.35):
        self.jitter = max(0.0, float(jitter))
        self._font_size = 160
        self._fonts = self._load_fonts(self._font_size)
        self._cache: dict[str, tuple[Image.Image, float, float]] = {}

    @staticmethod
    def _load_fonts(size: int) -> tuple[list[ImageFont.FreeTypeFont], list[ImageFont.FreeTypeFont]]:
        def _try(paths):
            out = []
            for path in paths:
                if Path(path).exists():
                    try:
                        out.append(ImageFont.truetype(path, size))
                    except Exception:
                        pass
            return out

        cjk_fonts = _try([
            "C:/Windows/Fonts/simkai.ttf",
            "C:/Windows/Fonts/STKAITI.TTF",
            "C:/Windows/Fonts/msyh.ttc",
        ])
        math_fonts = _try([
            "C:/Windows/Fonts/cambria.ttc",
            "C:/Windows/Fonts/seguisym.ttf",
            "C:/Windows/Fonts/times.ttf",
            "C:/Windows/Fonts/msyh.ttc",
            "C:/Windows/Fonts/simkai.ttf",
        ])
        if not cjk_fonts:
            cjk_fonts = math_fonts or [ImageFont.load_default()]
        if not math_fonts:
            math_fonts = cjk_fonts
        return cjk_fonts + [f for f in math_fonts if f not in cjk_fonts], math_fonts

    def _pick_font_and_crop(self, ch: str) -> tuple[Image.Image, float, float]:
        if ch in self._cache:
            return self._cache[ch]
        canvas_sz = self._font_size * 3
        cjk_list, math_list = self._fonts
        use_math = any(
            ord(x) > 127 and not is_han(x) and x not in "，。、；：？！（）【】《》“”‘’—…·"
            for x in ch
        )
        font_order = math_list if use_math else cjk_list
        best_crop = None
        for font in font_order:
            img = Image.new("L", (canvas_sz, canvas_sz), 0)
            dr = ImageDraw.Draw(img)
            dr.text((self._font_size, self._font_size), ch, fill=255, font=font)
            bbox = img.getbbox()
            if not bbox:
                continue
            crop = img.crop(bbox)
            arr = np.asarray(crop, dtype=np.uint8)
            h0, w0 = arr.shape
            # Skip .notdef hollow rectangle glyphs
            if h0 > 12 and w0 > 8:
                border = (arr[:2, :].mean() > 90 and arr[-2:, :].mean() > 90
                          and arr[:, :2].mean() > 90 and arr[:, -2:].mean() > 90)
                center = arr[h0 // 4 : (3 * h0) // 4, w0 // 4 : (3 * w0) // 4].mean()
                if border and center < 20 and ch not in "口回日田目国四":
                    continue
            best_crop = crop
            break

        if best_crop is None:
            best_crop = Image.new("L", (24, 24), 0)
            ImageDraw.Draw(best_crop).ellipse((4, 4, 20, 20), fill=255)

        cw, ch_px = best_crop.size
        # Scale tight glyph height into unified H_REF page pixel units
        if is_han(ch):
            # Reference Kaiti Han body height at font_size=160 is ~128px -> map cleanly to H_REF=36px
            scale = H_REF / 126.0
        elif ch in ".,;:":
            scale = H_REF / 130.0
        elif ch in "-=−+×÷<>≤≥≈≠±":
            scale = H_REF / 138.0
        else:
            scale = H_REF / 132.0
        w_pg = max(2.0, cw * scale)
        h_pg = max(2.0, ch_px * scale)
        res = (best_crop, w_pg, h_pg)
        self._cache[ch] = res
        return res

    def make_glyph(self, ch: str, rng: random.Random) -> CenterlineGlyph:
        crop, w_pg, h_pg = self._pick_font_and_crop(ch)
        img = crop
        if self.jitter > 0.01 and (is_han(ch) or ch.isalnum()):
            angle = rng.uniform(-1.9, 1.9) * min(1.0, self.jitter)
            sx = rng.uniform(0.965, 1.035) if self.jitter >= 0.4 else 1.0
            sy = rng.uniform(0.965, 1.035) if self.jitter >= 0.4 else 1.0
            if abs(angle) > 0.15:
                rot = img.rotate(angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=0)
                bb = rot.getbbox()
                if bb:
                    img = rot.crop(bb)
            w_pg *= sx
            h_pg *= sy
        return CenterlineGlyph(ch, "kaiti_builtin", [], max(1.5, w_pg), max(1.5, h_pg), bitmap=img)


def apply_mild_natural_variation(strokes: list, rng: random.Random) -> tuple[list, float, float]:
    """Apply subtle, aspect-faithful wrist variation to single-copy glyphs to avoid mechanical repeats."""
    sx = rng.uniform(0.965, 1.035)
    sy = rng.uniform(0.965, 1.035)
    slant = rng.uniform(-0.028, 0.028)
    theta = rng.uniform(-0.022, 0.022)
    ct, st_sin = math.cos(theta), math.sin(theta)
    out = []
    for arr in strokes:
        p = arr.copy()
        # Subtle per-stroke low-frequency arc bend
        n = len(p)
        if n >= 3:
            t = np.linspace(0.0, math.pi, n)
            bx = rng.uniform(-0.65, 0.65) * np.sin(t)
            by = rng.uniform(-0.65, 0.65) * np.sin(t)
            p[:, 0] += bx
            p[:, 1] += by
        x = p[:, 0] * sx + p[:, 1] * slant * sy
        y = p[:, 1] * sy
        rx = x * ct - y * st_sin
        ry = x * st_sin + y * ct
        out.append(np.stack([rx, ry], axis=1))
    all_p = np.concatenate(out, axis=0)
    cx = (all_p[:, 0].min() + all_p[:, 0].max()) / 2.0
    cy = (all_p[:, 1].min() + all_p[:, 1].max()) / 2.0
    centered = [s - [cx, cy] for s in out]
    w = max(0.5, float(all_p[:, 0].max() - all_p[:, 0].min()))
    h = max(0.5, float(all_p[:, 1].max() - all_p[:, 1].min()))
    return centered, w, h


class UnifiedGlyphEngine:
    """Produces unified personal centerline glyphs (Split A/B CVAEs, Round 1, Legacy) or built-in Kaiti."""

    def __init__(self, seed: int = 42, assets: dict | None = None, base_root: Path | None = None,
                 engine_mode: str = "personal", jitter: float = 1.0):
        self.base_root = base_root or ROOT
        self.engine_mode = engine_mode
        self.kaiti = KaitiFontProvider(jitter=jitter)
        self.predictions = OrderedDict()
        self.reset_job(seed, jitter)

        a = assets or {}
        r1_raw = a.get("round1_jsonl")
        leg_raw = a.get("legacy_jsonl")
        a_npz_raw = a.get("split_a_npz")
        a_meta_raw = a.get("split_a_meta")
        b_npz_raw = a.get("split_b_npz")
        mmah_raw = a.get("mmah_graphics", "experiments/priors/makemeahanzi/graphics.txt")

        r1_path = (self.base_root / r1_raw) if r1_raw else None
        leg_path = (self.base_root / leg_raw) if leg_raw else None
        a_npz_path = (self.base_root / a_npz_raw) if a_npz_raw else None
        a_meta_path = (self.base_root / a_meta_raw) if a_meta_raw else None
        self.b_npz_path = (self.base_root / b_npz_raw) if b_npz_raw else None
        self.mmah_path = (self.base_root / mmah_raw) if mmah_raw else (self.base_root / "experiments/priors/makemeahanzi/graphics.txt")

        self.model_a = None
        self.a_lbl_to_id = {}
        self.cvae_a_refs = defaultdict(list)
        self.round1_pool = defaultdict(list)
        self.legacy_pool = defaultdict(list)
        self.model_b = None
        self.mmah_cache = None

        if self.engine_mode == "kaiti":
            return

        r1 = [json.loads(l) for l in r1_path.read_text("utf8").splitlines() if l.strip()] if r1_path and r1_path.is_file() else []
        leg = [json.loads(l) for l in leg_path.read_text("utf8").splitlines() if l.strip()] if leg_path and leg_path.is_file() else []

        if r1:
            r1_han_hs = [
                float(np.ptp(np.concatenate([np.asarray(st["points"], float)[:, :2] for st in rec["strokes"]]), axis=0)[1])
                for rec in r1 if rec.get("mode") in ("han", "freq") and rec.get("strokes")
            ]
            if not r1_han_hs:
                r1_han_hs = [
                    float(np.ptp(np.concatenate([np.asarray(st["points"], float)[:, :2] for st in rec["strokes"]]), axis=0)[1])
                    for rec in r1 if rec.get("strokes")
                ]
            self.r1_scale = H_REF / max(1.0, float(np.median(r1_han_hs)))
        else:
            self.r1_scale = H_REF / NORM_SCALE_R1

        if a_npz_path and a_npz_path.is_file() and a_meta_path and a_meta_path.is_file():
            self.model_a = select_decoder(NumpySplitACVAE(a_npz_path, a_meta_path))
            self.a_lbl_to_id = self.model_a.lbl_to_id

        for rec in r1:
            if len(rec.get("label", "")) != 1 or not rec.get("strokes"):
                continue
            c_alias = CHAR_ALIAS.get(rec["label"], rec["label"])
            raw_pts = [st["points"] for st in rec["strokes"]]
            if self.model_a is not None and rec["label"] in self.a_lbl_to_id:
                xy, up, _ = resample_strokes_np(raw_pts, NORM_SCALE_R1, CVAE_A_LEN)
                self.cvae_a_refs[c_alias].append((rec["label"], xy, up))
            sts = [np.asarray(st["points"], float)[:, :2] for st in rec["strokes"]]
            all_p = np.concatenate(sts, axis=0)
            cx, cy = (all_p[:, 0].min() + all_p[:, 0].max()) / 2.0, (all_p[:, 1].min() + all_p[:, 1].max()) / 2.0
            scaled = [(s - [cx, cy]) * self.r1_scale for s in sts]
            gw = max(0.5, float(all_p[:, 0].max() - all_p[:, 0].min()) * self.r1_scale)
            gh = max(0.5, float(all_p[:, 1].max() - all_p[:, 1].min()) * self.r1_scale)
            self.round1_pool[c_alias].append((rec["id"], scaled, gw, gh))

        if leg:
            leg_han_hs = defaultdict(list)
            for rec in leg:
                if is_han(rec["char"]):
                    leg_han_hs[rec["source"]].append(float(rec["bbox"][3] - rec["bbox"][1]))
            leg_scales = {src: H_REF / float(np.median(hs)) for src, hs in leg_han_hs.items() if hs}
            for rec in leg:
                if rec["source"] not in leg_scales:
                    continue
                sc = leg_scales[rec["source"]]
                sts = [np.asarray(st["xy"], float) for st in rec["strokes"]]
                all_p = np.concatenate(sts, axis=0)
                cx, cy = (all_p[:, 0].min() + all_p[:, 0].max()) / 2.0, (all_p[:, 1].min() + all_p[:, 1].max()) / 2.0
                scaled = [(s - [cx, cy]) * sc for s in sts]
                gw = max(0.5, float(all_p[:, 0].max() - all_p[:, 0].min()) * sc)
                gh = max(0.5, float(all_p[:, 1].max() - all_p[:, 1].min()) * sc)
                c_alias = CHAR_ALIAS.get(rec["char"], rec["char"])
                self.legacy_pool[c_alias].append((rec["id"], scaled, gw, gh))

    def reset_job(self, seed, jitter):
        self.rng = random.Random(seed)
        self.np_rng = np.random.default_rng(seed)
        self.kaiti.jitter = max(0.0, float(jitter))
        self.kaiti._cache.clear()
        self.cvae_a_bank = {}
        self.last_idx = {}
        self.origin_counts = Counter()
        self.unseen_chars = Counter()
        self.cache_hits = self.cache_misses = 0
        self.inference_seconds = 0.0

    def _predict(self, model, char, z, *inputs):
        # References are fixed per engine and character. Always draw z first,
        # including on a hit, to preserve the RNG sequence for later glyphs.
        key = (model, char, z.tobytes())
        if key in self.predictions:
            self.cache_hits += 1
            self.predictions.move_to_end(key)
        else:
            self.cache_misses += 1
            started = time.perf_counter()
            self.predictions[key] = model.decode_batch(*inputs, z)
            self.inference_seconds += time.perf_counter() - started
            if len(self.predictions) > 1024:
                self.predictions.popitem(last=False)
        return self.predictions[key]

    def _ensure_split_b(self):
        if self.model_b is not None:
            return
        medians = {}
        for line in self.mmah_path.read_text("utf8").splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            medians[obj["character"]] = obj["medians"]
        self.model_b = select_decoder(NumpySplitBCVAE(self.b_npz_path))
        self.mmah_cache = medians

    def _generate_unseen_han(self, ch: str) -> CenterlineGlyph:
        if not self.b_npz_path or not self.b_npz_path.is_file() or not self.mmah_path.exists():
            self.origin_counts["kaiti_builtin"] += 1
            return self.kaiti.make_glyph(ch, self.rng)
        self._ensure_split_b()
        if ch not in self.mmah_cache:
            self.origin_counts["kaiti_builtin"] += 1
            return self.kaiti.make_glyph(ch, self.rng)
        strokes = []
        for med in self.mmah_cache[ch]:
            arr = np.asarray(med, dtype=np.float32)
            arr[:, 1] = 900.0 - arr[:, 1]
            strokes.append(arr)
        xy, up, prog = resample_strokes_np(strokes, MMAH_SCALE, CVAE_B_LEN)
        z = self.np_rng.normal(0.0, 0.75, size=(1, self.model_b.d_z)).astype(np.float32)
        pred_xy, pred_up = self._predict(self.model_b, ch, z, xy[None], up[None], prog[None])
        sts_norm = seq_to_strokes_np(pred_xy[0], pred_up[0], up_thresh=0.5)
        all_p = np.concatenate(sts_norm, axis=0) * H_REF
        cx = (all_p[:, 0].min() + all_p[:, 0].max()) / 2.0
        cy = (all_p[:, 1].min() + all_p[:, 1].max()) / 2.0
        sts_px = [st * H_REF - [cx, cy] for st in sts_norm]
        w = max(0.5, float(all_p[:, 0].max() - all_p[:, 0].min()))
        h = max(0.5, float(all_p[:, 1].max() - all_p[:, 1].min()))
        self.origin_counts["cvae_b_unseen"] += 1
        self.unseen_chars[ch] += 1
        return CenterlineGlyph(ch, "cvae_b_unseen", sts_px, w, h)

    def get_glyph(self, raw_char: str) -> CenterlineGlyph:
        c = CHAR_ALIAS.get(raw_char, raw_char)

        if self.engine_mode == "kaiti":
            self.origin_counts["kaiti_builtin"] += 1
            return self.kaiti.make_glyph(c, self.rng)

        # 1. Multi-copy Round 1 labels -> Split A CVAE dynamic trajectory generation
        if c in self.cvae_a_refs:
            if c not in self.cvae_a_bank:
                refs = self.cvae_a_refs[c]
                n_var = 16
                r_xys, r_ups, c_ids = [], [], []
                for k_i in range(n_var):
                    orig_lbl, xy, up = refs[k_i % len(refs)]
                    r_xys.append(xy)
                    r_ups.append(up)
                    c_ids.append(self.a_lbl_to_id[orig_lbl])
                z = self.np_rng.normal(0.0, 0.90, size=(n_var, self.model_a.d_z)).astype(np.float32)
                xy_all, up_all = self._predict(
                    self.model_a, c, z, np.stack(r_xys), np.stack(r_ups), np.asarray(c_ids, dtype=np.int64)
                )
                bank = []
                for k_i in range(n_var):
                    sts_norm = seq_to_strokes_np(xy_all[k_i], up_all[k_i], up_thresh=0.5)
                    all_p = np.concatenate(sts_norm, axis=0) * H_REF
                    cx = (all_p[:, 0].min() + all_p[:, 0].max()) / 2.0
                    cy = (all_p[:, 1].min() + all_p[:, 1].max()) / 2.0
                    sts_px = [st * H_REF - [cx, cy] for st in sts_norm]
                    w = max(0.5, float(all_p[:, 0].max() - all_p[:, 0].min()))
                    h = max(0.5, float(all_p[:, 1].max() - all_p[:, 1].min()))
                    bank.append((sts_px, w, h))
                self.cvae_a_bank[c] = bank

            bank = self.cvae_a_bank[c]
            idx = self.rng.randrange(len(bank))
            if len(bank) > 1 and idx == self.last_idx.get(("a", c)):
                idx = (idx + 1) % len(bank)
            self.last_idx[("a", c)] = idx
            sts_px, w, h = bank[idx]
            # Add subtle per-occurrence scale/tilt variation so even >16 repeats stay fresh
            if is_han(c) or self.rng.random() < 0.65:
                sts_px, w, h = apply_mild_natural_variation(sts_px, self.rng)
            self.origin_counts["cvae_a"] += 1
            return CenterlineGlyph(c, "cvae_a", sts_px, w, h)

        # 2. Single-copy Round 1 Chinese characters (includes all 15 old missing chars like 敛/圆)
        if c in self.round1_pool:
            _, sts, _, _ = self.round1_pool[c][0]
            varied, w, h = apply_mild_natural_variation(sts, self.rng)
            self.origin_counts["round1_varied"] += 1
            return CenterlineGlyph(c, "round1_varied", varied, w, h)

        # 3. Legacy personal centerline library
        if c in self.legacy_pool:
            pool = self.legacy_pool[c]
            idx = self.rng.randrange(len(pool))
            if len(pool) > 1 and idx == self.last_idx.get(("l", c)):
                idx = (idx + 1) % len(pool)
            self.last_idx[("l", c)] = idx
            _, sts, gw, gh = pool[idx]
            if is_han(c):
                sts, gw, gh = apply_mild_natural_variation(sts, self.rng)
            self.origin_counts["legacy"] += 1
            return CenterlineGlyph(c, "legacy", sts, gw, gh)

        # 4. Unseen Chinese character -> Split B zero-shot vector-prior CVAE
        if is_han(c):
            return self._generate_unseen_han(c)

        # 5. Graceful fallback to built-in Kaiti/Math font for rare punctuation or symbols
        self.origin_counts["kaiti_builtin"] += 1
        return self.kaiti.make_glyph(c, self.rng)


def draw_centerline_stroke(draw: ImageDraw.ImageDraw, pts, pen_px: float, aa: int = AA, color=255):
    if len(pts) == 0:
        return
    scaled = [(round(float(x) * aa), round(float(y) * aa)) for x, y in pts]
    pw = max(2, round(pen_px * aa))
    r = (pw - 1) / 2.0
    if len(scaled) == 1 or all(p == scaled[0] for p in scaled):
        x, y = scaled[0]
        draw.ellipse((x - r, y - r, x + r, y + r), fill=color)
        return
    draw.line(scaled, fill=color, width=pw, joint="curve")
    for x, y in (scaled[0], scaled[-1]):
        draw.ellipse((x - r, y - r, x + r, y + r), fill=color)


def merge_delim_pieces(glyphs: list) -> list:
    pieces, normal = [], []
    for g in glyphs:
        if g["char"] in DELIM_PIECE_TO_BASE:
            pieces.append(g)
        else:
            normal.append(g)
    if not pieces:
        return glyphs
    pieces.sort(key=lambda g: (g["x"] + g["w"] / 2.0, g["y"]))
    clusters = []
    for p in pieces:
        pcx = p["x"] + p["w"] / 2.0
        placed = False
        for cl in clusters:
            cl_cx = float(np.mean([q["x"] + q["w"] / 2.0 for q in cl]))
            bases = {DELIM_PIECE_TO_BASE[q["char"]] for q in cl if q["char"] not in DELIM_EXTENSION_PIECES}
            p_base = DELIM_PIECE_TO_BASE[p["char"]]
            compat = (p["char"] in DELIM_EXTENSION_PIECES) or (not bases) or (p_base in bases)
            if abs(pcx - cl_cx) < 420.0 and compat:
                cl.append(p)
                placed = True
                break
        if not placed:
            clusters.append([p])
    merged = list(normal)
    for cl in clusters:
        non_ext = [DELIM_PIECE_TO_BASE[q["char"]] for q in cl if q["char"] not in DELIM_EXTENSION_PIECES]
        base_char = non_ext[0] if non_ext else DELIM_PIECE_TO_BASE[cl[0]["char"]]
        x0 = min(q["x"] for q in cl)
        y0 = min(q["y"] for q in cl)
        x1 = max(q["x"] + q["w"] for q in cl)
        y1 = max(q["y"] + q["h"] for q in cl)
        merged.append({"char": base_char, "code": None, "x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0, "top": cl[0].get("top", "math")})
    merged.sort(key=lambda g: g["x"])
    return merged


def calibrate_mathjax_glyphs(glyphs: list) -> list:
    """Apply Step 3 structural calibration (sum/int limits, fraction spacing, radical vinculum)."""
    out = [dict(g) for g in glyphs]
    radicals = [g for g in out if g["char"] == "√"]
    frac_bars = []
    for g in out:
        if g["char"] != "rect":
            continue
        is_vinc = any(abs(g["x"] - (r["x"] + r["w"])) < 180 and abs(g["y"] - r["y"]) < 160 for r in radicals)
        g["_is_vinculum"] = is_vinc
        if not is_vinc:
            frac_bars.append(g)

    for op in out:
        if op["char"] == "∑" and op["h"] > 1050:
            old_top, old_bot = op["y"], op["y"] + op["h"]
            old_cy = (old_top + old_bot) / 2.0
            op["h"] *= 0.76
            op["y"] = old_cy - op["h"] / 2.0
            new_top, new_bot = op["y"], op["y"] + op["h"]
            op_x0, op_x1 = op["x"] - 260, op["x"] + op["w"] + 260
            for g in out:
                if g is op:
                    continue
                gcx = g["x"] + g["w"] / 2.0
                if not (op_x0 <= gcx <= op_x1):
                    continue
                if g["y"] + g["h"] <= old_top + 80:
                    g["y"] += (new_top - old_top) + 120.0
                elif g["y"] >= old_bot - 80:
                    g["y"] += (new_bot - old_bot) - 160.0

    for op in out:
        if op["char"] == "∫" and op["h"] > 1500:
            old_top, old_bot = op["y"], op["y"] + op["h"]
            old_cy = (old_top + old_bot) / 2.0
            op["h"] *= 0.68
            op["y"] = old_cy - op["h"] / 2.0
            lim_x0, lim_x1 = op["x"] + op["w"] * 0.4, op["x"] + op["w"] + 1600
            for g in out:
                if g is op:
                    continue
                gcx = g["x"] + g["w"] / 2.0
                if not (lim_x0 <= gcx <= lim_x1):
                    continue
                gcy = g["y"] + g["h"] / 2.0
                if g["y"] + g["h"] < -650 or g["y"] > 350:
                    g["y"] = old_cy + (gcy - old_cy) * 0.72 - g["h"] / 2.0

    for bar in frac_bars:
        bx0, bx1 = bar["x"] - 80, bar["x"] + bar["w"] + 80
        num_gs, den_gs = [], []
        for g in out:
            if g is bar or g["char"] == "rect":
                continue
            gcx = g["x"] + g["w"] / 2.0
            if not (bx0 <= gcx <= bx1):
                continue
            if g["y"] + g["h"] <= bar["y"] + 40:
                num_gs.append(g)
            elif g["y"] >= bar["y"] + bar["h"] - 40:
                den_gs.append(g)
        if num_gs:
            gap = bar["y"] - max(g["y"] + g["h"] for g in num_gs)
            if gap > 160:
                shift = min(gap - 135, 160)
                for g in num_gs:
                    g["y"] += shift
        if den_gs:
            gap = min(g["y"] for g in den_gs) - (bar["y"] + bar["h"])
            if gap > 160:
                shift = min(gap - 135, 160)
                for g in den_gs:
                    g["y"] -= shift
    return out


def figure_placement(boxes, row, previous_bottom):
    """Try a figure at full size, then use the remaining page height if still legible."""
    _, part, _, y, _, height, *_ = boxes[0]
    first_top = previous_bottom + 30
    top = max(first_top, 182 + row * 91.64 + y)
    if top + height <= H - 15:
        return top - y, 1.0
    # Use the space above the next ruled line before shrinking. Leave half a
    # line below a resized drawing so its ticks don't sit against the page edge.
    if first_top + height <= H - 15:
        return first_top - y, 1.0
    scale = (H - 48 - first_top) / height
    if scale < part["min_scale"]:
        return None
    return first_top - y, scale


def scale_figure(boxes, factor):
    """Scale strokes, labels and math together about the top centre of the ink bounds."""
    if factor == 1:
        return boxes
    _, _, x, top, width, *_ = boxes[0]
    centre = x + width / 2
    return [(kind, obj, centre + (cx-centre)*factor, top + (cy-top)*factor,
             w*factor, h*factor, sx*factor, sy*factor, extra)
            for kind, obj, cx, cy, w, h, sx, sy, extra in boxes]


def plan_rows(rows, row, skyline, compact_scale=None):
    """Try a group without drawing or changing the caller's page."""
    skyline = skyline.copy()
    plan = []
    for boxes in rows:
        if boxes[0][0] == "diagram":
            previous_bottom = float(skyline.max())
            if compact_scale is None:
                placement = figure_placement(boxes, row, previous_bottom)
                if placement is None:
                    return None
                baseline, factor = placement
            else:
                # Use the space between rules, keeping a small gap under the caption.
                _, part, _, y, _, height, *_ = boxes[0]
                factor = max(compact_scale, part["min_scale"])
                top = max(150, previous_bottom + 24)
                if top + height * factor > H - 15:
                    return None
                baseline = top - y
            boxes = scale_figure(boxes, factor)
        else:
            needed = 15.0
            for _, _, ix, iy, gw, *_ in boxes:
                x0 = max(0, math.floor(ix) - 12)
                x1 = min(W, math.ceil(ix + gw) + 12)
                if x1 > x0:
                    needed = max(needed, float(skyline[x0:x1].max()) + 7 - iy)
            while row <= 21 and needed > 182 + row * 91.64 + 22:
                row += 1
            baseline = max(182 + row * 91.64, needed)
            if row > 21 or baseline + max(b[3]+b[5] for b in boxes) > H - 15:
                return None

        plan.append((boxes, row, baseline))
        for _, _, ix, iy, gw, gh, *_ in boxes:
            x0 = max(0, math.floor(ix))
            x1 = min(W, math.ceil(ix + gw))
            if x1 > x0:
                skyline[x0:x1] = np.maximum(skyline[x0:x1], baseline + iy + gh)
        bottom = baseline + max(b[3]+b[5] for b in boxes)
        row = max(row + 1, math.floor((bottom - 182 + 38) / 91.64) + 1)
    return plan, row, skyline


def fit_short_tail(rows):
    """Keep a few trailing characters on the previous line if they nearly fit."""
    if len(rows) < 2:
        return
    prev, tail = rows[-2:]
    if len(tail) > 3 or any(b[0] == "icon" for b in prev + tail):
        return
    left = min(b[2] for b in prev)
    shift = max(b[2]+b[4] for b in prev) + HAN_GAP - min(b[2] for b in tail)
    right = max(b[2]+b[4] for b in tail) + shift
    factor = min(1, (W - 40 - left) / (right - left))
    if factor < 0.95:
        return
    rows[-2:] = [[(k, obj, left+(x+dx-left)*factor, y, w*factor, h, sx*factor, sy, extra)
                  for boxes, dx in ((prev, 0), (tail, shift))
                  for k, obj, x, y, w, h, sx, sy, extra in boxes]]


class DocumentRendererV2:
    def __init__(self, engine: UnifiedGlyphEngine, pen_px: float = PEN_PX, han_gap: float = HAN_GAP,
                 seed: int = 810, jitter: float = 1.0, dot_period: bool = True,
                 paper: str = "ruled", ink_rgb: tuple[int, int, int] = BLUE,
                 ink_alpha: float = 1.0, on_page_saved=None, plot_style="natural"):
        self.engine = engine
        self.pen_px = pen_px
        self.han_gap = han_gap
        self.jitter = max(0.0, float(jitter))
        self.dot_period = bool(dot_period)
        self.paper = paper
        self.ink_rgb = tuple(int(max(0, min(255, c))) for c in ink_rgb)
        self.ink_alpha = max(0.05, min(1.0, float(ink_alpha)))
        self.plot_style = plot_style
        self.on_page_saved = on_page_saved
        self.rng = random.Random(seed)
        self.sketch_rng = random.Random(seed)
        self.placement_rng = random.Random(seed)
        self.proc_counts = Counter()
        self.total_instances = 0
        self.first_page_sw = 0.0

    def _effective_pen(self, glyph_h_px: float) -> float:
        return self.pen_px * max(0.82, min(1.0, (min(glyph_h_px, 26.0) / 24.0) ** 0.22))

    def draw_procedural(self, draw, c: str, x: float, y: float, w: float, h: float, extra: dict | None = None):
        cx, cy = x + w / 2.0, y + h / 2.0
        self.proc_counts[c] += 1
        self.total_instances += 1
        if c == "rect":
            is_vinc = bool(extra and extra.get("_is_vinculum"))
            pen = self.pen_px * (0.82 if is_vinc else 0.88)
            j = self.jitter
            # Natural hand-drawn stroke curve: slight wrist slope, gentle arch, subtle S-wave
            # and slight organic endpoint overhang instead of a laser-straight rule.
            ext_l = 2.5 if is_vinc else self.rng.uniform(-0.8, 3.0) * min(1.0, max(0.25, w / 50.0)) * j
            ext_r = self.rng.uniform(-0.8, 3.5) * min(1.0, max(0.25, w / 50.0)) * j
            x0 = x - ext_l
            ww = max(6.0, w + ext_l + ext_r)
            scale_len = min(1.0, max(0.28, ww / 95.0)) * j
            # Slight right-hand upward tendency (negative dy toward right end)
            tilt = max(-3.6, min(2.8, self.rng.uniform(-0.025, 0.015) * ww * j))
            bow = self.rng.uniform(-2.2, 2.2) * scale_len
            s_wave = self.rng.uniform(-1.05, 1.05) * scale_len
            end_flick = self.rng.uniform(-0.7, 0.7) * scale_len
            ts = np.linspace(0.0, 1.0, 17)
            xs = x0 + ts * ww
            ys = (
                cy
                + (ts - 0.5) * tilt
                + bow * np.sin(ts * math.pi)
                + s_wave * np.sin(ts * 2.0 * math.pi)
                + end_flick * (ts ** 3 - 0.5 * ts)
            )
            draw_centerline_stroke(draw, list(zip(xs, ys)), pen)
            return
        pen = self._effective_pen(max(h, 14.0))
        if c == "|":
            # Gently slanted, slightly bowed hand-drawn vertical bar
            lean = self.rng.uniform(-1.8, 0.8) * min(1.0, h / 32.0) * self.jitter
            bow_x = self.rng.uniform(-1.3, 1.3) * min(1.0, h / 32.0) * self.jitter
            ts = np.linspace(0.0, 1.0, 9)
            xs = cx + (0.5 - ts) * lean + bow_x * np.sin(ts * math.pi)
            ys = y + ts * h + self.rng.uniform(-0.8, 0.8) * self.jitter
            draw_centerline_stroke(draw, list(zip(xs, ys)), pen)
        elif c == "∘":
            ts = np.linspace(0, 2 * math.pi + 0.25, 24)
            rx, ry = max(3.5, w * 0.46), max(3.5, h * 0.46)
            draw_centerline_stroke(draw, [(cx + rx * math.cos(t), cy + ry * math.sin(t)) for t in ts], pen * 0.92)
        elif c == "⋅":
            draw_centerline_stroke(draw, [(cx, cy), (cx + 0.3, cy + 0.3)], self.pen_px * 0.95)
        elif c == "¨":
            dx = max(2.2, w * 0.28)
            for px in (cx - dx, cx + dx):
                draw_centerline_stroke(draw, [(px, cy), (px + 0.3, cy + 0.3)], self.pen_px * 0.90)
        elif c == "...":
            for frac in (0.16, 0.50, 0.84):
                px = x + frac * w
                py = y + h * 0.72 + self.rng.uniform(-0.5, 0.5)
                draw_centerline_stroke(draw, [(px, py), (px + 0.3, py + 0.3)], self.pen_px * 0.90)
        elif c == "∥":
            for dx in (-w * 0.28, w * 0.28):
                draw_centerline_stroke(draw, [(cx + dx + 1.2, y), (cx + dx - 1.2, y + h)], pen)
        elif c == "、":
            draw_centerline_stroke(draw, [(cx - 0.42 * w, cy - 0.35 * h), (cx + 0.42 * w, cy + 0.35 * h)], pen)
        elif c == ";":
            draw_centerline_stroke(draw, [(cx + 0.1 * w, cy - 0.45 * h), (cx + 0.12 * w, cy - 0.40 * h)], pen)
            draw_centerline_stroke(draw, [(cx + 0.1 * w, cy + 0.10 * h), (cx + 0.05 * w, cy + 0.35 * h), (cx - 0.25 * w, cy + 0.50 * h)], pen)

    def layout_text_block(self, raw_char: str):
        c = unicodedata.normalize("NFKC", raw_char)
        if c.isspace():
            return 10.0, []
        if c == "。" and not self.dot_period:
            return 16.0, [("proc", "∘", 2.0, -10.0, 9.5, 9.5, 1.0, 1.0, None)]
        c = CHAR_ALIAS.get(c, c)
        if is_han(c):
            g = self.engine.get_glyph(c)
            # Correlated organic vertical drift + natural breathing character advance
            new_dy = self.rng.uniform(-2.6, 2.6) * self.jitter
            self._han_dy = 0.35 * getattr(self, "_han_dy", 0.0) + 0.65 * new_dy
            mid_y = -0.52 * H_REF + self._han_dy
            top_y = mid_y - g.h / 2.0
            gap = self.han_gap + self.rng.uniform(-1.25, 1.25) * self.jitter
            return g.w + gap, [("glyph", g, 0.0, top_y, g.w, g.h, 1.0, 1.0, None)]
        if c in PROCEDURAL_SHAPES:
            spec = {"、": (8.5, 9.0, -10.5, 15.0), ";": (8.0, 22.0, -21.0, 14.0), "|": (6.0, 35.0, -34.0, 12.0)}.get(c, (9.0, 9.0, -10.0, 15.0))
            w, h, top_y, adv = spec
            return adv, [("proc", c, 1.5, top_y, w, h, 1.0, 1.0, None)]
        g = self.engine.get_glyph(c)
        if c == ".":
            sc = min(1.0, 4.2 / max(g.h, 1.0)) if g.h > 4.2 else 1.0
            gw, gh = max(2.2, g.w * sc), max(2.2, g.h * sc)
            return gw + 11.0, [("glyph", g, 3.0, -gh - 4.0, gw, gh, sc, sc, None)]
        if c == ",":
            sc = min(1.0, 12.0 / max(g.h, 1.0))
            gw, gh = g.w * sc, g.h * sc
            return gw + 9.0, [("glyph", g, 2.0, -gh - 1.0, gw, gh, sc, sc, None)]
        if c == ":":
            sc = min(1.0, 20.0 / max(g.h, 1.0))
            gw, gh = g.w * sc, g.h * sc
            return gw + 13.0, [("glyph", g, 4.5, -gh - 5.0, gw, gh, sc, sc, None)]
        if c == "-":
            sc = min(1.0, 18.0 / max(g.w, 1.0))
            gw, gh = g.w * sc, g.h * sc
            return gw + 4.5, [("glyph", g, 1.0, -0.45 * H_REF - gh / 2.0, gw, gh, sc, sc, None)]
        if c in ("+", "="):
            sc = min(1.0, 22.0 / max(g.w, 1.0))
            gw, gh = g.w * sc, g.h * sc
            return gw + 6.0, [("glyph", g, 1.5, -0.45 * H_REF - gh / 2.0, gw, gh, sc, sc, None)]
        if c in ("(", ")"):
            sc = min(1.15, max(0.75, 34.0 / max(g.h, 1.0)))
            gw, gh = g.w * sc, g.h * sc
            return gw + 4.0, [("glyph", g, 1.0, -0.50 * H_REF - gh / 2.0, gw, gh, sc, sc, None)]
        # Inline ASCII digits/letters (e.g. "1-1", "(a)")
        desc = 0.25 * g.h if c in "gjpqy" else 0.0
        return g.w + 3.5, [("glyph", g, 0.5, -g.h + desc - 1.0, g.w, g.h, 1.0, 1.0, None)]

    def layout_math_blocks(self, fobj: dict):
        glyphs = [g for g in fobj["glyphs"] if g["char"].strip() and g["char"] != "\u2061"]
        glyphs = merge_delim_pieces(glyphs)
        glyphs = calibrate_mathjax_glyphs(glyphs)

        tex = fobj.get("tex", "")
        is_multiline = (
            r"\\" in tex
            or any(env in tex for env in (r"\begin{cases}", r"\begin{aligned}", r"\begin{array}",
                                          r"\begin{matrix}", r"\begin{pmatrix}", r"\begin{bmatrix}"))
        )
        n_math_rows = max(2, tex.count(r"\\") + 1) if is_multiline else 1
        result = []

        while glyphs:
            right = max(g["x"] + g["w"] for g in glyphs)
            left = min(g["x"] for g in glyphs)
            stop = right + 1
            # Break only very long single-line formulas (> ~1360 px at S_BASE=0.0345 -> > 39500 units)
            if not is_multiline and right - left > 39500:
                splits = []
                for g in glyphs:
                    pos = g["x"]
                    if g["char"] not in ("=", "⟹", ",") or not 9000 < pos - left < 35000:
                        continue
                    if g["char"] == "," and abs(g["y"]) > 300:
                        continue
                    if g["char"] != "," and abs(g["y"] + g["h"] / 2 + 250) > 40:
                        continue
                    if any(u["x"] < pos < u["x"] + u["w"] for u in glyphs):
                        continue
                    # Prefer breaking after ',' or before '⟹' over breaking inside 'h(4)=0'
                    prio = 2 if g["char"] == "⟹" else (1 if g["char"] == "," else 0)
                    splits.append((
                        prio,
                        min(pos - left, right - pos),
                        pos + (g["w"] if g["char"] == "," else 0),
                    ))
                if splits:
                    stop = max(splits)[2]
            part = [g for g in glyphs if g["x"] < stop]
            glyphs = [g for g in glyphs if g["x"] >= stop]

            length = max(g["x"] + g["w"] for g in part) - left
            up = max(-g["y"] for g in part)
            down = max(g["y"] + g["h"] for g in part)
            total_h = max(up + down, 1.0)

            sx = min(CAL_BASE_SCALE, 1380.0 / max(length, 1.0))
            if is_multiline:
                sy = min(sx, (n_math_rows * 86.0) / total_h)
                sx = min(sx, sy * 1.08)
            else:
                # Cap only extreme nested multi-layer fractions (>86 px) without squashing normal formulas
                sy = min(sx, 86.0 / total_h) if total_h * sx > 86.0 else sx

            items = []
            for gbox in part:
                c = CHAR_ALIAS.get(gbox["char"], gbox["char"])
                bx = (gbox["x"] - left) * sx
                by = gbox["y"] * sy
                bw = gbox["w"] * sx
                bh = gbox["h"] * sy
                if c in PROCEDURAL_SHAPES:
                    items.append(("proc", c, bx, by, bw, bh, 1.0, 1.0, gbox))
                    continue
                gl = self.engine.get_glyph(c)
                if c in FLAT_MATH_CHARS:
                    s = bw / max(gl.w, 1.0)
                    if gl.h * s > max(bh * 2.2, 10.0):
                        s = max(bh * 2.2, 10.0) / max(gl.h, 1.0)
                    sx_g = sy_g = s
                elif c in TALL_DELIM_CHARS:
                    sy_g = bh / max(gl.h, 1.0)
                    if bh > 42.0:
                        wcap = max(24.0, bw * 1.25) if c in ("{", "}") else max(15.0, bw * 1.15)
                        sx_g = min(gl.w * sy_g, wcap) / max(gl.w, 1.0)
                    else:
                        sx_g = sy_g
                elif c in (",", "."):
                    target = max(bh, 4.0 if c == "." else 9.0)
                    sx_g = sy_g = target / max(gl.h, 1.0)
                elif c == "√":
                    sy_g = bh / max(gl.h, 1.0)
                    sx_g = min(sy_g, (bw * 1.15) / max(gl.w, 1.0))
                else:
                    target_h = bh
                    if bh < 13.0 and c not in ".,-=":
                        target_h = max(bh, min(12.5, bh * 1.14))
                    s = target_h / max(gl.h, 1.0)
                    max_w = bw * 1.05
                    if gl.w * s > max_w:
                        s = max_w / max(gl.w, 1.0)
                    sx_g = sy_g = s

                draw_w, draw_h = gl.w * sx_g, gl.h * sy_g
                # Subtle organic per-symbol position jitter inside formulas (scaled down for tight scripts)
                j_scale = (0.50 if bh < 16.0 else 1.0) * self.jitter
                jx = self.rng.uniform(-0.85, 0.85) * j_scale
                jy = self.rng.uniform(-1.95, 1.95) * j_scale
                ix = bx + (bw - draw_w) / 2.0 + jx
                iy = by + (bh - draw_h) / 2.0 + jy
                items.append(("glyph", gl, ix, iy, draw_w, draw_h, sx_g, sy_g, None))
            result.append((length * sx + 10.0, items))
        return result

    def _label_run(self, label):
        """Measure a label once, with the very same sampled glyphs that will be inked."""
        if "formula" in label:
            blocks = self.layout_math_blocks(label["formula"])
        else:
            blocks = [self.layout_text_block(ch) for ch in label["text"]]
        run, advance = [], 0
        for width, boxes in blocks:
            for k, obj, x, y, w, h, sx, sy, extra in boxes:
                run.append((k, obj, x+advance, y, w, h, sx, sy, extra))
            advance += width
        return run, advance

    def layout_figure(self, figure):
        """Reserve one rectangle for strokes and labels so pagination keeps them together."""
        is_block = figure["diagram"] == "block"
        if is_block or (figure["diagram"] == "svg" and self.jitter and any("rect" in p for p in figure["paths"])):
            labels = []
            for src in figure["labels"]:
                run, advance = self._label_run(src)
                label = dict(src,run=(run,advance),ink_width=0)
                if is_block and "frac" in src.get("tex",""):
                    label["size"] = 46
                if run:
                    w = max(b[2]+b[4] for b in run)-min(b[2] for b in run)
                    h = max(b[3]+b[5] for b in run)-min(b[3] for b in run)
                    label["ink_width"] = w*label["size"]/max(1,h)
                labels.append(label)
            figure = dict(figure,labels=labels)
            if is_block:
                figure = layout_blocks(figure)
        figure = sketch(figure, self.sketch_rng, self.jitter, self.plot_style)
        points = [p for path in figure["paths"] for p in path["points"]]
        left, top = map(min, zip(*points))
        right, bottom = map(max, zip(*points))
        items = defaultdict(list)
        taken = []
        if figure["diagram"] in ("circuit","plot"):
            for path in figure["paths"]:
                for (x,y),(u,v) in zip(path["points"],path["points"][1:]):
                    taken.append((min(x,u),min(y,v),max(x,u),max(y,v)))
        def label_order(entry):
            # Let a nearby breakpoint keep its number. Zero can use any quadrant.
            return 2 if entry.get("crowdedOrigin") else entry.get("order",bool(entry.get("alternate")))

        for label in sorted(figure["labels"], key=label_order):
            run, advance = label["run"] if "run" in label else self._label_run(label)
            if not run:
                continue
            lo = min(b[3] for b in run)
            hi = max(b[3]+b[5] for b in run)
            # SVG text uses a font size and baseline. A thin minus sign's ink
            # height is only a fraction of the font size.
            size = max(H_REF, hi-lo) if label.get("baseline") else max(1, hi-lo)
            scale = label["size"] / size
            candidates = [(label["x"], label["y"], label["anchor"])]
            if label.get("alternate"):
                candidates.append(label["alternate"])
            if label.get("crowdedOrigin"):
                candidates.extend((cx,cy-52,align) for cx,cy,align in candidates.copy())
            elif figure["diagram"] == "plot" and label.get("alternate"):
                # A crossing or a marked endpoint can cover both sides of a tick.
                horizontal = label["anchor"] == "middle"
                for offset in (13, -13, 22, -22):
                    for cx, cy, align in candidates[:2]:
                        candidates.append((cx+offset,cy,align) if horizontal else (cx,cy+offset,align))
            if figure["diagram"] == "circuit":
                # Slide along the lead before falling back to the least obstructed side.
                for cx, cy, align in candidates.copy():
                    for delta in (-15, 15, -30, 30):
                        candidates.append((cx+delta,cy,align) if align=="middle" else (cx,cy+delta,align))
            best = None
            for cx, cy, align in candidates:
                anchor = {"middle": 0.5, "end": 1}.get(align, 0)
                dx = cx - anchor * advance * scale
                if label.get("block"):
                    dx = cx - (min(b[2] for b in run)+max(b[2]+b[4] for b in run))*scale/2
                dy = cy - (0 if label.get("baseline") else (lo+hi)*scale/2)
                rect = (dx, dy+lo*scale, dx+advance*scale, dy+hi*scale)
                overlap = sum((min(rect[2],r+5)-max(rect[0],l-5)) *
                              (min(rect[3],b+5)-max(rect[1],t-5))
                              for l,t,r,b in taken
                              if rect[0]<r+5 and rect[2]>l-5 and rect[1]<b+5 and rect[3]>t-5)
                if best is None or overlap < best[0]:
                    best = overlap,dx,dy,rect
                if not overlap:
                    break
            _,dx,dy,rect = best
            taken.append(rect)
            for k, obj, x, y, w, h, sx, sy, extra in run:
                x, y, w, h = dx+x*scale, dy+y*scale, w*scale, h*scale
                left, top = min(left,x), min(top,y)
                right, bottom = max(right,x+w), max(bottom,y+h)
                items[label.get("order",0)].append((k,obj,x,y,w,h,sx*scale,sy*scale,extra))

        width, height = max(1,right-left), max(1,bottom-top)
        # Protect whole labels, not individual subscripts or fraction bars.
        smallest = min((label["size"] for label in figure["labels"]), default=math.inf)
        readable = 0.5 * H_REF / max(1, smallest)
        if figure.get("width"):
            ratio = figure["width"] / width
        else:
            # Keep sketches compact without enlarging tiny SVG text beyond
            # the original view or stretching a small circuit to a fixed width.
            target = {"svg": 600, "plot": min(width,640), "block": min(width, 800)}.get(figure["diagram"], 0.84 * width)
            ratio = max(min(target / width, 680 / height), min(1.0, readable))
        ratio = min(ratio, 1400 / width, 1080 / height)
        min_scale = max(0.60, min(1.0, readable / ratio))
        room = W-width*ratio
        x0, y0 = room/2, -32
        if self.jitter:
            # Start from a loose page indent instead of centering each diagram.
            amount = min(1,self.jitter)
            indent = self.placement_rng.uniform(0.12,0.44)
            x0 += amount*(room-220)*(indent-0.5)
            y0 += self.placement_rng.uniform(-9,9)*amount
        # Reserve one figure rectangle, but write each label at its branch before
        # the next stroke group. All groups share the same origin and page.
        groups = defaultdict(list)
        for path in figure["paths"]:
            groups[path["order"]].append(path)
        boxes = []
        for order,paths in groups.items():
            part = {"diagram":figure["diagram"],"paths":paths,"order":order,"min_scale":min_scale}
            boxes.append(("diagram",part,x0,y0,width*ratio,height*ratio,ratio,ratio,(left,top)))
            for k,obj,x,y,w,h,sx,sy,extra in items[order]:
                boxes.append((k,obj,x0+(x-left)*ratio,y0+(y-top)*ratio,w*ratio,h*ratio,sx*ratio,sy*ratio,extra))
        return boxes

    def draw_figure(self, draw, kind, figure, x, y, scale, origin):
        if not figure.get("order"):
            self.proc_counts[figure.get("diagram",kind)] += 1
            self.total_instances += 1
        pen = self.pen_px * (0.88 if kind == "icon" else 0.95)
        if kind == "icon":
            figure = sketch(dict(figure, diagram="svg", width=40), self.sketch_rng, self.jitter*0.4)
        for path in figure["paths"]:
            pts = [(x+(u-origin[0])*scale, y+(v-origin[1])*scale) for u,v in path["points"]]
            hollow = path.get("hollow")
            if path.get("fill") or hollow:
                # Clear only the ink mask. Paper colour and ruled lines stay visible.
                draw.polygon([(round(u*AA),round(v*AA)) for u,v in pts], fill=0 if hollow else 255)
                if figure["diagram"] == "circuit":
                    continue
            width = pen*path["pressure"]
            if hollow:
                width = min(width, 4*scale)
            if not self.jitter or len(pts) < 5:
                draw_centerline_stroke(draw, pts, width)
                continue
            # Accumulate distance rather than point count so dense curves don't pulse.
            start, distance, last = 0, 0, 0
            for i in range(1, len(pts)):
                distance += math.dist(pts[i-1], pts[i])
                if distance-last >= 9 or i == len(pts)-1:
                    pressure = 1 + 0.14*self.jitter*math.sin(path["phase"]+distance/25)
                    draw_centerline_stroke(draw, pts[start:i+1], width*pressure)
                    start, last = i, distance

    def compose(self, parsed_lines: list, out_dir: Path, pdf_name: str, paper_ruled_path: Path | None = None):
        if self.paper == "blank":
            paper_1x = Image.new("RGB", (W, H), (250, 248, 238))
        else:
            p_png = paper_ruled_path or PAPER_RULED_PNG
            if p_png.exists():
                paper_1x = Image.open(p_png).convert("RGB").resize((W, H), Image.Resampling.LANCZOS)
            else:
                paper_1x = Image.new("RGB", (W, H), (250, 248, 238))
        paper_arr = np.asarray(paper_1x, dtype=np.float32)
        ink_vec = np.asarray(self.ink_rgb, dtype=np.float32).reshape(1, 1, 3)

        pages = []
        ink_mask = draw = None
        row = 0
        skyline = None
        row_logs = []
        q_numbers = []

        def new_page():
            nonlocal ink_mask, draw, row, skyline
            ink_mask = Image.new("L", (W * AA, H * AA), 0)
            draw = ImageDraw.Draw(ink_mask)
            row = 0
            skyline = np.full(W, 15.0, dtype=float)

        def save_page():
            path = out_dir / f"page-{len(pages) + 1:02d}.png"
            mask_1x = ink_mask.resize((W, H), Image.Resampling.LANCZOS)
            mask_f = np.asarray(mask_1x, dtype=np.float32) / 255.0
            if len(pages) == 0:
                self.first_page_sw = measure_stroke_width_from_mask(mask_f)
            alpha = (mask_f * self.ink_alpha)[..., None]
            comp = np.clip(paper_arr * (1.0 - alpha) + ink_vec * alpha, 0.0, 255.0).astype(np.uint8)
            Image.fromarray(comp, mode="RGB").save(path, compress_level=3)
            pages.append(path)
            if self.on_page_saved:
                self.on_page_saved(len(pages), path)

        def drift(boxes):
            # Generate an organic smooth baseline drift wave across this line (mimics natural
            # freehand writing slope and gentle vertical float across the ruled paper line).
            x_left = min(b[2] for b in boxes)
            j = self.jitter
            row_y0 = self.rng.uniform(-2.6, 2.6) * j
            row_slope = self.rng.uniform(-0.0042, 0.0032) * j
            amp1 = self.rng.uniform(1.3, 2.8) * j
            per1 = self.rng.uniform(460.0, 820.0)
            ph1 = self.rng.uniform(0.0, 2.0 * math.pi)
            amp2 = self.rng.uniform(0.6, 1.4) * j
            per2 = self.rng.uniform(210.0, 350.0)
            ph2 = self.rng.uniform(0.0, 2.0 * math.pi)

            def drift_at(px_x: float) -> float:
                dx = px_x - x_left
                val = (
                    row_y0
                    + row_slope * dx
                    + amp1 * math.sin(2.0 * math.pi * dx / per1 + ph1)
                    + amp2 * math.sin(2.0 * math.pi * dx / per2 + ph2)
                )
                return max(-5.5 * j, min(5.5 * j, val)) if j > 0 else 0.0

            # Apply smooth baseline wave to every item in the row before collision / skyline check
            drifted = []
            for kind, obj, ix, iy, gw, gh, sx_g, sy_g, extra in boxes:
                dy = drift_at(ix + gw / 2.0)
                drifted.append((kind, obj, ix, iy + dy, gw, gh, sx_g, sy_g, extra))
            return drifted

        def draw_row(boxes, row, baseline):
            for kind, obj, ix, iy, gw, gh, sx_g, sy_g, extra in boxes:
                assert 4 < ix and ix + gw < W - 4 and 5 < baseline + iy and baseline + iy + gh < H - 4, (
                    kind, getattr(obj, "char", obj), ix, baseline + iy, gw, gh
                )
                if kind in ("diagram", "icon"):
                    self.draw_figure(draw, kind, obj, ix, baseline+iy, sx_g, extra)
                elif kind == "proc":
                    self.draw_procedural(draw, obj, ix, baseline + iy, gw, gh, extra)
                else:
                    self.total_instances += 1
                    if obj.bitmap is not None:
                        tw = max(2, round(gw * AA))
                        th = max(2, round(gh * AA))
                        resized = obj.bitmap.resize((tw, th), Image.Resampling.LANCZOS)
                        px0 = max(0, round(ix * AA))
                        py0 = max(0, round((baseline + iy) * AA))
                        px1 = min(W * AA, px0 + tw)
                        py1 = min(H * AA, py0 + th)
                        if px1 > px0 and py1 > py0:
                            patch = resized.crop((0, 0, px1 - px0, py1 - py0))
                            existing = ink_mask.crop((px0, py0, px1, py1))
                            ink_mask.paste(ImageChops.lighter(existing, patch), (px0, py0))
                    else:
                        cx = ix + gw / 2.0
                        cy = baseline + iy + gh / 2.0
                        pen = self._effective_pen(gh)
                        for st in obj.strokes:
                            xs = st[:, 0] * sx_g + cx
                            ys = st[:, 1] * sy_g + cy
                            draw_centerline_stroke(draw, list(zip(xs, ys)), pen)
            row_logs.append({"page": len(pages) + 1, "row_idx": row, "baseline_y": round(baseline, 1)})

        def place(units):
            nonlocal row, skyline
            rows = [boxes for unit in units for boxes in unit]
            result = plan_rows(rows, row, skyline)
            if result is None and row < 20 and rows[-1][0][0] == "diagram":
                # Prefer a tighter group over leaving more than two rules empty.
                # Keep the sampled handwriting and the pen width across retries.
                for percent in range(100, 59, -5):
                    result = plan_rows(rows, row, skyline, compact_scale=percent / 100)
                    if result is not None:
                        break
                if result is None and len(units) > 1:
                    for unit in units:
                        place([unit])
                    return
            if result is None and row:
                result = plan_rows(rows, 0, np.full(W, 15.0))
                if result is not None:
                    save_page()
                    new_page()
            if result is None:
                # An oversized set can split between figures, keeping captions.
                if len(units) > 1:
                    for unit in units:
                        place([unit])
                elif len(rows) > 1:
                    for boxes in rows:
                        place([[boxes]])
                else:
                    raise ValueError("单行内容超出页面可用高度")
                return
            plan, row, skyline = result
            for args in plan:
                draw_row(*args)

        new_page()
        pending = []
        figures = []
        group_key = None
        for index, line in enumerate(parsed_lines):
            if not line:
                continue
            after = parsed_lines[index+1] if index+1 < len(parsed_lines) else None
            if isinstance(line[0], dict) and "diagram" in line[0]:
                figures.append(pending + [self.layout_figure(line[0])])
                pending = []
                continue
            caption = after and isinstance(after[0], dict) and "diagram" in after[0]
            first_str = line[0] if isinstance(line[0], str) else ""
            title = first_str.strip()
            match = re.match(r"^图\s*(\d+(?:[-.]\d+)*)?", title) if caption else None
            key = (match.group(1) or "图") if match else None
            if figures and (not key or key != group_key):
                place(figures)
                figures = []
            group_key = key
            m_q = re.match(r"^\d+-(\d+)", first_str)
            if m_q:
                q_numbers.append(int(m_q.group(1)))
            x = self.rng.uniform(42.0, 56.0) if m_q else self.rng.uniform(116.0, 134.0)
            rows = []
            can_join_tail = False

            def finish_row():
                if boxes:
                    rows.append(boxes)

            boxes = []
            last_text_ch = ""

            for s_idx, span in enumerate(line):
                if isinstance(span, str):
                    if s_idx > 0 and boxes and span and span[0] not in "。，,:;；、）) ":
                        x += 5.0
                    for ch in span:
                        width, items = self.layout_text_block(ch)
                        wrap = x + width > W - 64
                        if wrap and not (items and ch in "。,:;），、；" and x + width < W - 25):
                            finish_row()
                            can_join_tail = True
                            boxes = []
                            x = self.rng.uniform(116.0, 134.0)
                        for kind, obj, u, v, gw, gh, sx_g, sy_g, extra in items:
                            boxes.append((kind, obj, x + u, v, gw, gh, sx_g, sy_g, extra))
                        last_text_ch = ch
                        x += width
                elif "icon" in span:
                    can_join_tail = False
                    if x + 48 > W - 64:
                        finish_row()
                        boxes = []
                        x = self.rng.uniform(116.0, 134.0)
                    boxes.append(("icon",span,x+4,-38,40,40,1,1,(0,0)))
                    x += 48
                    last_text_ch = ""
                else:
                    if s_idx > 0 and boxes and is_han(last_text_ch):
                        x += 6.0
                    blocks = self.layout_math_blocks(span)
                    for i, (width, items) in enumerate(blocks):
                        if not i and boxes and x + width > W - 64 and x < 380:
                            ratio = (W - 66 - x) / width
                            if ratio > 0.88:
                                items = [
                                    (k, o, u * ratio, v, gw * ratio, gh, sx_g * ratio, sy_g, ex)
                                    for k, o, u, v, gw, gh, sx_g, sy_g, ex in items
                                ]
                                width *= ratio
                        wrap = x + width > W - 64 or i > 0
                        if wrap and boxes and boxes[-1][0] == "glyph" and boxes[-1][1].char == "(":
                            can_join_tail = len(blocks) == 1
                            paren_item = boxes.pop()
                            finish_row()
                            boxes = []
                            x = self.rng.uniform(116.0, 134.0)
                            k, o, _, v, gw, gh, sx_g, sy_g, ex = paren_item
                            boxes.append((k, o, x + 1.0, v, gw, gh, sx_g, sy_g, ex))
                            x += gw + 4.0
                        elif wrap and boxes:
                            # A short inline formula and final punctuation may
                            # fit together. Preserve internal formula breaks.
                            can_join_tail = len(blocks) == 1
                            finish_row()
                            boxes = []
                            x = self.rng.uniform(116.0, 134.0)
                        for kind, obj, u, v, gw, gh, sx_g, sy_g, extra in items:
                            boxes.append((kind, obj, x + u, v, gw, gh, sx_g, sy_g, extra))
                        last_text_ch = ""
                        x += width
            finish_row()
            if can_join_tail and boxes:
                fit_short_tail(rows)
            rows = [drift(boxes) for boxes in rows]
            # Only the last line of ordinary prose is tied to a following
            # drawing. A real caption stays together even when it wraps.
            if caption and not match and len(rows) > 1:
                for boxes in rows[:-1]:
                    place([pending + [boxes]])
                    pending = []
                rows = rows[-1:]
            if caption or (len(line) == 1 and re.fullmatch(r"\d+-\d+", title)):
                pending.extend(rows)
                continue
            for boxes in rows:
                place([pending + [boxes]])
                pending = []
        if figures:
            place(figures)
        if pending:
            place([pending])
        save_page()

        # Export multi-page image PDF via Pillow (zero PyMuPDF dependency; 264 DPI matches 455pt page width)
        pil_pages = [Image.open(file).convert("RGB") for file in pages]
        pil_pages[0].save(
            out_dir / f"{pdf_name}.pdf",
            "PDF",
            resolution=263.93,
            save_all=True,
            append_images=pil_pages[1:],
        )
        for im in pil_pages:
            im.close()
        with ZipFile(out_dir / f"{pdf_name}-png.zip", "w") as zf:
            for file in pages:
                zf.write(file, file.name)

        return pages, row_logs, q_numbers


def measure_stroke_width_from_mask(mask_f: np.ndarray) -> float:
    """Color-agnostic estimate of effective stroke width via 2 * area / boundary_perimeter."""
    mask = mask_f > 0.28
    area = float(mask.sum())
    if area < 1.0:
        return 0.0
    padded = np.pad(mask, 1, mode="constant", constant_values=False)
    perim = float(
        (mask & ~padded[:-2, 1:-1]).sum()
        + (mask & ~padded[2:, 1:-1]).sum()
        + (mask & ~padded[1:-1, :-2]).sum()
        + (mask & ~padded[1:-1, 2:]).sum()
    )
    return round(2.0 * area / max(perim, 1.0), 2)


def measure_stroke_width(img_path: Path) -> float:
    """Pure NumPy estimate of effective stroke width via 2 * area / boundary_perimeter."""
    arr = np.asarray(Image.open(img_path).convert("RGB"), dtype=np.int16)
    mask = ((arr[:, :, 2] - arr[:, :, 0]) > 45) & (arr[:, :, 0] < 200)
    return measure_stroke_width_from_mask(mask.astype(np.float32))


class RenderSession:
    """Keep only the last profile's models, immutable references and predictions."""
    def __init__(self):
        self.signature = None
        self.engine = None

    def prepare(self, root, profile, seed, jitter):
        mode = profile.get("engine_mode", "personal")
        assets = profile.get("assets", {})
        signature = [root, profile]
        if mode != "kaiti":
            for name in ("round1_jsonl", "legacy_jsonl", "split_a_npz", "split_a_meta",
                         "split_b_npz", "mmah_graphics"):
                filename = assets.get(name)
                if name == "mmah_graphics" and not filename:
                    filename = "experiments/priors/makemeahanzi/graphics.txt"
                if filename:
                    try:
                        stat = (root / filename).stat()
                        signature.append((stat.st_ino, stat.st_size, stat.st_mtime_ns))
                    except FileNotFoundError:
                        signature.append(None)
        if signature != self.signature:
            self.engine = UnifiedGlyphEngine(seed, assets, root, mode, jitter)
            self.signature = signature
        else:
            self.engine.reset_job(seed, jitter)
        return self.engine


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Unified centerline handwriting renderer (v2).")
    parser.add_argument("pos_input", nargs="?", help="Optional positional Markdown input path")
    parser.add_argument("pos_out", nargs="?", help="Optional positional output directory")
    parser.add_argument("--input", dest="opt_input", help="Markdown input file path")
    parser.add_argument("--out", dest="opt_out", help="Output directory path")
    parser.add_argument("--root", dest="base_root", help="Resource root directory (for standalone Release packaging)")
    parser.add_argument("--layout-json", dest="layout_json", help="Precomputed MathJax layout JSON path")
    parser.add_argument("--profile", help="Path to model profile JSON in models/profiles/")
    parser.add_argument("--pen", type=float, help="Base centerline stroke width in px")
    parser.add_argument("--han-gap", type=float, dest="han_gap", help="Chinese character advance gap in px")
    parser.add_argument("--plot-style", choices=PLOT_STYLES, default="natural")
    parser.add_argument("--jitter", type=float, help="Handwriting organic perturbation scale (0.0-1.5)")
    parser.add_argument("--dot-period", type=int, choices=(0, 1), dest="dot_period",
                        help="1 to render Chinese period as dot '.', 0 for hollow circle")
    parser.add_argument("--paper", choices=("ruled", "blank"), help="Paper background style")
    parser.add_argument("--ink-color", dest="ink_color", help="Hex ink color e.g. #007AFF")
    parser.add_argument("--ink-alpha", type=float, dest="ink_alpha", help="Ink opacity in [0.05, 1.0]")
    parser.add_argument("--seed", type=int, help="Random seed")
    parser.add_argument("--progress-jsonl", action="store_true", dest="progress_jsonl",
                        help="Emit line-delimited JSON progress events for desktop UI integration")
    return parser.parse_args(argv)


def render(args, session):
    t0 = time.time()
    base_root = Path(args.base_root).resolve() if args.base_root else ROOT

    profile = {"engine_mode": "kaiti", "id": "builtin_kaiti"}
    if args.profile:
        profile = json.loads(Path(args.profile).read_text("utf8"))
    defaults = profile.get("defaults", {})
    assets = profile.get("assets", {})

    src_arg = args.opt_input or args.pos_input
    out_arg = args.opt_out or args.pos_out
    src_path = Path(src_arg).resolve() if src_arg else (base_root / "examples/demo.md")
    out_dir = Path(out_arg).resolve() if out_arg else (base_root / "output/demo")
    out_dir.mkdir(parents=True, exist_ok=True)
    pdf_name = out_dir.name

    pen_px = args.pen if args.pen is not None else float(defaults.get("pen_px", PEN_PX))
    han_gap = args.han_gap if args.han_gap is not None else float(defaults.get("han_gap", HAN_GAP))
    jitter = args.jitter if args.jitter is not None else float(defaults.get("jitter", 1.0))
    dot_period = bool(args.dot_period) if args.dot_period is not None else bool(defaults.get("dot_period", True))
    paper = args.paper or defaults.get("paper", "ruled")
    ink_hex = args.ink_color or defaults.get("ink_color", "#007AFF")
    ink_rgb = parse_hex_color(ink_hex, BLUE)
    ink_alpha = args.ink_alpha if args.ink_alpha is not None else float(defaults.get("ink_alpha", 1.0))
    ink_alpha = max(0.05, min(1.0, ink_alpha))
    seed = args.seed if args.seed is not None else int(defaults.get("seed", 810))

    def emit(obj: dict):
        if args.progress_jsonl:
            print(json.dumps(obj, ensure_ascii=False), flush=True)

    # Use precomputed MathJax layout JSON (e.g. from Electron built-in Chromium) when provided
    layout_path = out_dir / "layout.json"
    src_sha = hashlib.sha256(src_path.read_bytes()).hexdigest()
    emit({"event": "stage", "stage": "layout", "message": "正在解析 Markdown 与 LaTeX 公式..."})
    if args.layout_json and Path(args.layout_json).exists():
        if Path(args.layout_json).resolve() != layout_path.resolve():
            layout_path.write_text(Path(args.layout_json).read_text("utf8"), encoding="utf8")
    else:
        subprocess.run(["node", str(base_root / "renderer/layout.cjs"), str(src_path), str(layout_path)], check=True)
    parsed_lines = json.loads(layout_path.read_text("utf8"))
    objects = [s for line in parsed_lines for s in line if isinstance(s, dict)]
    counts = {
        "formulas": sum("tex" in s for s in objects),
        "diagrams": sum("diagram" in s for s in objects),
        "icons": sum("icon" in s for s in objects),
    }
    emit({
        "event": "layout_done",
        "paragraphs": len(parsed_lines),
        **counts,
    })

    emit({"event": "stage", "stage": "model", "message": "正在加载手写轨迹模型与字库..."})
    engine = session.prepare(base_root, profile, 42 + seed, jitter)
    paper_ruled_path = base_root / assets.get("paper_ruled", "assets/paper_ruled.png")
    renderer = DocumentRendererV2(
        engine,
        pen_px=pen_px,
        han_gap=han_gap,
        seed=seed,
        jitter=jitter,
        dot_period=dot_period,
        paper=paper,
        ink_rgb=ink_rgb,
        ink_alpha=ink_alpha,
        plot_style=args.plot_style,
        on_page_saved=lambda idx, p: emit({"event": "page", "index": idx, "path": str(p)}),
    )
    pages, row_logs, q_numbers = renderer.compose(parsed_lines, out_dir, pdf_name, paper_ruled_path=paper_ruled_path)


    pdf_path = out_dir / f"{pdf_name}.pdf"
    zip_path = out_dir / f"{pdf_name}-png.zip"
    assert pdf_path.exists() and zip_path.exists()

    # Row spacing statistics per page
    skipped_total = 0
    pitches = []
    by_p = defaultdict(list)
    for r in row_logs:
        by_p[r["page"]].append(r)
    for p_rows in by_p.values():
        for a, b in zip(p_rows, p_rows[1:]):
            skipped_total += max(0, b["row_idx"] - a["row_idx"] - 1)
            pitches.append(b["baseline_y"] - a["baseline_y"])

    p1_sw = renderer.first_page_sw

    texts = [s for line in parsed_lines for s in line if isinstance(s, str)]
    texts.extend(label.get("text", "") for s in objects for label in s.get("labels", []))
    chars = Counter(c for text in texts for c in text if is_han(c))
    report = {
        "source": str(src_path.relative_to(base_root)) if src_path.is_relative_to(base_root) else str(src_path),
        "sha256": src_sha,
        "profile": profile.get("id", "default"),
        "elapsed_s": round(time.time() - t0, 1),
        "inference_cache": {"hits": engine.cache_hits, "misses": engine.cache_misses},
        "inference_seconds": round(engine.inference_seconds, 4),
        "inference_backend": {key: getattr(model, "backend", "numpy") for key, model in
                              (("split_a", engine.model_a), ("split_b", engine.model_b)) if model is not None},
        "config": {
            "h_ref": H_REF,
            "pen_px": pen_px,
            "han_gap": han_gap,
            "jitter": jitter,
            "plot_style": args.plot_style,
            "dot_period": dot_period,
            "paper": paper,
            "ink_color": ink_hex,
            "ink_alpha": ink_alpha,
            "seed": seed,
            "cal_base_scale": CAL_BASE_SCALE,
            "aa": AA,
        },
        "pages": len(pages),
        "questions": len(q_numbers),
        "paragraphs": len(parsed_lines),
        **counts,
        "rows": len(row_logs),
        "skipped_grid_rows": skipped_total,
        "avg_baseline_pitch_px": round(float(np.mean(pitches)), 2) if pitches else 0.0,
        "median_baseline_pitch_px": round(float(np.median(pitches)), 2) if pitches else 0.0,
        "page1_measured_stroke_w_px": p1_sw,
        "han_total": sum(chars.values()),
        "han_unique": len(chars),
        "glyph_origins": dict(engine.origin_counts),
        "procedural_counts": dict(renderer.proc_counts),
        "unseen_han_generated": dict(engine.unseen_chars),
        "total_instances": renderer.total_instances,
    }
    assert renderer.total_instances == sum(engine.origin_counts.values()) + sum(renderer.proc_counts.values())
    (out_dir / "coverage.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    if args.progress_jsonl:
        emit({
            "event": "done",
            "pdf": str(pdf_path),
            "zip": str(zip_path),
            "pages": [str(p) for p in pages],
            "coverage": report,
        })
    else:
        print(json.dumps(report, ensure_ascii=False, indent=2))


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    session = RenderSession()
    if sys.argv[1:] != ["--worker"]:
        render(parse_args(), session)
        return

    # One argument array per input line. EOF closes the worker with its parent.
    for line in sys.stdin:
        try:
            argv = json.loads(line)
            if not isinstance(argv, list) or not all(isinstance(v, str) for v in argv):
                raise ValueError("渲染参数应为字符串数组")
            args = parse_args(argv)
            if not args.layout_json or not Path(args.layout_json).is_file():
                raise ValueError("未找到排版数据")
            args.progress_jsonl = True
            render(args, session)
        except (Exception, SystemExit) as exc:
            message = "渲染参数无效" if isinstance(exc, SystemExit) else str(exc)
            print(json.dumps({"event": "error", "message": message}, ensure_ascii=False), flush=True)
        finally:
            # Release compose()'s recursive closures and full-page buffers while idle.
            gc.collect()


if __name__ == "__main__":
    main()
