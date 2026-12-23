import { bindAccounts, canOpenAdministration, canRecoverContentDrafts, openContentRecovery, openUsersOverlay } from "./public/js/account-admin.mjs";
import { bindAudit } from "./public/js/audit.mjs";
import { bindBackups, restoreSignInPending } from "./public/js/backups.mjs";
import { bindEditor } from "./public/js/editor.mjs";
import { bindIntegrity } from "./public/js/integrity.mjs";
import {
  bindReader,
  handleRequiredAuthGate,
  loadTopics,
  openCurrentLocation,
  renderLanding,
  shouldShowLanding,
  syncNavSearchAvailability
} from "./public/js/reader.mjs";
import { bindReviews } from "./public/js/reviews.mjs";
import { apiRequest, authState, bindAuthEvents, currentUserHasPermission, reloadAfterAuthChange } from "./public/js/session.mjs";
import {
  bindSettings,
  initializeTheme,
  loadBootstrapIconCatalog,
  loadUiSettings,
  onSettingsSubmit,
  openSettingsModal
} from "./public/js/settings.mjs";
import { bindTree, openAdminOverlay } from "./public/js/tree.mjs";
import {
  buildButton,
  initializeA11yMessageRegions,
  initializeBootstrapTooltips,
  modals,
  showToast,
  syncOverlayScrollLock
} from "./public/js/ui.mjs";

const els = {
  navActions: document.getElementById("navActions"),
  setupForm: document.getElementById("setupForm"),
  setupMessage: document.getElementById("setupMessage"),
  loginForm: document.getElementById("loginForm"),
  loginMessage: document.getElementById("loginMessage")
};

async function boot() {
  try {
    const setupStatus = await apiRequest("/api/setup/status");
    // Only a successful, explicit installation-state response can start setup.
    // Authentication errors, expired sessions and service failures are not setup.
    if (!setupStatus.ok || typeof setupStatus.needsSetup !== "boolean") {
      showStartupError();
      return;
    }
    if (setupStatus.needsSetup === true) {
      showSetup();
      return;
    }
    await refreshAuth();
    if (!document.getElementById("appSection")) return;
    if (authState.auth?.mustChangePassword) {
      showPasswordChange();
      return;
    }
    showApp();
    await loadBootstrapIconCatalog();
    if (handleRequiredAuthGate()) return;
    if (!await loadTopics()) {
      if (document.getElementById("startupErrorSection")) showStartupError();
      return;
    }
    await openCurrentLocation({ replaceHistory: true });
  } catch {
    if (document.getElementById("startupErrorSection")) showStartupError();
  }
}

function setStartupView(mode) {
  authState.startupMode = mode;
  for (const [id, visible] of Object.entries({
    setupSection: mode === "setup",
    appSection: mode === "app",
    passwordChangeSection: mode === "password-change",
    startupErrorSection: mode === "error"
  })) {
    document.getElementById(id).classList.toggle("d-none", !visible);
  }
  renderNavActions();
}

function showStartupError() {
  setStartupView("error");
  document.getElementById("startupErrorMessage").textContent = restoreSignInPending()
    ? "The service may still be restarting after restore. Try again when it is available, then sign in and check Backup Manager History."
    : "The service could not be reached or checked. Try again when it is available.";
  document.getElementById("startupRetryBtn").focus();
}

function showPasswordChange() {
  setStartupView("password-change");
  document.getElementById("passwordChangeAccount").textContent = authState.auth.username;
  document.getElementById("resetCurrentPassword").focus();
}

function showSetup() { setStartupView("setup"); }

function showApp() { setStartupView("app"); }

async function onSetupSubmit(event) {
  event.preventDefault();
  els.setupMessage.textContent = "";

  const form = new FormData(els.setupForm);
  const submit = document.getElementById("setupSubmit");
  const restoring = Boolean(form.get("archive")?.size);
  const payload = {
    username: form.get("username"),
    password: form.get("password"),
    token: form.get("token"),
    confirmPassword: form.get("confirmPassword")
  };

  let result;
  submit.disabled = true;
  try {
    if (restoring) {
      form.delete("token");
      els.setupMessage.textContent = "Validating and restoring the backup. Keep this page open.";
      result = await apiRequest("/api/setup/restore", {
        method: "POST", body: form, headers: { "X-KBN-Setup-Credential": payload.token }
      });
    } else {
      result = await apiRequest("/api/setup/owner", { method: "POST", body: JSON.stringify(payload) });
    }
  } catch {
    els.setupMessage.textContent = "The response was lost. Reload to check installation status before retrying.";
    return;
  } finally {
    submit.disabled = false;
  }

  if (!result.ok) {
    els.setupMessage.textContent = result.message || "Unable to create Owner.";
    return;
  }

  els.setupForm.reset();
  submit.textContent = "Create Owner";
  await boot();
  if (restoring) els.loginMessage.textContent = "Backup restored. Sign in as the new Owner.";
}

async function onLoginSubmit(event) {
  event.preventDefault();
  els.loginMessage.textContent = "";

  const form = new FormData(els.loginForm);
  const payload = {
    username: form.get("username"),
    password: form.get("password"),
    rememberMe: Boolean(form.get("rememberMe"))
  };

  const result = await apiRequest("/api/auth/login", {
    method: "POST",
    body: JSON.stringify(payload)
  });

  if (!result.ok) {
    els.loginMessage.textContent = result.message || "Login failed.";
    return;
  }

  reloadAfterAuthChange();
}

async function refreshAuth() {
  const me = await apiRequest("/api/auth/me");
  if (me.aborted) return;
  if (me._status !== 200) throw new Error("Unable to check authentication.");
  authState.auth = me.ok ? me.user : null;
  authState.browserContext = me.browserContext || "anonymous";
  authState.authMode = me.authMode || "required";
  if (authState.auth?.mustChangePassword) return;
  await loadUiSettings();
  if (authState.auth?.automaticFlagAccess || ["accounts.manage", "audit.manage"].some(currentUserHasPermission)) {
    const directory = await apiRequest("/api/accounts/directory");
    authState.accountDirectory = directory.accounts || [];
  }
  renderNavActions();
}

function renderNavActions() {
  els.navActions.innerHTML = "";
  const user = authState.auth;
  for (const identity of document.querySelectorAll("[data-signed-in-identity]")) {
    identity.hidden = !user;
    identity.querySelector("[data-signed-in-name]").textContent = user?.username || "";
    identity.querySelector("[data-signed-in-role]").textContent = user
      ? "Role: " + (user.roleName || (user.isOwner ? "Owner" : { admin: "Admin", user: "User" }[user.role] || user.role))
      : "";
  }
  document.getElementById("adminRecoveryBtn").classList.toggle("d-none", !canRecoverContentDrafts());
  if (["loading", "setup", "error"].includes(authState.startupMode)) {
    syncNavSearchAvailability();
    return;
  }
  if (authState.auth?.mustChangePassword) {
    els.navActions.append(buildLogoutButton());
    syncNavSearchAvailability();
    return;
  }
  const role = authState.auth ? authState.auth.role : null;

  if (!role) {
    els.navActions.append(buildButton("Log In", "btn-outline-primary", () => modals.login.show()));
    syncNavSearchAvailability();
    if (shouldShowLanding()) {
      renderLanding();
    }
    return;
  }

  if (currentUserHasPermission("content.manage")) {
    els.navActions.append(buildButton("Edit", "btn-outline-secondary kbn-nav-secondary", openAdminOverlay));
  } else if (canRecoverContentDrafts()) {
    els.navActions.append(buildButton("Content recovery", "btn-outline-secondary", openContentRecovery));
  }

  if (canOpenAdministration()) {
    els.navActions.append(buildButton("Administration", "btn-outline-secondary", openUsersOverlay));
  }

  els.navActions.append(buildButton("Settings", "btn-outline-secondary kbn-nav-secondary", openSettingsModal));

  els.navActions.append(buildLogoutButton());

  syncNavSearchAvailability();
  if (shouldShowLanding()) {
    renderLanding();
  }
}

function buildLogoutButton() {
  return buildButton("Log Out", "btn-outline-danger", async () => {
    const result = await apiRequest("/api/auth/logout", {method:"POST"});
    if (!result.ok) {showToast(result.message || "Unable to log out.", "danger");return;}
    reloadAfterAuthChange();
  });
}

function bindStartup() {
  modals.login = new bootstrap.Modal(document.getElementById("loginModal"));
  els.setupForm.addEventListener("submit", onSetupSubmit);
  document.getElementById("setupArchive").addEventListener("change", (event) => {
    const restoring = Boolean(event.target.files.length);
    document.getElementById("setupSubmit").textContent = restoring ? "Restore backup and create Owner" : "Create Owner";
    document.getElementById("setupRestoreConfirm").required = restoring;
  });
  document.getElementById("passwordChangeForm").addEventListener("submit", onSettingsSubmit);
  document.getElementById("startupRetryBtn").addEventListener("click", boot);
  els.loginForm.addEventListener("submit", onLoginSubmit);
}

bindAuthEvents();

document.addEventListener("DOMContentLoaded", async () => {
  bindStartup();
  bindAccounts();
  initializeA11yMessageRegions();
  bindReader();
  bindTree();
  bindIntegrity();
  bindEditor();
  bindReviews();
  bindSettings();
  bindBackups();
  bindAudit();
  initializeBootstrapTooltips();
  initializeTheme();
  syncOverlayScrollLock();
  await boot();
});

export {
  boot
};
