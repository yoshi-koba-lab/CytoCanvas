/** 母集団（ゲート）を木から選ぶ一覧。 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { ROOT_LABEL, gateColorOf, gateRows } from "../../lib/gates.ts";
import { gateApplies, useGateStore } from "../../store/gates.ts";
import { useGatesFor } from "../../store/gateScope.ts";
import { useMenuKeys } from "../Menu.tsx";
import { usePopover } from "../usePopover.ts";

export interface PopulationPickerProps {
  at: { x: number; y: number };
  current: string | null;
  sampleId: string | null;
  onPick: (gateId: string | null) => void;
  onClose: () => void;
}

export default function PopulationPicker({ at, current, sampleId, onPick, onClose }: PopulationPickerProps) {
  const gates = useGatesFor(sampleId);
  const counts = useGateStore((s) => (sampleId ? s.counts[sampleId] : undefined));
  const { ref, pos } = usePopover(at, onClose, "[data-population-pick]");
  useMenuKeys(ref, true, onClose);
  useEffect(() => {
    ref.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [ref]);

  const row = (id: string | null, name: string, depth: number, color: string | null, note: string) => (
    <button
      key={id ?? ""}
      type="button"
      role="option"
      aria-selected={id === current}
      className={id === current ? "menu-item on" : "menu-item"}
      style={{ paddingLeft: `${0.5 + depth * 0.75}rem` }}
      onClick={() => {
        onClose();
        if (id !== current) onPick(id);
      }}
    >
      <i className="gate-dot" style={color ? { background: color } : undefined} />
      <span className="menu-label truncate">{name}</span>
      <span className="menu-note mono">{note}</span>
    </button>
  );
  return createPortal(
    <div ref={ref} className="menu pop" role="listbox" aria-label="母集団" style={pos}>
      {row(null, ROOT_LABEL, 0, null, "")}
      {gateRows(gates.filter((g) => gateApplies(g, sampleId))).map(({ gate, depth }) => {
        const c = counts?.[gate.id];
        return row(gate.id, gate.name, depth + 1, gateColorOf(gate, gates), c ? `${c.pct_parent.toFixed(1)}%` : "");
      })}
    </div>,
    document.body,
  );
}
