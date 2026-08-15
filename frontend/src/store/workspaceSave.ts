/**
 * ワークシート保存ダイアログの「計算する部分」だけを集めた純関数モジュール。
 *
 * ★components/SaveDialog.tsx は React に依存するので単体テストから読めない
 *   （vitest は node 環境 / src/**\/*.test.ts だけを見る）。見積りの計算と
 *   パスの正規化はここに置いてテストする。
 *
 * ---------------------------------------------------------------------------
 * 見積りの考え方
 *
 *   埋め込みなし … 参照 + sha256 だけ。ゲート・補正行列・ワークシートの JSON。
 *                  実測で数十KB（サンプル 8 / ゲート 20 で 5KB 程度）。
 *   埋め込みあり … 上に **全イベントの数値** が乗る。
 *                  N events × P channels × 4byte(float32) が生の量で、
 *                  JSON に載せるなら base64 で 4/3 倍。
 *
 * ★サーバに GET /api/workspace/estimate があればそれが正。ここの概算は
 *   **無いバックエンドでもダイアログに数字を出す**ための保険（黙って空欄に
 *   しない）。概算であることは画面に明記する。
 * ---------------------------------------------------------------------------
 */

/**
 * 拡張子。★サーバの都合と合わせること（backend/core/workspace.py）:
 *   - 埋め込みあり = ZIP バンドル `.facsws`（BUNDLE_EXT）
 *   - 埋め込みなし = 単一 JSON `.fcsws.json`
 * `.json` のまま埋め込もうとすると、サーバが勝手に `.facsws` へ付け替えて
 * 警告を出す。ここで先に合わせておけば、その警告が出ない。
 */
export const WS_SUFFIX = ".fcsws.json";
export const WS_BUNDLE_SUFFIX = ".facsws";

/**
 * 保存先パスを正規化する（前後の空白は落とす）。
 *
 * ★ユーザが拡張子を書いていればそれを尊重する。書いていないときだけ
 *   埋め込みの有無で決める（あり = .facsws / なし = .fcsws.json）。
 * ★空文字は空文字のまま返す（呼び出し側が「入力してください」を出す）。
 */
export function normalizeWsPath(path: string, embed = false): string {
  const p = String(path ?? "").trim();
  if (!p) return "";
  if (/\.json$/i.test(p) || /\.facsws$/i.test(p)) return p;
  return p + (embed ? WS_BUNDLE_SUFFIX : WS_SUFFIX);
}

/** ファイルサイズの1行表記（GB まで。history.ts の formatBytes は MB 止まり）。 */
export function formatFileSize(n: number | null | undefined): string {
  // ★Number(null) は 0 なので、null/undefined は先に弾く（「不明」を 0B と
  //   書くと、埋め込みなしが 0 バイトに見えてしまう）。
  if (n == null) return "—";
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "—";
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * サーバの見積りレスポンスから「埋め込みあり / なし」のバイト数を拾う。
 *
 * ★キー名はサーバ実装によって揺れるので別名も見る。見つからなければ null
 *   （呼び出し側がクライアント概算に落ちる）。
 */
const EMBED_KEYS = [
  "embedded_bytes",   // ★backend/api/workspace.py が返す名前
  "bytes_embedded",
  "embedded",
  "with_events",
  "bytes_with_events",
  "embed",
];
const LINKED_KEYS = [
  "referenced_bytes", // ★backend/api/workspace.py が返す名前
  "bytes_linked",
  "linked_bytes",
  "linked",
  "referenced",
  "without_events",
  "bytes_without_events",
  "reference",
  "no_embed",
];
/** プレーン JSON（`*.fcsws.json`）で保存したときの大きさ。圧縮しない生の長さ。 */
const PLAIN_JSON_KEYS = ["json_bytes", "plain_json_bytes", "doc_bytes"];

function numberAt(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
    // {"embedded": {"bytes": 123}} の形も拾う
    if (v && typeof v === "object") {
      const b = (v as { bytes?: unknown }).bytes;
      if (typeof b === "number" && Number.isFinite(b) && b >= 0) return b;
    }
  }
  return null;
}

export interface EstimatePair {
  /** 埋め込みありのバイト数（不明なら null）。 */
  embedded: number | null;
  /** 埋め込みなしのバイト数（不明なら null）。 */
  linked: number | null;
}

/**
 * 見積りレスポンス（片方だけ返る実装もある）を {@link EstimatePair} に均す。
 *
 * @param res   サーバの応答（null なら全部 null）
 * @param embed そのリクエストが embed=true で聞いたものか。単一の `bytes` しか
 *              返さない実装のとき、どちら側の数字かを決めるのに使う。
 * @param linkedIsPlainJson 「埋め込みなし」で実際に書かれる容器がプレーン JSON
 *   （`*.fcsws.json`）か。★サーバの `referenced_bytes` は**参照のみの ZIP
 *   バンドル**（`.facsws`）の大きさなので、プレーン JSON を書くときに
 *   それを出すと嘘になる（実測 2,274 B に対して実際は 7,813 B だった）。
 *   その場合は deflate しない生の JSON 長 `json_bytes` を使う。
 */
export function pickEstimate(
  res: Record<string, unknown> | null | undefined,
  embed: boolean,
  linkedIsPlainJson = false,
): EstimatePair {
  if (!res || typeof res !== "object") return { embedded: null, linked: null };
  const out: EstimatePair = {
    embedded: numberAt(res, EMBED_KEYS),
    linked: linkedIsPlainJson
      ? (numberAt(res, PLAIN_JSON_KEYS) ?? numberAt(res, LINKED_KEYS))
      : numberAt(res, LINKED_KEYS),
  };
  const plain = numberAt(res, ["bytes", "size", "estimated_bytes"]);
  if (plain != null) {
    if (embed && out.embedded == null) out.embedded = plain;
    if (!embed && out.linked == null) out.linked = plain;
  }
  return out;
}

/** 概算に使うサンプルの寸法。 */
export interface SampleSize {
  n_events: number;
  n_channels: number;
}

/** float32 の1値あたりのバイト数。 */
const BYTES_PER_VALUE = 4;
/** base64 の膨らみ（3byte -> 4文字）。 */
const BASE64_OVERHEAD = 4 / 3;

/**
 * クライアント側の概算（サーバに estimate が無いとき用）。
 *
 * @param samples  各サンプルのイベント数とチャネル数
 * @param docBytes 埋め込みなしの JSON の実サイズ（GET /api/workspace/doc を
 *                 JSON 化した長さ）。分からなければ 0 を渡す。
 */
export function estimateLocally(
  samples: SampleSize[],
  docBytes = 0,
): EstimatePair {
  const linked = Math.max(0, Math.round(docBytes));
  let events = 0;
  for (const s of samples ?? []) {
    const n = Number(s?.n_events);
    const p = Number(s?.n_channels);
    if (!Number.isFinite(n) || !Number.isFinite(p) || n <= 0 || p <= 0) continue;
    events += n * p;
  }
  const embedded = linked + Math.round(events * BYTES_PER_VALUE * BASE64_OVERHEAD);
  return { embedded, linked };
}

/**
 * ダイアログ下段の1行。両方の見積りを必ず並べる（選ばなかった側も見せる）。
 * `approx` なら「約」を付けて概算であることを明示する。
 */
export function estimateLine(pair: EstimatePair, approx: boolean): string {
  const p = approx ? "約 " : "";
  const e = pair.embedded == null ? "—" : p + formatFileSize(pair.embedded);
  const l = pair.linked == null ? "—" : p + formatFileSize(pair.linked);
  return `埋め込みあり ${e} / 埋め込みなし ${l}`;
}
