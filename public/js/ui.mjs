import { isAccountsOpen } from "./account-admin.mjs";
import { currentUserHasPermission } from "./session.mjs";
import { isTreeOpen } from "./tree.mjs";

const els = {
  toastContainer: document.getElementById("toastContainer")
};

const modals = {};

const overlayFocus = {
  activeElement: null,
  keydownHandler: null,
  restoreFocus: null
};

function initializeA11yMessageRegions() {
  const messageRegionIds = [
    "setupMessage",
    "usersCreateMessage",

    "settingsMessage",
    "settingsFlagsMessage",
    "settingsFlagFormMessage",
    "settingsBackupsMessage",
    "settingsBackupRestoreConfirmMessage",
    "loginMessage",
    "topicMessage",
    "answerMessage",
    "renameMessage",
    "moveQuestionMessage",
    "questionMessage",
    "solutionExistingImagesMessage",
    "solutionFlagsMessage",
    "solutionMessage",
    "restoreMessage",
    "mySubmissionsMessage",
    "submissionViewMessage"
  ];

  messageRegionIds.forEach((id) => {
    const region = document.getElementById(id);
    if (!region) {
      return;
    }

    if (!region.hasAttribute("role")) {
      region.setAttribute("role", "status");
    }
    if (!region.hasAttribute("aria-live")) {
      region.setAttribute("aria-live", "polite");
    }
    if (!region.hasAttribute("aria-atomic")) {
      region.setAttribute("aria-atomic", "true");
    }
  });
}

function visibleFocusableElements(container) {
  if (!(container instanceof HTMLElement)) {
    return [];
  }

  const selector = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type='hidden'])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])"
  ].join(",");

  return Array.from(container.querySelectorAll(selector))
    .filter((el) => el instanceof HTMLElement)
    .filter((el) => el.getClientRects().length > 0 && !el.closest("[inert]"))
    .filter((el) => {
      const style = window.getComputedStyle(el);
      return style.display !== "none" && style.visibility !== "hidden";
    });
}

function activateOverlayFocusTrap(overlayElement, onEscape) {
  if (!(overlayElement instanceof HTMLElement)) {
    return;
  }

  deactivateOverlayFocusTrap(overlayElement, { restoreFocus: false });

  overlayFocus.activeElement = overlayElement;
  overlayFocus.restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  overlayElement.setAttribute("aria-hidden", "false");

  const handler = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (typeof onEscape === "function") {
        void onEscape();
      }
      return;
    }

    if (event.key !== "Tab") {
      return;
    }

    const focusables = visibleFocusableElements(overlayElement);
    if (!focusables.length) {
      event.preventDefault();
      overlayElement.focus();
      return;
    }

    const currentIndex = focusables.indexOf(document.activeElement);
    const movingBackward = event.shiftKey;

    if (movingBackward) {
      if (currentIndex <= 0) {
        event.preventDefault();
        focusables[focusables.length - 1].focus();
      }
      return;
    }

    if (currentIndex === -1 || currentIndex >= focusables.length - 1) {
      event.preventDefault();
      focusables[0].focus();
    }
  };

  overlayFocus.keydownHandler = handler;
  overlayElement.addEventListener("keydown", handler);

  const focusables = visibleFocusableElements(overlayElement);
  if (focusables.length) {
    focusables[0].focus();
  } else {
    overlayElement.focus();
  }
}

function deactivateOverlayFocusTrap(overlayElement, options = {}) {
  if (!(overlayElement instanceof HTMLElement)) {
    return;
  }

  overlayElement.setAttribute("aria-hidden", "true");

  if (overlayFocus.activeElement === overlayElement && overlayFocus.keydownHandler) {
    overlayElement.removeEventListener("keydown", overlayFocus.keydownHandler);
  }

  const restoreFocus = options.restoreFocus !== false;
  const restoreTarget = overlayFocus.restoreFocus;

  if (overlayFocus.activeElement === overlayElement) {
    overlayFocus.activeElement = null;
    overlayFocus.keydownHandler = null;
    overlayFocus.restoreFocus = null;
  }

  if (restoreFocus && restoreTarget instanceof HTMLElement && document.contains(restoreTarget)) {
    restoreTarget.focus();
  }
}

function syncOverlayScrollLock() {
  const overlayOpen = isTreeOpen() || isAccountsOpen();

  document.documentElement.classList.toggle("kbn-overlay-open", overlayOpen);
  document.body.classList.toggle("kbn-overlay-open", overlayOpen);
}

function clearMessageNode(node, tone = "danger") {
  if (!node) {
    return;
  }
  node.className = "small text-" + tone;
  node.textContent = "";
}

function setMessageNode(node, message, tone = "danger") {
  if (!node) {
    return;
  }

  node.className = "small text-" + tone;
  node.textContent = String(message || "").trim();
}

function initializeBootstrapTooltips() {
  if (!window.bootstrap || !bootstrap.Tooltip) {
    return;
  }

  document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach((element) => {
    bootstrap.Tooltip.getOrCreateInstance(element, { container: "body" });
  });
}

function buildButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `btn ${className}`;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

function appendKeyValue(container, key, value) {
  const row = document.createElement("div");
  row.className = "kv-row";
  row.innerHTML = `<div class="kv-key">${escapeHtml(key)}</div><div class="kv-value">${escapeHtml(String(value || ""))}</div>`;
  container.append(row);
}

function parentPath(pathValue) {
  if (!pathValue || !pathValue.includes("/")) {
    return "";
  }
  return pathValue.substring(0, pathValue.lastIndexOf("/"));
}

function formatDateTime(value) {
  if (!value) {
    return "Unknown";
  }

  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) {
    return String(value);
  }
  return dt.toLocaleString();
}

function formatDateTimeCompact(value) {
  if (!value) {
    return "Unknown";
  }

  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) {
    return String(value);
  }

  return dt.toLocaleString(undefined, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function formatTimeOfDay(value) {
  if (!value) {
    return "";
  }

  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) {
    return String(value);
  }

  return dt.toLocaleTimeString();
}

function formatNumber(valueInput, decimalsInput = 0) {
  const value = Number(valueInput);
  if (!Number.isFinite(value)) {
    return "0";
  }

  const decimals = Number.isFinite(Number(decimalsInput))
    ? Math.max(0, Math.min(6, Math.floor(Number(decimalsInput))))
    : 0;

  return value.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function showToast(message, level = "info") {
  const toast = document.createElement("div");
  const bgClass = level === "danger"
    ? "text-bg-danger"
    : level === "warning"
      ? "text-bg-warning"
      : level === "success"
        ? "text-bg-success"
        : "text-bg-secondary";

  toast.className = `toast align-items-center ${bgClass}`;
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  toast.setAttribute("aria-atomic", "true");
  toast.innerHTML = `
    <div class="d-flex">
      <div class="toast-body">${escapeHtml(message)}</div>
      <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast" aria-label="Close"></button>
    </div>
  `;

  els.toastContainer.append(toast);
  const instance = new bootstrap.Toast(toast, { delay: 3200 });
  toast.addEventListener("hidden.bs.toast", () => {
    toast.remove();
  });
  instance.show();
}

function permissionButton(permission, ...args) {
  return currentUserHasPermission(permission) ? buildButton(...args) : document.createDocumentFragment();
}

export {
  activateOverlayFocusTrap,
  appendKeyValue,
  buildButton,
  clearMessageNode,
  deactivateOverlayFocusTrap,
  escapeHtml,
  formatDateTime,
  formatDateTimeCompact,
  formatNumber,
  formatTimeOfDay,
  initializeA11yMessageRegions,
  initializeBootstrapTooltips,
  modals,
  parentPath,
  permissionButton,
  setMessageNode,
  showToast,
  syncOverlayScrollLock
};
