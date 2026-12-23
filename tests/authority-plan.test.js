const test = require("node:test");
const assert = require("node:assert/strict");
const { planAuthorityUpgrade, verifyApprovedPlan } = require("../server/upgrade/authority-plan");
const { DEFAULT_ROLES } = require("../server/upgrade/legacy-authority");

const passwordHash = "$2b$04$" + "a".repeat(53);
const id = (n) => "u_00000000-0000-4000-8000-00000000000" + n;

function fixture() {
  return {
    complete: true, inventoryVersion: "disposable-manifest", anonymousReading: true,
    accounts: {
      version: 2, epoch: "legacy-epoch", tickets: {}, events: [{ id: "historic-event", actor: id(5) }],
      users: [
        { id: id(1), username: "owner", isOwner: true, role: "admin", passwordHash, revision: 1 },
        { id: id(2), username: "admin", role: "admin", passwordHash, revision: 1 },
        { id: id(3), username: "operator", role: "partial", passwordHash, revision: 2 },
        { id: id(4), username: "reader", role: "user", passwordHash, disabled: true, revision: 3 },
        { id: id(5), username: "retired", role: null, passwordHash: null, disabled: true,
          deletedAt: "2026-01-01", requiresOwnerPasswordReset: true, revision: 4 }
      ].map((account) => ({ isOwner: false, disabled: false, ...account })),
      roles: [...structuredClone(DEFAULT_ROLES), { id: "partial", name: "Partial",
        permissions: ["content.edit", "content.readRestricted", "audit.manage", "users.manage"] }]
    },
    flagStore: {
      flags: [
        { name: ".decorative", colorClass: "#555555", restrictionType: "none" },
        { name: ".people", colorClass: "#555555", restrictionType: "users", allowedUsers: [id(4), id(5)] },
        { name: ".role", colorClass: "#555555", restrictionType: "roles", allowedRoles: ["user"] }
      ]
    },
    items: [
      { key: "KB/Item", state: "live", flags: [".people", ".role"], policyKnown: true },
      { key: "Trash/Item", state: "trash", flags: [".role"], policyKnown: true },
      { key: "Draft/Item", state: "draft", flags: [".role"], ownerId: id(5), policyKnown: true }
    ]
  };
}

const decisions = { decorativeFlags: { ".decorative": "remove" },
  permissions: { partial: { "content.manage": "omit", "accounts.manage": "omit" } } };

test("planner surfaces partial callable authority, dormant entries and fixed Admin changes", () => {
  const source = fixture();
  const original = structuredClone(source);
  const pending = planAuthorityUpgrade(source);
  assert.deepEqual(pending.blockers.map(({ code }) => code),
    ["decorative-flag", "partial-permission-bundle", "partial-permission-bundle"]);
  assert.deepEqual(pending.proposal.accounts.roles.find(({ id }) => id === "partial").permissions, []);
  const fixedAdmin = pending.comparison.find(({ identity }) => identity === id(2));
  assert.ok(fixedAdmin.operations.gains.includes("content.purge"));
  assert.ok(fixedAdmin.operations.losses.includes("audit.view"));
  assert.ok(fixedAdmin.operations.losses.includes("instance.diagnostics"));
  assert.ok(pending.findings.some(({ code, id: account }) => code === "dormant-account-allowlist" && account === id(5)));

  const resolved = planAuthorityUpgrade(source, decisions);
  assert.deepEqual(resolved.blockers, []);
  const { accounts, flagMapping } = resolved.proposal;
  const peopleId = flagMapping.find(({ legacyName }) => legacyName === ".people").id;
  const roleId = flagMapping.find(({ legacyName }) => legacyName === ".role").id;
  assert.deepEqual(accounts.users[3].flagOverrides, { [peopleId]: "allow" });
  assert.equal(accounts.users[4].flagOverrides, undefined);
  assert.equal(accounts.users[2].requiresOwnerPasswordReset, true);
  assert.deepEqual(accounts.roles.find(({ id }) => id === "user").flagGrants, [roleId]);
  for (const [index, account] of accounts.users.entries()) {
    assert.equal(account.id, source.accounts.users[index].id);
    assert.equal(account.passwordHash, source.accounts.users[index].passwordHash);
  }
  assert.deepEqual(accounts.events, source.accounts.events);
  assert.deepEqual(source, original);
});

test("only a fresh exact plan with resolved inputs verifies against the reviewed key", () => {
  const source = fixture();
  const reviewed = planAuthorityUpgrade(source, decisions);
  const flag = reviewed.proposal.flags.flags[0];
  flag.name = "modified after review";
  assert.notEqual(verifyApprovedPlan(source, decisions, reviewed.approvalKey).proposal.flags.flags[0].name, flag.name);
  assert.throws(() => verifyApprovedPlan({ ...source, inventoryVersion: "changed" }, decisions, reviewed.approvalKey),
    /exact authorization plan requires Owner approval/);
  assert.throws(() => verifyApprovedPlan(source, { ...decisions, decorativeFlags: { ".decorative": "restrict" } },
    reviewed.approvalKey), /exact authorization plan requires Owner approval/);
  const incomplete = { ...source, complete: false };
  const rejected = planAuthorityUpgrade(incomplete, decisions);
  rejected.blockers.length = 0;
  assert.throws(() => verifyApprovedPlan(incomplete, decisions, rejected.approvalKey), /Owner approval/);
});

test("history needs independent evidence and unresolved flag references block review", () => {
  const source = fixture();
  source.items.push(
    { key: "History/Item", state: "history", flags: [".role"], policyKnown: true },
    { key: "Asset/Orphan", state: "asset", ownerState: "live", flags: [".unknown"], policyKnown: true },
    { key: "Trash/Collision", state: "trash", flags: [".ROLE", ".role"], policyKnown: true }
  );
  const result = planAuthorityUpgrade(source, decisions);
  assert.ok(result.blockers.some(({ code }) => code === "unresolved-retained-policy"));
  assert.ok(result.blockers.some(({ code }) => code === "orphan-flag-reference"));
  assert.ok(result.blockers.some(({ code }) => code === "filename-collision"));
  assert.equal(result.proposal.references.find(({ state }) => state === "history").unresolved, true);
  assert.ok(result.comparison.every(({ items }) => !items.some(({ key }) => key === "History/Item")));
});
