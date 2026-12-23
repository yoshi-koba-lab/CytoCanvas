/** 列を足す・入れ替える小窓。選んだ 母集団 × 統計 × チャネル の数だけ列ができる。 */
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ChannelMeta } from "../../api/types.ts";
import { channelSections } from "../../lib/channels.ts";
import { FITS, FIT_KINDS } from "../../lib/fit.ts";
import type { FitAnchor, FitKind } from "../../lib/fit.ts";
import { ROOT_LABEL, gateColorOf, gateRows } from "../../lib/gates.ts";
import { STATS } from "../../lib/statistics.ts";
import type { StatKind } from "../../lib/statistics.ts";
import { useGateStore } from "../../store/gates.ts";
import { useChannelLabeler } from "../../store/labels.ts";
import { useSessionStore } from "../../store/session.ts";
import type { NewColumn, StatColumn } from "../../store/statsTable.ts";
import AnchorSelect from "../AnchorSelect.tsx";
import Icon from "../Icon.tsx";
import { usePopover } from "../usePopover.ts";

const KINDS = Object.keys(STATS) as StatKind[];
const FIND_FROM = 14;

const flip = <T,>(set: ReadonlySet<T>, v: T): Set<T> => {
  const next = new Set(set);
  if (!next.delete(v)) next.add(v);
  return next;
};

export interface ColumnPickerProps {
  at: { x: number; y: number };
  /** 入れ替える列。足すときは null。 */
  column: StatColumn | null;
  onPick: (columns: NewColumn[]) => void;
  onClose: () => void;
}

export default function ColumnPicker({ at, column, onPick, onClose }: ColumnPickerProps) {
  const { ref, pos } = usePopover(at, onClose, "[data-column-pick]");
  const gates = useGateStore((s) => s.gates);
  const samples = useSessionStore((s) => s.samples);
  const labelOf = useChannelLabeler(null);

  const [pops, setPops] = useState<ReadonlySet<string | null>>(new Set(column ? [column.gateId] : []));
  const [kinds, setKinds] = useState<ReadonlySet<StatKind>>(new Set([column?.stat ?? "pct_parent"]));
  const [channels, setChannels] = useState<ReadonlySet<string>>(new Set(column?.channel ? [column.channel] : []));
  const [of, setOf] = useState<string | null>(column?.of ?? null);
  const [find, setFind] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const own = column && STATS[column.stat].fit;
  /** 開いてある、当てはめの統計。 */
  const [fits, setFits] = useState<ReadonlySet<FitKind>>(new Set(own ? [own] : []));
  const [refs, setRefs] = useState<Record<FitKind, FitAnchor>>(() => {
    const none = { at: null, like: null };
    return { cycle: none, cfse: none, ...(own && column.ref ? { [own]: column.ref } : {}) };
  });

  // いま選んである項目を、見えるところに出す
  useEffect(() => {
    for (const box of ref.current?.querySelectorAll("fieldset") ?? []) {
      box.querySelector("input:checked")?.scrollIntoView({ block: "nearest" });
    }
  }, [ref]);

  /** 開いているサンプルのどれかにある列。 */
  const all = useMemo(() => {
    const by = new Map<string, ChannelMeta>();
    for (const s of samples) for (const c of s.channels) if (!by.has(c.name)) by.set(c.name, c);
    return channelSections([...by.values()]);
  }, [samples]);
  const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sections = all.map((s) => ({
    ...s,
    open: words.length > 0 || open.has(s.key) !== (s.key === "fluor"),
    rows: words.length
      ? s.channels.filter((c) => words.every((w) => `${c.name} ${labelOf(c.name)}`.toLowerCase().includes(w)))
      : s.channels,
  })).filter((s) => s.rows.length);

  const perChannel = [...kinds].some((k) => STATS[k].channel);
  const rows = [{ id: null as string | null, name: ROOT_LABEL, depth: 0, color: undefined as string | undefined },
    ...gateRows(gates).map(({ gate, depth }) => ({
      id: gate.id as string | null, name: gate.name, depth: depth + 1, color: gateColorOf(gate, gates),
    }))];
  const columns: NewColumn[] = rows.filter((r) => pops.has(r.id)).flatMap((r) =>
    KINDS.filter((k) => kinds.has(k)).flatMap((stat): NewColumn[] => {
      const base = { gateId: r.id, stat, channel: null, of: null };
      if (stat === "pct_of") return [{ ...base, of }];
      const { channel, fit } = STATS[stat];
      if (!channel) return [base];
      return all.flatMap((s) => s.channels).filter((c) => channels.has(c.name))
        .map((c) => ({ ...base, channel: c.name, ...(fit ? { ref: refs[fit] } : {}) }));
    }));

  const check = (k: StatKind) => (
    <label key={k} className="chk" title={STATS[k].title}>
      <input type="checkbox" checked={kinds.has(k)} onChange={() => setKinds(flip(kinds, k))} />
      <span className="truncate">{STATS[k].label}</span>
    </label>
  );

  const done = () => {
    if (!columns.length) return;
    onClose();
    onPick(columns);
  };

  return createPortal(
    <div
      ref={ref}
      className="menu colpick"
      style={pos}
      role="dialog"
      aria-label={column ? "列を変える" : "列を追加"}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing && !(e.target instanceof HTMLButtonElement)) done();
      }}
    >
      <div className="colpick-cols">
        <fieldset>
          <legend>母集団</legend>
          <div className="colpick-list">
            {rows.map((r) => (
              <label key={r.id ?? ""} className="chk" style={{ paddingLeft: `${r.depth * 0.75}rem` }}>
                <input type="checkbox" checked={pops.has(r.id)} onChange={() => setPops(flip(pops, r.id))} />
                <i className="gate-dot" style={r.color ? { background: r.color } : undefined} />
                <span className="truncate">{r.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>統計</legend>
          <div className="colpick-list">
            {KINDS.filter((k) => !STATS[k].fit).map((k) => (
              <div key={k}>
                {check(k)}
                {k === "pct_of" && kinds.has(k) && (
                  <select aria-label="分母にする母集団" value={of ?? ""} onChange={(e) => setOf(e.target.value || null)}>
                    {rows.map((r) => (
                      <option key={r.id ?? ""} value={r.id ?? ""}>{`${"　".repeat(r.depth)}${r.name}`}</option>
                    ))}
                  </select>
                )}
              </div>
            ))}
            {FIT_KINDS.map((fit) => (
              <div key={fit}>
                <div className="colpick-sec">
                  <button type="button" className="ghost xs" aria-expanded={fits.has(fit)} onClick={() => setFits(flip(fits, fit))}>
                    <Icon name="chevron-right" size={11} className={fits.has(fit) ? "sl-fold open" : "sl-fold"} />
                    {FITS[fit].label}
                  </button>
                </div>
                {fits.has(fit) && (
                  <>
                    <label className="colpick-ref">
                      {FITS[fit].anchor}
                      <AnchorSelect kind={fit} anchor={refs[fit]} onChange={(a) => setRefs({ ...refs, [fit]: a })} />
                    </label>
                    {KINDS.filter((k) => STATS[k].fit === fit).map(check)}
                  </>
                )}
              </div>
            ))}
          </div>
        </fieldset>
        <fieldset disabled={!perChannel}>
          <legend>チャネル</legend>
          {all.reduce((n, s) => n + s.channels.length, 0) >= FIND_FROM && (
            <div className="sl-find">
              <Icon name="search" size={13} />
              <input
                type="text" value={find} placeholder="検索" aria-label="チャネルを検索" spellCheck={false}
                onChange={(e) => setFind(e.target.value)}
              />
            </div>
          )}
          <div className="colpick-list">
            {sections.map((s) => (
              <div key={s.key}>
                <div className="colpick-sec">
                  <button type="button" className="ghost xs" aria-expanded={s.open} onClick={() => setOpen(flip(open, s.key))}>
                    <Icon name="chevron-right" size={11} className={s.open ? "sl-fold open" : "sl-fold"} />
                    {s.title}
                  </button>
                  {s.open && (
                    <button
                      type="button"
                      className="ghost xs"
                      onClick={() => {
                        const names = s.rows.map((c) => c.name);
                        const on = names.every((n) => channels.has(n));
                        setChannels(new Set([...channels].filter((c) => !names.includes(c)).concat(on ? [] : names)));
                      }}
                    >
                      全部
                    </button>
                  )}
                </div>
                {s.open && s.rows.map((c) => (
                  <label key={c.name} className="chk" title={c.name}>
                    <input
                      type="checkbox" checked={channels.has(c.name)}
                      onChange={() => setChannels(flip(channels, c.name))}
                    />
                    <span className="truncate">{labelOf(c.name)}</span>
                  </label>
                ))}
              </div>
            ))}
          </div>
        </fieldset>
      </div>
      <div className="colpick-foot">
        <button type="button" onClick={onClose}>やめる</button>
        <button type="button" className="primary" disabled={!columns.length} onClick={done}>
          {column ? "変える" : "追加"}
          {columns.length > 1 && `（${columns.length} 列）`}
        </button>
      </div>
    </div>,
    document.body,
  );
}
