/**
 * 予期しない例外で白画面にしないための境界。
 * 描画コード（canvas / 変換）で落ちても、原因を画面に出して再試行できるようにする。
 */
import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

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
      <div className="fatal">
        <h2>画面の描画に失敗しました</h2>
        <pre>{error.message}</pre>
        <button onClick={() => this.setState({ error: null })}>再試行</button>
      </div>
    );
  }
}
