const crypto = require("crypto");
const { stateRecords: fs } = require("../persistence/state-records");
const { missingAsNull } = require("../utils/fs-utils");
const { writeRecord, afterCommit, stageMutation } = require("../persistence/sqlite-operations");
const { normalizeKbRelativePath } = require("../utils/path-utils");
const { normalizeUsername } = require("./user-service");
const { currentState } = require("../persistence/state-store");
const { rebaseAssets } = require("../utils/asset-paths");

const VALID_STATUSES = new Set(["pending", "approved", "rejected", "superseded", "withdrawn"]);
const SETTINGS_VERSION = 1;
const DEFAULT_SETTINGS = Object.freeze({
  flagEditsRequireApproval: false
});

class ApprovalService {
  constructor(config, logger, { required = false } = {}) {
    this.config = config;
    this.required = required;
    this.logger = logger;
    this.filePath = config.paths.approvalsFileAbsolute;
    this.maxResolvedHistory = Math.max(100, Number(config.approvals.maxResolvedHistory) || 2000);
    this.writeQueue = Promise.resolve();
  }

  async getSettings() {
    const doc = await this.#readSettingsRecord();
    return { ok: true, settings: { ...doc.settings } };
  }

  async saveSettings(input) {
    if (typeof input?.flagEditsRequireApproval !== "boolean") {
      return { ok: false, message: "flagEditsRequireApproval must be a boolean." };
    }
    const settings = { flagEditsRequireApproval: input.flagEditsRequireApproval };
    await this.#withWriteLock(() => writeRecord(this.filePath, JSON.stringify({ version: SETTINGS_VERSION, settings })));
    this.logger.info("Approval settings updated", { event: "approval_settings_update", ...settings });
    return { ok: true, settings };
  }

  async isFlagApprovalRequired() {
    const { settings } = await this.getSettings();
    return Boolean(settings.flagEditsRequireApproval);
  }

  async listPending(limitInput = 200, canRead = () => true) {
    const limit = normalizeLimit(limitInput, 1, 500, 200);
    const rows = currentState().statement("SELECT details, revision, markdown IS NOT NULL AS has_markdown " +
      "FROM submissions WHERE status = 'pending' ORDER BY updated_at DESC, id DESC").iterate();
    return { ok: true, submissions: await selectVisible(rows, canRead, limit) };
  }

  async listMine(usernameInput, options = {}) {
    const username = normalizeUsername(usernameInput);
    if (!username) return { ok: false, message: "Username is required." };
    const requested = String(options.statuses || "").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
    const statuses = new Set(requested.length ? requested.filter((value) => VALID_STATUSES.has(value)) : ["pending", "rejected"]);
    const limit = normalizeLimit(options.limit, 1, 500, 100);
    const rows = currentState().statement("SELECT details, revision, markdown IS NOT NULL AS has_markdown " +
      "FROM submissions WHERE actor = ? ORDER BY updated_at DESC, id DESC").iterate(username);
    const canRead = options.canRead || (() => true);
    return { ok: true, submissions: await selectVisible(rows, (entry) => statuses.has(entry.status) && canRead(entry), limit) };
  }

  async getSubmissionById(input, options = {}) {
    const id = String(input || "").trim();
    if (!id) return null;
    if (options.includeContent === false) {
      const detail = await this.getSubmissionScope(id);
      return detail ? toSubmissionSummary(detail) : null;
    }
    const row = currentState().statement("SELECT details, revision, markdown, html FROM submissions WHERE id = ?").get(id);
    return row ? submissionRecord(row) : null;
  }

  async getSubmissionScope(id) {
    const row = currentState().statement("SELECT details, revision, markdown IS NOT NULL AS has_markdown FROM submissions WHERE id = ?").get(id);
    return row ? submissionScope(row) : null;
  }

  async getPendingForPath(input) {
    const kbPath = normalizeApprovalPath(input);
    if (!kbPath) return null;
    const row = currentState().statement("SELECT details, revision, markdown IS NOT NULL AS has_markdown " +
      "FROM submissions WHERE path = ? AND status = 'pending'").get(kbPath);
    return row ? { ...submissionScope(row), revision: row.revision } : null;
  }

  async getSolutionStatus(pathInput, usernameInput, canRead = () => true) {
    const kbPath = normalizeApprovalPath(pathInput);
    const username = normalizeUsername(usernameInput);
    if (!kbPath || !username) return { ok: false, message: "Path and username are required." };
    const pending = await this.getPendingForPath(kbPath);
    const activePending = pending && await canRead(pending) ? pending : null;
    const rejected = currentState().statement(
      "SELECT details, revision, markdown IS NOT NULL AS has_markdown FROM submissions " +
      "WHERE path = ? AND actor = ? AND status = 'rejected' ORDER BY updated_at DESC, id DESC"
    ).iterate(kbPath, username);
    const [rejection] = await selectVisible(rejected, canRead, 1);
    return {
      ok: true,
      status: {
        path: kbPath,
        ownPending: activePending?.submittedBy === username ? await this.getSubmissionById(activePending.id) : null,
        ownRejected: rejection ? await this.getSubmissionById(rejection.id) : null,
        activePending: activePending ? toSubmissionSummary(activePending) : null,
        blockedByOtherUser: Boolean(activePending && activePending.submittedBy !== username)
      }
    };
  }

  async submitOrUpdatePending(input) {
    const payload = input && typeof input === "object" ? input : {};
    const pathValue = normalizeApprovalPath(payload.path);
    const submittedBy = normalizeUsername(payload.submittedBy);
    const contentMarkdown = String(payload.contentMarkdown || "");

    if (!pathValue) {
      return { ok: false, message: "Path is required." };
    }
    if (!submittedBy) {
      return { ok: false, message: "Submitted user is required." };
    }

    const imageDeletes = normalizeDeleteList(payload.imageDeletes);
    const pendingFlags = normalizeFlagList(payload.pendingFlags);
    const flagIds = payload.flagIds;

    let result = null;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      const existingPending = doc.submissions.find((entry) => entry.path === pathValue && entry.status === "pending");
      const now = new Date().toISOString();

      if (existingPending && typeof existingPending.contentMarkdown !== "string") {
        result = { ok: false, blocked: true, message: "This submission is unavailable." };
        return;
      }

      if (existingPending && normalizeUsername(existingPending.submittedBy) !== submittedBy) {
        result = {
          ok: false,
          message: "A submission is already pending for this article. Your edits are still open.",
          blocked: true
        };
        return;
      }

      if (existingPending) {
        existingPending.status = "superseded";
        existingPending.updatedAt = now;
        existingPending.reviewedBy = submittedBy;
        existingPending.reviewedAt = now;
        existingPending.reviewReason = "Replaced by a new submission.";
      }

      const created = {
        id: buildSubmissionId(),
        path: pathValue,
        status: "pending",
        submittedBy,
        submittedAt: now,
        updatedAt: now,
        contentMarkdown,
        imageDeletes,
        pendingFlags,
        changesFlags: Array.isArray(payload.pendingFlags),
        baseRevision: payload.baseRevision,
        rollbackVersionId: payload.rollbackVersionId,
        ...(Array.isArray(flagIds) ? { flagIds } : {}),
        reviewedBy: null,
        reviewedAt: null,
        reviewReason: ""
      };
      doc.submissions.push(created);
      result = { ok: true, mode: existingPending ? "pending-updated" : "pending-submitted",
        submission: toSubmissionSummary(created) };

      pruneResolvedSubmissions(doc.submissions, this.maxResolvedHistory);
      await this.#writeDocument(doc);
    });

    if (result && result.ok) {
      await afterCommit(() => this.logger.info("Pending solution submission saved", {
        event: "approval_submit",
        path: result.submission.path,
        submissionId: result.submission.id,
        mode: result.mode,
        submittedBy
      }));
    }

    return result || { ok: false, message: "Unable to submit for approval." };
  }

  async approveSubmission(input) {
    return this.#transitionSubmission(input, {
      expectedStatus: "pending",
      nextStatus: "approved",
      requireReason: false,
      defaultReason: "Approved"
    });
  }

  async rejectSubmission(input) {
    return this.#transitionSubmission(input, {
      expectedStatus: "pending",
      nextStatus: "rejected",
      requireReason: true,
      defaultReason: "Rejected"
    });
  }

  async withdrawSubmission(input) {
    const payload = input && typeof input === "object" ? input : {};
    const username = normalizeUsername(payload.username);
    const submissionId = String(payload.submissionId || "").trim();
    if (!username || !submissionId) {
      return { ok: false, message: "submissionId and username are required." };
    }

    let result = null;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      const found = doc.submissions.find((entry) => entry.id === submissionId);
      if (!found) {
        result = { ok: false, statusCode: 404, message: "Submission not found." };
        return;
      }

      if (found.status !== "pending") {
        result = { ok: false, statusCode: 409, message: "Only pending submissions can be withdrawn." };
        return;
      }

      if (normalizeUsername(found.submittedBy) !== username) {
        result = { ok: false, statusCode: 403, message: "Only the submitter can withdraw this submission." };
        return;
      }

      const now = new Date().toISOString();
      found.status = "withdrawn";
      found.updatedAt = now;
      found.reviewedBy = username;
      found.reviewedAt = now;
      found.reviewReason = "Withdrawn by submitter.";

      pruneResolvedSubmissions(doc.submissions, this.maxResolvedHistory);
      await this.#writeDocument(doc);

      result = {
        ok: true,
        submission: toSubmissionSummary(found)
      };
    });

    if (result && result.ok) {
      await afterCommit(() => this.logger.info("Submission withdrawn", {
        event: "approval_withdraw",
        path: result.submission.path,
        submissionId: result.submission.id,
        actor: username
      }));
    }

    return result || { ok: false, message: "Unable to withdraw submission." };
  }

  async supersedePendingByPath(pathInput, reviewerInput, reasonInput = "Superseded by direct publish.") {
    const pathValue = normalizeApprovalPath(pathInput);
    const reviewer = normalizeUsername(reviewerInput);
    if (!pathValue) {
      return { ok: false, message: "Path is required." };
    }

    let superseded = null;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      const found = doc.submissions.find((entry) => entry.path === pathValue && entry.status === "pending");
      if (!found) {
        superseded = null;
        return;
      }

      const now = new Date().toISOString();
      found.status = "superseded";
      found.updatedAt = now;
      found.reviewedBy = reviewer || "system";
      found.reviewedAt = now;
      found.reviewReason = normalizeReason(reasonInput, "Superseded by direct publish.");
      superseded = toSubmissionSummary(found);

      pruneResolvedSubmissions(doc.submissions, this.maxResolvedHistory);
      await this.#writeDocument(doc);
    });

    if (!superseded) {
      return { ok: true, superseded: false };
    }

    return {
      ok: true,
      superseded: true,
      submission: superseded
    };
  }

  async moveSubmissionsByPathPrefix(oldPathInput, newPathInput, { exact = false } = {}) {
    const oldPrefix = normalizeApprovalPath(oldPathInput);
    const newPrefix = normalizeApprovalPath(newPathInput);
    if (!oldPrefix || !newPrefix || oldPrefix === newPrefix) {
      return { ok: true, moved: 0 };
    }

    const store = currentState();
    const rows = exact
      ? store.statement("SELECT id, path, details, markdown FROM submissions WHERE path = ?").all(oldPrefix)
      : store.statement("SELECT id, path, details, markdown FROM submissions WHERE path = ? OR (path >= ? AND path < ?)")
        .all(oldPrefix, oldPrefix + "/", oldPrefix + "0");
    for (const row of rows) {
      const destination = newPrefix + row.path.slice(oldPrefix.length);
      const detail = { ...JSON.parse(row.details), path: destination };
      const markdown = row.markdown === null ? null : rebaseAssets(row.markdown, oldPrefix, newPrefix);
      stageMutation(() => {
        store.statement("UPDATE submissions SET path = ?, details = ?, markdown = ?, revision = ? WHERE id = ?")
          .run(destination, JSON.stringify(detail), markdown, crypto.randomUUID(), row.id);
        if (markdown !== row.markdown) store.replaceReferences("submission:" + row.id, markdown);
      }, Buffer.byteLength(markdown ?? ""));
    }
    return { ok: true, moved: rows.length };
  }

  async deleteSubmissionsByPathPrefix(pathInput) {
    const prefix = normalizeApprovalPath(pathInput);
    if (!prefix) {
      return { ok: true, deleted: 0 };
    }

    let deleted = 0;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      const before = doc.submissions.length;
      doc.submissions = doc.submissions.filter((entry) => !matchesPathPrefix(entry.path, prefix));
      deleted = before - doc.submissions.length;
      if (deleted > 0) {
        await this.#writeDocument(doc);
      }
    });

    return { ok: true, deleted };
  }

  async deletePendingSubmissionsByUser(usernameInput) {
    const username = normalizeUsername(usernameInput);
    if (!username) {
      return { ok: true, deleted: 0 };
    }

    let deleted = 0;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      const before = doc.submissions.length;
      doc.submissions = doc.submissions.filter((entry) => {
        if (entry.status !== "pending") {
          return true;
        }
        return normalizeUsername(entry.submittedBy) !== username;
      });
      deleted = before - doc.submissions.length;
      if (deleted > 0) {
        await this.#writeDocument(doc);
      }
    });

    return { ok: true, deleted };
  }

  async #transitionSubmission(input, options) {
    const payload = input && typeof input === "object" ? input : {};
    const reviewer = normalizeUsername(payload.reviewer);
    const submissionId = String(payload.submissionId || "").trim();
    const reason = normalizeReason(payload.reason, options.defaultReason);
    if (!reviewer || !submissionId) {
      return { ok: false, message: "submissionId and reviewer are required." };
    }

    if (options.requireReason && !String(payload.reason || "").trim()) {
      return { ok: false, message: "Reason is required." };
    }

    let result = null;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      const found = doc.submissions.find((entry) => entry.id === submissionId);
      if (!found) {
        result = { ok: false, statusCode: 404, message: "Submission not found." };
        return;
      }

      if (found.status !== options.expectedStatus) {
        result = {
          ok: false,
          statusCode: 409,
          message: `Submission is ${found.status}, expected ${options.expectedStatus}.`
        };
        return;
      }

      const now = new Date().toISOString();
      found.status = options.nextStatus;
      found.updatedAt = now;
      found.reviewedBy = reviewer;
      found.reviewedAt = now;
      found.reviewReason = reason;

      pruneResolvedSubmissions(doc.submissions, this.maxResolvedHistory);
      await this.#writeDocument(doc);

      result = {
        ok: true,
        submission: toSubmissionSummary(found)
      };
    });

    if (result && result.ok) {
      const nextStatus = String(options.nextStatus || "").trim().toLowerCase();
      const event = nextStatus === "approved"
        ? "approval_approve"
        : nextStatus === "rejected"
          ? "approval_reject"
          : "approval_transition";
      await afterCommit(() => this.logger.info("Submission status transitioned", {
        event,
        path: result.submission.path,
        submissionId: result.submission.id,
        status: result.submission.status,
        actor: reviewer,
        reason
      }));
    }

    return result || { ok: false, message: "Unable to transition submission." };
  }

  async #readSettingsRecord() {
    const raw = await missingAsNull(fs.readFile(this.filePath, "utf8"));
    if (raw === null && !this.required) return createDefaultDocument();
    if (raw === null) throw new Error("Approval settings are missing.");
    const parsed = JSON.parse(raw);
    if (parsed?.version !== SETTINGS_VERSION) throw new Error("Unsupported approval settings version.");
    if (!parsed.settings || typeof parsed.settings.flagEditsRequireApproval !== "boolean") {
      throw new Error("Invalid approval settings.");
    }
    return parsed;
  }

  async #readDocument() {
    const settings = await this.#readSettingsRecord();
    const submissions = currentState().statement("SELECT details, markdown, html FROM submissions ORDER BY rowid").all().map(submissionRecord);
    return normalizeDocument({ ...settings, submissions });
  }

  async #writeDocument(docInput) {
    const doc = normalizeDocument(docInput);
    await writeRecord(this.filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  }

  async #withWriteLock(task) {
    const previous = this.writeQueue;
    let release;
    this.writeQueue = new Promise((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

function createDefaultDocument() {
  return {
    version: SETTINGS_VERSION,
    settings: {
      ...DEFAULT_SETTINGS
    },
    submissions: []
  };
}

async function selectVisible(rows, canRead, limit) {
  const selected = [];
  for (const row of rows) {
    const entry = submissionScope(row);
    if (!await canRead(entry)) continue;
    selected.push(toSubmissionSummary(entry));
    if (selected.length === limit) break;
  }
  return selected;
}

function submissionScope(row) {
  return { ...submissionDetails(row), hasMarkdown: row.has_markdown === 1 };
}

function submissionRecord(row) {
  return {
    ...submissionDetails(row),
    ...(row.markdown !== null ? { contentMarkdown: row.markdown } : { contentHtml: row.html })
  };
}

function submissionDetails(row) {
  const details = JSON.parse(row.details);
  return { ...details, revision: row.revision };
}

function normalizeDocument(input) {
  const source = input && typeof input === "object" ? input : {};
  const settingsSource = source.settings && typeof source.settings === "object"
    ? source.settings
    : {};

  const settings = {
    flagEditsRequireApproval: typeof settingsSource.flagEditsRequireApproval === "boolean"
      ? settingsSource.flagEditsRequireApproval
      : DEFAULT_SETTINGS.flagEditsRequireApproval
  };

  const submissions = Array.isArray(source.submissions)
    ? source.submissions.map(normalizeSubmission).filter(Boolean)
    : [];

  return {
    version: SETTINGS_VERSION,
    settings,
    submissions
  };
}

function normalizeSubmission(input) {
  if (!input || typeof input !== "object") {
    return null;
  }

  const id = String(input.id || "").trim();
  const path = normalizeApprovalPath(input.path);
  const status = normalizeStatus(input.status);
  const submittedBy = normalizeUsername(input.submittedBy);
  if (!id || !path || !submittedBy) {
    return null;
  }

  const submittedAt = toIsoOrNow(input.submittedAt);
  const updatedAt = toIsoOrNow(input.updatedAt || input.submittedAt);
  const reviewedBy = normalizeUsername(input.reviewedBy) || null;
  const reviewedAt = input.reviewedAt ? toIsoOrNow(input.reviewedAt) : null;

  return {
    id,
    path,
    status,
    submittedBy,
    submittedAt,
    updatedAt,
    ...(typeof input.contentMarkdown === "string"
      ? { contentMarkdown: input.contentMarkdown }
      : { contentHtml: input.contentHtml }),
    imageDeletes: normalizeDeleteList(input.imageDeletes),
    pendingFlags: normalizeFlagList(input.pendingFlags),
    changesFlags: input.changesFlags ?? Boolean(input.pendingFlags?.length),
    ...(typeof input.baseRevision === "string" ? { baseRevision: input.baseRevision } : {}),
    ...(typeof input.rollbackVersionId === "string" ? { rollbackVersionId: input.rollbackVersionId } : {}),
    ...(Array.isArray(input.flagIds) ? { flagIds: [...input.flagIds] } : {}),
    reviewedBy,
    reviewedAt,
    reviewReason: String(input.reviewReason || "").trim()
  };
}

function normalizeStatus(value) {
  const status = String(value || "pending").trim().toLowerCase();
  if (VALID_STATUSES.has(status)) {
    return status;
  }
  return "pending";
}

function normalizeApprovalPath(pathInput) {
  const normalized = normalizeKbRelativePath(pathInput);
  if (!normalized || normalized.includes("..")) {
    return "";
  }
  return normalized;
}

function normalizeDeleteList(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list
    .map((entry) => String(entry || "").trim())
    .filter(Boolean)
    .map((entry) => entry.replace(/^.*[\\/]/, ""))
    .filter(Boolean))];
}

function normalizeFlagList(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list
    .map((entry) => String(entry || "").trim())
    .filter(Boolean))];
}

function toSubmissionSummary(entry) {
  return {
    id: entry.id,
    revision: entry.revision,
    path: entry.path,
    status: entry.status,
    submittedBy: entry.submittedBy,
    submittedAt: entry.submittedAt,
    updatedAt: entry.updatedAt,
    reviewedBy: entry.reviewedBy,
    reviewedAt: entry.reviewedAt,
    reviewReason: entry.reviewReason,
    imageDeletesCount: Array.isArray(entry.imageDeletes) ? entry.imageDeletes.length : 0,
    pendingFlagsCount: Array.isArray(entry.pendingFlags) ? entry.pendingFlags.length : 0,
    imageDeletes: Array.isArray(entry.imageDeletes) ? [...entry.imageDeletes] : [],
    pendingFlags: Array.isArray(entry.pendingFlags) ? [...entry.pendingFlags] : [],
    changesFlags: entry.changesFlags ?? Boolean(entry.pendingFlags?.length),
    rollbackVersionId: entry.rollbackVersionId
  };
}

function pruneResolvedSubmissions(submissions, maxResolvedHistory) {
  if (!Array.isArray(submissions)) {
    return;
  }

  const pending = [];
  const resolved = [];
  for (const entry of submissions) {
    if (entry.status === "pending") {
      pending.push(entry);
    } else {
      resolved.push(entry);
    }
  }

  resolved.sort(compareByUpdatedAtDesc);
  const keptResolved = resolved.slice(0, maxResolvedHistory);

  submissions.length = 0;
  submissions.push(...pending, ...keptResolved);
}

function compareByUpdatedAtDesc(a, b) {
  const aTime = Date.parse(a.updatedAt || a.submittedAt || 0);
  const bTime = Date.parse(b.updatedAt || b.submittedAt || 0);
  return bTime - aTime;
}

function normalizeReason(reasonInput, fallback) {
  const reason = String(reasonInput || "").trim();
  if (reason) {
    return reason;
  }
  return String(fallback || "").trim();
}

function toIsoOrNow(value) {
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function buildSubmissionId() {
  return `apr-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
}

function normalizeLimit(valueInput, min, max, fallback) {
  const parsed = Number.parseInt(valueInput, 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  if (parsed < min) {
    return min;
  }
  if (parsed > max) {
    return max;
  }
  return parsed;
}

function matchesPathPrefix(candidate, prefix) {
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}

module.exports = {
  ApprovalService
};
