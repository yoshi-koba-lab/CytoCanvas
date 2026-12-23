/** 画面に落とされたフォルダの中身（lib/dropped.ts）。 */
import { describe, expect, it } from "vitest";
import { filesIn } from "./dropped.ts";

const file = (name: string) => ({
  name, isDirectory: false, file: (ok: (f: File) => void) => ok(new File(["x"], name)),
}) as unknown as FileSystemEntry;
/** ブラウザと同じく、1回に100件ずつ返す。 */
const dir = (name: string, inside: FileSystemEntry[]) => ({
  name, isDirectory: true, createReader: () => {
    let at = 0;
    return { readEntries: (ok: (e: FileSystemEntry[]) => void) => ok(inside.slice(at, (at += 100))) };
  },
}) as unknown as FileSystemEntry;
const names = async (...e: FileSystemEntry[]) => (await filesIn(e)).map((f) => f.name);

describe("filesIn", () => {
  it("開けるものだけを、番号の順に", async () => {
    expect(await names(file("t10.fcs"), file("t2.FCS"), file("memo.txt"), file(".t1.fcs"), file("a.facsws")))
      .toEqual(["a.facsws", "t2.FCS", "t10.fcs"]);
  });

  it("フォルダは中まで見る。書き出した画像のフォルダと隠しフォルダには入らない", async () => {
    const tree = dir("実験", [
      dir("中", [file("b.fcs")]), file("a.fcs"),
      dir("a_images_2026", [file("x.fcs")]), dir(".git", [file("y.fcs")]),
    ]);
    expect(await names(tree)).toEqual(["a.fcs", "b.fcs"]);
  });

  it("100件を超えるフォルダも、全部読む", async () => {
    const many = Array.from({ length: 250 }, (_, i) => file(`t${i}.fcs`));
    const got = await names(dir("d", many));
    expect(got).toHaveLength(250);
    expect(got.at(-1)).toBe("t249.fcs");
  });
});
