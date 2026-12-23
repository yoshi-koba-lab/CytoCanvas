"""密度グリッドの取り方（1枚ずつの /grid と、まとめて取る /grids）。"""

from __future__ import annotations

import base64
import zlib

import numpy as np
from _synth import fcs_bytes, synth_file


def test_grid_and_grids_agree_and_columns_are_shared(api_client, tmp_path) -> None:
    f = synth_file(tmp_path / "a.fcs", 7)
    r = api_client.post("/api/session/open", json={"paths": [str(f)], "remember": False})
    sid = r.json()["opened"][0]
    gate = {"id": "Cells", "parent": None, "name": "Cells", "type": "rect", "space": "analysis",
            "channels": ["FSC-A", "SSC-A"], "xmin": 6e4, "xmax": 1.2e5, "ymin": 4e4, "ymax": 9e4}
    assert api_client.post("/api/gates", json={"gate": gate}).status_code == 200

    items = [{"sample_id": sid, "x": {"channel": "APC-A"}, "y": {"channel": "PE-A"},
              "bins": 64, "gate_id": g} for g in (None, "Cells") * 6]
    many = api_client.post("/api/plot/grids", json={"items": items}).json()
    for item, got in zip(items[:2], many["results"]):
        got = {k: v for k, v in got.items() if k not in ("index", "ok", "elapsed_ms")}
        assert got == api_client.post("/api/plot/grid", json=item).json()
    # 点と等高線は件数だけで描く。順位を頼まなくても、件数は同じ
    plain = api_client.post("/api/plot/grid", json={**items[0], "rank": False}).json()
    assert plain["rank"] is None and plain["grid"] == many["results"][0]["grid"]
    # 色を別のチャネルにしても、件数は同じ。色の付くマスも、細胞のいるマスと同じ
    by_ssc = api_client.post("/api/plot/grid", json={
        **items[0], "z": {"channel": "SSC-A", "range": [0.0, 262144.0]}}).json()
    assert by_ssc["grid"] == plain["grid"]
    u16 = lambda b: np.frombuffer(zlib.decompress(base64.b64decode(b)), "<u2")  # noqa: E731
    color = u16(by_ssc["rank"])
    assert ((color > 0) == (u16(plain["grid"]) > 0)).all()
    assert len(set(color[color > 0])) > 50
    bad = api_client.post("/api/plot/grid", json={**items[0], "z": {"channel": "nope"}})
    assert bad.status_code == 400
    # 12 枚 × 2 軸でも、列を変換するのは X と Y の1回ずつ。マスクも1回
    c = many["cache"]
    assert (c["axis_miss"], c["axis_hit"], c["mask_miss"], c["mask_hit"]) == (2, 22, 1, 5)


def test_heat_gives_the_median_of_each_population(api_client, tmp_path) -> None:
    """2本のサンプルを合わせた中央値が、細胞を並べて計算したものと同じ。使わないサンプルは、その行に入らない。"""
    api_client.post("/api/session/reset?close_samples=true")
    made = []
    for k in (1, 2):
        rng = np.random.default_rng(k)
        made.append({"FSC-A": rng.uniform(2e4, 1.2e5, 900 * k), "SSC-A": rng.uniform(2e4, 1.2e5, 900 * k),
                     "PE-A": rng.uniform(0, 1e5 * k, 900 * k), "APC-A": rng.uniform(0, 2e5, 900 * k)})
        (tmp_path / f"{k}.fcs").write_bytes(fcs_bytes(made[-1]))
    paths = [str(tmp_path / f"{k}.fcs") for k in (1, 2)]
    a, b = api_client.post("/api/session/open", json={"paths": paths, "remember": False}).json()["opened"]
    span = {"parent": None, "type": "range", "space": "analysis", "channels": ["FSC-A"], "hi": 262144}
    for g in ({"id": "All", "name": "All", "lo": 5e4}, {"id": "Own", "name": "Own", "lo": 9e4, "applies_to": [b]},
              {"id": "None", "name": "None", "lo": 262143}):
        assert api_client.post("/api/gates", json={"gate": {**span, **g}}).status_code == 200
    lin = {"type": "linear", "T": 262144}
    ask = {"sample_id": a, "gate_id": "All", "rows": ["All", "Own", "None"], "channels": [
        {"channel": c, "display": lin, "range": [0, 1], "range_space": "display"} for c in ("PE-A", "APC-A")]}
    got = api_client.post("/api/plot/heat", json={**ask, "pool": [a, b]}).json()

    def cells(k, lo):
        return np.column_stack([made[k]["PE-A"], made[k]["APC-A"]])[made[k]["FSC-A"] >= lo] / 262144

    both, own = np.vstack([cells(0, 5e4), cells(1, 5e4)]), cells(1, 9e4)
    assert [r["n"] for r in got["rows"]] == [len(both), len(own), 0] and got["n"] == len(both)
    np.testing.assert_allclose(got["rows"][0]["values"], np.median(both, axis=0), rtol=1e-3)
    np.testing.assert_allclose(got["rows"][1]["values"], np.median(own, axis=0), rtol=1e-3)
    assert got["rows"][2]["values"] == [None, None] and got["ranges"] == [[0, 1], [0, 1]]
    # 1本だけなら、使わないゲートの行は空
    alone = api_client.post("/api/plot/heat", json=ask).json()
    assert alone["rows"][1] == {"gate_id": "Own", "n": 0, "values": [None, None]}
    assert api_client.post("/api/plot/heat", json={**ask, "rows": ["nope"]}).status_code == 404
