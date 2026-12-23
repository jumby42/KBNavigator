const test = require("node:test");
const assert = require("node:assert/strict");

test("Backup Manager follows an accepted restore while settings are blocked", async () => {
  const nodes = new Map();
  class Element {
    listeners = new Map();
    classList = { contains: () => true, toggle() {} };
    files = [];
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    fire(name) { return this.listeners.get(name)?.({}); }
    closest() { return this; }
    append() {}
    focus() {}
    setAttribute() {}
  }
  const element = (id) => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  global.document = { getElementById: element, createElement: () => new Element(), body: { replaceChildren() {} } };
  global.HTMLElement = Element;
  let tab;
  global.bootstrap = {
    Modal: class {
      constructor(node) { this.node = node; }
      show() { this.node.fire("shown.bs.modal"); }
      hide() { this.node.fire("hidden.bs.modal"); }
    },
    Tab: { getOrCreateInstance: (node) => ({ show() { tab = node; } }) },
    Toast: class { show() {} }
  };
  const timers = [];
  const storage = new Map();
  let reloads = 0;
  global.window = {
    setTimeout: (fn) => timers.push(fn),
    sessionStorage: {
      setItem: (key, value) => storage.set(key, value),
      getItem: (key) => storage.get(key),
      removeItem: (key) => storage.delete(key)
    },
    location: { reload() { reloads += 1; } }
  };

  const session = await import("../public/js/session.mjs");
  session.authState.auth = { isOwner: true };
  const backups = await import("../public/js/backups.mjs");
  backups.bindBackups();
  const calls = [];
  let runId = 0;
  let nextStatus;
  let releaseSettings;
  global.fetch = async (url) => {
    calls.push(url);
    const reply = (status, body) => ({ status, ok: status < 400, json: async () => body });
    if (url.endsWith("/settings")) {
      return new Promise((resolve) => {
        releaseSettings = () => resolve(reply(503, { ok: false, message: "Restore is in progress. Try again when it finishes." }));
      });
    }
    if (url.endsWith("/restore")) return reply(200, { ok: true, runId: "fixture-" + ++runId });
    assert.ok(url.endsWith("/runs/fixture-" + runId), url);
    if (typeof nextStatus === "number") return reply(nextStatus, { ok: false });
    return reply(200, { ok: true, run: {
      id: "fixture-" + runId, label: "fixture-" + runId, type: "restore", status: nextStatus,
      progress: { message: "Applying restore." },
      errorMessage: nextStatus === "failed" ? "Archive validation failed." : ""
    } });
  };

  const beginRestore = async () => {
    element("settingsBackupRestoreFile").files = [new File(["fixture"], "fixture.zip")];
    element("settingsBackupRestoreBtn").fire("click");
    element("settingsBackupRestoreConfirmInput").value = "RESTORE";
    element("settingsBackupRestoreOwnerChoice").value = "destination";
    element("settingsBackupRestoreConfirmSubmitBtn").fire("click");
    await new Promise(setImmediate);
  };
  const tick = async () => {
    timers.shift()();
    await new Promise(setImmediate);
  };
  const message = element("settingsBackupsMessage");
  const refresh = backups.refreshSettingsBackups();
  nextStatus = "running";
  await beginRestore();
  releaseSettings();
  await refresh;
  assert.equal(tab, element("backup-manager-history-tab"));
  assert.equal(message.textContent, "Applying restore.");
  assert.match(element("settingsBackupDetail").innerHTML, /fixture-1/);
  assert.equal(element("settingsBackupRestoreBtn").disabled, true);
  await backups.refreshSettingsBackups();
  element("settingsBackupRestoreConfirmSubmitBtn").fire("click");
  assert.equal(calls.filter((url) => url.endsWith("/settings")).length, 1);
  assert.equal(calls.filter((url) => url.endsWith("/restore")).length, 1);

  nextStatus = 503;
  await tick();
  assert.match(message.textContent, /Waiting to reconnect/);
  nextStatus = "completed";
  await tick();
  assert.match(message.textContent, /Restore completed/);
  assert.equal(element("settingsBackupRestoreBtn").disabled, false);
  assert.equal(timers.length, 0);

  nextStatus = "failed";
  await beginRestore();
  assert.equal(message.textContent, "Archive validation failed.");

  nextStatus = 401;
  await beginRestore();
  assert.equal(reloads, 1);
  assert.equal(backups.restoreSignInPending(), true);
  assert.equal(timers.length, 0);
  element("loginModal").fire("shown.bs.modal");
  assert.match(element("loginMessage").textContent, /Sign in again, then check Backup Manager History/);
  assert.equal(backups.restoreSignInPending(), false);
});
