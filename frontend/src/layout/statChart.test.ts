import { describe, expect, it } from "vitest";
import { SvgPainter } from "./painter.ts";
import { chartPage, drawChart, layoutChart, spread } from "./statChart.ts";
import type { StatChart } from "./statChart.ts";

const pts = (...v: number[]) => v.map((x, i) => ({ id: `s${i}`, name: `サンプル${i}`, v: x }));
const chart = (extra: Partial<StatChart> = {}): StatChart => ({
  title: "P1", yLabel: "親の %", stat: "pct_parent", color: "#336699", kind: "bar", error: "sd", by: "group",
  groups: [{ label: "対照", points: pts(10, 12, 14) }, { label: "処理", points: pts(30, 34, 41) }], ...extra,
});

describe("layoutChart", () => {
  it("軸は 0 から。ばらつきの棒の上まで入る", () => {
    const t = layoutChart(chart(), 300).ticks;
    expect(t[0]).toBe(0);
    expect(t[t.length - 1]!).toBeGreaterThanOrEqual(41);
  });
  it("負の値があるときだけ、軸が 0 より下へ伸びる", () => {
    expect(layoutChart(chart({ groups: [{ label: "a", points: pts(-5, 5) }] }), 300).ticks[0]).toBeLessThanOrEqual(-5);
    expect(layoutChart(chart({ groups: [{ label: "a", points: pts(1, 9) }], error: "sd" }), 300).ticks[0]).toBe(0);
  });
  it("値の無いグループは、場所を取らない", () => {
    const c = chart({ groups: [{ label: "空", points: [] }, { label: "a", points: pts(1) }] });
    expect(layoutChart(c, 300).slots.map((s) => s.label)).toEqual(["a"]);
  });
  it("サンプルごとなら1本ずつ。グループの名前は下に", () => {
    const l = layoutChart(chart({ by: "sample" }), 300);
    expect(l.slots).toHaveLength(6);
    expect(l.spans.map((s) => s.label)).toEqual(["対照", "処理"]);
  });
  it("本数が多ければ、幅のほうを広げる", () => {
    const many = chart({ by: "sample", groups: [{ label: "", points: pts(...Array.from({ length: 80 }, (_, i) => i)) }] });
    expect(layoutChart(many, 300).width).toBeGreaterThan(80 * 12);
  });
  it("何も無くても落ちない", () => {
    const c = chart({ groups: [] });
    const l = layoutChart(c, 300);
    expect(drawChart(new SvgPainter(l.width, l.height), c, l)).toEqual([]);
  });
});

describe("spread", () => {
  it("点どうしが重ならない", () => {
    const ys = [10, 10, 10, 11, 12, 30];
    const xs = spread(ys, 2.6, 40);
    for (let i = 0; i < ys.length; i += 1)
      for (let j = 0; j < i; j += 1)
        expect(Math.hypot(xs[i]! - xs[j]!, ys[i]! - ys[j]!)).toBeGreaterThanOrEqual(5.2);
    expect(xs[5]).toBe(0);
  });
  it("入りきらなくても、幅からは出ない", () => {
    expect(Math.max(...spread(Array<number>(200).fill(5), 2.6, 10).map(Math.abs))).toBeLessThanOrEqual(10);
  });
});

describe("drawChart", () => {
  it("点の位置とサンプルを返す。値が大きいほど上", () => {
    const c = chart();
    const l = layoutChart(c, 300);
    const marks = drawChart(new SvgPainter(l.width, l.height), c, l);
    expect(marks).toHaveLength(6);
    const y = (v: number) => marks.find((m) => m.v === v)!.y;
    expect(y(41)).toBeLessThan(y(30));
    expect(y(30)).toBeLessThan(y(10));
  });
  it("書き出しの1ページは、並べた図が全部入る大きさ", () => {
    const page = chartPage([chart(), chart(), chart(), chart()], 300);
    const one = layoutChart(chart(), 300);
    expect(page.width).toBeGreaterThan(one.width * 3);
    expect(page.height).toBeGreaterThan(one.height * 2);
    const p = new SvgPainter(page.width, page.height);
    page.draw(p);
    expect(p.done()).toContain("処理");
  });
});
