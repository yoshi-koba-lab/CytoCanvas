/**
 * プロットの上の細胞：カーソルの下の細胞の画像と、一覧やプレートで選んだ細胞の印。
 *
 * 絵はビンの集計なので、どの細胞かはサーバに聞く（画像のある細胞のうち、画素で測って
 * いちばん近いもの）。カーソルが止まってから1回だけ聞き、古い応答は捨てる。
 */
import { useEffect, useMemo, useState } from "react";
import api from "../../api/client.ts";
import type { AxisRequest, ImageChannelDisplay } from "../../api/types.ts";
import { LatestRequest, isAbort } from "../../lib/latest.ts";
import type { CellPlanes } from "../../render/cellImage.ts";
import { useCompStore } from "../../store/comp.ts";
import { cellCache, useImagesStore } from "../../store/images.ts";
import { usePickedOf } from "../../store/picked.ts";
import CellImageView from "../images/CellImageView.tsx";

type Range = [number, number];

interface Common {
  sampleId: string | null;
  /** 描く面の一辺（px）。 */
  side: number;
  /** サーバに渡す軸と、いま見えている範囲。 */
  x: AxisRequest;
  xRange: Range;
  yRange: Range;
}

const NONE: ImageChannelDisplay[] = [];
const REST_MS = 60;
const REACH_PX = 12;

const toPx = (v: number, [lo, hi]: Range, side: number) => ((v - lo) / (hi - lo)) * side;

export function CellHover(p: Common & { area: HTMLElement | null; gateId: string | null; y: AxisRequest }) {
  const { area, sampleId, gateId, side, x, y, xRange, yRange } = p;
  const status = useImagesStore((s) => (sampleId ? s.status[sampleId] : undefined));
  const displays = useImagesStore((s) => (sampleId ? s.display[sampleId] : undefined)) ?? NONE;
  const on = useImagesStore((s) => s.hover);
  const compKey = useCompStore((s) => s.compKey);
  const [hit, setHit] = useState<{ event: number; x: number; y: number; cell: CellPlanes | null } | null>(null);
  const latest = useMemo(() => new LatestRequest(), []);
  useEffect(() => () => latest.dispose(), [latest]);

  const path = on && status?.available ? status.path : null;
  const [x0, x1] = xRange;
  const [y0, y1] = yRange;
  useEffect(() => {
    if (!area || !path || !sampleId || !(x1 > x0) || !(y1 > y0)) return;
    let timer = 0;
    const look = async (px: number, py: number) => {
      const run = latest.run();
      try {
        const near = await api.images.nearest({
          sample_id: sampleId, gate_id: gateId, comp_key: compKey, x, y,
          point: [x0 + (px / side) * (x1 - x0), y1 - (py / side) * (y1 - y0)],
          px_per_unit: [side / (x1 - x0), side / (y1 - y0)],
          radius_px: REACH_PX,
        }, { signal: run.signal });
        if (near.event == null || near.x == null || near.y == null) {
          run.commit(() => setHit(null));
          return;
        }
        const found = {
          event: near.event, x: toPx(near.x, [x0, x1], side), y: side - toPx(near.y, [y0, y1], side),
        };
        run.commit(() => setHit({ ...found, cell: null }));
        const cells = await cellCache.get(sampleId, path, [found.event]);
        run.commit(() => setHit({ ...found, cell: cells.get(found.event) ?? null }));
      } catch (e) {
        if (!isAbort(e)) run.commit(() => setHit(null));
      }
    };
    const leave = () => {
      window.clearTimeout(timer);
      setHit(null);
    };
    const move = (e: MouseEvent) => {
      window.clearTimeout(timer);
      const r = area.getBoundingClientRect();
      const [px, py] = [e.clientX - r.left, e.clientY - r.top];
      if (e.buttons || px < 0 || py < 0 || px > side || py > side) return setHit(null);
      timer = window.setTimeout(() => void look(px, py), REST_MS);
    };
    area.addEventListener("mousemove", move);
    area.addEventListener("mouseleave", leave);
    area.addEventListener("mousedown", leave);
    return () => {
      leave();
      area.removeEventListener("mousemove", move);
      area.removeEventListener("mouseleave", leave);
      area.removeEventListener("mousedown", leave);
    };
  }, [area, path, sampleId, gateId, compKey, x, y, x0, x1, y0, y1, side, latest]);

  if (!hit || !path || !status) return null;
  const flip = hit.x > side * 0.62;
  return (
    <>
      <span className="cellhover-ring" style={{ left: hit.x, top: hit.y }} />
      <div
        className={flip ? "cellhover flip" : "cellhover"}
        style={{ left: hit.x + (flip ? -14 : 14), top: Math.max(0, hit.y - 56) }}
        role="tooltip"
      >
        {hit.cell ? (
          <CellImageView cell={hit.cell} displays={displays} scale={status.scale} view="composite" height={88} />
        ) : (
          <span className="cellhover-wait"><span className="spinner" aria-hidden="true" /></span>
        )}
        <span className="cellhover-id mono">
          #{hit.event}{status.approximate ? " ・近似" : ""}
        </span>
      </div>
    </>
  );
}

/** 印を付ける細胞の数の上限（サーバの上限と同じ）。 */
const MOST = 5000;

/** 選んだ細胞の場所。最後に選んだ1つは十字、ほかは点。`y` が null（ヒストグラム）なら縦線。 */
export function CellMark(p: Common & { y: AxisRequest | null }) {
  const { sampleId, side, x, y, xRange, yRange } = p;
  const picked = usePickedOf(sampleId);
  const compKey = useCompStore((s) => s.compKey);
  const [points, setPoints] = useState<{ event: number; x: number | null; y: number | null }[]>([]);

  useEffect(() => {
    if (!picked || !sampleId) return;
    const ctrl = new AbortController();
    const { last } = picked;
    const events = [last, ...[...picked.events].filter((e) => e !== last).slice(0, MOST - 1)];
    api.images
      .locate({ sample_id: sampleId, comp_key: compKey, x, y, events }, { signal: ctrl.signal })
      .then((r) => setPoints(r.points))
      .catch((e) => {
        if (!isAbort(e)) setPoints([]);
      });
    return () => {
      ctrl.abort();
      setPoints([]);
    };
  }, [picked, sampleId, compKey, x, y]);

  const inside = (v: number) => v >= 0 && v <= side;
  const seen = points.flatMap((q) => {
    if (q.x == null) return [];
    const px = toPx(q.x, xRange, side);
    const py = !y ? side : q.y == null ? NaN : side - toPx(q.y, yRange, side);
    return inside(px) && inside(py) ? [{ event: q.event, px, py }] : [];
  });
  if (!seen.length || !picked) return null;
  const main = seen.find((q) => q.event === picked.last);
  const rest = seen.filter((q) => q !== main);
  // 点は、長さの無い線の丸い端で描く（数千個でも、要素は2つで済む）
  const dots = rest.map(({ px, py }) => `M${px.toFixed(1)} ${py.toFixed(1)}${y ? "h0" : "v-7"}`).join("");
  return (
    <g className="cellmark">
      {dots && <path d={dots} className={y ? "cellmark-dots halo" : "cellmark-rug halo"} />}
      {dots && <path d={dots} className={y ? "cellmark-dots" : "cellmark-rug"} />}
      {main && !y && <line x1={main.px} x2={main.px} y1={0} y2={side} />}
      {main && y && (
        <g transform={`translate(${main.px} ${main.py})`}>
          <circle r={8} className="cellmark-halo" />
          <circle r={8} />
          <path d="M-14 0h4M10 0h4M0 -14v4M0 10v4" />
        </g>
      )}
    </g>
  );
}
