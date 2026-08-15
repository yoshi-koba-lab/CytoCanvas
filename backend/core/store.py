"""
core/store.py -- EventStore（ARCHITECTURE.md §4.4）

プロセス内シングルトンとして FCS を1度だけパースして常駐させ、
**analysis space**（§3.1: 蛍光ch=補正済み / scatter・Time=raw、単位はリニアチャネル値）
を唯一の入口として供給する。ゲート・統計・描画は全てここを通る。

設計上の要点:
  * raw / analysis とも **float32 の Fortran order (column-major)** で持つ。
    column() が連続メモリの1列をそのまま返せるので、bin2d（np.bincount）や
    gating のキャッシュ効率が良い。C order だと 1列アクセスが stride 76 バイトの
    飛び飛びアクセスになる。実測で 10^6 イベントの列取得が 0.5ms 対 1.4ms。
  * 補正は comp_key（行列内容のハッシュ）単位で遅延計算・キャッシュする（§8.2 C14）。
    毎リクエストで行列積をやらない。
  * 補正の向きは `TRUE = OBSERVED @ inv(S)` に固定し、inv(S) は作らず
    `np.linalg.solve(S.T, obs.T)` で解く（§8.2 C3 / C13）。
  * チャネルは **必ず $PnN 名で引く**。列インデックスは受け取らない（§8.1 P6）。
  * チャネルの **ターゲット名（マーカー名）** もここが持つ。$PnN（色素名 =
    検出器名）は不変で、表示用の別名を「セッション既定」と「サンプル別上書き」の
    2段で重ねる。同じ PerCP-Cy5.5 が CD45 のチューブと CD11b のチューブで
    違うので、サンプル別上書きは必須。

補正関数の実体は本来 core/comp.py の compensate() だが、本モジュールは
それに import 依存しない（store 単体でテストできるようにするため）。
数式は §4.3 の契約と同一で、`set_compensate_fn()` で core/comp.py の実装を
注入すれば単一実装に寄せられる。
"""

from __future__ import annotations

import hashlib
import os
import threading
from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable, Sequence

import numpy as np

try:                                    # 通常（backend/ を sys.path に置く）
    from .fcs import (
        ChannelMeta,
        FCSDataset,
        classify_channels,
        file_sha256,
        keyword,
        parse_fcs,
    )
except ImportError:                     # core/ を直接 sys.path に入れた場合
    from fcs import (                   # type: ignore[no-redef]
        ChannelMeta,
        FCSDataset,
        classify_channels,
        file_sha256,
        keyword,
        parse_fcs,
    )


RAW_KEY = "raw"                         # 無補正を表す comp_key
_DEFAULT_CHUNK_ROWS = 1 << 19           # 524,288 行ずつ補正する（一時メモリを抑える）

#: ターゲット名（マーカー名）の最大長。軸ラベルに出すので長すぎると読めない。
MAX_TARGET_LEN = 64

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
# 補正（§4.3 compensate と同じ数式）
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
    """1サンプル（= 1 FCS データセット）のメタデータ。§4.4 の契約どおり。"""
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

    @property
    def par(self) -> int:
        return len(self.channels)

    @property
    def channel_names(self) -> list[str]:
        return [c.name for c in self.channels]

    @property
    def fluor_names(self) -> list[str]:
        return [c.name for c in self.channels if c.is_fluor]

    def to_dict(self, include_keywords: bool = True) -> dict:
        """/api/session/open のレスポンス形（§5.1）に落とす。"""
        d = {
            "sample_id": self.sample_id,
            "path": self.path,
            "sha256": self.sha256,
            "data_md5": self.data_md5,
            "guid": self.guid,
            "tube_name": self.tube_name,
            "n_events": self.n_events,
            "channels": [
                {
                    "index": c.index, "name": c.name, "stain": c.stain,
                    "pnr": c.pnr, "pnb": c.pnb, "pne": list(c.pne), "pnv": c.pnv,
                    "is_scatter": c.is_scatter, "is_time": c.is_time,
                    "is_fluor": c.is_fluor,
                }
                for c in self.channels
            ],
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
        self._raw: dict[str, np.ndarray] = {}
        self._colidx: dict[str, dict[str, int]] = {}
        # sample_id -> OrderedDict[comp_key -> analysis 配列]（LRU）
        self._comped: dict[str, "OrderedDict[str, np.ndarray]"] = {}
        # (sample_id, comp_key, gate_id) -> (ビットセット, n_events)
        # ★comp_key を鍵に含める。マスクは analysis space の上で計算した結果なので
        #   補正が変われば別物になる（§3.1）。含めないと、時間のかかる recompute の
        #   途中で PUT /api/comp が入ったとき、古い空間で計算したマスクが
        #   set_compensation の破棄より後に書き戻され、新しい comp_key の読み手に
        #   そのまま見えてしまう（統計・描画・書き出しが静かに間違う）。
        self._masks: dict[tuple[str, str, str], tuple[bytes, int]] = {}
        self._matrices: dict[str, tuple[np.ndarray, tuple[str, ...]]] = {}
        self._gate_parents: dict[str, str | None] = {}
        # チャネルのターゲット名（$PnN -> マーカー名）。2段スコープ:
        #   _ch_targets_global … セッション全体の既定
        #   _ch_targets_sample … サンプルごとの上書き（PerCP-Cy5.5 が
        #                        CD45 のチューブと CD11b のチューブで違う）
        self._ch_targets_global: dict[str, str] = {}
        self._ch_targets_sample: dict[str, dict[str, str]] = {}
        self._comp_key: str = RAW_KEY
        self._auto_id: int = 0
        self._max_keys = max(1, int(max_comp_keys_per_sample))
        self._chunk = max(1 << 12, int(chunk_rows))
        self._lock = threading.RLock()
        self.last_invalidated_masks: int = 0   # PUT /api/comp のレスポンス用

    # ---- 読み込み --------------------------------------------------------

    def open(self, path: str, sample_id: str | None = None) -> SampleMeta:
        """FCS をパースし raw を float32 (N, PAR) で常駐させる。

        既に同じ data_md5 のサンプルがあれば duplicate_of を立てて返す
        （★Tube_001 / Tube_001_001 問題。ロードは拒否せず印だけ付ける。§8.1 P8）。
        元ファイルは読み取り専用でしか触らない（§8.5 R14）。
        """
        p = os.path.abspath(os.fspath(path))
        if not os.path.isfile(p):
            raise FileNotFoundError(p)
        ds = parse_fcs(p)
        sha = file_sha256(p)
        return self._ingest(ds, path=p, sha256=sha, sample_id=sample_id)

    def open_bytes(self, buf: bytes, path_label: str,
                   sample_id: str | None = None) -> SampleMeta:
        """バイト列から読む（`.Experiment`(OPC/ZIP) 内の FCS 用の拡張）。

        path_label は 'xxx.Experiment!<part 名>' のような表示用の擬似パス。
        sha256 はそのバイト列に対して計算する。
        """
        ds = parse_fcs(bytes(buf))
        sha = hashlib.sha256(bytes(buf)).hexdigest()
        return self._ingest(ds, path=path_label, sha256=sha, sample_id=sample_id)

    def _ingest(self, ds: FCSDataset, path: str, sha256: str,
                sample_id: str | None) -> SampleMeta:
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

            channels = classify_channels(ds)
            n_events = int(ds.data.shape[0])

            warnings: list[str] = list(ds.warnings)
            try:
                tot = ds.tot
            except (KeyError, ValueError):
                tot = None
            if tot is not None and tot != n_events:
                warnings.append("$TOT=%s だがデコードできたイベントは %d 件"
                                % (tot, n_events))
            qc = keyword(ds.text, "PERFORMANCE QC STATUS")
            if qc is not None and qc.strip().lower() != "pass":
                warnings.append("PERFORMANCE QC STATUS = %s" % qc.strip())

            sp = ds.spillover()
            spillover = None
            if sp is not None and sp[0] and sp[1] is not None:
                spillover = {"names": [str(x).strip() for x in sp[0]],
                             "matrix": np.asarray(sp[1], dtype=np.float64).tolist()}

            # 既存サンプルとの DATA バイト一致を見る（TEXT の差は無視される）
            dup = None
            for other in self._meta.values():
                if other.data_md5 and other.data_md5 == ds.data_md5:
                    dup = other.sample_id
                    break

            meta = SampleMeta(
                sample_id=sid,
                path=path,
                sha256=sha256,
                data_md5=ds.data_md5,
                guid=(keyword(ds.text, "GUID") or None),
                tube_name=(keyword(ds.text, "TUBE NAME") or None),
                n_events=n_events,
                channels=channels,
                spillover=spillover,
                keywords=dict(ds.text),
                warnings=warnings,
                duplicate_of=dup,
            )

            # float32 + Fortran order。以後この配列は読み取り専用として扱う。
            raw = np.asarray(ds.data, dtype=np.float32, order="F")
            if raw is ds.data:                       # 念のため必ずコピーを持つ
                raw = raw.copy(order="F")
            raw.flags.writeable = False

            self._meta[sid] = meta
            self._raw[sid] = raw
            self._colidx[sid] = {c.name: c.index for c in channels}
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
            self._comped.pop(sample_id, None)
            for key in [k for k in self._masks if k[0] == sample_id]:
                del self._masks[key]

    def clear(self) -> None:
        with self._lock:
            for sid in list(self._meta):
                self.close(sid)
            self._matrices.clear()
            self._gate_parents.clear()
            self.clear_channel_labels()
            self._comp_key = RAW_KEY

    # ---- チャネル索引（★名前でしか引かせない。§8.1 P6） -----------------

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

    def raw(self, sample_id: str) -> np.ndarray:
        """(N, PAR) float32（Fortran order, writeable=False）。"""
        with self._lock:
            if sample_id not in self._raw:
                raise KeyError("未読み込みの sample_id: %s" % sample_id)
            return self._raw[sample_id]

    # ---- 補正 ------------------------------------------------------------

    @property
    def comp_key(self) -> str:
        """現在の comp_key。無補正なら 'raw'。"""
        return self._comp_key

    def set_compensation(self, matrix: np.ndarray | None,
                         channels: Sequence[str]) -> str:
        """補正行列を設定し comp_key（行列の内容ハッシュ）を返す。

        ★以前の comp_key の **キャッシュを全て破棄** する。
        マスクは comp_key ごとに分けて持っているので、古いキーの分が新しい
        キーの読み手に見えることは無い。それでも二度と引かれないのでここで捨てて、
        「現在のキーの分だけ」を持つ状態に保つ（補正を何度変えても増えない）。
        破棄数を `last_invalidated_masks` に残す（PUT /api/comp のレスポンス用）。
        matrix=None は無補正（comp_key='raw'）。

        行列そのものの妥当性（対角=1 / 特異 / 恒等行など）は判定しない。
        それは core/comp.py の validate_matrix の仕事（§4.3）。ここでは
        「解けない行列を握らない」ための最低限（正方・有限・ラベル数一致）だけ見る。
        """
        with self._lock:
            if matrix is None:
                key = RAW_KEY
            else:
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
                self._matrices[key] = (S, tuple(names))

            n_masks = len(self._masks)
            for cache in self._comped.values():
                cache.clear()
            self._masks.clear()
            self.last_invalidated_masks = n_masks
            self._comp_key = key
            return key

    def compensation(self, comp_key: str | None = None
                     ) -> tuple[np.ndarray | None, list[str]]:
        """comp_key に対応する (行列, チャネル名) を返す。'raw' なら (None, [])。"""
        key = self._comp_key if comp_key is None else comp_key
        with self._lock:
            if key == RAW_KEY:
                return None, []
            if key not in self._matrices:
                raise KeyError("未知の comp_key: %s" % key)
            S, names = self._matrices[key]
            return S, list(names)

    def analysis(self, sample_id: str, comp_key: str | None = None) -> np.ndarray:
        """★ゲート・統計・描画の唯一の入口（analysis space。§3.1）。

        蛍光列に補正を適用し scatter / Time は素通しした (N, PAR) float32
        （Fortran order, writeable=False）。comp_key ごとに遅延計算してキャッシュする。
        comp_key=None は現在の設定を使う。
        """
        key = self._comp_key if comp_key is None else comp_key
        with self._lock:
            raw = self.raw(sample_id)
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

    def _compute_analysis(self, sample_id: str, raw: np.ndarray,
                          S: np.ndarray, names: list[str]) -> np.ndarray:
        """補正を実際に計算する。列は $PnN 名で解決する（§8.2 C4）。"""
        colidx = self._colidx[sample_id]
        missing = [n for n in names if n not in colidx]
        if missing:
            raise KeyError("補正行列のラベルがサンプルに無い: %s" % ", ".join(missing))
        chan_idx = [colidx[n] for n in names]

        meta = self._meta[sample_id]
        non_fluor = [n for n in names if not meta.channels[colidx[n]].is_fluor]
        if non_fluor:
            raise ValueError("蛍光でない列に補正を当てようとしている: %s"
                             % ", ".join(non_fluor))

        n = raw.shape[0]
        out = np.empty(raw.shape, dtype=np.float32, order="F")
        out[:] = raw                        # scatter / Time は素通し
        idx = np.asarray(chan_idx, dtype=np.intp)
        for a in range(0, n, self._chunk):
            b = min(a + self._chunk, n)
            if _COMPENSATE_FN is None:
                obs = np.asarray(raw[a:b, idx], dtype=np.float64)
                out[a:b, idx] = _solve_true(obs, S).astype(np.float32)
            else:
                block = np.asarray(raw[a:b], dtype=np.float64)
                res = np.asarray(_COMPENSATE_FN(block, S, list(chan_idx)))
                out[a:b, idx] = res[:, idx].astype(np.float32)
        out.flags.writeable = False
        return out

    def recompensate(self, sample_id: str | None = None,
                     comp_key: str | None = None) -> None:
        """キャッシュ済みの analysis 配列を捨てて次回アクセス時に再計算させる。

        行列を差し替えずに（同じ comp_key のまま）再適用したいときに使う。
        sample_id=None なら全サンプル、comp_key=None ならそのサンプルの全キー。
        """
        with self._lock:
            sids = [sample_id] if sample_id is not None else list(self._comped)
            for sid in sids:
                cache = self._comped.get(sid)
                if cache is None:
                    continue
                if comp_key is None:
                    cache.clear()
                else:
                    cache.pop(comp_key, None)

    # ---- 列アクセス ------------------------------------------------------

    def column(self, sample_id: str, ch_name: str,
               comp_key: str | None = None) -> np.ndarray:
        """analysis() の1列。$PnN 名で引く（インデックス指定は禁止。§8.1 P6）。

        Fortran order で持っているので返るのは **連続メモリの読み取り専用ビュー**。
        コピーは発生しない。
        """
        j = self.channel_index(sample_id, ch_name)
        return self.analysis(sample_id, comp_key)[:, j]

    def columns(self, sample_id: str, ch_names: Sequence[str],
                comp_key: str | None = None) -> list[np.ndarray]:
        """複数列をまとめて。analysis() を1回しか引かない。"""
        arr = self.analysis(sample_id, comp_key)
        return [arr[:, self.channel_index(sample_id, n)] for n in ch_names]

    # ---- サブサンプリング -----------------------------------------------

    def subsample(self, sample_id: str, n: int, seed: int = 0,
                  mask: np.ndarray | None = None) -> np.ndarray:
        """イベントを n 件に間引いたインデックス（昇順 int64）を返す。

        ★用途はドットプロットの見た目と対話中のプレビューだけ。
          密度グリッド（bin2d）には **絶対に使わない**。20万点に間引くと密度が
          24% ずれる（§8.5 R2）。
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

        ★現在の comp_key と違うキーでの書き込みは捨てる。ゲートの再計算は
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
            key = self._comp_key if comp_key is None else str(comp_key)
            if key != self._comp_key:
                return                          # 世代遅れの書き込み。捨てる
            self._masks[(sample_id, key, gate_id)] = (packed, meta.n_events)

    def get_mask(self, sample_id: str, gate_id: str,
                 comp_key: str | None = None) -> np.ndarray | None:
        """comp_key の下で計算したマスク。無ければ None（comp_key 省略時は現在値）。"""
        with self._lock:
            key = self._comp_key if comp_key is None else str(comp_key)
            got = self._masks.get((sample_id, key, gate_id))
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
            key = self._comp_key if comp_key is None else str(comp_key)
            return (sample_id, key, gate_id) in self._masks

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
