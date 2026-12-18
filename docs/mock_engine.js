/* Local Mock Nomic Backend — 2-Step Rule Vote + Unanimous Score Proposal Simulator */

(function (global) {
  const STORAGE_KEY = "vidya_nomic_mock_v6";

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  class MockBackend {
    constructor() {
      this.mode = "mock";
      this.currentUser = null;
      this.data = null;
      this.initialBundle = null;
    }

    async init() {
      try {
        const res = await fetch("./bundle.json", { cache: "no-store" });
        if (res.ok) {
          this.initialBundle = await res.json();
        }
      } catch (_err) {
        // Fallback if opened directly via file://
      }

      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        try {
          this.data = JSON.parse(saved);
        } catch (_e) {
          this.data = null;
        }
      }
      if (!this.data) {
        this.data = this._createFreshData();
        this._save();
      }
      const savedUser = localStorage.getItem(STORAGE_KEY + "_user");
      this.currentUser = savedUser || this.data.state.players[0].github;
    }

    _createFreshData() {
      let state;
      let rules;
      if (this.initialBundle) {
        state = deepClone(this.initialBundle.state);
        state.status = "active";
        state.pending_turn = null;
        rules = deepClone(this.initialBundle.rules);
      } else {
        state = {
          game_name: "Vidya Nomic",
          status: "active",
          winner: null,
          round: 1,
          turn_number: 1,
          current_turn_index: 0,
          next_proposal_number: 301,
          last_processed_pr: null,
          pending_turn: null,
          players: [
            { name: "Alice", github: "alice", points: 0, active: true },
            { name: "Bob", github: "bob", points: 0, active: true },
            { name: "Charlie", github: "charlie", points: 0, active: true },
          ],
          config: {
            dice_count: 1,
            dice_sides: 6,
            win_points: 100,
            unanimity_rounds: 2,
            auto_renumber_on_amend: false,
            auto_resolve_pr: true,
          },
          history: [],
        };
        rules = [
          { number: 101, mutability: "immutable", body: "All players must always abide by all the rules then in effect.", one_line: "All players must always abide by all the rules then in effect.", filename: "101.md", metadata: {} },
          { number: 201, mutability: "mutable", body: "Players shall alternate in alphabetical order by name, taking one whole turn apiece.", one_line: "Players shall alternate in alphabetical order by name, taking one whole turn apiece.", filename: "201.md", metadata: {} },
          { number: 202, mutability: "mutable", body: "One turn consists of: (1) proposing a rule-change and voting on it; (2) rolling one six-sided die; and (3) agreeing unanimously on updated scores.", one_line: "One turn consists of: (1) proposing a rule-change and voting on it; (2) rolling one six-sided die; and (3) agreeing unanimously on updated scores.", filename: "202.md", metadata: {} },
          { number: 208, mutability: "mutable", body: "The winner is the first player to achieve 100 (positive) points.", one_line: "The winner is the first player to achieve 100 (positive) points.", filename: "208.md", metadata: {} },
        ];
      }
      return {
        state,
        rules,
        openPr: null,
        nextPrNumber: 1,
      };
    }

    _save() {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data));
      if (this.currentUser) {
        localStorage.setItem(STORAGE_KEY + "_user", this.currentUser);
      } else {
        localStorage.removeItem(STORAGE_KEY + "_user");
      }
    }

    reset() {
      this.data = this._createFreshData();
      this.currentUser = this.data.state.players[0].github;
      this._save();
    }

    async loginWithToken(token) {
      const clean = (token || "").trim().toLowerCase().replace(/^mock-/, "").replace(/^@/, "");
      const match = this.data.state.players.find(
        (p) => p.github.toLowerCase() === clean || p.name.toLowerCase() === clean
      );
      if (!match) {
        const names = this.data.state.players.map((p) => `mock-${p.github}`).join(", ");
        throw new Error(`Mock token not recognized. Try one of: ${names}`);
      }
      this.currentUser = match.github;
      this._save();
      return match.github;
    }

    switchUser(github) {
      this.currentUser = github;
      this._save();
    }

    logout() {
      this.currentUser = null;
      this._save();
    }

    getActivePlayers() {
      return this.data.state.players.filter((p) => p.active !== false);
    }

    getCurrentPlayer() {
      const players = this.getActivePlayers();
      return players[this.data.state.current_turn_index % players.length];
    }

    getCurrentJudge() {
      const players = this.getActivePlayers();
      const idx = (this.data.state.current_turn_index - 1 + players.length) % players.length;
      return players[idx];
    }

    getVotingMode(requiresUnanimity = false) {
      if (requiresUnanimity) return "unanimous";
      const unanimityRounds = Number(this.data.state.config.unanimity_rounds ?? 2);
      return Number(this.data.state.round) <= unanimityRounds ? "unanimous" : "simple_majority";
    }

    getRequiredAyes(requiresUnanimity = false) {
      const total = this.getActivePlayers().length;
      if (total === 0) return 0;
      const mode = this.getVotingMode(requiresUnanimity);
      return mode === "unanimous" ? total : Math.floor(total / 2) + 1;
    }

    _applyProposalToRules(rulesList, pr, proposalNum) {
      const renumberOnEdit = Boolean(this.data.state.config.auto_renumber_on_amend);
      if (pr.action === "enact") {
        const clean = pr.newText.trim();
        rulesList.push({
          number: proposalNum,
          mutability: "mutable",
          body: clean,
          one_line: clean.replace(/\s+/g, " "),
          filename: `${proposalNum}.md`,
          metadata: {},
        });
      } else if (pr.action === "repeal") {
        rulesList = rulesList.filter((r) => r.number !== pr.targetNumber);
      } else if (pr.action === "amend") {
        const clean = pr.newText.trim();
        rulesList = rulesList.map((r) => {
          if (r.number !== pr.targetNumber) return r;
          const nextNum = renumberOnEdit ? proposalNum : r.number;
          return {
            number: nextNum,
            mutability: r.mutability,
            body: clean,
            one_line: clean.replace(/\s+/g, " "),
            filename: `${nextNum}.md`,
            metadata: renumberOnEdit
              ? { ...(r.metadata || {}), previous_number: r.number }
              : { ...(r.metadata || {}) },
          };
        });
      } else if (pr.action === "transmute") {
        rulesList = rulesList.map((r) => {
          if (r.number !== pr.targetNumber) return r;
          const nextMut = r.mutability === "immutable" ? "mutable" : "immutable";
          const nextNum = renumberOnEdit ? proposalNum : r.number;
          return {
            number: nextNum,
            mutability: nextMut,
            body: r.body,
            one_line: r.one_line,
            filename: `${nextNum}.md`,
            metadata: renumberOnEdit
              ? { ...(r.metadata || {}), previous_number: r.number }
              : { ...(r.metadata || {}) },
          };
        });
      }
      rulesList.sort((a, b) => a.number - b.number);
      return rulesList;
    }

    async loadView() {
      let openPr = this.data.openPr ? deepClone(this.data.openPr) : null;
      if (openPr) {
        openPr.voting_mode = this.getVotingMode(openPr.requires_unanimity);
        openPr.required_ayes = this.getRequiredAyes(openPr.requires_unanimity);
      }
      return {
        state: deepClone(this.data.state),
        rules: deepClone(this.data.rules),
        currentUser: this.currentUser,
        currentPlayer: this.getCurrentPlayer(),
        currentJudge: this.getCurrentJudge(),
        votingMode: this.getVotingMode(false),
        requiredAyes: this.getRequiredAyes(false),
        openPr,
      };
    }

    // --- Phase 1: Rule Proposal & Vote ---

    async createProposal({ action, targetNumber, title, newText, rationale }) {
      if (!this.currentUser) throw new Error("Please log in first.");
      const state = this.data.state;
      if (state.status === "finished") throw new Error("The game is already over.");
      if (state.status === "awaiting_score") {
        throw new Error("Current turn is awaiting a unanimous score update before the next turn begins.");
      }
      if (this.data.openPr) throw new Error("There is already an active proposal.");

      const cur = this.getCurrentPlayer();
      if (cur.github.toLowerCase() !== this.currentUser.toLowerCase()) {
        throw new Error(`Rule 201: It is @${cur.github}'s turn, not @${this.currentUser}'s.`);
      }

      const target = targetNumber ? this.data.rules.find((r) => r.number === Number(targetNumber)) : null;
      let requiresUnanimity = false;
      const mutableCount = this.data.rules.filter((r) => r.mutability === "mutable").length;

      if (action === "enact") {
        if (!newText || !newText.trim()) throw new Error("Please enter the text for the new rule.");
      } else if (action === "amend") {
        if (!target) throw new Error("Select a rule to amend.");
        if (target.mutability === "immutable") {
          throw new Error(`Rule 102: Cannot edit immutable Rule ${target.number}. Transmute it to mutable first.`);
        }
        if (!newText || !newText.trim()) throw new Error("Please enter the amended rule text.");
      } else if (action === "repeal") {
        if (!target) throw new Error("Select a rule to repeal.");
        if (target.mutability === "immutable") {
          throw new Error(`Rule 102: Cannot remove immutable Rule ${target.number}. Transmute it to mutable first.`);
        }
        if (mutableCount - 1 < 1) {
          throw new Error("Rule 107: There must always be at least one mutable rule.");
        }
      } else if (action === "transmute") {
        if (!target) throw new Error("Select a rule to transmute.");
        if (target.mutability === "immutable") {
          requiresUnanimity = true;
        } else if (mutableCount - 1 < 1) {
          throw new Error("Rule 107: Cannot leave zero mutable rules.");
        }
      } else {
        throw new Error("Invalid proposal action.");
      }

      const propNum = state.next_proposal_number;
      const prNum = this.data.nextPrNumber++;
      const players = this.getActivePlayers();
      const votes = {};
      for (const p of players) {
        votes[p.github] = p.github === this.currentUser ? "aye" : "pending";
      }

      const defaultTitle =
        action === "enact"
          ? `Add Rule ${propNum}`
          : `${action[0].toUpperCase() + action.slice(1)} Rule ${target.number}`;

      this.data.openPr = {
        number: prNum,
        proposal_number: propNum,
        title: (title || "").trim() || defaultTitle,
        rationale: (rationale || "").trim(),
        author: this.currentUser,
        action,
        targetNumber: target ? target.number : null,
        oldText: target ? target.one_line : null,
        oldMutability: target ? target.mutability : null,
        newText: action === "transmute" ? target.one_line : (newText || "").trim(),
        newMutability:
          action === "transmute"
            ? target.mutability === "immutable"
              ? "mutable"
              : "immutable"
            : "mutable",
        requires_unanimity: requiresUnanimity,
        votes,
        comments: rationale
          ? [{ user: this.currentUser, body: rationale.trim(), created_at: new Date().toISOString() }]
          : [],
        created_at: new Date().toISOString(),
      };
      this._save();
      return this.data.openPr;
    }

    async addComment(body) {
      if (!this.currentUser) throw new Error("Please log in first.");
      if (!body.trim()) return;
      if (this.data.openPr) {
        this.data.openPr.comments.push({
          user: this.currentUser,
          body: body.trim(),
          created_at: new Date().toISOString(),
        });
      } else if (this.data.state.pending_turn) {
        const pt = this.data.state.pending_turn;
        pt.comments = pt.comments || [];
        pt.comments.push({
          user: this.currentUser,
          body: body.trim(),
          created_at: new Date().toISOString(),
        });
      } else {
        throw new Error("No active turn thread to comment on.");
      }
      this._save();
    }

    async castVote(vote) {
      if (!this.currentUser) throw new Error("Please log in first.");
      const pr = this.data.openPr;
      if (!pr) throw new Error("No active proposal to vote on.");
      pr.votes[this.currentUser] = vote;
      pr.comments.push({
        user: this.currentUser,
        body: `/vote ${vote}`,
        created_at: new Date().toISOString(),
      });

      const players = this.getActivePlayers();
      const allVoted = players.every((p) => pr.votes[p.github] === "aye" || pr.votes[p.github] === "nay");
      let pendingTurn = null;
      if (allVoted) {
        const ayes = players.filter((p) => pr.votes[p.github] === "aye").length;
        const nays = players.filter((p) => pr.votes[p.github] === "nay").length;
        const mode = this.getVotingMode(pr.requires_unanimity);
        const adopted = mode === "unanimous" ? nays === 0 && ayes === players.length : ayes > nays;
        pendingTurn = this._finishRuleVote(pr, adopted, mode);
      }
      this._save();
      return { allVoted, pendingTurn };
    }

    _finishRuleVote(pr, adopted, mode) {
      const state = this.data.state;
      const proposer = this.getCurrentPlayer();
      const proposalNum = state.next_proposal_number;
      const renumberOnEdit = Boolean(state.config.auto_renumber_on_amend);

      if (adopted) {
        this.data.rules = this._applyProposalToRules(this.data.rules, pr, proposalNum);
        if (pr.action === "enact" || renumberOnEdit) {
          state.next_proposal_number = proposalNum + 1;
        }
      } else if (renumberOnEdit) {
        state.next_proposal_number = proposalNum + 1;
      }

      const diceCount = Number(state.config.dice_count || 1);
      const diceSides = Number(state.config.dice_sides || 6);
      const rolls = [];
      for (let i = 0; i < diceCount; i++) {
        rolls.push(Math.floor(Math.random() * diceSides) + 1);
      }
      const diceTotal = rolls.reduce((a, b) => a + b, 0);

      const pendingTurn = {
        turn: state.turn_number,
        round: state.round,
        proposal_number: proposalNum,
        pr_number: pr.number,
        pr_title: pr.title,
        proposer: proposer.github,
        proposer_name: proposer.name,
        outcome: adopted ? "adopted" : "defeated",
        voting_mode: mode,
        votes: deepClone(pr.votes),
        dice_rolls: rolls,
        dice_total: diceTotal,
        score_proposals: [],
        comments: deepClone(pr.comments || []),
        timestamp: new Date().toISOString(),
      };

      this.data.openPr = null;
      state.status = "awaiting_score";
      state.pending_turn = pendingTurn;
      state.last_processed_pr = pr.number;
      return pendingTurn;
    }

    // --- Phase 2: Score Proposals & Unanimous Approval ---

    async proposeScores(newScores, justification) {
      if (!this.currentUser) throw new Error("Please log in first.");
      const state = this.data.state;
      if (state.status !== "awaiting_score" || !state.pending_turn) {
        throw new Error("Game is not currently awaiting score proposals.");
      }
      const players = this.getActivePlayers();
      const author = players.find((p) => p.github.toLowerCase() === this.currentUser.toLowerCase());
      if (!author) throw new Error("Only active players may propose scores.");

      const resolvedScores = {};
      for (const p of players) {
        const val = newScores[p.github];
        if (val === undefined || val === "" || Number.isNaN(Number(val))) {
          resolvedScores[p.github] = p.points;
        } else {
          resolvedScores[p.github] = Math.trunc(Number(val));
        }
      }

      const pt = state.pending_turn;
      pt.score_proposals = pt.score_proposals || [];
      const nextId = pt.score_proposals.reduce((m, sp) => Math.max(m, sp.id), 0) + 1;
      const proposal = {
        id: nextId,
        author: author.github,
        scores: resolvedScores,
        justification: (justification || "").trim(),
        approvals: [author.github],
        timestamp: new Date().toISOString(),
      };
      pt.score_proposals.push(proposal);

      let finalized = null;
      if (proposal.approvals.length >= players.length) {
        finalized = this._finalizeTurn(proposal);
      }
      this._save();
      return { proposal, finalized };
    }

    async approveScoreProposal(proposalId) {
      if (!this.currentUser) throw new Error("Please log in first.");
      const state = this.data.state;
      if (state.status !== "awaiting_score" || !state.pending_turn) {
        throw new Error("Game is not currently awaiting score approval.");
      }
      const players = this.getActivePlayers();
      const voter = players.find((p) => p.github.toLowerCase() === this.currentUser.toLowerCase());
      if (!voter) throw new Error("Only active players may approve scores.");

      const pt = state.pending_turn;
      const proposal = (pt.score_proposals || []).find((sp) => sp.id === Number(proposalId));
      if (!proposal) throw new Error(`Score proposal #${proposalId} not found.`);

      if (!proposal.approvals.some((a) => a.toLowerCase() === voter.github.toLowerCase())) {
        proposal.approvals.push(voter.github);
      }

      let finalized = null;
      const approvedSet = new Set(proposal.approvals.map((a) => a.toLowerCase()));
      if (players.every((p) => approvedSet.has(p.github.toLowerCase()))) {
        finalized = this._finalizeTurn(proposal);
      }
      this._save();
      return { proposal, finalized };
    }

    _finalizeTurn(proposal) {
      const state = this.data.state;
      const pt = state.pending_turn;
      const players = this.getActivePlayers();

      const pointDeltas = {};
      const resultingScores = {};
      for (const p of players) {
        const oldPts = p.points;
        const newPts = Number(proposal.scores[p.github]);
        const diff = newPts - oldPts;
        p.points = newPts;
        resultingScores[p.github] = newPts;
        if (diff !== 0) pointDeltas[p.github] = diff;
      }

      const winPts = Number(state.config.win_points || 100);
      const proposer = players.find((p) => p.github === pt.proposer) || players[0];
      let winner = null;
      if (proposer.points >= winPts) winner = proposer.name;
      else {
        const other = players.find((p) => p.points >= winPts);
        if (other) winner = other.name;
      }

      state.status = winner ? "finished" : "active";
      if (winner) state.winner = winner;

      const entry = {
        turn: pt.turn,
        round: pt.round,
        proposal_number: pt.proposal_number,
        pr_number: pt.pr_number,
        pr_title: pt.pr_title,
        proposer: pt.proposer,
        proposer_name: pt.proposer_name,
        outcome: pt.outcome,
        voting_mode: pt.voting_mode,
        votes: pt.votes,
        dice_rolls: pt.dice_rolls,
        dice_total: pt.dice_total,
        point_deltas: pointDeltas,
        resulting_scores: resultingScores,
        score_proposal_id: proposal.id,
        score_proposal_author: proposal.author,
        score_justification: proposal.justification,
        timestamp: new Date().toISOString(),
      };
      state.history.push(entry);
      state.pending_turn = null;

      const nextIdx = (state.current_turn_index + 1) % players.length;
      state.current_turn_index = nextIdx;
      if (nextIdx === 0) state.round += 1;
      state.turn_number += 1;
      return entry;
    }

    generateReadmePreview() {
      const s = this.data.state;
      const players = this.getActivePlayers();
      const cur = this.getCurrentPlayer();
      const judge = this.getCurrentJudge();
      const imm = this.data.rules.filter((r) => r.mutability === "immutable").sort((a, b) => a.number - b.number);
      const mut = this.data.rules.filter((r) => r.mutability === "mutable").sort((a, b) => a.number - b.number);
      const lines = [
        `# 🎲 ${s.game_name}`,
        "",
        `Status: \`${s.status}\` | Round ${s.round}, Turn ${s.turn_number} | Current Turn: @${cur.github} | Judge: @${judge.github}`,
        "",
        "## Players & Standings",
        ...players.map((p, i) => `${i === s.current_turn_index ? "👉" : "  "} ${p.name} (@${p.github}): ${p.points} pts`),
        "",
        `## Immutable Rules (${imm.length})`,
        ...imm.map((r) => `- **${r.number}.** ${r.one_line}`),
        "",
        `## Mutable Rules (${mut.length})`,
        ...mut.map((r) => `- **${r.number}.** ${r.one_line}`),
      ];
      return lines.join("\n");
    }
  }

  global.MockBackend = MockBackend;
})(window);
