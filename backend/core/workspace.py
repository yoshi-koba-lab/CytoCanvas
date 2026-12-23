"""ワークスペース保存形式。

単一 JSON ファイル ``*.fcsws.json``。**人間が読めて git 差分が取れること**を最優先し、
イベントデータは絶対に入れない（パス + sha256 の参照のみ）。

設計上の要点
------------------
- ゲート頂点は **analysis space**（補正済み・表示変換前のリニアチャネル値）。
  表示変換を変えてもゲートは動かない。補正を変えると動くので ``comp_key`` を記録する。
- ``compensation.orientation`` と ``compensation.notes`` は必須級。
  なぜ同梱 ``$SPILLOVER`` を捨てたかは必ず忘れる。
- ``duplicate_of`` / ``data_md5`` を最初から持つ（Tube_001 二重エクスポート問題）。
- チャネルのターゲット名（マーカー名）は2段。``channels[].marker`` がセッション
  全体の既定、``samples[].channel_markers`` がサンプル別の上書き。
  ★同じ PerCP-Cy5.5 が CD45 のチューブと CD11b のチューブで違うので上書きが要る。
  色素名（``channels[].name`` = ``$PnN``）は不変。
- BD の操作ログ方式は真似しない。宣言的な最終状態のみを保存する。

前方互換
--------
- ``version`` を持ち、:func:`migrate` で最新に移行する（v1 では恒等）。
- **知らないキーは落とさない**。将来のバージョンで足されたキーを持つ文書を
  古い実装が読んで保存し直しても情報が失われないようにするため、
  検査（core/wscheck.py）は未知キーをエラーにしない（``lint`` が知らせるだけ）。
- ``version`` が :data:`WORKSPACE_VERSION` より大きい文書は
  :func:`migrate` が ``ValueError`` を投げる（黙って壊すよりよい）。
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import tempfile
from typing import Any

WORKSPACE_VERSION = 1

# git 差分を読みやすくするためのキー順。ここに無いキーは末尾でアルファベット順。
_KEY_ORDER: tuple[str, ...] = (
    # top level
    "version", "created", "modified", "name",
    "samples", "groups", "channels", "compensation", "gates", "layouts", "ui", "derived",
    # sample
    "id", "path", "dataset", "sha256", "data_md5", "fcs_guid", "tube_name", "role",
    "primary_channel", "n_events", "duplicate_of", "include_in_analysis",
    "channel_markers",
    # channel
    "marker", "display", "range",
    # display spec
    "type", "T", "W", "M", "A", "cofactor",
    # compensation
    "source", "matrix", "orientation", "provenance", "undecided", "roles", "controls", "unstained",
    "estimate_params", "qc", "notes",
    # gate
    "parent", "vertices", "xmin", "xmax", "ymin", "ymax",
    "cx", "cy", "rx", "ry", "angle", "lo", "hi", "xsplit", "ysplit", "open", "holes",
    "op", "operands", "events", "space", "comp_key", "applies_to", "only_group", "variants", "color",
    "imported_from",
    # layout / plot
    "cols", "plots", "tiles", "kind", "sample_id", "gate_id", "x", "y",
    "title", "overlay_gate_ids", "population", "depth",
    "layers", "hist_scale", "hist_stack", "color_channel", "pool", "columns", "column_scale", "fit", "at", "like",
    "bins", "sigma", "colormap", "show_outliers", "rect",
    # ui
    "active_layout", "stats_channels",
)
_KEY_RANK = {k: i for i, k in enumerate(_KEY_ORDER)}


# --------------------------------------------------------------------------
# 生成
# --------------------------------------------------------------------------
def now() -> str:
    return _dt.datetime.now().astimezone().replace(microsecond=0).isoformat()


def new_document(name: str = "untitled") -> dict[str, Any]:
    """空のワークスペース文書を作る。"""
    ts = now()
    return {
        "version": WORKSPACE_VERSION,
        "created": ts,
        "modified": ts,
        "name": name,
        "samples": [],
        "channels": [],
        "compensation": None,
        "gates": [],
        "layouts": [],
        "ui": {},
    }


def touch(doc: dict[str, Any]) -> dict[str, Any]:
    """``modified`` を現在時刻に更新した**新しい** dict を返す（引数は変更しない）。

    :func:`save` は文書を一切書き換えない（保存→読込の完全復元を壊さないため）ので、
    タイムスタンプを進めたい呼び出し側がここを通す。
    """
    out = dict(doc)
    out["modified"] = now()
    return out


def channel_markers(doc: dict[str, Any]
                    ) -> tuple[dict[str, str], dict[str, dict[str, str]]]:
    """文書からターゲット名（マーカー名）を取り出す。

    Returns
    -------
    ``(global, per_sample)``
        ``global``     … ``channels[].marker``（セッション全体の既定）
        ``per_sample`` … ``samples[].channel_markers``（サンプル別の上書き）

    ★どちらのキーも無い古い文書では空の dict を返す（後方互換）。
    """
    g: dict[str, str] = {}
    for c in doc.get("channels") or []:
        if not isinstance(c, dict):
            continue
        name, marker = c.get("name"), c.get("marker")
        if isinstance(name, str) and name and isinstance(marker, str) and marker.strip():
            g[name] = marker.strip()
    per: dict[str, dict[str, str]] = {}
    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid, cm = s.get("id"), s.get("channel_markers")
        if not isinstance(sid, str) or not sid or not isinstance(cm, dict):
            continue
        clean = {k: v.strip() for k, v in cm.items()
                 if isinstance(k, str) and k and isinstance(v, str) and v.strip()}
        if clean:
            per[sid] = clean
    return g, per


def layout_tiles(layout: dict[str, Any]) -> list[dict[str, Any]]:
    """新形式 ``tiles`` と旧形式 ``plots`` のどちらでも1枚ずつ取り出す。"""
    if not isinstance(layout, dict):
        return []
    for key in ("tiles", "plots"):
        v = layout.get(key)
        if isinstance(v, list):
            return [t for t in v if isinstance(t, dict)]
    return []


def new_layout(name: str = "ワークシート", cols: int = 3,
               tiles: list[dict[str, Any]] | None = None,
               layout_id: str = "L1") -> dict[str, Any]:
    """新形式のレイアウトを1つ作る。"""
    return {"id": layout_id, "name": name, "cols": int(cols),
            "tiles": [dict(t) for t in (tiles or [])]}


# --------------------------------------------------------------------------
# 移行
# --------------------------------------------------------------------------
def migrate(doc: dict[str, Any]) -> dict[str, Any]:
    """``version < WORKSPACE_VERSION`` を最新に移行する。v1 では恒等。

    ``version`` が無い文書は v1 とみなして補う。
    ``version`` がこの実装より新しい場合は ``ValueError``。
    """
    if not isinstance(doc, dict):
        raise ValueError(f"ワークスペース文書がオブジェクトでない: {type(doc).__name__}")
    out = dict(doc)
    ver = out.get("version")
    if ver is None:
        out["version"] = WORKSPACE_VERSION
        return out
    if not isinstance(ver, int) or isinstance(ver, bool):
        raise ValueError(f"version が整数でない: {ver!r}")
    if ver > WORKSPACE_VERSION:
        raise ValueError(
            f"ワークスペースのバージョン {ver} はこの実装 "
            f"({WORKSPACE_VERSION}) より新しい。読み込みを中止した")
    # v1 -> v1 は恒等。将来のステップはここに追加する。
    return out


# --------------------------------------------------------------------------
# 保存 / 読込
# --------------------------------------------------------------------------
def _ordered(obj: Any) -> Any:
    """dict のキー順を安定化する（既知キーは既定順、残りはアルファベット順）。

    JSON オブジェクトのキー順は意味を持たないので、これで ``==`` は変わらない。
    git 差分を読めるようにするためだけの整形。
    """
    if isinstance(obj, dict):
        keys = sorted(obj.keys(),
                      key=lambda k: (_KEY_RANK.get(k, len(_KEY_ORDER)), str(k)))
        return {k: _ordered(obj[k]) for k in keys}
    if isinstance(obj, (list, tuple)):
        return [_ordered(v) for v in obj]
    return obj


def dumps(doc: dict[str, Any]) -> str:
    """ワークスペース文書を正規化した JSON 文字列にする（末尾改行つき）。"""
    return json.dumps(_ordered(doc), indent=2, ensure_ascii=False,
                      allow_nan=False, sort_keys=False) + "\n"


def loads(text: str) -> dict[str, Any]:
    """JSON 文字列からワークスペース文書を読む（:func:`migrate` 済み）。"""
    doc = json.loads(text)
    return migrate(doc)


def save(doc: dict[str, Any], path: str) -> None:
    """アトミック書き込み（同ディレクトリの一時ファイル → ``os.replace``）。

    ``indent=2`` / ``ensure_ascii=False`` / キー順安定。
    ``doc`` は**一切書き換えない**（保存→読込の完全復元を保証するため）。
    タイムスタンプを進めたいときは :func:`touch` を通してから渡すこと。
    """
    if not isinstance(doc, dict):
        raise TypeError(f"doc がオブジェクトでない: {type(doc).__name__}")
    text = dumps(doc)          # NaN/Inf があればここで ValueError
    path = os.fspath(path)
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".fcsws-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        tmp = ""
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)


def load(path: str) -> dict[str, Any]:
    """ワークスペース JSON を読む。:func:`migrate` を通した文書を返す。

    検証はしない。必要なら呼び出し側で ``wscheck.validate`` を掛けること。
    """
    with open(os.fspath(path), "r", encoding="utf-8") as f:
        doc = json.load(f)
    return migrate(doc)


# --------------------------------------------------------------------------
# サンプル参照の解決
# --------------------------------------------------------------------------
def _sha256(path: str, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def resolve_samples(doc: dict[str, Any], store: Any = None,
                    just_opened: Any = ()) -> list[dict[str, Any]]:
    """path が消えている / sha256 が違うサンプルを検出する。

    返り値: ``[{"sample_id", "status": "ok"|"missing"|"changed", "path", ...}]``

    - ``missing``  … ファイルが無い（外付けドライブ未接続を含む）
    - ``changed``  … sha256 が記録と違う（元ファイルが書き換わった）
    - ``ok``       … 一致。sha256 が未記録なら照合せず ok（``detail`` に明記）

    ``store`` を渡すと、そのサンプルが現在 EventStore に載っているかを
    ``loaded`` として付ける（載っていなくてもエラーにはしない）。

    ``just_opened`` は、いま ``path`` から開いたばかりの sample_id。開いたときの
    sha256 があるので、同じファイルをもう一度読まない（数 GB を二度読まない）。
    """
    fresh = set(just_opened or ())
    loaded_ids: set[str] = set()
    if store is not None:
        try:
            for m in store.list():
                sid = getattr(m, "sample_id", None)
                if sid is None and isinstance(m, dict):
                    sid = m.get("sample_id")
                if isinstance(sid, str):
                    loaded_ids.add(sid)
        except Exception:  # store の実装差で落とさない
            loaded_ids = set()

    out: list[dict[str, Any]] = []
    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid = s.get("id")
        path = s.get("path")
        rec: dict[str, Any] = {"sample_id": sid, "path": path, "status": "ok",
                               "detail": ""}
        if store is not None:
            rec["loaded"] = sid in loaded_ids
        if not isinstance(path, str) or not path:
            rec["status"] = "missing"
            rec["detail"] = "path が未設定"
        elif not os.path.exists(path):
            rec["status"] = "missing"
            rec["detail"] = "ファイルが見つからない"
        else:
            want = s.get("sha256")
            if not isinstance(want, str) or not want:
                rec["detail"] = "sha256 が未記録のため照合していない"
            else:
                try:
                    got = store.meta(sid).sha256 if sid in fresh else _sha256(path)
                except OSError as exc:
                    rec["status"] = "missing"
                    rec["detail"] = f"読み取れない: {exc}"
                else:
                    if got.lower() != want.lower():
                        rec["status"] = "changed"
                        rec["detail"] = f"sha256 {want[:12]}… -> {got[:12]}…"
                        rec["sha256_now"] = got
        out.append(rec)
    return out
