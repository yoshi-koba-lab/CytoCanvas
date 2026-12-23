/** 図の書き出し（ワークシート・単一プロット・統計のグラフで共通）。 */
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDocumentStore } from "../store/document.ts";
import type { FigureFormat } from "../store/figure.ts";
import { FIGURE_DPI, usePrefs } from "../store/prefs.ts";
import Icon from "./Icon.tsx";
import { usePopover } from "./usePopover.ts";

const FORMATS: { format: FigureFormat; label: string }[] = [
  { format: "pdf", label: "PDF" },
  { format: "png", label: "PNG" },
  { format: "svg", label: "SVG" },
];

export interface ExportMenuProps {
  save: (format: FigureFormat) => void;
  /** まとめて出す（ワークシートの全サンプル）。開いたときに数える。 */
  all?: () => { label: string; note: string; save: () => void };
  /** サンプル名と日時を入れるかを選べる。 */
  heading?: boolean;
  disabled?: boolean;
}

export default function ExportMenu({ save, all, heading = true, disabled }: ExportMenuProps) {
  const button = useRef<HTMLButtonElement | null>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const busy = useDocumentStore((s) => s.busy !== null);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="export-btn"
        title="Export"
        disabled={disabled || busy}
        aria-haspopup="dialog"
        aria-expanded={!!at}
        onClick={() => {
          const r = button.current!.getBoundingClientRect();
          setAt((v) => (v ? null : { x: r.left, y: r.bottom + 4 }));
        }}
      >
        <Icon name="export" />
        <span className="tb-label">Export</span>
        <Icon name="chevron-down" size={13} />
      </button>
      {at && createPortal(
        <Panel at={at} close={() => setAt(null)} save={save} all={all} heading={heading} />,
        document.body,
      )}
    </>
  );
}

function Panel(props: Omit<ExportMenuProps, "disabled"> & { at: { x: number; y: number }; close: () => void }) {
  const { at, close, save, heading } = props;
  const [all] = useState(() => props.all?.());
  const { ref, pos } = usePopover(at, close, ".export-btn");
  const { figureDpi, figureHeading, set } = usePrefs();
  const run = (go: () => void) => () => {
    close();
    go();
  };
  return (
    <div
      ref={ref}
      className="menu export-pop"
      style={pos}
      role="dialog"
      aria-label="図の書き出し"
    >
      <div className="export-formats">
        {FORMATS.map(({ format, label }) => (
          <button key={format} type="button" autoFocus={format === "pdf"} onClick={run(() => save(format))}>
            {label}
          </button>
        ))}
      </div>
      {all && (
        <button type="button" className="menu-item" onClick={run(all.save)}>
          <span className="menu-label">{all.label}</span>
          <span className="menu-note">{all.note}</span>
        </button>
      )}
      <div className="menu-sep" />
      <label className="export-row">
        PNG の解像度
        <select value={figureDpi} onChange={(e) => set({ figureDpi: Number(e.target.value) })}>
          {FIGURE_DPI.map((d) => (
            <option key={d} value={d}>
              {d} dpi
            </option>
          ))}
        </select>
      </label>
      {heading && (
        <label className="export-row">
          サンプル名と日時を入れる
          <input
            type="checkbox"
            checked={figureHeading}
            onChange={(e) => set({ figureHeading: e.target.checked })}
          />
        </label>
      )}
    </div>
  );
}
