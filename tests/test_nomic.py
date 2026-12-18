"""Unit tests for the GitHub Nomic engine (two-step Rule Vote + Score Vote flow)."""

from __future__ import annotations

import copy
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import nomic
import score_vote
import start_game


def make_state(round_num: int = 1, turn_idx: int = 0) -> dict:
    return {
        "game_name": "Test Nomic",
        "status": "active",
        "winner": None,
        "round": round_num,
        "turn_number": 1,
        "current_turn_index": turn_idx,
        "next_proposal_number": 301,
        "last_processed_pr": None,
        "pending_turn": None,
        "players": [
            {"name": "Alice", "github": "alice", "points": 0, "active": True},
            {"name": "Bob", "github": "bob", "points": 0, "active": True},
            {"name": "Charlie", "github": "charlie", "points": 0, "active": True},
        ],
        "config": {
            "dice_count": 1,
            "dice_sides": 6,
            "win_points": 100,
            "unanimity_rounds": 2,
            "auto_renumber_on_amend": False,
            "auto_resolve_pr": True,
        },
        "history": [],
    }


class TestNomicEngine(unittest.TestCase):
    def test_initial_ruleset_loads_cleanly(self) -> None:
        rules = nomic.load_rules(nomic.RULES_DIR)
        immutable = [r for r in rules if r.mutability == "immutable"]
        mutable = [r for r in rules if r.mutability == "mutable"]
        self.assertEqual(len(immutable), 8)
        self.assertEqual(len(mutable), 8)
        self.assertEqual([r.number for r in immutable], list(range(101, 109)))
        self.assertEqual([r.number for r in mutable], list(range(201, 209)))
        rule_201 = next(r for r in mutable if r.number == 201)
        self.assertIn("randomly determined once", rule_201.body)
        rule_202 = next(r for r in mutable if r.number == 202)
        self.assertIn("1. Propose one rule-change", rule_202.body)
        rule_203 = next(r for r in mutable if r.number == 203)
        self.assertEqual(rule_203.metadata.get("active_rounds_max"), 2)
        rule_204 = next(r for r in mutable if r.number == 204)
        self.assertEqual(rule_204.metadata.get("active_rounds_min"), 3)
        for r in rules:
            lower = r.body.lower()
            for term in ("github", "python", "pull request", "actions"):
                self.assertNotIn(term, lower, f"Rule {r.number} should not mention {term!r}")

    def test_no_mutable_cap(self) -> None:
        state = make_state()
        base = nomic.load_rules_map(nomic.RULES_DIR)
        head = copy.deepcopy(base)
        for num in range(301, 335):
            head[f"{num}.md"] = nomic.Rule(num, "mutable", f"Extra rule {num}.", f"{num}.md")
        res = nomic.validate_proposal(state, "alice", base, head, ["game/rules/334.md"])
        self.assertTrue(res.valid, res.errors)

    def test_start_game_randomizes_strictly_once(self) -> None:
        state = make_state()
        state["status"] = "setup"
        state["turn_order_randomized"] = False

        # First call randomizes and activates
        changed_first = start_game.start_game_if_needed(state)
        self.assertTrue(changed_first)
        self.assertEqual(state["status"], "active")
        self.assertTrue(state["turn_order_randomized"])
        self.assertEqual({p["github"] for p in state["players"]}, {"alice", "bob", "charlie"})
        first_order = [p["github"] for p in state["players"]]

        # Second call is a strict no-op (never re-shuffles!)
        changed_second = start_game.start_game_if_needed(state)
        self.assertFalse(changed_second)
        self.assertEqual([p["github"] for p in state["players"]], first_order)

    def test_validate_legal_enactment(self) -> None:
        state = make_state()
        base = nomic.load_rules_map(nomic.RULES_DIR)
        head = copy.deepcopy(base)
        head["301.md"] = nomic.Rule(301, "mutable", "Everyone gets a cookie.", "301.md")

        res = nomic.validate_proposal(state, "alice", base, head, ["game/rules/301.md"])
        self.assertTrue(res.valid, res.errors)
        self.assertFalse(res.requires_unanimity)
        self.assertEqual(len(res.changes), 1)
        self.assertEqual(res.changes[0].kind, "enact")

    def test_validate_blocks_wrong_turn_and_awaiting_score(self) -> None:
        state = make_state(turn_idx=0)  # Alice's turn
        base = nomic.load_rules_map(nomic.RULES_DIR)
        head = copy.deepcopy(base)
        head["301.md"] = nomic.Rule(301, "mutable", "Out of turn rule.", "301.md")

        res = nomic.validate_proposal(state, "bob", base, head, ["game/rules/301.md"])
        self.assertFalse(res.valid)
        self.assertTrue(any("Rule 201" in e for e in res.errors))

        state["status"] = "awaiting_score"
        state["pending_turn"] = {"turn": 1, "pr_number": 1}
        res_wait = nomic.validate_proposal(state, "alice", base, head, ["game/rules/301.md"])
        self.assertFalse(res_wait.valid)
        self.assertTrue(any("awaiting" in e.lower() for e in res_wait.errors))

    def test_validate_blocks_immutable_amend_and_repeal(self) -> None:
        state = make_state()
        base = nomic.load_rules_map(nomic.RULES_DIR)

        head_amend = copy.deepcopy(base)
        head_amend["101.md"].body = "Modified immutable rule."
        res_amend = nomic.validate_proposal(state, "alice", base, head_amend, ["game/rules/101.md"])
        self.assertFalse(res_amend.valid)
        self.assertTrue(any("Rule 102" in e for e in res_amend.errors))

        head_repeal = copy.deepcopy(base)
        del head_repeal["101.md"]
        res_repeal = nomic.validate_proposal(state, "alice", base, head_repeal, ["game/rules/101.md"])
        self.assertFalse(res_repeal.valid)
        self.assertTrue(any("Rule 102" in e for e in res_repeal.errors))

    def test_validate_transmute_immutable_requires_unanimity(self) -> None:
        state = make_state(round_num=5)
        base = nomic.load_rules_map(nomic.RULES_DIR)
        head = copy.deepcopy(base)
        head["104.md"].mutability = "mutable"

        res = nomic.validate_proposal(state, "alice", base, head, ["game/rules/104.md"])
        self.assertTrue(res.valid, res.errors)
        self.assertTrue(res.requires_unanimity)
        self.assertEqual(res.changes[0].kind, "transmute")

    def test_vote_tally_unanimous_and_majority(self) -> None:
        state_r1 = make_state(round_num=1)
        reviews = [
            {"user": {"login": "bob"}, "state": "APPROVED", "submitted_at": "2025-01-01T00:01:00Z"},
            {"user": {"login": "charlie"}, "state": "CHANGES_REQUESTED", "submitted_at": "2025-01-01T00:02:00Z"},
        ]
        tally_r1 = nomic.tally_votes(state_r1, "alice", reviews, [])
        self.assertTrue(tally_r1.all_voted)
        self.assertEqual(tally_r1.voting_mode, "unanimous")
        self.assertEqual(tally_r1.outcome, "failed")

        comments = [
            {"user": {"login": "charlie"}, "body": "/vote aye", "created_at": "2025-01-01T00:03:00Z"}
        ]
        tally_flip = nomic.tally_votes(state_r1, "alice", reviews, comments)
        self.assertEqual(tally_flip.outcome, "passed")

        state_r3 = make_state(round_num=3)
        tally_r3 = nomic.tally_votes(state_r3, "alice", reviews, [])
        self.assertEqual(tally_r3.voting_mode, "simple_majority")
        self.assertEqual(tally_r3.required_ayes, 2)
        self.assertEqual(tally_r3.outcome, "passed")
        self.assertEqual(tally_r1.required_ayes, 3)

    def test_two_step_rule_vote_then_competing_score_proposals(self) -> None:
        state = make_state(round_num=1, turn_idx=0)
        with tempfile.TemporaryDirectory() as tmp:
            rules_dir = Path(tmp)
            nomic.save_rule(nomic.Rule(205, "mutable", "Win at 50 points."), rules_dir)

            # Step 1: Rule vote passes -> keeps Rule 205 number (Rule 105), rolls die, enters awaiting_score
            pending = nomic.process_rule_vote_resolution(
                state,
                pr_number=1,
                pr_title="Lower win target to 50",
                pr_author="alice",
                adopted=True,
                votes={"alice": "aye", "bob": "aye", "charlie": "aye"},
                pr_file_statuses=[{"filename": "game/rules/205.md", "status": "modified"}],
                rules_dir=rules_dir,
                dice_rolls=[5],
            )
            self.assertEqual(state["status"], "awaiting_score")
            self.assertEqual(pending["dice_total"], 5)
            self.assertEqual(state["current_turn_index"], 0)  # Turn halted until score agreed
            self.assertTrue((rules_dir / "205.md").exists())
            self.assertEqual(state["next_proposal_number"], 301)  # Editing didn't burn 301

            # Idempotency guard
            with self.assertRaises(ValueError):
                nomic.process_rule_vote_resolution(
                    state,
                    pr_number=1,
                    pr_title="Dup",
                    pr_author="alice",
                    adopted=True,
                    votes={},
                    rules_dir=rules_dir,
                    dice_rolls=[1],
                )

            # Step 2a: Alice proposes scores (auto-approved by Alice)
            p1, fin1 = nomic.propose_scores(
                state,
                author_github="alice",
                new_scores={"alice": 5, "bob": 0, "charlie": 0},
                justification="Rolled 5",
            )
            self.assertIsNone(fin1)
            self.assertEqual(p1["id"], 1)
            self.assertEqual(p1["approvals"], ["alice"])

            # Step 2b: Bob proposes a competing score interpretation
            p2, fin2 = nomic.propose_scores(
                state,
                author_github="bob",
                new_scores={"alice": 0, "bob": 0, "charlie": 0},
                justification="Prime 5 resets to 0!",
            )
            self.assertIsNone(fin2)
            self.assertEqual(p2["id"], 2)
            self.assertEqual(p2["approvals"], ["bob"])

            # Charlie approves BOTH #1 and #2 (multiple approvals allowed!)
            _, fin_c1 = nomic.approve_score_proposal(state, voter_github="charlie", proposal_id=1)
            self.assertIsNone(fin_c1)
            _, fin_c2 = nomic.approve_score_proposal(state, voter_github="charlie", proposal_id=2)
            self.assertIsNone(fin_c2)

            # Alice decides to approve #2 -> #2 hits unanimity first and finalizes the turn!
            _, finalized = nomic.approve_score_proposal(state, voter_github="alice", proposal_id=2)
            self.assertIsNotNone(finalized)
            self.assertEqual(state["status"], "active")
            self.assertIsNone(state["pending_turn"])
            self.assertEqual(state["players"][0]["points"], 0)
            self.assertEqual(state["current_turn_index"], 1)  # Advanced to Bob
            self.assertEqual(state["turn_number"], 2)
            self.assertEqual(finalized["score_proposal_id"], 2)
            self.assertEqual(finalized["score_proposal_author"], "bob")

    def test_win_condition_on_unanimous_score_proposal(self) -> None:
        state = make_state(round_num=3, turn_idx=2)  # Charlie's turn (wraps round to 4)
        state["players"][2]["points"] = 96
        nomic.process_rule_vote_resolution(
            state,
            pr_number=20,
            pr_title="Winning turn",
            pr_author="charlie",
            adopted=True,
            votes={"alice": "aye", "bob": "aye", "charlie": "aye"},
            dice_rolls=[5],
        )
        p1, _ = nomic.propose_scores(
            state,
            author_github="charlie",
            new_scores={"charlie": 101},  # omitted players keep current score
            justification="96 + 5 = 101!",
        )
        nomic.approve_score_proposal(state, voter_github="alice", proposal_id=p1["id"])
        _, finalized = nomic.approve_score_proposal(state, voter_github="bob", proposal_id=p1["id"])
        self.assertIsNotNone(finalized)
        self.assertEqual(state["status"], "finished")
        self.assertEqual(state["winner"], "Charlie")
        self.assertEqual(state["players"][2]["points"], 101)
        self.assertEqual(state["round"], 4)

    def test_parse_score_commands(self) -> None:
        parsed = score_vote.parse_score_proposal_command(
            "/score @alice 5 @bob -2 @charlie 0 | Prime rule + penalty"
        )
        self.assertEqual(parsed, ({"alice": 5, "bob": -2, "charlie": 0}, "Prime rule + penalty"))
        self.assertEqual(score_vote.parse_approve_score_command("/approve-score 2"), 2)
        self.assertEqual(score_vote.parse_approve_score_command("/approve-score #3"), 3)

    def test_render_readme_single_line_rules_and_awaiting_score(self) -> None:
        state = make_state()
        rules = nomic.load_rules(nomic.RULES_DIR)
        md = nomic.render_readme(state, rules)
        self.assertIn("- **101.** ", md)
        self.assertIn("- **202.** ", md)
        self.assertNotIn("Game Setup Mode", md)
        rule_lines = [line for line in md.splitlines() if line.startswith("- **")]
        self.assertEqual(len(rule_lines), 16)


if __name__ == "__main__":
    unittest.main()
