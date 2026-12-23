/**
 * 細胞の集まり方から、ゲートの形を決める。
 *
 * 形を決めるのはサーバ（backend/core/autogate.py）。作るのは、手で引いたときと同じ道なので、
 * 名前・色・取り消し・枠まで届いたときの扱いも同じで、あとから自由に直せる。
 */
import api from "../api/client.ts";
import type { AutoGateResponse, Gate } from "../api/types.ts";
import type { PlotAxis } from "../components/plot/frame.ts";
import type { Ax, Px } from "../layout/gateShape.ts";
import { geomToGate, pxShown, pxv, shownPx, straightenPolyPx } from "../layout/gateShape.ts";
import { openAtBorder } from "../layout/gateDrag.ts";
import { freeName, withAligned, withThresholds } from "../lib/gates.ts";
import { chosenKey, useCompStore } from "./comp.ts";
import { exclusive } from "./document.ts";
import { createGate, editAll, reshapeGate } from "./gateEdit.ts";
import type { DrawnOn } from "./gateEdit.ts";
import { useGateStore } from "./gates.ts";
import { useUIStore } from "./ui.ts";

/** 指したところ。 */
export interface Pointed {
  on: DrawnOn;
  x: PlotAxis;
  /** ヒストグラムなら null。 */
  y: PlotAxis | null;
  ax: Ax;
  ay: Ax;
  at: Px;
  /** まとめて描いているサンプル。 */
  pool: string[] | null;
}

const say = (kind: "warning" | "info", text: string) => useUIStore.getState().push(kind, text);
const free = (name: string) => freeName(useGateStore.getState().gates, name);
const axis = (a: PlotAxis) =>
  ({ channel: a.channel!, display: a.spec, range: a.range, range_space: "display" as const });

/** 指したところの集団を囲む。軸に応じて、単一細胞の帯・安定した時間・区間・多角形のどれかになる。 */
export async function gateAt({ on, x, y, ax, ay, at, pool }: Pointed): Promise<void> {
  if (!on.sampleId || !x.channel) return;
  await exclusive("細胞の集まりを調べています…", "自動で囲む", async () => {
    const res = await api.auto.gate({
      sample_id: on.sampleId!,
      gate_id: on.gateId,
      x: axis(x),
      y: y?.channel ? axis(y) : null,
      at: [pxShown(ax, at.x), pxShown(ay, at.y)].slice(0, y ? 2 : 1),
      pool,
      comp_key: useCompStore.getState().compKey,
    });
    if (res.kind === "none") return say("warning", "そこには、囲める細胞の集まりがありません。");
    if (res.kind === "range") {
      const [lo, hi] = res.ends.map((d) => pxv(ax, shownPx(ax, d))) as [number, number];
      return createGate(geomToGate(
        { type: "range" as const, channels: [x.channel!] }, openAtBorder({ k: "rangeX", lo, hi }, ax, ay)), on);
    }
    if (res.kind === "steady") return steadyGate(res, on);
    const ring = res.points.map(([u, v]) => ({ x: shownPx(ax, u), y: shownPx(ay, v) }));
    return createGate({
      ...geomToGate(
        { type: "polygon" as const, channels: [x.channel!, y!.channel!] },
        openAtBorder(straightenPolyPx(ring, ax, ay), ax, ay)),
      ...(res.kind === "singlets" ? { name: free("単一細胞") } : {}),
    }, on);
  });
}

/** 取り込みが乱れた時間を除く。乱れ方はサンプルごとに違うので、形もサンプルごとに持つ。 */
async function steadyGate(
  { channel, range: [lo, hi], shapes, unsure }: Extract<AutoGateResponse, { kind: "steady" }>, on: DrawnOn,
): Promise<void> {
  if (unsure.length) say("warning", `${unsure.length} サンプルは、信号がずっと動いていて、安定した時間を決められませんでした。`);
  if (!Object.keys(shapes).length) {
    if (!unsure.length) say("info", "取り込みの乱れは見つかりませんでした。");
    return;
  }
  const comp = useCompStore.getState();
  await createGate({
    name: free("安定した時間"),
    type: "range",
    channels: [channel],
    lo,
    hi,
    open: ["x-", "x+"],
    variants: Object.fromEntries(
      Object.entries(shapes).map(([sid, s]) => [sid, { ...s, comp_key: chosenKey(comp, sid) }])),
  }, on);
}

/** 陰性コントロールで `percent` % だけが陽性になるところに、ゲートの端を合わせる。 */
export async function gateFromControl(
  gate: Gate,
  shownId: string,
  { controlId, percent, channels }: { controlId: string; percent: number; channels: string[] },
): Promise<void> {
  await exclusive("コントロールから位置を決めています…", "陰性コントロールから決める", async () => {
    const { values } = await api.auto.threshold({
      sample_id: controlId,
      gate_id: gate.parent,
      channels,
      percent,
      comp_key: useCompStore.getState().compKey,
    });
    await reshapeGate(gate, (g) => withThresholds(g, values), shownId);
  });
}

/**
 * いまの形を見本に、ほかのサンプルでは、集団がずれている分だけ形を動かす。
 * `pool` は、まとめて描いた図のサンプルたち（その全体を見本にする）。
 */
export async function alignGate(gate: Gate, sampleId: string, pool: readonly string[] | null = null): Promise<void> {
  await exclusive("サンプルごとの位置を比べています…", "サンプルごとに位置を合わせる", async () => {
    const comp = useCompStore.getState();
    const { shapes, looked } = await api.auto.align({
      gate_id: gate.id, sample_id: sampleId, pool: pool ? [...pool] : null, comp_key: comp.compKey,
    });
    const done = await editAll(gate, `サンプルごとに位置を合わせる ${gate.name}`, (g) =>
      withAligned(g, sampleId, looked, shapes, comp.groups, (sid) => chosenKey(comp, sid)));
    if (!done) return;
    const n = Object.keys(shapes).length;
    say("info", n
      ? `${looked.length} サンプルのうち ${n} サンプルで、位置を動かしました。`
      : "どのサンプルも、位置は変わりませんでした。");
  });
}
