/**
 * 軸の種類（リニア / Log / biexponential …）の名前と、列ごとのはじめの決め方。
 * ★はじめの軸を決めるのはサーバ（backend/core/axes.py）。ここの名前での判定は、それが無いときの代わり。
 */
import type { DisplaySpec } from "../api/types.ts";
import { poolAxes, specKey } from "./channels.ts";
import type { HasChannels } from "./channels.ts";

/** T=$PnR=262144。262143 ではない。 */
export const DEFAULT_T = 262144;

export const DEFAULT_SPEC: DisplaySpec = { type: "linear", T: DEFAULT_T };

// ---------------------------------------------------------------------------
// 読み込み直後の既定の表示変換（★ユーザ指定の規則: 散乱と時間はリニア、蛍光は Log）
//
// 目盛りの上限と桁数は装置ごとに違うので、サーバがサンプルを開いたときに決める
// （backend/core/axes.py。channels[].axis に付いてくる）。ここの名前による判定は、
// それが無いときの代わり。
// ★log の副作用（必ず画面に出すこと）:
//   log10 は 0 以下を描けない。さらに軸下端は T/10^M = 262144/10^4.5 = 8.29 なので、
//   **8.29 未満の小さい正値も軸外**になる。このパネルの蛍光chは 9.9〜18.1% が
//   負値で、Alexa 488-A では合計 16.2% が軸外という実測がある。
//   黙って軸下端に積み上がると気づけないので、チャネル一覧に割合を出す。
// ---------------------------------------------------------------------------

/**
 * リニアにするチャネル名の接頭辞（大小文字を問わない）。
 * ★LIGHTLOSS / WAVEFORMPRESENT は BD FACSDiscover S8 / A8 の列（透過光と、画像の有無 0/1）。
 */
const LINEAR_CHANNEL_PREFIXES = [
  "FSC", "SSC", "BSC", "TIME", "LIGHTLOSS", "WAVEFORMPRESENT",
] as const;

/**
 * S8 / A8 の画像の特徴量のうち、既定でリニアにするもの（形・位置・比）。
 * ★強度（Total Intensity / Max Intensity）は蛍光と同じく Log のまま。
 *   名前の形は "Eccentricity (SSC (Imaging))" のように「特徴量 (チャネル)」。
 */
const LINEAR_IMAGE_FEATURE_RE =
  /^(Size|Long Axis Moment|Short Axis Moment|Radial Moment|Center of Mass \([XY]\)|Eccentricity|Diffusivity|Delta CoM|Correlation) \(/i;

/** その名前が「既定でリニア」か（FSC-A / ssc-w / BSC-H / Time / S8 の形の特徴量など）。 */
export function isLinearChannelName(channelName: string | null | undefined): boolean {
  const raw = String(channelName ?? "").trim();
  const n = raw.toUpperCase();
  if (!n) return false;
  return LINEAR_CHANNEL_PREFIXES.some((p) => n.startsWith(p)) || LINEAR_IMAGE_FEATURE_RE.test(raw);
}

/** 読み込み直後にそのチャネルへ当てる表示変換の種類。 */
export function defaultDisplayType(
  channelName: string | null | undefined,
): "linear" | "log" {
  return isLinearChannelName(channelName) ? "linear" : "log";
}

/**
 * 読み込み直後の既定 spec。
 * ★第2引数（is_fluor）は互換のために残してあるが **見ない**。種類は名前だけで決まる
 *   （FSC/SSC/BSC/Time = リニア、それ以外 = Log）。
 */
export function defaultSpecFor(
  channelName: string | null,
  _isFluor?: boolean,
  T: number = DEFAULT_T,
): DisplaySpec {
  if (!channelName) return { type: "linear", T };
  return specOfType(defaultDisplayType(channelName), { type: "linear", T });
}

// ---------------------------------------------------------------------------
// 表示変換（軸スケール）の選択肢
//
// ★ユーザの語彙は **リニア / Log / biexponential**。実装上の logicle が
//   biexponential なので、画面ではその名前で出す（FlowJo と同じ呼び方）。
//   asinh / hyperlog は残すが主役ではない。
// ---------------------------------------------------------------------------
export const SCALE_TYPES: DisplaySpec["type"][] = [
  "linear",
  "log",
  "logicle",
  "asinh",
];

/** セレクトに出す名前（広いとき）。 */
export const SCALE_LABEL: Record<string, string> = {
  linear: "リニア",
  log: "Log",
  logicle: "biexponential",
  asinh: "asinh",
  hyperlog: "hyperlog",
};

/** セレクトに出す名前（小さいタイル用に詰めたもの）。 */
export const SCALE_LABEL_SHORT: Record<string, string> = {
  linear: "リニア",
  log: "Log",
  logicle: "Bi-exp",
  asinh: "asinh",
  hyperlog: "hyperlog",
};

/**
 * 変換の種類だけを差し替えた spec を作る（build_transform に渡す形）。
 * ★画面から変えるときは store/axes.ts の setAxisType（0 付近の幅をデータに合わせる）。
 */
export function specOfType(
  type: DisplaySpec["type"],
  cur?: DisplaySpec | null,
  /** そのチャネルの既定の軸。桁数（M）は装置ごとに違うので、これに合わせる。 */
  base?: DisplaySpec | null,
): DisplaySpec {
  const T = Number((cur as { T?: number } | null | undefined)?.T) || DEFAULT_T;
  const M = Math.max(4.5, base?.type === "log" ? base.M : 0);
  if (type === "logicle" || type === "hyperlog") {
    const W = cur && (cur.type === "logicle" || cur.type === "hyperlog") ? cur.W : 0.5;
    return { type, T, W, M, A: 0 };
  }
  if (type === "asinh") {
    const cof = cur && cur.type === "asinh" ? cur.cofactor : undefined;
    return { type, T, cofactor: cof ?? 150 };
  }
  if (type === "log") return { type, T, M };
  return { type: "linear", T };
}

/**
 * 足りないチャネルに既定の表示変換を補う（全サンプルが収まる軸）。
 * `specs` にあるものはそのまま使う。ただし `before`（足す前から開いていたサンプル）の
 * 既定のままだったチャネルは、足したサンプルも収まるように決め直す。
 */
export function withDefaultSpecs(
  specs: Record<string, DisplaySpec> | null | undefined,
  samples: readonly HasChannels[],
  before: readonly HasChannels[] = [],
): Record<string, DisplaySpec> {
  const out: Record<string, DisplaySpec> = { ...(specs ?? {}) };
  const old = before.length ? poolAxes(before) : {};
  for (const [ch, spec] of Object.entries(poolAxes([...before, ...samples]))) {
    const cur = out[ch];
    if (!cur || (old[ch] && specKey(cur) === specKey(old[ch]))) out[ch] = spec;
  }
  for (const s of samples) {
    for (const c of s.channels ?? []) {
      if (!c.name || out[c.name]) continue;
      const T = Number(c.pnr);
      out[c.name] = defaultSpecFor(c.name, undefined, Number.isFinite(T) && T > 0 ? T : DEFAULT_T);
    }
  }
  return out;
}
