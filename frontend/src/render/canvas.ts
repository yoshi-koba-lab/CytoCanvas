/**
 * 格子（bins²）を、点の絵にする。
 *
 * サーバは件数か密度の順位の格子を返すだけで、色と点の大きさはここで決める。
 *
 * ビン座標の約束（bin2d: `idx = ix*bins + iy`）:
 *   - グリッドの1次元 index = ix * bins + iy
 *   - ix = x ビン（左→右）、iy = y ビン（下→上）
 *   - 画像は左上原点なので row = bins-1-iy、col = ix
 */

/** 点で描くマスの組。 */
export interface Dots {
  /** マスの番号（ix * bins + iy）。後のものほど上に重なる。 */
  cells: ArrayLike<number>;
  /** 1色（#rrggbb）か、マスごとの段（0..255）と、段の色（256 × RGB）。 */
  color: string | { step: ArrayLike<number>; lut: Uint8Array };
  /** もとの細胞の数。点の大きさを決める。 */
  n: number;
}

const packed = (r: number, g: number, b: number) => ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;

/** 組の k 番目の色（0xAABBGGRR）。 */
function colorOf({ color }: Dots): (k: number) => number {
  if (typeof color !== "string") {
    const { step, lut } = color;
    const table = Uint32Array.from({ length: 256 }, (_, s) => packed(lut[3 * s]!, lut[3 * s + 1]!, lut[3 * s + 2]!));
    return (k) => table[step[k]!]!;
  }
  const v = parseInt(color.slice(1), 16);
  const one = packed(v >> 16, (v >> 8) & 255, v & 255);
  return () => one;
}

/**
 * 細胞のいるマスの中心に点を置いた画素。後の組ほど上に重なる。
 * 点の大きさは、図の広さと細胞の数で決める（混んでいるほど小さく）。マスの間に隙間は作らない。
 * `fine` は 1 CSS px あたりの画素数。
 */
export function dotImage(
  ctx: CanvasRenderingContext2D, bins: number, groups: readonly Dots[], W: number, H: number, fine: number,
): ImageData {
  const img = ctx.createImageData(W, H);
  const px = new Uint32Array(img.data.buffer);
  for (const g of groups) {
    const css = Math.min(2.4, Math.max(1, (0.45 * W) / fine / Math.sqrt(Math.max(g.n, 1))));
    const side = Math.max(Math.round(css * fine), Math.ceil(W / bins));
    const at = colorOf(g);
    for (let k = 0; k < g.cells.length; k++) {
      const iy = g.cells[k]! % bins;
      const ix = (g.cells[k]! - iy) / bins;
      const x = Math.round(((ix + 0.5) * W) / bins - side / 2);
      const y = Math.round(((bins - iy - 0.5) * H) / bins - side / 2);
      const color = at(k);
      for (let v = Math.max(0, y); v < Math.min(H, y + side); v++)
        for (let u = Math.max(0, x); u < Math.min(W, x + side); u++) px[v * W + u] = color;
    }
  }
  return img;
}

/** 細胞のいるマス。 */
export function filledCells(counts: ArrayLike<number>): number[] {
  const cells: number[] = [];
  for (let i = 0; i < counts.length; i++) if (counts[i]) cells.push(i);
  return cells;
}

const stepOf = (v: number) => Math.round(Math.min(v, 1) * 255);

/** 密度図。順位（0..1）の低い順に並べ、濃いところを上に重ねる。 */
export function densityDots(rank: ArrayLike<number>, lut: Uint8Array, n: number): Dots {
  const at = new Uint32Array(257);
  for (let i = 0; i < rank.length; i++) if (rank[i]! > 0) at[stepOf(rank[i]!) + 1]!++;
  for (let s = 0; s < 256; s++) at[s + 1]! += at[s]!;
  const cells = new Uint32Array(at[256]!);
  const step = new Uint8Array(cells.length);
  for (let i = 0; i < rank.length; i++) {
    if (!(rank[i]! > 0)) continue;
    const s = stepOf(rank[i]!);
    step[at[s]!] = s;
    cells[at[s]!++] = i;
  }
  return { cells, color: { step, lut }, n };
}

/** 値で色を付けた点。★値の高い細胞を上に集めない（多く見えてしまう）。格子の順のまま重ねる。 */
export function valueDots(value: ArrayLike<number>, lut: Uint8Array, n: number): Dots {
  const cells = filledCells(value);
  return { cells, color: { step: Uint8Array.from(cells, (i) => stepOf(value[i]!)), lut }, n };
}

/** 画面の canvas いっぱいに点を描く。 */
export function paintDots(ctx: CanvasRenderingContext2D, bins: number, groups: readonly Dots[]): void {
  const { width: W, height: H, style } = ctx.canvas;
  const css = parseFloat(style.width || "");
  ctx.putImageData(dotImage(ctx, bins, groups, W, H, css > 0 ? W / css : 1), 0, 0);
}

// ---------------------------------------------------------------------------
// canvas
// ---------------------------------------------------------------------------

/**
 * devicePixelRatio を考慮して canvas の実解像度を合わせる。
 * 返り値は ctx（スケール済み）。
 */
export function fitCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
  dpr = window.devicePixelRatio || 1,
): CanvasRenderingContext2D | null {
  const w = Math.max(1, Math.round(cssW * dpr));
  const h = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  return canvas.getContext("2d");
}
