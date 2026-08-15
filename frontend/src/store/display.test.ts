/**
 * 軸レンジの固定/自動（store/display.ts）。
 *
 * ★ここが壊れると「固定にしたのにサンプルを変えたら軸が動く」という
 *   要件そのもののバグになる。以下を固定する:
 *     - 既定が fixed であること
 *     - fixed のとき、サンプルを変えてもレンジ（と tick ラベル）が不変であること
 *     - auto のとき range:null がリクエストに乗ること
 *     - チャネルを往復したとき固定値が復活すること
 *     - 表示変換を変えたら fixed のまま新しい全範囲になること
 *     - min>=max などの不正入力を弾くこと
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_T,
  MIN_RANGE_FRAC,
  axisInputLimits,
  axisKnobFrac,
  axisMaxAfterDrag,
  axisMaxDisplayLimit,
  axisRangeAfterDrag,
  buildAxisRequest,
  displayRangeToData,
  editedDataRange,
  fallbackDisplayRange,
  formatDataValue,
  resolveDisplayRange,
  specOfType,
  useDisplayStore,
  SCALE_LABEL,
  SCALE_LABEL_SHORT,
  SCALE_TYPES,
} from "./display.ts";
import type { DisplaySpec, GridRequest } from "../api/types.ts";
import { ticksForDisplayRange } from "../render/axis.ts";
import type { AxisSpec } from "../render/axis.ts";

const LINEAR: DisplaySpec = { type: "linear", T: DEFAULT_T };
const LOGICLE: DisplaySpec = { type: "logicle", T: DEFAULT_T, W: 0.5, M: 4.5, A: 0 };
/** 実データ（experiment_001 の APC-A）でサーバが返す W。丸めの境界がここで出る。 */
const APC_A: DisplaySpec = { type: "logicle", T: DEFAULT_T, W: 0.3546, M: 4.5, A: 0 };

/** 起動時の既定値（テストごとに戻す）。 */
const INITIAL_PLOT = { ...useDisplayStore.getState().plot };

function reset() {
  useDisplayStore.setState({
    plot: { ...INITIAL_PLOT },
    specs: {},
    suggestions: {},
    fixedRanges: {},
  });
}

/**
 * PlotView / LayoutView がサーバへ投げるリクエストの組み立て（同じ関数を使う）。
 * ★軸の部分に sampleId が一切入らないことがこのテストの主眼。
 */
function gridRequestFor(sampleId: string): GridRequest {
  const s = useDisplayStore.getState();
  return {
    sample_id: sampleId,
    x: buildAxisRequest({
      channel: s.plot.xChannel!,
      spec: s.specFor(s.plot.xChannel),
      mode: s.plot.xRangeMode,
      fixed: s.fixedRanges,
    }),
    y: buildAxisRequest({
      channel: s.plot.yChannel!,
      spec: s.specFor(s.plot.yChannel),
      mode: s.plot.yRangeMode,
      fixed: s.fixedRanges,
    }),
    gate_id: null,
  };
}

function tickLabels(spec: DisplaySpec, range: [number, number]): string[] {
  return ticksForDisplayRange(spec as AxisSpec, range[0], range[1], 520).map((t) => t.label);
}

/**
 * 「最小・最大の両方に打ち込んだ」を UI と同じ経路で作る。
 * ★入力の検証は {@link editedDataRange} 1本しかない（AxisControl もこれを呼ぶ）。
 *   数値を直接受ける別入口を作ると、丸めた文字列で起きるバグを取り逃す。
 */
function typed(
  spec: DisplaySpec,
  min: number | string,
  max: number | string,
): ReturnType<typeof editedDataRange> {
  return editedDataRange(spec, null, { min: String(min), max: String(max) });
}

beforeEach(() => {
  reset();
  useDisplayStore.getState().setAxisChannel("x", "APC-A");
  useDisplayStore.getState().setAxisChannel("y", "PE-A");
  useDisplayStore.getState().setSpec("APC-A", LOGICLE);
  useDisplayStore.getState().setSpec("PE-A", LOGICLE);
});

describe("既定は固定モード", () => {
  it("plot の既定が fixed（自動ではない）", () => {
    reset();
    expect(INITIAL_PLOT.xRangeMode).toBe("fixed");
    expect(INITIAL_PLOT.yRangeMode).toBe("fixed");
    expect(useDisplayStore.getState().plot.xRangeMode).toBe("fixed");
    expect(useDisplayStore.getState().plot.yRangeMode).toBe("fixed");
  });

  it("固定の初期値は fallbackDisplayRange（その場のサンプルから測らない）", () => {
    const r = useDisplayStore.getState().axisRangeFor("x");
    expect(r).toEqual(fallbackDisplayRange(LOGICLE));
    // linear と logicle で既定が違う（[0,1] 固定にしていない = 罠 T10）
    expect(fallbackDisplayRange(LINEAR)).not.toEqual(fallbackDisplayRange(LOGICLE));
  });

  it("チャネル未選択でも落ちない", () => {
    reset();
    expect(useDisplayStore.getState().axisRangeFor("x")).toEqual(
      fallbackDisplayRange(LINEAR),
    );
  });
});

describe("fixed: サンプルを変えても軸が動かない", () => {
  it("6本の単染色ぶんリクエストを作っても軸の指定が同一", () => {
    const samples = [
      "CD4APC",
      "CD8PE-Cy7",
      "CD19A488",
      "CD3APCFire750",
      "CD45PerCP-Cy5_5",
      "CD11bPerCP-Cy5_5",
    ];
    const reqs = samples.map(gridRequestFor);
    for (const r of reqs) {
      expect(r.x).toEqual(reqs[0].x);
      expect(r.y).toEqual(reqs[0].y);
      // 固定モードでは range が **実値**（null ではない）
      expect(r.x.range).toEqual(fallbackDisplayRange(LOGICLE));
      expect(r.x.range_space).toBe("display");
    }
    // sample_id だけが違う
    expect(new Set(reqs.map((r) => r.sample_id)).size).toBe(samples.length);
  });

  it("ユーザが固定値を入れた後もサンプルで動かない（tick ラベルが不変）", () => {
    // ★UI（AxisControl）と同じ経路: データ値 -> 検証 -> display space で固定
    const chk = typed(LOGICLE, -200, 50000);
    expect(chk.ok).toBe(true);
    expect(useDisplayStore.getState().setAxisRange("x", chk.range!)).toBe(true);
    const a = gridRequestFor("CD4APC");
    const b = gridRequestFor("CD11bPerCP-Cy5_5");
    expect(a.x).toEqual(b.x);
    expect(tickLabels(LOGICLE, a.x.range!)).toEqual(tickLabels(LOGICLE, b.x.range!));
  });

  it("固定値はサンプルを跨いで同じ = 単染色を重ねられる", () => {
    useDisplayStore.getState().setAxisRange("x", [0.2, 0.9]);
    expect(gridRequestFor("s1").x.range).toEqual([0.2, 0.9]);
    expect(gridRequestFor("s2").x.range).toEqual([0.2, 0.9]);
  });
});

describe("auto: サーバにサンプルごとに測らせる", () => {
  it("range:null がリクエストに乗る（軸ごとに独立）", () => {
    useDisplayStore.getState().setRangeMode("x", "auto");
    const r = gridRequestFor("CD4APC");
    expect(r.x.range).toBeNull();
    expect(r.x.range_space).toBe("display");
    // Y は固定のまま
    expect(r.y.range).toEqual(fallbackDisplayRange(LOGICLE));
  });

  it("固定値を入れてあっても auto なら null（サーバの実測が勝つ）", () => {
    useDisplayStore.getState().setAxisRange("x", [0.2, 0.9]);
    useDisplayStore.getState().setRangeMode("x", "auto");
    expect(gridRequestFor("s1").x.range).toBeNull();
  });

  it("自動だとサンプルごとに tick が変わる（＝固定テストが意味を持つ）", () => {
    // サーバが返す実測レンジの例。固定モードならこの2つは起こり得ない。
    expect(tickLabels(LOGICLE, [-0.06, 0.62])).not.toEqual(
      tickLabels(LOGICLE, [-0.02, 1.05]),
    );
  });
});

describe("固定値はチャネルごとに記憶する", () => {
  it("APC-A → PE-A → APC-A と戻すと前の設定が復活する", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisRange("x", [0.3, 0.8]);
    expect(st().axisRangeFor("x")).toEqual([0.3, 0.8]);

    st().setAxisChannel("x", "PE-A");
    // 別チャネルは自分の記憶（無ければ全範囲）
    expect(st().axisRangeFor("x")).toEqual(fallbackDisplayRange(LOGICLE));
    st().setAxisRange("x", [0.1, 0.4]);

    st().setAxisChannel("x", "APC-A");
    expect(st().axisRangeFor("x")).toEqual([0.3, 0.8]);
    st().setAxisChannel("x", "PE-A");
    expect(st().axisRangeFor("x")).toEqual([0.1, 0.4]);
  });

  it("X と Y が同じチャネルなら同じ固定値を見る", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisChannel("y", "APC-A");
    st().setAxisRange("x", [0.25, 0.75]);
    expect(st().axisRangeFor("y")).toEqual([0.25, 0.75]);
  });

  it("チャネルを変えてもモードは変わらない", () => {
    const st = () => useDisplayStore.getState();
    st().setRangeMode("x", "auto");
    st().setAxisChannel("x", "PE-A");
    expect(st().plot.xRangeMode).toBe("auto");
  });
});

describe("表示変換を変えたら fixed のまま新しい全範囲を採り直す", () => {
  it("setSpec: モードは fixed のまま、レンジは新しい変換の全範囲", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisRange("x", [0.3, 0.8]);
    st().setSpec("APC-A", LINEAR);
    expect(st().plot.xRangeMode).toBe("fixed"); // auto に落とさない
    expect(st().axisRangeFor("x")).toEqual(fallbackDisplayRange(LINEAR));
  });

  it("setSpecs: 差し替えたチャネルの古い固定値だけを捨てる", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisRange("x", [0.3, 0.8]);
    st().setAxisChannel("x", "PE-A");
    st().setAxisRange("x", [0.1, 0.4]);
    st().setSpecs({ "APC-A": LINEAR });
    expect(st().fixedRanges["APC-A"]).toBeUndefined();
    expect(st().fixedRanges["PE-A"]).toEqual([0.1, 0.4]);
  });

  it("auto の軸は変換を変えても auto のまま", () => {
    const st = () => useDisplayStore.getState();
    st().setRangeMode("x", "auto");
    st().setSpec("APC-A", LINEAR);
    expect(st().plot.xRangeMode).toBe("auto");
  });
});

describe("数値入力（データの値で入れる）", () => {
  it("min>=max を弾く", () => {
    expect(typed(LINEAR, 100, 100).ok).toBe(false);
    expect(typed(LINEAR, 500, 100).ok).toBe(false);
    expect(typed(LINEAR, 500, 100).reason).toMatch(/最小/);
  });

  it("非数値を弾く", () => {
    expect(typed(LINEAR, Number.NaN, 100).ok).toBe(false);
    expect(typed(LINEAR, 0, Number.POSITIVE_INFINITY).ok).toBe(false);
  });

  it("範囲外（$PnR を大きく超える値）を弾く", () => {
    const [lo, hi] = axisInputLimits(LINEAR);
    expect(hi).toBeGreaterThan(DEFAULT_T);
    expect(typed(LINEAR, 0, hi * 2).ok).toBe(false);
    expect(typed(LINEAR, lo * 2, 0).ok).toBe(false);
    // 実データの範囲（0〜262144 / -100）は通る
    expect(typed(LINEAR, 0, DEFAULT_T).ok).toBe(true);
    expect(typed(LOGICLE, -100, DEFAULT_T).ok).toBe(true);
  });

  it("「全体」の値をそのまま入れ直しても弾かれない（全範囲は必ず入力可能）", () => {
    // ★logicle の全範囲は inverse(1.05)=440015 で T を超える。ここを弾くと
    //   入力欄に出ている既定値を Enter しただけでエラーになる。
    for (const spec of [LINEAR, LOGICLE]) {
      const [a, b] = displayRangeToData(spec, fallbackDisplayRange(spec));
      const chk = typed(spec, a, b);
      expect(chk.ok).toBe(true);
      expect(chk.range![0]).toBeCloseTo(fallbackDisplayRange(spec)[0], 9);
      expect(chk.range![1]).toBeCloseTo(fallbackDisplayRange(spec)[1], 9);
    }
  });

  it("ストアの action も不正入力を弾いて状態を変えない", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisRange("x", [0.3, 0.8]);
    const bad = typed(LOGICLE, 1000, 10);
    expect(bad.ok).toBe(false);
    expect(bad.range).toBeUndefined(); // 変換値を返さない = 固定値は書き換わらない
    expect(st().axisRangeFor("x")).toEqual([0.3, 0.8]);
    expect(st().setAxisRange("x", [0.9, 0.2])).toBe(false);
    expect(st().axisRangeFor("x")).toEqual([0.3, 0.8]);
  });

  it("データ値 -> display space -> データ値 で戻る", () => {
    for (const spec of [LINEAR, LOGICLE]) {
      const chk = typed(spec, -100, 20000);
      expect(chk.ok).toBe(true);
      const [a, b] = displayRangeToData(spec, chk.range!);
      expect(a).toBeCloseTo(-100, 3);
      expect(b).toBeCloseTo(20000, 3);
    }
  });

  it("入力はデータの値で、内部は display space（同じ値ではない）", () => {
    const chk = typed(LOGICLE, 0, DEFAULT_T);
    expect(chk.range![0]).toBeGreaterThan(0); // logicle の 0 は 0.111 あたり
    expect(chk.range![0]).toBeLessThan(0.5);
    expect(chk.range![1]).toBeCloseTo(1, 6);
  });
});

/**
 * ★AxisControl が実際に通る経路（**入力欄に出ている丸めた文字列**）で確かめる。
 *   ここを float のまま試すと本物のバグが素通りする: logicle の全範囲の上端は
 *   440056.94 だが入力欄には "440057" と出るので、丸めた値を読み直す実装だと
 *   「全体」の直後に最小値だけ直せない（上限エラーで弾かれる）。
 */
describe("入力欄の丸めた表示を入れ直す（AxisControl と同じ経路）", () => {
  /** 入力欄に出る文字列（コンポーネントと同じ計算）。 */
  function shownText(spec: DisplaySpec, range: [number, number]): [string, string] {
    const [a, b] = displayRangeToData(spec, range);
    return [formatDataValue(a), formatDataValue(b)];
  }

  it("表示されている最大値をそのまま入れ直せる（丸め上がりでも弾かない）", () => {
    for (const spec of [LINEAR, LOGICLE, APC_A]) {
      const full = fallbackDisplayRange(spec);
      const [minText, maxText] = shownText(spec, full);
      expect(editedDataRange(spec, full, { max: maxText }).ok).toBe(true);
      expect(editedDataRange(spec, full, { min: minText }).ok).toBe(true);
      // エラー文に出す上限と、実際に通る上限が一致していること
      const lim = axisInputLimits(spec, null);
      expect(Number(maxText)).toBeLessThanOrEqual(lim[1]);
      expect(Number(minText)).toBeGreaterThanOrEqual(lim[0]);
    }
  });

  it("★実データの W では丸めで上限を超える（この取り違えが本物のバグだった）", () => {
    // /Volumes/DATA/experiment_001 の APC-A: サーバの suggest が返す W=0.3546。
    // inverse(1.05) = 440056.94 -> 入力欄には "440057" と出る。
    const full = fallbackDisplayRange(APC_A);
    const exact = displayRangeToData(APC_A, full)[1];
    const text = formatDataValue(exact);
    expect(Number(text)).toBeGreaterThan(exact); // 丸め上がりが起きている
    expect(editedDataRange(APC_A, full, { max: text }).ok).toBe(true);
    // 両方指定の入口でも同じこと（修正前はここで「入力できるのは…」と弾いていた）
    expect(typed(APC_A, -50, Number(text)).ok).toBe(true);
  });

  it("「全体」の直後に最小値だけ直せる（最大は全範囲のまま動かない）", () => {
    for (const spec of [LINEAR, LOGICLE]) {
      const full = fallbackDisplayRange(spec);
      const chk = editedDataRange(spec, full, { min: "-50" });
      expect(chk.ok).toBe(true);
      // 触っていない最大は **丸めを経由せず** 全範囲の値そのまま
      expect(chk.range![1]).toBe(full[1]);
      expect(chk.range![0]).toBeCloseTo(typed(spec, -50, 1)!.range![0], 12);
    }
  });

  it("自動の実測レンジ（全範囲より広い）でも片側だけ直せる", () => {
    // 自動は display 1.05 を超えることがある（データ値で 45 万超）
    const measured: [number, number] = [-0.112, 1.053];
    const [minText, maxText] = shownText(LOGICLE, measured);
    expect(Number(maxText)).toBeGreaterThan(axisInputLimits(LOGICLE, null)[1]);
    // 画面に出ている値を含める -> 片側編集も、そのままの入れ直しも通る
    expect(editedDataRange(LOGICLE, measured, { min: "0" }).ok).toBe(true);
    expect(editedDataRange(LOGICLE, measured, { min: minText, max: maxText }).ok).toBe(
      true,
    );
  });

  it("片側だけ直しても不正なら弾く（黙って壊さない）", () => {
    const full = fallbackDisplayRange(LOGICLE);
    // 最小 > 最大
    const over = editedDataRange(LOGICLE, full, { min: "999999" });
    expect(over.ok).toBe(false);
    expect(over.range).toBeUndefined();
    // 空欄
    expect(editedDataRange(LOGICLE, full, { max: "  " }).ok).toBe(false);
    // 数値でない
    expect(editedDataRange(LOGICLE, full, { max: "abc" }).ok).toBe(false);
    // 桁が現実的でない
    expect(editedDataRange(LOGICLE, full, { max: "9e9" }).ok).toBe(false);
    // 逆順（両方指定）
    expect(editedDataRange(LOGICLE, full, { min: "100", max: "10" }).reason).toMatch(
      /最小/,
    );
  });

  it("何も触らずに確定すると今の値がそのまま固定になる（丸めで動かない）", () => {
    const measured: [number, number] = [-0.0846613485317652, 0.6303010656993805];
    const chk = editedDataRange(LOGICLE, measured, {});
    expect(chk.ok).toBe(true);
    expect(chk.range).toEqual(measured); // 表示の丸めを経由しないので誤差ゼロ
  });
});

describe("ズームと全体", () => {
  it("ドラッグズームは固定値そのものを書き換える（fixed のまま）", () => {
    const st = () => useDisplayStore.getState();
    st().zoomAxes({ xRange: [0.4, 0.6], yRange: [0.1, 0.2] });
    expect(st().plot.xRangeMode).toBe("fixed");
    expect(st().axisRangeFor("x")).toEqual([0.4, 0.6]);
    expect(st().axisRangeFor("y")).toEqual([0.1, 0.2]);
    // サンプルを変えてもズーム後の範囲が保たれる
    expect(gridRequestFor("s9").x.range).toEqual([0.4, 0.6]);
  });

  it("auto の軸をドラッグすると「見えている範囲を焼いた」= fixed に落ちる", () => {
    const st = () => useDisplayStore.getState();
    st().setRangeMode("x", "auto");
    st().zoomAxes({ xRange: [0.4, 0.6] });
    expect(st().plot.xRangeMode).toBe("fixed");
    expect(st().axisRangeFor("x")).toEqual([0.4, 0.6]);
  });

  it("全体（resetAxisRange / resetZoom）は全範囲に戻し、固定モードにする", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisRange("x", [0.4, 0.6]);
    st().resetAxisRange("x");
    expect(st().axisRangeFor("x")).toEqual(fallbackDisplayRange(LOGICLE));

    st().setAxisRange("x", [0.4, 0.6]);
    st().setAxisRange("y", [0.4, 0.6]);
    st().setRangeMode("x", "auto");
    st().resetZoom();
    expect(st().plot.xRangeMode).toBe("fixed");
    expect(st().plot.yRangeMode).toBe("fixed");
    expect(st().axisRangeFor("x")).toEqual(fallbackDisplayRange(LOGICLE));
    expect(st().axisRangeFor("y")).toEqual(fallbackDisplayRange(LOGICLE));
  });
});

// ---------------------------------------------------------------------------
// 軸に沿ったバー（最大値のつまみ）
//
// ★要望そのもの: 「Y は上へ / X は右へで最大値が大きく」。向きを逆にしたら
//   ここが落ちる。呼び出し側（AxisControl）は **大きくする向きを正**にした
//   画素数を渡す約束なので、ここでは符号だけを見ればよい。
// ---------------------------------------------------------------------------
describe("軸バーで最大値を動かす（axisMaxAfterDrag）", () => {
  /** 拡大していない状態から少しだけ縮めた区間（上下に余裕がある）。 */
  const HALF: [number, number] = [0, 0.5];
  const L = 400;

  it("動かさなければ何も変わらない", () => {
    expect(axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: 0, lengthPx: L })).toBe(
      0.5,
    );
  });

  it("正の向き（Y は上 / X は右）で最大値が大きくなる", () => {
    const v = axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: 40, lengthPx: L });
    expect(v).toBeGreaterThan(0.5);
  });

  it("負の向き（Y は下 / X は左）で最大値が小さくなる", () => {
    const v = axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: -40, lengthPx: L });
    expect(v).toBeLessThan(0.5);
    expect(v).toBeGreaterThan(HALF[0]);
  });

  it("バー1本ぶん動かすと幅がちょうど2倍（1px = 軸の1px）", () => {
    // ★この写像が「掴んだ位置に目盛が追従する」の実体。
    const v = axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: L, lengthPx: L });
    expect(v).toBeCloseTo(1.0, 12);
  });

  it("半分だけ動かせば幅は 1.5 倍（線形に効く）", () => {
    const v = axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: L / 2, lengthPx: L });
    expect(v).toBeCloseTo(0.75, 12);
  });

  it("非線形軸（biexponential）も display space で線形に効く", () => {
    const start: [number, number] = [0.1, 0.6];
    const v = axisMaxAfterDrag({ spec: LOGICLE, start, deltaPx: L / 2, lengthPx: L });
    // 幅 0.5 の半分 = 0.25 増える（データ値ではなく display space で線形）
    expect(v).toBeCloseTo(0.85, 12);
    // データ値に直すと非線形（= 目盛と同じ動き）
    const [, hiData] = displayRangeToData(LOGICLE, [start[0], v]);
    expect(hiData).toBeGreaterThan(displayRangeToData(LOGICLE, start)[1]);
  });

  it("最小値を下回らない（下限で止まる）", () => {
    // バー1本ぶん下へ = 幅ゼロを通り越す量。下限で止まること。
    const v = axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: -L, lengthPx: L });
    expect(v).toBeGreaterThan(HALF[0]);
    expect(v).toBeCloseTo(HALF[0] + 0.5 * MIN_RANGE_FRAC, 12);
    // さらに引っ張っても同じところで止まる（暴走しない）
    const v2 = axisMaxAfterDrag({
      spec: LINEAR,
      start: HALF,
      deltaPx: -L * 100,
      lengthPx: L,
    });
    expect(v2).toBe(v);
  });

  it("上限は数値入力欄が受け付ける上限と同じ（バーと欄で辻褄が合う）", () => {
    const cap = axisMaxDisplayLimit(LINEAR, HALF);
    const v = axisMaxAfterDrag({
      spec: LINEAR,
      start: HALF,
      deltaPx: L * 100,
      lengthPx: L,
    });
    expect(v).toBeCloseTo(cap, 12);
    // ★止まった値をそのまま欄に入れ直せること（弾かれたら不整合）
    const [, hiData] = displayRangeToData(LINEAR, [HALF[0], v]);
    const [, hiLimit] = axisInputLimits(LINEAR, displayRangeToData(LINEAR, HALF));
    expect(hiData).toBeLessThanOrEqual(hiLimit + 1e-6);
  });

  it("全範囲まで戻せる（全範囲から縮めた後に上げ切る）", () => {
    const full = fallbackDisplayRange(LOGICLE);
    const zoomed: [number, number] = [full[0], 0.3];
    const v = axisMaxAfterDrag({
      spec: LOGICLE,
      start: zoomed,
      deltaPx: L * 100,
      lengthPx: L,
    });
    expect(v).toBeGreaterThanOrEqual(full[1] - 1e-9);
  });

  it("長さ 0（まだ描かれていない）なら動かさない", () => {
    expect(axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: 99, lengthPx: 0 })).toBe(
      0.5,
    );
    expect(
      axisMaxAfterDrag({ spec: LINEAR, start: HALF, deltaPx: 99, lengthPx: NaN }),
    ).toBe(0.5);
  });

  it("壊れた区間（min>=max）はそのまま返す（黙って変な値を作らない）", () => {
    expect(
      axisMaxAfterDrag({ spec: LINEAR, start: [0.5, 0.5], deltaPx: 10, lengthPx: L }),
    ).toBe(0.5);
    expect(
      axisMaxAfterDrag({ spec: LINEAR, start: [0.9, 0.2], deltaPx: 10, lengthPx: L }),
    ).toBe(0.2);
  });

  it("axisRangeAfterDrag は最小値を動かさない", () => {
    const r = axisRangeAfterDrag({
      spec: LINEAR,
      start: HALF,
      deltaPx: 100,
      lengthPx: L,
    });
    expect(r[0]).toBe(HALF[0]);
    expect(r[1]).toBeGreaterThan(HALF[1]);
  });

  /*
   * ★独立検証（.run/axis_bar_check/v）で見つかった穴。
   *   下限は「掴んだときの幅の 2%」という**相対**値なので、潰す操作を
   *   繰り返すと 2% の 2% の… と際限なく狭くなる。実際に biexponential の
   *   Y 軸をレール3本ぶん下へ3回引くと、入力欄が「最小 -202 / 最大 -202」
   *   と同じ数字を2つ並べる（目盛ラベルも1つも出ない）状態まで潰れた。
   */
  it("潰す操作を繰り返しても、最小・最大が同じ数字に見えるところまでは行かない", () => {
    for (const spec of [LINEAR, LOGICLE]) {
      let range: [number, number] = fallbackDisplayRange(spec);
      const seen: string[][] = [];
      for (let k = 0; k < 8; k++) {
        range = axisRangeAfterDrag({ spec, start: range, deltaPx: -3 * L, lengthPx: L });
        const [a, b] = displayRangeToData(spec, range).map(formatDataValue);
        seen.push([a, b]);
        expect(range[1]).toBeGreaterThan(range[0]);
        // ★入力欄に同じ数字が2つ並ぶ状態を作らない
        expect(a).not.toBe(b);
      }
      // 止まったあとは何度引いても同じ（暴走しない）
      expect(seen[7]).toEqual(seen[6]);
    }
  });

  /*
   * ★下限で止めるとき「掴んだときの値へ戻す」実装にすると、下へ引いている
   *   最中に値が**上へ跳ね返る**（幅20データ単位くらいの logicle で実際に出た）。
   *   止め方は「まだ別の数字に見えるいちばん狭いところ」でなければならない。
   */
  it("下へ引くほど最大は単調に減る（途中で跳ね返らない）", () => {
    for (const spec of [LINEAR, LOGICLE]) {
      // まず2回潰して、分解能の下限が近い狭い区間を作る
      let start: [number, number] = fallbackDisplayRange(spec);
      for (let k = 0; k < 2; k++) {
        start = axisRangeAfterDrag({ spec, start, deltaPx: -3 * L, lengthPx: L });
      }
      let prev = Number.POSITIVE_INFINITY;
      for (let d = 0; d <= 4 * L; d += L / 20) {
        const v = axisMaxAfterDrag({ spec, start, deltaPx: -d, lengthPx: L });
        expect(v).toBeLessThanOrEqual(prev + 1e-15);
        expect(v).toBeGreaterThan(start[0]);
        prev = v;
      }
    }
  });

  it("潰しきったあとでも広げる向きには動ける（抜け出せる）", () => {
    let range: [number, number] = fallbackDisplayRange(LOGICLE);
    for (let k = 0; k < 8; k++) {
      range = axisRangeAfterDrag({ spec: LOGICLE, start: range, deltaPx: -3 * L, lengthPx: L });
    }
    const grown = axisRangeAfterDrag({ spec: LOGICLE, start: range, deltaPx: L, lengthPx: L });
    expect(grown[1]).toBeGreaterThan(range[1]);
    expect(grown[0]).toBe(range[0]);
  });

  it("つまみの位置は 0〜1 に収まり、止まっているときは軸の端（1）", () => {
    expect(axisKnobFrac(HALF, null)).toBe(1);
    expect(axisKnobFrac(HALF, [0, 0.25])).toBeCloseTo(0.5, 12);
    // 上へ振り切っても外へは出ない（レールの外に描かない）
    expect(axisKnobFrac(HALF, [0, 5])).toBe(1);
    expect(axisKnobFrac(HALF, [0, -1])).toBe(0);
  });
});

describe("軸バーの操作は fixed に落ちる（範囲をいじる操作の単一ルール）", () => {
  it("単独表示: setAxisRange 経由なので auto でも fixed になる", () => {
    const st = () => useDisplayStore.getState();
    st().setRangeMode("x", "auto");
    const shown: [number, number] = [0, 0.5];
    const next = axisRangeAfterDrag({
      spec: LOGICLE,
      start: shown,
      deltaPx: 100,
      lengthPx: 400,
    });
    // AxisControl の onCommit と同じ呼び方
    st().setAxisRange("x", next);
    expect(st().plot.xRangeMode).toBe("fixed");
    expect(st().axisRangeFor("x")).toEqual(next);
    // ★数値入力欄と同じ値を指す（バーで動かしたら数字も変わる）
    expect(displayRangeToData(LOGICLE, next)[1]).toBeGreaterThan(
      displayRangeToData(LOGICLE, shown)[1],
    );
  });

  it("下限で止めた値も受け付けられる（setAxisRange が false を返さない）", () => {
    const st = () => useDisplayStore.getState();
    const next = axisRangeAfterDrag({
      spec: LOGICLE,
      start: [0, 0.5],
      deltaPx: -100000,
      lengthPx: 400,
    });
    expect(st().setAxisRange("x", next)).toBe(true);
    expect(st().axisRangeFor("x")).toEqual(next);
  });
});

describe("resolveDisplayRange（レイアウトのタイルも同じ関数を通る）", () => {
  it("タイルの明示値 > チャネルの固定値 > 全範囲 の順", () => {
    const fixed: Record<string, [number, number]> = { "APC-A": [0.2, 0.7] };
    expect(resolveDisplayRange("fixed", "APC-A", LOGICLE, fixed, [0.5, 0.6])).toEqual([
      0.5, 0.6,
    ]);
    expect(resolveDisplayRange("fixed", "APC-A", LOGICLE, fixed)).toEqual([0.2, 0.7]);
    expect(resolveDisplayRange("fixed", "PE-A", LOGICLE, fixed)).toEqual(
      fallbackDisplayRange(LOGICLE),
    );
  });

  it("auto は明示値があっても null", () => {
    expect(resolveDisplayRange("auto", "APC-A", LOGICLE, {}, [0.5, 0.6])).toBeNull();
  });

  it("壊れた値（1要素・逆順）は無視して全範囲に落ちる", () => {
    expect(
      resolveDisplayRange("fixed", "APC-A", LINEAR, { "APC-A": [1] as never }),
    ).toEqual(fallbackDisplayRange(LINEAR));
    expect(resolveDisplayRange("fixed", "APC-A", LINEAR, {}, [0.9, 0.1])).toEqual(
      fallbackDisplayRange(LINEAR),
    );
  });
});

describe("ワークスペースからの復元", () => {
  it("setFixedRanges は表を丸ごと差し替え、壊れた値を落とす", () => {
    const st = () => useDisplayStore.getState();
    st().setAxisRange("x", [0.3, 0.8]);
    st().setFixedRanges({
      "PE-A": [0.1, 0.5],
      "FSC-A": [2, 1] as never, // 逆順は落とす
      "SSC-A": null as never,
    });
    expect(st().fixedRanges).toEqual({ "PE-A": [0.1, 0.5] });
  });

  it("復元した固定値とモードでリクエストが決まる", () => {
    const st = () => useDisplayStore.getState();
    st().setSpecs({ "APC-A": LINEAR });
    st().setFixedRanges({ "APC-A": [0.05, 0.4] });
    st().setRangeMode("x", "fixed");
    expect(gridRequestFor("s1").x.range).toEqual([0.05, 0.4]);
  });
});

// ---------------------------------------------------------------------------
// 表示変換の選択肢（軸の隣のセレクト / ツールバー ScaleControl で共用）
//
// ★ユーザの語彙は「リニア / Log / biexponential」。biexponential は
//   実装上の logicle。ここがずれると軸の隣のセレクトが空欄になる。
// ---------------------------------------------------------------------------
describe("表示変換の選択肢（specOfType）", () => {
  it("リニア / Log / biexponential が必ず候補にある", () => {
    expect(SCALE_TYPES).toContain("linear");
    expect(SCALE_TYPES).toContain("log");
    expect(SCALE_TYPES).toContain("logicle");
    expect(SCALE_LABEL.logicle).toBe("biexponential");
    expect(SCALE_LABEL.linear).toBe("リニア");
    // 小さいタイル用の短い名前も全部の候補にある（空欄にならない）
    for (const t of SCALE_TYPES) expect(SCALE_LABEL_SHORT[t]).toBeTruthy();
  });

  it("logicle の W は いまの spec → サーバの提案 → 0.5 の順に引き継ぐ", () => {
    expect(specOfType("logicle", APC_A)).toMatchObject({ W: 0.3546, M: 4.5 });
    expect(specOfType("logicle", LINEAR, 0.42)).toMatchObject({ W: 0.42 });
    expect(specOfType("logicle", LINEAR)).toMatchObject({ W: 0.5 });
    expect(specOfType("logicle", LINEAR, Number.NaN)).toMatchObject({ W: 0.5 });
  });

  it("T は $PnR を引き継ぐ（既定 262144）", () => {
    expect(specOfType("log", { type: "linear", T: 1024 })).toEqual({
      type: "log",
      T: 1024,
      M: 4.5,
    });
    expect(specOfType("linear", null)).toEqual({ type: "linear", T: DEFAULT_T });
    expect(specOfType("asinh", null)).toMatchObject({ cofactor: 150 });
  });

  it("種別を変えても軸レンジの解決は fixed のまま新しい全範囲になる", () => {
    const st = () => useDisplayStore.getState();
    st().setPlot({ xChannel: "APC-A" });
    st().setAxisRange("x", [0.2, 0.7]);
    st().setSpec("APC-A", specOfType("logicle", st().specFor("APC-A")));
    expect(st().plot.xRangeMode).toBe("fixed");
    expect(st().axisRangeFor("x")).toEqual(fallbackDisplayRange(LOGICLE));
  });
});
