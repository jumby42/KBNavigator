const { currentState } = require("../persistence/state-store");
const {
  makeAuditEvent, insertEvent, enforceAuditCapacity, stageAuditEvent, LIFECYCLE_ACTIONS, DAY_MS, MAX_AUDIT_EVENTS
} = require("../persistence/audit-events");

const SETTINGS_KEY = "audit/settings.json";
const DEFAULT_RETENTION_DAYS = 180;
const MAX_RETENTION_DAYS = 3650;
const MAX_QUERY_LIMIT = 500;
const NOISY = /^(?:kb_admin_tree_|kb_integrity_(?!history_cleared$)|kb_read_error$)/;
const LOG_EVENTS = /^(?:(?:login_success|login_failed|logout_success|permission_denied|session_invalidate_user|kb_integrity_history_cleared|ui_display_preferences_save)$|(?:kb_|approval_|backup_|lock_|draft_))/;

class AuditService {
  constructor(config, logger, { now = Date.now, intervalMs } = {}) {
    this.logger = logger;
    this.now = now;
    this.defaultRetentionDays = validDays(config.audit?.retentionDays) || DEFAULT_RETENTION_DAYS;
    this.intervalMs = intervalMs ?? Math.min(2147483647, (Number(config.audit?.pruneIntervalHours) || 24) * 3600000);
    this.captureFailures = 0;
    this.prunePending = false;
    this.lastPrunedAt = null;
  }

  async initialize() {
    this.store = currentState();
    this.store.transaction(() => {
      if (!this.store.entry(SETTINGS_KEY)) this.writeSettings(this.defaultRetentionDays);
    });
    this.pruneByRetention();
    this.resumePruning();
  }

  resumePruning() {
    this.pruneTimer = setInterval(() => this.pruneByRetention(), this.intervalMs);
    this.pruneTimer.unref();
  }

  async shutdown() {
    clearInterval(this.pruneTimer);
    this.pruneTimer = null;
    // Inserts and pruning commit synchronously. Closing SQLite follows shutdown.
  }

  retentionDays() {
    const days = validDays(JSON.parse(this.store.buffer(SETTINGS_KEY)).retentionDays);
    if (!days) throw new Error("Invalid stored audit retention settings.");
    return days;
  }

  writeSettings(days) {
    this.store.setRecord(SETTINGS_KEY, Buffer.from(JSON.stringify({ version: 1, retentionDays: days })));
  }

  getSettingsSnapshot() {
    const { totalRows, oldest, newest } = this.store.statement(
      "SELECT count(*) AS totalRows, min(occurred_at) AS oldest, max(occurred_at) AS newest FROM audit_events"
    ).get();
    return {
      ok: true,
      settings: { retentionDays: this.retentionDays() },
      runtime: {
        totalRows,
        maxRows: MAX_AUDIT_EVENTS,
        oldestTimestamp: oldest === null ? null : new Date(oldest).toISOString(),
        newestTimestamp: newest === null ? null : new Date(newest).toISOString(),
        lastPrunedAt: this.lastPrunedAt,
        prunePending: this.prunePending,
        captureFailures: this.captureFailures
      },
      actions: this.store.statement("SELECT DISTINCT action FROM audit_events ORDER BY action").all().map((row) => row.action)
    };
  }

  updateSettings(input, actor) {
    const next = validDays(input?.retentionDays);
    if (!next) return { ok: false, message: "Retention days must be an integer between 1 and 3650." };
    const failure = this.store.transaction(() => {
      const current = this.retentionDays();
      if (next < current &&
          (input.confirmPrune !== true || validDays(input.expectedRetentionDays) !== current)) {
        return { ok: false, message: "Review the current retention period and confirm permanent removal of older audit events." };
      }
      if (next === current) {
        this.deleteExpired(current);
        return null;
      }
      this.writeSettings(next);
      insertEvent(this.store, makeAuditEvent({ actor, action: "audit_settings_update",
        target: "audit.settings", meta: { retentionDays: next } }));
      this.deleteExpired(next);
      enforceAuditCapacity(this.store);
      return null;
    });
    if (failure) return failure;
    this.prunePending = false;
    this.lastPrunedAt = new Date(this.now()).toISOString();
    return this.getSettingsSnapshot();
  }

  appendEvent(input) {
    const event = makeAuditEvent(input);
    if (!event) throw new TypeError("Invalid audit event.");
    return this.store.transaction(() => {
      insertEvent(this.store, event);
      enforceAuditCapacity(this.store);
      return { ok: true, event };
    });
  }

  stagePublicationBypass({ actor, target, reason, revision, submissionId, versionId }) {
    stageAuditEvent(makeAuditEvent({ actor, target, reason, role: "Owner", action: "publication_bypass",
      meta: { revision, submissionId, versionId } }));
  }

  stageDraftReassignment({ actor, role, target, previousOwner, originalOwner, owner }) {
    stageAuditEvent(makeAuditEvent({ actor, role, target, action: "draft_reassign",
      meta: { previousOwner, originalOwner, owner } }));
  }

  stageFlagDeletion({ actor, flagId, counts }) {
    stageAuditEvent(makeAuditEvent({ actor, target: flagId, action: "flag_definition_delete", meta: counts }));
  }

  // Call inside a journal operation for a transactional outcome, or use
  // recordLifecycleOutcome after verifying an external transition's outcome.
  stageLifecycleOutcome(input) {
    stageAuditEvent(lifecycleEvent(input));
  }

  recordLifecycleOutcome(input) {
    const event = lifecycleEvent(input);
    return this.store.transaction(() => {
      insertEvent(this.store, event);
      enforceAuditCapacity(this.store);
      return event;
    });
  }

  ingestLogEvent({ level, meta = {} }) {
    const { event: action } = meta;
    if (typeof action !== "string" || !LOG_EVENTS.test(action) || NOISY.test(action)
        || action === "backup_cleanup_failed" || action === "backup_retention_failed") return;
    const denied = action.endsWith("_denied");
    const failed = level === "error" || /_(?:failed|error)$/.test(action);
    try {
      this.appendEvent({
        action,
        actor: action === "login_failed" ? "unauthenticated" : meta.actor,
        role: meta.role,
        target: meta.runId || meta.archiveId || meta.userId,
        status: denied ? "denied" : failed ? "failure" : action.endsWith("_skipped") ? "skipped" : "success"
      });
    } catch {
      this.captureFailures++;
      if (this.captureFailures === 1) {
        this.logger.error("An audit event could not be recorded. Check audit status and SQLite storage.",
          { event: "audit_capture_failed" });
      }
    }
  }

  queryEvents(query = {}, options = {}) {
    const filter = eventFilter(query, options);
    const total = this.store.statement("SELECT count(*) AS total FROM audit_events" + filter.where).get(...filter.values).total;
    const limit = clampInt(query.limit, MAX_QUERY_LIMIT, 100);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = clampInt(query.page, totalPages, 1);
    const rows = this.store.statement("SELECT payload FROM audit_events" + filter.where +
      " ORDER BY occurred_at DESC, sequence DESC LIMIT ? OFFSET ?")
      .all(...filter.values, limit, (page - 1) * limit).map(({ payload }) => {
        const event = JSON.parse(payload);
        if (!options.includePublicationEvidence && event.action === "publication_bypass") {
          event.target = "";
          event.reason = "";
          event.meta = {};
        }
        return event;
      });
    return { ok: true, page, limit, total, totalPages, rows };
  }

  exportCsv(query = {}, options = {}) {
    const filter = eventFilter(query, options);
    const lines = ["timestamp_utc,actor_id,action,status"];
    const rows = this.store.statement("SELECT payload FROM audit_events" + filter.where +
      " ORDER BY occurred_at DESC, sequence DESC").iterate(...filter.values);
    for (const { payload } of rows) {
      const { timestamp, actor, action, status } = JSON.parse(payload);
      lines.push([timestamp, actor, action, status].map(csvCell).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  deleteExpired(days) {
    this.store.statement("DELETE FROM audit_events WHERE occurred_at < ?").run(this.now() - days * DAY_MS);
  }

  pruneByRetention() {
    try {
      this.store.transaction(() => this.deleteExpired(this.retentionDays()));
      this.lastPrunedAt = new Date(this.now()).toISOString();
      this.prunePending = false;
    } catch {
      if (!this.prunePending) {
        this.logger.error("Expired audit events could not be removed. Cleanup will retry.",
          { event: "audit_retention_failed" });
      }
      this.prunePending = true;
    }
  }
}

function lifecycleEvent(input) {
  if (!LIFECYCLE_ACTIONS.has(input?.action) || !["success", "failure", "denied", "skipped"].includes(input.status)) {
    throw new TypeError("Invalid audit lifecycle outcome.");
  }
  return makeAuditEvent(input);
}

function validDays(value) {
  const days = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN;
  return Number.isInteger(days) && days >= 1 && days <= MAX_RETENTION_DAYS ? days : null;
}

function clampInt(value, max, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isSafeInteger(number) ? Math.max(1, Math.min(max, number)) : fallback;
}

function dateFilter(value, end) {
  if (typeof value !== "string") return NaN;
  return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value + (end ? "T23:59:59.999Z" : "T00:00:00.000Z") : value);
}

function eventFilter(query, { includePublicationEvidence = false, actorIds = [] } = {}) {
  const conditions = [];
  const values = [];
  const detail = includePublicationEvidence
    ? "json_extract(payload,'$.target') || ' ' || json_extract(payload,'$.reason')"
    : "CASE WHEN action = 'publication_bypass' THEN '' ELSE json_extract(payload,'$.target') END";
  for (const [key, clause] of Object.entries({
    action: "instr(action, ?) > 0",
    status: "json_extract(payload, '$.status') = ?",
    q: "instr(lower(json_extract(payload,'$.actor') || ' ' || action || ' ' || " + detail + "), ?) > 0"
  })) {
    if (typeof query[key] === "string" && query[key].trim()) {
      conditions.push(clause);
      values.push(query[key].trim().toLowerCase().slice(0, 512));
    }
  }
  if (typeof query.actor === "string" && query.actor.trim()) {
    conditions.push("(instr(lower(json_extract(payload, '$.actor')), ?) > 0 OR " +
      "json_extract(payload, '$.actor') IN (SELECT value FROM json_each(?)))");
    values.push(query.actor.trim().toLowerCase().slice(0, 512), JSON.stringify(actorIds));
  }
  for (const [key, clause] of [["from", "occurred_at >= ?"], ["to", "occurred_at <= ?"]]) {
    const value = dateFilter(query[key], key === "to");
    if (Number.isFinite(value)) {
      conditions.push(clause);
      values.push(value);
    }
  }
  return { where: conditions.length ? " WHERE " + conditions.join(" AND ") : "", values };
}

function csvCell(value) {
  const raw = String(value ?? "");
  const safe = /^[\s\p{Cf}\p{Cc}]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

module.exports = { AuditService, csvCell };
