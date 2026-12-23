/** 陰性コントロール（未染色・FMO など）で何 % が陽性になるかから、ゲートの位置を決める。 */
import { useState } from "react";
import type { Gate } from "../../api/types.ts";
import { isUnstained, tubeName } from "../../lib/controls.ts";
import { gateFromControl } from "../../store/autoGate.ts";
import { channelLabel } from "../../store/labels.ts";
import { useSessionStore } from "../../store/session.ts";

const PERCENTS = [0.1, 0.5, 1, 2, 5];
/** 続けて何枚も決めるので、前に選んだものから始める。 */
let last = { controlId: "", percent: 1 };

export default function ControlForm({ gate, sampleId, onDone }: {
  gate: Gate; sampleId: string; onDone: () => void;
}) {
  const samples = useSessionStore((s) => s.samples);
  const axes = gate.channels ?? [];
  const able = samples.filter((s) => axes.every((c) => s.channels.some((q) => q.name === c)));
  const [controlId, setControl] = useState(() => (
    able.find((s) => s.sample_id === last.controlId) ?? able.find(isUnstained) ??
    able.find((s) => s.sample_id !== sampleId) ?? able[0]
  )?.sample_id ?? "");
  const [percent, setPercent] = useState(last.percent);
  const [channels, setChannels] = useState(axes);

  return (
    <form
      className="gate-menu-form"
      onSubmit={(e) => {
        e.preventDefault();
        last = { controlId, percent };
        onDone();
        void gateFromControl(gate, sampleId, { controlId, percent, channels });
      }}
    >
      <label className="gate-menu-pick">
        <span>コントロール</span>
        <select value={controlId} autoFocus onChange={(e) => setControl(e.target.value)}>
          {able.map((s) => <option key={s.sample_id} value={s.sample_id}>{tubeName(s)}</option>)}
        </select>
      </label>
      <label className="gate-menu-pick">
        <span>陽性の割合</span>
        <select value={percent} onChange={(e) => setPercent(Number(e.target.value))}>
          {PERCENTS.map((p) => <option key={p} value={p}>{p} %</option>)}
        </select>
      </label>
      {axes.length > 1 && axes.map((c) => (
        <label key={c} className="menu-item look-check">
          <input
            type="checkbox"
            checked={channels.includes(c)}
            onChange={(e) => setChannels(axes.filter((a) => (a === c ? e.target.checked : channels.includes(a))))}
          />
          <span className="menu-label truncate">{channelLabel(c, sampleId)}</span>
        </label>
      ))}
      <button type="submit" className="primary" disabled={!controlId || !channels.length}>決める</button>
    </form>
  );
}
