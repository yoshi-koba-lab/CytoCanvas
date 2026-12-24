/** ゲートの並び（色・名前・親子・四分割の組）と、集団が変わったかの比べ方。 */
import type { Gate, GateCounts } from "../api/types.ts";

// ---------------------------------------------------------------------------
// グループ・サンプルごとの違い
// ---------------------------------------------------------------------------
type Members = readonly { id: string; samples: readonly string[] }[];

const GROUP_PREFIX = "group:";
/** サンプルごとに変えられる項目（backend/core/gating.py の SHAPE_KEYS と同じ）。 */
const SHAPE_KEYS = [
  "vertices", "corners", "xmin", "xmax", "ymin", "ymax", "cx", "cy", "rx", "ry", "angle_rad",
  "lo", "hi", "xsplit", "ysplit", "open", "holes", "comp_key",
] as const satisfies readonly (keyof Gate)[];

/** 形をどこまで共有するか。 */
export type ShapeScope = "all" | "group" | "sample";

const groupIdOf = (groups: Members, sampleId: string | null): string | null =>
  groups.find((g) => !!sampleId && g.samples.includes(sampleId))?.id ?? null;

/** 形を丸ごと入れ替える（重ねるだけだと、違う形の頂点や角が混ざる）。 */
const withNewShape = (g: Gate, shape: Partial<Gate>): Gate =>
  ({ ...g, ...Object.fromEntries(SHAPE_KEYS.map((k) => [k, undefined])), ...shape });

/** グループの所属が変わると、中身が変わり得るゲートか。 */
export const dependsOnGroup = (g: Gate): boolean =>
  !!g.only_group || Object.keys(g.variants ?? {}).some((k) => k.startsWith(GROUP_PREFIX));

/** そのサンプルに使う形にしたゲート。違いが無ければ、渡されたものをそのまま返す。 */
export function gateFor(g: Gate, sampleId: string | null, groups: Members): Gate {
  if (!g.only_group && !g.variants) return g;
  const group = groupIdOf(groups, sampleId);
  if (g.only_group && g.only_group !== group) return { ...g, applies_to: [] };
  const shape = g.variants?.[sampleId ?? ""] ?? (group ? g.variants?.[GROUP_PREFIX + group] : undefined);
  return shape ? withNewShape(g, shape) : g;
}

export function gatesFor(gates: Gate[], sampleId: string | null, groups: Members): Gate[] {
  if (!gates.some((g) => g.only_group || g.variants)) return gates;
  return gates.map((g) => gateFor(g, sampleId, groups));
}

/** サンプルごとの「id → ゲート」。サンプルによる違いが無ければ、1つを使い回す。 */
export function gateMaps(gates: Gate[], groups: Members): (sampleId: string | null) => ReadonlyMap<string, Gate> {
  const made = new Map<Gate[] | string, ReadonlyMap<string, Gate>>();
  const varied = gates.some((g) => g.only_group || g.variants);
  return (sampleId) => {
    const key = varied ? (sampleId ?? "") : gates;
    let m = made.get(key);
    if (!m) made.set(key, (m = new Map(gatesFor(gates, sampleId, groups).map((g) => [g.id, g]))));
    return m;
  };
}

/** いまそのサンプルで見えている形は、どこまで共有されているか。 */
export function shapeScopeOf(g: Gate, sampleId: string | null, groups: Members): ShapeScope {
  if (sampleId && g.variants?.[sampleId]) return "sample";
  const group = groupIdOf(groups, sampleId);
  return group && g.variants?.[GROUP_PREFIX + group] ? "group" : "all";
}

const shapeOf = (g: Gate): Partial<Gate> =>
  Object.fromEntries(SHAPE_KEYS.filter((k) => g[k] != null).map((k) => [k, g[k]]));

/** 形を、いま共有している範囲にだけ書き戻す（``shaped`` は {@link gateFor} の結果を動かしたもの）。 */
export function withShape(g: Gate, shaped: Gate, sampleId: string | null, groups: Members): Gate {
  const scope = shapeScopeOf(g, sampleId, groups);
  if (scope === "all") return withNewShape(g, shapeOf(shaped));
  const key = scope === "sample" ? sampleId! : GROUP_PREFIX + groupIdOf(groups, sampleId)!;
  return { ...g, variants: { ...g.variants, [key]: shapeOf(shaped) } };
}

/**
 * 形を共有する範囲を変える。狭めるときは、いま見えている形から始める（動かない）。
 * 広げるときは、その範囲の形に戻る。
 */
export function withScope(g: Gate, scope: ShapeScope, sampleId: string | null, groups: Members): Gate {
  const group = groupIdOf(groups, sampleId);
  const variants = { ...g.variants };
  const seen = shapeOf(gateFor(g, sampleId, groups));
  if (sampleId) delete variants[sampleId];
  if (scope === "all" && group) delete variants[GROUP_PREFIX + group];
  if (scope === "sample" && sampleId) variants[sampleId] = seen;
  if (scope === "group" && group) variants[GROUP_PREFIX + group] ??= seen;
  return { ...g, variants: Object.keys(variants).length ? variants : null };
}

/** いま見えている形を、すべてのサンプルに使う。 */
export const withSharedShape = (g: Gate, sampleId: string | null, groups: Members): Gate =>
  ({ ...withNewShape(g, shapeOf(gateFor(g, sampleId, groups))), variants: null });

/**
 * `sampleId` での形を見本に、ほかのサンプル（`looked`）の形をそろえる。`moved` は、集団が
 * ずれている分だけ動かした形。載っていないサンプルは、見本と同じ形になる。
 */
export function withAligned(
  g: Gate,
  sampleId: string,
  looked: readonly string[],
  moved: Readonly<Record<string, Partial<Gate>>>,
  groups: Members,
  keyFor: (sampleId: string) => string | null,
): Gate {
  const model = shapeOf(gateFor(g, sampleId, groups));
  const plain = (s: Partial<Gate>) => JSON.stringify({ ...s, comp_key: null });
  const variants = { ...g.variants };
  for (const sid of looked) {
    delete variants[sid];
    const shape = { ...model, ...moved[sid], comp_key: keyFor(sid) };
    if (plain(shapeOf(gateFor({ ...g, variants }, sid, groups))) !== plain(shape)) variants[sid] = shape;
  }
  return { ...g, variants: Object.keys(variants).length ? variants : null };
}

/**
 * コントロールで決めた値（`at`: チャネル → 値）に、陽性側の下の端を合わせる。
 * 下の枠まで引いてある区間は、陰性を囲んでいるので、上の端を合わせる。
 */
export function withThresholds(g: Gate, at: Readonly<Record<string, number>>): Gate {
  const out = { ...g };
  const open = new Set(g.open);
  (["x", "y"] as const).forEach((axis, i) => {
    const v = at[g.channels?.[i] ?? ""];
    if (v === undefined) return;
    if (g.type === "quadrant") {
      out[`${axis}split`] = v;
      return;
    }
    const [lo, hi] = g.type === "range" ? (["lo", "hi"] as const) : ([`${axis}min`, `${axis}max`] as const);
    if (open.has(`${axis}-`) && !open.has(`${axis}+`)) {
      out[hi] = v;
      if ((out[lo] ?? -Infinity) >= v) out[lo] = v;
      return;
    }
    out[lo] = v;
    open.delete(`${axis}-`);
    if ((out[hi] ?? Infinity) <= v) {
      out[hi] = v;
      open.add(`${axis}+`);
    }
  });
  if (g.type === "rect") {
    const { xmin, xmax, ymin, ymax } = out as Required<Gate>;
    out.vertices = [[xmin, ymin], [xmax, ymin], [xmax, ymax], [xmin, ymax]];
  }
  out.open = open.size ? [...open] : undefined;
  return out;
}

/** どのサンプルに使うか。``some`` は、選んだ何本か（取り込んだゲートなど）。 */
export type GateTarget = ShapeScope | "some";

export function targetOf(g: Gate, sampleId: string | null): GateTarget {
  if (g.only_group) return "group";
  const a = g.applies_to;
  if (!a || a === "all") return "all";
  return a.length === 1 && a[0] === sampleId ? "sample" : "some";
}

export function withTarget(g: Gate, target: ShapeScope, sampleId: string | null, groups: Members): Gate {
  return {
    ...g,
    applies_to: target === "sample" && sampleId ? [sampleId] : "all",
    only_group: target === "group" ? groupIdOf(groups, sampleId) : null,
  };
}

/** その集団の中に、ゲートがあるか。 */
export const hasInside = (gates: readonly Gate[], gateId: string | null): boolean =>
  gates.some((g) => (g.parent ?? null) === gateId);

/** 図の上に引いた形を持つか（組み合わせと、1個ずつ選んだ細胞の集団は持たない）。 */
export const hasShape = (g: Gate): boolean => g.type !== "boolean" && g.type !== "events";

/** 演算ゲートの相手の id（``"!g1"`` = g1 に入らない、の印は外す）。古い書類は ``{gate: "g1"}`` の形もある。 */
export function operandsOf(g: Gate): string[] {
  if (String(g.type ?? "").toLowerCase() !== "boolean") return [];
  const raw = g.operands ?? (g as { gates?: unknown }).gates;
  return (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).flatMap((t: unknown) => {
    const o = t && typeof t === "object" ? (t as { gate?: unknown; id?: unknown }) : null;
    const id = String((o ? (o.gate ?? o.id) : t) ?? "").replace(/^[!~\s]+/, "").trim();
    return id ? [id] : [];
  });
}

/** 1つのゲートの、中身のイベントを決めているところ（名前や色は入らない）。 */
function shapeKey(g: Gate): string {
  return JSON.stringify([
    g.id, g.parent ?? null, g.type, g.channels ?? null, g.space ?? null,
    g.vertices ?? null,
    g.xmin ?? null, g.xmax ?? null, g.ymin ?? null, g.ymax ?? null,
    g.cx ?? null, g.cy ?? null, g.rx ?? null, g.ry ?? null, g.angle_rad ?? null,
    g.lo ?? null, g.hi ?? null, g.xsplit ?? null, g.ysplit ?? null, g.open ?? null, g.holes ?? null,
    g.quadrant ?? null, g.op ?? null, g.operands ?? null, g.events?.length ?? null,
    g.comp_key ?? null, g.applies_to ?? null,
  ]);
}

/**
 * その集団が変わったかどうかを見分ける文字列。祖先と演算の相手（AND/OR の元）まで
 * たどるので、親の形を動かしたときも変わる。全イベントは ""。
 */
export function populationKey(gates: ReadonlyMap<string, Gate>, gateId: string | null): string {
  if (!gateId) return "";
  const parts: string[] = [];
  const seen = new Set<string>();
  const stack = [gateId];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue; // 壊れた保存で親が輪になっていても止まる
    seen.add(id);
    const g = gates.get(id);
    if (!g) continue;
    parts.push(shapeKey(g));
    if (g.parent) stack.push(g.parent);
    stack.push(...operandsOf(g));
  }
  return parts.sort().join("|");
}

// ---------------------------------------------------------------------------
// 色と名前
// ---------------------------------------------------------------------------
export const GATE_COLORS = [
  "#1f4e79", "#b3462f", "#1e7a3c", "#7b4fa0", "#b26a00", "#00838f", "#a3195b", "#4e5b6e",
];

/** 全部のイベント（どのゲートにも入れていない母集団）の名前。 */
export const ROOT_LABEL = "全イベント";

export function populationName(gateId: string | null, gates: readonly { id: string; name: string }[]): string {
  return gateId ? (gates.find((g) => g.id === gateId)?.name ?? "（削除されたゲート）") : ROOT_LABEL;
}

/** 親の集団に対する割合。 */
export const percentText = (c: GateCounts, detailed = false): string => c.pct_parent.toFixed(detailed ? 2 : 1);

/** プロットに添える、名前と割合。`short` は割合だけ（狭いところ用）。 */
export function gateText(name: string, c: GateCounts | undefined, detailed = false): { full: string; short: string } {
  if (!c) return { full: name, short: "" };
  const short = `${percentText(c, detailed)}%`;
  return { full: detailed ? `${name}  ${c.n.toLocaleString("en-US")} (${short})` : `${name} ${short}`, short };
}

/** ゲートの色。決めていなければ、並びの順に割り当てる。 */
export function gateColorOf(gate: Gate, gates: readonly Gate[]): string {
  if (gate.color) return gate.color;
  const i = gates.findIndex((g) => g.id === gate.id);
  return GATE_COLORS[Math.max(0, i) % GATE_COLORS.length]!;
}

export interface Cluster {
  name: string;
  /** 白い背景での色。 */
  color: string;
}

/** クラスタの番号の列を、1つずつに分けているゲート。番号 → 名前と色。 */
export function clustersOf(gates: readonly Gate[], channel: string): Map<number, Cluster> {
  const out = new Map<number, Cluster>();
  for (const g of gates) {
    if (g.type !== "range" || g.channels?.[0] !== channel || g.lo == null || g.hi == null) continue;
    const k = Math.ceil(g.lo);
    if (k === Math.floor(g.hi) && !out.has(k)) out.set(k, { name: g.name, color: gateColorOf(g, gates) });
  }
  return out;
}

/** まだ使っていない名前（P1, P2, …）。 */
export function nextGateName(gates: readonly Gate[], prefix = "P"): string {
  const used = new Set(gates.map((g) => g.name));
  for (let i = 1; ; i += 1) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

/** 中身の分かる名前。もう使っていれば番号を付ける。 */
export function freeName(gates: readonly Gate[], name: string): string {
  return gates.some((g) => g.name === name) ? nextGateName([...gates, { name: `${name} 1` } as Gate], `${name} `) : name;
}

// ---------------------------------------------------------------------------
// 親子と、四分割の組
// ---------------------------------------------------------------------------
/** 子孫の id（自分は含まない）。 */
export function descendantsOf(gates: readonly Gate[], id: string): Set<string> {
  const out = new Set<string>();
  for (let n = -1; n !== out.size; ) {
    n = out.size;
    for (const g of gates) {
      if (g.id !== id && g.parent && (g.parent === id || out.has(g.parent))) out.add(g.id);
    }
  }
  return out;
}

/** 先祖の id（近い順。自分は含まない）。 */
export function ancestorsOf(gates: readonly Gate[], id: string): string[] {
  const byId = new Map(gates.map((g) => [g.id, g]));
  const out: string[] = [];
  for (let p = byId.get(id)?.parent; p && byId.has(p) && p !== id && !out.includes(p); p = byId.get(p)!.parent) out.push(p);
  return out;
}

/** 上から順に並べた木。親が見つからないゲートは、いちばん上に置く。 */
export function gateRows(gates: readonly Gate[]): { gate: Gate; depth: number }[] {
  const ids = new Set(gates.map((g) => g.id));
  const kids = new Map<string | null, Gate[]>();
  for (const g of gates) {
    const p = g.parent && ids.has(g.parent) ? g.parent : null;
    kids.set(p, [...(kids.get(p) ?? []), g]);
  }
  const out: { gate: Gate; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const gate of kids.get(parent) ?? []) {
      out.push({ gate, depth });
      walk(gate.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** 四分割の4枚を束ねる印。無ければ null。 */
export function quadrantGroupOf(g: Gate): string | null {
  return (g.type === "quadrant" && g.quadrant_group) || null;
}

/** 一緒に動かす・一緒に消すゲート（四分割なら十字の4枚、それ以外は自分だけ）。 */
export function gateSiblings(gates: readonly Gate[], gate: Gate): Gate[] {
  const group = quadrantGroupOf(gate);
  return group ? gates.filter((g) => quadrantGroupOf(g) === group) : [gate];
}
