/** 処理部分（Python）を動かし、見張り、止める。 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** この時間（ms）のうちに、これより多く落ちたら立て直さない。 */
const WITHIN = 60_000;
const TRIES = 3;
/** 番号を言うまで待つ時間（ms）。入れた直後の1回目は、macOS の検査で長くかかる。 */
const START_MS = 60_000;
/** 終わるときに書き切るのを待つ時間（ms）。 */
const STOP_MS = 12_000;
const LOGS_KEPT = 10;

function openLog(dir, header) {
  fs.mkdirSync(dir, { recursive: true });
  const old = fs.readdirSync(dir).filter((f) => /^\d{8}-\d{6}\.log$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - LOGS_KEPT + 1))) fs.rmSync(path.join(dir, f), { force: true });
  const d = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const name = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.log`;
  const out = fs.createWriteStream(path.join(dir, name), { flags: "a" });
  out.on("error", () => undefined);
  out.write(`${header}\n`);
  return out;
}

export class Server {
  #o;
  #child = null;
  #log;
  #stopping = false;
  #falls = [];
  /** 最後の数行（起動できなかったときに見せる）。 */
  #tail = "";

  constructor(options) {
    this.#o = options;
    this.port = options.port;
    this.#log = openLog(options.logs, options.header);
  }

  get running() {
    return this.#child !== null;
  }

  /** 待ち受ける番号が決まるまで。 */
  start() {
    return new Promise((resolve, reject) => {
      const { command, args, env } = this.#o;
      const child = spawn(command, [...args, "--port", String(this.port)], { env, stdio: ["pipe", "pipe", "pipe"] });
      this.#child = child;
      let head = "";
      let waiting = true;
      const fail = (why) => {
        waiting = false;
        clearTimeout(timer);
        reject(new Error(`${why}\n${this.#tail}`.trim()));
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail("時間内に起動しませんでした。");
      }, START_MS);
      const note = (text) => {
        this.#log.write(text);
        this.#tail = (this.#tail + text).slice(-1500);
      };
      child.stdin.on("error", () => undefined);
      child.stdout.setEncoding("utf8").on("data", (text) => {
        if (!waiting) return note(text);
        head += text;
        if (!head.includes("\n")) return;
        waiting = false;
        clearTimeout(timer);
        this.port = JSON.parse(head.split("\n", 1)[0]).port;
        resolve(this.port);
      });
      child.stderr.setEncoding("utf8").on("data", note);
      child.on("error", (e) => {
        this.#child = null;
        fail(e.message);
      });
      child.on("exit", (code, signal) => {
        this.#child = null;
        const why = `終了コード ${signal ?? code}`;
        if (waiting) fail(why);
        else if (!this.#stopping) void this.#recover(why);
      });
    });
  }

  async #recover(why) {
    this.#log.write(`\n[${new Date().toISOString()}] 止まったので立て直す（${why}）\n`);
    const now = Date.now();
    this.#falls = [...this.#falls.filter((t) => now - t < WITHIN), now];
    if (this.#falls.length > TRIES) return this.#o.onGone(`${why}\n${this.#tail}`.trim());
    const before = this.port;
    try {
      await this.start();
      this.#o.onBack(this.port !== before);
    } catch (e) {
      this.#o.onGone(e.message);
    }
  }

  /** 自動保存を書き切らせてから止める。 */
  stop() {
    this.#stopping = true;
    const child = this.#child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    });
  }
}
