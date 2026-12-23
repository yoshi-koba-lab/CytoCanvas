"""ゲートの形を、グループ・サンプルごとに変える（variants / only_group）。"""

from __future__ import annotations

import numpy as np
import pytest

from api import deps
from core import gatemask
from core import wscheck
from _synth import synth_file


@pytest.fixture()
def three(api_client, tmp_path):
    """サンプル3本。s1 と s2 はグループ A、s3 はどこにも入れない。"""
    api_client.post("/api/session/reset?close_samples=true")
    paths = [str(synth_file(tmp_path / f"t{i}.fcs", seed=i + 1)) for i in range(3)]
    got = api_client.post("/api/session/open", json={"paths": paths}).json()
    sids = [s["sample_id"] for s in got["samples"]]
    made = api_client.put("/api/groups", json={
        "groups": [{"name": "A", "samples": sids[:2], "own_comp": False}], "label": "x"}).json()
    return api_client, sids, made["groups"][0]["id"]


def _range(lo, hi, **more):
    return {"name": "R", "type": "range", "channels": ["FSC-A"], "lo": lo, "hi": hi, **more}


def _make(c, gate):
    r = c.post("/api/gates", json={"gate": gate})
    assert r.status_code == 200, r.text
    return r.json()


def _expect(sid, lo, hi):
    col = np.asarray(deps.get_store().column(sid, "FSC-A"))
    return int(np.count_nonzero(gatemask.range_mask(col, lo, hi)))


def _counts(c, sids):
    got = c.post("/api/gates/recompute", json={"sample_ids": sids}).json()["counts"]
    return {sid: got[sid] for sid in sids}


def _median(sid):
    return float(np.median(deps.get_store().column(sid, "FSC-A")))


def test_sample_shape_wins_over_group_shape(three):
    c, (a, b, z), grp = three
    m = _median(a)
    made = _make(c, _range(0, m, variants={
        f"group:{grp}": {"lo": 0, "hi": m * 0.8}, b: {"lo": 0, "hi": m * 0.6}}))
    gid, n = made["gate_id"], made["tree_counts"]
    assert n[a][gid]["n"] == _expect(a, 0, m * 0.8)
    assert n[b][gid]["n"] == _expect(b, 0, m * 0.6)
    assert n[z][gid]["n"] == _expect(z, 0, m)
    # プロット・統計も同じ母集団を使う
    for sid, hi in ((a, m * 0.8), (b, m * 0.6), (z, m)):
        rows = c.post("/api/stats", json={"sample_ids": [sid], "gate_ids": [gid]}).json()["rows"]
        assert [r["n"] for r in rows if r["gate_id"] == gid] == [_expect(sid, 0, hi)]
        h = c.post("/api/plot/histogram", json={"sample_id": sid, "channel": "FSC-A",
                                                "gate_id": gid}).json()
        assert sum(h["counts"]) == _expect(sid, 0, hi)


def test_plain_gate_has_no_extra_keys(three):
    c, _sids, _grp = three
    gate = _make(c, _range(0, 1000))["gate"]
    assert "variants" not in gate and "only_group" not in gate


def test_moving_a_sample_changes_the_shape(three):
    c, (a, b, z), grp = three
    m = _median(a)
    gid = _make(c, _range(0, m, variants={f"group:{grp}": {"lo": 0, "hi": m * 0.5}}))["gate_id"]
    assert _counts(c, [z])[z][gid]["n"] == _expect(z, 0, m)
    r = c.put("/api/groups", json={"groups": [{"id": grp, "name": "A", "samples": [a, z],
                                               "own_comp": False}], "label": "移す"})
    assert r.status_code == 200, r.text
    # 数え直しを頼まなくても、古いマスクは使われない
    row = c.post("/api/stats", json={"sample_ids": [b, z], "gate_ids": [gid]}).json()["rows"]
    n = {r["sample_id"]: r["n"] for r in row if r["gate_id"] == gid}
    assert n == {b: _expect(b, 0, m), z: _expect(z, 0, m * 0.5)}

    undone = c.post("/api/history/undo").json()
    assert undone["counts"][z][gid]["n"] == _expect(z, 0, m)
    assert undone["counts"][b][gid]["n"] == _expect(b, 0, m * 0.5)


def test_gate_for_one_group_only(three):
    c, (a, b, z), grp = three
    made = _make(c, _range(0, _median(a), only_group=grp))
    gid = made["gate_id"]
    assert gid in made["tree_counts"][a] and gid in made["tree_counts"][b]
    assert gid not in made["tree_counts"][z]
    r = c.post("/api/plot/histogram", json={"sample_id": z, "channel": "FSC-A",
                                            "gate_id": gid})
    assert r.status_code == 400 and r.json()["error"]["code"] == "GATE_NOT_APPLICABLE"


def test_dissolving_the_group_keeps_the_numbers(three):
    c, (a, b, z), grp = three
    m = _median(a)
    g1 = _make(c, _range(0, m, variants={f"group:{grp}": {"lo": 0, "hi": m * 0.5},
                                         b: {"lo": 0, "hi": m * 0.7}}))["gate_id"]
    g2 = _make(c, _range(0, m, name="R2", only_group=grp))["gate_id"]
    before = _counts(c, [a, b, z])
    c.put("/api/groups", json={"groups": [], "label": "解散"})
    assert _counts(c, [a, b, z]) == before
    gates = {g["id"]: g for g in c.get("/api/gates").json()["gates"]}
    assert set(gates[g1]["variants"]) == {a, b}
    assert gates[g2]["applies_to"] == [a, b] and "only_group" not in gates[g2]


def test_closing_a_sample_leaves_a_document_that_can_be_saved(three, tmp_path):
    c, (a, b, z), grp = three
    _make(c, _range(0, 1000, applies_to=[a, z], variants={z: {"lo": 0, "hi": 500}}))
    assert c.delete(f"/api/session/samples/{z}").status_code == 200
    gate, = c.get("/api/gates").json()["gates"]
    assert gate["applies_to"] == [a] and not gate.get("variants")
    r = c.post("/api/workspace/save", json={"path": str(tmp_path / "w.facsws"), "embed_fcs": True})
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("more, code", [
    ({"variants": {"nobody": {"lo": 0, "hi": 1}}}, "UNKNOWN_VARIANT"),
    ({"variants": {"group:none": {"lo": 0, "hi": 1}}}, "UNKNOWN_VARIANT"),
    ({"only_group": "none"}, "GROUP_NOT_FOUND"),
])
def test_unknown_targets_are_refused(three, more, code):
    c, _sids, _grp = three
    r = c.post("/api/gates", json={"gate": _range(0, 1000, **more)})
    assert r.status_code == 400 and r.json()["error"]["code"] == code
    assert c.get("/api/gates").json()["gates"] == []


def test_only_the_shape_may_differ(three):
    c, (a, *_), _grp = three
    r = c.post("/api/gates", json={"gate": _range(0, 1000, variants={a: {"name": "別名"}})})
    assert r.status_code == 400 and r.json()["error"]["code"] == "BAD_VARIANT"


def test_document_round_trip(three, tmp_path):
    c, (a, b, z), grp = three
    m = _median(a)
    gid = _make(c, _range(0, m, variants={f"group:{grp}": {"lo": 0, "hi": m * 0.5},
                                          z: {"lo": 0, "hi": m * 0.7}}))["gate_id"]
    before = _counts(c, [a, b, z])
    path = str(tmp_path / "w.facsws")
    assert c.post("/api/workspace/save", json={"path": path, "embed_fcs": True}).status_code == 200
    r = c.post("/api/workspace/load", json={"path": path, "apply": True})
    assert r.status_code == 200, r.text
    after = _counts(c, [a, b, z])
    assert {s: after[s][gid]["n"] for s in after} == {s: before[s][gid]["n"] for s in before}


def test_bad_shapes_in_a_document_are_reported():
    gate = {"id": "g1", "name": "R", "type": "range", "channels": ["A"], "lo": 0, "hi": 1}
    errors: list[str] = []
    wscheck._check_gate({**gate, "variants": {"s1": {"lo": 5, "hi": 1}}}, 0, {"g1"},
                               {"s1"}, set(), errors)
    assert errors == ["gates[0].variants[s1]: lo > hi"]
    errors.clear()
    wscheck._check_gate({**gate, "variants": {"sX": {"lo": 0, "hi": 1}},
                                "only_group": "g?"}, 0, {"g1"}, {"s1"}, set(), errors)
    assert len(errors) == 2
