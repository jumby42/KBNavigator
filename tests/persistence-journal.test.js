const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");
const { Journal, writeRecord, moveTree, operationId, RECEIPT_DAYS } = require("../server/persistence/journal");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-journal-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const privateDir = path.join(root, "private");
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await fs.mkdir(privateDir, { mode: 0o700 });
  await fs.writeFile(first, "old-first");
  await fs.writeFile(second, "old-second");
  const options = { files: [first, second], trees: [root] };
  const journal = (extra) => new Journal(privateDir, { ...options, ...extra });
  const mutate = async () => {
    await writeRecord(first, "new-first");
    await writeRecord(second, "new-second");
    return { ok: true, count: 2 };
  };
  const assertContents = async (a, b) => {
    assert.equal(await fs.readFile(first, "utf8"), a);
    assert.equal(await fs.readFile(second, "utf8"), b);
  };
  return { root, privateDir, first, second, options, journal, mutate, assertContents };
}

test("a process exit before the commit decision leaves every old record usable", async (t) => {
  const f = await fixture(t);
  const child = spawn(process.execPath, ["-e", `
    const { Journal, writeRecord } = require(process.argv[1]);
    const [root, first, second] = process.argv.slice(2);
    const journal = new Journal(root, { files: [first, second], trees: [],
      fault(point) { if (point === "before-commit") process.exit(33); } });
    journal.open().then(() => journal.run({ actor: "owner", action: "test" }, async () => {
      await writeRecord(first, "new-first");
      await writeRecord(second, "new-second");
      return { ok: true };
    }));
  `, require.resolve("../server/persistence/journal"), f.privateDir, f.first, f.second], { stdio: "inherit" });
  assert.deepEqual(await once(child, "exit"), [33, null]);
  await f.assertContents("old-first", "old-second");
  await f.journal().open();
  await f.assertContents("old-first", "old-second");
  await assert.rejects(fs.stat(path.join(f.privateDir, "staged")), { code: "ENOENT" });
});

test("a crash after one record and a second interrupted recovery converge once", async (t) => {
  const f = await fixture(t);
  const id = operationId();
  const command = { id, actor: "owner", action: "publish", parameters: { source: "draft" } };
  const journal = f.journal({ fault(point, _record, index) { if (point === "after-step" && index === 0) throw new Error("interrupt"); } });
  await journal.open();
  await assert.rejects(journal.run(command, f.mutate, (value) => value), { code: "RECOVERY_REQUIRED" });
  await f.assertContents("new-first", "old-second");

  await assert.rejects(f.journal({ fault(point, _record, index) {
    if (point === "after-step" && index === 1) throw new Error("interrupt again");
  } }).open(), { code: "RECOVERY_REQUIRED" });
  await f.assertContents("new-first", "new-second");
  const recovered = f.journal();
  await recovered.open();
  assert.deepEqual(await recovered.run(command, () => assert.fail("replay reran mutation")), { ok: true, count: 2, replayed: true });
  await assert.rejects(recovered.run({ ...command, actor: "other" }, f.mutate), { code: "OPERATION_CONFLICT" });
  await assert.rejects(recovered.run({ ...command, parameters: { source: "other" } }, f.mutate), { code: "OPERATION_CONFLICT" });
});

test("persistent failure blocks recovery and retains staging and unexpected data", async (t) => {
  const f = await fixture(t);
  const journal = f.journal({ fault(point) { if (point === "after-commit") throw Object.assign(new Error("full"), { code: "ENOSPC" }); } });
  await journal.open();
  await assert.rejects(journal.run({ actor: "owner", action: "change" }, f.mutate), { code: "RECOVERY_REQUIRED" });
  const intent = path.join(f.privateDir, "transaction.json");
  const evidence = await fs.readFile(intent, "utf8");
  await fs.writeFile(f.first, "unexpected state");
  await assert.rejects(f.journal().open(), { code: "RECOVERY_REQUIRED" });
  assert.equal(await fs.readFile(intent, "utf8"), evidence);
  await f.assertContents("unexpected state", "old-second");
  await fs.writeFile(f.first, "old-first");
  const blob = path.join(f.privateDir, "staged", "1");
  await fs.unlink(blob);
  await assert.rejects(f.journal().open(), { code: "RECOVERY_REQUIRED" });
  await f.assertContents("old-first", "old-second");
  assert.equal(await fs.readFile(intent, "utf8"), evidence);
});

test("malformed intent and receipts cannot be mistaken for absence", async (t) => {
  const f = await fixture(t);
  const journal = f.journal({ fault(point) { if (point === "after-commit") throw new Error("interrupt"); } });
  await journal.open();
  await assert.rejects(journal.run({ actor: "owner", action: "change" }, f.mutate), { code: "RECOVERY_REQUIRED" });
  const intent = path.join(f.privateDir, "transaction.json");
  const original = await fs.readFile(intent, "utf8");
  await fs.writeFile(intent, "null");
  await assert.rejects(f.journal().open(), { code: "RECOVERY_REQUIRED" });
  assert.equal(await fs.readFile(intent, "utf8"), "null");
  assert.ok(await fs.stat(path.join(f.privateDir, "staged", "0")));
  await fs.writeFile(intent, original);
  const recovered = f.journal();
  await recovered.open();
  const id = operationId();
  await fs.writeFile(path.join(f.privateDir, "receipts", id), "false");
  await assert.rejects(recovered.run({ id, actor: "owner", action: "change" },
    () => assert.fail("malformed receipt reran operation")), { code: "RECOVERY_REQUIRED" });
});

test("tree move replay cannot overwrite a replacement source", async (t) => {
  const f = await fixture(t);
  const source = path.join(f.root, "source");
  const target = path.join(f.root, "target");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "article"), "committed");
  const command = { id: operationId(), actor: "owner", action: "trash" };
  const journal = f.journal({ fault(point) { if (point === "after-step") throw new Error("lost response"); } });
  await journal.open();
  await assert.rejects(journal.run(command, async () => {
    await moveTree(source, target);
    return { ok: true };
  }), { code: "RECOVERY_REQUIRED" });
  const recovered = f.journal();
  await recovered.open();
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "replacement"), "leave me");
  assert.equal((await recovered.run(command, () => assert.fail("destructive replay"))).replayed, true);
  assert.equal(await fs.readFile(path.join(source, "replacement"), "utf8"), "leave me");
  assert.equal(await fs.readFile(path.join(target, "article"), "utf8"), "committed");
});

test("receipts remain for seven days and expired IDs stay rejected after pruning", async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const make = () => f.journal({ now: () => clock });
  const first = make();
  await first.open();
  const command = { id: operationId(clock), actor: "owner", action: "reset", parameters: { id: "target" } };
  const credential = "disposable-one-time-secret";
  const live = await first.run(command, async () => ({ ok: true, tempPassword: credential }),
    () => ({ ok: true, credentialReissueRequired: true }));
  assert.equal(live.tempPassword, credential);
  const receipt = path.join(f.privateDir, "receipts", command.id);
  assert.equal((await fs.readFile(receipt, "utf8")).includes(credential), false);
  clock += RECEIPT_DAYS - 1;
  assert.equal((await first.run(command, () => assert.fail("credential regenerated"))).credentialReissueRequired, true);
  clock++;
  const reopened = make();
  await reopened.open();
  await assert.rejects(fs.stat(receipt), { code: "ENOENT" });
  await assert.rejects(reopened.run(command, () => assert.fail("expired request reran")), { code: "OPERATION_CONFLICT" });
});

test("a slightly future-dated receipt stays retired after completion expiry and prune", async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const make = () => f.journal({ now: () => clock });
  const command = { id: operationId(clock + 30000), actor: "owner", action: "move" };
  const journal = make();
  await journal.open();
  await journal.run(command, f.mutate);
  clock += RECEIPT_DAYS;
  const reopened = make();
  await reopened.open();
  await assert.rejects(reopened.run(command, () => assert.fail("skew made ID eligible")), { code: "OPERATION_CONFLICT" });
  clock += 30000;
  await make().open();
  await assert.rejects(fs.stat(path.join(f.privateDir, "receipts", command.id)), { code: "ENOENT" });
});
