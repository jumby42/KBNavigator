const { hasPermission, PERMISSIONS } = require("../services/permissions");
function requirePermission(permission) {
  return (req, res, next) => {
    if (hasPermission(req.auth?.user, permission)) return next();
    req.app?.locals.logger?.warn("Permission denied", {
      event: "permission_denied",
      permission,
      userId: req.auth?.user?.id
    });
    return res.status(403).json({ ok: false, message: "Permission required: " + PERMISSIONS[permission] });
  };
}
function requireOwner() {
  return (req, res, next) =>
    req.auth?.user?.isOwner
      ? next()
      : res.status(403).json({ ok: false, message: "Owner authority required." });
}
// Legacy management handlers expose whole trees and retained state. Scoped
// handlers consume the principal through the shared content policy in #7.
function requireAutomaticFlagAccess() {
  return (req, res, next) => {
    if (req.auth?.user?.automaticFlagAccess) return next();
    return res.status(403).json({ ok: false, message: "This operation requires instance-wide content access." });
  };
}

module.exports = { requirePermission, requireOwner, requireAutomaticFlagAccess };
