"""装置ごとの列名・上限・値の出方をまねた合成 FCS（実データの値は使っていない）。

列名と $PnR・$PnE は各社の公開資料と実ファイルの見出しで確かめた形。
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from _fcsbuild import build_fcs


def _mix(rng, n, neg, pos, sd=0.3):
    """陰性と陽性が半々の蛍光（対数正規 + 原点まわりのノイズ）。"""
    k = n // 2
    return np.concatenate([rng.normal(neg, neg * 0.8, k), pos * 10 ** rng.normal(0, sd, n - k)])


def _write(path: Path, names, arr, *, kind, pnr, pne=None, version="FCS3.0", extra=None) -> Path:
    kv = {f"$P{i + 1}N": n for i, n in enumerate(names)}
    kv.update(extra or {})
    path.write_bytes(build_fcs(version, kind, "1,2,3,4", np.column_stack(arr), pnr=pnr,
                               pne=pne, extra=kv))
    return path


def lyric(path: Path, seed=1, n=4000) -> Path:
    """BD FACSLyric / FACSDiva: 上限 262144。蛍光は負値を含む。"""
    rng = np.random.default_rng(seed)
    names = ["FSC-A", "FSC-H", "FSC-W", "SSC-A", "SSC-H", "SSC-W", "FITC-A", "PE-A", "APC-Cy7-A", "Time"]
    cols = [np.clip(rng.normal(9e4, 3e4, n), 0, 262143) for _ in range(6)]
    cols += [_mix(rng, n, 120, 8e3), _mix(rng, n, 90, 3e4), _mix(rng, n, 200, 5e3)]
    cols += [np.sort(rng.uniform(5, 1600, n))]
    return _write(path, names, cols, kind="F", pnr=[262144] * 10, version="FCS3.1")


def sony(path: Path, seed=2, n=4000, colors=6) -> Path:
    """SONY SH800: 上限 100 万だが、面積はそれを超えて書かれる。"""
    rng = np.random.default_rng(seed)
    names = ["TIME", "FSC-A", "FSC-H", "FSC-W", "SSC-A"] + [f"FL{k}-A" for k in range(1, colors + 1)]
    cols = [np.sort(rng.uniform(0, 45, n)), rng.lognormal(13.0, 0.5, n), rng.uniform(1e5, 9e5, n),
            rng.uniform(300, 700, n), rng.lognormal(13.2, 1.0, n)]
    cols += [_mix(rng, n, 150, 2e4 * k) for k in range(1, colors + 1)]
    eye = ",".join(str(int(i == j)) for i in range(colors) for j in range(colors))
    spill = f"{colors}," + ",".join(names[5:]) + "," + eye
    return _write(path, names, cols, kind="F", pnr=[50] + [10 ** 6] * 2 + [1000] + [10 ** 6] * (colors + 1),
                  version="FCS3.1", extra={"$SPILLOVER": spill, "$CYT": "LE-SH800SZFCPL"})


def moflo(path: Path, seed=3, n=4000, spill=True) -> Path:
    """MoFlo XDP: 32 bit 整数。蛍光はリニアと対数の2通り、行列のラベルは列の番号。"""
    rng = np.random.default_rng(seed)
    names = ["TIME", "TIME2", "FSC-Height", "FSC-Area", "FSC-Width", "SSC-Height", "SSC-Area", "SSC-Width"]
    pne = [(0, 0)] * 8
    top = 2.0 ** 32
    cols = [rng.integers(0, 2 ** 32, n).astype(float), np.sort(rng.integers(2, 19, n)).astype(float)]
    cols += [np.clip(rng.normal(1.4e9, 4e8, n), 0, top - 1) for _ in range(6)]
    for k in (1, 2, 3):
        v = np.clip(np.concatenate([rng.lognormal(12, 1.0, n // 2), rng.lognormal(17, 0.6, n // 2)]), 1, top - 1)
        names += [f"FL{k}-Height", f"FL{k}-Log_Height"]
        cols += [v, np.clip(np.log10(v) / np.log10(top) * top, 0, top - 1)]
        pne += [(0, 0), (5, 0)]
    extra = {"$SPILLOVER": "3,10,12,14,1,0.2,0,0.1,1,0,0,0.3,1"} if spill else None
    return _write(path, names, cols, kind="I", pnr=[2 ** 32] * len(names), pne=pne, extra=extra)


def discover(path: Path, seed=4, n=3000, dyes=("BV421", "BB515", "PE"), detectors=6) -> Path:
    """BD FACSDiscover S8 / A8: 面積の上限 2^31。分離した色素・画像の特徴量・生の検出器が並ぶ。"""
    rng = np.random.default_rng(seed)
    names, cols, pnr = [], [], []

    def add(name, v, r):
        names.append(name)
        cols.append(v)
        pnr.append(r)

    for base, mid in (("FSC", 3e5), ("SSC (Violet)", 2e5), ("SSC (Imaging)", 1e5),
                      ("LightLoss (Imaging)", 5e4)):
        add(f"{base}-A", rng.lognormal(np.log(mid), 0.4, n), 2 ** 31)
        add(f"{base}-H", rng.uniform(5e3, 5e4, n), 65536)
        add(f"{base}-W", rng.uniform(300, 900, n), 4096)
        add(f"{base}-T", rng.uniform(100, 400, n), 1024)
    for d in dyes:
        add(f"{d}-A", _mix(rng, n, 400, 6e5), 2 ** 31)
    add("Autofluorescence 1-A", _mix(rng, n, 900, 5e3), 2 ** 31)
    add("Size (FSC)", rng.normal(300, 60, n), 10000)
    add("Eccentricity (FSC)", rng.uniform(0, 1, n), 1.1)
    add("Max Intensity (FSC)", rng.uniform(500, 6e4, n), 65536)
    add("Total Intensity (FSC)", rng.lognormal(12, 0.5, n), 2 * 10 ** 7)
    add("Delta CoM (FSC/eGFP)", rng.uniform(0, 20, n), 150)
    for k in range(1, detectors + 1):
        for f, r in (("A", 2 ** 31), ("H", 65536), ("W", 4096), ("T", 1024)):
            add(f"UV{k} ({370 + k})-{f}", rng.lognormal(7, 0.5, n), r)
    add("Saturated", np.zeros(n), 1)
    add("Time", np.sort(rng.uniform(0, 300, n)), 1024)
    add("Sorted", np.zeros(n), 1)
    add("EventNumber0", np.arange(n).astype(float), 2.0 ** 63)
    add("WaveformPresent", (np.arange(n) % 3 == 0).astype(float), 262144)
    return _write(path, names, cols, kind="F", pnr=pnr, version="FCS3.2")
