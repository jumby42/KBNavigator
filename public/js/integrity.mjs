import { apiRequest, sessionStreamUrl } from "./session.mjs";
import {
  adminRoots,
  flattenNodes,
  renderAdminSelection,
  renderAdminTree,
  setAdminSelectionAndRender,
  getKnowledgebaseRoot,
  isTreeOpen
} from "./tree.mjs";
import { escapeHtml, formatDateTime, modals, showToast } from "./ui.mjs";

const els = {
  adminIntegrityScanBtn: document.getElementById("adminIntegrityScanBtn"),
  adminIntegrityMessage: document.getElementById("adminIntegrityMessage"),
  adminIntegritySummary: document.getElementById("adminIntegritySummary"),
  adminIntegrityRows: document.getElementById("adminIntegrityRows"),
  adminIntegrityRescanBtn: document.getElementById("adminIntegrityRescanBtn"),
  adminIntegrityExportBtn: document.getElementById("adminIntegrityExportBtn"),
  adminIntegrityClearHistoryBtn: document.getElementById("adminIntegrityClearHistoryBtn"),
  adminPanelBody: document.getElementById("adminPanelBody")
};

const INTEGRITY_DEFAULT_QUESTION_TEXT = "new question";

const INTEGRITY_DEFAULT_SOLUTION_HTML_VARIANTS = new Set(["<p></p>", "<p><br></p>"]);

const INTEGRITY_HISTORY_MAX_ROWS = 5000;

const integrityState = {
  running: false,
  stale: false,
  generatedAt: "",
  summary: null,
  brokenImages: [],
  unreachableNodes: [],
  defaultQuestionNodes: [],
  noAnswerNodes: [],
  defaultSolutionNodes: [],
  mixedContentNodes: [],
  emptyQuestionNodes: [],
  emptySolutionNodes: [],
  caseCollisionNodes: [],
  issuesByPath: {},
  historyRows: [],
  historySavePending: false,
  streamSource: null,
  streamReconnectTimer: null
};

async function openAdminIntegrityModal() {
  if (modals.adminIntegrity) {
    modals.adminIntegrity.show();
  }

  renderAdminIntegrityModal();
  await runAdminIntegrityScan({ force: integrityState.stale, announce: false });
}

function closeAdminIntegrityStream() {
  if (integrityState.streamReconnectTimer) {
    window.clearTimeout(integrityState.streamReconnectTimer);
    integrityState.streamReconnectTimer = null;
  }

  if (integrityState.streamSource) {
    try {
      integrityState.streamSource.close();
    } catch (_error) {
      // no-op
    }
    integrityState.streamSource = null;
  }
}

function scheduleAdminIntegrityStreamReconnect() {
  if (!isTreeOpen() || integrityState.streamReconnectTimer) {
    return;
  }

  integrityState.streamReconnectTimer = window.setTimeout(() => {
    integrityState.streamReconnectTimer = null;
    if (isTreeOpen()) {
      openAdminIntegrityStream();
    }
  }, 3000);
}

function parseAdminIntegrityStreamPayload(event) {
  if (!event || typeof event.data !== "string") {
    return null;
  }

  try {
    return JSON.parse(event.data);
  } catch (_error) {
    return null;
  }
}

function calculateAdminIntegrityIssueCount(summaryInput, issuesByPathInput) {
  const summary = summaryInput && typeof summaryInput === "object" ? summaryInput : {};
  const emptySolutionIssueCount = countEmptySolutionIssueNodes(summary, issuesByPathInput);

  return Number(summary.brokenImageRefs || 0)
    + Number(summary.unreachableNodes || 0)
    + Number(summary.defaultQuestionTextNodes || 0)
    + Number(summary.questionNodesWithoutAnswers || 0)
    + Number(summary.mixedContentNodes || 0)
    + Number(summary.emptyQuestionNodes || 0)
    + Number(emptySolutionIssueCount || 0)
    + Number(summary.caseCollisionNodes || 0);
}

async function applyAdminIntegrityResult(resultInput, options = {}) {
  const result = resultInput && typeof resultInput === "object" ? resultInput : null;
  if (!result || !result.ok) {
    return false;
  }

  integrityState.historySavePending = result.historySavePending === true;
  integrityState.generatedAt = String(result.generatedAt || new Date().toISOString());
  integrityState.summary = result.summary && typeof result.summary === "object" ? { ...result.summary } : null;
  integrityState.brokenImages = Array.isArray(result.brokenImages) ? result.brokenImages : [];
  integrityState.unreachableNodes = Array.isArray(result.unreachableNodes) ? result.unreachableNodes : [];
  integrityState.defaultQuestionNodes = Array.isArray(result.defaultQuestionNodes) ? result.defaultQuestionNodes : [];
  integrityState.noAnswerNodes = Array.isArray(result.noAnswerNodes) ? result.noAnswerNodes : [];
  integrityState.defaultSolutionNodes = Array.isArray(result.defaultSolutionNodes) ? result.defaultSolutionNodes : [];
  integrityState.mixedContentNodes = Array.isArray(result.mixedContentNodes) ? result.mixedContentNodes : [];
  integrityState.emptyQuestionNodes = Array.isArray(result.emptyQuestionNodes) ? result.emptyQuestionNodes : [];
  integrityState.emptySolutionNodes = Array.isArray(result.emptySolutionNodes) ? result.emptySolutionNodes : [];
  integrityState.caseCollisionNodes = Array.isArray(result.caseCollisionNodes) ? result.caseCollisionNodes : [];
  integrityState.issuesByPath = result.issuesByPath && typeof result.issuesByPath === "object" ? result.issuesByPath : {};
  integrityState.stale = false;

  if (Array.isArray(result.historyRows)) {
    integrityState.historyRows = normalizeAdminIntegrityHistoryRows(
      result.historyRows.map((entry) => ({
        path: String(entry && entry.path ? entry.path : ""),
        issue: String(entry && entry.issue ? entry.issue : ""),
        detail: String(entry && entry.detail ? entry.detail : ""),
        missingImagePath: String(entry && entry.missingImagePath ? entry.missingImagePath : ""),
        foundAt: String(entry && entry.foundAt ? entry.foundAt : integrityState.generatedAt)
      }))
    );
  } else {
    integrityState.historyRows = reconcileAdminIntegrityHistoryRows(
      integrityState.historyRows,
      buildAdminIntegrityRowsFromResult(result, integrityState.generatedAt),
      integrityState.generatedAt
    );
  }

  if (options.render !== false) {
    applyAdminIntegrityIssuesToTree();
    renderAdminTree();
    await renderAdminSelection();
    renderAdminIntegrityModal();
  }

  return true;
}

function openAdminIntegrityStream() {
  if (!isTreeOpen()) {
    return;
  }

  closeAdminIntegrityStream();

  const source = new EventSource(sessionStreamUrl('/api/admin/integrity/stream'));
  integrityState.streamSource = source;

  source.addEventListener('snapshot', (event) => {
    if (integrityState.streamSource !== source) return;
    const payload = parseAdminIntegrityStreamPayload(event);
    if (!payload || !payload.result) {
      return;
    }

    applyAdminIntegrityResult(payload.result).then((applied) => {
      if (!applied) {
        return;
      }

      const issueCount = calculateAdminIntegrityIssueCount(
        integrityState.summary,
        integrityState.issuesByPath
      );
      if (issueCount === 0) {
        setAdminIntegrityMessage('Live integrity monitoring active. No issues found.', 'success');
      } else {
        setAdminIntegrityMessage('Live integrity monitoring active. ' + String(issueCount) + ' issue' + (issueCount === 1 ? '' : 's') + ' currently detected.', 'warning');
      }
    }).catch(() => {});
  });

  source.addEventListener('update', (event) => {
    if (integrityState.streamSource !== source) return;
    const payload = parseAdminIntegrityStreamPayload(event);
    if (!payload || !payload.result) {
      return;
    }

    applyAdminIntegrityResult(payload.result).catch(() => {});
  });

  source.addEventListener('error', () => {
    if (!isTreeOpen()) {
      return;
    }

    const stillCurrent = integrityState.streamSource === source;
    if (!stillCurrent) {
      return;
    }

    closeAdminIntegrityStream();
    setAdminIntegrityMessage('Live integrity update stream disconnected. Reconnecting...', 'warning');
    scheduleAdminIntegrityStreamReconnect();
  });
}

function resolveAdminIntegrityEditableNodeSelection(pathInput) {
  const pathValue = String(pathInput || '').trim();
  if (!pathValue || !getKnowledgebaseRoot()) {
    return null;
  }

  const nodes = flattenNodes(adminRoots().knowledgebaseRoot, 'kb');
  const match = nodes.find((entry) => entry && entry.path === pathValue && ['node', 'terminal'].includes(entry.type));
  return match ? { ...match, scope: 'kb' } : null;
}

async function onAdminIntegrityRowsClick(event) {
  const trigger = event && event.target ? event.target.closest('[data-integrity-action]') : null;
  if (!trigger) {
    return;
  }

  const action = String(trigger.getAttribute('data-integrity-action') || '').trim();
  if (action !== 'edit') {
    return;
  }

  const pathValue = String(trigger.getAttribute('data-path') || '').trim();
  if (!pathValue) {
    return;
  }

  const nodeSelection = resolveAdminIntegrityEditableNodeSelection(pathValue);
  if (!nodeSelection) {
    showToast('That integrity item can no longer be edited.', 'warning');
    return;
  }

  await setAdminSelectionAndRender(nodeSelection, { autoSwitchCompactPane: true });
  if (modals.adminIntegrity) {
    modals.adminIntegrity.hide();
  }
}

function setAdminIntegrityMessage(message, tone = "secondary") {
  if (!els.adminIntegrityMessage) {
    return;
  }

  const text = String(message || "").trim();
  if (!text) {
    els.adminIntegrityMessage.className = "small text-secondary";
    els.adminIntegrityMessage.textContent = "";
    return;
  }

  const level = ["danger", "warning", "success", "secondary", "info"].includes(tone) ? tone : "secondary";
  const classTone = level === "warning" ? "body-emphasis" : level;
  els.adminIntegrityMessage.className = `small text-${classTone}`;
  els.adminIntegrityMessage.textContent = text;
}

function markAdminIntegrityStale() {
  if (!integrityState) {
    return;
  }

  integrityState.stale = true;
}

function isDefaultQuestionTextForIntegrity(value) {
  return String(value || "").trim().toLowerCase() === INTEGRITY_DEFAULT_QUESTION_TEXT;
}

function hasAnyIntegrityIssue(issue) {
  if (!issue || typeof issue !== "object") {
    return false;
  }

  return Number(issue.brokenImageCount || 0) > 0
    || (Array.isArray(issue.unreachableReasons) && issue.unreachableReasons.length > 0)
    || Boolean(issue.defaultQuestion)
    || Boolean(issue.noAnswers)
    || Boolean(issue.defaultSolution)
    || Boolean(issue.mixedContent)
    || Boolean(issue.emptyQuestion)
    || Boolean(issue.emptySolution)
    || (Array.isArray(issue.caseCollisionSiblings) && issue.caseCollisionSiblings.length > 0);
}

function syncIntegritySummaryFromActiveIssues() {
  const summary = integrityState.summary;
  if (!summary || typeof summary !== "object") {
    return;
  }

  summary.defaultQuestionTextNodes = Array.isArray(integrityState.defaultQuestionNodes)
    ? integrityState.defaultQuestionNodes.length
    : 0;
  summary.questionNodesWithoutAnswers = Array.isArray(integrityState.noAnswerNodes)
    ? integrityState.noAnswerNodes.length
    : 0;
  summary.defaultSolutionContentNodes = Array.isArray(integrityState.defaultSolutionNodes)
    ? integrityState.defaultSolutionNodes.length
    : 0;
  summary.mixedContentNodes = Array.isArray(integrityState.mixedContentNodes)
    ? integrityState.mixedContentNodes.length
    : 0;
  summary.emptyQuestionNodes = Array.isArray(integrityState.emptyQuestionNodes)
    ? integrityState.emptyQuestionNodes.length
    : 0;
  summary.emptySolutionNodes = Array.isArray(integrityState.emptySolutionNodes)
    ? integrityState.emptySolutionNodes.length
    : 0;
  summary.caseCollisionNodes = Array.isArray(integrityState.caseCollisionNodes)
    ? integrityState.caseCollisionNodes.length
    : 0;
}

function clearResolvedIntegrityIndicatorsForPath(pathInput, options = {}) {
  const pathValue = String(pathInput || "").trim();
  if (!pathValue || !integrityState) {
    return;
  }

  const shouldClearDefaultQuestion = Boolean(options.clearDefaultQuestion);
  const shouldClearNoAnswers = Boolean(options.clearNoAnswers);
  const shouldClearDefaultSolution = Boolean(options.clearDefaultSolution);
  const shouldClearEmptyQuestion = Boolean(options.clearEmptyQuestion);
  const shouldClearEmptySolution = Boolean(options.clearEmptySolution);
  if (!shouldClearDefaultQuestion && !shouldClearNoAnswers && !shouldClearDefaultSolution && !shouldClearEmptyQuestion && !shouldClearEmptySolution) {
    return;
  }

  let changed = false;

  const issueMap = integrityState.issuesByPath && typeof integrityState.issuesByPath === "object"
    ? integrityState.issuesByPath
    : {};

  const issue = Object.prototype.hasOwnProperty.call(issueMap, pathValue)
    ? issueMap[pathValue]
    : null;

  if (issue && typeof issue === "object") {
    if (shouldClearDefaultQuestion && issue.defaultQuestion) {
      issue.defaultQuestion = false;
      changed = true;
    }
    if (shouldClearNoAnswers && issue.noAnswers) {
      issue.noAnswers = false;
      changed = true;
    }
    if (shouldClearDefaultSolution && issue.defaultSolution) {
      issue.defaultSolution = false;
      changed = true;
    }
    if (shouldClearEmptyQuestion && issue.emptyQuestion) {
      issue.emptyQuestion = false;
      changed = true;
    }
    if (shouldClearEmptySolution && issue.emptySolution) {
      issue.emptySolution = false;
      changed = true;
    }

    if (!hasAnyIntegrityIssue(issue)) {
      delete issueMap[pathValue];
      changed = true;
    } else {
      issueMap[pathValue] = issue;
    }
  }

  if (shouldClearDefaultQuestion && Array.isArray(integrityState.defaultQuestionNodes)) {
    const before = integrityState.defaultQuestionNodes.length;
    integrityState.defaultQuestionNodes = integrityState.defaultQuestionNodes.filter((entry) => String(entry && entry.path ? entry.path : "") !== pathValue);
    changed = changed || before !== integrityState.defaultQuestionNodes.length;
  }

  if (shouldClearNoAnswers && Array.isArray(integrityState.noAnswerNodes)) {
    const before = integrityState.noAnswerNodes.length;
    integrityState.noAnswerNodes = integrityState.noAnswerNodes.filter((entry) => String(entry && entry.path ? entry.path : "") !== pathValue);
    changed = changed || before !== integrityState.noAnswerNodes.length;
  }

  if (shouldClearDefaultSolution && Array.isArray(integrityState.defaultSolutionNodes)) {
    const before = integrityState.defaultSolutionNodes.length;
    integrityState.defaultSolutionNodes = integrityState.defaultSolutionNodes.filter((entry) => String(entry && entry.path ? entry.path : "") !== pathValue);
    changed = changed || before !== integrityState.defaultSolutionNodes.length;
  }

  if (shouldClearEmptyQuestion && Array.isArray(integrityState.emptyQuestionNodes)) {
    const before = integrityState.emptyQuestionNodes.length;
    integrityState.emptyQuestionNodes = integrityState.emptyQuestionNodes.filter((entry) => String(entry && entry.path ? entry.path : "") !== pathValue);
    changed = changed || before !== integrityState.emptyQuestionNodes.length;
  }

  if (shouldClearEmptySolution && Array.isArray(integrityState.emptySolutionNodes)) {
    const before = integrityState.emptySolutionNodes.length;
    integrityState.emptySolutionNodes = integrityState.emptySolutionNodes.filter((entry) => String(entry && entry.path ? entry.path : "") !== pathValue);
    changed = changed || before !== integrityState.emptySolutionNodes.length;
  }

  if (!changed) {
    return;
  }

  integrityState.issuesByPath = issueMap;
  syncIntegritySummaryFromActiveIssues();
}

function applyAdminIntegrityIssuesToTree() {
  if (!getKnowledgebaseRoot()) {
    return;
  }

  const issuesByPath = integrityState && integrityState.issuesByPath
    ? integrityState.issuesByPath
    : {};

  const walk = (nodes) => {
    if (!Array.isArray(nodes)) {
      return;
    }

    nodes.forEach((node) => {
      if (!node || typeof node !== "object") {
        return;
      }

      const issue = node.path && Object.prototype.hasOwnProperty.call(issuesByPath, node.path)
        ? issuesByPath[node.path]
        : null;
      node.integrity = issue ? { ...issue } : null;

      if (Array.isArray(node.children)) {
        walk(node.children);
      }
    });
  };

  walk(getKnowledgebaseRoot().children);
}

function findAdminIntegrityIssue(pathInput) {
  const pathValue = String(pathInput || "").trim();
  if (!pathValue || !integrityState.issuesByPath) {
    return null;
  }

  return integrityState.issuesByPath[pathValue] || null;
}

function appendAdminIntegrityNotices(kbPath) {
  const issue = findAdminIntegrityIssue(kbPath);
  if (!issue) {
    return;
  }

  if (issue.defaultQuestion) {
    const defaultQuestion = document.createElement("div");
    defaultQuestion.className = "small text-danger";
    defaultQuestion.innerHTML = '<i class="bi bi-question-diamond me-1" aria-hidden="true"></i>Default question text is still unchanged.';
    els.adminPanelBody.append(defaultQuestion);
  }

  if (issue.noAnswers) {
    const noAnswers = document.createElement("div");
    noAnswers.className = "small text-danger";
    noAnswers.innerHTML = '<i class="bi bi-input-cursor-text me-1" aria-hidden="true"></i>No answers configured yet.';
    els.adminPanelBody.append(noAnswers);
  }

  if (issue.defaultSolution || issue.emptySolution) {
    const emptySolution = document.createElement("div");
    emptySolution.className = "small text-danger";
    emptySolution.innerHTML = '<i class="bi bi-body-text me-1" aria-hidden="true"></i>Solution is empty.';
    els.adminPanelBody.append(emptySolution);
  }

  if (issue.unreachableReasons && issue.unreachableReasons.length) {
    const unreachable = document.createElement("div");
    unreachable.className = "small text-danger";
    unreachable.innerHTML = '<i class="bi bi-sign-stop me-1" aria-hidden="true"></i>' + escapeHtml(issue.unreachableReasons.join(" "));
    els.adminPanelBody.append(unreachable);
  }

  if (Number(issue.brokenImageCount || 0) > 0) {
    const broken = document.createElement("div");
    broken.className = "small text-danger";
    const brokenLabel = String(issue.brokenImageCount) + " broken image reference" + (issue.brokenImageCount === 1 ? "" : "s") + ".";
    broken.innerHTML = '<i class="bi bi-image-fill me-1" aria-hidden="true"></i>' + escapeHtml(brokenLabel);
    els.adminPanelBody.append(broken);
  }

  if (issue.mixedContent) {
    const mixed = document.createElement("div");
    mixed.className = "small text-danger";
    mixed.innerHTML = '<i class="bi bi-exclamation-octagon me-1" aria-hidden="true"></i>Node contains both question.txt and solution.md.';
    els.adminPanelBody.append(mixed);
  }

  if (issue.emptyQuestion) {
    const emptyQuestion = document.createElement("div");
    emptyQuestion.className = "small text-danger";
    emptyQuestion.innerHTML = '<i class="bi bi-file-earmark-x me-1" aria-hidden="true"></i>Question file is empty or whitespace only.';
    els.adminPanelBody.append(emptyQuestion);
  }

  if (Array.isArray(issue.caseCollisionSiblings) && issue.caseCollisionSiblings.length) {
    const collision = document.createElement("div");
    collision.className = "small text-danger";
    const label = 'Case-collision siblings: ' + issue.caseCollisionSiblings.join(', ');
    collision.innerHTML = '<i class="bi bi-files me-1" aria-hidden="true"></i>' + escapeHtml(label);
    els.adminPanelBody.append(collision);
  }
}

function appendTreeIntegrityIndicators(container, integrityIssue) {
  if (!integrityIssue || typeof integrityIssue !== "object") {
    return;
  }

  const wrap = document.createElement("span");
  wrap.className = "kbn-tree-integrity-icons";

  const brokenCount = Number(integrityIssue.brokenImageCount || 0);
  if (brokenCount > 0) {
    const broken = document.createElement("span");
    broken.className = "kbn-tree-integrity-indicator text-danger";
    broken.innerHTML = '<i class="bi bi-image-fill" aria-hidden="true"></i>' + (brokenCount > 1 ? '<span class="kbn-tree-integrity-count">' + String(brokenCount) + '</span>' : '');
    broken.setAttribute("title", String(brokenCount) + " broken image reference" + (brokenCount === 1 ? "" : "s"));
    wrap.append(broken);
  }

  const unreachableReasons = Array.isArray(integrityIssue.unreachableReasons)
    ? integrityIssue.unreachableReasons.filter(Boolean)
    : [];
  if (unreachableReasons.length) {
    const unreachable = document.createElement("span");
    unreachable.className = "kbn-tree-integrity-indicator text-danger";
    unreachable.innerHTML = '<i class="bi bi-sign-stop" aria-hidden="true"></i>';
    unreachable.setAttribute("title", unreachableReasons.join(" "));
    wrap.append(unreachable);
  }

  const structuralWarnings = [];
  if (integrityIssue.mixedContent) {
    structuralWarnings.push("Contains both question.txt and solution.md");
  }
  if (integrityIssue.emptyQuestion) {
    structuralWarnings.push("Question file is empty");
  }
  if (Array.isArray(integrityIssue.caseCollisionSiblings) && integrityIssue.caseCollisionSiblings.length) {
    structuralWarnings.push("Case-collision siblings: " + integrityIssue.caseCollisionSiblings.join(", "));
  }
  if (structuralWarnings.length) {
    const structural = document.createElement("span");
    structural.className = "kbn-tree-integrity-indicator text-danger";
    structural.innerHTML = '<i class="bi bi-exclamation-diamond" aria-hidden="true"></i>';
    structural.setAttribute("title", structuralWarnings.join(" | "));
    wrap.append(structural);
  }

  if (!wrap.childNodes.length) {
    return;
  }

  container.append(wrap);
}

function normalizeIntegrityHistoryFoundAt(valueInput, fallbackInput = "") {
  const fallback = String(fallbackInput || new Date().toISOString());
  const value = String(valueInput || "").trim();
  if (!value) {
    return fallback;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return fallback;
  }
  return new Date(parsed).toISOString();
}

function normalizeIntegrityHistoryPath(valueInput) {
  const raw = String(valueInput || "").trim().replace(/\\/g, "/");
  if (!raw) {
    return "";
  }

  const parts = raw
    .split("/")
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);

  if (!parts.length) {
    return "";
  }

  if (parts.some((entry) => entry === "." || entry === "..")) {
    return "";
  }

  return parts.join("/");
}

function normalizeAdminIntegrityHistoryRows(rowsInput) {
  const rows = Array.isArray(rowsInput) ? rowsInput : [];
  const byPath = new Map();

  rows.forEach((entry) => {
    const pathValue = normalizeIntegrityHistoryPath(entry && entry.path ? entry.path : "");
    if (!pathValue) {
      return;
    }

    const normalized = {
      path: pathValue,
      issue: String(entry && entry.issue ? entry.issue : ""),
      detail: String(entry && entry.detail ? entry.detail : ""),
      missingImagePath: String(entry && entry.missingImagePath ? entry.missingImagePath : ""),
      foundAt: normalizeIntegrityHistoryFoundAt(entry && entry.foundAt ? entry.foundAt : "")
    };

    const existing = byPath.get(pathValue);
    if (!existing) {
      byPath.set(pathValue, normalized);
      return;
    }

    const existingTs = Date.parse(existing.foundAt);
    const normalizedTs = Date.parse(normalized.foundAt);
    if (!Number.isNaN(normalizedTs) && (Number.isNaN(existingTs) || normalizedTs >= existingTs)) {
      byPath.set(pathValue, normalized);
    }
  });

  return Array.from(byPath.values())
    .sort((a, b) => String(a.path || "").localeCompare(String(b.path || ""), undefined, { sensitivity: "base" }))
    .slice(0, INTEGRITY_HISTORY_MAX_ROWS);
}

function integrityHistoryRowSignature(entryInput) {
  const entry = entryInput && typeof entryInput === "object" ? entryInput : {};
  return JSON.stringify({
    issue: String(entry.issue || ""),
    detail: String(entry.detail || ""),
    missingImagePath: String(entry.missingImagePath || "")
  });
}

function buildAdminIntegrityRowsFromResult(result, foundAt) {
  const issueMap = result && result.issuesByPath && typeof result.issuesByPath === "object"
    ? result.issuesByPath
    : {};
  const found = normalizeIntegrityHistoryFoundAt(foundAt || "");
  const rows = [];

  Object.keys(issueMap)
    .sort((a, b) => String(a || "").localeCompare(String(b || ""), undefined, { sensitivity: "base" }))
    .forEach((pathValue) => {
      const issue = issueMap[pathValue] && typeof issueMap[pathValue] === "object" ? issueMap[pathValue] : {};
      const labels = [];
      const details = [];
      const missingImagePaths = [];

      const brokenImageCount = Number(issue.brokenImageCount || 0);
      if (brokenImageCount > 0) {
        labels.push("Broken image");
        const sources = Array.isArray(issue.brokenImageSources) ? issue.brokenImageSources : [];
        sources.forEach((source) => {
          const value = String(source || "").trim();
          if (value && !missingImagePaths.includes(value)) {
            missingImagePaths.push(value);
          }
        });
        details.push(`Broken image references: ${brokenImageCount}.`);
      }

      const unreachableReasons = Array.isArray(issue.unreachableReasons)
        ? issue.unreachableReasons.map((entry) => String(entry || "").trim()).filter(Boolean)
        : [];
      if (unreachableReasons.length) {
        labels.push("Unreachable node");
        details.push(`Unreachable reason${unreachableReasons.length === 1 ? "" : "s"}: ${unreachableReasons.join("; ")}`);
      }

      if (issue.defaultQuestion) {
        labels.push("Default question");
        details.push("Question text is unchanged from the default value.");
      }

      if (issue.noAnswers) {
        labels.push("No answers");
        details.push("Question node has no answer folders configured.");
      }

      if (issue.defaultSolution || issue.emptySolution) {
        labels.push("Solution is empty");
        details.push("Solution content is empty or unchanged from the default value.");
      }

      if (issue.mixedContent) {
        labels.push("Mixed node content");
        details.push("Folder has both question.txt and solution.md.");
      }

      if (issue.emptyQuestion) {
        labels.push("Empty question");
        details.push("Question file is empty or whitespace only.");
      }

      const caseCollisionSiblings = Array.isArray(issue.caseCollisionSiblings)
        ? issue.caseCollisionSiblings.map((entry) => String(entry || "").trim()).filter(Boolean)
        : [];
      if (caseCollisionSiblings.length) {
        labels.push("Case collision");
        details.push(`Sibling folder names differ only by case: ${caseCollisionSiblings.join(", ")}.`);
      }

      if (!labels.length) {
        return;
      }

      const issueTitle = labels.length === 1
        ? labels[0]
        : labels.join(", ");

      rows.push({
        path: pathValue,
        issue: issueTitle,
        detail: details.join(" | "),
        missingImagePath: missingImagePaths.join(" | "),
        foundAt: found
      });
    });

  return normalizeAdminIntegrityHistoryRows(rows);
}

function reconcileAdminIntegrityHistoryRows(existingRowsInput, currentRowsInput, foundAt) {
  const existingRows = normalizeAdminIntegrityHistoryRows(existingRowsInput);
  const currentRows = normalizeAdminIntegrityHistoryRows(currentRowsInput);
  const existingByPath = new Map(existingRows.map((entry) => [entry.path, entry]));
  const found = normalizeIntegrityHistoryFoundAt(foundAt || "");

  const merged = currentRows.map((entry) => {
    const previous = existingByPath.get(entry.path);
    const previousSignature = previous ? integrityHistoryRowSignature(previous) : "";
    const nextSignature = integrityHistoryRowSignature(entry);
    return {
      ...entry,
      foundAt: previous && previousSignature === nextSignature
        ? previous.foundAt
        : found
    };
  });

  return normalizeAdminIntegrityHistoryRows(merged);
}

function getAdminIntegrityHistoryRows() {
  const rows = Array.isArray(integrityState.historyRows)
    ? integrityState.historyRows.slice()
    : [];

  rows.sort((a, b) => {
    const byFoundAt = String(b.foundAt || "").localeCompare(String(a.foundAt || ""));
    if (byFoundAt !== 0) {
      return byFoundAt;
    }
    const byPath = String(a.path || "").localeCompare(String(b.path || ""), undefined, { sensitivity: "base" });
    if (byPath !== 0) {
      return byPath;
    }
    return String(a.issue || "").localeCompare(String(b.issue || ""), undefined, { sensitivity: "base" });
  });

  return rows;
}

function clearAllAdminIntegrityIndicators() {
  integrityState.issuesByPath = {};
  integrityState.stale = true;
  applyAdminIntegrityIssuesToTree();
  renderAdminTree();
  renderAdminSelection().catch(() => {});
  renderAdminIntegrityModal();
  setAdminIntegrityMessage("Integrity indicators cleared from tree view.", "info");
  showToast("Integrity indicators cleared.", "success");
}

async function exportAdminIntegrityCsv() {
  const response = await fetch("/api/admin/integrity/export.csv", { credentials: "same-origin" });
  if (!response.ok) throw new Error("Unable to export the integrity summary.");

  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = "integrity-summary.csv";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast("Integrity summary exported.", "success");
}

async function clearAdminIntegrityHistory() {
  if (integrityState.running) {
    return;
  }

  const result = await apiRequest('/api/admin/integrity/history', {
    method: 'DELETE'
  });

  if (!result.ok) {
    const message = result.message || 'Unable to clear integrity history.';
    setAdminIntegrityMessage(message, 'danger');
    showToast(message, 'danger');
    return;
  }

  integrityState.generatedAt = '';
  integrityState.summary = null;
  integrityState.historyRows = [];
  integrityState.brokenImages = [];
  integrityState.unreachableNodes = [];
  integrityState.defaultQuestionNodes = [];
  integrityState.noAnswerNodes = [];
  integrityState.defaultSolutionNodes = [];
  integrityState.mixedContentNodes = [];
  integrityState.emptyQuestionNodes = [];
  integrityState.emptySolutionNodes = [];
  integrityState.caseCollisionNodes = [];
  integrityState.issuesByPath = {};
  integrityState.stale = false;

  applyAdminIntegrityIssuesToTree();
  renderAdminTree();
  await renderAdminSelection();
  renderAdminIntegrityModal();

  setAdminIntegrityMessage('Integrity scan history cleared.', 'info');
  showToast('Integrity scan history cleared.', 'success');
}

function countEmptySolutionIssueNodes(summaryInput, issuesByPathInput) {
  const summary = summaryInput && typeof summaryInput === "object" ? summaryInput : {};
  const issueMap = issuesByPathInput && typeof issuesByPathInput === "object" ? issuesByPathInput : null;

  if (issueMap) {
    const issues = Object.values(issueMap);
    if (issues.length) {
      return issues.reduce((count, issue) => {
        if (!issue || typeof issue !== "object") {
          return count;
        }
        return issue.defaultSolution || issue.emptySolution ? count + 1 : count;
      }, 0);
    }
  }

  const defaultCount = Number(summary.defaultSolutionContentNodes || 0);
  const emptyCount = Number(summary.emptySolutionNodes || 0);
  return Math.max(defaultCount, emptyCount);
}

async function runAdminIntegrityScan(options = {}) {
  if (integrityState.running) {
    return;
  }

  const suppressBusyMessage = Boolean(options && options.suppressBusyMessage);
  integrityState.running = true;
  if (els.adminIntegrityRescanBtn) {
    els.adminIntegrityRescanBtn.disabled = true;
  }
  if (els.adminIntegrityScanBtn) {
    els.adminIntegrityScanBtn.disabled = true;
  }
  if (els.adminIntegrityClearHistoryBtn) {
    els.adminIntegrityClearHistoryBtn.disabled = true;
  }

  if (!suppressBusyMessage) {
    setAdminIntegrityMessage("Refreshing integrity status...", "secondary");
  }

  const force = options && options.force ? "true" : "false";
  const result = await apiRequest('/api/admin/integrity/scan?force=' + force);

  integrityState.running = false;
  if (els.adminIntegrityRescanBtn) {
    els.adminIntegrityRescanBtn.disabled = false;
  }
  if (els.adminIntegrityScanBtn) {
    els.adminIntegrityScanBtn.disabled = false;
  }
  if (els.adminIntegrityClearHistoryBtn) {
    els.adminIntegrityClearHistoryBtn.disabled = false;
  }

  if (!result.ok) {
    setAdminIntegrityMessage(result.message || "Integrity refresh failed.", "danger");
    renderAdminIntegrityModal();
    return;
  }

  const applied = await applyAdminIntegrityResult(result, { render: true });
  if (!applied) {
    setAdminIntegrityMessage("Integrity refresh failed.", "danger");
    return;
  }

  const issueCount = calculateAdminIntegrityIssueCount(
    integrityState.summary,
    integrityState.issuesByPath
  );
  if (issueCount === 0) {
    setAdminIntegrityMessage("Integrity refresh complete. No issues found.", "success");
  } else {
    setAdminIntegrityMessage(
      "Integrity refresh complete. " + String(issueCount) + " issue" + (issueCount === 1 ? "" : "s") + " found.",
      "warning"
    );
  }

  if (options && options.announce) {
    showToast("Integrity refresh complete.", "success");
  }
}

function renderAdminIntegrityModal() {
  if (!els.adminIntegritySummary || !els.adminIntegrityRows) {
    return;
  }

  const summary = integrityState.summary || null;
  const historyWarning = integrityState.historySavePending ? " History could not be saved. Another scan will retry." : "";
  if (!summary) {
    els.adminIntegritySummary.textContent = "No scan results yet.";
  } else {
    const generated = integrityState.generatedAt ? formatDateTime(integrityState.generatedAt) : "-";
    const staleText = integrityState.stale ? " (stale after recent edits)" : "";
    const scanNote = staleText + historyWarning;

    const primaryMetrics = [
      { label: "Scanned", value: Number(summary.scannedNodes || 0), tone: "secondary" },
      { label: "Broken Images", value: Number(summary.brokenImageRefs || 0), tone: Number(summary.brokenImageRefs || 0) > 0 ? "danger" : "success" },
      { label: "Unreachable", value: Number(summary.unreachableNodes || 0), tone: Number(summary.unreachableNodes || 0) > 0 ? "warning" : "success" }
    ];

    const emptySolutionIssueCount = countEmptySolutionIssueNodes(summary, integrityState.issuesByPath);

    const detailMetrics = [
      { label: "Default Questions", value: Number(summary.defaultQuestionTextNodes || 0) },
      { label: "No-Answer Nodes", value: Number(summary.questionNodesWithoutAnswers || 0) },
      { label: "Mixed Content", value: Number(summary.mixedContentNodes || 0) },
      { label: "Empty Questions", value: Number(summary.emptyQuestionNodes || 0) },
      { label: "Empty Solutions", value: Number(emptySolutionIssueCount || 0) },
      { label: "Case Collisions", value: Number(summary.caseCollisionNodes || 0) }
    ];

    const renderBadge = (metric) => {
      const tone = metric.tone ? String(metric.tone) : (Number(metric.value || 0) > 0 ? "warning" : "secondary");
      const classes = tone === "danger"
        ? "text-bg-danger"
        : tone === "success"
          ? "text-bg-success"
          : tone === "warning"
            ? "text-bg-warning"
            : "text-bg-secondary";
      return '<span class="badge ' + classes + ' me-1 mb-1">' + escapeHtml(metric.label + ': ' + String(metric.value)) + '</span>';
    };

    els.adminIntegritySummary.innerHTML = '<div class="d-flex flex-wrap justify-content-between align-items-center gap-2">'
      + '<div class="small fw-semibold">Latest Scan Summary</div>'
      + '<div class="small text-secondary">Generated: ' + escapeHtml(generated + scanNote) + '</div>'
      + '</div>'
      + '<div class="mt-2">' + primaryMetrics.map(renderBadge).join('') + '</div>'
      + '<div class="mt-1">' + detailMetrics.map(renderBadge).join('') + '</div>';
  }

  const rows = getAdminIntegrityHistoryRows();

  els.adminIntegrityRows.innerHTML = "";
  if (!rows.length) {
    const empty = document.createElement("tr");
    empty.innerHTML = '<td colspan="4" class="text-secondary small">No integrity issues detected in scan history.</td>';
    els.adminIntegrityRows.append(empty);
    return;
  }

  rows.forEach((entry) => {
    const row = document.createElement("tr");
    const issueTitleParts = [];
    if (entry.detail) {
      issueTitleParts.push(entry.detail);
    }
    if (entry.missingImagePath) {
      issueTitleParts.push("Missing image: " + entry.missingImagePath);
    }
    const issueTitle = issueTitleParts.join(" | ");
    const foundAtText = entry.foundAt ? formatDateTime(entry.foundAt) : "-";
    const issueTitleAttr = issueTitle ? ' title="' + escapeHtml(issueTitle) + '"' : "";
    const pathValue = String(entry.path || "").trim();
    const editableSelection = resolveAdminIntegrityEditableNodeSelection(pathValue);
    const isEditable = Boolean(editableSelection);
    const editDisabled = isEditable ? "" : " disabled";
    const editTitle = isEditable
      ? ' title="Open this item in the editor"'
      : ' title="Item is not currently available for editing"';
    row.innerHTML = '<td class="small text-break">' + escapeHtml(pathValue || '-') + '</td>'
      + '<td class="small text-nowrap"' + issueTitleAttr + '>' + escapeHtml(entry.issue || '-') + '</td>'
      + '<td class="small text-nowrap">' + escapeHtml(foundAtText) + '</td>'
      + '<td class="small text-nowrap">'
      + '<button type="button" class="btn btn-outline-primary btn-sm" data-integrity-action="edit" data-path="' + escapeHtml(pathValue) + '"' + editTitle + editDisabled + '>Edit</button>'
      + '</td>';
    els.adminIntegrityRows.append(row);
  });
}

function bindIntegrity() {
  modals.adminIntegrity = new bootstrap.Modal(document.getElementById("adminIntegrityModal"));
  if (els.adminIntegrityScanBtn) {
    els.adminIntegrityScanBtn.addEventListener("click", () => {
      openAdminIntegrityModal().catch(() => {});
    });
  }
  if (els.adminIntegrityRescanBtn) {
    els.adminIntegrityRescanBtn.addEventListener("click", () => {
      runAdminIntegrityScan({ force: true, announce: false }).catch(() => {});
    });
  }
  if (els.adminIntegrityExportBtn) {
    els.adminIntegrityExportBtn.addEventListener("click", () => {
      exportAdminIntegrityCsv().catch(() => showToast("Unable to export the integrity summary.", "danger"));
    });
  }
  if (els.adminIntegrityClearHistoryBtn) {
    els.adminIntegrityClearHistoryBtn.addEventListener("click", () => {
      clearAdminIntegrityHistory().catch(() => {});
    });
  }
  if (els.adminIntegrityRows) {
    els.adminIntegrityRows.addEventListener("click", (event) => {
      onAdminIntegrityRowsClick(event).catch(() => {});
    });
  }
}

export {
  appendAdminIntegrityNotices,
  appendTreeIntegrityIndicators,
  applyAdminIntegrityIssuesToTree,
  bindIntegrity,
  clearAllAdminIntegrityIndicators,
  clearResolvedIntegrityIndicatorsForPath,
  closeAdminIntegrityStream,
  isDefaultQuestionTextForIntegrity,
  markAdminIntegrityStale,
  openAdminIntegrityStream,
  renderAdminIntegrityModal,
  runAdminIntegrityScan
};
