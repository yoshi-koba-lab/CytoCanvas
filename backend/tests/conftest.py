"""共有フィクスチャ（の受入テスト基盤）。

方針
----
* 実データ（``FACS_DATA_DIR``、既定は ``~/facs-test-data``）は
  **読むだけ**。書き込み・削除・移動を一切しない。テストが作るファイルは
  pytest の ``tmp_path`` 配下のみ。
* 実データが無い環境では ``@pytest.mark.realdata`` が付いたテストを丸ごと
  スキップする（``pytest_collection_modifyitems`` で自動付与）。
  ★スキップしたことは、始めと終わりに本数つきで表示する（黙って飛ばすと、
    160本以上が一度も走っていないことに気づけない。実際に一度気づけなかった）。
* **アプリの保存状態（core/appdirs.py の置き場所）にも触らない**。「最近使った
  場所」と自動保存はディスクに残るので、``FACS_STATE_DIR`` を tmp へ逃がさないと、
  API を叩くテスト（session / workspace）が実ユーザの履歴を tmp パスで
  上書きしてしまう（実際に一度やった）。
* FCS のパースと ``.Experiment`` の読み取りは session スコープでキャッシュする
  （17ファイル × 各テストで再パースすると遅い）。
* 期待値は全て「実測済みの既知の正解」。何の値かを必ずコメントで添える。
"""

from __future__ import annotations

import glob
import json
import os
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
import pytest

# ---------------------------------------------------------------------------
# パス
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# アプリの保存状態を隔離する（**全テスト共通・最優先**）
# ---------------------------------------------------------------------------
@pytest.fixture(autouse=True, scope="session")
def _isolate_app_state(tmp_path_factory) -> Any:
    """アプリの保存状態を tmp へ逃がす。

    ★autouse かつ session スコープ。fs.remember() は /api/session/open や
      /api/workspace/save の中から呼ばれるので、fs のテストだけを直したのでは
      漏れる（漏れた）。
    """
    old = os.environ.get("FACS_STATE_DIR")
    os.environ["FACS_STATE_DIR"] = str(tmp_path_factory.mktemp("app-state"))
    try:
        yield
    finally:
        if old is None:
            os.environ.pop("FACS_STATE_DIR", None)
        else:
            os.environ["FACS_STATE_DIR"] = old


#: 実データ置き場。★読み取り専用。環境変数で差し替え可能にしておく。
DATA_DIR = Path(os.environ.get("FACS_DATA_DIR")
                or os.path.expanduser("~/facs-test-data"))

#: リポジトリ内の検証済み資産（reference/）
PROJECT_ROOT = Path(__file__).resolve().parents[2]
REFERENCE_DIR = PROJECT_ROOT / "reference"
MATRIX_DIR = REFERENCE_DIR / "matrices"

#: 実データが揃っているか（ディスク9ファイル + .Experiment）
DISK_FCS_NAMES = [
    "All.fcs",
    "CD4APC.fcs",
    "CD8PE-Cy7.fcs",
    "CD19A488.fcs",
    "CD3APCFire750.fcs",
    "CD45PerCP-Cy5_5.fcs",
    "CD11bPerCP-Cy5_5.fcs",
    "Tube_001.fcs",
    "Tube_001_001.fcs",
]
EXPERIMENT_NAME = "Experiment_001.Experiment"

HAS_DATA = DATA_DIR.is_dir() and all((DATA_DIR / n).is_file() for n in DISK_FCS_NAMES)
HAS_EXPERIMENT = HAS_DATA and (DATA_DIR / EXPERIMENT_NAME).is_file()

SKIP_REASON = f"実データが無い（{DATA_DIR}）。FACS_DATA_DIR で場所を指定できる"

# ---------------------------------------------------------------------------
# 既知の正解（テスト側で使い回す定数）
# ---------------------------------------------------------------------------
N_EVENTS = 10_000                 # $TOT
N_PAR = 19                        # $PAR
PNR = 262144.0                    # ★262143 ではない
SATURATION = 262143.0             # = $PnR - 1
DATA_BYTES = 19 * 10_000 * 4      # 760000 バイト
N_FCS_TOTAL = 17                  # ディスク9 + ZIP内8

#: 蛍光12ch。$SPILLOVER のラベル順と完全一致
FLUOR_LABELS = [
    "Alexa 488-A", "PE-A", "PerCP-Cy5.5-A", "PE-Cy7-A",
    "APC-A", "APC-R700-A", "APC-Cy7-A", "V450-A",
    "V500-C-A", "BV605-A", "BV711-A", "BV786-A",
]

#: 単染色対照 → その色素の主検出器
CONTROL_PRIMARY = {
    "CD19A488": "Alexa 488-A",
    "CD45PerCP-Cy5_5": "PerCP-Cy5.5-A",
    "CD11bPerCP-Cy5_5": "PerCP-Cy5.5-A",
    "CD4APC": "APC-A",
    "CD3APCFire750": "APC-Cy7-A",   # ★APC-R700 ではない（分離スコア1873）
}
UNSTAINED_NAME = "Tube_001"
DIM_CONTROL_NAME = "CD8PE-Cy7"    # 未染色比 4.5 で使用不可

#: Tube_001 / Tube_001_001 の DATA セグメント MD5（二重エクスポート）
TUBE_001_DATA_MD5 = "a337edbb157401787f3a2d13fe4b840c"

#: .Experiment の生きたモデル領域の終端
MODEL_REGION_END = 0x24897


# ---------------------------------------------------------------------------
# スキップ条件
# ---------------------------------------------------------------------------
#: 実データが必要なテストに付ける。個別に `@requires_data` と書いてもよいし、
#: `@pytest.mark.realdata` を付ければ下の収集フックが自動で付与する。
requires_data = pytest.mark.skipif(not HAS_DATA, reason=SKIP_REASON)
requires_experiment = pytest.mark.skipif(
    not HAS_EXPERIMENT, reason=f"{EXPERIMENT_NAME} が無い（{DATA_DIR}）")


def pytest_collection_modifyitems(config: pytest.Config,
                                  items: list[pytest.Item]) -> None:
    """`@pytest.mark.realdata` が付いたテストに skipif を自動で足す。

    デコレータを毎回2つ書かずに済ませるためだけの糖衣で、実体は
    `@pytest.mark.skipif(not HAS_DATA, ...)` と同じ。
    """
    for item in items:
        if item.get_closest_marker("realdata") is None:
            continue
        item.add_marker(requires_data)
        if item.get_closest_marker("stage5") is not None:
            item.add_marker(requires_experiment)


def pytest_report_header(config: pytest.Config) -> str:
    return (f"実データ: {DATA_DIR}" if HAS_DATA
            else f"★実データが無い（{DATA_DIR}）。realdata のテストは走らない")


def pytest_terminal_summary(terminalreporter: Any) -> None:
    """実データのテストを飛ばしたら、最後に本数を大きく出す。"""
    n = sum(1 for r in terminalreporter.stats.get("skipped", [])
            if SKIP_REASON in str(getattr(r, "longrepr", "")))
    if n:
        terminalreporter.section("実データのテストは走っていない", yellow=True)
        terminalreporter.line(f"{n} 本を飛ばした。{SKIP_REASON}")


# ---------------------------------------------------------------------------
# 基本フィクスチャ
# ---------------------------------------------------------------------------
@pytest.fixture(scope="session")
def data_dir() -> Path:
    if not HAS_DATA:
        pytest.skip(SKIP_REASON)
    return DATA_DIR


@pytest.fixture(scope="session")
def experiment_path(data_dir: Path) -> Path:
    p = data_dir / EXPERIMENT_NAME
    if not p.is_file():
        pytest.skip(f"{EXPERIMENT_NAME} が無い")
    return p


# --- FCS パース結果のキャッシュ ---------------------------------------------
_ds_cache: dict[str, Any] = {}


def _parse_cached(path: Path):
    """同じファイルを何度もパースしない（session 内キャッシュ）。"""
    from core import fcs

    key = str(path)
    if key not in _ds_cache:
        _ds_cache[key] = fcs.parse_fcs(str(path))
    return _ds_cache[key]


@pytest.fixture(scope="session")
def parse_fcs_cached(data_dir: Path):
    """``parse("All.fcs")`` の形で使えるパーサ（キャッシュ付き）。"""
    def _parse(name: str):
        return _parse_cached(data_dir / name)
    return _parse


@pytest.fixture(scope="session")
def all_ds(parse_fcs_cached):
    """All.fcs（全染め・n=10000）。"""
    return parse_fcs_cached("All.fcs")


@pytest.fixture(scope="session")
def all_channels(all_ds):
    from core.channels import classify_channels
    return classify_channels(all_ds)


@pytest.fixture(scope="session")
def fluor_idx(all_channels) -> list[int]:
    """蛍光12chの列インデックス。★名前から解決する。"""
    return [c.index for c in all_channels if c.is_fluor]


@pytest.fixture(scope="session")
def fluor_names(all_channels) -> list[str]:
    return [c.name for c in all_channels if c.is_fluor]


# --- 補正行列 ---------------------------------------------------------------
def _load_matrix(name: str) -> np.ndarray:
    p = MATRIX_DIR / name
    if not p.is_file():
        pytest.skip(f"参照行列が無い: {p}")
    return np.load(p)


@pytest.fixture(scope="session")
def S_file() -> np.ndarray:
    """FCS 同梱の $SPILLOVER（Alexa 488 行が恒等という欠陥あり）。"""
    return _load_matrix("S_file.npy")


@pytest.fixture(scope="session")
def S_recommended() -> np.ndarray:
    """★採用行列（S_file にエントリ単位で実測13個を上書きしたもの）。"""
    return _load_matrix("S_recommended.npy")


@pytest.fixture(scope="session")
def trusted_pairs(S_file: np.ndarray, S_recommended: np.ndarray
                  ) -> list[tuple[str, str]]:
    """★信頼13エントリ = S_file と S_recommended が違う非対角エントリ。

    残差（生 1.3546 → file 0.2756 → recommended 0.0664）は
    この13エントリ × 対照5本 = 19ペアで測ったもの。
    """
    pairs: list[tuple[str, str]] = []
    for i in range(len(FLUOR_LABELS)):
        for j in range(len(FLUOR_LABELS)):
            if i != j and abs(S_file[i, j] - S_recommended[i, j]) > 1e-12:
                pairs.append((FLUOR_LABELS[i], FLUOR_LABELS[j]))
    return pairs


# --- 対照サンプル -----------------------------------------------------------
def _cols_by_name(ds, names: list[str]) -> list[int]:
    """★列インデックスをハードコードしない。$PnN で引く。

    面積・高さ・幅の並びは装置で違う（この実データは FSC-A/FSC-W/FSC-H/…）ので、
    位置で取ると静かに間違う。
    """
    order = list(ds.channel_names)
    return [order.index(n) for n in names]


@pytest.fixture(scope="session")
def controls(parse_fcs_cached, fluor_idx) -> list[dict[str, Any]]:
    """``comp.residual_spillover`` / ``compute_from_controls`` に渡す対照5本。"""
    out = []
    for name, primary in CONTROL_PRIMARY.items():
        ds = parse_fcs_cached(f"{name}.fcs")
        sc = _cols_by_name(ds, ["FSC-A", "SSC-A"])
        out.append({
            "key": name,
            "primary_channel": primary,
            "fluor": ds.data[:, fluor_idx],
            "scatter": ds.data[:, sc],
        })
    return out


@pytest.fixture(scope="session")
def unstained(parse_fcs_cached, fluor_idx) -> dict[str, np.ndarray]:
    ds = parse_fcs_cached(f"{UNSTAINED_NAME}.fcs")
    sc = _cols_by_name(ds, ["FSC-A", "SSC-A"])
    return {"fluor": ds.data[:, fluor_idx], "scatter": ds.data[:, sc]}


# --- EventStore -------------------------------------------------------------
@pytest.fixture(scope="session")
def store(data_dir: Path):
    """All.fcs を1本だけ載せた EventStore（session 共有・読み取り専用に使う）。"""
    from core.store import EventStore

    st = EventStore()
    st.open(str(data_dir / "All.fcs"), sample_id="all")
    yield st
    st.clear()


@pytest.fixture(scope="session")
def sample_id() -> str:
    return "all"


# --- ゲート -----------------------------------------------------------------
@pytest.fixture(scope="session")
def reference_gates_json() -> dict[str, Any]:
    """reference/experiment_gates.json（.Experiment から抽出済みの正解）。"""
    p = REFERENCE_DIR / "experiment_gates.json"
    if not p.is_file():
        pytest.skip(f"参照ゲートが無い: {p}")
    with open(p, encoding="utf-8") as f:
        return json.load(f)


@pytest.fixture(scope="session")
def p1_p2_gates(reference_gates_json) -> list[dict[str, Any]]:
    """P1/P2 をワークスペースJSON gates[] 形式にしたもの。"""
    src = reference_gates_json["gates"]
    by_name = {g["name"]: g for g in src}
    out = []
    for g in src:
        parent = by_name.get(g["parent_population"])
        out.append({
            "id": g["id"],
            "parent": parent["id"] if parent else None,
            "name": g["name"],
            "type": "polygon" if g["type"] == "Polygon" else "rect",
            "channels": [g["x_param"], g["y_param"]],
            "vertices": g["vertices"],
            "space": "analysis",
            "comp_key": None,
            "applies_to": "all",
        })
    return out


@pytest.fixture(scope="session")
def bd_experiment(experiment_path: Path) -> dict[str, Any]:
    """``.Experiment`` の読み取り結果（session キャッシュ）。"""
    from core import bdexp
    return bdexp.read_experiment(str(experiment_path))


# ---------------------------------------------------------------------------
# 17ファイル分の生バイト（flowio 差分テスト用）
# ---------------------------------------------------------------------------
@pytest.fixture(scope="session")
def all_fcs_sources(data_dir: Path) -> list[tuple[str, bytes]]:
    """ディスク9 + ZIP内8 = 17本の (ラベル, 生バイト)。★読むだけ。"""
    out: list[tuple[str, bytes]] = []
    for p in sorted(glob.glob(str(data_dir / "*.fcs"))):
        with open(p, "rb") as f:
            out.append((os.path.basename(p), f.read()))
    exp = data_dir / EXPERIMENT_NAME
    if exp.is_file():
        with zipfile.ZipFile(exp) as z:
            for n in sorted(z.namelist()):
                if n.lower().endswith(".fcs"):
                    out.append(("zip:" + n, z.read(n)))
    return out


# ---------------------------------------------------------------------------
# API（FastAPI TestClient）
# ---------------------------------------------------------------------------
@pytest.fixture(scope="module")
def api_client():
    """`api.main:app` を TestClient で叩く。サーバは起動しない。"""
    fastapi_testclient = pytest.importorskip(
        "fastapi.testclient", reason="fastapi がインストールされていない")
    from api.main import app
    from api import deps

    deps.get_store().clear()
    deps.get_state().reset()
    # ★base_url は画面と同じ名前にする。api/guard.py は、このコンピュータを指す
    #   名前以外の Host を断る（既定の "testserver" も断られる）。
    with fastapi_testclient.TestClient(app, base_url="http://127.0.0.1:8777") as client:
        yield client
    deps.get_store().clear()
    deps.get_state().reset()


__all__ = [
    "DATA_DIR", "HAS_DATA", "HAS_EXPERIMENT", "REFERENCE_DIR", "MATRIX_DIR",
    "requires_data", "requires_experiment", "EXPERIMENT_NAME",
    "N_EVENTS", "N_PAR", "PNR", "SATURATION", "DATA_BYTES", "N_FCS_TOTAL",
    "FLUOR_LABELS", "CONTROL_PRIMARY", "UNSTAINED_NAME", "TUBE_001_DATA_MD5",
    "MODEL_REGION_END",
]
