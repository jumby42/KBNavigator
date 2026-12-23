import { showApplicationDialog } from "./application-dialog.mjs";
import { apiRequest, authState, currentUserHasPermission, identityLabel } from "./session.mjs";
import { escapeHtml, formatDateTime, modals, showToast } from "./ui.mjs";

const els = {
  settingsModal: document.getElementById("settingsModal"),
  auditLogModal: document.getElementById("auditLogModal"),
  settingsAuditSection: document.getElementById("settingsAuditSection"),
  settingsAuditRoleNote: document.getElementById("settingsAuditRoleNote"),
  settingsAuditRuntime: document.getElementById("settingsAuditRuntime"),
  settingsAuditRetentionWrap: document.getElementById("settingsAuditRetentionWrap"),
  settingsAuditRetentionDays: document.getElementById("settingsAuditRetentionDays"),
  settingsOpenAuditLogBtn: document.getElementById("settingsOpenAuditLogBtn"),
  auditFilterActor: document.getElementById("auditFilterActor"),
  auditFilterAction: document.getElementById("auditFilterAction"),
  auditFilterStatus: document.getElementById("auditFilterStatus"),
  auditFilterFrom: document.getElementById("auditFilterFrom"),
  auditFilterTo: document.getElementById("auditFilterTo"),
  auditFilterQuery: document.getElementById("auditFilterQuery"),
  auditApplyBtn: document.getElementById("auditApplyBtn"),
  auditResetBtn: document.getElementById("auditResetBtn"),
  auditExportBtn: document.getElementById("auditExportBtn"),
  auditRows: document.getElementById("auditRows"),
  auditSummary: document.getElementById("auditSummary"),
  auditModalMessage: document.getElementById("auditModalMessage"),
  auditPaginationLabel: document.getElementById("auditPaginationLabel"),
  auditPrevBtn: document.getElementById("auditPrevBtn"),
  auditNextBtn: document.getElementById("auditNextBtn")
};

const auditState = {
  settings: null,
  runtime: null,
  actions: [],
  rows: [],
  returnToSettings: false,
  page: 1,
  limit: 100,
  total: 0,
  totalPages: 1,
  filters: {
    actor: "",
    action: "",
    status: "",
    from: "",
    to: "",
    q: ""
  }
};

function currentUserCanViewAudit() { return currentUserHasPermission("audit.manage"); }

function setAuditModalMessage(message = "", level = "danger") {
  if (!els.auditModalMessage) {
    return;
  }

  const tone = ["danger", "warning", "success", "secondary"].includes(level) ? level : "danger";
  els.auditModalMessage.className = "small text-" + tone;
  els.auditModalMessage.textContent = String(message || "").trim();
}

function formatAuditSettingsRuntime() {
  const runtime = auditState.runtime || {};
  const totalRows = Number(runtime.totalRows || 0);
  const oldest = runtime.oldestTimestamp ? formatDateTime(runtime.oldestTimestamp) : "-";
  const newest = runtime.newestTimestamp ? formatDateTime(runtime.newestTimestamp) : "-";

  if (els.settingsAuditRuntime) {
    if (!auditState.runtime) {
      els.settingsAuditRuntime.textContent = "Unable to load audit status. Open Audit Log to retry.";
      return;
    }
    els.settingsAuditRuntime.innerHTML = "Rows: <strong>" + escapeHtml(String(totalRows))
      + "</strong> | Oldest: " + escapeHtml(oldest)
      + " | Newest: " + escapeHtml(newest);
    const warnings = [];
    if (runtime.prunePending) warnings.push("Expired events could not be removed. Cleanup will retry.");
    if (runtime.captureFailures) warnings.push(`${runtime.captureFailures} events could not be saved since startup.`);
    if (warnings.length) {
      const notice = document.createElement("div");
      notice.className = "text-warning mt-1";
      notice.textContent = warnings.join(" ");
      els.settingsAuditRuntime.append(notice);
    }
  }
}

async function refreshSettingsAudit() {
  if (currentUserCanViewAudit() || currentUserHasPermission("audit.manage")) {
    await loadAuditSettings();
  } else {
    auditState.settings = null;
    auditState.runtime = null;
  }
  syncSettingsAuditControls();
}

async function loadAuditSettings() {
  if (!currentUserCanViewAudit() && !currentUserHasPermission("audit.manage")) {
    auditState.settings = null;
    auditState.runtime = null;
    return;
  }

  const result = await apiRequest(currentUserCanViewAudit() ? "/api/admin/audit/settings" : "/api/management/audit/settings");
  if (!result.ok) {
    auditState.runtime = null;
    auditState.settings = null;
    return;
  }

  auditState.settings = result.settings || null;
  auditState.runtime = result.runtime || null;
  auditState.actions = Array.isArray(result.actions) ? result.actions : [];
}

function syncSettingsAuditControls() {
  if (!els.settingsAuditSection) {
    return;
  }

  const canViewAudit = currentUserCanViewAudit() || currentUserHasPermission("audit.manage");
  els.settingsAuditSection.classList.toggle("d-none", !canViewAudit);
  if (!canViewAudit) {
    return;
  }

  els.settingsOpenAuditLogBtn.classList.toggle("d-none", !currentUserCanViewAudit());
  const isAdministrator = currentUserHasPermission("audit.manage");
  const settings = auditState.settings || {};
  const retentionDays = Number(settings.retentionDays || 180);

  if (els.settingsAuditRetentionWrap) {
    els.settingsAuditRetentionWrap.classList.toggle("d-none", !isAdministrator);
  }
  if (els.settingsAuditRoleNote) {
    els.settingsAuditRoleNote.textContent = isAdministrator
      ? "Owner-delegated retention administration"
      : "Read-only access";
  }
  if (els.settingsAuditRetentionDays) {
    els.settingsAuditRetentionDays.value = String(retentionDays);
    els.settingsAuditRetentionDays.disabled = !isAdministrator || !auditState.settings;
  }

  formatAuditSettingsRuntime();
}

async function onSettingsAuditRetentionChanged() {
  if (!(authState.auth && currentUserHasPermission("audit.manage"))) {
    return;
  }

  if (!els.settingsAuditRetentionDays || els.settingsAuditRetentionDays.disabled) {
    return;
  }

  const previous = Number(auditState.settings && auditState.settings.retentionDays
    ? auditState.settings.retentionDays
    : 180);
  const nextValue = Number.parseInt(String(els.settingsAuditRetentionDays.value || ""), 10);
  if (!Number.isFinite(nextValue) || nextValue < 1 || nextValue > 3650) {
    els.settingsAuditRetentionDays.value = String(previous);
    showToast("Retention days must be between 1 and 3650.", "danger");
    return;
  }

  if (nextValue < previous && !await showApplicationDialog({
    title: "Shorten audit retention?",
    message: "Older audit events will be permanently removed. The new retention period is " + nextValue + " days.",
    confirmLabel: "Shorten retention",
    tone: "danger",
    trigger: els.settingsAuditRetentionDays
  })) {
    els.settingsAuditRetentionDays.value = String(previous);
    return;
  }
  els.settingsAuditRetentionDays.disabled = true;
  try {
    const result = await apiRequest("/api/management/audit/settings", {
      method: "POST",
      body: JSON.stringify({ retentionDays: nextValue, expectedRetentionDays: previous, confirmPrune: nextValue < previous })
    });

    if (!result.ok) throw new Error(result.message || "Unable to save audit retention.");
    auditState.settings = result.settings || { retentionDays: nextValue };
    auditState.runtime = result.runtime || auditState.runtime;
    showToast("Audit retention updated.", "success");
  } catch (error) {
    showToast(error.message || "Unable to save audit retention.", "danger");
    await loadAuditSettings();
  } finally {
    syncSettingsAuditControls();
  }
}

function onAuditLogModalHidden() {
  setAuditModalMessage("");
  if (auditState.returnToSettings && authState.auth) {
    els.settingsModal.addEventListener("shown.bs.modal", () => {
      if (currentUserCanViewAudit()) els.settingsOpenAuditLogBtn.focus();
    }, { once: true });
    modals.settings.show();
  }
  auditState.returnToSettings = false;
}

function syncAuditInputsFromState() {
  const filters = auditState.filters || {};
  if (els.auditFilterActor) {
    els.auditFilterActor.value = filters.actor || "";
  }
  if (els.auditFilterAction) {
    els.auditFilterAction.value = filters.action || "";
  }
  if (els.auditFilterStatus) {
    els.auditFilterStatus.value = filters.status || "";
  }
  if (els.auditFilterFrom) {
    els.auditFilterFrom.value = filters.from || "";
  }
  if (els.auditFilterTo) {
    els.auditFilterTo.value = filters.to || "";
  }
  if (els.auditFilterQuery) {
    els.auditFilterQuery.value = filters.q || "";
  }
}

function readAuditFiltersFromInputs() {
  auditState.filters = {
    actor: els.auditFilterActor ? String(els.auditFilterActor.value || "").trim() : "",
    action: els.auditFilterAction ? String(els.auditFilterAction.value || "").trim() : "",
    status: els.auditFilterStatus ? String(els.auditFilterStatus.value || "").trim() : "",
    from: els.auditFilterFrom ? String(els.auditFilterFrom.value || "").trim() : "",
    to: els.auditFilterTo ? String(els.auditFilterTo.value || "").trim() : "",
    q: els.auditFilterQuery ? String(els.auditFilterQuery.value || "").trim() : ""
  };
}

function resetAuditFilters() {
  auditState.filters = {
    actor: "",
    action: "",
    status: "",
    from: "",
    to: "",
    q: ""
  };
  syncAuditInputsFromState();
}

function buildAuditQuery(pageInput, limitInput) {
  const filters = auditState.filters || {};
  const params = new URLSearchParams();
  if (filters.actor) {
    params.set("actor", filters.actor);
  }
  if (filters.action) {
    params.set("action", filters.action);
  }
  if (filters.status) {
    params.set("status", filters.status);
  }
  if (filters.from) {
    params.set("from", filters.from);
  }
  if (filters.to) {
    params.set("to", filters.to);
  }
  if (filters.q) {
    params.set("q", filters.q);
  }
  if (Number.isFinite(pageInput)) {
    params.set("page", String(pageInput));
  }
  if (Number.isFinite(limitInput)) {
    params.set("limit", String(limitInput));
  }

  return params.toString();
}

function formatAuditStatusBadge(statusInput) {
  const status = String(statusInput || "").trim().toLowerCase();
  const className = status === "success"
    ? "text-bg-success"
    : status === "failure"
      ? "text-bg-danger"
      : status === "denied"
        ? "text-bg-warning"
        : "text-bg-secondary";

  return '<span class="badge ' + className + '">' + escapeHtml(status || "unknown") + '</span>';
}

function renderAuditRows() {
  if (!els.auditRows) {
    return;
  }

  const rows = Array.isArray(auditState.rows) ? auditState.rows : [];
  els.auditRows.innerHTML = "";

  if (!rows.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="7" class="small text-secondary">No audit events found for current filters.</td>';
    els.auditRows.append(tr);
  } else {
    rows.forEach((entry) => {
      const tr = document.createElement("tr");
      tr.innerHTML = '<td class="small text-nowrap">' + escapeHtml(formatDateTime(entry.timestamp)) + '</td>'
        + '<td class="small">' + escapeHtml(entry.actorLabel || identityLabel(entry.actor || "")) + '</td>'
        + '<td class="small">' + escapeHtml(entry.role || "") + '</td>'
        + '<td class="small text-break">' + escapeHtml(entry.action || "") + '</td>'
        + '<td class="small text-break">' + escapeHtml(entry.target || "-") + '</td>'
        + '<td>' + formatAuditStatusBadge(entry.status) + '</td>'
        + '<td class="small text-break">' + escapeHtml(entry.reason || "-") + '</td>';
      els.auditRows.append(tr);
    });
  }

  const page = Number(auditState.page || 1);
  const total = Number(auditState.total || 0);
  const totalPages = Number(auditState.totalPages || 1);
  if (els.auditPaginationLabel) {
    const start = ((page - 1) * auditState.limit) + 1;
    const end = Math.min(total, page * auditState.limit);
    els.auditPaginationLabel.textContent = total
      ? "Showing " + start + "-" + end + " of " + total + " events."
      : "No events match the current filters.";
  }
  if (els.auditSummary) {
    els.auditSummary.textContent = "Page " + page + " of " + totalPages
      + ". The CSV includes time, account ID, action and result for all matching events.";
  }
  if (els.auditPrevBtn) {
    els.auditPrevBtn.disabled = page <= 1;
  }
  if (els.auditNextBtn) {
    els.auditNextBtn.disabled = page >= totalPages;
  }
}

async function refreshAuditEvents(pageInput = 1) {
  if (!currentUserCanViewAudit()) {
    return;
  }

  readAuditFiltersFromInputs();
  const page = Math.max(1, Number.parseInt(String(pageInput || 1), 10) || 1);
  const limit = Math.max(1, Math.min(500, Number.parseInt(String(auditState.limit || 100), 10) || 100));
  const query = buildAuditQuery(page, limit);
  const endpoint = query ? "/api/admin/audit/events?" + query : "/api/admin/audit/events";

  const result = await apiRequest(endpoint);
  if (!result.ok) {
    setAuditModalMessage(result.message || "Unable to load audit events.", "danger");
    return;
  }

  setAuditModalMessage("");
  auditState.rows = Array.isArray(result.rows) ? result.rows : [];
  auditState.page = Number(result.page || page);
  auditState.limit = Number(result.limit || limit);
  auditState.total = Number(result.total || 0);
  auditState.totalPages = Math.max(1, Number(result.totalPages || 1));
  renderAuditRows();
}

async function exportAuditCsv() {
  if (!currentUserCanViewAudit()) {
    return;
  }

  readAuditFiltersFromInputs();
  const query = buildAuditQuery(null, null);
  const endpoint = query ? "/api/admin/audit/export.csv?" + query : "/api/admin/audit/export.csv";

  const response = await fetch(endpoint, {
    method: "GET",
    credentials: "same-origin"
  });

  if (!response.ok) {
    setAuditModalMessage("Unable to export audit CSV.", "danger");
    return;
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "audit-events.csv";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

async function openAuditLogModal() {
  if (!currentUserCanViewAudit()) {
    showToast("Audit log access is not enabled for this account.", "danger");
    return;
  }

  await loadAuditSettings();
  syncSettingsAuditControls();
  syncAuditInputsFromState();

  auditState.returnToSettings = els.settingsModal.classList.contains("show");
  if (auditState.returnToSettings) {
    await new Promise((resolve) => {
      els.settingsModal.addEventListener("hidden.bs.modal", resolve, { once: true });
      modals.settings.hide();
    });
  }
  modals.audit.show();

  await refreshAuditEvents(1);
}

function bindAudit() {
  modals.audit = new bootstrap.Modal(els.auditLogModal);
  els.auditLogModal.addEventListener("shown.bs.modal", () => els.auditFilterActor.focus());
  els.auditLogModal.addEventListener("hidden.bs.modal", onAuditLogModalHidden);
  if (els.settingsOpenAuditLogBtn) {
    els.settingsOpenAuditLogBtn.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await openAuditLogModal();
      } catch {
        showToast("Unable to open Audit Log. Try again.", "danger");
      } finally {
        button.disabled = false;
      }
    });
  }
  if (els.settingsAuditRetentionDays) {
    els.settingsAuditRetentionDays.addEventListener("change", () => {
      onSettingsAuditRetentionChanged().catch(() => {});
    });
  }
  if (els.auditApplyBtn) {
    els.auditApplyBtn.addEventListener("click", () => {
      refreshAuditEvents(1).catch(() => {});
    });
  }
  if (els.auditResetBtn) {
    els.auditResetBtn.addEventListener("click", () => {
      resetAuditFilters();
      refreshAuditEvents(1).catch(() => {});
    });
  }
  if (els.auditExportBtn) {
    els.auditExportBtn.addEventListener("click", () => {
      exportAuditCsv().catch(() => {});
    });
  }
  if (els.auditPrevBtn) {
    els.auditPrevBtn.addEventListener("click", () => {
      refreshAuditEvents(Math.max(1, Number(auditState.page || 1) - 1)).catch(() => {});
    });
  }
  if (els.auditNextBtn) {
    els.auditNextBtn.addEventListener("click", () => {
      const page = Number(auditState.page || 1);
      const totalPages = Number(auditState.totalPages || 1);
      refreshAuditEvents(Math.min(totalPages, page + 1)).catch(() => {});
    });
  }
}

export {
  refreshSettingsAudit,
  bindAudit,
  loadAuditSettings
};
