/** ゲートの木。件数と割合、選択、名前、親の付け替え、組み合わせ（AND / OR / NOT）。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DASH, pct } from "../../lib/format.ts";
import { ROOT_LABEL, descendantsOf, gateColorOf, gateRows, nextGateName, shapeScopeOf } from "../../lib/gates.ts";
import type { Gate } from "../../api/types.ts";
import { askAnalysis } from "../../store/analysis.ts";
import { keysInUse, useCompStore } from "../../store/comp.ts";
import { useDisplayStore } from "../../store/display.ts";
import { refreshGateCountsIfStale } from "../../store/gateCounts.ts";
import { createGate, editGate } from "../../store/gateEdit.ts";
import { compKeyMismatches, gateApplies, useGateStore } from "../../store/gates.ts";
import { useGatesFor } from "../../store/gateScope.ts";
import { fluorNames, useSessionStore } from "../../store/session.ts";
import Icon from "../Icon.tsx";
import GateMenu from "./GateMenu.tsx";

export interface GateTreeProps {
  sampleId: string | null;
  onSelect: (gateId: string | null) => void;
  /** その母集団をプロットに出す。 */
  onShow: (gateId: string | null) => void;
}

export default function GateTree({ sampleId, onSelect, onShow }: GateTreeProps) {
  const gates = useGatesFor(sampleId);
  const groups = useCompStore((s) => s.groups);
  const counts = useGateStore((s) => (sampleId ? s.counts[sampleId] : undefined));
  const busy = useGateStore((s) => s.busy);
  const selectedId = useGateStore((s) => s.selectedGateId);
  const compKey = useCompStore((s) => s.compKey);
  const samples = useSessionStore((s) => s.samples);
  const sample = samples.find((s) => s.sample_id === sampleId) ?? null;
  const shownId = useDisplayStore((s) => s.plot.gateId);

  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ gateId: string; x: number; y: number } | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  /** 落とす先。"" は全イベント。 */
  const [over, setOver] = useState<string | null>(null);
  const list = useRef<HTMLDivElement | null>(null);

  useEffect(() => refreshGateCountsIfStale(), [gates, samples, compKey]);

  /** 引いたあとに補正が変わったゲート。 */
  const stale = useMemo(() => {
    void compKey; // 使っている鍵の一覧は、補正が変わるたびに変わる
    return compKeyMismatches(gates, keysInUse(useCompStore.getState()), new Set(fluorNames(sample)));
  }, [gates, compKey, sample]);
  const parents = useMemo(() => new Set(gates.map((g) => g.parent)), [gates]);
  const rows = useMemo(() => {
    let below = Infinity;
    return gateRows(gates).filter(({ gate, depth }) => {
      if (depth > below) return false;
      below = folded.has(gate.id) ? depth : Infinity;
      return true;
    });
  }, [gates, folded]);

  const fold = (id: string, on: boolean) =>
    setFolded((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const drop = (parent: string | null) => {
    const g = gates.find((x) => x.id === dragged);
    setDragged(null);
    setOver(null);
    if (g && (g.parent ?? null) !== parent) void editGate(g.id, { parent });
  };
  const canDrop = (id: string | null) =>
    !!dragged && dragged !== id && !(id && descendantsOf(gates, dragged).has(id));
  const target = (id: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!canDrop(id)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move" as const;
      setOver(id ?? "");
    },
    onDragLeave: () => setOver((o) => (o === (id ?? "") ? null : o)),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      if (canDrop(id)) drop(id);
    },
  });

  const onKey = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget) return;
    const ids = [null, ...rows.map((r) => r.gate.id)];
    const i = ids.indexOf(selectedId);
    const gate = rows[i - 1]?.gate;
    if (e.key === "ArrowDown") onSelect(ids[Math.min(ids.length - 1, i + 1)]!);
    else if (e.key === "ArrowUp") onSelect(ids[Math.max(0, i - 1)] ?? null);
    else if (e.key === "ArrowLeft" && gate) fold(gate.id, true);
    else if (e.key === "ArrowRight" && gate) fold(gate.id, false);
    else if (e.key === "Enter") onShow(selectedId);
    else if (e.key === "F2" && gate) setRenaming(gate.id);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  useEffect(() => {
    list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);

  const state = (id: string | null) =>
    `gt-row${id === selectedId ? " sel" : ""}${id === shownId ? " shown" : ""}${over === (id ?? "") ? " drop" : ""}`;

  return (
    <div className="gtree">
      {stale.length > 0 && (
        <div className="pnl-card" title={stale.map((g) => g.name).join("、")}>
          <Icon name="warning" size={14} className="pnl-card-icon" />
          <div className="pnl-card-body">
            引いたあとに補正が変わったゲートが {stale.length} 個あります。囲んでいる細胞が変わっているので、位置を確かめてください。
          </div>
        </div>
      )}
      <div className="gt-head">
        <span className="gt-name">{busy && <span className="spinner" aria-label="計算中" />}</span>
        <span className="gt-n">個数</span>
        <span className="gt-pct">親の</span>
        <span className="gt-pct">全体の</span>
      </div>
      <div className="gt-rows" ref={list} role="tree" tabIndex={0} aria-label="ゲート" onKeyDown={onKey}>
        <div className={state(null)} role="treeitem" aria-selected={!selectedId} onClick={() => onSelect(null)} {...target(null)}>
          <span className="gt-twist" />
          <i className="gate-dot" />
          <span className="gt-name truncate">{ROOT_LABEL}</span>
          <span className="gt-n">{sample ? sample.n_events.toLocaleString() : DASH}</span>
          <span className="gt-pct" />
          <span className="gt-pct" />
          <span className="gt-acts">
            <button type="button" className="icon xs ghost" aria-label="プロットに出す" title="プロットに出す" onClick={(e) => { e.stopPropagation(); onShow(null); }}>
              <Icon name="eye" size={12} />
            </button>
          </span>
        </div>
        {rows.map(({ gate: g, depth }) => {
          const c = counts?.[g.id];
          const here = gateApplies(g, sampleId);
          return (
            <div
              key={g.id}
              className={state(g.id) + (here ? "" : " na")}
              role="treeitem"
              aria-selected={g.id === selectedId}
              aria-expanded={parents.has(g.id) ? !folded.has(g.id) : undefined}
              title={here ? (g.channels ?? []).join(" × ") || undefined : "このサンプルには使っていません"}
              draggable={renaming !== g.id}
              onDragStart={(e) => {
                setDragged(g.id);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", g.name);
              }}
              onDragEnd={() => {
                setDragged(null);
                setOver(null);
              }}
              {...target(g.id)}
              onClick={() => onSelect(g.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                onSelect(g.id);
                setMenu({ gateId: g.id, x: e.clientX, y: e.clientY });
              }}
            >
              <span className="gt-indent" style={{ width: `${(depth + 1) * 0.75}rem` }} />
              <span
                className={folded.has(g.id) ? "gt-twist" : "gt-twist open"}
                onClick={(e) => {
                  e.stopPropagation();
                  fold(g.id, !folded.has(g.id));
                }}
              >
                {parents.has(g.id) && <Icon name="chevron-right" size={11} />}
              </span>
              <i className="gate-dot" style={{ background: gateColorOf(g, gates) }} />
              {renaming === g.id ? (
                <Rename gate={g} onDone={() => setRenaming(null)} />
              ) : (
                <span className="gt-name truncate" onDoubleClick={() => setRenaming(g.id)}>{g.name}</span>
              )}
              {shapeScopeOf(g, sampleId, groups) !== "all" && (
                <span
                  className="gt-own"
                  title={shapeScopeOf(g, sampleId, groups) === "sample" ? "このサンプルだけの形" : "このグループだけの形"}
                >
                  <Icon name="pencil" size={11} />
                </span>
              )}
              {stale.includes(g) && <span className="dot warn" title="引いたあとに補正が変わりました" />}
              <span className="gt-n">{c ? c.n.toLocaleString() : DASH}</span>
              <span className="gt-pct">{pct(c?.pct_parent)}</span>
              <span className="gt-pct">{pct(c?.pct_total)}</span>
              <span className="gt-acts">
                <button type="button" className="icon xs ghost" aria-label="プロットに出す" title="プロットに出す" onClick={(e) => { e.stopPropagation(); onShow(g.id); }}>
                  <Icon name="eye" size={12} />
                </button>
                <button
                  type="button" className="icon xs ghost gt-more" aria-label="ゲートのメニュー" title="名前・色・親"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect(g.id);
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu((m) => (m ? null : { gateId: g.id, x: r.left, y: r.bottom + 4 }));
                  }}
                >
                  <Icon name="more" size={12} />
                </button>
              </span>
            </div>
          );
        })}
      </div>
      {gates.length > 0 && <Combine sampleId={sampleId} />}
      {sample && (
        <button type="button" className="sm ghost gt-combine" onClick={() => askAnalysis(selectedId)}>
          <Icon name="cells" size={12} />
          UMAP・FlowSOM…
        </button>
      )}
      {menu && <GateMenu gateId={menu.gateId} sampleId={sampleId} at={menu} keep=".gt-more" onClose={() => setMenu(null)} />}
    </div>
  );
}

function Rename({ gate, onDone }: { gate: Gate; onDone: () => void }) {
  const [name, setName] = useState(gate.name);
  const save = () => {
    const next = name.trim();
    if (next && next !== gate.name) void editGate(gate.id, { name: next });
    onDone();
  };
  return (
    <input
      autoFocus
      type="text"
      className="gt-name"
      value={name}
      aria-label="ゲートの名前"
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setName(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={save}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") save();
        if (e.key === "Escape") onDone();
      }}
    />
  );
}

const OPS = { and: "すべてに入る", or: "どれかに入る", not: "入らない" } as const;
type Op = keyof typeof OPS;

/** ゲートの組み合わせで、新しい母集団を作る。 */
function Combine({ sampleId }: { sampleId: string | null }) {
  const gates = useGateStore((s) => s.gates);
  const busy = useGateStore((s) => s.busy);
  const [open, setOpen] = useState(false);
  const [op, setOp] = useState<Op>("and");
  /** 選んだゲート。値が true なら「入らない」。 */
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(new Map());

  const ops = gates.filter((g) => picked.has(g.id));
  const enough = op === "not" ? ops.length === 1 : ops.length >= 2;
  const make = async () => {
    const name = op === "not" ? `NOT ${ops[0]!.name}`
      : ops.map((g) => (picked.get(g.id) ? `NOT ${g.name}` : g.name)).join(op === "and" ? " AND " : " OR ");
    // 親は、選んだゲートが同じ親を持つならその親
    const parent = ops.every((g) => (g.parent ?? null) === (ops[0]!.parent ?? null)) ? (ops[0]!.parent ?? null) : null;
    await createGate({
      name: name.length > 40 ? nextGateName(gates, "B") : name,
      type: "boolean",
      channels: [],
      op,
      operands: ops.map((g) => (op !== "not" && picked.get(g.id) ? `!${g.id}` : g.id)),
    }, { sampleId, gateId: parent });
    setOpen(false);
    setPicked(new Map());
  };

  if (!open) {
    return (
      <button type="button" className="sm ghost gt-combine" onClick={() => setOpen(true)}>
        <Icon name="add" size={12} />
        組み合わせ（AND / OR / NOT）
      </button>
    );
  }
  return (
    <div className="gt-combine-form">
      <div className="btn-group">
        {(Object.keys(OPS) as Op[]).map((k) => (
          <button key={k} type="button" className="sm" aria-pressed={op === k} title={OPS[k]} onClick={() => setOp(k)}>
            {k.toUpperCase()}
          </button>
        ))}
      </div>
      <div className="gt-operands">
        {gateRows(gates).map(({ gate: g, depth }) => (
          <label key={g.id} style={{ paddingLeft: `${depth * 0.75}rem` }}>
            <input
              type="checkbox"
              checked={picked.has(g.id)}
              onChange={(e) => setPicked((m) => {
                const next = new Map(op === "not" ? [] : m);
                if (e.target.checked) next.set(g.id, false);
                else next.delete(g.id);
                return next;
              })}
            />
            <span className="truncate">{g.name}</span>
            {op !== "not" && picked.has(g.id) && (
              <button
                type="button" className="xs" aria-pressed={picked.get(g.id)} title="このゲートに入らない細胞"
                onClick={(e) => {
                  e.preventDefault();
                  setPicked((m) => new Map(m).set(g.id, !m.get(g.id)));
                }}
              >
                NOT
              </button>
            )}
          </label>
        ))}
      </div>
      <div className="gt-combine-foot">
        <button type="button" className="sm ghost" onClick={() => setOpen(false)}>やめる</button>
        <button type="button" className="sm primary" disabled={busy || !enough} onClick={() => void make()}>作る</button>
      </div>
    </div>
  );
}
