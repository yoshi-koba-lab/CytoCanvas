/**
 * 横に開くペイン。見出しを押すと畳み、中央との境目を引くと幅が変わる。
 * ★幅はこの端末の好みとして覚える（store/prefs.ts）。文字の大きさを変えると一緒に伸び縮みする。
 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { beginDrag } from "../lib/drag.ts";
import type { DragSession } from "../lib/drag.ts";
import { PANE, paneWidth, usePrefs, useRem } from "../store/prefs.ts";
import type { PaneId } from "../store/prefs.ts";
import { useViewStore } from "../store/view.ts";
import Icon from "./Icon.tsx";

/** 畳んだときに残す幅（px）。 */
const RAIL = 22;

export interface PaneState {
  id: PaneId;
  open: boolean;
  /** 列の幅（CSS）。窓が狭いときは、下限まで縮んで中央に譲る。 */
  track: string;
  dragging: boolean;
  /** 引いている間の幅。離すまで覚えない。 */
  drag: (px: number | null) => void;
}

export function usePane(id: PaneId): PaneState {
  const saved = usePrefs((s) => s.panes[id]);
  const open = useViewStore((s) => s.panes[id]);
  const k = useRem() / 16;
  const [live, setLive] = useState<number | null>(null);
  const [min, max] = open ? [PANE[id].min * k, live ?? saved * k] : [RAIL, RAIL];
  return {
    id, open, dragging: live !== null, drag: setLive,
    track: `minmax(${Math.round(min)}px, ${Math.round(max)}px)`,
  };
}

interface PaneProps {
  pane: PaneState;
  name: string;
  count?: number;
  /** 見出しの右に置くもの。 */
  actions?: ReactNode;
  children: ReactNode;
}

export default function Pane({ pane, name, count, actions, children }: PaneProps) {
  const { id, open } = pane;
  const side = id === "left" ? "left" : "right";
  const label = `${name}を${open ? "畳む" : "開く"}`;
  // 畳む向きは画面の外側
  const outward = (side === "left") === open;
  return (
    <aside className={open ? side : `${side} collapsed`}>
      <div className="pane-head">
        <button
          type="button"
          className="pane-toggle"
          aria-expanded={open}
          aria-label={label}
          title={label}
          onClick={() => useViewStore.getState().setPane(id, !open)}
        >
          {open && <span className="eyebrow">{name}</span>}
          {open && !!count && <span className="badge">{count}</span>}
          <Icon className="pane-chev" name={outward ? "chevron-left" : "chevron-right"} size={13} />
        </button>
        {open && actions}
      </div>
      {open && children}
      {open && <Splitter pane={pane} name={name} grow={side === "left" ? 1 : -1} />}
    </aside>
  );
}

function Splitter({ pane, name, grow }: { pane: PaneState; name: string; grow: 1 | -1 }) {
  const { id, drag } = pane;
  const saved = usePrefs((s) => s.panes[id]);
  const k = useRem() / 16;
  const session = useRef<DragSession | null>(null);
  useEffect(() => () => session.current?.stop(), []);

  const save = (w: number) => {
    const { panes, set } = usePrefs.getState();
    set({ panes: { ...panes, [id]: paneWidth(id, w) } });
  };

  return (
    <div
      className="pane-split"
      role="separator"
      aria-orientation="vertical"
      aria-label={`${name}の幅`}
      aria-valuenow={saved}
      aria-valuemin={PANE[id].min}
      aria-valuemax={PANE[id].max}
      tabIndex={0}
      onMouseDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const x0 = e.clientX;
        // 窓が狭くて縮んでいるときは、見えている幅から引く
        const from = e.currentTarget.parentElement!.offsetWidth / k;
        let w: number | null = null;
        session.current = beginDrag({
          onMove: (ev) => {
            w = paneWidth(id, from + ((ev.clientX - x0) * grow) / k);
            drag(w * k);
          },
          onEnd: (_, canceled) => {
            if (!canceled && w !== null) save(w);
            drag(null);
          },
        });
      }}
      onDoubleClick={() => save(PANE[id].normal)}
      onKeyDown={(e) => {
        const by = { ArrowLeft: -8, ArrowRight: 8 }[e.key];
        if (!by) return;
        e.preventDefault();
        save(saved + by * grow);
      }}
    />
  );
}
