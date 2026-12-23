import { describe, expect, it } from "vitest";
import type { ChannelMeta, SampleMeta } from "../api/types.ts";
import { UNSTAINED, guessDetector, isUnstained, rolesOf, tubeName } from "./controls.ts";

function sample(name: string, dets: string[], extra: Partial<SampleMeta> = {}): SampleMeta {
  const channels = ["FSC-A", "SSC-A", ...dets.map((d) => `${d}-A`), ...dets.map((d) => `${d}-H`)].map(
    (n, index) =>
      ({
        index,
        name: n,
        base: n.slice(0, -2),
        stain: null,
        is_fluor: !/^[FS]SC/.test(n),
        is_scatter: /^[FS]SC/.test(n),
        main: n.endsWith("-A"),
      }) as unknown as ChannelMeta,
  );
  return {
    sample_id: name,
    path: `/data/${name}.fcs`,
    tube_name: null,
    channels,
    duplicate_of: null,
    ...extra,
  } as unknown as SampleMeta;
}

const LYRIC = ["FITC", "PE", "PerCP-Cy5.5", "PE-Cy7", "APC", "APC-R700", "APC-Cy7", "BV421", "BV510", "BV605", "BV711", "BV786"];
const SONY = ["FITC", "PE", "PE-Cy5.5", "PE-Cy7", "APC", "Alexa Fluor 700", "APC-Cy7", "BV421"];

describe("単染色の名前から検出器を当てる", () => {
  it.each([
    ["Tube_002_APC-Cy7", LYRIC, "APC-Cy7-A"],
    ["APC-Fire 750", LYRIC, "APC-Cy7-A"],
    ["APC", LYRIC, "APC-A"],
    ["single_PE", LYRIC, "PE-A"],
    ["PE Cy7 comp", LYRIC, "PE-Cy7-A"],
    ["PerCP-Cy5.5", LYRIC, "PerCP-Cy5.5-A"],
    ["A488", LYRIC, "FITC-A"],
    ["AF700", LYRIC, "APC-R700-A"],
    ["AF700", SONY, "Alexa Fluor 700-A"],
    ["BV785", LYRIC, "BV786-A"],
  ])("%s", (name, dets, want) => {
    expect(guessDetector(sample(name, dets))).toBe(want);
  });

  it("検出器の名前が番号の装置では、列のラベルにある色素・標的で当てる", () => {
    const labels: Record<string, string> = {
      "FL1-A": "FL1_FITC_CD3",
      "FL2-A": "FL2_PE_CD19",
      "FL3-A": "FL3_PE-Dazzle_CD8/CD4",
      "FL4-A": "CD45: Brilliant Violet 650-A",
      "FL6-A": "FL6_APC_HLA-DR",
    };
    const s = (name: string) => {
      const x = sample(name, ["FL1", "FL2", "FL3", "FL4", "FL6"]);
      return { ...x, channels: x.channels.map((c) => ({ ...c, stain: labels[c.name] ?? c.name })) };
    };
    expect(guessDetector(s("APC"))).toBe("FL6-A");
    expect(guessDetector(s("FITC"))).toBe("FL1-A");
    expect(guessDetector(s("PE Dazzle594"))).toBe("FL3-A");
    expect(guessDetector(s("BV650_single"))).toBe("FL4-A");
    expect(guessDetector(s("CD19 only"))).toBe("FL2-A");
    expect(guessDetector(s("HLA-DR"))).toBe("FL6-A");
    expect(guessDetector(s("ALL"))).toBeNull();
  });

  it("続けて書いた名前も読む。ほかの語の途中の PE は読まない", () => {
    expect(guessDetector(sample("CD8PE-Cy7", LYRIC))).toBe("PE-Cy7-A");
    expect(guessDetector(sample("CD19PE", LYRIC))).toBe("PE-A");
    expect(guessDetector(sample("CD3APCFire750", LYRIC))).toBe("APC-Cy7-A");
    expect(guessDetector(sample("CD11bPerCP-Cy5.5", LYRIC))).toBe("PerCP-Cy5.5-A");
    expect(guessDetector(sample("Specimen_001_APC", LYRIC))).toBe("APC-A");
    expect(guessDetector(sample("Specimen_001", LYRIC))).toBeNull();
  });

  it("検出器の番号は、続く数字と取り違えない", () => {
    const mo = ["FL1", "FL10", "FL2"];
    expect(guessDetector(sample("FL1 only", mo))).toBe("FL1-A");
    expect(guessDetector(sample("FL10 only", mo))).toBe("FL10-A");
  });

  it("多重染色や、分からない名前は決めない", () => {
    expect(guessDetector(sample("PE APC BV421", LYRIC))).toBeNull();
    expect(guessDetector(sample("Sample 1", LYRIC))).toBeNull();
  });

  it("その装置に無い色素は決めない", () => {
    expect(guessDetector(sample("BUV395", LYRIC))).toBeNull();
  });
});

describe("役割", () => {
  const all = [
    sample("Unstained", LYRIC),
    sample("PE", LYRIC),
    sample("APC", LYRIC),
    sample("Unstained_2", LYRIC),
    sample("Full stain", LYRIC),
  ];

  it("名前から決め、未染色は1本だけにする", () => {
    expect(isUnstained(all[0]!)).toBe(true);
    for (const n of ["Nega", "NEG", "blank2", "no stain", "未染色"]) {
      expect(isUnstained(sample(n, LYRIC))).toBe(true);
    }
    expect(isUnstained(sample("CD4 negative PE", LYRIC))).toBe(false);
    expect(rolesOf(all, {})).toEqual({
      Unstained: UNSTAINED,
      PE: "PE-A",
      APC: "APC-A",
      Unstained_2: "",
      "Full stain": "",
    });
  });

  it("自分で選んだものが優先する（未染色を選び直したら、名前からの方は外れる）", () => {
    const r = rolesOf(all, { PE: "", Unstained_2: UNSTAINED });
    expect(r.PE).toBe("");
    expect(r.Unstained_2).toBe(UNSTAINED);
    expect(r.Unstained).toBe("");
  });

  it("書類に残っている割り当てが、名前からの推測より優先する（後から足した分だけ推測する）", () => {
    const r = rolesOf(all, {}, { PE: "BV421-A", APC: "", Unstained_2: UNSTAINED });
    expect(r).toEqual({
      Unstained: "",
      PE: "BV421-A",
      APC: "",
      Unstained_2: UNSTAINED,
      "Full stain": "",
    });
  });

  it("閉じたサンプルを未染色に選んだままでも、残りから決め直せる", () => {
    expect(rolesOf(all, { gone: UNSTAINED }).Unstained).toBe(UNSTAINED);
  });
});

it("名前は、付けた名前かファイル名（拡張子なし）", () => {
  expect(tubeName(sample("a.b", LYRIC))).toBe("a.b");
  expect(tubeName(sample("x", LYRIC, { path: "/d/x.LMD" }))).toBe("x");
  expect(tubeName(sample("x", LYRIC, { tube_name: "Tube 1" }))).toBe("Tube 1");
});
