/**
 * ゲート木（gates[]）の手元の写し。正本はサーバにある。
 *
 * 変更は store/gateEdit.ts、件数の取り直しは store/gateCounts.ts。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { Gate, GateCounts, SampleMeta } from "../api/types.ts";
import { operandsOf } from "../lib/gates.ts";
import { useUIStore } from "./ui.ts";

interface GateState {
  gates: Gate[];
  /** sample_id -> gate_id -> 件数 */
  counts: Record<string, Record<string, GateCounts>>;
  selectedGateId: string | null;
  /** サーバに送っている・数えている最中。 */
  busy: boolean;

  select: (id: string | null) => void;
  /** サーバが持っているゲート木を取り直す（起動時・ワークスペース読込後・戻す/やり直す）。 */
  load: () => Promise<void>;
}

export const useGateStore = create<GateState>()((set) => ({
  gates: [],
  counts: {},
  selectedGateId: null,
  busy: false,

  select: (id) => set({ selectedGateId: id }),

  load: async () => {
    try {
      const res = await api.gates.list();
      const gates = res.gates ?? [];
      // 取り消しで消えたゲートを、選んだままにしない
      set((s) => ({ gates, selectedGateId: gates.some((g) => g.id === s.selectedGateId) ? s.selectedGateId : null }));
    } catch (e) {
      useUIStore.getState().pushError(e, "ゲート一覧の取得");
    }
  },
}));

// ---------------------------------------------------------------------------
// 木の調べもの
// ---------------------------------------------------------------------------
/**
 * そのゲートを消したときに一緒に消えるゲートの id（自分を含む）。サーバと同じ範囲。
 * 演算ゲート（B = NOT P）は、親子でなくても、使っているゲートが消えれば消える。
 */
export function deleteCascadeOf(gates: Gate[], id: string): Set<string> {
  const dead = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of gates) {
      if (dead.has(g.id)) continue;
      const byParent = !!g.parent && dead.has(g.parent);
      const byOperand = operandsOf(g).some((r) => dead.has(r));
      if (byParent || byOperand) {
        dead.add(g.id);
        grew = true;
      }
    }
  }
  return dead;
}

/**
 * 引いた後に補正が変わったゲート。補正を変えると値が動くので、囲んだ細胞も変わる。
 * 散乱だけのゲートは補正と関係がないので含めない。`inUse` は、いま使われている
 *   行列の鍵の全部（グループごとに違う行列を使うことがあるため）。
 */
export function compKeyMismatches(
  gates: Gate[],
  inUse: ReadonlySet<string | null>,
  fluorChannels: ReadonlySet<string>,
): Gate[] {
  return gates.filter(
    (g) =>
      !!g.comp_key &&
      !inUse.has(g.comp_key) &&
      (g.channels ?? []).some((c) => fluorChannels.has(c)),
  );
}

/** そのゲートが、そのサンプルに使われるか。 */
export function gateApplies(g: Gate, sampleId: string | null | undefined): boolean {
  const a = g.applies_to;
  if (!a || a === "all") return true;
  if (!sampleId) return false;
  return Array.isArray(a) ? a.includes(sampleId) : a === sampleId;
}

/**
 * 散乱だけで選んだ、いちばん絞った母集団（ごみや重なりを除いた細胞）。
 * 途中で枝分かれしていたら、分かれる手前まで。無ければ null（全イベント）。
 */
export function scatterPopulation(
  gates: readonly Gate[],
  sample: SampleMeta | null | undefined,
): Gate | null {
  if (!sample) return null;
  const scatter = new Set(sample.channels.filter((c) => c.is_scatter).map((c) => c.name));
  let at: Gate | null = null;
  for (;;) {
    const next = gates.filter(
      (g) =>
        (g.parent ?? null) === (at?.id ?? null) &&
        gateApplies(g, sample.sample_id) &&
        (g.channels ?? []).length > 0 &&
        (g.channels ?? []).every((c) => scatter.has(c)),
    );
    if (next.length !== 1) return at;
    at = next[0]!;
  }
}
