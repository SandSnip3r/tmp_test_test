#!/usr/bin/env python3
"""Render README.md from game/state.json and game/rules/*.md."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic


def main() -> int:
    state = nomic.load_state()
    rules = nomic.load_rules()
    nomic.write_outputs(state, rules)
    print(f"Rendered {nomic.README_PATH} and {nomic.BUNDLE_PATH} ({len(rules)} rules).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
