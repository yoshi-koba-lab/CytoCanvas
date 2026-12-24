import { expect, test } from "vitest";
import { GATE_COLORS } from "../../lib/gates.ts";
import { toRgb } from "../oklch.ts";
import type { Rgb } from "../oklch.ts";
import { PAPER, RAMP, beadColors, gateTone, terrainRamp } from "./look.ts";

const light = ([r, g, b]: readonly number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
const far = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

test("等高線の色は、白地では高いほど濃く、黒地では高いほど明るい", () => {
  const [w, b] = [terrainRamp("terrain", false, "light"), terrainRamp("terrain", false, "dark")];
  expect(w).toHaveLength(RAMP);
  expect(light(w[0]!)).toBeGreaterThan(light(w[RAMP - 1]!));
  expect(light(b[0]!)).toBeLessThan(light(b[RAMP - 1]!));
  expect(terrainRamp("terrain", true, "light")[0]).toEqual(w[RAMP - 1]);
  // 密度プロットと同じ配色も使える
  const v = terrainRamp("viridis", false, "light");
  expect(v[0]!.map((q) => Math.round(q * 255))).toEqual([68, 1, 84]);
  expect(terrainRamp("viridis", true, "light")[RAMP - 1]).toEqual(v[0]);
});

test("ゲートの色は、板の上でも粒でも見分けられる", () => {
  for (const background of ["light", "dark"] as const) {
    const cells = beadColors(GATE_COLORS.map((color) => ({ color, main: true })), background);
    expect(cells).toHaveLength(GATE_COLORS.length + 1);
    const tones = GATE_COLORS.map((c) => toRgb(gateTone(c)));
    for (const list of [cells, tones]) {
      list.forEach((a, i) => {
        expect(far(a, PAPER[background].board)).toBeGreaterThan(0.3);
        list.forEach((b, j) => i < j && expect(far(a, b)).toBeGreaterThan(0.1));
      });
    }
    // 途中の集団は、最後の集団より色が薄い
    const spread = (c: Rgb) => Math.max(...c) - Math.min(...c);
    const [, on, off] = beadColors([{ color: "#b3462f", main: true }, { color: "#b3462f", main: false }], background);
    expect(spread(off!)).toBeLessThan(spread(on!) / 2);
  }
});
