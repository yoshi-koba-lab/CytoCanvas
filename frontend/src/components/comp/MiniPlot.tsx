/** comp_key を決めて1枚だけ描く、小さい密度プロット（補正の前と後を見比べる用）。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import api, { toAPIError } from "../../api/client.ts";
import type { DisplaySpec } from "../../api/types.ts";
import { ticksForDisplayRange } from "../../render/axis.ts";
import type { AxisSpec } from "../../render/axis.ts";
import { densityDots, fitCanvas, paintDots } from "../../render/canvas.ts";
import { gridDetail } from "../../store/plotRequest.ts";
import { backgroundCss, colormapLUT } from "../../render/colormap.ts";
import { decodeRank } from "../../render/decode.ts";
import { useDisplayStore } from "../../store/display.ts";

/** 図のまわりの余白。目盛の数字が入る。 */
const LEFT = 40;
const BOTTOM = 20;
const TOP = 5;
const RIGHT = 8;

export interface MiniPlotProps {
  title: string;
  sampleId: string | null;
  gateId: string | null;
  x: string | null;
  y: string | null;
  xSpec: DisplaySpec;
  ySpec: DisplaySpec;
  xRange: [number, number];
  yRange: [number, number];
  /** null の間は、前の絵を薄くして待つ。 */
  compKey: string | null;
}

interface Drawn {
  rank: Float32Array;
  bins: number;
  n: number;
  xr: [number, number];
  yr: [number, number];
  xSpec: DisplaySpec;
  ySpec: DisplaySpec;
}

function marks(spec: DisplaySpec, [lo, hi]: [number, number], size: number) {
  if (hi === lo) return [];
  return ticksForDisplayRange(spec as AxisSpec, lo, hi, size)
    .map((t) => ({ label: t.label, at: ((t.pos - lo) / (hi - lo)) * size }))
    .filter((t) => t.at >= -1 && t.at <= size + 1);
}

export default function MiniPlot(props: MiniPlotProps) {
  const { title, sampleId, gateId, x, y, compKey } = props;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** 図の一辺。置かれた幅いっぱいの正方形にする。 */
  const [side, setSide] = useState(0);
  const [data, setData] = useState<Drawn | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cmap = useDisplayStore((s) => s.plot.colormap);
  const reverse = useDisplayStore((s) => s.plot.colormapReverse);
  const background = useDisplayStore((s) => s.plot.background);
  const axes = JSON.stringify([props.xSpec, props.ySpec, props.xRange, props.yRange]);

  useEffect(() => {
    if (!sampleId || !x || !y || compKey === null) return;
    const stop = new AbortController();
    const [xSpec, ySpec, xRange, yRange] = JSON.parse(axes) as [
      DisplaySpec,
      DisplaySpec,
      [number, number],
      [number, number],
    ];
    setWaiting(true);
    api.plot
      .grid(
        {
          sample_id: sampleId,
          x: { channel: x, display: xSpec, range: xRange, range_space: "display" },
          y: { channel: y, display: ySpec, range: yRange, range_space: "display" },
          gate_id: gateId,
          ...gridDetail("density", false),
          comp_key: compKey,
        },
        { signal: stop.signal },
      )
      .then(async (res) => {
        const rank = await decodeRank(res.rank!);
        if (stop.signal.aborted) return;
        setData({ rank, bins: res.bins, n: res.n_events, xr: res.x_range, yr: res.y_range, xSpec, ySpec });
        setError(null);
      })
      .catch((e: unknown) => {
        const err = toAPIError(e);
        if (err.kind !== "aborted") setError(err.userMessage);
      })
      .finally(() => {
        if (!stop.signal.aborted) setWaiting(false);
      });
    return () => stop.abort();
  }, [sampleId, gateId, x, y, compKey, axes]);

  useLayoutEffect(() => {
    const el = boxRef.current!;
    const measure = () => setSide(Math.max(0, Math.floor(el.clientWidth) - LEFT - RIGHT));
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  // canvas は密度だけを描く。枠と目盛りは SVG（配色のトークンが使える）
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = side > 0 && canvas ? fitCanvas(canvas, side, side) : null;
    if (!canvas || !ctx) return;
    if (!data) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    paintDots(ctx, data.bins, [densityDots(data.rank, colormapLUT(cmap, reverse), data.n)]);
  }, [data, cmap, reverse, side]);

  const xt = useMemo(() => (data ? marks(data.xSpec, data.xr, side) : []), [data, side]);
  const yt = useMemo(() => (data ? marks(data.ySpec, data.yr, side) : []), [data, side]);

  return (
    <figure className={`cmini${waiting || compKey === null ? " waiting" : ""}`}>
      <figcaption>{title}</figcaption>
      <div ref={boxRef} className="cmini-box" style={{ height: TOP + side + BOTTOM }}>
        <canvas
          ref={canvasRef}
          style={{
            left: LEFT,
            top: TOP,
            width: side,
            height: side,
            background: data ? backgroundCss(background) : undefined,
          }}
        />
        <svg width={LEFT + side + RIGHT} height={TOP + side + BOTTOM} aria-hidden="true">
          <rect className="frame" x={LEFT - 0.5} y={TOP - 0.5} width={side + 1} height={side + 1} />
          {xt.map((t) => (
            <g key={t.label} transform={`translate(${LEFT + t.at} ${TOP + side})`}>
              <line y2={3} />
              <text y={14} textAnchor="middle">
                {t.label}
              </text>
            </g>
          ))}
          {yt.map((t) => (
            <g key={t.label} transform={`translate(${LEFT} ${TOP + side - t.at})`}>
              <line x2={-3} />
              <text x={-6} dominantBaseline="central" textAnchor="end">
                {t.label}
              </text>
            </g>
          ))}
        </svg>
        {error && <div className="cmini-err">{error}</div>}
      </div>
    </figure>
  );
}
