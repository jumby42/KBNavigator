const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const yazl = require("yazl");
const yauzl = require("yauzl");
const { openDatabase } = require("../server/persistence/state-store");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const backups = "/api/management/backups";
const article = "ArchiveOnly/Guide";
const replacement = "Replacement1!";

function upload(bytes, fields) {
  const form = new FormData();
  form.append("archive", new Blob([bytes]), "synthetic.zip");
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

async function wait(fixture, runId) {
  const service = fixture.backup();
  for (let i = 0; i < 600; i++) {
    const ready = await fixture.client()("GET", "/api/ready");
    if (ready.status === 200 && !service.isRestoreTransitionActive() && service.getActiveRun()?.id !== runId) {
      const run = await service.state.run(() => service.getRun(runId));
      if (run?.status !== "running") return run;
    }
    await delay(25);
  }
  assert.fail("Restore did not reach a terminal state: " + runId);
}

async function capture(fixture) {
  const { json: { runId } } = await expect(fixture.owner, 200, "POST", backups + "/run", {});
  const run = await wait(fixture, runId);
  assert.equal(run.status, "completed", run.errorMessage);
  const { bytes } = await expect(fixture.owner, 200, "GET", backups + "/download/" + run.archiveId + "?confirmSensitive=true");
  return { bytes, archiveId: run.archiveId };
}

async function outcome(fixture, fields, bytes) {
  const body = { typedConfirm: "RESTORE", sourceType: bytes ? "upload" : "existing", ...fields };
  const { json: { runId } } = await expect(fixture.owner, 200, "POST", backups + "/restore", bytes ? upload(bytes, body) : body);
  return wait(fixture, runId);
}

async function loginWith(client, username, value = replacement, status = 200) {
  return (await expect(client, status, "POST", "/api/auth/login", { username, password: value })).json;
}

function events(fixture, runId) {
  const { state } = fixture.backup();
  return state.statement("SELECT payload FROM audit_events ORDER BY sequence").all().map(({ payload }) => JSON.parse(payload))
    .filter((event) => !runId || event.target === runId);
}

function accountDoc(fixture) {
  return JSON.parse(fixture.backup().state.buffer("settings/accounts"));
}

async function rewriteZip(bytes, editEntry, extra) {
  const source = await yauzl.fromBufferPromise(bytes, { lazyEntries: true });
  const zip = new yazl.ZipFile();
  const chunks = [];
  const result = (async () => {
    for await (const chunk of zip.outputStream) chunks.push(chunk);
    return Buffer.concat(chunks);
  })();
  try {
    for await (const entry of source.eachEntry()) {
      const body = [];
      for await (const chunk of await source.openReadStreamPromise(entry)) body.push(chunk);
      zip.addBuffer(editEntry(entry.fileName, Buffer.concat(body)), entry.fileName);
    }
    if (extra) zip.addBuffer(Buffer.from("fixture"), extra);
  } finally {
    source.close();
    zip.end();
  }
  return result;
}

async function interruptRestore(t, archive, phase) {
  const env = { ...process.env };
  delete env.GITEA_TOKEN;
  const child = spawn(process.execPath, ["-e", `
    const { createApp } = require("./server/server");
    createApp({ restoreFault: async (point) => {
      if (point === process.argv[1]) process.kill(process.pid, "SIGKILL");
    } }).then(({ app }) => {
      const http = app.listen(0, "127.0.0.1", () => process.send(http.address().port));
    }).catch((error) => { console.error(error); process.exitCode = 1; process.disconnect(); });
  `, phase], { env, cwd: path.join(__dirname, ".."), stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const port = await Promise.race([once(child, "message").then(([port]) => port), exited.then(([code]) => {
    throw new Error("Fixture exited before listening: " + code);
  })]);
  const origin = "http://127.0.0.1:" + port;
  const signedIn = await fetch(origin + "/api/auth/login", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "owner", password }) });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.get("set-cookie").split(";", 1)[0];
  const response = await fetch(origin + backups + "/restore", { method: "POST", headers: { cookie },
    body: upload(archive.bytes, { sourceType: "upload", typedConfirm: "RESTORE", ownerChoice: "backup" }) });
  assert.equal(response.status, 200);
  const { runId } = await response.json();
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  return runId;
}

test("current-release ZIP round trips through Owner restore, setup, and recovery", { timeout: 120000 }, async (t) => {
  let archive;
  let sourceOwnerId;
  let image;
  let asset;
  let articleId;
  await t.test("capture the source using the app's backup workflow", async (t) => {
    const source = await disposableApp(t);
    sourceOwnerId = source.ownerId;
    await expect(source.owner, 200, "POST", "/api/admin/topic", { name: "ArchiveOnly", question: "Fixture topic" });
    await expect(source.owner, 200, "POST", "/api/admin/answer", {
      parentPath: "ArchiveOnly", answerName: "Guide", kind: "solution"
    });
    const { json: { flag } } = await expect(source.owner, 200, "POST", "/api/management/flags/", { name: "Archive restriction" });
    const { json: { revisionId } } = await expect(source.owner, 200, "GET", articleEndpoint("solution/view", article));
    await expect(source.owner, 200, "PUT", articleEndpoint("solution/flags", article), { flagNames: [flag.id], expectedRevision: revisionId });
    await expect(source.owner, 200, "POST", "/api/management/users/", { username: "reader", password, role: "user" });
    image = await sharp({ create: { width: 2, height: 2, channels: 3, background: "purple" } }).png().toBuffer();
    const form = new FormData();
    form.append("image", new Blob([image], { type: "image/png" }), "fixture.png");
    const staged = (await expect(source.owner, 200, "POST", articleEndpoint("solution/image-stage", article), form)).json;
    asset = "/api/asset/" + staged.filename;
    const markdown = "Archive restoration fixture.\n\n![Fixture][attachment-test]\n\n[attachment-test]: <" + staged.reference + ">";
    await edit(source.owner, article, "PUT", markdown, { bypass: { reason: "Synthetic restore test" } });
    await edit(source.owner, article, "POST", "Private draft fixture");
    articleId = source.backup().state.entry("knowledge/" + article).id;
    await expect(source.owner, 200, "POST", backups + "/settings", { scheduleEnabled: true, schedulePreset: "weekly-sun-02:00" });
    archive = await capture(source);
  });
  assert.ok(archive, "The synthetic source archive must be available before testing restore.");

  await t.test("preserve destination Owner and infrastructure while replacing existing data", async (t) => {
    const dest = await disposableApp(t, undefined, { externalStores: true });
    const service = dest.backup();
    const paths = { ...service.config.paths };
    const oldOwnerId = dest.ownerId;
    const otherOwnerSession = dest.client();
    await login(otherOwnerSession, "owner");
    await expect(dest.owner, 200, "POST", "/api/admin/topic", { name: "DestinationOnly", question: "Old fixture" });
    await expect(dest.owner, 200, "POST", "/api/management/roles/", { id: "backup-delegate", name: "Backup delegate", permissions: [] });
    await expect(dest.owner, 200, "POST", "/api/management/roles/", { id: "backup-delegate", permissions: ["backups.manage"], confirmSensitiveDelegation: true });
    await expect(dest.owner, 200, "POST", "/api/management/users/", {
      username: "delegate", role: "backup-delegate", password, confirmSensitiveDelegation: true
    });
    const delegate = dest.client();
    await login(delegate, "delegate");
    await expect(delegate, 200, "GET", backups + "/settings");
    await expect(delegate, 403, "POST", backups + "/restore", { sourceType: "upload", typedConfirm: "RESTORE" });
    await expect(delegate, 403, "POST", backups + "/restore", upload(archive.bytes, { sourceType: "upload" }));
    await expect(dest.owner, 400, "POST", backups + "/restore", { sourceType: "existing", archiveId: "fake.zip" });
    const collision = await outcome(dest, { ownerChoice: "destination" }, archive.bytes);
    assert.equal(collision.status, "failed");
    assert.match(collision.errorMessage, /name collision/i);
    assert.ok(service.state.entry("knowledge/DestinationOnly"));
    const result = await outcome(dest, { ownerChoice: "destination", renameConflictingAccountTo: "archive-owner" }, archive.bytes);
    assert.equal(result.status, "completed", result.errorMessage);
    assert.ok(result.safetySnapshotRunId);
    assert.deepEqual(service.config.paths, paths);
    assert.equal(service.getRuntime().schedulerActive, true);
    assert.equal(service.state.entry("knowledge/DestinationOnly"), undefined);
    assert.equal(service.state.entry("knowledge/" + article).id, articleId);
    assert.ok(service.state.statement("SELECT 1 FROM entries WHERE path LIKE 'drafts/%.json'").get());
    assert.deepEqual(accountDoc(dest).users.filter((user) => user.isOwner).map((user) => user.id), [oldOwnerId]);
    await expect(otherOwnerSession, 401, "GET", "/api/topics");
    await expect(delegate, 401, "GET", backups + "/settings");
    await login(dest.owner, "owner");
    const payload = await expect(dest.owner, 200, "GET", asset);
    assert.deepEqual(payload.bytes, image);
    const reader = dest.client();
    await login(reader, "reader");
    await expect(reader, 404, "GET", asset);
    const search = (client) => expect(client, 200, "GET", "/api/search?q=restoration");
    assert.ok((await search(dest.owner)).json.results.some((item) => item.path === article));
    assert.equal((await search(reader)).json.results.length, 0);
    assert.equal(events(dest, collision.id).filter(({ action }) => action === "restore_failed").length, 1);
    assert.equal(events(dest, result.id).filter(({ action }) => action === "restore_completed").length, 1);
    assert.ok(events(dest).some((event) => event.action === "restore_owner_selected" && event.meta.ownerChoice === "destination"));
    const safety = await service.state.run(() => service.getRun(result.safetySnapshotRunId));
    await expect(dest.owner, 200, "GET", backups + "/download/" + safety.archiveId + "?confirmSensitive=true");
  });

  await t.test("restore archived Owner credentials, then securely reset them from an existing ZIP", async (t) => {
    const dest = await disposableApp(t);
    const restored = await outcome(dest, { ownerChoice: "backup" }, archive.bytes);
    assert.equal(restored.status, "completed", restored.errorMessage);
    assert.equal((await loginWith(dest.owner, "owner", password)).user.id, sourceOwnerId);
    const local = await capture(dest);
    const reset = await outcome(dest, { archiveId: local.archiveId, ownerChoice: "backup-reset",
      password: replacement, confirmPassword: replacement });
    assert.equal(reset.status, "completed", reset.errorMessage);
    await loginWith(dest.owner, "owner", password, 401);
    assert.equal((await loginWith(dest.owner, "owner")).user.id, sourceOwnerId);
    const recovered = "RecoveryFixture1!";
    await dest.stop();
    const env = { ...process.env };
    delete env.GITEA_TOKEN;
    const operator = (command, file) => promisify(execFile)(process.execPath,
      [path.join(__dirname, "../server/account-operator.js"), command, file], { env });
    const ticketFile = path.join(dest.backup().state.privateRoot, "synthetic-recovery-ticket.json");
    const resetFile = path.join(dest.backup().state.privateRoot, "synthetic-recovery-input.json");
    await operator("issue-recovery", ticketFile);
    const { token } = JSON.parse(await fs.readFile(ticketFile, "utf8"));
    await fs.writeFile(resetFile, JSON.stringify({ token, password: recovered }), { flag: "wx", mode: 0o600 });
    await operator("recover", resetFile);
    await assert.rejects(operator("recover", resetFile), /Invalid or expired recovery credential/);
    await dest.start();
    assert.equal((await loginWith(dest.owner, "owner", recovered)).user.id, sourceOwnerId);
    assert.equal(accountDoc(dest).users.filter((user) => user.isOwner).length, 1);
    assert.ok(events(dest).some((event) => event.action === "owner_recovered"));
  });

  await t.test("setup credential authorizes a new Owner and is consumed on success", async (t) => {
    const dest = await disposableApp(t, undefined, { initializeOwner: false, externalStores: true });
    const fields = { typedConfirm: "RESTORE", username: "new-owner", password: replacement, confirmPassword: replacement };
    const start = (token) => dest.client()("POST", "/api/setup/restore", upload(archive.bytes, fields), undefined,
      { "X-KBN-Setup-Credential": token });
    assert.equal((await start("invalid")).status, 403);
    assert.equal((await expect(dest.client(), 200, "GET", "/api/setup/status")).json.needsSetup, true);
    const restored = await start(dest.setupToken);
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal((await start(dest.setupToken)).status, 403);
    const { user } = await loginWith(dest.owner, "new-owner");
    assert.notEqual(user.id, sourceOwnerId);
    assert.equal(user.isOwner, true);
    assert.deepEqual(accountDoc(dest).users.filter((account) => account.isOwner).map(({ id }) => id), [user.id]);
    assert.deepEqual((await expect(dest.owner, 200, "GET", asset)).bytes, image);
  });

  await t.test("reject an unknown approval settings version before applying a valid archive", async (t) => {
    const dest = await disposableApp(t);
    const { state } = dest.backup();
    const before = accountDoc(dest);
    const filename = path.join(state.privateRoot, "synthetic-incompatible.sqlite3");
    const zip = await yauzl.fromBufferPromise(archive.bytes, { lazyEntries: true });
    try {
      for await (const entry of zip.eachEntry()) {
        if (entry.fileName !== "instance.sqlite3") continue;
        const chunks = [];
        for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
        await fs.writeFile(filename, Buffer.concat(chunks));
      }
    } finally {
      zip.close();
    }
    const db = openDatabase(filename);
    try {
      const { contents } = db.prepare("SELECT contents FROM entries WHERE path = 'settings/approvals'").get();
      const settings = JSON.parse(Buffer.from(contents));
      db.prepare("UPDATE entries SET contents = ? WHERE path = 'settings/approvals'")
        .run(Buffer.from(JSON.stringify({ ...settings, version: 2 })));
    } finally {
      db.close();
    }
    const changed = await fs.readFile(filename);
    const incompatible = await rewriteZip(archive.bytes, (name, bytes) => {
      if (name === "instance.sqlite3") return changed;
      if (name !== "manifest.json") return bytes;
      const manifest = JSON.parse(bytes);
      const member = manifest.files.find(({ path }) => path === "instance.sqlite3");
      member.sizeBytes = changed.length;
      member.sha256 = createHash("sha256").update(changed).digest("hex");
      return Buffer.from(JSON.stringify(manifest));
    });
    const result = await outcome(dest, { ownerChoice: "backup" }, incompatible);
    assert.equal(result.status, "failed");
    assert.match(result.errorMessage, /invalid accounts, settings or unresolved access restrictions/);
    assert.equal(result.safetySnapshotRunId, "");
    assert.deepEqual(accountDoc(dest), before);
    assert.equal(state.entry("knowledge/" + article), undefined);
    await expect(dest.owner, 200, "GET", "/api/topics");
  });

  await t.test("reject bad inventory and unsafe members, then roll back faults under the write fence", async (t) => {
    let inject;
    let entered;
    let release;
    let failReload = false;
    const dest = await disposableApp(t, undefined, { restoreFault: async (phase) => {
      if (phase === "restore-after-rollback" && failReload) throw new Error("Synthetic reload failure");
      if (phase === inject) {
        entered?.();
        if (release) await new Promise((resolve) => { release = resolve; });
        throw new Error("Synthetic fault");
      }
    } });
    const service = dest.backup();
    await expect(dest.owner, 200, "POST", "/api/admin/topic", { name: "DestinationOnly", question: "Old fixture" });
    const broken = await rewriteZip(archive.bytes, (name, content) => {
      if (name === "instance.sqlite3") content[content.length - 1] ^= 1;
      return content;
    });
    const unsafe = await rewriteZip(archive.bytes, (_name, content) => content, "CON.txt");
    for (const bytes of [broken, unsafe]) {
      const failed = await outcome(dest, { ownerChoice: "backup" }, bytes);
      assert.equal(failed.status, "failed");
      assert.match(failed.errorMessage, /validation/);
      assert.equal(failed.safetySnapshotRunId, "");
      assert.deepEqual(events(dest, failed.id).filter(({ action }) => action.startsWith("restore_"))
        .map(({ action }) => action), ["restore_failed"]);
    }
    for (const phase of ["restore-blob-installed", "restore-records-copied", "restore-before-commit"]) {
      inject = phase;
      const paused = new Promise((resolve) => { entered = resolve; });
      release = () => {};
      const { json: { runId } } = await expect(dest.owner, 200, "POST", backups + "/restore",
        upload(archive.bytes, { sourceType: "upload", typedConfirm: "RESTORE", ownerChoice: "backup" }));
      await paused;
      await expect(dest.client(), 503, "GET", "/api/ready");
      await expect(dest.owner, 503, "POST", "/api/admin/topic", { name: "LateWrite", question: "Must not apply" });
      release();
      const run = await wait(dest, runId);
      assert.equal(run.status, "failed", run.errorMessage);
      assert.ok(run.safetySnapshotRunId);
      assert.equal(service.state.entry("knowledge/ArchiveOnly"), undefined);
      assert.ok(service.state.entry("knowledge/DestinationOnly"));
      assert.equal(service.state.entry("knowledge/LateWrite"), undefined);
      const outcomes = events(dest, runId).filter(({ action }) => action.startsWith("restore_")).map(({ action }) => action);
      assert.deepEqual(outcomes, phase === "restore-blob-installed" ? ["restore_failed"] : ["restore_failed", "restore_rolled_back"]);
      await login(dest.owner, "owner");
    }
    assert.equal(accountDoc(dest).users.find(({ isOwner }) => isOwner).id, dest.ownerId);
    assert.ok((await fs.readdir(path.join(service.baseDir, "tmp"))).every((name) => !name.startsWith("rst-")));

    inject = "restore-records-copied";
    entered = undefined;
    release = undefined;
    failReload = true;
    const { json: { runId } } = await expect(dest.owner, 200, "POST", backups + "/restore",
      upload(archive.bytes, { sourceType: "upload", typedConfirm: "RESTORE", ownerChoice: "backup" }));
    await service.state.run(() => service.waitForRestore(runId));
    await expect(dest.client(), 503, "GET", "/api/ready");
    const blocked = await expect(dest.owner, 503, "GET", "/api/topics");
    assert.equal(blocked.json.code, "RECOVERY_REQUIRED");
    await dest.restart();
    assert.equal((await wait(dest, runId)).status, "failed");
    assert.ok(dest.backup().state.entry("knowledge/DestinationOnly"));
    assert.deepEqual(events(dest, runId).filter(({ action }) => action.startsWith("restore_")).map(({ action }) => action),
      ["restore_failed", "restore_rolled_back"]);
  });

  await t.test("process interruption before and after commit recovers exactly one outcome", async (t) => {
    const dest = await disposableApp(t);
    await expect(dest.owner, 200, "POST", "/api/admin/topic", { name: "DestinationOnly", question: "Old fixture" });
    for (const phase of ["restore-before-commit", "restore-after-commit"]) {
      await dest.stop();
      const runId = await interruptRestore(t, archive, phase);
      await dest.start();
      const run = await wait(dest, runId);
      const state = dest.backup().state;
      const committed = phase === "restore-after-commit";
      assert.equal(run.status, committed ? "completed" : "failed");
      assert.ok(run.safetySnapshotRunId);
      assert.equal(Boolean(state.entry("knowledge/ArchiveOnly")), committed);
      assert.equal(Boolean(state.entry("knowledge/DestinationOnly")), !committed);
      await login(dest.owner, "owner");
      const actual = events(dest, runId).filter(({ action }) => action.startsWith("restore_")).map(({ action }) => action);
      assert.deepEqual(actual, committed ? ["restore_completed"] : ["restore_failed", "restore_rolled_back"]);
      assert.ok((await fs.readdir(dest.backup().tmpDir)).every((name) => !name.startsWith("rst-")));
    }
  });
});
