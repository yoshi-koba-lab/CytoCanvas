/**
 * 単一プロットの、傾けて回せる立体の図（等高線・模型・粒）。
 *
 * 真上に寝かせると、ほかの描き方と同じ場所にぴったり重なる。軸の操作・ゲートを引く・拡大は、
 * 寝ている間にそちら（Plot・GateLayer）がする。ここは、立てて回す・ゲートを選ぶ・開くだけ。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChannelMeta, Gate, GateCounts } from "../../api/types.ts";
import { dashedPath, orbitAxis, pickAt, singleScene, singleSummit } from "../../layout/relief.ts";
import type { Relief } from "../../layout/relief.ts";
import { makeAx } from "../../layout/gateShape.ts";
import type { Drawable } from "../../layout/gateShape.ts";
import { hitInside } from "../../layout/gateDrag.ts";
import { hitRelief, placeRelief, reliefSize, wishOf } from "../../layout/reliefLabels.ts";
import type { ReliefLabel } from "../../layout/reliefLabels.ts";
import { beginDrag } from "../../lib/drag.ts";
import type { DragSession } from "../../lib/drag.ts";
import { gateColorOf } from "../../lib/gates.ts";
import { toHex } from "../../render/oklch.ts";
import { liftOf, orbitView } from "../../render/relief/camera.ts";
import type { Pose, Stage } from "../../render/relief/camera.ts";
import { isSlow, onRestored } from "../../render/relief/gl.ts";
import type { Scene } from "../../render/relief/gl.ts";
import { gateTone, nameInk } from "../../render/relief/look.ts";
import { animate } from "../../render/relief/pace.ts";
import type { AxisKey } from "../../store/display.ts";
import { useGateEditStore } from "../../store/gateEdit.ts";
import { useGateStore } from "../../store/gates.ts";
import { START, useOrbit } from "../../store/orbit.ts";
import type { AxisSetup } from "../../store/plotRequest.ts";
import { useRem } from "../../store/prefs.ts";
import { openPopulation } from "../../store/view.ts";
import ChannelPicker from "../ChannelPicker.tsx";
import GateMenu from "../gates/GateMenu.tsx";
import ReliefLabels from "../gates/ReliefLabels.tsx";
import { paintScene } from "./ReliefCanvas.tsx";

export interface ReliefSingleProps {
  relief: Relief;
  /** マスごとの細胞の数（奥の壁の分布）。 */
  counts: ArrayLike<number>;
  stage: Stage;
  /** 山を立てて見せるか。false なら、真上に寝かせる。 */
  up: boolean;
  /** 真上に寝きったとき true、起き上がり始めたとき false。 */
  onFlat: (flat: boolean) => void;
  x: AxisSetup;
  y: AxisSetup;
  seen: Relief["own"];
  ticks: Scene["ticks"];
  shapes: readonly Drawable[];
  dashes: ReadonlyMap<string, string>;
  gates: readonly Gate[];
  gateCounts: Record<string, GateCounts> | undefined;
  sampleId: string | null;
  pool: readonly string[] | null;
  channels: readonly ChannelMeta[];
  labelOf: (name: string | null) => string;
  onChannel: (axis: AxisKey, channel: string) => void;
}

const FLAT: Pose = { turn: 0, tip: 0 };
/** 1px 動かしたときに回る角度（横・縦）。 */
const TURN = 0.0052;
const TIP = 0.0045;
/** これより小さい動きは、押しただけとみなす（px）。 */
const MOVE_PX = 3;
/** 2度押しを待つ時間。選ぶと図が寝るので、開くための2度押しと区別する。 */
const DOUBLE_MS = 230;

export default function ReliefSingle(p: ReliefSingleProps) {
  const { relief, counts, stage, up, onFlat, seen, ticks, shapes, gates, sampleId } = p;
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const rem = useRem();
  const showLabels = useGateEditStore((s) => s.showLabels);
  const [pose, setPose] = useState<Pose>(FLAT);
  /** 動いている間は粗く描く。 */
  const [moving, setMoving] = useState(false);
  const at = useRef(pose);
  at.current = pose;

  // ---- 向きを変える
  /** 向きが変わっている途中なら、そこで止める。 */
  const stop = useRef(() => {});
  const goTo = useRef((to: Pose, ms: number, done?: () => void) => {
    stop.current();
    const { turn, tip } = at.current;
    const near = turn - 2 * Math.PI * Math.round((turn - to.turn) / (2 * Math.PI)); // 何周も回って戻らない
    setMoving(true);
    stop.current = animate(ms, (t) => {
      setPose(t < 1 ? { turn: near + (to.turn - near) * t, tip: tip + (to.tip - tip) * t } : to);
      if (t < 1) return;
      setMoving(false);
      done?.();
    }, isSlow());
  }).current;

  // 立てる・寝かせる
  useEffect(() => {
    const [from, to] = [at.current, up ? useOrbit.getState().pose : FLAT];
    if (from.turn === to.turn && from.tip === to.tip) return;
    onFlat(false);
    goTo(to, up ? 750 : 420, up ? undefined : () => onFlat(true));
    return () => stop.current();
  }, [up, onFlat, goTo]);

  // ---- 絵
  const view = useMemo(() => orbitView(stage, pose), [stage, pose]);
  const paint = useRef(() => {});
  paint.current = () => {
    if (canvas.current) paintScene(canvas.current, singleScene(relief, stage, pose, seen, ticks, counts), moving);
  };
  useLayoutEffect(() => paint.current(), [relief, stage, pose, seen, ticks, counts, moving]);
  useEffect(() => onRestored(() => paint.current()), []);

  // ---- 軸と名前
  const lift = liftOf(pose);
  const { paper } = relief;
  const { side } = stage;
  const [ax, ay] = useMemo(
    () => [makeAx(p.x.spec, seen.x, side, false), makeAx(p.y.spec, seen.y, side, true)],
    [p.x.spec, p.y.spec, seen, side],
  );
  const small = 0.75 * rem;
  const axes = (["x", "y"] as const).map((key) => {
    const { spec, channel } = p[key];
    return { key, channel, ...orbitAxis(view, pose, key, { spec, range: seen[key] }, side, small) };
  });
  const before = useRef<ReliefLabel[]>([]);
  const size = reliefSize(side, shapes.length, true);
  const labels = showLabels ? placeRelief(shapes.flatMap(({ gate, geom }) =>
    wishOf({ id: gate.id, name: gate.name, geom }, p.gateCounts?.[gate.id], { ax, ay, size, detailed: true },
           singleSummit(relief, gate.id, view, seen)) ?? []), stage.w, stage.h, size, { before: before.current }) : [];
  useEffect(() => { before.current = labels; });
  const toneOf = useCallback((id: string) => {
    const gate = gates.find((g) => g.id === id);
    return gateTone(gate ? gateColorOf(gate, gates) : "#808080");
  }, [gates]);

  // ---- 操作
  const [menu, setMenu] = useState<{ gateId: string; x: number; y: number } | null>(null);
  const [pick, setPick] = useState<{ axis: AxisKey; x: number; y: number } | null>(null);
  const drag = useRef<DragSession | null>(null);
  const click = useRef(0);
  useEffect(() => () => {
    drag.current?.stop();
    clearTimeout(click.current);
    stop.current();
  }, []);

  /** その場所のゲート。名前の上なら、そのゲート。 */
  const gateAt = (e: React.MouseEvent): string | null => {
    const r = e.currentTarget.getBoundingClientRect();
    const [u, v] = [e.clientX - r.left, e.clientY - r.top];
    const named = hitRelief(labels, u, v);
    if (named) return named;
    const q = pickAt(relief, view, u, v, seen);
    return q ? (hitInside(shapes, { x: q[0] * side, y: (1 - q[1]) * side }, ax, ay)?.gate.id ?? null) : null;
  };
  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !up) return;
    e.preventDefault();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    clearTimeout(click.current);
    const hit = gateAt(e);
    const { turnTo } = useOrbit.getState();
    let from: Pose | null = null; // 回し始めたときの向き
    drag.current = beginDrag({
      onMove: (ev) => {
        const [dx, dy] = [ev.clientX - e.clientX, ev.clientY - e.clientY];
        if (!from) {
          if (Math.hypot(dx, dy) < MOVE_PX) return;
          stop.current();
          setMoving(true);
          from = at.current;
        }
        turnTo({ turn: from.turn + dx * TURN, tip: from.tip - dy * TIP });
        setPose(useOrbit.getState().pose);
      },
      onEnd: (_, canceled) => {
        if (from) setMoving(false);
        else if (!canceled) click.current = window.setTimeout(() => useGateStore.getState().select(hit), DOUBLE_MS);
      },
    });
  };
  const onDouble = (e: React.MouseEvent) => {
    clearTimeout(click.current);
    const hit = gateAt(e);
    if (hit) return openPopulation(hit, null);
    // 何も無いところなら、はじめの向きへ戻す
    useOrbit.getState().turnTo(START);
    goTo(START, 420);
  };
  const onContext = (e: React.MouseEvent) => {
    e.preventDefault();
    const hit = gateAt(e);
    if (hit) setMenu({ gateId: hit, x: e.clientX, y: e.clientY });
  };

  return (
    <>
      <div
        className={up ? "relief-single up" : "relief-single"}
        onMouseDown={onDown} onDoubleClick={onDouble} onContextMenu={onContext}
      >
        <div className="orbit-floor" style={{ background: paper.around, opacity: lift }} />
        <canvas ref={canvas} className="plot-relief" aria-hidden="true" />
        {lift > 0 && (
          <svg className="orbit-over" width={stage.w} height={stage.h} opacity={Math.max(0, lift * 2 - 1)}>
            {axes.map((a) => (
              <g key={a.key}>
                {a.ticks.map((t) => (
                  <text key={t.label} className="orbit-tick" fill={paper.soft} x={t.x} y={t.y} dy="0.35em" textAnchor="middle">
                    {t.label}
                  </text>
                ))}
                <text
                  className="orbit-name" fill={paper.ink} data-chan-pick={a.key} textAnchor="middle" dy="0.35em"
                  transform={`translate(${a.name.x} ${a.name.y}) rotate(${(a.name.angle * 180) / Math.PI})`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={(e) => setPick((v) => (v?.axis === a.key ? null : { axis: a.key, x: e.clientX, y: e.clientY }))}
                >
                  {p.labelOf(a.channel)}
                </text>
              </g>
            ))}
            {[...p.dashes].map(([id, dash]) => (
              <path
                key={id} className="gate-core" d={dashedPath(relief, id, view, seen)}
                stroke={toHex(toneOf(id))} strokeDasharray={dash}
              />
            ))}
            <ReliefLabels
              labels={labels} paper={paper} moving
              colorOf={(id) => toHex(nameInk(toneOf(id), paper.dark ? "dark" : "light"))}
              lookOf={() => ({ sel: false, opacity: 1 })}
            />
          </svg>
        )}
      </div>
      {menu && (
        <GateMenu gateId={menu.gateId} sampleId={sampleId} pool={p.pool} at={menu} onClose={() => setMenu(null)} />
      )}
      {pick && (
        <ChannelPicker
          key={pick.axis} title={pick.axis === "x" ? "横軸のチャネル" : "縦軸のチャネル"} at={pick}
          channels={p.channels} current={p[pick.axis].channel} labelOf={p.labelOf}
          onPick={(c) => {
            p.onChannel(pick.axis, c);
            setPick(null);
          }}
          onClose={() => setPick(null)}
        />
      )}
    </>
  );
}
