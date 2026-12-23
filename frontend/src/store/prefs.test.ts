import { describe, expect, it } from "vitest";
import { readPrefs } from "./prefs.ts";

describe("readPrefs", () => {
  const defaults = { uiSize: "normal", panes: { left: 224, right: 312, chart: 344 }, figureDpi: 300, figureHeading: true };

  it("保存したものを読む", () => {
    const saved = { uiSize: "small", panes: { left: 200, right: 400, chart: 500 }, figureDpi: 600, figureHeading: false };
    expect(readPrefs(JSON.stringify(saved))).toEqual(saved);
  });

  it("ペインの幅は、使える範囲に収める", () => {
    expect(readPrefs('{"panes":{"left":10,"right":9999}}').panes).toEqual({ left: 150, right: 560, chart: 344 });
  });

  it("無い・壊れている・意味のない値なら既定", () => {
    for (const text of [null, "", "{", "null", "3", '{"figureDpi":12,"figureHeading":"no","uiSize":"toString"}'])
      expect(readPrefs(text)).toEqual(defaults);
  });
});
