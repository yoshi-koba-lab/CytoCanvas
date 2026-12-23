/**
 * 1個ずつ選んだ細胞。画像の一覧とプレートで選び、ほかのプロットの上では印になる。
 * まとめて1つの集団（ゲート）にできる。
 */
import { create } from "zustand";
import { ancestorsOf, freeName } from "../lib/gates.ts";
import type { Gate } from "../api/types.ts";
import { createGate } from "./gateEdit.ts";
import { useGateStore } from "./gates.ts";

export interface Picked {
  sampleId: string;
  /** 選んだときに見ていた集団。別の集団からも選んだら、その両方を含む集団。 */
  gateId: string | null;
  events: ReadonlySet<number>;
  /** 最後に選んだ細胞。 */
  last: number;
}

export const usePicked = create<{ picked: Picked | null }>()(() => ({ picked: null }));

export const clearPicked = (): void => usePicked.setState({ picked: null });

/** そのサンプルで選んでいる細胞。 */
export const usePickedOf = (sampleId: string | null): Picked | null =>
  usePicked((s) => (s.picked?.sampleId === sampleId ? s.picked : null));

/** 両方を含む、いちばん絞った集団。 */
function common(gates: readonly Gate[], a: string | null, b: string | null): string | null {
  const chain = (id: string | null) => (id ? [id, ...ancestorsOf(gates, id)] : []);
  const above = chain(a);
  return chain(b).find((id) => above.includes(id)) ?? null;
}

/** 選び方。toggle は、全部が選ばれていれば外す。 */
export type How = "only" | "add" | "toggle";

export function pick(sampleId: string, gateId: string | null, events: readonly number[], how: How = "only"): void {
  const { gates } = useGateStore.getState();
  usePicked.setState(({ picked }) => {
    const old = how !== "only" && picked?.sampleId === sampleId ? picked : null;
    const next = new Set(old?.events);
    const drop = how === "toggle" && events.every((e) => next.has(e));
    for (const e of events) {
      if (drop) next.delete(e);
      else next.add(e);
    }
    if (!next.size) return { picked: null };
    const touched = events[events.length - 1];
    const last = touched !== undefined && next.has(touched) ? touched : [...next].pop()!;
    return { picked: { sampleId, gateId: old ? common(gates, old.gateId, gateId) : gateId, events: next, last } };
  });
}

/** 選んだ細胞を、1つの集団にする。 */
export async function gatePicked(name = "選んだ細胞"): Promise<void> {
  const { picked } = usePicked.getState();
  if (!picked) return;
  const made = await createGate({
    name: freeName(useGateStore.getState().gates, name),
    type: "events",
    channels: [],
    events: [...picked.events].sort((a, b) => a - b),
    applies_to: [picked.sampleId],
  }, picked);
  if (made) clearPicked();
}
