const { createHash } = require("node:crypto");
const { stateRecords: fs } = require("../persistence/state-records");
const path = require("node:path");
const { writeRecord, removeRecord, stageMutation } = require("../persistence/sqlite-operations");
const { currentState } = require("../persistence/state-store");
const { canAccessFlag } = require("./permissions");

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function loadRecord(filename) {
  const stat = await fs.lstat(filename);
  if (!stat.isFile()) throw new Error("Invalid retained record.");
  const raw = await fs.readFile(filename, "utf8");
  return { filename, raw, value: JSON.parse(raw) };
}

async function readRetainedStores(paths, { prefix } = {}) {
  const state = currentState();
  const drafts = [];
  const entries = await fs.readdir(paths.draftsDirAbsolute, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue;
    if (!entry.isFile()) throw new Error("Invalid draft record.");
    drafts.push(await loadRecord(path.join(paths.draftsDirAbsolute, entry.name)));
  }
  const items = [];
  const query = "SELECT id, path, flag_ids FROM versions";
  const versions = prefix
    ? state.statement(query + " WHERE path = ? OR (path >= ? AND path < ?)").all(prefix, prefix + "/", prefix + "0")
    : state.statement(query).all();
  for (const row of versions) {
    const record = { id: row.id, flagIds: JSON.parse(row.flag_ids) };
    const store = { filename: "version:" + row.id, versionId: row.id, raw: row.flag_ids, value: record };
    items.push({ itemPath: row.path, record, fields: ["flagIds"], store, private: false });
  }
  const submissionQuery = "SELECT id, details FROM submissions";
  const submissions = prefix
    ? state.statement(submissionQuery + " WHERE path = ? OR (path >= ? AND path < ?)").all(prefix, prefix + "/", prefix + "0")
    : state.statement(submissionQuery).all();
  for (const { id, details } of submissions) {
    const record = JSON.parse(details);
    const store = { filename: "submission:" + id, submissionId: id, raw: details, value: record };
    items.push({ itemPath: record.path, record, fields: ["flagIds", "pendingFlags"], store, private: false });
  }
  for (const store of drafts) {
    const record = store.value;
    if (Buffer.from(String(record.path), "utf8").toString("base64url") + ".json" !== path.basename(store.filename)) {
      throw new Error("Invalid draft identity.");
    }
    if (prefix && record.path !== prefix && !record.path.startsWith(prefix + "/")) continue;
    items.push({ itemPath: record.path, record, fields: ["flagIds"], store, private: true });
  }
  return items;
}

const retainedFlags = ({ record, fields }) => {
  if (!fields.every((field) => Array.isArray(record[field]))) return null;
  return [...new Set(fields.flatMap((field) => record[field]))];
};

function createAffectedContentPolicy({ config, flagService, contentAccessService }) {
  async function inspect({ principal, flagId }) {
    try {
      const definitions = await flagService.listDefinitions();
      const known = new Set(definitions.map(({ id }) => id));
      const targets = [];
      const markers = [];
      const changes = new Set();
      const observedStores = new Set();

      async function visit(directory, relative, state, inherited) {
        if (!(await fs.lstat(directory)).isDirectory()) throw new Error("Invalid content folder.");
        const direct = await flagService.listAppliedFlags(directory, definitions);
        const ids = new Set([...inherited, ...direct.map(({ id }) => id)]);
        const entries = await fs.readdir(directory, { withFileTypes: true });
        if (ids.has(flagId) && entries.some((entry) =>
          entry.isFile() && ["question.txt", "solution.md"].includes(entry.name))) {
          targets.push({
            key: relative, state, private: false,
            flagIds: [...ids].sort(),
            authorized: [...ids].every((id) => canAccessFlag(principal, id))
          });
        }
        if (direct.some(({ id }) => id === flagId)) {
          if (![...ids].every((id) => canAccessFlag(principal, id))) throw new Error("Unresolved marker scope.");
          markers.push({ filename: path.join(directory, "." + flagId), flagIds: [...ids].sort() });
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) throw new Error("Unresolved linked content.");
          if (!entry.isDirectory()) continue;
          if (!relative && entry.name === "_trash" && state === "live") continue;
          await visit(path.join(directory, entry.name), relative + "/" + entry.name, state, ids);
        }
      }

      await visit(config.paths.kbRootAbsolute, "", "live", []);
      await visit(config.paths.kbTrashRootAbsolute, "/_trash", "retained", []);

      for (const item of await readRetainedStores(config.paths)) {
        const ids = retainedFlags(item);
        if (!item.itemPath || (!item.private && !item.record.id) || (item.private && !item.record.owner) ||
            !ids || !ids.every((id) => known.has(id))) throw new Error("Unresolved retained scope.");
        const liveScope = await contentAccessService.folderScope(item.itemPath, { trash: item.itemPath.startsWith("_trash/") });
        if (!ids.includes(flagId) && !liveScope?.flags.some(({ id }) => id === flagId)) continue;
        const authorized = ids.every((id) => canAccessFlag(principal, id)) &&
          Boolean(liveScope?.flags.every(({ id }) => canAccessFlag(principal, id)));
        targets.push({
          key: item.itemPath + ":" + (item.record.id || "draft"), state: "retained", private: item.private, authorized,
          flagIds: [...ids].sort(), currentFlagIds: liveScope?.flags.map(({ id }) => id).sort()
        });
        observedStores.add(item.store);
        if (ids.includes(flagId)) {
          for (const field of item.fields) {
            item.record[field] = item.record[field].filter((id) => id !== flagId);
          }
          changes.add(item.store);
        }
      }

      const records = [...changes].sort((a, b) => a.filename.localeCompare(b.filename));
      targets.sort((a, b) => a.state.localeCompare(b.state) || a.key.localeCompare(b.key));
      markers.sort((a, b) => a.filename.localeCompare(b.filename));
      const evidence = [...observedStores]
        .sort((a, b) => a.filename.localeCompare(b.filename))
        .map(({ filename, raw }) => [filename, sha256(raw ?? "")]);
      const version = sha256(JSON.stringify([targets, markers, evidence]));
      return { complete: true, version, targets, markers, records };
    } catch {
      return { complete: false };
    }
  }

  async function stageRemoval(impact) {
    const state = currentState();
    for (const record of impact.records) {
      let raw;
      if (record.versionId) raw = state.statement("SELECT flag_ids FROM versions WHERE id = ?").get(record.versionId)?.flag_ids;
      else if (record.submissionId) raw = state.statement("SELECT details FROM submissions WHERE id = ?").get(record.submissionId)?.details;
      else raw = (await loadRecord(record.filename)).raw;
      if (raw !== record.raw) return false;
    }
    for (const { filename } of impact.markers) {
      if (!await removeRecord(filename)) return false;
    }
    for (const record of impact.records) {
      if (record.versionId) {
        stageMutation(() => state.statement("UPDATE versions SET flag_ids = ? WHERE id = ?")
          .run(JSON.stringify(record.value.flagIds), record.versionId));
      } else if (record.submissionId) {
        stageMutation(() => state.statement("UPDATE submissions SET details = ?, revision = ? WHERE id = ?")
          .run(JSON.stringify(record.value), createHash("sha256").update(JSON.stringify(record.value)).digest("hex"), record.submissionId));
      } else {
        await writeRecord(record.filename, JSON.stringify(record.value, null, 2) + "\n", "utf8");
      }
    }
    return true;
  }

  return { inspect, stageRemoval };
}

module.exports = { createAffectedContentPolicy, readRetainedStores, retainedFlags };
