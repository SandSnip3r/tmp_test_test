#!/usr/bin/env python3
"""Tally votes on a Nomic proposal PR and optionally auto-resolve when all players have voted."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic
import process_turn
import validate_pr

VOTE_TALLY_MARKER = "<!-- nomic-vote-tally -->"
SKIP_LABELS = {"meta", "cancelled", "invalid", "non-turn"}


def format_tally_comment(
    state: dict,
    tally: nomic.VoteTally,
    blocked_reason: str | None = None,
) -> str:
    prop_num = state.get("next_proposal_number", 301)
    mode_label = (
        "Unanimous" if tally.voting_mode == "unanimous" else "Simple Majority"
    )
    status_badge = {
        "passed": "✅ **PASSED**",
        "failed": "❌ **FAILED**",
        "pending": "⏳ **VOTING OPEN**",
    }[tally.outcome]

    lines = [
        f"### 🗳️ Vote Tally — Proposal #{prop_num}",
        "",
        f"- **Status:** {status_badge}",
        f"- **Threshold:** {mode_label}",
        f"- **Count:** {tally.ayes} Aye / {tally.nays} Nay / {tally.pending} Pending",
        "",
        "| Player | Vote |",
        "| :--- | :---: |",
    ]

    for handle, vote in tally.display_votes.items():
        badge = {"aye": "👍 Aye", "nay": "👎 Nay", "pending": "⏳ Pending"}[vote]
        lines.append(f"| `@{handle}` | {badge} |")

    if blocked_reason:
        lines.append("")
        lines.append(f"⚠️ **Auto-merge blocked:** {blocked_reason}")

    lines.append("")
    lines.append(
        "*All active players must vote (Rule 103). "
        "Vote via PR Review (**Approve** / **Request Changes**) or comment `/vote aye` / `/vote nay`.*"
    )
    return "\n".join(lines)


def validate_pr_before_merge(state: dict, pr_number: int, pr_author: str) -> nomic.ValidationResult:
    head_ref = f"pr-{pr_number}"
    subprocess.run(
        ["git", "fetch", "origin", f"pull/{pr_number}/head:{head_ref}"],
        cwd=nomic.REPO_ROOT,
        check=True,
    )
    base_rules, base_errs = validate_pr.load_rules_from_ref("HEAD")
    head_rules, head_errs = validate_pr.load_rules_from_ref(head_ref)
    changed = validate_pr.changed_files_between("HEAD", head_ref)
    return nomic.validate_proposal(
        state=state,
        pr_author=pr_author,
        base_rules=base_rules,
        head_rules=head_rules,
        changed_files=changed,
        parse_errors=base_errs + head_errs,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Tally votes on a Nomic proposal PR.")
    parser.add_argument("--pr-number", type=int, required=True)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--auto-resolve", action="store_true")
    args = parser.parse_args()

    if not args.repo:
        raise SystemExit("GITHUB_REPOSITORY or --repo is required.")

    api = nomic.GitHubAPI(args.repo)
    pr = api.get_pr(args.pr_number)
    if pr.get("state") != "open":
        print(f"PR #{args.pr_number} is not open (state={pr.get('state')}). Skipping.")
        return 0

    labels = {lbl["name"].lower() for lbl in pr.get("labels", [])}
    if labels & SKIP_LABELS:
        print(f"PR #{args.pr_number} has skip label. Skipping.")
        return 0

    state = nomic.load_state()
    if state.get("status") == "finished":
        print("Game is finished. Skipping vote tally.")
        return 0

    pr_author = (pr.get("user") or {}).get("login", "")
    active = nomic.current_player(state)
    if pr_author.lower() != active["github"].lower():
        print(
            f"PR #{args.pr_number} author @{pr_author} is not current player @{active['github']}. Skipping."
        )
        return 0

    requires_unanimity = "requires-unanimity" in labels
    reviews = api.get_pr_reviews(args.pr_number)
    comments = api.get_issue_comments(args.pr_number)
    tally = nomic.tally_votes(
        state=state,
        pr_author=pr_author,
        reviews=reviews,
        comments=comments,
        requires_unanimity=requires_unanimity,
    )

    should_resolve = (
        args.auto_resolve
        and bool(state.get("config", {}).get("auto_resolve_pr", True))
        and tally.all_voted
        and not pr.get("draft", False)
    )

    blocked_reason: str | None = None
    if should_resolve and tally.outcome == "passed":
        validation = validate_pr_before_merge(state, args.pr_number, pr_author)
        if not validation.valid:
            blocked_reason = "; ".join(validation.errors)
            should_resolve = False
        elif validation.requires_unanimity and not requires_unanimity:
            # Re-tally with unanimity enforced
            tally = nomic.tally_votes(
                state=state,
                pr_author=pr_author,
                reviews=reviews,
                comments=comments,
                requires_unanimity=True,
            )

    comment = format_tally_comment(state, tally, blocked_reason=blocked_reason)
    print(comment)
    api.upsert_sticky_comment(args.pr_number, VOTE_TALLY_MARKER, comment)

    if not should_resolve:
        return 0

    prop_num = state.get("next_proposal_number", 301)
    if tally.outcome == "passed":
        print(f"Auto-merging PR #{args.pr_number} (Proposal #{prop_num})...")
        api.merge_pr(args.pr_number, commit_title=f"Adopt Proposal #{prop_num}: {pr.get('title', '')} (#{args.pr_number})")
        subprocess.run(["git", "pull", "--ff-only", "origin", "main"], cwd=nomic.REPO_ROOT, check=True)
        return process_turn.run_turn_processing(
            repo=args.repo,
            pr_number=args.pr_number,
            push=True,
            post_comment=True,
            force_adopted=True,
        )
    elif tally.outcome == "failed":
        print(f"Auto-closing rejected PR #{args.pr_number} (Proposal #{prop_num})...")
        api.add_labels(args.pr_number, ["rejected"])
        api.close_pr(args.pr_number)
        return process_turn.run_turn_processing(
            repo=args.repo,
            pr_number=args.pr_number,
            push=True,
            post_comment=True,
            force_adopted=False,
        )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
