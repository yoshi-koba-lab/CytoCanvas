"""core/channels.py・core/axes.py — 装置ごとの列の役割と、開いた直後の軸。"""

from __future__ import annotations

import numpy as np
import pytest

import _instruments as inst
from core import axes
from core.channels import ChannelMeta, classify_channels, parse_name, role_of_name, scatter_pair
from core.fcsfile import FCSFile
from core.store import EventStore


def _open(path):
    st = EventStore()
    return st, st.open(str(path))


def _off(meta, st) -> dict[str, tuple[float, float]]:
    """既定の軸で、上・下にはみ出す割合（%）。下は正の値だけ数える。"""
    out = {}
    for c in meta.channels:
        ax = meta.axes[c.name]
        v = np.asarray(st.column(meta.sample_id, c.name), dtype=np.float64)
        lo = ax["T"] / 10 ** ax["M"] if ax["type"] == "log" else 0
        pos = v[v > 0]
        out[c.name] = (100 * float((v > ax["T"]).mean()),
                       100 * float((pos < lo).mean()) if pos.size else 0.0)
    return out


@pytest.mark.parametrize("name,want", [
    ("FSC-A", ("FSC", "area", False)), ("SSC-Width", ("SSC", "width", False)),
    ("FL1-Log_Height", ("FL1", "height", True)), ("FS INT LIN", ("FS", "area", False)),
    ("FL3 INT LOG", ("FL3", "area", True)), ("SS PEAK LIN", ("SS", "height", False)),
    ("PE-Cy7-A", ("PE-Cy7", "area", False)), ("CD45RA", ("CD45RA", "", False)),
    ("Alexa Fluor 488-A", ("Alexa Fluor 488", "area", False)), ("FL4", ("FL4", "", False)),
])
def test_names_are_split_into_detector_and_measurement(name, want):
    assert parse_name(name) == want


@pytest.mark.parametrize("name,role", [
    ("FSC-A", "fsc"), ("FS INT LIN", "fsc"), ("FALS", "fsc"), ("SSC-Area", "ssc"), ("BSC-A", "ssc"),
    ("SS PEAK", "ssc"), ("Time", "time"), ("TIME2", "time"), ("HDR-T", "time"),
    ("LightLoss (Violet)-A", "light"), ("Sort Classifier", "other"), ("EventNumber1", "other"),
    ("PlateLocationX", "other"), ("PE-A", "fluor"), ("SSEA4-A", "fluor"), ("FSP1 PE-A", "fluor"),
    ("Timeless-A", "fluor"), ("Size (FSC)", "image"), ("UV7 (446)-A", "detector"),
])
def test_role_from_name(name, role):
    assert role_of_name(name) == role


def test_lyric_axes_stay_at_the_instrument_range(tmp_path):
    """★上限が信用できる装置では、データを見て軸を動かさない（測定どうしを見比べるため）。"""
    st, m = _open(inst.lyric(tmp_path / "a.fcs"))
    assert m.scatter_pair == ("FSC-A", "SSC-A")
    assert m.main_fluor_names == ["FITC-A", "PE-A", "APC-Cy7-A"]
    for n in m.main_fluor_names:
        assert m.axes[n] == {"type": "log", "T": 262144.0, "M": 4.5}
    for n in ("FSC-A", "SSC-W"):
        assert m.axes[n] == {"type": "linear", "T": 262144.0}
    t = m.axes["Time"]
    assert t["type"] == "linear" and t["T"] == pytest.approx(1600, rel=0.02)   # 262144 ではない


def test_sony_axes_reach_the_events_above_the_nominal_range(tmp_path):
    st, m = _open(inst.sony(tmp_path / "s.fcs"))
    assert m.scatter_pair == ("FSC-A", "SSC-A")
    raw = np.asarray(st.column(m.sample_id, "SSC-A"))
    assert (raw > 1e6).mean() > 0.1                     # 名目の上限では1割以上が枠の外
    off = _off(m, st)
    assert max(o[0] for o in off.values()) <= 2.0
    assert m.axes["FL1-A"]["M"] == 4.5
    assert m.axes["TIME"]["T"] <= 45


def test_width_axis_shrinks_when_the_nominal_range_is_far_wider():
    """幅の値が、書ける上限の数％にしかない装置（SONY の一部）でも、潰れて見えない。"""
    ch = ChannelMeta(index=0, name="FSC-W", stain=None, pnr=10_000.0, pnb=32, pne=(0.0, 0.0), pnv=None,
                     is_scatter=True, is_time=False, is_fluor=False, role="fsc", feature="width", top=10_000.0)
    v = np.random.default_rng(0).normal(100, 15, 5000)
    top = axes.default_axis(ch, v)["T"]
    assert np.quantile(v, 0.999) < top <= 500
    assert axes.default_axis(ch, v * 20)["T"] == 10_000.0       # 2割も使っていれば、そのまま


def test_moflo_roles_axes_and_matrix_labels(tmp_path):
    st, m = _open(inst.moflo(tmp_path / "m.fcs"))
    assert m.scatter_pair == ("FSC-Area", "SSC-Area")
    # 検出器ごとに1列。対数で保存された方を代表にする
    assert m.main_fluor_names == ["FL1-Log_Height", "FL2-Log_Height", "FL3-Log_Height"]
    assert m.axes["FL1-Log_Height"] == {"type": "log", "T": pytest.approx(1e5), "M": 5.0}
    # $SPILLOVER のラベル（'10' など）は列の番号
    assert m.spillover["names"] == ["FL1-Log_Height", "FL2-Log_Height", "FL3-Log_Height"]
    assert m.spillover["matrix"][0] == [1, 0.2, 0]
    off = _off(m, st)
    assert max(max(o) for n, o in off.items() if n.startswith("FL")) <= 2.1
    assert {c.name for c in m.channels if c.is_time} == {"TIME", "TIME2"}


def test_discover_shows_dyes_and_hides_detectors(tmp_path):
    st, m = _open(inst.discover(tmp_path / "d.fcs"))
    assert m.scatter_pair == ("FSC-A", "SSC (Violet)-A")
    assert m.main_fluor_names == ["BV421-A", "BB515-A", "PE-A", "Autofluorescence 1-A"]
    roles = {c.name: c.role for c in m.channels}
    assert roles["UV1 (371)-A"] == "detector" and roles["LightLoss (Imaging)-A"] == "light"
    assert roles["EventNumber0"] == roles["Saturated"] == "other"
    off = _off(m, st)
    shown = [c.name for c in m.channels if c.role not in ("other", "time")]
    assert max(off[n][0] for n in shown) <= 2.0
    assert max(off[n][1] for n in m.main_fluor_names) <= 2.1
    assert m.axes["Eccentricity (FSC)"] == {"type": "linear", "T": 1.1}
    assert m.axes["Size (FSC)"]["T"] <= 1000               # 上限 10000 のままだと左端に固まる
    assert m.axes["BV421-A"]["T"] < 2 ** 31 / 10


def test_raw_detectors_are_the_measurement_when_nothing_is_unmixed(tmp_path):
    p = inst.discover(tmp_path / "raw.fcs", dyes=())
    ds = FCSFile(str(p)).ds
    ds.channels = [c for c in ds.channels if not c["name"].startswith("Auto")]
    fl = [c.name for c in classify_channels(ds) if c.is_fluor and c.main]
    assert fl == [f"UV{k} ({370 + k})-A" for k in range(1, 7)]


def test_scatter_pair_falls_back_to_what_exists(tmp_path):
    from api.fcswrite import write_fcs

    def pair(names):
        p = tmp_path / "x.fcs"
        p.write_bytes(write_fcs(np.ones((5, len(names)), np.float32), [{"name": n} for n in names]))
        return scatter_pair(classify_channels(FCSFile(str(p)).ds))

    assert pair(["FL1", "FL2", "TIME"]) == ("FL1", "FL2")
    assert pair(["SSC-H", "FL1-H", "SSC-A"]) == ("SSC-A", "SSC-H")
    assert pair(["TIME", "TIME2"]) == ("TIME", "TIME2")
    assert pair(["TIME"]) is None


def test_pooled_axis_holds_every_sample():
    from core.axes import pool
    assert pool([{"type": "log", "T": 1e5, "M": 4.5}, {"type": "log", "T": 1e6, "M": 4.5}]) == \
        {"type": "log", "T": 1e6, "M": 5.5}
    assert pool([{"type": "linear", "T": 45.0}, {"type": "linear", "T": 300.0}]) == {"type": "linear", "T": 300.0}
    assert pool([]) is None


def test_axis_can_be_fitted_to_the_compensated_values(api_client, tmp_path):
    """/api/transform/fit は、開いている全サンプルの（補正後の）値が収まる軸を返す。"""
    api_client.post("/api/session/reset?close_samples=true")
    paths = [str(inst.sony(tmp_path / f"{k}.fcs", k)) for k in (1, 2)]
    ids = [s["sample_id"] for s in api_client.post("/api/session/open", json={"paths": paths}).json()["samples"]]
    r = api_client.post("/api/transform/fit", json={"channels": ["SSC-A", "FL6-A"]}).json()
    from api import deps
    top = max(float(np.percentile(deps.get_store().column(i, "SSC-A"), 98)) for i in ids)
    assert r["SSC-A"]["type"] == "linear" and r["SSC-A"]["T"] >= top
    assert r["FL6-A"]["type"] == "log"
    assert api_client.post("/api/transform/fit", json={"channels": ["無い列"]}).status_code == 400

    # 種類を指定すると、上限はそのままで、0 付近の幅を負の値の広がりから決める
    ask = {"channels": ["FL6-A"], "T": r["FL6-A"]["T"], "M": r["FL6-A"]["M"]}
    lg = api_client.post("/api/transform/fit", json={**ask, "type": "logicle"}).json()["FL6-A"]
    assert (lg["type"], lg["T"], lg["M"], lg["A"]) == ("logicle", ask["T"], ask["M"], 0.0)
    assert 0.1 <= lg["W"] <= lg["M"] / 2
    ash = api_client.post("/api/transform/fit", json={**ask, "type": "asinh"}).json()["FL6-A"]
    assert ash["type"] == "asinh" and ash["T"] == ask["T"] and 0 < ash["cofactor"] < ask["T"]

    # 集団を指定すると、その集団が収まる軸（全体では 2% に満たない、明るい側だけの集団）
    col = deps.get_store().column(ids[0], "SSC-A")
    lo, hi = float(np.percentile(col, 99)), float(col.max())
    gate = {"id": "bright", "name": "bright", "type": "range", "channels": ["SSC-A"],
            "lo": lo, "hi": hi, "applies_to": [ids[0]]}
    assert api_client.post("/api/gates", json={"gate": gate}).status_code == 200
    g = api_client.post("/api/transform/fit", json={"channels": ["SSC-A"], "gate_id": "bright"}).json()
    assert g["SSC-A"]["T"] >= float(np.percentile(col[col >= lo], 98)) and g["SSC-A"]["T"] > r["SSC-A"]["T"]
    assert api_client.post("/api/transform/fit", json={"channels": ["SSC-A"], "gate_id": "無い"}).status_code == 404
    api_client.post("/api/session/reset?close_samples=true")


def test_events_outside_the_axis_are_counted_per_channel(api_client, tmp_path):
    """/api/transform/offaxis は、いまの軸の [下, 上] にはみ出した数を列ごとに返す。"""
    api_client.post("/api/session/reset?close_samples=true")
    p = inst.lyric(tmp_path / "a.fcs")
    s = api_client.post("/api/session/open", json={"paths": [str(p)]}).json()["samples"][0]
    fl = next(c["name"] for c in s["channels"] if c["is_fluor"])
    from api import deps
    v = deps.get_store().column(s["sample_id"], fl)
    top = float(np.percentile(v, 90))
    ask = lambda spec, **kw: api_client.post("/api/transform/offaxis", json={
        "sample_id": s["sample_id"], "displays": {fl: spec}, **kw})
    r = ask({"type": "log", "T": top, "M": 4.5}).json()
    assert r["n"] == len(v)
    assert r["off"][fl] == [int((v < top / 10**4.5).sum()), int((v > top).sum())]
    assert ask({"type": "linear", "T": float(v.max())}).json()["off"][fl] == [int((v < 0).sum()), 0]
    assert ask({"type": "log", "T": -1, "M": 4.5}).status_code == 400
    assert api_client.post("/api/transform/offaxis", json={
        "sample_id": s["sample_id"], "displays": {"無い列": {"type": "linear", "T": 1}}}).status_code == 400
    api_client.post("/api/session/reset?close_samples=true")


def test_plots_report_how_much_is_outside_the_axis(api_client, tmp_path):
    """x.off / y.off = 軸の [下, 上] にはみ出した割合。対数の軸では 0 以下も「下」に数える。"""
    api_client.post("/api/session/reset?close_samples=true")
    p = inst.lyric(tmp_path / "a.fcs")
    sid = api_client.post("/api/session/open", json={"paths": [str(p)]}).json()["samples"][0]["sample_id"]
    from api import deps
    pe = np.asarray(deps.get_store().column(sid, "PE-A"), dtype=np.float64)

    def off(display, rng):
        r = api_client.post("/api/plot/grid", json={
            "sample_id": sid, "bins": 64,
            "x": {"channel": "PE-A", "display": display, "range": rng, "range_space": "display"},
            "y": {"channel": "SSC-A", "display": {"type": "linear", "T": 262144}, "range": [-0.02, 1.02],
                  "range_space": "display"}})
        assert r.status_code == 200, r.text
        return r.json()["x"]["off"]

    low, high = off({"type": "log", "T": 262144, "M": 4.5}, [-0.06, 1.05])
    floor = 262144 / 10 ** 4.5
    assert low == pytest.approx(100 * float((pe <= floor).mean()), abs=0.05)
    assert high == pytest.approx(100 * float((pe > 262144 * 10 ** (0.05 * 4.5)).mean()), abs=0.05)
    low, high = off({"type": "linear", "T": 262144}, [0.0, 0.05])
    assert low == pytest.approx(100 * float((pe < 0).mean()), abs=0.05)
    assert high == pytest.approx(100 * float((pe > 0.05 * 262144).mean()), abs=0.05)
    api_client.post("/api/session/reset?close_samples=true")
