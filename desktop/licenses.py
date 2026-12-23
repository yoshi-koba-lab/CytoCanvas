"""アプリに入れたソフトウェアのライセンスを licenses/ に集める（build.sh が使う）。

    python licenses.py <作業フォルダ>    … backend/ frontend/ desktop/ server/ の親
"""

from __future__ import annotations

import json
import re
import shutil
import sys
import sysconfig
from importlib.metadata import distribution
from pathlib import Path

ROOT = Path(sys.argv[1])
OUT = ROOT / "licenses"
IS_LICENSE = re.compile(r"(^|/)(LICEN[CS]E|COPYING|NOTICE)[^/]*$", re.I)
# Python が使う部品（lib<名前>.dylib）と、native-licenses/ の文。
NATIVE = {"crypto": "OpenSSL", "ssl": "OpenSSL", "ffi": "libffi", "bz2": "bzip2", "lzma": "xz", "z": "zlib",
          "expat": "expat"}


def python_packages() -> dict[str, list[Path]]:
    """requirements.txt の部品と、それが使う部品。"""
    todo = [re.split(r"[=<>~!\s\[;]", line)[0]
            for line in (ROOT / "backend/requirements.txt").read_text(encoding="utf-8").splitlines()
            if line and line[0] not in "#-"]
    found: dict[str, list[Path]] = {}
    while todo:
        d = distribution(todo.pop())
        name = d.metadata["Name"]
        if name in found:
            continue
        found[name] = [Path(str(d.locate_file(f))) for f in d.files or [] if IS_LICENSE.search(str(f))]
        todo += [re.split(r"[=<>~!\s\[;(]", r)[0] for r in d.requires or [] if "extra ==" not in r
                 and "python_version" not in r and "sys_platform" not in r]
    return found


def web_packages() -> dict[str, list[Path]]:
    """画面に組み込まれるもの（package.json の dependencies と、react-dom が使う scheduler）。"""
    modules = ROOT / "frontend/node_modules"
    names = [*json.loads((ROOT / "frontend/package.json").read_text(encoding="utf-8"))["dependencies"], "scheduler"]
    return {n: [p for p in (modules / n).iterdir() if IS_LICENSE.search(p.name)] for n in names}


def python_itself() -> dict[str, list[Path]]:
    places = [Path(sysconfig.get_path("stdlib")) / "LICENSE.txt", Path(sys.base_prefix) / "LICENSE",
              Path(sys.base_prefix) / "LICENSE.txt"]
    return {"Python": [p for p in places if p.is_file()][:1]}


def native_parts() -> dict[str, list[Path]]:
    """Python と一緒に入った部品。知らないものが混ざったら止める（GPL の部品は一緒に配れない）。

    パッケージのフォルダへのリンクになっているものは、そのパッケージの文に含まれている。
    """
    names = {p.name.removeprefix("lib").split(".")[0]
             for p in (ROOT / "server/cytocanvas-server/_internal").glob("*.dylib") if not p.is_symlink()}
    unknown = sorted(names - NATIVE.keys() - {"python3"})
    if unknown:
        raise SystemExit("ライセンスを確かめていない部品が入っている（配ってよければ native-licenses/ に"
                         f"文を置き、licenses.py の NATIVE に足す）: {', '.join(unknown)}")
    folder = ROOT / "desktop/native-licenses"
    return {name: [folder / f"{name}.txt"] for name in dict.fromkeys(NATIVE.values())}


def main() -> None:
    electron = ROOT / "desktop/node_modules/electron/dist"
    groups = {**python_itself(), **python_packages(), **native_parts(), **web_packages(),
              "Electron": [electron / "LICENSE", electron / "LICENSES.chromium.html"]}
    missing = [name for name, files in groups.items() if not files]
    if missing:
        raise SystemExit(f"ライセンスの文が見つからない: {', '.join(missing)}")
    for name, files in groups.items():
        for i, f in enumerate(files):
            to = OUT / name / (f.name if len({p.name for p in files}) == len(files) else f"{i + 1}-{f.name}")
            to.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, to)
    print(f"ライセンス: {len(groups)} 件")


if __name__ == "__main__":
    main()
