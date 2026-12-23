/**
 * UMAP と FlowSOM。計算はサーバの裏で進み（backend/api/analysis.py）、その間もほかの操作はできる。
 * 終わったら、列・ゲートと、結果の図を書類に加える（1回の「戻す」で、まとめて無くなる）。
 */
import { create } from "zustand";
import api from "../api/client.ts";
import type { AnalysisApplied, AnalysisRecord, AnalysisRequest } from "../api/types.ts";
import { NO_EXTRAS } from "../lib/extras.ts";
import { reloadDerived } from "./derived.ts";
import { useDisplayStore } from "./display.ts";
import { useDocumentStore } from "./document.ts";
import { takeGateCounts } from "./gateCounts.ts";
import { useGateStore } from "./gates.ts";
import { useHistoryStore } from "./history.ts";
import { useLayoutStore } from "./layout.ts";
import type { Tile } from "../layout/tiles.ts";
import { useUIStore } from "./ui.ts";
import { revealTile, useViewStore } from "./view.ts";

interface AnalysisState {
  /** 計算の小窓を出しているとき、その集団。 */
  asking: { gateId: string | null } | null;
  /** 進んでいる計算の、進み具合（0〜1）。 */
  progress: number | null;
}

export const useAnalysisStore = create<AnalysisState>()(() => ({ asking: null, progress: null }));

const set = useAnalysisStore.setState;
const WHAT = "UMAP・FlowSOM";

export const askAnalysis = (gateId: string | null): void => set({ asking: { gateId } });
export const endAsking = (): void => set({ asking: null });

/** 何をした計算か（「UMAP」「FlowSOM」「UMAP・FlowSOM」）。 */
export function analysisName(r: Pick<AnalysisRecord, "channels">): string {
  const has = (kind: string) => r.channels.some((c) => c.kind === kind);
  return [has("umap") && "UMAP", has("cluster") && "FlowSOM"].filter(Boolean).join("・");
}

/** 見張っている計算。書類が替わったり、次の計算を始めたら、前の分は捨てる。 */
let turn = 0;

export async function startAnalysis(req: AnalysisRequest): Promise<void> {
  try {
    await api.analysis.start(req);
  } catch (e) {
    useUIStore.getState().pushError(e, WHAT);
    return;
  }
  await follow();
}

export async function cancelAnalysis(): Promise<void> {
  turn += 1;
  set({ progress: null });
  await api.analysis.cancel().catch(() => undefined);
}

/** 書類を開いたとき。画面を開き直しただけなら、続きの計算を待つ。 */
export async function resumeAnalysis(): Promise<void> {
  const mine = ++turn;
  set({ progress: null, asking: null });
  const now = await api.analysis.get().catch(() => null);
  if (mine === turn && now?.job) await follow();
}

async function follow(): Promise<void> {
  const mine = ++turn;
  set({ progress: 0 });
  try {
    for (;;) {
      const { job } = await api.analysis.get();
      if (mine !== turn || !job) return;
      if (job.state === "failed") {
        useUIStore.getState().push("error", `${WHAT} を計算できませんでした。`, job.error ?? undefined);
        await api.analysis.cancel();
        return;
      }
      if (job.state === "done" && !useDocumentStore.getState().busy) break;
      set({ progress: job.progress });
      await new Promise<void>((r) => setTimeout(r, 300));
      if (mine !== turn) return;
    }
    await finish();
  } catch (e) {
    if (mine === turn) useUIStore.getState().pushError(e, WHAT);
  } finally {
    if (mine === turn) set({ progress: null });
  }
}

async function finish(): Promise<void> {
  const done = await api.analysis.apply(WHAT);
  await reloadDerived();
  await useGateStore.getState().load();
  takeGateCounts(done.counts);
  addPlots(done);
}

/** 結果の図（UMAP と、クラスタごとの明るさ）をワークシートに加える。 */
function addPlots({ record, gates }: AnalysisApplied): void {
  const [x, y] = record.channels.filter((c) => c.kind === "umap");
  const cluster = record.channels.find((c) => c.kind === "cluster");
  const base = { ...NO_EXTRAS, pool: record.samples.length > 1 };
  const [a, b] = record.params.channels;
  const plots: Partial<Tile>[] = [
    ...(x && y ? [{
      gateId: gates.umap ?? null, xChannel: x.name, yChannel: y.name, mode: cluster ? "dot" as const : "density" as const,
      extras: { ...base, zChannel: cluster?.name ?? null },
    }] : []),
    ...(cluster ? [{
      gateId: gates.cluster ?? null, xChannel: a ?? null, yChannel: b ?? null, mode: "heat" as const,
      extras: { ...base, columns: record.params.channels },
    }] : []),
  ];
  const layout = useLayoutStore.getState();
  const id = layout.addTiles(plots, layout.selectedId);
  if (!id) return;
  useHistoryStore.getState().join(analysisName(record));
  if (useViewStore.getState().center === "layout") revealTile(id);
  else useUIStore.getState().push("info", `${analysisName(record)} の図を、ワークシートに加えました。`);
}

/** 計算した列を、それを使ったゲート・図ごと消す。 */
export async function removeAnalysis(r: AnalysisRecord): Promise<void> {
  const label = `${analysisName(r)} を削除`;
  let gone: Set<string>;
  try {
    const { deleted } = await api.analysis.remove(r.id, label);
    gone = new Set(deleted);
    await reloadDerived();
    await useGateStore.getState().load();
    const { plot, setPlot } = useDisplayStore.getState();
    if (plot.gateId && deleted.includes(plot.gateId)) setPlot({ gateId: null });
  } catch (e) {
    useUIStore.getState().pushError(e, label);
    return;
  }
  const names = new Set<string | null>(r.channels.map((c) => c.name));
  const { tiles, replaceTiles } = useLayoutStore.getState();
  const rest = tiles.filter((t) =>
    !names.has(t.xChannel) && !names.has(t.yChannel) && !(t.gateId && gone.has(t.gateId)));
  if (rest.length === tiles.length) return;
  replaceTiles(rest);
  useHistoryStore.getState().join(label);
}
