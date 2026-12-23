const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const publishFixture = { bypass: { reason: "Publish synthetic search fixture" } };

test("reader search ranks whole topic and solution names before partial and body matches", async (t) => {
  const { owner } = await disposableApp(t);
  const title = "Router-96-Exact";
  for (const name of [title, "Zulu", "Alpha", "Router-96-Exact procedures"]) {
    await expect(owner, 200, "POST", "/api/admin/topic", { name, question: `Which guide in ${name}?` });
  }
  for (const [parentPath, answerName] of [["Zulu", title], ["Alpha", title], ["Alpha", "Network notes"]]) {
    await expect(owner, 200, "POST", "/api/admin/answer", { parentPath, answerName, kind: "solution" });
  }
  await edit(owner, "Alpha/Network notes", "PUT", `See ${title} for the cable setup.`, publishFixture);
  const search = async (query, paging = "") => (await expect(owner, 200, "GET",
    `/api/search?q=${encodeURIComponent(query)}${paging}`)).json;

  const results = (await search("router-96-exact")).results;
  assert.deepEqual(results.map(({ path, type }) => [path, type]), [
    [`Alpha/${title}`, "terminal"],
    [title, "topic"],
    [`Zulu/${title}`, "terminal"],
    ["Router-96-Exact procedures", "topic"],
    ["Alpha/Network notes", "terminal"]
  ]);
  assert.match(results.at(-1).snippet, /cable setup/);
  assert.deepEqual((await search(title, "&page=2&pageSize=2")).results, results.slice(2, 4));
  assert.deepEqual((await search(title)).results, results);
  assert.ok((await search("Router-96-Ex")).results.some(({ path, type }) => path === title && type === "topic"));
  assert.equal((await search("cabel setup")).results[0].path, "Alpha/Network notes");

  const node = (await expect(owner, 200, "GET", `/api/node?path=${title}`)).json;
  assert.equal(node.type, "node");
  assert.equal(node.question, `Which guide in ${title}?`);
  await expect(owner, 200, "POST", "/api/admin/delete", { path: title, confirmRecursive: true });
  assert.ok(!(await search(title)).results.some(({ path }) => path === title));
  assert.equal((await expect(owner, 200, "GET", `/api/node?path=${title}`)).json.type, "missing");
});

test("topic search shares reader visibility and rejects revoked sessions", async (t) => {
  const fixture = await disposableApp(t);
  const { owner, client } = fixture;
  const privateTopic = "Sequestered-Hub";
  const publicTopic = "Common options";
  const privateSolution = `${publicTopic}/Private guide`;

  for (const name of [privateTopic, publicTopic]) {
    await expect(owner, 200, "POST", "/api/admin/topic", { name, question: "Which guide?" });
  }
  await expect(owner, 200, "POST", "/api/admin/answer", {
    parentPath: publicTopic, answerName: "Private guide", kind: "solution"
  });
  await edit(owner, privateSolution, "PUT", "velvetneedle restricted body", publishFixture);
  const flagIds = [];
  for (const name of ["First grant", "Second grant"]) {
    const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name });
    flagIds.push(flag.id);
  }
  await expect(owner, 200, "POST", "/api/management/roles/", { id: "user", permissions: [], flagGrants: flagIds });
  const { json: { user } } = await expect(owner, 200, "POST", "/api/management/users/", {
    username: "reader", password, role: "user"
  });

  // The editor assigns flags to solutions. Seed inherited topic flags using
  // the same records a restored knowledge base can contain.
  await fixture.restart(async (store, config) => {
    const root = config.paths.kbRootAbsolute;
    for (const id of flagIds) await store.writeFile(path.join(root, privateTopic, "." + id), "");
    await store.writeFile(path.join(root, privateSolution, "." + flagIds[1]), "");
    await store.mkdir(path.join(root, "Orphaned directory"));
  });
  const reader = client();
  await login(reader, "reader");
  await login(owner, "owner");
  const searchPath = (query) => "/api/search?q=" + encodeURIComponent(query);
  const read = async (endpoint) => (await expect(reader, 200, "GET", endpoint)).json;
  assert.equal((await read(searchPath(privateTopic))).total, 1);
  assert.equal((await read(searchPath("velvetneedle"))).total, 1);

  await expect(owner, 200, "POST", "/api/management/users/update", {
    id: user.id, flagOverrides: { [flagIds[1]]: "deny" }
  });
  const stale = await expect(reader, 401, "GET", searchPath(privateTopic));
  assert.equal(stale.json.results, undefined);
  assert.equal(stale.json.total, undefined);
  await login(reader, "reader");
  assert.deepEqual((await read("/api/topics")).topics.map(({ path }) => path), [publicTopic]);
  for (const query of [privateTopic, "velvetneedle", "Orphaned directory"]) {
    const response = await read(searchPath(query));
    assert.equal(response.total, 0);
    assert.equal(response.totalPages, 0);
    assert.deepEqual(response.results, []);
  }
  const publicResults = (await read(searchPath(publicTopic))).results;
  assert.deepEqual(publicResults, [{
    path: publicTopic, label: publicTopic, type: "topic", snippet: "", highlightTerms: ["common options"], flags: []
  }]);
  assert.deepEqual((await read("/api/node?path=Common%20options")).answers, []);
  assert.equal((await read(`/api/node?path=${privateTopic}`)).type, "missing");
  await expect(client(), 401, "GET", searchPath(publicTopic));
});
