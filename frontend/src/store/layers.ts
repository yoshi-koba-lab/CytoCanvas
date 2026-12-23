/** 図に重ねるものの足し引きと、上の階層の図へまとめて重ねる操作（バックゲート）。 */
import * as extras from "../lib/extras.ts";
import type { Layer, PlotExtras } from "../lib/extras.ts";
import { ancestorsOf, gateColorOf } from "../lib/gates.ts";
import { useDisplayStore } from "./display.ts";
import { useGateStore } from "./gates.ts";
import { useLayoutStore } from "./layout.ts";
import { useViewStore } from "./view.ts";

/** 重ねる・外す（色は、いまのゲートの色を避けて決める）。 */
export function toggleLayer(x: PlotExtras, which: Omit<Layer, "color">): PlotExtras {
  const { gates } = useGateStore.getState();
  return extras.toggleLayer(x, which, (id) => {
    const g = gates.find((q) => q.id === id);
    return g ? gateColorOf(g, gates) : null;
  });
}

interface Target {
  gateId: string | null;
  extras: PlotExtras;
}

/** 重ねる先になる図（いま見ている画面の、上の階層を描いているもの）。 */
function targets(gateId: string): Target[] {
  const above = new Set<string | null>([null, ...ancestorsOf(useGateStore.getState().gates, gateId)]);
  const shown: Target[] = useViewStore.getState().center === "layout"
    ? useLayoutStore.getState().tiles
    : [useDisplayStore.getState().plot];
  return shown.filter((t) => above.has(t.gateId));
}

/** 重なっているか。重ねる先が無ければ null。 */
export function backgated(gateId: string): boolean | null {
  const list = targets(gateId);
  return list.length ? list.every((t) => extras.findLayer(t.extras, { sampleId: null, gateId })) : null;
}

export function toggleBackgate(gateId: string): void {
  const on = backgated(gateId);
  if (on === null) return;
  const which = { sampleId: null, gateId };
  const flip = (x: PlotExtras) => (!!extras.findLayer(x, which) === on ? toggleLayer(x, which) : x);
  if (useViewStore.getState().center === "layout") {
    const hit = new Set<unknown>(targets(gateId));
    useLayoutStore.getState().mapTiles("バックゲート", (t) => (hit.has(t) ? { ...t, extras: flip(t.extras) } : t));
  } else {
    const { plot, setPlot } = useDisplayStore.getState();
    setPlot({ extras: flip(plot.extras) });
  }
}
