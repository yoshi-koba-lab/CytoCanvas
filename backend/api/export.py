"""/api/export/* — イベントの CSV / FCS / 図（PDF）の書き出し。

★元ファイルは絶対に書き換えない。書き出しは常に別パス・別バイト列。
★大きな配列は JSON に載せず、そのままバイト列で返す。
"""

from __future__ import annotations

import csv
import io
import os
import urllib.parse
from typing import Any

import numpy as np
from fastapi import APIRouter, Response

from core import pdf as core_pdf
from core.version import NAME, VERSION
from . import deps
from . import fcswrite
from .models import ExportCsvRequest, ExportFcsRequest, ExportPdfRequest

router = APIRouter(prefix="/api/export", tags=["export"])


def _safe_name(s: str) -> str:
    """Content-Disposition に載せられる ASCII 名。

    ★`str.isalnum()` は日本語も True を返す。HTTP ヘッダは latin-1 しか通らないので、
      tube 名が日本語だと `UnicodeEncodeError` で 500 になる（書き出しが全滅する）。
      ここでは ASCII に落とし、本来の名前は :func:`_disposition` が
      `filename*`（RFC 5987）で別に送る。
    """
    return "".join(
        c if (c.isascii() and (c.isalnum() or c in "-_.")) else "_" for c in s)


def _disposition(name: str) -> str:
    """ASCII の ``filename`` と UTF-8 の ``filename*`` を両方付ける。

    ★拡張子は分けて扱う。名前ごと ``strip("_.")`` すると、日本語だけの名前
      （"全イベント.csv" → "_____.csv"）から拡張子まで削れて ``filename="csv"``
      になり、拡張子の無いファイルが落ちてくる。
    """
    base, dot, ext = name.rpartition(".")
    if not dot:
        base, ext = name, ""
    ascii_base = _safe_name(base).strip("_.") or "export"
    ascii_name = f"{ascii_base}.{_safe_name(ext)}" if ext else ascii_base
    utf8 = urllib.parse.quote(name, safe="")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8}"


# ---------------------------------------------------------------------------
# CSV（イベント）
# ---------------------------------------------------------------------------
@router.post("/csv")
def export_csv(req: ExportCsvRequest) -> Response:
    store = deps.get_store()
    state = deps.get_state()
    meta = deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    mask = deps.mask_for(store, state, req.sample_id, req.gate_id, comp_key)

    channels = req.channels or meta.channel_names
    for ch in channels:
        deps.require_channel(store, req.sample_id, ch)

    idx = np.flatnonzero(mask) if mask is not None else None
    if req.max_events is not None and req.max_events > 0:
        n_pop = len(idx) if idx is not None else meta.n_events
        if n_pop > req.max_events:
            sel = store.subsample(req.sample_id, req.max_events, mask=mask)
            idx = sel

    cols = []
    for ch in channels:
        if req.space == "raw":
            v = store.raw(req.sample_id)[:, store.channel_index(req.sample_id, ch)]
        else:
            v = store.column(req.sample_id, ch, comp_key)
        v = np.asarray(v, dtype=np.float64)
        if req.space == "display":
            spec = deps.display_spec_for(store, state, req.sample_id, ch, comp_key)
            v = np.asarray(deps.build_display(spec, None, lut=False).transform(v),
                           dtype=np.float64)
        cols.append(v if idx is None else v[idx])

    M = np.column_stack(cols) if cols else np.empty((0, 0))
    # ★見出しの既定は生の $PnN（下流のスクリプトを壊さない）。header="display" で
    #   "CD4 (APC-A)" になる。1サンプルぶんなので曖昧さは無い。
    head = ([store.channel_display(req.sample_id, ch) for ch in channels]
            if req.header == "display" else list(channels))
    buf = io.StringIO()
    # ★float32 を丸めずに往復させるには9桁要る（%.6g だと 262144 付近で 0.5 落ちる）
    np.savetxt(buf, M, delimiter=",", fmt="%.9g")
    body = buf.getvalue().replace("nan", "")               # 値の無い細胞は空欄
    if meta.plate is not None:                             # どのウェルに分けた細胞か
        head = ["Well", *head]
        body = "".join(f"{w},{row}\n" for w, row in zip(meta.plate.names(idx), body.splitlines()))
    top = io.StringIO()
    csv.writer(top, lineterminator="\n").writerow(head)
    body = top.getvalue() + body

    fn = f"{meta.tube_name or req.sample_id}"
    if req.gate_id:
        fn += f"_{req.gate_id}"
    fn += f"_{req.space}.csv"
    return Response(content=body, media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": _disposition(fn),
                             "X-Rows": str(M.shape[0]),
                             "X-Comp-Key": comp_key})


# ---------------------------------------------------------------------------
# CSV（統計）
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# 図（PDF）。図を組み立てるのは画面（frontend/src/layout/）で、ここは PDF にするだけ
# ---------------------------------------------------------------------------
@router.post("/pdf")
def export_pdf(req: ExportPdfRequest) -> Response:
    try:
        body = core_pdf.render(req.model_dump(), creator=f"{NAME} {VERSION}")
    except core_pdf.SceneError as exc:
        raise deps.bad_request("BAD_SCENE", str(exc))
    return Response(content=body, media_type="application/pdf",
                    headers={"Content-Disposition": _disposition(f"{req.title or 'figure'}.pdf")})


# ---------------------------------------------------------------------------
# FCS3.1
# ---------------------------------------------------------------------------
@router.post("/fcs")
def export_fcs(req: ExportFcsRequest) -> Response:
    store = deps.get_store()
    state = deps.get_state()
    meta = deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)
    mask = deps.mask_for(store, state, req.sample_id, req.gate_id, comp_key)

    names = req.channels or meta.channel_names
    for ch in names:
        deps.require_channel(store, req.sample_id, ch)
    idx_cols = [store.channel_index(req.sample_id, ch) for ch in names]

    src = store.analysis(req.sample_id, comp_key) if req.apply_comp \
        else store.raw(req.sample_id)
    M = src.block(idx_cols, None if mask is None else np.flatnonzero(mask))
    M[np.isnan(M)] = 0.0                      # 計算で作った列の、値の無い細胞（値は必ず正）

    ch_meta = {c.name: c for c in meta.channels}
    chans = fcswrite.channels_from_meta([ch_meta[n] for n in names])

    comp_key = store.key_for(req.sample_id, comp_key)       # このサンプルに掛かっている行列
    S, sp_names = deps.matrix_for_key(store, comp_key)
    extra: dict[str, Any] = {
        "$FIL": os.path.basename(meta.path),
        "$CYT": meta.keywords.get("$CYT", ""),
        "$DATE": meta.keywords.get("$DATE", ""),
        "$BTIM": meta.keywords.get("$BTIM", ""),
        "$ETIM": meta.keywords.get("$ETIM", ""),
        "$TIMESTEP": meta.keywords.get("$TIMESTEP", ""),
        "GUID": meta.guid or "",
        "TUBE NAME": meta.tube_name or "",
        "EXPORT SOURCE": f"{NAME} {VERSION}",
    }
    # ★元ファイルは名前だけ書く。フルパスにはユーザ名やフォルダ名が入っていて、
    #   書き出した FCS を人に渡すと一緒に渡ってしまう。
    comment = [f"exported by {NAME} from {os.path.basename(meta.path)}"]
    if req.gate_id:
        comment.append(f"gate={req.gate_id} ({state.gates.get(req.gate_id, {}).get('name')})"
                       f" n={M.shape[0]}")
    spill = None
    if req.apply_comp and S is not None:
        # ★補正済みのデータに行列を残すと読み手が二重補正する。$SPILLOVER は書かない。
        comment.append(f"COMPENSATION APPLIED (comp_key={comp_key}, "
                       f"TRUE = OBS @ inv(S), row=source/col=detector)")
        comment.append("spillover matrix intentionally omitted: data is already compensated")
        extra["CYTOCANVAS COMP KEY"] = comp_key
    elif S is not None:
        comment.append(f"uncompensated values; $SPILLOVER = comp_key {comp_key}")
        keep = [n for n in sp_names if n in names]
        if len(keep) == len(sp_names):
            spill = (list(sp_names), S)
    else:
        comment.append("uncompensated values; no spillover matrix set")
    extra["$COMMENT"] = ". ".join(comment)

    body = fcswrite.write_fcs(M, chans, extra_text=extra, spillover=spill)
    fn = (f"{meta.tube_name or req.sample_id}"
          + (f"_{req.gate_id}" if req.gate_id else "")
          + ("_comp" if req.apply_comp and S is not None else "") + ".fcs")
    return Response(content=body, media_type="application/octet-stream",
                    headers={"Content-Disposition": _disposition(fn),
                             "X-Events": str(M.shape[0]),
                             "X-Comp-Key": comp_key,
                             "X-Comp-Applied": str(bool(req.apply_comp and S is not None))})
