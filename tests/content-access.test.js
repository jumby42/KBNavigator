const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { FlagService } = require("../server/services/flag-service");
const { ContentAccessService, isLiveContentPath } = require("../server/services/content-access-service");
const { KBAdminService } = require("../server/services/kb-admin-service");
const { SessionService } = require("../server/services/session-service");
const { EventEmitter } = require("node:events");

const oldFlag = { id: "f_11111111-1111-4111-8111-111111111111", name: "Old", colorClass: "#666666" };
const newFlag = { id: "f_22222222-2222-4222-8222-222222222222", name: "New", colorClass: "#666666" };
const reader = (username) => ({ isAuthenticated: true, user: {
  id: username, flagIds: username === "alice" ? [oldFlag.id, newFlag.id] : [oldFlag.id]
} });

async function withFlags(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-access-"));
  try {
    const article = path.join(root, "Article");
    await fs.mkdir(article);
    const flagsFile = path.join(root, "flags.json");
    await fs.writeFile(flagsFile, JSON.stringify({ version: 2, flags: [oldFlag, newFlag] }));
    await fs.writeFile(path.join(article, "." + oldFlag.id), "");
    const service = new FlagService({ paths: { flagsFileAbsolute: flagsFile, kbRootAbsolute: root } }, { info() {} });
    await fn({ root, article, flagsFile, service });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("content policy waits for a concurrent assignment replacement", async () => {
  await withFlags(async ({ article, service }) => {
    const originalRename = fs.rename;
    let entered;
    const writing = new Promise((resolve) => { entered = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    fs.rename = async (...args) => {
      if (args[1] === path.join(article, "." + newFlag.id)) {
        entered();
        await gate;
      }
      return originalRename(...args);
    };
    try {
      const mutation = service.replaceAssignments(article, [newFlag.id]);
      await Promise.race([writing, mutation.then(() => assert.fail("assignment replacement did not reach the pause"))]);
      let completed = false;
      const access = service.getFolderAccess(article, reader("bob")).then((result) => { completed = true; return result; });
      await new Promise(setImmediate);
      assert.equal(completed, false);
      release();
      assert.equal((await mutation).ok, true);
      assert.equal((await access).access.restricted, true);
      assert.equal((await service.getFolderAccess(article, reader("alice"))).access.restricted, false);
    } finally {
      release();
      fs.rename = originalRename;
    }
  });
});

test("failed assignment removal retains the stricter union and allows a retry", async () => {
  await withFlags(async ({ article, service }) => {
    const originalUnlink = fs.unlink;
    fs.unlink = async (file) => {
      if (file === path.join(article, "." + oldFlag.id)) throw Object.assign(new Error("injected write failure"), { code: "EACCES" });
      return originalUnlink(file);
    };
    try {
      await assert.rejects(service.replaceAssignments(article, [newFlag.id]), /injected write failure/);
    } finally {
      fs.unlink = originalUnlink;
    }
    assert.equal((await service.getFolderAccess(article, reader("bob"))).access.restricted, true);
    assert.equal((await service.getFolderAccess(article, reader("alice"))).flags.length, 2);
    assert.equal((await service.replaceAssignments(article, [newFlag.id])).ok, true);
    assert.equal((await service.getFolderAccess(article, reader("alice"))).flags.length, 1);
  });
});

test("flag rename preserves immutable assignments and scope", async () => {
  await withFlags(async ({ article, service }) => {
    const updated = await service.saveDefinition(oldFlag.id, { ...oldFlag, name: "Renamed" });
    assert.equal(updated.flag.id, oldFlag.id);
    assert.equal((await service.getFolderAccess(article, null)).access.restricted, true);
    assert.equal((await service.getFolderAccess(article, reader("bob"))).flags[0].name, "Renamed");
    await fs.access(path.join(article, "." + oldFlag.id));
  });
});

test("unknown marker IDs fail closed", async () => {
  await withFlags(async ({ article, service }) => {
    await fs.writeFile(path.join(article, ".f_unknown"), "");
    await assert.rejects(service.getFolderAccess(article, reader("alice")), /Unresolved flag assignment/);
  });
});

test("live content paths reject internal and Windows alias spellings on every platform", () => {
  for (const value of ["", "../Article", "Article/../Other", "Article//file.png", "/Article", "_trash/Article", "_TRASH/Article", ".draft/Article", "Article./image.png", "Article /image.png", "Article/image.png:stream", "Article\u0000/image.png"]) {
    assert.equal(isLiveContentPath(value), false, value);
  }
  for (const value of ["Topic/Article/image.png", "Topic\\Article\\image.png", "Topic/Non-ASCII cafÃ©/image.PNG"]) {
    assert.equal(isLiveContentPath(value), true, value);
  }
});

for (const [operation, relocate] of [
  ["Rename", (admin, auth) => admin.renamePath("Destination/Source", "Article", auth)],
  ["Move", (admin, auth) => admin.moveQuestionNode("Origin/Article", "Destination", auth)]
]) {
  test(`${operation} reports collisions only for an authorized destination`, async () => {
    await withFlags(async ({ root, service }) => {
      const config = { paths: { kbRootAbsolute: root, dataDirAbsolute: root } };
      const policy = new ContentAccessService(config, service);
      const admin = new KBAdminService(config, { info() {} }, null, null, service, null, policy);
      for (const relative of ["Origin/Article", "Destination/Source", "Destination/Article", "Destination"]) {
        const folder = path.join(root, relative);
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "question.txt"), relative);
      }
      const destination = path.join(root, "Destination", "Article");
      await fs.writeFile(path.join(destination, "." + newFlag.id), "");

      assert.deepEqual(await relocate(admin, reader("bob")), {
        ok: false, statusCode: 404, message: "This item is unavailable."
      });
      assert.deepEqual(await relocate(admin, reader("alice")), {
        ok: false, message: `${operation} collision: destination already exists.`
      });
      assert.equal(await fs.readFile(path.join(destination, "question.txt"), "utf8"), "Destination/Article");
    });
  });
}

test("session destruction drains pending writes, rejects late saves and closes privileged streams", async () => {
  const records = new Map();
  let writing;
  const entered = new Promise((resolve) => { writing = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = {
    set(sid, data, cb) { writing(); void gate.then(() => { records.set(sid, data); cb(null); }); },
    touch(sid, data, cb) { records.set(sid, data); cb(null); },
    destroy(sid, cb) { records.delete(sid); cb(null); }
  };
  const service = new SessionService({ paths: {} }, { info() {} }, store);
  const response = new EventEmitter();
  response.getHeader = () => "text/event-stream";
  response.end = () => { response.ended = true; response.emit("finish"); };
  service.trackResponse({ sessionID: "old" }, response);
  const invoke = (method, sid, ...args) => new Promise((resolve, reject) => {
    store[method](sid, ...args, (error) => error ? reject(error) : resolve());
  });
  const pending = invoke("set", "old", { user: "prior" });
  await entered;
  const destroyed = invoke("destroy", "old");
  const lateSave = invoke("set", "old", { user: "stale" });
  const lateTouch = invoke("touch", "old", { user: "stale" });
  assert.equal(response.ended, true);
  release();
  await Promise.all([pending, destroyed, lateSave, lateTouch]);
  assert.equal(records.has("old"), false);
  await invoke("set", "new", { user: "new principal" });
  assert.equal(records.get("new").user, "new principal");
  assert.equal(service.activeResponses.size, 0);
  const priorRevocations = service.revokedSessionIds.size;
  for (let index = 0; index < 100; index += 1) await invoke("destroy", `anonymous-${index}`);
  assert.equal(service.revokedSessionIds.size, priorRevocations);
});

test("browser authentication changes discard the page and notify other tabs without storing content", async () => {
  const events = new Map();
  const writes = [];
  let cleared = 0;
  let reloaded = 0;
  globalThis.document = { body: { replaceChildren() { cleared += 1; } } };
  globalThis.window = {
    addEventListener(name, handler) { events.set(name, handler); },
    localStorage: { setItem(...args) { writes.push(args); } },
    location: { reload() { reloaded += 1; } }
  };
  const { apiRequest, authState, bindAuthEvents, reloadAfterAuthChange } = await import("../public/js/session.mjs");
  bindAuthEvents();
  reloadAfterAuthChange();
  assert.equal(cleared, 1);
  assert.equal(reloaded, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], "kbn.auth-change");
  events.get("storage")({ key: "unrelated" });
  assert.equal(reloaded, 1);
  events.get("storage")({ key: "kbn.auth-change" });
  events.get("pageshow")({ persisted: true });
  events.get("pageshow")({ persisted: false });
  assert.equal(cleared, 3);
  assert.equal(reloaded, 3);
  assert.equal(writes.length, 1); // No notification loops.
  window.localStorage.setItem = () => { throw new Error("storage disabled"); };
  reloadAfterAuthChange();
  assert.equal(cleared, 4);
  assert.equal(reloaded, 4);
  globalThis.fetch = async () => ({ status: 401, ok: false, json: async () => ({ ok: false }) });
  authState.auth = { id: "revoked" };
  await apiRequest("/api/admin/tree");
  assert.equal(cleared, 5); // A server-side revocation discards stale protected UI.
  assert.equal(reloaded, 5);
  await apiRequest("/api/auth/login");
  assert.equal(reloaded, 5); // Failed credentials do not create a reload loop.
});
