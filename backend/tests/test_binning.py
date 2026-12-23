"""`core/binning.py`（密度グリッド）。

★完了判定: **All.fcs の FSC-A x SSC-A で `bin2d` の合計 = 10000**。

`bin2d` は「範囲外を端のビンにクリップして落とさない」契約なので、
`grid.sum() == len(x)` が常に成り立つ。これが崩れるとイベントが黙って
消えるので、密度プロットの数字が信用できなくなる。
"""

from __future__ import annotations

import base64
import zlib

import numpy as np
import pytest

from conftest import N_EVENTS
from core import binning, transforms

pytestmark = [pytest.mark.stage0]


# ---------------------------------------------------------------------------
# ★段階0 の完了判定
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_bin2d_sum_is_exactly_10000_on_fsc_ssc(store, sample_id):
    """★All.fcs の FSC-A x SSC-A で bin2d の合計がちょうど 10000。"""
    x = store.column(sample_id, "FSC-A")
    y = store.column(sample_id, "SSC-A")

    sx = transforms.suggest_display(store.channel_meta(sample_id, "FSC-A"), x)
    sy = transforms.suggest_display(store.channel_meta(sample_id, "SSC-A"), y)
    tx = transforms.build_transform(transforms.display_spec(sx))
    ty = transforms.build_transform(transforms.display_spec(sy))

    grid = binning.bin2d(
        tx.transform(x), ty.transform(y),
        (sx["display_min"], sx["display_max"]),
        (sy["display_min"], sy["display_max"]),
        bins=512,
    )
    assert grid.shape == (512, 512)
    assert grid.sum() == N_EVENTS == 10_000
    assert grid.dtype == np.int64
    assert grid.max() > 0


@pytest.mark.realdata
@pytest.mark.parametrize("bins", [64, 128, 256, 512])
def test_bin2d_sum_is_conserved_for_any_bin_count(store, sample_id, bins):
    """ビン数を変えても合計は保存される（イベントを落とさない契約）。"""
    x = store.column(sample_id, "FSC-A")
    y = store.column(sample_id, "SSC-A")
    grid = binning.bin2d(x, y, (0.0, 262144.0), (0.0, 262144.0), bins=bins)
    assert grid.sum() == N_EVENTS


@pytest.mark.realdata
def test_bin2d_clips_out_of_range_instead_of_dropping(store, sample_id):
    """★範囲外は端のビンにクリップされ、落とされない。

    フロントの申し送り（ズームすると端に積み上がりが出る）の根拠を固定する。
    """
    x = store.column(sample_id, "FSC-A")
    y = store.column(sample_id, "SSC-A")
    # わざと狭い範囲を指定する
    grid = binning.bin2d(x, y, (50_000.0, 60_000.0), (10_000.0, 20_000.0), bins=64)
    assert grid.sum() == N_EVENTS, "クリップであって除外ではない"
    # 端のビンに積み上がる
    edge = grid[0, :].sum() + grid[-1, :].sum() + grid[:, 0].sum() + grid[:, -1].sum()
    assert edge > N_EVENTS * 0.5


@pytest.mark.realdata
def test_bin2d_with_gate_mask_counts_only_gated_events(store, sample_id):
    """マスクを渡したら合計 = マスク内イベント数。"""
    x = store.column(sample_id, "FSC-A")
    y = store.column(sample_id, "SSC-A")
    mask = x > 100_000
    grid = binning.bin2d(x, y, (0.0, 262144.0), (0.0, 262144.0),
                         bins=128, mask=mask)
    assert grid.sum() == int(mask.sum())
    assert 0 < int(mask.sum()) < N_EVENTS


# ---------------------------------------------------------------------------
# 転送形式（フロントとの契約）
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_encode_grid_roundtrip(store, sample_id):
    """base64(zlib(uint16 LE, row-major))。フロントが DecompressionStream で戻す。"""
    x = store.column(sample_id, "FSC-A")
    y = store.column(sample_id, "SSC-A")
    grid = binning.bin2d(x, y, (0.0, 262144.0), (0.0, 262144.0), bins=128)

    enc = binning.encode_grid(grid)
    raw = zlib.decompress(base64.b64decode(enc))
    back = np.frombuffer(raw, dtype="<u2").reshape(grid.shape)

    clipped = np.minimum(grid, 65535)
    assert np.array_equal(back, clipped)
    # 512^2 のグリッドでも転送量はイベント数に依存しない
    assert len(enc) < 200_000


# ---------------------------------------------------------------------------
# 数値の性質（実データ不要）
# ---------------------------------------------------------------------------
def test_bin2d_matches_histogram2d():
    """np.bincount 実装が np.histogram2d と同じ答えを出す。"""
    rng = np.random.default_rng(42)
    x = rng.normal(0.5, 0.2, 50_000)
    y = rng.normal(0.5, 0.2, 50_000)
    lo, hi = 0.0, 1.0
    # 範囲内だけを使って比較する（bin2d はクリップ、histogram2d は除外なので）
    inside = (x >= lo) & (x <= hi) & (y >= lo) & (y <= hi)
    xs, ys = x[inside], y[inside]

    mine = binning.bin2d(xs, ys, (lo, hi), (lo, hi), bins=64)
    ref, _, _ = np.histogram2d(xs, ys, bins=64, range=[[lo, hi], [lo, hi]])
    assert np.array_equal(mine, ref.astype(np.int64))


def test_bin2d_axis_orientation_is_grid_ix_iy():
    """★grid[ix][iy] で ix が x ビン（row）、iy が y ビン（col）。

    フロントの描画で転置を忘れると絵が90度回る。
    """
    x = np.array([0.05, 0.05, 0.95])
    y = np.array([0.95, 0.95, 0.05])
    g = binning.bin2d(x, y, (0.0, 1.0), (0.0, 1.0), bins=10)
    assert g[0, 9] == 2      # x 小 / y 大
    assert g[9, 0] == 1      # x 大 / y 小
    assert g.sum() == 3


def test_bin2d_handles_empty_and_nan():
    """空入力と非有限値で落ちない。"""
    assert binning.bin2d([], [], (0, 1), (0, 1), bins=8).sum() == 0
    x = np.array([0.1, np.nan, 0.9, np.inf])
    y = np.array([0.1, 0.5, np.nan, 0.9])
    g = binning.bin2d(x, y, (0, 1), (0, 1), bins=8)
    assert g.sum() == 1, "非有限値は数えない"


def test_mean2d_is_the_mean_of_the_events_in_each_bin():
    """色にするチャネルは、マスの中の平均。空のマスは 0、範囲の外は端の色。"""
    x = np.array([0.05, 0.05, 0.95, 0.95, 0.55, np.nan, 0.15])
    y = np.array([0.05, 0.05, 0.95, 0.95, 0.55, 0.15, 0.15])
    z = np.array([0.2, 0.6, 9.0, 9.0, -5.0, 0.5, np.nan])
    g = binning.mean2d(x, y, z, (0, 1), (0, 1), (0, 1), bins=10)
    assert g[0, 0] == pytest.approx(0.4)
    assert g[9, 9] == 1.0                    # 上にはみ出した値
    assert 0 < g[5, 5] < 1e-4                # 下にはみ出しても、細胞のいるマスは消えない
    assert g[1, 1] == 0                      # 値の無い細胞だけのマスは描かない
    assert (g > 0).sum() == 3
    # ゲートの中だけの平均
    m = np.array([True, False, True, True, True, True, True])
    assert binning.mean2d(x, y, z, (0, 1), (0, 1), (0, 1), bins=10, mask=m)[0, 0] == pytest.approx(0.2)


@pytest.mark.realdata
def test_histogram1d_conserves_events(store, sample_id):
    """1D も同様に合計保存。"""
    x = store.column(sample_id, "FSC-A")
    counts = binning.histogram1d(x, (0.0, 262144.0), bins=256)
    assert counts.shape == (256,)
    assert int(counts.sum()) == N_EVENTS
    # ★FSC-A は 21.19% が 262143 に張り付いているので最上位ビンが立つ
    assert counts[-1] >= N_EVENTS * 0.20


@pytest.mark.realdata
def test_density_rank_is_between_0_and_1(store, sample_id):
    x = store.column(sample_id, "FSC-A")
    y = store.column(sample_id, "SSC-A")
    grid = binning.bin2d(x, y, (0.0, 262144.0), (0.0, 262144.0), bins=128)

    rank = binning.density_rank(grid)
    assert rank.shape == grid.shape
    assert float(rank.min()) >= 0.0 and float(rank.max()) <= 1.0
    # 平滑しても、細胞のあるビンは必ず色が付く（1個でも消えない）
    soft = binning.density_rank(binning.smooth(grid), support=grid > 0)
    assert ((soft > 0) == (grid > 0)).all()
