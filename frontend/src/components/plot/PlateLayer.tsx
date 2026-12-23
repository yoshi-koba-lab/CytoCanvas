/** プレートの上の操作：ウェルを選ぶ（クリック・⌘・⇧・囲む・行や列の名前）、ウェルの中の細胞を見る。 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { DisplaySpec, ImageChannelDisplay } from "../../api/types.ts";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import { plateShape, spanAt, spanOf, wellCenter, wellName, wellsIn, wellsName } from "../../layout/plate.ts";
import type { Span } from "../../layout/plate.ts";
import type { CellPlanes } from "../../render/cellImage.ts";
import type { PlateData } from "../../render/plotData.ts";
import { buildAxisTransform } from "../../render/axis.ts";
import type { AxisSpec } from "../../render/axis.ts";
import { formatDataValue } from "../../lib/ranges.ts";
import { cellCache, useImagesStore } from "../../store/images.ts";
import { clearPicked, gatePicked, pick, usePickedOf } from "../../store/picked.ts";
import CellImageView from "../images/CellImageView.tsx";

const NONE: ImageChannelDisplay[] = [];

export interface PlateLayerProps {
  plate: PlateData;
  side: number;
  sampleId: string;
  gateId: string | null;
  spec: DisplaySpec;
  /** 選択中のプロットか。「集団にする」を出す。 */
  active: boolean;
}

export default function PlateLayer({ plate, side, sampleId, gateId, spec, active }: PlateLayerProps) {
  const { rows, cols, events } = plate;
  const shape = useMemo(() => plateShape(rows, cols, side), [rows, cols, side]);
  const picked = usePickedOf(sampleId);
  const chosen = useMemo(
    () => (picked ? events.flatMap((e, well) => (e.some((i) => picked.events.has(i)) ? [well] : [])) : []),
    [events, picked],
  );
  const [sweep, setSweep] = useState<Span | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const anchor = useRef<Span | null>(null);
  const drag = useRef<DragSession | null>(null);
  useEffect(() => () => drag.current?.stop(), []);

  const box = useRef<HTMLDivElement | null>(null);
  const at = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect();
    return spanAt(shape, e.clientX - r.left, e.clientY - r.top);
  };
  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // 囲んで拡大はしない
    const [first, more, range] = [at(e), e.metaKey || e.ctrlKey, e.shiftKey];
    if (!first) {
      if (!more && !range) clearPicked();
      return;
    }
    const from = range ? (anchor.current ?? first) : first;
    let span = spanOf(from, first);
    setSweep(span);
    drag.current = beginDrag({
      onMove: (ev) => {
        const here = at(ev);
        if (here) setSweep((span = spanOf(from, here)));
      },
      onEnd: (_, canceled) => {
        setSweep(null);
        if (canceled) return;
        anchor.current = from;
        pick(sampleId, gateId, wellsIn(span, cols).flatMap((w) => events[w]!), more ? "toggle" : "only");
      },
    });
  };
  const onMove = (e: React.MouseEvent) => {
    const s = e.buttons ? null : at(e);
    setOver(s && s.r0 === s.r1 && s.c0 === s.c1 ? s.r0 * cols + s.c0 : null);
  };

  const ring = (well: number, name: string) => {
    const [cx, cy] = wellCenter(shape, well);
    return <circle key={well} className={name} cx={cx} cy={cy} r={shape.r + 1.5} />;
  };
  return (
    <div
      ref={box} className="plate" onMouseDown={onDown} onMouseMove={onMove} onMouseLeave={() => setOver(null)}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <svg width={side} height={side}>
        {chosen.map((w) => ring(w, "plate-ring"))}
        {sweep && wellsIn(sweep, cols).map((w) => ring(w, "plate-ring sweep"))}
      </svg>
      {over !== null && !sweep && <WellTip key={over} plate={plate} well={over} side={side} sampleId={sampleId} spec={spec} />}
      {active && picked && chosen.length > 0 && (
        <button
          type="button" className="sm plate-make" style={{ bottom: shape.strip.h + 6 }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => void gatePicked(wellsName(chosen, cols) ?? undefined)}
        >
          {picked.events.size.toLocaleString()} 個を集団にする
        </button>
      )}
    </div>
  );
}

/** カーソルの下のウェル：名前・細胞の数・値と、あれば細胞の画像。 */
function WellTip({ plate, well, side, sampleId, spec }: {
  plate: PlateData; well: number; side: number; sampleId: string; spec: DisplaySpec;
}) {
  const status = useImagesStore((s) => s.status[sampleId]);
  const displays = useImagesStore((s) => s.display[sampleId]) ?? NONE;
  const [cell, setCell] = useState<CellPlanes | null>(null);
  const [event] = plate.events[well]!;
  const path = status?.available ? status.path : null;
  useEffect(() => {
    if (!path || event === undefined) return;
    let alive = true;
    void cellCache.get(sampleId, path, [event]).then((m) => alive && setCell(m.get(event) ?? null), () => undefined);
    return () => {
      alive = false;
    };
  }, [sampleId, path, event]);

  const shape = plateShape(plate.rows, plate.cols, side);
  const [x, y] = wellCenter(shape, well);
  const [n, v] = [plate.events[well]!.length, plate.values[well]];
  const flip = x > side * 0.6;
  return (
    <div
      className={flip ? "cellhover flip" : "cellhover"} role="tooltip"
      style={{ left: x + (flip ? -1 : 1) * (shape.r + 6), top: Math.max(0, y - 14) }}
    >
      {cell && status && <CellImageView cell={cell} displays={displays} scale={status.scale} view="composite" height={88} />}
      <span className="plate-tip">
        <b>{wellName(well, plate.cols)}</b>
        {n || !plate.sorted[well] ? `${n.toLocaleString()} 個` : "この集団の外"}
        {v != null && <span className="mono">{formatDataValue(buildAxisTransform(spec as AxisSpec).inverse(v))}</span>}
      </span>
    </div>
  );
}
