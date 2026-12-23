/** 統計の表。行はサンプル（グループごと）、列は 母集団 × 統計。見出しを押すとその列が図になる。 */
import { useMemo, useState } from "react";
import type { Gate } from "../../api/types.ts";
import { gateColorOf, populationName } from "../../lib/gates.ts";
import { STATS, formatStat, summarize } from "../../lib/statistics.ts";
import type { SampleSection } from "../../store/sampleGroups.ts";
import { displayName, useSessionStore } from "../../store/session.ts";
import { isUsed, moveColumn, statLabel, useStatsTable } from "../../store/statsTable.ts";
import type { StatColumn } from "../../store/statsTable.ts";
import type { StatValue } from "../../store/statsValues.ts";
import Icon from "../Icon.tsx";

export interface StatsGridProps {
  columns: StatColumn[];
  sections: SampleSection[];
  gates: Gate[];
  value: StatValue;
  labelOf: (channel: string) => string;
  /** 図に出している列。 */
  shown: string[];
  hover: string | null;
  onHover: (sampleId: string | null) => void;
  onMenu: (c: StatColumn, at: { x: number; y: number }) => void;
}

export default function StatsGrid(p: StatsGridProps) {
  const { columns, sections, gates, value, labelOf, shown } = p;
  const { use, shade, sort, set } = useStatsTable();
  const activeId = useSessionStore((s) => s.activeSampleId);
  const setActive = useSessionStore((s) => s.setActiveSample);
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [dragged, setDragged] = useState<string | null>(null);
  /** 落とす場所（この番号の列の前）。 */
  const [drop, setDrop] = useState<number | null>(null);
  const grouped = sections.length > 1 || !!sections[0]?.group;

  /** 同じ母集団が続く列は、見出しを1つにまとめる。 */
  const heads = columns.reduce<{ gateId: string | null; id: string; n: number }[]>((out, c) => {
    const last = out[out.length - 1];
    if (last && last.gateId === c.gateId) last.n += 1;
    else out.push({ gateId: c.gateId, id: c.id, n: 1 });
    return out;
  }, []);

  const range = useMemo(() => new Map(shade ? columns.map((c) => {
    const v = sections.flatMap((s) => s.samples).filter((s) => isUsed(use, s))
      .flatMap((s) => value(s.sample_id, c) ?? []);
    return [c.id, [Math.min(...v), Math.max(...v)]] as const;
  }) : []), [shade, columns, sections, use, value]);
  const tint = (c: StatColumn, v: number | null | undefined) => {
    const r = range.get(c.id);
    if (!r || v == null || !(r[1] > r[0])) return undefined;
    const t = (v - r[0]) / (r[1] - r[0]);
    return { background: `color-mix(in srgb, var(--accent) ${Math.round(4 + 40 * t)}%, transparent)` };
  };

  const pick = (id: string, add: boolean) => {
    const next = !add ? [id] : shown.includes(id) ? shown.filter((x) => x !== id) : [...shown, id];
    set({ picked: next.length ? next : [id] });
  };
  const place = (i: number) => {
    if (dragged) set({ columns: moveColumn(columns, dragged, i) });
    setDragged(null);
    setDrop(null);
  };

  const mean = (sec: SampleSection) => columns.map((c) => {
    const s = summarize(sec.samples.filter((x) => isUsed(use, x)).flatMap((x) => value(x.sample_id, c) ?? []));
    return (
      <td key={c.id} className="num" title={s ? `n = ${s.n}` : undefined}>
        {s && (
          <>
            {formatStat(s.mean, c.stat)}
            {s.sd != null && <small> ± {formatStat(s.sd, c.stat)}</small>}
          </>
        )}
      </td>
    );
  });

  return (
    <div className="stv-scroll">
      <table className="stv-table" onMouseLeave={() => p.onHover(null)}>
        <thead>
          <tr>
            <th rowSpan={2} className="stv-name">サンプル</th>
            {heads.map((h) => {
              const gate = gates.find((g) => g.id === h.gateId);
              return (
                <th key={h.id} colSpan={h.n} className="stv-pop">
                  <span>
                    <i className="gate-dot" style={gate ? { background: gateColorOf(gate, gates) } : undefined} />
                    <span className="truncate">{populationName(h.gateId, gates)}</span>
                  </span>
                </th>
              );
            })}
          </tr>
          <tr>
            {columns.map((c, i) => {
              const label = statLabel(c, gates, labelOf);
              const sorted = sort?.id === c.id ? sort.dir : 0;
              return (
                <th
                  key={c.id}
                  className={[
                    "stv-col", shown.includes(c.id) && "on",
                    dragged && drop === i && "before",
                    dragged && drop === columns.length && i === columns.length - 1 && "after",
                  ].filter(Boolean).join(" ")}
                  aria-sort={sorted ? (sorted > 0 ? "ascending" : "descending") : undefined}
                  draggable
                  onDragStart={(e) => {
                    setDragged(c.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", label);
                  }}
                  onDragEnd={() => {
                    setDragged(null);
                    setDrop(null);
                  }}
                  onDragOver={(e) => {
                    if (!dragged) return;
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    setDrop(e.clientX < r.left + r.width / 2 ? i : i + 1);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (drop !== null) place(drop);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    p.onMenu(c, { x: e.clientX, y: e.clientY });
                  }}
                >
                  <div>
                    <button
                      type="button" className="icon xs ghost stv-more" aria-label={`${label} のメニュー`} data-column-pick
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        p.onMenu(c, { x: r.left, y: r.bottom + 4 });
                      }}
                    >
                      <Icon name="chevron-down" size={11} />
                    </button>
                    <button
                      type="button" className="stv-head" aria-pressed={shown.includes(c.id)}
                      title={STATS[c.stat].title}
                      onClick={(e) => pick(c.id, e.metaKey || e.ctrlKey || e.shiftKey)}
                    >
                      {label}
                      {sorted !== 0 && <Icon name={sorted > 0 ? "arrow-up" : "arrow-down"} size={11} />}
                    </button>
                  </div>
                </th>
              );
            })}
          </tr>
        </thead>
        {sections.map((sec) => {
          const key = sec.group?.id ?? "";
          const open = !folded.has(key);
          const on = sec.samples.filter((s) => isUsed(use, s)).length;
          const all = (v: boolean) =>
            set({ use: { ...use, ...Object.fromEntries(sec.samples.map((s) => [s.sample_id, v])) } });
          return (
            <tbody key={key}>
              {grouped && (
                <tr className="stv-group">
                  <th scope="rowgroup" className="stv-name">
                    <div>
                      <input
                        type="checkbox" checked={on > 0} aria-label={`${sec.group?.name ?? "グループなし"} を数える`}
                        ref={(el) => {
                          if (el) el.indeterminate = on > 0 && on < sec.samples.length;
                        }}
                        onChange={() => all(on < sec.samples.length)}
                      />
                      <button
                        type="button" aria-expanded={open}
                        onClick={() => setFolded((f) => {
                          const next = new Set(f);
                          if (!next.delete(key)) next.add(key);
                          return next;
                        })}
                      >
                        <Icon name="chevron-right" size={11} className={open ? "sl-fold open" : "sl-fold"} />
                        <span className="truncate">{sec.group?.name ?? "グループなし"}</span>
                        <span className="sl-n">{on}</span>
                      </button>
                    </div>
                  </th>
                  {mean(sec)}
                </tr>
              )}
              {open && sec.samples.map((s) => {
                const used = isUsed(use, s);
                return (
                  <tr
                    key={s.sample_id}
                    className={[
                      s.sample_id === activeId && "sel", !used && "off", p.hover === s.sample_id && "hot",
                    ].filter(Boolean).join(" ")}
                    onMouseEnter={() => p.onHover(s.sample_id)}
                    onClick={() => setActive(s.sample_id)}
                  >
                    <th scope="row" className="stv-name" title={s.path}>
                      <div>
                        <input
                          type="checkbox" checked={used} aria-label={`${displayName(s)} を数える`}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => set({ use: { ...use, [s.sample_id]: !used } })}
                        />
                        <span className="truncate">{displayName(s)}</span>
                        {s.duplicate_of && <span className="badge err" title={`${s.duplicate_of} と中身が同じ`}>重複</span>}
                      </div>
                    </th>
                    {columns.map((c) => {
                      const v = value(s.sample_id, c);
                      return (
                        <td key={c.id} className={v === undefined ? "num wait" : "num"} style={tint(c, v)}>
                          {v === undefined ? "" : formatStat(v, c.stat)}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {!grouped && sec.samples.length > 1 && (
                <tr className="stv-group">
                  <th scope="row" className="stv-name"><div>平均 ± SD<span className="sl-n">{on}</span></div></th>
                  {mean(sec)}
                </tr>
              )}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}
