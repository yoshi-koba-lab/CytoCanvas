/**
 * 共有仕様（shared/*.json）の読み口。
 *
 * ★正本は **shared/axis-ticks.json** と **shared/page-layout.json**。
 *   backend/api/axis.py と backend/api/export_page.py が同じファイルを読む。
 *   どちらの側にも段階列・版面定数・焼き込む文言を書き写さないこと
 *   （片方だけ直して画面と書き出しがずれる、というのがこれを作った理由）。
 *
 * ★ここは **形を合わせるだけ**の薄い層。値の判断はしない。
 *   正本の JSON は「サーバ実装に素直な形」（`step_ladder` / `pad.left` /
 *   `annotation.stats_pct_parent`）で書かれているので、フロントで既に使って
 *   いる呼び名へ写し替える。値の追加・既定値の補完はここでは**しない**
 *   （静かに食い違う余地を作らないため。欠けているなら JSON を直す）。
 *
 * ★`tile.height` だけは JSON に持たせず**ここで導出する**。
 *   高さ = 幅 − 左余白 − 右余白 + 上余白 + 下余白 とすると、プロット枠が
 *   ちょうど正方形になる。数値で持つと片方だけ直したときに正方形でなくなる
 *   （実際、クライアントが 300、サーバが 316 を既定にしていて、書き出した
 *   PNG だけプロットが 254×225 に潰れていた）。
 */
import TICKS from "../../../shared/axis-ticks.json";
import PAGE_SPEC from "../../../shared/page-layout.json";

/** 10^k の倍数と、それを副目盛り（ラベルなし）にするか。 */
export interface DecadeMultiplier {
  mult: number;
  minor: boolean;
}

const decadeMultipliers: DecadeMultiplier[] = [
  ...TICKS.biexp.major_multipliers.map((m) => ({ mult: m, minor: false })),
  ...TICKS.biexp.minor_multipliers.map((m) => ({
    mult: m,
    minor: !TICKS.biexp.label_minor,
  })),
].sort((a, b) => a.mult - b.mult);

/** 軸目盛り。backend/api/axis.py と同じ値。 */
export const axis_ticks = {
  linear: {
    steps: TICKS.step_ladder,
    target: TICKS.target_ticks,
    /** ラベル同士の最小間隔（軸長に対する比）。近すぎるラベルだけ消す。 */
    minLabelGap: TICKS.linear.min_label_gap,
  },
  decade: {
    multipliers: decadeMultipliers,
    /** 0 は間引かない（負イベントがあるので位置が見えないと軸が読めない）。 */
    zeroTick: TICKS.biexp.zero_tick,
    /** 目盛り線同士の最小間隔（軸長に対する比）。★画素ではない。 */
    minTickGap: TICKS.biexp.min_tick_gap,
    minLabelGap: TICKS.biexp.min_label_gap,
    label: {
      superscript_from: TICKS.biexp.superscript_from_decade,
      superscript_digits: TICKS.biexp.superscript_digits,
      superscript_minus: TICKS.biexp.superscript_minus,
    },
  },
  label: TICKS.label,
} as const;

const pad = PAGE_SPEC.pad;
const tile = PAGE_SPEC.tile;

/** 版面。backend/api/export_page.py と同じ値。 */
export const page_layout = {
  pad_left: pad.left,
  pad_right: pad.right,
  pad_top: pad.top,
  pad_bottom: pad.bottom,
  subtitle_h: pad.subtitle_h,
  gap: tile.gap,
  margin: tile.margin,
  min_tile_px: tile.min_side,
  min_plot_px: tile.min_plot_side,
  plot_square: tile.square_plot,
  tile: {
    width: tile.width,
    // ★導出値（上のコメント参照）。副題がある版は呼び出し側で subtitle_h を足す。
    height: tile.width - pad.left - pad.right + pad.top + pad.bottom,
  },
  font_size: PAGE_SPEC.font,
} as const;

const ann = PAGE_SPEC.annotation;

/** プロットに焼く文字。サーバと1文字も違えない。 */
export const annotations = {
  pct_decimals: ann.pct_decimals,
  thousands_separator: ann.thousands_separator,
  stats_n: ann.stats_n,
  stats_pct_of: ann.stats_pct_parent,
  gate_label: ann.gate_label,
  gate_label_no_pct: ann.gate_label_no_pct,
  parent_root_name: ann.root_parent_name,
  parent_unknown_name: ann.unknown_parent_name,
} as const;

/** 旧 shared/render-spec.json と同じ形（読み替えを1箇所に閉じ込める）。 */
const RENDER_SPEC = { axis_ticks, page_layout, annotations } as const;
export default RENDER_SPEC;
