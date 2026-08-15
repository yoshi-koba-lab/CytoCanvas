#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ref_comp.py -- FCS3.1 reader + fluorescence compensation reference implementation.

$SPILLOVER convention (FCS 3.1 spec, Spidlen et al. Cytometry A 77A:97-100, 2010):

    $SPILLOVER/n,p1,p2,...,pn,s11,s12,...,s1n,s21,...,snn/

  - n              : number of channels involved (may be < $PAR; scatter/Time excluded)
  - p1..pn         : the $PnN *short names* of those channels, in matrix order
  - s11..snn       : n*n values, ROW-MAJOR  (s_row_col)

  Semantics (spec wording): "the value in row i, column j ... the proportion of the
  signal of the fluorochrome that is primarily measured in detector i, which is
  detected in detector j."  Diagonal is normalised to 1.0.

  => with events as ROW vectors:      OBSERVED = TRUE @ S
     therefore                        TRUE     = OBSERVED @ inv(S)

  Equivalently S[i, j] = slope of (detector j vs detector i) in a single-stain
  control for the dye whose primary detector is i.  That identity is what
  `spillover_from_single_stains()` measures and what verify() checks against the
  matrix stored in the file.
"""

from __future__ import annotations

import os
import re
import struct
import numpy as np


# ----------------------------------------------------------------------------
# FCS 3.x reader
# ----------------------------------------------------------------------------

class FCS:
    def __init__(self, path):
        self.path = path
        with open(path, "rb") as fh:
            raw = fh.read()
        self.raw = raw

        self.version = raw[0:6].decode("ascii", "replace").strip()
        def _i(a, b):
            s = raw[a:b].decode("ascii", "replace").strip()
            return int(s) if s else 0
        t0, t1 = _i(10, 18), _i(18, 26)
        d0, d1 = _i(26, 34), _i(34, 42)
        self.header = dict(text=(t0, t1), data=(d0, d1))

        text = raw[t0:t1 + 1].decode("latin-1")
        delim = text[0]
        self.delim = delim
        # FCS escapes a literal delimiter by doubling it.
        body = text[1:]
        SENT = "\x00\x01ESC\x01\x00"
        body = body.replace(delim * 2, SENT)
        toks = body.split(delim)
        toks = [t.replace(SENT, delim) for t in toks]
        if len(toks) % 2 == 1:
            toks = toks[:-1]
        self.text = {toks[i].strip().upper(): toks[i + 1] for i in range(0, len(toks), 2)}
        self.text_raw = {toks[i].strip(): toks[i + 1] for i in range(0, len(toks), 2)}

        self.par = int(self.text["$PAR"])
        self.tot = int(self.text["$TOT"])
        self.datatype = self.text["$DATATYPE"].strip().upper()
        self.byteord = self.text["$BYTEORD"].strip()
        self.mode = self.text.get("$MODE", "L").strip()

        # supplemental TEXT / DATA offsets in TEXT override HEADER when nonzero
        if d0 == 0 and "$BEGINDATA" in self.text:
            d0 = int(self.text["$BEGINDATA"])
            d1 = int(self.text["$ENDDATA"])

        self.pnn = [self.text[f"$P{i}N"].strip() for i in range(1, self.par + 1)]
        self.pns = [self.text.get(f"$P{i}S", "").strip() for i in range(1, self.par + 1)]
        self.pnb = [int(self.text[f"$P{i}B"]) for i in range(1, self.par + 1)]
        self.pnr = [float(self.text[f"$P{i}R"]) for i in range(1, self.par + 1)]
        self.pne = []
        for i in range(1, self.par + 1):
            f1, f2 = self.text.get(f"$P{i}E", "0,0").split(",")
            self.pne.append((float(f1), float(f2)))
        self.png = [float(self.text.get(f"$P{i}G", "1")) for i in range(1, self.par + 1)]

        self.data = self._read_data(d0, d1)

    def _read_data(self, d0, d1):
        if self.mode != "L":
            raise NotImplementedError(f"$MODE={self.mode} not supported")
        bits = set(self.pnb)
        if self.datatype == "F":
            fmt, itemsize = "f", 4
        elif self.datatype == "D":
            fmt, itemsize = "d", 8
        elif self.datatype == "I":
            if bits != {16} and bits != {32}:
                raise NotImplementedError(f"mixed/odd $PnB for int data: {sorted(bits)}")
            itemsize = list(bits)[0] // 8
            fmt = "u2" if itemsize == 2 else "u4"
        else:
            raise NotImplementedError(f"$DATATYPE={self.datatype}")

        little = self.byteord.startswith("1,2")
        endian = "<" if little else ">"
        dt = np.dtype(endian + ({"f": "f4", "d": "f8"}.get(fmt, fmt)))
        buf = self.raw[d0:d1 + 1]
        need = self.tot * self.par * itemsize
        arr = np.frombuffer(buf[:need], dtype=dt).astype(np.float64)
        arr = arr.reshape(self.tot, self.par)

        if self.datatype == "I":
            # mask to $PnR bit width, apply $PnE log transform if requested
            out = arr.copy()
            for i, (f1, f2) in enumerate(self.pne):
                if f1 > 0:
                    out[:, i] = 10 ** (f1 * out[:, i] / self.pnr[i]) * (f2 if f2 else 1.0)
            arr = out
        return arr

    # -- spillover -----------------------------------------------------------
    def spillover(self):
        """Return (channel_names, S) parsed from $SPILLOVER / $COMP / SPILL."""
        for key in ("$SPILLOVER", "SPILLOVER", "$COMP", "SPILL"):
            if key in self.text:
                return parse_spillover(self.text[key])
        return None, None

    def idx(self, name):
        return self.pnn.index(name)


def parse_spillover(s):
    """Parse an FCS3.1 $SPILLOVER value string -> (names, S) with S row-major,
    row = source fluorochrome's primary detector, col = receiving detector."""
    toks = [t.strip() for t in s.strip().split(",")]
    n = int(float(toks[0]))
    names = toks[1:1 + n]
    vals = np.array([float(x) for x in toks[1 + n:1 + n + n * n]], dtype=np.float64)
    if vals.size != n * n:
        raise ValueError(f"$SPILLOVER: expected {n*n} values, got {vals.size}")
    S = vals.reshape(n, n)          # ROW-MAJOR per spec
    return names, S


# ----------------------------------------------------------------------------
# Compensation
# ----------------------------------------------------------------------------

def check_matrix(S, names=None):
    """Numerical sanity of a spillover matrix."""
    n = S.shape[0]
    info = {}
    info["n"] = n
    info["diag_min"] = float(np.min(np.diag(S)))
    info["diag_max"] = float(np.max(np.diag(S)))
    info["diag_is_unit"] = bool(np.allclose(np.diag(S), 1.0, atol=1e-9))
    info["offdiag_min"] = float(np.min(S - np.diag(np.diag(S))))
    info["offdiag_max"] = float(np.max(S - np.diag(np.diag(S))))
    info["det"] = float(np.linalg.det(S))
    info["cond_2"] = float(np.linalg.cond(S, 2))
    info["cond_inf"] = float(np.linalg.cond(S, np.inf))
    sv = np.linalg.svd(S, compute_uv=False)
    info["sv_min"] = float(sv.min())
    info["sv_max"] = float(sv.max())
    # rows must be strictly diagonally dominant for a well-posed comp problem
    off_row = np.sum(np.abs(S), axis=1) - np.abs(np.diag(S))
    info["max_row_offdiag_sum"] = float(off_row.max())
    info["diag_dominant"] = bool(np.all(np.abs(np.diag(S)) > off_row))
    info["singular"] = bool(info["sv_min"] < 1e-12 * info["sv_max"])
    # error amplification: comp noise gain per channel = row norms of inv(S)
    Sinv = np.linalg.inv(S)
    info["inv_row_absmax"] = float(np.abs(Sinv).max())
    info["noise_gain_per_ch"] = np.linalg.norm(Sinv, axis=0)  # column norms of inv
    return info


def compensate(data, S, chan_idx):
    """data: (N, PAR) raw matrix. S: (n,n) spillover. chan_idx: indices into
    columns of `data` matching the rows/cols of S, in matrix order.
    Returns a copy of `data` with those columns replaced by TRUE = OBS @ inv(S).
    Solved via lstsq on S.T (equivalent to OBS @ inv(S)) for stability."""
    out = np.array(data, dtype=np.float64, copy=True)
    obs = out[:, chan_idx]
    # OBS = TRUE @ S  ->  S.T @ TRUE.T = OBS.T
    true_T = np.linalg.solve(S.T, obs.T)
    out[:, chan_idx] = true_T.T
    return out


def uncompensate(data, S, chan_idx):
    out = np.array(data, dtype=np.float64, copy=True)
    out[:, chan_idx] = out[:, chan_idx] @ S
    return out


# ----------------------------------------------------------------------------
# Spillover estimation from single-stain controls
# ----------------------------------------------------------------------------

def _split_pos_neg(x, primary):
    """Return boolean masks (pos, neg) for events in a single-stain control,
    split on the primary channel by an Otsu-like threshold in biexp-ish space."""
    v = primary
    # work on a rank/asinh scale so the threshold is not dominated by outliers
    a = np.arcsinh(v / 150.0)
    lo, hi = np.percentile(a, [0.5, 99.5])
    a_c = np.clip(a, lo, hi)
    # Otsu on 512 bins
    hist, edges = np.histogram(a_c, bins=512)
    p = hist / hist.sum()
    centers = 0.5 * (edges[:-1] + edges[1:])
    w0 = np.cumsum(p)
    w1 = 1 - w0
    m0 = np.cumsum(p * centers) / np.maximum(w0, 1e-12)
    mT = (p * centers).sum()
    m1 = (mT - np.cumsum(p * centers)) / np.maximum(w1, 1e-12)
    sb = w0 * w1 * (m0 - m1) ** 2
    k = int(np.nanargmax(sb))
    thr_a = centers[k]
    thr = np.sinh(thr_a) * 150.0
    pos = v > thr
    neg = v <= thr
    return pos, neg, thr


def spillover_from_single_stains(controls, fluor_idx, fluor_names,
                                 min_pos=100, method="median"):
    """Classical single-stain spillover estimation.

    controls : dict {primary_channel_name: (N, PAR) data array}
    fluor_idx: list of column indices (into the data arrays) of the fluor channels
    fluor_names: matching names, defines matrix order
    Returns (S, report) where S[i, j] = spill of dye whose primary detector is
    fluor_names[i] into detector fluor_names[j];  S[i,i] = 1.

    Channels with no control keep an identity row.
    """
    n = len(fluor_idx)
    S = np.eye(n)
    report = {}
    for prim_name, data in controls.items():
        i = fluor_names.index(prim_name)
        F = data[:, fluor_idx]
        pos, neg, thr = _split_pos_neg(F, F[:, i])
        if pos.sum() < min_pos:
            report[prim_name] = dict(error=f"only {int(pos.sum())} positive events")
            continue
        if method == "median":
            mpos = np.median(F[pos], axis=0)
            mneg = np.median(F[neg], axis=0)
            num = mpos - mneg
            den = num[i]
            row = num / den
        elif method == "regress":
            # slope of ch j vs ch i over positive events, autofluorescence-subtracted
            mneg = np.median(F[neg], axis=0)
            X = F[pos] - mneg
            xi = X[:, i]
            row = (X * xi[:, None]).sum(0) / (xi * xi).sum()
        else:
            raise ValueError(method)
        row[i] = 1.0
        S[i] = row
        report[prim_name] = dict(n_pos=int(pos.sum()), n_neg=int(neg.sum()),
                                 thr=float(thr),
                                 med_pos=np.median(F[pos], axis=0),
                                 med_neg=np.median(F[neg], axis=0))
    return S, report


def _scatter_bins(sc, nb=(4, 4)):
    """Quantile bins over the two scatter columns -> integer bin id per event."""
    ids = np.zeros(len(sc), dtype=int)
    q0 = np.quantile(sc[:, 0], np.linspace(0, 1, nb[0] + 1)[1:-1])
    b0 = np.digitize(sc[:, 0], q0)
    q1 = np.quantile(sc[:, 1], np.linspace(0, 1, nb[1] + 1)[1:-1])
    b1 = np.digitize(sc[:, 1], q1)
    return b0 * nb[1] + b1


def _af_slopes(F, sc, pos, neg, i, nb=(4, 4), min_n=15):
    """Autofluorescence-matched median difference: pos-neg medians are taken
    INSIDE scatter bins, then pooled, so that the size/granularity-driven
    autofluorescence common to both populations cancels.
    Returns the row normalised so that entry i == 1."""
    bid = _scatter_bins(sc, nb)
    num = np.zeros(F.shape[1]); wtot = 0.0
    for b in np.unique(bid):
        m = bid == b
        p, n = m & pos, m & neg
        if p.sum() < min_n or n.sum() < min_n:
            continue
        w = min(p.sum(), n.sum())
        num += w * (np.median(F[p], axis=0) - np.median(F[n], axis=0))
        wtot += w
    if wtot == 0:
        return np.full(F.shape[1], np.nan)
    d = num / wtot
    return d / d[i]


def spillover_af_matched(controls, names, unstained=None, nb=(4, 4)):
    """AF-matched spillover estimation with an explicit artefact null.

    controls  : {primary_channel_name: (fluor_matrix, scatter_matrix)}
    unstained : (fluor_matrix, scatter_matrix) of an unstained tube, optional.
                Used to compute, for every channel, the shift the SAME gate
                produces on cells that carry no dye -> an artefact baseline.
    Returns (S, report) with report[k]['snr'][j] = |measured shift| / |artefact shift|.
    """
    n = len(names)
    S = np.eye(n)
    report = {}
    for k, (F, sc) in controls.items():
        i = names.index(k)
        pos, neg, thr = _split_pos_neg(F, F[:, i])
        row = _af_slopes(F, sc, pos, neg, i, nb)
        frac = pos.mean()

        if unstained is not None:
            U, usc = unstained
            cut = np.quantile(U[:, i], 1 - frac)
            up, un = U[:, i] > cut, U[:, i] <= cut
            bid = _scatter_bins(usc, nb)
            num0 = np.zeros(n); w0 = 0.0
            for b in np.unique(bid):
                m = bid == b
                p, q = m & up, m & un
                if p.sum() < 15 or q.sum() < 15:
                    continue
                w = min(p.sum(), q.sum())
                num0 += w * (np.median(U[p], axis=0) - np.median(U[q], axis=0))
                w0 += w
            d0 = num0 / max(w0, 1e-9)
            # absolute shift measured on the stained tube, same units
            bid2 = _scatter_bins(sc, nb)
            numS = np.zeros(n); wS = 0.0
            for b in np.unique(bid2):
                m = bid2 == b
                p, q = m & pos, m & neg
                if p.sum() < 15 or q.sum() < 15:
                    continue
                w = min(p.sum(), q.sum())
                numS += w * (np.median(F[p], axis=0) - np.median(F[q], axis=0))
                wS += w
            dS = numS / max(wS, 1e-9)
            snr = np.abs(dS) / np.maximum(np.abs(d0), 1e-9)
            snr[i] = np.inf
        else:
            snr = np.full(n, np.inf)

        row[i] = 1.0
        S[i] = row
        report[k] = dict(n_pos=int(pos.sum()), frac=float(frac), thr=float(thr),
                         snr=snr, shift=dS if unstained is not None else None,
                         null_shift=d0 if unstained is not None else None)
    return S, report


def slope(x, y, robust=True):
    """Least-squares slope of y on x through the origin after median-centering,
    used to quantify residual spillover."""
    x = np.asarray(x, float); y = np.asarray(y, float)
    if robust:
        # Theil-Sen on a subsample would be slow; use OLS on the middle 99%
        keep = (x > np.percentile(x, 0.5)) & (x < np.percentile(x, 99.5))
        x, y = x[keep], y[keep]
    xm, ym = x.mean(), y.mean()
    sxx = ((x - xm) ** 2).sum()
    if sxx <= 0:
        return np.nan, np.nan
    b = ((x - xm) * (y - ym)).sum() / sxx
    a = ym - b * xm
    return b, a


if __name__ == "__main__":
    import sys
    f = FCS(sys.argv[1] if len(sys.argv) > 1 else "/Volumes/DATA/experiment_001/All.fcs")
    print(f.version, f.par, f.tot, f.datatype)
    names, S = f.spillover()
    print(names)
    np.set_printoptions(precision=4, suppress=True, linewidth=200)
    print(S)
    print(check_matrix(S))
