"""/api/session/* — ファイル/フォルダを開く・一覧・破棄・メモリ。

★元ファイルは読み取り専用でしか触らない。
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import numpy as np
from fastapi import APIRouter, Request

from core import appdirs
from core import autosave as core_autosave
from core import cellview
from core import comp as core_comp
from core import history as core_history
from core import bundle, wscheck
from . import deps, fs, groups, images
from .autosaver import get_autosaver
from .models import (ChannelLabelsPutRequest, ChannelLabelsResponse,
                     ClientStateRequest, OkResponse,
                     SamplesResponse, SessionOpenRequest, SessionOpenResponse,
                     SessionScanRequest, SessionScanResponse,
                     SessionStatusResponse, SessionUploadResponse, StartResponse)

router = APIRouter(prefix="/api/session", tags=["session"])

#: チャネルのターゲット名（マーカー名）。$PnN は不変で別名だけ持つ。
channels_router = APIRouter(prefix="/api/channels", tags=["channels"])

#: .lmd は Beckman Coulter の FCS（同じ測定が粗い版と細かい版の2つ入っている）
FCS_EXTS = (".fcs", ".lmd")

#: フォルダを探す時間の上限（秒）。ディスク全体を選んだときに延々と待たせない。
SCAN_SECONDS = 30.0


def _collect(paths: list[str], recursive: bool) -> list[str]:
    """パス列（ファイル/ディレクトリ混在）から FCS のリストを作る。"""
    out: list[str] = []
    deadline = time.monotonic() + SCAN_SECONDS
    for p in paths:
        ap = os.path.abspath(os.path.expanduser(p))
        if os.path.isdir(ap):
            if recursive:
                for root, _dirs, files in os.walk(ap):
                    if time.monotonic() > deadline:
                        raise deps.bad_request(
                            "FOLDER_TOO_LARGE",
                            f"フォルダが大きすぎて探し終わらない: {ap}"
                            "（FCS のある、もっと内側のフォルダを選ぶこと）", path=ap)
                    # ★抽出画像のフォルダ（<FCS名>_images_…）には潜らない。中身は
                    #   1万件ごとのサブフォルダに数十万枚の TIFF で、FCS は無い。
                    _dirs[:] = sorted((d for d in _dirs if not d.startswith(".")
                                       and not cellview.is_image_folder_name(d)),
                                      key=fs.natural_key)
                    for f in sorted(files, key=fs.natural_key):
                        if f.lower().endswith(FCS_EXTS) and not f.startswith("."):
                            out.append(os.path.join(root, f))
            else:
                for f in sorted(os.listdir(ap), key=fs.natural_key):
                    fp = os.path.join(ap, f)
                    if os.path.isfile(fp) and f.lower().endswith(FCS_EXTS) \
                            and not f.startswith("."):
                        out.append(fp)
        elif os.path.isfile(ap):
            if ap.lower().endswith(".experiment"):
                raise deps.bad_request(
                    "USE_BDEXPERIMENT_IMPORT",
                    f"{p} は .Experiment（OPC/ZIP）。"
                    "POST /api/import/bdexperiment を使うこと。")
            out.append(ap)
        else:
            raise deps.not_found("PATH_NOT_FOUND", f"パスが存在しない: {p}")
    # 重複パスを除きつつ順序を保つ
    seen: set[str] = set()
    uniq = []
    for p in out:
        if p not in seen:
            seen.add(p)
            uniq.append(p)
    return uniq


#: オンラインのみのファイルを先に取り寄せる係。1本ずつ順に開くと、待ち時間が
#: 本数ぶん積み上がるため。
_prefetcher = ThreadPoolExecutor(max_workers=4, thread_name_prefix="prefetch")


def _touch_file(path: str) -> None:
    """先頭だけ読む。クラウドにだけ在るファイルは、これで中身が落ちてくる。"""
    try:
        with open(path, "rb") as fh:
            fh.read(1)
    except OSError:
        pass                                  # 開くときに理由を出す


@router.post("/scan", response_model=SessionScanResponse)
def scan(req: SessionScanRequest) -> Any:
    """開くことになる FCS を並べる（読み込みはしない）。

    画面はこの一覧を1本ずつ開く。途中経過を出せて、読めないファイルが
    1本あっても残りを開ける。
    """
    files = _collect(req.paths, req.recursive)
    if not files:
        raise deps.bad_request("NO_FCS_FOUND", "指定した場所に .fcs が無い。",
                               paths=req.paths, recursive=req.recursive)
    out = []
    for p in files:
        try:
            st = os.stat(p)
        except OSError:
            out.append({"path": p, "name": os.path.basename(p)})
            continue
        away = fs.is_online_only(st)
        out.append({"path": p, "name": os.path.basename(p),
                    "size": int(st.st_size), "online_only": away})
        if away:
            _prefetcher.submit(_touch_file, p)
    for p in req.paths:
        fs.remember(p)
    return deps.jsonable({"files": out})


#: 画面に落として開けるもの
DROP_EXTS = FCS_EXTS + (".facsws", ".json", ".experiment")


@router.post("/upload", response_model=SessionUploadResponse)
async def upload(request: Request, name: str) -> Any:
    """ブラウザの画面に落とされたファイルの中身を受け取り、写しを置く。

    ブラウザはファイルの在り処を教えないので、開くには中身をもらうしかない。
    中身が同じなら同じ場所に置く（落とすたびに増えない）。
    """
    base = os.path.basename(name.replace("\\", "/"))
    if base.startswith(".") or not base.lower().endswith(DROP_EXTS):
        raise deps.bad_request("UNKNOWN_FILE_TYPE", f"開けない種類のファイル: {base}")
    root = appdirs.dropped_dir()
    digest = hashlib.sha256()
    size = 0
    tmp = ""
    try:
        os.makedirs(root, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=root)
        with os.fdopen(fd, "wb") as fh:
            async for chunk in request.stream():
                digest.update(chunk)
                fh.write(chunk)
                size += len(chunk)
        folder = os.path.join(root, digest.hexdigest()[:16])
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, base)
        os.replace(tmp, path)
        tmp = ""
    except OSError as exc:
        raise deps.bad_request("UPLOAD_FAILED", f"{base} を取り込めない: {exc.strerror or exc}")
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)
    return {"path": path, "size": size}


def with_channel_labels(store: deps.EventStore, sample_id: str,
                        d: dict[str, Any]) -> dict[str, Any]:
    """``to_dict()`` の channels[] にターゲット名を**足す**（既存キーは触らない）。

    ★``name``（$PnN = 色素名 / 検出器名）は変えない。読める軸ラベルを作るための
      ``target`` / ``display`` を追加するだけ。
    """
    labels = store.resolved_labels(sample_id)
    for c in d.get("channels") or []:
        lab = labels.get(c.get("name"))
        if lab:
            c["target"] = lab["target"]
            c["display"] = lab["display"]
            c["target_source"] = lab["source"]
    return d


#: 補正状態の判定に使うイベント数。格子に乗るかどうかは一部を見れば分かる。
_COMP_STATE_EVENTS = 50_000
#: (sample_id, data_md5) -> 判定。中身が同じなら結果も同じ。
_comp_states: dict[tuple[str, str], dict[str, Any]] = {}


def compensation_state(store: deps.EventStore, sample_id: str) -> dict[str, Any]:
    """量子化格子テストによる補正状態の判定。"""
    meta = deps.require_sample(store, sample_id)
    key = (sample_id, meta.data_md5)
    res = _comp_states.get(key)
    if res is None:
        fluor = [c.index for c in meta.channels if c.is_fluor and c.main]
        if fluor:
            part = store.raw(sample_id).block(fluor, slice(0, _COMP_STATE_EVENTS))
            res = core_comp.detect_compensation_state(
                part, list(range(len(fluor))), meta.keywords)
        else:
            res = {"state": "unknown", "evidence": "蛍光チャネルが無い"}
        res["sample_id"] = sample_id
        if len(_comp_states) > 512:
            _comp_states.clear()
        _comp_states[key] = res
    return dict(res)


@router.post("/open", response_model=SessionOpenResponse)
def open_samples(req: SessionOpenRequest) -> Any:
    """FCS を読み込む。ディレクトリを渡すと中の *.fcs を全部開く。"""
    store = deps.get_store()
    files = _collect(req.paths, req.recursive)
    if not files:
        raise deps.bad_request("NO_FCS_FOUND",
                               "指定パスに .fcs が見つからない。",
                               paths=req.paths, recursive=req.recursive)

    opened: list[str] = []
    skipped: list[dict[str, Any]] = []
    samples: list[dict[str, Any]] = []
    warnings: list[str] = []
    by_path: dict[str, list[Any]] = {}
    for m in store.list():
        by_path.setdefault(m.path, []).append(m)

    for path in files:
        sid = (req.sample_ids or {}).get(path)
        if not req.reload and path in by_path:
            # ★同じフォルダを2回開いてもサンプルが二重に増えないようにする
            for meta in by_path[path]:
                d = with_channel_labels(store, meta.sample_id,
                                        meta.to_dict(include_keywords=False))
                d["compensation_state"] = compensation_state(store, meta.sample_id)
                d["already_open"] = True
                samples.append(d)
                skipped.append({"path": path, "reason": "already_open",
                                "sample_id": meta.sample_id})
            continue
        try:
            metas = store.open_all(path, sample_id=sid)
        except FileNotFoundError:
            raise deps.not_found("PATH_NOT_FOUND", f"ファイルが無い: {path}")
        except Exception as exc:                      # パース失敗は原因を返す
            raise deps.bad_request(
                "FCS_PARSE_FAILED",
                f"{os.path.basename(path)} のパースに失敗した: "
                f"{type(exc).__name__}: {exc}", path=path)

        for meta in metas:
            if meta.duplicate_of and req.skip_duplicates:
                store.close(meta.sample_id)
                skipped.append({"path": path, "reason": "duplicate",
                                "duplicate_of": meta.duplicate_of})
                continue

            d = with_channel_labels(store, meta.sample_id,
                                    meta.to_dict(include_keywords=False))
            try:
                d["compensation_state"] = compensation_state(store, meta.sample_id)
            except Exception as exc:                      # 判定失敗で読み込みは壊さない
                d["compensation_state"] = {"state": "unknown",
                                           "evidence": f"判定に失敗: {exc}"}
            samples.append(d)
            opened.append(meta.sample_id)
            if meta.n_datasets > 1 and meta.dataset == 0:
                warnings.append(f"{os.path.basename(path)} には {meta.n_datasets} 回分の測定が"
                                "入っているので、別々のサンプルとして開いた")
            for w in meta.warnings:
                msg = f"{meta.sample_id} ({meta.tube_name or os.path.basename(path)}): {w}"
                if msg not in warnings:
                    warnings.append(msg)
            if meta.duplicate_of:
                warnings.append(
                    f"{meta.sample_id} は {meta.duplicate_of} と DATA が完全一致（二重エクスポート）。"
                    "統計の母数から外すこと")

    # ★新しくサンプルを開いたら履歴は捨てる（前のセッションの状態に戻せてしまう
    #   のを防ぐ）。既に開いているファイルを開き直しただけなら残す。
    if opened:
        groups.assign_panels(store, deps.get_state(), opened)
        deps.clear_history()

    # 読み込みに成功した場所を「最近使った場所」に積む（画面のプルダウン用）。
    if req.remember:
        for p in req.paths:
            fs.remember(p)

    first_state = samples[0]["compensation_state"] if samples else None
    return deps.jsonable({
        "samples": samples,
        "compensation_state": first_state,
        "opened": opened,
        "skipped": skipped,
        "warnings": warnings,
        **groups.payload(store, deps.get_state()),
    })


@router.get("/samples", response_model=SamplesResponse)
def list_samples(include_keywords: bool = False) -> Any:
    store = deps.get_store()
    samples = []
    for m in store.list():
        d = with_channel_labels(store, m.sample_id,
                                m.to_dict(include_keywords=include_keywords))
        try:
            d["compensation_state"] = compensation_state(store, m.sample_id)
        except Exception as exc:                      # 判定できなくても一覧は出す
            d["compensation_state"] = {"state": "unknown",
                                       "evidence": f"判定に失敗: {exc}"}
        samples.append(d)
    return deps.jsonable({"samples": samples, **groups.payload(store, deps.get_state())})


@router.get("/samples/{sample_id}")
def get_sample(sample_id: str, include_keywords: bool = True) -> Any:
    store = deps.get_store()
    meta = deps.require_sample(store, sample_id)
    d = with_channel_labels(store, sample_id,
                            meta.to_dict(include_keywords=include_keywords))
    d["compensation_state"] = compensation_state(store, sample_id)
    return deps.jsonable(d)


@router.delete("/samples/{sample_id}", response_model=OkResponse)
def close_sample(sample_id: str) -> Any:
    store = deps.get_store()
    deps.require_sample(store, sample_id)
    store.close(sample_id)
    groups.forget_sample(store, deps.get_state(), sample_id)
    return deps.jsonable({"ok": True, "closed": sample_id,
                          "remaining": [m.sample_id for m in store.list()],
                          **groups.payload(store, deps.get_state())})


@router.get("/state")
def session_state(request: Request) -> Any:
    """UI 復帰用: 画面を開き直したときに要るもの全部（イベントの数値以外）。"""
    store = deps.get_store()
    state = deps.get_state()
    with state.lock:
        ui = dict(state.ui)
        body = {
            "name": state.name,
            "workspace_path": state.workspace_path,
            "samples": [m.sample_id for m in store.list()],
            "gates": state.gate_list(),
            "displays": dict(state.displays),
            "ranges": dict(state.ranges),
            "layouts": list(state.layouts),
            "active_layout": ui.get("active_layout"),
            "ui": ui,
            "compensation": state.comp.to_workspace(),
            "memory": store.memory_report(),
            **groups.payload(store, state),
        }
    body["status"] = get_autosaver().status(request.headers.get("x-page"))
    return deps.jsonable(body)


@router.get("/status", response_model=SessionStatusResponse)
def session_status(request: Request) -> Any:
    return deps.jsonable(get_autosaver().status(request.headers.get("x-page")))


def _client_part(state: Any) -> str:
    """画面が預けた中身のうち、書類として残るもの（見ている場所は含めない）。"""
    ui = {k: v for k, v in state.ui.items() if k not in core_autosave.VOLATILE_UI}
    return json.dumps([state.layouts, state.displays, state.ranges, ui],
                      sort_keys=True, default=str)


@router.put("/client", response_model=SessionStatusResponse)
def put_client_state(req: ClientStateRequest, request: Request) -> Any:
    """画面だけが持つ状態（配置・軸・見た目）を預かる。履歴には積まない。

    ★これが無いと、ブラウザを再読込しただけで配置と軸の設定が消える
      （ゲートと補正はサーバにあるが、配置は保存を押すまで届いていなかった）。
    """
    from .plot import upsert_layout

    state = deps.get_state()
    if req.displays is not None:
        displays = {ch: spec.model_dump(exclude_none=True)
                    for ch, spec in req.displays.items()}
        for spec in displays.values():
            deps.build_display(spec, None, lut=False)      # 妥当性だけ確認
    ranges: dict[str, list[float]] | None = None
    if req.ranges is not None:
        ranges = {}
        for ch, (lo, hi) in req.ranges.items():
            if not (np.isfinite(lo) and np.isfinite(hi) and lo < hi):
                raise deps.bad_request("BAD_RANGE", f"{ch} の軸範囲が不正: [{lo}, {hi}]")
            ranges[ch] = [float(lo), float(hi)]
    with state.lock:
        before = _client_part(state)
        if req.layout is not None:
            upsert_layout(req.layout, activate=True, check_refs=False)
        if req.displays is not None:
            state.displays = displays
        if ranges is not None:
            state.ranges = ranges
        for k, v in (req.ui or {}).items():
            if v is None:
                state.ui.pop(k, None)
            else:
                state.ui[k] = v
        # 開いただけの画面が同じ内容を送ってきたとき、ほかの画面を読み直させない
        request.state.same = _client_part(state) == before
    saver = get_autosaver()
    # ★開いてから先に、ゲートや補正が変わっていたら受け付けない（その変更まで保存済みになる）。
    #   サーバの履歴は、サンプルやワークシートを開くたびに空になる。
    if req.baseline and not deps.get_history().can_undo:
        saver.mark_saved()
    else:
        saver.touch()                    # この応答の「未保存」に、いまの変更を反映する
    return deps.jsonable(saver.status(request.headers.get("x-page")))


# ---------------------------------------------------------------------------
# 開始画面と、自動保存からの復元
# ---------------------------------------------------------------------------
@router.get("/start", response_model=StartResponse)
def start_info() -> Any:
    """前回の続き（自動保存）・最近のワークシート・最近のフォルダ。"""
    cur = get_autosaver().session_id
    worksheets = fs.recent_worksheets()
    return deps.jsonable({
        "save_dir": fs.default_save_dir(),
        "autosaves": [a for a in core_autosave.listing() if a["id"] != cur],
        "worksheets": [{"path": p, "name": os.path.basename(p),
                        "folder": os.path.dirname(p), "exists": os.path.isfile(p)}
                       for p in worksheets],
        "folders": [{"path": p, "name": os.path.basename(p.rstrip(os.sep)) or p,
                     "exists": os.path.isdir(p)} for p in fs.recent()],
    })


@router.post("/autosaves/{autosave_id}/restore")
def restore_autosave(autosave_id: str, request: Request) -> Any:
    """自動保存した状態に戻す。以後の自動保存は同じファイルに続ける。"""
    from .workspace import apply_doc, changed_note, title_of

    try:
        rec = core_autosave.read(autosave_id)
    except FileNotFoundError:
        raise deps.not_found("AUTOSAVE_NOT_FOUND",
                             f"自動保存が見つからない: {autosave_id}")
    except (OSError, ValueError) as exc:
        raise deps.bad_request("AUTOSAVE_BROKEN", f"自動保存を読めない: {exc}")
    doc = rec["doc"]
    errors = wscheck.validate(doc)
    if errors:
        raise deps.bad_request("WORKSPACE_INVALID",
                               "自動保存の中身がスキーマに合わない。", errors=errors)
    sources = {}
    for sid, r in (rec.get("sources") or {}).items():
        try:
            ref = bundle.BundleMemberRef(r["path"], r["member"],
                                          r.get("sha256") or "", r.get("bytes") or 0)
        except (KeyError, TypeError):
            continue
        if not ref.probe()[1]:                   # まだ読める
            sources[str(sid)] = ref

    saver = get_autosaver()
    saver.begin(autosave_id)
    report = apply_doc(doc, open_missing=True, sources=sources)
    state = deps.get_state()
    path = rec.get("workspace_path")
    with state.lock:
        state.workspace_path = path if isinstance(path, str) else None
        # ★次の上書き保存で使う。違うと、FCS ごと保存したものが、中身の無いものに置き換わる。
        #   記録の無い古い自動保存では None（画面が拡張子から決める）。
        embed = rec.get("workspace_embed")
        state.workspace_embed = embed if path and isinstance(embed, bool) else None
    if rec.get("unsaved"):
        saver.touch()                    # この応答の「未保存」に反映する
    else:
        saver.mark_saved()
    warnings = report["warnings"] + [changed_note(title_of(deps.get_store().meta(c["sample_id"])))
                                     for c in report["changed"]]
    return deps.jsonable({
        "ok": True, "missing": report["missing"], "warnings": warnings,
        "opened": report["opened"],
        "status": saver.status(request.headers.get("x-page"))})


@router.delete("/autosaves/{autosave_id}", response_model=OkResponse)
def delete_autosave(autosave_id: str) -> Any:
    if not core_autosave.valid_id(autosave_id):
        raise deps.bad_request("AUTOSAVE_BAD_ID", f"id が不正: {autosave_id!r}")
    if autosave_id == get_autosaver().session_id:
        raise deps.conflict("AUTOSAVE_IN_USE", "いま使っている自動保存は消せない。")
    return deps.jsonable({"ok": core_autosave.delete(autosave_id)})


@router.post("/reset", response_model=OkResponse)
def reset(close_samples: bool = False) -> Any:
    """ゲート・補正メタ・表示設定を初期化する。close_samples=true ならデータも破棄。"""
    store = deps.get_store()
    state = deps.get_state()
    get_autosaver().begin()              # ★消える前に、いまの分を書き切る
    with state.lock:
        state.reset()
        state.set_derived(store, [])
        store.set_compensation(None, [])
        store.clear_channel_labels()
        if close_samples:
            store.clear()
            images.reset_all()
        deps.clear_history()             # ★初期化したら履歴も捨てる
    return deps.jsonable({"ok": True, "comp_key": store.comp_key,
                          "n_samples": len(store.list())})


# ---------------------------------------------------------------------------
# チャネルのターゲット名（マーカー名）
#
# ★このパネルの FCS は $PnS が $PnN と同じ値（"APC-A"）で、抗体のターゲット名が
#   入っていない。軸が "APC-A" のままでは読めないので、ユーザが "CD4" と
#   付けられるようにする。**色素名（$PnN）は変更できない。**
# ---------------------------------------------------------------------------
def channel_labels_payload(store: deps.EventStore) -> dict[str, Any]:
    return {
        "global": store.channel_targets(),
        "per_sample": store.per_sample_channel_targets(),
        "resolved": {m.sample_id: store.resolved_labels(m.sample_id)
                     for m in store.list()},
        "channels": store.known_channels(),
    }


def _check_global_channel(store: deps.EventStore, ch: str) -> None:
    """セッション既定のキー検証。1本も読み込んでいないときは素通し。"""
    known = store.known_channels()
    if known and ch not in known:
        raise deps.bad_request(
            "UNKNOWN_CHANNEL",
            f"チャネル {ch!r} は読み込み済みのどのサンプルにも無い（$PnN で指定すること）。",
            available=known)


@channels_router.get("/labels", response_model=ChannelLabelsResponse)
def get_channel_labels() -> Any:
    """{global, per_sample, resolved, channels} を返す。"""
    return deps.jsonable(channel_labels_payload(deps.get_store()))


@channels_router.put("/labels", response_model=ChannelLabelsResponse)
def put_channel_labels(req: ChannelLabelsPutRequest) -> Any:
    """ターゲット名を更新する。既定は部分更新、空文字で削除、replace で全置換。"""
    store = deps.get_store()

    global_upd: dict[str, str] = dict(req.global_targets or {})
    per_upd: dict[str, dict[str, str]] = {
        str(k): dict(v or {}) for k, v in (req.per_sample or {}).items()}

    if req.channel is not None:
        ch = str(req.channel)
        if not ch:
            raise deps.bad_request("BAD_CHANNEL", "channel が空文字。")
        if req.sample_id is None:
            global_upd[ch] = req.target or ""
        else:
            per_upd.setdefault(str(req.sample_id), {})[ch] = req.target or ""
    elif req.target is not None:
        raise deps.bad_request("MISSING_CHANNEL",
                               "target を渡すなら channel も要る。")

    if (req.channel is None and req.global_targets is None
            and req.per_sample is None):
        raise deps.bad_request(
            "NOTHING_TO_UPDATE",
            "更新内容が無い。channel/target か global か per_sample を渡すこと。")

    # 1チャネルずつの対話編集は厳しく見る（UI は読み込み済みのサンプルしか出さないので、
    # 未知の sample_id / チャネルはタイプミス）。
    if req.channel is not None and req.sample_id is not None:
        meta = deps.require_sample(store, str(req.sample_id))
        if str(req.channel) not in set(meta.channel_names):
            raise deps.bad_request(
                "UNKNOWN_CHANNEL",
                f"チャネル {req.channel!r} は {req.sample_id} に無い（$PnN で指定すること）。",
                available=meta.channel_names)

    for ch in global_upd:
        _check_global_channel(store, ch)

    unknown_samples: list[str] = []
    for sid, upd in per_upd.items():
        if not store.has(sid):
            # ★クライアントが持っている全量をまとめて同期する用途では、いま開いて
            #   いないサンプルの分も 404 にせず預かる（開き直したときに効く）。
            #   ただしワークスペースに載るのは読み込み済みサンプルの分だけなので、
            #   気付けるように返り値の unknown_samples で報告する。
            unknown_samples.append(sid)
            for ch in upd:
                _check_global_channel(store, ch)
            continue
        names = set(store.meta(sid).channel_names)
        for ch in upd:
            if ch not in names:
                raise deps.bad_request(
                    "UNKNOWN_CHANNEL",
                    f"チャネル {ch!r} は {sid} に無い（$PnN で指定すること）。",
                    available=store.meta(sid).channel_names)

    # ★記録フック（undo 用）。検証を全部通ってから、書き換える直前に積む。
    #   sync=true（クライアントの状態の押し上げ）はユーザ操作ではないので積まない。
    #   積むと、ブラウザを開くたびに「押しても意味の無い段」が1つ増える。
    if not req.sync:
        touched = sorted({*global_upd, *(ch for upd in per_upd.values() for ch in upd)})
        only_sample = (str(req.sample_id) if req.channel is not None
                       and req.sample_id is not None else None)
        deps.record_change(core_history.target_label(touched, only_sample))

    if req.replace and req.global_targets is not None:
        store.set_channel_targets(global_upd, None, replace=True)
    elif global_upd:
        store.set_channel_targets(global_upd, None)

    if req.replace and req.per_sample is not None:
        # ★per_sample を丸ごと置き換える（リクエストに無いサンプルの上書きは消える）
        for sid in store.per_sample_channel_targets():
            if sid not in per_upd:
                store.set_channel_targets({}, sid, replace=True)
    for sid, upd in per_upd.items():
        store.set_channel_targets(upd, sid, replace=req.replace)

    out = channel_labels_payload(store)
    out["unknown_samples"] = unknown_samples
    return deps.jsonable(out)
