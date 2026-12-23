const express = require("express");
const { createLoginRateLimiter } = require("../middleware/rate-limit");
const { createRestoreUpload } = require("./backups");
function createSetupRouter({ userService, config, backupService }) {
  const router = express.Router();
  const authorize = (req) => userService.canInitializeOwner(req.get("X-KBN-Setup-Credential"));
  router.post("/restore", createLoginRateLimiter(config), async (req, res, next) => {
    try {
      if (!await authorize(req)) return res.status(403).json({ ok: false, message: "The setup credential is invalid or expired." });
      return next();
    } catch (error) {
      return next(error);
    }
  }, createRestoreUpload(config, authorize), async (req, res, next) => {
    try {
      const input = { ...req.body, sourceType: "upload", token: req.get("X-KBN-Setup-Credential") };
      const result = await backupService.startRestore(input, "server-operator", req.file, { setup: true });
      if (!result.ok) return res.status(result.statusCode || 400).json(result);
      const run = await req.receiveOutsideAccountGate(() => backupService.waitForRestore(result.runId));
      if (run?.status === "completed") return res.json({ ok: true });
      if (run?.status === "failed") return res.status(400).json({ ok: false, message: run.errorMessage });
      return res.status(503).json({ ok: false, message: "The restore result is unavailable. Check installation status after the service recovers." });
    } catch (error) {
      return next(error);
    }
  });
  router.get("/status", async (_req, res, next) => {
    try {
      res.json({ ok: true, needsSetup: !(await userService.hasOwner()) });
    } catch (e) {
      next(e);
    }
  });
  router.post("/owner", createLoginRateLimiter(config), async (req, res, next) => {
    try {
      const { username, password, confirmPassword, token } = req.body || {};
      if (password !== confirmPassword)
        return res.status(400).json({ ok: false, message: "Password confirmation does not match." });
      const result = await userService.initializeOwner({ username, password, token });
      res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (e) {
      next(e);
    }
  });
  return router;
}
module.exports = { createSetupRouter };
