"""/api/fs/* — 「場所」を選ぶためのディレクトリ一覧（§5 の補助）。

画面のパス入力（読み込み / 保存 / ワークシート読込）を手打ちからプルダウンに
するためだけの最小 API。**読むだけ**で、作成・削除・移動・書き込みは一切しない。

- ``GET /api/fs/roots``        … 出発点の一覧（最近使った場所 / マウント済み
  ボリューム / ホーム・デスクトップ・書類）
- ``GET /api/fs/list?path=``   … そのディレクトリの中身。サブディレクトリと
  **開ける拡張子のファイル**（.fcs / .facsws / .json / .Experiment）だけ。
  先頭に親ディレクトリ（``..``）を入れる。

★安全策
  - localhost 専用なのは既存どおり（api/main.py の CORS 設定）。
  - 存在しない / ディレクトリでない / 権限が無いパスは**例外を素通しせず**、
    日本語のメッセージで 404 / 400 / 403 を返す（api/main.py の形に乗る）。
  - 隠しファイル（``.`` 始まり）は既定で出さない。
  - シンボリックリンクの輪で無限に潜らないよう、深さに上限を置く。1回の応答は
    ``MAX_ENTRIES`` 件で打ち切る（巨大フォルダで画面を潰さない）。

★「最近使った場所」は最大10件。読み込み・保存が成功したときに ``remember()``
  を呼ぶ（session.py / workspace.py）。
  **プロセスをまたいで残す**（``~/.cytocanvas/recent.json``）。以前はメモリ
  だけだったので、アプリを再起動するたびに空になり「覚えてくれない」状態だった。
  - 書き出しは一時ファイル＋ ``os.replace`` （途中で落ちても壊れた JSON を
    残さない）。読み書きに失敗しても**例外は出さない**（履歴は捨ててよい）。
  - 置き場所は ``FACS_STATE_DIR`` で差し替えられる（テスト・検証で本番の
    ``~/.cytocanvas`` を汚さないため）。
  - 読み直したときに**消えている場所も落とさない**。USB が外れているだけの
    ことがあるので、``build_roots`` が ``available=False`` を付けて出す。
"""

from __future__ import annotations

import json
import os
import threading
from typing import Any

from fastapi import APIRouter

from . import deps
from .models import Res

router = APIRouter(prefix="/api/fs", tags=["fs"])

#: 画面から開ける拡張子（小文字）。これ以外のファイルは一覧に出さない。
#: ``.fcsws.json`` は ``.json`` で拾える。
OPENABLE_EXTS: tuple[str, ...] = (".fcs", ".facsws", ".json", ".experiment")

#: 1回の一覧で返す最大件数。
MAX_ENTRIES = 2000

#: パスの深さ上限（シンボリックリンクの輪に無限に潜らせない）。
MAX_DEPTH = 40

#: 「最近使った場所」の保持件数。
RECENT_MAX = 10

_recent: list[str] = []
_recent_lock = threading.Lock()
#: ディスクから読み直したか（初回の recent()/remember() で1度だけ）。
_recent_loaded = False


def _state_path() -> str:
    """「最近使った場所」の保存先。``FACS_STATE_DIR`` があればそちらの下。"""
    base = os.environ.get("FACS_STATE_DIR") or os.path.join(
        os.path.expanduser("~"), ".cytocanvas")
    return os.path.join(base, "recent.json")


def _load_locked() -> None:
    """初回だけディスクから読む（``_recent_lock`` を持って呼ぶこと）。"""
    global _recent_loaded
    if _recent_loaded:
        return
    _recent_loaded = True
    try:
        with open(_state_path(), encoding="utf-8") as fh:
            data = json.load(fh)
        items = data.get("recent") if isinstance(data, dict) else data
        if not isinstance(items, list):
            return
        for d in items:
            # ★存在しない場所も落とさない（USB が外れているだけのことがある）。
            if isinstance(d, str) and d and d not in _recent:
                _recent.append(d)
        del _recent[RECENT_MAX:]
    except Exception:                       # pragma: no cover - 履歴は捨ててよい
        pass


def _save_locked() -> None:
    """ディスクへ書き戻す（``_recent_lock`` を持って呼ぶこと）。"""
    try:
        path = _state_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"recent": list(_recent)}, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, path)               # 途中で落ちても壊れた JSON を残さない
    except Exception:                       # pragma: no cover - 履歴は捨ててよい
        pass


# ---------------------------------------------------------------------------
# 最近使った場所（ディスクに残す。アプリを再起動しても覚えている）
# ---------------------------------------------------------------------------
def remember(path: str | None) -> None:
    """読み込み・保存が成功した場所（のディレクトリ）を積む。

    ★ここで例外を出さない。記録に失敗しても読み込み・保存自体は成功している。
    """
    try:
        if not path:
            return
        ap = os.path.abspath(os.path.expanduser(str(path)))
        d = ap if os.path.isdir(ap) else os.path.dirname(ap)
        if not d or not os.path.isdir(d):
            return
        with _recent_lock:
            _load_locked()
            if d in _recent:
                _recent.remove(d)
            _recent.insert(0, d)
            del _recent[RECENT_MAX:]
            _save_locked()
    except Exception:                       # pragma: no cover - 記録は捨ててよい
        pass


def recent() -> list[str]:
    """新しい順の「最近使った場所」。"""
    with _recent_lock:
        _load_locked()
        return list(_recent)


def clear_recent() -> None:
    """全部消す（ディスクからも消える）。テストの後始末にも使う。"""
    global _recent_loaded
    with _recent_lock:
        _recent.clear()
        # ★消した直後にディスクの分を読み直さない（消えたことにならない）。
        _recent_loaded = True
        _save_locked()


# ---------------------------------------------------------------------------
# 応答モデル
# ---------------------------------------------------------------------------
class FsRoot(Res):
    """出発点1件。``available`` が False なら USB などが外れている。"""

    label: str
    path: str
    kind: str                 # recent | volume | home | desktop | documents
    available: bool


class FsRootsResponse(Res):
    roots: list[FsRoot]


class FsEntry(Res):
    """一覧の1行。``kind`` は parent | dir | file。"""

    name: str
    path: str
    kind: str
    size: int | None = None
    mtime: float | None = None


class FsListResponse(Res):
    path: str
    parent: str | None = None
    entries: list[FsEntry]
    truncated: bool = False


# ---------------------------------------------------------------------------
# 補助
# ---------------------------------------------------------------------------
def _depth(p: str) -> int:
    return len([x for x in p.split(os.sep) if x])


def _resolve(path: str) -> str:
    """入力を絶対パスにする（``~`` を展開し ``..`` を畳む）。"""
    p = str(path or "").strip()
    if not p:
        raise deps.bad_request("PATH_REQUIRED", "場所（path）が空。選び直すこと。")
    ap = os.path.abspath(os.path.expanduser(p))
    if _depth(ap) > MAX_DEPTH:
        raise deps.bad_request(
            "PATH_TOO_DEEP",
            f"パスが深すぎる（{MAX_DEPTH} 階層まで）。"
            "シンボリックリンクの輪に入っていないか確認すること。",
            path=ap)
    return ap


def _wanted_exts(exts: str | None) -> tuple[str, ...]:
    """``?exts=.fcs,.facsws`` を許可リストと突き合わせる。

    未知の拡張子は黙って落とす（許可リストの外は絶対に出さない）。指定が無い /
    全部落ちたときは許可リスト全部。
    """
    if not exts:
        return OPENABLE_EXTS
    want = tuple(e for e in (x.strip().lower() for x in exts.split(","))
                 if e in OPENABLE_EXTS)
    return want or OPENABLE_EXTS


def _stat_of(path: str) -> tuple[int | None, float | None]:
    """壊れたリンクや権限不足でも落とさない stat。"""
    try:
        st = os.stat(path)
        return int(st.st_size), float(st.st_mtime)
    except OSError:
        return None, None


def _volumes() -> list[tuple[str, str]]:
    """マウント済みボリューム（/Volumes/* を**実際に列挙**する）。

    ★外れていれば出ない。/Volumes が無い環境でも落ちない。
    """
    out: list[tuple[str, str]] = []
    try:
        with os.scandir("/Volumes") as it:
            for de in it:
                if de.name.startswith("."):
                    continue
                try:
                    if not de.is_dir():
                        continue
                except OSError:             # 応答しないネットワークボリューム等
                    continue
                out.append((de.name, de.path))
    except OSError:
        return []
    out.sort(key=lambda t: t[0].lower())
    return out


def build_roots() -> list[dict[str, Any]]:
    """出発点の一覧を作る。"""
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()

    def add(label: str, path: str, kind: str) -> None:
        if not path:
            return
        ap = os.path.abspath(os.path.expanduser(path))
        key = (kind, ap)
        if key in seen:
            return
        seen.add(key)
        out.append({"label": label or ap, "path": ap, "kind": kind,
                    "available": os.path.isdir(ap)})

    for d in recent():
        add(os.path.basename(d.rstrip(os.sep)) or d, d, "recent")
    for name, path in _volumes():
        add(name, path, "volume")
    home = os.path.expanduser("~")
    add("ホーム", home, "home")
    add("デスクトップ", os.path.join(home, "Desktop"), "desktop")
    add("書類", os.path.join(home, "Documents"), "documents")
    return out


# ---------------------------------------------------------------------------
# エンドポイント
# ---------------------------------------------------------------------------
@router.get("/roots", response_model=FsRootsResponse)
def roots() -> Any:
    """出発点の一覧（最近使った場所 / ボリューム / ホーム・デスクトップ・書類）。"""
    return deps.jsonable({"roots": build_roots()})


@router.get("/list", response_model=FsListResponse)
def list_dir(path: str, show_hidden: bool = False,
             exts: str | None = None) -> Any:
    """``path`` の中身を返す（サブディレクトリと開ける拡張子のファイルだけ）。"""
    ap = _resolve(path)
    if not os.path.exists(ap):
        raise deps.not_found(
            "PATH_NOT_FOUND",
            f"場所が見つからない: {ap}"
            "（USB メモリなどが外れていないか確認すること）", path=ap)
    if not os.path.isdir(ap):
        raise deps.bad_request("NOT_A_DIRECTORY",
                               f"ディレクトリではない: {ap}", path=ap)

    want = _wanted_exts(exts)
    dirs: list[dict[str, Any]] = []
    files: list[dict[str, Any]] = []
    truncated = False
    try:
        with os.scandir(ap) as it:
            for de in it:
                if not show_hidden and de.name.startswith("."):
                    continue
                try:
                    is_dir = de.is_dir()
                except OSError:             # 壊れたリンク・応答しないマウント
                    continue
                if not is_dir and not de.name.lower().endswith(want):
                    continue
                # ★上限判定は「一覧に載せる1件」だと分かってから、載せる**前**に置く。
                #   載せた後に判定すると、ちょうど MAX_ENTRIES 件のディレクトリで
                #   1件も落としていないのに truncated=True になる。
                if len(dirs) + len(files) >= MAX_ENTRIES:
                    truncated = True
                    break
                if is_dir:
                    _size, mtime = _stat_of(de.path)
                    dirs.append({"name": de.name, "path": de.path,
                                 "kind": "dir", "size": None, "mtime": mtime})
                else:
                    size, mtime = _stat_of(de.path)
                    files.append({"name": de.name, "path": de.path,
                                  "kind": "file", "size": size,
                                  "mtime": mtime})
    except PermissionError:
        raise deps.ApiError(403, "PERMISSION_DENIED",
                            f"読み取りの権限が無い: {ap}", path=ap)
    except OSError as exc:
        raise deps.bad_request(
            "LIST_FAILED",
            f"一覧を取得できない: {ap}（{type(exc).__name__}: {exc}）", path=ap)

    dirs.sort(key=lambda e: str(e["name"]).lower())
    files.sort(key=lambda e: str(e["name"]).lower())

    parent = os.path.dirname(ap)
    if parent == ap:                        # ルート（"/"）には親が無い
        parent = None
    entries: list[dict[str, Any]] = []
    if parent:
        entries.append({"name": "..", "path": parent, "kind": "parent",
                        "size": None, "mtime": None})
    entries.extend(dirs)
    entries.extend(files)

    return deps.jsonable({"path": ap, "parent": parent, "entries": entries,
                          "truncated": truncated})
