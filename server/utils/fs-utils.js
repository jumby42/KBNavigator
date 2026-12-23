const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

class DurabilityError extends Error {
  constructor(cause) {
    super("Storage durability is uncertain. Stop writes and reconcile before continuing.", { cause });
    this.code = "PERSISTENCE_UNCERTAIN";
  }
}

async function missingAsNull(promise) {
  try {
    return await promise;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function syncDirectory(dir, io = fsp) {
  // Windows development remains available. Only Linux durability is qualified.
  if (process.platform === "win32") return;
  const handle = await io.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDir(dirPath, mode) {
  const dir = path.resolve(dirPath);
  const created = await fsp.mkdir(dir, { recursive: true, mode });
  if (!created || process.platform === "win32") return;
  let current = dir;
  const top = path.dirname(path.resolve(created));
  while (current !== top) {
    await syncDirectory(current);
    current = path.dirname(current);
  }
  await syncDirectory(top);
}

async function ensureJsonFile(filePath, defaultValue) {
  await ensureFile(filePath, JSON.stringify(defaultValue, null, 2) + "\n");
}

async function ensureFile(filePath, defaultContent = "") {
  if (await missingAsNull(fsp.stat(filePath)) === null) {
    await writeFileAtomic(filePath, defaultContent);
  }
}

async function writeFileAtomic(filePath, content, options = "utf8", io = fsp) {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, ".kbn-tmp-" + crypto.randomUUID());
  const settings = typeof options === "string" ? { encoding: options } : options;
  await ensureDir(dir);
  const existing = await missingAsNull(io.lstat(filePath));
  if (existing && !existing.isFile()) throw new Error("Replacement target must be a regular file.");
  const mode = settings.mode ?? (existing ? existing.mode & 0o777 : 0o600);
  let opened = false;
  let replaced = false;
  try {
    const file = await io.open(tempPath, "wx", mode);
    opened = true;
    try {
      if (process.platform !== "win32") await file.chmod(mode);
      await file.writeFile(content, { encoding: settings.encoding || "utf8" });
      await file.sync();
    } finally {
      await file.close();
    }
    await io.rename(tempPath, filePath);
    replaced = true;
    await syncDirectory(dir, io);
  } catch (error) {
    if (opened && !replaced) await io.unlink(tempPath).catch(() => {});
    if (replaced) throw new DurabilityError(error);
    throw error;
  }
}

async function removeFileDurably(filePath) {
  const removed = await missingAsNull(fsp.unlink(filePath));
  if (removed === null) return false;
  try {
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    throw new DurabilityError(error);
  }
  return true;
}

async function renameDurably(source, target) {
  await fsp.rename(source, target);
  try {
    const from = path.dirname(source);
    const to = path.dirname(target);
    await syncDirectory(to);
    if (from !== to) await syncDirectory(from);
  } catch (error) {
    throw new DurabilityError(error);
  }
}

async function assertReadWrite(dirPath) {
  await fsp.access(dirPath, fs.constants.R_OK | fs.constants.W_OK);
}

function nowIso() {
  return new Date().toISOString();
}

module.exports = {
  DurabilityError, missingAsNull, syncDirectory, ensureDir, ensureJsonFile, ensureFile,
  writeFileAtomic, removeFileDurably, renameDurably, assertReadWrite, nowIso
};
