/** プロットのデータ（サーバの応答を展開したもの）。画面と書き出しが同じ形を使う。 */
import type {
  ClusterSpot, FitResult, GridResponse, HeatResponse, HistogramResponse, PlateResponse,
} from "../api/types.ts";
import { decodeCounts, decodeRank } from "./decode.ts";
import { decodeClusters, decodeRelief } from "./relief/field.ts";
import type { Clusters, Field } from "./relief/field.ts";

export interface GridData {
  bins: number;
  xRange: [number, number];
  yRange: [number, number];
  /** 細胞の数（1次元の添字は ix * bins + iy。iy は下から上）。 */
  counts: Uint16Array;
  /** 色の位置 0..1（密度の順位か、色にしたチャネルの値）。要るときだけ。 */
  rank: Float32Array | null;
  /** 色にしたのがクラスタの番号のとき、それぞれの真ん中。 */
  clusters?: ClusterSpot[];
  nEvents: number;
  /** 軸の範囲に入っているイベント数（外のものは端のビンに寄せて数えてある）。 */
  nInRange: number;
  /** 軸の上限を超えた割合（%）。[X, Y]。 */
  above?: [number, number];
  /** 立体に描くための高さ。 */
  relief?: Field;
  /** 種類ごとの細胞（粒にする）。 */
  cells?: Clusters;
}

export interface HistData {
  bins: number;
  range: [number, number];
  counts: number[];
  above?: [number, number];
  fit?: FitResult;
}

/** 細胞を分けたプレート。ウェルの番号は 行 × cols + 列。 */
export interface PlateData {
  rows: number;
  cols: number;
  /** ウェルごとの、この集団の細胞の番号。 */
  events: number[][];
  /** ウェルごとの、分けた細胞の数（集団に入らないものも）。 */
  sorted: number[];
  /** ウェルごとの、チャネルの値の中央値（display）。細胞が無ければ null。 */
  values: (number | null)[];
  range: [number, number];
  above?: [number, number];
}

/** 重ねるもの1つぶん。 */
export interface LayerData {
  /** どれのデータか（store/plotRequest.ts の LayerView.id）。 */
  id: string;
  grid: GridData | null;
  hist: HistData | null;
}

export interface PlotData {
  grid: GridData | null;
  hist: HistData | null;
  plate?: PlateData | null;
  heat?: HeatResponse | null;
  loading: boolean;
  /** 取れなかった理由。 */
  err: string | null;
  /** このサンプルでは描けない理由（列が無い・閉じている、など）。 */
  note?: string | null;
  layers?: LayerData[];
  /** 格子の色（rank）が、密度ではなくこのチャネルの値。 */
  colored?: string;
  /** 細胞の種類（grid.cells の kind）の 1 番からのゲート。 */
  kinds?: readonly string[];
}

/** 描いている細胞の数。 */
export const countOf = (d: Pick<PlotData, "grid" | "hist" | "plate" | "heat"> | undefined): number | null =>
  d?.grid?.nEvents ?? d?.hist?.counts.reduce((a, b) => a + b, 0)
  ?? d?.plate?.events.reduce((a, e) => a + e.length, 0) ?? d?.heat?.n ?? null;

/** base64+zlib の展開が非同期なので Promise になる。 */
export async function decodeGrid(res: GridResponse): Promise<GridData> {
  const [rank, counts, relief, cells] = await Promise.all([
    res.rank ? decodeRank(res.rank) : null, decodeCounts(res.grid),
    res.relief ? decodeRelief(res.relief, res.bins) : null, res.cells ? decodeClusters(res.cells) : null,
  ]);
  return {
    bins: res.bins,
    xRange: res.x_range,
    yRange: res.y_range,
    rank,
    counts,
    nEvents: res.n_events,
    nInRange: res.n_in_range ?? res.n_events,
    ...(res.clusters ? { clusters: res.clusters } : {}),
    above: [res.x?.off?.[1] ?? 0, res.y?.off?.[1] ?? 0],
    ...(relief ? { relief } : {}),
    ...(cells ? { cells } : {}),
  };
}

export function toHistData(res: HistogramResponse): HistData {
  return {
    bins: res.bins,
    range: res.range,
    counts: res.counts ?? [],
    above: [res.off?.[1] ?? 0, 0],
    ...(res.fit ? { fit: res.fit } : {}),
  };
}

export function toPlateData({ counts, events, off, ...res }: PlateResponse): PlateData {
  let at = 0;
  return {
    ...res,
    events: counts.map((n) => events.slice(at, (at += n))),
    above: [off?.[1] ?? 0, 0],
  };
}
