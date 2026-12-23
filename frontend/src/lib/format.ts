/** 数値の見せ方。どの画面でも、桁数と欠測の表し方を揃える。 */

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

/** いつのことか（epoch 秒）。近いものほど短く: 「14:32」「昨日 14:32」「12/20 14:32」。 */
export function whenText(sec: number | null | undefined, now: Date = new Date()): string {
  if (sec == null || !Number.isFinite(sec)) return DASH;
  const d = new Date(sec * 1000);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const time = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `昨日 ${time}`;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${time}` : `${d.getFullYear()}/${md}`;
}
