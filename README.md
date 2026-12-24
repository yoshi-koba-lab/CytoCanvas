# CytoCanvas

フローサイトメトリーの測定ファイル（FCS）を開いて、補正・ゲーティング・統計・作図まで行う Mac アプリ。
計算はすべて手元の Mac の中で行い、データを外に送りません。元のファイルは書き換えません。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## できること

- **読み込み** — FCS 2.0 / 3.0 / 3.1、BD FACSuite の `.Experiment`（ゲートと補正も）、
  BD FACSDiscover S8 / A8 の細胞画像
- **補正** — 単染色から計算。図の上で引いて直すこともできる
- **ゲート** — 四角・多角形・楕円・四分割・区間と、その組み合わせ。自動で囲む、
  陰性コントロールから決める、サンプルごとに位置を合わせる
- **図** — 密度・ドット・輪郭線・ヒストグラム・ヒートマップ・プレート。密度は4通りに描ける
  （スタンダード・等高線・模型・粒）。ワークシートに並べ、ほかのサンプルや集団を重ねられる
- **解析** — UMAP、FlowSOM、細胞周期、分裂回数（CFSE）
- **統計** — 件数・割合・中央値・rCV など。グループごとの平均 ± SD と、そのグラフ
- **書き出し** — 図は PDF / PNG / SVG、イベントは CSV / FCS、統計は CSV
- **保存** — FCS も一緒に入れた1つのファイル（`.facsws`）にできる。作業中は自動で保存

## 入れる

macOS 14 以降。

1. [Releases](https://github.com/yoshi-koba-lab/CytoCanvas/releases/latest) から DMG を取って開き、
   CytoCanvas を「アプリケーション」に入れる。Apple シリコンの Mac は `arm64`、Intel の Mac は `x64`。
2. 初めて開くときは、macOS が止めます（Apple への登録をしていないため）。一度開こうとしたあと、
   **システム設定 → プライバシーとセキュリティ** の下の方に出る **このまま開く** を押してください。

### ソースから動かす

Python 3.12 以降と Node.js 22.12 以降が要ります。ブラウザで開き、Ctrl-C で止まります。

```bash
git clone https://github.com/yoshi-koba-lab/CytoCanvas.git
cd CytoCanvas
./start.sh
```

## 開発

```bash
./start.sh --dev                     # 画面を直しながら動かす
desktop/build.sh --test              # アプリを組み立てて、動かして確かめる

python3 -m venv .venv && .venv/bin/pip install -r backend/requirements-dev.txt
.venv/bin/python -m pytest          # 処理部分のテスト
cd frontend && npm ci && npm test    # 画面のテスト
```

変更点は [CHANGELOG.md](CHANGELOG.md) にあります。

## ライセンス

[MIT](LICENSE)
