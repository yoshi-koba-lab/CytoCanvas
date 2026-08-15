/**
 * ARCHITECTURE.md §5 / §6 のリクエスト・レスポンス型。
 *
 * 命名はサーバ側 JSON のキーそのまま（snake_case）。フロントで camelCase に
 * 直すと §6 のワークスペース JSON をそのまま zustand に載せられなくなるので
 * 変換しない（store.ts の中身 = ワークスペース JSON という設計、§4 のツリー）。
 */

// ---------------------------------------------------------------------------
// 座標系（§3.1）。型の上で3つを区別する。
//   raw      : FCS デコード直後
//   analysis : 補正済み・表示変換前のリニアチャネル値（★ゲート頂点はここ）
//   display  : 表示変換後の [0,1] 前後
// ---------------------------------------------------------------------------
export type Space = "raw" | "analysis" | "display";

/** 表示変換 spec（§4.2 build_transform / §6 channels[].display）。 */
export type DisplaySpec =
  | { type: "linear"; T: number; A?: number }
  | { type: "log"; T: number; M: number }
  | { type: "asinh"; T: number; cofactor: number }
  | { type: "logicle"; T: number; W: number; M: number; A: number }
  | { type: "hyperlog"; T: number; W: number; M: number; A: number };

export type DisplayType = DisplaySpec["type"];

/** POST /api/transform/suggest の1チャネル分（診断キー付き）。 */
export type DisplaySuggestion = DisplaySpec & {
  estimated_W?: number;
  pct_offscale?: number;
  pct_negative?: number;
  pct_saturated?: number;
  n_events?: number;
  data_min?: number;
  data_max?: number;
  display_min?: number;
  display_max?: number;
  pndisplay?: string | null;
  reason?: string;
};

// ---------------------------------------------------------------------------
// §5.1 セッション
// ---------------------------------------------------------------------------
export interface ChannelMeta {
  index: number;
  name: string; // $PnN。★UI もこれを一次キーにする
  stain: string | null; // $PnS
  pnr: number; // 262144
  pnb: number;
  pne: [number, number];
  pnv: number | null;
  is_scatter: boolean;
  is_time: boolean;
  is_fluor: boolean;
  /**
   * サーバが引き当てたターゲット名（GET /api/channels/labels と同じ情報）。
   * ★UI の一次情報は store/labels.ts。ここは参考値なので描画には使わない
   *   （表示形式の切替がクライアント側にあるため）。
   */
  target?: string;
  display?: string;
  target_source?: string;
}

export interface SpilloverPayload {
  names: string[];
  matrix: number[][];
}

export interface SampleMeta {
  sample_id: string;
  path: string;
  sha256: string;
  data_md5: string;
  guid: string | null;
  tube_name: string | null;
  n_events: number;
  channels: ChannelMeta[];
  spillover: SpilloverPayload | null;
  warnings: string[];
  /** data_md5 が一致する既存 sample_id（Tube_001 / Tube_001_001 問題、罠 P8）。 */
  duplicate_of: string | null;
}

export interface CompensationState {
  state: "raw" | "compensated" | "unknown";
  evidence: string;
  per_channel?: Record<
    string,
    { q: number; max_dev: number; frac_near_zero: number }
  >;
}

export interface SessionOpenRequest {
  paths: string[];
  recursive?: boolean;
  /** {path: sample_id} の明示指定。 */
  sample_ids?: Record<string, string> | null;
  /** data_md5 が一致する二重エクスポートを最初から読み込まない（罠 P8）。 */
  skip_duplicates?: boolean;
}

export interface SessionOpenResponse {
  samples: SampleMeta[];
  compensation_state?: CompensationState | null;
  opened?: string[];
  skipped?: { path: string; duplicate_of?: string }[];
  warnings?: string[];
}

export interface SamplesResponse {
  samples: SampleMeta[];
  comp_key?: string;
  compensation_state?: CompensationState | null;
}

/** GET /api/session/state — UI 復帰用のスナップショット。 */
export interface SessionStateResponse {
  name: string;
  workspace_path: string | null;
  samples: string[];
  gates: Gate[];
  displays: Record<string, DisplaySpec>;
  compensation: WorkspaceCompensation | null;
  comp_key: string;
  memory: MemoryReport;
}

// ---------------------------------------------------------------------------
// チャネルのターゲット名（GET / PUT /api/channels/labels）
//
// ★色素名（$PnN）は FCS 由来で **変更不可**。ここで持つのは抗体のターゲット名
//   （"APC-A" → "CD4"）だけ。このパネルは $PnS が $PnN と同値でターゲットが
//   入っていないので、ユーザが付けた名前をサーバ側に置いて共有する。
// ★PerCP-Cy5.5 はチューブによって CD45 / CD11b が変わるので、
//   全サンプル共通（global）と サンプル個別（per_sample）の2層を持つ。
//   引き当ては per_sample が勝つ。
// ---------------------------------------------------------------------------
export interface ChannelLabels {
  /** $PnN -> ターゲット名。全サンプル共通（サーバの JSON キーも "global"）。 */
  global: Record<string, string>;
  /** sample_id -> ($PnN -> ターゲット名)。global を上書きする。 */
  per_sample: Record<string, Record<string, string>>;
}

/** sample_id -> $PnN -> 引き当て済みのラベル。UI は使わない（表示形式は client 側）。 */
export interface ResolvedChannelLabel {
  name: string;
  target: string;
  display: string;
  source: string;
}

export type ChannelLabelsResponse = Partial<ChannelLabels> & {
  resolved?: Record<string, Record<string, ResolvedChannelLabel>>;
  channels?: string[];
};

/**
 * PUT /api/channels/labels。
 * ★既定は**部分更新**なので、消したチャネルはサーバに残ってしまう。
 *   クライアントは全量を持っているので `replace: true` で渡す。
 */
export type ChannelLabelsPutRequest = ChannelLabels & {
  replace?: boolean;
  /**
   * ★true = 「ユーザの編集ではなく、手元の状態をサーバへ押し上げただけ」。
   *   Undo 履歴に段を作らせない（起動時に localStorage の名前を同期する経路）。
   *   backend/api/session.py の PUT /api/channels/labels がこれを見る。
   */
  sync?: boolean;
};

export interface HealthResponse {
  ok: boolean;
  name: string;
  version: string;
  host: string;
  n_samples: number;
  n_gates: number;
  comp_key: string;
}

export interface MemoryReport {
  raw_bytes: number;
  comped_bytes: number;
  mask_bytes: number;
  n_samples: number;
}

// ---------------------------------------------------------------------------
// 履歴（Undo/Redo）: GET /api/history, POST /api/history/{undo,redo}
//
// ★サーバが持つのは「ドキュメント状態」だけ（ゲート / 補正行列 / ターゲット名）。
//   イベントデータ（EventStore の float 配列）は履歴に入らない。
// ★このエンドポイントはまだ生えていないことがある。client 側（store/history.ts）は
//   404/405 を「未実装」として扱い、レイアウトのクライアント履歴だけで動く。
// ★**全フィールドが optional**。サーバ実装の細部（キー名の揺れ・欠落）で
//   フロントが落ちないようにするため、読む側は必ずフォールバックを持つ。
// ---------------------------------------------------------------------------

/**
 * GET /api/history（backend/api/history.py の HistoryResponse ＋ info() の付随情報）。
 *
 * ★`past` は古い順（**末尾が次に undo される操作**）、`future` は
 *   **先頭が次に redo される操作**。`next_undo` / `next_redo` も来る。
 */
export interface HistoryStateResponse {
  can_undo?: boolean;
  can_redo?: boolean;
  /** 各段のラベル（古い→新しい）。 */
  past?: string[];
  /** 各段のラベル（次にやり直すものが先頭）。 */
  future?: string[];
  next_undo?: string | null;
  next_redo?: string | null;
  /** サーバ側履歴の深さ上限（core/history.py の MAX_HISTORY）。 */
  limit?: number;
  /** ★サーバ側履歴が実際に抱えているバイト数。画面に出す。 */
  approx_bytes?: number;
  approx_kb?: number;
  n_entries?: number;
  /** 履歴が対象にしている範囲（["gates","compensation","channel_targets"]）。 */
  scope?: string[];
  /** ★設計上の約束。イベントデータは履歴に入らない。 */
  holds_event_data?: boolean;
  /** 段ごとの明細（形はサーバ実装依存。フロントは使わない）。 */
  entries?: unknown;
  memory?: MemoryReport;
}

/**
 * POST /api/history/undo | redo。
 *
 * ★戻すものが無いときは **400 `NOTHING_TO_UNDO` / `NOTHING_TO_REDO`**
 *   （成功応答の ok:false ではない）。store/history.ts はこれをエラー扱いせず、
 *   クライアント側のログだけを揃える。
 * ★`state` に適用後のドキュメント状態が入るが、フロントは取り回しを単純に
 *   するため GET /api/gates ・ /api/comp ・ /api/channels/labels で取り直す。
 */
export interface HistoryActionResponse extends HistoryStateResponse {
  ok?: boolean;
  /** "undo" | "redo"。 */
  direction?: string;
  /** 適用した段のラベル（「ゲート追加: P2」）。 */
  label?: string | null;
  /** 適用後のドキュメント状態（gates / comp_key / compensation / channel_labels）。 */
  state?: unknown;
  /** 戻した結果のゲート件数（sample_id -> gate_id -> counts）。 */
  counts?: Record<string, Record<string, GateCounts>> | null;
  /**
   * 件数をどう作り直したか。
   * - `"changed"` … 中身が変わったゲートだけ数え直した（`counts` が使える）
   * - `"deferred"` … 補正が変わってマスクを全部捨てた。`counts` は空なので
   *   **手元の件数は捨てる**こと（/api/stats・/api/plot が数え直す）
   * - `"none"` … 件数に影響しない変更（ターゲット名など）
   */
  recount?: "changed" | "deferred" | "none" | string;
  /** 補正行列が変わったか（変わったら analysis space が変わる = 件数が変わる）。 */
  comp_changed?: boolean;
  /** 中身が変わったゲートの id（再描画をここに絞れる）。 */
  changed_gates?: string[];
  restored?: unknown;
  warnings?: unknown[];
  /**
   * 取り直す範囲のヒント（"gates" / "comp" / "labels"）。
   * 今のサーバは返さない = 3つとも取り直す。
   */
  changed?: string[] | null;
}

// ---------------------------------------------------------------------------
// §5.2 描画
// ---------------------------------------------------------------------------
export interface AxisRequest {
  channel: string;
  display: DisplaySpec;
  /** 軸の範囲。null なら自動（サーバが実データから決めて返す）。 */
  range: [number, number] | null;
  /**
   * ★`range` がどちらの空間の値か。サーバ既定は "analysis"。
   * フロントのズームは display space の区間なので **必ず "display" を送る**。
   */
  range_space?: "analysis" | "display";
}

export interface Tick {
  value: number; // analysis space のチャネル値
  pos: number; // display space の座標
  label: string;
}

export interface GridRequest {
  sample_id: string;
  x: AxisRequest;
  y: AxisRequest;
  gate_id: string | null;
  /** "auto" ならサーバがイベント数から決める（§4.6 suggest_bins）。 */
  bins?: number | "auto";
  sigma?: number;
  comp_key?: string | null;
  show_outliers?: boolean;
  max_outlier_points?: number | null;
}

export interface GridResponse {
  bins: number;
  x_range: [number, number]; // ★display space
  y_range: [number, number];
  n_events: number;
  n_in_range?: number;
  /** base64(zlib(uint16 LE, row-major, bins*bins)) 生カウント */
  grid: string;
  grid_max: number;
  /** base64(zlib(uint16 LE)) 密度ランク 0..65535 */
  rank: string;
  outliers: [number, number][]; // [row, col]
  ticks?: { x: Tick[]; y: Tick[] };
}

export interface HistogramRequest {
  sample_id: string;
  channel: string;
  display: DisplaySpec;
  range?: [number, number] | null;
  range_space?: "analysis" | "display";
  gate_id: string | null;
  bins?: number;
  comp_key?: string | null;
}

export interface HistogramResponse {
  bins: number;
  range: [number, number];
  counts: number[];
  ticks?: Tick[];
  /** counts.sum()。レンジ外もビン端にクリップされるので **全イベント数**。 */
  n_events?: number;
  /**
   * display space のレンジに**本当に入っていた**件数（クリップ前）。
   * ★`n_events - n_in_range` が軸外の件数（store/display.ts の measureOffscale）。
   */
  n_in_range?: number;
  range_data?: [number, number];
}

/** GET /api/qc — QCPanel（後続担当）が使う。 */
export interface QCRequest {
  sample_ids?: string[] | null;
  controls?: CompControlSpec[] | null;
  unstained_sample_id?: string | null;
  comp_key?: string | null;
  saturation_threshold_pct?: number;
  brightness_min?: number;
}

export interface QCResponse {
  ok: boolean;
  n_warnings: number;
  warnings: QCIssue[];
  samples: Record<string, unknown>[];
  compensation?: Record<string, unknown> | null;
  controls?: Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// §5.3 ゲート（§6 の gates[] と同じ形）
// ---------------------------------------------------------------------------
export type GateType =
  | "rect"
  | "polygon"
  | "ellipse"
  | "range"
  | "quadrant"
  | "boolean";

export interface Gate {
  id: string;
  parent: string | null;
  name: string;
  type: GateType;
  channels: string[];
  /** ★analysis space。表示変換を変えても動かない（§3.1）。 */
  vertices?: number[][];
  xmin?: number;
  xmax?: number;
  ymin?: number;
  ymax?: number;
  cx?: number;
  cy?: number;
  rx?: number;
  ry?: number;
  angle_rad?: number;
  lo?: number;
  hi?: number;
  xsplit?: number;
  ysplit?: number;
  quadrant?: "Q1" | "Q2" | "Q3" | "Q4";
  op?: "and" | "or" | "not";
  operands?: string[];
  space?: Space;
  /** 引いた時点の comp_key。現在と違えば UI で警告（§3.1）。 */
  comp_key?: string | null;
  applies_to?: "all" | string[];
  color?: string;
  imported_from?: string | null;
}

export interface GateCounts {
  n: number;
  pct_parent: number;
  pct_total: number;
}

export interface GateMutationResponse {
  gate_id: string;
  /** sample_id -> counts */
  counts: Record<string, GateCounts>;
  /** ★木全体の件数。サーバは返しているので、これで再取得を1往復省ける。 */
  tree_counts?: Record<string, Record<string, GateCounts>>;
  warnings?: QCIssue[];
}

/**
 * PUT /api/gates/batch — 複数ゲートを **1操作として** 差し替えた結果。
 * ★四分割ゲート用。1枚ずつ PUT すると履歴が4段積まれ（undo は5段しかない）、
 *   undo を1回押すと1枚だけ戻って十字と集計領域が食い違う。
 */
export interface GateBatchResponse {
  updated: string[];
  gates: Gate[];
  /** sample_id -> gate_id -> counts */
  counts: Record<string, Record<string, GateCounts>>;
  warnings?: QCIssue[];
}

export interface GateListResponse {
  gates: Gate[];
  /** 親→子の評価順（§4.5 resolve_tree）。 */
  order: string[];
}

export interface GateDeleteResponse {
  deleted: string[];
  counts?: Record<string, Record<string, GateCounts>>;
}

/** ★ゲート木はサーバが保持する。再計算は gate_id で指す（gates 配列は送らない）。 */
export interface GateRecomputeRequest {
  sample_ids?: string[] | null;
  gate_ids?: string[] | null;
  comp_key?: string | null;
}

export interface GateRecomputeResponse {
  /** sample_id -> gate_id -> counts */
  counts: Record<string, Record<string, GateCounts>>;
  comp_key: string;
  warnings?: QCIssue[];
}

// ---------------------------------------------------------------------------
// §5.4 統計
// ---------------------------------------------------------------------------
export interface PopulationStats {
  n: number;
  median: number | null;
  mean: number | null;
  rcv: number | null;
  gmfi: number | null;
  pct_negative: number;
  pct_saturated: number;
}

export interface StatsRow {
  sample_id: string;
  gate_id: string | null;
  name: string;
  parent: string | null;
  n: number;
  pct_parent: number;
  pct_total: number;
  channels: Record<string, PopulationStats>;
}

export interface StatsRequest {
  sample_ids?: string[] | null;
  gate_ids?: string[] | null;
  channels?: string[] | null;
  comp_key?: string | null;
  use_display_for_gmfi?: boolean;
  include_root?: boolean;
}

export interface StatsResponse {
  rows: StatsRow[];
  comp_key?: string;
  warnings?: QCIssue[];
}

// ---------------------------------------------------------------------------
// §5.5 補正
// ---------------------------------------------------------------------------
export type CompSource =
  | "file_spillover"
  | "measured"
  | "merged"
  | "manual"
  | "none";

/**
 * 行列の1エントリの**出所**。★論文で問われる情報なので必ず残す。
 * `default` = 実験者が決めたのではなく、行列を作ったときの既定（0）のまま。
 *   これを `manual` と混ぜると「手で決めたセル」が見分けられなくなる
 *   （無補正から作った 12×12 は非対角 131 個が全部 0 の既定値）。
 */
export type Provenance = "self" | "file" | "measured" | "manual" | "default";

export interface QCIssue {
  code: string;
  ch?: string | null;
  detail?: string;
}

export interface CompQC {
  ok: boolean;
  errors: QCIssue[];
  warnings: QCIssue[];
  cond_2?: number;
  det?: number;
  noise_gain_per_ch?: Record<string, number>;
  /** ★採否はこれで判定する（§8.2 C16）。cond で選んではいけない。 */
  residual_rms?: number;
  residual_max?: number;
}

export interface CompMatrixPayload {
  channels: string[];
  matrix: number[][];
  source?: CompSource;
  provenance?: Provenance[][];
  notes?: string;
}

export interface CompGetResponse extends CompMatrixPayload {
  comp_key: string;
  qc: CompQC;
  /** サンプルごとの $SPILLOVER（ファイルごとに違う。罠 C6）。 */
  file_spillover?: Record<string, SpilloverPayload>;
  compensation_state?: CompensationState;
}

export interface CompPutRequest {
  channels?: string[] | null;
  /** null で無補正（comp_key='raw'）。 */
  matrix?: number[][] | null;
  source: CompSource;
  notes?: string;
  provenance?: Provenance[][] | null;
  /** そのサンプルの $SPILLOVER をそのまま採る（罠 C6: ファイルごとに違う）。 */
  from_sample_id?: string | null;
  qc?: Partial<CompQC> | null;
  /**
   * 「サーバはいまこの comp_key のはず」という前提。食い違うと 409。
   * ★行列は **全体差し替え** なので、古い行列を土台に1マスだけ変えた要求が
   *   後から届くと、その間に入った補正が黙って巻き戻る（補正ドラッグを
   *   続けて2回すると1回目が消えていた）。省略すると従来どおり無条件上書き。
   */
  expected_comp_key?: string | null;
}

export interface CompPutResponse {
  comp_key: string;
  qc: CompQC;
  invalidated_masks: number;
}

export interface CompValidateRequest {
  channels: string[];
  matrix: number[][];
}

export type CompValidateResponse = CompQC;

export interface CompControlSpec {
  sample_id: string;
  primary_channel: string;
}

export interface CompEstimateRequest {
  controls: CompControlSpec[];
  unstained_sample_id?: string | null;
  method?: "af_matched" | "classical";
  row_estimator?: "regress" | "median_shift";
  scatter_bins?: [number, number];
  scatter_channels?: [string, string];
  snr_min?: number;
  /** 未染色比がこれ未満の対照は行を採用しない（罠 C10。PE-Cy7 が 4.5）。 */
  brightness_min?: number;
  gate_cv_max?: number;
  merge_with?: "file_spillover" | "none";
  base_sample_id?: string | null;
  channels?: string[] | null;
  apply?: boolean;
  notes?: string;
}

export interface PerControlReport {
  sample_id: string;
  primary_channel: string;
  n_pos?: number;
  n_neg?: number;
  threshold?: number;
  row?: Record<string, number>;
  snr?: Record<string, number>;
  gate_stability?: Record<string, Record<string, number>>;
  accepted?: Record<string, boolean>;
  /** < 10 なら usable=false（罠 C10。CD8 PE-Cy7 が 4.5）。 */
  brightness_ratio?: number;
  usable?: boolean;
  reason?: string;
}

export interface CompEstimateResponse {
  channels: string[];
  matrix: number[][];
  provenance: Provenance[][];
  qc: CompQC;
  per_control: PerControlReport[];
  comp_key?: string | null;
}

export interface CompResidualsRequest {
  comp_key?: string | null;
  controls: CompControlSpec[];
  channels?: string[] | null;
  chan_pairs?: [string, string][] | null;
  include_raw_reference?: boolean;
}

export interface ResidualEntry {
  from: string;
  to: string;
  slope_raw: number;
  slope_comp: number;
}

export interface CompResidualsResponse {
  entries: ResidualEntry[];
  rms_raw: number | null;
  max_raw: number | null;
  rms_comp: number | null;
  max_comp: number | null;
  n?: number;
}

/** ★ドラッグ補正（プロット上で直接シアーする）のプレビュー元データ。 */
export interface CompDragSourceRequest {
  sample_id: string;
  x_channel: string;
  y_channel: string;
  gate_id?: string | null;
  comp_key?: string | null;
  max_events?: number;
}

export interface CompDragSourceResponse {
  comp_key: string;
  /** 行列のチャネル順（comp_key='raw' のときは「これから作る単位行列」の順）。 */
  channels: string[];
  matrix: number[][];
  x_channel: string;
  y_channel: string;
  /** channels の中での位置（= 行列の行 / 列）。 */
  x_index: number;
  y_index: number;
  /** 現在の S[x行, y列]。**縦ドラッグ**（右下側）はここを起点に動かす。 */
  s_xy: number;
  /** inv(S)[y,y] / inv(S)[y,x]（Sherman–Morrison のシアー係数）。 */
  sinv_yy: number;
  sinv_yx: number;
  /**
   * 現在の S[y行, x列]。**横ドラッグ**（左上側）はここを起点に動かす。
   * ★X と Y を入れ替えただけで同じ式が使える（render/compPreview.ts の shearSwapped）。
   */
  s_yx: number;
  /** inv(S)[x,x] / inv(S)[x,y]（逆方向のシアー係数）。 */
  sinv_xx: number;
  sinv_xy: number;
  n_total: number;
  n: number;
  subsampled: boolean;
  /** base64(zlib(float32 LE))。analysis space（現 comp_key）の値。 */
  x: string;
  y: string;
  warnings?: QCIssue[];
}

// ---------------------------------------------------------------------------
// §5.6 変換 / 取込 / 保存 / 書き出し
// ---------------------------------------------------------------------------
export interface TransformSuggestRequest {
  sample_id: string;
  channels?: string[] | null;
  comp_key?: string | null;
  /** true ならサーバ側の表示設定にも反映する。 */
  apply?: boolean;
  include_diagnostics?: boolean;
}

export type TransformSuggestResponse = Record<string, DisplaySuggestion>;

export interface BDImportRequest {
  path: string;
  import_gates?: boolean;
  import_spillover?: boolean;
  import_fcs?: boolean;
  apply_spillover?: boolean;
}

export interface BDImportResponse {
  worksheet: string;
  gates: Gate[];
  tubes: {
    tube_name: string;
    guid: string;
    matched_sample_id?: string | null;
  }[];
  spillover?: SpilloverPayload;
  warnings: string[];
}

// §6 ワークスペース JSON
export interface WorkspaceSample {
  id: string;
  path: string;
  sha256: string;
  data_md5: string;
  fcs_guid?: string | null;
  tube_name?: string | null;
  role: "sample" | "unstained" | "single_stain" | "fmo";
  primary_channel?: string | null;
  n_events: number;
  duplicate_of?: string | null;
  include_in_analysis: boolean;
}

export interface WorkspaceChannel {
  name: string;
  marker?: string | null;
  display: DisplaySpec;
  range?: [number, number] | null;
}

export interface WorkspaceCompensation {
  source: CompSource;
  channels: string[];
  matrix: number[][];
  orientation: string;
  provenance?: Provenance[][];
  controls?: Record<string, string>;
  unstained?: string | null;
  estimate_params?: Record<string, unknown>;
  qc?: Partial<CompQC>;
  notes?: string;
}

export interface PlotSpec {
  id: string;
  kind: "dot2d" | "density2d" | "contour2d" | "hist1d";
  sample_id: string;
  gate_id: string | null;
  x: string;
  y?: string | null;
  bins?: number;
  sigma?: number;
  colormap?: string;
  show_outliers?: boolean;
  rect?: [number, number, number, number];
}

/**
 * レイアウト1枚（＝ワークシートのタイル）。
 *
 * ★バックエンドの `LayoutTile`（api/models.py）と同じ形。`extra="allow"` なので
 *   ここに無いキーもサーバは落とさずワークスペース JSON に往復させる。
 *   ズーム区間は `x_range` / `y_range` という追加キーで載せている
 *   （`rect` は [x,y,w,h] の版面用で意味が違う）。
 */
export interface LayoutTileSpec {
  id?: string;
  /** "density" | "dot2d" | "contour2d" | "hist" （core/workspace.LAYOUT_TILE_KINDS）。 */
  kind?: string;
  sample_id?: string | null;
  /** 描く母集団。null = 全イベント。 */
  gate_id?: string | null;
  x?: string | null;
  y?: string | null;
  title?: string | null;
  overlay_gate_ids?: string[];
  bins?: number | null;
  sigma?: number | null;
  show_outliers?: boolean | null;
  rect?: number[] | null;
  x_range?: [number, number] | null;
  y_range?: [number, number] | null;
  [k: string]: unknown;
}

/**
 * ★旧形式（`plots` のみ）も新形式（`cols` + `tiles`）も読めるようにしてある。
 *   backend/core/workspace.py の `layout_tiles()` と同じ方針。
 */
export interface Layout {
  id: string;
  name: string;
  /**
   * ★保存時点で**画面に並んでいた列数**。もう一次情報ではない（列数 UI は無い）。
   *   読むときは `tile_w` を優先し、`cols` しか無い古い保存のときだけ
   *   そこからタイル幅を逆算する（store/layout.ts の layoutTileWidth）。
   */
  cols?: number;
  /** 共有タイル幅（px）。自動整列 ON の全タイル共通の大きさ。 */
  tile_w?: number;
  tiles?: LayoutTileSpec[];
  plots?: PlotSpec[];
  [k: string]: unknown;
}

export interface LayoutListResponse {
  layouts: Layout[];
  active_layout: string | null;
  saved?: string;
  deleted?: string;
}

export interface LayoutSaveRequest {
  layout: Layout;
  activate?: boolean;
}

/** GET /api/layout/suggest の1要素（tiles[]）。そのまま並べれば1ページになる。 */
export interface LayoutSuggestTile {
  id: string;
  kind: string;
  sample_id: string;
  /** ★描画する母集団（= POST /api/plot/grid の gate_id）。 */
  gate_id: string | null;
  x: string;
  y: string;
  title: string;
  /** この母集団の上に重ねる枠。 */
  overlay_gate_ids: string[];
  depth: number;
  population: string;
}


export interface WorkspaceDoc {
  version: number;
  created: string;
  modified: string;
  name: string;
  samples: WorkspaceSample[];
  channels: WorkspaceChannel[];
  compensation: WorkspaceCompensation | null;
  gates: Gate[];
  layouts: Layout[];
  ui?: Record<string, unknown>;
}

export interface WorkspaceSaveRequest {
  path: string;
  /** 省略時はサーバの現在状態から組み立てる。 */
  doc?: WorkspaceDoc | null;
  name?: string | null;
  /**
   * FCS のイベントデータをワークシートに**埋め込む**か（サーバ既定 true）。
   * true なら元の .fcs が無くても開ける。false は参照 + sha256 だけ。
   *
   * ★このキーは対応していないバックエンドに送ると 400 になる
   *   （models.Req が extra="forbid"）。送ってよいかは
   *   GET /api/workspace/estimate の有無で判定する
   *   （api/client.ts の workspace.supportsEmbed）。
   */
  embed_fcs?: boolean;
  /** "auto"（既定）で十分。bundle = FCS を同梱した形、json = 単一 JSON。 */
  format?: "auto" | "bundle" | "json";
}

/** POST /api/workspace/save の応答。 */
export interface WorkspaceSaveResponse {
  ok: boolean;
  path: string;
  lint?: string[];
  /** 実際に書けたファイルサイズ。 */
  bytes?: number;
  /** "bundle"（FCS 同梱の .facsws）か "json"（参照のみ）。 */
  format?: string;
  /** 保存リクエストの意図。 */
  embed_fcs?: boolean;
  /** ★実際に埋め込んだか（サーバの判断）。 */
  embedded?: boolean;
  /** 埋め込めたサンプル数。 */
  embedded_samples?: number;
  embedded_sample_ids?: string[];
  /** 埋め込めなかったサンプル（理由つき）。 */
  skipped?: Record<string, unknown>[];
  warnings?: string[];
}

/**
 * GET|POST /api/workspace/estimate — 保存前の見積り。
 *
 * ★読む側（SaveDialog）は {@link import("../store/workspaceSave.ts").pickEstimate}
 *   で拾う。キー名がサーバ実装で揺れても数字が消えないようにするため。
 */
export interface WorkspaceEstimateResponse {
  /** 埋め込みありのバイト数。 */
  embedded_bytes?: number;
  /** 埋め込みなし（参照のみ）のバイト数。 */
  referenced_bytes?: number;
  /** JSON 本体だけのバイト数。 */
  json_bytes?: number;
  /** 埋め込む FCS の合計バイト数。 */
  fcs_bytes?: number;
  n_samples?: number;
  /** 実際に埋め込めるサンプル数（元ファイルが在るもの）。 */
  n_embeddable?: number;
  samples?: Record<string, unknown>[];
  /** 元ファイルが見つからないサンプル。 */
  missing?: Record<string, unknown>[];
  warnings?: string[];
  [k: string]: unknown;
}

export interface WorkspaceLoadRequest {
  path: string;
  apply?: boolean;
  open_missing?: boolean;
}

export interface WorkspaceLoadResponse {
  doc: WorkspaceDoc;
  resolve: {
    sample_id: string;
    /** ★元ファイルの状態。バンドルから復元できていても "missing" になる。 */
    status: "ok" | "missing" | "changed";
    path: string;
    /**
     * ★実際にイベントが載ったか。`.facsws` バンドルから復元した場合は
     * `status:"missing"` でも true になる（元ファイルはもう要らない）。
     * これを見ずに status だけで警告すると、埋め込み保存の意味が伝わらない。
     */
    loaded?: boolean;
    detail?: string;
  }[];
  lint?: string[];
  applied?: boolean;
  /** "bundle"（FCS 同梱）か "json"（参照のみ）。 */
  format?: string;
  /** バンドルの埋め込みデータを使ったか。 */
  embedded?: boolean;
  /** 元ファイルもバンドルも無くて開けなかったサンプル。 */
  missing?: Record<string, unknown>[];
  warnings?: string[];
}

export interface ExportCsvRequest {
  sample_id: string;
  gate_id: string | null;
  channels?: string[] | null;
  comp_key?: string | null;
  space: "analysis" | "display" | "raw";
  max_events?: number | null;
}

/** プロット領域の背景。`"auto"` は配色ごとの推奨背景（shared/colormaps.json の bg）。 */
export type PlotBackgroundRequest = "auto" | "light" | "dark";

/**
 * サーバ側で密度ラスタを焼くときの配色指定。
 *
 * ★これを送らないと、画面で viridis を選んでいてもサーバは既定の flowjo で
 *   焼く（＝画面と書き出しの色が食い違う）。密度ラスタをサーバで作る
 *   リクエストには必ず載せること。
 *   `background` は "auto" ではなく **画面で解決済みの値**を送る
 *   （ユーザが明示的に選んだ背景を尊重するため）。
 */
export interface ColormapRequestFields {
  /** shared/colormaps.json の id（GET /api/colormaps）。 */
  cmap?: string;
  /** LUT を逆順にする（14種 × 2 = 実質28通り）。 */
  reverse?: boolean;
  background?: PlotBackgroundRequest;
}

export interface ExportPngRequest extends ColormapRequestFields {
  sample_id: string;
  x: AxisRequest;
  y: AxisRequest;
  gate_id: string | null;
  bins?: number | "auto";
  sigma?: number;
  comp_key?: string | null;
  show_outliers?: boolean;
  width?: number;
  height?: number;
  dpi?: number;
  title?: string | null;
}

/**
 * POST /api/export/page のタイル1枚（GridRequest + 見出し）。
 *
 * 配色（{@link ColormapRequestFields}）は**タイルごと**に指定できる。省略すると
 * ページ既定（{@link ExportPageRequest} の `cmap` / `cmap_background`）を継ぐ。
 */
export interface ExportPageTileRequest extends ColormapRequestFields {
  sample_id: string;
  x: AxisRequest;
  y: AxisRequest;
  gate_id?: string | null;
  bins?: number | "auto";
  sigma?: number;
  comp_key?: string | null;
  show_outliers?: boolean;
  title?: string | null;
  subtitle?: string | null;
  x_label?: string | null;
  y_label?: string | null;
  /** 輪郭を描くゲート。null なら gate_id の子ゲートを自動で描く。 */
  gate_ids?: string[] | null;
  show_gates?: boolean;
  show_stats?: boolean;
  stats_lines?: string[] | null;
}

/** POST /api/export/page（1ページぶんの gating strategy 図）。 */
export interface ExportPageRequest {
  tiles: ExportPageTileRequest[];
  cols?: number;
  tile_width?: number;
  tile_height?: number;
  dpi_scale?: number;
  format?: "png" | "svg" | "pdf";
  title?: string | null;
  footer?: string | null;
  gap?: number;
  margin?: number;
  dpi?: number;
  show_arrows?: boolean;
  /** ★用紙（余白・見出し）の色。プロット領域の明暗ではない。 */
  background?: string;
  filename?: string | null;
  // ---- ページ既定の配色（タイル側が省略したときに使われる）----
  /** shared/colormaps.json の id。 */
  cmap?: string;
  reverse?: boolean;
  /**
   * ★プロット領域の明暗。用紙の `background` と名前が衝突するので
   *   サーバ側 (`ExportPageRequest`) では `cmap_background` という別名。
   */
  cmap_background?: PlotBackgroundRequest;
}

export interface ExportStatsRequest {
  sample_ids?: string[] | null;
  gate_ids?: string[] | null;
  channels?: string[] | null;
  comp_key?: string | null;
  include_root?: boolean;
}

export interface ExportFcsRequest {
  sample_id: string;
  gate_id: string | null;
  comp_key?: string | null;
  apply_comp: boolean;
  channels?: string[] | null;
}

/** GET /api/session/samples 由来の飽和レポート（§4.7 saturation_report）。 */
export type SaturationReport = Record<
  string,
  { pct_at_max: number; pct_negative: number; pnr: number }
>;

// ---------------------------------------------------------------------------
// /api/fs/*（場所のプルダウン。パスの手打ちを無くすための一覧）
// ---------------------------------------------------------------------------

/** 出発点1件。`available` が false なら USB などが外れている。 */
export interface FsRoot {
  label: string;
  path: string;
  /** recent | volume | home | desktop | documents */
  kind: string;
  available: boolean;
}

export interface FsRootsResponse {
  roots: FsRoot[];
}

/** 一覧の1行。`kind` は parent（..）| dir | file。 */
export interface FsEntry {
  name: string;
  path: string;
  kind: "parent" | "dir" | "file";
  size: number | null;
  mtime: number | null;
}

export interface FsListResponse {
  path: string;
  parent: string | null;
  entries: FsEntry[];
  truncated?: boolean;
}
