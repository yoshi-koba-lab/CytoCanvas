"""画面に落とされたファイル（POST /api/session/upload）。

ブラウザは元の在り処を教えないので、アプリの置き場所に写しを作って開く。その写しを、
ユーザの知っている場所のように扱わないこと（最近使った場所に出さない・上書き保存しない）。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from _synth import synth_bytes
from api import fs
from core import appdirs


@pytest.fixture
def client(api_client, tmp_path, monkeypatch):
    monkeypatch.setenv("FACS_STATE_DIR", str(tmp_path / "state"))
    fs._recent_loaded = False
    fs.clear_recent()
    yield api_client
    fs.clear_recent()
    fs._recent_loaded = False


def _ok(r):
    assert r.status_code == 200, r.text[:400]
    return r.json()


def _drop(client, name: str, data: bytes) -> dict:
    return _ok(client.post("/api/session/upload", params={"name": name}, content=data))


def test_dropped_fcs_opens(client):
    data = synth_bytes(1)
    got = _drop(client, "チューブ 1.fcs", data)
    path = Path(got["path"])
    assert path.name == "チューブ 1.fcs" and path.read_bytes() == data
    assert got["size"] == len(data)
    assert appdirs.is_dropped(str(path))
    body = _ok(client.post("/api/session/open", json={"paths": [str(path)]}))
    assert body["samples"][-1]["n_events"] == 2_000


def test_same_content_is_kept_once(client):
    data = synth_bytes(1)
    a, b = _drop(client, "a.fcs", data), _drop(client, "a.fcs", data)
    other = _drop(client, "a.fcs", synth_bytes(2))
    assert a["path"] == b["path"] != other["path"]
    kept = [p for p in Path(appdirs.dropped_dir()).rglob("*") if p.is_file()]
    assert sorted(map(str, kept)) == sorted([a["path"], other["path"]])


@pytest.mark.parametrize("name", ["a.exe", ".fcs", "../../x.sh", "fcs"])
def test_other_files_are_refused(client, name):
    r = client.post("/api/session/upload", params={"name": name}, content=b"x")
    assert r.status_code == 400 and r.json()["error"]["code"] == "UNKNOWN_FILE_TYPE"


@pytest.mark.parametrize("name", ["../../out.fcs", "..\\..\\out.fcs", "/etc/out.fcs"])
def test_name_cannot_leave_the_folder(client, name):
    path = _drop(client, name, b"x")["path"]
    assert appdirs.is_dropped(path) and Path(path).name == "out.fcs"


def test_copies_are_not_places_the_user_knows(client, tmp_path):
    path = _drop(client, "a.fcs", synth_bytes(1))["path"]
    _ok(client.post("/api/session/open", json={"paths": [path]}))
    assert fs.recent() == []

    # 自分の場所に保存したものは、これまでどおり覚える
    mine = tmp_path / "mine.facsws"
    _ok(client.post("/api/workspace/save", json={"path": str(mine), "embed_fcs": True}))
    assert _ok(client.get("/api/session/status"))["workspace_path"] == str(mine)

    # それを画面に落として開いたときは、写しに上書きさせない
    copy = _drop(client, "mine.facsws", mine.read_bytes())["path"]
    _ok(client.post("/api/workspace/load", json={"path": copy, "apply": True}))
    st = _ok(client.get("/api/session/status"))
    assert st["workspace_path"] is None and st["n_samples"] >= 1
    assert fs.recent_worksheets() == [str(mine)]
