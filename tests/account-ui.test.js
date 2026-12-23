const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { parseDocument, DomUtils } = require("htmlparser2");
const { PERMISSIONS } = require("../server/services/permissions");

// Each test uses the real module graph and a fresh set of fixture values.
const nodes = new Map();
function createNode() {
  const classes = new Set();
  return {
    classList: {
      toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); }
    },
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    children: [],
    get options() { return this.children; },
    addEventListener() {},
    append(...children) { this.children.push(...children); },
    setAttribute() {},
    removeAttribute() {},
    querySelector() { return null; },
    focus() {},
    textContent: ""
  };
}

async function browserContext(responses = {}) {
  globalThis.document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, createNode());
      return nodes.get(id);
    },
    documentElement: createNode(),
    createElement: createNode,
    addEventListener() {},
    querySelectorAll() { return []; }
  };
  let reloads = 0;
  globalThis.window = {
    addEventListener() {},
    dispatchEvent() {},
    setInterval() {},
    clearInterval() {},
    location: { href: "http://example.test/", search: "", reload() { reloads += 1; } },
    history: { replaceState() {}, pushState() {} }
  };
  globalThis.document.body = { replaceChildren() {} };
  globalThis.location = globalThis.window.location;
  globalThis.history = globalThis.window.history;

  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url);
    const response = responses[url] || {
      "/api/ui/settings": { body: { ok: true } },
      "/api/ui/preferences/display": { body: { ok: true } },
      "/api/topics": { body: { ok: true, topics: [] } },
      "/api/public/stats": { body: { ok: true, solutionCount: 0 } },
      "/public/data/bootstrap-icons.json": { body: [] }
    }[url];
    if (response instanceof Error) throw response;
    assert.ok(response, "Unexpected browser request: " + url);
    return Response.json(response.body, { status: response.status || 200 });
  };

  const { boot } = await import("../app.js");
  const session = await import("../public/js/session.mjs");
  const accounts = await import("../public/js/account-admin.mjs");
  const { displayPreferences, loadUiSettings, onSettingsSubmit } = await import("../public/js/settings.mjs");
  Object.assign(session.authState, { auth: null, browserContext: null, authMode: "optional", startupMode: "loading", accountDirectory: [] });
  for (const key of Object.keys(accounts.accountState)) delete accounts.accountState[key];
  accounts.accountState.open = false;
  return { boot, ...session, ...accounts, displayPreferences, loadUiSettings, onSettingsSubmit, nodes, requests, reloads: () => reloads };
}
const elements = (markup, predicate) => DomUtils.findAll(predicate, parseDocument(markup).children);
const visibleText = (markup) => DomUtils.textContent(parseDocument(markup));

test("review results and audit pagination use polite status regions", async () => {
  const html = await fs.readFile(path.join(__dirname, "..", "index.html"), "utf8");
  for (const id of ["reviewQueueSummary", "auditPaginationLabel"]) {
    const [status] = elements(html, (node) => node.attribs?.id === id);
    assert.equal(status.attribs.role, "status");
  }
});

test("unsaved editor changes use a native dialog with a named description and safe initial focus", async () => {
  const html = await fs.readFile(path.join(__dirname, "..", "index.html"), "utf8");
  const [dialog] = elements(html, (node) => node.attribs?.id === "unsavedModal");
  assert.equal(dialog.name, "dialog");
  assert.equal(dialog.attribs["aria-describedby"], "unsavedDescription");
  assert.ok(DomUtils.findOne((node) => node.attribs?.id === "unsavedDescription", dialog.children));
  const cancel = DomUtils.findOne((node) => node.attribs?.id === "unsavedCancelBtn", dialog.children);
  assert.ok(Object.hasOwn(cancel.attribs, "autofocus"));
});
const tag = (markup, name) => elements(markup, (node) => node.name === name);
const owner = {
  id: "owner-id",
  username: "owner",
  role: "admin",
  isOwner: true,
  permissions: Object.keys(PERMISSIONS)
};
const account = {
  id: "u_12345678-1234-1234-1234-123456789abc",
  username: "alice",
  displayName: "alice",
  role: "user",
  permissions: [],
  disabled: false
};

test("temporary-password startup reaches only password change after successful authentication", async () => {
  const { boot, authState, currentUserHasPermission, nodes, requests } = await browserContext({
    "/api/setup/status": { body: { ok: true, needsSetup: false } },
    "/api/auth/me": {
      body: { ok: true, authMode: "required", user: { ...account, mustChangePassword: true } }
    }
  });
  await boot();
  assert.equal(authState.startupMode, "password-change");
  assert.equal(nodes.get("passwordChangeAccount").textContent, "alice");
  assert.deepEqual(requests, ["/api/setup/status", "/api/auth/me"]);
  assert.equal(currentUserHasPermission("accounts.manage"), false);
});

test("failed or malformed installation checks never start Owner setup", async () => {
  for (const response of [
    { status: 403, body: { ok: false, mustChangePassword: true } },
    { status: 401, body: { ok: false } },
    { status: 500, body: { ok: false } },
    { body: { ok: true } },
    { body: { ok: true, needsSetup: "true" } },
    new Error("offline")
  ]) {
    const { boot, authState, requests } = await browserContext({ "/api/setup/status": response });
    await boot();
    assert.equal(authState.startupMode, "error");
    assert.deepEqual(requests, ["/api/setup/status"]);
  }
});

test("reopening during a restore restart explains how to reconnect", async () => {
  const { boot, authState } = await browserContext({ "/api/setup/status": { status: 503, body: { ok: false } } });
  window.sessionStorage = { getItem: (key) => key === "kbn.restore-sign-in" ? "1" : null };
  await boot();
  assert.equal(authState.startupMode, "error");
  assert.match(nodes.get("startupErrorMessage").textContent, /restarting after restore.*check Backup Manager History/);
});

test("only explicit first-run status starts setup; existing and expired sessions retain configured state", async () => {
  const firstRun = await browserContext({ "/api/setup/status": { body: { ok: true, needsSetup: true } } });
  await firstRun.boot();
  assert.equal(firstRun.authState.startupMode, "setup");
  for (const user of [owner, null]) {
    const { boot, authState } = await browserContext({
      "/api/setup/status": { body: { ok: true, needsSetup: false } },
      "/api/accounts/directory": { body: { ok: true, accounts: [] } },
      "/api/auth/me": { body: user ? { ok: true, user, authMode: "required" } : { ok: false, authMode: "required" } }
    });
    await boot();
    assert.equal(authState.startupMode, "app");
  }
});

test("Owner cards use a designation, plain identity text, and no unavailable account controls", async () => {
  const { authState, accountState, accountCardMarkup } = await browserContext();
  authState.auth = owner;
  const row = { ...owner, displayName: owner.username };
  accountState.roles = [{ id: "admin", name: "Admin", permissions: [] }];
  const markup = accountCardMarkup(row);
  assert.equal(tag(markup, "h4")[0].children[0].data, "owner");
  assert.equal(visibleText(markup).match(/owner/g).length, 1);
  assert.match(visibleText(markup), /Role:\s*Owner/);
  assert.match(visibleText(markup), /Automatic access to every flag/);
  assert.doesNotMatch(visibleText(markup), /Protected|Admin|owner-id|Active/);
  assert.equal(tag(markup, "input").length, 0);
  assert.equal(tag(markup, "select").length, 0);
  assert.equal(tag(markup, "button").length, 0);
});

test("ordinary account actions follow active/disabled states and administrator authority without visible UUIDs", async () => {
  const { authState, accountState, accountCardMarkup } = await browserContext();
  authState.auth = owner;
  let row = account;
  accountState.roles = [{ id: "user", name: "User", permissions: [] }];
  let markup = accountCardMarkup(row);
  assert.equal(visibleText(markup).match(/alice/g).length, 1);
  assert.doesNotMatch(visibleText(markup), /u_12345678/);
  assert.deepEqual(
    tag(markup, "button").map((node) => DomUtils.textContent(node)),
    ["Edit", "Reset password", "Disable account", "Delete account"]
  );
  assert.equal(tag(markup, "input").length, 0);
  row = { ...account, disabled: true };
  markup = accountCardMarkup(row);
  assert.match(visibleText(markup), /Disabled/);
  assert.doesNotMatch(visibleText(markup), /Reset password|Disable account/);
  assert.match(visibleText(markup), /Enable account/);
  authState.auth = { ...owner, id: account.id, isOwner: false };
  assert.equal(tag(accountCardMarkup(row), "button").length, 0);
  authState.auth = { ...account, id: "ordinary-user" };
  assert.equal(tag(accountCardMarkup(row), "button").length, 0);
});

test("role views distinguish built-in/custom roles, group grantable permissions, and escape identity markup", async () => {
  const { authState, accountState, accountCardMarkup, roleDetailsMarkup, permissionGroupsMarkup } = await browserContext();
  accountState.permissionCatalog = PERMISSIONS;
  authState.auth = { id: "manager", role: "limited", permissions: ["accounts.manage", "content.manage"] };
  const groups = permissionGroupsMarkup(null);
  assert.equal(tag(groups, "fieldset").length, 2);
  assert.deepEqual(
    tag(groups, "input")
      .map((node) => node.attribs.value)
      .sort(),
    ["accounts.manage", "content.manage"]
  );
  assert.match(
    roleDetailsMarkup({id:'user',name:'User',permissions:[]}),
    /Built-in role/
  );
  const custom = roleDetailsMarkup({ id: "custom", name: "Custom", permissions: ["content.manage"] });
  assert.match(custom, /Custom role/);
  const permissions = tag(custom, "li");
  assert.equal(permissions.length, Object.keys(PERMISSIONS).length);
  const lines = permissions.map((item) => DomUtils.textContent(item));
  assert.ok(lines.includes(PERMISSIONS["content.manage"] + "Granted"));
  assert.ok(lines.includes(PERMISSIONS["accounts.manage"] + "Not granted"));
  assert.equal(
    tag(
      roleDetailsMarkup({id:'limited',name:'My role',permissions:['accounts.manage']}),
      "button"
    ).length,
    0
  );
  authState.auth = owner;
  const row = { ...account, displayName: '<img src=x onerror="alert(1)">' };
  const markup = accountCardMarkup(row);
  assert.equal(tag(markup, "img").length, 0);
  assert.doesNotMatch(visibleText(markup), /<img|Display name/);
});

test("recovery belongs to content administration; edit and password forms have accessible labels", async () => {
  const html = await fs.readFile(path.join(__dirname, "..", "index.html"), "utf8");
  const dom = parseDocument(html);
  const byId = (id) => DomUtils.findOne((node) => node.attribs?.id === id, dom.children, true);
  const workspace = byId("usersOverlay");
  assert.equal(
    DomUtils.findOne((node) => node.attribs?.id === "draftRecoveryForm", workspace.children, true),
    null
  );
  assert.ok(
    DomUtils.findOne((node) => node.attribs?.id === "adminRecoveryBtn", byId("adminOverlay").children, true)
  );
  for (const form of ["accountEditorForm", "passwordChangeForm", "draftRecoveryForm"]) {
    for (const field of DomUtils.findAll(
      (node) => ["input", "select"].includes(node.name),
      byId(form).children
    )) {
      assert.ok(field.attribs.id);
      assert.ok(
        DomUtils.findOne(
          (node) => node.name === "label" && node.attribs.for === field.attribs.id,
          dom.children,
          true
        )
      );
    }
  }
  const usernamePattern = new RegExp(`^(?:${byId("accountUsername").attribs.pattern})$`, "v");
  assert.equal(usernamePattern.test("uat_user-name@example.com"), true);
  assert.equal(usernamePattern.test("invalid user"), false);
});

test("the navigation shows standalone recovery for a recovery-only account", async () => {
  const { boot, nodes } = await browserContext({
    "/api/setup/status": { body: { ok: true, needsSetup: false } },
    "/api/auth/me": { body: { ok: true, authMode: "required", user: { ...account, permissions: ["drafts.recover"] } } }
  });
  const nav = nodes.get("navActions");
  nav.children.length = 0;
  await boot();
  assert.ok(nav.children.some(({ textContent }) => textContent === "Content recovery"));
  assert.ok(nav.children.every(({ textContent }) => textContent !== "Edit"));
});


test("delegated account actions consume server scope decisions; usernames are consistent",async()=>{
  const { authState, accountState, accountCardMarkup, identityLabel } = await browserContext();
  authState.auth = { ...owner, isOwner: false, id: "manager" };
  const row = account;
  accountState.roles = [{ id: "user", name: "User" }];
  assert.equal(tag(accountCardMarkup(row),"button").length,0);
  accountState.capabilities = { accounts: { [row.id]: { manage: true, resetPassword: false } } };
  const markup=accountCardMarkup({...row,displayName:'Old name'});
  assert.ok(tag(markup, "button").some((node) => node.attribs["data-account-action"] === "edit"));
  assert.doesNotMatch(visibleText(markup),/Reset password|Old name/);
  authState.accountDirectory = [{ ...row, deletedAt: "2026-01-01" }];
  assert.equal(identityLabel(row.id),"alice (deleted account)");
});

test("account summaries and role details disclose only flag names and overrides already in scope", async () => {
  const { authState, accountState, accountCardMarkup, roleDetailsMarkup } = await browserContext();
  authState.auth = { id: "manager", role: "scoped", permissions: ["accounts.manage"] };
  const role = {
    id: "user", name: "User", permissions: ["backups.manage"], effectivePermissions: [], flagGrants: ["public", "restricted"]
  };
  accountState.roles = [role];
  accountState.accounts = [account];
  accountState.flags = [{ id: "public", name: "Team guides" }];
  const profile = accountCardMarkup({ ...account, flagOverrides: { public: "allow", restricted: "deny" } });
  assert.match(visibleText(profile), /1 allowed/);
  assert.doesNotMatch(visibleText(profile), /denied|restricted/);
  accountState.permissionCatalog = PERMISSIONS;
  const details = roleDetailsMarkup(role);
  assert.match(visibleText(details), /Team guides/);
  assert.doesNotMatch(visibleText(details), /alice|assigned accounts/i);
  assert.ok(tag(details, "li").map((item) => DomUtils.textContent(item)).includes(PERMISSIONS["backups.manage"] + "Not granted"));
  assert.doesNotMatch(details, /restricted|backups\.manage|data-edit-role|data-delete-role/);
});

test("related flag assignment views require both capabilities and expose only the selected flag", async () => {
  const { authState, accountState, canInspectFlagAssignments, accountCardMarkup, roleDetailsMarkup } = await browserContext();
  const flag = { id: "primary", name: "Workshop" };
  authState.auth = { ...account, permissions: ["flags.manage"] };
  assert.equal(canInspectFlagAssignments(flag), false);
  authState.auth.permissions.push("accounts.manage");
  authState.auth.flagIds = ["another-flag"];
  assert.equal(canInspectFlagAssignments(flag), false);
  authState.auth.flagIds.push(flag.id);
  assert.equal(canInspectFlagAssignments(flag), true);

  const role = { id: "user", name: "User", permissions: [], flagGrants: [flag.id, "another-flag"] };
  Object.assign(accountState, {
    roles: [role],
    flags: [flag, { id: "another-flag", name: "Other workspace" }],
    flagContext: { id: flag.id, verified: true }
  });
  const row = accountCardMarkup({ ...account, flagOverrides: { [flag.id]: "deny", "another-flag": "allow" } });
  assert.match(visibleText(row), /Role grant: Granted.*Override: deny.*Denied by override/);
  const details = visibleText(roleDetailsMarkup(role));
  assert.match(details, /Workshop · Granted/);
  assert.doesNotMatch(details, /Other workspace/);
});

test("flag contrast loads the browser override for readers and the instance defaults for settings managers", async () => {
  const { authState, displayPreferences, loadUiSettings } = await browserContext({
    "/api/ui/settings": { body: { ok: true, uiSettings: { autoContrastFlagBackground: true, autoContrastStrictness: 5.2 } } }
  });
  const browser = new Map([["kbn.ui.autoContrastFlagBackground", "false"], ["kbn.ui.autoContrastStrictness", "3.7"]]);
  window.localStorage = { getItem: (key) => browser.get(key) ?? null, setItem: (key, value) => browser.set(key, value) };
  authState.auth = account;
  await loadUiSettings();
  assert.equal(displayPreferences.autoContrastFlagBackground, false);
  assert.equal(displayPreferences.autoContrastStrictness, 3.7);
  authState.auth = { ...owner, isOwner: false, permissions: ["settings.manage"] };
  await loadUiSettings();
  assert.equal(displayPreferences.autoContrastFlagBackground, true);
  assert.equal(displayPreferences.autoContrastStrictness, 5.2);
  assert.equal(browser.get("kbn.ui.autoContrastStrictness"), "3.7");
});


test("independent settings and username editing are not nested behind restriction administration",async()=>{
  const dom=parseDocument(await fs.readFile(path.join(__dirname,"..","index.html"),"utf8"));
  const byId=id=>DomUtils.findOne(node=>node.attribs?.id===id,dom.children,true);
  const contains = (parent, id) => Boolean(DomUtils.findOne(node => node.attribs?.id === id, byId(parent).children, true));
  assert.ok(contains("usersOverlay", "flagManagementPanel"));
  assert.ok(contains("flagManagementPanel", "settingsFlagsList"));
  assert.equal(contains("settingsModal", "flagManagementPanel"), false);
  for (const id of ["settingsApprovalsSection", "settingsAppearanceSection"]) {
    assert.ok(contains("settingsModal", id));
  }
  assert.equal(byId("accountDisplayName"),null);
  const { authState, accountState, permissionGroupsMarkup } = await browserContext();
  authState.auth = { ...owner, isOwner: false };
  accountState.permissionCatalog = { "backups.manage": "Backups", "accounts.manage": "Roles" };
  accountState.sensitivePermissions = ["backups.manage"];
  assert.doesNotMatch(permissionGroupsMarkup(null),/value="backups.manage"/);
});

// A successful password change ends this document's request context.
test("dedicated password-change form validates confirmation, reports policy errors, and signs out after saving", async () => {
  const { onSettingsSubmit, nodes, reloads } = await browserContext();
  let requests = 0;
  let succeeds = false;
  const fields = {
    oldPassword: "Temporary123!",
    newPassword: "Permanent123!",
    confirmPassword: "Mismatch123!"
  };
  globalThis.FormData = class {
    get(name) {
      return fields[name];
    }
  };
  globalThis.fetch = async (url, options) => {
    requests += 1;
    assert.equal(url, "/api/user/change-password");
    assert.deepEqual(JSON.parse(options.body), {
      oldPassword: fields.oldPassword,
      newPassword: fields.newPassword
    });
    return {
      status: succeeds ? 200 : 400,
      ok: succeeds,
      json: async () => (succeeds ? { ok: true } : { ok: false, message: "Password policy rejected." })
    };
  };
  const submit = () => onSettingsSubmit({ preventDefault() {}, currentTarget: { id: "passwordChangeForm" } });
  await submit();
  assert.equal(requests, 0);
  assert.match(nodes.get("passwordChangeMessage").textContent, /confirmation/);
  fields.confirmPassword = fields.newPassword;
  await submit();
  assert.equal(reloads(), 0);
  assert.equal(nodes.get("passwordChangeMessage").textContent, "Password policy rejected.");
  succeeds = true;
  await submit();
  assert.equal(reloads(), 1);
});
