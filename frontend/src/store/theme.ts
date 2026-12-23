/**
 * 画面テーマ（UI の明暗）。
 *
 * ★プロットの **描画背景**（display ストアの background）とは**別物**。
 *   論文fig用に白背景で描きながら、UI は暗いまま、という使い方をする。
 * ★localStorage に覚える。起動のたびに選び直させない。
 * ★index.html 側で先に適用しておくので、ここでは同期するだけ（ちらつき防止）。
 */
import { create } from "zustand";
import { host } from "../lib/host.ts";

export type Theme = "dark" | "light";
const KEY = "cytocanvas.theme";

function apply(t: Theme) {
  document.documentElement.setAttribute("data-theme", t);
  host?.setTheme(t);
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* プライベートウィンドウ等。覚えられなくても動作は変えない。 */
  }
}

export function initialTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "dark" || v === "light") return v;
  } catch {
    /* 読めなければ既定へ */
  }
  return "dark";
}

interface ThemeState {
  theme: Theme;
  setTheme: (t: Theme) => void;
  toggle: () => void;
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: initialTheme(),
  setTheme: (t) => {
    apply(t);
    set({ theme: t });
  },
  toggle: () => get().setTheme(get().theme === "dark" ? "light" : "dark"),
}));
