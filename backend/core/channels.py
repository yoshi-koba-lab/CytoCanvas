"""core/channels.py -- 列（$PnN）の役割を決める。

どの列が前方散乱か、蛍光か、時間か。何の測定（面積・高さ・幅）か。その検出器を
代表する列はどれか。目盛りの上限はいくつか。装置ごとの名前の違いをここだけで吸収する。

★名前を決め打ちするコードを他に書かない（"FSC-A" は BD と SONY の名前で、
  MoFlo XDP は "FSC-Area"、Beckman は "FS INT LIN"）。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# --------------------------------------------------------------------------
# 名前の読み方
# --------------------------------------------------------------------------
_FEATURE_WORD = re.compile(
    r"^(?P<b>.+?)[\s_\-.]+(?:(?P<log>log)[\s_\-.]?)?"
    r"(?P<f>area|height|width|peak|integral|int|tof)(?:[\s_\-.]+(?P<s>lin|log))?$", re.I)
_FEATURE_LETTER = re.compile(r"^(?P<b>.+?)[\s_\-.]+(?P<f>[ahwt])(?P<s>lin|log)?$", re.I)
_FEATURES = {
    "a": "area", "area": "area", "int": "area", "integral": "area",
    "h": "height", "height": "height", "peak": "height",
    "w": "width", "width": "width", "tof": "width",
    "t": "peak_time",
}

_TIME = re.compile(r"^(time([ _\-]?(\d+|lsw|msw))?|hdr-t)$", re.I)
_FSC = re.compile(r"^(fsc|fs|fals)(?![a-z])", re.I)
_SSC = re.compile(r"^(ssc|ss|bsc)(?![a-z])", re.I)
_LIGHT = re.compile(r"^lightloss", re.I)

#: イベントの番号・分取先・状態など、測定値でない列。
_OTHER = re.compile(
    r"^(event([ _#-]?(length|label|number\d*|count|context\d*|#|no\.?|id))?"
    r"|sort(ed|[ _]?classifier)?|classifier.*|saturated.*|row|column|protocol"
    r"|phase[ _]?offset|plate[ _]?location[xy]?|index[ _]?sort|delta[ _]?time\d*"
    r"|spectralevent\w*|mergedtriggercount|flowmeterrate|packetchecksum"
    r"|reserved[ _]?\d*|drop[ _]?\w*|well([ _]?\w*)?|cell[ _]?id|tray[ _]?[xy])$", re.I)

#: スペクトル型の生の検出器（"UV1 (375)-A" のように、番号と中心波長を持つ）。
_DETECTOR = re.compile(r"^[A-Z][A-Za-z]{0,4}\d+ ?\(\d{3}\)([ _\-]?[AHWT])?$")

#: FCS 3.2 の $PnFEATURE のうち、パルスの測定（画像の特徴量ではない）もの。
_PULSE_FEATURES = {"area", "height", "width", "time to peak", "time"}

#: S8 / A8 が書く画像の特徴量の名前（"Size (FSC)", "Eccentricity (SSC (Imaging))",
#: "Delta CoM (FSC/eGFP)" …）。★出所: GateLab（MIT, (c) 2026 David G. Priest）が実ファイル
#: で確かめた命名。$PnFEATURE があればそちらを正とする。
_IMAGE_FEATURE_NAME = re.compile(
    r"^(Size|Max Intensity|Long Axis Moment|Short Axis Moment|Radial Moment|"
    r"Center of Mass \([XY]\)|Total Intensity|Eccentricity|Diffusivity|Delta CoM|"
    r"Correlation) \(", re.IGNORECASE)

#: 画像の特徴量のうち、強度（蛍光と同じく対数で見る）もの。
_IMAGE_INTENSITY = re.compile(r"^(Max|Total) Intensity \(", re.I)

DEFAULT_TOP = 262144.0


@dataclass(frozen=True)
class ChannelMeta:
    """1チャネルの正規化メタデータ。

    index は **data 配列の 0 始まり列インデックス**。
    FCS の $PnN の n（1始まり）とは違うので注意（index + 1 == n）。
    """
    index: int                      # data の列インデックス（0始まり）
    name: str                       # $PnN
    stain: str | None               # $PnS（空文字は None に正規化）
    pnr: float                      # $PnR = 262144.0（飽和値は 262143 = PnR-1）
    pnb: int                        # $PnB = 32
    pne: tuple[float, float]        # $PnE = (0.0, 0.0) ならリニア保存
    pnv: float | None               # $PnV 検出器電圧
    is_scatter: bool
    is_time: bool
    is_fluor: bool
    #: BD FACSDiscover S8 / A8 が細胞の画像から計算した列（形・強度・位置）と、
    #: 画像の有無の列（WaveformPresent）。★蛍光ではない（補正・蛍光の一覧に入れない）。
    is_image: bool = False
    #: fsc / ssc / light / time / fluor / detector（分離前の検出器）/ image / other
    role: str = ""
    #: area / height / width / peak_time / ""（書かれていない）
    feature: str = ""
    #: 測定の名前（"FSC-A" と "FSC-H" はどちらも "FSC"）
    base: str = ""
    #: その検出器を代表する列（補正・統計・一覧の既定に使う）
    main: bool = False
    #: 目盛りの上限（リニア値）。対数で保存された列は $PnR ではなく f2·10^f1
    top: float = 0.0
    #: 対数で保存された列の桁数（$PnE の f1）。リニア保存なら None
    decades: float | None = None

    @property
    def is_log_scale(self) -> bool:
        """既定で対数の目盛りにする列か（蛍光・分離前の検出器・画像の強度）。"""
        if self.role == "image":
            return bool(_IMAGE_INTENSITY.match(self.name))
        if self.role in ("fluor", "detector"):
            return self.feature not in ("width", "peak_time")
        return self.decades is not None


def parse_name(name: str) -> tuple[str, str, bool]:
    """``(測定の名前, area/height/width/peak_time/"", 対数と書いてあるか)``。

    ★1文字の印（-A / -H）は区切りがあるときだけ読む。"CD45RA" は CD45RA のまま。
    """
    s = str(name).strip()
    m = _FEATURE_WORD.match(s) or _FEATURE_LETTER.match(s)
    if not m:
        return s, "", False
    g = m.groupdict()
    is_log = bool(g.get("log")) or (g.get("s") or "").lower() == "log"
    return m.group("b").strip(), _FEATURES[m.group("f").lower()], is_log


def is_image_channel(name: str, feature: str | None = None) -> bool:
    """画像から計算した列か（S8 / A8）。画像の有無の列（WaveformPresent）も含める。"""
    if name == "WaveformPresent":
        return True
    f = (feature or "").strip().lower()
    if f:
        return f not in _PULSE_FEATURES
    return bool(_IMAGE_FEATURE_NAME.match(name))


def _role_of(name: str, get) -> str:
    """1列の役割。``get(key)`` は $PnX の値（無ければ ""）。"""
    if is_image_channel(name, get("FEATURE")):
        return "image"
    if _TIME.match(name):
        return "time"
    if _FSC.match(name):
        return "fsc"
    if _SSC.match(name):
        return "ssc"
    if _LIGHT.match(name):
        return "light"
    if _OTHER.match(name):
        return "other"
    # FCS 3.2 の $PnTYPE は、名前で決まらなかったときの手がかりにする
    kind = get("TYPE").strip().lower()
    if kind == "time":
        return "time"
    if kind in ("index", "classification", "state"):
        return "other"
    if kind == "raw fluorescence" or _DETECTOR.match(name):
        return "detector"
    return "fluor"


def role_of_name(name: str) -> str:
    """名前だけから決めた役割（ファイルが手元に無いとき用）。"""
    return _role_of(str(name).strip(), lambda key: "")


def classify_channels(ds) -> list[ChannelMeta]:
    """列の役割を決める。``ds`` は :class:`core.fcs.FCSDataset`。

    ★$SPILLOVER に載っている列は、名前が何であれ蛍光とみなす。
    ★列インデックスのハードコードは禁止。列の解決は必ずこの関数と
      $PnN 名を通すこと。
    """
    sp = ds.spillover()
    spill = {str(x).strip() for x in sp[0]} if sp is not None and sp[0] else set()

    # ★$PnFEATURE などはチャネルごとに引くので、大文字の索引を1回だけ作る
    #   （S8 は数百パラメータあり、keyword() は見つからないたびに全体を舐める）。
    upper = {str(k).upper(): v for k, v in ds.text.items()}

    rows = []
    for j, ch in enumerate(ds.channels):
        name = str(ch["name"]).strip()

        def get(key: str, n: int = j + 1) -> str:
            v = upper.get(f"$P{n}{key}")
            return v if isinstance(v, str) else ""

        role = "fluor" if name in spill else _role_of(name, get)
        base, feature, is_log = parse_name(name)
        rows.append([name, role, base, feature, is_log])

    # 分離後の色素がある書き出しだけ、検出器を別扱いにする。
    # 検出器しか無い（分離前の）ファイルでは、それが蛍光の測定そのもの。
    if not any(r[1] == "fluor" for r in rows):
        for r in rows:
            if r[1] == "detector":
                r[1] = "fluor"

    main = _main_channels(rows, [ch["E"] for ch in ds.channels], spill)

    out: list[ChannelMeta] = []
    for j, (ch, (name, role, base, feature, _log)) in enumerate(zip(ds.channels, rows)):
        stain = ch.get("stain") or None
        pnr = float(ch["R"]) if ch.get("R") is not None else 0.0
        f1, f2 = float(ch["E"][0]), float(ch["E"][1])
        log_stored = f1 > 0
        out.append(ChannelMeta(
            index=j,
            name=name,
            stain=stain.strip() if isinstance(stain, str) else stain,
            pnr=pnr,
            pnb=int(ch.get("B", 32)),
            pne=(f1, f2),
            pnv=_float(ch.get("V")),
            is_scatter=role in ("fsc", "ssc", "light"),
            is_time=role == "time",
            is_fluor=role == "fluor",
            is_image=role == "image",
            role=role,
            feature=feature,
            base=base,
            main=j in main,
            top=((f2 or 1.0) * 10.0 ** f1) if log_stored else (pnr or DEFAULT_TOP),
            decades=f1 if log_stored else None,
        ))
    return out


def _main_channels(rows: list, pne: list, spill: set[str]) -> set[int]:
    """検出器ごとの代表の列。蛍光は $SPILLOVER に載っているものを優先する。"""
    order = {"area": 0, "": 1, "height": 2, "width": 3, "peak_time": 4}
    best: dict[tuple[str, str], tuple] = {}
    for j, (name, role, base, feature, is_log) in enumerate(rows):
        if role not in ("fsc", "ssc", "light", "fluor", "detector"):
            continue
        logged = is_log or pne[j][0] > 0
        rank = (
            0 if name in spill else 1,
            order.get(feature, 5),
            # 散乱はリニア、蛍光は対数で保存された方を代表にする（MoFlo は両方書く）
            0 if logged == (role in ("fluor", "detector")) else 1,
            j,
        )
        key = (role, base.casefold())
        if key not in best or rank < best[key]:
            best[key] = rank
    return {r[-1] for r in best.values()}


def _float(raw) -> float | None:
    try:
        return float(raw)
    except (TypeError, ValueError):
        return None


# --------------------------------------------------------------------------
# 既定の軸
# --------------------------------------------------------------------------
def scatter_pair(channels) -> tuple[str, str] | None:
    """最初に出すプロットの2軸（前方散乱 × 側方散乱）。

    無ければ、ある散乱・蛍光の列で埋める。2列に満たなければ None。
    """
    chs = list(channels)

    def first(*roles: str) -> list[str]:
        got = [c for c in chs if c.role in roles]
        got.sort(key=lambda c: (not c.main, c.feature != "area", c.index))
        return [c.name for c in got]

    picked: list[str] = []
    for group in (first("fsc")[:1], first("ssc")[:1], first("ssc", "fsc", "light"),
                  first("fluor"), first("detector"),
                  [c.name for c in chs if c.role not in ("time", "other")],
                  [c.name for c in chs]):
        for n in group:
            if n not in picked:
                picked.append(n)
            if len(picked) == 2:
                return picked[0], picked[1]
    return None


__all__ = ["ChannelMeta", "classify_channels", "is_image_channel", "parse_name",
           "role_of_name", "scatter_pair", "DEFAULT_TOP"]
