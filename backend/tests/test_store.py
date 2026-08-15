"""§7 段階0 — `core/store.py`（EventStore）の結線。

`core/comp.py` の float64 実装と `EventStore.analysis()` の float32 常駐が
同じ答えを出すことを固定する。ここがずれると「補正エディタで見た値」と
「プロットに描かれた値」が食い違う。
"""

from __future__ import annotations

import numpy as np
import pytest

from conftest import FLUOR_LABELS, N_EVENTS, PNR
from core import comp

pytestmark = [pytest.mark.stage0, pytest.mark.realdata]


def test_store_exposes_channels_by_name_only(store, sample_id):
    """★§8.1 P6: `column()` は名前しか受け取らない。"""
    meta = store.meta(sample_id)
    assert meta.n_events == N_EVENTS
    assert len(meta.channels) == 19
    col = store.column(sample_id, "SSC-W")
    assert col.shape == (N_EVENTS,)
    with pytest.raises(Exception):
        store.column(sample_id, "NO-SUCH-CHANNEL")


def test_raw_is_untouched_by_compensation(store, sample_id, S_recommended,
                                          fluor_names):
    """`raw()` は常に未補正のまま。飽和の事実を消さない（§4.7）。"""
    before = np.array(store.raw(sample_id), copy=True)
    store.set_compensation(S_recommended, fluor_names)
    try:
        assert np.array_equal(store.raw(sample_id), before)
        assert not np.array_equal(store.analysis(sample_id), before)
    finally:
        store.set_compensation(None, fluor_names)
    assert store.comp_key == "raw"


def test_analysis_matches_float64_reference(store, sample_id, S_recommended,
                                            fluor_names, all_ds, fluor_idx):
    """★store の float32 常駐と comp.py の float64 実装が実用精度で一致する。

    float32 で持つため相対 6e-8 程度の差が乗るが、チャネル値のレンジ
    0〜262144 に対して無視できる（絶対値で 0.01 未満）。
    """
    assert fluor_names == FLUOR_LABELS
    store.set_compensation(S_recommended, fluor_names)
    try:
        got = np.asarray(store.analysis(sample_id), dtype=np.float64)
        want = comp.compensate(all_ds.data, S_recommended, fluor_idx)
        diff = np.abs(got - want)
        assert diff.max() < 0.02, f"最大差 {diff.max():.4g}"
        scale = np.maximum(np.abs(want), 1.0)
        assert float((diff / scale).max()) < 1e-6
    finally:
        store.set_compensation(None, fluor_names)


def test_compensation_cache_is_keyed_by_matrix_content(store, sample_id,
                                                       S_file, S_recommended,
                                                       fluor_names):
    """§8.2 C14: comp_key は行列の内容から決まる。同じ行列なら同じキー。"""
    store.set_compensation(S_file, fluor_names)
    k1 = store.comp_key
    store.set_compensation(S_recommended, fluor_names)
    k2 = store.comp_key
    store.set_compensation(np.array(S_file, copy=True), fluor_names)
    k3 = store.comp_key
    try:
        assert k1 != k2
        assert k1 == k3, "同じ内容の行列は同じ comp_key になるはず"
        assert k1 != "raw"
    finally:
        store.set_compensation(None, fluor_names)


def test_setting_compensation_invalidates_masks(store, sample_id, p1_p2_gates,
                                                S_recommended, fluor_names):
    """§3.1: マスクは analysis space 上で計算されているので行列変更で破棄する。"""
    from core import gating

    gating.recompute(store, sample_id, p1_p2_gates, store.comp_key)
    assert store.get_mask(sample_id, p1_p2_gates[0]["id"]) is not None

    store.set_compensation(S_recommended, fluor_names)
    try:
        assert store.get_mask(sample_id, p1_p2_gates[0]["id"]) is None
    finally:
        store.set_compensation(None, fluor_names)


def test_column_is_contiguous_and_readonly(store, sample_id):
    """§4.4: Fortran order で持ち、1列をコピー無しで返す（書き換え禁止）。"""
    col = store.column(sample_id, "FSC-A")
    assert col.flags["C_CONTIGUOUS"] or col.flags["F_CONTIGUOUS"]
    assert not col.flags["WRITEABLE"], "呼び出し側の書き換えで store が壊れる"


def test_subsample_is_reproducible(store, sample_id):
    """同じ seed なら同じ部分集合（描画の再現性）。"""
    a = store.subsample(sample_id, 1000, seed=0)
    b = store.subsample(sample_id, 1000, seed=0)
    c = store.subsample(sample_id, 1000, seed=1)
    assert np.array_equal(a, b)
    assert not np.array_equal(a, c)
    assert np.asarray(a).shape == (1000,)


def test_memory_report_shape(store, sample_id):
    rep = store.memory_report()
    assert rep["n_samples"] >= 1
    # 10000 x 19 x float32
    assert rep["raw_bytes"] >= N_EVENTS * 19 * 4


def test_channel_metadata_carries_pnr(store, sample_id):
    for ch in store.meta(sample_id).channels:
        assert float(ch.pnr) == PNR, ch.name
