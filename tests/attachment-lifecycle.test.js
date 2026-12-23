const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const sharp = require("sharp");
const { StateStore } = require("../server/persistence/state-store");

const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");
const { operationId } = require("../server/persistence/journal");
const imageMarkdown = (reference) => "![Fixture diagram][attachment-test]\n\n[attachment-test]: <" + reference + ">";

const bypass = { bypass: { reason: "Synthetic attachment fixture publication" } };

async function assignFlags(actor, article, flagNames) {
  const { json: { revisionId } } = await expect(actor, 200, "GET", articleEndpoint("solution/view", article));
  await expect(actor, 200, "PUT", articleEndpoint("solution/flags", article), { flagNames, expectedRevision: revisionId });
}

async function upload(client, article, image, route = "solution/image-stage") {
  const form = new FormData();
  form.append("image", new Blob([image], { type: "image/png" }), "fixture.png");
  return (await expect(client, 200, "POST", articleEndpoint(route, article), form)).json;
}

test("attachments follow their owning article through preview, publication, rename, move, history and Trash", { timeout: 30000 }, async (t) => {
  const { owner, client } = await disposableApp(t);
  const reader = client();
  const colleague = client();
  await expect(owner, 200, "POST", "/api/management/users/", { username: "reader", role: "user", password });
  await expect(owner, 200, "POST", "/api/management/users/", { username: "colleague", role: "admin", password });
  await login(reader, "reader");
  await login(colleague, "colleague");
  await expect(owner, 200, "POST", "/api/admin/topic", { name: "Fixtures", question: "Which diagram?" });
  for (const answerName of ["Source", "Copy"]) {
    await expect(owner, 200, "POST", "/api/admin/answer", { parentPath: "Fixtures", answerName, kind: "solution" });
  }
  const source = "Fixtures/Source";
  const copy = "Fixtures/Copy";
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", {
    name: "Restricted", message: "Restricted fixture", colorClass: "#555555"
  });
  await assignFlags(owner, source, [flag.id]);

  const png = await sharp({ create: { width: 16, height: 12, channels: 3, background: "#345678" } }).png().toBuffer();
  const { reference, filename } = await upload(owner, source, png, "upload-image");
  const stagedUrl = reference.split("#", 1)[0];
  const stableUrl = "/api/asset/" + filename;
  await expect(owner, 404, "GET", stableUrl);
  await expect(owner, 200, "GET", stagedUrl);
  await expect(colleague, 404, "GET", stagedUrl);
  const markdown = "Fixture diagram\n\n" + imageMarkdown(reference);
  await expect(owner, 400, "POST", articleEndpoint("solution/preview", copy), { content: markdown });
  await edit(owner, source, "POST", markdown);
  const stagedPreview = await expect(owner, 200, "POST", articleEndpoint("solution/preview", source), { content: markdown });
  assert.ok(stagedPreview.json.html.includes(stagedUrl));
  await expect(colleague, 404, "GET", stagedUrl);
  await edit(owner, source, "PUT", markdown, bypass);
  const published = await expect(owner, 200, "GET", stableUrl);
  await expect(reader, 404, "GET", stableUrl);

  const reuse = articleEndpoint("solution/image-stage", copy);
  await expect(owner, 400, "POST", reuse, { source: filename });
  await assignFlags(owner, copy, [flag.id]);
  const { json: copied } = await expect(owner, 200, "POST", reuse, { source: filename });
  assert.notEqual(copied.filename, filename);
  const copyUrl = "/api/asset/" + copied.filename;
  await expect(owner, 404, "GET", copyUrl);
  await edit(owner, copy, "PUT", imageMarkdown(copied.reference), bypass);
  assert.deepEqual((await expect(owner, 200, "GET", copyUrl)).bytes, published.bytes);

  await expect(owner, 200, "POST", "/api/admin/rename", { path: source, newName: "Renamed" });
  assert.deepEqual((await expect(owner, 200, "GET", stableUrl)).bytes, published.bytes);
  await expect(owner, 200, "POST", "/api/admin/topic", { name: "Moved", question: "Moved diagrams?" });
  await expect(owner, 200, "POST", "/api/admin/move-question", { sourcePath: "Fixtures", destinationParentPath: "Moved" });
  assert.deepEqual((await expect(owner, 200, "GET", stableUrl)).bytes, published.bytes);
  const renamed = "Moved/Fixtures/Renamed";
  await edit(owner, renamed, "PUT", "The diagram was removed.", bypass);
  await expect(owner, 404, "GET", stableUrl);
  const { json: { versions, revisionId } } = await expect(owner, 200, "GET", articleEndpoint("history", renamed));
  const previous = versions.find(({ contentPreview }) => contentPreview.includes("Fixture diagram"));
  assert.ok(previous);
  await expect(owner, 200, "POST", "/api/admin/history/rollback", { path: renamed, versionId: previous.id, expectedRevision: revisionId, ...bypass });
  assert.deepEqual((await expect(owner, 200, "GET", stableUrl)).bytes, published.bytes);

  const { json: { entries: [{ id }] } } = await expect(owner, 200, "POST", "/api/admin/delete", { path: renamed, confirmRecursive: true });
  await expect(owner, 404, "GET", stableUrl);
  const trashAsset = "/api/admin/trash/asset?id=" + id + "&name=" + filename;
  const preview = await expect(owner, 200, "GET", "/api/admin/trash/preview?id=" + id);
  assert.match(preview.json.html, /\/api\/admin\/trash\/asset/);
  assert.deepEqual((await expect(owner, 200, "GET", trashAsset)).bytes, published.bytes);
  await expect(owner, 200, "POST", "/api/admin/answer", {
    parentPath: "Moved/Fixtures", answerName: "Recovery", kind: "question", question: "What was restored?"
  });
  await expect(owner, 200, "POST", "/api/admin/trash/restore", {
    id, destination: { kind: "existing-question", path: "Moved/Fixtures/Recovery", answerName: "Restored" }
  });
  await expect(owner, 404, "GET", trashAsset);
  assert.deepEqual((await expect(owner, 200, "GET", stableUrl)).bytes, published.bytes);
  assert.deepEqual((await expect(owner, 200, "GET", copyUrl)).bytes, published.bytes);
  await expect(reader, 404, "GET", stableUrl);
  const deletedAgain = await expect(owner, 200, "POST", "/api/admin/delete", {
    path: "Moved/Fixtures/Recovery/Restored", confirmRecursive: true
  });
  await expect(owner, 200, "POST", "/api/admin/trash/purge", { id: deletedAgain.json.entries[0].id, confirm: true });
  await expect(owner, 404, "GET", stableUrl);
  assert.deepEqual((await expect(owner, 200, "GET", copyUrl)).bytes, published.bytes);
});

test("submission images remain private until approval and recover after a failed publication", { timeout: 30000 }, async (t) => {
  let interrupt = false;
  const { owner, client } = await disposableApp(t, async (point) => {
    if (point === "before-commit" && interrupt) {
      interrupt = false;
      throw new Error("Synthetic attachment publication failure");
    }
  });
  const author = client();
  const peer = client();
  const role = { id: "fixture-editor", name: "Fixture Editor", permissions: [] };
  await expect(owner, 200, "POST", "/api/management/roles/", role);
  await expect(owner, 200, "POST", "/api/management/roles/", { ...role, permissions: ["content.manage"], flagGrants: [] });
  for (const [username, editor] of [["author", author], ["peer", peer]]) {
    await expect(owner, 200, "POST", "/api/management/users/", { username, role: role.id, password });
    await login(editor, username);
  }
  await expect(owner, 200, "POST", "/api/admin/topic", { name: "Review", question: "Which article?" });
  await expect(owner, 200, "POST", "/api/admin/answer", { parentPath: "Review", answerName: "Article", kind: "solution" });
  const article = "Review/Article";
  const png = await sharp({ create: { width: 16, height: 12, channels: 3, background: "#789abc" } }).png().toBuffer();
  const staged = await upload(author, article, png);
  const stagedUrl = staged.reference.split("#", 1)[0];
  const stableUrl = "/api/asset/" + staged.filename;
  const { json: { submissionId } } = await edit(author, article, "PUT", imageMarkdown(staged.reference));
  assert.ok(submissionId);
  const decision = "/api/admin/reviews/submissions/" + submissionId;
  const preview = await expect(peer, 200, "GET", decision);
  const stagedReviewUrl = decision + "/staged/" + stagedUrl.split("/").at(-1);
  assert.ok(preview.json.submission.renderedHtml.includes(stagedReviewUrl));
  await expect(peer, 200, "GET", stagedReviewUrl);
  const reviewed = { reviewRevision: preview.json.reviewRevision };
  const retry = operationId();
  await expect(owner, 200, "GET", stagedUrl);
  await expect(peer, 404, "GET", stagedUrl);
  await expect(owner, 404, "GET", stableUrl);

  interrupt = true;
  await expect(peer, 500, "POST", decision + "/approve", reviewed, retry);
  await expect(owner, 404, "GET", stableUrl);
  await expect(author, 200, "GET", stagedUrl);
  assert.equal((await expect(peer, 200, "GET", decision)).json.submission.status, "pending");
  await expect(peer, 200, "POST", decision + "/approve", reviewed, retry);
  const published = await expect(peer, 200, "GET", stableUrl);

  const { json: { submissionId: existingImageId } } = await edit(author, article, "PUT", imageMarkdown(stableUrl));
  const retained = "/api/admin/reviews/submissions/" + existingImageId;
  const { json: { reviewRevision } } = await expect(owner, 200, "GET", retained);
  await expect(owner, 200, "POST", retained + "/reject", { reason: "Fixture rejection", reviewRevision });
  await edit(owner, article, "PUT", "Current text", bypass);
  await expect(peer, 404, "GET", stableUrl);
  const retainedPreview = await expect(author, 200, "GET", "/api/admin/reviews/mine/" + existingImageId);
  assert.ok(retainedPreview.json.submission.renderedHtml.includes(retained + "/asset"));
  const protectedImage = retained + "/asset?source=" + staged.filename;
  assert.deepEqual((await expect(author, 200, "GET", protectedImage)).bytes, published.bytes);
  await expect(peer, 404, "GET", protectedImage);

  const abandoned = await upload(author, article, png);
  const { json: { submissionId: withdrawnId } } = await edit(author, article, "PUT", imageMarkdown(abandoned.reference));
  const { json: { submission } } = await expect(author, 200, "GET", "/api/admin/reviews/mine/" + withdrawnId);
  await expect(author, 200, "POST", "/api/admin/reviews/submissions/" + withdrawnId + "/withdraw", { revision: submission.revision });
  await expect(author, 404, "GET", "/api/asset/" + abandoned.filename);
  await expect(author, 200, "GET", abandoned.reference.split("#", 1)[0]);
});

test("cleanup keeps active and retained stages, gives released drafts recovery time, and retries failed deletion", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-attachment-store-"));
  const store = new StateStore(null, directory);
  t.after(async () => {
    store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.mkdir(store.attachmentDirectory);
  store.connect([]);
  store.transaction(() => {
    store.createDirectory("knowledge/Fixture");
    store.setRecord("knowledge/Fixture/solution.md", Buffer.from("Synthetic article"));
  });
  const node = store.entry("knowledge/Fixture/solution.md");
  const stage = await store.stageImage(Buffer.from("synthetic bytes"), "editor", node.id, "image/png", []);
  const otherStage = await store.stageImage(Buffer.from("synthetic bytes"), "another-editor", node.id, "image/png", []);
  const image = store.stagedImage(stage);
  const pathToBlob = store.attachmentPath(image.hash);
  store.transaction(() => {
    store.replaceReferences("entry:draft", imageMarkdown("/api/staged-image/" + stage));
    store.statement("UPDATE staged_images SET prune_after = 0").run();
    store.setRecord("knowledge/Fixture/.lock", Buffer.from(JSON.stringify({ expiresAt: new Date(Date.now() + 60000) })));
  });
  await store.sweepAttachments();
  assert.ok(store.stagedImage(stage));
  assert.ok(store.stagedImage(otherStage));
  store.transaction(() => {
    store.removeReferences("entry:draft");
    store.remove("knowledge/Fixture/.lock");
    store.statement("UPDATE attachments SET delete_after = 0 WHERE hash = ?").run(image.hash);
  });
  assert.ok(store.statement("SELECT prune_after FROM staged_images WHERE id = ?").get(stage).prune_after > Date.now());
  await store.sweepAttachments();
  assert.ok(await fs.stat(pathToBlob));
  store.statement("UPDATE staged_images SET prune_after = 0").run();
  const name = "image-" + stage + ".png";
  store.transaction(() => {
    store.setRecord("knowledge/Fixture/" + name, null, image);
    store.replaceReferences("entry:history", imageMarkdown("/api/asset/" + name + "?view=fixture#sample"));
  });
  await store.sweepAttachments();
  assert.ok(await fs.stat(pathToBlob));
  store.transaction(() => store.removeReferences("entry:history", true));

  // A temporary filesystem failure leaves a retryable record and a visible count.
  await fs.unlink(pathToBlob);
  await fs.mkdir(pathToBlob);
  assert.equal((await store.sweepAttachments()).failures, 1);
  assert.equal(store.attachmentUsage().cleanupFailures, 1);
  await fs.rmdir(pathToBlob);
  store.statement("UPDATE attachments SET delete_after = 0 WHERE hash = ?").run(image.hash);
  assert.equal((await store.sweepAttachments()).failures, 0);
  assert.equal(store.attachmentUsage().files, 0);
  assert.equal(store.stagedImage(stage), undefined);
  assert.equal(store.stagedImage(otherStage), undefined);
});
