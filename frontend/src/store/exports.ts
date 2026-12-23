/** いま見ている母集団のイベントの書き出し（CSV / FCS）と、書き出しの名前・知らせ方。図は store/figure.ts。 */
import api from "../api/client.ts";
import type { SampleMeta } from "../api/types.ts";
import { saveFile } from "../lib/saveFile.ts";
import { isCompensated, useCompStore } from "./comp.ts";
import { useDisplayStore } from "./display.ts";
import { exclusive } from "./document.ts";
import { useGateStore } from "./gates.ts";
import { displayName, useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

const active = () => {
  const s = useSessionStore.getState();
  return s.samples.find((x) => x.sample_id === s.activeSampleId) ?? null;
};

/** いま見ている母集団の名前（メニューに出す）。 */
export function currentPopulationName(): string {
  const id = useDisplayStore.getState().plot.gateId;
  if (!id) return "全イベント";
  return useGateStore.getState().gates.find((g) => g.id === id)?.name ?? id;
}

/** ファイル名に使えない文字を落とす。 */
export const safe = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, "_");

/** ファイル名に入れるサンプルの名前。ファイルの名前で呼んでいるものは、拡張子を落とす。 */
export const sampleStem = (s: SampleMeta) => displayName(s).replace(/\.(fcs|lmd)$/i, "");

/** "Tube_001" + ゲート名（全イベントなら付けない）。 */
export function fileStem(): string {
  const s = active();
  const gated = useDisplayStore.getState().plot.gateId;
  return safe([s ? sampleStem(s) : "events", gated ? currentPopulationName() : ""]
    .filter(Boolean)
    .join("_"));
}

/** できたファイルを渡し、保存し終わったら知らせる（取り消したら、何も言わない）。 */
export async function deliver(blob: Blob, name: string, warning?: string | null): Promise<void> {
  const ui = useUIStore.getState();
  try {
    const saved = await saveFile(blob, name);
    if (!saved) return;
    ui.push("info", `書き出しました: ${saved}`);
    if (warning) ui.push("warning", warning);
  } catch (e) {
    ui.pushError(e, `${name} を書き出せませんでした`);
  }
}

export async function exportEventsCsv(): Promise<void> {
  const sample = active();
  if (!sample) return;
  await exclusive("CSV を書き出しています", "CSV を書き出せませんでした", async () => {
    const blob = await api.exports.csv({
      sample_id: sample.sample_id,
      gate_id: useDisplayStore.getState().plot.gateId,
      channels: null,
      comp_key: useCompStore.getState().compKey,
      space: "analysis",
      max_events: null,
    });
    void deliver(blob, `${fileStem()}.csv`);
  });
}

export async function exportEventsFcs(): Promise<void> {
  const sample = active();
  if (!sample) return;
  await exclusive("FCS を書き出しています", "FCS を書き出せませんでした", async () => {
    const { gateId } = useDisplayStore.getState().plot;
    const compensated = isCompensated(useCompStore.getState(), sample.sample_id);
    const blob = await api.exports.fcs({
      sample_id: sample.sample_id,
      gate_id: gateId,
      comp_key: useCompStore.getState().compKey,
      apply_comp: true,
      channels: null,
    });
    // 元のファイルと同じ名前にしない（同じフォルダを選ぶと、元の測定データを上書きしてしまう）
    void deliver(blob, `${fileStem()}${compensated ? "_comp" : gateId ? "" : "_events"}.fcs`);
  });
}
