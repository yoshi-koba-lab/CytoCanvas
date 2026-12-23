"""人工の S8 データ（細胞らしい画像 + 画像と矛盾しない FCS パラメータ）。

    python3 tools/make_s8_demo.py <出力フォルダ>

★実データではない（円盤を描いただけ）。画面の確認・デモ用。
  抽出 TIFF のフォルダ付きの1本（Demo Tube）と、CVW 付きの1本（Demo CVW）を作る。
"""
import json, os, sys
from pathlib import Path
import numpy as np

out = Path(sys.argv[1]).expanduser()
BACKEND = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "backend")
sys.path.insert(0, BACKEND)
from core import cellview as cv
from api.fcswrite import write_fcs
sys.path.insert(0, os.path.join(BACKEND, "tests"))
from _s8_fixtures import cvw_block, write_cvw

rng = np.random.default_rng(42)
out.mkdir(parents=True, exist_ok=True)
NAMES = ["LightLoss (Imaging)", "FSC (Imaging)", "SSC (Imaging)",
         "Imaging BP 534/46", "Imaging BP 600/60", "Imaging BP 788/225"]

def cell_image(T, d, ecc, gran, memb, nuc, red, doublet):
    """[時間][キャリア 104] の6ページ。d = 直径（キャリア数）。"""
    t = np.arange(T)[:, None].astype(np.float32)
    c = np.arange(104)[None, :].astype(np.float32)
    cx, ct = 52 + rng.normal(0, 4), T / 2
    def ell(cx, ct, a, b):
        return ((c - cx) / a) ** 2 + ((t - ct) / b) ** 2
    a = d / 2; b = a / 1.2 * (1 + ecc)
    r = ell(cx, ct, a, b)
    body = np.clip(1.4 - r, 0, 1).astype(np.float32)
    ring = np.exp(-((np.sqrt(r) - 1) ** 2) / 0.012).astype(np.float32)
    if doublet:
        r2 = ell(cx + a * 1.6, ct + b * 0.4, a * 0.9, b * 0.9)
        body = np.maximum(body, np.clip(1.4 - r2, 0, 1))
        ring = np.maximum(ring, np.exp(-((np.sqrt(r2) - 1) ** 2) / 0.012))
    nr = ell(cx + a * 0.25, ct - b * 0.1, a * 0.45, b * 0.45)
    nucleus = np.clip(1.2 - nr, 0, 1).astype(np.float32)
    speck = (rng.random(body.shape) < 0.08 * gran).astype(np.float32) * body
    noise = lambda s: rng.normal(0, s, body.shape).astype(np.float32)
    ll = 1000 - 520 * body - 180 * ring + noise(12)
    fsc = 900 * body + 300 * ring + noise(15)
    ssc = 250 * body * gran + 1600 * speck + noise(15)
    g = 900 * memb * ring + 60 * memb * body + noise(10)
    o = 1400 * nuc * nucleus + noise(10)
    rr = 500 * red * body * (1 - nucleus) + noise(10)
    return [ll, fsc, ssc, g, o, rr]

def tube(stem, n, frac_imaged, cvw=False):
    fsc = rng.lognormal(np.log(8e4), 0.35, n)
    ssc = rng.lognormal(np.log(4e4), 0.6, n)
    memb = np.clip(rng.lognormal(-0.3, 0.8, n), 0, 4)          # 膜の標識（534）
    nucv = np.clip(rng.lognormal(-0.1, 0.5, n), 0, 4)          # 核の標識（600）
    red = (rng.random(n) < 0.3) * np.clip(rng.lognormal(0, 0.4, n), 0, 3)
    doublet = rng.random(n) < 0.06
    ecc = np.clip(rng.normal(0.08, 0.05, n), 0, 0.5) + doublet * 0.55
    imaged = np.flatnonzero((fsc > 5e4) & (rng.random(n) < frac_imaged))
    data = np.zeros((n, 9), dtype=np.float32)
    data[:, 0] = fsc; data[:, 1] = ssc
    data[:, 2] = memb * 9000 + rng.normal(0, 300, n)
    data[:, 3] = nucv * 12000 + rng.normal(0, 300, n)
    data[:, 4] = red * 7000 + rng.normal(0, 300, n)
    data[:, 5] = ecc
    data[:, 6] = (fsc / 8e4) ** 2 * 900 * (1 + doublet)        # Size（画素数）
    data[:, 7] = 1400 * nucv                                   # Max Intensity（600）
    data[imaged, 8] = 1
    chans = [{"name": "FSC-A", "pnr": 262144}, {"name": "SSC-A", "pnr": 262144},
             {"name": "BB515-A", "stain": "CD45"}, {"name": "PE-A", "stain": "DRAQ5"},
             {"name": "APC-Cy7-A", "stain": "CD3"},
             {"name": "Eccentricity (SSC (Imaging))", "pnr": 1},
             {"name": "Size (FSC (Imaging))", "pnr": 100000},
             {"name": "Max Intensity (Imaging BP 600/60)", "pnr": 100000},
             {"name": "WaveformPresent", "pnr": 2}]
    colors = {2: 12434877, 3: 4259839, 4: 16777088, 5: 65280, 6: 3325695, 7: 255}
    enabled = {2: True, 3: False, 4: False, 5: True, 6: True, 7: True}
    wall = {"ExportImages": True, "ChannelSettings": [
        {"ChannelName": NAMES[k - 2], "ChannelNumber": k, "Enabled": enabled[k], "Color": colors[k],
         "Threshold": 0.0 if k == 2 else 0.05, "Saturation": 1.0 if k == 2 else 0.8, "Gamma": 1.0,
         "Smoothing": 1} for k in range(2, 8)]}
    kw = {"$CYT": "BD FACSDiscover S8", "BD_IMAGEWALL_SETTINGS": json.dumps(wall), "$FIL": stem + ".fcs"}
    (out / f"{stem}.fcs").write_bytes(write_fcs(data, chans, extra_text=kw))
    folder = out / f"{stem}_images_20261016_1200_00"
    blocks = {}
    for ev in imaged:
        d = 20 + 26 * np.sqrt(fsc[ev] / 8e4)
        T = int(np.clip(d * 1.25 + 14, 28, 72))
        planes = cell_image(T, d, ecc[ev], np.clip(ssc[ev] / 4e4, 0.2, 4), memb[ev], nucv[ev], red[ev], doublet[ev])
        if cvw:
            # 時間 T 列 → hop 64 で T 列になるように、(104, T) の振幅として埋める
            amp = np.clip(planes[1].T / 25, 0, None)
            llamp = np.clip(planes[0].T / 25, 0, None)
            blocks[int(ev)] = cvw_block(int(ev), amp, hop=64, slot=3, light_loss=llamp)
        else:
            pages = [cv.TiffPage(NAMES[k], p.astype(np.float32), 73.3, 88.0) for k, p in enumerate(planes)]
            path = folder / cv.subfolder_of(int(ev)) / f"{stem}_{int(ev):08d}.tiff"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(cv.write_tiff_pages(pages))
    if cvw:
        write_cvw(out / f"{stem}.cvw", blocks, n_events=n)
    print(stem, "events", n, "imaged", len(imaged))

tube("Demo Tube", 14000, 0.12)
tube("Demo CVW", 3000, 0.06, cvw=True)
