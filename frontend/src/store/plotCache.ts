/** 最近描いたプロット。サンプルや画面を行き来しても、取り直さずに出す。 */
import type { PlotData } from "../render/plotData.ts";

const KEEP = 60;
const recent = new Map<string, PlotData>();

export function recallPlot(key: string): PlotData | undefined {
  const d = recent.get(key);
  if (d) rememberPlot(key, d);
  return d;
}

export function rememberPlot(key: string, d: PlotData): void {
  recent.delete(key);
  recent.set(key, d);
  if (recent.size > KEEP) recent.delete(recent.keys().next().value!);
}

/** 書類が入れ替わった（同じ名前のサンプルでも、中身は別物）。 */
export function forgetPlots(): void {
  recent.clear();
}
