/** そのプロットに載るゲートの形。線を引く側（GateLayer）と、立体の図の両方が使う。 */
import { useMemo } from "react";
import { toGeom } from "../../layout/gateShape.ts";
import type { Drawable } from "../../layout/gateShape.ts";
import { keysInUse, useCompStore } from "../../store/comp.ts";
import { useGateEditStore } from "../../store/gateEdit.ts";
import { compKeyMismatches, gateApplies, useGateStore } from "../../store/gates.ts";
import { useGatesFor } from "../../store/gateScope.ts";
import { fluorNames, useSessionStore } from "../../store/session.ts";

export function useGateShapes({ sampleId, gateId, x, y, hist, extra, active }: {
  sampleId: string | null;
  /** 表示している母集団。 */
  gateId: string | null;
  /** 軸のチャネル。 */
  x: string | null;
  y: string | null;
  hist: boolean;
  /** 母集団の子のほかに描くゲート。 */
  extra?: readonly string[];
  /** 選択中のプロットか（よその階層のゲートでも、選んだものは描く）。 */
  active: boolean;
}): Drawable[] {
  const gates = useGatesFor(sampleId);
  const picked = useGateStore((s) => (active ? s.selectedGateId : null));
  const showAll = useGateEditStore((s) => s.showAll);
  return useMemo(() => {
    const more = new Set(extra);
    return gates.flatMap((g) => {
      const here = (g.parent ?? null) === gateId || showAll || more.has(g.id) || g.id === picked;
      const d = here && gateApplies(g, sampleId) ? toGeom(g, x, y, hist) : null;
      return d ? [d] : [];
    });
  }, [gates, gateId, showAll, extra, picked, sampleId, x, y, hist]);
}

/** 点線で描くゲートと、その点線。引いたあとに補正が変わったものと、縦横を入れ替えて載せたもの。 */
export function useGateDashes(sampleId: string | null, shapes: readonly Drawable[]): ReadonlyMap<string, string> {
  const gates = useGatesFor(sampleId);
  const compKey = useCompStore((s) => s.compKey);
  const sample = useSessionStore((s) => s.samples.find((q) => q.sample_id === sampleId));
  return useMemo(() => {
    void compKey; // 使っている鍵の一覧は、補正が変わるたびに変わる
    const inUse = keysInUse(useCompStore.getState());
    const stale = new Set(compKeyMismatches(gates, inUse, new Set(fluorNames(sample ?? null))).map((g) => g.id));
    return new Map(shapes.flatMap((d): [string, string][] => (
      stale.has(d.gate.id) ? [[d.gate.id, "5 3"]] : d.swapped ? [[d.gate.id, "2 3"]] : []
    )));
  }, [gates, compKey, sample, shapes]);
}
