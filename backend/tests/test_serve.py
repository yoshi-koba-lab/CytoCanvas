"""アプリから動かすときの入口（serve.py）。実際に別のプロセスで動かす。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

import pytest

from _synth import synth_file

BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _start(state: str, port: int = 0) -> tuple[subprocess.Popen, str]:
    p = subprocess.Popen(
        [sys.executable, os.path.join(BACKEND, "serve.py"), "--port", str(port)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=BACKEND,
        env={**os.environ, "FACS_STATE_DIR": state, "FACS_TOKEN": "t0ken"})
    return p, f"http://127.0.0.1:{json.loads(p.stdout.readline())['port']}"


def _get(url: str, body: dict | None = None, token: str | None = "t0ken") -> dict:
    head = {"Content-Type": "application/json", **({"X-Token": token} if token else {})}
    data = json.dumps(body).encode() if body is not None else None
    with urllib.request.urlopen(urllib.request.Request(url, data, head), timeout=30) as r:
        return json.load(r)


@pytest.fixture
def running(tmp_path):
    made: list[subprocess.Popen] = []

    def start(port: int = 0):
        p, url = _start(str(tmp_path / "state"), port)
        made.append(p)
        return p, url

    yield start
    for p in made:
        p.kill()
        p.wait()


def test_serves_only_the_app_and_leaves_with_it(running, tmp_path):
    p, url = running()
    assert _get(url + "/api/health")["ok"]              # 用意ができる前の要求も待たされるだけ
    for token in (None, "other"):
        with pytest.raises(urllib.error.HTTPError) as e:
            _get(url + "/api/health", token=token)
        assert e.value.code == 403 and json.load(e.value)["error"]["code"] == "TOKEN_REQUIRED"

    synth_file(tmp_path / "a.fcs", 1)
    assert len(_get(url + "/api/session/open", {"paths": [str(tmp_path / "a.fcs")]})["samples"]) == 1
    p.stdin.close()                                     # アプリが居なくなった
    assert p.wait(timeout=15) == 0
    saved = list((tmp_path / "state" / "autosave").glob("*.json"))
    assert len(saved) == 1 and "a.fcs" in saved[0].read_text(encoding="utf-8")


def test_takes_another_port_when_busy(running):
    _, first = running()
    port = int(first.rsplit(":", 1)[1])
    _, second = running(port)
    assert first != second
    assert _get(first + "/api/health")["ok"] and _get(second + "/api/health")["ok"]
