"""core/comp.py — 蛍光補正（コンペンセーション）。掛ける・戻す・行列を確かめる。

単染色から行列を求めるのは core/compfit.py。どちらも **numpy 配列と TEXT の dict しか
受け取らない**（FCS を読むのは core/fcs.py）。

`$SPILLOVER` の規約（FCS3.1 spec, Spidlen et al. Cytometry A 77A:97-100, 2010）:

    $SPILLOVER/n,p1,p2,...,pn,s11,s12,...,s1n,s21,...,snn/

  - n       : 行列に含まれるチャネル数（$PAR とは違う。scatter/Time は入らない）
  - p1..pn  : そのチャネルの `$PnN` 短縮名。**行列の並び順を定義する**
  - s11..snn: n*n 個の値、**row-major**

  意味: `S[i, j]` = 主検出器が i の色素が、検出器 j に漏れ込む割合。対角=1.0。
  イベントを行ベクトルとすると      OBSERVED = TRUE @ S
  したがって                        TRUE     = OBSERVED @ inv(S)

  同値な言い方: `S[i, j]` は「主検出器が i の色素の単染色対照における
  （検出器 j 対 検出器 i）の傾き」。core/compfit.py が測っているのはまさにこの傾き。

★踏んではいけない罠:
  **非対角が 1 を超えるのは異常ではない**。このデータでは
  PerCP-Cy5.5 → BV711 = 2.86 が実測されている。「非対角<1」を検証条件に
  入れると正しい行列を棄却する。`validate_matrix` は意図的にその判定をしない。
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

import numpy as np
from numpy.typing import ArrayLike, NDArray


# ---------------------------------------------------------------------------
# 判定に使う定数（すべて実測値に基づく）
# ---------------------------------------------------------------------------

DIAG_ATOL: float = 1e-9              # 対角=1.0 の許容誤差
NEG_OFFDIAG_ATOL: float = 1e-12      # 非対角の負値判定（float ノイズの吸収のみ）
IDENTITY_ROW_ATOL: float = 1e-12     # 非対角が全ゼロ＝恒等行
SINGULAR_RATIO: float = 1e-12        # sv_min < SINGULAR_RATIO * sv_max で特異
NOISE_GAIN_WARN: float = 3.0         # inv(S) の列ノルム。file行列の BV711 = 3.84
COND_WARN: float = 50.0              # cond_2 の警告閾値

LATTICE_TOL: float = 0.05            # |v/q - round(v/q)| がこれ未満なら「格子上」
LATTICE_MED_MAX: float = 0.01        # 格子上と見なすチャネルの偏差中央値の上限
LATTICE_FRAC_MIN: float = 0.90       # 同・格子上イベント割合の下限
LATTICE_FRAC_COMPED: float = 0.30    # 補正済みと見なす割合の上限（一様なら約0.10）
LATTICE_CH_FRAC_RAW: float = 0.75    # 未補正判定に必要な「格子上チャネル」の割合


# ---------------------------------------------------------------------------
# $SPILLOVER のパース
# ---------------------------------------------------------------------------

def parse_spillover(s: str) -> tuple[list[str], NDArray[np.float64]]:
    """FCS3.1 の `$SPILLOVER` 値文字列 -> `(names, S)`。

    S は row-major、行=送り出す色素の主検出器 / 列=受ける検出器、対角=1.0。

    ★カンマのみで分割すること。ラベル 'Alexa 488-A' は空白を含むので
      `\\s*,\\s*` 以外の正規表現で割ると壊れる。カンマが1つも無い場合に限り
      空白区切りにフォールバックする。
    """
    txt = s.strip()
    if "," in txt:
        toks = [t.strip() for t in txt.split(",")]
    else:
        toks = txt.split()
    if not toks:
        raise ValueError("$SPILLOVER: 空の値")
    n = int(float(toks[0]))
    if n <= 0:
        raise ValueError(f"$SPILLOVER: チャネル数が不正 ({n})")
    names = toks[1:1 + n]
    if len(names) != n:
        raise ValueError(f"$SPILLOVER: ラベルが {len(names)} 個しかない（{n} 必要）")
    vals = np.array([float(x) for x in toks[1 + n:1 + n + n * n]], dtype=np.float64)
    if vals.size != n * n:
        raise ValueError(f"$SPILLOVER: 値が {vals.size} 個（{n * n} 必要）")
    S = vals.reshape(n, n)          # ROW-MAJOR（spec 通り）
    return names, S


# ---------------------------------------------------------------------------
# 補正の適用
# ---------------------------------------------------------------------------

def compensate(data: ArrayLike, S: ArrayLike, chan_idx: Sequence[int],
               dtype: np.dtype | str | None = None) -> NDArray[np.floating]:
    """`TRUE = OBS @ inv(S)`。`chan_idx` の列だけ置換したコピーを返す。

    - `data`     : (N, PAR) の生（または analysis 空間）配列。scatter/Time も含んでよい
    - `S`        : (n, n) スピルオーバー行列
    - `chan_idx` : `S` の行/列に対応する `data` の列インデックス（行列の並び順）
    - `dtype`    : 出力 dtype。既定 None は float64（ref_comp 互換）。
                   10^7 イベントでメモリを詰めたいときに float32 を渡す。

    ★`inv(S)` を明示的に作らない。`np.linalg.solve(S.T, obs.T)` を使う。
    ★`data @ S` は逆向き（＝uncompensate）。混同すると漏れ込みが約2倍になる。
    ★scatter / Time は素通し（`$SPILLOVER` は蛍光chのみ）。
    """
    S = np.asarray(S, dtype=np.float64)
    idx = list(chan_idx)
    if S.ndim != 2 or S.shape[0] != S.shape[1]:
        raise ValueError(f"S は正方行列でなければならない: shape={S.shape}")
    if len(idx) != S.shape[0]:
        raise ValueError(f"chan_idx の長さ {len(idx)} が S の次元 {S.shape[0]} と違う")
    src = np.asarray(data)
    out_dtype = np.dtype(dtype) if dtype is not None else np.float64
    out = np.array(src, dtype=out_dtype, copy=True)
    obs = np.asarray(src[:, idx], dtype=np.float64)
    # OBS = TRUE @ S  ->  S.T @ TRUE.T = OBS.T
    true_T = np.linalg.solve(S.T, obs.T)
    out[:, idx] = true_T.T.astype(out_dtype, copy=False)
    return out


def uncompensate(data: ArrayLike, S: ArrayLike, chan_idx: Sequence[int],
                 dtype: np.dtype | str | None = None) -> NDArray[np.floating]:
    """`compensate` の逆（`OBS = TRUE @ S`）。向きを取り違えないよう別関数にしてある。"""
    S = np.asarray(S, dtype=np.float64)
    idx = list(chan_idx)
    if len(idx) != S.shape[0]:
        raise ValueError(f"chan_idx の長さ {len(idx)} が S の次元 {S.shape[0]} と違う")
    src = np.asarray(data)
    out_dtype = np.dtype(dtype) if dtype is not None else np.float64
    out = np.array(src, dtype=out_dtype, copy=True)
    out[:, idx] = (np.asarray(src[:, idx], dtype=np.float64) @ S).astype(out_dtype, copy=False)
    return out


# ---------------------------------------------------------------------------
# 行列の数値的健全性
# ---------------------------------------------------------------------------

def check_matrix(S: ArrayLike, names: Sequence[str] | None = None) -> dict[str, Any]:
    """スピルオーバー行列の数値指標。判定はせず値だけ返す（判定は `validate_matrix`）。

    返り値のキー: n, diag_min, diag_max, diag_is_unit, offdiag_min, offdiag_max,
    det, cond_2, cond_inf, sv_min, sv_max, max_row_offdiag_sum, diag_dominant,
    singular, inv_row_absmax, noise_gain_per_ch(=inv(S) の列ノルム)。
    `names` を渡すと `noise_gain` にチャネル名キーの dict も付ける。
    """
    S = np.asarray(S, dtype=np.float64)
    n = S.shape[0]
    info: dict[str, Any] = {}
    info["n"] = n
    info["diag_min"] = float(np.min(np.diag(S)))
    info["diag_max"] = float(np.max(np.diag(S)))
    info["diag_is_unit"] = bool(np.allclose(np.diag(S), 1.0, atol=DIAG_ATOL))
    info["offdiag_min"] = float(np.min(S - np.diag(np.diag(S))))
    info["offdiag_max"] = float(np.max(S - np.diag(np.diag(S))))
    info["det"] = float(np.linalg.det(S))
    info["cond_2"] = float(np.linalg.cond(S, 2))
    info["cond_inf"] = float(np.linalg.cond(S, np.inf))
    sv = np.linalg.svd(S, compute_uv=False)
    info["sv_min"] = float(sv.min())
    info["sv_max"] = float(sv.max())
    # 行の対角優位性（補正問題が良設定かの目安。★満たさなくても不正ではない）
    off_row = np.sum(np.abs(S), axis=1) - np.abs(np.diag(S))
    info["row_offdiag_sum"] = off_row
    info["max_row_offdiag_sum"] = float(off_row.max())
    info["diag_dominant"] = bool(np.all(np.abs(np.diag(S)) > off_row))
    info["singular"] = bool(info["sv_min"] < SINGULAR_RATIO * info["sv_max"])
    # 補正によるノイズ増幅 = inv(S) の列ノルム（チャネルごと）
    # ★特異行列でも例外を出さない（validate_matrix が SINGULAR として棄却する）
    try:
        Sinv = np.linalg.inv(S)
    except np.linalg.LinAlgError:
        Sinv = np.full((n, n), np.inf)
    info["inv_row_absmax"] = float(np.abs(Sinv).max())
    info["noise_gain_per_ch"] = np.linalg.norm(Sinv, axis=0)
    if names is not None:
        info["noise_gain"] = {nm: float(v) for nm, v in zip(names, info["noise_gain_per_ch"])}
    return info


# ===========================================================================
# ★ここから新規
# ===========================================================================

def validate_matrix(S: ArrayLike, names: Sequence[str]) -> dict[str, Any]:
    """補正行列の受入判定。

    返り値::

        {"ok": bool,
         "errors":   [{"code":..., "ch":..., "detail":...}],   # ok=False にする
         "warnings": [{"code":..., "ch":..., "detail":...}],   # 表示のみ
         "metrics":  check_matrix() の結果 + noise_gain(名前キー)}

    errors（棄却）
      ``NOT_SQUARE``        正方行列でない / 名前の数と合わない
      ``NOT_FINITE``        NaN / Inf を含む
      ``DIAG_NOT_ONE``      対角が 1.0 でない（atol=1e-9）
      ``SINGULAR``          sv_min < 1e-12 * sv_max
      ``NEGATIVE_OFFDIAG``  非対角に負値（物理的にありえない）

    warnings（表示して実験者に判断させる）
      ``IDENTITY_ROW``      非対角が全ゼロの行。対応する単染色があれば実測を促す
                            （このデータの Alexa 488-A が該当。実測 0.574 が存在する）
      ``HIGH_NOISE_GAIN``   noise_gain_per_ch > 3.0（file 行列の BV711 = 3.84）
      ``ILL_CONDITIONED``   cond_2 > 50
      ``NOT_DIAG_DOMINANT`` 行の非対角絶対値和が対角以上

    ★★ 非対角が 1 を超えることは errors にも warnings にもしない。
       PerCP-Cy5.5→BV711 = 2.86 は実測で確認された正当な値であり、
       「非対角<1」を検証条件にすると正しい行列を誤って棄却する。
    """
    A = np.asarray(S, dtype=np.float64)
    names = list(names)
    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    def err(code: str, ch: str | None, detail: str) -> None:
        errors.append({"code": code, "ch": ch, "detail": detail})

    def warn(code: str, ch: str | None, detail: str) -> None:
        warnings.append({"code": code, "ch": ch, "detail": detail})

    if A.ndim != 2 or A.shape[0] != A.shape[1]:
        err("NOT_SQUARE", None, f"shape={A.shape}")
        return {"ok": False, "errors": errors, "warnings": warnings, "metrics": {}}
    n = A.shape[0]
    if len(names) != n:
        err("NOT_SQUARE", None, f"names={len(names)} 個, 行列={n}x{n}")
        return {"ok": False, "errors": errors, "warnings": warnings, "metrics": {}}
    if not np.all(np.isfinite(A)):
        bad = np.argwhere(~np.isfinite(A))
        err("NOT_FINITE", None,
            "非有限値 %d 個 (例: %s)" % (len(bad), ", ".join(
                f"{names[i]}->{names[j]}" for i, j in bad[:5])))
        return {"ok": False, "errors": errors, "warnings": warnings, "metrics": {}}

    m = check_matrix(A, names)

    # --- errors -----------------------------------------------------------
    d = np.diag(A)
    for i in np.flatnonzero(np.abs(d - 1.0) > DIAG_ATOL):
        err("DIAG_NOT_ONE", names[i], f"{d[i]:.6g}")
    if m["singular"]:
        err("SINGULAR", None, f"sv_min={m['sv_min']:.3e} sv_max={m['sv_max']:.3e}")
    off = A - np.diag(d)
    for i, j in np.argwhere(off < -NEG_OFFDIAG_ATOL):
        err("NEGATIVE_OFFDIAG", names[i], f"{names[i]}->{names[j]} = {A[i, j]:.6g}")

    # --- warnings ---------------------------------------------------------
    for i in range(n):
        if np.allclose(off[i], 0.0, atol=IDENTITY_ROW_ATOL):
            warn("IDENTITY_ROW", names[i],
                 "非対角が全ゼロ。単染色対照があれば実測して上書きすること")
    ng = m["noise_gain_per_ch"]
    for j in np.flatnonzero(ng > NOISE_GAIN_WARN):
        warn("HIGH_NOISE_GAIN", names[j], f"{ng[j]:.2f}")
    if m["cond_2"] > COND_WARN:
        warn("ILL_CONDITIONED", None, f"cond_2={m['cond_2']:.2f}")
    for i in np.flatnonzero(m["row_offdiag_sum"] >= np.abs(d)):
        warn("NOT_DIAG_DOMINANT", names[i],
             f"非対角和={m['row_offdiag_sum'][i]:.3f} >= 対角={d[i]:.3f}")

    return {"ok": len(errors) == 0, "errors": errors, "warnings": warnings, "metrics": m}


def _keyword(text: Mapping[str, Any], name: str) -> str | None:
    """TEXT から `$` の有無・大小文字を問わずキーワードを引く。"""
    if not text:
        return None
    for k in (name, "$" + name, name.upper(), "$" + name.upper(),
              name.lstrip("$"), name.lstrip("$").upper()):
        if k in text:
            v = text[k]
            return v if v is None else str(v)
    lower = {str(k).lstrip("$").upper(): v for k, v in text.items()}
    key = name.lstrip("$").upper()
    if key in lower:
        v = lower[key]
        return v if v is None else str(v)
    return None


def _laser_quanta(text: Mapping[str, Any], max_lasers: int = 8) -> dict[str, float]:
    """TEXT から `LASERnASF`（レーザごとの量子）を集める。

    実測: LASER1ASF(Blue)=0.6392929 / LASER2ASF(Red)=0.7715072 /
    LASER3ASF(Violet)=0.8291656。どのchがどのレーザかを示すキーワードは
    このデータには無いので、チャネルごとに全候補を試して最も合う q を採る。
    """
    out: dict[str, float] = {}
    for n in range(1, max_lasers + 1):
        v = _keyword(text, f"LASER{n}ASF")
        if v is None:
            continue
        try:
            q = float(str(v).strip())
        except ValueError:
            continue
        if np.isfinite(q) and q > 0:
            nm = _keyword(text, f"LASER{n}NAME")
            label = f"LASER{n}ASF({nm})" if nm else f"LASER{n}ASF"
            out[label] = q
    return out


def detect_compensation_state(data: ArrayLike, fluor_idx: Sequence[int],
                              text: Mapping[str, Any],
                              tol: float = LATTICE_TOL) -> dict[str, Any]:
    """量子化格子テストでデータが補正済みかを判定する。

    FCS の値は float32 で書かれているが実体は「ADCカウント × 定数 q」なので、
    未補正なら `v/q` が整数格子に乗る。q は TEXT の `LASER1ASF` /
    `LASER2ASF` / `LASER3ASF`（実測 0.6392929 / 0.7715072 / 0.8291656）。
    補正すると 12個の異なる格子の線形結合になり、`|v/q - round(v/q)|` は
    [0, 0.5] の一様分布になって格子が消える。

    返り値::

        {"state": "raw"|"compensated"|"unknown",
         "per_channel": {ch_index: {"q":..., "max_dev":..., "frac_near_zero":...,
                                    "median_dev":..., "n_used":..., "on_lattice":...}},
         "evidence": str}

    ★`APPLY COMPENSATION` キーワードは判定に使わない。値が
      'TRUE'/'True' とファイルで揺れるうえ、意味は「読み手が適用せよ」であって
      補正済みという記録ではない。
    ★負値の有無も判定に使わない（未補正でも 6.7〜18% が負）。
    ★飽和イベント（`$PnR`-1 = 262143）は格子から外れるので除外して測る。
    """
    X = np.asarray(data)
    idx = list(fluor_idx)
    quanta = _laser_quanta(text)
    per_channel: dict[int, dict[str, Any]] = {}

    if not quanta:
        return {"state": "unknown", "per_channel": {},
                "evidence": "TEXT に LASERnASF が無く量子が決められない。"
                            "量子化格子テストは実行できない"}

    qvals = np.array(sorted(set(quanta.values())), dtype=np.float64)
    n_on = 0
    n_off = 0
    for c in idx:
        v = np.asarray(X[:, c], dtype=np.float64)
        keep = np.isfinite(v)
        pnr = _keyword(text, f"$P{c + 1}R")
        if pnr is not None:
            try:
                sat = float(pnr) - 1.0
                keep &= np.abs(v) < sat          # ADC天井は格子から外れる
            except ValueError:
                pass
        vv = v[keep]
        if vv.size < 50:
            per_channel[c] = {"q": None, "max_dev": None, "frac_near_zero": None,
                              "median_dev": None, "n_used": int(vv.size),
                              "on_lattice": None}
            continue
        best: tuple[float, float, float, float] | None = None   # (med, q, max, frac)
        for q in qvals:
            dev = np.abs(vv / q - np.round(vv / q))
            med = float(np.median(dev))
            if best is None or med < best[0]:
                best = (med, float(q), float(dev.max()), float((dev < tol).mean()))
        assert best is not None
        med, q, mx, frac = best
        on = bool(frac >= LATTICE_FRAC_MIN and med <= LATTICE_MED_MAX)
        per_channel[c] = {"q": q, "max_dev": mx, "frac_near_zero": frac,
                          "median_dev": med, "n_used": int(vv.size), "on_lattice": on}
        if on:
            n_on += 1
        elif frac <= LATTICE_FRAC_COMPED:
            n_off += 1

    n_ch = len([c for c in idx if per_channel[c]["q"] is not None])
    if n_ch == 0:
        return {"state": "unknown", "per_channel": per_channel,
                "evidence": "有効なイベントが少なすぎて判定できない"}

    q_list = ", ".join(f"{k}={v:.7g}" for k, v in sorted(quanta.items()))
    if n_on >= LATTICE_CH_FRAC_RAW * n_ch:
        med_max = max(per_channel[c]["median_dev"] for c in idx
                      if per_channel[c]["on_lattice"])
        state = "raw"
        ev = (f"{n_on}/{n_ch} 蛍光chが LASERnASF の整数格子に乗る"
              f"（偏差中央値 <= {med_max:.2e} q）。量子: {q_list}。"
              "補正済みなら12個の異なる格子の線形結合になり共通の量子は残らない")
    elif n_off == n_ch:
        state = "compensated"
        ev = (f"{n_ch}/{n_ch} 蛍光chで格子が消えている"
              f"（|v/q - round| が [0,0.5] にほぼ一様）。量子: {q_list}")
    else:
        state = "unknown"
        ev = (f"格子上 {n_on}ch / 格子なし {n_off}ch / 全 {n_ch}ch と判定が割れた。"
              f"量子: {q_list}")
    return {"state": state, "per_channel": per_channel, "evidence": ev}
