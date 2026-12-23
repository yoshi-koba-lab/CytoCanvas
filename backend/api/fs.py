"""/api/fs/* — 「場所」を選ぶためのディレクトリ一覧（の補助）。

画面のパス入力（読み込み / 保存 / ワークシート読込）を手打ちからプルダウンに
するためだけの最小 API。**読むだけ**で、作成・削除・移動・書き込みは一切しない。

- ``GET /api/fs/roots``        … 出発点の一覧（最近使った場所 / マウント済み
  ボリューム / ホーム・デスクトップ・書類）
- ``GET /api/fs/list?path=``   … そのディレクトリの中身。サブディレクトリと
  **開ける拡張子のファイル**（.fcs / .lmd / .facsws / .json / .Experiment）だけ。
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
  **プロセスをまたいで残す**（core/appdirs.py の置き場所の ``recent.json``）。
  - 書き出しは一時ファイル＋ ``os.replace`` （途中で落ちても壊れた JSON を
    残さない）。読み書きに失敗しても**例外は出さない**（履歴は捨ててよい）。
  - 置き場所は ``FACS_STATE_DIR`` で差し替えられる（テスト・検証で本番の
    記録を汚さないため）。
  - 開いた・保存したワークシートのパスも同じファイルに残す（``worksheets``）。
  - 読み直したときに**消えている場所も落とさない**。USB が外れているだけの
    ことがあるので、``build_roots`` が ``available=False`` を付けて出す。
"""

from __future__ import annotations

import json
import os
import re
import threading
from typing import Any

from fastapi import APIRouter

from core import appdirs
from . import deps
from .models import Res

router = APIRouter(prefix="/api/fs", tags=["fs"])

#: 画面から開ける拡張子（小文字）。これ以外のファイルは一覧に出さない。
#: ``.fcsws.json`` は ``.json`` で拾える。
OPENABLE_EXTS: tuple[str, ...] = (".fcs", ".lmd", ".facsws", ".json", ".experiment")

#: ``?exts=`` で**明示したときだけ**出せる拡張子。細胞画像の出所（抽出 TIFF の zip・
#: FACSChorus の .cvw）を選ぶ画面用。★既定の一覧（FCS を開く画面）には出さない。
PICKABLE_EXTS: tuple[str, ...] = OPENABLE_EXTS + (".zip", ".cvw")

#: 1回の一覧で返す最大件数。
MAX_ENTRIES = 2000

#: macOS の「中身がまだクラウドにある」印（<sys/stat.h>）。
SF_DATALESS = 0x40000000

#: パスの深さ上限（シンボリックリンクの輪に無限に潜らせない）。
MAX_DEPTH = 40

#: 「最近使った場所」の保持件数。
RECENT_MAX = 10

_recent: list[str] = []
_worksheets: list[str] = []
_recent_lock = threading.Lock()
#: ディスクから読み直したか（初回の recent()/remember() で1度だけ）。
_recent_loaded = False


def _state_path() -> str:
    """「最近使った場所」の保存先。``FACS_STATE_DIR`` があればそちらの下。"""
    return appdirs.state_path("recent.json")


def _load_locked() -> None:
    """初回だけディスクから読む（``_recent_lock`` を持って呼ぶこと）。"""
    global _recent_loaded
    if _recent_loaded:
        return
    _recent_loaded = True
    appdirs.adopt_legacy("recent.json")
    try:
        with open(_state_path(), encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:                       # 無い・壊れている。履歴は捨ててよい
        return
    items = data.get("recent") if isinstance(data, dict) else data
    sheets = data.get("worksheets") if isinstance(data, dict) else None
    for src, dst in ((items, _recent), (sheets, _worksheets)):
        for d in src if isinstance(src, list) else []:
            # ★存在しない場所も落とさない（USB が外れているだけのことがある）。
            if isinstance(d, str) and d and d not in dst:
                dst.append(d)
        del dst[RECENT_MAX:]


def _save_locked() -> None:
    """ディスクへ書き戻す（``_recent_lock`` を持って呼ぶこと）。"""
    try:
        appdirs.write_json_atomic(_state_path(), {
            "recent": list(_recent), "worksheets": list(_worksheets)})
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
        if not d or not os.path.isdir(d) or appdirs.is_dropped(ap):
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


def remember_worksheet(path: str) -> None:
    """開いた・保存したワークシートを積む（フォルダのほうも :func:`remember` で積む）。"""
    remember(path)
    try:
        ap = os.path.abspath(os.path.expanduser(str(path)))
        if appdirs.is_dropped(ap):
            return
        with _recent_lock:
            _load_locked()
            if ap in _worksheets:
                _worksheets.remove(ap)
            _worksheets.insert(0, ap)
            del _worksheets[RECENT_MAX:]
            _save_locked()
    except Exception:                       # pragma: no cover - 記録は捨ててよい
        pass


def recent() -> list[str]:
    """新しい順の「最近使った場所」。"""
    with _recent_lock:
        _load_locked()
        return list(_recent)


def recent_worksheets() -> list[str]:
    """新しい順の「最近使ったワークシート」（パス）。"""
    with _recent_lock:
        _load_locked()
        return list(_worksheets)


def default_save_dir() -> str | None:
    """最初に出す保存先。前に保存した場所、無ければ「書類」。

    ★FCS のあるフォルダは勧めない（測定データの置き場に書き足さない）。
    """
    home = os.path.expanduser("~")
    for d in [*(os.path.dirname(p) for p in recent_worksheets()),
              os.path.join(home, "Documents"), home]:
        if os.path.isdir(d) and os.access(d, os.W_OK):
            return d
    return None


def clear_recent() -> None:
    """全部消す（ディスクからも消える）。テストの後始末にも使う。"""
    global _recent_loaded
    with _recent_lock:
        _recent.clear()
        _worksheets.clear()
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
    online_only: bool = False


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
                 if e in PICKABLE_EXTS)
    return want or OPENABLE_EXTS


def natural_key(name: str) -> tuple[Any, ...]:
    """数字を数として並べる（"Tube_2" が "Tube_10" より先）。"""
    parts = re.split(r"(\d+)", str(name).casefold())
    return tuple((0, int(p), "") if p.isdigit() else (1, 0, p) for p in parts if p)


def is_online_only(st: os.stat_result) -> bool:
    """中身がまだクラウドにだけ在るファイルか（開くときに取り寄せが起きる）。"""
    return bool(getattr(st, "st_flags", 0) & SF_DATALESS)


def _stat_of(path: str) -> dict[str, Any]:
    """壊れたリンクや権限不足でも落とさない stat。"""
    try:
        st = os.stat(path)
    except OSError:
        return {"size": None, "mtime": None, "online_only": False}
    return {"size": int(st.st_size), "mtime": float(st.st_mtime),
            "online_only": is_online_only(st)}


#: /Volumes に見えることがある、macOS 自身が使うボリューム。
SYSTEM_VOLUMES = {"Recovery", "Preboot", "VM", "Update", "com.apple.TimeMachine.localsnapshots"}


def _volumes() -> list[tuple[str, str]]:
    """マウント済みボリューム（/Volumes/* を**実際に列挙**する）。

    ★外れていれば出ない。/Volumes が無い環境でも落ちない。
    """
    out: list[tuple[str, str]] = []
    try:
        with os.scandir("/Volumes") as it:
            for de in it:
                if de.name.startswith(".") or de.name in SYSTEM_VOLUMES:
                    continue
                try:
                    if not de.is_dir():
                        continue
                    if de.is_symlink() and os.path.realpath(de.path) == os.sep:
                        continue            # 起動ディスク。ホームなどから入れる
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
                row = {"name": de.name, "path": de.path, **_stat_of(de.path)}
                if is_dir:
                    dirs.append({**row, "kind": "dir", "size": None})
                else:
                    files.append({**row, "kind": "file"})
    except PermissionError:
        raise deps.ApiError(403, "PERMISSION_DENIED",
                            f"読み取りの権限が無い: {ap}", path=ap)
    except OSError as exc:
        raise deps.bad_request(
            "LIST_FAILED",
            f"一覧を取得できない: {ap}（{type(exc).__name__}: {exc}）", path=ap)

    dirs.sort(key=lambda e: natural_key(e["name"]))
    files.sort(key=lambda e: natural_key(e["name"]))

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
