/** 細胞周期・分裂回数（CFSE）の図を開く操作と、その値を統計の表に加える操作。 */
import { axisDefaults, isDefaultAxis } from "../lib/channels.ts";
import { NO_EXTRAS } from "../lib/extras.ts";
import { FITS, dyeChannel } from "../lib/fit.ts";
import type { FitKind } from "../lib/fit.ts";
import { setAxisSpec } from "./axes.ts";
import { useDisplayStore } from "./display.ts";
import { useGateStore } from "./gates.ts";
import { channelLabel } from "./labels.ts";
import { useLayoutStore } from "./layout.ts";
import type { Tile } from "../layout/tiles.ts";
import { useSessionStore } from "./session.ts";
import { columnsOf, insertColumns, useStatsTable } from "./statsTable.ts";
import { useUIStore } from "./ui.ts";
import { revealTile, useViewStore } from "./view.ts";

/** DNA 量は、線形の軸で見る。軸を自分で決めてあれば、そのままにする。 */
export function dnaAxis(channel: string | null, sampleId: string | null): void {
  if (!channel) return;
  const { samples } = useSessionStore.getState();
  const spec = useDisplayStore.getState().specFor(channel, sampleId);
  if (spec.type !== "linear" && isDefaultAxis(axisDefaults(samples), channel, spec)) {
    setAxisSpec(channel, { type: "linear", T: spec.T }, sampleId);
  }
}

/** 集団のヒストグラムを、当てはめを付けて開く。 */
export function openFit(kind: FitKind, gateId: string | null, sampleId: string | null): void {
  const { samples } = useSessionStore.getState();
  const sample = samples.find((s) => s.sample_id === sampleId);
  if (!sample) return;
  const { tiles, selectedId, addTile } = useLayoutStore.getState();
  const inSheet = useViewStore.getState().center === "layout";
  const from = tiles.find((t) => t.id === selectedId) ?? null;
  const now = inSheet ? from?.xChannel : useDisplayStore.getState().plot.xChannel;
  const fluor = sample.channels.filter((c) => c.is_fluor && c.main !== false).map((c) => c.name);
  const xChannel = dyeChannel(kind, sample.channels, (name) => channelLabel(name, sampleId))
    ?? (now && fluor.includes(now) ? now : fluor[0] ?? null);
  if (kind === "cycle") dnaAxis(xChannel, sampleId);
  const fit = { kind, at: null, like: null };
  if (!inSheet) {
    useDisplayStore.getState().setPlot({ gateId, xChannel, mode: "hist", extras: { ...NO_EXTRAS, fit } });
    return;
  }
  revealTile(addTile({
    xChannel, yChannel: from?.yChannel ?? null, gateId, mode: "hist", sampleId: from?.sampleId ?? null,
    extras: { ...NO_EXTRAS, pool: from?.extras.pool ?? false, fit },
  }, from?.id ?? null));
}

/** 図に出しているおもな値を、統計の表の列にする。 */
export function fitToTable({ gateId, xChannel, extras: { fit } }: Tile): void {
  if (!fit || !xChannel) return;
  const { columns, set } = useStatsTable.getState();
  const now = columnsOf(columns, useGateStore.getState().gates);
  const next = insertColumns(now, FITS[fit.kind].table.map((stat) =>
    ({ gateId, stat, channel: xChannel, of: null, ref: { at: fit.at, like: fit.like } })));
  const n = next.length - now.length;
  if (n) set({ columns: next });
  useUIStore.getState().push(
    "info", n ? `統計の表に ${n} 列を加えました。` : "統計の表に、もう入っています。", undefined,
    { label: "開く", run: () => useViewStore.getState().show("stats") },
  );
}
