/**
 * アプリシェル。左=ファイル一覧 / 中央=プロット / 右=パネル。日本語UI。
 *
 * バックエンドが起動していなくてもクラッシュしない: 起動時の ping と
 * 各 API 呼び出しの失敗は全て MessageBar に出す（§受入条件）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import api from "./api/client.ts";
import { useSessionStore } from "./store/session.ts";
import { useCompStore } from "./store/comp.ts";
import { useUIStore } from "./store/ui.ts";
import { useGateStore } from "./store/gates.ts";
import { useDisplayStore } from "./store/display.ts";
import type { PlotSettings } from "./store/display.ts";
import { useLayoutStore } from "./store/layout.ts";
import { useLabelStore } from "./store/labels.ts";
import {
  HISTORY_LIMIT,
  HISTORY_LOG_LIMIT,
  formatBytes,
  redoEntry,
  shortcutAction,
  undoEntry,
  useHistoryBytes,
  useHistoryStore,
} from "./store/history.ts";
import { useThemeStore } from "./store/theme.ts";
import Icon from "./components/Icon.tsx";
import type { IconName } from "./components/Icon.tsx";
import SampleList from "./components/SampleList.tsx";
import PlotView from "./components/PlotView.tsx";
import LayoutView from "./components/LayoutView.tsx";
import ChannelPanel from "./components/ChannelPanel.tsx";
import GateTree from "./components/GateTree.tsx";
import CompEditor from "./components/CompEditor.tsx";
import CompView from "./components/CompView.tsx";
import StatsTable from "./components/StatsTable.tsx";
import MessageBar from "./components/MessageBar.tsx";
import ProjectBar from "./components/ProjectBar.tsx";

const TABS: { id: "channels" | "gates" | "comp" | "stats"; label: string }[] = [
  { id: "channels", label: "チャネル" },
  { id: "gates", label: "ゲート" },
  { id: "comp", label: "補正" },
  { id: "stats", label: "統計" },
];

/**
 * 中央ペインの表示。**既定はワークシート**（gating strategy を並べて見るのが主用途）。
 * ★内部の識別子は "layout" のまま（API・CSS・保存済み JSON との互換）。画面の名前だけ「ワークシート」。
 * ★"comp" は補正の**全幅専用画面**（12×12 の行列は 339px のサイドバーに入らない）。
 */
type CenterView = "single" | "layout" | "comp";

/** 起動時の中央ビュー。★ワークシートを最初から mount するかの判断にも使う。 */
const INITIAL_VIEW: CenterView = "layout";

/**
 * 中央ビューの切替（セグメント）。
 * ★title の文言は採寸スクリプト（.run/）が要素を探す手掛かりにもなっている。
 *   ラベル（textContent）と合わせて**文言を変えない**。
 */
const VIEWS: { id: CenterView; label: string; icon: IconName; title: string }[] = [
  {
    id: "layout",
    label: "ワークシート",
    icon: "worksheet",
    title: "2次元プロットを1ページに並べて gating strategy を表示する（ワークシート）",
  },
  { id: "single", label: "単一プロット", icon: "plot", title: "1枚のプロットだけを大きく表示する" },
  {
    id: "comp",
    label: "補正",
    icon: "comp",
    title: "12×12 のスピルオーバー行列・対照の割り当て・診断・補正前後の比較を全幅で開く",
  },
];

/**
 * 左右ペインの幅（px）と、畳んだときに残すレールの幅。
 * ★340px は「12×12 の行列が入らない幅」として各所のコメントが前提にしている
 *   実寸（CompEditor が全幅表示へ逃げる根拠）。見た目の都合で動かさない。
 */
const PANE_L = 260;
const PANE_R = 340;
const PANE_RAIL = 22;

/**
 * 製品のマーク（favicon と同じ絵の小型版）。
 * ★色は CSS（styles/shell.css）側でトークンから当てる。ここに fill を
 *   書くと、明暗テーマを切り替えたときにマークだけ取り残される。
 */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect className="bm-tile" x="0.6" y="0.6" width="14.8" height="14.8" rx="4.4" />
      <circle className="bm-cell" cx="8" cy="7.5" r="4.3" />
      <circle className="bm-dot bm-a" cx="8" cy="3.7" r="1.8" />
      <circle className="bm-dot bm-p" cx="11.3" cy="9.7" r="1.8" />
      <circle className="bm-dot bm-c" cx="4.7" cy="9.7" r="1.8" />
    </svg>
  );
}

export default function App() {
  const [centerView, setCenterViewState] = useState<CenterView>(INITIAL_VIEW);
  /**
   * 補正画面を開く直前のビュー。★閉じたらここへ戻す。
   *   固定値（"single"）へ戻すと、**ワークシートから補正を開いた人**
   *   （ツールバーからでも CompEditor の「全幅で開く」からでも普通の入り方）が
   *   閉じるたびに単一プロットへ飛ばされる。
   */
  const cameFrom = useRef<CenterView>(INITIAL_VIEW);
  /**
   * ワークシートを一度でも開いたか。★開いたあとは **隠すだけで unmount しない**。
   *   タイルのプロットデータ（展開済みの密度グリッド）は LayoutView の
   *   コンポーネント state にあるので、ビューを切り替えるたびに unmount すると
   *   何も変えていなくても全タイルを取り直して展開し直すことになる。
   */
  const [layoutMounted, setLayoutMounted] = useState(INITIAL_VIEW === "layout");
  /**
   * 単一プロットの母集団・軸・種別。★ワークシートは display ストアを
   *   「選択中タイル」の内容で上書きするので、単一プロットへ戻ったときに
   *   元の1枚へ戻せるよう、離れる直前の値を覚えておく
   *   （配色・背景・反転は画面をまたいで保つ設定なので覚えない＝巻き戻さない）。
   */
  const singlePlot = useRef<Partial<PlotSettings> | null>(null);
  /** 右パネル・左パネルの開閉。★表示領域を稼ぐため（プロットに幅を回す）。 */
  const [showRight, setShowRight] = useState(true);
  const [showLeft, setShowLeft] = useState(true);
  const backendOnline = useUIStore((s) => s.backendOnline);
  const setBackendOnline = useUIStore((s) => s.setBackendOnline);
  const push = useUIStore((s) => s.push);
  const panelTab = useUIStore((s) => s.panelTab);
  const setPanelTab = useUIStore((s) => s.setPanelTab);
  /* ★暗いのが既定（密度プロットは暗い背景で最も読める）。index.html が
     React より先に data-theme を当てているので、ここは同期して切替えるだけ。 */
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggle);

  const refresh = useSessionStore((s) => s.refresh);
  const loadMemory = useSessionStore((s) => s.loadMemory);
  const memory = useSessionStore((s) => s.memory);
  const samples = useSessionStore((s) => s.samples);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const compensationState = useSessionStore((s) => s.compensationState);

  const compKey = useCompStore((s) => s.compKey);
  const compSource = useCompStore((s) => s.source);
  const loadComp = useCompStore((s) => s.load);

  const setPlot = useDisplayStore((s) => s.setPlot);
  const setSpecs = useDisplayStore((s) => s.setSpecs);
  const suggestAll = useDisplayStore((s) => s.suggestAll);
  const loadLabels = useLabelStore((s) => s.load);
  const selectGate = useGateStore((s) => s.select);
  const loadGates = useGateStore((s) => s.load);

  // --- 統合 Undo/Redo（サーバ側のドキュメント履歴 + レイアウトの
  //     クライアント履歴を1つの「戻す」に見せる。store/history.ts）---
  const historyUndo = useHistoryStore((s) => s.undo);
  const historyRedo = useHistoryStore((s) => s.redo);
  const historyBusy = useHistoryStore((s) => s.busy);
  const probeHistory = useHistoryStore((s) => s.probeServer);
  const nextUndo = useHistoryStore(undoEntry);
  const nextRedo = useHistoryStore(redoEntry);
  const historyDepth = useHistoryStore((s) => s.past.length);
  const historyServerOk = useHistoryStore((s) => s.serverSupported);
  const historyBytes = useHistoryBytes();
  /** サーバ側履歴（ゲート・補正・ターゲット名）が無いときの但し書き。 */
  const historyNote =
    historyServerOk === false
      ? "（このバックエンドはゲート・補正の Undo に未対応。ワークシートだけ戻せる）"
      : "";

  // サーバ側に残っている状態（サンプル・ゲート木・補正・表示設定）を取り込む。
  // ★API 層は状態を保持しているので、リロードしても作業が消えない。
  const bootstrap = useCallback(async () => {
    await refresh();
    await loadComp();
    await loadGates();
    await loadMemory();
    // チャネルのターゲット名。GET /api/channels/labels がまだ無ければ
    // localStorage のローカル状態のまま動く（store/labels.ts が握りつぶす）。
    await loadLabels();
    // ★サーバ側 Undo/Redo（POST /api/history/undo）の有無を1度だけ確かめる。
    //   未実装（404）なら以後サーバ操作は履歴に積まず、レイアウトの
    //   戻す/進むだけが有効になる（ボタンは disabled のまま）。
    await probeHistory();
    try {
      const st = await api.session.state();
      if (st.displays && Object.keys(st.displays).length) {
        // サーバに保存された表示設定（ワークシート由来）はユーザの選択なので優先する
        setSpecs(st.displays);
      } else {
        // ★保存された設定が無ければ既定の規則を当てる
        //   （FSC/SSC/BSC/Time = リニア、その他 = Log。store/display.ts）。
        //   ここを省くと、リロード直後だけ全チャネルが既定 spec（リニア）のまま
        //   描かれてしまう（SampleList のクリックまで提案が走らない）。
        const id = useSessionStore.getState().activeSampleId;
        if (id && !Object.keys(useDisplayStore.getState().specs).length) {
          await suggestAll(id, useCompStore.getState().compKey);
        }
      }
    } catch {
      /* 表示設定はサーバに無くてもよい（クライアント側で提案できる） */
    }
  }, [refresh, loadComp, loadGates, loadMemory, loadLabels, probeHistory, setSpecs, suggestAll]);

  /**
   * ワークシートの「いま描いている母集団」を display ストアへ写す。
   *
   * ★GateLayer は gateId を props で受け取らず、display ストアの `plot.gateId` を
   *   (a) 重ねる子ゲートの絞り込み (b) **新しく引くゲートの親** に使う。
   *   ワークシートでその値を持っているのは **選択中のタイル**（LayoutView が
   *   タイル→ストアへ写している）。単一プロット側で母集団を変えてから戻ると、
   *   LayoutView の同期は「選択タイルが変わったとき」しか動かないのでずれる。
   *   ビューを切り替えるこの瞬間に揃え直す（effect ではなく同期的に：
   *   最初の1フレームでも「見えている母集団」と親が食い違わないように）。
   */
  const syncPlotToSelectedTile = useCallback(() => {
    const st = useLayoutStore.getState();
    const t = st.tiles.find((x) => x.id === st.selectedId) ?? null;
    if (!t) return;
    setPlot({
      gateId: t.gateId,
      mode: t.mode,
      xChannel: t.xChannel,
      yChannel: t.yChannel,
    });
  }, [setPlot]);

  /** 中央ビューの切り替え。★ビュー間の状態の受け渡しはここ1箇所に集める。 */
  const showView = useCallback(
    (v: CenterView) => {
      if (v === centerView) return;
      if (v === "comp") cameFrom.current = centerView;
      if (centerView === "single") {
        const p = useDisplayStore.getState().plot;
        singlePlot.current = {
          gateId: p.gateId,
          mode: p.mode,
          xChannel: p.xChannel,
          yChannel: p.yChannel,
        };
      }
      if (v === "single" && singlePlot.current) setPlot(singlePlot.current);
      if (v === "layout") {
        setLayoutMounted(true);
        syncPlotToSelectedTile();
      }
      setCenterViewState(v);
    },
    [centerView, setPlot, syncPlotToSelectedTile],
  );

  /**
   * ゲート木の「この母集団を表示」。★表示先は画面によって違う:
   *   単一プロット … display ストア（PlotView がそこから読む）
   *   ワークシート … **選択中のタイル**。タイルが母集団を持っているので、
   *     display ストアだけ書き換えると絵は前の母集団のまま親だけ変わる。
   */
  const showPopulation = useCallback(
    (gateId: string | null) => {
      if (centerView !== "layout") {
        setPlot({ gateId });
        return;
      }
      const st = useLayoutStore.getState();
      const tile =
        st.tiles.find((t) => t.id === st.selectedId) ?? st.tiles[0] ?? null;
      if (!tile) {
        push("warning", "ワークシートにタイルがありません（「＋ 追加」で1枚作ってください）。");
        return;
      }
      // ★明示していた軸レンジは母集団と一緒に捨てる（タイルの母集団セレクトと同じ）。
      // ★同じ母集団なら書かない（履歴は5段しかないので、押し直しで潰さない）。
      if ((tile.gateId ?? null) !== (gateId ?? null)) {
        st.updateTile(tile.id, { gateId, xRange: null, yRange: null });
      }
      st.select(tile.id);
      // ★display ストアもここで揃える（LayoutView の同期 effect 待ちにしない。
      //   タイルも選択も変わっていない場合は effect が動かないため）。
      syncPlotToSelectedTile();
    },
    [centerView, push, setPlot, syncPlotToSelectedTile],
  );

  /**
   * ⌘Z / ⇧⌘Z（Mac）と Ctrl+Z / Ctrl+Shift+Z。
   * ★input / textarea / select / contenteditable に入力中は発火させない
   *   （判定は store/history.ts の shortcutAction）。z 以外のキーには
   *   触らないので、ゲート作図中の Esc / Delete の挙動は変わらない。
   */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const act = shortcutAction(e);
      if (!act) return;
      e.preventDefault();
      const h = useHistoryStore.getState();
      void (act === "undo" ? h.undo() : h.redo());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 起動時: バックエンドの生死を確認してから一覧と補正行列を取りに行く
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const ok = await api.ping();
      if (cancelled) return;
      setBackendOnline(ok);
      if (!ok) {
        push(
          "error",
          "バックエンド (127.0.0.1:8777) に接続できません。uvicorn を起動してから「再接続」を押してください。",
        );
        return;
      }
      await bootstrap();
    })();
    return () => {
      cancelled = true;
    };
  }, [bootstrap, setBackendOnline, push]);

  const reconnect = async () => {
    const ok = await api.ping();
    setBackendOnline(ok);
    if (ok) {
      push("info", "バックエンドに接続しました。");
      await bootstrap();
    } else {
      push("error", "まだ接続できません。");
    }
  };

  const activeSample = samples.find((s) => s.sample_id === activeSampleId) ?? null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand" title="CytoCanvas — FACS 解析">
          <BrandMark />
          <div className="brand-text">
            <span className="brand-name">CytoCanvas</span>
            <span className="brand-sub eyebrow">FACS 解析</span>
          </div>
        </div>

        {/* ★`.tabs`（base.css）の見た目を借りたセグメント。ボタンに `tab` クラスは
            付けない —— 右パネルのタブを `.tabs .tab` で探しているスクリプトが、
            ラベルの重なる「補正」でこちらを拾ってしまう。 */}
        <div className="viewswitch tabs">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              className={centerView === v.id ? "on" : ""}
              aria-pressed={centerView === v.id}
              onClick={() => showView(v.id)}
              title={v.title}
            >
              <Icon name={v.icon} size={14} />
              {v.label}
            </button>
          ))}
        </div>

        {/* ★統合 Undo/Redo。サーバ側（ゲート・補正・ターゲット名）とワークシートの
            2本の履歴を、ユーザには1つの「戻す」に見せる。
            ★title は「戻す…」で始める。採寸スクリプトはこの文言で要素を掴み、
            積まれた操作のラベルまで読んでいる（.run/tile_resize_check）。 */}
        <div className="histctl">
          <button
            className="icon ghost"
            aria-label="戻す"
            disabled={!nextUndo || historyBusy}
            onClick={() => void historyUndo()}
            title={
              nextUndo
                ? `戻す: ${nextUndo.label}（⌘Z / Ctrl+Z）`
                : `戻せる操作がありません${historyNote}`
            }
          >
            <Icon name="undo" />
          </button>
          <button
            className="icon ghost"
            aria-label="進む"
            disabled={!nextRedo || historyBusy}
            onClick={() => void historyRedo()}
            title={
              nextRedo
                ? `進む: ${nextRedo.label}（⇧⌘Z / Ctrl+Shift+Z）`
                : `やり直せる操作がありません${historyNote}`
            }
          >
            <Icon name="redo" />
          </button>
        </div>

        {/* 読むだけの計器。★彩度を持たせるのは注意が要る状態だけ
            （未接続・未補正）。数値は等幅で、桁が揺れないようにする。 */}
        <div className="topbar-status">
          <span className={`conn ${backendOnline === false ? "off" : ""}`}>
            <span
              className="conn-state"
              role="status"
              title={
                backendOnline === null
                  ? "バックエンド (127.0.0.1:8777) への接続を確認中"
                  : backendOnline
                    ? "バックエンド (127.0.0.1:8777) に接続中"
                    : "バックエンド (127.0.0.1:8777) に接続できていません"
              }
            >
              {/* ★脈打つ点のほうが「バックエンド接続中」の6文字より速く読める。 */}
              <span
                className={
                  backendOnline === null ? "dot" : backendOnline ? "dot live" : "dot err"
                }
              />
              {backendOnline === null ? "確認中" : backendOnline ? "接続" : "未接続"}
            </span>
            {/* ★未接続のときだけ文字を出す。繋がっているときに「再接続」の
                4文字が常駐すると、平常時ほど画面が騒がしくなる。 */}
            <button
              className={backendOnline === false ? "sm" : "icon sm ghost"}
              aria-label="再接続"
              onClick={() => void reconnect()}
              title="再接続 — バックエンドへの接続を確かめ直す"
            >
              <Icon name="reset" size={12} />
              {backendOnline === false ? "再接続" : null}
            </button>
          </span>

          <span
            className="stat"
            title={
              "履歴が保持しているメモリ量（ゲート・補正行列・ターゲット名・ワークシートの" +
              "ドキュメント状態だけ）。イベントデータは履歴に入らないので、" +
              `FCS の大きさに関わらずこの程度で収まる。深さはサーバ側の操作` +
              `（ゲート・補正・ターゲット名）とワークシートで **別々に** ${HISTORY_LIMIT} 段ずつ` +
              `（合わせて最大 ${HISTORY_LOG_LIMIT} 段）。混ぜて数えると、サーバがまだ戻せる` +
              `操作をログから追い出してしまい、二度と戻せなくなる。`
            }
          >
            <span className="eyebrow">履歴</span>
            <span className="val">
              {historyDepth}/{HISTORY_LOG_LIMIT}
            </span>
            <span className="val faint">{formatBytes(historyBytes)}</span>
          </span>

          <span className="stat" title="いま適用している補正行列の出所">
            <span className="eyebrow">補正</span>
            <span className="val">
              {compSource === "none" ? "なし" : compSource}
              {compKey ? `（${compKey.slice(0, 8)}）` : ""}
            </span>
          </span>

          {/* ★データそのものが補正済みかどうか。見落とすと解析結果が間違うので、
              ここは1つだけ色を許す。 */}
          {compensationState && (
            <span
              className={`badge ${
                compensationState.state === "raw"
                  ? "warn"
                  : compensationState.state === "compensated"
                    ? "ok"
                    : ""
              }`}
              title={compensationState.evidence}
            >
              {compensationState.state === "raw"
                ? "未補正"
                : compensationState.state === "compensated"
                  ? "補正済み"
                  : "不明"}
            </span>
          )}

          {memory && (
            <>
              <span className="stat" title="EventStore のメモリ使用量（raw イベント）">
                <span className="eyebrow">メモリ</span>
                <span className="val">{(memory.raw_bytes / 1e6).toFixed(1)}MB</span>
              </span>
              <span className="stat" title="読み込み済みのサンプル数">
                <span className="val">{memory.n_samples}</span>
                <span className="eyebrow">サンプル</span>
              </span>
            </>
          )}

          <div className="sep" />

          <button
            className="icon ghost"
            aria-label={theme === "dark" ? "明るいテーマに切り替える" : "暗いテーマに切り替える"}
            title={
              theme === "dark"
                ? "明るいテーマに切り替える（論文fig作業・明るい部屋用）"
                : "暗いテーマに切り替える（既定。密度プロットが最も読める）"
            }
            onClick={toggleTheme}
          >
            <Icon name={theme === "dark" ? "sun" : "moon"} />
          </button>
        </div>
      </header>

      <ProjectBar />

      {/* ★補正モードは全幅（12×12 の行列を切らずに出す）。左右のサイドバーは畳む。 */}
      <div
        className="main"
        style={{
          gridTemplateColumns:
            centerView === "comp"
              ? "minmax(0, 1fr)"
              : `${showLeft ? PANE_L : PANE_RAIL}px minmax(${PANE_R}px, 1fr) ${
                  showRight ? PANE_R : PANE_RAIL
                }px`,
        }}
      >
        {/* ★補正のときは左右を grid から外す（全幅にする）。中央のセクションは
            **外さない** —— ワークシートを mount したまま隠すため。 */}
        {centerView !== "comp" && (
        <aside className={showLeft ? "left" : "left collapsed"}>
          {/* ★畳むハンドルが左ペインの見出しも兼ねる（「ファイル」＋件数）。
              見出しと畳むボタンを別に置くと、22px のレールに両方は入らない。 */}
          <button
            className="pane-toggle"
            aria-expanded={showLeft}
            aria-label={showLeft ? "ファイル一覧を畳む" : "ファイル一覧を開く"}
            title={showLeft ? "ファイル一覧を畳む" : "ファイル一覧を開く"}
            onClick={() => setShowLeft((v) => !v)}
          >
            {showLeft && <span className="eyebrow">ファイル</span>}
            {showLeft && samples.length > 0 && <span className="badge">{samples.length}</span>}
            <Icon
              className="pane-chev"
              name={showLeft ? "chevron-left" : "chevron-right"}
              size={13}
            />
          </button>
          {showLeft && <SampleList />}
        </aside>
        )}

        <section className="center">
          {/* ★単一プロットと補正は開いている間だけ mount する。単一プロットを
              隠したまま残すと、ワークシートでタイルを選び替えるたびに
              （display ストアが動くので）裏で描き直しに行ってしまう。
              取り直すのは1枚だけなので、残す利得より無駄な往復のほうが大きい。
              ★**表示中のビューを DOM 順で先に置く**。隠したワークシートにも
              `.plotview` が残るので、外から `document.querySelector('.plotview')`
              で掴む道具（.run/ の採寸スクリプト）が隠れたタイルを拾わないように。 */}
          {centerView === "single" && <PlotView />}
          {centerView === "comp" && <CompView onClose={() => showView(cameFrom.current)} />}
          {/* ★ワークシートは一度開いたら **隠すだけ**（unmount しない）。
              タイルのプロットデータは LayoutView の state にあるので、
              単一プロットや補正へ行って戻るたびに全タイルを取り直すのを避ける。
              display:none なら ResizeObserver も 0 を測るだけで、再表示時に
              測り直される（版面の採寸は box.avail>0 のときだけ効く）。 */}
          {layoutMounted && (
            <div
              className="center-pane"
              style={{
                display: centerView === "layout" ? "flex" : "none",
                flexDirection: "column",
                flex: "1 1 auto",
                minHeight: 0,
              }}
            >
              <LayoutView />
            </div>
          )}
        </section>

        {centerView !== "comp" && (
        <aside className={showRight ? "right" : "right collapsed"}>
          <button
            className="pane-toggle"
            aria-expanded={showRight}
            aria-label={showRight ? "右のパネルを畳む" : "右のパネルを開く"}
            title={showRight ? "右のパネルを畳む（プロットを広げる）" : "右のパネルを開く"}
            onClick={() => setShowRight((v) => !v)}
          >
            {showRight && <span className="eyebrow">パネル</span>}
            <Icon
              className="pane-chev"
              name={showRight ? "chevron-right" : "chevron-left"}
              size={13}
            />
          </button>
          {showRight && (
          <>
          {/* ★`tab` / `sel` クラスは採寸スクリプトの手掛かりなので残す。
              見た目は base.css の `.tabs > button.on` が持つ。 */}
          <div className="tabs" role="tablist" aria-label="右パネル">
            {TABS.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={panelTab === t.id}
                className={panelTab === t.id ? "tab sel on" : "tab"}
                onClick={() => setPanelTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div
            className="tabbody"
            role="tabpanel"
            aria-label={TABS.find((t) => t.id === panelTab)?.label}
          >
            {panelTab === "channels" && <ChannelPanel />}
            {panelTab === "gates" && (
              <GateTree
                sampleId={activeSampleId}
                onSelect={(id) => {
                  selectGate(id);
                  // ★ワークシートでは木のクリックは **選択だけ**。表示している
                  //   母集団はタイルが持っている（display ストアの plot.gateId は
                  //   LayoutView が選択中タイルから写す）。ここで上書きすると、
                  //   画面に出ているのは P1 のまま **新しく引くゲートの親だけ P3**
                  //   になり、%parent も違う母集団に対して計算される
                  //   （GateLayer は plot.gateId を親にする。gateId は props で取らない）。
                  if (centerView !== "layout") setPlot({ gateId: id });
                }}
                onShow={showPopulation}
              />
            )}
            {panelTab === "comp" && (
              <CompEditor onOpenFull={() => showView("comp")} />
            )}
            {panelTab === "stats" && (
              <StatsTable
                sampleIds={activeSampleId ? [activeSampleId] : []}
                channels={(activeSample?.channels ?? [])
                  .filter((c) => c.is_fluor)
                  .map((c) => c.name)}
              />
            )}
          </div>
          </>
          )}
        </aside>
        )}
      </div>

      <MessageBar />
    </div>
  );
}
