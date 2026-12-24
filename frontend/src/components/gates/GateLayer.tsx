/**
 * プロットの上のゲート：描く・選ぶ・動かす・新しく引く。どのプロットにも同じものが載る。
 *
 * 押した・動かしたは、プロットの枠（`area`）で先に受け取る。ゲートが使わなかったものだけが、
 * 拡大などのプロット自身の操作に渡る。離したあとは、サーバが受け取るまで、離した形のまま
 * 見せておく（いったん元の位置へ跳ね戻らない）。
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import { hitLabel, labelSpot, placeLabels } from "../../layout/gateLabels.ts";
import type { Label } from "../../layout/gateLabels.ts";
import { sheetSummit } from "../../layout/relief.ts";
import type { Relief } from "../../layout/relief.ts";
import { hitRelief, placeRelief, reliefSize, wishOf } from "../../layout/reliefLabels.ts";
import type { Ax, Drawable, Geom, Px } from "../../layout/gateShape.ts";
import type { GateCursor } from "../../layout/gateDrag.ts";
import {
  cornerIdx,
  cornerPx,
  crossRepeats,
  geomToGate,
  intoPlot,
  makeAx,
  outlinePx,
  pathD,
  pxv,
  rangeParts,
  straightenPolyPx,
  vpx,
} from "../../layout/gateShape.ts";
import {
  HIT_PX,
  applyHandle,
  cursorForHandle,
  handlesFor,
  hitGate,
  hitHandle,
  hitInside,
  moveGeom,
  openAtBorder,
} from "../../layout/gateDrag.ts";
import { gateColorOf, gateText, quadrantGroupOf } from "../../lib/gates.ts";
import { backgroundCss, gateInk } from "../../render/colormap.ts";
import type { Background } from "../../render/colormap.ts";
import { toHex } from "../../render/oklch.ts";
import { gateTone, nameInk } from "../../render/relief/look.ts";
import { gateAt } from "../../store/autoGate.ts";
import { useCompDragMode } from "../../store/comp.ts";
import type { PlotMode } from "../../store/display.ts";
import { createGate, createQuadrants, reshapeGate, useGateEditStore } from "../../store/gateEdit.ts";
import { useGateStore } from "../../store/gates.ts";
import { useCountsOf } from "../../store/gateCounts.ts";
import { useGatesFor } from "../../store/gateScope.ts";
import { useUIStore } from "../../store/ui.ts";
import { openPopulation } from "../../store/view.ts";
import type { PlotAxis } from "../plot/frame.ts";
import GateMenu from "./GateMenu.tsx";
import ReliefLabels from "./ReliefLabels.tsx";

export interface GateLayerProps {
  /** プロットの枠。操作を受け取り、カーソルの形を付ける。 */
  area: HTMLElement | null;
  width: number;
  height: number;
  x: PlotAxis;
  y: PlotAxis;
  sampleId: string | null;
  /** まとめて描いているサンプル。件数は、その合計になる。 */
  pool?: readonly string[] | null;
  /** 表示している母集団。新しいゲートの親になる。 */
  gateId: string | null;
  mode: PlotMode;
  background: Background;
  /** 載せるゲートと、そのうち点線で描くもの（useGateShapes.ts）。 */
  shapes: readonly Drawable[];
  dashes: ReadonlyMap<string, string>;
  /** 名前の文字の大きさ（px）。 */
  fontSize: number;
  /** 名前を置けない場所（凡例）。 */
  taken?: readonly Label[];
  /** 件数と、割合の小数2桁まで出す。 */
  detailed?: boolean;
  /** 選択中のプロットか（ハンドルを出しておく）。 */
  active?: boolean;
  /** 立体の図に載せるとき。山が立っている間（up）は、実線は絵の中にあり、名前は山頂に立てる。 */
  over?: { relief: Relief; seen: Relief["own"]; up: boolean } | null;
  /** 引いている・動かしている間は true。 */
  onBusy?: (busy: boolean) => void;
}

/** ドラッグや作図の途中。 */
type Act =
  | { kind: "box"; tool: "rect" | "ellipse"; from: Px; to: Px }
  | { kind: "interval"; from: Px; to: Px }
  | { kind: "poly"; pts: Px[]; to: Px }
  | { kind: "move"; shape: Drawable; from: Px; to: Px }
  /** `base` は、辺の中点を掴んだときは、もう頂点を1つ足した形。 */
  | { kind: "handle"; shape: Drawable; base: Geom; handle: string; from: Px; to: Px; added: boolean };

/** これより小さい動きは、押しただけとみなす（px）。 */
const MOVE_PX = 3;
const DRAW_PX = 4;

const dist = (a: Px, b: Px) => Math.hypot(a.x - b.x, a.y - b.y);

/** 描いている点。枠の近くと外は、枠の上に置く（楕円だけは、はみ出せる）。 */
const drawnAt = (act: Act, q: Px, ax: Ax, ay: Ax): Px =>
  act.kind === "poly" || act.kind === "interval" || (act.kind === "box" && act.tool === "rect")
    ? intoPlot(q, ax, ay) : q;

/** 途中の形（掴んでいるゲートの）。 */
function draft(act: Act | null, ax: Ax, ay: Ax): Geom | null {
  if (act?.kind === "handle") return openAtBorder(applyHandle(act.base, act.handle, act.to, ax, ay), ax, ay);
  if (act?.kind !== "move") return null;
  return dist(act.from, act.to) < MOVE_PX
    ? act.shape.geom
    : openAtBorder(moveGeom(act.shape.geom, act.to.x - act.from.x, act.to.y - act.from.y, ax, ay), ax, ay);
}

export default function GateLayer(p: GateLayerProps) {
  const { area, width, height, x, y, sampleId, gateId, mode, background, shapes, over, onBusy } = p;
  const root = useRef<SVGGElement | null>(null);
  const clip = `gate-clip-${useId().replace(/\W/g, "")}`;

  const gates = useGatesFor(sampleId);
  const counts = useCountsOf(sampleId, p.pool ?? null);
  const selectedId = useGateStore((s) => s.selectedGateId);
  const showLabels = useGateEditStore((s) => s.showLabels);
  const compDrag = useCompDragMode((s) => s.enabled);

  const hist = mode === "hist";
  const ax = useMemo(() => makeAx(x.spec, x.range, width, false), [x.spec, x.range, width]);
  const ay = useMemo(() => makeAx(y.spec, y.range, height, true), [y.spec, y.range, height]);

  // ---- 途中の状態。いまの値は ref、描き直しは state で
  const [act, setAct] = useState<Act | null>(null);
  const [hover, setHover] = useState(false);
  const [menu, setMenu] = useState<{ gateId: string; x: number; y: number } | null>(null);
  const live = {
    ax, ay, shapes, width, height, x, y, hist, sampleId, gateId, named: (_: Px): string | null => null,
  };
  const now = useRef(live);
  now.current = live;
  const busy = useRef<{ act: Act | null; saving: boolean; drag: DragSession | null }>({
    act: null, saving: false, drag: null,
  });

  const { set, cancel, hold } = useMemo(() => {
    const b = busy.current;
    const set = (next: Act | null) => {
      b.act = next;
      b.saving = false;
      setAct(next);
    };
    return {
      set,
      /** 途中のものを捨てる。 */
      cancel: () => {
        const { drag } = b;
        b.drag = null;
        drag?.stop();
        if (b.act) set(null);
      },
      /** サーバが受け取るまで、離した形のまま見せる。 */
      hold: (done: Act, run: Promise<unknown>) => {
        set(done);
        b.saving = true;
        void run.finally(() => {
          if (b.act === done) set(null);
        });
      },
    };
  }, []);

  const editing = act !== null;
  useEffect(() => onBusy?.(editing), [onBusy, editing]);

  // 軸・サンプルが変わったら、途中のものは意味を失う
  useEffect(() => cancel, [cancel, x.channel, y.channel, sampleId, gateId, mode, compDrag]);

  // ---- 操作
  useEffect(() => {
    if (!area) return;
    const b = busy.current;
    const warn = (s: string) => useUIStore.getState().push("warning", s);

    const at = (ev: MouseEvent): Px | null => {
      const inv = root.current?.getScreenCTM()?.inverse();
      if (!inv) return null;
      const { clientX: u, clientY: v } = ev;
      return { x: u * inv.a + v * inv.c + inv.e, y: u * inv.b + v * inv.d + inv.f };
    };
    /** プロットの中を押したときだけ、その点。上に載っているボタンなどは除く。 */
    const inside = (ev: MouseEvent): Px | null => {
      if (useCompDragMode.getState().enabled) return null;
      if (ev.target instanceof Element && ev.target.closest("button, input, [data-axis-rail]")) return null;
      const q = at(ev);
      const { width: w, height: h } = now.current;
      return q && q.x >= -2 && q.x <= w + 2 && q.y >= -2 && q.y <= h + 2 ? q : null;
    };
    const take = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      // 既定の動作を止めると、書きかけの欄が確定しないまま残る
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    };
    /** 名前の上なら、そのゲート。名前は線より手前に見えている。 */
    const named = (q: Px) => {
      const { shapes, named } = now.current;
      const id = named(q);
      return id === null ? null : (shapes.find((d) => d.gate.id === id) ?? null);
    };
    const cursor = (c: GateCursor | null) => {
      if (c) area.dataset.gateCursor = c;
      else delete area.dataset.gateCursor;
    };
    const drawing = () => (b.saving ? null : b.act);
    const on = () => ({ sampleId: now.current.sampleId, gateId: now.current.gateId });
    const channels = () => [now.current.x.channel!, now.current.y.channel!] as [string, string];
    const toSelect = () => useGateEditStore.getState().setTool("select");

    const finishPoly = (pts: Px[]) => {
      const { ax, ay } = now.current;
      const clean = pts.filter((q, i) => i === 0 || dist(q, pts[i - 1]!) >= DRAW_PX);
      if (clean.length < 3) {
        cancel();
        warn("多角形には3点以上が必要です。");
        return;
      }
      hold({ kind: "poly", pts: clean, to: clean[0]! }, createGate(geomToGate(
        { type: "polygon" as const, channels: channels() },
        openAtBorder(straightenPolyPx(clean, ax, ay), ax, ay),
      ), on()));
      toSelect();
    };

    /** 離した。 */
    const finish = (done: Act) => {
      const { ax, ay, sampleId: sid } = now.current;
      if (done.kind === "box") {
        const { from, to } = done;
        if (Math.abs(to.x - from.x) < DRAW_PX || Math.abs(to.y - from.y) < DRAW_PX) return set(null);
        const [x0, x1, y0, y1] = [pxv(ax, from.x), pxv(ax, to.x), pxv(ay, from.y), pxv(ay, to.y)];
        const geom: Geom = done.tool === "rect"
          ? openAtBorder({ k: "rect", x0, x1, y0, y1 }, ax, ay)
          : {
              k: "ellipse", cx: (x0 + x1) / 2, cy: (y0 + y1) / 2,
              rx: Math.abs(x1 - x0) / 2, ry: Math.abs(y1 - y0) / 2, a: 0,
            };
        hold(done, createGate(geomToGate({ type: done.tool, channels: channels() }, geom), on()));
        toSelect();
      } else if (done.kind === "interval") {
        if (Math.abs(done.to.x - done.from.x) < DRAW_PX) return set(null);
        const geom = openAtBorder({ k: "rangeX", lo: pxv(ax, done.from.x), hi: pxv(ax, done.to.x) }, ax, ay);
        hold(done, createGate(geomToGate({ type: "range" as const, channels: [channels()[0]] }, geom), on()));
        toSelect();
      } else if (done.kind !== "poly") {
        // 辺の中点は、押しただけでも頂点が増える
        const still = dist(done.from, done.to) < (done.kind === "move" ? MOVE_PX : 2);
        if (still && !(done.kind === "handle" && done.added)) return set(null);
        const kept = still ? { ...done, to: done.from } : done;
        const next = draft(kept, ax, ay)!;
        hold(kept, reshapeGate(
          kept.shape.gate,
          (g) => geomToGate(g, next.k === "quad" ? { ...next, q: g.quadrant ?? next.q } : next),
          sid,
        ));
      }
    };

    const drag = (begun: Exclude<Act, { kind: "poly" }>) => {
      const { ax, ay } = now.current;
      const first = { ...begun, from: drawnAt(begun, begun.from, ax, ay) };
      set(first);
      cursor(
        first.kind === "move" ? "grabbing"
          : first.kind === "handle" ? cursorForHandle(first.base.k, first.handle) : "crosshair");
      b.drag = beginDrag({
        onMove: (ev) => {
          const to = at(ev);
          if (to && b.act) set({ ...b.act, to: drawnAt(b.act, to, ax, ay) });
        },
        onEnd: (ev, canceled) => {
          b.drag = null;
          cursor(null);
          if (!b.act) return;
          if (canceled || !ev) set(null);
          else finish({ ...b.act, to: drawnAt(b.act, at(ev) ?? b.act.to, ax, ay) });
        },
      });
    };

    const onDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      const q = inside(ev);
      if (!q) return;
      const { ax, ay, shapes, hist, x, y } = now.current;
      const cur = drawing();
      if (cur?.kind === "poly") {
        take(ev);
        // 始点に戻ったら閉じる
        if (cur.pts.length >= 3 && dist(q, cur.pts[0]!) <= HIT_PX) finishPoly(cur.pts);
        else set({ kind: "poly", pts: [...cur.pts, drawnAt(cur, q, ax, ay)], to: q });
        return;
      }

      const { tool } = useGateEditStore.getState();
      if (tool !== "select") {
        take(ev);
        if (!x.channel) return;
        if (tool === "auto") {
          toSelect();
          void gateAt({ on: on(), x, y: hist ? null : y, ax, ay, at: q, pool: p.pool ? [...p.pool] : null });
          return;
        }
        // ヒストグラムには横の幅しか無いので、四角は区間になる
        if (tool === "interval" || (hist && tool === "rect")) {
          drag({ kind: "interval", from: q, to: q });
        } else if (hist || !y.channel) {
          warn("ヒストグラムに引けるのは区間だけです。");
        } else if (tool === "polygon") {
          set({ kind: "poly", pts: [intoPlot(q, ax, ay)], to: q });
        } else if (tool === "quadrant") {
          void createQuadrants(channels(), [pxv(ax, q.x), pxv(ay, q.y)], on());
          toSelect();
        } else {
          drag({ kind: "box", tool, from: q, to: q });
        }
        return;
      }

      const { selectedGateId, select } = useGateStore.getState();
      const sel = shapes.find((d) => d.gate.id === selectedGateId && d.editable);
      const handle = sel && hitHandle(sel.geom, q, ax, ay);
      if (sel && handle) {
        take(ev);
        // 辺の中点を掴んだら、そこに頂点を足して、その頂点を動かす
        const added = handle.startsWith("m");
        drag({
          kind: "handle", shape: sel, from: q, to: q, added,
          base: added ? applyHandle(sel.geom, handle, q, ax, ay) : sel.geom,
          handle: added ? `v${Number(handle.slice(1)) + 1}` : handle,
        });
        return;
      }
      const hit = named(q) ?? hitGate(shapes, q, ax, ay, selectedGateId);
      if (hit) {
        take(ev);
        select(hit.gate.id);
        if (hit.editable) drag({ kind: "move", shape: hit, from: q, to: q });
      } else if (selectedGateId) {
        select(null);
      }
    };

    const onDouble = (ev: MouseEvent) => {
      const q = inside(ev);
      if (!q) return;
      const cur = drawing();
      if (cur?.kind === "poly") {
        take(ev);
        finishPoly(cur.pts);
        return;
      }
      if (useGateEditStore.getState().tool !== "select") {
        take(ev);
        return;
      }
      const { ax, ay, shapes } = now.current;
      const hit = named(q) ?? hitInside(shapes, q, ax, ay);
      if (!hit) return;
      take(ev);
      cancel();
      openPopulation(hit.gate.id, null);
    };

    const onContext = (ev: MouseEvent) => {
      const q = inside(ev);
      if (!q) return;
      const cur = drawing();
      if (cur?.kind === "poly") {
        take(ev);
        finishPoly(cur.pts);
        return;
      }
      const { ax, ay, shapes, sampleId: sid } = now.current;
      const { selectedGateId, select } = useGateStore.getState();
      const sel = shapes.find((d) => d.gate.id === selectedGateId && d.editable);
      const handle = sel && hitHandle(sel.geom, q, ax, ay);
      if (sel?.geom.k === "poly" && handle?.startsWith("v")) {
        take(ev);
        const { geom } = sel;
        const j = Number(handle.slice(1));
        if (cornerIdx(geom).length <= 3) return warn("多角形は3点より少なくできません。");
        const next: Geom = geom.corners
          ? straightenPolyPx(cornerPx(geom, ax, ay).filter((_, k) => k !== j), ax, ay)
          : { ...geom, pts: geom.pts.filter((_, k) => k !== j) };
        void reshapeGate(sel.gate, (g) => geomToGate(g, next), sid);
        return;
      }
      const hit = named(q) ?? hitGate(shapes, q, ax, ay, null) ?? hitInside(shapes, q, ax, ay);
      if (!hit) return;
      take(ev);
      select(hit.gate.id);
      setMenu({ gateId: hit.gate.id, x: ev.clientX, y: ev.clientY });
    };

    const onMove = (ev: MouseEvent) => {
      if (b.drag) return;
      const cur = drawing();
      const q = inside(ev);
      if (cur?.kind === "poly") {
        const to = at(ev);
        if (to) set({ ...cur, to });
        return;
      }
      if (!q || useGateEditStore.getState().tool !== "select") return cursor(null);
      const { ax, ay, shapes } = now.current;
      const { selectedGateId } = useGateStore.getState();
      const sel = shapes.find((d) => d.gate.id === selectedGateId && d.editable);
      const handle = sel && hitHandle(sel.geom, q, ax, ay);
      if (sel && handle) cursor(cursorForHandle(sel.geom.k, handle));
      else cursor(named(q) ?? hitGate(shapes, q, ax, ay, selectedGateId) ? "move" : null);
    };
    const onEnter = () => setHover(true);
    const onLeave = () => {
      setHover(false);
      if (!b.drag) cursor(null);
    };

    // 多角形を引いている間のキー。ほかの聞き手より先に受け取る
    const onKey = (ev: KeyboardEvent) => {
      const cur = drawing();
      if (cur?.kind !== "poly") return;
      if (ev.key === "Enter") finishPoly(cur.pts);
      else if (ev.key === "Escape") cancel();
      else if (ev.key === "Backspace") {
        if (cur.pts.length > 1) set({ ...cur, pts: cur.pts.slice(0, -1) });
        else cancel();
      } else return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    // 引いている途中で別のプロットを押したら、こちらはやめる
    const onElsewhere = (ev: MouseEvent) => {
      const other = ev.target instanceof Element && ev.target.closest(".plot-area");
      if (other && other !== area && drawing()?.kind === "poly") cancel();
    };

    area.addEventListener("mousedown", onDown, true);
    area.addEventListener("dblclick", onDouble, true);
    area.addEventListener("contextmenu", onContext, true);
    area.addEventListener("mousemove", onMove);
    area.addEventListener("mouseenter", onEnter);
    area.addEventListener("mouseleave", onLeave);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onElsewhere, true);
    return () => {
      cancel();
      cursor(null);
      area.removeEventListener("mousedown", onDown, true);
      area.removeEventListener("dblclick", onDouble, true);
      area.removeEventListener("contextmenu", onContext, true);
      area.removeEventListener("mousemove", onMove);
      area.removeEventListener("mouseenter", onEnter);
      area.removeEventListener("mouseleave", onLeave);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onElsewhere, true);
    };
  }, [area, set, cancel, hold]);

  // ---- 描く
  const selected = gates.find((g) => g.id === selectedId);
  const group = selected && quadrantGroupOf(selected);
  const isSelected = (d: Drawable) =>
    d.gate.id === selectedId || (!!group && quadrantGroupOf(d.gate) === group);
  const moving = act?.kind === "move" || act?.kind === "handle" ? act.shape.gate : null;
  const movingGroup = moving && quadrantGroupOf(moving);
  const moved = draft(act, ax, ay);
  const geomOf = (d: Drawable): Geom => {
    if (!moved || !moving) return d.geom;
    if (d.gate.id === moving.id) return moved;
    // 十字は4枚で1つ。1枚を動かせば、残りも同じところに来る
    return movingGroup && moved.k === "quad" && d.geom.k === "quad" && quadrantGroupOf(d.gate) === movingGroup
      ? { ...moved, q: d.geom.q }
      : d.geom;
  };

  const items = shapes.map((d) => ({
    d,
    geom: geomOf(d),
    sel: isSelected(d),
    color: over ? toHex(gateTone(gateColorOf(d.gate, gates))) : gateInk(gateColorOf(d.gate, gates), background),
    // 選んだゲートと、表示中の母集団の子を目立たせる
    opacity: isSelected(d) ? 1
      : (d.gate.parent ?? null) !== gateId ? 0.45 : selectedId ? 0.75 : 1,
  }));
  const colorOf = new Map(items.map((i) => [i.d.gate.id, i]));

  const first = showLabels ? [...items].sort((a, b) => Number(b.sel) - Number(a.sel)) : [];
  const names = () => {
    const labels = placeLabels(first.flatMap(({ d, geom }) => {
      const spot = labelSpot(geom, ax, ay, p.fontSize);
      return spot ? [{ id: d.gate.id, ...gateText(d.gate.name, counts?.[d.gate.id], p.detailed), ...spot }] : [];
    }), width, height, p.fontSize, p.taken);
    now.current.named = (q) => hitLabel(labels, q, p.fontSize);
    return labels.map((l) => {
      const it = colorOf.get(l.id)!;
      return (
        <text
          key={l.id} className={it.sel ? "gate-label sel" : "gate-label"}
          x={l.x} y={l.y} fill={it.color} opacity={it.opacity} fontSize={p.fontSize}
        >
          {l.text}
        </text>
      );
    });
  };
  const summits = ({ relief, seen, up }: NonNullable<typeof over>) => {
    const to = { ax, ay, size: reliefSize(width, first.length, !!p.detailed), detailed: !!p.detailed };
    const labels = placeRelief(first.flatMap(({ d, geom }) =>
      wishOf({ id: d.gate.id, name: d.gate.name, geom }, counts?.[d.gate.id], to,
             up ? sheetSummit(relief, { id: d.gate.id, geom }, width, seen) : null) ?? []), width, height, to.size);
    now.current.named = (q) => hitRelief(labels, q.x, q.y);
    return (
      <ReliefLabels
        labels={labels} paper={relief.paper} lookOf={(id) => colorOf.get(id)!} moving={!!moving}
        colorOf={(id) => toHex(nameInk(gateTone(gateColorOf(colorOf.get(id)!.d.gate, gates)), background))}
      />
    );
  };

  const repeats = crossRepeats(shapes);
  const lines = items.map(({ d, geom, sel, color, opacity }) => {
    const dash = p.dashes.get(d.gate.id);
    let body = "";
    let band = null;
    if (geom.k === "quad") {
      if (repeats.has(d.gate.id)) return null;
      const [u, v] = [vpx(ax, geom.xs), vpx(ay, geom.ys)];
      if (Number.isFinite(u)) body += `M ${u} 0 V ${height} `;
      if (Number.isFinite(v)) body += `M 0 ${v} H ${width}`;
    } else if (geom.k === "rangeX" || geom.k === "rangeY") {
      const flat = geom.k === "rangeX";
      const parts = rangeParts(geom, ax, ay);
      body = parts.flat().map((v) => (flat ? `M ${v} 0 V ${height}` : `M 0 ${v} H ${width}`)).join(" ");
      band = parts.map(([lo, hi]) => (
        <rect
          key={lo} className="gate-band" fill={color}
          x={flat ? lo : 0} y={flat ? 0 : lo}
          width={flat ? hi - lo : width} height={flat ? height : hi - lo}
        />
      ));
    } else {
      body = pathD(outlinePx(geom, ax, ay) ?? []);
    }
    if (!body) return null;
    const open = geom.k === "quad" || band;
    const look = ["gate-shape", sel && "sel", over?.up && !dash && "away"].filter(Boolean).join(" ");
    return (
      <g key={d.gate.id} className={look} opacity={opacity}>
        {band}
        <path className="gate-under" d={body} fill={open ? "none" : color} strokeDasharray={dash} />
        <path className="gate-core" d={body} stroke={color} strokeDasharray={dash} />
      </g>
    );
  });

  const grips = (() => {
    const it = items.find((i) => i.d.gate.id === selectedId && i.d.editable);
    if (!it || compDrag || !(p.active || hover || moving)) return null;
    if (act && !moving) return null;
    const r = p.detailed ? 5 : 4;
    return handlesFor(it.geom, ax, ay).map((h) => {
      if (!Number.isFinite(h.x + h.y)) return null;
      return h.mid ? (
        <circle key={h.id} className="gate-handle mid" cx={h.x} cy={h.y} r={r * 0.7} stroke={it.color} />
      ) : (
        <rect
          key={h.id} className="gate-handle" stroke={it.color} rx={1.5}
          x={h.x - r} y={h.y - r} width={2 * r} height={2 * r}
        />
      );
    });
  })();

  return (
    <>
      <g
        ref={root}
        className="gate-layer"
        pointerEvents="none"
        style={{ "--gate-casing": backgroundCss(background) } as CSSProperties}
      >
        <clipPath id={clip}>
          <rect x={-2} y={-2} width={width + 4} height={height + 4} />
        </clipPath>
        <rect width={width} height={height} fill="none" />
        <g clipPath={`url(#${clip})`}>
          {lines}
          {over ? summits(over) : names()}
          {grips}
          <Preview act={act} height={height} />
        </g>
      </g>
      {menu && (
        <GateMenu gateId={menu.gateId} sampleId={sampleId} pool={p.pool} at={menu} onClose={() => setMenu(null)} />
      )}
    </>
  );
}

/** 引いている途中の形。 */
function Preview({ act, height }: { act: Act | null; height: number }) {
  if (!act || act.kind === "move" || act.kind === "handle") return null;
  let d: string;
  if (act.kind === "poly") {
    d = `M ${[...act.pts, act.to].map((q) => `${q.x} ${q.y}`).join(" L ")} Z`;
  } else {
    const [x0, x1] = [Math.min(act.from.x, act.to.x), Math.max(act.from.x, act.to.x)];
    const [y0, y1] = act.kind === "interval"
      ? [0, height]
      : [Math.min(act.from.y, act.to.y), Math.max(act.from.y, act.to.y)];
    if (act.kind === "box" && act.tool === "ellipse") {
      const [rx, ry] = [(x1 - x0) / 2, (y1 - y0) / 2];
      const arc = (dx: number) => `a ${rx} ${ry} 0 1 0 ${dx} 0`;
      d = `M ${x0} ${y0 + ry} ${arc(2 * rx)} ${arc(-2 * rx)}`;
    } else {
      d = `M ${x0} ${y0} H ${x1} V ${y1} H ${x0} Z`;
    }
  }
  return (
    <g>
      <path className="gate-preview-under" d={d} />
      <path className="gate-preview" d={d} />
      {act.kind === "poly" && act.pts.map((q, i) => (
        <circle
          key={i} className={i ? "gate-preview-pt" : "gate-preview-pt first"}
          cx={q.x} cy={q.y} r={i ? 3 : 4}
        />
      ))}
    </g>
  );
}
