const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { operationId } = require("../server/persistence/journal");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const article = "Instructions/Restart";
const solution = articleEndpoint("solution", article);
const flags = articleEndpoint("solution/flags", article);
const draft = articleEndpoint("solution/draft", article);
const history = articleEndpoint("history", article);
const live = articleEndpoint("solution/view", article);
const review = (id) => "/api/admin/reviews/submissions/" + id;
const mine = (id) => "/api/admin/reviews/mine/" + id;
const rollback = "/api/admin/history/rollback";
const reason = { reason: "Synthetic urgent maintenance publication" };

async function prepare(t, fault) {
  const fixture = await disposableApp(t, fault);
  const { owner } = fixture;
  await expect(owner, 200, "POST", "/api/admin/topic", { name: "Instructions", question: "What needs attention?" });
  await expect(owner, 200, "POST", "/api/admin/answer", { parentPath: "Instructions", answerName: "Restart", kind: "solution" });
  return fixture;
}

async function signIn(fixture, username, role) {
  const client = fixture.client();
  if (role) await expect(fixture.owner, 200, "POST", "/api/management/users/", { username, role, password });
  await login(client, username);
  return client;
}

async function open(client) {
  const { json: editor } = await expect(client, 200, "GET", solution);
  return { expectedRevision: editor.revisionId, expectedDraftRevision: editor.draftRevision };
}

async function submit(client, content, options = {}) {
  const { json } = await expect(client, 200, "PUT", solution, { ...await open(client), content, ...options });
  return json;
}

async function decision(client, id) {
  const { json } = await expect(client, 200, "GET", review(id));
  return { reviewRevision: json.reviewRevision };
}

async function view(client) {
  return (await expect(client, 200, "GET", live)).json;
}

test("independent sessions keep stale text, preserve drafts and authorize exactly one review decision", { timeout: 30000 }, async (t) => {
  const fixture = await prepare(t);
  const { owner } = fixture;
  const tab = await signIn(fixture, "owner");
  const reviewer = await signIn(fixture, "reviewer", "admin");
  const otherReviewer = await signIn(fixture, "other-reviewer", "admin");
  const firstBase = await open(owner);
  const tabBase = await open(tab);
  assert.deepEqual(tabBase, firstBase);

  const saved = await expect(owner, 200, "POST", draft, { ...firstBase, content: "Private working notes" });
  await expect(tab, 409, "POST", draft, { ...tabBase, content: "Unsaved second tab" });
  assert.equal((await expect(owner, 200, "GET", solution)).json.draftContent, "Private working notes");
  assert.equal((await expect(reviewer, 200, "GET", solution)).json.draftContent, null);
  assert.equal((await expect(reviewer, 200, "GET", solution)).json.draftExists, false);
  assert.ok(saved.json.draftRevision);

  const first = await submit(owner, "First proposal");
  const examined = await decision(reviewer, first.submissionId);
  await expect(tab, 403, "POST", review(first.submissionId) + "/approve", examined);
  await expect(tab, 403, "POST", review(first.submissionId) + "/reject", { ...examined, reason: "Same account" });
  const second = await submit(owner, "Replacement proposal");
  assert.notEqual(first.submissionId, second.submissionId);
  assert.equal((await expect(owner, 200, "GET", mine(first.submissionId))).json.submission.status, "superseded");
  await expect(reviewer, 409, "POST", review(first.submissionId) + "/approve", examined);
  await expect(reviewer, 409, "POST", review(second.submissionId) + "/reject", { ...examined, reason: "Old detail" });
  const fresh = await decision(reviewer, second.submissionId);
  const race = await Promise.all([
    reviewer("POST", review(second.submissionId) + "/approve", fresh),
    otherReviewer("POST", review(second.submissionId) + "/reject", { ...fresh, reason: "Independent decision" })
  ]);
  assert.deepEqual(race.map(({ status }) => status).sort(), [200, 409]);
  const resolved = (await expect(owner, 200, "GET", mine(second.submissionId))).json.submission;
  assert.equal(resolved.status, race[0].status === 200 ? "approved" : "rejected");
  assert.equal((await view(owner)).solutionHtml.includes("Replacement proposal"), resolved.status === "approved");
  assert.equal((await expect(owner, 200, "GET", solution)).json.draftContent, "Private working notes");
  const conflict = await expect(tab, 409, "PUT", solution, { ...tabBase, content: "Keep this stale edit" });
  assert.equal(conflict.json.submittedContent, "Keep this stale edit");

  const proposed = await submit(owner, "Withdrawn text remains recoverable");
  const { json: { submission } } = await expect(tab, 200, "GET", mine(proposed.submissionId));
  const exact = await decision(reviewer, proposed.submissionId);
  const retry = operationId();
  await expect(tab, 409, "POST", review(proposed.submissionId) + "/withdraw", { revision: "old revision" });
  await expect(tab, 200, "POST", review(proposed.submissionId) + "/withdraw", { revision: submission.revision }, retry);
  assert.equal((await expect(tab, 200, "POST", review(proposed.submissionId) + "/withdraw", { revision: submission.revision }, retry)).json.replayed, true);
  await expect(reviewer, 409, "POST", review(proposed.submissionId) + "/approve", exact);
  const retained = (await expect(owner, 200, "GET", mine(proposed.submissionId))).json.submission;
  assert.equal(retained.status, "withdrawn");
  assert.equal(retained.contentMarkdown, "Withdrawn text remains recoverable");
});

test("review attribution follows submission visibility and distinguishes deleted and unknown accounts", { timeout: 30000 }, async (t) => {
  const fixture = await prepare(t);
  const { owner } = fixture;
  const role = {
    id: "scoped-editor", name: "Scoped editor", permissions: ["content.manage"], flagGrants: []
  };
  await expect(owner, 200, "POST", "/api/management/roles/", { ...role, permissions: [] });
  await expect(owner, 200, "POST", "/api/management/roles/", role);
  const scoped = await signIn(fixture, "scoped", role.id);
  const retired = await signIn(fixture, "retired-author", role.id);
  const restrictedAuthor = await signIn(fixture, "restricted-author", "admin");
  const { json: { user: retiredAccount } } = await expect(retired, 200, "GET", "/api/auth/me");
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", {
    name: "Restricted review", colorClass: "#445566"
  });
  const ownArticle = "Instructions/Own";
  const retiredArticle = "Instructions/Retired";
  const hiddenArticle = "Instructions/Hidden";
  for (const name of ["Own", "Retired", "Hidden"]) {
    await expect(owner, 200, "POST", "/api/admin/answer", {
      parentPath: "Instructions", answerName: name, kind: "solution"
    });
  }
  const active = await submit(owner, "Visible peer proposal");
  const { json: own } = await edit(scoped, ownArticle, "PUT", "Visible own proposal");
  const { json: former } = await edit(retired, retiredArticle, "PUT", "Visible retained proposal");
  const { json: hidden } = await edit(restrictedAuthor, hiddenArticle, "PUT", "Restricted proposal", { flagNames: [flag.id] });
  assert.ok(hidden.submissionId);

  const queue = async (client) => (await expect(client, 200, "GET", "/api/admin/reviews/pending")).json.submissions;
  const label = async (client, endpoint) => (await expect(client, 200, "GET", endpoint)).json.submission.submittedByLabel;
  await expect(scoped, 403, "GET", "/api/accounts/directory");
  assert.deepEqual(new Map((await queue(scoped)).map((entry) => [entry.id, entry.submittedByLabel])), new Map([
    [active.submissionId, "owner"], [own.submissionId, "scoped"], [former.submissionId, "retired-author"]
  ]));
  await expect(scoped, 404, "GET", review(hidden.submissionId));
  for (const [route, readStatus] of [
    ["solution", (body) => body.review.status],
    ["reviews/solution-status", (body) => body.status]
  ]) {
    const statusFor = async (target) => readStatus(
      (await expect(scoped, 200, "GET", articleEndpoint(route, target))).json
    );
    const visible = await statusFor(article);
    assert.equal(visible.blockedByOtherUser, true);
    assert.equal(visible.activePending.id, active.submissionId);
    assert.equal(visible.activePending.submittedByLabel, "owner");
    assert.deepEqual(await statusFor(hiddenArticle), {
      path: hiddenArticle, ownPending: null, ownRejected: null, activePending: null, blockedByOtherUser: false
    });
  }
  assert.equal(await label(scoped, review(active.submissionId)), "owner");
  assert.equal(await label(scoped, review(own.submissionId)), "scoped");
  assert.equal(await label(scoped, mine(own.submissionId)), "scoped");

  await expect(owner, 200, "POST", "/api/management/users/delete", { id: retiredAccount.id, confirm: true });
  assert.equal((await queue(scoped)).find((entry) => entry.id === former.submissionId).submittedByLabel, "Former account");
  assert.equal(await label(scoped, review(former.submissionId)), "Former account");
  assert.equal(await label(owner, review(former.submissionId)), "retired-author (deleted account)");

  // Model a retained submission whose account record is absent from a restored installation.
  const missingId = "u_00000000-0000-4000-8000-000000000000";
  await fixture.restart((store) => {
    const { details } = store.statement("SELECT details FROM submissions WHERE id = ?").get(former.submissionId);
    store.statement("UPDATE submissions SET actor = ?, details = ? WHERE id = ?").run(
      missingId, JSON.stringify({ ...JSON.parse(details), submittedBy: missingId }), former.submissionId
    );
  });
  await login(scoped, "scoped");
  assert.equal((await queue(scoped)).find((entry) => entry.id === former.submissionId).submittedByLabel, "Unknown account");
  assert.equal(await label(scoped, review(former.submissionId)), "Unknown account");
});

test("scope is checked on proposed and retained flags and clearing flags requires publication review", { timeout: 30000 }, async (t) => {
  const fixture = await prepare(t);
  const { owner } = fixture;
  const reviewer = await signIn(fixture, "reviewer", "admin");
  const reader = await signIn(fixture, "reader", "user");
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name: "Maintenance", colorClass: "#445566" });
  const scopeRole = { id: "scoped-editor", name: "Scoped editor", permissions: ["content.manage"], flagGrants: [] };
  await expect(owner, 200, "POST", "/api/management/roles/", { ...scopeRole, permissions: [] });
  await expect(owner, 200, "POST", "/api/management/roles/", scopeRole);
  const scoped = await signIn(fixture, "scoped", scopeRole.id);
  await expect(owner, 200, "POST", "/api/management/approvals/settings", { flagEditsRequireApproval: true });
  const { json: added } = await expect(owner, 200, "PUT", flags, { ...await open(owner), flagNames: [flag.id] });
  assert.deepEqual((await view(owner)).flagNames, []);
  await expect(scoped, 404, "GET", review(added.submissionId));
  assert.deepEqual((await expect(scoped, 200, "GET", "/api/admin/reviews/pending")).json.submissions, []);
  await expect(reviewer, 200, "POST", review(added.submissionId) + "/approve", await decision(reviewer, added.submissionId));
  assert.deepEqual((await view(owner)).flagNames, [flag.id]);
  await expect(reader, 403, "GET", review(added.submissionId));

  const omitted = await submit(owner, "No change to flags");
  assert.equal((await expect(reviewer, 200, "GET", review(omitted.submissionId))).json.proposedFlags, null);
  await expect(reviewer, 200, "POST", review(omitted.submissionId) + "/approve", await decision(reviewer, omitted.submissionId));
  assert.deepEqual((await view(owner)).flagNames, [flag.id]);
  const restricted = await submit(owner, "Retained restricted proposal");
  await expect(reviewer, 200, "POST", review(restricted.submissionId) + "/reject", {
    ...await decision(reviewer, restricted.submissionId), reason: "Retain the original scope"
  });

  await expect(owner, 200, "POST", "/api/management/approvals/settings", { flagEditsRequireApproval: false });
  const { json: cleared } = await expect(owner, 200, "PUT", flags, { ...await open(owner), flagNames: [] });
  assert.deepEqual((await view(owner)).flagNames, [flag.id]);
  assert.deepEqual((await expect(reviewer, 200, "GET", review(cleared.submissionId))).json.proposedFlags, []);
  await expect(reviewer, 200, "POST", review(cleared.submissionId) + "/approve", await decision(reviewer, cleared.submissionId));
  assert.deepEqual((await view(owner)).flagNames, []);
  const retained = (await expect(owner, 200, "GET", history)).json;
  const scopedHistory = (await expect(scoped, 200, "GET", history)).json;
  assert.ok(retained.versions.length > scopedHistory.versions.length);
  await expect(owner, 409, "POST", rollback, { path: article, versionId: retained.versions[0].id, expectedRevision: retained.revisionId });
  const reopened = await submit(owner, "Reworked restricted proposal", { sourceSubmissionId: restricted.submissionId });
  await expect(scoped, 404, "GET", review(reopened.submissionId));
  await expect(reviewer, 200, "GET", review(reopened.submissionId));
});

test("rollback creates a reviewed revision while old locks remain limited to their transition", { timeout: 30000 }, async (t) => {
  const fixture = await prepare(t);
  const { owner } = fixture;
  const reviewer = await signIn(fixture, "reviewer", "admin");
  await submit(owner, "Earlier instructions", { bypass: reason });
  await submit(owner, "Current instructions", { bypass: reason });
  const before = (await expect(owner, 200, "GET", history)).json;
  await fixture.restart((store, config) => store.writeFile(path.join(config.paths.kbRootAbsolute, article, ".lock"),
    JSON.stringify({ owner: fixture.ownerId, expiresAt: new Date(Date.now() - 60000).toISOString() })));
  const lock = { path: article, type: "solution" };
  await expect(owner, 423, "POST", "/api/admin/lock/heartbeat", lock);
  await expect(owner, 200, "GET", solution);

  const request = { path: article, versionId: before.versions[0].id, expectedRevision: before.revisionId };
  await expect(reviewer, 409, "POST", rollback, { ...request, expectedRevision: "stale" });
  const { json: proposal } = await expect(reviewer, 200, "POST", rollback, request);
  assert.equal(proposal.mode, "pending-submitted");
  assert.match((await view(owner)).solutionHtml, /Current instructions/);
  await expect(reviewer, 403, "POST", review(proposal.submissionId) + "/approve", await decision(reviewer, proposal.submissionId));
  await expect(owner, 200, "POST", review(proposal.submissionId) + "/approve", await decision(owner, proposal.submissionId));
  assert.match((await view(owner)).solutionHtml, /Earlier instructions/);
  const after = (await expect(owner, 200, "GET", history)).json;
  assert.notEqual(after.revisionId, before.revisionId);
  assert.deepEqual(after.versions.slice(1).map(({ id }) => id), before.versions.map(({ id }) => id));
  await expect(owner, 200, "POST", "/api/admin/lock/force-release", { ...lock, confirm: true });
});

test("explicit Owner bypass commits audit and publication together and replays once after restart", { timeout: 30000 }, async (t) => {
  let failAt;
  const fixture = await prepare(t, async (phase) => {
    if (phase === failAt) {
      failAt = undefined;
      throw new Error("Synthetic publication interruption");
    }
  });
  const { owner } = fixture;
  const reviewer = await signIn(fixture, "reviewer", "admin");
  const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name: "Urgent", colorClass: "#445566" });
  const initial = await view(owner);
  const request = { ...await open(owner), content: "Urgent published instructions", flagNames: [flag.id], bypass: reason };
  await expect(reviewer, 403, "PUT", solution, { ...request, ...await open(reviewer) });
  await expect(owner, 400, "PUT", solution, { ...request, bypass: { reason: "" } });
  const key = operationId();
  const events = () => expect(owner, 200, "GET", "/api/admin/audit/events?action=publication_bypass");

  failAt = "before-commit";
  await expect(owner, 500, "PUT", solution, request, key);
  assert.deepEqual(await view(owner), initial);
  assert.equal((await events()).json.total, 0);
  failAt = "after-commit";
  await expect(owner, 503, "PUT", solution, request, key);
  await fixture.restart();
  await login(owner, "owner");
  const reply = (await expect(owner, 200, "PUT", solution, request, key)).json;
  assert.equal(reply.replayed, true);
  assert.equal(reply.mode, "published");
  await expect(owner, 409, "PUT", solution, { ...request, content: "Different request" }, key);
  const published = await view(owner);
  assert.match(published.solutionHtml, /Urgent published instructions/);
  assert.deepEqual(published.flagNames, [flag.id]);
  const evidence = (await events()).json;
  assert.equal(evidence.total, 1);
  assert.equal(evidence.rows[0].action, "publication_bypass");
  assert.equal(evidence.rows[0].target, article);
  assert.equal(evidence.rows[0].reason, reason.reason);
});
