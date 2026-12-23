/**
 * 全エンドポイントに対応する型付き fetch ラッパ。
 *
 * 方針:
 *  - バックエンドが落ちていても **例外で画面を壊さない**。全ての失敗は
 *    `APIError` に正規化して呼び出し側（zustand ストア）が state に積む。
 *  - localhost 専用なので認証ヘッダも CSRF も無い。
 *  - 既定の baseURL は空文字＝同一オリジンの `/api`。vite dev では
 *    vite.config.ts のプロキシが 127.0.0.1:8777 に転送する。
 *    `VITE_API_BASE` で上書きできる（別ポートのバックエンドに直接繋ぐ場合）。
 */
import type {
  AnalysisApplied,
  AnalysisJob,
  AnalysisRecord,
  AnalysisRequest,
  AutoGateRequest,
  AutoGateResponse,
  AutosaveInfo,
  BDImportRequest,
  BDImportResponse,
  CompDragSourceRequest,
  CompDragSourceResponse,
  CompEstimateRequest,
  CompEstimateResponse,
  CompGetResponse,
  CompPreviewResponse,
  CompPutRequest,
  CompPutResponse,
  CompResidualsRequest,
  CompResidualsResponse,
  CompValidateRequest,
  ChannelLabelsPutRequest,
  ChannelLabelsResponse,
  ClientStateRequest,
  DisplaySpec,
  ExportCsvRequest,
  ExportFcsRequest,
  PdfScene,
  FitStatsRequest,
  FitStatsResponse,
  FsListResponse,
  FsRootsResponse,
  Gate,
  GateListResponse,
  GateBatchRequest,
  GateBatchResponse,
  GateRecomputeRequest,
  GateRecomputeResponse,
  HealthResponse,
  HistoryActionResponse,
  HistoryStateResponse,
  ImagesAttachRequest,
  ImagesEventsRequest,
  ImagesEventsResponse,
  ImagesLocateRequest,
  ImagesLocateResponse,
  ImagesNearestRequest,
  ImagesNearestResponse,
  ImagesPixelsRequest,
  ImagesPixelsResponse,
  ImagesStatus,
  RestoreResponse,
  ScanFile,
  SessionStateResponse,
  SessionStatus,
  StartInfo,
  GridRequest,
  GridResponse,
  GridsResponse,
  GroupSpec,
  GroupsPayload,
  HistogramRequest,
  HistogramResponse,
  HeatRequest,
  HeatResponse,
  PlateRequest,
  PlateResponse,
  SamplesResponse,
  SessionOpenRequest,
  SessionOpenResponse,
  StatsRequest,
  StatsResponse,
  TransformFitRequest,
  OffAxisRequest,
  OffAxisResponse,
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

/** 処理を受け持つ側（Python）に届かないときの1行。 */
export const OFFLINE_MESSAGE = "CytoCanvas の処理部分に接続できません。";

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

  /** 別の画面が書類を替えた後の、前の書類への変更（api/guard.py）。 */
  get isStale(): boolean {
    return this.status === 409 && (this.detail ?? "").startsWith("STALE_PAGE");
  }

  /** 画面にそのまま出せる日本語1行。 */
  get userMessage(): string {
    if (this.kind === "http" && this.isBackendDown) return OFFLINE_MESSAGE;
    switch (this.kind) {
      case "network":
        return OFFLINE_MESSAGE;
      case "timeout":
        return `応答がありません（タイムアウト）: ${this.path}`;
      case "http":
        // ★サーバの本文は「CODE: 日本語」。画面には日本語だけを出す
        //   （コードは通知の詳細 = detail に残る）。
        return this.detail
          ? this.detail.replace(/^[A-Z][A-Z0-9_]*:\s*/, "")
          : `サーバエラー ${this.status}: ${this.message}`;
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
  /** ページを閉じても送り切る（本文は合計 64KB まで。ブラウザの制限）。 */
  keepalive?: boolean;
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

/** この画面（タブ）の印。 */
const PAGE_ID = Math.random().toString(36).slice(2, 12);
let sessionId: string | null = null;
let staleListener: (() => void) | null = null;

/** いま映している書類。違う書類への変更をサーバに断ってもらうために付ける。 */
export function setSessionId(id: string | null): void {
  sessionId = id;
}

/** 断られた（＝映している書類が古い）ときに呼ぶもの。 */
export function onStale(fn: (() => void) | null): void {
  staleListener = fn;
}

function headersFor(body: unknown): Record<string, string> {
  const type = body instanceof Blob ? "application/octet-stream" : "application/json";
  return {
    ...(body === undefined ? {} : { "Content-Type": type }),
    "X-Page": PAGE_ID,
    ...(sessionId ? { "X-Session": sessionId } : {}),
  };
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
      headers: headersFor(body),
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
      signal: ctrl.signal,
      ...(opts.keepalive ? { keepalive: true } : {}),
    });
    if (!res.ok) {
      const detail = await readDetail(res);
      const err = new APIError("http", path, `HTTP ${res.status}`, res.status, detail);
      if (err.isStale) staleListener?.();
      throw err;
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
    //   赤帯が出てしまう（中断は ui.ts が黙って捨てる約束）。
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
  | "groups"
  | "labels"
  | "import"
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
  /** 「戻す」に出す言葉。あれば、そのまま使う。 */
  label?: string | null;
}

export type DocMutationListener = (m: DocMutation) => void;

let docMutationListener: DocMutationListener | null = null;

/** 履歴側（store/history.ts）が起動時に1度だけ登録する。null で解除。 */
export function setDocMutationListener(fn: DocMutationListener | null): void {
  docMutationListener = fn;
}

const extraListeners = new Set<DocMutationListener>();

/** 履歴以外の聞き手（「未保存」の印を更新する store/document.ts）。戻り値で解除。 */
export function onDocMutation(fn: DocMutationListener): () => void {
  extraListeners.add(fn);
  return () => extraListeners.delete(fn);
}

/** 成功した変更を1件通知する。ここで例外を漏らして API 呼び出しを壊さない。 */
export function emitDocMutation(m: DocMutation): void {
  for (const fn of [docMutationListener, ...extraListeners]) {
    try {
      fn?.(m);
    } catch {
      /* 履歴の記録に失敗しても API の結果は返す */
    }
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
// セッション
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
  /** 開くことになる FCS を並べる（まだ開かない）。クラウドにだけ在る分は先に取り寄せる。 */
  scan: (req: { paths: string[]; recursive?: boolean }, o?: RequestOptions) =>
    json<{ files: ScanFile[] }>("POST", "/api/session/scan", req, o),
  /** ファイルの中身を渡して、開ける場所に写しを置いてもらう。 */
  upload: (file: File, o?: RequestOptions) =>
    json<{ path: string; size: number }>(
      "POST", `/api/session/upload?name=${encodeURIComponent(file.name)}`, file, o),
  samples: (o?: RequestOptions) =>
    json<SamplesResponse>("GET", "/api/session/samples", undefined, o),
  /** 画面を開き直したときに要るもの（ゲート木・補正・軸・配置・見た目）。 */
  state: (o?: RequestOptions) =>
    json<SessionStateResponse>("GET", "/api/session/state", undefined, o),
  status: (o?: RequestOptions) =>
    json<SessionStatus>("GET", "/api/session/status", undefined, { timeoutMs: 5000, ...o }),
  /** 画面だけが持つ状態を預ける（履歴には積まれない）。 */
  putClient: (req: ClientStateRequest, o?: RequestOptions) =>
    json<SessionStatus>("PUT", "/api/session/client", req, { timeoutMs: 15_000, ...o }),
  /** 開始画面の材料（前回の続き・最近のワークシート・最近のフォルダ）。 */
  start: (o?: RequestOptions) =>
    json<StartInfo>("GET", "/api/session/start", undefined, { timeoutMs: 15_000, ...o }),
  restore: (id: string, o?: RequestOptions) =>
    json<RestoreResponse>(
      "POST",
      `/api/session/autosaves/${encodeURIComponent(id)}/restore`,
      undefined,
      { timeoutMs: 600_000, ...o },
    ).then(recorded({ kind: "reset", path: "/api/session/autosaves" })),
  forget: (id: string, o?: RequestOptions) =>
    json<{ ok: boolean }>(
      "DELETE",
      `/api/session/autosaves/${encodeURIComponent(id)}`,
      undefined,
      o,
    ),
  reset: (closeSamples = false, o?: RequestOptions) =>
    json<{ ok: boolean }>(
      "POST",
      `/api/session/reset?close_samples=${closeSamples ? "true" : "false"}`,
      undefined,
      o,
    ).then(recorded({ kind: "reset", path: "/api/session/reset" })),
  close: (sampleId: string, o?: RequestOptions) =>
    json<{ ok: boolean } & GroupsPayload>(
      "DELETE",
      `/api/session/samples/${encodeURIComponent(sampleId)}`,
      undefined,
      o,
    ),
};

// ---------------------------------------------------------------------------
// チャネルのターゲット名（$PnN -> 抗体の名前）
// ---------------------------------------------------------------------------
export const channels = {
  labels: (o?: RequestOptions) =>
    json<ChannelLabelsResponse>("GET", "/api/channels/labels", undefined, o),
  putLabels: (req: ChannelLabelsPutRequest, o?: RequestOptions) =>
    json<ChannelLabelsResponse>("PUT", "/api/channels/labels", req, o).then(
      recorded({ kind: "labels", path: "/api/channels/labels" }),
    ),
};

// ---------------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------------
export const plot = {
  grid: (req: GridRequest, o?: RequestOptions) =>
    json<GridResponse>("POST", "/api/plot/grid", req, o),
  /** N 枚まとめて。1枚の失敗は、その要素だけ `ok: false` で返る。 */
  grids: (req: { items: GridRequest[] }, o?: RequestOptions) =>
    json<GridsResponse>("POST", "/api/plot/grids", req, o),
  histogram: (req: HistogramRequest, o?: RequestOptions) =>
    json<HistogramResponse>("POST", "/api/plot/histogram", req, o),
  plate: (req: PlateRequest, o?: RequestOptions) =>
    json<PlateResponse>("POST", "/api/plot/plate", req, o),
  heat: (req: HeatRequest, o?: RequestOptions) =>
    json<HeatResponse>("POST", "/api/plot/heat", req, o),
};

// ---------------------------------------------------------------------------
// ゲート
// ---------------------------------------------------------------------------
export const gates = {
  /** ゲート木はサーバが保持している。起動時はこれで取り直す。 */
  list: (o?: RequestOptions) => json<GateListResponse>("GET", "/api/gates", undefined, o),
  /** 作成・変更・削除を、まとめて1つの操作として行う（全部通るか、1枚も変わらない）。 */
  apply: (req: GateBatchRequest, o?: RequestOptions) => {
    const first = req.create?.[0] ?? req.gates?.[0];
    return json<GateBatchResponse>("PUT", "/api/gates/batch", req, o).then(
      recorded({
        kind: req.create?.length ? "gate-add" : req.gates?.length ? "gate-edit" : "gate-remove",
        path: "/api/gates",
        id: first?.id ?? req.remove?.[0],
        name: first?.name,
        label: req.label,
      }),
    );
  },
  recompute: (req: GateRecomputeRequest, o?: RequestOptions) =>
    json<GateRecomputeResponse>("POST", "/api/gates/recompute", req, o),
};

/** 細胞の集まり方から形を決める。返るのは形だけで、ゲートはまだ作られない。 */
export const auto = {
  gate: (req: AutoGateRequest, o?: RequestOptions) =>
    json<AutoGateResponse>("POST", "/api/auto/gate", req, { timeoutMs: 120_000, ...o }),
  /** コントロールの同じ集団で、上に `percent` % だけが残る値。 */
  threshold: (
    req: { sample_id: string; gate_id: string | null; channels: string[]; percent: number; comp_key: string | null },
    o?: RequestOptions,
  ) => json<{ values: Record<string, number>; n: number }>("POST", "/api/auto/threshold", req, o),
  /** `sample_id` での形を見本に、集団がずれている分だけ動かした形（動かすサンプルだけ）。 */
  align: (req: { gate_id: string; sample_id: string; pool: string[] | null; comp_key: string | null }, o?: RequestOptions) =>
    json<{ shapes: Record<string, Partial<Gate>>; looked: string[] }>(
      "POST", "/api/auto/align", req, { timeoutMs: 120_000, ...o }),
};

/** UMAP・FlowSOM。計算は裏で進む。`apply` で、列とゲートが書類に加わる。 */
export const analysis = {
  get: (o?: RequestOptions) =>
    json<{ job: AnalysisJob | null; records: AnalysisRecord[] }>("GET", "/api/analysis", undefined, o),
  start: (req: AnalysisRequest, o?: RequestOptions) =>
    json<{ job: AnalysisJob }>("POST", "/api/analysis/start", req, { timeoutMs: 120_000, ...o }),
  cancel: (o?: RequestOptions) => json<{ ok: boolean }>("POST", "/api/analysis/cancel", undefined, o),
  apply: (label: string, o?: RequestOptions) =>
    json<AnalysisApplied>("POST", "/api/analysis/apply", undefined, { timeoutMs: 120_000, ...o }).then(
      recorded({ kind: "gate-add", path: "/api/analysis/apply", label })),
  remove: (id: string, label: string, o?: RequestOptions) =>
    json<{ ok: boolean; deleted: string[] }>(
      "DELETE", `/api/analysis/${encodeURIComponent(id)}`, undefined, o,
    ).then(recorded({ kind: "gate-remove", path: "/api/analysis", label })),
};

// ---------------------------------------------------------------------------
// 統計
// ---------------------------------------------------------------------------
export const stats = {
  query: (req: StatsRequest, o?: RequestOptions) =>
    json<StatsResponse>("POST", "/api/stats", req, o),
  /** 細胞周期か分裂回数の値を、サンプルごとに。 */
  fits: (req: FitStatsRequest, o?: RequestOptions) =>
    json<FitStatsResponse>("POST", "/api/stats/fits", req, o),
};

// ---------------------------------------------------------------------------
// 補正
// ---------------------------------------------------------------------------
/** サンプルのグループ。並び・名前・所属・補正を分けるかを、まとめて差し替える。 */
export const groups = {
  get: (o?: RequestOptions) => json<GroupsPayload>("GET", "/api/groups", undefined, o),
  put: (req: { groups: GroupSpec[]; label: string }, o?: RequestOptions) =>
    json<GroupsPayload>("PUT", "/api/groups", req, o).then(
      recorded({ kind: "groups", path: "/api/groups", name: req.label }),
    ),
};

export const comp = {
  /** `group` を省くと共通の補正。 */
  get: (group: string | null = null, o?: RequestOptions) =>
    json<CompGetResponse>(
      "GET",
      group ? `/api/comp?group=${encodeURIComponent(group)}` : "/api/comp",
      undefined,
      o,
    ),
  put: (req: CompPutRequest, o?: RequestOptions) =>
    json<CompPutResponse>("PUT", "/api/comp", req, o).then((res) => {
      emitDocMutation({ kind: "comp", path: "/api/comp", name: res.label ?? null });
      return res;
    }),
  /** 適用せずに試すための鍵を取る（図・統計・残差の要求にそのまま使える）。 */
  preview: (req: CompValidateRequest, o?: RequestOptions) =>
    json<CompPreviewResponse>("POST", "/api/comp/preview", req, o),
  estimate: (req: CompEstimateRequest, o?: RequestOptions) =>
    json<CompEstimateResponse>("POST", "/api/comp/estimate", req, o).then((res) => {
      // ★apply=true のときだけサーバが行列を適用し、履歴に1段積む
      //   （backend/api/comp.py の _apply_matrix）。comp_key が返ってきたのが目印。
      //   ここで通知しないとサーバの段だけが増えてクライアントのログとずれる。
      if (res?.comp_key) {
        emitDocMutation({ kind: "comp", path: "/api/comp/estimate", name: "補正を適用: 単染色" });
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
// 変換 / 取込 / 保存 / 書き出し
// ---------------------------------------------------------------------------
export const transform = {
  offAxis: (req: OffAxisRequest, o?: RequestOptions) =>
    json<OffAxisResponse>("POST", "/api/transform/offaxis", req, o),
  /** 値の分布（補正後・複数サンプルをまとめて）から軸を決める。 */
  fit: (req: TransformFitRequest, o?: RequestOptions) =>
    json<Record<string, DisplaySpec>>("POST", "/api/transform/fit", req, o),
};

export const bdimport = {
  experiment: (req: BDImportRequest, o?: RequestOptions) =>
    json<BDImportResponse>("POST", "/api/import/bdexperiment", req, o).then((res) => {
      // サーバが履歴に1段積んだときだけ、こちらの並びにも積む
      if ((res as { undoable?: boolean }).undoable) {
        emitDocMutation({ kind: "import", path: "/api/import/bdexperiment" });
      }
      return res;
    }),
};

export const workspace = {
  save: (req: WorkspaceSaveRequest, o?: RequestOptions) =>
    json<WorkspaceSaveResponse>("POST", "/api/workspace/save", req, { timeoutMs: 600_000, ...o }),
  load: (req: WorkspaceLoadRequest, o?: RequestOptions) =>
    json<WorkspaceLoadResponse>("POST", "/api/workspace/load", req, {
      timeoutMs: 600_000,
      ...o,
    }).then((res) => {
      // ★apply=true の読込はゲート・補正・ターゲット名を丸ごと差し替える
      //   （サーバも履歴を捨てる: backend/api/workspace.py の apply_doc）。
      if ((res as { applied?: unknown }).applied) {
        emitDocMutation({ kind: "reset", path: "/api/workspace/load" });
      }
      return res;
    }),
  /** 保存前の見積り。1回で埋め込みあり / なしの両方が返る。 */
  estimate: (o?: RequestOptions) =>
    json<WorkspaceEstimateResponse>("GET", "/api/workspace/estimate", undefined, o),
};

export const exports = {
  csv: (req: ExportCsvRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/csv", req, o),
  fcs: (req: ExportFcsRequest, o?: RequestOptions) =>
    blob("POST", "/api/export/fcs", req, o),
  /** 画面が組み立てた図を PDF にする（書体の埋め込みはサーバがする）。 */
  pdf: (scene: PdfScene, o?: RequestOptions) =>
    blob("POST", "/api/export/pdf", scene, { timeoutMs: 120_000, ...o }),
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
 * /api/images/* — 細胞画像（BD FACSDiscover S8 / A8 の CellView）。
 * ★画素は生の値で来る。明るさ・色・重ね合わせは render/cellImage.ts がやる。
 */
export const imagesApi = {
  /** 出所・チャネル・表示の既定・全幅。初回は FCS の隣を探す（数十万枚だと数秒かかる）。 */
  status: (sampleId: string, rescan = false, o?: RequestOptions) =>
    json<ImagesStatus>(
      "GET",
      `/api/images/${encodeURIComponent(sampleId)}${rescan ? "?rescan=true" : ""}`,
      undefined,
      { timeoutMs: 120_000, ...o },
    ),
  attach: (sampleId: string, req: ImagesAttachRequest, o?: RequestOptions) =>
    json<ImagesStatus>(
      "POST",
      `/api/images/${encodeURIComponent(sampleId)}/attach`,
      req,
      { timeoutMs: 120_000, ...o },
    ),
  detach: (sampleId: string, o?: RequestOptions) =>
    json<{ ok: boolean }>(
      "DELETE",
      `/api/images/${encodeURIComponent(sampleId)}/attach`,
      undefined,
      o,
    ),
  events: (req: ImagesEventsRequest, o?: RequestOptions) =>
    json<ImagesEventsResponse>("POST", "/api/images/events", req, o),
  pixels: (req: ImagesPixelsRequest, o?: RequestOptions) =>
    json<ImagesPixelsResponse>("POST", "/api/images/pixels", req, { timeoutMs: 60_000, ...o }),
  nearest: (req: ImagesNearestRequest, o?: RequestOptions) =>
    json<ImagesNearestResponse>("POST", "/api/images/nearest", req, o),
  locate: (req: ImagesLocateRequest, o?: RequestOptions) =>
    json<ImagesLocateResponse>("POST", "/api/images/locate", req, o),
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

export function toAPIError(e: unknown, path = ""): APIError {
  if (e instanceof APIError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new APIError("network", path, msg);
}

export type { AutosaveInfo, WorkspaceDoc };

export const api = {
  session,
  channels,
  plot,
  gates,
  auto,
  analysis,
  stats,
  health,
  groups,
  comp,
  transform,
  bdimport,
  workspace,
  exports,
  history: historyApi,
  fs: fsApi,
  images: imagesApi,
};

export default api;
