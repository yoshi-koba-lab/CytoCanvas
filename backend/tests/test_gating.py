"""`core/gating.py`。

★完了判定（`.Experiment` から分かっている正解）
  * `.Experiment` の P1 を All.fcs に適用して **4583/10000 = 45.83%**
  * その中で P2 が **4136 = 90.25% of P1**

P1/P2 の頂点と適用結果は独立に検証済みなので、ゲート実装の正しさを
これで機械的に判定できる。

その他の契約
  * ゲート頂点は analysis space。表示変換を一切適用しない
  * 子ゲートは親マスクの True インデックス上でのみ評価する
  * 返り値は必ず全イベント長で、親で False の位置は False
"""

from __future__ import annotations

import numpy as np
import pytest

from conftest import N_EVENTS
from core import gatemask, gating

pytestmark = [pytest.mark.stage3]

#: ★既知の正解（段階3）
P1_COUNT = 4583
P1_PCT = 45.83
P2_COUNT = 4136
P2_PCT_OF_P1 = 90.25


# ---------------------------------------------------------------------------
# ★段階3 の完了判定
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_p1_gates_4583_events_on_all_fcs(store, sample_id, p1_p2_gates):
    """★P1（Polygon, FSC-A x SSC-A, 6頂点）で 4583/10000 = 45.83%。"""
    masks = gating.recompute(store, sample_id, p1_p2_gates, None)
    p1 = masks[p1_p2_gates[0]["id"]]

    assert p1.dtype == np.bool_
    assert p1.shape == (N_EVENTS,)
    assert int(p1.sum()) == P1_COUNT
    assert 100.0 * p1.sum() / N_EVENTS == pytest.approx(P1_PCT, abs=0.005)


@pytest.mark.realdata
def test_p2_gates_4136_events_within_p1(store, sample_id, p1_p2_gates):
    """★P2（Rectangle, SSC-W x SSC-H, 親=P1）で 4136 = 90.25% of P1。"""
    masks = gating.recompute(store, sample_id, p1_p2_gates, None)
    p1 = masks[p1_p2_gates[0]["id"]]
    p2 = masks[p1_p2_gates[1]["id"]]

    assert int(p2.sum()) == P2_COUNT
    assert 100.0 * p2.sum() / p1.sum() == pytest.approx(P2_PCT_OF_P1, abs=0.005)
    # ★子は必ず親の部分集合（親で False の位置は False）
    assert np.all(p2 <= p1)
    assert p2.shape == (N_EVENTS,)


@pytest.mark.realdata
def test_p2_uses_ssc_w_and_ssc_h_resolved_by_name(store, sample_id, p1_p2_gates):
    """★P2 の軸は SSC-W × SSC-H。列インデックス直書きだと壊れる。

    実データの $PnN 順では SSC-W が列4、SSC-H が列5（よくある順と逆）。
    """
    p2 = p1_p2_gates[1]
    assert p2["channels"] == ["SSC-W", "SSC-H"]
    names = list(store.channel_names(sample_id))
    assert names.index("SSC-W") == 4 and names.index("SSC-H") == 5

    # 軸を入れ替えると結果が変わる（＝名前で解決していることの陽性テスト）
    swapped = dict(p2)
    swapped["channels"] = ["SSC-H", "SSC-W"]
    swapped["id"] = "p2-swapped"
    m_ok = gating.apply_gate(store, sample_id, p2, None, None)
    m_ng = gating.apply_gate(store, sample_id, swapped, None, None)
    assert int(m_ok.sum()) != int(m_ng.sum())


@pytest.mark.realdata
def test_gate_vertices_stay_in_analysis_space(store, sample_id, p1_p2_gates):
    """★頂点はリニアチャネル値（0〜262143）のまま。

    表示変換（W）を変えてもゲートのイベント数は動かない。
    """
    for g in p1_p2_gates:
        assert g["space"] == "analysis"
        v = np.asarray(g["vertices"], dtype=float)
        assert v.min() >= 0.0
        assert v.max() <= 262_143.0 + 1e-6

    # display 変換を挟まないので、同じ入力なら何度でも同じ答え
    a = gating.recompute(store, sample_id, p1_p2_gates, None)
    b = gating.recompute(store, sample_id, p1_p2_gates, None)
    for k in a:
        assert np.array_equal(a[k], b[k])


@pytest.mark.realdata
def test_child_is_evaluated_within_parent_only(store, sample_id, p1_p2_gates):
    """親を無視して全イベントで評価すると数が増える。"""
    p2 = p1_p2_gates[1]
    within = gating.apply_gate(store, sample_id, p2, None, None)   # 親なし
    masks = gating.recompute(store, sample_id, p1_p2_gates, None)
    with_parent = masks[p2["id"]]
    assert int(with_parent.sum()) == P2_COUNT
    assert int(within.sum()) > P2_COUNT, "親で絞られていることの陽性テスト"


@pytest.mark.realdata
def test_recompute_only_recomputes_subtree(store, sample_id, p1_p2_gates):
    """`only` 指定で祖先のマスクを store から再利用する。"""
    full = gating.recompute(store, sample_id, p1_p2_gates, None)
    part = gating.recompute(store, sample_id, p1_p2_gates, None,
                            only=[p1_p2_gates[1]["id"]])
    for k, v in part.items():
        assert np.array_equal(v, full[k]), k


# ---------------------------------------------------------------------------
# ゲート種別（合成データ。実データ不要）
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_boolean_gates_end_to_end(store, sample_id, p1_p2_gates):
    """AND / NOT のブール演算ゲートを木の中で評価する。

    operand の否定は `"!g5"` の接頭辞形式（の例）で書ける。
    """
    p1_id = p1_p2_gates[0]["id"]
    p2_id = p1_p2_gates[1]["id"]
    gates = list(p1_p2_gates) + [
        {"id": "b_and", "parent": None, "name": "P1 and not P2",
         "type": "boolean", "op": "and", "operands": [p1_id, "!" + p2_id],
         "space": "analysis"},
        {"id": "b_not", "parent": None, "name": "not P1",
         "type": "boolean", "op": "not", "operands": [p1_id],
         "space": "analysis"},
        {"id": "b_or", "parent": None, "name": "P1 or P2",
         "type": "boolean", "op": "or", "operands": [p1_id, p2_id],
         "space": "analysis"},
    ]
    m = gating.recompute(store, sample_id, gates, None)
    p1, p2 = m[p1_id], m[p2_id]

    assert np.array_equal(m["b_and"], p1 & ~p2)
    assert np.array_equal(m["b_not"], ~p1)
    assert np.array_equal(m["b_or"], p1 | p2)
    # P2 は P1 の部分集合なので数が決まる
    assert int(m["b_and"].sum()) == P1_COUNT - P2_COUNT == 447
    assert int(m["b_not"].sum()) == N_EVENTS - P1_COUNT
    assert int(m["b_or"].sum()) == P1_COUNT


def test_polygon_mask_matches_matplotlib_oracle():
    """★自前 ray casting が matplotlib.path と完全一致する（凹・自己交差・頂点の数もまちまち）。"""
    Path = pytest.importorskip("matplotlib.path", reason="matplotlib は任意（オラクル用）").Path
    rng = np.random.default_rng(2026)
    # 全点を調べる道と、囲む四角で先に絞る道の、両方を通す
    for n in (20_000, gatemask._BBOX_MIN_EVENTS + 4096):
        for _ in range(20):
            verts = rng.uniform(-1e5, 3e5, (int(rng.integers(3, 25)), 2))
            xy = rng.uniform(-1e5, 3e5, (n, 2))
            mine = gatemask.polygon_mask(xy[:, 0], xy[:, 1], verts)
            assert np.array_equal(mine, Path(verts).contains_points(xy))


def test_polygon_shapes():
    x, y = np.array([1.0, 6.0, 6.0, 6.0, 11.0]), np.array([5.0, 1.0, 5.0, 9.0, 5.0])
    square = np.array([[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0]])
    assert gatemask.polygon_mask(x, y, square).tolist() == [True, True, True, True, False]
    # 始点をもう一度書いて閉じた並びでも同じ
    assert gatemask.polygon_mask(x, y, np.vstack([square, square[:1]])).tolist() == \
        [True, True, True, True, False]
    # C の字の窪みは外側
    c = np.array([[0.0, 0.0], [10.0, 0.0], [10.0, 3.0], [3.0, 3.0], [3.0, 7.0], [10.0, 7.0],
                  [10.0, 10.0], [0.0, 10.0]])
    assert gatemask.polygon_mask(x, y, c).tolist() == [True, True, False, True, False]
    # つぶれた形には何も入らない
    flat = np.array([[0.0, 5.0], [10.0, 5.0], [20.0, 5.0]])
    assert not gatemask.polygon_mask(x, y, flat).any()


def test_rect_and_range_boundaries_are_closed():
    """境界の扱いを明文化する: rect / range は閉区間。"""
    x = np.array([0.0, 1.0, 2.0, 3.0])
    y = np.array([0.0, 1.0, 2.0, 3.0])
    m = gatemask.rect_mask(x, y, 1.0, 2.0, 1.0, 2.0)
    assert m.tolist() == [False, True, True, False]
    assert gatemask.rect_mask(x, y, 2.0, 1.0, 2.0, 1.0).tolist() == m.tolist()      # 逆に引いても同じ
    r = gatemask.range_mask(x, 1.0, 2.0)
    assert r.tolist() == [False, True, True, False]
    assert gatemask.range_mask(x, None, 2.0).tolist() == [True, True, True, False]


class _Columns:
    """列だけを持つ store。"""

    def __init__(self, **cols):
        self._cols = {k: np.asarray(v, dtype=np.float32) for k, v in cols.items()}

    def n_events(self, sample_id):
        return next(iter(self._cols.values())).size

    def column(self, sample_id, name, comp_key=None):
        return self._cols[name]


def test_open_sides_take_in_the_events_beyond_the_edge():
    """枠の端まで引いたゲートは、軸の外に並んだ細胞も含む（それ以外の側は今までどおり）。"""
    store = _Columns(x=[-500, 0, 5, 50, 5000, 5], y=[5, 5, 5, 5, 5, 500])

    def hits(**gate):
        gate = {"id": "g", "channels": ["x", "y"], **gate}
        return gating.apply_gate(store, "s", gate, None, None).tolist()

    span = dict(type="range", channels=["x"], lo=1, hi=100)
    assert hits(**span) == [False, False, True, True, False, True]
    assert hits(**span, open=["x-"]) == [True, True, True, True, False, True]
    assert hits(**span, open=["x-", "x+"]) == [True] * 6

    box = dict(type="rect", xmin=1, xmax=100, ymin=1, ymax=100)
    corners = [[1, 1], [100, 1], [100, 100], [1, 100]]
    # 頂点の並びの向き・始まりは、結果に関係しない
    for shape in (box, dict(type="polygon", vertices=corners),
                  dict(type="polygon", vertices=corners[2::-1] + corners[3:])):
        assert hits(**shape) == [False, False, True, True, False, False]
        assert hits(**shape, open=["x-"]) == [True, True, True, True, False, False]
        assert hits(**shape, open=["x+"]) == [False, False, True, True, True, False]
        assert hits(**shape, open=["y+"]) == [False, False, True, True, False, True]
        assert hits(**shape, open=["x-", "x+", "y-", "y+"]) == [True] * 6


def test_open_polygon_is_open_only_where_it_touches_the_edge():
    """端に触れているのが y = 0〜10 だけなら、その高さの細胞だけが入る。"""
    store = _Columns(x=[-5, -5, 50, 50], y=[5, 50, 5, 50])
    tall = {"id": "g", "type": "polygon", "channels": ["x", "y"], "open": ["x-"],
            "vertices": [[1, 0], [100, 0], [100, 100], [30, 100], [30, 10], [1, 10]]}
    assert gating.apply_gate(store, "s", tall, None, None).tolist() == [True, False, True, True]


def test_ellipse_mask():
    x = np.array([0.0, 1.0, 0.0, 3.0])
    y = np.array([0.0, 0.0, 2.0, 0.0])
    m = gatemask.ellipse_mask(x, y, 0.0, 0.0, 2.0, 2.0, 0.0)
    assert m.tolist() == [True, True, True, False]
    # 横長を 90° 回すと縦長
    assert gatemask.ellipse_mask(x, y, 0.0, 0.0, 3.0, 1.0, 0.0).tolist() == [True, True, False, True]
    assert gatemask.ellipse_mask(x, y, 0.0, 0.0, 3.0, 1.0, np.pi / 2).tolist() == [True, True, True, False]


def test_quadrant_masks_are_exclusive_and_exhaustive():
    """4象限は排他かつ全体を覆う。分割線上は「右」「上」に入れる。"""
    rng = np.random.default_rng(11)
    x = rng.uniform(-1, 1, 5000)
    y = rng.uniform(-1, 1, 5000)
    qs = gatemask.quadrant_masks(x, y, 0.0, 0.0)
    stack = np.stack([np.asarray(qs[k]) for k in sorted(qs)])
    assert stack.sum(axis=0).tolist() == [1] * 5000
    at = gatemask.quadrant_masks(np.array([-1.0, 1.0, -1.0, 1.0, 0.0]),
                               np.array([1.0, 1.0, -1.0, -1.0, 0.0]), 0.0, 0.0)
    assert {k: np.flatnonzero(v).tolist() for k, v in at.items()} == \
        {"Q1": [0], "Q2": [1, 4], "Q3": [2], "Q4": [3]}


def test_boolean_masks():
    a = np.array([True, True, False, False])
    b = np.array([True, False, True, False])
    assert gatemask.boolean_mask("and", [a, b]).tolist() == [True, False, False, False]
    assert gatemask.boolean_mask("or", [a, b]).tolist() == [True, True, True, False]
    assert gatemask.boolean_mask("not", [a]).tolist() == [False, False, True, True]


def test_non_finite_events_fall_outside_every_gate():
    """NaN / Inf は全ゲートで False（ゲート外）。落ちずに除外される。"""
    x = np.array([1.0, np.nan, np.inf, -np.inf, 1.0])
    y = np.array([1.0, 1.0, 1.0, 1.0, np.nan])
    assert gatemask.rect_mask(x, y, 0.0, 2.0, 0.0, 2.0).tolist() == \
        [True, False, False, False, False]
    verts = np.array([[0.0, 0.0], [2.0, 0.0], [2.0, 2.0], [0.0, 2.0]])
    assert gatemask.polygon_mask(x, y, verts).tolist() == \
        [True, False, False, False, False]


def test_gate_type_names_are_normalized():
    """`.Experiment` の "Polygon" と GatingML の "RectangleGate" を吸収する。"""
    assert gating.normalize_gate_type({"type": "Polygon"}) == "polygon"
    assert gating.normalize_gate_type({"type": "Rectangle"}) == "rect"
    assert gating.normalize_gate_type({"type": "RectangleGate"}) == "rect"
    assert gating.normalize_gate_type({"type": "PolygonGate"}) == "polygon"


def test_resolve_tree_orders_parents_before_children():
    gates = [
        {"id": "c", "parent": "b", "type": "rect", "channels": ["x", "y"]},
        {"id": "a", "parent": None, "type": "rect", "channels": ["x", "y"]},
        {"id": "b", "parent": "a", "type": "rect", "channels": ["x", "y"]},
    ]
    order = gating.resolve_tree(gates)
    assert order.index("a") < order.index("b") < order.index("c")

    # 組み合わせのゲートは、材料のあと
    both = {"id": "x", "parent": None, "type": "boolean", "op": "and", "operands": ["a", "!c"]}
    order = gating.resolve_tree([both, *gates])
    assert max(order.index("a"), order.index("c")) < order.index("x")


def test_broken_trees_are_refused():
    gate = {"type": "range", "channels": ["x"], "lo": 0, "hi": 1}
    with pytest.raises(ValueError):
        gating.resolve_tree([{**gate, "id": "a", "parent": "b"}, {**gate, "id": "b", "parent": "a"}])
    with pytest.raises(ValueError):
        gating.resolve_tree([{**gate, "id": "a", "parent": "gone"}])


def test_only_what_is_asked_for_is_computed():
    """`need` は祖先まで、`only` は子孫まで。使わないサンプルのゲートは、子孫ごと飛ばす。"""
    rng = np.random.default_rng(42)
    store = _Columns(x=rng.uniform(0, 10, 20_000), y=rng.uniform(0, 10, 20_000))
    box = {"type": "rect", "channels": ["x", "y"], "xmin": 0, "xmax": 10, "ymin": 0, "ymax": 10}
    gates = [{**box, "id": "p", "parent": None, "xmax": 5}, {**box, "id": "c", "parent": "p", "ymax": 5},
             {"id": "n", "parent": None, "type": "boolean", "op": "not", "operands": ["p"]},
             {"id": "x", "parent": None, "type": "boolean", "op": "and", "operands": ["c", "!n"]}]
    full = gating.recompute(store, "s", gates, "raw")
    x, y = store.column("s", "x"), store.column("s", "y")
    assert np.array_equal(full["c"], (x <= 5) & (y <= 5))
    assert np.array_equal(full["n"], ~full["p"]) and np.array_equal(full["x"], full["c"])

    need = gating.recompute(store, "s", gates, "raw", need=["c"])
    assert set(need) == {"p", "c"} and np.array_equal(need["c"], full["c"])
    only = gating.recompute(store, "s", gates, "raw", only=["c"])
    assert {"c", "x"} <= set(only) and np.array_equal(only["c"], full["c"])
    elsewhere = gating.recompute(store, "s", [{**gates[0], "applies_to": ["other"]}, gates[1]], "raw")
    assert not {"p", "c"} & set(elsewhere)


def test_mask_pack_roundtrip():
    """store がマスクを持つ形（np.packbits）から、元に戻る。"""
    rng = np.random.default_rng(5)
    m = rng.random(10_007) > 0.5
    assert np.array_equal(gatemask.unpack(gatemask.pack(m), m.size), m)


# ---------------------------------------------------------------------------
# comp_key の突き合わせ
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_comp_key_mismatch_warns_for_fluorescence_gates_only(store, sample_id,
                                                             p1_p2_gates):
    """★補正行列が変わったら蛍光軸のゲートだけ警告する。

    P1/P2 は scatter だけなので、補正を変えても警告は出ない。
    """
    fluor = set(store.fluor_names(sample_id))
    scatter_gates = [dict(g, comp_key="old") for g in p1_p2_gates]
    assert gating.check_comp_keys(scatter_gates, "new", fluor) == []

    fluor_gate = [{"id": "gf", "parent": None, "name": "PE+",
                   "type": "rect", "channels": ["PE-A", "APC-A"],
                   "xmin": 0.0, "xmax": 1e5, "ymin": 0.0, "ymax": 1e5,
                   "space": "analysis", "comp_key": "old"}]
    warns = gating.check_comp_keys(fluor_gate, "new", fluor)
    assert len(warns) == 1
    assert "COMP_KEY_MISMATCH" in repr(warns)


@pytest.mark.realdata
def test_gate_counts_change_when_compensation_changes(store, sample_id,
                                                      S_recommended, fluor_names):
    """補正を変えると蛍光ゲートのイベント数は動く（＝comp_key を記録する理由）。"""
    gate = {"id": "gf", "parent": None, "name": "PE+", "type": "rect",
            "channels": ["PE-A", "APC-A"],
            "xmin": 1000.0, "xmax": 262144.0, "ymin": -1e5, "ymax": 262144.0,
            "space": "analysis"}
    raw_key = store.comp_key
    assert raw_key == "raw"
    n_raw = int(gating.apply_gate(store, sample_id, gate, None, raw_key).sum())

    store.set_compensation(S_recommended, fluor_names)
    try:
        new_key = store.comp_key
        assert new_key != raw_key
        n_comp = int(gating.apply_gate(store, sample_id, gate, None, new_key).sum())
        assert n_comp != n_raw
    finally:
        # ★session スコープの store を共有しているので必ず元に戻す
        store.set_compensation(None, fluor_names)
    assert store.comp_key == raw_key
