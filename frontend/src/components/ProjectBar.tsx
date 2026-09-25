/**
 * プロジェクト操作バー（.Experiment 取込 / ワークシート保存・読込 / 書き出し）。
 *
 * 統合検証で見つかった穴を塞ぐための追加コンポーネント。
 * バックエンドと API クライアントには実装があるのに、画面からどこにも
 * 到達できなかった3機能をここに集約する:
 *
 *  1. `.Experiment` 取込（§5.6 / §2-D）… 設計書が「v1.1 に前倒し」と裁定した目玉機能。
 *     取込 API がサーバ側でゲートを登録して件数まで返すので、ここでは
 *     **POST /api/gates を追い打ちしない**（GATE_EXISTS で 400 になる）。
 *     取り込んだ結果をゲート木ストアに読み直すだけでよい。
 *  2. ワークシート保存 / 読込（§6）。★保存は **モーダル**
 *     （components/SaveDialog.tsx）を挟む:
 *       - 「FCSデータを埋め込む」ON（既定）… ZIP バンドル `*.facsws`。
 *         元の .fcs が無くても開ける（サーバが FCS を同梱する）。
 *       - OFF … 単一 JSON `*.fcsws.json`。参照 + sha256 だけで軽いが、
 *         元ファイルを移動・削除すると開けない。
 *       拡張子は埋め込みの有無に合わせて補う（store/workspaceSave.ts）。
 *  3. 書き出し（§5.6）… プロットPNG / イベントCSV / ゲート後 FCS3.1。
 *     統計CSV は統計タブ側にあるのでここには置かない。
 *
 * ★用語: 画面では「ワークシート」で統一する（旧「ワークスペース」/「レイアウト」）。
 *   API のパス・JSON のキー（/api/workspace, layouts[]）は互換のため変えない。
 * ★元ファイル（/Volumes/... の .fcs / .Experiment）は読むだけ。書き出し先は
 *   ユーザが入力した別パス。既定値は元データフォルダを指さない。
 */
import { useState } from "react";
import api, { APIError, downloadBlob } from "../api/client.ts";
import Icon from "./Icon.tsx";
import PathPicker from "./PathPicker.tsx";
import SaveDialog from "./SaveDialog.tsx";
import { formatFileSize, normalizeWsPath } from "../store/workspaceSave.ts";
import { useSessionStore, DEFAULT_DATA_DIR } from "../store/session.ts";
import { useGateStore } from "../store/gates.ts";
import { useCompStore } from "../store/comp.ts";
import {
  layoutServerRef,
  pullLayoutFromServer,
  pushLayoutToServer,
  useLayoutStore,
} from "../store/layout.ts";
import { useDisplayStore, fallbackDisplayRange } from "../store/display.ts";
import { channelLabel, useLabelStore } from "../store/labels.ts";
import { useUIStore } from "../store/ui.ts";
import type { DisplaySpec, Gate, WorkspaceDoc } from "../api/types.ts";

/** 取込レスポンスの実体（サーバは型定義より多く返す）。 */
interface BdImportExtra {
  worksheet?: string | null;
  gates?: Gate[];
  gate_ids?: string[];
  tubes?: { tube_name: string; guid: string; matched_sample_id?: string | null }[];
  counts?: Record<string, Record<string, { n: number; pct_parent: number }>>;
  warnings?: string[];
}

const DEFAULT_EXPERIMENT = `${DEFAULT_DATA_DIR}/Experiment_001.Experiment`;

function baseName(p: string): string {
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || "export";
}

/**
 * ワークスペース JSON が受け付ける display type（core/workspace.py の
 * DISPLAY_TYPES）。hyperlog は入らないので、載せる前に落とす。
 */
const WS_DISPLAY_TYPES = new Set(["linear", "log", "asinh", "logicle"]);

function wsSpecs(specs: Record<string, DisplaySpec>): Record<string, DisplaySpec> {
  const out: Record<string, DisplaySpec> = {};
  for (const [ch, sp] of Object.entries(specs)) {
    if (sp && WS_DISPLAY_TYPES.has(sp.type)) out[ch] = sp;
  }
  return out;
}

function pair(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const a = Number(v[0]);
  const b = Number(v[1]);
  return Number.isFinite(a) && Number.isFinite(b) && a < b ? [a, b] : null;
}

/** doc.ui に載せる軸モードのキー（§6 の ui は未知キーも往復する）。 */
const UI_AXIS_KEY = "axis_range_mode";

/** エラーの1行（APIError なら日本語、それ以外は素の文言）。 */
function errText(e: unknown): string {
  if (e instanceof APIError) return e.userMessage;
  return e instanceof Error ? e.message : String(e);
}

/** サーバのエラーコード。`APIError.detail` は `CODE: 本文` の形（api/main.py）。 */
function errorCode(e: unknown): string | null {
  if (!(e instanceof APIError)) return null;
  const m = /^([A-Z][A-Z0-9_]*):/.exec(e.detail ?? "");
  return m ? m[1] : null;
}

/**
 * 「このバックエンドは `embed_fcs` というキー自体を知らない」か。
 *
 * ★判定に **HTTP ステータスだけを使ってはいけない**。未対応のサーバは
 *   `models.Req` が `extra="forbid"` なので **422 VALIDATION_ERROR** を返すが、
 *   同じ /api/workspace/save は WORKSPACE_INVALID・DIR_NOT_FOUND・WRITE_FAILED
 *   でも **400** を返す。400 を「未対応」と読むと、たとえば書き込み失敗のあとに
 *   キーを外して投げ直した2回目が**サーバ既定（embed_fcs=True）**で通り、
 *   「未対応だったので参照のみで保存した」と警告しながら全イベントを
 *   埋め込む、という食い違いが起きる。
 */
function isEmbedKeyRejected(e: unknown): boolean {
  if (!(e instanceof APIError) || e.status !== 422) return false;
  const code = errorCode(e);
  // VALIDATION_ERROR = このアプリのハンドラ / null = FastAPI 既定の {"detail":[…]}
  return code === null || code === "VALIDATION_ERROR";
}

export default function ProjectBar() {
  const push = useUIStore((s) => s.push);
  const pushError = useUIStore((s) => s.pushError);

  const samples = useSessionStore((s) => s.samples);
  const activeSampleId = useSessionStore((s) => s.activeSampleId);
  const refreshSamples = useSessionStore((s) => s.refresh);
  const loadMemory = useSessionStore((s) => s.loadMemory);

  const loadGates = useGateStore((s) => s.load);
  const recompute = useGateStore((s) => s.recompute);
  const gates = useGateStore((s) => s.gates);

  const compKey = useCompStore((s) => s.compKey);
  const loadComp = useCompStore((s) => s.load);

  const plot = useDisplayStore((s) => s.plot);
  const specFor = useDisplayStore((s) => s.specFor);
  const axisRangeFor = useDisplayStore((s) => s.axisRangeFor);

  const [expPath, setExpPath] = useState(DEFAULT_EXPERIMENT);
  const [wsPath, setWsPath] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  /** 保存モーダルを出しているか。 */
  const [saveOpen, setSaveOpen] = useState(false);

  const activeSample = samples.find((s) => s.sample_id === activeSampleId) ?? null;

  // ---------------------------------------------------------------- 取込
  const importExperiment = async () => {
    const path = expPath.trim();
    if (!path) return;
    setBusy("import");
    try {
      const res = (await api.bdimport.experiment({
        path,
        import_gates: true,
        import_spillover: true,
        // ★同梱行列は既定で適用しない。Alexa 488 行が恒等という欠陥があるので
        //   採用は補正タブで残差を見てから決める（§1.5 欠陥1）。
        apply_spillover: false,
      })) as unknown as BdImportExtra;

      // サーバ側で既にゲートは登録済み。ここでは木を読み直すだけ。
      await loadGates();
      await refreshSamples();
      const ids = useSessionStore.getState().samples.map((s) => s.sample_id);
      await recompute(ids, compKey);

      const matched = (res.tubes ?? []).filter((t) => t.matched_sample_id).length;
      const counts = activeSampleId ? (res.counts ?? {})[activeSampleId] : undefined;
      const detail = Object.entries(counts ?? {})
        .map(([gid, c]) => {
          const g = (res.gates ?? []).find((x) => x.id === gid);
          return `${g?.name ?? gid}=${c.n}（${c.pct_parent.toFixed(2)}% of parent）`;
        })
        .join(" / ");
      push(
        "info",
        `.Experiment を取り込みました: ゲート ${(res.gate_ids ?? []).length} 個 / ` +
          `チューブ ${matched}/${(res.tubes ?? []).length} 本を照合` +
          (detail ? ` — ${detail}` : ""),
        (res.warnings ?? []).join("\n") || null,
      );
      for (const w of res.warnings ?? []) push("warning", w);
    } catch (e) {
      pushError(e, ".Experiment の取込");
    } finally {
      setBusy(null);
    }
  };

  // ---------------------------------------------------------------- 保存 / 読込
  /**
   * 軸の設定（表示変換・固定レンジ・固定/自動）を載せたワークシート文書を作る。
   *
   * ★サーバは `channels[].range` を常に null で組み立てる（api/workspace.py の
   *   build_doc）。固定レンジは **クライアントだけが持つ状態** なので、
   *   組み立て済みの文書を貰って patch してから保存する。
   *   `range` は「null か有限値2要素」、`ui` は未知キーも通る（core/workspace.py）
   *   ので **バックエンドの変更は要らない**。
   * ★失敗したら null を返す（従来どおりサーバ組み立てで保存する）。
   */
  const axisAwareDoc = async (name: string) => {
    const st = useDisplayStore.getState();
    const specs = wsSpecs(st.specs);
    try {
      // 画面で選んだ表示変換をサーバへ押し上げる（channels[].display が埋まる）。
      // ★固定レンジは display space の区間なので、変換が一緒でないと復元できない。
      if (Object.keys(specs).length) await api.transform.setCurrent(specs);
    } catch {
      /* 古いバックエンドには PUT /api/transform/current が無い。patch で補う */
    }
    try {
      const cur = await api.workspace.doc();
      const doc = cur.doc;
      doc.name = name;
      doc.channels = (doc.channels ?? []).map((c) => ({
        ...c,
        display: specs[c.name] ?? c.display ?? null,
        range: st.fixedRanges[c.name] ?? null,
      }));
      doc.ui = {
        ...(doc.ui ?? {}),
        [UI_AXIS_KEY]: { x: st.plot.xRangeMode, y: st.plot.yRangeMode },
      };
      return doc;
    } catch (e) {
      push(
        "warning",
        "軸範囲の保存用に文書を取得できませんでした。サーバ側の組み立てで保存します" +
          `（${e instanceof Error ? e.message : String(e)}）。`,
      );
      return null;
    }
  };

  /**
   * ワークシートを1本の JSON に書き出す（モーダルの「保存」から呼ばれる）。
   *
   * @param embedEvents FCS のイベントデータを埋め込むか。
   *   ★`embed_fcs` は **必ず明示して送る**。キーを省くとサーバ既定
   *     （`embed_fcs=True`）が効くので、画面で「参照のみで保存します」と
   *     言いながら `.facsws` に全イベントが入る、という食い違いが起きる。
   *     キー自体を知らない古いサーバ（`extra="forbid"` で 422）のときだけ、
   *     キーを外して1回入れ直す（判定は {@link isEmbedKeyRejected}）。
   */
  const saveWorkspace = async (opts: { path: string; embedEvents: boolean }) => {
    const path = normalizeWsPath(opts.path, opts.embedEvents);
    if (!path) {
      push("error", "保存先のパスを入力してください（例 ~/Desktop/exp002.fcsws.json）。");
      return;
    }
    setBusy("save");
    try {
      // ★ターゲット名は打鍵から 600ms 遅れて PUT される（store/labels.ts）。
      //   保存を押すのはたいてい打ち終わった直後なので、先に吐き出させないと
      //   いま付けた名前が channels[].marker に載らない。
      await useLabelStore.getState().flush();
      const name = baseName(path);

      // ★**タイルの配置はクライアントにしかない**。サーバの state.layouts へ
      //   書き戻してからでないと、api/workspace.py の build_doc が（読込時に
      //   入った古い、または空の）layouts[] をそのまま組み立てるので、
      //   「並べたはずのワークシートが入っていないワークシート」が保存される。
      //   ★doc を組む axisAwareDoc（GET /api/workspace/doc）より **前**に押し上げる。
      const nTiles = useLayoutStore.getState().tiles.length;
      await pushLayoutToServer(name);
      // ★push は失敗しても例外を投げない（store 側が warning を出して握る）。
      //   反映されたかは「サーバ側ワークシートの名前が今回の名前になったか」で見る。
      //   /api/layout/save を持たない古いバックエンドは **黙って何もしない**ので、
      //   これを確かめないと「配置の入っていないファイル」を成功として報告してしまう。
      //   タイルが0枚のときは押し上げるものが無いだけなので何も言わない。
      const layoutPushed = nTiles === 0 || layoutServerRef().name === name.trim();
      if (!layoutPushed) {
        push(
          "warning",
          "保存したファイルに「ワークシートの並び」は入りません" +
            "（サーバがタイルの配置を受け付けませんでした）。" +
            "ゲート・補正・軸設定は入っています。",
        );
      }

      const doc = await axisAwareDoc(name);
      const base = { path, doc, name };
      const wantEmbed = opts.embedEvents;

      let res;
      /** キー自体を知らない古いバックエンドだったか（文言の出し分け用）。 */
      let embedKeyRejected = false;
      try {
        res = await api.workspace.save({ ...base, embed_fcs: wantEmbed });
      } catch (e) {
        if (!isEmbedKeyRejected(e)) throw e;
        // 埋め込みという概念が無いバックエンド。キーを外すと参照のみで通る。
        res = await api.workspace.save(base);
        embedKeyRejected = true;
      }

      setWsPath(res.path ?? path);
      setSaveOpen(false);
      // ★**サーバが実際にどうしたか**（WorkspaceSaveResponse.embedded）だけを見る。
      //   指定と結果は一致しない: `.json` に保存すると埋め込みは黙って落ちるし、
      //   キーを外して入れ直した2回目が何をしたかもここにしか出ない。
      //   キーを持たない古いサーバは埋め込み機能自体が無いので、
      //   応答に `embedded` が無ければ「埋め込んでいない」が正しい。
      const embedded = res.embedded === true;
      const nEmbedded = Number.isFinite(Number(res.embedded_samples))
        ? Number(res.embedded_samples)
        : embedded
          ? samples.length
          : 0;
      if (wantEmbed && !embedded) {
        push(
          "warning",
          embedKeyRejected
            ? "このバックエンドは FCS データの埋め込みに未対応でした。" +
                "参照のみで保存したので、元の FCS ファイルを移動・削除すると開けません。"
            : "FCS データは埋め込まれませんでした（参照のみで保存）。" +
                "元の FCS ファイルを移動・削除すると開けません。",
        );
      }
      const size = Number.isFinite(Number(res.bytes))
        ? `${formatFileSize(Number(res.bytes))} / `
        : "";
      push(
        "info",
        `ワークシートを保存しました: ${res.path ?? path}（${size}サンプル ${samples.length} / ` +
          `ゲート ${gates.length} / ` +
          (embedded
            ? `FCS埋め込み ${nEmbedded} 件。元ファイルが無くても開けます）`
            : "FCS埋め込みなし。元ファイルが必要です）") +
          (layoutPushed ? "" : "※タイルの配置は入っていません"),
        (res.lint ?? []).join("\n") || null,
      );
      for (const l of res.lint ?? []) push("warning", `lint: ${l}`);
      for (const w of res.warnings ?? []) push("warning", w);
      for (const s of res.skipped ?? []) {
        push(
          "warning",
          `埋め込めなかったサンプル: ${JSON.stringify(s)}（元ファイルが必要です）`,
        );
      }
    } catch (e) {
      pushError(e, "ワークシートの保存");
    } finally {
      setBusy(null);
    }
  };

  /** 読み込んだ文書から軸の設定（変換・固定レンジ・固定/自動）を戻す。 */
  const restoreAxes = (doc: WorkspaceDoc | null | undefined) => {
    if (!doc) return;
    const st = useDisplayStore.getState();
    const specs: Record<string, DisplaySpec> = {};
    const ranges: Record<string, [number, number]> = {};
    for (const c of doc.channels ?? []) {
      if (!c?.name) continue;
      if (c.display && WS_DISPLAY_TYPES.has(c.display.type)) specs[c.name] = c.display;
      const r = pair(c.range);
      if (r) ranges[c.name] = r;
    }
    if (Object.keys(specs).length) st.setSpecs(specs);
    st.setFixedRanges(ranges);
    const m = (doc.ui ?? {})[UI_AXIS_KEY] as { x?: unknown; y?: unknown } | undefined;
    st.setRangeMode("x", m?.x === "auto" ? "auto" : "fixed");
    st.setRangeMode("y", m?.y === "auto" ? "auto" : "fixed");
  };

  const loadWorkspace = async () => {
    const path = wsPath.trim();
    if (!path) {
      push("error", "読み込むワークシートのパスを入力してください。");
      return;
    }
    setBusy("load");
    try {
      const res = await api.workspace.load({ path, apply: true, open_missing: true });
      await refreshSamples();
      await loadComp();
      await loadGates();
      await loadMemory();   // ★読込は裏でサンプルを開き直すのでメモリ表示も更新する
      // ★チャネルのターゲット名も JSON に入っている（channels[].marker /
      //   samples[].channel_markers）。サーバ側の EventStore には復元済みなので、
      //   ここで拾い直さないと画面だけ前のセッションの名前のままになる。
      //   ★refreshSamples() の**後**に呼ぶこと（絞り込みに使う channels[] が要る）。
      //   ★serverWins: 読み込んだワークスペースにターゲット名が無ければ「無い」が正解。
      //     前のセッションで打った名前を残すと、JSON と画面が食い違う。
      await useLabelStore.getState().load({ serverWins: true });
      // ★軸: 表示変換 → 固定レンジ → 固定/自動 の順に入れる。
      //   setSpecs は「変換が変わったチャネルの固定値」を捨てるので、
      //   **必ず先に specs を入れてから** レンジを差し替える（逆順だと消える）。
      restoreAxes(res.doc);
      const ids = useSessionStore.getState().samples.map((s) => s.sample_id);
      await recompute(ids, useCompStore.getState().compKey);

      // ★読込はサーバの state.layouts を入れ替えるが、**画面のタイルは
      //   自動では変わらない**（LayoutView の自動復元はページを開いた最初の
      //   1回だけ。タブを行き来するたびにユーザの編集を潰さないための設計）。
      //   ここで拾い直さないと、保存したワークシートを開いてもタイルは前のまま
      //   ＝ ブラウザを再読込しないと戻らない。
      // ★ゲート木を読み終わってから呼ぶ（タイトルに母集団名を出すため）。
      // ★契約上ここは投げない（取れなければ false を返す）が、万一投げると
      //   以降の案内が全部出なくなるので囲っておく。読込そのものは成立させる
      //   —— ゲート・補正・軸設定は既に入っている。
      let tilesRestored = false;
      try {
        tilesRestored = await pullLayoutFromServer();
      } catch (e) {
        push(
          "warning",
          `タイルの配置を復元できませんでした（${errText(e)}）。` +
            "ゲート・補正・軸設定は読み込めています。",
        );
      }

      // ★`status` だけで判断しない。`.facsws` から復元したサンプルは
      //   「元ファイルは無いが loaded:true」になる。ここを混同すると、
      //   埋め込み保存したのに毎回「元ファイルが見つからない」と警告が出て、
      //   埋め込んだ意味がユーザに伝わらない。
      const resolve = res.resolve ?? [];
      const bad = resolve.filter((r) => r.status !== "ok" && r.loaded !== true);
      const fromBundle = resolve.filter((r) => r.status !== "ok" && r.loaded === true);
      push(
        "info",
        `ワークシートを読み込みました: ${res.doc?.name ?? baseName(path)}` +
          `（サンプル ${resolve.length} 件中 ${resolve.length - bad.length} 件を復元` +
          (fromBundle.length
            ? `。うち ${fromBundle.length} 件は埋め込んだ FCS データから（元ファイルは不要）`
            : "") +
          "）" +
          // ★false は「ファイルに配置が入っていない」と「サーバから取れなかった」の
          //   両方があるので、どちらでも嘘にならない書き方にする。
          (tilesRestored ? "" : "。タイルの配置は復元されませんでした"),
      );
      for (const r of bad) {
        push(
          "warning",
          `${r.sample_id}: ${r.status === "missing" ? "元ファイルが見つからず、埋め込みデータもありません" : "元ファイルが変わっている（sha256 不一致）"} — ${r.path}`,
        );
      }
      for (const w of res.warnings ?? []) push("warning", w);
    } catch (e) {
      pushError(e, "ワークシートの読込");
    } finally {
      setBusy(null);
    }
  };

  // ---------------------------------------------------------------- 書き出し
  const exportPng = async () => {
    if (!activeSampleId || !plot.xChannel || !plot.yChannel) {
      push("error", "2次元プロットを表示してから書き出してください。");
      return;
    }
    setBusy("png");
    try {
      const xSpec = specFor(plot.xChannel);
      const ySpec = specFor(plot.yChannel);
      const blob = await api.exports.png({
        sample_id: activeSampleId,
        x: {
          channel: plot.xChannel,
          display: xSpec,
          // ★固定モードなら画面と同じ値。自動モードは null になるので、
          //   書き出しでは全範囲に落とす（サーバに測らせても画面と一致しない）。
          range: axisRangeFor("x") ?? fallbackDisplayRange(xSpec),
          range_space: "display",
        },
        y: {
          channel: plot.yChannel,
          display: ySpec,
          range: axisRangeFor("y") ?? fallbackDisplayRange(ySpec),
          range_space: "display",
        },
        gate_id: plot.gateId,
        bins: plot.bins,
        sigma: plot.sigma,
        comp_key: compKey,
        show_outliers: plot.showOutliers,
        width: 900,
        height: 800,
        dpi: 150,
        // ★タイトルも画面と同じ表示名にする（軸ラベルはサーバ側が同じ規則で焼く）。
        // ★PIL の既定フォントは "—" や "×" のグリフを持たず豆腐（▯）になるので
        //   区切りは ASCII にする（軸の目盛が label_plain なのと同じ理由）。
        title:
          `${activeSample?.tube_name ?? activeSampleId} / ` +
          `${channelLabel(plot.xChannel, activeSampleId)} vs ` +
          `${channelLabel(plot.yChannel, activeSampleId)}`,
        // ★配色を必ず送る。送らないとサーバ既定の flowjo で焼かれ、
        //   画面で viridis を選んでいても書き出しだけ色が違う、になる。
        //   background は "auto" ではなく**画面で解決済みの値**を送る
        //   （ユーザが明示的に選んだ白/黒を尊重するため）。
        cmap: plot.colormap,
        reverse: plot.colormapReverse,
        background: plot.background,
      });
      downloadBlob(blob, `${activeSample?.tube_name ?? "plot"}_${plot.xChannel}_${plot.yChannel}.png`);
      push("info", "プロットを PNG で書き出しました。");
    } catch (e) {
      pushError(e, "PNG の書き出し");
    } finally {
      setBusy(null);
    }
  };

  const exportCsv = async () => {
    if (!activeSampleId) return;
    setBusy("csv");
    try {
      const blob = await api.exports.csv({
        sample_id: activeSampleId,
        gate_id: plot.gateId,
        channels: null,
        comp_key: compKey,
        space: "analysis",
        max_events: null,
      });
      downloadBlob(blob, `${activeSample?.tube_name ?? "events"}.csv`);
      push(
        "info",
        "イベントを CSV で書き出しました（analysis space = 補正済み・表示変換前のリニア値）。",
      );
    } catch (e) {
      pushError(e, "CSV の書き出し");
    } finally {
      setBusy(null);
    }
  };

  const exportFcs = async () => {
    if (!activeSampleId) return;
    setBusy("fcs");
    try {
      const blob = await api.exports.fcs({
        sample_id: activeSampleId,
        gate_id: plot.gateId,
        comp_key: compKey,
        apply_comp: true,
        channels: null,
      });
      downloadBlob(blob, `${activeSample?.tube_name ?? "export"}_comp.fcs`);
      push(
        "info",
        "FCS3.1 で書き出しました（補正を適用し $COMMENT に明記。APPLY COMPENSATION は書きません）。",
      );
    } catch (e) {
      pushError(e, "FCS の書き出し");
    } finally {
      setBusy(null);
    }
  };

  const disabled = busy !== null;
  /** 畳んでいる間も出しておく「いま開いているワークシート」。 */
  const wsName = wsPath.trim() ? baseName(wsPath) : "";

  return (
    /* ★.panel-actions は他のツールバーと共有のクラス。並び・面・余白は
       styles/dialogs.css §3 の .panel-actions.pjb が持つ（複合セレクタなので
       shell.css 側が .panel-actions を触っても崩れない）。 */
    <div className="panel-actions pjb">
      <div className="pjb-bar">
        <button
          className="ghost pjb-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title="取込・保存・書き出し"
        >
          <Icon name="chevron-right" size={13} />
          プロジェクト
        </button>

        {/* ★畳んでいても**状態**は消さない。機能名の羅列（取込／保存／書き出し）
            だけだと、どのワークシートを開いているのか分からない。 */}
        <div className="pjb-summary">
          <span className="eyebrow">ワークシート</span>
          {wsName ? (
            <span className="pjb-ws mono truncate" title={wsPath}>
              {wsName}
            </span>
          ) : (
            <span className="pjb-ws none">未選択</span>
          )}
          <span className="badge" title="読み込み済みサンプル数">
            {samples.length} サンプル
          </span>
          <span className="badge" title="登録済みゲート数">
            {gates.length} ゲート
          </span>
        </div>
      </div>

      {open && (
        <div className="pjb-body">
          <div className="pjb-group pjb-wide" role="group" aria-label=".Experiment の取込">
            <span className="eyebrow pjb-label">
              <Icon name="folder" size={13} />
              .Experiment
            </span>
            <input
              type="text"
              className="pjb-exp"
              value={expPath}
              spellCheck={false}
              placeholder={DEFAULT_EXPERIMENT}
              aria-label=".Experiment のパス"
              onChange={(e) => setExpPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void importExperiment();
              }}
            />
            <button onClick={() => void importExperiment()} disabled={disabled}>
              {busy === "import" ? (
                <>
                  <span className="spinner" />
                  取込中…
                </>
              ) : (
                <>
                  <Icon name="gate" size={13} />
                  ゲートを取り込む
                </>
              )}
            </button>
          </div>

          <div className="pjb-group pjb-wide" role="group" aria-label="ワークシート">
            <span
              className="eyebrow pjb-label"
              title="ゲート・補正・表示変換・ページ配置をまとめた 1 本の JSON（*.fcsws.json）"
            >
              <Icon name="worksheet" size={13} />
              ワークシート
            </span>
            {/* ★読込するワークシートもピッカーで選ぶ（手打ちはピッカーの中に残す）。
                保存モーダルの既定値にもなるので、値は wsPath 1本で共有する。 */}
            <PathPicker
              mode="file"
              exts={[".facsws", ".json"]}
              value={wsPath}
              onChange={setWsPath}
              disabled={disabled}
              placeholder="ワークシートを選ぶ（.facsws / .fcsws.json）"
              testId="ws-path"
            />
            <button
              onClick={() => setSaveOpen(true)}
              disabled={disabled}
              title="保存の前に、FCSデータを埋め込むかどうかを確認します"
            >
              {busy === "save" ? (
                <>
                  <span className="spinner" />
                  保存中…
                </>
              ) : (
                <>
                  <Icon name="save" size={13} />
                  保存…
                </>
              )}
            </button>
            <button onClick={() => void loadWorkspace()} disabled={disabled}>
              {busy === "load" ? (
                <>
                  <span className="spinner" />
                  読込中…
                </>
              ) : (
                <>
                  <Icon name="open" size={13} />
                  読込
                </>
              )}
            </button>
          </div>

          <div className="pjb-group" role="group" aria-label="書き出し">
            <span className="eyebrow pjb-label">
              <Icon name="export" size={13} />
              書き出し
            </span>
            {/* 同じ対象を3つの形式で出すだけなので、1つの連結ボタンにまとめる。 */}
            <div className="btn-group">
              <button onClick={() => void exportPng()} disabled={disabled || !activeSampleId}>
                {busy === "png" && <span className="spinner" />}
                PNG
              </button>
              <button onClick={() => void exportCsv()} disabled={disabled || !activeSampleId}>
                {busy === "csv" && <span className="spinner" />}
                CSV
              </button>
              <button onClick={() => void exportFcs()} disabled={disabled || !activeSampleId}>
                {busy === "fcs" && <span className="spinner" />}
                FCS
              </button>
            </div>
            {/* ★書き出す範囲は毎回変わるので、ボタンの隣に必ず出す。 */}
            <span className={plot.gateId ? "badge accent" : "badge"}>
              {plot.gateId ? "現在のゲート内のみ" : "全イベント"}
            </span>
          </div>
        </div>
      )}

      {/* ★保存モーダル。パネルを畳んでいても開ける（保存中は Esc でも閉じない）。 */}
      <SaveDialog
        open={saveOpen}
        busy={busy === "save"}
        defaultPath={wsPath}
        samples={samples.map((s) => ({
          n_events: s.n_events,
          n_channels: s.channels.length,
        }))}
        onCancel={() => setSaveOpen(false)}
        onSave={(o) => void saveWorkspace(o)}
      />
    </div>
  );
}
