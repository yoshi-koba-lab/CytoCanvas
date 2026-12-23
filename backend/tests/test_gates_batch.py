"""PUT /api/gates/batch — 複数ゲートの作成・変更・削除を1操作として行う。

固定すること:
  - **全部通るか、1枚も変わらないか**。途中で失敗した状態を残さない
    （四分割ゲートが「排他でも網羅でもない4枚」になる壊れ方を防ぐ）
  - 履歴は **1段だけ**（1枚ずつ PUT すると4段積まれ、5段しかない undo が
    十字1回のドラッグでほぼ埋まっていた）
  - ルーティング上 "batch" が gate_id として食われない
"""

from __future__ import annotations

from typing import Any

import pytest

from _synth import synth_bytes


def _ok(r, what: str = ""):
    assert r.status_code == 200, f"{what}: {r.status_code} {r.text[:300]}"
    return r


def _rect(gid: str, x1: float, x2: float) -> dict[str, Any]:
    return {
        "id": gid, "name": gid, "parent": None, "type": "rect",
        "channels": ["FSC-A", "SSC-A"],
        "vertices": [[x1, 20000], [x2, 20000], [x2, 200000], [x1, 200000]],
    }


@pytest.fixture()
def three_gates(api_client):
    from api import deps

    store = deps.get_store()
    if not any(m.sample_id == "syn" for m in store.list()):
        store.open_bytes(synth_bytes(1), "syn.fcs", sample_id="syn")
    ids = ["bA", "bB", "bC"]
    for i, gid in enumerate(ids):
        _ok(api_client.post("/api/gates", json={"gate": _rect(gid, 50000 + i, 200000)}),
            f"create {gid}")
    yield ids
    for gid in ids:
        api_client.delete(f"/api/gates/{gid}")


def test_batch_is_not_swallowed_by_the_gate_id_route(api_client):
    """"batch" が ``/{gate_id}`` に食われていないこと。"""
    r = api_client.put("/api/gates/batch", json={"gates": []})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "GATES_EMPTY"


def test_all_or_nothing(api_client, three_gates):
    """1枚でも通らなければ、**他の1枚も変わらない**。"""
    before = {g["id"]: g for g in _ok(api_client.get("/api/gates")).json()["gates"]}
    r = api_client.put("/api/gates/batch", json={"gates": [
        _rect("bA", 1000, 111000),          # これは正しい
        _rect("missing", 0, 1000),          # 存在しない → 全体を弾く
    ]})
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "GATE_NOT_FOUND"
    after = {g["id"]: g for g in _ok(api_client.get("/api/gates")).json()["gates"]}
    assert after["bA"]["vertices"] == before["bA"]["vertices"], "bA が書き換わっている"


def test_duplicate_ids_are_rejected(api_client, three_gates):
    r = api_client.put("/api/gates/batch", json={"gates": [
        _rect("bA", 1000, 111000), _rect("bA", 2000, 112000)]})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "GATE_DUPLICATED"


def test_batch_updates_every_gate_and_returns_counts(api_client, three_gates):
    d = _ok(api_client.put("/api/gates/batch", json={"gates": [
        _rect("bA", 1000, 111000),
        _rect("bB", 2000, 112000),
        _rect("bC", 3000, 113000),
    ]}), "batch").json()
    assert d["updated"] == ["bA", "bB", "bC"]
    got = {g["id"]: g for g in _ok(api_client.get("/api/gates")).json()["gates"]}
    assert got["bA"]["vertices"][0][0] == 1000
    assert got["bC"]["vertices"][0][0] == 3000
    assert "counts" in d


def test_batch_records_exactly_one_history_entry(api_client, three_gates):
    """★ここが本題。1枚ずつ PUT すると3段積まれる。"""
    # ★段数では数えない。履歴は5段で頭打ちなので、上限に達していると
    #   「4段積んでも len は変わらない」で緑になってしまう（実際になった）。
    #   ラベル列が **ちょうど1つ** ずれたことを見る。
    before = list(_ok(api_client.get("/api/history")).json()["past"])
    _ok(api_client.put("/api/gates/batch", json={"gates": [
        _rect("bA", 1000, 111000),
        _rect("bB", 2000, 112000),
        _rect("bC", 3000, 113000),
    ]}), "batch")
    after = list(_ok(api_client.get("/api/history")).json()["past"])
    assert "ほか2件" in after[-1], after[-1]
    # 直前までの並びが1つぶんだけ左へずれている = 積まれたのは1段だけ
    shifted = (before + [after[-1]])[-len(after):]
    assert after == shifted, f"1段ではない\nbefore={before}\nafter={after}"


def test_one_undo_restores_every_gate(api_client, three_gates):
    """1回の undo で **3枚とも** 元に戻る（1枚だけ戻る壊れ方をしない）。"""
    before = {g["id"]: g["vertices"]
              for g in _ok(api_client.get("/api/gates")).json()["gates"]}
    _ok(api_client.put("/api/gates/batch", json={"gates": [
        _rect("bA", 1000, 111000),
        _rect("bB", 2000, 112000),
        _rect("bC", 3000, 113000),
    ]}), "batch")
    r = api_client.post("/api/history/undo")
    if r.status_code == 404:
        pytest.skip("この構成では履歴 API が無効")
    _ok(r, "undo")
    after = {g["id"]: g["vertices"]
             for g in _ok(api_client.get("/api/gates")).json()["gates"]}
    for gid in ("bA", "bB", "bC"):
        assert after[gid] == before[gid], f"{gid} が戻っていない"


def _state(client) -> dict[str, Any]:
    return {g["id"]: g for g in _ok(client.get("/api/gates")).json()["gates"]}


def _past(client) -> list[str]:
    return list(_ok(client.get("/api/history")).json()["past"])


def test_create_and_remove_are_one_step_each(api_client, three_gates):
    """十字の4枚は、描くのも消すのも「戻す」1回ぶん。"""
    quads = [{"name": f"Q{i}", "type": "quadrant", "channels": ["FSC-A", "SSC-A"],
              "xsplit": 90000, "ysplit": 60000, "quadrant": f"Q{i}", "parent": "bA",
              "quadrant_group": "qg1"} for i in (1, 2, 3, 4)]
    d = _ok(api_client.put("/api/gates/batch", json={"create": quads, "label": "四分割"}),
            "create").json()
    ids = d["created"]
    assert len(set(ids)) == 4 and d["updated"] == d["deleted"] == []
    assert _past(api_client)[-1] == "四分割"
    n = d["counts"]["syn"]
    assert n["bA"]["n"] > 0
    assert sum(n[g]["n"] for g in ids) == n["bA"]["n"], "四分割が親を分け切っていない"

    _ok(api_client.post("/api/history/undo"), "undo")
    assert not set(ids) & set(_state(api_client)), "1回の undo で4枚とも消えない"
    _ok(api_client.post("/api/history/redo"), "redo")
    assert set(ids) <= set(_state(api_client))

    gone = _ok(api_client.put("/api/gates/batch", json={"remove": ids}), "remove").json()
    assert sorted(gone["deleted"]) == sorted(ids)
    assert _past(api_client)[-1].endswith("ほか3件")
    _ok(api_client.post("/api/history/undo"), "undo")
    assert set(ids) <= set(_state(api_client))
    _ok(api_client.put("/api/gates/batch", json={"remove": ids}), "remove")


def test_removing_a_parent_takes_its_children(api_client, three_gates):
    kid = {**_rect("bKid", 60000, 150000), "parent": "bB"}
    _ok(api_client.put("/api/gates/batch", json={"create": [kid]}), "kid")
    d = _ok(api_client.put("/api/gates/batch", json={
        "remove": ["bB", "bKid"], "gates": [_rect("bA", 7000, 90000)]})).json()
    assert sorted(d["deleted"]) == ["bB", "bKid"] and d["updated"] == ["bA"]
    now = _state(api_client)
    assert "bB" not in now and "bKid" not in now and now["bA"]["vertices"][0][0] == 7000
    _ok(api_client.post("/api/history/undo"), "undo")
    now = _state(api_client)
    assert now["bKid"]["parent"] == "bB" and now["bA"]["vertices"][0][0] == 50000


def test_a_child_cannot_point_at_a_gate_removed_in_the_same_step(api_client, three_gates):
    before = _state(api_client)
    r = api_client.put("/api/gates/batch", json={
        "remove": ["bB"], "create": [{**_rect("bNew", 1, 2), "parent": "bB"}]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "UNKNOWN_PARENT"
    assert _state(api_client) == before


def test_creating_an_existing_id_is_rejected(api_client, three_gates):
    r = api_client.put("/api/gates/batch", json={"create": [_rect("bA", 1, 2)]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "GATE_EXISTS"
