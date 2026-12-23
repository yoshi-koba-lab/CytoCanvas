/** 統計の表の決めごと（どの列を並べるか・どのサンプルを数えるか・図の描き方）。書類に入る。 */
import { create } from "zustand";
import type { Gate, SampleMeta } from "../api/types.ts";
import { readAnchor } from "../lib/fit.ts";
import type { FitAnchor } from "../lib/fit.ts";
import { STATS, isStatKind } from "../lib/statistics.ts";
import type { StatKind } from "../lib/statistics.ts";
import { gateRows, populationName } from "../lib/gates.ts";
import type { SampleSection } from "./sampleGroups.ts";
import { displayName } from "./session.ts";

export interface StatColumn {
  id: string;
  /** null は全イベント。 */
  gateId: string | null;
  stat: StatKind;
  /** 蛍光の統計（中央値など）のときだけ。 */
  channel: string | null;
  /** `pct_of` の分母にする母集団。 */
  of: string | null;
  /** 当てはめから出す統計の、基準の山の位置。 */
  ref?: FitAnchor;
}

export type NewColumn = Omit<StatColumn, "id">;

export interface ChartStyle {
  kind: "bar" | "dot";
  error: "sd" | "sem" | "none";
  by: "group" | "sample";
}

export interface StatsDoc {
  /** null のあいだは、全部のゲートの「親の %」を並べる。 */
  columns: StatColumn[] | null;
  /** 数えるかどうかを変えたサンプル。決めていなければ、重複したものだけ外す。 */
  use: Record<string, boolean>;
  chart: ChartStyle;
  /** 値の大きさを、マスの色の濃さで見せる。 */
  shade: boolean;
}

interface StatsState extends StatsDoc {
  /** 図に出している列。 */
  picked: string[];
  sort: { id: string; dir: 1 | -1 } | null;
  set: (patch: Partial<StatsDoc & Pick<StatsState, "picked" | "sort">>) => void;
}

const CHART: ChartStyle = { kind: "bar", error: "sd", by: "group" };
export const EMPTY_STATS: StatsDoc = { columns: null, use: {}, chart: CHART, shade: false };

export const useStatsTable = create<StatsState>()((set) => ({
  ...EMPTY_STATS,
  picked: [],
  sort: null,
  set: (patch) => set(patch),
}));

/** 保存する分だけ。何も変えていなければ null。 */
export function statsDoc(s: StatsDoc = useStatsTable.getState()): StatsDoc | null {
  const { columns, use, chart, shade } = s;
  const same = !columns && !Object.keys(use).length && !shade && JSON.stringify(chart) === JSON.stringify(CHART);
  return same ? null : { columns, use, chart, shade };
}

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const one = <T extends string>(v: unknown, of: readonly T[], or: T): T => of.find((x) => x === v) ?? or;

/** 書類から読む。分からない列は落とす。 */
export function readStatsDoc(v: unknown): StatsDoc {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const chart = (o.chart && typeof o.chart === "object" ? o.chart : {}) as Record<string, unknown>;
  const columns = Array.isArray(o.columns)
    ? o.columns.flatMap((c: Record<string, unknown>, i): StatColumn[] => {
        if (!c || !isStatKind(c.stat)) return [];
        const channel = text(c.channel);
        if (STATS[c.stat].channel && !channel) return [];
        return [{
          id: text(c.id) ?? `c${i + 1}`, gateId: text(c.gateId), stat: c.stat, channel, of: text(c.of),
          ...(STATS[c.stat].fit ? { ref: readAnchor(c.ref) } : {}),
        }];
      })
    : null;
  const use = o.use && typeof o.use === "object" ? Object.entries(o.use) : [];
  return {
    columns,
    use: Object.fromEntries(use.filter((e): e is [string, boolean] => typeof e[1] === "boolean")),
    chart: {
      kind: one(chart.kind, ["bar", "dot"], CHART.kind),
      error: one(chart.error, ["sd", "sem", "none"], CHART.error),
      by: one(chart.by, ["group", "sample"], CHART.by),
    },
    shade: o.shade === true,
  };
}

// ---------------------------------------------------------------------------
// 列
// ---------------------------------------------------------------------------
/** 表に並べる列。消えたゲートの列は出さない（取り消せば戻る）。 */
export function columnsOf(columns: StatColumn[] | null, gates: readonly Gate[]): StatColumn[] {
  if (columns) {
    const has = (id: string | null) => id === null || gates.some((g) => g.id === id);
    return columns.filter((c) => has(c.gateId) && has(c.of));
  }
  if (!gates.length) return [{ id: "auto:", gateId: null, stat: "n", channel: null, of: null }];
  return gateRows(gates).map(({ gate }) => ({
    id: `auto:${gate.id}`, gateId: gate.id, stat: "pct_parent", channel: null, of: null,
  }));
}

const sameColumn = (a: NewColumn, b: NewColumn) =>
  a.gateId === b.gateId && a.stat === b.stat && a.channel === b.channel && a.of === b.of
  && a.ref?.at === b.ref?.at && a.ref?.like === b.ref?.like;

let serial = 0;
const newId = () => `c${Date.now().toString(36)}${(serial += 1).toString(36)}`;

/** `at` の位置に足す（`replace` なら、そこの列と入れ替える）。もうある列は足さない。 */
export function insertColumns(
  columns: readonly StatColumn[],
  added: readonly NewColumn[],
  at = columns.length,
  replace = false,
): StatColumn[] {
  const rest = columns.filter((_, i) => !(replace && i === at));
  const fresh = added.filter((c) => !rest.some((x) => sameColumn(x, c)));
  const old = replace ? columns[at] : undefined;
  const made = fresh.map((c, i) => ({ ...c, id: i === 0 && old ? old.id : newId() }));
  return [...rest.slice(0, at), ...made, ...rest.slice(at)];
}

/** 列を `to` の前へ動かす（`to` は動かす前の並びでの位置）。 */
export function moveColumn(columns: readonly StatColumn[], id: string, to: number): StatColumn[] {
  const from = columns.findIndex((c) => c.id === id);
  if (from < 0) return [...columns];
  const next = columns.filter((c) => c.id !== id);
  next.splice(to > from ? to - 1 : to, 0, columns[from]!);
  return next;
}

/** 列の見出し（2行目）。例: 「親の %」「P1 の %」「中央値 CD4」。 */
export function statLabel(
  c: Pick<StatColumn, "stat" | "channel" | "of">,
  gates: readonly Gate[],
  labelOf: (channel: string) => string,
): string {
  if (c.stat === "pct_of") return `${populationName(c.of, gates)} の %`;
  const { label } = STATS[c.stat];
  return c.channel ? `${label} ${labelOf(c.channel)}` : label;
}

/** そのサンプルを、平均・図・書き出しに入れるか。 */
export const isUsed = (use: Record<string, boolean>, s: SampleMeta): boolean =>
  use[s.sample_id] ?? !s.duplicate_of;

/** 値の順に並べる。値の無いサンプルは、いつも後ろ。 */
export function sortSamples<T extends { sample_id: string }>(
  samples: readonly T[],
  value: (sampleId: string) => number | null | undefined,
  dir: 1 | -1,
): T[] {
  return [...samples].sort((a, b) => {
    const [x, y] = [value(a.sample_id), value(b.sample_id)];
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    return (x - y) * dir;
  });
}

// ---------------------------------------------------------------------------
// コピー・CSV
// ---------------------------------------------------------------------------
export interface TableText {
  columns: readonly StatColumn[];
  sections: readonly SampleSection[];
  gates: readonly Gate[];
  use: Record<string, boolean>;
  grouped: boolean;
  sep: "\t" | ",";
  value: (sampleId: string, c: StatColumn) => number | null | undefined;
  labelOf: (channel: string) => string;
}

/** 表を文字にする（数値は丸めない）。数えないサンプルの行は入れない。 */
export function tableText({ columns, sections, gates, use, grouped, sep, value, labelOf }: TableText): string {
  const cell = (v: string | number | null | undefined) => {
    if (typeof v === "number") return Number.isFinite(v) ? String(Number(v.toPrecision(7))) : "";
    const s = v ?? "";
    return sep === "\t" ? s.replace(/[\t\r\n]+/g, " ") : /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = [
    ...(grouped ? ["グループ"] : []), "サンプル",
    ...columns.map((c) => `${populationName(c.gateId, gates)} | ${statLabel(c, gates, labelOf)}`),
  ];
  const rows = sections.flatMap((sec) => sec.samples.filter((s) => isUsed(use, s)).map((s) => [
    ...(grouped ? [sec.group?.name ?? ""] : []), displayName(s), ...columns.map((c) => value(s.sample_id, c)),
  ]));
  return [head, ...rows].map((r) => r.map(cell).join(sep)).join("\n") + "\n";
}
