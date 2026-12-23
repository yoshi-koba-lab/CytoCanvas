/** ワークシートのファイル名と大きさの扱い（store/workspaceSave.ts）。 */
import { describe, expect, it } from "vitest";
import {
  WS_BUNDLE_SUFFIX,
  WS_SUFFIX,
  formatFileSize,
  normalizeWsPath,
  switchWsSuffix,
} from "./workspaceSave.ts";

describe("normalizeWsPath", () => {
  it("拡張子が無ければ、埋め込みなし = .fcsws.json", () => {
    expect(normalizeWsPath("~/Desktop/exp002", false)).toBe(
      "~/Desktop/exp002" + WS_SUFFIX,
    );
    expect(normalizeWsPath("~/Desktop/exp002")).toBe("~/Desktop/exp002" + WS_SUFFIX);
  });

  it("拡張子が無ければ、埋め込みあり = .facsws（サーバの BUNDLE_EXT）", () => {
    // ★ここを .json のままにすると、サーバが勝手に .facsws へ付け替えて
    //   「ファイル名を変えた」という警告が毎回出る。
    expect(normalizeWsPath("~/Desktop/exp002", true)).toBe(
      "~/Desktop/exp002" + WS_BUNDLE_SUFFIX,
    );
  });

  it("ユーザが書いた拡張子は尊重する（二重に足さない）", () => {
    expect(normalizeWsPath("/tmp/a.fcsws.json", true)).toBe("/tmp/a.fcsws.json");
    expect(normalizeWsPath("/tmp/a.JSON", true)).toBe("/tmp/a.JSON");
    expect(normalizeWsPath("/tmp/a.facsws", false)).toBe("/tmp/a.facsws");
  });

  it("前後の空白は落とす。空文字は空文字のまま", () => {
    expect(normalizeWsPath("  /tmp/a.json  ")).toBe("/tmp/a.json");
    expect(normalizeWsPath("   ")).toBe("");
    expect(normalizeWsPath("")).toBe("");
  });
});

describe("formatFileSize", () => {
  it("B / KB / MB / GB まで出す（埋め込みは GB になりうる）", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(5 * 1024 ** 2)).toBe("5.0 MB");
    expect(formatFileSize(3 * 1024 ** 3)).toBe("3.00 GB");
  });

  it("不明（null / NaN / 負）は「—」", () => {
    expect(formatFileSize(null)).toBe("—");
    expect(formatFileSize(undefined)).toBe("—");
    expect(formatFileSize(Number.NaN)).toBe("—");
    expect(formatFileSize(-1)).toBe("—");
  });
});

describe("switchWsSuffix（入れ方を切り替えたとき）", () => {
  it("付いている拡張子を取り替える", () => {
    expect(switchWsSuffix("/d/a.facsws", false)).toBe("/d/a.fcsws.json");
    expect(switchWsSuffix("/d/a.fcsws.json", true)).toBe("/d/a.facsws");
    expect(switchWsSuffix("/d/a.json", true)).toBe("/d/a.facsws");
  });

  it("付いていなければ触らない（名前の途中の点は拡張子ではない）", () => {
    expect(switchWsSuffix("/d/a", true)).toBe("/d/a");
    expect(switchWsSuffix("/d/2026.08.01", false)).toBe("/d/2026.08.01");
    expect(switchWsSuffix("", true)).toBe("");
  });
});
