#!/usr/bin/env python3
"""Process Phase 1 of a turn (closed/merged rule PR): renumber rules, roll die, open Step 2 score vote."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic

SKIP_LABELS = {"meta", "cancelled", "invalid", "non-turn"}


def format_phase1_comment(state: dict, pending: dict) -> str:
    outcome_str = "✅ **ADOPTED**" if pending["outcome"] == "adopted" else "❌ **DEFEATED**"
    rolls = pending["dice_rolls"]
    roll_display = " + ".join(str(r) for r in rolls)
    if len(rolls) > 1:
        roll_display += f" = **{pending['dice_total']}**"
    else:
        roll_display = f"**{pending['dice_total']}**"

    lines = [
        "<!-- nomic-bot -->",
        f"## 🎲 Proposal #{pending['proposal_number']} {outcome_str} — Die Rolled!",
        "",
        f"- **Proposer:** {pending['proposer_name']} (`@{pending['proposer']}`)",
        f"- **Official Die Roll:** 🎲 {roll_display}",
    ]

    for note in pending.get("renumber_notes", []):
        lines.append(f"- **Rule 108:** {note}")

    lines.append("")
    lines.append("### 🧮 Step 2: Propose & Approve New Scores")
    lines.append("")
    lines.append("Current scores before this turn:")
    for p in nomic.active_players(state):
        lines.append(f"- **{p['name']}** (`@{p['github']}`): **{p['points']}** pts")
    lines.append("")
    lines.append(
        "Any player may propose the resulting scores using the **web UI** or by commenting here:\n"
        "```text\n"
        "/score @alice 4 @bob 0 @charlie 0 | Rolled 4, added to Alice's score\n"
        "```\n"
        "Players may approve one or more score proposals with `/approve-score <id>` (your own proposal is auto-approved). "
        "The first score proposal to receive **unanimous approval** will be applied and advance the turn!"
    )
    return "\n".join(lines)


def git_commit_and_push(message: str) -> bool:
    status = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=nomic.REPO_ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    if not status:
        print("No git changes to commit.")
        return False

    subprocess.run(
        ["git", "config", "user.name", "github-actions[bot]"],
        cwd=nomic.REPO_ROOT,
        check=True,
    )
    subprocess.run(
        ["git", "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
        cwd=nomic.REPO_ROOT,
        check=True,
    )
    subprocess.run(
        ["git", "add", "game/state.json", "game/rules", "README.md", "docs/bundle.json"],
        cwd=nomic.REPO_ROOT,
        check=True,
    )
    subprocess.run(["git", "commit", "-m", message], cwd=nomic.REPO_ROOT, check=True)
    subprocess.run(["git", "push", "origin", "HEAD"], cwd=nomic.REPO_ROOT, check=True)
    return True


def run_turn_processing(
    repo: str,
    pr_number: int,
    *,
    push: bool = False,
    post_comment: bool = False,
    force_adopted: bool | None = None,
) -> int:
    api = nomic.GitHubAPI(repo)
    pr = api.get_pr(pr_number)
    state = nomic.load_state()

    if state.get("last_processed_pr") == pr_number:
        print(f"PR #{pr_number} was already processed. Skipping.")
        return 0

    if state.get("status") == "finished":
        print(f"Game is already finished (winner: {state.get('winner')}). Skipping PR #{pr_number}.")
        return 0

    labels = {lbl["name"].lower() for lbl in pr.get("labels", [])}
    if labels & SKIP_LABELS:
        print(f"PR #{pr_number} has skip label ({sorted(labels & SKIP_LABELS)}). Skipping.")
        return 0

    pr_author = (pr.get("user") or {}).get("login", "")
    active = nomic.current_player(state)
    if pr_author.lower() != active["github"].lower():
        print(
            f"PR #{pr_number} author @{pr_author} is not current player @{active['github']}. Skipping."
        )
        return 0

    merged = bool(pr.get("merged")) if force_adopted is None else force_adopted
    if not merged and "rejected" not in labels:
        print(
            f"PR #{pr_number} was closed without merging and without the 'rejected' label. "
            "Treating as a withdrawn draft (no turn advance)."
        )
        return 0

    requires_unanimity = "requires-unanimity" in labels
    reviews = api.get_pr_reviews(pr_number)
    comments = api.get_issue_comments(pr_number)
    tally = nomic.tally_votes(
        state=state,
        pr_author=pr_author,
        reviews=reviews,
        comments=comments,
        requires_unanimity=requires_unanimity,
    )

    pr_files = api.get_pr_files(pr_number) if merged else []
    pending = nomic.process_rule_vote_resolution(
        state,
        pr_number=pr_number,
        pr_title=pr.get("title", ""),
        pr_author=pr_author,
        adopted=merged,
        votes=tally.votes,
        requires_unanimity=requires_unanimity,
        pr_file_statuses=pr_files,
        rules_dir=nomic.RULES_DIR,
    )

    nomic.save_state(state)
    rules = nomic.load_rules()
    nomic.write_outputs(state, rules)

    summary = format_phase1_comment(state, pending)
    print(summary)

    if push:
        outcome_word = "adopted" if merged else "defeated"
        commit_msg = (
            f"Turn {pending['turn']}: Proposal #{pending['proposal_number']} {outcome_word} "
            f"(PR #{pr_number}, rolled {pending['dice_total']}, awaiting score vote)"
        )
        git_commit_and_push(commit_msg)

    if post_comment:
        api.post_comment(pr_number, summary)

    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Process Phase 1 of a resolved Nomic proposal PR.")
    parser.add_argument("--pr-number", type=int, required=True)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--push", action="store_true", help="Commit and push state + README to main.")
    parser.add_argument("--post-comment", action="store_true", help="Post die roll & score instructions to PR.")
    args = parser.parse_args()

    if not args.repo:
        raise SystemExit("GITHUB_REPOSITORY or --repo is required.")

    return run_turn_processing(
        repo=args.repo,
        pr_number=args.pr_number,
        push=args.push,
        post_comment=args.post_comment,
    )


if __name__ == "__main__":
    raise SystemExit(main())
