"""core/derived.py -- 計算で作った列（UMAP の座標・クラスタの番号）。

記録1つが1回の計算。そのまま書類に入る形（JSON になる dict）で持ち、開いているサンプルの表の
うしろに列として足す。足した列は、軸・ゲート・統計・書き出しで、測った列と同じように使える。

``{"id", "created", "params", "channels": [{"name", "kind", "top"}],
"data": {sample_id: 測ったデータの MD5}, "columns": {sample_id: {name: 値}}}``

★値は1細胞 16 ビットに詰めた文字列。0 は「値が無い」（計算に使わなかった細胞）で、表では NaN になる。
"""

from __future__ import annotations

import base64
import hashlib
import zlib
from datetime import datetime
from typing import Any, Iterable, Mapping

import numpy as np

from .channels import ChannelMeta

#: 列の種類。UMAP の座標は 0〜100、クラスタは 1 からの番号。
KINDS = ("umap", "cluster")
_STEPS = 65_534


def pack(values: np.ndarray, kind: str) -> str:
    v = np.asarray(values, dtype=np.float64)
    ok = np.isfinite(v)
    code = np.zeros(v.shape, dtype="<u2")
    code[ok] = np.rint(v[ok] / 100 * _STEPS).clip(0, _STEPS) + 1 if kind == "umap" else v[ok]
    return base64.b64encode(zlib.compress(code.tobytes(), 6)).decode("ascii")


def unpack(text: str, n: int, kind: str) -> np.ndarray:
    # 1つ余分にまで広げれば、数が合わないことは分かる（作り物の大きな中身を広げきらない）
    raw = zlib.decompressobj().decompress(base64.b64decode(text), 2 * n + 2)
    code = np.frombuffer(raw[:len(raw) // 2 * 2], dtype="<u2")
    if code.shape != (n,):
        raise ValueError(f"細胞の数が合わない（{code.size} != {n}）")
    v = code.astype(np.float32)
    if kind == "umap":
        v = (v - 1) * np.float32(100 / _STEPS)
    v[code == 0] = np.nan
    return v


def record(channels: list[dict[str, Any]], columns: Mapping[str, Mapping[str, np.ndarray]],
           data: Mapping[str, str], params: Mapping[str, Any]) -> dict[str, Any]:
    kinds = {c["name"]: c["kind"] for c in channels}
    packed = {sid: {name: pack(v, kinds[name]) for name, v in cols.items()}
              for sid, cols in columns.items()}
    created = datetime.now().astimezone().isoformat(timespec="seconds")
    h = hashlib.sha256(created.encode())
    for sid in sorted(packed):
        for name in sorted(packed[sid]):
            h.update(f"{sid}\0{name}\0{packed[sid][name]}\0".encode())
    return {"id": h.hexdigest()[:16], "created": created, "params": dict(params),
            "channels": channels, "data": {sid: data[sid] for sid in packed}, "columns": packed}


def names_in(records: Iterable[Mapping[str, Any]]) -> set[str]:
    return {c["name"] for r in records for c in r["channels"]}


def free_names(wanted: list[str], used: set[str]) -> list[str]:
    """使われていない名前。1つでも使われていれば、全部に同じ番号を付ける。"""
    names, i = wanted, 1
    while used & set(names):
        i += 1
        names = [f"{w} ({i})" for w in wanted]
    return names


def fits(r: Mapping[str, Any], m: Any) -> bool:
    """計算したときと同じデータか。ファイルが差し替わっていたら、値は別の細胞のものになる。"""
    return m.sample_id in r["columns"] and r["data"].get(m.sample_id) == m.data_md5


def attach(store: Any, records: Iterable[Mapping[str, Any]]) -> bool:
    """開いているサンプルの列を、この記録のとおりにする。変わったサンプルがあれば True。"""
    records = list(records)
    changed = False
    for m in store.list():
        mine = [r for r in records if fits(r, m)]
        key = tuple(r["id"] for r in mine)
        if key != store.derived_key(m.sample_id):
            store.set_derived(m.sample_id, key, [c for r in mine for c in _columns(r, m)])
            changed = True
    return changed


def _columns(r: Mapping[str, Any], m: Any) -> list[tuple[ChannelMeta, np.ndarray]]:
    packed = r["columns"][m.sample_id]
    try:
        return [(ChannelMeta(index=0, name=c["name"], stain=None, pnr=float(c["top"]), pnb=32, pne=(0.0, 0.0),
                             pnv=None, is_scatter=False, is_time=False, is_fluor=False, role="derived",
                             feature=c["kind"], base=c["name"], top=float(c["top"])),
                 unpack(packed[c["name"]], m.n_events, c["kind"]))
                for c in r["channels"] if c["name"] in packed]
    except (ValueError, zlib.error):                   # 書類の中で壊れている
        return []


def without_sample(records: Iterable[Mapping[str, Any]], sample_id: str) -> list[dict[str, Any]]:
    """閉じたサンプルの列を外す。どのサンプルにも列が残らない記録は消す。"""
    out = []
    for r in records:
        left = {k: {sid: v for sid, v in r[k].items() if sid != sample_id} for k in ("data", "columns")}
        if left["columns"]:
            out.append({**r, **left})
    return out


def outline(r: Mapping[str, Any]) -> dict[str, Any]:
    """値を除いた記録（画面に渡す）。"""
    return {**{k: v for k, v in r.items() if k not in ("data", "columns")}, "samples": sorted(r["columns"])}


def problems(records: Any) -> list[str]:
    """書類の ``derived`` の、形の誤り。"""
    if records is None:
        return []
    if not isinstance(records, list):
        return ["derived がリストでない"]
    out, names = [], set()
    for i, r in enumerate(records):
        at = f"derived[{i}]"
        if not isinstance(r, dict) or not isinstance(r.get("id"), str) \
                or not isinstance(r.get("channels"), list) \
                or not isinstance(r.get("data"), dict) or not isinstance(r.get("columns"), dict):
            out.append(f"{at} の形が違う")
            continue
        for c in r["channels"]:
            if not isinstance(c, dict) or not isinstance(c.get("name"), str) or c.get("kind") not in KINDS \
                    or not isinstance(c.get("top"), (int, float)) or not c["top"] > 0:
                out.append(f"{at}.channels の形が違う")
            elif c["name"] in names:
                out.append(f"{at}: 列の名前 {c['name']!r} が重なっている")
            else:
                names.add(c["name"])
        if not all(isinstance(v, dict) and all(isinstance(t, str) for t in v.values())
                   for v in r["columns"].values()):
            out.append(f"{at}.columns の形が違う")
    return out


__all__ = ["KINDS", "attach", "fits", "free_names", "names_in", "outline", "pack", "problems", "record", "unpack",
           "without_sample"]
