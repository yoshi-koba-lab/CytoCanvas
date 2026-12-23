"""`core/fcs.py` — 装置ごとに違う FCS の書き方（作った小さなファイルで）。"""

from __future__ import annotations

import numpy as np
import pytest

from _fcsbuild import build_fcs
from core.fcs import _parse_spillover, parse_fcs

ORDERS = ("1,2,3,4", "4,3,2,1")


@pytest.fixture
def values():
    rng = np.random.default_rng(7)
    return (rng.random((50, 6)) * 1000 - 200).astype(np.float32).astype(np.float64)


@pytest.mark.parametrize("order", ORDERS)
def test_float_and_double(order, values):
    assert np.array_equal(parse_fcs(build_fcs("FCS3.1", "F", order, values)).data, values)
    wide = "1,2,3,4,5,6,7,8" if order == ORDERS[0] else "8,7,6,5,4,3,2,1"
    assert np.array_equal(parse_fcs(build_fcs("FCS3.0", "D", wide, values * np.pi)).data, values * np.pi)


@pytest.mark.parametrize("order", ORDERS)
def test_integers_of_one_width_and_of_mixed_widths(order):
    rng = np.random.default_rng(8)
    arr = rng.integers(0, 1024, (40, 5)).astype(np.float64)
    assert np.array_equal(
        parse_fcs(build_fcs("FCS2.0", "I", order, arr, pnb=[16] * 5, pnr=[1024] * 5)).data, arr)
    mixed = np.stack([rng.integers(0, 2 ** b, 25) for b in (8, 16, 20)], axis=1).astype(np.float64)
    assert np.array_equal(
        parse_fcs(build_fcs("FCS3.1", "I", order, mixed, pnb=[8, 16, 32],
                            pnr=[256, 65536, 2 ** 20])).data, mixed)


def test_bits_above_the_range_are_dropped():
    """$PnR = 1024 なら下の 10 ビットだけが値。上のビットに別の情報を入れる装置がある。"""
    arr = np.full((5, 2), 3071.0)
    d = parse_fcs(build_fcs("FCS3.0", "I", "1,2,3,4", arr, pnb=[16] * 2, pnr=[1024] * 2))
    assert (d.data == 1023).all()


def test_ascii_values():
    arr = np.arange(36.0).reshape(12, 3)
    assert np.array_equal(parse_fcs(build_fcs("FCS3.0", "A", "1,2,3,4", arr)).data, arr)


def test_offsets_written_only_in_the_text(values):
    """大きなファイルは HEADER の 8 桁に入らないので、位置が 0 になっている。"""
    d = parse_fcs(build_fcs("FCS3.1", "F", "1,2,3,4", values, zero_header_offsets=True))
    assert np.array_equal(d.data, values)
    assert d.offsets["data_offset_source"] == "$BEGINDATA/$ENDDATA"


def test_supplemental_text(values):
    d = parse_fcs(build_fcs("FCS3.1", "F", "1,2,3,4", values, use_stext=True))
    assert d.text["$SUPPKEY"] == "suppvalue" and d.text_supplemental
    assert "$SUPPKEY" not in d.text_primary


@pytest.mark.parametrize("delim", [b"/", b"\x0c"])
def test_delimiter_inside_keys_and_values(delim, values):
    c = delim.decode()
    d = parse_fcs(build_fcs("FCS3.1", "F", "1,2,3,4", values, delim=delim,
                            extra={"$CYT": f"A{c}B{c}C", f"WEIRD{c}KEY": "x"}))
    assert d.text["$CYT"] == f"A{c}B{c}C" and d.text[f"WEIRD{c}KEY"] == "x"


@pytest.mark.parametrize("offset", [1.0, 0])
def test_values_stored_on_a_log_scale(offset):
    """$PnE = f1,f2 は、値が対数で入っている印。f2 = 0 は 1 とみなす。"""
    stored = np.random.default_rng(9).integers(0, 1024, (20, 2)).astype(np.float64)
    buf = build_fcs("FCS2.0", "I", "1,2,3,4", stored, pnb=[16] * 2, pnr=[1024] * 2,
                    pne=[(4.0, offset)] * 2)
    assert np.allclose(parse_fcs(buf).data, 10.0 ** (4.0 * stored / 1024))
    assert np.array_equal(parse_fcs(buf, apply_log=False).data, stored)


def test_spillover_keyword(values):
    d = parse_fcs(build_fcs("FCS3.1", "F", "1,2,3,4", values,
                            extra={"$SPILLOVER": "3,A,B,C,1,0.1,0.02,0,1,0.05,0,0,1"}))
    labels, M = d.spillover()
    assert labels == ["A", "B", "C"] and M.shape == (3, 3) and M[0, 1] == 0.1
    labels, M = _parse_spillover("2,Alexa 488-A,V500-C-A,1,1.08321637480827E-05,2.667E-05,1")
    assert labels == ["Alexa 488-A", "V500-C-A"] and M[0, 1] == pytest.approx(1.08321637480827e-05)
    labels, M = _parse_spillover("2 A B 1 0.5 0.25 1")                  # カンマの無い書き方
    assert labels == ["A", "B"] and M[1, 0] == 0.25
