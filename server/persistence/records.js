const crypto = require("node:crypto");
const { createReadStream } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { missingAsNull } = require("../utils/fs-utils");

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function fileHash(filename) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest("hex");
}

async function fileState(filename) {
  const stat = await missingAsNull(fs.lstat(filename));
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Expected a regular persistent file.");
  return { hash: await fileHash(filename), mode: stat.mode & 0o777 };
}

async function readRevision(filename) {
  const stat = await missingAsNull(fs.lstat(filename, { bigint: true }));
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Expected a regular content file.");
  const bytes = await fs.readFile(filename);
  // Inode and change time distinguish two commits with identical bytes.
  const revisionId = digest([stat.ino, stat.ctimeNs, stat.mtimeNs, digest(bytes)].join(":"));
  return { bytes, revisionId };
}

async function directoryState(directory) {
  const stat = await missingAsNull(fs.lstat(directory, { bigint: true }));
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error("Expected a persistent directory.");
  const hash = crypto.createHash("sha256");
  let entries = 0;

  async function visit(current, relative, info) {
    if (++entries > 100000) throw new Error("Persistent tree exceeds the operation limit.");
    if (info.dev !== stat.dev) throw new Error("Tree operations require a single local filesystem.");
    hash.update(JSON.stringify([relative, String(info.ino), String(info.mode)]));
    if (info.isFile()) {
      hash.update(await fileHash(current));
      return;
    }
    if (!info.isDirectory()) throw new Error("Persistent trees must contain regular files and directories.");
    for (const name of (await fs.readdir(current)).sort()) {
      const child = path.join(current, name);
      await visit(child, path.join(relative, name), await fs.lstat(child, { bigint: true }));
    }
  }

  await visit(directory, "", stat);
  return hash.digest("hex");
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

module.exports = { digest, fileState, readRevision, directoryState, canonical };
