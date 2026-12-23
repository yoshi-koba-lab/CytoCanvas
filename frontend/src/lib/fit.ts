/** 細胞周期と分裂回数（CFSE）の当てはめ。計算はサーバ（backend/core/fits.py）で、ここは名前と選び方だけ。 */
import type { ChannelMeta, FitResult } from "../api/types.ts";
import { STATS, formatStat } from "./statistics.ts";
import type { StatKind } from "./statistics.ts";

export type FitKind = "cycle" | "cfse";

/** 基準の山（G1、分裂していない細胞）の位置の決め方。どちらも無ければ、データから探す。 */
export interface FitAnchor {
  /** データの値。 */
  at: number | null;
  /** このサンプルの、同じ集団で決める。 */
  like: string | null;
}

export interface FitModel extends FitAnchor {
  kind: FitKind;
}

interface FitInfo {
  label: string;
  /** 基準の山の位置の呼び名。 */
  anchor: string;
  /** その染色に使う色素の名前。 */
  dyes: RegExp;
  /** 図に書く結果。後ろのものは、大きい図にだけ書く。 */
  small: readonly StatKind[];
  large: readonly StatKind[];
  /** 図から統計の表に加える列。 */
  table: readonly StatKind[];
}

export const FITS: Record<FitKind, FitInfo> = {
  cycle: {
    label: "細胞周期",
    anchor: "G1 の位置",
    dyes: /\bPI\b|propidium|DAPI|hoechst|\b7-?AAD\b|DRAQ ?5|dye ?cycle|fx ?cycle|\bDNA\b/i,
    small: ["cycle.under", "cycle.g1", "cycle.s", "cycle.g2m", "cycle.over", "cycle.cv"],
    large: ["cycle.ratio"],
    table: ["cycle.g1", "cycle.s", "cycle.g2m"],
  },
  cfse: {
    label: "分裂回数（CFSE）",
    anchor: "0 世代の位置",
    dyes: /\bCFSE\b|\bCFDA\b|cell ?trace|\bCT(V|Y|FR)\b|\bVPD ?450\b|proliferation|tag-?it/i,
    small: ["cfse.divided", "cfse.division_index", "cfse.proliferation_index"],
    large: ["cfse.expansion_index", "cfse.replication_index"],
    table: ["cfse.divided", "cfse.division_index", "cfse.proliferation_index"],
  },
};

export const FIT_KINDS = Object.keys(FITS) as FitKind[];

/** 当てはめから出す統計なら、その種類と、サーバの値の名前。 */
export function fitStat(stat: StatKind): { kind: FitKind; value: string } | null {
  const { fit } = STATS[stat];
  return fit ? { kind: fit, value: stat.slice(fit.length + 1) } : null;
}

/** サーバに頼む形。 */
export const fitRequest = ({ kind, at, like }: FitModel) =>
  ({ kind, ...(at === null ? {} : { at }), ...(at === null && like ? { like } : {}) });

/** その色素らしい蛍光チャネル。名前で分からなければ null。 */
export function dyeChannel(
  kind: FitKind, channels: readonly ChannelMeta[], labelOf: (channel: string) => string,
): string | null {
  const { dyes } = FITS[kind];
  const fluor = channels.filter((c) => c.is_fluor && c.main !== false);
  return fluor.find((c) => dyes.test(`${c.name} ${labelOf(c.name)}`))?.name ?? null;
}

/** 図に書く結果。割合が 0 に近い sub-G1 などは省く。 */
export function fitLines(fit: FitResult, large: boolean): { id: string; text: string }[] {
  if (fit.problem !== undefined) return [];
  const { small, large: more } = FITS[fit.kind];
  return [...small, ...(large ? more : [])].flatMap((stat) => {
    const { value } = fitStat(stat)!;
    const v = fit.values[value];
    if ((value === "under" || value === "over") && !(v! >= 0.5)) return [];
    const { label, percent } = STATS[stat];
    const name = percent ? label.replace(/^% | %$/, "") : label;
    return [{ id: value, text: `${name} ${formatStat(v, stat)}${percent && v != null ? "%" : ""}` }];
  });
}

// ---- 書類 --------------------------------------------------------------------
export function readAnchor(v: unknown): FitAnchor {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const at = typeof o.at === "number" && Number.isFinite(o.at) && o.at > 0 ? o.at : null;
  return { at, like: at === null && typeof o.like === "string" && o.like ? o.like : null };
}

export function readFit(v: unknown): FitModel | null {
  const kind = FIT_KINDS.find((k) => k === (v as { kind?: unknown } | null)?.kind);
  return kind ? { kind, ...readAnchor(v) } : null;
}
