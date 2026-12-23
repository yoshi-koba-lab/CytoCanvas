import { describe, expect, it } from "vitest";
import { dropIndex } from "./useTileDrag.ts";

describe("dropIndex（並べ替えの行き先）", () => {
  const ids = ["a", "b", "c", "d"];
  const move = (id: string, to: string, after: boolean) => {
    const at = dropIndex(ids, id, { id: to, after });
    if (at === null) return null;
    const rest = ids.filter((x) => x !== id);
    rest.splice(at, 0, id);
    return rest.join("");
  };

  it("落とした印のところに入る", () => {
    expect(move("a", "c", false)).toBe("bacd");
    expect(move("a", "c", true)).toBe("bcad");
    expect(move("d", "b", false)).toBe("adbc");
    expect(move("d", "a", false)).toBe("dabc");
    expect(move("a", "d", true)).toBe("bcda");
  });

  it("同じ場所なら動かさない", () => {
    expect(move("b", "a", true)).toBeNull();
    expect(move("b", "c", false)).toBeNull();
    expect(move("x", "c", false)).toBeNull();
  });
});
