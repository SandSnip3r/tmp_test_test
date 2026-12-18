/* Real GitHub Pages Backend — drives the public GitHub repo via GitHub REST API + PAT */

(function (global) {
  const TOKEN_KEY = "vidya_nomic_gh_token";
  const REPO_KEY = "vidya_nomic_gh_repo";

  function detectDefaultRepo() {
    const saved = localStorage.getItem(REPO_KEY);
    if (saved) return saved;
    const host = window.location.hostname || "";
    const pathParts = (window.location.pathname || "").split("/").filter(Boolean);
    if (host.endsWith(".github.io") && pathParts.length >= 1) {
      const owner = host.replace(/\.github\.io$/, "");
      return `${owner}/${pathParts[0]}`;
    }
    return "";
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  function parseRuleMarkdown(raw) {
    const text = (raw || "").trim();
    const match = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n([\s\S]*)$/);
    if (!match) return { metadata: {}, body: text };
    const metadata = {};
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      metadata[k] = /^\d+$/.test(v) ? Number(v) : v;
    }
    return { metadata, body: match[2].trim() };
  }

  function cleanRationale(body) {
    return (body || "").replace(/^\*\*Action:\*\*[^\n]*\n*/i, "").trim();
  }

  function isHumanComment(comment) {
    if (!comment) return false;
    const userType = comment.user?.type || "";
    const login = (comment.user?.login || "").toLowerCase();
    if (userType === "Bot" || login.endsWith("[bot]")) return false;
    const txt = (comment.body || "").trim();
    if (!txt) return false;
    if (txt.includes("<!-- nomic-")) return false;
    if (/^\/(vote|score|approve-score)\b/i.test(txt)) return false;
    return true;
  }

  class GitHubBackend {
    constructor() {
      this.mode = "github";
      this.repo = detectDefaultRepo();
      this.token = localStorage.getItem(TOKEN_KEY) || "";
      this.currentUser = null;
      this.bundle = null;
    }

    async init() {
      if (this.token) {
        try {
          const me = await this._api("GET", "https://api.github.com/user");
          this.currentUser = me.login;
        } catch (_e) {
          this.token = "";
          this.currentUser = null;
          localStorage.removeItem(TOKEN_KEY);
        }
      }
    }

    setRepo(repoSlug) {
      this.repo = repoSlug.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
      localStorage.setItem(REPO_KEY, this.repo);
    }

    async loginWithToken(token, repoOverride) {
      if (repoOverride) this.setRepo(repoOverride);
      this.token = token.trim();
      const me = await this._api("GET", "https://api.github.com/user");
      this.currentUser = me.login;
      localStorage.setItem(TOKEN_KEY, this.token);
      return me.login;
    }

    logout() {
      this.token = "";
      this.currentUser = null;
      localStorage.removeItem(TOKEN_KEY);
    }

    async _api(method, urlOrPath, body) {
      const url = urlOrPath.startsWith("http")
        ? urlOrPath
        : `https://api.github.com/repos/${this.repo}${urlOrPath}`;
      const headers = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`GitHub API ${res.status}: ${txt.slice(0, 220)}`);
      }
      if (res.status === 204) return null;
      return res.json();
    }

    async loadView() {
      let bundle = null;
      // Prefer live main-branch bundle via GitHub API so players see updates in ~2s
      // instead of waiting ~30-60s for GitHub Pages static rebuilds.
      if (this.repo && this.token) {
        try {
          const liveRes = await fetch(
            `https://api.github.com/repos/${this.repo}/contents/docs/bundle.json?ref=main`,
            {
              cache: "no-store",
              headers: {
                Accept: "application/vnd.github.raw+json",
                Authorization: `Bearer ${this.token}`,
                "X-GitHub-Api-Version": "2022-11-28",
              },
            }
          );
          if (liveRes.ok) bundle = await liveRes.json();
        } catch (_err) {
          // Fall back to static Pages bundle below
        }
      }
      if (!bundle) {
        const res = await fetch(`./bundle.json?t=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) throw new Error("Could not load docs/bundle.json.");
        bundle = await res.json();
      }
      this.bundle = bundle;

      const state = bundle.state;
      const players = state.players.filter((p) => p.active !== false);
      const curPlayer = players[state.current_turn_index % players.length];
      const curJudge = players[(state.current_turn_index - 1 + players.length) % players.length];
      const unanimityRounds = Number(state.config.unanimity_rounds ?? 2);
      const votingMode = state.round <= unanimityRounds ? "unanimous" : "simple_majority";
      const calcRequired = (mode) =>
        mode === "unanimous" ? players.length : Math.floor(players.length / 2) + 1;
      const requiredAyes = calcRequired(votingMode);

      let openPr = null;
      if (this.repo) {
        try {
          const prs = await this._api("GET", "/pulls?state=open&per_page=10");
          const match = prs.find(
            (p) => p.user && p.user.login.toLowerCase() === curPlayer.github.toLowerCase()
          );
          if (match) {
            const [comments, reviews, files] = await Promise.all([
              this._api("GET", `/issues/${match.number}/comments?per_page=100`),
              this._api("GET", `/pulls/${match.number}/reviews?per_page=100`),
              this._api("GET", `/pulls/${match.number}/files?per_page=30`),
            ]);
            const votes = this._tallyFromGitHub(players, match.user.login, reviews, comments);
            const validationComment = comments.find((c) => (c.body || "").includes("<!-- nomic-validation -->"));
            const prMode = (match.labels || []).some((l) => l.name === "requires-unanimity")
              ? "unanimous"
              : votingMode;
            const ruleDiff = await this._extractRuleDiff(files, match.head?.sha, bundle.rules);
            openPr = {
              number: match.number,
              proposal_number: state.next_proposal_number,
              title: match.title,
              rationale: cleanRationale(match.body),
              author: match.user.login,
              ...ruleDiff,
              voting_mode: prMode,
              required_ayes: calcRequired(prMode),
              votes,
              comments: comments
                .filter((c) => isHumanComment(c))
                .map((c) => ({ user: c.user.login, body: c.body, created_at: c.created_at })),
              validationMarkdown: validationComment ? validationComment.body : null,
            };
          }
        } catch (_err) {
          // Unauthenticated rate-limit or unset repo; still render bundle cleanly
        }
      }

      if (state.status === "awaiting_score" && state.pending_turn && this.repo) {
        try {
          const comments = await this._api(
            "GET",
            `/issues/${state.pending_turn.pr_number}/comments?per_page=100`
          );
          state.pending_turn.comments = comments
            .filter((c) => isHumanComment(c))
            .map((c) => ({ user: c.user.login, body: c.body, created_at: c.created_at }));
        } catch (_err) {
          state.pending_turn.comments = state.pending_turn.comments || [];
        }
      }

      return {
        state,
        rules: bundle.rules,
        currentUser: this.currentUser,
        currentPlayer: curPlayer,
        currentJudge: curJudge,
        votingMode,
        requiredAyes,
        openPr,
        repo: this.repo,
      };
    }

    async _fetchRawFile(filePath, ref) {
      const headers = {
        Accept: "application/vnd.github.raw+json",
        "X-GitHub-Api-Version": "2022-11-28",
      };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      const res = await fetch(
        `https://api.github.com/repos/${this.repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`,
        { cache: "no-store", headers }
      );
      if (!res.ok) return "";
      return res.text();
    }

    async _extractRuleDiff(files, headSha, baseRules) {
      const ruleFile = (files || []).find((f) => /^game\/rules\/\d+\.md$/.test(f.filename));
      if (!ruleFile) return { action: "unknown" };
      const numMatch = ruleFile.filename.match(/^game\/rules\/(\d+)\.md$/);
      const num = numMatch ? Number(numMatch[1]) : null;
      const existing = (baseRules || []).find((r) => r.number === num) || null;

      if (ruleFile.status === "removed") {
        return {
          action: "repeal",
          targetNumber: num,
          oldText: existing ? existing.body || existing.one_line : "",
        };
      }

      const raw = headSha ? await this._fetchRawFile(ruleFile.filename, headSha) : "";
      const parsed = parseRuleMarkdown(raw);

      if (ruleFile.status === "added") {
        return {
          action: "enact",
          targetNumber: num,
          newText: parsed.body,
        };
      }

      const oldMut = existing ? existing.mutability : "mutable";
      const newMut = parsed.metadata.mutability || oldMut;
      const oldBody = existing ? existing.body || existing.one_line : "";
      if (oldMut !== newMut && parsed.body.trim() === oldBody.trim()) {
        return {
          action: "transmute",
          targetNumber: num,
          oldMutability: oldMut,
          newMutability: newMut,
          oldText: oldBody,
          newText: parsed.body,
        };
      }
      return {
        action: "amend",
        targetNumber: num,
        oldText: oldBody,
        newText: parsed.body,
      };
    }

    _tallyFromGitHub(players, author, reviews, comments) {
      const events = {};
      for (const p of players) events[p.github.toLowerCase()] = [];
      if (events[author.toLowerCase()]) {
        events[author.toLowerCase()].push(["0000", "aye"]);
      }
      for (const r of reviews) {
        const u = (r.user?.login || "").toLowerCase();
        if (!events[u]) continue;
        if (r.state === "APPROVED") events[u].push([r.submitted_at || "", "aye"]);
        if (r.state === "CHANGES_REQUESTED") events[u].push([r.submitted_at || "", "nay"]);
      }
      for (const c of comments) {
        const u = (c.user?.login || "").toLowerCase();
        if (!events[u]) continue;
        const m = (c.body || "").match(/^\s*\/vote\s+(aye|yes|for|approve|nay|no|against|reject)\b/im);
        if (m) {
          const v = ["aye", "yes", "for", "approve"].includes(m[1].toLowerCase()) ? "aye" : "nay";
          events[u].push([c.created_at || "", v]);
        }
      }
      const votes = {};
      for (const p of players) {
        const ev = events[p.github.toLowerCase()];
        if (ev.length) {
          ev.sort((a, b) => a[0].localeCompare(b[0]));
          votes[p.github] = ev[ev.length - 1][1];
        } else {
          votes[p.github] = "pending";
        }
      }
      return votes;
    }

    async createProposal({ action, targetNumber, title, newText, rationale }) {
      if (!this.token) throw new Error("Log in with your GitHub token first.");
      if (!this.repo) throw new Error("Set your owner/repo in Login settings first.");
      const state = this.bundle.state;
      const propNum = state.next_proposal_number;
      const branch = `proposal-${propNum}-${Date.now().toString(36)}`;

      const mainRef = await this._api("GET", "/git/ref/heads/main");
      await this._api("POST", "/git/refs", {
        ref: `refs/heads/${branch}`,
        sha: mainRef.object.sha,
      });

      const targetRule = targetNumber
        ? this.bundle.rules.find((r) => r.number === Number(targetNumber))
        : null;

      if (action === "enact") {
        const filePath = `game/rules/${propNum}.md`;
        const md = `---\nnumber: ${propNum}\nmutability: mutable\n---\n\n${newText.trim()}\n`;
        await this._api("PUT", `/contents/${filePath}`, {
          message: `Propose Rule ${propNum}`,
          content: utf8ToBase64(md),
          branch,
        });
      } else if (action === "amend" || action === "transmute") {
        if (!targetRule) throw new Error("Select a rule first.");
        const filePath = `game/rules/${targetRule.number}.md`;
        const existing = await this._api("GET", `/contents/${filePath}?ref=${branch}`);
        const nextMut =
          action === "transmute"
            ? targetRule.mutability === "immutable"
              ? "mutable"
              : "immutable"
            : targetRule.mutability;
        const body = action === "transmute" ? targetRule.body : newText.trim();
        const extraMeta = Object.entries(targetRule.metadata || {})
          .filter(([k]) => k !== "number" && k !== "mutability")
          .map(([k, v]) => `${k}: ${v}`)
          .join("\n");
        const metaBlock = extraMeta ? `\n${extraMeta}` : "";
        const md = `---\nnumber: ${targetRule.number}\nmutability: ${nextMut}${metaBlock}\n---\n\n${body}\n`;
        await this._api("PUT", `/contents/${filePath}`, {
          message: `${action === "amend" ? "Amend" : "Transmute"} Rule ${targetRule.number}`,
          content: utf8ToBase64(md),
          sha: existing.sha,
          branch,
        });
      } else if (action === "repeal") {
        if (!targetRule) throw new Error("Select a rule first.");
        const filePath = `game/rules/${targetRule.number}.md`;
        const existing = await this._api("GET", `/contents/${filePath}?ref=${branch}`);
        await this._api("DELETE", `/contents/${filePath}`, {
          message: `Repeal Rule ${targetRule.number}`,
          sha: existing.sha,
          branch,
        });
      }

      const prTitle =
        (title || "").trim() ||
        (action === "enact"
          ? `Proposal ${propNum}: Enact new rule`
          : `Proposal ${propNum}: ${action} Rule ${targetRule.number}`);
      const prBody = `**Action:** ${action}\n\n${(rationale || "").trim()}`;
      return this._api("POST", "/pulls", {
        title: prTitle,
        head: branch,
        base: "main",
        body: prBody,
      });
    }

    async castVote(vote, prNumber) {
      if (!this.token) throw new Error("Log in with your GitHub token first.");
      await this._api("POST", `/issues/${prNumber}/comments`, { body: `/vote ${vote}` });
      return { allVoted: false };
    }

    async addComment(body, prNumber) {
      if (!this.token) throw new Error("Log in with your GitHub token first.");
      await this._api("POST", `/issues/${prNumber}/comments`, { body: body.trim() });
    }

    async proposeScores(newScores, justification, prNumber) {
      if (!this.token) throw new Error("Log in with your GitHub token first.");
      const parts = Object.entries(newScores || {}).map(([gh, val]) => `@${gh} ${Math.trunc(Number(val))}`);
      const cmd = `/score ${parts.join(" ")}${justification ? " | " + justification.trim() : ""}`.trim();
      await this._api("POST", `/issues/${prNumber}/comments`, { body: cmd });
      return { finalized: null };
    }

    async approveScoreProposal(proposalId, prNumber) {
      if (!this.token) throw new Error("Log in with your GitHub token first.");
      await this._api("POST", `/issues/${prNumber}/comments`, { body: `/approve-score ${proposalId}` });
      return { finalized: null };
    }
  }

  global.GitHubBackend = GitHubBackend;
})(window);
