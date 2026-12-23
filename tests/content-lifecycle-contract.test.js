const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { stateRecords } = require("../server/persistence/state-records");
const { StateStore } = require("../server/persistence/state-store");
const { cleanupDiscardedTrees, DISCARDED_DIR } = require("../server/services/trash-service");
const { VersionService } = require("../server/services/version-service");

async function openTemporaryState(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const kbRootAbsolute = path.join(root, "Knowledgebase");
  const config = {
    paths: {
      dataDirAbsolute: root,
      kbRootAbsolute,
      kbTrashRootAbsolute: path.join(kbRootAbsolute, "_trash"),
      draftsDirAbsolute: path.join(root, "drafts"),
      auditDirAbsolute: path.join(root, "audit"),
      backupsDirAbsolute: path.join(root, "backups")
    }
  };
  let state;
  t.after(async () => {
    try {
      state?.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  state = await StateStore.open(config, path.join(root, ".kbn-persistence"), []);
  return state;
}

test("default lifecycle retention preserves Trash until an explicit purge", async (t) => {
  const state = await openTemporaryState(t, "kbn-lifecycle-trash-");
  await state.run(async () => {
    const trashRoot = state.config.paths.kbTrashRootAbsolute;
    const expired = path.join(trashRoot, "20000101-000000", "Network", "VPN");
    await stateRecords.mkdir(expired, { recursive: true });
    await stateRecords.writeFile(path.join(expired, "solution.md"), "# retained\n");

    const retired = path.join(trashRoot, DISCARDED_DIR, "12345678-1234-1234-1234-123456789abc");
    await stateRecords.mkdir(retired, { recursive: true });
    await stateRecords.writeFile(path.join(retired, "question.txt"), "permanently deleted");
    await cleanupDiscardedTrees(trashRoot);
    await assert.rejects(stateRecords.access(retired), { code: "ENOENT" });
    await stateRecords.access(expired);
  });
});

test("published version storage does not automatically prune retained history", async (t) => {
  const state = await openTemporaryState(t, "kbn-lifecycle-history-");
  await state.run(async () => {
    const service = new VersionService();

    for (let index = 0; index < 205; index += 1) {
      const result = await service.recordSnapshot({
        kbPathInput: "Network/VPN",
        nodeTypeInput: "solution",
        contentInput: `revision ${index}`,
        actorInput: "acct-author",
        reasonInput: "contract-test"
      });
      assert.equal(result.ok, true);
    }

    const snapshots = await service.listSnapshots("Network/VPN", "solution");
    assert.equal(snapshots.length, 205);
  });
});

test("the representative fixture identifies retained state by immutable IDs", async () => {
  const fixturePath = path.join(__dirname, "fixtures", "content-lifecycle-contract.fixture.json");
  const fixture = JSON.parse(await fs.readFile(fixturePath, "utf8"));

  assert.equal(fixture.schemaVersion, 1);
  const articleIds = new Set(fixture.articles.map((article) => article.articleId));
  const attachmentIds = new Set(fixture.attachments.map((attachment) => attachment.attachmentId));
  const revisionIds = new Set(fixture.revisions.map((revision) => revision.revisionId));

  for (const article of fixture.articles) {
    assert.ok(articleIds.has(article.articleId));
    for (const attachmentId of article.attachments) assert.ok(attachmentIds.has(attachmentId));
    for (const revisionId of article.history) assert.ok(revisionIds.has(revisionId));
    for (const link of article.links) assert.ok(articleIds.has(link.targetArticleId));
  }
  for (const attachment of fixture.attachments) assert.ok(articleIds.has(attachment.ownerArticleId));
  for (const revision of fixture.revisions) assert.ok(articleIds.has(revision.articleId));
});

test("legacy Trash retention configuration remains accepted", () => {
  const Module = require("node:module");
  const originalLoad = Module._load;
  let loadConfig;

  try {
    Module._load = function (request, parent, isMain) {
      if (request === "dotenv") {
        return { config: () => ({ parsed: {} }) };
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    ({ loadConfig } = require("../server/services/config-service"));
  } finally {
    Module._load = originalLoad;
  }

  const previousValue = process.env.TRASH_RETENTION_DAYS;

  try {
    for (const days of [0, 30]) {
      process.env.TRASH_RETENTION_DAYS = String(days);
      assert.equal(loadConfig().trash.retentionDays, days);
    }
  } finally {
    if (previousValue === undefined) {
      delete process.env.TRASH_RETENTION_DAYS;
    } else {
      process.env.TRASH_RETENTION_DAYS = previousValue;
    }
  }
});
