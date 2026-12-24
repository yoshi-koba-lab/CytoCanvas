import { describe, expect, it } from "vitest";
import { ScenePainter, SvgPainter } from "./painter.ts";

describe("SVG に書く", () => {
  it("色や文字に紛れた記号は、図の部品にならない", () => {
    const bad = `#fff"/><image href="x" onerror="1`;
    const p = new SvgPainter(10, 10);
    p.rect({ x: 0, y: 0, w: 1, h: 1 }, { fill: bad, stroke: bad });
    p.path([[0, 0], [1, 1]], { stroke: bad });
    p.text(0, 0, `<image href="x">`, { size: 9, color: bad });
    const drawn = p.inner();
    expect(drawn.match(/&quot;\/&gt;&lt;image/g)).toHaveLength(4); // 塗り・線・線・文字の色
    expect(drawn).not.toContain("<image");
    expect(drawn).not.toContain(`" onerror="`);
  });
});

describe("傾いた文字と、縁だけの文字", () => {
  const style = { size: 10, color: "#112233" };
  const pdf = (...t: Parameters<ScenePainter["text"]>) => {
    const p = new ScenePainter();
    p.page(100, 100);
    p.text(...t);
    return p.done("").pages[0]!.ops[0]!;
  };
  const svg = (...t: Parameters<SvgPainter["text"]>) => {
    const p = new SvgPainter(100, 100, null);
    p.text(...t);
    return p.inner();
  };

  it("(x, y) を中心に、右へ回す。どの形式でも同じところに書く", () => {
    const at = [50, 40, "FSC-A", { ...style, va: "m" as const, angle: Math.PI / 6 }] as const;
    expect(svg(...at)).toContain('transform="translate(50,40) rotate(30)" y="3.4"');
    const op = pdf(...at);
    expect([op[1], op[2]]).toEqual([expect.closeTo(50 - 3.4 * 0.5, 6), expect.closeTo(40 + 3.4 * Math.cos(Math.PI / 6), 6)]);
    expect(op[7]).toBeCloseTo(Math.PI / 6, 9);
    // 90° 回した文字は、これまでどおり
    expect(pdf(50, 40, "a", { ...style, turn: true })[7]).toBe(true);
    expect(pdf(50, 40, "a", style)[7]).toBe(false);
  });

  it("縁だけを引くときは、中を塗らない", () => {
    const outline = { color: "#ffffff", width: 3, alpha: 0.88 };
    expect(svg(5, 5, "43.9", { ...style, outline })).toMatch(/fill="none" stroke="#ffffff" stroke-width="3" [^>]*opacity="0.88"/);
    expect(svg(5, 5, "43.9", style)).toMatch(/fill="#112233"/);
    expect(pdf(5, 5, "43.9", { ...style, outline })[10]).toEqual(["#ffffff", 3, 0.88]);
    expect(pdf(5, 5, "43.9", style)).toHaveLength(10);
  });
});
