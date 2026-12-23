import { showApplicationDialog } from "./application-dialog.mjs";
import { getOpenEditorPath, openSolutionEditor, refreshCurrentSolutionReviewStatus } from "./editor.mjs";
import { apiRequest, authState, currentUserHasPermission } from "./session.mjs";
import { reloadAdminTreePreserveSelection } from "./tree.mjs";
import { buildButton, escapeHtml, formatDateTime, modals, showToast } from "./ui.mjs";

const els = {
  adminMySubmissionsBtn: document.getElementById("adminMySubmissionsBtn"),
  adminPanelBody: document.getElementById("adminPanelBody"),
  mySubmissionsSummary: document.getElementById("mySubmissionsSummary"),
  mySubmissionsRows: document.getElementById("mySubmissionsRows"),
  mySubmissionsRefreshBtn: document.getElementById("mySubmissionsRefreshBtn"),
  mySubmissionsMessage: document.getElementById("mySubmissionsMessage"),
  reviewQueueTabWrap: document.getElementById("reviewQueueTabWrap"),
  reviewQueueRows: document.getElementById("reviewQueueRows"),
  reviewQueueSummary: document.getElementById("reviewQueueSummary"),
  reviewQueueRefreshBtn: document.getElementById("reviewQueueRefreshBtn"),
  submissionViewMeta: document.getElementById("submissionViewMeta"),
  submissionViewSubmitted: document.getElementById("submissionViewSubmitted"),
  submissionViewPublished: document.getElementById("submissionViewPublished"),
  submissionViewMessage: document.getElementById("submissionViewMessage"),
  submissionViewFlags: document.getElementById("submissionViewFlags"),
  approve: document.getElementById("submissionViewApproveBtn"),
  reject: document.getElementById("submissionViewRejectBtn")
};

const reviewState = {
  open: false,
  queueRequest: 0,
  detailRequest: 0,
  mine: [],
  pending: [],
  decision: null,
  returnToQueue: false
};

async function renderVersionHistoryPanel(kbPath, isCurrent) {
  const history = await apiRequest(`/api/admin/history?path=${encodeURIComponent(kbPath)}`);
  if (!isCurrent() || history.aborted) return;
  if (!history.ok) {
    const wrapper = document.createElement("div");
    wrapper.className = "border rounded p-2 mt-2";
    const error = document.createElement("div");
    error.className = "small text-danger";
    error.textContent = history.message || "Unable to load version history.";
    wrapper.append(error);
    els.adminPanelBody.append(wrapper);
    return;
  }

  const versions = Array.isArray(history.versions) ? history.versions : [];
  if (!versions.length) {
    return;
  }

  const wrapper = document.createElement("div");
  wrapper.className = "border rounded p-2 mt-2";

  const title = document.createElement("div");
  title.className = "fw-semibold mb-2";
  const nodeTypeLabel = history.nodeType === "solution" ? "Solution" : "Question";
  title.textContent = `${nodeTypeLabel} Version History`;
  wrapper.append(title);

  const list = document.createElement("div");
  list.className = "kbn-history-list";

  versions.forEach((version) => {
    const item = document.createElement("div");
    item.className = "kbn-history-item";

    const details = document.createElement("div");
    details.className = "small flex-grow-1";
    details.innerHTML = `<div class="text-secondary">${escapeHtml(formatDateTime(version.createdAt))} | ${escapeHtml(
      version.createdByLabel
    )} | ${escapeHtml(formatHistoryReason(version.reason))}</div>
      <div class="kbn-history-preview">${version.contentPreview ? escapeHtml(version.contentPreview) : "<em class=\"text-secondary\">No preview</em>"}</div>`;

    const rollbackBtn = buildButton(history.nodeType === "solution" ? "Submit rollback" : "Rollback", "btn-outline-danger btn-sm", async () => {
      rollbackBtn.disabled = true;
      deleteBtn.disabled = true;

      const result = await apiRequest("/api/admin/history/rollback", {
        method: "POST",
        body: JSON.stringify({ path: kbPath, versionId: version.id, expectedRevision: history.revisionId })
      });

      if (!result.ok) {
        rollbackBtn.disabled = false;
        deleteBtn.disabled = false;
        showToast(result.message || "Rollback failed.", "danger");
        return;
      }

      showToast(result.mode?.startsWith("pending-") ? "Rollback submitted for approval." : "Rollback complete.", "success");
      await reloadAdminTreePreserveSelection(kbPath);
    });

    const deleteBtn = buildButton("X", "btn-outline-secondary btn-sm", async () => {
      if (deleteBtn.disabled || !await showApplicationDialog({
        title: "Delete this version history entry?",
        message: "The selected saved version will be permanently removed from history.",
        confirmLabel: "Delete version",
        tone: "danger",
        trigger: deleteBtn
      })) return;

      rollbackBtn.disabled = true;
      deleteBtn.disabled = true;

      const result = await apiRequest("/api/admin/history/delete", {
        method: "POST",
        body: JSON.stringify({ path: kbPath, versionId: version.id, expectedRevision: history.revisionId })
      });

      if (!result.ok) {
        rollbackBtn.disabled = false;
        deleteBtn.disabled = false;
        showToast(result.message || "Unable to delete version.", "danger");
        return;
      }

      showToast(result.attachmentCleanupPending
        ? "Version deleted. Attachment cleanup will retry."
        : "Version deleted.", result.attachmentCleanupPending ? "warning" : "success");
      await reloadAdminTreePreserveSelection(kbPath);
    });
    deleteBtn.title = "Delete version";
    deleteBtn.setAttribute("aria-label", "Delete version");

    const actions = document.createElement("div");
    actions.className = "d-flex gap-1";
    if (history.canRollback) actions.append(rollbackBtn);
    if ((authState.auth?.automaticFlagAccess && currentUserHasPermission("content.manage"))) actions.append(deleteBtn);

    item.append(details, actions);
    list.append(item);
  });

  wrapper.append(list);
  els.adminPanelBody.append(wrapper);
}

function formatHistoryReason(reasonInput) {
  const reason = String(reasonInput || "snapshot").trim().toLowerCase();
  if (!reason) {
    return "Snapshot";
  }

  return reason
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function setMySubmissionsMessage(message = "", tone = "danger") {
  if (!els.mySubmissionsMessage) {
    return;
  }

  const level = ["danger", "warning", "success", "secondary"].includes(tone) ? tone : "danger";
  els.mySubmissionsMessage.className = "small text-" + level;
  els.mySubmissionsMessage.textContent = String(message || "").trim();
}

function approvalStatusBadgeHtml(statusInput) {
  const status = String(statusInput || "").trim().toLowerCase();
  const className = status === "pending"
    ? "text-bg-warning"
    : status === "approved"
      ? "text-bg-success"
      : status === "rejected"
        ? "text-bg-danger"
        : "text-bg-secondary";

  return '<span class="badge ' + className + '">' + escapeHtml(status || "unknown") + '</span>';
}

async function openMySubmissionsModal() {
  if (!currentUserHasPermission("content.manage")) {
    showToast("Manage content permission required.", "danger");
    return;
  }

  reviewState.open = true;
  setMySubmissionsMessage("");
  if (modals.mySubmissions) {
    modals.mySubmissions.show();
  }

  await refreshMySubmissionsModal();
}

function onMySubmissionsModalHidden() {
  reviewState.open = false;
  reviewState.queueRequest += 1;
  reviewState.detailRequest += 1;
  setMySubmissionsMessage("");
}

async function refreshMySubmissionsModal() {
  if (!reviewState.open) return;
  const request = ++reviewState.queueRequest;
  setMySubmissionsMessage("Loading submissions…");
  const [mineResult, pendingResult] = await Promise.all([
    apiRequest("/api/admin/reviews/mine?status=pending,rejected,withdrawn,superseded,approved&limit=100"),
    apiRequest("/api/admin/reviews/pending?limit=200")
  ]);
  if (request !== reviewState.queueRequest || mineResult.aborted || pendingResult.aborted) return;
  reviewState.mine = [];
  reviewState.pending = [];
  renderMySubmissionsRows();
  renderReviewQueueRows();
  if (!mineResult.ok) {
    setMySubmissionsMessage(mineResult.message || "Unable to load submissions.", "danger");
    return;
  }

  reviewState.mine = Array.isArray(mineResult.submissions) ? mineResult.submissions : [];
  renderMySubmissionsRows();

  els.reviewQueueTabWrap?.classList.remove("d-none");
  if (!pendingResult.ok) {
    setMySubmissionsMessage(pendingResult.message || "Unable to load review queue.", "danger");
    return;
  }

  reviewState.pending = Array.isArray(pendingResult.submissions) ? pendingResult.submissions : [];
  renderReviewQueueRows();
  setMySubmissionsMessage("");
}

function renderMySubmissionsRows() {
  if (!els.mySubmissionsRows) {
    return;
  }

  const rows = Array.isArray(reviewState.mine) ? reviewState.mine : [];
  els.mySubmissionsRows.innerHTML = "";

  if (els.mySubmissionsSummary) {
    const pendingCount = rows.filter((entry) => entry && entry.status === "pending").length;
    const rejectedCount = rows.filter((entry) => entry && entry.status === "rejected").length;
    els.mySubmissionsSummary.textContent = rows.length
      ? rows.length + " item(s) | Pending: " + pendingCount + " | Rejected: " + rejectedCount
      : "No submissions.";
  }

  if (!rows.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="6" class="small text-secondary">No submissions.</td>';
    els.mySubmissionsRows.append(tr);
    return;
  }

  rows.forEach((submission) => {
    const tr = document.createElement("tr");
    const reason = String(submission.reviewReason || "").trim();
    const actions = [];

    const idAttribute = ' data-submission-id="' + escapeHtml(submission.id) + '"';
    actions.push('<button type="button" class="btn btn-outline-primary btn-sm" data-submission-action="view"' + idAttribute + '>View</button>');
    if (submission.status !== "approved") {
      actions.push('<button type="button" class="btn btn-outline-secondary btn-sm" data-submission-action="reedit"' + idAttribute + '>Re-edit</button>');
    }
    if (submission.status === "pending") {
      actions.push('<button type="button" class="btn btn-outline-danger btn-sm" data-submission-action="withdraw"' + idAttribute + '>Withdraw</button>');
    }

    tr.innerHTML = '<td class="small text-break">' + escapeHtml(submission.path || "") + '</td>'
      + '<td>' + approvalStatusBadgeHtml(submission.status) + '</td>'
      + '<td class="small text-nowrap">' + escapeHtml(formatDateTime(submission.submittedAt)) + '</td>'
      + '<td class="small text-nowrap">' + escapeHtml(submission.reviewedAt ? formatDateTime(submission.reviewedAt) : "-") + '</td>'
      + '<td class="small text-break">' + escapeHtml(reason || "-") + '</td>'
      + '<td class="d-flex gap-1 flex-wrap">' + actions.join("") + '</td>';

    els.mySubmissionsRows.append(tr);
  });
}

function renderReviewQueueRows() {
  if (!els.reviewQueueRows) {
    return;
  }

  const rows = Array.isArray(reviewState.pending) ? reviewState.pending : [];
  els.reviewQueueRows.innerHTML = "";

  if (els.reviewQueueSummary) {
    els.reviewQueueSummary.textContent = rows.length
      ? rows.length + " pending submission(s)."
      : "No pending submissions.";
  }

  if (!rows.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="4" class="small text-secondary">No pending submissions.</td>';
    els.reviewQueueRows.append(tr);
    return;
  }

  rows.forEach((submission) => {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td class="small text-break">' + escapeHtml(submission.path || "") + '</td>'
      + '<td class="small">' + escapeHtml(submission.submittedByLabel || "Unknown account") + '</td>'
      + '<td class="small text-nowrap">' + escapeHtml(formatDateTime(submission.submittedAt)) + '</td>'
      + '<td class="d-flex gap-1 flex-wrap">'
      + '<button type="button" class="btn btn-outline-primary btn-sm" data-review-action="view" data-submission-id="' + escapeHtml(submission.id) + '">View</button>'
      + '</td>';

    els.reviewQueueRows.append(tr);
  });
}

async function onMySubmissionsRowsClicked(event) {
  const target = event && event.target;
  if (!(target instanceof Element)) {
    return;
  }

  const button = target.closest("button[data-submission-action]");
  if (!(button instanceof HTMLButtonElement)) {
    return;
  }

  const action = String(button.getAttribute("data-submission-action") || "").trim().toLowerCase();
  const submissionId = String(button.getAttribute("data-submission-id") || "").trim();
  const submission = reviewState.mine.find(({ id }) => id === submissionId);
  if (!submission) return;

  if (action === "view") {
    await openSubmissionViewModal(submissionId, { fromQueue: true });
  } else if (action === "withdraw") {
    await withdrawMySubmission(submissionId, submission.revision, button);
  } else if (action === "reedit") {
    modals.mySubmissions.hide();
    await openSolutionEditor(submission.path, { source: "retained", submissionId });
  }
}

async function onReviewQueueRowsClicked(event) {
  const target = event && event.target;
  if (!(target instanceof Element)) {
    return;
  }

  const button = target.closest("button[data-review-action]");
  if (!(button instanceof HTMLButtonElement)) {
    return;
  }

  const action = String(button.getAttribute("data-review-action") || "").trim().toLowerCase();
  const submissionId = String(button.getAttribute("data-submission-id") || "").trim();
  if (!submissionId) {
    return;
  }

  if (action === "view") await openSubmissionViewModal(submissionId, { approverView: true, fromQueue: true });
}

async function openSubmissionViewModal(submissionId, options = {}) {
  const request = ++reviewState.detailRequest;
  const approverView = Boolean(options && options.approverView);
  const endpoint = approverView
    ? "/api/admin/reviews/submissions/" + encodeURIComponent(submissionId)
    : "/api/admin/reviews/mine/" + encodeURIComponent(submissionId);

  const result = await apiRequest(endpoint);
  if (request !== reviewState.detailRequest || result.aborted) return;
  if (!result.ok) {
    setMySubmissionsMessage(result.message || "Unable to load submission detail.", "danger");
    return;
  }

  if (els.submissionViewMeta) {
    els.submissionViewMeta.innerHTML = "Path: " + escapeHtml(result.submission.path || "")
      + " | Status: " + approvalStatusBadgeHtml(result.submission.status)
      + " | Submitted by: " + escapeHtml(result.submission.submittedByLabel || "Unknown account")
      + " | Submitted: " + escapeHtml(formatDateTime(result.submission.submittedAt));
  }
  if (els.submissionViewSubmitted) {
    els.submissionViewSubmitted.innerHTML = String(result.submission.renderedHtml || "<em>No content</em>");
  }
  if (els.submissionViewPublished) {
    els.submissionViewPublished.innerHTML = String(result.publishedContent || "<em>No content</em>");
  }
  if (els.submissionViewMessage) {
    els.submissionViewMessage.className = "small text-danger";
    els.submissionViewMessage.textContent = "";
  }

  const { proposedFlags, publishedFlags, submission } = result;
  const changesFlags = submission.changesFlags ?? Boolean(submission.pendingFlags?.length);
  if (!changesFlags) {
    els.submissionViewFlags.textContent = "Article flags will stay as they are.";
  } else {
    const current = publishedFlags?.length ? publishedFlags.join(", ") : "none";
    const proposed = proposedFlags?.length ? proposedFlags.join(", ") : "none";
    els.submissionViewFlags.textContent = "Current article flags: " + current + ". Proposed: " + proposed + ".";
  }

  reviewState.decision = result.canDecide ? { id: submission.id, revision: result.reviewRevision } : null;
  els.reject.classList.toggle("d-none", !reviewState.decision);
  els.approve.classList.toggle("d-none", !reviewState.decision || result.stale);
  if (result.stale && reviewState.decision) {
    els.submissionViewMessage.textContent = "The published article changed. The submitter needs to reopen it and submit again.";
  }

  reviewState.returnToQueue = Boolean(options.fromQueue);
  if (reviewState.returnToQueue) {
    document.getElementById("mySubmissionsModal").addEventListener("hidden.bs.modal",
      () => {
        if (authState.auth && reviewState.returnToQueue) modals.submissionView.show();
      }, { once: true });
    modals.mySubmissions.hide();
  } else {
    modals.submissionView.show();
  }
}

async function withdrawMySubmission(submissionId, revision, trigger) {
  if (trigger.disabled || !await showApplicationDialog({
    title: "Withdraw pending submission?",
    message: "This submission will leave the review queue. You can reopen it from My Submissions.",
    confirmLabel: "Withdraw submission",
    tone: "warning",
    trigger
  })) return false;
  trigger.disabled = true;
  try {
    const result = await apiRequest("/api/admin/reviews/submissions/" + encodeURIComponent(submissionId) + "/withdraw", {
      method: "POST",
      body: JSON.stringify({ revision })
    });
    if (!result.ok) {
      showToast(result.message || "Unable to withdraw submission.", "danger");
      return false;
    }
    showToast("Submission withdrawn.", "success");
    await refreshMySubmissionsModal();
    const editorPath = getOpenEditorPath();
    if (editorPath && result.submission?.path === editorPath) {
      await refreshCurrentSolutionReviewStatus();
    }
    return true;
  } finally {
    trigger.disabled = false;
  }
}

async function decideSubmission(action, trigger) {
  const decision = reviewState.decision;
  if (!decision || trigger.disabled) return;
  const reason = action === "reject" ? await showApplicationDialog({
    title: "Reject submission?",
    field: { label: "Rejection reason", required: true, multiline: true },
    confirmLabel: "Reject submission",
    tone: "warning",
    trigger
  }) : undefined;
  if (reason === null || reviewState.decision !== decision) return;

  els.approve.disabled = true;
  els.reject.disabled = true;
  try {
    const result = await apiRequest("/api/admin/reviews/submissions/" + encodeURIComponent(decision.id) + "/" + action, {
      method: "POST",
      body: JSON.stringify({ reviewRevision: decision.revision, reason })
    });
    if (!result.ok) {
      if (result.aborted || reviewState.decision !== decision) return;
      els.submissionViewMessage.textContent = result.message || "Unable to save the review decision.";
      if (result._status === 409) {
        els.approve.classList.add("d-none");
        els.reject.classList.add("d-none");
        const reopen = buildButton("Reload submission", "btn-outline-primary btn-sm ms-2", () =>
          openSubmissionViewModal(decision.id, { approverView: true }));
        els.submissionViewMessage.append(" ", reopen);
      }
      return;
    }
    showToast(action === "approve" ? "Submission approved and published." : "Submission rejected.", "success");
    modals.submissionView.hide();
    if (action === "approve") await reloadAdminTreePreserveSelection(result.path);
  } finally {
    els.approve.disabled = false;
    els.reject.disabled = false;
  }
}

async function fetchSubmissionForCurrentUser(submissionId) {
  return apiRequest("/api/admin/reviews/mine/" + encodeURIComponent(submissionId));
}

function bindReviews() {
  modals.mySubmissions = new bootstrap.Modal(document.getElementById("mySubmissionsModal"));
  modals.submissionView = new bootstrap.Modal(document.getElementById("submissionViewModal"));
  els.approve.addEventListener("click", () => decideSubmission("approve", els.approve));
  els.reject.addEventListener("click", () => decideSubmission("reject", els.reject));
  document.getElementById("submissionViewModal").addEventListener("hidden.bs.modal", () => {
    reviewState.decision = null;
    if (reviewState.returnToQueue) {
      reviewState.returnToQueue = false;
      openMySubmissionsModal().catch(() => {});
    }
  });
  document.getElementById("mySubmissionsModal").addEventListener("hidden.bs.modal", onMySubmissionsModalHidden);
  if (els.adminMySubmissionsBtn) {
    els.adminMySubmissionsBtn.addEventListener("click", () => {
      openMySubmissionsModal().catch(() => {});
    });
  }
  if (els.mySubmissionsRefreshBtn) {
    els.mySubmissionsRefreshBtn.addEventListener("click", () => {
      refreshMySubmissionsModal().catch(() => {});
    });
  }
  if (els.reviewQueueRefreshBtn) {
    els.reviewQueueRefreshBtn.addEventListener("click", () => {
      refreshMySubmissionsModal().catch(() => {});
    });
  }
  if (els.mySubmissionsRows) {
    els.mySubmissionsRows.addEventListener("click", onMySubmissionsRowsClicked);
  }
  if (els.reviewQueueRows) {
    els.reviewQueueRows.addEventListener("click", onReviewQueueRowsClicked);
  }
}

export {
  bindReviews,
  fetchSubmissionForCurrentUser,
  openSubmissionViewModal,
  renderVersionHistoryPanel,
  withdrawMySubmission
};
