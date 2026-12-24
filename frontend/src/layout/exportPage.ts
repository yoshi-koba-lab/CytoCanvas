/**
 * 図1ページの版面と描き方（gating strategy 図 = プロットを並べて、下流を順に見せる）。
 *
 * 相手（layout/painter.ts）が PNG・SVG・PDF のどれでも、ここの手順は1つ。
 * 座標と文字の大きさは CSS px（紙の上では 1 px = 0.75 pt。2列で 18.4 cm）。
 */
import type { DisplaySpec, Gate, GateCounts } from "../api/types.ts";
import type { AxisSpec } from "../render/axis.ts";
import { ticksForDisplayRange } from "../render/axis.ts";
import { backgroundInk } from "../render/colormap.ts";
import type { Background } from "../render/colormap.ts";
import { rgbHex, toHex } from "../render/oklch.ts";
import { orbitView } from "../render/relief/camera.ts";
import type { Pose, Stage } from "../render/relief/camera.ts";
import { drawScene } from "../render/relief/gl.ts";
import type { Scene } from "../render/relief/gl.ts";
import { gateTone, nameInk } from "../render/relief/look.ts";
import { labelSpot, placeLabels } from "./gateLabels.ts";
import type { Label } from "./gateLabels.ts";
import { crossRepeats, makeAx, rangeParts, strokesOf, toGeom } from "./gateShape.ts";
import type { Drawable } from "./gateShape.ts";
import { makeCanvas, textWidth } from "./painter.ts";
import type { Box, Painter } from "./painter.ts";
import { paintContent } from "./plotContent.ts";
import type { PlotContent } from "./plotContent.ts";
import { paintLegend } from "./legend.ts";
import type { Legend } from "./legend.ts";
import { orbitAxis, reliefOf, sheetScene, sheetSummit, singleScene, singleSummit, tickLines } from "./relief.ts";
import type { Relief } from "./relief.ts";
import { paintReliefLabels, placeRelief, reliefSize, wishOf } from "./reliefLabels.ts";

/** プロットのまわり（左 = Y 軸の名前と目盛、下 = X 軸の目盛と名前、上 = 題名）。 */
const PAD = { left: 54, right: 12, top: 22, bottom: 40 };
const SUBTITLE_H = 13;
const TILE_W = 320;
const GAP = 16;
const MARGIN = 20;
const FS = {
  page: 15, title: 11, subtitle: 9, axis: 9.5, tick: 8, stats: 8.5, gate: 8.5, footer: 8.5,
};

const INK = "#141414";
const MUTED = "#5f5f5f";
const ARROW = "#828282";

export interface TileAxis {
  channel: string;
  label?: string;
  display: DisplaySpec;
  /** display space での範囲。 */
  range: [number, number];
  /** 目盛を出さない（段に分けたヒストグラムの縦軸）。 */
  bare?: boolean;
}

/** プロットに重ねるゲート。 */
export interface TileGate {
  gate: Gate;
  /** 図の背景で見える色と、もとの色（白い背景での色）。 */
  color: string;
  own: string;
  counts?: GateCounts;
  /** 名前と割合。収まらなければ `short`（割合だけ）。 */
  full: string;
  short: string;
}

export interface PageTile {
  /** 描くもの。null なら枠だけで、`note` をまん中に書く。 */
  content: PlotContent | null;
  note?: string;
  x: TileAxis;
  y: TileAxis;
  title?: string;
  subtitle?: string;
  /** 右上に重ねる行（"n = 3,149" / "81.4% of Cells"）。 */
  stats?: string[];
  /** この2軸に載らないものは描かれない。 */
  gates?: TileGate[];
  /** 重ねたものと色の凡例。`top` は、上の行（stats）が使った高さ。 */
  legend?: (side: number, size: number, top: number) => Legend | null;
  /** 前のタイルから矢印を引く（前のタイルのゲートの中を描いている）。 */
  arrowFromPrev?: boolean;
  /** 単一プロットのときだけ: 立体の図を傾ける向き。真上からなら null。 */
  pose?: Pose | null;
}

export interface PageOptions {
  cols?: number;
  title?: string;
  footer?: string;
}

// ---------------------------------------------------------------------------
// 版面
// ---------------------------------------------------------------------------
export interface TileLayout {
  box: Box;
  /** 軸の内側。いつも正方形。 */
  plot: Box;
}

export interface PageLayout {
  width: number;
  height: number;
  cols: number;
  tiles: TileLayout[];
  titleY: number;
  footerY: number;
}

export function computePageLayout(
  tiles: Pick<PageTile, "subtitle">[],
  options: PageOptions = {},
): PageLayout {
  const n = tiles.length;
  if (n < 1) throw new Error("タイルが1枚もありません。");
  const cols = Math.max(1, Math.min(Math.round(options.cols ?? 2), n));
  const rows = Math.ceil(n / cols);
  const side = TILE_W - PAD.left - PAD.right;
  // 副題が1枚にでもあれば全部に同じだけ空ける（プロットの高さが揃う）
  const top = PAD.top + (tiles.some((t) => t.subtitle) ? SUBTITLE_H : 0);
  const tileH = top + side + PAD.bottom;
  const titleH = options.title ? FS.page + 12 : 0;
  const footerH = options.footer ? FS.footer + 10 : 0;
  const height = MARGIN * 2 + titleH + rows * tileH + (rows - 1) * GAP + footerH;
  return {
    width: MARGIN * 2 + cols * TILE_W + (cols - 1) * GAP,
    height,
    cols,
    titleY: MARGIN * 0.6,
    footerY: height - MARGIN * 0.6,
    tiles: tiles.map((_, i) => {
      const x = MARGIN + (i % cols) * (TILE_W + GAP);
      const y = MARGIN + titleH + Math.floor(i / cols) * (tileH + GAP);
      return {
        box: { x, y, w: TILE_W, h: tileH },
        plot: { x: x + PAD.left, y: y + top, w: side, h: side },
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------------
/** ヒートマップは軸が無いので、軸の分まで使う。 */
function tableBox({ box, plot }: TileLayout): Box {
  const side = Math.min(box.w, box.y + box.h - plot.y);
  return { x: box.x + (box.w - side) / 2, y: plot.y, w: side, h: side };
}

/** 目盛と、軸の名前。 */
function drawAxes(p: Painter, tile: PageTile, { box, plot }: TileLayout): void {
  const line = { stroke: INK, width: 0.8 };
  const bottom = plot.y + plot.h;
  const ticksOf = ({ display, range: [lo, hi], bare }: TileAxis) => (tile.content && !bare
    ? ticksForDisplayRange(display as AxisSpec, lo, hi, plot.w)
    : []).map((t) => ({ at: ((t.pos - lo) / (hi - lo || 1)) * plot.w, label: t.label ?? "", len: t.minor ? 3 : 5.5 }));
  for (const { at, label, len } of ticksOf(tile.x)) {
    const u = plot.x + at;
    p.path([[u, bottom], [u, bottom + len]], line);
    p.text(u, bottom + len + 2, label, { size: FS.tick, color: INK, ha: "c", va: "t" });
  }
  for (const { at, label, len } of ticksOf(tile.y)) {
    const v = bottom - at;
    p.path([[plot.x - len, v], [plot.x, v]], line);
    p.text(plot.x - len - 2, v, label, { size: FS.tick, color: INK, ha: "r", va: "m" });
  }
  const name = { size: FS.axis, color: INK, ha: "c" } as const;
  p.text(plot.x + plot.w / 2, box.y + box.h - 4, tile.x.label || tile.x.channel, { ...name, va: "b" });
  p.text(box.x + 11, plot.y + plot.h / 2, tile.y.label || tile.y.channel, { ...name, va: "m", turn: true });
}

type Shape = Drawable & TileGate;

/** 載せるゲートの形。 */
const shapesOf = ({ gates = [], x, y, content }: PageTile): Shape[] => gates.flatMap((g) => {
  const d = toGeom(g.gate, x.channel, y.channel, content?.mode === "hist");
  return d ? [{ ...d, ...g }] : [];
});

/** ゲートの線・名前・右上の n と %。名前の置き方は画面と同じ。 */
function drawOver(p: Painter, tile: PageTile, plot: Box, shapes: readonly Shape[], relief: Relief | null): void {
  const { x, y, content, stats = [] } = tile;
  const ax = makeAx(x.display, x.range, plot.w, false);
  const ay = makeAx(y.display, y.range, plot.h, true);
  const up = !!relief && !!content?.look.relief; // 立っている図では、線は絵の中にある
  const repeats = crossRepeats(shapes);
  for (const { gate, geom, color, own } of up ? [] : shapes) {
    if (repeats.has(gate.id)) continue;
    if ("holes" in geom && geom.holes?.length) {
      // 除いたところのある区間は、線だけだと、どちらが残した側か分からない
      const flat = geom.k === "rangeX";
      for (const [a, b] of rangeParts(geom, ax, ay)) {
        const at = flat ? { x: plot.x + a, y: plot.y, w: b - a, h: plot.h } : { x: plot.x, y: plot.y + a, w: plot.w, h: b - a };
        p.rect(at, { fill: color, alpha: 0.1 });
      }
    }
    const stroke = relief ? toHex(gateTone(own)) : color;
    for (const { pts, closed } of strokesOf(geom, ax, ay))
      p.path(pts.map((q) => [plot.x + q.x, plot.y + q.y]), { stroke, width: 1.3 }, closed);
  }

  const heat = content?.mode === "heat"; // 右上は、色の目盛が使う
  const lines = (heat ? [stats.join(" · ")] : stats).map((s, i): Label => {
    const w = textWidth(s, FS.stats);
    const y = heat ? plot.h * 0.02 : 3 + i * (FS.stats + 2);
    return { id: "", text: s, x: heat ? 4 : plot.w - 4 - w, y: y + 0.8 * FS.stats, w };
  });
  const background = content?.look.background ?? "light";
  const paper = relief ? rgbHex(relief.paper.board) : background === "dark" ? "#000000" : "#ffffff";
  const write = (l: Label, size: number, color: string, bold: boolean) => {
    const at = { x: plot.x + l.x, y: plot.y + l.y };
    p.rect({ x: at.x - 2, y: at.y - 0.8 * size - 1, w: l.w + 4, h: size + 1 }, { fill: paper, alpha: 0.72 });
    p.text(at.x, at.y, l.text, { size, color, bold });
  };
  if (relief) {
    for (const l of lines) write(l, FS.stats, relief.paper.ink, false);
    const seen = { x: x.range, y: y.range };
    const detailed = tile.pose !== undefined;
    const size = reliefSize(plot.w, shapes.length, detailed);
    const wishes = shapes.flatMap((d) => wishOf(
      { id: d.gate.id, name: d.gate.name, geom: d.geom }, d.counts, { ax, ay, size, detailed },
      up ? sheetSummit(relief, { id: d.gate.id, geom: d.geom }, plot.w, seen) : null) ?? []);
    const taken = lines.map((l) => ({ x: l.x, y: l.y - FS.stats, w: l.w, h: FS.stats * 1.3 }));
    paintReliefLabels(p, placeRelief(wishes, plot.w, plot.h, size, { taken }), plot, relief.paper, inkOf(shapes, background));
    return;
  }
  const legend = tile.legend?.(plot.w, FS.stats, stats.length * (FS.stats + 2)) ?? null;
  const names = placeLabels(shapes.flatMap(({ gate, geom, full, short }) => {
    const spot = labelSpot(geom, ax, ay, FS.gate);
    return spot ? [{ id: gate.id, full, short, ...spot }] : [];
  }), plot.w, plot.h, FS.gate, [...lines, ...(legend?.taken ?? [])]);
  if (content && legend) paintLegend(p, content, legend, plot);
  for (const l of lines) write(l, FS.stats, backgroundInk(background), false);
  const colorOf = new Map(shapes.map((d) => [d.gate.id, d.color]));
  for (const l of names) write(l, FS.gate, colorOf.get(l.id)!, true);
}

// ---------------------------------------------------------------------------
// 立体の図
// ---------------------------------------------------------------------------
/** 立体の図の、ゲートの名前の色。 */
const inkOf = (shapes: readonly Shape[], background: Background) => (id: string): string =>
  toHex(nameInk(gateTone(shapes.find((d) => d.gate.id === id)?.own ?? "#808080"), background));

/** 描く向きによらない部分。立体に描く図でなければ null。 */
function reliefFor({ content, x, y, pose }: PageTile, shapes: readonly Shape[]): Relief | null {
  if (!content?.relief) return null;
  const repeats = crossRepeats(shapes);
  return reliefOf(content, shapes.map(({ gate, geom, own }) => ({ id: gate.id, geom, color: own, repeat: repeats.has(gate.id) })),
                  x.display, y.display, pose !== undefined);
}

const seenIn = ({ x, y }: PageTile, side: number) => ({
  seen: { x: x.range, y: y.range },
  ticks: {
    x: tickLines({ spec: x.display, range: x.range }, side), y: tickLines({ spec: y.display, range: y.range }, side),
  },
});

function drawPicture(p: Painter, at: Box, scene: Scene): void {
  p.picture(at, (fine) => {
    const g = makeCanvas(at.w * fine, at.h * fine);
    if (!drawScene(g, scene, fine, fine >= 4 ? 1 : 1.5)) throw new Error("立体の図を描けませんでした。もう一度書き出してください。");
    return g.canvas;
  });
}

/** 並べた図。山と影は、枠の少し外にも出る。 */
function drawSheet(p: Painter, tile: PageTile, { box, plot }: TileLayout, relief: Relief): void {
  const at = { x: box.x, y: plot.y - 8, w: box.w, h: plot.h + 24 };
  const stage: Stage = { w: at.w, h: at.h, left: plot.x - at.x, top: 8, side: plot.w };
  const { seen, ticks } = seenIn(tile, plot.w);
  drawPicture(p, at, sheetScene(relief, stage, tile.content!.look.relief ? 1 : 0, seen, ticks));
}

/** 傾けた図。目盛と名前は、板の辺に沿って書く。 */
function drawOrbit(p: Painter, tile: PageTile, { box, plot }: TileLayout, shapes: readonly Shape[], relief: Relief, pose: Pose): void {
  const at = { x: box.x, y: plot.y - 4, w: box.w, h: box.y + box.h - plot.y + 4 };
  const stage: Stage = { w: at.w, h: at.h, left: plot.x - at.x, top: 4, side: plot.w };
  const { x, y, content, stats = [] } = tile;
  const { paper } = relief;
  const { seen, ticks } = seenIn(tile, plot.w);
  p.rect(at, { fill: paper.around });
  drawPicture(p, at, singleScene(relief, stage, pose, seen, ticks, content!.grid!.counts));
  const view = orbitView(stage, pose);
  for (const axis of ["x", "y"] as const) {
    const { display, range, label, channel } = tile[axis];
    const a = orbitAxis(view, pose, axis, { spec: display, range }, plot.w, FS.tick);
    for (const t of a.ticks) p.text(at.x + t.x, at.y + t.y, t.label, { size: FS.tick, color: paper.soft, ha: "c", va: "m" });
    p.text(at.x + a.name.x, at.y + a.name.y, label || channel, { size: FS.axis, color: paper.ink, ha: "c", va: "m", angle: a.name.angle });
  }
  stats.forEach((s, i) => p.text(at.x + at.w - 6, at.y + 4 + i * (FS.stats + 2), s, { size: FS.stats, color: paper.soft, ha: "r", va: "t" }));
  const size = reliefSize(plot.w, shapes.length, true);
  const to = {
    ax: makeAx(x.display, x.range, plot.w, false), ay: makeAx(y.display, y.range, plot.h, true), size, detailed: true,
  };
  const wishes = shapes.flatMap((d) => wishOf(
    { id: d.gate.id, name: d.gate.name, geom: d.geom }, d.counts, to, singleSummit(relief, d.gate.id, view, seen)) ?? []);
  const wide = Math.max(0, ...stats.map((s) => textWidth(s, FS.stats)));
  const taken = wide ? [{ x: at.w - 6 - wide, y: 0, w: wide, h: 4 + stats.length * (FS.stats + 2) }] : [];
  paintReliefLabels(p, placeRelief(wishes, at.w, at.h, size, { taken }), at, paper, inkOf(shapes, content!.look.background));
}

function drawTile(p: Painter, tile: PageTile, at: TileLayout): void {
  const table = tile.content?.mode === "heat";
  const lay = table ? { ...at, plot: tableBox(at) } : at;
  const { box, plot } = lay;
  const shapes = shapesOf(tile);
  const relief = reliefFor(tile, shapes);
  if (relief && tile.pose) drawOrbit(p, tile, lay, shapes, relief, tile.pose);
  else {
    if (relief) drawSheet(p, tile, lay, relief);
    else if (tile.content) paintContent(p, tile.content, plot);
    else if (tile.note) {
      p.text(plot.x + plot.w / 2, plot.y + plot.h / 2, tile.note,
             { size: FS.stats, color: MUTED, ha: "c", va: "m" });
    }
    if (!table) {
      if (!relief) p.rect(plot, { stroke: INK, width: 1 });
      drawAxes(p, tile, lay);
    }
    if (tile.content) drawOver(p, tile, plot, shapes, relief);
  }

  const tx = box.x + PAD.left * 0.35;
  p.text(tx, box.y + 2, tile.title ?? "", { size: FS.title, color: INK, va: "t", bold: true });
  if (tile.subtitle) {
    p.text(tx, box.y + FS.title + 4, tile.subtitle, { size: FS.subtitle, color: MUTED, va: "t" });
  }
}

function drawArrow(p: Painter, x0: number, x1: number, y: number): void {
  const head = 5;
  p.path([[x0, y], [x1, y]], { stroke: ARROW, width: 1.2 });
  p.path(
    [[x1, y], [x1 - head * Math.cos(0.45), y - head * Math.sin(0.45)],
     [x1 - head * Math.cos(0.45), y + head * Math.sin(0.45)]],
    { fill: ARROW },
    true,
  );
}

export function drawPage(p: Painter, tiles: PageTile[], lay: PageLayout, options: PageOptions): void {
  if (options.title) {
    p.text(MARGIN, lay.titleY, options.title, { size: FS.page, color: INK, va: "t", bold: true });
  }
  tiles.forEach((tile, i) => {
    drawTile(p, tile, lay.tiles[i]!);
    if (!tiles[i + 1]?.arrowFromPrev || i % lay.cols === lay.cols - 1) return;
    const { box } = lay.tiles[i]!;
    const x = box.x + box.w;
    drawArrow(p, x + GAP * 0.15, x + GAP * 0.85, box.y + box.h / 2);
  });
  if (options.footer) {
    p.text(MARGIN, lay.footerY, options.footer, { size: FS.footer, color: MUTED, va: "b" });
  }
}
