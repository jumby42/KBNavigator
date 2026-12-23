// Owner is a protected account designation, never an assignable role.
const PERMISSIONS = Object.freeze({
  "content.edit": "Create and edit trusted content; submit revisions",
  "content.readRestricted": "Read all restricted articles and their attachments",
  "content.review": "Review submissions and publish directly, including history rollback",
  "content.delete": "Move content to Trash",
  "content.restore": "Restore content from Trash",
  "content.purge": "Permanently delete content/history and perform destructive conversions",
  "drafts.recover": "Read and reassign other authors' private drafts, including active and deleted accounts",
  "locks.manage": "Force-release abandoned editing locks; does not grant private-draft access",
  "users.manage": "Manage strictly lower-authority accounts; reset ordinary User passwords only",
  "roles.manage": "Manage lower-authority roles; cannot delegate Owner-controlled permissions",
  "flags.manage": "Administer restriction policies and article allowlists",
  "appearance.manage": "Configure global flag contrast defaults",
  "approvals.manage": "Configure whether flag edits require approval",
  "audit.view": "View and export audit history",
  "audit.manage": "Configure audit retention; shortening it permanently removes older events (Owner delegation required)",
  "backups.manage": "Create, download and delete backups exposing private content and account hashes (Owner delegation required; restoration Owner-only)"
});
const SENSITIVE_PERMISSIONS = Object.freeze(["audit.manage", "backups.manage"]);
const EDITOR_PERMISSIONS = ["content.edit", "content.readRestricted"];
const PERMISSION_REQUIREMENTS = Object.freeze({
  "content.edit": ["content.readRestricted"],
  "content.review": EDITOR_PERMISSIONS,
  "content.delete": EDITOR_PERMISSIONS,
  "content.restore": EDITOR_PERMISSIONS,
  "content.purge": EDITOR_PERMISSIONS,
  "drafts.recover": EDITOR_PERMISSIONS,
  "locks.manage": EDITOR_PERMISSIONS,
  "flags.manage": ["content.readRestricted"]
});
function permissionError(permissions) {
  for (const permission of permissions) {
    const missing = (PERMISSION_REQUIREMENTS[permission] || []).filter((p) => !permissions.includes(p));
    if (missing.length) return `${permission} requires ${missing.join(" and ")}. No permissions were added.`;
  }
  return null;
}
const effectiveRolePermissions = (role) => (role?.permissions || []).filter((p) =>
  !SENSITIVE_PERMISSIONS.includes(p) || (Array.isArray(role.ownerDelegated) && role.ownerDelegated.includes(p)));
const strictlyBelow = (actor, target) => Boolean(actor && target &&
  target.permissions.every((p) => actor.permissions.includes(p)) &&
  actor.permissions.some((p) => !target.permissions.includes(p)));
const DEFAULT_ROLES = Object.freeze([
  { id: "user", name: "User", permissions: [] },
  { id: "admin", name: "Admin", permissions: Object.keys(PERMISSIONS).filter(
    (p) => !["content.purge", "appearance.manage", "locks.manage", ...SENSITIVE_PERMISSIONS].includes(p)) }
]);
const hasPermission = (principal, permission) =>
  Boolean(principal && (principal.isOwner || principal.permissions?.includes(permission)));
module.exports = { PERMISSIONS, DEFAULT_ROLES, hasPermission, SENSITIVE_PERMISSIONS,
  PERMISSION_REQUIREMENTS, permissionError, effectiveRolePermissions, strictlyBelow };
