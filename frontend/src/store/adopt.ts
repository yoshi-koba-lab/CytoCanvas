/**
 * サーバから受け取った書類を、画面のそれぞれの状態に入れる（開く・戻す・つなぎ直したとき）。
 * 手順の全体は store/document.ts。
 */
import type {
  Gate,
  ImageChannelDisplay,
  SampleGroup,
  SampleMeta,
  SessionStateResponse,
} from "../api/types.ts";
import { extrasFromSpec } from "../lib/extras.ts";
import { gatesFor } from "../lib/gates.ts";
import { normalizeColormap } from "../render/colormap.ts";
import { DEFAULT_PLOT, MODE_IDS, plotStyle, useDisplayStore } from "./display.ts";
import { withDefaultSpecs } from "../lib/scales.ts";
import type { AxisBook } from "./display.ts";
import type { PlotSettings } from "./display.ts";
import type { RangeMode } from "../lib/ranges.ts";
import { useGateStore } from "./gates.ts";
import { useImagesStore } from "./images.ts";
import type { ImageView } from "./images.ts";
import { adoptLayouts, buildFirstLayout, resetLayout, useLayoutStore } from "./layout.ts";
import { clearPicked } from "./picked.ts";
import { STYLE_KEYS, UI_AXIS, UI_OWN_AXES, UI_IMAGES, UI_STYLE } from "./persist.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";
import type { PanelTab } from "./ui.ts";
import { CENTER_VIEWS, EMPTY_SINGLE, syncPlotToSelectedTile, useViewStore } from "./view.ts";
import type { CenterView, SinglePlot } from "./view.ts";

export const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
export const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const rangeMode = (v: unknown): RangeMode => (v === "auto" ? "auto" : "fixed");

/** 書類が変わるときに、前の書類のものを画面から外す（見た目の好みは残す）。 */
export function clearClient(): void {
  resetLayout();
  useGateStore.setState({ gates: [], counts: {}, selectedGateId: null });
  useDisplayStore.getState().replaceSpecs({}, {});
  useDisplayStore.getState().setPlot({
    ...EMPTY_SINGLE,
    xRangeMode: "fixed",
    yRangeMode: "fixed",
  });
  useImagesStore.setState({
    status: {},
    loading: {},
    errors: {},
    display: {},
    view: "composite",
    sortBy: "event",
    descending: false,
    population: "follow",
  });
  clearPicked();
  useViewStore.setState({ single: { ...EMPTY_SINGLE } });
}

export function adoptDisplays(state: SessionStateResponse, samples: SampleMeta[]): void {
  const d = useDisplayStore.getState();
  d.replaceSpecs(
    withDefaultSpecs(state.displays, samples),
    state.ranges ?? {},
    obj(state.ui?.[UI_OWN_AXES]) as AxisBook["ownSpecs"],
  );
  const modes = obj(state.ui?.[UI_AXIS]);
  const saved = obj(state.ui?.[UI_STYLE]);
  const style: Partial<Record<keyof PlotSettings, unknown>> = {};
  for (const k of STYLE_KEYS) {
    if (typeof saved[k] === typeof DEFAULT_PLOT[k]) style[k] = saved[k];
  }
  if (style.style !== undefined) style.style = plotStyle(style.style);
  if (style.terrain !== undefined && style.terrain !== "terrain") style.terrain = normalizeColormap(String(style.terrain));
  d.setPlot({
    ...(style as Partial<PlotSettings>),
    xRangeMode: rangeMode(modes.x),
    yRangeMode: rangeMode(modes.y),
  });
}

export function adoptImages(state: SessionStateResponse): void {
  const display: Record<string, ImageChannelDisplay[]> = {};
  for (const [sid, v] of Object.entries(obj(obj(state.ui?.[UI_IMAGES]).display))) {
    if (Array.isArray(v)) display[sid] = v as ImageChannelDisplay[];
  }
  useImagesStore.setState({ display });
}

export function adoptLayout(state: SessionStateResponse, samples: SampleMeta[]): void {
  if (adoptLayouts(state.layouts, state.active_layout)) return;
  // ★配置が1つも無い書類（古い保存・FCS を開いただけ）は、ゲート木から組む
  if (samples.length) buildFirst(state.gates ?? [], state.groups ?? []);
}

/** ゲート木から、選んでいるサンプルで使うゲートの形で、最初の並びを組む。 */
export function buildFirst(gates: Gate[], groups: SampleGroup[]): void {
  const sample = activeSample();
  buildFirstLayout(gatesFor(gates, sample?.sample_id ?? null, groups), sample);
}

const activeSample = (): SampleMeta | null => {
  const s = useSessionStore.getState();
  return s.samples.find((x) => x.sample_id === s.activeSampleId) ?? null;
};

export function adoptView(
  view: Record<string, unknown>,
  samples: SampleMeta[],
  state: SessionStateResponse,
): void {
  if (!samples.length) {
    useViewStore.setState({ center: "layout", back: "layout" });
    return;
  }
  const channels = new Set(samples.flatMap((s) => s.channels.map((c) => c.name)));
  const gateIds = new Set((state.gates ?? []).map((g) => g.id));
  const sv = obj(view.single);
  const ch = (v: unknown) => {
    const c = str(v);
    return c && channels.has(c) ? c : null;
  };
  const gid = str(sv.gateId);
  const single: SinglePlot = {
    xChannel: ch(sv.xChannel),
    yChannel: ch(sv.yChannel),
    gateId: gid && gateIds.has(gid) ? gid : null,
    mode: MODE_IDS.find((m) => m === sv.mode) ?? "density",
    extras: extrasFromSpec(obj(sv.extras)),
  };
  const panes = obj(view.panes);
  const center = CENTER_VIEWS.find((v) => v === view.center) ?? ("layout" as CenterView);
  useViewStore.setState({
    single,
    center,
    back: center === "single" ? "single" : "layout",
    panes: { left: panes.left !== false, right: panes.right !== false, chart: panes.chart !== false },
  });
  const tab = str(view.tab);
  if (tab && ["channels", "gates", "images"].includes(tab)) {
    useUIStore.getState().setPanelTab(tab as PanelTab);
  }
  const im = obj(view.images);
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const imgs = useImagesStore.getState();
  const pop = str(im.population);
  useImagesStore.setState({
    view: (im.view === "composite" || typeof im.view === "number"
      ? im.view
      : "composite") as ImageView,
    thumb: n(im.thumb) ?? imgs.thumb,
    sortBy: str(im.sortBy) ?? "event",
    descending: im.descending === true,
    seed: n(im.seed) ?? imgs.seed,
    population: pop && (pop === "follow" || gateIds.has(pop)) ? pop : im.population === "" ? "" : "follow",
    hover: im.hover !== false,
  });
  const tile = str(view.tile);
  const lay = useLayoutStore.getState();
  if (tile && lay.tiles.some((t) => t.id === tile)) lay.select(tile);
  if (center === "single") useDisplayStore.getState().setPlot(single);
  else syncPlotToSelectedTile();
}
