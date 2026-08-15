"""/api/transform/* — 表示変換の提案（§5.6）。

★変換は描画のためだけ。ゲート計算には使わない（§3 データフロー / §3.1）。
★返す display_min / display_max を軸範囲に使うこと。[0,1] に固定すると
  軸下端に負イベントが積み上がる（罠 T10）。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from core import transforms as core_transforms
from . import deps
from .models import TransformSuggestRequest

router = APIRouter(prefix="/api/transform", tags=["transform"])


@router.post("/suggest")
def suggest(req: TransformSuggestRequest) -> Any:
    store = deps.get_store()
    state = deps.get_state()
    meta = deps.require_sample(store, req.sample_id)
    comp_key = deps.resolve_comp_key(store, req.comp_key)

    if req.channels:
        for ch in req.channels:
            deps.require_channel(store, req.sample_id, ch)
        wanted = set(req.channels)
        channels = [c for c in meta.channels if c.name in wanted]
    else:
        channels = list(meta.channels)

    data = store.analysis(req.sample_id, comp_key)
    try:
        sug = core_transforms.suggest_display_all(channels, data, text=meta.keywords)
    except Exception as exc:
        raise deps.bad_request("SUGGEST_FAILED",
                               f"表示変換の提案に失敗した: {type(exc).__name__}: {exc}")

    out: dict[str, Any] = {}
    for name, spec in sug.items():
        out[name] = spec if req.include_diagnostics else core_transforms.display_spec(spec)

    if req.apply:
        with state.lock:
            for name, spec in sug.items():
                state.displays[name] = core_transforms.display_spec(spec)

    body = dict(out)
    body["_meta"] = {
        "sample_id": req.sample_id,
        "comp_key": comp_key,
        "applied": req.apply,
        "note": ("display_min / display_max を軸範囲に使うこと。"
                 "[0,1] 固定だと Time が軸の 0.6% に潰れる（罠 T10）"),
    }
    return deps.jsonable(body)


@router.get("/current")
def current() -> Any:
    """セッションに保存された display spec（apply=true で入るもの）。"""
    state = deps.get_state()
    return deps.jsonable({"displays": state.displays})


@router.put("/current")
def set_current(displays: dict[str, dict[str, Any]]) -> Any:
    """display spec を明示的に差し替える（UI の軸エディタ用）。"""
    state = deps.get_state()
    for ch, spec in displays.items():
        deps.build_display(spec, None, lut=False)      # 妥当性だけ確認
    with state.lock:
        state.displays.update({k: dict(v) for k, v in displays.items()})
    return deps.jsonable({"ok": True, "displays": state.displays})
