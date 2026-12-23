/** ヒートマップの上の操作：値を見る、行（集団）を選ぶ・開く・メニューを出す。 */
import { useMemo, useState } from "react";
import { heatAt, heatShape, shareOf } from "../../layout/heat.ts";
import type { HeatPicture } from "../../layout/heat.ts";
import type { HeatResponse } from "../../api/types.ts";
import { buildAxisTransform } from "../../render/axis.ts";
import type { AxisSpec } from "../../render/axis.ts";
import { formatDataValue } from "../../lib/ranges.ts";
import { useGateStore } from "../../store/gates.ts";
import type { Overlay } from "../../store/plotRequest.ts";
import { openPopulation } from "../../store/view.ts";
import GateMenu from "../gates/GateMenu.tsx";

export interface HeatLayerProps {
  picture: HeatPicture;
  data: HeatResponse;
  columns: NonNullable<Overlay["heat"]>["columns"];
  side: number;
  sampleId: string | null;
  labelOf: (channel: string) => string;
}

export default function HeatLayer({ picture, data, columns, side, sampleId, labelOf }: HeatLayerProps) {
  const shape = useMemo(() => heatShape(picture, side), [picture, side]);
  const selected = useGateStore((s) => s.selectedGateId);
  const [over, setOver] = useState<{ row: number; col: number | null } | null>(null);
  const [menu, setMenu] = useState<{ gateId: string; x: number; y: number } | null>(null);

  const at = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return heatAt(picture, shape, e.clientX - r.left, e.clientY - r.top);
  };
  const row = over && picture.rows[over.row];
  const column = over?.col != null ? columns[over.col] : undefined;
  const value = row && over?.col != null
    ? data.rows.find((r) => r.gate_id === row.id)?.values[over.col]
    : null;
  const chosen = picture.rows.findIndex((r) => r.id === selected);
  const { left, top, w, h } = shape;
  const x = left + ((over?.col ?? 0) + 0.5) * w;
  const y = top + ((over?.row ?? 0) + 1) * h;
  const flip = x > side * 0.55;
  return (
    <div
      className="heat"
      onMouseMove={(e) => setOver(e.buttons ? null : at(e))}
      onMouseLeave={() => setOver(null)}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation(); // 囲んで拡大はしない
        useGateStore.getState().select(picture.rows[at(e)?.row ?? -1]?.id ?? null);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        const hit = at(e);
        if (hit) openPopulation(picture.rows[hit.row]!.id, null);
      }}
      onContextMenu={(e) => {
        const hit = at(e);
        if (!hit) return;
        e.preventDefault();
        setOver(null);
        setMenu({ gateId: picture.rows[hit.row]!.id, x: e.clientX, y: e.clientY });
      }}
    >
      <svg width={side} height={side}>
        {chosen >= 0 && (
          <rect className="heat-row" x={left} y={top + chosen * h} width={w * picture.columns.length} height={h} />
        )}
        {over?.col != null && <rect className="heat-cell" x={left + over.col * w} y={top + over.row * h} width={w} height={h} />}
      </svg>
      {row && (
        <div
          className={flip ? "cellhover flip" : "cellhover"} role="tooltip"
          style={{ left: x, top: y + 4 > side - 24 ? y - h - 24 : y + 4 }}
        >
          <span className="plate-tip">
            <b>{row.name}</b>
            {column
              ? <>{labelOf(column.channel)} <span className="mono">{value == null ? "—" : formatDataValue(buildAxisTransform(column.spec as AxisSpec).inverse(value))}</span></>
              : `${row.n.toLocaleString()} 個 · ${shareOf(picture, row)}`}
          </span>
        </div>
      )}
      {menu && <GateMenu gateId={menu.gateId} sampleId={sampleId} at={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}
