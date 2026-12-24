import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { animate } from "./pace.ts";

/** 画面のコマ。`tick` で1コマ進める。 */
let frames: (() => void)[] = [];
let now = 0;
const tick = (ms = 16) => {
  now += ms;
  const run = frames;
  frames = [];
  for (const f of run) f();
};
const page = { hidden: false };
let calm = false;

beforeEach(() => {
  vi.useFakeTimers();
  [frames, now, page.hidden, calm] = [[], 0, false, false];
  vi.stubGlobal("performance", { now: () => now });
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => frames.push(f));
  vi.stubGlobal("document", page);
  vi.stubGlobal("matchMedia", () => ({ matches: calm }));
});
afterEach(() => {
  while (frames.length) tick(5000); // 動いているものを、次のテストに残さない
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("図の動き", () => {
  it("だんだん進んで、最後は必ずちょうど 1 で終わる", () => {
    const seen: number[] = [];
    animate(100, (t) => seen.push(t));
    for (let i = 0; i < 12; i += 1) tick();
    expect(seen.at(-1)).toBe(1);
    expect(seen.filter((t) => t === 1)).toHaveLength(1);
    for (let i = 1; i < seen.length; i += 1) expect(seen[i]!).toBeGreaterThan(seen[i - 1]!);
    expect(seen.length).toBeGreaterThan(4);
    expect(frames).toHaveLength(0);
  });

  it("1コマに1回だけ描く", () => {
    const step = vi.fn();
    animate(1000, step);
    for (let i = 1; i <= 8; i += 1) {
      tick();
      expect(step).toHaveBeenCalledTimes(i);
      expect(frames).toHaveLength(1);
    }
  });

  it("途中でやめれば、もう呼ばない", () => {
    const step = vi.fn();
    const stop = animate(100, step);
    tick();
    stop();
    const n = step.mock.calls.length;
    for (let i = 0; i < 12; i += 1) tick();
    vi.advanceTimersByTime(2000);
    expect(step).toHaveBeenCalledTimes(n);
  });

  it("動きを減らす設定・見えていない画面・遅い機械では、すぐ終わりの形にする", () => {
    const now_ = (quick = false) => {
      const seen: number[] = [];
      animate(100, (t) => seen.push(t), quick);
      return seen;
    };
    expect(now_(true)).toEqual([1]);
    calm = true;
    expect(now_()).toEqual([1]);
    [calm, page.hidden] = [false, true];
    expect(now_()).toEqual([1]);
  });

  it("途中で画面が隠れてコマが来なくなっても、終わりの形になる", () => {
    const seen: number[] = [];
    animate(100, (t) => seen.push(t));
    tick();
    vi.advanceTimersByTime(600);
    expect(seen.at(-1)).toBe(1);
    const n = seen.length;
    tick(); // また見えるようになって、止まっていたコマが来ても、もう動かさない
    expect(seen).toHaveLength(n);
  });

  it("重い図が何枚もあれば、1コマに入るだけ描いて、残りは次のコマに回す", () => {
    const drawn: string[] = [];
    for (const id of ["a", "b", "c"]) animate(1000, () => { drawn.push(id); now += 8; });
    tick();
    expect(drawn).toEqual(["a", "b"]);
    tick();
    expect(drawn.slice(2, 3)).toEqual(["c"]); // 待っていたものが先
  });
});
