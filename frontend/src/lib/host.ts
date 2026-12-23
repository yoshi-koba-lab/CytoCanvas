/**
 * Mac アプリ（desktop/ の殻）との窓口。ブラウザで開いているときは null。
 *
 * ★ブラウザはファイルの実際の場所を教えない。フォルダごと開く・ドロップで開く・
 *   「書類」のアイコンから開くは、アプリのときだけ使える。
 */
export interface HostBridge {
  /** OS の「開く」。`at` のフォルダから始める。選んだものの絶対パス（取り消しは空）。 */
  openPaths(opts: { at: string | null; extensions: string[]; folders: boolean; multiple: boolean }): Promise<string[]>;
  /** OS の「保存」。取り消しは null。 */
  savePath(opts: { defaultPath: string; extensions: string[] }): Promise<string | null>;
  /** ドロップされたファイルの絶対パス。 */
  pathForFile(file: File): string;
  /** 書類のダブルクリック・Dock へのドロップ。 */
  onOpen(cb: (paths: string[]) => void): () => void;
  /** メニューバーの項目。 */
  onCommand(cb: (command: string) => void): () => void;
  /** 窓を閉じる前の頼みごと（保存する / 送り残しを送る）。できたら true。 */
  onAsk(cb: (what: "save" | "flush") => Promise<boolean>): () => void;
  onFullScreen(cb: (on: boolean) => void): () => void;
  /** 書き出し（lib/saveFile.ts）の結果。取り消しは名前が null。 */
  onExported(cb: (url: string, name: string | null, failed: boolean) => void): () => void;
  /** 窓の題名と「変更あり」の印、選べるメニュー。 */
  setDocument(doc: { name: string; path: string | null; open: boolean; unsaved: boolean }): void;
  setTheme(theme: "dark" | "light"): void;
  /** 見出しの行の高さ（窓の3つのボタンを、この行の中央に置く）。 */
  setHeader(height: number): void;
}

export const host: HostBridge | null =
  (globalThis as unknown as { cytocanvas?: HostBridge }).cytocanvas ?? null;

/** 開けるファイルの種類（小文字）。 */
export const FCS_EXTS = [".fcs", ".lmd"];
export const WORKSHEET_EXTS = [".facsws", ".json"];
export const EXPERIMENT_EXTS = [".experiment"];
export const OPEN_EXTS = [...FCS_EXTS, ...WORKSHEET_EXTS, ...EXPERIMENT_EXTS];
