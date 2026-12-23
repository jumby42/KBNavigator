const { createHash } = require("node:crypto");
const legacy = require("./legacy-authority");
const { DEFAULT_ROLES, PERMISSIONS, SENSITIVE_PERMISSIONS, effectiveRolePermissions, effectiveFlagIds } =
  require("../services/permissions");

const BUNDLES = Object.freeze({
  "content.manage": ["content.edit", "content.review", "content.delete", "content.restore", "content.purge", "locks.manage"],
  "accounts.manage": ["users.manage", "roles.manage"],
  "drafts.recover": ["drafts.recover"],
  "flags.manage": ["flags.manage"],
  "settings.manage": ["appearance.manage", "approvals.manage"],
  "audit.manage": ["audit.view", "audit.manage"],
  "backups.manage": ["backups.manage"]
});

const EDITOR = ["content.edit", "content.readRestricted"];
const LEGACY_GUARDS = Object.freeze({
  "content.edit": EDITOR,
  "content.review": [...EDITOR, "content.review"],
  "content.delete": [...EDITOR, "content.delete"],
  "content.restore": [...EDITOR, "content.restore"],
  "content.purge": [...EDITOR, "content.purge"],
  "locks.manage": [...EDITOR, "locks.manage"],
  "drafts.recover": [...EDITOR, "drafts.recover"]
});
const SCOPED = new Set([...BUNDLES["content.manage"], "drafts.recover"]);
const FLAG_NAME = /^\.[a-z0-9][a-z0-9_-]*$/i;
const ACCOUNT_ID = /^u_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

const fingerprint = (value) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
function flagId(epoch, name) {
  const hex = fingerprint([epoch, name]).slice(0, 32);
  return "f_" + [hex.slice(0, 8), hex.slice(8, 12), "5" + hex.slice(13, 16),
    "8" + hex.slice(17, 20), hex.slice(20)].join("-");
}

function legacyCallable(role, isOwner) {
  const effective = new Set(isOwner ? Object.keys(legacy.PERMISSIONS) : legacy.effectiveRolePermissions(role));
  return Object.fromEntries(Object.keys(legacy.PERMISSIONS).map((key) =>
    [key, (LEGACY_GUARDS[key] || [key]).every((required) => effective.has(required))]));
}

function legacyFlagAccess(flag, account, authority) {
  if (flag.restrictionType === "none") return true;
  if (!account) return false;
  if (authority["content.readRestricted"]) return true;
  return flag.restrictionType === "roles" ? flag.allowedRoles?.includes(account.role) === true :
    flag.allowedUsers?.includes(account.id) === true;
}

function accessDiff(before, after) {
  return {
    gains: Object.keys(after).filter((key) => after[key] && !before[key]),
    losses: Object.keys(before).filter((key) => before[key] && !after[key])
  };
}

function verifySnapshot(snapshot) {
  const { accounts, flagStore, items } = snapshot || {};
  if (accounts?.version !== 2 || !accounts.epoch || !Array.isArray(accounts.roles) ||
      !Array.isArray(accounts.users) || !Array.isArray(accounts.events) ||
      !Array.isArray(flagStore?.flags) || flagStore.version !== undefined ||
      flagStore.flags.some((flag) => !flag || flag.id !== undefined) || !Array.isArray(items) ||
      accounts.users.some((account) => !ACCOUNT_ID.test(account.id) || account.role === "superadmin" ||
        typeof account.username !== "string" || typeof account.isOwner !== "boolean" || typeof account.disabled !== "boolean" ||
        !Number.isSafeInteger(account.revision) || account.revision < 1 || (account.isOwner && account.deletedAt) ||
        (!account.deletedAt && !/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(account.passwordHash))) ||
      accounts.roles.some((role) => role.id === "superadmin" || role.id === "owner" || !Array.isArray(role.permissions) ||
        role.permissions.some((key) => !Object.hasOwn(legacy.PERMISSIONS, key)))) {
    throw new Error("Unsupported legacy authorization snapshot.");
  }
  const usernames = accounts.users.filter((account) => !account.deletedAt).map((account) => account.username.trim().toLowerCase());
  const roles = new Set(accounts.roles.map((role) => role.id));
  if (new Set(usernames).size !== usernames.length || roles.size !== accounts.roles.length || !roles.has("admin") || !roles.has("user") ||
      new Set(accounts.users.map((account) => account.id)).size !== accounts.users.length ||
      accounts.users.filter((account) => account.isOwner && !account.deletedAt && !account.disabled).length !== 1 ||
      accounts.users.some((account) => !account.deletedAt && !roles.has(account.role))) {
    throw new Error("Legacy account identities or roles are inconsistent.");
  }
}

function mapFlags(snapshot, decisions, blockers, findings) {
  const flags = new Map();
  for (const entry of snapshot.flagStore.flags) {
    const name = typeof entry.name === "string" ? entry.name.toLowerCase() : "";
    const mode = entry.restrictionType ?? "none";
    if (!FLAG_NAME.test(name) || name === ".lock" || flags.has(name) || !["none", "roles", "users"].includes(mode) ||
        (entry.allowedRoles !== undefined && !Array.isArray(entry.allowedRoles)) ||
        (entry.allowedUsers !== undefined && !Array.isArray(entry.allowedUsers))) {
      blockers.push({ code: "flag-collision-or-invalid-definition", name });
      continue;
    }
    const legacyFlag = { ...entry, restrictionType: mode };
    const disposition = decisions.decorativeFlags?.[name];
    if (mode === "none") {
      findings.push({ code: "decorative-flag", name, disposition: disposition || null });
      if (!["remove", "restrict"].includes(disposition)) blockers.push({ code: "decorative-flag", name });
    }
    flags.set(name, {
      legacy: legacyFlag,
      proposed: mode === "none" && disposition === "remove" ? null : {
        id: flagId(snapshot.accounts.epoch, name),
        name: entry.name, message: entry.message || "", colorClass: entry.colorClass,
        backgroundColor: entry.backgroundColor || "", iconClass: entry.iconClass || ""
      }
    });
  }
  return flags;
}

function validateDecisions(decisions, accounts, flags, blockers) {
  const bad = (field, key) => blockers.push({ code: "invalid-owner-decision", field, key });
  for (const [name, decision] of Object.entries(decisions.decorativeFlags || {})) {
    if (flags.get(name)?.legacy.restrictionType !== "none" || !["remove", "restrict"].includes(decision)) {
      bad("decorativeFlags", name);
    }
  }
  for (const [id, choices] of Object.entries(decisions.permissions || {})) {
    if (["admin", "user"].includes(id) || !accounts.roles.some((role) => role.id === id) ||
        Object.entries(choices).some(([key, value]) => !Object.hasOwn(PERMISSIONS, key) || !["grant", "omit"].includes(value))) {
      bad("permissions", id);
    }
  }
  for (const [id, grants] of Object.entries(decisions.roleGrants || {})) {
    if (id === "admin" || !accounts.roles.some((role) => role.id === id) ||
        !Array.isArray(grants) || grants.some((name) => !flags.get(name)?.proposed)) bad("roleGrants", id);
  }
  for (const [id, overrides] of Object.entries(decisions.accountOverrides || {})) {
    const account = accounts.users.find((candidate) => candidate.id === id);
    if (!account || account.deletedAt || account.isOwner || account.role === "admin" ||
        Object.entries(overrides).some(([name, choice]) => !flags.get(name)?.proposed ||
          !["allow", "deny", "inherit"].includes(choice))) bad("accountOverrides", id);
  }
}

function mapRoles(accounts, decisions, flags, blockers, findings) {
  return accounts.roles.map((role) => {
    const fixed = DEFAULT_ROLES.find(({ id }) => id === role.id);
    const candidate = fixed ? structuredClone(fixed) : { id: role.id, name: role.name, permissions: [], flagGrants: [] };
    if (!fixed) {
      const actual = legacyCallable(role, false);
      for (const [permission, bundle] of Object.entries(BUNDLES)) {
        const held = bundle.filter((key) => actual[key]);
        const dormant = bundle.filter((key) => role.permissions.includes(key) && !actual[key]);
        if (dormant.length) findings.push({ code: "ineffective-legacy-permission", roleId: role.id, permission, keys: dormant });
        const decision = decisions.permissions?.[role.id]?.[permission];
        if (held.length && held.length !== bundle.length) {
          findings.push({ code: "partial-permission-bundle", roleId: role.id, permission, held, decision: decision || null });
          if (!["grant", "omit"].includes(decision)) blockers.push({ code: "partial-permission-bundle", roleId: role.id, permission });
        }
        if (decision === "grant" || (decision !== "omit" && held.length === bundle.length)) {
          candidate.permissions.push(permission);
        }
      }
      candidate.ownerDelegated = candidate.permissions.filter((key) => SENSITIVE_PERMISSIONS.includes(key));
    }
    if (role.id !== "admin") {
      for (const [name, mapping] of flags) {
        if (mapping.proposed && (mapping.legacy.restrictionType === "roles" &&
            mapping.legacy.allowedRoles?.includes(role.id) || decisions.roleGrants?.[role.id]?.includes(name))) {
          candidate.flagGrants.push(mapping.proposed.id);
        }
      }
    }
    return candidate;
  });
}

function mapAccounts(accounts, roles, flags, decisions, findings) {
  return accounts.users.map((account) => {
    const updated = structuredClone(account);
    const oldRole = accounts.roles.find((role) => role.id === account.role);
    const newRole = roles.find((role) => role.id === account.role);
    if (!account.deletedAt &&
        (account.requiresOwnerPasswordReset || oldRole?.permissions.length || newRole?.permissions.length)) {
      updated.requiresOwnerPasswordReset = true;
    }
    if (account.isOwner || account.deletedAt || account.role === "admin") return updated;
    updated.flagOverrides = {};
    for (const [name, mapping] of flags) {
      const planned = decisions.accountOverrides?.[account.id]?.[name];
      const allowed = mapping.legacy.restrictionType === "users" && mapping.legacy.allowedUsers?.includes(account.id);
      if (mapping.proposed && (planned === "allow" || planned === "deny" || (planned === undefined && allowed))) {
        updated.flagOverrides[mapping.proposed.id] = planned || "allow";
        if (account.disabled) findings.push({ code: "disabled-account-override", accountId: account.id, flag: name });
      }
    }
    return updated;
  });
}

function inventoryMappings(snapshot, flags, blockers) {
  const keys = new Set();
  return snapshot.items.map((item) => {
    if (typeof item.key !== "string" || !item.key || keys.has(item.key) ||
        !["live", "trash", "draft", "submission", "history", "asset"].includes(item.state)) {
      blockers.push({ code: "invalid-inventory-record", key: item.key });
    }
    keys.add(item.key);
    const state = item.state === "asset" ? item.ownerState : item.state;
    const missingOwner = ["draft", "submission"].includes(state) &&
      !snapshot.accounts.users.some(({ id }) => id === item.ownerId);
    const missingContext = item.state === "asset" && !["live", "trash", "draft", "submission", "history"].includes(state);
    if (!Array.isArray(item.flags) || item.policyKnown !== true || missingOwner || missingContext ||
        (state === "history" && !Array.isArray(item.currentFlags))) {
      blockers.push({ code: "unresolved-retained-policy", key: item.key, state: item.state });
      return { key: item.key, state: item.state, unresolved: true };
    }
    const normalize = (list) => list.map((name) => typeof name === "string" ? name.toLowerCase() : "");
    const groups = [normalize(item.flags), normalize(item.currentFlags || [])];
    const names = [...new Set(groups.flat())];
    const collision = item.collision || groups.some((group) => group.length !== new Set(group).size);
    if (collision) blockers.push({ code: "filename-collision", key: item.key });
    for (const name of names) {
      if (!flags.has(name)) blockers.push({ code: "orphan-flag-reference", key: item.key, name });
    }
    return { key: item.key, state: item.state, ownerState: item.ownerState, ownerId: item.ownerId, unresolved: Boolean(collision) || names.some((name) => !flags.has(name)),
      names, flagIds: names.map((name) => flags.get(name)?.proposed?.id).filter(Boolean) };
  });
}

function itemAuthority(item, account, operations, allowed) {
  const state = item.state === "asset" ? item.ownerState : item.state;
  if (!allowed) return { read: false, allowedOperations: {} };
  const own = !!account && account.id === item.ownerId;
  const available = (keys) => Object.fromEntries(keys.map((key) => [key, operations[key] === true]));
  switch (state) {
    case "draft":
      return { read: (own && operations["content.edit"]) || operations["drafts.recover"],
        allowedOperations: available(["drafts.recover"]) };
    case "submission":
      return { read: (own && operations["content.edit"]) || operations["content.review"],
        allowedOperations: available(["content.review"]) };
    case "history":
      return { read: operations["content.edit"], allowedOperations: available(["content.review", "content.purge"]) };
    case "trash":
      return { read: operations["content.edit"], allowedOperations: available(["content.restore", "content.purge"]) };
    default:
      return { read: true, allowedOperations: available([...SCOPED].filter((key) =>
        !["content.restore", "content.purge", "drafts.recover"].includes(key))) };
  }
}

function compareAccount(account, sourceRole, candidate, targetRole, flags, items) {
  const beforeOps = legacyCallable(sourceRole, account?.isOwner);
  const targetPermissions = account?.isOwner ? Object.keys(PERMISSIONS) : effectiveRolePermissions(targetRole);
  const afterOps = Object.fromEntries(Object.entries(BUNDLES).flatMap(([permission, capabilities]) =>
    capabilities.map((key) => [key, targetPermissions.includes(permission)])));
  beforeOps["instance.restore"] = !!account?.isOwner;
  beforeOps["instance.diagnostics"] = beforeOps["content.edit"];
  afterOps["instance.restore"] = afterOps["instance.diagnostics"] = !!account?.isOwner;
  delete beforeOps["content.readRestricted"]; // Its effect is reported per flag and item.
  const active = !account || !account.disabled && !account.deletedAt && !account.mustChangePassword;
  const automatic = !!account?.isOwner || account?.role === "admin";
  const allowedIds = new Set(effectiveFlagIds(targetRole?.flagGrants, candidate?.flagOverrides));
  const legacyAuthority = legacyCallable(sourceRole, account?.isOwner);
  const oldFlag = (name) => active && legacyFlagAccess(flags.get(name).legacy, account, legacyAuthority);
  const newFlag = (mapping) => !!account && active && (automatic || allowedIds.has(mapping.proposed?.id));
  const flagDiff = accessDiff(
    Object.fromEntries([...flags].map(([name]) => [name, oldFlag(name)])),
    Object.fromEntries([...flags].map(([name, mapping]) => [name, newFlag(mapping)])));
  const changedItems = [];
  for (const item of items.filter((entry) => !entry.unresolved)) {
    const before = itemAuthority(item, account, beforeOps, active && item.names.every(oldFlag));
    const after = itemAuthority(item, account, afterOps,
      !!account && active && item.flagIds.every((id) => automatic || allowedIds.has(id)));
    const operations = accessDiff(before.allowedOperations, after.allowedOperations);
    if (before.read !== after.read || operations.gains.length || operations.losses.length) {
      changedItems.push({ key: item.key, state: item.state, before: before.read, after: after.read, operations });
    }
  }
  const latent = accessDiff(beforeOps, afterOps);
  return { identity: account?.id || null, disabled: !!account?.disabled, deleted: !!account?.deletedAt,
    operations: active ? latent : { gains: [], losses: [] },
    ...(active ? {} : { dormantOperations: latent }), flags: flagDiff, items: changedItems };
}

function delegatedAccess(actor, actorRole, target, targetRole, flags, proposed) {
  const effective = proposed ? effectiveRolePermissions : legacy.effectiveRolePermissions;
  const actorPermissions = [...new Set(effective(actorRole))];
  const targetPermissions = [...new Set(effective(targetRole))];
  const actorAutomatic = actor.isOwner || (proposed ? actor.role === "admin" : actorPermissions.includes("content.readRestricted"));
  const targetAutomatic = proposed ? target.role === "admin" : targetPermissions.includes("content.readRestricted");
  const actorIds = effectiveFlagIds(actorRole?.flagGrants, actor.flagOverrides);
  const targetIds = effectiveFlagIds(targetRole?.flagGrants, target.flagOverrides);
  const sensitive = proposed ? SENSITIVE_PERMISSIONS : legacy.SENSITIVE_PERMISSIONS;
  const manage = !actor.deletedAt && !actor.disabled && !actor.mustChangePassword &&
    !target.isOwner && !target.deletedAt &&
    (actor.isOwner || (actor.id !== target.id &&
      actorPermissions.includes(proposed ? "accounts.manage" : "users.manage") &&
      targetPermissions.length < actorPermissions.length &&
      targetPermissions.every((permission) => actorPermissions.includes(permission)) &&
      !targetPermissions.some((permission) => sensitive.includes(permission)) &&
      (actorAutomatic || !targetAutomatic && (proposed ? targetIds.every((id) => actorIds.includes(id)) :
        [...flags.values()].every(({ legacy: flag }) =>
          !legacyFlagAccess(flag, target, {}) || legacyFlagAccess(flag, actor, {}))))));
  return {
    manage,
    reset: manage && (actor.isOwner || (!target.requiresOwnerPasswordReset && !targetPermissions.length))
  };
}

// This function only proposes changes. The caller must provide a coherent,
// explicit snapshot and handle Owner approval, filesystem writes and activation.
function planAuthorityUpgrade(snapshot, decisions = {}) {
  verifySnapshot(snapshot);
  const blockers = [], findings = [];
  if (snapshot.complete !== true || typeof snapshot.inventoryVersion !== "string" || !snapshot.inventoryVersion) {
    blockers.push({ code: "incomplete-inventory" });
  }
  const flags = mapFlags(snapshot, decisions, blockers, findings);
  for (const [name, { legacy: flag }] of flags) {
    for (const role of flag.allowedRoles || []) {
      if (!snapshot.accounts.roles.some((candidate) => candidate.id === role)) {
        blockers.push({ code: "orphan-role-allowlist", name, role });
      } else if (flag.restrictionType !== "roles") findings.push({ code: "dormant-role-allowlist", name, role });
    }
    for (const id of flag.allowedUsers || []) {
      const account = snapshot.accounts.users.find((candidate) => candidate.id === id);
      if (!account) blockers.push({ code: "orphan-account-allowlist", name, id });
      else if (account.deletedAt || account.disabled || flag.restrictionType !== "users") {
        findings.push({ code: "dormant-account-allowlist", name, id });
      }
    }
  }
  validateDecisions(decisions, snapshot.accounts, flags, blockers);
  const roles = mapRoles(snapshot.accounts, decisions, flags, blockers, findings);
  const accounts = mapAccounts(snapshot.accounts, roles, flags, decisions, findings);
  const items = inventoryMappings(snapshot, flags, blockers);
  const accountChanges = snapshot.accounts.users.map((account, index) => compareAccount(
    account, snapshot.accounts.roles.find((role) => role.id === account.role),
    accounts[index], roles.find((role) => role.id === account.role), flags, items));
  for (const [index, account] of snapshot.accounts.users.entries()) {
    const oldRole = snapshot.accounts.roles.find((role) => role.id === account.role);
    const newRole = roles.find((role) => role.id === account.role);
    const changes = [];
    for (const [targetIndex, target] of snapshot.accounts.users.entries()) {
      const before = delegatedAccess(account, oldRole, target,
        snapshot.accounts.roles.find((role) => role.id === target.role), flags, false);
      const after = delegatedAccess(accounts[index], newRole, accounts[targetIndex],
        roles.find((role) => role.id === target.role), flags, true);
      const diff = accessDiff(before, after);
      if (diff.gains.length || diff.losses.length) changes.push({ accountId: target.id, ...diff });
    }
    accountChanges[index].accountAdministration = changes;
  }
  if (snapshot.anonymousReading === true) accountChanges.push(compareAccount(null, null, null, null, flags, items));
  const sourceFingerprint = fingerprint(snapshot);
  const proposal = {
    flagMapping: [...flags].map(([legacyName, { proposed }]) => ({ legacyName, id: proposed?.id || null })),
    accounts: { ...structuredClone(snapshot.accounts), version: 3, roles, users: accounts, tickets: {},
      epoch: fingerprint(["authorization epoch", sourceFingerprint]) },
    flags: { version: 2, flags: [...flags.values()].map(({ proposed }) => proposed).filter(Boolean),
      uiSettings: structuredClone(snapshot.flagStore.uiSettings || {}) },
    references: items.map(({ names, ...reference }) => reference)
  };
  const approvalKey = fingerprint({ sourceFingerprint, decisions, proposal, blockers, accountChanges });
  return { sourceFingerprint, approvalKey, blockers, findings, comparison: accountChanges, proposal };
}

function verifyApprovedPlan(snapshot, decisions, approvedKey) {
  const fresh = planAuthorityUpgrade(snapshot, decisions);
  if (fresh.blockers.length || typeof approvedKey !== "string" || fresh.approvalKey !== approvedKey) {
    throw new Error("The exact authorization plan requires Owner approval.");
  }
  return fresh;
}

module.exports = { planAuthorityUpgrade, verifyApprovedPlan };
