const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const path = require("node:path");
const os = require("node:os");
const { createApp } = require("../server/server");

const run = promisify(execFile);
const project = path.resolve(__dirname, "..");
const helper = "bash tools/issue-owner-setup.sh";
const docker = `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$KBN_TEST_DOCKER_CALLS"
case "$*" in
  'container ls --no-trunc --filter status=running --filter label=com.docker.compose.project --filter label=com.docker.compose.service=kbnavigator --filter label=com.docker.compose.oneoff=False --format '*)
    if [[ $KBN_TEST_SCENARIO == none ]]; then exit 0; fi
    if [[ $KBN_TEST_SCENARIO == mixed || $KBN_TEST_SCENARIO == legacy ]]; then
      printf '%s\\told-lab\\told-lab-kbnavigator-1\\n' "$KBN_TEST_OLD"
    fi
    if [[ $KBN_TEST_SCENARIO == legacy ]]; then exit 0; fi
    if [[ $KBN_TEST_SCENARIO == multiple ]]; then
      printf '%s\\tother-lab\\tother-lab-kbnavigator-1\\n' "$KBN_TEST_OTHER"
    fi
    printf '%s\\tcustom-owner-fixture\\tcustom-owner-fixture-kbnavigator-1\\n' "$KBN_TEST_TARGET"
    ;;
  'container inspect --format '*)
    [[ $4 == '{{.State.Status}} {{json .Config.Cmd}}' ]]
    case "$5" in
      "$KBN_TEST_OLD") printf 'running ["node","server/server.js"]\\n' ;;
      "$KBN_TEST_TARGET"|"$KBN_TEST_OTHER")
        printf 'running ["node","server/server.js","--owner-setup-socket"]\\n'
        ;;
      *) exit 91 ;;
    esac
    ;;
  "container exec -it $KBN_TEST_TARGET node server/account-operator.js issue-setup-live")
    shift 4
    exec "$@"
    ;;
  *) exit 90 ;;
esac
`;

test("live Compose helper keeps the app running and issues a private, expiring, single-use setup code", {
  skip: process.platform !== "linux" || !existsSync("/usr/bin/script"),
  timeout: 35_000
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-os-"));
  const target = "a".repeat(64);
  const calls = path.join(dir, "calls");
  const data = path.join(dir, "data");
  const settings = {
    DATA_DIR: data, NODE_ENV: "test", AUTH_MODE: "required",
    SESSION_SECRET: "disposable-live-owner-setup-fixture",
    BCRYPT_ROUNDS: "4", LOGIN_RATE_LIMIT_MAX_ATTEMPTS: "100"
  };
  for (const [key, name] of Object.entries({
    KB_ROOT: "kb", DRAFTS_DIR: "drafts", SESSIONS_DIR: "sessions", LOGS_DIR: "logs",
    BACKUPS_DIR: "backups", AUDIT_DIR: "audit", FLAGS_FILE: "flags.json",
    APPROVALS_FILE: "approvals.json", USER_PREFERENCES_FILE: "preferences.json", VERSIONS_FILE: "versions.json"
  })) settings[key] = path.join(data, name);
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  Object.assign(process.env, settings);
  let runtime, http;
  t.after(async () => {
    if (http) await new Promise((resolve) => http.close(resolve));
    await runtime?.shutdown();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  await fs.writeFile(path.join(dir, "docker"), docker, { mode: 0o700 });
  await fs.writeFile(calls, "");
  const env = { ...process.env, PATH: dir + path.delimiter + process.env.PATH,
    KBN_TEST_TARGET: target, KBN_TEST_OLD: "b".repeat(64), KBN_TEST_OTHER: "c".repeat(64),
    KBN_TEST_DOCKER_CALLS: calls, KBN_TEST_SCENARIO: "single" };
  const terminal = (scenario = "single", input = "") => {
    const task = run("/usr/bin/script", ["-qec", helper, "/dev/null"], {
      cwd: project,
      env: { ...env, KBN_TEST_SCENARIO: scenario },
      timeout: 10_000
    });
    if (input) {
      let transcript = "";
      const answer = (chunk) => {
        transcript += chunk;
        if (transcript.includes("Enter a number or press Enter to cancel: ")) {
          task.child.stdout.off("data", answer);
          task.child.stdin.end(input);
        }
      };
      task.child.stdout.on("data", answer);
    } else {
      task.child.stdin.end();
    }
    return task;
  };
  const issue = async (scenario, input) => {
    const { stdout } = await terminal(scenario, input);
    const code = stdout.trim().split("\n").at(-1).trim();
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(code), "the interactive terminal should receive the setup code");
    if (!scenario) assert.ok(code === stdout.trim(), "a single match should issue without prompting");
    return code;
  };

  await assert.rejects(run("bash", ["tools/issue-owner-setup.sh"], { cwd: project, env }),
    (error) => error.stderr.includes("private interactive terminal"));
  assert.equal(await fs.readFile(calls, "utf8"), "");
  await assert.rejects(terminal("none"), (error) => error.stdout.includes("No running KB Navigator"));
  await assert.rejects(terminal("legacy"), (error) => error.stdout.includes("No running KB Navigator"));
  await assert.rejects(terminal("multiple", "\n"), (error) =>
    error.stdout.includes("Selection cancelled") &&
    error.stdout.includes("1) other-lab / other-lab-kbnavigator-1") &&
    error.stdout.includes("2) custom-owner-fixture / custom-owner-fixture-kbnavigator-1"));
  await assert.rejects(terminal("multiple", "3\n"), (error) => error.stdout.includes("Invalid selection"));
  await assert.rejects(terminal("mixed", "1\n"), (error) =>
    error.stdout.includes("1) old-lab / old-lab-kbnavigator-1 (interactive setup unavailable)") &&
    error.stdout.includes("The selected container does not support interactive Owner setup"));
  assert.ok(!(await fs.readFile(calls, "utf8")).includes("container exec"));

  runtime = await createApp({ liveOwnerSetup: true });
  const privateDir = path.join(data, ".kbn-persistence");
  const socket = path.join(privateDir, "owner-setup.sock");
  assert.equal((await fs.stat(privateDir)).mode & 0o777, 0o700);
  assert.ok((await fs.lstat(socket)).isSocket());
  http = runtime.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => http.once("listening", resolve));
  const url = "http://127.0.0.1:" + http.address().port;
  const redeem = (token) => fetch(url + "/api/setup/owner", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, username: "fixture-owner", password: "TestingSetup123!", confirmPassword: "TestingSetup123!" })
  });

  assert.equal((await fetch(url + "/api/ready")).status, 200);
  const expired = await issue();
  const issuedAt = Date.now();
  const clock = t.mock.method(Date, "now", () => issuedAt + 15 * 60 * 1000 + 1000);
  try {
    assert.equal((await redeem(expired)).status, 403);
  } finally {
    clock.mock.restore();
  }
  const superseded = await issue();
  const code = await issue("multiple", "2\n");
  assert.equal((await redeem(superseded)).status, 403);
  const attempts = await Promise.all([redeem(code), redeem(code)]);
  assert.deepEqual(attempts.map((response) => response.status).sort(), [200, 409]);
  assert.equal((await (await fetch(url + "/api/setup/status")).json()).needsSetup, false);
  await assert.rejects(terminal(), (error) =>
    error.stdout.includes("An Owner already exists") && !error.stdout.includes(code));
  assert.equal((await fetch(url + "/api/ready")).status, 200);

  const invocationLog = await fs.readFile(calls, "utf8");
  assert.ok(invocationLog.includes("container exec -it " + target + " node server/account-operator.js issue-setup-live"));
  assert.ok(!invocationLog.includes(code), "the code never appears in Docker arguments");
  for (const name of await fs.readdir(settings.LOGS_DIR)) {
    const file = path.join(settings.LOGS_DIR, name);
    if ((await fs.stat(file)).isFile()) {
      const log = await fs.readFile(file);
      assert.ok(![expired, superseded, code].some((token) => log.includes(token)), "logs must exclude setup codes");
    }
  }
  await new Promise((resolve) => http.close(resolve));
  http = undefined;
  await runtime.shutdown();
  runtime = undefined;
  await assert.rejects(fs.lstat(socket), { code: "ENOENT" });
});
