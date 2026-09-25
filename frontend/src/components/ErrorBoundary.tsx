/**
 * 予期しない例外で白画面にしないための境界。
 * 描画コード（canvas / 変換）で落ちても、原因を画面に出して再試行できるようにする。
 *
 * ★ここへ来た人は既に困っている。生のスタックを投げ出さず、
 *   「何が起きたか」「次に何を押せばいいか」「詳細」の3段に分けて出す。
 * ★クラスは .fatal（styles/shell.css）。トークン以外の色を使わない。
 */
import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import Icon from "./Icon.tsx";

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("UI で例外が発生しました", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="fatal" role="alert">
        <div className="fatal-card card">
          <div className="fatal-head">
            <span className="fatal-icon">
              <Icon name="warning" size={20} />
            </span>
            <div>
              <div className="eyebrow">UI EXCEPTION</div>
              <h2>画面の描画に失敗しました</h2>
            </div>
          </div>
          {/* ★読み込んだデータはサーバ側（EventStore）にあるので、再試行で
              作業は失われない。それを書いておかないと、怖くて押せない。 */}
          <p className="fatal-sub">
            読み込んだデータと編集内容はバックエンドに残っています。「再試行」で
            この画面だけを描き直せます。直らない場合は、下の内容を添えて報告してください。
          </p>
          <pre>{error.message}</pre>
          <div className="fatal-foot">
            <button className="primary" onClick={() => this.setState({ error: null })}>
              <Icon name="reset" size={13} />
              再試行
            </button>
          </div>
        </div>
      </div>
    );
  }
}
