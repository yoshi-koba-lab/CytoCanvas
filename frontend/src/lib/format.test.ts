import { describe, expect, it } from "vitest";
import { whenText } from "./format.ts";

describe("whenText（いつのことか）", () => {
  const now = new Date(2026, 11, 22, 9, 5);
  const at = (y: number, mo: number, d: number, h: number, mi: number) =>
    whenText(new Date(y, mo - 1, d, h, mi).getTime() / 1000, now);

  it("今日は時刻だけ", () => {
    expect(at(2026, 12, 22, 0, 1)).toBe("00:01");
    expect(at(2026, 12, 22, 9, 4)).toBe("09:04");
  });
  it("昨日は、24時間たっていなくても昨日", () => {
    expect(at(2026, 12, 21, 23, 59)).toBe("昨日 23:59");
  });
  it("今年は月日と時刻、前の年は年月日", () => {
    expect(at(2026, 12, 20, 14, 32)).toBe("12/20 14:32");
    expect(at(2025, 12, 31, 14, 32)).toBe("2025/12/31");
  });
  it("分からなければ —", () => {
    expect(whenText(null)).toBe("—");
    expect(whenText(Number.NaN)).toBe("—");
  });
});
