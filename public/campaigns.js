(function () {
  const esc = (str) =>
    String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");

  const fmtDate = (iso) => {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  async function apiJson(url, options = {}) {
    const res = await fetch(url, {
      cache: "no-store",
      ...options,
      headers: {
        ...(options.body && !(options.body instanceof FormData)
          ? { "Content-Type": "application/json" }
          : {}),
        ...(options.headers || {}),
      },
    });
    if (res.status === 401 && !url.startsWith("/api/auth/")) {
      showAuthModal();
      throw new Error("Authentication required");
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || `Request failed (${res.status})`);
    }
    return json;
  }

  let currentCampaignDetailId = null;
  let lastCsvFile = null;
  let lastCsvMapping = {};
  let cachedUniqueContacts = [];

  // System Status, Auth & Global Kill Switch
  const dryRunBadge = document.getElementById("dry-run-badge");
  const systemModeLabel = document.getElementById("system-mode-label");
  const killSwitchBanner = document.getElementById("kill-switch-banner");
  const globalStopBtn = document.getElementById("global-stop-btn");
  const clearKillSwitchBtn = document.getElementById("clear-kill-switch-btn");
  const authModal = document.getElementById("auth-modal");
  const authForm = document.getElementById("auth-form");
  const authPasswordInput = document.getElementById("auth-password-input");
  const authErrorMsg = document.getElementById("auth-error-msg");

  function showAuthModal() {
    if (authModal) authModal.style.display = "flex";
  }

  async function checkAuthAndSystem() {
    try {
      const auth = await fetch("/api/auth/status", { cache: "no-store" }).then(
        (r) => r.json(),
      );
      if (auth.authEnabled && !auth.authenticated) {
        showAuthModal();
        return;
      }
      const status = await apiJson("/api/system/status");
      if (dryRunBadge) {
        dryRunBadge.style.display = status.dryRun ? "inline-flex" : "none";
      }
      if (systemModeLabel) {
        systemModeLabel.textContent = status.dryRun
          ? "Dry-Run Mode"
          : "Live Outreach Ready";
      }
      if (killSwitchBanner) {
        killSwitchBanner.style.display = status.killSwitchActive
          ? "flex"
          : "none";
      }
    } catch {
      // ignore on boot
    }
  }

  if (authForm) {
    authForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      authErrorMsg.textContent = "";
      try {
        await apiJson("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ password: authPasswordInput.value }),
        });
        authModal.style.display = "none";
        authPasswordInput.value = "";
        await checkAuthAndSystem();
      } catch (err) {
        authErrorMsg.textContent = err.message;
      }
    });
  }

  if (globalStopBtn) {
    globalStopBtn.addEventListener("click", async () => {
      if (
        !window.confirm(
          "STOP ALL SENDING immediately? All RUNNING and SCHEDULED campaigns will be paused.",
        )
      ) {
        return;
      }
      try {
        const res = await apiJson("/api/system/kill-switch", {
          method: "POST",
          body: JSON.stringify({ active: true }),
        });
        await checkAuthAndSystem();
        alert(
          `Global kill switch activated. Paused ${res.pausedCampaigns} campaign(s).`,
        );
        refreshActiveOutreachView();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  if (clearKillSwitchBtn) {
    clearKillSwitchBtn.addEventListener("click", async () => {
      if (!window.confirm("Re-enable campaign sending?")) return;
      try {
        await apiJson("/api/system/kill-switch", {
          method: "POST",
          body: JSON.stringify({ active: false }),
        });
        await checkAuthAndSystem();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  // Outreach Dashboard
  async function loadOutreachDashboard() {
    const tbody = document.getElementById("outreach-dashboard-tbody");
    if (!tbody) return;
    try {
      const data = await apiJson("/api/campaigns/dashboard/overview");
      const t = data.totals;
      const totalContactsEl = document.getElementById("m-total-contacts");
      if (totalContactsEl) {
        totalContactsEl.textContent = Number(
          data.uniqueContacts ?? 0,
        ).toLocaleString();
      }
      document.getElementById("m-contacts").textContent = t.contacts;
      document.getElementById("m-queued").textContent = t.queued;
      document.getElementById("m-scheduled").textContent = t.scheduled;
      document.getElementById("m-sent").textContent = t.sent;
      document.getElementById("m-failed").textContent = t.failed;
      document.getElementById("m-bounced").textContent = t.bounced;
      document.getElementById("m-opened").textContent = t.open_detected;
      document.getElementById("m-replies").textContent = t.replies;

      if (!data.campaigns || data.campaigns.length === 0) {
        tbody.innerHTML = `<tr><td colspan="10" class="text-center"><div class="empty-state"><i class="fa-solid fa-paper-plane"></i><p>No campaigns yet. Import a CSV and create your first referral campaign.</p></div></td></tr>`;
        return;
      }

      tbody.innerHTML = data.campaigns
        .map((c) => {
          const s = c.stats;
          const pct =
            s.total_contacts > 0
              ? Math.round(
                  ((s.sent + s.failed + s.bounced) / s.total_contacts) * 100,
                )
              : 0;
          return `
            <tr data-campaign-id="${c.id}">
              <td><strong>${esc(c.name)}</strong></td>
              <td><span class="status-pill status-${esc(c.status.toLowerCase())}">${esc(c.status)}</span></td>
              <td>${s.total_contacts}</td>
              <td>${s.sent}</td>
              <td>${s.remaining}</td>
              <td>${s.replies}</td>
              <td>${s.open_detected}</td>
              <td>${s.failed}</td>
              <td>
                <div class="progress-wrap">
                  <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
                  <span>${pct}%</span>
                </div>
              </td>
              <td>
                <button class="btn btn-secondary btn-xs act-view" data-id="${c.id}" type="button">Details</button>
              </td>
            </tr>
          `;
        })
        .join("");

      tbody.querySelectorAll(".act-view").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          openCampaignDetail(Number(btn.dataset.id));
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="10" class="text-center error-text">${esc(err.message)}</td></tr>`;
    }
  }

  function debounce(fn, delayMs = 250) {
    let timer = null;
    return (...args) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delayMs);
    };
  }

  function renderPaginationBar(
    containerEl,
    { page, totalPages, total, limit, shown, itemLabel, onPageChange },
  ) {
    if (!containerEl) return;
    if (!total || total <= 0) {
      containerEl.style.display = "none";
      containerEl.innerHTML = "";
      return;
    }
    const startIdx = (page - 1) * limit + 1;
    const endIdx = Math.min(total, startIdx + Math.max(0, shown - 1));
    containerEl.style.display = "flex";
    containerEl.innerHTML = `
      <span class="muted-note">Showing ${startIdx.toLocaleString()}–${endIdx.toLocaleString()} of ${Number(total).toLocaleString()} ${esc(itemLabel)}</span>
      <div class="pagination-controls">
        <button type="button" class="btn btn-secondary btn-xs pg-prev" ${page <= 1 ? "disabled" : ""}>Previous</button>
        <span class="pagination-page-label">Page ${page} of ${totalPages}</span>
        <button type="button" class="btn btn-secondary btn-xs pg-next" ${page >= totalPages ? "disabled" : ""}>Next</button>
      </div>
    `;
    containerEl.querySelector(".pg-prev")?.addEventListener("click", () => {
      if (page > 1) onPageChange(page - 1);
    });
    containerEl.querySelector(".pg-next")?.addEventListener("click", () => {
      if (page < totalPages) onPageChange(page + 1);
    });
  }

  // Campaigns List
  const campaignsListState = {
    status: "ALL",
    search: "",
    page: 1,
    limit: 20,
  };

  async function loadCampaigns() {
    const tbody = document.getElementById("campaigns-tbody");
    const totalBadge = document.getElementById("campaigns-total-badge");
    const paginationEl = document.getElementById("campaigns-pagination");
    if (!tbody) return;
    try {
      const params = new URLSearchParams({
        page: String(campaignsListState.page),
        limit: String(campaignsListState.limit),
      });
      if (campaignsListState.status && campaignsListState.status !== "ALL") {
        params.set("status", campaignsListState.status);
      }
      if (campaignsListState.search.trim()) {
        params.set("search", campaignsListState.search.trim());
      }

      const data = await apiJson(`/api/campaigns?${params.toString()}`);
      const totalPages = Number(data.totalPages || 1);
      if (campaignsListState.page > totalPages) {
        campaignsListState.page = totalPages;
        return loadCampaigns();
      }
      const total = Number(data.total ?? data.campaigns?.length ?? 0);
      const filteredTotal = Number(
        data.filteredTotal ?? data.campaigns?.length ?? 0,
      );
      const isFiltered =
        (campaignsListState.status && campaignsListState.status !== "ALL") ||
        Boolean(campaignsListState.search.trim());

      if (totalBadge) {
        totalBadge.textContent = isFiltered
          ? `${filteredTotal.toLocaleString()} matching / ${total.toLocaleString()} total`
          : `${total.toLocaleString()} total`;
      }

      if (!data.campaigns || data.campaigns.length === 0) {
        tbody.innerHTML = `<tr><td colspan="8" class="text-center"><div class="empty-state"><i class="fa-solid fa-paper-plane"></i><p>${
          isFiltered
            ? "No campaigns match the current filter."
            : "No campaigns created yet."
        }</p></div></td></tr>`;
        renderPaginationBar(paginationEl, {
          page: 1,
          totalPages: 1,
          total: 0,
          limit: campaignsListState.limit,
          shown: 0,
          itemLabel: "campaigns",
          onPageChange: () => {},
        });
        return;
      }

      tbody.innerHTML = data.campaigns
        .map((c) => {
          const accNames =
            c.accounts.map((a) => esc(a.email)).join(", ") || "None";
          const actionBtns = [];
          actionBtns.push(
            `<button class="btn btn-secondary btn-xs c-detail" data-id="${c.id}">Open</button>`,
          );
          if (c.status !== "RUNNING") {
            actionBtns.push(
              `<button class="btn btn-secondary btn-xs c-edit" data-id="${c.id}">Edit</button>`,
            );
          }
          if (["DRAFT", "SCHEDULED"].includes(c.status)) {
            actionBtns.push(
              `<button class="btn btn-primary btn-xs c-start" data-id="${c.id}">Start</button>`,
            );
          }
          if (c.status === "RUNNING") {
            actionBtns.push(
              `<button class="btn btn-secondary btn-xs c-pause" data-id="${c.id}">Pause</button>`,
            );
          }
          if (c.status === "PAUSED") {
            actionBtns.push(
              `<button class="btn btn-primary btn-xs c-resume" data-id="${c.id}">Resume</button>`,
            );
          }
          actionBtns.push(
            `<button class="btn btn-secondary btn-xs c-dup" data-id="${c.id}">Duplicate</button>`,
          );
          if (c.status !== "RUNNING") {
            actionBtns.push(
              `<button class="btn btn-danger btn-xs c-del" data-id="${c.id}">Delete</button>`,
            );
          }
          return `
            <tr>
              <td><strong>${esc(c.name)}</strong></td>
              <td><span class="status-pill status-${esc(c.status.toLowerCase())}">${esc(c.status)}</span></td>
              <td title="${accNames}">${accNames}</td>
              <td>${c.daily_limit}/day</td>
              <td>${c.min_interval_seconds}–${c.max_interval_seconds}s</td>
              <td>${c.stats.total_contacts}</td>
              <td>${c.stats.sent} sent / ${c.stats.replies} replies</td>
              <td class="btn-row">${actionBtns.join("")}</td>
            </tr>
          `;
        })
        .join("");

      renderPaginationBar(paginationEl, {
        page: Number(data.page || campaignsListState.page),
        totalPages,
        total: filteredTotal,
        limit: Number(data.limit || campaignsListState.limit),
        shown: data.campaigns.length,
        itemLabel: "campaigns",
        onPageChange: (nextPage) => {
          campaignsListState.page = nextPage;
          loadCampaigns();
        },
      });

      tbody
        .querySelectorAll(".c-detail")
        .forEach((b) =>
          b.addEventListener("click", () => openCampaignDetail(Number(b.dataset.id))),
        );
      tbody
        .querySelectorAll(".c-edit")
        .forEach((b) =>
          b.addEventListener("click", () => openCampaignModal(Number(b.dataset.id))),
        );
      tbody.querySelectorAll(".c-start").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!window.confirm("Start scheduling and sending this campaign?")) return;
          try {
            const res = await apiJson(`/api/campaigns/${b.dataset.id}/start`, {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (res.schedulingInBackground) {
              alert(
                `Campaign started! Initial ${Number(res.scheduledCount || 0).toLocaleString()} email(s) scheduled; remaining contacts are being scheduled in the background.`,
              );
            }
            loadCampaigns();
          } catch (err) {
            alert(err.message);
          }
        }),
      );
      tbody.querySelectorAll(".c-pause").forEach((b) =>
        b.addEventListener("click", async () => {
          await apiJson(`/api/campaigns/${b.dataset.id}/pause`, {
            method: "POST",
          });
          loadCampaigns();
        }),
      );
      tbody.querySelectorAll(".c-resume").forEach((b) =>
        b.addEventListener("click", async () => {
          await apiJson(`/api/campaigns/${b.dataset.id}/resume`, {
            method: "POST",
          });
          loadCampaigns();
        }),
      );
      tbody.querySelectorAll(".c-dup").forEach((b) =>
        b.addEventListener("click", async () => {
          await apiJson(`/api/campaigns/${b.dataset.id}/duplicate`, {
            method: "POST",
          });
          loadCampaigns();
        }),
      );
      tbody.querySelectorAll(".c-del").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!window.confirm("Delete this campaign and its logs?")) return;
          await apiJson(`/api/campaigns/${b.dataset.id}`, {
            method: "DELETE",
          });
          loadCampaigns();
        }),
      );
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="8" class="text-center error-text">${esc(err.message)}</td></tr>`;
    }
  }

  document
    .getElementById("campaigns-status-filter")
    ?.addEventListener("change", (e) => {
      campaignsListState.status = e.target.value || "ALL";
      campaignsListState.page = 1;
      loadCampaigns();
    });
  document
    .getElementById("campaigns-limit-select")
    ?.addEventListener("change", (e) => {
      campaignsListState.limit = Number(e.target.value) || 20;
      campaignsListState.page = 1;
      loadCampaigns();
    });
  document.getElementById("campaigns-search-input")?.addEventListener(
    "input",
    debounce((e) => {
      campaignsListState.search = e.target.value || "";
      campaignsListState.page = 1;
      loadCampaigns();
    }, 250),
  );

  function populateDomainSelect(selectEl, domains, totalContacts, selectedDomain) {
    if (!selectEl) return;
    const opts = [
      `<option value="">All Domains (${Number(totalContacts || 0).toLocaleString()})</option>`,
      ...(domains || []).map(
        (d) =>
          `<option value="${esc(d.domain)}">@${esc(d.domain)} (${Number(d.count || 0).toLocaleString()})</option>`,
      ),
    ];
    selectEl.innerHTML = opts.join("");
    if (selectedDomain && (domains || []).some((d) => d.domain === selectedDomain)) {
      selectEl.value = selectedDomain;
    } else {
      selectEl.value = "";
    }
  }

  let assignSelectState = {
    domain: "",
    search: "",
    shownAssignable: 0,
    totalAssignable: 0,
    selectAllMatching: false,
  };

  function updateAssignSelectionUi() {
    const banner = document.getElementById("cd-assign-select-banner");
    const addBtn = document.getElementById("cd-add-selected-contacts-btn");
    const selectAllCb = document.getElementById("cd-assign-select-all");
    const checkedVisible = document.querySelectorAll(".cd-assign-cb:checked").length;

    if (addBtn) {
      if (assignSelectState.selectAllMatching) {
        addBtn.textContent = `Add All ${assignSelectState.totalAssignable.toLocaleString()} Contacts to Campaign`;
      } else if (checkedVisible > 0) {
        addBtn.textContent = `Add Selected (${checkedVisible}) to Campaign`;
      } else {
        addBtn.textContent = "Add Selected to Campaign";
      }
    }

    if (!banner) return;
    if (assignSelectState.selectAllMatching) {
      banner.style.display = "flex";
      banner.style.alignItems = "center";
      banner.style.justifyContent = "space-between";
      banner.style.gap = "0.75rem";
      banner.innerHTML = `
        <span>All <strong>${assignSelectState.totalAssignable.toLocaleString()}</strong> matching assignable contacts${assignSelectState.domain ? ` in <code>@${esc(assignSelectState.domain)}</code>` : ""} are selected.</span>
        <button type="button" id="cd-clear-all-matching-btn" class="btn btn-secondary btn-xs">Clear selection</button>
      `;
      document
        .getElementById("cd-clear-all-matching-btn")
        ?.addEventListener("click", () => {
          assignSelectState.selectAllMatching = false;
          if (selectAllCb) selectAllCb.checked = false;
          document.querySelectorAll(".cd-assign-cb").forEach((cb) => {
            cb.checked = false;
          });
          updateAssignSelectionUi();
        });
    } else if (
      selectAllCb?.checked &&
      assignSelectState.shownAssignable > 0 &&
      assignSelectState.totalAssignable > assignSelectState.shownAssignable
    ) {
      banner.style.display = "flex";
      banner.style.alignItems = "center";
      banner.style.justifyContent = "space-between";
      banner.style.gap = "0.75rem";
      banner.innerHTML = `
        <span>All <strong>${assignSelectState.shownAssignable.toLocaleString()}</strong> shown contacts on this page are selected.</span>
        <button type="button" id="cd-select-all-matching-btn" class="btn btn-primary btn-xs">Select all ${assignSelectState.totalAssignable.toLocaleString()} matching contacts</button>
      `;
      document
        .getElementById("cd-select-all-matching-btn")
        ?.addEventListener("click", () => {
          assignSelectState.selectAllMatching = true;
          updateAssignSelectionUi();
        });
    } else {
      banner.style.display = "none";
      banner.innerHTML = "";
    }
  }

  async function loadAssignContacts() {
    const tbody = document.getElementById("cd-assign-tbody");
    if (!tbody) return;
    const domainSelect = document.getElementById("cd-assign-domain-filter");
    const searchInput = document.getElementById("cd-assign-search-input");
    const badgeEl = document.getElementById("cd-assign-count-badge");
    const domain = domainSelect?.value || "";
    const search = searchInput?.value || "";
    const excludeParam = currentCampaignDetailId
      ? `&excludeCampaignId=${encodeURIComponent(currentCampaignDetailId)}`
      : "";

    const uniqueRes = await apiJson(
      `/api/contacts/unique?domain=${encodeURIComponent(domain)}&search=${encodeURIComponent(search)}${excludeParam}&limit=500`,
    );
    populateDomainSelect(
      domainSelect,
      uniqueRes.domains,
      uniqueRes.totalContacts,
      domain,
    );
    const unassigned = uniqueRes.contacts || [];
    const totalAssignable = Number(
      uniqueRes.filteredContacts ?? unassigned.length,
    );

    assignSelectState = {
      domain,
      search,
      shownAssignable: unassigned.length,
      totalAssignable,
      selectAllMatching: false,
    };

    if (badgeEl) {
      const total = Number(uniqueRes.totalContacts || 0).toLocaleString();
      badgeEl.textContent = `${unassigned.length} shown (${totalAssignable.toLocaleString()} assignable / ${total} total)`;
    }
    const assignSelectAll = document.getElementById("cd-assign-select-all");
    if (assignSelectAll) assignSelectAll.checked = false;

    tbody.innerHTML =
      unassigned.length === 0
        ? `<tr><td colspan="5" class="text-center">No matching unassigned contacts (try clearing filters or import more on the Contacts page).</td></tr>`
        : unassigned
            .map(
              (u) => `
          <tr>
            <td><input type="checkbox" class="cd-assign-cb" value="${u.id}"></td>
            <td>${esc(u.name)}</td>
            <td>${esc(u.email)}</td>
            <td>${esc(u.company)}</td>
            <td>${esc(u.role)}</td>
          </tr>
        `,
            )
            .join("");

    tbody.querySelectorAll(".cd-assign-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (!cb.checked) assignSelectState.selectAllMatching = false;
        updateAssignSelectionUi();
      });
    });
    updateAssignSelectionUi();
  }

  // Campaign Detail Page
  const cdContactsState = {
    campaignId: null,
    status: "ALL",
    search: "",
    page: 1,
    limit: 50,
    unsentTotalCount: 0,
    overallTotalCount: 0,
  };

  function resetCdContactsFilters(campaignId) {
    cdContactsState.campaignId = campaignId;
    cdContactsState.status = "ALL";
    cdContactsState.search = "";
    cdContactsState.page = 1;
    const statusSel = document.getElementById("cd-contacts-status-filter");
    if (statusSel) statusSel.value = "ALL";
    const searchInput = document.getElementById("cd-contacts-search-input");
    if (searchInput) searchInput.value = "";
    const limitSel = document.getElementById("cd-contacts-limit-select");
    cdContactsState.limit = Number(limitSel?.value) || 50;
  }

  function buildCdContactsQueryParams() {
    const params = new URLSearchParams({
      page: String(cdContactsState.page),
      limit: String(cdContactsState.limit),
    });
    if (cdContactsState.status && cdContactsState.status !== "ALL") {
      params.set("status", cdContactsState.status);
    }
    if (cdContactsState.search.trim()) {
      params.set("search", cdContactsState.search.trim());
    }
    return params;
  }

  function updateImmediateSendLabel() {
    const immBtn = document.getElementById("cd-immediate-send-btn");
    if (!immBtn) return;
    const checkedCount = document.querySelectorAll(".cd-contact-cb:checked").length;
    const span = immBtn.querySelector("span");
    if (span) {
      span.textContent =
        checkedCount > 0
          ? `Immediate Send (${checkedCount} selected)`
          : `Immediate Send All Unsent (${cdContactsState.unsentTotalCount.toLocaleString()})`;
    }
  }

  function renderCampaignContactsSection(campaignId, contacts, meta) {
    const badgeEl = document.getElementById("cd-contacts-count-badge");
    const paginationEl = document.getElementById("cd-contacts-pagination");
    const selectAllContactsCb = document.getElementById("cd-contacts-select-all");
    const contactsBody = document.getElementById("cd-contacts-tbody");
    if (!contactsBody) return;

    const filteredTotal = Number(meta.contactsTotal ?? contacts.length);
    const overallTotal = Number(cdContactsState.overallTotalCount ?? filteredTotal);
    const page = Number(meta.page || cdContactsState.page);
    const totalPages = Number(meta.totalPages || 1);
    const limit = Number(meta.limit || cdContactsState.limit);
    const isFiltered =
      (cdContactsState.status && cdContactsState.status !== "ALL") ||
      Boolean(cdContactsState.search.trim());

    if (badgeEl) {
      badgeEl.textContent = isFiltered
        ? `${filteredTotal.toLocaleString()} matching / ${overallTotal.toLocaleString()} total`
        : `${overallTotal.toLocaleString()} total`;
    }

    if (selectAllContactsCb) {
      selectAllContactsCb.checked = false;
      selectAllContactsCb.onchange = (e) => {
        document.querySelectorAll(".cd-contact-cb").forEach((cb) => {
          cb.checked = e.target.checked;
        });
        updateImmediateSendLabel();
      };
    }

    const contactRowsHtml = contacts
      .map((row) => {
        const canSend = ["QUEUED", "SCHEDULED", "FAILED"].includes(
          row.campaign_status,
        );
        return `
        <tr>
          <td>${
            canSend
              ? `<input type="checkbox" class="cd-contact-cb" value="${row.id}" aria-label="Select ${esc(row.email)}">`
              : `<input type="checkbox" disabled title="Already sent or terminal (${esc(row.campaign_status)})">`
          }</td>
          <td>${esc(row.name)}</td>
          <td>${esc(row.email)}</td>
          <td>${esc(row.company)}</td>
          <td><span class="status-pill status-${esc((row.campaign_status || "queued").toLowerCase())}">${esc(row.campaign_status)}</span></td>
          <td>${fmtDate(row.scheduled_at)}</td>
          <td>${fmtDate(row.sent_at)}</td>
          <td>${row.opened_at ? `${fmtDate(row.opened_at)} (${row.open_count || 1})` : "—"}</td>
          <td>${fmtDate(row.replied_at)}</td>
          <td class="btn-row">
            <button class="btn btn-secondary btn-xs cd-preview-contact" data-contact-id="${row.id}">Preview</button>
            ${
              ["QUEUED", "SCHEDULED"].includes(row.campaign_status)
                ? `<button class="btn btn-danger btn-xs cd-cancel-contact" data-contact-id="${row.id}">Cancel</button>`
                : ""
            }
            <button class="btn btn-danger btn-xs cd-block-contact" data-email="${esc(row.email)}">Block</button>
          </td>
        </tr>
      `;
      })
      .join("");

    contactsBody.innerHTML =
      contacts.length === 0
        ? `<tr><td colspan="10" class="text-center">${
            isFiltered
              ? "No campaign contacts match the current status/search filter."
              : 'No contacts assigned yet. Use "Add Contacts" tab.'
          }</td></tr>`
        : contactRowsHtml;

    renderPaginationBar(paginationEl, {
      page,
      totalPages,
      total: filteredTotal,
      limit,
      shown: contacts.length,
      itemLabel: "contacts",
      onPageChange: (nextPage) => {
        cdContactsState.page = nextPage;
        loadCampaignDetailContacts();
      },
    });

    contactsBody.querySelectorAll(".cd-contact-cb").forEach((cb) => {
      cb.addEventListener("change", updateImmediateSendLabel);
    });
    updateImmediateSendLabel();

    contactsBody.querySelectorAll(".cd-preview-contact").forEach((btn) => {
      btn.addEventListener("click", () =>
        showRenderedPreviewModal(campaignId, Number(btn.dataset.contactId)),
      );
    });
    contactsBody.querySelectorAll(".cd-cancel-contact").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!window.confirm("Cancel sending to this contact?")) return;
        await apiJson(
          `/api/campaigns/${campaignId}/contacts/${btn.dataset.contactId}/cancel`,
          { method: "POST" },
        );
        loadCampaignDetail(campaignId);
      });
    });
    contactsBody.querySelectorAll(".cd-block-contact").forEach((btn) => {
      btn.addEventListener("click", () => {
        blockEmailAddress(btn.dataset.email, "Blocked from campaign", () =>
          loadCampaignDetail(campaignId),
        );
      });
    });
  }

  async function loadCampaignDetailContacts() {
    const campaignId = cdContactsState.campaignId || currentCampaignDetailId;
    if (!campaignId) return;
    const contactsBody = document.getElementById("cd-contacts-tbody");
    try {
      const params = buildCdContactsQueryParams();
      const data = await apiJson(
        `/api/campaigns/${campaignId}/contacts?${params.toString()}`,
      );
      const totalPages = Number(data.totalPages || 1);
      if (cdContactsState.page > totalPages) {
        cdContactsState.page = totalPages;
        return loadCampaignDetailContacts();
      }
      renderCampaignContactsSection(campaignId, data.contacts || [], data);
    } catch (err) {
      if (contactsBody) {
        contactsBody.innerHTML = `<tr><td colspan="10" class="text-center error-text">${esc(err.message)}</td></tr>`;
      }
    }
  }

  async function openCampaignDetail(campaignId) {
    currentCampaignDetailId = campaignId;
    resetCdContactsFilters(campaignId);
    if (window.mailplotNavigate) {
      window.mailplotNavigate("campaign-detail", campaignId);
    }
  }

  async function loadCampaignDetail(campaignId) {
    if (!campaignId) return;
    if (cdContactsState.campaignId !== campaignId) {
      resetCdContactsFilters(campaignId);
    }
    try {
      const params = buildCdContactsQueryParams();
      const data = await apiJson(`/api/campaigns/${campaignId}?${params.toString()}`);
      const c = data.campaign;
      const s = c.stats;
      document.getElementById("cd-title").textContent = c.name;
      const badge = document.getElementById("cd-status-badge");
      badge.textContent = c.status;
      badge.className = `status-pill status-${c.status.toLowerCase()}`;

      const actionsEl = document.getElementById("cd-actions");
      const unsentTotalCount =
        Number(s.queued || 0) + Number(s.scheduled || 0) + Number(s.failed || 0);
      cdContactsState.unsentTotalCount = unsentTotalCount;
      cdContactsState.overallTotalCount = Number(s.total_contacts || 0);
      const btns = [];
      if (["DRAFT", "SCHEDULED"].includes(c.status)) {
        btns.push(`<button class="btn btn-primary" id="cd-start-btn">Start</button>`);
      }
      if (c.status !== "CANCELLED" && unsentTotalCount > 0) {
        btns.push(
          `<button class="btn btn-primary" id="cd-immediate-send-btn" type="button" title="Send selected or all unsent emails with 1s delay"><i class="fa-solid fa-bolt"></i> <span>Immediate Send (${unsentTotalCount.toLocaleString()})</span></button>`,
        );
      }
      if (c.status === "RUNNING") {
        btns.push(`<button class="btn btn-secondary" id="cd-pause-btn">Pause</button>`);
      }
      if (c.status === "PAUSED") {
        btns.push(`<button class="btn btn-primary" id="cd-resume-btn">Resume</button>`);
      }
      if (!["COMPLETED", "CANCELLED"].includes(c.status)) {
        btns.push(`<button class="btn btn-danger" id="cd-cancel-btn">Cancel Campaign</button>`);
      }
      btns.push(`<button class="btn btn-secondary" id="cd-sync-replies-btn">Sync Replies</button>`);
      actionsEl.innerHTML = btns.join("");

      document
        .getElementById("cd-immediate-send-btn")
        ?.addEventListener("click", async () => {
          const selectedIds = Array.from(
            document.querySelectorAll(".cd-contact-cb:checked"),
          ).map((cb) => Number(cb.value));
          const targetCount =
            selectedIds.length > 0 ? selectedIds.length : unsentTotalCount;
          const label =
            selectedIds.length > 0
              ? `${selectedIds.length} selected unsent contact(s)`
              : `all ${unsentTotalCount.toLocaleString()} unsent contact(s)`;
          if (
            !window.confirm(
              `Immediately send ${label} in this campaign with a 1-second delay between each email?`,
            )
          ) {
            return;
          }
          const immBtn = document.getElementById("cd-immediate-send-btn");
          if (immBtn) immBtn.disabled = true;
          try {
            const res = await apiJson(
              `/api/campaigns/${c.id}/immediate-send`,
              {
                method: "POST",
                body: JSON.stringify(
                  selectedIds.length > 0 ? { contact_ids: selectedIds } : {},
                ),
              },
            );
            if (res.failedValidationCount > 0) {
              alert(
                `Queued ${res.queuedCount} email(s) with 1s delay. ${res.failedValidationCount} skipped due to missing template variables.`,
              );
            }
            await loadCampaignDetail(c.id);
            let ticks = 0;
            const maxTicks = Math.min(180, targetCount + 5);
            const timer = setInterval(async () => {
              ticks += 1;
              if (
                ticks > maxTicks ||
                currentCampaignDetailId !== c.id ||
                currentActivePage !== "campaign-detail"
              ) {
                clearInterval(timer);
                return;
              }
              await loadCampaignDetail(c.id);
              const badgeText = document.getElementById("cd-status-badge")?.textContent;
              if (badgeText && badgeText !== "RUNNING") {
                clearInterval(timer);
              }
            }, 1200);
          } catch (err) {
            alert(err.message);
            if (immBtn) immBtn.disabled = false;
          }
        });

      document.getElementById("cd-start-btn")?.addEventListener("click", async () => {
        if (!window.confirm("Start this campaign?")) return;
        try {
          const res = await apiJson(`/api/campaigns/${c.id}/start`, {
            method: "POST",
            body: "{}",
          });
          if (res.schedulingInBackground) {
            alert(
              `Campaign started! Initial ${Number(res.scheduledCount || 0).toLocaleString()} email(s) scheduled; remaining contacts are being scheduled in the background.`,
            );
          }
          loadCampaignDetail(c.id);
        } catch (err) {
          alert(err.message);
        }
      });
      document.getElementById("cd-pause-btn")?.addEventListener("click", async () => {
        await apiJson(`/api/campaigns/${c.id}/pause`, { method: "POST" });
        loadCampaignDetail(c.id);
      });
      document.getElementById("cd-resume-btn")?.addEventListener("click", async () => {
        await apiJson(`/api/campaigns/${c.id}/resume`, { method: "POST" });
        loadCampaignDetail(c.id);
      });
      document.getElementById("cd-cancel-btn")?.addEventListener("click", async () => {
        if (!window.confirm("Cancel this campaign? Pending unsent emails will be cancelled.")) return;
        await apiJson(`/api/campaigns/${c.id}/cancel`, { method: "POST" });
        loadCampaignDetail(c.id);
      });
      document.getElementById("cd-sync-replies-btn")?.addEventListener("click", async () => {
        try {
          const r = await apiJson(`/api/campaigns/${c.id}/sync-replies`, { method: "POST" });
          alert(
            r.dryRun
              ? "Reply polling is skipped in DRY_RUN mode."
              : `Checked ${r.checkedThreads} thread(s): ${r.repliesDetected} replies, ${r.bouncesDetected} bounces.`,
          );
          loadCampaignDetail(c.id);
        } catch (err) {
          alert(err.message);
        }
      });

      const pct =
        s.total_contacts > 0
          ? Math.round(((s.sent + s.failed + s.bounced) / s.total_contacts) * 100)
          : 0;
      const attachmentHtml = c.attachment_name
        ? `<a href="/api/campaigns/${c.id}/attachment" target="_blank" rel="noopener noreferrer">${esc(c.attachment_name)}</a> (${Math.max(1, Math.round((c.attachment_size || 0) / 1024))} KB) <button class="btn btn-danger btn-xs" id="cd-remove-attachment-btn" type="button" style="margin-left:0.4rem;">Remove</button>`
        : `<span class="muted-note">None attached</span>`;
      document.getElementById("cd-summary-grid").innerHTML = `
        <div class="cd-stat"><span>Contacts</span><strong>${s.total_contacts}</strong></div>
        <div class="cd-stat"><span>Sent</span><strong>${s.sent}</strong></div>
        <div class="cd-stat"><span>Remaining</span><strong>${s.remaining}</strong></div>
        <div class="cd-stat"><span>Replies</span><strong>${s.replies}</strong></div>
        <div class="cd-stat"><span>Open detected</span><strong>${s.open_detected}</strong></div>
        <div class="cd-stat"><span>Failed / Bounced</span><strong>${s.failed} / ${s.bounced}</strong></div>
        <div class="cd-stat"><span>Window</span><strong>${esc(c.start_time)}–${esc(c.end_time)} (${esc(c.timezone)})</strong></div>
        <div class="cd-stat"><span>Progress</span><strong>${pct}%</strong></div>
        <div class="cd-stat"><span>PDF Resume</span><strong>${attachmentHtml}</strong></div>
      `;

      document
        .getElementById("cd-remove-attachment-btn")
        ?.addEventListener("click", async () => {
          if (!window.confirm("Remove the attached PDF resume from this campaign?")) {
            return;
          }
          try {
            await apiJson(`/api/campaigns/${c.id}/attachment`, { method: "DELETE" });
            loadCampaignDetail(c.id);
          } catch (err) {
            alert(err.message);
          }
        });

      // Contacts tab
      const totalContactPages = Number(data.totalPages || 1);
      if (cdContactsState.page > totalContactPages) {
        cdContactsState.page = totalContactPages;
        return loadCampaignDetail(campaignId);
      }
      renderCampaignContactsSection(c.id, data.contacts || [], data);

      // Events tab
      document.getElementById("cd-events-tbody").innerHTML =
        data.events.length === 0
          ? `<tr><td colspan="4" class="text-center">No events recorded yet.</td></tr>`
          : data.events
              .map(
                (ev) => `
          <tr>
            <td>${fmtDate(ev.created_at)}</td>
            <td><span class="badge">${esc(ev.event_type)}</span></td>
            <td>${esc(ev.contact_email || "—")}</td>
            <td><code>${esc(ev.details)}</code></td>
          </tr>
        `,
              )
              .join("");

      // Errors tab
      document.getElementById("cd-errors-tbody").innerHTML =
        data.errors.length === 0
          ? `<tr><td colspan="4" class="text-center">No errors.</td></tr>`
          : data.errors
              .map(
                (er) => `
          <tr>
            <td>${esc(er.name)}</td>
            <td>${esc(er.email)}</td>
            <td>${esc(er.campaign_status)}</td>
            <td class="error-text">${esc(er.error_message)}</td>
          </tr>
        `,
              )
              .join("");

      // Replies tab
      document.getElementById("cd-replies-tbody").innerHTML =
        data.replies.length === 0
          ? `<tr><td colspan="5" class="text-center">No replies detected yet.</td></tr>`
          : data.replies
              .map(
                (rp) => `
          <tr>
            <td>${esc(rp.name)}</td>
            <td>${esc(rp.email)}</td>
            <td>${fmtDate(rp.replied_at)}</td>
            <td>${esc(rp.reply_snippet || "Reply detected in thread")}</td>
            <td><code>${esc(rp.provider_thread_id || "—")}</code></td>
          </tr>
        `,
              )
              .join("");

      // Load assign-contacts list
      await loadAssignContacts();
    } catch (err) {
      alert(err.message);
    }
  }

  document.getElementById("back-to-campaigns-btn")?.addEventListener("click", () => {
    window.mailplotNavigate("campaigns");
  });

  document
    .getElementById("cd-contacts-status-filter")
    ?.addEventListener("change", (e) => {
      cdContactsState.status = e.target.value || "ALL";
      cdContactsState.page = 1;
      loadCampaignDetailContacts();
    });
  document
    .getElementById("cd-contacts-limit-select")
    ?.addEventListener("change", (e) => {
      cdContactsState.limit = Number(e.target.value) || 50;
      cdContactsState.page = 1;
      loadCampaignDetailContacts();
    });
  document.getElementById("cd-contacts-search-input")?.addEventListener(
    "input",
    debounce((e) => {
      cdContactsState.search = e.target.value || "";
      cdContactsState.page = 1;
      loadCampaignDetailContacts();
    }, 250),
  );

  document.querySelectorAll(".cd-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document
        .querySelectorAll(".cd-tab-btn")
        .forEach((b) => b.classList.remove("active"));
      document
        .querySelectorAll(".cd-tab-panel")
        .forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.cdTab)?.classList.add("active");
    });
  });

  document
    .getElementById("cd-assign-domain-filter")
    ?.addEventListener("change", () => {
      loadAssignContacts().catch((err) => alert(err.message));
    });
  document
    .getElementById("cd-assign-search-input")
    ?.addEventListener("input", () => {
      loadAssignContacts().catch((err) => alert(err.message));
    });

  document
    .getElementById("cd-assign-select-all")
    ?.addEventListener("change", (e) => {
      if (!e.target.checked) assignSelectState.selectAllMatching = false;
      document.querySelectorAll(".cd-assign-cb").forEach((cb) => {
        cb.checked = e.target.checked;
      });
      updateAssignSelectionUi();
    });

  document
    .getElementById("cd-add-selected-contacts-btn")
    ?.addEventListener("click", async () => {
      const btn = document.getElementById("cd-add-selected-contacts-btn");
      if (assignSelectState.selectAllMatching) {
        const filterDesc = assignSelectState.domain
          ? ` matching @${assignSelectState.domain}`
          : assignSelectState.search
            ? ` matching "${assignSelectState.search}"`
            : "";
        if (
          !window.confirm(
            `Add all ${assignSelectState.totalAssignable.toLocaleString()} assignable contacts${filterDesc} to this campaign?`,
          )
        ) {
          return;
        }
        try {
          if (btn) {
            btn.disabled = true;
            btn.textContent = "Adding contacts...";
          }
          const res = await apiJson(
            `/api/campaigns/${currentCampaignDetailId}/contacts`,
            {
              method: "POST",
              body: JSON.stringify({
                select_all_matching: true,
                domain: assignSelectState.domain || undefined,
                search: assignSelectState.search || undefined,
              }),
            },
          );
          alert(
            `Added ${Number(res.added || 0).toLocaleString()} contact(s) to campaign.${res.blockedSkipped > 0 ? ` ${res.blockedSkipped} skipped due to Global Blocklist.` : ""}`,
          );
          loadCampaignDetail(currentCampaignDetailId);
        } catch (err) {
          alert(err.message);
        } finally {
          if (btn) btn.disabled = false;
        }
        return;
      }

      const ids = Array.from(document.querySelectorAll(".cd-assign-cb:checked")).map(
        (cb) => Number(cb.value),
      );
      if (ids.length === 0) {
        alert("Select at least one contact");
        return;
      }
      try {
        if (btn) btn.disabled = true;
        const res = await apiJson(
          `/api/campaigns/${currentCampaignDetailId}/contacts`,
          {
            method: "POST",
            body: JSON.stringify({ contact_ids: ids }),
          },
        );
        if (res.blockedSkipped > 0) {
          alert(
            `Added ${res.added} contact(s). ${res.blockedSkipped} contact(s) were skipped because they are on the Global Blocklist.`,
          );
        }
        loadCampaignDetail(currentCampaignDetailId);
      } catch (err) {
        alert(err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

  // Campaign Modal (Create / Edit / Template Preview)
  const campaignModal = document.getElementById("campaign-modal");
  const campaignForm = document.getElementById("campaign-form");

  async function openCampaignModal(campaignId = null) {
    const [accRes, contactsRes] = await Promise.all([
      apiJson("/api/outreach-accounts"),
      apiJson("/api/contacts/unique"),
    ]);
    cachedUniqueContacts = contactsRes.contacts || [];

    const accContainer = document.getElementById("cm-accounts-list");
    const accounts = accRes.accounts || [];

    let existing = null;
    if (campaignId) {
      const det = await apiJson(`/api/campaigns/${campaignId}`);
      existing = det.campaign;
    }

    document.getElementById("cm-modal-title").textContent = existing
      ? `Edit Campaign: ${existing.name}`
      : "Create Campaign";
    document.getElementById("cm-id").value = existing ? existing.id : "";
    document.getElementById("cm-name").value = existing ? existing.name : "";
    document.getElementById("cm-description").value = existing
      ? existing.description
      : "";
    document.getElementById("cm-timezone").value = existing
      ? existing.timezone
      : "Asia/Kolkata";
    document.getElementById("cm-start-date").value = existing?.start_date || "";
    document.getElementById("cm-start-time").value = existing
      ? existing.start_time
      : "09:00";
    document.getElementById("cm-end-time").value = existing
      ? existing.end_time
      : "18:00";
    document.getElementById("cm-daily-limit").value = existing
      ? existing.daily_limit
      : 50;
    document.getElementById("cm-min-interval").value = existing
      ? existing.min_interval_seconds
      : 480;
    document.getElementById("cm-max-interval").value = existing
      ? existing.max_interval_seconds
      : 1020;
    document.getElementById("cm-subject").value = existing
      ? existing.subject_template
      : "Referral request for {{role}} at {{company}}";
    document.getElementById("cm-body").value = existing
      ? existing.body_template
      : "Hi {{name}},\n\nI came across your profile while looking at opportunities at {{company}} ({{role}}).\nI'm currently looking for backend/SDE opportunities and wanted to ask if you would be comfortable referring me.\n\nJob link: {{job_url}}\n\nRegards,\nShivam";
    document.getElementById("cm-open-tracking").checked = Boolean(
      existing?.open_tracking_enabled,
    );

    const resumeInput = document.getElementById("cm-resume-input");
    if (resumeInput) resumeInput.value = "";
    const resumeCurrent = document.getElementById("cm-resume-current");
    if (resumeCurrent) {
      if (existing?.attachment_name) {
        resumeCurrent.style.display = "flex";
        resumeCurrent.innerHTML = `
          <span>Currently attached: <a href="/api/campaigns/${existing.id}/attachment" target="_blank" rel="noopener noreferrer">${esc(existing.attachment_name)}</a> (${Math.max(1, Math.round((existing.attachment_size || 0) / 1024))} KB)</span>
          <button type="button" id="cm-resume-remove-btn" class="btn btn-danger btn-xs">Remove PDF</button>
        `;
        document
          .getElementById("cm-resume-remove-btn")
          ?.addEventListener("click", async () => {
            if (!window.confirm("Remove the attached PDF resume?")) return;
            try {
              await apiJson(`/api/campaigns/${existing.id}/attachment`, {
                method: "DELETE",
              });
              resumeCurrent.style.display = "none";
              resumeCurrent.innerHTML = "";
              loadCampaigns();
              if (currentActivePage === "campaign-detail" && currentCampaignDetailId === existing.id) {
                loadCampaignDetail(existing.id);
              }
            } catch (err) {
              alert(err.message);
            }
          });
      } else {
        resumeCurrent.style.display = "none";
        resumeCurrent.innerHTML = "";
      }
    }

    const activeDays = new Set(
      existing ? existing.days_of_week : [1, 2, 3, 4, 5],
    );
    document.querySelectorAll("#cm-days-row input").forEach((cb) => {
      cb.checked = activeDays.has(Number(cb.value));
    });

    const selectedAccountIds = new Set(
      existing ? existing.accounts.map((a) => a.id) : [],
    );
    accContainer.innerHTML =
      accounts.length === 0
        ? `<span class="muted-note">No Gmail OAuth accounts connected yet. Connect one on Sending Accounts.</span>`
        : accounts
            .map(
              (a) => `
          <label class="inline-check">
            <input type="checkbox" class="cm-account-cb" value="${a.id}" ${selectedAccountIds.has(a.id) ? "checked" : ""}>
            ${esc(a.email)} (${esc(a.status)}, ${a.remaining_capacity}/${a.daily_limit} left)
          </label>
        `,
            )
            .join("");

    const previewSelect = document.getElementById("cm-preview-contact");
    previewSelect.innerHTML =
      cachedUniqueContacts.length === 0
        ? `<option value="">(No imported contacts yet — sample preview)</option>`
        : cachedUniqueContacts
            .map(
              (ct) =>
                `<option value="${ct.id}">${esc(ct.name || ct.email)} — ${esc(ct.company || ct.email)}</option>`,
            )
            .join("");
    document.getElementById("cm-preview-output").innerHTML = "";
    campaignModal.style.display = "flex";
  }

  document.querySelectorAll(".var-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      const textarea = document.getElementById("cm-body");
      const token = `{{${pill.dataset.var}}}`;
      const start = textarea.selectionStart || 0;
      const end = textarea.selectionEnd || 0;
      textarea.value =
        textarea.value.slice(0, start) + token + textarea.value.slice(end);
      textarea.focus();
      textarea.setSelectionRange(start + token.length, start + token.length);
    });
  });

  document.getElementById("cm-run-preview-btn")?.addEventListener("click", () => {
    const contactId = Number(document.getElementById("cm-preview-contact").value);
    const contact =
      cachedUniqueContacts.find((c) => c.id === contactId) || {
        name: "Alex Rivera",
        email: "alex@example.com",
        company: "Example Corp",
        role: "Senior Backend Engineer",
        job_url: "https://example.com/jobs/123",
        linkedin_url: "https://linkedin.com/in/alex",
      };
    const subjTpl = document.getElementById("cm-subject").value;
    const bodyTpl = document.getElementById("cm-body").value;
    const missing = [];
    const render = (tpl) =>
      tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (full, k) => {
        const val = contact[k];
        if (!val || !String(val).trim()) {
          if (!missing.includes(k)) missing.push(k);
          return full;
        }
        return String(val).trim();
      });
    const renderedSubj = render(subjTpl);
    const renderedBody = render(bodyTpl);
    const out = document.getElementById("cm-preview-output");
    out.innerHTML = `
      ${
        missing.length > 0
          ? `<div class="warn-banner">Missing variables for this contact: ${esc(missing.join(", "))} (Sending will be blocked until populated)</div>`
          : ""
      }
      <div><strong>To:</strong> ${esc(contact.email)}</div>
      <div><strong>Subject:</strong> ${esc(renderedSubj)}</div>
      <pre class="preview-pre">${esc(renderedBody)}</pre>
    `;
  });

  campaignForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = document.getElementById("cm-id").value;
    const days = Array.from(
      document.querySelectorAll("#cm-days-row input:checked"),
    ).map((cb) => Number(cb.value));
    const accountIds = Array.from(
      document.querySelectorAll(".cm-account-cb:checked"),
    ).map((cb) => Number(cb.value));

    const payload = {
      name: document.getElementById("cm-name").value,
      description: document.getElementById("cm-description").value,
      timezone: document.getElementById("cm-timezone").value,
      start_date: document.getElementById("cm-start-date").value || null,
      start_time: document.getElementById("cm-start-time").value,
      end_time: document.getElementById("cm-end-time").value,
      daily_limit: Number(document.getElementById("cm-daily-limit").value),
      min_interval_seconds: Number(
        document.getElementById("cm-min-interval").value,
      ),
      max_interval_seconds: Number(
        document.getElementById("cm-max-interval").value,
      ),
      days_of_week: days,
      account_ids: accountIds,
      subject_template: document.getElementById("cm-subject").value,
      body_template: document.getElementById("cm-body").value,
      open_tracking_enabled: document.getElementById("cm-open-tracking").checked,
    };

    try {
      let savedId = id ? Number(id) : null;
      if (id) {
        await apiJson(`/api/campaigns/${id}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
      } else {
        const created = await apiJson("/api/campaigns", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        savedId = created.campaign?.id || null;
      }

      const resumeFile = document.getElementById("cm-resume-input")?.files?.[0];
      if (resumeFile && savedId) {
        const fd = new FormData();
        fd.append("file", resumeFile);
        const uploadResp = await fetch(`/api/campaigns/${savedId}/attachment`, {
          method: "POST",
          body: fd,
        });
        const uploadJson = await uploadResp.json().catch(() => ({}));
        if (!uploadResp.ok) {
          throw new Error(
            uploadJson.error || `PDF upload failed (${uploadResp.status})`,
          );
        }
      }

      campaignModal.style.display = "none";
      loadCampaigns();
      loadOutreachDashboard();
      if (currentActivePage === "campaign-detail" && savedId === currentCampaignDetailId) {
        loadCampaignDetail(savedId);
      }
    } catch (err) {
      alert(err.message);
    }
  });

  document.getElementById("cm-close-btn")?.addEventListener("click", () => {
    campaignModal.style.display = "none";
  });
  document.getElementById("cm-cancel-btn")?.addEventListener("click", () => {
    campaignModal.style.display = "none";
  });
  document
    .getElementById("create-campaign-btn")
    ?.addEventListener("click", () => openCampaignModal());
  document
    .getElementById("dash-new-campaign-btn")
    ?.addEventListener("click", () => openCampaignModal());
  document
    .getElementById("dash-import-csv-btn")
    ?.addEventListener("click", () => window.mailplotNavigate("contacts"));

  // CSV Import & Outreach Contacts Page
  const csvFileInput = document.getElementById("csv-file-input");
  const csvPreviewBtn = document.getElementById("csv-preview-btn");
  const csvCommitBtn = document.getElementById("csv-commit-btn");
  const csvDownloadErrorsBtn = document.getElementById("csv-download-errors-btn");
  const csvPreviewArea = document.getElementById("csv-preview-area");

  function buildCsvFormData(file, mapping, updateExisting = false) {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("mapping", JSON.stringify(mapping || {}));
    fd.append("updateExisting", updateExisting ? "true" : "false");
    return fd;
  }

  async function runCsvPreview(mappingOverride = null) {
    if (mappingOverride) lastCsvMapping = mappingOverride;
    if (csvFileInput?.files?.[0] && !mappingOverride) {
      lastCsvFile = csvFileInput.files[0];
      lastCsvMapping = {};
    }
    if (!lastCsvFile) {
      alert("Select a CSV file first.");
      return;
    }
    const updateExisting = Boolean(
      document.getElementById("csv-update-existing")?.checked,
    );
    const res = await apiJson("/api/contacts/import/preview", {
      method: "POST",
      body: buildCsvFormData(lastCsvFile, lastCsvMapping, updateExisting),
    });
    const p = res.preview;
    lastCsvMapping = p.mapping || {};
    csvCommitBtn.disabled = p.summary.validRows === 0;
    csvDownloadErrorsBtn.disabled =
      p.summary.invalidRows + p.summary.duplicateRows === 0;

    const fields = ["name", "email", "company", "role", "job_url", "linkedin_url"];
    const mappingHtml = fields
      .map(
        (f) => `
      <label class="map-field">
        <span>${f}</span>
        <select class="csv-map-select" data-field="${f}">
          <option value="">(Unmapped)</option>
          ${p.headers
            .map(
              (h) =>
                `<option value="${esc(h)}" ${p.mapping[f] === h ? "selected" : ""}>${esc(h)}</option>`,
            )
            .join("")}
        </select>
      </label>
    `,
      )
      .join("");

    const errorsList = [...p.invalidRows, ...p.duplicateRows].slice(0, 15);
    csvPreviewArea.style.display = "block";
    csvPreviewArea.innerHTML = `
      <div class="csv-summary-row">
        <span class="badge">Total: ${p.summary.totalRows}</span>
        <span class="badge badge-green">Valid: ${p.summary.validRows}</span>
        <span class="badge badge-red">Invalid: ${p.summary.invalidRows}</span>
        <span class="badge badge-amber">Duplicate: ${p.summary.duplicateRows}</span>
        <span class="badge badge-red">Missing Email: ${p.summary.missingEmailRows}</span>
      </div>
      <div class="csv-mapping-grid">${mappingHtml}</div>
      ${
        errorsList.length > 0
          ? `<div class="csv-errors-box">
               <strong>Issues detected (${p.invalidRows.length + p.duplicateRows.length}):</strong>
               <ul>${errorsList.map((e) => `<li>Row ${e.rowNumber}: ${esc(e.reason)}</li>`).join("")}</ul>
             </div>`
          : ""
      }
    `;

    csvPreviewArea.querySelectorAll(".csv-map-select").forEach((sel) => {
      sel.addEventListener("change", () => {
        const nextMap = { ...lastCsvMapping };
        if (sel.value) nextMap[sel.dataset.field] = sel.value;
        else delete nextMap[sel.dataset.field];
        runCsvPreview(nextMap);
      });
    });
  }

  csvPreviewBtn?.addEventListener("click", () =>
    runCsvPreview().catch((e) => alert(e.message)),
  );
  csvCommitBtn?.addEventListener("click", async () => {
    if (!lastCsvFile) {
      alert("Preview a CSV file first.");
      return;
    }
    try {
      const updateExisting = Boolean(
        document.getElementById("csv-update-existing")?.checked,
      );
      const res = await apiJson("/api/contacts/import/commit", {
        method: "POST",
        body: buildCsvFormData(lastCsvFile, lastCsvMapping, updateExisting),
      });
      const r = res.result;
      alert(
        `Imported ${r.inserted} new and updated ${r.updated} contact(s). Invalid: ${r.summary.invalidRows}, Duplicate: ${r.summary.duplicateRows}.`,
      );
      csvCommitBtn.disabled = true;
      loadContacts();
    } catch (err) {
      alert(err.message);
    }
  });

  csvDownloadErrorsBtn?.addEventListener("click", async () => {
    if (!lastCsvFile) return;
    try {
      const resp = await fetch("/api/contacts/import/error-report", {
        method: "POST",
        body: buildCsvFormData(lastCsvFile, lastCsvMapping),
      });
      if (!resp.ok) {
        const errJson = await resp.json().catch(() => ({}));
        throw new Error(errJson.error || `Error report failed (${resp.status})`);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "csv-import-errors.csv";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      alert(err.message);
    }
  });

  async function loadContacts() {
    const tbody = document.getElementById("outreach-contacts-tbody");
    if (!tbody) return;
    const status = document.getElementById("contacts-status-filter")?.value || "ALL";
    const domainSelect = document.getElementById("contacts-domain-filter");
    const domain = domainSelect?.value || "";
    const search = document.getElementById("contacts-search-input")?.value || "";
    const totalBadge = document.getElementById("contacts-total-badge");
    try {
      const data = await apiJson(
        `/api/contacts?status=${encodeURIComponent(status)}&domain=${encodeURIComponent(domain)}&search=${encodeURIComponent(search)}`,
      );
      populateDomainSelect(domainSelect, data.domains, data.totalContacts, domain);
      if (totalBadge) {
        const total = Number(data.totalContacts ?? 0);
        const filtered = Number(data.filteredContacts ?? data.contacts?.length ?? 0);
        const shown = (data.contacts || []).length;
        totalBadge.textContent =
          domain || search || (status && status !== "ALL")
            ? `${shown} shown (${filtered.toLocaleString()} matching / ${total.toLocaleString()} total)`
            : `Total: ${total.toLocaleString()} (${shown} shown)`;
      }
      if (!data.contacts || data.contacts.length === 0) {
        tbody.innerHTML = `<tr><td colspan="11" class="text-center"><div class="empty-state"><i class="fa-solid fa-address-book"></i><p>No matching outreach contacts.</p></div></td></tr>`;
        return;
      }
      tbody.innerHTML = data.contacts
        .map(
          (c) => `
        <tr>
          <td>${esc(c.name)}</td>
          <td>${esc(c.email)}</td>
          <td>${esc(c.company)}</td>
          <td>${esc(c.role)}</td>
          <td>${esc(c.campaign_name || "Unassigned")}</td>
          <td><span class="status-pill status-${esc((c.campaign_status || "unassigned").toLowerCase())}">${esc(c.campaign_status || "UNASSIGNED")}</span></td>
          <td>${fmtDate(c.scheduled_at)}</td>
          <td>${fmtDate(c.sent_at)}</td>
          <td>${c.opened_at ? `Open detected (${c.open_count || 1})` : "—"}</td>
          <td>${fmtDate(c.replied_at)}</td>
          <td class="btn-row">
            <button class="btn btn-secondary btn-xs oc-view" data-contact='${esc(JSON.stringify({ name: c.name, email: c.email, company: c.company, role: c.role, job_url: c.job_url, linkedin_url: c.linkedin_url, reply_snippet: c.reply_snippet, provider_thread_id: c.provider_thread_id, error_message: c.error_message }))}'>View</button>
            ${c.campaign_id ? `<button class="btn btn-secondary btn-xs oc-preview" data-campaign-id="${c.campaign_id}" data-contact-id="${c.id}">Preview email</button>` : ""}
            ${c.campaign_id && ["QUEUED", "SCHEDULED"].includes(c.campaign_status) ? `<button class="btn btn-danger btn-xs oc-cancel" data-campaign-id="${c.campaign_id}" data-contact-id="${c.id}">Cancel</button>` : ""}
            <button class="btn btn-danger btn-xs oc-block" data-email="${esc(c.email)}">Block</button>
            ${c.provider_thread_id && !String(c.provider_thread_id).startsWith("dryrun-") ? `<a class="btn btn-secondary btn-xs" href="https://mail.google.com/mail/u/0/#all/${encodeURIComponent(c.provider_thread_id)}" target="_blank" rel="noopener noreferrer">Open conversation</a>` : ""}
          </td>
        </tr>
      `,
        )
        .join("");

      tbody.querySelectorAll(".oc-view").forEach((btn) => {
        btn.addEventListener("click", () => {
          const d = JSON.parse(btn.dataset.contact);
          showInfoModal(
            `Contact: ${d.name || d.email}`,
            `<div class="info-kv">
               <div><strong>Email:</strong> ${esc(d.email)}</div>
               <div><strong>Company:</strong> ${esc(d.company)}</div>
               <div><strong>Role:</strong> ${esc(d.role)}</div>
               <div><strong>Job URL:</strong> ${esc(d.job_url)}</div>
               <div><strong>LinkedIn:</strong> ${esc(d.linkedin_url)}</div>
               <div><strong>Thread ID:</strong> <code>${esc(d.provider_thread_id || "—")}</code></div>
               ${d.reply_snippet ? `<div><strong>Reply snippet:</strong> ${esc(d.reply_snippet)}</div>` : ""}
               ${d.error_message ? `<div class="error-text"><strong>Error:</strong> ${esc(d.error_message)}</div>` : ""}
             </div>`,
          );
        });
      });
      tbody.querySelectorAll(".oc-preview").forEach((btn) => {
        btn.addEventListener("click", () =>
          showRenderedPreviewModal(
            Number(btn.dataset.campaignId),
            Number(btn.dataset.contactId),
          ),
        );
      });
      tbody.querySelectorAll(".oc-cancel").forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (!window.confirm("Cancel scheduled email for this contact?")) return;
          await apiJson(
            `/api/campaigns/${btn.dataset.campaignId}/contacts/${btn.dataset.contactId}/cancel`,
            { method: "POST" },
          );
          loadContacts();
        });
      });
      tbody.querySelectorAll(".oc-block").forEach((btn) => {
        btn.addEventListener("click", () => {
          blockEmailAddress(btn.dataset.email, "Blocked from contacts", () =>
            loadContacts(),
          );
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="11" class="text-center error-text">${esc(err.message)}</td></tr>`;
    }
  }

  document
    .getElementById("contacts-domain-filter")
    ?.addEventListener("change", loadContacts);
  document
    .getElementById("contacts-status-filter")
    ?.addEventListener("change", loadContacts);
  document
    .getElementById("contacts-search-input")
    ?.addEventListener("input", loadContacts);
  document
    .getElementById("refresh-contacts-btn")
    ?.addEventListener("click", loadContacts);

  async function blockEmailAddress(email, defaultReason = "", onDone = null) {
    if (!email) return;
    if (
      !window.confirm(
        `Block "${email}" from ALL campaigns? Any queued or scheduled emails to this address will be cancelled and you will never email them.`,
      )
    ) {
      return;
    }
    try {
      const res = await apiJson("/api/blocklist", {
        method: "POST",
        body: JSON.stringify({ email, reason: defaultReason }),
      });
      if (res.cancelledPendingCount > 0) {
        alert(
          `Blocked ${res.blocked.email} and cancelled ${res.cancelledPendingCount} pending email(s).`,
        );
      }
      await loadBlocklist();
      if (onDone) await onDone();
    } catch (err) {
      alert(err.message);
    }
  }

  async function loadBlocklist() {
    const tbody = document.getElementById("blocklist-tbody");
    if (!tbody) return;
    try {
      const data = await apiJson("/api/blocklist");
      const items = data.blocked || [];
      if (items.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="text-center"><div class="empty-state"><i class="fa-solid fa-ban"></i><p>No blocked email addresses yet.</p></div></td></tr>`;
        return;
      }
      tbody.innerHTML = items
        .map(
          (b) => `
        <tr>
          <td><strong>${esc(b.email)}</strong></td>
          <td>${esc(b.reason || "—")}</td>
          <td>${fmtDate(b.created_at)}</td>
          <td>
            <button class="btn btn-secondary btn-xs bl-unblock" data-id="${b.id}" data-email="${esc(b.email)}">Unblock</button>
          </td>
        </tr>
      `,
        )
        .join("");

      tbody.querySelectorAll(".bl-unblock").forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (
            !window.confirm(
              `Unblock "${btn.dataset.email}" so they can be added to future campaigns?`,
            )
          ) {
            return;
          }
          try {
            await apiJson(`/api/blocklist/${btn.dataset.id}`, {
              method: "DELETE",
            });
            loadBlocklist();
          } catch (err) {
            alert(err.message);
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="text-center error-text">${esc(err.message)}</td></tr>`;
    }
  }

  document
    .getElementById("blocklist-form")
    ?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const emailInput = document.getElementById("blocklist-email-input");
      const reasonInput = document.getElementById("blocklist-reason-input");
      const email = (emailInput?.value || "").trim();
      const reason = (reasonInput?.value || "").trim();
      if (!email) return;
      try {
        const res = await apiJson("/api/blocklist", {
          method: "POST",
          body: JSON.stringify({ email, reason }),
        });
        if (emailInput) emailInput.value = "";
        if (reasonInput) reasonInput.value = "";
        if (res.cancelledPendingCount > 0) {
          alert(
            `Blocked ${res.blocked.email} and cancelled ${res.cancelledPendingCount} pending email(s).`,
          );
        }
        loadBlocklist();
        loadContacts();
      } catch (err) {
        alert(err.message);
      }
    });

  document
    .getElementById("refresh-blocklist-btn")
    ?.addEventListener("click", loadBlocklist);

  // Sending Accounts Page
  async function loadOutreachAccounts() {
    const tbody = document.getElementById("outreach-accounts-tbody");
    const notice = document.getElementById("oauth-config-notice");
    if (!tbody) return;
    try {
      const data = await apiJson("/api/outreach-accounts");
      if (notice) {
        if (!data.oauthConfigured) {
          notice.style.display = "block";
          notice.innerHTML = `<strong>Gmail OAuth not configured yet:</strong> Set <code>GMAIL_CLIENT_ID</code> and <code>GMAIL_CLIENT_SECRET</code> in <code>.env.job</code> to connect real Gmail accounts. You can still test the complete campaign pipeline in <code>DRY_RUN=true</code> mode.`;
        } else {
          notice.style.display = "none";
        }
      }
      if (!data.accounts || data.accounts.length === 0) {
        tbody.innerHTML = `<tr><td colspan="10" class="text-center"><div class="empty-state"><i class="fa-solid fa-at"></i><p>No OAuth Gmail sending accounts connected yet.</p></div></td></tr>`;
        return;
      }
      tbody.innerHTML = data.accounts
        .map(
          (a) => `
        <tr>
          <td><strong>${esc(a.email)}</strong></td>
          <td>${esc(a.provider)} (${esc(a.auth_type)})</td>
          <td><span class="status-pill status-${esc(a.status.toLowerCase())}">${esc(a.status)}</span></td>
          <td>${esc(a.auth_status)}</td>
          <td>${a.daily_limit}</td>
          <td>${a.sent_today}</td>
          <td>${a.remaining_capacity}</td>
          <td>${fmtDate(a.last_sent_at)}</td>
          <td class="error-text">${esc(a.last_error || "—")}</td>
          <td class="btn-row">
            <a class="btn btn-secondary btn-xs" href="/api/oauth/gmail/start?email=${encodeURIComponent(a.email)}">Reconnect</a>
            ${
              a.status === "ACTIVE"
                ? `<button class="btn btn-secondary btn-xs oa-pause" data-id="${a.id}">Pause</button>`
                : `<button class="btn btn-primary btn-xs oa-resume" data-id="${a.id}">Resume</button>`
            }
            <button class="btn btn-danger btn-xs oa-remove" data-id="${a.id}">Remove</button>
          </td>
        </tr>
      `,
        )
        .join("");

      tbody.querySelectorAll(".oa-pause").forEach((b) =>
        b.addEventListener("click", async () => {
          await apiJson(`/api/outreach-accounts/${b.dataset.id}/pause`, {
            method: "POST",
          });
          loadOutreachAccounts();
        }),
      );
      tbody.querySelectorAll(".oa-resume").forEach((b) =>
        b.addEventListener("click", async () => {
          try {
            await apiJson(`/api/outreach-accounts/${b.dataset.id}/resume`, {
              method: "POST",
            });
            loadOutreachAccounts();
          } catch (err) {
            alert(err.message);
          }
        }),
      );
      tbody.querySelectorAll(".oa-remove").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!window.confirm("Remove this sending account?")) return;
          await apiJson(`/api/outreach-accounts/${b.dataset.id}`, {
            method: "DELETE",
          });
          loadOutreachAccounts();
        }),
      );
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="10" class="text-center error-text">${esc(err.message)}</td></tr>`;
    }
  }

  document.getElementById("connect-gmail-btn")?.addEventListener("click", () => {
    window.location.href = "/api/oauth/gmail/start";
  });

  // System Logs Page
  async function loadSystemLogs() {
    const tbody = document.getElementById("system-logs-tbody");
    if (!tbody) return;
    const level = document.getElementById("logs-level-filter")?.value || "";
    try {
      const data = await apiJson(
        `/api/system/logs?level=${encodeURIComponent(level)}&limit=200`,
      );
      if (!data.logs || data.logs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="text-center">No logs recorded yet.</td></tr>`;
        return;
      }
      tbody.innerHTML = data.logs
        .map((l) => {
          const ids = [
            l.campaign_id ? `camp:${l.campaign_id}` : "",
            l.contact_id ? `contact:${l.contact_id}` : "",
            l.email_message_id ? `msg:${l.email_message_id}` : "",
            l.account_id ? `acc:${l.account_id}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `
            <tr>
              <td>${fmtDate(l.created_at)}</td>
              <td><span class="badge">${esc(l.level)}</span></td>
              <td>${esc(l.component)}</td>
              <td>${esc(l.message)}</td>
              <td><code>${esc(ids || "—")}</code></td>
              <td><code>${esc(l.context)}</code></td>
            </tr>
          `;
        })
        .join("");
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center error-text">${esc(err.message)}</td></tr>`;
    }
  }

  document
    .getElementById("logs-level-filter")
    ?.addEventListener("change", loadSystemLogs);
  document
    .getElementById("refresh-logs-btn")
    ?.addEventListener("click", loadSystemLogs);

  // Generic Info & Rendered Email Preview Modal
  const infoModal = document.getElementById("info-modal");
  function showInfoModal(title, html) {
    document.getElementById("info-modal-title").textContent = title;
    document.getElementById("info-modal-body").innerHTML = html;
    infoModal.style.display = "flex";
  }
  document.getElementById("info-modal-close")?.addEventListener("click", () => {
    infoModal.style.display = "none";
  });

  async function showRenderedPreviewModal(campaignId, contactId) {
    try {
      const res = await apiJson(`/api/campaigns/${campaignId}/preview`, {
        method: "POST",
        body: JSON.stringify({ contact_id: contactId }),
      });
      const p = res.preview;
      showInfoModal(
        `Email Preview — ${p.contact.email}`,
        `<div class="info-kv">
           ${p.missingVariables.length > 0 ? `<div class="warn-banner">Missing variables: ${esc(p.missingVariables.join(", "))}</div>` : ""}
           <div><strong>To:</strong> ${esc(p.contact.email)}</div>
           <div><strong>Subject:</strong> ${esc(p.subject)}</div>
           <pre class="preview-pre">${esc(p.body)}</pre>
         </div>`,
      );
    } catch (err) {
      alert(err.message);
    }
  }

  let currentActivePage = "dashboard";
  function refreshActiveOutreachView() {
    if (currentActivePage === "outreach-dashboard") loadOutreachDashboard();
    else if (currentActivePage === "campaigns") loadCampaigns();
    else if (currentActivePage === "campaign-detail")
      loadCampaignDetail(currentCampaignDetailId);
    else if (currentActivePage === "contacts") {
      loadContacts();
      loadBlocklist();
    }
    else if (currentActivePage === "email-accounts") loadOutreachAccounts();
    else if (currentActivePage === "system-logs") loadSystemLogs();
  }

  window.addEventListener("mailplot:pagechange", (e) => {
    currentActivePage = e.detail?.page || "dashboard";
    if (e.detail?.detailId) currentCampaignDetailId = e.detail.detailId;
    refreshActiveOutreachView();
  });

  document.addEventListener("DOMContentLoaded", () => {
    checkAuthAndSystem();
    const params = new URLSearchParams(window.location.search);
    const targetPage = params.get("page");
    if (targetPage && window.mailplotNavigate) {
      window.mailplotNavigate(targetPage);
    }
    if (params.get("oauth") === "error") {
      alert(`Gmail OAuth error: ${params.get("message") || "Unknown error"}`);
    }
  });
})();
