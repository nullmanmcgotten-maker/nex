"""Persistent review list of rejected Telegram calls (gate rejections).

A rejected call never reaches the engine or shadow book, but it must still be
visible with its reason so the operator can tell whether the gate is too
strict. Rows are appended to JSONL; malformed/partial lines are ignored.
"""

from __future__ import annotations

import json
import os
from typing import Dict, List, Optional


class RejectLog:
    def __init__(self, path: Optional[str] = None):
        self.path = path
        self.rows: List[Dict] = []
        if path and os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            row = json.loads(line)
                        except ValueError:
                            continue
                        if isinstance(row, dict):
                            self.rows.append(row)
            except OSError:
                pass

    def add(self, row: Dict) -> Dict:
        self.rows.append(row)
        if self.path:
            parent = os.path.dirname(self.path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(self.path, "a", encoding="utf-8") as f:
                f.write(json.dumps(row, separators=(",", ":"), ensure_ascii=False) + "\n")
        return row

    def list(self, limit: int = 100) -> List[Dict]:
        return list(reversed(self.rows[-max(1, int(limit)) :]))
