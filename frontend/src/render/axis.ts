/**
 * 非線形軸の tick 計算（§4.10）。
 *
 * ★d3-scale では asinh/logicle 軸の tick は出せないので自前で書く（§10）。
 *   - 線形部分（0 まわりの線形化領域）は **等間隔**
 *   - 対数部分は **10^k**、隙間が広ければ **2·10^k / 5·10^k**
 *
 * ---------------------------------------------------------------------------
 * ★刻みの梯子・目標本数・major/minor のラベル方針は
 *   **shared/axis-ticks.json / shared/page-layout.json が唯一の出所**（backend/api/axis.py も同じものを読む）。
 *   ここに数値を書き戻してはいけない。実際に書き戻されていて、フロントの梯子だけ
 *   2.5 を欠いていたため display span 131072 で刻みが 50000（[0,50K,100K]）、
 *   サーバは 25000（[0,25K,…,125K]）と、画面と /api/export/page で軸が違っていた。
 * ---------------------------------------------------------------------------
 *
 * 変換そのものも TS に移植してある。理由は tick の `pos` が
 * `transform(value)`（= display space 座標）だから（§5.2 のレスポンス例で
 * value=0 のとき pos=0.111 = logicle の x1 と一致する）。
 * サーバ実装は backend/core/transforms.py で、こちらはその逐語移植。
 * 評価回数は tick 数ぶん（数十回）なのでスカラ実装で十分。
 *
 * ★描画データそのものの変換はサーバ側（binning は display space で行う）。
 *   ここで 10^6 点を変換することはない。
 */

import RENDER_SPEC from "./spec.ts";

// ---------------------------------------------------------------------------
// 契約（§4.10）
// ---------------------------------------------------------------------------
export interface AxisSpec {
  type: "logicle" | "asinh" | "linear" | "log" | "hyperlog";
  T: number;
  W?: number;
  M?: number;
  A?: number;
  cofactor?: number;
}

export interface AxisTick {
  /** analysis space のチャネル値。 */
  value: number;
  /** display space の座標（= transform(value)）。 */
  pos: number;
  label: string;
  /**
   * 上付き文字を描けない出力（サーバ PNG の PIL 既定フォント）向けの ASCII ラベル。
   * ★キー名はサーバの Tick と同じ snake_case にしてある。layout/exportPage.ts は
   *   「サーバが返した tick」と「ここで計算した tick」を同じコードで読むので、
   *   キーが違うと片方だけラベルが消える。
   */
  label_plain: string;
  /** 2·10^k / 5·10^k。目盛り線を短くし、**ラベルは出さない**（線だけ）。 */
  minor: boolean;
}

// ---------------------------------------------------------------------------
// 共有仕様（shared/axis-ticks.json / shared/page-layout.json）— backend/api/axis.py と同じ値
// ---------------------------------------------------------------------------
const TICK_SPEC = RENDER_SPEC.axis_ticks;
/** nice step の梯子（1 / 2 / 2.5 / 5 / 10）。 */
const LINEAR_STEPS: number[] = TICK_SPEC.linear.steps;
/** 線形軸の目標本数。★画素長から決めない（画面の大きさで書き出しと食い違う）。 */
const LINEAR_TARGET: number = TICK_SPEC.linear.target;
const DECADE_MULTS: { mult: number; minor: boolean }[] = TICK_SPEC.decade.multipliers;
const SUP_FROM: number = TICK_SPEC.decade.label.superscript_from;
const SUP_DIGITS: string = TICK_SPEC.decade.label.superscript_digits;
const SUP_MINUS: string = TICK_SPEC.decade.label.superscript_minus;

const LN10 = Math.LN10;
const TAYLOR_LENGTH = 16;
const EPS = Number.EPSILON;

// ---------------------------------------------------------------------------
// 変換（backend/core/transforms.py の移植）
// ---------------------------------------------------------------------------
export interface AxisTransform {
  readonly name: string;
  readonly spec: AxisSpec;
  /** analysis space -> display space */
  transform(x: number): number;
  /** display space -> analysis space */
  inverse(y: number): number;
  /**
   * 0 まわりの「線形とみなせる」データ幅。
   * logicle/hyperlog は inverse(x1 + w)、asinh は cofactor。
   * linear/log は 0（線形領域という概念が無い）。
   */
  linearThreshold(): number;
}

class LinearAxis implements AxisTransform {
  readonly name = "linear";
  readonly spec: AxisSpec;
  private T: number;
  private A: number;
  constructor(T: number, A = 0) {
    this.T = T;
    this.A = A;
    this.spec = { type: "linear", T, A };
  }
  transform(x: number): number {
    return (x - this.A) / (this.T - this.A);
  }
  inverse(y: number): number {
    return y * (this.T - this.A) + this.A;
  }
  linearThreshold(): number {
    return 0;
  }
}

class LogAxis implements AxisTransform {
  readonly name = "log10";
  readonly spec: AxisSpec;
  private T: number;
  private M: number;
  constructor(T: number, M: number) {
    this.T = T;
    this.M = M;
    this.spec = { type: "log", T, M };
  }
  transform(x: number): number {
    if (!(x > 0)) return 0; // 軸下端にクリップ（罠 T9: log10 は負値を描けない）
    return Math.log10(x / this.T) / this.M + 1;
  }
  inverse(y: number): number {
    return this.T * Math.pow(10, this.M * (y - 1));
  }
  linearThreshold(): number {
    return 0;
  }
}

class AsinhAxis implements AxisTransform {
  readonly name = "asinh";
  readonly spec: AxisSpec;
  private cofactor: number;
  private norm: number;
  constructor(T: number, cofactor: number) {
    this.cofactor = cofactor;
    this.norm = Math.asinh(T / cofactor);
    this.spec = { type: "asinh", T, cofactor };
  }
  transform(x: number): number {
    return Math.asinh(x / this.cofactor) / this.norm;
  }
  inverse(y: number): number {
    return Math.sinh(y * this.norm) * this.cofactor;
  }
  linearThreshold(): number {
    return this.cofactor;
  }
}

/**
 * h(d) = 2(ln d - ln b) + w(b + d) の (0, b) 上の根。
 * backend の `_solve_d`（safeguarded Newton / RTSAFE）と同じ手順。
 */
function solveD(b: number, w: number): number {
  if (w === 0) return b;
  const tol = 2 * b * EPS;
  let dLo = 0;
  let dHi = b;
  let d = 0.5 * (dLo + dHi);
  let lastDelta = dHi - dLo;
  const fb = -2 * Math.log(b) + w * b;
  let f = 2 * Math.log(d) + w * d + fb;
  for (let i = 0; i < 100; i++) {
    const df = 2 / d + w;
    if (
      ((d - dHi) * df - f) * ((d - dLo) * df - f) >= 0 ||
      Math.abs(1.9 * f) > Math.abs(lastDelta * df)
    ) {
      lastDelta = 0.5 * (dHi - dLo);
      const dNew = dLo + lastDelta;
      if (dNew === dLo) return dNew;
      d = dNew;
    } else {
      lastDelta = f / df;
      const t = d;
      d = d - lastDelta;
      if (d === t) return d;
    }
    if (Math.abs(lastDelta) < tol) return d;
    f = 2 * Math.log(d) + w * d + fb;
    if (f === 0) return d;
    if (f < 0) dLo = d;
    else dHi = d;
  }
  throw new Error("solveD did not converge");
}

/** logicle / hyperlog に共通の「反射双指数 + Newton」骨格。 */
abstract class BiexpAxis implements AxisTransform {
  abstract readonly name: string;
  abstract readonly spec: AxisSpec;
  protected w = 0;
  protected x1 = 0;
  protected xTaylor = 0;
  protected taylor: Float64Array = new Float64Array(TAYLOR_LENGTH);
  protected slope0 = 1;
  protected P = 0;
  protected a = 1;
  protected b = 1;

  /** 反射前の単調増加関数 S(x)（x >= x1 で使う）。 */
  protected abstract sClosed(x: number): number;
  protected abstract dsClosed(x: number): number;

  protected series(x: number): number {
    const t = x - this.x1;
    let acc = 0;
    for (let i = TAYLOR_LENGTH - 1; i >= 0; i--) acc = (acc + this.taylor[i]) * t;
    return acc;
  }

  protected s(x: number): number {
    if (x < this.xTaylor && x > this.x1 - this.w / 4) return this.series(x);
    return this.sClosed(x);
  }

  /** ソルバ用: x >= x1 の片側だけ Taylor 帯を使う（backend の _S_dS と同じ）。 */
  protected sSolver(x: number): number {
    return x < this.xTaylor ? this.series(x) : this.sClosed(x);
  }

  inverse(y: number): number {
    const neg = y < this.x1;
    const yy = neg ? 2 * this.x1 - y : y;
    const v = this.s(yy);
    return neg ? -v : v;
  }

  transform(value: number, tol = 1e-14, maxIter = 60): number {
    const v = Math.abs(value);
    const neg = value < 0;
    let x = Math.min(
      Math.log((v + this.P) / this.a) / this.b,
      this.x1 + v / this.slope0,
    );
    if (!(x > this.x1)) x = this.x1;
    let lo = this.x1;
    let hi = x;
    for (let i = 0; i < maxIter; i++) {
      const g = this.sSolver(x) - v;
      const dg = this.dsClosed(x);
      if (g < 0) lo = Math.max(lo, x);
      else hi = Math.min(hi, x);
      let xn = x - g / dg;
      if (!Number.isFinite(xn) || xn < lo || xn > hi) xn = 0.5 * (lo + hi);
      const delta = Math.abs(xn - x);
      x = xn;
      if (delta <= tol * Math.max(1, Math.abs(x))) break;
    }
    return neg ? 2 * this.x1 - x : x;
  }

  linearThreshold(): number {
    return Math.abs(this.inverse(this.x1 + this.w));
  }
}

class LogicleAxis extends BiexpAxis {
  readonly name = "logicle";
  readonly spec: AxisSpec;
  private c = 0;
  private d = 0;
  private f = 0;

  constructor(T: number, W: number, M: number, A: number) {
    super();
    if (T <= 0) throw new Error("T must be positive");
    if (W < 0) throw new Error("W must be non-negative");
    if (M <= 0) throw new Error("M must be positive");
    if (2 * W > M) throw new Error("W is too large (2W > M)"); // 罠 T7
    if (-A > W || A + W > M - W) throw new Error("A is out of range");
    this.spec = { type: "logicle", T, W, M, A };

    this.w = W / (M + A);
    const x2 = A / (M + A);
    this.x1 = x2 + this.w;
    const x0 = x2 + 2 * this.w;
    this.b = (M + A) * LN10;
    this.d = solveD(this.b, this.w);

    const cA = Math.exp(x0 * (this.b + this.d));
    const mfA = Math.exp(this.b * this.x1) - cA / Math.exp(this.d * this.x1);
    this.a = T / (Math.exp(this.b) - mfA - cA / Math.exp(this.d));
    this.c = cA * this.a;
    this.f = -mfA * this.a;

    this.P = this.a * Math.exp(this.b * this.x1);
    const N = this.c / Math.exp(this.d * this.x1);

    this.xTaylor = this.x1 + this.w / 4;
    let pos = this.P;
    let negT = -N;
    for (let i = 0; i < TAYLOR_LENGTH; i++) {
      pos *= this.b / (i + 1);
      negT *= -this.d / (i + 1);
      this.taylor[i] = pos + negT;
    }
    this.taylor[1] = 0; // 厳密: logicle の条件 S''(x1) = 0（罠 T1 の反射条件）
    this.slope0 = this.taylor[0];
  }

  protected sClosed(x: number): number {
    return this.a * Math.exp(this.b * x) + this.f - this.c * Math.exp(-this.d * x);
  }
  protected dsClosed(x: number): number {
    return (
      this.a * this.b * Math.exp(this.b * x) +
      this.c * this.d * Math.exp(-this.d * x)
    );
  }
}

class HyperlogAxis extends BiexpAxis {
  readonly name = "hyperlog";
  readonly spec: AxisSpec;
  private c = 0;
  private f = 0;

  constructor(T: number, W: number, M: number, A: number) {
    super();
    if (T <= 0) throw new Error("T must be positive");
    if (W <= 0) throw new Error("W must be positive for hyperlog");
    if (2 * W > M) throw new Error("W is too large");
    if (-A > W || A + W > M - W) throw new Error("A is out of range");
    this.spec = { type: "hyperlog", T, W, M, A };

    this.w = W / (M + A);
    const x2 = A / (M + A);
    this.x1 = x2 + this.w;
    const x0 = x2 + 2 * this.w;
    this.b = (M + A) * LN10;

    const e0 = Math.exp(this.b * x0);
    const cA = e0 / this.w;
    const fA = Math.exp(this.b * this.x1) + cA * this.x1;
    this.a = T / (Math.exp(this.b) + cA - fA);
    this.c = cA * this.a;
    this.f = fA * this.a;

    this.P = this.a * Math.exp(this.b * this.x1);
    this.xTaylor = this.x1 + this.w / 4;
    let pos = this.P;
    for (let i = 0; i < TAYLOR_LENGTH; i++) {
      pos *= this.b / (i + 1);
      this.taylor[i] = pos;
    }
    this.taylor[0] += this.c; // 線形項が c を拾う
    this.slope0 = this.taylor[0];
  }

  protected sClosed(x: number): number {
    return this.a * Math.exp(this.b * x) - this.f + this.c * x;
  }
  protected dsClosed(x: number): number {
    return this.a * this.b * Math.exp(this.b * x) + this.c;
  }
}

/** AxisSpec -> 変換オブジェクト。未知の type は linear にフォールバックする。 */
export function buildAxisTransform(spec: AxisSpec): AxisTransform {
  const T = spec.T ?? 262144;
  switch (spec.type) {
    case "linear":
      return new LinearAxis(T, spec.A ?? 0);
    case "log":
      return new LogAxis(T, spec.M ?? 4.5);
    case "asinh":
      return new AsinhAxis(T, spec.cofactor ?? 150);
    case "logicle":
      return new LogicleAxis(T, spec.W ?? 0.5, spec.M ?? 4.5, spec.A ?? 0);
    case "hyperlog":
      return new HyperlogAxis(T, spec.W ?? 0.5, spec.M ?? 4.5, spec.A ?? 0);
    default:
      return new LinearAxis(T, 0);
  }
}

// ---------------------------------------------------------------------------
// 軸ラベル（チャネルの表示名）
//
// ★このパネルの FCS は $PnS が $PnN と同じ値（"Alexa 488-A" 等）で、抗体の
//   ターゲット名が入っていない。だから「色素名（$PnN, 変更不可）」と
//   「ターゲット名（ユーザが付ける, 変更可）」を分けて持ち、軸・ドロップダウン・
//   統計の列見出しは全部この関数で組み立てる（表記ゆれを1箇所に閉じる）。
//   状態は store/labels.ts、**書式はここ**（render 層は純関数のまま）。
// ---------------------------------------------------------------------------

/** 表示名の出し方。既定は "target_dye"（CD4 (APC-A)）。 */
export type AxisLabelMode = "target" | "target_dye" | "dye";

export const AXIS_LABEL_MODES: { id: AxisLabelMode; label: string }[] = [
  { id: "target", label: "ターゲットのみ" },
  { id: "target_dye", label: "ターゲット（色素）" },
  { id: "dye", label: "色素のみ" },
];

export const DEFAULT_AXIS_LABEL_MODE: AxisLabelMode = "target_dye";

/**
 * 軸・ドロップダウン・列見出しに出す1行。
 *
 * @param dye    色素名 = $PnN（"APC-A"）。**変更不可**の一次キー。
 * @param target ユーザが付けたターゲット名（"CD4"）。未設定なら null。
 *
 * ターゲット未設定のチャネルは、どのモードでも色素名にフォールバックする
 * （FSC-A / SSC-A / Time に "—" が出ると軸が読めなくなる）。
 */
export function formatAxisLabel(
  dye: string,
  target: string | null | undefined,
  mode: AxisLabelMode = DEFAULT_AXIS_LABEL_MODE,
): string {
  const t = (target ?? "").trim();
  if (!t || mode === "dye") return dye;
  if (mode === "target") return t;
  // 色素名とターゲット名が同じなら括弧は無駄（"CD4 (CD4)" を避ける）
  if (t === dye) return dye;
  return `${t} (${dye})`;
}

// ---------------------------------------------------------------------------
// 目盛ラベル
// ---------------------------------------------------------------------------
function trimNum(v: number, digits = 3): string {
  const s = v.toPrecision(digits);
  if (s.includes("e")) return String(Number(s));
  return String(Number(s)); // 末尾の 0 を落とす（"50.0" -> "50"）
}

/**
 * 10^k の major ラベル（backend の `_fmt_decade` の逐語移植）。
 * 上付きは shared/axis-ticks.json / shared/page-layout.json の文字を使う（"10^3" と "10³" が混ざらないように）。
 */
export function formatDecadeLabel(k: number, negative = false): string {
  let body: string;
  if (k < 0) {
    // Python の "%g" に合わせる（k <= -5 は指数表記・指数は2桁）
    body = k >= -4 ? String(Math.pow(10, k)) : `1e-${String(-k).padStart(2, "0")}`;
  } else if (k < SUP_FROM) {
    body = String(Math.pow(10, k));
  } else {
    body =
      "10" +
      String(k).replace(/[0-9-]/g, (c) =>
        c === "-" ? SUP_MINUS : SUP_DIGITS[Number(c)],
      );
  }
  return negative ? `-${body}` : body;
}

/** 50000 -> "50K"、262144 -> "262K"、1e6 -> "1M"、0 -> "0"（§5.2 の例に合わせる）。 */
export function formatTickLabel(v: number): string {
  if (v === 0) return "0";
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e6) return `${sign}${trimNum(a / 1e6)}M`;
  if (a >= 1e3) return `${sign}${trimNum(a / 1e3)}K`;
  if (a >= 1) return `${sign}${trimNum(a)}`;
  return `${sign}${trimNum(a, 2)}`;
}

// ---------------------------------------------------------------------------
// tick 生成
// ---------------------------------------------------------------------------
interface Candidate {
  value: number;
  priority: number; // 小さいほど優先（0 = 10^k / 0 / 線形主目盛）
  minor: boolean;
  /** 10^k 由来ならその k（ラベルを上付きで組むのに要る）。線形目盛は null。 */
  decade: number | null;
}

/**
 * span/target 以上になる最小の `steps[i] * 10^k`。
 * ★梯子は shared/axis-ticks.json / shared/page-layout.json（backend の `_nice_step` と同じ並び）。
 *   比較は `rough <= m * mag`（正規化してから比べると最後の1桁で Python とズレる）。
 */
function niceStep(span: number, target: number): number {
  if (!(span > 0)) return 1;
  const rough = span / Math.max(target, 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  for (const m of LINEAR_STEPS) {
    if (rough <= m * mag) return m * mag;
  }
  return 10 * mag;
}

function linearCandidates(lo: number, hi: number, target: number): Candidate[] {
  const step = niceStep(hi - lo, target);
  const out: Candidate[] = [];
  const start = Math.ceil(lo / step) * step;
  for (let v = start, i = 0; v <= hi + step * 1e-9 && i < 512; v += step, i++) {
    // 浮動小数の誤差で 0 が -1e-12 になるのを潰す
    const vv = Math.abs(v) < step * 1e-9 ? 0 : v;
    out.push({ value: vv, priority: 0, minor: false, decade: null });
  }
  return out;
}

function decadeCandidates(lo: number, hi: number, minAbs: number): Candidate[] {
  const out: Candidate[] = [];
  const add = (v: number, minor: boolean, k: number) => {
    if (v >= lo && v <= hi && Math.abs(v) >= minAbs) {
      out.push({ value: v, priority: minor ? 1 : 0, minor, decade: k });
    }
  };
  const top = Math.max(Math.abs(lo), Math.abs(hi));
  if (!(top > 0)) return out;
  const kHi = Math.ceil(Math.log10(top));
  const kLo = Math.floor(Math.log10(Math.max(minAbs, 1e-12)));
  for (let k = kLo; k <= kHi; k++) {
    const p = Math.pow(10, k);
    // 倍率と major/minor の別は共有仕様から（2·10^k / 5·10^k にラベルを出さないのが規約）
    for (const m of DECADE_MULTS) {
      add(m.mult * p, m.minor, k);
      add(-m.mult * p, m.minor, k);
    }
  }
  return out;
}

/**
 * ★§4.10 の契約関数。
 *
 * @param spec      軸の表示変換
 * @param dataMin   軸下端のデータ値（**analysis space**）
 * @param dataMax   軸上端のデータ値（analysis space）
 * @param pxLength  軸の画素長。tick の間引きに使う
 *
 * 返り値の `pos` は display space 座標（`transform(value)`）。画素位置は
 * 呼び出し側が `(pos - displayLo) / (displayHi - displayLo) * pxLength` で出す。
 */
export function ticks(
  spec: AxisSpec,
  dataMin: number,
  dataMax: number,
  pxLength: number,
): AxisTick[] {
  const tr = buildAxisTransform(spec);
  if (!(dataMax > dataMin)) return [];

  const dLo = tr.transform(dataMin);
  const dHi = tr.transform(dataMax);
  const span = dHi - dLo;
  if (!Number.isFinite(span) || span <= 0) return [];
  const pxPer = pxLength / span;

  const isLinear = spec.type === "linear";
  const isLog = spec.type === "log";

  let cands: Candidate[];
  if (isLinear) {
    // ★目標本数は共有仕様の固定値。画素長から決めるとサーバ（target 固定）と食い違う
    cands = linearCandidates(dataMin, dataMax, LINEAR_TARGET);
  } else if (isLog) {
    cands = decadeCandidates(Math.max(dataMin, tr.inverse(0)), dataMax, 0);
  } else {
    // 双指数系: 0 と 10^k（+2/5·10^k）+ 線形領域の等間隔目盛
    const lin = tr.linearThreshold();
    cands = decadeCandidates(dataMin, dataMax, lin * 0.5);
    if (dataMin <= 0 && dataMax >= 0) {
      cands.push({ value: 0, priority: 0, minor: false, decade: null });
    }
    // 線形部分は等間隔（§4.10）。0 と最初の decade の間が空くのを埋める。
    // ★これはフロントにしか無い（サーバは decade だけ）。広い軸でしか出ない
    //   （linPx > 60）ので書き出しサイズでは発火しないが、発火したら画面にだけ出る。
    const linLo = Math.max(dataMin, -lin);
    const linHi = Math.min(dataMax, lin);
    if (linHi > linLo) {
      const linPx = (tr.transform(linHi) - tr.transform(linLo)) * pxPer;
      if (linPx > 60) {
        for (const c of linearCandidates(linLo, linHi, Math.max(2, linPx / 70))) {
          if (c.value !== 0) cands.push({ ...c, priority: 2 });
        }
      }
    }
  }

  // 優先度順に、画素間隔が足りるものだけ採る（major が先に席を取る）
  const minPx = 26;
  const accepted: { value: number; pos: number; px: number; cand: Candidate }[] = [];
  cands.sort((p, q) => p.priority - q.priority || Math.abs(p.value) - Math.abs(q.value));
  const seen = new Set<number>();
  for (const c of cands) {
    if (c.value < dataMin || c.value > dataMax) continue;
    if (seen.has(c.value)) continue;
    const pos = tr.transform(c.value);
    if (!Number.isFinite(pos)) continue;
    const px = (pos - dLo) * pxPer;
    if (px < -1 || px > pxLength + 1) continue;
    let ok = true;
    for (const a of accepted) {
      if (Math.abs(a.px - px) < minPx) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    seen.add(c.value);
    accepted.push({ value: c.value, pos, px, cand: c });
  }

  accepted.sort((p, q) => p.value - q.value);
  return accepted.map((t) => tickOf(t.value, t.pos, t.cand));
}

/**
 * 候補1つ → tick。ラベルの出し方は共有仕様（backend/api/axis.py と同じ規約）:
 *   - minor（2·10^k / 5·10^k）… ラベル無し（線だけ）
 *   - 10^k … 上付きの "10³"（label）と ASCII の "100K"（label_plain）
 *   - 0 と線形目盛 … どちらも "0" / "50K" 形式
 */
function tickOf(value: number, pos: number, c: Candidate): AxisTick {
  if (c.minor) return { value, pos, label: "", label_plain: "", minor: true };
  if (c.decade !== null && value !== 0) {
    return {
      value,
      pos,
      label: formatDecadeLabel(c.decade, value < 0),
      label_plain: formatTickLabel(value),
      minor: false,
    };
  }
  const lab = formatTickLabel(value);
  return { value, pos, label: lab, label_plain: lab, minor: false };
}

/**
 * display space のレンジから tick を出すヘルパ。
 * サーバは `/api/plot/grid` で display space の `x_range` を返すので、
 * 描画側はこちらを呼ぶ（内部で inverse してから `ticks()` に渡す）。
 */
export function ticksForDisplayRange(
  spec: AxisSpec,
  displayLo: number,
  displayHi: number,
  pxLength: number,
): AxisTick[] {
  const tr = buildAxisTransform(spec);
  const lo = tr.inverse(displayLo);
  const hi = tr.inverse(displayHi);
  return ticks(spec, lo, hi, pxLength);
}

/** display 座標 -> 画素（左→右 / 下→上）。 */
export function displayToPx(
  pos: number,
  displayLo: number,
  displayHi: number,
  pxLength: number,
): number {
  return ((pos - displayLo) / (displayHi - displayLo)) * pxLength;
}
