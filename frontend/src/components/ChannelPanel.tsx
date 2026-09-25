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
 *
 * ★引き当ての順は perSample → global → $PnS → $PnN。編集欄に入れる値は
 *   **そのスコープの生の値だけ**（rawOf）。$PnS のフォールバックを欄に流すと、
 *   一度も触っていないチャネルを保存したことになって共通設定を汚す。
 *   $PnS は placeholder（灰色の候補）としてだけ見せる。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useSessionStore } from "../store/session.ts";
import {
  SCALE_LABEL_SHORT,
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
import Icon from "./Icon.tsx";

const SUGGEST_LIST_ID = "facs-target-suggest";

/**
 * 「軸外」の帯が振り切れる割合。
 * ★0〜100% の線形の帯にすると、実際に効いている 1〜21% がほぼ見えない
 *   （このパネルの実測レンジは 0〜21%）。25% で満杯にして、目で拾える傾きにする。
 */
const METER_FULL_PCT = 25;

/**
 * 軸外の深刻度。しきい値は「軸外」列の割合バッジ（.badge.warn / .err）と
 * 件数・帯の色（.pnl-sev-*）を兼ねる。
 */
function severityOf(p: number): "err" | "warn" | null {
  if (p >= 5) return "err";
  if (p >= 1) return "warn";
  return null;
}

/**
 * 種別の見出し。
 * ★行を並べ替えてはいけない（$Pn 順は実験者の頭の中の順序で、FCS と一致する）。
 *   種別が切り替わる位置に見出しを差し込むだけで、順序は保ったまま塊になる。
 */
function kindOf(c: {
  is_fluor: boolean;
  is_time: boolean;
  is_scatter: boolean;
}): string {
  return c.is_fluor ? "蛍光" : c.is_time ? "Time" : c.is_scatter ? "散乱" : "その他";
}

/**
 * 既定の表示変換の案内を閉じたかどうか。
 * ★タブを切り替えるとこのパネルは毎回 unmount される。useState だけで持つと
 *   タブに戻るたび同じ案内が復活して、閉じたことが無意味になる。
 *   保存する必要のある設定ではないので、セッション中だけ覚える。
 */
let ruleCardDismissed = false;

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
  const [showRule, setShowRule] = useState(!ruleCardDismissed);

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

  const dismissRule = () => {
    ruleCardDismissed = true;
    setShowRule(false);
  };

  if (!sample) {
    return (
      <div className="chpanel">
        <div className="placeholder">
          <Icon name="channels" size={28} />
          <span>左の一覧からサンプルを選ぶと、チャネルと表示変換が出ます。</span>
        </div>
      </div>
    );
  }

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

  const worst = logLosses.length
    ? logLosses.reduce((a, b) => ((b.info?.pct ?? 0) > (a.info?.pct ?? 0) ? b : a))
    : null;

  // ★specs がまだ空 = 表示変換の取得待ち。空の表を出すと「チャネルが無い」と
  //   読めてしまうので、骨組みを出して待っていることを見せる。
  const loadingSpecs = chNames.length > 0 && !Object.keys(specs).length;

  /** 表の本体。種別の切れ目に見出し行を差し込む（順序は $Pn 順のまま）。 */
  const bodyRows = (): ReactNode[] => {
    const out: ReactNode[] = [];
    let prevKind: string | null = null;
    for (const c of sample.channels) {
      const kind = kindOf(c);
      if (kind !== prevKind) {
        prevKind = kind;
        out.push(
          <tr key={`grp:${kind}`} className="ch-grp">
            <td colSpan={4}>{kind}</td>
          </tr>,
        );
      }
      const spec = specs[c.name];
      const sug = suggestions[c.name];
      const w =
        spec && (spec.type === "logicle" || spec.type === "hyperlog")
          ? spec.W
          : undefined;
      const eff = effectiveOf(c.name);
      const off = offOf(c.name);
      const sev = off ? severityOf(off.pct) : null;
      const shown = draft[c.name] ?? rawOf(c.name);
      // 「共通」を編集しているのに、このサンプルだけ別の名前が乗っている場合
      const shadowed =
        scope === "global" && !!overrides[c.name]?.trim()
          ? overrides[c.name].trim()
          : null;
      out.push(
        <tr key={c.name} title={formatAxisLabel(c.name, eff, labelMode)}>
          <td>
            <div className="ch-name">
              <button
                className="linklike ch-dye"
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
                <span>{c.name}</span>
              </button>
              <span
                className="ch-lock"
                title="色素名（$PnN）は FCS 由来の一次キー。変更できません。"
              >
                <Icon name="lock" size={10} />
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
              <div
                className="stain"
                title="このサンプルだけ別のターゲット名が設定されています"
              >
                このサンプル: {shadowed}
              </div>
            )}
          </td>
          <td>
            <div className="ch-scale">
              <span
                className={`badge${spec && spec.type !== "linear" ? " accent" : ""}`}
              >
                {spec ? (SCALE_LABEL_SHORT[spec.type] ?? spec.type) : DASH}
              </span>
              {/* W は logicle / hyperlog のときだけ意味がある。 */}
              {w !== undefined && <span className="ch-w">W {num(w, 3)}</span>}
            </div>
          </td>
          {/* ★サーバの pct_offscale は「サーバが提案した spec」での値なので
              使わない。いま当たっている spec で測り直した実件数を出す。 */}
          <td
            className="num"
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
            {/* ★件数と割合を縦に積む。1行に並べると 340px のパネルで
                右の「負」列が切れる（実測）。両方見えることが要件。 */}
            {/* ★0 件の行に件数・バッジ・帯を全部出すと、散乱の6行が同じ
                「0」の塊になって、本当に効いている行が埋もれる。 */}
            {off && off.nOff === 0 ? (
              <span className="ch-zero">0</span>
            ) : off ? (
              <div className={sev ? `ch-off pnl-sev-${sev}` : "ch-off"}>
                <span className="ch-off-n">{off.nOff.toLocaleString()} 件</span>
                <span className={sev ? `badge ${sev}` : "badge"}>
                  {off.pct.toFixed(1)}%
                </span>
                <span className="ch-meter" aria-hidden="true">
                  <i
                    style={{
                      width: `${Math.min(100, (off.pct / METER_FULL_PCT) * 100)}%`,
                    }}
                  />
                </span>
              </div>
            ) : (
              <span className="faint">{DASH}</span>
            )}
          </td>
          {/* ★蛍光chは負値 9.9〜18.1% が正常。ここを色で警告すると全行が
              点灯して、本当に見てほしい「軸外」の赤が埋もれる。 */}
          <td className="num">
            <span className={sug?.pct_negative === 0 ? "ch-neg ch-zero" : "ch-neg"}>
              {pct(sug?.pct_negative)}
            </span>
          </td>
        </tr>,
      );
    }
    return out;
  };

  return (
    <div className="chpanel">
      <div className="panel-actions">
        <div className="pnl-title">
          <Icon name="channels" size={14} className="faint" />
          <span className="eyebrow">チャネル</span>
          <span className="badge">{sample.channels.length}</span>
        </div>
        <span className="pnl-spacer" />
        {suggesting && <span className="spinner" aria-label="計算中" />}
        <button
          className="sm"
          title="サンプルの分布から、チャネルごとの表示変換と W を推定して入れ替えます"
          onClick={() => void suggestAll(sample.sample_id, compKey)}
          disabled={suggesting}
        >
          <Icon name="reset" size={12} />
          自動提案
        </button>
      </div>

      {/* ★既定の規則は最初の1回だけ伝われば十分。常設の橙色の文章にすると、
          本当の警告（下の Log 軸のカード）と区別が付かなくなる。 */}
      {showRule && (
        <div className="pnl-card info">
          <Icon name="info" size={14} className="pnl-card-icon" />
          <div className="pnl-card-body">
            <strong>既定の表示変換</strong>
            FSC・SSC・BSC・Time はリニア、それ以外は Log（log10）。
          </div>
          <button
            className="icon sm ghost"
            aria-label="この案内を閉じる"
            onClick={dismissRule}
          >
            <Icon name="close" size={11} />
          </button>
        </div>
      )}

      {/* ★Log 既定の副作用。「軸外」列と同じ実測値をまとめて1枚にする。
          log10 は 0 以下を描けず、軸下端 T/10^4.5 = 8.29 未満の小さい正値も
          軸外になる。黙って軸下端に潰れるので、必ずここで気づかせる。
          長い説明は畳む（壁になった文章は読まれない）。 */}
      {worst && (
        <div className="pnl-card warn">
          <Icon name="warning" size={14} className="pnl-card-icon" />
          <div className="pnl-card-body">
            <strong>
              Log 軸に載らないイベントがあります（{logLosses.length} ch）
            </strong>
            最大は {worst.ch} の {formatOffscale(worst.info)}。チャネルごとの件数は
            下の「軸外」列を見てください。
            <details>
              <summary>
                <Icon name="chevron-right" size={11} />
                なぜ消えるのか
              </summary>
              <div>
                log10 は 0 以下を描けず、軸下端 T/10<sup>4.5</sup> = 8.29
                未満の小さい正値も軸外になります（軸下端に潰れます）。残したいときは、
                そのチャネルの変換を <b>biexponential</b> に変えてください。
              </div>
            </details>
          </div>
        </div>
      )}

      {/* ------------------------------------------------ ターゲット名の設定 */}
      <div className="panel-actions labelbar">
        <label className="pnl-field">
          <span className="eyebrow">表示名</span>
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
        <label className="pnl-field">
          <span className="eyebrow">編集先</span>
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
            className="sm ghost"
            title={`このサンプルの個別ターゲット名 ${nOverrides} 件を消して共通に戻す`}
            onClick={() => clearSample(sid)}
          >
            <Icon name="reset" size={12} />
            個別設定を消す（{nOverrides}）
          </button>
        )}
        {serverSynced === false && (
          <span
            className="badge"
            title="GET/PUT /api/channels/labels がまだ無いか、届いていません。この端末には保存済みです。"
          >
            <span className="dot" />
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

      {!sample.channels.length ? (
        <div className="placeholder">
          <Icon name="channels" size={28} />
          <span>このサンプルにはチャネルがありません。</span>
        </div>
      ) : loadingSpecs ? (
        <div className="pnl-skel" aria-label="表示変換を読み込み中">
          {Array.from({ length: 8 }, (_, i) => (
            <span key={i} className="skeleton" />
          ))}
        </div>
      ) : (
        <table className="chtable">
          {/* ★列幅を固定する（幅の数値は panels.css 側に1箇所だけ置く）。
              340px では自動幅だと、名前の長い行だけ右の数値列が潰れて
              桁が揃わなくなり、表として読めない。 */}
          <colgroup>
            <col />
            <col />
            <col />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th title="上段 = 色素名 $PnN（変更不可） / 下段 = ターゲット名（編集可）">
                チャネル
              </th>
              {/* ★見出しは短く。列幅は固定で base.css の th は nowrap なので、
                  長い見出しは隣の列に被る。説明は title に持たせる。 */}
              <th title="表示変換と、推定 W（負値の5%分位を軸下端に合わせる）。W は logicle / hyperlog のときだけ意味を持つ。">
                変換
              </th>
              <th
                className="num"
                title="いま当たっている表示変換の軸（データ値で T/10^M 〜 T）に載らないイベントの実測件数。Log では負値と 8.29 未満がここに入る。"
              >
                軸外
              </th>
              <th className="num" title="負値の割合（蛍光は 9.9〜18.1%）">
                負
              </th>
            </tr>
          </thead>
          <tbody>{bodyRows()}</tbody>
        </table>
      )}
    </div>
  );
}
