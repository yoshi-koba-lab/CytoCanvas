/**
 * 通知（エラー・警告・情報）と右パネルのタブ。
 *
 * ★API 失敗は必ずここに積んで画面に出す。バックエンド未起動でも
 *   アプリは動き続ける（白画面にしない）というのが受入条件。
 */
import { create } from "zustand";
import { APIError, toAPIError } from "../api/client.ts";

export type MessageKind = "error" | "warning" | "info";

export interface MessageAction {
  label: string;
  run: () => void;
}

export interface AppMessage {
  id: number;
  kind: MessageKind;
  text: string;
  detail?: string | null;
  /** その場でできること（「前の作業に戻る」など）。押すと通知は消える。 */
  action?: MessageAction | null;
  at: number;
  /**
   * 自動で消える時刻（epoch ms）。**0 は消さない**。
   *
   * ★消える条件を「データ」にしてある。以前は1件ごとに setTimeout を張って
   *   自分を再帰的に張り直していて、
   *     - 積み直し（同じ本文の再push）のたびに **残り時間ではなく満了までの
   *       長さを丸ごと**測り直していたので、重複した警告が最大 2×TTL 居座った
   *     - 重複時は古い方の id を残すのに、タイマーは**入らなかった新しい id**に
   *       張られていた（毎回1本の孤児タイマー）
   *     - タイマーの控えがどこにも無いので clearMessages() が止められない
   *   という3つが同時に起きていた。期限を持てば、積み直しは「期限を延ばす」
   *   だけになり、掃除は締切順の1本のタイマーで足りる。
   */
  expiresAt: number;
}

export type PanelTab = "channels" | "gates" | "images";

interface UIState {
  messages: AppMessage[];
  panelTab: PanelTab;
  backendOnline: boolean | null; // null = 未確認
  push: (
    kind: MessageKind,
    text: string,
    detail?: string | null,
    action?: MessageAction | null,
  ) => void;
  pushError: (e: unknown, context?: string) => APIError;
  dismiss: (id: number) => void;
  /** 読んでいる間は消さない（詳しい中身を開いたとき）。 */
  hold: (id: number) => void;
  clearMessages: () => void;
  setPanelTab: (t: PanelTab) => void;
  setBackendOnline: (v: boolean) => void;
}

let seq = 1;
/**
 * ★同時に出す上限は 3。以前は 50 件を下に積み上げていて、
 *   (a) プロットに覆いかぶさって操作できなくなる
 *   (b) **古い警告が消えないので、条件を直した後も出っぱなしに見える**
 *   （散乱軸で出た「補正は蛍光×蛍光でしか効きません」が、蛍光に変えた後も
 *     残っていて「直っていない」ように見えた）
 *   という2つの実害が出た。
 */
const MAX_MESSAGES = 3;
/** 自動で消えるまで（ms）。エラーは読む時間が要るので長め。0 は消さない。 */
const TTL: Record<MessageKind, number> = { info: 4000, warning: 7000, error: 14000 };
/** 操作の付いた通知は、読んで押すまでの時間を残す。 */
const ACTION_TTL = 20_000;

/** その種類の満了時刻。0 = 消さない。 */
function deadline(kind: MessageKind, now: number): number {
  const ms = TTL[kind];
  return ms > 0 ? now + ms : 0;
}

/**
 * 同じ本文が既に出ていれば積まずに時刻と期限だけ更新する（連打で埋まらないように）。
 * ★id は**古い方を残す**（行が消えて出直すとちらつくため）。期限は新しい方に
 *   延ばす ＝ 「もう一度出た」ぶんだけ寿命が伸びる。
 */
function merge(list: AppMessage[], m: AppMessage): AppMessage[] {
  const dup = list.find((x) => x.kind === m.kind && x.text === m.text);
  if (dup) {
    return list.map((x) =>
      x.id === dup.id
        ? { ...x, detail: m.detail, action: m.action, at: m.at, expiresAt: m.expiresAt }
        : x,
    );
  }
  return [m, ...list].slice(0, MAX_MESSAGES);
}

/**
 * 期限切れの掃除。★タイマーは**常に1本だけ**で、次に切れる期限に合わせて張る。
 *   1件ごとの再帰タイマーは持たない（消えた通知の孤児タイマーが残らない）。
 */
let sweepTimer: ReturnType<typeof setTimeout> | null = null;

function cancelSweep(): void {
  if (sweepTimer !== null) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
}

function scheduleSweep(): void {
  cancelSweep();
  let next = Number.POSITIVE_INFINITY;
  for (const m of useUIStore.getState().messages) {
    if (m.expiresAt > 0 && m.expiresAt < next) next = m.expiresAt;
  }
  if (!Number.isFinite(next)) return;      // 消える予定が1件も無い
  sweepTimer = setTimeout(sweep, Math.max(0, next - Date.now()));
  // ★node（単体テスト）ではこのタイマーでプロセスを生かし続けない。
  //   ブラウザの setTimeout は数値を返すだけなので何も起きない。
  (sweepTimer as unknown as { unref?: () => void }).unref?.();
}

function sweep(): void {
  sweepTimer = null;
  const now = Date.now();
  const cur = useUIStore.getState().messages;
  const kept = cur.filter((m) => m.expiresAt <= 0 || m.expiresAt > now);
  if (kept.length !== cur.length) useUIStore.setState({ messages: kept });
  scheduleSweep();                          // 残っている中の最短期限で張り直す
}

export const useUIStore = create<UIState>()((set) => ({
  messages: [],
  panelTab: "channels",
  backendOnline: null,

  push: (kind, text, detail = null, action = null) => {
    const at = Date.now();
    const expiresAt = action ? at + ACTION_TTL : deadline(kind, at);
    const m: AppMessage = { id: seq++, kind, text, detail, action, at, expiresAt };
    set((s) => ({ messages: merge(s.messages, m) }));
    scheduleSweep();
  },

  pushError: (e, context) => {
    const err = toAPIError(e);
    if (err.kind === "aborted") return err; // 連打によるキャンセルは黙って捨てる
    const text = context ? `${context}: ${err.userMessage}` : err.userMessage;
    const at = Date.now();
    const msg: AppMessage = {
      id: seq++,
      kind: "error",
      text,
      detail: err.detail,
      at,
      expiresAt: deadline("error", at),
    };
    set((s) => ({
      backendOnline: err.isBackendDown ? false : s.backendOnline,
      messages: merge(s.messages, msg),
    }));
    scheduleSweep();
    return err;
  },

  dismiss: (id) => {
    set((s) => ({ messages: s.messages.filter((m) => m.id !== id) }));
    scheduleSweep();
  },
  hold: (id) => {
    set((s) => ({
      messages: s.messages.map((m) => (m.id === id ? { ...m, expiresAt: 0 } : m)),
    }));
    scheduleSweep();
  },
  clearMessages: () => {
    cancelSweep();                          // ★止められる（前は止められなかった）
    set({ messages: [] });
  },
  setPanelTab: (t) => set({ panelTab: t }),
  setBackendOnline: (v) => set({ backendOnline: v }),
}));
