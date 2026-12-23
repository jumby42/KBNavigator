const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const disk = require("node:fs/promises");
const path = require("node:path");
const { backup } = require("node:sqlite");
const { Worker, isMainThread, workerData, parentPort } = require("node:worker_threads");
const { ensureDir, missingAsNull, renameDurably, syncDirectory } = require("../utils/fs-utils");
const { StateStore, openDatabase, schemaIsCurrent } = require("./state-store");

const DATABASE_NAME = "instance.sqlite3";
const BLOB_NAME = /^attachments\/([a-f0-9]{64})$/;
const ARCHIVE_FORMAT = "kbnavigator-sqlite";
const ARCHIVE_VERSION = 1;
const MAX_ATTACHMENTS = 100000;

class BackupCaptureError extends Error {}
class RestoreValidationError extends Error {}

function attachmentRows(db) {
  return db.prepare("SELECT hash, size FROM attachments ORDER BY hash").all();
}

async function describe(filename, archivePath, signal) {
  const stat = await disk.lstat(filename);
  if (!stat.isFile()) throw new Error("Backup material must be a regular file.");
  const digest = createHash("sha256");
  for await (const chunk of fs.createReadStream(filename, { signal })) digest.update(chunk);
  return { absolutePath: filename, archivePath, sizeBytes: stat.size, sha256: digest.digest("hex") };
}

function verifyDatabase(db) {
  if (!schemaIsCurrent(db)) throw new Error("Unsupported backup database schema.");
  if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Backup database integrity validation failed.");
  const invalid = db.prepare("SELECT 1 FROM entries child LEFT JOIN entries parent ON parent.path = child.parent " +
    "WHERE (child.path <> '' AND coalesce(parent.directory, 0) <> 1) OR " +
    "child.path <> CASE WHEN child.parent = '' THEN child.name ELSE child.parent || '/' || child.name END OR " +
    "child.name IN ('.', '..') OR instr(child.name, '/') > 0 OR instr(child.name, char(92)) > 0 LIMIT 1").get();
  if (invalid || !db.prepare("SELECT 1 FROM entries WHERE path = 'knowledge' AND directory = 1").get()) {
    throw new Error("Backup contains an invalid application record hierarchy.");
  }
  // Apply portable filename rules even when restoring onto Linux. The ZIP
  // member allowlist separately restricts every address written to disk.
  const portable = new Set();
  for (const { path: recordPath, name } of db.prepare("SELECT path, name FROM entries WHERE path <> ''").iterate()) {
    const key = recordPath.normalize("NFC").toLowerCase();
    if (/[<>:"|?*\x00-\x1f]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name) ||
        portable.has(key)) throw new Error("Backup contains a nonportable or ambiguous record path.");
    portable.add(key);
  }
}

function verifyAttachmentIndex(state) {
  const db = state.db;
  const referenceRows = db.prepare("SELECT owner, hash FROM attachment_references ORDER BY owner, hash").all();
  const stages = db.prepare("SELECT owner, image FROM staged_image_references ORDER BY owner, image").all();
  const hashesByOwner = groupReferences(referenceRows, "hash");
  const stagesByOwner = groupReferences(stages, "image");
  const knowledge = db.prepare("SELECT id, path, contents FROM entries WHERE " +
    "(path >= 'knowledge/' AND path < 'knowledge0' AND name GLOB '*.md') OR " +
    "(path >= 'drafts/' AND path < 'drafts0' AND name GLOB '*.json')").iterate();
  for (const record of knowledge) {
    const value = Buffer.from(record.contents).toString("utf8");
    verify("entry:" + record.id, record.path.startsWith("drafts/") ? JSON.parse(value).content : value);
  }
  for (const row of db.prepare("SELECT id, content FROM versions WHERE kind = 'solution'").iterate()) {
    verify("version:" + row.id, row.content);
  }
  for (const row of db.prepare("SELECT id, markdown FROM submissions WHERE markdown IS NOT NULL").iterate()) {
    verify("submission:" + row.id, row.markdown);
  }
  if (hashesByOwner.size || stagesByOwner.size) throw new Error("The archive contains unowned attachment references.");
  const invalid = db.prepare("SELECT 1 FROM attachments a WHERE a.published_references <> " +
    "(SELECT count(*) FROM attachment_references r WHERE r.hash = a.hash AND r.published = 1) LIMIT 1").get();
  if (invalid) throw new Error("The archive attachment counts do not match their references.");
  const missingAlias = db.prepare("SELECT 1 FROM entries e LEFT JOIN attachment_names n ON n.name = e.name AND n.hash = e.attachment " +
    "WHERE e.attachment IS NOT NULL AND n.name IS NULL LIMIT 1").get();
  if (missingAlias) throw new Error("An attachment does not match its registered name.");

  function verify(owner, markdown) {
    const expected = state.referenceSet(String(markdown ?? ""));
    const hashes = hashesByOwner.get(owner) ?? [];
    const stages = stagesByOwner.get(owner) ?? [];
    if (hashes.length !== expected.hashes.size || hashes.some((hash) => !expected.hashes.has(hash)) ||
        stages.length !== expected.stages.size || stages.some((id) => !expected.stages.has(id))) {
      throw new Error("The archive attachment index differs from retained content.");
    }
    hashesByOwner.delete(owner);
    stagesByOwner.delete(owner);
  }
}

function groupReferences(rows, field) {
  const grouped = new Map();
  for (const row of rows) {
    const list = grouped.get(row.owner) ?? [];
    list.push(row[field]);
    grouped.set(row.owner, list);
  }
  return grouped;
}

async function verifyImageHeaders(directory, db) {
  const kinds = new Map();
  for (const { hash, media_type: type } of db.prepare("SELECT DISTINCT hash, media_type FROM staged_images").all()) {
    if (kinds.has(hash) && kinds.get(hash) !== type) throw new Error("A staged attachment has conflicting media types.");
    kinds.set(hash, type);
  }
  for (const { name, hash } of db.prepare("SELECT name, hash FROM attachment_names").all()) {
    const ext = path.extname(name).slice(1).toLowerCase().replace(/^jpg$/, "jpeg");
    const type = "image/" + ext;
    if (kinds.has(hash) && kinds.get(hash) !== type) throw new Error("An attachment has conflicting media types.");
    kinds.set(hash, type);
  }
  for (const [hash, type] of kinds) {
    const file = await disk.open(path.join(directory, "attachments", hash), "r");
    try {
      const header = Buffer.alloc(12);
      await file.read(header);
      const supported = (type === "image/png" && header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") ||
        (type === "image/jpeg" && header.subarray(0, 3).toString("hex") === "ffd8ff") ||
        (type === "image/gif" && /^GIF8[79]a$/.test(header.subarray(0, 6).toString("ascii"))) ||
        (type === "image/webp" && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP");
      if (!supported) throw new Error("An attachment does not match an allowed image type.");
    } finally {
      await file.close();
    }
  }
}

async function requireBackupSpace(directory, bytes) {
  const { bavail, bsize } = await disk.statfs(directory, { bigint: true });
  if (bavail * bsize < BigInt(bytes)) {
    throw new BackupCaptureError("Not enough free space in backup storage. Free space and retry.");
  }
}

function prepareSnapshot(directory) {
  const snapshot = new StateStore(null, directory);
  try {
    snapshot.connect(null, false);
    snapshot.db.exec("PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;");
    snapshot.transaction(() => {
      const accounts = JSON.parse(snapshot.buffer("settings/accounts"));
      accounts.tickets = {};
      snapshot.statement("UPDATE entries SET contents = ? WHERE path = 'settings/accounts'")
        .run(Buffer.from(JSON.stringify(accounts)));
      snapshot.db.exec(
        "DELETE FROM entries WHERE (attachment IS NOT NULL AND attachment NOT IN (SELECT hash FROM attachment_references)) " +
        "OR (path GLOB 'knowledge/*' AND name = '.lock' AND directory = 0) " +
        "OR path = 'settings/backup-runs'; " +
        "DELETE FROM staged_images WHERE id NOT IN (SELECT image FROM staged_image_references); " +
        "DELETE FROM entries WHERE path = 'settings/staged-image-key' AND NOT EXISTS (SELECT 1 FROM staged_images); " +
        "DELETE FROM attachments WHERE hash NOT IN (SELECT hash FROM attachment_references); " +
        "DELETE FROM receipts; DELETE FROM metadata WHERE name IN ('receipt-key', 'backup-retention-pending');"
      );
    });
    // Rebuild the copy so previously deleted credentials or content in unused
    // database pages cannot travel in the archive.
    snapshot.db.exec("VACUUM;");
    return attachmentRows(snapshot.db);
  } finally {
    snapshot.close();
  }
}

async function captureInstance(state, directory, fence, maxBytes) {
  const filename = path.join(directory, DATABASE_NAME);
  const { source, references, databaseBytes } = await fence(() => {
    const source = openDatabase(state.filename, { readOnly: true });
    try {
      // Read inside the transaction before releasing the application write fence.
      // The same SQLite connection supplies the copy and the pinned blob inventory.
      source.exec("BEGIN");
      const references = source.prepare("SELECT hash, size FROM attachments " +
        "WHERE EXISTS (SELECT 1 FROM attachment_references r WHERE r.hash = attachments.hash) " +
        "ORDER BY hash LIMIT ?").all(MAX_ATTACHMENTS + 1);
      if (references.length > MAX_ATTACHMENTS || references.reduce((sum, { size }) => sum + size, 0) > maxBytes) {
        throw new BackupCaptureError("The backup attachment inventory exceeds the supported archive limit.");
      }
      const databaseBytes = source.prepare("PRAGMA page_count").get().page_count *
        source.prepare("PRAGMA page_size").get().page_size;
      for (const { hash } of references) state.attachmentPins.add(hash);
      return { source, references, databaseBytes };
    } catch (error) {
      source.close();
      throw error;
    }
  });
  const release = () => {
    for (const { hash } of references) state.attachmentPins.delete(hash);
  };
  try {
    try {
      await requireBackupSpace(directory, databaseBytes * 3);
      await backup(source, filename);
    } finally {
      source.close();
    }
    const captured = await runArchiveWorker({ directory, prepare: true });
    if (captured.length !== references.length || captured.some(({ hash, size }, index) =>
      hash !== references[index].hash || size !== references[index].size)) {
      throw new BackupCaptureError("The snapshot attachment set changed during capture.");
    }
    let totalBytes = (await disk.stat(filename)).size;
    for (const { size } of references) totalBytes += size;
    if (totalBytes > maxBytes) throw new BackupCaptureError("The snapshot exceeds the supported unpacked archive limit.");
    const entries = [await describe(filename, DATABASE_NAME)];
    for (const { hash, size } of references) {
      const file = await describe(state.attachmentPath(hash), "attachments/" + hash).catch(() => null);
      if (!file || file.sizeBytes !== size || file.sha256 !== hash) {
        throw new BackupCaptureError("A referenced attachment is missing, unreadable, or has different bytes.");
      }
      entries.push(file);
    }
    return { entries, release };
  } catch (error) {
    release();
    throw error;
  }
}

function isArchiveEntry(name) {
  return name === "manifest.json" || name === DATABASE_NAME || BLOB_NAME.test(name);
}

function createManifest(entries, timestamp) {
  return {
    format: ARCHIVE_FORMAT,
    schemaVersion: ARCHIVE_VERSION,
    createdAt: timestamp,
    files: entries.map(({ archivePath, sizeBytes, sha256 }) => ({ path: archivePath, sizeBytes, sha256 }))
  };
}

async function validateInstanceArchive(directory, paths, expectedManifest, signal) {
  const manifest = JSON.parse(await disk.readFile(path.join(directory, "manifest.json"), "utf8"));
  if (manifest.format !== ARCHIVE_FORMAT || manifest.schemaVersion !== ARCHIVE_VERSION || !Array.isArray(manifest.files)) {
    throw new Error("Restore requires a whole-instance SQLite backup.");
  }
  if (expectedManifest && JSON.stringify(manifest) !== JSON.stringify(expectedManifest)) {
    throw new Error("The ZIP inventory differs from the captured snapshot.");
  }
  const files = new Map();
  for (const file of manifest.files) {
    if (!isArchiveEntry(file?.path) || file.path === "manifest.json" || files.has(file.path)) throw new Error("Invalid archive manifest.");
    files.set(file.path, file);
  }
  if (!files.has(DATABASE_NAME) || files.size !== paths.size - 1 || [...files.keys()].some((file) => !paths.has(file))) {
    throw new Error("Archive contents do not match the manifest.");
  }
  for (const [archivePath, expected] of files) {
    const found = await describe(path.join(directory, archivePath), archivePath, signal);
    if (found.sizeBytes !== expected.sizeBytes || found.sha256 !== expected.sha256) {
      throw new Error("An archive member failed size or checksum validation.");
    }
  }
  return runArchiveWorker({ directory, files, validateArchive: true }, signal);
}

function runArchiveWorker(workerData, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(__filename, { workerData });
    const abort = () => {
      // Wait until the worker has released its SQLite and file handles.
      void worker.terminate();
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", (result) => {
      if (result.error) reject(Object.assign(new Error(result.error), { code: result.code }));
      else resolve(result.attachments);
    });
    worker.once("error", reject);
    worker.once("exit", () => {
      signal?.removeEventListener("abort", abort);
      reject(signal?.aborted ? signal.reason : new Error("Archive validation stopped before returning a result."));
    });
  });
}

async function validateArchiveDatabase(directory, files) {
  const db = openDatabase(path.join(directory, DATABASE_NAME), { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") {
      throw new Error("The archive database must be a standalone snapshot.");
    }
    verifyDatabase(db);
    const candidate = new StateStore(null, directory);
    candidate.db = db;
    for (const key of ["settings/accounts", "settings/flags", "settings/approvals", "settings/ui-preferences",
      "settings/backups", "audit/settings.json"]) {
      if (candidate.buffer(key) === null) throw new Error("The snapshot is missing a required application record.");
    }
    if (!candidate.entry("drafts")?.directory || !candidate.entry("knowledge/_trash")?.directory) {
      throw new Error("The snapshot is missing a required application directory.");
    }
    if (db.prepare("SELECT 1 FROM staged_images LIMIT 1").get() &&
        candidate.buffer("settings/staged-image-key")?.length !== 32) {
      throw new Error("The snapshot is missing the key required by retained staged images.");
    }
    verifyAttachmentIndex(candidate);
    const attachments = attachmentRows(db);
    if (attachments.length !== files.size - 1 || attachments.some(({ hash, size }) => {
      const file = files.get("attachments/" + hash);
      return file?.sha256 !== hash || file.sizeBytes !== size;
    }) || db.prepare("SELECT 1 FROM attachments WHERE hash NOT IN (SELECT hash FROM attachment_references) LIMIT 1").get()) {
      throw new Error("The archive attachment set differs from the database references.");
    }
    await verifyImageHeaders(directory, db);
    return attachments;
  } finally {
    db.close();
  }
}

if (!isMainThread && (workerData?.prepare || workerData?.validateArchive)) {
  Promise.resolve().then(() => workerData.prepare
    ? prepareSnapshot(workerData.directory)
    : validateArchiveDatabase(workerData.directory, workerData.files))
    .then((attachments) => parentPort.postMessage({ attachments }))
    .catch((error) => parentPort.postMessage({ error: error.message, code: error.code }));
}

async function syncFile(filename) {
  const file = await disk.open(filename, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function installBlob(source, target) {
  const temporary = target + ".restore-" + randomUUID();
  try {
    await disk.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") await disk.chmod(temporary, 0o600);
    await syncFile(temporary);
    await renameDurably(temporary, target);
  } finally {
    await missingAsNull(disk.unlink(temporary));
  }
}

// The attachment store is content-addressed. Make new blobs durable before
// changing references, and register them in the destination first so SQLite
// rollback (including after a process crash) leaves them eligible for cleanup.
async function restoreInstance(state, directory, attachments, { accounts, verify, complete, onApply, onRollback, fault }) {
  const candidate = path.join(directory, DATABASE_NAME);
  const db = state.db;
  const pageBytes = db.prepare("PRAGMA page_count").get().page_count * db.prepare("PRAGMA page_size").get().page_size;
  const databaseSpace = pageBytes + (await disk.stat(candidate)).size * 2;
  await requireBackupSpace(state.privateRoot, databaseSpace);

  for (const { hash, size } of attachments) {
    const target = state.attachmentPath(hash);
    const found = await missingAsNull(disk.lstat(target));
    if (found) {
      const existing = await describe(target, hash);
      if (existing.sizeBytes !== size || existing.sha256 !== hash) {
        throw new RestoreValidationError("A destination attachment has different bytes. Check private storage before retrying.");
      }
    } else {
      await requireBackupSpace(state.privateRoot, databaseSpace + size);
      const now = Date.now();
      state.statement("INSERT OR IGNORE INTO attachments(hash, size, created_at, unused_since, delete_after) VALUES (?, ?, ?, ?, ?)")
        .run(hash, size, now, now, now + 24 * 60 * 60 * 1000);
      await installBlob(path.join(directory, "attachments", hash), target);
      await fault("restore-blob-installed");
    }
  }
  await syncDirectory(state.attachmentDirectory);
  await onApply();
  const runIndex = state.buffer("settings/backup-runs");
  db.prepare("ATTACH DATABASE ? AS incoming").run(candidate);
  let started = false;
  let committing = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    started = true;
    const now = Date.now();
    db.exec(`
      DELETE FROM staged_image_references;
      DELETE FROM attachment_references;
      DELETE FROM staged_images;
      DELETE FROM attachment_names;
      DELETE FROM entries;
      DELETE FROM versions;
      DELETE FROM submissions;
      DELETE FROM receipts;
      DELETE FROM metadata WHERE name NOT IN ('receipt-key', 'backup-retention-pending');
      INSERT INTO metadata SELECT * FROM incoming.metadata
        WHERE name NOT IN ('receipt-key', 'backup-retention-pending');
    `);
    state.statement("UPDATE attachments SET unused_since = ?, delete_after = ?, urgent = 0, cleanup_failures = 0")
      .run(now, now + 24 * 60 * 60 * 1000);
    db.exec(`
      INSERT INTO attachments(hash, size, created_at, unused_since, delete_after, urgent)
        SELECT hash, size, created_at, unused_since, delete_after, urgent FROM incoming.attachments WHERE true
        ON CONFLICT(hash) DO UPDATE SET size = excluded.size, created_at = excluded.created_at,
          unused_since = excluded.unused_since, delete_after = excluded.delete_after, urgent = excluded.urgent;
      INSERT INTO attachment_names SELECT * FROM incoming.attachment_names;
      INSERT INTO staged_images SELECT * FROM incoming.staged_images;
      INSERT INTO entries SELECT * FROM incoming.entries WHERE path <> 'settings/backup-runs';
      INSERT INTO versions SELECT * FROM incoming.versions;
      INSERT INTO submissions SELECT * FROM incoming.submissions;
      INSERT INTO attachment_references SELECT * FROM incoming.attachment_references;
      INSERT INTO staged_image_references SELECT * FROM incoming.staged_image_references;
      INSERT INTO audit_events(id, occurred_at, action, payload)
        SELECT id, occurred_at, action, payload FROM incoming.audit_events WHERE true ORDER BY sequence
        ON CONFLICT(id) DO NOTHING;
    `);
    state.setRecord("settings/accounts", Buffer.from(JSON.stringify(accounts)));
    state.setRecord("settings/backup-runs", runIndex);
    await fault("restore-records-copied");
    await verify();
    await complete();
    await fault("restore-before-commit");
    committing = true;
    db.exec("COMMIT");
  } catch (error) {
    if (!started) throw error;
    if (committing && !db.isTransaction) {
      throw Object.assign(new Error("Restore commit requires storage recovery.", { cause: error }), { code: "PERSISTENCE_UNCERTAIN" });
    }
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
      await onRollback();
    } catch (failure) {
      throw Object.assign(new Error("Restore recovery requires a service restart.", { cause: failure }), { code: "PERSISTENCE_UNCERTAIN" });
    }
    error.restoreRolledBack = true;
    throw error;
  } finally {
    try {
      db.exec("DETACH DATABASE incoming");
    } catch (error) {
      throw Object.assign(new Error("Restore storage requires a service restart.", { cause: error }), { code: "PERSISTENCE_UNCERTAIN" });
    }
  }
}

module.exports = {
  BackupCaptureError, RestoreValidationError, captureInstance, createManifest, isArchiveEntry,
  validateInstanceArchive, restoreInstance, syncFile, requireBackupSpace
};
