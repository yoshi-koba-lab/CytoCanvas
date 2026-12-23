"""自動保存のファイル（1セッション = 1つの JSON）。

中身はワークシート文書（core/workspace.py の形）と、一覧に出すための見出し。
★イベントの数値は入れない。FCS は元の場所（または開いた ``.facsws`` の中）を
  指すだけなので、数十KBで済む。
★ユーザが保存したワークシートは**絶対に書き換えない**。ここが書くのは
  ``core.appdirs.state_dir()/autosave/`` の下だけ。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import time
from typing import Any

from . import appdirs

FORMAT = "cytocanvas-autosave"
FORMAT_VERSION = 1

#: 残す本数。古いものから消す。
KEEP = 20

_ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$")

#: 「内容が変わった」に数えない ui のキー。``view`` は見ている場所（選んでいる
#: サンプル・タイル・画面・単一プロットの軸）で、保存と復元はするが、
#: サンプルを選び直しただけで「未保存」にはしない。
VOLATILE_UI = ("view",)


def autosave_dir() -> str:
    return appdirs.state_path("autosave")


def new_id() -> str:
    return time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(3)


def valid_id(aid: str) -> bool:
    return bool(_ID_RE.match(str(aid or "")))


def path_of(aid: str) -> str:
    """★id は必ず形を確かめてからパスにする（``../`` を通さない）。"""
    if not valid_id(aid):
        raise ValueError(f"自動保存の id が不正: {aid!r}")
    return os.path.join(autosave_dir(), aid + ".json")


def content_digest(doc: dict[str, Any]) -> str:
    """「保存が要る変更があったか」を比べるための要約。

    日時・名前・見ている位置は除く。
    """
    d = {k: v for k, v in doc.items() if k not in ("created", "modified", "name")}
    ui = d.get("ui")
    if isinstance(ui, dict):
        d["ui"] = {k: v for k, v in ui.items() if k not in VOLATILE_UI}
    text = json.dumps(d, sort_keys=True, ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def full_digest(doc: dict[str, Any]) -> str:
    """見ている位置まで含めた要約（ファイルを書き直すかの判定用）。"""
    d = {k: v for k, v in doc.items() if k not in ("created", "modified")}
    text = json.dumps(d, sort_keys=True, ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def summarize(doc: dict[str, Any]) -> dict[str, Any]:
    """一覧に出す見出し（本体を読まなくても選べるように）。"""
    samples = [s for s in (doc.get("samples") or []) if isinstance(s, dict)]
    folders: list[str] = []
    for s in samples:
        p = s.get("path")
        d = os.path.dirname(p) if isinstance(p, str) else ""
        if d and d not in folders and not appdirs.is_dropped(d):
            folders.append(d)
    tiles = 0
    for layout in doc.get("layouts") or []:
        if isinstance(layout, dict):
            tiles += len(layout.get("tiles") or layout.get("plots") or [])
    return {
        "name": doc.get("name") or "",
        "n_samples": len(samples),
        "n_gates": len(doc.get("gates") or []),
        "n_tiles": tiles,
        "compensated": (doc.get("compensation") or {}).get("matrix") is not None,
        "folders": folders[:5],
        "samples": [str(s.get("tube_name") or os.path.basename(str(s.get("path") or ""))
                        or s.get("id")) for s in samples[:6]],
    }


def write(aid: str, doc: dict[str, Any], *, workspace_path: str | None,
          unsaved: bool, workspace_embed: bool | None = None,
          sources: dict[str, dict[str, Any]] | None = None,
          keep: int = KEEP) -> str:
    """1本書く。``sources`` は「元が無いときの読み先」（``.facsws`` と member 名）、
    ``workspace_embed`` は、そのワークシートに FCS の中身も入れてあるか。"""
    path = path_of(aid)
    appdirs.write_json_atomic(path, {
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "id": aid,
        "saved_at": time.time(),
        "workspace_path": workspace_path,
        "workspace_embed": workspace_embed,
        "unsaved": bool(unsaved),
        "summary": summarize(doc),
        "sources": sources or {},
        "doc": doc,
    })
    prune(keep, protect=aid)
    return path


def read(aid: str) -> dict[str, Any]:
    with open(path_of(aid), encoding="utf-8") as fh:
        rec = json.load(fh)
    if not isinstance(rec, dict) or rec.get("format") != FORMAT \
            or not isinstance(rec.get("doc"), dict):
        raise ValueError("自動保存のファイルの形が違う")
    return rec


def _files() -> list[tuple[float, str]]:
    out: list[tuple[float, str]] = []
    try:
        with os.scandir(autosave_dir()) as it:
            for de in it:
                aid, ext = os.path.splitext(de.name)
                if ext == ".json" and valid_id(aid):
                    try:
                        out.append((de.stat().st_mtime, aid))
                    except OSError:
                        continue
    except OSError:
        return []
    out.sort(reverse=True)
    return out


def listing(limit: int = KEEP) -> list[dict[str, Any]]:
    """新しい順の見出し。壊れているものは飛ばす。"""
    out: list[dict[str, Any]] = []
    for _mtime, aid in _files()[: max(0, int(limit))]:
        try:
            rec = read(aid)
        except (OSError, ValueError):
            continue
        out.append({"id": aid, "saved_at": rec.get("saved_at"),
                    "workspace_path": rec.get("workspace_path"),
                    "unsaved": bool(rec.get("unsaved")),
                    **(rec.get("summary") or {})})
    return out


def prune(keep: int = KEEP, protect: str | None = None) -> int:
    n = 0
    for _mtime, aid in _files()[max(1, int(keep)):]:
        if aid == protect:
            continue
        try:
            os.unlink(path_of(aid))
            n += 1
        except OSError:
            pass
    return n


def delete(aid: str) -> bool:
    try:
        os.unlink(path_of(aid))
        return True
    except FileNotFoundError:
        return False
