const { randomBytes } = require("node:crypto");
const { renderMarkdown } = require("./markdown-service");
const { normalizeKbRelativePath } = require("../utils/path-utils");
const { rebaseAssets } = require("../utils/asset-paths");
const { currentState } = require("../persistence/state-store");
const { stageMutation } = require("../persistence/sqlite-operations");

const HISTORY_PAGE_SIZE = 128;
const versionOwner = (id) => "version:" + id;
const pathEnd = (prefix) => prefix + "0";
const descendants = "path = ? OR (path >= ? AND path < ?)";

class VersionService {
  async initialize() {
    currentState().statement("SELECT id FROM versions LIMIT 1").get();
  }

  async listSnapshots(pathInput, typeInput, canRead = () => true) {
    const kbPath = normalizeKbRelativePath(pathInput);
    const kind = normalizeNodeType(typeInput);
    if (!kbPath || !kind) return [];
    const query = currentState().statement(
      "SELECT sequence, id, created_at, created_by, reason, flag_ids, content_length, preview " +
      "FROM versions WHERE path = ? AND kind = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?"
    );
    const versions = [];
    let cursor = Number.MAX_SAFE_INTEGER;
    let batch;
    do {
      batch = query.all(kbPath, kind, cursor, HISTORY_PAGE_SIZE);
      for (const row of batch) {
        if (!await canRead(view(row))) continue;
        versions.push({
          id: row.id,
          createdAt: row.created_at,
          createdBy: row.created_by,
          reason: row.reason,
          contentLength: row.content_length,
          contentPreview: row.preview
        });
      }
      if (batch.length) cursor = batch.at(-1).sequence;
    } while (batch.length === HISTORY_PAGE_SIZE);
    return versions;
  }

  async latestSnapshotId(kbPath, kind) {
    return currentState().statement("SELECT id FROM versions WHERE path = ? AND kind = ? ORDER BY sequence DESC LIMIT 1")
      .get(kbPath, kind)?.id ?? null;
  }

  async getSnapshot(pathInput, typeInput, idInput) {
    const kbPath = normalizeKbRelativePath(pathInput);
    const kind = normalizeNodeType(typeInput);
    const id = String(idInput || "").trim();
    if (!kbPath || !kind || !id) return null;
    const row = currentState().statement("SELECT * FROM versions WHERE id = ? AND path = ? AND kind = ?").get(id, kbPath, kind);
    return row ? view(row) : null;
  }

  async deleteSnapshot(pathInput, typeInput, idInput) {
    const store = currentState();
    const snapshot = await this.getSnapshot(pathInput, typeInput, idInput);
    if (!snapshot) return { ok: false, message: "Version not found." };
    stageMutation(() => {
      store.statement("DELETE FROM versions WHERE id = ?").run(snapshot.id);
      store.removeReferences(versionOwner(snapshot.id), true);
    });
    return { ok: true, deleted: 1 };
  }

  async recordSnapshot({ kbPathInput, nodeTypeInput, contentInput, actorInput, reasonInput, flagIds }) {
    const kbPath = normalizeKbRelativePath(kbPathInput);
    const kind = normalizeNodeType(nodeTypeInput);
    if (!kbPath || !kind) return { ok: false, message: "Invalid path or node type." };
    const store = currentState();
    const content = String(contentInput || "");
    const reason = String(reasonInput || "").trim().toLowerCase() || "snapshot";
    const actor = String(actorInput || "").trim() || "system";
    const id = Date.now().toString(36) + "-" + randomBytes(5).toString("hex");
    const created = new Date().toISOString();
    const flags = Array.isArray(flagIds) ? JSON.stringify(flagIds) : null;
    const preview = buildPreview(content, kind);
    stageMutation(() => {
      store.statement("INSERT INTO versions(id, path, kind, created_at, created_by, reason, flag_ids, content, content_length, preview) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, kbPath, kind, created, actor, reason, flags, content, content.length, preview);
      if (kind === "solution") store.replaceReferences(versionOwner(id), content);
    }, Buffer.byteLength(content));
    return { ok: true };
  }

  async moveSnapshotsByPathPrefix(oldPathInput, newPathInput) {
    const oldPath = normalizeKbRelativePath(oldPathInput);
    const newPath = normalizeKbRelativePath(newPathInput);
    if (!oldPath || !newPath || oldPath === newPath) return { ok: true, moved: 0 };
    const store = currentState();
    const rows = store.statement("SELECT id, path, kind, content FROM versions WHERE " + descendants)
      .all(oldPath, oldPath + "/", pathEnd(oldPath));
    stageMutation(() => {
      for (const row of rows) {
        const target = newPath + row.path.slice(oldPath.length);
        const content = row.kind === "solution" ? rebaseAssets(row.content, oldPath, newPath) : row.content;
        updateVersion(store, row, target, content);
      }
    });
    return { ok: true, moved: new Set(rows.map(({ path }) => path)).size };
  }

  async retainDeletedSolutions(root, entries) {
    const store = currentState();
    const locations = new Map(entries.map((entry) => [entry.originalPath, entry.trashPath]));
    const rows = store.statement("SELECT id, path, kind FROM versions WHERE " + descendants)
      .all(root, root + "/", pathEnd(root));
    stageMutation(() => {
      for (const row of rows) {
        const target = locations.get(row.path);
        if (!target) throw new Error("No Trash destination for retained history.");
        store.statement("UPDATE versions SET path = ? WHERE id = ?").run(target, row.id);
      }
    });
    return { ok: true, retained: new Set(rows.map(({ path }) => path)).size };
  }

  async restoreDeletedSolution(source, destination, rebase) {
    const store = currentState();
    const rows = store.statement("SELECT id, kind, content FROM versions WHERE path = ?").all(source);
    stageMutation(() => {
      for (const row of rows) {
        updateVersion(store, row, destination, row.kind === "solution" ? rebase(row.content) : row.content);
      }
    });
    return { ok: true };
  }

  async purgeDeletedSolution(trashPath) {
    const store = currentState();
    stageMutation(() => {
      for (const { id } of store.statement("SELECT id FROM versions WHERE path = ?").all(trashPath)) removeVersion(store, id);
    });
    return { ok: true };
  }
}

function updateVersion(store, row, target, content) {
  store.statement("UPDATE versions SET path = ?, content = ?, content_length = ? WHERE id = ?")
    .run(target, content, content.length, row.id);
  if (row.kind === "solution" && content !== row.content) store.replaceReferences(versionOwner(row.id), content);
}

function removeVersion(store, id) {
  store.statement("DELETE FROM versions WHERE id = ?").run(id);
  store.removeReferences(versionOwner(id), true);
}

function decodeFlags(raw) {
  return raw === null ? undefined : JSON.parse(raw);
}

function view(row) {
  return {
    id: row.id, createdAt: row.created_at, createdBy: row.created_by, reason: row.reason,
    content: row.content, flagIds: decodeFlags(row.flag_ids)
  };
}

function normalizeNodeType(value) {
  const candidate = String(value || "").trim().toLowerCase();
  return candidate === "question" || candidate === "solution" ? candidate : "";
}

function buildPreview(content, kind) {
  const plain = kind === "solution" ? renderMarkdown(content).replace(/<[^>]*>/g, " ") : content;
  return plain.replace(/\s+/g, " ").trim().slice(0, 140);
}

module.exports = { VersionService, decodeFlags };
