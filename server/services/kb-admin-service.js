const { stateRecords: fs } = require("../persistence/state-records");
const path = require("path");
const { EventEmitter } = require("events");
const { missingAsNull } = require("../utils/fs-utils");
const { ARCHIVED_SOLUTION } = require("./trash-service");
const { stableAttachmentName } = require("../utils/asset-paths");
const { currentState } = require("../persistence/state-store");
const { writeRecord, writeAttachmentAlias, removeRecord, removeTree, moveTree, afterCommit } = require("../persistence/sqlite-operations");
const {
  normalizeKbRelativePath,
  resolveKbPath,
  validateFolderName
} = require("../utils/path-utils");

const ADMIN_TREE_BUILD_CONCURRENCY = 12;
const INTEGRITY_SCAN_CONCURRENCY = 12;
const IMG_SRC_PATTERN = /<img\b[^>]*\bsrc\s*=\s*(?:"([^\"]+)"|'([^']+)'|([^\s>]+))/gi;
const INTEGRITY_HISTORY_FILE = "integrity-history.json";
const INTEGRITY_HISTORY_MAX_ROWS = 5000;
const INTEGRITY_LIVE_SWEEP_INTERVAL_MS = 2 * 60 * 1000;

class KBAdminService {
  constructor(config, logger, sanitizeService, draftService, flagService, versionService, contentAccessService) {
    this.config = config;
    this.contentAccessService = contentAccessService;
    this.logger = logger;
    this.sanitizeService = sanitizeService;
    this.draftService = draftService;
    this.flagService = flagService;
    this.versionService = versionService;
    this.kbRoot = config.paths.kbRootAbsolute;
    this.treeCache = null;
    this.treeCacheDirty = true;
    this.treeCacheBuiltAt = null;
    this.treeCacheRebuildPromise = null;
    this.treeCacheVersion = 0;
    this.treeCacheSerialized = null;
    this.treeCacheSerializedVersion = -1;
    this.integrityCache = null;
    this.integrityCacheDirty = true;
    this.integrityScanPromise = null;
    this.integrityCacheVersion = 0;
    this.integrityHistoryPath = path.join(config.paths.dataDirAbsolute, INTEGRITY_HISTORY_FILE);
    this.integrityHistoryRows = [];
    this.integrityHistoryLoaded = false;
    this.integrityEvents = new EventEmitter();
    this.integrityEvents.setMaxListeners(100);
    this.integritySweepTimer = null;
    this.integrityRefreshTask = null;
    this.integrityStopped = false;
    this.integrityRefreshQueued = false;
    this.integrityRefreshQueuedReason = "";
  }

  async getKnowledgebaseTree() {
    if (this.treeCache && !this.treeCacheDirty) {
      return this.treeCache;
    }

    if (this.treeCacheRebuildPromise) {
      await this.treeCacheRebuildPromise;
      return this.treeCache || {
        label: "Knowledgebase",
        path: "",
        children: []
      };
    }

    const startVersion = this.treeCacheVersion;
    this.treeCacheRebuildPromise = this.#rebuildTreeCacheUnlocked("read", startVersion)
      .finally(() => {
        this.treeCacheRebuildPromise = null;
      });

    await this.treeCacheRebuildPromise;
    return this.treeCache || {
      label: "Knowledgebase",
      path: "",
      children: []
    };
  }

  async getScopedTree(authContext) {
    if (authContext.user.automaticFlagAccess) await this.getKnowledgebaseTree().catch(() => null);
    const definitions = await this.flagService.listDefinitions().catch(() => null);
    const children = definitions ? await this.#buildTree(this.kbRoot, "", definitions, authContext) : [];
    return { label: "Knowledgebase", path: "", children };
  }

  async getKnowledgebaseTreeSerialized() {
    const tree = await this.getKnowledgebaseTree();
    const version = this.treeCacheVersion;

    if (!this.treeCacheSerialized || this.treeCacheSerializedVersion !== version) {
      this.treeCacheSerialized = JSON.stringify(tree);
      this.treeCacheSerializedVersion = version;
    }

    return {
      ok: true,
      serialized: this.treeCacheSerialized,
      version,
      builtAt: this.treeCacheBuiltAt,
      dirty: this.treeCacheDirty
    };
  }

  markTreeCacheDirty(reason = "manual") {
    this.treeCacheDirty = true;
    this.treeCacheVersion += 1;
    this.treeCacheSerialized = null;
    this.treeCacheSerializedVersion = -1;
    this.integrityCacheDirty = true;
    this.integrityCacheVersion += 1;

    if (reason) {
      this.logger.info("Admin tree cache marked dirty", {
        event: "kb_admin_tree_dirty",
        reason
      });
    }

    this.queueIntegrityRefresh(reason || "tree-dirty");

    return {
      ok: true,
      dirty: this.treeCacheDirty,
      builtAt: this.treeCacheBuiltAt,
      version: this.treeCacheVersion
    };
  }

  getTreeCacheStatus() {
    return {
      ok: true,
      dirty: this.treeCacheDirty,
      rebuilding: Boolean(this.treeCacheRebuildPromise),
      builtAt: this.treeCacheBuiltAt,
      hasCache: Boolean(this.treeCache),
      version: this.treeCacheVersion
    };
  }

  async initializeIntegrityRuntime({ reload = false, startTimer = true } = {}) {
    this.integrityStopped = false;
    if (reload) {
      this.integrityHistoryLoaded = false;
      this.integrityHistoryRows = [];
      this.integrityCache = null;
      this.integrityCacheDirty = true;
    }
    await this.#ensureIntegrityHistoryLoaded();
    await this.scanIntegrity({ force: true, reason: "startup" });
    if (startTimer) this.resumeIntegritySweep();
  }

  resumeIntegritySweep() {
    this.integrityStopped = false;
    this.#startIntegritySweepTimer();
  }

  async shutdownIntegrityRuntime() {
    this.integrityStopped = true;
    if (this.integritySweepTimer) {
      clearInterval(this.integritySweepTimer);
      this.integritySweepTimer = null;
    }
    this.integrityEvents.removeAllListeners("update");
    await Promise.allSettled([this.integrityRefreshTask, this.integrityScanPromise]);
  }

  subscribeIntegrityUpdates(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }

    this.integrityEvents.on("update", listener);
    return () => {
      this.integrityEvents.off("update", listener);
    };
  }

  queueIntegrityRefresh(reason = "mutation") {
    if (this.integrityStopped) return;
    const refreshReason = String(reason || "mutation").trim() || "mutation";
    this.integrityCacheDirty = true;
    this.integrityCacheVersion += 1;

    if (this.integrityRefreshTask || this.integrityScanPromise) {
      this.integrityRefreshQueued = true;
      this.integrityRefreshQueuedReason = refreshReason;
      return;
    }

    this.integrityRefreshTask = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      if (this.integrityStopped) return;
      try {
        await this.scanIntegrity({ force: true, reason: refreshReason });
      } catch (error) {
        this.logger.warn("Integrity live refresh failed", {
          event: "kb_integrity_live_refresh_failed",
          reason: refreshReason,
          error: error.message
        });
      }
    }).finally(() => {
      this.integrityRefreshTask = null;
      if (this.integrityRefreshQueued) {
        const queuedReason = this.integrityRefreshQueuedReason || "queued";
        this.integrityRefreshQueued = false;
        this.integrityRefreshQueuedReason = "";
        this.queueIntegrityRefresh(queuedReason);
      }
    });
  }

  async scanIntegrity(options = {}) {
    const force = Boolean(options && options.force);
    const reason = String(options && options.reason ? options.reason : force ? "manual-force" : "read").trim() || "read";
    if (!force && this.integrityCache && !this.integrityCacheDirty) {
      return this.integrityCache;
    }

    if (this.integrityScanPromise) {
      await this.integrityScanPromise;
      return this.integrityCache || {
        ok: false,
        message: "Integrity scan is unavailable."
      };
    }

    const startVersion = this.integrityCacheVersion;
    this.integrityScanPromise = this.#scanIntegrityUnlocked(startVersion, reason)
      .finally(() => {
        this.integrityScanPromise = null;
      });

    await this.integrityScanPromise;
    return this.integrityCache || {
      ok: false,
      message: "Integrity scan is unavailable."
    };
  }
  async clearIntegrityHistory() {
    if (this.integrityScanPromise) {
      await this.integrityScanPromise;
    }

    await this.#ensureIntegrityHistoryLoaded();
    const clearedCount = this.integrityHistoryRows.length;
    await this.#saveIntegrityHistory([]);
    this.integrityHistoryRows = [];

    if (this.integrityCache && typeof this.integrityCache === "object") {
      this.integrityCache = {
        ...this.integrityCache,
        generatedAt: "",
        summary: null,
        brokenImages: [],
        unreachableNodes: [],
        defaultQuestionNodes: [],
        noAnswerNodes: [],
        defaultSolutionNodes: [],
        mixedContentNodes: [],
        emptyQuestionNodes: [],
        emptySolutionNodes: [],
        caseCollisionNodes: [],
        issuesByPath: {},
        historyRows: []
      };
    }

    const clearedAt = new Date().toISOString();
    this.logger.info("Integrity history cleared", {
      event: "kb_integrity_history_cleared",
      clearedAt,
      clearedCount
    });

    const result = {
      ok: true,
      clearedAt,
      clearedCount,
      generatedAt: "",
      summary: null,
      historyRows: []
    };

    this.#emitIntegrityUpdate("history-cleared", result);
    return result;
  }

  async createTopic(topicName, questionText) {
    const nameResult = validateFolderName(topicName);
    if (!nameResult.ok) {
      return nameResult;
    }

    const absolutePath = path.join(this.kbRoot, topicName);
    const collision = await exists(absolutePath);
    if (collision) {
      return { ok: false, message: "Topic already exists." };
    }

    const normalizedQuestion = normalizeQuestion(questionText);
    fs.createRecordDirectory(absolutePath, "question.txt", normalizedQuestion);

    this.logger.info("Topic created", {
      event: "kb_topic_create",
      path: topicName
    });

    const patched = this.#applyIncrementalTreeUpdate("topic-create", () => {
      const rootChildren = this.#getTreeChildrenForPath("");
      if (!rootChildren) {
        return false;
      }

      if (rootChildren.some((entry) => entry && entry.path === topicName)) {
        return true;
      }

      rootChildren.push({
        label: topicName,
        path: topicName,
        type: "node",
        isDefaultContent: isDefaultQuestionText(normalizedQuestion),
        questionText: normalizeQuestionTreeText(normalizedQuestion),
        children: []
      });
      this.#sortTreeChildren(rootChildren);
      return true;
    });

    if (!patched) {
      this.markTreeCacheDirty("topic-create");
    }

    return { ok: true, path: topicName };
  }

  async createAnswer(parentPathInput, answerName, kind) {
    const parentPath = normalizeKbRelativePath(parentPathInput);
    if (!parentPath) {
      return { ok: false, message: "Parent path is required." };
    }

    const nameResult = validateFolderName(answerName);
    if (!nameResult.ok) {
      return nameResult;
    }

    if (!["question", "solution"].includes(kind)) {
      return { ok: false, message: "Invalid answer kind." };
    }

    const parentResolved = resolveKbPath(this.kbRoot, parentPath);
    const parentStats = await fs.stat(parentResolved.absolute).catch(() => null);
    if (!parentStats || !parentStats.isDirectory()) {
      return { ok: false, message: "Parent path not found." };
    }

    const parentHasQuestion = await exists(path.join(parentResolved.absolute, "question.txt"));
    const parentHasSolution = await exists(path.join(parentResolved.absolute, "solution.md"));
    if (!parentHasQuestion || parentHasSolution) {
      return { ok: false, message: "Answers can only be added under a question node." };
    }

    const childAbsolute = path.join(parentResolved.absolute, answerName);
    const childRelative = normalizeKbRelativePath(`${parentResolved.relative}/${answerName}`);
    if (await exists(childAbsolute)) {
      return { ok: false, message: "Answer folder already exists." };
    }

    if (kind === "question") {
      fs.createRecordDirectory(childAbsolute, "question.txt", DEFAULT_QUESTION_TEXT + "\n");
    } else {
      fs.createRecordDirectory(childAbsolute, "solution.md", "");
    }

    this.logger.info("Answer created", {
      event: "kb_answer_create",
      parentPath: parentResolved.relative,
      path: childRelative,
      kind
    });

    const patched = this.#applyIncrementalTreeUpdate("answer-create", () => {
      const parentNode = this.#findTreeNodeByPath(parentResolved.relative);
      if (!parentNode || parentNode.type !== "node") {
        return false;
      }

      if (!Array.isArray(parentNode.children)) {
        parentNode.children = [];
      }

      if (parentNode.children.some((entry) => entry && entry.path === childRelative)) {
        return true;
      }

      const childNode = kind === "solution"
        ? {
            label: answerName,
            path: childRelative,
            type: "terminal",
            isDefaultContent: true,
            flags: [],
            children: []
          }
        : {
            label: answerName,
            path: childRelative,
            type: "node",
            isDefaultContent: true,
            questionText: normalizeQuestionTreeText(DEFAULT_QUESTION_TEXT),
            children: []
          };

      parentNode.children.push(childNode);
      this.#sortTreeChildren(parentNode.children);
      return true;
    });

    if (!patched) {
      this.markTreeCacheDirty("answer-create");
    }

    return { ok: true, path: childRelative };
  }

  async getQuestion(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const questionPath = path.join(resolved.absolute, "question.txt");
    const revision = await fs.readRevision(questionPath);
    if (!revision) {
      return { ok: false, message: "Question not found." };
    }
    const raw = revision.bytes.toString("utf8");

    return {
      ok: true,
      path: resolved.relative,
      question: raw,
      revisionId: revision.revisionId,
      isDefaultContent: isDefaultQuestionText(raw)
    };
  }

  async saveQuestion(pathInput, questionText, actorInput = "") {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const folderStats = await fs.stat(resolved.absolute).catch(() => null);
    if (!folderStats || !folderStats.isDirectory()) {
      return { ok: false, message: "Path not found." };
    }

    const hasSolution = await exists(path.join(resolved.absolute, "solution.md"));
    if (hasSolution) {
      return { ok: false, message: "Cannot save question on terminal solution node." };
    }

    const questionPath = path.join(resolved.absolute, "question.txt");
    const existingQuestion = await missingAsNull(fs.readFile(questionPath, "utf8"));
    if (existingQuestion !== null) {
      await this.#recordVersionSnapshot({
        kbPath: resolved.relative,
        nodeType: "question",
        content: existingQuestion,
        actor: actorInput,
        reason: "before-save-question"
      });
    }

    const normalizedQuestion = normalizeQuestion(questionText);
    await writeRecord(questionPath, normalizedQuestion);

    await afterCommit(() => {
      this.logger.info("Question saved", {
        event: "kb_question_save",
        path: resolved.relative
      });

      const patched = this.#applyIncrementalTreeUpdate("question-save", () => {
        const node = this.#findTreeNodeByPath(resolved.relative);
        if (!node) {
          return false;
        }

        node.type = "node";
        node.isDefaultContent = isDefaultQuestionText(normalizedQuestion);
        node.questionText = normalizeQuestionTreeText(normalizedQuestion);
        if (!Array.isArray(node.children)) {
          node.children = [];
        }
        if (node.flags) {
          delete node.flags;
        }

        return true;
      });

      if (!patched) {
        this.markTreeCacheDirty("question-save");
      }
    });

    return { ok: true };
  }

  async getSolutionPreview(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const solutionPath = path.join(resolved.absolute, "solution.md");
    const raw = await missingAsNull(fs.readFile(solutionPath, "utf8"));
    if (raw === null) {
      return { ok: false, message: "Solution not found." };
    }

    const availableFlags = await this.flagService.listDefinitions();
    const appliedFlags = await this.flagService.listAppliedFlags(resolved.absolute, availableFlags);

    return {
      ok: true,
      path: resolved.relative,
      solutionHtml: this.sanitizeService.renderMarkdown(raw),
      isDefaultContent: isDefaultSolution(raw),
      flagNames: appliedFlags.map((flag) => flag.id),
      flags: appliedFlags.map(toAdminFlag),
      availableFlags: availableFlags.map(toAdminFlag)
    };
  }

  async solutionRevision(pathInput) {
    const resolved = resolveKbPath(this.kbRoot, normalizeKbRelativePath(pathInput));
    if (!resolved.relative) return null;
    const current = await fs.readRevision(path.join(resolved.absolute, "solution.md"));
    if (!current) return null;
    const latest = await this.versionService?.latestSnapshotId(resolved.relative, "solution");
    const flags = await this.flagService.listAppliedFlags(resolved.absolute);
    return { revisionId: current.revisionId, latest, flags };
  }

  async getSolutionForEdit(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const solutionPath = path.join(resolved.absolute, "solution.md");
    const revision = await fs.readRevision(solutionPath);
    if (!revision) return { ok: false, message: "Solution not found." };
    const raw = revision.bytes.toString("utf8");

    const draft = await this.draftService.getDraft(resolved.relative);
    return {
      ok: true,
      path: resolved.relative,
      content: raw,
      publishedContent: raw,
      revisionId: revision.revisionId,
      draftContent: draft ? String(draft.content || "") : null,
      draftExists: Boolean(draft),
      draft: draft
        ? {
            owner: draft.owner,
            createdAt: draft.createdAt,
            updatedAt: draft.updatedAt
          }
        : null
    };
  }

  async getSolutionDraft(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const solutionPath = path.join(resolved.absolute, "solution.md");
    const hasSolution = await exists(solutionPath);
    if (!hasSolution) {
      return { ok: false, message: "Solution not found." };
    }

    const draft = await this.draftService.getDraft(resolved.relative);
    return {
      ok: true,
      path: resolved.relative,
      draftExists: Boolean(draft),
      draft: draft
        ? {
            owner: draft.owner,
            createdAt: draft.createdAt,
            updatedAt: draft.updatedAt
          }
        : null
    };
  }

  async saveSolutionDraft(pathInput, owner, content, flagIds) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const hasSolution = await exists(path.join(resolved.absolute, "solution.md"));
    if (!hasSolution) {
      return { ok: false, message: "Solution not found." };
    }

    return this.draftService.saveDraft({
      pathInput: resolved.relative,
      owner,
      content,
      flagIds
    });
  }

  async discardSolutionDraft(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    return this.draftService.deleteDraft(resolved.relative);
  }

  async publishSolution(pathInput, content, actorInput = "", { preserveDraft = false, reason = "before-publish-solution" } = {}) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const solutionPath = path.join(resolved.absolute, "solution.md");
    const hasSolution = await exists(solutionPath);
    if (!hasSolution) {
      return { ok: false, message: "Solution not found." };
    }

    const existingSolution = await missingAsNull(fs.readFile(solutionPath, "utf8"));
    if (existingSolution !== null) {
      await this.#recordVersionSnapshot({
        kbPath: resolved.relative,
        nodeType: "solution",
        content: existingSolution,
        actor: actorInput,
        reason
      });
    }

    const persistedSolution = String(content ?? "");
    await writeRecord(solutionPath, persistedSolution);
    if (!preserveDraft) await this.draftService.deleteDraft(resolved.relative);

    await afterCommit(() => this.logger.info("Solution published", {
      event: "kb_solution_publish",
      path: resolved.relative
    }));

    const patched = this.#applyIncrementalTreeUpdate("solution-publish", () => {
      const node = this.#findTreeNodeByPath(resolved.relative);
      if (!node) {
        return false;
      }

      node.type = "terminal";
      node.isDefaultContent = isDefaultSolution(persistedSolution);
      if (node.questionText) {
        delete node.questionText;
      }
      if (!Array.isArray(node.children)) {
        node.children = [];
      }
      if (!Array.isArray(node.flags)) {
        node.flags = [];
      }

      return true;
    });

    if (!patched) {
      this.markTreeCacheDirty("solution-publish");
    }

    return { ok: true, path: resolved.relative };
  }

  async updateSolutionFlags(pathInput, flagNamesInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const hasSolution = await exists(path.join(resolved.absolute, "solution.md"));
    if (!hasSolution) {
      return { ok: false, message: "Solution not found." };
    }

    const normalizedFlags = await this.flagService.replaceAssignments(resolved.absolute, flagNamesInput || []);
    if (!normalizedFlags.ok) {
      return normalizedFlags;
    }

    const selectedNames = normalizedFlags.flagNames;
    await afterCommit(() => this.logger.info("Solution flags updated", {
      event: "kb_solution_flags",
      path: resolved.relative,
      flagNames: selectedNames
    }));

    const availableFlags = await this.flagService.listDefinitions();
    const mapByName = new Map(availableFlags.map((entry) => [entry.name, entry]));

    const patched = this.#applyIncrementalTreeUpdate("solution-flags", () => {
      const node = this.#findTreeNodeByPath(resolved.relative);
      if (!node || node.type !== "terminal") {
        return false;
      }

      node.flags = selectedNames
        .map((name) => mapByName.get(name))
        .filter(Boolean)
        .map(toAdminFlag);
      return true;
    });

    if (!patched) {
      this.markTreeCacheDirty("solution-flags");
    }

    return {
      ok: true,
      flagNames: selectedNames
    };
  }

  async getVersionHistory(pathInput, canRead) {
    const target = await this.#resolveVersionTarget(pathInput);
    if (!target.ok) {
      return target;
    }

    if (!this.versionService) {
      return { ok: true, path: target.path, nodeType: target.nodeType, versions: [] };
    }

    const versions = await this.versionService.listSnapshots(target.path, target.nodeType, canRead);
    return {
      ok: true,
      path: target.path,
      nodeType: target.nodeType,
      versions
    };
  }

  async getVersionSnapshot(pathInput, versionId) {
    const target = await this.#resolveVersionTarget(pathInput);
    if (!target.ok || !this.versionService) return null;
    const snapshot = await this.versionService.getSnapshot(target.path, target.nodeType, versionId);
    return snapshot ? { ...snapshot, nodeType: target.nodeType } : null;
  }

  async rollbackVersion(pathInput, versionIdInput, actorInput = "") {
    const versionId = String(versionIdInput || "").trim();
    if (!versionId) {
      return { ok: false, message: "versionId is required." };
    }

    const target = await this.#resolveVersionTarget(pathInput);
    if (!target.ok) {
      return target;
    }

    if (!this.versionService) {
      return { ok: false, message: "Version history is not available." };
    }

    const snapshot = await this.versionService.getSnapshot(target.path, target.nodeType, versionId);
    if (!snapshot) {
      return { ok: false, message: "Version not found." };
    }
    const scope = await this.contentAccessService.folderScope(target.path);
    if (!scope || !Array.isArray(snapshot.flagIds) ||
        snapshot.flagIds.some((id) => !scope.flags.some((flag) => flag.id === id))) {
      return { ok: false, message: "This revision is unavailable under the current restrictions." };
    }

    const currentContent = await missingAsNull(fs.readFile(target.filePath, "utf8"));
    if (currentContent === null) {
      return { ok: false, message: "Current content is unavailable." };
    }

    await this.#recordVersionSnapshot({
      kbPath: target.path, nodeType: target.nodeType, content: currentContent,
      actor: actorInput, reason: "before-rollback"
    });
    await writeRecord(target.filePath, String(snapshot.content || ""));

    await afterCommit(() => this.logger.info("Version rollback applied", {
      event: "kb_version_rollback",
      path: target.path,
      nodeType: target.nodeType,
      versionId,
      actor: normalizeActor(actorInput)
    }));

    const patched = this.#applyIncrementalTreeUpdate("version-rollback", () => {
      const node = this.#findTreeNodeByPath(target.path);
      if (!node) {
        return false;
      }

      if (target.nodeType === "solution") {
        node.type = "terminal";
        node.isDefaultContent = isDefaultSolution(String(snapshot.content || ""));
        if (node.questionText) {
          delete node.questionText;
        }
        if (!Array.isArray(node.flags)) {
          node.flags = [];
        }
      } else {
        node.type = "node";
        node.isDefaultContent = isDefaultQuestionText(String(snapshot.content || ""));
        node.questionText = normalizeQuestionTreeText(String(snapshot.content || ""));
        if (!Array.isArray(node.children)) {
          node.children = [];
        }
      }

      return true;
    });

    if (!patched) {
      this.markTreeCacheDirty("version-rollback");
    }

    return {
      ok: true,
      path: target.path,
      nodeType: target.nodeType,
      versionId
    };
  }

  async deleteVersion(pathInput, versionIdInput, actorInput = "") {
    const versionId = String(versionIdInput || "").trim();
    if (!versionId) {
      return { ok: false, message: "versionId is required." };
    }

    const target = await this.#resolveVersionTarget(pathInput);
    if (!target.ok) {
      return target;
    }

    if (!this.versionService) {
      return { ok: false, message: "Version history is not available." };
    }

    const deleted = await this.versionService.deleteSnapshot(target.path, target.nodeType, versionId);
    if (!deleted.ok) {
      return deleted;
    }

    this.logger.info("Version deleted", {
      event: "kb_version_delete",
      path: target.path,
      nodeType: target.nodeType,
      versionId,
      actor: normalizeActor(actorInput)
    });

    return {
      ok: true,
      path: target.path,
      nodeType: target.nodeType,
      versionId
    };
  }

  async convertSolutionToNode(pathInput, questionText, actorInput = "") {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const solutionPath = path.join(resolved.absolute, "solution.md");
    const hasSolution = await exists(solutionPath);
    if (!hasSolution) {
      return { ok: false, message: "Solution not found." };
    }

    const archivedName = ARCHIVED_SOLUTION;
    const archivedPath = path.join(resolved.absolute, archivedName);
    if (await exists(archivedPath)) return { ok: false, message: "An archived solution already occupies this question." };

    const currentSolution = await missingAsNull(fs.readFile(solutionPath, "utf8"));
    if (currentSolution !== null) {
      await this.#recordVersionSnapshot({
        kbPath: resolved.relative,
        nodeType: "solution",
        content: currentSolution,
        actor: actorInput,
        reason: "before-convert-solution-to-node"
      });
    }

    await moveTree(solutionPath, archivedPath);
    // Retain restrictions with archived content/assets. Converting back or
    // restoring a historical body must not silently make them public.

    const questionPath = path.join(resolved.absolute, "question.txt");
    const existingQuestion = await missingAsNull(fs.readFile(questionPath, "utf8"));
    if (existingQuestion !== null) {
      await this.#recordVersionSnapshot({
        kbPath: resolved.relative,
        nodeType: "question",
        content: existingQuestion,
        actor: actorInput,
        reason: "before-save-question"
      });
    }

    const normalizedQuestion = normalizeQuestion(questionText);
    await writeRecord(questionPath, normalizedQuestion);

    await afterCommit(() => {
      this.logger.info("Converted solution to node", {
        event: "kb_convert_solution_to_node",
        path: resolved.relative,
        archivedName
      });

      const patched = this.#applyIncrementalTreeUpdate("convert-solution-to-node", () => {
        const node = this.#findTreeNodeByPath(resolved.relative);
        if (!node) {
          return false;
        }

        node.type = "node";
        node.isDefaultContent = isDefaultQuestionText(normalizedQuestion);
        node.questionText = normalizeQuestionTreeText(normalizedQuestion);
        if (!Array.isArray(node.children)) {
          node.children = [];
        }
        if (node.flags) {
          delete node.flags;
        }
        return true;
      });

      if (!patched) {
        this.markTreeCacheDirty("convert-solution-to-node");
      }
    });

    return { ok: true, path: resolved.relative, archivedName };
  }

  async convertNodeToSolution(pathInput, confirmDestructive, actorInput = "") {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const questionPath = path.join(resolved.absolute, "question.txt");
    const hasQuestion = await exists(questionPath);
    if (!hasQuestion) {
      return { ok: false, message: "Question node not found." };
    }

    const childFolders = await listChildFolders(resolved.absolute);
    if (childFolders.length > 0 && !confirmDestructive) {
      return { ok: false, requiresConfirm: true, message: "Review the affected answers before converting." };
    }

    const currentQuestion = await missingAsNull(fs.readFile(questionPath, "utf8"));
    if (currentQuestion !== null) {
      await this.#recordVersionSnapshot({
        kbPath: resolved.relative,
        nodeType: "question",
        content: currentQuestion,
        actor: actorInput,
        reason: "before-convert-node-to-solution"
      });
    }

    await removeRecord(questionPath);
    const archivedPath = path.join(resolved.absolute, ARCHIVED_SOLUTION);
    const solutionPath = path.join(resolved.absolute, "solution.md");
    if (await exists(archivedPath)) await moveTree(archivedPath, solutionPath);
    else await writeRecord(solutionPath, "");
    const retainedFlags = await this.flagService.listAppliedFlags(resolved.absolute);

    await afterCommit(() => {
      this.logger.info("Converted node to solution", {
        event: "kb_convert_node_to_solution",
        path: resolved.relative,
        deletedChildren: childFolders.length
      });

      const patched = this.#applyIncrementalTreeUpdate("convert-node-to-solution", () => {
        const node = this.#findTreeNodeByPath(resolved.relative);
        if (!node) {
          return false;
        }

        node.type = "terminal";
        node.isDefaultContent = true;
        if (node.questionText) {
          delete node.questionText;
        }
        node.children = [];
        node.flags = retainedFlags.map(toAdminFlag);
        return true;
      });

      if (!patched) {
        this.markTreeCacheDirty("convert-node-to-solution");
      }
    });

    return { ok: true, path: resolved.relative };
  }


  async moveQuestionNode(sourcePathInput, destinationParentPathInput, auth) {
    const sourcePath = normalizeKbRelativePath(sourcePathInput);
    const destinationParentPath = normalizeKbRelativePath(destinationParentPathInput);

    if (!sourcePath || sourcePath.startsWith("_trash")) {
      return { ok: false, message: "Source path is required." };
    }

    if (!destinationParentPath || destinationParentPath.startsWith("_trash")) {
      return { ok: false, message: "Destination parent path is required." };
    }

    if (sourcePath === destinationParentPath || destinationParentPath.startsWith(`${sourcePath}/`)) {
      return { ok: false, message: "Cannot move a node into itself or its descendant." };
    }

    const sourceResolved = resolveKbPath(this.kbRoot, sourcePath);
    const destinationParentResolved = resolveKbPath(this.kbRoot, destinationParentPath);

    const sourceStats = await fs.stat(sourceResolved.absolute).catch(() => null);
    if (!sourceStats || !sourceStats.isDirectory()) {
      return { ok: false, message: "Source path not found." };
    }

    const destinationParentStats = await fs.stat(destinationParentResolved.absolute).catch(() => null);
    if (!destinationParentStats || !destinationParentStats.isDirectory()) {
      return { ok: false, message: "Destination parent path not found." };
    }

    const [sourceHasQuestion, sourceHasSolution] = await Promise.all([
      exists(path.join(sourceResolved.absolute, "question.txt")),
      exists(path.join(sourceResolved.absolute, "solution.md"))
    ]);
    if (!sourceHasQuestion || sourceHasSolution) {
      return { ok: false, message: "Source must be a question node." };
    }

    const [destinationHasQuestion, destinationHasSolution] = await Promise.all([
      exists(path.join(destinationParentResolved.absolute, "question.txt")),
      exists(path.join(destinationParentResolved.absolute, "solution.md"))
    ]);
    if (!destinationHasQuestion || destinationHasSolution) {
      return { ok: false, message: "Destination must be a question node." };
    }

    const sourceName = path.basename(sourceResolved.relative);
    const destinationRelative = normalizeKbRelativePath(`${destinationParentResolved.relative}/${sourceName}`);
    if (!destinationRelative) {
      return { ok: false, message: "Unable to compute destination path." };
    }

    if (destinationRelative === sourceResolved.relative) {
      return { ok: false, message: "Source and destination are the same." };
    }

    if (destinationRelative.startsWith(`${sourceResolved.relative}/`)) {
      return { ok: false, message: "Cannot move a node into itself or its descendant." };
    }

    if (!await this.contentAccessService.destinationAccess(destinationRelative, auth)) {
      return { ok: false, statusCode: 404, message: "This item is unavailable." };
    }

    const destinationAbsolute = resolveKbPath(this.kbRoot, destinationRelative).absolute;
    const collision = await exists(destinationAbsolute);
    if (collision) {
      return { ok: false, message: "Move collision: destination already exists." };
    }

    await moveTree(sourceResolved.absolute, destinationAbsolute);

    await afterCommit(() => this.logger.info("Question node moved", {
      event: "kb_move_question",
      oldPath: sourceResolved.relative,
      newPath: destinationRelative
    }));

    await afterCommit(() => {
      const patched = this.#applyIncrementalTreeUpdate("path-move-question", () => {
        const found = this.#findTreeNodeWithParent(sourceResolved.relative);
        if (!found || !Array.isArray(found.parentChildren) || found.index < 0) {
          return false;
        }

        const destinationParentChildren = this.#getTreeChildrenForPath(destinationParentResolved.relative);
        if (!destinationParentChildren) {
          return false;
        }

        const movingNode = found.node;
        const oldPrefix = movingNode.path;

        found.parentChildren.splice(found.index, 1);
        this.#rewriteTreeNodePath(movingNode, oldPrefix, destinationRelative);
        destinationParentChildren.push(movingNode);

        this.#sortTreeChildren(found.parentChildren);
        this.#sortTreeChildren(destinationParentChildren);
        return true;
      });

      if (!patched) {
        this.markTreeCacheDirty("path-move-question");
      }
    });

    return {
      ok: true,
      oldPath: sourceResolved.relative,
      path: destinationRelative
    };
  }

  async renamePath(pathInput, newNameInput, auth) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath || normalizedPath.startsWith("_trash")) {
      return { ok: false, message: "Invalid path for rename." };
    }

    const nameResult = validateFolderName(newNameInput);
    if (!nameResult.ok) {
      return nameResult;
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const parentAbsolute = path.dirname(resolved.absolute);
    const destinationAbsolute = path.join(parentAbsolute, newNameInput);
    const destinationRelative = normalizeKbRelativePath(path.relative(this.kbRoot, destinationAbsolute));

    const sourceStats = await fs.stat(resolved.absolute).catch(() => null);
    if (!sourceStats || !sourceStats.isDirectory()) {
      return { ok: false, message: "Path not found." };
    }

    if (!await this.contentAccessService.destinationAccess(destinationRelative, auth)) {
      return { ok: false, statusCode: 404, message: "This item is unavailable." };
    }

    const collision = await exists(destinationAbsolute);
    if (collision) {
      return { ok: false, message: "Rename collision: destination already exists." };
    }

    await moveTree(resolved.absolute, destinationAbsolute);

    await afterCommit(() => this.logger.info("Path renamed", {
      event: "kb_rename",
      oldPath: resolved.relative,
      newPath: destinationRelative
    }));

    await afterCommit(() => {
      const patched = this.#applyIncrementalTreeUpdate("path-rename", () => {
        const found = this.#findTreeNodeWithParent(resolved.relative);
        if (!found || !Array.isArray(found.parentChildren) || found.index < 0) {
          return false;
        }

        const destinationParentPath = destinationRelative.includes("/")
          ? destinationRelative.slice(0, destinationRelative.lastIndexOf("/"))
          : "";
        const destinationParentChildren = this.#getTreeChildrenForPath(destinationParentPath);
        if (!destinationParentChildren) {
          return false;
        }

        const movingNode = found.node;
        const oldPrefix = movingNode.path;

        found.parentChildren.splice(found.index, 1);
        movingNode.label = newNameInput;
        this.#rewriteTreeNodePath(movingNode, oldPrefix, destinationRelative);
        destinationParentChildren.push(movingNode);

        this.#sortTreeChildren(found.parentChildren);
        this.#sortTreeChildren(destinationParentChildren);
        return true;
      });

      if (!patched) {
        this.markTreeCacheDirty("path-rename");
      }
    });

    return { ok: true, path: destinationRelative };
  }

  async listSolutionImages(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const hasSolution = await exists(path.join(resolved.absolute, "solution.md"));
    if (!hasSolution) {
      return { ok: false, message: "Solution folder not found." };
    }

    const entries = await fs.readdir(resolved.absolute, { withFileTypes: true }).catch(() => []);
    const images = entries
      .filter((entry) => entry.isFile())
      .filter((entry) => this.config.uploads.allowedImageExtensions.includes(
        path.extname(entry.name).toLowerCase().replace(".", "")
      ))
      .map((entry) => {
        const filename = String(entry.name || "").trim();
        const relativePath = normalizeKbRelativePath(`${resolved.relative}/${filename}`);
        return {
          filename,
          relativePath
        };
      })
      .filter((entry) => entry.filename && entry.relativePath)
      .sort((a, b) => a.filename.localeCompare(b.filename, undefined, { sensitivity: "base" }));

    return {
      ok: true,
      path: resolved.relative,
      images
    };
  }

  async linkStagedImage(kbPath, image) {
    const resolved = resolveKbPath(this.kbRoot, kbPath);
    if (!await exists(path.join(resolved.absolute, "solution.md"))) {
      return { ok: false, message: "Images can only be uploaded to solution folders." };
    }
    const state = currentState();
    if (!await state.resolveBlob(image.hash, image.size)) {
      return { ok: false, message: "The staged image is unavailable. Insert it again before publishing." };
    }
    const extension = image.media_type.split("/").at(-1).replace("jpeg", "jpg");
    if (!this.config.uploads.allowedImageExtensions.includes(extension)) return { ok: false, message: "Unsupported image type." };
    const filename = "image-" + image.id + "." + extension;
    const existing = state.entry(state.key(path.join(resolved.absolute, filename)));
    if (existing && existing.attachment !== image.hash) {
      return { ok: false, message: "The attachment identity is unavailable. Insert the image again." };
    }
    writeAttachmentAlias(path.join(resolved.absolute, filename), image);
    return { ok: true, filename };
  }

  async #rebuildTreeCacheUnlocked(reason = "manual", startVersion = this.treeCacheVersion) {
    const definitions = await this.flagService.listDefinitions();
    const children = await this.#buildTree(this.kbRoot, "", definitions);

    const tree = {
      label: "Knowledgebase",
      path: "",
      children
    };

    this.treeCache = tree;
    this.treeCacheBuiltAt = new Date().toISOString();
    this.treeCacheSerialized = null;
    this.treeCacheSerializedVersion = -1;

    const staleDuringBuild = this.treeCacheVersion !== startVersion;
    this.treeCacheDirty = staleDuringBuild;

    this.logger.info("Admin tree cache rebuilt", {
      event: "kb_admin_tree_rebuild",
      reason,
      builtAt: this.treeCacheBuiltAt,
      staleDuringBuild,
      startVersion,
      currentVersion: this.treeCacheVersion
    });

    return tree;
  }

  #applyIncrementalTreeUpdate(reason, mutator) {
    const result = afterCommit(() => this.#patchTreeAfterCommit(reason, mutator));
    return result ?? true;
  }

  #patchTreeAfterCommit(reason, mutator) {
    if (!this.treeCache || this.treeCacheDirty || this.treeCacheRebuildPromise) {
      this.markTreeCacheDirty(reason);
      return false;
    }

    const patchFn = typeof mutator === "function" ? mutator : () => false;
    let patched = false;
    try {
      patched = Boolean(patchFn(this.treeCache));
    } catch (error) {
      this.logger.warn("Admin tree cache incremental patch failed", {
        event: "kb_admin_tree_patch_error",
        reason,
        error: error.message
      });
      return false;
    }

    if (!patched) {
      this.markTreeCacheDirty(reason);
      return false;
    }

    this.treeCacheBuiltAt = new Date().toISOString();
    this.treeCacheVersion += 1;
    this.treeCacheSerialized = null;
    this.treeCacheSerializedVersion = -1;
    this.integrityCacheDirty = true;
    this.integrityCacheVersion += 1;

    this.logger.info("Admin tree cache patched", {
      event: "kb_admin_tree_patch",
      reason,
      builtAt: this.treeCacheBuiltAt,
      version: this.treeCacheVersion
    });

    this.queueIntegrityRefresh(reason || "tree-patch");
    return true;
  }

  #startIntegritySweepTimer() {
    if (this.integritySweepTimer) {
      clearInterval(this.integritySweepTimer);
      this.integritySweepTimer = null;
    }

    this.integritySweepTimer = setInterval(() => {
      this.queueIntegrityRefresh("periodic-sweep");
    }, INTEGRITY_LIVE_SWEEP_INTERVAL_MS);

    if (typeof this.integritySweepTimer.unref === "function") {
      this.integritySweepTimer.unref();
    }
  }

  #emitIntegrityUpdate(reason, resultInput) {
    const result = resultInput && typeof resultInput === "object"
      ? resultInput
      : this.integrityCache;
    if (!result || typeof result !== "object") {
      return;
    }

    this.integrityEvents.emit("update", {
      ok: true,
      reason: String(reason || "scan").trim() || "scan",
      emittedAt: new Date().toISOString(),
      result
    });
  }

  async #scanIntegrityUnlocked(startVersion = this.integrityCacheVersion, reason = "scan") {
    await this.#ensureIntegrityHistoryLoaded();

    const summary = {
      scannedNodes: 0,
      questionNodes: 0,
      solutionNodes: 0,
      brokenImageRefs: 0,
      solutionsWithBrokenImages: 0,
      unreachableNodes: 0,
      defaultQuestionTextNodes: 0,
      questionNodesWithoutAnswers: 0,
      defaultSolutionContentNodes: 0,
      mixedContentNodes: 0,
      emptyQuestionNodes: 0,
      emptySolutionNodes: 0,
      caseCollisionNodes: 0
    };
    const brokenImages = [];
    const unreachableNodes = [];
    const defaultQuestionNodes = [];
    const noAnswerNodes = [];
    const defaultSolutionNodes = [];
    const mixedContentNodes = [];
    const emptyQuestionNodes = [];
    const emptySolutionNodes = [];
    const caseCollisionNodes = [];
    const issuesByPath = {};
    const affectedSolutionPaths = new Set();

    await this.#scanIntegrityDirectory(this.kbRoot, "", {
      parentNodeType: "root",
      ancestorBlockedReason: "",
      summary,
      brokenImages,
      unreachableNodes,
      defaultQuestionNodes,
      noAnswerNodes,
      defaultSolutionNodes,
      mixedContentNodes,
      emptyQuestionNodes,
      emptySolutionNodes,
      caseCollisionNodes,
      issuesByPath,
      affectedSolutionPaths
    });

    const generatedAt = new Date().toISOString();
    const staleDuringBuild = this.integrityCacheVersion !== startVersion;
    this.integrityCacheDirty = staleDuringBuild;
    const result = {
      ok: true,
      generatedAt,
      summary,
      brokenImages,
      unreachableNodes,
      defaultQuestionNodes,
      noAnswerNodes,
      defaultSolutionNodes,
      mixedContentNodes,
      emptyQuestionNodes,
      emptySolutionNodes,
      caseCollisionNodes,
      issuesByPath
    };

    const historyRows = this.#mergeIntegrityHistoryRows(result, generatedAt);
    this.integrityHistoryRows = historyRows;
    try {
      await this.#saveIntegrityHistory();
    } catch {
      result.historySavePending = true;
      this.integrityCacheDirty = true;
      this.logger.warn("Failed to persist integrity history. A subsequent scan will retry.", {
        event: "kb_integrity_history_persist_failed"
      });
    }
    result.historyRows = this.integrityHistoryRows.slice();

    this.integrityCache = result;

    this.logger.info("Integrity scan completed", {
      event: "kb_integrity_scan_complete",
      generatedAt,
      staleDuringBuild,
      startVersion,
      currentVersion: this.integrityCacheVersion,
      scannedNodes: summary.scannedNodes,
      brokenImageRefs: summary.brokenImageRefs,
      unreachableNodes: summary.unreachableNodes,
      defaultQuestionTextNodes: summary.defaultQuestionTextNodes,
      questionNodesWithoutAnswers: summary.questionNodesWithoutAnswers,
      defaultSolutionContentNodes: summary.defaultSolutionContentNodes,
      mixedContentNodes: summary.mixedContentNodes,
      emptyQuestionNodes: summary.emptyQuestionNodes,
      emptySolutionNodes: summary.emptySolutionNodes,
      caseCollisionNodes: summary.caseCollisionNodes,
      historyRows: result.historyRows.length,
      reason
    });

    this.#emitIntegrityUpdate(reason, result);
  }

  async #scanIntegrityDirectory(absoluteDir, relativeDir, context) {
    const entries = await fs.readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
    const childDirs = entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !entry.name.startsWith("."))
      .filter((entry) => !(absoluteDir === this.kbRoot && entry.name === "_trash"));
    const caseCollisionLookup = buildCaseCollisionLookup(childDirs);

    await mapWithConcurrency(
      childDirs,
      INTEGRITY_SCAN_CONCURRENCY,
      async (child) => {
        const childAbsolute = path.join(absoluteDir, child.name);
        const childRelative = normalizeKbRelativePath(`${relativeDir}/${child.name}`);
        const questionPath = path.join(childAbsolute, "question.txt");
        const solutionPath = path.join(childAbsolute, "solution.md");
        const [hasQuestion, hasSolution] = await Promise.all([
          exists(questionPath),
          exists(solutionPath)
        ]);
        const caseCollisionGroup = caseCollisionLookup.get(child.name) || [];

        context.summary.scannedNodes += 1;
        if (hasSolution) {
          context.summary.solutionNodes += 1;
        } else if (hasQuestion) {
          context.summary.questionNodes += 1;
        }

        if (caseCollisionGroup.length > 1) {
          const siblings = caseCollisionGroup.filter((name) => name !== child.name);
          context.summary.caseCollisionNodes += 1;
          context.caseCollisionNodes.push({
            path: childRelative,
            nodeType: hasSolution ? "terminal" : hasQuestion ? "node" : "missing",
            reason: `Sibling folder names differ only by case: ${caseCollisionGroup.join(", ")}.`,
            siblings
          });
          this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
            type: "case-collision",
            siblings
          });
        }

        if (hasQuestion && hasSolution) {
          context.summary.mixedContentNodes += 1;
          context.mixedContentNodes.push({
            path: childRelative,
            nodeType: "mixed",
            reason: "Folder has both question.txt and solution.md."
          });
          this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
            type: "mixed-content"
          });
        }

        const nodeType = hasSolution ? "terminal" : hasQuestion ? "node" : "missing";
        const blockedReason = resolveBlockedReason({
          parentNodeType: context.parentNodeType,
          ancestorBlockedReason: context.ancestorBlockedReason,
          nodeType
        });

        if (blockedReason) {
          context.summary.unreachableNodes += 1;
          context.unreachableNodes.push({
            path: childRelative,
            nodeType,
            parentPath: normalizeKbRelativePath(relativeDir),
            reason: blockedReason
          });
          this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
            type: "unreachable",
            reason: blockedReason
          });
        }

        let questionText = "";
        if (hasQuestion) {
          questionText = await fs.readFile(questionPath, "utf8").catch(() => "");
          if (!String(questionText || "").trim()) {
            context.summary.emptyQuestionNodes += 1;
            context.emptyQuestionNodes.push({
              path: childRelative,
              nodeType: "node",
              reason: "Question file is empty or whitespace only."
            });
            this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
              type: "empty-question"
            });
          }
        }

        if (nodeType === "node") {
          if (hasQuestion && isDefaultQuestionText(questionText)) {
            context.summary.defaultQuestionTextNodes += 1;
            context.defaultQuestionNodes.push({
              path: childRelative,
              nodeType: "node",
              reason: "Question text is unchanged from the default value."
            });
            this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
              type: "default-question"
            });
          }

          const nestedEntries = await fs.readdir(childAbsolute, { withFileTypes: true }).catch(() => []);
          const answerCount = nestedEntries
            .filter((entry) => entry.isDirectory())
            .filter((entry) => !entry.name.startsWith("."))
            .length;
          if (answerCount === 0) {
            context.summary.questionNodesWithoutAnswers += 1;
            context.noAnswerNodes.push({
              path: childRelative,
              nodeType: "node",
              reason: "Question node has no answer folders configured."
            });
            this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
              type: "no-answers"
            });
          }
        }

        if (hasSolution) {
          const markdown = await fs.readFile(solutionPath, "utf8").catch(() => "");
          const solutionHtml = this.sanitizeService.renderMarkdown(markdown);
          const strippedSolutionText = stripHtmlTextContent(solutionHtml);
          if (!strippedSolutionText) {
            context.summary.emptySolutionNodes += 1;
            context.emptySolutionNodes.push({
              path: childRelative,
              nodeType: "terminal",
              reason: "Solution body is empty after Markdown is rendered."
            });
            this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
              type: "empty-solution"
            });
          }

          if (isDefaultSolution(markdown)) {
            context.summary.defaultSolutionContentNodes += 1;
            context.defaultSolutionNodes.push({
              path: childRelative,
              nodeType: "terminal",
              reason: "Solution content is unchanged from the default value."
            });
            this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
              type: "default-solution"
            });
          }

          const brokenRefs = await this.#findBrokenImageReferences(childAbsolute, solutionHtml);
          if (brokenRefs.length) {
            context.summary.brokenImageRefs += brokenRefs.length;
            context.affectedSolutionPaths.add(childRelative);
            context.summary.solutionsWithBrokenImages = context.affectedSolutionPaths.size;

            for (const broken of brokenRefs) {
              context.brokenImages.push({
                path: childRelative,
                nodeType: "terminal",
                source: broken.source,
                reason: broken.reason
              });
              this.#trackIntegrityPathIssue(context.issuesByPath, childRelative, {
                type: "broken-image",
                source: broken.source
              });
            }
          }
        }

        await this.#scanIntegrityDirectory(childAbsolute, childRelative, {
          ...context,
          parentNodeType: nodeType,
          ancestorBlockedReason: blockedReason || context.ancestorBlockedReason
        });
      }
    );
  }

  #trackIntegrityPathIssue(issuesByPath, kbPathInput, issue) {
    const kbPath = normalizeKbRelativePath(kbPathInput);
    if (!kbPath) {
      return;
    }

    const existing = issuesByPath[kbPath] || {
      brokenImageCount: 0,
      brokenImageSources: [],
      unreachableReasons: [],
      defaultQuestion: false,
      noAnswers: false,
      defaultSolution: false,
      mixedContent: false,
      emptyQuestion: false,
      emptySolution: false,
      caseCollisionSiblings: []
    };

    if (issue.type === "broken-image") {
      existing.brokenImageCount += 1;
      if (issue.source && existing.brokenImageSources.length < 5) {
        existing.brokenImageSources.push(issue.source);
      }
    } else if (issue.type === "unreachable" && issue.reason) {
      if (!existing.unreachableReasons.includes(issue.reason)) {
        existing.unreachableReasons.push(issue.reason);
      }
    } else if (issue.type === "default-question") {
      existing.defaultQuestion = true;
    } else if (issue.type === "no-answers") {
      existing.noAnswers = true;
    } else if (issue.type === "default-solution") {
      existing.defaultSolution = true;
    } else if (issue.type === "mixed-content") {
      existing.mixedContent = true;
    } else if (issue.type === "empty-question") {
      existing.emptyQuestion = true;
    } else if (issue.type === "empty-solution") {
      existing.emptySolution = true;
    } else if (issue.type === "case-collision") {
      const siblings = Array.isArray(issue.siblings) ? issue.siblings : [];
      for (const sibling of siblings) {
        const value = String(sibling || "").trim();
        if (!value || existing.caseCollisionSiblings.includes(value)) {
          continue;
        }
        existing.caseCollisionSiblings.push(value);
      }
    }

    issuesByPath[kbPath] = existing;
  }

  async #findBrokenImageReferences(nodeAbsolutePath, html) {
    const sources = extractImageSources(html);
    if (!sources.length) {
      return [];
    }

    const broken = [];
    for (const source of sources) {
      if (!isLocalImageSource(source)) {
        continue;
      }

      const resolved = resolveLocalImageSource(this.kbRoot, nodeAbsolutePath, source);
      if (!resolved.ok) {
        broken.push({ source, reason: resolved.reason });
        continue;
      }

      const existsFile = await exists(resolved.absolutePath);
      if (!existsFile) {
        broken.push({ source, reason: "Referenced image file does not exist." });
      }
    }

    return broken;
  }
  #mergeIntegrityHistoryRows(result, foundAt) {
    const found = this.#normalizeFoundAt(foundAt);
    const existingRows = this.#normalizeIntegrityHistoryRows(this.integrityHistoryRows);
    const existingByPath = new Map(existingRows.map((entry) => [entry.path, entry]));
    const currentRows = this.#buildIntegrityHistoryRows(result);
    const merged = [];

    for (const row of currentRows) {
      const previous = existingByPath.get(row.path);
      const previousSignature = previous ? this.#integrityHistoryRowSignature(previous) : "";
      const nextSignature = this.#integrityHistoryRowSignature(row);
      merged.push({
        ...row,
        foundAt: previous && previousSignature === nextSignature
          ? this.#normalizeFoundAt(previous.foundAt)
          : found
      });
    }

    return this.#normalizeIntegrityHistoryRows(merged);
  }

  #buildIntegrityHistoryRows(result) {
    const issueMap = result && result.issuesByPath && typeof result.issuesByPath === "object"
      ? result.issuesByPath
      : {};
    const paths = Object.keys(issueMap).sort((a, b) => String(a || "").localeCompare(String(b || ""), undefined, { sensitivity: "base" }));
    const rows = [];

    for (const rawPath of paths) {
      const row = this.#buildIntegrityHistoryRow(rawPath, issueMap[rawPath]);
      if (row) {
        rows.push(row);
      }
    }

    return rows;
  }

  #buildIntegrityHistoryRow(pathInput, issueInput) {
    const kbPath = normalizeKbRelativePath(pathInput);
    if (!kbPath || !issueInput || typeof issueInput !== "object") {
      return null;
    }

    const issue = issueInput;
    const labels = [];
    const details = [];
    const missingImagePaths = [];

    const brokenImageCount = Number(issue.brokenImageCount || 0);
    if (brokenImageCount > 0) {
      labels.push("Broken image");
      const sources = Array.isArray(issue.brokenImageSources) ? issue.brokenImageSources : [];
      for (const source of sources) {
        const value = String(source || "").trim();
        if (value && !missingImagePaths.includes(value)) {
          missingImagePaths.push(value);
        }
      }
      details.push(`Broken image references: ${brokenImageCount}.`);
    }

    const unreachableReasons = Array.isArray(issue.unreachableReasons)
      ? issue.unreachableReasons.map((entry) => String(entry || "").trim()).filter(Boolean)
      : [];
    if (unreachableReasons.length) {
      labels.push("Unreachable node");
      details.push(`Unreachable reason${unreachableReasons.length === 1 ? "" : "s"}: ${unreachableReasons.join("; ")}`);
    }

    if (issue.defaultQuestion) {
      labels.push("Default question");
      details.push("Question text is unchanged from the default value.");
    }

    if (issue.noAnswers) {
      labels.push("No answers");
      details.push("Question node has no answer folders configured.");
    }

    if (issue.defaultSolution || issue.emptySolution) {
      labels.push("Solution is empty");
      details.push("Solution content is empty or unchanged from the default value.");
    }

    if (issue.mixedContent) {
      labels.push("Mixed node content");
      details.push("Folder has both question.txt and solution.md.");
    }

    if (issue.emptyQuestion) {
      labels.push("Empty question");
      details.push("Question file is empty or whitespace only.");
    }

    const caseCollisionSiblings = Array.isArray(issue.caseCollisionSiblings)
      ? issue.caseCollisionSiblings.map((entry) => String(entry || "").trim()).filter(Boolean)
      : [];
    if (caseCollisionSiblings.length) {
      labels.push("Case collision");
      details.push(`Sibling folder names differ only by case: ${caseCollisionSiblings.join(", ")}.`);
    }

    if (!labels.length) {
      return null;
    }

    const issueTitle = labels.length === 1
      ? labels[0]
      : labels.join(", ");

    return {
      path: kbPath,
      issue: issueTitle,
      detail: details.join(" | "),
      missingImagePath: missingImagePaths.join(" | ")
    };
  }

  #integrityHistoryRowSignature(entryInput) {
    const entry = entryInput && typeof entryInput === "object" ? entryInput : {};
    return JSON.stringify({
      issue: String(entry.issue || ""),
      detail: String(entry.detail || ""),
      missingImagePath: String(entry.missingImagePath || "")
    });
  }

  #normalizeFoundAt(valueInput) {
    const value = String(valueInput || "").trim();
    if (!value) {
      return new Date().toISOString();
    }
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      return new Date().toISOString();
    }
    return new Date(parsed).toISOString();
  }

  #normalizeIntegrityHistoryRows(rowsInput) {
    const rows = Array.isArray(rowsInput) ? rowsInput : [];
    const byPath = new Map();

    for (const entry of rows) {
      const kbPath = normalizeKbRelativePath(entry && entry.path ? entry.path : "");
      if (!kbPath) {
        continue;
      }

      const normalized = {
        path: kbPath,
        issue: String(entry && entry.issue ? entry.issue : ""),
        detail: String(entry && entry.detail ? entry.detail : ""),
        missingImagePath: String(entry && entry.missingImagePath ? entry.missingImagePath : ""),
        foundAt: this.#normalizeFoundAt(entry && entry.foundAt ? entry.foundAt : "")
      };

      const existing = byPath.get(kbPath);
      if (!existing) {
        byPath.set(kbPath, normalized);
        continue;
      }

      const existingTs = Date.parse(existing.foundAt);
      const candidateTs = Date.parse(normalized.foundAt);
      if (!Number.isNaN(candidateTs) && (Number.isNaN(existingTs) || candidateTs >= existingTs)) {
        byPath.set(kbPath, normalized);
      }
    }

    return Array.from(byPath.values())
      .sort((a, b) => String(a.path || "").localeCompare(String(b.path || ""), undefined, { sensitivity: "base" }))
      .slice(0, INTEGRITY_HISTORY_MAX_ROWS);
  }

  async #ensureIntegrityHistoryLoaded() {
    if (this.integrityHistoryLoaded) {
      return;
    }

    await fs.mkdir(path.dirname(this.integrityHistoryPath), { recursive: true });
    const raw = await fs.readFile(this.integrityHistoryPath, "utf8").catch((error) => {
      if (error && error.code === "ENOENT") {
        return "";
      }
      throw error;
    });

    if (!raw.trim()) {
      this.integrityHistoryRows = [];
      this.integrityHistoryLoaded = true;
      return;
    }

    try {
      const parsed = JSON.parse(raw);
      const rows = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.rows) ? parsed.rows : [];
      this.integrityHistoryRows = this.#normalizeIntegrityHistoryRows(rows);
    } catch (error) {
      this.logger.warn("Integrity history file is invalid JSON; history reset in memory", {
        event: "kb_integrity_history_parse_failed",
        file: this.integrityHistoryPath,
        error: error.message
      });
      this.integrityHistoryRows = [];
    }

    this.integrityHistoryLoaded = true;
  }

  async #saveIntegrityHistory(rows = this.integrityHistoryRows) {
    await fs.mkdir(path.dirname(this.integrityHistoryPath), { recursive: true });
    await writeJsonAtomic(this.integrityHistoryPath, {
      version: 1,
      rows: this.#normalizeIntegrityHistoryRows(rows)
    });
  }

  #getTreeChildrenForPath(pathInput) {
    if (!this.treeCache || !Array.isArray(this.treeCache.children)) {
      return null;
    }

    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return this.treeCache.children;
    }

    const node = this.#findTreeNodeByPath(normalizedPath);
    if (!node) {
      return null;
    }

    if (!Array.isArray(node.children)) {
      node.children = [];
    }

    return node.children;
  }

  #findTreeNodeByPath(pathInput) {
    if (!this.treeCache || !Array.isArray(this.treeCache.children)) {
      return null;
    }

    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return null;
    }

    let currentChildren = this.treeCache.children;
    let currentNode = null;
    for (const segment of normalizedPath.split("/")) {
      currentNode = Array.isArray(currentChildren)
        ? currentChildren.find((entry) => entry && entry.label === segment)
        : null;
      if (!currentNode) {
        return null;
      }
      currentChildren = currentNode.children;
    }

    return currentNode;
  }

  #findTreeNodeWithParent(pathInput) {
    if (!this.treeCache || !Array.isArray(this.treeCache.children)) {
      return null;
    }

    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return null;
    }

    const segments = normalizedPath.split("/");
    let parentChildren = this.treeCache.children;
    let currentNode = null;

    for (const segment of segments) {
      const index = Array.isArray(parentChildren)
        ? parentChildren.findIndex((entry) => entry && entry.label === segment)
        : -1;
      if (index < 0) {
        return null;
      }

      currentNode = parentChildren[index];
      if (segment === segments[segments.length - 1]) {
        return { node: currentNode, parentChildren, index };
      }

      if (!Array.isArray(currentNode.children)) {
        return null;
      }
      parentChildren = currentNode.children;
    }

    return null;
  }

  #rewriteTreeNodePath(node, oldPrefix, newPrefix) {
    if (!node || !oldPrefix || !newPrefix) {
      return;
    }

    if (node.path === oldPrefix) {
      node.path = newPrefix;
    } else if (String(node.path || "").startsWith(`${oldPrefix}/`)) {
      node.path = `${newPrefix}${String(node.path).slice(oldPrefix.length)}`;
    }

    if (!Array.isArray(node.children)) {
      return;
    }

    for (const child of node.children) {
      this.#rewriteTreeNodePath(child, oldPrefix, newPrefix);
    }
  }

  #sortTreeChildren(childrenInput) {
    if (!Array.isArray(childrenInput)) {
      return;
    }

    childrenInput.sort((a, b) => String(a && a.label ? a.label : "").localeCompare(String(b && b.label ? b.label : ""), undefined, { sensitivity: "base" }));
  }

  async #resolveVersionTarget(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    const resolved = resolveKbPath(this.kbRoot, normalizedPath);
    const folderStats = await fs.stat(resolved.absolute).catch(() => null);
    if (!folderStats || !folderStats.isDirectory()) {
      return { ok: false, message: "Path not found." };
    }

    const solutionPath = path.join(resolved.absolute, "solution.md");
    if (await exists(solutionPath)) {
      return {
        ok: true,
        path: resolved.relative,
        nodeType: "solution",
        filePath: solutionPath
      };
    }

    const questionPath = path.join(resolved.absolute, "question.txt");
    if (await exists(questionPath)) {
      return {
        ok: true,
        path: resolved.relative,
        nodeType: "question",
        filePath: questionPath
      };
    }

    return { ok: false, message: "Question or solution content not found." };
  }

  async #recordVersionSnapshot({ kbPath, nodeType, content, actor, reason }) {
    if (!this.versionService) {
      return;
    }

    const scope = await this.contentAccessService.folderScope(kbPath);
    const result = await this.versionService.recordSnapshot({
      kbPathInput: kbPath,
      nodeTypeInput: nodeType,
      contentInput: content,
      actorInput: actor,
      reasonInput: reason,
      flagIds: scope?.flags.map(({ id }) => id)
    });

    if (!result.ok) throw new Error("Unable to preserve the previous revision.");
  }

  async #buildTree(absoluteDir, relativeDir, definitions, authContext) {
    const entries = await fs.readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
    const childDirs = entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !entry.name.startsWith("."))
      .filter((entry) => !(absoluteDir === this.kbRoot && entry.name === "_trash"))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    const output = await mapWithConcurrency(
      childDirs,
      ADMIN_TREE_BUILD_CONCURRENCY,
      async (child) => {
        const childAbsolute = path.join(absoluteDir, child.name);
        const childRelative = normalizeKbRelativePath(`${relativeDir}/${child.name}`);
        if (authContext && !await this.contentAccessService.folderAccess(childRelative, authContext)) return null;
        const hasSolution = await exists(path.join(childAbsolute, "solution.md"));

        const node = {
          label: child.name,
          path: childRelative,
          type: hasSolution ? "terminal" : "node"
        };

        if (hasSolution) {
          const [appliedFlags, solutionRaw] = await Promise.all([
            this.flagService.listAppliedFlags(childAbsolute, definitions),
            fs.readFile(path.join(childAbsolute, "solution.md"), "utf8").catch(() => "")
          ]);
          node.flags = appliedFlags.map(toAdminFlag);
          node.isDefaultContent = isDefaultSolution(solutionRaw);
        } else {
          const questionRaw = await fs.readFile(path.join(childAbsolute, "question.txt"), "utf8").catch(() => "");
          node.isDefaultContent = isDefaultQuestionText(questionRaw);
          node.questionText = normalizeQuestionTreeText(questionRaw);
        }

        node.children = await this.#buildTree(childAbsolute, childRelative, definitions, authContext);
        return node;
      }
    );

    return output.filter(Boolean);
  }
}

function toAdminFlag(flag) {
  return {
    id: flag.id,
    name: flag.name,
    message: flag.message,
    colorClass: flag.colorClass,
    backgroundColor: flag.backgroundColor || "",
    iconClass: flag.iconClass || "",
  };
}

const DEFAULT_QUESTION_TEXT = "New question";

function normalizeQuestion(value) {
  const trimmed = String(value || "").trim();
  return `${trimmed || DEFAULT_QUESTION_TEXT}\n`;
}

function isDefaultQuestionText(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === DEFAULT_QUESTION_TEXT.toLowerCase();
}

function isDefaultSolution(value) {
  return !String(value ?? "").trim();
}

function normalizeQuestionTreeText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveBlockedReason({ parentNodeType, ancestorBlockedReason, nodeType }) {
  if (ancestorBlockedReason) {
    return ancestorBlockedReason;
  }

  if (parentNodeType === "terminal") {
    return "Descendant of a solution node.";
  }

  if (parentNodeType === "missing") {
    return "Ancestor node is missing question.txt or solution.md.";
  }

  if (nodeType === "missing") {
    return "Folder is missing question.txt or solution.md.";
  }

  return "";
}

function buildCaseCollisionLookup(dirEntriesInput) {
  const dirEntries = Array.isArray(dirEntriesInput) ? dirEntriesInput : [];
  if (!dirEntries.length) {
    return new Map();
  }

  const byLower = new Map();
  dirEntries.forEach((entry) => {
    const name = String(entry && entry.name ? entry.name : "").trim();
    if (!name) {
      return;
    }
    const key = name.toLowerCase();
    const list = byLower.get(key) || [];
    list.push(name);
    byLower.set(key, list);
  });

  const collisions = new Map();
  byLower.forEach((names) => {
    if (!Array.isArray(names) || names.length < 2) {
      return;
    }

    const uniqueNames = Array.from(new Set(names));
    if (uniqueNames.length < 2) {
      return;
    }

    uniqueNames.forEach((name) => {
      collisions.set(name, uniqueNames);
    });
  });

  return collisions;
}

function stripHtmlTextContent(htmlInput) {
  return String(htmlInput || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractImageSources(htmlInput) {
  const html = String(htmlInput || "");
  const output = [];
  const seen = new Set();
  IMG_SRC_PATTERN.lastIndex = 0;

  let match;
  while ((match = IMG_SRC_PATTERN.exec(html)) !== null) {
    const source = String(match[1] || match[2] || match[3] || "").trim();
    if (!source || seen.has(source)) {
      continue;
    }
    seen.add(source);
    output.push(source);
  }

  return output;
}

function isLocalImageSource(sourceInput) {
  const source = String(sourceInput || "").trim().toLowerCase();
  if (!source) {
    return false;
  }

  if (source.startsWith("http://") || source.startsWith("https://") || source.startsWith("//") || source.startsWith("data:") || source.startsWith("blob:")) {
    return false;
  }

  return true;
}

function resolveLocalImageSource(kbRootAbsolute, nodeAbsolutePath, sourceInput) {
  const source = String(sourceInput || "").trim();
  if (!source) {
    return { ok: false, reason: "Image src is empty." };
  }

  const withoutHash = source.split("#")[0] || "";
  const withoutQuery = withoutHash.split("?")[0] || "";
  const cleanedSource = withoutQuery.trim();
  if (!cleanedSource) {
    return { ok: false, reason: "Image src is empty." };
  }

  if (cleanedSource.startsWith("/api/asset/")) {
    const wildcard = cleanedSource.slice("/api/asset/".length);
    const decoded = wildcard
      .split("/")
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join("/");

    if (stableAttachmentName.test(decoded)) {
      const absolutePath = path.join(nodeAbsolutePath, decoded);
      const store = currentState();
      if (store.attachmentOwner(decoded) !== store.key(nodeAbsolutePath)) {
        return { ok: false, reason: "Referenced image is not owned by this article." };
      }
      return { ok: true, absolutePath, relativePath: path.relative(kbRootAbsolute, absolutePath).replaceAll(path.sep, "/") };
    }

    const relative = normalizeKbRelativePath(decoded);
    if (!relative) {
      return { ok: false, reason: "Invalid /api/asset reference." };
    }

    try {
      const resolved = resolveKbPath(kbRootAbsolute, relative);
      return { ok: true, absolutePath: resolved.absolute, relativePath: resolved.relative };
    } catch {
      return { ok: false, reason: "Image path escapes Knowledgebase root." };
    }
  }

  if (cleanedSource.startsWith("/")) {
    return { ok: false, reason: "Root-relative path is outside /api/asset scope." };
  }

  const candidateAbsolute = path.resolve(nodeAbsolutePath, cleanedSource);
  const rootResolved = path.resolve(kbRootAbsolute);
  const rootPrefix = `${rootResolved}${path.sep}`;
  if (candidateAbsolute !== rootResolved && !candidateAbsolute.startsWith(rootPrefix)) {
    return { ok: false, reason: "Relative image path escapes Knowledgebase root." };
  }

  return {
    ok: true,
    absolutePath: candidateAbsolute,
    relativePath: normalizeKbRelativePath(path.relative(rootResolved, candidateAbsolute))
  };
}
function normalizeActor(value) {
  const actor = String(value || "").trim();
  return actor || "system";
}

async function writeJsonAtomic(filePath, value) {
  await fs.writeFile(filePath, JSON.stringify(value, null, 2) + "\n");
}

async function exists(filePath) {
  return await missingAsNull(fs.stat(filePath)) !== null;
}

async function mapWithConcurrency(itemsInput, concurrencyInput, mapper) {
  const items = Array.isArray(itemsInput) ? itemsInput : [];
  if (!items.length) {
    return [];
  }

  const worker = typeof mapper === "function" ? mapper : async (value) => value;
  const concurrency = Math.max(1, Math.min(Number(concurrencyInput) || 1, items.length));
  const results = new Array(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }

      results[index] = await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

async function listChildFolders(absoluteDir) {
  const entries = await fs.readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
}

async function setMarker(markerPath, enabled) {
  if (enabled) {
    await fs.writeFile(markerPath, "\n", "utf8");
    return;
  }
  await fs.unlink(markerPath).catch(() => {});
}

module.exports = {
  KBAdminService
};
