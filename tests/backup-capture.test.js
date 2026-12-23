const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { openDatabase } = require("../server/persistence/state-store");
const { validateInstanceArchive } = require("../server/persistence/instance-archive");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const sharp = require("sharp");
const yauzl = require("yauzl");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const endpoint = "/api/management/backups";
const article = "Operations/Guide";
const bypass = { reason: "Publish restricted synthetic instructions" };

async function topic(owner, name) {
  await expect(owner, 200, "POST", "/api/admin/topic", { name, question: "Which guide?" });
}

async function stageImage(owner, image) {
  const upload = new FormData();
  upload.append("image", new Blob([image], { type: "image/png" }), "fixture.png");
  return (await expect(owner, 200, "POST", articleEndpoint("solution/image-stage", article), upload)).json;
}

function imageMarkdown(reference) {
  return "![Fixture][attachment-test]\n\n[attachment-test]: <" + reference + ">";
}

async function terminalRun(owner, runId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { json: { run } } = await expect(owner, 200, "GET", endpoint + "/runs/" + runId);
    if (run.status !== "running") {
      const { json: { runtime } } = await expect(owner, 200, "GET", endpoint + "/settings");
      if (runtime.runningJob?.id !== runId) return run;
    }
    await delay(25);
  }
  assert.fail("The fixture backup did not reach a terminal state");
}

async function start(owner) {
  const { json: { runId } } = await expect(owner, 200, "POST", endpoint + "/run", { label: "Synthetic capture" });
  return runId;
}

async function unpack(bytes) {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true });
  try {
    const files = new Map();
    for await (const entry of zip.eachEntry()) {
      assert.equal(files.has(entry.fileName), false);
      const body = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) body.push(chunk);
      files.set(entry.fileName, Buffer.concat(body));
    }
    return files;
  } finally {
    zip.close();
  }
}

function persistentRecords(db) {
  return {
    entries: db.prepare("SELECT * FROM entries WHERE path <> 'settings/backup-runs' " +
      "AND NOT (name = '.lock' AND directory = 0) ORDER BY path").all(),
    tables: ["metadata", "versions", "submissions", "attachment_references", "staged_image_references", "staged_images",
      "audit_events"].map((table) =>
      db.prepare("SELECT * FROM " + table + (table === "metadata" ? " WHERE name <> 'receipt-key'" : "") +
        (table === "staged_images" ? " WHERE id IN (SELECT image FROM staged_image_references)" : "") +
        " ORDER BY 1, 2").all())
  };
}

test("backup captures configured stores, restricted retained state and image bytes from one revision", { timeout: 20000 }, async (t) => {
  const fixture = await disposableApp(t, undefined, { externalStores: true });
  const { owner } = fixture;
  const service = fixture.backup();
  const { state, config } = service;
  for (const key of ["kbRoot", "draftsDir", "auditDir", "backupsDir", "flagsFile", "approvalsFile", "userPreferencesFile", "versionsFile"]) {
    assert.match(path.relative(config.paths.dataDirAbsolute, config.paths[key + "Absolute"]), /^\.\./);
  }
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name: "Private fixture" });
  await expect(owner, 200, "POST", "/api/management/roles/", { id: "backup-delegate", name: "Backup delegate", permissions: [] });
  await expect(owner, 200, "POST", "/api/management/roles/", {
    id: "backup-delegate", permissions: ["backups.manage"], confirmSensitiveDelegation: true
  });
  await expect(owner, 200, "POST", "/api/management/roles/", { id: "restricted-reader", name: "Restricted reader", permissions: [] });
  await expect(owner, 200, "POST", "/api/management/roles/", {
    id: "restricted-reader", permissions: [], flagGrants: [flag.id]
  });
  const delegate = fixture.client();
  const scoped = fixture.client();
  for (const [client, username, role] of [[delegate, "delegate", "backup-delegate"], [scoped, "scoped", "restricted-reader"]]) {
    await expect(owner, 200, "POST", "/api/management/users/", { username, password, role, confirmSensitiveDelegation: true });
    await login(client, username);
  }
  const { json: { user: viewer } } = await expect(scoped, 200, "GET", "/api/auth/me");
  await expect(owner, 200, "POST", "/api/management/users/update", { id: viewer.id, flagOverrides: { [flag.id]: "deny" } });
  await login(scoped, "scoped");

  await topic(owner, "Operations");
  await expect(owner, 200, "POST", "/api/admin/answer", { parentPath: "Operations", answerName: "Guide", kind: "solution" });
  const { json: { revisionId } } = await expect(owner, 200, "GET", articleEndpoint("solution/view", article));
  await expect(owner, 200, "PUT", articleEndpoint("solution/flags", article), { flagNames: [flag.id], expectedRevision: revisionId });
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  const unused = await state.storeAttachment(png.subarray(0, 24));
  const { reference, filename } = await stageImage(owner, png);
  await edit(owner, article, "PUT", "Private fixture revision\n\n" + imageMarkdown(reference), { bypass });
  const { bytes: image } = await expect(owner, 200, "GET", "/api/asset/" + filename);
  const hash = createHash("sha256").update(image).digest("hex");
  await expect(scoped, 404, "GET", "/api/asset/" + filename);
  await edit(owner, article, "PUT", "Pending restricted change");
  const blue = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
  const draftImage = await stageImage(owner, blue);
  const { bytes: draftBytes } = await expect(owner, 200, "GET", draftImage.reference.split("#", 1)[0]);
  const draftHash = createHash("sha256").update(draftBytes).digest("hex");
  await edit(owner, article, "POST", "Private draft\n\n" + imageMarkdown(draftImage.reference));
  const { json: plan } = await expect(owner, 200, "POST", "/api/admin/delete-plan", { path: article });
  await expect(owner, 200, "POST", "/api/admin/delete", { path: article, confirmRecursive: true, planVersion: plan.planVersion });
  await expect(owner, 200, "POST", "/api/management/audit/settings", {
    retentionDays: 45, expectedRetentionDays: 180, confirmPrune: true
  });

  const recoveryDigest = "synthetic-recovery-ticket-digest";
  const sessionMarker = "session-file-marker-for-backup-test";
  const oldBytes = "old-deleted-operational-credential";
  await fs.writeFile(path.join(config.paths.sessionsDirAbsolute, "fixture-marker"), sessionMarker);
  state.transaction(() => {
    const accounts = JSON.parse(state.buffer("settings/accounts"));
    accounts.tickets = { recovery: { digest: recoveryDigest } };
    state.setRecord("settings/accounts", Buffer.from(JSON.stringify(accounts)));
    state.setRecord("settings/ui-preferences", Buffer.from(JSON.stringify({ version: 1, users: { [viewer.id]: { theme: "dark" } } })));
    state.setRecord("settings/deleted-fixture", Buffer.from(oldBytes.repeat(400)));
    state.db.prepare("DELETE FROM entries WHERE path = 'settings/deleted-fixture'").run();
  });
  let before;
  const fence = service.options.captureFence;
  service.options.captureFence = async (capture) => {
    const snapshot = await fence(() => {
      before = persistentRecords(state.db);
      return capture();
    });
    assert.ok(state.attachmentPins.has(hash));
    await topic(owner, "After snapshot");
    await expect(owner, 200, "POST", endpoint + "/settings", { keepLast: 7 });
    return snapshot;
  };
  const run = await terminalRun(owner, await start(owner));
  assert.equal(run.status, "completed", run.errorMessage);
  assert.equal(state.attachmentPins.size, 0);
  const download = endpoint + "/download/" + run.archiveId;
  await expect(fixture.client(), 401, "GET", download + "?confirmSensitive=true");
  await expect(scoped, 403, "GET", download + "?confirmSensitive=true");
  await expect(delegate, 400, "GET", download);
  const response = await expect(delegate, 200, "GET", download + "?confirmSensitive=true");
  assert.match(response.headers.get("cache-control"), /private, no-store/);
  const files = await unpack(response.bytes);
  const manifest = JSON.parse(files.get("manifest.json"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.format, "kbnavigator-sqlite");
  assert.deepEqual([...files.keys()].sort(), ["attachments/" + hash, "attachments/" + draftHash, "instance.sqlite3", "manifest.json"].sort());
  for (const { path: member, sha256, sizeBytes } of manifest.files) {
    assert.equal(files.get(member).length, sizeBytes);
    assert.equal(createHash("sha256").update(files.get(member)).digest("hex"), sha256);
  }
  assert.deepEqual(files.get("attachments/" + hash), image);
  assert.deepEqual(files.get("attachments/" + draftHash), draftBytes);
  assert.equal(files.has("attachments/" + unused.hash), false);
  const snapshot = files.get("instance.sqlite3");
  for (const marker of [recoveryDigest, oldBytes, sessionMarker, "attachment-fixtures", config.paths.dataDirAbsolute]) {
    assert.equal(snapshot.includes(marker), false, marker);
  }
  const database = path.join(service.tmpDir, "fixture-inspection.sqlite3");
  await fs.writeFile(database, snapshot);
  const db = openDatabase(database, { readOnly: true });
  try {
    const actual = persistentRecords(db);
    const account = before.entries.find(({ path }) => path === "settings/accounts");
    const accounts = JSON.parse(Buffer.from(account.contents));
    assert.equal(accounts.tickets.recovery.digest, recoveryDigest);
    accounts.tickets = {};
    account.contents = new Uint8Array(Buffer.from(JSON.stringify(accounts)));
    assert.deepEqual(actual, before);
    assert.ok(actual.entries.some(({ path }) => path.startsWith("knowledge/_trash/")));
    assert.ok(actual.entries.some(({ path }) => path.startsWith("drafts/")));
    assert.ok(actual.tables[1].length);
    assert.ok(actual.tables[2].length);
    assert.equal(db.prepare("SELECT count(*) AS count FROM receipts").get().count, 0);
    assert.ok(db.prepare("SELECT 1 FROM audit_events WHERE action = 'login_success'").get());
    const auditRecords = actual.entries.filter(({ parent }) => parent === "audit");
    assert.deepEqual(auditRecords.map(({ path }) => path), ["audit/settings.json"]);
    assert.equal(JSON.parse(Buffer.from(auditRecords[0].contents)).retentionDays, 45);
    assert.equal(db.prepare("PRAGMA freelist_count").get().freelist_count, 0);
  } finally {
    db.close();
    await fs.unlink(database);
  }
  service.options.captureFence = fence;
  await fs.writeFile(state.attachmentPath(hash), Buffer.alloc(image.length));
  const corrupt = await terminalRun(owner, await start(owner));
  assert.equal(corrupt.status, "failed");
  assert.match(corrupt.errorMessage, /referenced attachment/);
  assert.equal(corrupt.archiveId, "");
  assert.equal(state.attachmentPins.size, 0);
  assert.deepEqual(await fs.readdir(service.tmpDir), []);
  await expect(delegate, 200, "GET", download + "?confirmSensitive=true");
});

test("backup validation accepts only the current SQLite schema", { timeout: 20000 }, async (t) => {
  const { owner, backup } = await disposableApp(t);
  const run = await terminalRun(owner, await start(owner));
  assert.equal(run.status, "completed", run.errorMessage);
  const { bytes } = await expect(owner, 200, "GET", endpoint + "/download/" + run.archiveId + "?confirmSensitive=true");
  const files = await unpack(bytes);
  const directory = await fs.mkdtemp(path.join(backup().tmpDir, "schema-check-"));
  const database = path.join(directory, "instance.sqlite3");
  const manifestFile = path.join(directory, "manifest.json");
  const paths = new Set(files.keys());
  const manifest = JSON.parse(files.get("manifest.json"));
  const databaseMember = manifest.files.find(({ path }) => path === "instance.sqlite3");

  await fs.writeFile(manifestFile, files.get("manifest.json"));
  await fs.writeFile(database, files.get("instance.sqlite3"));
  assert.deepEqual(await validateInstanceArchive(directory, paths), []);

  for (const version of [0, 2, undefined]) {
    await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, schemaVersion: version }));
    await assert.rejects(validateInstanceArchive(directory, paths), /whole-instance SQLite backup/);
  }

  for (const sql of ["PRAGMA application_id = 0;", "PRAGMA user_version = 1;", "PRAGMA user_version = 3;",
    "DROP TABLE audit_events;", "CREATE TABLE sqliteExtra (id INTEGER);"]) {
    await fs.writeFile(database, files.get("instance.sqlite3"));
    const db = openDatabase(database);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    const modified = await fs.readFile(database);
    databaseMember.sizeBytes = modified.length;
    databaseMember.sha256 = createHash("sha256").update(modified).digest("hex");
    await fs.writeFile(manifestFile, JSON.stringify(manifest));
    await assert.rejects(validateInstanceArchive(directory, paths), /Unsupported backup database schema/);
  }
});

test("backup failure hides partial and unindexed archives, releases pins and preserves a good backup", { timeout: 20000 }, async (t) => {
  const { owner, backup } = await disposableApp(t);
  const service = backup();
  const completed = await terminalRun(owner, await start(owner));
  assert.equal(completed.status, "completed", completed.errorMessage);
  await fs.copyFile(path.join(service.archivesDir, completed.archiveId), path.join(service.archivesDir, "unindexed.zip"));
  await expect(owner, 404, "GET", endpoint + "/download/unindexed.zip?confirmSensitive=true");
  const original = fs.statfs;
  let failed;
  try {
    fs.statfs = async () => ({ bavail: 0n, bsize: 4096n });
    failed = await terminalRun(owner, await start(owner));
  } finally {
    fs.statfs = original;
  }
  assert.equal(failed.status, "failed");
  assert.match(failed.errorMessage, /free space/);
  assert.equal(failed.archiveId, "");
  assert.equal(service.state.attachmentPins.size, 0);
  assert.deepEqual(await fs.readdir(service.tmpDir), []);
  await expect(owner, 404, "GET", endpoint + "/download/" + failed.id + ".zip?confirmSensitive=true");
  await expect(owner, 200, "GET", endpoint + "/download/" + completed.archiveId + "?confirmSensitive=true");

  const maxBytes = service.config.backups.uploadMaxBytes;
  const fixtureRecord = "settings/size-limit-fixture";
  service.state.transaction(() => service.state.setRecord(fixtureRecord, randomBytes(128 * 1024)));
  service.config.backups.uploadMaxBytes = 96 * 1024;
  try {
    const oversized = await terminalRun(owner, await start(owner));
    assert.equal(oversized.status, "failed");
    assert.match(oversized.errorMessage, /ZIP exceeds the configured restore upload limit/);
    assert.equal(oversized.archiveId, "");
    assert.deepEqual(await fs.readdir(service.tmpDir), []);
  } finally {
    service.config.backups.uploadMaxBytes = maxBytes;
    service.state.transaction(() => service.state.db.prepare("DELETE FROM entries WHERE path = ?").run(fixtureRecord));
  }

  await expect(owner, 200, "POST", endpoint + "/settings", { retentionMode: "count-only", keepLast: 1 });
  const archivePath = path.join(service.archivesDir, completed.archiveId);
  const savedArchive = await fs.readFile(archivePath);
  await fs.unlink(archivePath);
  await fs.mkdir(archivePath);
  const retry = await terminalRun(owner, await start(owner));
  assert.equal(retry.status, "completed", retry.errorMessage);
  assert.equal((await expect(owner, 200, "GET", endpoint + "/runs/" + completed.id)).json.run.status, "completed");
  await fs.rmdir(archivePath);
  await fs.writeFile(archivePath, savedArchive);
  const latest = await terminalRun(owner, await start(owner));
  assert.equal(latest.status, "completed", latest.errorMessage);
  await expect(owner, 404, "GET", endpoint + "/download/" + completed.archiveId + "?confirmSensitive=true");
  await expect(owner, 404, "GET", endpoint + "/download/" + retry.archiveId + "?confirmSensitive=true");
  await expect(owner, 200, "GET", endpoint + "/download/" + latest.archiveId + "?confirmSensitive=true");
});

test("startup clears interrupted capture staging and keeps completed archives available", async (t) => {
  const { owner, backup, restart } = await disposableApp(t);
  const completed = await terminalRun(owner, await start(owner));
  assert.equal(completed.status, "completed", completed.errorMessage);
  const interrupted = "bkp-20261222-000000-123456";
  const archiveId = interrupted + ".zip";
  await restart(async (state) => {
    state.transaction(() => {
      const index = JSON.parse(state.buffer("settings/backup-runs"));
      index.runs.push({ ...completed, id: interrupted, archiveId, status: "running" });
      state.setRecord("settings/backup-runs", Buffer.from(JSON.stringify(index)));
    });
    const service = backup();
    const pending = path.join(service.tmpDir, interrupted + "-snapshot");
    await fs.mkdir(pending);
    await fs.writeFile(path.join(pending, "archive.zip"), "synthetic partial data");
    await fs.writeFile(path.join(service.archivesDir, archiveId), "synthetic unindexed data");
  });
  const run = await terminalRun(owner, interrupted);
  assert.equal(run.status, "failed");
  assert.match(run.errorMessage, /interrupted/);
  assert.equal(run.archiveId, "");
  assert.deepEqual(await fs.readdir(backup().tmpDir), []);
  assert.deepEqual(await fs.readdir(backup().archivesDir), [completed.archiveId]);
  await expect(owner, 200, "GET", endpoint + "/download/" + completed.archiveId + "?confirmSensitive=true");
});

test("scheduled cleanup retries interrupted capture after a transient filesystem failure", { timeout: 15000 }, async (t) => {
  const { owner, backup, restart } = await disposableApp(t, undefined, { backupCleanupIntervalMs: 50 });
  const interrupted = "bkp-20261222-000000-987654";
  const originalRemove = fs.rm;
  let failures = 0;
  const workspace = path.join(backup().tmpDir, interrupted + "-snapshot");
  const archive = path.join(backup().archivesDir, interrupted + ".zip");
  try {
    fs.rm = async (filename, options) => {
      if (filename === workspace || filename === archive) {
        failures++;
        throw Object.assign(new Error("Synthetic busy file"), { code: "EBUSY" });
      }
      return originalRemove(filename, options);
    };
    await restart(async (state) => {
      await fs.mkdir(workspace);
      await fs.writeFile(archive, "synthetic uncommitted backup output");
      state.transaction(() => {
        const index = JSON.parse(state.buffer("settings/backup-runs"));
        index.runs.push({ id: interrupted, type: "backup", status: "running" });
        state.setRecord("settings/backup-runs", Buffer.from(JSON.stringify(index)));
      });
    });
    assert.ok(failures >= 2);
    assert.equal(backup().getRuntime().cleanupPending, true);
  } finally {
    fs.rm = originalRemove;
  }
  const run = await terminalRun(owner, interrupted);
  assert.equal(run.status, "failed");
  assert.match(run.errorMessage, /interrupted/);
  assert.equal(backup().getRuntime().cleanupPending, false);
  await assert.rejects(fs.lstat(workspace), { code: "ENOENT" });
  await assert.rejects(fs.lstat(archive), { code: "ENOENT" });
});

test("a due scheduled run captures a downloadable archive", { timeout: 15000 }, async (t) => {
  const { owner, backup } = await disposableApp(t);
  const service = backup();
  service.config.backups.schedulerTickSeconds = 5;
  await expect(owner, 200, "POST", endpoint + "/settings", { scheduleEnabled: true, schedulePreset: "hourly" });
  service.nextRunAt = new Date(Date.now() - 1000).toISOString();
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const { json: { runs } } = await expect(owner, 200, "GET", endpoint + "/runs");
    const scheduled = runs.find(({ trigger }) => trigger === "scheduled");
    if (scheduled) {
      const run = await terminalRun(owner, scheduled.id);
      assert.equal(run.status, "completed", run.errorMessage);
      const response = await expect(owner, 200, "GET", endpoint + "/download/" + run.archiveId + "?confirmSensitive=true");
      assert.ok((await unpack(response.bytes)).has("instance.sqlite3"));
      return;
    }
    await delay(100);
  }
  assert.fail("The due fixture backup did not run");
});
