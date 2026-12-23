import { describe, expect, it } from "vitest";
import type { ChannelMeta, FitResult } from "../api/types.ts";
import { FITS, FIT_KINDS, dyeChannel, fitLines, fitRequest, fitStat } from "./fit.ts";
import { STATS } from "./statistics.ts";
import type { StatKind } from "./statistics.ts";
import source from "../../../backend/core/fits.py?raw";

const fluor = (name: string, more: Partial<ChannelMeta> = {}) => ({ name, is_fluor: true, ...more }) as ChannelMeta;
const same = (name: string) => name;

describe("色素のチャネル", () => {
  const pick = (kind: "cycle" | "cfse", ...names: string[]) => dyeChannel(kind, names.map((n) => fluor(n)), same);

  it("名前から見つける", () => {
    for (const name of ["PI-A", "DAPI-A", "Hoechst 33342-A", "7-AAD-A", "7AAD", "DRAQ5-A", "Vybrant DyeCycle Violet-A", "FxCycle Violet"]) {
      expect(pick("cycle", "PE-A", name)).toBe(name);
    }
    for (const name of ["CFSE-A", "CellTrace Violet-A", "Cell Trace FarRed", "CTV-A", "VPD450-A"]) {
      expect(pick("cfse", "PE-A", name)).toBe(name);
    }
  });

  it("似た名前には、引っかからない", () => {
    expect(pick("cycle", "API-A", "PIP2-A", "APC-A", "Pacific Blue-A", "PE-A")).toBeNull();
    expect(pick("cfse", "CTLA4-A", "PE-A", "FITC-A")).toBeNull();
  });

  it("付けた名前でも見つける。散乱と、高さ・幅の列は選ばない", () => {
    const channels = [fluor("PI-W", { main: false }), { ...fluor("PI"), is_fluor: false }, fluor("PE-A")];
    expect(dyeChannel("cycle", channels, (n) => (n === "PE-A" ? "PI (PE-A)" : n))).toBe("PE-A");
    expect(dyeChannel("cycle", channels, same)).toBeNull();
  });
});

describe("統計の種類", () => {
  it("値の名前は、サーバが返すものと同じ", () => {
    for (const stat of Object.keys(STATS) as StatKind[]) {
      const s = fitStat(stat);
      if (!s) continue;
      expect(FIT_KINDS).toContain(s.kind);
      // 世代は番号で返る
      if (!/^\d$/.test(s.value)) expect(source, stat).toContain(`"${s.value}"`);
    }
    expect(fitStat("median")).toBeNull();
    expect(FIT_KINDS.flatMap((k) => FITS[k].table).every((s) => STATS[s].fit)).toBe(true);
  });
});

describe("図に書く結果", () => {
  const cycle = (values: Record<string, number | null>): FitResult => ({ kind: "cycle", at: 1, n: 1, parts: [], values });

  it("割合には % を付ける。ほとんど無い sub-G1 は書かない", () => {
    const values = { under: 0.2, g1: 58.21, s: 24.1, g2m: 15.04, over: 2.5, cv: 4.08, ratio: 1.953 };
    expect(fitLines(cycle(values), false).map((l) => l.text)).toEqual([
      "G1 58.2%", "S 24.1%", "G2/M 15.0%", ">G2/M 2.50%", "CV 4.08%",
    ]);
    expect(fitLines(cycle(values), true).at(-1)!.text).toBe("G2/G1 1.95");
  });

  it("分裂した細胞がいなければ、出せない指標は – ", () => {
    const fit: FitResult = {
      kind: "cfse", at: 1, n: 1, parts: [], values: { divided: 0, division_index: 0, proliferation_index: null },
    };
    expect(fitLines(fit, false).map((l) => l.text)).toEqual(["Divided 0.00%", "Division Index 0.00", "Proliferation Index –"]);
  });

  it("当てはまらなければ、何も書かない", () => {
    expect(fitLines({ kind: "cycle", problem: "山が見つかりません" }, true)).toEqual([]);
  });
});

it("サーバには、使う位置だけを渡す", () => {
  expect(fitRequest({ kind: "cycle", at: null, like: null })).toEqual({ kind: "cycle" });
  expect(fitRequest({ kind: "cycle", at: 5, like: "a" })).toEqual({ kind: "cycle", at: 5 });
  expect(fitRequest({ kind: "cfse", at: null, like: "a" })).toEqual({ kind: "cfse", like: "a" });
});
