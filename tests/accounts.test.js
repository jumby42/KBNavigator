const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const bcrypt = require("bcrypt");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { UserService, emptyAccounts } = require("../server/services/user-service");
const { DEFAULT_ROLES, PERMISSIONS } = require("../server/services/permissions");
const { writeFileAtomic } = require("../server/utils/fs-utils");
const { ApprovalService } = require("../server/services/approval-service");
const { createApp } = require("../server/server");

const PASSWORD = "Testing123!";
async function withAccounts(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-accounts-"));
  const events = [];
  const config = {
    paths: { usersFileAbsolute: path.join(root, "users.json") },
    security: { bcryptRounds: 4 },
    passwordPolicy: { minLength: 8, requireCategories: 3, allowedSymbols: "!@#$_-" }
  };
  await fs.writeFile(config.paths.usersFileAbsolute, JSON.stringify(emptyAccounts()));
  const service = new UserService(config, { info: (...args) => events.push(args) });
  const setup = async (name = "owner") => {
    const ticket = await service.issueTicket("setup");
    assert.equal(
      (await service.initializeOwner({ username: name, password: PASSWORD, token: ticket.token })).ok,
      true
    );
    return (await service.getByUsername(name)).id;
  };
  try {
    await fn({ service, config, root, events, setup });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("bootstrap rejects absent/expired credentials and atomically permits only one concurrent Owner", async () => {
  await withAccounts(async ({ service, setup, events }) => {
    assert.equal(
      (await service.initializeOwner({ username: "intruder", password: PASSWORD })).statusCode,
      403
    );
    const expired = await service.issueTicket("setup");
    await service.transaction(async (d) => {
      d.tickets.setup.expiresAt = new Date(0).toISOString();
      return { ok: true };
    });
    assert.equal(
      (await service.initializeOwner({ username: "late", password: PASSWORD, token: expired.token })).ok,
      false
    );
    const ticket = await service.issueTicket("setup");
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        service.initializeOwner({ username: `owner${i}`, password: PASSWORD, token: ticket.token })
      )
    );
    assert.equal(results.filter((r) => r.ok).length, 1);
    const doc = await service.readDocument();
    assert.equal(doc.users.filter((u) => u.isOwner).length, 1);
    assert.equal(doc.tickets.setup, undefined);
    assert.equal(JSON.stringify(doc).includes(ticket.token), false);
    assert.equal(JSON.stringify(events).includes(ticket.token), false);
    assert.equal((await service.issueTicket("setup")).ok, false);
  });
});

test("custom roles cannot grant authority beyond the actor or create another Owner", async () => {
  await withAccounts(async ({ service, setup }) => {
    const owner = await setup();
    const admin = (
      await service.createUser({
        username: "admin",
        password: PASSWORD,
        role: "admin",
        actor: owner,
        isOwner: true
      })
    ).user;
    assert.equal(admin.isOwner, false);
    assert.equal(
      (await service.saveRole({ id: "all", permissions: Object.keys(PERMISSIONS) }, admin.id)).statusCode,
      403
    );
    assert.equal((await service.saveRole({ id: "admin", permissions: [] }, admin.id)).statusCode, 403);
    assert.equal((await service.saveRole({ id: "owner", permissions: [] }, owner)).ok, false);
    assert.equal((await service.saveRole({ id: "custom", permissions: [] }, admin.id)).ok, true);
    assert.equal(
      (
        await service.saveRole(
          { id: "custom", permissions: ["content.manage"] },
          admin.id
        )
      ).ok,
      true
    );
    const user = (
      await service.createUser({ username: "editor", password: PASSWORD, role: "custom", actor: admin.id })
    ).user;
    assert.equal(
      (await service.updateAccount(owner, { role: "user", disabled: true }, admin.id)).statusCode,
      403
    );
    assert.equal((await service.deleteUser(owner, owner)).statusCode, 403);
    assert.equal((await service.resetPassword(owner, admin.id)).statusCode, 403);
    assert.equal((await service.saveRole({ id: "all", permissions: [] }, owner)).ok, true);
    assert.equal(
      (await service.saveRole({ id: "all", permissions: Object.keys(PERMISSIONS), confirmSensitiveDelegation: true }, owner)).ok,
      true
    );
    assert.equal((await service.updateAccount(user.id, { role: "all" }, admin.id)).statusCode, 403);
    const all = (await service.createUser({ username: "all", password: PASSWORD, role: "all", actor: owner, confirmSensitiveDelegation: true }))
      .user;
    assert.equal((await service.deleteUser(owner, all.id)).statusCode, 403);
    assert.equal((await service.updateAccount(owner, { isOwner: false }, owner)).ok, false);
    assert.equal((await service.readDocument()).users.filter((u) => u.isOwner).length, 1);
  });
});

test("account rename/disable/delete/recreation preserves identity and revokes old bindings", async () => {
  await withAccounts(async ({ service, setup }) => {
    const owner = await setup();
    const first = (
      await service.createUser({ username: "alice", password: PASSWORD, role: "user", actor: owner })
    ).user;
    const oldKey = await service.sessionKey(await service.getById(first.id));
    assert.equal(
      (await service.updateAccount(first.id, { username: "renamed", displayName: "New name" }, owner)).ok,
      true
    );
    assert.equal((await service.getByUsername("renamed")).id, first.id);
    assert.notEqual(await service.sessionKey(await service.getById(first.id)), oldKey);
    await service.updateAccount(first.id, { disabled: true }, owner);
    assert.equal(await service.verifyCredentials("renamed", PASSWORD), null);
    await service.updateAccount(first.id, { disabled: false }, owner);
    assert.ok(await service.verifyCredentials("renamed", PASSWORD));
    assert.equal((await service.deleteUser(first.id, owner)).ok, true);
    assert.equal(await service.getById(first.id), null);
    const next = (
      await service.createUser({ username: "renamed", password: PASSWORD, role: "user", actor: owner })
    ).user;
    assert.notEqual(next.id, first.id);
    const tombstone = (await service.listUsers({ includeDeleted: true })).find((u) => u.id === first.id);
    assert.ok(tombstone.deletedAt);
    assert.equal((await service.readDocument()).users.find((u) => u.id === first.id).passwordHash, null);
  });
});

test("simultaneous account operations retain all writes and duplicate names fail safely", async () => {
  await withAccounts(async ({ service, setup }) => {
    const owner = await setup();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        service.createUser({ username: `person${i}`, password: PASSWORD, role: "user", actor: owner })
      )
    );
    assert.equal(
      results.every((r) => r.ok),
      true
    );
    const same = await Promise.all(
      ["Alice", "alice"].map((username) =>
        service.createUser({ username, password: PASSWORD, role: "user", actor: owner })
      )
    );
    assert.equal(same.filter((r) => r.ok).length, 1);
    assert.equal((await service.listUsers()).length, 10);
  });
});

test("failed account persistence is atomic and the queue remains usable", async () => {
  await withAccounts(async ({ service, config, setup }) => {
    const owner = await setup();
    const before = await fs.readFile(config.paths.usersFileAbsolute, "utf8");
    const original = fs.rename;
    fs.rename = async (from, to) => {
      if (to === config.paths.usersFileAbsolute) throw new Error("injected persistence failure");
      return original(from, to);
    };
    try {
      await assert.rejects(
        service.createUser({ username: "lost", password: PASSWORD, role: "user", actor: owner }),
        /injected/
      );
    } finally {
      fs.rename = original;
    }
    assert.equal(await fs.readFile(config.paths.usersFileAbsolute, "utf8"), before);
    assert.equal(
      (await service.createUser({ username: "kept", password: PASSWORD, role: "user", actor: owner })).ok,
      true
    );
  });
});

test("Owner recovery survives an older account snapshot and consumes a temporary credential once", async () => {
  await withAccounts(async ({ service, config, setup, events }) => {
    const owner = await setup();
    const old = await service.readDocument();
    const oldKey = await service.sessionKey(await service.getById(owner));
    await service.changePassword(owner, PASSWORD, "Different123!");
    // Model only the account-store integration boundary; full restore is #17.
    await writeFileAtomic(config.paths.usersFileAbsolute, JSON.stringify(old));
    const obsolete = await service.issueTicket("recovery");
    const ticket = await service.issueTicket("recovery");
    assert.equal((await service.recoverOwner(obsolete.token, "Recovered123!")).ok, false);
    const results = await Promise.all([
      service.recoverOwner(ticket.token, "Recovered123!"),
      service.recoverOwner(ticket.token, "Other123!")
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(await service.verifyCredentials("owner", PASSWORD), null);
    assert.ok(await service.verifyCredentials("owner", "Recovered123!"));
    assert.notEqual(await service.sessionKey(await service.getById(owner)), oldKey);
    const doc = await service.readDocument();
    assert.equal(doc.users.filter((u) => u.isOwner).length, 1);
    assert.ok(doc.events.some((e) => e.action === "owner_recovered"));
    assert.equal(JSON.stringify(events).includes(ticket.token), false);
    assert.equal(JSON.stringify(doc).includes("Recovered123!"), false);
  });
});

test("operator recovery uses private single-use files without logging credentials", async () => {
  await withAccounts(async ({ service, setup, root }) => {
    await setup();
    const ticketFile = path.join(root, "operator-ticket.json");
    const inputFile = path.join(root, "operator-input.json");
    const env = { ...process.env, DATA_DIR: root, BCRYPT_ROUNDS: "4", SESSION_SECRET: "operator-test" };
    const run = (...args) =>
      promisify(execFile)(process.execPath, ["server/account-operator.js", ...args], { env });
    const issued = await run("issue-recovery", ticketFile);
    const ticket = JSON.parse(await fs.readFile(ticketFile, "utf8"));
    assert.equal((issued.stdout + issued.stderr).includes(ticket.token), false);
    const before = (await service.readDocument()).tickets.recovery.digest;
    await assert.rejects(run("issue-recovery", ticketFile));
    assert.equal((await service.readDocument()).tickets.recovery.digest, before);
    await fs.writeFile(inputFile, JSON.stringify({ token: ticket.token, password: "Operator123!" }), {
      mode: 0o600
    });
    const recovered = await run("recover", inputFile);
    assert.equal((recovered.stdout + recovered.stderr).includes("Operator123!"), false);
    assert.ok(await service.verifyCredentials("owner", "Operator123!"));
    await assert.rejects(run("recover", inputFile));
  });
});

test("restoration activation preserves auditability, rotates authorization state, and invokes session revocation", async () => {
  await withAccounts(async ({ service, setup }) => {
    const owner = await setup();
    const original = await service.readDocument();
    const oldKey = await service.sessionKey(await service.getById(owner));
    await service.issueTicket("recovery");
    const staged = await service.prepareRestoredAccounts(original, { ownerChoice: "destination" });
    let revoked = 0;
    assert.equal(
      (
        await service.activateRestoredAccounts(staged, {
          invalidateAllSessions: async () => {
            revoked++;
          }
        })
      ).ok,
      true
    );
    assert.equal(revoked, 1);
    assert.notEqual(await service.sessionKey(await service.getById(owner)), oldKey);
    const doc = await service.readDocument();
    assert.notEqual(doc.epoch, staged.epoch);
    assert.deepEqual(doc.tickets, {});
    assert.ok(doc.events.some((e) => e.action === "owner_recovery_issued"));
    assert.ok(doc.events.some((e) => e.action === "restore_accounts_activated"));
    const conflict = structuredClone(original);
    conflict.users[0].createdAt = "2000-01-01T00:00:00.000Z";
    await assert.rejects(
      service.prepareRestoredAccounts(conflict, { ownerChoice: "destination" }),
      /provenance/
    );
  });
});

test("bcrypt truncation, temporary credential expiry and unsafe prototype stores fail closed", async () => {
  await withAccounts(async ({ service, setup, config }) => {
    const owner = await setup();
    assert.equal((await service.changePassword(owner, PASSWORD, "Aa1!" + "x".repeat(69))).ok, false);
    const user = (
      await service.createUser({ username: "alice", password: PASSWORD, role: "user", actor: owner })
    ).user;
    const reset = await service.resetPassword(user.id, owner);
    assert.ok(await service.verifyCredentials("alice", reset.tempPassword));
    await service.transaction(async (doc) => {
      doc.users.find((u) => u.id === user.id).temporaryExpiresAt = new Date(0).toISOString();
      return { ok: true };
    });
    assert.equal(await service.verifyCredentials("alice", reset.tempPassword), null);
    assert.equal((await service.changePassword(user.id, reset.tempPassword, "Changed123!")).ok, false);
    const before = await fs.readFile(config.paths.usersFileAbsolute, "utf8");
    await fs.writeFile(
      config.paths.usersFileAbsolute,
      JSON.stringify([{ username: "prototype", role: "obsolete" }])
    );
    await assert.rejects(service.initialize(), /Unsupported account store/);
    assert.equal(
      JSON.parse(await fs.readFile(config.paths.usersFileAbsolute, "utf8"))[0].username,
      "prototype"
    );
    await fs.writeFile(config.paths.usersFileAbsolute, before);
  });
});

test("restoration staging supports all Owner choices, rejects collisions, and invalidates old sessions/tickets", async () => {
  await withAccounts(async ({ service, setup, config }) => {
    const destination = await setup("destination");
    const before = await service.readDocument();
    const backup = structuredClone(before);
    backup.users[0].id = "u_12345678-1234-1234-1234-123456789abc";
    backup.users[0].username = "source";
    for (const ownerChoice of ["destination", "backup"]) {
      const staged = await service.prepareRestoredAccounts(backup, {
        ownerChoice,
        resetPassword: ownerChoice === "backup" ? "Restored123!" : undefined
      });
      assert.equal(staged.users.filter((u) => u.isOwner).length, 1);
      assert.equal(
        staged.users.find((u) => u.isOwner).id,
        ownerChoice === "destination" ? destination : backup.users[0].id
      );
      assert.notEqual(staged.epoch, before.epoch);
      assert.notEqual(staged.epoch, backup.epoch);
      assert.deepEqual(staged.tickets, {});
      if (ownerChoice === "backup")
        assert.equal(
          await bcrypt.compare("Restored123!", staged.users.find((u) => u.isOwner).passwordHash),
          true
        );
      else assert.equal(staged.users.find((u) => u.isOwner).passwordHash, before.users[0].passwordHash);
    }
    assert.deepEqual(await service.readDocument(), before); // staging never mutates the installation
    const conflict = structuredClone(backup);
    conflict.users[0].username = "destination";
    await assert.rejects(
      service.prepareRestoredAccounts(conflict, { ownerChoice: "destination" }),
      /collision/
    );
    await writeFileAtomic(config.paths.usersFileAbsolute, JSON.stringify(emptyAccounts()));
    await assert.rejects(service.prepareRestoredAccounts(backup, { ownerChoice: "backup" }), /choice/);
    const staged = await service.prepareRestoredAccounts(backup, {
      ownerChoice: "new",
      newOwner: { username: "newowner", password: PASSWORD }
    });
    assert.equal(staged.users.filter((u) => u.isOwner).length, 1);
    assert.equal(staged.users.find((u) => u.isOwner).username, "newowner");
    assert.ok(staged.users.some((u) => u.id === backup.users[0].id && !u.isOwner));
  });
});

test("HTTP security: sessions, permissions, identity reuse and private-content recovery", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-account-http-"));
  const values = {
    DATA_DIR: root,
    KB_ROOT: path.join(root, "kb"),
    DRAFTS_DIR: path.join(root, "drafts"),
    SESSIONS_DIR: path.join(root, "sessions"),
    LOGS_DIR: path.join(root, "logs"),
    BACKUPS_DIR: path.join(root, "backups"),
    AUDIT_DIR: path.join(root, "audit"),
    FLAGS_FILE: path.join(root, "flags.json"),
    APPROVALS_FILE: path.join(root, "approvals.json"),
    USER_PREFERENCES_FILE: path.join(root, "prefs.json"),
    VERSIONS_FILE: path.join(root, "versions.json"),
    AUTH_MODE: "optional",
    SESSION_SECRET: "isolated-http-account-test",
    BCRYPT_ROUNDS: "4",
    LOGIN_RATE_LIMIT_MAX_ATTEMPTS: "100",
    NODE_ENV: "test"
  };
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  let runtime, server;
  try {
    runtime = await createApp();
    server = runtime.app.listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const client = () => {
      let cookie = "";
      const call = async (method, url, body) => {
        if (method === "PUT" && url.startsWith("/api/admin/solution?")) {
          const current = await call("GET", url.replace("/solution?", "/solution/view?"));
          const draft = await call("GET", url.replace("/solution?", "/solution/draft?"));
          body = { ...body, expectedRevision: current.json.revisionId, expectedDraftRevision: draft.json.draftRevision };
        }
        if (["POST", "DELETE"].includes(method) && url.startsWith("/api/admin/solution/draft?")) {
          const draft = await call("GET", url);
          body = { ...body, expectedDraftRevision: draft.json.draftRevision };
        }
        const res = await fetch(base + url, {
          method,
          headers: { "Content-Type": "application/json", cookie },
          body: body ? JSON.stringify(body) : undefined
        });
        if (res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie").split(";")[0];
        const raw = await res.text();
        let json;
        try {
          json = JSON.parse(raw);
        } catch {
          json = { raw };
        }
        return { status: res.status, json };
      };
      call.cookie = () => cookie;
      return call;
    };
    const owner = client(),
      anonymous = client();
    assert.equal(
      (
        await anonymous("POST", "/api/setup/owner", {
          username: "intruder",
          password: PASSWORD,
          confirmPassword: PASSWORD
        })
      ).status,
      403
    );
    const ticket = await runtime.userService.issueTicket("setup");
    assert.equal(
      (
        await owner("POST", "/api/setup/owner", {
          username: "owner",
          password: PASSWORD,
          confirmPassword: PASSWORD,
          token: ticket.token
        })
      ).status,
      200
    );
    await owner("POST", "/api/auth/login", { username: "owner", password: PASSWORD });
    const priorCookie = owner.cookie();
    await owner("POST", "/api/auth/login", { username: "owner", password: PASSWORD });
    assert.notEqual(owner.cookie(), priorCookie);
    const create = async (username, role = "admin") => {
      const r = await owner("POST", "/api/management/users/", { username, password: PASSWORD, role });
      assert.equal(r.status, 200);
      return r.json.user;
    };
    const alice = await create("alice"),
      bob = await create("bob", "user"),
      admin = await create("admin", "admin");
    const a = client(),
      otherDevice = client(),
      b = client(),
      adminClient = client();
    for (const c of [a, otherDevice])
      await c("POST", "/api/auth/login", { username: "alice", password: PASSWORD });
    await b("POST", "/api/auth/login", { username: "bob", password: PASSWORD });
    await adminClient("POST", "/api/auth/login", { username: "admin", password: PASSWORD });
    assert.equal(
      (
        await adminClient("POST", "/api/management/roles/", {
          id: "escalation",
          permissions: Object.keys(PERMISSIONS)
        })
      ).status,
      403
    );
    assert.equal(
      (
        await adminClient("POST", "/api/management/users/delete", {
          id: (await owner("GET", "/api/auth/me")).json.user.id,
          confirm: true
        })
      ).status,
      403
    );
    assert.equal((await b("POST", "/api/admin/trash/purge", { trashPath: "anything", confirm: true })).status, 403);
    assert.equal((await b("POST", "/api/admin/delete", { path: "anything", confirmRecursive: true })).status, 403);
    assert.equal((await b("GET", "/api/admin/reviews/pending")).status, 403);
    assert.equal(
      (await owner("POST", "/api/admin/topic", { name: "Accounts", question: "Test?" })).status,
      200
    );
    assert.equal(
      (
        await owner("POST", "/api/admin/answer", {
          parentPath: "Accounts",
          answerName: "Case",
          kind: "solution"
        })
      ).status,
      200
    );
    await a("GET", "/api/admin/solution?path=Accounts/Case");
    await a("POST", "/api/admin/solution/draft?path=Accounts/Case", {
      content: "retained private draft"
    });
    const submissionStore = new ApprovalService(runtime.config, { info() {} });
    assert.equal((await submissionStore.submitOrUpdatePending({
      path: "Accounts/Case", submittedBy: alice.id, contentMarkdown: "retained submission"
    })).ok, true);
    await a("POST", "/api/ui/preferences/display", { theme: "dark" });
    assert.equal((await b("GET", "/api/admin/solution/draft?path=Accounts/Case")).status, 403);
    const bobEdit = await b("GET", "/api/admin/solution?path=Accounts/Case");
    assert.equal(bobEdit.status, 403);
    assert.equal(JSON.stringify(bobEdit).includes("retained private"), false);
    await b("POST", "/api/admin/lock/release", { path: "Accounts/Case" });
    const flag = (await owner("POST", "/api/management/flags/", {
      name: "Private", colorClass: "#555555"
    })).json.flag;
    assert.equal((await owner("PUT", "/api/admin/solution/flags?path=Accounts/Case", { flagNames: [flag.id] })).status, 200);
    assert.equal((await owner("POST", "/api/management/users/update", {
      id: alice.id, username: "renamed", role: "user", flagOverrides: { [flag.id]: "allow" }
    })).status, 200);
    assert.equal((await a("GET", "/api/auth/me")).json.ok, false);
    assert.equal((await otherDevice("GET", "/api/auth/me")).json.ok, false);
    await a("POST", "/api/auth/login", { username: "renamed", password: PASSWORD });
    assert.equal((await a("GET", "/api/ui/preferences/display")).json.display.theme, "dark");
    assert.equal((await a("GET", "/api/node?path=Accounts/Case")).json.restricted, false);
    await owner("POST", "/api/management/users/delete", { id: alice.id, confirm: true });
    const recreated = await create("renamed", "user");
    assert.notEqual(recreated.id, alice.id);
    await a("POST", "/api/auth/login", { username: "renamed", password: PASSWORD });
    assert.equal((await a("GET", "/api/ui/preferences/display")).json.display.theme, "light");
    assert.equal((await a("GET", "/api/node?path=Accounts/Case")).json.type, "missing");
    const retained = await owner("GET", "/api/admin/drafts");
    assert.ok(retained.json.drafts.some((d) => d.owner === alice.id));
    assert.equal((await owner("POST", "/api/management/users/update", { id: bob.id, role: "admin" })).status, 200);
    await b("POST", "/api/auth/login", { username: "bob", password: PASSWORD });
    assert.equal(
      (await owner("POST", "/api/admin/drafts/reassign", { path: "Accounts/Case", ownerId: bob.id })).status,
      200
    );
    assert.equal((await b("GET", "/api/admin/solution/draft?path=Accounts/Case")).status, 200);
    const submissions = JSON.parse(await fs.readFile(values.APPROVALS_FILE, "utf8")).submissions;
    assert.ok(
      submissions.some((s) => s.submittedBy === alice.id && s.contentMarkdown.includes("retained submission"))
    );
    const draft = JSON.parse(
      await fs.readFile(path.join(values.DRAFTS_DIR, (await fs.readdir(values.DRAFTS_DIR))[0]), "utf8")
    );
    assert.equal(draft.originalOwner, alice.id);
    // Revocation is queued before a second device's protected mutation.
    const revoke = owner("POST", "/api/management/users/update", { id: bob.id, role: "user" });
    const staleMutation = b("POST", "/api/admin/topic", { name: "MustNotExist", question: "No?" });
    assert.equal((await revoke).status, 200);
    assert.equal((await staleMutation).status, 401);
    assert.equal(
      await fs.stat(path.join(values.KB_ROOT, "MustNotExist")).then(
        () => true,
        () => false
      ),
      false
    );
    const reset = await owner("POST", "/api/management/users/reset-password", { id: admin.id });
    assert.equal((await adminClient("GET", "/api/auth/me")).json.ok, false);
    await adminClient("POST", "/api/auth/login", { username: "admin", password: reset.json.tempPassword });
    // Login succeeds before browser boot asks whether the installation exists.
    const resetIdentity = await adminClient("GET", "/api/auth/me");
    assert.equal(resetIdentity.json.ok, true);
    assert.equal(resetIdentity.json.user.id, admin.id);
    assert.equal(resetIdentity.json.user.mustChangePassword, true);
    const installation = await adminClient("GET", "/api/setup/status");
    assert.equal(installation.status, 200);
    assert.equal(installation.json.needsSetup, false);
    assert.equal((await adminClient("GET", "/api/management/users/")).status, 403);
    assert.equal((await adminClient("GET", "/API/MANAGEMENT/USERS/")).status, 403);
    assert.equal(
      (
        await adminClient("POST", "/api/user/change-password", {
          oldPassword: reset.json.tempPassword,
          newPassword: "Changed123!"
        })
      ).status,
      200
    );
    await adminClient("POST", "/api/auth/login", { username: "admin", password: "Changed123!" });
    const admin2 = client();
    await admin2("POST", "/api/auth/login", { username: "admin", password: "Changed123!" });
    const changedThroughAuth = await adminClient("POST", "/api/auth/change-password", {
      oldPassword: "Changed123!",
      newPassword: "Again123!"
    });
    assert.equal(changedThroughAuth.status, 200);
    assert.deepEqual(changedThroughAuth.json, { ok: true });
    assert.equal((await admin2("GET", "/api/auth/me")).json.ok, false);
    // Reproduce the default-User UAT sequence using a fresh private-session jar.
    const uatUser = await create("uat_user", "user");
    const uat = client();
    assert.equal(
      (await uat("POST", "/api/auth/login", { username: "uat_user", password: PASSWORD })).status,
      200
    );
    await owner("POST", "/api/management/users/update", { id: uatUser.id, disabled: true });
    assert.equal((await uat("GET", "/api/auth/me")).json.ok, false);
    assert.equal(
      (await uat("POST", "/api/auth/login", { username: "uat_user", password: PASSWORD })).status,
      401
    );
    await owner("POST", "/api/management/users/update", { id: uatUser.id, disabled: false });
    assert.equal(
      (await uat("POST", "/api/auth/login", { username: "uat_user", password: PASSWORD })).status,
      200
    );
    const temporary = await owner("POST", "/api/management/users/reset-password", { id: uatUser.id });
    assert.equal((await uat("GET", "/api/auth/me")).json.ok, false);
    const freshPrivateSession = client();
    assert.equal((await freshPrivateSession("GET", "/api/setup/status")).json.needsSetup, false);
    const tempLogin = await freshPrivateSession("POST", "/api/auth/login", {
      username: "uat_user",
      password: temporary.json.tempPassword
    });
    assert.equal(tempLogin.status, 200);
    assert.equal(tempLogin.json.user.id, uatUser.id);
    assert.equal(tempLogin.json.user.mustChangePassword, true);
    for (const endpoint of ["/api/setup/status", "/API/SETUP/STATUS/"]) {
      const status = await freshPrivateSession("GET", endpoint);
      assert.equal(status.status, 200);
      assert.equal(status.json.needsSetup, false);
    }
    assert.equal((await freshPrivateSession("GET", "/api/topics")).status, 403);
    assert.equal((await freshPrivateSession("POST", "/api/setup/owner", {})).status, 403);
    assert.equal((await owner("GET", "/api/auth/me")).json.user.isOwner, true);
    assert.equal(
      (
        await freshPrivateSession("POST", "/api/user/change-password", {
          oldPassword: temporary.json.tempPassword,
          newPassword: "Permanent123!"
        })
      ).status,
      200
    );
    assert.equal((await freshPrivateSession("GET", "/api/auth/me")).json.ok, false);
    assert.equal(
      (
        await freshPrivateSession("POST", "/api/auth/login", {
          username: "uat_user",
          password: temporary.json.tempPassword
        })
      ).status,
      401
    );
    assert.equal(
      (
        await freshPrivateSession("POST", "/api/auth/login", {
          username: "uat_user",
          password: "Permanent123!"
        })
      ).status,
      200
    );
    assert.equal((await freshPrivateSession("GET", "/api/setup/status")).json.needsSetup, false);
    assert.equal((await freshPrivateSession("GET", "/api/auth/me")).json.user.mustChangePassword, false);
    assert.equal((await anonymous("POST", "/api/auth/recover", {})).status, 404);
    assert.equal((await anonymous("POST", "/api/setup/recovery", {})).status, 404);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    if (runtime) await runtime.shutdown();
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
