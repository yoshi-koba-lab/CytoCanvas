/** 表と図に出す統計の種類・書き方と、グループの平均とばらつき。 */

import type { FitKind } from "./fit.ts";

type Generation = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** 当てはめから出すものは「種類.値の名前」（backend/core/fits.py の values）。 */
type FitStat =
  | `cycle.${"g1" | "s" | "g2m" | "under" | "over" | "cv" | "ratio"}`
  | `cfse.${"divided" | "division_index" | "proliferation_index" | "expansion_index" | "replication_index" | Generation}`;

export type StatKind =
  | "n" | "pct_parent" | "pct_total" | "pct_of"
  | "median" | "mean" | "gmfi" | "rcv" | "rcv_mad" | "cv" | "sd" | "rsd"
  | "pct_negative" | "pct_saturated" | FitStat;

export interface StatInfo {
  label: string;
  /** 見出しに添える説明（計算の仕方）。 */
  title?: string;
  /** 蛍光などの列ごとに出す統計か。 */
  channel: boolean;
  /** % で書くか。 */
  percent: boolean;
  /** 細胞周期か分裂回数の当てはめから出すもの。 */
  fit?: FitKind;
}

const cycle = (label: string, title?: string, percent = true): StatInfo =>
  ({ label, title, channel: true, percent, fit: "cycle" });
const cfse = (label: string, title?: string, percent = false): StatInfo =>
  ({ label, title, channel: true, percent, fit: "cfse" });
const generation = (i: Generation) =>
  ({ [`cfse.${i}`]: cfse(`${i} 世代 %`, `${i} 回分裂した細胞の割合`, true) }) as Record<`cfse.${Generation}`, StatInfo>;

export const STATS: Record<StatKind, StatInfo> = {
  pct_parent: { label: "親の %", channel: false, percent: true },
  pct_total: { label: "全体の %", channel: false, percent: true },
  pct_of: { label: "ほかの母集団に対する %", channel: false, percent: true },
  n: { label: "個数", channel: false, percent: false },
  median: { label: "中央値", title: "いわゆる MFI", channel: true, percent: false },
  mean: { label: "平均", channel: true, percent: false },
  gmfi: { label: "gMFI*", title: "対数に近い目盛りの上での平均を、元の値に戻したもの", channel: true, percent: false },
  rcv: { label: "rCV", title: "½(P84.13 − P15.87) / |中央値| × 100（FlowJo と同じ）", channel: true, percent: true },
  cv: { label: "CV", title: "SD / |平均| × 100", channel: true, percent: true },
  sd: { label: "SD", channel: true, percent: false },
  rsd: { label: "rSD", title: "1.4826 × MAD", channel: true, percent: false },
  rcv_mad: { label: "rCV (MAD)", title: "1.4826 × MAD / |中央値| × 100", channel: true, percent: true },
  pct_negative: { label: "負の値の %", channel: true, percent: true },
  pct_saturated: { label: "上限の %", title: "検出器の上限に張り付いた割合", channel: true, percent: true },
  "cycle.g1": cycle("G1 %"),
  "cycle.s": cycle("S %"),
  "cycle.g2m": cycle("G2/M %"),
  "cycle.under": cycle("sub-G1 %", "G1 の山より下の細胞の割合"),
  "cycle.over": cycle(">G2/M %", "G2/M の山より上の細胞の割合"),
  "cycle.cv": cycle("CV", "G1 の山の CV"),
  "cycle.ratio": cycle("G2/G1", "G2/M と G1 の山の位置の比", false),
  "cfse.divided": cfse("% Divided", "はじめにいた細胞のうち、分裂したものの割合（FlowJo と同じ）", true),
  "cfse.division_index": cfse("Division Index", "はじめにいた細胞1個あたりの、分裂の回数（FlowJo と同じ）"),
  "cfse.proliferation_index": cfse("Proliferation Index", "分裂した細胞1個あたりの、分裂の回数（FlowJo と同じ）"),
  "cfse.expansion_index": cfse("Expansion Index", "全体の細胞が何倍に増えたか（FlowJo と同じ）"),
  "cfse.replication_index": cfse("Replication Index", "分裂した細胞が何倍に増えたか（FlowJo と同じ）"),
  ...generation(0), ...generation(1), ...generation(2), ...generation(3), ...generation(4),
  ...generation(5), ...generation(6), ...generation(7), ...generation(8),
};

export const isStatKind = (v: unknown): v is StatKind => typeof v === "string" && Object.hasOwn(STATS, v);

/** 表に出す書き方。割合は有効3桁、蛍光は大きいほど桁を落とす。 */
export function formatStat(v: number | null | undefined, kind: StatKind): string {
  if (v == null || !Number.isFinite(v)) return "–";
  if (kind === "n") return Math.round(v).toLocaleString("en-US");
  const a = Math.abs(v);
  if (STATS[kind].percent) {
    if (a >= 100) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
    return v.toFixed(a >= 10 ? 1 : a >= 1 || a === 0 ? 2 : 3);
  }
  const digits = a >= 100 ? 0 : a >= 10 ? 1 : 2;
  return v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export interface Summary {
  n: number;
  mean: number;
  /** 不偏標準偏差。1本しかなければ null。 */
  sd: number | null;
  sem: number | null;
}

export function summarize(values: readonly number[]): Summary | null {
  const n = values.length;
  if (!n) return null;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { n, mean, sd: null, sem: null };
  const sd = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1));
  return { n, mean, sd, sem: sd / Math.sqrt(n) };
}

/** `lo` から `hi` を覆う、きりのよい目盛り（両端を含む）。 */
export function niceTicks(lo: number, hi: number, about = 4): number[] {
  if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1);
  const raw = (hi - lo) / Math.max(1, about);
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((k) => k * base >= raw * 0.999) ?? 10) * base;
  const from = Math.floor(lo / step + 1e-9);
  const to = Math.ceil(hi / step - 1e-9);
  return Array.from({ length: to - from + 1 }, (_, i) => Number(((from + i) * step).toPrecision(12)));
}
