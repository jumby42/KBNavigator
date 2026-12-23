const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { test } = require("node:test");
const { openDatabase } = require("../server/persistence/state-store");
const { disposableApp, expect, login } = require("./helpers/disposable-publication");

test("startup refuses unsupported SQLite state and can reopen the exact compatible store", async (t) => {
  const app = await disposableApp(t);
  await expect(app.owner, 200, "POST", "/api/admin/topic", { name: "Existing", question: "Keep this record." });
  const filename = app.backup().state.filename;
  await app.stop();

  const baseline = await fs.readFile(filename);
  for (const change of [
    "PRAGMA application_id = 0;",
    "PRAGMA user_version = 3;",
    "DROP TABLE audit_events;"
  ]) {
    await fs.writeFile(filename, baseline);
    const db = openDatabase(filename);
    try {
      db.exec("PRAGMA journal_mode = DELETE;");
      db.exec(change);
    } finally {
      db.close();
    }
    const before = await fs.readFile(filename);
    await assert.rejects(app.start(), /Unsupported SQLite application schema/);
    await assert.rejects(app.start(), /Unsupported SQLite application schema/);
    assert.deepEqual(await fs.readFile(filename), before);
    await assert.rejects(fs.stat(filename + "-wal"), { code: "ENOENT" });
  }

  await fs.writeFile(filename, baseline);
  await app.start();
  await expect(app.client(), 200, "GET", "/api/ready");
  await login(app.owner, "owner");
  assert.ok(app.backup().state.entry("knowledge/Existing"));
});

test("startup rejects an unknown approval settings version even when the SQLite schema is current", async (t) => {
  const app = await disposableApp(t);
  const state = app.backup().state;
  const settings = JSON.parse(state.buffer("settings/approvals"));
  assert.equal(settings.version, 1);
  await assert.rejects(app.restart((store) => {
    store.setRecord("settings/approvals", Buffer.from(JSON.stringify({ ...settings, version: 2 })));
  }), /Unsupported approval settings version/);

  const db = openDatabase(state.filename, { readOnly: true });
  try {
    const { contents } = db.prepare("SELECT contents FROM entries WHERE path = 'settings/approvals'").get();
    assert.deepEqual(JSON.parse(Buffer.from(contents)), { ...settings, version: 2 });
  } finally {
    db.close();
  }
});
