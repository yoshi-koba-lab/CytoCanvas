# CytoCanvas

フローサイトメトリーの FCS を、ローカルだけで読んで・補正して・ゲートを引いて・
統計を出すツール。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## できること

- **読み込み** — FCS 3.1（自前パーサ）、BD の `.Experiment`（FACSuite）はゲートごと取り込む
- **補正** — 単染色から行列を再計算し、ファイル同梱の `$SPILLOVER` とエントリ単位でマージ。
  残差を測って採否を判定する。プロット上を**ドラッグするだけ**で係数を直接合わせることもできる
- **表示変換** — リニア / Log / biexponential (logicle) / hyperlog / asinh
- **ゲート** — 長方形・多角形・楕円・四分割・区間。ブール演算も可。
  頂点は補正後の座標で持つので、表示変換を変えてもゲートは動かない
- **ワークシート** — ゲーティング戦略に沿って複数プロットを1ページに並べる
- **統計** — 母集団ごとの件数・%親・中央値・MFI・CV。CSV に書き出せる
- **書き出し** — PNG / SVG / PDF、イベントの CSV、ゲート適用後の FCS
- **保存** — FCS を埋め込めば元ファイルが無くても開ける（`.facsws`）

完全ローカルで動き（`127.0.0.1` のみ・外部通信なし）、**元の FCS は書き換えない**。

## 動かす

必要なもの: Python 3.11+ / Node.js 18+

```bash
git clone https://github.com/yoshi-koba-lab/CytoCanvas.git
cd CytoCanvas
python3 -m pip install -r backend/requirements.txt
./start.sh
```

API（`127.0.0.1:8777`）と画面（`http://localhost:5273/`）が立ち上がり、ブラウザが開く。
初回は `npm install` が走る。止めるときは **Ctrl-C**。

```bash
./start.sh --single    # 1プロセスだけで配信（http://127.0.0.1:8777/）
./start.sh --backend   # API だけ
./start.sh --stop      # 別ターミナルから止める
```

環境変数: `FACS_PORT`（既定 8777）/ `FACS_WEB_PORT`（既定 5273）/ `FACS_NO_OPEN=1`

## 開発

```bash
python3 -m pytest backend/tests      # 370 tests
cd frontend && npm test              # 473 tests
```

軸目盛りとページ書き出しの版面は `shared/*.json` に置き、フロントとバックエンドの
両方がそこを読む（画面と書き出しで見た目がずれないようにするため）。

ソース中の `ARCHITECTURE §x.y` は、実機データで裏を取りながら書いた設計書の節番号。
設計書自体は未発表の実験データが根拠になっているため公開版には含めていないが、
コメントは「なぜそうしたか」をその場に書いてあるので引用先が無くても読める。

## ライセンス

MIT
