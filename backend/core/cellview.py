"""
core/cellview.py -- BD FACSDiscover S8 / A8 の CellView 細胞画像を読む。

画像は FCS の中には無い。FCS の隣に別ファイルで置かれる。出所は3通りあり、この順に使う。

  1. BD CellView Image Extractor が書いた **TIFF のフォルダ** ``<FCS名>_images_<日時>/``
  2. 同じものの **zip** ``<FCS名>_images_<日時>.zip``（公開データはこの形で配られる）
  3. FACSChorus が書き出す **波形ファイル** ``<FCS名>.cvw``
     ★これは**近似の復号**。BD の Image Extractor が書く画像とは一致しない
       （GateLab の実測で FSC 0.83 / SSC 0.91 の相関）。TIFF があれば必ず TIFF を使う。
       画面にも「近似」と出す（:attr:`ImageSource.approximate`）。

形式の出所
----------
* フォルダ構成（1万イベントごとのサブフォルダ ``00000000``, ``00010000`` …、
  画像を保存する母集団に入ったイベントだけに画像がある、CVW は抽出後に削除される）:
  BD FACSDiscover S8 Cell Sorter with BD CellView Image Technology User's Guide, 6章。
* ファイル名 ``<チューブ名>_<8桁の FCS イベント番号（0 始まり）>.tiff``、1ファイルに
  チャネルごとの float32 ページ（PageName タグ = チャネル名、並びは ``[時間][キャリア 104]``）、
  画素の縦横比 1.2、FCS の ``WaveformPresent`` 列、``BD_IMAGEWALL_SETTINGS`` キーワード、
  CVW の容器と復号のやり方:
  GateLab（MIT License, Copyright (c) 2026 David G. Priest,
  https://github.com/david-priest/GateLab）が実ファイルで確かめた結果。
  ★BD は CVW の形式を公開していない。CVW についての知見はすべて GateLab による。

公開データ（CC BY 4.0）で確かめたこと
  - A8（Zenodo 15726118）: TIFF の番号 = 0 始まりの FCS イベント番号（先頭 2000 イベントで
    1117/1117 一致、±1 ずらすと 499 件ずれる）。名前の接頭辞は FCS 名ではなく**チューブ名**
    （``M56_00001301.tiff``）。ページは float32 ``[時間][104]``・PageName あり・
    解像度 73.33 / 88（縦横比 1.2）。zip には ``__MACOSX/`` と ``.DS_Store`` が混じる
  - S8（Zenodo 19221995）: CVW は版 2、索引の件数 = FCS の $TOT、索引の i 番目 = FCS の
    i 番目（eventId は取得時の通し番号で i と違う）。実ブロックの復号は 104 × 41〜77
  - どちらも WaveformPresent などは FCS 3.2 の $PnDATATYPE=I（core/fcs.py が読み直す）

★まだ確かめていないこと（実データが届いたら ``tests/test_cellview_real.py`` で固定する）
  - 画像の向き（``[時間][キャリア]`` を転置して横 = 流れの向き）が BD の画面と同じか
  - 表示の既定（BD_IMAGEWALL_SETTINGS の Threshold / Saturation が何の「全幅」に対する割合か）
  - 同じ記録の抽出 TIFF と CVW の近似復号の違い（公開データに対になったものが無い）
"""

from __future__ import annotations

import json
import os
import posixpath
import re
import struct
import threading
import zipfile
from collections import Counter, OrderedDict
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

import numpy as np

from .hostile import read_member
from .tiffpages import CellViewError, TiffPage, read_tiff_pages

# ---------------------------------------------------------------------------
# 定数
# ---------------------------------------------------------------------------

#: 1つのサブフォルダに入るイベント数（User's Guide 6章）。
SUBFOLDER_SPAN = 10_000

#: TIFF の1ページ目が対応するチャネル番号（CVW の slot と同じ番号を使う）。
#: 2 = LightLoss, 3 = FSC, 4 = SSC, 5〜7 = 蛍光（534/46, 600/60, 788/225）。
FIRST_SLOT = 2

#: 抽出 TIFF の画素の縦横比（列の幅 / 行の高さ）。解像度タグが無いときの既定。
DEFAULT_ASPECT = 1.2

#: 画像のある/ないを示す FCS の列（1 = 画像あり）。
WAVEFORM_PRESENT = "WaveformPresent"

#: FACSChorus が自分の画像ウォールで使った表示設定（JSON）。
IMAGEWALL_KEYWORD = "BD_IMAGEWALL_SETTINGS"

#: 画像特徴量を計算したマスクの設定（JSON）。
FIRE_KEYWORD = "BDFIRESETTINGS"

#: 設定が無いファイルの色（slot ごと）: 灰・黄・水色・緑・橙・赤。
DEFAULT_COLORS: dict[int, str] = {
    2: "#bdbdbd", 3: "#ffff40", 4: "#80ffff", 5: "#00ff00", 6: "#ffbe32", 7: "#ff0000",
}

_TIFF_NAME = re.compile(r"^(.*?)(\d{6,})(\.tiff?)$", re.IGNORECASE)
_SUBFOLDER = re.compile(r"^\d{8}$")
_DIGITS = re.compile(r"^[0-9]+$")


# ---------------------------------------------------------------------------
# ファイル名の規則
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Naming:
    """抽出 TIFF のファイル名の規則: ``<prefix><番号を digits 桁で 0 埋め><suffix>``。

    ``offset`` は「ファイル名の番号 − FCS のイベント番号（0 始まり）」。
    GateLab の確認では 0。ずれたファイルが来たらここで直す（FlowJo の対応付け
    ダイアログと同じ考え方）。
    """

    prefix: str
    digits: int
    suffix: str
    layout: str = "subfolders"          # "subfolders" | "flat"
    offset: int = 0

    def number_of(self, file_name: str) -> int | None:
        """ファイル名に入っている番号。この規則のファイルでなければ None。"""
        if not file_name.startswith(self.prefix):
            return None
        if not file_name.lower().endswith(self.suffix.lower()):
            return None
        middle = file_name[len(self.prefix): len(file_name) - len(self.suffix)]
        if not _DIGITS.match(middle):
            return None
        return int(middle)

    def file_name(self, number: int) -> str:
        return f"{self.prefix}{number:0{self.digits}d}{self.suffix}"

    def to_dict(self) -> dict[str, Any]:
        return {"prefix": self.prefix, "digits": self.digits, "suffix": self.suffix,
                "layout": self.layout, "offset": self.offset}

    @staticmethod
    def from_dict(d: dict[str, Any]) -> "Naming":
        try:
            digits = int(d["digits"])
        except (KeyError, TypeError, ValueError):
            raise CellViewError("naming.digits が無い・数でない")
        if not 1 <= digits <= 18:
            raise CellViewError(f"naming.digits が範囲外: {digits}")
        layout = str(d.get("layout") or "subfolders")
        if layout not in ("subfolders", "flat"):
            raise CellViewError(f"naming.layout が不正: {layout}")
        return Naming(prefix=str(d.get("prefix") or ""), digits=digits,
                      suffix=str(d.get("suffix") or ".tiff"), layout=layout,
                      offset=int(d.get("offset") or 0))


def infer_naming(file_name: str, layout: str = "subfolders") -> Naming | None:
    """1つのファイル名から規則を読む。抽出 TIFF の名前でなければ None。"""
    m = _TIFF_NAME.match(file_name)
    if not m:
        return None
    return Naming(prefix=m.group(1), digits=len(m.group(2)), suffix=m.group(3), layout=layout)


def infer_naming_from(names: Iterable[str], layout: str = "subfolders",
                      sample: int = 64) -> Naming | None:
    """先頭の数十件の**多数決**で規則を決める。

    ★1件目だけで決めない。フォルダに別の名前の TIFF が1枚混じっていると
      （手で置いた見本など）、残り全部が「規則に合わない」で捨てられる。
    """
    votes: Counter[tuple[str, int, str]] = Counter()
    for name in names:
        n = infer_naming(name, layout)
        if n is None:
            continue
        votes[(n.prefix, n.digits, n.suffix.lower())] += 1
        if sum(votes.values()) >= sample:
            break
    if not votes:
        return None
    (prefix, digits, suffix), _ = votes.most_common(1)[0]
    return Naming(prefix=prefix, digits=digits, suffix=suffix, layout=layout)


def subfolder_of(number: int) -> str:
    """番号が入るサブフォルダの名前（1万で切り捨てて8桁）。"""
    return f"{(number // SUBFOLDER_SPAN) * SUBFOLDER_SPAN:08d}"


# ---------------------------------------------------------------------------
# 1細胞の画像
# ---------------------------------------------------------------------------

@dataclass
class CellImage:
    """1イベントの画像。表示の向きにそろえた ``(rows, cols)`` の平面をチャネルごとに持つ。

    rows = キャリア（流路を横切る向き、104）、cols = 時間（流れの向き）。
    ``aspect`` は列の幅 / 行の高さ。描くときは横幅を ``cols * aspect`` にすると実寸の形になる。
    """

    event: int
    rows: int
    cols: int
    aspect: float
    slots: list[int]
    names: list[str]
    planes: list[np.ndarray]

    @property
    def nbytes(self) -> int:
        return int(sum(p.nbytes for p in self.planes))

    def plane(self, slot: int) -> np.ndarray | None:
        try:
            return self.planes[self.slots.index(slot)]
        except ValueError:
            return None


def image_from_pages(event: int, pages: Sequence[TiffPage], transpose: bool = True,
                     slots: Sequence[int] | None = None) -> CellImage:
    """TIFF のページ → 画像。ページ k は slot ``FIRST_SLOT + k``。

    ★ページの並びは ``[時間][キャリア]``（幅 104 がキャリア）。転置して
      横 = 時間（流れの向き）にする（GateLab と同じ向き。BD の画面の向きは要確認）。
    ★ページごとに大きさが違うときは共通の最小の大きさに切りそろえる。
    """
    if not pages:
        raise CellViewError("ページが無い")
    h = min(p.data.shape[0] for p in pages)
    w = min(p.data.shape[1] for p in pages)
    wanted = list(slots) if slots is not None else [FIRST_SLOT + k for k in range(len(pages))]
    planes: list[np.ndarray] = []
    got_slots: list[int] = []
    names: list[str] = []
    for slot in wanted:
        k = slot - FIRST_SLOT
        if not 0 <= k < len(pages):
            continue
        d = pages[k].data[:h, :w]
        planes.append(np.ascontiguousarray(d.T if transpose else d, dtype=np.float32))
        got_slots.append(slot)
        names.append(pages[k].name or f"Channel {slot}")
    first = pages[0]
    if first.x_resolution and first.y_resolution and first.x_resolution > 0 and first.y_resolution > 0:
        # ★GateLab の約束（BD の抽出画像と見比べて確かめたもの）: yRes / xRes。
        aspect = first.y_resolution / first.x_resolution
        if not transpose:
            aspect = 1.0 / aspect
    else:
        aspect = DEFAULT_ASPECT if transpose else 1.0 / DEFAULT_ASPECT
    if not (np.isfinite(aspect) and aspect > 0):
        aspect = DEFAULT_ASPECT
    rows, cols = (w, h) if transpose else (h, w)
    return CellImage(event=event, rows=rows, cols=cols, aspect=float(aspect),
                     slots=got_slots, names=names, planes=planes)


# ---------------------------------------------------------------------------
# CVW（FACSChorus の波形ファイル）── 近似の復号
# ---------------------------------------------------------------------------

CVW_MAGIC = b"CHORWAVE"
CVW_VERSION = 2
CVW_HEADER_BYTES = 128
CVW_INDEX_ENTRY = 24
CVW_FRAME = 256
CVW_CHANNELS = 8
CVW_PAGE = 4096
CVW_BYTES_PER_SAMPLE = CVW_CHANNELS * 2
CVW_TRAILER_MAGIC = 0xBDBDBDBD
#: キャリアが乗る DFT のビン（256点フレームの 15〜118 = 104本）。
CARRIER_FIRST_BIN = 15
CARRIER_LAST_BIN = 118
CARRIER_ROWS = CARRIER_LAST_BIN - CARRIER_FIRST_BIN + 1
#: BD の抽出画像と同じ「64サンプルで1列」。
NATIVE_HOP = 64


def decode_cvw_block(block: bytes, slots: Sequence[int], light_loss_slot: int | None,
                     hop: int = NATIVE_HOP) -> tuple[list[np.ndarray], int, int]:
    """1イベントの波形ブロック → 平面（``(104, cols)`` × slots）。

    FIRE（周波数で行を分ける撮像）: 1本の検出器の時系列に全行が別々のキャリアで
    乗っている。256 サンプルの矩形フレームを ``hop`` ずつずらし、各フレームの
    ビン 15〜118 の振幅を1列にする（キャリアは 256 サンプルでちょうど周期的なので
    窓をかけない方が隣の行に漏れない）。LightLoss は透過光なので、行ごとに
    端の列の明るさで割って背景を 1 にそろえる。
    """
    if len(block) < CVW_PAGE or len(block) % CVW_PAGE:
        raise CellViewError(f"CVW のブロック長 {len(block)} が 4096 の倍数でない")
    magic, channels, frame, data_pages, _event_id = struct.unpack_from("<5I", block, len(block) - CVW_PAGE)
    if magic != CVW_TRAILER_MAGIC:
        raise CellViewError("CVW のブロックに末尾の印が無い")
    if channels != CVW_CHANNELS or frame != CVW_FRAME:
        raise CellViewError(f"CVW のブロックが {channels} ch / {frame} 点フレーム（読めるのは 8 / 256）")
    if (data_pages + 1) * CVW_PAGE != len(block):
        raise CellViewError("CVW のブロックのページ数が末尾の記載と合わない")
    n = data_pages * CVW_PAGE // CVW_BYTES_PER_SAMPLE
    samples = np.frombuffer(block, dtype="<u2", count=n * CVW_CHANNELS).reshape(n, CVW_CHANNELS)
    hop = max(1, int(hop))
    cols = 0 if n < CVW_FRAME else (n - CVW_FRAME) // hop + 1
    if cols <= 0:
        raise CellViewError("CVW のブロックが短すぎて画像にならない")
    idx = np.arange(cols)[:, None] * hop + np.arange(CVW_FRAME)[None, :]
    planes: list[np.ndarray] = []
    for slot in slots:
        x = samples[:, slot].astype(np.float32)
        frames = x[idx]
        frames -= frames.mean(axis=1, keepdims=True)
        mag = np.abs(np.fft.rfft(frames, axis=1))[:, CARRIER_FIRST_BIN: CARRIER_LAST_BIN + 1]
        plane = np.ascontiguousarray(mag.T, dtype=np.float32)
        if light_loss_slot is not None and slot == light_loss_slot:
            edge = max(1, cols // 10)
            bg = (plane[:, :edge].sum(axis=1) + plane[:, cols - edge:].sum(axis=1)) / (2 * edge)
            bg[~(bg > 0)] = 1.0
            plane = (plane / bg[:, None]).astype(np.float32)
        planes.append(plane)
    return planes, CARRIER_ROWS, cols


# ---------------------------------------------------------------------------
# 画像の出所
# ---------------------------------------------------------------------------

class ImageSource:
    """1サンプルの画像の出所。``events`` は画像のある FCS イベント番号（昇順）。"""

    kind = ""
    approximate = False

    def __init__(self, path: str) -> None:
        self.path = path
        self.events = np.zeros(0, dtype=np.int64)
        self.channels: list[tuple[int, str]] = []
        self.naming: Naming | None = None
        self.transpose = True
        self.problems: list[str] = []

    # ---- 共通 ----------------------------------------------------------
    def position(self, event: int) -> int:
        """``events`` の中の位置。画像が無ければ -1。"""
        i = int(np.searchsorted(self.events, event))
        return i if i < len(self.events) and int(self.events[i]) == event else -1

    def has(self, event: int) -> bool:
        return self.position(event) >= 0

    def clip_to(self, n_events: int) -> None:
        """FCS のイベント数を超える番号を捨てる（ずれていれば problems に残す）。"""
        bad = (self.events < 0) | (self.events >= n_events)
        if bad.any():
            self.problems.append(
                f"画像の番号のうち {int(bad.sum())} 件が FCS のイベント範囲（0〜{n_events - 1}）の外。"
                "番号の対応（offset）が違う可能性がある")
            self._keep(~bad)

    def _keep(self, keep: np.ndarray) -> None:
        self.events = self.events[keep]

    def read(self, event: int) -> CellImage:              # pragma: no cover - 抽象
        raise NotImplementedError

    def close(self) -> None:
        pass

    def summary(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "path": self.path,
            "approximate": self.approximate,
            "n_images": int(len(self.events)),
            "channels": [{"slot": s, "name": n} for s, n in self.channels],
            "naming": self.naming.to_dict() if self.naming else None,
            "transpose": self.transpose,
            "problems": list(self.problems),
        }

    def _channels_from_first(self) -> None:
        if not len(self.events):
            return
        img = self.read(int(self.events[0]))
        self.channels = list(zip(img.slots, img.names))


def _index_names(entries: Sequence[tuple[str, int]], naming: Naming
                 ) -> tuple[np.ndarray, np.ndarray, int]:
    """(ファイル名, 置き場所の番号) の列 → (番号, 置き場所, 規則に合わなかった数)。"""
    numbers = np.empty(len(entries), dtype=np.int64)
    where = np.empty(len(entries), dtype=np.int32)
    n = 0
    unmatched = 0
    for name, k in entries:
        num = naming.number_of(name)
        if num is None:
            unmatched += 1
            continue
        numbers[n] = num
        where[n] = k
        n += 1
    return numbers[:n], where[:n], unmatched


class _IndexedTiffSource(ImageSource):
    """番号 → 置き場所 の索引を持つ TIFF の出所（フォルダ / zip の共通部分）。"""

    def _build(self, entries: Sequence[tuple[str, int]], naming: Naming | None,
               layout: str) -> None:
        if naming is None:
            naming = infer_naming_from((name for name, _k in entries), layout)
            if naming is None:
                raise CellViewError("抽出 TIFF の名前（<名前>_<6桁以上の番号>.tif(f)）のファイルが無い")
        self.naming = naming
        numbers, where, unmatched = _index_names(entries, naming)
        if unmatched:
            n_tiff = sum(1 for name, _k in entries if name.lower().endswith((".tif", ".tiff")))
            if n_tiff > len(numbers):
                self.problems.append(f"名前の規則に合わない TIFF が {n_tiff - len(numbers)} 件ある（無視した）")
        events = numbers - naming.offset
        order = np.argsort(events, kind="stable")
        events = events[order]
        where = where[order]
        if len(events) > 1:
            dup = np.flatnonzero(np.diff(events) == 0)
            if len(dup):
                self.problems.append(f"同じ番号の TIFF が {len(dup)} 件重複している（先のものを使う）")
                keep = np.ones(len(events), dtype=bool)
                keep[dup + 1] = False
                events, where = events[keep], where[keep]
        self.events = events
        self._where = where

    def _keep(self, keep: np.ndarray) -> None:
        self.events = self.events[keep]
        self._where = self._where[keep]


class TiffFolderSource(_IndexedTiffSource):
    """Image Extractor が書いたフォルダ（サブフォルダあり / 直置きの両方）。"""

    kind = "tiff-folder"

    def __init__(self, root: str, naming: Naming | None = None, transpose: bool = True) -> None:
        super().__init__(root)
        if not os.path.isdir(root):
            raise CellViewError(f"フォルダが無い: {root}")
        self.transpose = transpose
        with os.scandir(root) as it:
            subdirs = sorted(en.name for en in it if en.is_dir() and _SUBFOLDER.match(en.name))
        layout = "subfolders" if subdirs else "flat"
        if naming is not None and naming.layout != layout:
            naming = Naming(naming.prefix, naming.digits, naming.suffix, layout, naming.offset)
        self._dirs = subdirs if subdirs else [""]
        entries: list[tuple[str, int]] = []
        misplaced = 0
        for k, d in enumerate(self._dirs):
            p = os.path.join(root, d) if d else root
            with os.scandir(p) as it:
                for en in it:
                    if en.name.startswith(".") or not en.is_file():
                        continue
                    entries.append((en.name, k))
        self._build(entries, naming, layout)
        if subdirs and self.naming is not None:
            for ev, k in zip(self.events[:: max(1, len(self.events) // 2000)],
                             self._where[:: max(1, len(self.events) // 2000)]):
                if subfolder_of(int(ev) + self.naming.offset) != self._dirs[int(k)]:
                    misplaced += 1
            if misplaced:
                self.problems.append("サブフォルダの名前と番号が合わない TIFF がある（置き場所はそのまま使う）")
        self._channels_from_first()

    def file_path(self, event: int) -> str | None:
        i = self.position(event)
        if i < 0 or self.naming is None:
            return None
        d = self._dirs[int(self._where[i])]
        name = self.naming.file_name(event + self.naming.offset)
        return os.path.join(self.path, d, name) if d else os.path.join(self.path, name)

    def read(self, event: int) -> CellImage:
        p = self.file_path(event)
        if p is None:
            raise CellViewError(f"イベント {event} に画像が無い")
        with open(p, "rb") as f:
            buf = f.read()
        return image_from_pages(event, read_tiff_pages(buf), self.transpose)


class TiffZipSource(_IndexedTiffSource):
    """抽出フォルダを zip にしたもの（中身をその場で読む。展開しない）。"""

    kind = "tiff-zip"

    def __init__(self, zpath: str, naming: Naming | None = None, transpose: bool = True) -> None:
        super().__init__(zpath)
        self.transpose = transpose
        try:
            self._zf = zipfile.ZipFile(zpath)
        except (OSError, zipfile.BadZipFile) as exc:
            raise CellViewError(f"zip を開けない: {exc}")
        self._lock = threading.Lock()
        self._infos = [i for i in self._zf.infolist() if not i.is_dir()]
        layout = "flat"
        entries: list[tuple[str, int]] = []
        for k, info in enumerate(self._infos):
            base = posixpath.basename(info.filename)
            if base.startswith("."):
                continue
            parent = posixpath.basename(posixpath.dirname(info.filename))
            if _SUBFOLDER.match(parent):
                layout = "subfolders"
            entries.append((base, k))
        if naming is not None and naming.layout != layout:
            naming = Naming(naming.prefix, naming.digits, naming.suffix, layout, naming.offset)
        self._build(entries, naming, layout)
        self._channels_from_first()

    def read(self, event: int) -> CellImage:
        i = self.position(event)
        if i < 0:
            raise CellViewError(f"イベント {event} に画像が無い")
        info = self._infos[int(self._where[i])]
        try:
            with self._lock:
                buf = read_member(self._zf, info)
        except zipfile.BadZipFile as exc:
            raise CellViewError(str(exc)) from exc
        return image_from_pages(event, read_tiff_pages(buf), self.transpose)

    def close(self) -> None:
        try:
            self._zf.close()
        except Exception:
            pass


class CvwSource(ImageSource):
    """FACSChorus の波形ファイル（.cvw）。★近似の復号（BD の画像と一致しない）。"""

    kind = "cvw"
    approximate = True

    def __init__(self, path: str, hop: int = NATIVE_HOP) -> None:
        super().__init__(path)
        self.hop = hop
        self._lock = threading.Lock()
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            head = f.read(CVW_HEADER_BYTES)
            if len(head) < CVW_HEADER_BYTES or head[:8] != CVW_MAGIC:
                raise CellViewError("FACSChorus の波形ファイルではない（CHORWAVE の印が無い）")
            version = struct.unpack_from("<I", head, 0x08)[0]
            if version != CVW_VERSION:
                raise CellViewError(f"CVW の版 {version} は読めない（読めるのは {CVW_VERSION}）")
            n = struct.unpack_from("<I", head, 0x3C)[0]
            index_at, data_at, meta_at = struct.unpack_from("<3Q", head, 0x40)
            if data_at < CVW_HEADER_BYTES or index_at < data_at or meta_at < index_at + n * CVW_INDEX_ENTRY:
                raise CellViewError("CVW のヘッダの位置情報の順番がおかしい")
            if meta_at >= size:
                raise CellViewError("CVW が途中で切れている（メタデータが無い）")
            f.seek(index_at)
            raw = f.read(n * CVW_INDEX_ENTRY)
            if len(raw) < n * CVW_INDEX_ENTRY:
                raise CellViewError("CVW の索引が途中で切れている")
            table = np.frombuffer(raw, dtype="<u8").reshape(n, 3)
            f.seek(meta_at)
            text = f.read(size - meta_at).decode("utf-8", "replace")
        self.n_entries = int(n)
        self._offsets = table[:, 1].astype(np.int64)
        self._sizes = table[:, 2].astype(np.int64)
        bad = (self._sizes > 0) & (self._offsets + self._sizes > index_at)
        if bad.any():
            raise CellViewError(f"CVW のブロックが {int(bad.sum())} 件、データ領域をはみ出している")
        self.events = np.flatnonzero(self._sizes > 0).astype(np.int64)
        start = text.find("{")
        if start < 0:
            raise CellViewError("CVW の末尾にメタデータ（JSON）が無い")
        try:
            meta = json.loads(text[start:])
        except json.JSONDecodeError as exc:
            raise CellViewError(f"CVW のメタデータが JSON として読めない: {exc}")
        names = meta.get("namesForImageChannels") or {}
        self.channels = sorted((int(k), str(v)) for k, v in names.items() if str(k).isdigit())
        if not self.channels:
            raise CellViewError("CVW のメタデータに画像チャネルの名前が無い")
        lasers = meta.get("lasers") or []
        laser = lasers[0] if lasers and isinstance(lasers[0], dict) else {}
        ll = laser.get("lightlossIndex")
        self.light_loss_slot = int(ll) if isinstance(ll, (int, float)) and ll >= 0 else None
        par = laser.get("pixelAspectRatio")
        par = float(par) if isinstance(par, (int, float)) and par > 0 else 0.3
        #: ★メタデータの縦横比は 16 サンプル刻みのもの。hop に比例して列が広がる。
        self.aspect = par * (self.hop / 16.0)
        self.recording_name = str(meta.get("recordingName") or "")
        self.version = str(meta.get("version") or "")

    def read(self, event: int) -> CellImage:
        if not 0 <= event < self.n_entries or self._sizes[event] <= 0:
            raise CellViewError(f"イベント {event} に画像が無い")
        off, size = int(self._offsets[event]), int(self._sizes[event])
        with self._lock, open(self.path, "rb") as f:
            f.seek(off)
            block = f.read(size)
        slots = [s for s, _n in self.channels]
        planes, rows, cols = decode_cvw_block(block, slots, self.light_loss_slot, self.hop)
        return CellImage(event=event, rows=rows, cols=cols, aspect=self.aspect,
                         slots=slots, names=[n for _s, n in self.channels], planes=planes)

    def summary(self) -> dict[str, Any]:
        d = super().summary()
        d["n_entries"] = self.n_entries
        d["hop"] = self.hop
        return d


def open_source(path: str, *, naming: Naming | None = None, transpose: bool = True,
                n_events: int | None = None) -> ImageSource:
    """パスの種類（フォルダ / .zip / .cvw）で出所を開く。"""
    ap = os.path.abspath(os.path.expanduser(path))
    if os.path.isdir(ap):
        src: ImageSource = TiffFolderSource(ap, naming, transpose)
    elif ap.lower().endswith(".zip") and os.path.isfile(ap):
        src = TiffZipSource(ap, naming, transpose)
    elif ap.lower().endswith(".cvw") and os.path.isfile(ap):
        src = CvwSource(ap)
    elif not os.path.exists(ap):
        raise CellViewError(f"パスが無い: {path}")
    else:
        raise CellViewError("画像の出所として読めない（抽出 TIFF のフォルダ・その zip・.cvw のどれか）")
    if n_events is not None:
        if isinstance(src, CvwSource) and src.n_entries != n_events:
            src.problems.append(
                f"CVW のイベント数 {src.n_entries} と FCS のイベント数 {n_events} が違う（別の記録の可能性）")
        src.clip_to(n_events)
    return src


def discover(fcs_path: str) -> list[dict[str, Any]]:
    """FCS の隣にある画像の出所の候補（使う順）。

    抽出フォルダの名前は「FCS のファイル名（拡張子なし）」+ ``_images_`` + 何か
    （FCS Express / FlowJo と同じ探し方）。新しい日時のものを先にする。
    """
    d = os.path.dirname(os.path.abspath(fcs_path))
    stem = os.path.splitext(os.path.basename(fcs_path))[0]
    folders: list[str] = []
    zips: list[str] = []
    cvws: list[str] = []
    try:
        with os.scandir(d) as it:
            for en in it:
                name = en.name
                if name.startswith("."):
                    continue
                if name == stem + "_images" or name.startswith(stem + "_images_"):
                    if en.is_dir():
                        folders.append(en.path)
                    elif name.lower().endswith(".zip") and en.is_file():
                        zips.append(en.path)
                elif name.lower() == (stem + ".cvw").lower() and en.is_file():
                    cvws.append(en.path)
    except OSError:
        return []
    out = [{"kind": "tiff-folder", "path": p} for p in sorted(folders, reverse=True)]
    out += [{"kind": "tiff-zip", "path": p} for p in sorted(zips, reverse=True)]
    out += [{"kind": "cvw", "path": p} for p in cvws]
    return out


def is_image_folder_name(name: str) -> bool:
    """フォルダ読み込みの再帰で潜らない名前（抽出フォルダ）。

    ★8桁の数字だけの名前は見ない。抽出フォルダの中のサブフォルダはそれだが、
      日付（20250411 など）で実験フォルダを作る人も多く、そちらを読み飛ばしてしまう。
      サブフォルダは抽出フォルダの中にしか無いので、抽出フォルダで止めれば足りる。
    """
    return "_images_" in name or name.endswith("_images")


# ---------------------------------------------------------------------------
# 表示の既定（FACSChorus の画像ウォールの設定）
# ---------------------------------------------------------------------------

def colorref_to_hex(value: Any) -> str | None:
    """Windows の COLORREF（0x00BBGGRR）→ ``#rrggbb``。"""
    try:
        n = int(value) & 0xFFFFFF
    except (TypeError, ValueError):
        return None
    r, g, b = n & 0xFF, (n >> 8) & 0xFF, (n >> 16) & 0xFF
    return f"#{r:02x}{g:02x}{b:02x}"


def _keyword(keywords: dict[str, Any], name: str) -> Any:
    if name in keywords:
        return keywords[name]
    up = name.upper()
    for k, v in keywords.items():
        if str(k).upper() == up:
            return v
    return None


def display_defaults(channels: Sequence[tuple[int, str]],
                     keywords: dict[str, Any] | None = None) -> tuple[list[dict[str, Any]], str]:
    """チャネルごとの表示の既定と、その出所（``"fcs"`` / ``"default"``）。

    black / white は「全幅」に対する割合（全幅は :func:`measure_scale` が測る）。
    """
    given: dict[int, dict[str, Any]] = {}
    raw = _keyword(keywords or {}, IMAGEWALL_KEYWORD)
    if isinstance(raw, str) and raw.strip():
        try:
            doc = json.loads(raw)
            for entry in doc.get("ChannelSettings") or []:
                if not isinstance(entry, dict) or not isinstance(entry.get("ChannelNumber"), (int, float)):
                    continue
                black = float(entry.get("Threshold") or 0.0)
                white = entry.get("Saturation")
                white = float(white) if isinstance(white, (int, float)) else 0.8
                black = min(max(black, 0.0), 1.0)
                white = min(max(white, 0.0), 1.0)
                if white <= black:
                    white = min(1.0, black + 0.05)
                gamma = entry.get("Gamma")
                smoothing = entry.get("Smoothing")
                given[int(entry["ChannelNumber"])] = {
                    "enabled": entry.get("Enabled") is True,
                    "color": colorref_to_hex(entry.get("Color")),
                    "black": black,
                    "white": white,
                    "gamma": min(max(float(gamma), 0.1), 10.0) if isinstance(gamma, (int, float)) else 1.0,
                    "smoothing": int(min(max(round(float(smoothing)), 0), 8)) if isinstance(smoothing, (int, float)) else 1,
                }
        except (ValueError, TypeError, AttributeError):
            given = {}            # ★壊れた設定で何も見えなくなるよりは既定で出す
    out: list[dict[str, Any]] = []
    for slot, name in channels:
        g = given.get(slot)
        out.append({
            "slot": slot,
            "name": name,
            "enabled": g["enabled"] if g else True,
            "color": (g.get("color") if g else None) or DEFAULT_COLORS.get(slot, "#ffffff"),
            "black": g["black"] if g else 0.0,
            "white": g["white"] if g else 0.8,
            "gamma": g["gamma"] if g else 1.0,
            "smoothing": g["smoothing"] if g else 1,
        })
    return out, ("fcs" if given else "default")


def imaging_mask(keywords: dict[str, Any] | None) -> dict[str, Any] | None:
    """FACSChorus が画像特徴量を計算したマスク（BDFIRESETTINGS）。無ければ None。"""
    raw = _keyword(keywords or {}, FIRE_KEYWORD)
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        doc = json.loads(raw)
        first = (doc.get("ImagingMaskSettings") or {}).get("MaskConfiguration")[0]
        slot = int(first["InputChannelId"])
        frac = float(first["Threshold"]) / 65535.0
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        return None
    if not 0 < frac < 1:
        return None
    return {"slot": slot, "fraction": frac}


def light_loss_slots(channels: Sequence[tuple[int, str]]) -> list[int]:
    return [s for s, n in channels if re.match(r"^\s*light\s*loss", n, re.IGNORECASE)]


def measure_scale(images: Sequence[CellImage], light_loss: Iterable[int] = (),
                  quantile: float = 0.999, floor_medians: float = 20.0) -> dict[int, float]:
    """チャネルごとの「全幅」: 画像を数十枚まとめた画素の 99.9 パーセンタイル。

    ★雑音だけのチャネルを全幅に引き伸ばさないよう、|値| の中央値の 20 倍を下限にする
      （雑音の 99.9% 点は中央値の約3倍。GateLab と同じ考え方）。LightLoss は
      背景そのものが信号（透過光）なので下限を付けない。
    """
    ll = set(light_loss)
    per: dict[int, list[np.ndarray]] = {}
    for img in images:
        for s, p in zip(img.slots, img.planes):
            per.setdefault(s, []).append(p.ravel())
    out: dict[int, float] = {}
    for s, parts in per.items():
        v = np.concatenate(parts).astype(np.float64)
        v = v[np.isfinite(v)]
        if not len(v):
            out[s] = 1.0
            continue
        hi = float(np.quantile(v, quantile))
        if s not in ll:
            hi = max(hi, floor_medians * float(np.median(np.abs(v))))
        out[s] = hi if hi > 0 and np.isfinite(hi) else 1.0
    return out


def spread(events: np.ndarray, n: int) -> np.ndarray:
    """``events`` から満遍なく ``n`` 件（先頭に偏らせない）。"""
    if len(events) <= n:
        return events
    idx = np.linspace(0, len(events) - 1, n).round().astype(np.int64)
    return events[np.unique(idx)]


# ---------------------------------------------------------------------------
# 復号済み画像のキャッシュ
# ---------------------------------------------------------------------------

class ImageCache:
    """最近読んだ画像（バイト数で上限）。★キーには出所のパスも入れる。"""

    def __init__(self, budget_bytes: int = 192 << 20) -> None:
        self.budget = budget_bytes
        self._d: OrderedDict[tuple, CellImage] = OrderedDict()
        self._bytes = 0
        self._lock = threading.Lock()

    def get(self, key: tuple) -> CellImage | None:
        with self._lock:
            img = self._d.get(key)
            if img is not None:
                self._d.move_to_end(key)
            return img

    def put(self, key: tuple, img: CellImage) -> None:
        with self._lock:
            old = self._d.pop(key, None)
            if old is not None:
                self._bytes -= old.nbytes
            self._d[key] = img
            self._bytes += img.nbytes
            while self._bytes > self.budget and len(self._d) > 1:
                _k, ev = self._d.popitem(last=False)
                self._bytes -= ev.nbytes

    def drop(self, prefix: tuple) -> None:
        with self._lock:
            for k in [k for k in self._d if k[: len(prefix)] == prefix]:
                self._bytes -= self._d.pop(k).nbytes

    def clear(self) -> None:
        with self._lock:
            self._d.clear()
            self._bytes = 0


@dataclass
class Attachment:
    """サンプルに付いた画像の出所と、そこから測ったもの（API 層が持つ）。"""

    sample_id: str
    sha256: str
    source: ImageSource | None
    candidates: list[dict[str, Any]] = field(default_factory=list)
    manual: bool = False
    error: str | None = None
    scale: dict[int, float] | None = None
    first_shape: tuple[int, int, float] | None = None
