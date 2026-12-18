#!/usr/bin/env python3
"""Validate a Nomic proposal Pull Request against the current ruleset."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nomic

VALIDATION_MARKER = "<!-- nomic-validation -->"
SKIP_LABELS = {"meta", "cancelled", "invalid", "non-turn"}


def git_output(*args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=nomic.REPO_ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout


def load_rules_from_ref(ref: str) -> tuple[dict[str, nomic.Rule], list[str]]:
    rules: dict[str, nomic.Rule] = {}
    parse_errors: list[str] = []
    tree_out = git_output("ls-tree", "-r", "--name-only", ref, "game/rules").strip()
    if not tree_out:
        return rules, parse_errors
    for rel_path in tree_out.splitlines():
        if not rel_path.endswith(".md"):
            continue
        fname = Path(rel_path).name
        content = git_output("show", f"{ref}:{rel_path}")
        try:
            rules[fname] = nomic.parse_rule_text(content, filename=fname)
        except ValueError as exc:
            parse_errors.append(str(exc))
    return rules, parse_errors


def changed_files_between(base_ref: str, head_ref: str) -> list[str]:
    out = git_output("diff", "--name-only", f"{base_ref}...{head_ref}").strip()
    return [line for line in out.splitlines() if line]


def format_validation_comment(
    state: dict,
    pr_author: str,
    result: nomic.ValidationResult,
) -> str:
    prop_num = state.get("next_proposal_number", 301)
    mode = nomic.get_voting_mode(state, requires_unanimity=result.requires_unanimity)
    mode_str = "**Unanimous**" if mode == "unanimous" else "**Simple Majority**"

    lines: list[str] = []
    if result.valid:
        lines.append(f"### ✅ Proposal #{prop_num} Validation Passed")
    else:
        lines.append(f"### ❌ Proposal #{prop_num} Validation Failed")
    lines.append("")
    lines.append(f"- **Proposer:** `@{pr_author}`")
    lines.append(f"- **Voting Threshold:** {mode_str}")

    if result.changes:
        lines.append("- **Detected Rule-Changes:**")
        for ch in result.changes:
            if ch.kind == "enact" and ch.new_rule:
                lines.append(f"  - Enact **Rule {ch.new_rule.number}** (`{ch.new_rule.mutability}`)")
            elif ch.kind == "repeal" and ch.old_rule:
                lines.append(f"  - Repeal **Rule {ch.old_rule.number}** (`{ch.old_rule.mutability}`)")
            elif ch.old_rule and ch.new_rule:
                lines.append(
                    f"  - `{ch.kind}` **Rule {ch.old_rule.number}** "
                    f"(`{ch.old_rule.mutability}` → `{ch.new_rule.mutability}`)"
                )

    if result.errors:
        lines.append("")
        lines.append("#### 🚫 Rule Violations")
        for err in result.errors:
            lines.append(f"- {err}")

    if result.warnings:
        lines.append("")
        lines.append("#### ⚠️ Notes for Voters")
        for warn in result.warnings:
            lines.append(f"- {warn}")

    lines.append("")
    lines.append(
        "*Step 1 — Vote via PR Review (**Approve** = Aye, **Request Changes** = Nay) "
        "or comment `/vote aye` / `/vote nay`. Once all players vote, CI will roll the die "
        "and open Step 2 (unanimous score proposal).* "
    )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate a Nomic proposal PR.")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-author", required=True)
    parser.add_argument("--base-ref", default="HEAD")
    parser.add_argument("--head-ref", required=True)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--post-comment", action="store_true")
    args = parser.parse_args()

    api = nomic.GitHubAPI(args.repo) if args.post_comment and args.repo and args.pr_number else None
    if api and args.pr_number:
        pr_data = api.get_pr(args.pr_number)
        labels = {lbl["name"].lower() for lbl in pr_data.get("labels", [])}
        if labels & SKIP_LABELS:
            print(f"Skipping validation for PR #{args.pr_number} (labels: {sorted(labels)}).")
            return 0

    state = nomic.load_state()
    base_rules, base_errs = load_rules_from_ref(args.base_ref)
    head_rules, head_errs = load_rules_from_ref(args.head_ref)
    changed = changed_files_between(args.base_ref, args.head_ref)

    result = nomic.validate_proposal(
        state=state,
        pr_author=args.pr_author,
        base_rules=base_rules,
        head_rules=head_rules,
        changed_files=changed,
        parse_errors=base_errs + head_errs,
    )

    comment = format_validation_comment(state, args.pr_author, result)
    print(comment)

    if api and args.pr_number:
        api.upsert_sticky_comment(args.pr_number, VALIDATION_MARKER, comment)
        active = nomic.current_player(state)
        if args.pr_author.lower() == active["github"].lower():
            api.add_labels(args.pr_number, ["proposal"])
        if result.requires_unanimity:
            api.add_labels(args.pr_number, ["requires-unanimity"])
        else:
            api.remove_label(args.pr_number, "requires-unanimity")

    return 0 if result.valid else 1


if __name__ == "__main__":
    raise SystemExit(main())
