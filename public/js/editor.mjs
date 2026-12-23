import { showApplicationDialog } from "./application-dialog.mjs";
import { bindSolutionImageDialog } from "./editor-image-dialog.mjs";
import { openEditorRecovery } from "./editor-recovery.mjs";
import {
  clearResolvedIntegrityIndicatorsForPath
} from "./integrity.mjs";
import { fetchSubmissionForCurrentUser, openSubmissionViewModal, withdrawMySubmission } from "./reviews.mjs";
import { apiRequest, authState } from "./session.mjs";
import { flagColorMeta, flagIconHtml, flagTextHtml, setFlagApprovalRequirement } from "./settings.mjs";
import { getTreeSelection, reloadAdminTreePreserveSelection } from "./tree.mjs";
import { buildButton, escapeHtml, formatDateTime, modals, showToast } from "./ui.mjs";

const els = {
  adminPanelBody: document.getElementById("adminPanelBody"),
  solutionMessage: document.getElementById("solutionMessage"),
  recoveryStatus: document.getElementById("solutionRecoveryStatus"),
  markdown: document.getElementById("solutionEditor"),
  writeBtn: document.getElementById("solutionWriteBtn"),
  previewBtn: document.getElementById("solutionPreviewBtn"),
  writePanel: document.getElementById("solutionWritePanel"),
  previewStatus: document.getElementById("solutionPreviewStatus"),
  previewBody: document.getElementById("solutionPreviewBody"),
  solutionReviewBanner: document.getElementById("solutionReviewBanner"),
  draftBanner: document.getElementById("draftBanner"),
  solutionFlagsSection: document.getElementById("solutionFlagsSection"),
  solutionFlagsEditor: document.getElementById("solutionFlagsEditor"),
  solutionFlagsMessage: document.getElementById("solutionFlagsMessage"),
  solutionSaveDraftBtn: document.getElementById("solutionSaveDraftBtn"),
  solutionDiscardDraftBtn: document.getElementById("solutionDiscardDraftBtn"),
  solutionDraftChoiceMessage: document.getElementById("solutionDraftChoiceMessage"),
  solutionDraftChoicePublishedBtn: document.getElementById("solutionDraftChoicePublishedBtn"),
  solutionDraftChoiceDraftBtn: document.getElementById("solutionDraftChoiceDraftBtn"),
  solutionDraftChoiceCancelBtn: document.getElementById("solutionDraftChoiceCancelBtn"),
  solutionReviewChoiceMessage: document.getElementById("solutionReviewChoiceMessage"),
  solutionReviewChoicePublishedBtn: document.getElementById("solutionReviewChoicePublishedBtn"),
  solutionReviewChoiceRejectedBtn: document.getElementById("solutionReviewChoiceRejectedBtn"),
  solutionReviewChoiceCancelBtn: document.getElementById("solutionReviewChoiceCancelBtn"),
  solutionPublishBtn: document.getElementById("solutionPublishBtn"),
  solutionCloseBtn: document.getElementById("solutionCloseBtn"),
  bypassBtn: document.getElementById("solutionBypassBtn"),
  downloadEditsBtn: document.getElementById("solutionDownloadEditsBtn"),
  unsavedDialog: document.getElementById("unsavedModal"),
  unsavedSaveBtn: document.getElementById("unsavedSaveBtn"),
  unsavedSaveMessage: document.getElementById("unsavedSaveMessage"),
  unsavedDiscardBtn: document.getElementById("unsavedDiscardBtn"),
  unsavedCancelBtn: document.getElementById("unsavedCancelBtn")
};

const editorState = {
  solutionPath: null,
  solutionRevision: null,
  solutionDraftRevision: null,
  solutionDirty: false,
  solutionCloseAllowed: false,
  solutionEditSource: "published",
  sourceSubmissionId: null,
  solutionDraftMeta: null,
  draftChoiceResolver: null,
  reviewChoiceResolver: null,
  reviewStatus: null,
  pendingImageDeletes: [],
  stagedImages: new Map(),
  writePending: false,
  unsavedReturnFocus: null,
  publishedFlagIds: [],
  stageTimer: null,
  previewRequest: 0,
  openRequest: 0,
  reviewRequest: 0,
  flagsReady: false,
  recovery: null,
  recoverySaved: false,
  closeImageDialog: null
};

const inlineFormat = {
  bold: ["**", "text", "**"],
  italic: ["_", "text", "_"],
  link: ["[", "link text", "](https://example.com)"]
};
const lineFormat = { bullet: "- ", numbered: "1. ", task: "- [ ] ", quote: "> " };
const stagedImageMarker = "\n\n[kbn-staged-images]: <about:blank>\n";

function loadMarkdown(source) {
  editorState.stagedImages.clear();
  const index = source.lastIndexOf(stagedImageMarker);
  const definitions = index < 0 ? "" : source.slice(index + stagedImageMarker.length);
  const lines = definitions.trimEnd().split("\n");
  const matches = lines.map((line) => /^\[(attachment-[a-z0-9-]+)\]: <(\/api\/staged-image\/[^>]+)>$/i.exec(line));
  if (matches.every(Boolean)) {
    for (const [, id, url] of matches) editorState.stagedImages.set(id, url);
    els.markdown.value = source.slice(0, index);
  } else {
    els.markdown.value = source;
  }
}

function currentMarkdown() {
  const source = els.markdown.value;
  const imageDefinitions = [];
  for (const [id, url] of editorState.stagedImages) {
    if (source.includes("][" + id + "]")) imageDefinitions.push("[" + id + "]: <" + url + ">");
  }
  return imageDefinitions.length ? source + stagedImageMarker + imageDefinitions.join("\n") + "\n" : source;
}

function startEditorWrite() {
  if (editorState.writePending) return null;
  editorState.writePending = true;
  const controls = [
    els.solutionPublishBtn, els.solutionSaveDraftBtn, els.solutionDiscardDraftBtn, els.bypassBtn,
    ...els.writePanel.querySelectorAll("button, input, select"),
    ...els.solutionFlagsEditor.querySelectorAll("input")
  ].filter((control) => !control.disabled);
  for (const control of controls) control.disabled = true;
  els.markdown.readOnly = true;
  return () => {
    for (const control of controls) control.disabled = false;
    els.markdown.readOnly = false;
    editorState.writePending = false;
  };
}

function insertMarkdown(text, start = 0, end = text.length) {
  const { selectionStart, selectionEnd } = els.markdown;
  els.markdown.setRangeText(text, selectionStart, selectionEnd, "start");
  els.markdown.focus();
  els.markdown.setSelectionRange(selectionStart + start, selectionStart + end);
  markEditorDirty();
}

function markEditorDirty() {
  editorState.solutionDirty = true;
  editorState.recoverySaved = false;
  const recovery = editorState.recovery;
  if (!recovery) return;
  recovery.save({
    revision: editorState.solutionRevision,
    draftRevision: editorState.solutionDraftRevision,
    content: currentMarkdown(),
    flags: editorState.flagsReady ? collectSelectedSolutionFlagNames() : null,
    imageDeletes: editorState.pendingImageDeletes
  }).then((saved) => {
    if (!saved || recovery !== editorState.recovery) return;
    editorState.recoverySaved = true;
    els.recoveryStatus.textContent = "Recovery copy saved in this browser. Save Draft keeps your text on the server.";
  }).catch(() => {
    if (recovery === editorState.recovery && !editorState.recoverySaved) {
      els.recoveryStatus.textContent = "This browser could not keep a recovery copy. Save Draft before leaving.";
    }
  });
}

function finishRecovery(clear = false) {
  const recovery = editorState.recovery;
  editorState.recovery = null;
  editorState.recoverySaved = false;
  recovery?.cancel();
  if (clear) {
    try {
      recovery?.clear();
    } catch {
      showToast("This browser could not remove the recovery copy.", "warning");
    }
  }
}

async function prepareRecovery(kbPath, source, submissionId, isCurrent) {
  if (!globalThis.crypto?.subtle) return {};
  const query = new URLSearchParams({
    path: kbPath, source: submissionId ? "submission" : source === "draft" ? "draft" : "published"
  });
  if (submissionId) query.set("submission", submissionId);
  try {
    const result = await apiRequest("/api/admin/solution/recovery-key?" + query);
    if (!result.ok || !isCurrent()) return {};
    const recovery = await openEditorRecovery(result, window.localStorage);
    return { recovery, record: await recovery.latest() };
  } catch {
    return {};
  }
}

function formatMarkdown(command) {
  const start = els.markdown.selectionStart;
  const end = els.markdown.selectionEnd;
  const selected = els.markdown.value.slice(start, end);
  if (Object.hasOwn(inlineFormat, command)) {
    const [prefix, placeholder, suffix] = inlineFormat[command];
    const text = selected || placeholder;
    insertMarkdown(prefix + text + suffix, prefix.length, prefix.length + text.length);
    return;
  }

  let text;
  if (Object.hasOwn(lineFormat, command)) {
    text = (selected || "text").split("\n").map((line) => lineFormat[command] + line).join("\n");
  } else if (command === "code") {
    text = "```\n" + (selected || "code") + "\n```";
  } else if (command === "table") {
    text = "| Column | Value |\n| --- | --- |\n| " + (selected.replace(/[\r\n|]+/g, " ") || "Text") + " | Value |";
  } else {
    return;
  }
  const before = start > 0 && els.markdown.value[start - 1] !== "\n" ? "\n\n" : "";
  insertMarkdown(before + text + "\n", before.length, before.length + text.length);
}

function applyHeading(level) {
  const { value, selectionStart, selectionEnd } = els.markdown;
  const first = selectionStart === 0 ? 0 : value.lastIndexOf("\n", selectionStart - 1) + 1;
  const lastSelected = Math.max(selectionStart, selectionEnd - 1);
  const nextBreak = value.indexOf("\n", lastSelected);
  let last = nextBreak < 0 ? value.length : nextBreak;
  const lines = value.slice(first, last).split("\n");
  const underline = /^ {0,3}(?:=+|-+)[ \t]*$/;
  const nextLine = /^\n( {0,3}(?:=+|-+)[ \t]*)(?=\n|$)/.exec(value.slice(last));
  if (lines.length === 1 && lines[0].trim() && nextLine) last += nextLine[0].length;
  const prefix = "#".repeat(level) + " ";
  const text = lines.reduce((headings, line, index) => {
    if (index > 0 && lines[index - 1].trim() && underline.test(line)) return headings;
    const title = line.replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    headings.push(prefix + (title || "Heading"));
    return headings;
  }, []).join("\n");
  els.markdown.setSelectionRange(first, last);
  insertMarkdown(text, prefix.length, text.length);
}

function showWriteView({ focus = false } = {}) {
  editorState.previewRequest += 1;
  els.writePanel.classList.remove("d-none");
  els.writeBtn.setAttribute("aria-pressed", "true");
  els.previewBtn.setAttribute("aria-pressed", "false");
  els.previewStatus.hidden = true;
  els.previewBody.hidden = true;
  els.previewBody.replaceChildren();
  if (focus) els.markdown.focus();
}

async function showPreview() {
  const request = ++editorState.previewRequest;
  const kbPath = editorState.solutionPath;
  if (!kbPath) return;
  els.writePanel.classList.add("d-none");
  els.writeBtn.setAttribute("aria-pressed", "false");
  els.previewBtn.setAttribute("aria-pressed", "true");
  els.previewStatus.hidden = false;
  els.previewStatus.textContent = "Loading preview…";
  els.previewBody.hidden = true;
  let result;
  try {
    result = await apiRequest("/api/admin/solution/preview?path=" + encodeURIComponent(kbPath), {
      method: "POST",
      body: JSON.stringify({ content: currentMarkdown() })
    });
  } catch {
    result = { ok: false };
  }
  if (request !== editorState.previewRequest) return;
  if (!result.ok) {
    els.previewStatus.textContent = result.message || "Could not load the preview. Select Preview to try again.";
    return;
  }
  els.previewStatus.textContent = result.html ? "Preview ready." : "Nothing to preview.";
  els.previewBody.innerHTML = result.html;
  els.previewBody.hidden = !result.html;
}

async function renderSolutionDraftPanel(kbPath, isCurrent) {
  const wrapper = document.createElement("div");
  wrapper.className = "border rounded p-2 mt-2";

  const title = document.createElement("div");
  title.className = "fw-semibold mb-2";
  title.textContent = "Latest Draft";
  wrapper.append(title);

  const result = await apiRequest(`/api/admin/solution/draft?path=${encodeURIComponent(kbPath)}`);
  if (!isCurrent()) return;
  if (!result.ok) {
    const error = document.createElement("div");
    error.className = "small text-secondary";
    error.textContent = result.message || "Draft status unavailable.";
    wrapper.append(error);
    els.adminPanelBody.append(wrapper);
    return;
  }

  if (!result.draftExists || !result.draft) {
    const empty = document.createElement("div");
    empty.className = "small text-secondary";
    empty.textContent = "No draft saved.";
    wrapper.append(empty);
    els.adminPanelBody.append(wrapper);
    return;
  }

  const details = document.createElement("div");
  details.className = "small text-secondary";
  details.textContent = `Saved by ${result.draft.ownerLabel} at ${formatDateTime(result.draft.updatedAt)}.`;

  const actions = document.createElement("div");
  actions.className = "mt-2";
  actions.append(
    buildButton("Edit", "btn-outline-primary btn-sm", () => {
      return openSolutionEditor(kbPath, { source: "draft", isCurrent });
    })
  );

  wrapper.append(details, actions);
  els.adminPanelBody.append(wrapper);
}

function renderAppliedFlagsPanel(appliedFlags) {
  const wrapper = document.createElement("div");
  wrapper.className = "border rounded p-2";

  const title = document.createElement("div");
  title.className = "fw-semibold mb-2";
  title.textContent = "Flags";
  wrapper.append(title);

  const flags = Array.isArray(appliedFlags) ? appliedFlags : [];
  if (!flags.length) {
    const empty = document.createElement("div");
    empty.className = "small text-secondary";
    empty.textContent = "No flags applied.";
    wrapper.append(empty);
    els.adminPanelBody.append(wrapper);
    return;
  }

  const list = document.createElement("div");
  list.className = "vstack gap-2";

  flags.forEach((flag) => {
    const message = String(flag && (flag.message || flag.name) ? (flag.message || flag.name) : "").trim();
    if (!message) {
      return;
    }

    const colorMeta = flagColorMeta(flag.colorClass, "text-secondary", flag.backgroundColor);
    const iconHtml = flagIconHtml(flag.iconClass, "me-2");

    const item = document.createElement("div");
    item.className = "border rounded py-2 px-3";
    item.innerHTML = flagTextHtml(`${iconHtml}${escapeHtml(message)}`, colorMeta, "", { fillWidth: true });
    list.append(item);
  });

  if (!list.childNodes.length) {
    const empty = document.createElement("div");
    empty.className = "small text-secondary";
    empty.textContent = "No flags applied.";
    wrapper.append(empty);
    els.adminPanelBody.append(wrapper);
    return;
  }

  wrapper.append(list);
  els.adminPanelBody.append(wrapper);
}

function setSolutionFlagsMessage(message, tone = "danger") {
  if (!els.solutionFlagsMessage) {
    return;
  }

  const text = String(message || "").trim();
  if (!text) {
    els.solutionFlagsMessage.className = "small text-danger";
    els.solutionFlagsMessage.textContent = "";
    return;
  }

  const level = ["danger", "warning", "success", "secondary"].includes(tone) ? tone : "danger";
  els.solutionFlagsMessage.className = `small text-${level}`;
  els.solutionFlagsMessage.textContent = text;
}

function renderSolutionFlagsEditor(kbPath, availableFlags, selectedFlagNames) {
  if (!els.solutionFlagsEditor) {
    return;
  }

  els.solutionFlagsEditor.innerHTML = "";
  setSolutionFlagsMessage("");

  const flags = Array.isArray(availableFlags) ? availableFlags : [];
  const selected = new Set(Array.isArray(selectedFlagNames) ? selectedFlagNames : []);

  if (!flags.length) {
    const empty = document.createElement("div");
    empty.className = "small text-secondary";
    empty.textContent = "No flags are available for this article.";
    els.solutionFlagsEditor.append(empty);
    return;
  }

  const safePathPrefix = String(kbPath || "").replace(/[^a-z0-9]/gi, "-").toLowerCase() || "solution";

  flags.forEach((flag, idx) => {
    const row = document.createElement("div");
    row.className = "mb-2";

    const checkboxId = `solution-flag-${safePathPrefix}-${idx}`;
    const colorMeta = flagColorMeta(flag.colorClass, "text-secondary", flag.backgroundColor);
    const iconHtml = flagIconHtml(flag.iconClass, "me-1");
    const nameHtml = flagTextHtml(`${iconHtml}${escapeHtml(flag.name)}`, colorMeta, "fw-semibold", { fillWidth: true });
    const messageHtml = flagTextHtml(`${iconHtml}${escapeHtml(flag.message || "")}`, colorMeta, "small", { fillWidth: true });

    row.innerHTML = `<div class="form-check">
      <input class="form-check-input kbn-solution-flag-checkbox" type="checkbox" id="${checkboxId}" data-flag-name="${escapeHtml(flag.id)}" ${selected.has(flag.id) ? "checked" : ""} />
      <label class="form-check-label d-block" for="${checkboxId}">${nameHtml}</label>
    </div>
    <div class="ms-4">${messageHtml}</div>`;

    const checkbox = row.querySelector(".kbn-solution-flag-checkbox");
    if (checkbox) {
      checkbox.addEventListener("change", () => {
        markEditorDirty();
        setSolutionFlagsMessage("");
      });
    }

    els.solutionFlagsEditor.append(row);
  });

  const helper = document.createElement("div");
  helper.className = "small text-secondary pt-1";
  helper.textContent = "Flag changes are included in the submission for review.";
  els.solutionFlagsEditor.append(helper);
}

function collectSelectedSolutionFlagNames() {
  if (!els.solutionFlagsEditor) {
    return [];
  }

  const inputs = Array.from(els.solutionFlagsEditor.querySelectorAll("input.kbn-solution-flag-checkbox"));
  const selectedNames = inputs
    .filter((input) => Boolean(input.checked))
    .map((input) => String(input.getAttribute("data-flag-name") || "").trim())
    .filter(Boolean);

  return [...new Set(selectedNames)];
}

function promptSolutionDraftChoice(kbPath, draftMeta) {
  if (!modals.solutionDraftChoice || !els.solutionDraftChoiceMessage) {
    return Promise.resolve("published");
  }

  const owner = draftMeta?.ownerLabel || "Unknown account";
  const updatedAt = draftMeta && draftMeta.updatedAt ? formatDateTime(draftMeta.updatedAt) : "unknown";
  els.solutionDraftChoiceMessage.textContent = `A draft exists for ${kbPath}. Last saved by ${owner} at ${updatedAt}.`;

  return new Promise((resolve) => {
    editorState.draftChoiceResolver = resolve;
    modals.solutionDraftChoice.show();
  });
}

function resolveSolutionDraftChoice(choiceInput) {
  const resolver = editorState.draftChoiceResolver;
  if (!resolver) {
    return;
  }

  editorState.draftChoiceResolver = null;
  if (modals.solutionDraftChoice) {
    modals.solutionDraftChoice.hide();
  }

  const choice = choiceInput === "draft" ? "draft" : choiceInput === "published" ? "published" : "cancel";
  resolver(choice);
}

function onSolutionDraftChoiceModalHidden() {
  const resolver = editorState.draftChoiceResolver;
  if (!resolver) {
    return;
  }

  editorState.draftChoiceResolver = null;
  resolver("cancel");
}

function promptSolutionReviewChoice(kbPath, rejectedMeta) {
  if (!modals.solutionReviewChoice || !els.solutionReviewChoiceMessage) {
    return Promise.resolve("published");
  }

  const updatedAt = rejectedMeta && rejectedMeta.updatedAt
    ? formatDateTime(rejectedMeta.updatedAt)
    : "unknown";
  const reviewedBy = rejectedMeta && rejectedMeta.reviewedBy
    ? String(rejectedMeta.reviewedBy)
    : "approver";
  const reason = rejectedMeta && rejectedMeta.reviewReason
    ? String(rejectedMeta.reviewReason)
    : "No reason provided.";

  els.solutionReviewChoiceMessage.innerHTML = "A rejected submission exists for "
    + escapeHtml(kbPath)
    + ".<br/>Reviewed by "
    + escapeHtml(reviewedBy)
    + " at "
    + escapeHtml(updatedAt)
    + ".<br/>Reason: "
    + escapeHtml(reason);

  return new Promise((resolve) => {
    editorState.reviewChoiceResolver = resolve;
    modals.solutionReviewChoice.show();
  });
}

function resolveSolutionReviewChoice(choiceInput) {
  const resolver = editorState.reviewChoiceResolver;
  if (!resolver) {
    return;
  }

  editorState.reviewChoiceResolver = null;
  if (modals.solutionReviewChoice) {
    modals.solutionReviewChoice.hide();
  }

  const choice = choiceInput === "rejected"
    ? "rejected"
    : choiceInput === "published"
      ? "published"
      : "cancel";
  resolver(choice);
}

function onSolutionReviewChoiceModalHidden() {
  const resolver = editorState.reviewChoiceResolver;
  if (!resolver) {
    return;
  }

  editorState.reviewChoiceResolver = null;
  resolver("cancel");
}

async function openSolutionEditor(kbPath, options = {}) {
  if (editorState.writePending || (editorState.solutionDirty && !options.replace)) return;
  const request = ++editorState.openRequest;
  const isCurrent = () => request === editorState.openRequest && (options.isCurrent?.() ?? true);
  const result = await apiRequest("/api/admin/solution?path=" + encodeURIComponent(kbPath));
  if (!isCurrent() || result.aborted) return;
  if (!result.ok) {
    showToast(result.message || "Unable to open solution editor.", "danger");
    return;
  }

  const reviewPayload = result.review && typeof result.review === "object" ? result.review : {};
  const reviewStatus = reviewPayload.status && typeof reviewPayload.status === "object" ? reviewPayload.status : null;
  setFlagApprovalRequirement(
    reviewPayload.settings && reviewPayload.settings.flagEditsRequireApproval
  );

  els.bypassBtn.classList.toggle("d-none", !authState.auth?.isOwner);

  const publishedContent = typeof result.publishedContent === "string"
    ? result.publishedContent
    : (typeof result.content === "string" ? result.content : "<p></p>");
  const draftContent = typeof result.draftContent === "string" ? result.draftContent : null;
  const hasDraft = Boolean(result.draftExists && result.draft && draftContent !== null);

  const ownPendingId = reviewStatus && reviewStatus.ownPending ? reviewStatus.ownPending.id : "";
  const ownRejectedId = reviewStatus && reviewStatus.ownRejected ? reviewStatus.ownRejected.id : "";

  let pendingSubmission = null;
  if (ownPendingId) {
    const pendingDetail = await loadSolutionSubmissionDetail(ownPendingId);
    if (!isCurrent() || pendingDetail.aborted) return;
    if (pendingDetail.ok && pendingDetail.submission) {
      pendingSubmission = pendingDetail.submission;
    }
  }

  let rejectedSubmission = null;
  if (ownRejectedId) {
    const rejectedDetail = await loadSolutionSubmissionDetail(ownRejectedId);
    if (!isCurrent() || rejectedDetail.aborted) return;
    if (rejectedDetail.ok && rejectedDetail.submission) {
      rejectedSubmission = rejectedDetail.submission;
    }
  }

  let source = options && ["draft", "published", "pending", "rejected", "retained"].includes(options.source)
    ? options.source
    : "";

  if (!source) {
    if (pendingSubmission) {
      source = "pending";
    } else if (rejectedSubmission) {
      const choice = await promptSolutionReviewChoice(kbPath, reviewStatus.ownRejected || rejectedSubmission);
      if (!isCurrent() || choice === "cancel") {
        return;
      }
      source = choice === "rejected" ? "rejected" : "published";
    } else {
      source = "published";
    }
  }

  if (source === "rejected" && !rejectedSubmission) {
    source = "published";
    showToast("Rejected submission not found. Opened published version.", "warning");
  }
  if (source === "pending" && !pendingSubmission) {
    source = "published";
    showToast("Pending submission not found. Opened published version.", "warning");
  }

  if (hasDraft && !options.source && source === "published") {
    const choice = await promptSolutionDraftChoice(kbPath, result.draft);
    if (!isCurrent() || choice === "cancel") {
      return;
    }
    source = choice === "draft" ? "draft" : "published";
  }

  if (!hasDraft && source === "draft") {
    source = "published";
    showToast("No draft found. Opened published version.", "warning");
  }

  let editorContent = publishedContent;
  let stagedImageDeletes = [];
  let openedSubmission = source === "pending" ? pendingSubmission : source === "rejected" ? rejectedSubmission : null;

  if (source === "retained") {
    const detail = await loadSolutionSubmissionDetail(options.submissionId);
    if (!isCurrent() || detail.aborted) return;
    if (!detail.ok || detail.submission?.path !== kbPath) {
      showToast(detail.message || "Unable to open that submission.", "danger");
      return;
    }
    openedSubmission = detail.submission;
  }
  if (source === "draft" && hasDraft) {
    editorContent = draftContent;
  } else if (openedSubmission) {
    editorContent = openedSubmission.contentMarkdown ?? publishedContent;
    stagedImageDeletes = openedSubmission.imageDeletes ?? [];
  }

  const flagsPreview = await apiRequest("/api/admin/solution/view?path=" + encodeURIComponent(kbPath));
  if (!isCurrent() || flagsPreview.aborted) return;
  const { recovery, record } = await prepareRecovery(kbPath, source, openedSubmission?.id, isCurrent);
  if (!isCurrent()) return;
  let recovered;
  if (record) {
    const stale = record.value.revision !== result.revisionId || record.value.draftRevision !== result.draftRevision;
    const resume = await showApplicationDialog({
      title: "Recover unsaved edits?",
      message: stale
        ? "This copy is based on an earlier version. Recover it to copy your edits, then reopen the latest version before saving."
        : "This browser has unsaved edits for this article.",
      confirmLabel: "Recover edits",
      cancelLabel: "Continue without recovering"
    });
    if (!isCurrent()) return;
    if (resume) {
      recovery.resume(record);
      recovered = record.value;
    }
  }
  finishRecovery();
  editorState.recovery = recovery;
  editorState.recoverySaved = Boolean(recovered);
  els.recoveryStatus.textContent = recovery
    ? "Unsaved edits can be recovered in this browser when you sign in again with the same access."
    : "Browser recovery is unavailable. Save Draft to keep your text before leaving.";

  showWriteView();
  editorState.solutionPath = kbPath;
  editorState.solutionRevision = recovered?.revision ?? result.revisionId;
  editorState.solutionDraftRevision = recovered?.draftRevision ?? result.draftRevision;
  editorState.solutionDirty = Boolean(recovered);
  editorState.solutionCloseAllowed = false;
  editorState.solutionEditSource = source;
  editorState.sourceSubmissionId = openedSubmission?.id ?? null;
  editorState.solutionDraftMeta = hasDraft ? result.draft : null;
  editorState.reviewStatus = reviewStatus;
  editorState.pendingImageDeletes = [...new Set((recovered?.imageDeletes ?? stagedImageDeletes).map((entry) => String(entry || "").trim()).filter(Boolean))];

  if (els.solutionFlagsSection) {
    els.solutionFlagsSection.open = false;
    els.solutionFlagsSection.classList.remove("d-none");
  }
  editorState.publishedFlagIds = [];
  renderSolutionFlagsEditor(kbPath, [], []);
  editorState.flagsReady = flagsPreview.ok;
  if (flagsPreview.ok) {
    editorState.publishedFlagIds = flagsPreview.flagNames || [];
    const selectedFlagNames = recovered?.flags ??
      (openedSubmission?.changesFlags ? openedSubmission.pendingFlags : editorState.publishedFlagIds);
    renderSolutionFlagsEditor(kbPath, flagsPreview.availableFlags || [], selectedFlagNames);
    applySelectedSolutionFlags(selectedFlagNames);
  } else {
    setSolutionFlagsMessage("Article flags could not be loaded. Save your text as a draft or reopen the editor before submitting.", "danger");
    els.solutionFlagsSection.open = true;
  }

  els.solutionMessage.textContent = "";
  els.downloadEditsBtn.classList.add("d-none");
  if (hasDraft && (source === "draft" || source === "published")) {
    const owner = result.draft.ownerLabel;
    const updatedAt = formatDateTime(result.draft.updatedAt);
    els.draftBanner.classList.remove("d-none");
    if (source === "draft") {
      els.draftBanner.textContent = "Editing latest draft saved by " + owner + " at " + updatedAt + ".";
    } else {
      els.draftBanner.textContent = "Draft available from " + owner + " at " + updatedAt + ". Editing published version.";
    }
  } else {
    els.draftBanner.classList.add("d-none");
    els.draftBanner.textContent = "";
  }

  loadMarkdown(recovered?.content ?? editorContent);
  if (recovered) {
    els.recoveryStatus.textContent = "Unsaved edits recovered from this browser. Review them before saving.";
    els.downloadEditsBtn.classList.remove("d-none");
  }

  renderSolutionReviewBanner(kbPath);
  clearInterval(editorState.stageTimer);
  editorState.stageTimer = setInterval(keepEditorImages, 60000);
  modals.solution.show();
}

async function keepEditorImages() {
  if (!editorState.solutionPath) return;
  const ids = [...editorState.stagedImages.values()].map((url) =>
    /^\/api\/staged-image\/([a-f0-9-]{36})#/.exec(url)?.[1]).filter(Boolean);
  if (!ids.length) return;
  // The saved draft and submission protect their own images independently of this editor.
  const endpoint = "/api/admin/solution/image-stage/keep?path=" + encodeURIComponent(editorState.solutionPath);
  for (let index = 0; index < ids.length; index += 256) {
    await apiRequest(endpoint, { method: "POST", body: JSON.stringify({ ids: ids.slice(index, index + 256) }) }).catch(() => {});
  }
}

async function loadSolutionSubmissionDetail(submissionId) {
  if (!submissionId) {
    return { ok: false, message: "Submission id is required." };
  }

  return fetchSubmissionForCurrentUser(submissionId);
}

function applySelectedSolutionFlags(flagNames) {
  if (!els.solutionFlagsEditor) {
    return;
  }

  const selectedSet = new Set(Array.isArray(flagNames) ? flagNames : []);
  const checkboxes = Array.from(els.solutionFlagsEditor.querySelectorAll("input.kbn-solution-flag-checkbox"));
  checkboxes.forEach((checkbox) => {
    const name = String(checkbox.getAttribute("data-flag-name") || "").trim();
    checkbox.checked = selectedSet.has(name);
  });
}

async function refreshCurrentSolutionReviewStatus() {
  if (!editorState.solutionPath) {
    return;
  }

  const request = ++editorState.reviewRequest;
  const path = editorState.solutionPath;
  const result = await apiRequest("/api/admin/reviews/solution-status?path=" + encodeURIComponent(path));
  if (request !== editorState.reviewRequest || path !== editorState.solutionPath || result.aborted) return;
  if (!result.ok) {
    els.solutionMessage.textContent = result.message || "Could not refresh review status. Reopen this article to check it.";
    return;
  }

  editorState.reviewStatus = result.status && typeof result.status === "object" ? result.status : null;
  if (result.settings && typeof result.settings.flagEditsRequireApproval === "boolean") {
    setFlagApprovalRequirement(result.settings.flagEditsRequireApproval);
  }
  renderSolutionReviewBanner(editorState.solutionPath);
}

function renderSolutionReviewBanner(kbPath) {
  if (!els.solutionReviewBanner) {
    return;
  }

  const review = editorState.reviewStatus;
  const stagedDeletes = Array.isArray(editorState.pendingImageDeletes) ? editorState.pendingImageDeletes : [];

  if (!review && !stagedDeletes.length) {
    els.solutionReviewBanner.className = "alert alert-info d-none mb-0";
    els.solutionReviewBanner.textContent = "";
    return;
  }

  let tone = "info";
  let summary = "";
  const actions = [];

  if (review && review.ownPending) {
    tone = "warning";
    summary = "Pending submission from " + formatDateTime(review.ownPending.submittedAt) + ". Awaiting approver review.";
    actions.push('<button type="button" class="btn btn-outline-primary btn-sm" data-review-banner-action="view" data-submission-id="' + escapeHtml(review.ownPending.id) + '">View Submission</button>');
    actions.push('<button type="button" class="btn btn-outline-danger btn-sm" data-review-banner-action="withdraw" data-submission-id="' + escapeHtml(review.ownPending.id) + '">Withdraw</button>');
  } else if (review && review.ownRejected) {
    tone = "danger";
    summary = "Last submission was rejected.";
    if (review.ownRejected.reviewReason) {
      summary += " Reason: " + review.ownRejected.reviewReason;
    }
    actions.push('<button type="button" class="btn btn-outline-primary btn-sm" data-review-banner-action="view" data-submission-id="' + escapeHtml(review.ownRejected.id) + '">View Rejection</button>');
    actions.push('<button type="button" class="btn btn-outline-warning btn-sm" data-review-banner-action="reedit" data-submission-id="' + escapeHtml(review.ownRejected.id) + '">Re-edit Rejected</button>');
  } else if (review && review.blockedByOtherUser && review.activePending) {
    tone = "warning";
    summary = "Another submission is pending for this solution by " + (review.activePending.submittedByLabel || "Unknown account") + ".";
  }

  if (!summary && !stagedDeletes.length) {
    els.solutionReviewBanner.className = "alert alert-info d-none mb-0";
    els.solutionReviewBanner.textContent = "";
    return;
  }

  const stagedText = stagedDeletes.length
    ? '<div class="small mt-1">Staged image deletes: ' + escapeHtml(stagedDeletes.join(", ")) + '</div>'
    : "";

  els.solutionReviewBanner.className = "alert alert-" + tone + " mb-0";
  els.solutionReviewBanner.innerHTML = '<div class="small">' + escapeHtml(summary) + '</div>'
    + stagedText
    + (actions.length ? '<div class="d-flex flex-wrap gap-2 mt-2">' + actions.join("") + '</div>' : "");

  const actionButtons = Array.from(els.solutionReviewBanner.querySelectorAll("button[data-review-banner-action]"));
  actionButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const action = String(button.getAttribute("data-review-banner-action") || "").trim().toLowerCase();
      const submissionId = String(button.getAttribute("data-submission-id") || "").trim();
      handleSolutionReviewBannerAction(action, submissionId, button).catch(() => {});
    });
  });
}

async function handleSolutionReviewBannerAction(action, submissionId, button) {
  if (!action) {
    return;
  }

  if (action === "view" && submissionId) {
    await openSubmissionViewModal(submissionId, { approverView: false });
    return;
  }

  if (action === "withdraw" && submissionId) {
    if (await withdrawMySubmission(submissionId, editorState.reviewStatus?.ownPending?.revision, button)) {
      await refreshCurrentSolutionReviewStatus();
    }
    return;
  }

  if (action === "reedit" && submissionId) {
    if (editorState.solutionDirty) {
      els.solutionMessage.textContent = "Save or discard your current edits before reopening the rejected submission.";
      return;
    }
    await openSolutionEditor(editorState.solutionPath, { source: "rejected" });
  }
}

function insertStagedImage(dataUrl, alternativeText) {
  const staged = [...editorState.stagedImages].find(([, url]) => url === dataUrl);
  const id = staged?.[0] ?? "attachment-" + crypto.getRandomValues(new Uint32Array(2)).join("-");
  const alt = alternativeText.replace(/([\\[\]*_~<!>])/g, "\\$1");
  const text = "![" + alt + "][" + id + "]";
  editorState.stagedImages.set(id, dataUrl);
  insertMarkdown(text, text.length, text.length);
}


function onSolutionModalHide(event) {
  if (editorState.writePending) {
    event.preventDefault();
    return;
  }
  if (editorState.solutionCloseAllowed) {
    return;
  }

  if (editorState.solutionDirty) {
    event.preventDefault();
    if (els.unsavedDialog.open) return;
    editorState.unsavedReturnFocus = document.activeElement;
    els.unsavedSaveMessage.textContent = "";
    els.unsavedDialog.showModal();
  }
}

async function onSolutionModalHidden() {
  const path = editorState.solutionPath;
  await cleanupSolutionEditorSession();
  if (!editorState.solutionPath && document.activeElement === document.body && getTreeSelection()?.path === path) {
    document.getElementById("adminEditSolutionBtn")?.focus();
  }
}

async function cleanupSolutionEditorSession() {
  editorState.openRequest += 1;
  editorState.reviewRequest += 1;
  finishRecovery();
  editorState.closeImageDialog?.();
  clearInterval(editorState.stageTimer);

  editorState.solutionPath = null;
  showWriteView();
  loadMarkdown("");
  editorState.solutionDirty = false;
  editorState.solutionCloseAllowed = false;
  editorState.solutionEditSource = "published";
  editorState.sourceSubmissionId = null;
  editorState.solutionDraftMeta = null;
  editorState.reviewStatus = null;
  editorState.pendingImageDeletes = [];
  editorState.reviewChoiceResolver = null;

  if (els.solutionReviewBanner) {
    els.solutionReviewBanner.className = "alert alert-info d-none mb-0";
    els.solutionReviewBanner.textContent = "";
  }

  await reloadAdminTreePreserveSelection(getTreeSelection()?.path ?? "");
}

async function onSaveDraftClicked() {
  await saveDraft();
}

async function saveDraft() {
  if (!editorState.solutionPath) {
    return false;
  }

  const finish = startEditorWrite();
  if (!finish) return false;
  const content = currentMarkdown();
  let result;
  try {
    result = await apiRequest(`/api/admin/solution/draft?path=${encodeURIComponent(editorState.solutionPath)}`, {
      method: "POST",
      body: JSON.stringify({ ...editorRevision(), content })
    });
  } catch {
    result = { ok: false };
  } finally {
    finish();
  }

  if (!result.ok) {
    showWriteFailure(result, "Failed to save draft.");
    return false;
  }

  els.solutionMessage.textContent = "";
  editorState.solutionDraftRevision = result.draftRevision;
  const selectedFlags = collectSelectedSolutionFlagNames();
  const flagsChanged = editorState.flagsReady && (selectedFlags.length !== editorState.publishedFlagIds.length ||
    selectedFlags.some((id) => !editorState.publishedFlagIds.includes(id)));
  if (flagsChanged || editorState.pendingImageDeletes.length) {
    markEditorDirty();
    els.solutionMessage.textContent = "Draft text saved. Flag and image removal changes still need to be submitted or discarded.";
    return false;
  }
  editorState.solutionDirty = false;
  editorState.recoverySaved = false;
  try {
    editorState.recovery?.clear();
    els.recoveryStatus.textContent = "Draft saved on the server.";
  } catch {
    els.recoveryStatus.textContent = "Draft saved on the server. This browser could not remove its recovery copy.";
  }
  showToast("Draft saved.", "success");
  return true;
}

async function onDiscardDraftClicked() {
  if (!editorState.solutionPath || editorState.writePending) return;
  const fromDraft = editorState.solutionEditSource === "draft";
  const confirmed = await showApplicationDialog({
    title: "Discard the saved draft?",
    message: fromDraft ? "This deletes your draft and reopens the published article." : "This deletes your saved draft.",
    confirmLabel: "Discard draft",
    tone: "warning",
    trigger: els.solutionDiscardDraftBtn
  });
  if (!confirmed || !editorState.solutionPath) return;
  const finish = startEditorWrite();
  if (!finish) return;
  const kbPath = editorState.solutionPath;
  let result;
  try {
    result = await apiRequest(`/api/admin/solution/draft?path=${encodeURIComponent(kbPath)}`, {
      method: "DELETE",
      body: JSON.stringify({ expectedDraftRevision: editorState.solutionDraftRevision })
    });
  } catch {
    result = { ok: false };
  } finally {
    finish();
  }

  if (!result.ok) {
    showWriteFailure(result, "Unable to discard draft.");
    return;
  }

  els.solutionMessage.textContent = "";
  editorState.solutionDraftMeta = null;
  editorState.solutionDraftRevision = result.draftRevision;
  els.draftBanner.classList.add("d-none");
  els.draftBanner.textContent = "";
  showToast("Draft discarded.", "success");
  if (fromDraft) {
    finishRecovery(true);
    await openSolutionEditor(kbPath, { source: "published", replace: true });
  }
}

function showWriteFailure(result, fallback) {
  if (result.aborted) return;
  const conflict = result._status === 409;
  els.solutionMessage.textContent = (result.message || fallback) +
    (conflict ? " Download your edits, then reopen the article and compare with the latest version." : "");
  els.downloadEditsBtn.classList.remove("d-none");
}

function editorRevision() {
  return {
    expectedRevision: editorState.solutionRevision,
    expectedDraftRevision: editorState.solutionDraftRevision,
    sourceSubmissionId: editorState.sourceSubmissionId ?? undefined,
    fromDraft: editorState.solutionEditSource === "draft"
  };
}

function downloadEdits() {
  const url = URL.createObjectURL(new Blob([currentMarkdown()], { type: "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "article-edits.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function onPublishClicked(bypassReason) {
  if (!editorState.solutionPath) {
    return;
  }

  els.solutionMessage.textContent = "";
  setSolutionFlagsMessage("");

  if (!editorState.flagsReady) {
    setSolutionFlagsMessage("Reopen this article to load its flags before submitting.", "danger");
    return;
  }

  const selectedFlags = collectSelectedSolutionFlagNames();
  const content = currentMarkdown();
  const payload = { ...editorRevision(), content };
  if (selectedFlags.length !== editorState.publishedFlagIds.length ||
      selectedFlags.some((id) => !editorState.publishedFlagIds.includes(id))) {
    payload.flagNames = selectedFlags;
  }
  payload.pendingImageDeletes = editorState.pendingImageDeletes;
  if (bypassReason) payload.bypass = { reason: bypassReason };

  const finish = startEditorWrite();
  if (!finish) return;
  let result;
  try {
    result = await apiRequest("/api/admin/solution?path=" + encodeURIComponent(editorState.solutionPath), {
      method: "PUT",
      body: JSON.stringify(payload)
    });
  } catch {
    result = { ok: false };
  } finally {
    finish();
  }

  if (!result.ok) {
    showWriteFailure(result, bypassReason ? "Publication failed." : "Submission failed.");
    return;
  }

  if (result.mode === "published") {
    clearResolvedIntegrityIndicatorsForPath(editorState.solutionPath, {
      clearDefaultSolution: Boolean(content.trim()),
      clearEmptySolution: Boolean(content.trim())
    });
  }

  finishRecovery(true);
  editorState.solutionCloseAllowed = true;
  editorState.solutionDirty = false;
  editorState.pendingImageDeletes = [];
  modals.solution.hide();

  if (result.mode === "published" && !bypassReason) {
    showToast("Published.", "success");
  } else if (result.mode === "pending-submitted") {
    showToast("Submitted for approval.", "success");
  } else if (result.mode === "pending-updated") {
    showToast("Pending submission updated.", "success");
  } else {
    showToast("Published without review. The reason was recorded in the audit log.", "success");
  }
}

function getOpenEditorPath() {
  return editorState.solutionPath;
}

function closeEditorFromTree() {
  if (editorState.solutionPath) {
    modals.solution.hide();
    return !editorState.solutionDirty && !editorState.writePending;
  }
  editorState.openRequest += 1;
  resolveSolutionDraftChoice("cancel");
  resolveSolutionReviewChoice("cancel");
  return true;
}

function bindEditor() {
  modals.solution = new bootstrap.Modal(document.getElementById("solutionModal"));
  modals.solutionDraftChoice = new bootstrap.Modal(document.getElementById("solutionDraftChoiceModal"));
  modals.solutionReviewChoice = new bootstrap.Modal(document.getElementById("solutionReviewChoiceModal"));
  const solutionModalElement = document.getElementById("solutionModal");
  solutionModalElement.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.target.closest("dialog")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    modals.solution.hide();
  }, true);
  els.unsavedDialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") event.stopPropagation();
  });
  els.unsavedDialog.addEventListener("cancel", (event) => {
    if (editorState.writePending) event.preventDefault();
  });
  els.unsavedDialog.addEventListener("close", () => {
    const trigger = editorState.unsavedReturnFocus;
    editorState.unsavedReturnFocus = null;
    if (solutionModalElement.classList.contains("show") && !editorState.solutionCloseAllowed) {
      (solutionModalElement.contains(trigger) ? trigger : els.solutionCloseBtn).focus();
    }
  });
  editorState.closeImageDialog = bindSolutionImageDialog({
    editor: els.markdown,
    getPath: () => editorState.solutionPath,
    insert: insertStagedImage
  });
  const headingLevel = document.getElementById("solutionHeadingLevel");
  headingLevel.addEventListener("change", () => {
    if (!headingLevel.value) return;
    applyHeading(Number(headingLevel.value));
    headingLevel.value = "";
  });
  els.writeBtn.addEventListener("click", () => showWriteView({ focus: true }));
  els.previewBtn.addEventListener("click", showPreview);
  els.markdown.addEventListener("input", markEditorDirty);
  window.addEventListener("beforeunload", (event) => {
    if (editorState.solutionDirty && !editorState.recoverySaved) event.preventDefault();
  });
  window.addEventListener("kbn:session-ended", () => {
    editorState.openRequest += 1;
    editorState.reviewRequest += 1;
    editorState.previewRequest += 1;
    editorState.closeImageDialog?.();
    clearInterval(editorState.stageTimer);
    editorState.solutionDirty = false;
    finishRecovery();
    loadMarkdown("");
  });
  document.getElementById("solutionMarkdownTools").addEventListener("click", (event) => {
    const command = event.target.closest("[data-markdown]")?.dataset.markdown;
    if (command) formatMarkdown(command);
  });
  solutionModalElement.addEventListener("hide.bs.modal", onSolutionModalHide);
  solutionModalElement.addEventListener("hidden.bs.modal", onSolutionModalHidden);
  document.getElementById("solutionDraftChoiceModal").addEventListener("hidden.bs.modal", onSolutionDraftChoiceModalHidden);
  document.getElementById("solutionReviewChoiceModal").addEventListener("hidden.bs.modal", onSolutionReviewChoiceModalHidden);
  els.solutionSaveDraftBtn.addEventListener("click", onSaveDraftClicked);
  els.solutionDiscardDraftBtn.addEventListener("click", onDiscardDraftClicked);
  els.solutionPublishBtn.addEventListener("click", () => onPublishClicked());
  els.downloadEditsBtn.addEventListener("click", downloadEdits);
  els.bypassBtn.addEventListener("click", async () => {
    const reason = await showApplicationDialog({
      title: "Publish without review?",
      message: editorState.reviewStatus?.activePending
        ? "Your changes will go live immediately and replace the pending proposal. The proposal stays in My Submissions. The audit log records your reason."
        : "Your changes will go live immediately. The audit log records your reason.",
      field: { label: "Reason for publishing without review", required: true, multiline: true },
      confirmLabel: "Publish without review",
      tone: "warning",
      trigger: els.bypassBtn
    });
    if (reason) await onPublishClicked(reason);
  });
  els.solutionCloseBtn.addEventListener("click", () => modals.solution.hide());
  if (els.solutionDraftChoicePublishedBtn) {
    els.solutionDraftChoicePublishedBtn.addEventListener("click", () => resolveSolutionDraftChoice("published"));
  }
  if (els.solutionDraftChoiceDraftBtn) {
    els.solutionDraftChoiceDraftBtn.addEventListener("click", () => resolveSolutionDraftChoice("draft"));
  }
  if (els.solutionDraftChoiceCancelBtn) {
    els.solutionDraftChoiceCancelBtn.addEventListener("click", () => resolveSolutionDraftChoice("cancel"));
  }
  els.unsavedSaveBtn.addEventListener("click", async () => {
    if (editorState.writePending) return;
    const controls = [els.unsavedSaveBtn, els.unsavedDiscardBtn, els.unsavedCancelBtn];
    for (const control of controls) control.disabled = true;
    const ok = await saveDraft().finally(() => {
      for (const control of controls) control.disabled = false;
    });
    if (!ok) {
      els.unsavedSaveMessage.textContent = els.solutionMessage.textContent || "Could not save the draft.";
      els.unsavedSaveBtn.focus();
      return;
    }
    editorState.solutionCloseAllowed = true;
    els.unsavedDialog.close();
    modals.solution.hide();
  });
  els.unsavedDiscardBtn.addEventListener("click", () => {
    finishRecovery(true);
    editorState.solutionDirty = false;
    editorState.solutionCloseAllowed = true;
    els.unsavedDialog.close();
    modals.solution.hide();
  });
  els.unsavedCancelBtn.addEventListener("click", () => {
    els.unsavedDialog.close();
  });
  if (els.solutionReviewChoicePublishedBtn) {
    els.solutionReviewChoicePublishedBtn.addEventListener("click", () => resolveSolutionReviewChoice("published"));
  }
  if (els.solutionReviewChoiceRejectedBtn) {
    els.solutionReviewChoiceRejectedBtn.addEventListener("click", () => resolveSolutionReviewChoice("rejected"));
  }
  if (els.solutionReviewChoiceCancelBtn) {
    els.solutionReviewChoiceCancelBtn.addEventListener("click", () => resolveSolutionReviewChoice("cancel"));
  }
}

export {
  bindEditor,
  closeEditorFromTree,
  getOpenEditorPath,
  openSolutionEditor,
  refreshCurrentSolutionReviewStatus,
  renderAppliedFlagsPanel,
  renderSolutionDraftPanel
};
