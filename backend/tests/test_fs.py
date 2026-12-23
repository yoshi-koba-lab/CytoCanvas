"""/api/fs/* — 場所のプルダウン（api/fs.py）。

固定すること:
  - 許可した拡張子以外のファイルは一覧に出さない（隠しファイルも既定で出さない）
  - 親（``..``）に戻れる
  - 存在しない / ディレクトリでない / 権限が無い は **日本語のメッセージ**で
    404 / 400 / 403（例外を素通しして 500 にしない）
  - 最近使った場所は新しい順・最大10件・重複しない
  - /Volumes が無い・外れている環境でも roots が落ちない
"""

from __future__ import annotations

import os
import stat
from pathlib import Path

import pytest

from api import fs


@pytest.fixture(autouse=True)
def _clean_recent(tmp_path_factory, monkeypatch):
    # ★「最近使った場所」はディスクに残るようになったので、テストは必ず
    #   捨てて良い場所へ逃がす（本番の記録を汚さない）。
    monkeypatch.setenv("FACS_STATE_DIR", str(tmp_path_factory.mktemp("state")))
    fs._recent_loaded = False
    fs.clear_recent()
    yield
    fs.clear_recent()
    fs._recent_loaded = False


# ---------------------------------------------------------------------------
# roots
# ---------------------------------------------------------------------------
def test_roots_has_home(api_client):
    r = api_client.get("/api/fs/roots")
    assert r.status_code == 200
    roots = r.json()["roots"]
    kinds = {x["kind"] for x in roots}
    assert "home" in kinds
    home = [x for x in roots if x["kind"] == "home"][0]
    assert home["path"] == os.path.expanduser("~")
    assert home["available"] is True
    # /Volumes が無い環境でも落ちないこと（volume は 0 件でもよい）
    for x in roots:
        assert set(x) >= {"label", "path", "kind", "available"}


def test_roots_lists_recent_newest_first(api_client, tmp_path: Path):
    a = tmp_path / "a"
    b = tmp_path / "b"
    a.mkdir()
    b.mkdir()
    fs.remember(str(a))
    fs.remember(str(b))
    fs.remember(str(a))                      # 積み直しても重複しない
    roots = api_client.get("/api/fs/roots").json()["roots"]
    recent = [x["path"] for x in roots if x["kind"] == "recent"]
    assert recent == [str(a), str(b)]


def test_recent_is_capped_and_takes_the_directory(tmp_path: Path):
    d = tmp_path / "dir"
    d.mkdir()
    f = d / "x.fcs"
    f.write_bytes(b"")
    fs.remember(str(f))                      # ファイルを渡したらその親
    assert fs.recent() == [str(d)]

    fs.clear_recent()
    for i in range(fs.RECENT_MAX + 5):
        p = tmp_path / f"d{i}"
        p.mkdir()
        fs.remember(str(p))
    assert len(fs.recent()) == fs.RECENT_MAX

    # 存在しない場所・空文字は積まない（例外も出さない）
    fs.clear_recent()
    fs.remember(str(tmp_path / "no-such-dir" / "x.fcs"))
    fs.remember("")
    fs.remember(None)
    assert fs.recent() == []


def test_recent_survives_a_restart(tmp_path: Path, monkeypatch):
    """★アプリを立ち上げ直しても「最近使った場所」が残ること。

    以前はメモリだけだったので再起動のたびに空になり、「覚えてくれない」
    状態だった。ここが落ちたらその退行。
    """
    a = tmp_path / "a"
    b = tmp_path / "b"
    a.mkdir()
    b.mkdir()
    fs.remember(str(a))
    fs.remember(str(b))
    assert fs.recent() == [str(b), str(a)]

    # 「プロセスが死んで、立ち上げ直した」= メモリを空にして読み直させる
    fs._recent.clear()
    fs._recent_loaded = False
    assert fs.recent() == [str(b), str(a)]

    # 消えた場所も落とさない（USB が外れているだけかもしれない）
    b.rmdir()
    fs._recent.clear()
    fs._recent_loaded = False
    assert str(b) in fs.recent()


def test_recent_state_file_is_not_corrupted_by_garbage(tmp_path: Path):
    """壊れた JSON を置かれても落ちない（空として扱う）。"""
    state = Path(os.environ["FACS_STATE_DIR"]) / "recent.json"
    state.parent.mkdir(parents=True, exist_ok=True)
    state.write_text("{ これは JSON ではない", encoding="utf-8")
    fs._recent.clear()
    fs._recent_loaded = False
    assert fs.recent() == []
    d = tmp_path / "d"
    d.mkdir()
    fs.remember(str(d))                      # 書き直せること
    assert fs.recent() == [str(d)]


def test_missing_volume_is_reported_as_unavailable(api_client, tmp_path: Path):
    """USB が外れた場合。最近使った場所には残るが available=False で出る。"""
    gone = tmp_path / "usb"
    gone.mkdir()
    fs.remember(str(gone))
    gone.rmdir()
    roots = api_client.get("/api/fs/roots").json()["roots"]
    row = [x for x in roots if x["path"] == str(gone)]
    assert row and row[0]["available"] is False


# ---------------------------------------------------------------------------
# list
# ---------------------------------------------------------------------------
def _mk_tree(tmp_path: Path) -> Path:
    d = tmp_path / "data"
    d.mkdir()
    (d / "sub").mkdir()
    (d / "Synth_001.fcs").write_bytes(b"x" * 10)
    (d / "ws.facsws").write_bytes(b"y")
    (d / "ws.fcsws.json").write_text("{}")
    (d / "memo.txt").write_text("出さない")
    (d / "note.csv").write_text("出さない")
    (d / ".hidden.fcs").write_bytes(b"z")
    (d / ".hiddendir").mkdir()
    return d


def test_list_shows_only_openable(api_client, tmp_path: Path):
    d = _mk_tree(tmp_path)
    body = api_client.get("/api/fs/list", params={"path": str(d)}).json()
    names = [e["name"] for e in body["entries"]]
    assert names[0] == ".."                       # ★親に戻れる
    assert body["parent"] == str(tmp_path)
    assert "sub" in names
    assert "Synth_001.fcs" in names
    assert "ws.facsws" in names
    assert "ws.fcsws.json" in names
    assert "memo.txt" not in names                # 許可外は出さない
    assert "note.csv" not in names
    assert ".hidden.fcs" not in names             # 隠しは既定で出さない
    assert ".hiddendir" not in names
    # ディレクトリが先、それぞれ名前順
    kinds = [e["kind"] for e in body["entries"]]
    assert kinds[:3] == ["parent", "dir", "file"] or kinds[:2] == ["parent", "dir"]
    f = [e for e in body["entries"] if e["name"] == "Synth_001.fcs"][0]
    assert f["size"] == 10 and f["mtime"] > 0


def test_list_exts_filter(api_client, tmp_path: Path):
    d = _mk_tree(tmp_path)
    body = api_client.get("/api/fs/list",
                          params={"path": str(d), "exts": ".fcs"}).json()
    names = [e["name"] for e in body["entries"] if e["kind"] == "file"]
    assert names == ["Synth_001.fcs"]
    # 許可リスト外を頼まれても、勝手に広げない（全部に戻る）
    body2 = api_client.get("/api/fs/list",
                           params={"path": str(d), "exts": ".txt"}).json()
    names2 = [e["name"] for e in body2["entries"] if e["kind"] == "file"]
    assert "memo.txt" not in names2


def test_image_sources_are_listed_only_when_asked(api_client, tmp_path: Path):
    """細胞画像の出所（.zip / .cvw）は exts で頼んだときだけ出す（FCS を開く画面には出さない）。"""
    for name in ("Tube A.cvw", "Tube A_images_1.zip", "Tube A.fcs"):
        (tmp_path / name).write_bytes(b"x")

    def files(params: dict) -> list[str]:
        body = api_client.get("/api/fs/list", params=params).json()
        return sorted(e["name"] for e in body["entries"] if e["kind"] == "file")

    assert files({"path": str(tmp_path)}) == ["Tube A.fcs"]
    assert files({"path": str(tmp_path), "exts": ".zip,.cvw"}) == ["Tube A.cvw", "Tube A_images_1.zip"]


@pytest.mark.parametrize("n_files, want_truncated, want_entries",
                         [(4, False, 4), (5, False, 5), (6, True, 5)])
def test_truncated_only_when_entries_were_actually_dropped(
        api_client, tmp_path: Path, monkeypatch, n_files, want_truncated,
        want_entries):
    """★ちょうど上限ぴったりのフォルダで truncated を立てない（1件も落ちていない）。

    実際の上限は 2000 件。ここは境界だけ見たいので小さくして回す。
    """
    monkeypatch.setattr(fs, "MAX_ENTRIES", 5)
    d = tmp_path / "many"
    d.mkdir()
    for i in range(n_files):
        (d / f"f{i:03d}.fcs").write_bytes(b"x")

    body = api_client.get("/api/fs/list", params={"path": str(d)}).json()
    files = [e for e in body["entries"] if e["kind"] == "file"]
    assert len(files) == want_entries
    assert body["truncated"] is want_truncated, body


def test_list_expands_tilde(api_client):
    body = api_client.get("/api/fs/list", params={"path": "~"}).json()
    assert body["path"] == os.path.expanduser("~")


def test_list_root_has_no_parent(api_client):
    body = api_client.get("/api/fs/list", params={"path": "/"}).json()
    assert body["parent"] is None
    assert all(e["kind"] != "parent" for e in body["entries"])


# ---------------------------------------------------------------------------
# エラー（★日本語で返る・500 にしない）
# ---------------------------------------------------------------------------
def test_missing_path_is_404_in_japanese(api_client, tmp_path: Path):
    r = api_client.get("/api/fs/list", params={"path": str(tmp_path / "無い")})
    assert r.status_code == 404
    err = r.json()["error"]
    assert err["code"] == "PATH_NOT_FOUND"
    assert "見つからない" in err["message"]
    assert "USB" in err["message"]


def test_file_path_is_400_in_japanese(api_client, tmp_path: Path):
    f = tmp_path / "a.fcs"
    f.write_bytes(b"x")
    r = api_client.get("/api/fs/list", params={"path": str(f)})
    assert r.status_code == 400
    err = r.json()["error"]
    assert err["code"] == "NOT_A_DIRECTORY"
    assert "ディレクトリではない" in err["message"]


def test_empty_path_is_400_in_japanese(api_client):
    r = api_client.get("/api/fs/list", params={"path": "  "})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "PATH_REQUIRED"


@pytest.mark.skipif(os.geteuid() == 0, reason="root では権限エラーにならない")
def test_permission_denied_is_403_in_japanese(api_client, tmp_path: Path):
    d = tmp_path / "secret"
    d.mkdir()
    os.chmod(d, 0o000)
    try:
        r = api_client.get("/api/fs/list", params={"path": str(d)})
        assert r.status_code == 403
        err = r.json()["error"]
        assert err["code"] == "PERMISSION_DENIED"
        assert "権限" in err["message"]
    finally:
        os.chmod(d, stat.S_IRWXU)


def test_too_deep_path_is_rejected(api_client):
    deep = "/" + "/".join(f"d{i}" for i in range(fs.MAX_DEPTH + 5))
    r = api_client.get("/api/fs/list", params={"path": deep})
    assert r.status_code == 400
    err = r.json()["error"]
    assert err["code"] == "PATH_TOO_DEEP"
    assert "シンボリックリンク" in err["message"]


def test_symlink_loop_does_not_hang(api_client, tmp_path: Path):
    """自分自身を指すリンクがあっても、一覧は1階層で終わる。"""
    d = tmp_path / "loopdir"
    d.mkdir()
    (d / "self").symlink_to(d, target_is_directory=True)
    (d / "a.fcs").write_bytes(b"x")
    body = api_client.get("/api/fs/list", params={"path": str(d)}).json()
    names = sorted(e["name"] for e in body["entries"] if e["kind"] != "parent")
    assert names == ["a.fcs", "self"]
    # 潜っても深さ上限で必ず止まる
    r = api_client.get("/api/fs/list", params={"path": str(d / "self" / "self")})
    assert r.status_code in (200, 400, 404)


def test_numbers_in_names_are_ordered_as_numbers(api_client, tmp_path: Path):
    for n in (10, 2, 1):
        (tmp_path / f"Tube_{n}.fcs").write_bytes(b"x")
        (tmp_path / f"Day {n}").mkdir()
    body = api_client.get("/api/fs/list", params={"path": str(tmp_path)}).json()
    assert [e["name"] for e in body["entries"]] == [
        "..", "Day 1", "Day 2", "Day 10", "Tube_1.fcs", "Tube_2.fcs", "Tube_10.fcs"]
    # 数字だけの名前・数字の無い名前・大文字小文字が混ざっても比べられる
    names = ["b", "10", "A2", "a10", "2", "", "a"]
    assert sorted(names, key=fs.natural_key) == ["", "2", "10", "a", "A2", "a10", "b"]


def test_files_that_are_only_in_the_cloud_are_marked(api_client, tmp_path: Path, monkeypatch):
    """クラウドにだけ在るファイルは、開くまで待たされる。一覧で分かるようにする。"""
    (tmp_path / "near.fcs").write_bytes(b"x")
    (tmp_path / "away.fcs").write_bytes(b"xyz")
    away = os.stat(tmp_path / "away.fcs").st_ino
    monkeypatch.setattr(fs, "is_online_only", lambda st: st.st_ino == away)
    body = api_client.get("/api/fs/list", params={"path": str(tmp_path)}).json()
    got = {e["name"]: (e["online_only"], e["size"]) for e in body["entries"] if e["kind"] == "file"}
    assert got == {"near.fcs": (False, 1), "away.fcs": (True, 3)}


def test_the_cloud_mark_is_the_macos_flag():
    class St:
        st_flags = 0x40000000 | 0x20
    assert fs.is_online_only(St()) is True
    St.st_flags = 0x20
    assert fs.is_online_only(St()) is False
    assert fs.is_online_only(object()) is False          # この印が無い OS


def test_the_first_place_to_save_is_not_next_to_the_raw_data(api_client, tmp_path: Path, monkeypatch):
    home = tmp_path / "home"
    (home / "Documents").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    data = tmp_path / "usb"
    data.mkdir()
    fs.remember(str(data))                                # FCS を開いた場所
    assert fs.default_save_dir() == str(home / "Documents")
    out = tmp_path / "解析"
    out.mkdir()
    fs.remember_worksheet(str(out / "a.facsws"))          # 前に保存した場所
    assert fs.default_save_dir() == str(out)
    assert api_client.get("/api/session/start").json()["save_dir"] == str(out)
    out.rmdir()
    assert fs.default_save_dir() == str(home / "Documents")
    (home / "Documents").rmdir()
    assert fs.default_save_dir() == str(home)
