/** 図の中の凡例（重ねたものの名前、色にしたチャネルの目盛、当てはめた結果）。画面と書き出しで共通。 */
import type { DisplaySpec } from "../api/types.ts";
import { fitLines } from "../lib/fit.ts";
import { ticksForDisplayRange } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { backgroundCss, backgroundInk, fitInk, gateInk } from "../render/colormap.ts";
import { countOf } from "../render/plotData.ts";
import type { PlotData } from "../render/plotData.ts";
import type { Overlay } from "../store/plotRequest.ts";
import { baseInk, histOf, partsOf } from "./plotContent.ts";
import type { PlotContent } from "./plotContent.ts";
import { placeLabels } from "./gateLabels.ts";
import type { Label } from "./gateLabels.ts";
import { textWidth } from "./painter.ts";
import type { Box, Painter } from "./painter.ts";
import { paintRamp } from "./ramp.ts";

const EDGE = 4;
/** 凡例が使ってよい幅（図の幅に対して）。 */
const WIDE = 0.62;
/** これより大きい図には、当てはめた結果を全部書く。 */
const BIG = 400;

interface Entry {
  /** null = 印を付けない（値で色分けしていて、1色ではない）。 */
  color: string | null;
  name: string;
  /** 細胞の数。描けないときは null。 */
  n: number | null;
}

/** 色にしたチャネル。 */
interface Scale {
  name: string;
  spec: DisplaySpec;
  range: [number, number];
}

interface Row extends Label {
  color: string | null;
  faint: boolean;
  /** 印のために空けた幅。 */
  indent: number;
}

export interface Legend {
  rows: Row[];
  bar: { box: Box; name: Label; ticks: Label[] } | null;
  /** クラスタの名前（それぞれの細胞の真ん中）か、分裂の回数（それぞれの山の上）。 */
  names: Label[];
  size: number;
  /** ゲートの名前が避ける場所。 */
  taken: Label[];
}

/** 幅に収まるように、名前の終わりを省く（数は残す）。 */
function fitted(name: string, tail: string, room: number, size: number): string {
  if (textWidth(name + tail, size) <= room) return name + tail;
  let n = name.length;
  while (n > 1 && textWidth(`${name.slice(0, n)}…${tail}`, size) > room) n -= 1;
  return `${name.slice(0, n)}…${tail}`;
}

/** 書くものが無ければ null。 */
export function legendOf(
  c: PlotContent, over: Overlay, d: PlotData, side: number, size: number, labelOf: (channel: string) => string, top = 0,
): Legend | null {
  if (!(c.grid || c.hist) || !(over.layers.length || over.z || c.fit)) return null;
  const entries = over.layers.length
    ? [{ color: c.byValue ? null : baseInk(c), name: over.name, n: countOf(d) },
       ...over.layers.map((l): Entry => ({
         color: gateInk(l.color, c.look.background), name: l.name, n: countOf(d.layers?.find((x) => x.id === l.id)),
       }))]
    : [];
  const scale = over.z && !over.z.clusters ? { ...over.z, name: labelOf(over.z.channel) } : null;
  const { bar, ...l } = layLegend(c, entries, scale, side, size, top);
  const rows = [...l.rows, ...fitRows(c, side, size, l.rows, top)];
  const taken = [...rows, ...(bar ? [bar.name, ...bar.ticks] : [])];
  const names = [...clusterNames(c, side, size, taken), ...generationNames(c, side, size, taken)];
  return { rows, bar, size, names, taken: [...taken, ...names] };
}

/** 収まる幅で折り返す。 */
function wrapped(text: string, room: number, size: number): string[] {
  const out = [""];
  for (const ch of text) {
    if (textWidth(out[out.length - 1]! + ch, size) > room) out.push("");
    out[out.length - 1] += ch;
  }
  return out;
}

/**
 * 当てはめた結果か、できなかった理由。ふつう、細胞周期は右上（重ねたものの名前の下）、分裂回数は
 * 左上（分裂していない細胞は右に来る）。そこに山があって、反対側が空いていれば、そちらに書く。
 */
function fitRows(c: PlotContent, side: number, size: number, names: readonly Row[], top: number): Row[] {
  const { fit, look } = c;
  if (!fit) return [];
  const marked = fit.kind === "cycle" && fit.problem === undefined;
  const indent = marked ? size * 1.1 : 0;
  const lines = fit.problem === undefined
    ? fitLines(fit, side >= BIG)
    : wrapped(fit.problem, side * WIDE, size).map((text) => ({ id: "", text }));
  const lanes = c.extras.histStack;
  const parts = new Set(partsOf(c).map((p) => p.id));
  const width = indent + Math.max(0, ...lines.map((l) => textWidth(l.text, size)));
  const put = (right: boolean): Row[] => {
    const above = lanes ? (right ? undefined : names[0]) : right ? names[names.length - 1] : undefined;
    const from = above ? above.y + size * 0.5 : right ? top : 0;
    return lines.map(({ id, text }, i) => ({
      id: "", text, x: right ? side - EDGE - width : EDGE, y: from + size + 2 + i * size * 1.35,
      w: indent + textWidth(text, size), color: marked && parts.has(id) ? fitInk(id, look.background) : null,
      faint: false, indent,
    }));
  };
  const usual = put(fit.kind === "cycle");
  if (lanes) return usual;
  const { curves, sum } = histOf(c)!;
  const covers = (rows: readonly Row[]) => {
    const [x0, x1, bottom] = [(rows[0]!.x - EDGE) / side, (rows[0]!.x + width + EDGE) / side, 1 - rows[rows.length - 1]!.y / side];
    return [...curves.map((k) => k.pts), sum ?? []].some((pts) => pts.some(([x, y]) => x >= x0 && x <= x1 && y > bottom));
  };
  if (!covers(usual)) return usual;
  const other = put(fit.kind !== "cycle");
  return covers(other) ? usual : other;
}

/** 分裂の回数を、それぞれの山の上に書く。ほとんど細胞のいない世代には書かない。 */
function generationNames(c: PlotContent, side: number, size: number, taken: readonly Label[]): Label[] {
  const { fit } = c;
  if (fit?.kind !== "cfse" || fit.problem !== undefined) return [];
  const { parts } = histOf(c)!;
  return placeLabels(fit.parts.flatMap(({ id, n }, k) => {
    if (n < 0.005 * fit.n) return [];
    const [x, y] = parts[k]!.pts.reduce((a, b) => (b[1] > a[1] ? b : a));
    return [{ id, full: id, short: id, side: "center" as const, room: side, x: x * side, y: (1 - y) * side - size * 0.35 }];
  }), side, side, size, taken);
}

/** 付けた名前が無ければ、番号だけにする（「C3」→「3」）。 */
const shortName = (name: string) => /^C(\d+)$/.exec(name)?.[1] ?? name;

function clusterNames({ grid, clusters }: PlotContent, side: number, size: number, taken: readonly Label[]): Label[] {
  if (!clusters || !grid?.clusters) return [];
  const [x0, x1] = grid.xRange;
  const [y0, y1] = grid.yRange;
  return placeLabels(grid.clusters.flatMap(({ cluster, at, reach }) => {
    const [x, y] = [(at[0] - x0) / (x1 - x0), (at[1] - y0) / (y1 - y0)];
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return [];
    const short = String(cluster);
    const full = shortName(clusters.of.get(cluster)?.name ?? short);
    // 名前より小さい集まりは、隠さないように上へ置く
    const [w, h] = [(reach[0] / (x1 - x0)) * side, (reach[1] / (y1 - y0)) * side];
    const small = w < textWidth(full, size) / 2 + 3 && h < size;
    return [{
      id: short, full, short, side: "center" as const, room: side * 0.5,
      x: x * side, y: (1 - y) * side + (small ? -h - size * 0.5 : size * 0.35),
    }];
  }), side, side, size, taken);
}

function layLegend(
  c: PlotContent, entries: readonly Entry[], scale: Scale | null, side: number, size: number, from: number,
): Pick<Legend, "rows" | "bar"> {
  const mark = size * 0.7;
  const gap = size * 0.4;
  const line = size * 1.35;
  const lanes = c.mode === "hist" && c.extras.histStack;
  const rows = entries.map(({ color, name, n }, i): Row => {
    const text = fitted(name, n === null ? " —" : ` (${n.toLocaleString("en-US")})`, side * WIDE - mark - gap, size);
    // 段に分けたときは、それぞれの段の左上。そうでなければ右上にまとめる
    const y = lanes ? (side * i) / entries.length + size + 2 : from + size + 2 + i * line;
    const indent = mark + gap;
    return { id: "", text, x: 0, y, w: indent + textWidth(text, size), color, faint: n === null, indent };
  });
  const width = Math.max(0, ...rows.map((r) => r.w));
  for (const r of rows) r.x = lanes ? EDGE : side - EDGE - width;

  let bar: Legend["bar"] = null;
  if (scale) {
    const top = lanes || !rows.length ? from : rows[rows.length - 1]!.y + size * 0.3;
    const w = Math.max(56, Math.min(120, side * 0.24));
    const name = fitted(scale.name, "", side * WIDE, size);
    const nameW = textWidth(name, size);
    const small = size * 0.88;
    const box = { x: side - EDGE - w, y: top + size + 5, w, h: size * 0.5 };
    const y = box.y + box.h + small + 1;
    const [lo, hi] = scale.range;
    const ticks: Label[] = [];
    for (const t of ticksForDisplayRange(scale.spec as AxisSpec, lo, hi, w)) {
      if (!t.label) continue;
      const tw = textWidth(t.label, small);
      const x = Math.min(side - EDGE - tw, Math.max(box.x - 8, box.x + ((t.pos - lo) / (hi - lo || 1)) * w - tw / 2));
      const last = ticks[ticks.length - 1];
      if (!last || x > last.x + last.w + size * 0.6) ticks.push({ id: "", text: t.label, x, y, w: tw });
    }
    bar = { box, ticks, name: { id: "", text: name, x: side - EDGE - nameW, y: top + size + 1, w: nameW } };
  }
  return { rows, bar };
}

/** `at` は図の左上。 */
export function paintLegend(p: Painter, c: PlotContent, l: Legend, at: { x: number; y: number }): void {
  const { background } = c.look;
  const [paper, ink] = [backgroundCss(background), backgroundInk(background)];
  const { size } = l;
  const back = (x: number, y: number, w: number, h: number) =>
    p.rect({ x: at.x + x - 2, y: at.y + y, w: w + 4, h }, { fill: paper, alpha: 0.72 });
  for (const r of l.rows) {
    back(r.x, r.y - size, r.w, size * 1.35);
    const mark = size * 0.7;
    if (r.color) p.rect({ x: at.x + r.x, y: at.y + r.y - mark, w: mark, h: mark }, { fill: r.color, alpha: r.faint ? 0.4 : 1 });
    p.text(at.x + r.x + r.indent, at.y + r.y, r.text, { size, color: ink });
  }
  for (const n of l.names) {
    back(n.x, n.y - size * 0.85, n.w, size * 1.05);
    p.text(at.x + n.x, at.y + n.y, n.text, { size, color: ink, bold: true });
  }
  if (!l.bar) return;
  const { box, name, ticks } = l.bar;
  const left = Math.min(name.x, box.x - 8);
  back(left, name.y - size, box.x + box.w - left, box.y + box.h + size + 2 - (name.y - size));
  p.text(at.x + name.x, at.y + name.y, name.text, { size, color: ink });
  paintRamp(p, c.look, { ...box, x: at.x + box.x, y: at.y + box.y });
  for (const t of ticks) p.text(at.x + t.x, at.y + t.y, t.text, { size: size * 0.88, color: ink });
}
