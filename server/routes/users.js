const express = require("express");
const { requireAuth } = require("../middleware/require-auth");
const { requirePermission } = require("../middleware/require-permission");
const { PERMISSIONS, SENSITIVE_PERMISSIONS } = require("../services/permissions");
function createUsersRouter({ userService, accountOperations }) {
  const router = express.Router();
  router.use(requireAuth(), requirePermission("accounts.manage"));
  router.get("/", async (req, res, next) => {
    try {
      res.json({
        ok: true,
        users: await userService.listUsers(),
        roles: await userService.listRoles(),
        flags: await userService.availableFlags(req.auth.user),
        permissions: PERMISSIONS, sensitivePermissions: SENSITIVE_PERMISSIONS, capabilities: await userService.managementCapabilities(req.auth.user.id)
      });
    } catch (e) {
      next(e);
    }
  });
  router.post("/", async (req, res, next) => {
    try {
      const { username, password, role, displayName, flagOverrides, confirmSensitiveDelegation } = req.body || {};
      const result = await userService.createUser({
        username,
        password,
        role,
        displayName, flagOverrides, confirmSensitiveDelegation,
        actor: req.auth.user.id
      });
      res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (e) {
      next(e);
    }
  });
  for (const action of ["update", "reset-password", "delete"]) {
    router.post("/" + action, async (req, res, next) => {
      try {
        const { id, confirm } = req.body || {};
        const actor = req.auth.user.id;
        let result;
        if (action === "update") result = await accountOperations.updateAccount(id, req.body, actor, req.get("Idempotency-Key"));
        else if (action === "reset-password") result = await accountOperations.resetPassword(id, actor, req.get("Idempotency-Key"));
        else result = await accountOperations.deleteAccount(id, confirm, actor, req.get("Idempotency-Key"));
        res.status(result.ok ? 200 : result.statusCode || 400).json(result);
      } catch (e) {
        next(e);
      }
    });
  }
  return router;
}
function createRolesRouter({ userService, accountOperations }) {
  const router = express.Router();
  router.use(requireAuth(), requirePermission("accounts.manage"));
  router.get("/", async (req, res, next) => {
    try {
      res.json({ ok: true, roles: await userService.listRoles(), permissions: PERMISSIONS, sensitivePermissions: SENSITIVE_PERMISSIONS, capabilities: await userService.managementCapabilities(req.auth.user.id) });
    } catch (e) {
      next(e);
    }
  });
  router.post("/", async (req, res, next) => {
    try {
      const result = await accountOperations.saveRole(req.body || {}, req.auth.user.id, req.get("Idempotency-Key"));
      res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (e) {
      next(e);
    }
  });
  router.post("/delete-plan", async (req, res, next) => {
    try {
      const result = await userService.roleRemovalPlan(req.auth.user.id, req.body?.id, req.body?.replacementId);
      res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) { next(error); }
  });
  router.post("/delete", async (req, res, next) => {
    try {
      const result = await accountOperations.deleteRole(req.body || {}, req.auth.user.id, req.get("Idempotency-Key"));
      res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) { next(error); }
  });
  return router;
}
module.exports = { createUsersRouter, createRolesRouter };
