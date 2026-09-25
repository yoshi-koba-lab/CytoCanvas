/**
 * 補正の**全幅専用画面**（中央ペインの3つ目のモード）。
 *
 * ★なぜ作ったか: 12×12 のスピルオーバー行列を右サイドバー（339px）に押し込むと
 *   行列が画面外に切れて実質使えなかった。行列は **本来の大きさ**で見せる。
 *
 * ★ロジックは書き直していない。`CompEditor.tsx` の `useCompWorkspace` を
 *   そのまま使う（$SPILLOVER 読込 / 単染色から再計算 / 適用 / 残差 / 候補の列挙 / QC）。
 *   このファイルがやるのは**配置**と、サイドバーでは出せなかった情報の追加だけ:
 *     - 1セルに **ファイル値と実測値を両方**出して、セル単位で採用を選べる（§2-E）
 *     - 行/列のハイライト、値の大きさの可視化（★>1 を異常扱いしない。§2-A）
 *     - 診断（cond / det / ノイズ増幅 / 残差 / 警告）に**なぜ問題か**を日本語1行で添える
 *     - **補正前 / 補正後の散布図**を並べて、行列をいじった結果をその場で確認する
 *
 * ★見た目の規則（2026-09 の改装）
 *   - 色・影・所要時間は **styles/comp.css のトークン由来クラス**だけが持つ。
 *     このファイルに 16 進数を書かない（以前は #e2e5e8 / #1f4e79 / #6b3fa0 が
 *     直書きされていて、暗いテーマにすると行列が白飛びして読めなかった）。
 *   - 出所（provenance）はセル全面の塗りではなく **左端 2px の帯**で示す。
 *     全面を塗ると「値の大きさ」の濃淡と喧嘩して、どちらも読めなくなる。
 *   - 値の大きさは `--comp-mag`（0..1 の**データ**）を CSS に渡し、
 *     アクセント1色の濃度で表す。★>1 も正当（§2-A）なので赤にしない。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import api, { APIError } from "../api/client.ts";
import type { DisplaySpec, GridResponse, Provenance, Tick } from "../api/types.ts";
import { decodeRank } from "../render/decode.ts";
import { backgroundCss, rankGridToImageData } from "../render/colormap.ts";
import { drawGrid, fitCanvas } from "../render/canvas.ts";
import {
  defaultSpecFor,
  fallbackDisplayRange,
  useDisplayStore,
} from "../store/display.ts";
import { useLabelStore } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
import Icon from "./Icon.tsx";
import {
  PROV_ORDER,
  RESID_MAX_OK,
  RESID_RMS_OK,
  cellText,
  num,
  provMeta,
  residLevel,
  sampleLabel,
  sampleTube,
  useCompWorkspace,
} from "./CompEditor.tsx";
import type { CompWorkspace, Level } from "./CompEditor.tsx";

export interface CompViewProps {
  /** 「閉じる」で単一プロットに戻る。 */
  onClose?: () => void;
}

/** 検出器名の短縮表示（末尾の -A を落とす）。★色素名そのものは変えない。 */
function chShort(name: string): string {
  return name.replace(/-A$/, "");
}

/**
 * 入力欄の文字列を「確定してよい値」に直す。**null = 何もしない**。
 *
 * ★空欄を 0 として確定してはいけない。`Number("")` も `Number("   ")` も **0** で、
 *   しかも有限なので、`Number()` + `Number.isFinite` だけの判定だと
 *   「中身を消して編集をやめる」操作が 0 の確定になる。ファイルが記録していた
 *   漏れ込み（file の APC → BV711 = 0.2646 など）が、出所「手入力」で
 *   **漏れ込み無しと宣言し直される**。消したら取り消しとして扱う
 *   （`type="number"` の欄は数値として読めない入力でも value が "" になるので、
 *   同じ経路で弾ける）。
 * ★変化が無いときも確定しない。`setEntry` はそのセルの出所を無条件に
 *   「手入力」へ書き換えて行列全体を未適用の編集にするので、欄に入って何も
 *   打たずに外しただけで $SPILLOVER 由来のセルが手入力に化ける。
 *   どのセルを手で決めたかは論文で問われる情報なので、変えていないなら動かさない。
 */
function commitNumber(text: string, cur: number): number | null {
  const t = text.trim();
  if (!t) return null;
  const x = Number(t);
  if (!Number.isFinite(x) || x === cur) return null;
  return x;
}

/**
 * 行列の見出し用のラベル関数。
 * ★スピルオーバーは**検出器どうし**の話なので既定は色素名。ただし
 *   ターゲット名（CD4 など）が付いていれば人間にはそちらが読めるので優先し、
 *   色素名は tooltip に回す。ターゲット名は store/labels.ts が持つ（色素名は不変）。
 */
function useMatrixLabeler(): {
  short: (ch: string, sampleId?: string | null) => string;
  full: (ch: string, sampleId?: string | null) => string;
} {
  const global = useLabelStore((s) => s.global);
  const perSample = useLabelStore((s) => s.perSample);
  const targetFor = useLabelStore((s) => s.targetFor);
  return useMemo(() => {
    // global / perSample を購読しているので、ターゲット名を編集すると再描画される。
    void global;
    void perSample;
    // ★行列そのものはセッション共通（既定は sampleId=null）。ただし
    //   「この対照チューブの主検出器」のようにサンプルが決まっている場所では
    //   そのサンプルの個別名を出す（PerCP-Cy5.5 が s6=CD45 / s7=CD11b）。
    const t = (ch: string, sid?: string | null) => targetFor(ch, sid ?? null);
    return {
      short: (ch: string, sid?: string | null) => t(ch, sid) ?? chShort(ch),
      full: (ch: string, sid?: string | null) => {
        const x = t(ch, sid);
        return x ? `${x}（${ch}）` : ch;
      },
    };
  }, [global, perSample, targetFor]);
}

// ---------------------------------------------------------------------------
// QC コードの「なぜ問題か」を日本語1行で（設計書の裁定に沿った説明にする）
// ---------------------------------------------------------------------------
const WHY: Record<string, string> = {
  NOT_SQUARE: "行列が正方でない。チャネル数と行列の大きさが合っていないので解けない。",
  NOT_FINITE: "NaN / Inf が混じっている。逆行列が計算できず補正が全て壊れる。",
  DIAG_NOT_ONE:
    "対角が 1.0 でない。主検出器の値自体が拡大縮小され、全チャネルの強度がずれる。",
  SINGULAR:
    "行列がほぼ特異で逆行列が解けない。似た色素の行が重複していないか確認する。",
  NEGATIVE_OFFDIAG:
    "非対角が負。漏れ込みは物理的に負にならない。過剰補正になって陰性が持ち上がる。",
  IDENTITY_ROW:
    "この色素の行が全て 0（＝漏れ込み無しと宣言）。単染色があるなら実測で埋めないと、この色素の漏れ込みが一切補正されない。",
  HIGH_NOISE_GAIN:
    "この検出器はノイズが増幅される。補正後に分布が横へ広がり、陰陽の境が甘くなる。",
  ILL_CONDITIONED:
    "cond が大きい（数値的に不安定）。ただし★採否は cond ではなく残差で決める（§8.2-C16）。",
  NOT_DIAG_DOMINANT:
    "非対角が対角より大きい行がある。★異常とは限らない（PerCP-Cy5.5→BV711=2.86 は実在）。主検出器の取り違えだけ確認する。",
};

function whyOf(code: string): string {
  return WHY[code] ?? "この行列の性質について確認が要る。";
}

// ---------------------------------------------------------------------------
export default function CompView({ onClose }: CompViewProps = {}) {
  const w = useCompWorkspace();
  const [showCand, setShowCand] = useState(true);
  const [showPlots, setShowPlots] = useState(true);
  const [hover, setHover] = useState<{ i: number; j: number } | null>(null);

  const {
    work,
    n,
    dirty,
    busy,
    compKey,
    runs,
    fileMatrix,
    sel,
  } = w;

  // 直近の推定を work.channels の並びに合わせておく（セル内の「実測値」用）。
  const runAligned = useMemo(() => {
    const r = runs[0];
    if (!r || !n) return null;
    const idx = work.channels.map((c) => r.channels.indexOf(c));
    const pick = (m: number[][]) =>
      work.channels.map((_, a) =>
        work.channels.map((__, b) => {
          const i = idx[a];
          const j = idx[b];
          const v = i >= 0 && j >= 0 ? m[i]?.[j] : undefined;
          return v == null || !Number.isFinite(v) ? null : v;
        }),
      );
    return { label: r.label, meas: pick(r.measured), merged: pick(r.merged) };
  }, [runs, work.channels, n]);

  const applied = !!compKey && compKey !== "raw";
  const nErr = w.qc?.errors?.length ?? 0;

  if (!w.samples.length) {
    return (
      <div className="comp-view">
        <div className="comp-empty">
          <Icon name="comp" size={22} />
          <div className="t">サンプルが読み込まれていません</div>
          <div className="d">
            サンプルを読み込むと補正行列を編集できます（ファイルの $SPILLOVER
            読み込み・単染色からの再計算・エントリ単位の採用）。
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="comp-view">
      {/* ============================================================ 上: 操作 */}
      <div className="panel-actions comp-bar">
        <div className="comp-bar-id">
          <div className="comp-bar-title">
            <Icon name="comp" />
            補正（スピルオーバー行列）
          </div>
          <div className="comp-bar-meta">
            {/* comp_key は「いまデータに何が掛かっているか」の唯一の正本。常に出す。 */}
            <span className={"badge" + (applied ? " accent" : "")} title="適用中の comp_key">
              <span className={"dot" + (applied ? " ok" : "")} />
              {applied ? compKey!.slice(0, 8) : "raw（無補正）"}
            </span>
            <span className="badge" title="編集中の行列の出所">
              {work.source === "none" ? "—" : work.source}
            </span>
            {n ? (
              <span className="badge mono" title="行列の大きさ">
                {n}×{n}
              </span>
            ) : null}
            {nErr ? (
              <span className="badge err" title="QC エラー。この行列は採用できない">
                <span className="dot err" />
                QC エラー {nErr}
              </span>
            ) : null}
          </div>
        </div>

        <span className="sep" />

        <select
          value={w.params.base_sample_id ?? ""}
          onChange={(e) =>
            w.setParams((p) => ({ ...p, base_sample_id: e.target.value || null }))
          }
          title="★ファイルごとに $SPILLOVER が違う（検出器ゲイン差。罠 C6）。土台にするファイルを選ぶ"
        >
          {w.spillSamples.length === 0 && <option value="">（$SPILLOVER なし）</option>}
          {w.spillSamples.map((s) => (
            <option key={s.sample_id} value={s.sample_id}>
              {sampleLabel(s)}
            </option>
          ))}
        </select>
        <button
          onClick={() => w.params.base_sample_id && w.loadFile(w.params.base_sample_id)}
          disabled={!w.params.base_sample_id || busy != null}
          title="選択したファイルの $SPILLOVER をそのまま編集用に読み込む"
        >
          <Icon name="file" />
          $SPILLOVER 読込
        </button>
        <button
          onClick={() => void w.runEstimate()}
          disabled={busy != null}
          title="割り当てた単染色の対照から行列を測り直す"
        >
          {busy === "estimate" ? <span className="spinner" /> : <Icon name="reset" />}
          単染色から再計算
        </button>

        <span className="sep" />

        <button
          className={dirty ? "primary" : undefined}
          onClick={() => void w.applyMatrix()}
          disabled={busy != null || !n}
          title="PUT /api/comp。comp_key が変わり、ゲートの件数を数え直す"
        >
          {busy === "apply" ? <span className="spinner" /> : <Icon name="check" />}
          適用
        </button>
        <button
          onClick={() => void w.runResiduals()}
          disabled={busy != null}
          title={
            w.measuredPairs.length
              ? `実測で裏づけた ${w.measuredPairs.length} エントリ × 対照で測る`
              : "全ペアを測る（自家蛍光が混ざるので行列間の比較には向かない）"
          }
        >
          {busy === "resid" ? <span className="spinner" /> : <Icon name="stats" />}
          残差を測る
        </button>
        <button
          className="danger"
          onClick={() => void w.clearComp()}
          disabled={busy != null}
          title="comp_key を raw に戻す"
        >
          無補正に戻す
        </button>

        <span className="comp-bar-spacer" />

        {/* 表示の切替。チェックボックスより「計器の押しボタン」に見える。 */}
        <div className="btn-group">
          <button
            aria-pressed={showCand}
            onClick={() => setShowCand((v) => !v)}
            title="セルの下にファイル値・実測値を並べる（§2-E）"
          >
            セル内候補
          </button>
          <button
            aria-pressed={showPlots}
            onClick={() => setShowPlots((v) => !v)}
            title="補正前 / 補正後の散布図を下段に出す"
          >
            補正前後
          </button>
        </div>
        {onClose && (
          <button className="icon ghost" onClick={onClose} aria-label="補正画面を閉じる" title="閉じる">
            <Icon name="close" />
          </button>
        )}
      </div>

      {/* ====================================================== 中段: 3カラム */}
      <div className="comp-body">
        {/* ------------------------------------------------ 左: 対照の割り当て */}
        <aside className="comp-rail left">
          <ControlsPanel w={w} />
        </aside>

        {/* ------------------------------------------------------ 中央: 行列 */}
        <section className="comp-main">
          {!n ? (
            <div className="comp-empty">
              <Icon name="comp" size={22} />
              <div className="t">行列がありません</div>
              <div className="d">
                ファイルが記録している $SPILLOVER を土台にするか、割り当てた単染色の
                対照から測り直して作ります。★既定はファイルを土台に**エントリ単位**で
                上書きする運用（§8.2-C18）。
              </div>
              <div className="acts">
                <button
                  className="primary"
                  onClick={() =>
                    w.params.base_sample_id && w.loadFile(w.params.base_sample_id)
                  }
                  disabled={!w.params.base_sample_id || busy != null}
                >
                  <Icon name="file" />
                  $SPILLOVER 読込
                </button>
                <button onClick={() => void w.runEstimate()} disabled={busy != null}>
                  {busy === "estimate" ? <span className="spinner" /> : <Icon name="reset" />}
                  単染色から再計算
                </button>
              </div>
            </div>
          ) : (
            <>
              <AxisLegend runLabel={runAligned?.label ?? null} />
              <Legend showCand={showCand} hasFile={!!fileMatrix} hasMeas={!!runAligned} />
              <ManualNote w={w} />
              <MatrixTable
                w={w}
                showCand={showCand}
                runAligned={runAligned}
                hover={hover}
                setHover={setHover}
                hasErr={nErr > 0}
              />
              <MatrixHelp />
              {sel && sel.i !== sel.j && <CandidatePanel w={w} />}
              <BulkAdopt w={w} />
              <NotesBox w={w} />
            </>
          )}
        </section>

        {/* ---------------------------------------------------- 右: 診断 */}
        <aside className="comp-rail right">
          <Diagnostics w={w} />
        </aside>
      </div>

      {/* ============================== 未適用の編集（固定のアクションバー） */}
      {dirty && (
        <div className="comp-dirtybar">
          <div className="body">
            <div className="head">
              <span className="dot warn" />
              未適用の編集があります
            </div>
            <div className="sub">
              PUT /api/comp をまだ叩いていないので、プロット・ゲートの件数はまだ古い行列のまま。
              適用すると comp_key が変わり、マスクを破棄してゲートを数え直します。
            </div>
          </div>
          <button
            className="primary lg"
            onClick={() => void w.applyMatrix()}
            disabled={busy != null || !n}
          >
            {busy === "apply" ? <span className="spinner" /> : <Icon name="check" />}
            適用
          </button>
        </div>
      )}

      {/* ================================================ 下: 補正前 / 補正後 */}
      {showPlots && <BeforeAfter w={w} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 向きの明示（★間違えると行列が転置されて全チャネルが壊れる）
// ---------------------------------------------------------------------------
function AxisLegend({ runLabel }: { runLabel: string | null }) {
  return (
    <div className="comp-axis-legend">
      <span className="comp-axis-dir">
        <span className="eyebrow">行</span>
        <b>送り出す色素の主検出器</b>
      </span>
      <span className="comp-axis-dir">
        <span className="eyebrow">列</span>
        <b>受ける検出器</b>
      </span>
      <span className="comp-axis-dir">
        対角 1.0 ／ <code>TRUE = OBS @ inv(S)</code>
      </span>
      {runLabel && (
        <span className="comp-axis-dir">
          <span className="eyebrow">実測</span>
          {runLabel}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 行列の下の注意書き
// ★1行目（採否に直結する事実）だけ常に見せ、残りは畳む。壁になった文章は読まれない。
// ---------------------------------------------------------------------------
function MatrixHelp() {
  return (
    <details className="comp-card">
      <summary>行列の読み方・上書きの規則</summary>
      <div className="comp-card-body">
        <div className="hint">
          セルをクリックすると下に全候補（対照ごとの実測値・SNR・ゲート安定性まで）が出る。
          対角は 1.0 固定。
        </div>
        <div className="hint comp-flag">
          ★<b>非対角が 1 を超えても異常ではない</b>（§2-A）。PerCP-Cy5.5 → BV711 = 2.86
          は実測された正当な値で、1超を弾く実装は正しい行列を捨てる。
        </div>
        <div className="hint comp-flag">
          ★上書きは<b>エントリ単位</b>で行う（§8.2-C17）。行ごと置換すると、単染色で
          測れなかっただけの実在する漏れ込み（file の APC → BV711 = 0.2646 など）が消える。
        </div>
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// 手入力エントリの一覧（★プロット上のドラッグ補正で決めたセルもここに出る）
//
// 出所が manual のセルは「実験者が手で決めた値」なので、論文の方法欄に書ける
// ように**どのペアをいくつにしたか**をそのまま並べる。対角（self）は除く。
// ---------------------------------------------------------------------------
function ManualNote({ w }: { w: CompWorkspace }) {
  const short = useMatrixLabeler().short;
  const manual = useMemo(() => {
    const out: { from: string; to: string; v: number }[] = [];
    for (let i = 0; i < w.n; i++) {
      for (let j = 0; j < w.n; j++) {
        if (i !== j && w.work.prov[i]?.[j] === "manual") {
          out.push({ from: w.work.channels[i], to: w.work.channels[j], v: w.work.matrix[i][j] });
        }
      }
    }
    return out;
  }, [w.n, w.work]);

  if (!manual.length) return null;
  return (
    <div
      className="comp-manual-note"
      title="プロット上のドラッグ補正（補正モード）で合わせたセルもここに入る"
    >
      <span className="badge warn">手入力 {manual.length}</span>
      <span className="list truncate">
        {manual
          .slice(0, 8)
          .map((m) => `${short(m.from)}→${short(m.to)} ${m.v.toFixed(3)}`)
          .join("  /  ")}
        {manual.length > 8 ? `  ほか ${manual.length - 8} 個` : ""}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 凡例
// ---------------------------------------------------------------------------
function Legend({
  showCand,
  hasFile,
  hasMeas,
}: {
  showCand: boolean;
  hasFile: boolean;
  hasMeas: boolean;
}) {
  return (
    <div className="comp-legend">
      {PROV_ORDER.map((p) => {
        const m = provMeta(p);
        return (
          <span key={p} className={"comp-legend-item " + m.cls}>
            <span className="comp-legend-swatch" />
            {m.label}
          </span>
        );
      })}
      <span className="comp-legend-item">
        <span className="comp-legend-ramp" />
        値が大きい（&gt;1 も正当）
      </span>
      {showCand && (
        <span className="comp-legend-item">
          セル下段:
          <b className={"src " + provMeta("file").cls}>F</b>
          {hasFile ? "ファイル値" : "ファイル値（未読込）"} /
          <b className={"src " + provMeta("measured").cls}>実</b>
          {hasMeas ? "単染色の実測値" : "単染色の実測値（未計算）"}
          （クリックで採用）
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 12×12 行列（★本来の大きさで。table-layout:fixed で必ず全列が収まる）
// ---------------------------------------------------------------------------
function MatrixTable({
  w,
  showCand,
  runAligned,
  hover,
  setHover,
  hasErr,
}: {
  w: CompWorkspace;
  showCand: boolean;
  runAligned: { label: string; meas: (number | null)[][]; merged: (number | null)[][] } | null;
  hover: { i: number; j: number } | null;
  setHover: (h: { i: number; j: number } | null) => void;
  hasErr: boolean;
}) {
  const { work, sel, setSel, edit, setEdit, setEntry, fileMatrix } = w;
  const cols = work.channels.length;
  const hi = sel ?? hover;
  const lab = useMatrixLabeler();

  return (
    <div className={"comp-matrix" + (hasErr ? " has-err" : "")}>
      <table
        className={"comp-mx" + (showCand ? " with-cand" : "")}
        /* ★列数は CSS が「最低幅」を計算するのに使うデータ（色ではない）。 */
        style={{ "--comp-cols": cols } as React.CSSProperties}
      >
        <colgroup>
          <col className="comp-mx-headcol" />
          {work.channels.map((c) => (
            <col key={c} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th className="comp-mx-corner" title="行 = 送り出す色素 / 列 = 受ける検出器">
              <span className="comp-mx-corner-in">
                <span className="row">行 送り手</span>
                <span className="col">列 受け手</span>
              </span>
            </th>
            {work.channels.map((c, j) => (
              <th
                key={c}
                className={hi?.j === j ? "cross" : undefined}
                title={`受け手（検出器）: ${lab.full(c)}`}
              >
                {lab.short(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {work.channels.map((rc, i) => (
            <tr key={rc}>
              <th
                className={hi?.i === i ? "cross" : undefined}
                title={`送り手（色素の主検出器）: ${lab.full(rc)}`}
              >
                {lab.short(rc)}
              </th>
              {work.channels.map((cc, j) => {
                const v = work.matrix[i]?.[j] ?? 0;
                const p: Provenance = i === j ? "self" : (work.prov[i]?.[j] ?? "manual");
                const isSel = sel?.i === i && sel?.j === j;
                const isEdit = edit?.i === i && edit?.j === j;
                const inCross = !!hi && (hi.i === i || hi.j === j) && !isSel;
                const mag = Math.min(Math.abs(v), 1);
                const over = Math.abs(v) > 1;
                // ★負の非対角は物理的にありえない（過剰補正）。ここだけは異常として出す。
                const negative = i !== j && v < 0;
                const fv = i === j ? null : (fileMatrix?.[i]?.[j] ?? null);
                const mv = i === j ? null : (runAligned?.meas[i]?.[j] ?? null);
                const cls = [
                  "comp-cell",
                  provMeta(p).cls,
                  i === j ? "diag" : "",
                  isSel ? "sel" : "",
                  inCross ? "cross" : "",
                  over ? "over" : "",
                  negative ? "neg" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <td
                    key={cc}
                    className={cls}
                    onMouseEnter={() => setHover({ i, j })}
                    onMouseLeave={() => setHover(null)}
                    /*
                      ★0..1 の**データ**で、色ではない（濃淡は CSS が決める）。
                        非対角は 0〜0.5 に集中するので、線形のまま濃度に掛けると
                        全部ほぼ透明になり「大きい漏れ込みが目に飛び込む」目的を
                        果たさない。√ で知覚的に効く分布へ寄せる。
                    */
                    style={{ "--comp-heat": over ? 1 : Math.sqrt(mag) } as React.CSSProperties}
                  >
                    <input
                      className={
                        "comp-cell-in " +
                        (negative
                          ? "negv"
                          : over
                            ? "over"
                            : Math.abs(v) >= 0.1
                              ? "strong"
                              : "small")
                      }
                      value={isEdit ? edit!.text : cellText(v)}
                      readOnly={i === j}
                      onFocus={() => {
                        setSel({ i, j });
                        if (i !== j) setEdit({ i, j, text: String(v) });
                      }}
                      onChange={(e) => isEdit && setEdit({ i, j, text: e.target.value })}
                      onBlur={() => {
                        if (isEdit) {
                          // 空欄・変化なしは commitNumber が null を返す（＝出所を触らない）。
                          const x = commitNumber(edit!.text, v);
                          if (x != null) setEntry(i, j, x, "manual");
                          setEdit(null);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        if (e.key === "Escape") setEdit(null);
                      }}
                      title={`${work.channels[i]} → ${work.channels[j]} = ${v}（${provMeta(p).label}）`}
                    />
                    {showCand && i !== j && (
                      <div className="comp-chips">
                        <ValueChip
                          tag="F"
                          value={fv}
                          cur={v}
                          prov="file"
                          onAdopt={(x) => setEntry(i, j, x, "file")}
                          hint={`ファイル $SPILLOVER の ${work.channels[i]} → ${work.channels[j]}`}
                        />
                        <ValueChip
                          tag="実"
                          value={mv}
                          cur={v}
                          prov="measured"
                          onAdopt={(x) => setEntry(i, j, x, "measured")}
                          hint={`単染色の実測（${runAligned?.label ?? ""}）`}
                        />
                      </div>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * セル内の候補チップ（§2-E: 同じエントリに複数の説がある）。
 *
 * ★**いま採用している値と違うときだけ**描く。以前は「無い」を `F—`、
 *   「採用中」を `✓F` として常に出していたので、144セル×2個の印が並んで
 *   肝心の行列（値と漏れ込みの大きさ）が完全に埋もれた。
 *   いま採用している出所は**セル左端の帯**が既に言っているので重複でもある。
 * ★ここに出ているチップは常に「押せば値が変わる」もの。押せない印は出さない。
 */
function ValueChip({
  tag,
  value,
  cur,
  prov,
  onAdopt,
  hint,
}: {
  tag: string;
  value: number | null;
  cur: number;
  prov: Provenance;
  onAdopt: (v: number) => void;
  hint: string;
}) {
  if (value == null || !Number.isFinite(value)) return null;
  // 現在値と同じ候補は「選べる別案」ではないので出さない。
  if (Math.abs(value - cur) < 1e-9) return null;
  return (
    <button
      className={"comp-chip " + provMeta(prov).cls}
      onClick={() => onAdopt(value)}
      title={`${hint} = ${value}（クリックで採用）`}
    >
      {tag}
      {value === 0
        ? "0"
        : Math.abs(value) < 0.0005
          ? value.toExponential(0)
          : value.toFixed(3)}
    </button>
  );
}

// ---------------------------------------------------------------------------
// 選択セルの全候補（対照ごとの実測値・SNR・ゲート安定性まで。§2-E）
// ---------------------------------------------------------------------------
function CandidatePanel({ w }: { w: CompWorkspace }) {
  const { work, sel, candidates, setEntry } = w;
  const lab = useMatrixLabeler();
  if (!sel) return null;
  const cur = work.matrix[sel.i]?.[sel.j] ?? 0;
  const curProv = provMeta(work.prov[sel.i]?.[sel.j]);
  return (
    <div className="comp-card">
      <div className="comp-card-head">
        <span className="eyebrow">エントリ</span>
        <span className="pair">
          {lab.full(work.channels[sel.i])}
          <span className="arrow">→</span>
          {lab.full(work.channels[sel.j])}
        </span>
        <span className="comp-bar-spacer" />
        <span className={"badge " + curProv.cls} title={curProv.label}>
          {curProv.label}
        </span>
        <span className="badge mono" title="現在値">
          {num(cur)}
        </span>
      </div>
      <div className="comp-card-body">
        <table className="chtable comp-table">
          <thead>
            <tr>
              <th>出所</th>
              <th className="num">値</th>
              <th className="num">差</th>
              <th>採用</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((c) => {
              const same = c.value != null && Math.abs(c.value - cur) < 1e-9;
              const d = c.value == null ? null : c.value - cur;
              return (
                <tr key={c.key} className={same ? "current" : undefined}>
                  <td className={provMeta(c.prov).cls}>
                    <span className="src">{c.source}</span>
                    {same && <span className="badge accent"> 採用中</span>}
                    {c.note && <div className="sub">{c.note}</div>}
                  </td>
                  <td className="num">{num(c.value)}</td>
                  <td
                    className={
                      "num delta" + (d == null ? "" : d >= 0 ? " up" : " down")
                    }
                  >
                    {d == null ? "—" : (d >= 0 ? "+" : "") + num(d, 3)}
                  </td>
                  <td>
                    <button
                      className="sm"
                      disabled={c.value == null || !Number.isFinite(c.value) || same}
                      onClick={() => c.value != null && setEntry(sel.i, sel.j, c.value, c.prov)}
                    >
                      採用
                    </button>
                  </td>
                </tr>
              );
            })}
            {candidates.length === 0 && (
              <tr>
                <td className="empty" colSpan={4}>
                  候補がありません（ファイルを読み込むか、単染色から再計算してください）。
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <div className="comp-manual-row">
          <span className="eyebrow">手入力</span>
          <input
            key={`${sel.i}-${sel.j}-${cur}`}
            type="number"
            step={0.001}
            defaultValue={cur}
            // ★セル内の編集と同じ規則で確定する。空欄は取り消し、変化なしは何もしない
            //   （ここだけ素通しだと、欄に入って外しただけでファイル由来のセルが
            //   「手入力」に化け、未適用の編集あり扱いになる）。
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              const x = commitNumber((e.target as HTMLInputElement).value, cur);
              if (x != null) setEntry(sel.i, sel.j, x, "manual");
            }}
            onBlur={(e) => {
              const x = commitNumber(e.target.value, cur);
              if (x != null) setEntry(sel.i, sel.j, x, "manual");
              // 取り消し（空欄・読めない入力）のときは現在値に戻す。空欄のまま
              // 残すと「0 になった」ように見える（key は cur なので再描画されない）。
              else e.target.value = String(cur);
            }}
          />
          <span className="hint">
            <kbd>Enter</kbd> で確定（出所は「手入力」になる）
          </span>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 左: 単染色・未染色の割り当て + 推定パラメータ + 対照ごとの内訳
// ---------------------------------------------------------------------------
function ControlsPanel({ w }: { w: CompWorkspace }) {
  const { visibleSamples, assign, unstained, setAssign, setUnstained, params, setParams } = w;
  const lab = useMatrixLabeler();
  // 「再計算できる状態か」を先に言う。0本のまま押すと警告だけが出て終わる。
  const nAssigned = useMemo(
    () => Object.values(assign).filter(Boolean).length,
    [assign],
  );
  return (
    <div>
      <div className="comp-rail-head">
        <span className="eyebrow">単染色・未染色の割り当て</span>
        <span className="comp-bar-spacer" />
        <span className={"badge" + (nAssigned ? " accent" : " warn")}>
          {nAssigned ? `${nAssigned} 本` : "未割当"}
        </span>
      </div>
      <div className="comp-rail-body">
        {nAssigned === 0 ? (
          <div className="hint comp-flag warn">
            単染色の対照が1本も割り当てられていません。このままでは
            <b>「単染色から再計算」も「残差を測る」も動きません</b>。
            tube 名から当てられなかった場合は下の表で手で選びます。
          </div>
        ) : (
          <div className="hint">
            tube 名から推定済み。手で直せる。★CD3 APC-Fire750 の主検出器は
            <b> APC-Cy7-A</b>（APC-R700 ではない。§1.3）。
          </div>
        )}
        {/* ★2列の表ではなくカード。280px の中に名前とセレクトを横に並べると
            どちらも切れて、どのチューブに何を割り当てたのか読めなくなる。 */}
        <div className="comp-assign">
          {visibleSamples.map((s) => {
            const isUnst = unstained === s.sample_id;
            const role = isUnst ? "__unstained__" : (assign[s.sample_id] ?? "");
            return (
              <div
                key={s.sample_id}
                className={
                  "comp-assign-row" + (isUnst ? " unst" : role ? " on" : "")
                }
              >
                <div className="comp-assign-name" title={s.path}>
                  <span className="nm truncate">{sampleLabel(s)}</span>
                  {s.duplicate_of && <span className="badge warn">重複</span>}
                </div>
                <select
                  value={role}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "__unstained__") {
                      setUnstained(s.sample_id);
                      setAssign((a) => ({ ...a, [s.sample_id]: "" }));
                    } else {
                      if (unstained === s.sample_id) setUnstained(null);
                      setAssign((a) => ({ ...a, [s.sample_id]: v }));
                    }
                  }}
                >
                  <option value="">（使わない）</option>
                  <option value="__unstained__">未染色コントロール</option>
                  {s.channels
                    .filter((c) => c.is_fluor)
                    .map((c) => (
                      <option key={c.name} value={c.name}>
                        単染色: {lab.full(c.name, s.sample_id)}
                      </option>
                    ))}
                </select>
              </div>
            );
          })}
        </div>
      </div>

      <div className="comp-rail-head">
        <span className="eyebrow">推定パラメータ</span>
      </div>
      <div className="comp-rail-body">
        <div className="comp-fields">
          <label title="自家蛍光を合わせたゲートで測る（既定）">method</label>
          <span className="val">
            <select
              value={params.method}
              onChange={(e) =>
                setParams((p) => ({ ...p, method: e.target.value as "af_matched" | "classical" }))
              }
            >
              <option value="af_matched">af_matched</option>
              <option value="classical">classical</option>
            </select>
          </span>

          <label title="regress = 陰性ベースラインを引いた原点通過回帰（残差が良い）">
            行の測り方
          </label>
          <span className="val">
            <select
              value={params.row_estimator}
              onChange={(e) =>
                setParams((p) => ({
                  ...p,
                  row_estimator: e.target.value as "regress" | "median_shift",
                }))
              }
            >
              <option value="regress">regress</option>
              <option value="median_shift">median_shift</option>
            </select>
          </span>

          <label title="これ未満の SNR のエントリは採用しない">SNR ≥</label>
          <span className="val">
            <input
              type="number"
              step={0.5}
              min={0}
              value={params.snr_min}
              onChange={(e) => setParams((p) => ({ ...p, snr_min: Number(e.target.value) }))}
            />
          </span>

          <label title="未染色比がこれ未満の対照は行を測定しない（罠 C10）">輝度比 ≥</label>
          <span className="val">
            <input
              type="number"
              step={1}
              min={0}
              value={params.brightness_min}
              onChange={(e) =>
                setParams((p) => ({ ...p, brightness_min: Number(e.target.value) }))
              }
            />
          </span>

          <label title="★既定はファイルを土台にエントリ単位で上書き（§8.2-C18）">土台</label>
          <span className="val">
            <select
              value={params.merge_with}
              onChange={(e) =>
                setParams((p) => ({
                  ...p,
                  merge_with: e.target.value as "file_spillover" | "none",
                }))
              }
            >
              <option value="file_spillover">ファイル $SPILLOVER</option>
              <option value="none">単位行列（非推奨）</option>
            </select>
          </span>
        </div>
        <div className="hint">
          ★ファイルごとに $SPILLOVER が違う（All.fcs だけ PE-Cy7 の行/列が1%違う。罠 C6）。
          土台にするファイルは上のツールバーで選ぶ。
        </div>
      </div>

      {w.runs.length > 0 && <PerControl w={w} />}
    </div>
  );
}

function PerControl({ w }: { w: CompWorkspace }) {
  const lab = useMatrixLabeler();
  return (
    <>
      <div className="comp-rail-head">
        <span className="eyebrow">再計算の内訳（対照ごと）</span>
      </div>
      <div className="comp-rail-body">
        {w.runs.map((r) => {
          const rms = residLevel(r.qc?.residual_rms, RESID_RMS_OK);
          const mx = residLevel(r.qc?.residual_max, RESID_MAX_OK, "warn");
          const nMeas = r.provenance.flat().filter((p) => p === "measured").length;
          return (
            <div key={r.id} className="comp-run">
              <div className="comp-run-title">{r.label}</div>
              <div className="comp-chiprow">
                <span className={"badge" + (rms === "none" ? "" : " " + rms)}>
                  RMS {num(r.qc?.residual_rms, 3)}
                </span>
                <span className={"badge" + (mx === "none" ? "" : " " + mx)}>
                  max {num(r.qc?.residual_max, 3)}
                </span>
                <span className="badge" title="数値的な解きにくさ。採否の基準ではない">
                  cond₂ {num(r.qc?.cond_2, 2)}
                </span>
                <span className={"badge" + (nMeas ? " " + provMeta("measured").cls : "")}>
                  実測 {nMeas}
                </span>
              </div>
              <table className="chtable comp-table">
                <thead>
                  <tr>
                    <th>対照</th>
                    <th>主検出器</th>
                    <th className="num">未染色比</th>
                  </tr>
                </thead>
                <tbody>
                  {r.perControl.map((pc) => (
                    <tr
                      key={`${r.id}:${pc.sample_id}:${pc.primary_channel}`}
                      title={`${pc.reason ?? ""}｜採用エントリ: ${
                        Object.entries(pc.accepted ?? {})
                          .filter(([, v]) => v)
                          .map(([k]) => lab.short(k))
                          .join(", ") || "—"
                      }`}
                    >
                      <td>
                        <span className="truncate">{sampleTube(w.samples, pc.sample_id)}</span>
                      </td>
                      <td title={lab.full(pc.primary_channel, pc.sample_id)}>
                        {lab.short(pc.primary_channel, pc.sample_id)}
                      </td>
                      {/* ★輝度不足の対照は行を測定していない（罠 C10）。見分けが要る。 */}
                      <td className={"num" + (pc.usable === false ? " sev-err" : "")}>
                        {pc.usable === false && <span className="dot err" />}×
                        {num(pc.brightness_ratio, 1)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// まとめて採用 / メモ
// ---------------------------------------------------------------------------
function BulkAdopt({ w }: { w: CompWorkspace }) {
  const { fileMatrix, baseSample, runs, adoptWhole, n } = w;
  if (!n || (!fileMatrix && runs.length === 0)) return null;
  return (
    <details className="comp-card">
      <summary>まとめて採用（行単位ではなく全エントリ）</summary>
      <div className="comp-card-body">
        <div className="hint comp-flag">
          ★行単位の置換は禁止（§8.2-C17）。ここは「全エントリを一括で置き換える」操作で、
          置き換えたあとに個別のセルを実測値に差し替えていく使い方をする。
        </div>
        <div className="comp-stack">
          {fileMatrix && (
            <button
              onClick={() =>
                adoptWhole(
                  fileMatrix,
                  "file",
                  "file_spillover",
                  `${baseSample ? sampleLabel(baseSample) : ""} の $SPILLOVER を全エントリ採用`,
                )
              }
            >
              <span>ファイル $SPILLOVER を全エントリ採用</span>
              <span className="badge">{baseSample ? sampleLabel(baseSample) : "—"}</span>
            </button>
          )}
          {runs.map((r) => (
            <button
              key={r.id}
              onClick={() =>
                adoptWhole(
                  r.merged,
                  "measured",
                  r.params.merge_with === "none" ? "measured" : "merged",
                  `推奨値（${r.label}）を全エントリ採用`,
                )
              }
              title={`残差 RMS ${num(r.qc?.residual_rms)} / max ${num(r.qc?.residual_max)}`}
            >
              <span>推奨値を全エントリ採用（{r.label}）</span>
              <span
                className={
                  "badge " + residLevel(r.qc?.residual_rms, RESID_RMS_OK).replace("none", "")
                }
              >
                RMS {num(r.qc?.residual_rms, 3)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </details>
  );
}

function NotesBox({ w }: { w: CompWorkspace }) {
  return (
    <details className="comp-card">
      <summary>メモ（ワークシートに保存される）</summary>
      <div className="comp-card-body">
        <textarea
          className="comp-notes-area"
          value={w.work.notes}
          onChange={(e) => w.setNotes(e.target.value)}
          rows={3}
          placeholder="例: file $SPILLOVER の A488 行が恒等だったため実測 0.574 で上書き。PerCP 行は実測が 0.69-0.79 倍。"
        />
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// 右: 診断
//
// ★「この行列を使ってよいか」を最初の一画面で言い切る。以前は数値と件数が
//   並ぶだけで、エラーが出ていても気づかずに次の作業へ進めた。
// ---------------------------------------------------------------------------
function Diagnostics({ w }: { w: CompWorkspace }) {
  const { qc, cond2, det, noiseGain, residRms, residMax, residNote, measuredResid, compKey } = w;
  const lab = useMatrixLabeler();
  const applied = !!compKey && compKey !== "raw";
  const noise = useMemo(
    () => Object.entries(noiseGain).sort((a, b) => b[1] - a[1]),
    [noiseGain],
  );
  const errors = qc?.errors ?? [];
  const warnings = qc?.warnings ?? [];

  const rmsLevel = residLevel(residRms, RESID_RMS_OK);
  const maxLevel = residLevel(residMax, RESID_MAX_OK, "warn");

  // ★採否の裁定（§8.2-C16）: cond ではなく**残差**。エラーは無条件で不合格。
  const verdict: { level: Level; head: string; sub: string } = errors.length
    ? {
        level: "err",
        head: `QC エラー ${errors.length} 件`,
        sub: "この行列は採用できない。下の指摘を直してから適用する。",
      }
    : rmsLevel === "err"
      ? {
          level: "err",
          head: "残差が目安を超えている",
          sub: `RMS ${num(residRms, 3)} ≥ ${RESID_RMS_OK}。採否はこの数字で決める。`,
        }
      : warnings.length || maxLevel === "warn"
        ? {
            level: "warn",
            head: warnings.length ? `警告 ${warnings.length} 件` : "残差 max が目安を超えている",
            sub: "致命的ではないが、指摘の中身を見てから採否を決める。",
          }
        : rmsLevel === "ok"
          ? {
              level: "ok",
              head: "残差は目安の内側",
              sub: `RMS ${num(residRms, 3)} / max ${num(residMax, 3)}。この行列は採用できる。`,
            }
          : {
              level: "none",
              head: "残差は未測定",
              sub: applied
                ? "「残差を測る」を押すと、適用中の行列で実測する。"
                : "まだ補正を適用していない（comp_key = raw）。",
            };

  return (
    <div>
      <div className="comp-rail-head">
        <span className="eyebrow">診断</span>
        <span className="comp-bar-spacer" />
        <span className={"badge" + (applied ? " accent" : "")}>
          {applied ? "適用中" : "無補正"}
        </span>
      </div>

      {/* 採否の裁定。★不合格は見落とせないように面ごと色を変える。 */}
      <div className={"comp-verdict " + verdict.level}>
        <span
          className={
            "dot" + (verdict.level === "none" ? "" : " " + verdict.level)
          }
        />
        <div className="body">
          <div className="head">{verdict.head}</div>
          <div className="sub">{verdict.sub}</div>
        </div>
      </div>

      <div className="comp-rail-body">
        <div className="comp-metrics">
          <div className={"comp-metric is-" + rmsLevel} title="採否はこれで決める">
            <span className="k">残差 RMS</span>
            <span className="v">
              {num(residRms, 3)}
              <span className="lim">&lt; {RESID_RMS_OK}</span>
            </span>
          </div>
          <div className={"comp-metric is-" + maxLevel}>
            <span className="k">残差 max</span>
            <span className="v">
              {num(residMax, 3)}
              <span className="lim">&lt; {RESID_MAX_OK}</span>
            </span>
          </div>
        </div>
        <div className="hint">{residNote}</div>
        {measuredResid && (
          <div className="hint">
            測定 {measuredResid.n ?? measuredResid.entries.length} ペア: 生 RMS{" "}
            {num(measuredResid.rms_raw)} / max {num(measuredResid.max_raw)} → 補正後 RMS{" "}
            {num(measuredResid.rms_comp)} / max {num(measuredResid.max_comp)}
          </div>
        )}
        <div className="hint comp-flag">
          ★採否は cond ではなく<b>残差</b>で判定する（§8.2-C16）。cond が最良だった行列が
          残差ではファイル行列より悪かった実例がある。
        </div>

        <div className="comp-metrics">
          <div className="comp-metric aux" title="数値的な解きにくさ。採否の基準ではない">
            <span className="k">cond₂</span>
            <span className="v">{num(cond2, 2)}</span>
          </div>
          <div className="comp-metric aux" title="0 に近いと特異（解けない）">
            <span className="k">det</span>
            <span className="v">{num(det, 4)}</span>
          </div>
        </div>
      </div>

      {noise.length > 0 && (
        <details className="comp-card" open>
          <summary>ノイズ増幅率（検出器ごと）</summary>
          <div className="comp-card-body">
            <table className="chtable comp-table">
              <tbody>
                {noise.map(([ch, g]) => (
                  <tr key={ch} title={lab.full(ch)}>
                    <td>
                      <span className="truncate">{lab.short(ch)}</span>
                    </td>
                    {/* 3倍超は補正後の分布が目に見えて広がる。段階で示す。 */}
                    <td className={"num" + (g > 3 ? " sev-err" : g > 2 ? " sev-warn" : "")}>
                      {g.toFixed(2)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="hint">
              補正で分散が何倍に広がるか。大きい検出器は補正後に分布が横へ広がる。
            </div>
          </div>
        </details>
      )}

      <div className="comp-rail-head">
        <span className="eyebrow">QC の指摘</span>
        <span className="comp-bar-spacer" />
        <span className={"badge" + (errors.length ? " err" : "")}>
          {errors.length ? <span className="dot err" /> : null}
          エラー {errors.length}
        </span>
        <span className={"badge" + (warnings.length ? " warn" : "")}>
          {warnings.length ? <span className="dot warn" /> : null}
          警告 {warnings.length}
        </span>
      </div>
      <div className="comp-rail-body">
        {errors.map((e, i) => (
          <Issue
            key={`e${i}`}
            kind="err"
            code={e.code}
            ch={e.ch ? lab.short(e.ch) : e.ch}
            detail={e.detail}
          />
        ))}
        {warnings.map((v, i) => (
          <Issue
            key={`w${i}`}
            kind="warn"
            code={v.code}
            ch={v.ch ? lab.short(v.ch) : v.ch}
            detail={v.detail}
          />
        ))}
        {!errors.length && !warnings.length && (
          <div className="hint">
            {applied
              ? "適用中の行列に QC の指摘はありません。"
              : "まだ補正を適用していません（comp_key = raw）。"}
          </div>
        )}

        <div className="hint comp-flag">
          ★<b>非対角が 1 を超えていても異常ではない</b>（§2-A）。PerCP-Cy5.5 → BV711 = 2.86
          は実測された正当な値で、1超を弾く実装は正しい行列を捨てる。
        </div>
      </div>
    </div>
  );
}

function Issue({
  kind,
  code,
  ch,
  detail,
}: {
  kind: "err" | "warn";
  code: string;
  ch?: string | null;
  detail?: string;
}) {
  return (
    <div className={"comp-issue " + kind}>
      <div className="comp-issue-head">
        <span className={"dot " + kind} />
        <span className="comp-issue-code">{code}</span>
        {ch ? <span className="badge">{ch}</span> : null}
      </div>
      {detail && <div className="comp-issue-detail">{detail}</div>}
      <div className="comp-issue-why">{whyOf(code)}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 下: 補正前 / 補正後の散布図
//
// ★comp_key を明示して同じ2チャネルを2回描く。左は必ず 'raw'、右は適用中の行列。
//   これが無いと行列をいじった結果が分からない。
//   （未適用の編集はサーバに無いので「適用」を押すまで右には出ない。明示する）
// ---------------------------------------------------------------------------
function BeforeAfter({ w }: { w: CompWorkspace }) {
  const { work, sel, compKey, dirty, assign } = w;
  const samples = useSessionStore((s) => s.samples);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const specs = useDisplayStore((s) => s.specs);

  const lab = useMatrixLabeler();
  const [follow, setFollow] = useState(true);
  const [sampleId, setSampleId] = useState<string | null>(null);
  const [xCh, setXCh] = useState<string | null>(null);
  const [yCh, setYCh] = useState<string | null>(null);

  // 選択セルに追従する（行=送り手を X、列=受け手を Y に取ると漏れ込みが斜めに見える）。
  useEffect(() => {
    if (!follow || !sel || sel.i === sel.j) return;
    const from = work.channels[sel.i];
    const to = work.channels[sel.j];
    if (!from || !to) return;
    setXCh(from);
    setYCh(to);
    // その色素の単染色対照があればそれを見るのが一番はっきりする。
    const ctrl = Object.entries(assign).find(([, ch]) => ch === from)?.[0];
    if (ctrl) setSampleId(ctrl);
  }, [follow, sel, work.channels, assign]);

  const sid = sampleId ?? activeSampleId ?? samples[0]?.sample_id ?? null;
  const sample = samples.find((s) => s.sample_id === sid) ?? null;
  const chNames = useMemo(() => sample?.channels.map((c) => c.name) ?? [], [sample]);
  const x = xCh && chNames.includes(xCh) ? xCh : (chNames.find((c) => c === "FSC-A") ?? chNames[0] ?? null);
  const y = yCh && chNames.includes(yCh) ? yCh : (chNames.find((c) => c === "SSC-A") ?? chNames[1] ?? null);

  const specFor = useCallback(
    (ch: string | null): DisplaySpec => {
      if (!ch) return { type: "linear", T: 262144 };
      const meta = sample?.channels.find((c) => c.name === ch);
      return specs[ch] ?? defaultSpecFor(ch, !!meta?.is_fluor);
    },
    [specs, sample],
  );
  const xSpec = specFor(x);
  const ySpec = specFor(y);
  // ★左右で軸を必ず揃える（自動レンジだと補正前後で軸が変わって比較にならない）。
  const xRange = fallbackDisplayRange(xSpec);
  const yRange = fallbackDisplayRange(ySpec);

  const applied = !!compKey && compKey !== "raw";

  return (
    <div className="comp-ba">
      <div className="comp-ba-bar">
        <span className="eyebrow">補正前 / 補正後</span>
        <label className="chk" title="行列のセルを選ぶと、その色素→検出器の組み合わせに切り替える">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          選択セルに追従
        </label>
        <select value={sid ?? ""} onChange={(e) => setSampleId(e.target.value || null)}>
          {samples.map((s) => (
            <option key={s.sample_id} value={s.sample_id}>
              {sampleLabel(s)}
            </option>
          ))}
        </select>
        <label className="chk">
          X
          <select
            value={x ?? ""}
            onChange={(e) => {
              setFollow(false);
              setXCh(e.target.value);
            }}
          >
            {chNames.map((c) => (
              <option key={c} value={c}>
                {lab.full(c, sid)}
              </option>
            ))}
          </select>
        </label>
        <label className="chk">
          Y
          <select
            value={y ?? ""}
            onChange={(e) => {
              setFollow(false);
              setYCh(e.target.value);
            }}
          >
            {chNames.map((c) => (
              <option key={c} value={c}>
                {lab.full(c, sid)}
              </option>
            ))}
          </select>
        </label>
        {/* ★適用ボタンはここに重ねない。下端の固定バーが常に出ているので、
            同じ操作が2箇所にあるとどちらが効いたのか分からなくなる。 */}
        {dirty && <span className="badge warn">未適用の編集は右に出ない</span>}
      </div>

      <div className="comp-ba-row">
        <MiniPlot
          title="補正前（raw）"
          sampleId={sid}
          x={x}
          y={y}
          xSpec={xSpec}
          ySpec={ySpec}
          xRange={xRange}
          yRange={yRange}
          compKey="raw"
        />
        <MiniPlot
          title={applied ? `補正後（${compKey!.slice(0, 8)}）` : "補正後（未適用）"}
          sampleId={applied ? sid : null}
          x={x}
          y={y}
          xSpec={xSpec}
          ySpec={ySpec}
          xRange={xRange}
          yRange={yRange}
          compKey={compKey}
          placeholder={applied ? undefined : "「適用」を押すと補正後がここに出る"}
        />
        <div className="comp-ba-why">
          <div className="hint">
            左右で軸レンジを揃えてある（自動レンジだと補正前後で軸が動いて比較にならない）。
            行列のセルを選ぶと <b>X = 送り手の色素</b> / <b>Y = 受け手の検出器</b>
            に切り替わり、その色素の単染色対照があればそれを表示する。
          </div>
          <div className="hint">
            補正が正しければ、右では陽性集団が <b>Y 方向に持ち上がらず水平</b>になる。
            斜めに残っていれば補正不足、下へ折れていれば過剰補正。
          </div>
          <div className="hint comp-flag">
            ★数値での採否は目視ではなく<b>残差</b>で決める（§8.2-C16）。「残差を測る」を押す。
          </div>
        </div>
      </div>
    </div>
  );
}

interface MiniPlotProps {
  title: string;
  sampleId: string | null;
  x: string | null;
  y: string | null;
  xSpec: DisplaySpec;
  ySpec: DisplaySpec;
  xRange: [number, number];
  yRange: [number, number];
  compKey: string | null;
  placeholder?: string;
}

const PW = 285;
const PH = 200;
const ML = 42;
const MB = 26;
const MT = 6;
const MR = 6;
/** データ領域（版面の内側）。canvas はここと **同じ大きさ**にする。 */
const IW = PW - ML - MR;
const IH = PH - MT - MB;

/**
 * 寸法を CSS へ渡す。
 * ★数字は JS 側を正本にする（fitCanvas と versus 版面の位置合わせが同じ値を
 *   見ないとビンが滲む）。CSS に同じ数字を書き写すと必ず片方だけ直される。
 */
const MINI_VARS = {
  "--mini-w": `${PW}px`,
  "--mini-h": `${PH}px`,
  "--mini-l": `${ML}px`,
  "--mini-t": `${MT}px`,
  "--mini-iw": `${IW}px`,
  "--mini-ih": `${IH}px`,
} as React.CSSProperties;

/** comp_key を明示して1枚だけ描く小さい密度プロット（before/after 比較用）。 */
function MiniPlot(props: MiniPlotProps) {
  const { title, sampleId, x, y, xSpec, ySpec, xRange, yRange, compKey, placeholder } = props;
  const label = useMatrixLabeler().short;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [data, setData] = useState<{
    rank: Float32Array;
    bins: number;
    xr: [number, number];
    yr: [number, number];
    ticks?: { x: Tick[]; y: Tick[] };
    nEvents: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const cmap = useDisplayStore((s) => s.plot.colormap);
  const reverse = useDisplayStore((s) => s.plot.colormapReverse);
  const background = useDisplayStore((s) => s.plot.background);
  const pushError = useUIStore((s) => s.pushError);

  const xsKey = JSON.stringify(xSpec);
  const ysKey = JSON.stringify(ySpec);
  const xrKey = JSON.stringify(xRange);
  const yrKey = JSON.stringify(yRange);

  useEffect(() => {
    abortRef.current?.abort();
    if (!sampleId || !x || !y) {
      setData(null);
      setErr(null);
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setErr(null);
    (async () => {
      try {
        const res: GridResponse = await api.plot.grid(
          {
            sample_id: sampleId,
            x: { channel: x, display: xSpec, range: xRange, range_space: "display" },
            y: { channel: y, display: ySpec, range: yRange, range_space: "display" },
            gate_id: null,
            bins: 128,
            sigma: 1.2,
            comp_key: compKey,
            show_outliers: false,
          },
          { signal: ctrl.signal },
        );
        const rank = await decodeRank(res.rank);
        if (ctrl.signal.aborted) return;
        setData({
          rank,
          bins: res.bins,
          xr: res.x_range,
          yr: res.y_range,
          ticks: res.ticks,
          nEvents: res.n_events,
        });
      } catch (e) {
        if (e instanceof APIError && e.kind === "aborted") return;
        const ae = pushError(e, "補正前後プロットの取得");
        setErr(ae.userMessage);
        setData(null);
      } finally {
        if (abortRef.current === ctrl) setLoading(false);
      }
    })();
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sampleId, x, y, compKey, xsKey, ysKey, xrKey, yrKey, pushError]);

  /**
   * canvas は**密度の絵だけ**を描く。
   * ★版面の枠と目盛は SVG に移した。canvas に描くとテーマのトークンが使えず
   *   生の灰色（#d9dcdf / #6b7075）を焼き込むことになり、暗いテーマで浮く。
   */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = fitCanvas(canvas, IW, IH);
    if (!ctx) return;
    if (!data) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const img = rankGridToImageData(data.rank, data.bins, cmap, { reverse, background });
    drawGrid(ctx, img, []);
  }, [data, cmap, reverse, background]);

  // 目盛（サーバが display space の pos で返す）。
  const xTicks = useMemo(() => {
    if (!data) return [];
    const [lo, hi] = data.xr;
    if (hi === lo) return [];
    return (data.ticks?.x ?? [])
      .map((t) => ({ label: t.label, px: ML + ((t.pos - lo) / (hi - lo)) * IW }))
      .filter((t) => t.px >= ML - 1 && t.px <= ML + IW + 1);
  }, [data]);
  const yTicks = useMemo(() => {
    if (!data) return [];
    const [lo, hi] = data.yr;
    if (hi === lo) return [];
    return (data.ticks?.y ?? [])
      .map((t) => ({ label: t.label, py: MT + IH - ((t.pos - lo) / (hi - lo)) * IH }))
      .filter((t) => t.py >= MT - 1 && t.py <= MT + IH + 1);
  }, [data]);

  const showOver = loading || !!err || !!placeholder || !data;

  return (
    <div className="comp-mini" style={MINI_VARS}>
      <div className="comp-mini-head">
        <span className="eyebrow">{title}</span>
      </div>
      <div className="comp-mini-canvas">
        {/* ★描くものがあるときは背景を白でも必ず塗る（PlotView と同じ理由）。
            密度の空ビンは透明で描くので、塗らないと下のカードの色が透けて
            「背景: 白」が効かない。
            ★まだ描くものが無い（案内文・エラーを出す）間は塗らない。
            案内文の色はカードの面に合わせてあるので、白地に載ると読みにくい。 */}
        <canvas
          ref={canvasRef}
          className="comp-mini-cv"
          style={data ? { background: backgroundCss(background) } : undefined}
        />
        <svg className="comp-mini-ax" width={PW} height={PH} aria-hidden="true">
          <rect className="frame" x={ML + 0.5} y={MT + 0.5} width={IW - 1} height={IH - 1} />
          {xTicks.map((t) => (
            <g key={`x${t.label}`}>
              <line className="tick" x1={t.px} y1={MT + IH} x2={t.px} y2={MT + IH + 3} />
              <text className="ticklbl" x={t.px} y={MT + IH + 5} textAnchor="middle" dominantBaseline="hanging">
                {t.label}
              </text>
            </g>
          ))}
          {yTicks.map((t) => (
            <g key={`y${t.label}`}>
              <line className="tick" x1={ML - 3} y1={t.py} x2={ML} y2={t.py} />
              <text className="ticklbl" x={ML - 5} y={t.py} textAnchor="end" dominantBaseline="middle">
                {t.label}
              </text>
            </g>
          ))}
        </svg>
        {showOver && (
          <div className="comp-mini-over">
            {err ? (
              <span className="badge err">
                <span className="dot err" />
                {err}
              </span>
            ) : loading ? (
              <span className="spinner" />
            ) : (
              (placeholder ?? "—")
            )}
          </div>
        )}
      </div>
      <div className="comp-mini-foot" title={`X ${x ?? "—"} / Y ${y ?? "—"}`}>
        <span className="truncate">
          X {x ? label(x, sampleId) : "—"} / Y {y ? label(y, sampleId) : "—"}
        </span>
        {data ? <span className="ev">{data.nEvents.toLocaleString()} ev</span> : null}
      </div>
    </div>
  );
}
