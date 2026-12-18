#!/usr/bin/env python3
"""One-time automated game start: fairly randomize turn order via Python in GitHub Actions (Rule 201)."""

from __future__ import annotations

import argparse
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic
import process_turn


def randomize_turn_order(players: list[dict]) -> list[dict]:
    """Fair Fisher-Yates shuffle backed by OS cryptographic randomness (secrets.SystemRandom)."""
    shuffled = list(players)
    secrets.SystemRandom().shuffle(shuffled)
    return shuffled


def start_game_if_needed(state: dict) -> bool:
    """Randomize turn order and activate the game strictly once (while status == 'setup').

    Returns True if randomization was performed, False if already initialized/active.
    """
    if state.get("turn_order_randomized") or state.get("status") != "setup":
        return False

    players = state.get("players", [])
    if len(players) < 2:
        raise ValueError("At least 2 players must be configured in game/state.json before starting.")

    state["players"] = randomize_turn_order(players)
    for p in state["players"]:
        p["points"] = 0
        p["active"] = True
    state["turn_order_randomized"] = True
    state["status"] = "active"
    state["winner"] = None
    state["round"] = 1
    state["turn_number"] = 1
    state["current_turn_index"] = 0
    state["pending_turn"] = None
    return True


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run the one-time fair Python turn-order randomization and activate the game."
    )
    parser.add_argument(
        "--push",
        action="store_true",
        help="Commit and push the randomized state, README.md, and docs/bundle.json to main.",
    )
    args = parser.parse_args()

    state = nomic.load_state()
    changed = start_game_if_needed(state)
    if not changed:
        print(
            f"Game already initialized (status={state.get('status')!r}, "
            f"turn_order_randomized={state.get('turn_order_randomized')!r}). Skipping."
        )
        return 0

    nomic.save_state(state)
    rules = nomic.load_rules()
    nomic.write_outputs(state, rules)

    order = " -> ".join(f"{p['name']} (@{p['github']})" for p in state["players"])
    print(f"🎲 Fairly randomized turn order via secrets.SystemRandom: {order}")
    print(f"👉 First turn: {state['players'][0]['name']} (@{state['players'][0]['github']})")

    if args.push:
        process_turn.git_commit_and_push(
            "Start game: randomize initial turn order via GitHub Actions (Rule 201)"
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
