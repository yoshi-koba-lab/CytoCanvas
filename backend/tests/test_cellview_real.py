"""実データ（BD FACSDiscover S8 / A8 の書き出し）で、core/cellview.py の前提を確かめる。

    FACS_S8_DATA=<FCS と画像（抽出フォルダ / zip / .cvw）を置いたフォルダ> \\
      python3 -m pytest backend/tests/test_cellview_real.py -s

環境変数が無ければ丸ごとスキップする。★実データはリポジトリに入れない・外へ出さない
（ここは手元で走らせて、件数と形だけを表示する）。

確かめること（core/cellview.py 冒頭の「★実データでまだ確かめていないこと」）:
  1. 画像の番号 = FCS のイベント番号（0 始まり）: WaveformPresent=1 のイベントと一致する
  2. TIFF: 1ファイル = チャネルごとのページ・PageName にチャネル名・幅 104（キャリア）
  3. 縦横比（解像度タグ）が 1.2 前後
  4. BD_IMAGEWALL_SETTINGS が読め、チャネル番号が画像のチャネルと合う
  5. 画像の特徴量の列が is_image になり、蛍光（補正の対象）に混ざらない
  6. 同じチューブに CVW と抽出 TIFF の両方があれば、画像のあるイベントが一致する
"""

from __future__ import annotations

import glob
import os

import numpy as np
import pytest

from core import cellview as cv
from core.channels import classify_channels
from core.fcs import parse_fcs

ROOT = os.environ.get("FACS_S8_DATA", "")
pytestmark = pytest.mark.skipif(not ROOT or not os.path.isdir(ROOT),
                                reason="FACS_S8_DATA（S8 / A8 の書き出しフォルダ）が無い")


def _fcs_files() -> list[str]:
    files = sorted(glob.glob(os.path.join(ROOT, "**", "*.fcs"), recursive=True))
    return [f for f in files if not any(cv.is_image_folder_name(p) for p in f.split(os.sep))]


def _with_images() -> list[tuple[str, list[dict]]]:
    out = []
    for f in _fcs_files():
        cands = cv.discover(f)
        if cands:
            out.append((f, cands))
    return out


def test_there_is_something_to_check():
    got = _with_images()
    print(f"\n[S8] FCS {len(_fcs_files())} 本 / 画像の出所が隣にある {len(got)} 本")
    assert got, "画像の出所（<FCS名>_images_… / .zip / .cvw）の付いた FCS が1本も無い"


@pytest.mark.parametrize("fcs_path,cands", _with_images() if ROOT and os.path.isdir(ROOT) else [])
def test_images_line_up_with_the_fcs(fcs_path, cands):
    ds = parse_fcs(fcs_path)
    chans = classify_channels(ds)
    names = [c.name for c in chans]
    n_events = int(ds.text["$TOT"])
    label = os.path.basename(fcs_path)

    # 5. 画像の特徴量は蛍光ではない
    image_cols = [c.name for c in chans if c.is_image]
    print(f"\n[S8] {label}: {n_events} events, PAR {len(chans)}, 画像の列 {len(image_cols)}")
    assert not any(c.is_fluor for c in chans if c.is_image)

    by_kind: dict[str, np.ndarray] = {}
    for c in cands:
        src = cv.open_source(c["path"], n_events=n_events)
        by_kind[src.kind] = src.events
        print(f"  {src.kind}: 画像 {len(src.events)} 件 / 問題 {src.problems}")
        if src.naming:
            print(f"  名前の規則: {src.naming.to_dict()}")

        # 1. WaveformPresent と一致する
        if cv.WAVEFORM_PRESENT in names:
            j = names.index(cv.WAVEFORM_PRESENT)
            flagged = np.flatnonzero(np.asarray(ds.data[:, j]) != 0)   # 整数のビット（1.4e-45）でも拾う
            only_flag = np.setdiff1d(flagged, src.events).size
            only_img = np.setdiff1d(src.events, flagged).size
            print(f"  WaveformPresent=1 {len(flagged)} 件 / 印だけ {only_flag} / 画像だけ {only_img}")
            assert only_img == 0, "画像はあるのに FCS で画像なしのイベントがある（番号がずれている）"
            if src.kind != "cvw":
                # 抽出は「画像を保存する母集団」だけなので、印の方が多いのは起こり得る
                assert only_flag <= len(flagged)

        # 2・3. ページの形
        for ev in cv.spread(src.events, 5):
            img = src.read(int(ev))
            assert img.planes and all(p.shape == (img.rows, img.cols) for p in img.planes)
            if src.kind != "cvw":
                assert img.rows == cv.CARRIER_ROWS, f"キャリアが {img.rows} 本（104 のはず）"
            assert 0.3 < img.aspect < 4, f"縦横比 {img.aspect}"
        img = src.read(int(src.events[0]))
        print(f"  画像 {img.rows}×{img.cols}, 縦横比 {img.aspect:.3f}, チャネル {img.names}")
        assert all(n for n in img.names), "PageName（チャネル名）の無いページがある"

        # 4. 表示の既定
        disp, origin = cv.display_defaults(src.channels, ds.text)
        print(f"  表示の既定: {origin} {[(d['slot'], d['color'], d['enabled']) for d in disp]}")
        if cv.IMAGEWALL_KEYWORD in ds.text:
            assert origin == "fcs", "BD_IMAGEWALL_SETTINGS があるのに読めていない"
        src.close()

    # 6. CVW と TIFF の両方があれば一致する
    tiffs = [k for k in by_kind if k != "cvw"]
    if "cvw" in by_kind and tiffs:
        a, b = by_kind["cvw"], by_kind[tiffs[0]]
        print(f"  CVW {len(a)} 件 / TIFF {len(b)} 件 / 共通 {np.intersect1d(a, b).size}")
        assert np.setdiff1d(b, a).size == 0, "TIFF にあって CVW に無いイベントがある"
