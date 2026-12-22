"""Replay a local layout twice. Compare both runs against the saved pages."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def run(worker, argv, start):
    worker.stdin.write(json.dumps(argv) + "\n")
    worker.stdin.flush()
    first = None
    for line in worker.stdout:
        evt = json.loads(line)
        if evt["event"] == "page" and first is None:
            first = perf_counter() - start
        if evt["event"] == "error":
            raise RuntimeError(evt["message"])
        if evt["event"] == "done":
            print(f"first={first:.3f}s total={perf_counter()-start:.3f}s",
                  evt["coverage"]["inference_cache"], evt["coverage"].get("inference_backend", {}),
                  "inference_seconds", evt["coverage"].get("inference_seconds"), flush=True)
            return evt
    raise RuntimeError("Renderer exited before completing the job")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path, help="Job directory with coverage.json, layout.json and PNGs")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--profile", type=Path)
    parser.add_argument("--engine", type=Path,
                        default=ROOT / "renderer/native/target/release/render_v2.exe",
                        help="Path to render_v2.exe")
    args = parser.parse_args()
    saved = json.loads((args.baseline / "coverage.json").read_text("utf8"))
    cfg = saved["config"]
    argv = ["--root", str(args.root), "--input", str(args.root / saved["source"]),
            "--layout-json", str(args.baseline / "layout.json"), "--pen", str(cfg["pen_px"]),
            "--dot-period", str(int(cfg["dot_period"]))]
    for key in ("seed", "han_gap", "jitter", "paper", "ink_color", "ink_alpha", "plot_style"):
        argv.extend(["--" + key.replace("_", "-"), str(cfg[key])])
    if args.profile:
        argv.extend(["--profile", str(args.profile)])
    cmd = [args.engine]
    with TemporaryDirectory() as tmp:
        start = perf_counter()
        with subprocess.Popen([*cmd, "--worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              encoding="utf8", env={**os.environ, "OPENBLAS_NUM_THREADS": "1"}) as worker:
            cold = run(worker, argv + ["--out", str(Path(tmp)/"cold")], start)
            warm = run(worker, argv + ["--out", str(Path(tmp)/"warm")], perf_counter())
        for event in (cold, warm):
            for key in ("sha256", "profile", "pages", "rows", "glyph_origins", "procedural_counts"):
                if event["coverage"][key] != saved[key]:
                    raise ValueError(f"Baseline mismatch: {key}")
        changed = 0
        for a, b in zip(cold["pages"], warm["pages"], strict=True):
            if Path(a).read_bytes() != Path(b).read_bytes():
                raise ValueError(f"Cache changed {Path(a).name}")
            with Image.open(a) as new, Image.open(args.baseline / Path(a).name) as old:
                changed += np.any(np.asarray(new) != np.asarray(old), axis=2).sum()
        print(f"Cold/warm PNGs identical. Pixels changed from baseline: {changed}")


if __name__ == "__main__":
    main()
