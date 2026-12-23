"""FCS も一緒に入れたワークシート（``.facsws``）。元の FCS が無くても開ける。

容器は ZIP:

    worksheet.json      … 文書そのもの（core/workspace.py の形。ゲート・補正・軸・配置・名前）
    manifest.json       … 入れた FCS の一覧（sample_id・元の場所・sha256・大きさ・ZIP の中の名前）
    fcs/<sample_id>.fcs … 元の FCS を、1バイトも変えずに

FCS は圧縮しない。float32 の値はほとんど縮まず、時間だけがかかる。圧縮しなければ、
保存する前に大きさを正しく示せる。JSON は縮むので圧縮する。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import threading
import time
import zipfile
import zlib
from typing import Any

from .hostile import member_info, read_member
from .version import NAME
from .workspace import dumps, migrate, now

BUNDLE_VERSION = 1
BUNDLE_EXT = ".facsws"
BUNDLE_DOC = "worksheet.json"
BUNDLE_MANIFEST = "manifest.json"
BUNDLE_FCS_DIR = "fcs"

#: 埋め込み元バイトのプロセス内キャッシュ上限。これを超える分は覚えない
#: （覚えないだけ。保存時に「埋め込めなかった」と名前を挙げて報告する）。
#: ★後ろにファイル（バンドル）がある分は :class:`BundleMemberRef` で覚えるので
#:  この上限には効かない。ここに載るのは実体がどこにも無いバイト列だけ。
SOURCE_CACHE_LIMIT = 1 << 30      # 1 GiB

# 埋め込みで開いたサンプルの「元 FCS の在り処」。元ファイルが到達不能なまま
# 保存し直すときに、もう一度埋め込むために要る。★イベント配列ではなく
# ファイルのバイト列（の在り処）。EventStore とは別物（あちらは float32 に
# 展開済み）。値は ``(sha256, payload)`` で、payload は
#   * ``BundleMemberRef`` … 開いたバンドルの中の member を指す**参照**
#   * ``bytes``           … 後ろにファイルが無いときだけの実体
# ★バンドルから開いたときにバイト列を抱え続けてはいけない。同じバイトは今開いた
#   ZIP の中に必ず有り、保存時は ``_write_member`` がそこからストリームで流せる。
#   実験1回分は数 GB になりうるので、EventStore の float32 配列と二重に持つと
#   セッション中ずっとメモリを潰す。
# sha256 を持つのは、sample_id を使い回した別セッションの残骸を**中身で**弾くため。
_SOURCES: dict[str, tuple[str, Any]] = {}
_SOURCES_LOCK = threading.RLock()

# ZIP の member 名に使えない文字だけを潰す（日本語の sample_id は残す）。
_MEMBER_BAD = re.compile(r'[\x00-\x1f/\\:*?"<>|]+')


class _ZipMemberReader:
    """ZIP の member をストリームで読むだけの薄い包み。

    閉じると member と ZipFile の**両方**を閉じる（ZipExtFile だけ閉じても
    元のファイルハンドルが残る）。
    """

    __slots__ = ("_z", "_fh")

    def __init__(self, z: zipfile.ZipFile, fh: Any) -> None:
        self._z, self._fh = z, fh

    def read(self, n: int = -1) -> bytes:
        return self._fh.read(n)

    def close(self) -> None:
        try:
            self._fh.close()
        finally:
            self._z.close()

    def __enter__(self) -> "_ZipMemberReader":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


class BundleMemberRef:
    """バンドル（``.facsws``）の中の元 FCS 1本を指す参照。★中身は持たない。

    :func:`remember_source` の代わりにこれを覚えておくと、保存し直すときに
    ``_write_member`` が ZIP から ZIP へストリームで流せる。
    """

    __slots__ = ("path", "member", "sha256", "nbytes")

    def __init__(self, path: str, member: str, sha256: str = "",
                 nbytes: int = 0) -> None:
        self.path = os.path.abspath(os.fspath(path))
        self.member = str(member)
        self.sha256 = str(sha256 or "")
        self.nbytes = int(nbytes or 0)

    def __repr__(self) -> str:      # pragma: no cover - デバッグ用
        return (f"BundleMemberRef({self.path!r}, {self.member!r}, "
                f"{self.sha256[:12]!r}, {self.nbytes})")

    def probe(self) -> tuple[int, str]:
        """``(バイト数, エラー文言)``。★ZIP の索引だけ見る（中身は読まない）。"""
        try:
            with zipfile.ZipFile(self.path) as z:
                return int(z.getinfo(self.member).file_size), ""
        except KeyError:
            return 0, (f"元のワークシート {os.path.basename(self.path)} に "
                       f"{self.member} が無い")
        except (OSError, zipfile.BadZipFile) as exc:
            return 0, (f"元のワークシート {os.path.basename(self.path)} を"
                       f"読めない: {exc}")

    def open(self) -> _ZipMemberReader:
        """member の読み取りストリームを開く。"""
        z = zipfile.ZipFile(self.path)
        try:
            return _ZipMemberReader(z, z.open(member_info(z, self.member), "r"))
        except Exception:
            z.close()
            raise

    def read(self) -> bytes:
        """member を丸ごと読む。★大きいので保存経路では使わない。"""
        with self.open() as fh:
            return fh.read()


def archive_ref(path: Any, sha256: Any = "") -> BundleMemberRef | None:
    """``…/実験.Experiment!/fcs/xx.fcs`` の形のパス → ZIP の中の参照（読めなければ None）。

    ``.Experiment`` から取り込んだサンプルのパスはこの形になる。ファイルとしては
    存在しないので、参照として開かないと、保存・復元のたびに「見つからない」になる。
    """
    if not isinstance(path, str) or "!" not in path:
        return None
    outer, member = path.split("!", 1)
    if not member or not os.path.isfile(outer):
        return None
    ref = BundleMemberRef(outer, member, sha256 if isinstance(sha256, str) else "")
    size, err = ref.probe()
    if err:
        return None
    ref.nbytes = size
    return ref


def _payload_bytes(payload: Any) -> int:
    """メモリに載っている分だけを数える（参照は 0）。"""
    return len(payload) if isinstance(payload, bytes) else 0


def remember_source(sample_id: str, data: bytes) -> bool:
    """埋め込み FCS の元バイトを**丸ごと**覚える。上限超過なら覚えず ``False``。

    ★後ろにファイルがある（バンドルから開いた）ときは
    :func:`remember_source_ref` を使うこと。こちらはメモリを掴み続ける。
    """
    if not sample_id or not data:
        return False
    b = bytes(data)
    with _SOURCES_LOCK:
        other = sum(_payload_bytes(v[1]) for k, v in _SOURCES.items()
                    if k != sample_id)
        if other + len(b) > SOURCE_CACHE_LIMIT:
            _SOURCES.pop(sample_id, None)
            return False
        _SOURCES[sample_id] = (hashlib.sha256(b).hexdigest(), b)
        return True


def remember_source_ref(sample_id: str, bundle_path: str, member: str,
                        sha256: str, nbytes: int = 0) -> bool:
    """埋め込み FCS の**在り処だけ**を覚える（バイト列は持たない）。

    ``sha256`` は覚えたバイト列のもの。保存時に文書側の sha256 と突き合わせて、
    別セッションの残骸や差し替えられたバンドルを掴まないようにする。
    """
    if not sample_id or not bundle_path or not member:
        return False
    ref = BundleMemberRef(bundle_path, member, sha256, nbytes)
    with _SOURCES_LOCK:
        _SOURCES[sample_id] = (ref.sha256, ref)
    return True


def source_entry(sample_id: str, sha256: str | None = None) -> Any:
    """覚えている在り処（``bytes`` か :class:`BundleMemberRef`）。無ければ ``None``。

    ``save_bundle`` / ``estimate_bundle`` の ``sources`` にそのまま渡せる。
    ``sha256`` を渡すと**中身が一致するときだけ**返す。
    """
    with _SOURCES_LOCK:
        rec = _SOURCES.get(sample_id)
    if rec is None:
        return None
    if isinstance(sha256, str) and sha256 and rec[0] and \
            rec[0].lower() != sha256.lower():
        return None
    return rec[1]


def source_bytes(sample_id: str, sha256: str | None = None) -> bytes | None:
    """覚えている元バイト（無ければ ``None``）。

    ★参照で覚えている場合はここでバンドルから**読み出す**（数 GB になりうる）。
    保存経路では :func:`source_entry` を使い、ストリームのまま流すこと。
    """
    payload = source_entry(sample_id, sha256)
    if payload is None:
        return None
    if isinstance(payload, BundleMemberRef):
        try:
            return payload.read()
        except (OSError, zipfile.BadZipFile, KeyError):
            return None
    return payload


def source_sha256(sample_id: str) -> str | None:
    """覚えている元バイトの sha256。"""
    with _SOURCES_LOCK:
        rec = _SOURCES.get(sample_id)
    return rec[0] if rec else None


def cached_sources() -> dict[str, bytes]:
    """**メモリに載っている**元バイトの浅いコピー（参照で覚えている分は含まない）。"""
    with _SOURCES_LOCK:
        return {k: v[1] for k, v in _SOURCES.items() if isinstance(v[1], bytes)}


def forget_sources(sample_ids: Any = None) -> int:
    """元バイトのキャッシュを捨てる（``None`` なら全部）。捨てた本数を返す。"""
    with _SOURCES_LOCK:
        if sample_ids is None:
            n = len(_SOURCES)
            _SOURCES.clear()
            return n
        n = 0
        for sid in list(sample_ids):
            if _SOURCES.pop(sid, None) is not None:
                n += 1
        return n


def _member_name(sample_id: str, taken: set[str]) -> str:
    """``fcs/<sample_id>.fcs``。衝突したら ``__2`` を足す。"""
    base = _MEMBER_BAD.sub("_", str(sample_id)).strip(" ._") or "sample"
    base = base.encode("utf-8")[:96].decode("utf-8", "ignore") or "sample"
    name = f"{BUNDLE_FCS_DIR}/{base}.fcs"
    i = 2
    while name in taken:
        name = f"{BUNDLE_FCS_DIR}/{base}__{i}.fcs"
        i += 1
    taken.add(name)
    return name


def _locate_path(path: Any) -> tuple[Any, int, str, str]:
    """パスから ``(src, nbytes, origin, error)``。★中身は読まない。"""
    if not isinstance(path, str) or not path:
        return None, 0, "none", "path が未設定"
    if not os.path.isfile(path):
        return None, 0, "none", "ファイルが見つからない"
    try:
        return path, int(os.path.getsize(path)), "disk", ""
    except OSError as exc:
        return None, 0, "none", f"読み取れない: {exc}"


def _locate_source(s: dict[str, Any],
                   sources: Any) -> tuple[Any, int, str, str]:
    """1 サンプルの元 FCS の**在り処**を返す。★中身は読まない。

    返り値 ``(src, nbytes, origin, error)``。``src`` は ``bytes``（実体を持って
    いる場合）／:class:`BundleMemberRef`（開いたバンドルの中）／パス文字列。
    ``origin`` は ``"memory"`` / ``"bundle"`` / ``"disk"`` / ``"none"``。
    """
    sid = s.get("id")
    src = (sources or {}).get(sid) if isinstance(sources, dict) and sid else None
    if isinstance(src, (bytes, bytearray, memoryview)):
        b = bytes(src)
        return b, len(b), "memory", ""
    if isinstance(src, BundleMemberRef):
        size, err = src.probe()
        if not err:
            return src, size, "bundle", ""
        # ★元のバンドルが移動・削除された。元 FCS が残っていればそちらで埋める。
        #   どちらも無いときは両方の理由を出す（「なぜ自己完結が切れたか」が要る）。
        got = _locate_path(s.get("path"))
        if got[2] != "none":
            return got
        return None, 0, "none", f"{err}／元 FCS も使えない（{got[3]}）"
    path = src if isinstance(src, str) and src else s.get("path")
    return _locate_path(path)


def _bundle_entries(doc: dict[str, Any], sources: Any, embed_fcs: bool
                    ) -> tuple[list[dict[str, Any]],
                               list[tuple[dict[str, Any], Any]],
                               list[str]]:
    """manifest の ``samples[]`` と埋め込み計画を作る。★FCS は読まない。

    計画は ``[(entry, src)]``。``src`` は ``bytes`` かパス。見積りと実保存で
    同じ表を使うので、ダイアログに出した数字と実際のファイルがずれない。
    """
    entries: list[dict[str, Any]] = []
    plan: list[tuple[dict[str, Any], Any]] = []
    warnings: list[str] = []
    taken: set[str] = set()

    for s in doc.get("samples") or []:
        if not isinstance(s, dict):
            continue
        sid = s.get("id")
        rec: dict[str, Any] = {
            "sample_id": sid,
            "path": s.get("path"),
            "sha256": s.get("sha256"),
            "data_md5": s.get("data_md5"),
            "tube_name": s.get("tube_name"),
            "n_events": s.get("n_events"),
            "bytes": None,
            "embedded": False,
            "member": None,
            "source": "none",
            "note": "",
        }
        src, size, origin, err = _locate_source(s, sources)
        rec["source"] = origin
        if origin != "none":
            rec["bytes"] = int(size)
        if err:
            rec["note"] = err

        if embed_fcs and sid and origin != "none":
            rec["member"] = _member_name(str(sid), taken)
            rec["embedded"] = True
            plan.append((rec, src))
        elif embed_fcs and sid:
            warnings.append(
                f"{sid}: 元 FCS を埋め込めなかった（{rec['note'] or '理由不明'}）。"
                "このサンプルは元ファイルが無いと開けない")
        entries.append(rec)
    return entries, plan, warnings


def _open_source(src: Any) -> Any:
    """``_write_member`` 用の読み取りストリーム（パス / バンドル内 member）。"""
    if isinstance(src, BundleMemberRef):
        try:
            return src.open()
        except (KeyError, zipfile.BadZipFile) as exc:
            # ★在り処を確かめた後でバンドルが消える隙間がある。例外の型を OSError に
            #   寄せておくと、呼び出し側（api/workspace.save）が今までどおり 400 で
            #   「保存に失敗した」と返せる。500 にすると画面に理由が出ない。
            raise OSError(f"{src.path} の {src.member} を読めない: {exc}") from exc
    return open(src, "rb")


def _write_member(z: zipfile.ZipFile, rec: dict[str, Any], src: Any,
                  warnings: list[str], chunk: int = 1 << 20) -> None:
    """1 本の FCS を ZIP に**ストリームで**書き、sha256 を取り直す。

    ★丸ごとメモリに載せない（実験 1 回分が数 GB になりうる）。元が別のバンドルの
    中にあるときも ZIP から ZIP へ流す。読み取り専用でしか開かない。
    """
    size = int(rec.get("bytes") or 0)
    zi = _zinfo(str(rec["member"]))
    zi.compress_type = zipfile.ZIP_STORED     # ★元バイトそのまま・見積りが当たる
    zi.file_size = size
    h = hashlib.sha256()
    written = 0
    with z.open(zi, "w", force_zip64=size > zipfile.ZIP64_LIMIT) as out:
        if isinstance(src, bytes):
            out.write(src)
            h.update(src)
            written = len(src)
        else:
            with _open_source(src) as f:
                while True:
                    b = f.read(chunk)
                    if not b:
                        break
                    out.write(b)
                    h.update(b)
                    written += len(b)
    got = h.hexdigest()
    want = rec.get("sha256")
    if isinstance(want, str) and want and got.lower() != want.lower():
        warnings.append(
            f"{rec['sample_id']}: 元ファイルの中身が記録と違う"
            f"（{want[:12]}… -> {got[:12]}…）。"
            "埋め込んだのは**今のファイル**の中身")
    rec["sha256"] = got
    rec["bytes"] = written


def _build_manifest(entries: list[dict[str, Any]], embed_fcs: bool,
                    warnings: list[str]) -> dict[str, Any]:
    return {
        "bundle_version": BUNDLE_VERSION,
        "app": NAME,
        "created": now(),
        "doc": BUNDLE_DOC,
        "embed_fcs": bool(embed_fcs),
        "samples": entries,
        "warnings": list(warnings),
    }


def _manifest_text(manifest: dict[str, Any]) -> str:
    return json.dumps(manifest, indent=2, ensure_ascii=False,
                      allow_nan=False) + "\n"


def _deflated_size(data: bytes) -> int:
    """ZIP に deflate で入れたときの格納バイト数。

    ``zlib.compress`` は 2 バイトのヘッダ + 4 バイトの adler32 が余分に付く
    （ZIP は生の deflate ストリームを入れる）ので 6 を引く。
    """
    return max(0, len(zlib.compress(data, 6)) - 6)


def _zip_size(members: list[tuple[str, int]]) -> int:
    """ZIP のバイト数。``members = [(名前, 格納後バイト数)]``。

    local header 30+名前 / central directory 46+名前 / EOCD 22。
    Python の ZipFile は seek できる出力にはデータ記述子を書かないので
    これで実測とほぼ一致する（実測では ±0 バイト）。
    """
    n = 22
    for name, size in members:
        L = len(name.encode("utf-8"))
        n += 30 + L + int(size) + 46 + L
    return n


def _zinfo(name: str) -> zipfile.ZipInfo:
    zi = zipfile.ZipInfo(name, date_time=time.localtime()[:6])
    zi.external_attr = 0o644 << 16
    return zi


def container_kind(path: str) -> str:
    """``"bundle"`` / ``"json"`` / ``"zip"``（ZIP だがワークシートでない）。"""
    try:
        with open(os.fspath(path), "rb") as f:
            magic = f.read(4)
    except OSError:
        return "json"
    if magic[:2] != b"PK":
        return "json"
    try:
        with zipfile.ZipFile(os.fspath(path)) as z:
            return "bundle" if BUNDLE_DOC in z.namelist() else "zip"
    except (zipfile.BadZipFile, OSError):
        return "json"


def is_bundle(path: str) -> bool:
    """自己完結ワークシート（``worksheet.json`` を含む ZIP）か。"""
    return container_kind(path) == "bundle"


def save_bundle(doc: dict[str, Any], path: str, sources: Any = None,
                embed_fcs: bool = True) -> dict[str, Any]:
    """ワークシートを ZIP で保存する（アトミック）。

    ``sources`` は ``{sample_id: bytes | 別パス}``。指定が無いサンプルは
    ``doc["samples"][].path`` から読む。★元ファイルは読むだけ。

    ``embed_fcs=False`` なら ``fcs/`` を書かず、manifest に元パスと sha256 だけ
    残す（従来の参照のみ保存と同じ意味だが、容器は ZIP なので後から
    埋め込みに切り替えても開き方は変わらない）。

    返り値: ``{"path", "bytes", "manifest", "embedded", "skipped", "warnings"}``
    """
    if not isinstance(doc, dict):
        raise TypeError(f"doc がオブジェクトでない: {type(doc).__name__}")
    text = dumps(doc)               # NaN/Inf はここで ValueError（save と同じ）

    entries, plan, warnings = _bundle_entries(doc, sources, embed_fcs)

    path = os.fspath(path)
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".facsws-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "wb") as raw:
            with zipfile.ZipFile(raw, "w", allowZip64=True) as z:
                z.writestr(_zinfo(BUNDLE_DOC), text.encode("utf-8"),
                           zipfile.ZIP_DEFLATED)
                for rec, src in plan:
                    # ★1 本ずつストリームで流す（丸ごとメモリに載せない）
                    _write_member(z, rec, src, warnings)
                # manifest は sha256 を取り直した後で書く（最後でよい）
                manifest = _build_manifest(entries, embed_fcs, warnings)
                z.writestr(_zinfo(BUNDLE_MANIFEST),
                           _manifest_text(manifest).encode("utf-8"),
                           zipfile.ZIP_DEFLATED)
            raw.flush()
            os.fsync(raw.fileno())
        os.replace(tmp, path)
        tmp = ""
    finally:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)

    return {
        "path": os.path.abspath(path),
        "bytes": os.path.getsize(path),
        "manifest": manifest,
        "embedded": [r["sample_id"] for r in entries if r["embedded"]],
        "skipped": [{"sample_id": r["sample_id"], "path": r["path"],
                     "reason": r["note"] or "元 FCS を読めない"}
                    for r in entries if embed_fcs and not r["embedded"]],
        "warnings": warnings,
    }


def read_bundle(path: str, with_data: bool = True) -> dict[str, Any]:
    """ZIP ワークシートを読む。

    返り値 ``{"doc", "manifest", "fcs", "embedded", "missing", "warnings",
    "members", "members_by_sample", "refs"}``。``fcs`` は ``{sample_id: 元 FCS
    バイト}``、``refs`` は ``{sample_id: BundleMemberRef}``（中身は持たず、
    ``ref.read()`` で1本ずつ読む）。

    ``with_data=False`` は FCS を読まない（索引だけ見る）。中身の照合は、実際に
    読む側（``api.workspace.apply_doc``）が開いた後の sha256 でやる。

    - ``worksheet.json`` が無ければ ``ValueError``
    - 埋め込みの sha256 が manifest と違えば**警告して続行**
      （壊れた／差し替えられたことは伝える。黙って捨てない）
    """
    path = os.fspath(path)
    warnings: list[str] = []
    fcs: dict[str, bytes] = {}
    embedded: list[str] = []
    missing: list[dict[str, Any]] = []
    members_by_sample: dict[str, str] = {}
    refs: dict[str, BundleMemberRef] = {}

    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if BUNDLE_DOC not in names:
            raise ValueError(
                f"{os.path.basename(path)} はワークシートでない"
                f"（ZIP だが {BUNDLE_DOC} が入っていない）")
        doc = migrate(json.loads(read_member(z, BUNDLE_DOC).decode("utf-8")))

        manifest: dict[str, Any] | None = None
        if BUNDLE_MANIFEST in names:
            try:
                m = json.loads(read_member(z, BUNDLE_MANIFEST).decode("utf-8"))
                manifest = m if isinstance(m, dict) else None
            except (ValueError, UnicodeDecodeError) as exc:
                warnings.append(f"{BUNDLE_MANIFEST} を読めない（{exc}）。"
                                "member 名から推測して続行する")
        else:
            warnings.append(f"{BUNDLE_MANIFEST} が無い。member 名から推測する")

        by_sid: dict[str, dict[str, Any]] = {}
        if manifest is not None:
            for r in manifest.get("samples") or []:
                if isinstance(r, dict) and isinstance(r.get("sample_id"), str):
                    by_sid[r["sample_id"]] = r

        used: set[str] = set()
        for s in doc.get("samples") or []:
            if not isinstance(s, dict):
                continue
            sid = s.get("id")
            if not isinstance(sid, str) or not sid:
                continue
            rec = by_sid.get(sid) or {}
            member = rec.get("member")
            if not (isinstance(member, str) and member in names):
                guess = _member_name(sid, set())
                member = guess if guess in names else None
            if member is None:
                if rec.get("embedded"):
                    warnings.append(
                        f"{sid}: 埋め込みのはずの {rec.get('member')!r} が ZIP に無い")
                missing.append({"sample_id": sid, "path": s.get("path")})
                continue
            used.add(member)
            members_by_sample[sid] = member
            want = rec.get("sha256") or s.get("sha256")
            refs[sid] = BundleMemberRef(path, member,
                                        want if isinstance(want, str) else "",
                                        z.getinfo(member).file_size)
            if not with_data:
                embedded.append(sid)
                continue
            data = read_member(z, member)
            got = hashlib.sha256(data).hexdigest()
            if isinstance(want, str) and want and got.lower() != want.lower():
                warnings.append(
                    f"{sid}: 埋め込み FCS の sha256 が記録と違う"
                    f"（{want[:12]}… -> {got[:12]}…）。"
                    "壊れているか差し替えられている")
            embedded.append(sid)
            fcs[sid] = data

        for n in names:
            if n.startswith(BUNDLE_FCS_DIR + "/") and n not in used \
                    and not n.endswith("/"):
                warnings.append(f"ZIP 内の {n} はどのサンプルからも参照されていない")

    return {"doc": doc, "manifest": manifest, "fcs": fcs,
            "embedded": embedded, "missing": missing,
            "warnings": warnings, "members": names,
            "members_by_sample": members_by_sample, "refs": refs}


def estimate_bundle(doc: dict[str, Any], sources: Any = None) -> dict[str, Any]:
    """保存前の見積り。**埋め込みあり / なしの 2 つのバイト数**を返す。

    FCS は無圧縮で入れるので、埋め込みありの数字は実測とほぼ一致する
    （JSON 側は deflate 後の実測を使う）。元 FCS は開かない（サイズだけ）。
    """
    text = dumps(doc)
    doc_raw = text.encode("utf-8")
    doc_z = _deflated_size(doc_raw)

    e_yes, _, w_yes = _bundle_entries(doc, sources, True)
    e_no, _, _ = _bundle_entries(doc, sources, False)
    m_yes = _manifest_text(_build_manifest(e_yes, True, w_yes)).encode("utf-8")
    m_no = _manifest_text(_build_manifest(e_no, False, [])).encode("utf-8")
    mz_yes = _deflated_size(m_yes)
    mz_no = _deflated_size(m_no)

    fcs_bytes = sum(int(r["bytes"] or 0) for r in e_yes if r["embedded"])
    members_yes = [(BUNDLE_DOC, doc_z), (BUNDLE_MANIFEST, mz_yes)] + \
        [(str(r["member"]), int(r["bytes"] or 0)) for r in e_yes if r["embedded"]]
    members_no = [(BUNDLE_DOC, doc_z), (BUNDLE_MANIFEST, mz_no)]

    samples = [{"sample_id": r["sample_id"], "path": r["path"],
                "bytes": r["bytes"], "source": r["source"],
                "available": r["source"] != "none",
                "note": r["note"]} for r in e_yes]
    missing = [{"sample_id": r["sample_id"], "path": r["path"],
                "detail": r["note"] or "元 FCS を読めない"}
               for r in e_yes if r["source"] == "none"]

    return {
        "embedded_bytes": _zip_size(members_yes),
        "referenced_bytes": _zip_size(members_no),
        "json_bytes": len(doc_raw),
        "fcs_bytes": fcs_bytes,
        "n_samples": len(samples),
        "n_embeddable": sum(1 for r in e_yes if r["embedded"]),
        "samples": samples,
        "missing": missing,
        "warnings": w_yes,
    }
