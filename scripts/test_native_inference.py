"""Compare both native decoders against NumPy using synthetic, exported NPZs."""
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

os.environ["OPENBLAS_NUM_THREADS"] = "1"
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "renderer"))
from native_models import select_decoder, weight_shapes
from numpy_models import NumpySplitACVAE, NumpySplitBCVAE


class NativeInferenceTest(unittest.TestCase):
    def model(self, prior):
        rng = np.random.default_rng(42)
        weights = {name: rng.normal(0, .04, shape).astype("f") for name, shape in weight_shapes(prior)}
        with TemporaryDirectory() as tmp:
            npz, meta = Path(tmp) / "model.npz", Path(tmp) / "meta.json"
            if prior:
                weights["prior_norm.weight"] += 1
                np.savez(npz, **weights)
                return NumpySplitBCVAE(npz)
            weights["label_emb.weight"] = rng.normal(0, .1, (3, 48)).astype("f")
            meta.write_text(json.dumps({"labels": ["甲", "乙", "丙"]}), encoding="utf8")
            np.savez(npz, **weights)
            return NumpySplitACVAE(npz, meta)

    def compare(self, prior, batch):
        model = self.model(prior)
        rng = np.random.default_rng(810)
        shape = (batch, model.seq_len)
        xy = rng.normal(0, .04, (*shape, 2)).astype("f")
        xy[:, 12:24, 0] += .3
        up = (rng.random(shape) < .12).astype("f")
        up[:, [11, -1]] = 1
        condition = rng.random(shape).astype("f") if prior else np.arange(batch) % 3
        if not prior:
            xy, up = xy[condition], up[condition]
        inputs = xy, up, condition, rng.normal(0, .8, (batch, model.d_z)).astype("f")
        with patch.dict(os.environ, HWS_INFERENCE="auto"):
            native = select_decoder(model)
        self.assertEqual(native.backend, "rust")
        expected_xy, expected_up = model.decode_batch(*inputs)
        actual_xy, actual_up = native.decode_batch(*inputs)
        # Different CPU-specific BLAS kernels may round the last bits differently.
        np.testing.assert_allclose(actual_xy, expected_xy, rtol=0, atol=1e-6)
        np.testing.assert_allclose(actual_up, expected_up, rtol=0, atol=1e-6)
        np.testing.assert_array_equal(actual_up >= .5, expected_up >= .5)

    def test_split_a(self):
        self.compare(False, 16)

    def test_split_b(self):
        self.compare(True, 1)

    def test_compatibility(self):
        model = self.model(False)
        with patch.dict(os.environ, HWS_INFERENCE="numpy"):
            self.assertIs(select_decoder(model), model)
        model.w["label_emb.weight"] = model.w["label_emb.weight"][:, :32]
        with patch.dict(os.environ, HWS_INFERENCE="auto"):
            self.assertIs(select_decoder(model), model)
        with patch.dict(os.environ, HWS_INFERENCE="rust"):
            with self.assertRaises(ValueError):
                select_decoder(model)


if __name__ == "__main__":
    unittest.main()
