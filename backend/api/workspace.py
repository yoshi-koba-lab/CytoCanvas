"""/api/workspace/* — ワークシートの保存・読込（§5.6 / §6）。

2 つの容器を扱う。

``*.facsws``（既定）
    ZIP。``worksheet.json`` + ``manifest.json`` + ``fcs/<sample_id>.fcs``。
    元 FCS を丸ごと同梱するので、**FCS ファイルが 1 つも無くても開ける**。
    ``embed_fcs=false`` なら ``fcs/`` を書かず、元パスと sha256 だけ残す。

``*.json``
    従来のプレーン JSON（参照 + sha256 のみ）。後方互換のため読み書きとも維持。
"""

from __future__ import annotations

import os
from typing import Any

import numpy as np
from fastapi import APIRouter

from core import comp as core_comp
from core import workspace as core_ws
from . import deps, fs
from .models import (WorkspaceDocResponse, WorkspaceEstimateRequest,
                     WorkspaceEstimateResponse, WorkspaceLoadRequest,
                     WorkspaceLoadResponse, WorkspaceSaveRequest,
                     WorkspaceSaveResponse)

router = APIRouter(prefix="/api/workspace", tags=["workspace"])

_PROV_OK = {"self", "file", "measured", "manual"}


def _clean_provenance(prov: Any) -> Any:
    """§6 の provenance は self/file/measured/manual のみ。それ以外は manual に寄せる。"""
    if not isinstance(prov, list):
        return None
    return [[(v if v in _PROV_OK else "manual") for v in row] for row in prov]


def build_doc(name: str | None = None) -> dict[str, Any]:
    """現在のセッション状態を §6 のワークスペース文書に落とす。"""
    store = deps.get_store()
    state = deps.get_state()
    doc = core_ws.new_document(name or state.name or "untitled")
    if state.created:
        doc["created"] = state.created

    controls_by_sample = {v: k for k, v in (state.comp.controls or {}).items()}

    samples = []
    for m in store.list():
        role = "sample"
        primary = None
        if state.comp.unstained and m.sample_id == state.comp.unstained:
            role = "unstained"
        elif m.sample_id in controls_by_sample:
            role = "single_stain"
            primary = controls_by_sample[m.sample_id]
        override = state.roles.get(m.sample_id) or {}
        role = override.get("role", role)
        primary = override.get("primary_channel", primary)
        # サンプル別のターゲット名の上書き（無ければキー自体を出さない）
        per_sample_markers = store.channel_targets(m.sample_id)
        samples.append({
            "id": m.sample_id,
            "path": m.path,
            "sha256": m.sha256,
            "data_md5": m.data_md5,
            "fcs_guid": m.guid,
            "tube_name": m.tube_name,
            "role": role,
            "primary_channel": primary,
            "n_events": int(m.n_events),
            "duplicate_of": m.duplicate_of,
            "include_in_analysis": bool(override.get(
                "include_in_analysis", m.duplicate_of is None)),
            **({"channel_markers": per_sample_markers}
               if per_sample_markers else {}),
        })
    doc["samples"] = samples

    # ★marker（ターゲット名）の持ち主は EventStore（§4.4）。ここでは写すだけ。
    #   name（$PnN = 色素名）は不変。
    global_markers = store.channel_targets()
    doc["channels"] = [
        {"name": n,
         "marker": global_markers.get(n),
         "display": state.displays.get(n),
         "range": None}
        for n in store.known_channels()
    ]

    comp = state.comp.to_workspace()
    comp["provenance"] = _clean_provenance(comp.get("provenance"))
    if comp.get("matrix") is None and comp.get("source") not in ("none", None):
        comp["source"] = "none"
    if comp.get("source") is None:
        comp["source"] = "none"
    doc["compensation"] = comp

    doc["gates"] = [dict(g) for g in state.gate_list()]
    doc["layouts"] = list(state.layouts)
    doc["ui"] = dict(state.ui)
    # ★保存する文書に ndarray / NaN を残さない（core.workspace.save は json.dumps する）
    return deps.jsonable(doc)


def apply_doc(doc: dict[str, Any], open_missing: bool = False,
              embedded: dict[str, bytes] | None = None,
              bundle_path: str | None = None,
              members: dict[str, str] | None = None) -> dict[str, Any]:
    """文書の内容をセッションに反映する（読込時）。

    ``embedded`` があれば **元ファイルより優先して**そのバイト列から復元する
    （自己完結ワークシート。元 FCS が到達不能でも開ける）。

    ``bundle_path`` / ``members`` は ``embedded`` の出どころ（今開いた
    ``.facsws`` とその member 名）。★これが分かるときは元バイトを**抱えない**。
    同じバイトはそのバンドルの中に在り、保存し直すときは ZIP から ZIP へ
    ストリームで流せる（``core.workspace.remember_source_ref``）。
    """
    store = deps.get_store()
    state = deps.get_state()
    report: dict[str, Any] = {"opened": [], "missing": [], "warnings": [],
                              "embedded": [], "already_loaded": []}
    embedded = embedded or {}

    loaded = {m.sample_id for m in store.list()}
    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid, path = s.get("id"), s.get("path")
        if not sid:
            continue
        if sid in loaded:
            # 既に載っている。中身が違うなら黙って使わず警告する。
            try:
                cur = store.meta(sid).sha256
            except KeyError:
                cur = None
            want = s.get("sha256")
            if isinstance(want, str) and want and isinstance(cur, str) and \
                    cur.lower() != want.lower():
                report["warnings"].append(
                    f"{sid}: 既に開いているデータが保存時と違う"
                    f"（{want[:12]}… -> {cur[:12]}…）")
            report["already_loaded"].append(sid)
            continue

        data = embedded.get(sid)
        if data is not None:
            # ★path_label には元のパスを残す（保存し直したとき参照が変わらない）。
            label = path if isinstance(path, str) and path else f"{sid}.fcs"
            try:
                meta = store.open_bytes(data, path_label=label, sample_id=sid)
            except Exception as exc:
                report["warnings"].append(
                    f"{sid}: 埋め込みの FCS を解析できない ({exc})")
                report["missing"].append({"sample_id": sid, "path": path,
                                          "detail": f"埋め込みが壊れている: {exc}"})
                continue
            member = (members or {}).get(sid)
            if bundle_path and isinstance(member, str) and member:
                # ★バイト列は覚えない。バンドルの中の member を指すだけ。
                core_ws.remember_source_ref(sid, bundle_path, member,
                                            meta.sha256, len(data))
            else:
                # 後ろにファイルが無い経路（.Experiment 由来など）はやむを得ず抱える
                core_ws.remember_source(sid, data)
            report["opened"].append(meta.sample_id)
            report["embedded"].append(meta.sample_id)
            continue

        if not open_missing:
            continue
        if not path or not os.path.isfile(path):
            report["missing"].append({"sample_id": sid, "path": path,
                                      "detail": "ファイルが見つからない"})
            continue
        try:
            meta = store.open(path, sample_id=sid)
            report["opened"].append(meta.sample_id)
        except Exception as exc:
            report["warnings"].append(f"{sid}: {path} を開けない ({exc})")
            report["missing"].append({"sample_id": sid, "path": path,
                                      "detail": str(exc)})

    with state.lock:
        state.name = doc.get("name") or state.name
        state.created = doc.get("created")
        state.gates.clear()
        for g in doc.get("gates") or []:
            state.gates[str(g["id"])] = dict(g)
        state.displays.clear()
        for c in doc.get("channels") or []:
            if c.get("display"):
                state.displays[c["name"]] = dict(c["display"])
        state.roles = {s["id"]: {k: s.get(k) for k in
                                 ("role", "primary_channel", "include_in_analysis")}
                       for s in (doc.get("samples") or []) if s.get("id")}
        state.layouts = list(doc.get("layouts") or [])
        state.ui = dict(doc.get("ui") or {})

    # チャネルのターゲット名（$PnN は不変）。古い文書はどちらのキーも無いので空になる。
    g_markers, per_markers = core_ws.channel_markers(doc)
    store.load_channel_labels(g_markers, per_markers)

    comp = doc.get("compensation") or {}
    names = list(comp.get("channels") or [])
    mat = comp.get("matrix")
    if mat is not None and names:
        S = np.asarray(mat, dtype=np.float64)
        qc = core_comp.validate_matrix(S, names)
        try:
            key = store.set_compensation(S, names)
        except ValueError as exc:
            raise deps.bad_request("BAD_MATRIX",
                                   f"保存されていた補正行列を適用できない: {exc}")
        with state.lock:
            state.comp = deps.CompState(
                comp_key=key, channels=names, matrix=S.tolist(),
                source=comp.get("source", "manual"), notes=comp.get("notes", ""),
                provenance=comp.get("provenance"),
                qc=deps.jsonable(comp.get("qc") or qc),
                controls=dict(comp.get("controls") or {}),
                unstained=comp.get("unstained"),
                estimate_params=comp.get("estimate_params"))
        report["comp_key"] = key
    else:
        store.set_compensation(None, [])
        with state.lock:
            state.comp = deps.CompState(comp_key=store.comp_key, source="none",
                                        notes=comp.get("notes", ""))
        report["comp_key"] = store.comp_key

    deps.sync_gate_parents(store, state)
    # ★ゲート・補正・ターゲット名を丸ごと差し替えたので undo 履歴は捨てる
    #   （session/open と同じ扱い）。残すと「読込前の状態」に戻ってしまい、
    #   ⌘Z 一回で読み込んだ内容が消える。
    report["history_cleared"] = deps.clear_history()
    return report


@router.get("/doc", response_model=WorkspaceDocResponse)
def current_doc() -> Any:
    doc = build_doc()
    return deps.jsonable({"doc": doc, "errors": core_ws.validate(doc),
                          "lint": core_ws.lint(doc)})


@router.post("/validate", response_model=WorkspaceDocResponse)
def validate_doc(doc: dict[str, Any]) -> Any:
    errors = core_ws.validate(doc)
    return deps.jsonable({"doc": doc, "errors": errors,
                          "lint": core_ws.lint(doc) if not errors else []})


def _to_bundle_path(path: str) -> str:
    """``exp002.fcsws.json`` -> ``exp002.facsws``（``.json`` を剥がして付け直す）。"""
    stem = path
    if stem.lower().endswith(".json"):
        stem = stem[:-5]
    if stem.lower().endswith(".fcsws"):
        stem = stem[:-6]
    return stem + core_ws.BUNDLE_EXT


def _target_format(path: str, fmt: str,
                   embed_explicit: bool = False) -> tuple[str, str, str]:
    """``(実際に書く形式, 正規化したパス, 注意書き)``。

    ``auto`` は拡張子で決める。``.json`` はプレーン JSON（既存の
    ``*.fcsws.json`` を壊さない）、拡張子が無ければ ``.facsws`` を足す。

    ★例外: ``.json`` なのに**埋め込みを明示された**ときは ZIP に切り替えて
      拡張子を ``.facsws`` に直す。プレーン JSON にイベントは入らないので、
      黙って参照のみで保存すると「FCS を消したら開けない」罠になる。
    """
    ext = os.path.splitext(path)[1].lower()
    if fmt == "json":
        return "json", path, ""
    if fmt == "bundle":
        return "bundle", (path if ext else path + core_ws.BUNDLE_EXT), ""
    if ext == ".json":
        if embed_explicit:
            new = _to_bundle_path(path)
            return "bundle", new, (
                f"FCS を埋め込むためファイル名を {os.path.basename(new)} にした"
                "（プレーン JSON にはイベントを入れられない）")
        return "json", path, ""
    if not ext:
        return "bundle", path + core_ws.BUNDLE_EXT, ""
    return "bundle", path, ""


def _fallback_sources(doc: dict[str, Any]) -> dict[str, Any]:
    """元ファイルが到達不能なサンプルだけ、前回の埋め込みの**在り処**を渡す。

    ★到達できるファイルは**ディスクから読み直す**（メモリのコピーより
      「今のファイル」が正。中身が変わっていれば save_bundle が警告する）。
    ★返すのはバイト列とは限らない。バンドルから開いたものは
      :class:`core.workspace.BundleMemberRef` で、保存時にそこから流す。
    """
    out: dict[str, Any] = {}
    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid, path = s.get("id"), s.get("path")
        if not isinstance(sid, str) or not sid:
            continue
        if isinstance(path, str) and path and os.path.isfile(path):
            continue
        want = s.get("sha256")
        src = core_ws.source_entry(sid, want if isinstance(want, str) else None)
        if src is not None:
            out[sid] = src
    return out


@router.post("/estimate", response_model=WorkspaceEstimateResponse)
def estimate(req: WorkspaceEstimateRequest | None = None) -> Any:
    """保存前の見積り（埋め込みあり／なしのバイト数）。保存ダイアログ用。

    元 FCS は**開かない**（サイズだけ見る）ので大きなセッションでも一瞬で返る。
    """
    r = req or WorkspaceEstimateRequest()
    doc = r.doc if r.doc is not None else build_doc(r.name)
    est = core_ws.estimate_bundle(doc, sources=_fallback_sources(doc))
    # 画面側が読むキー名も同じ値で入れておく（呼ぶ側の別名解決に頼らない）
    est["bytes_embedded"] = est["embedded_bytes"]
    est["bytes_linked"] = est["referenced_bytes"]
    if r.path:
        fmt, path, note = _target_format(
            os.path.abspath(os.path.expanduser(r.path)), "auto",
            embed_explicit=True)
        est = {**est, "format": fmt, "path": path}
        if note:
            est["warnings"] = list(est["warnings"]) + [note]
    return deps.jsonable(est)


@router.get("/estimate", response_model=WorkspaceEstimateResponse)
def estimate_get(embed: bool | None = None, path: str | None = None) -> Any:
    """``?embed=`` は受けるが無視する（**両方の数字**を必ず返すため）。"""
    return estimate(WorkspaceEstimateRequest(path=path))


@router.post("/save", response_model=WorkspaceSaveResponse)
def save(req: WorkspaceSaveRequest) -> Any:
    state = deps.get_state()
    doc = req.doc if req.doc is not None else build_doc(req.name)
    errors = core_ws.validate(doc)
    if errors:
        raise deps.bad_request("WORKSPACE_INVALID",
                               "ワークスペース文書がスキーマに合わない。", errors=errors)
    want_embed = req.want_embed
    fmt, path, note = _target_format(
        os.path.abspath(os.path.expanduser(req.path)), req.format,
        embed_explicit=req.embed_was_explicit and want_embed)
    d = os.path.dirname(path)
    if d and not os.path.isdir(d):
        raise deps.bad_request("DIR_NOT_FOUND", f"保存先ディレクトリが無い: {d}")

    out: dict[str, Any] = {"ok": True, "path": path, "format": fmt,
                           "lint": core_ws.lint(doc), "embed_fcs": want_embed,
                           "embedded": False, "embedded_samples": 0,
                           "embedded_sample_ids": [], "skipped": [],
                           "warnings": ([note] if note else [])}
    try:
        if fmt == "bundle":
            res = core_ws.save_bundle(doc, path,
                                      sources=_fallback_sources(doc),
                                      embed_fcs=want_embed)
            ids = list(res["embedded"])
            out.update({"embedded": bool(want_embed and ids),
                        "embedded_samples": len(ids),
                        "embedded_sample_ids": ids,
                        "skipped": res["skipped"],
                        "warnings": out["warnings"] + res["warnings"],
                        "manifest": res["manifest"]})
        else:
            core_ws.save(doc, path)
            if want_embed:
                out["warnings"].append(
                    "拡張子が .json なのでプレーン JSON で保存した"
                    "（FCS は埋め込んでいない）。元ファイルを移動・削除すると"
                    f"開けない。自己完結にするなら {core_ws.BUNDLE_EXT} で保存すること")
    except (OSError, ValueError) as exc:
        # ValueError は dumps が NaN/Inf を見つけたとき（壊れた JSON を書かない）
        raise deps.bad_request("WRITE_FAILED",
                               f"保存に失敗した: {type(exc).__name__}: {exc}",
                               path=path)
    with state.lock:
        state.workspace_path = path
        state.name = doc.get("name") or state.name
    out["bytes"] = os.path.getsize(path)
    fs.remember(path)          # 保存先を「最近使った場所」に積む
    return deps.jsonable(out)


@router.post("/load", response_model=WorkspaceLoadResponse)
def load(req: WorkspaceLoadRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    path = os.path.abspath(os.path.expanduser(req.path))
    if not os.path.isfile(path):
        raise deps.not_found("PATH_NOT_FOUND", f"ファイルが無い: {req.path}")

    kind = core_ws.container_kind(path)
    manifest: dict[str, Any] | None = None
    embedded_data: dict[str, bytes] = {}
    embedded_members: dict[str, str] = {}
    warnings: list[str] = []
    try:
        if kind == "bundle":
            b = core_ws.read_bundle(path)
            doc = b["doc"]
            manifest = b["manifest"]
            embedded_data = b["fcs"]
            embedded_members = b["members_by_sample"]
            warnings = list(b["warnings"])
        elif kind == "zip":
            raise ValueError(
                f"ZIP だが {core_ws.BUNDLE_DOC} が入っていない"
                "（.Experiment なら POST /api/bdimport で取り込むこと）")
        else:
            doc = core_ws.load(path)
    except (ValueError, OSError, KeyError) as exc:
        raise deps.bad_request("WORKSPACE_LOAD_FAILED",
                               f"読み込みに失敗した: {type(exc).__name__}: {exc}",
                               path=path)
    errors = core_ws.validate(doc)
    if errors:
        raise deps.bad_request("WORKSPACE_INVALID",
                               "読み込んだ文書がスキーマに合わない。", errors=errors)

    # ZIP ワークシートは「開くもの」なので、埋め込みが無いサンプルも
    # 既定で元パスから開きにいく。旧来のプレーン JSON は従来どおり開かない。
    open_missing = req.open_missing
    if open_missing is None:
        open_missing = (kind == "bundle")

    applied_report: dict[str, Any] = {}
    if req.apply:
        applied_report = apply_doc(doc, open_missing=open_missing,
                                   embedded=embedded_data,
                                   bundle_path=path if kind == "bundle" else None,
                                   members=embedded_members)
        with state.lock:
            state.workspace_path = path

    fs.remember(path)          # 読み込んだ場所を「最近使った場所」に積む

    resolve = core_ws.resolve_samples(doc, store)
    restored = set(applied_report.get("embedded") or [])
    missing = [dict(m) for m in (applied_report.get("missing") or [])]
    for r in resolve:
        sid = r.get("sample_id")
        if sid in restored:
            continue          # 埋め込みから復元済み。元ファイルの状態は関係ない
        if r.get("status") == "changed":
            warnings.append(
                f"{sid}: 元ファイルの中身が保存時と違う（{r.get('detail')}）")
        elif r.get("status") == "missing" and not any(
                m.get("sample_id") == sid for m in missing):
            missing.append({"sample_id": sid, "path": r.get("path"),
                            "detail": r.get("detail")})
    warnings.extend(applied_report.get("warnings") or [])
    if missing:
        names = "、".join(str(m.get("sample_id")) for m in missing)
        warnings.append(f"元 FCS が見つからないサンプル: {names}"
                        "（開けたものだけで続行した）")

    return deps.jsonable({
        "doc": doc, "resolve": resolve, "lint": core_ws.lint(doc),
        "applied": bool(req.apply), "apply_report": applied_report,
        "comp_key": store.comp_key, "format": kind, "manifest": manifest,
        "embedded": bool(restored), "embedded_samples": len(restored),
        "embedded_sample_ids": sorted(restored),
        "missing": missing, "warnings": warnings,
    })
