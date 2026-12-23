const { randomUUID } = require("node:crypto");

function attachAuthContext(config, userService) {
  return async (req, _res, next) => {
    try {
      let sessionUser = req.session && req.session.user ? req.session.user : null;
      if (sessionUser) {
        const current = await userService.getById(sessionUser.id);
        // A removed/recreated account, reset credential, or obsolete role must
        // never regain authority from a surviving or concurrently saved session.
        if (!current || current.disabled || (current.temporaryExpiresAt && Date.parse(current.temporaryExpiresAt) <= Date.now()) || req.session.accountKey !== await userService.sessionKey(current)) {
          await new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
          sessionUser = null;
        } else {
          sessionUser = await userService.getPrincipal(current.id);
          req.session.user = sessionUser;
          req.session.browserContext ||= randomUUID();
        }
      }
      if (sessionUser) {
        req.auth = {
          isAuthenticated: true,
          user: sessionUser,
          role: sessionUser.role,
          canApprove: Boolean(sessionUser.canApprove),
          canViewAudit: Boolean(sessionUser.canViewAudit)
        };
      } else if (config.auth.mode === "optional") {
        req.auth = {
          isAuthenticated: false,
          user: null,
          role: "user",
          canApprove: false,
          canViewAudit: false
        };
      } else {
        req.auth = {
          isAuthenticated: false,
          user: null,
          role: null,
          canApprove: false,
          canViewAudit: false
        };
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireAuth() {
  return (req, res, next) => {
    if (req.auth && req.auth.isAuthenticated) {
      return next();
    }
    return res.status(401).json({ ok: false, message: "Authentication required" });
  };
}

module.exports = {
  attachAuthContext,
  requireAuth
};
