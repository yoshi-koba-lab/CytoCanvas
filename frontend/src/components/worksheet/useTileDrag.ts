/**
 * タイルを掴んで動かす。見出しで移動（整列中は並べ替え）、右下の角で大きさ。
 *
 * 動かしている間は要素の見た目だけを変え、書類には離したときに1回だけ書く。
 */
import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import { useLayoutStore } from "../../store/layout.ts";
import { MAX_TILE_H, MAX_TILE_W, MIN_TILE_H, MIN_TILE_W } from "../../layout/tiles.ts";
import type { Tile, TileFrame } from "../../layout/tiles.ts";

export interface Drop {
  id: string;
  after: boolean;
}

export interface TileDragOptions {
  scroller: RefObject<HTMLElement | null>;
  /** 整列中か。 */
  auto: boolean;
  /** 自由配置での、いまの置き場所。 */
  frameOf: (t: Tile) => TileFrame;
  /** 整列中の1枚の大きさ。 */
  size: { w: number; h: number };
  /** 整列中に角を引いている間の、望みの幅。離したら null。 */
  onTrial: (width: number | null) => void;
  /** 望みの幅で並べたときの、実際の幅。 */
  fit: (width: number) => number;
}

const START_PX = 4;
const clamp = (v: number, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, v)));

/** `id` を `drop` の前か後ろへ移したときの、新しい番号。動かないなら null。 */
export function dropIndex(ids: readonly string[], id: string, drop: Drop): number | null {
  const from = ids.indexOf(id);
  const at = ids.indexOf(drop.id) + (drop.after ? 1 : 0);
  const to = at > from ? at - 1 : at;
  return from < 0 || to === from ? null : to;
}

/** 動かしたあとの click を1回だけ止める（見出しのボタンが押されたことにならない）。 */
function swallowClick(): void {
  const stop = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  window.setTimeout(() => window.removeEventListener("click", stop, true));
}

export function useTileDrag(o: TileDragOptions) {
  const [moving, setMoving] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const now = useRef(o);
  now.current = o;
  const session = useRef<DragSession | null>(null);
  useEffect(() => () => session.current?.stop(), []);

  const elementOf = (id: string) =>
    now.current.scroller.current?.querySelector<HTMLElement>(`[data-tile-id="${id}"]`) ?? null;

  /** `step` は動いている間、`done` は動かして離したとき、`undo` は見た目を戻す。 */
  const begin = (
    e: React.MouseEvent,
    tile: Tile,
    step: (dx: number, dy: number, ev: MouseEvent) => void,
    done: (dx: number, dy: number) => void,
    undo: () => void,
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    session.current?.stop();
    const [x, y] = [e.clientX, e.clientY];
    let moved = false;
    session.current = beginDrag({
      onMove: (ev) => {
        const [dx, dy] = [ev.clientX - x, ev.clientY - y];
        if (!moved && Math.hypot(dx, dy) < START_PX) return;
        if (!moved) setMoving(tile.id);
        moved = true;
        step(dx, dy, ev);
      },
      onEnd: (ev, canceled) => {
        setMoving(null);
        undo();
        if (!moved) return;
        swallowClick();
        if (ev && !canceled) done(ev.clientX - x, ev.clientY - y);
      },
    });
  };

  const onHead = (e: React.MouseEvent, tile: Tile) => {
    const el = elementOf(tile.id);
    if (!el) return;
    const { auto, frameOf } = now.current;
    const from = auto ? null : frameOf(tile);
    let target: Drop | null = null;
    begin(e, tile, (dx, dy, ev) => {
      if (from) {
        el.style.left = `${Math.max(0, from.x + dx)}px`;
        el.style.top = `${Math.max(0, from.y + dy)}px`;
        return;
      }
      el.style.translate = `${dx}px ${dy}px`;
      for (const hit of document.elementsFromPoint(ev.clientX, ev.clientY)) {
        const over = hit.closest<HTMLElement>("[data-tile-id]");
        if (!over || over === el) continue;
        const r = over.getBoundingClientRect();
        target = { id: over.dataset.tileId!, after: ev.clientX > r.left + r.width / 2 };
        setDrop(target);
        break;
      }
    }, (dx, dy) => {
      const { moveTile, setTileFrame, tiles } = useLayoutStore.getState();
      if (from) {
        setTileFrame(tile.id, { ...from, x: Math.max(0, from.x + dx), y: Math.max(0, from.y + dy) });
      } else if (target) {
        const to = dropIndex(tiles.map((t) => t.id), tile.id, target);
        if (to !== null) moveTile(tile.id, to);
      }
    }, () => {
      el.style.translate = "";
      if (from) Object.assign(el.style, { left: `${from.x}px`, top: `${from.y}px` });
      setDrop(null);
    });
  };

  const onCorner = (e: React.MouseEvent, tile: Tile) => {
    const el = elementOf(tile.id);
    if (!el) return;
    e.stopPropagation();
    const { auto, frameOf, size } = now.current;
    if (auto) {
      const ratio = size.w / size.h;
      const widthAt = (dx: number, dy: number) =>
        clamp(size.w + (Math.abs(dx) >= Math.abs(dy * ratio) ? dx : dy * ratio), MIN_TILE_W, MAX_TILE_W);
      begin(
        e, tile,
        (dx, dy) => now.current.onTrial(widthAt(dx, dy)),
        (dx, dy) => useLayoutStore.getState().setTileSize(now.current.fit(widthAt(dx, dy))),
        () => now.current.onTrial(null),
      );
      return;
    }
    const from = frameOf(tile);
    const sizeAt = (dx: number, dy: number) => ({
      w: clamp(from.w + dx, MIN_TILE_W, MAX_TILE_W),
      h: clamp(from.h + dy, MIN_TILE_H, MAX_TILE_H),
    });
    const paint = ({ w, h }: { w: number; h: number }) =>
      Object.assign(el.style, { width: `${w}px`, height: `${h}px` });
    begin(
      e, tile,
      (dx, dy) => paint(sizeAt(dx, dy)),
      (dx, dy) => useLayoutStore.getState().setTileFrame(tile.id, { ...from, ...sizeAt(dx, dy) }),
      () => paint(from),
    );
  };

  return { moving, drop, onHead, onCorner };
}
