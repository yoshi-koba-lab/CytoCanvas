/* 明暗を、画面を組み立てるより先に決める。あとから当てると、明るい既定色が一瞬見える。
   ★index.html の中には書かない（中に書いたスクリプトは、サーバの CSP が動かさない）。 */
(function () {
  if (window.cytocanvas) document.documentElement.classList.add("in-app");
  var t = null;
  try {
    t = localStorage.getItem("cytocanvas.theme");
  } catch (e) { /* 覚えられない設定のブラウザ。既定の暗い方で出す */ }
  document.documentElement.setAttribute("data-theme", t === "light" ? "light" : "dark");
})();
