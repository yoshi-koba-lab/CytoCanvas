"""自動保存と復元（core/autosave.py・api/autosaver.py・api/session.py）。

守ること:
  1. 画面だけが持っていた状態（配置・軸・見た目）も、再読込と再起動のあとに戻る
  2. ユーザが保存したワークシートは、自動保存では**書き換えない**
  3. 消える前（初期化・別のワークシートを開く）に、いまの分を書き切る
  4. 元の FCS が無くても、開いた ``.facsws`` の中から戻せる
  5. ★別のデータにゲートを掛けない（サンプル id は起動ごとに s1, s2, … と振る）
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import zipfile
from pathlib import Path
from typing import Any, Iterator

import pytest

from _s8_fixtures import make_tiff_folder, write_s8_fcs, zip_folder
from _synth import synth_bytes, synth_file
from api import autosaver, deps
from core import appdirs, autosave
from core import bundle

GATE = {"id": "P1", "name": "cells", "type": "rect", "channels": ["FSC-A", "SSC-A"],
        "parent": None, "vertices": [[40_000.0, 20_000.0], [120_000.0, 20_000.0],
                                     [120_000.0, 90_000.0], [40_000.0, 90_000.0]]}
LAYOUT = {"id": "L1", "name": "実験A", "cols": 2, "tiles": [
    {"id": "t1", "kind": "density", "sample_id": "s1", "gate_id": None,
     "x": "FSC-A", "y": "SSC-A"},
    {"id": "t2", "kind": "density", "sample_id": "s1", "gate_id": "P1",
     "x": "APC-A", "y": "PE-A"}]}
DISPLAYS = {"APC-A": {"type": "logicle", "T": 262144.0, "M": 4.5, "W": 1.1, "A": 0.0}}
RANGES = {"APC-A": [-0.05, 0.9]}


def _ok(r, where: str = "") -> Any:
    assert r.status_code == 200, f"{where}: {r.status_code} {r.text[:500]}"
    return r.json()


def _saver() -> autosaver.Autosaver:
    return autosaver.get_autosaver()


def _open(client, *paths: Path) -> list[str]:
    body = _ok(client.post("/api/session/open", json={"paths": [str(p) for p in paths]}))
    return [s["sample_id"] for s in body["samples"]]


def _crash() -> None:
    """プロセスが突然終わって、起動し直した状態にする（書き切らない）。"""
    deps.get_store().clear()
    deps.get_store()._auto_id = 0        # id は起動ごとに s1 から振り直される
    deps.get_state().reset()
    bundle.forget_sources()
    s = _saver()
    s.session_id = s._written = s._baseline = None
    s._first_touch = s._last_touch = None
    s.unsaved = False


@pytest.fixture
def client(api_client, tmp_path, monkeypatch) -> Iterator[Any]:
    monkeypatch.setenv("FACS_STATE_DIR", str(tmp_path / "state"))
    _crash()
    yield api_client
    _crash()


@pytest.fixture
def work(client, tmp_path) -> dict[str, Any]:
    """1本開いて、ゲート・補正・配置・軸まで入れた状態。"""
    fcs = synth_file(tmp_path / "Tube A.fcs", 1)
    sid = _open(client, fcs)[0]
    _ok(client.post("/api/gates", json={"gate": GATE}))
    _ok(client.put("/api/comp", json={"channels": ["APC-A", "PE-A"],
                                      "matrix": [[1.0, 0.12], [0.03, 1.0]],
                                      "source": "manual"}))
    layout = json.loads(json.dumps(LAYOUT))
    for t in layout["tiles"]:
        t["sample_id"] = sid
    _ok(client.put("/api/session/client", json={
        "layout": layout, "displays": DISPLAYS, "ranges": RANGES,
        "ui": {"plot": {"colormap": "viridis"}, "view": {"sample": sid}}}))
    return {"client": client, "fcs": fcs, "sid": sid, "dir": tmp_path}


def _view(client) -> dict[str, Any]:
    st = _ok(client.get("/api/session/state"))
    return {k: st[k] for k in ("samples", "gates", "displays", "ranges", "layouts",
                               "active_layout", "ui", "compensation", "comp_key")}


# ---------------------------------------------------------------------------
# 画面の状態を預かる
# ---------------------------------------------------------------------------
def test_reload_gets_the_layout_and_axes_back(work):
    v = _view(work["client"])
    assert [t["id"] for t in v["layouts"][0]["tiles"]] == ["t1", "t2"]
    assert v["active_layout"] == "L1"
    assert v["displays"] == DISPLAYS and v["ranges"] == RANGES
    assert v["ui"]["plot"] == {"colormap": "viridis"}


def test_client_state_changes_only_what_was_sent(work):
    c = work["client"]
    _ok(c.put("/api/session/client", json={"ui": {"view": {"center": "comp"}}}))
    v = _view(c)
    assert v["ui"]["plot"] == {"colormap": "viridis"} and v["ui"]["view"] == {"center": "comp"}
    assert len(v["layouts"][0]["tiles"]) == 2 and v["ranges"] == RANGES
    _ok(c.put("/api/session/client", json={"ui": {"view": None}, "ranges": {}}))
    v = _view(c)
    assert "view" not in v["ui"] and v["ranges"] == {}


def test_client_state_rejects_nonsense_without_half_applying(work):
    c = work["client"]
    before = _view(c)
    bad = c.put("/api/session/client", json={"ranges": {"APC-A": [0.9, 0.1]}, "displays": {}})
    assert bad.status_code == 400
    bad = c.put("/api/session/client", json={
        "displays": {"APC-A": {"type": "logicle", "T": 262144.0, "M": 4.5, "W": 4.0, "A": 0}}})
    assert bad.status_code == 400
    assert _view(c) == before


def test_a_tile_pointing_at_a_deleted_gate_does_not_lose_the_layout(work):
    c = work["client"]
    layout = _view(c)["layouts"][0]
    _ok(c.delete("/api/gates/P1"))
    _ok(c.put("/api/session/client", json={"layout": layout}))
    assert len(_view(c)["layouts"][0]["tiles"]) == 2


# ---------------------------------------------------------------------------
# 書く・戻す
# ---------------------------------------------------------------------------
def test_everything_comes_back_after_a_crash(work):
    c = work["client"]
    before = _view(c)
    assert _saver().flush() is True
    aid = _saver().session_id
    _crash()
    assert _view(c)["samples"] == []

    listed = _ok(c.get("/api/session/start"))["autosaves"]
    assert [a["id"] for a in listed] == [aid]
    assert listed[0]["n_gates"] == 1 and listed[0]["n_tiles"] == 2
    assert listed[0]["compensated"] is True and listed[0]["unsaved"] is True

    r = _ok(c.post(f"/api/session/autosaves/{aid}/restore"))
    assert r["missing"] == [] and r["warnings"] == []
    assert _view(c) == before
    # 続きは同じファイルに書く。同じ中身なら書き直さない
    assert _saver().session_id == aid
    _saver().flush()
    assert _saver().flush() is False


def test_the_file_is_small_and_holds_no_events(work):
    _saver().flush()
    p = Path(autosave.path_of(_saver().session_id))
    assert p.stat().st_size < 20_000 < work["fcs"].stat().st_size


def test_changes_are_written_without_being_asked(work, monkeypatch):
    """リクエストの成功を見て、係のスレッドが自分で書く。"""
    import time

    monkeypatch.setattr(autosaver, "QUIET", 0.05)
    c = work["client"]
    _saver().flush()
    first = _saver().saved_at
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P2", "name": "second"}}))
    for _ in range(100):
        if _saver().saved_at != first:
            break
        time.sleep(0.05)
    rec = autosave.read(_saver().session_id)
    assert [g["id"] for g in rec["doc"]["gates"]] == ["P1", "P2"]


def test_the_first_copy_does_not_wait_for_a_pause(work, monkeypatch):
    """開いてすぐ操作が続いていても、戻れる所を早めに作る。"""
    import time

    monkeypatch.setattr(autosaver, "QUIET", 0.2)
    _saver().begin()
    until = time.monotonic() + 1.0
    while _saver().session_id is None and time.monotonic() < until:
        _saver().touch()
        time.sleep(0.05)
    assert _saver().session_id is not None


def test_saving_the_worksheet_also_writes_the_copy(work):
    c = work["client"]
    _saver().begin()
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P2", "name": "second"}}))
    _ok(c.post("/api/workspace/save", json={"path": str(work["dir"] / "w.facsws"), "embed_fcs": True}))
    rec = autosave.read(_saver().session_id)
    assert [g["id"] for g in rec["doc"]["gates"]] == ["P1", "P2"]


def test_reading_requests_do_not_wake_the_saver(work):
    c = work["client"]
    _saver().flush()
    assert _saver()._last_touch is None
    _ok(c.post("/api/stats", json={"channels": ["APC-A"]}))
    _ok(c.post("/api/plot/grid", json={"sample_id": work["sid"], "bins": 64,
                                       "x": {"channel": "FSC-A"}, "y": {"channel": "SSC-A"}}))
    _ok(c.get("/api/session/state"))
    assert _saver()._last_touch is None
    # 失敗した変更でも起こさない
    assert c.post("/api/gates", json={"gate": {"id": "x", "type": "rect"}}).status_code >= 400
    assert _saver()._last_touch is None


def test_reset_keeps_a_way_back(work):
    c = work["client"]
    before = _view(c)
    _ok(c.post("/api/session/reset?close_samples=true"))
    a = _ok(c.get("/api/session/start"))["autosaves"][0]
    _ok(c.post(f"/api/session/autosaves/{a['id']}/restore"))
    assert _view(c) == before


def test_closing_everything_does_not_empty_the_last_autosave(work):
    c = work["client"]
    _saver().flush()
    aid = _saver().session_id
    _ok(c.delete(f"/api/session/samples/{work['sid']}"))
    assert _saver().flush() is False
    assert autosave.read(aid)["summary"]["n_samples"] == 1
    # 次に開いた分は別のファイルになる
    _open(c, synth_file(work["dir"] / "other.fcs", 9))
    _saver().flush()
    assert _saver().session_id not in (None, aid)


def test_a_write_failure_is_reported_and_does_not_break_the_request(work, monkeypatch):
    c = work["client"]

    def boom(*_a, **_k):
        raise OSError("disk full")

    monkeypatch.setattr(autosave.appdirs, "write_json_atomic", boom)
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P9"}}))
    assert _saver().flush() is False
    assert "disk full" in _ok(c.get("/api/session/status"))["autosave_error"]


# ---------------------------------------------------------------------------
# 「保存していない変更」
# ---------------------------------------------------------------------------
def _unsaved(c) -> bool:
    _saver().flush()
    return _ok(c.get("/api/session/status"))["unsaved"]


def test_unsaved_follows_the_contents(work):
    c, ws = work["client"], work["dir"] / "a.facsws"
    assert _unsaved(c) is True
    _ok(c.post("/api/workspace/save", json={"path": str(ws), "embed_fcs": False}))
    assert _unsaved(c) is False
    # 見ている場所を変えただけでは「未保存」にしない
    _ok(c.put("/api/session/client", json={"ui": {"view": {"sample": "s2",
                                                           "center": "comp"}}}))
    assert _unsaved(c) is False
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P2", "name": "x"}}))
    assert _unsaved(c) is True
    _ok(c.post("/api/history/undo"))
    assert _unsaved(c) is False


def test_status_tells_unsaved_without_waiting_for_the_write(work):
    """印は、自動保存が書き終わる前から正しい（画面はこの応答をそのまま出す）。"""
    c = work["client"]
    _ok(c.post("/api/workspace/save", json={"path": str(work["dir"] / "a.facsws"),
                                            "embed_fcs": False}))
    _saver().flush()
    st = _ok(c.put("/api/session/client", json={"ranges": {"APC-A": [0.1, 0.8]}}))
    assert st["unsaved"] is True and st["pending"] is True
    st = _ok(c.put("/api/session/client", json={"ranges": RANGES}))
    assert st["unsaved"] is False
    assert st["workspace_exists"] is True and st["workspace_embed"] is False


def test_estimated_compensation_is_autosaved(work):
    """計算してそのまま適用した補正も、変更として数える。"""
    from api.guard import READ_ONLY

    assert not READ_ONLY.match("/api/comp/estimate")
    for p in ("/api/comp/residuals", "/api/plot/grid", "/api/session/scan", "/api/stats"):
        assert READ_ONLY.match(p), p


def test_autosave_never_touches_the_users_worksheet(work):
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws)}))
    before = (hashlib.sha256(ws.read_bytes()).hexdigest(), ws.stat().st_mtime_ns)
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P2", "name": "x"}}))
    _saver().flush()
    rec = autosave.read(_saver().session_id)
    assert rec["workspace_path"] == str(ws) and rec["unsaved"] is True
    assert (hashlib.sha256(ws.read_bytes()).hexdigest(), ws.stat().st_mtime_ns) == before


@pytest.mark.parametrize("embed", [True, False])
def test_restore_remembers_whether_the_fcs_is_inside(work, embed):
    """戻した後の上書き保存が、FCS ごと保存したものを、中身の無いものに置き換えない。"""
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws), "embed_fcs": embed}))
    aid = _saver().session_id
    _crash()
    st = _ok(c.post(f"/api/session/autosaves/{aid}/restore"))["status"]
    assert st["workspace_path"] == str(ws) and st["workspace_embed"] is embed


def test_axis_ranges_and_displays_are_in_the_saved_worksheet(work):
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws), "embed_fcs": False}))
    before = _view(c)
    _crash()
    _ok(c.post("/api/workspace/load", json={"path": str(ws)}))
    after = _view(c)
    assert after["ranges"] == RANGES and after["displays"] == before["displays"]
    assert after["layouts"] == before["layouts"] and after["ui"] == before["ui"]


# ---------------------------------------------------------------------------
# 元ファイルが無い・別のデータ
# ---------------------------------------------------------------------------
def test_restore_reads_from_the_worksheet_when_the_original_is_gone(work):
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws)}))
    _crash()
    work["fcs"].unlink()
    _ok(c.post("/api/workspace/load", json={"path": str(ws)}))
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P2", "name": "after"}}))
    _saver().flush()
    aid = _saver().session_id
    _crash()
    r = _ok(c.post(f"/api/session/autosaves/{aid}/restore"))
    assert r["missing"] == [] and r["opened"] == [work["sid"]]
    assert [g["id"] for g in _view(c)["gates"]] == ["P1", "P2"]


def test_restore_says_which_file_is_missing(work):
    c = work["client"]
    _saver().flush()
    aid = _saver().session_id
    _crash()
    work["fcs"].unlink()
    r = _ok(c.post(f"/api/session/autosaves/{aid}/restore"))
    assert [m["path"] for m in r["missing"]] == [str(work["fcs"])]


def test_a_change_made_right_after_opening_is_not_taken_as_saved(work):
    """画面の「ここまでは保存済み」が、最初の操作より後に届いても、その操作は未保存のまま。"""
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws)}))
    _ok(c.post("/api/workspace/load", json={"path": str(ws)}))
    _ok(c.put("/api/session/client", json={"ranges": {"APC-A": [0.2, 0.7]}, "baseline": True}))
    assert _unsaved(c) is False
    _ok(c.post("/api/workspace/load", json={"path": str(ws)}))
    _ok(c.post("/api/gates", json={"gate": {**GATE, "id": "P2", "name": "x"}}))
    _ok(c.put("/api/session/client", json={"ranges": {"APC-A": [0.2, 0.7]}, "baseline": True}))
    assert _unsaved(c) is True


def test_an_untouched_session_comes_back_as_untouched(client, tmp_path):
    """開いただけの状態を戻しても「未保存」にしない（保存していない作業だけに印を付ける）。"""
    _open(client, synth_file(tmp_path / "A.fcs", 1))
    _ok(client.put("/api/session/client", json={"baseline": True}))
    assert _unsaved(client) is False
    aid = _saver().session_id
    _crash()
    st = _ok(client.post(f"/api/session/autosaves/{aid}/restore"))["status"]
    assert st["n_samples"] == 1 and st["unsaved"] is False and st["workspace_path"] is None
    _ok(client.post("/api/gates", json={"gate": GATE}))
    assert _unsaved(client) is True
    _crash()
    st = _ok(client.post(f"/api/session/autosaves/{aid}/restore"))["status"]
    assert st["unsaved"] is True


def test_restore_warns_when_the_file_was_replaced(work):
    c = work["client"]
    _saver().flush()
    aid = _saver().session_id
    _crash()
    synth_file(work["fcs"], 77)
    r = _ok(c.post(f"/api/session/autosaves/{aid}/restore"))
    assert any("中身が" in w for w in r["warnings"])


def test_a_worksheet_opened_over_another_session_gets_its_own_data(work):
    """★s1 という id が同じでも、中身が違えば閉じて、正しいほうを開く。"""
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws)}))
    sha = deps.get_store().meta(work["sid"]).sha256
    _crash()
    other = synth_file(work["dir"] / "other.fcs", 5)
    extra = synth_file(work["dir"] / "extra.fcs", 6)
    ids = _open(c, other, extra)
    assert ids[0] == work["sid"]                       # id がぶつかる状況になっている
    r = _ok(c.post("/api/workspace/load", json={"path": str(ws)}))
    metas = deps.get_store().list()
    assert [(m.sample_id, m.sha256) for m in metas] == [(work["sid"], sha)]
    assert not any("中身が" in w for w in r["warnings"])


def test_samples_from_a_zip_container_are_found_again(client, tmp_path):
    """``.Experiment`` の中の FCS（パスが ``…!part``）も復元できる。"""
    exp = tmp_path / "x.Experiment"
    with zipfile.ZipFile(exp, "w") as z:
        z.writestr("fcs/part1.fcs", synth_bytes(3))
    label = f"{exp}!fcs/part1.fcs"
    with zipfile.ZipFile(exp) as z:
        sid = deps.get_store().open_bytes(z.read("fcs/part1.fcs"), label).sample_id
    _saver().flush()
    aid = _saver().session_id
    _crash()
    r = _ok(client.post(f"/api/session/autosaves/{aid}/restore"))
    assert r["missing"] == [] and r["opened"] == [sid]
    # 埋め込みで保存すれば、元の .Experiment が無くても開ける
    ws = tmp_path / "z.facsws"
    assert _ok(client.post("/api/workspace/save", json={"path": str(ws)}))["skipped"] == []


def test_chosen_image_source_survives(client, tmp_path):
    imaged = [0, 3, 17]
    fcs = tmp_path / "Tube A.fcs"
    write_s8_fcs(fcs, 500, imaged)
    make_tiff_folder(tmp_path, "Tube A", imaged)
    z = zip_folder(tmp_path / "Tube A_images_20260101_0000_00")
    away = tmp_path / "別の場所"
    away.mkdir()
    z = Path(shutil.move(str(z), str(away / z.name)))
    sid = _open(client, fcs)[0]
    _ok(client.post(f"/api/images/{sid}/attach", json={"path": str(z)}))
    ws = tmp_path / "i.facsws"
    _ok(client.post("/api/workspace/save", json={"path": str(ws), "embed_fcs": False}))
    _crash()
    _ok(client.post("/api/workspace/load", json={"path": str(ws)}))
    st = _ok(client.get(f"/api/images/{sid}"))
    assert st["kind"] == "tiff-zip" and st["manual"] is True and st["path"] == str(z)
    # まだ画像を見ていない段階で保存しても消えない
    _crash()
    _ok(client.post("/api/workspace/load", json={"path": str(ws)}))
    from api.workspace import build_doc
    doc = build_doc()
    assert doc["ui"]["image_sources"] == {sid: str(z)}
    # 選んだ場所が消えていたら、FCS の隣を探す
    _crash()
    z.unlink()
    _ok(client.post("/api/workspace/load", json={"path": str(ws)}))
    assert _ok(client.get(f"/api/images/{sid}"))["kind"] == "tiff-folder"


# ---------------------------------------------------------------------------
# 置き場所
# ---------------------------------------------------------------------------
def test_ids_cannot_point_outside_the_folder(client):
    for bad in ("..%2F..%2Fetc%2Fpasswd", "x", "20260101-000000-zzzzzz"):
        assert client.post(f"/api/session/autosaves/{bad}/restore").status_code in (400, 404, 405)
        assert client.delete(f"/api/session/autosaves/{bad}").status_code in (400, 404, 405)
    with pytest.raises(ValueError):
        autosave.path_of("../../x")


def test_old_autosaves_are_pruned_but_never_the_current_one(client):
    ids = [f"20260101-0000{i:02d}-00000{i % 10}" for i in range(8)]
    for i, aid in enumerate(ids):
        p = autosave.write(aid, {"samples": []}, workspace_path=None, unsaved=False, keep=99)
        os.utime(p, (1_000_000 + i, 1_000_000 + i))
    autosave.write(ids[0], {"samples": []}, workspace_path=None, unsaved=False, keep=99)
    os.utime(autosave.path_of(ids[0]), (1, 1))
    autosave.prune(3, protect=ids[0])
    left = {a["id"] for a in autosave.listing()}
    assert left == {ids[0], *ids[-3:]}


def test_saving_onto_a_folder_is_refused(work):
    folder = work["dir"] / "結果"
    folder.mkdir()
    r = work["client"].post("/api/workspace/save", json={"path": str(folder)})
    assert r.status_code == 400 and r.json()["error"]["code"] == "PATH_IS_DIRECTORY"
    assert not (work["dir"] / "結果.facsws").exists()


def test_start_lists_recent_worksheets_and_folders(work):
    c, ws = work["client"], work["dir"] / "a.facsws"
    _ok(c.post("/api/workspace/save", json={"path": str(ws), "embed_fcs": False}))
    st = _ok(c.get("/api/session/start"))
    assert st["worksheets"][0]["path"] == str(ws) and st["worksheets"][0]["exists"] is True
    assert str(work["dir"]) in [f["path"] for f in st["folders"]]
    ws.unlink()
    assert _ok(c.get("/api/session/start"))["worksheets"][0]["exists"] is False


def test_the_old_record_is_copied_once_and_left_alone(tmp_path, monkeypatch):
    monkeypatch.delenv("FACS_STATE_DIR", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    old = tmp_path / ".cytocanvas" / "recent.json"
    old.parent.mkdir()
    old.write_text('{"recent": ["/a"]}', encoding="utf-8")
    appdirs.adopt_legacy("recent.json")
    new = Path(appdirs.state_path("recent.json"))
    assert new.read_text(encoding="utf-8") == '{"recent": ["/a"]}' and old.exists()
    new.write_text('{"recent": ["/b"]}', encoding="utf-8")
    appdirs.adopt_legacy("recent.json")
    assert "/b" in new.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# 開く前の下調べ
# ---------------------------------------------------------------------------
def test_scan_lists_files_and_opens_nothing(client, tmp_path):
    folder = tmp_path / "run"
    (folder / "sub").mkdir(parents=True)
    synth_file(folder / "b.fcs", 1)
    synth_file(folder / "sub" / "a.fcs", 2)
    (folder / "._b.fcs").write_bytes(b"x")
    r = _ok(client.post("/api/session/scan", json={"paths": [str(folder)]}))
    assert [f["name"] for f in r["files"]] == ["b.fcs", "a.fcs"]
    assert all(f["size"] > 0 and f["online_only"] is False for f in r["files"])
    r = _ok(client.post("/api/session/scan", json={"paths": [str(folder)], "recursive": False}))
    assert [f["name"] for f in r["files"]] == ["b.fcs"]
    assert _ok(client.get("/api/session/samples"))["samples"] == []
    # 選んだ場所そのものを「最近」に積む（1本ずつ開くときは積まない）
    assert _ok(client.get("/api/session/start"))["folders"][0]["path"] == str(folder)
    _ok(client.post("/api/session/open", json={
        "paths": [str(folder / "sub" / "a.fcs")], "remember": False}))
    assert _ok(client.get("/api/session/start"))["folders"][0]["path"] == str(folder)


def test_scan_says_when_there_is_nothing(client, tmp_path):
    r = client.post("/api/session/scan", json={"paths": [str(tmp_path)]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "NO_FCS_FOUND"
    r = client.post("/api/session/scan", json={"paths": [str(tmp_path / "none")]})
    assert r.status_code == 404


def test_scan_goes_in_reading_order_and_skips_hidden_folders(client, tmp_path):
    for name in ("Tube_10.fcs", "Tube_2.fcs", "sub/Tube_1.fcs", ".cache/Tube_3.fcs"):
        (tmp_path / name).parent.mkdir(exist_ok=True)
        synth_file(tmp_path / name, 1, n=50)
    files = _ok(client.post("/api/session/scan", json={"paths": [str(tmp_path)]}))["files"]
    assert [os.path.relpath(f["path"], tmp_path) for f in files] == [
        "Tube_2.fcs", "Tube_10.fcs", "sub/Tube_1.fcs"]


def test_scan_fetches_cloud_files_ahead(client, tmp_path, monkeypatch):
    """クラウドにだけ在るファイルは、開く順番が来る前に取り寄せ始める。"""
    from api import fs, session

    near, away = synth_file(tmp_path / "a.fcs", 1, n=50), synth_file(tmp_path / "b.fcs", 2, n=50)
    ino = away.stat().st_ino
    monkeypatch.setattr(fs, "is_online_only", lambda st: st.st_ino == ino)
    asked: list[str] = []
    monkeypatch.setattr(session, "_touch_file", asked.append)
    files = _ok(client.post("/api/session/scan", json={"paths": [str(tmp_path)]}))["files"]
    assert [f["online_only"] for f in files] == [False, True]
    session._prefetcher.submit(lambda: None).result(timeout=5)
    assert asked == [str(away)] and str(near) not in asked


def test_every_sample_says_whether_it_is_compensated(client, tmp_path):
    """補正の状態はチューブごとに違いうる。先頭の1本の判定を全部に当てはめない。"""
    paths = [synth_file(tmp_path / f"{n}.fcs", i) for i, n in enumerate("ab")]
    opened = _ok(client.post("/api/session/open", json={"paths": [str(p) for p in paths]}))
    listed = _ok(client.get("/api/session/samples"))
    for body in (opened, listed):
        got = [s["compensation_state"] for s in body["samples"]]
        assert [g["sample_id"] for g in got] == [s["sample_id"] for s in body["samples"]]
        assert all(g["state"] in ("raw", "compensated", "unknown", "suspicious") for g in got), got


def test_the_same_name_with_other_contents_is_judged_again(client, tmp_path, monkeypatch):
    """判定は中身ごとに覚える。別の書類の同じ id（s1）に前の判定を使わない。"""
    from core import comp as core_comp

    seen: list[int] = []
    real = core_comp.detect_compensation_state
    monkeypatch.setattr(core_comp, "detect_compensation_state",
                        lambda data, *a: seen.append(len(data)) or real(data, *a))
    _open(client, synth_file(tmp_path / "a.fcs", 11, n=60_000))
    for _ in range(3):
        _ok(client.get("/api/session/samples"))
    assert seen == [50_000]                   # 一度だけ、先頭の一部だけを見る
    _crash()
    _open(client, synth_file(tmp_path / "b.fcs", 12))
    assert seen == [50_000, 2_000]


def test_scan_gives_up_on_a_whole_disk(client, tmp_path, monkeypatch):
    from api import session

    for i in range(3):
        (tmp_path / f"d{i}").mkdir()
    synth_file(tmp_path / "d2" / "a.fcs", 1, n=50)
    monkeypatch.setattr(session, "SCAN_SECONDS", -1.0)
    r = client.post("/api/session/scan", json={"paths": [str(tmp_path)]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "FOLDER_TOO_LARGE"
    # サブフォルダを探さないなら関係ない
    body = {"paths": [str(tmp_path / "d2")], "recursive": False}
    assert len(_ok(client.post("/api/session/scan", json=body))["files"]) == 1
