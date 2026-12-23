/**
 * 画面に渡す窓口（中身の約束は frontend/src/lib/host.ts）。
 * ★渡すのはここにある関数だけ。画面から Node や任意のファイルには触れない。
 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const on = (channel, run) => {
  const listener = (_event, ...args) => run(...args);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld("cytocanvas", {
  openPaths: (options) => ipcRenderer.invoke("open", options),
  savePath: (options) => ipcRenderer.invoke("save", options),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onOpen: (run) => {
    const off = on("paths", run);
    ipcRenderer.send("ready");
    return off;
  },
  onCommand: (run) => on("command", run),
  onAsk: (run) => on("ask", async (id, what) => {
    const ok = await Promise.resolve(run(what)).catch(() => false);
    ipcRenderer.send("answer", id, ok);
  }),
  onFullScreen: (run) => on("full", run),
  onExported: (run) => on("exported", run),
  setDocument: (doc) => ipcRenderer.send("document", doc),
  setTheme: (theme) => ipcRenderer.send("theme", theme),
  setHeader: (height) => ipcRenderer.send("header", height),
});
