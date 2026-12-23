"""入口（api/guard.py）: このコンピュータの、この画面からの要求だけを通す。

認証の無いサーバなので、ブラウザで開いた別のサイトから要求が届くと、ゲートも
補正も書き換えられる。応答を読ませない（CORS）だけでは足りない。書き換える
要求は、応答を読めなくても届いた時点で効く。
"""

from __future__ import annotations

import pytest

from api.guard import refuse_reason

HERE = "127.0.0.1:8777"


@pytest.mark.parametrize("host,origin,site,path,why", [
    (HERE, None, None, "/api/health", None),                       # curl・アプリ内
    (HERE, f"http://{HERE}", "same-origin", "/api/gates", None),   # この画面
    ("localhost:8777", "http://localhost:8777", None, "/api/gates", None),
    ("[::1]:8777", "http://[::1]:8777", None, "/api/gates", None),
    ("127.0.0.1", None, None, "/", None),
    (HERE, None, "cross-site", "/", None),                         # よそのリンクから開く
    (HERE, None, "none", "/api/health", None),                     # アドレス欄に直接
    (None, None, None, "/api/health", "HOST_NOT_ALLOWED"),
    ("evil.example", None, None, "/api/health", "HOST_NOT_ALLOWED"),
    ("evil.example:8777", "http://evil.example:8777", None, "/api/health", "HOST_NOT_ALLOWED"),
    ("127.0.0.1.evil.example", None, None, "/api/health", "HOST_NOT_ALLOWED"),
    (HERE, "https://evil.example", "cross-site", "/api/gates", "ORIGIN_NOT_ALLOWED"),
    (HERE, "null", None, "/api/gates", "ORIGIN_NOT_ALLOWED"),      # file:// や sandbox
    (HERE, "http://127.0.0.1:3000", None, "/api/gates", "ORIGIN_NOT_ALLOWED"),
    (HERE, "http://localhost:8777", None, "/api/gates", "ORIGIN_NOT_ALLOWED"),
    (HERE, "http://127.0.0.1:8777.evil.example", None, "/api/gates", "ORIGIN_NOT_ALLOWED"),
    (HERE, None, "cross-site", "/api/session/state", "CROSS_SITE_NOT_ALLOWED"),
])
def test_who_may_ask(host, origin, site, path, why):
    assert refuse_reason(host, origin, site, path) == why


def test_extra_origins_are_opt_in(monkeypatch):
    dev = "http://127.0.0.1:5273"
    assert refuse_reason(HERE, dev, None, "/api/gates") == "ORIGIN_NOT_ALLOWED"
    monkeypatch.setenv("FACS_ALLOWED_ORIGINS", dev)
    assert refuse_reason(HERE, dev, None, "/api/gates") is None


def test_another_site_cannot_wipe_the_session(api_client):
    gate = {"id": "keep", "name": "keep", "type": "rect", "channels": ["FSC-A", "SSC-A"],
            "vertices": [[0, 0], [1, 0], [1, 1], [0, 1]]}
    assert api_client.post("/api/gates", json={"gate": gate}).status_code == 200
    evil = {"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}
    # 「単純な」POST は事前確認なしに届く。届いても効かないこと
    r = api_client.post("/api/session/reset?close_samples=true", headers=evil)
    assert r.status_code == 403 and r.json()["error"]["code"] == "ORIGIN_NOT_ALLOWED"
    assert "access-control-allow-origin" not in r.headers
    assert [g["id"] for g in api_client.get("/api/gates").json()["gates"]] == ["keep"]
    # 別の名前で届いた要求（DNS の付け替え）
    assert api_client.get("/api/session/state",
                          headers={"Host": "evil.example:8777"}).status_code == 403
    api_client.post("/api/session/reset?close_samples=true")


# ---- 画面を2枚開いた -------------------------------------------------------
def _layout(n):
    return {"id": "L1", "name": "ワークシート1", "cols": 2, "tile_w": 300,
            "tiles": [{"id": f"t{i}", "x": "FSC-A", "y": "SSC-A", "kind": "density"}
                      for i in range(n)]}


def test_other_page_learns_that_the_contents_changed(api_client):
    a, b = {"X-Page": "a"}, {"X-Page": "b"}

    def seen(h):
        return api_client.get("/api/session/status", headers=h).json()["foreign_rev"]

    a0, b0 = seen(a), seen(b)
    r = api_client.put("/api/session/client", json={"layout": _layout(1)}, headers=a)
    assert r.json()["foreign_rev"] == a0                  # 自分の変更では増えない
    assert seen(a) == a0 and seen(b) > b0
    b1 = seen(b)
    # 同じ内容を送り直しただけ・見ている場所が変わっただけなら、読み直させない
    api_client.put("/api/session/client", json={"layout": _layout(1)}, headers=a)
    api_client.put("/api/session/client", json={"ui": {"view": {"tile": "t0"}}}, headers=a)
    assert seen(b) == b1
    api_client.put("/api/session/client", json={"layout": _layout(2)}, headers=a)
    assert seen(b) > b1
    api_client.post("/api/session/reset?close_samples=true")


def test_a_page_showing_the_previous_document_cannot_change_this_one(api_client):
    from api.autosaver import get_autosaver

    saver = get_autosaver()
    old, saver.session_id = saver.session_id, "20260101-000000-aaaaaa"
    try:
        put = {"layout": _layout(1)}
        r = api_client.put("/api/session/client", json=put,
                           headers={"X-Page": "a", "X-Session": "20250101-000000-bbbbbb"})
        assert r.status_code == 409 and r.json()["error"]["code"] == "STALE_PAGE"
        # 見るだけなら断らない。同じ書類を見ている画面と、印を付けない相手は通る
        assert api_client.get("/api/gates", headers={
            "X-Session": "20250101-000000-bbbbbb"}).status_code == 200
        for h in ({"X-Session": "20260101-000000-aaaaaa"}, {}):
            assert api_client.put("/api/session/client", json=put, headers=h).status_code == 200
    finally:
        saver.session_id = old
        api_client.post("/api/session/reset?close_samples=true")
