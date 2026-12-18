"""Core engine for GitHub-hosted Nomic (two-step Rule Vote + Score Proposal flow)."""

from __future__ import annotations

import json
import os
import re
import secrets
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
STATE_PATH = REPO_ROOT / "game" / "state.json"
RULES_DIR = REPO_ROOT / "game" / "rules"
README_PATH = REPO_ROOT / "README.md"
BUNDLE_PATH = REPO_ROOT / "docs" / "bundle.json"

FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)
VOTE_CMD_RE = re.compile(
    r"^\s*/vote\s+(aye|yes|for|approve|nay|no|against|reject)\b",
    re.IGNORECASE | re.MULTILINE,
)


@dataclass
class Rule:
    number: int
    mutability: str  # "immutable" or "mutable"
    body: str
    filename: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not self.filename:
            self.filename = f"{self.number}.md"

    def to_markdown(self) -> str:
        lines = ["---", f"number: {self.number}", f"mutability: {self.mutability}"]
        for key, value in self.metadata.items():
            if key in ("number", "mutability"):
                continue
            lines.append(f"{key}: {value}")
        lines.append("---")
        lines.append("")
        lines.append(self.body.strip())
        lines.append("")
        return "\n".join(lines)


@dataclass
class RuleChange:
    kind: str  # "enact", "repeal", "amend", "transmute", "amend_and_transmute"
    filename: str
    old_rule: Rule | None = None
    new_rule: Rule | None = None


@dataclass
class ValidationResult:
    valid: bool
    errors: list[str]
    warnings: list[str]
    changes: list[RuleChange]
    requires_unanimity: bool
    non_rule_files: list[str]


@dataclass
class VoteTally:
    votes: dict[str, str]  # github_lower -> "aye" | "nay" | "pending"
    display_votes: dict[str, str]  # original github handle -> "aye" | "nay" | "pending"
    ayes: int
    nays: int
    pending: int
    all_voted: bool
    voting_mode: str  # "unanimous" | "simple_majority"
    required_ayes: int
    outcome: str  # "passed" | "failed" | "pending"


def parse_rule_text(text: str, filename: str = "") -> Rule:
    match = FRONTMATTER_RE.match(text)
    if not match:
        raise ValueError(
            f"{filename or 'rule file'} is missing YAML frontmatter "
            "(expected '---\\nnumber: <int>\\nmutability: mutable|immutable\\n---')."
        )
    fm_block, body = match.group(1), match.group(2).strip()
    meta: dict[str, Any] = {}
    for raw_line in fm_block.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if ":" not in line:
            raise ValueError(f"Invalid frontmatter line in {filename}: {raw_line!r}")
        key, val = line.split(":", 1)
        key = key.strip()
        val = val.strip()
        if re.fullmatch(r"-?\d+", val):
            meta[key] = int(val)
        else:
            meta[key] = val

    if "number" not in meta or not isinstance(meta["number"], int):
        raise ValueError(f"{filename} frontmatter must include an integer 'number'.")
    mut = str(meta.get("mutability", "")).lower()
    if mut not in ("mutable", "immutable"):
        raise ValueError(
            f"{filename} frontmatter 'mutability' must be 'mutable' or 'immutable', got {mut!r}."
        )
    extra = {k: v for k, v in meta.items() if k not in ("number", "mutability")}
    return Rule(
        number=meta["number"],
        mutability=mut,
        body=body,
        filename=filename or f"{meta['number']}.md",
        metadata=extra,
    )


def load_rules(rules_dir: Path = RULES_DIR) -> list[Rule]:
    rules: list[Rule] = []
    if not rules_dir.exists():
        return rules
    for path in sorted(rules_dir.glob("*.md")):
        rule = parse_rule_text(path.read_text(encoding="utf-8"), filename=path.name)
        rules.append(rule)
    rules.sort(key=lambda r: r.number)
    return rules


def load_rules_map(rules_dir: Path = RULES_DIR) -> dict[str, Rule]:
    return {r.filename: r for r in load_rules(rules_dir)}


def save_rule(rule: Rule, rules_dir: Path = RULES_DIR) -> Path:
    rules_dir.mkdir(parents=True, exist_ok=True)
    path = rules_dir / f"{rule.number}.md"
    rule.filename = path.name
    path.write_text(rule.to_markdown(), encoding="utf-8")
    return path


def load_state(state_path: Path = STATE_PATH) -> dict[str, Any]:
    return json.loads(state_path.read_text(encoding="utf-8"))


def save_state(state: dict[str, Any], state_path: Path = STATE_PATH) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")


def active_players(state: dict[str, Any]) -> list[dict[str, Any]]:
    return [p for p in state.get("players", []) if p.get("active", True)]


def current_player(state: dict[str, Any]) -> dict[str, Any]:
    players = active_players(state)
    if not players:
        raise ValueError("No active players configured in game/state.json.")
    idx = state.get("current_turn_index", 0) % len(players)
    return players[idx]


def current_judge(state: dict[str, Any]) -> dict[str, Any]:
    """Rule 212: The player preceding the moving player is the Judge."""
    players = active_players(state)
    if not players:
        raise ValueError("No active players configured in game/state.json.")
    idx = (state.get("current_turn_index", 0) - 1) % len(players)
    return players[idx]


def get_voting_mode(state: dict[str, Any], requires_unanimity: bool = False) -> str:
    if requires_unanimity:
        return "unanimous"
    unanimity_rounds = int(state.get("config", {}).get("unanimity_rounds", 2))
    if int(state.get("round", 1)) <= unanimity_rounds:
        return "unanimous"
    return "simple_majority"


def required_aye_votes(state: dict[str, Any], requires_unanimity: bool = False) -> int:
    total = len(active_players(state))
    if total == 0:
        return 0
    mode = get_voting_mode(state, requires_unanimity=requires_unanimity)
    if mode == "unanimous":
        return total
    return (total // 2) + 1


def analyze_rule_changes(
    base_rules: dict[str, Rule],
    head_rules: dict[str, Rule],
) -> list[RuleChange]:
    base_keys = set(base_rules.keys())
    head_keys = set(head_rules.keys())

    removed = sorted(base_keys - head_keys)
    added = sorted(head_keys - base_keys)
    common = sorted(base_keys & head_keys)

    removed_by_num = {base_rules[f].number: f for f in removed}
    matched_removed: set[str] = set()
    matched_added: set[str] = set()
    changes: list[RuleChange] = []

    for fname in added:
        new_rule = head_rules[fname]
        prev_num = new_rule.metadata.get("previous_number")
        if isinstance(prev_num, int) and prev_num in removed_by_num:
            old_fname = removed_by_num[prev_num]
            old_rule = base_rules[old_fname]
            matched_removed.add(old_fname)
            matched_added.add(fname)
            body_changed = old_rule.body.strip() != new_rule.body.strip()
            mut_changed = old_rule.mutability != new_rule.mutability
            if body_changed and mut_changed:
                kind = "amend_and_transmute"
            elif mut_changed:
                kind = "transmute"
            else:
                kind = "amend"
            changes.append(
                RuleChange(kind=kind, filename=fname, old_rule=old_rule, new_rule=new_rule)
            )

    for fname in common:
        old_rule = base_rules[fname]
        new_rule = head_rules[fname]
        body_changed = old_rule.body.strip() != new_rule.body.strip()
        mut_changed = old_rule.mutability != new_rule.mutability
        if not body_changed and not mut_changed:
            continue
        if body_changed and mut_changed:
            kind = "amend_and_transmute"
        elif mut_changed:
            kind = "transmute"
        else:
            kind = "amend"
        changes.append(
            RuleChange(kind=kind, filename=fname, old_rule=old_rule, new_rule=new_rule)
        )

    for fname in added:
        if fname in matched_added:
            continue
        changes.append(RuleChange(kind="enact", filename=fname, new_rule=head_rules[fname]))

    for fname in removed:
        if fname in matched_removed:
            continue
        changes.append(RuleChange(kind="repeal", filename=fname, old_rule=base_rules[fname]))

    return changes


def validate_proposal(
    state: dict[str, Any],
    pr_author: str,
    base_rules: dict[str, Rule],
    head_rules: dict[str, Rule],
    changed_files: list[str],
    parse_errors: list[str] | None = None,
) -> ValidationResult:
    errors: list[str] = list(parse_errors or [])
    warnings: list[str] = []

    if state.get("status") == "finished":
        errors.append(
            f"The game is already finished (winner: {state.get('winner')})."
        )
    elif state.get("status") == "awaiting_score":
        pt = state.get("pending_turn") or {}
        errors.append(
            f"Turn {pt.get('turn', '?')} (PR #{pt.get('pr_number', '?')}) is currently awaiting "
            "a unanimous score update before the next turn may begin."
        )

    active = current_player(state)
    if pr_author.lower() != active["github"].lower():
        errors.append(
            f"Rule 201: It is currently **{active['name']}** (`@{active['github']}`)'s turn, "
            f"not `@{pr_author}`'s turn."
        )

    non_rule_files = [
        f for f in changed_files if not (f.startswith("game/rules/") and f.endswith(".md"))
    ]
    if non_rule_files:
        warnings.append(
            "This PR modifies files outside `game/rules/`: "
            + ", ".join(f"`{f}`" for f in non_rule_files)
            + ". Reviewers should inspect these changes carefully."
        )

    changes = analyze_rule_changes(base_rules, head_rules)
    requires_unanimity = False

    if not changes and not parse_errors:
        errors.append("No rule-changes detected in `game/rules/`.")

    if len(changes) > 1:
        warnings.append(
            f"Rule 202: This PR contains **{len(changes)}** rule-changes "
            "(standard turns propose one rule-change)."
        )

    for ch in changes:
        if ch.kind == "repeal" and ch.old_rule and ch.old_rule.mutability == "immutable":
            errors.append(
                f"Rule 102: Cannot remove immutable Rule {ch.old_rule.number}. "
                "It must first be transmuted to mutable (Rule 104)."
            )
        if ch.kind == "amend" and ch.old_rule and ch.old_rule.mutability == "immutable":
            errors.append(
                f"Rule 102: Cannot edit immutable Rule {ch.old_rule.number}. "
                "It must first be transmuted to mutable (Rule 104)."
            )
        if ch.kind == "amend_and_transmute" and ch.old_rule and ch.old_rule.mutability == "immutable":
            errors.append(
                f"Rule 102 / 104: Cannot simultaneously transmute and edit immutable "
                f"Rule {ch.old_rule.number} in one step. Transmute it to mutable first."
            )
        if (
            ch.kind in ("transmute", "amend_and_transmute")
            and ch.old_rule
            and ch.new_rule
            and ch.old_rule.mutability == "immutable"
            and ch.new_rule.mutability == "mutable"
        ):
            requires_unanimity = True
            warnings.append(
                f"Rule 104: Transmuting immutable Rule {ch.old_rule.number} to mutable "
                "**requires a unanimous vote** among all active players."
            )
        if ch.kind == "enact" and ch.new_rule and ch.new_rule.mutability == "immutable":
            errors.append(
                f"Rule 102: Newly added Rule {ch.new_rule.number} must begin as `mutable` "
                "(transmute it to immutable in a separate rule-change)."
            )

    mutable_count = sum(1 for r in head_rules.values() if r.mutability == "mutable")
    if mutable_count < 1:
        errors.append("Rule 107: There must always be at least one mutable rule in effect.")

    seen_numbers: dict[int, str] = {}
    for fname, rule in head_rules.items():
        if rule.number in seen_numbers:
            errors.append(
                f"Duplicate rule number {rule.number} in `{seen_numbers[rule.number]}` and `{fname}`."
            )
        seen_numbers[rule.number] = fname

    return ValidationResult(
        valid=len(errors) == 0,
        errors=errors,
        warnings=warnings,
        changes=changes,
        requires_unanimity=requires_unanimity,
        non_rule_files=non_rule_files,
    )


def parse_vote_command(body: str) -> str | None:
    match = VOTE_CMD_RE.search(body or "")
    if not match:
        return None
    word = match.group(1).lower()
    if word in ("aye", "yes", "for", "approve"):
        return "aye"
    return "nay"


def tally_votes(
    state: dict[str, Any],
    pr_author: str,
    reviews: list[dict[str, Any]],
    comments: list[dict[str, Any]],
    requires_unanimity: bool = False,
) -> VoteTally:
    players = active_players(state)
    eligible = {p["github"].lower(): p["github"] for p in players}
    events: dict[str, list[tuple[str, str]]] = {k: [] for k in eligible}

    author_key = pr_author.lower()
    if author_key in events:
        events[author_key].append(("0000-00-00T00:00:00Z", "aye"))

    for rev in reviews:
        user = (rev.get("user") or {}).get("login", "").lower()
        if user not in events:
            continue
        rstate = (rev.get("state") or "").upper()
        ts = rev.get("submitted_at") or ""
        if rstate == "APPROVED":
            events[user].append((ts, "aye"))
        elif rstate == "CHANGES_REQUESTED":
            events[user].append((ts, "nay"))

    for com in comments:
        user = (com.get("user") or {}).get("login", "").lower()
        if user not in events:
            continue
        vote = parse_vote_command(com.get("body") or "")
        if vote:
            ts = com.get("created_at") or ""
            events[user].append((ts, vote))

    votes: dict[str, str] = {}
    display_votes: dict[str, str] = {}
    for key, orig_handle in eligible.items():
        if events[key]:
            events[key].sort(key=lambda item: item[0])
            final_vote = events[key][-1][1]
        else:
            final_vote = "pending"
        votes[key] = final_vote
        display_votes[orig_handle] = final_vote

    ayes = sum(1 for v in votes.values() if v == "aye")
    nays = sum(1 for v in votes.values() if v == "nay")
    pending = sum(1 for v in votes.values() if v == "pending")
    all_voted = pending == 0 and len(votes) > 0

    mode = get_voting_mode(state, requires_unanimity=requires_unanimity)
    req_ayes = required_aye_votes(state, requires_unanimity=requires_unanimity)
    if not all_voted:
        outcome = "pending"
    elif mode == "unanimous":
        outcome = "passed" if nays == 0 and ayes >= req_ayes else "failed"
    else:
        outcome = "passed" if ayes >= req_ayes else "failed"

    return VoteTally(
        votes=votes,
        display_votes=display_votes,
        ayes=ayes,
        nays=nays,
        pending=pending,
        all_voted=all_voted,
        voting_mode=mode,
        required_ayes=req_ayes,
        outcome=outcome,
    )


def roll_dice(count: int, sides: int) -> list[int]:
    return [secrets.randbelow(sides) + 1 for _ in range(count)]


def normalize_rule_numbers_on_adoption(
    rules_dir: Path,
    proposal_number: int,
    pr_file_statuses: list[dict[str, str]],
    *,
    renumber_modified: bool = False,
) -> tuple[list[str], bool]:
    """Normalize newly added rule numbers (Rule 105), and optionally renumber modified rules.

    Returns (notes, consumed_new_rule_number).
    """
    notes: list[str] = []
    consumed_number = False
    modified_rule_files = [
        f["filename"]
        for f in pr_file_statuses
        if f.get("status") == "modified"
        and f["filename"].startswith("game/rules/")
        and f["filename"].endswith(".md")
    ]
    added_rule_files = [
        f["filename"]
        for f in pr_file_statuses
        if f.get("status") == "added"
        and f["filename"].startswith("game/rules/")
        and f["filename"].endswith(".md")
    ]

    if renumber_modified and len(modified_rule_files) == 1 and not added_rule_files:
        old_path = rules_dir / Path(modified_rule_files[0]).name
        if old_path.exists():
            rule = parse_rule_text(old_path.read_text(encoding="utf-8"), filename=old_path.name)
            if rule.number != proposal_number:
                old_num = rule.number
                rule.metadata["previous_number"] = old_num
                rule.number = proposal_number
                new_path = save_rule(rule, rules_dir)
                if new_path != old_path and old_path.exists():
                    old_path.unlink()
                notes.append(f"Rule {old_num} renumbered to Rule {proposal_number}.")
                consumed_number = True

    elif len(added_rule_files) == 1 and not modified_rule_files:
        consumed_number = True
        added_path = rules_dir / Path(added_rule_files[0]).name
        if added_path.exists():
            rule = parse_rule_text(added_path.read_text(encoding="utf-8"), filename=added_path.name)
            if rule.number != proposal_number:
                old_num = rule.number
                rule.number = proposal_number
                new_path = save_rule(rule, rules_dir)
                if new_path != added_path and added_path.exists():
                    added_path.unlink()
                notes.append(f"New rule assigned Rule {proposal_number} (Rule 105).")

    return notes, consumed_number


def process_rule_vote_resolution(
    state: dict[str, Any],
    *,
    pr_number: int,
    pr_title: str,
    pr_author: str,
    adopted: bool,
    votes: dict[str, str],
    requires_unanimity: bool = False,
    pr_file_statuses: list[dict[str, str]] | None = None,
    rules_dir: Path = RULES_DIR,
    dice_rolls: list[int] | None = None,
) -> dict[str, Any]:
    """Phase 1 completion: normalize rule numbers, roll the die, and pause in `awaiting_score`."""
    if state.get("last_processed_pr") == pr_number:
        raise ValueError(f"PR #{pr_number} has already been processed.")

    players = active_players(state)
    proposer = current_player(state)
    if proposer["github"].lower() != pr_author.lower():
        raise ValueError(
            f"PR author @{pr_author} does not match current turn player @{proposer['github']}."
        )

    config = state.get("config", {})
    renumber_modified = bool(config.get("auto_renumber_on_amend", False))
    proposal_number = int(state.get("next_proposal_number", 301))

    mode = get_voting_mode(state, requires_unanimity=requires_unanimity)
    renumber_notes: list[str] = []
    consumed_number = False
    if adopted and pr_file_statuses:
        renumber_notes, consumed_number = normalize_rule_numbers_on_adoption(
            rules_dir,
            proposal_number,
            pr_file_statuses,
            renumber_modified=renumber_modified,
        )

    # Rule 105: increment sequential new-rule counter when a new rule is added (or if legacy renumbering is enabled)
    if consumed_number or renumber_modified:
        state["next_proposal_number"] = proposal_number + 1

    dice_count = int(config.get("dice_count", 1))
    dice_sides = int(config.get("dice_sides", 6))
    rolls = list(dice_rolls) if dice_rolls is not None else roll_dice(dice_count, dice_sides)
    dice_total = sum(rolls)

    normalized_votes = {
        p["github"]: votes.get(p["github"].lower(), votes.get(p["github"], "unknown"))
        for p in players
    }

    pending_turn = {
        "turn": int(state.get("turn_number", 1)),
        "round": int(state.get("round", 1)),
        "proposal_number": proposal_number,
        "pr_number": pr_number,
        "pr_title": pr_title,
        "proposer": proposer["github"],
        "proposer_name": proposer["name"],
        "outcome": "adopted" if adopted else "defeated",
        "voting_mode": mode,
        "votes": normalized_votes,
        "dice_rolls": rolls,
        "dice_total": dice_total,
        "renumber_notes": renumber_notes,
        "score_proposals": [],
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }

    state["status"] = "awaiting_score"
    state["pending_turn"] = pending_turn
    state["last_processed_pr"] = pr_number
    return pending_turn


def _find_active_player(state: dict[str, Any], github: str) -> dict[str, Any] | None:
    for p in active_players(state):
        if p["github"].lower() == github.lower():
            return p
    return None


def _finalize_score_proposal(
    state: dict[str, Any], proposal: dict[str, Any]
) -> dict[str, Any]:
    """Apply a unanimously approved score proposal, check winner, and advance the turn."""
    pending = state["pending_turn"]
    players = active_players(state)

    point_deltas: dict[str, int] = {}
    resulting_scores: dict[str, int] = {}
    for p in players:
        gh = p["github"]
        old_pts = int(p["points"])
        new_pts = int(proposal["scores"][gh])
        delta = new_pts - old_pts
        p["points"] = new_pts
        resulting_scores[gh] = new_pts
        if delta != 0:
            point_deltas[gh] = delta

    # Rule 208: check win condition (proposer first, then turn order)
    win_points = int(state.get("config", {}).get("win_points", 100))
    proposer_gh = pending["proposer"].lower()
    winner: str | None = None
    proposer_obj = next((p for p in players if p["github"].lower() == proposer_gh), None)
    if proposer_obj and proposer_obj["points"] >= win_points:
        winner = proposer_obj["name"]
    else:
        for p in players:
            if p["points"] >= win_points:
                winner = p["name"]
                break

    if winner:
        state["status"] = "finished"
        state["winner"] = winner
    else:
        state["status"] = "active"

    entry = {
        "turn": pending["turn"],
        "round": pending["round"],
        "proposal_number": pending["proposal_number"],
        "pr_number": pending["pr_number"],
        "pr_title": pending["pr_title"],
        "proposer": pending["proposer"],
        "proposer_name": pending["proposer_name"],
        "outcome": pending["outcome"],
        "voting_mode": pending["voting_mode"],
        "votes": pending["votes"],
        "dice_rolls": pending["dice_rolls"],
        "dice_total": pending["dice_total"],
        "point_deltas": point_deltas,
        "resulting_scores": resulting_scores,
        "score_proposal_id": proposal["id"],
        "score_proposal_author": proposal["author"],
        "score_justification": proposal.get("justification", ""),
        "renumber_notes": pending.get("renumber_notes", []),
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    state.setdefault("history", []).append(entry)
    state["pending_turn"] = None

    # Rule 201: advance turn
    next_index = (int(state.get("current_turn_index", 0)) + 1) % len(players)
    state["current_turn_index"] = next_index
    if next_index == 0:
        state["round"] = int(state.get("round", 1)) + 1
    state["turn_number"] = int(state.get("turn_number", 1)) + 1

    return entry


def propose_scores(
    state: dict[str, Any],
    *,
    author_github: str,
    new_scores: dict[str, int],
    justification: str = "",
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Phase 2: Any active player proposes resulting scores for all players (auto-approves own proposal).

    Returns (score_proposal, finalized_history_entry_or_None).
    """
    if state.get("status") != "awaiting_score" or not state.get("pending_turn"):
        raise ValueError("Game is not currently awaiting score proposals.")

    author = _find_active_player(state, author_github)
    if not author:
        raise ValueError(f"@{author_github} is not an active player.")

    players = active_players(state)
    scores_lower = {k.lower(): int(v) for k, v in new_scores.items()}
    known_handles = {p["github"].lower() for p in players}
    unknown = [k for k in scores_lower if k not in known_handles]
    if unknown:
        raise ValueError(f"Unknown player handle(s): {', '.join(unknown)}.")

    resolved_scores: dict[str, int] = {}
    for p in players:
        gh = p["github"]
        resolved_scores[gh] = scores_lower.get(gh.lower(), int(p["points"]))

    pending = state["pending_turn"]
    proposals = pending.setdefault("score_proposals", [])
    next_id = max((int(sp["id"]) for sp in proposals), default=0) + 1

    proposal = {
        "id": next_id,
        "author": author["github"],
        "scores": resolved_scores,
        "justification": justification.strip(),
        "approvals": [author["github"]],
        "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    proposals.append(proposal)

    if len(proposal["approvals"]) >= len(players):
        entry = _finalize_score_proposal(state, proposal)
        return proposal, entry

    return proposal, None


def approve_score_proposal(
    state: dict[str, Any],
    *,
    voter_github: str,
    proposal_id: int,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """Phase 2: Active player approves a score proposal (multiple approvals allowed).

    First score proposal to reach unanimous approval among active players is immediately applied.
    Returns (score_proposal, finalized_history_entry_or_None).
    """
    if state.get("status") != "awaiting_score" or not state.get("pending_turn"):
        raise ValueError("Game is not currently awaiting score approval.")

    voter = _find_active_player(state, voter_github)
    if not voter:
        raise ValueError(f"@{voter_github} is not an active player.")

    pending = state["pending_turn"]
    proposals = pending.get("score_proposals", [])
    proposal = next((sp for sp in proposals if int(sp["id"]) == int(proposal_id)), None)
    if not proposal:
        raise ValueError(f"Score proposal #{proposal_id} not found for this turn.")

    approvals_lower = {a.lower() for a in proposal.get("approvals", [])}
    if voter["github"].lower() not in approvals_lower:
        proposal.setdefault("approvals", []).append(voter["github"])

    players = active_players(state)
    approved_set = {a.lower() for a in proposal["approvals"]}
    if all(p["github"].lower() in approved_set for p in players):
        entry = _finalize_score_proposal(state, proposal)
        return proposal, entry

    return proposal, None


def render_readme(state: dict[str, Any], rules: list[Rule]) -> str:
    game_name = state.get("game_name", "Nomic")
    status = state.get("status", "active")
    players = active_players(state)
    config = state.get("config", {})
    win_points = int(config.get("win_points", 100))
    voting_mode = get_voting_mode(state)
    req_votes = required_aye_votes(state)
    voting_label = (
        f"{req_votes}/{len(players)} Aye — Unanimous (Rounds 1–{config.get('unanimity_rounds', 2)}, Rule 203)"
        if voting_mode == "unanimous"
        else f"{req_votes}/{len(players)} Aye — Simple Majority (Rule 204)"
    )

    immutable_rules = sorted([r for r in rules if r.mutability == "immutable"], key=lambda r: r.number)
    mutable_rules = sorted([r for r in rules if r.mutability == "mutable"], key=lambda r: r.number)

    lines: list[str] = []
    lines.append(f"# 🎲 {game_name}")
    lines.append("")
    lines.append("> *The entire state of this Nomic game lives on this page.*")
    lines.append("")

    if status == "finished":
        lines.append(f"## 🏆 Game Over — Winner: **{state.get('winner')}**!")
        lines.append("")
    elif status == "awaiting_score" and state.get("pending_turn"):
        pt = state["pending_turn"]
        rolls_str = "+".join(str(r) for r in pt.get("dice_rolls", []))
        sp_count = len(pt.get("score_proposals", []))
        lines.append(
            f"> 🧮 **Awaiting Score Agreement (Turn {pt['turn']}):** "
            f"Proposal #{pt['proposal_number']} was **{pt['outcome']}** and rolled 🎲 **{rolls_str}**. "
            f"({sp_count} score proposal(s) open — first unanimous proposal advances the turn.)"
        )
        lines.append("")

    cur = current_player(state) if players else None
    judge = current_judge(state) if players else None
    lines.append("## 📊 Current Game State")
    lines.append("")
    lines.append("| Field | Value |")
    lines.append("| :--- | :--- |")
    lines.append(f"| **Status** | `{status}` |")
    lines.append(f"| **Round / Turn** | Round {state.get('round', 1)}, Turn {state.get('turn_number', 1)} |")
    if cur and status != "finished":
        lines.append(f"| **Current Turn** | 👉 **{cur['name']}** (`@{cur['github']}`) |")
    if judge and status != "finished":
        lines.append(f"| **Current Judge (Rule 208)** | ⚖️ **{judge['name']}** (`@{judge['github']}`) |")
    lines.append(f"| **Votes Required to Pass** | {voting_label} |")
    lines.append(f"| **Win Condition** | `{win_points}` points (Rule 206) |")
    lines.append("")

    lines.append("## 🏅 Players & Standings")
    lines.append("")
    lines.append("| Turn | Player | Points | Progress |")
    lines.append("| :---: | :--- | ---: | :--- |")
    cur_idx = int(state.get("current_turn_index", 0)) % len(players) if players else 0
    for idx, p in enumerate(players):
        marker = "👉" if idx == cur_idx and status != "finished" else ""
        pts = int(p.get("points", 0))
        filled = max(0, min(10, int(round((pts / win_points) * 10)))) if win_points > 0 else 0
        bar = "█" * filled + "░" * (10 - filled)
        lines.append(f"| {marker} | **{p['name']}** (`@{p['github']}`) | **{pts}** | `{bar}` {pts}/{win_points} |")
    lines.append("")

    lines.append("## 🎮 How to Play")
    lines.append("")
    lines.append("1. **Step 1 — Rule Vote:** On your turn, propose one rule-change (add, edit, remove, or change mutability). Every active player votes Aye or Nay.")
    lines.append("2. **Step 2 — Die Roll:** Once all players have voted, the die is rolled.")
    lines.append("3. **Step 3 — Score Vote:** Any player may propose the resulting scores (auto-approving their own proposal), and players may approve one or more score proposals. The first score proposal to receive unanimous approval updates the standings and advances the turn.")
    lines.append("")

    lines.append("## 📜 Ruleset")
    lines.append("")
    lines.append(f"### 🔒 Immutable Rules ({len(immutable_rules)})")
    lines.append("")
    for rule in immutable_rules:
        prev = rule.metadata.get("previous_number")
        suffix = f" *(formerly Rule {prev})*" if prev else ""
        one_line = " ".join(rule.body.split())
        lines.append(f"- **{rule.number}.**{suffix} {one_line}")
    lines.append("")

    lines.append(f"### ✏️ Mutable Rules ({len(mutable_rules)})")
    lines.append("")
    for rule in mutable_rules:
        prev = rule.metadata.get("previous_number")
        suffix = f" *(formerly Rule {prev})*" if prev else ""
        one_line = " ".join(rule.body.split())
        lines.append(f"- **{rule.number}.**{suffix} {one_line}")
    lines.append("")

    lines.append("## 🕰️ Turn History & Dice Log")
    lines.append("")
    history = state.get("history", [])
    if not history:
        lines.append("*No turns completed yet.*")
        lines.append("")
    else:
        lines.append("| Turn | Proposal | Proposer | Outcome | Votes | Die Roll | Point Changes |")
        lines.append("| :---: | :--- | :--- | :---: | :--- | :---: | :--- |")
        for h in reversed(history):
            outcome_badge = "✅ Adopted" if h["outcome"] == "adopted" else "❌ Defeated"
            vote_str = ", ".join(
                f"`@{u}`:{'👍' if v == 'aye' else '👎' if v == 'nay' else '❓'}"
                for u, v in h.get("votes", {}).items()
            )
            rolls_str = "+".join(str(r) for r in h.get("dice_rolls", []))
            if len(h.get("dice_rolls", [])) > 1:
                rolls_str += f" = {h.get('dice_total')}"
            deltas = ", ".join(
                f"`@{u}` {'+' if d > 0 else ''}{d}"
                for u, d in h.get("point_deltas", {}).items()
            ) or "none"
            lines.append(
                f"| {h['turn']} | {h.get('pr_title') or '#' + str(h['proposal_number'])} | "
                f"`@{h['proposer']}` | {outcome_badge} | {vote_str} | 🎲 {rolls_str} | {deltas} |"
            )
        lines.append("")

    return "\n".join(lines)


def build_web_bundle(state: dict[str, Any], rules: list[Rule]) -> dict[str, Any]:
    """Build a JSON snapshot for the GitHub Pages frontend (`docs/bundle.json`)."""
    judge = current_judge(state) if active_players(state) else None
    return {
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "state": state,
        "current_judge": judge,
        "rules": [
            {
                "number": r.number,
                "mutability": r.mutability,
                "body": r.body.strip(),
                "one_line": " ".join(r.body.split()),
                "filename": r.filename,
                "metadata": r.metadata,
            }
            for r in sorted(rules, key=lambda x: x.number)
        ],
    }


def write_outputs(state: dict[str, Any], rules: list[Rule]) -> None:
    """Write both README.md and docs/bundle.json from the current state & rules."""
    README_PATH.write_text(render_readme(state, rules), encoding="utf-8")
    BUNDLE_PATH.parent.mkdir(parents=True, exist_ok=True)
    BUNDLE_PATH.write_text(
        json.dumps(build_web_bundle(state, rules), indent=2) + "\n",
        encoding="utf-8",
    )


# --- Lightweight GitHub REST API helper (stdlib only) ---


class GitHubAPI:
    def __init__(self, repo: str, token: str | None = None) -> None:
        self.repo = repo
        self.token = token or os.environ.get("GITHUB_TOKEN", "")
        self.base_url = f"https://api.github.com/repos/{repo}"

    def request(
        self, method: str, path: str, body: dict[str, Any] | list[Any] | None = None
    ) -> Any:
        url = path if path.startswith("http") else f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "nomic-github-bot",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"GitHub API {method} {url} failed ({exc.code}): {detail}") from exc

    def paginate(self, path: str) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        page = 1
        sep = "&" if "?" in path else "?"
        while True:
            batch = self.request("GET", f"{path}{sep}per_page=100&page={page}")
            if not batch:
                break
            results.extend(batch)
            if len(batch) < 100:
                break
            page += 1
        return results

    def get_pr(self, pr_number: int) -> dict[str, Any]:
        return self.request("GET", f"/pulls/{pr_number}")

    def get_pr_files(self, pr_number: int) -> list[dict[str, Any]]:
        return self.paginate(f"/pulls/{pr_number}/files")

    def get_pr_reviews(self, pr_number: int) -> list[dict[str, Any]]:
        return self.paginate(f"/pulls/{pr_number}/reviews")

    def get_issue_comments(self, issue_number: int) -> list[dict[str, Any]]:
        return self.paginate(f"/issues/{issue_number}/comments")

    def upsert_sticky_comment(self, issue_number: int, marker: str, body: str) -> None:
        full_body = f"{marker}\n{body}"
        comments = self.get_issue_comments(issue_number)
        for c in comments:
            if marker in (c.get("body") or ""):
                self.request("PATCH", f"/issues/comments/{c['id']}", {"body": full_body})
                return
        self.request("POST", f"/issues/{issue_number}/comments", {"body": full_body})

    def post_comment(self, issue_number: int, body: str) -> None:
        self.request("POST", f"/issues/{issue_number}/comments", {"body": body})

    def add_labels(self, issue_number: int, labels: list[str]) -> None:
        if labels:
            self.request("POST", f"/issues/{issue_number}/labels", {"labels": labels})

    def remove_label(self, issue_number: int, label: str) -> None:
        try:
            self.request("DELETE", f"/issues/{issue_number}/labels/{label}")
        except RuntimeError:
            pass

    def merge_pr(self, pr_number: int, commit_title: str) -> Any:
        return self.request(
            "PUT",
            f"/pulls/{pr_number}/merge",
            {"commit_title": commit_title, "merge_method": "merge"},
        )

    def close_pr(self, pr_number: int) -> Any:
        return self.request("PATCH", f"/pulls/{pr_number}", {"state": "closed"})
