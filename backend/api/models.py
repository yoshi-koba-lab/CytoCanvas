"""pydantic v2 のリクエスト/レスポンス型。

方針:
- **リクエストは厳密**（未知キーは弾く）。タイプミスを黙って無視しない。
- **レスポンスは寛容**（`extra="allow"`）。core 側が診断キーを足しても落ちない。
- 大きな配列は JSON に載せない。密度グリッドは base64(zlib(uint16))、
  PDF / CSV / FCS は生のバイト列で返す。
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

from core.hostile import gate_color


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
    """ワークスペース JSON の display spec（build_transform の入力）。"""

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
    """gates[] 要素。種別ごとの追加キー（xmin/op/operands 等）は extra で通す。"""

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
    #: このグループにだけ当てるとき、その id
    only_group: str | None = None
    #: {"group:<id>" | "<sample_id>": 形のキー}。そのグループ・サンプルでだけ使う形
    variants: dict[str, dict[str, Any]] | None = None
    color: Annotated[str | None, BeforeValidator(gate_color)] = None
    imported_from: str | None = None


class ControlSpec(Req):
    """単染色対照の指定。"""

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
    #: 「最近使った場所」に積むか。1本ずつ開く画面は、下調べ（scan）で積む。
    remember: bool = True


class SessionScanRequest(Req):
    paths: list[str]
    recursive: bool = True


class ScanFile(Res):
    path: str
    name: str
    size: int = 0
    #: クラウドにだけ在る（読むとその場でダウンロードされる）。
    online_only: bool = False


class SessionScanResponse(Res):
    """POST /api/session/scan — 開く FCS の一覧（まだ開かない）。"""

    files: list[ScanFile] = Field(default_factory=list)


class SessionUploadResponse(Res):
    """POST /api/session/upload — 受け取ったファイルの置き場所。"""

    path: str
    size: int


class SessionOpenResponse(Res):
    samples: list[dict[str, Any]]
    compensation_state: dict[str, Any] | None = None
    opened: list[str] = Field(default_factory=list)
    skipped: list[dict[str, Any]] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class SamplesResponse(Res):
    samples: list[dict[str, Any]]
    comp_key: str


class ClientStateRequest(Req):
    """PUT /api/session/client — 画面だけが持っている状態を預かる。

    渡した項目だけを書き換える（``None`` = 触らない）。
    """

    #: いまのワークシートの配置（tiles が空でもよい = 全部消した状態）。
    layout: dict[str, Any] | None = None
    #: 表示変換 {$PnN: spec}。丸ごと差し替える。
    displays: dict[str, DisplaySpec] | None = None
    #: 軸の固定範囲 {$PnN: [lo, hi]}（display space）。丸ごと差し替える。
    ranges: dict[str, tuple[float, float]] | None = None
    #: 見た目の設定（ワークシートの ui に載る）。キーごとに差し替え、null で消す。
    ui: dict[str, Any] | None = None
    #: この時点を「保存済み」とする（ワークシートを開き終えた直後の1回だけ）。
    baseline: bool = False


class SessionStatusResponse(Res):
    """GET /api/session/status — 画面が数秒ごとに見る軽い状態。"""

    boot_id: str
    session_id: str | None = None
    n_samples: int = 0
    unsaved: bool = False
    autosaved_at: float | None = None
    autosave_error: str | None = None
    pending: bool = False
    name: str = ""
    workspace_path: str | None = None
    workspace_exists: bool = False
    workspace_embed: bool | None = None
    #: 聞いた画面（``X-Page``）以外が最後に中身を変えた番号。増えたら読み直す。
    foreign_rev: int = 0


class StartResponse(Res):
    """GET /api/session/start — 開始画面の材料。"""

    autosaves: list[dict[str, Any]] = Field(default_factory=list)
    worksheets: list[dict[str, Any]] = Field(default_factory=list)
    folders: list[dict[str, Any]] = Field(default_factory=list)
    #: ワークシートを初めて保存するときに、最初に出す場所。
    save_dir: str | None = None


class OkResponse(Res):
    ok: bool = True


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
    bins: int = 512
    sigma: float = 1.2
    comp_key: str | None = None
    #: 密度の順位（色）も返すか。点と輪郭線は、件数だけあれば描ける。
    rank: bool = True
    #: 色を、密度ではなくこのチャネルの値（マスごとの平均）にする。
    z: AxisRequest | None = None
    #: これらのサンプルの細胞を、1枚にまとめて描く（``sample_id`` は軸の決まりごとに使う）
    pool: list[str] | None = None
    #: 立体に描くための高さも返す（core/relief.py）。
    relief: bool = False
    #: 細胞を、入っているゲートで分けて返す（``relief`` のとき）。両方に入っていれば、後のゲートの細胞とする。
    kinds: list[str] | None = None


class GridResponse(Res):
    bins: int
    x_range: list[float]
    y_range: list[float]
    n_events: int
    n_in_range: int
    grid: str
    grid_max: int
    rank: str | None


class FitModel(Req):
    """ヒストグラムへの当てはめ（core/fits.py）。"""

    kind: Literal["cycle", "cfse"]
    #: 基準の山（G1、分裂していない細胞）の位置（データの値）。無ければ、データから探す
    at: float | None = Field(default=None, gt=0)
    #: 基準の山の位置を、このサンプルの同じ集団で決める
    like: str | None = None


class HistogramRequest(Req):
    sample_id: str
    channel: str
    display: DisplaySpec | None = None
    range: tuple[float, float] | None = None
    range_space: Literal["analysis", "display"] = "analysis"
    gate_id: str | None = None
    bins: int = 256
    comp_key: str | None = None
    pool: list[str] | None = None
    model: FitModel | None = None


class PlateRequest(Req):
    """ウェルごとの細胞の数と、色にするチャネルの値。"""

    sample_id: str
    channel: str
    display: DisplaySpec | None = None
    range: tuple[float, float] | None = None
    range_space: Literal["analysis", "display"] = "analysis"
    gate_id: str | None = None
    comp_key: str | None = None


class HeatRequest(Req):
    """集団（行）ごとの、チャネル（列）の値の中央値。"""

    sample_id: str
    #: まとめて数えるサンプル
    pool: list[str] | None = None
    #: 図の集団（全体の数を返すだけで、行はこれで絞らない）
    gate_id: str | None = None
    rows: list[str] = Field(..., min_length=1, max_length=200)
    channels: list[AxisRequest] = Field(..., min_length=1, max_length=200)
    comp_key: str | None = None


class HistogramResponse(Res):
    bins: int
    range: list[float]
    counts: list[int]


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


class GateBatchRequest(Req):
    """複数のゲートの作成・変更・削除を **1つの操作として** 行う。履歴も1段。"""

    #: 変更するゲート（id が要る。無ければ 404）。
    gates: list[GateSpec] = Field(default_factory=list)
    create: list[GateSpec] = Field(default_factory=list)
    #: 消すゲートの id。子孫も消える。
    remove: list[str] = Field(default_factory=list)
    comp_key: str | None = None
    sample_ids: list[str] | None = None
    #: 履歴に出す名前。省略時は中身から作る。
    label: str | None = None


class GateBatchResponse(Res):
    updated: list[str]
    created: list[str] = Field(default_factory=list)
    deleted: list[str] = Field(default_factory=list)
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
    gmfi: bool = True
    include_root: bool = True


class FitStatsRequest(Req):
    """サンプルごとの、細胞周期か分裂回数の値。"""

    sample_ids: list[str] = Field(..., min_length=1, max_length=200)
    gate_id: str | None = None
    channel: str
    model: FitModel
    comp_key: str | None = None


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


class GroupSpec(Req):
    #: 省略すると新しいグループ
    id: str | None = None
    name: str
    samples: list[str] = Field(default_factory=list)
    #: 共通の補正ではなく、自分の補正を使う
    own_comp: bool = False


class GroupsRequest(Req):
    groups: list[GroupSpec]
    #: 元に戻す一覧に出す名前
    label: str = ""


class GroupsResponse(Res):
    groups: list[dict[str, Any]]
    comp_key: str
    common_key: str
    #: {sample_id: 実際に掛かっている行列の鍵}（列が足りなければ 'raw'）
    applied: dict[str, str]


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
    #: 差し替える補正。グループの id、省略なら共通の補正
    group: str | None = None
    #: 対照としての役割 {sample_id: 検出器の名前 | "unstained" | ""}。渡したときだけ書き換える
    roles: dict[str, str] | None = None


class CompPutResponse(Res):
    comp_key: str
    #: 履歴に積んだ名前（画面の「戻す」に同じものを出す）
    label: str = ""
    qc: dict[str, Any] | None = None
    invalidated_masks: int = 0
    warnings: list[dict[str, Any]] = Field(default_factory=list)


class CompPreviewResponse(Res):
    #: 試すための鍵。描画・統計・残差の要求にそのまま使える（受け入れられない行列なら None）
    comp_key: str | None = None
    qc: dict[str, Any]


class CompValidateRequest(Req):
    channels: list[str]
    matrix: list[list[float]]


class CompEstimateRequest(Req):
    controls: list[ControlSpec]
    unstained_sample_id: str | None = None
    method: Literal["af_matched", "classical"] = "af_matched"
    row_estimator: Literal["regress", "median_shift"] = "regress"
    scatter_bins: tuple[int, int] = (4, 4)
    #: 自家蛍光をそろえるのに使う散乱の2列。省くと列の役割から選ぶ（"FSC-Area" など）
    scatter_channels: tuple[str, str] | None = None
    #: 省くと自動（core/compfit.py の compute_from_controls）
    snr_min: float | None = None
    brightness_min: float = 10.0
    gate_cv_max: float = 0.25
    merge_with: Literal["file_spillover", "none"] = "file_spillover"
    base_sample_id: str | None = None
    channels: list[str] | None = None
    #: 計算して適用する先（グループの id、省略なら共通の補正）
    group: str | None = None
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
class TransformFitRequest(Req):
    channels: list[str]
    sample_ids: list[str] | None = None
    #: この集団が収まる軸にする（省くと全イベント）
    gate_id: str | None = None
    comp_key: str | None = None
    #: この種類の変換にする（省くと列の既定の種類）。0 付近の幅は負の値の広がりから決める
    type: Literal["logicle", "asinh"] | None = None
    #: type を指定したときの上限と桁数（省くと、値が収まるように決める）
    T: float | None = None
    M: float | None = None


class OffAxisRequest(Req):
    sample_id: str
    #: {列: いま使っている表示変換}
    displays: dict[str, dict[str, Any]]
    gate_id: str | None = None
    comp_key: str | None = None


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


class PdfPage(Req):
    """図の1ページ。``ops`` の並びは core/pdf.py の冒頭（座標は CSS px）。"""

    width: float
    height: float
    ops: list[list[Any]]


class ExportPdfRequest(Req):
    title: str = ""
    pages: list[PdfPage]
    images: list[str] = Field(default_factory=list)      # PNG の data URL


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


# ---------------------------------------------------------------------------
# 細胞画像（BD FACSDiscover S8 / A8 の CellView。/api/images）
# ---------------------------------------------------------------------------
class ImageNamingSpec(Req):
    """抽出 TIFF の名前の規則（自動で読めないときに手で直す）。"""

    prefix: str = ""
    digits: int = Field(8, ge=1, le=18)
    suffix: str = ".tiff"
    layout: Literal["subfolders", "flat"] = "subfolders"
    #: ファイル名の番号 − FCS のイベント番号（0 始まり）
    offset: int = 0


class ImagesAttachRequest(Req):
    """画像の出所を手で付ける（抽出 TIFF のフォルダ・その zip・.cvw）。"""

    path: str
    naming: ImageNamingSpec | None = None
    #: TIFF の [時間][キャリア] を転置して横 = 流れの向きにする
    transpose: bool = True


class ImagesEventsRequest(Req):
    """画像のあるイベントを、母集団で絞って並べ替え、1ページぶん返す。"""

    sample_id: str
    gate_id: str | None = None
    comp_key: str | None = None
    #: "event"（イベント番号）/ "random" / チャネル名（$PnN）
    sort_by: str = "event"
    descending: bool = False
    seed: int = 0
    offset: int = Field(0, ge=0)
    limit: int = Field(60, ge=1, le=500)
    #: いっしょに値を返すチャネル（並べ替えの値の表示や、細胞の詳細用）
    value_channels: list[str] = Field(default_factory=list)


class ImagesPixelsRequest(Req):
    """指定イベントの画素（チャネルごと）。"""

    sample_id: str
    events: list[int] = Field(..., min_length=1, max_length=120)
    #: null なら全チャネル
    slots: list[int] | None = None
    comp_key: str | None = None
    value_channels: list[str] = Field(default_factory=list)


class ImagesNearestRequest(Req):
    """プロット上の点にいちばん近い「画像のあるイベント」（カーソル下の細胞）。"""

    sample_id: str
    gate_id: str | None = None
    comp_key: str | None = None
    x: AxisRequest
    y: AxisRequest
    #: display space の座標
    point: tuple[float, float]
    #: display space の 1 単位が何画素か（距離を画素で測るため）
    px_per_unit: tuple[float, float]
    radius_px: float = Field(14.0, gt=0, le=200)


class ImagesLocateRequest(Req):
    """イベントの display space の座標（選んだ細胞をプロット上に示すため）。"""

    sample_id: str
    comp_key: str | None = None
    x: AxisRequest
    y: AxisRequest | None = None
    events: list[int] = Field(..., min_length=1, max_length=5000)


# ---------------------------------------------------------------------------
# ゲートの形を決める
# ---------------------------------------------------------------------------
class AutoGateRequest(Req):
    """プロットの上で指したところ。``x`` と ``y`` の ``range`` は、画面に出している範囲（display）。"""

    sample_id: str
    gate_id: str | None = None
    x: AxisRequest
    y: AxisRequest | None = None
    #: 指した位置（display）。ヒストグラムでは横だけ
    at: list[float] = Field(..., min_length=1, max_length=2)
    #: 図にまとめて描いているサンプル。その細胞を合わせて見る
    pool: list[str] | None = None
    comp_key: str | None = None


class AutoThresholdRequest(Req):
    """陰性コントロールで、上に ``percent`` % だけが残る値。"""

    sample_id: str
    gate_id: str | None = None
    channels: list[str] = Field(..., min_length=1, max_length=2)
    percent: float = Field(1.0, gt=0, lt=100)
    comp_key: str | None = None


class AutoAlignRequest(Req):
    """``sample_id`` での形を見本に、ほかのサンプルの集団のずれに合わせる。"""

    gate_id: str
    sample_id: str
    #: まとめて描いた図の上の形なら、そのサンプルたち（全体を見本にする）
    pool: list[str] | None = None
    comp_key: str | None = None


# ---------------------------------------------------------------------------
# UMAP・FlowSOM
# ---------------------------------------------------------------------------
class AnalysisRequest(Req):
    """``gate_id`` の細胞を、``channels`` の値の近さで並べる・分ける。"""

    sample_ids: list[str] = Field(min_length=1)
    gate_id: str | None = None
    channels: list[str]
    #: 1サンプルから、いくつまで使うか（多いサンプルに偏らないように、同じ数だけ選ぶ）
    per_sample: int = Field(default=5000, ge=10)
    umap: bool = True
    #: FlowSOM のクラスタの数。None なら自動で決め、0 なら分けない
    clusters: int | None = Field(default=None, ge=0)
    seed: int = 0
    comp_key: str | None = None
