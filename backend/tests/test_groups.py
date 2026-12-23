"""api/groups.py — パネルの違うサンプルと、グループごとの補正。"""

from __future__ import annotations

import numpy as np
import pytest

import _instruments as inst
from _synth import synth_file


def _ok(r):
    assert r.status_code == 200, r.text
    return r.json()


@pytest.fixture()
def client(api_client):
    _ok(api_client.post("/api/session/reset?close_samples=true"))
    yield api_client
    _ok(api_client.post("/api/session/reset?close_samples=true"))


def _open(client, *paths):
    r = _ok(client.post("/api/session/open", json={"paths": [str(p) for p in paths], "remember": False}))
    return r, [s["sample_id"] for s in r["samples"]]


def _col(sid, ch):
    from api import deps
    return np.asarray(deps.get_store().column(sid, ch))


def _raw(sid, ch):
    from api import deps
    return np.asarray(deps.get_store().column(sid, ch, "raw"))


def _doc():
    """いま保存したら書かれる中身。"""
    from api.workspace import build_doc
    from core import wscheck
    doc = build_doc()
    assert wscheck.validate(doc) == []
    return doc


def _matrix(n, v=0.1):
    S = np.eye(n)
    S[0, 1] = v
    return S.tolist()


def test_same_panel_makes_no_groups(client, tmp_path):
    r, ids = _open(client, inst.sony(tmp_path / "a.fcs", 1), inst.sony(tmp_path / "b.fcs", 2))
    assert r["groups"] == [] and len(ids) == 2
    fl = ["FL1-A", "FL2-A"]
    c = _ok(client.put("/api/comp", json={"channels": fl, "matrix": _matrix(2)}))
    # ★行列が1つの間は、comp_key は行列そのものの鍵（グループを使う前と同じ）
    assert c["comp_key"] == c["common_key"] == c["applied"][ids[0]] == c["applied"][ids[1]]


def test_mixed_panels_are_split_and_compensated_separately(client, tmp_path):
    """★以前は、1本でも列の足りないサンプルがあると誰にも補正を掛けられなかった。"""
    r, (a, b, c) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                         inst.sony(tmp_path / "b.fcs", 2, colors=3),
                         inst.sony(tmp_path / "c.fcs", 3, colors=6))
    six, three = r["groups"]
    assert (six["samples"], six["own_comp"]) == ([a, c], False)
    assert (three["samples"], three["own_comp"]) == ([b], True)
    assert six["name"].startswith("6色 FL1") and three["name"].startswith("3色 FL1")

    names6 = [f"FL{k}-A" for k in range(1, 7)]
    r1 = _ok(client.put("/api/comp", json={"channels": names6, "matrix": _matrix(6)}))
    assert r1["not_applied"] == []                      # b は別の補正を使うグループ
    assert r1["applied"][b] == "raw" and r1["applied"][a] == r1["common_key"] != "raw"
    np.testing.assert_array_equal(_col(b, "FL2-A"), _raw(b, "FL2-A"))
    assert not np.array_equal(_col(a, "FL2-A"), _raw(a, "FL2-A"))

    before = _col(a, "FL2-A").copy()
    r2 = _ok(client.put("/api/comp", json={"channels": names6[:3], "matrix": _matrix(3, 0.5),
                                           "group": three["id"]}))
    assert r2["comp_key"] != r1["comp_key"] and r2["common_key"] == r1["common_key"]
    np.testing.assert_array_equal(_col(a, "FL2-A"), before)          # ほかのグループは変わらない
    np.testing.assert_allclose(_col(b, "FL2-A"), _raw(b, "FL2-A") - 0.5 * _raw(b, "FL1-A"),
                               rtol=1e-4, atol=0.5)
    got = _ok(client.get(f"/api/comp?group={three['id']}"))
    assert got["channels"] == names6[:3] and got["matrix"][0][1] == 0.5
    assert _ok(client.get("/api/comp"))["matrix"][0][1] == 0.1

    # ⌘Z で、グループの補正だけが戻る
    _ok(client.post("/api/history/undo"))
    np.testing.assert_array_equal(_col(b, "FL2-A"), _raw(b, "FL2-A"))
    np.testing.assert_array_equal(_col(a, "FL2-A"), before)
    _ok(client.post("/api/history/redo"))
    assert not np.array_equal(_col(b, "FL2-A"), _raw(b, "FL2-A"))


def test_matrix_applies_to_the_samples_that_have_its_columns(client, tmp_path):
    """グループを分けていなくても、列のそろったサンプルには掛かる。"""
    r, (a, b) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                      inst.sony(tmp_path / "b.fcs", 2, colors=3))
    _ok(client.put("/api/groups", json={"groups": []}))              # 自動で分けたのをやめる
    names = [f"FL{k}-A" for k in range(1, 7)]
    r = _ok(client.put("/api/comp", json={"channels": names, "matrix": _matrix(6)}))
    assert r["not_applied"] == [b] and r["applied"] == {a: r["comp_key"], b: "raw"}
    # 列の足りないサンプルの上で補正を引いても、共通の行列を壊さない
    bad = client.post("/api/comp/drag-source",
                      json={"sample_id": b, "x_channel": "FL1-A", "y_channel": "FL2-A"})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "MATRIX_NOT_APPLICABLE"
    none = client.put("/api/comp", json={"channels": ["FL1-A", "X"], "matrix": _matrix(2)})
    assert none.status_code == 400 and none.json()["error"]["code"] == "UNKNOWN_CHANNEL"
    scatter = client.put("/api/comp", json={"channels": ["FSC-A", "FL1-A"], "matrix": _matrix(2)})
    assert scatter.status_code == 400


def test_splitting_a_group_starts_from_the_same_matrix(client, tmp_path):
    _, (a, b, c) = _open(client, *(inst.sony(tmp_path / f"{k}.fcs", k) for k in (1, 2, 3)))
    names = [f"FL{k}-A" for k in range(1, 7)]
    _ok(client.put("/api/comp", json={"channels": names, "matrix": _matrix(6)}))
    before = _col(b, "FL2-A").copy()
    r = _ok(client.put("/api/groups", json={"label": "分ける", "groups": [
        {"name": "対照", "samples": [a]}, {"name": "処理", "samples": [b, c], "own_comp": True}]}))
    ctrl, treat = r["groups"]
    assert (ctrl["own_comp"], treat["own_comp"]) == (False, True)
    np.testing.assert_array_equal(_col(b, "FL2-A"), before)
    _ok(client.put("/api/comp", json={"channels": names, "matrix": _matrix(6, 0.4), "group": treat["id"]}))
    assert not np.array_equal(_col(b, "FL2-A"), before)
    # 共通に戻すと、共通の行列が掛かる
    r = _ok(client.put("/api/groups", json={"groups": [
        {"id": ctrl["id"], "name": "対照", "samples": [a]},
        {"id": treat["id"], "name": "処理", "samples": [b, c]}]}))
    np.testing.assert_array_equal(_col(b, "FL2-A"), before)
    assert r["comp_key"] == r["common_key"]
    for bad in ({"groups": [{"name": "x", "samples": [a]}, {"name": "y", "samples": [a]}]},
                {"groups": [{"name": " ", "samples": [a]}]}):
        assert client.put("/api/groups", json=bad).status_code == 400
    assert client.put("/api/groups", json={"groups": [{"id": "nope", "name": "x"}]}).status_code == 404
    use = client.put("/api/comp", json={"channels": names, "matrix": _matrix(6), "group": treat["id"]})
    assert use.status_code == 400 and use.json()["error"]["code"] == "GROUP_USES_COMMON"


def test_masks_of_other_groups_survive_a_matrix_change(client, tmp_path):
    from api import deps
    _, (a, b) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                      inst.sony(tmp_path / "b.fcs", 2, colors=3))
    gate = {"id": "g1", "name": "P1", "type": "rectangle", "parent": None,
            "channels": ["FL1-A", "FL2-A"], "xmin": 0, "xmax": 1e4, "ymin": 0, "ymax": 1e4}
    r = _ok(client.post("/api/gates", json={"gate": gate}))
    assert r["counts"][a]["n"] > 0 and r["counts"][b]["n"] > 0
    st = deps.get_store()
    grp = _ok(client.get("/api/groups"))["groups"][1]
    _ok(client.put("/api/comp", json={"channels": ["FL1-A", "FL2-A"], "matrix": _matrix(2, 0.3),
                                      "group": grp["id"]}))
    assert st.has_mask(a, "g1") and not st.has_mask(b, "g1")
    s = _ok(client.post("/api/stats", json={"sample_ids": [a, b], "gate_ids": ["g1"]}))
    assert {row["sample_id"]: row["n"] for row in s["rows"] if row["gate_id"] == "g1"}[a] == r["counts"][a]["n"]


def test_groups_are_saved_and_restored(client, tmp_path):
    _, (a, b) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                      inst.sony(tmp_path / "b.fcs", 2, colors=3))
    grp = _ok(client.get("/api/groups"))["groups"][1]
    _ok(client.put("/api/comp", json={"channels": ["FL1-A", "FL2-A"], "matrix": _matrix(2, 0.3),
                                      "group": grp["id"]}))
    want, state = _col(b, "FL2-A").copy(), _ok(client.get("/api/groups"))
    ws = tmp_path / "w.facsws"
    _ok(client.post("/api/workspace/save", json={"path": str(ws), "name": "w", "embed_fcs": True}))
    _ok(client.post("/api/session/reset?close_samples=true"))
    assert _ok(client.get("/api/groups"))["groups"] == []
    _ok(client.post("/api/workspace/load", json={"path": str(ws), "apply": True, "open_missing": True}))
    assert _ok(client.get("/api/groups")) == state
    np.testing.assert_array_equal(_col(b, "FL2-A"), want)


def test_closing_samples_keeps_the_document_valid(client, tmp_path):
    _, (a, b) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                      inst.sony(tmp_path / "b.fcs", 2, colors=3))
    from api import deps
    deps.get_state().comp.roles = {a: "FL1-A", b: "unstained"}
    _ok(client.delete(f"/api/session/samples/{a}"))
    doc = _doc()
    assert [g["samples"] for g in doc["groups"]] == [[b]]    # 空になった方は消える


def test_undo_does_not_bring_back_a_closed_sample(client, tmp_path):
    _, (a, b) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                      inst.sony(tmp_path / "b.fcs", 2, colors=3))
    from api import deps
    deps.get_state().comp.roles = {a: "FL1-A", b: "unstained"}
    shape = {"type": "range", "channels": ["FSC-A"], "lo": 0, "hi": 9}
    own = _ok(client.post("/api/gates", json={"gate": {
        **shape, "name": "形", "applies_to": [a, b], "variants": {a: {"lo": 1, "hi": 2}}}}))["gate_id"]
    _ok(client.post("/api/gates", json={"gate": {**shape, "name": "次"}}))
    _ok(client.delete(f"/api/session/samples/{a}"))
    _ok(client.post("/api/history/undo"))
    doc = _doc()
    [gate] = doc["gates"]
    assert gate["id"] == own and gate["applies_to"] == [b] and not gate.get("variants")
    assert [g["samples"] for g in doc["groups"]] == [[b]]


def test_new_samples_join_the_group_of_their_panel(client, tmp_path):
    _, (a, b) = _open(client, inst.sony(tmp_path / "a.fcs", 1, colors=6),
                      inst.sony(tmp_path / "b.fcs", 2, colors=3))
    r, (c,) = _open(client, inst.sony(tmp_path / "c.fcs", 3, colors=3))
    assert [g["samples"] for g in r["groups"]] == [[a], [b, c]]
    r, (d,) = _open(client, inst.sony(tmp_path / "d.fcs", 4, colors=2))
    assert [g["samples"] for g in r["groups"]] == [[a], [b, c], [d]] and r["groups"][2]["own_comp"]


def test_folder_names_are_used_when_each_panel_has_its_own_folder(client, tmp_path):
    for k, n in (("実験A", 6), ("実験B", 3)):
        (tmp_path / k).mkdir()
        inst.sony(tmp_path / k / "1.fcs", n, colors=n)
    r, _ = _open(client, tmp_path / "実験A", tmp_path / "実験B")
    assert [g["name"] for g in r["groups"]] == ["実験A", "実験B"]


def test_moflo_single_stains_can_be_compensated(client, tmp_path):
    """列名が FSC-Area、単染色に $SPILLOVER が無い装置でも、既定のまま計算できる。"""
    _, ids = _open(client, *(inst.moflo(tmp_path / f"{k}.fcs", k, spill=False) for k in (1, 2, 3)))
    r = _ok(client.post("/api/comp/estimate", json={
        "controls": [{"sample_id": ids[0], "primary_channel": "FL1-Log_Height"},
                     {"sample_id": ids[1], "primary_channel": "FL2-Log_Height"}],
        "unstained_sample_id": ids[2]}))
    assert r["channels"] == ["FL1-Log_Height", "FL2-Log_Height", "FL3-Log_Height"]
    assert r["base_sample_id"] is None


def test_preview_tries_a_matrix_without_touching_the_document(client, tmp_path):
    from core.store import MAX_PREVIEWS

    _, (a,) = _open(client, inst.sony(tmp_path / "a.fcs", 1))
    fl = ["FL1-A", "FL2-A"]
    put = _ok(client.put("/api/comp", json={"channels": fl, "matrix": _matrix(2)}))
    steps = _ok(client.get("/api/history"))["past"]

    def preview(v):
        return _ok(client.post("/api/comp/preview", json={"channels": fl, "matrix": _matrix(2, v)}))

    def stats(key):
        return client.post("/api/stats", json={"sample_ids": [a], "channels": ["FL2-A"],
                                               "comp_key": key})

    p = preview(0.5)
    assert p["qc"]["ok"] and p["comp_key"] not in ("raw", put["comp_key"])
    # 試した行列で数えられる
    assert _ok(stats(p["comp_key"]))["rows"] != _ok(stats(put["comp_key"]))["rows"]
    now = _ok(client.get("/api/comp"))
    assert now["comp_key"] == put["comp_key"] and now["matrix"][0][1] == 0.1
    assert _ok(client.get("/api/history"))["past"] == steps           # 元に戻す段も増えない

    # 覚えておくのは直近の分だけ。適用中の行列は、試し直しても消えない
    assert preview(0.1)["comp_key"] == put["comp_key"]
    for k in range(MAX_PREVIEWS):
        preview(0.2 + k / 100)
    assert stats(p["comp_key"]).status_code == 400
    assert _ok(client.get("/api/comp"))["comp_key"] == put["comp_key"]

    # 受け入れられない行列には鍵を出さない（理由は qc に入る）
    bad = _ok(client.post("/api/comp/preview", json={"channels": fl, "matrix": [[1, 1], [1, 1]]}))
    assert bad["comp_key"] is None and bad["qc"]["errors"][0]["code"] == "SINGULAR"


def test_control_roles_are_kept_with_the_matrix(client, tmp_path):
    _, (a, b, c) = _open(client, *(inst.sony(tmp_path / f"{n}.fcs", k)
                                   for k, n in enumerate("abc", 1)))
    roles = {a: "FL1-A", b: "unstained", c: "FL1-A"}      # 同じ色が2本でも、両方残す
    fl = ["FL1-A", "FL2-A"]
    _ok(client.put("/api/comp", json={"channels": fl, "matrix": _matrix(2), "roles": roles}))
    assert _ok(client.get("/api/comp"))["roles"] == roles
    # 渡さなければ、前の割り当てを残す（1マスだけ変えたときに消さない）
    _ok(client.put("/api/comp", json={"channels": fl, "matrix": _matrix(2, 0.2)}))
    assert _ok(client.get("/api/comp"))["roles"] == roles

    # 書類には、古い版が読む形（検出器ごとに1本）も入れておく
    ws = tmp_path / "w.facsws"
    _ok(client.post("/api/workspace/save", json={"path": str(ws)}))
    doc = _doc()["compensation"]
    assert doc["controls"] == {"FL1-A": a} and doc["unstained"] == b
    _ok(client.post("/api/session/reset?close_samples=true"))
    _ok(client.post("/api/workspace/load", json={"path": str(ws), "apply": True, "open_missing": True}))
    assert _ok(client.get("/api/comp"))["roles"] == roles


def test_undecided_cells_stay_undecided_after_saving(client, tmp_path):
    """手で決めた1マスが、保存すると「全部手入力」に埋もれてはいけない。"""
    _open(client, inst.sony(tmp_path / "a.fcs", 1))
    prov = [["self", "manual"], ["default", "self"]]
    _ok(client.put("/api/comp", json={"channels": ["FL1-A", "FL2-A"], "matrix": _matrix(2),
                                      "provenance": prov}))
    ws = tmp_path / "w.facsws"
    _ok(client.post("/api/workspace/save", json={"path": str(ws)}))
    assert _doc()["compensation"]["undecided"] == [[1, 0]]
    _ok(client.post("/api/session/reset?close_samples=true"))
    _ok(client.post("/api/workspace/load", json={"path": str(ws), "apply": True, "open_missing": True}))
    assert _ok(client.get("/api/comp"))["provenance"] == prov


def test_roles_are_read_from_older_documents():
    from api import deps
    old = {"channels": ["A"], "matrix": [[1.0]], "controls": {"A": "s1"}, "unstained": "s2"}
    assert deps.CompState.from_workspace(old).roles == {"s1": "A", "s2": "unstained"}


# ---------------------------------------------------------------------------
# 機種の違うサンプルを一緒に開いているときのゲート
# ---------------------------------------------------------------------------
def test_a_gate_is_skipped_where_its_channels_do_not_exist(api_client, tmp_path) -> None:
    """★軸を持たないサンプルには当てないだけ。ゲートそのものを断らない。"""
    a = synth_file(tmp_path / "a.fcs", 1)
    b = synth_file(tmp_path / "b.fcs", 2, channels=["FSC-Height", "SSC-Height", "FL1-Height", "FL2-Height"])
    api_client.post("/api/session/reset?close_samples=true")
    r = api_client.post("/api/session/open", json={"paths": [str(a), str(b)], "remember": False}).json()
    sa, sb = r["opened"]
    gate = {"id": "Cells", "parent": None, "name": "細胞", "type": "rect", "space": "analysis",
            "channels": ["FSC-A", "SSC-A"], "xmin": 6e4, "xmax": 1.2e5, "ymin": 4e4, "ymax": 9e4}
    child = {**gate, "id": "Pos", "parent": "Cells", "name": "陽性", "channels": ["APC-A", "PE-A"],
             "xmin": 1e3, "xmax": 2e5, "ymin": 1e3, "ymax": 2e5}
    for g in (gate, child):
        r = api_client.post("/api/gates", json={"gate": g})
        assert r.status_code == 200, r.text
        assert set(r.json()["tree_counts"][sa]) >= {g["id"]}
        assert r.json()["tree_counts"][sb] == {}

    # そのサンプルを、そのゲートで描こうとしたときの言い分（親が原因なら、親の名前で）
    plot = {"sample_id": sb, "x": {"channel": "FL1-Height"}, "y": {"channel": "FL2-Height"}, "gate_id": "Pos"}
    e = api_client.post("/api/plot/grid", json=plot).json()["error"]
    assert e["code"] == "GATE_NOT_APPLICABLE" and "APC-A・PE-A が無い" in e["message"] and "陽性" in e["message"]

    # 統計も、当たるところだけを数える（当たらない行は空。0 とは書かない）
    rows = api_client.post("/api/stats", json={"sample_ids": [sa, sb]}).json()["rows"]
    assert {(x["sample_id"], x["gate_id"]) for x in rows if x["gate_id"] and x["n"] is not None} \
        == {(sa, "Cells"), (sa, "Pos")}

    # 列も、あるサンプルの分だけ。頼んだゲートの行だけが返る（親の件数は割合に使う）
    ask = {"sample_ids": [sa, sb], "gate_ids": ["Pos"], "include_root": False}
    got = api_client.post("/api/stats", json={**ask, "channels": ["APC-A", "FL1-Height"]}).json()["rows"]
    assert [(x["sample_id"], x["gate_id"], sorted(x["channels"])) for x in got] == [(sa, "Pos", ["APC-A"]), (sb, "Pos", [])]
    whole = next(x for x in rows if x["sample_id"] == sa and x["gate_id"] == "Pos")
    assert got[0]["pct_parent"] == whole["pct_parent"] > 0
    assert got[0]["channels"]["APC-A"] == whole["channels"]["APC-A"]
    only_n = api_client.post("/api/stats", json={**ask, "channels": [], "include_root": True}).json()["rows"]
    assert [(x["gate_id"], x["channels"]) for x in only_n] == [(None, {}), ("Pos", {})] * 2
    bad = api_client.post("/api/stats", json={**ask, "channels": ["Nope"]})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "UNKNOWN_CHANNEL"

    # 開いているどのサンプルにも無い名前は、間違いとして断る
    bad = api_client.post("/api/gates", json={"gate": {**gate, "id": "X", "channels": ["FSC-A", "Nope"]}})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "UNKNOWN_CHANNEL"

    # 閉じたサンプルのゲートの名前は、変えられる
    assert api_client.delete(f"/api/session/samples/{sa}").status_code == 200
    r = api_client.put("/api/gates/Cells", json={"gate": {**gate, "name": "Cells"}})
    assert r.status_code == 200 and r.json()["gate"]["name"] == "Cells"
