"""
core/store.py -- EventStore

プロセス内シングルトンとして FCS を1度だけパースして常駐させ、
**analysis space**（蛍光ch=補正済み / scatter・Time=raw、単位はリニアチャネル値）
を唯一の入口として供給する。ゲート・統計・描画は全てここを通る。

設計上の要点:
  * raw / analysis とも **列ごとの float32**（core/columns.py）で持つ。
    column() が連続メモリの1列をそのまま返せるので、bin2d（np.bincount）や
    gating のキャッシュ効率が良い。
  * 大きいファイル（S8 / A8 は 430 列・2 GB を超える）は、使う列だけをメモリに置き、
    残りは必要になったときにファイルから読む。補正した列も、補正の対象だけを持つ。
  * 補正は comp_key（行列内容のハッシュ）単位で遅延計算・キャッシュする。
    毎リクエストで行列積をやらない。
  * 補正の向きは `TRUE = OBSERVED @ inv(S)` に固定し、inv(S) は作らず
    `np.linalg.solve(S.T, obs.T)` で解く。
  * チャネルは **必ず $PnN 名で引く**。列インデックスは受け取らない。
  * チャネルの **ターゲット名（マーカー名）** もここが持つ。$PnN（色素名 =
    検出器名）は不変で、表示用の別名を「セッション既定」と「サンプル別上書き」の
    2段で重ねる。同じ PerCP-Cy5.5 が CD45 のチューブと CD11b のチューブで
    違うので、サンプル別上書きは必須。

補正関数の実体は本来 core/comp.py の compensate() だが、本モジュールは
それに import 依存しない（store 単体でテストできるようにするため）。
数式は 契約と同一で、`set_compensate_fn()` で core/comp.py の実装を
注入すれば単一実装に寄せられる。
"""

from __future__ import annotations

import hashlib
import os
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from typing import Callable, Sequence

import numpy as np

from .axes import default_axis
from .channels import ChannelMeta, classify_channels, scatter_pair
from .columns import ColumnTable, ExtendedTable, OverlayTable
from .fcs import keyword
from .fcsfile import ByteSource, FCSFile, datasets
from .plate import Plate
from .plate import read as read_plate

RAW_KEY = "raw"                         # 無補正を表す comp_key

#: これより小さい表は全部の列をメモリに置く（ふつうの装置のファイルはこちら）。
WHOLE_TABLE_BYTES = 256 << 20

_DEFAULT_CHUNK_ROWS = 1 << 19           # 524,288 行ずつ補正する（一時メモリを抑える）

#: ターゲット名（マーカー名）の最大長。軸ラベルに出すので長すぎると読めない。
MAX_TARGET_LEN = 64
#: 適用せずに試している行列を、いくつまで覚えておくか
MAX_PREVIEWS = 8

# core/comp.py の compensate(data, S, chan_idx) -> ndarray を注入するためのフック。
CompensateFn = Callable[[np.ndarray, np.ndarray, list], np.ndarray]
_COMPENSATE_FN: CompensateFn | None = None


def set_compensate_fn(fn: CompensateFn | None) -> None:
    """補正の実装を差し替える（既定は本モジュール内の等価実装）。

    api/deps.py で `set_compensate_fn(core.comp.compensate)` を呼べば、
    補正の実装を core/comp.py 1本に寄せられる。数式は同一なので結果は変わらない。
    """
    global _COMPENSATE_FN
    _COMPENSATE_FN = fn


# --------------------------------------------------------------------------
# 補正（compensate と同じ数式）
# --------------------------------------------------------------------------

def _solve_true(obs: np.ndarray, S: np.ndarray) -> np.ndarray:
    """TRUE = OBS @ inv(S) を inv を作らずに解く。

    obs: (m, k) float64、S: (k, k) float64 -> (m, k) float64
    OBS @ inv(S) = X  <=>  X @ S = OBS  <=>  S.T @ X.T = OBS.T
    """
    return np.linalg.solve(S.T, obs.T).T


def compute_comp_key(matrix: np.ndarray | None,
                     channels: Sequence[str] | None) -> str:
    """補正行列の内容ハッシュ。matrix=None は 'raw'。

    行列の値とチャネル名の並びの両方を含める（同じ値でもラベル順が違えば
    別の補正なので別キーにする）。
    """
    if matrix is None:
        return RAW_KEY
    S = np.ascontiguousarray(np.asarray(matrix, dtype=np.float64))
    h = hashlib.sha256()
    h.update("\x1f".join(str(c) for c in (channels or [])).encode("utf-8"))
    h.update(b"|")
    h.update(np.asarray(S.shape, dtype=np.int64).tobytes())
    h.update(S.tobytes())
    return "c" + h.hexdigest()[:12]


# --------------------------------------------------------------------------
# チャネルのターゲット名（マーカー名）
#
# ★色素名（$PnN = 検出器名）は **不変**。ここで足すのは「その検出器で何を
#   染めたか」だけ。この装置の FCS は $PnS が $PnN と同じ文字列（"APC-A"）で
#   抗体のターゲットが入っていないので、ユーザが手で付けられるようにする。
# --------------------------------------------------------------------------

def normalize_target(target: str | None) -> str:
    """ターゲット名を正規化する。空（= 指定なし）は空文字で表す。

    改行・タブ・制御文字は落とす（軸ラベルと CSV 見出しに出るため）。
    """
    if target is None:
        return ""
    s = "".join(ch for ch in str(target).replace("\t", " ") if ch.isprintable())
    return s.strip()[:MAX_TARGET_LEN]


def format_channel_display(name: str, target: str | None) -> str:
    """表示名。``"CD4 (APC-A)"``。ターゲット名が無ければ ``$PnN`` のまま。

    ★色素名を消さない。'CD4' だけにすると、どの検出器で測ったかが
      統計 CSV から失われて後から追えなくなる。
    """
    n = str(name)
    t = normalize_target(target)
    return f"{t} ({n})" if t and t != n else n


# --------------------------------------------------------------------------
# サンプルのメタデータ
# --------------------------------------------------------------------------

@dataclass(frozen=True)
class SampleMeta:
    """1サンプル（= 1 FCS データセット）のメタデータ。契約どおり。"""
    sample_id: str
    path: str
    sha256: str
    data_md5: str                   # DATA セグメントのみ。二重エクスポート検出用
    guid: str | None                # TEXT の GUID（非標準キーワード）
    tube_name: str | None
    n_events: int
    channels: list                  # list[ChannelMeta]
    spillover: dict | None          # {"names": [...], "matrix": [[...]]}
    keywords: dict                  # TEXT 全体
    warnings: list                  # list[str]
    duplicate_of: str | None        # data_md5 が一致する既存 sample_id
    #: {$PnN: 既定の表示変換}（core/axes.py。このサンプルの値から決めたもの）
    axes: dict = field(default_factory=dict)
    #: 1つのファイルに複数のデータセットがあるとき、何番目か（0 始まり）と総数
    dataset: int = 0
    n_datasets: int = 1
    #: インデックスソートの記録（core/plate.py）。無ければ None
    plate: Plate | None = None

    @property
    def par(self) -> int:
        return len(self.channels)

    @property
    def cytometer(self) -> str:
        """装置の名前（$CYT）。軸の既定は、同じ装置のサンプルどうしで揃える。"""
        return str(self.keywords.get("$CYT") or "").strip()

    @property
    def channel_names(self) -> list[str]:
        return [c.name for c in self.channels]

    @property
    def fluor_names(self) -> list[str]:
        return [c.name for c in self.channels if c.is_fluor]

    @property
    def main_fluor_names(self) -> list[str]:
        """検出器ごとに1列（-A / -H / -W があるなら面積）。補正と統計の既定に使う。"""
        return [c.name for c in self.channels if c.is_fluor and c.main]

    @property
    def scatter_pair(self) -> tuple[str, str] | None:
        """前方散乱 × 側方散乱の列の名前。"""
        return scatter_pair(self.channels)

    def to_dict(self, include_keywords: bool = True) -> dict:
        """/api/session/open のレスポンス形に落とす。"""
        d = {
            "sample_id": self.sample_id,
            "path": self.path,
            "sha256": self.sha256,
            "data_md5": self.data_md5,
            "guid": self.guid,
            "tube_name": self.tube_name,
            "cytometer": self.cytometer,
            "n_events": self.n_events,
            "channels": [
                {
                    "index": c.index, "name": c.name, "stain": c.stain,
                    "pnr": c.pnr, "pnb": c.pnb, "pne": list(c.pne), "pnv": c.pnv,
                    "is_scatter": c.is_scatter, "is_time": c.is_time,
                    "is_fluor": c.is_fluor, "is_image": c.is_image,
                    "role": c.role, "feature": c.feature, "base": c.base,
                    "main": c.main,
                    "top": c.top, "axis": self.axes.get(c.name),
                }
                for c in self.channels
            ],
            "plot_axes": list(self.scatter_pair or ()),
            "plate": [self.plate.rows, self.plate.cols] if self.plate else None,
            "dataset": self.dataset,
            "n_datasets": self.n_datasets,
            "spillover": self.spillover,
            "warnings": list(self.warnings),
            "duplicate_of": self.duplicate_of,
        }
        if include_keywords:
            d["keywords"] = self.keywords
        return d


# --------------------------------------------------------------------------
# EventStore
# --------------------------------------------------------------------------

class EventStore:
    """プロセス内シングルトン。FCS を1度だけパースして常駐させる。

    スレッド安全（FastAPI のワーカスレッドから叩かれる想定で RLock を持つ）。
    """

    def __init__(self, max_comp_keys_per_sample: int = 2,
                 chunk_rows: int = _DEFAULT_CHUNK_ROWS) -> None:
        self._meta: dict[str, SampleMeta] = {}
        self._raw: dict[str, ColumnTable] = {}
        self._colidx: dict[str, dict[str, int]] = {}
        #: 足してある列（core/derived.py）が、どの計算のものか
        self._derived: dict[str, tuple[str, ...]] = {}
        # sample_id -> OrderedDict[comp_key -> 補正後の表]（LRU）
        self._comped: dict[str, "OrderedDict[str, ColumnTable]"] = {}
        # (sample_id, comp_key, gate_id) -> (ビットセット, n_events)
        # ★comp_key を鍵に含める。マスクは analysis space の上で計算した結果なので
        #   補正が変われば別物になる。含めないと、時間のかかる recompute の
        #   途中で PUT /api/comp が入ったとき、古い空間で計算したマスクが
        #   set_compensation の破棄より後に書き戻され、新しい comp_key の読み手に
        #   そのまま見えてしまう（統計・描画・書き出しが静かに間違う）。
        self._masks: dict[tuple[str, str, str], tuple[bytes, int]] = {}
        self._matrices: dict[str, tuple[np.ndarray, tuple[str, ...]]] = {}
        #: 試しただけの行列の鍵（古い順）。適用したら外れる
        self._previews: OrderedDict[str, None] = OrderedDict()
        self._gate_parents: dict[str, str | None] = {}
        # チャネルのターゲット名（$PnN -> マーカー名）。2段スコープ:
        #   _ch_targets_global … セッション全体の既定
        #   _ch_targets_sample … サンプルごとの上書き（PerCP-Cy5.5 が
        #                        CD45 のチューブと CD11b のチューブで違う）
        self._ch_targets_global: dict[str, str] = {}
        self._ch_targets_sample: dict[str, dict[str, str]] = {}
        self._comp_key: str = RAW_KEY
        #: サンプルごとに割り当てた行列の鍵（グループ別の補正）。無いものは共通
        self._own: dict[str, str] = {}
        #: 割り当てがあるときの comp_key -> (共通の鍵, 割り当て)
        self._tokens: dict[str, tuple[str, dict[str, str]]] = {}
        self._auto_id: int = 0
        self._max_keys = max(1, int(max_comp_keys_per_sample))
        self._chunk = max(1 << 12, int(chunk_rows))
        self._lock = threading.RLock()
        self.last_invalidated_masks: int = 0   # PUT /api/comp のレスポンス用

    # ---- 読み込み --------------------------------------------------------

    def open(self, path: str, sample_id: str | None = None,
             dataset: int = 0) -> SampleMeta:
        """FCS の1データセットを読み込む（元のファイルは読み取り専用でしか触らない）。

        既に同じ data_md5 のサンプルがあれば duplicate_of を立てて返す
        （★Tube_001 / Tube_001_001 問題。ロードは拒否せず印だけ付ける）。
        """
        p = os.path.abspath(os.fspath(path))
        if not os.path.isfile(p):
            raise FileNotFoundError(p)
        files = datasets(p)
        f = next((f for f in files if f.index == int(dataset)), None)
        if f is None:
            # 1本しか無い（細かい方だけを読む .LMD を含む）なら、それを指す
            if len(files) != 1:
                raise ValueError(f"データセット {dataset} が無い（{len(files)} 個）")
            f = files[0]
        return self._ingest(f, path=p, sample_id=sample_id)

    def open_all(self, path: str, sample_id: str | None = None) -> list[SampleMeta]:
        """ファイルに入っているデータセットを全部読み込む（ふつうは1つ）。"""
        p = os.path.abspath(os.fspath(path))
        if not os.path.isfile(p):
            raise FileNotFoundError(p)
        files = datasets(p)
        sha = files[0].file_sha256() if len(files) > 1 else None
        return [self._ingest(f, path=p, sample_id=sample_id if k == 0 else None, sha256=sha)
                for k, f in enumerate(files)]

    def open_bytes(self, buf: bytes, path_label: str,
                   sample_id: str | None = None, dataset: int = 0) -> SampleMeta:
        """メモリ上のバイト列から読む。path_label は表示用の擬似パス。"""
        return self.open_source(ByteSource(buf=bytes(buf)), path_label, sample_id, dataset)

    def open_source(self, source: ByteSource, path_label: str,
                    sample_id: str | None = None, dataset: int = 0) -> SampleMeta:
        """ワークシートや ``.Experiment``（ZIP）の中の FCS を読み込む。

        sha256 はその FCS のバイト列に対して計算する（ZIP 全体ではない）。
        """
        files = datasets(source)
        f = next((f for f in files if f.index == int(dataset)), files[0])
        return self._ingest(f, path=path_label, sample_id=sample_id)

    def _ingest(self, f: FCSFile, path: str, sample_id: str | None,
                sha256: str | None = None) -> SampleMeta:
        """見出しから役割と軸を決め、必要な列を読んで登録する。

        ★読む間はロックを持たない（大きいファイルでほかの操作を止めない）。
        """
        ds = f.ds
        channels = classify_channels(ds)
        sample = f.sample()
        axes = {c.name: default_axis(c, sample[:, c.index]) for c in channels}
        del sample

        keep = None
        if f.n * f.par * 4 > WHOLE_TABLE_BYTES:
            keep = [c.index for c in channels
                    if c.role in ("fsc", "ssc", "light", "time", "fluor", "image")
                    and c.feature != "peak_time"]
        with ThreadPoolExecutor(max_workers=3) as pool:
            sha_job = None if sha256 else pool.submit(f.file_sha256)
            md5_job = pool.submit(f.data_md5)
            raw = ColumnTable(f.n, f.par, f.read, keep)
            sha256 = sha256 or sha_job.result()
            ds.data_md5 = md5_job.result()

        warnings: list[str] = list(ds.warnings)
        qc = keyword(ds.text, "PERFORMANCE QC STATUS")
        if qc is not None and qc.strip().lower() != "pass":
            warnings.append("装置の性能チェックが %s のまま測定されている"
                            "（PERFORMANCE QC STATUS）" % qc.strip())
        if f.fixed:
            warnings.append("整数のビットのまま記録されていた列を数値に直した: "
                            + ", ".join(channels[j].name for j in sorted(f.fixed)))

        sp = ds.spillover()
        spillover = None
        if sp is not None and sp[0] and sp[1] is not None:
            names = [str(x).strip() for x in sp[0]]
            have = {c.name for c in channels}
            unknown = [n for n in names if n not in have]
            if unknown or len(set(names)) != len(names):
                warnings.append("ファイルに入っている補正行列は、列の名前が合わないので使えない: "
                                + ", ".join(unknown or names))
            else:
                spillover = {"names": names,
                             "matrix": np.asarray(sp[1], dtype=np.float64).tolist()}

        index = {c.name: c.index for c in channels}
        plate = read_plate(ds.text, index, int(f.n), lambda name: raw.col(index[name]))

        with self._lock:
            if sample_id is None:
                while True:
                    self._auto_id += 1
                    sid = "s%d" % self._auto_id
                    if sid not in self._meta:
                        break
            else:
                sid = str(sample_id)
                if sid in self._meta:
                    raise ValueError("sample_id が既に存在する: %s" % sid)

            # 既存サンプルとの DATA バイト一致を見る（TEXT の差は無視される）
            dup = next((m.sample_id for m in self._meta.values()
                        if m.data_md5 and m.data_md5 == ds.data_md5), None)
            meta = SampleMeta(
                sample_id=sid,
                path=path,
                sha256=sha256,
                data_md5=ds.data_md5,
                guid=(keyword(ds.text, "GUID") or None),
                tube_name=(keyword(ds.text, "TUBE NAME") or None),
                n_events=int(f.n),
                channels=channels,
                spillover=spillover,
                keywords=dict(ds.text),
                warnings=warnings,
                duplicate_of=dup,
                axes=axes,
                dataset=f.index,
                n_datasets=f.count,
                plate=plate,
            )
            self._meta[sid] = meta
            self._raw[sid] = raw
            self._colidx[sid] = index
            self._comped[sid] = OrderedDict()
            return meta

    # ---- メタ情報 --------------------------------------------------------

    def meta(self, sample_id: str) -> SampleMeta:
        with self._lock:
            if sample_id not in self._meta:
                raise KeyError("未読み込みの sample_id: %s" % sample_id)
            return self._meta[sample_id]

    def list(self) -> list[SampleMeta]:
        with self._lock:
            return list(self._meta.values())

    def has(self, sample_id: str) -> bool:
        with self._lock:
            return sample_id in self._meta

    def close(self, sample_id: str) -> None:
        """サンプルを破棄する。

        ★チャネルのターゲット名（``_ch_targets_sample``）は消さない。開き直したとき
          （ワークスペース読込・reload）に付け直させるのは無駄なので残す。
          全部消すのは :meth:`clear` / :meth:`clear_channel_labels`。
        """
        with self._lock:
            self._meta.pop(sample_id, None)
            self._raw.pop(sample_id, None)
            self._colidx.pop(sample_id, None)
            self._derived.pop(sample_id, None)
            self._comped.pop(sample_id, None)
            for key in [k for k in self._masks if k[0] == sample_id]:
                del self._masks[key]
            if sample_id in self._own:
                self._switch(self.common_key,
                             {k: v for k, v in self._own.items() if k != sample_id})

    def clear(self) -> None:
        with self._lock:
            for sid in list(self._meta):
                self.close(sid)
            self._matrices.clear()
            self._previews.clear()
            self._tokens.clear()
            self._own = {}
            self._gate_parents.clear()
            self.clear_channel_labels()
            self._comp_key = RAW_KEY

    # ---- チャネル索引（★名前でしか引かせない） -----------------

    def channel_names(self, sample_id: str) -> list[str]:
        return self.meta(sample_id).channel_names

    def channel_index(self, sample_id: str, ch_name: str) -> int:
        """$PnN 名 -> data の列インデックス（0始まり）。"""
        with self._lock:
            idx = self._colidx.get(sample_id)
            if idx is None:
                raise KeyError("未読み込みの sample_id: %s" % sample_id)
            if ch_name not in idx:
                raise KeyError("チャネル %r が無い（候補: %s）"
                               % (ch_name, ", ".join(idx)))
            return idx[ch_name]

    def channel_meta(self, sample_id: str, ch_name: str) -> ChannelMeta:
        return self.meta(sample_id).channels[self.channel_index(sample_id, ch_name)]

    def fluor_names(self, sample_id: str) -> list[str]:
        return self.meta(sample_id).fluor_names

    def known_channels(self) -> list[str]:
        """読み込み済み全サンプルのチャネル名（$PnN）を読み込み順に一意化して返す。"""
        with self._lock:
            out: list[str] = []
            seen: set[str] = set()
            for meta in self._meta.values():
                for c in meta.channels:
                    if c.name not in seen:
                        seen.add(c.name)
                        out.append(c.name)
            return out

    # ---- チャネルのターゲット名（マーカー名） ---------------------------
    #
    # 解決順は sample 上書き > セッション既定 > $PnS（$PnN と違うときだけ）。
    # ★色素名（$PnN）は書き換えない。ここで持つのはターゲット名だけ。

    def _default_target(self, sample_id: str, ch_name: str) -> str:
        """$PnS が $PnN と違うならそれを既定のターゲット名として使う。

        この装置（BD FACSLyric）の FCS は $PnS が $PnN と同じ文字列なので、
        実際にはほぼ空になる。他機種の FCS を読んだときのための入口。
        """
        try:
            cm = self.channel_meta(sample_id, ch_name)
        except KeyError:
            return ""
        stain = normalize_target(getattr(cm, "stain", None))
        return stain if stain and stain != ch_name else ""

    def channel_targets(self, sample_id: str | None = None) -> dict[str, str]:
        """**明示的に設定された**ターゲット名（$PnS 由来の既定は含まない）。

        sample_id=None はセッション全体の既定、指定すればそのサンプルの上書き分。
        """
        with self._lock:
            if sample_id is None:
                return dict(self._ch_targets_global)
            return dict(self._ch_targets_sample.get(str(sample_id), {}))

    def per_sample_channel_targets(self) -> dict[str, dict[str, str]]:
        """{sample_id: {ch: target}}。空のサンプルは含めない。"""
        with self._lock:
            return {sid: dict(d) for sid, d in self._ch_targets_sample.items() if d}

    def set_channel_targets(self, updates: dict, sample_id: str | None = None,
                            replace: bool = False) -> dict[str, str]:
        """ターゲット名を更新する。既定は**部分更新**。

        - ``sample_id=None`` … セッション全体の既定を更新
        - ``sample_id`` 指定 … そのサンプルの上書きを更新
        - 値が空文字（または空白のみ）なら**その指定を消す**（$PnN に戻る）
        - ``replace=True`` … そのスコープを渡された内容で全置換する

        返り値は更新後のそのスコープの内容。
        """
        upd = {str(k): normalize_target(v) for k, v in dict(updates or {}).items()}
        sid = None if sample_id is None else str(sample_id)
        with self._lock:
            if sid is None:
                cur = {} if replace else dict(self._ch_targets_global)
            else:
                cur = {} if replace else dict(self._ch_targets_sample.get(sid, {}))
            for k, v in upd.items():
                if v:
                    cur[k] = v
                else:
                    cur.pop(k, None)
            if sid is None:
                self._ch_targets_global = cur
            elif cur:
                self._ch_targets_sample[sid] = cur
            else:
                self._ch_targets_sample.pop(sid, None)
            return dict(cur)

    def load_channel_labels(self, global_targets: dict | None = None,
                            per_sample: dict | None = None) -> None:
        """ワークスペース読込用。両スコープをまとめて置き換える。"""
        g = {str(k): normalize_target(v)
             for k, v in dict(global_targets or {}).items()}
        ps: dict[str, dict[str, str]] = {}
        for sid, d in dict(per_sample or {}).items():
            clean = {str(k): normalize_target(v)
                     for k, v in dict(d or {}).items() if normalize_target(v)}
            if clean:
                ps[str(sid)] = clean
        with self._lock:
            self._ch_targets_global = {k: v for k, v in g.items() if v}
            self._ch_targets_sample = ps

    def clear_channel_labels(self) -> None:
        self.load_channel_labels(None, None)

    def channel_label(self, sample_id: str, ch_name: str) -> dict:
        """1チャネルの解決結果 ``{"name","target","display","source"}``。

        ``source`` は ``sample`` / ``global`` / ``fcs``（$PnS 由来）/ ``none``。
        """
        sid = str(sample_id)
        with self._lock:
            target = self._ch_targets_sample.get(sid, {}).get(ch_name, "")
            source = "sample"
            if not target:
                target = self._ch_targets_global.get(ch_name, "")
                source = "global"
            if not target:
                target = self._default_target(sid, ch_name)
                source = "fcs"
            if not target:
                source = "none"
        return {"name": ch_name, "target": target,
                "display": format_channel_display(ch_name, target),
                "source": source}

    def resolved_labels(self, sample_id: str) -> dict[str, dict]:
        """そのサンプルの全チャネルの解決結果 ``{ch: {...}}``。"""
        meta = self.meta(sample_id)
        return {c.name: self.channel_label(sample_id, c.name) for c in meta.channels}

    def channel_display(self, sample_id: str, ch_name: str) -> str:
        """``"CD4 (APC-A)"``。ターゲット名が無ければ ``$PnN`` そのまま。"""
        return self.channel_label(sample_id, ch_name)["display"]

    # ---- 生データ --------------------------------------------------------

    def raw(self, sample_id: str) -> ColumnTable:
        """未補正の表（列ごとの float32。``[:, j]`` で1列）。"""
        with self._lock:
            if sample_id not in self._raw:
                raise KeyError("未読み込みの sample_id: %s" % sample_id)
            return self._raw[sample_id]

    # ---- 計算で作った列（core/derived.py） -------------------------------

    def derived_key(self, sample_id: str) -> tuple[str, ...]:
        return self._derived.get(sample_id, ())

    def set_derived(self, sample_id: str, key: tuple[str, ...],
                    columns: Sequence[tuple[ChannelMeta, np.ndarray]]) -> None:
        """ファイルの列のうしろに並べる列を、渡したものに置き換える（空なら、ファイルの列だけに戻す）。"""
        with self._lock:
            meta, table = self.meta(sample_id), self.raw(sample_id)
            if isinstance(table, ExtendedTable):
                table = table.base
            par = table.shape[1]
            channels = [*meta.channels[:par],
                        *(replace(c, index=par + i) for i, (c, _) in enumerate(columns))]
            names = {c.name for c in channels}
            if len(names) != len(channels):
                raise ValueError("列の名前が重なっている")
            if columns:
                table = ExtendedTable(table, np.stack([v for _, v in columns], axis=1))
            axes = {n: a for n, a in meta.axes.items() if n in names}
            axes.update({c.name: {"type": "linear", "T": float(c.top)} for c, _ in columns})
            self._meta[sample_id] = replace(meta, channels=channels, axes=axes)
            self._raw[sample_id] = table
            self._colidx[sample_id] = {c.name: c.index for c in channels}
            self._derived[sample_id] = tuple(key)
            self._comped[sample_id].clear()
            for k in [k for k in self._masks if k[0] == sample_id]:
                del self._masks[k]

    # ---- 補正 ------------------------------------------------------------
    #
    # 行列は「共通」が1つと、必要ならサンプルごとの割り当て（グループ別の補正）。
    # 外から見える comp_key は1つの文字列で、割り当てが無い間は共通の行列の鍵そのもの。
    # 割り当てがあると、その組み合わせを表す別の鍵になる（どちらも内容から決まる）。

    @property
    def comp_key(self) -> str:
        """現在の comp_key。無補正なら 'raw'。"""
        return self._comp_key

    @property
    def common_key(self) -> str:
        """共通の行列の鍵（グループ別の補正を除いたもの）。"""
        return self.common_of(self._comp_key)

    def common_of(self, comp_key: str) -> str:
        """その comp_key のうち、共通の行列の鍵。"""
        with self._lock:
            return self._tokens.get(comp_key, (comp_key, {}))[0]

    def add_matrix(self, matrix: np.ndarray | None, channels: Sequence[str]) -> str:
        """行列を登録して鍵を返す（まだ何にも掛けない）。None は 'raw'。

        行列そのものの妥当性（対角=1 / 特異 / 恒等行など）は判定しない。
        それは core/comp.py の validate_matrix の仕事。ここでは
        「解けない行列を握らない」ための最低限（正方・有限・ラベル数一致）だけ見る。
        """
        if matrix is None:
            return RAW_KEY
        S = np.asarray(matrix, dtype=np.float64)
        if S.ndim != 2 or S.shape[0] != S.shape[1]:
            raise ValueError("補正行列が正方でない: shape=%s" % (S.shape,))
        names = [str(c) for c in channels]
        if len(names) != S.shape[0]:
            raise ValueError("チャネル数 %d と行列 %dx%d が一致しない"
                             % (len(names), S.shape[0], S.shape[1]))
        if len(set(names)) != len(names):
            raise ValueError("チャネル名が重複している")
        if not np.all(np.isfinite(S)):
            raise ValueError("補正行列に NaN / Inf がある")
        key = compute_comp_key(S, names)
        with self._lock:
            self._matrices[key] = (S, tuple(names))
        return key

    def preview_matrix(self, matrix: np.ndarray, channels: Sequence[str]) -> str:
        """適用せずに試すための鍵。直近の数個だけを覚えておく。"""
        with self._lock:
            key = self.add_matrix(matrix, channels)
            if key in self.keys_in():
                return key
            self._previews.pop(key, None)
            self._previews[key] = None
            while len(self._previews) > MAX_PREVIEWS:
                old = next(iter(self._previews))
                del self._previews[old]
                del self._matrices[old]
            return key

    def set_compensation(self, matrix: np.ndarray | None,
                         channels: Sequence[str]) -> str:
        """共通の行列を設定し、新しい comp_key を返す（matrix=None は無補正）。

        ★掛かる行列が変わったサンプルの **キャッシュを破棄** する。マスクは鍵ごとに
          分けて持っているので古い分が混ざることは無いが、二度と引かれないので
          「いま掛かっている分だけ」に保つ（補正を何度変えても増えない）。
          破棄数を `last_invalidated_masks` に残す（PUT /api/comp のレスポンス用）。
        """
        key = self.add_matrix(matrix, channels)
        with self._lock:
            return self._switch(key, self._own)

    def set_own_compensation(self, own: dict[str, str]) -> str:
        """サンプルごとの割り当て ``{sample_id: 行列の鍵}``。載っていなければ共通を使う。"""
        with self._lock:
            unknown = [k for k in own.values() if k != RAW_KEY and k not in self._matrices]
            if unknown:
                raise KeyError("未知の comp_key: %s" % unknown[0])
            return self._switch(self.common_key, {str(k): str(v) for k, v in own.items()})

    def _switch(self, common: str, own: dict[str, str]) -> str:
        """共通の行列と割り当てを切り替える（ロックの中で呼ぶ）。"""
        self._own = dict(own)
        used = {k: v for k, v in own.items() if v != common}
        if used:
            blob = common + "".join("|%s=%s" % kv for kv in sorted(used.items()))
            token = "g" + hashlib.sha256(blob.encode("utf-8")).hexdigest()[:15]
            self._tokens[token] = (common, used)
        else:
            token = common
        self._comp_key = token
        for key in self.keys_in(token):
            self._previews.pop(key, None)      # 使い始めた行列は、もう捨てない
        n = len(self._masks)
        for sid, cache in self._comped.items():
            live = self.key_for(sid)
            for k in [k for k in cache if k != live]:
                del cache[k]
        live = {sid: self.key_for(sid) for sid in self._meta}
        self._masks = {k: v for k, v in self._masks.items() if live.get(k[0]) == k[1]}
        self.last_invalidated_masks = n - len(self._masks)
        return token

    def keys_in(self, comp_key: str | None = None) -> set[str]:
        """その comp_key で使われている行列の鍵（共通 + グループ別）。"""
        with self._lock:
            key = self._comp_key if comp_key is None else str(comp_key)
            common, own = self._tokens.get(key, (key, {}))
            return {common, *own.values()}

    def key_for(self, sample_id: str, comp_key: str | None = None) -> str:
        """そのサンプルに実際に掛ける行列の鍵。

        ★列が足りない行列は掛けない（'raw' になる）。パネルの違うサンプルを
          一緒に開いても、ほかのサンプルの補正まで止めないため。
        """
        with self._lock:
            key = self._comp_key if comp_key is None else str(comp_key)
            common, own = self._tokens.get(key, (key, {}))
            key = own.get(sample_id, common)
            if key == RAW_KEY:
                return key
            if key not in self._matrices:
                raise KeyError("未知の comp_key: %s" % key)
            return key if self.fits(sample_id, self._matrices[key][1]) else RAW_KEY

    def fits(self, sample_id: str, names: Sequence[str]) -> bool:
        """その行列の列が全部そろっていて、どれも蛍光（検出器）の列か。"""
        idx = self._colidx.get(sample_id)
        if idx is None:
            raise KeyError("未読み込みの sample_id: %s" % sample_id)
        chans = self._meta[sample_id].channels
        return all(n in idx and chans[idx[n]].role in ("fluor", "detector") for n in names)

    def compensation(self, comp_key: str | None = None
                     ) -> tuple[np.ndarray | None, list[str]]:
        """comp_key に対応する (行列, チャネル名) を返す。'raw' なら (None, [])。

        グループ別の補正があるときの鍵を渡すと、共通の行列を返す。サンプルに掛かる
        ものは ``compensation(key_for(sample_id, comp_key))``。
        """
        key = self._comp_key if comp_key is None else comp_key
        with self._lock:
            key = self._tokens.get(key, (key, {}))[0]
            if key == RAW_KEY:
                return None, []
            if key not in self._matrices:
                raise KeyError("未知の comp_key: %s" % key)
            S, names = self._matrices[key]
            return S, list(names)

    def analysis(self, sample_id: str, comp_key: str | None = None) -> ColumnTable:
        """★ゲート・統計・描画の唯一の入口（analysis space）。

        補正の対象の列だけを差し替えた表（scatter / Time は元のまま）。
        comp_key ごとに遅延計算してキャッシュする。comp_key=None は現在の設定を使う。
        """
        with self._lock:
            raw = self.raw(sample_id)
            key = self.key_for(sample_id, comp_key)
            if key == RAW_KEY:
                return raw
            cache = self._comped.setdefault(sample_id, OrderedDict())
            hit = cache.get(key)
            if hit is not None:
                cache.move_to_end(key)
                return hit
            S, names = self.compensation(key)
            arr = self._compute_analysis(sample_id, raw, S, names)
            cache[key] = arr
            cache.move_to_end(key)
            while len(cache) > self._max_keys:
                cache.popitem(last=False)      # LRU を落とす
            return arr

    def _compute_analysis(self, sample_id: str, raw: ColumnTable,
                          S: np.ndarray, names: list[str]) -> ColumnTable:
        """補正を実際に計算する。列は $PnN 名で解決する。"""
        colidx = self._colidx[sample_id]
        chan_idx = [colidx[n] for n in names]
        raw.ensure(chan_idx)
        cols = [raw.col(j) for j in chan_idx]
        n, k = raw.shape[0], len(chan_idx)
        out = np.empty((n, k), dtype=np.float32, order="F")
        for a in range(0, n, self._chunk):
            b = min(a + self._chunk, n)
            obs = np.empty((b - a, k), dtype=np.float64)
            for t, c in enumerate(cols):
                obs[:, t] = c[a:b]
            res = (_solve_true(obs, S) if _COMPENSATE_FN is None
                   else np.asarray(_COMPENSATE_FN(obs, S, list(range(k)))))
            out[a:b] = res.astype(np.float32)
        return OverlayTable(raw, chan_idx, out)

    # ---- 列アクセス ------------------------------------------------------

    def column(self, sample_id: str, ch_name: str,
               comp_key: str | None = None) -> np.ndarray:
        """analysis() の1列。$PnN 名で引く（インデックス指定は禁止）。

        返るのは **連続メモリの読み取り専用ビュー**。コピーは発生しない。
        """
        with self._lock:                       # 列が増減しても、番号と表が食い違わないように
            j = self.channel_index(sample_id, ch_name)
            table = self.analysis(sample_id, comp_key)
        return table.col(j)

    def columns(self, sample_id: str, ch_names: Sequence[str],
                comp_key: str | None = None) -> list[np.ndarray]:
        """複数列をまとめて（ファイルから読む列があれば、1回で読む）。"""
        with self._lock:
            arr = self.analysis(sample_id, comp_key)
            js = [self.channel_index(sample_id, n) for n in ch_names]
        arr.ensure(js)
        return [arr.col(j) for j in js]

    # ---- サブサンプリング -----------------------------------------------

    def subsample(self, sample_id: str, n: int, seed: int = 0,
                  mask: np.ndarray | None = None) -> np.ndarray:
        """イベントを n 件に間引いたインデックス（昇順 int64）を返す。

        ★用途はドットプロットの見た目と対話中のプレビューだけ。
          密度グリッド（bin2d）には **絶対に使わない**。20万点に間引くと密度が
          24% ずれる。
        seed 固定で決定的。mask を渡すとその母集団の中から選ぶ。
        n が母集団以上なら全インデックスをそのまま返す。
        """
        meta = self.meta(sample_id)
        if mask is None:
            pool_size = meta.n_events
            pool = None
        else:
            m = np.asarray(mask)
            if m.dtype != np.bool_ or m.shape[0] != meta.n_events:
                raise ValueError("mask は長さ %d の bool 配列であること" % meta.n_events)
            pool = np.flatnonzero(m)
            pool_size = pool.size
        n = int(n)
        if n <= 0:
            return np.empty(0, dtype=np.int64)
        if n >= pool_size:
            return (np.arange(pool_size, dtype=np.int64) if pool is None
                    else pool.astype(np.int64, copy=False))
        rng = np.random.default_rng(seed)
        sel = rng.choice(pool_size, size=n, replace=False)
        sel.sort()                            # 昇順にしてメモリ局所性を上げる
        if pool is None:
            return sel.astype(np.int64, copy=False)
        return pool[sel].astype(np.int64, copy=False)

    # ---- マスク（bitset） -----------------------------------------------

    def put_mask(self, sample_id: str, gate_id: str, mask: np.ndarray,
                 comp_key: str | None = None) -> None:
        """np.packbits で保持（10^7 で 1.25MB/ゲート）。

        comp_key は **このマスクを計算した analysis space**。省略時は現在値。

        ★いま掛かっている補正と違うキーでの書き込みは捨てる。ゲートの再計算は
          ロックの外で1ゲートずつ進むので、途中で PUT /api/comp が入ると
          「古い空間で計算したマスクを、破棄が済んだ後に書き戻す」が起きる。
          捨てないとキャッシュが古い空間のマスクで埋まり直し、新しい comp_key の
          読み手がそれを気づかずに拾う。
        """
        meta = self.meta(sample_id)
        m = np.asarray(mask)
        if m.dtype != np.bool_:
            raise TypeError("mask は bool 配列であること（dtype=%s）" % m.dtype)
        if m.shape != (meta.n_events,):
            raise ValueError("mask の長さ %s が n_events=%d と違う"
                             % (m.shape, meta.n_events))
        packed = np.packbits(m).tobytes()      # 重いのでロックの外で作る
        with self._lock:
            key = self.key_for(sample_id, comp_key)
            if key != self.key_for(sample_id):
                return                          # 世代遅れの書き込み。捨てる
            self._masks[(sample_id, key, gate_id)] = (packed, meta.n_events)

    def get_mask(self, sample_id: str, gate_id: str,
                 comp_key: str | None = None) -> np.ndarray | None:
        """comp_key の下で計算したマスク。無ければ None（comp_key 省略時は現在値）。"""
        with self._lock:
            got = self._masks.get((sample_id, self.key_for(sample_id, comp_key), gate_id))
        if got is None:
            return None
        buf, n = got
        bits = np.unpackbits(np.frombuffer(buf, dtype=np.uint8), count=n)
        # unpackbits が返すのは 0/1 の uint8 の**新しい配列**なので、bool として
        # 見るだけでよい（astype だと同じ中身をもう1本 N バイト確保することになる）。
        # この配列はこの呼び出しのために作った物なので、書き換えられても
        # キャッシュ（bytes）は壊れない。
        return bits.view(np.bool_)

    def has_mask(self, sample_id: str, gate_id: str,
                 comp_key: str | None = None) -> bool:
        """マスクが載っているかだけを見る（展開しない）。

        get_mask は np.unpackbits でイベント数ぶんの配列を作る。「どれが欠けて
        いるか」を数えたいだけの呼び出し側（api/deps.compute_masks）が、
        そのために全ゲートを展開しないで済むように分けてある。
        """
        with self._lock:
            return (sample_id, self.key_for(sample_id, comp_key), gate_id) in self._masks

    def set_gate_parents(self, parents: dict) -> None:
        """ゲート木の親子関係を登録する（invalidate_masks が子孫を辿るため）。

        {gate_id: parent_gate_id | None}。core/gating.py がゲート更新のたびに
        渡す想定。登録が無いゲートは葉として扱う。
        """
        with self._lock:
            self._gate_parents = {str(k): (str(v) if v is not None else None)
                                  for k, v in dict(parents).items()}

    def _descendants(self, gate_id: str) -> set[str]:
        children: dict[str, list[str]] = {}
        for g, p in self._gate_parents.items():
            if p is not None:
                children.setdefault(p, []).append(g)
        out: set[str] = set()
        stack = [gate_id]
        while stack:
            cur = stack.pop()
            for ch in children.get(cur, []):
                if ch not in out:
                    out.add(ch)
                    stack.append(ch)
        return out

    def invalidate_masks(self, sample_id: str, gate_id: str) -> int:
        """このゲートと全ての子孫のマスクを破棄する。破棄した数を返す。

        子孫は set_gate_parents() で登録された木から辿る。未登録なら
        そのゲート単体のみ（呼び出し側が子孫分も呼ぶ責任を持つ）。

        ★comp_key は問わない。ゲートの形が変われば、どの補正の下で計算した
          マスクも等しく無効になる。
        """
        with self._lock:
            targets = {gate_id} | self._descendants(gate_id)
            doomed = [k for k in self._masks
                      if k[0] == sample_id and k[2] in targets]
            for k in doomed:
                del self._masks[k]
            return len(doomed)

    # ---- メモリ ----------------------------------------------------------

    def memory_report(self) -> dict:
        with self._lock:
            raw_bytes = sum(a.nbytes for a in self._raw.values())
            comped_bytes = sum(a.nbytes for c in self._comped.values()
                               for a in c.values())
            mask_bytes = sum(len(b) for b, _ in self._masks.values())
            return {
                "raw_bytes": int(raw_bytes),
                "comped_bytes": int(comped_bytes),
                "mask_bytes": int(mask_bytes),
                "n_samples": len(self._meta),
                "n_masks": len(self._masks),
                "n_comped_arrays": sum(len(c) for c in self._comped.values()),
                "comp_key": self._comp_key,
            }


# --------------------------------------------------------------------------
# シングルトン（api/deps.py から使う）
# --------------------------------------------------------------------------

_STORE: EventStore | None = None
_STORE_LOCK = threading.Lock()


def get_store() -> EventStore:
    """プロセス内シングルトンを返す。

    ★api/main.py に startup フックが無いので、最初に来たリクエスト
      （AnyIO のワーカスレッド）の中で作られる。素の `if None: 作る` だと
      同時に来た2本が別々の EventStore を作り、負けた方に読み込んだサンプルが
      黙って消える。二重チェックロックで1個に決める（生成済みなら
      ロックを取らずに返るので、以後のリクエストには効かない）。
    """
    global _STORE
    store = _STORE
    if store is None:
        with _STORE_LOCK:
            if _STORE is None:
                _STORE = EventStore()
            store = _STORE
    return store
