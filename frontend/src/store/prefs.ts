/** この端末での好み（書類には入れない。明暗は store/theme.ts）。 */
import { create } from "zustand";

export const FIGURE_DPI = [150, 300, 600] as const;

/** 画面の文字と部品の大きさ。値は 1rem の px。 */
export const UI_SIZE = { small: 14.6, normal: 16, large: 18 } as const;
export type UISize = keyof typeof UI_SIZE;

/** 幅を変えられるペイン（px）。chart は、統計の画面のグラフ。 */
export const PANE = {
  left: { min: 150, max: 420, normal: 224 },
  right: { min: 230, max: 560, normal: 312 },
  chart: { min: 240, max: 1000, normal: 344 },
} as const;
export type PaneId = keyof typeof PANE;

export interface Prefs {
  uiSize: UISize;
  panes: Record<PaneId, number>;
  /** 図を PNG で書き出すときの細かさ。 */
  figureDpi: number;
  /** 図にサンプル名と日時を入れる。 */
  figureHeading: boolean;
}

const KEY = "cytocanvas.prefs";
const DEFAULTS: Prefs = {
  uiSize: "normal",
  panes: { left: PANE.left.normal, right: PANE.right.normal, chart: PANE.chart.normal },
  figureDpi: 300,
  figureHeading: true,
};

export const paneWidth = (id: PaneId, w: unknown): number =>
  typeof w === "number" && Number.isFinite(w)
    ? Math.round(Math.min(PANE[id].max, Math.max(PANE[id].min, w)))
    : PANE[id].normal;

/** 保存してあるもののうち、いまも意味のある値だけを採る。 */
export function readPrefs(text: string | null): Prefs {
  let v: Partial<Record<keyof Prefs, unknown>> = {};
  try {
    v = (JSON.parse(text ?? "{}") as typeof v) ?? {};
  } catch {
    /* 壊れていれば既定 */
  }
  const panes = (v.panes ?? {}) as Partial<Record<PaneId, unknown>>;
  return {
    uiSize: Object.hasOwn(UI_SIZE, String(v.uiSize)) ? (v.uiSize as UISize) : DEFAULTS.uiSize,
    panes: {
      left: paneWidth("left", panes.left),
      right: paneWidth("right", panes.right),
      chart: paneWidth("chart", panes.chart),
    },
    figureDpi: FIGURE_DPI.find((d) => d === v.figureDpi) ?? DEFAULTS.figureDpi,
    figureHeading: typeof v.figureHeading === "boolean" ? v.figureHeading : DEFAULTS.figureHeading,
  };
}

interface PrefsState extends Prefs {
  set: (patch: Partial<Prefs>) => void;
}

export const usePrefs = create<PrefsState>((set, get) => ({
  ...readPrefs(typeof localStorage === "undefined" ? null : localStorage.getItem(KEY)),
  set: (patch) => {
    set(patch);
    const { set: _, ...rest } = get();
    try {
      localStorage.setItem(KEY, JSON.stringify(rest));
    } catch {
      /* 覚えられなくても、いまは効く */
    }
  },
}));

/** 画面の大きさを当てる。最初の描画の前に1度呼ぶ。 */
export function installUISize(): void {
  const apply = () => {
    document.documentElement.style.fontSize = `${UI_SIZE[usePrefs.getState().uiSize]}px`;
  };
  apply();
  usePrefs.subscribe(apply);
}

/** いまの 1rem の px。文字の大きさから決まる寸法に使う。 */
export function useRem(): number {
  return usePrefs((s) => UI_SIZE[s.uiSize]);
}
