"""pydantic v2 のリクエスト/レスポンス型（ARCHITECTURE §5）。

方針:
- **リクエストは厳密**（未知キーは弾く）。タイプミスを黙って無視しない。
- **レスポンスは寛容**（`extra="allow"`）。core 側が診断キーを足しても落ちない。
- 大きな配列は JSON に載せない。密度グリッドは base64(zlib(uint16))、
  PNG / CSV / FCS は生のバイト列で返す（§5.2 / §8.5 R5）。
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

Number = float

#: 密度プロットの背景。``"auto"`` は配色ごとの推奨（shared/colormaps.json の ``bg``）。
#: magma / inferno などは黒背景で映えるので既定を黒にする。ユーザが明示したら従う。
PlotBackground = Literal["auto", "light", "dark"]


class Req(BaseModel):
    """リクエストの基底。未知キーはエラーにする。"""

    model_config = ConfigDict(extra="forbid")


class Res(BaseModel):
    """レスポンスの基底。core 側の診断キーを落とさない。"""

    model_config = ConfigDict(extra="allow")


# ---------------------------------------------------------------------------
# 共通
# ---------------------------------------------------------------------------
class DisplaySpec(BaseModel):
    """ワークスペース JSON の display spec（§4.2 build_transform の入力）。"""

    model_config = ConfigDict(extra="allow")

    type: Literal["logicle", "asinh", "linear", "log", "hyperlog"] = "logicle"
    T: float = 262144.0
    W: float | None = None
    M: float | None = None
    A: float | None = None
    cofactor: float | None = None


class AxisRequest(Req):
    """プロットの1軸。"""

    channel: str
    display: DisplaySpec | None = None
    range: tuple[float, float] | None = None
    range_space: Literal["analysis", "display"] = "analysis"


class GateSpec(BaseModel):
    """§6 の gates[] 要素。種別ごとの追加キー（xmin/op/operands 等）は extra で通す。"""

    model_config = ConfigDict(extra="allow")

    id: str | None = None
    parent: str | None = None
    name: str | None = None
    type: str
    channels: list[str] = Field(default_factory=list)
    vertices: list[list[float]] | None = None
    space: Literal["analysis"] = "analysis"
    comp_key: str | None = None
    applies_to: str | list[str] = "all"
    color: str | None = None
    imported_from: str | None = None


class ControlSpec(Req):
    """単染色対照の指定（§5.5）。"""

    sample_id: str
    primary_channel: str


# ---------------------------------------------------------------------------
# 5.1 セッション
# ---------------------------------------------------------------------------
class SessionOpenRequest(Req):
    paths: list[str]
    recursive: bool = False
    sample_ids: dict[str, str] | None = None   # {path: sample_id} の明示指定
    skip_duplicates: bool = False              # data_md5 が既存と一致したら読み込まない
    reload: bool = False                       # 既に開いているパスを開き直す


class SessionOpenResponse(Res):
    samples: list[dict[str, Any]]
    compensation_state: dict[str, Any] | None = None
    opened: list[str] = Field(default_factory=list)
    skipped: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class SamplesResponse(Res):
    samples: list[dict[str, Any]]
    comp_key: str


class OkResponse(Res):
    ok: bool = True


class MemoryResponse(Res):
    raw_bytes: int
    comped_bytes: int
    mask_bytes: int
    n_samples: int


# ---------------------------------------------------------------------------
# 5.1b チャネルのターゲット名（マーカー名）
#
# ★色素名（$PnN = 検出器名）は変更不可。編集できるのはターゲット名だけ。
#   スコープは2段: セッション全体の既定 + サンプルごとの上書き。
# ---------------------------------------------------------------------------
class ChannelLabelsResponse(Res):
    """GET / PUT /api/channels/labels の返り値。

    ``resolved`` は ``{sample_id: {$PnN: {"name","target","display","source"}}}``。
    ``display`` が ``"CD4 (APC-A)"`` の形（ターゲット名が無ければ ``$PnN``）。
    """

    # ``global`` は Python の予約語なのでフィールド名は別、JSON 側は alias で出す。
    global_targets: dict[str, str] = Field(default_factory=dict, alias="global")
    per_sample: dict[str, dict[str, str]] = Field(default_factory=dict)
    resolved: dict[str, dict[str, dict[str, Any]]] = Field(default_factory=dict)
    channels: list[str] = Field(default_factory=list)
    #: PUT で「今開いていないサンプル」の上書きを預かったときの sample_id
    #: （捨てるとワークスペースから消えるので保持する。UI が気付けるように返す）
    unknown_samples: list[str] = Field(default_factory=list)


class ChannelLabelsPutRequest(Req):
    """PUT /api/channels/labels。**部分更新が既定**（1チャネルだけ変える用途が主）。

    - ``channel`` + ``target`` … 1チャネルだけ変える近道。``sample_id`` を付けると
      そのサンプルの上書き、付けなければセッション全体の既定。
    - ``global`` / ``per_sample`` … まとめて渡す形。
    - **空文字を渡すとターゲット名を消す**（$PnN だけに戻る）。
    - ``replace=true`` … 渡したスコープを全置換する（渡していないスコープは触らない）。
    """

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    global_targets: dict[str, str] | None = Field(default=None, alias="global")
    per_sample: dict[str, dict[str, str]] | None = None
    sample_id: str | None = None
    channel: str | None = None
    target: str | None = None
    replace: bool = False
    #: ★true = 「ユーザの編集ではなく、クライアントの状態を押し上げただけ」。
    #:  undo 履歴に段を作らない（起動時に localStorage の名前を同期する経路）。
    sync: bool = False


# ---------------------------------------------------------------------------
# 5.2 描画
# ---------------------------------------------------------------------------
class GridRequest(Req):
    sample_id: str
    x: AxisRequest
    y: AxisRequest
    gate_id: str | None = None
    bins: int | Literal["auto"] = 512
    sigma: float = 1.2
    comp_key: str | None = None
    show_outliers: bool = True
    max_outlier_points: int | None = 20000


class GridResponse(Res):
    bins: int
    x_range: list[float]
    y_range: list[float]
    n_events: int
    n_in_range: int
    grid: str
    grid_max: int
    rank: str
    outliers: list[list[int]]
    ticks: dict[str, Any]


class HistogramRequest(Req):
    sample_id: str
    channel: str
    display: DisplaySpec | None = None
    range: tuple[float, float] | None = None
    range_space: Literal["analysis", "display"] = "analysis"
    gate_id: str | None = None
    bins: int = 256
    comp_key: str | None = None


class HistogramResponse(Res):
    bins: int
    range: list[float]
    counts: list[int]
    ticks: list[dict[str, Any]]


# ---------------------------------------------------------------------------
# 5.3 ゲート
# ---------------------------------------------------------------------------
class GateCreateRequest(Req):
    gate: GateSpec
    comp_key: str | None = None
    sample_ids: list[str] | None = None


class GateUpdateRequest(Req):
    gate: GateSpec
    comp_key: str | None = None
    sample_ids: list[str] | None = None


class GateResponse(Res):
    gate_id: str
    counts: dict[str, Any]
    warnings: list[dict[str, Any]] = Field(default_factory=list)


class GateBatchUpdateRequest(Req):
    """複数ゲートを **1操作として** 差し替える（§5.3）。

    ★四分割ゲートのため。十字を1回ドラッグすると4枚の xsplit/ysplit が
      同時に変わるが、1枚ずつ PUT すると
        - 履歴が4段積まれ、5段しかない undo をほぼ食い潰す
        - undo を1回押すと**1枚だけ**戻り、四分割が排他でも網羅でもなくなる
          （描いてある十字と数えている領域が食い違う）
      という壊れ方をする。まとめて受けて、履歴も1段にする。
    """

    gates: list[GateSpec]
    comp_key: str | None = None
    sample_ids: list[str] | None = None
    #: 履歴に出す名前。省略時は件数から作る。
    label: str | None = None


class GateBatchResponse(Res):
    updated: list[str]
    gates: list[dict[str, Any]] = Field(default_factory=list)
    counts: dict[str, Any] = Field(default_factory=dict)
    warnings: list[dict[str, Any]] = Field(default_factory=list)


class GateDeleteResponse(Res):
    deleted: list[str]
    counts: dict[str, Any] = Field(default_factory=dict)


class RecomputeRequest(Req):
    sample_ids: list[str] | None = None
    gate_ids: list[str] | None = None
    comp_key: str | None = None


class RecomputeResponse(Res):
    counts: dict[str, Any]
    comp_key: str
    warnings: list[dict[str, Any]] = Field(default_factory=list)


class GateListResponse(Res):
    gates: list[dict[str, Any]]
    order: list[str]


# ---------------------------------------------------------------------------
# 5.4 統計
# ---------------------------------------------------------------------------
class StatsRequest(Req):
    sample_ids: list[str] | None = None
    gate_ids: list[str] | None = None
    channels: list[str] | None = None
    comp_key: str | None = None
    use_display_for_gmfi: bool = True
    include_root: bool = True


class StatsResponse(Res):
    rows: list[dict[str, Any]]
    comp_key: str
    warnings: list[dict[str, Any]] = Field(default_factory=list)
    #: {sample_id: {$PnN: {"name","target","display","source"}}}。
    #: 行の ``channels`` のキーは今までどおり生の $PnN。表示名はここを引く。
    channel_labels: dict[str, dict[str, dict[str, Any]]] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# 5.5 補正
# ---------------------------------------------------------------------------
class CompResponse(Res):
    comp_key: str
    channels: list[str]
    matrix: list[list[float]] | None = None
    source: str = "none"
    notes: str = ""
    provenance: list[list[str]] | None = None
    qc: dict[str, Any] | None = None


class CompPutRequest(Req):
    channels: list[str] | None = None
    matrix: list[list[float]] | None = None
    source: Literal["file_spillover", "measured", "merged", "manual", "none"] = "manual"
    notes: str = ""
    provenance: list[list[str]] | None = None
    from_sample_id: str | None = None   # そのサンプルの $SPILLOVER をそのまま採る
    qc: dict[str, Any] | None = None
    #: 送り主が「いまサーバはこれのはず」と思っている comp_key。
    #: ★行列は **全体差し替え** なので、古い行列を土台に1マスだけ変えた要求が
    #:   後から届くと、その間に入った補正が黙って巻き戻る（補正ドラッグを
    #:   続けて2回すると1回目が消えていた）。食い違ったら 409 で弾いて、
    #:   クライアントに読み直させる。省略時は従来どおり無条件で上書き。
    expected_comp_key: str | None = None


class CompPutResponse(Res):
    comp_key: str
    qc: dict[str, Any] | None = None
    invalidated_masks: int = 0
    warnings: list[dict[str, Any]] = Field(default_factory=list)


class CompValidateRequest(Req):
    channels: list[str]
    matrix: list[list[float]]


class CompValidateResponse(Res):
    ok: bool
    errors: list[dict[str, Any]]
    warnings: list[dict[str, Any]]
    metrics: dict[str, Any] | None = None


class CompEstimateRequest(Req):
    controls: list[ControlSpec]
    unstained_sample_id: str | None = None
    method: Literal["af_matched", "classical"] = "af_matched"
    row_estimator: Literal["regress", "median_shift"] = "regress"
    scatter_bins: tuple[int, int] = (4, 4)
    scatter_channels: tuple[str, str] = ("FSC-A", "SSC-A")
    snr_min: float = 5.0
    brightness_min: float = 10.0
    gate_cv_max: float = 0.25
    merge_with: Literal["file_spillover", "none"] = "file_spillover"
    base_sample_id: str | None = None
    channels: list[str] | None = None
    apply: bool = False
    notes: str = ""


class CompEstimateResponse(Res):
    channels: list[str]
    matrix: list[list[float]]
    provenance: list[list[str]]
    qc: dict[str, Any]
    per_control: list[dict[str, Any]]
    comp_key: str | None = None


class CompResidualsRequest(Req):
    comp_key: str | None = None
    controls: list[ControlSpec]
    channels: list[str] | None = None
    chan_pairs: list[tuple[str, str]] | None = None
    include_raw_reference: bool = True


class CompResidualsResponse(Res):
    entries: list[dict[str, Any]]
    rms_raw: float | None = None
    max_raw: float | None = None
    rms_comp: float | None = None
    max_comp: float | None = None
    n: int = 0


class CompDragRequest(Req):
    """★ドラッグ補正のプレビュー元データ（POST /api/comp/drag-source）。

    ドラッグ中は**サーバに行かない**ので、掴む直前に1回だけ呼ぶ。
    """

    sample_id: str
    x_channel: str
    y_channel: str
    gate_id: str | None = None
    comp_key: str | None = None
    #: プレビュー用の上限イベント数（★描画プレビュー専用。統計・ゲートには使わない）
    max_events: int = 50_000


class CompDragResponse(Res):
    comp_key: str
    channels: list[str]
    matrix: list[list[float]]
    x_channel: str
    y_channel: str
    x_index: int
    y_index: int
    #: 現在の S[x行, y列]。**縦ドラッグ**（右下側）はここを起点に動かす
    s_xy: float
    #: inv(S)[y, y] / inv(S)[y, x]。Sherman–Morrison のシアー係数に使う
    sinv_yy: float
    sinv_yx: float
    #: 現在の S[y行, x列]。**横ドラッグ**（左上側）はここを起点に動かす。
    #: ★X と Y を入れ替えただけで同じ Sherman–Morrison の式が使える
    s_yx: float
    #: inv(S)[x, x] / inv(S)[x, y]。逆方向（Y→X）のシアー係数
    sinv_xx: float
    sinv_xy: float
    n_total: int
    n: int
    subsampled: bool
    #: base64(zlib(float32 LE))。analysis space（現 comp_key）の値
    x: str
    y: str
    warnings: list[dict[str, Any]] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 5.6 変換 / 取込 / 保存 / 書き出し
# ---------------------------------------------------------------------------
class TransformSuggestRequest(Req):
    sample_id: str
    channels: list[str] | None = None
    comp_key: str | None = None
    apply: bool = False
    include_diagnostics: bool = True


class BdImportRequest(Req):
    path: str
    import_gates: bool = True
    import_spillover: bool = True
    import_fcs: bool = False
    apply_spillover: bool = False


class BdImportResponse(Res):
    worksheet: str | None = None
    gates: list[dict[str, Any]] = Field(default_factory=list)
    tubes: list[dict[str, Any]] = Field(default_factory=list)
    plots: list[dict[str, Any]] = Field(default_factory=list)
    spillover: dict[str, Any] | None = None
    warnings: list[str] = Field(default_factory=list)


class WorkspaceSaveRequest(Req):
    path: str
    doc: dict[str, Any] | None = None
    name: str | None = None
    #: ★既定で元 FCS を丸ごと同梱し、FCS が無くても開けるワークシートにする。
    #:  false なら元パス + sha256 だけを manifest に残す（従来の参照のみ）。
    embed_fcs: bool = True
    #: ``embed_fcs`` の別名。画面側がこちらの名前で送ってくるので受ける
    #:  （``Req`` は extra="forbid" なので、受けないと 422 で落ちる）。
    #:  両方来たらこちらが勝つ。
    embed_events: bool | None = None
    #: ``auto`` … 拡張子で決める（``.json`` はプレーン JSON、他は ZIP バンドル）
    format: Literal["auto", "bundle", "json"] = "auto"

    @property
    def want_embed(self) -> bool:
        return self.embed_fcs if self.embed_events is None else self.embed_events

    @property
    def embed_was_explicit(self) -> bool:
        """呼び出し側が埋め込みを**明示した**か（既定の true とは区別する）。"""
        return bool({"embed_fcs", "embed_events"} & set(self.model_fields_set))


class WorkspaceSaveResponse(Res):
    ok: bool
    path: str
    lint: list[str] = Field(default_factory=list)
    bytes: int = 0
    #: 実際に書いた形式（``bundle`` / ``json``）
    format: str = "json"
    #: 呼び出し側の指定
    embed_fcs: bool = False
    #: ★実際に埋め込んだか（画面のメッセージはこれを見る。指定ではなく結果）
    embedded: bool = False
    #: 埋め込めたサンプル数 / その sample_id
    embedded_samples: int = 0
    embedded_sample_ids: list[str] = Field(default_factory=list)
    #: 埋め込めなかったサンプル（理由つき）
    skipped: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class WorkspaceEstimateRequest(Req):
    """保存ダイアログ用。埋め込みあり／なしのバイト数を出す。"""

    doc: dict[str, Any] | None = None
    name: str | None = None
    #: 保存先候補。拡張子から既定の形式を判定して返すだけで、書き込みはしない。
    path: str | None = None
    #: 画面側が「どちらを聞きたいか」を送ってくることがある。**両方返す**ので
    #: 使わないが、extra="forbid" で 422 にしないために受ける。
    embed_events: bool | None = None
    embed: bool | None = None


class WorkspaceEstimateResponse(Res):
    embedded_bytes: int
    referenced_bytes: int
    #: 画面側が読むキー名（``embedded_bytes`` / ``referenced_bytes`` と同じ値）
    bytes_embedded: int = 0
    bytes_linked: int = 0
    json_bytes: int
    fcs_bytes: int
    n_samples: int = 0
    n_embeddable: int = 0
    samples: list[dict[str, Any]] = Field(default_factory=list)
    missing: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class WorkspaceLoadRequest(Req):
    path: str
    apply: bool = True
    #: ``None`` は形式まかせ（ZIP ワークシートは開く / 旧 JSON は従来どおり開かない）
    open_missing: bool | None = None


class WorkspaceLoadResponse(Res):
    doc: dict[str, Any]
    resolve: list[dict[str, Any]]
    lint: list[str] = Field(default_factory=list)
    applied: bool = False
    #: 読んだ容器（``bundle`` / ``json``）
    format: str = "json"
    manifest: dict[str, Any] | None = None
    #: ★埋め込みから復元したか / その sample_id
    embedded: bool = False
    embedded_samples: int = 0
    embedded_sample_ids: list[str] = Field(default_factory=list)
    #: 開けなかったサンプル（名前を挙げて報告する。黙って落とさない）
    missing: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class WorkspaceDocResponse(Res):
    doc: dict[str, Any]
    errors: list[str] = Field(default_factory=list)
    lint: list[str] = Field(default_factory=list)


# ---- 書き出し -------------------------------------------------------------
class ExportCsvRequest(Req):
    sample_id: str
    gate_id: str | None = None
    channels: list[str] | None = None
    comp_key: str | None = None
    space: Literal["analysis", "display", "raw"] = "analysis"
    max_events: int | None = None
    #: 列見出し。既定は今までどおり生の $PnN（下流のスクリプトを壊さない）。
    #: ``"display"`` にすると ``"CD4 (APC-A)"`` になる。
    header: Literal["channel", "display"] = "channel"


class ExportStatsRequest(Req):
    sample_ids: list[str] | None = None
    gate_ids: list[str] | None = None
    channels: list[str] | None = None
    comp_key: str | None = None
    include_root: bool = True


class ExportPngRequest(Req):
    sample_id: str
    x: AxisRequest
    y: AxisRequest
    gate_id: str | None = None
    bins: int | Literal["auto"] = 512
    sigma: float = 1.2
    comp_key: str | None = None
    show_outliers: bool = True
    width: int = 900
    height: int = 800
    dpi: int = 150
    title: str | None = None
    # ---- 配色（★これを渡さないと画面が viridis でも PNG が flowjo で焼ける）----
    cmap: str = "flowjo"              # shared/colormaps.json の id（GET /api/colormaps）
    reverse: bool = False             # LUT を逆順に（14種 × 2 = 実質28通り）
    background: PlotBackground = "auto"


class ExportFcsRequest(Req):
    sample_id: str
    gate_id: str | None = None
    comp_key: str | None = None
    apply_comp: bool = True
    channels: list[str] | None = None


# ---------------------------------------------------------------------------
# 5.2b バッチ描画とレイアウト（gating strategy 図。1ページに何枚も並べる）
# ---------------------------------------------------------------------------
class GridsRequest(Req):
    """POST /api/plot/grids のボディ。

    ``items`` の各要素は :class:`GridRequest` と同じ形。**要素ごとに検証する**ので
    1枚の指定ミスで残り全部が落ちることはない（部分失敗を許容）。
    """

    # ★型は list[Any]。list[GridRequest] にすると1件のタイプミスで
    #   リクエスト全体が 422 になる（＝12枚が1枚に巻き込まれて落ちる）。
    #   要素の検証は grids() が1件ずつ行い、失敗した要素だけ error を返す。
    items: list[Any] = Field(default_factory=list,
                             description="GridRequest の配列（要素ごとに検証する）")
    fail_fast: bool = False          # True なら最初の失敗で打ち切る（既定は続行）


class GridsResponse(Res):
    results: list[dict[str, Any]]
    n_items: int
    n_ok: int
    n_error: int
    elapsed_ms: float


class LayoutTile(BaseModel):
    """レイアウト1枚。**未知キーは通す**（フロント側の表示状態を落とさないため）。"""

    model_config = ConfigDict(extra="allow")

    id: str | None = None
    kind: str = "density"                 # density | hist
    sample_id: str | None = None
    gate_id: str | None = None            # 描画する母集団（None = 全イベント）
    x: str | None = None
    y: str | None = None
    title: str | None = None
    overlay_gate_ids: list[str] = Field(default_factory=list)
    bins: int | None = None
    sigma: float | None = None
    show_outliers: bool | None = None
    rect: list[float] | None = None


class LayoutSpec(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: str | None = None
    #: ★画面に出る名前。ユーザの語彙は「ワークシート」で統一する（旧「レイアウト」）。
    #:  呼び出し側が name を省くとこの既定がそのまま名前欄・メッセージに出るので、
    #:  ここを直さないと画面から「レイアウト」が消えない。
    name: str = "ワークシート"
    cols: int = 3
    tiles: list[LayoutTile] = Field(default_factory=list)


class LayoutSaveRequest(Req):
    layout: LayoutSpec
    activate: bool = True


class LayoutListResponse(Res):
    layouts: list[dict[str, Any]]
    active_layout: str | None = None


# ---------------------------------------------------------------------------
# QC（§9.3: このツールの価値はここにあると結論されている）
# ---------------------------------------------------------------------------
class QcRequest(Req):
    sample_ids: list[str] | None = None
    controls: list[ControlSpec] | None = None
    unstained_sample_id: str | None = None
    comp_key: str | None = None
    saturation_threshold_pct: float = 5.0
    brightness_min: float = 10.0


class QcResponse(Res):
    ok: bool
    n_warnings: int
    warnings: list[dict[str, Any]]
    samples: list[dict[str, Any]]
    compensation: dict[str, Any] | None = None
    controls: list[dict[str, Any]] = Field(default_factory=list)
