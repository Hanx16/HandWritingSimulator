"""Check worker state without shipping personal models or handwriting."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "renderer"))
from render_v2 import RenderSession, UnifiedGlyphEngine


class RenderWorkerTest(unittest.TestCase):
    def test_repeat_keeps_random_sequence(self):
        engine = UnifiedGlyphEngine(seed=9)
        model = Mock(d_z=2)
        model.decode_batch.side_effect = lambda xy, up, ids, z: (xy + z[:, None, :], up)
        engine.model_a = model
        engine.a_lbl_to_id = {"x": 0}
        engine.cvae_a_refs["x"] = [("x", np.array([[0., 0.], [.1, .1]]), np.array([0., 1.]))]

        def sample(seed):
            engine.reset_job(seed, .2)
            strokes = [engine.get_glyph("x").strokes[0] for _ in range(3)]
            self.assertEqual(engine.origin_counts, {"cvae_a": 3})
            return np.stack(strokes), engine.np_rng.random()

        first, next_random = sample(9)
        repeat, after_hit = sample(9)
        np.testing.assert_array_equal(first, repeat)
        self.assertEqual(next_random, after_hit)
        self.assertEqual(engine.cache_hits, 1)
        sample(10)
        self.assertEqual(model.decode_batch.call_count, 2)

    def test_reload_replaced_asset_and_changed_profile(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            session = RenderSession()
            profile = {"id": "a", "assets": {"round1_jsonl": "samples.jsonl"}}
            first = session.prepare(root, profile, 1, .5)
            self.assertIs(session.prepare(root, profile, 2, 1), first)
            self.assertEqual(first.kaiti.jitter, 1)
            data = root / "samples.jsonl"
            data.write_text("", encoding="utf8")
            second = session.prepare(root, profile, 2, .5)
            self.assertIsNot(first, second)
            data.write_text("\n", encoding="utf8")
            third = session.prepare(root, profile, 2, .5)
            self.assertIsNot(second, third)
            self.assertIsNot(third, session.prepare(root, {**profile, "id":"b"}, 2, .5))

    def test_worker_recovers_and_matches_cli(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            src, layout = root / "输入.md", root / "layout.json"
            src.write_text("固定样张", encoding="utf8")
            layout.write_text(json.dumps([["固定样张"]]), encoding="utf8")
            cmd = [sys.executable, str(ROOT / "renderer/render_v2.py")]
            argv = ["--input", str(src), "--layout-json", str(layout), "--seed", "810"]
            subprocess.run(cmd + argv + ["--out", str(root/"cli")], check=True,
                           stdout=subprocess.PIPE, timeout=30)
            requests = ["{}", json.dumps(argv + ["--out", str(root/"first")]),
                        json.dumps(argv + ["--out", str(root/"tint"), "--ink-color", "#FF0000"]),
                        json.dumps(argv + ["--out", str(root/"repeat")])]
            result = subprocess.run(cmd + ["--worker"], input="\n".join(requests)+"\n",
                                    stdout=subprocess.PIPE, encoding="utf8", check=True, timeout=45)
            events = [json.loads(line)["event"] for line in result.stdout.splitlines()]
            self.assertEqual([e for e in events if e in ("error","done")], ["error","done","done","done"])
            def image(name):
                return (root/name/"page-01.png").read_bytes()
            self.assertEqual(image("cli"), image("first"))
            self.assertEqual(image("first"), image("repeat"))
            self.assertNotEqual(image("first"), image("tint"))


if __name__ == "__main__":
    unittest.main()
