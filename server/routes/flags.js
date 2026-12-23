const express = require("express");
const { requireAuth } = require("../middleware/require-auth");
const { requirePermission } = require("../middleware/require-permission");
const { hasPermission } = require("../services/permissions");
const { BOOTSTRAP_ICON_CLASSES } = require("../services/flag-service");

function createFlagsRouter({ flagService, kbService, userService, journal, flagDeletion }) {
  const router = express.Router();
  router.use(requireAuth());
  router.get("/settings", requirePermission("settings.manage"), async (_req, res, next) => {
    try { res.json({ ok: true, uiSettings: await flagService.getUiSettings() }); } catch (error) { next(error); }
  });
  router.post("/settings", requirePermission("settings.manage"), async (req, res, next) => {
    try {
      const result = await flagService.updateUiSettings(req.body || {});
      res.status(result.ok ? 200 : 400).json(result);
    } catch (error) { next(error); }
  });

  router.use(requirePermission("flags.manage"));
  router.get("/", async (_req, res, next) => {
    try {
      const flags = await flagService.listDefinitions();
      for (const flag of flags) {
        flag.canDelete = (await flagDeletion.preview(_req.auth.user.id, flag.id)).ok;
      }
      res.json({
        ok: true,
        flags,
        uiSettings: await flagService.getUiSettings(),
        allowedIconClasses: BOOTSTRAP_ICON_CLASSES
      });
    } catch (error) { next(error); }
  });

  for (const [endpoint, action] of [["/", "flag-create"], ["/update", "flag-update"]]) {
    router.post(endpoint, async (req, res, next) => {
      try {
        const input = req.body || {};
        const actor = req.auth.user.id;
        const result = await journal.run({
          id: req.get("Idempotency-Key"), actor, action, parameters: input, authorization: true,
          authorizeReplay: async () => hasPermission(await userService.getPrincipal(actor), "flags.manage")
        }, () => flagService.saveDefinition(endpoint === "/" ? null : input.id, input));
        if (result.ok && !result.replayed) kbService?.markSearchIndexDirty(action);
        res.status(result.ok ? 200 : result.statusCode || 400).json(result);
      } catch (error) { next(error); }
    });
  }
  router.post("/delete-plan", async (req, res, next) => {
    try {
      const result = await flagDeletion.preview(req.auth.user.id, req.body?.id);
      res.status(result.ok ? 200 : result.statusCode).json(result);
    } catch (error) { next(error); }
  });
  router.post("/delete", async (req, res, next) => {
    try {
      const result = await flagDeletion.delete(req.auth.user.id, req.body?.id, req.body?.version, req.get("Idempotency-Key"));
      res.status(result.ok ? 200 : result.statusCode).json(result);
    } catch (error) { next(error); }
  });
  return router;
}

module.exports = { createFlagsRouter };
