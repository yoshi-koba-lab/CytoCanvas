"""/api/workspace/* — ワークシートの保存・読込。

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
import zipfile
from typing import Any

from fastapi import APIRouter

from core import appdirs
from core import derived as core_derived
from core import bundle, workspace as core_ws, wscheck
from core.fcsfile import ByteSource
from core.hostile import clean_gate
from . import deps, fs, images
from .autosaver import get_autosaver
from .models import (WorkspaceEstimateRequest,
                     WorkspaceEstimateResponse, WorkspaceLoadRequest,
                     WorkspaceLoadResponse, WorkspaceSaveRequest,
                     WorkspaceSaveResponse)

router = APIRouter(prefix="/api/workspace", tags=["workspace"])

_PROV_OK = {"self", "file", "measured", "manual"}


def _comp_doc(comp: deps.CompState) -> dict[str, Any]:
    """補正の節。

    書類の provenance に書けるのは self/file/measured/manual だけ（古い版も読む）。
    誰も決めていないマス（画面では「未設定」）は manual と書き、位置を undecided に残す。
    """
    doc = comp.to_workspace()
    prov = doc.get("provenance")
    if isinstance(prov, list):
        doc["undecided"] = [[i, j] for i, row in enumerate(prov) for j, v in enumerate(row)
                            if v not in _PROV_OK]
        doc["provenance"] = [[v if v in _PROV_OK else "manual" for v in row] for row in prov]
    else:
        doc["provenance"] = None
    if doc.get("matrix") is None or doc.get("source") is None:
        doc["source"] = "none"
    return doc


def build_doc(name: str | None = None) -> dict[str, Any]:
    """現在のセッション状態を ワークスペース文書に落とす。"""
    store = deps.get_store()
    state = deps.get_state()
    doc = core_ws.new_document(name or state.name or "untitled")
    if state.created:
        doc["created"] = state.created

    comps = [state.comp, *(g.comp for g in state.groups if g.comp is not None)]
    controls_by_sample = {v: k for c in comps for k, v in (c.controls or {}).items()}
    unstained = {c.unstained for c in comps if c.unstained}

    samples = []
    for m in store.list():
        role = "sample"
        primary = None
        if m.sample_id in unstained:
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
            **({"dataset": m.dataset} if m.dataset else {}),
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

    # ★marker（ターゲット名）の持ち主は EventStore。ここでは写すだけ。
    #   name（$PnN = 色素名）は不変。
    global_markers = store.channel_targets()
    doc["channels"] = [
        {"name": n,
         "marker": global_markers.get(n),
         "display": state.displays.get(n),
         "range": state.ranges.get(n)}
        for n in store.known_channels()
    ]

    doc["compensation"] = _comp_doc(state.comp)
    doc["groups"] = [{**g.to_workspace(),
                      "compensation": _comp_doc(g.comp) if g.comp is not None else None}
                     for g in state.groups]

    doc["gates"] = [dict(g) for g in state.gate_list()]
    doc["layouts"] = list(state.layouts)
    doc["ui"] = dict(state.ui)
    if state.derived:
        doc["derived"] = list(state.derived)
    manual = {k: v for k, v in images.manual_sources().items() if store.has(k)}
    if manual:
        doc["ui"]["image_sources"] = manual
    else:
        doc["ui"].pop("image_sources", None)
    # ★保存する文書に ndarray / NaN を残さない（core.workspace.save が JSON にする）
    return deps.jsonable(doc)


def _dataset_of(s: dict[str, Any]) -> int:
    """1つの FCS に複数の測定が入っているときの番号（ふつうは 0）。"""
    v = s.get("dataset")
    return v if isinstance(v, int) and v >= 0 else 0


def _close_others(doc: dict[str, Any]) -> list[str]:
    """文書に無いサンプルと、同じ id で中身の違うサンプルを閉じる。

    ★サンプル id は起動ごとに s1, s2, … と振る。別のフォルダを開いたまま
      ワークシートを読むと、文書の s1 が「いま開いている別の s1」に当たり、
      **違うデータにゲートと補正が掛かる**。中身（sha256）で見分ける。
    """
    store = deps.get_store()
    want = {str(s.get("id")): (str(s.get("sha256") or "").lower(), _dataset_of(s))
            for s in doc.get("samples") or [] if isinstance(s, dict)}
    closed: list[str] = []
    for m in store.list():
        ref = want.get(m.sample_id)
        if ref is None or ref[1] != m.dataset or \
                (ref[0] and ref[0] != str(m.sha256).lower()):
            store.close(m.sample_id)
            closed.append(m.sample_id)
    return closed


def title_of(s: Any) -> str:
    """画面に出すサンプルの名前（store/session.ts の displayName と同じ）。``s`` は書類の中の1件か SampleMeta。"""
    get = s.get if isinstance(s, dict) else lambda k: getattr(s, "sample_id" if k == "id" else k)
    return str(get("tube_name") or os.path.basename(str(get("path") or "")) or get("id"))


def changed_note(title: str) -> str:
    return f"{title}: 保存した後に、元のファイルの中身が変わっています"


def apply_doc(doc: dict[str, Any], open_missing: bool = False,
              sources: dict[str, bundle.BundleMemberRef] | None = None,
              ) -> dict[str, Any]:
    """文書の内容をセッションに反映する（読込・自動保存からの復元）。

    ``sources`` は FCS の在り処（開いた ``.facsws`` の中の member）。**元ファイル
    より優先する**（自己完結ワークシート。元 FCS が到達不能でも開ける）。
    ★1本ずつ読む。全部を先にメモリへ載せると、実験1回分で数 GB になる。
      読み終えたバイトも抱えない（同じバイトはそのバンドルの中に在り、保存し直す
      ときは ZIP から ZIP へストリームで流せる）。

    ``open_missing=True``（画面からの読込）は**入れ替え**。いま開いている別の
    サンプルは閉じる。False は文書だけを当てる従来の動作。
    """
    store = deps.get_store()
    state = deps.get_state()
    report: dict[str, Any] = {"opened": [], "missing": [], "warnings": [],
                              "embedded": [], "already_loaded": [], "closed": [],
                              "changed": []}
    sources = sources or {}
    if open_missing:
        report["closed"] = _close_others(doc)

    loaded = {m.sample_id for m in store.list()}
    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid, path, title = s.get("id"), s.get("path"), title_of(s)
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
                    f"{title}: 開いているファイルの中身が、保存したときと違います")
            report["already_loaded"].append(sid)
            continue

        ref = sources.get(sid) or bundle.archive_ref(path, s.get("sha256"))
        if ref is not None and (sid in sources or open_missing):
            # ★path_label には元のパスを残す（保存し直したとき参照が変わらない）。
            label = path if isinstance(path, str) and path else f"{sid}.fcs"
            try:
                src = ByteSource.in_zip(ref.path, ref.member)
                meta = store.open_source(src, label, sid, dataset=_dataset_of(s))
            except Exception as exc:
                report["warnings"].append(
                    f"{title}: ワークシートに入っている FCS を読めません（{exc}）")
                # 元ファイルがあればそちらを開く（下へ続ける）
                if not (path and os.path.isfile(path)):
                    report["missing"].append({
                        "sample_id": sid, "path": path,
                        "detail": f"埋め込みが壊れている: {exc}"})
                    continue
            else:
                want = str(ref.sha256 or s.get("sha256") or "")
                if want and want.lower() != meta.sha256.lower():
                    report["warnings"].append(
                        f"{title}: ワークシートに入っている FCS の中身が、保存したときと違います")
                # ★バイト列は覚えない。バンドルの中の member を指すだけ。
                bundle.remember_source_ref(sid, ref.path, ref.member,
                                            meta.sha256, src.size)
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
            meta = store.open(path, sample_id=sid, dataset=_dataset_of(s))
            report["opened"].append(meta.sample_id)
            want = s.get("sha256")
            if isinstance(want, str) and want and want.lower() != meta.sha256.lower():
                report["changed"].append({"sample_id": sid, "path": path})
        except Exception as exc:
            report["warnings"].append(f"{title}: {path} を開けません（{exc}）")
            report["missing"].append({"sample_id": sid, "path": path,
                                      "detail": str(exc)})

    derived = doc.get("derived") or []
    state.set_derived(store, derived)                      # ゲートの軸になっていることがある
    for m in store.list():
        if any(m.sample_id in r["columns"] and not core_derived.fits(r, m) for r in derived):
            report["warnings"].append(
                f"{title_of(m)}: ファイルの中身が変わったので、UMAP・FlowSOM の値は使えません")
    with state.lock:
        state.epoch += 1
        state.name = doc.get("name") or state.name
        state.created = doc.get("created")
        state.gates.clear()
        for g in doc.get("gates") or []:
            state.gates[str(g["id"])] = clean_gate(g)
        state.displays.clear()
        state.ranges.clear()
        for c in doc.get("channels") or []:
            if c.get("display"):
                state.displays[c["name"]] = dict(c["display"])
            if c.get("range"):
                state.ranges[c["name"]] = [float(v) for v in c["range"]]
        state.roles = {s["id"]: {k: s.get(k) for k in
                                 ("role", "primary_channel", "include_in_analysis")}
                       for s in (doc.get("samples") or []) if s.get("id")}
        state.layouts = list(doc.get("layouts") or [])
        state.ui = dict(doc.get("ui") or {})
    images.restore_sources(store, state.ui.pop("image_sources", None))

    # チャネルのターゲット名（$PnN は不変）。古い文書はどちらのキーも無いので空になる。
    g_markers, per_markers = core_ws.channel_markers(doc)
    store.load_channel_labels(g_markers, per_markers)

    try:
        comp = deps.CompState.from_workspace(doc.get("compensation"))
        store.set_compensation(comp.matrix, comp.channels)
        with state.lock:
            comp.comp_key = store.common_key
            state.comp = comp
            known = {m.sample_id for m in store.list()}
            state.load_groups({**g, "samples": [s for s in g.get("samples") or [] if s in known]}
                              for g in doc.get("groups") or [])
            report["comp_key"] = state.apply_groups(store)
    except ValueError as exc:
        raise deps.bad_request("BAD_MATRIX", f"保存されていた補正行列を適用できない: {exc}")

    deps.sync_gate_parents(store, state)
    # ★ゲート・補正・ターゲット名を丸ごと差し替えたので undo 履歴は捨てる
    #   （session/open と同じ扱い）。残すと「読込前の状態」に戻ってしまい、
    #   ⌘Z 一回で読み込んだ内容が消える。
    report["history_cleared"] = deps.clear_history()
    return report


def _to_bundle_path(path: str) -> str:
    """``exp002.fcsws.json`` -> ``exp002.facsws``（``.json`` を剥がして付け直す）。"""
    stem = path
    if stem.lower().endswith(".json"):
        stem = stem[:-5]
    if stem.lower().endswith(".fcsws"):
        stem = stem[:-6]
    return stem + bundle.BUNDLE_EXT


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
        return "bundle", (path if ext else path + bundle.BUNDLE_EXT), ""
    if ext == ".json":
        if embed_explicit:
            new = _to_bundle_path(path)
            return "bundle", new, (
                f"FCS を埋め込むためファイル名を {os.path.basename(new)} にした"
                "（プレーン JSON にはイベントを入れられない）")
        return "json", path, ""
    if not ext:
        return "bundle", path + bundle.BUNDLE_EXT, ""
    return "bundle", path, ""


def _fallback_sources(doc: dict[str, Any]) -> dict[str, Any]:
    """元ファイルが到達不能なサンプルだけ、前回の埋め込みの**在り処**を渡す。

    ★到達できるファイルは**ディスクから読み直す**（メモリのコピーより
      「今のファイル」が正。中身が変わっていれば save_bundle が警告する）。
    ★返すのはバイト列とは限らない。バンドルから開いたものは
      :class:`core.bundle.BundleMemberRef` で、保存時にそこから流す。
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
        src = bundle.source_entry(sid, want if isinstance(want, str) else None) \
            or bundle.archive_ref(path, want)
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
    est = bundle.estimate_bundle(doc, sources=_fallback_sources(doc))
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
    given = os.path.abspath(os.path.expanduser(req.path))
    if os.path.isdir(given):
        # ★拡張子を足して「フォルダ名.facsws」を隣に作らない（頼んでいない場所に
        #   頼んでいない名前のファイルができる）
        raise deps.bad_request(
            "PATH_IS_DIRECTORY",
            f"保存先がフォルダになっている。ファイル名まで指定すること: {given}",
            path=given)
    doc = req.doc if req.doc is not None else build_doc(req.name)
    errors = wscheck.validate(doc)
    if errors:
        raise deps.bad_request("WORKSPACE_INVALID",
                               "ワークスペース文書がスキーマに合わない。", errors=errors)
    want_embed = req.want_embed
    fmt, path, note = _target_format(
        given, req.format,
        embed_explicit=req.embed_was_explicit and want_embed)
    d = os.path.dirname(path)
    if d and not os.path.isdir(d):
        raise deps.bad_request("DIR_NOT_FOUND", f"保存先ディレクトリが無い: {d}")

    out: dict[str, Any] = {"ok": True, "path": path, "format": fmt,
                           "lint": wscheck.lint(doc), "embed_fcs": want_embed,
                           "embedded": False, "embedded_samples": 0,
                           "embedded_sample_ids": [], "skipped": [],
                           "warnings": ([note] if note else [])}
    try:
        if fmt == "bundle":
            res = bundle.save_bundle(doc, path,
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
                    f"開けない。自己完結にするなら {bundle.BUNDLE_EXT} で保存すること")
    except (OSError, ValueError) as exc:
        # ValueError は dumps が NaN/Inf を見つけたとき（壊れた JSON を書かない）
        raise deps.bad_request("WRITE_FAILED",
                               f"保存に失敗した: {type(exc).__name__}: {exc}",
                               path=path)
    with state.lock:
        state.workspace_path = path
        state.workspace_embed = bool(out["embedded"])
        state.name = doc.get("name") or state.name
    if req.doc is None:
        get_autosaver().mark_saved()
        get_autosaver().flush()              # この直後に落ちても、ここから戻せるように
    out["bytes"] = os.path.getsize(path)
    fs.remember_worksheet(path)
    return deps.jsonable(out)


@router.post("/load", response_model=WorkspaceLoadResponse)
def load(req: WorkspaceLoadRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    path = os.path.abspath(os.path.expanduser(req.path))
    if not os.path.isfile(path):
        raise deps.not_found("PATH_NOT_FOUND", f"ファイルが無い: {req.path}")

    kind = bundle.container_kind(path)
    manifest: dict[str, Any] | None = None
    sources: dict[str, bundle.BundleMemberRef] = {}
    warnings: list[str] = []
    try:
        if kind == "bundle":
            b = bundle.read_bundle(path, with_data=False)
            doc = b["doc"]
            manifest = b["manifest"]
            sources = b["refs"]
            warnings = list(b["warnings"])
        elif kind == "zip":
            raise ValueError(
                f"ZIP だが {bundle.BUNDLE_DOC} が入っていない"
                "（.Experiment なら POST /api/bdimport で取り込むこと）")
        else:
            doc = core_ws.load(path)
    except (ValueError, OSError, KeyError, zipfile.BadZipFile) as exc:
        raise deps.bad_request("WORKSPACE_LOAD_FAILED",
                               f"読み込みに失敗した: {type(exc).__name__}: {exc}",
                               path=path)
    errors = wscheck.validate(doc)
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
        # ★いまの内容は消える。先に自動保存へ書き切っておく（戻れるように）
        get_autosaver().begin()
        applied_report = apply_doc(doc, open_missing=open_missing,
                                   sources=sources)
        # 落とされたファイルの写しには上書きさせない（元のファイルは変わらないので、
        # 保存したつもりになる）。次の保存で場所を聞く
        copy = appdirs.is_dropped(path)
        with state.lock:
            state.workspace_path = None if copy else path
            state.workspace_embed = bool(sources)
        get_autosaver().mark_saved()

    fs.remember_worksheet(path)

    restored = set(applied_report.get("embedded") or [])
    resolve = core_ws.resolve_samples(
        doc, store, just_opened=set(applied_report.get("opened") or []) - restored)
    missing = [dict(m) for m in (applied_report.get("missing") or [])]
    titles = {s.get("id"): title_of(s) for s in doc.get("samples") or [] if isinstance(s, dict)}
    for r in resolve:
        sid = r.get("sample_id")
        if sid in restored:
            continue          # 埋め込みから復元済み。元ファイルの状態は関係ない
        if r.get("status") == "changed":
            warnings.append(changed_note(titles.get(sid, sid)))
        elif r.get("status") == "missing" and not r.get("loaded") and not any(
                m.get("sample_id") == sid for m in missing):
            missing.append({"sample_id": sid, "path": r.get("path"),
                            "detail": r.get("detail")})
    warnings.extend(applied_report.get("warnings") or [])

    if doc.get("derived"):                    # 細胞ごとの値は、画面には要らない
        doc = {**doc, "derived": [core_derived.outline(r) for r in doc["derived"]]}
    return deps.jsonable({
        "doc": doc, "resolve": resolve, "lint": wscheck.lint(doc),
        "applied": bool(req.apply), "apply_report": applied_report,
        "comp_key": store.comp_key, "format": kind, "manifest": manifest,
        "embedded": bool(restored), "embedded_samples": len(restored),
        "embedded_sample_ids": sorted(restored),
        "missing": missing, "warnings": warnings,
    })
