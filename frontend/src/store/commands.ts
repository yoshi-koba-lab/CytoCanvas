/**
 * アプリの操作（メニュー・ショートカット・Mac のメニューバーが同じものを呼ぶ）。
 */
import { host } from "../lib/host.ts";
import { exportEventsCsv, exportEventsFcs } from "./exports.ts";
import {
  newDocument,
  reconnect,
  save,
  saveBeforeClosing,
  sendAll,
  showOpen,
  showSaveAs,
  useDocumentStore,
} from "./document.ts";
import { isTypingTarget, shortcutAction, useHistoryStore } from "./history.ts";
import type { KeyLike } from "./history.ts";
import { useImagesStore } from "./images.ts";
import { stepSample } from "./sampleGroups.ts";
import { useSessionStore } from "./session.ts";
import { useViewStore } from "./view.ts";
import type { CenterView } from "./view.ts";

/** 画面を切り替える。画像は、あるサンプルのときだけ。 */
function look(at: CenterView) {
  const { samples, activeSampleId } = useSessionStore.getState();
  if (!samples.length) return;
  if (at === "images" && !(activeSampleId && useImagesStore.getState().status[activeSampleId]?.available)) return;
  useViewStore.getState().show(at);
}

const COMMANDS = {
  new: () => void newDocument(),
  open: () => void showOpen(),
  save: () => void save(),
  "save-as": () => void showSaveAs(),
  undo: () => void useHistoryStore.getState().undo(),
  redo: () => void useHistoryStore.getState().redo(),
  "export-csv": () => void exportEventsCsv(),
  "export-fcs": () => void exportEventsFcs(),
  "prev-sample": () => stepSample(-1),
  "next-sample": () => stepSample(1),
  "view-layout": () => look("layout"),
  "view-single": () => look("single"),
  "view-comp": () => look("comp"),
  "view-stats": () => look("stats"),
  "view-images": () => look("images"),
  reconnect: () => reconnect(),
} as const;

export type Command = keyof typeof COMMANDS;

export function runCommand(c: Command): void {
  if (useDocumentStore.getState().busy?.blocking) return;
  COMMANDS[c]();
}

/**
 * 押されたキー → 操作。該当しなければ null。
 *
 * ★保存と「開く」は、文字を入力している最中でも効かせる（⌘S を押して
 *   ブラウザの「ページを保存」が出るのを防ぐ）。戻す/進むは入力欄に譲る。
 */
export function commandForKey(e: KeyLike): Command | null {
  const undo = shortcutAction(e);
  if (undo) return undo;
  if (e.defaultPrevented || e.isComposing) return null;
  if (e.altKey) {
    // ⌥↑ / ⌥↓。文字を入力しているときは、語の移動に譲る
    if (e.metaKey || e.ctrlKey || e.shiftKey || isTypingTarget(e.target)) return null;
    return e.key === "ArrowUp" ? "prev-sample" : e.key === "ArrowDown" ? "next-sample" : null;
  }
  if (!(e.metaKey || e.ctrlKey) || typeof e.key !== "string") return null;
  const k = e.key.toLowerCase();
  if (k === "s") return e.shiftKey ? "save-as" : "save";
  if (k === "o" && !e.shiftKey) return "open";
  return null;
}

/** キーボードと Mac のメニューバーをつなぐ。戻り値で外す。 */
export function installCommands(): () => void {
  const onKey = (e: KeyboardEvent) => {
    const c = commandForKey(e);
    if (!c) return;
    e.preventDefault();
    // ダイアログを出している間は、後ろの画面を動かさない
    if (document.querySelector(".modal-back")) return;
    runCommand(c);
  };
  window.addEventListener("keydown", onKey);
  const off = host?.onCommand((c) => {
    if (!(c in COMMANDS)) return;
    if ((c === "undo" || c === "redo") && isTypingTarget(document.activeElement)) {
      document.execCommand(c);              // 入力欄の中では、文字の取り消し
      return;
    }
    if (document.querySelector(".modal-back")) return;
    runCommand(c as Command);
  });
  const offAsk = host?.onAsk((what) => (what === "save" ? saveBeforeClosing() : sendAll()));
  return () => {
    window.removeEventListener("keydown", onKey);
    off?.();
    offAsk?.();
  };
}
