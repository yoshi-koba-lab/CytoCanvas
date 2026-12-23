/**
 * 列の役割と既定の軸。決めるのはサーバ（backend/core/channels.py・axes.py）で、
 * ここはサンプルに付いてきた答えを読むだけ。列名（"FSC-A" など）を決め打ちしない。
 */
import type { ChannelMeta, DisplaySpec, SampleMeta } from "../api/types.ts";

/** 既定の軸を決めるのに要るところだけ（古いサーバの応答や書類には axis が無い）。 */
export type HasChannels = {
  sample_id?: string;
  cytometer?: string;
  channels: { name: string; pnr?: number; axis?: ChannelMeta["axis"] }[];
};

/** 表示変換を1行の文字列にする（同じかどうかを比べる・キャッシュのキーにする）。 */
export function specKey(spec: DisplaySpec): string {
  const s = spec as { type?: string; T?: number; W?: number; M?: number; A?: number; cofactor?: number };
  return [s.type, s.T, s.W, s.M, s.A, s.cofactor].map((v) => (v == null ? "" : v)).join(":");
}

/** 最初に出すプロットの2軸（前方散乱 × 側方散乱。無ければある列で埋めたもの）。 */
export function plotAxesOf(sample: SampleMeta | null | undefined): [string | null, string | null] {
  const [x, y] = sample?.plot_axes ?? [];
  if (x && y) return [x, y];
  const names = (sample?.channels ?? []).map((c) => c.name);
  return [names[0] ?? null, names[1] ?? null];
}

/** 一覧に出す列のまとまり。 */
export interface ChannelSection {
  key: "scatter" | "fluor" | "derived" | "image" | "time" | "more" | "detector" | "other";
  title: string;
  channels: ChannelMeta[];
  /** はじめは畳んでおくか（S8 / A8 は1つのファイルに 400 列以上ある）。 */
  folded: boolean;
}

const SECTIONS: [ChannelSection["key"], string][] = [
  ["scatter", "散乱"],
  ["fluor", "蛍光"],
  ["derived", "UMAP・FlowSOM"],
  ["image", "画像から計算した値"],
  ["time", "時間"],
  ["more", "高さ・幅など"],
  ["detector", "分離前の検出器"],
  ["other", "その他"],
];
const FOLDED = new Set<ChannelSection["key"]>(["more", "detector", "other"]);
const MANY = 12;

function sectionOf(c: ChannelMeta): ChannelSection["key"] {
  const role =
    c.role ??
    (c.is_image ? "image" : c.is_time ? "time" : c.is_scatter ? "fsc" : c.is_fluor ? "fluor" : "other");
  if (role === "fsc" || role === "ssc" || role === "light") {
    return c.feature === "peak_time" ? "more" : "scatter";
  }
  return role === "fluor" && c.main === false ? "more" : role;
}

/** 列を役割ごとにまとめる。まとまりの中は FCS に書かれている順。 */
export function channelSections(channels: readonly ChannelMeta[]): ChannelSection[] {
  const by = new Map<string, ChannelMeta[]>();
  for (const c of channels) {
    const k = sectionOf(c);
    const list = by.get(k);
    if (list) list.push(c);
    else by.set(k, [c]);
  }
  return SECTIONS.flatMap(([key, title]) => {
    const list = by.get(key);
    if (!list) return [];
    return [{ key, title, channels: list, folded: FOLDED.has(key) || (key === "image" && list.length > MANY) }];
  });
}

/** 時間の列か。軸はサンプルごとの測定時間に合わせる（長さが違うと潰れるため）。 */
export function isTimeChannel(name: string | null | undefined): boolean {
  return /^(time([ _-]?(\d+|lsw|msw))?|hdr-t)$/i.test(String(name ?? "").trim());
}

/**
 * 何本かのサンプルの既定の軸を、全部が収まる1つにまとめる。
 * backend/core/axes.py の pool と同じ式。
 */
export function poolAxes(samples: readonly HasChannels[]): Record<string, DisplaySpec> {
  const seen = new Map<string, NonNullable<ChannelMeta["axis"]>[]>();
  for (const s of samples) {
    for (const c of s.channels ?? []) {
      if (!c.axis) continue;
      const list = seen.get(c.name);
      if (list) list.push(c.axis);
      else seen.set(c.name, [c.axis]);
    }
  }
  const out: Record<string, DisplaySpec> = {};
  for (const [name, all] of seen) {
    const type = all[0]!.type;
    const axes = all.filter((a) => a.type === type);
    const T = Math.max(...axes.map((a) => a.T));
    if (type !== "log") {
      out[name] = { type: "linear", T };
      continue;
    }
    const low = Math.min(...axes.map((a) => a.T / 10 ** (a.M ?? 4.5)));
    out[name] = { type: "log", T, M: Math.ceil(2 * Math.log10(T / low) - 1e-9) / 2 };
  }
  return out;
}

/**
 * 開いているサンプルの既定の軸。
 *
 * ★同じ装置のサンプルは同じ軸にする（測定どうしを見比べるため）。装置が違えば、
 *   同じ名前の列でも測れる範囲が違う（FSC-A の上限が 262,144 の装置と 8,000,000 の
 *   装置がある）ので、そこは揃えない。
 */
export interface AxisDefaults {
  /** 全サンプルが収まる軸。 */
  all: Record<string, DisplaySpec>;
  /** {装置: その装置の全サンプルが収まる軸}。 */
  by: Record<string, Record<string, DisplaySpec>>;
  /** {sample_id: 装置}。 */
  of: Record<string, string>;
}

const known = new WeakMap<readonly HasChannels[], AxisDefaults>();

export function axisDefaults(samples: readonly HasChannels[]): AxisDefaults {
  const hit = known.get(samples);
  if (hit) return hit;
  const groups = new Map<string, HasChannels[]>();
  const of: Record<string, string> = {};
  for (const s of samples) {
    const who = s.cytometer ?? "";
    if (s.sample_id) of[s.sample_id] = who;
    const g = groups.get(who);
    if (g) g.push(s);
    else groups.set(who, [s]);
  }
  const all = poolAxes(samples);
  const by: AxisDefaults["by"] = {};
  for (const [who, list] of groups) by[who] = groups.size > 1 ? poolAxes(list) : all;
  const out = { all, by, of };
  known.set(samples, out);
  return out;
}

/** 既定のままの軸か（全体のものか、どれかの装置のもの）。 */
export function isDefaultAxis(d: AxisDefaults, channel: string, spec: DisplaySpec): boolean {
  const k = specKey(spec);
  return [d.all, ...Object.values(d.by)].some((t) => t[channel] && specKey(t[channel]) === k);
}

/** 装置によって既定の軸が違う列か。 */
export function axesDiffer(d: AxisDefaults, channel: string): boolean {
  const keys = new Set<string>();
  for (const axes of Object.values(d.by)) {
    const spec = axes[channel];
    if (spec) keys.add(specKey(spec));
  }
  return keys.size > 1;
}
