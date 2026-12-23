/** 当てはめの基準の山（G1、0 世代）の位置。横に動かして決める。 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { DisplaySpec } from "../../api/types.ts";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import { FITS } from "../../lib/fit.ts";
import type { FitKind } from "../../lib/fit.ts";
import { buildAxisTransform } from "../../render/axis.ts";
import type { AxisSpec } from "../../render/axis.ts";

export interface FitMarkProps {
  kind: FitKind;
  /** いまの位置（データの値）。見つからなかったときは null。 */
  at: number | null;
  spec: DisplaySpec;
  /** 見えている範囲（display）。 */
  range: [number, number];
  side: number;
  /** 黒い背景の図か。 */
  dark: boolean;
  onMove: (at: number) => void;
}

/** つかめる幅（px）。 */
const GRAB = 11;

export default function FitMark({ kind, at, spec, range: [lo, hi], side, dark, onMove }: FitMarkProps) {
  const axis = useMemo(() => buildAxisTransform(spec as AxisSpec), [spec]);
  /** 動かしている間の位置（図の左端から）。 */
  const [live, setLive] = useState<number | null>(null);
  const drag = useRef<DragSession | null>(null);
  useEffect(() => () => drag.current?.stop(), []);
  // 見つからなかったときは、真ん中に出しておく
  const x = live ?? (at === null ? side / 2 : ((axis.transform(at) - lo) / (hi - lo)) * side);
  if (!(x >= 0 && x <= side)) return null;
  return (
    <g
      className={`fit-mark${dark ? " dark" : ""}${live === null ? "" : " on"}`} transform={`translate(${x} 0)`}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const from = e.clientX - x;
        const place = (ev: MouseEvent) => Math.min(side, Math.max(0, ev.clientX - from));
        drag.current = beginDrag({
          onMove: (ev) => setLive(place(ev)),
          onEnd: (ev, canceled) => {
            setLive(null);
            if (canceled || !ev) return;
            const to = place(ev);
            const v = axis.inverse(lo + (to / side) * (hi - lo));
            if (Math.abs(to - x) >= 1 && v > 0) onMove(v);
          },
        });
      }}
    >
      <title>{FITS[kind].anchor}</title>
      <line y2={side} />
      <path d={`M-5.5 ${side}h11l-5.5 -8z`} />
      <rect x={-GRAB / 2} width={GRAB} height={side} />
    </g>
  );
}
