const { ApprovalService } = require("../server/services/approval-service");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const multer = require("multer");
const sharp = require("sharp");
const { createApp } = require("../server/server");
const { browserAssets, documentAssetUrls } = require("../server/browser-assets");
const { createMultipartUploadParser } = require("../server/middleware/multipart-upload");
const { sanitizeSolutionHtml } = require("../server/services/sanitize-service");
const yazl = require("yazl");

const ENV_KEYS = [
  "DATA_DIR",
  "KB_ROOT",
  "DRAFTS_DIR",
  "SESSIONS_DIR",
  "LOGS_DIR",
  "BACKUPS_DIR",
  "AUDIT_DIR",
  "FLAGS_FILE",
  "APPROVALS_FILE",
  "USER_PREFERENCES_FILE",
  "VERSIONS_FILE",
  "AUTH_MODE",
  "TRUST_PROXY",
  "SESSION_SECRET",
  "NODE_ENV",
  "BACKUP_UPLOAD_MAX_BYTES",
  "BACKUP_SCHEDULER_TICK_SECONDS"
];

test("integration harness isolates every filesystem-backed store and restores environment values", async () => {
  const originalEnv = captureEnvironment();
  const repositoryRuntimePaths = {
    AUDIT_DIR: path.resolve("data", "audit"),
    APPROVALS_FILE: path.resolve("data", "approvals.json"),
    USER_PREFERENCES_FILE: path.resolve("data", "user-preferences.json")
  };

  try {
    process.env.AUDIT_DIR = repositoryRuntimePaths.AUDIT_DIR;
    delete process.env.APPROVALS_FILE;
    process.env.USER_PREFERENCES_FILE = repositoryRuntimePaths.USER_PREFERENCES_FILE;
    const seededEnv = captureEnvironment();

    await withServer({ authMode: "optional" }, async ({ config, tempRoot }) => {
      const resolvedStorePaths = getResolvedStorePaths(config);

      for (const [storeName, storePath] of Object.entries(resolvedStorePaths)) {
        assertPathWithin(tempRoot, storePath, storeName);
        await fs.access(storePath);
      }

      assert.notEqual(config.paths.auditDirAbsolute, repositoryRuntimePaths.AUDIT_DIR);
      assert.notEqual(config.paths.approvalsFileAbsolute, repositoryRuntimePaths.APPROVALS_FILE);
      assert.notEqual(config.paths.userPreferencesFileAbsolute, repositoryRuntimePaths.USER_PREFERENCES_FILE);
    });

    assertEnvironmentEquals(seededEnv);
  } finally {
    restoreEnvironment(originalEnv);
  }
});

test("integration harness restores environment values after callback failure", async () => {
  const originalEnv = captureEnvironment();

  try {
    process.env.APPROVALS_FILE = path.resolve("data", "approvals.json");
    delete process.env.USER_PREFERENCES_FILE;
    const previousEnv = captureEnvironment();

    await assert.rejects(
      withServer({ authMode: "optional" }, async () => {
        throw new Error("intentional integration callback failure");
      }),
      /intentional integration callback failure/
    );

    assertEnvironmentEquals(previousEnv);
  } finally {
    restoreEnvironment(originalEnv);
  }
});

test("integration harness restores environment values after startup failure", async () => {
  const originalEnv = captureEnvironment();

  try {
    process.env.AUDIT_DIR = path.resolve("data", "audit");
    delete process.env.APPROVALS_FILE;
    const previousEnv = captureEnvironment();

    await assert.rejects(
      withServer({ authMode: "invalid-integration-mode" }, async () => {}),
      /auth\.mode must be 'required' or 'optional'/
    );

    assertEnvironmentEquals(previousEnv);
  } finally {
    restoreEnvironment(originalEnv);
  }
});

test("container readiness uses the configured port and rejects a stopping server", async () => {
  await withServer({ authMode: "required" }, async ({ baseUrl, beginShutdown }) => {
    const runCheck = () => promisify(execFile)(process.execPath, ["server/healthcheck.js"], {
      env: { ...process.env, PORT: new URL(baseUrl).port }
    });
    const ready = await fetch(baseUrl + "/api/ready");
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { ready: true });
    await runCheck();

    beginShutdown();
    const stopping = await fetch(baseUrl + "/api/ready");
    assert.equal(stopping.status, 503);
    assert.deepEqual(await stopping.json(), { ready: false });
    await assert.rejects(runCheck(), { code: 1 });
  });
});

test("first-visit browser dependencies are local and the runtime serves only listed vendor files", async () => {
  await withServer({ authMode: "required" }, async ({ baseUrl, config }) => {
    const page = await fetch(baseUrl);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), "img-src 'self' data:");
    const html = await page.text();
    const references = documentAssetUrls(html);
    assert.ok(references.length >= 5);
    for (const resource of references) {
      assert.match(resource, /^\/(?!\/)/);
      const response = await fetch(baseUrl + resource);
      assert.equal(response.status, 200, resource);
      await response.arrayBuffer();
    }

    const assets = browserAssets(config.paths.projectRoot);
    for (const { url, file } of assets) {
      const response = await fetch(baseUrl + url);
      assert.equal(response.status, 200, url);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await fs.readFile(file));
    }
    const iconCss = assets.find(({ url }) => url.endsWith("/bootstrap-icons.min.css"));
    const stylesheet = await fs.readFile(iconCss.file, "utf8");
    const fonts = [...stylesheet.matchAll(/url\(["']?([^\s"'()]+\.woff2?(?:\?[^\s"'()]+)?)/g)];
    assert.ok(fonts.length >= 2);
    for (const [, font] of fonts) {
      const fontUrl = new URL(font, baseUrl + iconCss.url);
      assert.equal(fontUrl.origin, baseUrl);
      assert.ok(assets.some(({ url }) => fontUrl.pathname === url));
    }
    assert.equal((await fetch(baseUrl + "/public/vendor/bootstrap/package.json")).status, 404);
  });
});

test("solution sanitizer preserves supported markup and rejects dangerous URI attributes", () => {
  const sanitized = sanitizeSolutionHtml([
    '<p style="color:#123456;text-align:center">Supported text</p>',
    '<a href="https://example.com" style="text-decoration:underline">Safe link</a>',
    '<a href="javascript:alert(1)">Unsafe link</a>',
    '<img src="data:image/png;base64,AA==" alt="inline">'
  ].join(""));

  assert.match(sanitized, /<p style="color:#123456;text-align:center">Supported text<\/p>/);
  assert.match(sanitized, /href="https:\/\/example\.com"/);
  assert.match(sanitized, /style="text-decoration:underline"/);
  assert.match(sanitized, /src="data:image\/png;base64,AA=="/);
  assert.doesNotMatch(sanitized, /javascript:/i);
  assert.match(sanitized, /<a>Unsafe link<\/a>/);
});

test("multipart parser distinguishes expected client errors from internal failures", async () => {
  const invokeParserError = async (error) => {
    const result = {
      statusCode: undefined,
      payload: undefined,
      nextErrors: []
    };
    const response = {
      status(statusCode) {
        result.statusCode = statusCode;
        return this;
      },
      json(payload) {
        result.payload = payload;
        return this;
      }
    };
    const parser = (_req, _res, done) => done(error);
    const middleware = createMultipartUploadParser(parser, {
      fileSizeMessage: "Endpoint file-size message."
    });

    const request = new (require("node:events").EventEmitter)();
    await middleware(request, response, (nextError) => {
      result.nextErrors.push(nextError);
    });
    return result;
  };

  const fieldLimit = await invokeParserError(new multer.MulterError("LIMIT_FIELD_COUNT"));
  assert.equal(fieldLimit.statusCode, 400);
  assert.equal(fieldLimit.payload.ok, false);
  assert.match(fieldLimit.payload.message, /multipart|field/i);
  assert.deepEqual(fieldLimit.nextErrors, []);

  const fileSizeLimit = await invokeParserError(new multer.MulterError("LIMIT_FILE_SIZE"));
  assert.equal(fileSizeLimit.statusCode, 400);
  assert.equal(fileSizeLimit.payload.message, "Endpoint file-size message.");
  assert.deepEqual(fileSizeLimit.nextErrors, []);

  const malformedBody = await invokeParserError(new Error("Unexpected end of form"));
  assert.equal(malformedBody.statusCode, 400);
  assert.equal(malformedBody.payload.ok, false);
  assert.deepEqual(malformedBody.nextErrors, []);

  const internalError = new Error("Internal file parser state failed");
  const internalFailure = await invokeParserError(internalError);
  assert.equal(internalFailure.statusCode, undefined);
  assert.equal(internalFailure.payload, undefined);
  assert.equal(internalFailure.nextErrors.length, 1);
  assert.equal(internalFailure.nextErrors[0], internalError);
});

test("optional auth mode: setup, auth, admin flow, and owner user flow", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, tempRoot }) => {
    let response;

    response = await request("GET", "/api/setup/status");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.needsSetup, true);

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.role, "admin");

    response = await request("GET", "/api/auth/me");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.authMode, "required");

    response = await request("GET", "/api/admin/search/index/status");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.ready, true);

    response = await request("GET", "/api/admin/tree/status");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(typeof response.json.dirty, "boolean");
    assert.equal(typeof response.json.rebuilding, "boolean");

    response = await request("POST", "/api/admin/search/index/rebuild", {
      reason: "integration-bootstrap"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/admin/topic", {
      name: "Printer",
      question: "What is the printer issue?"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/admin/tree");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/admin/tree/status");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.hasCache, true);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "Printer",
      answerName: "WiFi",
      kind: "solution"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/admin/solution?path=Printer/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const existingImageDir = path.join(tempRoot, "data", "Knowledgebase", "Printer", "WiFi");
    await fs.writeFile(path.join(existingImageDir, "old-diagram.png"), "not-a-real-image", "utf8");
    await fs.writeFile(path.join(existingImageDir, "wifi-photo.JPG"), "not-a-real-image", "utf8");
    await fs.writeFile(path.join(existingImageDir, "notes.txt"), "ignore-me", "utf8");
    await fs.writeFile(path.join(existingImageDir, "solution.md"),
      '![Diagram](/api/asset/Printer/WiFi/old-diagram.png) ![Photo](/api/asset/Printer/WiFi/wifi-photo.JPG)');

    response = await request("GET", "/api/admin/solution/images?path=Printer/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.deepEqual(
      response.json.images.map((entry) => entry.filename),
      ["old-diagram.png", "wifi-photo.JPG"]
    );

    response = await request("POST", "/api/admin/solution/images/delete", {
      path: "Printer/WiFi",
      filename: "wifi-photo.JPG"
    });
    assert.equal(response.status, 409);
    assert.equal(response.json.ok, false);
    assert.equal(await fs.readFile(path.join(existingImageDir, "wifi-photo.JPG"), "utf8"), "not-a-real-image");

    response = await request("GET", "/api/admin/solution/images?path=Printer/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.deepEqual(
      response.json.images.map((entry) => entry.filename),
      ["old-diagram.png", "wifi-photo.JPG"]
    );

    response = await request("POST", "/api/admin/solution/images/delete", {
      path: "Printer/WiFi",
      filename: "notes.txt"
    });
    assert.equal(response.status, 404);
    assert.equal(response.json.ok, false);

    response = await request("GET", "/api/admin/solution/images?path=Printer");
    assert.equal(response.status, 404);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/admin/solution/draft?path=Printer/WiFi", {
      content: "Draft body"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/admin/lock/release", {
      path: "Printer/WiFi",
      type: "solution"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/admin/rename", {
      path: "Printer",
      newName: "PrinterRenamed"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.path, "PrinterRenamed");
    assert.equal(response.json.movedDrafts, 1);
    assert.ok(response.json.movedVersionPaths >= 0);

    response = await request("GET", "/api/admin/solution?path=PrinterRenamed/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.draftExists, true);
    assert.equal(typeof response.json.publishedContent, "string");
    assert.equal(typeof response.json.draftContent, "string");
    assert.match(response.json.draftContent, /Draft body/);
    assert.equal(response.json.content, response.json.publishedContent);

    response = await request("GET", "/api/admin/solution/draft?path=PrinterRenamed/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.draftExists, true);

    response = await request("PUT", "/api/admin/solution?path=PrinterRenamed/WiFi", {
      content: '## Published'
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/node?path=PrinterRenamed/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.type, "terminal");

    response = await request("GET", "/api/public/stats");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.solutionCount, 1);

    response = await request("GET", "/api/admin/solution?path=PrinterRenamed/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/admin/solution/draft?path=PrinterRenamed/WiFi", {
      content: "Delete me"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/admin/lock/release", {
      path: "PrinterRenamed/WiFi",
      type: "solution"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const draftCountBeforeDelete = await countDraftFiles(tempRoot);
    assert.equal(draftCountBeforeDelete, 1);

    response = await request("POST", "/api/admin/delete", {
      path: "PrinterRenamed",
      confirmRecursive: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.deletedDrafts, 1);
    assert.ok(response.json.deletedVersionPaths >= 0);
    assert.ok(response.json.releasedLocks >= 0);

    const draftCountAfterDelete = await countDraftFiles(tempRoot);
    assert.equal(draftCountAfterDelete, 0);

    response = await request("GET", "/api/public/stats");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.solutionCount, 0);

    response = await request("POST", "/api/management/users/", {
      username: "alice",
      password: "Bb!23456",
      role: "admin"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/management/users/", {
      username: "bad-symbol-user",
      password: "Aa!23456\u2603",
      role: "user"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);
    assert.match(response.json.message, /unsupported symbol/i);

    response = await request("POST", "/api/management/users/", {
      username: "carol",
      password: "Cc!23456",
      role: "admin"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/management/users/update", {
      id: await userId("root"),
      role: "admin"
    });
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);
    assert.match(response.json.message, /forbidden/i);

    response = await request("POST", "/api/management/users/delete", {
      id: await userId("root"),
      confirm: true
    });
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);
    assert.match(response.json.message, /forbidden/i);

    response = await request("POST", "/api/management/users/reset-password", {
      id: await userId("alice")
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.tempPassword);

    response = await request("POST", "/api/management/users/delete", {
      id: await userId("alice"),
      confirm: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/management/users/delete", {
      id: await userId("carol"),
      confirm: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
  });
});

test("required auth mode: read endpoints require login", async () => {
  await withServer({ authMode: "required" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/auth/me");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.authMode, "required");

    response = await request("GET", "/api/topics");
    assert.equal(response.status, 401);
    assert.equal(response.json.ok, false);

    response = await request("GET", "/api/search?q=wifi");
    assert.equal(response.status, 401);
    assert.equal(response.json.ok, false);

    response = await request("GET", "/api/ui/settings");
    assert.equal(response.status, 401);
    assert.equal(response.json.ok, false);

    response = await request("GET", "/api/public/stats");
    assert.equal(response.status, 401);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.solutionCount, undefined);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/topics");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/search?q=wifi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/ui/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.uiSettings.autoContrastFlagBackground, true);
    assert.equal(response.json.uiSettings.autoContrastStrictness, 4.5);
  });
});





test("required auth mode in production mode over http: login session persists", async () => {
  await withServer({ authMode: "required", nodeEnv: "production" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/auth/me");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.username, "root");

    response = await request("GET", "/api/topics");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/ui/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
  });
});

test("ui display preferences: per-account persistence and role filtering", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request }) => {
    let response;

    response = await request("GET", "/api/ui/preferences/display");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.canManageTree, false);
    assert.equal(response.json.display.theme, "light");

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/users/", {
      username: "bob",
      password: "Bb!23456",
      role: "user"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/ui/preferences/display", {
      display: {
        theme: "black",
        treeQuestionColor: "#112233",
        treeQuestionSizePx: 18,
        treeQuestionBold: true,
        treeQuestionItalic: true,
        treeQuestionUnderline: true,
        treeSolutionColor: "#445566",
        treeSolutionSizePx: 17,
        treeSolutionBold: false,
        treeSolutionItalic: true,
        treeSolutionUnderline: false,
        showQuestionTextInTree: true,
        treeQuestionTextColor: "#778899",
        treeQuestionTextSizePx: 12,
        treeQuestionTextBold: true,
        treeQuestionTextItalic: false,
        treeQuestionTextUnderline: true,
        treeHighlightColor: "#abcdef"
      }
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.canManageTree, true);
    assert.equal(response.json.display.theme, "black");
    assert.equal(response.json.display.treeQuestionColor, "#112233");
    assert.equal(response.json.display.treeQuestionSizePx, 18);
    assert.equal(response.json.display.showQuestionTextInTree, true);
    assert.equal(response.json.display.themeProfiles.black.treeQuestionColor, "#112233");

    response = await request("POST", "/api/ui/preferences/display", {
      display: {
        theme: "light",
        treeQuestionColor: "#aa0000",
        treeHighlightColor: "#bbbbbb"
      }
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.display.theme, "light");
    assert.equal(response.json.display.treeQuestionColor, "#aa0000");

    response = await request("POST", "/api/ui/preferences/display", {
      display: {
        theme: "black"
      }
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.display.theme, "black");
    assert.equal(response.json.display.treeQuestionColor, "#112233");

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "bob",
      password: "Bb!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/ui/preferences/display", {
      display: {
        theme: "dim",
        treeQuestionColor: "#ff0000",
        treeQuestionSizePx: 20,
        showQuestionTextInTree: true
      }
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.canManageTree, false);
    assert.equal(response.json.display.theme, "dim");
    assert.equal(Object.prototype.hasOwnProperty.call(response.json.display, "treeQuestionColor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(response.json.display, "themeProfiles"), false);

    response = await request("GET", "/api/ui/preferences/display");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.canManageTree, false);
    assert.equal(response.json.display.theme, "dim");
    assert.equal(Object.prototype.hasOwnProperty.call(response.json.display, "treeQuestionColor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(response.json.display, "themeProfiles"), false);

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/ui/preferences/display");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.canManageTree, true);
    assert.equal(response.json.display.theme, "black");
    assert.equal(response.json.display.treeQuestionColor, "#112233");
    assert.equal(response.json.display.showQuestionTextInTree, true);
    assert.equal(response.json.display.themeProfiles.light.treeQuestionColor, "#aa0000");
    assert.equal(response.json.display.themeProfiles.black.treeQuestionColor, "#112233");
  });
});

test("multipart uploads authenticate before parsing and enforce bounded field contracts", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, baseUrl }) => {
    const imageEndpoint = "/api/admin/upload-image?path=Uploads%2FLeaf";
    const backupEndpoint = "/api/management/backups/restore";
    let response = await postMalformedMultipart(baseUrl, imageEndpoint);
    assert.equal(response.status, 401);

    response = await postMalformedMultipart(baseUrl, backupEndpoint);
    assert.equal(response.status, 401);

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "Uploads",
      question: "Upload question?"
    });
    assert.equal(response.status, 200);
    await createSolutionNode(request, "Uploads", "Leaf", "Upload target");

    const validPng = await sampleImage();
    const validImageForm = new FormData();
    validImageForm.append("image", new Blob([validPng], { type: "image/png" }), "valid.png");
    let uploadResponse = await fetch(`${baseUrl}${imageEndpoint}`, {
      method: "POST",
      headers: { cookie: request.getCookie() || "" },
      body: validImageForm
    });
    assert.equal(uploadResponse.status, 200);
    let uploadJson = await uploadResponse.json();
    assert.equal(uploadJson.ok, true);
    assert.match(String(uploadJson.filename || ""), /\.png$/i);

    const excessiveImageFields = new FormData();
    excessiveImageFields.append("unexpected", "value");
    excessiveImageFields.append("image", new Blob([validPng], { type: "image/png" }), "extra.png");
    uploadResponse = await fetch(`${baseUrl}${imageEndpoint}`, {
      method: "POST",
      headers: { cookie: request.getCookie() || "" },
      body: excessiveImageFields
    });
    assert.equal(uploadResponse.status, 400);
    uploadJson = await uploadResponse.json();
    assert.equal(uploadJson.ok, false);
    assert.match(uploadJson.message, /multipart|field/i);

    const excessiveBackupFields = new FormData();
    excessiveBackupFields.append("sourceType", "upload");
    excessiveBackupFields.append("typedConfirm", "RESTORE");
    excessiveBackupFields.append("unexpected", "value");
    uploadResponse = await fetch(`${baseUrl}${backupEndpoint}`, {
      method: "POST",
      headers: { cookie: request.getCookie() || "" },
      body: excessiveBackupFields
    });
    assert.equal(uploadResponse.status, 400);
    uploadJson = await uploadResponse.json();
    assert.equal(uploadJson.ok, false);
    assert.match(uploadJson.message, /multipart|field/i);

    const nestedBackupField = new FormData();
    nestedBackupField.append("sourceType[nested]", "upload");
    nestedBackupField.append("typedConfirm", "RESTORE");
    uploadResponse = await fetch(`${baseUrl}${backupEndpoint}`, {
      method: "POST",
      headers: { cookie: request.getCookie() || "" },
      body: nestedBackupField
    });
    assert.equal(uploadResponse.status, 400);
    uploadJson = await uploadResponse.json();
    assert.equal(uploadJson.ok, false);
    assert.match(uploadJson.message, /multipart|field/i);

    response = await postMalformedMultipart(baseUrl, imageEndpoint, request.getCookie());
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await postMalformedMultipart(baseUrl, backupEndpoint, request.getCookie());
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await request("GET", "/api/setup/status");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
  });
});

test("ui display preferences: legacy flat display data migrates to theme defaults", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, tempRoot }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    const prefsPath = path.join(tempRoot, "data", "user-preferences.json");
    await fs.writeFile(prefsPath, JSON.stringify({
      version: 1,
      users: {
        [await userId("root")]: {
          display: {
            theme: "dark",
            treeQuestionColor: "#112233",
            treeSolutionColor: "#445566",
            showQuestionTextInTree: true
          }
        }
      }
    }, null, 2));

    response = await request("GET", "/api/ui/preferences/display");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.canManageTree, true);
    assert.equal(response.json.display.theme, "dark");
    assert.equal(response.json.display.treeQuestionColor, "#f8f9fa");
    assert.equal(response.json.display.treeSolutionColor, "#d9f2df");
    assert.equal(response.json.display.showQuestionTextInTree, false);
    assert.equal(response.json.display.themeProfiles.dark.treeQuestionColor, "#f8f9fa");
    assert.equal(response.json.display.themeProfiles.dark.treeSolutionColor, "#d9f2df");
  });
});

test("solution search: fuzzy matching, ranking, pagination, and restricted result filtering", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "SearchLab",
      question: "Search test topic?"
    });
    assert.equal(response.status, 200);

    await createSolutionNode(request, "SearchLab", "WiFi", "Primary wireless troubleshooting path.");
    await createSolutionNode(request, "SearchLab", "OfficeWiFiSetup", "Use office profile for Wi-Fi setup.");
    await createSolutionNode(request, "SearchLab", "CableGuide", "If wifi is unstable, use a wired fallback.");
    await createSolutionNode(request, "SearchLab", "Wired", "Plug in an ethernet cable and retry.");

    for (let i = 1; i <= 26; i += 1) {
      const index = String(i).padStart(2, "0");
      const answerName = "Alpha" + index;
      await createSolutionNode(request, "SearchLab", answerName, `alpha token ${index}`);
    }

    await createSolutionNode(request, "SearchLab", "HiddenAlpha", "secretalpha confidential workflow");

    response = await request("POST", "/api/management/flags/", {
      name: ".admin_only",
      message: "Admins only",
      colorClass: "#dc3545"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("PUT", "/api/admin/solution/flags?path=SearchLab%2FHiddenAlpha", {
      flagNames: [response.json.flag.id]
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/search?q=wifi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Array.isArray(response.json.results));
    assert.equal(response.json.results[0].label, "WiFi");
    assert.equal(response.json.results[1].label, "OfficeWiFiSetup");
    const cableGuideIndex = response.json.results.findIndex((entry) => entry.label === "CableGuide");
    assert.ok(cableGuideIndex >= 2);
    assert.match(response.json.results[0].snippet, /wireless/i);

    response = await request("GET", "/api/search?q=wireless");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.results.some((entry) => entry.label === "WiFi"));

    response = await request("GET", "/api/admin/solution?path=SearchLab%2FWiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("PUT", "/api/admin/solution?path=SearchLab%2FWiFi", {
      content: "Ethernet-only fallback instructions."
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/search?q=wireless");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.results.some((entry) => entry.label === "WiFi"), false);

    response = await request("GET", "/api/search?q=wird");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.results.length >= 1);
    assert.equal(response.json.results[0].label, "Wired");

    response = await request("GET", "/api/search?q=alpha");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.pageSize, 25);
    assert.equal(response.json.results.length, 25);
    assert.ok(response.json.total >= 27);
    assert.ok(response.json.hasNextPage);

    response = await request("GET", "/api/search?q=alpha&page=2");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.page, 2);
    assert.ok(response.json.results.length >= 1);
    assert.ok(response.json.hasPrevPage);

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("GET", "/api/search?q=secretalpha");
    assert.equal(response.status, 401);
    assert.equal(response.json.total, undefined);
    assert.equal(response.json.results, undefined);
  });
});

test("owner flag settings: appearance, stable assignments, and explicit account grants", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/ui/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.uiSettings.autoContrastFlagBackground, true);
    assert.equal(response.json.uiSettings.autoContrastStrictness, 4.5);

    response = await request("POST", "/api/management/flags/settings", {
      autoContrastFlagBackground: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.uiSettings.autoContrastFlagBackground, false);
    assert.equal(response.json.uiSettings.autoContrastStrictness, 4.5);

    response = await request("GET", "/api/ui/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.uiSettings.autoContrastFlagBackground, false);
    assert.equal(response.json.uiSettings.autoContrastStrictness, 4.5);

    response = await request("POST", "/api/management/flags/settings", {
      autoContrastStrictness: 3.2
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.uiSettings.autoContrastStrictness, 3.2);

    response = await request("GET", "/api/ui/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.uiSettings.autoContrastStrictness, 3.2);

    response = await request("POST", "/api/management/flags/settings", {
      autoContrastFlagBackground: "bad"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/management/flags/settings", {
      autoContrastStrictness: "bad"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/admin/topic", {
      name: "VPN",
      question: "VPN issue?"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "VPN",
      answerName: "Reset",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/admin/solution?path=VPN/Reset");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=VPN/Reset", {
      content: "Try restarting the VPN client."
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/flags/", {
      name: ".admin_only",
      message: "Admins only",
      colorClass: "#dc3545",
      backgroundColor: "#111111",
      iconClass: "bi-shield-lock"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    const flagId = response.json.flag.id;
    assert.equal(response.json.flag.name, ".admin_only");
    assert.equal(response.json.flag.iconClass, "bi-shield-lock");
    assert.equal(response.json.flag.backgroundColor, "#111111");

    response = await request("PUT", "/api/admin/solution/flags?path=VPN/Reset", {
      flagNames: [flagId]
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/node?path=VPN/Reset");
    assert.equal(response.status, 200);
    assert.equal(response.json.type, "terminal");
    assert.equal(response.json.restricted, false);
    assert.equal(response.json.flags.length, 1);
    assert.equal(response.json.flags[0].name, ".admin_only");
    assert.equal(response.json.flags[0].iconClass, "bi-shield-lock");
    assert.equal(response.json.flags[0].backgroundColor, "#111111");

    response = await request("POST", "/api/management/users/", {
      username: "viewer",
      password: "Vv!23456",
      role: "user"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "viewer",
      password: "Vv!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/flags/settings", {
      autoContrastFlagBackground: true
    });
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    response = await request("GET", "/api/node?path=VPN/Reset");
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, (await request("GET", "/api/node?path=VPN/Missing")).json);
    assert.equal(response.json.type, "missing");

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/flags/update", {
      id: flagId,
      name: ".named_users",
      message: "Named users only",
      colorClass: "#0dcaf0",
      backgroundColor: "#1f2937",
      iconClass: "bi-person-lock"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.flag.id, flagId);
    assert.equal(response.json.flag.name, ".named_users");
    assert.equal(response.json.flag.iconClass, "bi-person-lock");
    assert.equal(response.json.flag.backgroundColor, "#1f2937");

    response = await request("POST", "/api/management/users/update", {
      id: await userId("viewer"), flagOverrides: { [flagId]: "allow" }
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/flags/", {
      name: ".bad_color",
      message: "Should fail",
      colorClass: "not-a-color"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/management/flags/", {
      name: ".bad_icon",
      message: "Should fail",
      colorClass: "#ffc107",
      iconClass: "bi-not-a-real-icon"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/management/flags/", {
      name: ".bad_bg",
      message: "Should fail",
      colorClass: "#ffc107",
      backgroundColor: "not-a-color"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "viewer",
      password: "Vv!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/node?path=VPN/Reset");
    assert.equal(response.status, 200);
    assert.equal(response.json.type, "terminal");
    assert.equal(response.json.restricted, false);
    assert.equal(response.json.flags[0].name, ".named_users");
    assert.equal(response.json.flags[0].iconClass, "bi-person-lock");
    assert.equal(response.json.flags[0].backgroundColor, "#1f2937");

    response = await request("POST", "/api/auth/logout");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/flags/delete-plan", { id: flagId });
    assert.equal(response.status, 200);
    assert.equal(response.json.counts.live, 1);
    response = await request("GET", "/api/node?path=VPN/Reset");
    assert.equal(response.json.flags[0].id, flagId);
  });
});


test("admin version history supports rollback for questions and solutions", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "HistoryTopic",
      question: "Initial question?"
    });
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/question?path=HistoryTopic", {
      question: "Updated question?"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/admin/history?path=HistoryTopic");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.nodeType, "question");
    assert.ok(Array.isArray(response.json.versions));
    assert.ok(response.json.versions.length >= 1);

    const questionHistoryCountBeforeRollback = response.json.versions.length;
    const questionVersion = response.json.versions.find((entry) =>
      String(entry.contentPreview || "").toLowerCase().includes("initial question")
    );
    assert.ok(questionVersion);

    response = await request("POST", "/api/admin/history/rollback", {
      path: "HistoryTopic",
      versionId: questionVersion.id
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.nodeType, "question");

    response = await request("GET", "/api/admin/history?path=HistoryTopic");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.versions.length, questionHistoryCountBeforeRollback + 1);
    assert.ok(response.json.versions.some((entry) => entry.id === questionVersion.id));
    assert.equal(response.json.versions[0].reason, "before-rollback");
    assert.match(response.json.versions[0].contentPreview, /Updated question/);

    response = await request("GET", "/api/admin/question?path=HistoryTopic");
    assert.equal(response.status, 200);
    assert.match(response.json.question, /Initial question\?/);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "HistoryTopic",
      answerName: "WiFi",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/admin/solution?path=HistoryTopic/WiFi");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=HistoryTopic/WiFi", {
      content: "First version"
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/admin/solution?path=HistoryTopic/WiFi");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=HistoryTopic/WiFi", {
      content: "Second version"
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/admin/history?path=HistoryTopic/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.nodeType, "solution");
    assert.ok(Array.isArray(response.json.versions));
    assert.ok(response.json.versions.length >= 1);

    const solutionHistoryCountBeforeRollback = response.json.versions.length;
    const solutionVersion = response.json.versions.find((entry) =>
      String(entry.contentPreview || "").toLowerCase().includes("first version")
    );
    assert.ok(solutionVersion);

    response = await request("POST", "/api/admin/history/rollback", {
      path: "HistoryTopic/WiFi",
      versionId: solutionVersion.id
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.nodeType, "solution");

    response = await request("GET", "/api/admin/history?path=HistoryTopic/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.versions.length, solutionHistoryCountBeforeRollback + 1);
    assert.ok(response.json.versions.some((entry) => entry.id === solutionVersion.id));
    assert.equal(response.json.versions[0].reason, "before-rollback");
    assert.match(response.json.versions[0].contentPreview, /Second version/);

    const solutionHistoryCountBeforeDelete = response.json.versions.length;
    response = await request("POST", "/api/admin/history/delete", {
      path: "HistoryTopic/WiFi",
      versionId: solutionVersion.id
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.nodeType, "solution");

    response = await request("GET", "/api/admin/history?path=HistoryTopic/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.versions.length, Math.max(0, solutionHistoryCountBeforeDelete - 1));
    assert.equal(response.json.versions.some((entry) => entry.id === solutionVersion.id), false);

    response = await request("GET", "/api/node?path=HistoryTopic/WiFi");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.type, "terminal");
    assert.match(response.json.solutionHtml, /First version/);
  });
});


test("solution approval workflow: submit, reject, approve, supersede, and flag gating", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, baseUrl, config }) => {
    const owner = request;
    const approver = createRequestClient(baseUrl);
    const submitter = createRequestClient(baseUrl);
    const scopedReader = createRequestClient(baseUrl);
    const store = new ApprovalService(config, { info() {} });
    const seedSubmission = async (username, contentMarkdown, pendingFlags = []) => store.submitOrUpdatePending({
      path: "Approvals/Case1", submittedBy: await userId(username), contentMarkdown, pendingFlags, flagIds: []
    });

    let response;

    response = await owner("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await owner("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.user.canApprove, true);

    response = await owner("GET", "/api/management/approvals/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.settings.flagEditsRequireApproval, false);

    response = await owner("POST", "/api/management/users/", {
      username: "approver1",
      password: "Bb!23456",
      role: "admin",
      canApprove: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await owner("POST", "/api/management/users/", {
      username: "editor1",
      password: "Cc!23456",
      role: "admin",
      canApprove: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await owner("POST", "/api/management/users/", {
      username: "viewer1",
      password: "Ee!23456",
      role: "user",
      canApprove: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await owner("GET", "/api/management/users/");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    const viewerUser = response.json.users.find((entry) => entry.username === "viewer1");
    assert.ok(viewerUser);
    assert.equal(viewerUser.role, "user");
    assert.equal(viewerUser.canApprove, false);

    response = await approver("POST", "/api/auth/login", {
      username: "approver1",
      password: "Bb!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.user.canApprove, true);

    response = await approver("GET", "/api/auth/me");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.canApprove, true);

    response = await submitter("POST", "/api/auth/login", {
      username: "editor1",
      password: "Cc!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.user.canApprove, true);
    assert.equal((await scopedReader("POST", "/api/auth/login", { username: "viewer1", password: "Ee!23456" })).status, 200);

    response = await owner("POST", "/api/admin/topic", {
      name: "Approvals",
      question: "What do you need?"
    });
    assert.equal(response.status, 200);

    response = await owner("POST", "/api/admin/answer", {
      parentPath: "Approvals",
      answerName: "Case1",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    await openSolutionForEdit(owner, "Approvals/Case1");
    response = await owner("PUT", "/api/admin/solution?path=Approvals%2FCase1", {
      content: "Published v1"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.mode, "published");

    response = await scopedReader("POST", "/api/admin/upload-image?path=Approvals%2FCase1", {});
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    response = await scopedReader("POST", "/api/admin/solution/images/delete", {
      path: "Approvals/Case1",
      filename: "old.png"
    });
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    const staged1 = await seedSubmission("editor1", "Pending v1");
    assert.equal(staged1.ok, true);
    const firstPendingId = staged1.submission.id;
    assert.ok(firstPendingId);

    response = await scopedReader("GET", "/api/admin/reviews/pending");
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    response = await submitter("GET", "/api/node?path=Approvals/Case1");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.type, "terminal");
    assert.match(String(response.json.solutionHtml || ""), /Published v1/);
    assert.doesNotMatch(String(response.json.solutionHtml || ""), /Pending v1/);

    const staged2 = await seedSubmission("editor1", "Pending v2");
    assert.equal(staged2.ok, true);
    assert.equal(staged2.submission.id, firstPendingId);

    const blocked = await seedSubmission("approver1", "Blocked pending");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.pendingOwner, await userId("editor1"));

    response = await approver("GET", "/api/admin/reviews/pending");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Array.isArray(response.json.submissions));
    assert.ok(response.json.submissions.some((entry) => entry.id === firstPendingId));

    response = await approver("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(firstPendingId) + "/reject", {
      reason: ""
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    response = await approver("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(firstPendingId) + "/reject", {
      reason: "Needs more detail."
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.submission.status, "rejected");

    response = await submitter("GET", "/api/admin/reviews/solution-status?path=Approvals/Case1");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.status.ownRejected.status, "rejected");
    assert.equal(response.json.status.ownRejected.reviewReason, "Needs more detail.");

    response = await submitter("GET", "/api/admin/reviews/mine?status=pending,rejected&limit=100");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.submissions.some((entry) => entry.id === firstPendingId && entry.status === "rejected"));

    response = await submitter("GET", "/api/admin/reviews/mine/" + encodeURIComponent(firstPendingId));
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.submission.id, firstPendingId);

    const staged3 = await seedSubmission("editor1", "Ready for approval");
    assert.equal(staged3.ok, true);
    const approvalId = staged3.submission.id;
    assert.ok(approvalId);
    assert.notEqual(approvalId, firstPendingId);

    response = await approver("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(approvalId) + "/approve", {});
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.submission.status, "approved");

    response = await approver("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(approvalId) + "/approve", {});
    assert.equal(response.status, 409);
    assert.equal(response.json.ok, false);
    assert.match(response.json.message, /expected pending/);

    response = await submitter("GET", "/api/node?path=Approvals/Case1");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.match(String(response.json.solutionHtml || ""), /Ready for approval/);

    const staged4 = await seedSubmission("editor1", "Withdraw me");
    assert.equal(staged4.ok, true);
    const withdrawId = staged4.submission.id;

    response = await approver("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(withdrawId) + "/withdraw", {});
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    response = await submitter("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(withdrawId) + "/withdraw", {});
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.submission.status, "withdrawn");

    const staged5 = await seedSubmission("editor1", "Will be superseded");
    assert.equal(staged5.ok, true);
    const supersedeTargetId = staged5.submission.id;

    await openSolutionForEdit(approver, "Approvals/Case1");
    response = await approver("PUT", "/api/admin/solution?path=Approvals%2FCase1", {
      content: "Approver direct publish"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.mode, "published");

    response = await approver("GET", "/api/admin/reviews/submissions/" + encodeURIComponent(supersedeTargetId));
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.submission.status, "superseded");

    response = await submitter("GET", "/api/node?path=Approvals/Case1");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.match(String(response.json.solutionHtml || ""), /Approver direct publish/);
    assert.doesNotMatch(String(response.json.solutionHtml || ""), /Will be superseded/);

    response = await owner("POST", "/api/management/flags/", {
      name: ".review",
      message: "Under review",
      colorClass: "#0d6efd",
      iconClass: "bi-eye"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const reviewFlagId = response.json.flag.id;
    response = await owner("POST", "/api/management/approvals/settings", {
      flagEditsRequireApproval: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.settings.flagEditsRequireApproval, true);

    response = await scopedReader("PUT", "/api/admin/solution/flags?path=Approvals%2FCase1", {
      flagNames: [reviewFlagId]
    });
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    const inlineImage = "data:image/png;base64," + (await sampleImage()).toString("base64");

    const flagged = await seedSubmission("editor1", "First revision", [reviewFlagId]);
    assert.equal(flagged.ok, true);
    const flaggedApprovalId = flagged.submission.id;
    const updated = await store.submitOrUpdatePending({
      path: "Approvals/Case1", submittedBy: await userId("editor1"),
      contentMarkdown: 'Approved with inline image\n\n![dot][attachment-fixture]\n\n[attachment-fixture]: <' + inlineImage + '>'
    });
    assert.equal(updated.mode, "pending-updated");
    assert.deepEqual((await store.getSubmissionById(flaggedApprovalId)).pendingFlags, [reviewFlagId]);

    response = await approver("POST", "/api/admin/reviews/submissions/" + encodeURIComponent(flaggedApprovalId) + "/approve", {});
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Number(response.json.materializedImages) >= 1);

    response = await submitter("GET", "/api/node?path=Approvals/Case1");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.match(String(response.json.solutionHtml || ""), /\/api\/asset\//);
    assert.doesNotMatch(String(response.json.solutionHtml || ""), /data:image/);
    assert.ok(Array.isArray(response.json.flags));
    assert.ok(response.json.flags.some((entry) => entry && entry.name === ".review"));

    response = await owner("POST", "/api/management/approvals/settings", {
      flagEditsRequireApproval: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.settings.flagEditsRequireApproval, false);

    response = await submitter("PUT", "/api/admin/solution/flags?path=Approvals%2FCase1", {
      flagNames: []
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await submitter("GET", "/api/node?path=Approvals/Case1");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Array.isArray(response.json.flags));
    assert.equal(response.json.flags.length, 0);
  });
});

test("admin integrity scan: reports broken local images and unreachable nodes", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, tempRoot }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "IntegrityTopic",
      question: "Where is the issue?"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "IntegrityTopic",
      answerName: "GoodSolution",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/admin/solution?path=IntegrityTopic%2FGoodSolution");
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "IntegrityDefaultQuestion",
      question: "New question"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "IntegrityDefaultSolution",
      question: "Solution defaults"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "IntegrityDefaultSolution",
      answerName: "KeepDefault",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "IntegrityTopic",
      answerName: "EmptySolution",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    // Model a broken attachment from an existing store.
    await fs.writeFile(
      path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "GoodSolution", "solution.md"),
      'Check images.\n\n![Missing](/api/asset/IntegrityTopic/GoodSolution/missing.png) ![Also missing](/api/asset/IntegrityTopic/GoodSolution/missing-local.png)'
    );

    response = await request("GET", "/api/admin/solution?path=IntegrityTopic%2FEmptySolution");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=IntegrityTopic%2FEmptySolution", {
      content: "   "
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    await fs.mkdir(path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "GoodSolution", "OrphanChild"), { recursive: true });
    await fs.writeFile(
      path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "GoodSolution", "OrphanChild", "question.txt"),
      "Should never be reachable.\n",
      "utf8"
    );

    await fs.mkdir(path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "MissingContent"), { recursive: true });

    const mixedPath = path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "MixedNode");
    await fs.mkdir(mixedPath, { recursive: true });
    await fs.writeFile(path.join(mixedPath, "question.txt"), "Mixed question\n", "utf8");
    await fs.writeFile(path.join(mixedPath, "solution.md"), "Mixed solution\n", "utf8");

    const emptyQuestionPath = path.join(tempRoot, "data", "Knowledgebase", "IntegrityEmptyQuestion");
    await fs.mkdir(emptyQuestionPath, { recursive: true });
    await fs.writeFile(path.join(emptyQuestionPath, "question.txt"), "   \n\t", "utf8");

    let caseCollisionSupported = false;
    const casePathA = path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "CaseNode");
    const casePathB = path.join(tempRoot, "data", "Knowledgebase", "IntegrityTopic", "casenode");
    await fs.mkdir(casePathA, { recursive: true });
    await fs.writeFile(path.join(casePathA, "question.txt"), "Case A\n", "utf8");
    try {
      await fs.mkdir(casePathB, { recursive: false });
      await fs.writeFile(path.join(casePathB, "question.txt"), "Case B\n", "utf8");
      caseCollisionSupported = true;
    } catch (error) {
      if (!error || !["EEXIST", "EPERM", "EACCES"].includes(error.code)) {
        throw error;
      }
    }

    const waitForLiveIntegrity = async (predicate, failureMessage) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < 5000) {
        const liveResponse = await request("GET", "/api/admin/integrity/scan?force=false");
        assert.equal(liveResponse.status, 200);
        assert.equal(liveResponse.json.ok, true);
        if (predicate(liveResponse.json)) {
          return liveResponse.json;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail(failureMessage || "Timed out waiting for live integrity update.");
      return null;
    };

    response = await request("GET", "/api/admin/integrity/scan?force=true");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    assert.ok(response.json.summary.brokenImageRefs >= 2);
    assert.ok(response.json.summary.unreachableNodes >= 2);
    assert.ok(response.json.summary.defaultQuestionTextNodes >= 1);
    assert.ok(response.json.summary.questionNodesWithoutAnswers >= 1);
    assert.ok(response.json.summary.defaultSolutionContentNodes >= 1);
    assert.ok(response.json.summary.mixedContentNodes >= 1);
    assert.ok(response.json.summary.emptyQuestionNodes >= 1);
    assert.ok(response.json.summary.emptySolutionNodes >= 1);
    assert.equal(typeof response.json.summary.caseCollisionNodes, "number");

    const brokenByPath = (response.json.brokenImages || []).filter((entry) => entry.path === "IntegrityTopic/GoodSolution");
    assert.ok(brokenByPath.length >= 2);

    const defaultQuestions = (response.json.defaultQuestionNodes || []).map((entry) => entry.path);
    assert.ok(defaultQuestions.includes("IntegrityDefaultQuestion"));

    const noAnswerNodes = (response.json.noAnswerNodes || []).map((entry) => entry.path);
    assert.ok(noAnswerNodes.includes("IntegrityDefaultQuestion"));

    const mixedNodes = (response.json.mixedContentNodes || []).map((entry) => entry.path);
    assert.ok(mixedNodes.includes("IntegrityTopic/MixedNode"));

    const emptyQuestionNodes = (response.json.emptyQuestionNodes || []).map((entry) => entry.path);
    assert.ok(emptyQuestionNodes.includes("IntegrityEmptyQuestion"));

    const emptySolutionNodes = (response.json.emptySolutionNodes || []).map((entry) => entry.path);
    assert.ok(emptySolutionNodes.includes("IntegrityTopic/EmptySolution"));

    const unreachablePaths = new Set((response.json.unreachableNodes || []).map((entry) => entry.path));
    assert.equal(unreachablePaths.has("IntegrityTopic/GoodSolution/OrphanChild"), true);
    assert.equal(unreachablePaths.has("IntegrityTopic/MissingContent"), true);

    const issueMap = response.json.issuesByPath || {};
    assert.ok(issueMap["IntegrityTopic/GoodSolution"]);
    assert.ok(Number(issueMap["IntegrityTopic/GoodSolution"].brokenImageCount || 0) >= 2);
    assert.equal(Boolean(issueMap["IntegrityDefaultQuestion"] && issueMap["IntegrityDefaultQuestion"].defaultQuestion), true);
    assert.equal(Boolean(issueMap["IntegrityDefaultQuestion"] && issueMap["IntegrityDefaultQuestion"].noAnswers), true);
    assert.equal(Boolean(issueMap["IntegrityDefaultSolution/KeepDefault"] && issueMap["IntegrityDefaultSolution/KeepDefault"].defaultSolution), true);
    assert.equal(Boolean(issueMap["IntegrityTopic/MixedNode"] && issueMap["IntegrityTopic/MixedNode"].mixedContent), true);
    assert.equal(Boolean(issueMap["IntegrityEmptyQuestion"] && issueMap["IntegrityEmptyQuestion"].emptyQuestion), true);
    assert.equal(Boolean(issueMap["IntegrityTopic/EmptySolution"] && issueMap["IntegrityTopic/EmptySolution"].emptySolution), true);

    if (caseCollisionSupported) {
      assert.ok(response.json.summary.caseCollisionNodes >= 2);
      const caseNodes = new Set((response.json.caseCollisionNodes || []).map((entry) => entry.path));
      assert.equal(caseNodes.has("IntegrityTopic/CaseNode"), true);
      assert.equal(caseNodes.has("IntegrityTopic/casenode"), true);
      assert.ok(Array.isArray(issueMap["IntegrityTopic/CaseNode"].caseCollisionSiblings));
      assert.ok(Array.isArray(issueMap["IntegrityTopic/casenode"].caseCollisionSiblings));
    }

    assert.ok(Array.isArray(response.json.historyRows));
    const historyRowsFirstScan = response.json.historyRows;
    const firstScanPaths = new Set(historyRowsFirstScan.map((entry) => String(entry.path || "")));
    assert.equal(firstScanPaths.size, historyRowsFirstScan.length);
    assert.ok(historyRowsFirstScan.length > 0);

    const foundAtByPathFirstScan = Object.fromEntries(
      historyRowsFirstScan.map((entry) => [String(entry.path || ""), String(entry.foundAt || "")])
    );

    response = await request("GET", "/api/admin/integrity/scan?force=true");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Array.isArray(response.json.historyRows));
    assert.equal(response.json.historyRows.length, historyRowsFirstScan.length);
    response.json.historyRows.forEach((entry) => {
      const pathKey = String(entry.path || "");
      assert.equal(String(entry.foundAt || ""), String(foundAtByPathFirstScan[pathKey] || ""));
    });

    response = await request("PUT", "/api/admin/question?path=IntegrityDefaultQuestion", {
      question: "Updated question text"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const liveAfterQuestionUpdate = await waitForLiveIntegrity(
      (scan) => !Boolean(scan.issuesByPath
        && scan.issuesByPath["IntegrityDefaultQuestion"]
        && scan.issuesByPath["IntegrityDefaultQuestion"].defaultQuestion),
      "Expected default-question issue to clear from live integrity snapshot."
    );

    assert.ok(Array.isArray(liveAfterQuestionUpdate.historyRows));

    const defaultQuestionHistoryRow = liveAfterQuestionUpdate.historyRows.find((entry) => entry.path === "IntegrityDefaultQuestion");
    assert.ok(defaultQuestionHistoryRow);
    assert.notEqual(
      String(defaultQuestionHistoryRow.foundAt || ""),
      String(foundAtByPathFirstScan["IntegrityDefaultQuestion"] || "")
    );

    response = await request("POST", "/api/admin/answer", {
      parentPath: "IntegrityDefaultQuestion",
      answerName: "NowHasAnswer",
      kind: "solution"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const liveAfterAnswerCreate = await waitForLiveIntegrity(
      (scan) => !Boolean(scan.issuesByPath && scan.issuesByPath["IntegrityDefaultQuestion"]),
      "Expected IntegrityDefaultQuestion to be removed after adding an answer."
    );
    assert.ok(Array.isArray(liveAfterAnswerCreate.historyRows));
    assert.equal(liveAfterAnswerCreate.historyRows.some((entry) => entry.path === "IntegrityDefaultQuestion"), false);

    response = await request("DELETE", "/api/admin/integrity/history");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Number(response.json.clearedCount || 0) > 0);
    assert.ok(Array.isArray(response.json.historyRows));
    assert.equal(response.json.historyRows.length, 0);
    assert.equal(response.json.summary, null);
    assert.equal(response.json.generatedAt, "");

    response = await request("GET", "/api/admin/integrity/scan?force=false");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.summary, null);
    assert.equal(response.json.generatedAt, "");
    assert.ok(Array.isArray(response.json.historyRows));
    assert.equal(response.json.historyRows.length, 0);

    const historyFilePath = path.join(tempRoot, "data", "integrity-history.json");
    const historyFileRaw = await fs.readFile(historyFilePath, "utf8");
    const historyDoc = JSON.parse(historyFileRaw);
    const persistedRows = Array.isArray(historyDoc && historyDoc.rows) ? historyDoc.rows : [];
    assert.equal(persistedRows.length, 0);

    response = await request("GET", "/api/admin/integrity/scan?force=true");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(Array.isArray(response.json.historyRows));
    assert.ok(response.json.historyRows.length > 0);
  });
});


test("admin batch delete/convert, question move, and trash bulk restore/purge", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "Source",
      question: "Source question?"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "Destination",
      question: "Destination question?"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "Source",
      answerName: "MoveMe",
      kind: "question"
    });
    assert.equal(response.status, 200);

    await createSolutionNode(request, "Source/MoveMe", "Leaf", "Leaf solution");

    response = await request("POST", "/api/admin/move-question", {
      sourcePath: "Source/MoveMe",
      destinationParentPath: "Destination"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.path, "Destination/MoveMe");

    response = await request("GET", "/api/node?path=Destination%2FMoveMe%2FLeaf");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.type, "terminal");

    response = await request("POST", "/api/admin/batch-convert", {
      mode: "solution-to-question",
      paths: ["Destination/MoveMe/Leaf"],
      questionText: "Converted question"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.convertedCount, 1);

    response = await request("GET", "/api/node?path=Destination%2FMoveMe%2FLeaf");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.type, "node");

    response = await request("POST", "/api/admin/batch-convert", {
      mode: "question-to-solution",
      paths: ["Destination/MoveMe/Leaf"]
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.convertedCount, 1);

    response = await request("GET", "/api/node?path=Destination%2FMoveMe%2FLeaf");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.type, "terminal");

    response = await request("POST", "/api/admin/answer", {
      parentPath: "Source",
      answerName: "DeleteMe",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/batch-delete", {
      items: [
        { type: "solution", path: "Source/DeleteMe" },
        { type: "question", path: "Destination/MoveMe" }
      ]
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.deletedCount, 2);

    const deleteResults = Array.isArray(response.json.results) ? response.json.results : [];
    const deletedSolution = deleteResults.find((entry) => entry.path === "Source/DeleteMe" && entry.status === "deleted");
    const deletedQuestion = deleteResults.find((entry) => entry.path === "Destination/MoveMe" && entry.status === "deleted");
    assert.ok(deletedSolution && deletedSolution.trashPath);
    assert.ok(deletedQuestion && deletedQuestion.trashPath);

    response = await request("POST", "/api/admin/answer", {
      parentPath: "Source",
      answerName: "DeleteMe",
      kind: "solution"
    });
    assert.equal(response.status, 200);

    const sourceId = deletedSolution.entries[0].id;
    const branchId = deletedQuestion.entries[0].id;
    response = await request("POST", "/api/admin/trash/list");
    assert.deepEqual(response.json.entries.map(({ originalPath }) => originalPath).sort(),
      ["Destination/MoveMe/Leaf", "Source/DeleteMe"]);
    const collision = await request("POST", "/api/admin/trash/restore-plan", {
      entries: [{ id: sourceId, destination: { kind: "existing-question", path: "Source/DeleteMe", answerName: "Recovered" } }]
    });
    assert.equal(collision.json.results[0].status, "failed");
    response = await request("POST", "/api/admin/answer", { parentPath: "Source", answerName: "Restore here", kind: "question" });
    assert.equal(response.status, 200);
    const entries = [
      { id: sourceId, destination: { kind: "existing-question", path: "Source/Restore here", answerName: "Recovered" } },
      { id: branchId, destination: { kind: "existing-question", path: "Source/Restore here", answerName: "Recovered" } }
    ];
    const plan = await request("POST", "/api/admin/trash/restore-plan", { entries });
    assert.deepEqual(plan.json.results.map(({ status }) => status), ["ready", "skipped"]);
    const explicitSkip = await request("POST", "/api/admin/trash/restore-plan", {
      entries: [entries[0], { id: branchId, destination: "", skip: true }]
    });
    assert.deepEqual(explicitSkip.json.results.map(({ status }) => status), ["ready", "skipped"]);
    response = await request("POST", "/api/admin/trash/restore-bulk", { entries, planVersion: plan.json.planVersion });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.deepEqual(response.json.results.map(({ status }) => status), ["restored", "skipped"]);

    response = await request("POST", "/api/admin/trash/purge-bulk", {
      ids: [branchId],
      confirm: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.results[0].status, "purged");


  });
});
test("owner backups: manual run, restore, and access control", async () => {
  await withServer({ authMode: "optional" }, async ({ request, backupService, config, baseUrl }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "BackupTopic",
      question: "Backup question?"
    });
    assert.equal(response.status, 200);

    await createSolutionNode(request, "BackupTopic", "Original", "Version A");
    const imageForm = new FormData();
    imageForm.append("image", new Blob([await sampleImage()], { type: "image/png" }), "archive.png");
    const stagedImage = await fetch(baseUrl + "/api/admin/solution/image-stage?path=BackupTopic/Original", {
      method: "POST", headers: { cookie: request.getCookie() }, body: imageForm
    });
    assert.equal(stagedImage.status, 200);
    const imageRef = (await stagedImage.json()).reference;
    const imageMarkdown = "![Backed-up image][attachment-backup]\n\n[attachment-backup]: <" + imageRef + ">";
    const keyPath = path.join(config.paths.dataDirAbsolute, "staged-image-key");

    response = await request("GET", "/api/management/backups/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.settings.scope, "data+config");

    response = await request("POST", "/api/management/backups/settings", {
      scheduleEnabled: true,
      schedulePreset: "daily-02:00",
      retentionMode: "count+age",
      keepLast: 14,
      maxAgeDays: 30,
      includeConfig: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.settings.scheduleEnabled, true);
    assert.equal(typeof response.json.runtime.nextRunAt, "string");

    response = await request("POST", "/api/management/backups/run", { label: "integration-backup" });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const backupRunId = response.json.runId;
    const backupRun = await waitForBackupRunComplete(request, backupRunId);
    assert.equal(backupRun.status, "completed");
    assert.ok(backupRun.archiveId);
    await fs.writeFile(keyPath, Buffer.alloc(32, 13));
    const previewPath = "/api/admin/solution/preview?path=BackupTopic/Original";
    assert.equal((await request("POST", previewPath, { content: imageMarkdown })).status, 400);

    response = await request("GET", "/api/admin/solution?path=BackupTopic/Original");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=BackupTopic/Original", {
      content: "Version B"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/backups/restore", {
      sourceType: "existing",
      archiveId: backupRun.archiveId,
      typedConfirm: "NOPE"
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);

    const applyRestore = backupService.options.runRestoreWrite;
    const readBackupSettings = backupService.getSettings;
    let preparationEntered;
    let finishPreparation;
    const preparing = new Promise((resolve) => { preparationEntered = resolve; });
    const preparationRelease = new Promise((resolve) => { finishPreparation = resolve; });
    backupService.getSettings = async function () {
      this.getSettings = readBackupSettings;
      preparationEntered();
      await preparationRelease;
      return readBackupSettings.call(this);
    };
    let entered;
    let resume;
    const applyEntered = new Promise((resolve) => { entered = resolve; });
    const applyRelease = new Promise((resolve) => { resume = resolve; });
    backupService.options.runRestoreWrite = async (task) => {
      entered();
      await applyRelease;
      return applyRestore(task);
    };
    try {
      const start = request("POST", "/api/management/backups/restore", {
        sourceType: "existing",
        archiveId: backupRun.archiveId,
        typedConfirm: "RESTORE"
      });
      let preparationTimer;
      try {
        await Promise.race([preparing, new Promise((_, reject) => {
          preparationTimer = setTimeout(() => reject(new Error("Restore did not enter preparation")), 5000);
        })]);
        assert.equal((await request("GET", "/api/ready")).status, 503);
        assert.equal((await backupService.startManualBackup({}, "fixture")).ok, false);
      } finally {
        clearTimeout(preparationTimer);
        finishPreparation();
      }
      response = await start;
      assert.equal(response.status, 200);
      assert.equal(response.json.ok, true);
      let timer;
      try {
        await Promise.race([applyEntered, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Restore did not enter apply")), 5000);
        })]);
      } finally {
        clearTimeout(timer);
      }
      assert.deepEqual((await request("GET", "/api/ready")).json, { ready: false });
      assert.equal((await request("GET", "/api/node?path=BackupTopic/Original")).status, 503);
      assert.equal((await request("GET", `/api/management/backups/runs/${response.json.runId}`)).status, 200);
    } finally {
      backupService.getSettings = readBackupSettings;
      resume();
      backupService.options.runRestoreWrite = applyRestore;
    }

    const restoreRunId = response.json.runId;
    const restoreRun = await waitForBackupRunComplete(request, restoreRunId, 24000, true);
    assert.equal(restoreRun.status, "completed");
    assert.ok(restoreRun.safetySnapshotRunId);
    assert.deepEqual(await fs.readdir(config.paths.draftsDirAbsolute), []);
    if (process.platform !== "win32") assert.equal((await fs.stat(keyPath)).mode & 0o777, 0o600);
    response = await request("POST", previewPath, { content: imageMarkdown });
    assert.equal(response.status, 200);
    assert.match(response.json.html, /alt="Backed-up image"/);

    response = await request("GET", "/api/node?path=BackupTopic/Original");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.match(response.json.solutionHtml, /Version A/);

    response = await request("POST", "/api/management/users/", {
      username: "alice",
      password: "Bb!23456",
      role: "admin"
    });
    assert.equal(response.status, 200);

    await request("POST", "/api/auth/logout", {});

    response = await request("POST", "/api/auth/login", {
      username: "alice",
      password: "Bb!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("GET", "/api/management/backups/settings");
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);
  });
});


test("owner backups: retention count-only prunes older manual archives", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "RetentionTopic",
      question: "Retention question?"
    });
    assert.equal(response.status, 200);

    await createSolutionNode(request, "RetentionTopic", "Leaf", "Retention A");

    response = await request("POST", "/api/management/backups/settings", {
      scheduleEnabled: false,
      schedulePreset: "daily-02:00",
      retentionMode: "count-only",
      keepLast: 1,
      maxAgeDays: 3650,
      includeConfig: true
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/backups/run", { label: "retention-1" });
    assert.equal(response.status, 200);
    const firstRun = await waitForBackupRunComplete(request, response.json.runId);
    assert.equal(firstRun.status, "completed");
    response = await request("GET", "/api/admin/solution?path=RetentionTopic/Leaf");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=RetentionTopic/Leaf", { content: "Retention B" });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/management/backups/run", { label: "retention-2" });
    assert.equal(response.status, 200);
    const secondRun = await waitForBackupRunComplete(request, response.json.runId);
    assert.equal(secondRun.status, "completed");

    response = await request("GET", "/api/management/backups/runs?limit=50");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    const keptManualBackups = response.json.runs.filter((run) => (
      run
      && run.type === "backup"
      && run.trigger === "manual"
      && run.status === "completed"
    ));

    assert.equal(keptManualBackups.length, 1);
    assert.equal(keptManualBackups[0].id, secondRun.id);

    response = await request("GET", `/api/management/backups/download/${encodeURIComponent(firstRun.archiveId)}?confirmSensitive=true`);
    assert.equal(response.status, 404);
  });
});

test("owner backups: concurrency guard, SSE stream, and upload restore validation", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, baseUrl }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "UploadTopic",
      question: "Upload question?"
    });
    assert.equal(response.status, 200);

    await createSolutionNode(request, "UploadTopic", "Leaf", "Upload A");

    response = await request("POST", "/api/management/backups/run", { label: "upload-base" });
    assert.equal(response.status, 200);
    const runId = response.json.runId;

    const concurrent = await request("POST", "/api/management/backups/run", { label: "concurrent" });
    assert.equal(concurrent.status, 400);
    assert.equal(concurrent.json.ok, false);

    const ssePromise = fetch(`${baseUrl}/api/management/backups/runs/${encodeURIComponent(runId)}/stream`, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        cookie: request.getCookie() || ""
      }
    }).then(async (res) => {
      assert.equal(res.status, 200);
      return res.text();
    });

    const baseRun = await waitForBackupRunComplete(request, runId);
    assert.equal(baseRun.status, "completed");
    assert.ok(baseRun.archiveId);

    const sseText = await ssePromise;
    assert.match(sseText, /event: snapshot/);
    assert.match(sseText, /event: complete/);

    const downloadRes = await fetch(`${baseUrl}/api/management/backups/download/${encodeURIComponent(baseRun.archiveId)}?confirmSensitive=true`, {
      method: "GET",
      headers: {
        cookie: request.getCookie() || ""
      }
    });
    assert.equal(downloadRes.status, 200);
    const downloadBytes = Buffer.from(await downloadRes.arrayBuffer());
    response = await request("GET", "/api/admin/solution?path=UploadTopic/Leaf");
    assert.equal(response.status, 200);

    response = await request("PUT", "/api/admin/solution?path=UploadTopic/Leaf", {
      content: "Upload B"
    });
    assert.equal(response.status, 200);

    const uploadForm = new FormData();
    uploadForm.append("sourceType", "upload");
    uploadForm.append("typedConfirm", "RESTORE");
    uploadForm.append("archive", new Blob([downloadBytes], { type: "application/zip" }), "backup.zip");

    const uploadRestoreRes = await fetch(`${baseUrl}/api/management/backups/restore`, {
      method: "POST",
      headers: {
        cookie: request.getCookie() || ""
      },
      body: uploadForm
    });
    assert.equal(uploadRestoreRes.status, 200);
    const uploadRestoreJson = await uploadRestoreRes.json();
    assert.equal(uploadRestoreJson.ok, true);

    const uploadRestoreRun = await waitForBackupRunComplete(request, uploadRestoreJson.runId, 25000, true);
    assert.equal(uploadRestoreRun.status, "completed");

    response = await request("GET", "/api/node?path=UploadTopic/Leaf");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.match(response.json.solutionHtml, /Upload A/);

    const maliciousArchive = await createZipBuffer([
      { name: "manifest.json", content: JSON.stringify({ schemaVersion: 1 }) },
      { name: "notes.txt", content: "missing required restore paths" }
    ]);

    const badForm = new FormData();
    badForm.append("sourceType", "upload");
    badForm.append("typedConfirm", "RESTORE");
    badForm.append("archive", new Blob([maliciousArchive], { type: "application/zip" }), "malicious.zip");

    const badRestoreRes = await fetch(`${baseUrl}/api/management/backups/restore`, {
      method: "POST",
      headers: {
        cookie: request.getCookie() || ""
      },
      body: badForm
    });
    assert.equal(badRestoreRes.status, 200);
    const badRestoreJson = await badRestoreRes.json();
    assert.equal(badRestoreJson.ok, true);

    const badRun = await waitForBackupRunComplete(request, badRestoreJson.runId, 25000);
    assert.equal(badRun.status, "failed");
    assert.match(String(badRun.errorMessage || ""), /manifest|knowledgebase|data|restore/i);

    const malformedZipForm = new FormData();
    malformedZipForm.append("sourceType", "upload");
    malformedZipForm.append("typedConfirm", "RESTORE");
    malformedZipForm.append(
      "archive",
      new Blob([Buffer.from("not-a-valid-zip")], { type: "application/zip" }),
      "malformed.zip"
    );

    const malformedZipResponse = await fetch(`${baseUrl}/api/management/backups/restore`, {
      method: "POST",
      headers: {
        cookie: request.getCookie() || ""
      },
      body: malformedZipForm
    });
    assert.equal(malformedZipResponse.status, 200);
    const malformedZipJson = await malformedZipResponse.json();
    assert.equal(malformedZipJson.ok, true);

    const malformedZipRun = await waitForBackupRunComplete(request, malformedZipJson.runId, 25000);
    assert.equal(malformedZipRun.status, "failed");
    assert.match(String(malformedZipRun.errorMessage || ""), /zip|archive|central directory|invalid/i);
  });
});


test("owner backups: scheduled run executes when due", async () => {
  await withServer({ authMode: "optional", backupSchedulerTickSeconds: 1 }, async ({ userId, request, backupService }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "ScheduledTopic",
      question: "Scheduled question?"
    });
    assert.equal(response.status, 200);
    await createSolutionNode(request, "ScheduledTopic", "Leaf", "Scheduled");

    response = await request("POST", "/api/management/backups/settings", {
      scheduleEnabled: true,
      schedulePreset: "hourly",
      retentionMode: "count-only",
      keepLast: 5,
      maxAgeDays: 3650,
      includeConfig: true
    });
    assert.equal(response.status, 200);

    backupService.nextRunAt = new Date(Date.now() - 1500).toISOString();

    const deadline = Date.now() + 12000;
    let scheduledRun = null;
    while (Date.now() < deadline) {
      const runsResponse = await request("GET", "/api/management/backups/runs?limit=50");
      assert.equal(runsResponse.status, 200);
      const runs = Array.isArray(runsResponse.json.runs) ? runsResponse.json.runs : [];
      scheduledRun = runs.find((run) => run && run.trigger === "scheduled");
      if (scheduledRun && scheduledRun.status !== "running") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    assert.ok(scheduledRun);
    assert.equal(scheduledRun.status, "completed");
  });
});

test("owner backups: oversize upload is rejected", async () => {
  await withServer({ authMode: "optional", backupUploadMaxBytes: 128 }, async ({ userId, request, baseUrl }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    const largeBuffer = Buffer.alloc(4096, 65);
    const form = new FormData();
    form.append("sourceType", "upload");
    form.append("typedConfirm", "RESTORE");
    form.append("archive", new Blob([largeBuffer], { type: "application/zip" }), "too-large.zip");

    const uploadRes = await fetch(`${baseUrl}/api/management/backups/restore`, {
      method: "POST",
      headers: {
        cookie: request.getCookie() || ""
      },
      body: form
    });

    assert.equal(uploadRes.status, 400);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.ok, false);
    assert.match(String(uploadJson.message || ""), /size limit/i);
  });
});


test("audit log access and retention: permissions, events, csv export, and pruning", async () => {
  await withServer({ authMode: "optional" }, async ({ userId, request, auditService }) => {
    let response;

    response = await request("POST", "/api/setup/owner", {
      username: "root",
      password: "Aa!23456",
      confirmPassword: "Aa!23456"
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/auth/me");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.canViewAudit, true);

    response = await request("POST", "/api/management/users/", {
      username: "alice",
      password: "Bb!23456",
      role: "admin"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/management/users/", {
      username: "bob",
      password: "Cc!23456",
      role: "user",
      canViewAudit: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("GET", "/api/management/users/");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    const bobRecord = response.json.users.find((entry) => entry.username === "bob");
    assert.ok(bobRecord);
    assert.equal(bobRecord.role, "user");
    assert.equal(bobRecord.canViewAudit, false);

    await request("POST", "/api/auth/logout", {});

    response = await request("POST", "/api/auth/login", {
      username: "alice",
      password: "Bb!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.canViewAudit, false);

    response = await request("GET", "/api/admin/audit/events");
    assert.equal(response.status, 403);
    assert.equal(response.json.ok, false);

    response = await request("POST", "/api/management/audit/settings", {
      retentionDays: 30
    });
    assert.equal(response.status, 403);

    await request("POST", "/api/auth/logout", {});

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    response = await request("POST", "/api/admin/topic", {
      name: "AuditTopic",
      question: "Audit question?"
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    response = await request("POST", "/api/management/users/update", {
      id: await userId("alice"),
      role: "auditor",
      confirmSensitiveDelegation: true,
      canApprove: false,
      canViewAudit: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);

    await request("POST", "/api/auth/logout", {});

    response = await request("POST", "/api/auth/login", {
      username: "alice",
      password: "Bb!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.canViewAudit, true);

    response = await request("GET", "/api/admin/audit/settings");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(typeof response.json.settings.retentionDays, "number");

    assert.equal((await request("POST", "/api/admin/topic", { name: "Denied" })).status, 403);

    response = await request("GET", "/api/admin/audit/events?action=kb_topic_create");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.total >= 1);
    const topicCreateRow = response.json.rows.find((row) => row.action === "kb_topic_create" && row.target === "AuditTopic");
    assert.ok(topicCreateRow);
    assert.equal(topicCreateRow.actor, await userId("root"));

    response = await request("GET", "/api/admin/audit/export.csv?action=kb_topic_create");
    assert.equal(response.status, 200);
    const csvText = String((response.json && response.json.raw) || "");
    assert.match(csvText, /^timestamp_utc,actor,role,action,target,status,reason,ip/m);

    await request("POST", "/api/auth/logout", {});

    response = await request("POST", "/api/auth/login", {
      username: "root",
      password: "Aa!23456",
      rememberMe: false
    });
    assert.equal(response.status, 200);

    const oldTimestamp = new Date(Date.now() - (400 * 24 * 60 * 60 * 1000)).toISOString();
    await auditService.appendEvent({
      timestamp: oldTimestamp,
      actor: "system",
      role: "admin",
      action: "kb_topic_create",
      target: "old/audit/event",
      status: "success",
      reason: "old retention test",
      ip: "127.0.0.1"
    });

    response = await request("GET", "/api/admin/audit/events?q=old%2Faudit%2Fevent");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.total >= 1);

    response = await request("POST", "/api/management/audit/settings", {
      retentionDays: 1, confirmPrune: true
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.settings.retentionDays, 1);

    response = await request("GET", "/api/admin/audit/events?q=old%2Faudit%2Fevent");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.total, 0);
  });
});

async function waitForBackupRunComplete(request, runId, timeoutMs = 20000, restore = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await request("GET", `/api/management/backups/runs/${encodeURIComponent(runId)}`);
    if (restore && response.status === 401) {
      const login = await request("POST", "/api/auth/login", { username: "root", password: "Aa!23456" });
      assert.equal(login.status, 200);
    }
    if (response.status === 200 && response.json && response.json.ok && response.json.run) {
      const run = response.json.run;
      if (run.status === "completed" || run.status === "failed") {
        return run;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Timed out waiting for backup run ${runId}`);
}

async function createZipBuffer(entries) {
  const zipFile = new yazl.ZipFile();
  const chunks = [];

  const output = zipFile.outputStream;
  output.on("data", (chunk) => {
    chunks.push(chunk);
  });

  for (const entry of entries) {
    const name = String(entry && entry.name ? entry.name : "").trim();
    if (!name) {
      continue;
    }
    const content = entry && entry.content !== undefined ? String(entry.content) : "";
    zipFile.addBuffer(Buffer.from(content, "utf8"), name);
  }

  const done = new Promise((resolve, reject) => {
    output.on("error", reject);
    output.on("end", () => resolve(Buffer.concat(chunks)));
  });

  zipFile.end();
  return done;
}

async function openSolutionForEdit(request, kbPath) {
  const encoded = encodeURIComponent(String(kbPath || ""));
  const response = await request("GET", "/api/admin/solution?path=" + encoded);
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  return response;
}

test("image library scopes reuse through publication, Trash preview and restoration", async () => {
  await withServer({ authMode: "required" }, async (context) => {
    const { root, clients, articlePath, articleDir, definition } = await createRestrictedFixture(context);
    await fs.writeFile(path.join(articleDir, "image.png"), await sampleImage());
    assert.equal((await root("POST", "/api/admin/topic", { name: "Images", question: "Which image?" })).status, 200);
    await createSolutionNode(root, "Images", "Destination", "Destination");
    assert.equal((await root("POST", "/api/management/roles/", {
      id: "image-editor", name: "Image editor", permissions: []
    })).status, 200);
    assert.equal((await root("POST", "/api/management/roles/", {
      id: "image-editor", permissions: ["content.manage"], flagGrants: []
    })).status, 200);
    assert.equal((await root("POST", "/api/management/users/update", {
      id: await context.userId("denied"), role: "image-editor"
    })).status, 200);
    assert.equal((await clients.denied("POST", "/api/auth/login", { username: "denied", password: "Aa!23456" })).status, 200);

    let destination = "Images/Destination";
    const library = "/api/admin/solution/image-library?path=" + destination;
    const stage = "/api/admin/solution/image-stage?path=" + destination;
    const solution = () => "/api/admin/solution?path=" + destination;
    const source = articlePath + "/image.png";
    assert.equal((await clients.anonymous("GET", library)).status, 401);
    assert.deepEqual((await clients.denied("GET", library)).json.groups, []);
    assert.equal((await clients.denied("POST", stage, { source })).status, 404);
    assert.equal((await clients.denied("GET", "/api/asset/" + source)).status, 404);
    assert.equal((await root("GET", library)).json.groups[0].images[0].relativePath, source);
    assert.equal((await root("POST", stage, { source })).status, 400);
    assert.equal((await root("PUT", "/api/admin/solution/flags?path=" + destination, { flagNames: [definition.id] })).status, 200);
    const staged = await root("POST", stage, { source });
    assert.equal(staged.status, 200);
    const content = "![Copied image][attachment-test]\n\n[attachment-test]: <" + staged.json.reference + ">";
    const preview = await root("POST", "/api/admin/solution/preview?path=" + destination, { content });
    assert.equal(preview.status, 200);
    assert.match(preview.json.html, /<img src="data:image\/png;base64,[^"#]+" alt="Copied image"/);
    assert.equal((await root("GET", solution())).status, 200);
    const draft = await root("POST", "/api/admin/solution/draft?path=" + destination, { content });
    assert.equal(draft.status, 200);
    assert.equal(draft.json.draft.content, content);
    assert.equal((await root("PUT", solution(), { content, flagNames: [] })).status, 400);
    assert.equal((await root("PUT", solution(), { content: content.replace(/([a-f0-9])>$/, (_, ch) => (ch === "0" ? "1" : "0") + ">") })).status, 400);
    assert.equal((await root("POST", "/api/admin/lock/release", { path: destination, type: "solution" })).status, 200);
    assert.equal((await root("POST", "/api/admin/rename", { path: destination, newName: "Renamed" })).status, 200);
    destination = "Images/Renamed";
    const reopened = await root("GET", solution());
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.draftContent, content);
    const publish = await root("PUT", solution(), { content, flagNames: [definition.id] });
    assert.equal(publish.status, 200, JSON.stringify(publish.json));
    const published = await fs.readFile(path.join(context.config.paths.kbRootAbsolute, destination, "solution.md"), "utf8");
    const copied = published.match(/\/api\/asset\/(Images\/Renamed\/image-[a-f0-9-]+\.png)/)?.[1];
    assert.ok(copied);
    const expected = Buffer.from(staged.json.reference.split(",")[1].split("#")[0], "base64");
    assert.deepEqual(await fs.readFile(path.join(context.config.paths.kbRootAbsolute, copied)), expected);
    await fs.unlink(path.join(articleDir, "image.png"));
    assert.equal((await root("GET", "/api/asset/" + copied)).status, 200);
    assert.equal((await clients.denied("GET", "/api/asset/" + copied)).status, 404);

    const restoredPath = "Images/Recovered Image/Restored";
    assert.equal((await root("POST", "/api/admin/answer", {
      parentPath: "Images", answerName: "Recovered Image", kind: "question"
    })).status, 200);
    const deleted = await root("POST", "/api/admin/delete", { path: destination, confirmRecursive: true });
    assert.equal(deleted.status, 200);
    const { id } = deleted.json.entries[0];
    assert.equal((await clients.allowed("GET", "/api/asset/" + copied)).status, 404);
    const trashPreview = "/api/admin/trash/preview?id=" + id;
    const filename = path.posix.basename(copied);
    const trashAsset = "/api/admin/trash/asset?id=" + id + "&name=" + filename;
    const deletedPreview = await root("GET", trashPreview);
    assert.equal(deletedPreview.status, 200);
    assert.match(deletedPreview.json.html, /<img src="\/api\/admin\/trash\/asset\?id=[^"]+" alt="Copied image"/);
    assert.doesNotMatch(deletedPreview.json.html, /data:image|#kbn-image|\/api\/asset\//);
    assert.equal((await root("GET", trashAsset)).status, 200);
    assert.equal((await clients.denied("GET", trashPreview)).status, 404);
    assert.equal((await clients.denied("GET", trashAsset)).status, 404);

    const restored = await root("POST", "/api/admin/trash/restore", { id, destination: { kind: "existing-question", path: "Images/Recovered Image", answerName: "Restored" } });
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal(restored.json.restoredPath, restoredPath);
    assert.equal((await root("GET", trashAsset)).status, 404);
    const restoredAsset = "/api/asset/Images/Recovered%20Image/Restored/" + filename;
    const recoveredImage = await fetch(context.baseUrl + restoredAsset, {
      headers: { cookie: clients.allowed.getCookie() }
    });
    assert.equal(recoveredImage.status, 200);
    assert.deepEqual(Buffer.from(await recoveredImage.arrayBuffer()), expected);
    assert.equal((await clients.denied("GET", restoredAsset)).status, 404);
    const recoveredArticle = await clients.allowed("GET", "/api/node?path=" + encodeURIComponent(restoredPath));
    assert.ok(recoveredArticle.json.solutionHtml.includes(restoredAsset));
    const deniedArticle = await clients.denied("GET", "/api/node?path=" + encodeURIComponent(restoredPath));
    assert.doesNotMatch(JSON.stringify(deniedArticle.json), /Copied image/);
  });
});

function sampleImage(format = "png") {
  return sharp({ create: { width: 16, height: 12, channels: 3, background: "#134567" } }).toFormat(format).toBuffer();
}

async function createSolutionNode(request, parentPath, answerName, content) {
  let response = await request("POST", "/api/admin/answer", {
    parentPath,
    answerName,
    kind: "solution"
  });
  assert.equal(response.status, 200);

  const fullPath = `${parentPath}/${answerName}`;
  const encodedPath = encodeURIComponent(fullPath);

  response = await request("GET", `/api/admin/solution?path=${encodedPath}`);
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);

  response = await request("PUT", `/api/admin/solution?path=${encodedPath}`, {
    content
  });
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
}

let withServerLock = Promise.resolve();

test("content restrictions: body, assets, search and privileged representations share role boundaries", async () => {
  await withServer({ authMode: "optional" }, async (context) => {
    const userId=context.userId;
    const { root, clients, articlePath, assetUrl, definition } = await createRestrictedFixture(context);
    const { anonymous, allowed, denied, author, approver } = clients;
    for (const [name, client] of Object.entries({ root, ...clients })) {
      const canRead = !["anonymous", "denied"].includes(name);
      let response = await client("GET", `/api/node?path=${articlePath}`);
      assert.equal(response.status, name === "anonymous" ? 401 : 200, name);
      if (name === "denied") assert.equal(response.json.type, "missing");
      assert.equal(Boolean(response.json.solutionHtml), canRead, name);
      assert.equal(JSON.stringify(response.json).includes("allowedUsers"), false);
      response = await client("GET", assetUrl);
      assert.equal(response.status, canRead ? 200 : name === "anonymous" ? 401 : 404, name);
      assert.match(response.headers.get("cache-control"), /private.*no-store/);
      assert.match(response.headers.get("vary"), /Cookie/);
      response = await client("GET", "/api/search?q=secretneedle&pageSize=1");
      assert.equal(response.json.total, canRead ? 1 : name === "anonymous" ? undefined : 0, name);
      assert.equal(JSON.stringify(response.json).includes("secretneedle body"), canRead, name);
      for (const endpoint of [
        "/api/admin/solution/view", "/api/admin/solution/images",
        "/api/admin/solution/draft", "/api/admin/history"
      ]) {
        response = await client("GET", `${endpoint}?path=${articlePath}`);
        assert.equal(response.status, name === "anonymous" ? 401 : ["allowed", "denied"].includes(name) ? 403 : 200, `${name}: ${endpoint}`);
        assert.match(response.headers.get("cache-control"), /no-store/);
      }
    }
    let response = await denied("GET", "/api/node?path=Security");
    assert.deepEqual(response.json.answers, []);
    response = await anonymous("GET", "/api/public/stats");
    assert.equal(response.status, 401);
    assert.equal(response.json.solutionCount, undefined);
    assert.equal((await denied("GET", "/api/public/stats")).json.solutionCount, 0);
    assert.equal((await allowed("GET", "/api/public/stats")).json.solutionCount, 1);

    // Pending submissions remain confined to the legacy management surface.
    const store = new ApprovalService(context.config, { info() {} });
    const submission = await store.submitOrUpdatePending({
      path: articlePath, submittedBy: await userId("author"), flagIds: [definition.id],
      contentMarkdown: 'unpublished secret\n\n![Fixture][attachment-test]\n\n[attachment-test]: <data:image/png;base64,c2VjcmV0>'
    });
    const submissionId = submission.submission.id;
    for (const [client, expected] of [[author, 200], [approver, 200], [root, 200], [allowed, 403], [denied, 403], [anonymous, 401]]) {
      response = await client("GET", `/api/admin/reviews/mine/${submissionId}`);
      assert.equal(response.status, expected);
    }
    assert.doesNotMatch((await allowed("GET", `/api/node?path=${articlePath}`)).json.solutionHtml, /unpublished secret/);

    response = await root("POST", "/api/management/backups/run", { label: "restricted-content" });
    assert.equal(response.status, 200);
    const run = await waitForBackupRunComplete(root, response.json.runId);
    assert.equal(run.status, "completed");
    for (const [name, client] of Object.entries({ root, ...clients })) {
      const download = await fetch(`${context.baseUrl}/api/management/backups/download/${run.archiveId}?confirmSensitive=true`, {
        headers: { cookie: client.getCookie() }
      });
      assert.equal(download.status, name === "root" ? 200 : name === "anonymous" ? 401 : 403, name);
      assert.match(download.headers.get("cache-control"), /private.*no-store/);
      await download.arrayBuffer();
    }
  });
});

test("scoped managers see only permitted representations and flag impact stays private and current", async () => {
  await withServer({ authMode: "optional" }, async (context) => {
    const { root, articlePath, articleDir, assetUrl, definition } = await createRestrictedFixture(context);
    const createFlag = async (name) => {
      const result = await root("POST", "/api/management/flags/", { name, colorClass: "#555555" });
      assert.equal(result.status, 200);
      return result.json.flag.id;
    };
    const second = await createFlag("Second scope");
    const spare = await createFlag("Third scope");
    const flagNames = [definition.id, second];
    assert.equal((await root("PUT", `/api/admin/solution/flags?path=${articlePath}`, { flagNames })).status, 200);

    const role = "scoped-editors";
    const created = await root("POST", "/api/management/roles/", { id: role, name: "Scoped editors", permissions: [] });
    assert.equal(created.status, 200);
    assert.equal((await root("POST", "/api/management/roles/", {
      id: role, permissions: ["content.manage", "flags.manage"], flagGrants: [...flagNames, spare]
    })).status, 200);
    const manager = createRequestClient(context.baseUrl);
    const denied = createRequestClient(context.baseUrl);
    for (const [client, username, flagOverrides] of [[manager, "scoped", {}], [denied, "partial", { [second]: "deny" }]]) {
      assert.equal((await root("POST", "/api/management/users/", { username, role, flagOverrides, password: "Aa!23456" })).status, 200);
      const login = await client("POST", "/api/auth/login", { username, password: "Aa!23456" });
      assert.equal(login.status, 200);
      assert.equal(login.json.user.canApprove, false);
    }
    const reviewSettings = await manager("GET", "/api/admin/reviews/settings");
    assert.equal(reviewSettings.status, 200);
    assert.equal(reviewSettings.json.isApprover, false);
    assert.equal((await manager("GET", "/api/admin/reviews/pending")).status, 403);

    const previewPath = "/api/admin/solution/view?path=";
    const unavailable = await denied("GET", previewPath + articlePath);
    assert.equal(unavailable.status, 404);
    assert.deepEqual(unavailable.json, (await denied("GET", previewPath + "Security/Missing")).json);
    assert.equal((await denied("GET", "/api/topics")).json.solutionCount, 0);
    assert.equal((await denied("GET", assetUrl)).status, 404);
    assert.doesNotMatch(JSON.stringify((await denied("GET", "/api/admin/tree")).json), /Security\/Case|secretneedle/);
    assert.equal((await manager("GET", previewPath + articlePath)).status, 200);
    const previewRequest = "/api/admin/solution/preview?path=" + articlePath;
    const markdown = "## A draft preview\n\n![Remote](https://example.com/diagram.png)";
    const markdownPreview = await manager("POST", previewRequest, { content: markdown });
    assert.equal(markdownPreview.status, 200);
    assert.match(markdownPreview.json.html, /<h2>A draft preview<\/h2>/);
    assert.doesNotMatch(markdownPreview.json.html, /example\.com/);
    const deniedPreview = await denied("POST", previewRequest, { content: markdown });
    assert.equal(deniedPreview.status, 404);
    assert.deepEqual(deniedPreview.json,
      (await denied("POST", "/api/admin/solution/preview?path=Security/Missing", { content: markdown })).json);
    assert.equal((await manager("GET", assetUrl)).status, 200);
    assert.equal((await manager("GET", `/api/admin/solution/draft?path=${articlePath}`)).json.draftExists, false);
    await fs.writeFile(path.join(articleDir, "retained.png"), "not a published attachment");
    assert.equal((await manager("GET", "/api/asset/Security/Case/retained.png")).status, 404);
    assert.deepEqual((await manager("GET", `/api/admin/solution/images?path=${articlePath}`)).json.images
      .map(({ filename }) => filename), ["image.png"]);

    const target = { id: definition.id };
    assert.equal((await denied("POST", "/api/management/flags/delete-plan", target)).status, 403);
    const preview = await manager("POST", "/api/management/flags/delete-plan", target);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.counts.live, 1);
    assert.doesNotMatch(JSON.stringify(preview.json), /Security|draft secret|root/);
    assert.equal((await root("PUT", `/api/admin/solution/flags?path=${articlePath}`, { flagNames: [...flagNames, spare] })).status, 200);
    const stale = await manager("POST", "/api/management/flags/delete", { ...target, version: preview.json.version });
    assert.equal(stale.status, 409);
    const fresh = await manager("POST", "/api/management/flags/delete-plan", target);
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.json.version, preview.json.version);
    const deleted = await manager("POST", "/api/management/flags/delete", { ...target, version: fresh.json.version });
    assert.equal(deleted.status, 200);
    await assert.rejects(fs.access(path.join(articleDir, "." + definition.id)), { code: "ENOENT" });
    assert.equal((await root("GET", previewPath + articlePath)).status, 401);
    assert.equal((await root("POST", "/api/auth/login", { username: "root", password: "Aa!23456" })).status, 200);
    const remaining = await root("GET", previewPath + articlePath);
    assert.equal(remaining.status, 200);
    assert.deepEqual(remaining.json.flagNames.sort(), [second, spare].sort());

    await openSolutionForEdit(root, articlePath);
    const unbound = await root("PUT", `/api/admin/solution?path=${articlePath}`, {
      content: '![Retained](/api/asset/Security/Case/retained.png)'
    });
    assert.equal(unbound.status, 400);
    assert.equal((await root("PUT", `/api/admin/solution?path=${articlePath}`, {
      content: "New visible revision"
    })).status, 200);
    assert.equal((await root("PUT", `/api/admin/solution/flags?path=${articlePath}`, { flagNames: [spare] })).status, 200);
    assert.equal((await denied("POST", "/api/auth/login", { username: "partial", password: "Aa!23456" })).status, 200);
    assert.match((await denied("GET", `/api/node?path=${articlePath}`)).json.solutionHtml, /New visible revision/);
    const history = await denied("GET", `/api/admin/history?path=${articlePath}`);
    assert.equal(history.status, 200);
    assert.doesNotMatch(JSON.stringify(history.json), /secretneedle/);
    assert.equal((await denied("GET", assetUrl)).status, 404);
    assert.equal(await fs.readFile(path.join(articleDir, "image.png"), "utf8"), "secret image bytes");
  });
});

test("content restrictions: warm reads and stale search indexes cannot bypass permission mutations", async () => {
  await withServer({ authMode: "optional" }, async (context) => {
    const userId=context.userId;
    const { root, clients, articlePath, articleDir, assetUrl, definition } = await createRestrictedFixture(context);
    const { anonymous, allowed, denied } = clients;
    // Warm formerly public representations first.
    assert.equal((await root("PUT", `/api/admin/solution/flags?path=${articlePath}`, { flagNames: [] })).status, 200);
    assert.equal((await denied("GET", `/api/node?path=${articlePath}`)).json.restricted, false);
    assert.equal((await denied("GET", "/api/search?q=secretneedle")).json.total, 1);
    let asset = await fetch(context.baseUrl + assetUrl, { headers: { cookie: denied.getCookie() } });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("etag"), null);
    assert.equal(asset.headers.get("last-modified"), null);
    await asset.arrayBuffer();

    // Emulate a flag write whose index update was lost: the index still says public.
    await fs.writeFile(path.join(articleDir, "." + definition.id), "");
    assert.equal((await denied("GET", `/api/node?path=${articlePath}`)).json.type, "missing");
    assert.equal((await denied("GET", "/api/search?q=secretneedle")).json.total, 0);
    for (const method of ["GET", "HEAD"]) {
      for (const headers of [{}, { Range: "bytes=0-2" }, { "If-None-Match": "*", "If-Modified-Since": new Date().toUTCString() }]) {
        asset = await fetch(context.baseUrl + assetUrl, { method, headers: { ...headers, cookie: denied.getCookie() } });
        assert.equal(asset.status, 404);
        assert.equal(await asset.text(), "");
      }
    }
    asset = await fetch(context.baseUrl + assetUrl, { headers: { cookie: allowed.getCookie(), Range: "bytes=0-2" } });
    assert.equal(asset.status, 206);
    assert.equal(await asset.text(), "sec");

    assert.equal((await allowed("GET", "/api/search?q=secretneedle")).json.total, 1);
    assert.equal((await root("POST", "/api/management/roles/", {
      id: "user", permissions: [], flagGrants: [definition.id]
    })).status, 200);
    assert.equal((await anonymous("GET", assetUrl)).status, 401);
    assert.equal((await denied("GET", assetUrl)).status, 401); // Obsolete session.
    assert.equal((await denied("POST", "/api/auth/login", { username: "denied", password: "Aa!23456" })).status, 200);
    assert.equal((await denied("GET", assetUrl)).status, 200);
    assert.equal((await root("POST", "/api/management/flags/update", {
      ...definition, name: "Renamed"
    })).json.flag.id, definition.id);
    assert.equal((await root("POST", "/api/management/users/update", {
      id: await userId("allowed"), flagOverrides: { [definition.id]: "deny" }
    })).status, 200);
    assert.equal((await allowed("POST", "/api/auth/login", { username: "allowed", password: "Aa!23456" })).status, 200);
    assert.equal((await allowed("GET", assetUrl)).status, 404);
    assert.equal((await allowed("GET", "/api/search?q=secretneedle")).json.total, 0);
    assert.equal((await denied("GET", assetUrl)).status, 200);
    assert.equal((await root("PUT", `/api/admin/solution/flags?path=${articlePath}`, { flagNames: [] })).status, 200);
    assert.equal((await denied("GET", assetUrl)).status, 200);
    // A reused path with a stale text index must not expose its previous body.
    await fs.writeFile(path.join(articleDir, "solution.md"), "ordinary replacement");
    assert.equal((await denied("GET", "/api/search?q=secretneedle")).json.total, 0);
    const replacement = await denied("GET", "/api/search?q=Case");
    assert.equal(replacement.json.total, 1);
    assert.equal(JSON.stringify(replacement.json).includes("secretneedle"), false);
  });
});

test("content restrictions: internal, aliased, orphaned and deleted asset paths fail closed", async () => {
  await withServer({ authMode: "optional" }, async (context) => {
    const userId=context.userId;
    const { root, clients, articlePath, articleDir, assetUrl } = await createRestrictedFixture(context);
    const kbRoot = context.config.paths.kbRootAbsolute;
    for (const internal of ["_trash/bucket/Secret", ".history/Secret", ".drafts/Secret", "_TRASH/bucket/Secret"]) {
      const dir = path.join(kbRoot, internal);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "solution.md"), "internal secret");
      await fs.writeFile(path.join(dir, "image.png"), "internal image");
      for (const client of [clients.denied, root]) {
        assert.equal((await client("GET", `/api/asset/${internal}/image.png`)).status, 404);
        assert.equal((await client("GET", `/api/node?path=${encodeURIComponent(internal)}`)).json.type, "missing");
      }
    }
    await fs.writeFile(path.join(kbRoot, "orphan.png"), "orphan image");
    for (const url of [
      "/api/asset/orphan.png", "/api/asset/Security/Case/solution.md",
      "/api/asset/Security%2fCase%2f..%2fCase%2fimage.png",
      "/api/asset/Security%5cCase%5c..%5cCase%5cimage.png",
      "/api/asset/_trash./bucket/Secret/image.png", "/api/asset/Security/Case/image.png:secret",
      "/data/Knowledgebase/Security/Case/image.png", "/api/asset/Security/Case/missing.png"
    ]) assert.equal((await root("GET", url)).status, 404, url);

    // A junction/symlink cannot create a public alias to a restricted article.
    const alias = path.join(kbRoot, "Alias");
    await fs.symlink(articleDir, alias, process.platform === "win32" ? "junction" : "dir");
    try {
      assert.equal((await clients.denied("GET", "/api/asset/Alias/image.png")).status, 404);
      assert.equal((await root("GET", "/api/node?path=Alias")).json.type, "missing");
    } finally {
      await fs.unlink(alias);
    }
    let response = await root("POST", "/api/admin/delete", { path: articlePath, confirmRecursive: true });
    assert.equal(response.status, 200);
    const trashPath = response.json.trashPath;
    assert.equal((await clients.allowed("GET", assetUrl)).status, 404);
    assert.equal((await clients.allowed("GET", `/api/asset/${trashPath}/image.png`)).status, 404);
    const id = response.json.entries[0].id;
    const preview = await root("GET", "/api/admin/trash/preview?id=" + id);
    assert.match(preview.json.html, /\/api\/admin\/trash\/asset\?id=/);
    assert.equal((await clients.denied("GET", "/api/admin/trash/asset?id=" + id + "&name=image.png")).status, 403);
    assert.equal((await root("GET", "/api/admin/trash/asset?id=" + id + "&name=image.png")).status, 200);
    response = await root("POST", "/api/admin/trash/restore", {
      id, destination: { kind: "existing-question", path: "Security", answerName: "Case" }
    });
    assert.equal(response.status, 200);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 200);
    assert.equal((await clients.anonymous("GET", assetUrl)).status, 401);

    const flagsFile = context.config.paths.flagsFileAbsolute;
    const saved = await fs.readFile(flagsFile, "utf8");
    for (const bad of ["{broken", "", '{"flags":[{"name":".restricted","restrictionType":"invalid"}]}']) {
      await fs.writeFile(flagsFile, bad);
      assert.equal((await clients.allowed("GET", assetUrl)).status, 404);
      assert.equal((await clients.allowed("GET", `/api/node?path=${articlePath}`)).json.type, "missing");
      response = await clients.allowed("GET", "/api/search?q=secretneedle");
      assert.equal(response.status, 200);
      assert.equal(response.json.total, 0);
      assert.equal(JSON.stringify(response.json).includes("secretneedle body"), false);
    }
    await fs.unlink(flagsFile);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 404);
    await assert.rejects(createApp(), /Another process owns this installation/);
    await fs.writeFile(flagsFile, saved);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 200);

    // Conversion archives the body but must not discard its security markers.
    response = await root("POST", "/api/admin/convert/solution-to-node", { path: articlePath, question: "Converted question?" });
    assert.equal(response.status, 200);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 404);
    response = await root("POST", "/api/admin/convert/node-to-solution", { path: articlePath, confirmDestructive: true });
    assert.equal(response.status, 200);
    response = await root("GET", `/api/admin/history?path=${articlePath}`);
    assert.equal(response.status, 200);
    const version = response.json.versions.find((entry) => entry.contentPreview.includes("secretneedle"));
    assert.ok(version);
    response = await root("POST", "/api/admin/history/rollback", { path: articlePath, versionId: version.id });
    assert.equal(response.status, 200);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 200);
    assert.equal((await clients.anonymous("GET", assetUrl)).status, 401);
    assert.equal((await clients.denied("GET", `/api/node?path=${articlePath}`)).json.type, "missing");
  });
});

test("content restrictions: replayed session files cannot recover revoked roles or recreated identities", async () => {
  await withServer({ authMode: "optional" }, async (context) => {
    const userId=context.userId;
    const { root, clients, assetUrl } = await createRestrictedFixture(context);
    const sessionsDir = context.config.paths.sessionsDirAbsolute;
    const saveSession = async (username) => {
      for (const file of await fs.readdir(sessionsDir)) {
        const raw = await fs.readFile(path.join(sessionsDir, file), "utf8").catch(() => "{}");
        if (JSON.parse(raw).user?.username === username) return { file, raw };
      }
      assert.fail(`session not found: ${username}`);
    };
    const savedAuthor = await saveSession("author");
    assert.equal((await root("POST", "/api/management/users/update", { id: await userId("author"), role: "user" })).status, 200);
    // Model an in-flight request saving its session after invalidation's scan.
    await fs.writeFile(path.join(sessionsDir, savedAuthor.file), savedAuthor.raw);
    assert.equal((await clients.author("GET", assetUrl)).status, 401);
    assert.equal((await clients.author("GET", "/api/admin/solution/view?path=Security/Case")).status, 401);

    const savedAllowed = await saveSession("allowed");
    assert.equal((await root("POST", "/api/management/users/delete", { id: await userId("allowed"), confirm: true })).status, 200);
    assert.equal((await root("POST", "/api/management/users/", { username: "allowed", password: "Bb!23456", role: "user" })).status, 200);
    await fs.writeFile(path.join(sessionsDir, savedAllowed.file), savedAllowed.raw);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 401);
    assert.equal((await clients.allowed("GET", "/api/auth/me")).json.ok, false);
    assert.equal((await clients.allowed("POST", "/api/auth/login", { username: "allowed", password: "Bb!23456" })).status, 200);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 404);

    const savedReset = await saveSession("allowed");
    const reset = await root("POST", "/api/management/users/reset-password", { id: await userId("allowed") });
    assert.equal(reset.status, 200);
    await fs.writeFile(path.join(sessionsDir, savedReset.file), savedReset.raw);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 401);
    assert.equal((await clients.allowed("POST", "/api/auth/login", { username: "allowed", password: reset.json.tempPassword })).status, 200);
    const beforeSelfChange = await saveSession("allowed");
    assert.equal((await clients.allowed("POST", "/api/user/change-password", { oldPassword: reset.json.tempPassword, newPassword: "Cc!23456" })).status, 200);
    await fs.writeFile(path.join(sessionsDir, beforeSelfChange.file), beforeSelfChange.raw);
    assert.equal((await clients.allowed("GET", assetUrl)).status, 401);
    // A signed legacy session without the account binding requires login again.
    const oldRoot = await saveSession("root");
    const legacy = JSON.parse(oldRoot.raw);
    delete legacy.accountKey;
    await fs.writeFile(path.join(sessionsDir, oldRoot.file), JSON.stringify(legacy));
    assert.equal((await root("GET", assetUrl)).status, 401);
  });
});

test("content restrictions: required auth and live stream revocation preserve legitimate LAN access", async () => {
  await withServer({ authMode: "required" }, async (context) => {
    const userId=context.userId;
    const { root, clients, articlePath, assetUrl } = await createRestrictedFixture(context);
    for (const endpoint of [assetUrl, `/api/node?path=${articlePath}`, "/api/search?q=secretneedle"]) {
      assert.equal((await clients.anonymous("GET", endpoint)).status, 401);
      assert.equal((await clients.allowed("GET", endpoint)).status, 200);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${context.baseUrl}/api/admin/integrity/stream`, {
        headers: { cookie: root.getCookie() }, signal: controller.signal
      });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      assert.equal((await reader.read()).done, false);
      assert.equal((await root("POST", "/api/management/users/update", { id: await userId("author"), role: "user" })).status, 200);
      while (!(await reader.read()).done) { /* Drain data authorized before revocation. */ }
      assert.equal((await clients.author("GET", assetUrl)).status, 401);
      assert.equal((await clients.allowed("GET", assetUrl)).status, 200);
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  });
});

async function createRestrictedFixture(context) {
  const root = context.request;
  const clients = { anonymous: createRequestClient(context.baseUrl) };
  const must = async (client, method, url, body) => {
    const response = await client(method, url, body);
    assert.equal(response.status, 200, `${method} ${url}: ${JSON.stringify(response.json)}`);
    return response;
  };
  await must(root, "POST", "/api/setup/owner", { username: "root", password: "Aa!23456", confirmPassword: "Aa!23456" });
  await must(root, "POST", "/api/auth/login", { username: "root", password: "Aa!23456" });
  for (const [username, role] of [["allowed", "user"], ["denied", "user"], ["author", "admin"], ["approver", "admin"]]) {
    await must(root, "POST", "/api/management/users/", { username, role, password: "Aa!23456" });
    clients[username] = createRequestClient(context.baseUrl);
    await must(clients[username], "POST", "/api/auth/login", { username, password: "Aa!23456" });
  }
  await must(root, "POST", "/api/admin/topic", { name: "Security", question: "Which case?" });
  await must(root, "POST", "/api/admin/answer", { parentPath: "Security", answerName: "Case", kind: "solution" });
  const articlePath = "Security/Case";
  const articleDir = path.join(context.config.paths.kbRootAbsolute, articlePath);
  await fs.writeFile(path.join(articleDir, "image.png"), "secret image bytes");
  await must(root, "GET", `/api/admin/solution?path=${articlePath}`);
  await fs.writeFile(path.join(articleDir, "solution.md"), 'secretneedle body\n\n![Fixture](/api/asset/Security/Case/image.png)');
  await must(root, "POST", "/api/admin/search/index/rebuild", {});
  await must(root, "POST", "/api/admin/lock/release", { path: articlePath, type: "solution" });
  await must(root, "GET", `/api/admin/solution?path=${articlePath}`);
  await must(root, "POST", `/api/admin/solution/draft?path=${articlePath}`, { content: 'draft secret\n\n![Fixture][attachment-test]\n\n[attachment-test]: <data:image/png;base64,' + (await sampleImage()).toString('base64') + '>' });
  await must(root, "POST", "/api/admin/lock/release", { path: articlePath, type: "solution" });
  const definition = (await must(root, "POST", "/api/management/flags/", {
    name: "Restricted", message: "Named readers", colorClass: "#555555"
  })).json.flag;
  await must(root, "POST", "/api/management/users/update", {
    id: await context.userId("allowed"), flagOverrides: { [definition.id]: "allow" }
  });
  await must(clients.allowed, "POST", "/api/auth/login", { username: "allowed", password: "Aa!23456" });
  await must(root, "PUT", `/api/admin/solution/flags?path=${articlePath}`, { flagNames: [definition.id] });
  return { root, clients, articlePath, articleDir, assetUrl: "/api/asset/Security/Case/image.png", definition };
}

async function withServer({ authMode, backupUploadMaxBytes, backupSchedulerTickSeconds, nodeEnv, trustProxy = false }, fn) {
  const previousLock = withServerLock;
  let releaseLock;
  withServerLock = new Promise((resolve) => {
    releaseLock = resolve;
  });

  await previousLock;

  const previousEnv = captureEnvironment();
  let tempRoot;
  let server;
  let appShutdown = async () => {};
  try {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-int-"));
    applyIntegrationEnvironment(tempRoot, {
      authMode,
      backupUploadMaxBytes,
      backupSchedulerTickSeconds,
      trustProxy,
      nodeEnv
    });

    const { app, config, beginShutdown, shutdown, backupService, auditService, userService } = await createApp();
    await userService.transaction(async (doc) => {
      doc.roles.push({ id: "auditor", name: "Auditor", permissions: ["audit.manage"],
        flagGrants: [], ownerDelegated: ["audit.manage"] });
      return { ok: true };
    });
    const setupTicket = await userService.issueTicket("setup");
    appShutdown = typeof shutdown === "function" ? shutdown : appShutdown;
    assertTestStoreIsolation(config, tempRoot);
    server = app.listen(0);
    const port = await onceListening(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const request = createRequestClient(baseUrl, setupTicket.token);

    await fn({ request, tempRoot, baseUrl, config, beginShutdown, backupService, auditService, userService, userId: async(name)=>(await userService.getByUsername(name)).id });
  } finally {
    let cleanupError;

    if (server) {
      try {
        await closeServer(server);
      } catch (error) {
        cleanupError = error;
      }
    }

    try {
      await appShutdown();
    } catch (error) {
      cleanupError = cleanupError || error;
    }

    try {
      restoreEnvironment(previousEnv);
    } catch (error) {
      cleanupError = cleanupError || error;
    }

    if (tempRoot) {
      try {
        await fs.rm(tempRoot, { recursive: true, force: true });
      } catch (error) {
        cleanupError = cleanupError || error;
      }
    }

    if (typeof releaseLock === "function") {
      releaseLock();
    }

    if (cleanupError) {
      throw cleanupError;
    }
  }
}

function applyIntegrationEnvironment(tempRoot, {
  authMode,
  backupUploadMaxBytes,
  backupSchedulerTickSeconds,
  nodeEnv,
  trustProxy
}) {
  const dataDir = path.join(tempRoot, "data");

  Object.assign(process.env, {
    DATA_DIR: dataDir,
    KB_ROOT: path.join(dataDir, "Knowledgebase"),
    DRAFTS_DIR: path.join(dataDir, "drafts"),
    SESSIONS_DIR: path.join(dataDir, "sessions"),
    LOGS_DIR: path.join(dataDir, "logs"),
    BACKUPS_DIR: path.join(dataDir, "backups"),
    AUDIT_DIR: path.join(dataDir, "audit"),
    FLAGS_FILE: path.join(dataDir, "flags.json"),
    APPROVALS_FILE: path.join(dataDir, "approvals.json"),
    USER_PREFERENCES_FILE: path.join(dataDir, "user-preferences.json"),
    VERSIONS_FILE: path.join(dataDir, "versions.json"),
    AUTH_MODE: authMode,
    TRUST_PROXY: String(trustProxy),
    SESSION_SECRET: "integration-test-secret"
  });

  if (nodeEnv !== undefined && nodeEnv !== null) {
    process.env.NODE_ENV = String(nodeEnv);
  }

  if (backupUploadMaxBytes !== undefined && backupUploadMaxBytes !== null) {
    process.env.BACKUP_UPLOAD_MAX_BYTES = String(backupUploadMaxBytes);
  }

  if (backupSchedulerTickSeconds !== undefined && backupSchedulerTickSeconds !== null) {
    process.env.BACKUP_SCHEDULER_TICK_SECONDS = String(backupSchedulerTickSeconds);
  }
}

function getResolvedStorePaths(config) {
  return {
    data: config.paths.dataDirAbsolute,
    knowledgeBase: config.paths.kbRootAbsolute,
    knowledgeBaseTrash: config.paths.kbTrashRootAbsolute,
    users: config.paths.usersFileAbsolute,
    flags: config.paths.flagsFileAbsolute,
    versions: config.paths.versionsFileAbsolute,
    approvals: config.paths.approvalsFileAbsolute,
    preferences: config.paths.userPreferencesFileAbsolute,
    integrityHistory: path.join(config.paths.dataDirAbsolute, "integrity-history.json"),
    drafts: config.paths.draftsDirAbsolute,
    sessions: config.paths.sessionsDirAbsolute,
    logs: config.paths.logsDirAbsolute,
    audit: config.paths.auditDirAbsolute,
    backups: config.paths.backupsDirAbsolute
  };
}

function assertTestStoreIsolation(config, tempRoot) {
  for (const [storeName, storePath] of Object.entries(getResolvedStorePaths(config))) {
    assertPathWithin(tempRoot, storePath, storeName);
  }
}

function assertPathWithin(rootPath, candidatePath, label) {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  const isWithinRoot = relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
  assert.equal(isWithinRoot, true, `${label} must resolve beneath the integration test root`);
}

function captureEnvironment() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnvironment(snapshot) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = snapshot[key];
    }
  }
}

function assertEnvironmentEquals(expected) {
  for (const key of ENV_KEYS) {
    assert.equal(process.env[key], expected[key], `${key} was not restored exactly`);
  }
}

function createRequestClient(baseUrl, setupToken) {
  const cookieJar = { value: "" };

  const request = async (method, endpoint, body) => {
    if (endpoint === "/api/setup/owner" && setupToken) body={...body,token:setupToken};
    if (method === "PUT" && endpoint.startsWith("/api/admin/solution?") && !Object.hasOwn(body || {}, "expectedRevision")) {
      const current = await request("GET", endpoint.replace("/solution?", "/solution/view?"));
      const draft = await request("GET", endpoint.replace("/solution?", "/solution/draft?"));
      body = { ...body, expectedRevision: current.json.revisionId, expectedDraftRevision: draft.json.draftRevision };
    }
    if (["POST", "DELETE"].includes(method) && endpoint.startsWith("/api/admin/solution/draft?") && !Object.hasOwn(body || {}, "expectedDraftRevision")) {
      const draft = await request("GET", endpoint);
      body = { ...body, expectedDraftRevision: draft.json.draftRevision };
    }
    const headers = { "Content-Type": "application/json" };
    if (cookieJar.value) {
      headers.cookie = cookieJar.value;
    }

    const response = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });

    const setCookie = response.headers.get("set-cookie");
    if (setCookie) {
      cookieJar.value = setCookie.split(";")[0];
    }

    const text = await response.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }

    return {
      status: response.status,
      headers: response.headers,
      json
    };
  };

  request.getCookie = () => cookieJar.value;
  return request;
}

async function postMalformedMultipart(baseUrl, endpoint, cookie = "") {
  const boundary = "kbn-malformed-boundary";
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      ...(cookie ? { cookie } : {})
    },
    body: [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="incomplete.bin"',
      "Content-Type: application/octet-stream",
      "",
      "incomplete multipart body"
    ].join("\r\n")
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json };
}

async function countDraftFiles(tempRoot) {
  const draftsDir = path.join(tempRoot, "data", "drafts");
  const entries = await fs.readdir(draftsDir).catch(() => []);
  return entries.filter((name) => name.endsWith(".json")).length;
}

function onceListening(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}


test("single-proxy setup and login throttles cannot be bypassed by forged earlier forwarded addresses", async () => {
  await withServer({ authMode: "optional", trustProxy: true }, async ({ baseUrl, config }) => {
    // Traefik appends this actual client address after any untrusted entries.
    // Changing the untrusted prefix must not create a new throttle bucket.
    for (const endpoint of ["/api/setup/owner", "/api/auth/login"]) {
      for (let index = 0; index <= config.auth.loginRateLimit.maxAttempts; index += 1) {
        const response = await fetch(baseUrl + endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${index + 1}, 203.0.113.45` },
          body: "{}"
        });
        await response.text();
        assert.equal(response.status, index === config.auth.loginRateLimit.maxAttempts ? 429 : (endpoint.includes("setup") ? 403 : 409));
      }
    }
  });
});
