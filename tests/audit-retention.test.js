const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { readFile, readdir, writeFile, utimes } = require("node:fs/promises");
const path = require("node:path");
const { disposableApp, expect, login, password } = require("./helpers/disposable-publication");
const { UserService } = require("../server/services/user-service");
const { AuditService, csvCell } = require("../server/services/audit-service");
const { DAY_MS, MAX_AUDIT_EVENTS } = require("../server/persistence/audit-events");
const { SQLiteOperations } = require("../server/persistence/sqlite-operations");
const { operationId } = require("../server/persistence/journal");

const audit = "/api/admin/audit";
const settings = "/api/management/audit/settings";
const management = "/api/management";
const secret = "fixture-secret-and-private-text";

async function auditDelegate(fixture) {
  const { owner } = fixture;
  await expect(owner, 200, "POST", management + "/roles/", { id: "audit-delegate", name: "Audit delegate", permissions: [] });
  await expect(owner, 200, "POST", management + "/roles/", {
    id: "audit-delegate", name: "Audit delegate", permissions: ["audit.manage"], confirmSensitiveDelegation: true
  });
  await expect(owner, 200, "POST", management + "/users/", { username: "auditor", password, role: "audit-delegate",
    confirmSensitiveDelegation: true });
  const client = fixture.client();
  await login(client, "auditor");
  return client;
}

test("audit and support exports respect authority and omit diagnostic details", { timeout: 20000 }, async (t) => {
  const fixture = await disposableApp(t);
  const { owner, ownerId } = fixture;
  const delegate = await auditDelegate(fixture);
  const { json: { user } } = await expect(owner, 200, "POST", management + "/users/",
    { username: "deleted-user", password, role: "admin" });
  const nonOwner = fixture.client();
  await login(nonOwner, "deleted-user");
  await expect(nonOwner, 403, "GET", audit + "/events");
  await expect(nonOwner, 403, "GET", audit + "/export.csv");
  await expect(nonOwner, 403, "POST", settings, { retentionDays: 1, confirmPrune: true, expectedRetentionDays: 180 });
  await expect(owner, 200, "POST", management + "/users/delete", { id: user.id, confirm: true });
  const accountHistory = (await expect(delegate, 200, "GET", audit + "/events?action=login_success&actor=deleted-user")).json;
  assert.equal(accountHistory.total, 1);
  assert.equal(accountHistory.rows[0].actor, user.id);
  assert.equal(accountHistory.rows[0].actorLabel, "deleted-user (deleted account)");

  const privateState = fixture.backup().state;
  await privateState.run(async () => {
    const service = new AuditService(fixture.backup().config, { error() {} });
    service.store = privateState;
    service.stagePublicationBypass({ actor: ownerId, target: "=Sheet named " + secret, reason: secret });
    service.ingestLogEvent({ level: "error", message: secret,
      meta: { event: "kb_write_failed", actor: ownerId, error: secret, reason: secret, path: secret, ip: "192.0.2.8" } });
  });
  const detail = (await expect(owner, 200, "GET", audit + "/events?action=publication_bypass")).json.rows[0];
  assert.match(detail.reason, new RegExp(secret));
  const redacted = (await expect(delegate, 200, "GET", audit + "/events?action=publication_bypass")).json.rows[0];
  assert.equal(redacted.reason, "");
  assert.equal(redacted.target, "");
  assert.equal((await expect(delegate, 200, "GET", audit + "/events?q=" + secret)).json.total, 0);

  const exportResult = await expect(delegate, 200, "GET", audit + "/export.csv?action=publication_bypass");
  assert.equal(exportResult.headers.get("cache-control"), "private, no-store");
  assert.match(exportResult.bytes.toString(), /timestamp_utc,actor_id,action,status\r\n/);
  assert.match(exportResult.bytes.toString(), /publication_bypass/);
  assert.doesNotMatch(exportResult.bytes.toString(), new RegExp(secret + "|=Sheet|192\\.0\\.2\\.8|deleted-user"));
  assert.doesNotMatch((await expect(owner, 200, "GET", audit + "/events?action=kb_write_failed")).bytes.toString(), new RegExp(secret));

  for (const endpoint of ["/integrity/scan", "/integrity/stream", "/integrity/export.csv", "/search/index/status"]) {
    await expect(delegate, 403, "GET", "/api/admin" + endpoint);
  }
  await expect(delegate, 403, "POST", "/api/admin/search/index/rebuild");
  await expect(delegate, 403, "DELETE", "/api/admin/integrity/history");
  await expect(owner, 200, "POST", "/api/admin/search/index/rebuild");
  const support = await expect(owner, 200, "GET", "/api/admin/integrity/export.csv");
  assert.match(support.bytes.toString(), /^metric,count\r\n"scannedNodes","\d+"/);
  assert.doesNotMatch(support.bytes.toString(), /missing_image_path|reason|secret/);

  for (const value of ["=x", "+x", "-x", "@x", "  =x", "\ufeff=x", "\u0000=x", "\tx", "\rx", "\nx", "\uff1dx", '\u200b@"x"']) {
    assert.ok(csvCell(value).startsWith('"\''), JSON.stringify(value));
  }
  assert.equal(csvCell('name,"quote"'), '"name,""quote"""');

  await expect(delegate, 400, "POST", settings, { retentionDays: 7, confirmPrune: true, expectedRetentionDays: 100 });
  await expect(delegate, 400, "POST", settings, { retentionDays: 7, expectedRetentionDays: 180 });
  assert.equal((await expect(delegate, 200, "POST", settings,
    { retentionDays: 7, confirmPrune: true, expectedRetentionDays: 180 })).json.settings.retentionDays, 7);
  await expect(owner, 200, "POST", management + "/roles/", { id: "audit-delegate", name: "Audit delegate", permissions: [] });
  await expect(delegate, 401, "GET", audit + "/events");
  await login(delegate, "auditor");
  await expect(delegate, 403, "GET", audit + "/events");
});

test("fresh SQLite audit capture survives restart and retention retries a failed prune", { timeout: 20000 }, async (t) => {
  const fixture = await disposableApp(t);
  const { owner, restart, ownerId } = fixture;
  const now = Date.now();
  const logins = audit + "/events?action=login_success";
  const [captured] = (await expect(owner, 200, "GET", logins)).json.rows;
  assert.equal(captured.actor, ownerId);
  const initialStore = fixture.backup().state;
  const service = new AuditService(fixture.backup().config, { error() {} });
  service.store = initialStore;
  const expired = new Date(now - 181 * DAY_MS).toISOString();
  service.appendEvent({ timestamp: expired, action: "expired_at_startup" });

  await restart();
  await login(owner, "owner");
  const { rows, total } = (await expect(owner, 200, "GET", logins)).json;
  assert.equal(total, 2);
  assert.deepEqual(rows.find(({ id }) => id === captured.id), captured);
  assert.equal((await expect(owner, 200, "GET", audit + "/events?action=expired_at_startup")).json.total, 0);
  const store = fixture.backup().state;
  assert.deepEqual(store.statement("SELECT path FROM entries WHERE parent = 'audit' ORDER BY path").all()
    .map(({ path }) => path), ["audit/settings.json"]);

  let clock = now;
  const auditService = new AuditService(fixture.backup().config, { error() {} }, { now: () => clock, intervalMs: 20 });
  t.after(() => auditService.shutdown());
  await store.run(() => auditService.initialize());
  auditService.appendEvent({ timestamp: expired, action: "old_fixture" });
  store.db.exec(`CREATE TEMP TRIGGER refuse_audit_prune BEFORE DELETE ON audit_events
    WHEN OLD.action = 'old_fixture' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  await eventually(() => auditService.getSettingsSnapshot().runtime.prunePending);
  assert.equal(auditService.queryEvents({ action: "old_fixture" }).total, 1);
  const failure = () => auditService.updateSettings({ retentionDays: 7, expectedRetentionDays: 180, confirmPrune: true }, ownerId);
  assert.throws(failure, /fixture failure/);
  assert.equal(auditService.getSettingsSnapshot().settings.retentionDays, 180);
  assert.equal(auditService.queryEvents({ action: "audit_settings_update" }).total, 0);

  store.db.exec("DROP TRIGGER refuse_audit_prune");
  await eventually(() => !auditService.getSettingsSnapshot().runtime.prunePending);
  assert.equal(auditService.queryEvents({ action: "old_fixture" }).total, 0);
  store.db.exec(`WITH RECURSIVE samples(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM samples WHERE n < ${MAX_AUDIT_EVENTS})
    INSERT INTO audit_events(id,occurred_at,action,payload)
    SELECT 'fixture-'||n, ${now - 1000}, 'fixture', '{"action":"fixture"}' FROM samples`);
  auditService.appendEvent({ action: "new_fixture", actor: ownerId });
  assert.equal(auditService.getSettingsSnapshot().runtime.totalRows, MAX_AUDIT_EVENTS);
  await auditService.shutdown();
  const lastPrune = auditService.getSettingsSnapshot().runtime.lastPrunedAt;
  clock += DAY_MS;
  await delay(45);
  assert.equal(auditService.getSettingsSnapshot().runtime.lastPrunedAt, lastPrune);
});

test("flag removal and lifecycle outcomes use transaction receipts, and audit ingestion failures are visible", { timeout: 20000 }, async (t) => {
  let fault;
  const { owner, ownerId, restart, backup } = await disposableApp(t, async (phase) => {
    if (phase === fault) throw new Error("Synthetic transaction failure");
  });
  const { json: { flag } } = await expect(owner, 200, "POST", management + "/flags/", { name: "Audit fixture flag" });
  const { json: { version } } = await expect(owner, 200, "POST", management + "/flags/delete-plan", { id: flag.id });
  const receipt = operationId();
  fault = "before-commit";
  await expect(owner, 500, "POST", management + "/flags/delete", { id: flag.id, version }, receipt);
  assert.equal((await expect(owner, 200, "GET", audit + "/events?action=flag_definition_delete")).json.total, 0);

  fault = "after-commit";
  await expect(owner, 503, "POST", management + "/flags/delete", { id: flag.id, version }, receipt);
  fault = null;
  await restart();
  await login(owner, "owner");
  assert.equal((await expect(owner, 200, "POST", management + "/flags/delete", { id: flag.id, version }, receipt)).json.replayed, true);
  const { total, rows: [event] } = (await expect(owner, 200, "GET", audit + "/events?action=flag_definition_delete")).json;
  assert.equal(total, 1);
  assert.equal(event.actor, ownerId);
  assert.equal(event.target, flag.id);
  assert.deepEqual(event.meta, { live: 0, retained: 0 });

  const state = backup().state;
  await state.run(async () => {
    const errors = [];
    const service = new AuditService(backup().config, { error: (message) => errors.push(message) });
    service.store = state;
    const journal = new SQLiteOperations(state);
    const request = { id: operationId(), actor: ownerId, action: "fixture-restore", parameters: [] };
    const outcome = { action: "restore_completed", actor: ownerId,
      target: "rst-20261222-000000-0123456789abcdef", status: "success", reason: secret };
    const stageOutcome = () => { service.stageLifecycleOutcome(outcome); return { ok: true }; };
    await journal.run(request, stageOutcome);
    assert.equal((await journal.run(request, stageOutcome)).replayed, true);
    service.recordLifecycleOutcome({ ...outcome, action: "activation_rolled_back", status: "failure" });
    const restoration = service.queryEvents({ action: "restore_completed" });
    assert.equal(restoration.total, 1);
    assert.equal(restoration.rows[0].target, outcome.target);
    assert.equal(service.queryEvents({ action: "activation_rolled_back" }).rows[0].status, "failure");
    assert.doesNotMatch(service.exportCsv({}), new RegExp(secret));

    state.db.exec(`CREATE TEMP TRIGGER refuse_audit_insert BEFORE INSERT ON audit_events
      WHEN NEW.action = 'backup_cleanup_fixture' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
    service.ingestLogEvent({ level: "error", meta: { event: "backup_cleanup_fixture" } });
    assert.equal(service.getSettingsSnapshot().runtime.captureFailures, 1);
    assert.equal(service.queryEvents({ action: "backup_cleanup_fixture" }).total, 0);
    assert.equal(errors.length, 1);
    state.db.exec("DROP TRIGGER refuse_audit_insert");
  });
});

test("offline Owner recovery is atomic and shutdown flushes the application file log", { timeout: 20000 }, async (t) => {
  const { owner, ownerId, restart, backup } = await disposableApp(t);
  const logs = backup().config.paths.logsDirAbsolute;
  const staleLog = path.join(logs, "app-2000-01-01.log");
  await writeFile(staleLog, "expired synthetic log");
  await utimes(staleLog, new Date(0), new Date(0));
  await restart(async (store, config) => {
    const segments = (await readdir(logs)).filter((name) => /^app-.*\.log$/.test(name) && name !== path.basename(staleLog));
    const flushed = await Promise.all(segments.map((name) => readFile(path.join(logs, name), "utf8")));
    assert.match(flushed.join("\n"), /event="login_success"/);
    await store.run(async () => {
      const service = new UserService(config, { info() {} });
      const ticket = await service.issueTicket("recovery");
      store.db.exec(`CREATE TEMP TRIGGER fail_recovery_audit BEFORE INSERT ON audit_events
        WHEN NEW.action = 'owner_recovered' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
      await assert.rejects(service.recoverOwner(ticket.token, "Recovered1!"), /fixture failure/);
      assert.ok(await service.verifyCredentials("owner", password));
      store.db.exec("DROP TRIGGER fail_recovery_audit");
      assert.equal((await service.recoverOwner(ticket.token, "Recovered1!")).ok, true);
    });
  });
  assert.doesNotMatch((await readdir(logs)).join("\n"), /app-2000-01-01\.log/);
  await expect(owner, 200, "POST", "/api/auth/login", { username: "owner", password: "Recovered1!" });
  const { total, rows: [event] } = (await expect(owner, 200, "GET", audit + "/events?action=owner_recovered")).json;
  assert.equal(total, 1);
  assert.equal(event.actor, "server-operator");
  assert.equal(event.target, ownerId);
  assert.doesNotMatch(JSON.stringify(event), /Recovered1!/);
});

async function eventually(check) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("Scheduled cleanup did not reach the expected state");
}
