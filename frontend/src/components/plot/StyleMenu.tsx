/** 密度プロットの描き方。ワークシートの全部のタイルと、単一プロットで共通。 */
import { useRef, useState } from "react";
import { canDraw } from "../../render/relief/gl.ts";
import { STYLE_IDS, styleOf, useDisplayStore } from "../../store/display.ts";
import type { PlotStyle } from "../../store/display.ts";
import { useGateStore } from "../../store/gates.ts";
import Icon from "../Icon.tsx";
import { PopMenu } from "../Menu.tsx";

export const STYLE_NAME: Readonly<Record<PlotStyle, string>> = {
  standard: "スタンダード",
  contour: "等高線",
  model: "模型",
  bead: "粒",
};

export default function StyleMenu() {
  const style = useDisplayStore((s) => styleOf(s.plot));
  const relief = useDisplayStore((s) => s.plot.relief);
  const { setPlot } = useDisplayStore.getState();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const close = useRef(() => setAt(null)).current;
  return (
    <>
      <button
        type="button" className="style-btn" title="描き方" aria-haspopup="menu" aria-expanded={!!at}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setAt((v) => (v ? null : { x: r.left, y: r.bottom + 4 }));
        }}
      >
        <Icon name="terrain" />
        <span className="tb-label">{STYLE_NAME[style]}</span>
        <Icon name="chevron-down" size={13} />
      </button>
      {style !== "standard" && (
        <button
          type="button" className="icon sm" aria-pressed={relief} aria-label="立体" title={relief ? "真上から見る" : "立体で見る"}
          onClick={() => {
            // ゲートを選んでいる間は、寝かせて見せている。立てるなら、選ぶのをやめる
            if (!relief) useGateStore.getState().select(null);
            setPlot({ relief: !relief });
          }}
        >
          <Icon name="cube" size={14} />
        </button>
      )}
      {at && (
        <PopMenu
          at={at} ariaLabel="描き方" keep=".style-btn" onClose={close}
          items={STYLE_IDS.map((id) => ({
            label: STYLE_NAME[id],
            icon: id === style ? "check" as const : undefined,
            disabled: id !== "standard" && !canDraw(),
            title: id !== "standard" && !canDraw() ? "この環境では、立体の図を描けません（WebGL2 がありません）" : undefined,
            run: () => setPlot({ style: id }),
          }))}
        />
      )}
    </>
  );
}
