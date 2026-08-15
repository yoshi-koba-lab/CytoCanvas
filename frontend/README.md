# frontend

React + TypeScript + Vite + zustand。**チャートライブラリは入れない**（§10）。
描画は `<canvas>`（密度ラスタ）＋ `<svg>`（軸・ゲート）を直接書く。

```bash
npm install
npm run dev        # http://localhost:5273 （/api は 127.0.0.1:8777 にプロキシ）
npm run build      # tsc --noEmit + vite build
npm run typecheck
```

バックエンドを別ポートで動かしているときは `VITE_API_TARGET=http://127.0.0.1:8778 npm run dev`。
バックエンドから直接配信する場合（`frontend/dist` を静的マウント）は `npm run build` だけでよい。

## 構成

| ファイル | 役割 |
|---|---|
| `src/api/types.ts` | §5 の全リクエスト/レスポンス型。キーはサーバの snake_case のまま |
| `src/api/client.ts` | 型付き fetch ラッパ。失敗は全て `APIError` に正規化する |
| `src/store/session.ts` | 読み込み済みサンプル |
| `src/store/display.ts` | チャネルごとの display spec とプロット設定（ズーム含む） |
| `src/store/comp.ts` | 補正行列・comp_key・QC |
| `src/store/gates.ts` | ゲート木（実体はサーバ保持）とヘルパ |
| `src/store/ui.ts` | 通知（API エラーはここに出る）・右パネルのタブ |
| `src/render/axis.ts` | ★非線形軸の tick。logicle/hyperlog/asinh/log/linear を TS に移植 |
| `src/render/colormap.ts` | 密度ランク → 色（FlowJo風 / viridis / grey） |
| `src/render/canvas.ts` | グリッド → canvas、外れ値、等高線、ヒストグラム |
| `src/render/decode.ts` | base64(zlib(uint16)) の展開（`DecompressionStream`。pako は入れない） |
| `src/components/PlotView.tsx` | プロット本体（密度/散布/等高線/ヒストグラム、軸切替、ズーム） |

## 実装時に踏んではいけない罠（実測で確認済み）

- **軸レンジを [0,1] に固定しない**（罠 T10）。サーバの `x_range`/`y_range`（display space）を使う。
  Time は `T=$PnR=262144` に対しデータが 0〜1599 なので、固定すると軸の 0.6% に潰れる。
- **`range` を送るときは `range_space:"display"` を明示する**。サーバ既定は `"analysis"`。
- **ゲート頂点は analysis space**（§3.1）。表示変換を変えても座標は動かさない。
  画素で保持して変換ごとに直す実装にすると W を変えた瞬間にゲートがずれる。
- **配色・表示種別の変更でサーバ往復しない**（§8.5 R6）。グリッドは1回取れば描き直せる。
  実測: 密度 ⇄ 散布 ⇄ 等高線 ⇄ 配色変更 = `/api/plot/grid` へのリクエスト 0 件。
- **ビン数はイベント数に合わせる**。n=10⁴ を 512² で描くと占有ビンの 98% が count 1〜2 になり、
  外れ値の点がプロットを覆う。既定は 128²（§4.6 `suggest_bins`）。
- **ズーム中は端のビンに範囲外が積み上がる**（サーバの `bin2d` はクリップする仕様）。
  `n_in_range < n_events` のときはツールバーにその旨を出している。

## 後続エージェントが実装するプレースホルダ

`GateLayer.tsx` / `GateTree.tsx` / `CompEditor.tsx` / `StatsTable.tsx` / `QCPanel.tsx`。
それぞれ props 型と「実装時の必須事項」をファイル先頭のコメントに書いてある。
