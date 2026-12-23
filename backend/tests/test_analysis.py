"""UMAP と FlowSOM: 計算そのもの、計算で作った列、書類・履歴との関わり。"""

from __future__ import annotations

import json
import time

import numpy as np
import pytest

from _synth import fcs_bytes
from core import derived, flowsom, umap

GROUPS = np.array([[.2, .2, .2, .2], [.7, .2, .2, .2], [.2, .7, .7, .2], [.7, .7, .2, .7]])


def points(n=1200, seed=0, d=4):
    """4つの集まり（細胞の数は 5:3:1:1）。"""
    rng = np.random.default_rng(seed)
    lab = rng.choice(4, n, p=[.5, .3, .1, .1])
    return (GROUPS[lab][:, :d] + rng.normal(size=(n, d)) * .04).astype(np.float32), lab


# ---------------------------------------------------------------------------
# 計算
# ---------------------------------------------------------------------------
def test_umap_keeps_the_groups_apart():
    X, lab = points()
    Y = umap.layout(X, epochs=200)
    from scipy.spatial import cKDTree
    near = cKDTree(Y).query(Y, 11)[1][:, 1:]
    assert np.mean(lab[near] == lab[:, None]) > 0.99


def test_umap_does_not_depend_on_the_number_of_threads(monkeypatch):
    X, _ = points(900)
    monkeypatch.setattr(umap, "_WORKERS", 1)
    one = umap.layout(X, epochs=30, seed=3)
    monkeypatch.setattr(umap, "_WORKERS", 7)
    assert np.array_equal(one, umap.layout(X, epochs=30, seed=3))
    assert not np.array_equal(one, umap.layout(X, epochs=30, seed=4))


def test_umap_graph_is_symmetric_and_excludes_the_cell_itself():
    X, _ = points(300)
    X[10:40] = X[10]                                   # 同じ値の細胞があっても
    G = umap.graph(X, 15)
    assert abs(G - G.T).max() < 1e-12
    assert G.diagonal().max() == 0
    assert 0 < G.data.min() and G.data.max() <= 1


def test_umap_can_be_stopped():
    class Stop(Exception):
        pass

    def progress(f):
        if f > 0.3:
            raise Stop

    with pytest.raises(Stop):
        umap.layout(points(300)[0], progress=progress)


def test_flowsom_finds_the_groups_and_their_number():
    X, lab = points(4000)
    codes = flowsom.train(X)
    assert codes.shape == (flowsom.SIDE ** 2, 4)
    who = flowsom.nearest(X, codes)
    full = np.bincount(who, minlength=len(codes)) > 0
    assert flowsom.natural_count(codes[full]) == 4
    group = flowsom.merge(codes[full], 4)[(np.cumsum(full) - 1)[who]]
    pairs = {(int(a), int(b)) for a, b in zip(lab, group)}
    assert len(pairs) == 4                             # 1対1に対応する


def test_flowsom_with_more_clusters_than_nodes():
    assert flowsom.merge(np.eye(3), 5).tolist() == [0, 1, 2]
    assert flowsom.natural_count(np.eye(2)) == 1


# ---------------------------------------------------------------------------
# 計算で作った列
# ---------------------------------------------------------------------------
def test_values_survive_packing():
    v = np.array([0, 50, 100, np.nan, 12.345])
    got = derived.unpack(derived.pack(v, "umap"), 5, "umap")
    assert np.isnan(got[3]) and np.allclose(got[[0, 1, 2, 4]], v[[0, 1, 2, 4]], atol=1e-3)
    c = np.array([1, 12, np.nan, 40])
    assert np.array_equal(derived.unpack(derived.pack(c, "cluster"), 4, "cluster"), c, equal_nan=True)
    with pytest.raises(ValueError):
        derived.unpack(derived.pack(c, "cluster"), 5, "cluster")


def test_a_second_analysis_gets_its_own_names():
    want = ["UMAP1", "UMAP2", "FlowSOM"]
    assert derived.free_names(want, set()) == want
    assert derived.free_names(want, {"FlowSOM"}) == ["UMAP1 (2)", "UMAP2 (2)", "FlowSOM (2)"]


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------
def tube(seed, n=1500):
    X, lab = points(n, seed)
    rng = np.random.default_rng(seed)
    cols = {"FSC-A": rng.normal(80_000, 9_000, n), "SSC-A": rng.normal(50_000, 9_000, n)}
    for j, name in enumerate(("APC-A", "PE-A", "FITC-A", "BV421-A")):
        cols[name] = 200 * np.sinh((X[:, j] - .2) * 12)
    return fcs_bytes(cols), lab


COLORS = ["APC-A", "PE-A", "FITC-A", "BV421-A"]


@pytest.fixture
def two(api_client, tmp_path, monkeypatch):
    """2サンプル。UMAP は、配線を確かめるだけなので短く済ませる。"""
    whole = umap.layout
    monkeypatch.setattr(umap, "layout", lambda *a, **kw: whole(*a, epochs=40, **kw))
    api_client.post("/api/session/reset?close_samples=true")
    paths, labs = [], []
    for i in (1, 2):
        raw, lab = tube(i)
        (tmp_path / f"t{i}.fcs").write_bytes(raw)
        paths.append(str(tmp_path / f"t{i}.fcs"))
        labs.append(lab)
    r = api_client.post("/api/session/open", json={"paths": paths, "remember": False}).json()
    yield [s["sample_id"] for s in r["samples"]], labs
    api_client.post("/api/session/reset?close_samples=true")


def run(client, ids, **kw):
    r = client.post("/api/analysis/start", json={"sample_ids": ids, "channels": COLORS, "per_sample": 400, **kw})
    assert r.status_code == 200, r.text
    for _ in range(400):
        job = client.get("/api/analysis").json()["job"]
        if job["state"] != "running":
            assert job["state"] == "done", job
            break
        time.sleep(0.05)
    r = client.post("/api/analysis/apply")
    assert r.status_code == 200, r.text
    return r.json()


def channels(client, sid):
    return [c["name"] for c in client.get(f"/api/session/samples/{sid}").json()["channels"]]


def gates(client):
    return client.get("/api/gates").json()["gates"]


def test_analysis_adds_channels_and_gates(api_client, two):
    ids, labs = two
    done = run(api_client, ids)
    assert channels(api_client, ids[0])[-3:] == ["UMAP1", "UMAP2", "FlowSOM"]
    mapped, whole, *each = gates(api_client)
    assert (mapped["name"], whole["name"], len(each)) == ("UMAP", "FlowSOM", 4)
    assert done["gates"] == {"umap": mapped["id"], "cluster": whole["id"]}
    assert [g["name"] for g in each] == [f"C{i}" for i in range(1, 5)]
    assert {g["parent"] for g in each} == {whole["id"]} and len({g["color"] for g in each}) == 4
    for sid in ids:                                    # 選んだ細胞だけでなく、全部の細胞が分かれている
        n = [done["counts"][sid][g["id"]]["n"] for g in each]
        assert done["counts"][sid][whole["id"]]["n"] == 1500 == sum(n)
        assert done["counts"][sid][mapped["id"]]["n"] == 400
    total = [sum(done["counts"][s][g["id"]]["n"] for s in ids) for g in each]
    assert total == sorted(total, reverse=True)

    from api import deps
    store = deps.get_store()
    for sid, lab in zip(ids, labs):
        v = store.column(sid, "FlowSOM")
        assert len({(int(a), int(b)) for a, b in zip(lab, v)}) == 4
        u = np.stack([store.column(sid, "UMAP1"), store.column(sid, "UMAP2")])
        assert np.isfinite(u).sum(axis=1).tolist() == [400, 400]      # 地図に載るのは、選んだ細胞だけ
        assert 0 <= np.nanmin(u) and np.nanmax(u) <= 100


def test_analysis_of_a_gate_only_uses_its_cells(api_client, two):
    ids, _ = two
    g = api_client.post("/api/gates", json={"gate": {
        "name": "P1", "type": "range", "channels": ["FSC-A"], "lo": 80_000, "hi": 1e6}}).json()
    done = run(api_client, ids, gate_id=g["gate_id"], umap=False, clusters=3)
    made = {x["id"]: x for x in gates(api_client)}
    whole = made[done["gates"]["cluster"]]
    assert whole["parent"] == g["gate_id"] and len(made) == 5
    assert channels(api_client, ids[0])[-1] == "FlowSOM"
    for sid in ids:
        assert done["counts"][sid][whole["id"]]["n"] == g["counts"][sid]["n"] \
            if g["counts"].get(sid) else done["counts"][sid][whole["id"]]["n"] > 0


def test_undo_takes_the_channels_and_the_gates_back(api_client, two):
    ids, _ = two
    before = channels(api_client, ids[0])
    done = run(api_client, ids)
    r = api_client.post("/api/history/undo").json()
    assert r["label"] == "UMAP・FlowSOM" and r["derived_changed"] and r["state"]["gates"] == []
    assert channels(api_client, ids[0]) == before
    assert api_client.get("/api/analysis").json()["records"] == []
    r = api_client.post("/api/history/redo").json()
    assert len(r["state"]["gates"]) == 6
    assert r["counts"][ids[0]] == done["counts"][ids[0]]
    assert channels(api_client, ids[0])[-1] == "FlowSOM"


def test_a_gate_on_the_map_can_be_plotted_and_exported(api_client, two):
    ids, _ = two
    run(api_client, ids)
    g = api_client.post("/api/gates", json={"gate": {
        "name": "島", "type": "rect", "channels": ["UMAP1", "UMAP2"],
        "xmin": 0, "xmax": 50, "ymin": 0, "ymax": 100}}).json()
    assert 0 < g["counts"][ids[0]]["n"] < 400                         # 地図に無い細胞は入らない
    r = api_client.post("/api/plot/grid", json={
        "sample_id": ids[0], "x": {"channel": "UMAP1"}, "y": {"channel": "UMAP2"}, "bins": 64}).json()
    assert r["n_events"] == 400 and r["x"]["off"] == [0, 0]
    csv = api_client.post("/api/export/csv", json={
        "sample_id": ids[0], "channels": ["APC-A", "UMAP1", "FlowSOM"]}).content.decode("utf-8-sig")
    rows = [ln.split(",") for ln in csv.strip().splitlines()]
    at = rows[0].index("UMAP1") if "UMAP1" in rows[0] else [i for i, h in enumerate(rows[0]) if "UMAP1" in h][0]
    assert sum(1 for x in rows[1:] if x[at] != "") == 400


def test_statistics_skip_the_cells_without_a_value(api_client, two):
    ids, _ = two
    run(api_client, ids)
    r = api_client.post("/api/stats", json={
        "sample_ids": ids[:1], "gate_ids": [], "channels": ["UMAP1", "APC-A"], "include_root": True}).json()
    ch = r["rows"][0]["channels"]["UMAP1"]
    assert 0 < ch["median"] < 100 and 0 < ch["mean"] < 100 and ch["sd"] > 0


def test_the_document_brings_the_channels_back(api_client, two, tmp_path):
    ids, _ = two
    done = run(api_client, ids)
    from api import deps
    want = {s: deps.get_store().column(s, "UMAP1").copy() for s in ids}
    path = str(tmp_path / "a.facsws")
    assert api_client.post("/api/workspace/save", json={"path": path, "embed_fcs": True}).status_code == 200
    api_client.post("/api/session/reset?close_samples=true")
    r = api_client.post("/api/workspace/load", json={"path": path, "apply": True}).json()
    assert r["warnings"] == []
    assert "columns" not in r["doc"]["derived"][0]                    # 細胞ごとの値は画面に送らない
    assert len(gates(api_client)) == 6
    for sid in ids:
        assert np.array_equal(deps.get_store().column(sid, "UMAP1"), want[sid], equal_nan=True)
    counts = api_client.post("/api/gates/recompute", json={"sample_ids": ids}).json()["counts"]
    assert counts == done["counts"]


def test_values_are_not_given_to_other_cells(api_client, two, tmp_path):
    """保存したあとでファイルの中身が替わったら、計算した値は別の細胞のものになる。"""
    ids, _ = two
    run(api_client, ids)
    path = str(tmp_path / "a.fcsws.json")
    assert api_client.post("/api/workspace/save", json={"path": path, "embed_fcs": False}).status_code == 200
    api_client.post("/api/session/reset?close_samples=true")
    (tmp_path / "t1.fcs").write_bytes(tube(9)[0])                      # 細胞の数は同じ
    r = api_client.post("/api/workspace/load", json={"path": path, "apply": True, "open_missing": True}).json()
    assert [w for w in r["warnings"] if "UMAP" in w and w.startswith("t1.fcs: ")]
    assert "UMAP1" not in channels(api_client, ids[0]) and "UMAP1" in channels(api_client, ids[1])


def test_broken_values_do_not_stop_the_document(api_client, two):
    ids, _ = two
    run(api_client, ids, clusters=0)
    from api import deps
    store, state = deps.get_store(), deps.get_state()
    broken = json.loads(json.dumps(state.derived))
    broken[0]["id"] = "x"
    broken[0]["columns"][ids[0]]["UMAP1"] = "AAAA"
    assert state.set_derived(store, broken)
    assert "UMAP1" not in channels(api_client, ids[0]) and "UMAP1" in channels(api_client, ids[1])


def test_closing_a_sample_forgets_its_values(api_client, two, tmp_path):
    ids, _ = two
    run(api_client, ids)
    api_client.delete(f"/api/session/samples/{ids[0]}")
    rec = api_client.get("/api/analysis").json()["records"]
    assert [r["samples"] for r in rec] == [[ids[1]]]
    assert api_client.post("/api/history/undo").status_code == 200
    assert api_client.post("/api/history/redo").status_code == 200
    assert channels(api_client, ids[1])[-1] == "FlowSOM"
    assert api_client.post("/api/workspace/save", json={
        "path": str(tmp_path / "b.fcsws.json")}).status_code == 200


def test_an_analysis_can_be_removed_with_its_gates(api_client, two):
    ids, _ = two
    run(api_client, ids)
    keep = api_client.post("/api/gates", json={"gate": {
        "name": "P1", "type": "range", "channels": ["FSC-A"], "lo": 0, "hi": 1e5}}).json()["gate_id"]
    rec = api_client.get("/api/analysis").json()["records"][0]
    assert api_client.delete(f"/api/analysis/{rec['id']}").status_code == 200
    assert [g["id"] for g in gates(api_client)] == [keep]
    assert "UMAP1" not in channels(api_client, ids[0])
    api_client.post("/api/history/undo")
    assert "UMAP1" in channels(api_client, ids[0]) and len(gates(api_client)) == 7


def test_a_second_run_sits_next_to_the_first(api_client, two):
    ids, _ = two
    run(api_client, ids, umap=False)
    run(api_client, ids[:1], umap=False)
    assert channels(api_client, ids[0])[-2:] == ["FlowSOM", "FlowSOM (2)"]
    assert channels(api_client, ids[1])[-1] == "FlowSOM"


def test_a_new_document_forgets_the_running_analysis(api_client, two):
    ids, _ = two
    api_client.post("/api/analysis/start", json={"sample_ids": ids, "channels": COLORS})
    api_client.post("/api/session/reset?close_samples=false")
    assert api_client.get("/api/analysis").json()["job"] is None
    assert api_client.post("/api/analysis/apply").status_code == 404


def test_canceling(api_client, two):
    ids, _ = two
    api_client.post("/api/analysis/start", json={"sample_ids": ids, "channels": COLORS})
    assert api_client.post("/api/analysis/cancel").json() == {"ok": True}
    assert api_client.get("/api/analysis").json()["job"] is None


@pytest.mark.parametrize("change, code", [
    ({"channels": ["APC-A"]}, "TOO_FEW_CHANNELS"),
    ({"channels": ["APC-A", "無い"]}, "UNKNOWN_CHANNEL"),
    ({"umap": False, "clusters": 0}, "NOTHING_TO_DO"),
    ({"clusters": 1}, "BAD_CLUSTERS"),
    ({"clusters": 99}, "BAD_CLUSTERS"),
    ({"per_sample": 10}, "TOO_FEW_EVENTS"),
])
def test_what_cannot_be_computed_is_refused(api_client, two, change, code):
    r = api_client.post("/api/analysis/start", json={"sample_ids": two[0], "channels": COLORS, **change})
    assert r.status_code >= 400 and r.json()["error"]["code"] == code, r.text


def test_the_document_says_what_was_done(api_client, two):
    ids, _ = two
    run(api_client, ids, clusters=5, seed=7)
    p = api_client.get("/api/analysis").json()["records"][0]["params"]
    assert (p["channels"], p["per_sample"], p["cells"], p["seed"]) == (COLORS, 400, 800, 7)
    assert p["flowsom"] == {"grid": 10, "clusters": 5, "auto": False}
    assert p["umap"] == {"neighbors": 15, "min_dist": 0.3}
    assert all(a["type"] == "logicle" for a in p["axes"].values())
    json.dumps(p, allow_nan=False)


# ---------------------------------------------------------------------------
# 描画
# ---------------------------------------------------------------------------
def decoded(text, bins):
    import base64
    import zlib
    return np.frombuffer(zlib.decompress(base64.b64decode(text)), "<u2").reshape(bins, bins)


def test_dots_take_the_color_of_the_most_common_cluster():
    from core import binning
    x = np.array([.1, .1, .1, .9, .9, .5])
    z = np.array([.25, .5, .5, .75, np.nan, np.nan])
    got = binning.most2d(x, x, z, (0, 1), (0, 1), bins=8)
    assert (got[0, 0], got[7, 7], got[1, 1]) == (.5, .75, 0)
    assert got[4, 4] == 1 / 65535                                     # 細胞はあるが、番号が無い


def test_cluster_names_sit_on_a_cell_of_the_cluster():
    from core import binning
    x = np.array([0, 1, 0, 10, 11, 12, np.nan])
    y = np.array([0, 0, 1, 5, 5, 5, 0])
    z = np.array([1, 1, 1, 2, 2, 2, 2])
    (k1, n1, *_), (k2, n2, at, reach) = binning.centers(x, y, z)
    assert (k1, n1, k2, n2, at, reach) == (1, 3, 2, 3, (11, 5), (1, 0))


def test_samples_can_be_drawn_together(api_client, two):
    ids, _ = two
    done = run(api_client, ids)
    body = {"sample_id": ids[0], "x": {"channel": "UMAP1"}, "y": {"channel": "UMAP2"}, "bins": 64,
            "z": {"channel": "FlowSOM"}}
    one, both = [api_client.post("/api/plot/grid", json={**body, **b}).json() for b in ({}, {"pool": ids})]
    assert (one["n_events"], both["n_events"]) == (400, 800)
    apart = [decoded(api_client.post("/api/plot/grid", json={
        **body, "sample_id": s, **{a: {"channel": c, "range": both[f"{a}_range"], "range_space": "display"}
                                   for a, c in (("x", "UMAP1"), ("y", "UMAP2"))}}).json()["grid"], 64)
             for s in ids]
    assert np.array_equal(decoded(both["grid"], 64), apart[0] + apart[1])
    assert [c["cluster"] for c in both["clusters"]] == [1, 2, 3, 4]
    assert sum(c["n"] for c in both["clusters"]) == 800
    lo, hi = both["x_range"]
    assert all(lo <= c["at"][0] <= hi for c in both["clusters"])

    # 色は、クラスタの番号の位置にだけある
    seen = np.unique(decoded(both["rank"], 64))
    assert set(np.round(seen / 65535 * 5).astype(int)) == {0, 1, 2, 3, 4}

    # 集団を選んでも、ヒストグラムでも同じ
    g = next(g["id"] for g in gates(api_client) if g["name"] == "C2")
    r = api_client.post("/api/plot/histogram", json={
        "sample_id": ids[0], "channel": "APC-A", "gate_id": g, "pool": ids}).json()
    assert r["n_events"] == sum(done["counts"][s][g]["n"] for s in ids)
