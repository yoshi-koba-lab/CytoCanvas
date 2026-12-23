import type { SampleMeta } from "../../api/types.ts";
import type { PlotMode } from "../../store/display.ts";
import type { IconName } from "../Icon.tsx";

interface ModeInfo {
  id: PlotMode;
  label: string;
  icon: IconName;
}

export const PLOT_MODES: ModeInfo[] = [
  { id: "density", label: "密度", icon: "density" },
  { id: "dot", label: "散布", icon: "dots" },
  { id: "contour", label: "等高線", icon: "contour" },
  { id: "hist", label: "ヒストグラム", icon: "histogram" },
  { id: "heat", label: "ヒートマップ", icon: "heat" },
  { id: "plate", label: "プレート", icon: "plate" },
];

/**
 * そのサンプルで選べるもの。`inside` は、集団の中にゲートがあるか（ヒートマップの行になる）。
 * `now` は、いま使っているもの（選べなくても残す）。
 */
export const modesFor = (sample: SampleMeta | null | undefined, inside: boolean, now?: PlotMode): ModeInfo[] =>
  PLOT_MODES.filter((m) => m.id === now || (m.id === "plate" ? !!sample?.plate : m.id !== "heat" || inside));
