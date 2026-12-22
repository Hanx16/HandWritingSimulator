"""Windows x64 Rust inference bridge for the existing Split A/B NPZ format."""
import ctypes as ct
import os
from pathlib import Path
import sys
from threading import Lock

import numpy as np

from numpy_models import NumpySplitBCVAE


def weight_shapes(prior):
    """Ordered network parameters consumed by native/lib.rs (excluding label lookup)."""
    for name, width in [("prior_gru", 10) if prior else ("ref_enc", 53),
                        ("dec_gru", 282 if prior else 277)]:
        for layer in range(2):
            for suffix in ("", "_reverse"):
                for part, size in (("ih", width if layer == 0 else 256), ("hh", 128)):
                    tag = f"{part}_l{layer}{suffix}"
                    yield f"{name}.weight_{tag}", (384, size)
                    yield f"{name}.bias_{tag}", (384,)
    for name, sizes in [
        ("global_head", (272, 128, 6)) if prior else ("affine_head", (320, 128, 6)),
        ("disp_head", (256, 64, 2)),
        ("ligature_head" if prior else "up_head", (256, 64, 1)),
    ]:
        for layer, (a, b) in enumerate(zip(sizes, sizes[1:])):
            yield f"{name}.{layer*2}.weight", (b, a)
            yield f"{name}.{layer*2}.bias", (b,)
    if prior:
        yield "prior_attn.in_proj_weight", (768, 256)
        yield "prior_attn.in_proj_bias", (768,)
        yield "prior_attn.out_proj.weight", (256, 256)
        yield "prior_attn.out_proj.bias", (256,)
        yield "prior_norm.weight", (256,)
        yield "prior_norm.bias", (256,)


class _Tensor(ct.Structure):
    _fields_ = [("data", ct.c_void_p), ("size", ct.c_size_t)]


class _Unary(ct.Structure):
    _fields_ = [("apply", ct.c_void_p), ("context", ct.c_void_p), ("aux", ct.c_void_p)]


class _CallInfo(ct.Structure):
    _fields_ = [("kernel", _Unary), ("requires_pyapi", ct.c_bool)]


class _Kernels(ct.Structure):
    _fields_ = [("gemm", ct.c_void_p), ("gemv", ct.c_void_p), ("exp", _Unary), ("tanh", _Unary)]


def _unary(fn):
    # Only use the documented versioned, GIL-free contiguous float32 loop.
    _, capsule = fn._resolve_dtypes_and_context((np.dtype("float32"),) * 2)
    fn._get_strided_loop(capsule, fixed_strides=(4, 4))
    pointer = ct.pythonapi.PyCapsule_GetPointer
    pointer.argtypes = [ct.py_object, ct.c_char_p]
    pointer.restype = ct.c_void_p
    info = _CallInfo.from_address(pointer(capsule, b"numpy_1.24_ufunc_call_info"))
    if info.requires_pyapi or not info.kernel.apply:
        raise ValueError("Unsupported NumPy vector loop")
    return capsule, info.kernel


def _float_array(x):
    return np.require(x, dtype=np.float32, requirements=["C", "A"])


class NativeDecoder:
    backend = "rust"

    def __init__(self, model):
        self.prior = isinstance(model, NumpySplitBCVAE)
        self.d_z = model.d_z
        self.seq_len = model.seq_len
        if self.d_z != 16:
            raise ValueError("Nonstandard latent dimension")
        if not self.prior:
            self.lbl_to_id = model.lbl_to_id
            self.labels = model.labels
            self.embedding = model.w["label_emb.weight"]
            if self.embedding.shape != (len(self.labels), 48):
                raise ValueError("Nonstandard label embedding")
        self.weights = []
        for key, shape in weight_shapes(self.prior):
            if model.w[key].shape != shape:
                raise ValueError(f"Nonstandard weight shape for {key}")
            self.weights.append(_float_array(model.w[key]))

        directory = (Path(sys.executable).parent if getattr(sys, "frozen", False)
                     else Path(__file__).resolve().parent / "native/target/release")
        dll = ct.CDLL(str(directory / "hws_inference.dll"))
        self.decode = dll.hws_decode_v1
        self.decode.argtypes = [ct.POINTER(_Kernels), ct.POINTER(_Kernels), ct.c_bool, ct.POINTER(_Tensor),
                                ct.c_size_t, ct.c_size_t, ct.c_void_p, ct.c_void_p]
        self.decode.restype = ct.c_int
        libs = Path(np.__file__).resolve().parent.parent / "numpy.libs"
        self.blas = ct.CDLL(str(next(libs.glob("libscipy_openblas64_*.dll"))))
        # Capsules own the context and aux pointers until the decoder is released.
        self.capsules = []
        self.lock = Lock()
        self.kernels = self._make_kernels()
        self.worker = self._make_kernels()

    def _make_kernels(self):
        exp_info, exp = _unary(np.exp)
        tanh_info, tanh = _unary(np.tanh)
        self.capsules.extend((exp_info, tanh_info))
        return _Kernels(ct.cast(self.blas.scipy_cblas_sgemm64_, ct.c_void_p),
                        ct.cast(self.blas.scipy_cblas_sgemv64_, ct.c_void_p), exp, tanh)

    def decode_batch(self, xy, up, condition, z):
        if not self.prior:
            condition = self.embedding[condition]
        batch, length, dim = xy.shape
        if (not batch or not length or dim != 2 or up.shape != (batch, length)
                or condition.shape != (batch, length if self.prior else 48)
                or z.shape != (batch, self.d_z)):
            raise ValueError("Invalid CVAE inputs")
        arrays = [_float_array(x) for x in (xy, up, condition, z)] + self.weights
        buffers = (_Tensor * len(arrays))(*(_Tensor(x.ctypes.data, x.size) for x in arrays))
        coords = np.empty(xy.shape, dtype=np.float32)
        pen = np.empty(up.shape, dtype=np.float32)
        # CDLL releases the GIL. Each pair of loop contexts belongs to one decode at a time.
        with self.lock:
            if self.decode(self.kernels, self.worker, self.prior, buffers, len(arrays), pen.size,
                           coords.ctypes.data, pen.ctypes.data):
                raise RuntimeError("Rust CVAE inference failed")
        return coords, pen


def select_decoder(model):
    mode = os.environ.get("HWS_INFERENCE", "auto")
    if mode != "numpy":
        try:
            return NativeDecoder(model)
        except (OSError, ValueError, KeyError, AttributeError, StopIteration, TypeError, RuntimeError):
            if mode == "rust":
                raise
    return model
