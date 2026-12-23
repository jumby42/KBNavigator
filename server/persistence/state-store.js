const { AsyncLocalStorage } = require("node:async_hooks");
const { createHash, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const disk = require("node:fs/promises");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { ensureDir, missingAsNull, syncDirectory, writeFileAtomic } = require("../utils/fs-utils");
const { localImageSources, STAGED_IMAGE_PATH } = require("../services/markdown-service");
const { rebaseAssets, stableAttachmentName } = require("../utils/asset-paths");

const APP_ID = 1262636622;
const SCHEMA_VERSION = 2;
const SCHEMA = readFileSync(path.join(__dirname, "schema.sql"), "utf8");
let expectedSchema;
const HASH = /^[a-f0-9]{64}$/;
const scope = new AsyncLocalStorage();
const ATTACHMENT_GRACE_MS = 24 * 60 * 60 * 1000;
const MAX_UNPUBLISHED_BYTES = 256 * 1024 * 1024;
const MAX_UNPUBLISHED_FILES = 2048;
const MAX_STAGES = 4096;
const TEMPORARY_BLOB = /^(?:\.kbn-tmp-|[a-f0-9]{64}\.restore-)[a-f0-9-]{36}$/;

function stateError(code, filename) {
  return Object.assign(new Error("Application record is unavailable."), { code, path: filename });
}

function fileInfo(entry) {
  return {
    name: entry.name,
    size: entry.size ?? 0,
    mtimeMs: entry.modified_at,
    mtime: new Date(entry.modified_at),
    dev: 1,
    isDirectory: () => entry.directory === 1,
    isFile: () => entry.directory === 0,
    isSymbolicLink: () => false
  };
}

function createLocations(config) {
  const paths = config.paths;
  const roots = [
    [paths.kbRootAbsolute, "knowledge"],
    [paths.draftsDirAbsolute, "drafts"],
    [paths.auditDirAbsolute, "audit"]
  ];
  const documents = new Map([
    [paths.usersFileAbsolute, "settings/accounts"],
    [paths.flagsFileAbsolute, "settings/flags"],
    [paths.approvalsFileAbsolute, "settings/approvals"],
    [paths.userPreferencesFileAbsolute, "settings/ui-preferences"],
    [path.join(paths.backupsDirAbsolute, "settings.json"), "settings/backups"],
    [path.join(paths.backupsDirAbsolute, "index.json"), "settings/backup-runs"],
    [path.join(paths.dataDirAbsolute, "staged-image-key"), "settings/staged-image-key"],
    [path.join(paths.dataDirAbsolute, "integrity-history.json"), "settings/integrity-history"]
  ]);
  return { roots, documents, dataDirectory: paths.dataDirAbsolute };
}

function schemaIsCurrent(db) {
  if (db.prepare("PRAGMA application_id").get().application_id !== APP_ID ||
      db.prepare("PRAGMA user_version").get().user_version !== SCHEMA_VERSION) return false;
  if (expectedSchema === undefined) {
    const baseline = openDatabase(":memory:");
    try {
      baseline.exec(SCHEMA);
      expectedSchema = schemaDefinition(baseline);
    } finally {
      baseline.close();
    }
  }
  return schemaDefinition(db) === expectedSchema;
}

function schemaDefinition(db) {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema " +
    "WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all();
  // Source exports may use different line endings but keep the same DDL.
  for (const object of objects) object.sql = object.sql?.replaceAll("\r\n", "\n");
  return JSON.stringify(objects);
}

function openDatabase(filename, options) {
  return new DatabaseSync(filename, { ...options, enableForeignKeyConstraints: true, allowExtension: false });
}

class StateStore {
  constructor(config, privateRoot) {
    this.config = config;
    this.locations = config ? createLocations(config) : null;
    this.privateRoot = privateRoot;
    this.filename = path.join(privateRoot, "instance.sqlite3");
    this.attachmentDirectory = path.join(privateRoot, "attachments");
    this.statements = new Map();
    this.attachmentPins = new Set();
  }

  static async open(config, privateRoot, initialRecords) {
    const store = new StateStore(config, privateRoot);
    const existing = await missingAsNull(disk.lstat(store.filename));
    if (existing && !existing.isFile()) throw new Error("SQLite state must be a regular file.");
    const marker = path.join(privateRoot, "sqlite-initialized");
    if (!existing) {
      if (await missingAsNull(disk.lstat(marker))) throw new Error("The initialized SQLite database is missing.");
      const dataDirectory = config.paths.dataDirAbsolute;
      const legacyLocations = [path.join(privateRoot, "initialized"), path.join(dataDirectory, "users.json"),
        path.join(dataDirectory, "flags.json"), path.join(dataDirectory, "Knowledgebase")];
      const legacy = await Promise.all(legacyLocations.map((filename) => missingAsNull(disk.lstat(filename))));
      if (legacy.some(Boolean)) {
        throw new Error("The selected data directory is not empty and does not contain a KB Navigator database. Choose an empty directory for setup.");
      }
    }
    const attachments = await missingAsNull(disk.lstat(store.attachmentDirectory));
    if (attachments && (!attachments.isDirectory() || (!existing && (await disk.readdir(store.attachmentDirectory)).length))) {
      throw new Error("SQLite state and its attachment store must be recovered together.");
    }
    if (existing && !attachments) throw new Error("The SQLite attachment store is missing.");
    await ensureDir(store.attachmentDirectory, 0o700);
    try {
      store.connect(existing ? null : initialRecords);
      if (!existing) {
        if (process.platform !== "win32") await disk.chmod(store.filename, 0o600);
        await syncDirectory(privateRoot);
      }
      if (!await missingAsNull(disk.lstat(marker))) await writeFileAtomic(marker, "SQLite instance\n", { mode: 0o600 });
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  connect(initialRecords = null, useWal = true) {
    this.db = openDatabase(this.filename);
    this.db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;");
    if (initialRecords) {
      this.transaction(() => {
        this.db.exec(SCHEMA);
        for (const root of ["", "knowledge", "knowledge/_trash", "drafts", "audit", "settings"]) {
          this.createDirectory(root);
        }
        for (const [filename, value] of initialRecords) {
          this.setRecord(this.key(filename), Buffer.from(JSON.stringify(value), "utf8"));
        }
      });
    }
    if (!schemaIsCurrent(this.db)) {
      throw new Error("Unsupported SQLite application schema. Use the matching KB Navigator version or recover from a verified compatible backup.");
    }
    if (useWal && this.db.prepare("PRAGMA journal_mode = WAL").get().journal_mode !== "wal") {
      throw new Error("SQLite requires local storage with write-ahead logging support.");
    }
  }

  close() {
    this.statements.clear();
    this.db?.close();
    this.db = null;
    if (this.temporaryScan) {
      void this.temporaryScan.close().catch(() => {});
      this.temporaryScan = null;
    }
  }

  run(task) {
    return scope.run(this, task);
  }

  statement(sql) {
    let query = this.statements.get(sql);
    if (!query) {
      query = this.db.prepare(sql);
      this.statements.set(sql, query);
    }
    return query;
  }

  transaction(task) {
    if (this.db.isTransaction) return task();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = task();
      if (result instanceof Promise) throw new Error("SQLite commits must be synchronous.");
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  key(filename) {
    const absolute = path.resolve(filename);
    const { documents, roots, dataDirectory } = this.locations;
    const document = documents.get(absolute);
    if (document) return document;
    for (const [directory, key] of roots) {
      const relative = path.relative(directory, absolute);
      if (!relative) return key;
      if (!relative.split(path.sep).includes("..") && !path.isAbsolute(relative)) {
        return key + "/" + relative.split(path.sep).join("/");
      }
    }
    if (absolute === dataDirectory) return "settings";
    throw stateError("ENOENT", filename);
  }

  entry(key) {
    return this.statement("SELECT id, name, directory, attachment, revision, modified_at, coalesce(size, length(contents)) AS size " +
      "FROM entries LEFT JOIN attachments ON hash = attachment WHERE path = ?").get(key);
  }

  articlePath(id) {
    const row = this.statement("SELECT parent, name FROM entries WHERE id = ?").get(id);
    if (!row || !isLiveKnowledgeKey(row.parent) || !["solution.md", ".converted-solution.md"].includes(row.name)) return "";
    return row.parent.slice("knowledge/".length);
  }

  previousArticlePath(relative) {
    const key = "knowledge/" + relative;
    if (!isLiveKnowledgeKey(key) || this.entry(key)) return "";
    const record = this.statement("SELECT value FROM metadata WHERE name = ?").get("article-link:" + key);
    return record ? this.articlePath(Buffer.from(record.value).toString("utf8")) : "";
  }

  createDirectory(key, recursive = false) {
    const parent = key.includes("/") ? path.posix.dirname(key) : "";
    const before = this.entry(key);
    if (before) {
      if (recursive && before.directory) return;
      throw stateError("EEXIST", key);
    }
    if (key && !this.entry(parent)?.directory) {
      if (!recursive) throw stateError("ENOENT", parent);
      this.createDirectory(parent, true);
    }
    this.statement("INSERT INTO entries (id, path, parent, name, directory, revision, modified_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
      .run(randomUUID(), key, parent, path.posix.basename(key), randomUUID(), Date.now());
  }

  async mkdir(filename, { recursive = false } = {}) {
    this.transaction(() => this.createDirectory(this.key(filename), recursive));
  }

  async lstat(filename) {
    const entry = this.entry(this.key(filename));
    if (!entry) throw stateError("ENOENT", filename);
    return fileInfo(entry);
  }

  async access(filename) {
    await this.lstat(filename);
  }

  async readdir(filename, { withFileTypes = false } = {}) {
    const key = this.key(filename);
    const entry = this.entry(key);
    if (!entry) throw stateError("ENOENT", filename);
    if (!entry.directory) throw stateError("ENOTDIR", filename);
    const records = this.statement("SELECT name, directory, modified_at FROM entries WHERE parent = ? AND path <> ? ORDER BY name")
      .all(key, key);
    return records.map((record) => withFileTypes ? fileInfo(record) : record.name);
  }

  buffer(key) {
    const record = this.statement("SELECT contents FROM entries WHERE path = ?").get(key);
    return record?.contents ? Buffer.from(record.contents) : null;
  }

  async readFile(filename, encoding) {
    const key = this.key(filename);
    const entry = this.entry(key);
    if (!entry) throw stateError("ENOENT", filename);
    if (entry.directory) throw stateError("EISDIR", filename);
    const buffer = entry.attachment ? await disk.readFile(this.attachmentPath(entry.attachment)) : this.buffer(key);
    return encoding ? buffer.toString(encoding) : buffer;
  }

  async readRevision(filename) {
    const key = this.key(filename);
    const entry = this.entry(key);
    if (!entry) return null;
    if (entry.directory || entry.attachment) throw new Error("Expected an editable content record.");
    return { bytes: this.buffer(key), revisionId: entry.revision, recordId: entry.id };
  }

  attachmentPath(hash) {
    if (!HASH.test(hash)) throw new Error("Invalid attachment identity.");
    return path.join(this.attachmentDirectory, hash);
  }

  attachmentOwner(name) {
    if (!stableAttachmentName.test(name)) return null;
    const rows = this.statement("SELECT entries.path FROM attachment_names JOIN entries " +
      "ON entries.name = attachment_names.name AND entries.attachment = attachment_names.hash " +
      "WHERE attachment_names.name = ? LIMIT 2").all(name);
    return rows.length === 1 ? path.posix.dirname(rows[0].path) : null;
  }

  async resolveAttachment(filename) {
    const entry = this.entry(this.key(filename));
    return entry?.attachment ? this.resolveBlob(entry.attachment, entry.size) : null;
  }

  async resolveBlob(hash, size) {
    const absolute = this.attachmentPath(hash);
    const info = await missingAsNull(disk.lstat(absolute));
    return info?.isFile() && info.size === size ? absolute : null;
  }

  async storeAttachment(bytes) {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const filename = this.attachmentPath(hash);
    const existing = await missingAsNull(disk.lstat(filename));
    this.transaction(() => {
      if (this.statement("SELECT 1 FROM attachments WHERE hash = ?").get(hash)) return;
      const pending = this.statement("SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files " +
        "FROM attachments WHERE published_references = 0").get();
      if (pending.bytes + bytes.length > MAX_UNPUBLISHED_BYTES || pending.files >= MAX_UNPUBLISHED_FILES) {
        throw Object.assign(new Error("Unpublished attachment storage is full. Remove unused uploads or try later."), { code: "ATTACHMENT_CAPACITY" });
      }
      const now = Date.now();
      this.statement("INSERT INTO attachments(hash, size, created_at, unused_since, delete_after) VALUES (?, ?, ?, ?, ?)")
        .run(hash, bytes.length, now, now, now + ATTACHMENT_GRACE_MS);
    });
    if (!existing) await writeFileAtomic(filename, bytes, { mode: 0o600 });
    else if (!existing.isFile() || existing.size !== bytes.length) throw new Error("Stored attachment does not match its identity.");
    return { hash, size: bytes.length };
  }

  async stageImage(bytes, actor, nodeId, mediaType, flagIds) {
    if (this.statement("SELECT count(*) AS count FROM staged_images").get().count >= MAX_STAGES) {
      throw Object.assign(new Error("Staged image storage is full. Remove unused uploads or try later."), { code: "ATTACHMENT_CAPACITY" });
    }
    const { hash } = await this.storeAttachment(bytes);
    const id = randomUUID();
    const now = Date.now();
    this.transaction(() => {
      this.statement("INSERT INTO staged_images(id, hash, actor, node_id, created_at, media_type, flag_ids, prune_after) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, hash, actor, nodeId, now, mediaType, JSON.stringify(flagIds), now + ATTACHMENT_GRACE_MS);
      this.statement("UPDATE attachments SET delete_after = max(delete_after, ?) WHERE hash = ? AND urgent = 0 AND delete_after IS NOT NULL")
        .run(now + ATTACHMENT_GRACE_MS, hash);
    });
    return id;
  }

  stagedImage(id) {
    return this.statement("SELECT id, hash, actor, node_id, media_type, flag_ids, size FROM staged_images " +
      "JOIN attachments USING(hash) WHERE id = ?").get(id);
  }

  stagedImageArticle(image) {
    const node = this.statement("SELECT path, parent, name, directory FROM entries WHERE id = ?").get(image.node_id);
    // Earlier stages used the directory ID. New stages follow the solution record
    // when Trash separates the solution from the tree and later restores it.
    const key = node?.directory ? node.path : node?.name === "solution.md" ? node.parent : null;
    return key && isLiveKnowledgeKey(key) ? key.slice(10) : null;
  }

  referenceSet(markdown) {
    const hashes = new Set();
    const stages = new Set();
    for (const url of localImageSources(markdown)) {
      const stage = STAGED_IMAGE_PATH.exec(url);
      if (stage) {
        const record = this.stagedImage(stage[1]);
        if (!record) throw new Error("A retained image has expired. Insert the image again.");
        stages.add(stage[1]);
        hashes.add(record.hash);
        continue;
      }
      let relative;
      try { relative = decodeURIComponent(url.slice("/api/asset/".length).split(/[?#]/, 1)[0]); } catch { continue; }
      const exact = this.entry("knowledge/" + relative);
      if (exact?.attachment) hashes.add(exact.attachment);
      // Retained path-based references can outlive their original location.
      const name = path.posix.basename(relative);
      if (stableAttachmentName.test(name)) {
        const alias = this.statement("SELECT hash FROM attachment_names WHERE name = ?").get(name);
        if (alias) hashes.add(alias.hash);
      }
    }
    return { hashes, stages };
  }

  replaceReferences(owner, markdown, { published = owner.startsWith("version:") } = {}) {
    const { hashes, stages } = this.referenceSet(markdown);
    const before = this.statement("SELECT hash FROM attachment_references WHERE owner = ?").all(owner);
    for (const hash of hashes) {
      this.statement("INSERT OR IGNORE INTO attachment_references(owner, hash, published) VALUES (?, ?, ?)")
        .run(owner, hash, Number(published));
      this.statement("UPDATE attachments SET unused_since = NULL, delete_after = NULL, urgent = 0, cleanup_failures = 0 WHERE hash = ?").run(hash);
    }
    for (const { hash } of before) {
      if (hashes.has(hash)) continue;
      this.statement("DELETE FROM attachment_references WHERE owner = ? AND hash = ?").run(owner, hash);
      this.scheduleUnused(hash);
    }
    this.releaseStages(owner, stages);
    for (const image of stages) {
      this.statement("INSERT INTO staged_image_references(owner, image) VALUES (?, ?)").run(owner, image);
    }
  }

  removeReferences(owner, immediate = false) {
    const removed = this.statement("DELETE FROM attachment_references WHERE owner = ? RETURNING hash").all(owner);
    this.releaseStages(owner);
    for (const { hash } of removed) this.scheduleUnused(hash, immediate);
  }

  releaseStages(owner, keep = new Set()) {
    const released = this.statement("SELECT image FROM staged_image_references WHERE owner = ?").all(owner);
    this.statement("DELETE FROM staged_image_references WHERE owner = ?").run(owner);
    const extend = this.statement("UPDATE staged_images SET prune_after = ? WHERE id = ? " +
      "AND NOT EXISTS (SELECT 1 FROM staged_image_references WHERE image = ?)");
    for (const { image } of released) {
      if (!keep.has(image)) extend.run(Date.now() + ATTACHMENT_GRACE_MS, image, image);
    }
  }

  keepEditorStages(nodeId, actor, ids) {
    const extend = this.statement("UPDATE staged_images SET prune_after = max(prune_after, ?) " +
      "WHERE id = ? AND node_id = ? AND actor = ?");
    const expires = Date.now() + ATTACHMENT_GRACE_MS;
    this.transaction(() => {
      for (const id of new Set(ids)) extend.run(expires, id, nodeId, actor);
    });
  }

  scheduleUnused(hash, immediate = false) {
    const now = Date.now();
    this.statement("UPDATE attachments SET unused_since = coalesce(unused_since, ?), urgent = max(urgent, ?), " +
      "delete_after = CASE WHEN ? THEN ? ELSE coalesce(delete_after, ?) END WHERE hash = ? " +
      "AND NOT EXISTS (SELECT 1 FROM attachment_references WHERE hash = ?)")
      .run(now, Number(immediate), Number(immediate), now, now + ATTACHMENT_GRACE_MS, hash, hash);
  }

  attachmentInActiveEdit(hash) {
    const locks = this.statement("SELECT locks.contents FROM entries images JOIN entries locks " +
      "ON locks.parent = images.parent AND locks.name = '.lock' WHERE images.attachment = ?").all(hash);
    return locks.some(({ contents }) => isActiveLock(contents));
  }

  pruneStages(now, limit) {
    const expired = this.statement("SELECT s.id, locks.contents AS lock FROM staged_images s " +
      "LEFT JOIN entries node ON node.id = s.node_id LEFT JOIN entries locks " +
      "ON locks.parent = CASE WHEN node.directory THEN node.path ELSE node.parent END AND locks.name = '.lock' " +
      "WHERE s.prune_after <= ? AND NOT EXISTS (SELECT 1 FROM staged_image_references WHERE image = s.id) " +
      "ORDER BY s.prune_after, s.id LIMIT ?").all(now, limit);
    this.transaction(() => {
      for (const candidate of expired) {
        if (!candidate.lock || !isActiveLock(candidate.lock)) {
          this.statement("DELETE FROM staged_images WHERE id = ?").run(candidate.id);
        } else {
          this.statement("UPDATE staged_images SET prune_after = ? WHERE id = ?").run(now + 60000, candidate.id);
        }
      }
    });
  }

  async sweepAttachments({ limit = 32, urgentOnly = false } = {}) {
    const now = Date.now();
    if (!urgentOnly) {
      this.pruneStages(now, limit);
      await this.pruneTemporaryAttachments(now, limit);
    }
    const candidates = this.statement("SELECT hash FROM attachments WHERE delete_after <= ? " +
      "AND NOT EXISTS (SELECT 1 FROM attachment_references WHERE attachment_references.hash = attachments.hash) " +
      "AND NOT EXISTS (SELECT 1 FROM staged_images WHERE staged_images.hash = attachments.hash) " +
      (urgentOnly ? "AND urgent = 1 " : "") +
      "ORDER BY delete_after, hash LIMIT ?").all(now, limit);
    let failures = 0;
    for (const { hash } of candidates) {
      if (this.attachmentPins.has(hash) || this.attachmentInActiveEdit(hash)) {
        this.statement("UPDATE attachments SET delete_after = ? WHERE hash = ?").run(now + 60000, hash);
        continue;
      }
      try {
        await missingAsNull(disk.unlink(this.attachmentPath(hash)));
        await syncDirectory(this.attachmentDirectory);
        this.transaction(() => {
          this.statement("DELETE FROM entries WHERE attachment = ?").run(hash);
          this.statement("DELETE FROM attachments WHERE hash = ?").run(hash);
        });
      } catch {
        failures += 1;
        this.statement("UPDATE attachments SET delete_after = ?, cleanup_failures = cleanup_failures + 1 WHERE hash = ?")
          .run(now + 60000, hash);
      }
    }
    return { failures, batch: candidates.length };
  }

  async pruneTemporaryAttachments(now, limit) {
    this.temporaryScan ??= await disk.opendir(this.attachmentDirectory);
    for (let scanned = 0; scanned < limit; scanned += 1) {
      const entry = await this.temporaryScan.read();
      if (!entry) {
        await this.temporaryScan.close();
        this.temporaryScan = null;
        return;
      }
      if (!entry.isFile() || !TEMPORARY_BLOB.test(entry.name)) continue;
      const filename = path.join(this.attachmentDirectory, entry.name);
      const info = await missingAsNull(disk.lstat(filename));
      if (info?.isFile() && now - info.mtimeMs >= ATTACHMENT_GRACE_MS) await missingAsNull(disk.unlink(filename));
    }
  }

  async finishAttachmentDeletion() {
    let failures = 0;
    let processed;
    do {
      const result = await this.sweepAttachments({ urgentOnly: true });
      failures += result.failures;
      processed = result.batch;
    } while (processed === 32);
    return { failures };
  }

  attachmentUsage() {
    return this.statement("SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files, " +
      "coalesce(sum(size) FILTER (WHERE published_references = 0), 0) AS unpublishedBytes, " +
      "count(*) FILTER (WHERE cleanup_failures > 0) AS cleanupFailures FROM attachments").get();
  }

  setRecord(key, content, attachment = null) {
    const parent = path.posix.dirname(key);
    if (!this.entry(parent)?.directory) throw stateError("ENOENT", parent);
    const previous = this.entry(key);
    if (previous?.directory) throw stateError("EISDIR", key);
    if (attachment) {
      this.statement("INSERT INTO attachment_names(name, hash) VALUES (?, ?) ON CONFLICT(name) DO NOTHING")
        .run(path.posix.basename(key), attachment.hash);
      if (this.statement("SELECT hash FROM attachment_names WHERE name = ?").get(path.posix.basename(key))?.hash !== attachment.hash) {
        throw new Error("Attachment identity is already in use.");
      }
    }
    if (key === "settings/approvals") {
      const { submissions, ...settings } = JSON.parse(content);
      if (submissions) this.saveSubmissions(submissions);
      content = Buffer.from(JSON.stringify(settings));
    }
    this.statement("INSERT INTO entries(id, path, parent, name, directory, contents, attachment, revision, modified_at) " +
      "VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET contents = excluded.contents, " +
      "attachment = excluded.attachment, revision = excluded.revision, modified_at = excluded.modified_at")
      .run(randomUUID(), key, parent, path.posix.basename(key), attachment ? null : content, attachment?.hash ?? null, randomUUID(), Date.now());
    const owner = "entry:" + this.entry(key).id;
    if (key.startsWith("drafts/") && key.endsWith(".json")) {
      this.replaceReferences(owner, String(JSON.parse(content).content ?? ""));
    } else if (key.startsWith("knowledge/") && key.endsWith(".md")) {
      this.replaceReferences(owner, content.toString("utf8"), { published: true });
    }
  }

  saveSubmissions(submissions) {
    const retained = new Set(submissions.map(({ id }) => id));
    for (const { id } of this.statement("SELECT id FROM submissions").all()) {
      if (retained.has(id)) continue;
      this.statement("DELETE FROM submissions WHERE id = ?").run(id);
      this.removeReferences("submission:" + id);
    }
    const existing = this.statement("SELECT details, markdown, html FROM submissions WHERE id = ?");
    const upsert = this.statement("INSERT INTO submissions(id, path, actor, status, updated_at, revision, details, markdown, html) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, actor = excluded.actor, " +
      "status = excluded.status, updated_at = excluded.updated_at, revision = excluded.revision, details = excluded.details, " +
      "markdown = excluded.markdown, html = excluded.html");
    const changed = submissions.map(({ contentMarkdown, contentHtml, ...detail }) => {
      return { detail, metadata: JSON.stringify(detail), markdown: contentMarkdown ?? null, html: contentHtml ?? null };
    }).filter(({ detail, metadata, markdown, html }) => {
      const row = existing.get(detail.id);
      return !row || row.details !== metadata || row.markdown !== markdown || row.html !== html;
    });
    // Apply resolutions first so the unique active-path constraint still holds
    // when the same operation replaces a pending submission.
    changed.sort((left, right) => Number(left.detail.status === "pending") - Number(right.detail.status === "pending"));
    for (const { detail, metadata, markdown, html } of changed) {
      const before = existing.get(detail.id);
      upsert.run(detail.id, detail.path, detail.submittedBy, detail.status, detail.updatedAt, randomUUID(), metadata, markdown, html);
      if (!before || before.markdown !== markdown) this.replaceReferences("submission:" + detail.id, markdown ?? "");
    }
  }

  async writeFile(filename, content, encoding) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, typeof encoding === "string" ? encoding : "utf8");
    this.transaction(() => this.setRecord(this.key(filename), bytes));
  }

  async appendFile(filename, content, encoding) {
    const key = this.key(filename);
    const bytes = Buffer.from(content, encoding);
    this.transaction(() => this.setRecord(key, Buffer.concat([this.buffer(key) ?? Buffer.alloc(0), bytes])));
  }

  removeUnretainedStages(nodeId) {
    const removed = this.statement("DELETE FROM staged_images WHERE node_id = ? " +
      "AND NOT EXISTS (SELECT 1 FROM staged_image_references WHERE image = staged_images.id) RETURNING hash").all(nodeId);
    for (const { hash } of removed) this.scheduleUnused(hash, true);
  }

  remove(key, recursive = false, immediate = false) {
    const entry = this.entry(key);
    if (!entry) return false;
    if (entry.directory && !recursive) throw stateError("EISDIR", key);
    if (entry.directory) {
      const children = this.statement("SELECT id, name, attachment FROM entries WHERE path >= ? AND path < ? AND directory = 0")
        .all(key + "/", key + "0");
      for (const child of children) {
        this.removeReferences("entry:" + child.id, immediate);
        if (immediate && ["solution.md", ".converted-solution.md"].includes(child.name)) this.removeArticleState(child.id);
        if (child.attachment) this.scheduleUnused(child.attachment, immediate);
      }
      this.statement("DELETE FROM entries WHERE path >= ? AND path < ?").run(key + "/", key + "0");
    } else {
      this.removeReferences("entry:" + entry.id, immediate);
      if (immediate && ["solution.md", ".converted-solution.md"].includes(entry.name)) this.removeArticleState(entry.id);
      if (entry.attachment) {
        this.scheduleUnused(entry.attachment, immediate);
        // The alias is still needed for retained content and a concurrent edit.
        // The collector removes it with the physical attachment.
        return true;
      }
    }
    this.statement("DELETE FROM entries WHERE path = ?").run(key);
    return true;
  }

  async rm(filename, { recursive = false, force = false } = {}) {
    const removed = this.transaction(() => this.remove(this.key(filename), recursive));
    if (!removed && !force) throw stateError("ENOENT", filename);
    return removed;
  }

  removeArticleState(id) {
    this.removeUnretainedStages(id);
    this.statement("DELETE FROM metadata WHERE name GLOB 'article-link:*' AND value = ?").run(Buffer.from(id));
  }

  move(source, destination) {
    const entry = this.entry(source);
    const parent = path.posix.dirname(destination);
    if (!entry || !this.entry(parent)?.directory) throw stateError("ENOENT", source);
    if (this.entry(destination) || destination.startsWith(source + "/")) throw stateError("EEXIST", destination);
    if (isLiveKnowledgeKey(source)) {
      const articles = entry.directory
        ? this.statement("SELECT id, parent FROM entries WHERE path >= ? AND path < ? AND name IN ('solution.md', '.converted-solution.md')")
          .all(source + "/", source + "0")
        : ["solution.md", ".converted-solution.md"].includes(entry.name)
          ? [{ id: entry.id, parent: path.posix.dirname(source) }] : [];
      for (const { id, parent: formerPath } of articles) {
        this.statement("INSERT INTO metadata(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
          .run("article-link:" + formerPath, Buffer.from(id));
      }
      if (!entry.directory && articles.length && destination.startsWith("knowledge/_trash/")) {
        this.statement("UPDATE staged_images SET node_id = ? WHERE node_id = ?")
          .run(entry.id, this.entry(path.posix.dirname(source)).id);
      }
    }
    if (entry.directory) {
      // Descendant addresses change in one statement. The row identity and revision remain stable.
      this.statement("UPDATE entries SET path = ? || substr(path, ?), parent = ? || substr(parent, ?) WHERE path >= ? AND path < ?")
        .run(destination, source.length + 1, destination, source.length + 1, source + "/", source + "0");
    }
    this.statement("UPDATE entries SET path = ?, parent = ?, name = ? WHERE path = ?")
      .run(destination, parent, path.posix.basename(destination), source);
    if (entry.directory && isLiveKnowledgeKey(source) && isLiveKnowledgeKey(destination)) {
      const markdown = this.statement("SELECT path, contents FROM entries WHERE path >= ? AND path < ? AND name GLOB '*.md'")
        .all(destination + "/", destination + "0");
      for (const record of markdown) {
        const body = Buffer.from(record.contents).toString("utf8");
        const rebased = rebaseAssets(body, source.slice(10), destination.slice(10));
        if (body !== rebased) this.setRecord(record.path, Buffer.from(rebased));
      }
    }
  }

  async rename(source, destination) {
    this.transaction(() => this.move(this.key(source), this.key(destination)));
  }
}

function isLiveKnowledgeKey(key) {
  return key.startsWith("knowledge/") && !key.startsWith("knowledge/_trash/");
}

function isActiveLock(contents) {
  try {
    const expiration = Date.parse(JSON.parse(Buffer.from(contents)).expiresAt);
    return !Number.isFinite(expiration) || expiration > Date.now();
  } catch {
    return true;
  }
}

function currentState() {
  const store = scope.getStore();
  if (!store) throw new Error("An open application state store is required.");
  return store;
}

module.exports = { StateStore, currentState, openDatabase, schemaIsCurrent, SCHEMA };
