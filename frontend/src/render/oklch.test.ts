import { expect, test } from "vitest";
import { rampOf, toHex, toRgb, toTone, tone } from "./oklch.ts";

test("画面の色と行き来しても変わらない", () => {
  for (const hex of ["#1f4e79", "#b3462f", "#1e7a3c", "#b26a00", "#ffffff", "#000000", "#4e5b6e"])
    expect(toHex(toTone(hex))).toBe(hex);
});

test("知られている値と合う", () => {
  // 赤 oklch(0.628 0.2577 29.23)
  const [l, c, h] = toTone("#ff0000");
  expect(l).toBeCloseTo(0.628, 3);
  expect(c).toBeCloseTo(0.2577, 3);
  expect((h * 180) / Math.PI).toBeCloseTo(29.23, 1);
  expect(toRgb(tone(1, 0, 0)).every((v) => Math.abs(v - 1) < 1e-4)).toBe(true);
  // 出せないほど鮮やかな色も、0〜1 に収まる
  expect(toRgb(tone(0.6, 0.5, 150)).every((v) => v >= 0 && v <= 1)).toBe(true);
});

test("色の帯は、端が決めた色で、なめらかにつながる", () => {
  const stops = [tone(0.95, 0.02, 200), tone(0.8, 0.13, 100), tone(0.5, 0.16, 30)];
  const r = rampOf(stops, 17);
  expect(r).toHaveLength(17);
  expect(r[0]).toEqual(toRgb(stops[0]!));
  expect(r[8]).toEqual(toRgb(stops[1]!));
  expect(r[16]).toEqual(toRgb(stops[2]!));
});
