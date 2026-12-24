/**
 * プロットの中身（密度・散布・輪郭線・ヒストグラム・プレート・ヒートマップと、重ねたもの）を描く。画面と書き出しで共通。
 * 線は線のまま、密度と点だけを絵にする（点は数万個になり、線で持つと Illustrator が重い）。
 */
import type { FitResult } from "../api/types.ts";
import type { PlotExtras } from "../lib/extras.ts";
import type { Cluster } from "../lib/gates.ts";
import { densityDots, filledCells, valueDots } from "../render/canvas.ts";
import type { Dots } from "../render/canvas.ts";
import {
  backgroundCss, backgroundInk, colormapLUT, fitInk, gateInk, neutralInk, neutralLUT, plotInk,
} from "../render/colormap.ts";
import type { Background, Colormap } from "../render/colormap.ts";
import { eventContours } from "../render/contour.ts";
import type { Contours } from "../render/contour.ts";
import { histPicture } from "../render/histogram.ts";
import type { HistPicture } from "../render/histogram.ts";
import type { GridData, HistData, PlateData, PlotData } from "../render/plotData.ts";
import type { ReliefStyle } from "../render/relief/field.ts";
import type { Bead, Terrain } from "../render/relief/look.ts";
import type { PlotMode } from "../store/display.ts";
import type { Overlay } from "../store/plotRequest.ts";
import { circle } from "./painter.ts";
import type { Box, Painter, Point } from "./painter.ts";
import { paintHeat, pictureOf } from "./heat.ts";
import type { HeatPicture } from "./heat.ts";
import { paintPlate } from "./plate.ts";

/** 図全体の見せ方（「表示」）。 */
export interface PlotLook {
  colormap: Colormap;
  colormapReverse: boolean;
  background: Background;
  showOutliers: boolean;
  histSmooth: boolean;
  /** 立体の図を、山を立てて見せるか（false なら真上から）。 */
  relief: boolean;
  /** 「等高線」の色。 */
  terrain: Terrain;
  terrainReverse: boolean;
}

export interface ContentLayer {
  grid: GridData | null;
  hist: HistData | null;
  /** 背景に合わせた色。 */
  color: string;
}

export interface PlotContent {
  mode: PlotMode;
  grid: GridData | null;
  hist: HistData | null;
  plate?: PlateData | null;
  heat?: HeatPicture | null;
  layers: ContentLayer[];
  /** 点の色が、密度ではなくチャネルの値。 */
  byValue: boolean;
  /** その値がクラスタの番号のとき。番号ごとの名前と色と、番号の軸の上限。 */
  clusters?: { of: Map<number, Cluster>; top: number } | null;
  /** 土台のヒストグラムに当てはめた結果。 */
  fit?: FitResult | null;
  look: PlotLook;
  extras: Pick<PlotExtras, "histScale" | "histStack">;
  /** 立体に描くときの描き方（描くのは layout/relief.ts）。null なら、ここで描く。 */
  relief: ReliefStyle | null;
  /** 粒の色。grid.cells の種類の 1 番から。 */
  beads: Bead[];
}

/**
 * いまのデータで描ける描き方。描き方を替えてからデータが届くまでは、`last`（いま出している描き方）のまま。
 */
function drawnAs(mode: PlotMode, d: PlotData, want: ReliefStyle | null, last: ReliefStyle | null): ReliefStyle | null {
  const { grid } = d;
  if (mode !== "density" || !grid?.relief) return null;
  const can = (s: ReliefStyle | null) => (s === "bead" ? !!grid.cells : s !== null || !!grid.rank);
  return can(want) ? want : can(last) ? last : grid.cells ? "bead" : "contour";
}

export function contentOf(
  mode: PlotMode, d: PlotData, over: Overlay, look: PlotLook, labelOf: (channel: string) => string,
  last: ReliefStyle | null = null,
): PlotContent {
  const relief = drawnAs(mode, d, over.relief, last);
  return {
    mode,
    relief,
    beads: relief === "bead"
      ? (d.kinds ?? []).map((id) => over.kinds.find((k) => k.id === id) ?? { color: "#808080", main: false })
      : [],
    grid: d.grid,
    hist: d.hist,
    plate: d.plate,
    heat: d.heat && over.heat ? pictureOf(d.heat, over.heat, over.extras.columnScale, labelOf) : null,
    layers: over.layers.flatMap(({ id, color }) => {
      const got = d.layers?.find((l) => l.id === id);
      return got ? [{ grid: got.grid, hist: got.hist, color: gateInk(color, look.background) }] : [];
    }),
    byValue: !!d.colored,
    clusters: d.colored && over.z?.clusters ? { of: over.z.clusters, top: over.z.spec.T } : null,
    fit: over.fit ? d.hist?.fit : null,
    look,
    extras: over.extras,
  };
}

/** 土台の色（ヒストグラムと、重ねたときの凡例）。 */
export function baseInk(c: PlotContent): string {
  const ink = plotInk(c.look.background);
  if (partsOf(c).length) return neutralInk(c.look.background);
  if (!c.layers.length) return c.mode === "hist" ? ink.histStroke : ink.contour;
  if (c.mode !== "hist" && c.mode !== "contour") return neutralInk(c.look.background);
  // 重ねたものと同じ青なら、見分けが付くように色を抜く
  const own = gateInk(plotInk("light").histStroke, c.look.background);
  return c.layers.some((l) => l.color === own) ? neutralInk(c.look.background) : ink.histStroke;
}

/** 当てはめた集団（当てはまらなかったときは無い）。 */
export const partsOf = ({ fit }: PlotContent) => (fit && fit.problem === undefined ? fit.parts : []);

export function histOf(c: PlotContent): HistPicture | null {
  if (!c.hist) return null;
  const { histScale, histStack } = c.extras;
  const several = c.layers.length > 0;
  return histPicture(
    [{ counts: c.hist.counts, color: baseInk(c) },
     ...c.layers.flatMap((l) => (l.hist ? [{ counts: l.hist.counts, color: l.color }] : []))],
    { smooth: c.look.histSmooth, scale: several ? histScale : "count", stack: several && histStack },
    partsOf(c).map((p) => p.counts),
  );
}

/** ヒストグラムの縦軸。段に分けると、高さの目盛は意味を持たない。 */
export function countAxisOf(c: PlotContent): { name: string; top: number | null } {
  const top = histOf(c)?.top ?? null;
  if (!c.layers.length) return { name: "イベント数", top };
  const { histScale, histStack } = c.extras;
  return {
    name: histScale === "max" ? "最大に対する %" : histScale === "area" ? "細胞の割合 %" : "イベント数",
    top: histStack ? null : top,
  };
}

/** 輪郭線は重いので、同じデータで計算し直さない。 */
const known = new WeakMap<GridData, Contours>();
function contoursOf(g: GridData): Contours {
  const c = known.get(g) ?? eventContours(g.counts, g.bins);
  known.set(g, c);
  return c;
}

/** 重ねた集団がこれより少なければ、1個ずつ大きめの丸で描く（ソートした細胞など）。 */
const FEW = 500;

interface Over {
  grid: GridData;
  color: string;
}

/** クラスタの番号の色。番号の無い細胞と、ゲートを消したクラスタは、色を抜く。 */
function clusterLUT({ of, top }: NonNullable<PlotContent["clusters"]>, background: Background): Uint8Array {
  const lut = new Uint8Array(3 * 256);
  for (let s = 0; s < 256; s += 1) {
    const c = of.get(Math.round((s / 255) * top));
    const v = parseInt((c ? gateInk(c.color, background) : neutralInk(background)).slice(1), 16);
    lut.set([v >> 16, (v >> 8) & 255, v & 255], 3 * s);
  }
  return lut;
}

/** 格子の点で描くもの。`over` は、土台に重ねる集団（少ないものを除く）。 */
function dotsOf(c: PlotContent, over: Over[]): Dots[] {
  const { background, colormap, colormapReverse, showOutliers } = c.look;
  const grid = c.grid!;
  const several = c.layers.length > 0;
  if (c.mode === "contour") {
    return showOutliers
      ? [{ grid, color: baseInk(c) }, ...over].flatMap((l) => {
          const { outside } = contoursOf(l.grid);
          return outside.length ? [{ cells: outside, color: l.color, n: outside.length * 10 }] : [];
        })
      : [];
  }
  const lut = colormapLUT(colormap, colormapReverse);
  const base: Dots = grid.rank && c.byValue
    ? valueDots(grid.rank, c.clusters ? clusterLUT(c.clusters, background) : lut, grid.nEvents)
    : grid.rank && c.mode === "density" ? densityDots(grid.rank, several ? neutralLUT(background) : lut, grid.nEvents)
    : { cells: filledCells(grid.counts), color: several ? baseInk(c) : plotInk(background).dot, n: grid.nEvents };
  return [base, ...over.map((l) => ({ cells: filledCells(l.grid.counts), color: l.color, n: l.grid.nEvents }))];
}

/** `paper` が偽なら下地を塗らない（画面では、枠の側が背景の色を持つ）。 */
export function paintContent(p: Painter, c: PlotContent, box: Box, paper = true): void {
  const { background } = c.look;
  if (paper && background === "dark") p.rect(box, { fill: backgroundCss("dark") });
  if (c.mode === "hist") {
    const several = c.layers.length > 0;
    const at = ([x, y]: Point): Point => [box.x + x * box.w, box.y + (1 - y) * box.h];
    const { curves, parts, sum } = histOf(c) ?? { curves: [], parts: [], sum: [] };
    const fill = (pts: Point[], floor: number, color: string, alpha: number) =>
      p.path([at([0, floor]), ...pts.map(at), at([1, floor])], { fill: color, alpha }, true);
    curves.forEach(({ color, pts, floor }, i) => {
      fill(pts, floor, color, several && !c.extras.histStack ? 0.14 : 0.35);
      p.path(pts.map(at), { stroke: color, width: several ? 1.2 : 0.8 });
      if (i) return;
      // 当てはめた集団と、その合計は、土台のすぐ上に描く
      partsOf(c).forEach(({ id }, k) => {
        const ink = fitInk(id, background);
        fill(parts[k]!.pts, parts[k]!.floor, ink, 0.35);
        p.path(parts[k]!.pts.map(at), { stroke: ink, width: 1.2 });
      });
      if (sum.length) p.path(sum.map(at), { stroke: backgroundInk(background), width: 0.9 });
    });
    return;
  }
  if (c.mode === "plate") {
    if (c.plate) paintPlate(p, c.plate, c.look, box);
    return;
  }
  if (c.mode === "heat") {
    if (c.heat) paintHeat(p, c.heat, c.look, box);
    return;
  }
  const { grid } = c;
  if (!grid) return;
  const over = c.layers.flatMap(({ grid: g, color }): Over[] => (g ? [{ grid: g, color }] : []));
  const many = over.filter((l) => l.grid.nEvents > FEW);
  const dots = dotsOf(c, many);
  if (dots.length) p.dots(grid.bins, dots, paper ? backgroundCss(background) : null, box);
  if (c.mode === "contour") {
    for (const l of [{ grid, color: baseInk(c) }, ...many]) {
      for (const { pts, closed } of contoursOf(l.grid).lines) {
        const at = pts.map(([x, y]): Point => [box.x + x * box.w, box.y + y * box.h]);
        p.path(at, { stroke: l.color, width: 0.6 }, closed);
      }
    }
  }
  const r = Math.max(2, Math.min(4, box.w * 0.0085));
  for (const { grid: { bins, counts, nEvents }, color } of over) {
    for (const cell of nEvents > FEW ? [] : filledCells(counts)) {
      const iy = cell % bins;
      const [x, y] = [((cell - iy) / bins + 0.5) / bins, 1 - (iy + 0.5) / bins];
      p.path(circle(box.x + x * box.w, box.y + y * box.h, r), { fill: color, stroke: backgroundCss(background), width: 0.8 }, true);
    }
  }
}
