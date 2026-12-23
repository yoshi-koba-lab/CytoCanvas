/**
 * render/cellImage.ts（細胞画像の復号と描画）の単体テスト。
 *
 * ★守りたいのは
 *   - サーバが 16bit に詰めた値が、[lo, hi] の範囲で正しく戻ること
 *   - 明るさの尺度（全幅 × black / white / gamma）が FACSChorus の設定と同じ形で効くこと
 *   - 重ね合わせが加算（赤 + 緑 = 黄）で、無効なチャネルは混ざらないこと
 */
import { describe, expect, it } from "vitest";
import type { CellImagePayload, ImageChannelDisplay } from "../api/types.ts";
import {
  boxBlur,
  channelBrightness,
  channelRgba,
  compositeRgba,
  displaySize,
  hexToRgb,
  IMAGE_FEATURE_RE,
  scaleOf,
  unpackCellImage,
} from "./cellImage.ts";

const payload = (over: Partial<CellImagePayload> = {}): CellImagePayload => ({
  event: 7,
  rows: 2,
  cols: 3,
  aspect: 1.2,
  slots: [3, 5],
  lo: [-10, 0],
  hi: [10, 100],
  data: "",
  ...over,
});

const disp = (slot: number, color: string, over: Partial<ImageChannelDisplay> = {}): ImageChannelDisplay => ({
  slot,
  name: `ch${slot}`,
  enabled: true,
  color,
  black: 0,
  white: 1,
  gamma: 1,
  smoothing: 1,
  ...over,
});

describe("16bit からの復元", () => {
  it("平面ごとの [lo, hi] に戻る（符号付きの値も）", () => {
    const u16 = Uint16Array.from([0, 65535, 32768, 0, 0, 0, 0, 65535, 0, 0, 0, 0]);
    const c = unpackCellImage(payload(), u16);
    expect(c.slots).toEqual([3, 5]);
    expect(c.planes[0][0]).toBeCloseTo(-10, 6);
    expect(c.planes[0][1]).toBeCloseTo(10, 6);
    expect(c.planes[0][2]).toBeCloseTo(-10 + (32768 / 65535) * 20, 4);
    expect(c.planes[1][1]).toBeCloseTo(100, 6);
  });

  it("データが足りなければ黙らずに止まる", () => {
    expect(() => unpackCellImage(payload(), new Uint16Array(5))).toThrow(/足りない/);
  });
});

describe("明るさ", () => {
  it("全幅で割って black〜white を 0〜1 に引き伸ばす", () => {
    const p = Float32Array.from([0, 25, 50, 100]);
    const b = channelBrightness(p, 1, 4, { black: 0.25, white: 0.75, gamma: 1, smoothing: 1 }, 100);
    expect(Array.from(b)).toEqual([0, 0, 0.5, 1]);
  });

  it("ガンマは t^(1/γ)（γ > 1 で暗部が持ち上がる）", () => {
    const b = channelBrightness(Float32Array.from([25]), 1, 1, { black: 0, white: 1, gamma: 2, smoothing: 1 }, 100);
    expect(b[0]).toBeCloseTo(0.5, 6);
  });

  it("全幅が無い・0 のチャネルは 1 として扱う", () => {
    expect(scaleOf({ "3": 120 }, 3)).toBe(120);
    expect(scaleOf({ "3": 0 }, 3)).toBe(1);
    expect(scaleOf(undefined, 3)).toBe(1);
  });

  it("平滑化: 一様な平面は変わらず、点は周りに広がる", () => {
    const flat = new Float32Array(9).fill(4);
    expect(Array.from(boxBlur(flat, 3, 3, 1))).toEqual(Array.from(flat));
    const dot = new Float32Array(9);
    dot[4] = 9;
    const b = boxBlur(dot, 3, 3, 1);
    expect(b[4]).toBeCloseTo(1, 6);
    expect(b[0]).toBeCloseTo(9 / 4, 6);        // 角は 2×2 の窓
  });
});

describe("重ね合わせ", () => {
  const img = unpackCellImage(
    payload({ rows: 1, cols: 1, slots: [3, 5, 6], lo: [0, 0, 0], hi: [1, 1, 1] }),
    Uint16Array.from([65535, 65535, 65535]),
  );

  it("加算で、赤 + 緑 = 黄", () => {
    const rgba = compositeRgba(img, [disp(3, "#ff0000"), disp(5, "#00ff00")], { "3": 1, "5": 1 });
    expect(Array.from(rgba)).toEqual([255, 255, 0, 255]);
  });

  it("無効なチャネルは混ざらない・255 で頭打ち", () => {
    const rgba = compositeRgba(
      img,
      [disp(3, "#ff0000"), disp(5, "#ff0000"), disp(6, "#0000ff", { enabled: false })],
      { "3": 1, "5": 1, "6": 1 },
    );
    expect(Array.from(rgba)).toEqual([255, 0, 0, 255]);
  });

  it("1チャネルは白黒（tint で色付き）", () => {
    expect(Array.from(channelRgba(img, disp(6, "#0000ff"), { "6": 1 }))).toEqual([255, 255, 255, 255]);
    expect(Array.from(channelRgba(img, disp(6, "#0000ff"), { "6": 1 }, true))).toEqual([0, 0, 255, 255]);
  });
});

describe("その他", () => {
  it("色の読み取り", () => {
    expect(hexToRgb("#ffbe32")).toEqual([255, 190, 50]);
    expect(hexToRgb("bogus")).toEqual([255, 255, 255]);
  });

  it("描く大きさは縦に合わせ、横を縦横比で伸ばす", () => {
    expect(displaySize({ rows: 104, cols: 50, aspect: 1.2 }, 104)).toEqual({ w: 60, h: 104 });
    expect(displaySize({ rows: 104, cols: 50, aspect: 1.2 }, 52)).toEqual({ w: 30, h: 52 });
  });

  it("画像特徴量の名前", () => {
    for (const n of ["Eccentricity (SSC)", "Radial Moment", "Size", "Max Intensity", "Diffusivity",
      "Correlation", "Delta Center of Mass", "Center of Mass X"]) {
      expect(IMAGE_FEATURE_RE.test(n), n).toBe(true);
    }
    expect(IMAGE_FEATURE_RE.test("FSC-A")).toBe(false);
  });
});
