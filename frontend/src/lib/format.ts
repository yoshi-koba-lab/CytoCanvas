/**
 * 数値の見せ方をひとつに揃える。
 *
 * ★これを作った理由: 「有限なら小数、無ければ —」だけの関数が
 *   QCPanel / CompDragLayer / ChannelPanel / GateTree / CompEditor の
 *   5箇所に別々に書かれていて、既定の桁数が 3 と 4 で食い違っていた。
 *   ダッシュ文字や NaN の扱いを変えるたびに全部を直す必要がある。
 */

/** 欠測を表す記号。ここだけ直せば全画面が変わる。 */
export const DASH = "—";

/** 有限な数なら固定小数、そうでなければ {@link DASH}。 */
export function num(v: number | null | undefined, digits = 3): string {
  return v == null || !Number.isFinite(v) ? DASH : v.toFixed(digits);
}

/** 割合（0-100 の値をそのまま受ける）。 */
export function pct(v: number | null | undefined, digits = 2): string {
  return v == null || !Number.isFinite(v) ? DASH : `${v.toFixed(digits)}%`;
}
