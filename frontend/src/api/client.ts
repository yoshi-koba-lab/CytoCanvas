/**
 * §5 の全エンドポイントに対応する型付き fetch ラッパ。
 *
 * 方針:
 *  - バックエンドが落ちていても **例外で画面を壊さない**。全ての失敗は
 *    `APIError` に正規化して呼び出し側（zustand ストア）が state に積む。
 *  - localhost 専用なので認証ヘッダも CSRF も無い（§5）。
 *  - 既定の baseURL は空文字＝同一オリジンの `/api`。vite dev では
 *    vite.config.ts のプロキシが 127.0.0.1:8777 に転送する。
 *    `VITE_API_BASE` で上書きできる（別ポートのバックエンドに直接繋ぐ場合）。
 */
import type {
  BDImportRequest,
  BDImportResponse,
  CompDragSourceRequest,
  CompDragSourceResponse,
  CompEstimateRequest,
  CompEstimateResponse,
  CompGetResponse,
  CompPutRequest,
  CompPutResponse,
  CompResidualsRequest,
  CompResidualsResponse,
  CompValidateRequest,
  CompValidateResponse,
  ChannelLabelsPutRequest,
  ChannelLabelsResponse,
  DisplaySpec,
  ExportCsvRequest,
  ExportFcsRequest,
  ExportPageRequest,
  ExportPngRequest,
  ExportStatsRequest,
  FsListResponse,
  FsRootsResponse,
  Gate,
  GateDeleteResponse,
  GateListResponse,
  GateBatchResponse,
  GateMutationResponse,
  GateRecomputeRequest,
  GateRecomputeResponse,
  HealthResponse,
  HistoryActionResponse,
  HistoryStateResponse,
  LayoutListResponse,
  LayoutSaveRequest,
  QCRequest,
  QCResponse,
  SaturationReport,
  SessionStateResponse,
  GridRequest,
  GridResponse,
  HistogramRequest,
  HistogramResponse,
  MemoryReport,
  SamplesResponse,
  SessionOpenRequest,
  SessionOpenResponse,
  StatsRequest,
  StatsResponse,
  TransformSuggestRequest,
  TransformSuggestResponse,
  WorkspaceDoc,
  WorkspaceEstimateResponse,
  WorkspaceLoadRequest,
  WorkspaceLoadResponse,
  WorkspaceSaveRequest,
  WorkspaceSaveResponse,
} from "./types.ts";

export type APIErrorKind =
  | "network" // バックエンド未起動・接続断
  | "timeout"
  | "http" // 4xx/5xx
  | "parse" // JSON でない応答
  | "aborted";

export class APIError extends Error {
  readonly kind: APIErrorKind;
  readonly status: number | null;
  readonly path: string;
  readonly detail: string | null;

  constructor(
    kind: APIErrorKind,
    path: string,
    message: string,
    status: number | null = null,
    detail: string | null = null,
  ) {
    super(message);
    this.name = "APIError";
    this.kind = kind;
    this.path = path;
    this.status = status;
    this.detail = detail;
  }

  /**
   * バックエンドが落ちている（or 到達できない）ことを示すか。
   * ★vite dev のプロキシは接続失敗を **502** に変換するので、502/503/504 も
   *   「未接続」として扱わないと、落ちているのに「接続中」と表示してしまう。
   */
  get isBackendDown(): boolean {
    if (this.kind === "network" || this.kind === "timeout") return true;
    return this.kind === "http" && (this.status === 502 || this.status === 503 || this.status === 504);
  }

  /** 画面にそのまま出せる日本語1行。 */
  get userMessage(): string {
    if (this.kind === "http" && this.isBackendDown) {
      return `バックエンドに接続できません（HTTP ${this.status}）。uvicorn を起動してください: ${this.detail ?? ""}`;
    }
    switch (this.kind) {
      case "network":
        return `バックエンドに接続できません（${API_BASE || "同一オリジン"}${this.path}）。uvicorn を起動してください。`;
      case "timeout":
        return `応答がありません（タイムアウト）: ${this.path}`;
      case "http":
        return `サーバエラー ${this.status}: ${this.detail ?? this.message}`;
      case "parse":
        return `応答を解釈できません: ${this.path}`;
      case "aborted":
        return `中断しました: ${this.path}`;
    }
  }
}

const envBase =
  typeof import.meta !== "undefined" && import.meta.env
    ? (import.meta.env.VITE_API_BASE as string | undefined)
    : undefined;

export const API_BASE = (envBase ?? "").replace(/\/$/, "");

export const DEFAULT_TIMEOUT_MS = 120_000; // 10^7 イベントの補正で ~1s、余裕を取る

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function joinUrl(path: string): string {
  return `${API_BASE}${path}`;
}

async function readDetail(res: Response): Promise<string | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    try {
      // API 層のエラー形は {"error": {"code","message",...}}（api/main.py）。
      // FastAPI 既定の {"detail": ...} も両方見る。
      const j = JSON.parse(text) as {
        detail?: unknown;
        message?: unknown;
        error?: { code?: string; message?: string };
      };
      const err = j.error;
      if (err && (err.message || err.code)) {
        return err.code ? `${err.code}: ${err.message ?? ""}`.trim() : String(err.message);
      }
      const d = j.detail ?? j.message;
      if (typeof d === "string") return d;
      if (d != null) return JSON.stringify(d);
      return text.slice(0, 500);
    } catch {
      return text.slice(0, 500);
    }
  } catch {
    return null;
  }
}

async function raw(
  method: string,
  path: string,
  body: unknown,
  opts: RequestOptions = {},
): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  try {
    const res = await fetch(joinUrl(path), {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = await readDetail(res);
      throw new APIError("http", path, `HTTP ${res.status}`, res.status, detail);
    }
    return res;
  } catch (e) {
    if (e instanceof APIError) throw e;
    const err = e as { name?: string; message?: string };
    if (err?.name === "TimeoutError") {
      throw new APIError("timeout", path, `timeout after ${timeoutMs}ms`);
    }
    if (err?.name === "AbortError") {
      // 呼び出し側の中断（プロット連打など）。ユーザには出さない。
      throw new APIError("aborted", path, "aborted");
    }
    throw new APIError("network", path, err?.message ?? String(e));
  } finally {
    clearTimeout(timer);
  }
}

async function json<T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: RequestOptions,
): Promise<T> {
  const res = await raw(method, path, body, opts);
  try {
    return (await res.json()) as T;
  } catch (e) {
    // ★ヘッダは届いたがボディ読み出し中に中断された場合、ここに AbortError が来る。
    //   これを "parse" にすると、軸を連打しただけで「応答を解釈できません」の
    //   赤帯が出てしまう（中断は ui.ts / PlotView が黙って捨てる約束）。
    const err = e as { name?: string };
    if (err?.name === "AbortError" || opts?.signal?.aborted) {
      throw new APIError("aborted", path, "aborted");
    }
    throw new APIError("parse", path, "invalid JSON");
  }
}

async function blob(
  method: string,
  path: string,
  body?: unknown,
  opts?: RequestOptions,
): Promise<Blob> {
  const res = await raw(method, path, body, opts);
  return await res.blob();
}

// ---------------------------------------------------------------------------
// ドキュメント変更の通知（統合 Undo/Redo 用）
//
// ★サーバ側の状態（ゲート木 / 補正行列 / ターゲット名）を**書き換える呼び出しが
//   成功した直後**にここから通知が出る。store/history.ts がこれを拾って
//   「最後にやったこと」の並びに1段積む。
// ★依存の向きは history.ts -> client.ts の一方向だけ。client からストアを
//   import すると循環参照になるので、リスナを注入させる形にしてある。
// ★通知は成功時のみ（失敗した操作は履歴に積まない）。
// ---------------------------------------------------------------------------
export type DocMutationKind =
  | "gate-add"
  | "gate-edit"
  | "gate-remove"
  | "comp"
  | "labels"
  /**
   * ★履歴そのものが無効になった（サーバが履歴を捨てた）。
   *   backend/api/session.py が新しいサンプルを開いたとき・初期化したときに
   *   clear_history() を呼ぶので、クライアント側のログも同時に空にする。
   */
  | "reset";

export interface DocMutation {
  kind: DocMutationKind;
  path: string;
  /** 対象のゲート id（ラベル解決用。無いこともある）。 */
  id?: string | null;
  /** 分かっている範囲での表示名（ゲート名など）。 */
  name?: string | null;
}

export type DocMutationListener = (m: DocMutation) => void;

let docMutationListener: DocMutationListener | null = null;

/** 履歴側（store/history.ts）が起動時に1度だけ登録する。null で解除。 */
export function setDocMutationListener(fn: DocMutationListener | null): void {
  docMutationListener = fn;
}

/** 成功した変更を1件通知する。ここで例外を漏らして API 呼び出しを壊さない。 */
export function emitDocMutation(m: DocMutation): void {
  try {
    docMutationListener?.(m);
  } catch {
    /* 履歴の記録に失敗しても API の結果は返す */
  }
}

/** `json(...).then(recorded(...))` で「成功したら通知」を挟む。 */
function recorded<T>(m: DocMutation): (res: T) => T {
  return (res) => {
    emitDocMutation(m);
    return res;
  };
}

// ---------------------------------------------------------------------------
// §5.1 セッション
// ---------------------------------------------------------------------------
export const session = {
  open: (req: SessionOpenRequest, o?: RequestOptions) =>
    json<SessionOpenResponse>("POST", "/api/session/open", req, o).then((res) => {
      // ★新しいサンプルを開いたらサーバは履歴を捨てる（api/session.py）。
      //   クライアントのログも空にしないと「押しても戻らない段」が残る。
      //   opened が無い応答（旧サーバ）は安全側に倒して捨てる。
      const opened = (res as { opened?: unknown }).opened;
      if (!Array.isArray(opened) || opened.length > 0) {
        emitDocMutation({ kind: "reset", path: "/api/session/open" });
      }
      return res;
    }),
  samples: (o?: RequestOptions) =>
    json<SamplesResponse>("GET", "/api/session/samples", undefined, o),
  /** UI 復帰用スナップショット（ゲート木・補正・表示設定）。 */
  state: (o?: RequestOptions) =>
    json<SessionStateResponse>("GET", "/api/session/state", undefined, o),
  reset: (closeSamples = false, o?: RequestOptions) =>
    json<{ ok: boolean }>(
      "POST",
      `/api/session/reset?close_samples=${closeSamples ? "true" : "false"}`,
      undefined,
      o,
    ).then(recorded({ kind: "reset", path: "/api/session/reset" })),
  close: (sampleId: string, o?: RequestOptions) =>
    json<{ ok: boolean }>(
      "DELETE",
      `/api/session/samples/${encodeURIComponent(sampleId)}`,
      undefined,
      o,
    ),
  memory: (o?: RequestOptions) =>
    json<MemoryReport>("GET", "/api/session/memory", undefined, o),
};

// ---------------------------------------------------------------------------
// チャネルのターゲット名（$PnN -> "CD4"）
//
// ★このエンドポイントはまだサーバに無いことがある。ストア側（store/labels.ts）は
//   404/未接続を握りつぶして localStorage のローカル状態だけで動く。
//   ここが結線点なので、サーバが生えたらストアを触らずに繋がる。
// ---------------------------------------------------------------------------
export const channels = {
  labels: (o?: RequestOptions) =>
    json<ChannelLabelsResponse>("GET", "/api/channels/labels", undefined, o),
  putLabels: (req: ChannelLabelsPutRequest, o?: RequestOptions) =>
    json<ChannelLabelsResponse>("PUT", "/api/channels/labels", req, o).then((res) => {
      // ★sync:true は「起動時に手元の名前をサーバへ押し上げただけ」なので
      //   履歴に積まない（ユーザは何もしていない。押しても意味の無い段を作らない）。
      //   サーバ側も同じフラグを見て記録しない（backend/api/session.py）。
      if (req.sync !== true) emitDocMutation({ kind: "labels", path: "/api/channels/labels" });
      return res;
    }),
};

// ---------------------------------------------------------------------------
// §5.2 描画
// ---------------------------------------------------------------------------
export const plot = {
  grid: (req: GridRequest, o?: RequestOptions) =>
    json<GridResponse>("POST", "/api/plot/grid", req, o),
  histogram: (req: HistogramRequest, o?: RequestOptions) =>
    json<HistogramResponse>("POST", "/api/plot/histogram", req, o),
};

// ---------------------------------------------------------------------------
// §5.3 ゲート
// ---------------------------------------------------------------------------
export const gates = {
  /** ★ゲート木はサーバが保持している。UI 起動時はこれで取り直す。 */
  list: (o?: RequestOptions) =>
    json<GateListResponse>("GET", "/api/gates", undefined, o),
  create: (
    gate: Gate,
    compKey: string | null,
    sampleIds: string[] | null = null,
    o?: RequestOptions,
  ) =>
    json<GateMutationResponse>(
      "POST",
      "/api/gates",
      { gate, comp_key: compKey, sample_ids: sampleIds },
      o,
    ).then(
      recorded({
        kind: "gate-add",
        path: "/api/gates",
        id: gate.id,
        name: gate.name,
      }),
    ),
  update: (
    gate: Gate,
    compKey: string | null,
    sampleIds: string[] | null = null,
    o?: RequestOptions,
  ) =>
    json<GateMutationResponse>(
      "PUT",
      `/api/gates/${encodeURIComponent(gate.id)}`,
      { gate, comp_key: compKey, sample_ids: sampleIds },
      o,
    ).then(
      recorded({
        kind: "gate-edit",
        path: "/api/gates",
        id: gate.id,
        name: gate.name,
      }),
    ),
  /**
   * 複数ゲートを1回の要求で差し替える（サーバ側で全部通るか1枚も変えないか）。
   * ★DocMutation も **1つだけ** 出す。ここで gate ごとに出すと、統合履歴
   *   （store/history.ts）が4段積んでしまい、サーバを1段にした意味が消える。
   */
  updateMany: (
    gates: Gate[],
    compKey: string | null,
    sampleIds: string[] | null = null,
    label?: string,
    o?: RequestOptions,
  ) =>
    json<GateBatchResponse>(
      "PUT",
      "/api/gates/batch",
      { gates, comp_key: compKey, sample_ids: sampleIds, label },
      o,
    ).then(
      recorded({
        kind: "gate-edit",
        path: "/api/gates",
        id: gates[0]?.id ?? "",
        name: gates[0]?.name,
      }),
    ),
  remove: (gateId: string, o?: RequestOptions) =>
    json<GateDeleteResponse>(
      "DELETE",
      `/api/gates/${encodeURIComponent(gateId)}`,
      undefined,
      o,
    ).then(recorded({ kind: "gate-remove", path: "/api/gates", id: gateId })),
  recompute: (req: GateRecomputeRequest, o?: RequestOptions) =>
    json<GateRecomputeResponse>("POST", "/api/gates/recompute", req, o),
};

// ---------------------------------------------------------------------------
// §5.4 統計
// ---------------------------------------------------------------------------
export const stats = {
  query: (req: StatsRequest, o?: RequestOptions) =>
    json<StatsResponse>("POST", "/api/stats", req, o),
  /**
   * 飽和レポート（このデータでは FSC-A 21.2% / SSC-A 16.2%。§8.5 R9）。
   * ★**いまどの画面からも呼んでいない**。QC タブを畳んだときに呼び出し口が
   *   無くなった（サーバ側の /api/stats/saturation は §1.8 の受入テスト付きで
   *   生きている）。「常時表示している」と読める説明が付いたままだと、
   *   飽和が画面に出ていると誤解するのでここに明記しておく。
   */
  saturation: (sampleId: string, o?: RequestOptions) =>
    json<SaturationReport>(
      "GET",
      `/api/stats/saturation/${encodeURIComponent(sampleId)}`,
      undefined,
      o,
    ),
};

export const qc = {
  get: (o?: RequestOptions) => json<QCResponse>("GET", "/api/qc", undefined, o),
  run: (req: QCRequest, o?: RequestOptions) =>
    json<QCResponse>("POST", "/api/qc", req, o),
};

// ---------------------------------------------------------------------------
// §5.5 補正
// ---------------------------------------------------------------------------
export const comp = {
  get: (o?: RequestOptions) =>
    json<CompGetResponse>("GET", "/api/comp", undefined, o),
  put: (req: CompPutRequest, o?: RequestOptions) =>
    json<CompPutResponse>("PUT", "/api/comp", req, o).then(
      recorded({
        kind: "comp",
        path: "/api/comp",
        // matrix:null = 無補正に戻す（§5.5）。ラベルで区別できるようにしておく。
        name: req.matrix == null ? "無補正" : (req.source ?? null),
      }),
    ),
  validate: (req: CompValidateRequest, o?: RequestOptions) =>
    json<CompValidateResponse>("POST", "/api/comp/validate", req, o),
  estimate: (req: CompEstimateRequest, o?: RequestOptions) =>
    json<CompEstimateResponse>("POST", "/api/comp/estimate", req, o).then((res) => {
      // ★apply=true のときだけサーバが行列を適用し、履歴に1段積む
      //   （backend/api/comp.py の _apply_matrix）。comp_key が返ってきたのが目印。
      //   ここで通知しないとサーバの段だけが増えてクライアントのログとずれる。
      if (res?.comp_key) {
        emitDocMutation({ kind: "comp", path: "/api/comp/estimate", name: "実測" });
      }
      return res;
    }),
  residuals: (req: CompResidualsRequest, o?: RequestOptions) =>
    json<CompResidualsResponse>("POST", "/api/comp/residuals", req, o),
  /**
   * ★ドラッグ補正のプレビュー元データ。**掴む直前に1回だけ**呼ぶ
   *   （ドラッグ中はここも含めて /api/ に一切行かない）。
   */
  dragSource: (req: CompDragSourceRequest, o?: RequestOptions) =>
    json<CompDragSourceResponse>("POST", "/api/comp/drag-source", req, o),
};

// ---------------------------------------------------------------------------
// §5.6 変換 / 取込 / 保存 / 書き出し
// ---------------------------------------------------------------------------
export const transform = {
  suggest: (req: TransformSuggestRequest, o?: RequestOptions) =>
    json<TransformSuggestResponse>("POST", "/api/transform/suggest", req, o),
  /**
   * セッションの display spec を差し替える（PUT /api/transform/current）。
   * ★ワークスペース保存の直前に呼ぶ。サーバは `channels[].display` を
   *   自分の state から作るので、押し上げないと画面で選んだ変換が JSON に載らない。
   */
  setCurrent: (
    displays: Record<string, DisplaySpec>,
    o?: RequestOptions,
  ) =>
    json<{ ok: boolean; displays: Record<string, DisplaySpec> }>(
      "PUT",
      "/api/transform/current",
      displays,
      o,
    ),
};

export const bdimport = {
  experiment: (req: BDImportRequest, o?: RequestOptions) =>
    json<BDImportResponse>("POST", "/api/import/bdexperiment", req, o).then((res) => {
      // ★取込はゲート・補正を丸ごと差し替えるのでサーバは履歴を捨てる
      //   （backend/api/bdimport.py の history_cleared）。クライアントのログも
      //   同時に空にしないと、⌘Z 一回で「取込前」に戻る段が残ってしまう。
      //   判定条件はサーバ側（clear_history を呼ぶ条件）と同じにしてある。
      const r = res as { gate_ids?: unknown; comp_key?: unknown; imported_fcs?: unknown };
      const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
      if (n(r.gate_ids) > 0 || !!r.comp_key || n(r.imported_fcs) > 0) {
        emitDocMutation({ kind: "reset", path: "/api/import/bdexperiment" });
      }
      return res;
    }),
};


/**
 * テスト・再接続用。
 * ★以前はここで「estimate があるか」を覚えて embed_fcs を送るかどうかを
 *   決めていた。サーバ既定が **埋め込む** 側なので、送らない判断が
 *   そのまま「参照のみと言いながら全部埋め込む」に化けていた。いまは
 *   保存のたびに必ず明示的に送るため、覚えておく状態は無い。
 */
export function resetWorkspaceCapabilities(): void {
  /* 覚えている状態は無い（呼び出し側の互換のために残す） */
}

export const workspace = {
  save: (req: WorkspaceSaveRequest, o?: RequestOptions) =>
    json<WorkspaceSaveResponse>("POST", "/api/workspace/save", req, o),
  load: (req: WorkspaceLoadRequest, o?: RequestOptions) =>
    json<WorkspaceLoadResponse>("POST", "/api/workspace/load", req, o).then((res) => {
      // ★apply=true の読込はゲート・補正・ターゲット名を丸ごと差し替える
      //   （サーバも履歴を捨てる: backend/api/workspace.py の apply_doc）。
      if ((res as { applied?: unknown }).applied) {
        emitDocMutation({ kind: "reset", path: "/api/workspace/load" });
      }
      return res;
    }),
  doc: (o?: RequestOptions) =>
    json<{ doc: WorkspaceDoc; errors: string[]; lint: string[] }>(
      "GET",
      "/api/workspace/doc",
      undefined,
      o,
    ),

  /**
   * 保存前の見積り。**1回で埋め込みあり / なしの両方**が返る
   *   （embedded_bytes / referenced_bytes）。
   *
   * ★GET を先に試し、405（メソッド違い）なら POST でもう一度だけ試す。
   *   404 は「この機能が無い」なので null を返す（呼び出し側はクライアント側の
   *   概算に落ちる）。**画面は必ず何か数字を出す**という約束を守るため、
   *   ここで例外を投げ上げない。
   * ★通れば `embed_fcs` を保存リクエストに載せてよい印にもなる。
   */
  estimate: async (
    o?: RequestOptions,
  ): Promise<WorkspaceEstimateResponse | null> => {
    try {
      const res = await json<WorkspaceEstimateResponse>(
        "GET",
        "/api/workspace/estimate",
        undefined,
        o,
      );
      return res;
    } catch (e) {
      const status = e instanceof APIError ? e.status : null;
      if (status === 404) {
        return null;
      }
      if (status !== 405 && status !== 422) throw e;
    }
    try {
      const res = await json<WorkspaceEstimateResponse>(
        "POST",
        "/api/workspace/estimate",
        {},
        o,
      );
      return res;
    } catch (e) {
      if (e instanceof APIError && (e.status === 404 || e.status === 405)) {
        return null;
      }
      throw e;
    }
  },

};

export const exports = {
  csv: (req: ExportCsvRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/csv", req, o),
  png: (req: ExportPngRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/png", req, o),
  statsCsv: (req: ExportStatsRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/stats", req, o),
  fcs: (req: ExportFcsRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/fcs", req, o),
  /** 1ページぶんの gating strategy 図（PNG / SVG / PDF）。サーバ側で合成する。 */
  page: (req: ExportPageRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/page", req, o),
};

// ---------------------------------------------------------------------------
// レイアウト（gating strategy 図）
//
// ★ここで保存した内容がそのまま POST /api/workspace/save の layouts[] になる。
//   読込は GET /api/layout/list（ワークスペース読込がサーバ側の state に載せる）。
// ---------------------------------------------------------------------------
export const layout = {
  list: (o?: RequestOptions) =>
    json<LayoutListResponse>("GET", "/api/layout/list", undefined, o),
  /**
   * いま画面にあるワークシートをサーバ state.layouts へ書き戻す。
   * ★これを呼ばないと、ワークスペース保存の layouts[] が空のままになる
   *   （build_doc はサーバ状態からしか作らない）。実際にそうなっていて、
   *   保存したはずのタイル配置が丸ごと消えていた。
   */
  save: (req: LayoutSaveRequest, o?: RequestOptions) =>
    json<LayoutListResponse>("POST", "/api/layout/save", req, o),
  remove: (layoutId: string, o?: RequestOptions) =>
    json<LayoutListResponse>(
      "DELETE",
      `/api/layout/${encodeURIComponent(layoutId)}`,
      undefined,
      o,
    ),
};

// ---------------------------------------------------------------------------
// 履歴（Undo/Redo）
//
// ★サーバ側が持つのは**ドキュメント状態**（ゲート木 / 補正行列 / ターゲット名）
//   だけ。イベントデータは履歴に入らない（メモリ方針）。
// ★まだ生えていないことがある。404/405 は「未実装」として扱い、
//   store/history.ts はレイアウトのクライアント履歴だけで動き続ける。
//   短めのタイムアウトにしてあるのは、UI の「戻す」を待たせないため。
// ---------------------------------------------------------------------------
export const historyApi = {
  state: (o?: RequestOptions) =>
    json<HistoryStateResponse>("GET", "/api/history", undefined, {
      timeoutMs: 8000,
      ...o,
    }),
  undo: (o?: RequestOptions) =>
    json<HistoryActionResponse>("POST", "/api/history/undo", undefined, {
      timeoutMs: 30_000,
      ...o,
    }),
  redo: (o?: RequestOptions) =>
    json<HistoryActionResponse>("POST", "/api/history/redo", undefined, {
      timeoutMs: 30_000,
      ...o,
    }),
  clear: (o?: RequestOptions) =>
    json<HistoryStateResponse & { dropped?: number }>(
      "POST",
      "/api/history/clear",
      undefined,
      { timeoutMs: 8000, ...o },
    ),
};

/**
 * /api/fs/* — 場所のプルダウン（パスの手打ちを無くすための一覧）。
 * ★読むだけ。サーバ側も作成・削除・書き込みは一切しない。
 */
export const fsApi = {
  roots: (o?: RequestOptions) =>
    json<FsRootsResponse>("GET", "/api/fs/roots", undefined, {
      timeoutMs: 8000,
      ...o,
    }),
  /** `exts` を渡すと一覧に出すファイルを絞れる（サーバ側の許可リスト内のみ）。 */
  list: (path: string, exts?: string[], o?: RequestOptions) => {
    const q = new URLSearchParams({ path });
    if (exts && exts.length) q.set("exts", exts.join(","));
    return json<FsListResponse>("GET", `/api/fs/list?${q.toString()}`, undefined, {
      timeoutMs: 15_000,
      ...o,
    });
  },
};

/**
 * 「これ以上戻せない」か（400 NOTHING_TO_UNDO / NOTHING_TO_REDO）。
 * ★エラーではなくクライアント側のログとのずれ。赤帯を出さずに揃える。
 */
export function isNothingToApply(e: unknown): boolean {
  if (!(e instanceof APIError)) return false;
  if (e.status !== 400) return false;
  const d = e.detail ?? "";
  return d.includes("NOTHING_TO_UNDO") || d.includes("NOTHING_TO_REDO");
}

export const health = (o?: RequestOptions) =>
  json<HealthResponse>("GET", "/api/health", undefined, o);

/**
 * バックエンドの生存確認。落ちていても例外を投げずに false を返す
 * （起動直後のポーリング用）。
 */
export async function ping(timeoutMs = 3000): Promise<boolean> {
  try {
    await health({ timeoutMs });
    return true;
  } catch (e) {
    // 4xx でも応答があるなら生きている。502/503/504 は落ちている扱い。
    if (e instanceof APIError && e.kind === "http" && !e.isBackendDown) return true;
    return false;
  }
}

/** ブラウザにファイルとして保存させる（エクスポート用）。 */
export function downloadBlob(b: Blob, filename: string): void {
  const url = URL.createObjectURL(b);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function toAPIError(e: unknown, path = ""): APIError {
  if (e instanceof APIError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new APIError("network", path, msg);
}

export type { WorkspaceDoc };

export const api = {
  session,
  channels,
  plot,
  gates,
  stats,
  qc,
  health,
  comp,
  transform,
  bdimport,
  workspace,
  layout,
  exports,
  history: historyApi,
  fs: fsApi,
  ping,
};

export default api;
