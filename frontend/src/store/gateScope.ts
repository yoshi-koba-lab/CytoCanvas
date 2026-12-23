/** そのサンプルで使う形にしたゲート（グループ・サンプルごとの違いは lib/gates.ts）。 */
import { useMemo } from "react";
import type { Gate } from "../api/types.ts";
import { gateMaps, gatesFor } from "../lib/gates.ts";
import { useCompStore } from "./comp.ts";
import { useGateStore } from "./gates.ts";

export function useGatesFor(sampleId: string | null): Gate[] {
  const gates = useGateStore((s) => s.gates);
  const groups = useCompStore((s) => s.groups);
  return useMemo(() => gatesFor(gates, sampleId, groups), [gates, sampleId, groups]);
}

/** 何本ものサンプルを並べる画面用。 */
export function useGateMaps(): (sampleId: string | null) => ReadonlyMap<string, Gate> {
  const gates = useGateStore((s) => s.gates);
  const groups = useCompStore((s) => s.groups);
  return useMemo(() => gateMaps(gates, groups), [gates, groups]);
}

export const gateMapsNow = () => gateMaps(useGateStore.getState().gates, useCompStore.getState().groups);
