/**
 * ゲートの作成・変更・削除と、描く道具の選択。
 *
 * どの操作もサーバへは1回で送る。「戻す」1回で、十字の4枚のように組になったものも
 * まとめて元に戻る。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { Gate, GateBatchRequest, NewGate } from "../api/types.ts";
import {
  GATE_COLORS, gateFor, gateSiblings, nextGateName, withScope, withShape, withSharedShape, withTarget,
} from "../lib/gates.ts";
import type { ShapeScope } from "../lib/gates.ts";
import { chosenKey, useCompStore } from "./comp.ts";
import { useDisplayStore } from "./display.ts";
import { takeGateCounts } from "./gateCounts.ts";
import { deleteCascadeOf, useGateStore } from "./gates.ts";
import { channelTarget } from "./labels.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

// ---------------------------------------------------------------------------
// 描く道具
// ---------------------------------------------------------------------------
export type GateTool = "select" | "rect" | "polygon" | "ellipse" | "quadrant" | "interval" | "auto";

interface GateEditState {
  tool: GateTool;
  /** 表示中の母集団の子だけでなく、軸の合うゲートを全部描く。 */
  showAll: boolean;
  /** ゲートの名前と割合をプロットに出す。 */
  showLabels: boolean;
  setTool: (t: GateTool) => void;
  setShowAll: (v: boolean) => void;
  setShowLabels: (v: boolean) => void;
}

export const useGateEditStore = create<GateEditState>()((set) => ({
  tool: "select",
  showAll: false,
  showLabels: true,
  setTool: (tool) => set({ tool }),
  setShowAll: (showAll) => set({ showAll }),
  setShowLabels: (showLabels) => set({ showLabels }),
}));

// ---------------------------------------------------------------------------
// サーバへ送る
// ---------------------------------------------------------------------------
async function send(
  what: string,
  req: Pick<GateBatchRequest, "create" | "gates" | "remove" | "label">,
): Promise<string[] | null> {
  const shown = useSessionStore.getState().activeSampleId;
  useGateStore.setState({ busy: true });
  try {
    // 見ているサンプルの件数を先にもらう（残りは takeGateCounts が続けて取る）
    const res = await api.gates.apply({
      ...req,
      comp_key: useCompStore.getState().compKey,
      sample_ids: shown ? [shown] : null,
    });
    const made = new Set(res.created);
    const now = new Map(res.gates.map((g) => [g.id, g]));
    const dead = new Set(res.deleted);
    useGateStore.setState((s) => ({
      gates: [
        ...s.gates.filter((g) => !dead.has(g.id) && !made.has(g.id)).map((g) => now.get(g.id) ?? g),
        ...res.gates.filter((g) => made.has(g.id)),
      ],
      selectedGateId: dead.has(s.selectedGateId ?? "") ? null : s.selectedGateId,
      busy: false,
    }));
    const { plot, setPlot } = useDisplayStore.getState();
    if (plot.gateId && dead.has(plot.gateId)) setPlot({ gateId: null });
    takeGateCounts(res.counts);
    return res.created;
  } catch (e) {
    useUIStore.getState().pushError(e, what);
    useGateStore.setState({ busy: false });
    return null;
  }
}

/** ゲートを引いた場所。母集団（親）と、そのサンプルに効いている補正が決まる。 */
export interface DrawnOn {
  sampleId: string | null;
  gateId: string | null;
}

type Shape = Omit<NewGate, "name" | "parent" | "color"> & { name?: string; color?: string };

/** 引いたゲートを加えて、選ぶ。できたら true。 */
export async function createGate(shape: Shape, on: DrawnOn): Promise<boolean> {
  const { gates } = useGateStore.getState();
  const made = await send("ゲートの作成", {
    create: [{
      name: nextGateName(gates),
      color: GATE_COLORS[gates.length % GATE_COLORS.length],
      applies_to: "all",
      space: "analysis",
      ...shape,
      parent: on.gateId,
      comp_key: chosenKey(useCompStore.getState(), on.sampleId),
    }],
  });
  if (!made?.[0]) return false;
  useGateStore.getState().select(made[0]);
  return true;
}

/** 1点で交わる十字で、母集団を4つに分ける。 */
export async function createQuadrants(
  [xChannel, yChannel]: [string, string],
  [xsplit, ysplit]: [number, number],
  on: DrawnOn,
): Promise<void> {
  const x = channelTarget(xChannel, on.sampleId);
  const y = channelTarget(yChannel, on.sampleId);
  const names = x || y
    ? [["-", "+"], ["+", "+"], ["-", "-"], ["+", "-"]].map(
        ([a, b]) => `${x ?? xChannel}${a} ${y ?? yChannel}${b}`)
    : ["左上", "右上", "左下", "右下"];
  const { gates } = useGateStore.getState();
  const group = `qg${Date.now().toString(36)}`;
  await send("四分割ゲートの作成", {
    label: `四分割 ${x ?? xChannel} × ${y ?? yChannel}`,
    create: names.map((name, i) => ({
      name,
      parent: on.gateId,
      type: "quadrant" as const,
      channels: [xChannel, yChannel],
      xsplit,
      ysplit,
      quadrant: `Q${i + 1}` as Gate["quadrant"],
      quadrant_group: group,
      applies_to: "all" as const,
      space: "analysis" as const,
      color: GATE_COLORS[(gates.length + i) % GATE_COLORS.length],
      comp_key: chosenKey(useCompStore.getState(), on.sampleId),
    })),
  });
}

/** 名前・色・親を変える。形と、引いたときの補正はそのまま。 */
export async function editGate(id: string, change: Partial<Gate>): Promise<void> {
  const gate = useGateStore.getState().gates.find((g) => g.id === id);
  if (gate) await send("ゲートの更新", { gates: [{ ...gate, ...change }] });
}

/** 四分割なら、組の全部に同じことをする。できたら true。 */
export async function editAll(gate: Gate, label: string, change: (g: Gate) => Gate): Promise<boolean> {
  const all = gateSiblings(useGateStore.getState().gates, gate);
  return (await send("ゲートの更新", { gates: all.map(change), label })) !== null;
}

/** 形を共有する範囲を変える。 */
export const setShapeScope = (gate: Gate, scope: ShapeScope, sampleId: string | null): Promise<boolean> => {
  const { groups } = useCompStore.getState();
  const what = { all: "共通の形に戻す", group: "グループだけの形にする", sample: "サンプルだけの形にする" }[scope];
  return editAll(gate, `${what} ${gate.name}`, (g) => withScope(g, scope, sampleId, groups));
};

/** いま見えている形を、すべてのサンプルに使う。 */
export const shareShape = (gate: Gate, sampleId: string | null): Promise<boolean> => {
  const { groups } = useCompStore.getState();
  return editAll(gate, `形を全サンプルに使う ${gate.name}`, (g) => withSharedShape(g, sampleId, groups));
};

/** どのサンプルに使うかを変える。 */
export const setGateTarget = (gate: Gate, target: ShapeScope, sampleId: string | null): Promise<boolean> => {
  const { groups } = useCompStore.getState();
  return editAll(gate, `使うサンプル ${gate.name}`, (g) => withTarget(g, target, sampleId, groups));
};

/**
 * 形を変える。四分割は4枚とも `reshape` を通す（十字と集計がずれない）。
 * 引き直したので、そのサンプルに効いている補正で引いたゲートになる。
 */
export async function reshapeGate(
  gate: Gate,
  reshape: (g: Gate) => Gate,
  sampleId: string | null,
): Promise<void> {
  const comp = useCompStore.getState();
  const { groups } = comp;
  const comp_key = chosenKey(comp, sampleId);
  const all = gateSiblings(useGateStore.getState().gates, gate);
  await send("ゲートの更新", {
    gates: all.map((g) =>
      withShape(g, reshape({ ...gateFor(g, sampleId, groups), comp_key }), sampleId, groups)),
    label: all.length > 1 ? `四分割の移動 ${gate.name}` : undefined,
  });
}

/** 一緒に消えるゲートの数を見せて確かめてから消す。消したら true。 */
export async function removeGate(gate: Gate): Promise<boolean> {
  const { gates } = useGateStore.getState();
  const all = gateSiblings(gates, gate);
  const doomed = new Set(all.flatMap((g) => [...deleteCascadeOf(gates, g.id)]));
  const more = doomed.size - all.length;
  const what = all.length > 1
    ? `四分割の ${all.length} つのゲート（${all.map((g) => g.name).join("、")}）`
    : `ゲート「${gate.name}」`;
  if (!window.confirm(`${what}${more ? `と、その下のゲート ${more} 個` : ""}を削除しますか？`)) return false;
  return (await send("ゲートの削除", {
    remove: all.map((g) => g.id),
    label: `ゲートを削除 ${gate.name}`,
  })) !== null;
}
