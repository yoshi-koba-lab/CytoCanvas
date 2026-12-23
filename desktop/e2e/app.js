/** 画面の自動テストの道具: アプリを（窓を出さずに）起動する・小さな FCS を作る。 */
import electron from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright-core";

const DESKTOP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/** 組み立てたアプリを試すときは、その実行ファイル。無ければ、このフォルダの殻を直接動かす。 */
const PACKED = process.env.CYTOCANVAS_APP;
/** GitHub の機械は手元の何倍も遅いので、その分だけ長く待つ。 */
const PATIENCE = process.env.CI ? 5 : 1;
/** 最初の画面が出るまで。入れた直後の1回目は、macOS の検査で長くかかる（server.js の START_MS）。 */
const START_MS = 60_000;

export const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cytocanvas-e2e-"));

/** `ok` に合うまで聞き直して、最後の答えを返す（時間が過ぎたら、合わないままの答え）。 */
export async function until(ask, ok) {
  const end = Date.now() + 8000 * PATIENCE;
  for (;;) {
    const got = await ask();
    if (ok(got) || Date.now() > end) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * 起動して、最初の画面が出るまで待つ。`answers` は、OS のダイアログへの答え
 * （save・export: 保存先。無ければ取り消し、message: 押すボタンの番号）。後から `answer()` で変えられる。
 */
export async function launch({ state, port, answers = {} }) {
  const began = Date.now();
  const app = await _electron.launch({
    executablePath: PACKED ?? electron,
    args: PACKED ? [] : [DESKTOP],
    env: { ...process.env, FACS_HIDDEN: "1", FACS_STATE_DIR: state, FACS_PORT: String(port) },
  });
  await app.evaluate(({ dialog, session }) => {
    const given = (globalThis.answers = { asked: [] });
    dialog.showSaveDialog = async (_win, options) => {
      given.asked.push(["save", options.defaultPath]);
      return given.save ? { canceled: false, filePath: given.save } : { canceled: true };
    };
    dialog.showOpenDialog = async (_win, options) => {
      given.asked.push(["open", options.defaultPath]);
      return { canceled: !given.open, filePaths: given.open ?? [] };
    };
    dialog.showMessageBox = async (win, options) => {
      given.asked.push(["message", (options ?? win).message]);
      return { response: given.message ?? 0 };
    };
    session.defaultSession.on("will-download", (_e, item) => {
      given.asked.push(["export", item.getFilename()]);
      if (given.export) item.setSavePath(given.export);
      else item.cancel();
    });
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000 * PATIENCE);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  // CSP（api/main.py）が止めたもの。画面が使うものまで止めていないかを、どのテストでも見張る。
  page.on("console", (m) => /Content Security Policy/.test(m.text()) && errors.push(m.text()));
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/, { timeout: START_MS });
  await page.waitForSelector(".start:not([aria-busy]), .main");
  console.log(`起動 ${((Date.now() - began) / 1000).toFixed(1)} 秒`);
  const it = {
    app,
    page,
    errors,
    answer: (patch) => app.evaluate((_e, p) => Object.assign(globalThis.answers, p), patch),
    asked: () => app.evaluate(() => globalThis.answers.asked.splice(0)),
    /** Finder から開いたときと同じ知らせ。 */
    openFiles: (files) => app.evaluate(({ app: a }, list) => {
      for (const f of list) a.emit("open-file", { preventDefault() {} }, f);
    }, files),
    /** メニューバーの項目を押す。 */
    menu: (label) => app.evaluate(({ Menu }, want) => {
      const item = Menu.getApplicationMenu().items.flatMap((m) => m.submenu.items).find((i) => i.label === want);
      if (!item?.enabled) throw new Error(`選べない項目: ${want}`);
      item.click();
    }, label),
    /** 窓を閉じる。アプリが終わるまで待つ。 */
    close: async () => {
      const gone = new Promise((r) => app.once("close", r));
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
      await gone;
    },
  };
  await it.answer(answers);
  return it;
}

/** 失敗したときの画面を残す（E2E_SHOTS のフォルダ）。 */
export async function shoot(it, t) {
  const dir = process.env.E2E_SHOTS;
  if (t.passed || !dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await it?.page.screenshot({ path: path.join(dir, `${t.name.slice(0, 40)}.png`), scale: "css" }).catch(() => undefined);
}

/** 決まった数の細胞が、はっきり2つに分かれる FCS（FITC の陽性が `positive` 個）。 */
export function writeFcs(file, { n = 4000, positive = 1000, shift = 0 } = {}) {
  let s = 7 + n + positive;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
  const names = ["FSC-A", "SSC-A", "FITC-A", "PE-A", "Time"];
  const values = new Float32Array(n * names.length);
  for (let i = 0; i < n; i++) {
    values.set([
      90_000 + 9_000 * gauss(),
      60_000 + 7_000 * gauss(),
      i < positive ? 10 ** (4.3 + shift + 0.08 * gauss()) : 150 * gauss(),
      10 ** (3 + 0.1 * gauss()),
      (i * 7919) % n,
    ], i * names.length);
  }
  const data = Buffer.from(values.buffer);
  const text = (from, to) => {
    const kv = {
      $BEGINDATA: from, $ENDDATA: to, $BEGINANALYSIS: 0, $ENDANALYSIS: 0, $BEGINSTEXT: 0, $ENDSTEXT: 0,
      $BYTEORD: "1,2,3,4", $DATATYPE: "F", $MODE: "L", $NEXTDATA: 0, $PAR: names.length, $TOT: n, $CYT: "TEST",
      ...Object.fromEntries(names.flatMap((name, i) => [
        [`$P${i + 1}N`, name], [`$P${i + 1}B`, 32], [`$P${i + 1}E`, "0,0"], [`$P${i + 1}R`, 262144]])),
    };
    return `|${Object.entries(kv).map(([k, v]) => `${k}|${v}`).join("|")}|`;
  };
  const eight = (v) => String(v).padStart(8, "0");
  const from = 256 + text(eight(0), eight(0)).length;
  const to = from + data.length - 1;
  const field = (v) => String(v).padStart(8, " ");
  const head = `FCS3.1    ${field(256)}${field(from - 1)}${field(from)}${field(to)}${field(0)}${field(0)}`.padEnd(256, " ");
  fs.writeFileSync(file, Buffer.concat([Buffer.from(head + text(eight(from), eight(to)), "latin1"), data]));
  return file;
}
