"""§7 段階3 — `core/stats.py`（統計テーブル）。

固定する事実
  * %parent の分母は親マスクの count。P1 = 45.83% / P2 = 90.25% of P1 が
    統計テーブル側でも同じ数字になる
  * §1.8 の飽和: FSC-A **21.19%** / SSC-A **16.16%** / APC-Cy7-A 4.43%
  * §8.1 P8: 二重エクスポート（Tube_001_001）を母数に入れない
"""

from __future__ import annotations

import numpy as np
import pytest

from conftest import N_EVENTS
from core import gating, stats, transforms

pytestmark = [pytest.mark.stage3]


# ---------------------------------------------------------------------------
# ゲート統計
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_gate_stats_reproduce_45_83_and_90_25(store, sample_id, p1_p2_gates):
    """★段階3 の完了判定が統計テーブル側でも一致する。"""
    masks = gating.recompute(store, sample_id, p1_p2_gates, None)
    rows = stats.gate_stats(store, sample_id, p1_p2_gates, masks,
                            ["FSC-A", "SSC-A"], store.comp_key,
                            include_root=True)
    by_name = {r["name"]: r for r in rows}

    root = by_name["All Events"]
    assert root["n"] == N_EVENTS

    p1 = by_name["P1"]
    assert p1["n"] == 4583
    assert p1["pct_parent"] == pytest.approx(45.83, abs=0.005)
    assert p1["pct_total"] == pytest.approx(45.83, abs=0.005)

    p2 = by_name["P2"]
    assert p2["n"] == 4136
    assert p2["pct_parent"] == pytest.approx(90.25, abs=0.005)
    assert p2["pct_total"] == pytest.approx(41.36, abs=0.005)

    # 親→子の順に並ぶ
    names = [r["name"] for r in rows]
    assert names.index("P1") < names.index("P2")


@pytest.mark.realdata
def test_population_stats_keys_and_values(store, sample_id, p1_p2_gates):
    """§4.7 の契約キーが揃っていること。"""
    masks = gating.recompute(store, sample_id, p1_p2_gates, None)
    p1 = masks[p1_p2_gates[0]["id"]]
    col = store.column(sample_id, "PE-A")
    spec = transforms.suggest_display(store.channel_meta(sample_id, "PE-A"), col)
    t = transforms.build_transform(transforms.display_spec(spec))

    s = stats.population_stats(col, p1, transform=t, pnr=262144.0)
    for key in ("n", "median", "mean", "rcv", "gmfi",
                "pct_negative", "pct_saturated"):
        assert key in s, key
    assert s["n"] == 4583
    assert s["median"] == pytest.approx(float(np.median(col[p1])), rel=1e-9)
    assert s["gmfi"] is not None
    assert 0.0 <= s["pct_negative"] <= 100.0


@pytest.mark.realdata
def test_population_stats_without_transform_has_no_gmfi(store, sample_id):
    col = store.column(sample_id, "PE-A")
    s = stats.population_stats(col, None, transform=None)
    assert s["n"] == N_EVENTS
    assert s["gmfi"] is None


def test_population_stats_on_empty_population():
    """空母集団で落ちない（n=0, 指標は None）。"""
    col = np.array([1.0, 2.0, 3.0])
    s = stats.population_stats(col, np.zeros(3, dtype=bool))
    assert s["n"] == 0
    assert s["median"] is None


# ---------------------------------------------------------------------------
# §1.8 飽和レポート
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_saturation_report_matches_section_1_8(store, sample_id):
    """★§1.8: FSC-A 21.19% / SSC-A 16.16% / APC-Cy7-A 4.43% / Alexa 488-A 0.23%。

    取得時ゲインの問題で変換では救えない。UI に常時表示する（§8.5 R9）。
    """
    rep = stats.saturation_report(store, sample_id)
    assert rep["FSC-A"]["pct_at_max"] == pytest.approx(21.19, abs=0.01)
    assert rep["SSC-A"]["pct_at_max"] == pytest.approx(16.16, abs=0.01)
    assert rep["APC-Cy7-A"]["pct_at_max"] == pytest.approx(4.43, abs=0.01)
    assert rep["Alexa 488-A"]["pct_at_max"] == pytest.approx(0.23, abs=0.01)
    # 飽和判定は $PnR - 1 = 262143
    assert rep["FSC-A"]["pnr"] == 262144.0
    assert rep["FSC-A"]["max"] == pytest.approx(262143.0)


@pytest.mark.realdata
def test_saturation_report_includes_negative_fraction(store, sample_id,
                                                      fluor_names):
    """§1.8: 蛍光12chの 9.9〜18.1% が負値。SSC-A も 0.05% が負。"""
    rep = stats.saturation_report(store, sample_id)
    pct = [rep[n]["pct_negative"] for n in fluor_names]
    assert min(pct) > 6.0 and max(pct) < 20.0
    assert rep["SSC-A"]["pct_negative"] == pytest.approx(0.05, abs=0.02)


# ---------------------------------------------------------------------------
# §8.1 P8: 二重エクスポートを母数に入れない
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_duplicate_export_excluded_from_sample_count(data_dir):
    """ディスク9ファイルだが実体は8取得（§1.3）。"""
    from core.store import EventStore

    st = EventStore()
    try:
        for name in sorted(p.name for p in data_dir.glob("*.fcs")):
            st.open(str(data_dir / name))
        metas = st.list()
        assert len(metas) == 9
        analysable = [m for m in metas if m.duplicate_of is None]
        assert len(analysable) == 8, "★Tube_001_001 を数えると二重計上になる"
    finally:
        st.clear()
