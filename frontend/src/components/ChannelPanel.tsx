/**
 * 右パネル: チャネル一覧と表示変換、そして **ターゲット名の編集**。
 *
 * ★既定の表示変換は **FSC/SSC/BSC/Time = リニア、それ以外 = Log**
 *   （規則は store/display.ts の defaultDisplayType が唯一の定義）。
 *   Log は 0 以下と 8.29 未満を描けないので、「軸外」列に **実件数**を出す。
 *   数字はサーバの提案値ではなく、いま当たっている変換で測り直したもの。
 * ★チャネルごとに独立した display spec を持たせる（§8.5 R8）。
 *   V500-C の未染色 p99.5 = 74047 と APC-A の 274 は同じ軸レンジに同居できない。
 * ★W は per-channel（§9.2 の裁定）。固定 W=0.5 だと V450/V500-C で 1.7〜2.0% が軸外。
 *
 * ★ターゲット名（§B）: この FCS は $PnS が $PnN と同値（"Alexa 488-A" 等）で
 *   抗体のターゲットが入っていない。軸が "APC-A" のままだと読めないので、
 *   ここで "CD4" のように付ける。**色素名（$PnN）は読み取り専用**。
 *   状態は store/labels.ts、書式は render/axis.ts の formatAxisLabel。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useSessionStore } from "../store/session.ts";
import {
  formatOffscale,
  offscaleKey,
  useDisplayStore,
} from "../store/display.ts";
import { useCompStore } from "../store/comp.ts";
import {
  AXIS_LABEL_MODES,
  SUGGESTED_TARGETS,
  useLabelStore,
} from "../store/labels.ts";
import type { AxisLabelMode, LabelScope } from "../store/labels.ts";
import { formatAxisLabel } from "../render/axis.ts";
// ★「有限なら数字・無ければ —」は lib/format.ts が唯一の定義（画面ごとに
//   桁数が食い違うのを防ぐ）。ここで pct を作り直さない。
import { DASH, num, pct } from "../lib/format.ts";

const SUGGEST_LIST_ID = "facs-target-suggest";

export default function ChannelPanel() {
  const samples = useSessionStore((s) => s.samples);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const specs = useDisplayStore((s) => s.specs);
  const suggestions = useDisplayStore((s) => s.suggestions);
  const suggesting = useDisplayStore((s) => s.suggesting);
  const suggestAll = useDisplayStore((s) => s.suggestAll);
  const setAxisChannel = useDisplayStore((s) => s.setAxisChannel);
  const compKey = useCompStore((s) => s.compKey);
  // ★軸外の実測（store/display.ts）。log を既定にした副作用を数字で出す。
  const offscale = useDisplayStore((s) => s.offscale);
  const measureOffscale = useDisplayStore((s) => s.measureOffscale);
  const loadDiagnostics = useDisplayStore((s) => s.loadDiagnostics);

  // ラベル状態。global / perSample を直接読むことで、編集した瞬間に再描画される。
  const labelMode = useLabelStore((s) => s.mode);
  const setLabelMode = useLabelStore((s) => s.setMode);
  const scope = useLabelStore((s) => s.scope);
  const setScope = useLabelStore((s) => s.setScope);
  const globalLabels = useLabelStore((s) => s.global);
  const perSampleLabels = useLabelStore((s) => s.perSample);
  const setTarget = useLabelStore((s) => s.setTarget);
  const clearSample = useLabelStore((s) => s.clearSample);
  const serverSynced = useLabelStore((s) => s.serverSynced);

  /** 入力中の値（未確定）。確定したら消して、ストアの値に戻す。 */
  const [draft, setDraft] = useState<Record<string, string>>({});
  /** Esc の取消で blur したときに、blur 側の確定を1回だけ飛ばす。 */
  const skipCommit = useRef(false);

  // スコープを切り替えると各欄の意味（共通 / このサンプル）が変わるので入力中は捨てる
  useEffect(() => setDraft({}), [scope, activeSampleId]);

  const sample = samples.find((s) => s.sample_id === activeSampleId) ?? null;

  // ---------------------------------------------------------------- 軸外の実測
  // ★既定を Log にしたので、蛍光chは負値（9.9〜18.1%）と 8.29 未満の小さい正値が
  //   **軸下端に潰れて消える**。潰れた分は見た目では分からないので、
  //   チャネルごとに実件数を測って「軸外」列に出す（サーバへ1chあたり1回）。
  const chNames = useMemo(
    () => (sample?.channels ?? []).map((c) => c.name),
    [sample],
  );
  useEffect(() => {
    if (!activeSampleId || !chNames.length) return;
    // specs が入る前に測ると既定 spec で測ってしまい、提案後にもう一度測り直す
    // ことになる。specs が1つでも入ってから動かす。
    if (!Object.keys(specs).length) return;
    void measureOffscale(activeSampleId, compKey, chNames);
  }, [activeSampleId, compKey, chNames, specs, measureOffscale]);

  // 「負」列の診断値。★ワークシートを読み込んだ直後は自動提案が走らないので、
  //   ここで**表示変換を触らずに**数字だけ取りに行く（列が「—」のままにならない）。
  useEffect(() => {
    if (!activeSampleId || Object.keys(suggestions).length) return;
    void loadDiagnostics(activeSampleId, compKey);
  }, [activeSampleId, compKey, suggestions, loadDiagnostics]);

  /** その行の軸外（いま当たっている spec で測った値）。 */
  const offOf = (ch: string) =>
    activeSampleId && specs[ch]
      ? offscale[offscaleKey(activeSampleId, compKey, ch, specs[ch])]
      : undefined;

  /** log 軸で 1% 以上が軸外になっているチャネル（警告帯に出す）。 */
  const logLosses = chNames
    .map((ch) => ({ ch, spec: specs[ch], info: offOf(ch) }))
    .filter((r) => r.spec?.type === "log" && r.info && r.info.pct >= 1);

  if (!sample) return <div className="placeholder">サンプルを選択してください。</div>;

  const sid = sample.sample_id;
  const overrides = perSampleLabels[sid] ?? {};
  const nOverrides = Object.keys(overrides).length;

  /** そのスコープに入っている生の値（＝編集欄に出すべき値）。 */
  const rawOf = (ch: string): string =>
    scope === "sample" ? (overrides[ch] ?? "") : (globalLabels[ch] ?? "");

  /** 引き当て後のターゲット名（perSample が global に勝つ）。 */
  const effectiveOf = (ch: string): string | null => {
    const per = overrides[ch]?.trim();
    if (per) return per;
    const g = globalLabels[ch]?.trim();
    return g ? g : null;
  };

  const commit = (ch: string) => {
    const d = draft[ch];
    if (d === undefined) return;
    setTarget(ch, d, scope, sid);
    setDraft((p) => {
      const n = { ...p };
      delete n[ch];
      return n;
    });
  };

  return (
    <div className="channelpanel">
      <div className="panel-actions">
        <button
          onClick={() => void suggestAll(sample.sample_id, compKey)}
          disabled={suggesting}
        >
          {suggesting ? "計算中…" : "表示変換を自動提案"}
        </button>
        <span className="hint" title="FSC-A / SSC-W / BSC-H / Time はリニア。それ以外は Log（log10）。">
          FSC・SSC・BSC・Time = リニア / その他 = Log
        </span>
      </div>

      {/* ★Log 既定の副作用。「軸外」列と同じ実測値をまとめて1行にする。
          log10 は 0 以下を描けず、軸下端 T/10^4.5 = 8.29 未満の小さい正値も
          軸外になる。黙って軸下端に潰れるので、必ずここで気づかせる。 */}
      {logLosses.length > 0 && (
        <div className="offscale-banner">
          <b>Log 軸で描けないイベントがあります</b>
          （負値と 8.29 未満の小さい正値。軸下端 T/10<sup>4.5</sup> = 8.29）。
          チャネルごとの件数は下の「軸外」列を見てください。最大は{" "}
          {(() => {
            const worst = logLosses.reduce((a, b) =>
              (b.info?.pct ?? 0) > (a.info?.pct ?? 0) ? b : a,
            );
            return `${worst.ch} の ${formatOffscale(worst.info)}`;
          })()}
          。残したいときは、そのチャネルの変換を <b>biexponential</b> に変えてください。
        </div>
      )}

      {/* ------------------------------------------------ ターゲット名の設定 */}
      <div className="panel-actions labelbar">
        <label>
          表示名
          <select
            value={labelMode}
            title="軸ラベル・ドロップダウン・統計の列見出しに出す形式"
            onChange={(e) => setLabelMode(e.target.value as AxisLabelMode)}
          >
            {AXIS_LABEL_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          編集先
          <select
            value={scope}
            title="PerCP-Cy5.5 のようにチューブで抗体が変わるチャネルは「このサンプルだけ」で上書きする"
            onChange={(e) => setScope(e.target.value as LabelScope)}
          >
            <option value="global">全サンプル共通</option>
            <option value="sample">このサンプルだけ</option>
          </select>
        </label>
        {nOverrides > 0 && (
          <button
            className="linklike"
            title={`このサンプルの個別ターゲット名 ${nOverrides} 件を消して共通に戻す`}
            onClick={() => clearSample(sid)}
          >
            個別設定を消す（{nOverrides}）
          </button>
        )}
        {serverSynced === false && (
          <span className="hint" title="GET/PUT /api/channels/labels がまだ無いか、届いていません。この端末には保存済みです。">
            ローカル保存のみ
          </span>
        )}
      </div>

      {/* サジェスト。★決め打ちで自動入力はしない（候補を出すだけ）。 */}
      <datalist id={SUGGEST_LIST_ID}>
        {SUGGESTED_TARGETS.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>

      <table className="chtable">
        <thead>
          <tr>
            <th title="上段 = 色素名 $PnN（変更不可） / 下段 = ターゲット名（編集可）">
              色素 / ターゲット
            </th>
            <th>種別</th>
            <th>変換</th>
            <th title="推定 W（負値の5%分位を軸下端に合わせる）">W</th>
            <th title="いま当たっている表示変換の軸（データ値で T/10^M 〜 T）に載らないイベントの実測件数。Log では負値と 8.29 未満がここに入る。">
              軸外
            </th>
            <th title="負値の割合（蛍光は 9.9〜18.1%）">負</th>
          </tr>
        </thead>
        <tbody>
          {sample.channels.map((c) => {
            const spec = specs[c.name];
            const sug = suggestions[c.name];
            const w =
              spec && (spec.type === "logicle" || spec.type === "hyperlog")
                ? spec.W
                : undefined;
            const eff = effectiveOf(c.name);
            const off = offOf(c.name);
            const shown = draft[c.name] ?? rawOf(c.name);
            // 「共通」を編集しているのに、このサンプルだけ別の名前が乗っている場合
            const shadowed =
              scope === "global" && !!overrides[c.name]?.trim()
                ? overrides[c.name].trim()
                : null;
            return (
              <tr key={c.name} title={formatAxisLabel(c.name, eff, labelMode)}>
                <td>
                  <div className="ch-dye">
                    <button
                      className="linklike"
                      // ★Tab は「次の行のターゲット欄」へ進ませたいので、
                      //   色素名のボタンはタブ順から外す。
                      tabIndex={-1}
                      title="X 軸に設定（Shift+クリックで Y 軸）"
                      // ★軸レンジは触らない（固定値はチャネルごとに覚えてある。
                      //   store/display.ts の fixedRanges）。
                      onClick={(e) =>
                        e.shiftKey
                          ? setAxisChannel("y", c.name)
                          : setAxisChannel("x", c.name)
                      }
                    >
                      {c.name}
                    </button>
                    <span
                      className="ch-locked"
                      title="色素名（$PnN）は FCS 由来の一次キー。変更できません。"
                    >
                      固定
                    </span>
                  </div>
                  <input
                    className="ch-target"
                    type="text"
                    list={SUGGEST_LIST_ID}
                    value={shown}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={
                      scope === "sample" && globalLabels[c.name]
                        ? `共通: ${globalLabels[c.name]}`
                        : // 他機種の FCS で $PnS がまともなら候補として見せる
                          //（このパネルは $PnS = $PnN なので出ない）
                          c.stain && c.stain !== c.name
                          ? c.stain
                          : "ターゲット名"
                    }
                    title={
                      scope === "sample"
                        ? "このサンプルだけのターゲット名。空にすると共通に戻る。"
                        : "全サンプル共通のターゲット名。空にすると色素名に戻る。"
                    }
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, [c.name]: e.target.value }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commit(c.name);
                        e.currentTarget.blur();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        skipCommit.current = true;
                        setDraft((p) => {
                          const n = { ...p };
                          delete n[c.name];
                          return n;
                        });
                        e.currentTarget.blur();
                      }
                      // Tab は既定のまま。色素名ボタンを tabIndex=-1 にしてあるので
                      // フォーカスは次の行のターゲット欄に移り、blur で確定される。
                    }}
                    onBlur={() => {
                      if (skipCommit.current) {
                        skipCommit.current = false;
                        return;
                      }
                      commit(c.name);
                    }}
                  />
                  {shadowed && (
                    <div className="stain" title="このサンプルだけ別のターゲット名が設定されています">
                      このサンプル: {shadowed}
                    </div>
                  )}
                </td>
                <td>
                  {c.is_fluor ? "蛍光" : c.is_time ? "Time" : c.is_scatter ? "散乱" : "—"}
                </td>
                <td>{spec?.type ?? DASH}</td>
                <td>{num(w, 3)}</td>
                {/* ★サーバの pct_offscale は「サーバが提案した spec」での値なので
                    使わない。いま当たっている spec で測り直した実件数を出す。 */}
                <td
                  className={
                    "ch-off" + (off ? (off.pct >= 5 ? " bad" : off.pct >= 1 ? " mild" : "") : "")
                  }
                  title={
                    off
                      ? `${off.nTotal.toLocaleString()} 件中 ${off.nOff.toLocaleString()} 件が` +
                        `軸（${off.window[0].toPrecision(3)} 〜 ${off.window[1].toPrecision(3)}）の外。` +
                        (off.type === "log"
                          ? " Log では 0 以下と 8.29 未満が描けません（軸下端に潰れます）。"
                          : "") +
                        `（サーバの提案 ${pct(sug?.pct_offscale)} は提案時の変換での値）`
                      : "測定中、またはサーバに届いていません"
                  }
                >
                  {/* ★件数と割合を2行に積む。1行に並べると 340px のパネルで
                      右の「負」列が切れる（実測）。両方見えることが要件。 */}
                  {off ? (
                    <>
                      <span className="ch-off-n">{off.nOff.toLocaleString()} 件</span>
                      <span className="ch-off-p">{off.pct.toFixed(1)}%</span>
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td>{pct(sug?.pct_negative)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
