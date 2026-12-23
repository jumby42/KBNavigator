const { constants } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { ensureDir } = require("../utils/fs-utils");

const PERSISTENCE_DIRECTORY = ".kbn-persistence";

function lockFile(handle) {
  // The child inherits this same open file description as fd 3. The kernel
  // keeps the lock until the server closes its fd or the process exits.
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/flock", ["-n", "-E", "73", "3"], {
      stdio: ["ignore", "ignore", "ignore", handle.fd]
    });
    child.once("error", () => reject(new Error("Installation ownership requires the Linux flock utility.")));
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else if (code === 73) reject(new Error("Another process owns this installation."));
      else reject(new Error("Cannot establish exclusive installation ownership on this storage."));
    });
  });
}

async function acquireInstallation(dataDir) {
  const root = path.join(dataDir, PERSISTENCE_DIRECTORY);
  await ensureDir(root, 0o700);
  const info = await fs.lstat(root);
  if (!info.isDirectory() || (process.platform === "linux" && info.mode & 0o077)) {
    throw new Error("Installation persistence directory must be a private directory (mode 700).");
  }
  const lockPath = path.join(root, "writer.lock");
  const linux = process.platform === "linux";
  let handle;
  try {
    handle = await fs.open(lockPath, linux
      ? constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW
      : "wx", 0o600);
    if (!(await handle.stat()).isFile()) throw new Error("Invalid installation writer lock.");
    if (linux) await lockFile(handle);
  } catch (error) {
    if (handle) await handle.close();
    if (error.code === "EEXIST") throw new Error("Installation ownership is held or requires offline verification.");
    throw error;
  }
  let closed = false;
  return {
    root,
    async close() {
      if (closed) return;
      closed = true;
      await handle.close();
      if (!linux) await fs.unlink(lockPath);
    }
  };
}

module.exports = { acquireInstallation, PERSISTENCE_DIRECTORY };
