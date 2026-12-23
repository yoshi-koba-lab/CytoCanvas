/** ショートカット → 操作（store/commands.ts）。 */
import { describe, expect, it } from "vitest";
import { commandForKey } from "./commands.ts";
import type { KeyLike } from "./history.ts";

const key = (k: string, o: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  metaKey: true,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  target: null,
  ...o,
});
const input = { tagName: "INPUT", type: "text" } as unknown as EventTarget;

describe("commandForKey", () => {
  it("⌘S / ⇧⌘S / ⌘O / ⌘Z / ⇧⌘Z", () => {
    expect(commandForKey(key("s"))).toBe("save");
    expect(commandForKey(key("S", { shiftKey: true }))).toBe("save-as");
    expect(commandForKey(key("o"))).toBe("open");
    expect(commandForKey(key("z"))).toBe("undo");
    expect(commandForKey(key("Z", { shiftKey: true }))).toBe("redo");
  });

  it("Ctrl でも同じ", () => {
    expect(commandForKey(key("s", { metaKey: false, ctrlKey: true }))).toBe("save");
  });

  it("修飾なし・⌥ 付き・変換中は拾わない", () => {
    expect(commandForKey(key("s", { metaKey: false }))).toBeNull();
    expect(commandForKey(key("s", { altKey: true }))).toBeNull();
    expect(commandForKey(key("s", { isComposing: true }))).toBeNull();
  });

  it("⌥↑ / ⌥↓ は前後のサンプル。入力欄では、語の移動に譲る", () => {
    const alt = (k: string, o: Partial<KeyLike> = {}) => commandForKey(key(k, { metaKey: false, altKey: true, ...o }));
    expect([alt("ArrowUp"), alt("ArrowDown"), alt("ArrowLeft")]).toEqual(["prev-sample", "next-sample", null]);
    expect(alt("ArrowUp", { target: input })).toBeNull();
    expect(alt("ArrowUp", { shiftKey: true })).toBeNull();
  });

  it("★入力欄の中では、保存は効くが、戻すは入力欄に譲る", () => {
    expect(commandForKey(key("s", { target: input }))).toBe("save");
    expect(commandForKey(key("z", { target: input }))).toBeNull();
  });

  it("関係の無いキーには触らない（⌘C・⌘V・⌘R）", () => {
    for (const k of ["c", "v", "r", "a", "Escape", "Delete"]) {
      expect(commandForKey(key(k)), k).toBeNull();
    }
  });
});
