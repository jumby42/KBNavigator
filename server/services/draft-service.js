const { stateRecords: fs } = require("../persistence/state-records");
const { randomUUID } = require("node:crypto");
const path = require("path");
const { normalizeKbRelativePath } = require("../utils/path-utils");
const { missingAsNull } = require("../utils/fs-utils");
const { writeRecord, removeRecord, moveTree, afterCommit } = require("../persistence/sqlite-operations");
const { rebaseAssets } = require("../utils/asset-paths");
const { normalizeUsername } = require("./user-service");

class DraftService {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.draftsDir = config.paths.draftsDirAbsolute;
  }

  async getDraft(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return null;
    }

    const draftFile = this.#draftFilePath(normalizedPath);
    const record = await readDraftRecord(draftFile, normalizedPath);
    if (!record) {
      return null;
    }

    return {
      ...record,
      path: record.path,
      owner: record.owner,
      content: record.content,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    };
  }

  async saveDraft({ pathInput, owner, content, flagIds }) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    const ownerName = String(owner || "").trim();
    if (!normalizedPath || !ownerName) {
      return { ok: false, message: "Draft path and owner are required." };
    }

    const existing = await this.getDraft(normalizedPath);
    const now = new Date().toISOString();
    const record = {
      ...existing,
      originalOwner: existing?.originalOwner || existing?.owner || ownerName,
      path: normalizedPath,
      owner: ownerName,
      content: String(content || ""),
      ...(Array.isArray(flagIds) ? { flagIds: [...new Set([...(existing?.flagIds || []), ...flagIds])].sort() } : {}),
      revisionId: randomUUID(),
      createdAt: existing && existing.createdAt ? existing.createdAt : now,
      updatedAt: now
    };

    const draftFile = this.#draftFilePath(normalizedPath);
    await writeRecord(draftFile, `${JSON.stringify(record, null, 2)}\n`, "utf8");

    this.logger.info("Draft saved", {
      event: "draft_save",
      path: normalizedPath,
      owner: ownerName
    });

    return { ok: true, draft: record };
  }

  async deleteDraft(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Draft path is required." };
    }

    const draftFile = this.#draftFilePath(normalizedPath);
    const existed = await exists(draftFile);

    await removeRecord(draftFile);
    if (existed) {
      await afterCommit(() => this.logger.info("Draft deleted", {
        event: "draft_delete",
        path: normalizedPath
      }));
    }

    return { ok: true, deleted: existed };
  }

  async listDrafts(canRead = () => true) {
    const result=[];
    for(const file of await this.#listDraftFiles()) {
      const record=await readDraftRecord(path.join(this.draftsDir,file));
      if (record && await canRead(record)) {
        result.push({ path: record.path, owner: record.owner, originalOwner: record.originalOwner, updatedAt: record.updatedAt });
      }
    }
    return result;
  }
  async reassignDraft(pathInput, ownerId, actorId) {
    const record = await this.getDraft(pathInput);
    if (!record) return { ok: false, message: "Draft not found." };
    const next = { ...record, originalOwner: record.originalOwner || record.owner,
      owner: ownerId, revisionId: randomUUID(), reassignedBy: actorId, reassignedAt: new Date().toISOString() };
    await writeRecord(this.#draftFilePath(record.path), `${JSON.stringify(next, null, 2)}\n`);
    return { ok: true, draft: next };
  }

  async deleteDraftsByOwner(username) {
    const normalizedTarget = normalizeUsername(username);
    if (!normalizedTarget) {
      return 0;
    }

    let removed = 0;
    const files = await this.#listDraftFiles();
    for (const file of files) {
      const filePath = path.join(this.draftsDir, file);
      const record = await readDraftRecord(filePath);
      if (!record || normalizeUsername(record.owner) !== normalizedTarget) {
        continue;
      }

      await removeRecord(filePath);
      removed += 1;
    }

    this.logger.info("Drafts deleted for user", {
      event: "draft_delete_user",
      username,
      deletedDrafts: removed
    });

    return removed;
  }

  async moveDraftsByPathPrefix(oldPathInput, newPathInput, { exact = false } = {}) {
    const oldPrefix = normalizeKbRelativePath(oldPathInput);
    const newPrefix = normalizeKbRelativePath(newPathInput);
    if (!oldPrefix || !newPrefix) {
      return { ok: false, moved: 0, message: "Old and new draft paths are required." };
    }

    if (oldPrefix === newPrefix) {
      return { ok: true, moved: 0 };
    }

    try {
      let moved = 0;
      const now = new Date().toISOString();
      const files = await this.#listDraftFiles();

      for (const file of files) {
        const sourceFile = path.join(this.draftsDir, file);
        const record = await readDraftRecord(sourceFile);
        if (!record || (exact ? record.path !== oldPrefix : !matchesPathPrefix(record.path, oldPrefix))) {
          continue;
        }

        const suffix = record.path === oldPrefix ? "" : record.path.slice(oldPrefix.length + 1);
        const nextPath = normalizeKbRelativePath(suffix ? `${newPrefix}/${suffix}` : newPrefix);
        if (!nextPath) {
          continue;
        }

        const nextRecord = {
          ...record,
          path: nextPath,
          owner: record.owner,
          content: rebaseAssets(record.content, oldPrefix, newPrefix),
          createdAt: record.createdAt || now,
          updatedAt: now
        };

        const targetFile = this.#draftFilePath(nextPath);
        if (targetFile !== sourceFile && await exists(targetFile)) {
          throw new Error("Draft destination already exists.");
        }
        if (targetFile !== sourceFile) await moveTree(sourceFile, targetFile);
        await writeRecord(targetFile, `${JSON.stringify(nextRecord, null, 2)}\n`, "utf8");

        moved += 1;
      }

      await afterCommit(() => this.logger.info("Drafts moved for KB rename", {
        event: "draft_move_path",
        fromPath: oldPrefix,
        toPath: newPrefix,
        movedDrafts: moved
      }));

      return { ok: true, moved };
    } catch (error) {
      this.logger.error("Draft migration failed", {
        event: "draft_move_path_error",
        fromPath: oldPrefix,
        toPath: newPrefix,
        error: error.message
      });
      return { ok: false, moved: 0, message: "Draft migration failed." };
    }
  }

  async #listDraftFiles() {
    const files = await missingAsNull(fs.readdir(this.draftsDir)) ?? [];
    return files.filter((file) => file.endsWith(".json"));
  }

  #draftFilePath(normalizedKbPath) {
    const encoded = encodePath(normalizedKbPath);
    return path.join(this.draftsDir, `${encoded}.json`);
  }
}

async function readDraftRecord(filePath, fallbackPath = "") {
  const raw = await missingAsNull(fs.readFile(filePath, "utf8"));
  if (raw === null) return null;
  const parsed = JSON.parse(raw);
  const pathFromRecord = normalizeKbRelativePath(parsed.path || fallbackPath || decodePathFromFile(filePath));
  if (!pathFromRecord || typeof parsed.content !== "string" || typeof parsed.owner !== "string") {
    throw new Error("Invalid draft record.");
  }
  return {
    path: pathFromRecord,
    originalOwner: parsed.originalOwner || parsed.owner,
    reassignedBy: parsed.reassignedBy || null,
    reassignedAt: parsed.reassignedAt || null,
    owner: parsed.owner.trim() || null,
    content: parsed.content,
    ...(Array.isArray(parsed.flagIds) ? { flagIds: [...parsed.flagIds] } : {}),
    revisionId: parsed.revisionId || null,
    createdAt: parsed.createdAt || null,
    updatedAt: parsed.updatedAt || null
  };
}

function decodePathFromFile(filePath) {
  const base = path.basename(filePath, ".json");
  try {
    return Buffer.from(base, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function matchesPathPrefix(candidatePath, prefix) {
  return candidatePath === prefix || candidatePath.startsWith(`${prefix}/`);
}

function encodePath(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

async function exists(filePath) {
  return await missingAsNull(fs.stat(filePath)) !== null;
}

module.exports = {
  DraftService
};
