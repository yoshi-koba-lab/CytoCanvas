/** 単一プロットの画面。選んでいるサンプルを、大きな1枚で見る。 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { plotAxesOf } from "../../lib/channels.ts";
import { populationName } from "../../lib/gates.ts";
import { countOf } from "../../render/plotData.ts";
import { useCompStore } from "../../store/comp.ts";
import { axisCount, hasPlane, styleOf, useDisplayStore, useSpecOf } from "../../store/display.ts";
import type { AxisKey } from "../../store/display.ts";
import { fileStem } from "../../store/exports.ts";
import { exportFigure, singlePlotPage } from "../../store/figure.ts";
import { useGateStore } from "../../store/gates.ts";
import { useGateMaps } from "../../store/gateScope.ts";
import { useImagesStore } from "../../store/images.ts";
import { emptyTile } from "../../layout/tiles.ts";
import { axisSetup, drawnOf, overlayOf, planPlot } from "../../store/plotRequest.ts";
import { useSessionStore } from "../../store/session.ts";
import ExportMenu from "../ExportMenu.tsx";
import GateTools from "../gates/GateTools.tsx";
import Icon from "../Icon.tsx";
import type { AxisChange } from "./Axis.tsx";
import LayerMenu, { layersLabel } from "./LayerMenu.tsx";
import LookMenu from "./LookMenu.tsx";
import Plot from "./Plot.tsx";
import PopulationPicker from "./PopulationPicker.tsx";
import Toolbar from "./Toolbar.tsx";
import StyleMenu from "./StyleMenu.tsx";
import { modesFor } from "./modes.ts";
import { useSampleDrop } from "./sampleDrop.ts";
import { NO_DATA, usePlotData } from "./usePlotData.ts";

export default function SinglePlot() {
  const plot = useDisplayStore((s) => s.plot);
  const { setPlot, setAxisChannel, setRangeMode, resetAxisRange, zoomAxes } = useDisplayStore.getState();
  const fixedRanges = useDisplayStore((s) => s.fixedRanges);
  const specOf = useSpecOf();
  const compKey = useCompStore((s) => s.compKey);
  const gates = useGateStore((s) => s.gates);
  const gatesOf = useGateMaps();
  const samples = useSessionStore((s) => s.samples);
  const { xChannel, yChannel, gateId, mode, histBins, xRangeMode, yRangeMode, extras } = plot;
  const activeId = useSessionStore((s) => s.activeSampleId);
  const sample = samples.find((s) => s.sample_id === activeId) ?? null;
  const pictures = useImagesStore((s) => (activeId && !extras.pool ? !!s.status[activeId]?.available : false));
  const hover = useImagesStore((s) => s.hover);
  const [pick, setPick] = useState<{ x: number; y: number } | null>(null);
  const [layering, setLayering] = useState<{ x: number; y: number } | null>(null);
  const endLayering = useCallback(() => setLayering(null), []);

  useEffect(() => {
    if (!sample || (xChannel && yChannel)) return;
    const [x, y] = plotAxesOf(sample);
    setPlot({ xChannel: xChannel ?? x, yChannel: yChannel ?? y });
  }, [sample, xChannel, yChannel, setPlot]);

  const style = styleOf(plot);
  const env = useMemo(() => ({ specOf, fixedRanges, compKey, histBins, style }), [specOf, fixedRanges, compKey, histBins, style]);
  const tile = useMemo(
    () => ({ ...emptyTile({ xChannel, yChannel, gateId, mode, xRangeMode, yRangeMode, extras }), id: "single" }),
    [xChannel, yChannel, gateId, mode, xRangeMode, yRangeMode, extras],
  );
  const { sampleId, pool } = useMemo(
    () => drawnOf(tile, activeId, samples, gatesOf),
    [tile, activeId, samples, gatesOf],
  );
  const plans = useMemo(
    () => [planPlot(tile, sampleId, env, samples, gatesOf, true)],
    [tile, sampleId, env, samples, gatesOf],
  );
  const data = usePlotData(plans).single ?? NO_DATA;
  const [x, y] = useMemo(
    () => [axisSetup(tile, "x", sampleId, env), axisSetup(tile, "y", sampleId, env)],
    [tile, sampleId, env],
  );

  const onAxes = useMemo(() => (c: { x?: AxisChange; y?: AxisChange }) => {
    for (const axis of ["x", "y"] as AxisKey[]) {
      const a = c[axis];
      if (a?.channel) setAxisChannel(axis, a.channel);
      if (a?.mode) setRangeMode(axis, a.mode);
      if (a?.range === null) resetAxisRange(axis);
    }
    if (c.x?.range || c.y?.range) {
      zoomAxes({ ...(c.x?.range ? { xRange: c.x.range } : {}), ...(c.y?.range ? { yRange: c.y.range } : {}) });
    }
  }, [setAxisChannel, setRangeMode, resetAxisRange, zoomAxes]);

  const over = useMemo(
    () => overlayOf(tile, sampleId, env, samples, gatesOf),
    [tile, sampleId, env, samples, gatesOf],
  );
  const setExtras = (next: typeof extras) => setPlot({ extras: next });
  const drop = useSampleDrop(pool ? null : sampleId, extras, setExtras, hasPlane(mode));

  const { grid } = data;
  const n = countOf(data);
  const outside = grid ? grid.nEvents - grid.nInRange : 0;
  return (
    <div className={drop.over ? "single-view layer-drop" : "single-view"} {...drop.handlers}>
      <Toolbar>
        <div className="btn-group" role="group" aria-label="プロットの種類">
          {modesFor(sample, true, mode).map((m) => (
            <button
              key={m.id}
              type="button"
              className="icon sm"
              aria-pressed={mode === m.id}
              aria-label={m.label}
              title={m.label}
              onClick={() => setPlot({ mode: m.id })}
            >
              <Icon name={m.icon} size={14} />
            </button>
          ))}
        </div>
        <button
          type="button"
          className="tb-pop"
          data-population-pick
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setPick((v) => (v ? null : { x: r.left, y: r.bottom + 4 }));
          }}
        >
          <Icon name="gate" size={14} />
          <span className="truncate">{populationName(gateId, gates)}</span>
          <Icon name="chevron-down" size={12} />
        </button>
        {pick && (
          <PopulationPicker
            at={pick} current={gateId} sampleId={sampleId}
            onPick={(id) => setPlot({ gateId: id })} onClose={() => setPick(null)}
          />
        )}
        <button
          type="button" className="icon sm" data-layer-pick aria-label={layersLabel(mode)} title={layersLabel(mode)}
          aria-pressed={!!(over.layers.length || over.z || over.fit)} disabled={mode === "plate"}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setLayering((v) => (v ? null : { x: r.left, y: r.bottom + 4 }));
          }}
        >
          <Icon name={mode === "heat" ? "channels" : "layers"} size={14} />
        </button>
        {layering && (
          <LayerMenu
            at={layering} tile={tile} sampleId={sampleId} columns={over.heat?.columns.map((c) => c.channel) ?? []}
            onChange={setExtras} onClose={endLayering}
          />
        )}
        <span className="sep" />
        <GateTools />
        {pictures && axisCount(mode) === 2 && (
          <button
            type="button"
            className="sm"
            aria-pressed={hover}
            title="カーソルの下の細胞の画像を出す"
            onClick={() => useImagesStore.getState().setHover(!hover)}
          >
            <Icon name="cells" size={13} />
            <span className="tb-label">細胞</span>
          </button>
        )}
        <span className="spacer" />
        {n != null && (
          <span className={outside ? "plot-n warn" : "plot-n"} title={outside ? "軸の範囲の外にある数" : undefined}>
            {outside > 0 && <>外 <b>{outside.toLocaleString()}</b> / </>}
            <b>{n.toLocaleString()}</b> 個
          </span>
        )}
        <StyleMenu />
        <LookMenu />
        <ExportMenu
          save={(format) => {
            const page = singlePlotPage();
            const name = [fileStem(), ...[xChannel, yChannel].slice(0, axisCount(mode)), mode === "heat" && "heatmap"].filter(Boolean).join("_");
            if (page) void exportFigure(format, [page], name);
          }}
          disabled={!sample}
        />
      </Toolbar>
      <Plot
        single active sampleId={sampleId} gateId={gateId} mode={mode} x={x} y={y} data={data} over={over}
        onAxes={onAxes} onFit={(fit) => setExtras({ ...extras, fit })}
      />
    </div>
  );
}
