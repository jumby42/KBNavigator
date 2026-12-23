const express = require("express");
const { randomUUID } = require("node:crypto");
const { createLoginRateLimiter } = require("../middleware/rate-limit");
const { requireAuth } = require("../middleware/require-auth");

function createAuthRouter({ config, authService, userService, logger, sessionService, accountOperations }) {
  const router = express.Router();
  const loginLimiter = createLoginRateLimiter(config);

  router.post("/login", loginLimiter, async (req, res, next) => {
    try {
      const hasOwner = await userService.hasOwner();
      if (!hasOwner) {
        return res.status(409).json({
          ok: false,
          needsSetup: true,
          message: "Owner setup is required before login.",
          authMode: config.auth.mode
        });
      }

      const { username, password, rememberMe } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({
          ok: false,
          message: "Username and password are required.",
          authMode: config.auth.mode
        });
      }

      const result = await authService.login({ username, password, ip: req.ip });
      if (!result.ok) {
        return res.status(401).json({ ...result, authMode: config.auth.mode });
      }

      // Keep concurrent work for the old principal on a different session ID.
      await new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
      req.session.user = result.user;
      req.session.accountKey = result.sessionKey;
      req.session.createdAt = new Date().toISOString();
      req.session.browserContext = randomUUID();
      if (sessionService && typeof sessionService.trackSession === "function") {
        sessionService.trackSession(result.user.id, req.sessionID);
      }
      if (rememberMe) {
        req.session.cookie.maxAge = config.auth.rememberMeDays * 24 * 60 * 60 * 1000;
      } else {
        req.session.cookie.expires = false;
      }

      return res.json({ ok: true, user: result.user, authMode: config.auth.mode });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/logout", (req, res, next) => {
    const user = req.session?.user;
    const username = user?.username;
    const sessionId = req.sessionID;
    if (sessionService && typeof sessionService.untrackSession === "function") {
      sessionService.untrackSession(username, sessionId);
    }

    req.session.destroy((err) => {
      if (err) {
        return next(err);
      }
      if (username) {
        logger.info("Logout success", {
          event: "logout_success",
          actor: user.id,
          ip: req.ip || "unknown"
        });
      }
      return res.json({ ok: true, authMode: config.auth.mode });
    });
  });

  router.get("/me", async (req, res, next) => {
    try {
      if (req.session && req.session.user) {
        return res.json({
          ok: true, user: req.session.user, authMode: config.auth.mode,
          browserContext: req.session.browserContext
        });
      }
      return res.json({ ok: false, authMode: config.auth.mode });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/change-password", requireAuth(), async (req, res, next) => {
    try {
      const { oldPassword, newPassword } = req.body || {};
      const result = await accountOperations.changePassword(req.session.user.id, oldPassword, newPassword, req.get("Idempotency-Key"));
      return result.ok ? res.json({ ok: true }) : res.status(400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

module.exports = {
  createAuthRouter
};
