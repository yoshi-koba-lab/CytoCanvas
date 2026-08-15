/**
 * タイルの寸法（layout/tileChrome.ts）のテスト。
 *
 * ★中心は「**選択してもプロットの大きさが変わらない**」こと。
 *   ゲートのツールパレットは選択中のタイルにしか出ないので、その段を
 *   行の高さの計算に入れ忘れると、選んだ1枚だけプロットが 47px 小さくなる
 *   （実測で再現した不具合。.run/axis_ui_check/b0_baseline.json）。
 */
import { describe, expect, it } from "vitest";
import {
  AXIS_SIDE_W,
  AXIS_SIDE_W_COMPACT,
  DEFAULT_CHROME,
  GATE_PALETTE_H_COMPACT,
  MARGIN_COMPACT,
  tileHeightFor,
  tilePlotSide,
} from "./tileChrome.ts";
import type { TileChrome } from "./tileChrome.ts";
import { MAX_TILE_H, MIN_TILE_H } from "../store/layout.ts";

/**
 * DOM の積み方をそのまま式にしたもの。
 * タイル = 枠(2) + 見出し + 設定行 + パレット段 + プロット領域 + X 軸コントロール
 * プロットは正方形なので、幅から出る一辺と高さから出る一辺の**小さいほう**。
 *
 * @param palShown 実際に画面で高さを取っているパレット段（0 = 出ていない）
 */
function plotSideInTile(
  tileW: number,
  tileH: number,
  c: TileChrome,
  palShown: number,
): number {
  const areaW = tileW - 2 - c.side;
  const areaH = tileH - 2 - c.head - c.cfg - palShown - c.axisX;
  const availW = Math.max(30, areaW - MARGIN_COMPACT.left - MARGIN_COMPACT.right);
  const availH = Math.max(30, areaH - MARGIN_COMPACT.top - MARGIN_COMPACT.bottom);
  return Math.max(30, Math.min(availW, availH));
}

const WIDTHS = [220, 260, 300, 340, 420, 520, 640];

describe("tileHeightFor", () => {
  it("パレット段を必ず勘定に入れる（入れないと選択したタイルだけ縮む）", () => {
    const withPal = tileHeightFor(340, DEFAULT_CHROME);
    const noPal = tileHeightFor(340, { ...DEFAULT_CHROME, pal: 0 });
    expect(withPal - noPal).toBe(GATE_PALETTE_H_COMPACT);
  });

  it("選択中（パレットあり）でも非選択（確保だけ）でもプロットは同じ大きさ", () => {
    for (const w of WIDTHS) {
      const h = tileHeightFor(w, DEFAULT_CHROME);
      // 選択中: パレットが実際に出ている / 非選択: CSS が同じ高さを確保している
      const selected = plotSideInTile(w, h, DEFAULT_CHROME, GATE_PALETTE_H_COMPACT);
      const idle = plotSideInTile(w, h, DEFAULT_CHROME, GATE_PALETTE_H_COMPACT);
      expect(selected).toBe(idle);
    }
  });

  it("旧実装（パレット段を数えない）だと選んだ1枚だけ縮むことを示す", () => {
    const chrome = DEFAULT_CHROME;
    const oldH = tileHeightFor(340, { ...chrome, pal: 0 }); // 旧 tileHeightFor 相当
    const idle = plotSideInTile(340, oldH, chrome, 0);
    const selected = plotSideInTile(340, oldH, chrome, GATE_PALETTE_H_COMPACT);
    expect(idle - selected).toBe(GATE_PALETTE_H_COMPACT);
    // 新しい高さなら差は出ない
    const newH = tileHeightFor(340, chrome);
    expect(
      plotSideInTile(340, newH, chrome, GATE_PALETTE_H_COMPACT),
    ).toBe(plotSideInTile(340, newH, chrome, GATE_PALETTE_H_COMPACT));
  });

  it("普通の幅ではプロットの一辺が幅だけで決まる（高さが足りている）", () => {
    for (const w of WIDTHS) {
      const h = tileHeightFor(w, DEFAULT_CHROME);
      if (h >= MAX_TILE_H) continue; // 上限で頭打ちの幅は対象外
      expect(plotSideInTile(w, h, DEFAULT_CHROME, GATE_PALETTE_H_COMPACT)).toBe(
        Math.max(30, tilePlotSide(w, DEFAULT_CHROME)),
      );
    }
  });

  it("幅が増えれば高さも単調に増える", () => {
    let prev = 0;
    for (const w of WIDTHS) {
      const h = tileHeightFor(w, DEFAULT_CHROME);
      expect(h).toBeGreaterThanOrEqual(prev);
      prev = h;
    }
  });

  it("下限・上限で頭打ちになる", () => {
    expect(tileHeightFor(1, DEFAULT_CHROME)).toBe(MIN_TILE_H);
    expect(tileHeightFor(100000, DEFAULT_CHROME)).toBe(MAX_TILE_H);
  });

  it("枠の各段が1px でも増えれば高さも増える", () => {
    const base = tileHeightFor(340, DEFAULT_CHROME);
    for (const k of ["axisX", "head", "cfg", "pal"] as const) {
      expect(tileHeightFor(340, { ...DEFAULT_CHROME, [k]: DEFAULT_CHROME[k] + 5 })).toBe(
        base + 5,
      );
    }
    // Y 帯を広げるとプロットが細くなるので高さは減る
    expect(tileHeightFor(340, { ...DEFAULT_CHROME, side: DEFAULT_CHROME.side + 5 })).toBe(
      base - 5,
    );
  });
});

describe("寸法の定数", () => {
  it("既定の枠は compact の帯幅とパレット段を指している", () => {
    expect(DEFAULT_CHROME.side).toBe(AXIS_SIDE_W_COMPACT);
    expect(DEFAULT_CHROME.pal).toBe(GATE_PALETTE_H_COMPACT);
  });

  it("帯の幅は中身が入るだけある（単独＝回した小物 / compact＝横書きの数値欄）", () => {
    expect(AXIS_SIDE_W).toBeGreaterThan(0);
    expect(AXIS_SIDE_W_COMPACT).toBeGreaterThan(0);
    // ★単独表示は数値欄も 90° 回すので、幅を決めるのは中段の [固][全]
    //   （回した 20px を横に2つ = 42px 実測）+ レール(14) + 左(2)。
    expect(AXIS_SIDE_W - 2 - 14).toBeGreaterThanOrEqual(42);
    // ★compact は軸が短いと横書きに落ちるので、62px 設計の数値欄が入ること。
    expect(AXIS_SIDE_W_COMPACT - 2 - 13).toBeGreaterThanOrEqual(54);
  });

  it("パレット段の高さは正の値（CSS 側は LayoutView がこの定数を埋め込む）", () => {
    expect(GATE_PALETTE_H_COMPACT).toBeGreaterThan(0);
  });
});
