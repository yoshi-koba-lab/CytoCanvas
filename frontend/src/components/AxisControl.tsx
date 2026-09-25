/**
 * 軸コントロール（**単一プロットとレイアウトのタイルの両方から使う共通部品**）。
 *
 * ★置き場所は「**それぞれのプロットの軸のすぐ隣**」。一括で全タイルへ配る
 *   メニューは持たない（要望で明確に不要と言われた）。
 *
 *   X 軸: プロットの下に、軸と同じ幅の**最大値バー** ＋ 横一列
 *      ═══════════════●   ← 右へドラッグで最大が大きく
 *          [リニア▾][最小___]–[最大___][固]   ← ★バーの中央に揃える
 *   Y 軸: プロットの左に、軸と同じ高さの**最大値バー** ＋ 縦一列
 *      [固]                ★並びは X と**同じ**。回した文字は下から上へ
 *      [最大___]  ┃●┃      読むので、下から [変換][最小][最大][固] ＝
 *      [最小___]   ↑        X の左から右と一致する。
 *      [リニア▾]  ★バーの中央に揃える
 *   ★[X]/[Y] のバッジと「全」ボタンは**出さない**（要望）。どちらの軸かは
 *     置き場所（下 / 左）で分かるし、全範囲は目盛ダブルクリックの小窓
 *     （AxisRangeRow の「全体」）とプロットのダブルクリックに残してある。
 *     ★ワークシートのタイルは showToolbar={false} なので「全体表示」ボタンは
 *       出ない。タイルで全範囲に戻す道はこの2つだけ。
 *   ★小物は**ひと続きの一列**にして、軸のバー（スケールカーソル）の
 *     **中央に揃える**（要望）。X は padding、Y は justify-content:center。
 *   ★**Y 帯の小物はすべて反時計回り 90°**（最小/最大の数値欄も。要望:
 *     「軸の上限下限の数字ですが、Y軸の方は縦に表示してください
 *      （軸の名前とかと同じ向き）」）。回すと帯の幅を決めるのが 62px の
 *     数値欄ではなく 20px の厚みになるので、単独表示の帯を 80 → 58px に
 *     詰められた（プロットが 22px 広くなる）。
 *   ★回しても**長さは 62px のまま詰めない**。詰めると "440015" が "40015" に
 *     見える文字切れがそのまま戻る。軸が短い compact タイルでは縦に
 *     収まらないので、そのときだけ横書きへ落とす（帯は 70px のまま）。
 *
 * ★**軸のチャネル**はここでは選ばない。プロットの軸に描いてあるチャネル名を
 *   クリックして選ぶ（PlotView.tsx の ChannelMenu）。
 *
 * ★最大値バー（{@link useAxisMaxDrag} / axisRail）
 *   - **すべてのプロットのすべての軸**に出す。レイアウトでは選択していない
 *     タイルにも出す（ゲート層と違い、軸操作はどのタイルでもできてよい）。
 *     ヒストグラムは Y がイベント数なので X だけ。
 *   - **ドラッグ中はサーバへ行かない**。onPreviewRange で目盛だけを動かし、
 *     離した1回だけ setRange → データ取り直し（毎フレーム投げるとカクつく）。
 *   - 写像は store/display.ts の {@link axisRangeAfterDrag}
 *     （バー 1px = 軸 1px。非線形軸は display space で線形）。
 *   - 数値欄とは常に同じ値を指す（ドラッグ中は live を欄にも流す）。
 *
 * ★入力は **データの値**（0 / -100 / 262144）で受ける。内部は display space
 *   なので spec の transform / inverse で往復させる（store/display.ts）。
 *   ユーザに -0.06 のような内部座標を見せない。
 * ★不正入力（min>=max・非数値・範囲外）は commit せずに理由を出す。
 * ★片方の欄だけ直したときは、**触っていない側の丸めた表示を読み直さない**
 *   （editedDataRange に「触った欄だけ」を渡す）。読み直すと "440057" が
 *   上限 440056.94 を超えて弾かれ、「全体」の直後に最小値だけ直せなかった。
 * ★モードの既定は "fixed"。**範囲をいじる操作は必ず fixed になる**
 *   （"auto" は 自動 を選んだときだけ）。呼び出し側の handlers が
 *   その約束を守る（store/display.ts の setAxisRange / resetAxisRange、
 *   store/layout.ts の setTileRange）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { beginDrag } from "../lib/drag.ts";
import type { DragSession } from "../lib/drag.ts";
import type { DisplaySpec } from "../api/types.ts";
import type { AxisKey, RangeEdit, RangeMode } from "../store/display.ts";
import {
  SCALE_LABEL,
  SCALE_LABEL_SHORT,
  SCALE_TYPES,
  axisKnobFrac,
  axisRangeAfterDrag,
  displayRangeToData,
  editedDataRange,
  formatDataValue,
} from "../store/display.ts";

export interface AxisRangeState {
  /** $PnN。null なら操作不能（軸が未選択）。 */
  channel: string | null;
  spec: DisplaySpec;
  mode: RangeMode;
  /** 固定モードで使う値（display space）。 */
  fixed: [number, number];
  /**
   * いま画面に見えている値（display space）。
   * auto の結果やサーバが返した実測レンジ。「表示範囲に固定」で焼く元。
   */
  shown: [number, number] | null;
  /** 軸名の表示（"CD4 (APC-A)" など）。 */
  channelLabel?: string;
}

export interface AxisRangeHandlers {
  setMode: (axis: AxisKey, mode: RangeMode) => void;
  /** display space の区間で固定する（実装側で mode="fixed" にする）。 */
  setRange: (axis: AxisKey, range: [number, number]) => void;
  /** 全範囲（fallbackDisplayRange）に戻す（実装側で mode="fixed" にする）。 */
  full: (axis: AxisKey) => void;
  /**
   * 表示変換（リニア / Log / biexponential …）を変える。
   * ★変換は **チャネル単位**の設定なので、実装は display ストアの setSpec。
   *   省略すると変換セレクトを出さない。
   */
  setScale?: (axis: AxisKey, type: DisplaySpec["type"]) => void;
}

/**
 * 軸コントロールの編集口ひとまとめ。
 * ★単独プロットは display ストア、レイアウトのタイルは store/layout.ts の
 *   タイルを相手にする。PlotView はこれを受け取るだけで両方に対応する。
 */
export interface AxisRangeSource {
  x: AxisRangeState;
  /** ヒストグラム（Y=イベント数）のときは null。 */
  y: AxisRangeState | null;
  handlers: AxisRangeHandlers;
}

function samePair(
  a: [number, number] | null | undefined,
  b: [number, number] | null | undefined,
): boolean {
  if (!a || !b) return false;
  return Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
}

/**
 * 最小・最大の入力欄の中身（下書き・検証・確定）。
 * ★AxisRangeRow（目盛ダブルクリックの小窓）と AxisInlineControl（軸の隣）で
 *   同じ挙動にするための1本化。ここを2箇所に書くと必ずズレる。
 */
function useRangeEditor(
  axis: AxisKey,
  state: AxisRangeState,
  handlers: AxisRangeHandlers,
  /**
   * バーをドラッグしている最中の値（display space）。
   * ★**表示だけ**差し替える。確定の土台（shownRange）には混ぜない。
   *   混ぜると、離す前に欄を触ったときの基準が毎フレーム動いてしまう。
   */
  live?: [number, number] | null,
) {
  const specKey = JSON.stringify(state.spec);
  /** 入力欄に出す値。auto のときは画面に見えている実測値を出す。 */
  const shownRange: [number, number] =
    state.mode === "auto" ? (state.shown ?? state.fixed) : state.fixed;
  const asData = useMemo(
    () => displayRangeToData(state.spec, shownRange),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [specKey, shownRange[0], shownRange[1]],
  );

  /**
   * 編集中の下書き。**触った欄だけ**入れる。
   * ★触っていない欄をここに写してはいけない。丸めた表示（"440057"）を
   *   読み直すことになり、最小値だけ直したいのに上限エラーで弾かれる。
   */
  const [draft, setDraft] = useState<RangeEdit | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** 外から値が変わったら編集中の下書きを捨てる（自分の commit 由来は残さない）。 */
  const lastKey = useRef("");
  const key = `${state.channel}|${specKey}|${state.mode}|${asData[0]}|${asData[1]}`;
  useEffect(() => {
    if (lastKey.current === key) return;
    lastKey.current = key;
    setDraft(null);
    setErr(null);
  }, [key]);

  /** ★バーで動かしている最中は、その値を欄にも出す（バー↔数字が常に一致する）。 */
  const liveKey = live ? `${live[0]}|${live[1]}` : "";
  const liveData = useMemo(
    () => (live ? displayRangeToData(state.spec, live) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [specKey, liveKey],
  );
  const shownAsData = liveData ?? asData;

  const minText = draft?.min ?? formatDataValue(shownAsData[0]);
  const maxText = draft?.max ?? formatDataValue(shownAsData[1]);

  /** 触った欄だけを渡して確定する（何も触っていなければ今の値をそのまま固定）。 */
  const commit = (next?: RangeEdit) => {
    const edit: RangeEdit = { ...(draft ?? {}), ...(next ?? {}) };
    const chk = editedDataRange(state.spec, shownRange, edit);
    if (!chk.ok || !chk.range) {
      setErr(chk.reason ?? "入力を受け付けられません。");
      return;
    }
    setErr(null);
    setDraft(null);
    handlers.setRange(axis, chk.range);
  };

  const edit = (which: "min" | "max", text: string) =>
    setDraft({ ...(draft ?? {}), [which]: text });

  const cancel = () => {
    setDraft(null);
    setErr(null);
  };

  return { minText, maxText, draft, err, commit, edit, cancel };
}

type Editor = ReturnType<typeof useRangeEditor>;

/** 最小 / 最大の入力欄1つ。 */
function numInput(
  ed: Editor,
  which: "min" | "max",
  disabled: boolean,
  extra: { className?: string; title?: string; ariaLabel: string },
) {
  return (
    <input
      type="number"
      inputMode="decimal"
      aria-label={extra.ariaLabel}
      className={
        (extra.className ? extra.className + " " : "") + (ed.err ? "bad" : "")
      }
      disabled={disabled}
      value={which === "min" ? ed.minText : ed.maxText}
      title={ed.err ?? extra.title ?? "データの値で入力する（例 -100 / 0 / 262144）"}
      onChange={(e) => ed.edit(which, e.target.value)}
      onBlur={() => ed.draft && ed.commit()}
      onKeyDown={(e) => {
        if (e.key === "Enter") ed.commit();
        if (e.key === "Escape") ed.cancel();
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// 軸に沿ったバー（つまみ）で最大値を動かす
//
// ★どこを掴んでもいい。**レール全体が当たり判定**で、つまみは「いまどこか」の
//   目印。小さいタイルでも掴めるようにするための決め（つまみだけを当たり判定に
//   すると 11x20 px を狙わせることになる）。
// ★つまみは掴んでいる間だけ指に付いて動き、値が上限・下限で止まればそこで
//   止まる（効いていないことが見て分かる）。放しているときは軸の最大の端。
// ★サーバ往復は **離した1回だけ**。動かしている間は onPreview で軸だけ動かし、
//   mouseup で onCommit → そこで初めてデータを取り直す。
// ★window で mousemove/mouseup を拾う（プロットの外へ出てもドラッグが切れない）。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Y 帯の小物を「反時計回り 90°」に回すための寸法
//
// ★要望:「Y軸のリニアとか固、全ボタンは左に90度回転させて表示して」。
// ★transform:rotate は **レイアウトの箱を変えない**（回す前の幅で場所を取る）。
//   そのままだと帯の幅が縮まないので、包み箱に「回した後の大きさ」を明示して、
//   その中で絶対配置＋回転する（CSS の .axis-rot90）。
//   これで帯の幅を決めるのは **回した後の厚み（元の高さ）** になり、
//   単独表示の帯を 92 → 80px に詰められた（プロットが 12px 広くなる）。
// ★回転後も当たり判定はズレない（ブラウザの hit-test は transform を通す）。
//   .run/axis_ui_check/s2_rotate_hit.mjs で実際に押して確かめてある。
// ---------------------------------------------------------------------------
interface RotSpec {
  /** 回した後の厚み（= 元の高さ）。 */
  thick: number;
  /** 変換セレクトの長さ（= 元の幅）。ここは軸の長さに応じて詰める。 */
  sel: number;
  /** 変換セレクトの最小長さ（これ以下には詰めない）。 */
  selMin: number;
  /** 固/自 ボタンの長さ。 */
  mode: number;
  /** 縦の隙間。 */
  gap: number;
  /**
   * 回した数値欄の長さ（= 回す前の幅）。
   * ★**絶対に詰めない**。詰めると "440015" が "40015" に見える文字切れが
   *   そのまま戻る（罠）。入らないときは回さずに横書きへ落とす。
   */
  num: number;
}

/** 実測（.run/axis_ui_check/b1_probe_sizes.json）に合わせた値。 */
const ROT: { normal: RotSpec; compact: RotSpec } = {
  // "biexponential" は 76px（scrollWidth）要る。余裕を見て 96。
  // num は CSS の .axis-inline input[type=number] の幅と同じにする。
  normal: { thick: 20, sel: 96, selMin: 44, mode: 36, gap: 2, num: 62 },
  // compact は "Bi-exp" / "hyperlog" で 53px。余裕を見て 62。
  compact: { thick: 18, sel: 62, selMin: 30, mode: 20, gap: 2, num: 58 },
};

/** レールの太さ（px）。CSS の .axis-rail と揃える。 */
const RAIL_THICK = 11;
const RAIL_THICK_COMPACT = 10;
/** つまみの長さ（軸に沿う向き、px）。 */
const KNOB_LEN = 20;
const KNOB_LEN_COMPACT = 16;

interface AxisMaxDragOpts {
  axis: AxisKey;
  spec: DisplaySpec;
  /** いま効いている display space の区間（＝画面の目盛）。 */
  range: [number, number];
  /** バーの長さ（px）＝軸の長さ。 */
  lengthPx: number;
  disabled: boolean;
  /** 動かしている間の見た目（null で解除）。 */
  onPreview?: (axis: AxisKey, range: [number, number] | null) => void;
  /** 離したときに1回だけ。 */
  onCommit: (range: [number, number]) => void;
}

function useAxisMaxDrag(opts: AxisMaxDragOpts) {
  const { lengthPx, disabled } = opts;
  /** ドラッグ中の値（display space）。null = 掴んでいない。 */
  const [live, setLive] = useState<[number, number] | null>(null);
  /** 掴んだ瞬間に凍結する情報。ドラッグ中に props が変わっても土台は動かさない。 */
  const grip = useRef<{
    start: [number, number];
    client: number;
    spec: DisplaySpec;
    len: number;
  } | null>(null);

  // 最新の callback を参照するための箱（リスナを貼り直さない）
  const cb = useRef(opts);
  cb.current = opts;

  /**
   * ドラッグ中は body にクラスを付けて、**プロットの外へ出てもカーソルを保つ**。
   * ★要素を1枚も足さない（全画面オーバレイを置くと、軸コントロールの矩形を
   *   測る検証（データ領域との交差 0px²）に余計なものが混ざる）。
   */
  const bodyCursor = useCallback((on: boolean, axisKey: AxisKey) => {
    const cls = axisKey === "y" ? "axis-dragging-y" : "axis-dragging-x";
    document.body.classList.toggle(cls, on);
  }, []);

  /** 掴んでいるドラッグ。アンマウント時に必ず降りるので ref で持つ。 */
  const session = useRef<DragSession | null>(null);

  /**
   * 掴んだ状態を全部戻す（確定するかどうかは呼び手が決める）。
   * ★preview とカーソルを残さないこと。残すと死んだ画面の見た目のまま固まる。
   */
  const release = useCallback(() => {
    grip.current = null;
    session.current = null;
    setLive(null);
    bodyCursor(false, cb.current.axis);
    cb.current.onPreview?.(cb.current.axis, null);
  }, [bodyCursor]);

  useEffect(
    () => () => {
      // ★アンマウントでドラッグを必ず終わらせる。放置すると window に貼った
      //   リスナが生き残り、消えたタイルの軸へあとから確定が飛ぶ。
      session.current?.stop();
      grip.current = null;
      document.body.classList.remove("axis-dragging-y", "axis-dragging-x");
    },
    [],
  );

  const compute = useCallback((clientPos: number): [number, number] | null => {
    const g = grip.current;
    if (!g) return null;
    // ★Y は「上へ」、X は「右へ」が大きくする向き
    const delta =
      cb.current.axis === "y" ? g.client - clientPos : clientPos - g.client;
    return axisRangeAfterDrag({
      spec: g.spec,
      start: g.start,
      deltaPx: delta,
      lengthPx: g.len,
    });
  }, []);

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      const o = cb.current;
      if (o.disabled || !(o.lengthPx > 0)) return;
      // ★ゲート作図の window capture にこの mousedown を食わせない。
      e.preventDefault();
      e.stopPropagation();
      grip.current = {
        start: [o.range[0], o.range[1]],
        client: o.axis === "y" ? e.clientY : e.clientX,
        spec: o.spec,
        len: o.lengthPx,
      };
      setLive([o.range[0], o.range[1]]);
      bodyCursor(true, o.axis);

      // ★窓の外でボタンを離すと mouseup は届かない。beginDrag が buttons=0 を
      //   見て取り消してくれる（届かないまま放置すると、次の無関係なクリックで
      //   誰も選んでいない軸範囲が確定していた）。
      session.current = beginDrag({
        onMove: (ev) => {
          const next = compute(cb.current.axis === "y" ? ev.clientY : ev.clientX);
          if (!next) return;
          setLive(next);
          cb.current.onPreview?.(cb.current.axis, next);
        },
        onEnd: (ev, canceled) => {
          const g = grip.current;
          const next =
            !canceled && ev
              ? compute(cb.current.axis === "y" ? ev.clientY : ev.clientX)
              : null;
          release();
          // ★動いていないなら何もしない（ただのクリックで fixed に落とさない）
          if (g && next && Math.abs(next[1] - g.start[1]) > 1e-12) {
            cb.current.onCommit(next);
          }
        },
      });
    },
    [compute, bodyCursor, release],
  );

  /** キーボードでも動かせるようにする（矢印 = 1目盛ぶん、Shift で10倍）。 */
  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    const o = cb.current;
    if (o.disabled || !(o.lengthPx > 0)) return;
    const up = o.axis === "y" ? "ArrowUp" : "ArrowRight";
    const down = o.axis === "y" ? "ArrowDown" : "ArrowLeft";
    let dir = 0;
    if (e.key === up) dir = 1;
    else if (e.key === down) dir = -1;
    else return;
    e.preventDefault();
    const step = (o.lengthPx / 20) * (e.shiftKey ? 10 : 1);
    o.onCommit(
      axisRangeAfterDrag({
        spec: o.spec,
        start: [o.range[0], o.range[1]],
        deltaPx: dir * step,
        lengthPx: o.lengthPx,
      }),
    );
  }, []);

  const knobFrac = axisKnobFrac(grip.current?.start ?? opts.range, live);
  return {
    live,
    dragging: !!live,
    knobFrac,
    onMouseDown,
    onKeyDown,
    /** バーが意味を持つか（軸未選択・長さ0では出さない）。 */
    usable: !disabled && lengthPx > 0,
  };
}

type MaxDrag = ReturnType<typeof useAxisMaxDrag>;

/**
 * レール＋つまみの見た目。
 * ★データ領域には決してかからない（Y は縦帯の右端、X は目盛の下）。
 */
function axisRail(
  axis: AxisKey,
  d: MaxDrag,
  o: { compact: boolean; offset: number; length: number; label: string },
) {
  const vertical = axis === "y";
  const thick = o.compact ? RAIL_THICK_COMPACT : RAIL_THICK;
  const knob = o.compact ? KNOB_LEN_COMPACT : KNOB_LEN;
  const len = Math.max(knob, o.length);
  // つまみは端で止める（frac=1 で軸の最大の端にぴったり付く）
  const pos = Math.min(len - knob, Math.max(0, d.knobFrac * len - knob / 2));

  return (
    <div
      className={
        "axis-rail " + axis + (o.compact ? " compact" : "") + (d.dragging ? " on" : "")
      }
      // ★GateLayer の window capture に食わせないための目印
      data-axis-rail={axis}
      role="slider"
      tabIndex={d.usable ? 0 : -1}
      aria-label={`${axis === "x" ? "X" : "Y"} 軸の最大値バー（${o.label}）`}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-disabled={!d.usable}
      title={
        vertical
          ? "上下にドラッグして Y 軸の最大値を変える（上げると大きく）。離したときにデータを取り直す。"
          : "左右にドラッグして X 軸の最大値を変える（右へで大きく）。離したときにデータを取り直す。"
      }
      style={
        vertical
          ? { top: o.offset, height: len, width: thick }
          : { left: o.offset, width: len, height: thick }
      }
      onMouseDown={d.onMouseDown}
      onKeyDown={d.onKeyDown}
    >
      <span className="axis-rail-track" />
      <span
        className="axis-rail-knob"
        style={
          vertical
            ? { bottom: pos, height: knob }
            : { left: pos, width: knob }
        }
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 軸の隣に置く本体
// ---------------------------------------------------------------------------
export interface AxisInlineControlProps {
  axis: AxisKey;
  state: AxisRangeState;
  handlers: AxisRangeHandlers;
  /** 小さいタイル（レイアウト）。文字と欄を詰める。 */
  compact?: boolean;
  /**
   * プロット枠の位置（px）。X は左端、Y は上端。
   * ★**バー（レール）はこの値でぴったり軸に重ねる**ので、必ず実際の値を渡す。
   */
  offset: number;
  /** プロット枠の一辺（px）。Y はこの高さの中で上＝最大・下＝最小に置く。 */
  span: number;
  /**
   * 軸の**右**（X）に余っている幅（px）。既定 0。
   * ★これと offset を左右の padding にすると、中身の中央が
   *   `offset + span/2` ＝ **バー（スケールカーソル）の中央**にぴったり来る。
   *   親の左右 padding は中央寄せでは打ち消し合うので補正は要らない。
   */
  trailing?: number;
  /**
   * 正方形にするために中央寄せした「余り」（px）。
   * ★Y は右へ、X は上へこのぶん寄せて、**軸のすぐ隣**に付ける。
   *   寄せる先はプロット枠の外側の余白（目盛ラベルの手前）なので、
   *   データ領域には重ならない。0 のときは何もしない。
   */
  inset?: number;
  /**
   * バーを動かしている最中の軸範囲（display space）。null で解除。
   * ★呼び出し側（PlotView）はこれで **目盛だけ**を動かす。データは取り直さない。
   */
  onPreviewRange?: (axis: AxisKey, range: [number, number] | null) => void;
}

/**
 * 軸のすぐ隣に出す「変換 ＋ 最小 ＋ 最大 ＋ 固定/自動」。
 * ★X は横一列（プロットの下）、Y は縦積み（プロットの左）。
 *   どちらの軸のものかは**置き場所**（下 = X / 左 = Y）で分かる。
 *   バッジは出さない（表示領域を食うため撤去済み。aria-label には残す）。
 */
export function AxisInlineControl(props: AxisInlineControlProps) {
  const { axis, state, handlers } = props;
  const compact = !!props.compact;
  const disabled = !state.channel;
  const vertical = axis === "y";
  const auto = state.mode === "auto";
  const badge = axis === "x" ? "X" : "Y";
  const chLabel = state.channelLabel ?? state.channel ?? "（未選択）";

  /**
   * バーの土台は **いま画面に見えている範囲**。
   * ★auto の軸でも掴めるようにする（掴んだら fixed に落ちる = 単一ルール）。
   */
  const shownRange: [number, number] =
    auto ? (state.shown ?? state.fixed) : state.fixed;
  const drag = useAxisMaxDrag({
    axis,
    spec: state.spec,
    range: shownRange,
    lengthPx: props.span,
    disabled,
    onPreview: props.onPreviewRange,
    // ★setRange の実装（display ストア / layout ストア）が必ず fixed にする
    onCommit: (r) => handlers.setRange(axis, r),
  });

  const ed = useRangeEditor(axis, state, handlers, drag.live);

  const rail = axisRail(axis, drag, {
    compact,
    offset: props.offset,
    length: props.span,
    label: chLabel,
  });

  const scaleSel = handlers.setScale ? (
    <select
      className="axis-scale"
      disabled={disabled}
      value={state.spec.type}
      aria-label={`${badge} 軸の表示変換`}
      title={`${badge} 軸（${chLabel}）の表示変換。biexponential = logicle。`}
      onChange={(e) =>
        handlers.setScale?.(axis, e.target.value as DisplaySpec["type"])
      }
    >
      {SCALE_TYPES.map((t) => (
        <option key={t} value={t}>
          {compact ? SCALE_LABEL_SHORT[t] : SCALE_LABEL[t]}
        </option>
      ))}
      {/* サーバの提案で入ることがあるので、いま hyperlog なら候補にも出す */}
      {state.spec.type === "hyperlog" && (
        <option value="hyperlog">{SCALE_LABEL.hyperlog}</option>
      )}
    </select>
  ) : null;

  const modeBtn = (
    <button
      type="button"
      className={"axis-mode2" + (auto ? " auto" : "")}
      aria-pressed={auto}
      aria-label={`${badge} 軸の軸範囲モード`}
      disabled={disabled}
      title={
        auto
          ? "自動: サンプルごとにサーバが実データから軸範囲を測り直す。押すと固定に戻る。"
          : "固定: サンプルを切り替えても目盛が動かない（既定）。押すと自動になる。"
      }
      onClick={() => handlers.setMode(axis, auto ? "fixed" : "auto")}
    >
      {auto ? (compact ? "自" : "自動") : compact ? "固" : "固定"}
    </button>
  );

  /**
   * ★**符号あり**。正で軸へ寄せる（Y は右へ / X は上へ）、負で逆へ逃がす。
   *   負が要るのは、狭すぎるタイルで正方形が枠を下へはみ出したときだけ
   *   （PlotView の slackY を参照）。0 に丸めるとバーがデータに乗る。
   */
  const inset = Math.round(props.inset ?? 0);

  // ★レールも同じだけ寄せる（軸にぴったり重ねたままにする）
  const railShift = inset
    ? { transform: vertical ? `translateX(${inset}px)` : `translateY(${-inset}px)` }
    : undefined;

  if (vertical) {
    /**
     * 回した小物の寸法。★中段（バッジ＋セレクト＋固/全）が軸の長さに
     * 収まらないときは **セレクトだけ**を詰める（ボタンは1文字ぶんしか
     * 無いのでこれ以上は削れない）。極端に狭いタイル（プロット 98px 角）で
     * 中段が数値欄に乗り上げないようにするための逃がし。
     */
    const rot = compact ? ROT.compact : ROT.normal;
    const room = Math.max(64, props.span);
    /**
     * ★**最小/最大の数値欄も反時計回り 90° に回す**（要望:「軸の上限下限の
     *   数字ですが、Y軸の方は縦に表示してください（軸の名前とかと同じ向き）」）。
     *   回すと帯の幅を決めるのが 62px の数値欄ではなく 20px の厚みになるので、
     *   帯を詰められる（= プロットが広くなる。これも要望の理由）。
     * ★ただし回すと軸に沿った長さを 62px ずつ食う。軸が短い **タイル**では
     *   [最大][中段][最小] が縦に収まらないので、そのときだけ **横書きに
     *   落とす**（詰めて桁が切れるより、回さないほうが良い。compact の帯は
     *   横書きの 58px 欄が入る 70px のままにしてある）。
     * ★単独表示（非 compact）は **常に回す**。帯を 58px まで詰めてあるので
     *   横書きへ落とすと逆に桁が切れる。窓が極端に低いときは中段が下へ
     *   はみ出すが、**数値は絶対に切らない**方を採る。
     */
    const midMin = rot.selMin + rot.mode + rot.gap;
    const rotNums = !compact || room >= 2 * rot.num + 3 * rot.gap + midMin;
    /** 変換＋固に使える高さ = 軸の長さ − 最小/最大の欄 − 隙間。 */
    const midRoom = room - 2 * (rotNums ? rot.num : rot.thick) - 3 * rot.gap;
    const selLen = Math.round(
      Math.max(rot.selMin, Math.min(rot.sel, midRoom - rot.mode - rot.gap)),
    );
    /** CSS 変数で「回した後の大きさ」を渡す（.axis-rot90 が使う）。 */
    const rotVar = (len: number) =>
      ({
        ["--rot-len" as string]: `${len}px`,
        ["--rot-thick" as string]: `${rot.thick}px`,
      }) as React.CSSProperties;

    /** 数値欄1つ（回すなら .axis-rot90 で包む）。 */
    const numCell = (which: "min" | "max") => {
      const el = numInput(ed, which, disabled, {
        className: rotNums ? "axis-vrot" : "axis-v",
        ariaLabel: `Y 軸の${which === "max" ? "最大" : "最小"}`,
        title: `Y 軸の${which === "max" ? "最大" : "最小"}（データの値）`,
      });
      return rotNums ? (
        <span className="axis-rot90" style={rotVar(rot.num)}>
          {el}
        </span>
      ) : (
        el
      );
    };

    return (
      <>
        {/*
          ★縦帯の**右端**（＝目盛のすぐ脇）に縦のレール。上へドラッグで最大が大きく。
            .axis-inline.y は右に padding を取ってレールと重ならないようにしてある。
        */}
        <div className="axis-rail-slot y" style={railShift}>
          {rail}
        </div>
        <div
          className={"axis-inline y" + (compact ? " compact" : "")}
          style={{
            top: props.offset,
            height: room,
            // ★中央寄せの余りぶんだけ右へ寄せて目盛の手前に付ける
            transform: inset ? `translateX(${inset}px)` : undefined,
          }}
        >
        {/*
          ★ひと続きの**縦一列**（要望）。並びは **X と同じ**（要望:
            「YとXで並びが違うよね。同じにして」）。
          ★rotate(-90deg) は反時計回りなので、回した文字は**下から上**へ読む。
            つまり X の [変換][最小][最大][固] と同じ並びにするには、DOM の
            上から下を **[固][最大][最小][変換]** にする（読む向きで一致）。
            結果として最大が上・最小が下になり、軸の向きとも合う。
            列は帯の中で justify-content:center なので、帯の上端＝軸の上端・
            高さ＝軸の長さ から、列の中心が**バーの中心**に一致する。
          ★小物はすべて「反時計回り 90°」。縦に読める向きになり、帯の幅を
            食わない（幅を決めるのは回した後の厚み 20px だけ）。数値欄も同じ
            向きに揃える。長さは 62px のまま**詰めない**ので桁は切れない。
            軸が短くて縦に収まらないときだけ横書きに戻す。
        */}
        <span className="axis-rot90" style={rotVar(rot.mode)}>
          {modeBtn}
        </span>
        {numCell("max")}
        {numCell("min")}
        {scaleSel && (
          <span className="axis-rot90" style={rotVar(selLen)}>
            {scaleSel}
          </span>
        )}
        {ed.err && (
          <span className="axis-err vert" role="alert">
            {ed.err}
          </span>
        )}
        </div>
      </>
    );
  }

  const minEl = numInput(ed, "min", disabled, {
    ariaLabel: "X 軸の最小",
    title: "X 軸の最小（データの値）",
  });
  const maxEl = numInput(ed, "max", disabled, {
    ariaLabel: "X 軸の最大",
    title: "X 軸の最大（データの値）",
  });
  const dash = <span className="axis-dash">–</span>;
  const errEl = ed.err ? (
    <span className="axis-err" role="alert">
      {ed.err}
    </span>
  ) : null;

  // ★X は上へ寄せる（正方形にした余りが下に溜まると軸から離れて見える）。
  // ★左右の padding を「軸の左の余り / 右の余り」にして、中身を
  //   justify-content:center で寄せる。すると中身の中心が軸＝バーの中心に
  //   一致する（親の左右 padding は中央寄せでは打ち消し合うので無視してよい）。
  //   狭くて一列に収まらないときは flex-wrap で折り返す（数字は詰めない）。
  const xStyle = {
    paddingLeft: props.offset,
    paddingRight: Math.max(0, Math.round(props.trailing ?? 0)),
    transform: inset ? `translateY(${-inset}px)` : undefined,
  };

  /* ★プロットの下に横のレール（軸と同じ幅・同じ左端）。右へドラッグで最大が大きく。 */
  const xRail = (
    <div className="axis-rail-slot x" style={railShift}>
      {rail}
    </div>
  );

  // ★compact も**一列**（要望）。入りきらないときだけ折り返す。
  return (
    <>
      {xRail}
      <div
        className={"axis-inline x" + (compact ? " compact" : "")}
        style={xStyle}
      >
        {scaleSel}
        {minEl}
        {dash}
        {maxEl}
        {modeBtn}
        {errEl}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// 目盛ラベルのダブルクリックで出す小窓（1軸ぶんを1行で）
// ---------------------------------------------------------------------------
export interface AxisRangeRowProps {
  axis: AxisKey;
  state: AxisRangeState;
  handlers: AxisRangeHandlers;
  /** 小さく詰める。 */
  compact?: boolean;
  /** 軸ラベルの上書き（既定は "X 軸" / "Y 軸"）。 */
  label?: string;
}

export function AxisRangeRow(props: AxisRangeRowProps) {
  const { axis, state, handlers } = props;
  const compact = !!props.compact;
  const disabled = !state.channel;
  const label = props.label ?? (axis === "x" ? "X 軸" : "Y 軸");
  const ed = useRangeEditor(axis, state, handlers);

  const modeBtn = (m: RangeMode, text: string, title: string) => (
    <button
      type="button"
      key={m}
      className={"axis-mode" + (state.mode === m ? " on" : "")}
      aria-pressed={state.mode === m}
      disabled={disabled}
      title={title}
      onClick={() => handlers.setMode(axis, m)}
    >
      {text}
    </button>
  );

  const freezeDisabled =
    disabled || !state.shown || (state.mode === "fixed" && samePair(state.shown, state.fixed));

  return (
    <div className={"axis-row" + (compact ? " compact" : "")}>
      <span className="axis-name" title={state.channelLabel ?? undefined}>
        {label}
        {!compact && state.channelLabel ? (
          <span className="axis-ch">{state.channelLabel}</span>
        ) : null}
      </span>

      {/* ★連結の角丸・境界の重なり・押下色は base.css の .btn-group / .on が
          持つ。ここで自前の border-radius / 塗りを書くと、同じ二択なのに
          ツールバーの他のセグメントと見た目が揃わなくなる。 */}
      <span className="btn-group axis-mode-group">
        {modeBtn(
          "fixed",
          "固定",
          "軸範囲を固定する（サンプルを切り替えても目盛が動かない）。既定はこちら。",
        )}
        {modeBtn(
          "auto",
          "自動",
          "サンプルごとにサーバが実データから軸範囲を測り直す（切り替えると目盛が動く）。",
        )}
      </span>

      <label className="axis-num">
        最小
        {numInput(ed, "min", disabled, { ariaLabel: `${label}の最小` })}
      </label>
      <label className="axis-num">
        最大
        {numInput(ed, "max", disabled, { ariaLabel: `${label}の最大` })}
      </label>

      <button
        type="button"
        disabled={freezeDisabled}
        title="いま見えている範囲（自動の結果やズーム後）をそのまま固定値にする"
        onClick={() => state.shown && handlers.setRange(axis, state.shown)}
      >
        表示範囲に固定
      </button>
      <button
        type="button"
        disabled={disabled}
        title="この表示変換の全範囲に戻す（固定モードのまま）"
        onClick={() => handlers.full(axis)}
      >
        全体
      </button>

      {ed.err && (
        <span className="axis-err" role="alert">
          {ed.err}
        </span>
      )}
    </div>
  );
}
