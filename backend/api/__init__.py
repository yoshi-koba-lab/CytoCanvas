"""CytoCanvasツールの HTTP 層（FastAPI）。

`backend/core/` の各モジュールを結線するだけの薄い層に保つ。
数値計算・アルゴリズムは一切ここに書かない（core 側の担当）。

起動:  start.sh  →  http://127.0.0.1:8777/
"""

__all__ = ["main"]
