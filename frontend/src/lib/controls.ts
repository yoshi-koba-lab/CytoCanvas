/**
 * 単染色のファイル名から、その色素を測る検出器を当てる。
 *
 * ★検出器の名前は装置ごとに違う（APC-Cy7-A / APC-Fire 750-A / FL6-A …）ので、
 *   「色素の呼び名 → 測る検出器の呼び名（あり得るもの全部）」で持ち、そのサンプルに
 *   実際にある列の名前とラベル（"FL6_APC_HLA-DR" など）から選ぶ。
 *   当たらなければ null（画面で選ぶ）。
 */
import type { ChannelMeta, SampleMeta } from "../api/types.ts";

/**
 * 色素の書き方 → 検出器の書き方（優先順）。"-" は区切り（空白・記号・無し）のどれでもよい。
 */
const DYES: [string, string][] = [
  ["apc-fire-810", "apc-fire-810"],
  // ★APC-Fire 750 を測るのは APC-Cy7 の検出器（APC-R700 ではない）
  [
    "apc-fire-750 apc-cy-7 apc-h-7 apc-ef-780 apc-efluor-780 apc-vio-770",
    "apc-fire-750 apc-cy-7 apc-h-7 apc-alexa-750 apc-a-750 apc-ef-780",
  ],
  [
    "apc-r-700 apc-fire-700 alexa-700 af-700 a-700",
    "apc-r-700 alexa-700 af-700 apc-alexa-700 apc-a-700",
  ],
  ["percp-ef-710 percp-efluor-710", "percp-ef-710 percp-efluor-710 percp-cy-5-5 percp"],
  ["percp-cy-5-5 percp-cy-5 percp", "percp-cy-5-5 percp percp-ef-710 bb-700"],
  ["bb-700", "bb-700 percp-cy-5-5 percp"],
  ["pe-cy-7 pe-vio-770", "pe-cy-7 pe-vio-770"],
  ["pe-cy-5-5", "pe-cy-5-5 pe-cy-5"],
  ["pe-cy-5", "pe-cy-5 pe-cy-5-5"],
  [
    "pe-cf-594 pe-texas-red pe-dazzle-594 pe-dazzle",
    "pe-cf-594 pe-texas-red pe-dazzle-594 pe-dazzle texas-red",
  ],
  ["alexa-488 af-488 a-488 fitc gfp bb-515 cfse", "alexa-488 af-488 fitc gfp bb-515 cfse"],
  [
    "alexa-594 af-594 texas-red mcherry",
    "alexa-594 mcherry texas-red pe-texas-red pe-cf-594 pe-dazzle-594 pe-dazzle",
  ],
  ["alexa-647 af-647 a-647 apc", "apc alexa-647 af-647"],
  ["td-tomato dsred", "td-tomato dsred pe"],
  ["bv-786 bv-785", "bv-786 bv-785"],
  ["bv-750", "bv-750 bv-786 bv-785"],
  ["bv-711", "bv-711"],
  ["bv-650", "bv-650"],
  ["bv-605", "bv-605 qdot-605"],
  ["bv-570", "bv-570"],
  ["bv-510 v-500-c v-500 amcyan", "bv-510 v-500-c v-500 amcyan"],
  ["bv-480", "bv-480 bv-510"],
  [
    "bv-421 v-450 pacific-blue efluor-450 ef-450 pac-blue",
    "bv-421 v-450 pacific-blue efluor-450 pac-blue dapi",
  ],
  ["dapi hoechst", "dapi hoechst bv-421 v-450 pacific-blue"],
  ["buv-805", "buv-805"],
  ["buv-737", "buv-737"],
  ["buv-661", "buv-661"],
  ["buv-615", "buv-615"],
  ["buv-563", "buv-563"],
  ["buv-496", "buv-496"],
  ["buv-395", "buv-395"],
  ["7-aad", "7-aad percp-cy-5-5 percp"],
  ["propidium-iodide pi", "pi propidium-iodide pe-texas-red pe-dazzle pe"],
  ["pe", "pe"],
];

/** 長い書き方 → 省いた書き方。 */
const SHORT: [RegExp, string][] = [
  [/brilliant[\s_-]*ultra[\s_-]*violet/gi, "BUV"],
  [/brilliant[\s_-]*violet/gi, "BV"],
  [/brilliant[\s_-]*blue/gi, "BB"],
  [/alexa[\s_-]*fluor/gi, "Alexa"],
];

/**
 * 書き方1つを探す式。
 * ★2文字のもの（PE・PI）は、ほかの語の途中にも現れる（"Specimen"）。前後が字でないか、
 *   "CD8PE" のように小文字の後に大文字で始まるときだけ当てる。
 */
function patternOf(word: string): RegExp {
  if (word.length <= 2) {
    const up = word.toUpperCase();
    return new RegExp(`(?<![A-Za-z])(?:${up}|${word})(?![A-Za-z])|(?<=[a-z])${up}(?![A-Za-z])`);
  }
  const parts = word.split("-");
  const end = /\d$/.test(word) ? "(?!\\d)" : "";
  return new RegExp(parts.join("[^A-Za-z0-9]{0,2}") + end, "i");
}

/** 知っている書き方の全部。長いものから探す（"APC-Cy7" を "APC" と読まない）。 */
const WORDS = [...new Set(DYES.flatMap(([a, b]) => `${a} ${b}`.split(" ")))]
  .sort((a, b) => b.length - a.length)
  .map((word) => ({ word, re: patternOf(word) }));

/** 文の中にある色素の書き方（DYES の形）。 */
function dyesIn(text: string): Set<string> {
  let rest = text;
  for (const [re, to] of SHORT) rest = rest.replace(re, to);
  const out = new Set<string>();
  for (const { word, re } of WORDS) {
    if (!re.test(rest)) continue;
    out.add(word);
    rest = rest.replace(new RegExp(re.source, `${re.flags}g`), " | ");
  }
  return out;
}

const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export const tubeName = (s: SampleMeta): string =>
  s.tube_name ?? s.path.split("/").pop()?.replace(/\.(fcs|lmd)$/i, "") ?? s.sample_id;

/** 補正の対象になる列（検出器ごとに1つ）。 */
export function detectorsOf(sample: SampleMeta | null | undefined): ChannelMeta[] {
  return (sample?.channels ?? []).filter((c) => c.is_fluor && c.main !== false);
}

const baseName = (c: ChannelMeta): string =>
  c.base ?? c.name.replace(/[-_ ](A|H|W|Area|Height|Width)$/i, "");

/** 列のラベルにある標的の名前（"FL6_APC_HLA-DR" → hladr）。 */
function markersIn(label: string): string[] {
  return label
    .split(/[_:;,&/\s]+/)
    .filter((w) => !dyesIn(w).size && !/^fl\d+$/i.test(w))
    .map(plain)
    .filter((w) => w.length >= 3 && /[a-z]/.test(w));
}

export function isUnstained(s: SampleMeta): boolean {
  const n = plain(tubeName(s));
  return (
    /unstain|nostain|notstain|autofluor/.test(n) ||
    /^(us|blank|af|neg|nega|negative)\d*$/.test(n) ||
    /未染色|無染色|染色なし/.test(tubeName(s))
  );
}

/** 単染色なら、その色素を測る検出器。多重染色や分からないものは null。 */
export function guessDetector(s: SampleMeta): string | null {
  const tube = tubeName(s);
  const det = detectorsOf(s).map((c) => {
    const label = c.stain && c.stain !== c.name ? c.stain : "";
    return { name: c.name, base: baseName(c), label, dyes: dyesIn(`${baseName(c)} | ${label}`) };
  });
  const only = (names: string[]) => (new Set(names).size === 1 ? names[0]! : null);

  // 色素の名前
  const found = dyesIn(tube);
  const byDye: string[] = [];
  for (const [words, to] of DYES) {
    if (!words.split(" ").some((w) => found.has(w))) continue;
    const key = to.split(" ").find((k) => det.some((d) => d.dyes.has(k)));
    if (key) byDye.push(det.find((d) => d.dyes.has(key))!.name);
  }
  if (byDye.length) return only(byDye);

  // 検出器の名前そのもの（"fl1" は "fl10" に当てない）
  const name = plain(tube);
  const hit = (word: string) => !!word && new RegExp(`${word}(?!\\d)`).test(name);
  const byBase = det
    .filter((d) => !dyesIn(d.base).size && hit(plain(d.base)))
    .map((d) => d.name);
  if (byBase.length) return only(byBase);

  // 染めたものの名前
  return only(det.filter((d) => markersIn(d.label).some(hit)).map((d) => d.name));
}

/** 対照としての役割。"" = 使わない / "unstained" = 未染色 / それ以外は検出器の名前。 */
export type Role = string;
export const UNSTAINED: Role = "unstained";

/**
 * 全サンプルの役割を決める。選んだもの → 書類に残っていたもの → 名前からの推定。
 * 未染色は1本だけ。
 */
export function rolesOf(
  samples: readonly SampleMeta[],
  picked: Readonly<Record<string, Role>>,
  saved: Readonly<Record<string, Role>> = {},
): Record<string, Role> {
  const known = (sid: string): Role | undefined => picked[sid] ?? saved[sid];
  let blank = samples.some((s) => known(s.sample_id) === UNSTAINED);
  const out: Record<string, Role> = {};
  for (const s of samples) {
    let role = known(s.sample_id);
    if (role === undefined) {
      if (s.duplicate_of) role = "";
      else if (isUnstained(s)) {
        role = blank ? "" : UNSTAINED;
        blank = true;
      } else role = guessDetector(s) ?? "";
    }
    out[s.sample_id] = role;
  }
  return out;
}
