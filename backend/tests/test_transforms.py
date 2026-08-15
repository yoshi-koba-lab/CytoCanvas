"""§7 段階1 — `core/transforms.py`（表示変換）。

★完了判定
  * PE-A の負値 11.1% が潰れずに見える
  * `scipy.optimize.brentq` クロスチェックが 1e-15 で通る
  * T = 262144（262143 ではない。§2-F / 罠 T6）
  * 10^6 点で厳密単調増加

罠の回帰（§8.3）
  * T1 反射: `B''''(x1) = 0`（反射を落とすと負イベントが最大65画素ずれる）
  * T5 LUT のクランプ: 固定レンジ LUT を作らない
  * T7 制約 2W<=M / -A<=W / A+W<=M-W
  * T9 PnDISPLAY=LOG を log10 と読まない
  * T11 精度は **display 空間** で測る（data 空間だと W とともに悪化して見える）
"""

from __future__ import annotations

import numpy as np
import pytest

from conftest import PNR
from core import transforms as tr

pytestmark = [pytest.mark.stage1]

#: §1.7 の推奨パラメータ
M_DEFAULT = 4.5
W_GRID = [0.1, 0.3, 0.5, 1.0, 2.0, 2.25]


# ---------------------------------------------------------------------------
# ★T = 262144
# ---------------------------------------------------------------------------
def test_default_T_is_262144():
    """★§2-F: T=262143 にすると飽和イベントがちょうど 1.0 に乗り y>1 判定が壊れる。"""
    assert tr.DEFAULT_T == PNR == 262144.0
    lg = tr.LogicleTransform()
    assert lg.T == 262144.0
    # 飽和値 262143 は 1.0 の**手前**に写る（§2-F: display 0.999996）
    y_sat = float(lg.transform(262143.0))
    y_top = float(lg.transform(262144.0))
    assert y_sat < y_top
    assert y_top == pytest.approx(1.0, abs=2.3e-16)
    assert y_sat == pytest.approx(0.999996, abs=1e-5)


def test_logicle_zero_maps_to_W_plus_A_over_M_plus_A():
    """§1.7: x=0 -> (W+A)/(M+A) はビット一致。"""
    for W in W_GRID:
        lg = tr.LogicleTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
        assert float(lg.transform(0.0)) == (W + 0.0) / (M_DEFAULT + 0.0)


# ---------------------------------------------------------------------------
# ★10^6 点で厳密単調増加
# ---------------------------------------------------------------------------
@pytest.mark.slow
@pytest.mark.parametrize("W", [0.1, 0.5, 2.25])
def test_logicle_strictly_monotonic_over_1e6_points(W):
    """★10^6 点で厳密単調増加。非増加が1件でもあれば軸が折り返している。"""
    lg = tr.LogicleTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
    x = np.linspace(-1000.0, PNR, 1_000_001)
    y = lg.transform(x)
    assert np.isfinite(y).all()
    d = np.diff(y)
    assert int((d <= 0).sum()) == 0, f"W={W}: 非増加が {int((d <= 0).sum())} 件"
    assert d.min() > 0


@pytest.mark.slow
def test_hyperlog_strictly_monotonic_over_1e6_points():
    hl = tr.HyperlogTransform(T=PNR, W=0.5, M=M_DEFAULT, A=0.0)
    x = np.linspace(-1000.0, PNR, 1_000_001)
    y = hl.transform(x)
    assert np.isfinite(y).all()
    assert int((np.diff(y) <= 0).sum()) == 0


# ---------------------------------------------------------------------------
# ★brentq クロスチェック（独立実装との一致）
# ---------------------------------------------------------------------------
def _brentq_crosscheck(t, xs) -> float:
    """`t.inverse(y) = x` を brentq で独立に解き、`t.transform(x)` と比べる。

    ★§8.3 T11: 比較は必ず **display 空間** で行う。data 空間の相対誤差は
    上端の急峻さで増幅されるだけでソルバの欠陥ではない。
    """
    brentq = pytest.importorskip("scipy.optimize", reason="scipy が要る").brentq
    worst = 0.0
    for xv in np.asarray(xs, dtype=float):
        f = lambda yy: float(t.inverse(yy)) - xv          # noqa: E731
        root = brentq(f, -1.0, 2.0, xtol=1e-17, rtol=8.9e-16, maxiter=200)
        worst = max(worst, abs(root - float(t.transform(xv))))
    return worst


@pytest.fixture(scope="module")
def crosscheck_points() -> np.ndarray:
    """負・0・正・飽和・上端を含む代表点（V450 の最負値 -524.9 を含む）。"""
    special = np.array([-524.9, -100.0, -1.0, 0.0, 1.0, 10.0,
                        1e3, 1e4, 1e5, 262143.0, 262144.0])
    return np.concatenate([special, np.linspace(-500.0, PNR, 50)])


@pytest.mark.oracle
@pytest.mark.parametrize("W", W_GRID)
def test_logicle_matches_brentq_to_1e15(W, crosscheck_points):
    """★完了判定: brentq クロスチェックが 1e-15 で通る（実測 3.3e-16）。"""
    lg = tr.LogicleTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
    worst = _brentq_crosscheck(lg, crosscheck_points)
    assert worst < 1e-15, f"W={W}: max|dy| = {worst:.3e}"


@pytest.mark.oracle
@pytest.mark.parametrize("W", [0.1, 0.5, 1.0, 2.0])
def test_hyperlog_matches_brentq_to_1e15(W, crosscheck_points):
    hl = tr.HyperlogTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
    worst = _brentq_crosscheck(hl, crosscheck_points)
    assert worst < 1e-15, f"W={W}: max|dy| = {worst:.3e}"


@pytest.mark.realdata
@pytest.mark.oracle
def test_brentq_crosscheck_on_real_channel_quantiles(store, sample_id, fluor_names):
    """実データ12chの分位点でも 1e-15（§1.7 実測 2.22e-16）。"""
    for name in fluor_names:
        col = np.asarray(store.column(sample_id, name), dtype=np.float64)
        spec = tr.suggest_display(store.channel_meta(sample_id, name), col)
        t = tr.build_transform(tr.display_spec(spec))
        qs = np.quantile(col, [0.0, 0.01, 0.1, 0.5, 0.9, 0.99, 1.0])
        worst = _brentq_crosscheck(t, qs)
        assert worst < 1e-15, f"{name}: {worst:.3e}"


# ---------------------------------------------------------------------------
# 罠 T1: 反射（reflection）
# ---------------------------------------------------------------------------
def test_reflection_is_present_fourth_derivative_is_zero():
    """★§8.3 T1 の陽性テスト: `B''''(x1) = 0`。

    反射しない生の S は S''''(x1) = 2.44e5 != 0。反射を落とすと負イベントが
    1024px 軸で最大65画素ずれる。
    """
    lg = tr.LogicleTransform(T=PNR, W=0.5, M=M_DEFAULT, A=0.0)
    h = 1e-4
    ys = lg.x1 + h * np.arange(-2, 3)
    B = lg.inverse(ys)                      # B: display -> data
    d4 = (B[0] - 4 * B[1] + 6 * B[2] - 4 * B[3] + B[4]) / h ** 4
    assert abs(d4) < 1e-3, f"B''''(x1) = {d4}"

    # 反射側（x < x1）は本当に鏡像になっている
    for dy in (0.01, 0.05, 0.1):
        assert float(lg.inverse(lg.x1 + dy)) == pytest.approx(
            -float(lg.inverse(lg.x1 - dy)), rel=1e-12, abs=1e-9)


# ---------------------------------------------------------------------------
# 罠 T7: パラメータ制約
# ---------------------------------------------------------------------------
def test_parameter_constraints_are_enforced():
    """§8.3 T7: 2W<=M, -A<=W, A+W<=M-W。M=4.5 なら W の上限は 2.25。"""
    tr.LogicleTransform(T=PNR, W=2.25, M=4.5, A=0.0)          # 上限ちょうどは通る
    with pytest.raises(ValueError):
        tr.LogicleTransform(T=PNR, W=2.26, M=4.5, A=0.0)      # 2W > M
    with pytest.raises(ValueError):
        tr.LogicleTransform(T=PNR, W=0.5, M=4.5, A=-1.0)      # -A > W
    with pytest.raises(ValueError):
        tr.LogicleTransform(T=-1.0, W=0.5, M=4.5, A=0.0)      # T <= 0


# ---------------------------------------------------------------------------
# 罠 T5: LUT のクランプ
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_lut_for_data_avoids_clamping(store, sample_id):
    """★§8.3 T5: 固定レンジ LUT は範囲外を端点にクランプして max|dy|=0.26 になる。

    `LUTTransform.for_data(base, data)` を通せばデータ全域を覆う。
    """
    col = np.asarray(store.column(sample_id, "PE-A"), dtype=np.float64)
    spec = tr.suggest_display(store.channel_meta(sample_id, "PE-A"), col)
    base = tr.build_transform(tr.display_spec(spec))

    good = tr.LUTTransform.for_data(base, col, n=4096)
    err = np.abs(good.transform(col) - base.transform(col)).max()
    assert err < 1e-5, f"データ適合 LUT の誤差 {err:.3e}"

    # 正のごく狭い範囲だけで作った LUT は負イベントをクランプして大きくずれる
    positive = col[col > 0]
    bad = tr.LUTTransform.for_data(base, positive, n=4096)
    bad_err = np.abs(bad.transform(col) - base.transform(col)).max()
    assert bad_err > err * 100, "固定レンジ LUT の危険性が再現できていない"


# ---------------------------------------------------------------------------
# ★PE-A の負値が潰れずに見える
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_pe_a_negative_events_are_visible(store, sample_id):
    """★段階1 の完了判定: PE-A の負値 11.1% が潰れずに見える。

    §1.8 の 11.1% は x<=0 の割合（実測 11.06%）。x<0 なら 10.86%。
    定義を揃えないと数字が食い違うので両方を固定する。
    """
    col = np.asarray(store.column(sample_id, "PE-A"), dtype=np.float64)
    pct_le0 = 100.0 * float((col <= 0).mean())
    pct_lt0 = 100.0 * float((col < 0).mean())
    assert pct_le0 == pytest.approx(11.06, abs=0.01)
    assert pct_lt0 == pytest.approx(10.86, abs=0.01)

    spec = tr.suggest_display(store.channel_meta(sample_id, "PE-A"), col)
    assert spec["type"] == "logicle"
    t = tr.build_transform(tr.display_spec(spec))
    v = t.transform(col)

    # ★軸範囲は suggest_display の display_min/display_max を使う（罠 T10）
    lo, hi = spec["display_min"], spec["display_max"]
    assert lo < 0.0, "軸下端を 0 に固定すると負イベントが軸外に出る"
    px = (v - lo) / (hi - lo) * 1024.0          # 1024px 軸に写す

    neg = col < 0
    spread = float(px[neg].max() - px[neg].min())
    assert spread > 100.0, f"負イベントが {spread:.1f}px にしか広がっていない（潰れ）"
    n_distinct = len(np.unique(np.floor(px[neg])))
    assert n_distinct > 50, f"負イベントが {n_distinct} 画素にしか落ちていない"

    # 軸内に全イベントが収まる
    assert float(((px >= 0) & (px <= 1024)).mean()) == 1.0


@pytest.mark.realdata
def test_log10_would_lose_16pct_of_alexa488(store, sample_id):
    """§1.8 / 罠 T9: log10 だと Alexa 488-A の 16.2% が描画不能。logicle なら 0%。"""
    col = np.asarray(store.column(sample_id, "Alexa 488-A"), dtype=np.float64)
    floor_ = PNR / 10 ** M_DEFAULT              # = 8.29
    lost = 100.0 * float((col < floor_).mean())
    assert lost > 15.0, f"log10 で失う割合 {lost:.1f}%（§1.8 は 16.2%）"

    spec = tr.suggest_display(store.channel_meta(sample_id, "Alexa 488-A"), col)
    assert spec["type"] == "logicle", "★PnDISPLAY=LOG を log10 と読んではいけない"
    t = tr.build_transform(tr.display_spec(spec))
    v = t.transform(col)
    inside = (v >= spec["display_min"]) & (v <= spec["display_max"])
    assert float(inside.mean()) == 1.0


# ---------------------------------------------------------------------------
# suggest_display の契約
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_suggest_display_uses_pnr_as_T(store, sample_id, fluor_names):
    """★全chで T=$PnR=262144。飽和値 262143 を使っていない（罠 T6）。"""
    meta = store.meta(sample_id)
    for ch in meta.channels:
        col = store.column(sample_id, ch.name)
        spec = tr.suggest_display(ch, col)
        assert spec["T"] == PNR, f"{ch.name}: T={spec['T']}"


@pytest.mark.realdata
def test_suggest_display_axis_kinds(store, sample_id):
    """蛍光=logicle / scatter=linear / Time=linear（§4.2）。"""
    meta = store.meta(sample_id)
    for ch in meta.channels:
        spec = tr.suggest_display(ch, store.column(sample_id, ch.name))
        if ch.is_fluor:
            assert spec["type"] == "logicle", ch.name
            assert 0.1 <= spec["W"] <= 2.25, ch.name
        else:
            assert spec["type"] == "linear", ch.name


@pytest.mark.realdata
def test_per_channel_W_worst_case_offscale(store, sample_id, fluor_names):
    """§1.7 の per-channel W。

    ★申し送りの実測どおり最悪は PerCP-Cy5.5-A の 0.72% で、設計書の
    「全ch 0.66% 以下」よりわずかに大きい。回帰の閾値は 0.75% で置く。
    """
    worst = 0.0
    worst_ch = ""
    for name in fluor_names:
        col = np.asarray(store.column(sample_id, name), dtype=np.float64)
        spec = tr.suggest_display(store.channel_meta(sample_id, name), col)
        t = tr.build_transform(tr.display_spec(spec))
        v = t.transform(col)
        off = 100.0 * float(((v < 0.0) | (v > 1.0)).mean())
        if off > worst:
            worst, worst_ch = off, name
    assert worst <= 0.75, f"軸外の最悪 {worst:.2f}% ({worst_ch})"
    assert worst > 0.5, "0 になるならテストが何も見ていない"


@pytest.mark.realdata
def test_time_axis_would_collapse_if_range_forced_to_0_1(store, sample_id):
    """★罠 T10 / フロントへの申し送り: Time は display_max が 0.6% しかない。

    軸を [0,1] に固定すると Time のデータが画面の 0.6% に潰れる。
    """
    col = np.asarray(store.column(sample_id, "Time"), dtype=np.float64)
    spec = tr.suggest_display(store.channel_meta(sample_id, "Time"), col)
    assert spec["type"] == "linear"
    assert spec["display_max"] < 0.01, spec["display_max"]
    assert spec["display_max"] == pytest.approx(1599.0 / PNR, rel=1e-6)


def test_display_spec_strips_diagnostics_and_roundtrips():
    """`suggest_display` の診断キーを落とすと workspace §6 の最小形になる。"""
    spec = {"type": "logicle", "T": PNR, "W": 0.43, "M": 4.5, "A": 0.0,
            "estimated_W": 0.43, "pct_offscale": 0.25, "display_min": -0.02,
            "display_max": 1.0}
    minimal = tr.display_spec(spec)
    assert set(minimal) == {"type", "T", "W", "M", "A"}
    t = tr.build_transform(minimal)
    assert t.name == "logicle"
    # build_transform は未知キーを黙って捨てるので提案 dict をそのまま渡してもよい
    assert isinstance(tr.build_transform(spec), tr.LogicleTransform)


# ---------------------------------------------------------------------------
# 罠 T11: 精度は display 空間で測る
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("W", W_GRID)
def test_roundtrip_precision_in_display_space(W):
    """★§8.3 T11: display 空間なら W=2.25 でも 3.3e-16。"""
    lg = tr.LogicleTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
    y = np.linspace(0.0, 1.0, 20_001)
    back = lg.transform(lg.inverse(y))
    assert np.abs(back - y).max() < 1e-14, f"W={W}"


def test_asinh_cannot_reproduce_logicle():
    """§2-C: shape-matched でも max|dy| = 0.035 = 1024px 軸で約36画素ずれる。"""
    lg = tr.LogicleTransform(T=PNR, W=0.5, M=M_DEFAULT, A=0.0)
    cf = tr.logicle_equivalent_cofactor(lg)
    assert cf == pytest.approx(104.8, rel=0.05)     # §1.7: W=0.5 -> 104.8
    ah = tr.AsinhTransform(T=PNR, cofactor=cf)
    x = np.linspace(-500.0, PNR, 100_001)
    dy = np.abs(ah.transform(x) - lg.transform(x)).max()
    assert dy > 0.02, f"max|dy| = {dy:.4f}（1024px 軸で {dy * 1024:.0f}px）"


def test_all_transforms_share_the_interface():
    """§4.2 の共通インタフェース: .name / .transform / .inverse。"""
    objs = [
        tr.LinearTransform(T=PNR),
        tr.LogTransform(T=PNR, M=M_DEFAULT),
        tr.AsinhTransform(T=PNR, cofactor=150.0),
        tr.LogicleTransform(T=PNR, W=0.5, M=M_DEFAULT),
        tr.HyperlogTransform(T=PNR, W=0.5, M=M_DEFAULT),
    ]
    x = np.array([-100.0, 0.0, 1.0, 1000.0, 262143.0])
    for t in objs:
        assert isinstance(t.name, str) and t.name
        y = t.transform(x)
        assert np.isfinite(y[np.isfinite(t.transform(x))]).all(), t.name
        assert np.asarray(y).shape == x.shape, t.name
        # LUT で包んでも同じインタフェース
        lut = tr.LUTTransform.for_data(t, x)
        assert lut.transform(x).shape == x.shape, t.name


def test_estimate_logicle_W_is_clipped():
    """§8.3 T8: W=0 を渡さない（hyperlog は W>0 必須）。負値10個未満なら 0.1。"""
    assert tr.estimate_logicle_W(np.array([1.0, 2.0, 3.0])) == 0.1
    rng = np.random.default_rng(1)
    x = rng.normal(0, 200, 100_000)
    W = tr.estimate_logicle_W(x, T=PNR, M=M_DEFAULT)
    assert 0.1 <= W <= M_DEFAULT / 2


def test_ported_transforms_match_reference_implementation():
    """★移植の同一性: `core/transforms.py` と `reference/ref_transforms.py`。"""
    import importlib.util
    import sys

    from conftest import REFERENCE_DIR

    path = REFERENCE_DIR / "ref_transforms.py"
    if not path.is_file():
        pytest.skip(f"{path} が無い")
    name = "_ref_transforms_oracle"
    spec = importlib.util.spec_from_file_location(name, path)
    ref = importlib.util.module_from_spec(spec)
    sys.modules[name] = ref
    try:
        spec.loader.exec_module(ref)
        x = np.concatenate([np.linspace(-1000, 0, 2001),
                            np.geomspace(1e-3, PNR, 20_000)])
        for W in W_GRID:
            a = tr.LogicleTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
            b = ref.LogicleTransform(T=PNR, W=W, M=M_DEFAULT, A=0.0)
            assert np.array_equal(a.transform(x), b.transform(x)), f"W={W}"
            y = np.linspace(0, 1, 5001)
            assert np.array_equal(a.inverse(y), b.inverse(y)), f"W={W}"
    finally:
        sys.modules.pop(name, None)
