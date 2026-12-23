const { randomUUID } = require("node:crypto");
const { currentState } = require("./state-store");
const { stageMutation } = require("./sqlite-operations");

const MAX_AUDIT_EVENTS = 20000;
const DAY_MS = 86400000;
const OUTCOMES = new Set(["success", "failure", "denied", "skipped"]);
const UUID = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const ACTOR = new RegExp("^(?:u_" + UUID + "|system|server-operator|unauthenticated)$");
const TARGET = new RegExp("^(?:[uf]_" + UUID + "|" + UUID + "|audit[.]settings|(?:bkp|rst)-\\d{8}-\\d{6}-(?:[a-f0-9]{6}|[a-f0-9]{16})(?:[.]zip)?)$");
const IDENTIFIER = /^[-a-z0-9_]{1,80}$/;
const PUBLICATION_REFERENCES = Object.freeze({
  revision: new RegExp("^(?:" + UUID + "|[a-f0-9]{64})$"),
  submissionId: /^apr-[a-z0-9]{1,16}-[a-f0-9]{8}$/,
  versionId: /^[a-z0-9]{1,16}-[a-f0-9]{10}$/
});
const LIFECYCLE_ACTIONS = new Set(["owner_recovered", "restore_owner_selected", "restore_accounts_activated",
  "restore_completed", "restore_failed", "restore_rolled_back",
  "activation_completed", "activation_failed", "activation_rolled_back"]);
const REFERENCE_FIELDS = ["previousOwner", "originalOwner", "owner"];
const CHOICES = new Set(["destination", "backup", "new"]);

function actorId(value) {
  return typeof value === "string" && ACTOR.test(value) ? value : "system";
}

function targetId(value) {
  return typeof value === "string" && TARGET.test(value) ? value : "";
}

function makeAuditEvent(input) {
  if (typeof input?.action !== "string" || !IDENTIFIER.test(input.action)) return null;
  const { action } = input;
  const timestamp = input.timestamp === undefined ? Date.now() : Date.parse(input.timestamp);
  if (!Number.isFinite(timestamp)) return null;
  const event = {
    id: randomUUID(),
    timestamp: new Date(timestamp).toISOString(),
    actor: actorId(input.actor),
    role: typeof input.role === "string" && IDENTIFIER.test(input.role.toLowerCase()) ? input.role : "",
    action,
    target: targetId(input.target),
    status: OUTCOMES.has(input.status) ? input.status : "success",
    reason: "",
    meta: {}
  };

  // Explicitly submitted publication evidence stays in the private audit view.
  if (action === "publication_bypass") {
    event.target = privateText(input.target, 512);
    event.reason = privateText(input.reason, 500);
    for (const [field, pattern] of Object.entries(PUBLICATION_REFERENCES)) {
      const value = input.meta?.[field];
      if (typeof value === "string" && pattern.test(value)) event.meta[field] = value;
    }
  }
  if (action === "draft_reassign") {
    for (const key of REFERENCE_FIELDS) {
      const id = actorId(input.meta?.[key]);
      if (id.startsWith("u_")) event.meta[key] = id;
    }
  }
  if (action === "flag_definition_delete") {
    for (const key of ["live", "retained"]) {
      if (Number.isSafeInteger(input.meta?.[key]) && input.meta[key] >= 0) event.meta[key] = input.meta[key];
    }
  }
  if (action === "audit_settings_update" && Number.isInteger(input.meta?.retentionDays)) {
    event.meta.retentionDays = input.meta.retentionDays;
  }
  if (action === "restore_owner_selected" && CHOICES.has(input.meta?.ownerChoice)) {
    event.meta.ownerChoice = input.meta.ownerChoice;
  }
  return event;
}

function privateText(value, limit) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, limit) : "";
}

function insertEvent(store, event) {
  const data = JSON.stringify(event);
  store.statement("INSERT INTO audit_events(id, occurred_at, action, payload) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
    .run(event.id, Date.parse(event.timestamp), event.action, data);
}

function enforceAuditCapacity(store) {
  return store.statement("DELETE FROM audit_events WHERE (occurred_at, sequence) <= " +
    "(SELECT occurred_at, sequence FROM audit_events ORDER BY occurred_at DESC, sequence DESC LIMIT 1 OFFSET ?)")
    .run(MAX_AUDIT_EVENTS).changes;
}

function stageAuditEvent(event) {
  const store = currentState();
  stageMutation(() => {
    insertEvent(store, event);
    enforceAuditCapacity(store);
  }, Buffer.byteLength(JSON.stringify(event)));
}

module.exports = { makeAuditEvent, insertEvent, enforceAuditCapacity, stageAuditEvent, LIFECYCLE_ACTIONS, DAY_MS, MAX_AUDIT_EVENTS };
