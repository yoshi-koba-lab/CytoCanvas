"""自己完結ワークシート（``.facsws`` = FCS 埋め込み ZIP）の受入テスト。

ユーザ要望:
    「ワークシートの保存機能をつけて。保存するときに読み込んだ fcs ファイルの
      情報を全て取り込んで保存し、その後は fcs ファイルがなくても開けるように
      したい。ただしその保存の時にメッセージが出るようにし、そのチェックボックスを
      外すと fcs ファイルを取り込まない選択肢も取れるようにしてほしい」

★完了判定: **元 FCS を到達不能にしてから読み込んでも、ゲート・補正・統計・
  プロットが完全に復元される**。

固定する契約
------------
1. 容器は ZIP。``worksheet.json`` / ``manifest.json`` / ``fcs/<sample_id>.fcs``
2. 埋め込みは**元バイトそのまま**（1 バイトも変えない。再解析できる）
3. ``embed_fcs=false`` は参照のみ（元パス + sha256 だけ manifest に残す）
4. 保存前に見積りサイズを返せる（埋め込みあり / なしの 2 つ）
5. 読込は 3 種すべて開ける（埋め込み ZIP / 参照のみ ZIP / 旧プレーン JSON）
6. 見つからない FCS は**名前を挙げて報告**し、開けたものだけで続行する
7. sha256 が合わなければ警告（壊れた・差し替えられた・保存時と中身が違う）
8. ★元データを書き換えない（読み取りのみ）

実データ（/Volumes/DATA/experiment_001）は要らない。``api.fcswrite.write_fcs`` で
合成 FCS を tmp_path に書いて使う。
"""

from __future__ import annotations

import hashlib
import json
import shutil
import zipfile
from pathlib import Path
from typing import Any, Iterator

import numpy as np
import pytest

from core import workspace as core_ws

pytestmark = [pytest.mark.stage4]

N_SYN = 20_000
SYN_CHANNELS = ["FSC-A", "SSC-A", "APC-A", "PE-A"]

#: 埋め込みで復元されなければならないもの一式を作るための固定ゲート
GATE_P1 = {
    "id": "P1", "name": "cells", "type": "rect",
    "channels": ["FSC-A", "SSC-A"], "parent": None,
    "vertices": [[40_000.0, 20_000.0], [120_000.0, 20_000.0],
                 [120_000.0, 90_000.0], [40_000.0, 90_000.0]],
}
GATE_P2 = {
    "id": "P2", "name": "APC+", "type": "rect",
    "channels": ["APC-A", "PE-A"], "parent": "P1",
    "vertices": [[1_000.0, -500.0], [200_000.0, -500.0],
                 [200_000.0, 200_000.0], [1_000.0, 200_000.0]],
}
#: APC -> PE に 12% 漏れる、という手で入れた行列（row=source, col=detector）
COMP_CHANNELS = ["APC-A", "PE-A"]
COMP_MATRIX = [[1.0, 0.12], [0.03, 1.0]]


# ---------------------------------------------------------------------------
# 合成 FCS
# ---------------------------------------------------------------------------
def _synth_bytes(seed: int) -> bytes:
    from api.fcswrite import write_fcs

    rng = np.random.default_rng(seed)
    n = N_SYN
    data = np.column_stack([
        rng.normal(80_000, 15_000, n),          # FSC-A
        rng.normal(55_000, 12_000, n),          # SSC-A
        np.concatenate([rng.normal(200, 400, n // 2),
                        10 ** rng.normal(3.6, 0.25, n - n // 2)]),   # APC-A
        np.concatenate([rng.normal(150, 350, n // 2),
                        10 ** rng.normal(3.9, 0.30, n - n // 2)]),   # PE-A
    ]).astype(np.float32)
    chans = [{"name": c, "pnr": 262144} for c in SYN_CHANNELS]
    return write_fcs(data, chans)


@pytest.fixture(scope="module")
def syn_source(tmp_path_factory) -> dict[str, bytes]:
    """2 本の**中身の違う**合成 FCS（バイト列）。"""
    return {"s1": _synth_bytes(11), "s2": _synth_bytes(22)}


@pytest.fixture
def fcs_dir(tmp_path: Path, syn_source: dict[str, bytes]) -> dict[str, Path]:
    """テストごとに独立した FCS の置き場（ここを丸ごと退避して不在にする）。"""
    d = tmp_path / "fcs_src"
    d.mkdir()
    out = {}
    for sid, buf in syn_source.items():
        p = d / f"{sid}.fcs"
        p.write_bytes(buf)
        out[sid] = p
    return out


# ---------------------------------------------------------------------------
# 小道具
# ---------------------------------------------------------------------------
def _ok(resp, where: str = ""):
    assert resp.status_code == 200, f"{where}: {resp.status_code} {resp.text[:600]}"
    return resp


def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


@pytest.fixture
def session(api_client, fcs_dir: dict[str, Path]) -> Iterator[Any]:
    """FCS 2 本を開き、ゲート 2 段と補正を入れたセッション。"""
    api_client.post("/api/session/reset?close_samples=true")
    core_ws.forget_sources()
    paths = [str(p) for p in fcs_dir.values()]
    _ok(api_client.post("/api/session/open", json={
        "paths": paths,
        "sample_ids": {str(p): sid for sid, p in fcs_dir.items()},
    }), "session/open")
    _ok(api_client.post("/api/gates", json={"gate": GATE_P1}), "gate P1")
    _ok(api_client.post("/api/gates", json={"gate": GATE_P2}), "gate P2")
    _ok(api_client.put("/api/comp", json={
        "channels": COMP_CHANNELS, "matrix": COMP_MATRIX,
        "source": "manual", "notes": "テスト用の手入力",
    }), "comp")
    yield api_client
    api_client.post("/api/session/reset?close_samples=true")
    core_ws.forget_sources()


def _fingerprint(client) -> dict[str, Any]:
    """復元を突き合わせるための「見えている数字」一式。"""
    counts = _ok(client.post("/api/gates/recompute",
                             json={"sample_ids": ["s1", "s2"]}),
                 "recompute").json()["counts"]
    stats = _ok(client.post("/api/stats", json={
        "sample_ids": ["s1", "s2"], "channels": ["APC-A", "PE-A"],
    }), "stats").json()
    comp = _ok(client.get("/api/comp"), "comp").json()
    grid = _ok(client.post("/api/plot/grid", json={
        "sample_id": "s1", "gate_id": "P1", "bins": 128,
        "x": {"channel": "APC-A"}, "y": {"channel": "PE-A"},
    }), "grid").json()
    rows = {(r["sample_id"], r.get("gate_id")): r for r in stats["rows"]}
    return {
        "counts": {s: {g: c["n"] for g, c in v.items()} for s, v in counts.items()},
        "comp_matrix": comp["matrix"],
        "comp_key": comp["comp_key"],
        "stats": {f"{k[0]}/{k[1]}": [v.get("n"),
                                     round(float(v["channels"]["APC-A"]["gmfi"]), 3)]
                  for k, v in rows.items() if v.get("channels")},
        "grid": [grid["grid"], grid["n_events"], grid["x_range"], grid["y_range"]],
    }


def _save(client, path: Path, **kw) -> dict[str, Any]:
    body = {"path": str(path)}
    body.update(kw)
    return _ok(client.post("/api/workspace/save", json=body), "save").json()


def _load(client, path: Path, **kw) -> dict[str, Any]:
    body = {"path": str(path), "apply": True}
    body.update(kw)
    return _ok(client.post("/api/workspace/load", json=body), "load").json()


# ---------------------------------------------------------------------------
# 1. 容器の形（ZIP・member 名・元バイトそのまま）
# ---------------------------------------------------------------------------
def test_bundle_is_zip_with_expected_members(session, tmp_path, fcs_dir):
    r = _save(session, tmp_path / "ws.facsws")
    assert r["format"] == "bundle" and r["embed_fcs"] is True
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"], r
    assert r["skipped"] == []

    p = tmp_path / "ws.facsws"
    assert p.read_bytes()[:2] == b"PK", "ZIP でない"
    with zipfile.ZipFile(p) as z:
        names = z.namelist()
        assert core_ws.BUNDLE_DOC in names and core_ws.BUNDLE_MANIFEST in names
        assert "fcs/s1.fcs" in names and "fcs/s2.fcs" in names
        # ★元バイトそのまま（1 バイトも変えない）
        for sid, src in fcs_dir.items():
            assert z.read(f"fcs/{sid}.fcs") == src.read_bytes()
        man = json.loads(z.read(core_ws.BUNDLE_MANIFEST))
        doc = json.loads(z.read(core_ws.BUNDLE_DOC))

    assert man["bundle_version"] == core_ws.BUNDLE_VERSION
    assert man["embed_fcs"] is True
    by = {s["sample_id"]: s for s in man["samples"]}
    for sid, src in fcs_dir.items():
        assert by[sid]["embedded"] is True
        assert by[sid]["path"] == str(src)
        assert by[sid]["sha256"] == _sha(src)
        assert by[sid]["bytes"] == src.stat().st_size
    assert {g["id"] for g in doc["gates"]} == {"P1", "P2"}


def test_saving_does_not_touch_the_original_fcs(session, tmp_path, fcs_dir):
    """★元データを書き換えない（sha256 も mtime も変わらない）。"""
    before = {sid: (_sha(p), p.stat().st_mtime_ns, p.stat().st_size)
              for sid, p in fcs_dir.items()}
    _save(session, tmp_path / "ws.facsws")
    _save(session, tmp_path / "ws_ref.facsws", embed_fcs=False)
    after = {sid: (_sha(p), p.stat().st_mtime_ns, p.stat().st_size)
             for sid, p in fcs_dir.items()}
    assert before == after


# ---------------------------------------------------------------------------
# 2. ★完了判定 — FCS が 1 つも無くても完全に開ける
# ---------------------------------------------------------------------------
def test_embedded_bundle_opens_with_no_fcs_at_all(session, tmp_path, fcs_dir):
    ws = tmp_path / "selfcontained.facsws"
    _save(session, ws)
    before = _fingerprint(session)

    # ★元 FCS を到達不能にする（USB を抜いたのと同じ状況）
    gone = tmp_path / "gone"
    shutil.move(str(tmp_path / "fcs_src"), str(gone))
    for p in fcs_dir.values():
        assert not p.exists()

    # 新しいセッション（データもゲートも補正も無い）
    _ok(session.post("/api/session/reset?close_samples=true"), "reset")
    core_ws.forget_sources()
    assert _ok(session.get("/api/session/samples")).json()["samples"] == []

    r = _load(session, ws)
    assert r["format"] == "bundle"
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"], r["warnings"]
    assert r["missing"] == [], r["missing"]
    assert r["apply_report"]["opened"] == ["s1", "s2"]

    after = _fingerprint(session)
    assert after["counts"] == before["counts"]
    assert after["comp_matrix"] == before["comp_matrix"]
    assert after["comp_key"] == before["comp_key"], "補正キーまで一致すること"
    assert after["stats"] == before["stats"]
    assert after["grid"] == before["grid"], "プロットのビットマップまで一致すること"


def test_embedded_bundle_can_be_saved_again_without_the_originals(
        session, tmp_path, fcs_dir):
    """埋め込みで開いた状態から**もう一度**埋め込み保存できる（自己完結が続く）。"""
    ws = tmp_path / "gen1.facsws"
    _save(session, ws)
    shutil.move(str(tmp_path / "fcs_src"), str(tmp_path / "gone"))
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    _load(session, ws)

    ws2 = tmp_path / "gen2.facsws"
    r = _save(session, ws2)
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"], r
    assert r["skipped"] == []
    with zipfile.ZipFile(ws) as a, zipfile.ZipFile(ws2) as b:
        for sid in ("s1", "s2"):
            assert a.read(f"fcs/{sid}.fcs") == b.read(f"fcs/{sid}.fcs")

    # 2 世代目も単独で開ける
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    r2 = _load(session, ws2)
    assert sorted(r2["embedded_sample_ids"]) == ["s1", "s2"]


# ---------------------------------------------------------------------------
# 3. 参照のみ（チェックボックスを外した保存）
# ---------------------------------------------------------------------------
def test_referenced_bundle_is_small_and_reopens_from_paths(session, tmp_path):
    emb = tmp_path / "emb.facsws"
    ref = tmp_path / "ref.facsws"
    _save(session, emb)
    r = _save(session, ref, embed_fcs=False)
    assert r["format"] == "bundle" and r["embed_fcs"] is False
    assert r["embedded"] is False and r["embedded_sample_ids"] == []
    assert ref.stat().st_size < emb.stat().st_size / 10, \
        f"参照のみが小さくない: {ref.stat().st_size} vs {emb.stat().st_size}"

    with zipfile.ZipFile(ref) as z:
        assert not [n for n in z.namelist() if n.startswith("fcs/")]
        man = json.loads(z.read(core_ws.BUNDLE_MANIFEST))
    by = {s["sample_id"]: s for s in man["samples"]}
    # 参照のみでも元パスと sha256 は残す
    assert all(by[sid]["embedded"] is False and by[sid]["sha256"]
               for sid in ("s1", "s2"))

    before = _fingerprint(session)
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    r = _load(session, ref)
    assert r["embedded_sample_ids"] == []
    assert r["missing"] == []
    assert r["apply_report"]["opened"] == ["s1", "s2"], "元パスから開き直せていない"
    assert _fingerprint(session) == before


def test_referenced_bundle_reports_missing_files_by_name(session, tmp_path,
                                                         fcs_dir):
    """★見つからないファイルは名前を挙げて報告し、開けたものだけで続行する。"""
    ref = tmp_path / "ref.facsws"
    _save(session, ref, embed_fcs=False)
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    fcs_dir["s2"].unlink()                    # 片方だけ行方不明にする

    r = _load(session, ref)
    missing_ids = [m["sample_id"] for m in r["missing"]]
    assert missing_ids == ["s2"], r["missing"]
    assert str(fcs_dir["s2"]) in json.dumps(r["missing"], ensure_ascii=False)
    assert any("s2" in w for w in r["warnings"]), r["warnings"]
    # 開けたものだけで続行する（黙って落とさない）
    assert r["apply_report"]["opened"] == ["s1"]
    counts = _ok(session.post("/api/gates/recompute",
                              json={"sample_ids": ["s1"]})).json()["counts"]
    assert counts["s1"]["P1"]["n"] > 0
    assert {g["id"] for g in _ok(session.get("/api/gates")).json()["gates"]} \
        == {"P1", "P2"}


def test_referenced_load_warns_when_the_file_changed(session, tmp_path, fcs_dir):
    """★参照のみで開いたとき、元ファイルの中身が保存時と違えば警告する。"""
    ref = tmp_path / "ref.facsws"
    _save(session, ref, embed_fcs=False)
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    fcs_dir["s1"].write_bytes(_synth_bytes(99))     # 中身を差し替える

    r = _load(session, ref)
    changed = [x for x in r["resolve"] if x["status"] == "changed"]
    assert [c["sample_id"] for c in changed] == ["s1"], r["resolve"]
    assert any("s1" in w and "違う" in w for w in r["warnings"]), r["warnings"]


# ---------------------------------------------------------------------------
# 4. 壊れた / 差し替えられた埋め込みの検出
# ---------------------------------------------------------------------------
def test_corrupted_embedding_is_reported_not_silently_used(session, tmp_path):
    ws = tmp_path / "ws.facsws"
    _save(session, ws)

    # ZIP を作り直して fcs/s1.fcs だけ中身を差し替える（sha256 が合わなくなる）
    tampered = tmp_path / "tampered.facsws"
    with zipfile.ZipFile(ws) as src, \
            zipfile.ZipFile(tampered, "w") as dst:
        for info in src.infolist():
            data = src.read(info.filename)
            if info.filename == "fcs/s1.fcs":
                data = _synth_bytes(77)
            dst.writestr(info.filename, data)

    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    r = _load(session, tampered)
    assert any("s1" in w and "sha256" in w for w in r["warnings"]), r["warnings"]
    # 警告は出すが、開けるものは開く（黙って落とさない）
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"]


def _open_embedded(session, tmp_path, name: str = "gen1.facsws") -> Path:
    """埋め込みで保存 → 元 FCS を退避 → 新しいセッションで開き直す。"""
    ws = tmp_path / name
    _save(session, ws)
    shutil.move(str(tmp_path / "fcs_src"), str(tmp_path / "gone"))
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    _load(session, ws)
    return ws


def test_reopened_bundle_does_not_pin_the_fcs_bytes(session, tmp_path,
                                                    syn_source):
    """★埋め込みを開いてもバイト列をセッション中ずっと抱えない（参照だけ覚える）。

    元バイトは今開いているバンドルの中に必ず在るので、保存し直すときは
    ZIP から ZIP へ流せばよい。EventStore の float32 配列と二重に持つと
    実験1回分（数 GB）がセッション中ずっとメモリに残る。
    """
    _open_embedded(session, tmp_path)

    assert core_ws.cached_sources() == {}, "元 FCS のバイト列を抱え込んでいる"
    for sid, buf in syn_source.items():
        assert core_ws.source_sha256(sid) == hashlib.sha256(buf).hexdigest()
        assert isinstance(core_ws.source_entry(sid), core_ws.BundleMemberRef)

    # ★参照のまま、もう一度埋め込み保存できる（元バイトと1バイトも違わない）
    r = _save(session, tmp_path / "gen2.facsws")
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"], r
    assert r["skipped"] == []
    with zipfile.ZipFile(tmp_path / "gen2.facsws") as z:
        for sid, buf in syn_source.items():
            assert z.read(f"fcs/{sid}.fcs") == buf


def test_saving_over_the_bundle_being_streamed_from(session, tmp_path,
                                                    syn_source):
    """★開いたバンドル自身への上書き保存。読み終えてから ``os.replace`` する。"""
    ws = _open_embedded(session, tmp_path)
    r = _save(session, ws)
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"], r
    with zipfile.ZipFile(ws) as z:
        for sid, buf in syn_source.items():
            assert z.read(f"fcs/{sid}.fcs") == buf
    # 上書き後もまだ参照は生きている（さらにもう1世代保存できる）
    r2 = _save(session, tmp_path / "gen2.facsws")
    assert sorted(r2["embedded_sample_ids"]) == ["s1", "s2"], r2


def test_estimate_sizes_the_bundle_reference_without_reading_it(session,
                                                                tmp_path,
                                                                syn_source):
    """見積りは参照でも当たる（ZIP の索引だけ見て中身は読まない）。"""
    _open_embedded(session, tmp_path)
    est = _ok(session.post("/api/workspace/estimate", json={}), "estimate").json()
    assert est["n_embeddable"] == 2 and est["missing"] == []
    assert est["fcs_bytes"] == sum(len(b) for b in syn_source.values())

    out = tmp_path / "gen2.facsws"
    _save(session, out)
    assert abs(out.stat().st_size - est["embedded_bytes"]) < 512, \
        (out.stat().st_size, est["embedded_bytes"])


def test_save_degrades_cleanly_when_the_source_bundle_is_gone(session, tmp_path):
    """★元 FCS も開いたバンドルも消えたら、埋め込みを諦めて**名前を挙げて**続行する。"""
    ws = _open_embedded(session, tmp_path)
    ws.unlink()                       # 開いたバンドルごと消える（USB を抜いた等）

    out = tmp_path / "gen2.facsws"
    r = _save(session, out)           # ★保存自体は成功すること
    assert r["embedded_sample_ids"] == []
    assert sorted(x["sample_id"] for x in r["skipped"]) == ["s1", "s2"]
    assert any("s1" in w for w in r["warnings"]), r["warnings"]
    assert any("gen1.facsws" in w for w in r["warnings"]), r["warnings"]

    # ゲート・補正は残る（参照のみのワークシートとして開ける）
    got = core_ws.read_bundle(str(out))
    assert {g["id"] for g in got["doc"]["gates"]} == {"P1", "P2"}
    assert got["fcs"] == {}


def test_save_warns_when_the_source_bundle_was_swapped(session, tmp_path,
                                                       syn_source):
    """★参照先の中身が変わっていたら黙って書かない（sha256 を取り直して警告）。"""
    ws = _open_embedded(session, tmp_path)

    swapped = tmp_path / "swapped.facsws"
    with zipfile.ZipFile(ws) as src, zipfile.ZipFile(swapped, "w") as dst:
        for info in src.infolist():
            data = src.read(info.filename)
            if info.filename == "fcs/s1.fcs":
                data = _synth_bytes(77)
            dst.writestr(info.filename, data)
    shutil.move(str(swapped), str(ws))

    r = _save(session, tmp_path / "gen2.facsws")
    assert any("s1" in w and "違う" in w for w in r["warnings"]), r["warnings"]
    # manifest には**実際に書いたバイト**の sha256 が載る（嘘を記録しない）
    man = {s["sample_id"]: s for s in r["manifest"]["samples"]}
    assert man["s1"]["sha256"] == hashlib.sha256(_synth_bytes(77)).hexdigest()
    assert man["s2"]["sha256"] == hashlib.sha256(syn_source["s2"]).hexdigest()


def test_zip_without_worksheet_json_is_a_clear_error(session, tmp_path):
    bogus = tmp_path / "not_a_worksheet.facsws"
    with zipfile.ZipFile(bogus, "w") as z:
        z.writestr("something.xml", "<x/>")
    r = session.post("/api/workspace/load", json={"path": str(bogus)})
    assert r.status_code == 400, r.text
    assert core_ws.BUNDLE_DOC in r.text


# ---------------------------------------------------------------------------
# 5. 見積り（保存ダイアログ用）
# ---------------------------------------------------------------------------
def test_estimate_matches_the_real_file_sizes(session, tmp_path):
    est = _ok(session.post("/api/workspace/estimate", json={}), "estimate").json()
    assert est["n_samples"] == 2 and est["n_embeddable"] == 2
    assert est["missing"] == []
    assert est["embedded_bytes"] > est["referenced_bytes"] > 0
    assert est["fcs_bytes"] == sum(s["bytes"] for s in est["samples"])

    emb = tmp_path / "e.facsws"
    ref = tmp_path / "r.facsws"
    _save(session, emb)
    _save(session, ref, embed_fcs=False)
    # ★FCS は無圧縮で入れるので見積りはほぼ実測どおり（ダイアログに出せる）
    assert abs(emb.stat().st_size - est["embedded_bytes"]) < 512, \
        (emb.stat().st_size, est["embedded_bytes"])
    assert abs(ref.stat().st_size - est["referenced_bytes"]) < 512, \
        (ref.stat().st_size, est["referenced_bytes"])
    assert est["fcs_bytes"] < est["embedded_bytes"]


def test_estimate_get_works_and_flags_unreachable_fcs(session, tmp_path, fcs_dir):
    fcs_dir["s2"].unlink()
    est = _ok(session.get("/api/workspace/estimate"), "estimate GET").json()
    assert [m["sample_id"] for m in est["missing"]] == ["s2"]
    assert est["n_embeddable"] == 1
    assert any(w.startswith("s2:") for w in est["warnings"]), est["warnings"]


def test_estimate_does_not_write_anything(session, tmp_path):
    before = sorted(p.name for p in tmp_path.iterdir())
    _ok(session.post("/api/workspace/estimate", json={"path": str(tmp_path / "x.facsws")}))
    assert sorted(p.name for p in tmp_path.iterdir()) == before


# ---------------------------------------------------------------------------
# 6. 後方互換 — 旧プレーン JSON
# ---------------------------------------------------------------------------
def test_json_extension_still_saves_plain_json(session, tmp_path):
    """``*.fcsws.json`` は今までどおりのプレーン JSON（既定が埋め込みでも）。"""
    p = tmp_path / "old.fcsws.json"
    r = _save(session, p)
    assert r["format"] == "json" and r["embedded"] is False
    doc = json.loads(p.read_text(encoding="utf-8"))
    assert doc["version"] == 1 and {g["id"] for g in doc["gates"]} == {"P1", "P2"}
    assert any("json" in w for w in r["warnings"]), r["warnings"]

    before = _fingerprint(session)
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    r = _load(session, p, open_missing=True)
    assert r["format"] == "json"
    assert _fingerprint(session) == before


def test_plain_json_load_without_open_missing_keeps_old_behaviour(session,
                                                                  tmp_path):
    """旧 JSON は既定でファイルを開きにいかない（従来どおり）。"""
    p = tmp_path / "old.fcsws.json"
    _save(session, p)
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    r = _load(session, p)
    assert r["apply_report"]["opened"] == []
    assert {g["id"] for g in _ok(session.get("/api/gates")).json()["gates"]} \
        == {"P1", "P2"}


def test_extensionless_path_gets_the_facsws_extension(session, tmp_path):
    r = _save(session, tmp_path / "noext")
    assert r["path"].endswith(core_ws.BUNDLE_EXT)
    assert (tmp_path / ("noext" + core_ws.BUNDLE_EXT)).is_file()


# ---------------------------------------------------------------------------
# 7. 画面側との言葉合わせ
#
# ★保存ダイアログは `embed_events` という名前で送ってくる（frontend/src/api/
#   types.ts）。models.Req は extra="forbid" なので、受けないと 422 で落ち、
#   画面は「このバックエンドは埋め込み未対応」と誤った警告を出したうえで
#   参照のみ保存してしまう。別名として必ず受けること。
# ---------------------------------------------------------------------------
def test_save_accepts_the_embed_events_alias(session, tmp_path):
    r = _save(session, tmp_path / "alias.facsws", embed_events=True)
    assert r["embed_fcs"] is True and r["embedded"] is True
    assert sorted(r["embedded_sample_ids"]) == ["s1", "s2"]

    r2 = _save(session, tmp_path / "alias_off.facsws", embed_events=False)
    assert r2["embed_fcs"] is False and r2["embedded"] is False
    with zipfile.ZipFile(tmp_path / "alias_off.facsws") as z:
        assert not [n for n in z.namelist() if n.startswith("fcs/")]


def test_explicit_embed_on_a_json_path_switches_to_facsws(session, tmp_path):
    """★「埋め込む」と言われたのに .json では埋め込めない。黙って諦めない。"""
    r = _save(session, tmp_path / "exp002.fcsws.json", embed_events=True)
    assert r["format"] == "bundle"
    assert r["path"] == str(tmp_path / "exp002.facsws"), r["path"]
    assert r["embedded"] is True and r["embedded_samples"] == 2
    assert any(".facsws" in w for w in r["warnings"]), r["warnings"]
    assert not (tmp_path / "exp002.fcsws.json").exists()

    # 出来たものは FCS 不在でも開ける
    shutil.move(str(tmp_path / "fcs_src"), str(tmp_path / "gone"))
    _ok(session.post("/api/session/reset?close_samples=true"))
    core_ws.forget_sources()
    assert sorted(_load(session, Path(r["path"]))["embedded_sample_ids"]) \
        == ["s1", "s2"]


def test_estimate_exposes_both_key_spellings(session):
    est = _ok(session.post("/api/workspace/estimate", json={}), "estimate").json()
    assert est["bytes_embedded"] == est["embedded_bytes"]
    assert est["bytes_linked"] == est["referenced_bytes"]


def test_estimate_tolerates_the_frontend_call_shapes(session):
    """画面側は GET ?embed= / POST {embed_events} の両方を投げうる。"""
    for url in ("/api/workspace/estimate?embed=true",
                "/api/workspace/estimate?embed=false"):
        assert _ok(session.get(url), url).json()["n_samples"] == 2
    for body in ({"embed_events": True}, {"embed": False}, {}):
        r = _ok(session.post("/api/workspace/estimate", json=body), str(body))
        assert r.json()["bytes_embedded"] > r.json()["bytes_linked"]


def test_unknown_save_key_is_still_rejected(session, tmp_path):
    """別名を足しても「タイプミスを黙って無視しない」方針は変えない。"""
    r = session.post("/api/workspace/save",
                     json={"path": str(tmp_path / "x.facsws"), "embed_fcsx": True})
    assert r.status_code == 422, r.text


# ---------------------------------------------------------------------------
# 7. core 側の単体（API を通さない）
# ---------------------------------------------------------------------------
def test_core_roundtrip_without_api(tmp_path, syn_source):
    src = tmp_path / "a.fcs"
    src.write_bytes(syn_source["s1"])
    doc = core_ws.new_document("unit")
    doc["samples"] = [{"id": "s1", "path": str(src), "sha256": _sha(src),
                       "role": "sample", "n_events": N_SYN}]
    doc["compensation"] = {"source": "none", "channels": [], "matrix": None,
                           "orientation": "row=source,col=detector", "notes": "x"}
    p = tmp_path / "unit.facsws"
    res = core_ws.save_bundle(doc, str(p))
    assert res["embedded"] == ["s1"] and res["warnings"] == []
    assert res["bytes"] == p.stat().st_size

    got = core_ws.read_bundle(str(p))
    assert got["doc"] == doc, "worksheet.json は文書をそのまま往復する"
    assert got["fcs"]["s1"] == syn_source["s1"]
    assert got["warnings"] == []
    assert core_ws.is_bundle(str(p)) and core_ws.container_kind(str(p)) == "bundle"


def test_core_missing_source_is_reported_not_raised(tmp_path):
    doc = core_ws.new_document("unit")
    doc["samples"] = [{"id": "ghost", "path": str(tmp_path / "nope.fcs"),
                       "role": "sample"}]
    p = tmp_path / "ghost.facsws"
    res = core_ws.save_bundle(doc, str(p))
    assert res["embedded"] == []
    assert res["skipped"] == [{"sample_id": "ghost",
                               "path": str(tmp_path / "nope.fcs"),
                               "reason": "ファイルが見つからない"}]
    assert any("ghost" in w for w in res["warnings"])
    assert core_ws.read_bundle(str(p))["fcs"] == {}


def test_core_bundle_is_atomic(tmp_path, syn_source):
    """途中で落ちても既存ファイルを壊さない（一時ファイル → os.replace）。"""
    p = tmp_path / "keep.facsws"
    doc = core_ws.new_document("v1")
    core_ws.save_bundle(doc, str(p))
    first = p.read_bytes()

    bad = core_ws.new_document("v2")
    bad["samples"] = [{"id": "x", "path": "/nope", "n_events": float("nan")}]
    with pytest.raises(ValueError):
        core_ws.save_bundle(bad, str(p))        # dumps が NaN で落ちる
    assert p.read_bytes() == first
    assert not [q for q in tmp_path.iterdir() if q.name.startswith(".facsws-")]


def test_core_json_container_is_still_detected(tmp_path):
    p = tmp_path / "plain.json"
    core_ws.save(core_ws.new_document("plain"), str(p))
    assert core_ws.container_kind(str(p)) == "json"
    assert not core_ws.is_bundle(str(p))


def test_core_member_name_survives_odd_sample_ids(tmp_path, syn_source):
    src = tmp_path / "a.fcs"
    src.write_bytes(syn_source["s2"])
    doc = core_ws.new_document("odd")
    doc["samples"] = [
        {"id": "a/b:c", "path": str(src), "role": "sample"},
        {"id": "検体 #1", "path": str(src), "role": "sample"},
    ]
    p = tmp_path / "odd.facsws"
    res = core_ws.save_bundle(doc, str(p))
    assert sorted(res["embedded"]) == sorted(["a/b:c", "検体 #1"])
    with zipfile.ZipFile(p) as z:
        for n in z.namelist():
            assert ".." not in n and not n.startswith("/")
    got = core_ws.read_bundle(str(p))
    assert set(got["fcs"]) == {"a/b:c", "検体 #1"}
    assert all(v == syn_source["s2"] for v in got["fcs"].values())
