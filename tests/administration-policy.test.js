const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { operationId, removeRecord } = require("../server/persistence/journal");
const { createApp } = require("../server/server");
const PASSWORD = "Testing123!";
const EDITOR = ["content.manage"];

async function withRuntime(run, appOptions) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kbn-policy-"));
  const values = { DATA_DIR: root, AUTH_MODE: "required", NODE_ENV: "test",
    SESSION_SECRET: "isolated-policy-tests", BCRYPT_ROUNDS: "4", LOGIN_RATE_LIMIT_MAX_ATTEMPTS: "200" };
  for (const [key, name] of Object.entries({ KB_ROOT:"kb", DRAFTS_DIR:"drafts", SESSIONS_DIR:"sessions",
    LOGS_DIR:"logs", BACKUPS_DIR:"backups", AUDIT_DIR:"audit", FLAGS_FILE:"flags.json",
    APPROVALS_FILE:"approvals.json", USER_PREFERENCES_FILE:"prefs.json", VERSIONS_FILE:"versions.json" }))
    values[key] = path.join(root, name);
  const previous = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  Object.assign(process.env, values);
  let runtime, server;
  try {
    runtime = await createApp(appOptions);
    server = runtime.app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const client = () => {
      let cookie = "";
      return async (method, url, body, headers = {}) => {
        const response = await fetch(base + url, {method, headers:{"Content-Type":"application/json",cookie,...headers},
          body: body === undefined ? undefined : JSON.stringify(body)});
        if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
        const raw = await response.text();
        let json; try { json = JSON.parse(raw); } catch { json = {raw}; }
        return {status:response.status,json};
      };
    };
    const service = runtime.userService;
    const ticket = await service.issueTicket("setup");
    assert.equal((await service.initializeOwner({username:"owner",password:PASSWORD,token:ticket.token})).ok,true);
    const owner = client();
    assert.equal((await owner("POST","/api/auth/login",{username:"owner",password:PASSWORD})).status,200);
    const account = async (username, role = "user") => {
      const result = await owner("POST","/api/management/users/",{username,password:PASSWORD,role,confirmSensitiveDelegation:true});
      assert.equal(result.status,200,JSON.stringify(result.json));
      const call = client();
      assert.equal((await call("POST","/api/auth/login",{username,password:PASSWORD})).status,200);
      return {user:result.json.user,call};
    };
    const role = async (id, permissions) => {
      assert.equal((await owner("POST","/api/management/roles/",{id,name:id,permissions:[]})).status,200);
      const result = await owner("POST","/api/management/roles/",{id,name:id,permissions,confirmSensitiveDelegation:true});
      assert.equal(result.status,200,JSON.stringify(result.json));
    };
    await run({runtime,service,root,values,owner,account,role,client});
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (runtime) await runtime.shutdown();
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(root,{recursive:true,force:true});
  }
}

test("account delegation is strictly lower, scope-aware, and cannot launder administrator resets", async () => {
  await withRuntime(async ({owner,account,role,runtime,values}) => {
    const manager = await account("manager","admin"), peer = await account("peer","admin");
    for (const [operation,body] of [["update",{disabled:true}],["delete",{confirm:true}],["reset-password",{}]])
      assert.equal((await manager.call("POST","/api/management/users/"+operation,{id:peer.user.id,...body})).status,403);
    assert.equal((await manager.call("POST","/api/management/users/",{username:"newpeer",password:PASSWORD,role:"admin"})).status,403);
    await role("editor",EDITOR);
    const editor = await account("editor","editor"), reader = await account("reader");
    assert.equal((await manager.call("POST","/api/management/users/reset-password",{id:editor.user.id})).status,403);
    assert.equal((await manager.call("POST","/api/management/users/update",{id:editor.user.id,role:"user"})).status,200);
    assert.equal((await manager.call("POST","/api/management/users/reset-password",{id:editor.user.id})).status,403);
    assert.equal((await owner("POST","/api/management/users/reset-password",{id:editor.user.id})).status,200);
    const temporary = await manager.call("POST","/api/management/users/reset-password",{id:reader.user.id});
    assert.equal(temporary.status,200);
    assert.equal((await reader.call("GET","/api/auth/me")).json.ok,false);
    await reader.call("POST","/api/auth/login",{username:"reader",password:temporary.json.tempPassword});
    assert.equal((await reader.call("GET","/api/setup/status")).json.needsSetup,false);
    assert.equal((await reader.call("GET","/api/topics")).status,403);
    assert.equal((await reader.call("POST","/api/user/change-password",{oldPassword:temporary.json.tempPassword,newPassword:"Permanent123!"})).status,200);
    await role("limited",["accounts.manage"]);
    const limited = await account("limited","limited");
    const policy = {name:".private",message:"Private policy",colorClass:"text-danger"};
    const flag = (await owner("POST","/api/management/flags/",policy)).json.flag;
    assert.equal((await owner("POST","/api/management/users/update",{
      id: reader.user.id, flagOverrides: { [flag.id]: "allow" }
    })).status,200);
    for (const action of ["reset-password","update"])
      assert.equal((await limited.call("POST","/api/management/users/"+action,{id:reader.user.id,username:"taken"})).status,403);
    assert.equal((await limited.call("POST","/api/management/users/update",{id:reader.user.id,role:"limited"})).status,403);
    assert.equal((await owner("POST","/api/management/roles/",{id:"user",permissions:[],flagGrants:[flag.id]})).status,200);
    assert.equal((await limited.call("POST","/api/management/users/",{username:"backdoor",password:PASSWORD,role:"user"})).status,403);
    assert.equal((await limited.call("POST","/api/management/roles/",{id:"user",name:"User",permissions:[]})).status,403);
    // No denied action created credentials or changed account identity.
    assert.equal(await runtime.userService.getByUsername("backdoor"),null);
    assert.ok((await fs.readFile(values.FLAGS_FILE,"utf8")).includes(reader.user.id) === false);
    const accountsBefore = await fs.readFile(path.join(values.DATA_DIR,"users.json"),"utf8");
    await fs.writeFile(values.FLAGS_FILE,"{broken policy");
    assert.equal((await limited.call("POST","/api/management/users/update",{id:reader.user.id,username:"unsafe"})).status,500);
    assert.equal(await fs.readFile(path.join(values.DATA_DIR,"users.json"),"utf8"),accountsBefore);
  });
});

test("fixed roles, empty custom roles, reserved names and sensitive delegation fail closed without writes", async () => {
  await withRuntime(async ({owner,account,role,service,values}) => {
    for (const permissions of [["content.edit"],["content.review"],["drafts.recover"],["locks.manage"],["flags.manage"]]) {
      const before = await fs.readFile(path.join(values.DATA_DIR,"users.json"),"utf8");
      assert.equal((await owner("POST","/api/management/roles/",{id:"invalid",permissions})).status,400);
      assert.equal(await fs.readFile(path.join(values.DATA_DIR,"users.json"),"utf8"),before);
    }
    for (const name of ["Owner","owner","Admin","User","\uff2f\uff57\uff4e\uff45\uff52","O\u200bwner"])
      assert.equal((await owner("POST","/api/management/roles/",{id:"imposter",name,permissions:[]})).status,400);
    assert.equal((await owner("POST","/api/management/roles/",{id:"sensitive",permissions:["backups.manage"]})).status,400);
    assert.equal((await owner("POST","/api/management/roles/",{id:"admin",permissions:[]})).status,403);
    assert.equal((await owner("POST","/api/management/roles/",{id:"user",permissions:["settings.manage"]})).status,400);
    await role("sensitive",["accounts.manage","backups.manage","audit.manage"]);
    assert.equal((await owner("POST","/api/management/users/",{username:"unconfirmed",password:PASSWORD,role:"sensitive"})).status,400);
    const delegate = await account("delegate","sensitive");
    assert.ok(delegate.user.permissions.includes("backups.manage"));
    assert.equal((await delegate.call("POST","/api/management/roles/",{id:"copy",permissions:["backups.manage"],confirmSensitiveDelegation:true})).status,403);
    assert.equal((await delegate.call("POST","/api/management/users/",{username:"copy",password:PASSWORD,role:"sensitive",confirmSensitiveDelegation:true})).status,403);
    await service.transaction(async doc => {doc.roles.push({id:"legacy",name:"Legacy",permissions:["backups.manage"],flagGrants:[]});return {ok:true};});
    const legacy = await account("legacy","legacy");
    assert.equal(legacy.user.permissions.includes("backups.manage"),false);
    assert.equal((await legacy.call("GET","/api/management/backups/settings")).status,403);
  });
});

test("unified settings and audit, sensitive confirmations and deleted attribution", async () => {
  await withRuntime(async ({owner,account,role,runtime}) => {
    for (const [id,permissions] of Object.entries({appearance:["settings.manage"],approvals:["settings.manage"],retention:["audit.manage"],auditor:["audit.manage"],backups:["backups.manage"]}))
      await role(id,permissions);
    const appearance = await account("appearance","appearance"), approvals = await account("approvals","approvals");
    assert.equal((await appearance.call("POST","/api/management/flags/settings",{autoContrastStrictness:5})).status,200);
    assert.equal((await appearance.call("POST","/api/management/flags/settings",{autoContrastStrictness:"bad"})).status,400);
    assert.equal((await appearance.call("POST","/api/management/flags/",{name:".forbidden"})).status,403);
    assert.equal((await approvals.call("POST","/api/management/approvals/settings",{flagEditsRequireApproval:true})).status,200);
    assert.equal((await approvals.call("GET","/api/management/flags/")).status,403);
    const retention = await account("retention","retention");
    assert.equal((await retention.call("GET","/api/management/audit/settings")).status,200);
    assert.equal((await retention.call("GET","/api/admin/audit/events")).status,200);
    assert.equal((await retention.call("POST","/api/management/audit/settings",{retentionDays:1})).status,400);
    assert.equal((await retention.call("POST","/api/management/audit/settings",{retentionDays:1,confirmPrune:true})).status,200);
    const retired = await account("history_name");
    await owner("POST","/api/management/users/delete",{id:retired.user.id,confirm:true});
    await account("history_name");
    await runtime.auditService.appendEvent({actor:retired.user.id,role:"user",action:"attribution_check",target:"test",status:"success"});
    const auditor = await account("auditor","auditor");
    const events = await auditor.call("GET","/api/admin/audit/events?action=attribution_check");
    assert.equal(events.status,200);
    assert.equal(events.json.rows[0].actorLabel,"history_name (deleted account)");
    assert.match((await auditor.call("GET","/api/admin/audit/export.csv?action=attribution_check")).json.raw,/history_name \(deleted account\)/);
    assert.equal((await auditor.call("GET","/api/accounts/directory")).status,200);
    const backups = await account("backups","backups");
    assert.equal((await backups.call("GET","/api/management/backups/settings")).status,200);
    assert.equal((await backups.call("GET","/api/management/backups/download/missing.zip")).status,400);
    assert.equal((await backups.call("DELETE","/api/management/backups/runs/missing")).status,400);
    assert.equal((await backups.call("POST","/api/management/backups/restore",{})).status,403);
  });
});

test("scoped content managers can release scoped locks while drafts and diagnostics remain protected", async () => {
  await withRuntime(async ({owner,account,role,values,runtime}) => {
    await role("locks",EDITOR);
    await role("recovery",["drafts.recover"]);
    const locks = await account("locks","locks"), recovery = await account("recovery","recovery");
    const author = await account("author","admin"), admin = await account("admin-peer","admin");
    await owner("POST","/api/admin/topic",{name:"Private",question:"Question?"});
    await owner("POST","/api/admin/convert/node-to-solution",{path:"Private",confirmDestructive:true});
    const opened = await author.call("GET","/api/admin/solution?path=Private");
    assert.equal((await author.call("POST","/api/admin/solution/draft?path=Private",{
      content:"Private secret", expectedDraftRevision:opened.json.draftRevision
    })).status,200);
    const draftFile = path.join(values.DRAFTS_DIR,(await fs.readdir(values.DRAFTS_DIR))[0]);
    const before = await fs.readFile(draftFile,"utf8");
    await fs.writeFile(path.join(values.KB_ROOT,"Private",".lock"),JSON.stringify({owner:author.user.id,createdAt:new Date(0).toISOString(),expiresAt:new Date(0).toISOString()}));
    assert.equal((await recovery.call("POST","/api/admin/lock/force-release",{path:"Private",type:"solution",confirm:true})).status,403);
    assert.equal((await locks.call("POST","/api/admin/lock/force-release",{path:"Private",type:"solution",confirm:true})).status,200);
    for (const [method, url] of [
      ["GET", "/api/admin/integrity/scan"], ["GET", "/api/admin/integrity/stream"],
      ["GET", "/api/admin/search/index/status"], ["POST", "/api/admin/search/index/rebuild"],
      ["DELETE", "/api/admin/integrity/history"]
    ]) assert.equal((await admin.call(method,url)).status,403);
    assert.equal((await admin.call("POST","/api/admin/lock/force-release",{path:"Private",type:"solution",confirm:true})).status,200);
    assert.equal((await locks.call("GET","/api/admin/solution/draft?path=Private")).json.draftExists,false);
    assert.equal((await locks.call("POST","/api/admin/solution/draft?path=Private",{content:"overwrite"})).status,404);
    assert.equal((await locks.call("PUT","/api/admin/solution?path=Private",{content:"publish overwrite"})).status,404);
    assert.equal((await locks.call("POST","/api/admin/drafts/reassign",{path:"Private",ownerId:locks.user.id})).status,403);
    assert.equal((await recovery.call("GET","/api/admin/solution/draft?path=Private")).status,403);
    assert.equal((await admin.call("GET","/api/admin/solution/draft?path=Private")).json.draftExists,false);
    assert.ok((await admin.call("GET","/api/admin/drafts")).json.drafts.some((draft)=>draft.path==="Private"));
    assert.equal(await fs.readFile(draftFile,"utf8"),before);
    const events = await owner("GET","/api/admin/audit/events?action=draft_recovery_read");
    assert.ok(events.json.rows.some(row => row.actor === admin.user.id));
    assert.ok(runtime.userService);
  });
});

test("role reassignment includes disabled accounts, rejects stale plans and checks retry authority", async () => {
  await withRuntime(async ({ owner, account, role, service }) => {
    await role("coordinator", ["accounts.manage", "settings.manage"]);
    await role("retired", []);
    const manager = await account("coordinator", "coordinator");
    const target = await account("reassignment", "retired");
    const change = { id: "retired", replacementId: "user" };
    const plan = (await manager.call("POST", "/api/management/roles/delete-plan", change)).json;
    assert.equal(plan.ok, true);
    assert.equal((await owner("POST", "/api/management/users/update", {
      id: target.user.id, disabled: true
    })).status, 200);
    assert.equal((await manager.call("POST", "/api/management/roles/delete", {
      ...change, version: plan.version
    })).status, 409);

    const fresh = (await manager.call("POST", "/api/management/roles/delete-plan", change)).json;
    assert.deepEqual(fresh.changes.map(({ id }) => id), [target.user.id]);
    const idempotency = { "Idempotency-Key": operationId() };
    const parameters = { ...change, version: fresh.version };
    const remove = () => manager.call("POST", "/api/management/roles/delete", parameters, idempotency);
    assert.equal((await remove()).status, 200);
    const persisted = await service.getById(target.user.id);
    assert.equal(persisted.disabled, true);
    assert.equal(persisted.role, "user");
    assert.equal((await remove()).json.replayed, true);

    // Authority changes even when the manager keeps the same functional umbrella.
    assert.equal((await owner("POST", "/api/management/roles/", {
      id: "coordinator", permissions: ["accounts.manage"]
    })).status, 200);
    assert.equal((await manager.call("POST", "/api/auth/login", {
      username: "coordinator", password: PASSWORD
    })).status, 200);
    assert.equal((await remove()).status, 403);
  });
});

test("restoring a role definition cannot revive a session bound to its earlier revision", async () => {
  await withRuntime(async ({ owner, account, role, service, values }) => {
    await role("settings", ["settings.manage"]);
    const { call, user } = await account("role-member", "settings");
    const sessions = await fs.readdir(values.SESSIONS_DIR);
    let saved;
    for (const name of sessions) {
      const raw = await fs.readFile(path.join(values.SESSIONS_DIR, name), "utf8");
      if (JSON.parse(raw).user?.id === user.id) saved = { name, raw };
    }
    assert.ok(saved);
    const oldKey = await service.sessionKey(await service.getById(user.id));
    for (const permissions of [[], ["settings.manage"]]) {
      const result = await owner("POST", "/api/management/roles/", { id: "settings", permissions });
      assert.equal(result.status, 200);
    }
    assert.notEqual(await service.sessionKey(await service.getById(user.id)), oldKey);
    await fs.writeFile(path.join(values.SESSIONS_DIR, saved.name), saved.raw);
    assert.equal((await call("GET", "/api/auth/me")).json.ok, false);
  });
});

test("flag deletion requires complete fresh scope, stages references, and redacts private impact", async () => {
  let marker, revision = "initial", complete = false, authorized = false, staged = true;
  const policy = {
    async inspect() {
      return { complete, version: revision, targets: [
        { state: "live", private: false, authorized },
        { state: "retained", private: true, authorized, path: "private-draft-fixture" }
      ] };
    },
    async stageRemoval() {
      await removeRecord(marker);
      return staged;
    }
  };

  await withRuntime(async ({ owner, account, role, service, values }) => {
    const flag = (await owner("POST", "/api/management/flags/", {
      name: "Restricted", colorClass: "#555555"
    })).json.flag;
    await role("flag-manager", ["flags.manage"]);
    assert.equal((await owner("POST", "/api/management/roles/", {
      id: "flag-manager", permissions: ["flags.manage"], flagGrants: [flag.id]
    })).status, 200);
    const manager = await account("flag-manager", "flag-manager");
    const reader = await account("flag-reader");
    assert.equal((await owner("POST", "/api/management/roles/", {
      id: "user", permissions: [], flagGrants: [flag.id]
    })).status, 200);
    assert.equal((await owner("POST", "/api/management/users/update", {
      id: reader.user.id, flagOverrides: { [flag.id]: "deny" }
    })).status, 200);

    const folder = path.join(values.KB_ROOT, "Disposable");
    await fs.mkdir(folder);
    marker = path.join(folder, "." + flag.id);
    await fs.writeFile(marker, "");
    const request = { id: flag.id };
    const preview = (client) => client("POST", "/api/management/flags/delete-plan", request);
    assert.equal((await preview(owner)).status, 403);
    complete = true;
    assert.equal((await preview(manager.call)).status, 403);
    authorized = true;
    const initial = (await preview(manager.call)).json;
    assert.deepEqual(initial.counts, { live: 1, retained: 0 });
    assert.doesNotMatch(JSON.stringify(initial), /private-draft-fixture/);
    revision = "different retained snapshot";
    const gone = (version, headers) => manager.call("POST", "/api/management/flags/delete", { ...request, version }, headers);
    assert.equal((await gone(initial.version)).status, 409);
    await fs.access(marker);

    const fresh = (await preview(manager.call)).json;
    staged = false;
    assert.equal((await gone(fresh.version)).status, 403);
    await fs.access(marker);
    staged = true;
    const headers = { "Idempotency-Key": operationId() };
    assert.equal((await gone(fresh.version, headers)).status, 200);
    await assert.rejects(fs.access(marker), { code: "ENOENT" });
    assert.equal((await manager.call("GET", "/api/auth/me")).json.ok, false);
    assert.equal((await manager.call("POST", "/api/auth/login", {
      username: "flag-manager", password: PASSWORD
    })).status, 200);
    assert.equal((await gone(fresh.version, headers)).status, 403);
    const current = await service.readDocument();
    assert.deepEqual(current.roles.find(({ id }) => id === "user").flagGrants, []);
    assert.deepEqual((await service.getById(reader.user.id)).flagOverrides, {});
    assert.deepEqual(JSON.parse(await fs.readFile(values.FLAGS_FILE)).flags, []);
  }, { affectedContentPolicy: policy });
});
