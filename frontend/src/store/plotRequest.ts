/** タイル1枚を描くための要求（画面のワークシートと、図の書き出しが同じものを使う）。 */
import type { ChannelMeta, DisplaySpec, Gate, SampleMeta } from "../api/types.ts";
import type { PlotExtras } from "../lib/extras.ts";
import { fitRequest } from "../lib/fit.ts";
import type { FitModel } from "../lib/fit.ts";
import { GATE_COLORS, ROOT_LABEL, clustersOf, gateColorOf, operandsOf, populationKey } from "../lib/gates.ts";
import type { Cluster } from "../lib/gates.ts";
import { firstChannels } from "../lib/analysis.ts";
import { axisCount, hasPlane, styleOf, useDisplayStore } from "./display.ts";
import { fallbackDisplayRange, resolveDisplayRange } from "../lib/ranges.ts";
import type { PlotMode, PlotStyle } from "./display.ts";
import type { RangeMode } from "../lib/ranges.ts";
import type { Tile } from "../layout/tiles.ts";
import type { ReliefStyle } from "../render/relief/field.ts";
import { useCompStore } from "./comp.ts";
import { gateApplies } from "./gates.ts";
import { displayName } from "./session.ts";
import type { PlotJob, TileRequest } from "./tileFetch.ts";

export interface PlotEnv {
  specOf: (channel: string | null, sampleId: string | null) => DisplaySpec;
  fixedRanges: Record<string, [number, number]>;
  histBins: number;
  compKey: string | null;
  /** 密度プロットの描き方。 */
  style: PlotStyle;
}

/** いまの設定（画面を持たない書き出しから使う）。 */
export function currentEnv(): PlotEnv {
  const d = useDisplayStore.getState();
  return {
    specOf: (channel, sampleId) => d.specFor(channel, sampleId),
    fixedRanges: d.fixedRanges,
    histBins: d.plot.histBins,
    style: styleOf(d.plot),
    compKey: useCompStore.getState().compKey,
  };
}

/** 軸の決まりごと。 */
export interface AxisSetup {
  channel: string | null;
  spec: DisplaySpec;
  mode: RangeMode;
  /** 固定のときの範囲（display space）。 */
  range: [number, number];
}

export function axisSetup(t: Tile, axis: "x" | "y", sampleId: string | null, env: PlotEnv): AxisSetup {
  const channel = axis === "x" ? t.xChannel : t.yChannel;
  const spec = env.specOf(channel, sampleId);
  const own = axis === "x" ? t.xRange : t.yRange;
  return {
    channel,
    spec,
    mode: axis === "x" ? t.xRangeMode : t.yRangeMode,
    range: resolveDisplayRange("fixed", channel, spec, env.fixedRanges, own) ?? fallbackDisplayRange(spec),
  };
}


/** 軸の範囲（display space）。null = 自動（サーバがデータから決める）。 */
export function tileRange(t: Tile, axis: "x" | "y", sampleId: string | null, env: PlotEnv) {
  const channel = axis === "x" ? t.xChannel : t.yChannel;
  return resolveDisplayRange(
    axis === "x" ? t.xRangeMode : t.yRangeMode,
    channel,
    env.specOf(channel, sampleId),
    env.fixedRanges,
    axis === "x" ? t.xRange : t.yRange,
  );
}

/** ヒートマップの行: 図の集団の、すぐ下の集団。 */
const isRow = (t: Tile, g: Gate, sampleId: string) =>
  (g.parent ?? null) === (t.gateId ?? null) && gateApplies(g, sampleId);

/** 描けない理由（描けるなら null）。 */
export function tileProblem(
  t: Tile,
  sample: SampleMeta | null,
  gates: ReadonlyMap<string, Gate>,
): string | null {
  if (!sample) return "このサンプルは閉じています";
  if (t.mode === "plate" && !sample.plate) return "このサンプルに、ウェルの記録はありません";
  const names = new Set(sample.channels.map((c) => c.name));
  if (t.gateId) {
    if (!gates.has(t.gateId)) return "このゲートは削除されています";
    // 上のゲート（演算の相手も）が1つでも当てられなければ、中身は決まらない
    const seen = new Set<string>();
    for (const todo = [t.gateId]; todo.length;) {
      const g = gates.get(todo.pop()!);
      if (!g || seen.has(g.id)) continue;
      seen.add(g.id);
      if (!gateApplies(g, sample.sample_id)) return `「${g.name}」は、このサンプルには使いません`;
      const lost = (g.channels ?? []).filter((c) => !names.has(c));
      if (lost.length) return `「${g.name}」の軸（${lost.join("・")}）がありません`;
      if (g.parent) todo.push(g.parent);
      todo.push(...operandsOf(g));
    }
  }
  if (t.mode === "heat" && ![...gates.values()].some((g) => isRow(t, g, sample.sample_id))) {
    return "この集団の中に、まだゲートがありません";
  }
  for (const ch of [t.xChannel, t.yChannel].slice(0, axisCount(t.mode))) {
    if (ch && !names.has(ch)) return `このサンプルに ${ch} はありません`;
  }
  return null;
}

type GatesOf = (sampleId: string | null) => ReadonlyMap<string, Gate>;

/** 図が描くサンプル。 */
export interface Drawn {
  /** まとめて描く図では、軸と名前の決まりごとを借りる1つ（どれを選んでいても変わらない）。 */
  sampleId: string | null;
  /** まとめて描くサンプル。1つだけの図なら null。 */
  pool: string[] | null;
}

/** その図が描けるサンプル。中身が同じもの（二重の書き出し）は、1つだけ数える。 */
const drawable = (t: Tile, samples: readonly SampleMeta[], gatesOf: GatesOf): string[] =>
  samples.filter((s) => !s.duplicate_of && !tileProblem(t, s, gatesOf(s.sample_id))).map((s) => s.sample_id);

/** `sampleId` は、選んでいるサンプルか、図に決めてあるサンプル。 */
export function drawnOf(
  t: Tile, sampleId: string | null, samples: readonly SampleMeta[], gatesOf: GatesOf,
): Drawn {
  const pool = t.extras.pool && t.mode !== "plate" ? drawable(t, samples, gatesOf) : [];
  return pool.length ? { sampleId: pool[0]!, pool } : { sampleId, pool: null };
}

/** マスの細かさと、色（密度の順位）が要るか。`large` は大きく映すプロット。 */
export function gridDetail(mode: PlotMode, large: boolean) {
  if (mode === "contour") return { bins: 256, rank: false }; // ぼかすので、細かくしても同じ
  if (mode === "dot") return { bins: 512, rank: false };
  const bins = large ? 512 : 256;
  return { bins, sigma: bins * 0.0094, rank: true }; // ぼかしは、軸に対して同じ幅
}

const PLAIN = { z: null, pool: null, heat: null, fit: null, relief: null, kinds: [] };

/** 軸が決まっていない（描きようがない）なら null。 */
export function tileRequest(
  t: Tile, sampleId: string | null, env: PlotEnv, large = false,
  { z, pool, heat, fit, relief, kinds }: Pick<Overlay, "z" | "pool" | "heat" | "fit" | "relief" | "kinds"> = PLAIN,
): TileRequest | null {
  if (!sampleId) return null;
  const axis = (name: "x" | "y", channel: string) => ({
    channel,
    display: env.specOf(channel, sampleId),
    range: tileRange(t, name, sampleId, env),
    range_space: "display" as const,
  });
  const common = { sample_id: sampleId, gate_id: t.gateId, comp_key: env.compKey, ...(pool ? { pool } : {}) };
  if (t.mode === "heat") {
    if (!heat?.rows.length || !heat.columns.length) return null;
    const channels = heat.columns.map(({ channel, spec, range }) =>
      ({ channel, display: spec, range, range_space: "display" as const }));
    return { kind: "heat", req: { ...common, rows: heat.rows.map((r) => r.id), channels } };
  }
  if (!t.xChannel || (axisCount(t.mode) === 2 && !t.yChannel)) return null;
  if (t.mode === "hist") {
    const model = fit ? { model: fitRequest(fit) } : {};
    return { kind: "hist", req: { ...common, ...axis("x", t.xChannel), bins: env.histBins, ...model } };
  }
  if (t.mode === "plate") return { kind: "plate", req: { ...common, ...axis("x", t.xChannel) } };
  return {
    kind: "grid",
    req: {
      ...common,
      x: axis("x", t.xChannel),
      y: axis("y", t.yChannel!),
      ...(relief ? { bins: 512, rank: false, relief: true } : gridDetail(t.mode, large)),
      ...(kinds.length ? { kinds: kinds.map((k) => k.id) } : {}),
      ...(z ? { z: { channel: z.channel, display: z.spec, range: z.range, range_space: "display" }, bins: 512 } : {}),
    },
  };
}

/** 色にするチャネル。目盛は、横軸や縦軸に置いたときと同じ範囲にする。 */
function colorOf(c: ChannelMeta, sampleId: string, env: PlotEnv, gates: readonly Gate[]): NonNullable<Overlay["z"]> {
  const channel = c.name;
  if (c.feature === "cluster") {
    // 番号は、軸の設定によらず、そのまま使う
    const spec: DisplaySpec = { type: "linear", T: c.top ?? 1 };
    return { channel, spec, range: [0, 1], clusters: clustersOf(gates, channel) };
  }
  const spec = env.specOf(channel, sampleId);
  const range = resolveDisplayRange("fixed", channel, spec, env.fixedRanges, null) ?? fallbackDisplayRange(spec);
  return { channel, spec, range, clusters: null };
}

// ---------------------------------------------------------------------------
// 重ねるもの
// ---------------------------------------------------------------------------
/** 重ねるもの1つを、いまの図に当てはめたもの。 */
export interface LayerView {
  /** データとの対応（render/plotData.ts の LayerData.id）。 */
  id: string;
  sampleId: string;
  /** まとめて描くサンプル（重ねるのが1つのサンプルなら null）。 */
  pool: string[] | null;
  gateId: string | null;
  /** 白い背景での色。 */
  color: string;
  name: string;
  /** このサンプルでは描けない理由。 */
  problem: string | null;
}

export interface Overlay {
  /** 土台の名前（凡例に出す）。 */
  name: string;
  layers: LayerView[];
  extras: PlotExtras;
  /** 土台にまとめて描くサンプル。 */
  pool: string[] | null;
  /** 色にするチャネル。このサンプルに無ければ、密度のまま。 */
  z: {
    channel: string;
    spec: DisplaySpec;
    range: [number, number];
    /** クラスタの番号なら、番号ごとの名前と色。 */
    clusters: Map<number, Cluster> | null;
  } | null;
  /** ヒートマップの行と列。 */
  heat: {
    rows: { id: string; name: string; color: string }[];
    columns: { channel: string; spec: DisplaySpec; range: [number, number] }[];
  } | null;
  /** 土台のヒストグラムに当てはめるもの。 */
  fit: FitModel | null;
  /** 立体に描くときの描き方。重ね描きと、チャネルの値で色を付けた図は、スタンダードで描く。 */
  relief: ReliefStyle | null;
  /** 粒の色を決めるゲート（後のものほど優先）。 */
  kinds: Kind[];
}

/** 細胞の種類。`main` でないのは、中のゲートへ進む途中にあるだけの集団。 */
export interface Kind {
  id: string;
  color: string;
  main: boolean;
}

/** 分けられる種類の数（backend/api/plot.py の MAX_KINDS）。 */
const MOST_KINDS = 250;

/** 描いている集団の中のゲートを、上から順に。細胞は、いちばん奥のゲートの色になる。 */
function kindsOf(gateId: string | null, gates: readonly Gate[]): Kind[] {
  const under = (id: string | null) => gates.filter((g) => (g.parent ?? null) === id);
  const out: Kind[] = [];
  for (let level = under(gateId), seen = new Set<string>(); level.length;) {
    const next: Gate[] = [];
    for (const g of level) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      const inside = under(g.id);
      out.push({ id: g.id, color: gateColorOf(g, gates), main: !inside.length || under(g.parent ?? null).length > 1 });
      next.push(...inside);
    }
    level = next;
  }
  return out.slice(-MOST_KINDS);
}

/** まとめて描いたときの、サンプルの名前。 */
export const ALL_SAMPLES = "すべてのサンプル";

/** ヒートマップの行と列。列は、描くサンプルのどれにもあるものだけ。 */
function heatOf(t: Tile, drawn: readonly SampleMeta[], env: PlotEnv, gates: readonly Gate[]): Overlay["heat"] {
  const first = drawn[0];
  if (!first) return null;
  const has = (s: SampleMeta, name: string) => s.channels.find((c) => c.name === name);
  const names = t.extras.columns ?? firstChannels(first.channels, (name) => !!has(first, name)?.stain);
  return {
    rows: gates.filter((g) => drawn.some((s) => isRow(t, g, s.sample_id)))
      .map((g) => ({ id: g.id, name: g.name || g.id, color: gateColorOf(g, gates) })),
    columns: names.filter((name) => drawn.every((s) => has(s, name)))
      .map((name) => {
        const { channel, spec, range } = colorOf(has(first, name)!, first.sample_id, env, gates);
        return { channel, spec, range };
      }),
  };
}

export function overlayOf(
  t: Tile, shownId: string | null, env: PlotEnv, samples: readonly SampleMeta[], gatesOf: GatesOf,
): Overlay {
  const { sampleId, pool } = drawnOf(t, shownId, samples, gatesOf);
  const sampleOf = (id: string | null) => samples.find((s) => s.sample_id === id) ?? null;
  const gates = [...gatesOf(sampleId).values()];
  const base = sampleOf(sampleId);
  const seen = new Set([`${pool ? "*" : sampleId}|${t.gateId ?? ""}`]);
  const layers = (hasPlane(t.mode) ? t.extras.layers : []).flatMap((l): (LayerView & { own: [string, string] })[] => {
    const sid = l.sampleId ?? sampleId;
    const gateId = l.gateId === undefined ? t.gateId : l.gateId;
    const sample = sampleOf(sid);
    const gate = gates.find((g) => g.id === gateId);
    const together = l.sampleId === null && !!pool;
    const id = `${together ? "*" : sid}|${gateId ?? ""}`;
    // 閉じたサンプル・消したゲートと、土台と同じものは、無いものとして扱う
    if (!sid || !sample || (gateId && !gate) || seen.has(id)) return [];
    seen.add(id);
    const able = together ? drawable({ ...t, gateId }, samples, gatesOf) : [];
    return [{
      id, gateId,
      sampleId: able[0] ?? sid,
      pool: able.length ? able : null,
      color: l.color ?? (l.sampleId === null && gate ? gateColorOf(gate, gates) : GATE_COLORS[1]!),
      name: "", own: [together ? ALL_SAMPLES : displayName(sample), gate?.name ?? ROOT_LABEL],
      problem: able.length ? null : tileProblem({ ...t, gateId }, sample, gatesOf(sid)),
    }];
  });
  // 違うところだけを名前にする（サンプルだけ違えばサンプル名、集団だけ違えば集団名）
  const which = [
    layers.some((l) => (pool ? !l.pool : l.sampleId !== sampleId)), layers.some((l) => l.gateId !== t.gateId),
  ];
  const name = (own: readonly string[]) => own.filter((_, i) => which[i]).join(" · ");
  const z = t.extras.zChannel;
  const drawn = (pool ?? [sampleId]).map(sampleOf);
  const inAll = drawn.map((s) => s?.channels.find((c) => c.name === z));
  const color = z && sampleId && (t.mode === "density" || t.mode === "dot") && inAll.every(Boolean)
    ? colorOf(inAll[0]!, sampleId, env, gates)
    : null;
  const relief = t.mode === "density" && !color && !layers.length && env.style !== "standard" ? env.style : null;
  return {
    name: name([
      pool ? ALL_SAMPLES : base ? displayName(base) : "",
      gates.find((g) => g.id === t.gateId)?.name ?? ROOT_LABEL,
    ]),
    layers: layers.map(({ own, ...l }) => ({ ...l, name: name(own) })),
    extras: t.extras,
    pool,
    z: color,
    relief,
    kinds: relief === "bead" ? kindsOf(t.gateId ?? null, gates) : [],
    heat: t.mode === "heat" ? heatOf(t, drawn.filter((s) => s !== null), env, gates) : null,
    fit: t.mode === "hist" ? t.extras.fit : null,
  };
}

// ---------------------------------------------------------------------------
/** 1枚ぶんの、取るもの。 */
export interface PlotPlan {
  id: string;
  /** null なら取らない（軸が決まっていない・描けない）。 */
  job: PlotJob | null;
  /** 描けない理由。 */
  problem: string | null;
  /** これが変わったら取り直す。 */
  key: string;
}

export function planPlot(
  t: Tile, shownId: string | null, env: PlotEnv, samples: readonly SampleMeta[], gatesOf: GatesOf, large: boolean,
): PlotPlan {
  const { sampleId } = drawnOf(t, shownId, samples, gatesOf);
  const overlay = overlayOf(t, sampleId, env, samples, gatesOf);
  const { pool } = overlay;
  const base = tileRequest(t, sampleId, env, large, overlay);
  const sample = samples.find((s) => s.sample_id === sampleId) ?? null;
  const problem = base || t.mode === "heat" ? tileProblem(t, sample, gatesOf(sampleId)) : null;
  const layers = overlay.layers.filter((l) => !l.problem);
  const shape = (ids: readonly (string | null)[], gateId: string | null) =>
    [...new Set(ids.map((id) => populationKey(gatesOf(id), gateId)))];
  return {
    id: t.id,
    job: base && !problem ? { base, layers } : null,
    problem,
    // ゲートの形が変われば取り直すが、名前や色では取り直さない
    key: problem ?? JSON.stringify([
      base, shape(pool ?? [sampleId], t.gateId), overlay.heat?.rows.map((r) => shape(pool ?? [sampleId], r.id)),
      layers.map((l) => [l.id, l.pool, shape(l.pool ?? [l.sampleId], l.gateId)]),
      overlay.fit?.like && shape([overlay.fit.like], t.gateId),
      overlay.kinds.map((k) => shape(pool ?? [sampleId], k.id)),
    ]),
  };
}
