/** 軸に沿った細いバー。端のつまみを動かすと、軸の最大値が変わる。 */
import { useEffect, useRef } from "react";
import type { DisplaySpec } from "../../api/types.ts";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import { axisKnobFrac, axisRangeAfterDrag } from "../../lib/ranges.ts";
import type { AxisKey } from "../../store/display.ts";

export interface AxisBarProps {
  axis: AxisKey;
  spec: DisplaySpec;
  /** 止まっているときの範囲。 */
  range: [number, number];
  /** 動かしている途中の範囲。 */
  live: [number, number] | null;
  length: number;
  knob: number;
  label: string;
  /** 途中の範囲（離したら null）。 */
  onLive: (range: [number, number] | null) => void;
  /** 決まった範囲。離したときに1回だけ。 */
  onChange: (range: [number, number]) => void;
}

export default function AxisBar(p: AxisBarProps) {
  const { axis, spec, range, live, length, knob } = p;
  const upright = axis === "y";
  const drag = useRef<DragSession | null>(null);
  useEffect(() => () => drag.current?.stop(), []);

  const moved = (px: number) => axisRangeAfterDrag({ spec, start: range, deltaPx: px, lengthPx: length });
  const along = (e: { clientX: number; clientY: number }) => (upright ? -e.clientY : e.clientX);

  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const from = along(e);
    const cursor = `axis-dragging-${axis}`;
    document.body.classList.add(cursor);
    drag.current = beginDrag({
      onMove: (ev) => p.onLive(moved(along(ev) - from)),
      onEnd: (ev, canceled) => {
        document.body.classList.remove(cursor);
        const next = ev && !canceled ? moved(along(ev) - from) : range;
        if (Math.abs(next[1] - range[1]) > 1e-12) p.onChange(next);
        p.onLive(null);
      },
    });
  };
  const onKey = (e: React.KeyboardEvent) => {
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (!step || upright !== (e.key === "ArrowUp" || e.key === "ArrowDown")) return;
    e.preventDefault();
    e.stopPropagation();
    p.onChange(moved((step * length * (e.shiftKey ? 10 : 1)) / 20));
  };

  const at = Math.max(0, Math.min(length - knob, axisKnobFrac(range, live) * length - knob / 2));
  return (
    <div
      className={live ? "axis-bar on" : "axis-bar"}
      data-axis-rail={axis}
      role="slider"
      tabIndex={0}
      aria-label={p.label}
      aria-orientation={upright ? "vertical" : "horizontal"}
      aria-valuenow={Number((live ?? range)[1].toFixed(4))}
      onMouseDown={onDown}
      onKeyDown={onKey}
    >
      <i />
      <b style={upright ? { bottom: at, height: knob } : { left: at, width: knob }} />
    </div>
  );
}
