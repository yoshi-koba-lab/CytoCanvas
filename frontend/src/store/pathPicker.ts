/**
 * 場所ピッカー（components/PathPicker.tsx）の「計算する部分」だけを集めた
 * 純関数モジュール。
 *
 * ★React に依存するコンポーネントは vitest（node 環境 / `src/**\/*.test.ts`）
 *   から読めないので、パスの分解・組み立て・表示整形はここに置いてテストする
 *   （store/workspaceSave.ts と同じ方針）。
 *
 * ★パス区切りは `/` 固定（このアプリは macOS ローカル専用）。
 */

/** 末尾の `/` を落とす（ルート `/` だけは残す）。 */
export function stripTrailingSlash(path: string): string {
  const p = String(path ?? "").trim();
  if (p.length > 1 && p.endsWith("/")) return p.replace(/\/+$/, "") || "/";
  return p;
}

/** 親ディレクトリ。`/a/b/c` → `/a/b`。親が無ければ空文字。 */
export function dirOf(path: string): string {
  const p = stripTrailingSlash(path);
  if (!p || p === "/") return "";
  const i = p.lastIndexOf("/");
  if (i < 0) return "";
  return i === 0 ? "/" : p.slice(0, i);
}

/** 末尾の名前。`/a/b/c.fcs` → `c.fcs`。 */
export function baseOf(path: string): string {
  const p = stripTrailingSlash(path);
  if (!p || p === "/") return p;
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

/**
 * サーバがそのまま解釈できるパスか。相対パスはサーバの作業フォルダを基準に
 * 解決されてしまうので、画面からは渡さない（`~` はサーバが展開する）。
 */
export function isAbsolutePath(path: string): boolean {
  const p = String(path ?? "").trim();
  return p.startsWith("/") || p === "~" || p.startsWith("~/");
}

/** ディレクトリとファイル名を繋ぐ。`/` の重複を作らない。 */
export function joinPath(dir: string, name: string): string {
  const d = stripTrailingSlash(dir);
  const n = String(name ?? "").trim();
  if (!n) return "";
  if (n.startsWith("/")) return n;          // 絶対パスを打たれたらそれを優先
  if (!d) return n;
  return d === "/" ? `/${n}` : `${d}/${n}`;
}

/**
 * 「そのパスはファイルか」の当て推量。拡張子（末尾の `.xxx`）があればファイル。
 * ★ピッカーを開いたときにどこから見せるかを決めるためだけに使う。判定を
 *   外しても、サーバの一覧が 400 NOT_A_DIRECTORY を返して直せる。
 */
export function looksLikeFile(path: string): boolean {
  const b = baseOf(path);
  return /\.[A-Za-z0-9]{1,10}$/.test(b);
}

/** ピッカーを開いたときの出発ディレクトリ。 */
export function startDirFor(path: string): string {
  const p = stripTrailingSlash(path);
  if (!p) return "";
  return looksLikeFile(p) ? dirOf(p) : p;
}

/** パンくず。`/a/b` → [`/`, `/a`, `/a/b`]。 */
export function crumbs(path: string): { label: string; path: string }[] {
  const p = stripTrailingSlash(path);
  if (!p || !p.startsWith("/")) return p ? [{ label: p, path: p }] : [];
  const out = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of p.split("/")) {
    if (!part) continue;
    acc += `/${part}`;
    out.push({ label: part, path: acc });
  }
  return out;
}

/**
 * 長いパスを1行に収める表記。`/Volumes/DATA/experiment_001/sub` →
 * `…/experiment_001/sub`。
 *
 * ★CSS の `direction: rtl` で末尾を残す手は使わない。先頭の `/` が末尾に
 *   回り込んで `Volumes/DATA/experiment_001/` のような**嘘のパス**に見えるため。
 */
export function shortPath(path: string, max = 34): string {
  const p = stripTrailingSlash(path);
  if (p.length <= max) return p;
  const parts = p.split("/").filter(Boolean);
  let out = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const next = `/${parts.slice(i).join("/")}`;
    if (next.length > max && out) break;
    out = next;
  }
  return `…${out || `/${parts[parts.length - 1] ?? ""}`}`;
}

/** 拡張子が一致するか（`exts` は小文字・ドット付き）。空なら全部通す。 */
export function matchesExt(name: string, exts?: string[]): boolean {
  if (!exts || !exts.length) return true;
  const n = String(name ?? "").toLowerCase();
  return exts.some((e) => n.endsWith(e.toLowerCase()));
}

/** 一覧に出すサイズ表記。ディレクトリ（null）は空欄。 */
export function sizeText(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(Number(n)) || Number(n) < 0) return "";
  const v = Number(n);
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

/** 更新時刻（サーバは UNIX 秒）。不明なら空欄。 */
export function mtimeText(t: number | null | undefined): string {
  if (t == null || !Number.isFinite(Number(t))) return "";
  const d = new Date(Number(t) * 1000);
  if (Number.isNaN(d.getTime())) return "";
  const p2 = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 出発点のグループ見出し（kind → 見出し）。 */
export const ROOT_GROUPS: { kind: string[]; label: string }[] = [
  { kind: ["recent"], label: "最近使った場所" },
  { kind: ["volume"], label: "ボリューム" },
  { kind: ["home", "desktop", "documents"], label: "よく使う場所" },
];

/** kind の並び順（roots をグループに割り振る）。 */
export function groupOf(kind: string): string {
  for (const g of ROOT_GROUPS) if (g.kind.includes(kind)) return g.label;
  return "その他";
}
