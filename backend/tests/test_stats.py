"""`core/stats.py`（統計テーブル）。

固定する事実
  * %parent の分母は親マスクの count。P1 = 45.83% / P2 = 90.25% of P1 が
    統計テーブル側でも同じ数字になる
  * 飽和: FSC-A **21.19%** / SSC-A **16.16%** / APC-Cy7-A 4.43%
  * 二重エクスポート（Tube_001_001）を母数に入れない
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
    """契約キーが揃っていること。"""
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
# 二重エクスポートを母数に入れない
# ---------------------------------------------------------------------------
@pytest.mark.realdata
def test_duplicate_export_excluded_from_sample_count(data_dir):
    """ディスク9ファイルだが実体は8取得。"""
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


# ---------------------------------------------------------------------------
# 定義（FlowJo と同じ名前には同じ値）
# ---------------------------------------------------------------------------
def test_rcv_follows_flowjo_and_keeps_the_mad_version():
    """rCV = 100 × ½(P84.13 − P15.87) / 中央値。正規分布なら MAD 版と一致し、二峰性では離れる。"""
    rng = np.random.default_rng(0)
    one = rng.normal(1000, 100, 200_000)
    s = stats.population_stats(one, None)
    assert s["rcv"] == pytest.approx(10.0, abs=0.1) and s["rcv_mad"] == pytest.approx(10.0, abs=0.1)

    two = np.concatenate([rng.normal(1000, 50, 60_000), rng.normal(9000, 500, 40_000)])
    s = stats.population_stats(two, None)
    lo, mid, hi = np.percentile(two, [15.87, 50, 84.13])
    assert s["median"] == pytest.approx(mid) and s["rcv"] == pytest.approx(50 * (hi - lo) / mid)
    assert s["rcv_mad"] == pytest.approx(100 * 1.4826 * np.median(np.abs(two - mid)) / mid)
    assert s["rcv"] > 2 * s["rcv_mad"]


@pytest.mark.parametrize("n", [1, 2, 3, 7, 1000])
def test_quantiles_match_numpy(n):
    v = np.random.default_rng(n).normal(0, 1, n)
    qs = (0.0, 15.87, 50.0, 84.13, 100.0)
    assert stats._quantiles(v, qs) == pytest.approx(list(np.percentile(v, qs)))


def test_gmfi_does_not_move_with_the_display(api_client, tmp_path):
    """軸の表示（桁数・種類）を変えても gMFI は同じ。対数で保存された列では、ふつうの幾何平均。"""
    import _instruments as inst
    api_client.post("/api/session/reset?close_samples=true")
    p = inst.moflo(tmp_path / "m.fcs")
    s = api_client.post("/api/session/open", json={"paths": [str(p)]}).json()["samples"][0]
    body = {"sample_ids": [s["sample_id"]], "channels": ["FL1-Log_Height", "FL1-Height"], "include_root": True}

    def gmfi():
        r = api_client.post("/api/stats", json=body)
        assert r.status_code == 200, r.text
        return {k: v["gmfi"] for k, v in r.json()["rows"][0]["channels"].items()}

    before = gmfi()
    api_client.put("/api/session/client", json={
        "displays": {"FL1-Height": {"type": "logicle", "T": 1e6, "W": 1.5, "M": 4.5, "A": 0}}})
    assert gmfi() == before
    from api import deps
    v = np.asarray(deps.get_store().column(s["sample_id"], "FL1-Log_Height"), dtype=np.float64)
    assert before["FL1-Log_Height"] == pytest.approx(float(np.exp(np.log(v[v > 0]).mean())), rel=1e-3)
    api_client.post("/api/session/reset?close_samples=true")


def test_saturation_is_unknown_when_values_exceed_the_range(tmp_path):
    """★SONY の面積は $PnR を超えて書かれる。張り付きではないので「飽和」とは言わない。"""
    import _instruments as inst
    from core.store import EventStore
    st = EventStore()
    m = st.open(str(inst.sony(tmp_path / "s.fcs")))
    rows = stats.gate_stats(st, m.sample_id, [], {}, ["SSC-A", "FL1-A"], "raw", include_root=True)
    assert rows[0]["channels"]["SSC-A"]["pct_saturated"] is None
    assert rows[0]["channels"]["FL1-A"]["pct_saturated"] == 0.0
