/** 1枚の図に足すもの: ほかのサンプルや集団の重ね描き、点の色にするチャネル、ヒートマップの列、当てはめ。 */
import { fitRequest, readFit } from "./fit.ts";
import type { FitModel } from "./fit.ts";
import { GATE_COLORS } from "./gates.ts";

/** 重ねるもの1つ。 */
export interface Layer {
  /** null = 図と同じサンプル。 */
  sampleId: string | null;
  /** 無ければ、図と同じ集団。null は全イベント。 */
  gateId?: string | null;
  /** null = ゲートの色。 */
  color: string | null;
}

/** 重ねたヒストグラムの高さ: 山の頂上を揃える・面積を揃える・細胞の数のまま。 */
export type HistScale = "max" | "area" | "count";

export interface PlotExtras {
  layers: readonly Layer[];
  histScale: HistScale;
  /** 重ねたヒストグラムを、段に分けて並べる。 */
  histStack: boolean;
  /** 点の色にするチャネル。null = 密度。 */
  zChannel: string | null;
  /** すべてのサンプルの細胞を、1枚にまとめて描く。 */
  pool: boolean;
  /** ヒートマップの列にするチャネル。null = 蛍光の全部。 */
  columns: readonly string[] | null;
  /** ヒートマップの色を、列ごとの最小〜最大に合わせる。 */
  columnScale: boolean;
  /** ヒストグラムに当てはめるもの。 */
  fit: FitModel | null;
}

export const NO_EXTRAS: PlotExtras = Object.freeze({
  layers: Object.freeze([]) as readonly Layer[], histScale: "max", histStack: false, zChannel: null, pool: false,
  columns: null, columnScale: false, fit: null,
});

const same = (a: Omit<Layer, "color">, b: Omit<Layer, "color">) =>
  a.sampleId === b.sampleId && a.gateId === b.gateId;

export const findLayer = (x: PlotExtras, which: Omit<Layer, "color">): Layer | undefined =>
  x.layers.find((l) => same(l, which));

/**
 * 重ねる・外す。色はまだ使っていない順に付ける（土台の青は飛ばす）。
 * 集団はそのゲートの色。先に同じ色のものがあれば、ほかの色にする。
 */
export function toggleLayer(
  x: PlotExtras, which: Omit<Layer, "color">, gateColor: (gateId: string) => string | null,
): PlotExtras {
  if (findLayer(x, which)) return { ...x, layers: x.layers.filter((l) => !same(l, which)) };
  const used = new Set(x.layers.map((l) => l.color ?? (l.gateId ? gateColor(l.gateId) : null)));
  const own = which.sampleId === null && which.gateId ? gateColor(which.gateId) : null;
  const colors = GATE_COLORS.slice(1);
  const color = own && !used.has(own)
    ? null
    : (colors.find((c) => !used.has(c)) ?? colors[x.layers.length % colors.length]!);
  return { ...x, layers: [...x.layers, { ...which, color }] };
}

export const paintLayer = (x: PlotExtras, which: Omit<Layer, "color">, color: string): PlotExtras =>
  ({ ...x, layers: x.layers.map((l) => (same(l, which) ? { ...l, color } : l)) });

/** 横軸のチャネルを替えた図に足すもの。手で決めた山の位置は、前のチャネルの値なので忘れる。 */
export const onNewAxis = (x: PlotExtras): PlotExtras =>
  (x.fit && x.fit.at !== null ? { ...x, fit: { ...x.fit, at: null } } : x);

// ---- 書類 --------------------------------------------------------------------
/** 既定のままのものは書かない。 */
export function extrasToSpec(x: PlotExtras): Record<string, unknown> {
  return {
    ...(x.layers.length
      ? {
          layers: x.layers.map((l) => ({
            sample_id: l.sampleId, ...(l.gateId === undefined ? {} : { gate_id: l.gateId }), color: l.color,
          })),
        }
      : {}),
    ...(x.histScale === "max" ? {} : { hist_scale: x.histScale }),
    ...(x.histStack ? { hist_stack: true } : {}),
    ...(x.zChannel ? { color_channel: x.zChannel } : {}),
    ...(x.pool ? { pool: true } : {}),
    ...(x.columns ? { columns: [...x.columns] } : {}),
    ...(x.columnScale ? { column_scale: true } : {}),
    ...(x.fit ? { fit: fitRequest(x.fit) } : {}),
  };
}

const text = (v: unknown) => (typeof v === "string" && v ? v : null);

export function extrasFromSpec(spec: Record<string, unknown>): PlotExtras {
  const list = Array.isArray(spec.layers) ? (spec.layers as Record<string, unknown>[]) : [];
  const layers = list.filter((l) => l && typeof l === "object").map((l): Layer => ({
    sampleId: text(l.sample_id),
    ...("gate_id" in l ? { gateId: text(l.gate_id) } : {}),
    color: /^#[0-9a-f]{6}$/i.test(String(l.color)) ? String(l.color) : null,
  })).filter((l) => l.sampleId || l.gateId !== undefined); // 図そのものを重ねても、何も増えない
  const zChannel = text(spec.color_channel);
  const histScale = (["max", "area", "count"] as const).find((v) => v === spec.hist_scale) ?? "max";
  const histStack = spec.hist_stack === true;
  const pool = spec.pool === true;
  const columns = Array.isArray(spec.columns) ? spec.columns.filter((c): c is string => !!text(c)) : null;
  const columnScale = spec.column_scale === true;
  const fit = readFit(spec.fit);
  return layers.length || zChannel || histStack || pool || histScale !== "max" || columns || columnScale || fit
    ? { layers, histScale, histStack, zChannel, pool, columns, columnScale, fit }
    : NO_EXTRAS;
}
