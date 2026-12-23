const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { test } = require("node:test");
const { createApp } = require("../server/server");
const { operationId, removeRecord } = require("../server/persistence/journal");

const PASSWORD = "Disposable1!";

async function fixture(t, fault, affectedContentPolicy) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-workflows-"));
  const values = { NODE_ENV: "test", AUTH_MODE: "required", SESSION_SECRET: "issue11-disposable", BCRYPT_ROUNDS: "4",
    DATA_DIR: root, KB_ROOT: path.join(root, "knowledge"), BACKUPS_DIR: path.join(root, "backups"),
    DRAFTS_DIR: path.join(root, "drafts"), LOGS_DIR: path.join(root, "logs"), SESSIONS_DIR: path.join(root, "sessions"),
    FLAGS_FILE: path.join(root, "flags.json"), APPROVALS_FILE: path.join(root, "approvals.json"),
    VERSIONS_FILE: path.join(root, "versions.json"), USER_PREFERENCES_FILE: path.join(root, "preferences.json"),
    AUDIT_DIR: path.join(root, "audit") };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  let runtime;
  let server;
  let base;
  const stop = async () => {
    if (!server) return;
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await runtime.shutdown();
    server = undefined;
  };
  t.after(async () => {
    await stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const start = async (persistenceFault) => {
    runtime = await createApp({ persistenceFault, affectedContentPolicy });
    server = runtime.app.listen(0);
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  };
  function client() {
    let cookie = "";
    return async (method, url, contents, key) => {
      const headers = { "Content-Type": "application/json", cookie };
      if (key) headers["Idempotency-Key"] = key;
      const response = await fetch(base + url, { method, headers, body: contents && JSON.stringify(contents) });
      if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
      const body = response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text();
      return { status: response.status, body };
    };
  }
  const must = async (request, ...args) => {
    const result = await request(...args);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.body;
  };
  await start(fault);
  const owner = client();
  const ticket = await runtime.userService.issueTicket("setup");
  await must(owner, "POST", "/api/setup/owner", { username: "owner", password: PASSWORD, confirmPassword: PASSWORD, token: ticket.token });
  await must(owner, "POST", "/api/auth/login", { username: "owner", password: PASSWORD });
  return { root, owner, client, must, start, stop, beginShutdown: () => runtime.beginShutdown() };
}

async function verifyShutdownWhileWriting(t, relativePath, occurrences, trigger) {
  const { root, owner, must, stop, start } = await fixture(t);
  const target = path.join(root, relativePath);
  const rename = fs.rename;
  let markStarted;
  let release;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  fs.rename = async (source, destination) => {
    if (destination === target && --occurrences === 0) {
      markStarted();
      await hold;
    }
    return rename(source, destination);
  };

  let stopping;
  try {
    await trigger(owner, must);
    await started;
    let stopped = false;
    stopping = stop().then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(stopped, false, "shutdown returned before the file replacement finished");
    await assert.rejects(createApp(), /Another process owns this installation/);
  } finally {
    release();
    fs.rename = rename;
    await stopping;
  }
  await start();
}

test("shutdown retains the installation lock until the integrity writer stops", {
  skip: process.platform !== "linux", timeout: 10000
}, async (t) => {
  await verifyShutdownWhileWriting(t, "integrity-history.json", 1,
    (owner, must) => must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" }));
});

test("shutdown retains the installation lock until an active backup stops writing", {
  skip: process.platform !== "linux", timeout: 10000
}, async (t) => {
  await verifyShutdownWhileWriting(t, path.join("backups", "index.json"), 2,
    (owner, must) => must(owner, "POST", "/api/management/backups/run", { label: "Shutdown fixture" }));
});

test("failed startup stops initialized background timers before releasing ownership", async (t) => {
  const { root, start, stop } = await fixture(t);
  await stop();
  const settings = path.join(root, "audit", "settings.json");
  await fs.unlink(settings);

  const rename = fs.rename;
  const setTimer = global.setInterval;
  const clearTimer = global.clearInterval;
  const timers = new Set();
  let initializedTimers = 0;
  global.setInterval = (...args) => {
    const timer = setTimer(...args);
    timers.add(timer);
    initializedTimers++;
    return timer;
  };
  global.clearInterval = (timer) => {
    timers.delete(timer);
    return clearTimer(timer);
  };
  fs.rename = async (source, destination) => {
    if (destination === settings) throw Object.assign(new Error("injected full disk"), { code: "ENOSPC" });
    return rename(source, destination);
  };
  try {
    await assert.rejects(start(), { code: "ENOSPC" });
    assert.ok(initializedTimers > 0, "startup reached background initialization");
    assert.equal(timers.size, 0, "failed startup left background timers active");
  } finally {
    fs.rename = rename;
    global.setInterval = setTimer;
    global.clearInterval = clearTimer;
    for (const timer of timers) clearTimer(timer);
  }
  await start();
});

test("a protected stream queued before shutdown cannot open after admission closes", {
  timeout: 10000
}, async (t) => {
  let signal;
  let release;
  const entered = new Promise((resolve) => { signal = resolve; });
  const pause = new Promise((resolve) => { release = resolve; });
  const { owner, must, beginShutdown } = await fixture(t, async (phase) => {
    if (phase === "before-commit") {
      signal();
      await pause;
    }
  });
  const account = await must(owner, "POST", "/api/management/users/", { username: "reader", role: "user", password: PASSWORD });
  const changing = owner("POST", "/api/management/users/update", { id: account.user.id, disabled: true });
  await Promise.race([entered, changing.then(() => assert.fail("account change did not enter the journal"))]);
  const queued = owner("GET", "/api/admin/integrity/stream");
  beginShutdown();
  release();
  assert.equal((await changing).status, 200);
  const rejected = await queued;
  assert.equal(rejected.status, 503);
  assert.equal(rejected.body.code, "SERVICE_STOPPING");
});

test("a protected stream already authenticating cannot open during shutdown", {
  timeout: 10000
}, async (t) => {
  const { root, owner, beginShutdown } = await fixture(t);
  const readFile = fs.readFile;
  let notify;
  let resume;
  const reading = new Promise((resolve) => { notify = resolve; });
  const pause = new Promise((resolve) => { resume = resolve; });
  fs.readFile = async (filename, ...options) => {
    if (filename === path.join(root, "users.json")) {
      notify();
      await pause;
    }
    return readFile(filename, ...options);
  };
  try {
    const stream = owner("GET", "/api/admin/integrity/stream");
    await Promise.race([reading, stream.then(() => assert.fail("stream did not reach authentication"))]);
    beginShutdown();
    resume();
    const rejected = await stream;
    assert.equal(rejected.status, 503);
    assert.equal(rejected.body.code, "SERVICE_STOPPING");
  } finally {
    resume();
    fs.readFile = readFile;
  }
});

test("same-account editors cannot overwrite newer work; keyed Trash retry leaves a replacement intact", async (t) => {
  const { root, owner, client, must } = await fixture(t);
  const otherTab = client();
  await must(otherTab, "POST", "/api/auth/login", { username: "owner", password: PASSWORD });
  await must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  const solution = "/api/admin/solution?path=Topic/Article";
  const first = await must(owner, "GET", solution);
  const second = await must(otherTab, "GET", solution);
  assert.equal(first.revisionId, second.revisionId);

  const [winning, stale] = await Promise.all([
    owner("PUT", solution, { content: "First edit", expectedRevision: first.revisionId, expectedDraftRevision: first.draftRevision }, operationId()),
    otherTab("PUT", solution, { content: "Second edit", expectedRevision: second.revisionId, expectedDraftRevision: second.draftRevision }, operationId())
  ]);
  const result = [winning, stale].find((entry) => entry.status === 200);
  const rejected = [winning, stale].find((entry) => entry.status === 409);
  assert.ok(result, JSON.stringify([winning, stale]));
  assert.ok(rejected, JSON.stringify([winning, stale]));
  assert.match(rejected.body.submittedContent, /edit/);
  assert.notEqual(await fs.readFile(path.join(root, "knowledge", "Topic", "Article", "solution.md"), "utf8"),
    rejected.body.submittedContent + "\n");

  const key = operationId();
  const deletion = { path: "Topic/Article", confirmRecursive: true };
  const original = await must(owner, "POST", "/api/admin/delete", deletion, key);
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  const replay = await must(owner, "POST", "/api/admin/delete", deletion, key);
  assert.deepEqual(replay, { ...original, replayed: true });
  assert.ok(await fs.stat(path.join(root, "knowledge", "Topic", "Article")));
});

test("same-account draft conflict keeps both authors' work available", async (t) => {
  const { owner, must } = await fixture(t);
  await must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  const editor = await must(owner, "GET", "/api/admin/solution?path=Topic/Article");
  const url = "/api/admin/solution/draft?path=Topic/Article";
  await must(owner, "POST", url, { content: "first", expectedDraftRevision: editor.draftRevision });
  const delayed = await owner("POST", url, { content: "second", expectedDraftRevision: editor.draftRevision });
  assert.equal(delayed.status, 409);
  assert.equal(delayed.body.submittedContent, "second");
  const current = await must(owner, "GET", "/api/admin/solution?path=Topic/Article");
  assert.equal(current.draftContent, "first");
});

test("an initialized instance cannot silently recreate missing flag or approval stores", async (t) => {
  const { root, stop, start } = await fixture(t);
  await stop();
  for (const name of ["flags.json", "approvals.json"]) {
    const file = path.join(root, name);
    const previous = await fs.readFile(file);
    await fs.unlink(file);
    await assert.rejects(start(), { code: "RECOVERY_REQUIRED" });
    await assert.rejects(fs.stat(file), { code: "ENOENT" });
    await fs.writeFile(file, previous);
  }
  await start();
});

function newRestorePath(topic, answerName, ...followUps) {
  const questions = [topic, ...followUps].map((name) => ({ name, text: "Question about " + name + "?" }));
  return { kind: "new-path", questions, answerName };
}

function existingRestoreQuestion(path, answerName) {
  return { kind: "existing-question", path, answerName };
}

test("changed restore destination rejects the reviewed plan before moving anything", async (t) => {
  const { root, owner, must } = await fixture(t);
  await must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  const confirm = await owner("POST", "/api/admin/delete", { path: "Topic\\Article", confirmRecursive: false });
  assert.equal(confirm.status, 409);
  assert.equal(confirm.body.requiresConfirm, true);
  const deleted = await must(owner, "POST", "/api/admin/delete", { path: "Topic/Article", confirmRecursive: true });
  const entries = [{ id: deleted.entries[0].id, destination: existingRestoreQuestion("Topic/Article", "Recovered") }];
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "question" });
  const preview = await must(owner, "POST", "/api/admin/trash/restore-plan", { entries });
  assert.equal(preview.results[0].status, "ready");
  await must(owner, "POST", "/api/admin/delete", { path: "Topic/Article", confirmRecursive: true });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  const result = await owner("POST", "/api/admin/trash/restore-bulk", { planVersion: preview.planVersion, entries });
  assert.equal(result.status, 409);
  const current = await must(owner, "POST", "/api/admin/trash/restore-plan", { entries });
  assert.equal(current.results[0].status, "failed");
  const unreachable = path.join(root, "knowledge", "Topic", "Article", "Unreachable");
  await fs.mkdir(unreachable);
  await fs.writeFile(path.join(unreachable, "question.txt"), "Cannot be reached from the reader.");
  const invalidPath = existingRestoreQuestion("Topic/Article/Unreachable", "Recovered");
  assert.equal((await owner("POST", "/api/admin/trash/restore", { id: entries[0].id, destination: invalidPath })).status, 409);
  const list = await must(owner, "POST", "/api/admin/trash/list");
  assert.equal(list.entries.length, 1);
});

test("an empty knowledge tree accepts a new restore path with its image, history and restrictions", async (t) => {
  const { root, owner, client, must } = await fixture(t);
  await must(owner, "POST", "/api/admin/topic", { name: "Only topic", question: "Where is the guide?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Only topic", answerName: "Rescue guide", kind: "solution" });
  const { flag } = await must(owner, "POST", "/api/management/flags/", { name: "Private guides" });
  const source = encodeURIComponent("Only topic/Rescue guide");
  const solution = "/api/admin/solution?path=" + source;
  await must(owner, "PUT", "/api/admin/solution/flags?path=" + source, { flagNames: [flag.id] });

  const png = await require("sharp")({ create: { width: 2, height: 2, channels: 3, background: "#2867aa" } }).png().toBuffer();
  const image = "![Rescue diagram][attachment-fixture]\n\n[attachment-fixture]: <data:image/png;base64," + png.toString("base64") + ">";
  for (const title of ["Earlier revision", "Current rescue guide"]) {
    const editor = await must(owner, "GET", solution);
    await must(owner, "PUT", solution, {
      content: "# " + title + "\n\n" + image,
      expectedRevision: editor.revisionId,
      expectedDraftRevision: editor.draftRevision
    });
  }
  const before = await must(owner, "GET", "/api/admin/history?path=" + source);
  const saved = before.versions.find(({ contentPreview }) => contentPreview.includes("Earlier revision"));
  assert.ok(saved);
  const current = await must(owner, "GET", "/api/node?path=" + source);
  const oldImagePath = /src="([^"]+)"/.exec(current.solutionHtml)?.[1];
  assert.ok(oldImagePath);
  const filename = decodeURIComponent(oldImagePath.split("/").at(-1));
  const originalImage = await fs.readFile(path.join(root, "knowledge", "Only topic", "Rescue guide", filename));

  await must(owner, "POST", "/api/management/roles/", { id: "scoped_editor", name: "Scoped editor", permissions: [] });
  await must(owner, "POST", "/api/management/roles/", { id: "scoped_editor", permissions: ["content.manage"] });
  await must(owner, "POST", "/api/management/users/", { username: "scoped", role: "scoped_editor", password: PASSWORD });
  const scoped = client();
  await must(scoped, "POST", "/api/auth/login", { username: "scoped", password: PASSWORD });
  const deleted = await must(owner, "POST", "/api/admin/delete", { path: "Only topic", confirmRecursive: true });
  assert.deepEqual((await must(owner, "GET", "/api/topics")).topics, []);
  const destination = newRestorePath("Recovery", "Rescue guide", "Troubleshooting", "Diagrams");
  const recovered = "Recovery/Troubleshooting/Diagrams/Rescue guide";
  const entries = [{ id: deleted.entries[0].id, destination }];
  assert.deepEqual((await must(scoped, "POST", "/api/admin/trash/list")).entries, []);
  assert.equal((await scoped("POST", "/api/admin/trash/restore-plan", { entries })).status, 404);
  assert.equal((await scoped("POST", "/api/admin/trash/restore", entries[0])).status, 404);

  const restore = await must(owner, "POST", "/api/admin/trash/restore-plan", { entries });
  assert.equal(restore.results[0].status, "ready");
  assert.equal(restore.results[0].destination, recovered);
  assert.deepEqual((await must(owner, "GET", "/api/topics")).topics, []);
  assert.equal((await must(owner, "POST", "/api/admin/trash/list")).entries.length, 1);
  const applied = await must(owner, "POST", "/api/admin/trash/restore-bulk", { entries, planVersion: restore.planVersion });
  assert.equal(applied.results[0].status, "restored");
  const topics = await must(owner, "GET", "/api/topics");
  assert.deepEqual(topics.topics.map(({ path }) => path), ["Recovery"]);
  const restoredPath = recovered.split("/").map(encodeURIComponent).join("/");
  const topic = await must(owner, "GET", "/api/node?path=Recovery");
  assert.equal(topic.type, "node");
  assert.match(topic.question, /Question about Recovery/);
  assert.equal((await must(owner, "GET", "/api/node?path=Recovery/Troubleshooting")).type, "node");
  const restored = await must(owner, "GET", "/api/node?path=" + restoredPath);
  assert.equal(restored.type, "terminal");
  assert.match(restored.solutionHtml, /Current rescue guide/);
  assert.ok(restored.solutionHtml.includes("/api/asset/" + restoredPath + "/" + encodeURIComponent(filename)));
  assert.deepEqual(await fs.readFile(path.join(root, "knowledge", recovered, filename)), originalImage);
  await fs.access(path.join(root, "knowledge", recovered, "." + flag.id));
  const history = await must(owner, "GET", "/api/admin/history?path=" + restoredPath);
  assert.ok(history.versions.some(({ id }) => id === saved.id));
  const versionStore = JSON.parse(await fs.readFile(path.join(root, "versions.json"), "utf8"));
  assert.deepEqual(versionStore.paths[recovered].question, []);
  assert.ok(versionStore.paths[recovered].solution.find(({ id }) => id === saved.id).content.includes("/api/asset/" + restoredPath + "/"));
  assert.deepEqual((await must(owner, "POST", "/api/admin/trash/list")).entries, []);
  assert.deepEqual(await scoped("GET", "/api/node?path=" + restoredPath),
    await scoped("GET", "/api/node?path=Missing%20guide"));
  assert.equal((await scoped("GET", "/api/asset/" + restoredPath + "/" + encodeURIComponent(filename))).status, 404);
});

test("Trash plans reject overlapping and occupied paths and restore mixed destinations in bulk", async (t) => {
  const { root, owner, must } = await fixture(t);
  await must(owner, "POST", "/api/admin/topic", { name: "Source", question: "Question?" });
  for (const name of ["First", "Second"]) {
    await must(owner, "POST", "/api/admin/answer", { parentPath: "Source", answerName: name, kind: "solution" });
  }
  const firstSolution = "/api/admin/solution?path=Source/First";
  for (const content of ["First earlier text", "First current text"]) {
    const editor = await must(owner, "GET", firstSolution);
    await must(owner, "PUT", firstSolution, { content, expectedRevision: editor.revisionId, expectedDraftRevision: editor.draftRevision });
  }
  const before = await must(owner, "GET", "/api/admin/history?path=Source/First");
  const previous = before.versions.find(({ contentPreview }) => contentPreview.includes("First earlier text"));
  assert.ok(previous);
  const deleted = await must(owner, "POST", "/api/admin/delete", { path: "Source", confirmRecursive: true });
  const first = deleted.entries.find(({ originalPath }) => originalPath.endsWith("/First")).id;
  const second = deleted.entries.find(({ originalPath }) => originalPath.endsWith("/Second")).id;
  const atTopic = (id, name, answer = "Recovered") => ({ id, destination: newRestorePath(name, answer) });
  const plan = (entries) => must(owner, "POST", "/api/admin/trash/restore-plan", { entries });

  const duplicate = await plan([atTopic(first, "Shared name"), atTopic(second, "shared name", "Different answer")]);
  assert.deepEqual(duplicate.results.map(({ status }) => status), ["ready", "skipped"]);
  assert.match(duplicate.results[1].message, /already selected/);
  const entries = [atTopic(first, "Shared name"), atTopic(second, "Second")];
  const stale = await plan(entries);
  await must(owner, "POST", "/api/admin/topic", { name: "SHARED NAME", question: "Keep this original question." });
  assert.equal((await owner("POST", "/api/admin/trash/restore-bulk", { entries, planVersion: stale.planVersion })).status, 409);
  assert.equal((await owner("POST", "/api/admin/trash/restore", entries[0])).status, 409);
  assert.equal(await fs.readFile(path.join(root, "knowledge", "SHARED NAME", "question.txt"), "utf8"), "Keep this original question.\n");
  assert.equal((await must(owner, "POST", "/api/admin/trash/list")).entries.length, 2);
  for (const name of ["", "CON", "Not a folder/Child"]) {
    assert.equal((await plan([atTopic(first, name)])).results[0].status, "failed");
  }

  const versionPath = path.join(root, "versions.json");
  const history = JSON.parse(await fs.readFile(versionPath, "utf8"));
  history.paths["Reserved orphans/Older path"] = { question: [{ id: "legacy", createdAt: "2020-01-01T00:00:00.000Z", content: "Keep retained history", flagIds: [] }], solution: [] };
  await fs.writeFile(versionPath, JSON.stringify(history));
  assert.match((await plan([atTopic(first, "Reserved orphans")])).results[0].message, /name is unavailable/);

  await must(owner, "POST", "/api/admin/topic", { name: "Existing", question: "Keep this question." });
  await fs.writeFile(path.join(root, "knowledge", "Existing", "Busy"), "Keep this file");
  assert.equal((await plan([{ id: second, destination: existingRestoreQuestion("Existing", "busy") }])).results[0].status, "failed");
  const renamed = [atTopic(first, "constructor"), { id: second, destination: existingRestoreQuestion("Existing", "Second") }];
  const current = await plan(renamed);
  const restored = await must(owner, "POST", "/api/admin/trash/restore-bulk", { entries: renamed, planVersion: current.planVersion });
  assert.deepEqual(restored.results.map(({ status }) => status), ["restored", "restored"]);
  assert.deepEqual((await must(owner, "GET", "/api/topics")).topics.map(({ path }) => path).sort(),
    ["Existing", "SHARED NAME", "constructor"]);
  assert.equal(await fs.readFile(path.join(root, "knowledge", "Existing", "question.txt"), "utf8"), "Keep this question.\n");
  assert.equal(await fs.readFile(path.join(root, "knowledge", "Existing", "Busy"), "utf8"), "Keep this file");
  assert.equal((await must(owner, "GET", "/api/node?path=Existing/Second")).type, "terminal");
  const restoredHistory = await must(owner, "GET", "/api/admin/history?path=constructor/Recovered");
  assert.ok(restoredHistory.versions.some(({ id }) => id === previous.id));
  assert.ok(Object.hasOwn(JSON.parse(await fs.readFile(versionPath, "utf8")).paths, "constructor/Recovered"));
  assert.equal(JSON.parse(await fs.readFile(versionPath, "utf8")).paths["Reserved orphans/Older path"].question[0].content,
    "Keep retained history");
});

test("restore leaves no path after a failed staging attempt and recovers exactly once after commit", async (t) => {
  let interrupt;
  const { root, owner, must, stop, start } = await fixture(t, async (phase) => {
    if (phase === interrupt) {
      interrupt = null;
      throw Object.assign(new Error("Synthetic restore interruption"), { code: "ENOSPC" });
    }
  });
  await must(owner, "POST", "/api/admin/topic", { name: "Source", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Source", answerName: "Recovered", kind: "solution" });
  const deleted = await must(owner, "POST", "/api/admin/delete", { path: "Source", confirmRecursive: true });
  const id = deleted.entries[0].id;
  assert.equal((await owner("POST", "/api/admin/trash/restore", { id, destination: { kind: "top-level" } })).status, 409);
  const request = { id, destination: newRestorePath("Recovery", "Recovered", "Step two") };
  interrupt = "before-commit";
  assert.equal((await owner("POST", "/api/admin/trash/restore", request)).status, 507);
  assert.deepEqual(await fs.readdir(path.join(root, "knowledge")), ["_trash"]);
  assert.equal((await must(owner, "POST", "/api/admin/trash/list")).entries[0].id, id);
  const operation = operationId();
  interrupt = "after-step";
  assert.equal((await owner("POST", "/api/admin/trash/restore", request, operation)).status, 503);
  await stop();
  await start();
  const replay = await must(owner, "POST", "/api/admin/trash/restore", request, operation);
  assert.equal(replay.replayed, true);
  assert.equal(replay.restoredPath, "Recovery/Step two/Recovered");
  assert.equal((await must(owner, "GET", "/api/node?path=Recovery/Step%20two/Recovered")).type, "terminal");
  assert.deepEqual((await must(owner, "POST", "/api/admin/trash/list")).entries, []);
  assert.deepEqual((await fs.readdir(path.join(root, "knowledge"))).sort(), ["Recovery", "_trash"]);
});

test("legacy Trash restores one solution with an attachment while preserving independently recoverable children", async (t) => {
  const { root, owner, must } = await fixture(t);
  const legacy = path.join(root, "knowledge", "_trash", "20000101-000000", "Legacy", "Branch");
  await fs.mkdir(path.join(legacy, "Nested"), { recursive: true });
  await fs.writeFile(path.join(legacy, "solution.md"), "![Diagram](/api/asset/Legacy/Branch/chart.png)");
  await fs.writeFile(path.join(legacy, "chart.png"), "Synthetic image fixture");
  await fs.writeFile(path.join(legacy, "legacy.avif"), "Attachment from an earlier configuration");
  await fs.writeFile(path.join(legacy, "Nested", "solution.md"), "Nested solution");

  await must(owner, "POST", "/api/admin/topic", { name: "Legacy", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Legacy", answerName: "Branch", kind: "question" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Legacy/Branch", answerName: "Child", kind: "question" });
  const list = await must(owner, "POST", "/api/admin/trash/list");
  assert.deepEqual(list.entries.map(({ originalPath }) => originalPath).sort(), ["Legacy/Branch", "Legacy/Branch/Nested"]);
  const branch = list.entries.find(({ name }) => name === "Branch");
  assert.equal(branch.deletedBy, null);
  assert.match((await must(owner, "GET", "/api/admin/trash/preview?id=" + branch.id)).html, /trash\/asset/);
  await must(owner, "POST", "/api/admin/trash/restore", { id: branch.id, destination: existingRestoreQuestion("Legacy/Branch/Child", "Recovered") });
  const current = await fs.readFile(path.join(root, "knowledge", "Legacy", "Branch", "Child", "Recovered", "solution.md"), "utf8");
  assert.match(current, /\/api\/asset\/Legacy\/Branch\/Child\/Recovered\/chart.png/);
  assert.equal(await fs.readFile(path.join(root, "knowledge", "Legacy", "Branch", "Child", "Recovered", "chart.png"), "utf8"),
    "Synthetic image fixture");
  assert.equal(await fs.readFile(path.join(root, "knowledge", "Legacy", "Branch", "Child", "Recovered", "legacy.avif"), "utf8"),
    "Attachment from an earlier configuration");
  const remaining = await must(owner, "POST", "/api/admin/trash/list");
  assert.deepEqual(remaining.entries.map(({ name }) => name), ["Nested"]);
});

test("bulk Trash reports earlier commits and stops on uncertain persistence", async (t) => {
  let armed = false;
  let applied = 0;
  const { owner, must, stop, start } = await fixture(t, async (event) => {
    if (armed && event === "after-commit" && ++applied === 2) throw new Error("Synthetic persistence fault");
  });
  await must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" });
  const ids = [];
  for (const name of ["First", "Second", "Third"]) {
    await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: name, kind: "solution" });
    const deleted = await must(owner, "POST", "/api/admin/delete", { path: "Topic/" + name, confirmRecursive: true });
    ids.push(deleted.entries[0].id);
  }
  armed = true;
  const result = await owner("POST", "/api/admin/trash/purge-bulk", { ids, confirm: true });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body.results.map(({ status }) => status), ["purged", "uncertain", "skipped"]);
  await stop();
  await start();
  const remaining = await must(owner, "POST", "/api/admin/trash/list");
  assert.deepEqual(remaining.entries.map(({ name }) => name), ["Third"]);
});

test("Trash keeps restricted solution history and prevents out-of-scope restore or purge", async (t) => {
  const { owner, client, must } = await fixture(t);
  await must(owner, "POST", "/api/admin/topic", { name: "Guides", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Guides", answerName: "Article", kind: "solution" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Guides", answerName: "Destination", kind: "question" });
  const { flag } = await must(owner, "POST", "/api/management/flags/", { name: "Restricted history" });
  const article = "/api/admin/solution?path=Guides/Article";
  await must(owner, "PUT", "/api/admin/solution/flags?path=Guides/Article", { flagNames: [flag.id] });
  for (const content of ["Protected history", "Current article"]) {
    const revision = await must(owner, "GET", article);
    await must(owner, "PUT", article, {
      content, expectedRevision: revision.revisionId, expectedDraftRevision: revision.draftRevision
    });
  }
  const original = await must(owner, "GET", "/api/admin/history?path=Guides/Article");
  const protectedVersion = original.versions.find(({ contentPreview }) => contentPreview.includes("Protected history"));
  assert.ok(protectedVersion);
  await must(owner, "PUT", "/api/admin/solution/flags?path=Guides/Article", { flagNames: [] });
  await must(owner, "POST", "/api/management/roles/", { id: "scoped_editor", name: "Scoped editor", permissions: [] });
  await must(owner, "POST", "/api/management/roles/", { id: "scoped_editor", permissions: ["content.manage"] });
  await must(owner, "POST", "/api/management/users/", { username: "scoped", role: "scoped_editor", password: PASSWORD });
  const scoped = client();
  await must(scoped, "POST", "/api/auth/login", { username: "scoped", password: PASSWORD });
  const deleted = await must(owner, "POST", "/api/admin/delete", { path: "Guides/Article", confirmRecursive: true });
  const id = deleted.entries[0].id;
  const list = await must(scoped, "POST", "/api/admin/trash/list");
  assert.equal(list.entries[0].canManage, false);
  assert.match((await must(scoped, "GET", "/api/admin/trash/preview?id=" + id)).html, /Current article/);
  const restore = { id, destination: existingRestoreQuestion("Guides/Destination", "Recovered") };
  assert.equal((await scoped("POST", "/api/admin/trash/restore", restore)).status, 404);
  assert.equal((await scoped("POST", "/api/admin/trash/purge", { id, confirm: true })).status, 404);
  await must(owner, "POST", "/api/admin/trash/restore", restore);
  const retained = await must(owner, "GET", "/api/admin/history?path=Guides/Destination/Recovered");
  assert.ok(retained.versions.some(({ id }) => id === protectedVersion.id));
  const visible = await must(scoped, "GET", "/api/admin/history?path=Guides/Destination/Recovered");
  assert.ok(!visible.versions.some(({ id }) => id === protectedVersion.id));
});

test("protected reads wait during account commit, then fail closed; old session stays invalid after recovery", async (t) => {
  let pause;
  let release;
  const reached = new Promise((resolve) => { pause = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  let armed = false;
  const { root, owner, client, must, stop, start } = await fixture(t, async (phase) => {
    if (armed && phase === "after-step") {
      pause();
      await hold;
      throw Object.assign(new Error("interrupted"), { code: "ENOSPC" });
    }
  });
  const reader = client();
  const created = await must(owner, "POST", "/api/management/users/", { username: "reader", role: "user", password: PASSWORD });
  await must(reader, "POST", "/api/auth/login", { username: "reader", password: PASSWORD });
  await must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  await fs.writeFile(path.join(root, "knowledge", "Topic", "Article", "sample.png"), "fixture");
  const asset = "/api/asset/Topic/Article/sample.png";
  armed = true;
  const key = operationId();
  const applying = owner("POST", "/api/management/users/reset-password", { id: created.user.id }, key);
  await Promise.race([reached, applying.then(() => assert.fail("reset did not reach fault"))]);
  let answered = false;
  const pendingRead = reader("GET", "/api/node?path=Topic/Article").then((value) => { answered = true; return value; });
  const pendingAsset = reader("GET", asset);
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(answered, false);
  } finally {
    release();
  }
  assert.equal((await applying).status, 503);
  assert.equal((await pendingRead).status, 503);
  assert.equal((await pendingAsset).status, 503);
  const filesBefore = await fs.readdir(path.join(root, "sessions"));
  assert.ok(filesBefore.some((name) => name.endsWith(".json")));
  await stop();
  await start();
  assert.equal((await reader("GET", asset)).status, 401);
  const replay = await must(owner, "POST", "/api/management/users/reset-password", { id: created.user.id }, key);
  assert.equal(replay.credentialReissueRequired, true);
  assert.equal(replay.replayed, true);
  assert.equal(Object.hasOwn(replay, "tempPassword"), false);
});

test("interrupted flag deletion recovers definitions, references, sessions and receipt together", async (t) => {
  let marker;
  let armed = false;
  const policy = {
    async inspect() {
      return { complete: true, version: "fixture-markers-v1", targets: [
        { state: "live", private: false, authorized: true }
      ] };
    },
    async stageRemoval() {
      await removeRecord(marker);
      return true;
    }
  };
  const { root, owner, client, must, stop, start } = await fixture(t, async (phase, _record, index) => {
    if (armed && phase === "after-step" && index === 0) throw new Error("interrupted after marker removal");
  }, policy);
  const reader = client();
  const { flag } = await must(owner, "POST", "/api/management/flags/", {
    name: "Retained access", colorClass: "#555555"
  });
  const { user } = await must(owner, "POST", "/api/management/users/", {
    username: "reader", role: "user", password: PASSWORD, flagOverrides: { [flag.id]: "allow" }
  });
  await must(reader, "POST", "/api/auth/login", { username: "reader", password: PASSWORD });
  await must(owner, "POST", "/api/admin/topic", { name: "Topic", question: "Question?" });
  await must(owner, "POST", "/api/admin/answer", { parentPath: "Topic", answerName: "Article", kind: "solution" });
  await must(owner, "PUT", "/api/admin/solution/flags?path=Topic/Article", { flagNames: [flag.id] });
  marker = path.join(root, "knowledge", "Topic", "Article", "." + flag.id);

  const { version } = await must(owner, "POST", "/api/management/flags/delete-plan", { id: flag.id });
  const key = operationId();
  const input = { id: flag.id, version };
  armed = true;
  const interrupted = await owner("POST", "/api/management/flags/delete", input, key);
  assert.equal(interrupted.status, 503);
  assert.equal((await reader("GET", "/api/node?path=Topic/Article")).status, 503);
  await stop();
  await start();

  assert.equal((await reader("GET", "/api/node?path=Topic/Article")).status, 401);
  await must(owner, "POST", "/api/auth/login", { username: "owner", password: PASSWORD });
  const replay = await must(owner, "POST", "/api/management/flags/delete", input, key);
  assert.deepEqual(replay, { ok: true, replayed: true });
  await assert.rejects(fs.access(marker), { code: "ENOENT" });
  assert.deepEqual((await must(owner, "GET", "/api/management/flags/")).flags, []);
  const accounts = await must(owner, "GET", "/api/management/users/");
  assert.deepEqual(accounts.users.find(({ id }) => id === user.id).flagOverrides, {});
});
