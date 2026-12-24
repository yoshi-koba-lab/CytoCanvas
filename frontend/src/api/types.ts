/**
 * リクエスト・レスポンス型。
 *
 * 命名はサーバ側 JSON のキーそのまま（snake_case）。フロントで camelCase に
 * 直すとワークスペース JSON をそのまま zustand に載せられなくなるので
 * 変換しない（store.ts の中身 = ワークスペース JSON という設計）。
 */

// ---------------------------------------------------------------------------
// 座標系。型の上で3つを区別する。
//   raw      : FCS デコード直後
//   analysis : 補正済み・表示変換前のリニアチャネル値（★ゲート頂点はここ）
//   display  : 表示変換後の [0,1] 前後
// ---------------------------------------------------------------------------
export type Space = "raw" | "analysis" | "display";

/** 表示変換 spec（build_transform / channels[].display）。 */
export type DisplaySpec =
  | { type: "linear"; T: number; A?: number }
  | { type: "log"; T: number; M: number }
  | { type: "asinh"; T: number; cofactor: number }
  | { type: "logicle"; T: number; W: number; M: number; A: number }
  | { type: "hyperlog"; T: number; W: number; M: number; A: number };

// ---------------------------------------------------------------------------
// セッション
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
  /** S8 / A8 が細胞の画像から計算した列（と WaveformPresent）。古いサーバには無い。 */
  is_image?: boolean;
  /** 前方散乱・側方散乱・蛍光・分離前の検出器・時間 … （backend/core/channels.py）。 */
  role?: "fsc" | "ssc" | "light" | "time" | "fluor" | "detector" | "image" | "derived" | "other";
  /** 面積・高さ・幅など。書かれていなければ ""。計算で作った列では、何の値か。 */
  feature?: "area" | "height" | "width" | "peak_time" | "umap" | "cluster" | "";
  /** 測定の名前（"FSC-A" と "FSC-H" はどちらも "FSC"）。 */
  base?: string;
  /** その検出器を代表する列か。 */
  main?: boolean;
  /** 目盛りの上限（リニア値）。 */
  top?: number;
  /** 既定の軸（このサンプルの値から決めたもの）。 */
  axis?: { type: "linear" | "log"; T: number; M?: number } | null;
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
  /** 装置の名前（$CYT）。 */
  cytometer?: string;
  path: string;
  sha256: string;
  data_md5: string;
  guid: string | null;
  tube_name: string | null;
  n_events: number;
  channels: ChannelMeta[];
  spillover: SpilloverPayload | null;
  /** 最初に出すプロットの2軸（列が2つ無ければ空）。 */
  plot_axes?: string[];
  /** 細胞を分けたプレートの [行, 列] の数（インデックスソートの記録があるとき）。 */
  plate?: [number, number] | null;
  /** 1つのファイルに複数の測定が入っているときの番号（0 始まり）と総数。 */
  dataset?: number;
  n_datasets?: number;
  warnings: string[];
  /** data_md5 が一致する既存 sample_id（Tube_001 / Tube_001_001 問題）。 */
  duplicate_of: string | null;
  /** 値そのものが補正済みか（量子化格子テスト。分からない機種は "unknown"）。 */
  compensation_state?: CompensationState | null;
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
  /** data_md5 が一致する二重エクスポートを最初から読み込まない。 */
  skip_duplicates?: boolean;
  /** 「最近使った場所」に積むか（1本ずつ開くときは scan が積むので false）。 */
  remember?: boolean;
}

/** サンプルのまとまり。補正を、共通のものと分けて持てる。 */
export interface SampleGroup {
  id: string;
  name: string;
  samples: string[];
  /** 自分だけの補正を持つ（偽なら共通の補正を使う）。 */
  own_comp: boolean;
  comp_key: string | null;
  /** 蛍光の列の組が違うので自動で分けたグループの、その組。 */
  panel: string[] | null;
}

/** どのサンプルに何が掛かっているか（書類を変える応答と、状態を返す応答に付く）。 */
export interface GroupsPayload {
  groups?: SampleGroup[];
  /** 要求に付ける鍵。グループごとの補正があるときは、割り当て全体を表す。 */
  comp_key?: string;
  common_key?: string;
  /** {sample_id: 実際に掛かっている行列の鍵。掛かっていなければ "raw"}。 */
  applied?: Record<string, string>;
}

export interface GroupSpec {
  /** 省くと新しいグループ。 */
  id?: string;
  name: string;
  samples: string[];
  own_comp: boolean;
}

export interface SessionOpenResponse extends GroupsPayload {
  samples: SampleMeta[];
  compensation_state?: CompensationState | null;
  opened?: string[];
  skipped?: { path: string; duplicate_of?: string }[];
  warnings?: string[];
}

export interface SamplesResponse extends GroupsPayload {
  samples: SampleMeta[];
  compensation_state?: CompensationState | null;
}

/** GET /api/session/state — 画面を開き直したときに要るもの全部。 */
export interface SessionStateResponse extends GroupsPayload {
  name: string;
  workspace_path: string | null;
  samples: string[];
  gates: Gate[];
  displays: Record<string, DisplaySpec>;
  /** 軸の固定範囲（display space）。 */
  ranges: Record<string, [number, number]>;
  layouts: Layout[];
  active_layout: string | null;
  /** 見た目の設定（store/persist.ts が書いたもの。古い文書には無いキーがある）。 */
  ui: Record<string, unknown>;
  compensation: WorkspaceCompensation | null;
  comp_key: string;
  memory: MemoryReport;
  status: SessionStatus;
}

/** GET /api/session/status — 数秒ごとに見る軽い状態。 */
export interface SessionStatus {
  /** サーバが起動し直すと変わる。 */
  boot_id: string;
  /** いまの自動保存のファイル（まだ1度も書いていなければ null）。 */
  session_id: string | null;
  n_samples: number;
  /** 最後に保存・読込してから中身が変わったか。 */
  unsaved: boolean;
  autosaved_at: number | null;
  autosave_error: string | null;
  pending: boolean;
  name: string;
  workspace_path: string | null;
  workspace_exists: boolean;
  /** 前回の保存で FCS を埋め込んだか（⌘S が同じ保存のしかたを続けるため）。 */
  workspace_embed: boolean | null;
  /** ほかの画面（別のタブ）が最後に中身を変えた番号。増えたら読み直す。 */
  foreign_rev: number;
}

/** PUT /api/session/client — 画面だけが持つ状態。渡した項目だけが変わる。 */
export interface ClientStateRequest {
  layout?: Layout;
  displays?: Record<string, DisplaySpec>;
  ranges?: Record<string, [number, number]>;
  /** キーごとに差し替える。null は削除。 */
  ui?: Record<string, unknown>;
  /** この時点を「保存済み」とする。 */
  baseline?: boolean;
}

/** 自動保存1本の見出し。 */
export interface AutosaveInfo {
  id: string;
  /** epoch 秒。 */
  saved_at: number;
  workspace_path: string | null;
  unsaved: boolean;
  name: string;
  n_samples: number;
  n_gates: number;
  n_tiles: number;
  compensated: boolean;
  folders: string[];
  samples: string[];
}

export interface RecentPlace {
  path: string;
  name: string;
  folder?: string;
  exists: boolean;
}

/** GET /api/session/start — 開始画面の材料。 */
export interface StartInfo {
  autosaves: AutosaveInfo[];
  worksheets: RecentPlace[];
  folders: RecentPlace[];
  /** 初めて保存するときに、最初に出す場所。 */
  save_dir?: string | null;
}

export interface RestoreResponse {
  ok: boolean;
  missing: Record<string, unknown>[];
  warnings: string[];
  opened: string[];
  status: SessionStatus;
}

/** POST /api/session/scan — 開くことになる FCS（まだ開かない）。 */
export interface ScanFile {
  path: string;
  name: string;
  size: number;
  /** クラウドにだけ在る（開くときにダウンロードされる）。 */
  online_only: boolean;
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
  /** 計算で作った列が増減したか（変わったら、サンプルの列の一覧が変わる）。 */
  derived_changed?: boolean;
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
// 描画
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

export interface GridRequest {
  sample_id: string;
  x: AxisRequest;
  y: AxisRequest;
  gate_id: string | null;
  bins?: number;
  sigma?: number;
  comp_key?: string | null;
  /** 密度の順位（色）も返すか。点と輪郭線は、件数だけあれば描ける。 */
  rank?: boolean;
  /** 色を、密度ではなくこのチャネルの値（マスごとの平均）にする。 */
  z?: AxisRequest;
  /** これらのサンプルの細胞を、1枚にまとめて描く。 */
  pool?: string[];
  /** 立体に描くための高さも返す。 */
  relief?: boolean;
  /** 細胞を1つずつ、このゲートの並びのどれに入るかで分けて返す（いくつかに入れば、後のもの）。 */
  kinds?: string[];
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
  rank: string | null;
  /** 軸の下・上にはみ出した割合（%）。 */
  x?: { off?: [number, number] };
  y?: { off?: [number, number] };
  /** 色にしたのがクラスタの番号のとき: クラスタごとの、細胞の数と場所（display）。 */
  clusters?: ClusterSpot[];
  /** 高さ（backend/core/relief.py。読むのは render/relief/field.ts）。 */
  relief?: { density: string; share: string };
  /** 同じマスの、同じ種類の細胞のまとまり。 */
  cells?: { at: string; kind: string; n: string };
}

export interface ClusterSpot {
  cluster: number;
  n: number;
  at: [number, number];
  /** 真ん中から、9割の細胞が収まる幅。 */
  reach: [number, number];
}

/** POST /api/plot/grids — 要求と同じ並び。失敗した1枚は `ok: false`。 */
export interface GridsResponse {
  results: (GridResponse | { ok: false; error?: { code?: string; message?: string } })[];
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
  pool?: string[];
  model?: FitRequest;
}

/** 細胞周期（cycle）か、分裂回数（cfse）の当てはめ。 */
export interface FitRequest {
  kind: "cycle" | "cfse";
  /** 基準の山（G1、分裂していない細胞）の位置（データの値）。 */
  at?: number;
  /** その位置を、このサンプルの同じ集団で決める。 */
  like?: string;
}

export type FitResult =
  | { kind: FitRequest["kind"]; problem: string }
  | {
      kind: FitRequest["kind"];
      problem?: undefined;
      at: number;
      /** 集団の細胞の数。 */
      n: number;
      values: Record<string, number | null>;
      /** `counts` は、図のマスごとの細胞の数（モデル）。 */
      parts: { id: string; n: number; counts: number[] }[];
    };

export interface FitStatsRequest {
  sample_ids: string[];
  gate_id: string | null;
  channel: string;
  model: FitRequest;
  comp_key?: string | null;
}

export interface FitStatsResponse {
  rows: { sample_id: string; values: Record<string, number | null> | null; problem: string | null }[];
}

export interface HistogramResponse {
  bins: number;
  range: [number, number];
  counts: number[];
  /** counts.sum()。レンジ外もビン端にクリップされるので **全イベント数**。 */
  n_events?: number;
  /**
   * display space のレンジに**本当に入っていた**件数（クリップ前）。
   * ★`n_events - n_in_range` が軸外の件数（store/display.ts の measureOffscale）。
   */
  n_in_range?: number;
  range_data?: [number, number];
  /** 軸の下・上にはみ出した割合（%）。 */
  off?: [number, number];
  /** 当てはめを頼んだときだけ。 */
  fit?: FitResult;
}

/** ウェルごとの細胞。ウェルの番号は 行 × 列の数 + 列（0 始まり）。 */
export type PlateRequest = Omit<HistogramRequest, "bins">;

/** 集団（行）ごとの、チャネル（列）の値の中央値。 */
export interface HeatRequest {
  sample_id: string;
  pool?: string[];
  gate_id: string | null;
  rows: string[];
  channels: AxisRequest[];
  comp_key: string | null;
}

export interface HeatResponse {
  /** 図の集団の、細胞の数。 */
  n: number;
  /** `values` は display。 */
  rows: { gate_id: string; n: number; values: (number | null)[] }[];
  ranges: [number, number][];
}

export interface PlateResponse {
  rows: number;
  cols: number;
  /** ウェルごとの、集団に入る細胞の数。 */
  counts: number[];
  /** ウェルごとの、分けた細胞の数。 */
  sorted: number[];
  /** チャネルの値の中央値（display）。 */
  values: (number | null)[];
  /** ウェルの順に並べた細胞の番号。`counts` 個ずつに分かれる。 */
  events: number[];
  range: [number, number];
  off?: [number, number];
}

// ---------------------------------------------------------------------------
// ゲート（の gates[] と同じ形）
// ---------------------------------------------------------------------------
export type GateType =
  | "rect"
  | "polygon"
  | "ellipse"
  | "range"
  | "quadrant"
  | "boolean"
  | "events";

/** プロットの上で指したところに合う形（座標は display space）。 */
export interface AutoGateRequest {
  sample_id: string;
  gate_id: string | null;
  x: AxisRequest;
  y: AxisRequest | null;
  at: number[];
  pool: string[] | null;
  comp_key: string | null;
}

export type AutoGateResponse =
  | { kind: "none" }
  | { kind: "polygon" | "singlets"; points: [number, number][] }
  | { kind: "range"; ends: [number, number] }
  /**
   * 取り込みが安定していた時間。`range` は全部のサンプルを覆う範囲、`shapes` は乱れのあった
   * サンプルだけの形。`unsure` は、決められなかったサンプル。
   */
  | {
      kind: "steady"; channel: string; range: [number, number];
      shapes: Record<string, Partial<Gate>>; unsure: string[];
    };

/** ゲートの、チャネル1本目（x）・2本目（y）の、小さい側・大きい側。 */
export type GateSide = "x-" | "x+" | "y-" | "y+";

export interface Gate {
  id: string;
  parent: string | null;
  name: string;
  type: GateType;
  channels: string[];
  /** ★analysis space。表示変換を変えても動かない。 */
  vertices?: number[][];
  /**
   * 多角形の、ユーザが打った角の添字。間の頂点は、画面で直線に見えるように足した点。
   * 無ければ（旧い保存・取り込み）、全部の頂点が角。
   */
  corners?: number[];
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
  /** 枠の端まで引いた側。その外の細胞も含む（range / rect / polygon）。 */
  open?: GateSide[];
  /** 区間の途中で、除くところ（取り込みが乱れた時間など）。 */
  holes?: [number, number][];
  xsplit?: number;
  ysplit?: number;
  /** Q1 = 左上、Q2 = 右上、Q3 = 左下、Q4 = 右下。 */
  quadrant?: "Q1" | "Q2" | "Q3" | "Q4";
  /** 同じ十字の4枚に付ける印。 */
  quadrant_group?: string;
  op?: "and" | "or" | "not";
  operands?: string[];
  /** 1個ずつ選んだ細胞の番号（type "events"。1つのサンプルのもの）。 */
  events?: number[];
  space?: Space;
  /** 引いた時点の comp_key。現在と違えば UI で警告。 */
  comp_key?: string | null;
  applies_to?: "all" | string[];
  /** このグループにだけ使うとき、その id。 */
  only_group?: string | null;
  /** {"group:<id>" | "<sample_id>": 形}。そのグループ・サンプルでだけ使う形。 */
  variants?: Record<string, Partial<Gate>> | null;
  color?: string;
  imported_from?: string | null;
}

export interface GateCounts {
  n: number;
  pct_parent: number;
  pct_total: number;
}

/** これから作るゲート。id はサーバが付ける。 */
export type NewGate = Omit<Gate, "id"> & { id?: string };

/** PUT /api/gates/batch — 作成・変更・削除を、1つの操作として行う。 */
export interface GateBatchRequest {
  create?: NewGate[];
  /** 変更するゲート（全体を差し替える）。 */
  gates?: Gate[];
  /** 消すゲートの id。子孫と、それを使う演算ゲートも消える。 */
  remove?: string[];
  comp_key?: string | null;
  /** 件数を返すサンプル。省略すると全部。 */
  sample_ids?: string[] | null;
  /** 「戻す」に出す名前。 */
  label?: string;
}

export interface GateBatchResponse {
  created: string[];
  updated: string[];
  deleted: string[];
  /** 作った・変えたゲート（サーバが整えた形）。 */
  gates: Gate[];
  /** sample_id -> gate_id -> counts */
  counts: Record<string, Record<string, GateCounts>>;
  warnings?: QCIssue[];
}

export interface GateListResponse {
  gates: Gate[];
  /** 親→子の評価順（resolve_tree）。 */
  order: string[];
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
// 統計
// ---------------------------------------------------------------------------
export interface PopulationStats {
  n: number;
  median: number | null;
  mean: number | null;
  sd: number | null;
  cv: number | null;
  rcv: number | null;
  rcv_mad: number | null;
  rsd: number | null;
  gmfi: number | null;
  pct_negative: number | null;
  pct_saturated: number | null;
}

export interface StatsRow {
  sample_id: string;
  gate_id: string | null;
  name: string;
  parent: string | null;
  /** そのサンプルに当てられないゲートなら null。 */
  n: number | null;
  pct_parent: number | null;
  pct_total: number | null;
  channels: Record<string, PopulationStats>;
}

export interface StatsRequest {
  sample_ids?: string[] | null;
  gate_ids?: string[] | null;
  channels?: string[] | null;
  comp_key?: string | null;
  include_root?: boolean;
}

export interface StatsResponse {
  rows: StatsRow[];
  comp_key?: string;
  warnings?: QCIssue[];
}

// ---------------------------------------------------------------------------
// 補正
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
  /** ★採否はこれで判定する。cond で選んではいけない。 */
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

export interface CompGetResponse extends CompMatrixPayload, GroupsPayload {
  comp_key: string;
  /** 対照としての役割 {sample_id: 検出器の名前 | "unstained" | ""}。 */
  roles?: Record<string, string>;
  qc: CompQC;
  /** サンプルごとの $SPILLOVER（ファイルごとに違う）。 */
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
  /** そのサンプルの $SPILLOVER をそのまま採る（ファイルごとに違う）。 */
  from_sample_id?: string | null;
  qc?: Partial<CompQC> | null;
  /**
   * 「サーバはいまこの comp_key のはず」という前提。食い違うと 409。
   * ★行列は **全体差し替え** なので、古い行列を土台に1マスだけ変えた要求が
   *   後から届くと、その間に入った補正が黙って巻き戻る（補正ドラッグを
   *   続けて2回すると1回目が消えていた）。省略すると従来どおり無条件上書き。
   */
  expected_comp_key?: string | null;
  /** 差し替える補正。グループの id、省略なら共通の補正。 */
  group?: string | null;
  roles?: Record<string, string> | null;
}

export interface CompPutResponse extends GroupsPayload {
  comp_key: string;
  /** 履歴に積まれた操作の名前。 */
  label?: string;
  qc: CompQC | null;
  invalidated_masks: number;
  /** 列がそろわないので掛からなかったサンプル。 */
  not_applied?: string[];
}

/** 適用せずに試すための鍵（受け入れられない行列なら null）。 */
export interface CompPreviewResponse {
  comp_key: string | null;
  qc: CompQC;
}

export interface CompValidateRequest {
  channels: string[];
  matrix: number[][];
}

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
  snr_min?: number | null;
  /** 未染色比がこれ未満の対照は行を採用しない（PE-Cy7 が 4.5）。 */
  brightness_min?: number;
  gate_cv_max?: number;
  merge_with?: "file_spillover" | "none";
  base_sample_id?: string | null;
  channels?: string[] | null;
  group?: string | null;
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
  /** < 10 なら usable=false（CD8 PE-Cy7 が 4.5）。 */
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
  /** 測れた値だけ（土台を重ねる前）。 */
  measured?: number[][];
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
  /** この行列を使う範囲（グループの id。null = 共通の補正）。 */
  group?: string | null;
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
// 変換 / 取込 / 保存 / 書き出し
// ---------------------------------------------------------------------------
/** 値の分布から軸を決める（POST /api/transform/fit）。sample_ids を省くと全サンプル。 */
export interface TransformFitRequest {
  channels: string[];
  sample_ids?: string[] | null;
  /** この集団が収まる軸にする（省くと全イベント）。 */
  gate_id?: string | null;
  comp_key?: string | null;
  /** この種類の変換で返す。0 付近の幅は、負の値の広がりから決まる。 */
  type?: "logicle" | "asinh";
  T?: number;
  M?: number;
}

/** POST /api/transform/offaxis — いまの軸の外に出るイベントを、列ごとに数える。 */
export interface OffAxisRequest {
  sample_id: string;
  displays: Record<string, DisplaySpec>;
  gate_id?: string | null;
  comp_key?: string | null;
}

export interface OffAxisResponse {
  /** 数えたイベントの全数。 */
  n: number;
  /** {列: [軸の下, 軸の上]}。 */
  off: Record<string, [number, number]>;
}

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

// ワークスペース JSON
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
  /** "density" | "dot2d" | "contour2d" | "hist" （core/wscheck.py の LAYOUT_TILE_KINDS）。 */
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
   *   そこからタイル幅を逆算する（layout/tiles.ts の layoutTileWidth）。
   */
  cols?: number;
  /** 共有タイル幅（px）。自動整列 ON の全タイル共通の大きさ。 */
  tile_w?: number;
  tiles?: LayoutTileSpec[];
  plots?: PlotSpec[];
  [k: string]: unknown;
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

/**
 * POST /api/export/pdf。座標は CSS px（1 px = 0.75 pt）で、左上が原点。
 * `ops` の並びは backend/core/pdf.py の冒頭（作るのは layout/painter.ts）。
 */
export interface PdfScene {
  title: string;
  pages: { width: number; height: number; ops: unknown[][] }[];
  /** PNG の data URL。`ops` の "image" が番号で指す。 */
  images: string[];
}

export interface ExportFcsRequest {
  sample_id: string;
  gate_id: string | null;
  comp_key?: string | null;
  apply_comp: boolean;
  channels?: string[] | null;
}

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
  /** 中身がまだクラウドにだけ在る（開くと取り寄せが起きる）。 */
  online_only?: boolean;
}

export interface FsListResponse {
  path: string;
  parent: string | null;
  entries: FsEntry[];
  truncated?: boolean;
}

// ---------------------------------------------------------------------------
// 細胞画像（BD FACSDiscover S8 / A8 の CellView。/api/images）
// ---------------------------------------------------------------------------
/** 画像の出所: 抽出 TIFF のフォルダ / その zip / FACSChorus の波形ファイル（近似の復号）。 */
export type ImageSourceKind = "tiff-folder" | "tiff-zip" | "cvw";

export interface ImageNaming {
  prefix: string;
  digits: number;
  suffix: string;
  layout: "subfolders" | "flat";
  /** ファイル名の番号 − FCS のイベント番号（0 始まり）。 */
  offset: number;
}

export interface ImageChannel {
  /** 2 = LightLoss, 3 = FSC, 4 = SSC, 5〜7 = 蛍光（CVW の slot と同じ番号）。 */
  slot: number;
  name: string;
}

/** 1チャネルの見せ方。black / white は「全幅」（scale）に対する割合。 */
export interface ImageChannelDisplay {
  slot: number;
  name: string;
  enabled: boolean;
  /** `#rrggbb` */
  color: string;
  black: number;
  white: number;
  gamma: number;
  /** 1 以下は無し。2 以上は半径 smoothing−1 の箱型平滑化。 */
  smoothing: number;
}

export interface ImageCandidate {
  kind: ImageSourceKind;
  path: string;
  chosen?: boolean;
  error?: string;
}

export interface ImagesStatus {
  sample_id: string;
  available: boolean;
  n_events: number;
  manual: boolean;
  candidates: ImageCandidate[];
  error: string | null;
  has_waveform_present: boolean;
  kind?: ImageSourceKind;
  path?: string;
  /** CVW の直読み（BD の抽出画像とは一致しない）。 */
  approximate?: boolean;
  n_images?: number;
  channels?: ImageChannel[];
  naming?: ImageNaming | null;
  transpose?: boolean;
  problems?: string[];
  display?: ImageChannelDisplay[];
  /** "fcs" = FCS の BD_IMAGEWALL_SETTINGS から / "default" = 既定の色。 */
  display_source?: "fcs" | "default";
  mask?: { slot: number; fraction: number } | null;
  light_loss_slots?: number[];
  /** slot（文字列）→ 全幅。 */
  scale?: Record<string, number>;
  rows?: number;
  cols?: number;
  /** 列の幅 / 行の高さ。 */
  aspect?: number;
  waveform_present?: {
    column: string;
    n_flagged: number;
    n_images: number;
    n_both: number;
    only_flag: number;
    only_image: number;
  } | null;
  n_entries?: number;
  hop?: number;
}

export interface ImagesAttachRequest {
  path: string;
  naming?: ImageNaming | null;
  transpose?: boolean;
}

export interface ImagesEventsRequest {
  sample_id: string;
  gate_id?: string | null;
  comp_key?: string | null;
  /** "event" / "random" / チャネル名（$PnN）。 */
  sort_by?: string;
  descending?: boolean;
  seed?: number;
  offset?: number;
  limit?: number;
  value_channels?: string[];
}

export interface ImagesEventsResponse {
  sample_id: string;
  total: number;
  offset: number;
  limit: number;
  events: number[];
  values: Record<string, (number | null)[]>;
}

/** 1細胞の画素。平面ごとに [lo, hi] を 0..65535 に詰めて、まとめて base64(zlib)。 */
export interface CellImagePayload {
  event: number;
  rows: number;
  cols: number;
  aspect: number;
  slots: number[];
  lo: number[];
  hi: number[];
  data: string;
}

export interface ImagesPixelsRequest {
  sample_id: string;
  events: number[];
  slots?: number[] | null;
  comp_key?: string | null;
  value_channels?: string[];
}

export interface ImagesPixelsResponse {
  sample_id: string;
  images: CellImagePayload[];
  missing: { event: number; reason: string }[];
  approximate: boolean;
  values_events: number[];
  values: Record<string, (number | null)[]>;
}

export interface ImagesNearestRequest {
  sample_id: string;
  gate_id?: string | null;
  comp_key?: string | null;
  x: AxisRequest;
  y: AxisRequest;
  /** display space の点。 */
  point: [number, number];
  /** display space の 1 単位あたりの画素数（距離を画素で測る）。 */
  px_per_unit: [number, number];
  radius_px?: number;
}

export interface ImagesNearestResponse {
  event: number | null;
  distance_px: number | null;
  x?: number;
  y?: number;
}

export interface ImagesLocateRequest {
  sample_id: string;
  comp_key?: string | null;
  x: AxisRequest;
  y?: AxisRequest | null;
  events: number[];
}

export interface ImagesLocateResponse {
  sample_id: string;
  points: { event: number; x: number | null; y: number | null }[];
}

// ---------------------------------------------------------------------------
// UMAP・FlowSOM
// ---------------------------------------------------------------------------
export interface AnalysisRequest {
  sample_ids: string[];
  gate_id: string | null;
  channels: string[];
  /** 1サンプルから使う細胞の数（これより少なければ全部）。 */
  per_sample: number;
  umap: boolean;
  /** FlowSOM のクラスタの数。null = 自動、0 = 分けない。 */
  clusters: number | null;
  comp_key: string | null;
}

/** 計算で作った列の組。細胞ごとの値は送られてこない。 */
export interface AnalysisRecord {
  id: string;
  created: string;
  samples: string[];
  channels: { name: string; kind: "umap" | "cluster"; top: number }[];
  params: {
    gate: string | null;
    channels: string[];
    per_sample: number;
    cells: number;
    umap?: { neighbors: number; min_dist: number };
    flowsom?: { grid: number; clusters: number; auto: boolean };
  };
}

export interface AnalysisJob {
  id: string;
  state: "running" | "done" | "failed";
  progress: number;
  error: string | null;
}

export interface AnalysisApplied {
  record: AnalysisRecord;
  /** できた集団（UMAP に載せた細胞、クラスタの全体）。 */
  gates: { umap?: string; cluster?: string };
  counts: Record<string, Record<string, GateCounts>>;
}
