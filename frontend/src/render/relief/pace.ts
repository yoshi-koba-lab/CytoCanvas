/**
 * 動きの1コマ。図が何枚もあるときは、1コマに入るだけ描いて、残りは次のコマに回す
 * （全部をいっぺんに描くと、枚数の分だけ画面が止まる）。
 */
const waiting = new Set<() => void>();
const BUDGET_MS = 10;
let frame = 0;

function run(): void {
  frame = 0;
  const end = performance.now() + BUDGET_MS;
  // いま待っている分だけ。描いたものは、次のコマのためにすぐ並び直す
  for (const draw of [...waiting]) {
    waiting.delete(draw);
    draw();
    if (performance.now() > end) break;
  }
  if (waiting.size) frame ||= requestAnimationFrame(run); // 描いたものが、もう頼んでいることがある
}

function next(draw: () => void): void {
  waiting.add(draw);
  frame ||= requestAnimationFrame(run);
}

/** 動かさずに、すぐ終わりの形にするか。 */
const still = () => document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;

/** なめらかに始まり、なめらかに止まる。 */
const ease = (x: number) => (x < 0.5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2);

/**
 * `ms` の間 `step(0〜1)` を呼び続ける。最後は必ず `step(1)`。返すのは、途中でやめる関数。
 * `quick` なら、間を描かない。
 */
export function animate(ms: number, step: (t: number) => void, quick = false): () => void {
  let done = false;
  const finish = () => {
    if (done) return;
    stop();
    step(1);
  };
  const start = performance.now();
  const draw = () => {
    const t = (performance.now() - start) / ms;
    if (t >= 1) finish();
    else {
      step(ease(t));
      if (!done) next(draw);
    }
  };
  // 画面が隠れるとコマは来なくなる。その間に終わる時刻を過ぎたら、終わりの形にする
  const late = setTimeout(finish, ms + 400);
  const stop = () => {
    done = true;
    clearTimeout(late);
    waiting.delete(draw);
  };
  if (quick || still()) finish();
  else next(draw);
  return stop;
}
