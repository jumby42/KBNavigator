const assert = require("node:assert/strict");
const { test } = require("node:test");
const { operationId } = require("../server/persistence/journal");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const bypass = { bypass: { reason: "Publish the synthetic starting revision" } };
const original = "Source/Guide";
const mine = (id) => "/api/admin/reviews/mine/" + id;
const reader = (path) => "/api/node?path=" + encodeURIComponent(path);
const stable = (id) => "/api/node?article=" + encodeURIComponent(id);
const admin = (client, route, body, status = 200, key) => expect(client, status, "POST", "/api/admin/" + route, body, key);

async function prepare(t, fault) {
  const fixture = await disposableApp(t, fault);
  await admin(fixture.owner, "topic", { name: "Source", question: "Which guide?" });
  await admin(fixture.owner, "answer", { parentPath: "Source", answerName: "Guide", kind: "solution" });
  return fixture;
}

async function principal(fixture, username, role) {
  const { json: { user } } = await expect(fixture.owner, 200, "POST", "/api/management/users/", { username, password, role });
  const session = fixture.client();
  await login(session, username);
  return { user, session };
}

async function role(owner, id, permissions, flagGrants = []) {
  await expect(owner, 200, "POST", "/api/management/roles/", { id, name: id, permissions: [] });
  await expect(owner, 200, "POST", "/api/management/roles/", {
    id, permissions, flagGrants, confirmSensitiveDelegation: true
  });
}

async function draftContent(client, path) {
  return (await expect(client, 200, "GET", articleEndpoint("solution", path))).json.draftContent;
}

test("scoped editors get attribution only for visible draft, history and Trash records", async (t) => {
  const fixture = await prepare(t);
  const { owner } = fixture;
  await role(owner, "scoped", ["content.manage"]);
  const { user, session: editor } = await principal(fixture, "scoped-editor", "scoped");
  const { session: peer } = await principal(fixture, "scoped-peer", "scoped");
  await expect(peer, 403, "GET", "/api/accounts/directory");
  await edit(owner, original, "PUT", "First fixture revision", bypass);
  await edit(owner, original, "PUT", "Second fixture revision", bypass);
  const { json: history } = await expect(peer, 200, "GET", articleEndpoint("history", original));
  assert.ok(history.versions.some(({ createdByLabel }) => createdByLabel === "owner"));

  await edit(editor, original, "POST", "Private fixture notes");
  const draftEndpoint = articleEndpoint("solution/draft", original);
  assert.equal((await expect(editor, 200, "GET", draftEndpoint)).json.draft.ownerLabel, "scoped-editor");
  assert.equal((await expect(peer, 200, "GET", draftEndpoint)).json.draft, null);

  await admin(owner, "answer", { parentPath: "Source", answerName: "Spare", kind: "solution" });
  const spare = "Source/Spare";
  const { json: plan } = await admin(editor, "delete-plan", { path: spare });
  await admin(editor, "delete", { path: spare, confirmRecursive: true, planVersion: plan.planVersion });
  const trashLabel = async (session) => (await admin(session, "trash/list")).json.entries
    .find(({ originalPath }) => originalPath === spare).deletedByLabel;
  assert.equal(await trashLabel(editor), "scoped-editor");
  assert.equal(await trashLabel(peer), "scoped-editor");
  assert.equal(await trashLabel(owner), "scoped-editor");

  await expect(owner, 200, "POST", "/api/management/users/delete", { id: user.id, confirm: true });
  assert.equal(await trashLabel(peer), "Former account");
  assert.equal(await trashLabel(owner), "scoped-editor (deleted account)");
});

test("Trash retains drafts, submission status, revision IDs and links across a failed delete and collision restore", async (t) => {
  let fail;
  const fixture = await prepare(t, (phase) => {
    if (phase === fail) throw new Error("Synthetic disk failure");
  });
  const { owner } = fixture;
  await edit(owner, original, "PUT", "First fixture revision", bypass);
  await edit(owner, original, "PUT", "Current fixture revision", bypass);
  const { json: { articleId } } = await expect(owner, 200, "GET", reader(original));
  assert.ok(articleId);
  const before = (await expect(owner, 200, "GET", articleEndpoint("history", original))).json.versions.map(({ id }) => id);
  const { json: { submissionId } } = await edit(owner, original, "PUT", "Pending fixture revision");
  await edit(owner, original, "POST", "Private fixture notes");
  const plan = (await admin(owner, "delete-plan", { path: original })).json;
  await edit(owner, original, "POST", "Updated private fixture notes");
  await admin(owner, "delete", { path: original, confirmRecursive: true, planVersion: plan.planVersion }, 409);
  const reviewed = (await admin(owner, "delete-plan", { path: original })).json;
  const request = { path: original, confirmRecursive: true, planVersion: reviewed.planVersion };
  const key = operationId();
  fail = "before-commit";
  await admin(owner, "delete", request, 500, key);
  fail = false;
  assert.equal(await draftContent(owner, original), "Updated private fixture notes");
  assert.deepEqual((await admin(owner, "trash/list")).json.entries, []);
  fail = "after-commit";
  await admin(owner, "delete", request, 503, key);
  fail = false;
  await fixture.restart();
  const { json: { entries: [{ id }], replayed } } = await admin(owner, "delete", request, 200, key);
  assert.equal(replayed, true);
  assert.equal((await expect(owner, 200, "GET", stable(articleId))).json.type, "missing");
  await expect(owner, 404, "GET", mine(submissionId));

  await admin(owner, "topic", { name: "Recovery", question: "Where is recovery?" });
  const destination = { kind: "new-path", questions: [{ name: "Recovery", text: "Which fixture?" }],
    answerName: "Restored", autoRename: true };
  const entries = [{ id, destination }];
  const preview = (await admin(owner, "trash/restore-plan", { entries })).json;
  assert.equal(preview.results[0].destination, "Recovery-2/Restored");
  await admin(owner, "topic", { name: "Recovery-2", question: "Occupied after review?" });
  await admin(owner, "trash/restore-bulk", { entries, planVersion: preview.planVersion }, 409);
  const fresh = (await admin(owner, "trash/restore-plan", { entries })).json;
  const restored = "Recovery-3/Restored";
  assert.equal(fresh.results[0].destination, restored);
  fail = "before-commit";
  const failed = (await admin(owner, "trash/restore-bulk", { entries, planVersion: fresh.planVersion })).json;
  assert.equal(failed.results[0].status, "failed");
  fail = false;
  assert.equal((await admin(owner, "trash/list")).json.entries[0].id, id);
  assert.equal((await admin(owner, "trash/restore-bulk", { entries, planVersion: fresh.planVersion })).json.results[0].status, "restored");
  assert.equal((await expect(owner, 200, "GET", stable(articleId))).json.path, restored);
  assert.equal((await expect(owner, 200, "GET", reader(original))).json.path, restored);
  assert.ok((await expect(owner, 200, "GET", "/api/search?q=fixture%20revision")).json.results
    .some(({ path }) => path === restored));
  assert.equal(await draftContent(owner, restored), "Updated private fixture notes");
  const { json: { submission } } = await expect(owner, 200, "GET", mine(submissionId));
  assert.equal(submission.path, restored);
  assert.equal(submission.status, "pending");
  assert.equal(submission.contentMarkdown, "Pending fixture revision");
  const after = (await expect(owner, 200, "GET", articleEndpoint("history", restored))).json.versions.map(({ id }) => id);
  assert.deepEqual(after, before);
});

test("structural operations check descendant scope and keep identity and saved work through conversion", async (t) => {
  const fixture = await prepare(t);
  const { owner } = fixture;
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name: "Restricted fixture" });
  await edit(owner, original, "PUT", "Original article", { ...bypass, flagNames: [flag.id] });
  await edit(owner, original, "POST", "Private article draft");
  const id = (await expect(owner, 200, "GET", reader(original))).json.articleId;
  await role(owner, "scoped", ["content.manage"]);
  const { session: scoped } = await principal(fixture, "scoped-editor", "scoped");
  await admin(owner, "topic", { name: "Destination", question: "Move here?" });
  await admin(scoped, "batch-delete", { items: [{ type: "question", path: "Destination" }, { type: "question", path: "Source" }] }, 404);
  await admin(scoped, "rename", { path: "Source", newName: "Denied" }, 404);
  await admin(scoped, "convert/node-to-solution", { path: "Source", confirmDestructive: true }, 404);
  await admin(owner, "rename", { path: original, newName: "Renamed" });
  await admin(owner, "move-question", { sourcePath: "Source", destinationParentPath: "Destination" });
  const path = "Destination/Source/Renamed";
  assert.equal((await expect(owner, 200, "GET", stable(id))).json.path, path);
  assert.equal(await draftContent(owner, path), "Private article draft");
  assert.deepEqual((await expect(scoped, 200, "GET", stable(id))).json,
    (await expect(scoped, 200, "GET", reader("Missing"))).json);
  await admin(owner, "convert/solution-to-node", { path, question: "New question?" });
  const converted = (await expect(owner, 200, "GET", stable(id))).json;
  assert.equal(converted.type, "node");
  assert.equal(converted.articleId, id);
  const archived = (await admin(owner, "delete", { path, confirmRecursive: true })).json.entries[0];
  assert.equal((await admin(owner, "trash/list")).json.entries[0].kind, "question");
  const revived = "Recovered/Renamed";
  await admin(owner, "trash/restore", { id: archived.id, destination: { kind: "new-path",
    questions: [{ name: "Recovered", text: "Recover which item?" }], answerName: "Renamed" } });
  assert.equal((await expect(owner, 200, "GET", stable(id))).json.path, revived);
  await admin(owner, "convert/node-to-solution", { path: revived, confirmDestructive: true });
  assert.equal(await draftContent(owner, revived), "Private article draft");
  assert.match((await expect(owner, 200, "GET", stable(id))).json.solutionHtml, /Original article/);
  const plan = (await admin(owner, "delete-plan", { path: "Recovered" })).json;
  const result = (await admin(owner, "batch-convert", { mode: "question-to-solution", paths: [plan.root],
    planVersions: { [plan.root]: plan.planVersion } })).json;
  assert.equal(result.results[0].entries[0].originalPath, revived);
  const entries = (await admin(owner, "trash/list")).json.entries;
  assert.equal(entries.length, 1);
  const purge = { ids: [entries[0].id] };
  const { json: reviewed } = await admin(owner, "trash/purge-plan", purge);
  assert.equal(reviewed.entries.length, 1);
  await admin(owner, "trash/purge-bulk", { ...purge, confirm: false, planVersion: reviewed.planVersion }, 400);
  assert.equal((await admin(owner, "trash/list")).json.entries.length, 1);
  assert.equal((await admin(owner, "trash/purge-bulk", { ...purge, confirm: true, planVersion: reviewed.planVersion })).json.results[0].status, "purged");
  assert.deepEqual((await admin(owner, "trash/list")).json.entries, []);
  assert.equal((await expect(owner, 200, "GET", stable(id))).json.type, "missing");
});

test("a recovery-only account can reassign only an in-scope draft to eligible editors, with a durable audit record", async (t) => {
  const fixture = await prepare(t);
  const { owner, ownerId } = fixture;
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name: "Recovery fixture" });
  await edit(owner, original, "PUT", "Published fixture", { ...bypass, flagNames: [flag.id] });
  await edit(owner, original, "POST", "Private notes to recover");
  await role(owner, "recovery", ["drafts.recover"], [flag.id]);
  await role(owner, "unscoped-recovery", ["drafts.recover"]);
  await role(owner, "editor", ["content.manage"], [flag.id]);
  await role(owner, "unscoped-editor", ["content.manage"]);
  const { session: recover, user: recovering } = await principal(fixture, "recovering", "recovery");
  const { session: denied } = await principal(fixture, "outside-recovery", "unscoped-recovery");
  const { session: recipient, user: receiving } = await principal(fixture, "receiving", "editor");
  const { user: outside } = await principal(fixture, "outside-editor", "unscoped-editor");
  await expect(recover, 403, "GET", "/api/admin/tree");
  assert.deepEqual((await expect(denied, 200, "GET", "/api/admin/drafts")).json.drafts, []);
  const list = async () => (await expect(recover, 200, "GET", "/api/admin/drafts")).json.drafts;
  const [draft] = await list();
  assert.equal(draft.path, original);
  assert.equal(draft.owner, ownerId);
  assert.equal(draft.ownerLabel, "owner");
  assert.equal(draft.content, undefined);
  assert.deepEqual(draft.editors.map(({ id }) => id), [receiving.id]);
  await admin(recover, "drafts/reassign", { path: original, ownerId: outside.id, planVersion: draft.planVersion }, 404);
  await edit(owner, original, "POST", "Newer private notes");
  const reassignment = { path: original, ownerId: receiving.id, planVersion: draft.planVersion };
  await admin(recover, "drafts/reassign", reassignment, 409);
  reassignment.planVersion = (await list())[0].planVersion;
  const key = operationId();
  await admin(recover, "drafts/reassign", reassignment, 200, key);
  assert.equal((await admin(recover, "drafts/reassign", reassignment, 200, key)).json.replayed, true);
  assert.equal(await draftContent(recipient, original), "Newer private notes");
  assert.equal(await draftContent(owner, original), null);
  assert.equal((await list())[0].originalOwner, ownerId);
  await fixture.restart(async (store) => {
    const events = store.statement("SELECT payload FROM audit_events WHERE action = 'draft_reassign'")
      .all().map(({ payload }) => JSON.parse(payload));
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(event.actor, recovering.id);
    assert.match(event.target, /^[a-f0-9-]{36}$/);
    assert.equal(event.meta.previousOwner, ownerId);
    assert.equal(event.meta.owner, receiving.id);
  });
});
