/**
 * プロット1枚：絵・目盛・軸の操作・ゲート・拡大・ウェル・ヒートマップ。ワークシートのタイルも単一プロットも同じもの。
 *
 * 描く面は正方形で、置かれた箱の中のいちばん大きい正方形になる。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DisplaySpec } from "../../api/types.ts";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import type { FitModel } from "../../lib/fit.ts";
import { ticks, ticksForDisplayRange } from "../../render/axis.ts";
import type { AxisSpec } from "../../render/axis.ts";
import { legendOf, paintLegend } from "../../layout/legend.ts";
import { SvgPainter } from "../../layout/painter.ts";
import { contentOf, countAxisOf } from "../../layout/plotContent.ts";
import { crossRepeats } from "../../layout/gateShape.ts";
import { reliefOf, tickLines } from "../../layout/relief.ts";
import { gateColorOf } from "../../lib/gates.ts";
import type { PlotData } from "../../render/plotData.ts";
import type { ReliefStyle } from "../../render/relief/field.ts";
import { fitAxis } from "../../store/axes.ts";
import { useCompDragMode, useCompStore } from "../../store/comp.ts";
import { axisCount, hasPlane, lookOf, useDisplayStore } from "../../store/display.ts";
import { fallbackDisplayRange } from "../../lib/ranges.ts";
import type { AxisKey, PlotMode } from "../../store/display.ts";
import { useCountsOf } from "../../store/gateCounts.ts";
import { useGateEditStore } from "../../store/gateEdit.ts";
import { useGateStore } from "../../store/gates.ts";
import { useGatesFor } from "../../store/gateScope.ts";
import { useImagesStore } from "../../store/images.ts";
import { useChannelLabeler } from "../../store/labels.ts";
import type { AxisSetup, Overlay } from "../../store/plotRequest.ts";
import { useRem } from "../../store/prefs.ts";
import { useSessionStore } from "../../store/session.ts";
import CompDragLayer from "../CompDragLayer.tsx";
import GateLayer from "../gates/GateLayer.tsx";
import { useGateDashes, useGateShapes } from "../gates/useGateShapes.ts";
import Icon from "../Icon.tsx";
import Axis from "./Axis.tsx";
import type { AxisChange } from "./Axis.tsx";
import { CellHover, CellMark } from "./CellOverlay.tsx";
import FitMark from "./FitMark.tsx";
import HeatLayer from "./HeatLayer.tsx";
import PlateLayer from "./PlateLayer.tsx";
import PlotCanvas from "./PlotCanvas.tsx";
import ReliefCanvas from "./ReliefCanvas.tsx";
import ReliefSingle from "./ReliefSingle.tsx";
import { frameFor, squareIn, withoutOverlap } from "./frame.ts";
import type { Mark } from "./frame.ts";

export interface PlotProps {
  sampleId: string | null;
  gateId: string | null;
  mode: PlotMode;
  x: AxisSetup;
  y: AxisSetup;
  data: PlotData;
  /** 重ねるものと、点の色。 */
  over: Overlay;
  /** 母集団の子のほかに描くゲート。 */
  extraGates?: readonly string[];
  /** 選択中か。軸の操作とゲートのハンドルを出しておく。 */
  active: boolean;
  /** 単一プロット。ゲートの件数まで出す。 */
  single?: boolean;
  onAxes: (change: { x?: AxisChange; y?: AxisChange }) => void;
  onFit: (fit: FitModel) => void;
}

/** これより小さい囲みは、拡大とみなさない（px）。 */
const ZOOM_PX = 6;
const COUNT: DisplaySpec = { type: "linear", T: 1 } as DisplaySpec;

export default function Plot(p: PlotProps) {
  const { sampleId, gateId, mode, x, y, data, over, active } = p;
  const hist = mode === "hist";
  /** 縦軸のチャネルを使わない。 */
  const flat = axisCount(mode) < 2;
  const plane = hasPlane(mode);
  const { fit } = over;
  const editing = useGateEditStore((s) => s.tool !== "select");
  const rem = useRem();
  const table = mode === "heat";
  const frame = useMemo(() => {
    const f = frameFor(rem);
    return table ? { ...f, left: f.right, bottom: f.top } : f; // 軸が無い分、広く使う
  }, [rem, table]);

  // ---- 大きさ
  const box = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = box.current!;
    const measure = () => setSize((s) =>
      s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight });
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  const { x: left, y: top, side } = squareIn(size.w, size.h, frame);

  // ---- 見えている範囲。バーを動かしている間は、その途中の範囲
  const [live, setLive] = useState<Record<AxisKey, [number, number] | null>>({ x: null, y: null });
  const { grid, hist: bars, plate, heat } = data;
  const restX = x.mode === "auto" ? (grid?.xRange ?? bars?.range ?? plate?.range ?? x.range) : x.range;
  const restY = y.mode === "auto" ? (grid?.yRange ?? y.range) : y.range;
  const seenX = live.x ?? restX;
  const seenY = live.y ?? restY;

  const { onAxes } = p;
  const change = useMemo(() => ({
    x: (c: AxisChange) => onAxes({ x: c }),
    y: (c: AxisChange) => onAxes({ y: c }),
  }), [onAxes]);
  const preview = useMemo(() => ({
    x: (r: [number, number] | null) => setLive((s) => ({ ...s, x: r })),
    y: (r: [number, number] | null) => setLive((s) => ({ ...s, y: r })),
  }), []);

  // ---- 絵の中身と凡例
  const look = useDisplayStore(useShallow((s) => lookOf(s.plot)));
  const labelOf = useChannelLabeler(sampleId);
  const style = useRef<ReliefStyle | null>(null);
  // ウェルの色は、バーを動かしている間も付いてくる
  const [x0, x1] = mode === "plate" ? seenX : [0, 0];
  const content = useMemo(() => {
    const c = contentOf(mode, data, over, look, labelOf, style.current);
    return c.plate ? { ...c, plate: { ...c.plate, range: [x0, x1] as [number, number] } } : c;
  }, [mode, data, over, look, labelOf, x0, x1]);
  useEffect(() => { style.current = content.relief; }, [content]);
  const counts = useMemo(() => countAxisOf(content), [content]);
  const fontSize = (p.single ? 0.8125 : 0.6875) * rem;
  const legend = useMemo(() => {
    const l = side > 0 ? legendOf(content, over, data, side, fontSize, labelOf) : null;
    if (!l) return null;
    const painter = new SvgPainter(side, side, null);
    paintLegend(painter, content, l, { x: 0, y: 0 });
    return { svg: painter.inner(), taken: l.taken };
  }, [content, over, data, side, fontSize, labelOf]);

  // ---- 目盛
  const marksOf = (spec: DisplaySpec, r: [number, number]): Mark[] =>
    ticksForDisplayRange(spec as AxisSpec, r[0], r[1], side)
      .map((t) => ({ at: ((t.pos - r[0]) / (r[1] - r[0])) * side, label: t.label }))
      .filter((t) => t.at >= -1 && t.at <= side + 1);
  const xMarks = x.channel && !table ? withoutOverlap(marksOf(x.spec, seenX), 0.6875 * rem) : [];
  const yMarks = hist ? countMarks(counts.top, side) : y.channel && !flat ? marksOf(y.spec, seenY) : [];

  // ---- ゲートと、立体の図
  const shapes = useGateShapes({
    sampleId, gateId, x: x.channel, y: hist ? null : y.channel, hist, extra: p.extraGates, active,
  });
  const dashes = useGateDashes(sampleId, shapes);
  const gates = useGatesFor(sampleId);
  const relief = useMemo(() => {
    if (!content.relief) return null;
    const repeats = crossRepeats(shapes);
    return reliefOf(content, shapes.map(({ gate, geom }) => ({
      id: gate.id, geom, color: gateColorOf(gate, gates), repeat: repeats.has(gate.id), dashed: dashes.has(gate.id),
    })), x.spec, y.spec, p.single);
  }, [content, shapes, dashes, gates, x.spec, y.spec, p.single]);
  const seen = useMemo(() => ({ x: seenX, y: seenY }), [seenX, seenY]);
  const stage = useMemo(() => ({ ...size, left, top, side }), [size, left, top, side]);
  const lines = useMemo(() => (relief
    ? { x: tickLines({ spec: x.spec, range: seenX }, side), y: tickLines({ spec: y.spec, range: seenY }, side) }
    : { x: [], y: [] }), [relief, x.spec, y.spec, seenX, seenY, side]);
  const gateCounts = useCountsOf(relief && p.single ? sampleId : null, over.pool);

  // ---- 囲んで拡大
  const [area, setArea] = useState<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const drag = useRef<DragSession | null>(null);
  useEffect(() => () => drag.current?.stop(), []);
  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !area) return;
    e.preventDefault();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const r = area.getBoundingClientRect();
    const at = (ev: { clientX: number; clientY: number }) => [
      Math.min(side, Math.max(0, ev.clientX - r.left)),
      Math.min(side, Math.max(0, ev.clientY - r.top)),
    ] as const;
    const [x0, y0] = at(e);
    drag.current = beginDrag({
      onMove: (ev) => {
        const [x1, y1] = at(ev);
        setZoom(hist ? { x0, x1, y0: 0, y1: side } : { x0, y0, x1, y1 });
      },
      onEnd: (ev, canceled) => {
        setZoom(null);
        if (canceled || !ev) return;
        const [x1, y1] = at(ev);
        if (Math.abs(x1 - x0) < ZOOM_PX || (!hist && Math.abs(y1 - y0) < ZOOM_PX)) return;
        const cut = (a: number, b: number, [lo, hi]: [number, number]): AxisChange => ({
          range: [lo + (Math.min(a, b) / side) * (hi - lo), lo + (Math.max(a, b) / side) * (hi - lo)],
        });
        onAxes({ x: cut(x0, x1, restX), ...(hist ? {} : { y: cut(side - y0, side - y1, restY) }) });
      },
    });
  };

  // 場所を決める操作の間は、山を寝かせて真上から見る
  const [busy, setBusy] = useState(false);
  const picked = useGateStore((s) => active && shapes.some((d) => d.editable && d.gate.id === s.selectedGateId));
  const mixing = useCompDragMode((s) => s.enabled) && active;
  const up = !!relief && look.relief && !editing && !busy && !picked && !mixing && !zoom && !live.x && !live.y;
  const [flatNow, setFlatNow] = useState(true);
  /** 単一プロットで、板が傾いている（軸やゲートは、傾いた図のほうに出す）。 */
  const lifted = !!relief && !!p.single && (up || !flatNow);

  // ---- 細胞の画像
  const compKey = useCompStore((s) => s.compKey);
  const sample = useSessionStore((s) => s.samples.find((q) => q.sample_id === sampleId));
  const { pool } = over;
  const pictures = useImagesStore((s) => (sampleId && !pool ? !!s.status[sampleId]?.available : false));
  const xKey = JSON.stringify([x.channel, x.spec, restX]);
  const yKey = JSON.stringify([y.channel, y.spec, restY]);
  const cells = useMemo(() => {
    const request = (key: string) => {
      const [channel, display, range] = JSON.parse(key) as [string | null, DisplaySpec, [number, number]];
      return { channel: channel ?? "", display, range, range_space: "display" as const };
    };
    return { x: request(xKey), y: request(yKey) };
  }, [xKey, yKey]);

  const off = useCallback((axis: AxisKey) => {
    const a = axis === "x" ? x : y;
    if (!a.channel || (flat && axis === "y")) return null;
    const pct = (grid ?? bars)?.above?.[axis === "x" ? 0 : 1] ?? 0;
    const whole = a.mode === "fixed" && a.range[1] >= fallbackDisplayRange(a.spec)[1] - 1e-9;
    return whole && pct >= (a.spec.type === "linear" ? 2 : 0.5) ? { channel: a.channel, pct } : null;
  }, [x, y, flat, grid, bars]);

  const message = !sampleId ? "サンプルを読み込んでください"
    : table ? (data.err ?? data.note ?? (over.heat?.columns.length ? null : "チャネルを選んでください"))
    : !x.channel ? "横軸のチャネルを選んでください"
    : !flat && !y.channel ? "縦軸のチャネルを選んでください"
    : (data.err ?? data.note);
  const empty = !grid && !bars && !plate && !heat;
  /** 当てはめて決まった、基準の山の位置。 */
  const fitted = bars?.fit?.problem === undefined ? (bars?.fit?.at ?? null) : null;
  const axis = { side, frame, sampleId, gateId, channels: sample?.channels ?? [], labelOf };

  return (
    <div
      ref={box}
      className={`plot${active ? " active" : ""}${p.single ? " single" : ""}${data.loading && !empty ? " loading" : ""}${
        relief ? " relief" : ""}${up ? " up" : ""}${lifted ? " lifted" : ""}`}
    >
      {size.w > 0 && (
        <>
          {relief && !p.single && <ReliefCanvas relief={relief} stage={stage} up={up} seen={seen} ticks={lines} />}
          {relief && p.single && (
            <ReliefSingle
              relief={relief} counts={grid!.counts} stage={stage} up={up} onFlat={setFlatNow}
              x={x} y={y} seen={seen} ticks={lines} shapes={shapes} dashes={dashes} gates={gates} gateCounts={gateCounts}
              sampleId={sampleId} pool={pool} channels={sample?.channels ?? []} labelOf={labelOf}
              onChannel={(a, channel) => onAxes({ [a]: { channel } })}
            />
          )}
          <svg className="plot-ticks" width={size.w} height={size.h} aria-hidden="true">
            <g transform={`translate(${left} ${top + side})`}>
              {xMarks.map((m) => (
                <g key={m.at} transform={`translate(${m.at} 0)`}>
                  <line y2={3} />
                  {m.label && <text y={3} dy="1em" textAnchor="middle">{m.label}</text>}
                </g>
              ))}
            </g>
            <g transform={`translate(${left} ${top})`}>
              {yMarks.map((m) => (
                <g key={m.at} transform={`translate(0 ${side - m.at})`}>
                  <line x2={-3} />
                  {m.label && <text x={-4} dy="0.35em" textAnchor="end">{m.label}</text>}
                </g>
              ))}
            </g>
          </svg>

          <div
            className="axis-zone y"
            style={{ left: left - frame.left, top, width: frame.left, height: side }}
          >
            <Axis
              {...axis} axis="y" setup={flat ? null : y} name={hist ? counts.name : ""} shown={restY} live={live.y}
              onLive={preview.y} onChange={change.y}
            />
          </div>
          <div
            className="axis-zone x"
            style={{ left, top: top + side, width: side, height: frame.bottom }}
          >
            <Axis
              {...axis} axis="x" setup={table ? null : x} name="" shown={restX} live={live.x}
              onLive={preview.x} onChange={change.x}
            />
          </div>

          <div
            ref={setArea}
            className={table ? "plot-area bare" : "plot-area"}
            style={{ left, top, width: side, height: side }}
            onMouseDown={onDown}
            onDoubleClick={() => onAxes({ x: { range: null }, ...(flat ? {} : { y: { range: null } }) })}
          >
            {!relief && <PlotCanvas content={content} side={side} x={seenX} y={seenY} />}
            <svg className="plot-over" width={side} height={side}>
              {!data.note && plane && <GateLayer
                area={area} width={side} height={side}
                x={{ channel: x.channel, spec: x.spec, range: seenX }}
                y={{ channel: hist ? null : y.channel, spec: hist ? COUNT : y.spec, range: hist ? [0, 1] : seenY }}
                sampleId={sampleId} pool={pool} gateId={gateId} mode={mode} background={look.background}
                shapes={shapes} dashes={dashes} fontSize={fontSize} taken={legend?.taken}
                detailed={p.single} active={active} onBusy={setBusy}
                over={relief && { relief, seen, up }}
              />}
              {fit && x.channel && active && !editing && !data.note && (
                <FitMark
                  kind={fit.kind} spec={x.spec} range={seenX} side={side} dark={look.background === "dark"}
                  at={data.loading ? (fit.at ?? fitted) : (fitted ?? fit.at)}
                  onMove={(at) => p.onFit({ kind: fit.kind, at, like: null })}
                />
              )}
              {legend && <g dangerouslySetInnerHTML={{ __html: legend.svg }} />}
              {x.channel && plane && !pool && (
                <CellMark
                  sampleId={sampleId} side={side} x={cells.x} y={hist ? null : cells.y}
                  xRange={seenX} yRange={seenY}
                />
              )}
              {zoom && (
                <rect
                  className="plot-zoom"
                  x={Math.min(zoom.x0, zoom.x1)} y={Math.min(zoom.y0, zoom.y1)}
                  width={Math.abs(zoom.x1 - zoom.x0)} height={Math.abs(zoom.y1 - zoom.y0)}
                />
              )}
            </svg>
            {!zoom && (["x", "y"] as const).map((a) => {
              const over = off(a);
              return over && (
                <button
                  key={a}
                  type="button"
                  className={`off-chip of-${a}`}
                  title={`${labelOf(over.channel)} の上限を超えたイベント。クリックで軸を合わせる`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => sampleId && void fitAxis(over.channel, sampleId, gateId, compKey)}
                >
                  軸の外 {over.pct < 10 ? over.pct.toFixed(1) : Math.round(over.pct)}%
                </button>
              );
            })}
            {mode === "plate" && plate && sampleId && (
              <PlateLayer plate={plate} side={side} sampleId={sampleId} gateId={gateId} spec={x.spec} active={active} />
            )}
            {content.heat && heat && over.heat && !data.note && (
              <HeatLayer
                picture={content.heat} data={heat} columns={over.heat.columns} side={side} sampleId={sampleId}
                labelOf={labelOf}
              />
            )}
            {pictures && !flat && x.channel && y.channel && !zoom && (
              <CellHover
                area={area} sampleId={sampleId} gateId={gateId} side={side}
                x={cells.x} y={cells.y} xRange={seenX} yRange={seenY}
              />
            )}
            {active && plane && !pool && (
              <CompDragLayer
                width={side} height={side} left={0} top={0}
                sampleId={sampleId} gateId={gateId}
                xChannel={x.channel} yChannel={y.channel} xSpec={x.spec} ySpec={y.spec}
                xDisplayRange={seenX} yDisplayRange={seenY}
                histMode={hist} compact={!p.single}
              />
            )}
            {message ? (
              <div className={data.err ? "plot-message error" : "plot-message"} role={data.err ? "alert" : undefined}>
                {data.err && <Icon name="warning" size={18} />}
                {message}
              </div>
            ) : empty && data.loading && (
              <div className="plot-message wait"><span className="spinner" aria-label="読み込み中" /></div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** ヒストグラムの縦軸（件数）。いちばん高い棒が、上の端に来る。 */
function countMarks(top: number | null, side: number): Mark[] {
  if (!top) return [];
  const marks = ticks({ ...COUNT, T: top } as AxisSpec, 0, top, side)
    .map((t) => ({ at: t.pos * side, label: t.label }));
  const step = Math.ceil(marks.length / 5);
  return marks.filter((_, i) => i % step === 0);
}
