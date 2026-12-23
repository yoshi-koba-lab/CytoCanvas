"""アプリが自分で覚えておくファイルの置き場所。

置くもの: 最近使った場所（``recent.json``）、自動保存（``autosave/``）、ブラウザの
画面に落とされたファイルの写し（``dropped/``。ブラウザは元の在り処を教えない）。
★それ以外に、ユーザの FCS やワークシートをここに置かない。

- macOS   ``~/Library/Application Support/CytoCanvas``
- Windows ``%APPDATA%\\CytoCanvas``
- その他  ``$XDG_DATA_HOME/cytocanvas``（無ければ ``~/.local/share/cytocanvas``）

環境変数 ``FACS_STATE_DIR`` があればそちらを使う（テストと検証用サーバが
ユーザの記録を上書きしないため）。

以前の置き場所 ``~/.cytocanvas`` にある記録は、新しい場所に無いときだけ
**写す**（元は消さない）。
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from typing import Any

APP_NAME = "CytoCanvas"
LEGACY_DIR = "~/.cytocanvas"
ENV_VAR = "FACS_STATE_DIR"


def state_dir() -> str:
    """置き場所の絶対パス（作りはしない）。"""
    env = os.environ.get(ENV_VAR)
    if env:
        return os.path.abspath(os.path.expanduser(env))
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", APP_NAME)
    if os.name == "nt":
        return os.path.join(os.environ.get("APPDATA") or home, APP_NAME)
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share")
    return os.path.join(base, APP_NAME.lower())


def state_path(*parts: str) -> str:
    return os.path.join(state_dir(), *parts)


def dropped_dir() -> str:
    return state_path("dropped")


def is_dropped(path: str) -> bool:
    """落とされたファイルの写しか（ユーザの知っている場所ではない）。"""
    root = os.path.realpath(dropped_dir())
    return os.path.realpath(path).startswith(root + os.sep)


def adopt_legacy(name: str) -> None:
    """旧い置き場所の ``name`` を、新しい場所に無ければ写す。失敗しても黙って続ける。"""
    if os.environ.get(ENV_VAR):
        return
    src = os.path.join(os.path.expanduser(LEGACY_DIR), name)
    dst = state_path(name)
    try:
        if os.path.isfile(src) and not os.path.exists(dst):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
    except OSError:
        pass


def write_json_atomic(path: str, obj: Any, *, indent: int | None = 1) -> None:
    """一時ファイルに書いてから差し替える（途中で落ちても壊れた JSON を残さない）。

    ★一時ファイルの名前は毎回変える。同じ名前だと、2つのプロセスが同時に
      書いたときに片方の中身がもう片方の名前で確定する。
    """
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(obj, fh, ensure_ascii=False, indent=indent, allow_nan=False)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        tmp = ""
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)
