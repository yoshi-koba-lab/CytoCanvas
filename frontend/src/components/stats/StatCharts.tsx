/** 統計の表の、選んでいる列のグラフ。 */
import { useEffect, useMemo, useRef, useState } from "react";
import { SvgPainter } from "../../layout/painter.ts";
import { PRINT_INK, chartPage, drawChart, layoutChart, markText } from "../../layout/statChart.ts";
import type { ChartInk, ChartMark, StatChart } from "../../layout/statChart.ts";
import { exportDrawing } from "../../store/figure.ts";
import { useSessionStore } from "../../store/session.ts";
import { useStatsTable } from "../../store/statsTable.ts";
import type { ChartStyle } from "../../store/statsTable.ts";
import { useThemeStore } from "../../store/theme.ts";
import ExportMenu from "../ExportMenu.tsx";
import Icon from "../Icon.tsx";
import type { IconName } from "../Icon.tsx";
import Pane from "../Pane.tsx";
import type { PaneState } from "../Pane.tsx";

/** 画面の色（書き出しは、いつも白い紙に黒）。 */
const DARK_INK: ChartInk = { paper: "#11151c", ink: "#e8edf4", muted: "#9dabbb" };
const NEAR = 14;

const KINDS: { v: ChartStyle["kind"]; label: string; icon: IconName }[] = [
  { v: "bar", label: "棒", icon: "stats" },
  { v: "dot", label: "点", icon: "dots" },
];

export interface StatChartsProps {
  pane: PaneState;
  charts: StatChart[];
  /** ファイルの名前（拡張子なし）。 */
  name: string;
  grouped: boolean;
  hover: string | null;
  onHover: (sampleId: string | null) => void;
}

export default function StatCharts({ pane, charts, name, grouped, hover, onHover }: StatChartsProps) {
  const { chart: style, set } = useStatsTable();
  const change = (patch: Partial<ChartStyle>) => set({ chart: { ...style, ...patch } });
  const box = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(300);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const seen = new ResizeObserver(() => setWidth(Math.max(200, el.clientWidth - 24)));
    seen.observe(el);
    return () => seen.disconnect();
  }, [pane.open]);

  return (
    <Pane pane={pane} name="グラフ">
      <div className="toolbar">
        <div className="btn-group" role="group" aria-label="グラフの種類">
          {KINDS.map((k) => (
            <button
              key={k.v} type="button" className="icon sm" aria-pressed={style.kind === k.v}
              aria-label={k.label} title={k.label} onClick={() => change({ kind: k.v })}
            >
              <Icon name={k.icon} size={14} />
            </button>
          ))}
        </div>
        {grouped && (
          <select
            className="sm" aria-label="横軸" value={style.by}
            onChange={(e) => change({ by: e.target.value as ChartStyle["by"] })}
          >
            <option value="group">グループ</option>
            <option value="sample">サンプル</option>
          </select>
        )}
        {(style.by === "group" || !grouped) && (
          <select
            className="sm" aria-label="ばらつき" value={style.error}
            onChange={(e) => change({ error: e.target.value as ChartStyle["error"] })}
          >
            <option value="sd">SD</option>
            <option value="sem">SEM</option>
            <option value="none">なし</option>
          </select>
        )}
        <span className="spacer" />
        <ExportMenu
          heading={false}
          save={(format) => void exportDrawing(format, chartPage(charts, Math.min(width, 340)), name)}
          disabled={!charts.length}
        />
      </div>
      <div className="stv-chartlist" ref={box}>
        {charts.map((c, i) => (
          <Chart key={i} chart={c} width={width} hover={hover} onHover={onHover} />
        ))}
      </div>
    </Pane>
  );
}

function Chart({ chart, width, hover, onHover }: {
  chart: StatChart; width: number; hover: string | null; onHover: (id: string | null) => void;
}) {
  const dark = useThemeStore((s) => s.theme === "dark");
  const setActive = useSessionStore((s) => s.setActiveSample);
  const { lay, svg, marks } = useMemo(() => {
    const layout = layoutChart(chart, width);
    const p = new SvgPainter(layout.width, layout.height, null);
    const drawn = drawChart(p, chart, layout, dark ? DARK_INK : PRINT_INK);
    return { lay: layout, svg: p.inner(), marks: drawn };
  }, [chart, width, dark]);
  const [at, setAt] = useState<ChartMark | null>(null);

  const find = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const [x, y] = [e.clientX - r.left, e.clientY - r.top];
    let best: ChartMark | null = null;
    let d = NEAR;
    for (const m of marks) {
      const k = Math.hypot(m.x - x, m.y - y);
      if (k < d) [best, d] = [m, k];
    }
    // サンプルごとの棒は、棒の上ならどこでも
    if (!best && chart.by === "sample") {
      best = marks.find((m) => Math.abs(m.x - x) < lay.band / 2 && y > lay.plot.y && y < lay.plot.y + lay.plot.h) ?? null;
    }
    if (best?.id !== at?.id) {
      setAt(best);
      onHover(best?.id ?? null);
    }
    return best;
  };

  return (
    <figure className="stv-chart" style={{ width: lay.width }}>
      <svg
        width={lay.width} height={lay.height} role="img" aria-label={`${chart.title} ${chart.yLabel}`}
        onMouseMove={find}
        onMouseLeave={() => {
          setAt(null);
          onHover(null);
        }}
        onClick={(e) => {
          const m = find(e);
          if (m) setActive(m.id);
        }}
      >
        <g dangerouslySetInnerHTML={{ __html: svg }} />
        {marks.filter((m) => m.id === hover).map((m) => (
          <circle key={m.id} className="stv-hot" cx={m.x} cy={m.y} r={5} />
        ))}
      </svg>
      {at && (
        <figcaption style={{ left: Math.min(at.x + 8, lay.width - 60), top: at.y - 26 }}>{markText(at, chart.stat)}</figcaption>
      )}
    </figure>
  );
}
