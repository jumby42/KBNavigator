import { showApplicationDialog } from "./application-dialog.mjs";
import { apiFormRequest, apiRequest, authState, currentUserHasPermission, reloadAfterAuthChange, sessionStreamUrl } from "./session.mjs";
import {
  escapeHtml,
  formatDateTime,
  formatDateTimeCompact,
  formatNumber,
  formatTimeOfDay,
  modals,
  showToast
} from "./ui.mjs";

const els = {
  settingsBackupsInlineRuntime: document.getElementById("settingsBackupsInlineRuntime"),
  settingsOpenBackupManagerBtn: document.getElementById("settingsOpenBackupManagerBtn"),
  settingsBackupRuntime: document.getElementById("settingsBackupRuntime"),
  settingsBackupScheduleEnabled: document.getElementById("settingsBackupScheduleEnabled"),
  settingsBackupPreset: document.getElementById("settingsBackupPreset"),
  settingsBackupRetentionMode: document.getElementById("settingsBackupRetentionMode"),
  settingsBackupKeepLastWrap: document.getElementById("settingsBackupKeepLastWrap"),
  settingsBackupKeepLast: document.getElementById("settingsBackupKeepLast"),
  settingsBackupMaxAgeDaysWrap: document.getElementById("settingsBackupMaxAgeDaysWrap"),
  settingsBackupMaxAgeDays: document.getElementById("settingsBackupMaxAgeDays"),
  settingsBackupLabel: document.getElementById("settingsBackupLabel"),
  settingsBackupCreateBtn: document.getElementById("settingsBackupCreateBtn"),
  settingsBackupRestoreSource: document.getElementById("settingsBackupRestoreSource"),
  settingsBackupRestoreFile: document.getElementById("settingsBackupRestoreFile"),
  settingsBackupRestoreConfirmSummary: document.getElementById("settingsBackupRestoreConfirmSummary"),
  settingsBackupRestoreConfirmInput: document.getElementById("settingsBackupRestoreConfirmInput"),
  settingsBackupRestoreConfirmMessage: document.getElementById("settingsBackupRestoreConfirmMessage"),
  settingsBackupRestoreBtn: document.getElementById("settingsBackupRestoreBtn"),
  settingsBackupRestoreConfirmSubmitBtn: document.getElementById("settingsBackupRestoreConfirmSubmitBtn"),
  settingsBackupRefreshBtn: document.getElementById("settingsBackupRefreshBtn"),
  settingsBackupRunsBody: document.getElementById("settingsBackupRunsBody"),
  settingsBackupDetail: document.getElementById("settingsBackupDetail"),
  settingsBackupsMessage: document.getElementById("settingsBackupsMessage")
};

const restoreSignInKey = "kbn.restore-sign-in";
let followedRestore = null;
let submittingRestore = false;
let lastRestoreGeneration = 0;

const pendingBackupDeletions = new Set();

const backupState = {
  returnToSettings: false,
  settings: null,
  runtime: null,
  runs: [],
  activeRun: null,
  selectedRunId: "",
  selectedRun: null,
  streamSource: null,
  streamRunId: "",
  progressByRun: {},
  pendingRestoreRequest: null
};

async function openBackupManagerModal() {
  if (!(authState.auth && currentUserHasPermission("backups.manage"))) {
    return;
  }

  els.settingsBackupRestoreBtn.closest(".border").classList.toggle("d-none", !authState.auth.isOwner);
  if (!followedRestore) setSettingsBackupsMessage("");
  await refreshSettingsBackups(true);

  const settings = document.getElementById("settingsModal");
  backupState.returnToSettings = Boolean(modals.settings && settings.classList.contains("show"));
  if (backupState.returnToSettings) {
    const hidden = new Promise((resolve) => settings.addEventListener("hidden.bs.modal", resolve, { once: true }));
    modals.settings.hide();
    await hidden;
  }
  if (modals.backupManager) {
    modals.backupManager.show();
  }

  if (!followedRestore && backupState.activeRun && backupState.activeRun.id) {
    startSettingsBackupStream(backupState.activeRun.id);
  }
}

function onBackupManagerHidden() {
  closeSettingsBackupStream();
  if (backupState.returnToSettings && currentUserHasPermission("backups.manage")) {
    document.getElementById("settingsModal").addEventListener("shown.bs.modal", () => {
      els.settingsOpenBackupManagerBtn.focus();
    }, { once: true });
    modals.settings.show();
  }
  backupState.returnToSettings = false;
}

function setSettingsBackupsMessage(message = "", level = "danger") {
  if (!els.settingsBackupsMessage) {
    return;
  }

  const tone = ["danger", "warning", "success", "secondary"].includes(level) ? level : "danger";
  els.settingsBackupsMessage.className = `small text-${tone}`;
  els.settingsBackupsMessage.textContent = message || "";
}

function renderSettingsBackupRuntime() {
  const runtime = backupState.runtime || {};
  const schedulerActive = Boolean(runtime.schedulerActive);
  const nextRunAt = runtime.nextRunAt ? formatDateTime(runtime.nextRunAt) : "-";
  const lastRunAt = runtime.lastRunAt ? formatDateTime(runtime.lastRunAt) : "-";
  const runningJob = runtime.runningJob && runtime.runningJob.id
    ? `${backupRunDisplayName(runtime.runningJob)} (${runtime.runningJob.id})`
    : "None";

  const schedulerClass = schedulerActive ? "text-success" : "text-secondary";
  const schedulerLabel = schedulerActive ? "Enabled" : "Disabled";
  const attachments = runtime.attachmentStorage;

  if (els.settingsBackupRuntime) {
    els.settingsBackupRuntime.innerHTML = `
      <div class="d-flex flex-wrap gap-3 small">
        <div>Scheduler: <span class="${schedulerClass}">${schedulerLabel}</span></div>
        <div>Next run: ${escapeHtml(nextRunAt)}</div>
        <div>Last run: ${escapeHtml(lastRunAt)}</div>
        <div>Active job: ${escapeHtml(runningJob)}</div>
      </div>
      ${runtime.cleanupPending ? '<div class="small text-warning mt-2">Backup cleanup will retry. Check private backup storage if this persists.</div>' : ""}
      ${attachments ? `<div class="small mt-2">
        Attachment storage ${escapeHtml(formatFileSize(attachments.bytes))}
        (${escapeHtml(formatFileSize(attachments.unpublishedBytes))} unpublished)
        ${attachments.cleanupFailures ? `<span class="text-warning"> · ${Number(attachments.cleanupFailures)} cleanup failures queued for retry</span>` : ""}
      </div>` : ""}
    `;
  }

  if (els.settingsBackupsInlineRuntime) {
    els.settingsBackupsInlineRuntime.innerHTML = `
      <span>Scheduler: <span class="${schedulerClass}">${schedulerLabel}</span></span>
      <span class="mx-2">|</span>
      <span>Next: ${escapeHtml(nextRunAt)}</span>
      <span class="mx-2">|</span>
      <span>Last: ${escapeHtml(lastRunAt)}</span>
      <span class="mx-2">|</span>
      <span>Active: ${escapeHtml(runningJob)}</span>
    `;
  }
}

function syncSettingsBackupControls() {
  const settings = backupState.settings;
  if (!settings) {
    renderSettingsBackupRuntime();
    return;
  }

  if (els.settingsBackupScheduleEnabled) {
    els.settingsBackupScheduleEnabled.checked = Boolean(settings.scheduleEnabled);
  }
  if (els.settingsBackupPreset) {
    els.settingsBackupPreset.value = settings.schedulePreset || "daily-02:00";
  }
  if (els.settingsBackupRetentionMode) {
    els.settingsBackupRetentionMode.value = settings.retentionMode || "count+age";
  }
  if (els.settingsBackupKeepLast) {
    els.settingsBackupKeepLast.value = String(settings.keepLast || 14);
  }
  if (els.settingsBackupMaxAgeDays) {
    els.settingsBackupMaxAgeDays.value = String(settings.maxAgeDays || 30);
  }

  syncSettingsBackupRetentionInputs();
  syncSettingsBackupRestoreInputs();
  renderSettingsBackupRuntime();
}

function syncSettingsBackupRetentionInputs() {
  const mode = String(els.settingsBackupRetentionMode ? els.settingsBackupRetentionMode.value : "count+age");
  const showKeepLast = mode === "count-only" || mode === "count+age";
  const showMaxAge = mode === "age-only" || mode === "count+age";

  if (els.settingsBackupKeepLastWrap) {
    els.settingsBackupKeepLastWrap.classList.toggle("d-none", !showKeepLast);
  }
  if (els.settingsBackupMaxAgeDaysWrap) {
    els.settingsBackupMaxAgeDaysWrap.classList.toggle("d-none", !showMaxAge);
  }
}

function syncSettingsBackupRestoreInputs() {
  // Restore form is upload-only in the Restore/History tab.
}

function collectSettingsBackupSettingsPayload() {
  return {
    scheduleEnabled: Boolean(els.settingsBackupScheduleEnabled && els.settingsBackupScheduleEnabled.checked),
    schedulePreset: String(els.settingsBackupPreset ? els.settingsBackupPreset.value : "daily-02:00"),
    retentionMode: String(els.settingsBackupRetentionMode ? els.settingsBackupRetentionMode.value : "count+age"),
    keepLast: Number.parseInt(els.settingsBackupKeepLast ? els.settingsBackupKeepLast.value : "14", 10),
    maxAgeDays: Number.parseInt(els.settingsBackupMaxAgeDays ? els.settingsBackupMaxAgeDays.value : "30", 10),
    includeConfig: false,
    scope: "instance"
  };
}

async function onSettingsBackupSettingsChanged() {
  if (!(authState.auth && currentUserHasPermission("backups.manage"))) {
    return;
  }

  syncSettingsBackupRetentionInputs();
  const payload = collectSettingsBackupSettingsPayload();
  const result = await apiRequest("/api/management/backups/settings", {
    method: "POST",
    body: JSON.stringify(payload)
  });

  if (!result.ok) {
    setSettingsBackupsMessage(result.message || "Unable to save backup settings.");
    showToast(result.message || "Unable to save backup settings.", "danger");
    await refreshSettingsBackups(false);
    return;
  }

  backupState.settings = result.settings;
  backupState.runtime = result.runtime || backupState.runtime || null;
  backupState.activeRun = (result.runtime && result.runtime.runningJob) || backupState.activeRun || null;
  syncSettingsBackupControls();
  setSettingsBackupsMessage("Settings saved.", "success");
  showToast("Backup settings saved.", "success");
}

function onSettingsBackupRetentionModeChanged() {
  syncSettingsBackupRetentionInputs();
  onSettingsBackupSettingsChanged().catch(() => {});
}

async function onSettingsBackupCreateClicked() {
  const label = String(els.settingsBackupLabel ? els.settingsBackupLabel.value : "").trim();
  const result = await apiRequest("/api/management/backups/run", {
    method: "POST",
    body: JSON.stringify({ label })
  });

  if (!result.ok) {
    setSettingsBackupsMessage(result.message || "Unable to start backup run.");
    showToast(result.message || "Unable to start backup run.", "danger");
    return;
  }

  setSettingsBackupsMessage("Backup run started.", "success");
  showToast("Backup run started.", "success");
  await refreshSettingsBackups(false);
  if (result.runId) {
    selectSettingsBackupRun(result.runId);
  }
}

function setSettingsBackupRestoreConfirmMessage(message = "", level = "danger") {
  if (!els.settingsBackupRestoreConfirmMessage) {
    return;
  }

  const tone = ["danger", "warning", "success", "secondary"].includes(level) ? level : "danger";
  els.settingsBackupRestoreConfirmMessage.className = `small text-${tone}`;
  els.settingsBackupRestoreConfirmMessage.textContent = message || "";
}

function onBackupRestoreConfirmModalHidden() {
  setSettingsBackupRestoreConfirmMessage("");
  const request = backupState.pendingRestoreRequest;
  backupState.pendingRestoreRequest = null;
  clearRestorePasswords();
  if (els.settingsBackupRestoreConfirmInput) {
    els.settingsBackupRestoreConfirmInput.value = "";
  }
  if (els.settingsBackupRestoreConfirmSummary) {
    els.settingsBackupRestoreConfirmSummary.textContent = "";
  }
  const trigger = request?.trigger?.isConnected ? request.trigger : request?.replacementTrigger?.();
  trigger?.focus();
}

function activateBackupManagerTab(tabButtonId) {
  const button = document.getElementById(tabButtonId);
  if (!button) {
    return;
  }

  const tab = bootstrap.Tab.getOrCreateInstance(button);
  tab.show();
}

function openSettingsBackupRestoreConfirmModal(requestInput = null) {
  if (!authState.auth?.isOwner || followedRestore || submittingRestore || backupState.activeRun?.type === "restore") return;
  let request = requestInput && typeof requestInput === "object"
    ? { ...requestInput }
    : null;

  if (!request) {
    const file = els.settingsBackupRestoreFile && els.settingsBackupRestoreFile.files && els.settingsBackupRestoreFile.files[0]
      ? els.settingsBackupRestoreFile.files[0]
      : null;

    if (!file) {
      setSettingsBackupsMessage("Choose a ZIP archive to upload before restore.");
      showToast("Choose an archive file first.", "warning");
      return;
    }

    request = {
      sourceType: "upload",
      archiveFile: file,
      label: file.name,
      trigger: els.settingsBackupRestoreBtn
    };
  }

  if (request.sourceType === "existing") {
    const archiveId = String(request.archiveId || "").trim();
    if (!archiveId) {
      setSettingsBackupsMessage("Select an existing backup archive before restore.");
      showToast("Select a backup archive first.", "warning");
      return;
    }
    request.archiveId = archiveId;
    request.label = request.label || archiveId;
    if (els.settingsBackupRestoreConfirmSummary) {
      els.settingsBackupRestoreConfirmSummary.textContent = `Source: Existing backup (${request.label})`;
    }
  } else {
    request.sourceType = "upload";
    const file = request.archiveFile || (els.settingsBackupRestoreFile && els.settingsBackupRestoreFile.files && els.settingsBackupRestoreFile.files[0]
      ? els.settingsBackupRestoreFile.files[0]
      : null);
    if (!file) {
      setSettingsBackupsMessage("Choose a ZIP archive to upload before restore.");
      showToast("Choose an archive file first.", "warning");
      return;
    }
    request.archiveFile = file;
    request.label = request.label || file.name;
    if (els.settingsBackupRestoreConfirmSummary) {
      els.settingsBackupRestoreConfirmSummary.textContent = `Source: Upload (${request.label})`;
    }
  }

  backupState.pendingRestoreRequest = request;
  document.getElementById("settingsBackupRestoreOwnerChoice").value = "";
  document.getElementById("settingsBackupRestoreRenameAccount").value = "";
  clearRestorePasswords();
  setSettingsBackupRestoreConfirmMessage("");
  if (els.settingsBackupRestoreConfirmInput) {
    els.settingsBackupRestoreConfirmInput.value = "";
  }

  if (modals.backupRestoreConfirm) {
    modals.backupRestoreConfirm.show();
  }
}

function clearRestorePasswords() {
  const choice = document.getElementById("settingsBackupRestoreOwnerChoice").value;
  document.getElementById("settingsBackupRestorePasswords").classList.toggle("d-none", choice !== "backup-reset");
  document.getElementById("settingsBackupRestorePassword").value = "";
  document.getElementById("settingsBackupRestorePasswordAgain").value = "";
}

async function onSettingsBackupRestoreClicked() {
  if (!authState.auth?.isOwner || followedRestore || submittingRestore) return;
  const request = backupState.pendingRestoreRequest || null;
  const typedConfirm = String(els.settingsBackupRestoreConfirmInput ? els.settingsBackupRestoreConfirmInput.value : "").trim();

  if (typedConfirm.toUpperCase() !== "RESTORE") {
    setSettingsBackupRestoreConfirmMessage("Type RESTORE to confirm restore.");
    return;
  }

  if (!request || !request.sourceType) {
    setSettingsBackupRestoreConfirmMessage("Choose a restore source first.");
    return;
  }

  const ownerChoice = document.getElementById("settingsBackupRestoreOwnerChoice").value;
  if (!ownerChoice) {
    setSettingsBackupRestoreConfirmMessage("Choose the Owner credentials to use after restore.");
    return;
  }
  const fields = { ownerChoice, typedConfirm,
    renameConflictingAccountTo: document.getElementById("settingsBackupRestoreRenameAccount").value };
  if (ownerChoice === "backup-reset") {
    fields.password = document.getElementById("settingsBackupRestorePassword").value;
    fields.confirmPassword = document.getElementById("settingsBackupRestorePasswordAgain").value;
    if (!fields.password || fields.password !== fields.confirmPassword) {
      setSettingsBackupRestoreConfirmMessage("Enter the new Owner password twice.");
      return;
    }
  }
  let result;
  submittingRestore = true;
  if (els.settingsBackupRestoreConfirmSubmitBtn) {
    els.settingsBackupRestoreConfirmSubmitBtn.disabled = true;
  }

  try {
    if (request.sourceType === "upload") {
      const archiveFile = request.archiveFile || (els.settingsBackupRestoreFile && els.settingsBackupRestoreFile.files && els.settingsBackupRestoreFile.files[0]
        ? els.settingsBackupRestoreFile.files[0]
        : null);

      const formData = new FormData();
      formData.append("sourceType", "upload");
      for (const [key, value] of Object.entries(fields)) formData.append(key, value);
      if (archiveFile) {
        formData.append("archive", archiveFile);
      }

      result = await apiFormRequest("/api/management/backups/restore", formData);
    } else {
      const archiveId = String(request.archiveId || "").trim();
      result = await apiRequest("/api/management/backups/restore", {
        method: "POST",
        body: JSON.stringify({ sourceType: "existing", archiveId, ...fields })
      });
    }
  } catch {
    setSettingsBackupRestoreConfirmMessage("The restore response was lost. Check Backup Manager History before trying again.", "warning");
    return;
  } finally {
    submittingRestore = false;
    if (els.settingsBackupRestoreConfirmSubmitBtn) {
      els.settingsBackupRestoreConfirmSubmitBtn.disabled = false;
    }
  }

  if (!result.ok) {
    const message = result.message || "Unable to start restore run.";
    setSettingsBackupRestoreConfirmMessage(message);
    setSettingsBackupsMessage(message);
    showToast(message, "danger");
    return;
  }

  backupState.pendingRestoreRequest = null;
  if (modals.backupRestoreConfirm) {
    modals.backupRestoreConfirm.hide();
  }
  clearRestorePasswords();
  if (els.settingsBackupRestoreFile) {
    els.settingsBackupRestoreFile.value = "";
  }
  setSettingsBackupsMessage("Restore run started.", "warning");
  showToast("Restore started. The app pauses access until the restore finishes.", "warning");
  activateBackupManagerTab("backup-manager-history-tab");

  if (!result.runId) {
    setSettingsBackupsMessage("Restore was accepted. Check Backup Manager History for its status.", "warning");
    return;
  }
  closeSettingsBackupStream();
  const run = { id: result.runId, type: "restore", status: "running", createdAt: new Date().toISOString() };
  followedRestore = run;
  lastRestoreGeneration += 1;
  els.settingsBackupRestoreBtn.disabled = true;
  showRestoreRun(run);
  selectSettingsBackupRun(run.id);
  await followRestore(run.id);
}

function showRestoreRun(run) {
  backupState.runs = [run, ...backupState.runs.filter((item) => item.id !== run.id)];
  backupState.activeRun = run.status === "running" ? run : null;
  if (backupState.runtime) backupState.runtime.runningJob = backupState.activeRun;
  renderSettingsBackupRuntime();
  const focused = document.activeElement;
  const action = focused?.dataset?.backupAction;
  const runId = focused?.dataset?.runId;
  if (backupState.selectedRunId === run.id) selectSettingsBackupRun(run.id);
  else renderSettingsBackupRunsTable();
  if (action && runId && !focused.isConnected) {
    const replacement = Array.from(els.settingsBackupRunsBody.querySelectorAll("button[data-backup-action]"))
      .find((button) => button.dataset.backupAction === action && button.dataset.runId === runId);
    (replacement || document.getElementById("backup-manager-history-tab"))?.focus();
  }
}

async function followRestore(runId) {
  let run;
  try {
    const response = await fetch("/api/management/backups/runs/" + encodeURIComponent(runId), {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(8000)
    });
    if (response.status === 401 || response.status === 403) {
      try {
        window.sessionStorage.setItem(restoreSignInKey, "1");
      } catch {
        // Sign-in remains available with storage disabled.
      }
      reloadAfterAuthChange();
      return;
    }
    const result = await response.json();
    if (response.status === 404 || result.code === "RECOVERY_REQUIRED") {
      const reason = result.code === "RECOVERY_REQUIRED" ? "Storage recovery is required." : "The restore run is unavailable.";
      setSettingsBackupsMessage(reason + " The restore result is unknown. Reload when the service is available and check Backup Manager History.", "warning");
      return;
    }
    if (response.ok) {
      if (result.ok && result.run?.id === runId) run = result.run;
    }
  } catch {
    // The service can be briefly unavailable during restore or restart.
  }
  if (run) {
    const terminal = run.status === "completed" || run.status === "failed";
    if (terminal) followedRestore = null;
    if (terminal || JSON.stringify(run) !== JSON.stringify(followedRestore)) showRestoreRun(run);
    if (terminal) {
      els.settingsBackupRestoreBtn.disabled = false;
      setSettingsBackupsMessage(
        run.status === "failed" ? (run.errorMessage || "Restore failed. See the run details in History.")
          : "Restore completed. Reload this page to sign in again.",
        run.status === "failed" ? "danger" : "success"
      );
      return;
    }
    followedRestore = run;
    const message = run.progress?.message || "Restore is in progress.";
    if (els.settingsBackupsMessage?.textContent !== message) setSettingsBackupsMessage(message, "warning");
  } else {
    const message = "Restore was accepted. Waiting to reconnect. Sign in again if prompted, then check Backup Manager History.";
    if (els.settingsBackupsMessage?.textContent !== message) setSettingsBackupsMessage(message, "warning");
  }
  window.setTimeout(() => { void followRestore(runId); }, 1000);
}

async function onSettingsBackupRunsTableClick(event) {
  const target = event && event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }

  const button = target.closest("button[data-backup-action]");
  if (!button || button.disabled) {
    return;
  }

  const action = String(button.getAttribute("data-backup-action") || "");
  const runId = String(button.getAttribute("data-run-id") || "");
  const archiveId = String(button.getAttribute("data-archive-id") || "");
  const rowActions = event.currentTarget;
  const replacementTrigger = () => Array.from(rowActions.querySelectorAll("button[data-backup-action]")).find(
    (candidate) => candidate.dataset.backupAction === action &&
      candidate.dataset.runId === runId && (candidate.dataset.archiveId || "") === archiveId
  );

  if (action === "download" && archiveId) {
    await showApplicationDialog({
      title: "Download sensitive backup?",
      message: "It may contain private content, account hashes and configuration. Store it securely.",
      confirmLabel: "Download backup",
      tone: "warning",
      trigger: button,
      replacementTrigger,
      onAccept: () => window.open(`/api/management/backups/download/${encodeURIComponent(archiveId)}?confirmSensitive=true`, "_blank")
    });
    return;
  }

  if (action === "restore" && archiveId) {
    activateBackupManagerTab("backup-manager-history-tab");
    openSettingsBackupRestoreConfirmModal({
      sourceType: "existing",
      archiveId,
      label: backupRunDisplayName((backupState.runs || []).find((entry) => entry && entry.id === runId) || null),
      trigger: button,
      replacementTrigger
    });
    return;
  }
  if (action === "delete") {
    const identifier = runId || archiveId;
    if (!identifier || pendingBackupDeletions.has(identifier)) return;
    pendingBackupDeletions.add(identifier);
    try {
      if (!await showApplicationDialog({
        title: "Delete backup " + identifier + "?",
        message: "This removes the run record and any backup archive associated with it.",
        confirmLabel: "Delete backup",
        tone: "danger",
        trigger: button,
        replacementTrigger
      })) return;

      button.disabled = true;
      const result = await apiRequest(`/api/management/backups/runs/${encodeURIComponent(identifier)}?confirm=true`, {
        method: "DELETE"
      });
      if (!result.ok) {
        setSettingsBackupsMessage(result.message || "Unable to delete backup run.");
        showToast(result.message || "Unable to delete backup run.", "danger");
        return;
      }
      showToast("Backup run deleted.", "success");
      await refreshSettingsBackups(false);
    } catch {
      setSettingsBackupsMessage("Unable to delete backup run.");
    } finally {
      pendingBackupDeletions.delete(identifier);
      button.disabled = false;
    }
  }
}

function selectSettingsBackupRun(runIdInput) {
  const runId = String(runIdInput || "").trim();
  backupState.selectedRunId = runId;
  const run = (backupState.runs || []).find((entry) => entry && entry.id === runId) || null;
  backupState.selectedRun = run;
  renderSettingsBackupRunsTable();
  renderSettingsBackupDetail();
}

function renderSettingsBackupRestoreOptions() {
  // Restore form is upload-only; existing-backup restores are triggered from history actions.
}

function backupRunDisplayName(run) {
  if (!run) {
    return "run";
  }

  if (run.label) {
    return run.label;
  }

  const stamp = formatDateTime(run.createdAt || run.startedAt || "");
  return `${run.type || "backup"} ${stamp}`;
}

function backupRunFileCount(run) {
  if (!run || !run.resultSummary || typeof run.resultSummary !== "object") {
    return "-";
  }

  const summary = run.resultSummary;
  const candidates = [summary.files, summary.extractedEntries];

  for (const candidate of candidates) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value >= 0) {
      return formatNumber(value, 0);
    }
  }

  return "-";
}

function renderSettingsBackupRunsTable() {
  if (!els.settingsBackupRunsBody) {
    return;
  }

  const runs = Array.isArray(backupState.runs) ? backupState.runs : [];
  els.settingsBackupRunsBody.innerHTML = "";

  if (!runs.length) {
    const row = document.createElement("tr");
    row.innerHTML = '<td colspan="7" class="text-secondary">No backup runs yet.</td>';
    els.settingsBackupRunsBody.append(row);
    return;
  }

  runs
    .slice()
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
    .forEach((run) => {
      const tr = document.createElement("tr");
      const statusClass = run.status === "completed"
        ? "text-success"
        : (run.status === "failed" ? "text-danger" : "text-primary");
      const displayName = backupRunDisplayName(run);
      const archiveId = run.archiveId ? String(run.archiveId) : "";
      const createdAt = formatDateTimeCompact(run.createdAt || run.startedAt || "");
      const filesArchived = backupRunFileCount(run);
      const sizeLabel = run.sizeBytes ? formatFileSize(run.sizeBytes) : "-";
      const typeLabel = String(run.type || "-");
      const triggerLabel = String(run.trigger || "-");

      tr.innerHTML = `
        <td class="kbn-backup-run-cell" data-label="Run">
          <div class="fw-semibold kbn-backup-run-name">${escapeHtml(displayName)}</div>
          <div class="small text-secondary kbn-backup-run-id">${escapeHtml(run.id || "-")}</div>
        </td>
        <td class="small text-capitalize text-nowrap" data-label="Details">${escapeHtml(typeLabel)} | ${escapeHtml(triggerLabel)}</td>
        <td class="small text-nowrap" data-label="Status"><span class="${statusClass}">${escapeHtml(run.status || "-")}</span></td>
        <td class="small text-nowrap" data-label="Created">${escapeHtml(createdAt)}</td>
        <td class="small text-nowrap text-end" data-label="# Files Archived">${escapeHtml(filesArchived)}</td>
        <td class="small text-nowrap text-end" data-label="Size">${escapeHtml(sizeLabel)}</td>
        <td class="text-nowrap text-end" data-label="Actions">
          <div class="d-inline-flex gap-1 kbn-backup-actions" role="group" aria-label="Backup run actions">
            ${archiveId ? `<button type="button" class="btn btn-outline-primary btn-sm" data-backup-action="download" data-run-id="${escapeHtml(run.id)}" data-archive-id="${escapeHtml(archiveId)}" title="Download" aria-label="Download archive"><i class="bi bi-download" aria-hidden="true"></i></button>` : ""}
            ${archiveId && authState.auth?.isOwner && !followedRestore ? `<button type="button" class="btn btn-outline-warning btn-sm" data-backup-action="restore" data-run-id="${escapeHtml(run.id)}" data-archive-id="${escapeHtml(archiveId)}" title="Restore" aria-label="Restore archive"><i class="bi bi-arrow-counterclockwise" aria-hidden="true"></i></button>` : ""}
            <button type="button" class="btn btn-outline-danger btn-sm" data-backup-action="delete" data-run-id="${escapeHtml(run.id)}" data-archive-id="${escapeHtml(archiveId)}" title="Delete" aria-label="Delete run"><i class="bi bi-trash" aria-hidden="true"></i></button>
          </div>
        </td>
      `;

      els.settingsBackupRunsBody.append(tr);
    });
}

function renderSettingsBackupDetail() {
  if (!els.settingsBackupDetail) {
    return;
  }

  const run = backupState.selectedRun;
  if (!run) {
    els.settingsBackupDetail.textContent = "Select a backup run.";
    return;
  }

  const statusClass = run.status === "completed"
    ? "text-success"
    : (run.status === "failed" ? "text-danger" : "text-primary");
  const source = run.source && run.source.sourceType
    ? `${run.source.sourceType}${run.source.archiveId ? ` (${run.source.archiveId})` : ""}`
    : "-";

  const summaryParts = [];
  if (run.resultSummary && typeof run.resultSummary === "object") {
    if (Number.isFinite(Number(run.resultSummary.files))) {
      summaryParts.push(`${formatNumber(run.resultSummary.files, 0)} files archived`);
    }
    if (Number.isFinite(Number(run.resultSummary.totalBytes))) {
      summaryParts.push(`${formatFileSize(run.resultSummary.totalBytes)} total data`);
    }
    if (Number.isFinite(Number(run.resultSummary.extractedEntries))) {
      summaryParts.push(`${formatNumber(run.resultSummary.extractedEntries, 0)} entries extracted`);
    }
    if (Number.isFinite(Number(run.resultSummary.extractedBytes))) {
      summaryParts.push(`${formatFileSize(run.resultSummary.extractedBytes)} extracted data`);
    }
    if (typeof run.resultSummary.restartPlanned === "boolean") {
      summaryParts.push(run.resultSummary.restartPlanned ? "Automatic restart requested" : "No restart needed");
    }
  }

  const progressMap = backupState.progressByRun || {};
  const progressEntries = Array.isArray(progressMap[run.id]) ? progressMap[run.id] : [];
  const timeline = progressEntries.length
    ? progressEntries.slice(-8).map((entry) => {
      const stamp = formatTimeOfDay(entry.at || "");
      const text = entry.message || entry.eventType || "progress";
      return `<li><span class="text-secondary">${escapeHtml(stamp)}</span> ${escapeHtml(text)}</li>`;
    }).join("")
    : "";

  const activeRunId = backupState.activeRun && backupState.activeRun.id
    ? backupState.activeRun.id
    : "";
  const liveHint = activeRunId && activeRunId === run.id
    ? '<div class="small text-primary mt-1">Live progress updates are active for this run.</div>'
    : "";

  const fallbackProgress = !timeline && run.progress && run.progress.message
    ? `<div class="small text-secondary mt-2">${escapeHtml(run.progress.message)}</div>`
    : "";

  els.settingsBackupDetail.innerHTML = `
    <div class="fw-semibold mb-1">${escapeHtml(backupRunDisplayName(run))}</div>
    <div>Status: <span class="${statusClass}">${escapeHtml(run.status || "-")}</span></div>
    <div>Type: ${escapeHtml(run.type || "-")} | Trigger: ${escapeHtml(run.trigger || "-")}</div>
    <div>Created: ${escapeHtml(formatDateTime(run.createdAt))}</div>
    <div>Started: ${escapeHtml(formatDateTime(run.startedAt))}</div>
    <div>Ended: ${escapeHtml(formatDateTime(run.endedAt || "In progress"))}</div>
    <div>Archive: ${escapeHtml(run.archiveId || "-")}</div>
    <div>Size: ${escapeHtml(run.sizeBytes ? formatFileSize(run.sizeBytes) : "-")}</div>
    <div>Duration: ${escapeHtml(run.durationMs ? formatDurationMs(run.durationMs) : "-")}</div>
    <div>Source: ${escapeHtml(source)}</div>
    ${run.safetySnapshotRunId ? `<div>Safety snapshot: ${escapeHtml(run.safetySnapshotRunId)}</div>` : ""}
    ${summaryParts.length ? `<div class="small text-secondary mt-1">${escapeHtml(summaryParts.join(" | "))}</div>` : ""}
    ${run.errorMessage ? `<div class="text-danger mt-1">${escapeHtml(run.errorMessage)}</div>` : ""}
    ${liveHint}
    ${timeline ? `<div class="small fw-semibold mt-2">Progress timeline</div><ul class="small mb-0 ps-3">${timeline}</ul>` : fallbackProgress}
  `;
}

function appendSettingsBackupProgressEvent(runIdInput, payload = {}) {
  const runId = String(runIdInput || "").trim();
  if (!runId) {
    return;
  }

  const map = backupState.progressByRun || {};
  const list = Array.isArray(map[runId]) ? map[runId].slice() : [];
  const message = payload.progress && payload.progress.message
    ? String(payload.progress.message)
    : (payload.errorMessage ? String(payload.errorMessage) : String(payload.status || payload.eventType || "progress"));

  list.push({
    at: payload.at || new Date().toISOString(),
    eventType: String(payload.eventType || "progress"),
    status: String(payload.status || ""),
    message
  });

  if (list.length > 120) {
    list.splice(0, list.length - 120);
  }

  map[runId] = list;
  backupState.progressByRun = map;
}

function isBackupManagerModalOpen() {
  const modalElement = document.getElementById("backupManagerModal");
  return Boolean(modalElement && modalElement.classList.contains("show"));
}

function closeSettingsBackupStream() {
  const source = backupState.streamSource;
  if (source) {
    try {
      source.close();
    } catch {
      // no-op
    }
  }
  backupState.streamSource = null;
  backupState.streamRunId = "";
}

function startSettingsBackupStream(runIdInput) {
  const runId = String(runIdInput || "").trim();
  if (!runId) {
    closeSettingsBackupStream();
    return;
  }

  if (backupState.streamRunId === runId && backupState.streamSource) {
    return;
  }

  closeSettingsBackupStream();

  const source = new EventSource(sessionStreamUrl(`/api/management/backups/runs/${encodeURIComponent(runId)}/stream`));
  backupState.streamSource = source;
  backupState.streamRunId = runId;

  const applySnapshot = (run) => {
    if (backupState.streamSource !== source || !run || typeof run !== "object") {
      return;
    }
    const runs = Array.isArray(backupState.runs) ? backupState.runs : [];
    const idx = runs.findIndex((entry) => entry && entry.id === run.id);
    if (idx >= 0) {
      runs[idx] = run;
    } else {
      runs.unshift(run);
    }
    backupState.runs = runs;

    if (run.status === "running") {
      backupState.activeRun = run;
      if (backupState.runtime && typeof backupState.runtime === "object") {
        backupState.runtime.runningJob = run;
      }
    }

    if (Array.isArray(run.progressEvents) && run.progressEvents.length) {
      const map = backupState.progressByRun || {};
      map[run.id] = run.progressEvents.slice(-120).map((entry) => ({
        at: entry.at || new Date().toISOString(),
        eventType: String(entry.eventType || "progress"),
        status: String(entry.status || ""),
        message: entry.progress && entry.progress.message
          ? String(entry.progress.message)
          : String(entry.message || entry.status || entry.eventType || "progress")
      }));
      backupState.progressByRun = map;
    }

    if (backupState.selectedRunId === run.id) {
      backupState.selectedRun = run;
    }

    renderSettingsBackupRuntime();
    renderSettingsBackupRunsTable();
    renderSettingsBackupDetail();
  };

  source.addEventListener("snapshot", (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data || "{}");
    } catch {
      payload = null;
    }

    if (!payload) {
      return;
    }

    if (payload.run) {
      applySnapshot(payload.run);
      return;
    }

    if (payload.activeRun) {
      applySnapshot(payload.activeRun);
    }
  });

  source.addEventListener("progress", (event) => {
    let payload = null;
    try {
      payload = JSON.parse(event.data || "{}");
    } catch {
      payload = null;
    }

    if (!payload || !payload.runId) {
      return;
    }

    appendSettingsBackupProgressEvent(payload.runId, payload);

    const runs = Array.isArray(backupState.runs) ? backupState.runs : [];
    const idx = runs.findIndex((entry) => entry && entry.id === payload.runId);
    if (idx >= 0) {
      const next = { ...runs[idx] };
      if (payload.status) {
        next.status = payload.status;
      }
      if (payload.progress && typeof payload.progress === "object") {
        next.progress = payload.progress;
      }
      if (payload.errorMessage) {
        next.errorMessage = payload.errorMessage;
      }
      runs[idx] = next;

      if (next.status === "running") {
        backupState.activeRun = next;
      } else if (backupState.activeRun && backupState.activeRun.id === next.id) {
        backupState.activeRun = null;
      }

      if (backupState.runtime && typeof backupState.runtime === "object") {
        backupState.runtime.runningJob = backupState.activeRun || null;
      }

      if (backupState.selectedRunId === payload.runId) {
        backupState.selectedRun = next;
      }
    }

    renderSettingsBackupRuntime();
    renderSettingsBackupRunsTable();
    renderSettingsBackupDetail();
  });

  source.addEventListener("complete", () => {
    if (backupState.runtime && typeof backupState.runtime === "object") {
      backupState.runtime.runningJob = null;
    }
    backupState.activeRun = null;
    renderSettingsBackupRuntime();
    refreshSettingsBackups(false).catch(() => {});
    closeSettingsBackupStream();
  });

  source.onerror = () => {
    closeSettingsBackupStream();
  };
}

async function refreshSettingsBackups(selectLatest = false) {
  if (!(authState.auth && currentUserHasPermission("backups.manage"))) {
    return;
  }

  if (followedRestore || submittingRestore) return;
  const restoreGeneration = lastRestoreGeneration;
  const settingsResult = await apiRequest("/api/management/backups/settings");
  if (restoreGeneration !== lastRestoreGeneration || submittingRestore) return;
  if (!settingsResult.ok) {
    if (lastRestoreGeneration && settingsResult._status === 503 && settingsResult.message === "Restore is in progress. Try again when it finishes.") return;
    setSettingsBackupsMessage(settingsResult.message || "Unable to load backup settings.");
    els.settingsBackupsInlineRuntime.textContent = "Unable to load backup status. Open Backup Manager to retry.";
    return;
  }

  const runsResult = await apiRequest("/api/management/backups/runs?limit=250");
  if (restoreGeneration !== lastRestoreGeneration || submittingRestore) return;
  if (!runsResult.ok) {
    setSettingsBackupsMessage(runsResult.message || "Unable to load backup runs.");
    els.settingsBackupsInlineRuntime.textContent = "Unable to load backup status. Open Backup Manager to retry.";
    return;
  }

  backupState.settings = settingsResult.settings || null;
  backupState.runtime = settingsResult.runtime || null;
  backupState.runs = Array.isArray(runsResult.runs) ? runsResult.runs : [];
  backupState.activeRun = runsResult.activeRun
    || (settingsResult.runtime && settingsResult.runtime.runningJob)
    || null;

  syncSettingsBackupControls();

  const hasSelected = backupState.selectedRunId
    && backupState.runs.some((run) => run && run.id === backupState.selectedRunId);

  if (selectLatest || !hasSelected) {
    const activeRun = backupState.activeRun;
    if (activeRun && activeRun.id) {
      backupState.selectedRunId = activeRun.id;
      backupState.selectedRun = backupState.runs.find((run) => run && run.id === activeRun.id) || activeRun;
    } else {
      const newest = backupState.runs
        .slice()
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
      backupState.selectedRunId = newest ? newest.id : "";
      backupState.selectedRun = newest;
    }
  } else {
    backupState.selectedRun = backupState.runs.find((run) => run && run.id === backupState.selectedRunId) || null;
  }

  renderSettingsBackupRunsTable();
  renderSettingsBackupDetail();
  setSettingsBackupsMessage("");

  if (isBackupManagerModalOpen() && backupState.activeRun && backupState.activeRun.id) {
    startSettingsBackupStream(backupState.activeRun.id);
  } else {
    closeSettingsBackupStream();
  }
}

function formatFileSize(sizeInput) {
  const size = Number(sizeInput || 0);
  if (!Number.isFinite(size) || size <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = size;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${formatNumber(value, index === 0 ? 0 : 2)} ${units[index]}`;
}

function restoreSignInPending() {
  try {
    return window.sessionStorage.getItem(restoreSignInKey) === "1";
  } catch {
    return false;
  }
}

function bindBackups() {
  document.getElementById("loginModal").addEventListener("shown.bs.modal", () => {
    try {
      if (!restoreSignInPending()) return;
      document.getElementById("loginMessage").textContent = "Sign in again, then check Backup Manager History for the restore result.";
      window.sessionStorage.removeItem(restoreSignInKey);
    } catch {
      // Session storage is optional.
    }
  });
  modals.backupManager = new bootstrap.Modal(document.getElementById("backupManagerModal"));
  modals.backupRestoreConfirm = new bootstrap.Modal(document.getElementById("backupRestoreConfirmModal"));
  document.getElementById("backupManagerModal").addEventListener("hidden.bs.modal", onBackupManagerHidden);
  window.addEventListener("kbn:session-ended", closeSettingsBackupStream);
  const restoreConfirm = document.getElementById("backupRestoreConfirmModal");
  const restoreOwner = document.getElementById("settingsBackupRestoreOwnerChoice");
  restoreConfirm.addEventListener("shown.bs.modal", () => restoreOwner.focus());
  restoreConfirm.addEventListener("hidden.bs.modal", onBackupRestoreConfirmModalHidden);
  restoreOwner.addEventListener("change", clearRestorePasswords);
  if (els.settingsOpenBackupManagerBtn) {
    els.settingsOpenBackupManagerBtn.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await openBackupManagerModal();
      } catch {
        showToast("Unable to open Backup Manager. Try again.", "danger");
      } finally {
        button.disabled = false;
      }
    });
  }
  [
    els.settingsBackupScheduleEnabled,
    els.settingsBackupPreset,
    els.settingsBackupKeepLast,
    els.settingsBackupMaxAgeDays
  ].forEach((el) => {
    if (!el) {
      return;
    }
    el.addEventListener("change", () => {
      onSettingsBackupSettingsChanged().catch(() => {});
    });
  });
  if (els.settingsBackupRetentionMode) {
    els.settingsBackupRetentionMode.addEventListener("change", onSettingsBackupRetentionModeChanged);
  }
  if (els.settingsBackupCreateBtn) {
    els.settingsBackupCreateBtn.addEventListener("click", () => {
      onSettingsBackupCreateClicked().catch(() => {});
    });
  }
  if (els.settingsBackupRestoreSource) {
    els.settingsBackupRestoreSource.addEventListener("change", syncSettingsBackupRestoreInputs);
  }
  if (els.settingsBackupRestoreBtn) {
    els.settingsBackupRestoreBtn.addEventListener("click", () => {
      openSettingsBackupRestoreConfirmModal();
    });
  }
  if (els.settingsBackupRestoreConfirmSubmitBtn) {
    els.settingsBackupRestoreConfirmSubmitBtn.addEventListener("click", () => {
      onSettingsBackupRestoreClicked().catch(() => {});
    });
  }
  if (els.settingsBackupRestoreConfirmInput) {
    els.settingsBackupRestoreConfirmInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        onSettingsBackupRestoreClicked().catch(() => {});
      }
    });
  }
  if (els.settingsBackupRefreshBtn) {
    els.settingsBackupRefreshBtn.addEventListener("click", () => {
      refreshSettingsBackups(false).catch(() => {});
    });
  }
  if (els.settingsBackupRunsBody) {
    els.settingsBackupRunsBody.addEventListener("click", onSettingsBackupRunsTableClick);
  }
}

export {
  bindBackups,
  closeSettingsBackupStream,
  refreshSettingsBackups,
  restoreSignInPending,
  setSettingsBackupsMessage
};
