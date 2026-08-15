/**
 * 軸の目盛り（render/axis.ts）の単体テスト（`npx vitest run`）。
 *
 * ★このファイルの一番大事な役目は
 *   **画面の軸とサーバ書き出しの軸が一致し続けること**の固定。
 *   対になるサーバ実装は backend/api/axis.py で、刻みの梯子・目標本数・
 *   major/minor のラベル方針は shared/axis-ticks.json / shared/page-layout.json 1本から読む。
 *
 *   実際に一度ズレていた: フロントの梯子だけ 2.5 を欠いていて、
 *   display span 131072 の軸が画面では [0, 50K, 100K]、
 *   /api/export/png と /api/export/page では [0, 25K, 50K, 75K, 100K, 125K]。
 *   さらにフロントは目標本数を画素長（round(px/90)）から作っていたので、
 *   **プロットの大きさを変えると目盛りの数が変わる**（サーバは常に target=6）。
 *   下の「大きさを変えても同じ」がその再発を止める。
 */
import { describe, expect, it } from "vitest";
import { formatDecadeLabel, ticks } from "./axis.ts";
import type { AxisSpec } from "./axis.ts";
import RENDER_SPEC from "./spec.ts";

const LINEAR: AxisSpec = { type: "linear", T: 262144 };
const LOGICLE: AxisSpec = { type: "logicle", T: 262144, W: 0.5, M: 4.5, A: 0 };

const labelsOf = (span: number, px: number) =>
  ticks(LINEAR, 0, span, px).map((t) => t.label);
const valuesOf = (span: number, px: number) =>
  ticks(LINEAR, 0, span, px).map((t) => t.value);

// ---------------------------------------------------------------------------
describe("刻みの出所は shared/axis-ticks.json / shared/page-layout.json（ハードコードに戻さない）", () => {
  it("梯子に 2.5 が居る＝サーバの _nice_step と同じ", () => {
    expect(RENDER_SPEC.axis_ticks.linear.steps).toEqual([1, 2, 2.5, 5, 10]);
  });

  it("目標本数は固定値（画素長から作らない）", () => {
    expect(RENDER_SPEC.axis_ticks.linear.target).toBe(6);
  });

  it("2·10^k / 5·10^k は minor（ラベルを出さない）", () => {
    expect(RENDER_SPEC.axis_ticks.decade.multipliers).toEqual([
      { mult: 1, minor: false },
      { mult: 2, minor: true },
      { mult: 5, minor: true },
    ]);
  });
});

// ---------------------------------------------------------------------------
describe("線形軸の目盛り（サーバ backend/api/axis.py と同じ列）", () => {
  // ★2.5 を欠くとここが [0, 50K, 100K] に戻る（実際に戻っていた）
  it("span 131072 → 25000 刻み", () => {
    expect(labelsOf(131072, 225)).toEqual([
      "0", "25K", "50K", "75K", "100K", "125K",
    ]);
    expect(valuesOf(131072, 225)).toEqual([
      0, 25000, 50000, 75000, 100000, 125000,
    ]);
  });

  it("span 262144 → 50000 刻み", () => {
    expect(labelsOf(262144, 225)).toEqual([
      "0", "50K", "100K", "150K", "200K", "250K",
    ]);
  });

  it("span 1000 → 200 刻み", () => {
    expect(labelsOf(1000, 225)).toEqual(["0", "200", "400", "600", "800", "1K"]);
  });

  it("span 3000 → 500 刻み", () => {
    expect(labelsOf(3000, 225)).toEqual([
      "0", "500", "1K", "1.5K", "2K", "2.5K", "3K",
    ]);
  });

  it("プロットの大きさを変えても同じ列（サーバは画素を知らない）", () => {
    // 225 = 320x300 タイルのプロット、254 = 320x316 タイル、508 = それを 2x で書き出し
    for (const span of [131072, 262144, 1000, 3000]) {
      const base = labelsOf(span, 225);
      expect(labelsOf(span, 254)).toEqual(base);
      expect(labelsOf(span, 508)).toEqual(base);
    }
  });

  it("線形の目盛りは全部 major で、label_plain も同じ文字", () => {
    for (const t of ticks(LINEAR, 0, 131072, 254)) {
      expect(t.minor).toBe(false);
      expect(t.label_plain).toBe(t.label);
    }
  });

  it("狭すぎるときは画素間隔で間引く（ラベルが重ならない）", () => {
    // 60px に 6 本は入らない（間隔 26px 未満は捨てる）
    expect(labelsOf(131072, 60).length).toBeLessThan(6);
    expect(labelsOf(131072, 60)[0]).toBe("0");
  });
});

// ---------------------------------------------------------------------------
describe("10^k のラベル（backend の _fmt_decade と同じ）", () => {
  it("k<=2 はそのまま、k>=3 は上付き", () => {
    expect(formatDecadeLabel(0)).toBe("1");
    expect(formatDecadeLabel(1)).toBe("10");
    expect(formatDecadeLabel(2)).toBe("100");
    expect(formatDecadeLabel(3)).toBe("10³");
    expect(formatDecadeLabel(4)).toBe("10⁴");
    expect(formatDecadeLabel(5)).toBe("10⁵");
  });

  it("負側は先頭に -", () => {
    expect(formatDecadeLabel(3, true)).toBe("-10³");
    expect(formatDecadeLabel(1, true)).toBe("-10");
  });

  it("k<0 は小数（%g 相当）", () => {
    expect(formatDecadeLabel(-1)).toBe("0.1");
    expect(formatDecadeLabel(-2)).toBe("0.01");
    expect(formatDecadeLabel(-5)).toBe("1e-05");
  });
});

// ---------------------------------------------------------------------------
describe("logicle 軸の major / minor", () => {
  const ts = ticks(LOGICLE, -1000, 262144, 500);
  /** 10^k の何倍か（1 / 2 / 5 のどれか）。 */
  const mantissa = (v: number) => {
    const a = Math.abs(v);
    return a / Math.pow(10, Math.floor(Math.log10(a) + 1e-9));
  };
  const isDecade = (t: { value: number }) =>
    t.value !== 0 && Math.abs(mantissa(t.value) - 1) < 1e-9;
  // ★線形域（|v| < 線形化しきい値 ≒ 83）だけは等間隔目盛りが混ざりうるので、
  //   major/minor の判定は decade 候補しか居ない外側で見る。
  const outer = ts.filter((t) => Math.abs(t.value) >= 100);

  it("目盛りが出る", () => {
    expect(ts.length).toBeGreaterThan(2);
    expect(outer.length).toBeGreaterThan(2);
  });

  it("2·10^k / 5·10^k はラベルを出さない（線だけ）", () => {
    const minors = outer.filter((t) => !isDecade(t));
    expect(minors.length).toBeGreaterThan(0); // 500px なら何本かは残る
    for (const t of minors) {
      expect([2, 5]).toContain(Math.round(mantissa(t.value)));
      expect(t.minor).toBe(true);
      expect(t.label).toBe("");
      expect(t.label_plain).toBe("");
    }
  });

  it("10^k は major で、上付きラベルと ASCII ラベルの両方を持つ", () => {
    const decades = outer.filter(isDecade);
    expect(decades.length).toBeGreaterThan(0);
    for (const t of decades) {
      expect(t.minor).toBe(false);
      expect(t.label).not.toBe("");
      // ★PIL の既定フォントは上付きを描けない。サーバ PNG はこちらを使う
      expect(t.label_plain).not.toBe("");
      expect(t.label_plain).not.toMatch(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/);
    }
    const k5 = decades.find((t) => t.value === 100000);
    if (k5) {
      expect(k5.label).toBe("10⁵");
      expect(k5.label_plain).toBe("100K");
    }
  });

  it("0 は 0 のまま（線形域の目印）", () => {
    const zero = ts.find((t) => t.value === 0);
    expect(zero?.label).toBe("0");
    expect(zero?.minor).toBe(false);
  });
});
