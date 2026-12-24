/** 明るさ・鮮やかさ・色相で持つ色（OKLCH）。同じ明るさの色が、目にも同じ明るさに見える。 */

/** [明るさ 0〜1, 鮮やかさ 0〜0.3 ほど, 色相（ラジアン）] */
export type Tone = readonly [l: number, c: number, h: number];
/** 0〜1 の sRGB。 */
export type Rgb = [number, number, number];

export const tone = (l: number, c: number, degrees: number): Tone => [l, c, (degrees * Math.PI) / 180];

const curve = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const straight = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** 画面で出せない色は、いちばん近いところで切る。 */
export function toRgb([L, c, h]: Tone): Rgb {
  const [a, b] = [c * Math.cos(h), c * Math.sin(h)];
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return ([
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ] as Rgb).map((v) => curve(Math.min(1, Math.max(0, v)))) as Rgb;
}

export const rgbHex = (rgb: readonly number[]): string =>
  `#${rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;

export const toHex = (t: Tone): string => rgbHex(toRgb(t));

/** "#rrggbb" でなければ、灰色とみなす。 */
export function toTone(hex: string): Tone {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  const v = parseInt(m?.[1] ?? "808080", 16);
  const [r, g, b] = [v >> 16, (v >> 8) & 255, v & 255].map((q) => straight(q / 255)) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const n = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * n + 0.4505937099 * s;
  const z = 0.0259040371 * l + 0.7827717662 * n - 0.808675766 * s;
  return [0.2104542553 * l + 0.793617785 * n - 0.0040720468 * s, Math.hypot(a, z), Math.atan2(z, a)];
}

/** 並べた色のあいだをつないだ、`n` 段の色。 */
export function rampOf(stops: readonly Tone[], n: number): Rgb[] {
  return Array.from({ length: n }, (_, i) => {
    const x = (i / (n - 1)) * (stops.length - 1);
    const k = Math.min(stops.length - 2, Math.floor(x));
    const [from, to] = [stops[k]!, stops[k + 1]!];
    return toRgb(from.map((v, j) => v + (to[j]! - v) * (x - k)) as unknown as Tone);
  });
}
