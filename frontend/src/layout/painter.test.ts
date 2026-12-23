import { describe, expect, it } from "vitest";
import { SvgPainter } from "./painter.ts";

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
