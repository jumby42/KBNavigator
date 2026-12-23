const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");
const { writeFileAtomic, ensureJsonFile } = require("../server/utils/fs-utils");
const { acquireInstallation } = require("../server/persistence/ownership");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-persistence-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("partial disk-full write and denied replacement preserve committed bytes and mode", async (t) => {
  const root = await fixture(t);
  const target = path.join(root, "record");
  await writeFileAtomic(target, "committed", { mode: 0o640 });
  const diskFull = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const denied = Object.assign(new Error("replacement denied"), { code: "EPERM" });
  const partial = {
    ...fs,
    async open(file, ...args) {
      const handle = await fs.open(file, ...args);
      return {
        chmod: (mode) => handle.chmod(mode),
        close: () => handle.close(),
        async writeFile() {
          await handle.writeFile("par");
          throw diskFull;
        }
      };
    }
  };
  await assert.rejects(writeFileAtomic(target, "changed", "utf8", partial), { code: "ENOSPC" });
  await assert.rejects(writeFileAtomic(target, "changed", "utf8", {
    ...fs, async rename() { throw denied; }
  }), { code: "EPERM" });
  assert.equal(await fs.readFile(target, "utf8"), "committed");
  if (process.platform === "linux") assert.equal((await fs.stat(target)).mode & 0o777, 0o640);
  assert.deepEqual(await fs.readdir(root), ["record"]);
});

test("file and directory sync bracket replacement; failed directory sync is ambiguous", {
  skip: process.platform !== "linux"
}, async (t) => {
  const root = await fixture(t);
  const target = path.join(root, "record");
  const calls = [];
  const io = {
    ...fs,
    async open(file, ...args) {
      const handle = await fs.open(file, ...args);
      return {
        chmod: (mode) => handle.chmod(mode),
        close: () => handle.close(),
        writeFile: (...writeArgs) => handle.writeFile(...writeArgs),
        async sync() {
          calls.push(file === root ? "directory sync" : "file sync");
          if (file === root) throw new Error("directory sync failed");
          await handle.sync();
        }
      };
    },
    async rename(...args) {
      calls.push("rename");
      await fs.rename(...args);
    }
  };
  await assert.rejects(writeFileAtomic(target, "complete", "utf8", io), { code: "PERSISTENCE_UNCERTAIN" });
  assert.deepEqual(calls, ["file sync", "rename", "directory sync"]);
  assert.equal(await fs.readFile(target, "utf8"), "complete");
});

test("default initialization leaves existing invalid data untouched", async (t) => {
  const root = await fixture(t);
  const target = path.join(root, "record");
  await fs.writeFile(target, "{");
  await ensureJsonFile(target, {});
  assert.equal(await fs.readFile(target, "utf8"), "{");
});

test("writer ownership is exclusive across processes and Linux releases it on crash", {
  skip: process.platform !== "linux"
}, async (t) => {
  const root = await fixture(t);
  const modulePath = require.resolve("../server/persistence/ownership");
  const child = spawn(process.execPath, ["-e",
    "require(process.argv[1]).acquireInstallation(process.argv[2]).then(() => { console.log('owned'); setInterval(() => {}, 1000); });",
    modulePath, root], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  const ended = once(child, "exit");
  const [line] = await Promise.race([once(child.stdout, "data"), ended]);
  assert.equal(String(line).trim(), "owned");
  await assert.rejects(acquireInstallation(root), /Another process owns/);
  child.kill("SIGKILL");
  await ended;
  await (await acquireInstallation(root)).close();
});
