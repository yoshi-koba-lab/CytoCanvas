/** ワークシートのタイル1枚：見出しとプロット。 */
import { memo, useCallback, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import { gateColorOf, hasInside, populationName } from "../../lib/gates.ts";
import { countOf } from "../../render/plotData.ts";
import type { PlotData } from "../../render/plotData.ts";
import { hasPlane } from "../../store/display.ts";
import { fallbackDisplayRange } from "../../lib/ranges.ts";
import { useCountsOf } from "../../store/gateCounts.ts";
import { useGateStore } from "../../store/gates.ts";
import { useGateMaps } from "../../store/gateScope.ts";
import { useLayoutStore } from "../../store/layout.ts";
import type { Tile } from "../../layout/tiles.ts";
import { ALL_SAMPLES, axisSetup, drawnOf, overlayOf } from "../../store/plotRequest.ts";
import type { PlotEnv } from "../../store/plotRequest.ts";
import { displayName, useSessionStore } from "../../store/session.ts";
import { enlarge, revealTile } from "../../store/view.ts";
import Icon from "../Icon.tsx";
import { PopMenu } from "../Menu.tsx";
import type { AxisChange } from "../plot/Axis.tsx";
import LayerMenu, { layersLabel } from "../plot/LayerMenu.tsx";
import Plot from "../plot/Plot.tsx";
import PopulationPicker from "../plot/PopulationPicker.tsx";
import { PLOT_MODES, modesFor } from "../plot/modes.ts";
import { useSampleDrop } from "../plot/sampleDrop.ts";
import { NO_DATA } from "../plot/usePlotData.ts";

export interface TileViewProps {
  tile: Tile;
  env: PlotEnv;
  data: PlotData | undefined;
  selected: boolean;
  /** 掴んで動かしている間。 */
  moving: boolean;
  drop: "before" | "after" | null;
  /** 自由配置での置き場所。 */
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  onHead: (e: React.MouseEvent, t: Tile) => void;
  onCorner: (e: React.MouseEvent, t: Tile) => void;
}

type Pop = { what: "population" | "mode" | "layers" | "sample"; x: number; y: number };

function TileView(p: TileViewProps) {
  const { tile, env, selected } = p;
  const { select, duplicateTile, updateTile, removeTile, setTileRange } = useLayoutStore.getState();
  const samples = useSessionStore((s) => s.samples);
  const activeId = useSessionStore((s) => s.activeSampleId);
  const gates = useGateStore((s) => s.gates);
  const gatesOf = useGateMaps();
  const { sampleId, pool } = useMemo(
    () => drawnOf(tile, tile.sampleId ?? activeId, samples, gatesOf),
    [tile, activeId, samples, gatesOf],
  );
  const counts = useCountsOf(sampleId, pool);
  const count = tile.gateId ? counts?.[tile.gateId] : null;
  const gate = gates.find((g) => g.id === tile.gateId);
  const pinned = tile.sampleId ? samples.find((s) => s.sample_id === tile.sampleId) : null;
  const data = p.data ?? NO_DATA;
  const n = count?.n ?? countOf(data);

  const [pop, setPop] = useState<Pop | null>(null);
  const close = useCallback(() => setPop(null), []);
  const open = (what: Pop["what"]) => (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setPop((v) => (v?.what === what ? null : { what, x: r.left, y: r.bottom + 4 }));
  };

  const x = useMemo(() => axisSetup(tile, "x", sampleId, env), [tile, sampleId, env]);
  const y = useMemo(() => axisSetup(tile, "y", sampleId, env), [tile, sampleId, env]);
  const onAxes = useCallback((c: { x?: AxisChange; y?: AxisChange }) => {
    if (c.x?.channel) updateTile(tile.id, { xChannel: c.x.channel, xRange: null });
    if (c.y?.channel) updateTile(tile.id, { yChannel: c.y.channel, yRange: null });
    // 全範囲は値で持つ（null だと、単一プロットで決めた範囲に従ってしまう）
    const of = (a: AxisChange, full: typeof x) =>
      a.range === undefined ? undefined : (a.range ?? fallbackDisplayRange(full.spec));
    const [xr, yr] = [c.x && of(c.x, x), c.y && of(c.y, y)];
    const patch = {
      ...(xr ? { xRange: xr } : {}),
      ...(yr ? { yRange: yr } : {}),
      ...(c.x?.mode ? { xRangeMode: c.x.mode } : {}),
      ...(c.y?.mode ? { yRangeMode: c.y.mode } : {}),
    };
    if (Object.keys(patch).length) setTileRange(tile.id, patch);
  }, [tile.id, x, y, updateTile, setTileRange]);

  const over = useMemo(
    () => overlayOf(tile, sampleId, env, samples, gatesOf),
    [tile, sampleId, env, samples, gatesOf],
  );
  const setExtras = (extras: Tile["extras"]) => updateTile(
    tile.id, { extras },
    tile.mode === "heat" ? "ヒートマップ" : extras.fit === tile.extras.fit ? "重ね描き" : "当てはめ",
  );
  const drop = useSampleDrop(pool ? null : sampleId, tile.extras, setExtras, hasPlane(tile.mode));
  /** 描くサンプルを決める。null は、選んでいるサンプルに合わせる。 */
  const setSample = (id: string | null, together = false) => updateTile(tile.id, {
    sampleId: id, ...(tile.extras.pool === together ? {} : { extras: { ...tile.extras, pool: together } }),
  });

  const free = p.left !== undefined;
  const style: CSSProperties | undefined = free
    ? { left: p.left, top: p.top, width: p.width, height: p.height }
    : undefined;
  const mode = PLOT_MODES.find((m) => m.id === tile.mode) ?? PLOT_MODES[0]!;
  return (
    <div
      className={`tile${selected ? " sel" : ""}${free ? " free" : ""}${p.moving ? " moving" : ""}${drop.over ? " layer-drop" : ""}${pop ? " open" : ""}${p.drop ? ` drop-${p.drop}` : ""}`}
      data-tile-id={tile.id}
      style={style}
      {...drop.handlers}
      onMouseDownCapture={() => {
        if (!selected) select(tile.id);
      }}
    >
      <div className="tile-head" onMouseDown={(e) => p.onHead(e, tile)}>
        <Icon name="grip" size={13} className="tile-grip" />
        <button type="button" className="tile-name" data-population-pick onClick={open("population")}>
          <i className="gate-dot" style={gate ? { background: gateColorOf(gate, gates) } : undefined} />
          <span className="truncate">{populationName(tile.gateId, gates)}</span>
          <Icon name="chevron-down" size={11} />
        </button>
        {n != null && (
          <span className="tile-n" title={count ? `全体の ${count.pct_total.toFixed(2)}%` : undefined}>
            {n.toLocaleString()}
            {count && ` · ${count.pct_parent.toFixed(1)}%`}
          </span>
        )}
        {(tile.sampleId || pool) && (
          <button
            type="button"
            className="tile-pin"
            title={pool
              ? samples.filter((s) => pool.includes(s.sample_id)).map(displayName).join("\n")
              : "このタイルはサンプルを固定しています"}
            onClick={open("sample")}
          >
            <Icon name={pool ? "layers" : "pin"} size={11} />
            <span className="truncate">
              {pool ? `${ALL_SAMPLES}（${pool.length}）` : pinned ? displayName(pinned) : "（閉じたサンプル）"}
            </span>
          </button>
        )}
        <span className="tile-acts">
          <button type="button" className="icon sm ghost" aria-label="プロットの種類" title={mode.label} onClick={open("mode")}>
            <Icon name={mode.icon} size={14} />
          </button>
          {tile.mode !== "plate" && (
            <button
              type="button" className="icon sm ghost" data-layer-pick aria-label={layersLabel(tile.mode)} title={layersLabel(tile.mode)}
              aria-pressed={!!(over.layers.length || over.z || over.fit)} onClick={open("layers")}
            >
              <Icon name={tile.mode === "heat" ? "channels" : "layers"} size={14} />
            </button>
          )}
          {!tile.sampleId && !pool && (
            <button type="button" className="icon sm ghost" aria-label="サンプルを固定" title="サンプルを固定" onClick={open("sample")}>
              <Icon name="pin" size={13} />
            </button>
          )}
          <button type="button" className="icon sm ghost" aria-label="大きく表示" title="単一プロットで大きく表示" onClick={() => enlarge(tile)}>
            <Icon name="expand" size={13} />
          </button>
          <button type="button" className="icon sm ghost" aria-label="複製" title="複製" onClick={() => revealTile(duplicateTile(tile.id)!)}>
            <Icon name="copy" size={13} />
          </button>
          <button type="button" className="icon sm ghost" aria-label="削除" title="削除" onClick={() => removeTile(tile.id)}>
            <Icon name="close" size={13} />
          </button>
        </span>
      </div>
      <Plot
        sampleId={sampleId} gateId={tile.gateId} mode={tile.mode} x={x} y={y} data={data} over={over}
        extraGates={tile.overlayGateIds ?? undefined} active={selected} onAxes={onAxes}
        onFit={(fit) => setExtras({ ...tile.extras, fit })}
      />
      <div className="tile-corner" onMouseDown={(e) => p.onCorner(e, tile)} />

      {pop?.what === "population" && (
        <PopulationPicker
          at={pop} current={tile.gateId} sampleId={sampleId} onClose={close}
          onPick={(gateId) => updateTile(tile.id, { gateId, xRange: null, yRange: null })}
        />
      )}
      {pop?.what === "mode" && (
        <PopMenu
          at={pop} ariaLabel="プロットの種類" onClose={close} keep=".tile-acts"
          items={modesFor(samples.find((s) => s.sample_id === sampleId), hasInside(gates, tile.gateId), tile.mode).map((m) => ({
            label: m.label, icon: m.icon, note: m.id === tile.mode ? "✓" : undefined,
            run: () => updateTile(tile.id, { mode: m.id }),
          }))}
        />
      )}
      {pop?.what === "layers" && (
        <LayerMenu
          at={pop} tile={tile} sampleId={sampleId} columns={over.heat?.columns.map((c) => c.channel) ?? []}
          onChange={setExtras} onClose={close}
        />
      )}
      {pop?.what === "sample" && (
        <PopMenu
          at={pop} ariaLabel="このタイルのサンプル" onClose={close} keep=".tile-acts, .tile-pin"
          items={[
            {
              label: "選択中のサンプルに合わせる",
              icon: tile.sampleId || tile.extras.pool ? undefined : "check",
              run: () => setSample(null),
            },
            {
              label: "すべてのサンプルをまとめる",
              icon: tile.extras.pool ? "check" : undefined,
              disabled: samples.length < 2 || tile.mode === "plate",
              run: () => setSample(null, true),
            },
            "sep",
            ...samples.map((s) => ({
              label: displayName(s),
              icon: s.sample_id === tile.sampleId && !tile.extras.pool ? ("check" as const) : undefined,
              run: () => setSample(s.sample_id),
            })),
          ]}
        />
      )}
    </div>
  );
}

export default memo(TileView);
