/**
 * どこを見ているか（中央の画面・左右のパネル・単一プロットの軸）。
 *
 * ★保存もするし開き直したら戻すが、「内容が変わった」には数えない
 *   （サーバ側 core/autosave.py の VOLATILE_UI）。
 */
import { create } from "zustand";
import { useDisplayStore } from "./display.ts";
import type { PlotMode } from "./display.ts";
import { NO_EXTRAS } from "../lib/extras.ts";
import type { PlotExtras } from "../lib/extras.ts";
import { hasInside } from "../lib/gates.ts";
import { useGateStore } from "./gates.ts";
import { useLayoutStore } from "./layout.ts";
import type { Tile } from "../layout/tiles.ts";
import type { PaneId } from "./prefs.ts";
import { useSessionStore } from "./session.ts";
import { useUIStore } from "./ui.ts";

export type CenterView = "layout" | "single" | "comp" | "stats" | "images";
export const CENTER_VIEWS: CenterView[] = ["layout", "single", "comp", "stats", "images"];

/** 単一プロットが描くもの。 */
export interface SinglePlot {
  xChannel: string | null;
  yChannel: string | null;
  gateId: string | null;
  mode: PlotMode;
  extras: PlotExtras;
}

export const EMPTY_SINGLE: SinglePlot = {
  xChannel: null,
  yChannel: null,
  gateId: null,
  mode: "density",
  extras: NO_EXTRAS,
};

interface ViewState {
  center: CenterView;
  /** 補正・画像を閉じたときに戻る画面。 */
  back: CenterView;
  /** 開いているペイン。 */
  panes: Record<PaneId, boolean>;
  /**
   * 単一プロットの内容。★ワークシートを見ている間の display ストアの plot は
   *   「選んでいるタイル」の写しなので、単一プロットの分は別に持つ。
   */
  single: SinglePlot;
  /** 見えるところまで送ってほしいタイル。 */
  reveal: string | null;

  show: (v: CenterView) => void;
  setPane: (id: PaneId, open: boolean) => void;
}

const pickSingle = (): SinglePlot => {
  const p = useDisplayStore.getState().plot;
  return { xChannel: p.xChannel, yChannel: p.yChannel, gateId: p.gateId, mode: p.mode, extras: p.extras };
};

/** 単一プロットの内容（表示中なら display ストア、そうでなければ控え）。 */
export function currentSingle(): SinglePlot {
  const s = useViewStore.getState();
  return s.center === "single" ? pickSingle() : s.single;
}

/**
 * 選んでいるタイルの内容を display ストアへ写す。
 *
 * ★GateLayer は display ストアの `plot.gateId` を、重ねる子ゲートの絞り込みと
 *   **新しく引くゲートの親**に使う。画面に見えている母集団と必ず揃えておく。
 */
export function syncPlotToSelectedTile(): void {
  const st = useLayoutStore.getState();
  const t = st.tiles.find((x) => x.id === st.selectedId) ?? null;
  if (!t) return;
  useDisplayStore.getState().setPlot({
    gateId: t.gateId,
    mode: t.mode,
    xChannel: t.xChannel,
    yChannel: t.yChannel,
  });
}

export const useViewStore = create<ViewState>()((set, get) => ({
  center: "layout",
  back: "layout",
  panes: { left: true, right: true, chart: true },
  single: { ...EMPTY_SINGLE },
  reveal: null,

  show: (v) => {
    const cur = get().center;
    if (v === cur) return;
    if (cur === "single") set({ single: pickSingle() });
    if (v === "single") useDisplayStore.getState().setPlot(get().single);
    if (v === "layout") syncPlotToSelectedTile();
    set({ center: v, ...(cur === "layout" || cur === "single" ? { back: cur } : {}) });
  },
  setPane: (id, open) => set((s) => ({ panes: { ...s.panes, [id]: open } })),
}));

/**
 * チャネル一覧の「X 軸に出す・Y 軸に出す」。ワークシートでは**選んでいるタイル**の軸を、
 * それ以外では単一プロットの軸を変える。
 */
export function showChannel(axis: "x" | "y", channel: string): void {
  const display = useDisplayStore.getState();
  if (useViewStore.getState().center !== "layout") {
    display.setAxisChannel(axis, channel);
    return;
  }
  const st = useLayoutStore.getState();
  const tile = st.tiles.find((t) => t.id === st.selectedId) ?? st.tiles[0] ?? null;
  if (!tile) {
    st.addTile({ xChannel: channel });
    syncPlotToSelectedTile();
    return;
  }
  if (tile[axis === "x" ? "xChannel" : "yChannel"] !== channel) {
    st.updateTile(tile.id, axis === "x" ? { xChannel: channel, xRange: null } : { yChannel: channel, yRange: null });
  }
  st.select(tile.id);
  syncPlotToSelectedTile();
}

/**
 * ゲート木の「この母集団を表示」。ワークシートでは**選んでいるタイル**を、
 * それ以外では単一プロットの母集団を変える。
 */
export function showPopulation(gateId: string | null): void {
  const display = useDisplayStore.getState();
  if (useViewStore.getState().center !== "layout") {
    display.setPlot({ gateId });
    return;
  }
  const st = useLayoutStore.getState();
  const tile = st.tiles.find((t) => t.id === st.selectedId) ?? st.tiles[0] ?? null;
  if (!tile) {
    useUIStore.getState().push("warning", "ワークシートにタイルがありません。");
    return;
  }
  // ★明示していた軸レンジは母集団と一緒に捨てる（タイルの母集団セレクトと同じ）。
  // ★同じ母集団なら書かない（押し直しで履歴を1段使わない）。
  if ((tile.gateId ?? null) !== (gateId ?? null)) {
    st.updateTile(tile.id, { gateId, xRange: null, yRange: null });
  }
  st.select(tile.id);
  syncPlotToSelectedTile();
}

/** タイルと同じ図を、単一プロットで大きく映す。 */
export function enlarge(t: Tile): void {
  if (t.sampleId) useSessionStore.getState().setActiveSample(t.sampleId);
  const { xChannel, yChannel, gateId, mode, extras } = t;
  useViewStore.setState({ single: { xChannel, yChannel, gateId, mode, extras } });
  useViewStore.getState().show("single");
}

/** タイルを選んで、見えるところまで送る。 */
export function revealTile(id: string): void {
  useLayoutStore.getState().select(id);
  useViewStore.setState({ reveal: id });
}

/**
 * ゲートの中を開く。その中に引いてあるゲートの軸に合わせる。
 *
 * ワークシートでは、選んでいるタイルの隣に足す。種類を決めていないとき（`mode` が null）、
 * もう開いてあればそこへ移る。ほかの画面では、表示をその母集団に切り替える。
 */
export function openPopulation(gateId: string, mode: PlotMode | null): void {
  const { gates } = useGateStore.getState();
  const child = gates.find((g) => g.parent === gateId && g.channels?.length);
  // ヒートマップは中のゲートを並べるもの。中に無ければ、細胞を描く
  const like = (m: PlotMode): PlotMode => (m === "heat" && !hasInside(gates, gateId) ? "density" : m);
  const [xChannel, yChannel] = child?.channels ?? [];
  const axes = { ...(xChannel ? { xChannel } : {}), ...(yChannel ? { yChannel } : {}) };
  if (useViewStore.getState().center !== "layout") {
    const { plot, setPlot } = useDisplayStore.getState();
    setPlot({ gateId, ...axes, mode: mode ?? like(plot.mode) });
    return;
  }
  const { tiles, selectedId, addTile } = useLayoutStore.getState();
  const from = tiles.find((t) => t.id === selectedId) ?? null;
  const sampleId = from?.sampleId ?? null;
  const pool = from?.extras.pool ?? false;
  const there = mode ? null
    : tiles.find((t) => t.gateId === gateId && t.sampleId === sampleId && t.extras.pool === pool);
  revealTile(there?.id ?? addTile({
    xChannel: from?.xChannel ?? null, yChannel: from?.yChannel ?? null, ...axes,
    sampleId, gateId, mode: mode ?? like(from?.mode ?? "density"), extras: { ...NO_EXTRAS, pool },
  }, from?.id ?? null));
}
