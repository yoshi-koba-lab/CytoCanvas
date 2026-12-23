/** メニューバー。項目の中身は画面が受け持つ（frontend/src/store/commands.ts の名前）。 */
export function menuTemplate({ send, logs, licenses, packed }) {
  /** id が "doc:" の項目は、何か開いているときだけ選べる。 */
  const item = (label, command, accelerator, id) => ({ label, accelerator, id, click: () => send(command) });
  const doc = (label, command, accelerator) => ({ ...item(label, command, accelerator, `doc:${command}`), enabled: false });
  const line = { type: "separator" };
  return [
    {
      label: "CytoCanvas",
      submenu: [
        { role: "about", label: "CytoCanvas について" },
        line,
        { role: "hide", label: "CytoCanvas を隠す" },
        { role: "hideOthers", label: "ほかを隠す" },
        { role: "unhide", label: "すべてを表示" },
        line,
        { role: "quit", label: "CytoCanvas を終了" },
      ],
    },
    {
      label: "ファイル",
      submenu: [
        doc("新規", "new", "Cmd+N"),
        item("開く…", "open", "Cmd+O"),
        {
          label: "最近使った項目を開く",
          role: "recentDocuments",
          submenu: [{ label: "メニューを消去", role: "clearRecentDocuments" }],
        },
        line,
        doc("保存", "save", "Cmd+S"),
        doc("別名で保存…", "save-as", "Shift+Cmd+S"),
        line,
        doc("イベントを CSV で書き出す…", "export-csv"),
        doc("イベントを FCS で書き出す…", "export-fcs"),
        line,
        { role: "close", label: "閉じる", accelerator: "Cmd+W" },
      ],
    },
    {
      label: "編集",
      submenu: [
        item("取り消す", "undo", "Cmd+Z"),
        item("やり直す", "redo", "Shift+Cmd+Z"),
        line,
        { role: "cut", label: "カット" },
        { role: "copy", label: "コピー" },
        { role: "paste", label: "ペースト" },
        { role: "selectAll", label: "すべてを選択" },
      ],
    },
    {
      label: "表示",
      submenu: [
        doc("ワークシート", "view-layout", "Cmd+1"),
        doc("単一プロット", "view-single", "Cmd+2"),
        doc("補正", "view-comp", "Cmd+3"),
        doc("統計", "view-stats", "Cmd+4"),
        doc("画像", "view-images", "Cmd+5"),
        line,
        { role: "togglefullscreen", label: "フルスクリーンにする" },
        { role: "reload", label: "画面を読み直す" },
        ...(packed ? [] : [{ role: "toggleDevTools", label: "開発者ツール" }]),
      ],
    },
    {
      label: "ウインドウ",
      role: "window",
      submenu: [
        { role: "minimize", label: "しまう" },
        { role: "zoom", label: "拡大／縮小" },
        line,
        { role: "front", label: "手前に移動" },
      ],
    },
    {
      label: "ヘルプ",
      role: "help",
      submenu: [
        { label: "動作の記録を開く", click: logs },
        ...(packed ? [{ label: "使っているソフトウェアのライセンス", click: licenses }] : []),
      ],
    },
  ];
}
