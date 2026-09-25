/**
 * レイアウト1ページの書き出し（純粋ロジック。React も DOM コンポーネントも触らない）。
 *
 * 「2次元プロットを1ページに並べて、gating して下流を順々に見せる」図
 * （FlowJo のレイアウト／ワークシート相当）を **論文 fig の解像度**で焼く。
 *
 * 2つの出力を同じレイアウト計算から作る:
 *   - PNG: 各タイルの密度 canvas を1枚の大きな canvas に合成する（{@link exportPagePng}）
 *   - SVG: **枠・目盛り・軸ラベル・ゲート輪郭・文字はベクタ**、密度だけ埋め込み PNG
 *          （{@link exportPageSvg}）。Illustrator で線幅や文字を直せる。
 *
 * サーバ側にも同じものがある（POST /api/export/page）。そちらはフロントを開かずに
 * バッチで焼く用。版面定数（余白・文字サイズ・タイル既定寸法・プロットを正方形に
 * する規則）は **shared/axis-ticks.json / shared/page-layout.json** に置き、backend/api/export_page.py と
 * この両方が読む（手で揃えるのをやめた）。
 *
 * 座標の約束:
 *   - ゲート頂点は **analysis space**（§3.1）。display への写像は軸ごとの変換で行う。
 *   - タイルの `source` は **プロット領域そのもの**のラスタ（軸や枠を含まない）。
 *     PlotView が描いている密度 canvas をそのまま渡せる。
 *
 * 依存は render/axis.ts（tick と変換）と api/types.ts（型）だけ。
 */

import type { DisplaySpec, Gate, Tick } from "../api/types";
import type { AxisSpec } from "../render/axis";
import { buildAxisTransform, ticksForDisplayRange } from "../render/axis";
import RENDER_SPEC from "../render/spec.ts";

// ---------------------------------------------------------------------------
// 版面（CSS px。実画素は scale 倍）
//
// ★値は **shared/axis-ticks.json / shared/page-layout.json が唯一の出所**。backend/api/export_page.py も
//   同じものを読む。ここに数値を書き戻すと二重管理になり、片側だけ直した分だけ
//   ブラウザ書き出しとサーバ書き出しの図がズレる（実際にタイル高さ 300 と 316、
//   プロットの正方形化の有無がズレていた）。
// ---------------------------------------------------------------------------
const PAGE = RENDER_SPEC.page_layout;

export const PAD_LEFT = PAGE.pad_left;
export const PAD_RIGHT = PAGE.pad_right;
export const PAD_TOP = PAGE.pad_top;
export const PAD_BOTTOM = PAGE.pad_bottom;
export const SUBTITLE_H = PAGE.subtitle_h;

/** タイル1枚の既定の外形。★高さはサーバの既定と同じ値でなければならない。 */
export const DEFAULT_TILE_WIDTH = PAGE.tile.width;
export const DEFAULT_TILE_HEIGHT = PAGE.tile.height;
const DEFAULT_GAP = PAGE.gap;
const DEFAULT_MARGIN = PAGE.margin;
const MIN_TILE_PX = PAGE.min_tile_px;
/** プロット（軸の内側）を正方形にするか。画面・サーバと揃える不変条件。 */
const PLOT_SQUARE = PAGE.plot_square;

const FS_TITLE = PAGE.font_size.title;
const FS_SUBTITLE = PAGE.font_size.subtitle;
const FS_TICK = PAGE.font_size.tick;
const FS_AXIS = PAGE.font_size.axis;
const FS_STATS = PAGE.font_size.stats;
const FS_GATE = PAGE.font_size.gate;
const FS_PAGE_TITLE = PAGE.font_size.page_title;
const FS_FOOTER = PAGE.font_size.footer;

const INK = "#141414";
const MUTED = "#5f5f5f";
const GATE_DEFAULT = "#d81b60";
/**
 * ★フォント名は **シングルクォート**で囲む。SVG の属性値は `"` で囲むので、
 *   ここに `"` が混ざると属性が壊れる（= XML パースエラーで図が出ない）。
 *   canvas の font プロパティはどちらの引用符でも通るので、SVG に合わせる。
 */
const FONT_STACK =
  "'Helvetica Neue', Helvetica, Arial, 'Hiragino Sans', 'Yu Gothic', sans-serif";

const EDGE_STEPS = 24; // 多角形の1辺を折る数（非線形軸で辺が曲がる）
const ELLIPSE_STEPS = 96;
const BIG = 1e300; // 区間・四分割の「無限遠」

// ---------------------------------------------------------------------------
// 入力の型
// ---------------------------------------------------------------------------
/** タイルの1軸。`range` は **display space**（GridResponse.x_range と同じ）。 */
export interface TileAxis {
  channel: string;
  /** 軸ラベル。省略時は channel。 */
  label?: string;
  display: DisplaySpec;
  range: [number, number];
  /** サーバが返した目盛り。省略時は render/axis.ts で計算する。 */
  ticks?: (Tick & { minor?: boolean })[];
}

/** 密度ラスタとして渡せるもの。 */
export type TileRaster =
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | ImageData
  | null;

export interface PageTile {
  /** プロット領域のラスタ（軸・枠は含まない）。null なら枠だけ描く。 */
  source: TileRaster;
  x: TileAxis;
  y: TileAxis;
  title?: string;
  subtitle?: string;
  /** プロット右上に重ねる行（"n = 3,149" / "81.4% of Cells" など）。 */
  stats?: string[];
  /** 輪郭を描くゲート（analysis space）。この2軸に載らないものは黙って捨てる。 */
  gates?: Gate[];
  /** gate.id → ラベル。省略時は gate.name。 */
  gateLabels?: Record<string, string>;
  /** gate.id → 色。省略時は gate.color → 既定色。 */
  gateColors?: Record<string, string>;
  /** 前のタイルからこのタイルへ矢印を引く（gating の流れ）。 */
  arrowFromPrev?: boolean;
  /**
   * プロット領域が暗い（背景 dark。種別を問わない）。
   * ★`source` のラスタ側で黒く塗ってあるので、ここでは
   *   **文字の袋（halo）と統計の文字色だけ**を反転する。
   */
  darkPlot?: boolean;
}

export interface PageOptions {
  cols?: number;
  /** タイル1枚の外形（CSS px）。プロット領域はここから余白を引いた残り。 */
  tileWidth?: number;
  tileHeight?: number;
  /** 出力倍率。1x / 2x / 4x。 */
  scale?: number;
  title?: string;
  footer?: string;
  gap?: number;
  margin?: number;
  background?: string;
  /** タイル間の矢印を描くか（既定 true。tile.arrowFromPrev が優先）。 */
  arrows?: boolean;
  /** 目盛りラベルを ASCII に落とす（PNG 用の予備。既定 false）。 */
  plainTickLabels?: boolean;
}

// ---------------------------------------------------------------------------
// レイアウト計算（DOM を触らない = Node でもテストできる）
// ---------------------------------------------------------------------------
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TileLayout {
  /** タイル外枠（実画素）。 */
  box: Box;
  /** プロット領域（実画素）。 */
  plot: Box;
}

export interface PageLayout {
  width: number;
  height: number;
  scale: number;
  cols: number;
  rows: number;
  margin: number;
  gap: number;
  /** 副題の有無をページ全体で揃えた上余白（CSS px）。 */
  padTop: number;
  titleY: number;
  footerY: number;
  tiles: TileLayout[];
}

function opt<T>(v: T | undefined, d: T): T {
  return v === undefined || v === null ? d : v;
}

/** タイル数と寸法からページの版面を決める。純粋関数。 */
export function computePageLayout(
  tiles: Pick<PageTile, "subtitle">[],
  options: PageOptions = {},
): PageLayout {
  const n = tiles.length;
  if (n < 1) throw new Error("タイルが1枚もありません。");
  const S = Math.max(0.5, Math.min(8, opt(options.scale, 2)));
  const cols = Math.max(1, Math.min(Math.round(opt(options.cols, 2)), n));
  const rows = Math.ceil(n / cols);

  // ★下限は **未スケール**の値で見る（サーバの tile_width/tile_height の検査と同じ）
  const tileW = opt(options.tileWidth, DEFAULT_TILE_WIDTH);
  const tileH = opt(options.tileHeight, DEFAULT_TILE_HEIGHT);
  if (tileW < MIN_TILE_PX || tileH < MIN_TILE_PX) {
    throw new Error(
      `tileWidth / tileHeight が小さすぎます（${MIN_TILE_PX} 以上）。`,
    );
  }
  const tw = tileW * S;
  const th = tileH * S;
  const gap = opt(options.gap, DEFAULT_GAP) * S;
  const margin = opt(options.margin, DEFAULT_MARGIN) * S;
  const titleH = options.title ? (FS_PAGE_TITLE + 12) * S : 0;
  const footerH = options.footer ? (FS_FOOTER + 10) * S : 0;

  // ★副題の有無でプロット高さが変わるとタイルが揃わない。ページ全体で揃える。
  const padTop = PAD_TOP + (tiles.some((t) => t.subtitle) ? SUBTITLE_H : 0);

  const width = Math.round(margin * 2 + cols * tw + (cols - 1) * gap);
  const height = Math.round(
    margin * 2 + titleH + rows * th + (rows - 1) * gap + footerH,
  );

  const out: TileLayout[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const box: Box = {
      x: margin + c * (tw + gap),
      y: margin + titleH + r * (th + gap),
      w: tw,
      h: th,
    };
    // ★プロット（軸の内側）は常に**正方形**で、余った側は中央に寄せる。
    //   画面（PlotView の side = min(availW, availH)）とサーバ（_draw_tile）が
    //   両方これ。ここだけ余白いっぱいの長方形にしていたので、ブラウザから出した
    //   PNG/SVG だけプロットが横に伸びていた（320x300・副題ありで 254x225）。
    //   PNG/SVG は PDF が使えないときの自動フォールバックでもあるため、
    //   同じ図が経路によって違う形で出ていた。
    const availW = box.w - (PAD_LEFT + PAD_RIGHT) * S;
    const availH = box.h - (padTop + PAD_BOTTOM) * S;
    const side = Math.min(availW, availH);
    const plot: Box = PLOT_SQUARE
      ? {
          x: box.x + PAD_LEFT * S + (availW - side) / 2,
          y: box.y + padTop * S + (availH - side) / 2,
          w: side,
          h: side,
        }
      : { x: box.x + PAD_LEFT * S, y: box.y + padTop * S, w: availW, h: availH };
    if (plot.w < 30 || plot.h < 30) {
      throw new Error(
        `タイルが小さすぎます（プロット領域 ${Math.round(plot.w)}x${Math.round(
          plot.h,
        )}px）。tileWidth / tileHeight を大きくしてください。`,
      );
    }
    out.push({ box, plot });
  }
  return {
    width,
    height,
    scale: S,
    cols,
    rows,
    margin,
    gap,
    padTop,
    titleY: margin * 0.6,
    footerY: height - margin * 0.6,
    tiles: out,
  };
}

// ---------------------------------------------------------------------------
// ゲート → 折れ線（analysis space）。backend の _gate_paths と同じ規則。
// ---------------------------------------------------------------------------
export type GatePathKind = "closed" | "open";

export interface GatePath {
  kind: GatePathKind;
  pts: [number, number][];
}

function num(v: unknown): number | null {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function edge(
  p: [number, number],
  q: [number, number],
  steps: number,
): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < steps; i++) {
    const t = i / steps;
    out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
  }
  return out;
}

function rectBounds(g: Gate): [number, number, number, number] | null {
  const a = num(g.xmin);
  const b = num(g.xmax);
  const c = num(g.ymin);
  const d = num(g.ymax);
  if (a !== null && b !== null && c !== null && d !== null) return [a, b, c, d];
  const v = g.vertices;
  if (v && v.length >= 2) {
    const xs = v.map((p) => p[0]);
    const ys = v.map((p) => p[1]);
    return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  }
  return null;
}

/**
 * ゲートをこの2軸の analysis space 折れ線に落とす。描けないなら空配列。
 * チャネルの並びがプロットと逆なら入れ替える（FlowJo と同じ挙動）。
 */
export function gatePolylines(gate: Gate, xch: string, ych: string): GatePath[] {
  const type = String(gate.type ?? "").toLowerCase();
  const ch = (gate.channels ?? []).map(String);
  if (type === "boolean") return [];

  if (type === "range") {
    if (!ch.length) return [];
    const lo = num(gate.lo);
    const hi = num(gate.hi);
    const out: GatePath[] = [];
    for (const v of [lo, hi]) {
      if (v === null) continue;
      if (ch[0] === xch) out.push({ kind: "open", pts: [[v, -BIG], [v, BIG]] });
      else if (ch[0] === ych)
        out.push({ kind: "open", pts: [[-BIG, v], [BIG, v]] });
    }
    return out;
  }

  if (ch.length < 2) return [];
  let swap: boolean;
  if (ch[0] === xch && ch[1] === ych) swap = false;
  else if (ch[0] === ych && ch[1] === xch) swap = true;
  else return [];
  const xy = (a: number, b: number): [number, number] =>
    swap ? [b, a] : [a, b];

  if (type === "quadrant") {
    const xs = num(gate.xsplit);
    const ys = num(gate.ysplit);
    if (xs === null || ys === null) return [];
    const [cx, cy] = xy(xs, ys);
    return [
      { kind: "open", pts: [[cx, -BIG], [cx, BIG]] },
      { kind: "open", pts: [[-BIG, cy], [BIG, cy]] },
    ];
  }

  if (type === "rect") {
    const b = rectBounds(gate);
    if (!b) return [];
    const corners: [number, number][] = [
      xy(b[0], b[2]),
      xy(b[1], b[2]),
      xy(b[1], b[3]),
      xy(b[0], b[3]),
    ];
    let pts: [number, number][] = [];
    for (let i = 0; i < 4; i++) {
      pts = pts.concat(edge(corners[i], corners[(i + 1) % 4], EDGE_STEPS));
    }
    return [{ kind: "closed", pts }];
  }

  if (type === "polygon") {
    const v = gate.vertices;
    if (!v || v.length < 3) return [];
    const raw = v.map((p) => xy(Number(p[0]), Number(p[1])));
    // ★`corners` を持つ多角形は「画面上の直線」として引かれており、頂点が
    //   すでに十分細かい（GateLayer の直線化）。ここで更に 24 分割すると
    //   点数が 24 倍になるだけで形は変わらないので、そのまま繋ぐ。
    const dense = Array.isArray((gate as { corners?: unknown }).corners);
    const steps = dense ? 1 : EDGE_STEPS;
    let pts: [number, number][] = [];
    for (let i = 0; i < raw.length; i++) {
      pts = pts.concat(edge(raw[i], raw[(i + 1) % raw.length], steps));
    }
    return [{ kind: "closed", pts }];
  }

  if (type === "ellipse") {
    const cx = num(gate.cx);
    const cy = num(gate.cy);
    const rx = num(gate.rx);
    const ry = num(gate.ry);
    if (cx === null || cy === null || rx === null || ry === null) return [];
    const a = num(gate.angle_rad) ?? 0;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const pts: [number, number][] = [];
    for (let i = 0; i < ELLIPSE_STEPS; i++) {
      const t = (2 * Math.PI * i) / ELLIPSE_STEPS;
      const u = rx * Math.cos(t);
      const w = ry * Math.sin(t);
      pts.push(xy(cx + u * ca - w * sa, cy + u * sa + w * ca));
    }
    return [{ kind: "closed", pts }];
  }
  return [];
}

/**
 * 十字を引く担当（四分割グループごとに1枚）。
 *
 * ★四分割は Q1..Q4 の4ゲートで1つの十字を表す（§5.3）。全員に十字を引かせると
 *   同じ線が4本重なり、画面より線が太く見え、SVG/PDF の path も4倍になる。
 *   画面（components/GateLayer.tsx の crossOwners）と**同じ規則**で担当を決める:
 *   `quadrant_group` で束ね、印の無い旧データ・取込ゲートは1枚で1つの十字として
 *   扱い（束ねる根拠が無いものを束ねると別々の十字が1本しか出ない）、
 *   担当は与えられた並びの**先頭**の1枚。
 */
export function quadrantCrossOwners(gates: Gate[]): Set<string> {
  const own = new Map<string, string>();
  for (const g of gates) {
    if (String(g.type ?? "").toLowerCase() !== "quadrant") continue;
    const raw = (g as { quadrant_group?: unknown }).quadrant_group;
    const key = typeof raw === "string" && raw ? raw : `solo:${g.id}`;
    if (!own.has(key)) own.set(key, g.id);
  }
  return new Set(own.values());
}

// ---------------------------------------------------------------------------
// analysis space → 画素
// ---------------------------------------------------------------------------
export interface TileProjection {
  /** analysis space の (x, y) → プロット領域の画素。 */
  toPx(x: number, y: number): [number, number];
  /** display space の座標 → 画素（tick 用）。 */
  xDisplayToPx(pos: number): number;
  yDisplayToPx(pos: number): number;
  plot: Box;
}

export function makeProjection(tile: PageTile, plot: Box): TileProjection {
  const trx = buildAxisTransform(tile.x.display as AxisSpec);
  const trY = buildAxisTransform(tile.y.display as AxisSpec);
  const [xlo, xhi] = tile.x.range;
  const [ylo, yhi] = tile.y.range;
  const xspan = xhi - xlo || 1;
  const yspan = yhi - ylo || 1;
  return {
    plot,
    xDisplayToPx: (pos) => plot.x + ((pos - xlo) / xspan) * plot.w,
    yDisplayToPx: (pos) => plot.y + plot.h - ((pos - ylo) / yspan) * plot.h,
    toPx(x, y) {
      const dx = trx.transform(x);
      const dy = trY.transform(y);
      return [
        plot.x + ((dx - xlo) / xspan) * plot.w,
        plot.y + plot.h - ((dy - ylo) / yspan) * plot.h,
      ];
    },
  };
}

/** 折れ線を画素に写し、プロット枠内にクランプする。 */
export function projectPath(
  pts: [number, number][],
  proj: TileProjection,
): [number, number][] {
  const { plot } = proj;
  const out: [number, number][] = [];
  for (const [x, y] of pts) {
    const [u, v] = proj.toPx(x, y);
    if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
    out.push([
      Math.min(Math.max(u, plot.x), plot.x + plot.w),
      Math.min(Math.max(v, plot.y), plot.y + plot.h),
    ]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Painter（Canvas2D と SVG で同じ描画手順を共有する）
// ---------------------------------------------------------------------------
interface Painter {
  raster(src: TileRaster, x: number, y: number, w: number, h: number): void;
  rect(b: Box, stroke: string | null, width: number, fill?: string | null): void;
  line(x0: number, y0: number, x1: number, y1: number, color: string, w: number): void;
  path(pts: [number, number][], color: string, w: number, close: boolean): void;
  fillPoly(pts: [number, number][], color: string, alpha?: number): void;
  halo(b: Box, alpha?: number, color?: string): void;
  text(
    x: number,
    y: number,
    s: string,
    size: number,
    color: string,
    ha: "l" | "c" | "r",
    va: "t" | "m" | "b",
    bold?: boolean,
  ): void;
  vtext(x: number, y: number, s: string, size: number, color: string): void;
  measure(s: string, size: number, bold?: boolean): number;
}

function ctx2d(w: number, h: number): CanvasRenderingContext2D {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const g = c.getContext("2d");
  if (!g) throw new Error("2D コンテキストを作れません（canvas 非対応）。");
  return g;
}

let measureCtx: CanvasRenderingContext2D | null = null;

function fontOf(size: number, bold: boolean): string {
  return `${bold ? "600 " : ""}${size.toFixed(2)}px ${FONT_STACK}`;
}

/** ★PNG と SVG で同じ値を使う（実測に頼るとラベル位置が2つの出力でずれる）。 */
function measureText(s: string, size: number, bold = false): number {
  if (!measureCtx) {
    try {
      measureCtx = ctx2d(8, 8);
    } catch {
      measureCtx = null;
    }
  }
  if (measureCtx) {
    measureCtx.font = fontOf(size, bold);
    return measureCtx.measureText(s).width;
  }
  let w = 0; // DOM が無いとき（テスト）の近似
  for (const c of s) w += c.codePointAt(0)! > 0x2e80 ? 1 : 0.56;
  return w * size;
}

class CanvasPainter implements Painter {
  readonly g: CanvasRenderingContext2D;

  constructor(width: number, height: number, background: string) {
    this.g = ctx2d(width, height);
    this.g.fillStyle = background;
    this.g.fillRect(0, 0, width, height);
    this.g.textBaseline = "alphabetic";
  }

  raster(src: TileRaster, x: number, y: number, w: number, h: number): void {
    if (!src) return;
    const g = this.g;
    const prev = g.imageSmoothingEnabled;
    g.imageSmoothingEnabled = false; // ビンの粒を残す（FlowJo に近い）
    if (typeof ImageData !== "undefined" && src instanceof ImageData) {
      const s = ctx2d(src.width, src.height);
      s.putImageData(src, 0, 0);
      g.drawImage(s.canvas, 0, 0, src.width, src.height, x, y, w, h);
    } else {
      const im = src as CanvasImageSource;
      const sw = (im as HTMLCanvasElement).width;
      const sh = (im as HTMLCanvasElement).height;
      g.drawImage(im, 0, 0, sw, sh, x, y, w, h);
    }
    g.imageSmoothingEnabled = prev;
  }

  rect(b: Box, stroke: string | null, width: number, fill: string | null = null): void {
    const g = this.g;
    if (fill) {
      g.fillStyle = fill;
      g.fillRect(b.x, b.y, b.w, b.h);
    }
    if (stroke) {
      g.strokeStyle = stroke;
      g.lineWidth = width;
      g.strokeRect(b.x + 0.5 * width, b.y + 0.5 * width, b.w - width, b.h - width);
    }
  }

  line(x0: number, y0: number, x1: number, y1: number, color: string, w: number): void {
    const g = this.g;
    g.strokeStyle = color;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
  }

  path(pts: [number, number][], color: string, w: number, close: boolean): void {
    if (pts.length < 2) return;
    const g = this.g;
    g.strokeStyle = color;
    g.lineWidth = w;
    g.lineJoin = "round";
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
    if (close) g.closePath();
    g.stroke();
  }

  fillPoly(pts: [number, number][], color: string, alpha = 1): void {
    if (pts.length < 3) return;
    const g = this.g;
    const prev = g.globalAlpha;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
    g.closePath();
    g.fill();
    g.globalAlpha = prev;
  }

  halo(b: Box, alpha = 0.72, color = "#ffffff"): void {
    const g = this.g;
    const prev = g.globalAlpha;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.fillRect(b.x, b.y, b.w, b.h);
    g.globalAlpha = prev;
  }

  text(
    x: number,
    y: number,
    s: string,
    size: number,
    color: string,
    ha: "l" | "c" | "r",
    va: "t" | "m" | "b",
    bold = false,
  ): void {
    if (!s) return;
    const g = this.g;
    g.font = fontOf(size, bold);
    g.fillStyle = color;
    g.textAlign = ha === "c" ? "center" : ha === "r" ? "right" : "left";
    // baseline は alphabetic 固定にして dy で合わせる（SVG 側と同じ式）
    const dy = va === "t" ? 0.8 * size : va === "m" ? 0.34 * size : -0.16 * size;
    g.fillText(s, x, y + dy);
    g.textAlign = "left";
  }

  vtext(x: number, y: number, s: string, size: number, color: string): void {
    if (!s) return;
    const g = this.g;
    g.save();
    g.translate(x, y);
    g.rotate(-Math.PI / 2);
    g.font = fontOf(size, false);
    g.fillStyle = color;
    g.textAlign = "center";
    g.fillText(s, 0, 0.34 * size);
    g.restore();
  }

  measure(s: string, size: number, bold = false): number {
    return measureText(s, size, bold);
  }
}

class SvgPainter implements Painter {
  private parts: string[] = [];
  constructor(
    private width: number,
    private height: number,
    background: string,
  ) {
    this.parts.push(
      `<rect x="0" y="0" width="${width}" height="${height}" fill="${background}"/>`,
    );
  }

  private static esc(s: string): string {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  private static n(v: number): string {
    return String(Math.round(v * 100) / 100);
  }

  raster(src: TileRaster, x: number, y: number, w: number, h: number): void {
    if (!src) return;
    const url = rasterToDataUrl(src);
    if (!url) return;
    const N = SvgPainter.n;
    this.parts.push(
      `<image x="${N(x)}" y="${N(y)}" width="${N(w)}" height="${N(h)}" ` +
        `preserveAspectRatio="none" image-rendering="pixelated" ` +
        `xlink:href="${url}"/>`,
    );
  }

  rect(b: Box, stroke: string | null, width: number, fill: string | null = null): void {
    const N = SvgPainter.n;
    this.parts.push(
      `<rect x="${N(b.x)}" y="${N(b.y)}" width="${N(b.w)}" height="${N(b.h)}" ` +
        `fill="${fill ?? "none"}" stroke="${stroke ?? "none"}" stroke-width="${N(
          width,
        )}"/>`,
    );
  }

  line(x0: number, y0: number, x1: number, y1: number, color: string, w: number): void {
    const N = SvgPainter.n;
    this.parts.push(
      `<line x1="${N(x0)}" y1="${N(y0)}" x2="${N(x1)}" y2="${N(y1)}" ` +
        `stroke="${color}" stroke-width="${N(w)}"/>`,
    );
  }

  path(pts: [number, number][], color: string, w: number, close: boolean): void {
    if (pts.length < 2) return;
    const N = SvgPainter.n;
    const d = pts.map((p) => `${N(p[0])},${N(p[1])}`).join(" ");
    const tag = close ? "polygon" : "polyline";
    this.parts.push(
      `<${tag} points="${d}" fill="none" stroke="${color}" ` +
        `stroke-width="${N(w)}" stroke-linejoin="round"/>`,
    );
  }

  fillPoly(pts: [number, number][], color: string, alpha = 1): void {
    if (pts.length < 3) return;
    const N = SvgPainter.n;
    const d = pts.map((p) => `${N(p[0])},${N(p[1])}`).join(" ");
    this.parts.push(
      `<polygon points="${d}" fill="${color}" fill-opacity="${alpha}" stroke="none"/>`,
    );
  }

  halo(b: Box, alpha = 0.72, color = "#ffffff"): void {
    const N = SvgPainter.n;
    this.parts.push(
      `<rect x="${N(b.x)}" y="${N(b.y)}" width="${N(b.w)}" height="${N(b.h)}" ` +
        `fill="${color}" fill-opacity="${alpha}" stroke="none"/>`,
    );
  }

  text(
    x: number,
    y: number,
    s: string,
    size: number,
    color: string,
    ha: "l" | "c" | "r",
    va: "t" | "m" | "b",
    bold = false,
  ): void {
    if (!s) return;
    const N = SvgPainter.n;
    const anchor = ha === "c" ? "middle" : ha === "r" ? "end" : "start";
    const dy = va === "t" ? 0.8 * size : va === "m" ? 0.34 * size : -0.16 * size;
    this.parts.push(
      `<text x="${N(x)}" y="${N(y + dy)}" font-family="${FONT_STACK}" ` +
        `font-size="${N(size)}"${bold ? ' font-weight="600"' : ""} fill="${color}" ` +
        `text-anchor="${anchor}" xml:space="preserve">${SvgPainter.esc(s)}</text>`,
    );
  }

  vtext(x: number, y: number, s: string, size: number, color: string): void {
    if (!s) return;
    const N = SvgPainter.n;
    this.parts.push(
      `<text x="0" y="0" transform="translate(${N(x)},${N(y)}) rotate(-90)" ` +
        `font-family="${FONT_STACK}" font-size="${N(size)}" fill="${color}" ` +
        `text-anchor="middle" dy="${N(0.34 * size)}" xml:space="preserve">` +
        `${SvgPainter.esc(s)}</text>`,
    );
  }

  measure(s: string, size: number, bold = false): number {
    return measureText(s, size, bold);
  }

  serialize(): string {
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<svg xmlns="http://www.w3.org/2000/svg" ` +
      `xmlns:xlink="http://www.w3.org/1999/xlink" width="${this.width}" ` +
      `height="${this.height}" viewBox="0 0 ${this.width} ${this.height}" ` +
      `shape-rendering="geometricPrecision">\n` +
      `<desc>cytocanvas gating strategy layout</desc>\n` +
      this.parts.join("\n") +
      "\n</svg>\n"
    );
  }
}

/** ラスタを data URI（PNG）にする。SVG に密度を埋め込むのに使う。 */
export function rasterToDataUrl(src: TileRaster): string | null {
  if (!src) return null;
  if (src instanceof HTMLCanvasElement) return src.toDataURL("image/png");
  const w =
    typeof ImageData !== "undefined" && src instanceof ImageData
      ? src.width
      : (src as { width: number }).width;
  const h =
    typeof ImageData !== "undefined" && src instanceof ImageData
      ? src.height
      : (src as { height: number }).height;
  const g = ctx2d(w, h);
  if (typeof ImageData !== "undefined" && src instanceof ImageData) {
    g.putImageData(src, 0, 0);
  } else {
    g.drawImage(src as CanvasImageSource, 0, 0);
  }
  return g.canvas.toDataURL("image/png");
}

// ---------------------------------------------------------------------------
// 描画本体
// ---------------------------------------------------------------------------
function overlaps(a: Box, b: Box): boolean {
  return !(
    a.x + a.w <= b.x ||
    b.x + b.w <= a.x ||
    a.y + a.h <= b.y ||
    b.y + b.h <= a.y
  );
}

function tickLabel(t: { label?: string; label_plain?: string }, plain: boolean): string {
  const rec = t as Record<string, unknown>;
  const v = plain ? rec["label_plain"] ?? rec["label"] : rec["label"];
  return typeof v === "string" ? v : "";
}

function axisTicks(
  ax: TileAxis,
  pxLength: number,
): (Tick & { minor?: boolean })[] {
  if (ax.ticks && ax.ticks.length) return ax.ticks;
  return ticksForDisplayRange(
    ax.display as AxisSpec,
    ax.range[0],
    ax.range[1],
    pxLength,
  );
}

function drawTile(
  p: Painter,
  tile: PageTile,
  lay: TileLayout,
  S: number,
  plain: boolean,
): void {
  const { box, plot } = lay;
  const proj = makeProjection(tile, plot);

  // ---- 密度 + 枠 ---------------------------------------------------
  p.raster(tile.source, plot.x, plot.y, plot.w, plot.h);
  p.rect(plot, INK, Math.max(1, S));

  // ---- 目盛り ------------------------------------------------------
  for (const t of axisTicks(tile.x, plot.w)) {
    const u = proj.xDisplayToPx(t.pos);
    if (!Number.isFinite(u)) continue;
    const len = (t.minor ? 3 : 5.5) * S;
    p.line(u, plot.y + plot.h, u, plot.y + plot.h + len, INK, Math.max(1, 0.8 * S));
    const lab = tickLabel(t, plain);
    if (lab) {
      p.text(u, plot.y + plot.h + len + 2 * S, lab, FS_TICK * S, INK, "c", "t");
    }
  }
  for (const t of axisTicks(tile.y, plot.h)) {
    const v = proj.yDisplayToPx(t.pos);
    if (!Number.isFinite(v)) continue;
    const len = (t.minor ? 3 : 5.5) * S;
    p.line(plot.x - len, v, plot.x, v, INK, Math.max(1, 0.8 * S));
    const lab = tickLabel(t, plain);
    if (lab) p.text(plot.x - len - 2 * S, v, lab, FS_TICK * S, INK, "r", "m");
  }

  // ---- 軸ラベル ----------------------------------------------------
  p.text(
    plot.x + plot.w / 2,
    box.y + box.h - 4 * S,
    tile.x.label || tile.x.channel,
    FS_AXIS * S,
    INK,
    "c",
    "b",
  );
  p.vtext(box.x + 11 * S, plot.y + plot.h / 2, tile.y.label || tile.y.channel, FS_AXIS * S, INK);

  // ---- 見出し ------------------------------------------------------
  const tx = box.x + PAD_LEFT * S * 0.35;
  p.text(tx, box.y + 2 * S, tile.title ?? "", FS_TITLE * S, INK, "l", "t", true);
  if (tile.subtitle) {
    p.text(
      tx,
      box.y + (2 + FS_TITLE + 2) * S,
      tile.subtitle,
      FS_SUBTITLE * S,
      MUTED,
      "l",
      "t",
    );
  }

  // ---- 統計（右上）の場所を先に押さえる ------------------------------
  //   ★文字はゲート輪郭より後に描く（線が文字を横切らないように）。
  //   ★プロットが黒背景のときは袋（halo）と統計の文字色を反転する。
  const dark = !!tile.darkPlot;
  const haloColor = dark ? "#000000" : "#ffffff";
  const statsInk = dark ? "#f2f2f2" : INK;
  const taken: Box[] = [];
  const stats = tile.stats ?? [];
  for (let i = 0; i < stats.length; i++) {
    const w = p.measure(stats[i], FS_STATS * S);
    taken.push({
      x: plot.x + plot.w - 4 * S - w,
      y: plot.y + (3 + i * (FS_STATS + 2)) * S,
      w,
      h: (FS_STATS + 2) * S,
    });
  }

  const place = (cx: number, cy: number, s: string, size: number): Box => {
    const w = p.measure(s, size, true);
    const h = size + 2 * S;
    const x = Math.min(Math.max(cx - w / 2, plot.x + 2 * S), plot.x + plot.w - w - 2 * S);
    let y = Math.min(Math.max(cy, plot.y + S), plot.y + plot.h - h - S);
    for (let k = 0; k < 10; k++) {
      const b = { x, y, w, h };
      if (!taken.some((t) => overlaps(b, t))) break;
      y += h;
    }
    const b = { x, y, w, h };
    taken.push(b);
    return b;
  };

  // ---- ゲート輪郭 --------------------------------------------------
  //   ★四分割の十字はグループで1回だけ引く（担当以外は線を描かず、ラベルだけ出す。
  //     ラベルは4象限ぶん出すのがサーバと同じ）。
  const crossOwners = quadrantCrossOwners(tile.gates ?? []);
  const pending: { box: Box; label: string; color: string }[] = [];
  for (const gate of tile.gates ?? []) {
    const paths = gatePolylines(gate, tile.x.channel, tile.y.channel);
    if (!paths.length) continue;
    const isQuad = String(gate.type ?? "").toLowerCase() === "quadrant";
    const paintOutline = !isQuad || crossOwners.has(gate.id);
    const color = tile.gateColors?.[gate.id] ?? gate.color ?? GATE_DEFAULT;
    let anchor: [number, number] | null = null;
    for (const gp of paths) {
      const pts = projectPath(gp.pts, proj);
      if (pts.length < 2) continue;
      if (paintOutline) p.path(pts, color, Math.max(1, 1.3 * S), gp.kind === "closed");
      if (gp.kind === "closed") {
        let top = pts[0];
        for (const q of pts) if (q[1] < top[1]) top = q;
        if (!anchor || top[1] < anchor[1]) {
          anchor = [top[0], top[1] - (FS_GATE + 3) * S];
        }
      }
    }
    if (!anchor) anchor = openGateAnchor(gate, proj, S);
    if (!anchor) continue;
    const label = tile.gateLabels?.[gate.id] ?? gate.name ?? gate.id;
    if (!label) continue;
    pending.push({ box: place(anchor[0], anchor[1], label, FS_GATE * S), label, color });
  }

  // ---- 文字（統計 → ゲート名）を最後に載せる -------------------------
  for (let i = 0; i < stats.length; i++) {
    const b = taken[i];
    p.halo({ x: b.x - 2 * S, y: b.y - S, w: b.w + 4 * S, h: b.h + S }, 0.72, haloColor);
    p.text(plot.x + plot.w - 4 * S, b.y, stats[i], FS_STATS * S, statsInk, "r", "t");
  }
  for (const q of pending) {
    p.halo(
      { x: q.box.x - 2 * S, y: q.box.y - S, w: q.box.w + 4 * S, h: q.box.h + S },
      0.72,
      haloColor,
    );
    p.text(q.box.x + q.box.w / 2, q.box.y, q.label, FS_GATE * S, q.color, "c", "t", true);
  }
}

function openGateAnchor(
  gate: Gate,
  proj: TileProjection,
  S: number,
): [number, number] | null {
  const type = String(gate.type ?? "").toLowerCase();
  const { plot } = proj;
  if (type === "quadrant") {
    const xs = num(gate.xsplit);
    const ys = num(gate.ysplit);
    if (xs === null || ys === null) return null;
    const [u, v] = proj.toPx(xs, ys);
    const q = String(gate.quadrant ?? "Q2").toUpperCase();
    const dx = q === "Q1" || q === "Q3" ? -6 * S : 6 * S;
    const dy = q === "Q1" || q === "Q2" ? -(FS_GATE + 4) * S : (FS_GATE + 4) * S;
    return [
      Math.min(Math.max(u + dx, plot.x), plot.x + plot.w),
      Math.min(Math.max(v + dy, plot.y), plot.y + plot.h),
    ];
  }
  if (type === "range") return [plot.x + plot.w * 0.5, plot.y + 2 * S];
  return null;
}

function drawArrow(
  p: Painter,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  S: number,
  color = "#828282",
): void {
  p.line(x0, y0, x1, y1, color, Math.max(1, 1.2 * S));
  const a = Math.atan2(y1 - y0, x1 - x0);
  const hl = 5 * S;
  p.fillPoly(
    [
      [x1, y1],
      [x1 - hl * Math.cos(a - 0.45), y1 - hl * Math.sin(a - 0.45)],
      [x1 - hl * Math.cos(a + 0.45), y1 - hl * Math.sin(a + 0.45)],
    ],
    color,
  );
}

function paintPage(
  p: Painter,
  tiles: PageTile[],
  lay: PageLayout,
  options: PageOptions,
  plain: boolean,
): void {
  const S = lay.scale;
  if (options.title) {
    p.text(lay.margin, lay.titleY, options.title, FS_PAGE_TITLE * S, INK, "l", "t", true);
  }
  for (let i = 0; i < tiles.length; i++) {
    drawTile(p, tiles[i], lay.tiles[i], S, plain);
    const arrows = opt(options.arrows, true);
    const wantArrow = tiles[i + 1]?.arrowFromPrev ?? arrows;
    const sameRow = i % lay.cols !== lay.cols - 1;
    if (wantArrow && i + 1 < tiles.length && sameRow) {
      const b = lay.tiles[i].box;
      const y = b.y + b.h * 0.5;
      drawArrow(p, b.x + b.w + lay.gap * 0.15, y, b.x + b.w + lay.gap * 0.85, y, S);
    }
  }
  if (options.footer) {
    p.text(lay.margin, lay.footerY, options.footer, FS_FOOTER * S, MUTED, "l", "b");
  }
}

// ---------------------------------------------------------------------------
// 公開 API
// ---------------------------------------------------------------------------
/** ページを1枚の canvas に合成して返す（PNG 化前の生 canvas が要るとき）。 */
export function renderPageToCanvas(
  tiles: PageTile[],
  options: PageOptions = {},
): HTMLCanvasElement {
  const lay = computePageLayout(tiles, options);
  const painter = new CanvasPainter(
    lay.width,
    lay.height,
    options.background ?? "#ffffff",
  );
  paintPage(painter, tiles, lay, options, opt(options.plainTickLabels, false));
  return painter.g.canvas;
}

/** ページを PNG の Blob にする（`scale` で 1x / 2x / 4x）。 */
export async function exportPagePng(
  tiles: PageTile[],
  options: PageOptions = {},
): Promise<Blob> {
  const canvas = renderPageToCanvas(tiles, options);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), "image/png"),
  );
  if (!blob) throw new Error("PNG の生成に失敗しました（toBlob が null）。");
  return blob;
}

/**
 * ページを SVG 文字列にする。
 * ★枠・目盛り・軸ラベル・ゲート輪郭・文字はベクタ、密度だけ埋め込み PNG。
 */
export function exportPageSvg(
  tiles: PageTile[],
  options: PageOptions = {},
): string {
  const lay = computePageLayout(tiles, options);
  const painter = new SvgPainter(
    lay.width,
    lay.height,
    options.background ?? "#ffffff",
  );
  paintPage(painter, tiles, lay, options, false);
  return painter.serialize();
}

/** SVG 文字列を Blob にする（保存用）。 */
export function svgBlob(svg: string): Blob {
  return new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
}

/** Blob をダウンロードさせる（UI から呼ぶ用の薄いヘルパ）。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // revoke が早すぎると Safari で落ちる
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const PAGE_FONT_SIZES = {
  title: FS_TITLE,
  subtitle: FS_SUBTITLE,
  tick: FS_TICK,
  axis: FS_AXIS,
  stats: FS_STATS,
  gate: FS_GATE,
  pageTitle: FS_PAGE_TITLE,
  footer: FS_FOOTER,
} as const;
