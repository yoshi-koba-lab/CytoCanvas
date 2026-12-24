/**
 * ワークシート。プロットのタイルを並べて、ゲートの階層をたどる図を作る。
 *
 * 整列しているときは、使える幅をちょうど埋める列の数で並べる。自由配置では、
 * 置いた場所と大きさをタイルごとに覚える。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { plotAxesOf } from "../../lib/channels.ts";
import { useCompStore } from "../../store/comp.ts";
import { styleOf, useDisplayStore, useSpecOf } from "../../store/display.ts";
import type { FigurePage } from "../../store/figure.ts";
import { refreshGateCountsIfStale } from "../../store/gateCounts.ts";
import { useGateStore } from "../../store/gates.ts";
import { useGateMaps } from "../../store/gateScope.ts";
import { useLayoutStore } from "../../store/layout.ts";
import {
  DEFAULT_TILE_W,
  MIN_TILE_W,
  emptyTile,
  flowOrder,
  placeFreeFrames,
} from "../../layout/tiles.ts";
import type { Tile, TileFrame } from "../../layout/tiles.ts";
import { planPlot } from "../../store/plotRequest.ts";
import type { PlotEnv } from "../../store/plotRequest.ts";
import { useRem } from "../../store/prefs.ts";
import { useSessionStore } from "../../store/session.ts";
import { revealTile, syncPlotToSelectedTile, useViewStore } from "../../store/view.ts";
import Icon from "../Icon.tsx";
import { gridFor, tileHeight } from "../plot/frame.ts";
import { LARGE_PX, usePlotData } from "../plot/usePlotData.ts";
import TileView from "./Tile.tsx";
import WorksheetBar from "./WorksheetBar.tsx";
import { useTileDrag } from "./useTileDrag.ts";

const GAP = 8;
/** 自由配置で、置いたことのないタイルを並べる間隔。 */
const FREE_GAP = 12;

export default function Worksheet({ shown }: { shown: boolean }) {
  const tiles = useLayoutStore((s) => s.tiles);
  const auto = useLayoutStore((s) => s.autoArrange);
  const tileSize = useLayoutStore((s) => s.tileSize);
  const selectedId = useLayoutStore((s) => s.selectedId);
  const { addTile, replaceTiles, setAutoArrange, resolveColsHint } = useLayoutStore.getState();
  const samples = useSessionStore((s) => s.samples);
  const activeId = useSessionStore((s) => s.activeSampleId);
  const gates = useGateStore((s) => s.gates);
  const gatesOf = useGateMaps();
  const compKey = useCompStore((s) => s.compKey);
  const rem = useRem();

  // ---- 広さと、1枚の大きさ
  const scroller = useRef<HTMLDivElement | null>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => {
      const cs = getComputedStyle(el);
      const width = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const height = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      // 隠れている間（幅 0）は、前の大きさのまま
      if (width <= 0) return;
      resolveColsHint({ width, gap: GAP });
      setRoom((r) => (r.width === width && r.height === height ? r : { width, height }));
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [resolveColsHint]);
  const [trial, setTrial] = useState<number | null>(null);
  const arrange = useCallback(
    (want: number, n = 0) =>
      gridFor({ ...room, gap: GAP, want, min: Math.round((MIN_TILE_W * rem) / 16), rem, n }),
    [room, rem],
  );
  // 大きさを決めていなければ、枚数が少ないうちは画面いっぱいに使う
  const { cols, width } = trial === null && tileSize === DEFAULT_TILE_W
    ? arrange(tileSize, tiles.length)
    : arrange(trial ?? tileSize);
  const size = useMemo(() => ({ w: width, h: tileHeight(width, rem) }), [width, rem]);
  const frames = useMemo(
    () => (auto ? {} : placeFreeFrames(tiles, { ...size, gap: FREE_GAP, cols })),
    [auto, tiles, size, cols],
  );
  const frameOf = (t: Tile): TileFrame => frames[t.id] ?? { x: 0, y: 0, ...size };

  // ---- 絵
  const specOf = useSpecOf();
  const fixedRanges = useDisplayStore((s) => s.fixedRanges);
  const histBins = useDisplayStore((s) => s.plot.histBins);
  const style = useDisplayStore((s) => styleOf(s.plot));
  const env = useMemo<PlotEnv>(
    () => ({ specOf, fixedRanges, compKey, histBins, style }),
    [specOf, fixedRanges, compKey, histBins, style],
  );
  const plans = useMemo(() => {
    return tiles.map((t) => planPlot(
      t, t.sampleId ?? activeId, env, samples, gatesOf, (auto ? size.w : (t.freeW ?? size.w)) > LARGE_PX,
    ));
  }, [tiles, activeId, env, samples, gatesOf, auto, size.w]);
  // 隠れている間は取りに行かない
  const wanted = useRef(plans);
  if (shown) wanted.current = plans;
  const data = usePlotData(wanted.current);

  useEffect(() => refreshGateCountsIfStale(), [gates, samples, compKey]);
  // 右のパネルや書き出しは、選んだタイルの軸と母集団を見る
  const selected = tiles.find((t) => t.id === selectedId) ?? null;
  useEffect(() => {
    if (shown) syncPlotToSelectedTile();
  }, [shown, selected]);

  // ---- 足したタイルが見えるところまで送る
  const reveal = useViewStore((s) => s.reveal);
  useEffect(() => {
    if (!reveal || !shown) return;
    scroller.current?.querySelector(`[data-tile-id="${reveal}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    useViewStore.setState({ reveal: null });
  }, [reveal, shown]);

  const firstAxes = () => {
    const [x, y] = plotAxesOf(samples.find((s) => s.sample_id === activeId) ?? null);
    return { xChannel: x, yChannel: y };
  };
  const onAdd = () => {
    const { sampleId = null, gateId = null, xChannel, yChannel, mode = "density" } = selected ?? {};
    const axes = xChannel ? { xChannel, yChannel: yChannel ?? null } : firstAxes();
    revealTile(addTile({ sampleId, gateId, mode, ...axes }, selected?.id ?? null));
  };
  const onReset = () => replaceTiles([emptyTile(firstAxes())]);

  const onArrange = (on: boolean) => {
    if (on === auto) return;
    const at: Record<string, TileFrame> = {};
    if (!on) {
      // 見えているとおりの位置から始める
      for (const el of scroller.current?.querySelectorAll<HTMLElement>("[data-tile-id]") ?? []) {
        at[el.dataset.tileId!] = { x: el.offsetLeft, y: el.offsetTop, ...size };
      }
    }
    setAutoArrange(on, on ? undefined : at);
  };

  const drag = useTileDrag({
    scroller, auto, frameOf, size, onTrial: setTrial, fit: (w) => arrange(w).width,
  });
  const latest = useRef(drag);
  latest.current = drag;
  const onHead = useCallback((e: React.MouseEvent, t: Tile) => latest.current.onHead(e, t), []);
  const onCorner = useCallback((e: React.MouseEvent, t: Tile) => latest.current.onCorner(e, t), []);

  const page = (): FigurePage => ({
    ...(auto ? { tiles, cols: Math.min(cols, Math.max(1, tiles.length)) } : flowOrder(tiles, frames)),
    sampleId: activeId,
  });

  const right = Math.max(0, ...Object.values(frames).map((f) => f.x + f.w));
  const bottom = Math.max(0, ...Object.values(frames).map((f) => f.y + f.h));
  return (
    <div className="ws">
      {shown && <WorksheetBar page={page} onArrange={onArrange} onAdd={onAdd} onReset={onReset} />}
      <div className="ws-scroll" ref={scroller}>
        <div
          className={auto ? "ws-grid" : "ws-free"}
          style={auto
            ? { gridTemplateColumns: `repeat(${cols}, ${size.w}px)`, gridAutoRows: size.h, gap: GAP }
            : { width: right + FREE_GAP, height: bottom + FREE_GAP }}
        >
          {room.width > 0 && tiles.map((t) => {
            const f = auto ? null : frameOf(t);
            return (
              <TileView
                key={t.id} tile={t} env={env} data={data[t.id]}
                selected={t.id === selectedId} moving={drag.moving === t.id}
                drop={drag.drop?.id !== t.id ? null : drag.drop.after ? "after" : "before"}
                left={f?.x} top={f?.y} width={f?.w} height={f?.h}
                onHead={onHead} onCorner={onCorner}
              />
            );
          })}
        </div>
        {!tiles.length && (
          <button type="button" className="ws-empty" onClick={onAdd}>
            <Icon name="add" size={20} />
            タイルを置く
          </button>
        )}
      </div>
    </div>
  );
}
