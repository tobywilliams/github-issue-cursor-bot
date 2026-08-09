const state = {
  repos: [],
  linkedRepos: [],
  settings: [],
  status: null,
  nextPollAt: null,
};

const GROUP_LABELS = {
  provider: "Provider",
  cursor: "Cursor",
  claude: "Claude Code",
  github: "GitHub",
  runtime: "Runtime",
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });

  if (response.status === 204) {
    return null;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function toast(message, type = "info") {
  const container = document.getElementById("toasts");
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.textContent = message;
  container.appendChild(node);
  setTimeout(() => node.remove(), 4000);
}

function formatDuration(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes > 0 ? `${minutes}m ${remainder}s` : `${seconds}s`;
}

function syncNextPollFromStatus(status) {
  state.nextPollAt =
    status?.running && status.nextPollAt != null ? status.nextPollAt : null;
}

function updateNextPollDisplay() {
  const node = document.getElementById("next-poll-value");
  if (!node) {
    return;
  }

  const running = state.status?.running;
  if (!running || state.nextPollAt == null) {
    node.textContent = "—";
    return;
  }

  node.textContent = formatDuration(state.nextPollAt - Date.now());
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function setupTabs() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((node) => node.classList.remove("active"));
      document.querySelectorAll(".panel").forEach((node) => node.classList.remove("active"));
      tab.classList.add("active");
      document.getElementById(`panel-${tab.dataset.tab}`).classList.add("active");
    });
  });
}

function updateBotToggleButton(status) {
  const button = document.getElementById("btn-toggle-bot");
  if (!button) {
    return;
  }

  const label = button.querySelector(".toggle-label");
  const running = status.running;

  button.classList.toggle("running", running);
  button.classList.toggle("stopped", !running);
  button.classList.toggle("primary", !running);
  button.classList.toggle("danger", running);
  button.setAttribute("aria-pressed", String(running));
  label.textContent = running ? "Stop bot" : "Start bot";
  button.title = running
    ? "Bot is running — click to stop"
    : "Bot is stopped — click to start";
}

function formatRelativeTime(isoTimestamp) {
  const deltaMs = Date.now() - Date.parse(isoTimestamp);
  if (!Number.isFinite(deltaMs) || deltaMs < 0) {
    return isoTimestamp;
  }
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function phaseLabel(phase, queuePosition) {
  if (phase === "running") {
    return "Running";
  }
  if (phase === "queued") {
    return queuePosition ? `Queued #${queuePosition}` : "Queued";
  }
  return "Orphaned";
}

function updateActiveIssueDurations() {
  document.querySelectorAll("[data-issue-started]").forEach((node) => {
    const started = Number(node.dataset.issueStarted);
    if (!Number.isFinite(started)) {
      node.textContent = "—";
      return;
    }
    node.textContent = formatDuration(Date.now() - started);
  });
}

function renderActiveIssuesSummary(activeIssues) {
  const summary = document.getElementById("active-issues-summary");
  const clearOrphans = document.getElementById("btn-clear-orphans");
  if (!summary) {
    return;
  }

  const running = activeIssues.filter((issue) => issue.phase === "running").length;
  const queued = activeIssues.filter((issue) => issue.phase === "queued").length;
  const orphaned = activeIssues.filter((issue) => issue.phase === "orphaned").length;

  if (activeIssues.length === 0) {
    summary.textContent = "";
  } else {
    const parts = [];
    if (running > 0) {
      parts.push(`${running} running`);
    }
    if (queued > 0) {
      parts.push(`${queued} queued`);
    }
    if (orphaned > 0) {
      parts.push(`${orphaned} orphaned`);
    }
    summary.textContent = parts.join(" · ");
  }

  if (clearOrphans) {
    clearOrphans.classList.toggle("hidden", orphaned === 0);
  }
}

function renderRecentCompletions(recentCompletions) {
  const container = document.getElementById("recent-completions");
  if (!container) {
    return;
  }

  if (!recentCompletions?.length) {
    container.innerHTML = "";
    return;
  }

  container.innerHTML = `
    <h4 class="recent-completions-title">Recently finished</h4>
    <ul class="recent-completions-list">
      ${recentCompletions
        .map((entry) => {
          const issueUrl = entry.repo
            ? `https://github.com/${entry.repo}/issues/${entry.number}`
            : null;
          const issueLink = issueUrl
            ? `<a href="${escapeHtml(issueUrl)}" target="_blank" rel="noopener noreferrer">#${entry.number}</a>`
            : `#${entry.number}`;
          return `
            <li class="recent-completion ${escapeHtml(entry.level)}">
              <span class="level ${escapeHtml(entry.level)}">${escapeHtml(entry.level)}</span>
              ${issueLink}
              <span>${escapeHtml(entry.summary.replace(/^#\d+\s*/, ""))}</span>
              ${entry.repo ? `<span class="mono">${escapeHtml(entry.repo)}</span>` : ""}
              <span class="activity-time">${escapeHtml(formatRelativeTime(entry.completedAt))}</span>
            </li>
          `;
        })
        .join("")}
    </ul>
  `;
}

function renderDashboard() {
  const status = state.status;
  const dot = document.querySelector(".status-dot");
  const statusText = document.getElementById("status-text");
  const stats = document.getElementById("bot-stats");
  const activeIssues = document.getElementById("active-issues");
  const activityLog = document.getElementById("activity-log");

  if (!status) {
    return;
  }

  dot.className = `status-dot ${status.running ? "running" : "stopped"}`;
  statusText.textContent = status.running
    ? `Running · ${status.provider}`
    : "Stopped";

  syncNextPollFromStatus(status);

  stats.innerHTML = `
    <div><dt>Poll interval</dt><dd>${status.pollIntervalMs / 1000}s</dd></div>
    <div><dt>Next poll</dt><dd id="next-poll-value">—</dd></div>
    <div><dt>Monitored repos</dt><dd>${status.monitoredRepos.filter((repo) => repo.enabled).length}</dd></div>
    <div><dt>Polling now</dt><dd>${status.pollInProgress ? "Yes" : "No"}</dd></div>
    <div><dt>Bot trigger</dt><dd>${
      status.botUsername
        ? (() => {
            const primary = String(status.botUsername)
              .split(",")[0]
              .trim()
              .replace(/^@/, "");
            return primary
              ? `<code>@${escapeHtml(primary)}</code> or <code>/${escapeHtml(primary)}</code>`
              : "auto-detect on poll";
          })()
        : status.mentionTriggerEnabled
          ? "auto-detect on poll"
          : "mentions off"
    }</dd></div>
    <div><dt>Mention triggers</dt><dd>${status.mentionTriggerEnabled ? "On" : "Off"}</dd></div>
  `;

  if (status.activeIssues.length === 0) {
    activeIssues.innerHTML = `<li class="empty">No issues in progress</li>`;
  } else {
    activeIssues.innerHTML = status.activeIssues
      .map(
        (issue) => `
          <li class="issue-row phase-${escapeHtml(issue.phase)}">
            <div class="issue-row-header">
              <span class="issue-phase">${escapeHtml(phaseLabel(issue.phase, issue.queuePosition))}</span>
              ${
                issue.mode
                  ? `<span class="badge on">${escapeHtml(issue.mode)}</span>`
                  : `<span class="badge off">unknown mode</span>`
              }
              <span class="mono issue-repo">${escapeHtml(issue.repo)}</span>
              ${
                issue.startedAt != null
                  ? `<span class="issue-duration mono" data-issue-started="${issue.startedAt}">${escapeHtml(formatDuration(Date.now() - issue.startedAt))}</span>`
                  : `<span class="issue-duration mono">—</span>`
              }
            </div>
            <div class="issue-row-title">
              <a href="${escapeHtml(issue.htmlUrl)}" target="_blank" rel="noopener noreferrer">#${issue.number}</a>
              ${escapeHtml(issue.title)}
            </div>
            ${
              issue.phase === "orphaned"
                ? `<div class="issue-row-footer">
                    <div class="issue-row-note muted">Processing label on GitHub — bot is not tracking this run</div>
                    <button
                      class="btn small"
                      type="button"
                      data-action="release-orphan"
                      data-repo="${escapeHtml(issue.repo)}"
                      data-number="${issue.number}"
                    >Release</button>
                  </div>`
                : ""
            }
          </li>
        `,
      )
      .join("");
  }

  renderActiveIssuesSummary(status.activeIssues);
  renderRecentCompletions(status.recentCompletions);

  if (!status.activity?.length) {
    activityLog.innerHTML = `<li class="empty">No activity yet</li>`;
  } else {
    activityLog.innerHTML = status.activity
      .map(
        (entry) => `
          <li class="activity-row">
            <span class="level ${entry.level}">${entry.level}</span>
            <span class="activity-message">${escapeHtml(entry.message)}</span>
            ${entry.repo ? `<span class="mono activity-repo">${escapeHtml(entry.repo)}</span>` : ""}
            <span class="activity-time">${escapeHtml(entry.createdAt)}</span>
            ${
              entry.details
                ? `<details class="activity-details"><summary>Details</summary><pre class="activity-details-pre mono">${escapeHtml(entry.details)}</pre></details>`
                : ""
            }
          </li>
        `,
      )
      .join("");
  }

  updateBotToggleButton(status);
  updateNextPollDisplay();
  updateActiveIssueDurations();
}

function renderClaudeStatus() {
  const status = state.status;
  const claudeStatus = document.getElementById("claude-status");
  if (!status || !claudeStatus) {
    return;
  }
  if (!status.claude) {
    claudeStatus.innerHTML = `<p class="empty">Claude usage unavailable.</p>`;
    return;
  }
  const notes = status.claude.notes ?? [];
  const usage = status.claude.usage;
  const hasAdmin = status.claude.hasAnthropicAdminKey;
  const consumedUsd = usage?.consumedUsd;
  const byCostType = usage?.consumedUsdByCostType ?? {};
  const topCostTypes = Object.entries(byCostType)
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);

  claudeStatus.innerHTML = `
    <div class="claude-grid">
      <div>
        <div class="claude-kv"><span class="muted">Provider</span><span>${escapeHtml(
          status.claude.provider
        )}</span></div>
        <div class="claude-kv"><span class="muted">Claude bare mode</span><span>${escapeHtml(
          String(status.claude.claudeBareMode)
        )}</span></div>
        <div class="claude-kv"><span class="muted">ANTHROPIC_API_KEY</span><span>${
          status.claude.hasAnthropicApiKey ? "set" : "missing"
        }</span></div>
        <div class="claude-kv"><span class="muted">ANTHROPIC_ADMIN_KEY</span><span>${
          status.claude.hasAnthropicAdminKey ? "set" : "missing"
        }</span></div>
      </div>
      <div>
        <div class="claude-kv"><span class="muted">Consumed (last ${escapeHtml(
          String(usage?.windowDays ?? 30)
        )}d)</span><span class="mono">${
    consumedUsd === null || consumedUsd === undefined
      ? "—"
      : `$${consumedUsd.toFixed(2)}`
  }</span></div>
        <div class="claude-subtle">
          Credits remaining aren’t available via API; this is spend/usage from Anthropic Cost Report.
        </div>
        ${
          topCostTypes.length
            ? `<div class="claude-subtle" style="margin-top:8px;"><strong style="color:var(--text-muted);">Breakdown:</strong> ${topCostTypes
                .map(
                  ([k, v]) =>
                    `${escapeHtml(k)} $${Number(v).toFixed(2)}`,
                )
                .join(" · ")}</div>`
            : ""
        }
        ${
          hasAdmin && usage?.error
            ? `<div class="claude-error mono">Usage fetch error: ${escapeHtml(
                usage.error
              )}</div>`
            : ""
        }
        ${
          usage?.fetchedAt
            ? `<div class="claude-subtle">Last updated: ${escapeHtml(
                usage.fetchedAt
              )}</div>`
            : ""
        }
      </div>
    </div>
    ${
      notes.length
        ? `<div class="claude-notes"><div class="claude-notes-title">Notes</div><ul>${notes
            .map((n) => `<li>${escapeHtml(n)}</li>`)
            .join("")}</ul></div>`
        : ""
    }
  `;
}

function renderRepos() {
  const tbody = document.getElementById("repos-table");
  if (!state.repos.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">No repositories configured. Add one to start polling.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.repos
    .map(
      (repo) => `
        <tr>
          <td><strong>${escapeHtml(repo.name)}</strong></td>
          <td class="mono">${escapeHtml(repo.githubRepo || "—")}</td>
          <td class="mono">${escapeHtml(repo.localPath)}</td>
          <td>${escapeHtml(repo.baseBranch)}</td>
          <td>
            <span class="badge ${repo.enabled ? "on" : "off"}">${repo.enabled ? "Active" : "Inactive"}</span>
          </td>
          <td>
            <div class="row-actions">
              <button class="btn small" data-action="toggle-repo" data-id="${repo.id}">
                ${repo.enabled ? "Disable" : "Enable"}
              </button>
              <button class="btn small" data-action="edit-repo" data-id="${repo.id}">Edit</button>
              <button class="btn small danger" data-action="delete-repo" data-id="${repo.id}">Delete</button>
            </div>
          </td>
        </tr>
      `,
    )
    .join("");
}

function renderLinkedRepos() {
  const tbody = document.getElementById("linked-table");
  const scopeSelect = document.getElementById("linked-scope");

  scopeSelect.innerHTML =
    `<option value="">Global (all monitored repos)</option>` +
    state.repos
      .map(
        (repo) =>
          `<option value="${repo.id}">${escapeHtml(repo.name)}</option>`,
      )
      .join("");

  if (!state.linkedRepos.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty">No linked repositories configured.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.linkedRepos
    .map((repo) => {
      const scope = repo.monitoredRepoId
        ? state.repos.find((item) => item.id === repo.monitoredRepoId)?.name ||
          `#${repo.monitoredRepoId}`
        : "Global";
      return `
        <tr>
          <td class="mono">${escapeHtml(repo.repoId)}</td>
          <td class="mono">${escapeHtml(repo.githubRepo)}</td>
          <td class="cell-purpose">${escapeHtml(repo.purpose)}</td>
          <td>${escapeHtml(scope)}</td>
          <td>
            <span class="badge ${repo.enabled ? "on" : "off"}">${repo.enabled ? "Active" : "Inactive"}</span>
          </td>
          <td>
            <div class="row-actions">
              <button class="btn small" data-action="edit-linked" data-id="${repo.id}">Edit</button>
              <button class="btn small danger" data-action="delete-linked" data-id="${repo.id}">Delete</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");
}

function renderSettings() {
  const form = document.getElementById("settings-form");
  const groups = {};

  for (const setting of state.settings) {
    groups[setting.group] ??= [];
    groups[setting.group].push(setting);
  }

  form.innerHTML = Object.entries(groups)
    .map(([group, settings]) => {
      const fields = settings
        .map((setting) => {
          const inputId = `setting-${setting.key}`;
          let control = "";

          if (setting.type === "select") {
            control = `
              <select id="${inputId}" name="${setting.key}">
                ${setting.options
                  .map(
                    (option) =>
                      `<option value="${option}" ${option === setting.value ? "selected" : ""}>${option}</option>`,
                  )
                  .join("")}
              </select>
            `;
          } else if (setting.type === "boolean") {
            control = `
              <label class="checkbox">
                <input type="checkbox" id="${inputId}" name="${setting.key}" ${setting.value === "true" ? "checked" : ""} />
                Enabled
              </label>
            `;
          } else {
            control = `
              <input
                type="${setting.type === "secret" ? "password" : setting.type === "number" ? "number" : "text"}"
                id="${inputId}"
                name="${setting.key}"
                value="${escapeHtml(setting.value)}"
                ${setting.min ? `min="${setting.min}"` : ""}
                ${setting.type === "secret" && setting.masked ? 'placeholder="Leave blank to keep current value"' : ""}
              />
            `;
          }

          return `
            <label>
              ${escapeHtml(setting.label)}
              ${control}
              <small>${escapeHtml(setting.description)}</small>
            </label>
          `;
        })
        .join("");

      return `
        <section class="settings-group">
          <h3>${GROUP_LABELS[group] || group}</h3>
          ${fields}
        </section>
      `;
    })
    .join("");
}

async function refreshAll() {
  const [status, repos, linkedRepos, settings] = await Promise.all([
    api("/api/status"),
    api("/api/repos"),
    api("/api/linked-repos"),
    api("/api/settings"),
  ]);

  state.status = status;
  state.repos = repos;
  state.linkedRepos = linkedRepos;
  state.settings = settings;

  renderDashboard();
  renderClaudeStatus();
  renderRepos();
  renderLinkedRepos();
  renderSettings();
}

function openRepoDialog(repo = null) {
  const dialog = document.getElementById("repo-dialog");
  document.getElementById("repo-dialog-title").textContent = repo
    ? "Edit repository"
    : "Add repository";
  document.getElementById("repo-id").value = repo?.id ?? "";
  document.getElementById("repo-name").value = repo?.name ?? "";
  document.getElementById("repo-path").value = repo?.localPath ?? "";
  document.getElementById("repo-github").value = repo?.githubRepo ?? "";
  document.getElementById("repo-branch").value = repo?.baseBranch ?? "main";
  document.getElementById("repo-enabled").checked = repo?.enabled ?? true;
  document.getElementById("repo-validation-msg").textContent = "";
  dialog.showModal();
}

function openLinkedDialog(linked = null) {
  const dialog = document.getElementById("linked-dialog");
  document.getElementById("linked-dialog-title").textContent = linked
    ? "Edit linked repository"
    : "Add linked repository";
  document.getElementById("linked-id").value = linked?.id ?? "";
  document.getElementById("linked-repo-id").value = linked?.repoId ?? "";
  document.getElementById("linked-github").value = linked?.githubRepo ?? "";
  document.getElementById("linked-purpose").value = linked?.purpose ?? "";
  document.getElementById("linked-when").value = linked?.whenToUse ?? "";
  document.getElementById("linked-scope").value =
    linked?.monitoredRepoId ?? "";
  document.getElementById("linked-enabled").checked = linked?.enabled ?? true;
  dialog.showModal();
}

function setupActions() {
  document.getElementById("btn-toggle-bot").addEventListener("click", async () => {
    const running = state.status?.running;
    try {
      if (running) {
        await api("/api/bot/stop", { method: "POST" });
        toast("Bot stopped", "success");
      } else {
        await api("/api/bot/start", { method: "POST" });
        toast("Bot started", "success");
      }
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("btn-clear-orphans").addEventListener("click", async () => {
    const orphaned =
      state.status?.activeIssues?.filter((issue) => issue.phase === "orphaned")
        .length ?? 0;
    if (
      orphaned === 0 ||
      !window.confirm(
        `Release ${orphaned} orphaned issue${orphaned === 1 ? "" : "s"}? This removes the processing label and any leftover worktree.`,
      )
    ) {
      return;
    }

    try {
      const result = await api("/api/orphaned/clear-all", { method: "POST", body: "{}" });
      const count = result.cleared?.length ?? 0;
      toast(
        count === 0
          ? "No orphaned issues to clear"
          : `Released ${count} orphaned issue${count === 1 ? "" : "s"}`,
        "success",
      );
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("active-issues").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action='release-orphan']");
    if (!button) {
      return;
    }

    const repo = button.dataset.repo;
    const number = Number(button.dataset.number);
    if (
      !repo ||
      !Number.isFinite(number) ||
      !window.confirm(
        `Release ${repo}#${number}? This removes the processing label and any leftover worktree so the bot can pick it up again.`,
      )
    ) {
      return;
    }

    button.disabled = true;
    try {
      await api("/api/orphaned/clear", {
        method: "POST",
        body: JSON.stringify({ repo, number }),
      });
      toast(`Released ${repo}#${number}`, "success");
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
      button.disabled = false;
    }
  });

  document.getElementById("btn-reload-bot").addEventListener("click", async () => {
    try {
      await api("/api/bot/reload", { method: "POST" });
      toast("Configuration reloaded", "success");
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("btn-kill-app").addEventListener("click", async () => {
    const confirmed = confirm(
      "Kill the app process now? You can restart it from your launch command.",
    );
    if (!confirmed) {
      return;
    }

    try {
      await api("/api/app/kill", { method: "POST" });
      toast("App is shutting down", "success");
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("btn-add-repo").addEventListener("click", () => {
    openRepoDialog();
  });

  document.getElementById("btn-add-linked").addEventListener("click", () => {
    openLinkedDialog();
  });

  document.getElementById("repo-cancel").addEventListener("click", () => {
    document.getElementById("repo-dialog").close();
  });

  document.getElementById("linked-cancel").addEventListener("click", () => {
    document.getElementById("linked-dialog").close();
  });

  document.getElementById("btn-validate-path").addEventListener("click", async () => {
    const localPath = document.getElementById("repo-path").value.trim();
    const githubRepo = document.getElementById("repo-github").value.trim();
    const message = document.getElementById("repo-validation-msg");

    if (!localPath) {
      message.textContent = "Enter a local path first.";
      return;
    }

    try {
      const result = await api("/api/repos/validate", {
        method: "POST",
        body: JSON.stringify({ localPath, githubRepo }),
      });

      if (!result.isGitRepo) {
        message.textContent = result.error || "Not a valid git repository.";
        return;
      }

      if (result.githubRepo && !githubRepo) {
        document.getElementById("repo-github").value = result.githubRepo;
      }
      if (result.defaultBranch) {
        document.getElementById("repo-branch").value = result.defaultBranch;
      }
      if (!document.getElementById("repo-name").value && result.githubRepo) {
        document.getElementById("repo-name").value =
          result.githubRepo.split("/").pop();
      }

      message.textContent = result.githubRepo
        ? `Valid git repo · detected ${result.githubRepo}`
        : "Valid git repo · set GitHub repo override if gh cannot detect it.";
    } catch (error) {
      message.textContent = error.message;
    }
  });

  document.getElementById("repo-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = document.getElementById("repo-id").value;
    const payload = {
      name: document.getElementById("repo-name").value.trim(),
      localPath: document.getElementById("repo-path").value.trim(),
      githubRepo: document.getElementById("repo-github").value.trim(),
      baseBranch: document.getElementById("repo-branch").value.trim(),
      enabled: document.getElementById("repo-enabled").checked,
    };

    try {
      if (id) {
        await api(`/api/repos/${id}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        toast("Repository updated", "success");
      } else {
        await api("/api/repos", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        toast("Repository added", "success");
      }
      document.getElementById("repo-dialog").close();
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("linked-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = document.getElementById("linked-id").value;
    const scope = document.getElementById("linked-scope").value;
    const payload = {
      repoId: document.getElementById("linked-repo-id").value.trim(),
      githubRepo: document.getElementById("linked-github").value.trim(),
      purpose: document.getElementById("linked-purpose").value.trim(),
      whenToUse: document.getElementById("linked-when").value.trim(),
      monitoredRepoId: scope ? Number(scope) : null,
      enabled: document.getElementById("linked-enabled").checked,
    };

    try {
      if (id) {
        await api(`/api/linked-repos/${id}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        toast("Linked repository updated", "success");
      } else {
        await api("/api/linked-repos", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        toast("Linked repository added", "success");
      }
      document.getElementById("linked-dialog").close();
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("btn-save-settings").addEventListener("click", async () => {
    const payload = {};
    for (const setting of state.settings) {
      const field = document.getElementById(`setting-${setting.key}`);
      if (!field) {
        continue;
      }
      if (setting.type === "boolean") {
        payload[setting.key] = field.checked ? "true" : "false";
      } else {
        payload[setting.key] = field.value;
      }
    }

    try {
      state.settings = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      renderSettings();
      toast("Settings saved", "success");
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("repos-table").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) {
      return;
    }

    const id = Number(button.dataset.id);
    const repo = state.repos.find((item) => item.id === id);
    if (!repo) {
      return;
    }

    try {
      if (button.dataset.action === "toggle-repo") {
        await api(`/api/repos/${id}/toggle`, {
          method: "PATCH",
          body: JSON.stringify({ enabled: !repo.enabled }),
        });
        toast(repo.enabled ? "Repository disabled" : "Repository enabled", "success");
      } else if (button.dataset.action === "edit-repo") {
        openRepoDialog(repo);
        return;
      } else if (button.dataset.action === "delete-repo") {
        if (!confirm(`Remove ${repo.name}?`)) {
          return;
        }
        await api(`/api/repos/${id}`, { method: "DELETE" });
        toast("Repository removed", "success");
      }
      await refreshAll();
    } catch (error) {
      toast(error.message, "error");
    }
  });

  document.getElementById("linked-table").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) {
      return;
    }

    const id = Number(button.dataset.id);
    const linked = state.linkedRepos.find((item) => item.id === id);
    if (!linked) {
      return;
    }

    try {
      if (button.dataset.action === "edit-linked") {
        openLinkedDialog(linked);
        return;
      }
      if (button.dataset.action === "delete-linked") {
        if (!confirm(`Remove linked repo ${linked.repoId}?`)) {
          return;
        }
        await api(`/api/linked-repos/${id}`, { method: "DELETE" });
        toast("Linked repository removed", "success");
        await refreshAll();
      }
    } catch (error) {
      toast(error.message, "error");
    }
  });
}

async function init() {
  setupTabs();
  setupActions();

  try {
    await refreshAll();
  } catch (error) {
    toast(error.message, "error");
  }

  setInterval(async () => {
    try {
      const status = await api("/api/status");
      state.status = status;
      syncNextPollFromStatus(status);
      renderDashboard();
      renderClaudeStatus();
    } catch {
      // Ignore transient polling errors in the UI.
    }
  }, 5000);

  setInterval(updateNextPollDisplay, 1000);
  setInterval(updateActiveIssueDurations, 1000);
}

init();
