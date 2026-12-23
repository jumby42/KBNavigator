const express = require("express");

const { requireAuth } = require("../middleware/require-auth");
const { requirePermission } = require("../middleware/require-permission");
const { requireAuditAccess } = require("../middleware/require-audit-access");

function createAuditRouter({ auditService, userService }) {
  const router = express.Router();
  router.use(requireAuth(), requireAuditAccess());
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "private, no-store"); next(); });

  router.get("/events", async (req, res, next) => {
    try {
      const directory = await userService.listUsers({ includeDeleted: true });
      const result = auditService.queryEvents(req.query, queryOptions(req, directory));
      const names = new Map(directory.map(({ id, username, deletedAt }) => [
        id, username + (deletedAt ? " (deleted account)" : "")
      ]));
      result.rows = result.rows.map((row) => ({ ...row, actorLabel: names.get(row.actor) || row.actor }));
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/export.csv", async (req, res, next) => {
    try {
      const directory = typeof req.query.actor === "string" && req.query.actor.trim()
        ? await userService.listUsers({ includeDeleted: true }) : [];
      const csv = auditService.exportCsv(req.query, queryOptions(req, directory));
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", "attachment; filename=\"audit-events.csv\"");
      return res.status(200).send(csv);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/settings", (_req, res, next) => {
    try {
      const snapshot = auditService.getSettingsSnapshot();
      return res.json(snapshot);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

function createManagementAuditRouter({ auditService }) {
  const router = express.Router();
  router.use(requireAuth(), requirePermission("audit.manage"));

  router.get("/settings", (_req, res) => res.json(auditService.getSettingsSnapshot()));
  router.post("/settings", async (req, res, next) => {
    try {
      const result = auditService.updateSettings(req.body || {}, req.auth.user.id);
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

function queryOptions(req, directory) {
  const actor = typeof req.query.actor === "string" ? req.query.actor.trim().toLowerCase() : "";
  return {
    includePublicationEvidence: req.auth.user.isOwner,
    actorIds: actor ? directory.filter(({ username }) => username.toLowerCase().includes(actor)).map(({ id }) => id) : []
  };
}
module.exports = {
  createAuditRouter,
  createManagementAuditRouter
};