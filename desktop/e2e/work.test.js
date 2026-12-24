/**
 * アプリを実際に動かして、ひととおりの作業を通す: 開く → 囲む → 取り消す → 保存する →
 * 閉じる → 開き直す → 図に書き出す。数は、作った FCS の中の個数と一致すること。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { launch, shoot, temp, until, writeFcs } from "./app.js";

const dir = temp();
const state = path.join(dir, "state");
const sheet = path.join(dir, "きろく.facsws");
const port = Number(process.env.E2E_PORT) || 8811;
let it;

before(async () => {
  it = await launch({ state, port });
});
afterEach(async (t) => {
  await shoot(it, t);
  assert.deepEqual(it.errors.splice(0), []);
});
after(async () => {
  await it?.app.close().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 図の中の位置（左上が 0,0・右下が 1,1）を、画面の位置に。 */
async function at(x, y, tile = 0) {
  const box = await it.page.locator(".tile .plot-area").nth(tile).boundingBox();
  return [box.x + box.width * x, box.y + box.height * y];
}

async function drag(from, to, tile = 0) {
  const { mouse } = it.page;
  await mouse.move(...(await at(...from, tile)));
  await mouse.down();
  await mouse.move(...(await at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, tile)), { steps: 4 });
  await mouse.move(...(await at(...to, tile)), { steps: 4 });
  await mouse.up();
}

async function axis(which, channel) {
  await it.page.locator(`.tile .axis.${which} .axis-name`).first().click();
  await it.page.locator(".menu .menu-item", { hasText: channel }).first().click();
  await it.page.locator(`.tile .axis.${which} .axis-name`, { hasText: channel }).waitFor();
}

/** 左のサンプルを選ぶ。 */
const sample = (name) => it.page.locator(".sl-row", { hasText: name }).click();
const label = (text) => it.page.locator(".gate-label", { hasText: text });
/** ゲートの木（名前と数）。数は後から入る。 */
async function tree(rows) {
  const counted = (list) => list.length >= rows && list.every((row) => /\d/.test(row.split("\n").slice(1).join()));
  return until(() => it.page.locator(".gt-row").allInnerTexts(), counted);
}

/** OS のダイアログ（open・save・export・message）が出るまで待って、最初に勧めてきた場所や、文を返す。 */
async function offered(kind) {
  const asked = await until(async () => (await it.asked()).find(([what]) => what === kind), Boolean);
  if (!asked) throw new Error(`尋ねてこない: ${kind}`);
  return asked[1];
}

test("いくつかの FCS をまとめて開く", async () => {
  const files = [["tube A.fcs", 1000], ["tube B.fcs", 2500]].map(([name, positive]) =>
    writeFcs(path.join(dir, name), { positive }));
  await it.openFiles(files);
  await it.page.locator(".sl-row").nth(1).waitFor();
  assert.deepEqual((await it.page.locator(".sl-row").allInnerTexts()).map((s) => s.split("\n")[0]), ["tube A.fcs", "tube B.fcs"]);
  await it.menu("開く…");
  assert.equal(await offered("open"), dir);            // 次は、いま開いたフォルダから
});

test("長方形で囲むと、中の細胞の数が出る", async () => {
  await axis("x", "FITC-A");
  await it.page.getByRole("button", { name: "長方形" }).click();
  await drag([0.6, 0.03], [0.97, 0.97]);
  await label("25.0").waitFor();                       // 4,000 個のうち 1,000 個
  await sample("tube B.fcs");
  await label("62.5").waitFor();                       // 同じゲートで 2,500 個
  await it.page.getByRole("tab", { name: "ゲート" }).click();
  assert.match((await tree(2)).join(), /2,500/);
});

test("メニューバーから、取り消してやり直す", async () => {
  await it.menu("取り消す");
  await label("P1").waitFor({ state: "detached" });
  await it.menu("やり直す");
  await label("62.5").waitFor();
});

test("名前を付けて保存する", async () => {
  await it.answer({ save: sheet });
  await it.menu("別名で保存…");
  await it.page.locator(".sv-native").click();
  await it.page.locator(".sv-native", { hasText: "きろく.facsws" }).waitFor();
  await it.page.getByRole("button", { name: "保存", exact: true }).click();
  await it.page.locator(".fm-name", { hasText: "きろく" }).waitFor();
  assert.ok(fs.statSync(sheet).size > 100_000);        // FCS の中身ごと
  await it.page.locator(".fm-dirty").waitFor({ state: "detached" });
  const want = ["きろく", sheet, false];
  const shown = () => it.app.evaluate(({ BrowserWindow }) => {
    const [w] = BrowserWindow.getAllWindows();
    return [w.getTitle(), w.getRepresentedFilename(), w.isDocumentEdited()];
  });
  assert.deepEqual(await until(shown, (got) => isDeepStrictEqual(got, want)), want);
});

test("処理部分が落ちても、作業は続けられる", async () => {
  const before = await tree(2);
  const health = () => it.page.evaluate(() => fetch("/api/health").then((r) => r.json()).catch(() => null));
  const first = await health();
  await it.app.evaluate(() => {
    const { execFileSync } = process.getBuiltinModule("node:child_process");
    const kids = execFileSync("pgrep", ["-lfP", String(process.pid)]).toString().split("\n");
    process.kill(parseInt(kids.find((k) => /serve\.py|cytocanvas-server/.test(k)), 10), "SIGKILL");
  });
  const now = await until(health, (h) => h?.n_samples === 2 && h.boot_id !== first.boot_id);
  assert.notEqual(now.boot_id, first.boot_id);
  assert.deepEqual([now.n_samples, now.n_gates], [2, 1]);
  await it.page.locator(".busypill").waitFor({ state: "detached" });
  await sample("tube A.fcs");
  await label("25.0").waitFor();
  await sample("tube B.fcs");
  await label("62.5").waitFor();
  assert.deepEqual(await tree(2), before);
});

test("閉じるときに保存を確かめ、キャンセルなら閉じない", async () => {
  const box = await label("P1").boundingBox();
  await it.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: "right" });
  const name = it.page.getByRole("textbox", { name: "ゲートの名前" });
  await name.fill("陽性");
  await name.press("Enter");
  await it.page.keyboard.press("Escape");
  await it.page.locator(".fm-dirty").waitFor();
  await it.answer({ message: 1 });                     // キャンセル
  await it.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await offered("message"), "「きろく」への変更を保存しますか？");
  await it.page.waitForTimeout(300);
  assert.equal(await label("陽性").count(), 1);
  await it.answer({ message: 0 });                     // 保存
  await it.close();
});

test("保存したものをダブルクリックで開くと、元の FCS が無くても続けられる", async () => {
  fs.rmSync(path.join(dir, "tube A.fcs"));
  fs.rmSync(path.join(dir, "tube B.fcs"));
  it = await launch({ state, port });
  await it.openFiles([sheet]);
  await label("陽性").waitFor();
  await sample("tube A.fcs");
  await label("25.0").waitFor();
  assert.equal(await it.page.locator(".fm-dirty").count(), 0);
});

test("ワークシートを PDF に書き出す。保存先を選ばなければ、書き出したとは言わない", async () => {
  const pdf = path.join(dir, "fig.pdf");
  const done = it.page.locator(".msgbar", { hasText: "書き出しました" });
  const save = async () => {
    await it.page.locator(".toolbar .export-btn").first().click();
    await it.page.locator(".export-pop button", { hasText: "PDF" }).first().click();
  };
  await save();
  assert.equal(await offered("export"), "tube_A_gating.pdf");
  await it.page.waitForTimeout(300);
  assert.equal(await done.count(), 0);

  await it.answer({ export: pdf });
  await save();
  await offered("export");
  await done.waitFor();
  assert.match(await done.innerText(), /fig\.pdf/);
  assert.equal(fs.readFileSync(pdf).subarray(0, 5).toString(), "%PDF-");
});

/** 密度プロットの描き方の、いまの名前。 */
const style = () => it.page.locator(".toolbar .style-btn").first().textContent();

test("密度プロットの描き方を替えても、割合は同じ。図にも書き出せる", async () => {
  await sample("tube B");
  await label("62.5").waitFor();
  const tiles = await it.page.locator(".tile .plot").count();
  const done = it.page.locator(".msgbar", { hasText: "書き出しました" });
  for (const name of ["等高線", "粒", "模型"]) {
    await it.page.locator(".toolbar .style-btn").first().click();
    const item = it.page.getByRole("menuitem", { name, exact: true });
    if (await item.isDisabled()) {                     // 立体を描けない機械（WebGL2 が無い）
      await it.page.keyboard.press("Escape");
      assert.equal(await style(), "スタンダード");
      continue;
    }
    await item.click();
    const drawn = () => it.page.locator(".plot-relief").evaluateAll((all) => all.map((c) => {
      const { data } = c.getContext("2d").getImageData(0, 0, c.width, c.height);
      const colors = new Set();
      for (let i = 0; i < data.length; i += 4) if (data[i + 3]) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      return colors.size > 50;                         // 白紙でない
    }));
    assert.deepEqual(await until(drawn, (got) => got.length === tiles && got.every(Boolean)), Array(tiles).fill(true));
    assert.equal(await style(), name);
    await label("62.5").waitFor();
    await sample("tube A");
    await label("25.0").waitFor();
    await sample("tube B");
    await label("62.5").waitFor();

    const pdf = path.join(dir, `${name}.pdf`);
    await it.answer({ export: pdf });
    await it.page.locator(".toolbar .export-btn").first().click();
    await it.page.locator(".export-pop button", { hasText: "PDF" }).first().click();
    await offered("export");
    await done.filter({ hasText: `${name}.pdf` }).waitFor();
    const size = await until(() => fs.statSync(pdf).size, (n) => n > 50_000);
    assert.ok(size > 50_000, `${name}: ${size}`);      // 絵が入っている
  }
});

test("単一プロットの山は、引いて回せる。何も無いところの2度押しで、もとの向きに戻る", async () => {
  if ((await style()) === "スタンダード") return;        // 立体を描けない機械
  const tab = (name) => it.page.locator(".topbar").getByText(name, { exact: true }).click();
  await tab("単一プロット");
  const board = it.page.locator(".relief-single.up");
  await board.waitFor();
  /** 動き終わったときの向き（軸の名前の場所と傾き）。 */
  const pose = async () => {
    let last = null;
    return until(async () => {
      const [now, before] = [await it.page.locator(".orbit-name").first().getAttribute("transform"), last];
      last = now;
      return now === before && now;
    }, Boolean);
  };
  const { mouse } = it.page;
  const { x, y, height } = await board.boundingBox();
  const corner = [x + 16, y + height - 16];
  const first = await pose();
  await mouse.move(...corner);
  await mouse.down();
  await mouse.move(corner[0] + 160, corner[1] - 40, { steps: 6 });
  await mouse.up();
  const turned = await pose();
  assert.notEqual(turned, first);
  await mouse.dblclick(...corner);
  assert.equal(await until(pose, (now) => now === first), first);

  // 戻っている途中で掴んだら、そこで止まる（離すまで、戻る動きに持っていかれない）
  await mouse.move(...corner);
  await mouse.down();
  await mouse.move(corner[0] + 160, corner[1] - 40, { steps: 6 });
  await mouse.up();
  await mouse.dblclick(...corner);
  await mouse.down();
  await mouse.move(corner[0] + 60, corner[1], { steps: 3 });
  assert.notEqual(await pose(), first);
  await mouse.up();
  await tab("ワークシート");
});

test("イベントを FCS で書き出す名前は、元のファイルと重ならない", async () => {
  await it.answer({ export: null });
  await sample("tube A");
  await it.menu("イベントを FCS で書き出す…");
  assert.equal(await offered("export"), "tube_A_events.fcs");
});

test("画面に命令が紛れ込んでも、動かない", async () => {
  const ran = await it.page.evaluate(() => new Promise((done) => {
    const box = document.createElement("div");
    box.innerHTML = '<img src="nothing" onerror="window.ran = 1">';
    box.firstChild.addEventListener("error", () => {
      box.remove();
      done("ran" in window);
    });
    document.body.append(box);
  }));
  assert.equal(ran, false);
  assert.equal((await until(() => it.errors.splice(0), (list) => list.length)).length, 1);
});

test("保存しないで閉じても、次に続きから始められる", async () => {
  await it.page.getByRole("button", { name: "多角形" }).click();
  for (const p of [[0.1, 0.1], [0.3, 0.1], [0.3, 0.9], [0.1, 0.9]]) await it.page.mouse.click(...(await at(...p)));
  await it.page.keyboard.press("Enter");
  await it.page.locator(".fm-dirty").waitFor();
  const before = await tree(3);
  const look = await style();
  assert.match(before[2], /^P1\n/);
  await it.answer({ message: 2 });                     // 保存しない
  await it.close();
  it = await launch({ state, port });
  await it.page.locator("section", { hasText: "最近のフォルダ" }).locator(".st-open").first().click();
  assert.equal(await offered("open"), dir);
  await it.page.locator(".st-open").first().click();   // 「前の作業に戻る」
  assert.deepEqual(await until(() => tree(3), (now) => isDeepStrictEqual(now, before)), before);
  assert.equal(await style(), look);
});
