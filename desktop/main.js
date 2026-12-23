/**
 * CytoCanvas の Mac アプリの殻。
 *
 * 画面も計算も、中で動く処理部分（server.js が起動する Python）が受け持つ。ここは窓・
 * メニューバー・OS の「開く」「保存」・書類のダブルクリックを、画面側の窓口
 * （frontend/src/lib/host.ts）につなぐ。
 */
import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, screen, session, shell } from "electron";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { menuTemplate } from "./menu.js";
import { Server } from "./server.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 番号を決めておく。画面の好み（明暗・ペインの幅）は、番号ごとに覚えられるため。 */
const PORT = Number(process.env.FACS_PORT) || 8776;
const BACKGROUND = { dark: "#0b0e13", light: "#eef1f5" };
/** 画面が送り残しを片付けるのを待つ時間（ms）。 */
const FLUSH_MS = 3000;
/** いくつかをまとめて開いても、macOS は1つずつ知らせてくる。続けて来る分を待つ時間（ms）。 */
const TOGETHER_MS = 150;
/** 自動テスト（e2e/）では、窓を出さず、前にも出ない。 */
const HIDDEN = process.env.FACS_HIDDEN === "1";

app.setName("CytoCanvas");
// 処理部分の置き場所（backend/core/appdirs.py）の下。FACS_STATE_DIR は検証用で、使う人の記録に触れない
const OWN = process.env.FACS_STATE_DIR || path.join(app.getPath("appData"), "CytoCanvas");
app.setPath("userData", path.join(OWN, "window"));
app.setAppLogsPath(process.env.FACS_STATE_DIR ? path.join(OWN, "logs") : undefined);

// ---------------------------------------------------------------------------
// 覚えておくもの（窓の位置・明暗・書き出した場所）
// ---------------------------------------------------------------------------
const KEPT = path.join(app.getPath("userData"), "window.json");
let kept = {};
try {
  kept = JSON.parse(fs.readFileSync(KEPT, "utf8")) ?? {};
} catch { /* 初回。壊れていれば既定 */ }

function keep(patch) {
  kept = { ...kept, ...patch };
  try {
    fs.mkdirSync(path.dirname(KEPT), { recursive: true });
    fs.writeFileSync(KEPT, JSON.stringify(kept));
  } catch { /* 覚えられなくても、動作は変えない */ }
}

/** 前と同じ位置。外した画面の上なら、いまの画面の中央。 */
function bounds() {
  const b = kept.bounds;
  if (b && screen.getAllDisplays().some(({ workArea: w }) =>
    b.x < w.x + w.width - 80 && b.x + b.width > w.x + 80 && b.y >= w.y - 10 && b.y < w.y + w.height - 80)) return b;
  const { workAreaSize: s } = screen.getPrimaryDisplay();
  return { width: Math.min(1560, s.width), height: Math.min(980, s.height) };
}

// ---------------------------------------------------------------------------
// 窓
// ---------------------------------------------------------------------------
let win = null;
let server = null;
/** 画面が用意できるまで取っておく、開くもの。 */
let waiting = [];
let ready = false;
let gathering;
let doc = { name: "CytoCanvas", path: null, open: false, unsaved: false };
/** 閉じてよいと確かめた。 */
let leaving = false;

const origin = () => `http://127.0.0.1:${server.port}`;
const send = (channel, ...args) => win?.webContents.send(channel, ...args);

function openLater(paths) {
  waiting.push(...paths);
  clearTimeout(gathering);
  gathering = setTimeout(hand, TOGETHER_MS);
  if (win?.isMinimized()) win.restore();
  if (!HIDDEN) win?.focus();
}

/** 溜めておいたものを画面に渡す。 */
function hand() {
  if (!ready || !waiting.length) return;
  send("paths", waiting);
  waiting = [];
}

function createWindow() {
  const theme = kept.theme === "light" ? "light" : "dark";
  nativeTheme.themeSource = theme;
  win = new BrowserWindow({
    ...bounds(),
    minWidth: 860,
    minHeight: 560,
    show: false,
    title: "CytoCanvas",
    backgroundColor: BACKGROUND[theme],
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: path.join(HERE, "preload.cjs"), sandbox: true, spellcheck: false, backgroundThrottling: !HIDDEN,
    },
  });
  if (kept.maximized) win.maximize();
  win.once("ready-to-show", () => HIDDEN || win.show());
  void win.loadFile(path.join(HERE, "loading.html"), { query: { theme } });

  const remember = () => win && !win.isFullScreen() &&
    keep({ maximized: win.isMaximized(), ...(win.isMaximized() ? {} : { bounds: win.getBounds() }) });
  win.on("resized", remember);
  win.on("moved", remember);
  win.on("maximize", remember);
  win.on("unmaximize", remember);
  win.on("page-title-updated", (e) => e.preventDefault());      // 題名は "document" の知らせで付ける
  win.on("enter-full-screen", () => send("full", true));
  win.on("leave-full-screen", () => send("full", false));

  win.webContents.on("did-start-navigation", (e) => {
    if (e.isMainFrame && !e.isSameDocument) ready = false;
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(`${origin()}/`)) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("render-process-gone", (_e, why) => {
    if (why.reason !== "clean-exit" && !leaving) win.webContents.reload();
  });
  win.on("close", (e) => {
    if (leaving || !ready) return;
    e.preventDefault();
    void leave();
  });
  win.on("closed", () => {
    win = null;
  });
}

// ---------------------------------------------------------------------------
// 画面との受け渡し
// ---------------------------------------------------------------------------
const asked = new Map();
let seq = 0;

/** 画面に頼んで、終わるのを待つ（"save" = 保存する、"flush" = 送り残しを送る）。 */
function ask(what, ms = 0) {
  return new Promise((resolve) => {
    const id = ++seq;
    const done = (ok) => {
      clearTimeout(timer);
      asked.delete(id);
      resolve(ok);
    };
    const timer = ms ? setTimeout(done, ms, false) : undefined;
    asked.set(id, done);
    send("ask", id, what);
  });
}

/** 閉じる前に、保存するかを確かめる。 */
let checking = false;
async function leave() {
  if (checking) return;
  checking = true;
  try {
    if (doc.unsaved) {
      const { response } = await dialog.showMessageBox(win, {
        type: "question",
        message: `「${doc.name}」への変更を保存しますか？`,
        detail: "保存しなくても、次に起動したときに「前の作業に戻る」から続けられます。",
        buttons: ["保存", "キャンセル", "保存しない"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 1 || (response === 0 && !(await ask("save")))) return;
    }
    await ask("flush", FLUSH_MS);
    leaving = true;
    win?.close();
  } finally {
    checking = false;
  }
}

/** 自分の画面からの依頼だけを受ける。 */
const ours = (fn) => (e, ...args) =>
  server && e.senderFrame?.url.startsWith(`${origin()}/`) ? fn(...args) : undefined;
/** ".fcs" → "fcs"（OS のダイアログの書き方）。 */
const bare = (exts) => exts.map((x) => x.replace(/^\./, ""));

function connect() {
  ipcMain.handle("open", ours(async ({ at, extensions, folders, multiple }) => {
    const r = await dialog.showOpenDialog(win, {
      ...(at ? { defaultPath: at } : {}),
      properties: ["openFile", ...(folders ? ["openDirectory"] : []), ...(multiple ? ["multiSelections"] : [])],
      filters: [{ name: "CytoCanvas で開けるもの", extensions: bare(extensions) }],
    });
    return r.canceled ? [] : r.filePaths;
  }));
  ipcMain.handle("save", ours(async ({ defaultPath, extensions }) => {
    const r = await dialog.showSaveDialog(win, {
      defaultPath,
      filters: [{ name: "ワークシート", extensions: bare(extensions) }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    return r.canceled ? null : r.filePath;
  }));
  ipcMain.on("ready", ours(() => {
    ready = true;
    send("full", win.isFullScreen());
    hand();
  }));
  ipcMain.on("answer", ours((id, ok) => asked.get(id)?.(ok === true)));
  ipcMain.on("document", ours((d) => {
    if (d.path && d.path !== doc.path) app.addRecentDocument(d.path);
    doc = d;
    win?.setTitle(d.name);
    win?.setRepresentedFilename(d.path ?? "");
    win?.setDocumentEdited(d.unsaved);
    for (const item of Menu.getApplicationMenu()?.items.flatMap((m) => m.submenu?.items ?? []) ?? []) {
      if (item.id?.startsWith("doc:")) item.enabled = d.open;
    }
  }));
  ipcMain.on("theme", ours((theme) => {
    if (!(theme in BACKGROUND)) return;
    nativeTheme.themeSource = theme;
    win?.setBackgroundColor(BACKGROUND[theme]);
    if (kept.theme !== theme) keep({ theme });
  }));
  // 信号の3つのボタンを、見出しの行の中央に置く
  ipcMain.on("header", ours((height) => {
    if (Number.isFinite(height)) win?.setWindowButtonPosition({ x: 16, y: Math.max(8, Math.round((height - 14) / 2)) });
  }));

  const own = session.defaultSession;
  own.setPermissionRequestHandler((_wc, what, allow) => allow(what === "clipboard-sanitized-write"));
  own.on("will-download", (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(kept.exports ?? app.getPath("downloads"), item.getFilename()) });
    item.once("done", (_ev, state) => {
      const file = state === "completed" ? item.getSavePath() : null;
      if (file) keep({ exports: path.dirname(file) });
      send("exported", item.getURL(), file && path.basename(file), state === "interrupted");
    });
  });
}

// ---------------------------------------------------------------------------
// 処理部分
// ---------------------------------------------------------------------------
/** この起動だけの合言葉（backend/api/guard.py）。同じ Mac のほかのプログラムからは使えない。 */
const TOKEN = randomBytes(24).toString("hex");

function serverOptions() {
  const packed = app.isPackaged;
  const root = packed ? process.resourcesPath : path.join(HERE, "..");
  return {
    port: PORT,
    command: packed ? path.join(root, "server", "cytocanvas-server") : process.env.FACS_PYTHON || "python3",
    args: packed ? [] : [path.join(root, "backend", "serve.py")],
    env: {
      ...process.env,
      FACS_TOKEN: TOKEN,
      FACS_WEB_DIST: process.env.FACS_WEB_DIST || path.join(root, ...(packed ? ["web"] : ["frontend", "dist"])),
      PYTHONUTF8: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    logs: app.getPath("logs"),
    header: `CytoCanvas ${app.getVersion()} (${process.arch}) macOS ${process.getSystemVersion()}`,
    // 立て直した。画面は自分で続きをつなぐ（番号が変わったときだけ開き直す）
    onBack: (moved) => (moved ? void win?.loadURL(`${origin()}/`) : send("command", "reconnect")),
    onGone: (why) => void giveUp(why),
  };
}

async function giveUp(why) {
  const { response } = await dialog.showMessageBox({
    type: "error",
    message: "CytoCanvas の処理部分が動きません",
    detail: `作業の内容は、自動保存に残っています。\n\n${why}`,
    buttons: ["起動し直す", "終了", "記録を見る"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 2) void shell.openPath(app.getPath("logs"));
  if (response === 0) app.relaunch();
  leaving = true;
  app.quit();
}

if (HIDDEN) app.setActivationPolicy("prohibited");
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // 書類のダブルクリック・Dock へのドロップ。窓より先に届くことがある
  app.on("open-file", (e, file) => {
    e.preventDefault();
    openLater([file]);
  });
  app.on("second-instance", () => openLater([]));
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", (e) => {
    if (!server?.running) return;
    e.preventDefault();
    void server.stop().finally(() => app.quit());
  });

  void app.whenReady().then(async () => {
    app.setAboutPanelOptions({
      applicationName: "CytoCanvas",
      applicationVersion: app.getVersion(),
      version: "",
      copyright: "© 2026 Yoshihiko Kobayashi — MIT License",
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({
      send: (c) => send("command", c),
      logs: () => void shell.openPath(app.getPath("logs")),
      licenses: () => void shell.openPath(path.join(process.resourcesPath, "licenses")),
      packed: app.isPackaged,
    })));
    server = new Server(serverOptions());
    connect();
    createWindow();
    try {
      await server.start();
    } catch (e) {
      await giveUp(String(e?.message ?? e));
      return;
    }
    session.defaultSession.webRequest.onBeforeSendHeaders(
      { urls: [`http://127.0.0.1/*`] },
      ({ url, requestHeaders }, next) =>
        next({ requestHeaders: url.startsWith(`${origin()}/`) ? { ...requestHeaders, "X-Token": TOKEN } : requestHeaders }),
    );
    void win?.loadURL(`${origin()}/`);
  });
}
