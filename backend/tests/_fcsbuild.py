"""いろいろな形式の FCS を作る（`api/fcswrite.py` が書かない形も）。テスト専用。"""

from __future__ import annotations


def build_fcs(version, datatype, byteord, arr, pnb=None, pnr=None, pne=None,
              delim=b"/", extra=None, zero_header_offsets=False,
              use_stext=False, nextdata_payload=None):
    """規格どおりの、いちばん小さい FCS をメモリの上に作る。"""
    n_ev, par = arr.shape
    pnb = pnb or [{"F": 32, "D": 64}.get(datatype, 32)] * par
    pnr = pnr or [262144] * par
    pne = pne or [(0, 0)] * par
    little = byteord.startswith("1")

    kv = {"$BEGINANALYSIS": "0", "$ENDANALYSIS": "0",
          "$BYTEORD": byteord, "$DATATYPE": datatype, "$MODE": "L",
          "$NEXTDATA": "0", "$PAR": str(par), "$TOT": str(n_ev)}
    for i in range(par):
        kv["$P%dN" % (i + 1)] = "CH%d" % (i + 1)
        kv["$P%dB" % (i + 1)] = str(pnb[i])
        kv["$P%dR" % (i + 1)] = str(pnr[i])
        kv["$P%dE" % (i + 1)] = "%g,%g" % pne[i]
    if extra:
        kv.update(extra)

    if datatype == "F":
        payload = arr.astype("<f4" if little else ">f4").tobytes()
    elif datatype == "D":
        payload = arr.astype("<f8" if little else ">f8").tobytes()
    elif datatype == "I":
        chunks = []
        for r in range(n_ev):
            for j in range(par):
                b = pnb[j]
                v = int(arr[r, j])
                nb = b // 8
                chunks.append(v.to_bytes(nb, "little" if little else "big"))
        payload = b"".join(chunks)
    elif datatype == "A":
        payload = b",".join(b"%g" % v for v in arr.ravel())
    else:
        raise ValueError(datatype)

    # 位置を書くと TEXT の長さが変わるので、変わらなくなるまで繰り返す
    text_begin = 256
    stext_kv = {}
    if use_stext:
        stext_kv = {"$SUPPKEY": "suppvalue", "$SUPPKEY2": "another"}

    for _ in range(8):
        def render(d):
            out = bytearray(delim)
            for k, v in d.items():
                out += k.encode().replace(delim, delim * 2) + delim
                out += v.encode().replace(delim, delim * 2) + delim
            return bytes(out)

        prim = render(kv)
        text_end = text_begin + len(prim) - 1
        stext = render(stext_kv) if stext_kv else b""
        stext_begin = text_end + 1 if stext else 0
        stext_end = stext_begin + len(stext) - 1 if stext else 0
        data_begin = (stext_end + 1) if stext else (text_end + 1)
        data_end = data_begin + len(payload) - 1
        newkv = dict(kv)
        newkv["$BEGINDATA"] = str(data_begin)
        newkv["$ENDDATA"] = str(data_end)
        newkv["$BEGINSTEXT"] = str(stext_begin)
        newkv["$ENDSTEXT"] = str(stext_end)
        if nextdata_payload is not None:
            newkv["$NEXTDATA"] = str(data_end + 1)
        if newkv == kv:
            break
        kv = newkv

    hdr = bytearray(b" " * text_begin)
    hdr[0:6] = version.ljust(6).encode()
    def put(v, a, b):
        hdr[a:b] = str(v).rjust(b - a).encode()
    put(text_begin, 10, 18)
    put(text_end, 18, 26)
    in_header = not zero_header_offsets and data_end <= 99_999_999      # 8 桁の欄に入る分だけ
    put(data_begin if in_header else 0, 26, 34)
    put(data_end if in_header else 0, 34, 42)
    put(0, 42, 50)
    put(0, 50, 58)

    out = bytes(hdr) + prim + stext + payload
    assert len(out) == data_end + 1, (len(out), data_end + 1)
    if nextdata_payload is not None:
        out = out + nextdata_payload
    return out
