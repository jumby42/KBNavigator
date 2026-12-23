// Owner is a protected account designation, never an assignable role.
const PERMISSIONS = Object.freeze({
  "content.manage": "Manage content",
  "accounts.manage": "Manage accounts and roles",
  "drafts.recover": "Recover private drafts",
  "flags.manage": "Manage flags",
  "settings.manage": "Manage settings",
  "audit.manage": "Manage audit",
  "backups.manage": "Manage backups"
});

const SENSITIVE_PERMISSIONS = Object.freeze(["audit.manage", "backups.manage"]);
const DEFAULT_ROLES = Object.freeze([
  Object.freeze({ id: "user", name: "User", permissions: Object.freeze([]), flagGrants: Object.freeze([]) }),
  Object.freeze({ id: "admin", name: "Admin", permissions: Object.freeze([
    "content.manage", "accounts.manage", "drafts.recover", "flags.manage", "settings.manage"
  ]), flagGrants: Object.freeze([]) })
]);

const effectiveRolePermissions = (role) => {
  const fixed = DEFAULT_ROLES.find(({ id }) => id === role?.id);
  if (fixed) return [...fixed.permissions];
  return (role?.permissions || []).filter((permission) =>
    !SENSITIVE_PERMISSIONS.includes(permission) || role.ownerDelegated?.includes(permission));
};

const strictlyBelow = (actor, target) => Boolean(actor && target &&
  target.permissions.every((permission) => actor.permissions.includes(permission)) &&
  actor.permissions.some((permission) => !target.permissions.includes(permission)));

const hasPermission = (principal, permission) => Boolean(
  principal && !principal.mustChangePassword && Object.hasOwn(PERMISSIONS, permission) &&
  (principal.isOwner || principal.permissions?.includes(permission)));

const canReadAccountDirectory = (principal) => principal.automaticFlagAccess ||
  ["accounts.manage", "audit.manage"].some((permission) => principal.permissions.includes(permission));

const FLAG_ID = /^f_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function effectiveFlagIds(grants, overrides = {}) {
  const effective = new Set(grants || []);
  for (const [id, value] of Object.entries(overrides)) {
    if (value === "allow") effective.add(id);
    if (value === "deny") effective.delete(id);
  }
  return [...effective].sort();
}

const canAccessFlag = (principal, id) => Boolean(principal && !principal.mustChangePassword && FLAG_ID.test(id) &&
  (principal.automaticFlagAccess || principal.flagIds?.includes(id)));

module.exports = { FLAG_ID, canAccessFlag, effectiveFlagIds, PERMISSIONS, DEFAULT_ROLES, hasPermission, SENSITIVE_PERMISSIONS,
  canReadAccountDirectory, effectiveRolePermissions, strictlyBelow };
