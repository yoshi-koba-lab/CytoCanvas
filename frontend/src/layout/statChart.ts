/**
 * 統計のグラフ（棒＋点、または点＋平均の線）。画面でも、PDF・PNG・SVG でも、同じ手順で描く。
 * 座標は CSS px。
 */
import { formatStat, niceTicks, summarize } from "../lib/statistics.ts";
import type { StatKind } from "../lib/statistics.ts";
import { textWidth } from "./painter.ts";
import type { Painter, Point } from "./painter.ts";

export interface ChartPoint {
  /** サンプルの id。 */
  id: string;
  name: string;
  v: number;
}

export interface ChartGroup {
  label: string;
  points: ChartPoint[];
}

export interface StatChart {
  /** 母集団の名前。 */
  title: string;
  /** 統計の名前（Y 軸）。 */
  yLabel: string;
  stat: StatKind;
  color: string;
  groups: ChartGroup[];
  kind: "bar" | "dot";
  error: "sd" | "sem" | "none";
  by: "group" | "sample";
}

export interface ChartInk {
  paper: string;
  ink: string;
  muted: string;
}

export const PRINT_INK: ChartInk = { paper: "#ffffff", ink: "#141414", muted: "#5f5f5f" };

/** 描いた点（画面で、指した点のサンプルを出すのに使う）。 */
export interface ChartMark extends ChartPoint {
  x: number;
  y: number;
}

interface Slot {
  label: string;
  /** 帯のまん中。 */
  x: number;
  points: ChartPoint[];
}

export interface ChartLayout {
  width: number;
  height: number;
  plot: { x: number; y: number; w: number; h: number };
  band: number;
  slots: Slot[];
  /** 横に書けないので、縦に書く。 */
  turned: boolean;
  ticks: number[];
  /** サンプルごとのとき、その下に書くグループ。 */
  spans: { label: string; x0: number; x1: number }[];
}

const PLOT_H = 168;
const TOP = 26;
const FS = { title: 11, axis: 10, tick: 9, label: 9.5 };
/** 帯の幅（グループ・サンプル）。 */
const BAND = { group: [26, 58], sample: [12, 26] } as const;
const NAME_MAX = 96;
const DOT = 2.6;

const cut = (s: string, size: number, max: number): string => {
  if (textWidth(s, size) <= max) return s;
  let n = s.length;
  while (n > 1 && textWidth(`${s.slice(0, n)}…`, size) > max) n -= 1;
  return `${s.slice(0, n)}…`;
};

function tickText(v: number, step: number, max: number): string {
  if (max >= 10_000) return `${Number((v / 1000).toPrecision(6))}K`;
  const digits = step.toFixed(8).replace(/0+$/, "").split(".")[1]?.length ?? 0;
  return v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** `width` に収まるように帯の幅を決める（入りきらなければ、それより広くなる）。 */
export function layoutChart(chart: StatChart, width: number): ChartLayout {
  const groups = chart.groups.filter((g) => g.points.length);
  const bySample = chart.by === "sample";
  const labels = bySample ? groups.flatMap((g) => g.points.map((p) => p.name)) : groups.map((g) => g.label);

  const values = groups.flatMap((g) => g.points.map((p) => p.v));
  if (!bySample && chart.error !== "none") {
    for (const g of groups) {
      const s = summarize(g.points.map((p) => p.v));
      const e = s?.[chart.error];
      if (s && e != null) values.push(s.mean + e, s.mean - e);
    }
  }
  const all = groups.flatMap((g) => g.points.map((p) => p.v));
  // ばらつきの棒が 0 の下に出るだけなら、軸は 0 から始める
  const lo = all.some((v) => v < 0) ? Math.min(...values) : 0;
  const ticks = niceTicks(lo, Math.max(0, ...values));
  const top = ticks[ticks.length - 1]!;
  const step = ticks.length > 1 ? ticks[1]! - ticks[0]! : 1;
  const tickW = Math.max(...ticks.map((t) => textWidth(tickText(t, step, top), FS.tick)));
  const left = Math.ceil(FS.axis + 8 + tickW + 8);

  const [min, max] = BAND[bySample ? "sample" : "group"];
  const gaps = bySample ? Math.max(0, groups.length - 1) : 0;
  const n = Math.max(1, labels.length);
  const band = Math.min(max, Math.max(min, (width - left - 8) / (n + gaps * 0.6)));
  const w = Math.max(band * (n + gaps * 0.6) + 6, 46);
  const widest = Math.max(0, ...labels.map((l) => textWidth(l, FS.label)));
  const turned = widest > band - 4;
  const labelH = turned ? Math.min(NAME_MAX, widest) + 6 : FS.label + 6;

  const plot = { x: left, y: TOP, w, h: PLOT_H };
  const slots: Slot[] = [];
  const spans: ChartLayout["spans"] = [];
  let x = plot.x + 3;
  for (const [i, g] of groups.entries()) {
    if (bySample && i) x += band * 0.6;
    const x0 = x;
    for (const p of bySample ? g.points : [null]) {
      slots.push({ label: p ? p.name : g.label, x: x + band / 2, points: p ? [p] : g.points });
      x += band;
    }
    if (bySample && groups.length > 1) spans.push({ label: g.label, x0: x0 + 2, x1: x - 2 });
  }
  return {
    width: Math.ceil(Math.max(plot.x + plot.w + 8, plot.x + textWidth(chart.title, FS.title, true))),
    height: Math.ceil(plot.y + plot.h + 6 + labelH + (spans.length ? FS.label + 10 : 0) + 4),
    plot, band, slots, turned, ticks, spans,
  };
}

/** 重ならないように、点を左右へずらす量。 */
export function spread(ys: readonly number[], r: number, max: number): number[] {
  const out = ys.map(() => 0);
  const placed: { x: number; y: number }[] = [];
  const gap = r * 2 + 0.6;
  for (const i of ys.map((_, k) => k).sort((a, b) => ys[a]! - ys[b]!)) {
    const y = ys[i]!;
    const near = placed.filter((p) => Math.abs(p.y - y) < gap);
    const free = (x: number) => near.every((p) => (p.x - x) ** 2 + (p.y - y) ** 2 >= gap * gap - 1e-6);
    let x = 0;
    for (let k = 0; !free(x) && k < 200; k += 1) {
      const d = (Math.floor(k / 2) + 1) * r * 0.5 * (k % 2 ? -1 : 1);
      if (Math.abs(d) > max) break;
      x = d;
    }
    out[i] = x;
    placed.push({ x, y });
  }
  return out;
}

const disc = (x: number, y: number, r: number): Point[] =>
  Array.from({ length: 20 }, (_, i) => [x + r * Math.cos((i * Math.PI) / 10), y + r * Math.sin((i * Math.PI) / 10)]);

/** `at` を左上にして描く。 */
export function drawChart(
  p: Painter,
  chart: StatChart,
  lay: ChartLayout,
  ink: ChartInk = PRINT_INK,
  at: { x: number; y: number } = { x: 0, y: 0 },
): ChartMark[] {
  const plot = { ...lay.plot, x: lay.plot.x + at.x, y: lay.plot.y + at.y };
  const lo = lay.ticks[0]!, hi = lay.ticks[lay.ticks.length - 1]!;
  const step = lay.ticks.length > 1 ? lay.ticks[1]! - lo : 1;
  const yOf = (v: number) => plot.y + plot.h * (1 - (v - lo) / (hi - lo || 1));
  const base = yOf(Math.max(lo, Math.min(hi, 0)));
  const bottom = plot.y + plot.h;
  const marks: ChartMark[] = [];

  p.text(plot.x, at.y + 4, chart.title, { size: FS.title, color: ink.ink, va: "t", bold: true });
  p.text(at.x + FS.axis / 2 + 2, plot.y + plot.h / 2, chart.yLabel, {
    size: FS.axis, color: ink.ink, ha: "c", va: "m", turn: true,
  });

  const barW = Math.min(24, lay.band * (chart.by === "sample" ? 0.72 : 0.56));
  for (const s of lay.slots) {
    const x = s.x + at.x;
    const stat = summarize(s.points.map((q) => q.v))!;
    const mean = yOf(stat.mean);
    if (chart.kind === "bar") {
      p.rect(
        { x: x - barW / 2, y: Math.min(mean, base), w: barW, h: Math.max(0.8, Math.abs(base - mean)) },
        { fill: chart.color, alpha: chart.by === "sample" ? 0.75 : 0.4 },
      );
    }
    if (chart.by === "sample" && chart.kind === "bar") {
      const q = s.points[0]!;
      marks.push({ ...q, x, y: mean });
      continue;
    }
    // 点（平均とばらつきの線は、点の上に描く）
    const ys = s.points.map((q) => yOf(q.v));
    const dx = spread(ys, DOT, lay.band / 2 - DOT - 1);
    s.points.forEach((q, i) => {
      p.path(disc(x + dx[i]!, ys[i]!, DOT), { fill: chart.color, stroke: ink.paper, width: 0.8 }, true);
      marks.push({ ...q, x: x + dx[i]!, y: ys[i]! });
    });
    if (chart.by === "sample") continue;
    const line = (pts: Point[], width = 1) => p.path(pts, { stroke: ink.ink, width });
    if (chart.kind === "dot") line([[x - barW / 2, mean], [x + barW / 2, mean]], 1.6);
    const e = chart.error === "none" ? null : stat[chart.error];
    if (e) {
      const [a, b] = [yOf(stat.mean + e), Math.min(bottom, yOf(stat.mean - e))];
      line([[x, a], [x, b]]);
      for (const y of [a, b]) line([[x - 4, y], [x + 4, y]]);
    }
  }

  // 軸（左と下だけ。0 が途中にあるときは、そこにも線）
  p.path([[plot.x, plot.y], [plot.x, bottom], [plot.x + plot.w, bottom]], { stroke: ink.ink, width: 1 });
  if (base < bottom - 0.5) p.path([[plot.x, base], [plot.x + plot.w, base]], { stroke: ink.muted, width: 0.8 });
  for (const t of lay.ticks) {
    p.path([[plot.x - 4, yOf(t)], [plot.x, yOf(t)]], { stroke: ink.ink, width: 1 });
    p.text(plot.x - 6, yOf(t), tickText(t, step, hi), { size: FS.tick, color: ink.ink, ha: "r", va: "m" });
  }
  for (const s of lay.slots) {
    const text = lay.turned ? cut(s.label, FS.label, NAME_MAX) : s.label;
    p.text(s.x + at.x, bottom + 5, text, {
      size: FS.label, color: ink.ink, ...(lay.turned ? { ha: "r", va: "m", turn: true } : { ha: "c", va: "t" }),
    });
  }
  const below = at.y + lay.height - FS.label - 8;
  for (const g of lay.spans) {
    p.path([[g.x0 + at.x, below], [g.x1 + at.x, below]], { stroke: ink.muted, width: 0.8 });
    p.text((g.x0 + g.x1) / 2 + at.x, below + 3, cut(g.label, FS.label, g.x1 - g.x0 + lay.band * 0.4), {
      size: FS.label, color: ink.ink, ha: "c", va: "t",
    });
  }
  return marks;
}

/** 指した点の説明。 */
export const markText = (m: ChartMark, stat: StatKind): string => `${m.name}  ${formatStat(m.v, stat)}`;

/** 何枚かのグラフを、1ページに並べる。 */
export function chartPage(charts: readonly StatChart[], width: number, cols = 3) {
  const GAP = 18, MARGIN = 12;
  const lays = charts.map((c) => layoutChart(c, width));
  const at: { x: number; y: number }[] = [];
  let y = MARGIN, right = 0;
  for (let i = 0; i < lays.length; i += cols) {
    const row = lays.slice(i, i + cols);
    let x = MARGIN;
    for (const l of row) {
      at.push({ x, y });
      x += l.width + GAP;
    }
    right = Math.max(right, x - GAP);
    y += Math.max(...row.map((l) => l.height)) + GAP;
  }
  return {
    width: right + MARGIN,
    height: y - GAP + MARGIN,
    draw: (p: Painter) => charts.forEach((c, i) => void drawChart(p, c, lays[i]!, PRINT_INK, at[i])),
  };
}
