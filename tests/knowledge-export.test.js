const assert = require("node:assert/strict");
const disk = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const sharp = require("sharp");
const yauzl = require("yauzl");
const { marked } = require("marked");
const { formatMarkdown, parseMarkdown } = require("../server/services/export-markdown");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("./helpers/disposable-publication");

const endpoint = "/api/knowledge/export";
const bypass = { bypass: { reason: "Synthetic export fixture publication" } };

test("exported Markdown retains structure and removes inactive reference destinations", () => {
  const source = [
    "# Checks",
    "- [x] **[Read guide][guide]**",
    "  - Open the console",
    "",
    "> Record the result.",
    "",
    "| Field | Value |",
    "| :--- | ---: |",
    "| Link | [guide][guide] |",
    "",
    "[guide]: /?path=Guide",
    "[unused]: /api/private",
    "",
    '<img src="/api/asset/private.png">'
  ].join("\n");
  const { tokens } = parseMarkdown(source);
  const exported = formatMarkdown(tokens, () => "guide.md");
  const html = marked.parse(exported);
  assert.match(html, /<input checked="" disabled="" type="checkbox">/);
  assert.match(html, /<strong><a href="guide.md">Read guide<\/a><\/strong>/);
  assert.match(html, /<ul>\s*<li>Open the console<\/li>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<table>/);
  assert.doesNotMatch(html, /<img|\/api\/private|\[\w+\]:/);
});

async function context(client) {
  const { json } = await expect(client, 200, "GET", "/api/auth/me");
  return { "X-KBN-Browser-Context": json.browserContext };
}

async function download(client, status, headers) {
  const response = await client("POST", endpoint, undefined, undefined, headers);
  assert.equal(response.status, status, JSON.stringify(response.json));
  assert.match(response.headers.get("cache-control"), /private, no-store/);
  if (status !== 200) {
    assert.equal(response.headers.get("content-disposition"), null);
    assert.ok(response.json.message);
    return response;
  }
  assert.equal(response.headers.get("content-type"), "application/zip");
  assert.match(response.headers.get("content-disposition"), /kb-navigator-markdown\.zip/);
  return response;
}

async function unzip(bytes) {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true });
  const files = new Map();
  try {
    for await (const entry of zip.eachEntry()) {
      assert.match(entry.fileName, /^[a-z0-9./-]+$/i);
      assert.ok(entry.fileName.split("/").every((part) =>
        part && part !== "." && part !== ".." && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)));
      assert.ok(!files.has(entry.fileName.toLowerCase()), "case-insensitive paths must be distinct");
      const stream = await zip.openReadStreamPromise(entry);
      files.set(entry.fileName.toLowerCase(), Buffer.concat(await stream.toArray()));
    }
  } finally {
    zip.close();
  }
  return files;
}

async function publishImage(owner, article, color) {
  const image = await sharp({ create: { width: 16, height: 12, channels: 3, background: color } }).png().toBuffer();
  const form = new FormData();
  form.append("image", new Blob([image], { type: "image/png" }), "fixture.png");
  const { json: { reference, filename } } = await expect(owner, 200, "POST", articleEndpoint("upload-image", article), form);
  const markdown = "![Published diagram][attachment-test]\n\n[attachment-test]: <" + reference + ">";
  await edit(owner, article, "POST", markdown);
  await edit(owner, article, "PUT", markdown, bypass);
  return { image: (await expect(owner, 200, "GET", "/api/asset/" + filename)).bytes, filename };
}

test("exports readable published Markdown, stable links and owned images with current session authority", { timeout: 45000 }, async (t) => {
  const fixture = await disposableApp(t);
  const { owner, client } = fixture;
  const reader = client();
  const anonymous = client();
  await download(anonymous, 401);
  await download(owner, 401);
  await download(owner, 404, await context(owner));

  const topic = "Export fixtures";
  const article = topic + "/Resume - network";
  const target = topic + "/Old network article";
  const restricted = topic + "/Private billing";
  const alternateHostPath = encodeURIComponent(restricted);
  await expect(owner, 200, "POST", "/api/admin/topic", { name: topic, question: "Choose an article." });
  for (const answerName of ["Resume - network", "Old network article", "Private billing"]) {
    await expect(owner, 200, "POST", "/api/admin/answer", { parentPath: topic, answerName, kind: "solution" });
  }
  const flags = [];
  for (const name of ["Department A", "Department B"]) {
    const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name, colorClass: "#555555" });
    flags.push(flag.id);
  }
  for (const [location, flagNames] of [[article, [flags[0]]], [restricted, flags]]) {
    const { json: { revisionId } } = await expect(owner, 200, "GET", articleEndpoint("solution/view", location));
    await expect(owner, 200, "PUT", articleEndpoint("solution/flags", location), { flagNames, expectedRevision: revisionId });
  }
  const allowedImage = await publishImage(owner, article, "#345678");
  const privateImage = await publishImage(owner, restricted, "#876543");
  await edit(owner, target, "PUT", "# Offline target\n\nA readable target.", bypass);
  await edit(owner, target, "POST", "Private draft marker");
  const { json: { articleId } } = await expect(owner, 200, "GET", "/api/node?path=" + encodeURIComponent(target));
  await expect(owner, 200, "POST", "/api/admin/rename", { path: target, newName: "Resume--network" });
  const { json: { articleId: privateId } } = await expect(owner, 200, "GET", "/api/node?path=" + encodeURIComponent(restricted));

  const source = [
    "# Published instructions",
    "[Stable article][target] and [Old location](/?path=" + encodeURIComponent(target) + ").",
    "![Diagram][image]\n\n[Open diagram][image]",
    "[Private link label](/?article=" + privateId + ") and ![Private image label](/api/asset/" + privateImage.filename + ")",
    "[Alternate host restricted label](https://alternate.example/?path=" + alternateHostPath + ")",
    "[Other hostname asset](https://example.com/api/asset/" + privateImage.filename + ")",
    "[Account area](/api/accounts/directory) and [External help](https://example.com/manual).",
    "![Remote image](https://example.com/image.png)",
    "\`\`\`text\n[Literal](example)\n\`\`\`",
    "[target]: /?article=" + articleId + "#offline-target\n[image]: /api/asset/" + allowedImage.filename,
    "[unused]: /?article=" + privateId
  ].join("\n\n");
  let blobPath;
  // Seed an existing authored reference to an unrelated asset. The current
  // authoring flow already rejects creating this reference.
  await fixture.restart(async (store, config) => {
    const folder = path.join(config.paths.kbRootAbsolute, article);
    await store.writeFile(path.join(folder, "solution.md"), source);
    blobPath = await store.resolveAttachment(path.join(folder, allowedImage.filename));
  });
  await login(owner, "owner");
  await expect(owner, 200, "POST", "/api/management/roles/", { id: "user", permissions: [], flagGrants: flags });
  const { json: { user } } = await expect(owner, 200, "POST", "/api/management/users/", { username: "export-reader", role: "user", password });
  await login(reader, "export-reader");
  const beforeDenial = await context(reader);
  const broader = await unzip((await download(reader, 200, beforeDenial)).bytes);
  assert.ok([...broader.keys()].some((name) => name.endsWith("-private-billing.md")));
  await expect(owner, 200, "POST", "/api/management/users/update", {
    id: user.id, flagOverrides: { [flags[1]]: "deny" }
  });
  await download(reader, 401, beforeDenial);
  await login(reader, "export-reader");
  const readerContext = await context(reader);
  await expect(reader, 404, "GET", "/api/asset/" + privateImage.filename);
  const files = await unzip((await download(reader, 200, readerContext)).bytes);
  assert.equal(files.size, 4);
  const index = files.get("readme.md").toString("utf8");
  assert.match(index, /Resume - network/);
  assert.match(index, /Resume--network/);
  const [name, body] = [...files].find(([, contents]) => contents.toString("utf8").includes("Published instructions"));
  const markdown = body.toString("utf8");
  const allText = [...files.values()].map((contents) => contents.toString("utf8")).join("\n");
  assert.doesNotMatch(allText, /Private (?:billing|link label|image label|draft marker)|Department [AB]|api\/|export-reader|Remote image|example\.com\/image/);
  assert.doesNotMatch(allText, /Alternate host restricted label|alternate\.example/);
  assert.ok(!allText.includes(alternateHostPath));
  assert.ok(!allText.includes(privateId) && !allText.includes(privateImage.filename));
  assert.match(markdown, /\[Literal\]\(example\)/);
  const destinations = [];
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === "link" || token.type === "image") destinations.push(token.href);
  });
  assert.equal(destinations.length, 5);
  assert.ok(destinations.includes("https://example.com/manual"));
  for (const link of destinations.filter((value) => !value.startsWith("https://"))) {
    const target = path.posix.join(path.posix.dirname(name), link.split("#")[0]);
    const local = files.get(target);
    assert.ok(local, "linked file resolves offline: " + target);
    if (target.endsWith(".png")) assert.deepEqual(local, allowedImage.image);
    else assert.match(local.toString("utf8"), /^# Offline target/);
  }
  assert.match(markdown, /#offline-target/);

  const saved = await disk.readFile(blobPath);
  await disk.writeFile(blobPath, Buffer.from("interrupted"));
  try {
    const failure = await download(reader, 503, readerContext);
    assert.match(failure.json.message, /complete ZIP/);
    assert.doesNotMatch(failure.json.message, /Resume|interrupted/);
  } finally {
    await disk.writeFile(blobPath, saved);
  }

  const requester = new AbortController();
  const reading = Promise.withResolvers();
  const originalRead = disk.readFile;
  const read = t.mock.method(disk, "readFile", (filename, options) => {
    if (filename !== blobPath || !options?.signal) return originalRead(filename, options);
    reading.resolve();
    return new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  });
  try {
    const interrupted = reader("POST", endpoint, undefined, undefined, readerContext, requester.signal);
    const aborted = assert.rejects(interrupted, { name: "AbortError" });
    await reading.promise;
    requester.abort();
    await aborted;
    assert.equal((await reader("GET", "/api/auth/me", undefined, undefined, readerContext, AbortSignal.timeout(3000))).status, 200);
  } finally {
    read.mock.restore();
  }
  await download(reader, 200, readerContext);
  await login(reader, "owner");
  const switched = await download(reader, 401, readerContext);
  assert.equal(switched.headers.get("x-kbn-context-changed"), "1");
  await download(reader, 200, await context(reader));
});
