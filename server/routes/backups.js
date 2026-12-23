const express = require("express");
const multer = require("multer");
const { pipeline } = require("node:stream/promises");

const { requireAuth } = require("../middleware/require-auth");
const { requirePermission, requireOwner } = require("../middleware/require-permission");
const { createMultipartUploadParser } = require("../middleware/multipart-upload");

function createRestoreUpload(config, authorizeAfterUpload) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.backups.uploadMaxBytes,
      fields: 6,
      files: 1,
      parts: 8,
      fieldSize: 1024,
      fieldNestingDepth: 0
    }
  });
  return createMultipartUploadParser(upload.single("archive"), {
    fileSizeMessage: "Uploaded backup archive exceeds the configured size limit.",
    concurrentUploads: 1,
    authorizeAfterUpload
  });
}

function createBackupsRouter({ config, backupService }) {
  const router = express.Router();
  const parseBackupUpload = createRestoreUpload(config);
  router.use(requireAuth(), requirePermission("backups.manage"));

  router.get("/settings", async (_req, res, next) => {
    try {
      const settings = await backupService.getSettings();
      const runtime = backupService.getRuntime();
      return res.json({ ok: true, settings, runtime });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/settings", async (req, res, next) => {
    try {
      const result = await backupService.updateSettings(req.body || {});
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/runs", async (req, res, next) => {
    try {
      const limit = req.query && req.query.limit ? Number(req.query.limit) : undefined;
      const runs = await backupService.listRuns(limit);
      return res.json({ ok: true, runs, activeRun: backupService.getActiveRun() });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/runs/:runId", async (req, res, next) => {
    try {
      const run = await backupService.getRun(req.params.runId);
      if (!run) {
        return res.status(404).json({ ok: false, message: "Run not found." });
      }
      return res.json({ ok: true, run });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/runs/:runId/stream", async (req, res, next) => {
    try {
      if (req.app.locals.isStopping?.()) {
        return res.status(503).json({ ok: false, code: "SERVICE_STOPPING", message: "The service is stopping." });
      }
      const runId = String(req.params.runId || "").trim();

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }

      const sendEvent = (eventName, payload) => {
        if (res.locals.persistenceFenced || res.writableEnded) return;
        const body = JSON.stringify(payload || {});
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${body}\n\n`);
      };

      const activeRun = backupService.getActiveRun();
      if (!activeRun || activeRun.id !== runId) {
        const run = await backupService.getRun(runId);
        if (!run) {
          sendEvent("not-found", { ok: false, message: "Run not found." });
          res.end();
          return;
        }

        sendEvent("snapshot", { ok: true, run });
        sendEvent("complete", { ok: true, runId, status: run.status });
        res.end();
        return;
      }

      sendEvent("snapshot", {
        ok: true,
        activeRun
      });

      const unsubscribe = backupService.subscribeToRun(runId, (payload) => {
        sendEvent("progress", payload);
        if (payload.eventType === "status" && payload.status && payload.status !== "running") {
          sendEvent("complete", {
            ok: true,
            runId,
            status: payload.status,
            errorMessage: payload.errorMessage || ""
          });
          cleanup();
          res.end();
        }
      });

      const heartbeat = setInterval(() => {
        if (!res.locals.persistenceFenced && !res.writableEnded) res.write(": ping\n\n");
      }, 15000);

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      res.on("close", cleanup);
      req.on("error", cleanup);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/run", async (req, res, next) => {
    try {
      const actor = req.session && req.session.user ? req.session.user.id : "system";
      const result = await backupService.startManualBackup(req.body || {}, actor);
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.delete("/runs/:archiveId", async (req, res, next) => {
    try {
      if (req.query.confirm !== "true") return res.status(400).json({ ok: false, message: "Confirm deletion of this recovery archive." });
      const result = await backupService.deleteRunByArchiveOrId(req.params.archiveId);
      if (result.ok) req.app.locals.logger.info("Backup archive deleted", { event: "backup_archive_delete", actor: req.auth.user.id, archiveId: req.params.archiveId });
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/download/:archiveId", async (req, res, next) => {
    let file;
    try {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.query.confirmSensitive !== "true") return res.status(400).json({ ok: false, message: "Confirm archive access may disclose private content and account hashes." });
      const result = await backupService.resolveArchiveForDownload(req.params.archiveId);
      if (!result.ok) {
        return res.status(404).json(result);
      }
      file = result.file;

      req.app.locals.logger.info("Sensitive backup archive downloaded", { event: "backup_archive_download", actor: req.auth.user.id, archiveId: result.archiveId });
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Length", String(result.sizeBytes));
      res.setHeader("Content-Disposition", `attachment; filename=\"${result.archiveId}\"`);
      await pipeline(file.createReadStream(), res);
    } catch (error) {
      return next(error);
    } finally {
      await file?.close();
    }
  });

  router.post(
    "/restore",
    requireOwner(),
    (req, res, next) => {
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      if (!contentType.includes("multipart/form-data")) {
        return next();
      }
      return parseBackupUpload(req, res, next);
    },
    async (req, res, next) => {
      try {
        const result = await backupService.startRestore(req.body || {}, req.auth.user.id, req.file);
        return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
      } catch (error) {
        return next(error);
      }
    }
  );

  return router;
}

module.exports = {
  createBackupsRouter, createRestoreUpload
};
