const crypto = require("crypto");
const { stateRecords: fs } = require("../persistence/state-records");
const bcrypt = require("bcrypt");
const { nowIso } = require("../utils/fs-utils");
const { stageMutation, afterCommit } = require("../persistence/sqlite-operations");
const { currentState } = require("../persistence/state-store");
const { makeAuditEvent, insertEvent, enforceAuditCapacity } = require("../persistence/audit-events");

const ACCOUNT_HISTORY_LIMIT = 250;
const { validatePasswordPolicy } = require("../utils/validators");
const { FLAG_ID, canAccessFlag, canReadAccountDirectory, effectiveFlagIds, PERMISSIONS, DEFAULT_ROLES, hasPermission, SENSITIVE_PERMISSIONS, effectiveRolePermissions, strictlyBelow } = require("./permissions");

const normalizeUsername = (v) =>
  String(v || "")
    .trim()
    .toLowerCase();
const digest = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
const fail = (message, statusCode = 400) => ({ ok: false, message, statusCode });
const validGrants = (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string" && FLAG_ID.test(id)) &&
  new Set(ids).size === ids.length;
const validOverrides = (value) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.entries(value).every(([id, choice]) => FLAG_ID.test(id) && ["allow", "deny"].includes(choice));
const emptyAccounts = () => ({
  version: 3,
  epoch: crypto.randomUUID(),
  users: [],
  roles: structuredClone(DEFAULT_ROLES),
  tickets: {},
  events: []
});

class UserService {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.usersFile = config.paths.usersFileAbsolute;
    this.queue = Promise.resolve();
  }
  validateDocument(doc) {
    if (
      doc.version !== 3 ||
      !Array.isArray(doc.users) ||
      !Array.isArray(doc.roles) ||
      !doc.epoch ||
      !doc.tickets ||
      !Array.isArray(doc.events)
    )
      throw new Error(
        "Cannot open the account store. Check that the app is using the intended data directory."
      );
    const active = doc.users.filter((u) => !u.deletedAt);
    const owners = active.filter((u) => u.isOwner);
    if ((doc.users.length && owners.length !== 1) || owners.some((u) => u.disabled || !u.passwordHash))
      throw new Error("Invalid Owner invariant; recover the account store offline.");
    if (
      new Set(doc.users.map((u) => u.id)).size !== doc.users.length ||
      doc.users.some((u) => !/^u_[a-f0-9-]{36}$/.test(u.id))
    )
      throw new Error("Invalid account identities.");
    if (new Set(active.map((u) => normalizeUsername(u.username))).size !== active.length)
      throw new Error("Duplicate account names.");
    if (
      new Set(doc.roles.map((r) => r.id)).size !== doc.roles.length ||
      doc.roles.some(
        (r) =>
          !/^[a-z][a-z0-9_-]{0,63}$/.test(r.id) ||
          ["owner", "superadmin"].includes(r.id) ||
          !validGrants(r.flagGrants) || (r.id === "admin" && r.flagGrants.length) ||
          !Array.isArray(r.permissions) ||
          r.permissions.some((p) => !Object.hasOwn(PERMISSIONS, p)) ||
          (r.ownerDelegated !== undefined && (!Array.isArray(r.ownerDelegated) ||
            r.ownerDelegated.some((p) => !SENSITIVE_PERMISSIONS.includes(p) || !r.permissions.includes(p))))
      )
    )
      throw new Error("Invalid role definitions.");
    for (const fixed of DEFAULT_ROLES) {
      const stored = doc.roles.find((role) => role.id === fixed.id);
      if (!stored || stored.name !== fixed.name ||
          stored.permissions.length !== fixed.permissions.length ||
          !fixed.permissions.every((permission) => stored.permissions.includes(permission))) {
        throw new Error("Invalid fixed role definition.");
      }
    }
    if (
      doc.users.some(
        (u) =>
          typeof u.isOwner !== "boolean" ||
          (u.isOwner && Boolean(u.deletedAt)) ||
          typeof u.disabled !== "boolean" ||
          (u.flagOverrides !== undefined && !validOverrides(u.flagOverrides)) ||
          ((u.isOwner || u.role === "admin" || u.deletedAt) && Object.keys(u.flagOverrides || {}).length) ||
          !Number.isSafeInteger(u.revision) ||
          u.revision < 1
      ) ||
      active.some(
        (u) =>
          typeof u.passwordHash !== "string" || !/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(u.passwordHash)
      )
    )
      throw new Error("Invalid account credentials or state.");
    if (active.some((u) => !doc.roles.some((r) => r.id === u.role)))
      throw new Error("Account role is missing.");
    return doc;
  }
  async readDocument() {
    const doc = JSON.parse(await fs.readFile(this.usersFile, "utf8"));
    if (Array.isArray(doc) && !doc.length) return emptyAccounts();
    return this.validateDocument(doc);
  }
  async initialize() {
    const doc = await this.readDocument();
    if (this.flagService) {
      const known = new Set((await this.flagService.listDefinitions()).map((flag) => flag.id));
      if (doc.roles.some((role) => role.flagGrants.some((id) => !known.has(id))) ||
          doc.users.some((user) => Object.keys(user.flagOverrides || {}).some((id) => !known.has(id)))) {
        throw new Error("Account store contains unresolved flag references.");
      }
    }
    return doc;
  }
  async transaction(task) {
    const previous = this.queue;
    let release;
    this.queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const doc = await this.readDocument();
      const priorEvents = new Set(doc.events.map((event) => event.id));
      const result = await task(doc);
      if (result?.ok) {
        this.validateDocument(doc);
        const added = doc.events.filter((event) => !priorEvents.has(event.id));
        doc.events = doc.events.slice(-ACCOUNT_HISTORY_LIMIT);
        const events = added.map(({ id, at, action, actor, target, ownerChoice }) => makeAuditEvent({
          id, timestamp: at, action, actor, target, meta: { ownerChoice }
        }, { historical: true })).filter(Boolean);
        const store = currentState();
        const contents = Buffer.from(JSON.stringify(doc, null, 2) + "\n");
        stageMutation(() => {
          store.setRecord(store.key(this.usersFile), contents);
          for (const event of events) insertEvent(store, event);
          if (events.length) enforceAuditCapacity(store);
        }, contents.length);
        for (const event of events) {
          await afterCommit(() => this.logger.info("Account security action", {
            event: event.action, actor: event.actor, userId: event.target
          }));
        }
      }
      return result;
    } finally {
      release();
    }
  }
  principal(user, doc, role = doc.roles.find((candidate) => candidate.id === user.role)) {
    const permissions = user.isOwner
      ? Object.keys(PERMISSIONS)
      : effectiveRolePermissions(role);
    const automaticFlagAccess = Boolean(user.isOwner || role?.id === "admin");
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName || user.username,
      role: user.role,
      roleName: user.isOwner ? "Owner" : role?.name,
      isOwner: Boolean(user.isOwner),
      disabled: Boolean(user.disabled),
      deletedAt: user.deletedAt || null,
      permissions,
      automaticFlagAccess,
      authorizationVersion: digest(JSON.stringify([doc.epoch, user.id, user.revision, role])),
      flagIds: automaticFlagAccess || user.deletedAt ? [] : effectiveFlagIds(role?.flagGrants, user.flagOverrides),
      flagOverrides: automaticFlagAccess ? {} : { ...user.flagOverrides },
      canApprove: automaticFlagAccess && permissions.includes("content.manage"),
      canViewAudit: permissions.includes("audit.manage"),
      mustChangePassword: Boolean(user.mustChangePassword),
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastLoginAt: user.lastLoginAt || null
    };
  }
  event(doc, action, actor, target, detail = {}) {
    doc.events.push({
      id: crypto.randomUUID(),
      at: nowIso(),
      action,
      actor: actor || "server-operator",
      target,
      ...detail
    });
  }
  actor(doc, id) {
    const u = doc.users.find((u) => u.id === id && !u.deletedAt && !u.disabled);
    return u ? this.principal(u, doc) : null;
  }
  async availableFlags(actor) {
    if (!this.flagService) {
      if (this.config.paths.flagsFileAbsolute) throw new Error("Restriction authority is unavailable.");
      return [];
    }
    return (await this.flagService.listDefinitions()).filter((flag) => canAccessFlag(actor, flag.id));
  }

  roleAuthority(role) {
    return this.principal({ role: role.id }, { roles: [role] }, role);
  }

  async validateGrantChanges(actor, before, after) {
    if (!validOverrides(after)) return false;
    const ids = new Set((await this.availableFlags(actor)).map((flag) => flag.id));
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].every((id) =>
      before[id] === after[id] || ids.has(id));
  }

  async withinRestrictionScope(actor, target) {
    if (actor.automaticFlagAccess) return true;
    const available = new Set((await this.availableFlags(actor)).map((flag) => flag.id));
    return !target.automaticFlagAccess && target.flagIds.every((id) => available.has(id));
  }

  async canControlAuthority(actor, target) {
    return Boolean(actor && target && !target.isOwner && (actor.isOwner ||
      (actor.id !== target.id && strictlyBelow(actor, target) &&
       !target.permissions.some((p) => SENSITIVE_PERMISSIONS.includes(p)) &&
       await this.withinRestrictionScope(actor, target))));
  }
  async canManage(actor, target, doc) {
    return hasPermission(actor, "accounts.manage") &&
      await this.canControlAuthority(actor, this.principal(target, doc));
  }
  async managementCapabilities(actorId) {
    const doc = await this.readDocument(), actor = this.actor(doc, actorId);
    const accounts = {};
    for (const user of doc.users.filter((u) => !u.deletedAt)) {
      const manage = await this.canManage(actor, user, doc);
      accounts[user.id] = { manage, resetPassword: manage && (actor.isOwner || (!user.requiresOwnerPasswordReset && !this.principal(user, doc).permissions.length)) };
    }
    const roles = {};
    for (const role of doc.roles) {
      const principal = this.roleAuthority(role);
      const occupants = doc.users.filter((u) => !u.deletedAt && u.role === role.id);
      let occupantsWithinScope = true;
      if (!actor.isOwner) for (const u of occupants)
        if (!await this.canControlAuthority(actor, this.principal(u, doc))) occupantsWithinScope = false;
      roles[role.id] = {
        assign: hasPermission(actor, "accounts.manage") && await this.canControlAuthority(actor, principal),
        delete: !DEFAULT_ROLES.some(({ id }) => role.id === id) && await this.canControlAuthority(actor, principal) && occupantsWithinScope,
        edit: role.id !== "admin" && hasPermission(actor, "accounts.manage") && (actor.isOwner ||
          (actor.role !== role.id && occupantsWithinScope && !role.permissions.some((p) => SENSITIVE_PERMISSIONS.includes(p)) &&
           await this.canControlAuthority(actor, principal)))
      };
    }
    return { accounts, roles };
  }
  async hasOwner() {
    return (await this.readDocument()).users.some((u) => u.isOwner && !u.deletedAt);
  }
  async listUsers({ includeDeleted = false } = {}) {
    const d = await this.readDocument();
    return d.users
      .filter((u) => includeDeleted || !u.deletedAt)
      .map((u) => this.principal(u, d))
      .sort((a, b) => a.username.localeCompare(b.username));
  }
  // Call with actor IDs from records the viewer is already allowed to read.
  async getAccountLabels(ids, viewer) {
    const labels = new Map(ids.map((id) => [id, "Unknown account"]));
    if (!labels.size) return labels;
    const showDeletedNames = canReadAccountDirectory(viewer);
    for (const { id, username, deletedAt } of (await this.readDocument()).users) {
      if (!labels.has(id)) continue;
      const label = deletedAt ? (showDeletedNames ? username + " (deleted account)" : "Former account") : username;
      labels.set(id, label);
    }
    return labels;
  }
  async listRoles() {
    return (await this.readDocument()).roles.map((role) => ({
      ...role, effectivePermissions: effectiveRolePermissions(role)
    }));
  }
  async getById(id) {
    return (await this.readDocument()).users.find((u) => u.id === id && !u.deletedAt) || null;
  }
  async getByUsername(name) {
    return (
      (await this.readDocument()).users.find(
        (u) => !u.deletedAt && normalizeUsername(u.username) === normalizeUsername(name)
      ) || null
    );
  }
  async getPrincipal(id) {
    return this.actor(await this.readDocument(), id);
  }
  async sessionKey(user) {
    const doc = await this.readDocument();
    return digest(
      JSON.stringify([
        doc.epoch,
        user.id,
        user.passwordHash,
        user.revision,
        user.disabled,
        user.deletedAt,
        doc.roles.find((r) => r.id === user.role)
      ])
    );
  }
  async verifyCredentials(username, password) {
    if (typeof password !== "string" || Buffer.byteLength(password, "utf8") > 72) return null;
    const user = await this.getByUsername(username);
    if (
      !user ||
      user.disabled ||
      (user.temporaryExpiresAt && Date.parse(user.temporaryExpiresAt) <= Date.now()) ||
      !(await bcrypt.compare(String(password), user.passwordHash))
    )
      return null;
    return { ...(await this.getPrincipal(user.id)), sessionKey: await this.sessionKey(user) };
  }
  async newUser(doc, { username, password, role = "user", displayName, isOwner = false }) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,63}$/.test(String(username || "").trim()))
      return fail("Username must be 1–64 letters, numbers, dots, underscores, @ or hyphens.");
    if (doc.users.some((u) => !u.deletedAt && normalizeUsername(u.username) === normalizeUsername(username)))
      return fail("Username already exists.");
    if (!doc.roles.some((r) => r.id === role)) return fail("Invalid role.");
    const policy = validatePasswordPolicy(this.config.passwordPolicy, password);
    if (!policy.ok) return policy;
    const now = nowIso();
    const user = {
      id: `u_${crypto.randomUUID()}`,
      username: String(username).trim(),
      displayName: String(displayName || username)
        .trim()
        .slice(0, 100),
      role,
      isOwner,
      passwordHash: await bcrypt.hash(password, this.config.security.bcryptRounds),
      revision: 1,
      disabled: false,
      createdAt: now,
      updatedAt: now
    };
    doc.users.push(user);
    return { ok: true, user };
  }
  async issueTicket(kind) {
    if (!["setup", "recovery"].includes(kind)) return fail("Invalid ticket kind.");
    const token = crypto.randomBytes(32).toString("base64url");
    return this.transaction(async (doc) => {
      const owner = doc.users.find((u) => u.isOwner && !u.deletedAt);
      if ((kind === "setup") === Boolean(owner))
        return fail("Ticket is not applicable to this installation.");
      doc.tickets[kind] = {
        digest: digest(token),
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        ownerId: owner?.id || null
      };
      this.event(doc, `owner_${kind}_issued`, null, owner?.id || null);
      return { ok: true, token, expiresAt: doc.tickets[kind].expiresAt };
    });
  }
  validTicket(doc, kind, token) {
    const t = doc.tickets[kind];
    return (
      t &&
      Date.parse(t.expiresAt) > Date.now() &&
      typeof token === "string" &&
      token.length <= 256 &&
      /^[a-f0-9]{64}$/.test(t.digest) &&
      crypto.timingSafeEqual(Buffer.from(t.digest, "hex"), Buffer.from(digest(token), "hex"))
    );
  }
  async canInitializeOwner(token) {
    const doc = await this.readDocument();
    return doc.users.length === 0 && Boolean(this.validTicket(doc, "setup", token));
  }
  async initializeOwner(input) {
    return this.transaction(async (doc) => {
      if (doc.users.length) return fail("Owner is already initialized.", 409);
      if (!this.validTicket(doc, "setup", input.token))
        return fail("Invalid or expired setup credential.", 403);
      const created = await this.newUser(doc, { ...input, role: "admin", isOwner: true });
      if (!created.ok) return created;
      delete doc.tickets.setup;
      this.event(doc, "owner_initialized", created.user.id, created.user.id);
      return { ok: true };
    });
  }
  async recoverOwner(token, password) {
    return this.transaction(async (doc) => {
      if (!this.validTicket(doc, "recovery", token))
        return fail("Invalid or expired recovery credential.", 403);
      const owner = doc.users.find((u) => u.isOwner && !u.deletedAt);
      if (!owner || doc.tickets.recovery.ownerId !== owner.id) return fail("Recovery target changed.");
      const policy = validatePasswordPolicy(this.config.passwordPolicy, password);
      if (!policy.ok) return policy;
      owner.passwordHash = await bcrypt.hash(password, this.config.security.bcryptRounds);
      owner.revision++;
      owner.mustChangePassword = false;
      delete owner.temporaryExpiresAt;
      doc.epoch = crypto.randomUUID();
      doc.tickets = {};
      this.event(doc, "owner_recovered", null, owner.id);
      return { ok: true };
    });
  }
  async createUser(input) {
    return this.transaction(async (doc) => {
      const actor = this.actor(doc, input.actor),
        role = doc.roles.find((r) => r.id === input.role);
      if (
        !hasPermission(actor, "accounts.manage") ||
        !role ||
        (!actor.isOwner && !role.permissions.every((p) => actor.permissions.includes(p)))
      )
        return fail("Forbidden", 403);
      const overrides = input.flagOverrides === undefined ? {} : input.flagOverrides;
      if (!await this.validateGrantChanges(actor, {}, overrides) ||
          (role.id === "admin" && Object.keys(overrides).length)) return fail("Invalid flag overrides.", 403);
      const result = await this.newUser(doc, { ...input, isOwner: false });
      if (!result.ok) return result;
      result.user.flagOverrides = overrides;
      if (!await this.canManage(actor, result.user, doc)) return fail("Account exceeds your permission or restriction scope.", 403);
      if (role.permissions.some((p) => SENSITIVE_PERMISSIONS.includes(p)) && input.confirmSensitiveDelegation !== true)
        return fail("Explicit Owner confirmation is required for sensitive role assignment.", 400);
      result.user.requiresOwnerPasswordReset = this.principal(result.user, doc).permissions.length > 0;
      this.event(doc, "user_create", actor.id, result.user.id);
      return { ok: true, user: this.principal(result.user, doc) };
    });
  }
  async updateAccount(id, input, actorId) {
    return this.transaction(async (doc) => {
      const actor = this.actor(doc, actorId),
        target = doc.users.find((u) => u.id === id && !u.deletedAt);
      if (!target || !await this.canManage(actor, target, doc)) return fail("Forbidden", 403);
      const role = doc.roles.find((r) => r.id === (input.role || target.role));
      if (!role || (!actor.isOwner && !role.permissions.every((p) => actor.permissions.includes(p))))
        return fail("Role exceeds your authority.", 403);
      const before = target.flagOverrides || {};
      const flagOverrides = input.flagOverrides === undefined ? before : input.flagOverrides;
      if (!await this.validateGrantChanges(actor, before, flagOverrides) ||
          (role.id === "admin" && Object.keys(flagOverrides).length)) return fail("Invalid flag overrides.", 403);
      const proposed = { ...target, role: role.id, flagOverrides };
      if (!await this.canManage(actor, proposed, doc)) return fail("Account exceeds your permission or restriction scope.", 403);
      if (role.id !== target.role && role.permissions.some((p) => SENSITIVE_PERMISSIONS.includes(p)) && input.confirmSensitiveDelegation !== true)
        return fail("Explicit Owner confirmation is required for sensitive role assignment.", 400);
      if (input.username !== undefined) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,63}$/.test(String(input.username).trim()))
          return fail("Invalid username.");
        if (
          doc.users.some(
            (u) =>
              u.id !== id &&
              !u.deletedAt &&
              normalizeUsername(u.username) === normalizeUsername(input.username)
          )
        )
          return fail("Username already exists.");
        target.username = String(input.username).trim();
      }
      if (input.displayName !== undefined)
        target.displayName = String(input.displayName).trim().slice(0, 100);
      if (input.disabled !== undefined && typeof input.disabled !== "boolean")
        return fail("disabled must be a boolean.");
      if (this.principal(target, doc).permissions.length || effectiveRolePermissions(role).length)
        target.requiresOwnerPasswordReset = true;
      target.role = role.id;
      target.flagOverrides = flagOverrides;
      target.disabled = input.disabled ?? target.disabled;
      target.revision++;
      target.updatedAt = nowIso();
      this.event(doc, "user_update", actorId, id);
      return { ok: true };
    });
  }
  async changePassword(id, oldPassword, newPassword) {
    return this.transaction(async (doc) => {
      const t = doc.users.find((u) => u.id === id && !u.deletedAt && !u.disabled);
      if (
        !t ||
        (t.temporaryExpiresAt && Date.parse(t.temporaryExpiresAt) <= Date.now()) ||
        !(await bcrypt.compare(oldPassword, t.passwordHash))
      )
        return fail("Current password is incorrect.");
      const p = validatePasswordPolicy(this.config.passwordPolicy, newPassword);
      if (!p.ok) return p;
      t.passwordHash = await bcrypt.hash(newPassword, this.config.security.bcryptRounds);
      t.revision++;
      t.mustChangePassword = false;
      delete t.temporaryExpiresAt;
      this.event(doc, "password_change", id, id);
      return { ok: true };
    });
  }
  generateTemporaryPassword() {
    const prefix = "aA1" + String(this.config.passwordPolicy.allowedSymbols || "").slice(0, 1);
    const value = prefix + crypto.randomBytes(36).toString("hex");
    const candidate = value.slice(0, Math.max(this.config.passwordPolicy.minLength, 32));
    const check = validatePasswordPolicy(this.config.passwordPolicy, candidate);
    if (!check.ok) throw new Error("Configured password policy cannot generate a safe temporary credential.");
    return candidate;
  }
  async resetPassword(id, actorId) {
    return this.transaction(async (doc) => {
      const t = doc.users.find((u) => u.id === id && !u.deletedAt);
      if (!t || !await this.canManage(this.actor(doc, actorId), t, doc)) return fail("Forbidden", 403);
      const actor = this.actor(doc, actorId);
      if (!actor.isOwner && (t.requiresOwnerPasswordReset || this.principal(t, doc).permissions.length))
        return fail("Only Owner may reset an administrator password.", 403);
      const tempPassword = this.generateTemporaryPassword();
      t.passwordHash = await bcrypt.hash(tempPassword, this.config.security.bcryptRounds);
      t.revision++;
      t.mustChangePassword = true;
      t.temporaryExpiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      this.event(doc, "password_reset", actorId, id);
      return { ok: true, username: t.username, tempPassword, expiresAt: t.temporaryExpiresAt };
    });
  }
  async deleteUser(id, actorId) {
    return this.transaction(async (doc) => {
      const t = doc.users.find((u) => u.id === id && !u.deletedAt);
      if (!t || !await this.canManage(this.actor(doc, actorId), t, doc)) return fail("Forbidden", 403);
      // Tombstone, never cascade-delete recoverable private content.
      t.deletedAt = nowIso();
      t.disabled = true;
      t.passwordHash = null;
      t.role = null;
      delete t.flagOverrides;
      t.revision++;
      this.event(doc, "user_delete", actorId, id, { contentRetained: true });
      return { ok: true };
    });
  }
  async saveRole(input, actorId) {
    return this.transaction(async (doc) => {
      const actor = this.actor(doc, actorId);
      if (!hasPermission(actor, "accounts.manage")) return fail("Forbidden", 403);
      const id = String(input.id || "");
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || ["owner", "superadmin"].includes(id)) return fail("Invalid role ID.");
      if (id === "admin") return fail("Admin has fixed authority.", 403);
      if (!Array.isArray(input.permissions)) return fail("Permissions must be an array.");
      const permissions = [...new Set(input.permissions)],
        current = doc.roles.find((r) => r.id === id);
      if (permissions.some((p) => !Object.hasOwn(PERMISSIONS, p))) return fail("Unknown permission.");
      if (id === "user" && (permissions.length || (input.name && input.name !== "User")))
        return fail("User has fixed functional authority.");
      const flagGrants = input.flagGrants === undefined ? current?.flagGrants || [] : input.flagGrants;
      if (!validGrants(flagGrants)) return fail("Invalid flag grants.");
      const grantableFlags = new Set((await this.availableFlags(actor)).map((flag) => flag.id));
      if (flagGrants.some((id) => !grantableFlags.has(id))) return fail("Flag grant exceeds your scope.", 403);
      if (
        !actor.isOwner &&
        (actor.role === id ||
          [...permissions, ...(current?.permissions || [])].some((p) => !actor.permissions.includes(p)))
      )
        return fail("Role exceeds your authority.", 403);
      const name = String(input.name || current?.name || id).normalize("NFKC").trim().slice(0, 80);
      if (!name || /\p{C}/u.test(name) || (["owner", "admin", "user", "superadmin"].includes(name.toLowerCase()) && name.toLowerCase() !== id) ||
          doc.roles.some((r) => r.id !== id && r.name.trim().toLowerCase() === name.toLowerCase()))
        return fail("Choose a unique role name; Owner, Admin and User are reserved.");
      const sensitive = permissions.filter((p) => SENSITIVE_PERMISSIONS.includes(p));
      if (!actor.isOwner && [...permissions, ...(current?.permissions || [])].some((p) => SENSITIVE_PERMISSIONS.includes(p)))
        return fail("Only Owner may delegate or edit sensitive roles.", 403);
      if (!current && (permissions.length || flagGrants.length)) return fail("Create the role before adding grants.");
      if (sensitive.length && input.confirmSensitiveDelegation !== true)
        return fail("Confirm sensitive delegation: backups disclose credentials/private content; audit retention can permanently remove events.");
      const role = { id, name, permissions, flagGrants, ...(sensitive.length ? { ownerDelegated: sensitive } : {}) };
      for (const candidate of [current, role].filter(Boolean)) {
        if (!await this.canControlAuthority(actor, this.roleAuthority(candidate)))
          return fail("Role must remain strictly below your authority and restriction scope.", 403);
      }
      for (const user of doc.users.filter((u) => !u.deletedAt && !u.isOwner && u.role === id)) {
        if (!await this.canControlAuthority(actor, this.principal(user, doc)) ||
            !await this.canControlAuthority(actor, this.principal(user, doc, role)))
          return fail("An assigned account exceeds your authority or restriction scope.", 403);
      }
      for (const user of doc.users.filter((u) => !u.deletedAt && !u.isOwner && u.role === id)) {
        if (effectiveRolePermissions(current).length || permissions.length) user.requiresOwnerPasswordReset = true;
        user.revision++;
        user.updatedAt = nowIso();
      }
      if (current) doc.roles[doc.roles.indexOf(current)] = role;
      else doc.roles.push(role);
      this.event(doc, "role_update", actorId, id, { permissions, ownerDelegated: sensitive, reason: sensitive.length ? "Owner explicitly delegated sensitive authority." : "Role permissions updated." });
      return { ok: true };
    });
  }
  async roleRemovalPlan(actorId, id, replacementId, doc = null) {
    doc ||= await this.readDocument();
    const actor = this.actor(doc, actorId);
    const role = doc.roles.find((candidate) => candidate.id === id);
    const replacement = doc.roles.find((candidate) => candidate.id === replacementId && candidate.id !== id);
    const denied = fail("Role reassignment is unavailable.", 403);
    if (!actor || !hasPermission(actor, "accounts.manage") || !role ||
        DEFAULT_ROLES.some((fixed) => fixed.id === id) ||
        !await this.canControlAuthority(actor, this.roleAuthority(role))) return denied;
    const accounts = doc.users.filter((user) => !user.deletedAt && user.role === id);
    if ((accounts.length || replacementId) && !replacement) return fail("Choose an eligible replacement role.");
    if (replacement && !await this.canControlAuthority(actor, this.roleAuthority(replacement))) return denied;

    const changes = [];
    for (const account of accounts) {
      const before = this.principal(account, doc);
      const after = this.principal({ ...account, role: replacement.id }, doc, replacement);
      if ((after.automaticFlagAccess && Object.keys(account.flagOverrides || {}).length) ||
          !await this.canControlAuthority(actor, before) || !await this.canControlAuthority(actor, after)) return denied;
      changes.push({ id: account.id,
        gainedPermissions: after.permissions.filter((p) => !before.permissions.includes(p)),
        lostPermissions: before.permissions.filter((p) => !after.permissions.includes(p)),
        gainedFlags: after.flagIds.filter((flag) => !before.flagIds.includes(flag)),
        lostFlags: before.flagIds.filter((flag) => !after.flagIds.includes(flag)),
        automaticFlagAccess: after.automaticFlagAccess });
    }
    const version = digest(JSON.stringify([doc.epoch, actorId, actor.permissions, actor.flagIds,
      role, replacement, accounts.map((account) => [account.id, account.revision]), changes]));
    return { ok: true, version, changes, sensitive: effectiveRolePermissions(replacement)
      .some((permission) => SENSITIVE_PERMISSIONS.includes(permission)) };
  }

  async deleteRole(actorId, { id, replacementId, version, confirmSensitiveDelegation }) {
    return this.transaction(async (doc) => {
      const plan = await this.roleRemovalPlan(actorId, id, replacementId, doc);
      if (!plan.ok) return plan;
      if (plan.version !== version) return fail("Role reassignment changed. Review the current plan.", 409);
      if (plan.sensitive && confirmSensitiveDelegation !== true) return fail("Confirm sensitive role assignment.");
      for (const change of plan.changes) {
        const account = doc.users.find((user) => user.id === change.id);
        account.requiresOwnerPasswordReset ||= Boolean(this.principal(account, doc).permissions.length ||
          effectiveRolePermissions(doc.roles.find((role) => role.id === replacementId)).length);
        account.role = replacementId;
        account.revision++;
        account.updatedAt = nowIso();
      }
      doc.roles = doc.roles.filter((role) => role.id !== id);
      this.event(doc, "role_delete", actorId, id, { replacementId, reassigned: plan.changes.length });
      return { ok: true, reassigned: plan.changes.length, affectedIds: plan.changes.map(({ id }) => id) };
    });
  }

  async canReplay(actorId, action, parameters, reviewedAuthority) {
    const doc = await this.readDocument(), actor = this.actor(doc, actorId);
    if (!actor || actor.mustChangePassword) return false;
    if (action === "account-change-password") return parameters[0] === actorId;
    if (!hasPermission(actor, "accounts.manage")) return false;
    if (actor.isOwner) return true;
    if (action === "role-delete" || action === "account-delete") {
      // The actor and inputs are already receipt-bound. The original target
      // scope has been removed, so only the same durable authority may replay.
      return actor.authorizationVersion === reviewedAuthority;
    }
    if (action === "role-save") {
      const role = doc.roles.find((candidate) => candidate.id === parameters[0].id);
      return Boolean(role && role.id !== actor.role &&
        (await this.managementCapabilities(actorId)).roles[role.id]?.edit);
    }
    const target = doc.users.find((user) => user.id === parameters[0] && !user.deletedAt);
    return Boolean(target && await this.canManage(actor, target, doc) && (action !== "account-reset" ||
      (!target.requiresOwnerPasswordReset && !this.principal(target, doc).permissions.length)));
  }

  async removeFlagReferences(id) {
    return this.transaction(async (doc) => {
      for (const role of doc.roles) role.flagGrants = role.flagGrants.filter((flagId) => flagId !== id);
      for (const account of doc.users) {
        if (account.flagOverrides) delete account.flagOverrides[id];
      }
      doc.epoch = crypto.randomUUID();
      return { ok: true };
    });
  }

  async updateLastLogin(id) {
    return this.transaction(async (d) => {
      const u = d.users.find((u) => u.id === id && !u.deletedAt && !u.disabled);
      if (!u) return fail("Account unavailable.");
      u.lastLoginAt = nowIso();
      return { ok: true };
    });
  }
  // Pure staging interface for #17: no application data is replaced here.
  async prepareRestoredAccounts(backup, { ownerChoice, newOwner, resetPassword, renameAccounts = {}, renameConflictingAccountTo } = {}) {
    const destination = await this.readDocument(),
      restored = structuredClone(backup);
    this.validateDocument(restored);
    const sourceOwner = restored.users.find((u) => u.isOwner && !u.deletedAt),
      destOwner = destination.users.find((u) => u.isOwner && !u.deletedAt);
    if (!sourceOwner) throw new Error("Snapshot must have exactly one Owner.");
    let chosen;
    if (ownerChoice === "destination" && destOwner) chosen = structuredClone(destOwner);
    else if (ownerChoice === "backup" && destOwner) chosen = structuredClone(sourceOwner);
    else if (ownerChoice === "new" && !destOwner && newOwner) {
      const staged = emptyAccounts(),
        result = await this.newUser(staged, { ...newOwner, role: "admin", isOwner: true });
      if (!result.ok) throw new Error(result.message);
      chosen = result.user;
    } else throw new Error("Explicit valid Owner choice is required.");
    if (resetPassword !== undefined) {
      const p = validatePasswordPolicy(this.config.passwordPolicy, resetPassword);
      if (!p.ok) throw new Error(p.message);
      chosen.passwordHash = await bcrypt.hash(resetPassword, this.config.security.bcryptRounds);
    }
    if (!/^\$2[ab]\$(?:0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/.test(chosen.passwordHash) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,63}$/.test(chosen.username) ||
        chosen.disabled || chosen.deletedAt ||
        (resetPassword === undefined && (chosen.temporaryExpiresAt || chosen.mustChangePassword)))
      throw new Error("Chosen Owner is not functional.");
    const collision = restored.users.find((u) => !u.deletedAt && u.id !== chosen.id &&
      normalizeUsername(u.username) === normalizeUsername(chosen.username));
    if (collision && renameConflictingAccountTo) {
      renameAccounts = { ...renameAccounts, [collision.id]: renameConflictingAccountTo };
    }
    for (const [id, username] of Object.entries(renameAccounts)) {
      const account = restored.users.find((u) => u.id === id);
      if (!account || account.id === chosen.id || !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,63}$/.test(username))
        throw new Error("Invalid explicit account reconciliation.");
      account.username = username;
    }
    const matchingIdentity = restored.users.find((u) => u.id === chosen.id);
    if (matchingIdentity && matchingIdentity.createdAt !== chosen.createdAt)
      throw new Error("Owner identity collision has conflicting provenance.");
    // Retain former Owner identity as an ordinary account for content references.
    for (const u of restored.users) u.isOwner = false;
    restored.users = restored.users.filter((u) => u.id !== chosen.id);
    if (
      restored.users.some(
        (u) => !u.deletedAt && normalizeUsername(u.username) === normalizeUsername(chosen.username)
      )
    )
      throw new Error("Owner name collision requires explicit account reconciliation.");
    chosen.isOwner = true;
    chosen.mustChangePassword = false;
    delete chosen.temporaryExpiresAt;
    if (!restored.roles.some((r) => r.id === chosen.role)) chosen.role = "admin";
    restored.users.push(chosen);
    restored.epoch = crypto.randomUUID();
    restored.tickets = {};
    restored.events = Array.from(
      new Map([...destination.events, ...restored.events].map((e) => [e.id, e])).values()
    );
    this.event(restored, "restore_owner_selected", null, chosen.id, { ownerChoice });
    this.validateDocument(restored);
    return restored;
  }
  async rotateSessionEpoch() {
    return this.transaction(async (doc) => {
      doc.epoch = crypto.randomUUID();
      return { ok: true };
    });
  }

  // Hosting-only activation hook. #17 must coordinate all application stores
  // and rollback before invoking this; it deliberately has no HTTP endpoint.
  async activateRestoredAccounts(staged, sessionService) {
    const candidate = structuredClone(staged);
    this.validateDocument(candidate);
    const result = await this.transaction(async (doc) => {
      candidate.epoch = crypto.randomUUID();
      candidate.tickets = {};
      candidate.events = Array.from(
        new Map([...doc.events, ...candidate.events].map((e) => [e.id, e])).values()
      );
      this.event(
        candidate,
        "restore_accounts_activated",
        null,
        candidate.users.find((u) => u.isOwner && !u.deletedAt).id
      );
      for (const key of Object.keys(doc)) delete doc[key];
      Object.assign(doc, candidate);
      return { ok: true };
    });
    if (result.ok && sessionService) await sessionService.invalidateAllSessions();
    return result;
  }
}
module.exports = { UserService, normalizeUsername, emptyAccounts };
