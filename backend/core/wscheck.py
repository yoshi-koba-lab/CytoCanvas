"""ワークシートの文書（core/workspace.py の形）の検査。

``validate`` は直さないと使えないもの（エラー）、``lint`` は気をつけるもの（知らせるだけ）を返す。
★知らないキーはエラーにしない。新しい版が書いた文書を、古い版で開いて保存しても、
  中身が減らないようにするため。
"""

from __future__ import annotations

import math
from typing import Any

from .derived import problems as derived_problems
from .gating import GROUP_PREFIX, SHAPE_KEYS
from .workspace import WORKSPACE_VERSION

GATE_TYPES = ("rect", "polygon", "ellipse", "range", "quadrant", "boolean", "events")
SAMPLE_ROLES = ("sample", "unstained", "single_stain", "fmo")
COMP_SOURCES = ("file_spillover", "measured", "merged", "manual", "none")
DISPLAY_TYPES = ("logicle", "asinh", "linear", "log", "hyperlog")
PROVENANCE_VALUES = ("self", "file", "measured", "manual")

_TOP_KEYS = ("version", "created", "modified", "name", "samples", "channels",
             "compensation", "groups", "gates", "layouts", "ui", "derived")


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
    elif t in ("logicle", "hyperlog"):
        M, W, A = spec.get("M"), spec.get("W"), spec.get("A", 0.0)
        for k, v in (("M", M), ("W", W), ("A", A)):
            if not _is_finite(v):
                errors.append(f"{where}.{k}: 有限の数値でない ({v!r})")
                return
        M, W, A = float(M), float(W), float(A)
        # logicle の定義域制約。M=4.5 なら W の上限は 2.25
        if M <= 0:
            errors.append(f"{where}.M: 正でない ({M})")
        if W < 0 or (t == "hyperlog" and W == 0):
            errors.append(f"{where}.W: {'正でない' if t == 'hyperlog' else '負'} ({W})")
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


def _check_compensation(comp: Any, w: str, sample_ids: set[str], e: list[str]) -> None:
    """補正ブロック（共通のもの・グループのもの）の構造。"""
    if comp is None:
        return
    if not isinstance(comp, dict):
        e.append(f"{w}: オブジェクトでない")
        return
    src = comp.get("source")
    if src not in COMP_SOURCES:
        e.append(f"{w}.source: {COMP_SOURCES} のいずれかでない ({src!r})")
    chs = comp.get("channels")
    if not isinstance(chs, list) or not all(isinstance(x, str) for x in chs):
        e.append(f"{w}.channels: 文字列配列でない（行/列順の定義）")
        chs = []
    n = len(chs)
    if n and len(set(chs)) != n:
        e.append(f"{w}.channels: 重複がある")
    mat = comp.get("matrix")
    if src == "none" and mat is None:
        pass
    elif not isinstance(mat, list) or len(mat) != n:
        e.append(f"{w}.matrix: {n}×{n} の配列でない")
    else:
        for i, row in enumerate(mat):
            if not isinstance(row, list) or len(row) != n:
                e.append(f"{w}.matrix[{i}]: 長さ {n} の配列でない")
                continue
            for j, v in enumerate(row):
                if not _is_finite(v):
                    e.append(f"{w}.matrix[{i}][{j}]: "
                             f"有限の数値でない ({v!r})")
    ori = comp.get("orientation")
    if ori != "row=source,col=detector":
        e.append(f"{w}.orientation: "
                 "'row=source,col=detector' でない "
                 f"({ori!r})。向きは必ず明示すること")
    prov = comp.get("provenance")
    if prov is not None:
        if not isinstance(prov, list) or len(prov) != n:
            e.append(f"{w}.provenance: {n}×{n} の配列でない")
        else:
            for i, row in enumerate(prov):
                if not isinstance(row, list) or len(row) != n:
                    e.append(f"{w}.provenance[{i}]: "
                             f"長さ {n} の配列でない")
                    continue
                for j, v in enumerate(row):
                    if v not in PROVENANCE_VALUES:
                        e.append(f"{w}.provenance[{i}][{j}]: "
                                 f"{PROVENANCE_VALUES} のいずれかでない ({v!r})")
    ctrls = comp.get("controls")
    if ctrls is not None:
        if not isinstance(ctrls, dict):
            e.append(f"{w}.controls: オブジェクトでない")
        else:
            for k, v in ctrls.items():
                if v is not None and v not in sample_ids:
                    e.append(f"{w}.controls[{k!r}]: "
                             f"未定義のサンプル ({v!r})")
    uns = comp.get("unstained")
    if uns is not None and uns not in sample_ids:
        e.append(f"{w}.unstained: 未定義のサンプル ({uns!r})")
    unset = comp.get("undecided")
    if unset is not None and not (isinstance(unset, list) and all(
            isinstance(c, list) and len(c) == 2 and all(isinstance(k, int) and 0 <= k < n for k in c)
            for c in unset)):
        e.append(f"{w}.undecided: [行, 列] の並びでない")
    roles = comp.get("roles")
    if roles is not None:
        if not isinstance(roles, dict) or not all(isinstance(v, str) for v in roles.values()):
            e.append(f"{w}.roles: {{サンプル: 文字列}} でない")
        else:
            e.extend(f"{w}.roles: 未定義のサンプル ({k!r})" for k in roles if k not in sample_ids)


def _check_groups(groups: Any, sample_ids: set[str], e: list[str]) -> None:
    if groups is None:
        return
    if not isinstance(groups, list):
        e.append(f"groups: 配列でない ({type(groups).__name__})")
        return
    seen: set[str] = set()
    for i, g in enumerate(groups):
        w = f"groups[{i}]"
        if not isinstance(g, dict):
            e.append(f"{w}: オブジェクトでない")
            continue
        if not isinstance(g.get("id"), str) or not g["id"] or g["id"] in seen:
            e.append(f"{w}.id: 空でない一意の文字列でない ({g.get('id')!r})")
        else:
            seen.add(g["id"])
        if not isinstance(g.get("name"), str):
            e.append(f"{w}.name: 文字列でない ({g.get('name')!r})")
        members = g.get("samples") or []
        if not isinstance(members, list) or not all(isinstance(x, str) for x in members):
            e.append(f"{w}.samples: 文字列の配列でない")
        _check_compensation(g.get("compensation"), f"{w}.compensation", sample_ids, e)


def validate(doc: Any) -> list[str]:
    """スキーマ検証。エラー文字列のリスト（空なら妥当）。

    構造・型・参照整合だけを見る。補正行列の**中身**の妥当性
    （対角=1 / 特異 / ノイズ増幅）は ``core.comp.validate_matrix`` の担当で、
    ここでは判定しない。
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

    e.extend(derived_problems(doc.get("derived")))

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

    # --- compensation / groups -----------------------------------------
    _check_compensation(doc.get("compensation"), "compensation", sample_ids, e)
    _check_groups(doc.get("groups"), sample_ids, e)

    # --- gates ---------------------------------------------------------
    gate_ids: set[str] = set()
    group_ids = {g["id"] for g in doc.get("groups") or []
                 if isinstance(g, dict) and isinstance(g.get("id"), str)}
    if isinstance(gates, list):
        for i, g in enumerate(gates):
            if isinstance(g, dict) and isinstance(g.get("id"), str) and g["id"]:
                if g["id"] in gate_ids:
                    e.append(f"gates[{i}].id: 重複 ({g['id']!r})")
                gate_ids.add(g["id"])
        for i, g in enumerate(gates):
            _check_gate(g, i, gate_ids, sample_ids, group_ids, e)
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
                group_ids: set[str], e: list[str]) -> None:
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
                 "ゲート頂点は必ず analysis space に置く")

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
    elif gtype == "events":
        ev = g.get("events")
        if not isinstance(ev, list) or not all(type(v) is int and v >= 0 for v in ev):
            e.append(f"{w}.events: イベント番号の配列でない")
        if not isinstance(g.get("applies_to"), list) or len(g["applies_to"]) > 1:
            e.append(f"{w}.applies_to: 選んだ細胞の集団は、1つのサンプルのもの")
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

    only = g.get("only_group")
    if only is not None and only not in group_ids:
        e.append(f"{w}.only_group: 未定義のグループ ({only!r})")

    variants = g.get("variants")
    if variants is not None:
        if not isinstance(variants, dict):
            e.append(f"{w}.variants: オブジェクトでない ({type(variants).__name__})")
        else:
            for key, shape in variants.items():
                at = f"{w}.variants[{key}]"
                if key not in sample_ids and \
                        (key[:len(GROUP_PREFIX)] != GROUP_PREFIX
                         or key[len(GROUP_PREFIX):] not in group_ids):
                    e.append(f"{at}: 未定義のサンプル・グループ")
                if not isinstance(shape, dict):
                    e.append(f"{at}: オブジェクトでない ({type(shape).__name__})")
                    continue
                bad: list[str] = []            # その形にしたゲートとして、正しいか
                _check_gate({**{k: v for k, v in g.items()
                                if k not in ("variants", "only_group", "applies_to", *SHAPE_KEYS)},
                             **shape},
                            i, gate_ids, sample_ids, group_ids, bad)
                e.extend(b.replace(w, at, 1) for b in bad)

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
                     "hist", "hist1d", "histogram", "plate", "heat")
"""``kind`` の既知の値。**知らない値はエラーにしない**（:func:`lint` が報告する）。
UI 側の語彙が増えたときに保存できなくなる方が損なので。"""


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
    layers = t.get("layers")
    if layers is not None and not (isinstance(layers, list) and all(isinstance(v, dict) for v in layers)):
        e.append(f"{tw}.layers: オブジェクトの配列でない ({layers!r})")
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
                    gate_ids: set[str] | None = None,
                    check_refs: bool = True) -> list[str]:
    """レイアウト1つを単体で検証する（保存前チェック用）。

    ``sample_ids`` / ``gate_ids`` を渡すと参照整合も見る。空集合を渡した場合は
    サンプル参照の照合だけ省く（セッションに何も読み込まれていない状況）。

    ``check_refs=False`` は構造だけを見る。画面の状態を預かるときに使う:
    消したゲートを指すタイルが1枚残っているだけで配置を全部断ると、
    保存したワークシートから配置が丸ごと抜ける。
    """
    e: list[str] = []
    if not isinstance(layout, dict):
        return [f"{where}: オブジェクトでない ({type(layout).__name__})"]
    sids = set(sample_ids or ())
    gids = set(gate_ids or ())
    lid = layout.get("id")
    if lid is not None and (not isinstance(lid, str) or not lid):
        e.append(f"{where}.id: 非空の文字列でない ({lid!r})")
    _check_layout_extras(layout, where, sids, gids, e, check_refs)
    plots = layout.get("plots")
    if plots is not None:
        if not isinstance(plots, list):
            e.append(f"{where}.plots: 配列でない")
        else:
            for j, p in enumerate(plots):
                _check_tile(p, f"{where}.plots[{j}]", sids, gids, e, check_refs)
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
                     "なぜその行列を採ったかは必ず忘れるので書くこと")
    for g in doc.get("gates") or []:
        if isinstance(g, dict) and g.get("comp_key") is None and \
                g.get("type") not in ("boolean", "events"):
            notes.append(f"gates[{g.get('id')!r}].comp_key が未設定。"
                         "補正行列を変えたときに警告を出せない")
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
