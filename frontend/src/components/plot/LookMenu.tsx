/** プロットの見せ方（配色・背景・ゲートの名前など）。ワークシートと単一プロットで共通。 */
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { COLORMAP_LIST, colormapGradient } from "../../render/colormap.ts";
import type { Background } from "../../render/colormap.ts";
import { useDisplayStore } from "../../store/display.ts";
import { useGateEditStore } from "../../store/gateEdit.ts";
import Icon from "../Icon.tsx";
import { useMenuKeys } from "../Menu.tsx";
import { usePopover } from "../usePopover.ts";

export default function LookMenu() {
  const button = useRef<HTMLButtonElement | null>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const close = useRef(() => setAt(null)).current;
  return (
    <>
      <button
        ref={button}
        type="button"
        className="look-btn"
        title="表示"
        aria-haspopup="dialog"
        aria-expanded={!!at}
        onClick={() => {
          const r = button.current!.getBoundingClientRect();
          setAt((v) => (v ? null : { x: r.left, y: r.bottom + 4 }));
        }}
      >
        <Icon name="tune" />
        <span className="tb-label">表示</span>
        <Icon name="chevron-down" size={13} />
      </button>
      {at && createPortal(<Panel at={at} onClose={close} />, document.body)}
    </>
  );
}

function Panel({ at, onClose }: { at: { x: number; y: number }; onClose: () => void }) {
  const { ref, pos } = usePopover(at, onClose, ".look-btn");
  useMenuKeys(ref, true, onClose);
  const { colormap, colormapReverse, background, backgroundLocked, showOutliers, histSmooth } = useDisplayStore((s) => s.plot);
  const { setColormap, setColormapReverse, setBackground, resetBackground, setPlot } = useDisplayStore.getState();
  const { showAll, showLabels, setShowAll, setShowLabels } = useGateEditStore();

  const check = (label: string, on: boolean, set: (on: boolean) => void) => (
    <label className="menu-item look-check">
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
      <span className="menu-label">{label}</span>
    </label>
  );
  const paper = (id: Background | null, label: string) => (
    <button
      type="button"
      className="sm"
      aria-pressed={id ? backgroundLocked && background === id : !backgroundLocked}
      onClick={() => (id ? setBackground(id) : resetBackground())}
    >
      {label}
    </button>
  );
  return (
    <div ref={ref} className="menu pop look" role="dialog" aria-label="プロットの見せ方" style={pos}>
      <div className="look-maps">
        {COLORMAP_LIST.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={c.id === colormap}
            title={c.desc}
            onClick={() => setColormap(c.id)}
          >
            <i style={{ background: colormapGradient(c.id, colormapReverse) }} />
            <span className="truncate">{c.label.replace(/（.*/, "")}</span>
          </button>
        ))}
      </div>
      {check("配色を逆にする", colormapReverse, setColormapReverse)}
      <div className="look-row">
        背景
        <span className="btn-group">
          {paper("light", "白")}
          {paper("dark", "黒")}
          {paper(null, "自動")}
        </span>
      </div>
      <div className="menu-sep" />
      {check("等高線の外の細胞を点で描く", showOutliers, (on) => setPlot({ showOutliers: on }))}
      {check("ヒストグラムをなめらかにする", histSmooth, (on) => setPlot({ histSmooth: on }))}
      {check("ゲートの名前と割合", showLabels, setShowLabels)}
      {check("ほかの階層のゲートも描く", showAll, setShowAll)}
    </div>
  );
}
