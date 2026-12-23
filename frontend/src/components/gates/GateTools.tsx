/** ゲートを引く道具と、補正ドラッグの切り替え。キーもここで受ける。 */
import { useEffect } from "react";
import { useCompDragMode } from "../../store/comp.ts";
import { removeGate, useGateEditStore } from "../../store/gateEdit.ts";
import type { GateTool } from "../../store/gateEdit.ts";
import { useGateStore } from "../../store/gates.ts";
import { isTypingTarget } from "../../store/history.ts";
import Icon from "../Icon.tsx";
import type { IconName } from "../Icon.tsx";

export const GATE_TOOLS: { id: GateTool; label: string; icon: IconName; key: string }[] = [
  { id: "select", label: "選択", icon: "pointer", key: "V" },
  { id: "rect", label: "長方形", icon: "rect", key: "R" },
  { id: "polygon", label: "多角形", icon: "polygon", key: "P" },
  { id: "ellipse", label: "楕円", icon: "ellipse", key: "E" },
  { id: "quadrant", label: "四分割", icon: "quadrant", key: "Q" },
  { id: "interval", label: "区間", icon: "range", key: "I" },
  { id: "auto", label: "自動で囲む", icon: "wand", key: "A" },
];

export default function GateTools() {
  const tool = useGateEditStore((s) => s.tool);
  const compDrag = useCompDragMode((s) => s.enabled);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (isTypingTarget(ev.target) || document.querySelector(".modal-back, .menu")) return;
      const comp = useCompDragMode.getState();
      const edit = useGateEditStore.getState();
      const { gates, selectedGateId, select } = useGateStore.getState();
      const selected = gates.find((g) => g.id === selectedGateId);

      if (ev.key === "Escape") {
        // 新しく始めたものから順に抜ける
        if (comp.enabled) comp.setEnabled(false);
        else if (edit.tool !== "select") edit.setTool("select");
        else if (selected) select(null);
        else return;
      } else if (comp.enabled) {
        return;
      } else if (ev.key === "Delete" || ev.key === "Backspace") {
        if (!selected) return;
        void removeGate(selected);
      } else {
        const t = GATE_TOOLS.find((x) => x.key === ev.key.toUpperCase());
        if (!t) return;
        edit.setTool(t.id);
      }
      ev.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="btn-group gate-tools">
      {GATE_TOOLS.map((t) => (
        <button
          key={t.id}
          type="button"
          className="icon sm"
          aria-pressed={tool === t.id && !compDrag}
          aria-label={t.label}
          title={`${t.label}（${t.key}）`}
          onClick={() => {
            useCompDragMode.getState().setEnabled(false);
            useGateEditStore.getState().setTool(t.id);
          }}
        >
          <Icon name={t.icon} size={14} />
        </button>
      ))}
      <button
        type="button"
        className="icon sm comp-tool"
        aria-pressed={compDrag}
        aria-label="補正をドラッグで合わせる"
        title="補正をドラッグで合わせる"
        onClick={() => {
          useGateEditStore.getState().setTool("select");
          useCompDragMode.getState().toggle();
        }}
      >
        <Icon name="comp" size={14} />
      </button>
    </div>
  );
}
