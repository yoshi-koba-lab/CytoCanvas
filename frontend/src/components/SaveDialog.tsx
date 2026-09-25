/**
 * ワークシートの保存ダイアログ（モーダル）。
 *
 * ★ユーザ要望（2026-07-31）:
 *   「保存するときに読み込んだ fcs ファイルの情報を全て取り込んで保存し、
 *     その後は fcs ファイルが無くても開けるようにしたい。ただしその保存の時に
 *     メッセージが出るようにし、そのチェックボックスを外すと fcs ファイルを
 *     取り込まない選択肢も取れるようにしてほしい」
 *
 *   → 「埋め込む / 参照のみ」の二択（**既定は埋め込む**）。どちらを選ぶかで
 *      ファイルサイズが桁で変わるので、**両方の見積りを並べて**出し、
 *      副作用（元ファイルが要るか・何サンプル埋め込めるか）は、それぞれの
 *      選択肢の中に1回だけ書く。同じ警告を下にもう1本積むと読み飛ばされる。
 *
 * ★見積りはサーバの GET /api/workspace/estimate を使う。生えていない
 *   バックエンドでは **空欄にせず** クライアント側の概算に落として「約」を付ける
 *   （数字が出ないと選びようがない）。
 * ★Esc で閉じる。保存中はボタンを無効化して二重送信させない。
 */
import { useCallback, useEffect, useState } from "react";
import api from "../api/client.ts";
import Icon from "./Icon.tsx";
import PathPicker, { isAbsolutePath } from "./PathPicker.tsx";
import { baseOf, dirOf } from "../store/pathPicker.ts";
import {
  estimateLine,
  estimateLocally,
  formatFileSize,
  normalizeWsPath,
  pickEstimate,
} from "../store/workspaceSave.ts";
import type { EstimatePair, SampleSize } from "../store/workspaceSave.ts";

export interface SaveDialogProps {
  open: boolean;
  /** 保存中（親が握る）。true の間は入力もボタンも止める。 */
  busy: boolean;
  /** パス入力欄の初期値。 */
  defaultPath: string;
  /** 概算に使うサンプルの寸法（サーバに estimate が無いときだけ使う）。 */
  samples: SampleSize[];
  onCancel: () => void;
  onSave: (opts: { path: string; embedEvents: boolean }) => void;
}

const EMPTY: EstimatePair = { embedded: null, linked: null };

export default function SaveDialog(props: SaveDialogProps) {
  const { open, busy, defaultPath, samples, onCancel, onSave } = props;

  const [path, setPath] = useState(defaultPath);
  const [embed, setEmbed] = useState(true);
  const [est, setEst] = useState<EstimatePair>(EMPTY);
  /**
   * サーバの見積り応答をそのまま持っておく。
   * ★「埋め込みなし」の数字は**どの容器で書くか**で変わる（プレーン JSON か
   *   参照のみ ZIP か）。パスは後から変わるので、生の応答から選び直せるようにする。
   */
  const [rawEst, setRawEst] = useState<Record<string, unknown> | null>(null);
  /** サーバに聞けず概算に落ちたか（画面に「約」を出す）。 */
  const [approx, setApprox] = useState(false);
  const [estimating, setEstimating] = useState(false);
  /** サーバが埋め込みに対応しているか（null = まだ分からない）。 */
  const [canEmbed, setCanEmbed] = useState<boolean | null>(null);
  /** 埋め込める / 全サンプル数と、元ファイルが見つからないもの。 */
  const [detail, setDetail] = useState<{
    n: number;
    total: number;
    missing: string[];
  } | null>(null);

  // 開くたびに入力を初期化する（前回の値を引きずらない）
  useEffect(() => {
    if (!open) return;
    setPath(defaultPath);
    setEmbed(true);
    setEst(EMPTY);
    setRawEst(null);
    setApprox(false);
  }, [open, defaultPath]);

  /** 見積りを取り直す。★埋め込みあり／なしの**両方**を必ず埋める。 */
  const refreshEstimate = useCallback(async () => {
    setEstimating(true);
    try {
      const res = await api.workspace.estimate();
      if (res) {
        // ★1回の応答に embedded_bytes / referenced_bytes / json_bytes が入る。
        //   どれを「埋め込みなし」として出すかは描画時にパスから決める。
        setRawEst(res as Record<string, unknown>);
        setApprox(false);
        setCanEmbed(true);
        const total = Number(res.n_samples);
        const n = Number(res.n_embeddable);
        setDetail({
          n: Number.isFinite(n) ? n : 0,
          total: Number.isFinite(total) ? total : samples.length,
          missing: (res.missing ?? [])
            .map((m) => String((m as { sample_id?: unknown }).sample_id ?? ""))
            .filter(Boolean),
        });
        return;
      }
      // サーバに estimate が無い → クライアント概算（doc の実サイズ + イベント量）
      setCanEmbed(false);
      setDetail(null);
      setRawEst(null);
      let docBytes = 0;
      try {
        const cur = await api.workspace.doc();
        docBytes = JSON.stringify(cur.doc ?? {}).length;
      } catch {
        /* doc も取れないなら 0（イベント量だけの概算になる） */
      }
      setEst(estimateLocally(samples, docBytes));
      setApprox(true);
    } catch {
      // 見積りに失敗しても保存はできる。数字だけ諦める。
      setDetail(null);
      setRawEst(null);
      setEst(estimateLocally(samples, 0));
      setApprox(true);
    } finally {
      setEstimating(false);
    }
  }, [samples]);

  useEffect(() => {
    if (!open) return;
    void refreshEstimate();
  }, [open, refreshEstimate]);

  // Esc で閉じる（保存中は閉じない = 二重操作をさせない）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (!busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  /**
   * ★**実際に保存される設定**。チェックボックスの生の値（embed）ではない。
   *   サーバに埋め込み機能が無いとき（canEmbed === false）は強制的に参照のみ
   *   になるので、「いま選んでいる設定なら…」と説明する数字・警告・拡張子は
   *   すべてこちらを見ること。生の embed を見ると、「参照のみで保存します」と
   *   書いた真下に埋め込み時の 810 MB が出る（実測）。
   */
  const embedOn = embed && canEmbed !== false;
  // ★埋め込みの有無で拡張子が変わる（.facsws / .fcsws.json）。
  //   先に合わせておかないとサーバが付け替えて警告を出す。
  const finalPath = normalizeWsPath(path, embedOn);

  // ★「埋め込みなし」で実際に書かれる容器を先に決める。既定（拡張子なし）は
  //   `.fcsws.json` = プレーン JSON。ユーザが自分で `.facsws` と書いたときだけ
  //   参照のみの ZIP になる。ここを取り違えると見積りが実測と桁で食い違う。
  const linkedPath = normalizeWsPath(path, false);
  const linkedIsPlainJson = !linkedPath || /\.json$/i.test(linkedPath);
  const eff = rawEst ? pickEstimate(rawEst, true, linkedIsPlainJson) : est;
  const chosen = embedOn ? eff.embedded : eff.linked;
  /**
   * ★相対パスは受け取らない。サーバは `os.path.abspath()` を
   *   **バックエンドの CWD**（backend/run.sh が backend/ へ cd している）に
   *   対して解決するので、`exp002.facsws` のような値はユーザが選んだ
   *   フォルダではなく backend/ の下に黙って書かれる。
   *   PathPicker 側でも出させないが、手打ち・古い既定値の分をここでも止める。
   */
  const canSave = !busy && !!finalPath && isAbsolutePath(finalPath);

  const submit = () => {
    if (!canSave) return;
    onSave({ path: finalPath, embedEvents: embedOn });
  };

  /** 見積り1つ分の表記。概算のときだけ「約」を付ける（estimateLine と揃える）。 */
  const sizeText = (bytes: number | null) =>
    bytes == null ? "—" : `${approx ? "約 " : ""}${formatFileSize(bytes)}`;

  /**
   * ★フォルダとファイル名を分けて出す。「どこに書かれるか」を目で確かめ
   *   られないと、相対パス事故（バックエンドの CWD に黙って書かれる）を
   *   ユーザ側で見つけようがない。だからここは省略せず全部出す。
   */
  const finalDir = dirOf(finalPath);
  const finalBase = baseOf(finalPath);
  const dirPrefix = finalDir === "/" ? "/" : finalDir ? `${finalDir}/` : "";

  return (
    <div
      className="modal-back"
      role="presentation"
      onMouseDown={(e) => {
        // 背景クリックで閉じる（保存中は閉じない）
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="modal card"
        role="dialog"
        aria-modal="true"
        aria-label="ワークシートの保存"
      >
        <div className="modal-head">
          <Icon name="save" size={16} />
          <h3>ワークシートを保存</h3>
          {/* 閉じ方は Esc / 背景クリックと同じ onCancel。保存中は閉じない。 */}
          <button
            className="icon ghost"
            aria-label="閉じる"
            disabled={busy}
            onClick={onCancel}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="modal-body">
          {/* ★保存先は「場所 = ピッカー」＋「名前 = 入力」。手打ちしたい人は
              ピッカーの中の「パスを直接入力」を使う。拡張子は下で自動補完する。 */}
          <div className="modal-row">
            <span className="eyebrow">保存先</span>
            <PathPicker
              mode="save"
              exts={[".facsws", ".json"]}
              value={path}
              onChange={setPath}
              disabled={busy}
              placeholder="場所を選ぶ（元データフォルダには書かない）"
              namePlaceholder="exp002（拡張子は自動）"
              onCommit={submit}
              testId="save-path"
            />
          </div>

          {finalPath && (
            <div className="sv-path">
              <Icon name="file" size={13} />
              <span className="sv-path-val">
                {dirPrefix}
                <span className="sv-path-base">{finalBase}</span>
                {finalPath !== path.trim() && (
                  <span className="sv-path-why">
                    {embedOn
                      ? "FCS を同梱するので .facsws を付けました。"
                      : "参照のみなので .fcsws.json を付けました。"}
                  </span>
                )}
              </span>
            </div>
          )}

          {finalPath && !isAbsolutePath(finalPath) && (
            <div className="modal-warn">
              <Icon name="warning" size={14} />
              <span>
                保存先はフルパスで指定してください（<code>/</code> か <code>~/</code> で
                始まるパス）。相対パスはバックエンドの作業フォルダに書かれてしまいます。
              </span>
            </div>
          )}

          {/* ★二択を**並べて**出す。埋め込むかどうかでファイルが桁で変わるので、
              片方だけ見せても選べない。それぞれの副作用は**1回だけ**、その
              選択肢の中に書く（同じ警告を下にもう1本出すと読み飛ばされる）。 */}
          <div className="modal-row">
            <span className="eyebrow">FCSデータ</span>
            <div className="sv-opts" role="radiogroup" aria-label="FCSデータの扱い">
              <label
                className={
                  embedOn ? "sv-opt on" : canEmbed === false ? "sv-opt off" : "sv-opt"
                }
              >
                <span className="sv-opt-head">
                  <input
                    type="radio"
                    name="ws-embed"
                    checked={embedOn}
                    disabled={busy || canEmbed === false}
                    onChange={() => setEmbed(true)}
                  />
                  埋め込む
                </span>
                <span className="sv-opt-size">
                  {estimating ? <span className="spinner" /> : sizeText(eff.embedded)}
                </span>
                {canEmbed === false ? (
                  /* 押せない理由は、押せないものの隣に置く。
                     ★文は必ず1つの span にまとめる（flex の中に素のテキストと
                       <code> を並べると、別々の item に切られて縦に割れる）。 */
                  <span className="sv-opt-note live">
                    <Icon name="warning" size={13} />
                    <span>
                      このバックエンドは未対応です（<code>/api/workspace/estimate</code>
                      がありません）。
                    </span>
                  </span>
                ) : (
                  <span className="sv-opt-note">
                    <span>元の FCS ファイルが無くても開けます。</span>
                  </span>
                )}
                {detail && (
                  <span className="sv-opt-meta">
                    埋め込めるのは {detail.n}/{detail.total} サンプル。
                  </span>
                )}
              </label>

              <label className={embedOn ? "sv-opt" : "sv-opt on"}>
                <span className="sv-opt-head">
                  <input
                    type="radio"
                    name="ws-embed"
                    checked={!embedOn}
                    disabled={busy}
                    onChange={() => setEmbed(false)}
                  />
                  参照のみ
                </span>
                <span className="sv-opt-size">
                  {estimating ? <span className="spinner" /> : sizeText(eff.linked)}
                </span>
                <span className={embedOn ? "sv-opt-note" : "sv-opt-note live"}>
                  {!embedOn && <Icon name="warning" size={13} />}
                  <span>元の FCS ファイルが必要です。移動・削除すると開けません。</span>
                </span>
              </label>
            </div>
          </div>

          {/* 見積りはこの画面で一番読む数字。選んだ設定の結果を1つだけ大きく出す。 */}
          <div className="sv-est">
            <div className="sv-est-main">
              <span className="eyebrow">いま選んでいる設定なら</span>
              <span className="sv-est-size">
                {estimating ? <span className="spinner" /> : sizeText(chosen)}
              </span>
            </div>
            <div className="sv-est-side">
              <span className="sv-est-src">
                {approx
                  ? "サーバに見積り機能が無いため、イベント数からの概算です。"
                  : "サーバが実データで見積もった値です。"}
              </span>
              <span className="sv-est-both" data-testid="ws-estimate">
                {estimating ? "見積り中…" : estimateLine(eff, approx)}
              </span>
            </div>
          </div>

          {detail && detail.missing.length > 0 && embedOn && (
            <div className="modal-warn">
              <Icon name="warning" size={14} />
              <span>
                元ファイルが見つからないサンプルは埋め込めません:{" "}
                {detail.missing.join(", ")}
              </span>
            </div>
          )}
        </div>

        <div className="modal-foot">
          {/* ★保存できない理由は主ボタンの隣に出す。ボタンが無効なだけだと、
              場所を選んでいないのか名前が無いのか分からない。 */}
          {!finalPath && (
            <span className="modal-foot-hint">
              保存する場所を選び、ファイル名を入力してください。
            </span>
          )}
          <button onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="primary" onClick={submit} disabled={!canSave}>
            {busy ? (
              <>
                <span className="spinner" />
                保存中…
              </>
            ) : (
              "保存"
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
