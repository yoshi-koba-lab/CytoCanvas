/** 計算で作った列（UMAP・FlowSOM）。値はサーバが持ち、ここには何をどう計算したかだけを置く。 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { AnalysisRecord, SampleMeta } from "../api/types.ts";
import { useDisplayStore } from "./display.ts";
import { forgetPlots } from "./plotCache.ts";
import { useSessionStore } from "./session.ts";
import { forgetStats } from "./statsValues.ts";

export const useDerivedStore = create<{ records: AnalysisRecord[] }>()(() => ({ records: [] }));

export async function loadDerived(): Promise<void> {
  useDerivedStore.setState({ records: (await api.analysis.get()).records });
}

const derivedIn = (samples: readonly SampleMeta[]): string[] =>
  samples.flatMap((s) => s.channels.filter((c) => c.role === "derived").map((c) => c.name));

/** 列が増減した。列の一覧と、それを使った絵・表を取り直す。 */
export async function reloadDerived(): Promise<void> {
  const [list] = await Promise.all([api.session.samples(), loadDerived()]);
  const samples = list.samples ?? [];
  const before = useSessionStore.getState().samples;
  // 消した列と同じ名前の列が、別の計算でできることがある。前の絵や軸を使い回さない
  forgetPlots();
  forgetStats();
  const old = new Set(derivedIn(before));
  const display = useDisplayStore.getState();
  display.forgetSpecs(derivedIn(samples).filter((c) => !old.has(c)));
  display.addSampleAxes(samples, before);
  useSessionStore.getState().setSamples(samples);
}
