import { guardModalChanges, showApplicationDialog } from "./application-dialog.mjs";
import { apiRequest, authState, currentUserHasPermission, identityLabel } from "./session.mjs";
import { refreshFlagManagement } from "./settings.mjs";
import { isTreeOpen } from "./tree.mjs";
import {
  activateOverlayFocusTrap,
  buildButton,
  deactivateOverlayFocusTrap,
  escapeHtml,
  modals,
  syncOverlayScrollLock
} from "./ui.mjs";

const els = {
  adminOverlay: document.getElementById("adminOverlay"),
  usersOverlay: document.getElementById("usersOverlay"),
  usersCloseBtn: document.getElementById("usersCloseBtn"),
  usersRefreshBtn: document.getElementById("usersRefreshBtn"),
  usersTempPasswordBox: document.getElementById("usersTempPasswordBox")
};

const administrationSections = {
  accounts: { permission: "accounts.manage", button: "accountViewBtn", panel: "accountManagementPanel" },
  roles: { permission: "accounts.manage", button: "roleViewBtn", panel: "roleManagementPanel" },
  flags: { permission: "flags.manage", button: "flagViewBtn", panel: "flagManagementPanel" }
};
const showAllFlagsButton = '<button type="button" class="btn btn-outline-secondary btn-sm align-self-start d-none" data-show-all-flags>Show all flags</button>';

function canOpenAdministration() {
  return Object.values(administrationSections).some(({ permission }) => currentUserHasPermission(permission));
}

const accountState = {
  open: false
};
let administrationRequest = 0;

function isAccountsOpen() {
  return accountState.open;
}

const ACCOUNT_PERMISSION_GROUPS = [
  ["Content", ["content.manage", "drafts.recover"]],
  ["Administration", ["accounts.manage", "flags.manage", "settings.manage"]],
  ["Operations", ["audit.manage", "backups.manage"]]
];

function canManageAccount(user) {
  return currentUserHasPermission("accounts.manage") && !user.isOwner && Boolean(
    authState.auth.isOwner || accountState.capabilities?.accounts?.[user.id]?.manage);
}
function canResetAccountPassword(user) {
  return canManageAccount(user) && Boolean(authState.auth.isOwner || accountState.capabilities?.accounts?.[user.id]?.resetPassword);
}
function canGrantRole(role) {
  return Boolean(authState.auth && accountState.capabilities?.roles?.[role.id]?.assign);
}
function canEditRole(role) {
  return currentUserHasPermission("accounts.manage") && Boolean(accountState.capabilities?.roles?.[role.id]?.edit);
}
let recoveryTrigger;

function canRecoverContentDrafts() {
  return currentUserHasPermission("drafts.recover");
}

function accountRoleName(user) {
  return user.isOwner ? "Owner" :
    accountState.roles?.find(({ id }) => id === user.role)?.name || user.roleName || "Unassigned";
}

function flagOverrideSummary(user) {
  if (user.automaticFlagAccess || user.isOwner) return "Automatic access to every flag";
  const visible = new Set(accountState.flags?.map(({ id }) => id));
  const overrides = Object.entries(user.flagOverrides || {})
    .filter(([id]) => visible.has(id))
    .map(([, choice]) => choice);
  const allowed = overrides.filter((choice) => choice === "allow").length;
  const denied = overrides.filter((choice) => choice === "deny").length;
  return allowed || denied
    ? "Flag overrides · " + [allowed && allowed + " allowed", denied && denied + " denied"].filter(Boolean).join(" · ")
    : authState.auth?.automaticFlagAccess || authState.auth?.isOwner ? "No individual overrides" : "No visible overrides";
}

function flagAccessPreview(role, flagId, override = "inherit") {
  const inherited = Boolean(role?.flagGrants?.includes(flagId));
  const allowed = override === "allow" || (override === "inherit" && inherited);
  return {
    inherited: inherited ? "Granted" : "No grant",
    effective: allowed ? "Allowed" : "Denied",
    source: override === "inherit" ? "role" : "override"
  };
}

function assignmentFlag() {
  if (!accountState.flagContext?.verified) return null;
  return accountState.flags?.find(({ id }) => id === accountState.flagContext?.id);
}

function accountFlagSummary(user, flag) {
  if (user.automaticFlagAccess || user.isOwner) return "Automatic access to this flag";
  const role = accountState.roles.find(({ id }) => id === user.role);
  const override = user.flagOverrides?.[flag.id] || "inherit";
  const access = flagAccessPreview(role, flag.id, override);
  return `Role grant: ${access.inherited} · Override: ${override} · ${access.effective} by ${access.source}`;
}

function accountCardMarkup(user) {
  const flag = assignmentFlag();
  const overrides = flag ? accountFlagSummary(user, flag) : flagOverrideSummary(user);
  let actions = "";
  if (canManageAccount(user)) {
    const button = (action, label, style = "secondary") =>
      `<button type="button" class="btn btn-outline-${style} btn-sm" data-account-action="${action}" data-account-id="${escapeHtml(user.id)}">${label}</button>`;
    actions = `<div class="kbn-account-actions" role="group" aria-label="Actions for ${escapeHtml(user.username)}">${button("edit", "Edit", "primary")}${!user.disabled && canResetAccountPassword(user) ? button("reset-password", "Reset password") : ""}${button("toggle", user.disabled ? "Enable account" : "Disable account")}${button("delete", "Delete account", "danger")}</div>`;
  }
  return `<article class="kbn-account-card">
    <div class="kbn-account-identity">
      <h4 class="h6 mb-1">${escapeHtml(user.username)}</h4>
      <div class="small">Role: <strong>${escapeHtml(accountRoleName(user))}</strong></div>
      ${overrides ? `<div class="small text-body-secondary">${escapeHtml(overrides)}</div>` : ""}
      ${user.disabled ? '<span class="small text-body-secondary">Disabled</span>' : ""}
      ${user.mustChangePassword ? '<span class="small text-body-secondary">Password change required</span>' : ""}
    </div>
    ${actions}</article>`;
}

function permissionSummary(permissions) {
  return permissions?.length ? permissions.map((id) => accountState.permissionCatalog?.[id] || id).join(", ")
    : "No functional permissions";
}

function roleDetailsMarkup(role) {
  const kind = role.id === "admin" ? "Protected role" : role.id === "user" ? "Built-in role" : "Custom role";
  const granted = new Set(role.effectivePermissions ?? role.permissions);
  const selectedFlag = assignmentFlag();
  const flags = (accountState.flags || []).filter(({ id }) => role.flagGrants?.includes(id));
  const permissions = Object.entries(accountState.permissionCatalog || {}).map(([id, name]) =>
    `<li><span>${escapeHtml(name)}</span><strong class="small ${granted.has(id) ? "text-success-emphasis" : "text-body-secondary"}">${granted.has(id) ? "Granted" : "Not granted"}</strong></li>`
  ).join("");
  const flagGrants = role.id === "admin" ? '<p class="mb-0">Automatic access to every flag.</p>' :
    selectedFlag ? `<p class="mb-0">${escapeHtml(selectedFlag.name)} · ${role.flagGrants?.includes(selectedFlag.id) ? "Granted" : "No grant"}</p>` :
    flags.length ? `<ul class="mb-0">${flags.map(({ name }) => `<li>${escapeHtml(name)}</li>`).join("")}</ul>` :
      '<p class="mb-0 text-body-secondary">No visible flag grants.</p>';
  return `<div class="kbn-section-heading">
    <div><h4 class="h5 mb-1">${escapeHtml(role.name)}</h4><p class="small text-body-secondary mb-0">${kind}</p></div>
    <div class="kbn-account-actions">
      ${canEditRole(role) ? `<button type="button" class="btn btn-outline-secondary btn-sm" data-edit-role>${role.id === "user" ? "Edit flag grants" : "Edit role"}</button>` : ""}
      ${accountState.capabilities?.roles?.[role.id]?.delete ? '<button type="button" class="btn btn-outline-danger btn-sm" data-delete-role>Delete role</button>' : ""}
    </div>
  </div>
  <h5 class="h6 mt-4 mb-1">Functional permissions</h5>
  <ul class="kbn-role-permissions list-unstyled mb-0" aria-label="Functional permissions">${permissions}</ul>
  <h5 class="h6 mt-4 mb-2">Flag grants</h5>
  ${flagGrants}`;
}

function selectedRole() {
  return accountState.roles?.find(({ id }) => id === accountState.selectedRoleId);
}

function roleListButton(id, attribute = "selectRole") {
  return Array.from(document.getElementById("roleList").querySelectorAll("button"))
    .find((button) => button.dataset[attribute] === id);
}

function renderRolePane() {
  const mode = accountState.roleMode;
  document.getElementById("roleWorkspace").dataset.pane = accountState.rolePane || "list";
  document.getElementById("roleDetailsContent").classList.toggle("d-none", Boolean(mode));
  document.getElementById("roleEditorForm").classList.toggle("d-none", mode !== "edit");
  document.getElementById("roleDeletion").classList.toggle("d-none", mode !== "delete");
}

function canLeaveRoleEditor() {
  if (accountState.roleOperationPending) return false;
  if (accountState.roleMode === "edit" && accountState.roleDirty) {
    document.getElementById("roleEditorMessage").textContent = "Save or cancel your changes before leaving this role.";
    document.getElementById("cancelRoleEditBtn").focus();
    return false;
  }
  return true;
}

function openRoleDetails(role) {
  if (!canLeaveRoleEditor()) return false;
  accountState.roleListScroll = els.usersOverlay.querySelector(".app-overlay__body").scrollTop;
  closeRoleEditor(false);
  accountState.selectedRoleId = role.id;
  accountState.rolePane = "detail";
  clearAdminFeedback();
  renderRoles();
  return true;
}

function backToRoles() {
  if (!canLeaveRoleEditor()) return;
  closeRoleEditor(false);
  accountState.rolePane = "list";
  renderRolePane();
  els.usersOverlay.querySelector(".app-overlay__body").scrollTop = accountState.roleListScroll || 0;
  (roleListButton(accountState.selectedRoleId) || document.getElementById("roleSearch")).focus({ preventScroll: true });
}

function renderAccounts() {
  const query = document.getElementById("accountSearch").value.trim().toLocaleLowerCase();
  const accounts = (accountState.accounts || []).filter((user) =>
    (user.username + " " + accountRoleName(user)).toLocaleLowerCase().includes(query));
  document.getElementById("accountList").innerHTML = accounts.map(accountCardMarkup).join("");
  document.getElementById("accountListStatus").textContent =
    accounts.length ? "" : query ? "No accounts match your search." : "No accounts to display.";
}

function renderRoles() {
  const allRoles = accountState.roles || [];
  if (!selectedRole()) accountState.selectedRoleId = allRoles[0]?.id;
  const query = document.getElementById("roleSearch").value.trim().toLocaleLowerCase();
  const roles = allRoles.filter((role) => role.name.toLocaleLowerCase().includes(query));
  const flag = assignmentFlag();
  document.getElementById("roleList").innerHTML = roles.map((role) => {
    const id = escapeHtml(role.id);
    const name = escapeHtml(role.name);
    const current = role.id === accountState.selectedRoleId ? 'aria-current="true"' : "";
    const status = flag ? `<small class="d-block text-body-secondary">${role.id === "admin" ? "Automatic access" : role.flagGrants?.includes(flag.id) ? "Granted" : "No grant"}</small>` : "";
    const remove = accountState.capabilities?.roles?.[role.id]?.delete
      ? `<button type="button" class="btn btn-outline-danger btn-sm" data-list-delete-role="${id}" aria-label="Delete role ${name}">Delete</button>` : "";
    return `<li class="kbn-role-list-item"><button type="button" class="btn" data-select-role="${id}" ${current}>${name}${status}</button>${remove}</li>`;
  }).join("");
  document.getElementById("roleListStatus").textContent =
    roles.length ? "" : query ? "No roles match your search." : "No roles to display.";
  const role = selectedRole();
  document.getElementById("roleDetailsContent").innerHTML = role ? roleDetailsMarkup(role) : "";
  renderRolePane();
}
function flagOptionsMarkup(prefix, render) {
  if (!accountState.flags?.length) return '<p class="small text-secondary mb-0">No flags available.</p>';
  return `<label class="form-label mb-0" for="${prefix}-flag-filter">Find flags</label>
    <input id="${prefix}-flag-filter" type="search" class="form-control form-control-sm" data-flag-filter>
    ${showAllFlagsButton}
    ${accountState.flags.map((flag) => `<div class="border rounded p-2" data-flag-id="${escapeHtml(flag.id)}" data-flag-option="${escapeHtml(flag.name.toLowerCase())}">${render(flag)}</div>`).join("")}
    <p class="small text-secondary mb-0 d-none" data-flag-no-matches>No matching flags.</p>`;
}

function setupFlagFilter(container) {
  const filter = container.querySelector("[data-flag-filter]");
  if (!filter) return;
  const context = assignmentFlag();
  const clear = container.querySelector("[data-show-all-flags]");
  if (context) {
    filter.value = context.name;
    clear?.classList.remove("d-none");
  }
  const apply = (id) => {
    let any = false;
    for (const option of container.querySelectorAll("[data-flag-option]")) {
      const visible = id ? option.dataset.flagId === id : option.dataset.flagOption.includes(filter.value.trim().toLowerCase());
      option.classList.toggle("d-none", !visible);
      any ||= visible;
    }
    container.querySelector("[data-flag-no-matches]").classList.toggle("d-none", any);
  };
  filter.oninput = () => apply();
  if (clear) clear.onclick = () => {
    filter.value = "";
    apply();
    filter.focus();
  };
  apply(context?.id);
}

function updateFlagPreview() {
  const form = document.getElementById("accountEditorForm");
  const role = accountState.roles.find((item) => item.id === form.elements.role.value);
  const automatic = role?.id === "admin";
  document.getElementById("accountFlags").classList.toggle("d-none", automatic);
  document.getElementById("accountAutomaticFlags").classList.toggle("d-none", !automatic);
  document.getElementById("accountInheritedPermissions").textContent =
    permissionSummary(role?.effectivePermissions ?? role?.permissions);
  for (const input of form.querySelectorAll("[data-override]")) {
    const access = flagAccessPreview(role, input.dataset.override, input.value);
    const row = input.closest("tr");
    row.querySelector("[data-inherited-access]").textContent = access.inherited;
    row.querySelector("[data-flag-result]").textContent = `${access.effective} by ${access.source}`;
  }
}

function permissionGroupsMarkup(role) {
  const catalog = accountState.permissionCatalog || {};
  const groups = [...ACCOUNT_PERMISSION_GROUPS];
  const known = new Set(groups.flatMap(([, ids]) => ids));
  groups.push(["Other permissions", Object.keys(catalog).filter((id) => !known.has(id))]);
  return groups
    .map(([name, ids]) => {
      const available = ids.filter(
        (id) => Object.hasOwn(catalog, id) && (authState.auth.isOwner || (!accountState.sensitivePermissions?.includes(id) && authState.auth.permissions.includes(id)))
      );
      if (!available.length) return "";
      return `<fieldset class="kbn-permission-group"><legend>${escapeHtml(name)}</legend>${available.map((id) => `<label class="kbn-permission-option"><input type="checkbox" class="form-check-input" name="permission" value="${escapeHtml(id)}" ${role?.permissions.includes(id) ? "checked" : ""} /><span>${escapeHtml(catalog[id])}</span></label>`).join("")}</fieldset>`;
    })
    .join("");
}

function adminFeedback(text, tone = "success") {
  const message = document.getElementById("accountAdminMessage");
  message.className = `alert alert-${tone}`;
  message.textContent = text;
}
function clearAdminFeedback() {
  const message = document.getElementById("accountAdminMessage");
  message.className = "d-none";
  message.textContent = "";
}

function clearTemporaryPassword() {
  clearTimeout(accountState.passwordTimer);
  els.usersTempPasswordBox.replaceChildren();
  els.usersTempPasswordBox.classList.add("d-none");
}
function accountFormSnapshot(form) {
  return JSON.stringify([
    ...new FormData(form),
    ...Array.from(form.querySelectorAll("[data-override]"), (input) => [input.dataset.override, input.value])
  ]);
}

function initializeAccountAdministration() {
  const accountModal = document.getElementById("accountEditorModal");
  const accountForm = document.getElementById("accountEditorForm");
  modals.accountEditor = new bootstrap.Modal(accountModal);
  guardModalChanges(accountModal, modals.accountEditor, {
    hasChanges: () => accountState.accountFormBaseline != null &&
      accountState.accountFormBaseline !== accountFormSnapshot(accountForm),
    isPending: () => document.getElementById("accountEditorSave").disabled
  });
  modals.draftRecovery = new bootstrap.Modal(document.getElementById("draftRecoveryModal"));
  for (const [view, { button }] of Object.entries(administrationSections)) {
    document.getElementById(button).onclick = (event) => selectAdministrationSection(view, event.currentTarget);
  }
  document.getElementById("addAccountBtn").onclick = () => openAccountEditor();
  document.getElementById("addRoleBtn").onclick = () => openRoleEditor();
  document.getElementById("backToFlagBtn").onclick = backToFlag;
  document.getElementById("backToRolesBtn").onclick = backToRoles;
  document.getElementById("cancelRoleEditBtn").onclick = () => closeRoleEditor();
  document.getElementById("cancelRoleDeletionBtn").onclick = () => closeRoleEditor();
  document.getElementById("reviewRoleDeletionBtn").onclick = reviewRoleDeletion;
  document.getElementById("confirmRoleDeletionBtn").onclick = confirmRoleDeletion;
  document.getElementById("roleReplacement").onchange = () => {
    clearRoleDeletionPlan();
    updateRoleReplacement();
  };
  accountForm.onsubmit = saveAccountEditor;
  const roleEditor = document.getElementById("roleEditorForm");
  roleEditor.onsubmit = saveRoleEditor;
  roleEditor.addEventListener("input", ({ target }) => {
    if (["roleName", "permission", "flagGrant"].includes(target.name)) accountState.roleDirty = true;
  });
  document.getElementById("accountList").onclick = onAccountAction;
  document.getElementById("accountSearch").oninput = renderAccounts;
  document.getElementById("roleSearch").oninput = renderRoles;
  document.getElementById("roleList").onclick = (event) => {
    const button = event.target.closest("[data-select-role], [data-list-delete-role]");
    if (!button) return;
    const role = accountState.roles.find(({ id }) => id === (button.dataset.selectRole || button.dataset.listDeleteRole));
    if (!role || !openRoleDetails(role)) return;
    if (button.dataset.listDeleteRole) {
      openRoleDeletion(role, true);
    } else {
      const back = document.getElementById("backToRolesBtn");
      (back.getClientRects().length ? back : roleListButton(role.id))?.focus();
    }
  };
  document.getElementById("roleDetailsContent").onclick = (event) => {
    const role = selectedRole();
    if (!role) return;
    if (event.target.closest("[data-edit-role]")) openRoleEditor(role);
    if (event.target.closest("[data-delete-role]")) openRoleDeletion(role);
  };
  accountModal.addEventListener("hidden.bs.modal", () => {
    accountForm.reset();
    accountState.accountFormBaseline = null;
    els.usersOverlay.inert = false;
    if (accountState.open) {
      const trigger = accountState.accountEditorReturnId &&
        Array.from(document.querySelectorAll('[data-account-action="edit"]')).find((button) =>
          button.dataset.accountId === accountState.accountEditorReturnId);
      const create = document.getElementById("addAccountBtn");
      (trigger || (create.getClientRects().length ? create : document.getElementById("accountSearch"))).focus();
    }
    accountState.editingAccount = null;
    accountState.accountEditorReturnId = null;
  });
  document.getElementById("adminRecoveryBtn").onclick = openContentRecovery;
  document.getElementById("adminRecoveryBtn").classList.toggle("d-none", !canRecoverContentDrafts());
  document.getElementById("draftRecoveryModal").addEventListener("hidden.bs.modal", () => {
    els.adminOverlay.inert = false;
    if (recoveryTrigger?.isConnected) recoveryTrigger.focus();
    recoveryTrigger = null;
  });
  document.getElementById("draftRecoveryForm").onsubmit = reassignContentDraft;
}

async function openUsersOverlay() {
  if (accountState.open || !canOpenAdministration()) return;
  const initialView = currentUserHasPermission("accounts.manage") ? "accounts" : "flags";
  els.usersOverlay.classList.remove("d-none");
  accountState.open = true;
  syncOverlayScrollLock();
  showAdministrationSection(initialView);
  activateOverlayFocusTrap(els.usersOverlay, closeUsersOverlay);
  await refreshAdministrationSection();
}

function refreshAdministrationSection() {
  clearAdminFeedback();
  if (accountState.view === "flags") return refreshFlagManagement();
  if (accountState.flagContext) accountState.flagContext.verified = false;
  renderFlagContext();
  document.getElementById("accountList").replaceChildren();
  document.getElementById("roleList").replaceChildren();
  document.getElementById("roleDetailsContent").replaceChildren();
  document.getElementById("addAccountBtn").classList.add("d-none");
  document.getElementById("addRoleBtn").disabled = true;
  const status = accountState.view === "roles" ? "roleListStatus" : "accountListStatus";
  document.getElementById(status).textContent = "Loading administration...";
  return refreshUsersTable();
}

function renderFlagContext() {
  const flag = accountState.view === "flags" ? null : assignmentFlag();
  document.getElementById("flagAssignmentContext").classList.toggle("d-none", !flag);
  document.getElementById("assignmentFlagName").textContent = flag?.name || "";
}

function canInspectFlagAssignments(flag) {
  const user = authState.auth;
  return currentUserHasPermission("accounts.manage") && currentUserHasPermission("flags.manage") &&
    Boolean(user?.isOwner || user?.automaticFlagAccess || user?.flagIds?.includes(flag.id));
}

async function showFlagAssignments(flag, view, trigger) {
  if (!accountState.open || accountState.view !== "flags" || !canInspectFlagAssignments(flag)) return;
  accountState.flagContext = {
    id: flag.id,
    origin: trigger.dataset.flagAssignments,
    scroll: els.usersOverlay.querySelector(".app-overlay__body").scrollTop
  };
  selectAdministrationSection(view, document.getElementById(administrationSections[view].button), true);
}

async function backToFlag() {
  const context = accountState.flagContext;
  if (!context || !currentUserHasPermission("flags.manage") || !canLeaveRoleEditor()) return;
  await selectAdministrationSection("flags", document.getElementById("flagViewBtn"));
  if (!accountState.open || accountState.view !== "flags") return;
  const body = els.usersOverlay.querySelector(".app-overlay__body");
  body.scrollTop = context.scroll;
  const trigger = Array.from(body.querySelectorAll("[data-flag-assignments]")).find((button) =>
    button.dataset.flagAssignments === context.origin && button.dataset.flagId === context.id);
  (trigger || document.getElementById("flagSearch")).focus({ preventScroll: true });
}

function selectAdministrationSection(view, button, fromFlag = false) {
  if (!currentUserHasPermission(administrationSections[view].permission) || !canLeaveRoleEditor()) return;
  const changingDataSource = accountState.view === "flags" || view === "flags";
  clearTemporaryPassword();
  closeRoleEditor(false);
  accountState.rolePane = "list";
  renderRolePane();
  if (view === "flags" || !fromFlag && accountState.view === "flags") accountState.flagContext = null;
  if (view === "flags") administrationRequest++;
  showAdministrationSection(view);
  renderFlagContext();
  button.focus();
  if (changingDataSource) return refreshAdministrationSection();
}
function closeUsersOverlay() {
  if (!canLeaveRoleEditor()) return;
  els.usersOverlay.classList.add("d-none");
  deactivateOverlayFocusTrap(els.usersOverlay);
  accountState.open = false;
  accountState.flagContext = null;
  administrationRequest++;
  clearTemporaryPassword();
  closeRoleEditor(false);
  syncOverlayScrollLock();
}
async function refreshUsersTable(confirmedChange = "") {
  const request = ++administrationRequest;
  try {
    const result = await apiRequest("/api/management/users/");
    if (request !== administrationRequest) return false;
    if (!result.ok) throw new Error(result.message || "Unable to load administration.");
    accountState.accounts = [...(result.users || [])].sort(
      (a, b) => Number(b.isOwner) - Number(a.isOwner) || a.username.localeCompare(b.username)
    );
    accountState.roles = result.roles || [];
    accountState.permissionCatalog = result.permissions || {};
    accountState.flags = result.flags || [];
    accountState.sensitivePermissions = result.sensitivePermissions || [];
    accountState.capabilities = result.capabilities || {};
    if (accountState.flagContext) {
      accountState.flagContext.verified = true;
      if (!assignmentFlag()) accountState.flagContext = null;
    }
    renderFlagContext();
    document.getElementById("addAccountBtn").classList.toggle("d-none", !accountState.roles.some(canGrantRole));
    document.getElementById("addRoleBtn").disabled = false;
    renderAccounts();
    renderRoles();
    if (confirmedChange) adminFeedback(confirmedChange);
    return true;
  } catch (error) {
    if (request !== administrationRequest) return false;
    const status = confirmedChange ? "Use Refresh to reload administration." : "";
    Object.assign(accountState, { accounts: [], roles: [], flags: [], capabilities: {}, flagContext: null });
    renderFlagContext();
    document.getElementById("accountList").replaceChildren();
    document.getElementById("roleList").replaceChildren();
    document.getElementById("roleDetailsContent").replaceChildren();
    document.getElementById("addAccountBtn").classList.add("d-none");
    document.getElementById("addRoleBtn").disabled = true;
    document.getElementById("accountListStatus").textContent = status;
    document.getElementById("roleListStatus").textContent = status;
    adminFeedback(confirmedChange ? confirmedChange + " Could not load the latest data." :
      error.message || "Unable to load administration. Try Refresh.", confirmedChange ? "warning" : "danger");
    return false;
  }
}
function showAdministrationSection(view) {
  accountState.view = view;
  for (const [key, { button, panel, permission }] of Object.entries(administrationSections)) {
    const permitted = currentUserHasPermission(permission);
    const selected = permitted && key === view;
    const navigationButton = document.getElementById(button);
    navigationButton.classList.toggle("d-none", !permitted);
    navigationButton.classList.toggle("active", selected);
    if (selected) navigationButton.setAttribute("aria-current", "page");
    else navigationButton.removeAttribute("aria-current");
    document.getElementById(panel).classList.toggle("d-none", !selected);
  }
}
function openAccountEditor(user = null) {
  if (user ? !canManageAccount(user) : !currentUserHasPermission("accounts.manage")) return;
  accountState.editingAccount = user;
  accountState.accountEditorReturnId = user?.id;
  const form = document.getElementById("accountEditorForm");
  form.reset();
  form.elements.username.value = user?.username || "";
  const allowed = accountState.roles.filter(canGrantRole);
  const options = allowed.map((role) => new Option(role.name, role.id, false, role.id === (user?.role || "user")));
  // A delegate may manage the account's effective access while lacking
  // authority to assign its role to another account.
  if (user && !allowed.some(({ id }) => id === user.role)) {
    options.unshift(new Option(accountRoleName(user) + " (current assignment)", user.role, false, true));
  }
  form.elements.role.replaceChildren(...options);
  const flagOptions = document.getElementById("accountFlagOptions");
  flagOptions.innerHTML = accountState.flags.length ? `
    <label class="form-label mb-0" for="account-flag-filter">Find flags</label>
    <input id="account-flag-filter" type="search" class="form-control form-control-sm kbn-admin-search" data-flag-filter>
    ${showAllFlagsButton}
    <div class="kbn-account-table-wrap" tabindex="0" role="region" aria-label="Flag access table">
      <table class="table table-sm align-middle kbn-account-flag-table mb-0">
        <thead><tr><th scope="col">Flag</th><th scope="col">Inherited</th><th scope="col">Override</th><th scope="col">Effective access</th></tr></thead>
        <tbody>${accountState.flags.map((flag) => `<tr data-flag-id="${escapeHtml(flag.id)}" data-flag-option="${escapeHtml(flag.name.toLowerCase())}">
          <th scope="row" id="account-flag-${escapeHtml(flag.id)}">${escapeHtml(flag.name)}</th><td data-inherited-access></td>
          <td><select aria-label="Override for ${escapeHtml(flag.name)}" data-override="${escapeHtml(flag.id)}" class="form-select form-select-sm">
        ${["inherit", "allow", "deny"].map((choice) => `<option value="${choice}" ${(user?.flagOverrides?.[flag.id] || "inherit") === choice ? "selected" : ""}>${choice[0].toUpperCase() + choice.slice(1)}</option>`).join("")}
        </select></td><td data-flag-result></td></tr>`).join("")}</tbody>
      </table>
    </div><p class="small text-body-secondary mb-0 d-none" data-flag-no-matches>No matching flags.</p>`
    : '<p class="small text-body-secondary mb-0">No flags available.</p>';
  setupFlagFilter(flagOptions);
  flagOptions.onchange = updateFlagPreview;
  form.elements.role.onchange = updateFlagPreview;
  updateFlagPreview();
  document.getElementById("accountPasswordFields").classList.toggle("d-none", Boolean(user));
  form.elements.password.required = !user;
  form.elements.confirmPassword.required = !user;
  form.elements.password.disabled = Boolean(user);
  form.elements.confirmPassword.disabled = Boolean(user);
  document.getElementById("accountEditorTitle").textContent = user ? "Edit " + user.username : "Create account";
  document.getElementById("accountEditorSave").textContent = user ? "Save changes" : "Create account";
  document.getElementById("accountEditNotice").textContent = user
    ? "Saving changes signs this account out on all devices. Its content and preferences stay with the same account."
    : "The account can sign in with its initial password. Assigned role permissions are enforced by the server.";
  document.getElementById("accountEditorMessage").textContent = "";
  accountState.accountFormBaseline = accountFormSnapshot(form);
  els.usersOverlay.inert = true;
  const modal = document.getElementById("accountEditorModal");
  modal.addEventListener("shown.bs.modal", () => form.elements.username.focus(), { once: true });
  modals.accountEditor.show();
}
async function saveAccountEditor(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const message = document.getElementById("accountEditorMessage");
  const button = document.getElementById("accountEditorSave");
  const user = accountState.editingAccount;
  const trigger = document.activeElement;
  if (button.disabled) return;
  message.textContent = "";
  if (!user && form.elements.password.value !== form.elements.confirmPassword.value) {
    message.textContent = "Password confirmation does not match.";
    return;
  }
  if (user ? !canManageAccount(user) : !currentUserHasPermission("accounts.manage")) return;
  button.disabled = true;
  try {
    const body = {
      username: form.elements.username.value,
      role: form.elements.role.value
    };
    const role = accountState.roles.find((r) => r.id === body.role);
    body.flagOverrides = role?.id === "admin" ? {} : { ...user?.flagOverrides };
    if (role?.id !== "admin") {
      for (const input of form.querySelectorAll("[data-override]")) {
        if (input.value === "inherit") delete body.flagOverrides[input.dataset.override];
        else body.flagOverrides[input.dataset.override] = input.value;
      }
    }
    if ((!user || user.role !== body.role) && role?.permissions.some((p) => accountState.sensitivePermissions.includes(p))) {
      if (!await showApplicationDialog({
        title: `Assign ${role.name} to ${body.username}?`,
        message: "Backup archives may expose private content and account hashes. Audit retention can permanently remove historical events.",
        confirmLabel: "Assign role",
        tone: "warning",
        trigger
      })) {
        button.disabled = false;
        trigger?.focus();
        return;
      }
      body.confirmSensitiveDelegation = true;
    }
    if (user) body.id = user.id;
    else body.password = form.elements.password.value;
    const result = await apiRequest("/api/management/users/" + (user ? "update" : ""), {
      method: "POST",
      body: JSON.stringify(body)
    });
    if (!result.ok) {
      message.textContent = result.message || "Unable to save account.";
      return;
    }
    await refreshUsersTable(user ? "Account updated. Existing sessions have been signed out." : "Account created.");
    accountState.accountEditorReturnId = result.user?.id || accountState.accountEditorReturnId;
    accountState.accountFormBaseline = null;
    button.disabled = false;
    modals.accountEditor.hide();
  } catch {
    message.textContent = "Unable to save account. Check the connection and try again.";
  } finally {
    button.disabled = false;
  }
}
async function onAccountAction(event) {
  const button = event.target.closest("[data-account-action]");
  if (!button || button.disabled) return;
  const user = accountState.accounts.find((u) => u.id === button.dataset.accountId);
  if (!user || !canManageAccount(user)) return;
  const action = button.dataset.accountAction;
  if (action === "reset-password" && !canResetAccountPassword(user)) return;
  if (action === "edit") {
    openAccountEditor(user);
    return;
  }
  const confirmations = {
    delete: {
      title: "Delete account " + user.username + "?",
      message: "Sign-in access will be removed. Drafts, submissions and historical attribution are retained. This account cannot be re-enabled.",
      confirmLabel: "Delete account",
      tone: "danger"
    },
    "reset-password": {
      title: "Reset password for " + user.username + "?",
      message: "All current sessions will be signed out and a temporary password will replace the current password.",
      confirmLabel: "Reset password",
      tone: "warning"
    },
    toggle: user.disabled ? null : {
      title: "Disable " + user.username + "?",
      message: "All devices will be signed out. You can enable the account again later.",
      confirmLabel: "Disable account",
      tone: "warning"
    }
  };
  const confirmation = confirmations[action];
  if (confirmation && !await showApplicationDialog({ ...confirmation, trigger: button })) return;
  button.disabled = true;
  try {
    const result = await apiRequest("/api/management/users/" + (action === "toggle" ? "update" : action), {
      method: "POST",
      body: JSON.stringify({
        id: user.id,
        ...(action === "toggle" ? { disabled: !user.disabled } : action === "delete" ? { confirm: true } : {})
      })
    });
    if (!result.ok) {
      adminFeedback(result.message || "Unable to update account.", "danger");
      return;
    }
    clearTemporaryPassword();
    adminFeedback(
      action === "delete"
        ? "Account deleted. Content and attribution have been retained."
        : action === "reset-password"
          ? "Password reset. All current sessions have been signed out."
          : user.disabled
            ? "Account enabled. It can sign in again."
            : "Account disabled. All current sessions have been signed out."
    );
    if (result.credentialReissueRequired) adminFeedback(result.message, "warning");
    if (result.tempPassword) {
      const description = document.createElement("p");
      description.textContent = `Temporary password for ${result.username}. It expires in 15 minutes and must be changed after sign-in.`;
      const secret = document.createElement("code");
      secret.textContent = result.tempPassword;
      secret.className = "kbn-temporary-password";
      const dismiss = buildButton(
        "Dismiss temporary password",
        "btn btn-outline-secondary btn-sm",
        clearTemporaryPassword
      );
      els.usersTempPasswordBox.replaceChildren(description, secret, dismiss);
      els.usersTempPasswordBox.classList.remove("d-none");
      accountState.passwordTimer = setTimeout(clearTemporaryPassword, 15 * 60 * 1000);
    }
    await refreshUsersTable();
    document.getElementById("accountsHeading").focus();
  } catch {
    adminFeedback("Unable to update account. Check the connection and refresh before retrying.", "danger");
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}
function closeRoleEditor(restoreFocus = true) {
  const focus = accountState.roleReturnFocus;
  const pane = accountState.roleReturnPane;
  if (accountState.roleMode === "delete") clearRoleDeletionPlan();
  accountState.roleMode = null;
  accountState.roleDirty = false;
  accountState.editingRole = null;
  accountState.roleDeletionId = null;
  accountState.roleReturnFocus = null;
  accountState.roleReturnPane = null;
  if (pane) accountState.rolePane = pane;
  renderRolePane();
  if (restoreFocus && accountState.open) {
    if (pane === "list") els.usersOverlay.querySelector(".app-overlay__body").scrollTop = accountState.roleListScroll || 0;
    focus?.()?.focus({ preventScroll: pane === "list" });
  }
}

function openRoleEditor(role = null) {
  if (!canLeaveRoleEditor() || (role ? !canEditRole(role) : !currentUserHasPermission("accounts.manage"))) return;
  accountState.roleReturnPane = accountState.rolePane || "list";
  accountState.roleReturnFocus = () => role
    ? document.querySelector("#roleDetailsContent [data-edit-role]") : document.getElementById("addRoleBtn");
  accountState.roleMode = "edit";
  accountState.roleDirty = false;
  accountState.rolePane = "detail";
  accountState.editingRole = role;
  accountState.newRoleId = role?.id || `role_${crypto.randomUUID()}`;
  const form = document.getElementById("roleEditorForm");
  const builtIn = role?.id === "user";
  form.reset();
  form.elements.roleName.value = role?.name || "";
  form.elements.roleName.readOnly = builtIn;
  document.getElementById("roleNameField").classList.toggle("d-none", builtIn);
  document.getElementById("rolePermissions").innerHTML = role && !builtIn ? permissionGroupsMarkup(role) : "";
  const flags = document.getElementById("roleFlags");
  const options = document.getElementById("roleFlagOptions");
  flags.classList.toggle("d-none", !role);
  options.innerHTML = role ? flagOptionsMarkup("role", (flag) =>
    `<label><input type="checkbox" class="form-check-input me-2" name="flagGrant" value="${escapeHtml(flag.id)}" ${role.flagGrants?.includes(flag.id) ? "checked" : ""}>${escapeHtml(flag.name)}</label>`) : "";
  setupFlagFilter(options);
  document.getElementById("roleEditorHeading").textContent = role ? `Edit ${role.name}` : "Create role";
  document.getElementById("roleEditorNote").textContent =
    !role ? "New roles start with no permissions or flag grants." :
      builtIn ? "User has no functional permissions. Saving flag grants signs affected accounts out." :
        "Saving permissions and flag grants signs affected accounts out.";
  document.getElementById("roleEditorMessage").textContent = "";
  renderRolePane();
  const focus = builtIn ? options.querySelector("input") || document.getElementById("cancelRoleEditBtn") : form.elements.roleName;
  focus.focus();
}
function clearRoleDeletionPlan() {
  accountState.roleDeletionPlan = null;
  accountState.roleDeletionRequest = (accountState.roleDeletionRequest || 0) + 1;
  document.getElementById("confirmRoleDeletionBtn").classList.add("d-none");
  document.getElementById("roleDeletionImpact").replaceChildren();
}

function updateRoleReplacement() {
  const select = document.getElementById("roleReplacement");
  const needsReplacement = !document.getElementById("roleReplacementWrap").classList.contains("d-none");
  const help = document.getElementById("roleReplacementHelp");
  document.getElementById("reviewRoleDeletionBtn").disabled = needsReplacement && !select.value;
  help.textContent = select.options.length <= 1 ? "No eligible replacement role is available." :
    "Choose a replacement to review changes to each account’s access.";
}

function openRoleDeletion(role, fromList = false, preferredReplacement = "") {
  if (!canLeaveRoleEditor() || !accountState.capabilities?.roles?.[role.id]?.delete) return;
  accountState.roleMode = "delete";
  accountState.roleDeletionId = role.id;
  accountState.roleReturnPane = fromList ? "list" : "detail";
  accountState.roleReturnFocus = () => fromList ? roleListButton(role.id, "listDeleteRole")
    : document.querySelector("#roleDetailsContent [data-delete-role]");
  accountState.rolePane = "detail";
  clearRoleDeletionPlan();
  const assigned = accountState.accounts.filter((account) => account.role === role.id);
  const select = document.getElementById("roleReplacement");
  const hasOverrides = assigned.some((account) => Object.keys(account.flagOverrides || {}).length);
  const eligible = accountState.roles.filter((item) => item.id !== role.id && canGrantRole(item) &&
    (item.id !== "admin" || !hasOverrides));
  select.replaceChildren(new Option("Choose a role", ""), ...eligible.map((item) => new Option(item.name, item.id)));
  if (eligible.some((item) => item.id === preferredReplacement)) select.value = preferredReplacement;
  document.getElementById("roleReplacementWrap").classList.toggle("d-none", !assigned.length);
  const review = document.getElementById("reviewRoleDeletionBtn");
  updateRoleReplacement();
  review.textContent = assigned.length ? "Review reassignment" : "Review deletion";
  document.getElementById("roleDeletionHeading").textContent = "Delete " + role.name + "?";
  renderRolePane();
  (assigned.length ? select : review).focus();
}

async function reviewRoleDeletion(event) {
  const button = event.currentTarget;
  const id = accountState.roleDeletionId;
  if (accountState.roleMode !== "delete" || accountState.roleOperationPending || button.disabled) return;
  const replacementId = document.getElementById("roleReplacement").value;
  const impact = document.getElementById("roleDeletionImpact");
  clearRoleDeletionPlan();
  const request = accountState.roleDeletionRequest;
  button.disabled = true;
  impact.textContent = "Checking affected accounts…";
  try {
    const result = await apiRequest("/api/management/roles/delete-plan", {
      method: "POST", body: JSON.stringify({ id, replacementId })
    });
    if (accountState.roleDeletionRequest !== request || accountState.roleMode !== "delete") return;
    if (!result.ok) {
      impact.textContent = result.message || "Unable to review deletion.";
      return;
    }
    accountState.roleDeletionPlan = { id, replacementId, version: result.version, sensitive: result.sensitive };
    const replacement = accountState.roles.find(({ id }) => id === replacementId);
    impact.textContent = result.changes.length
      ? `Reassign ${result.changes.length} ${result.changes.length === 1 ? "account" : "accounts"} to ${replacement?.name || "the replacement role"}. Affected accounts must sign in again.`
      : "No accounts use this role.";
    const changes = document.createElement("ul");
    changes.className = "mt-2 mb-0";
    for (const change of result.changes) {
      const row = document.createElement("li");
      const account = accountState.accounts.find((item) => item.id === change.id);
      const labels = (values) => values.map((value) => accountState.permissionCatalog[value] ||
        accountState.flags?.find((flag) => flag.id === value)?.name || "Flag").join(", ");
      const gains = labels([...change.gainedPermissions, ...change.gainedFlags]);
      const losses = labels([...change.lostPermissions, ...change.lostFlags]);
      const details = [gains && ("Gains " + gains), losses && ("Loses " + losses),
        change.automaticFlagAccess && "Automatic access to every flag"].filter(Boolean);
      row.className = "small mb-1";
      row.textContent = `${account?.username || "Account"} · ${details.join(". ") || "Same effective access"}`;
      changes.append(row);
    }
    if (changes.children.length) impact.append(changes);
    const confirm = document.getElementById("confirmRoleDeletionBtn");
    confirm.textContent = result.changes.length ? "Delete role and reassign accounts" : "Delete role";
    confirm.classList.remove("d-none");
  } catch {
    if (accountState.roleDeletionRequest === request) impact.textContent = "Unable to review deletion. Try again.";
  } finally {
    if (accountState.roleDeletionRequest === request) {
      button.disabled = false;
      if (document.activeElement === document.body) button.focus();
    }
  }
}

async function confirmRoleDeletion(event) {
  const plan = accountState.roleDeletionPlan;
  const button = event.currentTarget;
  if (accountState.roleMode !== "delete" || accountState.roleOperationPending || !plan) return;
  const heading = document.getElementById("roleDeletionHeading");
  const review = document.getElementById("reviewRoleDeletionBtn");
  accountState.roleOperationPending = true;
  const controls = [
    button,
    document.getElementById("cancelRoleDeletionBtn"),
    document.getElementById("roleReplacement"),
    review
  ].filter((control) => !control.disabled);
  try {
    if (plan.sensitive && !await showApplicationDialog({
      title: "Assign sensitive permissions?",
      message: "The accounts listed in the deletion review will receive the sensitive permissions of the replacement role.",
      confirmLabel: "Delete role and reassign accounts",
      tone: "danger",
      trigger: button
    })) return;
    if (accountState.roleDeletionPlan !== plan) return;
    heading.focus();
    controls.forEach((control) => { control.disabled = true; });
    const result = await apiRequest("/api/management/roles/delete", {
      method: "POST", body: JSON.stringify({ ...plan, confirmSensitiveDelegation: plan.sensitive })
    });
    if (!result.ok) {
      clearRoleDeletionPlan();
      const fromList = accountState.roleReturnPane === "list";
      if (result._status === 409) {
        const refreshed = await refreshUsersTable();
        const role = selectedRole();
        accountState.roleOperationPending = false;
        if (refreshed && role?.id === plan.id && accountState.capabilities?.roles?.[plan.id]?.delete) {
          openRoleDeletion(role, fromList, plan.replacementId);
        } else {
          closeRoleEditor(false);
          els.usersRefreshBtn.focus();
          adminFeedback("Role deletion is unavailable. Refresh administration to check the current roles.", "warning");
          return;
        }
      }
      document.getElementById("roleDeletionImpact").textContent = result.message || "Unable to delete the role.";
      return;
    }
    closeRoleEditor(false);
    accountState.rolePane = "list";
    document.getElementById("roleDetailsContent").replaceChildren();
    renderRolePane();
    els.usersRefreshBtn.focus();
    const refreshed = await refreshUsersTable("Role deleted.");
    (refreshed ? document.getElementById("roleSearch") : els.usersRefreshBtn).focus();
  } catch {
    document.getElementById("roleDeletionImpact").textContent = "Unable to confirm deletion. Refresh before trying again.";
  } finally {
    accountState.roleOperationPending = false;
    controls.forEach((control) => { control.disabled = false; });
    if (accountState.roleMode === "delete") updateRoleReplacement();
    if (document.activeElement === heading) (accountState.roleDeletionPlan ? button : review).focus();
  }
}

async function saveRoleEditor(event) {
  event.preventDefault();
  const form = event.currentTarget,
    role = accountState.editingRole;
  if (accountState.roleMode !== "edit" || accountState.roleOperationPending ||
      (role ? !canEditRole(role) : !currentUserHasPermission("accounts.manage"))) return;
  const message = document.getElementById("roleEditorMessage");
  const heading = document.getElementById("roleEditorHeading");
  const trigger = document.activeElement;
  accountState.roleOperationPending = true;
  const controls = Array.from(form.elements).filter((control) => !control.disabled);
  message.textContent = "";
  try {
    const permissions = Array.from(form.querySelectorAll('input[name="permission"]:checked')).map(
      (input) => input.value
    );
    const sensitive = permissions.some((p) => accountState.sensitivePermissions.includes(p));
    if (sensitive && !await showApplicationDialog({
      title: `Delegate sensitive permissions for ${form.elements.roleName.value}?`,
      message: "Backup access may disclose private content, account hashes and configuration. Shortening audit retention permanently removes older events. Only Owner can change or assign this role.",
      confirmLabel: "Save sensitive role",
      tone: "warning",
      trigger
    })) return;
    heading.focus();
    controls.forEach((control) => { control.disabled = true; });
    const result = await apiRequest("/api/management/roles/", {
      method: "POST",
      body: JSON.stringify({
        id: role?.id || accountState.newRoleId,
        name: form.elements.roleName.value,
        permissions, flagGrants: Array.from(form.querySelectorAll('input[name="flagGrant"]:checked'), (input) => input.value),
        confirmSensitiveDelegation: sensitive
      })
    });
    if (!result.ok) {
      message.textContent = result.message || "Unable to save role.";
      return;
    }
    const savedId = role?.id || accountState.newRoleId;
    closeRoleEditor(false);
    accountState.selectedRoleId = savedId;
    accountState.rolePane = "detail";
    document.getElementById("roleDetailsContent").replaceChildren();
    renderRolePane();
    els.usersRefreshBtn.focus();
    const refreshed = await refreshUsersTable("Role saved. Affected accounts must sign in again.");
    const back = document.getElementById("backToRolesBtn");
    const edit = document.querySelector("#roleDetailsContent [data-edit-role]");
    (refreshed ? (back.getClientRects().length ? back : edit || els.usersRefreshBtn) : els.usersRefreshBtn).focus();
  } catch {
    message.textContent = "Unable to save role. Check the connection and try again.";
  } finally {
    accountState.roleOperationPending = false;
    controls.forEach((control) => { control.disabled = false; });
    if (document.activeElement === heading) trigger?.focus();
  }
}

async function openContentRecovery(event) {
  if (!canRecoverContentDrafts()) return;
  recoveryTrigger = event?.currentTarget || document.activeElement;
  if (isTreeOpen()) els.adminOverlay.inert = true;
  modals.draftRecovery.show();
  await refreshRecoverableDrafts();
}
async function refreshRecoverableDrafts() {
  const form = document.getElementById("draftRecoveryForm"),
    message = document.getElementById("draftRecoveryMessage");
  form.classList.add("d-none");
  message.className = "text-secondary";
  message.textContent = "Loading drafts…";
  try {
    const result = await apiRequest("/api/admin/drafts");
    if (!result.ok) throw new Error(result.message || "Unable to load retained drafts.");
    const drafts = result.drafts || [];
    form.elements.path.replaceChildren(...drafts.map((draft) => new Option(
      `${draft.path} — ${draft.ownerLabel}` +
      (draft.originalOwner !== draft.owner ? ` (originally ${draft.originalOwnerLabel})` : ""), draft.path)));
    for (const [index, draft] of drafts.entries()) {
      form.elements.path.options[index].dataset.planVersion = draft.planVersion;
    }
    form.classList.toggle("d-none", drafts.length === 0);
    function updateRecipients() {
      const editors = drafts.find((draft) => draft.path === form.elements.path.value)?.editors || [];
      const prompt = new Option("Choose an editor", "", true, true);
      prompt.disabled = true;
      form.elements.ownerId.replaceChildren(prompt, ...editors.map((user) => new Option(user.username, user.id)));
      document.getElementById("draftRecoverySubmit").disabled = true;
      message.className = "text-secondary";
      message.textContent = drafts.length === 0
        ? "No retained drafts need recovery."
        : editors.length === 0 ? "No eligible editor can receive this draft." : "";
    }
    form.elements.path.onchange = updateRecipients;
    form.elements.ownerId.onchange = () => {
      document.getElementById("draftRecoverySubmit").disabled = !form.elements.ownerId.value;
    };
    updateRecipients();
  } catch (error) {
    form.classList.add("d-none");
    message.className = "text-danger";
    message.textContent =
      error.message || "Unable to load retained drafts. Reopen content recovery to try again.";
  }
}
async function reassignContentDraft(event) {
  event.preventDefault();
  if (!canRecoverContentDrafts()) return;
  const form = event.currentTarget,
    button = document.getElementById("draftRecoverySubmit");
  const message = document.getElementById("draftRecoveryMessage");
  button.disabled = true;
  try {
    const result = await apiRequest("/api/admin/drafts/reassign", {
      method: "POST",
      body: JSON.stringify({ path: form.elements.path.value, ownerId: form.elements.ownerId.value,
        planVersion: form.elements.path.selectedOptions[0]?.dataset.planVersion })
    });
    if (!result.ok) {
      if ([403, 404, 409].includes(result._status)) await refreshRecoverableDrafts();
      message.className = "text-danger";
      message.textContent = result.message || "Unable to reassign draft.";
      return;
    }
    await refreshRecoverableDrafts();
    message.className = "text-success";
    message.textContent = "Draft reassigned. Original authorship and content are retained.";
  } catch {
    message.className = "text-danger";
    message.textContent = "Unable to reassign draft. Check the connection and refresh before retrying.";
  } finally {
    button.disabled = !form.elements.ownerId.value;
  }
}

function bindAccounts() {
  initializeAccountAdministration();
  els.usersCloseBtn.addEventListener("click", closeUsersOverlay);
  els.usersRefreshBtn.addEventListener("click", () => {
    if (!canLeaveRoleEditor()) return;
    closeRoleEditor(false);
    return refreshAdministrationSection();
  });
}

export {
  accountCardMarkup,
  accountState,
  bindAccounts,
  canInspectFlagAssignments,
  canOpenAdministration,
  canRecoverContentDrafts,
  isAccountsOpen,
  openContentRecovery,
  openUsersOverlay,
  permissionGroupsMarkup,
  roleDetailsMarkup,
  showFlagAssignments
};
