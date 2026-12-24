/**
 * 立体の図（等高線・模型・粒）の絵。並べたタイルで使う。床は真上から見たままなので、
 * 目盛・ゲート・軸の操作は、ほかの描き方と同じ場所にある。
 */
import { useEffect, useLayoutEffect, useRef } from "react";
import { sheetScene } from "../../layout/relief.ts";
import type { Relief } from "../../layout/relief.ts";
import { fitCanvas } from "../../render/canvas.ts";
import type { Stage } from "../../render/relief/camera.ts";
import { drawScene, isSlow, onRestored } from "../../render/relief/gl.ts";
import type { Scene } from "../../render/relief/gl.ts";
import { animate } from "../../render/relief/pace.ts";

export interface ReliefCanvasProps {
  relief: Relief;
  /** プロットの箱と、その中の図の場所。 */
  stage: Stage;
  /** 山を立てて見せるか。 */
  up: boolean;
  /** いま軸に出している範囲（display 空間）。 */
  seen: Relief["own"];
  ticks: Scene["ticks"];
}

/** 止まっているときの細かさ。粗い画面ほど、縁のぎざぎざが目立つ。 */
export const fineness = () => (isSlow() ? 1 : (window.devicePixelRatio || 1) >= 2 ? 1.5 : 2);

/** 1枚描く。 */
export function paintScene(canvas: HTMLCanvasElement, scene: Scene, moving: boolean): void {
  const { w, h } = scene.view;
  const dpr = window.devicePixelRatio || 1;
  const ctx = fitCanvas(canvas, w, h, dpr);
  if (ctx) drawScene(ctx, scene, dpr, moving ? 1 : fineness());
}

export default function ReliefCanvas(p: ReliefCanvasProps) {
  const { relief, stage, up, seen, ticks } = p;
  const canvas = useRef<HTMLCanvasElement | null>(null);
  /** いまの立ち具合。 */
  const at = useRef(up ? 1 : 0);
  const now = useRef(p);
  now.current = p;
  const paint = useRef((moving: boolean) => {
    const { relief, stage, seen, ticks } = now.current;
    if (canvas.current) paintScene(canvas.current, sheetScene(relief, stage, at.current, seen, ticks), moving);
  }).current;

  useLayoutEffect(() => paint(false), [paint, relief, stage, seen, ticks]);
  useEffect(() => onRestored(() => paint(false)), [paint]);
  useEffect(() => {
    const [from, to] = [at.current, up ? 1 : 0];
    if (from === to) return;
    return animate(300, (t) => {
      at.current = from + (to - from) * t;
      paint(t < 1);
    }, isSlow());
  }, [up, paint]);

  return <canvas ref={canvas} className="plot-relief" aria-hidden="true" />;
}
