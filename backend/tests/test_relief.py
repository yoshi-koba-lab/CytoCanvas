"""立体に描くための高さと、粒の並び（core/relief.py と、/api/plot/grid の relief・kinds）。"""

from __future__ import annotations

import base64
import zlib

import numpy as np
import pytest
from _synth import fcs_bytes

from core import binning, relief

BINS = 512


def _grid(*parts: tuple[np.ndarray, np.ndarray]) -> np.ndarray:
    x, y = (np.concatenate(v) for v in zip(*parts))
    return binning.bin2d(x, y, (0, 1), (0, 1), bins=BINS, mask=(x >= 0) & (x < 1) & (y >= 0) & (y < 1))


def _blob(rng, n: int, at: tuple[float, float], sd: tuple[float, float]) -> tuple[np.ndarray, np.ndarray]:
    return rng.normal(at[0], sd[0], n), rng.normal(at[1], sd[1], n)


def _read(b64: str, dtype: str) -> np.ndarray:
    return np.frombuffer(zlib.decompress(base64.b64decode(b64)), dtype)


def _shares(r: relief.Relief) -> np.ndarray:
    """マスごとの「外側にいる細胞の割合」（画面が表から引くのと同じ）。"""
    return np.interp(np.sqrt(r.density) * relief.STEPS, np.arange(relief.STEPS + 1), r.share)


@pytest.mark.parametrize("n", [600, 20_000, 1_000_000])
def test_a_line_leaves_exactly_its_share_outside(n) -> None:
    rng = np.random.default_rng(3)
    c = _grid(_blob(rng, n // 2, (0.6, 0.3), (0.035, 0.03)), _blob(rng, n // 2, (0.25, 0.75), (0.04, 0.045)),
              (rng.uniform(0, 1, n // 20), rng.uniform(0, 1, n // 20)))
    r = relief.relief(c)
    assert r.density.max() == 1.0 and r.density.min() >= 0
    assert (np.diff(r.share) >= 0).all() and r.share[-1] == pytest.approx(1.0, abs=0.02)
    outside = _shares(r)
    for q in (0.02, 0.05, 0.1, 0.5, 0.9):
        assert c[outside <= q].sum() / c.sum() == pytest.approx(q, abs=0.02 if n < 1000 else 0.006), q


def test_peaks_stand_where_the_cells_are() -> None:
    rng = np.random.default_rng(4)
    r = relief.relief(_grid(_blob(rng, 30_000, (0.6, 0.3), (0.035, 0.03)), _blob(rng, 10_000, (0.25, 0.75), (0.035, 0.03))))
    high = np.unravel_index(r.density.argmax(), r.density.shape)
    assert np.hypot(high[0] / BINS - 0.6, high[1] / BINS - 0.3) < 0.02
    second = r.density[:200, 300:]
    assert second.max() == pytest.approx(1 / 3, abs=0.05)
    assert r.density[400:, 400:].max() < 1e-3                # 細胞のいないところは平ら


def test_a_thin_diagonal_is_not_flattened() -> None:
    """FSC-A × FSC-H のような細い集団では、ぼかしを細くする。"""
    rng = np.random.default_rng(5)
    x = rng.normal(0.4, 0.07, 40_000)
    d = relief.relief(_grid((x, x * 0.92 + rng.normal(0, 0.005, x.size)))).density
    across = d[int(0.4 * BINS)]                              # 対角線を横切る断面
    wide = np.count_nonzero(across > 0.5 * across.max()) / BINS
    assert wide < 0.022                                      # もとの幅は 0.0118。普通の幅でぼかすと 0.025 になる


def test_no_cells_at_all() -> None:
    r = relief.relief(np.zeros((BINS, BINS), dtype=np.int64))
    assert not r.density.any() and not r.share.any()
    assert relief.relief(_grid((np.array([0.5]), np.array([0.5])))).density.max() == 1.0


def test_the_payload_gives_back_the_surface() -> None:
    rng = np.random.default_rng(6)
    r = relief.relief(_grid(_blob(rng, 20_000, (0.5, 0.5), (0.05, 0.05))))
    p = r.to_payload()
    root = np.cumsum(np.cumsum(_read(p["density"], "<u2").reshape(BINS, BINS), axis=0, dtype=np.uint16),
                     axis=1, dtype=np.uint16) / 65535
    assert np.abs(root - np.sqrt(r.density)).max() < 1e-5
    assert np.abs(_read(p["share"], "<u2") / 65535 - r.share).max() < 1e-5
    assert len(p["density"]) < 300_000                       # 細胞の数によらず、この大きさに収まる


@pytest.fixture
def two(api_client, tmp_path):
    """同じ作りの2本。FSC が高い細胞は A、その中で PE も高い細胞は B。"""
    api_client.post("/api/session/reset?close_samples=true")
    made = []
    for k in (1, 2):
        rng = np.random.default_rng(k)
        made.append({"FSC-A": rng.uniform(0, 1.6e5, 3000 * k), "SSC-A": rng.uniform(0, 1e5, 3000 * k),
                     "PE-A": rng.uniform(0, 1e5, 3000 * k)})
        (tmp_path / f"{k}.fcs").write_bytes(fcs_bytes(made[-1]))
    sids = api_client.post("/api/session/open", json={
        "paths": [str(tmp_path / f"{k}.fcs") for k in (1, 2)], "remember": False}).json()["opened"]
    for g in ({"id": "A", "channels": ["FSC-A"], "lo": 6e4}, {"id": "B", "parent": "A", "channels": ["PE-A"], "lo": 5e4},
              {"id": "Own", "channels": ["SSC-A"], "lo": 5e4, "applies_to": [sids[1]]}):
        gate = {"parent": None, "name": g["id"], "type": "range", "space": "analysis", "hi": 262144, **g}
        assert api_client.post("/api/gates", json={"gate": gate}).status_code == 200
    return sids, made


def _ask(sid: str, **more) -> dict:
    lin = {"type": "linear", "T": 262144}
    axis = {"display": lin, "range_space": "display"}
    return {"sample_id": sid, "x": {"channel": "FSC-A", "range": [0, 0.5], **axis},
            "y": {"channel": "SSC-A", "range": [0, 0.5], **axis}, "bins": BINS, "rank": False, "relief": True, **more}


def test_every_cell_becomes_one_bead_of_its_last_population(api_client, two) -> None:
    (a, b), (one, both) = two
    got = api_client.post("/api/plot/grid", json=_ask(a, kinds=["A", "B"])).json()
    cells = {k: _read(got["cells"][k], t).astype(np.int64) for k, t in (("at", "<u4"), ("kind", "u1"), ("n", "<u2"))}
    at = np.cumsum(cells["at"])
    assert (np.diff(at) >= 0).all()
    # マスごとの数は、密度図の格子と同じ（軸の外の細胞は、どちらも端のマスにいる）
    assert (np.bincount(at, weights=cells["n"], minlength=BINS**2) == _read(got["grid"], "<u2")).all()
    in_a = one["FSC-A"] >= 6e4
    in_b = in_a & (one["PE-A"] >= 5e4)
    want = [(~in_a).sum(), (in_a & ~in_b).sum(), in_b.sum()]
    assert np.bincount(cells["kind"], weights=cells["n"], minlength=3).tolist() == want
    # 高さには、軸の外の細胞を入れない（入れると、右の縁に壁が立つ）
    surface = np.cumsum(np.cumsum(_read(got["relief"]["density"], "<u2").reshape(BINS, BINS), axis=0, dtype=np.uint16),
                        axis=1, dtype=np.uint16)
    assert (one["FSC-A"] > 0.5 * 262144).sum() > 400
    assert surface[-4:].mean() < 1.6 * surface[100:400].mean()

    inside = api_client.post("/api/plot/grid", json=_ask(a, gate_id="A", kinds=["B"])).json()
    kinds = _read(inside["cells"]["kind"], "u1")
    n = _read(inside["cells"]["n"], "<u2")
    assert np.bincount(kinds, weights=n).tolist() == want[1:]


def test_pooled_samples_and_gates_of_one_sample(api_client, two) -> None:
    (a, b), (one, both) = two
    got = api_client.post("/api/plot/grid", json=_ask(a, pool=[a, b], gate_id="A", kinds=["Own"])).json()
    n = np.bincount(_read(got["cells"]["kind"], "u1"), weights=_read(got["cells"]["n"], "<u2"), minlength=2)
    own = ((both["FSC-A"] >= 6e4) & (both["SSC-A"] >= 5e4)).sum()
    assert n.tolist() == [(one["FSC-A"] >= 6e4).sum() + (both["FSC-A"] >= 6e4).sum() - own, own]
    # 頼まなければ、何も増えない
    plain = api_client.post("/api/plot/grid", json={**_ask(a), "relief": False}).json()
    assert "relief" not in plain and "cells" not in plain
    many = api_client.post("/api/plot/grid", json=_ask(a, kinds=["A"] * 251))
    assert many.status_code == 400 and many.json()["error"]["code"] == "TOO_MANY_KINDS"
