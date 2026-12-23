/**
 * ワークシートのファイル名と大きさの扱い（画面に依存しない部分）。
 *
 * ★拡張子はサーバと合わせること（backend/core/bundle.py）:
 *   FCS の中身も入れる = ZIP の `.facsws` / 入れない = JSON の `.fcsws.json`
 */
export const WS_SUFFIX = ".fcsws.json";
export const WS_BUNDLE_SUFFIX = ".facsws";

const ANY_SUFFIX = /\.(facsws|fcsws\.json|json)$/i;

/**
 * 保存先のパスを整える。拡張子が無ければ付ける（書いてあればそれを尊重する）。
 * 空は空のまま返す。
 */
export function normalizeWsPath(path: string, embed = false): string {
  const p = String(path ?? "").trim();
  if (!p) return "";
  return ANY_SUFFIX.test(p) ? p : p + (embed ? WS_BUNDLE_SUFFIX : WS_SUFFIX);
}

/** 入れ方を切り替えたときに拡張子も合わせる。付いていなければそのまま。 */
export function switchWsSuffix(path: string, embed: boolean): string {
  return path.trim().replace(ANY_SUFFIX, embed ? WS_BUNDLE_SUFFIX : WS_SUFFIX);
}

/** ファイルの大きさ（1024 区切り）。分からなければ「—」。 */
export function formatFileSize(n: number | null | undefined): string {
  // ★Number(null) は 0 なので先に弾く（「不明」を 0 B と書かない）
  if (n == null) return "—";
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "—";
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}
