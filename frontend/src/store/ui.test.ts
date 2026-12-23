/**
 * 通知（store/ui.ts）の寿命。
 *
 * ★確かめること
 *   - TTL で消える
 *   - **同じ本文を積み直しても寿命は最後の push から TTL**。以前は満了までの
 *     長さを丸ごと測り直していたので、重複した警告が最大 2×TTL 居座った
 *     （条件を直したのに古い警告が消えず「直っていない」ように見えた）
 *   - clearMessages() が掃除タイマーごと止める（消したものが後から復活しない）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUIStore } from "./ui.ts";

const texts = () => useUIStore.getState().messages.map((m) => m.text);

beforeEach(() => {
  vi.useFakeTimers();
  useUIStore.getState().clearMessages();
});

afterEach(() => {
  useUIStore.getState().clearMessages();
  vi.useRealTimers();
});

describe("通知の寿命", () => {
  it("info は 4 秒で消える", () => {
    useUIStore.getState().push("info", "読み込みました");
    vi.advanceTimersByTime(3999);
    expect(texts()).toEqual(["読み込みました"]);
    vi.advanceTimersByTime(2);
    expect(texts()).toEqual([]);
  });

  it("★積み直しても寿命は最後の push から TTL（2倍にならない）", () => {
    useUIStore.getState().push("warning", "補正は蛍光×蛍光でしか効きません");
    vi.advanceTimersByTime(5000);
    useUIStore.getState().push("warning", "補正は蛍光×蛍光でしか効きません");
    expect(useUIStore.getState().messages).toHaveLength(1);   // 重複は積まない
    // 最後の push から 7 秒（= 12 秒）で消える。以前はここで生き残っていた
    vi.advanceTimersByTime(6999);
    expect(useUIStore.getState().messages).toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(texts()).toEqual([]);
  });

  it("種類ごとに寿命が違っても、いちばん早い期限から順に消える", () => {
    const ui = useUIStore.getState();
    ui.push("error", "壊れた");        // 14s
    ui.push("info", "できた");          // 4s
    vi.advanceTimersByTime(4001);
    expect(texts()).toEqual(["壊れた"]);
    vi.advanceTimersByTime(10000);
    expect(texts()).toEqual([]);
  });

  it("その場の操作が付いた通知は、押すまでの時間を残す", () => {
    useUIStore.getState().push("info", "自動保存してあります", null, { label: "戻る", run: () => {} });
    vi.advanceTimersByTime(19_000);
    expect(texts()).toHaveLength(1);
    vi.advanceTimersByTime(1_001);
    expect(texts()).toEqual([]);
  });

  it("詳しい中身を開いた通知は消えない（閉じるまで残す）", () => {
    useUIStore.getState().push("error", "3 件を開けませんでした", "a\nb\nc");
    useUIStore.getState().hold(useUIStore.getState().messages[0].id);
    vi.advanceTimersByTime(60_000);
    expect(texts()).toHaveLength(1);
    useUIStore.getState().dismiss(useUIStore.getState().messages[0].id);
    expect(texts()).toEqual([]);
  });

  it("clearMessages のあとにタイマーが動いても何も起きない", () => {
    useUIStore.getState().push("info", "消える予定");
    useUIStore.getState().clearMessages();
    useUIStore.getState().push("info", "残るはず");
    vi.advanceTimersByTime(3999);
    expect(texts()).toEqual(["残るはず"]);   // 前の掃除タイマーに巻き込まれない
  });

  it("手で閉じた通知は復活しない", () => {
    useUIStore.getState().push("info", "A");
    const id = useUIStore.getState().messages[0].id;
    useUIStore.getState().dismiss(id);
    expect(texts()).toEqual([]);
    vi.advanceTimersByTime(10000);
    expect(texts()).toEqual([]);
  });
});
