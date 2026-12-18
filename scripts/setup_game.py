#!/usr/bin/env python3
"""Configure the Nomic player roster ready for one-time GitHub Actions turn-order randomization.

Example:
    python3 scripts/setup_game.py --name "Vidya Nomic" \\
        --players "Alice:alice-gh" "Bob:bob-gh" "Charlie:charlie-gh"

Then commit and push to GitHub (`main`): `.github/workflows/start-game.yml` will
automatically run Python's `secrets.SystemRandom().shuffle` ONCE, set `status`
to `active`, and commit the verifiable randomized turn order!
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic
import start_game


def parse_player(spec: str) -> dict:
    if ":" in spec:
        name, github = spec.split(":", 1)
    else:
        name = github = spec
    name = name.strip()
    github = github.strip().lstrip("@")
    if not name or not github:
        raise argparse.ArgumentTypeError(
            f"Invalid player spec: {spec!r}. Use 'Display Name:github_handle'."
        )
    return {"name": name, "github": github, "points": 0, "active": True}


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Configure players (turn order will be fairly randomized once by GitHub Actions on push)."
    )
    parser.add_argument("--name", default=None, help="Game display name")
    parser.add_argument(
        "--players",
        nargs="+",
        required=True,
        type=parse_player,
        help="Players as 'Display Name:github_handle' (or just 'github_handle').",
    )
    parser.add_argument(
        "--shuffle-locally",
        action="store_true",
        help="Shuffle and activate immediately on this machine instead of letting GitHub Actions do it on push.",
    )
    args = parser.parse_args()

    state = nomic.load_state()
    if args.name:
        state["game_name"] = args.name
    state["players"] = list(args.players)
    state["status"] = "setup"
    state["turn_order_randomized"] = False
    state["winner"] = None
    state["round"] = 1
    state["turn_number"] = 1
    state["current_turn_index"] = 0
    state["next_proposal_number"] = 301
    state["last_processed_pr"] = None
    state["pending_turn"] = None
    state["history"] = []

    if args.shuffle_locally:
        start_game.start_game_if_needed(state)

    nomic.save_state(state)
    rules = nomic.load_rules()
    nomic.write_outputs(state, rules)

    order = ", ".join(f"{p['name']} (@{p['github']})" for p in state["players"])
    if args.shuffle_locally:
        print(f"Game '{state['game_name']}' shuffled locally and ACTIVE: {order}")
    else:
        print(f"Configured {len(state['players'])} players for '{state['game_name']}': {order}")
        print(
            "Status is 'setup' (turn_order_randomized=false). "
            "Push to main and GitHub Actions (.github/workflows/start-game.yml) will "
            "automatically run the fair Python randomization ONCE and activate the game!"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
