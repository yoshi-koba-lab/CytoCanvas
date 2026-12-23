import { describe, expect, it } from "vitest";
import type { ChannelMeta, SampleMeta } from "../api/types.ts";
import { firstChannels, firstSamples } from "./analysis.ts";

const channels = ["FSC-A", "FITC-A", "PE-A", "PE-H", "APC-A"].map((name) => ({
  name, base: name.slice(0, -2), stain: null, is_fluor: name !== "FSC-A", main: name !== "PE-H",
})) as unknown as ChannelMeta[];
const tube = (tube_name: string, more: Partial<SampleMeta> = {}) =>
  ({ sample_id: tube_name, tube_name, path: "", channels, ...more }) as unknown as SampleMeta;

describe("はじめに選ぶサンプル", () => {
  const all = [tube("Sample 1"), tube("Sample 2"), tube("Unstained"), tube("PE"), tube("Sample 1 copy", { duplicate_of: "Sample 1" })];

  it("対照と、二重に書き出したものは入れない", () => {
    expect(firstSamples(all, all[0]!)).toEqual(["Sample 1", "Sample 2"]);
  });

  it("対照を見ているときは、それだけ", () => {
    expect(firstSamples(all, all[3]!)).toEqual(["PE"]);
  });
});

describe("はじめに選ぶチャネル", () => {
  it("標的の名前が付いているもの。付けていなければ、蛍光の全部（高さは入れない）", () => {
    expect(firstChannels(channels, (c) => c !== "PE-A")).toEqual(["FITC-A", "APC-A"]);
    expect(firstChannels(channels, () => false)).toEqual(["FITC-A", "PE-A", "APC-A"]);
    expect(firstChannels(channels, (c) => c === "PE-A")).toEqual(["FITC-A", "PE-A", "APC-A"]);
  });
});
