/**
 * 「最後に投げた要求だけを画面へ反映する」ための小道具。
 *
 * ★これを作った理由（実際に踏んだ不具合）
 *   サンプルやチャネルを素早く切り替えると、**先に投げた要求の応答が
 *   あとから届いて新しい表示を上書き**していた。
 *   - PlotView: fetch は abort していたが、**abort が効かない後段**
 *     （DecompressionStream での展開）を待ってから setState していたので、
 *     古いサンプルの密度が新しいタイトル・軸・ゲートの下に出た。
 *   - StatsTable: AbortController すら無く、到着順で上書きしていた。
 *
 * ★要点は「abort したか」ではなく「**自分がまだ最新か**」。
 *   ネットワークが終わったあとの重い処理（展開・デコード・整形）を挟んでも、
 *   最後に `run` した世代だけが `commit` を通る。
 */

export interface LatestRun {
  /** この要求に紐づく AbortSignal（fetch に渡す）。 */
  signal: AbortSignal;
  /** 自分が最新でなければ false。重い後処理の前後で見る。 */
  readonly current: boolean;
  /**
   * 最新のときだけ `fn` を実行する。世代が変わっていたら何もしない。
   * ★setState は必ずこれで包む。
   */
  commit: (fn: () => void) => void;
}

export class LatestRequest {
  private ctrl: AbortController | null = null;
  private seq = 0;

  /**
   * 新しい要求を始める。**前の要求は abort され、以後 commit を通さない**。
   */
  run(): LatestRun {
    this.ctrl?.abort();
    const ctrl = new AbortController();
    const my = ++this.seq;
    this.ctrl = ctrl;
    const self = this;
    return {
      signal: ctrl.signal,
      get current() {
        return self.seq === my && !ctrl.signal.aborted;
      },
      commit(fn: () => void) {
        if (self.seq === my && !ctrl.signal.aborted) fn();
      },
    };
  }

  /** アンマウント時に呼ぶ（進行中を止め、以後の commit も塞ぐ）。 */
  dispose() {
    this.ctrl?.abort();
    this.ctrl = null;
    this.seq++;
  }
}

/** エラーが「自分で abort した」ものかどうか。 */
export function isAbort(e: unknown): boolean {
  if (e instanceof DOMException && e.name === "AbortError") return true;
  const kind = (e as { kind?: unknown } | null)?.kind;
  return kind === "aborted";
}
