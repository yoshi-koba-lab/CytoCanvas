/** ワークシートの道具の列。 */
import { useCompStore } from "../../store/comp.ts";
import { useLayoutStore } from "../../store/layout.ts";
import { sampleStem } from "../../store/exports.ts";
import { everySample, exportFigure } from "../../store/figure.ts";
import type { FigurePage } from "../../store/figure.ts";
import { sampleSections, stepSample } from "../../store/sampleGroups.ts";
import { displayName, useSessionStore } from "../../store/session.ts";
import ExportMenu from "../ExportMenu.tsx";
import GateTools from "../gates/GateTools.tsx";
import Icon from "../Icon.tsx";
import Menu from "../Menu.tsx";
import LookMenu from "../plot/LookMenu.tsx";
import StyleMenu from "../plot/StyleMenu.tsx";
import Toolbar from "../plot/Toolbar.tsx";

export interface WorksheetBarProps {
  page: () => FigurePage;
  onArrange: (auto: boolean) => void;
  onAdd: () => void;
  onReset: () => void;
}

export default function WorksheetBar({ page, onArrange, onAdd, onReset }: WorksheetBarProps) {
  const auto = useLayoutStore((s) => s.autoArrange);
  const empty = useLayoutStore((s) => !s.tiles.length);
  const pinned = useLayoutStore((s) => s.tiles.some((t) => t.sampleId));
  const samples = useSessionStore((s) => s.samples);
  const activeId = useSessionStore((s) => s.activeSampleId);
  const groups = useCompStore((s) => s.groups);
  const setActive = useSessionStore((s) => s.setActiveSample);
  const active = samples.find((s) => s.sample_id === activeId);
  return (
    <Toolbar>
      <div className="btn-group" role="group" aria-label="並べ方">
        <button type="button" className="icon sm" aria-pressed={auto} aria-label="整列" title="整列" onClick={() => onArrange(true)}>
          <Icon name="grid" size={14} />
        </button>
        <button type="button" className="icon sm" aria-pressed={!auto} aria-label="自由配置" title="自由配置" onClick={() => onArrange(false)}>
          <Icon name="free" size={14} />
        </button>
      </div>
      <button type="button" className="sm" title="タイルを追加" onClick={onAdd}>
        <Icon name="add" size={13} />
        <span className="tb-label">追加</span>
      </button>
      <span className="sep" />
      <GateTools />
      <span className="sep" />
      <div className="tb-sample">
        <button
          type="button" className="icon sm ghost" aria-label="前のサンプル" title="前のサンプル（⌥↑）"
          disabled={samples.length < 2} onClick={() => stepSample(-1)}
        >
          <Icon name="chevron-left" size={13} />
        </button>
        <select aria-label="サンプル" value={activeId ?? ""} onChange={(e) => setActive(e.target.value)}>
          {sampleSections(samples, groups).flatMap((g) => g.samples).map((s) => (
            <option key={s.sample_id} value={s.sample_id}>{displayName(s)}</option>
          ))}
        </select>
        <button
          type="button" className="icon sm ghost" aria-label="次のサンプル" title="次のサンプル（⌥↓）"
          disabled={samples.length < 2} onClick={() => stepSample(1)}
        >
          <Icon name="chevron-right" size={13} />
        </button>
      </div>
      <span className="spacer" />
      <StyleMenu />
      <LookMenu />
      <ExportMenu
        save={(format) => void exportFigure(format, [page()], active ? `${sampleStem(active)}_gating` : "gating")}
        all={() => {
          const pages = everySample(page());
          return {
            label: "全サンプルを1つの PDF に",
            note: `${pages.length} ページ`,
            save: () => void exportFigure("pdf", pages, "all_samples_gating"),
          };
        }}
        disabled={empty}
      />
      <Menu
        className="icon ghost" ariaLabel="そのほか" align="right"
        items={() => [
          ...(pinned
            ? [{
                label: "全タイルを選択中のサンプルに合わせる",
                run: () => useLayoutStore.getState().setAllSamples(null),
              }]
            : []),
          { label: "初期化（空のタイル1枚にする）", run: onReset },
        ]}
      >
        <Icon name="more" />
      </Menu>
    </Toolbar>
  );
}
