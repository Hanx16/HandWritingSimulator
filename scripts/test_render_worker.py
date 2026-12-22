"""Verify the standalone Rust render_v2 binary in CLI and --worker modes."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "renderer/native/target/release/render_v2.exe"


class RenderWorkerTest(unittest.TestCase):
    def test_worker_recovers_and_matches_cli(self):
        self.assertTrue(ENGINE.is_file(), f"Missing Rust renderer binary: {ENGINE}")
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            src, layout = root / "输入.md", root / "layout.json"
            src.write_text("固定样张", encoding="utf8")
            layout.write_text(json.dumps([["固定样张"]]), encoding="utf8")
            argv = [
                "--root", str(ROOT),
                "--input", str(src),
                "--layout-json", str(layout),
                "--seed", "810",
            ]
            subprocess.run(
                [str(ENGINE), *argv, "--out", str(root / "cli")],
                check=True,
                stdout=subprocess.PIPE,
                timeout=30,
            )
            requests = [
                "{}",
                json.dumps(argv + ["--out", str(root / "first")]),
                json.dumps(argv + ["--out", str(root / "tint"), "--ink-color", "#FF0000"]),
                json.dumps(argv + ["--out", str(root / "repeat")]),
            ]
            result = subprocess.run(
                [str(ENGINE), "--worker"],
                input="\n".join(requests) + "\n",
                stdout=subprocess.PIPE,
                encoding="utf8",
                check=True,
                timeout=45,
            )
            events = [json.loads(line) for line in result.stdout.splitlines()]
            kinds = [e["event"] for e in events if e["event"] in ("error", "done")]
            self.assertEqual(kinds, ["error", "done", "done", "done"])
            done_events = [e for e in events if e["event"] == "done"]
            for e in done_events:
                self.assertEqual(e["coverage"]["renderer"], "rust")

            def image(name):
                return (root / name / "page-01.png").read_bytes()

            self.assertEqual(image("cli"), image("first"))
            self.assertEqual(image("first"), image("repeat"))
            self.assertNotEqual(image("first"), image("tint"))

            pdf_bytes = (root / "first" / "first.pdf").read_bytes()
            self.assertTrue(pdf_bytes.startswith(b"%PDF-1.4\n"))
            self.assertIn(b"%%EOF", pdf_bytes[-32:])
            with zipfile.ZipFile(root / "first" / "first-png.zip") as z:
                self.assertIsNone(z.testzip())
                self.assertEqual(z.namelist(), ["page-01.png"])
                self.assertEqual(z.read("page-01.png"), image("first"))

    def test_worker_reloads_modified_profile_asset(self):
        self.assertTrue(ENGINE.is_file(), f"Missing Rust renderer binary: {ENGINE}")
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            src, layout = root / "note.md", root / "layout.json"
            src.write_text("甲", encoding="utf8")
            layout.write_text(json.dumps([["甲"]]), encoding="utf8")
            samples = root / "samples.jsonl"
            profile = root / "profile.json"
            profile.write_text(json.dumps({
                "id": "custom_reload",
                "engine_mode": "personal",
                "assets": {"round1_jsonl": str(samples)},
            }), encoding="utf8")

            stroke_a = {"label": "甲", "mode": "han", "strokes": [{"points": [[0, 0], [36, 0], [36, 36]]}]}
            stroke_b = {"label": "甲", "mode": "han", "strokes": [{"points": [[0, 36], [18, 0], [36, 36]]}]}
            samples.write_text(json.dumps(stroke_a, ensure_ascii=False) + "\n", encoding="utf8")

            argv = [
                "--root", str(ROOT),
                "--input", str(src),
                "--layout-json", str(layout),
                "--profile", str(profile),
                "--paper", "blank",
                "--seed", "810",
            ]
            with subprocess.Popen(
                [str(ENGINE), "--worker"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                encoding="utf8",
            ) as proc:
                def send(out_name):
                    proc.stdin.write(json.dumps(argv + ["--out", str(root / out_name)]) + "\n")
                    proc.stdin.flush()
                    for line in proc.stdout:
                        evt = json.loads(line)
                        if evt["event"] == "done":
                            return evt
                        if evt["event"] == "error":
                            raise AssertionError(evt["message"])
                    raise AssertionError("worker exited early")

                first = send("run1")
                self.assertEqual(first["coverage"]["glyph_origins"], {"round1_varied": 1})
                samples.write_text(
                    json.dumps(stroke_b, ensure_ascii=False) + "\n" + " " * 12 + "\n",
                    encoding="utf8",
                )
                second = send("run2")
                self.assertEqual(second["coverage"]["glyph_origins"], {"round1_varied": 1})
                proc.stdin.close()
                proc.wait(timeout=10)

            self.assertNotEqual(
                (root / "run1" / "page-01.png").read_bytes(),
                (root / "run2" / "page-01.png").read_bytes(),
            )


if __name__ == "__main__":
    unittest.main()
