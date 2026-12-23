import { describe, expect, it } from "vitest";
import { withDpi } from "./png.ts";

describe("PNG の細かさ", () => {
  it("pHYs を、画素より前に正しい印（CRC）で入れる", () => {
    // 1×1 の本物の PNG
    const src = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const out = withDpi(src, 300);
    const names: string[] = [];
    const v = new DataView(out.buffer);
    for (let p = 8; p < out.length; p += v.getUint32(p) + 12) names.push(String.fromCharCode(...out.subarray(p + 4, p + 8)));
    expect(names).toEqual(["IHDR", "pHYs", "IDAT", "IEND"]);
    expect(v.getUint32(41)).toBe(11811); // 300 dpi = 11811 画素 / m
    expect(v.getUint32(50)).toBe(0x78a53f76); // 同じ中身を zlib.crc32 で計算した値
  });
});
