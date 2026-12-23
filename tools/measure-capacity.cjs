const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

const scenarios = {
  smoke: { topics: 1, branches: 2, perBranch: 4, rounds: 2, images: 1 },
  standard: { topics: 3, branches: 4, perBranch: 8, rounds: 12, images: 4 }
};
const backups = "/api/management/backups";
const roles = "/api/management/roles/";
const needle = "calibrationfixture";
const restrictedMarker = "Restricted fixture procedure";
const bypass = { reason: "Publish the synthetic capacity fixture" };
const scenario = process.argv[2] || "standard";
const shape = Object.hasOwn(scenarios, scenario) && scenarios[scenario];
const root = path.resolve(__dirname, "..");

assert.ok(shape && process.argv.length <= 3, "Usage: node tools/measure-capacity.cjs [smoke|standard]");
assert.equal(process.version, "v24.22.3");
for (const file of [".env", "config.json"]) {
  assert.ok(!existsSync(path.join(root, file)), "Use a disposable source copy without local configuration");
}
// Start the fixture and its setup subprocess without inherited app settings or credentials.
for (const key of Object.keys(process.env)) {
  if (!["PATH", "HOME", "TMPDIR", "TZ"].includes(key)) delete process.env[key];
}
process.env.TZ ||= "UTC";

const sharp = require("sharp");
const yauzl = require("yauzl");
const { articleEndpoint, disposableApp, edit, expect, login, password } = require("../tests/helpers/disposable-publication");

function milliseconds(start) {
  return Math.round((performance.now() - start) * 10) / 10;
}

function summarize(values) {
  values.sort((a, b) => a - b);
  const percentile = (p) => values[Math.ceil(values.length * p) - 1];
  if (values.length === 1) return { samples: 1, elapsedMs: values[0] };
  return { samples: values.length, p50Ms: percentile(0.50), p95Ms: percentile(0.95), maxMs: values.at(-1) };
}

async function directoryBytes(dir) {
  let bytes = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) bytes += await directoryBytes(file);
      if (entry.isFile()) bytes += (await fs.stat(file)).size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error; // A temporary file may finish its lifecycle during a sample.
    }
  }
  return bytes;
}

async function addAccount(fixture, username, role, flagOverrides) {
  const { json: { user } } = await expect(fixture.owner, 200, "POST", "/api/management/users/", { username, password, role });
  if (flagOverrides) {
    await expect(fixture.owner, 200, "POST", "/api/management/users/update", { id: user.id, flagOverrides });
  }
  const client = fixture.client();
  await login(client, username);
  return client;
}

async function seedArticles(owner, flags) {
  const articles = [];
  const answer = (parentPath, answerName, kind) =>
    expect(owner, 200, "POST", "/api/admin/answer", { parentPath, answerName, kind });
  for (let topic = 0; topic < shape.topics; topic += 1) {
    const name = "Equipment " + topic;
    await expect(owner, 200, "POST", "/api/admin/topic", { name, question: "Which component needs service?" });
    for (let branch = 0; branch < shape.branches; branch += 1) {
      const branchName = "Component " + branch;
      await answer(name, branchName, "question");
      for (let leaf = 0; leaf < shape.perBranch; leaf += 1) {
        const parent = name + "/" + branchName;
        const title = "Procedure " + leaf;
        const article = parent + "/" + title;
        await answer(parent, title, "solution");
        const scope = leaf % 4 === 2 ? flags : (leaf % 4 === 1 ? flags.slice(0, 1) : []);
        if (scope.length) await setFlags(owner, article, scope);
        const heading = scope.length ? restrictedMarker : "General fixture procedure";
        const content = "# " + heading + "\n\n" + needle + " " + article + "\n\n" +
          "Inspect the fictional assembly and document the reading in the service log.\n".repeat(24);
        await edit(owner, article, "PUT", content, { bypass });
        articles.push({ article, content, scope: scope.length });
      }
    }
  }
  return articles;
}

async function setFlags(owner, article, flagNames) {
  const view = articleEndpoint("solution/view", article);
  const { json: { revisionId } } = await expect(owner, 200, "GET", view);
  await expect(owner, 200, "PUT", articleEndpoint("solution/flags", article), {
    flagNames, expectedRevision: revisionId, bypass
  });
  const { json } = await expect(owner, 200, "GET", view);
  assert.deepEqual([...json.flagNames].sort(), [...flagNames].sort());
}

function imageForm(bytes) {
  const form = new FormData();
  form.append("image", new Blob([bytes], { type: "image/png" }), "synthetic.png");
  return form;
}

function imagePixels(size, seed) {
  const pixels = Buffer.alloc(size);
  let state = seed;
  for (let offset = 0; offset < size; offset += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    pixels.writeUInt32LE(state >>> 0, offset);
  }
  return pixels;
}

async function waitForRun(fixture, id) {
  const service = fixture.backup();
  const deadline = performance.now() + 30000;
  while (performance.now() < deadline) {
    if (!service.isRestoreTransitionActive() && service.getActiveRun()?.id !== id) {
      const run = await service.state.run(() => service.getRun(id));
      if (run && run.status !== "running") {
        assert.equal(run.status, "completed", run.errorMessage);
        return run;
      }
    }
    await delay(20);
  }
  assert.fail("Archive job did not finish within 30 seconds");
}

test("disposable synthetic capacity and maintenance", { timeout: 180000 }, async (t) => {
  let blockedDuringRestore;
  const fixture = await disposableApp(t, undefined, {
    requestTimeoutMs: 35000,
    async restoreFault(phase) {
      if (phase !== "restore-after-commit") return;
      blockedDuringRestore = await readers[2]("GET", "/api/topics");
    }
  });
  const { owner } = fixture;
  const service = fixture.backup();
  const data = service.config.paths.dataDirAbsolute;
  const metrics = {};
  const samples = {};
  const measure = async (name, operation) => {
    const start = performance.now();
    const result = await operation();
    (samples[name] ??= []).push(milliseconds(start));
    return result;
  };
  const phase = async (name, operation) => {
    const beforeBytes = await directoryBytes(data);
    let sampledPeakBytes = beforeBytes;
    const stop = new AbortController();
    const sampling = (async () => {
      while (!stop.signal.aborted) {
        await delay(50, undefined, { signal: stop.signal });
        sampledPeakBytes = Math.max(sampledPeakBytes, await directoryBytes(data));
      }
    })().catch((error) => { if (error.name !== "AbortError") throw error; });
    const start = performance.now();
    const cpuStart = process.cpuUsage();
    let result;
    try {
      result = await operation();
    } finally {
      stop.abort();
      await sampling;
    }
    const elapsedMs = milliseconds(start);
    const cpu = process.cpuUsage(cpuStart);
    const afterBytes = await directoryBytes(data);
    metrics[name] = { elapsedMs, cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      beforeBytes, afterBytes, sampledPeakBytes: Math.max(sampledPeakBytes, afterBytes),
      processHighWaterRssKiB: process.resourceUsage().maxRSS };
    return result;
  };

  const flags = [];
  for (const name of ["Workshop", "Specialist"]) {
    const { json: { flag } } = await expect(owner, 200, "POST", "/api/management/flags/", { name });
    flags.push(flag.id);
  }
  await expect(owner, 200, "POST", roles, { id: "scoped", name: "Scoped readers", permissions: [] });
  await expect(owner, 200, "POST", roles, { id: "scoped", permissions: [], flagGrants: flags });
  await expect(owner, 200, "POST", roles, { id: "author", name: "Authors", permissions: [] });
  await expect(owner, 200, "POST", roles, { id: "author", permissions: ["content.manage"] });
  const readers = await Promise.all([
    addAccount(fixture, "reader", "user"),
    addAccount(fixture, "workshop", "scoped", { [flags[1]]: "deny" }),
    addAccount(fixture, "specialist", "scoped")
  ]);
  const editors = await Promise.all([
    addAccount(fixture, "author-one", "author"),
    addAccount(fixture, "author-two", "author")
  ]);
  const articles = await phase("seedArticles", () => seedArticles(owner, flags));
  const attachmentBytes = [];
  let retainedImage;
  await phase("attachments", async () => {
    const oversized = await expect(owner, 400, "POST", articleEndpoint("solution/image-stage", articles[1].article),
      imageForm(Buffer.alloc(10 * 1024 * 1024 + 2)));
    assert.match(oversized.json.message, /maximum upload size/i);
    for (let index = 0; index < shape.images; index += 1) {
      const article = articles[index * 4 + 1];
      const width = index === 0 ? 2048 : 1024;
      const height = index === 0 ? 1024 : 768;
      // Incompressible pixels bound the workload by dimensions while exercising large PNGs.
      const png = await sharp(imagePixels(width * height * 3, index + 1), { raw: { width, height, channels: 3 } }).png().toBuffer();
      attachmentBytes.push(png.length);
      const endpoint = articleEndpoint("solution/image-stage", article.article);
      const { json: image } = await measure("stagePng" + width, () => expect(owner, 200, "POST", endpoint, imageForm(png)));
      const imageContent = "Illustrated revision\n\n![Fixture][attachment-diagram]\n\n" + article.content +
        "\n[attachment-diagram]: <" + image.reference + ">";
      await measure("publishWithImage", () => edit(owner, article.article, "PUT", imageContent, { bypass }));
      if (index === 0) {
        retainedImage = "/api/asset/" + image.filename;
        const { bytes } = await measure("readLargePng", () => expect(readers[2], 200, "GET", retainedImage));
        assert.deepEqual(bytes, png);
        await expect(readers[0], 404, "GET", retainedImage);
      }
      await edit(owner, article.article, "PUT", article.content, { bypass }); // PNG remains reachable through retained history.
    }
  });
  await measure("indexRebuild", async () => {
    const { json } = await expect(owner, 200, "POST", "/api/admin/search/index/rebuild");
    assert.equal(json.ok, true);
    const { json: status } = await expect(owner, 200, "GET", "/api/admin/search/index/status");
    assert.equal(status.solutions, articles.length);
  });
  const search = "/api/search?q=" + needle + "&pageSize=5";
  const expected = [0, 1, 2].map((level) => articles.filter(({ scope }) => scope <= level).length);
  await phase("mixed", async () => {
    const workers = readers.map(async (client, level) => {
      for (let round = 0; round < shape.rounds; round += 1) {
        const { json: topics } = await measure("topics", () => expect(client, 200, "GET", "/api/topics"));
        assert.equal(topics.solutionCount, expected[level]);
        const item = articles[(round * 13 + level) % articles.length];
        const parent = path.posix.dirname(item.article);
        const { json: question } = await measure("guidedQuestion", () => expect(client, 200, "GET", "/api/node?path=" + encodeURIComponent(parent)));
        assert.deepEqual(question.answers.map(({ path: answer }) => answer).sort(),
          articles.filter(({ article, scope }) => path.posix.dirname(article) === parent && scope <= level).map(({ article }) => article).sort());
        const { json: node } = await measure("node", () => expect(client, 200, "GET", "/api/node?path=" + encodeURIComponent(item.article)));
        assert.equal(node.type, item.scope <= level ? "terminal" : "missing");
        const { json } = await measure("search", () => expect(client, 200, "GET", search));
        assert.equal(json.total, expected[level]);
        assert.ok(json.results.every(({ path: hit }) => articles.some(({ article, scope }) => article === hit && scope <= level)));
      }
    });
    workers.push(...editors.map(async (client, index) => {
      const item = articles[index * 3];
      for (let round = 0; round < shape.rounds; round += 1) {
        await measure("editorDraft", () => edit(client, item.article, "POST", item.content + "\nDraft iteration " + round));
      }
    }));
    const settled = await Promise.allSettled(workers);
    for (const worker of settled) if (worker.status === "rejected") throw worker.reason;
  });

  await measure("roleScopeChange", async () => {
    await expect(owner, 200, "POST", roles, { id: "scoped", permissions: [], flagGrants: [] });
    await expect(readers[2], 401, "GET", search);
    await login(readers[2], "specialist");
    assert.equal((await expect(readers[2], 200, "GET", search)).json.total, expected[0]);
    await expect(owner, 200, "POST", roles, { id: "scoped", permissions: [], flagGrants: flags });
    await login(readers[2], "specialist");
    assert.equal((await expect(readers[2], 200, "GET", search)).json.total, expected[2]);
  });
  const changed = articles[1].article;
  await measure("articleScopeChangeAndHistory", async () => {
    await edit(owner, changed, "PUT", "General replacement " + needle, { bypass });
    await setFlags(owner, changed, []);
    const history = articleEndpoint("history", changed);
    const view = "/api/node?path=" + encodeURIComponent(changed);
    assert.equal((await expect(editors[0], 200, "GET", view)).json.type, "terminal");
    const restricted = (await expect(owner, 200, "GET", history)).json.versions;
    assert.ok(restricted.some(({ contentPreview }) => contentPreview.includes(restrictedMarker)));
    const filtered = (await expect(editors[0], 200, "GET", history)).json.versions;
    assert.ok(filtered.length < restricted.length);
    assert.doesNotMatch(JSON.stringify(filtered), new RegExp(restrictedMarker));
    await expect(readers[0], 404, "GET", retainedImage);
  });

  const { json: auth } = await expect(readers[0], 200, "GET", "/api/auth/me");
  const exported = await phase("scopedExport", () => readers[0]("POST", "/api/knowledge/export",
    undefined, undefined, { "X-KBN-Browser-Context": auth.browserContext }));
  assert.equal(exported.status, 200, JSON.stringify(exported.json));
  const zip = await yauzl.fromBufferPromise(exported.bytes, { lazyEntries: true });
  try {
    let markdown = 0;
    for await (const entry of zip.eachEntry()) {
      assert.ok(!/\.(?:png|jpe?g)$/i.test(entry.fileName));
      if (entry.fileName.startsWith("articles/") && entry.fileName.endsWith(".md")) markdown += 1;
    }
    assert.equal(markdown, expected[0] + 1);
  } finally {
    zip.close();
  }

  // Seed interrupted synthetic work while a real capture is admitted, then exercise the cleanup worker.
  const fence = service.options.captureFence;
  const staleCount = 35;
  service.options.captureFence = async (capture) => {
    const snapshot = await fence(capture);
    try {
      for (let index = 0; index < staleCount; index += 1) {
        await fs.mkdir(path.join(service.tmpDir, "bkp-20261222-000000-" + String(index).padStart(6, "0") + "-snapshot"));
      }
      await service.state.run(() => service.runCleanup());
      const workspaces = await fs.readdir(service.tmpDir);
      assert.equal(workspaces.length, staleCount + 1);
      const request = await owner("POST", backups + "/run", {});
      assert.equal(request.status, 400);
      const active = await expect(readers[0], 200, "GET", search);
      assert.equal(active.json.total, expected[0] + 1);
    } finally {
      service.options.captureFence = fence;
    }
    return snapshot;
  };
  const archive = await phase("backup", async () => {
    const { json } = await expect(owner, 200, "POST", backups + "/run", {});
    return waitForRun(fixture, json.runId);
  });
  const archiveBytes = (await fs.stat(path.join(service.archivesDir, archive.archiveId))).size;
  await phase("cleanup", async () => {
    await service.state.run(() => service.runCleanup());
    assert.equal((await fs.readdir(service.tmpDir)).length, staleCount - 32);
    assert.equal(service.getRuntime().cleanupPending, true);
    await service.state.run(() => service.runCleanup());
    assert.deepEqual(await fs.readdir(service.tmpDir), []);
    assert.equal(service.getRuntime().cleanupPending, false);
  });
  await expect(owner, 200, "POST", "/api/admin/topic", { name: "After Snapshot", question: "Restore must remove this" });
  const restore = await phase("restore", async () => {
    const { json } = await expect(owner, 200, "POST", backups + "/restore", {
      sourceType: "existing", archiveId: archive.archiveId, typedConfirm: "RESTORE", ownerChoice: "backup"
    });
    const run = await waitForRun(fixture, json.runId);
    assert.ok(run.safetySnapshotRunId);
    assert.equal(blockedDuringRestore?.status, 503);
    assert.match(blockedDuringRestore.json.message, /restore is in progress/i);
    return run;
  });
  await phase("restoreVerification", async () => {
    await expect(readers[2], 401, "GET", search);
    await login(readers[2], "specialist");
    const restored = await expect(readers[2], 200, "GET", "/api/topics");
    assert.ok(!restored.json.topics.some(({ path: name }) => name === "After Snapshot"));
    assert.equal(restored.json.solutionCount, expected[2]);
    await expect(readers[2], 404, "GET", retainedImage);
    await login(owner, "owner");
    await setFlags(owner, changed, flags.slice(0, 1));
    const { json: { versions, revisionId } } = await expect(owner, 200, "GET", articleEndpoint("history", changed));
    const withImage = versions.find(({ contentPreview }) => contentPreview.includes("Illustrated revision"));
    assert.ok(withImage, "Restore must preserve the restricted revision containing the image");
    const rollback = await expect(owner, 200, "POST", "/api/admin/history/rollback", {
      path: changed, versionId: withImage.id, expectedRevision: revisionId, bypass
    });
    assert.equal(rollback.json.mode, "published");
    const live = await expect(readers[2], 200, "GET", "/api/node?path=" + encodeURIComponent(changed));
    assert.equal(live.json.type, "terminal");
    assert.ok(live.json.solutionHtml.includes(retainedImage), live.json.solutionHtml);
    assert.equal((await expect(readers[2], 200, "GET", retainedImage)).bytes.length, attachmentBytes[0]);
  });

  const schedule = await phase("schedulePreview", async () => {
    const before = new Date();
    await expect(owner, 200, "POST", backups + "/settings", { scheduleEnabled: true, schedulePreset: "daily-02:00" });
    const { json: { runtime } } = await expect(owner, 200, "GET", backups + "/settings");
    assert.equal(runtime.schedulerActive, true);
    const expectedDate = new Date(before);
    expectedDate.setHours(2, 0, 0, 0);
    if (expectedDate <= before) expectedDate.setDate(expectedDate.getDate() + 1);
    assert.equal(runtime.nextRunAt, expectedDate.toISOString());
    await expect(owner, 200, "POST", backups + "/settings", { scheduleEnabled: false });
    assert.equal(service.getRuntime().schedulerActive, false);
    return { observedAt: before.toISOString(), nextRunAt: runtime.nextRunAt, timezone: process.env.TZ };
  });

  console.log(JSON.stringify({
    scenario, runtime: process.version, platform: process.platform, arch: process.arch, kernel: os.release(),
    cpu: os.cpus()[0].model, logicalCpus: os.availableParallelism(), guestMemoryBytes: os.totalmem(),
    shape, articles: articles.length, depth: 3, concurrentReaders: readers.length, concurrentEditors: editors.length,
    expectedSearchTotals: expected, attachmentBytes, archiveBytes, exportBytes: exported.bytes.length, schedule,
    backupJobMs: archive.durationMs, restoreJobMs: restore.durationMs,
    phases: metrics, timings: Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, summarize(values)]))
  }, null, 2));
});
