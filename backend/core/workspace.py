"""ワークスペース保存形式（ARCHITECTURE.md §4.9 / §6）。

単一 JSON ファイル ``*.fcsws.json``。**人間が読めて git 差分が取れること**を最優先し、
イベントデータは絶対に入れない（パス + sha256 の参照のみ）。

設計上の要点（§6）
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
  :func:`validate` は未知キーをエラーにしない（``unknown_keys`` として
  :func:`lint` からのみ報告する）。
- ``version`` が :data:`WORKSPACE_VERSION` より大きい文書は
  :func:`migrate` が ``ValueError`` を投げる（黙って壊すよりよい）。
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import math
import os
import re
import tempfile
import threading
import time
import zipfile
import zlib
from typing import Any

__all__ = [
    "WORKSPACE_VERSION",
    "GATE_TYPES",
    "SAMPLE_ROLES",
    "COMP_SOURCES",
    "DISPLAY_TYPES",
    "new_document",
    "new_layout",
    "layout_tiles",
    "validate",
    "validate_layout",
    "channel_markers",
    "lint",
    "save",
    "load",
    "loads",
    "dumps",
    "migrate",
    "touch",
    "resolve_samples",
    # 自己完結ワークシート（ZIP バンドル）
    "BUNDLE_VERSION",
    "BUNDLE_EXT",
    "BUNDLE_DOC",
    "BUNDLE_MANIFEST",
    "BUNDLE_FCS_DIR",
    "container_kind",
    "is_bundle",
    "save_bundle",
    "read_bundle",
    "estimate_bundle",
    "BundleMemberRef",
    "remember_source",
    "remember_source_ref",
    "source_entry",
    "source_bytes",
    "source_sha256",
    "cached_sources",
    "forget_sources",
]

WORKSPACE_VERSION = 1

GATE_TYPES = ("rect", "polygon", "ellipse", "range", "quadrant", "boolean")
SAMPLE_ROLES = ("sample", "unstained", "single_stain", "fmo")
COMP_SOURCES = ("file_spillover", "measured", "merged", "manual", "none")
DISPLAY_TYPES = ("logicle", "asinh", "linear", "log")
PROVENANCE_VALUES = ("self", "file", "measured", "manual")

# git 差分を読みやすくするためのキー順。ここに無いキーは末尾でアルファベット順。
_KEY_ORDER: tuple[str, ...] = (
    # top level
    "version", "created", "modified", "name",
    "samples", "channels", "compensation", "gates", "layouts", "ui",
    # sample
    "id", "path", "sha256", "data_md5", "fcs_guid", "tube_name", "role",
    "primary_channel", "n_events", "duplicate_of", "include_in_analysis",
    "channel_markers",
    # channel
    "marker", "display", "range",
    # display spec
    "type", "T", "W", "M", "A", "cofactor",
    # compensation
    "source", "matrix", "orientation", "provenance", "controls", "unstained",
    "estimate_params", "qc", "notes",
    # gate
    "parent", "vertices", "xmin", "xmax", "ymin", "ymax",
    "cx", "cy", "rx", "ry", "angle", "lo", "hi", "xsplit", "ysplit",
    "op", "operands", "space", "comp_key", "applies_to", "color",
    "imported_from",
    # layout / plot
    "cols", "plots", "tiles", "kind", "sample_id", "gate_id", "x", "y",
    "title", "overlay_gate_ids", "population", "depth",
    "bins", "sigma", "colormap", "show_outliers", "rect",
    # ui
    "active_layout", "stats_channels",
)
_KEY_RANK = {k: i for i, k in enumerate(_KEY_ORDER)}

_TOP_KEYS = ("version", "created", "modified", "name", "samples", "channels",
             "compensation", "gates", "layouts", "ui")


# --------------------------------------------------------------------------
# 生成
# --------------------------------------------------------------------------
def _now() -> str:
    return _dt.datetime.now().astimezone().replace(microsecond=0).isoformat()


def new_document(name: str = "untitled") -> dict[str, Any]:
    """空のワークスペース文書を作る。"""
    ts = _now()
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
    out["modified"] = _now()
    return out


# --------------------------------------------------------------------------
# 検証
# --------------------------------------------------------------------------
def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_finite(v: Any) -> bool:
    return _is_num(v) and math.isfinite(float(v))


def _check_point_list(v: Any, where: str, errors: list[str],
                      dim: int = 2) -> None:
    if not isinstance(v, list):
        errors.append(f"{where}: 配列でない ({type(v).__name__})")
        return
    for i, p in enumerate(v):
        if not isinstance(p, (list, tuple)) or len(p) != dim:
            errors.append(f"{where}[{i}]: 長さ {dim} の配列でない")
            continue
        for j, c in enumerate(p):
            if not _is_finite(c):
                errors.append(f"{where}[{i}][{j}]: 有限の数値でない ({c!r})")


def _check_display(spec: Any, where: str, errors: list[str]) -> None:
    if spec is None:
        return
    if not isinstance(spec, dict):
        errors.append(f"{where}: オブジェクトでない")
        return
    t = spec.get("type")
    if t not in DISPLAY_TYPES:
        errors.append(f"{where}.type: {DISPLAY_TYPES} のいずれかでない ({t!r})")
        return
    T = spec.get("T")
    if not _is_finite(T) or float(T) <= 0:
        errors.append(f"{where}.T: 正の有限値でない ({T!r})")
        return
    if t == "asinh":
        cf = spec.get("cofactor")
        if not _is_finite(cf) or float(cf) <= 0:
            errors.append(f"{where}.cofactor: 正の有限値でない ({cf!r})")
    elif t == "log":
        M = spec.get("M")
        if not _is_finite(M) or float(M) <= 0:
            errors.append(f"{where}.M: 正の有限値でない ({M!r})")
    elif t == "logicle":
        M, W, A = spec.get("M"), spec.get("W"), spec.get("A", 0.0)
        for k, v in (("M", M), ("W", W), ("A", A)):
            if not _is_finite(v):
                errors.append(f"{where}.{k}: 有限の数値でない ({v!r})")
                return
        M, W, A = float(M), float(W), float(A)
        # 罠 T7: logicle の定義域制約。M=4.5 なら W の上限は 2.25
        if M <= 0:
            errors.append(f"{where}.M: 正でない ({M})")
        if W < 0:
            errors.append(f"{where}.W: 負 ({W})")
        if 2 * W > M:
            errors.append(f"{where}: 制約 2W<=M に違反 (W={W}, M={M})")
        if -A > W:
            errors.append(f"{where}: 制約 -A<=W に違反 (A={A}, W={W})")
        if A + W > M - W:
            errors.append(f"{where}: 制約 A+W<=M-W に違反 (A={A}, W={W}, M={M})")


def _check_channel_markers(v: Any, where: str, errors: list[str]) -> None:
    """``{$PnN: ターゲット名}`` のマップ検証（``samples[].channel_markers``）。

    無い / null は正常（古い文書はこのキーを持たない）。
    """
    if v is None:
        return
    if not isinstance(v, dict):
        errors.append(f"{where}: オブジェクトでない ({type(v).__name__})")
        return
    for k, t in v.items():
        if not isinstance(k, str) or not k:
            errors.append(f"{where}: キーが非空の文字列でない ($PnN を入れる) ({k!r})")
        elif not isinstance(t, str):
            errors.append(f"{where}[{k!r}]: 文字列でない ({t!r})")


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


def validate(doc: Any) -> list[str]:
    """スキーマ検証。エラー文字列のリスト（空なら妥当）。

    構造・型・参照整合だけを見る。補正行列の**中身**の妥当性
    （対角=1 / 特異 / ノイズ増幅）は ``core.comp.validate_matrix`` の担当で、
    ここでは判定しない（§4.3）。
    """
    e: list[str] = []
    if not isinstance(doc, dict):
        return [f"ルートがオブジェクトでない ({type(doc).__name__})"]

    # --- version -------------------------------------------------------
    ver = doc.get("version")
    if not isinstance(ver, int) or isinstance(ver, bool):
        e.append(f"version: 整数でない ({ver!r})")
    elif ver < 1:
        e.append(f"version: 1 未満 ({ver})")
    elif ver > WORKSPACE_VERSION:
        e.append(f"version: この実装より新しい ({ver} > {WORKSPACE_VERSION})。"
                 "上書き保存すると情報が落ちる")

    for k in ("created", "modified", "name"):
        if k in doc and doc[k] is not None and not isinstance(doc[k], str):
            e.append(f"{k}: 文字列でない ({doc[k]!r})")

    for k in ("samples", "channels", "gates", "layouts"):
        if k in doc and doc[k] is not None and not isinstance(doc[k], list):
            e.append(f"{k}: 配列でない ({type(doc[k]).__name__})")

    samples = doc.get("samples") or []
    channels = doc.get("channels") or []
    gates = doc.get("gates") or []
    layouts = doc.get("layouts") or []

    # --- samples -------------------------------------------------------
    sample_ids: set[str] = set()
    if isinstance(samples, list):
        for i, s in enumerate(samples):
            w = f"samples[{i}]"
            if not isinstance(s, dict):
                e.append(f"{w}: オブジェクトでない")
                continue
            sid = s.get("id")
            if not isinstance(sid, str) or not sid:
                e.append(f"{w}.id: 非空の文字列でない ({sid!r})")
            elif sid in sample_ids:
                e.append(f"{w}.id: 重複 ({sid!r})")
            else:
                sample_ids.add(sid)
            if not isinstance(s.get("path"), str) or not s.get("path"):
                e.append(f"{w}.path: 非空の文字列でない ({s.get('path')!r})")
            for k in ("sha256", "data_md5", "fcs_guid", "tube_name"):
                if s.get(k) is not None and not isinstance(s[k], str):
                    e.append(f"{w}.{k}: 文字列でない ({s[k]!r})")
            role = s.get("role", "sample")
            if role is not None and role not in SAMPLE_ROLES:
                e.append(f"{w}.role: {SAMPLE_ROLES} のいずれかでない ({role!r})")
            if role == "single_stain" and not s.get("primary_channel"):
                e.append(f"{w}.primary_channel: role=single_stain には必須")
            n = s.get("n_events")
            if n is not None and (not isinstance(n, int) or isinstance(n, bool) or n < 0):
                e.append(f"{w}.n_events: 非負整数でない ({n!r})")
            inc = s.get("include_in_analysis")
            if inc is not None and not isinstance(inc, bool):
                e.append(f"{w}.include_in_analysis: 真偽値でない ({inc!r})")
            _check_channel_markers(s.get("channel_markers"),
                                   f"{w}.channel_markers", e)

        for i, s in enumerate(samples):
            if not isinstance(s, dict):
                continue
            dup = s.get("duplicate_of")
            if dup is None:
                continue
            if not isinstance(dup, str):
                e.append(f"samples[{i}].duplicate_of: 文字列でない ({dup!r})")
            elif dup == s.get("id"):
                e.append(f"samples[{i}].duplicate_of: 自分自身を指している")
            elif dup not in sample_ids:
                e.append(f"samples[{i}].duplicate_of: 未定義のサンプル ({dup!r})")

    # --- channels ------------------------------------------------------
    channel_names: set[str] = set()
    if isinstance(channels, list):
        for i, c in enumerate(channels):
            w = f"channels[{i}]"
            if not isinstance(c, dict):
                e.append(f"{w}: オブジェクトでない")
                continue
            nm = c.get("name")
            if not isinstance(nm, str) or not nm:
                e.append(f"{w}.name: 非空の文字列でない ($PnN を入れる) ({nm!r})")
            elif nm in channel_names:
                e.append(f"{w}.name: 重複 ({nm!r})")
            else:
                channel_names.add(nm)
            if c.get("marker") is not None and not isinstance(c["marker"], str):
                e.append(f"{w}.marker: 文字列でない ({c['marker']!r})")
            _check_display(c.get("display"), f"{w}.display", e)
            rng = c.get("range")
            if rng is not None:
                if not isinstance(rng, (list, tuple)) or len(rng) != 2 or \
                        not all(_is_finite(v) for v in rng):
                    e.append(f"{w}.range: null か有限値2要素の配列でない ({rng!r})")

    # --- compensation --------------------------------------------------
    comp = doc.get("compensation")
    if comp is not None:
        if not isinstance(comp, dict):
            e.append("compensation: オブジェクトでない")
        else:
            src = comp.get("source")
            if src not in COMP_SOURCES:
                e.append(f"compensation.source: {COMP_SOURCES} のいずれかでない ({src!r})")
            chs = comp.get("channels")
            if not isinstance(chs, list) or not all(isinstance(x, str) for x in chs):
                e.append("compensation.channels: 文字列配列でない（行/列順の定義）")
                chs = []
            n = len(chs)
            if n and len(set(chs)) != n:
                e.append("compensation.channels: 重複がある")
            mat = comp.get("matrix")
            if src == "none" and mat is None:
                pass
            elif not isinstance(mat, list) or len(mat) != n:
                e.append(f"compensation.matrix: {n}×{n} の配列でない")
            else:
                for i, row in enumerate(mat):
                    if not isinstance(row, list) or len(row) != n:
                        e.append(f"compensation.matrix[{i}]: 長さ {n} の配列でない")
                        continue
                    for j, v in enumerate(row):
                        if not _is_finite(v):
                            e.append(f"compensation.matrix[{i}][{j}]: "
                                     f"有限の数値でない ({v!r})")
            ori = comp.get("orientation")
            if ori != "row=source,col=detector":
                e.append("compensation.orientation: "
                         "'row=source,col=detector' でない "
                         f"({ori!r})。向きは必ず明示すること（§6）")
            prov = comp.get("provenance")
            if prov is not None:
                if not isinstance(prov, list) or len(prov) != n:
                    e.append(f"compensation.provenance: {n}×{n} の配列でない")
                else:
                    for i, row in enumerate(prov):
                        if not isinstance(row, list) or len(row) != n:
                            e.append(f"compensation.provenance[{i}]: "
                                     f"長さ {n} の配列でない")
                            continue
                        for j, v in enumerate(row):
                            if v not in PROVENANCE_VALUES:
                                e.append(f"compensation.provenance[{i}][{j}]: "
                                         f"{PROVENANCE_VALUES} のいずれかでない ({v!r})")
            ctrls = comp.get("controls")
            if ctrls is not None:
                if not isinstance(ctrls, dict):
                    e.append("compensation.controls: オブジェクトでない")
                else:
                    for k, v in ctrls.items():
                        if v is not None and v not in sample_ids:
                            e.append(f"compensation.controls[{k!r}]: "
                                     f"未定義のサンプル ({v!r})")
            uns = comp.get("unstained")
            if uns is not None and uns not in sample_ids:
                e.append(f"compensation.unstained: 未定義のサンプル ({uns!r})")

    # --- gates ---------------------------------------------------------
    gate_ids: set[str] = set()
    if isinstance(gates, list):
        for i, g in enumerate(gates):
            if isinstance(g, dict) and isinstance(g.get("id"), str) and g["id"]:
                if g["id"] in gate_ids:
                    e.append(f"gates[{i}].id: 重複 ({g['id']!r})")
                gate_ids.add(g["id"])
        for i, g in enumerate(gates):
            _check_gate(g, i, gate_ids, sample_ids, e)
        e.extend(_check_gate_cycles(gates))

    # --- layouts -------------------------------------------------------
    layout_ids: set[str] = set()
    if isinstance(layouts, list):
        for i, L in enumerate(layouts):
            w = f"layouts[{i}]"
            if not isinstance(L, dict):
                e.append(f"{w}: オブジェクトでない")
                continue
            lid = L.get("id")
            if not isinstance(lid, str) or not lid:
                e.append(f"{w}.id: 非空の文字列でない ({lid!r})")
            elif lid in layout_ids:
                e.append(f"{w}.id: 重複 ({lid!r})")
            else:
                layout_ids.add(lid)
            plots = L.get("plots") or []
            if not isinstance(plots, list):
                e.append(f"{w}.plots: 配列でない")
                continue
            plot_ids: set[str] = set()
            for j, p in enumerate(plots):
                pw = f"{w}.plots[{j}]"
                if not isinstance(p, dict):
                    e.append(f"{pw}: オブジェクトでない")
                    continue
                pid = p.get("id")
                if not isinstance(pid, str) or not pid:
                    e.append(f"{pw}.id: 非空の文字列でない ({pid!r})")
                elif pid in plot_ids:
                    e.append(f"{pw}.id: 重複 ({pid!r})")
                else:
                    plot_ids.add(pid)
                # ★sample_id / gate_id の参照整合はここでは見ない（新形式 tiles と
                #   同じ扱い）。ゲートを1本消しただけで「古いレイアウトのせいで
                #   ワークスペースを保存できない」になり、しかも参照切れが既に
                #   入っているファイルは**読み込みもできなく**なる（save も load も
                #   validate のエラーで 400 にする）。参照切れは lint の注意に回す。
                for k in ("x", "y"):
                    if p.get(k) is not None and not isinstance(p[k], str):
                        e.append(f"{pw}.{k}: チャネル名（文字列）でない ({p[k]!r})")
                b = p.get("bins")
                if b is not None and (not isinstance(b, int) or isinstance(b, bool)
                                      or b <= 0):
                    e.append(f"{pw}.bins: 正整数でない ({b!r})")
                sg = p.get("sigma")
                if sg is not None and (not _is_finite(sg) or float(sg) < 0):
                    e.append(f"{pw}.sigma: 非負の有限値でない ({sg!r})")
                r = p.get("rect")
                if r is not None:
                    if not isinstance(r, (list, tuple)) or len(r) != 4 or \
                            not all(_is_finite(v) for v in r):
                        e.append(f"{pw}.rect: [x,y,w,h] の有限値配列でない ({r!r})")
            # 新形式（name / cols / tiles）。古い plots だけの文書には何も足さない。
            # ★参照整合は見ない（消えたゲートを指すタイルが1枚あるだけで
            #   ワークスペースを保存できなくなるのを避ける）。lint が報告する。
            _check_layout_extras(L, w, sample_ids, gate_ids, e, check_refs=False)

    # --- ui ------------------------------------------------------------
    ui = doc.get("ui")
    if ui is not None:
        if not isinstance(ui, dict):
            e.append("ui: オブジェクトでない")
        else:
            act = ui.get("active_layout")
            if act is not None and act not in layout_ids:
                e.append(f"ui.active_layout: 未定義のレイアウト ({act!r})")
            sc = ui.get("stats_channels")
            if sc is not None and (not isinstance(sc, list)
                                   or not all(isinstance(x, str) for x in sc)):
                e.append(f"ui.stats_channels: 文字列配列でない ({sc!r})")

    return e


def _check_gate(g: Any, i: int, gate_ids: set[str], sample_ids: set[str],
                e: list[str]) -> None:
    w = f"gates[{i}]"
    if not isinstance(g, dict):
        e.append(f"{w}: オブジェクトでない")
        return
    gid = g.get("id")
    if not isinstance(gid, str) or not gid:
        e.append(f"{w}.id: 非空の文字列でない ({gid!r})")
    parent = g.get("parent")
    if parent is not None:
        if not isinstance(parent, str):
            e.append(f"{w}.parent: 文字列でない ({parent!r})")
        elif parent == gid:
            e.append(f"{w}.parent: 自分自身を指している")
        elif parent not in gate_ids:
            e.append(f"{w}.parent: 未定義のゲート ({parent!r})")
    if g.get("name") is not None and not isinstance(g["name"], str):
        e.append(f"{w}.name: 文字列でない ({g['name']!r})")

    gtype = g.get("type")
    if gtype not in GATE_TYPES:
        e.append(f"{w}.type: {GATE_TYPES} のいずれかでない ({gtype!r})")
        return

    space = g.get("space", "analysis")
    if space != "analysis":
        e.append(f"{w}.space: 'analysis' でない ({space!r})。"
                 "ゲート頂点は必ず analysis space に置く（§3.1）")

    chans = g.get("channels")
    if gtype == "boolean":
        op = g.get("op")
        if op not in ("and", "or", "not"):
            e.append(f"{w}.op: 'and'/'or'/'not' でない ({op!r})")
        ops = g.get("operands")
        if not isinstance(ops, list) or not ops:
            e.append(f"{w}.operands: 非空の配列でない ({ops!r})")
        else:
            for k, ref in enumerate(ops):
                if not isinstance(ref, str) or not ref:
                    e.append(f"{w}.operands[{k}]: 文字列でない ({ref!r})")
                    continue
                base = ref[1:] if ref.startswith("!") else ref
                if base not in gate_ids:
                    e.append(f"{w}.operands[{k}]: 未定義のゲート ({ref!r})")
    else:
        need = 1 if gtype == "range" else 2
        if not isinstance(chans, list) or len(chans) != need or \
                not all(isinstance(c, str) and c for c in chans):
            e.append(f"{w}.channels: 長さ {need} のチャネル名配列でない ({chans!r})")

    if gtype == "polygon":
        v = g.get("vertices")
        _check_point_list(v, f"{w}.vertices", e)
        if isinstance(v, list) and len(v) < 3:
            e.append(f"{w}.vertices: 多角形には3頂点以上が要る ({len(v)})")
    elif gtype == "rect":
        has_bounds = all(_is_finite(g.get(k)) for k in ("xmin", "xmax", "ymin", "ymax"))
        if has_bounds:
            if float(g["xmin"]) > float(g["xmax"]):
                e.append(f"{w}: xmin > xmax")
            if float(g["ymin"]) > float(g["ymax"]):
                e.append(f"{w}: ymin > ymax")
        elif isinstance(g.get("vertices"), list) and len(g["vertices"]) >= 3:
            _check_point_list(g["vertices"], f"{w}.vertices", e)
        else:
            e.append(f"{w}: rect には xmin/xmax/ymin/ymax か vertices が要る")
    elif gtype == "ellipse":
        for k in ("cx", "cy", "rx", "ry"):
            if not _is_finite(g.get(k)):
                e.append(f"{w}.{k}: 有限の数値でない ({g.get(k)!r})")
        for k in ("rx", "ry"):
            if _is_finite(g.get(k)) and float(g[k]) <= 0:
                e.append(f"{w}.{k}: 正でない ({g[k]!r})")
        if g.get("angle") is not None and not _is_finite(g["angle"]):
            e.append(f"{w}.angle: 有限の数値でない ({g['angle']!r})")
    elif gtype == "range":
        lo, hi = g.get("lo"), g.get("hi")
        if not _is_finite(lo) or not _is_finite(hi):
            e.append(f"{w}: range には有限の lo/hi が要る ({lo!r}, {hi!r})")
        elif float(lo) > float(hi):
            e.append(f"{w}: lo > hi")
    elif gtype == "quadrant":
        for k in ("xsplit", "ysplit"):
            if not _is_finite(g.get(k)):
                e.append(f"{w}.{k}: 有限の数値でない ({g.get(k)!r})")

    applies = g.get("applies_to", "all")
    if applies != "all":
        if not isinstance(applies, list):
            e.append(f"{w}.applies_to: 'all' かサンプルID配列でない ({applies!r})")
        else:
            for sid in applies:
                if sid not in sample_ids:
                    e.append(f"{w}.applies_to: 未定義のサンプル ({sid!r})")

    ck = g.get("comp_key")
    if ck is not None and not isinstance(ck, str):
        e.append(f"{w}.comp_key: 文字列でない ({ck!r})")


def _check_gate_cycles(gates: list[Any]) -> list[str]:
    """親子関係とブール演算参照の循環を検出する。"""
    deps: dict[str, list[str]] = {}
    for g in gates:
        if not isinstance(g, dict) or not isinstance(g.get("id"), str):
            continue
        d: list[str] = []
        if isinstance(g.get("parent"), str):
            d.append(g["parent"])
        if g.get("type") == "boolean" and isinstance(g.get("operands"), list):
            for ref in g["operands"]:
                if isinstance(ref, str) and ref:
                    d.append(ref[1:] if ref.startswith("!") else ref)
        deps[g["id"]] = d

    errors: list[str] = []
    WHITE, GREY, BLACK = 0, 1, 2
    color: dict[str, int] = {k: WHITE for k in deps}

    def visit(node: str, stack: list[str]) -> None:
        color[node] = GREY
        for nxt in deps.get(node, ()):
            if nxt not in deps:
                continue
            if color[nxt] == GREY:
                cyc = stack[stack.index(nxt):] if nxt in stack else [nxt]
                errors.append("gates: 循環参照 " + " -> ".join(cyc + [nxt]))
            elif color[nxt] == WHITE:
                visit(nxt, stack + [nxt])
        color[node] = BLACK

    for k in list(deps):
        if color[k] == WHITE:
            visit(k, [k])
    return sorted(set(errors))


# --------------------------------------------------------------------------
# レイアウト（gating strategy 図。1ページに 2D プロットを何枚も並べる）
#
# 旧形式 ``{"id","name","plots":[...]}`` はそのまま読める。新形式は
# ``{"id","name","cols","tiles":[{"id","kind","sample_id","gate_id","x","y",
# "title","overlay_gate_ids",...}]}``。
#   - ``gate_id``          … その1枚に描く母集団（null = 全イベント）
#   - ``overlay_gate_ids`` … その上に枠を重ねるゲート（四分割なら4本）
# 未知キー（フロントの表示状態など）は落とさない。
# --------------------------------------------------------------------------
LAYOUT_TILE_KINDS = ("density", "density2d", "dot2d", "contour2d",
                     "hist", "hist1d", "histogram")
"""``kind`` の既知の値。**知らない値はエラーにしない**（:func:`lint` が報告する）。
UI 側の語彙が増えたときに保存できなくなる方が損なので。"""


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


def _check_tile(t: Any, tw: str, sample_ids: set[str], gate_ids: set[str],
                e: list[str], check_refs: bool = True) -> None:
    """1枚ぶんの検証（tiles[] / plots[] 共通）。

    ``check_refs=False`` だと sample_id / gate_id の参照整合を見ない。
    ★文書全体の :func:`validate` からはこちらで呼ぶ。ゲートを1本消しただけで
      「レイアウトが古いのでワークスペースを保存できない」になるのは最悪なので、
      参照切れは :func:`lint` の注意にとどめる（構造の誤りはエラーのまま）。
    """
    if not isinstance(t, dict):
        e.append(f"{tw}: オブジェクトでない")
        return
    tid = t.get("id")
    if tid is not None and (not isinstance(tid, str) or not tid):
        e.append(f"{tw}.id: 非空の文字列でない ({tid!r})")
    kind = t.get("kind")
    if kind is not None and (not isinstance(kind, str) or not kind):
        e.append(f"{tw}.kind: 非空の文字列でない ({kind!r})")
    sid = t.get("sample_id")
    if check_refs and sid is not None and sample_ids and sid not in sample_ids:
        e.append(f"{tw}.sample_id: 未定義のサンプル ({sid!r})")
    gid = t.get("gate_id")
    if check_refs and gid is not None and gid not in gate_ids:
        e.append(f"{tw}.gate_id: 未定義のゲート ({gid!r})")
    for k in ("x", "y", "title"):
        if t.get(k) is not None and not isinstance(t[k], str):
            e.append(f"{tw}.{k}: 文字列でない ({t[k]!r})")
    ov = t.get("overlay_gate_ids")
    if ov is not None:
        if not isinstance(ov, list):
            e.append(f"{tw}.overlay_gate_ids: 配列でない ({ov!r})")
        else:
            for k, g in enumerate(ov):
                if not isinstance(g, str) or not g:
                    e.append(f"{tw}.overlay_gate_ids[{k}]: 文字列でない ({g!r})")
                elif check_refs and g not in gate_ids:
                    e.append(f"{tw}.overlay_gate_ids[{k}]: 未定義のゲート ({g!r})")
    b = t.get("bins")
    if b is not None and (not isinstance(b, int) or isinstance(b, bool) or b <= 0):
        e.append(f"{tw}.bins: 正整数でない ({b!r})")
    sg = t.get("sigma")
    if sg is not None and (not _is_finite(sg) or float(sg) < 0):
        e.append(f"{tw}.sigma: 非負の有限値でない ({sg!r})")
    r = t.get("rect")
    if r is not None:
        if not isinstance(r, (list, tuple)) or len(r) != 4 or \
                not all(_is_finite(v) for v in r):
            e.append(f"{tw}.rect: [x,y,w,h] の有限値配列でない ({r!r})")


def _check_layout_extras(L: dict[str, Any], w: str, sample_ids: set[str],
                         gate_ids: set[str], e: list[str],
                         check_refs: bool = True) -> None:
    """新形式のキー（name / cols / tiles）だけを見る。plots は呼び出し側の担当。"""
    if L.get("name") is not None and not isinstance(L["name"], str):
        e.append(f"{w}.name: 文字列でない ({L['name']!r})")
    cols = L.get("cols")
    if cols is not None and (not isinstance(cols, int) or isinstance(cols, bool)
                             or cols <= 0):
        e.append(f"{w}.cols: 正整数でない ({cols!r})")
    tiles = L.get("tiles")
    if tiles is None:
        return
    if not isinstance(tiles, list):
        e.append(f"{w}.tiles: 配列でない ({type(tiles).__name__})")
        return
    seen: set[str] = set()
    for j, t in enumerate(tiles):
        tw = f"{w}.tiles[{j}]"
        _check_tile(t, tw, sample_ids, gate_ids, e, check_refs)
        if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]:
            if t["id"] in seen:
                e.append(f"{tw}.id: 重複 ({t['id']!r})")
            seen.add(t["id"])


def validate_layout(layout: Any, where: str = "layout",
                    sample_ids: set[str] | None = None,
                    gate_ids: set[str] | None = None) -> list[str]:
    """レイアウト1つを単体で検証する（保存前チェック用）。

    ``sample_ids`` / ``gate_ids`` を渡すと参照整合も見る。空集合を渡した場合は
    サンプル参照の照合だけ省く（セッションに何も読み込まれていない状況）。
    """
    e: list[str] = []
    if not isinstance(layout, dict):
        return [f"{where}: オブジェクトでない ({type(layout).__name__})"]
    sids = set(sample_ids or ())
    gids = set(gate_ids or ())
    lid = layout.get("id")
    if lid is not None and (not isinstance(lid, str) or not lid):
        e.append(f"{where}.id: 非空の文字列でない ({lid!r})")
    _check_layout_extras(layout, where, sids, gids, e)
    plots = layout.get("plots")
    if plots is not None:
        if not isinstance(plots, list):
            e.append(f"{where}.plots: 配列でない")
        else:
            for j, p in enumerate(plots):
                _check_tile(p, f"{where}.plots[{j}]", sids, gids, e)
    return e


def lint(doc: dict[str, Any]) -> list[str]:
    """エラーではないが気になる点（未知キー・欠けている推奨キー）を返す。"""
    notes: list[str] = []
    if not isinstance(doc, dict):
        return notes
    unknown = sorted(set(doc) - set(_TOP_KEYS))
    if unknown:
        notes.append(f"未知のトップレベルキー（保持はする）: {unknown}")
    comp = doc.get("compensation")
    if isinstance(comp, dict) and not comp.get("notes"):
        notes.append("compensation.notes が空。"
                     "なぜその行列を採ったかは必ず忘れるので書くこと（§6）")
    for g in doc.get("gates") or []:
        if isinstance(g, dict) and g.get("comp_key") is None and \
                g.get("type") != "boolean":
            notes.append(f"gates[{g.get('id')!r}].comp_key が未設定。"
                         "補正行列を変えたときに警告を出せない（§3.1）")
    notes.extend(_lint_layouts(doc))
    return notes


def _lint_layouts(doc: dict[str, Any]) -> list[str]:
    """レイアウトの参照切れ・未知の kind を注意として返す（エラーにはしない）。

    ★新形式 ``tiles`` と旧形式 ``plots`` の**両方**を見る。:func:`validate` は
      どちらの参照切れもエラーにしないので、ここで拾わないと画面に何も出ない。
    """
    notes: list[str] = []
    gate_ids = {g["id"] for g in (doc.get("gates") or [])
                if isinstance(g, dict) and isinstance(g.get("id"), str)}
    sample_ids = {s["id"] for s in (doc.get("samples") or [])
                  if isinstance(s, dict) and isinstance(s.get("id"), str)}
    for L in doc.get("layouts") or []:
        if not isinstance(L, dict):
            continue
        lid = L.get("id")
        for key in ("tiles", "plots"):
            items = L.get(key)
            if not isinstance(items, list):
                continue
            for j, t in enumerate(items):
                if not isinstance(t, dict):
                    continue
                w = f"layouts[{lid!r}].{key}[{j}]"
                k = t.get("kind")
                if isinstance(k, str) and k and k not in LAYOUT_TILE_KINDS:
                    notes.append(
                        f"{w}.kind が未知の値: {k!r}（描画側が解釈できるか要確認）")
                sid = t.get("sample_id")
                if isinstance(sid, str) and sample_ids and sid not in sample_ids:
                    notes.append(f"{w}.sample_id が参照切れ: {sid!r}（描けない1枚が残る）")
                refs = [t.get("gate_id")] + list(t.get("overlay_gate_ids") or [])
                for r in refs:
                    if isinstance(r, str) and r not in gate_ids:
                        notes.append(f"{w}: 消えたゲートを参照している {r!r}")
    return notes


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

    検証はしない。必要なら呼び出し側で :func:`validate` を掛けること。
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


def resolve_samples(doc: dict[str, Any], store: Any = None) -> list[dict[str, Any]]:
    """path が消えている / sha256 が違うサンプルを検出する。

    返り値: ``[{"sample_id", "status": "ok"|"missing"|"changed", "path", ...}]``

    - ``missing``  … ファイルが無い（外付けドライブ未接続を含む）
    - ``changed``  … sha256 が記録と違う（元ファイルが書き換わった。罠 R14）
    - ``ok``       … 一致。sha256 が未記録なら照合せず ok（``detail`` に明記）

    ``store`` を渡すと、そのサンプルが現在 EventStore に載っているかを
    ``loaded`` として付ける（載っていなくてもエラーにはしない）。
    """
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
                    got = _sha256(path)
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


# --------------------------------------------------------------------------
# 自己完結ワークシート（ZIP バンドル ``.facsws``）
# --------------------------------------------------------------------------
# 「元の FCS が無くても開けるワークシート」。容器は ZIP:
#
#   worksheet.json      … 上の §6 文書そのもの（ゲート/補正/軸/タイル/ラベル）
#   manifest.json       … 埋め込み一覧（sample_id / 元パス / sha256 / バイト数 /
#                          埋め込み有無 / ZIP 内の member 名）
#   fcs/<sample_id>.fcs … **元の FCS バイトをそのまま**。1 バイトも触らない。
#
# なぜ ZIP か: JSON に base64 で入れると +33% で肥大る。``.Experiment``（OPC）も
# ZIP なので読み書きの実績がある。
#
# なぜ FCS だけ無圧縮（``ZIP_STORED``）か:
#   1. 保存前に「このサイズになります」とダイアログに出せる（見積りが当たる）。
#   2. BD の float32 データは deflate がほとんど効かないのに CPU だけ食う。
#   JSON 側は効くので ``ZIP_DEFLATED``。
BUNDLE_VERSION = 1
BUNDLE_EXT = ".facsws"
BUNDLE_DOC = "worksheet.json"
BUNDLE_MANIFEST = "manifest.json"
BUNDLE_FCS_DIR = "fcs"

#: 埋め込み元バイトのプロセス内キャッシュ上限。これを超える分は覚えない
#: （覚えないだけ。保存時に「埋め込めなかった」と名前を挙げて報告する）。
#: ★後ろにファイル（バンドル）がある分は :class:`BundleMemberRef` で覚えるので
#:  この上限には効かない。ここに載るのは実体がどこにも無いバイト列だけ。
SOURCE_CACHE_LIMIT = 1 << 30      # 1 GiB

# 埋め込みで開いたサンプルの「元 FCS の在り処」。元ファイルが到達不能なまま
# 保存し直すときに、もう一度埋め込むために要る。★イベント配列ではなく
# ファイルのバイト列（の在り処）。EventStore とは別物（あちらは float32 に
# 展開済み）。値は ``(sha256, payload)`` で、payload は
#   * ``BundleMemberRef`` … 開いたバンドルの中の member を指す**参照**
#   * ``bytes``           … 後ろにファイルが無いときだけの実体
# ★バンドルから開いたときにバイト列を抱え続けてはいけない。同じバイトは今開いた
#   ZIP の中に必ず有り、保存時は ``_write_member`` がそこからストリームで流せる。
#   実験1回分は数 GB になりうるので、EventStore の float32 配列と二重に持つと
#   セッション中ずっとメモリを潰す。
# sha256 を持つのは、sample_id を使い回した別セッションの残骸を**中身で**弾くため。
_SOURCES: dict[str, tuple[str, Any]] = {}
_SOURCES_LOCK = threading.RLock()

# ZIP の member 名に使えない文字だけを潰す（日本語の sample_id は残す）。
_MEMBER_BAD = re.compile(r'[\x00-\x1f/\\:*?"<>|]+')


class _ZipMemberReader:
    """ZIP の member をストリームで読むだけの薄い包み。

    閉じると member と ZipFile の**両方**を閉じる（ZipExtFile だけ閉じても
    元のファイルハンドルが残る）。
    """

    __slots__ = ("_z", "_fh")

    def __init__(self, z: zipfile.ZipFile, fh: Any) -> None:
        self._z, self._fh = z, fh

    def read(self, n: int = -1) -> bytes:
        return self._fh.read(n)

    def close(self) -> None:
        try:
            self._fh.close()
        finally:
            self._z.close()

    def __enter__(self) -> "_ZipMemberReader":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


class BundleMemberRef:
    """バンドル（``.facsws``）の中の元 FCS 1本を指す参照。★中身は持たない。

    :func:`remember_source` の代わりにこれを覚えておくと、保存し直すときに
    ``_write_member`` が ZIP から ZIP へストリームで流せる。
    """

    __slots__ = ("path", "member", "sha256", "nbytes")

    def __init__(self, path: str, member: str, sha256: str = "",
                 nbytes: int = 0) -> None:
        self.path = os.path.abspath(os.fspath(path))
        self.member = str(member)
        self.sha256 = str(sha256 or "")
        self.nbytes = int(nbytes or 0)

    def __repr__(self) -> str:      # pragma: no cover - デバッグ用
        return (f"BundleMemberRef({self.path!r}, {self.member!r}, "
                f"{self.sha256[:12]!r}, {self.nbytes})")

    def probe(self) -> tuple[int, str]:
        """``(バイト数, エラー文言)``。★ZIP の索引だけ見る（中身は読まない）。"""
        try:
            with zipfile.ZipFile(self.path) as z:
                return int(z.getinfo(self.member).file_size), ""
        except KeyError:
            return 0, (f"元のワークシート {os.path.basename(self.path)} に "
                       f"{self.member} が無い")
        except (OSError, zipfile.BadZipFile) as exc:
            return 0, (f"元のワークシート {os.path.basename(self.path)} を"
                       f"読めない: {exc}")

    def open(self) -> _ZipMemberReader:
        """member の読み取りストリームを開く。"""
        z = zipfile.ZipFile(self.path)
        try:
            return _ZipMemberReader(z, z.open(self.member, "r"))
        except Exception:
            z.close()
            raise

    def read(self) -> bytes:
        """member を丸ごと読む。★大きいので保存経路では使わない。"""
        with self.open() as fh:
            return fh.read()


def _payload_bytes(payload: Any) -> int:
    """メモリに載っている分だけを数える（参照は 0）。"""
    return len(payload) if isinstance(payload, bytes) else 0


def remember_source(sample_id: str, data: bytes) -> bool:
    """埋め込み FCS の元バイトを**丸ごと**覚える。上限超過なら覚えず ``False``。

    ★後ろにファイルがある（バンドルから開いた）ときは
    :func:`remember_source_ref` を使うこと。こちらはメモリを掴み続ける。
    """
    if not sample_id or not data:
        return False
    b = bytes(data)
    with _SOURCES_LOCK:
        other = sum(_payload_bytes(v[1]) for k, v in _SOURCES.items()
                    if k != sample_id)
        if other + len(b) > SOURCE_CACHE_LIMIT:
            _SOURCES.pop(sample_id, None)
            return False
        _SOURCES[sample_id] = (hashlib.sha256(b).hexdigest(), b)
        return True


def remember_source_ref(sample_id: str, bundle_path: str, member: str,
                        sha256: str, nbytes: int = 0) -> bool:
    """埋め込み FCS の**在り処だけ**を覚える（バイト列は持たない）。

    ``sha256`` は覚えたバイト列のもの。保存時に文書側の sha256 と突き合わせて、
    別セッションの残骸や差し替えられたバンドルを掴まないようにする。
    """
    if not sample_id or not bundle_path or not member:
        return False
    ref = BundleMemberRef(bundle_path, member, sha256, nbytes)
    with _SOURCES_LOCK:
        _SOURCES[sample_id] = (ref.sha256, ref)
    return True


def source_entry(sample_id: str, sha256: str | None = None) -> Any:
    """覚えている在り処（``bytes`` か :class:`BundleMemberRef`）。無ければ ``None``。

    ``save_bundle`` / ``estimate_bundle`` の ``sources`` にそのまま渡せる。
    ``sha256`` を渡すと**中身が一致するときだけ**返す。
    """
    with _SOURCES_LOCK:
        rec = _SOURCES.get(sample_id)
    if rec is None:
        return None
    if isinstance(sha256, str) and sha256 and rec[0] and \
            rec[0].lower() != sha256.lower():
        return None
    return rec[1]


def source_bytes(sample_id: str, sha256: str | None = None) -> bytes | None:
    """覚えている元バイト（無ければ ``None``）。

    ★参照で覚えている場合はここでバンドルから**読み出す**（数 GB になりうる）。
    保存経路では :func:`source_entry` を使い、ストリームのまま流すこと。
    """
    payload = source_entry(sample_id, sha256)
    if payload is None:
        return None
    if isinstance(payload, BundleMemberRef):
        try:
            return payload.read()
        except (OSError, zipfile.BadZipFile, KeyError):
            return None
    return payload


def source_sha256(sample_id: str) -> str | None:
    """覚えている元バイトの sha256。"""
    with _SOURCES_LOCK:
        rec = _SOURCES.get(sample_id)
    return rec[0] if rec else None


def cached_sources() -> dict[str, bytes]:
    """**メモリに載っている**元バイトの浅いコピー（参照で覚えている分は含まない）。"""
    with _SOURCES_LOCK:
        return {k: v[1] for k, v in _SOURCES.items() if isinstance(v[1], bytes)}


def forget_sources(sample_ids: Any = None) -> int:
    """元バイトのキャッシュを捨てる（``None`` なら全部）。捨てた本数を返す。"""
    with _SOURCES_LOCK:
        if sample_ids is None:
            n = len(_SOURCES)
            _SOURCES.clear()
            return n
        n = 0
        for sid in list(sample_ids):
            if _SOURCES.pop(sid, None) is not None:
                n += 1
        return n


def _member_name(sample_id: str, taken: set[str]) -> str:
    """``fcs/<sample_id>.fcs``。衝突したら ``__2`` を足す。"""
    base = _MEMBER_BAD.sub("_", str(sample_id)).strip(" ._") or "sample"
    base = base.encode("utf-8")[:96].decode("utf-8", "ignore") or "sample"
    name = f"{BUNDLE_FCS_DIR}/{base}.fcs"
    i = 2
    while name in taken:
        name = f"{BUNDLE_FCS_DIR}/{base}__{i}.fcs"
        i += 1
    taken.add(name)
    return name


def _locate_path(path: Any) -> tuple[Any, int, str, str]:
    """パスから ``(src, nbytes, origin, error)``。★中身は読まない。"""
    if not isinstance(path, str) or not path:
        return None, 0, "none", "path が未設定"
    if not os.path.isfile(path):
        return None, 0, "none", "ファイルが見つからない"
    try:
        return path, int(os.path.getsize(path)), "disk", ""
    except OSError as exc:
        return None, 0, "none", f"読み取れない: {exc}"


def _locate_source(s: dict[str, Any],
                   sources: Any) -> tuple[Any, int, str, str]:
    """1 サンプルの元 FCS の**在り処**を返す。★中身は読まない。

    返り値 ``(src, nbytes, origin, error)``。``src`` は ``bytes``（実体を持って
    いる場合）／:class:`BundleMemberRef`（開いたバンドルの中）／パス文字列。
    ``origin`` は ``"memory"`` / ``"bundle"`` / ``"disk"`` / ``"none"``。
    """
    sid = s.get("id")
    src = (sources or {}).get(sid) if isinstance(sources, dict) and sid else None
    if isinstance(src, (bytes, bytearray, memoryview)):
        b = bytes(src)
        return b, len(b), "memory", ""
    if isinstance(src, BundleMemberRef):
        size, err = src.probe()
        if not err:
            return src, size, "bundle", ""
        # ★元のバンドルが移動・削除された。元 FCS が残っていればそちらで埋める。
        #   どちらも無いときは両方の理由を出す（「なぜ自己完結が切れたか」が要る）。
        got = _locate_path(s.get("path"))
        if got[2] != "none":
            return got
        return None, 0, "none", f"{err}／元 FCS も使えない（{got[3]}）"
    path = src if isinstance(src, str) and src else s.get("path")
    return _locate_path(path)


def _bundle_entries(doc: dict[str, Any], sources: Any, embed_fcs: bool
                    ) -> tuple[list[dict[str, Any]],
                               list[tuple[dict[str, Any], Any]],
                               list[str]]:
    """manifest の ``samples[]`` と埋め込み計画を作る。★FCS は読まない。

    計画は ``[(entry, src)]``。``src`` は ``bytes`` かパス。見積りと実保存で
    同じ表を使うので、ダイアログに出した数字と実際のファイルがずれない。
    """
    entries: list[dict[str, Any]] = []
    plan: list[tuple[dict[str, Any], Any]] = []
    warnings: list[str] = []
    taken: set[str] = set()

    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid = s.get("id")
        rec: dict[str, Any] = {
            "sample_id": sid,
            "path": s.get("path"),
            "sha256": s.get("sha256"),
            "data_md5": s.get("data_md5"),
            "tube_name": s.get("tube_name"),
            "n_events": s.get("n_events"),
            "bytes": None,
            "embedded": False,
            "member": None,
            "source": "none",
            "note": "",
        }
        src, size, origin, err = _locate_source(s, sources)
        rec["source"] = origin
        if origin != "none":
            rec["bytes"] = int(size)
        if err:
            rec["note"] = err

        if embed_fcs and sid and origin != "none":
            rec["member"] = _member_name(str(sid), taken)
            rec["embedded"] = True
            plan.append((rec, src))
        elif embed_fcs and sid:
            warnings.append(
                f"{sid}: 元 FCS を埋め込めなかった（{rec['note'] or '理由不明'}）。"
                "このサンプルは元ファイルが無いと開けない")
        entries.append(rec)
    return entries, plan, warnings


def _open_source(src: Any) -> Any:
    """``_write_member`` 用の読み取りストリーム（パス / バンドル内 member）。"""
    if isinstance(src, BundleMemberRef):
        try:
            return src.open()
        except (KeyError, zipfile.BadZipFile) as exc:
            # ★在り処を確かめた後でバンドルが消える隙間がある。例外の型を OSError に
            #   寄せておくと、呼び出し側（api/workspace.save）が今までどおり 400 で
            #   「保存に失敗した」と返せる。500 にすると画面に理由が出ない。
            raise OSError(f"{src.path} の {src.member} を読めない: {exc}") from exc
    return open(src, "rb")


def _write_member(z: zipfile.ZipFile, rec: dict[str, Any], src: Any,
                  warnings: list[str], chunk: int = 1 << 20) -> None:
    """1 本の FCS を ZIP に**ストリームで**書き、sha256 を取り直す。

    ★丸ごとメモリに載せない（実験 1 回分が数 GB になりうる）。元が別のバンドルの
    中にあるときも ZIP から ZIP へ流す。読み取り専用でしか開かない。
    """
    size = int(rec.get("bytes") or 0)
    zi = _zinfo(str(rec["member"]))
    zi.compress_type = zipfile.ZIP_STORED     # ★元バイトそのまま・見積りが当たる
    zi.file_size = size
    h = hashlib.sha256()
    written = 0
    with z.open(zi, "w", force_zip64=size > zipfile.ZIP64_LIMIT) as out:
        if isinstance(src, bytes):
            out.write(src)
            h.update(src)
            written = len(src)
        else:
            with _open_source(src) as f:
                while True:
                    b = f.read(chunk)
                    if not b:
                        break
                    out.write(b)
                    h.update(b)
                    written += len(b)
    got = h.hexdigest()
    want = rec.get("sha256")
    if isinstance(want, str) and want and got.lower() != want.lower():
        warnings.append(
            f"{rec['sample_id']}: 元ファイルの中身が記録と違う"
            f"（{want[:12]}… -> {got[:12]}…）。"
            "埋め込んだのは**今のファイル**の中身")
    rec["sha256"] = got
    rec["bytes"] = written


def _build_manifest(entries: list[dict[str, Any]], embed_fcs: bool,
                    warnings: list[str]) -> dict[str, Any]:
    return {
        "bundle_version": BUNDLE_VERSION,
        "app": "cytocanvas",
        "created": _now(),
        "doc": BUNDLE_DOC,
        "embed_fcs": bool(embed_fcs),
        "samples": entries,
        "warnings": list(warnings),
    }


def _manifest_text(manifest: dict[str, Any]) -> str:
    return json.dumps(manifest, indent=2, ensure_ascii=False,
                      allow_nan=False) + "\n"


def _deflated_size(data: bytes) -> int:
    """ZIP に deflate で入れたときの格納バイト数。

    ``zlib.compress`` は 2 バイトのヘッダ + 4 バイトの adler32 が余分に付く
    （ZIP は生の deflate ストリームを入れる）ので 6 を引く。
    """
    return max(0, len(zlib.compress(data, 6)) - 6)


def _zip_size(members: list[tuple[str, int]]) -> int:
    """ZIP のバイト数。``members = [(名前, 格納後バイト数)]``。

    local header 30+名前 / central directory 46+名前 / EOCD 22。
    Python の ZipFile は seek できる出力にはデータ記述子を書かないので
    これで実測とほぼ一致する（実測では ±0 バイト）。
    """
    n = 22
    for name, size in members:
        L = len(name.encode("utf-8"))
        n += 30 + L + int(size) + 46 + L
    return n


def _zinfo(name: str) -> zipfile.ZipInfo:
    zi = zipfile.ZipInfo(name, date_time=time.localtime()[:6])
    zi.external_attr = 0o644 << 16
    return zi


def container_kind(path: str) -> str:
    """``"bundle"`` / ``"json"`` / ``"zip"``（ZIP だがワークシートでない）。"""
    try:
        with open(os.fspath(path), "rb") as f:
            magic = f.read(4)
    except OSError:
        return "json"
    if magic[:2] != b"PK":
        return "json"
    try:
        with zipfile.ZipFile(os.fspath(path)) as z:
            return "bundle" if BUNDLE_DOC in z.namelist() else "zip"
    except (zipfile.BadZipFile, OSError):
        return "json"


def is_bundle(path: str) -> bool:
    """自己完結ワークシート（``worksheet.json`` を含む ZIP）か。"""
    return container_kind(path) == "bundle"


def save_bundle(doc: dict[str, Any], path: str, sources: Any = None,
                embed_fcs: bool = True) -> dict[str, Any]:
    """ワークシートを ZIP で保存する（アトミック）。

    ``sources`` は ``{sample_id: bytes | 別パス}``。指定が無いサンプルは
    ``doc["samples"][].path`` から読む。★元ファイルは読むだけ。

    ``embed_fcs=False`` なら ``fcs/`` を書かず、manifest に元パスと sha256 だけ
    残す（従来の参照のみ保存と同じ意味だが、容器は ZIP なので後から
    埋め込みに切り替えても開き方は変わらない）。

    返り値: ``{"path", "bytes", "manifest", "embedded", "skipped", "warnings"}``
    """
    if not isinstance(doc, dict):
        raise TypeError(f"doc がオブジェクトでない: {type(doc).__name__}")
    text = dumps(doc)               # NaN/Inf はここで ValueError（save と同じ）

    entries, plan, warnings = _bundle_entries(doc, sources, embed_fcs)

    path = os.fspath(path)
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".facsws-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as raw:
            with zipfile.ZipFile(raw, "w", allowZip64=True) as z:
                z.writestr(_zinfo(BUNDLE_DOC), text.encode("utf-8"),
                           zipfile.ZIP_DEFLATED)
                for rec, src in plan:
                    # ★1 本ずつストリームで流す（丸ごとメモリに載せない）
                    _write_member(z, rec, src, warnings)
                # manifest は sha256 を取り直した後で書く（最後でよい）
                manifest = _build_manifest(entries, embed_fcs, warnings)
                z.writestr(_zinfo(BUNDLE_MANIFEST),
                           _manifest_text(manifest).encode("utf-8"),
                           zipfile.ZIP_DEFLATED)
            raw.flush()
            os.fsync(raw.fileno())
        os.replace(tmp, path)
        tmp = ""
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)

    return {
        "path": os.path.abspath(path),
        "bytes": os.path.getsize(path),
        "manifest": manifest,
        "embedded": [r["sample_id"] for r in entries if r["embedded"]],
        "skipped": [{"sample_id": r["sample_id"], "path": r["path"],
                     "reason": r["note"] or "元 FCS を読めない"}
                    for r in entries if embed_fcs and not r["embedded"]],
        "warnings": warnings,
    }


def read_bundle(path: str, with_data: bool = True) -> dict[str, Any]:
    """ZIP ワークシートを読む。

    返り値 ``{"doc", "manifest", "fcs", "embedded", "missing", "warnings",
    "members", "members_by_sample"}``。``fcs`` は ``{sample_id: 元 FCS バイト}``、
    ``members_by_sample`` は ``{sample_id: ZIP 内の member 名}``
    （★これを :func:`remember_source_ref` に渡せば、バイト列を抱えずに
    「次の保存でまた埋め込む」ことができる）。

    - ``worksheet.json`` が無ければ ``ValueError``
    - 埋め込みの sha256 が manifest と違えば**警告して続行**
      （壊れた／差し替えられたことは伝える。黙って捨てない）
    """
    path = os.fspath(path)
    warnings: list[str] = []
    fcs: dict[str, bytes] = {}
    embedded: list[str] = []
    missing: list[dict[str, Any]] = []
    members_by_sample: dict[str, str] = {}

    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if BUNDLE_DOC not in names:
            raise ValueError(
                f"{os.path.basename(path)} はワークシートでない"
                f"（ZIP だが {BUNDLE_DOC} が入っていない）")
        doc = migrate(json.loads(z.read(BUNDLE_DOC).decode("utf-8")))

        manifest: dict[str, Any] | None = None
        if BUNDLE_MANIFEST in names:
            try:
                m = json.loads(z.read(BUNDLE_MANIFEST).decode("utf-8"))
                manifest = m if isinstance(m, dict) else None
            except (ValueError, UnicodeDecodeError) as exc:
                warnings.append(f"{BUNDLE_MANIFEST} を読めない（{exc}）。"
                                "member 名から推測して続行する")
        else:
            warnings.append(f"{BUNDLE_MANIFEST} が無い。member 名から推測する")

        by_sid: dict[str, dict[str, Any]] = {}
        if manifest is not None:
            for r in manifest.get("samples") or []:
                if isinstance(r, dict) and isinstance(r.get("sample_id"), str):
                    by_sid[r["sample_id"]] = r

        used: set[str] = set()
        for s in doc.get("samples") or []:
            if not isinstance(s, dict):
                continue
            sid = s.get("id")
            if not isinstance(sid, str) or not sid:
                continue
            rec = by_sid.get(sid) or {}
            member = rec.get("member")
            if not (isinstance(member, str) and member in names):
                guess = _member_name(sid, set())
                member = guess if guess in names else None
            if member is None:
                if rec.get("embedded"):
                    warnings.append(
                        f"{sid}: 埋め込みのはずの {rec.get('member')!r} が ZIP に無い")
                missing.append({"sample_id": sid, "path": s.get("path")})
                continue
            used.add(member)
            members_by_sample[sid] = member
            data = z.read(member)
            got = hashlib.sha256(data).hexdigest()
            want = rec.get("sha256") or s.get("sha256")
            if isinstance(want, str) and want and got.lower() != want.lower():
                warnings.append(
                    f"{sid}: 埋め込み FCS の sha256 が記録と違う"
                    f"（{want[:12]}… -> {got[:12]}…）。"
                    "壊れているか差し替えられている")
            embedded.append(sid)
            if with_data:
                fcs[sid] = data

        for n in names:
            if n.startswith(BUNDLE_FCS_DIR + "/") and n not in used \
                    and not n.endswith("/"):
                warnings.append(f"ZIP 内の {n} はどのサンプルからも参照されていない")

    return {"doc": doc, "manifest": manifest, "fcs": fcs,
            "embedded": embedded, "missing": missing,
            "warnings": warnings, "members": names,
            "members_by_sample": members_by_sample}


def estimate_bundle(doc: dict[str, Any], sources: Any = None) -> dict[str, Any]:
    """保存前の見積り。**埋め込みあり / なしの 2 つのバイト数**を返す。

    FCS は無圧縮で入れるので、埋め込みありの数字は実測とほぼ一致する
    （JSON 側は deflate 後の実測を使う）。元 FCS は開かない（サイズだけ）。
    """
    text = dumps(doc)
    doc_raw = text.encode("utf-8")
    doc_z = _deflated_size(doc_raw)

    e_yes, _, w_yes = _bundle_entries(doc, sources, True)
    e_no, _, _ = _bundle_entries(doc, sources, False)
    m_yes = _manifest_text(_build_manifest(e_yes, True, w_yes)).encode("utf-8")
    m_no = _manifest_text(_build_manifest(e_no, False, [])).encode("utf-8")
    mz_yes = _deflated_size(m_yes)
    mz_no = _deflated_size(m_no)

    fcs_bytes = sum(int(r["bytes"] or 0) for r in e_yes if r["embedded"])
    members_yes = [(BUNDLE_DOC, doc_z), (BUNDLE_MANIFEST, mz_yes)] + \
        [(str(r["member"]), int(r["bytes"] or 0)) for r in e_yes if r["embedded"]]
    members_no = [(BUNDLE_DOC, doc_z), (BUNDLE_MANIFEST, mz_no)]

    samples = [{"sample_id": r["sample_id"], "path": r["path"],
                "bytes": r["bytes"], "source": r["source"],
                "available": r["source"] != "none",
                "note": r["note"]} for r in e_yes]
    missing = [{"sample_id": r["sample_id"], "path": r["path"],
                "detail": r["note"] or "元 FCS を読めない"}
               for r in e_yes if r["source"] == "none"]

    return {
        "embedded_bytes": _zip_size(members_yes),
        "referenced_bytes": _zip_size(members_no),
        "json_bytes": len(doc_raw),
        "fcs_bytes": fcs_bytes,
        "n_samples": len(samples),
        "n_embeddable": sum(1 for r in e_yes if r["embedded"]),
        "samples": samples,
        "missing": missing,
        "warnings": w_yes,
    }
