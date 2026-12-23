import { showApplicationDialog } from "./application-dialog.mjs";
import { renderSolutionTrash, reviewDeletion } from "./solution-trash.mjs";
import {
  closeEditorFromTree,
  openSolutionEditor,
  renderAppliedFlagsPanel,
  renderSolutionDraftPanel
} from "./editor.mjs";
import {
  appendAdminIntegrityNotices,
  appendTreeIntegrityIndicators,
  applyAdminIntegrityIssuesToTree,
  clearAllAdminIntegrityIndicators,
  clearResolvedIntegrityIndicatorsForPath,
  closeAdminIntegrityStream,
  isDefaultQuestionTextForIntegrity,
  markAdminIntegrityStale,
  openAdminIntegrityStream,
  renderAdminIntegrityModal,
  runAdminIntegrityScan
} from "./integrity.mjs";
import { appendFlagScreenReaderText, currentReaderPath, loadTopics, openCurrentLocation } from "./reader.mjs";
import { renderVersionHistoryPanel } from "./reviews.mjs";
import { apiRequest, authState, currentUserHasPermission } from "./session.mjs";
import {
  DEFAULT_SHOW_QUESTION_TEXT_IN_TREE,
  displayPreferences,
  flagColorMeta,
  normalizeTreeUnderline,
  optionSelectorFlags
} from "./settings.mjs";
import {
  activateOverlayFocusTrap,
  appendKeyValue,
  buildButton,
  clearMessageNode,
  deactivateOverlayFocusTrap,
  escapeHtml,
  modals,
  parentPath,
  permissionButton,
  setMessageNode,
  showToast,
  syncOverlayScrollLock
} from "./ui.mjs";

const els = {
  adminOverlay: document.getElementById("adminOverlay"),
  adminCloseBtn: document.getElementById("adminCloseBtn"),
  adminRefreshBtn: document.getElementById("adminRefreshBtn"),
  adminMySubmissionsBtn: document.getElementById("adminMySubmissionsBtn"),
  adminTreeExpandAllBtn: document.getElementById("adminTreeExpandAllBtn"),
  adminTreeCollapseAllBtn: document.getElementById("adminTreeCollapseAllBtn"),
  adminTreeClearIntegrityBtn: document.getElementById("adminTreeClearIntegrityBtn"),
  adminKbTree: document.getElementById("adminKbTree"),
  adminTrashTree: document.getElementById("adminTrashTree"),
  adminSelectionTitle: document.getElementById("adminSelectionTitle"),
  adminSelectionSub: document.getElementById("adminSelectionSub"),
  adminActionBar: document.getElementById("adminActionBar"),
  adminPanelBody: document.getElementById("adminPanelBody"),
  adminCompactPaneSwitch: document.getElementById("adminCompactPaneSwitch"),
  adminPaneTreeBtn: document.getElementById("adminPaneTreeBtn"),
  adminPaneEditorBtn: document.getElementById("adminPaneEditorBtn"),
  topicForm: document.getElementById("topicForm"),
  topicMessage: document.getElementById("topicMessage"),
  topicAddAnswerRowBtn: document.getElementById("topicAddAnswerRowBtn"),
  topicAnswerRows: document.getElementById("topicAnswerRows"),
  answerForm: document.getElementById("answerForm"),
  answerMessage: document.getElementById("answerMessage"),
  answerAddRowBtn: document.getElementById("answerAddRowBtn"),
  answerRows: document.getElementById("answerRows"),
  renameForm: document.getElementById("renameForm"),
  renameMessage: document.getElementById("renameMessage"),
  moveQuestionForm: document.getElementById("moveQuestionForm"),
  moveQuestionSource: document.getElementById("moveQuestionSource"),
  moveQuestionDestination: document.getElementById("moveQuestionDestination"),
  moveQuestionMessage: document.getElementById("moveQuestionMessage"),
  questionForm: document.getElementById("questionForm"),
  questionText: document.getElementById("questionText"),
  questionMessage: document.getElementById("questionMessage"),
};

const ADMIN_COMPACT_BREAKPOINT_PX = 992;

const treeState = {
  open: false,
  overlayRequest: 0,
  treeRequest: 0,
  panelRequest: 0,
  previewWindows: new Set(),
  tree: null,
  selected: null,
  multiSelectItems: [],
  modalContext: {},
  collapsedTreeKeys: new Set(),
  compactMode: false,
  compactPane: "tree"
};

function isAdminCompactViewport() {
  return typeof window !== "undefined" && window.innerWidth < ADMIN_COMPACT_BREAKPOINT_PX;
}

function updateAdminCompactPaneButtons() {
  const activePane = treeState.compactPane === "editor" ? "editor" : "tree";

  if (els.adminPaneTreeBtn) {
    const active = activePane === "tree";
    els.adminPaneTreeBtn.classList.toggle("active", active);
    els.adminPaneTreeBtn.setAttribute("aria-selected", active ? "true" : "false");
    els.adminPaneTreeBtn.setAttribute("tabindex", active ? "0" : "-1");
  }

  if (els.adminPaneEditorBtn) {
    const active = activePane === "editor";
    els.adminPaneEditorBtn.classList.toggle("active", active);
    els.adminPaneEditorBtn.setAttribute("aria-selected", active ? "true" : "false");
    els.adminPaneEditorBtn.setAttribute("tabindex", active ? "0" : "-1");
  }
}

function focusAdminCompactPane(pane) {
  if (!els.adminOverlay || !treeState.compactMode) {
    return;
  }

  const selector = pane === "editor"
    ? "#adminActionBar button, #adminPanelBody button, #adminPanelBody a, #adminPanelBody input, #adminPanelBody select, #adminPanelBody textarea"
    : "#adminTreePane .tree-button.active, #adminTreePane .tree-button";

  const focusTarget = els.adminOverlay.querySelector(selector);
  if (focusTarget && typeof focusTarget.focus === "function") {
    focusTarget.focus();
  }
}

function syncAdminResponsiveLayout(options = {}) {
  const preservePane = Boolean(options.preservePane);
  const compactMode = isAdminCompactViewport();

  treeState.compactMode = compactMode;
  if (!preservePane && compactMode) {
    treeState.compactPane = "tree";
  }
  if (!["tree", "editor"].includes(treeState.compactPane)) {
    treeState.compactPane = "tree";
  }

  if (els.adminOverlay) {
    els.adminOverlay.classList.toggle("kbn-admin-compact-mode", compactMode);
    els.adminOverlay.dataset.adminPane = compactMode
      ? treeState.compactPane
      : "split";
  }

  if (els.adminCompactPaneSwitch) {
    els.adminCompactPaneSwitch.classList.toggle("d-none", !compactMode);
  }

  updateAdminCompactPaneButtons();
}

function setAdminCompactPane(paneInput, options = {}) {
  const pane = paneInput === "editor" ? "editor" : "tree";
  treeState.compactPane = pane;
  syncAdminResponsiveLayout({ preservePane: true });

  if (Boolean(options.focus)) {
    focusAdminCompactPane(pane);
  }
}

function onWindowResize() {
  if (treeState.open) {
    syncAdminResponsiveLayout({ preservePane: true });
  }

}

async function setAdminSelectionAndRender(nodeSelection, options = {}) {
  const autoSwitchCompactPane = options.autoSwitchCompactPane !== false;
  treeState.selected = nodeSelection;
  renderAdminTree();
  const render = renderAdminSelection();
  const request = treeState.panelRequest;
  await render;

  if (request === treeState.panelRequest && treeState.open && autoSwitchCompactPane && treeState.compactMode) {
    setAdminCompactPane("editor", { focus: true });
  }
}

async function openAdminOverlay() {
  if (!currentUserHasPermission("content.manage")) {
    showToast("Manage content permission required.", "danger");
    return;
  }

  els.adminOverlay.classList.remove("d-none");
  if (els.adminMySubmissionsBtn) {
    const hasAdminAccess = currentUserHasPermission("content.manage");
    document.getElementById("adminIntegrityScanBtn")?.classList.toggle("d-none", !authState.auth?.isOwner);
    els.adminMySubmissionsBtn.classList.toggle("d-none", !hasAdminAccess);
    if (hasAdminAccess) {
      els.adminMySubmissionsBtn.textContent = "Change Approvals";
    }
  }
  activateOverlayFocusTrap(els.adminOverlay, closeAdminOverlay);
  treeState.open = true;
  const request = ++treeState.overlayRequest;
  const isCurrent = () => treeState.open && request === treeState.overlayRequest;
  syncOverlayScrollLock();
  treeState.compactPane = "tree";
  syncAdminResponsiveLayout({ preservePane: false });

  if (!await loadAdminTree() || !isCurrent()) return;
  selectAdminNodeClosest(currentReaderPath());
  renderAdminTree();
  await renderAdminSelection();
  // Rehydrate current snapshot, then subscribe for live updates while the overlay is open.
  if (isCurrent() && authState.auth?.isOwner) {
    await runAdminIntegrityScan({ force: false, announce: false, suppressBusyMessage: true });
    if (isCurrent()) openAdminIntegrityStream();
  }

  if (isCurrent()) renderAdminIntegrityModal();
}

async function closeAdminOverlay() {
  if (!treeState.open) {
    return;
  }

  if (!closeEditorFromTree()) return;
  closeAdminIntegrityStream();
  treeState.overlayRequest += 1;
  treeState.panelRequest += 1;
  treeState.treeRequest += 1;

  els.adminOverlay.classList.add("d-none");
  if (modals.mySubmissions) {
    modals.mySubmissions.hide();
  }
  if (modals.submissionView) {
    modals.submissionView.hide();
  }
  deactivateOverlayFocusTrap(els.adminOverlay);
  treeState.open = false;
  syncOverlayScrollLock();
  treeState.compactPane = "tree";
  syncAdminResponsiveLayout({ preservePane: false });

  const request = treeState.overlayRequest;
  if (await loadTopics() && request === treeState.overlayRequest) {
    await openCurrentLocation({ replaceHistory: true });
  }
}

async function loadAdminTree() {
  const request = ++treeState.treeRequest;
  const tree = await apiRequest("/api/admin/tree");
  if (request !== treeState.treeRequest || tree.aborted) return false;
  if (!tree.ok) {
    treeState.tree = null;
    treeState.selected = null;
    treeState.multiSelectItems = [];
    renderAdminTree();
    void renderAdminSelection();
    showToast(tree.message || "Unable to load admin tree. Reopen the editor to try again.", "danger");
    return false;
  }

  treeState.tree = tree;
  applyAdminIntegrityIssuesToTree();
  return true;
}

function selectAdminNodeClosest(preferredPath) {
  const roots = adminRoots();
  const kbNodes = flattenNodes(roots.knowledgebaseRoot, "kb");

  const candidates = [preferredPath];
  let cursor = preferredPath;
  while (cursor.includes("/")) {
    cursor = cursor.substring(0, cursor.lastIndexOf("/"));
    candidates.push(cursor);
  }
  candidates.push("");

  for (const candidate of candidates) {
    const found = kbNodes.find((node) => node.path === candidate);
    if (found) {
      treeState.selected = found;
      return;
    }
  }

  treeState.selected = {
    scope: "kb-root",
    label: "Knowledgebase",
    path: "",
    type: "root"
  };
}

function pruneAdminMultiSelection() {
  const paths = new Set(flattenNodes(adminRoots().knowledgebaseRoot, "kb").map((node) => node.path));
  treeState.multiSelectItems = getAdminMultiSelectionItems().filter((item) => paths.has(item.path));
}


function renderAdminTree() {
  const roots = adminRoots();
  pruneAdminMultiSelection();
  ensureSelectedTreePathExpanded();
  els.adminKbTree.innerHTML = "";
  els.adminTrashTree.innerHTML = "";

  const kbRootBtn = treeButton(
    "Knowledgebase",
    treeState.selected && treeState.selected.scope === "kb-root",
    async () => {
      await setAdminSelectionAndRender({ scope: "kb-root", label: "Knowledgebase", path: "", type: "root" });
    }
  );
  els.adminKbTree.append(kbRootBtn);
  if (roots.knowledgebaseRoot && roots.knowledgebaseRoot.children) {
    els.adminKbTree.append(renderTreeList(roots.knowledgebaseRoot.children, "kb"));
  }

  const trashRootBtn = treeButton(
    "Trash",
    treeState.selected && treeState.selected.scope === "trash-root",
    async () => {
      clearAdminMultiSelection();
      await setAdminSelectionAndRender({ scope: "trash-root", label: "Trash", path: "_trash", type: "root" });
    }
  );
  els.adminTrashTree.append(trashRootBtn);
}

function renderTreeList(nodes, scope) {
  const ul = document.createElement("ul");
  ul.className = "tree-list";

  nodes.forEach((node) => {
    const li = document.createElement("li");
    li.className = "tree-item";

    const selected = isTreeNodeSelected(node, scope) || isTreeNodeMultiSelected(node, scope);
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const collapsed = hasChildren ? isTreeNodeCollapsed(node, scope) : false;
    const label = String(node.label || "");
    const decorators = node.type === "terminal"
      ? optionSelectorFlags({ terminal: true, flags: Array.isArray(node.flags) ? node.flags : [] })
      : [];
    const labelColorClass = node.type === "terminal" ? "kbn-tree-solution-label" : "kbn-tree-question-label";

    const row = document.createElement("div");
    row.className = "tree-item-row";

    if (hasChildren) {
      const toggle = treeToggleButton(!collapsed, label, () => {
        const key = treePathKey(scope, node.path);
        if (treeState.collapsedTreeKeys.has(key)) {
          treeState.collapsedTreeKeys.delete(key);
        } else {
          treeState.collapsedTreeKeys.add(key);
        }
        renderAdminTree();
      });
      row.append(toggle);
    } else {
      row.append(treeToggleSpacer());
    }
    const buttonContent = buildTreeNodeLabel(
      label,
      decorators,
      labelColorClass,
      node.type,
      node.questionText || "",
      node.integrity || null
    );

    const btn = treeButton(label, selected, async (event) => {
      const isModifier = Boolean(event && (event.ctrlKey || event.metaKey));
      const nodeSelection = { ...node, scope };

      if (isModifier) {
        const multiResult = toggleAdminMultiSelection(nodeSelection);
        if (!multiResult.ok && multiResult.message) {
          showToast(multiResult.message, "warning");
        }

        renderAdminTree();
        await renderAdminSelection();
        return;
      }

      clearAdminMultiSelection();
      await setAdminSelectionAndRender(nodeSelection);
    }, { content: buttonContent });
    if (scope === "kb") btn.dataset.kbPath = node.path;

    row.append(btn);
    li.append(row);

    if (hasChildren && !collapsed) {
      li.append(renderTreeList(node.children, scope));
    }

    ul.append(li);
  });

  return ul;
}

function buildTreeNodeLabel(
  label,
  decorators,
  labelColorClass = "",
  nodeType = "",
  questionText = "",
  integrityIssue = null
) {
  const content = document.createDocumentFragment();

  const typePrefix = document.createElement("span");
  typePrefix.className = "visually-hidden";
  typePrefix.textContent = nodeType === "terminal" ? "Solution: " : "Question: ";
  content.append(typePrefix);

  const typeIcon = document.createElement("i");
  typeIcon.className = `bi ${nodeType === "terminal" ? "bi-file-earmark-check" : "bi-diagram-3"} kbn-tree-type-icon`;
  typeIcon.setAttribute("aria-hidden", "true");
  content.append(typeIcon);

  const labelWrap = document.createElement("span");
  labelWrap.className = "kbn-tree-label-wrap";

  const text = document.createElement("span");
  text.className = "kbn-tree-label";
  const safeColorClass = String(labelColorClass || "").trim();
  if (safeColorClass) {
    text.classList.add(safeColorClass);
  }
  text.textContent = label;
  labelWrap.append(text);

  const shouldShowQuestionSubline = nodeType === "node"
    && normalizeTreeUnderline(displayPreferences.showQuestionTextInTree, DEFAULT_SHOW_QUESTION_TEXT_IN_TREE);
  const normalizedQuestionText = String(questionText || "").replace(/\s+/g, " ").trim();
  if (shouldShowQuestionSubline && normalizedQuestionText) {
    const subline = document.createElement("span");
    subline.className = "kbn-tree-question-subline";
    subline.textContent = normalizedQuestionText;
    labelWrap.append(subline);
  }

  content.append(labelWrap);

  const hasDefaultQuestionIssue = Boolean(integrityIssue && integrityIssue.defaultQuestion);
  const hasDefaultSolutionIssue = Boolean(integrityIssue && integrityIssue.defaultSolution);
  const hasEmptySolutionIssue = Boolean(integrityIssue && integrityIssue.emptySolution);
  const hasNoAnswersIssue = Boolean(integrityIssue && integrityIssue.noAnswers);

  if ((nodeType === "node" && hasDefaultQuestionIssue) || (nodeType === "terminal" && (hasDefaultSolutionIssue || hasEmptySolutionIssue))) {
    const defaultMarker = document.createElement("span");
    defaultMarker.className = "kbn-tree-default-indicator text-danger";
    defaultMarker.innerHTML = `<i class="bi ${nodeType === "terminal" ? "bi-body-text" : "bi-question-diamond"}" aria-hidden="true"></i>`;
    defaultMarker.setAttribute("title", nodeType === "terminal" ? "Solution is empty" : "Default question text");

    const srOnly = document.createElement("span");
    srOnly.className = "visually-hidden";
    srOnly.textContent = nodeType === "terminal"
      ? " Solution is empty."
      : " Default question text not updated.";
    defaultMarker.append(srOnly);
    content.append(defaultMarker);
  }

  if (nodeType === "node" && hasNoAnswersIssue) {
    const emptyAnswersMarker = document.createElement("span");
    emptyAnswersMarker.className = "kbn-tree-empty-indicator text-danger";
    emptyAnswersMarker.innerHTML = '<i class="bi bi-input-cursor-text" aria-hidden="true"></i>';
    emptyAnswersMarker.setAttribute("title", "No answers configured yet");

    const srOnly = document.createElement("span");
    srOnly.className = "visually-hidden";
    srOnly.textContent = " Question has no answers configured yet.";
    emptyAnswersMarker.append(srOnly);
    content.append(emptyAnswersMarker);
  }

  appendTreeFlagIcons(content, decorators);
  appendTreeIntegrityIndicators(content, integrityIssue);
  return content;
}

function appendTreeFlagIcons(container, decorators) {
  if (!Array.isArray(decorators) || !decorators.length) {
    return;
  }

  const maxIcons = 3;
  const visible = decorators.slice(0, maxIcons);
  const hiddenCount = decorators.length - visible.length;

  const iconWrap = document.createElement("span");
  iconWrap.className = "kbn-step-option-icons ms-2";

  visible.forEach((decorator) => {
    const icon = document.createElement("i");
    icon.className = `bi ${decorator.iconClass} kbn-step-option-icon`;
    icon.setAttribute("aria-hidden", "true");

    const colorMeta = flagColorMeta(decorator.colorClass || "", "", decorator.backgroundColor || "");

    const chip = document.createElement("span");
    chip.className = "kbn-tree-flag-chip";
    if (colorMeta.className) {
      chip.classList.add(colorMeta.className);
    }
    if (colorMeta.needsChip) {
      chip.classList.add("kbn-flag-chip");
    }
    if (colorMeta.styleColor) {
      chip.style.color = colorMeta.styleColor;
    }
    if (colorMeta.needsChip && colorMeta.chipBackground) {
      chip.style.backgroundColor = colorMeta.chipBackground;
    }

    const titleParts = [];
    if (decorator.name) {
      titleParts.push(decorator.name);
    }
    if (decorator.message) {
      titleParts.push(decorator.message);
    }
    chip.setAttribute("title", titleParts.join(": ") || "Flag");

    chip.append(icon);
    iconWrap.append(chip);
  });

  if (hiddenCount > 0) {
    const more = document.createElement("span");
    more.className = "kbn-step-option-more text-secondary";
    more.textContent = `+${hiddenCount}`;
    more.setAttribute("title", `${hiddenCount} more flag${hiddenCount === 1 ? "" : "s"}`);
    iconWrap.append(more);
  }

  appendFlagScreenReaderText(iconWrap, decorators);

  container.append(iconWrap);
}

function treeButton(label, isActive, onClick, options = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `tree-button ${isActive ? "active" : ""}`;
  if (isActive) {
    button.setAttribute("aria-current", "true");
  }

  if (options && options.content) {
    button.append(options.content);
  } else {
    button.textContent = label;
  }

  button.addEventListener("click", (event) => onClick(event));
  return button;
}

function treeToggleButton(expanded, label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tree-toggle";
  button.title = `${expanded ? "Collapse" : "Expand"} ${label}`;
  button.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} ${label}`);
  button.setAttribute("aria-expanded", expanded ? "true" : "false");
  button.innerHTML = `<i class="bi ${expanded ? "bi-caret-down-fill" : "bi-caret-right-fill"}" aria-hidden="true"></i>`;
  button.addEventListener("click", onClick);
  return button;
}

function treeToggleSpacer() {
  const spacer = document.createElement("span");
  spacer.className = "tree-toggle-spacer";
  spacer.setAttribute("aria-hidden", "true");
  return spacer;
}

function treePathKey(scope, pathValue) {
  return `${scope}:${String(pathValue || "")}`;
}

function isTreeNodeCollapsed(node, scope) {
  return treeState.collapsedTreeKeys.has(treePathKey(scope, node.path));
}

function setAllTreeNodesCollapsed(collapsed) {
  const keys = [];
  const roots = adminRoots();
  collectCollapsibleTreeKeys(roots.knowledgebaseRoot && roots.knowledgebaseRoot.children, "kb", keys);

  if (!collapsed) {
    treeState.collapsedTreeKeys.clear();
    return;
  }

  treeState.collapsedTreeKeys = new Set(keys);
}

function collectCollapsibleTreeKeys(nodes, scope, output) {
  if (!Array.isArray(nodes)) {
    return;
  }

  nodes.forEach((node) => {
    if (Array.isArray(node.children) && node.children.length > 0) {
      output.push(treePathKey(scope, node.path));
      collectCollapsibleTreeKeys(node.children, scope, output);
    }
  });
}

function ensureSelectedTreePathExpanded() {
  const selected = treeState.selected;
  if (!selected || !selected.path || !["kb", "trash"].includes(selected.scope)) {
    return;
  }

  expandTreeAncestors(selected.scope, selected.path);
}

function expandTreeAncestors(scope, path) {
  const segments = String(path).split("/").filter(Boolean);
  let cursor = "";
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = cursor ? `${cursor}/${segments[i]}` : segments[i];
    treeState.collapsedTreeKeys.delete(treePathKey(scope, cursor));
  }
}

function isTreeNodeSelected(node, scope) {
  if (!treeState.selected) {
    return false;
  }
  return treeState.selected.scope === scope && treeState.selected.path === node.path;
}

function getAdminMultiSelectionItems() {
  return Array.isArray(treeState.multiSelectItems)
    ? treeState.multiSelectItems
      .filter((item) => item && item.path && item.scope)
    : [];
}

function isTreeNodeMultiSelected(node, scope) {
  return getAdminMultiSelectionItems().some((item) => item.scope === scope && item.path === node.path);
}

function clearAdminMultiSelection() {
  treeState.multiSelectItems = [];
}

function toggleAdminMultiSelection(nodeSelection) {
  if (!nodeSelection || !nodeSelection.path || !nodeSelection.scope) {
    return { ok: false, message: "Invalid selection." };
  }

  const scope = nodeSelection.scope;
  if (scope !== "kb") return { ok: false, message: "Unsupported selection scope." };

  const current = getAdminMultiSelectionItems();
  const next = [...current];
  const existingIndex = next.findIndex((item) => item.scope === scope && item.path === nodeSelection.path);
  if (existingIndex >= 0) {
    next.splice(existingIndex, 1);
  } else {
    next.push({
      scope,
      path: nodeSelection.path,
      label: nodeSelection.label,
      type: nodeSelection.type
    });
  }

  treeState.multiSelectItems = next;

  if (next.length === 0) {
    treeState.selected = null;
  } else {
    treeState.selected = { ...next[next.length - 1] };
  }

  return { ok: true };
}

async function renderAdminSelection() {
  const request = ++treeState.panelRequest;
  const isCurrent = () => treeState.open && request === treeState.panelRequest;
  const selected = treeState.selected;
  const overlay = treeState.overlayRequest;
  // Integrity updates can repaint the panel while its action is opening.
  const isSelectionCurrent = () => treeState.open && overlay === treeState.overlayRequest && selected === treeState.selected;
  els.adminActionBar.innerHTML = "";
  els.adminPanelBody.innerHTML = "";
  els.adminSelectionTitle.textContent = selected ? selected.label : "Select an item";
  els.adminSelectionSub.textContent = selected ? selected.path || "/" : "";

  if (!selected) {
    return;
  }

  const multiItems = getAdminMultiSelectionItems();
  if (multiItems.length > 1) {
    renderAdminMultiSelectionPanel(multiItems);
    return;
  }

  if (selected.scope === "kb-root") {
    els.adminSelectionTitle.textContent = "Knowledgebase";
    els.adminSelectionSub.textContent = "Root";
    els.adminActionBar.append(
      buildButton("Create Topic", "btn-primary btn-sm", () => {
        openCreateTopicModal();
      })
    );
    els.adminPanelBody.textContent = "Create top-level topic folders from here.";
    return;
  }

  if (selected.scope === "trash-root") {
    await renderTrashRootPanel();
    return;
  }

  if (selected.scope === "kb" && selected.type === "node") {
    await renderNodePanel(selected, isCurrent, isSelectionCurrent);
    return;
  }

  if (selected.scope === "kb" && selected.type === "terminal") {
    await renderTerminalPanel(selected, isCurrent, isSelectionCurrent);
  }
}

function renderAdminMultiSelectionPanel(itemsInput) {
  const items = Array.isArray(itemsInput) ? itemsInput : [];
  if (items.length < 2) {
    return;
  }

  els.adminSelectionTitle.textContent = `${items.length} Items Selected`;
  els.adminSelectionSub.textContent = "Knowledgebase";

  els.adminActionBar.append(
    buildButton("Deselect All", "btn-outline-secondary btn-sm", async () => {
      clearAdminMultiSelection();
      renderAdminTree();
      await renderAdminSelection();
    })
  );

  els.adminActionBar.append(
    permissionButton("content.manage", "Delete Selected", "btn-outline-danger btn-sm",
      treeAction((trigger) => onDeleteAdminMultiSelection(items, trigger)))
  );

  const allNodes = items.every((item) => item.type === "node");
  const allTerminals = items.every((item) => item.type === "terminal");
  if ((allNodes || allTerminals) && (authState.auth?.automaticFlagAccess && currentUserHasPermission("content.manage"))) {
    const label = allNodes ? "Convert Selected to Solution" : "Convert Selected to Node";
    els.adminActionBar.append(
      buildButton(label, "btn-outline-warning btn-sm",
        treeAction((trigger) => onConvertAdminMultiSelection(items, trigger)))
    );
  }

  els.adminPanelBody.textContent = "Bulk edit mode: only bulk actions are shown for the selected items.";
}

const pendingTreeActions = new WeakSet();

function treeAction(run) {
  return async ({ currentTarget: trigger }) => {
    if (pendingTreeActions.has(trigger)) return;
    pendingTreeActions.add(trigger);
    try {
      await run(trigger);
    } catch (error) {
      showToast(error.message || "Unable to update the knowledge tree. Try again.", "danger");
    } finally {
      pendingTreeActions.delete(trigger);
    }
  };
}

async function onDeleteAdminMultiSelection(itemsInput, trigger) {
  const items = Array.isArray(itemsInput) ? itemsInput : [];
  if (!items.length) {
    return;
  }

  const payloadItems = items
    .map((item) => {
      if (!item || !item.path || item.scope !== "kb") {
        return null;
      }

      if (item.type === "node") {
        return { type: "question", path: item.path };
      }
      if (item.type === "terminal") {
        return { type: "solution", path: item.path };
      }
      return null;
    })
    .filter(Boolean);

  if (!payloadItems.length) {
    showToast("No valid items selected for delete.", "warning");
    return;
  }

  const roots = payloadItems.filter((item) =>
    !payloadItems.some((other) => item !== other && item.path.startsWith(other.path + "/")));
  let plans;
  try {
    plans = await reviewDeletion(roots.map(({ path }) => path), trigger);
  } catch (error) {
    showToast(error.message || "Could not check the deletion.", "danger");
    return;
  }
  if (!plans) return;
  for (const item of roots) item.planVersion = plans.find((plan) => plan.root === item.path)?.planVersion;
  const result = await apiRequest("/api/admin/batch-delete", {
    method: "POST",
    body: JSON.stringify({ items: roots })
  });

  const deletedCount = Number(result.deletedCount || 0);
  const failedCount = Number(result.failedCount || 0);

  if (!Array.isArray(result.results)) {
    showToast(result.message || "Bulk delete failed.", "danger");
    return;
  }

  clearAdminMultiSelection();
  const tone = failedCount > 0 ? "warning" : "success";
  showToast(`Bulk delete complete: ${deletedCount} deleted, ${failedCount} failed.`, tone);
  if (deletedCount) await reloadAdminTreePreserveSelection("");
  await showStructuralFailures(result.results, "deleted");
}

async function showStructuralFailures(results, completed) {
  const failures = results.filter(({ status }) => status !== completed);
  if (!failures.length) return;
  await showApplicationDialog({
    title: "Some selected items did not complete",
    sections: [{ heading: "Results", items: failures.map(({ path, message }) => path + " · " + message) }],
    confirmLabel: "Done"
  });
}

async function onConvertAdminMultiSelection(itemsInput, trigger) {
  const items = Array.isArray(itemsInput) ? itemsInput : [];
  if (!items.length) {
    return;
  }

  const allNodes = items.every((item) => item.type === "node");
  const allTerminals = items.every((item) => item.type === "terminal");
  if (!allNodes && !allTerminals) {
    showToast("Mixed selections cannot be converted.", "warning");
    return;
  }

  const mode = allNodes ? "question-to-solution" : "solution-to-question";
  const paths = items.map((item) => item.path).filter(Boolean);
  if (paths.some((path) => paths.some((parent) => path.startsWith(parent + "/")))) {
    showToast("Select either a parent question or its answers for conversion.", "warning");
    return;
  }
  const plans = await reviewStructure(paths);
  if (!plans || !trigger.isConnected) return;
  const target = allNodes ? "solutions" : "questions";
  const answer = await showApplicationDialog({
    title: "Convert selected " + (allNodes ? "questions" : "solutions") + "?",
    message: items.length + " selected item(s) will be converted to " + target + "." +
      (allNodes ? "" : " Published text and saved work are retained."),
    sections: allNodes ? conversionSections(plans) : [],
    field: allNodes ? undefined : { label: "Question text", value: "New question" },
    confirmLabel: "Convert selected items",
    tone: allNodes ? "danger" : "warning",
    trigger
  });
  if (answer === null || !trigger.isConnected) return;
  const questionText = typeof answer === "string" && answer ? answer : "New question";

  const result = await apiRequest("/api/admin/batch-convert", {
    method: "POST",
    body: JSON.stringify({ mode, paths, questionText,
      planVersions: Object.fromEntries(plans.map(({ root, planVersion }) => [root, planVersion])) })
  });

  const convertedCount = Number(result.convertedCount || 0);
  const failedCount = Number(result.failedCount || 0);

  if (!Array.isArray(result.results)) {
    showToast(result.message || "Bulk convert failed.", "danger");
    return;
  }

  clearAdminMultiSelection();
  const tone = failedCount > 0 ? "warning" : "success";
  showToast(`Bulk convert complete: ${convertedCount} converted, ${failedCount} failed.`, tone);
  if (convertedCount) await reloadAdminTreePreserveSelection(paths[0] || "");
  await showStructuralFailures(result.results, "converted");
}

async function renderTrashRootPanel() {
  els.adminSelectionTitle.textContent = "Trash";
  els.adminSelectionSub.textContent = "Recover deleted content";
  await renderSolutionTrash(els.adminPanelBody, () => adminRoots().knowledgebaseRoot, async (restoredPaths) => {
    const loaded = await loadAdminTree().catch((error) => {
      showToast(error.message || "Unable to load admin tree.", "danger");
      return false;
    });
    if (!loaded) return;
    for (const path of restoredPaths) expandTreeAncestors("kb", path);
    renderAdminTree();

    const firstPath = restoredPaths[0];
    if (!firstPath) return;
    const selector = `[data-kb-path="${CSS.escape(firstPath)}"]`;
    if (!els.adminKbTree.querySelector(selector)) return;
    if (treeState.compactMode) setAdminCompactPane("tree");
    return () => {
      const answer = els.adminKbTree.querySelector(selector);
      if (!answer) return;
      answer.scrollIntoView({ block: "nearest" });
      if (treeState.compactMode && treeState.compactPane === "tree") answer.focus({ preventScroll: true });
    };
  });
}


async function renderNodePanel(selected, isCurrent, isSelectionCurrent) {
  els.adminActionBar.append(
    buildButton("Edit Question", "btn-primary btn-sm", () => openQuestionEditor(selected.path, isSelectionCurrent)),
    buildButton("Add Answer", "btn-outline-primary btn-sm", () => openAddAnswerModal(selected.path)),
    buildButton("Rename", "btn-outline-secondary btn-sm", () => openRenameModal(selected.path)),
    buildButton("Move", "btn-outline-secondary btn-sm", () => openMoveQuestionModal(selected.path)),
    permissionButton("content.manage", "Delete", "btn-outline-danger btn-sm", treeAction((trigger) => deleteKbPath(selected.path, trigger))),
    permissionButton("content.manage", "Convert to Solution", "btn-outline-warning btn-sm", treeAction((trigger) => convertNodeToSolution(selected.path, trigger)))
  );

  const question = await apiRequest(`/api/admin/question?path=${encodeURIComponent(selected.path)}`);
  if (!isCurrent() || question.aborted) return;
  appendKeyValue(els.adminPanelBody, "Path", selected.path);
  appendKeyValue(els.adminPanelBody, "Type", "Question node");

  appendAdminIntegrityNotices(selected.path);

  const preview = document.createElement("div");
  preview.className = "mt-2";
  preview.innerHTML = `<div class="fw-semibold mb-1">Question Preview</div><pre class="small border rounded p-2 mb-0 kbn-admin-question-preview">${escapeHtml(
    question.ok ? question.question : question.message || "Question unavailable."
  )}</pre>`;
  els.adminPanelBody.append(preview);

  if (isCurrent()) await renderVersionHistoryPanel(selected.path, isCurrent);
}

async function renderTerminalPanel(selected, isCurrent, isSelectionCurrent) {
  const edit = buildButton("Edit Solution", "btn-primary btn-sm", () => openSolutionEditor(selected.path, { isCurrent: isSelectionCurrent }));
  edit.id = "adminEditSolutionBtn";
  els.adminActionBar.append(
    edit,
    buildButton("View Solution", "btn-outline-primary btn-sm", () => viewSolutionPreview(selected.path, isSelectionCurrent)),
    buildButton("Rename", "btn-outline-secondary btn-sm", () => openRenameModal(selected.path)),
    permissionButton("content.manage", "Delete", "btn-outline-danger btn-sm", treeAction((trigger) => deleteKbPath(selected.path, trigger))),
    buildButton("Convert to Node", "btn-outline-warning btn-sm", treeAction((trigger) => convertSolutionToNode(selected.path, trigger)))
  );

  const preview = await apiRequest(`/api/admin/solution/view?path=${encodeURIComponent(selected.path)}`);
  if (!isCurrent() || preview.aborted) return;
  appendKeyValue(els.adminPanelBody, "Path", selected.path);
  appendKeyValue(els.adminPanelBody, "Type", "Terminal solution");

  appendAdminIntegrityNotices(selected.path);

  if (!preview.ok) {
    const p = document.createElement("div");
    p.className = "text-danger";
    p.textContent = preview.message || "Unable to load solution preview.";
    els.adminPanelBody.append(p);
    return;
  }

  renderAppliedFlagsPanel(preview.flags || []);

  const previewBox = document.createElement("div");
  previewBox.className = "border rounded p-2 mt-2";
  previewBox.innerHTML = `<div class="fw-semibold mb-2">Solution Preview</div>${preview.solutionHtml || "<em>No content</em>"}`;
  els.adminPanelBody.append(previewBox);

  await renderSolutionDraftPanel(selected.path, isCurrent);
  if (isCurrent()) await renderVersionHistoryPanel(selected.path, isCurrent);
}

async function openQuestionEditor(path, isCurrent = () => treeState.open) {
  const result = await apiRequest(`/api/admin/question?path=${encodeURIComponent(path)}`);
  if (!isCurrent() || result.aborted) return;
  if (!result.ok) {
    showToast(result.message || "Unable to load question.", "danger");
    return;
  }

  treeState.modalContext.questionPath = path;
  els.questionMessage.textContent = "";
  els.questionText.value = result.question || "";
  modals.question.show();
}

function normalizeAnswerKind(kindInput) {
  return kindInput === "solution" ? "solution" : "question";
}

function createBatchAnswerRow(initial = {}) {
  const row = document.createElement("div");
  row.className = "kbn-answer-row border rounded p-2";

  const grid = document.createElement("div");
  grid.className = "row g-2 align-items-end";

  const nameCol = document.createElement("div");
  nameCol.className = "col-md-7";

  const nameLabel = document.createElement("label");
  nameLabel.className = "form-label form-label-sm mb-1";
  nameLabel.textContent = "Answer Name";

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "form-control form-control-sm kbn-answer-row-name";
  nameInput.placeholder = "Answer name";
  nameInput.value = String(initial.answerName || "");

  nameCol.append(nameLabel, nameInput);

  const kindCol = document.createElement("div");
  kindCol.className = "col-md-4";

  const kindLabel = document.createElement("label");
  kindLabel.className = "form-label form-label-sm mb-1";
  kindLabel.textContent = "Type";

  const kindSelect = document.createElement("select");
  kindSelect.className = "form-select form-select-sm kbn-answer-row-kind";

  const questionOption = document.createElement("option");
  questionOption.value = "question";
  questionOption.textContent = "question";

  const solutionOption = document.createElement("option");
  solutionOption.value = "solution";
  solutionOption.textContent = "solution";

  kindSelect.append(questionOption, solutionOption);
  kindSelect.value = normalizeAnswerKind(initial.kind);

  kindCol.append(kindLabel, kindSelect);

  const removeCol = document.createElement("div");
  removeCol.className = "col-md-1 d-grid";

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "btn btn-outline-danger btn-sm kbn-answer-row-remove";
  removeBtn.setAttribute("aria-label", "Remove answer row");
  removeBtn.innerHTML = '<i class="bi bi-x-lg" aria-hidden="true"></i>';

  removeCol.append(removeBtn);

  grid.append(nameCol, kindCol, removeCol);

  const error = document.createElement("div");
  error.className = "small text-danger mt-1 d-none kbn-answer-row-error";

  row.append(grid, error);

  if (initial.error) {
    setBatchAnswerRowError(row, initial.error);
  }

  return row;
}

function setBatchAnswerRowError(row, message) {
  if (!(row instanceof HTMLElement)) {
    return;
  }

  const error = row.querySelector(".kbn-answer-row-error");
  if (!(error instanceof HTMLElement)) {
    return;
  }

  const textValue = String(message || "").trim();
  if (!textValue) {
    error.textContent = "";
    error.classList.add("d-none");
    row.classList.remove("border-danger");
    return;
  }

  error.textContent = textValue;
  error.classList.remove("d-none");
  row.classList.add("border-danger");
}

function clearBatchAnswerRowErrors(container) {
  if (!(container instanceof HTMLElement)) {
    return;
  }

  const rows = Array.from(container.querySelectorAll(".kbn-answer-row"));
  rows.forEach((row) => setBatchAnswerRowError(row, ""));
}

function updateBatchAnswerRemoveButtons(container) {
  if (!(container instanceof HTMLElement)) {
    return;
  }

  const buttons = Array.from(container.querySelectorAll(".kbn-answer-row-remove"));
  const disableRemove = buttons.length <= 1;
  buttons.forEach((button) => {
    button.disabled = disableRemove;
  });
}

function appendBatchAnswerRow(container, initial = {}) {
  if (!(container instanceof HTMLElement)) {
    return null;
  }

  const row = createBatchAnswerRow(initial);
  container.append(row);
  updateBatchAnswerRemoveButtons(container);
  return row;
}

function resetBatchAnswerRows(container, initialRows = []) {
  if (!(container instanceof HTMLElement)) {
    return;
  }

  container.innerHTML = "";
  const rows = Array.isArray(initialRows) && initialRows.length
    ? initialRows
    : [{ answerName: "", kind: "question" }];

  rows.forEach((row) => {
    appendBatchAnswerRow(container, row || {});
  });

  updateBatchAnswerRemoveButtons(container);
}

function collectBatchAnswerRows(container) {
  if (!(container instanceof HTMLElement)) {
    return [];
  }

  const rows = Array.from(container.querySelectorAll(".kbn-answer-row"));
  return rows.map((row) => {
    const nameInput = row.querySelector(".kbn-answer-row-name");
    const kindSelect = row.querySelector(".kbn-answer-row-kind");
    return {
      row,
      name: String(nameInput && "value" in nameInput ? nameInput.value : "").trim(),
      kind: normalizeAnswerKind(kindSelect && "value" in kindSelect ? kindSelect.value : "question")
    };
  });
}

function onBatchAnswerRowsClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }

  const removeButton = target.closest(".kbn-answer-row-remove");
  if (!removeButton) {
    return;
  }

  const container = removeButton.closest("#topicAnswerRows, #answerRows");
  const row = removeButton.closest(".kbn-answer-row");
  if (!(container instanceof HTMLElement) || !(row instanceof HTMLElement)) {
    return;
  }

  const rowCount = container.querySelectorAll(".kbn-answer-row").length;
  if (rowCount <= 1) {
    return;
  }

  row.remove();
  updateBatchAnswerRemoveButtons(container);
}

function onBatchAnswerRowsInputChange(event) {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }

  const row = target.closest(".kbn-answer-row");
  if (!(row instanceof HTMLElement)) {
    return;
  }

  setBatchAnswerRowError(row, "");
}

function openCreateTopicModal(initialRows = null) {
  clearMessageNode(els.topicMessage, "danger");
  if (els.topicForm) {
    els.topicForm.reset();
  }

  const rows = Array.isArray(initialRows) && initialRows.length
    ? initialRows
    : [{ answerName: "", kind: "question" }];
  resetBatchAnswerRows(els.topicAnswerRows, rows);
  modals.topic.show();
}

async function onQuestionSaveSubmit(event) {
  event.preventDefault();
  const kbPath = treeState.modalContext.questionPath;
  if (!kbPath) {
    return;
  }

  const result = await apiRequest(`/api/admin/question?path=${encodeURIComponent(kbPath)}`, {
    method: "PUT",
    body: JSON.stringify({ question: els.questionText.value })
  });

  if (!result.ok) {
    els.questionMessage.textContent = result.message || "Failed to save question.";
    return;
  }

  clearResolvedIntegrityIndicatorsForPath(kbPath, {
    clearDefaultQuestion: !isDefaultQuestionTextForIntegrity(els.questionText.value),
    clearEmptyQuestion: Boolean(String(els.questionText.value || "").trim())
  });

  modals.question.hide();
  showToast("Question saved.", "success");
  await reloadAdminTreePreserveSelection();
}

function openAddAnswerModal(parentPath, initialRows = null, initialMessage = "") {
  treeState.modalContext.answerParentPath = parentPath;
  clearMessageNode(els.answerMessage, "danger");
  if (els.answerForm) {
    els.answerForm.reset();
  }

  const rows = Array.isArray(initialRows) && initialRows.length
    ? initialRows
    : [{ answerName: "", kind: "question" }];
  resetBatchAnswerRows(els.answerRows, rows);

  if (initialMessage) {
    setMessageNode(els.answerMessage, initialMessage, "warning");
  }

  modals.answer.show();
}

async function onCreateAnswerSubmit(event) {
  event.preventDefault();
  const parentPath = treeState.modalContext.answerParentPath;
  if (!parentPath) {
    return;
  }

  clearMessageNode(els.answerMessage, "danger");
  clearBatchAnswerRowErrors(els.answerRows);

  const entries = collectBatchAnswerRows(els.answerRows).filter((entry) => entry.name);
  if (!entries.length) {
    setMessageNode(els.answerMessage, "Add at least one answer name.", "danger");
    return;
  }

  let createdCount = 0;
  let lastCreatedPath = parentPath;
  const failures = [];

  for (const entry of entries) {
    const result = await apiRequest("/api/admin/answer", {
      method: "POST",
      body: JSON.stringify({
        parentPath,
        answerName: entry.name,
        kind: entry.kind
      })
    });

    if (result.ok) {
      createdCount += 1;
      lastCreatedPath = result.path || lastCreatedPath;
      entry.created = true;
      continue;
    }

    entry.created = false;
    entry.errorMessage = result.message || "Unable to create answer.";
    failures.push(entry);
    setBatchAnswerRowError(entry.row, entry.errorMessage);
  }

  if (createdCount > 0) {
    clearResolvedIntegrityIndicatorsForPath(parentPath, { clearNoAnswers: true });
    await reloadAdminTreePreserveSelection(lastCreatedPath);
  }

  if (!failures.length) {
    modals.answer.hide();
    showToast(createdCount === 1 ? "Answer created." : String(createdCount) + " answers created.", "success");
    return;
  }

  entries.filter((entry) => entry.created).forEach((entry) => {
    if (entry.row && typeof entry.row.remove === "function") {
      entry.row.remove();
    }
  });
  updateBatchAnswerRemoveButtons(els.answerRows);

  const tone = createdCount > 0 ? "warning" : "danger";
  const summary = createdCount > 0
    ? "Created " + String(createdCount) + " answer(s). " + String(failures.length) + " failed; fix highlighted rows and try again."
    : "Unable to create answers. " + String(failures.length) + " row(s) need attention.";
  setMessageNode(els.answerMessage, summary, tone);

  if (createdCount > 0) {
    showToast(summary, "warning");
  }
}

function openRenameModal(kbPath) {
  treeState.modalContext.renamePath = kbPath;
  els.renameMessage.textContent = "";
  document.getElementById("renameNewName").value = kbPath.split("/").pop() || "";
  modals.rename.show();
}

function openMoveQuestionModal(sourcePath) {
  const normalizedSourcePath = String(sourcePath || "").trim();
  if (!normalizedSourcePath) {
    showToast("Question path is required.", "danger");
    return;
  }

  treeState.modalContext.moveQuestionSourcePath = normalizedSourcePath;
  if (els.moveQuestionSource) {
    els.moveQuestionSource.textContent = normalizedSourcePath;
  }
  if (els.moveQuestionMessage) {
    els.moveQuestionMessage.textContent = "";
  }

  const options = flattenNodes(adminRoots().knowledgebaseRoot, "kb")
    .filter((node) => node.scope === "kb" && node.type === "node")
    .map((node) => String(node.path || "").trim())
    .filter((nodePath) => nodePath && nodePath !== normalizedSourcePath && !nodePath.startsWith(`${normalizedSourcePath}/`))
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

  if (!els.moveQuestionDestination) {
    showToast("Move destination selector is unavailable.", "danger");
    return;
  }

  els.moveQuestionDestination.innerHTML = "";
  options.forEach((nodePath) => {
    const option = document.createElement("option");
    option.value = nodePath;
    option.textContent = nodePath;
    els.moveQuestionDestination.append(option);
  });

  const submitButton = els.moveQuestionForm
    ? els.moveQuestionForm.querySelector('button[type="submit"]')
    : null;

  if (!options.length) {
    if (submitButton) {
      submitButton.disabled = true;
    }
    if (els.moveQuestionMessage) {
      els.moveQuestionMessage.textContent = "No valid destination question nodes available.";
    }
  } else if (submitButton) {
    submitButton.disabled = false;
  }

  if (modals.moveQuestion) {
    modals.moveQuestion.show();
  }
}

async function onMoveQuestionSubmit(event) {
  event.preventDefault();

  const sourcePath = String(treeState.modalContext.moveQuestionSourcePath || "").trim();
  const destinationParentPath = els.moveQuestionDestination
    ? String(els.moveQuestionDestination.value || "").trim()
    : "";

  if (!sourcePath || !destinationParentPath) {
    if (els.moveQuestionMessage) {
      els.moveQuestionMessage.textContent = "Source and destination are required.";
    }
    return;
  }

  const result = await apiRequest("/api/admin/move-question", {
    method: "POST",
    body: JSON.stringify({
      sourcePath,
      destinationParentPath
    })
  });

  if (!result.ok) {
    if (els.moveQuestionMessage) {
      els.moveQuestionMessage.textContent = result.message || "Move failed.";
    }
    return;
  }

  if (modals.moveQuestion) {
    modals.moveQuestion.hide();
  }

  showToast("Question moved successfully.", "success");
  await reloadAdminTreePreserveSelection(result.path || destinationParentPath);
}

async function onRenameSubmit(event) {
  event.preventDefault();
  const kbPath = treeState.modalContext.renamePath;
  if (!kbPath) {
    return;
  }

  const form = new FormData(els.renameForm);
  const result = await apiRequest("/api/admin/rename", {
    method: "POST",
    body: JSON.stringify({ path: kbPath, newName: form.get("newName") })
  });

  if (!result.ok) {
    els.renameMessage.textContent = result.message || "Rename failed.";
    return;
  }

  modals.rename.hide();
  showToast("Renamed successfully.", "success");
  await reloadAdminTreePreserveSelection(result.path);
}

async function deleteKbPath(kbPath, trigger) {
  const selection = treeState.selected;
  try {
    const plans = await reviewDeletion([kbPath], trigger);
    if (!plans) return;
    const result = await apiRequest("/api/admin/delete", {
      method: "POST",
      body: JSON.stringify({ path: kbPath, confirmRecursive: true, planVersion: plans[0].planVersion })
    });
    if (!result.ok) throw new Error(result.message || "Delete failed.");
    const count = result.entries?.length || 0;
    showToast(count ? count + " item(s) moved to Trash." : "Tree node removed.", "success");
    await reloadAdminTreePreserveSelection(parentPath(kbPath), { fromSelection: selection });
  } catch (error) {
    showToast(error.message || "Delete failed.", "danger");
  }
}


async function reviewStructure(paths) {
  try {
    const plans = await Promise.all(paths.map((path) => apiRequest("/api/admin/delete-plan", {
      method: "POST",
      body: JSON.stringify({ path })
    })));
    const failed = plans.find((plan) => !plan.ok);
    if (failed) throw new Error(failed.message || "Could not review the affected tree.");
    return plans;
  } catch (error) {
    showToast(error.message || "Could not review the affected tree.", "danger");
    return null;
  }
}

function conversionSections(plans) {
  const descendants = (fields) => [...new Set(plans.flatMap((plan) =>
    fields.flatMap((field) => plan[field]).filter((path) => path !== plan.root)))];
  const recoverable = descendants(["questions", "solutions"]);
  const removed = descendants(["removedNodes"]);
  return [
    { heading: "Items moved to Trash (" + recoverable.length + ")", items: recoverable },
    { heading: "Tree nodes permanently removed (" + removed.length + ")", items: removed }
  ];
}

async function convertNodeToSolution(kbPath, trigger) {
  const plans = await reviewStructure([kbPath]);
  if (!plans || !trigger.isConnected) return;
  if (!await showApplicationDialog({
    title: "Convert question to a solution?",
    message: "The solution will take this question's place. Any prior solution and saved work are retained.",
    sections: conversionSections(plans),
    confirmLabel: "Convert to solution",
    tone: "warning",
    trigger
  }) || !trigger.isConnected) return;

  const result = await apiRequest("/api/admin/convert/node-to-solution", {
    method: "POST",
    body: JSON.stringify({ path: kbPath, confirmDestructive: true, planVersion: plans[0].planVersion })
  });
  if (!result.ok) {
    showToast(result.message || "Convert failed.", "danger");
    return;
  }
  showToast("Converted to solution.", "success");
  await reloadAdminTreePreserveSelection(kbPath);
}

async function convertSolutionToNode(kbPath, trigger) {
  const plans = await reviewStructure([kbPath]);
  if (!plans || !trigger.isConnected) return;
  const answer = await showApplicationDialog({
    title: "Convert solution to a question?",
    message: "The question will replace the published solution. The published text and saved work return when converted back.",
    field: { label: "Question text", value: "New question" },
    confirmLabel: "Convert to question",
    tone: "warning",
    trigger
  });
  if (answer === null || !trigger.isConnected) return;
  const question = answer || "New question";
  const result = await apiRequest("/api/admin/convert/solution-to-node", {
    method: "POST",
    body: JSON.stringify({ path: kbPath, question, planVersion: plans[0].planVersion })
  });

  if (!result.ok) {
    showToast(result.message || "Convert failed.", "danger");
    return;
  }

  showToast("Converted to node.", "success");
  await reloadAdminTreePreserveSelection(kbPath);
}

async function viewSolutionPreview(kbPath, isCurrent) {
  const result = await apiRequest(`/api/admin/solution/view?path=${encodeURIComponent(kbPath)}`);
  if (!isCurrent() || result.aborted) return;
  if (!result.ok) {
    showToast(result.message || "Unable to load preview.", "danger");
    return;
  }

  const previewWindow = window.open("", "_blank");
  if (!previewWindow) {
    showToast("Popup blocked. Enable popups to view solution.", "warning");
    return;
  }

  previewWindow.document.write(`<!doctype html><html><head><title>Solution Preview</title></head><body>${result.solutionHtml || ""}</body></html>`);
  previewWindow.document.close();
  for (const preview of treeState.previewWindows) {
    if (preview.closed) treeState.previewWindows.delete(preview);
  }
  treeState.previewWindows.add(previewWindow);
}

async function onCreateTopicSubmit(event) {
  event.preventDefault();

  clearMessageNode(els.topicMessage, "danger");
  const form = new FormData(els.topicForm);
  const topicResult = await apiRequest("/api/admin/topic", {
    method: "POST",
    body: JSON.stringify({
      name: form.get("name"),
      question: form.get("question")
    })
  });

  if (!topicResult.ok) {
    setMessageNode(els.topicMessage, topicResult.message || "Unable to create topic.", "danger");
    return;
  }

  const answerEntries = collectBatchAnswerRows(els.topicAnswerRows).filter((entry) => entry.name);
  let createdCount = 0;
  let lastCreatedPath = topicResult.path;
  const failures = [];

  for (const entry of answerEntries) {
    const result = await apiRequest("/api/admin/answer", {
      method: "POST",
      body: JSON.stringify({
        parentPath: topicResult.path,
        answerName: entry.name,
        kind: entry.kind
      })
    });

    if (result.ok) {
      createdCount += 1;
      lastCreatedPath = result.path || lastCreatedPath;
      continue;
    }

    failures.push({
      answerName: entry.name,
      kind: entry.kind,
      error: result.message || "Unable to create answer."
    });
  }

  modals.topic.hide();

  if (!failures.length) {
    const successMessage = createdCount > 0
      ? "Topic created with " + String(createdCount) + " answer(s)."
      : "Topic created.";
    showToast(successMessage, "success");
    if (createdCount > 0) {
      clearResolvedIntegrityIndicatorsForPath(topicResult.path, { clearNoAnswers: true });
    }
    await reloadAdminTreePreserveSelection(lastCreatedPath);
    return;
  }

  if (createdCount > 0) {
    clearResolvedIntegrityIndicatorsForPath(topicResult.path, { clearNoAnswers: true });
  }
  await reloadAdminTreePreserveSelection(topicResult.path);
  const warningMessage = createdCount > 0
    ? "Topic created. " + String(createdCount) + " answer(s) added, " + String(failures.length) + " failed."
    : "Topic created. " + String(failures.length) + " answer(s) failed.";
  showToast(warningMessage, "warning");
  openAddAnswerModal(topicResult.path, failures, warningMessage + " Fix remaining rows and save again.");
}

async function reloadAdminTreePreserveSelection(preferredPath, { fromSelection } = {}) {
  markAdminIntegrityStale();
  if (!treeState.open || !await loadAdminTree()) return;

  if (fromSelection && treeState.selected !== fromSelection) preferredPath = treeState.selected?.path;
  if (preferredPath && preferredPath.startsWith("_trash")) {
    treeState.selected = { scope: "trash-root", label: "Trash", path: "_trash", type: "root" };
  } else {
    selectAdminNodeClosest(preferredPath || (treeState.selected ? treeState.selected.path : ""));
  }

  renderAdminTree();
  await renderAdminSelection();
  renderAdminIntegrityModal();
  await loadTopics();
}

function adminRoots() {
  return {
    knowledgebaseRoot: treeState.tree ? treeState.tree.knowledgebaseRoot : { children: [] },
    trashRoot: treeState.tree ? treeState.tree.trashRoot : { children: [] }
  };
}

function flattenNodes(rootNode, scope) {
  const output = [];
  const walk = (node) => {
    if (!node) {
      return;
    }

    if (Array.isArray(node.children)) {
      node.children.forEach((child) => {
        output.push({ ...child, scope });
        walk(child);
      });
    }
  };

  walk(rootNode);
  return output;
}

function getTreeSelection() {
  return treeState.selected;
}

function getKnowledgebaseRoot() {
  return treeState.tree?.knowledgebaseRoot;
}

function isTreeOpen() {
  return treeState.open;
}

function bindTree() {
  const closePreviews = () => {
    for (const preview of treeState.previewWindows) preview.close();
    treeState.previewWindows.clear();
  };
  window.addEventListener("pagehide", closePreviews);
  window.addEventListener("kbn:session-ended", () => {
    closePreviews();
    treeState.open = false;
    treeState.panelRequest += 1;
    treeState.treeRequest += 1;
    closeAdminIntegrityStream();
  });
  modals.topic = new bootstrap.Modal(document.getElementById("topicModal"));
  modals.answer = new bootstrap.Modal(document.getElementById("answerModal"));
  modals.rename = new bootstrap.Modal(document.getElementById("renameModal"));
  modals.moveQuestion = new bootstrap.Modal(document.getElementById("moveQuestionModal"));
  modals.question = new bootstrap.Modal(document.getElementById("questionModal"));
  els.adminCloseBtn.addEventListener("click", closeAdminOverlay);
  els.adminRefreshBtn.addEventListener("click", async () => {
    markAdminIntegrityStale();
    await loadAdminTree();
    renderAdminTree();
    await renderAdminSelection();
    renderAdminIntegrityModal();
  });
  if (els.adminTreeExpandAllBtn) {
    els.adminTreeExpandAllBtn.addEventListener("click", () => {
      setAllTreeNodesCollapsed(false);
      renderAdminTree();
    });
  }
  if (els.adminTreeCollapseAllBtn) {
    els.adminTreeCollapseAllBtn.addEventListener("click", () => {
      setAllTreeNodesCollapsed(true);
      renderAdminTree();
    });
  }
  if (els.adminTreeClearIntegrityBtn) {
    els.adminTreeClearIntegrityBtn.addEventListener("click", () => {
      clearAllAdminIntegrityIndicators();
    });
  }
  if (els.adminPaneTreeBtn) {
    els.adminPaneTreeBtn.addEventListener("click", () => {
      setAdminCompactPane("tree", { focus: true });
    });
  }
  if (els.adminPaneEditorBtn) {
    els.adminPaneEditorBtn.addEventListener("click", () => {
      setAdminCompactPane("editor", { focus: true });
    });
  }
  window.addEventListener("resize", onWindowResize);
  if (els.topicAddAnswerRowBtn) {
    els.topicAddAnswerRowBtn.addEventListener("click", () => appendBatchAnswerRow(els.topicAnswerRows));
  }
  if (els.answerAddRowBtn) {
    els.answerAddRowBtn.addEventListener("click", () => appendBatchAnswerRow(els.answerRows));
  }
  [els.topicAnswerRows, els.answerRows].forEach((container) => {
    if (!container) {
      return;
    }
    container.addEventListener("click", onBatchAnswerRowsClick);
    container.addEventListener("input", onBatchAnswerRowsInputChange);
    container.addEventListener("change", onBatchAnswerRowsInputChange);
  });
  els.topicForm.addEventListener("submit", onCreateTopicSubmit);
  els.answerForm.addEventListener("submit", onCreateAnswerSubmit);
  els.renameForm.addEventListener("submit", onRenameSubmit);
  if (els.moveQuestionForm) {
    els.moveQuestionForm.addEventListener("submit", onMoveQuestionSubmit);
  }
  els.questionForm.addEventListener("submit", onQuestionSaveSubmit);

}

export {
  ADMIN_COMPACT_BREAKPOINT_PX,
  adminRoots,
  bindTree,
  flattenNodes,
  isTreeOpen,
  openAdminOverlay,
  reloadAdminTreePreserveSelection,
  renderAdminSelection,
  renderAdminTree,
  setAdminSelectionAndRender,
  getTreeSelection,
  getKnowledgebaseRoot
};
