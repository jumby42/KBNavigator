const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { createApp } = require("../../server/server");
const { acquireInstallation } = require("../../server/persistence/ownership");
const { openInstanceState } = require("../../server/persistence/instance-state");

const password = "Disposable1!";
const articleEndpoint = (route, article) => "/api/admin/" + route + "?path=" + encodeURIComponent(article);

async function disposableApp(t, persistenceFault, {
  externalStores = false, backupCleanupIntervalMs, restoreFault, initializeOwner = true, ownerName = "owner",
  requestTimeoutMs
} = {}) {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-attachment-test-"));
  const values = {
    DATA_DIR: externalStores ? path.join(data, "instance") : data,
    NODE_ENV: "test", AUTH_MODE: "required", SESSION_SECRET: "attachment-fixtures",
    BCRYPT_ROUNDS: "4", ADMIN_WRITE_RATE_LIMIT_MAX_REQUESTS: "300", LOGIN_RATE_LIMIT_MAX_ATTEMPTS: "50",
    BACKUP_AUTO_RESTART_ON_RESTORE: "false"
  };
  for (const [key, directory] of Object.entries({
    KB_ROOT: "kb", DRAFTS_DIR: "drafts", SESSIONS_DIR: "sessions", LOGS_DIR: "logs", BACKUPS_DIR: "backups",
    AUDIT_DIR: "audit", FLAGS_FILE: "flags.json", APPROVALS_FILE: "approvals.json",
    VERSIONS_FILE: "versions.json", USER_PREFERENCES_FILE: "preferences.json"
  })) values[key] = path.join(data, directory);
  const before = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  let runtime;
  let http;
  t.after(async () => {
    try {
      if (http?.listening) await new Promise((resolve) => http.close(resolve));
      await runtime?.shutdown();
    } finally {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(data, { recursive: true, force: true });
    }
  });

  const output = path.join(data, "test-setup.json");
  const childEnv = { ...process.env };
  delete childEnv.GITEA_TOKEN;
  await promisify(execFile)(process.execPath, [path.join(__dirname, "../../server/account-operator.js"), "issue-setup", output], { env: childEnv });
  const { token } = JSON.parse(await fs.readFile(output, "utf8"));
  let url;
  async function start() {
    runtime = await createApp({ persistenceFault, backupCleanupIntervalMs, restoreFault });
    http = runtime.app.listen(0, "127.0.0.1");
    await once(http, "listening");
    url = "http://127.0.0.1:" + http.address().port;
  }

  async function stop() {
    await new Promise((resolve) => http.close(resolve));
    await runtime.shutdown();
  }

  async function restart(seed) {
    await stop();
    if (seed) {
      const ownership = await acquireInstallation(values.DATA_DIR);
      let store;
      try {
        store = await openInstanceState(runtime.config, ownership.root);
        await seed(store, runtime.config);
      } finally {
        store?.close();
        await ownership.close();
      }
    }
    await start();
  }

  await start();

  function client() {
    let cookie;
    return async (method, endpoint, body, key, requestHeaders = {}, signal) => {
      const headers = { ...requestHeaders, ...(cookie ? { cookie } : {}) };
      if (key) headers["Idempotency-Key"] = key;
      if (body && !(body instanceof FormData)) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(body);
      }
      const response = await fetch(url + endpoint, {
        method, headers, body, signal: signal ?? (requestTimeoutMs && AbortSignal.timeout(requestTimeoutMs))
      });
      const setCookie = response.headers.get("set-cookie");
      if (setCookie) cookie = setCookie.split(";", 1)[0];
      const bytes = Buffer.from(await response.arrayBuffer());
      const json = response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(bytes) : null;
      return { status: response.status, bytes, json, headers: response.headers };
    };
  }
  const owner = client();
  let ownerId;
  if (initializeOwner) {
    await expect(owner, 200, "POST", "/api/setup/owner", { username: ownerName, password, confirmPassword: password, token });
    ownerId = (await login(owner, ownerName)).json.user.id;
  }
  return { owner, client, restart, stop, start, ownerId, setupToken: token, backup: () => runtime.backupService,
    get url() { return url; } };
}

async function expect(client, status, method, endpoint, body, key) {
  const response = await client(method, endpoint, body, key);
  assert.equal(response.status, status, method + " " + endpoint + " " + JSON.stringify(response.json));
  return response;
}

function login(client, username) {
  return expect(client, 200, "POST", "/api/auth/login", { username, password });
}

async function edit(client, article, method, content, extra = {}) {
  const solution = articleEndpoint("solution", article);
  const draft = articleEndpoint("solution/draft", article);
  const { json: current } = await expect(client, 200, "GET", solution);
  const { json: saved } = await expect(client, 200, "GET", draft);
  return expect(client, 200, method, method === "PUT" ? solution : draft, {
    content, expectedRevision: current.revisionId, expectedDraftRevision: saved.draftRevision, ...extra
  });
}

module.exports = { articleEndpoint, disposableApp, edit, expect, login, password };
