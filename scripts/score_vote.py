#!/usr/bin/env python3
"""Handle Step 2 score proposals (`/score`) and approvals (`/approve-score`) in PR discussion threads."""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic
import process_turn

PROPOSE_CMD_RE = re.compile(r"^\s*/score\b(.*)$", re.IGNORECASE | re.MULTILINE)
APPROVE_CMD_RE = re.compile(r"^\s*/approve-score\s+#?(\d+)\b", re.IGNORECASE | re.MULTILINE)
SCORE_PAIR_RE = re.compile(r"@([A-Za-z0-9-]+)\s*[:=]?\s*(-?\d+)")


def parse_score_proposal_command(body: str) -> tuple[dict[str, int], str] | None:
    match = PROPOSE_CMD_RE.search(body or "")
    if not match:
        return None
    rest = match.group(1).strip()
    if "|" in rest:
        scores_part, justification = rest.split("|", 1)
    else:
        scores_part, justification = rest, ""
    scores: dict[str, int] = {}
    for handle, val in SCORE_PAIR_RE.findall(scores_part):
        scores[handle] = int(val)
    return scores, justification.strip()


def parse_approve_score_command(body: str) -> int | None:
    match = APPROVE_CMD_RE.search(body or "")
    if not match:
        return None
    return int(match.group(1))


def format_proposal_update_comment(state: dict, proposal: dict) -> str:
    players = nomic.active_players(state)
    score_lines = []
    for p in players:
        gh = p["github"]
        old_pts = int(p["points"])
        new_pts = int(proposal["scores"][gh])
        diff = new_pts - old_pts
        diff_str = f" ({'+' if diff > 0 else ''}{diff})" if diff != 0 else ""
        score_lines.append(f"- **{p['name']}** (`@{gh}`): {old_pts} → **{new_pts}**{diff_str}")

    approvals = ", ".join(f"`@{u}`" for u in proposal["approvals"])
    remaining = [
        f"`@{p['github']}`"
        for p in players
        if p["github"].lower() not in {a.lower() for a in proposal["approvals"]}
    ]

    lines = [
        "<!-- nomic-bot -->",
        f"### 🧮 Score Proposal #{proposal['id']} (by `@{proposal['author']}`)",
        "",
        *score_lines,
    ]
    if proposal.get("justification"):
        lines.append("")
        lines.append(f"**Justification:** {proposal['justification']}")
    lines.append("")
    lines.append(f"- **Approved ({len(proposal['approvals'])}/{len(players)}):** {approvals}")
    if remaining:
        lines.append(f"- **Waiting on:** {', '.join(remaining)}")
        lines.append("")
        lines.append(f"*Reply `/approve-score {proposal['id']}` (or use the web UI) to approve this score update.*")
    return "\n".join(lines)


def format_finalized_turn_comment(state: dict, entry: dict) -> str:
    deltas = ", ".join(
        f"`@{u}` ({'+' if d > 0 else ''}{d})" for u, d in entry.get("point_deltas", {}).items()
    ) or "none"

    lines = [
        "<!-- nomic-bot -->",
        f"## ✅ Turn {entry['turn']} Finalized (Score Proposal #{entry['score_proposal_id']} Unanimous!)",
        "",
        f"- **Proposal:** #{entry['proposal_number']} ({entry['outcome']})",
        f"- **Die Roll:** 🎲 **{'+'.join(str(r) for r in entry['dice_rolls'])}**",
        f"- **Score Proposal By:** `@{entry['score_proposal_author']}`",
        f"- **Point Changes:** {deltas}",
    ]
    if entry.get("score_justification"):
        lines.append(f"- **Justification:** {entry['score_justification']}")

    lines.append("")
    lines.append("### Updated Standings")
    lines.append("")
    for p in nomic.active_players(state):
        lines.append(f"- **{p['name']}** (`@{p['github']}`): **{p['points']}** pts")

    lines.append("")
    if state.get("status") == "finished":
        lines.append(f"🏆 **GAME OVER! {state['winner']} wins the game!**")
    else:
        nxt = nomic.current_player(state)
        lines.append(
            f"👉 **Next Turn (Round {state['round']}, Turn {state['turn_number']}):** "
            f"@{nxt['github']} — Proposal #{state['next_proposal_number']}"
        )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Process /score or /approve-score commands.")
    parser.add_argument("--issue-number", type=int, required=True)
    parser.add_argument("--comment-author", required=True)
    parser.add_argument("--comment-body", required=True)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--push", action="store_true")
    parser.add_argument("--post-comment", action="store_true")
    args = parser.parse_args()

    prop_cmd = parse_score_proposal_command(args.comment_body)
    approve_id = parse_approve_score_command(args.comment_body)
    if prop_cmd is None and approve_id is None:
        print("No /score or /approve-score command found.")
        return 0

    state = nomic.load_state()
    api = nomic.GitHubAPI(args.repo) if args.post_comment and args.repo else None

    # Ensure comment is on the active pending turn's PR thread (if set)
    pending = state.get("pending_turn")
    if pending and pending.get("pr_number") and int(pending["pr_number"]) != int(args.issue_number):
        msg = (
            f"Score commands for Turn {pending['turn']} must be posted on PR #{pending['pr_number']}."
        )
        print(msg)
        return 0

    try:
        if prop_cmd is not None:
            scores, justification = prop_cmd
            proposal, finalized = nomic.propose_scores(
                state,
                author_github=args.comment_author,
                new_scores=scores,
                justification=justification,
            )
            action_desc = f"score proposal #{proposal['id']} by @{args.comment_author}"
        else:
            assert approve_id is not None
            proposal, finalized = nomic.approve_score_proposal(
                state,
                voter_github=args.comment_author,
                proposal_id=approve_id,
            )
            action_desc = f"@{args.comment_author} approved score proposal #{proposal['id']}"
    except ValueError as exc:
        msg = f"❌ **Score vote error:** {exc}"
        print(msg)
        if api:
            api.post_comment(args.issue_number, msg)
        return 1

    nomic.save_state(state)
    rules = nomic.load_rules()
    nomic.write_outputs(state, rules)

    if finalized is not None:
        comment = format_finalized_turn_comment(state, finalized)
        commit_msg = (
            f"Turn {finalized['turn']}: Finalized scores via Score Proposal #{finalized['score_proposal_id']}"
        )
    else:
        comment = format_proposal_update_comment(state, proposal)
        commit_msg = f"Turn {state['pending_turn']['turn']}: {action_desc}"

    print(comment)
    if args.push:
        process_turn.git_commit_and_push(commit_msg)
    if api:
        api.post_comment(args.issue_number, comment)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
