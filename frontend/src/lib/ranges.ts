/**
 * 軸の範囲の計算：入力欄の数値、軸のバーを引いたときの最大値、表示範囲とデータの値の行き来。
 * 範囲は display space（軸の下端 0、上端 1）で持ち、人にはデータの値で見せる。
 */
import type { DisplaySpec } from "../api/types.ts";
import { isTimeChannel } from "./channels.ts";
import { buildAxisTransform } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";
import { DEFAULT_T } from "./scales.ts";

/** 軸レンジの決め方。★既定は "fixed"（サンプルを移動しても軸が動かない）。 */
export type RangeMode = "fixed" | "auto";

/** 数値入力の検証結果。弾いたときは `reason` を画面に出す（黙って壊さない）。 */
export interface RangeCheck {
  ok: boolean;
  /** display space のレンジ（ok のときだけ入る）。 */
  range?: [number, number];
  /** 弾いた理由（日本語1行）。 */
  reason?: string;
}

/** 2要素の有限値ペアで min<max か。 */
export function validPair(r: unknown): r is [number, number] {
  return (
    Array.isArray(r) &&
    r.length === 2 &&
    Number.isFinite(Number(r[0])) &&
    Number.isFinite(Number(r[1])) &&
    Number(r[0]) < Number(r[1])
  );
}

/** 壊れた範囲を落とす。 */
export function cleanRanges(
  ranges: Record<string, [number, number]> | null | undefined,
): Record<string, [number, number]> {
  const clean: Record<string, [number, number]> = {};
  for (const [ch, r] of Object.entries(ranges ?? {})) {
    if (ch && validPair(r)) clean[ch] = [Number(r[0]), Number(r[1])];
  }
  return clean;
}

/**
 * 軸レンジの既定値（サーバが range:null のときに返す値と揃える）。
 * ★[0,1] に固定してはいけない。logicle の負イベントが軸下端に積み上がる。
 * ★**サンプルに依存しない**。固定モードの初期値はここ。
 */
export function fallbackDisplayRange(spec: DisplaySpec): [number, number] {
  if (spec.type === "linear") return [-0.02, 1.02];
  return [-0.06, 1.05];
}

/**
 * 実際に使う軸レンジを決める（★この関数は **sampleId を受け取らない**）。
 *
 * @param mode    "fixed" なら実値、"auto" なら null（サーバが測る）
 * @param channel 固定値を引くキー（$PnN）
 * @param spec    表示変換（fallback の算出に使う）
 * @param fixed   チャネルごとの固定値の表
 * @param explicit レイアウトのタイルが持つ明示値。あれば優先（null は「無指定」）
 */
export function resolveDisplayRange(
  mode: RangeMode,
  channel: string | null,
  spec: DisplaySpec,
  fixed: Record<string, [number, number]>,
  explicit?: [number, number] | null,
): [number, number] | null {
  if (mode === "auto") return null;
  if (validPair(explicit)) return [explicit[0], explicit[1]];
  const f = channel ? fixed[channel] : undefined;
  if (validPair(f)) return [f[0], f[1]];
  if (isTimeChannel(channel)) return null; // 測定の長さはサンプルごとに違う
  return fallbackDisplayRange(spec);
}

// ---------------------------------------------------------------------------
// データ値 <-> display space（UI はデータの値で入力させる）
//
// ★ユーザに display space の内部座標（-0.06 とか 1.05）を触らせない。
//   入力は「0」「262144」「-100」のような **チャネル値** で受けて、
//   spec の transform / inverse で往復させる。
// ---------------------------------------------------------------------------

/**
 * 入力欄に出す丸めた文字列（{@link formatDataValue}）を、そのまま入れ直しても
 * 弾かれないように端を外側へ寄せる。
 *
 * ★丸めのせいで inverse(1.05)=440056.94 が "440057" と表示されるので、上限を
 *   440056.94 のままにすると **画面に出ている値を Enter しただけでエラー**
 *   になる（「全体」の直後に最小値だけ直す、が通らない）。
 */
function widenToShown(v: number, dir: 1 | -1): number {
  const shown = Number(formatDataValue(v));
  if (!Number.isFinite(shown)) return v;
  return dir > 0 ? Math.max(v, shown) : Math.min(v, shown);
}

/**
 * その軸で入力を受け付けるデータ値の範囲。
 * $PnR=T の 1.2 倍まで。ただし
 *   - **その表示変換の全範囲は必ず含める**
 *     （logicle の全範囲は inverse(1.05) = 440057 で T を超えるため）
 *   - **いま入力欄に出ている値は必ず含める**（`include`）
 *     自動モードの実測レンジは display 1.05 を超えることがあり
 *     （例 データ値 453681）、これを弾くと画面の値を入れ直せない
 * ★端は表示の丸め幅ぶん外へ寄せる（widenToShown）。エラー文に出す上限と
 *   実際に通る上限を一致させるため。
 *
 * @param include いま画面に出ているデータ値のペア（あれば必ず入力可能にする）
 */
export function axisInputLimits(
  spec: DisplaySpec,
  include?: [number, number] | null,
): [number, number] {
  const T = Number((spec as { T?: number }).T);
  const t = Number.isFinite(T) && T > 0 ? T : DEFAULT_T;
  const lim = t * 1.2;
  const [flo, fhi] = displayRangeToData(spec, fallbackDisplayRange(spec));
  let lo = Math.min(-lim, Number.isFinite(flo) ? flo : -lim);
  let hi = Math.max(lim, Number.isFinite(fhi) ? fhi : lim);
  if (include) {
    if (Number.isFinite(include[0])) lo = Math.min(lo, Number(include[0]));
    if (Number.isFinite(include[1])) hi = Math.max(hi, Number(include[1]));
  }
  return [widenToShown(lo, -1), widenToShown(hi, 1)];
}

/** 入力欄に出す文字列（桁が大きいので整数へ丸める）。 */
export function formatDataValue(v: number): string {
  if (!Number.isFinite(v)) return "";
  const a = Math.abs(v);
  if (a >= 100) return String(Math.round(v));
  if (a >= 1) return String(Math.round(v * 100) / 100);
  if (a === 0) return "0";
  return String(Number(v.toPrecision(3)));
}

/**
 * 入力欄の編集内容。**触った欄だけ**入れる（undefined = 触っていない）。
 * ★触っていない欄を「表示中の丸めた文字列」から読み直してはいけない。
 *   -0.06（= "-95.46"）を読み直すと -0.0599961 に化けるし、"440057" は
 *   上限をわずかに超えて弾かれる（そのせいで最小値だけ直せなかった）。
 */
export interface RangeEdit {
  min?: string;
  max?: string;
}

/**
 * 入力欄 -> display space の区間。**不正入力はここで弾く**。
 * 弾く条件: 数値でない / min>=max / 入力範囲外 / 変換後に区別できない狭さ。
 *
 * @param current いま効いている display space の区間。触っていない欄は
 *                丸めた表示ではなく **この実値** をそのまま使う。
 * @param edit    触った欄だけ（両方 undefined なら current をそのまま確定）
 */
export function editedDataRange(
  spec: DisplaySpec,
  current: [number, number] | null,
  edit: RangeEdit,
): RangeCheck {
  const shownData = current ? displayRangeToData(spec, current) : null;
  const [lo, hi] = axisInputLimits(spec, shownData);
  const tr = buildAxisTransform(spec as AxisSpec);

  /** 片側を display space の値にする。失敗したら RangeCheck を返す。 */
  const side = (i: 0 | 1, text: string | undefined): number | RangeCheck => {
    if (text === undefined) {
      if (!current) {
        return { ok: false, reason: "最小値・最大値を入れてください。" };
      }
      return current[i];
    }
    const s = text.trim();
    if (!s) return { ok: false, reason: "最小値・最大値を入れてください。" };
    const v = Number(s);
    if (!Number.isFinite(v)) {
      return { ok: false, reason: "数値として読めません（例: 0 / -100 / 262144）。" };
    }
    if (v < lo || v > hi) {
      return {
        ok: false,
        reason: `この軸で入力できるのは ${formatDataValue(lo)} 〜 ${formatDataValue(hi)} です。`,
      };
    }
    const d = tr.transform(v);
    if (!Number.isFinite(d)) {
      return { ok: false, reason: "この表示変換では扱えない値です。" };
    }
    return d;
  };

  const a = side(0, edit.min);
  if (typeof a !== "number") return a;
  const b = side(1, edit.max);
  if (typeof b !== "number") return b;
  if (b <= a) {
    return { ok: false, reason: "最小値が最大値以上です（最小 < 最大）。" };
  }
  if (b - a < 1e-9) {
    return { ok: false, reason: "この表示変換では区別できない狭さです。" };
  }
  return { ok: true, range: [a, b] };
}

/** display space の区間 -> データ値のペア（入力欄の初期値）。 */
export function displayRangeToData(
  spec: DisplaySpec,
  range: [number, number],
): [number, number] {
  const tr = buildAxisTransform(spec as AxisSpec);
  return [tr.inverse(range[0]), tr.inverse(range[1])];
}

// ---------------------------------------------------------------------------
// 軸に沿ったバー（つまみ）で最大値を動かす
//
// ★向き: **Y は上へ / X は右へで最大値が大きくなる**。
//   呼び出し側は「大きくする向き」を正にした画素数を渡す（deltaPx）。
// ★効き方: **つかんだ瞬間の目盛の縮尺**で読む。つまり
//     バーを 1px 動かす = その軸を 1px ぶん動かす
//   なので「掴んだ位置に目盛が追従する」感覚になり、拡大したあとでも
//   同じ精度で微調整できる（全範囲を基準にすると、拡大中は 1px が
//   現在の幅の何倍にもなって飛ぶ）。
//   非線形軸（log / biexponential）は **display space で線形**に動く。
//   display space は画素と線形なので、これが「目盛が指に付いてくる」動き。
// ★下限: 最大値が最小値を下回らないよう {@link MIN_RANGE_FRAC} で止める。
// ★上限: **数値入力欄が受け付ける上限と同じ**にする（axisInputLimits）。
//   バーで入れた値をそのまま入力欄で編集できないと辻褄が合わないため。
// ---------------------------------------------------------------------------

/** バーで縮められる下限（つかんだ瞬間の幅に対する割合）。 */
export const MIN_RANGE_FRAC = 0.02;

export interface AxisDragInput {
  spec: DisplaySpec;
  /** つかんだ瞬間の display space の区間。 */
  start: [number, number];
  /** 動かした画素数。**大きくする向き**（Y は上・X は右）を正にする。 */
  deltaPx: number;
  /** バー（＝軸）の長さ（px）。0 以下なら動かさない。 */
  lengthPx: number;
}

/**
 * その表示変換で最大値に許される上限（display space）。
 * ★{@link axisInputLimits} の上限をそのまま display space に写したもの。
 *   全範囲まで戻せて、そこから先へは行かない。
 */
export function axisMaxDisplayLimit(
  spec: DisplaySpec,
  current?: [number, number] | null,
): number {
  const shownData = current ? displayRangeToData(spec, current) : null;
  const hiData = axisInputLimits(spec, shownData)[1];
  const d = buildAxisTransform(spec as AxisSpec).transform(hiData);
  return Number.isFinite(d) ? d : Number.POSITIVE_INFINITY;
}

/**
 * 「最小と最大が **入力欄で同じ数字に見える**」ところまでは潰させない。
 *
 * ★{@link MIN_RANGE_FRAC} は「掴んだときの幅の 2%」という**相対**の下限なので、
 *   潰す操作を繰り返すと 2% の 2% の… と際限なく狭くなる。実測では
 *   biexponential の Y 軸をレール3本ぶん下へ3回引くと
 *   「最小 -202 / 最大 -202」（同じ数字が2つ並ぶ・目盛も0本）まで潰れた。
 * ★絶対的な下限を入れると「深く拡大したあとも 1px = 1px で詰められる」という
 *   取り柄が消える。そこで **表示できる分解能** を下限にする。
 * ★止め方は「まだ別の数字に見えるいちばん狭いところ」へ寄せる（二分探索）。
 *   掴んだときの値へ戻してしまうと、**下へ引いている最中に値が上へ跳ね返る**
 *   （実測: 幅20データ単位の logicle で 160px 引いたところで逆行した）。
 */
function clampToShowable(
  spec: DisplaySpec,
  lo: number,
  hi: number,
  next: number,
): number {
  const tr = buildAxisTransform(spec as AxisSpec);
  const shown = (v: number) => formatDataValue(tr.inverse(v));
  const sLo = shown(lo);
  if (shown(next) !== sLo) return next; // まだ別の数字に見える
  if (shown(hi) === sLo) return hi; // 掴む前から潰れている（動かさない）
  // next（潰れすぎ）と hi（区別できる）の間で境目を詰める
  let bad = next;
  let good = hi;
  for (let i = 0; i < 40; i++) {
    const mid = (bad + good) / 2;
    if (!(mid > bad) || !(mid < good)) break;
    if (shown(mid) === sLo) bad = mid;
    else good = mid;
  }
  return good;
}

/** バーの移動量 -> 新しい最大値（display space）。最小値は動かさない。 */
export function axisMaxAfterDrag(inp: AxisDragInput): number {
  const [lo, hi] = inp.start ?? [];
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return hi;
  const len = Number(inp.lengthPx);
  const d = Number(inp.deltaPx);
  if (!Number.isFinite(len) || len <= 0 || !Number.isFinite(d)) return hi;

  const extent = hi - lo;
  let next = hi + (extent * d) / len;

  // 最小値を下回らせない（潰れると目盛も入力欄も壊れる）
  const floor = lo + Math.max(extent * MIN_RANGE_FRAC, 1e-9);
  if (next < floor) next = floor;

  const cap = axisMaxDisplayLimit(inp.spec, inp.start);
  if (Number.isFinite(cap) && next > cap) next = Math.max(floor, cap);

  // ★これ以上潰すと最小・最大が同じ数字に見える、というところで止める。
  //   止まればつまみも数値欄もそこで止まるので「効いていない」と分かる（上限と同じ作法）。
  //   広げる向きは常に通す（潰れている状態から抜け出せなくなるため）。
  if (next < hi) next = clampToShowable(inp.spec, lo, hi, next);
  return next;
}

/** {@link axisMaxAfterDrag} を区間で返す（最小はそのまま）。 */
export function axisRangeAfterDrag(inp: AxisDragInput): [number, number] {
  return [inp.start[0], axisMaxAfterDrag(inp)];
}

/**
 * つまみをバーのどこに描くか（0 = 最小の端、1 = つかんだときの位置）。
 * ★動かしている最中だけ意味がある。止まっているときは常に 1（＝軸の最大の端）。
 *   上限・下限で値が止まったらつまみも止まる（効いていないことが見て分かる）。
 */
export function axisKnobFrac(
  start: [number, number],
  live: [number, number] | null,
): number {
  if (!live) return 1;
  const extent = start[1] - start[0];
  if (!(extent > 0)) return 1;
  const f = (live[1] - start[0]) / extent;
  if (!Number.isFinite(f)) return 1;
  return Math.min(1, Math.max(0, f));
}
