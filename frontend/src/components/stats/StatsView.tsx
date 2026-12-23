/** 統計の画面。左に表、右に選んだ列のグラフ。 */
import { useMemo, useState } from "react";
import { gateColorOf, populationName } from "../../lib/gates.ts";
import type { StatChart } from "../../layout/statChart.ts";
import { gateInk } from "../../render/colormap.ts";
import { useCompStore } from "../../store/comp.ts";
import { documentName, useDocumentStore } from "../../store/document.ts";
import { deliver } from "../../store/exports.ts";
import { useGateStore } from "../../store/gates.ts";
import { useChannelLabeler } from "../../store/labels.ts";
import { sampleSections } from "../../store/sampleGroups.ts";
import { displayName, useSessionStore } from "../../store/session.ts";
import { columnsOf, insertColumns, isUsed, sortSamples, statLabel, tableText, useStatsTable } from "../../store/statsTable.ts";
import type { StatColumn } from "../../store/statsTable.ts";
import { useStatsValues } from "../../store/statsValues.ts";
import { useThemeStore } from "../../store/theme.ts";
import { useUIStore } from "../../store/ui.ts";
import Icon from "../Icon.tsx";
import { PopMenu } from "../Menu.tsx";
import { usePane } from "../Pane.tsx";
import ColumnPicker from "./ColumnPicker.tsx";
import StatCharts from "./StatCharts.tsx";
import StatsGrid from "./StatsGrid.tsx";

const ROOT_COLOR = "#5b6674";

type Popup =
  | { what: "menu"; column: StatColumn; x: number; y: number }
  | { what: "pick"; column: StatColumn | null; x: number; y: number };

export default function StatsView() {
  const samples = useSessionStore((s) => s.samples);
  const gates = useGateStore((s) => s.gates);
  const groups = useCompStore((s) => s.groups);
  const { columns: own, use, chart, shade, picked, sort, set } = useStatsTable();
  const dark = useThemeStore((s) => s.theme === "dark");
  const doc = useDocumentStore((s) => documentName(s.status));
  const labelOf = useChannelLabeler(null);
  const [popup, setPopup] = useState<Popup | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const pane = usePane("chart");

  const columns = useMemo(() => columnsOf(own, gates), [own, gates]);
  const { get: value, busy } = useStatsValues(columns);
  /** 表・図・書き出しで、同じ並び。 */
  const sections = useMemo(() => {
    const all = sampleSections(samples, groups).filter((s) => s.samples.length);
    const by = sort && columns.find((c) => c.id === sort.id);
    return by ? all.map((s) => ({ ...s, samples: sortSamples(s.samples, (id) => value(id, by), sort.dir) })) : all;
  }, [samples, groups, sort, columns, value]);
  const grouped = sections.length > 1 || !!sections[0]?.group;

  const chosen = columns.filter((c) => picked.includes(c.id));
  const shown = chosen.length ? chosen : columns.slice(0, 1);
  const charts = useMemo((): StatChart[] => shown.map((c) => {
    const gate = gates.find((g) => g.id === c.gateId);
    const color = gate ? gateColorOf(gate, gates) : ROOT_COLOR;
    const points = (list: typeof samples) => list.filter((s) => isUsed(use, s)).flatMap((s) => {
      const v = value(s.sample_id, c);
      return v == null ? [] : [{ id: s.sample_id, name: displayName(s), v }];
    });
    return {
      title: populationName(c.gateId, gates),
      yLabel: statLabel(c, gates, labelOf),
      stat: c.stat,
      color: dark ? gateInk(color, "dark") : color,
      groups: sections.map((s) => ({ label: s.group?.name ?? (grouped ? "グループなし" : ""), points: points(s.samples) })),
      kind: chart.kind,
      error: chart.error,
      by: grouped ? chart.by : "sample",
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [shown.map((c) => c.id).join(), columns, gates, use, value, sections, labelOf, chart, dark, grouped]);

  const stem = doc ? `${doc}_stats` : "stats";
  const table = (sep: "\t" | ",") => tableText({ columns, sections, gates, use, grouped, sep, value, labelOf });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(table("\t"));
      useUIStore.getState().push("info", "表をコピーしました。");
    } catch (e) {
      useUIStore.getState().pushError(e, "表のコピー");
    }
  };

  return (
    <div className={pane.dragging ? "stv resizing" : "stv"} style={{ gridTemplateColumns: `minmax(0, 1fr) ${pane.track}` }}>
      <div className="stv-main">
        <div className="toolbar">
          <button
            type="button" className="sm" data-column-pick
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setPopup((v) => (v ? null : { what: "pick", column: null, x: r.left, y: r.bottom + 4 }));
            }}
          >
            <Icon name="add" size={13} />
            列を追加
          </button>
          <button type="button" className="sm" aria-pressed={shade} title="値の大きさを、色の濃さで見せる" onClick={() => set({ shade: !shade })}>
            濃淡
          </button>
          <span className="spacer" />
          {busy && <span className="spinner" role="status" aria-label="計算中" />}
          <button type="button" className="sm" onClick={() => void copy()}>
            <Icon name="copy" size={13} />
            コピー
          </button>
          <button
            type="button" className="sm"
            onClick={() => void deliver(new Blob(["\ufeff", table(",")], { type: "text/csv;charset=utf-8" }), `${stem}.csv`)}
          >
            <Icon name="export" size={13} />
            CSV
          </button>
        </div>
        <StatsGrid
          columns={columns} sections={sections} gates={gates} value={value} labelOf={labelOf}
          shown={shown.map((c) => c.id)} hover={hover} onHover={setHover}
          onMenu={(column, at) => setPopup({ what: "menu", column, ...at })}
        />
      </div>
      <StatCharts pane={pane} charts={charts} name={stem} grouped={grouped} hover={hover} onHover={setHover} />
      {popup?.what === "menu" && (
        <PopMenu
          at={popup}
          ariaLabel="列"
          onClose={() => setPopup(null)}
          items={[
            { label: "小さい順", icon: "arrow-up", run: () => set({ sort: { id: popup.column.id, dir: 1 } }) },
            { label: "大きい順", icon: "arrow-down", run: () => set({ sort: { id: popup.column.id, dir: -1 } }) },
            ...(sort ? [{ label: "元の順に戻す", run: () => set({ sort: null }) }] : []),
            "sep",
            { label: "この列を変える…", icon: "pencil", run: () => setPopup({ ...popup, what: "pick" }) },
            {
              label: "列を消す", icon: "trash", disabled: columns.length < 2,
              run: () => set({ columns: columns.filter((c) => c.id !== popup.column.id) }),
            },
          ]}
        />
      )}
      {popup?.what === "pick" && (
        <ColumnPicker
          key={popup.column?.id ?? ""}
          at={popup}
          column={popup.column}
          onClose={() => setPopup(null)}
          onPick={(added) => {
            const at = popup.column ? columns.findIndex((c) => c.id === popup.column!.id) : columns.length;
            const next = insertColumns(columns, added, at, !!popup.column);
            const fresh = next.filter((c) => !columns.includes(c));
            set({ columns: next, ...(fresh.length ? { picked: [fresh[0]!.id] } : {}) });
          }}
        />
      )}
    </div>
  );
}
