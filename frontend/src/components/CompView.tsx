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
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import api, { APIError } from "../api/client.ts";
import type { DisplaySpec, GridResponse, Provenance, Tick } from "../api/types.ts";
import { decodeRank } from "../render/decode.ts";
import { rankGridToImageData } from "../render/colormap.ts";
import { fitCanvas } from "../render/canvas.ts";
import {
  defaultSpecFor,
  fallbackDisplayRange,
  useDisplayStore,
} from "../store/display.ts";
import { useLabelStore } from "../store/labels.ts";
import { useSessionStore } from "../store/session.ts";
import { useUIStore } from "../store/ui.ts";
import {
  ERR,
  MUTED,
  OKC,
  PROV_COLOR,
  WARN,
  provColor,
  cellText,
  num,
  sampleLabel,
  sampleTube,
  useCompWorkspace,
} from "./CompEditor.tsx";
import type { CompWorkspace } from "./CompEditor.tsx";

export interface CompViewProps {
  /** 「閉じる」で単一プロットに戻る。 */
  onClose?: () => void;
}

const LINE = "#e2e5e8";
const PANEL = "#fafbfc";
const ACCENT = "#1f4e79";
/** 非対角が 1 を超えるセル。★異常ではない（§2-A）ので赤ではなくこの色で「大きい」とだけ示す。 */
const BIG = "#6b3fa0";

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

  if (!w.samples.length) {
    return (
      <div className="placeholder" style={{ padding: 24 }}>
        サンプルを読み込むと補正行列を編集できます（ファイルの $SPILLOVER
        読み込み・単染色からの再計算・エントリ単位の採用）。
      </div>
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        minWidth: 0,
        fontSize: 12,
      }}
    >
      {/* ============================================================ 上: 操作 */}
      <div
        className="panel-actions"
        style={{ borderBottom: `1px solid ${LINE}`, background: PANEL }}
      >
        <b style={{ fontSize: 13 }}>補正（スピルオーバー行列）</b>
        <select
          value={w.params.base_sample_id ?? ""}
          onChange={(e) =>
            w.setParams((p) => ({ ...p, base_sample_id: e.target.value || null }))
          }
          title="★ファイルごとに $SPILLOVER が違う（検出器ゲイン差。罠 C6）。土台にするファイルを選ぶ"
          style={{ maxWidth: 200 }}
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
          $SPILLOVER 読込
        </button>
        <button onClick={() => void w.runEstimate()} disabled={busy != null}>
          {busy === "estimate" ? "計算中…" : "単染色から再計算"}
        </button>
        <button
          onClick={() => void w.applyMatrix()}
          disabled={busy != null || !n}
          style={
            dirty
              ? { fontWeight: 700, background: ACCENT, color: "#fff", borderColor: ACCENT }
              : undefined
          }
        >
          {busy === "apply" ? "適用中…" : "適用"}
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
          {busy === "resid" ? "測定中…" : "残差を測る"}
        </button>
        <button onClick={() => void w.clearComp()} disabled={busy != null}>
          無補正に戻す
        </button>
        {dirty && (
          <span className="badge warn" title="PUT /api/comp をまだ叩いていない">
            未適用の編集あり
          </span>
        )}
        <span style={{ flex: 1 }} />
        <label className="chk" title="セルの下にファイル値・実測値を並べる（§2-E）">
          <input
            type="checkbox"
            checked={showCand}
            onChange={(e) => setShowCand(e.target.checked)}
          />
          セル内に候補
        </label>
        <label className="chk">
          <input
            type="checkbox"
            checked={showPlots}
            onChange={(e) => setShowPlots(e.target.checked)}
          />
          補正前後の比較
        </label>
        {onClose && <button onClick={onClose}>閉じる</button>}
      </div>

      {/* ====================================================== 中段: 3カラム */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "250px minmax(0, 1fr) 290px",
        }}
      >
        {/* ------------------------------------------------ 左: 対照の割り当て */}
        <aside
          style={{
            borderRight: `1px solid ${LINE}`,
            overflow: "auto",
            minHeight: 0,
            background: "#fff",
          }}
        >
          <ControlsPanel w={w} />
        </aside>

        {/* ------------------------------------------------------ 中央: 行列 */}
        <section
          style={{
            overflow: "auto",
            minHeight: 0,
            minWidth: 0,
            padding: "8px 10px 12px",
          }}
        >
          <div style={{ color: MUTED, marginBottom: 4, fontSize: 11, lineHeight: 1.45 }}>
            向き: <b>行 = 送り出す色素の主検出器 / 列 = 受ける検出器</b>
            、対角 1.0、補正は <code>TRUE = OBS @ inv(S)</code>
            {" ／ comp_key: "}
            <b>{!compKey || compKey === "raw" ? "raw（無補正）" : compKey.slice(0, 8)}</b>
            {" ／ 編集中の出所: "}
            {work.source === "none" ? "—" : work.source}
            {runAligned ? ` ／ 実測: ${runAligned.label}` : ""}
          </div>

          {!n ? (
            <div className="hint">
              行列がありません。「$SPILLOVER 読込」か「単染色から再計算」で作ってください。
            </div>
          ) : (
            <>
              <Legend showCand={showCand} hasFile={!!fileMatrix} hasMeas={!!runAligned} />
              <ManualNote w={w} />
              <MatrixTable
                w={w}
                showCand={showCand}
                runAligned={runAligned}
                hover={hover}
                setHover={setHover}
              />
              <div className="hint" style={{ marginTop: 5 }}>
                セルをクリックすると下に全候補（対照ごとの実測値・SNR・ゲート安定性まで）が出る。
                対角は 1.0 固定。★<b>非対角が 1 を超えても異常ではない</b>（§2-A。
                PerCP-Cy5.5 → BV711 = 2.86 は実測された正当な値）。★上書きは
                <b>エントリ単位</b>で行う（§8.2-C17。行ごと置換すると、単染色で測れなかった
                だけの実在する漏れ込み（file の APC → BV711 = 0.2646 など）が消える）。
              </div>
              {sel && sel.i !== sel.j && <CandidatePanel w={w} />}
              <BulkAdopt w={w} />
              <NotesBox w={w} />
            </>
          )}
        </section>

        {/* ---------------------------------------------------- 右: 診断 */}
        <aside
          style={{
            borderLeft: `1px solid ${LINE}`,
            overflow: "auto",
            minHeight: 0,
            background: PANEL,
          }}
        >
          <Diagnostics w={w} />
        </aside>
      </div>

      {/* ================================================ 下: 補正前 / 補正後 */}
      {showPlots && (
        <div style={{ borderTop: `1px solid ${LINE}`, background: "#fff" }}>
          <BeforeAfter w={w} />
        </div>
      )}
    </div>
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
      style={{
        margin: "0 0 5px",
        padding: "3px 7px",
        fontSize: 11,
        lineHeight: 1.5,
        color: PROV_COLOR.manual.fg,
        background: PROV_COLOR.manual.bg,
        border: `1px solid ${PROV_COLOR.manual.fg}55`,
        borderRadius: 4,
      }}
      title="プロット上のドラッグ補正（補正モード）で合わせたセルもここに入る"
    >
      手入力のエントリ <b>{manual.length}</b> 個:{" "}
      {manual
        .slice(0, 8)
        .map((m) => `${short(m.from)}→${short(m.to)} ${m.v.toFixed(3)}`)
        .join(" / ")}
      {manual.length > 8 ? ` ほか ${manual.length - 8} 個` : ""}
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
    <div style={{ display: "flex", flexWrap: "wrap", gap: "3px 12px", marginBottom: 5 }}>
      {(Object.keys(PROV_COLOR) as Provenance[]).map((p) => (
        <span key={p} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
          <span
            style={{
              width: 10,
              height: 10,
              background: provColor(p).bg,
              border: `1px solid ${provColor(p).fg}`,
              display: "inline-block",
            }}
          />
          <span style={{ color: MUTED }}>{provColor(p).label}</span>
        </span>
      ))}
      {showCand && (
        <span style={{ color: MUTED }}>
          セル下段: <b style={{ color: PROV_COLOR.file.fg }}>F</b>=
          {hasFile ? "ファイル値" : "ファイル値（未読込）"} /{" "}
          <b style={{ color: PROV_COLOR.measured.fg }}>実</b>=
          {hasMeas ? "単染色の実測値" : "単染色の実測値（未計算）"}
          （クリックで採用）
        </span>
      )}
      <span style={{ color: BIG }}>■ 太いバー = 値が大きい（&gt;1 も正当）</span>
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
}: {
  w: CompWorkspace;
  showCand: boolean;
  runAligned: { label: string; meas: (number | null)[][]; merged: (number | null)[][] } | null;
  hover: { i: number; j: number } | null;
  setHover: (h: { i: number; j: number } | null) => void;
}) {
  const { work, sel, setSel, edit, setEdit, setEntry, fileMatrix } = w;
  const cols = work.channels.length;
  const hi = sel ?? hover;
  const lab = useMatrixLabeler();

  return (
    <div style={{ overflow: "auto", border: `1px solid ${LINE}`, borderRadius: 3 }}>
      <table
        style={{
          borderCollapse: "collapse",
          tableLayout: "fixed",
          width: "100%",
          minWidth: 88 + cols * (showCand ? 52 : 44),
          fontSize: 11,
        }}
      >
        <colgroup>
          <col style={{ width: 88 }} />
          {work.channels.map((c) => (
            <col key={c} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th
              style={{
                position: "sticky",
                left: 0,
                top: 0,
                zIndex: 3,
                background: PANEL,
                border: `1px solid ${LINE}`,
                padding: "3px 4px",
                fontSize: 9,
                color: MUTED,
              }}
              title="行 = 送り出す色素 / 列 = 受ける検出器"
            >
              送り手＼受け手
            </th>
            {work.channels.map((c, j) => (
              <th
                key={c}
                title={`受け手（検出器）: ${lab.full(c)}`}
                style={{
                  position: "sticky",
                  top: 0,
                  zIndex: 2,
                  background: hi?.j === j ? "#dce8f4" : PANEL,
                  border: `1px solid ${LINE}`,
                  padding: "3px 2px",
                  fontWeight: hi?.j === j ? 700 : 500,
                  fontSize: 10,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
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
                title={`送り手（色素の主検出器）: ${lab.full(rc)}`}
                style={{
                  position: "sticky",
                  left: 0,
                  zIndex: 1,
                  background: hi?.i === i ? "#dce8f4" : PANEL,
                  border: `1px solid ${LINE}`,
                  padding: "2px 5px",
                  textAlign: "left",
                  fontWeight: hi?.i === i ? 700 : 500,
                  fontSize: 10,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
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
                const fv = i === j ? null : (fileMatrix?.[i]?.[j] ?? null);
                const mv = i === j ? null : (runAligned?.meas[i]?.[j] ?? null);
                return (
                  <td
                    key={cc}
                    onMouseEnter={() => setHover({ i, j })}
                    onMouseLeave={() => setHover(null)}
                    style={{
                      border: isSel
                        ? `2px solid ${ACCENT}`
                        : inCross
                          ? "1px solid #b9cde0"
                          : `1px solid ${LINE}`,
                      padding: 0,
                      background: provColor(p).bg,
                      verticalAlign: "top",
                    }}
                  >
                    <input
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
                      title={`${work.channels[i]} → ${work.channels[j]} = ${v}（${provColor(p).label}）`}
                      style={{
                        width: "100%",
                        border: "none",
                        background: "transparent",
                        textAlign: "right",
                        padding: "1px 3px",
                        font: "inherit",
                        lineHeight: 1.2,
                        color: over ? BIG : provColor(p).fg,
                        fontWeight: i === j ? 400 : Math.abs(v) >= 0.1 ? 700 : 400,
                        cursor: i === j ? "default" : "text",
                      }}
                    />
                    {/* 値の大きさ（★>1 は異常ではないので色を変えるだけ） */}
                    {i !== j && (
                      <div style={{ height: 2, background: "transparent" }}>
                        <div
                          style={{
                            height: 2,
                            width: `${(over ? 1 : mag) * 100}%`,
                            background: over ? BIG : provColor(p).fg,
                            opacity: over ? 0.9 : 0.55,
                          }}
                        />
                      </div>
                    )}
                    {showCand && i !== j && (
                      <div
                        style={{
                          display: "flex",
                          gap: 2,
                          padding: "0 2px 1px",
                          justifyContent: "flex-end",
                          minHeight: 12,
                          overflow: "hidden",
                        }}
                      >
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

/** セル内の候補チップ。現在値と同じなら✓、違えばクリックで採用（§2-E）。 */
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
  if (value == null || !Number.isFinite(value)) {
    return <span style={{ fontSize: 9, color: "#c9ced3" }}>{tag}—</span>;
  }
  const same = Math.abs(value - cur) < 1e-9;
  return (
    <button
      onClick={() => !same && onAdopt(value)}
      disabled={same}
      title={`${hint} = ${value}${same ? "（現在採用中）" : "（クリックで採用）"}`}
      style={{
        fontSize: 9,
        lineHeight: 1,
        padding: "0 2px",
        border: same ? "1px solid transparent" : `1px solid ${provColor(prov).fg}`,
        borderRadius: 2,
        background: same ? "transparent" : "#fff",
        color: provColor(prov).fg,
        opacity: same ? 0.55 : 1,
        cursor: same ? "default" : "pointer",
        whiteSpace: "nowrap",
        // 幅が足りないときは「採用中」の印から先に縮める（採れる候補の値を残す）
        flex: same ? "0 3 auto" : "0 1 auto",
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
      }}
    >
      {/* 採用中の候補は「✓F」のように出所だけ示す（数値はセル本体に出ているので
          重ねて出すと 12 列が入らなくなる）。採っていない側は値まで出して1クリックで選べる。 */}
      {same
        ? `✓${tag}`
        : `${tag}${
            value === 0
              ? "0"
              : Math.abs(value) < 0.0005
                ? value.toExponential(0)
                : value.toFixed(3)
          }`}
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
  return (
    <div
      style={{
        marginTop: 8,
        border: `1px solid ${LINE}`,
        borderRadius: 3,
        background: "#fff",
      }}
    >
      <div style={{ padding: "5px 8px", background: PANEL, fontWeight: 600 }}>
        エントリ: {lab.full(work.channels[sel.i])} → {lab.full(work.channels[sel.j])}
        <span style={{ fontWeight: 400, color: MUTED }}>
          {" "}
          ／ 現在値 <b>{num(cur)}</b>（{provColor(work.prov[sel.i]?.[sel.j]).label}）
        </span>
      </div>
      <div style={{ padding: "4px 8px 8px" }}>
        <table className="chtable">
          <thead>
            <tr>
              <th>出所</th>
              <th>値</th>
              <th>差</th>
              <th>採用</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((c) => {
              const same = c.value != null && Math.abs(c.value - cur) < 1e-9;
              return (
                <tr key={c.key} style={same ? { background: "#f2f7ff" } : undefined}>
                  <td style={{ textAlign: "left" }}>
                    <span style={{ color: provColor(c.prov).fg }}>{c.source}</span>
                    {same && <b style={{ color: ACCENT }}> ← 採用中</b>}
                    {c.note && (
                      <div className="hint" style={{ margin: 0 }}>
                        {c.note}
                      </div>
                    )}
                  </td>
                  <td>{num(c.value)}</td>
                  <td style={{ color: MUTED }}>
                    {c.value == null ? "—" : (c.value - cur >= 0 ? "+" : "") + num(c.value - cur, 3)}
                  </td>
                  <td>
                    <button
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
                <td colSpan={4} style={{ color: MUTED, textAlign: "left" }}>
                  候補がありません（ファイルを読み込むか、単染色から再計算してください）。
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 6 }}>
          <span>手入力</span>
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
            style={{ width: 90 }}
          />
          <span className="hint">Enter で確定</span>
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
  return (
    <div>
      <div style={{ padding: "6px 8px", fontWeight: 600, background: PANEL }}>
        単染色・未染色の割り当て
      </div>
      <div style={{ padding: "4px 8px" }}>
        <div className="hint" style={{ marginTop: 0, marginBottom: 4 }}>
          tube 名から推定済み。手で直せる。★CD3 APC-Fire750 の主検出器は
          <b> APC-Cy7-A</b>（APC-R700 ではない。§1.3）。
        </div>
        <table className="chtable">
          <thead>
            <tr>
              <th>サンプル</th>
              <th>役割 / 主検出器</th>
            </tr>
          </thead>
          <tbody>
            {visibleSamples.map((s) => (
              <tr key={s.sample_id}>
                <td title={s.path} style={{ maxWidth: 92, overflow: "hidden" }}>
                  {sampleLabel(s)}
                  {s.duplicate_of && (
                    <span className="badge dup" style={{ marginLeft: 3 }}>
                      重複
                    </span>
                  )}
                </td>
                <td style={{ textAlign: "left" }}>
                  <select
                    style={{ maxWidth: 130 }}
                    value={unstained === s.sample_id ? "__unstained__" : (assign[s.sample_id] ?? "")}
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ padding: "6px 8px", fontWeight: 600, background: PANEL }}>推定パラメータ</div>
      <div
        style={{
          padding: "6px 8px",
          display: "flex",
          flexDirection: "column",
          gap: 4,
        }}
      >
        <label className="chk" title="自家蛍光を合わせたゲートで測る（既定）">
          method
          <select
            value={params.method}
            onChange={(e) =>
              setParams((p) => ({ ...p, method: e.target.value as "af_matched" | "classical" }))
            }
          >
            <option value="af_matched">af_matched</option>
            <option value="classical">classical</option>
          </select>
        </label>
        <label className="chk" title="regress = 陰性ベースラインを引いた原点通過回帰（残差が良い）">
          行の測り方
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
        </label>
        <label className="chk" title="これ未満の SNR のエントリは採用しない">
          SNR≥
          <input
            type="number"
            step={0.5}
            min={0}
            value={params.snr_min}
            style={{ width: 56 }}
            onChange={(e) => setParams((p) => ({ ...p, snr_min: Number(e.target.value) }))}
          />
        </label>
        <label className="chk" title="未染色比がこれ未満の対照は行を測定しない（罠 C10）">
          輝度比≥
          <input
            type="number"
            step={1}
            min={0}
            value={params.brightness_min}
            style={{ width: 56 }}
            onChange={(e) => setParams((p) => ({ ...p, brightness_min: Number(e.target.value) }))}
          />
        </label>
        <label className="chk" title="★既定はファイルを土台にエントリ単位で上書き（§8.2-C18）">
          土台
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
        </label>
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
      <div style={{ padding: "6px 8px", fontWeight: 600, background: PANEL }}>
        再計算の内訳（対照ごと）
      </div>
      <div style={{ padding: "4px 8px 10px" }}>
        {w.runs.map((r) => (
          <div key={r.id} style={{ marginBottom: 8 }}>
            <div style={{ fontWeight: 600 }}>{r.label}</div>
            <div className="hint" style={{ marginTop: 2 }}>
              残差 RMS {num(r.qc?.residual_rms)} / max {num(r.qc?.residual_max)} ／ cond₂{" "}
              {num(r.qc?.cond_2, 2)} ／ 実測で上書き{" "}
              {r.provenance.flat().filter((p) => p === "measured").length} エントリ
            </div>
            <table className="chtable">
              <thead>
                <tr>
                  <th>対照</th>
                  <th>主検出器</th>
                  <th>未染色比</th>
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
                    <td style={{ maxWidth: 90, overflow: "hidden" }}>
                      {sampleTube(w.samples, pc.sample_id)}
                    </td>
                    <td title={lab.full(pc.primary_channel, pc.sample_id)}>
                      {lab.short(pc.primary_channel, pc.sample_id)}
                    </td>
                    <td
                      style={{
                        color: pc.usable === false ? ERR : "inherit",
                        fontWeight: pc.usable === false ? 700 : 400,
                      }}
                    >
                      ×{num(pc.brightness_ratio, 1)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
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
    <details style={{ marginTop: 8, border: `1px solid ${LINE}`, borderRadius: 3 }}>
      <summary style={{ cursor: "pointer", padding: "5px 8px", background: PANEL }}>
        まとめて採用（行単位ではなく全エントリ）
      </summary>
      <div style={{ padding: "6px 8px" }}>
        <div className="hint" style={{ marginTop: 0, marginBottom: 4 }}>
          ★行単位の置換は禁止（§8.2-C17）。ここは「全エントリを一括で置き換える」操作で、
          置き換えたあとに個別のセルを実測値に差し替えていく使い方をする。
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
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
              ファイル $SPILLOVER を全エントリ採用（{baseSample ? sampleLabel(baseSample) : "—"}）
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
              推奨値を全エントリ採用（{r.label}｜残差 RMS {num(r.qc?.residual_rms, 3)}）
            </button>
          ))}
        </div>
      </div>
    </details>
  );
}

function NotesBox({ w }: { w: CompWorkspace }) {
  return (
    <details style={{ marginTop: 8, border: `1px solid ${LINE}`, borderRadius: 3 }}>
      <summary style={{ cursor: "pointer", padding: "5px 8px", background: PANEL }}>
        メモ（ワークシートに保存される）
      </summary>
      <div style={{ padding: "6px 8px" }}>
        <textarea
          value={w.work.notes}
          onChange={(e) => w.setNotes(e.target.value)}
          rows={3}
          style={{ width: "100%", font: "inherit", padding: 4 }}
          placeholder="例: file $SPILLOVER の A488 行が恒等だったため実測 0.574 で上書き。PerCP 行は実測が 0.69-0.79 倍。"
        />
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// 右: 診断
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

  return (
    <div style={{ padding: "8px 10px", lineHeight: 1.6 }}>
      <div style={{ fontWeight: 600, marginBottom: 4 }}>診断</div>

      <Metric
        label="残差 RMS"
        value={num(residRms)}
        color={residRms == null ? undefined : residRms < 0.15 ? OKC : ERR}
        note="採否はこれで決める。目安 < 0.15"
      />
      <Metric
        label="残差 max"
        value={num(residMax)}
        color={residMax == null ? undefined : residMax < 0.35 ? OKC : WARN}
        note="目安 < 0.35"
      />
      <div className="hint" style={{ marginTop: 0 }}>
        {residNote}
      </div>
      {measuredResid && (
        <div className="hint">
          測定 {measuredResid.n ?? measuredResid.entries.length} ペア: 生 RMS{" "}
          {num(measuredResid.rms_raw)} / max {num(measuredResid.max_raw)} → 補正後 RMS{" "}
          {num(measuredResid.rms_comp)} / max {num(measuredResid.max_comp)}
        </div>
      )}
      <div
        className="hint"
        style={{ marginTop: 4, paddingTop: 4, borderTop: `1px solid ${LINE}` }}
      >
        ★採否は cond ではなく<b>残差</b>で判定する（§8.2-C16）。cond が最良だった行列が
        残差ではファイル行列より悪かった実例がある。
      </div>

      <div style={{ marginTop: 8 }}>
        <Metric label="cond₂" value={num(cond2, 2)} note="数値的な解きにくさ。採否の基準ではない" />
        <Metric label="det" value={num(det, 4)} note="0 に近いと特異（解けない）" />
      </div>

      {noise.length > 0 && (
        <details open style={{ marginTop: 6 }}>
          <summary style={{ cursor: "pointer", fontWeight: 600 }}>
            ノイズ増幅率（検出器ごと）
          </summary>
          <table className="chtable" style={{ marginTop: 3 }}>
            <tbody>
              {noise.map(([ch, g]) => (
                <tr key={ch} title={lab.full(ch)}>
                  <td style={{ textAlign: "left" }}>{lab.short(ch)}</td>
                  <td style={{ color: g > 3 ? ERR : g > 2 ? WARN : "inherit", fontWeight: g > 2 ? 700 : 400 }}>
                    {g.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="hint">
            補正で分散が何倍に広がるか。大きい検出器は補正後に分布が横へ広がる。
          </div>
        </details>
      )}

      <div style={{ marginTop: 8, fontWeight: 600 }}>
        警告 <span style={{ color: warnings.length ? WARN : MUTED }}>{warnings.length}</span> 件
        {" / "}エラー <span style={{ color: errors.length ? ERR : MUTED }}>{errors.length}</span> 件
      </div>
      {errors.map((e, i) => (
        <Issue
          key={`e${i}`}
          kind="error"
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
        <div className="hint" style={{ marginTop: 2 }}>
          {applied
            ? "適用中の行列に QC の指摘はありません。"
            : "まだ補正を適用していません（comp_key = raw）。"}
        </div>
      )}

      <div
        style={{
          marginTop: 10,
          padding: "5px 7px",
          border: `1px solid ${LINE}`,
          borderRadius: 3,
          background: "#fff",
          color: MUTED,
        }}
      >
        ★<b>非対角が 1 を超えていても異常ではない</b>（§2-A）。PerCP-Cy5.5 → BV711 = 2.86
        は実測された正当な値で、1超を弾く実装は正しい行列を捨てる。
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  color,
  note,
}: {
  label: string;
  value: string;
  color?: string;
  note?: string;
}) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
      <span title={note}>{label}</span>
      <b style={{ color }}>{value}</b>
    </div>
  );
}

function Issue({
  kind,
  code,
  ch,
  detail,
}: {
  kind: "error" | "warn";
  code: string;
  ch?: string | null;
  detail?: string;
}) {
  const c = kind === "error" ? ERR : WARN;
  return (
    <div
      style={{
        marginTop: 4,
        paddingLeft: 6,
        borderLeft: `3px solid ${c}`,
      }}
    >
      <div style={{ color: c, fontWeight: 600 }}>
        {code} {ch ?? ""}
      </div>
      {detail && <div style={{ color: MUTED }}>{detail}</div>}
      <div style={{ color: MUTED }}>→ {whyOf(code)}</div>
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
  const { work, sel, compKey, dirty, assign, busy } = w;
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
    <div style={{ padding: "6px 10px 8px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <b>補正前 / 補正後</b>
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
        {dirty && (
          <>
            <span className="badge warn">
              未適用の編集は右に出ない
            </span>
            <button
              onClick={() => void w.applyMatrix()}
              disabled={busy != null}
              style={{ fontWeight: 700, background: ACCENT, color: "#fff", borderColor: ACCENT }}
            >
              適用して反映
            </button>
          </>
        )}
      </div>

      <div style={{ display: "flex", gap: 10, marginTop: 6 }}>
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
        <div style={{ color: MUTED, flex: 1, minWidth: 0, lineHeight: 1.6 }}>
          左右で軸レンジを揃えてある（自動レンジだと補正前後で軸が動いて比較にならない）。
          <br />
          行列のセルを選ぶと <b>X = 送り手の色素</b> / <b>Y = 受け手の検出器</b> に切り替わり、
          その色素の単染色対照があればそれを表示する。
          <br />
          補正が正しければ、右では陽性集団が <b>Y 方向に持ち上がらず水平</b>になる。
          斜めに残っていれば補正不足、下へ折れていれば過剰補正。
          <br />
          ★数値での採否は目視ではなく<b>残差</b>で決める（§8.2-C16）。「残差を測る」を押す。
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

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = fitCanvas(canvas, PW, PH);
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, PW, PH);
    const pw = PW - ML - MR;
    const ph = PH - MT - MB;

    // 版面
    ctx.strokeStyle = "#d9dcdf";
    ctx.lineWidth = 1;
    ctx.strokeRect(ML + 0.5, MT + 0.5, pw - 1, ph - 1);
    if (!data) return;

    const img = rankGridToImageData(data.rank, data.bins, cmap, { reverse, background });
    const off = document.createElement("canvas");
    off.width = data.bins;
    off.height = data.bins;
    const octx = off.getContext("2d");
    if (!octx) return;
    octx.putImageData(img, 0, 0);
    const prev = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(off, 0, 0, data.bins, data.bins, ML, MT, pw, ph);
    ctx.imageSmoothingEnabled = prev;
    ctx.strokeRect(ML + 0.5, MT + 0.5, pw - 1, ph - 1);

    // 目盛（サーバが display space の pos で返す）
    ctx.fillStyle = "#6b7075";
    ctx.strokeStyle = "#9aa0a6";
    ctx.font = "9px system-ui, sans-serif";
    const [xlo, xhi] = data.xr;
    const [ylo, yhi] = data.yr;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const t of data.ticks?.x ?? []) {
      const px = ML + ((t.pos - xlo) / (xhi - xlo)) * pw;
      if (px < ML - 1 || px > ML + pw + 1) continue;
      ctx.beginPath();
      ctx.moveTo(px, MT + ph);
      ctx.lineTo(px, MT + ph + 3);
      ctx.stroke();
      ctx.fillText(t.label, px, MT + ph + 4);
    }
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const t of data.ticks?.y ?? []) {
      const py = MT + ph - ((t.pos - ylo) / (yhi - ylo)) * ph;
      if (py < MT - 1 || py > MT + ph + 1) continue;
      ctx.beginPath();
      ctx.moveTo(ML - 3, py);
      ctx.lineTo(ML, py);
      ctx.stroke();
      ctx.fillText(t.label, ML - 4, py);
    }
  }, [data, cmap, reverse, background]);

  return (
    <div style={{ width: PW }}>
      <div style={{ fontWeight: 600, fontSize: 11 }}>{title}</div>
      <div style={{ position: "relative", width: PW, height: PH }}>
        <canvas ref={canvasRef} style={{ width: PW, height: PH, display: "block" }} />
        {(loading || err || placeholder || (!data && !loading)) && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              pointerEvents: "none",
              color: err ? ERR : MUTED,
              fontSize: 11,
              textAlign: "center",
              padding: 8,
            }}
          >
            {err ?? (loading ? "読み込み中…" : (placeholder ?? (!data ? "—" : "")))}
          </div>
        )}
      </div>
      <div style={{ fontSize: 10, color: MUTED }} title={`X ${x ?? "—"} / Y ${y ?? "—"}`}>
        X {x ? label(x, sampleId) : "—"} / Y {y ? label(y, sampleId) : "—"}
        {data ? ` ／ ${data.nEvents.toLocaleString()} events` : ""}
      </div>
    </div>
  );
}
