const assert = require("node:assert/strict");
const { test } = require("node:test");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const path = "Instructions/Restart";
const solution = articleEndpoint("solution", path);
const keyEndpoint = (source) => articleEndpoint("solution/recovery-key", path) + "&source=" + source;

function browserStorage() {
  const items = new Map();
  return {
    get length() { return items.size; },
    key: (index) => [...items.keys()][index],
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => items.set(name, value),
    removeItem: (name) => items.delete(name)
  };
}

test("SQLite fixture isolates browser recovery and rejects stale tab reads and mutations after a switch", { timeout: 30000 }, async (t) => {
  const { openEditorRecovery } = await import("../public/js/editor-recovery.mjs");
  const { owner, client } = await disposableApp(t);
  await expect(owner, 200, "POST", "/api/admin/topic", { name: "Instructions", question: "What happened?" });
  await expect(owner, 200, "POST", "/api/admin/answer", { parentPath: "Instructions", answerName: "Restart", kind: "solution" });
  await expect(owner, 200, "POST", "/api/management/users/", { username: "second", role: "admin", password });
  await edit(owner, path, "POST", "Synthetic private server draft");

  const { json: initial } = await expect(owner, 200, "GET", "/api/auth/me");
  const { json: key } = await expect(owner, 200, "GET", keyEndpoint("draft"));
  const { json: published } = await expect(owner, 200, "GET", keyEndpoint("published"));
  assert.notEqual(key.bucket, published.bucket);
  assert.notEqual(key.key, key.bucket);

  const storage = browserStorage();
  const original = await openEditorRecovery(key, storage);
  await original.save({ content: "Synthetic unsaved edits", revision: "original" });
  assert.doesNotMatch(storage.getItem(storage.key(0)), /Synthetic unsaved edits/);

  const independent = client();
  await login(independent, "owner");
  const { json: independentMe } = await expect(independent, 200, "GET", "/api/auth/me");
  assert.notEqual(initial.browserContext, independentMe.browserContext);
  assert.deepEqual((await expect(independent, 200, "GET", keyEndpoint("draft"))).json, key);

  await expect(owner, 200, "POST", "/api/auth/logout");
  await expect(owner, 401, "GET", keyEndpoint("draft"));
  await login(owner, "second");

  const staleHeaders = { "X-KBN-Browser-Context": initial.browserContext };
  const staleRead = await owner("GET", solution, undefined, undefined, staleHeaders);
  assert.equal(staleRead.status, 401);
  assert.equal(staleRead.headers.get("X-KBN-Context-Changed"), "1");
  assert.equal((await owner("POST", "/api/auth/logout", {}, undefined, staleHeaders)).status, 401);
  assert.equal((await owner("PUT", solution, { content: "Stale edit" }, undefined, staleHeaders)).status, 401);
  assert.equal((await owner("GET", "/api/admin/integrity/stream?context=" + initial.browserContext)).status, 401);

  assert.equal((await expect(owner, 200, "GET", solution)).json.draftContent, null);
  await expect(owner, 404, "GET", keyEndpoint("draft"));
  const { json: otherKey } = await expect(owner, 200, "GET", keyEndpoint("published"));
  assert.notEqual(otherKey.bucket, published.bucket);
  assert.equal(await (await openEditorRecovery(otherKey, storage)).latest(), undefined);

  await login(owner, "owner");
  const { json: returned } = await expect(owner, 200, "GET", "/api/auth/me");
  assert.notEqual(initial.browserContext, returned.browserContext);
  const { json: recoveredKey } = await expect(owner, 200, "GET", keyEndpoint("draft"));
  const record = await (await openEditorRecovery(recoveredKey, storage)).latest();
  assert.equal(record.value.content, "Synthetic unsaved edits");
  assert.equal(record.value.revision, "original");
});

test("browser recovery keeps separate tab copies and cancels pending storage writes", async () => {
  const { openEditorRecovery } = await import("../public/js/editor-recovery.mjs");
  const key = { bucket: "fixture", key: "ab".repeat(32) };
  const storage = browserStorage();
  const tab = await openEditorRecovery(key, storage);
  const other = await openEditorRecovery(key, storage);
  await tab.save({ content: "Initial" });
  other.resume(await other.latest());
  await tab.save({ content: "First tab" });
  await other.save({ content: "Second tab" });
  assert.equal(storage.length, 2);
  other.clear();
  assert.equal((await tab.latest()).value.content, "First tab");

  const pending = tab.save({ content: "Discarded" });
  tab.clear();
  assert.equal(await pending, false);
  assert.equal(storage.length, 0);
});
