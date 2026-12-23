"""S8 / A8 の細胞画像の**人工データ**を作る（テスト専用）。

★実データは使わない・リポジトリに入れない。形は core/cellview.py の冒頭に書いた
  出所（BD User's Guide と GateLab の実ファイル確認）どおりに作る。
  - 抽出 TIFF: ``<stem>_images_<日時>/<8桁サブフォルダ>/<stem>_<8桁番号>.tiff``、
    チャネルごとの float32 ページ（PageName）、[時間][キャリア 104]
  - CVW: CHORWAVE ヘッダ + 索引（24B/件）+ 4096B 単位のブロック + 末尾 JSON
  - FCS: WaveformPresent 列・画像特徴量の列・BD_IMAGEWALL_SETTINGS キーワード
"""

from __future__ import annotations

import json
import os
import struct
import zipfile
from pathlib import Path
from typing import Sequence

import numpy as np

from api.fcswrite import write_fcs
from core import cellview, tiffpages

CHANNEL_NAMES = ["LightLoss (Imaging)", "FSC", "SSC (Imaging)",
                 "Imaging BP 534/46", "Imaging BP 600/60", "Imaging BP 788/225"]
CARRIERS = 104


def cell_planes(event: int, time_len: int = 24) -> list[np.ndarray]:
    """イベントごとに違う「細胞」の平面（ファイルの並び = [時間][キャリア]）。

    中心とその大きさがイベント番号で決まる円盤。チャネルごとに明るさを変える。
    LightLoss は透過光（背景が明るく、細胞が暗い）。
    """
    t = np.arange(time_len, dtype=np.float32)[:, None]
    c = np.arange(CARRIERS, dtype=np.float32)[None, :]
    cx = 30 + (event * 7) % 40
    r = 6 + event % 5
    disk = (((c - cx) / r) ** 2 + ((t - time_len / 2) / (r / 2)) ** 2 <= 1).astype(np.float32)
    out = [1000.0 - 600.0 * disk]                          # LightLoss
    for k in range(1, len(CHANNEL_NAMES)):
        out.append(disk * (100.0 * k + event % 13) + 2.0 * np.sin(t + c + k))
    return [p.astype(np.float32) for p in out]


def write_cell_tiff(path: Path, event: int, time_len: int = 24, n_channels: int = 6) -> None:
    pages = [tiffpages.TiffPage(name=CHANNEL_NAMES[k], data=p, x_resolution=73.3, y_resolution=88.0)
             for k, p in enumerate(cell_planes(event, time_len)[:n_channels])]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(tiffpages.write_tiff_pages(pages))


def make_tiff_folder(root: Path, stem: str, events: Sequence[int], stamp: str = "20260101_0000_00",
                     subfolders: bool = True) -> Path:
    """Image Extractor と同じ形のフォルダを作る。"""
    folder = root / f"{stem}_images_{stamp}"
    for ev in events:
        sub = cellview.subfolder_of(ev) if subfolders else ""
        write_cell_tiff(folder / sub / f"{stem}_{ev:08d}.tiff", ev)
    return folder


def zip_folder(folder: Path) -> Path:
    zpath = folder.with_suffix(".zip")
    with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for p in sorted(folder.rglob("*")):
            if p.is_file():
                z.write(p, p.relative_to(folder.parent).as_posix())
    return zpath


def cvw_block(event_id: int, image: np.ndarray, *, hop: int = 64, slot: int = 3,
              light_loss: np.ndarray | None = None) -> bytes:
    """1イベントの波形ブロック。``image`` は (104, cols) の振幅で、列ごとに一定。

    行 k はキャリア（ビン 15 + k）。``hop`` サンプルごとに振幅を変えると、
    フレーム（256点）の開始位置 c*hop の列 c が image[:, c] になる（フレーム内で一定なら）。
    """
    rows, cols = image.shape
    n = (cols - 1) * hop + cellview.CVW_FRAME
    pages = -(-n * cellview.CVW_BYTES_PER_SAMPLE // cellview.CVW_PAGE)
    n_alloc = pages * cellview.CVW_PAGE // cellview.CVW_BYTES_PER_SAMPLE
    samples = np.full((n_alloc, cellview.CVW_CHANNELS), 32768.0)
    tt = np.arange(n_alloc)
    bins = np.arange(cellview.CARRIER_FIRST_BIN, cellview.CARRIER_FIRST_BIN + rows)
    carriers = np.cos(2 * np.pi * bins[:, None] * tt[None, :] / cellview.CVW_FRAME)   # (rows, n)

    def signal(img: np.ndarray) -> np.ndarray:
        # 列 c の振幅を [c*hop, c*hop+256) で一定にしたいので、各サンプルの振幅は
        # 「そのサンプルを含むフレームの最初の列」で決める（フレームが重ならない hop=256 なら厳密）。
        col_of = np.minimum(tt // hop, cols - 1)
        amp = img[:, col_of]                                                      # (rows, n)
        return (amp * carriers).sum(axis=0)

    samples[:, slot] += signal(image)
    if light_loss is not None:
        samples[:, 2] += signal(light_loss)
    samples = np.clip(np.round(samples), 0, 65535).astype("<u2")
    data = samples.tobytes()
    trailer = bytearray(cellview.CVW_PAGE)
    struct.pack_into("<5I", trailer, 0, cellview.CVW_TRAILER_MAGIC, cellview.CVW_CHANNELS,
                     cellview.CVW_FRAME, pages, event_id)
    return data + bytes(trailer)


def write_cvw(path: Path, blocks: dict[int, bytes], n_events: int,
              names: dict[int, str] | None = None, aspect: float = 0.3) -> None:
    """CHORWAVE ファイルを書く（blocks: イベント番号 → ブロック。無い番号は画像なし）。"""
    names = names or {2 + k: n for k, n in enumerate(CHANNEL_NAMES)}
    data_at = 256
    body = bytearray()
    index = []
    for ev in range(n_events):
        b = blocks.get(ev)
        if b is None:
            index.append((ev, 0, 0))
            continue
        index.append((ev, data_at + len(body), len(b)))
        body += b
    index_at = data_at + len(body)
    meta = {
        "version": "test", "recordingId": "rec-1", "recordingName": "synthetic",
        "namesForImageChannels": {str(k): v for k, v in names.items()},
        "lasers": [{"laserName": "Blue", "frameIndexes": [4, 5, 6, 7, 2, 3], "lightlossIndex": 2,
                    "pixelAspectRatio": aspect, "refPhasors": [0.0, 0.0], "intrinsicPhasors": {}}],
    }
    meta_bytes = b"\r\n" + json.dumps(meta).encode("utf-8")
    meta_at = index_at + n_events * cellview.CVW_INDEX_ENTRY
    head = bytearray(cellview.CVW_HEADER_BYTES)
    head[:8] = cellview.CVW_MAGIC
    struct.pack_into("<I", head, 0x08, cellview.CVW_VERSION)
    struct.pack_into("<I", head, 0x3C, n_events)
    struct.pack_into("<3Q", head, 0x40, index_at, data_at, meta_at)
    with open(path, "wb") as f:
        f.write(head)
        f.write(b"\x00" * (data_at - len(head)))
        f.write(body)
        for ev, off, size in index:
            f.write(struct.pack("<3Q", ev, off, size))
        f.write(meta_bytes)


IMAGEWALL_SETTINGS = json.dumps({
    "ExportImages": True,
    "ChannelSettings": [
        {"ChannelName": "LightLoss (Imaging)", "ChannelNumber": 2, "Enabled": True,
         "Color": 12434877, "Threshold": 0.0, "Saturation": 0.8, "Gamma": 1.0, "Smoothing": 1},
        {"ChannelName": "Imaging BP 600/60", "ChannelNumber": 6, "Enabled": False,
         "Color": 3325695, "Threshold": 0.1, "Saturation": 0.6, "Gamma": 1.5, "Smoothing": 2},
    ],
})


def write_s8_fcs(path: Path, n_events: int, imaged: Sequence[int], seed: int = 0,
                 keywords: dict | None = None) -> np.ndarray:
    """S8 風の FCS（FSC-A / SSC-A / 蛍光1本 / 画像特徴量 / WaveformPresent）。

    戻り値はデータ（N, PAR）。列の並び: FSC-A, SSC-A, FITC-A, Eccentricity, WaveformPresent。
    """
    rng = np.random.default_rng(seed)
    data = np.zeros((n_events, 5), dtype=np.float32)
    data[:, 0] = rng.uniform(1e4, 2e5, n_events)
    data[:, 1] = rng.uniform(1e4, 2e5, n_events)
    data[:, 2] = rng.normal(1000, 300, n_events)
    data[:, 3] = np.arange(n_events, dtype=np.float32) / max(1, n_events)   # 番号に比例（並べ替えの検証用）
    data[np.asarray(list(imaged), dtype=int), 4] = 1.0
    channels = [
        {"name": "FSC-A", "pnr": 262144}, {"name": "SSC-A", "pnr": 262144},
        {"name": "FITC-A", "pnr": 262144}, {"name": "Eccentricity", "pnr": 1},
        {"name": cellview.WAVEFORM_PRESENT, "pnr": 2},
    ]
    extra = {"$CYT": "BD FACSDiscover S8", cellview.IMAGEWALL_KEYWORD: IMAGEWALL_SETTINGS,
             "$FIL": os.path.basename(str(path))}
    extra.update(keywords or {})
    path.write_bytes(write_fcs(data, channels, extra_text=extra))
    return data
