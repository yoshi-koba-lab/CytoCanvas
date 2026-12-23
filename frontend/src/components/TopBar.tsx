/** 見出し。ファイル・画面の切り替え・戻す/進む・補正の状態。 */
import { useEffect, useRef } from "react";
import { host } from "../lib/host.ts";
import { runCommand } from "../store/commands.ts";
import { RAW, chosenKey, isCompensated, useCompStore } from "../store/comp.ts";
import { redoEntry, undoEntry, useHistoryStore } from "../store/history.ts";
import { useImagesStore } from "../store/images.ts";
import { compensationOf, useSessionStore } from "../store/session.ts";
import { UI_SIZE, usePrefs } from "../store/prefs.ts";
import type { UISize } from "../store/prefs.ts";
import { useThemeStore } from "../store/theme.ts";
import { useViewStore } from "../store/view.ts";
import type { CenterView } from "../store/view.ts";
import FileMenu from "./FileMenu.tsx";
import Icon from "./Icon.tsx";
import type { IconName } from "./Icon.tsx";
import Menu from "./Menu.tsx";

const VIEWS: { id: CenterView; label: string; icon: IconName }[] = [
  { id: "layout", label: "ワークシート", icon: "worksheet" },
  { id: "single", label: "単一プロット", icon: "plot" },
  { id: "comp", label: "補正", icon: "comp" },
  { id: "stats", label: "統計", icon: "stats" },
  // 画像のあるサンプル（S8 / A8 の CellView）のときだけ出す
  { id: "images", label: "画像", icon: "cells" },
];

/**
 * 製品のマーク（favicon と同じ絵の小型版）。
 * ★色は CSS（styles/shell.css）側でトークンから当てる。ここに fill を
 *   書くと、明暗テーマを切り替えたときにマークだけ取り残される。
 */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect className="bm-tile" x="0.6" y="0.6" width="14.8" height="14.8" rx="4.4" />
      <circle className="bm-cell" cx="8" cy="7.5" r="4.3" />
      <circle className="bm-dot bm-a" cx="8" cy="3.7" r="1.8" />
      <circle className="bm-dot bm-p" cx="11.3" cy="9.7" r="1.8" />
      <circle className="bm-dot bm-c" cx="4.7" cy="9.7" r="1.8" />
    </svg>
  );
}

function ViewSwitch() {
  const center = useViewStore((s) => s.center);
  const show = useViewStore((s) => s.show);
  const hasImages = useSessionStore((s) => s.activeSampleId);
  const available = useImagesStore((s) =>
    hasImages ? s.status[hasImages]?.available === true : false,
  );
  return (
    /* ★ボタンに `tab` クラスは付けない（右パネルのタブと見分けるため） */
    <div className="viewswitch tabs">
      {VIEWS.filter((v) => v.id !== "images" || available).map((v) => (
        <button
          key={v.id}
          type="button"
          className={center === v.id ? "on" : ""}
          aria-pressed={center === v.id}
          onClick={() => show(v.id)}
        >
          <Icon name={v.icon} size={14} />
          {v.label}
        </button>
      ))}
    </div>
  );
}

function History() {
  const busy = useHistoryStore((s) => s.busy);
  const undo = useHistoryStore(undoEntry);
  const redo = useHistoryStore(redoEntry);
  return (
    <div className="histctl">
      <button
        type="button"
        className="icon ghost"
        aria-label="戻す"
        disabled={!undo || busy}
        title={undo ? `戻す: ${undo.label}` : "戻す"}
        onClick={() => runCommand("undo")}
      >
        <Icon name="undo" />
      </button>
      <button
        type="button"
        className="icon ghost"
        aria-label="進む"
        disabled={!redo || busy}
        title={redo ? `進む: ${redo.label}` : "進む"}
        onClick={() => runCommand("redo")}
      >
        <Icon name="redo" />
      </button>
    </div>
  );
}

/**
 * 選んでいるサンプルの補正の状態。押すと補正の画面を開く。
 * ★見落とすと解析結果が間違うので、注意が要るときだけ色を付ける。
 */
function CompBadge() {
  const sample = useSessionStore(
    (s) => s.samples.find((x) => x.sample_id === s.activeSampleId) ?? null,
  );
  const applied = useCompStore((s) => isCompensated(s, sample?.sample_id));
  // 行列は決めてあるのに、列の名前が違ってこのサンプルには掛からない
  const missed = useCompStore((s) => !applied && (chosenKey(s, sample?.sample_id) ?? RAW) !== RAW);
  const show = useViewStore((s) => s.show);
  const data = compensationOf(sample);
  if (!sample) return null;
  const [text, tone] =
    applied && data?.state === "compensated"
      ? ["二重補正の疑い", "err"]
      : applied
        ? ["補正あり", "ok"]
        : missed
          ? ["補正が掛からない列", "warn"]
          : data?.state === "raw"
            ? ["未補正", "warn"]
            : data?.state === "compensated"
              ? ["補正済みのデータ", ""]
              : ["補正なし", ""];
  return (
    <button
      type="button"
      className={`badge ${tone} compbadge`}
      title={data?.evidence}
      onClick={() => show("comp")}
    >
      {text}
    </button>
  );
}

const SIZE_LABEL: Record<UISize, string> = { small: "小", normal: "標準", large: "大" };

/** 文字と部品の大きさ。 */
function SizeMenu() {
  const size = usePrefs((s) => s.uiSize);
  const set = usePrefs((s) => s.set);
  return (
    <Menu
      className="icon ghost sizebtn"
      ariaLabel="文字の大きさ"
      title="文字の大きさ"
      align="right"
      items={() => [
        { heading: "文字の大きさ" },
        ...(Object.keys(UI_SIZE) as UISize[]).map((k) => ({
          label: SIZE_LABEL[k],
          icon: k === size ? ("check" as const) : undefined,
          run: () => set({ uiSize: k }),
        })),
      ]}
    >
      <span aria-hidden="true">A<small>A</small></span>
    </Menu>
  );
}

/** Mac アプリでは、窓の見出しを兼ねる（styles/shell.css の .in-app）。 */
function useWindowHeader() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!host || !el) return;
    const h = host;
    const seen = new ResizeObserver(() => h.setHeader(el.offsetHeight));
    seen.observe(el);
    const off = h.onFullScreen((on) => document.documentElement.classList.toggle("full", on));
    return () => {
      seen.disconnect();
      off();
    };
  }, []);
  return ref;
}

export default function TopBar() {
  const header = useWindowHeader();
  const hasSamples = useSessionStore((s) => s.samples.length > 0);
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggle);
  const other = theme === "dark" ? "明るい配色にする" : "暗い配色にする";
  return (
    <header className="topbar" ref={header}>
      <div className="brand">
        <BrandMark />
        <span className="brand-name">CytoCanvas</span>
      </div>
      <FileMenu />
      {hasSamples && <ViewSwitch />}
      {hasSamples && <History />}
      <div className="topbar-status">
        <CompBadge />
        <SizeMenu />
        <button
          type="button"
          className="icon ghost"
          aria-label={other}
          title={other}
          onClick={toggleTheme}
        >
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
      </div>
    </header>
  );
}
