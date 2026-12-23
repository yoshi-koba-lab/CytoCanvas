/** ゲートのメニュー：名前・色・親・中を開く・削除。プロットの右クリックと、ゲートの木から。 */
import { useState } from "react";
import { createPortal } from "react-dom";
import {
  GATE_COLORS, ROOT_LABEL, descendantsOf, gateColorOf, gateRows, hasInside, hasShape, shapeScopeOf, targetOf,
} from "../../lib/gates.ts";
import type { ShapeScope } from "../../lib/gates.ts";
import { FITS, FIT_KINDS } from "../../lib/fit.ts";
import { askAnalysis } from "../../store/analysis.ts";
import { alignGate } from "../../store/autoGate.ts";
import { groupOf, useCompStore } from "../../store/comp.ts";
import { editGate, removeGate, setGateTarget, setShapeScope, shareShape } from "../../store/gateEdit.ts";
import { openFit } from "../../store/fit.ts";
import { backgated, toggleBackgate } from "../../store/layers.ts";
import { useGateStore } from "../../store/gates.ts";
import { useSessionStore } from "../../store/session.ts";
import { openPopulation } from "../../store/view.ts";
import Icon from "../Icon.tsx";
import { useMenuKeys } from "../Menu.tsx";
import { modesFor } from "../plot/modes.ts";
import { usePopover } from "../usePopover.ts";
import ControlForm from "./ControlForm.tsx";

export interface GateMenuProps {
  gateId: string;
  /** メニューを出した場所のサンプル。まとめて描いた図なら、そのサンプルたちも。 */
  sampleId: string | null;
  pool?: readonly string[] | null;
  at: { x: number; y: number };
  onClose: () => void;
  /** 押しても閉じない要素（開いたボタン）。 */
  keep?: string;
}

export default function GateMenu({ gateId, sampleId, pool, at, onClose, keep }: GateMenuProps) {
  const gates = useGateStore((s) => s.gates);
  const groups = useCompStore((s) => s.groups);
  const samples = useSessionStore((s) => s.samples);
  const gate = gates.find((g) => g.id === gateId);
  const [name, setName] = useState<string | null>(null);
  /** コントロールを選ぶ欄を開いているか。 */
  const [asking, setAsking] = useState(false);
  const { ref, pos } = usePopover(at, onClose, keep);
  useMenuKeys(ref, true, onClose);

  if (!gate) return null;
  const color = gateColorOf(gate, gates);
  const rename = () => {
    const next = name?.trim();
    if (next && next !== gate.name) void editGate(gateId, { name: next });
    setName(null);
  };
  const under = descendantsOf(gates, gateId);
  const laid = backgated(gateId);
  const group = groupOf(groups, sampleId);
  const target = targetOf(gate, sampleId);
  const scope = shapeScopeOf(gate, sampleId, groups);
  const sample = samples.find((s) => s.sample_id === sampleId);
  /** サンプルごとに変えられる形か（UMAP の地図やクラスタの上の形は、どのサンプルにも同じ）。 */
  const shaped = hasShape(gate) && !gate.channels?.some((c) =>
    sample?.channels.find((x) => x.name === c)?.role === "derived");

  return createPortal(
    <div
      ref={ref} className="menu pop gate-menu" role="menu" aria-label={`ゲート ${gate.name}`} style={pos}
      onContextMenu={(e) => e.preventDefault()}
    >
      <input
        type="text"
        className="gate-menu-name"
        value={name ?? gate.name}
        aria-label="ゲートの名前"
        spellCheck={false}
        onChange={(e) => setName(e.target.value)}
        onBlur={rename}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          rename();
          onClose();
        }}
      />
      <div className="gate-menu-colors">
        {GATE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            style={{ background: c }}
            aria-pressed={c === color}
            aria-label={`色 ${c}`}
            onClick={() => void editGate(gateId, { color: c })}
          />
        ))}
      </div>
      <label className="gate-menu-pick">
        <span>親</span>
        <select
          value={gate.parent ?? ""}
          onChange={(e) => void editGate(gateId, { parent: e.target.value || null })}
        >
          <option value="">{ROOT_LABEL}</option>
          {gateRows(gates).filter(({ gate: g }) => g.id !== gateId && !under.has(g.id)).map(({ gate: g }) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>
      </label>
      {samples.length > 1 && sampleId && gate.type !== "events" && (
        <>
          <label className="gate-menu-pick">
            <span>対象</span>
            <select value={target} onChange={(e) => void setGateTarget(gate, e.target.value as ShapeScope, sampleId)}>
              <option value="all">すべてのサンプル</option>
              {(group || target === "group") && (
                <option value="group" disabled={!group}>
                  「{groups.find((g) => g.id === (gate.only_group ?? group?.id))?.name}」だけ
                </option>
              )}
              <option value="sample">このサンプルだけ</option>
              {target === "some" && <option value="some" disabled>選んだ {gate.applies_to?.length} サンプル</option>}
            </select>
          </label>
          {shaped && (
            <label className="gate-menu-pick">
              <span>形</span>
              <select value={scope} onChange={(e) => void setShapeScope(gate, e.target.value as ShapeScope, sampleId)}>
                <option value="all">どのサンプルも同じ</option>
                {group && <option value="group">「{group.name}」だけ別</option>}
                <option value="sample">このサンプルだけ別</option>
              </select>
            </label>
          )}
          {scope !== "all" && (
            <button type="button" role="menuitem" className="menu-item" onClick={() => void shareShape(gate, sampleId)}>
              <Icon name="copy" size={14} />
              <span className="menu-label">この形をすべてのサンプルに使う</span>
            </button>
          )}
          {shaped && (
            <>
              <div className="menu-sep" />
              <button
                type="button" role="menuitem" className="menu-item"
                onClick={() => {
                  onClose();
                  void alignGate(gate, sampleId, pool);
                }}
              >
                <Icon name="wand" size={14} />
                <span className="menu-label">サンプルごとに位置を合わせる</span>
              </button>
            </>
          )}
          {shaped && ["range", "rect", "quadrant"].includes(gate.type) && (
            <button
              type="button" role="menuitem" className="menu-item" aria-expanded={asking}
              onClick={() => setAsking(!asking)}
            >
              <Icon name="wand" size={14} />
              <span className="menu-label">陰性コントロールから決める…</span>
            </button>
          )}
          {asking && <ControlForm gate={gate} sampleId={sampleId} onDone={onClose} />}
        </>
      )}
      <div className="menu-sep" />
      <div className="menu-head">中を開く</div>
      {modesFor(sample, hasInside(gates, gateId)).map((m) => (
        <button
          key={m.id}
          type="button"
          role="menuitem"
          className="menu-item"
          onClick={() => {
            onClose();
            openPopulation(gateId, m.id);
          }}
        >
          <Icon name={m.icon} size={14} />
          <span className="menu-label">{m.label}</span>
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        onClick={() => {
          onClose();
          askAnalysis(gateId);
        }}
      >
        <Icon name="cells" size={14} />
        <span className="menu-label">UMAP・FlowSOM…</span>
      </button>
      {sampleId && FIT_KINDS.map((kind) => (
        <button
          key={kind} type="button" role="menuitem" className="menu-item"
          onClick={() => {
            onClose();
            openFit(kind, gateId, sampleId);
          }}
        >
          <Icon name="histogram" size={14} />
          <span className="menu-label">{FITS[kind].label}</span>
        </button>
      ))}
      <div className="menu-sep" />
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={!!laid}
        className="menu-item"
        disabled={laid === null}
        onClick={() => {
          onClose();
          toggleBackgate(gateId);
        }}
      >
        <Icon name="layers" size={14} />
        <span className="menu-label">上の階層に重ねる（バックゲート）</span>
        {laid && <span className="menu-note">✓</span>}
      </button>
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        onClick={() => {
          onClose();
          void removeGate(gate);
        }}
      >
        <Icon name="trash" size={14} />
        <span className="menu-label">削除</span>
      </button>
    </div>,
    document.body,
  );
}
