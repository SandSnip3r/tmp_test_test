/* Unified Mobile UI Controller for GitHub Pages + Local Mock Sandbox (2-Step Rule + Score Vote) */

(function () {
  const params = new URLSearchParams(window.location.search);
  const isLocalHost =
    window.location.protocol === "file:" ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
  const useMock = params.get("mock") === "1" || (params.get("mock") !== "0" && isLocalHost);

  const backend = useMock ? new window.MockBackend() : new window.GitHubBackend();
  let currentTab = "play";
  let currentView = null;
  let rulesFilter = "";
  let editingRuleNumber = null;
  let editingRuleText = "";
  let newRuleDraft = "";
  let pendingProposalDraft = null;
  let scoreDraft = null; // { [github]: number } initialized from current player scores
  let scoreDraftTurnKey = null;
  let scoreJustificationDraft = "";
  let autoPollTimer = null;

  const PENDING_CACHE_KEY = "vidya_nomic_pending_v1";
  const PENDING_TTL_MS = 120000;

  function loadPendingCache() {
    try {
      const raw = localStorage.getItem(PENDING_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      const now = Date.now();
      const prune = (obj) => {
        const out = {};
        for (const [k, v] of Object.entries(obj || {})) {
          if (v && now - Number(v.ts || 0) < PENDING_TTL_MS) out[k] = v;
        }
        return out;
      };
      return {
        votes: prune(parsed.votes),
        scoreSubmits: prune(parsed.scoreSubmits),
        scoreApprovals: prune(parsed.scoreApprovals),
      };
    } catch (_e) {
      return { votes: {}, scoreSubmits: {}, scoreApprovals: {} };
    }
  }

  function savePendingCache(cache) {
    try {
      localStorage.setItem(PENDING_CACHE_KEY, JSON.stringify(cache));
    } catch (_e) {
      // Ignore storage quota errors
    }
  }

  function reconcilePendingCache(view) {
    const cache = loadPendingCache();
    let dirty = false;
    const openPrNum = view.openPr ? String(view.openPr.number) : null;
    for (const key of Object.keys(cache.votes)) {
      const prNum = key.split(":")[0];
      if (prNum !== openPrNum) {
        delete cache.votes[key];
        dirty = true;
      }
    }

    const pt = view.state.status === "awaiting_score" ? view.state.pending_turn : null;
    const ptPrNum = pt ? String(pt.pr_number) : null;
    const ptProposals = pt ? pt.score_proposals || [] : [];

    for (const prNum of Object.keys(cache.scoreSubmits)) {
      if (prNum !== ptPrNum || ptProposals.length > Number(cache.scoreSubmits[prNum].countBefore || 0)) {
        delete cache.scoreSubmits[prNum];
        dirty = true;
      }
    }

    for (const key of Object.keys(cache.scoreApprovals)) {
      const [prNum, propIdStr, userLower] = key.split(":");
      const prop = ptProposals.find((p) => String(p.id) === propIdStr);
      const alreadyRecorded =
        prop && (prop.approvals || []).some((a) => a.toLowerCase() === userLower);
      if (prNum !== ptPrNum || alreadyRecorded) {
        delete cache.scoreApprovals[key];
        dirty = true;
      }
    }

    if (dirty) savePendingCache(cache);
    return cache;
  }

  function hasActivePendingWork(view, cache) {
    if (useMock) return false;
    if (view.openPr) {
      const players = view.state.players.filter((p) => p.active !== false);
      const prNum = view.openPr.number;
      const allVoted = players.every((p) => {
        const cached = cache.votes[`${prNum}:${p.github.toLowerCase()}`];
        const v = cached ? cached.vote : view.openPr.votes[p.github];
        return v === "aye" || v === "nay";
      });
      if (allVoted) return true;
    }
    if (Object.keys(cache.scoreSubmits).length > 0) return true;
    if (Object.keys(cache.scoreApprovals).length > 0) return true;
    return false;
  }

  function scheduleAutoPoll(shouldPoll) {
    clearTimeout(autoPollTimer);
    autoPollTimer = null;
    if (shouldPoll) {
      autoPollTimer = setTimeout(() => {
        refresh(true);
      }, 4000);
    }
  }

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatRuleBodyHtml(rule) {
    const raw = (rule.body || rule.one_line || "").trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const hasList = lines.some((l) => /^([-*]|\d+\.)\s+/.test(l));
    if (!hasList) {
      return esc(rule.one_line || raw);
    }
    const parts = [];
    let listType = null; // "ol" | "ul"
    let listItems = [];
    const flushList = () => {
      if (listItems.length && listType) {
        parts.push(
          `<${listType} class="rule-bullets">${listItems.map((it) => `<li>${esc(it)}</li>`).join("")}</${listType}>`
        );
        listItems = [];
        listType = null;
      }
    };
    for (const line of lines) {
      const olMatch = line.match(/^\d+\.\s+(.*)$/);
      const ulMatch = line.match(/^[-*]\s+(.*)$/);
      if (olMatch) {
        if (listType && listType !== "ol") flushList();
        listType = "ol";
        listItems.push(olMatch[1]);
      } else if (ulMatch) {
        if (listType && listType !== "ul") flushList();
        listType = "ul";
        listItems.push(ulMatch[1]);
      } else {
        flushList();
        parts.push(`<span>${esc(line)}</span>`);
      }
    }
    flushList();
    return parts.join("");
  }

  function getRuleInactiveLabel(rule, state) {
    const meta = rule.metadata || {};
    const round = Number(state.round || 1);
    if (meta.active_rounds_max !== undefined && round > Number(meta.active_rounds_max)) {
      return `Inactive (Rounds 1–${meta.active_rounds_max})`;
    }
    if (meta.active_rounds_min !== undefined && round < Number(meta.active_rounds_min)) {
      return `Starts Round ${meta.active_rounds_min}`;
    }
    return null;
  }

  let toastTimer = null;
  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
  }

  function setTab(tab) {
    currentTab = tab;
    for (const t of ["play", "history"]) {
      $(`tab-${t}`).classList.toggle("hidden", t !== tab);
    }
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tab);
    });
    render();
  }

  async function refresh(silent = false) {
    try {
      currentView = await backend.loadView();
      const cache = reconcilePendingCache(currentView);
      syncScoreDraft();
      render();
      scheduleAutoPoll(hasActivePendingWork(currentView, cache));
    } catch (err) {
      if (!silent) toast(`Error: ${err.message}`);
    }
  }

  function syncScoreDraft() {
    const { state } = currentView;
    if (state.status !== "awaiting_score" || !state.pending_turn) {
      scoreDraft = null;
      scoreDraftTurnKey = null;
      scoreJustificationDraft = "";
      return;
    }
    const key = `${state.pending_turn.turn}:${state.pending_turn.pr_number}`;
    if (scoreDraftTurnKey !== key || !scoreDraft) {
      scoreDraftTurnKey = key;
      scoreDraft = {};
      for (const p of state.players) {
        if (p.active !== false) scoreDraft[p.github] = Number(p.points);
      }
      scoreJustificationDraft = "";
    }
  }

  function isMyTurnToPropose() {
    const { state, currentUser, currentPlayer, openPr } = currentView;
    return (
      state.status !== "finished" &&
      state.status !== "awaiting_score" &&
      !openPr &&
      Boolean(currentUser) &&
      currentUser.toLowerCase() === currentPlayer.github.toLowerCase()
    );
  }

  function renderHeader() {
    const { state, currentUser } = currentView;
    $("game-title").textContent = state.game_name || "Vidya Nomic";
    $("game-subtitle").textContent = `Round ${state.round} • Turn ${state.turn_number}`;

    const loginBtn = $("btn-login");
    if (currentUser) {
      loginBtn.textContent = `👤 @${currentUser}`;
      loginBtn.className = "btn btn-ghost btn-sm";
    } else {
      loginBtn.textContent = "🔑 Log in";
      loginBtn.className = "btn btn-primary btn-sm";
    }

    if (useMock) {
      $("mock-banner").classList.remove("hidden");
      const pills = state.players
        .map((p) => {
          const active = currentUser === p.github ? "active" : "";
          const roleIcon = currentView.currentPlayer?.github === p.github ? "👉 " : "";
          return `<button class="pill-btn ${active}" data-switch-user="${esc(p.github)}" type="button">${roleIcon}${esc(p.name)}</button>`;
        })
        .join(" ");
      $("mock-player-pills").innerHTML =
        pills +
        ` <button class="pill-btn ${!currentUser ? "active" : ""}" data-switch-user="" type="button">Guest</button>`;
      $("mock-player-pills").querySelectorAll("[data-switch-user]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const gh = btn.dataset.switchUser;
          editingRuleNumber = null;
          editingRuleText = "";
          if (gh) backend.switchUser(gh);
          else backend.logout();
          await refresh();
          toast(gh ? `Now acting as @${gh}` : "Switched to Guest (logged out)");
        });
      });
    }
  }

  function renderPlayTab() {
    const { state, currentUser, currentPlayer, currentJudge, openPr, rules } = currentView;
    const winPts = Number(state.config.win_points || 100);
    const canPropose = isMyTurnToPropose();

    const blocks = [];

    if (state.status === "finished") {
      blocks.push(`
        <div class="alert alert-green">
          <strong>🏆 Game Over!</strong> <strong>${esc(state.winner)}</strong> reached ${winPts} points and won the game!
        </div>
      `);
    }

    // Step 2: Score Proposals & Unanimous Approval Card
    if (state.status === "awaiting_score" && state.pending_turn) {
      blocks.push(renderScoreVoteCard(state, currentUser));
    }

    // Step 1: Active Rule Proposal PR Card
    if (openPr && state.status !== "finished") {
      blocks.push(renderOpenPrCard(openPr, state, currentUser));
    }

    // Standings Card
    const standingsHtml = state.players
      .filter((p) => p.active !== false)
      .map((p, idx) => {
        const isTurn = idx === state.current_turn_index && state.status !== "finished";
        const isJudge = p.github === currentJudge.github && state.status !== "finished";
        const pct = Math.max(0, Math.min(100, Math.round((p.points / winPts) * 100)));
        return `
          <div class="player-row ${isTurn ? "is-turn" : ""}">
            <div class="player-info">
              <div class="player-name">
                ${isTurn ? "👉 " : ""}${esc(p.name)}
                ${isTurn ? '<span class="badge badge-purple">Turn</span>' : ""}
                ${isJudge ? '<span class="badge badge-amber">⚖️ Judge</span>' : ""}
                ${currentUser === p.github ? '<span class="badge badge-green">You</span>' : ""}
              </div>
              <div class="player-handle">@${esc(p.github)}</div>
            </div>
            <div class="player-score">
              <div class="pts">${p.points} <span style="font-size:12px;color:var(--text-muted);font-weight:500;">/ ${winPts}</span></div>
              <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
            </div>
          </div>
        `;
      })
      .join("");

    const activePlayers = state.players.filter((p) => p.active !== false);
    const reqAyes = currentView.requiredAyes ?? activePlayers.length;

    blocks.push(`
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">🏅 Players &amp; Standings</h2>
          <span class="badge badge-purple">Votes to pass: ${reqAyes} / ${activePlayers.length}</span>
        </div>
        ${standingsHtml}
      </section>
    `);

    // Unified Interactive Ruleset
    blocks.push(renderUnifiedRulesSection(rules, canPropose, state, currentUser, currentPlayer));

    $("tab-play").innerHTML = blocks.join("");
    bindPlayEvents();
  }

  function renderScoreVoteCard(state, currentUser) {
    const pt = state.pending_turn;
    const players = state.players.filter((p) => p.active !== false);
    const isPlayer = currentUser && players.some((p) => p.github.toLowerCase() === currentUser.toLowerCase());
    const rollsStr = (pt.dice_rolls || []).join(" + ");
    const outcomeBadge =
      pt.outcome === "adopted"
        ? '<span class="badge badge-green">✅ Adopted</span>'
        : '<span class="badge badge-red">❌ Defeated</span>';

    const cache = loadPendingCache();
    const proposals = pt.score_proposals || [];
    const scoreSubmitPending = Boolean(cache.scoreSubmits[String(pt.pr_number)]);
    let unanimousPending = false;

    const proposalsHtml = proposals.length
      ? proposals
          .map((sp) => {
            const approvedSet = new Set((sp.approvals || []).map((a) => a.toLowerCase()));
            const approvalKey = currentUser
              ? `${pt.pr_number}:${sp.id}:${currentUser.toLowerCase()}`
              : null;
            const iPendingApprove = Boolean(approvalKey && cache.scoreApprovals[approvalKey]);
            if (iPendingApprove) approvedSet.add(currentUser.toLowerCase());
            if (iPendingApprove && approvedSet.size >= players.length) unanimousPending = true;
            const iApproved = currentUser && approvedSet.has(currentUser.toLowerCase());
            const scoreLines = players
              .map((p) => {
                const oldPts = Number(p.points);
                const newPts = Number(sp.scores[p.github]);
                const diff = newPts - oldPts;
                const diffStr =
                  diff > 0
                    ? ` <span style="color:var(--green);">(+${diff})</span>`
                    : diff < 0
                    ? ` <span style="color:var(--red);">(${diff})</span>`
                    : "";
                return `<li><strong>${esc(p.name)}</strong>: ${oldPts} → <strong>${newPts}</strong>${diffStr}</li>`;
              })
              .join("");

            const approversStr = (sp.approvals || []).map((a) => `@${a}`).join(", ");
            const approveAction = isPlayer
              ? iPendingApprove
                ? `<span class="badge badge-amber">⏳ Approval submitted…</span>`
                : iApproved
                ? `<span class="badge badge-green">✓ You Approved</span>`
                : `<button class="btn btn-green btn-sm" type="button" data-approve-score="${sp.id}">👍 Approve Proposal #${sp.id}</button>`
              : "";

            return `
              <div class="score-proposal-box">
                <div class="card-header" style="margin-bottom:6px;">
                  <div>
                    <strong>Score Proposal #${sp.id}</strong>
                    <span style="font-size:12px;color:var(--text-muted);">by @${esc(sp.author)}</span>
                  </div>
                  <span class="badge badge-purple">${sp.approvals.length} / ${players.length} approved</span>
                </div>
                <ul style="margin:0 0 8px 18px;padding:0;font-size:13px;">${scoreLines}</ul>
                ${
                  sp.justification
                    ? `<div style="font-size:12.5px;color:var(--text-muted);margin-bottom:8px;"><em>"${esc(sp.justification)}"</em></div>`
                    : ""
                }
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <span style="font-size:12px;color:var(--text-muted);">Approved by: ${esc(approversStr)}</span>
                  ${approveAction}
                </div>
              </div>
            `;
          })
          .join("")
      : `<p style="font-size:13px;color:var(--text-muted);margin:0 0 12px;">No score proposals yet. Propose the new scores below to start Step 2 voting!</p>`;

    const scoreInputsHtml = isPlayer
      ? `
        <div class="new-rule-composer" style="margin-top:12px;">
          <div style="font-size:13px;font-weight:700;margin-bottom:8px;">
            ✍️ Propose New Scores <span style="font-size:12px;font-weight:400;color:var(--text-muted);">(auto-approves your own proposal)</span>
          </div>
          ${players
            .map((p) => {
              const cur = Number(p.points);
              const val = Number(scoreDraft?.[p.github] ?? cur);
              const diff = val - cur;
              const diffLabel =
                diff > 0
                  ? `<span style="color:var(--green);">+${diff}</span>`
                  : diff < 0
                  ? `<span style="color:var(--red);">${diff}</span>`
                  : `<span style="color:var(--text-muted);">no change</span>`;
              return `
                <div class="judge-row">
                  <div>
                    <div style="font-weight:700;font-size:14px;">${esc(p.name)} <span style="color:var(--text-muted);font-weight:400;">(@${esc(p.github)})</span></div>
                    <div style="font-size:12px;color:var(--text-muted);">Current: ${cur} → New: <strong style="color:#fff;">${val}</strong> (${diffLabel})</div>
                  </div>
                  <div class="stepper">
                    <button type="button" data-score-step="${esc(p.github)}" data-step="-1">−</button>
                    <input type="number" data-score-input="${esc(p.github)}" value="${val}" />
                    <button type="button" data-score-step="${esc(p.github)}" data-step="1">+</button>
                  </div>
                </div>
              `;
            })
            .join("")}
          <div class="field" style="margin-top:8px;">
            <label for="score-justification">Justification (optional)</label>
            <input id="score-justification" type="text" value="${esc(scoreJustificationDraft)}" placeholder="e.g., Rolled ${esc(rollsStr)}, added to ${esc(pt.proposer_name)}'s score" />
          </div>
          <button id="btn-propose-scores" class="btn btn-primary" style="width:100%;" type="button" ${scoreSubmitPending || unanimousPending ? "disabled" : ""}>
            ${scoreSubmitPending ? "⏳ Submitting Score Proposal…" : "🧮 Submit Score Proposal"}
          </button>
        </div>
      `
      : `<p style="font-size:12.5px;color:var(--text-muted);margin-top:8px;">Log in as an active player to propose or approve scores.</p>`;

    const pendingScoreBanner = unanimousPending
      ? `<div class="alert alert-green" style="margin-bottom:12px;">⏳ Unanimous approval submitted — updating scores &amp; advancing turn…</div>`
      : scoreSubmitPending
      ? `<div class="alert alert-purple" style="margin-bottom:12px;">⏳ Submitting your score proposal — refreshing automatically…</div>`
      : "";

    const commentsHtml = (pt.comments || [])
      .map(
        (c) => `
          <div class="comment">
            <div class="comment-meta"><strong>@${esc(c.user)}</strong></div>
            <div>${esc(c.body)}</div>
          </div>
        `
      )
      .join("");

    return `
      <section class="card" style="border-color:var(--amber);">
        <div class="card-header">
          <h2 class="card-title">🧮 Step 2: Agree on New Scores</h2>
          ${outcomeBadge}
        </div>
        <div class="alert alert-amber" style="margin-bottom:12px;">
          <strong>Proposal #${pt.proposal_number}</strong> (${esc(pt.pr_title)}) by <code>@${esc(pt.proposer)}</code> finished voting and rolled 🎲 <strong>${esc(rollsStr)}</strong>.
          The first score proposal to receive <strong>unanimous approval</strong> (${players.length}/${players.length}) will be applied and advance the turn.
        </div>

        ${pendingScoreBanner}
        ${proposalsHtml}
        ${scoreInputsHtml}

        ${
          commentsHtml || currentUser
            ? `
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);">
            <div style="font-size:12px;font-weight:700;color:var(--text-muted);margin-bottom:6px;">TURN DISCUSSION</div>
            <div class="comment-list">${commentsHtml}</div>
            ${
              currentUser
                ? `
              <div style="display:flex;gap:8px;margin-top:10px;">
                <input id="turn-comment-input" type="text" placeholder="Discuss score interpretation…" />
                <button id="btn-turn-comment" class="btn btn-ghost btn-sm" type="button">Send</button>
              </div>
            `
                : ""
            }
          </div>
        `
            : ""
        }
      </section>
    `;
  }

  function renderUnifiedRulesSection(rules, canPropose, state, currentUser, currentPlayer) {
    const q = rulesFilter.trim().toLowerCase();
    const filtered = rules.filter(
      (r) => !q || String(r.number).includes(q) || r.one_line.toLowerCase().includes(q)
    );
    const imm = filtered.filter((r) => r.mutability === "immutable");
    const mut = filtered.filter((r) => r.mutability === "mutable");

    const turnBanner = canPropose
      ? `
        <div class="alert alert-green" style="margin-bottom:12px;">
          <strong>✍️ It's your turn!</strong> Edit, remove, or change mutability on any rule below, or write a new rule at the bottom.
        </div>
      `
      : state.status === "active" && !currentView.openPr
      ? `
        <p style="font-size:13px;color:var(--text-muted);margin:0 0 12px;">
          Waiting for <strong>${esc(currentPlayer.name)}</strong> (<code>@${esc(currentPlayer.github)}</code>) to propose a rule-change.
          ${!currentUser ? "Log in with your token to vote or take your turn." : ""}
        </p>
      `
      : "";

    const renderRuleRow = (r) => {
      const prev = r.metadata?.previous_number
        ? ` <span style="color:var(--text-muted);font-size:12px;">(formerly ${r.metadata.previous_number})</span>`
        : "";
      const inactiveLabel = getRuleInactiveLabel(r, state);
      const inactiveBadge = inactiveLabel
        ? ` <span class="badge badge-muted" style="margin-left:6px;vertical-align:middle;">${esc(inactiveLabel)}</span>`
        : "";

      const isEditing = canPropose && editingRuleNumber === r.number;

      let actionsHtml = "";
      if (canPropose && !isEditing) {
        if (r.mutability === "immutable") {
          actionsHtml = `
            <div class="rule-actions">
              <button class="rule-action-btn" type="button" data-rule-transmute="${r.number}" title="Propose making this rule mutable">⇄ Mutable</button>
            </div>
          `;
        } else {
          actionsHtml = `
            <div class="rule-actions">
              <button class="rule-action-btn" type="button" data-rule-edit="${r.number}" title="Edit this rule">✏️ Edit</button>
              <button class="rule-action-btn" type="button" data-rule-transmute="${r.number}" title="Propose making this rule immutable">🔒 Immutable</button>
              <button class="rule-action-btn danger" type="button" data-rule-remove="${r.number}" title="Propose removing this rule">🗑️ Remove</button>
            </div>
          `;
        }
      }

      const inlineEditorHtml = isEditing
        ? `
          <div class="inline-edit-box">
            <label style="font-size:12px;color:var(--text-muted);font-weight:600;">Editing Rule ${r.number}</label>
            <textarea id="inline-edit-textarea">${esc(editingRuleText)}</textarea>
            <div class="btn-row">
              <button id="btn-inline-cancel" class="btn btn-ghost btn-sm" type="button">Cancel</button>
              <button id="btn-inline-submit" class="btn btn-primary btn-sm" type="button">Submit…</button>
            </div>
          </div>
        `
        : "";

      return `
        <div class="rule-item ${inactiveLabel ? "is-inactive" : ""}">
          <div class="rule-item-main">
            <div class="rule-text">
              <span class="rule-num">${r.number}.</span>${prev} ${formatRuleBodyHtml(r)}${inactiveBadge}
            </div>
            ${actionsHtml}
          </div>
          ${inlineEditorHtml}
        </div>
      `;
    };

    const newRuleComposerHtml = canPropose
      ? `
        <div class="new-rule-composer">
          <div class="field" style="margin-bottom:8px;">
            <label for="new-rule-textarea">➕ Add a New Mutable Rule</label>
            <textarea id="new-rule-textarea" placeholder="Write the exact text of your new rule…">${esc(newRuleDraft)}</textarea>
          </div>
          <button id="btn-new-rule-submit" class="btn btn-primary" style="width:100%;" type="button">
            Submit New Rule…
          </button>
        </div>
      `
      : "";

    return `
      <section class="card" id="rules-section">
        <div class="card-header">
          <h2 class="card-title">📜 Ruleset</h2>
        </div>
        ${turnBanner}
        <div class="field">
          <input id="rules-search" type="text" placeholder="Filter rules by number or keyword…" value="${esc(rulesFilter)}" />
        </div>

        <h3 style="font-size:13.5px;color:var(--text-muted);margin:14px 0 6px;text-transform:uppercase;letter-spacing:.04em;">
          🔒 Immutable Rules
        </h3>
        <div>${imm.length ? imm.map(renderRuleRow).join("") : '<p style="color:var(--text-muted);font-size:13px;">No matching rules.</p>'}</div>

        <h3 style="font-size:13.5px;color:var(--text-muted);margin:18px 0 6px;text-transform:uppercase;letter-spacing:.04em;">
          ✏️ Mutable Rules
        </h3>
        <div>${mut.length ? mut.map(renderRuleRow).join("") : '<p style="color:var(--text-muted);font-size:13px;">No matching rules.</p>'}</div>

        ${newRuleComposerHtml}
      </section>
    `;
  }

  function renderOpenPrCard(pr, state, currentUser) {
    const activePlayers = state.players.filter((p) => p.active !== false);
    const renumberOnEdit = Boolean(state.config.auto_renumber_on_amend);
    const editedNum = renumberOnEdit ? pr.proposal_number : pr.targetNumber;

    let diffHtml = "";
    if (pr.action === "enact") {
      diffHtml = `<div class="diff-box"><div class="diff-new">+ New Rule ${pr.proposal_number} (mutable): ${esc(pr.newText)}</div></div>`;
    } else if (pr.action === "repeal") {
      diffHtml = `<div class="diff-box"><div class="diff-old">− Remove Rule ${pr.targetNumber}: ${esc(pr.oldText)}</div></div>`;
    } else if (pr.action === "amend") {
      diffHtml = `<div class="diff-box"><div class="diff-old">− Rule ${pr.targetNumber}: ${esc(pr.oldText)}</div><div class="diff-new">+ Rule ${editedNum}: ${esc(pr.newText)}</div></div>`;
    } else if (pr.action === "transmute") {
      diffHtml = `<div class="diff-box"><div class="diff-old">− Rule ${pr.targetNumber} (${esc(pr.oldMutability)})</div><div class="diff-new">+ Rule ${editedNum} (${esc(pr.newMutability)}): ${esc(pr.newText)}</div></div>`;
    }

    const rationaleHtml = pr.rationale
      ? `<p style="margin:0 0 10px;font-size:13.5px;"><em>${esc(pr.rationale)}</em></p>`
      : "";

    const cache = loadPendingCache();
    const effectiveVotes = { ...pr.votes };
    for (const p of activePlayers) {
      const cached = cache.votes[`${pr.number}:${p.github.toLowerCase()}`];
      if (cached) effectiveVotes[p.github] = cached.vote;
    }

    const ayesCount = activePlayers.filter((p) => effectiveVotes[p.github] === "aye").length;
    const allVoted = activePlayers.every(
      (p) => effectiveVotes[p.github] === "aye" || effectiveVotes[p.github] === "nay"
    );
    const reqAyes = pr.required_ayes ?? activePlayers.length;

    const voteRows = activePlayers
      .map((p) => {
        const v = effectiveVotes[p.github] || "pending";
        const badge =
          v === "aye"
            ? '<span class="badge badge-green">👍 Aye</span>'
            : v === "nay"
            ? '<span class="badge badge-red">👎 Nay</span>'
            : '<span class="badge badge-muted">⏳ Pending</span>';
        return `<tr><td><strong>${esc(p.name)}</strong> <span style="color:var(--text-muted);">@${esc(p.github)}</span></td><td>${badge}</td></tr>`;
      })
      .join("");

    const myVote = currentUser
      ? effectiveVotes[
          activePlayers.find((p) => p.github.toLowerCase() === currentUser.toLowerCase())?.github || currentUser
        ]
      : null;
    const isPlayer = currentUser && activePlayers.some((p) => p.github.toLowerCase() === currentUser.toLowerCase());

    const resolvingBanner = allVoted
      ? `<div class="alert alert-amber" style="margin-top:12px;">⏳ All players have voted — resolving proposal &amp; rolling the die…</div>`
      : "";

    const voteButtons = isPlayer
      ? `
        ${resolvingBanner}
        <div class="btn-row" style="margin-top:12px;">
          <button id="btn-vote-aye" class="btn btn-green" style="flex:1;" type="button" ${allVoted || myVote === "aye" ? "disabled" : ""}>
            ${myVote === "aye" ? "✓ Voted Aye" : "👍 Vote Aye"}
          </button>
          <button id="btn-vote-nay" class="btn btn-red" style="flex:1;" type="button" ${allVoted || myVote === "nay" ? "disabled" : ""}>
            ${myVote === "nay" ? "✓ Voted Nay" : "👎 Vote Nay"}
          </button>
        </div>
      `
      : `${resolvingBanner}<p style="font-size:12.5px;color:var(--text-muted);margin-top:10px;">Log in as an active player to vote.</p>`;

    const commentsHtml = (pr.comments || [])
      .map(
        (c) => `
          <div class="comment">
            <div class="comment-meta"><strong>@${esc(c.user)}</strong></div>
            <div>${esc(c.body)}</div>
          </div>
        `
      )
      .join("");

    return `
      <section class="card" style="border-color:var(--accent);">
        <div class="card-header">
          <h2 class="card-title">🗳️ Step 1: ${esc(pr.title)}</h2>
          <span class="badge badge-purple">Needs ${reqAyes} / ${activePlayers.length} Aye</span>
        </div>
        <p style="margin:0 0 10px;font-size:13px;color:var(--text-muted);">
          Proposed by <strong>@${esc(pr.author)}</strong> • <strong>${ayesCount} of ${reqAyes}</strong> Aye votes needed to pass (all ${activePlayers.length} players must vote).
        </p>
        ${rationaleHtml}
        ${diffHtml}
        <div class="table-wrap" style="margin-top:12px;">
          <table>
            <thead><tr><th>Voter</th><th>Vote</th></tr></thead>
            <tbody>${voteRows}</tbody>
          </table>
        </div>
        ${voteButtons}
        <div class="comment-list">${commentsHtml}</div>
        ${
          currentUser
            ? `
          <div style="display:flex;gap:8px;margin-top:10px;">
            <input id="pr-comment-input" type="text" placeholder="Add debate comment…" />
            <button id="btn-post-comment" class="btn btn-ghost btn-sm" type="button">Send</button>
          </div>
        `
            : ""
        }
      </section>
    `;
  }

  function openProposalDialog(draft) {
    pendingProposalDraft = draft;
    const propNum = currentView.state.next_proposal_number;
    let headerLabel = "🚀 Submit Proposal";
    let previewHtml = "";
    let defaultTitle = "";

    if (draft.action === "enact") {
      headerLabel = `➕ Propose New Rule #${propNum}`;
      previewHtml = `<div class="diff-box"><div class="diff-new">+ ${esc(draft.newText)}</div></div>`;
      defaultTitle = `Add Rule ${propNum}`;
    } else if (draft.action === "amend") {
      headerLabel = `✏️ Propose Amendment to Rule ${draft.targetNumber}`;
      previewHtml = `<div class="diff-box"><div class="diff-old">− ${esc(draft.oldText)}</div><div class="diff-new">+ ${esc(draft.newText)}</div></div>`;
      defaultTitle = `Amend Rule ${draft.targetNumber}`;
    } else if (draft.action === "repeal") {
      headerLabel = `🗑️ Propose Removing Rule ${draft.targetNumber}`;
      previewHtml = `<div class="diff-box"><div class="diff-old">− Rule ${draft.targetNumber}: ${esc(draft.oldText)}</div></div>`;
      defaultTitle = `Remove Rule ${draft.targetNumber}`;
    } else if (draft.action === "transmute") {
      headerLabel = `⇄ Propose Transmuting Rule ${draft.targetNumber}`;
      previewHtml = `<div class="diff-box"><div class="diff-old">− Rule ${draft.targetNumber} (${esc(draft.oldMutability)})</div><div class="diff-new">+ Rule ${draft.targetNumber} → ${esc(draft.newMutability)}</div></div>`;
      defaultTitle = `Make Rule ${draft.targetNumber} ${draft.newMutability}`;
    }

    $("proposal-modal-title").textContent = headerLabel;
    $("proposal-modal-preview").innerHTML = previewHtml;
    $("modal-prop-title").value = defaultTitle;
    $("modal-prop-rationale").value = "";
    $("btn-confirm-proposal").disabled = false;
    $("proposal-modal").classList.remove("hidden");
    $("modal-prop-title").focus();
    $("modal-prop-title").select();
  }

  function closeProposalDialog() {
    pendingProposalDraft = null;
    $("proposal-modal").classList.add("hidden");
  }

  function renderHistoryTab() {
    const history = [...(currentView.state.history || [])].reverse();
    if (!history.length) {
      $("tab-history").innerHTML = `
        <section class="card">
          <h2 class="card-title">🕰️ Turn History</h2>
          <p style="color:var(--text-muted);font-size:13.5px;margin:10px 0 0;">No completed turns yet.</p>
        </section>
      `;
      return;
    }

    const cards = history
      .map((h) => {
        const deltas =
          Object.entries(h.point_deltas || {})
            .map(([u, d]) => `<code>@${esc(u)}</code> ${d > 0 ? "+" : ""}${d}`)
            .join(", ") || "none";
        const votes = Object.entries(h.votes || {})
          .map(([u, v]) => `@${u}: ${v === "aye" ? "👍" : v === "nay" ? "👎" : "❓"}`)
          .join(" • ");
        const scoreNote = h.score_proposal_author
          ? `<div style="font-size:12.5px;color:#86efac;margin-top:6px;">🧮 Scores proposed by @${esc(h.score_proposal_author)}${h.score_justification ? `: "${esc(h.score_justification)}"` : ""}</div>`
          : "";
        return `
          <section class="card">
            <div class="card-header">
              <h3 class="card-title">Turn ${h.turn} • Proposal #${h.proposal_number}</h3>
              <span class="badge ${h.outcome === "adopted" ? "badge-green" : "badge-red"}">
                ${h.outcome === "adopted" ? "✅ Adopted" : "❌ Defeated"}
              </span>
            </div>
            <div style="font-weight:600;font-size:14px;margin-bottom:4px;">${esc(h.pr_title)}</div>
            <div style="font-size:12.5px;color:var(--text-muted);">
              By @${esc(h.proposer)} • 🎲 Rolled <strong>${esc((h.dice_rolls || []).join("+"))}</strong> • Deltas: ${deltas}
            </div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:4px;">Rule Votes: ${esc(votes)}</div>
            ${scoreNote}
          </section>
        `;
      })
      .join("");

    $("tab-history").innerHTML = cards;
  }

  function bindPlayEvents() {
    // Rules search filter
    const searchInput = $("rules-search");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        rulesFilter = e.target.value;
        renderPlayTab();
        const inp = $("rules-search");
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      });
    }

    // Inline rule Edit buttons
    document.querySelectorAll("[data-rule-edit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const num = Number(btn.dataset.ruleEdit);
        const rule = currentView.rules.find((r) => r.number === num);
        if (!rule) return;
        editingRuleNumber = num;
        editingRuleText = rule.body || rule.one_line;
        renderPlayTab();
        const ta = $("inline-edit-textarea");
        if (ta) ta.focus();
      });
    });

    const inlineTa = $("inline-edit-textarea");
    if (inlineTa) {
      inlineTa.addEventListener("input", (e) => {
        editingRuleText = e.target.value;
      });
    }

    const inlineCancel = $("btn-inline-cancel");
    if (inlineCancel) {
      inlineCancel.addEventListener("click", () => {
        editingRuleNumber = null;
        editingRuleText = "";
        renderPlayTab();
      });
    }

    const inlineSubmit = $("btn-inline-submit");
    if (inlineSubmit) {
      inlineSubmit.addEventListener("click", () => {
        const rule = currentView.rules.find((r) => r.number === editingRuleNumber);
        if (!rule) return;
        const text = ($("inline-edit-textarea")?.value || "").trim();
        if (!text) {
          toast("Rule text cannot be empty.");
          return;
        }
        if (text === (rule.body || rule.one_line).trim()) {
          toast("No changes detected in rule text.");
          return;
        }
        openProposalDialog({
          action: "amend",
          targetNumber: rule.number,
          oldText: rule.one_line,
          newText: text,
        });
      });
    }

    // Inline rule Remove buttons
    document.querySelectorAll("[data-rule-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const num = Number(btn.dataset.ruleRemove);
        const rule = currentView.rules.find((r) => r.number === num);
        if (!rule) return;
        openProposalDialog({
          action: "repeal",
          targetNumber: rule.number,
          oldText: rule.one_line,
        });
      });
    });

    // Inline rule Transmute buttons
    document.querySelectorAll("[data-rule-transmute]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const num = Number(btn.dataset.ruleTransmute);
        const rule = currentView.rules.find((r) => r.number === num);
        if (!rule) return;
        openProposalDialog({
          action: "transmute",
          targetNumber: rule.number,
          oldText: rule.one_line,
          oldMutability: rule.mutability,
          newMutability: rule.mutability === "immutable" ? "mutable" : "immutable",
        });
      });
    });

    // Bottom New Rule composer
    const newRuleTa = $("new-rule-textarea");
    if (newRuleTa) {
      newRuleTa.addEventListener("input", (e) => {
        newRuleDraft = e.target.value;
      });
    }
    const newRuleSubmit = $("btn-new-rule-submit");
    if (newRuleSubmit) {
      newRuleSubmit.addEventListener("click", () => {
        const text = ($("new-rule-textarea")?.value || "").trim();
        if (!text) {
          toast("Write your new rule text first.");
          return;
        }
        openProposalDialog({
          action: "enact",
          targetNumber: null,
          newText: text,
        });
      });
    }

    // Step 1 Rule Voting
    const voteAye = $("btn-vote-aye");
    const voteNay = $("btn-vote-nay");
    const handleVote = async (v) => {
      const prNum = currentView.openPr.number;
      const user = currentView.currentUser;
      const cache = loadPendingCache();
      if (user && !useMock) {
        cache.votes[`${prNum}:${user.toLowerCase()}`] = { vote: v, ts: Date.now() };
        savePendingCache(cache);
        renderPlayTab();
      }
      try {
        const res = await backend.castVote(v, prNum);
        await refresh();
        if (res.pendingTurn) {
          toast(`🎲 Rule vote ${res.pendingTurn.outcome}! Rolled ${res.pendingTurn.dice_total} — Step 2 score vote open.`);
        } else {
          toast(`Vote recorded: ${v.toUpperCase()}`);
        }
      } catch (err) {
        if (user && !useMock) {
          const rollback = loadPendingCache();
          delete rollback.votes[`${prNum}:${user.toLowerCase()}`];
          savePendingCache(rollback);
          renderPlayTab();
        }
        toast(`Error: ${err.message}`);
      }
    };
    if (voteAye) voteAye.addEventListener("click", () => handleVote("aye"));
    if (voteNay) voteNay.addEventListener("click", () => handleVote("nay"));

    // Step 1 PR comments
    const postCommentBtn = $("btn-post-comment");
    if (postCommentBtn) {
      postCommentBtn.addEventListener("click", async () => {
        const input = $("pr-comment-input");
        if (!input.value.trim()) return;
        try {
          await backend.addComment(input.value, currentView.openPr.number);
          input.value = "";
          await refresh();
        } catch (err) {
          toast(`Error: ${err.message}`);
        }
      });
    }

    // Step 2 Score proposal steppers & inputs
    document.querySelectorAll("[data-score-step]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gh = btn.dataset.scoreStep;
        const step = Number(btn.dataset.step);
        scoreDraft[gh] = Number(scoreDraft[gh] || 0) + step;
        renderPlayTab();
      });
    });
    document.querySelectorAll("[data-score-input]").forEach((inp) => {
      inp.addEventListener("change", () => {
        const gh = inp.dataset.scoreInput;
        scoreDraft[gh] = Number(inp.value) || 0;
        renderPlayTab();
      });
    });
    const justInp = $("score-justification");
    if (justInp) {
      justInp.addEventListener("input", (e) => {
        scoreJustificationDraft = e.target.value;
      });
    }

    const proposeScoresBtn = $("btn-propose-scores");
    if (proposeScoresBtn) {
      proposeScoresBtn.addEventListener("click", async () => {
        const pt = currentView.state.pending_turn;
        const prNum = pt?.pr_number;
        const countBefore = (pt?.score_proposals || []).length;
        if (prNum && !useMock) {
          const cache = loadPendingCache();
          cache.scoreSubmits[String(prNum)] = { countBefore, ts: Date.now() };
          savePendingCache(cache);
          renderPlayTab();
        }
        try {
          const res = await backend.proposeScores(scoreDraft, scoreJustificationDraft, prNum);
          scoreJustificationDraft = "";
          await refresh();
          if (res.finalized) {
            toast("✅ Scores unanimously approved — turn finalized!");
          } else {
            toast("🧮 Score proposal submitted (auto-approved by you)!");
          }
        } catch (err) {
          if (prNum && !useMock) {
            const rollback = loadPendingCache();
            delete rollback.scoreSubmits[String(prNum)];
            savePendingCache(rollback);
            renderPlayTab();
          }
          toast(`Error: ${err.message}`);
        }
      });
    }

    // Step 2 Approve Score Proposal buttons
    document.querySelectorAll("[data-approve-score]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.approveScore);
        const prNum = currentView.state.pending_turn?.pr_number;
        const user = currentView.currentUser;
        const key = prNum && user ? `${prNum}:${id}:${user.toLowerCase()}` : null;
        if (key && !useMock) {
          const cache = loadPendingCache();
          cache.scoreApprovals[key] = { ts: Date.now() };
          savePendingCache(cache);
          renderPlayTab();
        }
        try {
          const res = await backend.approveScoreProposal(id, prNum);
          await refresh();
          if (res.finalized) {
            toast(`✅ Score Proposal #${id} unanimous! Turn finalized.`);
          } else {
            toast(`👍 Approved Score Proposal #${id}`);
          }
        } catch (err) {
          if (key && !useMock) {
            const rollback = loadPendingCache();
            delete rollback.scoreApprovals[key];
            savePendingCache(rollback);
            renderPlayTab();
          }
          toast(`Error: ${err.message}`);
        }
      });
    });

    // Step 2 Turn thread comments
    const turnCommentBtn = $("btn-turn-comment");
    if (turnCommentBtn) {
      turnCommentBtn.addEventListener("click", async () => {
        const input = $("turn-comment-input");
        if (!input.value.trim()) return;
        try {
          const prNum = currentView.state.pending_turn?.pr_number;
          await backend.addComment(input.value, prNum);
          input.value = "";
          await refresh();
        } catch (err) {
          toast(`Error: ${err.message}`);
        }
      });
    }
  }

  function openLoginModal() {
    const body = $("login-modal-body");
    if (useMock) {
      const players = currentView.state.players;
      const examples = players.map((p) => `<code>mock-${esc(p.github)}</code>`).join(", ");
      body.innerHTML = `
        <p style="font-size:13px;color:var(--text-muted);margin-top:0;">
          In <strong>Local Sandbox</strong> mode, paste a mock token (${examples}) or use the quick-switch buttons in the top purple bar.
        </p>
        <div class="field">
          <label for="login-token-input">Mock Token</label>
          <input id="login-token-input" type="text" placeholder="mock-alice" />
        </div>
        <div class="btn-row">
          <button id="btn-do-login" class="btn btn-primary" style="flex:1;" type="button">Log in</button>
          ${currentView.currentUser ? '<button id="btn-do-logout" class="btn btn-ghost" type="button">Log out</button>' : ""}
        </div>
      `;
    } else {
      body.innerHTML = `
        <p style="font-size:13px;color:var(--text-muted);margin-top:0;">
          Paste your personal access token to log in and participate in turns, voting, and score approvals.
        </p>
        <div class="field">
          <label for="login-token-input">Access Token</label>
          <input id="login-token-input" type="password" placeholder="Paste your token…" />
        </div>
        <div class="btn-row">
          <button id="btn-do-login" class="btn btn-primary" style="flex:1;" type="button">Log in</button>
          ${currentView.currentUser ? '<button id="btn-do-logout" class="btn btn-ghost" type="button">Log out</button>' : ""}
        </div>
      `;
    }

    $("login-modal").classList.remove("hidden");

    $("btn-do-login").addEventListener("click", async () => {
      try {
        const tok = $("login-token-input").value;
        const repo = $("login-repo-input") ? $("login-repo-input").value : undefined;
        const user = await backend.loginWithToken(tok, repo);
        $("login-modal").classList.add("hidden");
        editingRuleNumber = null;
        await refresh();
        toast(`Logged in as @${user}`);
      } catch (err) {
        toast(`Login failed: ${err.message}`);
      }
    });

    const logoutBtn = $("btn-do-logout");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        backend.logout();
        $("login-modal").classList.add("hidden");
        editingRuleNumber = null;
        await refresh();
        toast("Logged out");
      });
    }
  }

  function render() {
    if (!currentView) return;
    renderHeader();
    if (currentTab === "play") renderPlayTab();
    else if (currentTab === "history") renderHistoryTab();
  }

  async function boot() {
    await backend.init();

    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => setTab(btn.dataset.tab));
    });
    $("btn-login").addEventListener("click", openLoginModal);
    $("btn-close-login").addEventListener("click", () => $("login-modal").classList.add("hidden"));
    $("btn-refresh").addEventListener("click", async () => {
      await refresh();
      toast("Refreshed");
    });

    $("btn-close-proposal").addEventListener("click", closeProposalDialog);
    $("btn-cancel-proposal").addEventListener("click", closeProposalDialog);
    $("btn-confirm-proposal").addEventListener("click", async () => {
      if (!pendingProposalDraft) return;
      const btn = $("btn-confirm-proposal");
      try {
        btn.disabled = true;
        await backend.createProposal({
          action: pendingProposalDraft.action,
          targetNumber: pendingProposalDraft.targetNumber,
          title: $("modal-prop-title").value,
          newText: pendingProposalDraft.newText || "",
          rationale: $("modal-prop-rationale").value,
        });
        editingRuleNumber = null;
        editingRuleText = "";
        newRuleDraft = "";
        closeProposalDialog();
        await refresh();
        toast("Proposal submitted!");
        window.scrollTo({ top: 0, behavior: "smooth" });
      } catch (err) {
        toast(`Error: ${err.message}`);
        btn.disabled = false;
      }
    });

    if (useMock) {
      $("btn-mock-reset").addEventListener("click", async () => {
        backend.reset();
        editingRuleNumber = null;
        editingRuleText = "";
        newRuleDraft = "";
        scoreDraft = null;
        scoreDraftTurnKey = null;
        scoreJustificationDraft = "";
        await refresh();
        toast("Sandbox reset to Turn 1!");
      });
      $("btn-readme-preview").addEventListener("click", () => {
        $("readme-preview-content").textContent = backend.generateReadmePreview();
        $("readme-modal").classList.remove("hidden");
      });
      $("btn-close-readme").addEventListener("click", () => $("readme-modal").classList.add("hidden"));
    }

    await refresh();
  }

  boot();
})();
