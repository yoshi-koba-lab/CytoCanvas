import { describe, expect, it } from "vitest";
import * as extras from "./extras.ts";
import type { Layer, PlotExtras } from "./extras.ts";
import { GATE_COLORS } from "./gates.ts";

const { NO_EXTRAS, extrasFromSpec, extrasToSpec, findLayer, paintLayer } = extras;
/** g1 は、2番目の色のゲート。 */
const toggleLayer = (x: PlotExtras, which: Omit<Layer, "color">) =>
  extras.toggleLayer(x, which, (id) => (id === "g1" ? GATE_COLORS[2]! : null));
const on = (...ids: string[]) => ids.reduce((x, sampleId) => toggleLayer(x, { sampleId }), NO_EXTRAS);

describe("重ねるもの", () => {
  it("サンプルの色は、使っていない順。外して足し直すと、空いた色に戻る", () => {
    const three = on("a", "b", "c");
    expect(three.layers.map((l) => l.color)).toEqual(GATE_COLORS.slice(1, 4));
    const again = toggleLayer(toggleLayer(three, { sampleId: "a" }), { sampleId: "d" });
    expect(again.layers.map((l) => [l.sampleId, l.color])).toEqual([
      ["b", GATE_COLORS[2]], ["c", GATE_COLORS[3]], ["d", GATE_COLORS[1]],
    ]);
  });

  it("集団は、ゲートの色のまま（決めたときだけ変わる）", () => {
    const which = { sampleId: null, gateId: "g1" };
    const x = toggleLayer(NO_EXTRAS, which);
    expect(findLayer(x, which)!.color).toBeNull();
    expect(findLayer(paintLayer(x, which, "#00838f"), which)!.color).toBe("#00838f");
  });

  it("集団とサンプルの色は、ぶつからない", () => {
    const which = { sampleId: null, gateId: "g1" };
    const gateFirst = toggleLayer(toggleLayer(on("a"), which), { sampleId: "b" });
    expect(gateFirst.layers.map((l) => l.color)).toEqual([GATE_COLORS[1], null, GATE_COLORS[3]]);
    expect(toggleLayer(on("a", "b"), which).layers.at(-1)!.color).toBe(GATE_COLORS[3]);
  });

  it("同じ集団を指す指定と、全イベントの指定は別のもの", () => {
    const x = toggleLayer(NO_EXTRAS, { sampleId: "a" });
    expect(findLayer(x, { sampleId: "a", gateId: null })).toBeUndefined();
  });
});

describe("書類", () => {
  it("既定のままなら何も書かず、読むと同じものに戻る", () => {
    expect(extrasToSpec(NO_EXTRAS)).toEqual({});
    expect(extrasFromSpec({})).toBe(NO_EXTRAS);
    const x = {
      ...toggleLayer(toggleLayer(on("a"), { sampleId: null, gateId: "g1" }), { sampleId: "b", gateId: null }),
      histScale: "area" as const, histStack: true, zChannel: "PE-A", pool: true,
      columns: ["PE-A", "APC-A"], columnScale: true, fit: { kind: "cfse" as const, at: 51_200.5, like: null },
    };
    expect(extrasFromSpec(JSON.parse(JSON.stringify(extrasToSpec(x))))).toEqual(x);
  });

  it("当てはめは、位置を決めたサンプルごと戻る。知らない種類や位置は捨てる", () => {
    const back = (fit: unknown) => extrasFromSpec({ fit }).fit;
    const like = { kind: "cycle" as const, at: null, like: "s1" };
    expect(back(extrasToSpec({ ...NO_EXTRAS, fit: like }).fit)).toEqual(like);
    expect(back({ kind: "cycle", at: -3, like: 5 })).toEqual({ kind: "cycle", at: null, like: null });
    expect(back({ kind: "cycle", at: 9, like: "s1" })).toEqual({ kind: "cycle", at: 9, like: null });
    expect([back({ kind: "other" }), back("cycle"), back(null)]).toEqual([null, null, null]);
  });

  it("知らない値は捨てる", () => {
    const x = extrasFromSpec({
      layers: [{ sample_id: "a", color: "url(x)" }, { color: "#112233" }, null, 3], hist_scale: "z", color_channel: 7, columns: "PE-A",
    });
    expect(x).toEqual({ ...NO_EXTRAS, layers: [{ sampleId: "a", color: null }] });
  });
});
