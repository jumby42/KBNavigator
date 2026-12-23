const path = require("path");
const express = require("express");
const { requireAuth } = require("../middleware/require-auth");
const { createReadRateLimiter, createSearchRateLimiter } = require("../middleware/rate-limit");
const { currentState } = require("../persistence/state-store");
const { isLiveContentPath } = require("../services/content-access-service");
const { buildKnowledgeExport, ExportLimitError } = require("../services/knowledge-export");

function createReadRouter({ kbService, config, flagService, contentAccessService, publication }) {
  const router = express.Router();
  const readRateLimiter = createReadRateLimiter(config);
  const searchRateLimiter = createSearchRateLimiter(config);
  const signedIn = requireAuth();

  router.post("/knowledge/export", signedIn, readRateLimiter, async (req, res) => {
    if (!req.get("X-KBN-Browser-Context") || !req.session.browserContext) {
      return res.status(401).json({ ok: false, message: "Sign in again to download Markdown." });
    }
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(30000)]);
    try {
      const origin = new URL(req.protocol + "://" + req.get("host")).origin;
      const archive = await buildKnowledgeExport({
        kbService, contentAccessService, config, auth: req.auth, origin, signal
      });
      signal.throwIfAborted();
      if (!archive) return res.status(404).json({ ok: false, message: "There are no published articles you can download." });
      return res.set("X-Content-Type-Options", "nosniff")
        .attachment("kb-navigator-markdown.zip").send(archive);
    } catch (error) {
      if (disconnect.signal.aborted) return res.end();
      if (error instanceof ExportLimitError) {
        return res.status(413).json({ ok: false, message: "The readable knowledge exceeds the download size limit. No ZIP was created." });
      }
      return res.status(503).json({ ok: false, message: "Could not prepare the complete ZIP. Try downloading again." });
    }
  });

  router.get("/staged-image/:id", signedIn, readRateLimiter, async (req, res, next) => {
    try {
      const image = await publication.stagedImage(req.params.id, req.auth);
      if (!image || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.type)) return res.status(404).end();
      res.set("X-Content-Type-Options", "nosniff");
      res.type(image.type);
      return res.sendFile(image.filename, { cacheControl: false, lastModified: false, etag: false, dotfiles: "allow" });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/public/stats", signedIn, readRateLimiter, async (req, res, next) => {
    try {
      const solutionCount = await kbService.countSolutions(req.auth);
      return res.json({ ok: true, solutionCount });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/asset/*", signedIn, async (req, res) => {
    try {
      const wildcard = req.params && typeof req.params[0] === "string" ? req.params[0] : "";
      const resolved = await contentAccessService.assetPath(wildcard, req.auth);
      if (!resolved) {
        return res.status(404).end();
      }
      const extension = path.extname(resolved.absolute).toLowerCase().replace(".", "");
      if (!config.uploads.allowedImageExtensions.includes(extension)) {
        return res.status(404).end();
      }

      res.type(extension);
      res.set("X-Content-Type-Options", "nosniff");
      return res.sendFile(resolved.filePath, { cacheControl: false, lastModified: false, etag: false, dotfiles: "allow" });
    } catch {
      return res.status(404).end();
    }
  });

  router.get("/ui/settings", signedIn, readRateLimiter, async (_req, res, next) => {
    try {
      const uiSettings = await flagService.getUiSettings();
      return res.json({ ok: true, uiSettings });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/topics", signedIn, readRateLimiter, async (req, res, next) => {
    try {
      const response = await kbService.listTopics(req.auth);
      return res.json(response);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/search", signedIn, searchRateLimiter, async (req, res, next) => {
    try {
      const query = String(req.query.q || "");
      const page = req.query.page;
      const pageSize = req.query.pageSize;
      const response = await kbService.search(
        query,
        { page, pageSize },
        req.auth || null
      );
      return res.json(response);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/node", signedIn, readRateLimiter, async (req, res, next) => {
    try {
      let kbPath = String(req.query.path || "");
      if (req.query.article !== undefined) {
        const id = req.query.article;
        kbPath = typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
          ? currentState().articlePath(id) : "";
      } else if (isLiveContentPath(kbPath)) {
        kbPath = currentState().previousArticlePath(kbPath.replaceAll("\\", "/")) || kbPath;
      }
      const response = await kbService.readNode(kbPath, req.auth || null);
      return res.json(response);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

module.exports = {
  createReadRouter
};
