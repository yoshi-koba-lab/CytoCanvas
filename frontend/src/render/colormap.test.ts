/** 配色（LUT の並び・順位から色への丸め・背景ごとのインク）。 */
import { describe, expect, it } from "vitest";
import {
  COLORMAPS,
  DEFAULT_COLORMAP,
  colormapInfo,
  colormapLUT,
  gateInk,
  normalizeColormap,
  plotInk,
  recommendedBackground,
} from "./colormap.ts";
import sharedColormaps from "../../../shared/colormaps.json";

const BACKGROUND_RGB = { light: [255, 255, 255], dark: [0, 0, 0] } as const;

/** 配色機能を入れる前から入っている 14 種。 */
const EXPECTED_IDS = [
  "flowjo", "grey", "turbo", "jet", "viridis", "plasma", "magma",
  "inferno", "cividis", "hot", "bone", "cool", "spectral", "cubehelix",
];

describe("shared/colormaps.json", () => {
  it("14 配色を order どおりに読む", () => {
    expect(COLORMAPS).toEqual(EXPECTED_IDS);
    expect(Object.keys(sharedColormaps.maps).sort()).toEqual([...EXPECTED_IDS].sort());
  });

  it("既定は flowjo（既存の図の色）", () => {
    expect(DEFAULT_COLORMAP).toBe("flowjo");
    expect(recommendedBackground("flowjo")).toBe("light");
  });

  it("全配色に label / desc / 推奨背景がある", () => {
    for (const id of COLORMAPS) {
      const info = colormapInfo(id);
      expect(info.label.trim()).not.toBe("");
      expect(info.desc.trim()).not.toBe("");
      expect(["light", "dark"]).toContain(info.bg);
    }
  });

  it("未知の id は既定に落とす（古いワークスペースで壊れない）", () => {
    expect(normalizeColormap("nope")).toBe(DEFAULT_COLORMAP);
    expect(normalizeColormap(null)).toBe(DEFAULT_COLORMAP);
    expect(normalizeColormap(undefined)).toBe(DEFAULT_COLORMAP);
  });
});

describe("LUT", () => {
  it.each(EXPECTED_IDS)("%s は 768 バイト", (id) => {
    expect(colormapLUT(id as (typeof COLORMAPS)[number]).length).toBe(768);
  });

  it.each(EXPECTED_IDS)("%s の reverse は厳密な逆順", (id) => {
    const cid = id as (typeof COLORMAPS)[number];
    const fwd = colormapLUT(cid, false);
    const rev = colormapLUT(cid, true);
    for (let i = 0; i < 256; i++) {
      const j = 255 - i;
      expect([rev[i * 3], rev[i * 3 + 1], rev[i * 3 + 2]]).toEqual(
        [fwd[j * 3], fwd[j * 3 + 1], fwd[j * 3 + 2]],
      );
    }
  });

  it("14 配色が互いに別物", () => {
    const seen = new Map<string, string>();
    for (const id of COLORMAPS) {
      const key = colormapLUT(id).join(",");
      expect(seen.has(key), `${id} と ${seen.get(key)} の LUT が同一`).toBe(false);
      seen.set(key, id);
    }
  });

  it("キャッシュは同じ実体を返す（毎回 base64 展開しない）", () => {
    expect(colormapLUT("viridis")).toBe(colormapLUT("viridis"));
    expect(colormapLUT("viridis", true)).toBe(colormapLUT("viridis", true));
    expect(colormapLUT("viridis", true)).not.toBe(colormapLUT("viridis", false));
  });
});

describe("背景", () => {
  it("推奨背景は JSON の bg と一致", () => {
    for (const id of COLORMAPS) {
      expect(recommendedBackground(id)).toBe(
        (sharedColormaps.maps as Record<string, { bg: string }>)[id].bg,
      );
    }
    expect(recommendedBackground("viridis")).toBe("dark");
    expect(recommendedBackground("flowjo")).toBe("light");
  });
});

describe("★線と点のインク（散布・等高線・ヒストグラム・外れ値）", () => {
  /** "#rrggbb" / "rgba(r, g, b, a)" を背景に重ねた実色。 */
  const onBackground = (
    css: string,
    bg: readonly [number, number, number],
  ): [number, number, number] => {
    let rgb: number[];
    let a = 1;
    const hex = /^#([0-9a-f]{6})$/i.exec(css);
    if (hex) {
      const n = parseInt(hex[1], 16);
      rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    } else {
      const m = /^rgba?\(([^)]+)\)$/.exec(css);
      if (!m) throw new Error(`読めない色: ${css}`);
      const parts = m[1].split(",").map((v) => Number(v.trim()));
      rgb = parts.slice(0, 3);
      a = parts.length > 3 ? parts[3] : 1;
    }
    return rgb.map((c, i) => c * a + bg[i] * (1 - a)) as [number, number, number];
  };
  /** WCAG 2 の相対輝度。 */
  const luminance = (rgb: readonly number[]): number => {
    const [r, g, b] = rgb.map((c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: readonly number[], b: readonly number[]): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  it("背景ごとに別のインク・同じ背景には同じ実体（描き直しを起こさない）", () => {
    expect(plotInk("dark")).not.toBe(plotInk("light"));
    expect(plotInk("dark")).toBe(plotInk("dark"));
    expect(plotInk("light")).toBe(plotInk("light"));
  });

  it("★線と点は背景に対して 4.5:1 以上（黒背景に黒い点を打たない）", () => {
    // 以前は散布・等高線・ヒストグラムが黒インク決め打ちで、黒背景では消えた
    for (const bg of ["light", "dark"] as const) {
      const ink = plotInk(bg);
      for (const key of ["dot", "contour", "histStroke"] as const) {
        const c = contrast(onBackground(ink[key], BACKGROUND_RGB[bg]), BACKGROUND_RGB[bg]);
        expect(c, `${bg}.${key} = ${ink[key]}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("ヒストグラムの塗りは線より背景寄り（面が線を食わない）", () => {
    for (const bg of ["light", "dark"] as const) {
      const ink = plotInk(bg);
      const back = BACKGROUND_RGB[bg];
      expect(contrast(onBackground(ink.histFill, back), back)).toBeLessThan(
        contrast(onBackground(ink.histStroke, back), back),
      );
    }
  });
});

describe("ゲートの線の色", () => {
  it("黒い背景では、どの色も読める明るさになる（白背景ではそのまま）", () => {
    const luma = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
      return 0.299 * r! + 0.587 * g! + 0.114 * b!;
    };
    for (const c of ["#1f4e79", "#b3462f", "#1e7a3c", "#7b4fa0", "#b26a00", "#00838f", "#a3195b", "#4e5b6e", "#000000"]) {
      expect(gateInk(c, "light")).toBe(c);
      expect(luma(gateInk(c, "dark"))).toBeGreaterThan(120);
    }
    expect(gateInk("rgb(1,2,3)", "dark")).toBe("rgb(1,2,3)"); // 読めない書き方は触らない
  });
});

it("FlowJo 風の配色は、初版の5色を直線でつないだ 256 段のまま", () => {
  const anchors = [[0, 150, 200], [0, 180, 60], [230, 225, 0], [255, 130, 0], [215, 20, 20]];
  const lut = colormapLUT("flowjo");
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * 4, k = Math.min(3, Math.floor(t));
    for (let c = 0; c < 3; c++)
      expect(Math.abs(lut[i * 3 + c]! - (anchors[k]![c]! + (t - k) * (anchors[k + 1]![c]! - anchors[k]![c]!)))).toBeLessThanOrEqual(0.5001);
  }
});
