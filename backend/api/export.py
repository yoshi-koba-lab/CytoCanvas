"""/api/export/* — CSV / PNG / 統計CSV / FCS の書き出し（§5.6）。

★元ファイルは絶対に書き換えない。書き出しは常に別パス・別バイト列（罠 R14）。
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

from core import binning as core_binning
from core.store import format_channel_display
from . import deps
from . import fcswrite
from .models import (ExportCsvRequest, ExportFcsRequest, ExportPngRequest,
                     ExportStatsRequest, GridRequest, StatsRequest)
from .plot import build_grid
from .stats import collect_rows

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


def _resolve_cmap(cmap: str, reverse: bool, background: str
                  ) -> tuple[int, int, int]:
    """配色名を検証し、実際に使う背景 RGB を返す。

    未知の配色は **400 で弾く**（黙って flowjo に落とすと、画面と書き出しの色が
    食い違っていることに気付けない ＝ 今回直したバグそのもの）。
    """
    try:
        core_binning.colormap_lut(cmap, reverse=reverse)
        return core_binning.resolve_background(cmap, background)
    except ValueError as exc:
        raise deps.bad_request("BAD_COLORMAP", str(exc),
                               known=core_binning.colormap_ids())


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
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(head)
    # ★float32 を丸めずに往復させるには9桁要る（%.6g だと 262144 付近で 0.5 落ちる）
    np.savetxt(buf, M, delimiter=",", fmt="%.9g")
    body = buf.getvalue()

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
@router.post("/stats")
def export_stats(req: ExportStatsRequest) -> Response:
    sreq = StatsRequest(sample_ids=req.sample_ids, gate_ids=req.gate_ids,
                        channels=req.channels, comp_key=req.comp_key,
                        use_display_for_gmfi=True, include_root=req.include_root)
    res = collect_rows(sreq)
    rows = res["rows"]
    labels = res.get("channel_labels") or {}

    stat_keys = ["n", "median", "mean", "rcv", "gmfi", "pct_negative", "pct_saturated"]
    channels: list[str] = []
    for r in rows:
        for ch in r.get("channels", {}):
            if ch not in channels:
                channels.append(ch)

    prefix, ambiguous = _stats_channel_headers(channels, rows, labels)

    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    head = ["sample_id", "tube_name", "gate_id", "name", "parent",
            "n", "pct_parent", "pct_total"]
    for ch in channels:
        head += [f"{prefix[ch]}:{k}" for k in stat_keys]
        if ch in ambiguous:
            head.append(f"{ch}:target")
    w.writerow(head)

    for r in rows:
        line = [r.get("sample_id"), r.get("tube_name"), r.get("gate_id"),
                r.get("name"), r.get("parent"), r.get("n"),
                _fmt(r.get("pct_parent")), _fmt(r.get("pct_total"))]
        for ch in channels:
            s = (r.get("channels") or {}).get(ch) or {}
            line += [_fmt(s.get(k)) for k in stat_keys]
            if ch in ambiguous:
                line.append(s.get("target") or "")
        w.writerow(line)

    return Response(content=buf.getvalue(),
                    media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="stats.csv"',
                             "X-Rows": str(len(rows)),
                             "X-Comp-Key": res["comp_key"]})


def _stats_channel_headers(channels: list[str], rows: list[dict],
                           labels: dict) -> tuple[dict[str, str], set[str]]:
    """統計CSV のチャネル列見出しを決める。

    - サンプル間でターゲット名が一致（かつ非空）… ``"CD4 (APC-A)"``
    - ターゲット名が無い … ``"APC-A"``（**今までと1バイトも変わらない**）
    - サンプルによって違う（PerCP-Cy5.5 が CD45 と CD11b）… 見出しは $PnN のままにし、
      ``"PerCP-Cy5.5-A:target"`` 列を足して行ごとの実際のターゲット名を載せる。
      ★1つの見出しに2つの意味を持たせない。
    """
    sids = [r.get("sample_id") for r in rows]
    prefix: dict[str, str] = {}
    ambiguous: set[str] = set()
    for ch in channels:
        seen = {(labels.get(sid) or {}).get(ch, {}).get("target", "")
                for sid in sids if ch in (labels.get(sid) or {})}
        seen.discard("")
        if len(seen) == 1:
            prefix[ch] = format_channel_display(ch, next(iter(seen)))
        else:
            prefix[ch] = ch
            if len(seen) > 1:
                ambiguous.add(ch)
    return prefix, ambiguous


def _fmt(v: Any) -> Any:
    if v is None:
        return ""
    if isinstance(v, float):
        if not np.isfinite(v):
            return ""
        return f"{v:.6g}"
    return v


# ---------------------------------------------------------------------------
# PNG（論文 fig 用。サーバ側で焼く。通常の描画はクライアント canvas）
# ---------------------------------------------------------------------------
@router.post("/png")
def export_png(req: ExportPngRequest) -> Response:
    try:
        from PIL import Image, ImageDraw
    except ImportError:                      # pragma: no cover
        raise deps.bad_request("PILLOW_MISSING",
                               "PNG 書き出しには pillow が要る（pip install pillow）")
    # ★フォントはページ書き出しと同じ選び方をする（export_page._font）。
    #   ImageFont.load_default は上付き（10³）を持たず .notdef の□になるので、
    #   これを使うと軸ラベルが画面と食い違う（'10³' が '10K' になる）。
    from .export_page import _font, _font_has_superscript, _has_cjk

    # ★配色は密度を作る前に検証する（14種の外を渡されたら 400。黙って flowjo に
    #   落とすと「画面と PNG の色が違う」という今回のバグに逆戻りする）。
    bg_rgb = _resolve_cmap(req.cmap, req.reverse, req.background)

    greq = GridRequest(sample_id=req.sample_id, x=req.x, y=req.y,
                       gate_id=req.gate_id, bins=req.bins, sigma=req.sigma,
                       comp_key=req.comp_key, show_outliers=req.show_outliers)
    payload = build_grid(greq)
    res = payload["_result"]
    px, py = payload["_px"], payload["_py"]

    W, H = max(int(req.width), 240), max(int(req.height), 240)
    ml, mr, mt, mb = 92, 24, 46, 66
    avail_w, avail_h = W - ml - mr, H - mt - mb
    if avail_w < 40 or avail_h < 40:
        raise deps.bad_request("BAD_SIZE", "width/height が小さすぎる（余白を確保できない）")
    # ★プロット（軸の内側）は常に正方形にする。画面表示と揃えないと、
    #   画面で決めたゲートの見え方と書き出した図がずれる。
    #   余った側は中央に寄せる（以降 ml/mt はプロットの左上として使う）。
    side = min(avail_w, avail_h)
    pw = ph = side
    ml += (avail_w - side) // 2
    mt += (avail_h - side) // 2

    rgb = core_binning.apply_colormap(res.rank, cmap=req.cmap, reverse=req.reverse,
                                      background=req.background)  # (xbins, ybins, 3)
    img_arr = np.transpose(rgb, (1, 0, 2))[::-1]         # → (行=y上向き, 列=x)
    # ★外れ値ビンが占有ビンの大半なら黒点がプロットを覆う（binning の警告どおり）。
    #   その場合は落として密度だけを描く（bins を減らすか show_outliers=false 相当）。
    outliers_suppressed = bool(req.show_outliers and res.outlier_frac > 0.6)
    if outliers_suppressed:
        req = req.model_copy(update={"show_outliers": False})
    if req.show_outliers and len(res.outliers):
        ob = np.asarray(res.outliers, dtype=int)
        rr = res.bins - 1 - ob[:, 1]                     # y ビン → 行（上下反転）
        cc = ob[:, 0]                                    # x ビン → 列
        # ★黒背景に黒点を打つと消える。背景の明度で点の色を反転させる。
        img_arr[rr, cc] = core_binning.outlier_color(bg_rgb)

    plot_img = Image.fromarray(img_arr, mode="RGB").resize((pw, ph), Image.NEAREST)
    # ★用紙（余白・目盛り・軸ラベル）は背景が dark でも白のままにする。
    #   matplotlib の ax.set_facecolor("black") と同じ考え方で、黒くなるのは
    #   プロット領域だけ。論文 fig にそのまま貼れる。
    canvas = Image.new("RGB", (W, H), (255, 255, 255))
    canvas.paste(plot_img, (ml, mt))
    d = ImageDraw.Draw(canvas)
    font_small = _font(10)

    def _f(s: str, size: int = 12) -> Any:
        """日本語を含む文字列は CJK グリフを持つフォントで焼く（□□□ 対策）。"""
        return _font(size, False, _has_cjk(s))

    # 上付きを持つフォントが見つかったときだけ decade を 10³ で焼く（画面と同じ）
    tick_key = "label" if _font_has_superscript() else "label_plain"

    d.rectangle([ml, mt, ml + pw, mt + ph], outline=(0, 0, 0), width=1)

    def _xpos(pos: float) -> float:
        lo, hi = px.display_range
        return ml + (pos - lo) / (hi - lo) * pw

    def _ypos(pos: float) -> float:
        lo, hi = py.display_range
        return mt + ph - (pos - lo) / (hi - lo) * ph

    # ★目盛りの値もラベルの出し方も shared/axis-ticks.json が正本。
    #   ここで間引いたり書式を変えたりしない（画面と食い違う）。
    for t in px.ticks():
        x = _xpos(t["pos"])
        ln = 4 if t["minor"] else 7
        d.line([x, mt + ph, x, mt + ph + ln], fill=(0, 0, 0))
        lab = t.get(tick_key) or ""
        if lab:
            d.text((x, mt + ph + ln + 2), lab, fill=(0, 0, 0),
                   font=font_small, anchor="ma")
    for t in py.ticks():
        y = _ypos(t["pos"])
        ln = 4 if t["minor"] else 7
        d.line([ml - ln, y, ml, y], fill=(0, 0, 0))
        lab = t.get(tick_key) or ""
        if lab:
            d.text((ml - ln - 3, y), lab, fill=(0, 0, 0),
                   font=font_small, anchor="rm")

    # ★軸ラベルは**画面と同じ表示名**を焼く（"CD4 (APC-A)"）。
    #   ターゲット名を付けていなければ $PnN そのままなので、今までの出力と1px も
    #   変わらない（このパネルの FCS は $PnS == $PnN なので既定では未設定）。
    store_ = deps.get_store()
    x_label = store_.channel_display(req.sample_id, px.channel)
    y_label = store_.channel_display(req.sample_id, py.channel)

    d.text((ml + pw / 2, H - 18), x_label, fill=(0, 0, 0), font=_f(x_label),
           anchor="ma")
    ylab = Image.new("RGB", (ph, 16), (255, 255, 255))
    ImageDraw.Draw(ylab).text((ph / 2, 8), y_label, fill=(0, 0, 0),
                              font=_f(y_label), anchor="mm")
    canvas.paste(ylab.rotate(90, expand=True), (8, mt))

    meta = deps.get_store().meta(req.sample_id)
    title = req.title or f"{meta.tube_name or req.sample_id}" + (
        f" / {req.gate_id}" if req.gate_id else "")
    d.text((ml, 12), title, fill=(0, 0, 0), font=_f(title))
    d.text((ml + pw, 12), f"n = {payload['n_events']}", fill=(60, 60, 60),
           font=font_small, anchor="ra")

    out = io.BytesIO()
    canvas.save(out, format="PNG", dpi=(req.dpi, req.dpi))
    fn = f"{meta.tube_name or req.sample_id}_{px.channel}_{py.channel}.png"
    return Response(content=out.getvalue(), media_type="image/png",
                    headers={"Content-Disposition": _disposition(fn),
                             "X-Events": str(payload["n_events"]),
                             "X-Bins": str(res.bins),
                             "X-Outliers-Suppressed": str(outliers_suppressed),
                             # 焼いた色を明示する（画面と食い違ったときに追える）
                             "X-Colormap": req.cmap,
                             "X-Colormap-Reverse": str(bool(req.reverse)),
                             "X-Plot-Background": "#%02x%02x%02x" % bg_rgb})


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
    M = np.asarray(src[:, idx_cols], dtype=np.float32)
    if mask is not None:
        M = M[mask]

    ch_meta = {c.name: c for c in meta.channels}
    chans = fcswrite.channels_from_meta([ch_meta[n] for n in names])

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
        "EXPORT SOURCE": "cytocanvas",
    }
    comment = [f"exported by cytocanvas from {meta.path}"]
    if req.gate_id:
        comment.append(f"gate={req.gate_id} ({state.gates.get(req.gate_id, {}).get('name')})"
                       f" n={M.shape[0]}")
    spill = None
    if req.apply_comp and S is not None:
        # ★補正済みのデータに行列を残すと読み手が二重補正する。$SPILLOVER は書かない。
        comment.append(f"COMPENSATION APPLIED (comp_key={comp_key}, "
                       f"TRUE = OBS @ inv(S), row=source/col=detector)")
        comment.append("spillover matrix intentionally omitted: data is already compensated")
        extra["FACSANALYZER COMP KEY"] = comp_key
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
