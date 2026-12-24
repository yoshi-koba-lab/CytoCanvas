/** 立体の図の、ゲートの割合と名前。置き場所は layout/reliefLabels.ts、書き出しも同じ見た目。 */
import type { ReliefLabel } from "../../layout/reliefLabels.ts";
import { FONT_STACK } from "../../layout/painter.ts";
import { rgbHex } from "../../render/oklch.ts";
import type { Paper } from "../../render/relief/look.ts";

export interface ReliefLabelsProps {
  labels: readonly ReliefLabel[];
  paper: Paper;
  colorOf: (id: string) => string;
  /** 選んでいるか、薄くするか。 */
  lookOf: (id: string) => { sel: boolean; opacity: number };
  /** 場所が毎コマ変わる（移る動きを付けない）。 */
  moving?: boolean;
}

export default function ReliefLabels({ labels, paper, colorOf, lookOf, moving }: ReliefLabelsProps) {
  return (
    <g className={moving ? "relief-labels moving" : "relief-labels"} fontFamily={FONT_STACK}>
      {labels.map(({ id, pole }) => pole && (
        <g key={id} className="relief-pole" stroke={paper.ink} opacity={lookOf(id).opacity}>
          <line x1={pole.x} y1={pole.from} x2={pole.x} y2={pole.to} />
          <circle cx={pole.x} cy={pole.from} r={2.4} fill={rgbHex(paper.board)} />
        </g>
      ))}
      {labels.map((l) => {
        const { sel, opacity } = lookOf(l.id);
        const words = l.parts.map((part) => (
          <tspan
            key={part.what} className={part.what} dx={part.gap} fontSize={part.size}
            fill={part.what === "name" ? colorOf(l.id) : part.what === "count" ? paper.soft : paper.ink}
          >
            {part.text}
          </tspan>
        ));
        return (
          <g
            key={l.id} className={sel ? "gate-label relief sel" : "gate-label relief"}
            style={{ transform: `translate(${l.x}px, ${l.y}px)` }} opacity={opacity}
          >
            <text className="halo" stroke={paper.halo.color} strokeOpacity={paper.halo.alpha} strokeWidth={l.size / 5.6} aria-hidden="true">
              {words}
            </text>
            <text>{words}</text>
          </g>
        );
      })}
    </g>
  );
}
