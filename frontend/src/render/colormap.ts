/**
 * 密度ランク -> 色（§4.10）。
 *
 * サーバは密度を equal-area（パーセンタイル）写像した **ランク** [0,1] で返す
 * （§8.5 R4: 線形写像だと最頻集団だけ赤で他が全部青になる）。ここでは
 * ランクを色に写すだけで、非線形化は一切かけない。
 *
 * ★色付けをクライアントでやる理由（§8.5 R6）: カラーマップ変更で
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

export const COLORMAP_LABELS: Record<Colormap, string> = Object.fromEntries(
  COLORMAPS.map((id) => [id, RAW_MAPS[id].label || id]),
) as Record<Colormap, string>;

/** 背景の実色（画面の canvas も書き出しもこれで塗る）。 */
export const BACKGROUND_RGB: Record<Background, [number, number, number]> = {
  light: [255, 255, 255],
  dark: [0, 0, 0],
};

export function backgroundCss(bg: Background): string {
  return bg === "dark" ? "#000000" : "#ffffff";
}

/** 背景の上に載せる文字・線の色（ゲート名のハロー等）。 */
export function backgroundInk(bg: Background): string {
  return bg === "dark" ? "#f2f2f2" : "#141414";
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
 * ★外れ値の不透明度（0.72 / 0.78）は、点が密な領域で塊にならないための値。
 *   サーバ（backend/core/binning.py の outlier_color）も背景の明るさで
 *   同じ向きに反転する。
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
  /** 密度プロットに重ねる外れ値の点。 */
  outlier: string;
}

const PLOT_INK: Record<Background, Readonly<PlotInk>> = {
  light: Object.freeze({
    dot: "#1b1b1b",
    contour: "#1f4e79",
    histFill: "rgba(31, 78, 121, 0.35)",
    histStroke: "#1f4e79",
    outlier: "rgba(30, 30, 30, 0.72)",
  }),
  dark: Object.freeze({
    dot: "#e4e4e4",
    contour: "#8dbbe8",
    histFill: "rgba(141, 187, 232, 0.35)",
    histStroke: "#8dbbe8",
    outlier: "rgba(238, 238, 238, 0.78)",
  }),
};

/**
 * 背景に合わせたインク。★同じ背景には**同じオブジェクト**を返す
 * （描画 effect の依存に入れても、背景が変わらない限り描き直しを起こさない）。
 */
export function plotInk(bg: Background): Readonly<PlotInk> {
  return PLOT_INK[bg === "dark" ? "dark" : "light"];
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

export interface ColorOptions {
  /** LUT を逆順にする。 */
  reverse?: boolean;
  /**
   * データ無し（rank<=0）のビンの扱い。
   *  - 省略 / "light" … 透明のまま（**現状維持**。白い版面に載せる）
   *  - "dark"          … 不透明の黒で塗る（magma/inferno を黒背景で見せる）
   */
  background?: Background;
}

/**
 * ランク配列を RGBA バッファに焼く（ImageData を作らない下位関数）。
 *
 * `transpose=true` のとき入力は **サーバ配置**（row-major で
 * `index = ix * bins + iy`、ix が x ビン・iy が y ビンで y は上向き）と解釈し、
 * 画像配置（左上原点・y 下向き）に直しながら書き込む。bin2d が
 * `idx = ix*bins + iy` で作るのでこの向きになる（§4.6）。
 */
export function applyColormapToBuffer(
  rank: Float32Array,
  w: number,
  h: number,
  cmap: Colormap,
  opts: {
    transpose?: boolean;
    out?: Uint8ClampedArray<ArrayBuffer>;
  } & ColorOptions = {},
): Uint8ClampedArray<ArrayBuffer> {
  const lut = colormapLUT(cmap, opts.reverse ?? false);
  const out = opts.out ?? new Uint8ClampedArray(new ArrayBuffer(w * h * 4));
  const transpose = opts.transpose ?? false;
  const last = LUT_SIZE - 1;
  // ★背景を焼き込むのは dark のときだけ。light は従来どおり透明にする
  //   （既存の書き出し・画面と1画素も変わらないようにするため）。
  const dark = opts.background === "dark";
  const bg = dark ? BACKGROUND_RGB.dark : ([0, 0, 0] as [number, number, number]);
  const bgA = dark ? 255 : 0;
  for (let row = 0; row < h; row++) {
    for (let col = 0; col < w; col++) {
      const src = transpose ? col * h + (h - 1 - row) : row * w + col;
      const v = rank[src];
      const o = (row * w + col) * 4;
      if (!(v > 0)) {
        out[o] = bg[0];
        out[o + 1] = bg[1];
        out[o + 2] = bg[2];
        out[o + 3] = bgA;
        continue;
      }
      // ★ランク -> LUT 添字の丸めは **Python 側 (np.rint) と厳密に同じ**にする。
      //   ここを切り捨て (`i | 0`) にすると、LUT が1バイトも違わなくても
      //   画面と書き出しで色がずれる（実測: 量子化ランク 65536 点のうち
      //   32,640 点 = 49.8% が不一致、最大 8/255 ずれた。turbo が最悪）。
      //   np.rint は half-to-even なので、ちょうど .5 のときだけ偶数側へ倒す。
      const f = (v >= 1 ? 1 : v) * last;
      let i = Math.round(f);
      if (i - f === 0.5 && (i & 1) === 1) i -= 1;
      out[o] = lut[i * 3];
      out[o + 1] = lut[i * 3 + 1];
      out[o + 2] = lut[i * 3 + 2];
      out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * ★§4.10 の契約関数。`rank` は **画像配置**（row-major、row 0 が上端）。
 * サーバ配置のグリッドから直接作るときは {@link rankGridToImageData} を使う。
 */
export function applyColormap(
  rank: Float32Array,
  w: number,
  h: number,
  cmap: Colormap,
  opts: ColorOptions = {},
): ImageData {
  const buf = applyColormapToBuffer(rank, w, h, cmap, opts);
  return new ImageData(buf, w, h);
}

/**
 * サーバ配置（`ix*bins + iy`、y 上向き）のランクグリッドから
 * そのまま ImageData を作る。転置と上下反転を色付けと同じ1パスで済ませる。
 */
export function rankGridToImageData(
  rank: Float32Array,
  bins: number,
  cmap: Colormap,
  opts: ColorOptions = {},
): ImageData {
  const buf = applyColormapToBuffer(rank, bins, bins, cmap, {
    ...opts,
    transpose: true,
  });
  return new ImageData(buf, bins, bins);
}

/** ドロップダウンに出す一覧（JSON の order 順）。 */
export const COLORMAP_LIST: ColormapInfo[] = COLORMAPS.map((id) =>
  colormapInfo(id),
);
