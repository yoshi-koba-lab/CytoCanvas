/**
 * colormap.ts の単体テスト（`npx vitest run`）。
 *
 * ★このファイルの一番大事な役目は
 *   **画面の色とサーバ書き出しの色が一致し続けること**の固定。
 *   バックエンド側の対になるテストは backend/tests/test_colormaps.py。
 *
 *   共有 LUT (shared/colormaps.json) を両側が読むので LUT 自体はズレない。
 *   ズレるのは **ランク -> LUT 添字の丸め方**。実際に一度ズレていて、
 *   切り捨て (`i | 0`) と四捨五入 (np.rint) の違いで量子化ランク 65536 点中
 *   32,640 点 = 49.8% の色が違った（最大 8/255）。以下で固定する。
 */
import { describe, expect, it } from "vitest";
import {
  BACKGROUND_RGB,
  COLORMAPS,
  DEFAULT_COLORMAP,
  applyColormapToBuffer,
  colormapInfo,
  colormapLUT,
  normalizeColormap,
  recommendedBackground,
} from "./colormap.ts";
import sharedColormaps from "../../../shared/colormaps.json";

/** 配色機能を入れる前から入っている 14 種。 */
const EXPECTED_IDS = [
  "flowjo", "grey", "turbo", "jet", "viridis", "plasma", "magma",
  "inferno", "cividis", "hot", "bone", "cool", "spectral", "cubehelix",
];

/** ランク1点を色付けして RGB を取り出す。 */
function colorOf(rank: number, cmap: string, reverse = false): [number, number, number] {
  const buf = applyColormapToBuffer(
    Float32Array.from([rank]), 1, 1,
    cmap as (typeof COLORMAPS)[number],
    { reverse, background: "dark" },
  );
  return [buf[0], buf[1], buf[2]];
}

function lutColor(cmap: string, i: number): [number, number, number] {
  const lut = colormapLUT(cmap as (typeof COLORMAPS)[number]);
  return [lut[i * 3], lut[i * 3 + 1], lut[i * 3 + 2]];
}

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

describe("★ランク -> LUT 添字の丸め（Python の np.rint と一致させる）", () => {
  it("四捨五入であって切り捨てではない", () => {
    // 添字 i の色は rank が (i-0.5)/255 〜 (i+0.5)/255 のとき出る。
    // 切り捨て実装だと rank=(i-0.4)/255 で i-1 の色が出てしまう。
    for (const i of [1, 7, 128, 200, 254]) {
      for (const eps of [-0.4, 0, 0.4]) {
        expect(colorOf((i + eps) / 255, "grey"), `i=${i} eps=${eps}`)
          .toEqual(lutColor("grey", i));
      }
    }
  });

  it("ちょうど .5 は偶数側へ倒す（np.rint = half-to-even）", () => {
    // 127.5/255 -> 128（偶数）、128.5/255 -> 128（偶数）
    expect(colorOf(127.5 / 255, "grey")).toEqual(lutColor("grey", 128));
    expect(colorOf(128.5 / 255, "grey")).toEqual(lutColor("grey", 128));
    expect(colorOf(2.5 / 255, "grey")).toEqual(lutColor("grey", 2));
    expect(colorOf(3.5 / 255, "grey")).toEqual(lutColor("grey", 4));
  });

  it("端: rank=1 は最終色、rank 超過はクリップ", () => {
    for (const id of ["flowjo", "viridis", "turbo"]) {
      expect(colorOf(1, id)).toEqual(lutColor(id, 255));
      expect(colorOf(2, id)).toEqual(lutColor(id, 255));
    }
  });

  it("rank<=0 と NaN は背景（データ無し）", () => {
    for (const v of [0, -1, NaN]) {
      expect(colorOf(v, "viridis")).toEqual(BACKGROUND_RGB.dark);
    }
  });
});

describe("背景", () => {
  it("light は透明のまま・dark は不透明の黒を焼く", () => {
    const light = applyColormapToBuffer(Float32Array.from([0]), 1, 1, "viridis", {});
    expect(light[3]).toBe(0); // アルファ 0 = 透明
    const dark = applyColormapToBuffer(
      Float32Array.from([0]), 1, 1, "viridis", { background: "dark" },
    );
    expect([dark[0], dark[1], dark[2], dark[3]]).toEqual([0, 0, 0, 255]);
  });

  it("データのある画素は背景設定で変わらない", () => {
    const a = applyColormapToBuffer(Float32Array.from([0.5]), 1, 1, "magma", {});
    const b = applyColormapToBuffer(
      Float32Array.from([0.5]), 1, 1, "magma", { background: "dark" },
    );
    expect([a[0], a[1], a[2]]).toEqual([b[0], b[1], b[2]]);
  });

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

describe("transpose（サーバ配置 -> 画像配置）", () => {
  it("y が上下反転する", () => {
    // bins=2 のサーバ配置 rank[ix*2 + iy]、iy は上向き
    const rank = Float32Array.from([0.2, 0.4, 0.6, 0.8]);
    const out = applyColormapToBuffer(rank, 2, 2, "grey", { transpose: true });
    // 画像の左上 (row0,col0) は ix=0, iy=1 -> rank 0.4
    expect([out[0], out[1], out[2]]).toEqual(colorOf(0.4, "grey"));
    // 画像の左下 (row1,col0) は ix=0, iy=0 -> rank 0.2
    expect([out[2 * 4], out[2 * 4 + 1], out[2 * 4 + 2]]).toEqual(colorOf(0.2, "grey"));
  });
});
