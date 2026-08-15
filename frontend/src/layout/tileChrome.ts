/**
 * タイル1枚の「枠」の寸法と、幅 → 高さの換算。
 *
 * ★PlotView（描く側）と LayoutView（grid の行の高さを決める側）が
 *   **同じ数字**を見るための1本化。ここが分かれていたせいで
 *   「選択中のタイルだけプロットが 47px 小さい」が起きた
 *   （選択したタイルにだけ入るゲートのパレット段を、行の高さの計算が
 *   勘定していなかった）。
 * ★React に依存しない純関数だけを置く（vitest の node 環境で直接テストする）。
 */
import { MAX_TILE_H, MIN_TILE_H } from "../store/layout.ts";

/**
 * 小さいタイル用の余白（px）。軸ラベル・目盛が潰れない最小限。
 * ★プロットは正方形なので「タイル幅 → 正方形の一辺 → タイル高さ」を
 *   決めるのに、上下左右の余白がいくつ要るかを知る必要がある。
 */
export const MARGIN_COMPACT = { left: 42, right: 8, top: 8, bottom: 30 };

/**
 * compact のときの Y 軸コントロール帯の幅（px）。
 * ★右端 13px は **最大値バー（レール）** の場所。残り（70-2-13 = 55px）が
 *   最小・最大の数値欄。狭めると "440015" が "40015" に見える文字切れが戻る。
 * ★変換セレクト・固・全を 90° 回したので、**回った小物はもう帯の幅を
 *   決めていない**（回転後は 18〜42px しか要らない）。それでも 70 のままなのは
 *   幅を決めているのが数値欄（55px）だから。ここを詰めるには数値欄を
 *   縮めるしかなく、それは文字切れに直結するのでやらない。
 */
export const AXIS_SIDE_W_COMPACT = 70;

/**
 * 単独表示のときの Y 軸コントロール帯の幅（px）。同じく右端 14px がバー。
 *
 * ★92 → 80 → **58**。段階を踏んで詰めてきた:
 *   - 92 のときは縦積みの変換セレクト（"biexponential" = 76px）が幅を決めていた
 *     → 90° 回して 20px にした（80）。
 *   - 80 のときは **最小/最大の数値欄（62px）** が幅を決めていた
 *     → これも 90° 回した（要望:「Y軸の上限下限の数字は縦に表示して」）。
 *   いま幅を決めているのは中段の [固][全]（回した 20px を横に2つ = 42px 実測）。
 *   58 = 左2 + 42 + レール14。**合わせて 92 → 58 でプロットが 34px 広くなる。**
 * ★単独表示では数値欄を**常に回す**（軸が短すぎて縦に収まらなくても回したまま
 *   にする）。回さずに横書きへ落とすと、この幅では "440015" が "40015" に
 *   見える文字切れが起きるため。compact（タイル）は逆に、収まらないときは
 *   横書きへ落とすので {@link AXIS_SIDE_W_COMPACT} は 70 のまま。
 */
export const AXIS_SIDE_W = 58;

/**
 * ゲートのツールパレット段の高さ（px, compact）。
 *
 * ★**選択の有無にかかわらず常に確保する**。パレットは選択中のタイルにしか
 *   出ないので、出た段だけプロットが縮む（実測 47px）。全タイルを同じ
 *   大きさに揃えるほうが、選択でプロットの大きさが変わるより良い、という判断。
 * ★styles.css の `.plotview.compact > .gate-palette-slot { min-height }` と
 *   必ず同じ値にすること。
 */
export const GATE_PALETTE_H_COMPACT = 47;

/**
 * タイルの「中身」の実測値（px）。行の高さを幅から決めるのに要る。
 * ★1枚目のタイルを測って埋める。まだ DOM が無いときは {@link DEFAULT_CHROME}。
 */
export interface TileChrome {
  /** Y 軸コントロールの帯の幅。 */
  side: number;
  /** X 軸コントロールの段の高さ。 */
  axisX: number;
  /** 見出しの段の高さ。 */
  head: number;
  /** サンプル・母集団・種別のセレクトの段の高さ。 */
  cfg: number;
  /** ゲートのパレット段の高さ（★選択していないタイルでも確保する）。 */
  pal: number;
}

export const DEFAULT_CHROME: TileChrome = {
  side: AXIS_SIDE_W_COMPACT,
  axisX: 46,
  head: 25,
  cfg: 26,
  pal: GATE_PALETTE_H_COMPACT,
};

/**
 * タイル幅 → タイルの高さ（px）。
 *
 * ★プロット（軸の内側）は**常に正方形**なので、幅が決まれば高さは一意に決まる:
 *     一辺 = タイル幅 - 枠 - Y軸コントロール帯 - 左右の余白
 *     高さ = 一辺 + 上下の余白 + X軸コントロール + 見出し + 設定行 + パレット段
 *   CSS の `aspect-ratio` に任せると、軸コントロールの段が grid の行に
 *   数えられず overflow:hidden で切れた（Chrome で実測）ので自分で計算する。
 * ★つまみのドラッグ中もこの式で高さを追従させる（＝縦横比が保たれる）。
 * ★パレット段（c.pal）は **常に**足す。選択したタイルにだけ足すと、
 *   選んだ1枚だけプロットが小さくなる（旧不具合）。
 */
export function tileHeightFor(tileW: number, c: TileChrome): number {
  const square = tilePlotSide(tileW, c);
  const need =
    square +
    MARGIN_COMPACT.top +
    MARGIN_COMPACT.bottom +
    c.axisX +
    c.head +
    c.cfg +
    c.pal +
    // ★タイル自身の枠（上下 1px ずつ）。幅の側では引いてあるのに高さの側で
    //   足していなかったので、プロットが幅から出る正方形より 2px 低かった
    //   （実測 218 のはずが 216）。
    2;
  return Math.round(Math.max(MIN_TILE_H, Math.min(MAX_TILE_H, need)));
}

/**
 * その幅・枠のときにプロット（軸の内側）が何 px 角になるか。
 * ★tileHeightFor と**同じ式**から出す。テストで「選択の有無で変わらない」
 *   ことを縛るために切り出してある。
 */
export function tilePlotSide(tileW: number, c: TileChrome): number {
  return tileW - 2 - c.side - MARGIN_COMPACT.left - MARGIN_COMPACT.right;
}
