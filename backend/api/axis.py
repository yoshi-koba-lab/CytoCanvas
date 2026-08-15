"""非線形軸の目盛り計算（§4.10 render/axis.ts のサーバ側実装）。

d3-scale では asinh / logicle 軸の tick は出せないので自前で書く（§4.10）。

- 線形部分は等間隔（``shared/axis-ticks.json`` の ``step_ladder`` × 10^k）
- 対数部分は 10^k を major、2·10^k と 5·10^k を minor にする
- logicle / asinh / hyperlog は 0 と負の decade も出す（負イベントが 10〜18% ある）

★**刻みの段階列と目標本数はこのファイルに書かない**。``shared/axis-ticks.json``
  を frontend/src/render/axis.ts と両方で読む（``shared/colormaps.json`` を色で
  やっているのと同じ仕掛け）。以前は両側が別々の段階列を持っていて、
  span=131072 で画面が 0/50K/100K、書き出しが 0/25K/50K/75K/100K/125K になっていた。

返す `pos` は **display space の座標**（[0,1] 前後）。レスポンスの
`x_range` / `y_range` と組み合わせて画素位置に写すのはクライアント側の仕事。
§5.2 の例（linear: value 50000 → pos 0.19、logicle: value 0 → pos 0.111）と同じ規約。
"""

from __future__ import annotations

import json
import math
import os
import threading
from typing import Any

import numpy as np

from core import transforms as core_transforms

_SUP = str.maketrans("0123456789-", "⁰¹²³⁴⁵⁶⁷⁸⁹⁻")

# ---------------------------------------------------------------------------
# 共有の目盛り仕様（shared/axis-ticks.json）
# ---------------------------------------------------------------------------
#: ``shared/axis-ticks.json`` の位置。**このファイルからの相対**で解決する
#: （cwd に依存させない。backend/api/ → リポジトリ直下 → shared/）。
TICK_SPEC_PATH = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "shared",
    "axis-ticks.json"))

#: shared/ が配布から抜けたときの最小構成。**軸が消えるより古い値で出す**方がまし
#: （colormaps.json の _fallback_colormaps と同じ考え方）。値は JSON と同じもの。
_FALLBACK_TICK_SPEC: dict[str, Any] = {
    "target_ticks": 6,
    "step_ladder": [1, 2, 2.5, 5, 10],
    "linear": {"min_label_gap": 0.04},
    "biexp": {"major_multipliers": [1], "minor_multipliers": [2, 5],
              "label_minor": False, "zero_tick": True,
              "min_tick_gap": 0.018, "min_label_gap": 0.05,
              "superscript_from_decade": 3},
    "label": {"kilo_threshold": 1000, "mega_threshold": 1000000},
}

_SPEC_LOCK = threading.Lock()
_SPEC_CACHE: dict[str, Any] | None = None


def load_tick_spec(path: str | None = None, reload: bool = False) -> dict[str, Any]:
    """``shared/axis-ticks.json`` を読んでキャッシュする。

    ★**プロセスで1回しか読まない**。目盛りは1リクエストで何十回も引くので、
      そのたびに JSON を開くのは無駄（内容は実行中に変わらない）。

    ファイルが無い / 壊れているときは :data:`_FALLBACK_TICK_SPEC` に落ちる。
    **例外は投げない**（配布時に shared/ が欠けても軸が描けなくならないように）。

    Returns
    -------
    ``{..仕様.., "source": path|None, "fallback": bool, "error": str|None}``
    """
    global _SPEC_CACHE
    with _SPEC_LOCK:
        if _SPEC_CACHE is not None and not reload and path is None:
            return _SPEC_CACHE
        p = path or TICK_SPEC_PATH
        out: dict[str, Any]
        try:
            with open(p, encoding="utf-8") as f:
                doc = json.load(f)
            out = _parse_tick_spec(doc)
            out.update({"source": p, "fallback": False, "error": None})
        except Exception as exc:
            out = dict(_FALLBACK_TICK_SPEC)
            out.update({"source": None, "fallback": True,
                        "error": f"{type(exc).__name__}: {exc}"})
        if path is None:
            _SPEC_CACHE = out
        return out


def _parse_tick_spec(doc: dict[str, Any]) -> dict[str, Any]:
    """JSON を検証して使える形にする。★黙って既定値で埋めない（気付けなくなる）。"""
    ladder = [float(v) for v in doc["step_ladder"]]
    if len(ladder) < 2 or any(v <= 0 for v in ladder):
        raise ValueError(f"step_ladder が不正: {doc['step_ladder']}")
    if ladder != sorted(ladder):
        raise ValueError(f"step_ladder は昇順であること: {doc['step_ladder']}")
    target = int(doc["target_ticks"])
    if target < 2:
        raise ValueError(f"target_ticks は 2 以上: {target}")
    lin, bi, lab = doc["linear"], doc["biexp"], doc["label"]
    return {
        "target_ticks": target,
        "step_ladder": ladder,
        "linear": {"min_label_gap": float(lin["min_label_gap"])},
        "biexp": {
            "major_multipliers": [float(v) for v in bi["major_multipliers"]],
            "minor_multipliers": [float(v) for v in bi["minor_multipliers"]],
            "label_minor": bool(bi["label_minor"]),
            "zero_tick": bool(bi["zero_tick"]),
            "min_tick_gap": float(bi["min_tick_gap"]),
            "min_label_gap": float(bi["min_label_gap"]),
            "superscript_from_decade": int(bi["superscript_from_decade"]),
        },
        "label": {"kilo_threshold": float(lab["kilo_threshold"]),
                  "mega_threshold": float(lab["mega_threshold"])},
    }


def _nice_step(span: float, target: int | None = None) -> float:
    """線形軸の刻み。段階列と目標本数は ``shared/axis-ticks.json`` から取る。"""
    sp = load_tick_spec()
    if target is None:
        target = int(sp["target_ticks"])
    if not math.isfinite(span) or span <= 0:
        return 1.0
    raw = span / max(target, 1)
    mag = 10.0 ** math.floor(math.log10(raw)) if raw > 0 else 1.0
    ladder = sp["step_ladder"]
    for m in ladder:
        if raw <= m * mag:
            return m * mag
    return ladder[-1] * mag       # 末尾（= 次の桁の 1）。raw < 10*mag なので通常来ない


def _fmt_linear(v: float, step: float) -> str:
    if abs(v) < step * 1e-6:
        return "0"
    lab = load_tick_spec()["label"]
    a = abs(v)
    if a >= lab["mega_threshold"]:
        s = f"{v / 1e6:g}M"
    elif a >= lab["kilo_threshold"]:
        s = f"{v / 1e3:g}K"
    elif a >= 1:
        s = f"{v:g}"
    else:
        s = f"{v:.3g}"
    return s


def _fmt_decade(k: int, negative: bool = False) -> str:
    """10^k のラベル。``superscript_from_decade`` 以上は 10³ 表記にする（軸が狭いので）。"""
    sup_from = int(load_tick_spec()["biexp"]["superscript_from_decade"])
    if k < 0:
        body = f"{10.0 ** k:g}"
    elif k < sup_from:
        body = f"{10 ** k:d}"
    else:
        body = "10" + str(k).translate(_SUP)
    return ("-" + body) if negative else body


def _fmt_plain(v: float) -> str:
    """上付き文字を持たない描画先（PIL の既定フォント等）向けの ASCII ラベル。"""
    if v == 0:
        return "0"
    lab = load_tick_spec()["label"]
    a = abs(v)
    if a >= lab["mega_threshold"]:
        s = f"{a / 1e6:g}M"
    elif a >= lab["kilo_threshold"]:
        s = f"{a / 1e3:g}K"
    else:
        s = f"{a:g}"
    return ("-" + s) if v < 0 else s


def _thin_labels(rows: list[dict[str, Any]], d_lo: float, d_hi: float,
                 min_gap: float) -> None:
    """ラベルが重ならないように間引く（★目盛り線は残してラベルだけ消す）。

    logicle の線形域は数 decade が数画素に詰まるので、間引かないと
    '-1001100' のように重なって読めなくなる。0 は常に残す。

    ★間隔は **軸長に対する比**で測る（画素長ではない）。画面と書き出しで
      プロットの大きさが違っても同じラベルが残るようにするため。``min_gap`` は
      ``shared/axis-ticks.json`` の ``*.min_label_gap``。
    """
    span = max(d_hi - d_lo, 1e-12)
    taken: list[float] = []
    order = ([r for r in rows if r["value"] == 0.0]
             + [r for r in rows if r["value"] != 0.0])
    for r in order:
        if not r["label"]:
            continue
        p = r["pos"]
        if any(abs(p - q) / span < min_gap for q in taken):
            r["label"] = ""
            r["label_plain"] = ""
            continue
        taken.append(p)


def _linear_ticks(tr: Any, x_lo: float, x_hi: float, d_lo: float, d_hi: float,
                  target: int) -> list[dict[str, Any]]:
    step = _nice_step(x_hi - x_lo, target)
    start = math.ceil(x_lo / step) * step
    vals = []
    v = start
    # 浮動小数の累積誤差を避けるため整数倍で回す
    i0 = int(round(start / step))
    for i in range(i0, i0 + 10 * target + 2):
        v = i * step
        if v > x_hi + step * 1e-9:
            break
        vals.append(v)
    pos = np.asarray(tr.transform(np.asarray(vals, dtype=np.float64)),
                     dtype=np.float64) if vals else np.empty(0)
    out = []
    for v, p in zip(vals, pos):
        if not math.isfinite(p) or p < d_lo - 1e-12 or p > d_hi + 1e-12:
            continue
        lab = _fmt_linear(float(v), step)
        out.append({"value": float(v), "pos": float(p),
                    "label": lab, "label_plain": lab, "minor": False})
    _thin_labels(out, d_lo, d_hi, load_tick_spec()["linear"]["min_label_gap"])
    return out


def _decade_candidates(x_lo: float, x_hi: float) -> list[tuple[float, int, bool, bool]]:
    """(value, decade, negative, minor) の候補列。0 を含む。

    どの倍数を major / minor にするかは ``shared/axis-ticks.json`` の
    ``biexp.major_multipliers`` / ``minor_multipliers``。
    """
    bi = load_tick_spec()["biexp"]
    mults = ([(m, False) for m in bi["major_multipliers"]]
             + [(m, True) for m in bi["minor_multipliers"]])
    out: list[tuple[float, int, bool, bool]] = []
    hi = max(abs(x_lo), abs(x_hi), 10.0)
    k_max = int(math.floor(math.log10(hi))) + 1
    # 負側（大きい絶対値から）
    if x_lo < 0:
        k_neg = int(math.floor(math.log10(max(-x_lo, 1.0)))) + 1
        for k in range(k_neg, -1, -1):
            for mult, minor in mults:
                v = -mult * (10.0 ** k)
                if v < x_lo:
                    continue
                out.append((v, k, True, minor))
    out.append((0.0, 0, False, False))
    for k in range(0, k_max + 1):
        for mult, minor in mults:
            v = mult * (10.0 ** k)
            if v > x_hi:
                continue
            out.append((v, k, False, minor))
    return out


def _biexp_ticks(tr: Any, x_lo: float, x_hi: float, d_lo: float, d_hi: float,
                 with_zero: bool = True) -> list[dict[str, Any]]:
    bi = load_tick_spec()["biexp"]
    cands = _decade_candidates(x_lo, x_hi)
    vals = np.asarray([c[0] for c in cands], dtype=np.float64)
    pos = np.asarray(tr.transform(vals), dtype=np.float64)
    rows: list[dict[str, Any]] = []
    for (v, k, neg, minor), p in zip(cands, pos):
        if not math.isfinite(p) or p < d_lo - 1e-12 or p > d_hi + 1e-12:
            continue
        if v == 0.0:
            if not (with_zero and bi["zero_tick"]):
                continue
            label = plain = "0"
        elif minor and not bi["label_minor"]:
            label = plain = ""
        else:
            label, plain = _fmt_decade(k, neg), _fmt_plain(v)
        rows.append({"value": float(v), "pos": float(p), "label": label,
                     "label_plain": plain, "minor": bool(minor)})
    rows.sort(key=lambda r: r["pos"])
    # 近すぎる目盛りを間引く（0 > major > minor の順に残す）
    out: list[dict[str, Any]] = []
    span = max(d_hi - d_lo, 1e-12)
    for r in rows:
        if out and (r["pos"] - out[-1]["pos"]) / span < bi["min_tick_gap"]:
            # ★0 だけは何があっても落とさない（zero_tick）。双指数軸では 0 が
            #   負イベントと正イベントの境目で、線形域では ±1〜±10 が 0 の
            #   両隣 1〜2% に詰まる。素直に間引くと 0 が消え、負イベントが
            #   9.9〜18.1% ある図で「どこから正か」が読めなくなる。
            if r["value"] == 0.0:
                out[-1] = r
            elif out[-1]["value"] != 0.0 and out[-1]["minor"] and not r["minor"]:
                out[-1] = r
            continue
        out.append(r)
    _thin_labels(out, d_lo, d_hi, bi["min_label_gap"])
    return out


def ticks(spec: dict[str, Any], display_range: tuple[float, float],
          data_range: tuple[float, float] | None = None,
          target: int | None = None) -> list[dict[str, Any]]:
    """display spec と表示レンジから目盛りを作る。

    Parameters
    ----------
    spec
        display spec（`build_transform` に渡すものと同じ）。
    display_range
        display space の [lo, hi]（プロットの軸範囲）。
    data_range
        analysis space の [lo, hi]。None なら display_range を逆変換して求める。
    target
        線形軸で狙う目盛り本数。None なら ``shared/axis-ticks.json`` の
        ``target_ticks``。**呼び出し側で数字を決め打ちしないこと**
        （画面と書き出しで軸が食い違う原因になる）。
    """
    if target is None:
        target = int(load_tick_spec()["target_ticks"])
    tr = core_transforms.build_transform(spec)   # ★LUT ではなく厳密版を使う
    d_lo, d_hi = float(display_range[0]), float(display_range[1])
    if not (math.isfinite(d_lo) and math.isfinite(d_hi)) or d_hi <= d_lo:
        return []

    if data_range is not None:
        x_lo, x_hi = float(data_range[0]), float(data_range[1])
    else:
        inv = np.asarray(tr.inverse(np.asarray([d_lo, d_hi], dtype=np.float64)),
                         dtype=np.float64)
        x_lo, x_hi = float(inv[0]), float(inv[1])
    if not math.isfinite(x_lo) or not math.isfinite(x_hi):
        return []
    if x_hi < x_lo:
        x_lo, x_hi = x_hi, x_lo

    kind = str(spec.get("type", "linear")).lower()
    if kind == "linear":
        return _linear_ticks(tr, x_lo, x_hi, d_lo, d_hi, target)
    if kind == "log":
        return _biexp_ticks(tr, max(x_lo, 1e-12), x_hi, d_lo, d_hi, with_zero=False)
    # logicle / asinh / hyperlog
    return _biexp_ticks(tr, x_lo, x_hi, d_lo, d_hi, with_zero=True)


__all__ = ["ticks", "load_tick_spec", "TICK_SPEC_PATH"]
