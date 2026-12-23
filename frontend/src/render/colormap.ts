/**
 * 密度ランク -> 色。
 *
 * サーバは密度を equal-area（パーセンタイル）写像した **ランク** [0,1] で返す
 * （線形写像だと最頻集団だけ赤で他が全部青になる）。ここでは
 * ランクを色に写すだけで、非線形化は一切かけない。
 *
 * ★色付けをクライアントでやる理由: カラーマップ変更で
 *   サーバ往復させないため。グリッドは1回取れば色は何度でも変えられる。
 *
 * ★ランク 0 は「データ無し（背景）」。サーバの density_rank が support 外に
 *   0.0 を入れ、データのあるビンは (0, 1] を取る。よって 0 は透明にする
 *   （背景 dark のときだけ黒で塗る。下の {@link Background} を見よ）。
 *
 * ---------------------------------------------------------------------------
 * ★配色の定義は **shared/colormaps.json が唯一の出所**。
 *   フロント（この画面の canvas）とバックエンド（/api/export/png,
 *   /api/export/page の Pillow 合成）が同じ JSON の LUT を読むことで、
 *   画面と書き出しの色が一致することを保証する。
 *   ここでアンカーを書いて補間してはいけない（二重管理になり必ずズレる）。
 *   JSON は 256エントリ × RGB の uint8 を base64 で持つ。
 * ---------------------------------------------------------------------------
 */
import COLORMAP_DATA from "../../../shared/colormaps.json";

/** プロットの背景（密度のデータ無しのビンの色。散布・等高線・ヒストグラムにも効く）。 */
export type Background = "light" | "dark";

/** 配色 id。★union は JSON から導出する（ハードコードしない）。 */
export type Colormap = keyof typeof COLORMAP_DATA.maps;

export interface ColormapInfo {
  id: Colormap;
  /** UI に出す名前（日本語）。 */
  label: string;
  /** 説明（ドロップダウン / ツールチップ）。 */
  desc: string;
  /** この配色の推奨背景。 */
  bg: Background;
}

interface RawDef {
  label: string;
  desc: string;
  bg: string;
  lut: string;
}

const RAW_MAPS = COLORMAP_DATA.maps as unknown as Record<string, RawDef>;

/** JSON の並び順。maps に無い id は落とす（JSON が壊れても画面は出す）。 */
export const COLORMAPS: Colormap[] = (COLORMAP_DATA.order as string[]).filter(
  (id) => id in RAW_MAPS,
) as Colormap[];

export const DEFAULT_COLORMAP: Colormap = (
  COLORMAPS.includes("flowjo" as Colormap) ? "flowjo" : COLORMAPS[0]
) as Colormap;

export const DEFAULT_BACKGROUND: Background = "light";

function isColormap(id: string | null | undefined): id is Colormap {
  return !!id && id in RAW_MAPS;
}

/** 未知の id は既定（flowjo）に落とす。ワークスペース JSON が古くても壊れない。 */
export function normalizeColormap(id: string | null | undefined): Colormap {
  return isColormap(id) ? id : DEFAULT_COLORMAP;
}

export function colormapInfo(cmap: string | null | undefined): ColormapInfo {
  const id = normalizeColormap(cmap);
  const def = RAW_MAPS[id];
  return {
    id,
    label: def.label || id,
    desc: def.desc || "",
    bg: def.bg === "dark" ? "dark" : "light",
  };
}

/** 配色ごとの推奨背景（JSON の bg）。配色を変えたときに自動で当てる。 */
export function recommendedBackground(cmap: string | null | undefined): Background {
  return colormapInfo(cmap).bg;
}

export function backgroundCss(bg: Background): string {
  return bg === "dark" ? "#000000" : "#ffffff";
}

/** 背景の上に載せる文字・線の色（ゲート名のハロー等）。 */
export function backgroundInk(bg: Background): string {
  return bg === "dark" ? "#f2f2f2" : "#141414";
}

/**
 * ゲートの線と名前の色。ゲートの色は濃い色ばかりで、黒い背景には沈むので、
 * 黒の上では色相を変えずに明るくする。
 */
export function gateInk(color: string, bg: Background): string {
  const m = bg === "dark" && /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const c = [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16) + 1);
  const k = 176 / Math.max(...c);
  return "#" + c.map((v) => Math.round(v * k + 64).toString(16).padStart(2, "0")).join("");
}

/**
 * データそのものを描く線と点の色（散布・等高線・ヒストグラム・外れ値）。
 *
 * ★背景（白 / 黒）は**プロットの種別を問わず**効く。インクを背景ごとに
 *   持たないと、黒背景の散布図が黒い点で描かれて何も見えなくなる
 *   （以前はそれを避けるために、黒を密度プロットにしか効かせていなかった）。
 * ★UI テーマのトークン（--text など）から取ってはいけない。プロットの背景は
 *   テーマとは別のユーザー設定なので、暗い UI ＋ 白背景のプロットで
 *   白い点が白地に消える。
 * ★黒背景の色は白背景の色の**明度だけを反転**したもの（等高線とヒストグラムは
 *   同じ青の系統のまま明るくする）。背景を切り替えても「どの線が何か」が
 *   変わって見えないようにするため。
 */
export interface PlotInk {
  /** 散布（ドット）プロットの点。 */
  dot: string;
  /** 等高線。 */
  contour: string;
  /** ヒストグラムの塗り。 */
  histFill: string;
  /** ヒストグラムの外形線。 */
  histStroke: string;
}

const PLOT_INK: Record<Background, Readonly<PlotInk>> = {
  light: Object.freeze({
    dot: "#1b1b1b",
    contour: "#1f4e79",
    histFill: "rgba(31, 78, 121, 0.35)",
    histStroke: "#1f4e79",
  }),
  dark: Object.freeze({
    dot: "#e4e4e4",
    contour: "#8dbbe8",
    histFill: "rgba(141, 187, 232, 0.35)",
    histStroke: "#8dbbe8",
  }),
};

/**
 * 背景に合わせたインク。★同じ背景には**同じオブジェクト**を返す
 * （描画 effect の依存に入れても、背景が変わらない限り描き直しを起こさない）。
 */
export function plotInk(bg: Background): Readonly<PlotInk> {
  return PLOT_INK[bg === "dark" ? "dark" : "light"];
}

/** ほかのものを重ねたときの、土台の色。重ねた色が目立つように、色味を抜く。 */
export const neutralInk = (bg: Background): string => (bg === "dark" ? "#6d737b" : "#9aa0a8");

/**
 * 当てはめた集団の色。細胞周期は、色覚の違いがあっても見分けられる3色。分裂回数は1つの色の
 * 濃淡で、回数が多い（色素が薄い）ほど背景に近づく。
 */
const FIT_INK: Record<Background, Readonly<Record<string, string>>> = {
  light: {
    g1: "#257de0", s: "#f47230", g2m: "#00b894",
    0: "#012956", 1: "#013872", 2: "#01488f", 3: "#0258ad", 4: "#1e6bc2", 5: "#337ed7", 6: "#4791ec", 7: "#5ca5ff", 8: "#83b9fe",
  },
  dark: {
    g1: "#338ced", s: "#e76624", g2m: "#00a888",
    0: "#dfedff", 1: "#bdd9fe", 2: "#9ac6fe", 3: "#75b2ff", 4: "#539df9", 5: "#3f89e3", 6: "#2a76ce", 7: "#1262b9", 8: "#03519f",
  },
};

/** @param part 集団の名前（backend/core/fits.py の parts） */
export const fitInk = (part: string, bg: Background): string => FIT_INK[bg === "dark" ? "dark" : "light"][part] ?? neutralInk(bg);

/** 土台の密度の色（薄い → 濃い）。 */
export function neutralLUT(bg: Background): Uint8Array {
  const [from, to] = bg === "dark" ? [48, 150] : [214, 104];
  return Uint8Array.from({ length: LUT_BYTES }, (_, i) =>
    Math.round(from + ((to - from) * Math.floor(i / 3)) / (LUT_SIZE - 1)) + (i % 3) * 3);
}

const LUT_SIZE = 256;
const LUT_BYTES = LUT_SIZE * 3;

/** base64 -> Uint8Array（atob は Node 16+ / 全ブラウザにある）。 */
function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const lutCache = new Map<string, Uint8Array>();

/**
 * (LUT_SIZE * 3) uint8 のテーブル。**JSON の base64 をそのまま展開する**
 * （補間しない = バックエンドと1バイトも違わない）。
 *
 * @param reverse 逆順にする（実質 2 倍の配色数になる）
 */
export function colormapLUT(cmap: Colormap, reverse = false): Uint8Array {
  const id = normalizeColormap(cmap);
  const key = reverse ? `${id}!r` : id;
  const hit = lutCache.get(key);
  if (hit) return hit;

  let lut = decodeBase64(RAW_MAPS[id].lut);
  if (lut.length !== LUT_BYTES) {
    throw new Error(
      `配色 ${id} の LUT が ${lut.length} バイト（${LUT_BYTES} のはず）。` +
        "shared/colormaps.json を作り直してください。",
    );
  }
  if (reverse) {
    const rev = new Uint8Array(LUT_BYTES);
    for (let i = 0; i < LUT_SIZE; i++) {
      const j = LUT_SIZE - 1 - i;
      rev[i * 3] = lut[j * 3];
      rev[i * 3 + 1] = lut[j * 3 + 1];
      rev[i * 3 + 2] = lut[j * 3 + 2];
    }
    lut = rev;
  }
  lutCache.set(key, lut);
  return lut;
}

/** CSS 色文字列（凡例やプレビュー用）。`t` は [0,1]。 */
export function colormapCss(cmap: Colormap, t: number, reverse = false): string {
  const lut = colormapLUT(cmap, reverse);
  const i = Math.max(0, Math.min(LUT_SIZE - 1, Math.round(t * (LUT_SIZE - 1))));
  return `rgb(${lut[i * 3]}, ${lut[i * 3 + 1]}, ${lut[i * 3 + 2]})`;
}

/**
 * `linear-gradient(...)` 文字列。UI のプレビュー帯に使う
 * （<select> の <option> には色が出せないので、帯を別に描く）。
 */
export function colormapGradient(
  cmap: Colormap,
  reverse = false,
  stops = 17,
): string {
  const n = Math.max(2, stops);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    parts.push(`${colormapCss(cmap, t, reverse)} ${(t * 100).toFixed(1)}%`);
  }
  return `linear-gradient(to right, ${parts.join(", ")})`;
}

/** ドロップダウンに出す一覧（JSON の order 順）。 */
export const COLORMAP_LIST: ColormapInfo[] = COLORMAPS.map((id) =>
  colormapInfo(id),
);
