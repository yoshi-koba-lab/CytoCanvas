/**
 * 場所ピッカーの計算部分（store/pathPicker.ts）。
 *
 * ★ここが壊れると、保存先が `/a/b//name` になったり、親に戻れなくなったりする。
 *   固定すること:
 *     - dir + 名前 の連結で `/` が重複しない・ルート直下も作れる
 *     - 保存の名前が空なら**空文字**を返す（`~/Desktop/.fcsws.json` を作らない）
 *     - ピッカーを開く位置（ファイルなら親、フォルダならそこ）
 *     - パンくずが必ずルートから並ぶ
 */
import { describe, expect, it } from "vitest";
import {
  baseOf,
  crumbs,
  dirOf,
  groupOf,
  joinPath,
  looksLikeFile,
  matchesExt,
  mtimeText,
  shortPath,
  sizeText,
  startDirFor,
  stripTrailingSlash,
} from "./pathPicker.ts";

describe("dirOf / baseOf", () => {
  it("ふつうのパスを分解する", () => {
    expect(dirOf("/tmp/axisbar/Synth_001.fcs")).toBe("/tmp/axisbar");
    expect(baseOf("/tmp/axisbar/Synth_001.fcs")).toBe("Synth_001.fcs");
  });

  it("末尾の / は落とす", () => {
    expect(dirOf("/tmp/axisbar/")).toBe("/tmp");
    expect(baseOf("/tmp/axisbar/")).toBe("axisbar");
    expect(stripTrailingSlash("/tmp/axisbar///")).toBe("/tmp/axisbar");
  });

  it("ルート直下と空文字で壊れない", () => {
    expect(dirOf("/tmp")).toBe("/");
    expect(dirOf("/")).toBe("");
    expect(baseOf("/")).toBe("/");
    expect(dirOf("")).toBe("");
    expect(baseOf("")).toBe("");
  });
});

describe("joinPath", () => {
  it("/ が重複しない", () => {
    expect(joinPath("/Users/x/Desktop", "exp002")).toBe("/Users/x/Desktop/exp002");
    expect(joinPath("/Users/x/Desktop/", "exp002")).toBe("/Users/x/Desktop/exp002");
  });

  it("ルート直下も作れる", () => {
    expect(joinPath("/", "exp002")).toBe("/exp002");
  });

  it("★名前が空なら空文字（拡張子だけのファイルを作らせない）", () => {
    expect(joinPath("/Users/x/Desktop", "")).toBe("");
    expect(joinPath("/Users/x/Desktop", "   ")).toBe("");
  });

  it("絶対パスを打たれたらそれを優先する（手打ちを壊さない）", () => {
    expect(joinPath("/Users/x/Desktop", "/Volumes/DATA/a.facsws")).toBe(
      "/Volumes/DATA/a.facsws",
    );
  });
});

describe("looksLikeFile / startDirFor", () => {
  it("拡張子があればファイル扱い", () => {
    expect(looksLikeFile("/tmp/axisbar/Synth_001.fcs")).toBe(true);
    expect(looksLikeFile("/tmp/axisbar")).toBe(false);
    expect(looksLikeFile("/Volumes/DATA/experiment_001")).toBe(false);
  });

  it("開く位置は、ファイルなら親・フォルダならそこ", () => {
    expect(startDirFor("/tmp/axisbar/Synth_001.fcs")).toBe("/tmp/axisbar");
    expect(startDirFor("/tmp/axisbar")).toBe("/tmp/axisbar");
    expect(startDirFor("")).toBe("");
  });
});

describe("crumbs", () => {
  it("ルートから並ぶ", () => {
    expect(crumbs("/tmp/axisbar")).toEqual([
      { label: "/", path: "/" },
      { label: "tmp", path: "/tmp" },
      { label: "axisbar", path: "/tmp/axisbar" },
    ]);
  });

  it("ルート単体・空文字で壊れない", () => {
    expect(crumbs("/")).toEqual([{ label: "/", path: "/" }]);
    expect(crumbs("")).toEqual([]);
  });
});

describe("matchesExt", () => {
  it("大文字小文字を区別しない", () => {
    expect(matchesExt("A.FCS", [".fcs"])).toBe(true);
    expect(matchesExt("a.json", [".fcs"])).toBe(false);
    expect(matchesExt("ws.fcsws.json", [".facsws", ".json"])).toBe(true);
  });

  it("指定なしは全部通す", () => {
    expect(matchesExt("何でも", [])).toBe(true);
    expect(matchesExt("何でも")).toBe(true);
  });
});

describe("shortPath", () => {
  it("短いパスはそのまま", () => {
    expect(shortPath("/tmp/axisbar")).toBe("/tmp/axisbar");
  });

  it("★長いパスは末尾（フォルダ名）を残して先頭を畳む", () => {
    const p = "/Volumes/DATA/experiment_001/2026-08-01/run3";
    const s = shortPath(p, 34);
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("/run3")).toBe(true);
    expect(s.length).toBeLessThanOrEqual(35);
    // ★先頭の "/" が末尾に回り込まない（direction:rtl の嘘表示を避けた理由）
    expect(s.endsWith("/")).toBe(false);
  });

  it("1階層しか無くても壊れない", () => {
    expect(shortPath("/" + "x".repeat(80), 20)).toBe("…/" + "x".repeat(80));
  });
});

describe("sizeText / mtimeText", () => {
  it("ディレクトリ（null）は空欄", () => {
    expect(sizeText(null)).toBe("");
    expect(mtimeText(null)).toBe("");
    expect(mtimeText(Number.NaN)).toBe("");
  });

  it("桁が上がる", () => {
    expect(sizeText(512)).toBe("512 B");
    expect(sizeText(2048)).toBe("2.0 KB");
    expect(sizeText(5 * 1024 ** 2)).toBe("5.0 MB");
  });

  it("時刻は YYYY-MM-DD HH:MM", () => {
    expect(mtimeText(1785569238)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});

describe("groupOf", () => {
  it("kind をグループ見出しに割り振る", () => {
    expect(groupOf("recent")).toBe("最近使った場所");
    expect(groupOf("volume")).toBe("ボリューム");
    expect(groupOf("home")).toBe("よく使う場所");
    expect(groupOf("desktop")).toBe("よく使う場所");
    expect(groupOf("なにか")).toBe("その他");
  });
});
