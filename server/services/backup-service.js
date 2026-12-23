const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { crc32 } = require("node:zlib");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { EventEmitter } = require("node:events");
const yazl = require("yazl");
const yauzl = require("yauzl");

const { ensureDir, missingAsNull, nowIso, renameDurably } = require("../utils/fs-utils");
const { stateRecords, ensureRecord } = require("../persistence/state-records");
const {
  BackupCaptureError, RestoreValidationError, captureInstance, createManifest, isArchiveEntry, validateInstanceArchive, restoreInstance, syncFile, requireBackupSpace
} = require("../persistence/instance-archive");

const { makeAuditEvent, insertEvent } = require("../persistence/audit-events");

const RESTORE_TIMEOUT_MS = 5 * 60 * 1000;
const RESTORE_RUN_ID = /^rst-\d{8}-\d{6}-(?:[a-f0-9]{6}|[a-f0-9]{16})$/;
const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  scope: "instance",
  includeConfig: false,
  scheduleEnabled: false,
  schedulePreset: "daily-02:00",
  retentionMode: "count+age",
  keepLast: 14,
  maxAgeDays: 30
});

const SCHEDULE_PRESETS = new Set(["hourly", "every6hours", "daily-02:00", "weekly-sun-02:00"]);
const RETENTION_MODES = new Set(["count-only", "age-only", "count+age"]);
const ARCHIVE_ID_PATTERN = /^[A-Za-z0-9._-]+\.zip$/;
const BACKUP_RUN_ID = /^bkp-\d{8}-\d{6}-(?:[a-f0-9]{6}|[a-f0-9]{16})$/;
const MAX_STREAM_PROGRESS_EVENTS = 2500;
const CLEANUP_BATCH = 32;
const RETENTION_PENDING_KEY = "backup-retention-pending";
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

class BackupService {
  constructor(config, logger, options = {}) {
    this.config = config;
    this.logger = logger;
    this.options = options;
    this.state = options.state;

    this.baseDir = config.paths.backupsDirAbsolute;
    this.archivesDir = path.join(this.baseDir, "archives");
    this.tmpDir = path.join(this.baseDir, "tmp");
    this.indexPath = path.join(this.baseDir, "index.json");
    this.settingsPath = path.join(this.baseDir, "settings.json");

    this.activeRun = null;
    this.pendingRun = null;
    this.restartPending = false;
    this.backgroundJobs = new Set();
    this.stopping = false;
    this.progressEmitter = new EventEmitter();
    this.progressEmitter.setMaxListeners(200);

    this.schedulerTimer = null;
    this.cleanupTimer = null;
    this.cleanupTask = null;
    this.cleanupPending = false;
    this.retentionPending = false;

    this.schedulerActive = false;
    this.nextRunAt = "";
    this.lastRunAt = "";

    this.maintenance = {
      active: false,
      phase: "",
      runId: ""
    };

    this.restartHandler = null;
    this.settingsCache = null;
    this.settingsCacheExpiresAt = 0;
    this.indexMutationQueue = Promise.resolve();
  }

  async initialize() {
    await ensureDir(this.baseDir, 0o700);
    const publicDir = await fsp.realpath(path.join(this.config.paths.projectRoot, "public"));
    const storage = await fsp.realpath(this.baseDir);
    for (const directory of [this.archivesDir, this.tmpDir]) {
      const relative = path.relative(publicDir, path.join(storage, path.basename(directory)));
      if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
        throw new Error("Backup storage must be outside the public web directory.");
      }
      await ensureDir(directory, 0o700);
      if (!(await fsp.lstat(directory)).isDirectory()) throw new Error("Backup storage must use private directories.");
      if (process.platform !== "win32") await fsp.chmod(directory, 0o700);
    }
    await ensureRecord(this.indexPath, JSON.stringify({ runs: [] }));
    await ensureRecord(this.settingsPath, JSON.stringify(DEFAULT_SETTINGS));
    await this.runCleanup();
    this.cleanupTimer = setInterval(() => { void this.runCleanup(); }, this.options.cleanupIntervalMs ?? 60000);
    this.cleanupTimer.unref();

    const settings = await this.getSettings();
    this.#syncSchedulerState(settings);
  }

  runCleanup() {
    if (this.stopping || this.activeRun || this.pendingRun || this.options.isPersistenceBlocked?.()) return Promise.resolve();
    if (!this.cleanupTask) {
      this.cleanupTask = this.#reconcileInterruptedBackups().catch(() => {
        this.logger.warn("Backup cleanup could not finish. Cleanup will retry.", { event: "backup_cleanup_failed" });
        this.cleanupPending = true;
      }).finally(() => { this.cleanupTask = null; });
    }
    return this.cleanupTask;
  }

  async #reconcileInterruptedBackups() {
    const index = await this.#readIndex();
    const interrupted = index.runs.filter((run) => run.type === "backup" &&
      (run.status === "running" || run.cleanupArchive) && BACKUP_RUN_ID.test(run.id));
    const snapshots = (await fsp.readdir(this.tmpDir)).filter((entry) => entry.endsWith("-snapshot") &&
      BACKUP_RUN_ID.test(entry.slice(0, -"-snapshot".length)));
    // Only files produced by backup capture are eligible. Restores and
    // validated archives keep their own lifecycle.
    this.cleanupPending = snapshots.length > CLEANUP_BATCH || interrupted.length > CLEANUP_BATCH;
    for (const entry of snapshots.slice(0, CLEANUP_BATCH)) {
      await this.#removeBackupOutput(path.join(this.tmpDir, entry), entry, true);
    }
    for (const run of interrupted.slice(0, CLEANUP_BATCH)) {
      if (!await this.#removeBackupOutput(path.join(this.archivesDir, run.id + ".zip"), run.id, false)) continue;
      if (run.cleanupArchive) await this.#upsertRun({ ...run, cleanupArchive: false });
      else await this.#failRun(run.id, new Error("The backup was interrupted. Start a new backup."));
    }
    const restores = index.runs.filter((run) => run.type === "restore" && run.status === "running" && RESTORE_RUN_ID.test(run.id));
    const restoreWorkspaces = (await fsp.readdir(this.tmpDir)).filter((name) => RESTORE_RUN_ID.test(name));
    this.cleanupPending ||= restores.length > CLEANUP_BATCH || restoreWorkspaces.length > CLEANUP_BATCH;
    for (const run of restores.slice(0, CLEANUP_BATCH)) {
      // If the transaction committed, the run and its success event committed
      // with it. A running record means SQLite kept the destination state.
      this.#persistRestoreOutcome(run, { action: "restore_failed",
        message: "Restore was interrupted. Destination data remains active. Check the safety snapshot before retrying.",
        rolledBack: run.progress?.phase === "apply" });
    }
    for (const name of restoreWorkspaces.slice(0, CLEANUP_BATCH)) {
      await this.#removeBackupOutput(path.join(this.tmpDir, name), name, true);
    }
    this.retentionPending = this.retentionPending || Boolean(
      this.state.statement("SELECT 1 FROM metadata WHERE name = ?").get(RETENTION_PENDING_KEY)
    );
    if (this.retentionPending) await this.#retryRetention();
  }

  async #retryRetention() {
    try {
      this.state.statement("INSERT OR IGNORE INTO metadata(name, value) VALUES (?, X'01')").run(RETENTION_PENDING_KEY);
      await this.#applyRetention();
      this.state.statement("DELETE FROM metadata WHERE name = ?").run(RETENTION_PENDING_KEY);
      this.retentionPending = false;
    } catch {
      this.retentionPending = true;
      this.logger.warn("Backup retention could not finish. Cleanup will retry.", { event: "backup_retention_failed" });
    }
  }

  async shutdown() {
    this.stopping = true;
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    await this.cleanupTask;
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.schedulerActive = false;
    while (this.backgroundJobs.size) await Promise.allSettled(this.backgroundJobs);
    await this.indexMutationQueue;
  }

  #trackBackground(job) {
    this.backgroundJobs.add(job);
    const done = () => this.backgroundJobs.delete(job);
    void job.then(done, done);
  }

  setRestartHandler(handler) {
    this.restartHandler = typeof handler === "function" ? handler : null;
  }

  getRuntime() {
    return {
      schedulerActive: this.schedulerActive,
      nextRunAt: this.nextRunAt || "",
      lastRunAt: this.lastRunAt || "",
      runningJob: this.getActiveRun(),
      attachmentStorage: this.state.attachmentUsage(),
      cleanupPending: this.cleanupPending || this.retentionPending
    };
  }

  getMaintenanceStatus() {
    return {
      active: Boolean(this.maintenance.active),
      phase: this.maintenance.phase || "",
      runId: this.maintenance.runId || ""
    };
  }

  isWriteMaintenanceActive() {
    return Boolean(this.maintenance.active);
  }

  isRestoreTransitionActive() {
    return this.pendingRun?.type === "restore" || this.activeRun?.type === "restore" || this.restartPending;
  }

  async getSettings() {
    const now = Date.now();
    if (this.settingsCache && now < this.settingsCacheExpiresAt) {
      return { ...this.settingsCache };
    }

    const parsed = JSON.parse(await stateRecords.readFile(this.settingsPath, "utf8"));
    const settings = normalizeSettings(parsed);
    this.settingsCache = { ...settings };
    this.settingsCacheExpiresAt = now + 1000;
    return { ...settings };
  }

  async updateSettings(input) {
    const merged = normalizeSettings({ ...(await this.getSettings()), ...(input || {}) });

    if (!SCHEDULE_PRESETS.has(merged.schedulePreset)) {
      return { ok: false, message: "Invalid schedule preset." };
    }

    if (!RETENTION_MODES.has(merged.retentionMode)) {
      return { ok: false, message: "Invalid retention mode." };
    }

    if (!Number.isInteger(merged.keepLast) || merged.keepLast < 1 || merged.keepLast > 10000) {
      return { ok: false, message: "keepLast must be between 1 and 10000." };
    }

    if (!Number.isInteger(merged.maxAgeDays) || merged.maxAgeDays < 1 || merged.maxAgeDays > 3650) {
      return { ok: false, message: "maxAgeDays must be between 1 and 3650." };
    }

    await stateRecords.writeFile(this.settingsPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    this.settingsCache = { ...merged };
    this.settingsCacheExpiresAt = Date.now() + 1000;

    this.#syncSchedulerState(merged);

    this.logger.info("Backup settings updated", {
      event: "backup_settings_update",
      settings: merged
    });

    return {
      ok: true,
      settings: { ...merged },
      runtime: this.getRuntime()
    };
  }

  async listRuns(limitInput = DEFAULT_LIST_LIMIT) {
    const limit = clampInt(limitInput, 1, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT);
    const index = await this.#readIndex();
    return normalizeRunList(index.runs)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
      .slice(0, limit);
  }

  async getRun(runIdInput) {
    const runId = normalizeRunId(runIdInput);
    if (!runId) {
      return null;
    }

    const index = await this.#readIndex();
    const runs = normalizeRunList(index.runs);
    const run = runs.find((entry) => entry.id === runId);
    return run ? structuredClone(run) : null;
  }

  getActiveRun() {
    if (!this.activeRun) {
      return null;
    }

    return {
      id: this.activeRun.id,
      type: this.activeRun.type,
      trigger: this.activeRun.trigger,
      status: this.activeRun.status,
      createdAt: this.activeRun.createdAt,
      startedAt: this.activeRun.startedAt,
      createdBy: this.activeRun.createdBy,
      label: this.activeRun.label,
      archiveId: this.activeRun.archiveId,
      progress: this.activeRun.progress,
      lastEventAt: this.activeRun.lastEventAt,
      source: this.activeRun.source || null,
      safetySnapshotRunId: this.activeRun.safetySnapshotRunId || "",
      progressEvents: Array.isArray(this.activeRun.progressEvents)
        ? this.activeRun.progressEvents.slice(-120)
        : []
    };
  }

  subscribeToRun(runIdInput, handler) {
    const runId = normalizeRunId(runIdInput);
    if (!runId || typeof handler !== "function") {
      return () => {};
    }

    const wrapped = (payload) => {
      if (!payload || payload.runId !== runId) {
        return;
      }
      handler(payload);
    };

    this.progressEmitter.on("progress", wrapped);
    return () => {
      this.progressEmitter.off("progress", wrapped);
    };
  }

  async startManualBackup(input, actor) {
    const run = createRunRecord({
      type: "backup",
      trigger: "manual",
      createdBy: normalizeActor(actor),
      label: normalizeLabel(input && input.label)
    });

    return this.#startRun(run, async () => ({ retentionEnabled: true }));
  }

  async startRestore(input, actor, file, { setup = false } = {}) {
    if (String(input.typedConfirm ?? "").trim().toUpperCase() !== "RESTORE") {
      return { ok: false, message: "Type RESTORE to confirm replacement of the app data." };
    }
    const upload = input.sourceType === "upload";
    const archiveId = upload ? "" : normalizeArchiveId(input.archiveId);
    if ((setup && !upload) || (!upload && (input.sourceType !== "existing" || !archiveId))) {
      return { ok: false, message: "Choose a backup archive." };
    }
    if (upload && (!Buffer.isBuffer(file?.buffer) || file.buffer.length > this.config.backups.uploadMaxBytes)) {
      return { ok: false, message: "Choose a ZIP archive within the upload size limit." };
    }
    const ownerChoice = setup ? "new" : input.ownerChoice;
    if (!setup && !["destination", "backup", "backup-reset"].includes(ownerChoice)) {
      return { ok: false, message: "Choose which Owner credentials to use after restoration." };
    }
    const needsPassword = setup || ownerChoice === "backup-reset";
    if (needsPassword && (!input.password || input.password !== input.confirmPassword)) {
      return { ok: false, message: "Enter the new password twice." };
    }
    const selection = {
      ownerChoice: ownerChoice === "backup-reset" ? "backup" : ownerChoice,
      newOwner: setup ? { username: input.username, password: input.password } : undefined,
      resetPassword: ownerChoice === "backup-reset" ? input.password : undefined,
      renameConflictingAccountTo: input.renameConflictingAccountTo
    };
    const token = setup ? input.token : undefined;
    const authorize = () => this.options.authorizeRestore({ actor, setup, token });
    if (!await authorize()) return { ok: false, statusCode: 403, message: "Restore authorization is unavailable or expired." };

    const run = createRunRecord({
      type: "restore",
      trigger: "manual",
      createdBy: actor,
      source: { sourceType: input.sourceType, archiveId }
    });
    const workspace = path.join(this.tmpDir, run.id);
    const archivePath = path.join(workspace, "archive.zip");
    let workspaceCreated = false;
    try {
      return await this.#startRun(run, async () => {
        const existing = upload ? null : await this.resolveArchiveForDownload(archiveId);
        if (existing && (!existing.ok || existing.sizeBytes > this.config.backups.uploadMaxBytes)) {
          await existing.file?.close();
          return { ok: false, message: "This backup is unavailable or exceeds the restore size limit." };
        }
        try {
          await fsp.mkdir(workspace, { mode: 0o700 });
          workspaceCreated = true;
          await requireBackupSpace(workspace, upload ? file.buffer.length : existing.sizeBytes);
          if (upload) {
            await fsp.writeFile(archivePath, file.buffer, { flag: "wx", mode: 0o600 });
          } else {
            await pipeline(existing.file.createReadStream({ autoClose: false, start: 0, end: existing.sizeBytes - 1 }),
              fs.createWriteStream(archivePath, { flags: "wx", mode: 0o600 }),
              { signal: AbortSignal.timeout(RESTORE_TIMEOUT_MS) });
          }
        } finally {
          await existing?.file.close();
        }
        return { archivePath, authorize, selection, setup };
      });
    } catch (error) {
      if (error instanceof BackupCaptureError) return { ok: false, message: error.message };
      throw error;
    } finally {
      if (workspaceCreated && this.activeRun?.id !== run.id) {
        await this.#removeBackupOutput(workspace, run.id, true);
      }
    }
  }

  async waitForRestore(runId) {
    while (this.activeRun?.id === runId && this.backgroundJobs.size) {
      await Promise.allSettled(this.backgroundJobs);
    }
    return this.getRun(runId);
  }

  async #startRun(run, prepare) {
    const current = this.pendingRun || this.activeRun;
    if (current) return { ok: false, message: `Another backup job is active (${current.id}).` };
    if (this.stopping || this.restartPending || this.cleanupTask) {
      return { ok: false, message: "Backup jobs are temporarily unavailable." };
    }
    if (run.type === "backup" && this.cleanupPending) {
      return { ok: false, message: "Backup cleanup is pending. Check private backup storage and retry." };
    }
    this.pendingRun = run;
    try {
      const options = await prepare();
      if (options.ok === false) return options;
      await this.#appendRun(run);
      this.#setActiveRun(run);
      if (run.type === "restore") {
        const autoRestartOnRestore = Boolean(this.config.backups.autoRestartOnRestore);
        this.#trackBackground(this.#executeRestoreRun(run.id, { ...options, autoRestartOnRestore }));
        return { ok: true, runId: run.id, status: "running", restartPlanned: autoRestartOnRestore };
      }
      this.#trackBackground(this.#executeBackupRun(run.id, options));
      return { ok: true, runId: run.id, status: "running" };
    } finally {
      this.pendingRun = null;
    }
  }

  async deleteRunByArchiveOrId(identifierInput) {
    const identifier = String(identifierInput || "").trim();
    if (!identifier) {
      return { ok: false, message: "Run id or archive id is required." };
    }

    return this.#queueIndexMutation(async () => {
      const { runs } = await this.#readIndex();
      const target = runs.find((run) => run.id === identifier || run.archiveId === identifier);
      if (!target) return { ok: false, message: "Run not found." };
      if (this.activeRun?.id === target.id || target.cleanupArchive || (this.cleanupTask && target.status === "running")) {
        return { ok: false, message: "This backup job is active or awaiting cleanup." };
      }
      if (target.archiveId) {
        try {
          await fsp.rm(path.join(this.archivesDir, target.archiveId), { force: true });
        } catch {
          return { ok: false, message: "Could not delete the backup archive. Check backup storage and retry." };
        }
      }
      await this.#writeIndex({ runs: runs.filter((run) => run.id !== target.id) });
      return { ok: true, runId: target.id, archiveId: target.archiveId || "" };
    });
  }

  async resolveArchiveForDownload(archiveIdInput) {
    const archiveId = normalizeArchiveId(archiveIdInput);
    if (!archiveId) {
      return { ok: false, message: "Invalid archive id." };
    }

    return this.#queueIndexMutation(async () => {
      const index = await this.#readIndex();
      const run = index.runs.find((entry) =>
        entry.type === "backup" && entry.status === "completed" && entry.archiveId === archiveId);
      const notFound = { ok: false, message: "Archive not found." };
      if (!run) return notFound;
      const archivePath = path.join(this.archivesDir, archiveId);
      const stat = await missingAsNull(fsp.lstat(archivePath));
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== run.sizeBytes) return notFound;
      const file = await missingAsNull(fsp.open(archivePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)));
      if (!file) return notFound;
      try {
        const opened = await file.stat();
        if (opened.dev === stat.dev && opened.ino === stat.ino && opened.size === run.sizeBytes) {
          return { ok: true, archiveId, file, sizeBytes: opened.size };
        }
      } catch (error) {
        await file.close();
        throw error;
      }
      await file.close();
      return notFound;
    });
  }

  async #executeBackupRun(runId, options) {
    const workspace = path.join(this.tmpDir, runId + "-snapshot");
    const archiveId = runId + ".zip";
    const archivePath = path.join(this.archivesDir, archiveId);
    let workspaceCreated = false;
    let publishing = false;
    let snapshot;
    try {
      const run = await this.#ensureRunById(runId);
      if (!run) {
        return;
      }

      const startedAt = nowIso();
      run.startedAt = startedAt;
      run.status = "running";
      run.progress = {
        phase: "collect",
        message: "Collecting files for backup."
      };
      await this.#upsertRun(run);
      this.#emitRunProgress(run.id, {
        eventType: "status",
        status: "running",
        progress: run.progress
      });

      await fsp.mkdir(workspace, { mode: 0o700 });
      workspaceCreated = true;
      const maxZipBytes = this.config.backups.uploadMaxBytes;
      const maxBytes = Math.min(maxZipBytes * 4, Number.MAX_SAFE_INTEGER);
      snapshot = await captureInstance(this.state, workspace, options.captureFence ?? this.options.captureFence, maxBytes);
      const entries = snapshot.entries;
      const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
      const manifest = createManifest(entries, startedAt);
      const inventory = Buffer.from(JSON.stringify(manifest) + "\n", "utf8");
      if (totalBytes + inventory.length > maxBytes) {
        throw new BackupCaptureError("The snapshot exceeds the supported unpacked archive limit.");
      }
      const partial = path.join(workspace, "archive.zip");
      await createZipArchive({ archivePath: partial, entries, inventory, maxZipBytes,
        onProgress: (payload) => this.#emitRunProgress(run.id, {
          eventType: "progress", status: "running", progress: { phase: "archive", message: "Writing verified snapshot." },
          archiveProgress: payload
        })
      });
      await requireBackupSpace(workspace, totalBytes + inventory.length);
      const verifyDir = path.join(workspace, "verify");
      try {
        const extracted = await extractZipSafely({ archivePath: partial, destinationDir: verifyDir, maxBytes });
        await validateInstanceArchive(verifyDir, extracted.paths, manifest);
      } catch (error) {
        if (error.code === "ENOSPC" || error.code === "EDQUOT") throw error;
        throw new BackupCaptureError("The completed ZIP failed backup verification.");
      }
      await syncFile(partial);
      const stat = await fsp.stat(partial);
      publishing = true;
      await renameDurably(partial, archivePath);

      const endedAt = nowIso();
      run.status = "completed";
      run.archiveId = archiveId;
      run.endedAt = endedAt;
      run.durationMs = Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
      run.sizeBytes = stat.size;
      run.resultSummary = {
        files: entries.length,
        totalBytes: totalBytes,
        manifestSchemaVersion: manifest.schemaVersion
      };
      run.errorMessage = "";
      run.progress = {
        phase: "complete",
        message: "Backup completed."
      };
      await this.#upsertRun(run);
      publishing = false;
      this.lastRunAt = endedAt;
      this.#emitRunProgress(run.id, {
        eventType: "status",
        status: "completed",
        progress: run.progress
      });

      if (options && options.retentionEnabled) {
        await this.#retryRetention();
      }
    } catch (error) {
      const cleanupArchive = publishing && !await this.#removeBackupOutput(archivePath, runId, false);
      const failure = error instanceof BackupCaptureError ? error.message
        : error?.code === "ENOSPC" || error?.code === "EDQUOT"
          ? "Backup storage ran out of space. Free space and retry."
          : "The backup could not be captured. Check storage permissions, available space, and application data.";
      await this.#failRun(runId, new Error(failure), cleanupArchive);
    } finally {
      snapshot?.release();
      if (workspaceCreated) await this.#removeBackupOutput(workspace, runId, true);
      if (this.activeRun && this.activeRun.id === runId) {
        this.activeRun = null;
      }
      const latestSettings = await this.getSettings();
      this.#recomputeNextRun(latestSettings);
    }
  }

  async #removeBackupOutput(filename, runId, recursive) {
    try {
      await fsp.rm(filename, { recursive, force: true });
      return true;
    } catch {
      this.cleanupPending = true;
      this.logger.error("Could not remove incomplete backup files from private storage. Cleanup will retry.", {
        event: "backup_cleanup_failed", runId
      });
      return false;
    }
  }

  async #executeRestoreRun(runId, options) {
    const tmpRoot = path.join(this.tmpDir, runId);
    const extractDir = path.join(tmpRoot, "extract");
    let run;
    let committed = false;
    try {
      run = await this.#ensureRunById(runId);
      run.startedAt = nowIso();
      await this.#restorePhase(run, "extract", "Validating the restore archive.");
      const maxBytes = this.config.backups.uploadMaxBytes * 4;
      const signal = AbortSignal.timeout(RESTORE_TIMEOUT_MS);
      let summary;
      let attachments;
      try {
        summary = await extractZipSafely({ archivePath: options.archivePath, destinationDir: extractDir, maxBytes, signal });
        attachments = await validateInstanceArchive(extractDir, summary.paths, undefined, signal);
      } catch (error) {
        if (signal.aborted) throw new RestoreValidationError("Archive validation exceeded the time limit.");
        if (["ENOSPC", "EDQUOT"].includes(error.code) || error instanceof BackupCaptureError) throw error;
        throw new RestoreValidationError("The archive failed current-format, inventory, checksum, path or database validation.");
      }

      await this.options.runRestoreWrite(async () => {
        if (!await options.authorize()) throw new RestoreValidationError("Restore authorization changed or expired.");
        const accounts = await this.options.prepareRestore(extractDir, options.selection);
        options.selection = null;
        if (!options.setup) {
          await this.#restorePhase(run, "safety-snapshot", "Creating a verified safety snapshot.");
          const safetyRun = await this.#createSafetySnapshot(run.createdBy, run.id);
          if (safetyRun?.status !== "completed") {
            throw new RestoreValidationError("The safety snapshot could not be verified. Check backup storage before retrying.");
          }
          run.safetySnapshotRunId = safetyRun.id;
        }
        this.#setMaintenance(run.id, "apply", true);
        await this.#restorePhase(run, "stage-blobs", "Installing verified attachment files.");
        await restoreInstance(this.state, extractDir, attachments, {
          accounts,
          fault: this.options.restoreFault,
          verify: () => this.#reloadRestoredRuntime(runId, { clearSessions: true }),
          onApply: () => this.#restorePhase(run, "apply", "Replacing and verifying application data."),
          onRollback: async () => {
            await this.options.restoreFault("restore-after-rollback");
            await this.#reloadRestoredRuntime(runId);
          },
          complete: () => {
            const selection = accounts.events.at(-1);
            this.#persistRestoreOutcome(run, {
              action: "restore_completed",
              selection,
              summary: { extractedEntries: summary.entries, extractedBytes: summary.bytes,
                restartPlanned: Boolean(options.autoRestartOnRestore && !options.setup) }
            });
          }
        });
      });
      committed = true;
      await this.options.restoreFault("restore-after-commit");
      if (options.autoRestartOnRestore && !options.setup) this.#requestRestart(run.id);
    } catch (error) {
      if (committed) {
        this.logger.warn("Restore committed but automatic restart could not be requested.", { event: "restore_restart_failed", runId });
      } else if (!this.state.db || this.options.isPersistenceBlocked()) {
        this.logger.error("Restore requires storage recovery. Restart to let SQLite reconcile the restore.",
          { event: "restore_recovery_required", runId });
      } else if (run) {
        const message = error instanceof RestoreValidationError || error instanceof BackupCaptureError ? error.message
          : ["ENOSPC", "EDQUOT"].includes(error.code) ? "Storage ran out of space during restore."
            : "Restore could not be completed. Check private storage and Backup Manager History before retrying.";
        try {
          this.#persistRestoreOutcome(run, { action: "restore_failed", message, rolledBack: error.restoreRolledBack });
        } catch {
          this.options.blockRestoreStorage();
          this.logger.error("Restore outcome could not be recorded. Restart after resolving the storage problem.",
            { event: "restore_recovery_required", runId });
        }
      }
    } finally {
      this.#setMaintenance("", "", false);
      await this.#removeBackupOutput(tmpRoot, runId, true);
      this.activeRun = null;
      if (!this.options.isPersistenceBlocked()) {
        const finished = await this.getRun(runId);
        if (finished && finished.status !== "running") {
          this.lastRunAt = finished.endedAt;
          this.#emitRunProgress(runId, {
            eventType: "status", status: finished.status, progress: finished.progress,
            errorMessage: finished.errorMessage, restartPlanned: finished.resultSummary?.restartPlanned
          });
        }
        this.#recomputeNextRun(await this.getSettings());
      }
    }
  }

  async #reloadRestoredRuntime(runId, options) {
    this.settingsCache = null;
    this.settingsCacheExpiresAt = 0;
    await this.options.reloadRestoreRuntime(runId, options);
    this.#syncSchedulerState(await this.getSettings());
  }

  async #restorePhase(run, phase, message) {
    run.progress = { phase, message };
    await this.#upsertRun(run);
    this.#emitRunProgress(run.id, { eventType: "progress", status: "running", progress: run.progress });
  }

  #persistRestoreOutcome(run, { action, message, rolledBack, selection, summary }) {
    const endedAt = nowIso();
    const success = action === "restore_completed";
    const terminal = {
      ...run, status: success ? "completed" : "failed", endedAt,
      durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(run.startedAt || run.createdAt)),
      errorMessage: message || "", resultSummary: summary || null,
      progress: { phase: success ? "complete" : "failed", message: message || "Restore completed. Sign in again." }
    };
    this.state.transaction(() => {
      const key = "settings/backup-runs";
      const index = JSON.parse(this.state.buffer(key));
      index.runs = index.runs.map((entry) => entry.id === run.id ? terminal : entry);
      this.state.setRecord(key, Buffer.from(JSON.stringify(index)));
      if (selection) {
        insertEvent(this.state, makeAuditEvent({ action: selection.action, actor: selection.actor,
          target: selection.target, meta: { ownerChoice: selection.ownerChoice } }));
      }
      const event = { action, actor: run.createdBy, target: run.id, status: success ? "success" : "failure" };
      this.options.stageRestoreOutcome(event);
      if (rolledBack) this.options.stageRestoreOutcome({ ...event, action: "restore_rolled_back", status: "success" });
    });
  }

  async #createSafetySnapshot(actor, restoreRunId) {
    const run = createRunRecord({
      type: "backup", trigger: "safety-snapshot", createdBy: actor, label: `safety-snapshot:${restoreRunId}`
    });
    await this.#appendRun(run);
    // The restore already owns both the request and SQLite writer fences.
    await this.#executeBackupRun(run.id, { retentionEnabled: false, captureFence: (task) => task() });
    return this.getRun(run.id);
  }

  async #failRun(runId, error, cleanupArchive = false) {
    const run = await this.#ensureRunById(runId);
    if (!run) {
      return;
    }

    run.status = "failed";
    run.cleanupArchive = Boolean(cleanupArchive);
    if (run.type === "backup") {
      run.archiveId = "";
      run.sizeBytes = 0;
      run.resultSummary = null;
    }
    run.endedAt = nowIso();
    run.durationMs = Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt || run.createdAt));
    run.errorMessage = error && error.message ? error.message : "Backup job failed.";
    run.progress = {
      phase: "failed",
      message: run.errorMessage
    };

    await this.#upsertRun(run);
    this.lastRunAt = run.endedAt;

    this.#emitRunProgress(run.id, {
      eventType: "status",
      status: "failed",
      progress: run.progress,
      errorMessage: run.errorMessage
    });

    this.logger.error("Backup job failed", {
      event: "backup_run_failed",
      runId,
      error: run.errorMessage
    });
  }

  async #readIndex() {
    const parsed = JSON.parse(await stateRecords.readFile(this.indexPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.runs)) {
      return { runs: [] };
    }
    return {
      runs: normalizeRunList(parsed.runs)
    };
  }

  async #writeIndex(payload) {
    const runs = normalizeRunList(payload && payload.runs);
    const keep = (run) => run.status === "running" || run.cleanupArchive || (run.status === "completed" && run.archiveId);
    const retained = runs.filter(keep);
    const history = runs.filter((run) => !keep(run))
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")))
      .slice(-Math.max(10, Number(this.config.backups.maxRunHistory || 5000)));

    await stateRecords.writeFile(this.indexPath, `${JSON.stringify({ runs: [...retained, ...history] }, null, 2)}\n`, "utf8");
  }

  #queueIndexMutation(handler) {
    const run = this.indexMutationQueue.then(() => handler(), () => handler());
    this.indexMutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async #appendRun(run) {
    return this.#queueIndexMutation(async () => {
      const index = await this.#readIndex();
      index.runs.push(structuredClone(run));
      await this.#writeIndex(index);
    });
  }

  async #upsertRun(run) {
    return this.#queueIndexMutation(async () => {
      const index = await this.#readIndex();
      const runs = normalizeRunList(index.runs);
      const idx = runs.findIndex((entry) => entry.id === run.id);
      if (idx >= 0) {
        runs[idx] = structuredClone(run);
      } else {
        runs.push(structuredClone(run));
      }
      await this.#writeIndex({ runs });
    });
  }

  async #ensureRunById(runId) {
    return this.getRun(runId);
  }

  #setActiveRun(run) {
    this.activeRun = {
      id: run.id,
      type: run.type,
      trigger: run.trigger,
      status: run.status,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      createdBy: run.createdBy,
      label: run.label,
      archiveId: run.archiveId,
      source: run.source || null,
      safetySnapshotRunId: run.safetySnapshotRunId || "",
      lastEventAt: nowIso(),
      progress: {
        phase: "starting",
        message: "Job starting."
      },
      progressEvents: []
    };

    this.#emitRunProgress(run.id, {
      eventType: "status",
      status: "running",
      progress: this.activeRun.progress
    });
  }

  #emitRunProgress(runId, payload) {
    if (this.activeRun && this.activeRun.id === runId) {
      this.activeRun.lastEventAt = nowIso();
      if (payload && payload.progress) {
        this.activeRun.progress = payload.progress;
      }

      if (Array.isArray(this.activeRun.progressEvents)) {
        this.activeRun.progressEvents.push({ at: this.activeRun.lastEventAt, ...payload });
        if (this.activeRun.progressEvents.length > MAX_STREAM_PROGRESS_EVENTS) {
          this.activeRun.progressEvents.splice(0, this.activeRun.progressEvents.length - MAX_STREAM_PROGRESS_EVENTS);
        }
      }
    }

    this.progressEmitter.emit("progress", {
      runId,
      at: nowIso(),
      ...payload
    });
  }

  #setMaintenance(runId, phase, active) {
    this.maintenance.active = Boolean(active);
    this.maintenance.runId = active ? String(runId || "") : "";
    this.maintenance.phase = active ? String(phase || "") : "";
  }

  #syncSchedulerState(settings) {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }

    if (!settings.scheduleEnabled) {
      this.schedulerActive = false;
      this.nextRunAt = "";
      return;
    }

    this.schedulerActive = true;
    this.#recomputeNextRun(settings);

    const intervalMs = clampInt(this.config.backups.schedulerTickSeconds, 5, 300, 30) * 1000;
    this.schedulerTimer = setInterval(() => {
      const tick = this.#tickScheduler().catch((error) => {
        this.logger.warn("Backup scheduler tick failed", {
          event: "backup_scheduler_tick_failed",
          error: error && error.message ? error.message : String(error)
        });
      });
      this.#trackBackground(tick);
    }, intervalMs);
  }

  #recomputeNextRun(settings) {
    if (!settings.scheduleEnabled) {
      this.nextRunAt = "";
      return;
    }

    const next = computeNextRunDate(new Date(), settings.schedulePreset);
    this.nextRunAt = next ? next.toISOString() : "";
  }

  async #tickScheduler() {
    if (this.stopping || this.options?.isPersistenceBlocked?.()) return;
    const settings = await this.getSettings();
    if (this.stopping || this.options?.isPersistenceBlocked?.()) return;
    if (!settings.scheduleEnabled) {
      this.nextRunAt = "";
      return;
    }

    if (!this.nextRunAt) {
      this.#recomputeNextRun(settings);
      return;
    }

    if (this.activeRun || this.pendingRun || this.restartPending) {
      return;
    }

    const due = Date.parse(this.nextRunAt);
    if (!Number.isFinite(due)) {
      this.#recomputeNextRun(settings);
      return;
    }

    if (Date.now() < due) {
      return;
    }

    const run = createRunRecord({
      type: "backup",
      trigger: "scheduled",
      createdBy: "system",
      label: `scheduled:${settings.schedulePreset}`
    });

    const started = await this.#startRun(run, async () => ({ retentionEnabled: true }));

    if (started.ok) this.#recomputeNextRun(settings);
  }

  async #applyRetention() {
    const settings = await this.getSettings();
    const mode = settings.retentionMode;

    await this.#queueIndexMutation(async () => {
      const { runs } = await this.#readIndex();
      const backups = runs.filter((run) => run.type === "backup" && run.status === "completed" && run.archiveId)
        .sort((a, b) => b.endedAt.localeCompare(a.endedAt) || b.createdAt.localeCompare(a.createdAt));
      const now = Date.now();
      const deleted = new Set();
      let failures = 0;
      for (const [index, run] of backups.entries()) {
        const overCount = mode !== "age-only" && index >= settings.keepLast;
        const overAge = mode !== "count-only" && now - Date.parse(run.endedAt || run.createdAt) >=
          settings.maxAgeDays * 24 * 60 * 60 * 1000;
        if ((!overCount && !overAge) || this.activeRun?.id === run.id) continue;
        try {
          await fsp.rm(path.join(this.archivesDir, run.archiveId), { force: true });
          deleted.add(run.id);
        } catch {
          failures += 1;
        }
      }
      if (deleted.size) await this.#writeIndex({ runs: runs.filter((run) => !deleted.has(run.id)) });
      if (failures) throw new Error("Could not remove expired backups.");
    });
  }

  #requestRestart(runId) {
    if (!this.restartHandler) {
      this.logger.warn("Restore completed but no restart handler is configured", {
        event: "backup_restore_restart_handler_missing",
        runId
      });
      return;
    }

    this.restartPending = true;
    setTimeout(() => {
      try {
        this.restartHandler();
      } catch (error) {
        this.logger.error("Restart handler failed", {
          event: "backup_restore_restart_handler_failed",
          runId,
          error: error && error.message ? error.message : String(error)
        });
      }
    }, 250);
  }
}
function createRunRecord({ type, trigger, createdBy, label, source = null }) {
  const runId = createRunId(type === "restore" ? "rst" : "bkp");
  const createdAt = nowIso();
  return {
    id: runId,
    type,
    trigger,
    status: "running",
    createdAt,
    startedAt: createdAt,
    endedAt: "",
    createdBy,
    label: label || "",
    archiveId: "",
    sizeBytes: 0,
    durationMs: 0,
    source: source || null,
    safetySnapshotRunId: "",
    errorMessage: "",
    resultSummary: null,
    progress: {
      phase: "starting",
      message: "Job queued."
    }
  };
}

function createRunId(prefix) {
  const stamp = new Date();
  const parts = [
    stamp.getFullYear(),
    pad2(stamp.getMonth() + 1),
    pad2(stamp.getDate()),
    "-",
    pad2(stamp.getHours()),
    pad2(stamp.getMinutes()),
    pad2(stamp.getSeconds())
  ].join("");
  const rand = crypto.randomBytes(8).toString("hex");
  return `${prefix}-${parts}-${rand}`;
}

function normalizeRunList(input) {
  if (!Array.isArray(input)) {
    return [];
  }

  return input
    .map((entry) => normalizeRun(entry))
    .filter(Boolean);
}

function normalizeRun(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const runId = normalizeRunId(entry.id);
  if (!runId) {
    return null;
  }

  const status = ["running", "completed", "failed"].includes(entry.status) ? entry.status : "failed";
  const type = entry.type === "restore" ? "restore" : "backup";
  const trigger = ["manual", "scheduled", "safety-snapshot"].includes(entry.trigger) ? entry.trigger : "manual";

  return {
    id: runId,
    type,
    trigger,
    status,
    ...(status === "failed" && type === "backup" && entry.cleanupArchive === true ? { cleanupArchive: true } : {}),
    createdAt: String(entry.createdAt || ""),
    startedAt: String(entry.startedAt || ""),
    endedAt: String(entry.endedAt || ""),
    createdBy: normalizeActor(entry.createdBy),
    label: normalizeLabel(entry.label),
    archiveId: normalizeArchiveId(entry.archiveId) || "",
    sizeBytes: Number.isFinite(Number(entry.sizeBytes)) ? Number(entry.sizeBytes) : 0,
    durationMs: Number.isFinite(Number(entry.durationMs)) ? Number(entry.durationMs) : 0,
    source: normalizeRunSource(entry.source),
    safetySnapshotRunId: normalizeRunId(entry.safetySnapshotRunId) || "",
    errorMessage: String(entry.errorMessage || ""),
    resultSummary: entry.resultSummary && typeof entry.resultSummary === "object"
      ? structuredClone(entry.resultSummary)
      : null,
    progress: entry.progress && typeof entry.progress === "object"
      ? {
        phase: String(entry.progress.phase || ""),
        message: String(entry.progress.message || "")
      }
      : { phase: "", message: "" }
  };
}

function normalizeRunSource(source) {
  if (!source || typeof source !== "object") {
    return null;
  }

  const sourceType = source.sourceType === "upload" ? "upload" : "existing";
  return {
    sourceType,
    archiveId: normalizeArchiveId(source.archiveId) || ""
  };
}

function normalizeSettings(input) {
  const source = input && typeof input === "object" ? input : {};
  const merged = {
    ...DEFAULT_SETTINGS,
    ...source
  };

  return {
    version: 1,
    scope: "instance",
    includeConfig: false,
    scheduleEnabled: Boolean(merged.scheduleEnabled),
    schedulePreset: SCHEDULE_PRESETS.has(String(merged.schedulePreset || ""))
      ? String(merged.schedulePreset)
      : DEFAULT_SETTINGS.schedulePreset,
    retentionMode: RETENTION_MODES.has(String(merged.retentionMode || ""))
      ? String(merged.retentionMode)
      : DEFAULT_SETTINGS.retentionMode,
    keepLast: clampInt(merged.keepLast, 1, 10000, DEFAULT_SETTINGS.keepLast),
    maxAgeDays: clampInt(merged.maxAgeDays, 1, 3650, DEFAULT_SETTINGS.maxAgeDays)
  };
}

function normalizeArchiveId(input) {
  const value = String(input || "").trim();
  if (!value || !ARCHIVE_ID_PATTERN.test(value)) {
    return "";
  }
  return value;
}

function normalizeRunId(input) {
  const value = String(input || "").trim();
  if (!value || !/^[A-Za-z0-9._-]+$/.test(value)) {
    return "";
  }
  return value;
}

function normalizeActor(input) {
  const value = String(input || "").trim();
  return value || "system";
}

function normalizeLabel(input) {
  return String(input || "").trim().slice(0, 120);
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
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

async function createZipArchive({ archivePath, entries, inventory, maxZipBytes, onProgress }) {
  const zip = new yazl.ZipFile();
  let source;
  let bytes = 0;
  let read = 0;
  zip.on("error", (error) => zip.outputStream.destroy(error));
  const budget = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxZipBytes) return callback(new BackupCaptureError("The ZIP exceeds the configured restore upload limit."));
      callback(null, chunk);
    }
  });
  const write = pipeline(zip.outputStream, budget, fs.createWriteStream(archivePath, { flags: "wx", mode: 0o600 }));
  try {
    for (const { absolutePath, archivePath: member, sizeBytes } of entries) {
      zip.addReadStreamLazy(member, { size: sizeBytes, mode: 0o100600 }, (callback) => {
        source = fs.createReadStream(absolutePath);
        source.on("error", (error) => zip.outputStream.destroy(error));
        source.once("end", () => {
          read += 1;
          if (read === entries.length || read % 100 === 0) onProgress({ completed: read, total: entries.length });
        });
        callback(null, source);
      });
    }
    zip.addBuffer(inventory, "manifest.json", { mode: 0o100600 });
    zip.end();
  } catch (error) {
    zip.outputStream.destroy(error);
  }
  try {
    await write;
  } finally {
    if (source && !source.closed) {
      const closed = new Promise((resolve) => source.once("close", resolve));
      source.destroy();
      await closed;
    }
  }
}

async function extractZipSafely({ archivePath, destinationDir, maxBytes, signal }) {
  await fsp.mkdir(destinationDir, { mode: 0o700 });
  const zip = await yauzl.openPromise(archivePath, { lazyEntries: true, strictFileNames: true });
  let bytes = 0;
  const paths = new Set();
  try {
    if (zip.entryCount > 100002) throw new Error("Archive has too many members.");
    for await (const entry of zip.eachEntry()) {
      signal?.throwIfAborted();
      const { fileName, uncompressedSize: size, externalFileAttributes: attributes } = entry;
      const mode = (attributes >>> 16) & 0o170000;
      if (!isArchiveEntry(fileName) || paths.has(fileName) || (attributes & 0x10) ||
          (mode !== 0 && mode !== 0o100000) || !Number.isSafeInteger(size) || size <= 0 || bytes + size > maxBytes ||
          (fileName === "manifest.json" && size > 32 * 1024 * 1024)) {
        throw new Error("Archive contains a duplicate, invalid or oversized member.");
      }
      if (signal) await requireBackupSpace(destinationDir, size);
      paths.add(fileName);
      const destPath = path.join(destinationDir, fileName);
      await ensureDir(path.dirname(destPath), 0o700);
      let checksum = 0;
      const verified = new Transform({
        transform(chunk, _encoding, callback) {
          checksum = crc32(chunk, checksum);
          callback(null, chunk);
        }
      });
      const input = await zip.openReadStreamPromise(entry);
      await pipeline(input, verified, fs.createWriteStream(destPath, { flags: "wx", mode: 0o600 }), { signal });
      if (checksum !== entry.crc32) throw new Error("Archive entry checksum failed.");
      bytes += size;
    }
    return { entries: paths.size, bytes, paths };
  } finally {
    zip.close();
  }
}

function computeNextRunDate(now, preset) {
  const base = new Date(now);
  base.setMilliseconds(0);
  base.setSeconds(0);

  if (preset === "hourly") {
    base.setMinutes(0);
    base.setHours(base.getHours() + 1);
    return base;
  }

  if (preset === "every6hours") {
    base.setMinutes(0);
    const hour = base.getHours();
    const nextHour = Math.floor(hour / 6) * 6 + 6;
    if (nextHour >= 24) {
      base.setDate(base.getDate() + 1);
      base.setHours(nextHour - 24);
    } else {
      base.setHours(nextHour);
    }
    return base;
  }

  if (preset === "daily-02:00") {
    const next = new Date(base);
    next.setHours(2, 0, 0, 0);
    if (next.getTime() <= now.getTime()) {
      next.setDate(next.getDate() + 1);
    }
    return next;
  }

  if (preset === "weekly-sun-02:00") {
    const next = new Date(base);
    next.setHours(2, 0, 0, 0);
    const day = next.getDay();
    const daysUntilSunday = (7 - day) % 7;
    next.setDate(next.getDate() + daysUntilSunday);
    if (next.getTime() <= now.getTime()) {
      next.setDate(next.getDate() + 7);
    }
    return next;
  }

  return null;
}

async function exists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  BackupService,
  SCHEDULE_PRESETS,
  RETENTION_MODES
};



