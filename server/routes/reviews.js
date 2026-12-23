const express = require("express");
const path = require("node:path");
const { retainedAssetUrl } = require("../utils/asset-paths");
const { requireAuth } = require("../middleware/require-auth");
const { requirePermission } = require("../middleware/require-permission");
const { unavailable } = require("../middleware/content-scope");
const { createAdminWriteRateLimiter } = require("../middleware/rate-limit");
const { renderMarkdown } = require("../services/markdown-service");
const { labelVisiblePending } = require("./review-status");

function createReviewsRouter({ config, approvalService, kbAdminService, publication, contentAccessService, userService }) {
  const router = express.Router();
  router.use(requireAuth(), requirePermission("content.manage"));
  router.use(createAdminWriteRateLimiter(config));
  const canRead = (req) => (submission) => contentAccessService.submissionAccess(submission, req.auth);
  async function withSubmitterLabels(submissions, viewer) {
    if (!submissions.length) return submissions;
    // Call only with submissions already visible to the viewer.
    const labels = await userService.getAccountLabels(submissions.map(({ submittedBy }) => submittedBy), viewer);
    return submissions.map((submission) => ({ ...submission, submittedByLabel: labels.get(submission.submittedBy) }));
  }

  async function detail(visibleSubmission, viewer) {
    const [submission] = await withSubmitterLabels([visibleSubmission], viewer);
    const live = await kbAdminService.getSolutionPreview(submission.path);
    const url = "/api/admin/reviews/submissions/" + encodeURIComponent(submission.id);
    const changesFlags = submission.changesFlags ?? Boolean(submission.pendingFlags?.length);
    return {
      ok: true,
      publishedContent: live.solutionHtml ?? "",
      publishedFlags: live.flags?.map(({ name }) => name) ?? [],
      proposedFlags: changesFlags
        ? live.availableFlags?.filter(({ id }) => submission.pendingFlags.includes(id)).map(({ name }) => name) : null,
      submission: {
        ...submission,
        changesFlags,
        renderedHtml: renderMarkdown(submission.contentMarkdown, {
          allowExternalImages: config.content.allowExternalImages === true,
          allowStagedImages: true,
          mapLocalAsset: (source) => retainedAssetUrl(url + "/asset", source),
          mapStagedImage: (source) => url + "/staged/" + source.split("/").at(-1)
        })
      }
    };
  }
  router.param("id", async (req, res, next, id) => {
    try {
      const submission = await approvalService.getSubmissionById(id, { includeContent: true });
      if (!await canRead(req)(submission)) return unavailable(res);
      if (submission.status !== "pending" && submission.submittedBy !== req.auth.user.id &&
          !req.auth.user.canApprove) return unavailable(res);
      req.submission = submission;
      return next();
    } catch (error) {
      return next(error);
    }
  });

  router.get("/settings", async (req, res, next) => {
    try {
      const settingsResult = await approvalService.getSettings();
      return res.json({
        ok: true,
        isApprover: true,
        settings: settingsResult.settings
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/mine", async (req, res, next) => {
    try {
      const statuses = String(req.query.status || "").trim();
      const limit = req.query.limit;
      const result = await approvalService.listMine(req.session.user.id, { statuses, limit, canRead: canRead(req) });
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/mine/:id", async (req, res, next) => {
    try {
      const submission = req.submission;
      if (submission.submittedBy !== req.auth.user.id) return unavailable(res);
      return res.json(await detail(submission, req.auth.user));
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution-status", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      if (!await contentAccessService.articleAccess(kbPath, req.auth)) return unavailable(res);
      const statusResult = await approvalService.getSolutionStatus(kbPath, req.session.user.id, canRead(req));
      if (!statusResult.ok) {
        return res.status(400).json(statusResult);
      }

      const settingsResult = await approvalService.getSettings();
      return res.json({
        ok: true,
        status: await labelVisiblePending(req, statusResult.status),
        settings: settingsResult.settings,
        isApprover: true
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/submissions/:id/withdraw", async (req, res, next) => {
    try {
      const result = await publication.decideSubmission("withdraw", req.params.id, req.body, req.auth, req.get("Idempotency-Key"));

      const status = result.ok ? 200 : result.statusCode || 400;
      return res.status(status).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/pending", async (req, res, next) => {
    try {
      const result = await approvalService.listPending(req.query.limit, canRead(req));
      return res.json({ ...result, submissions: await withSubmitterLabels(result.submissions, req.auth.user) });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/submissions/:id/asset", async (req, res, next) => {
    try {
      const { path: articlePath, contentMarkdown } = req.submission;
      const asset = await contentAccessService.retainedAssetPath(req.query.source, articlePath, contentMarkdown, req.auth);
      const extension = asset && path.extname(asset.absolute).slice(1).toLowerCase();
      if (!asset || !config.uploads.allowedImageExtensions.includes(extension)) return res.status(404).end();
      res.type(extension).set("X-Content-Type-Options", "nosniff");
      return res.sendFile(asset.filePath, { cacheControl: false, lastModified: false, etag: false });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/submissions/:id/staged/:stageId", async (req, res, next) => {
    try {
      const image = await publication.stagedImage(req.params.stageId, req.auth, req.submission.id);
      if (!image || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.type)) return res.status(404).end();
      res.type(image.type).set("X-Content-Type-Options", "nosniff");
      return res.sendFile(image.filename, { cacheControl: false, lastModified: false, etag: false, dotfiles: "allow" });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/submissions/:id", async (req, res, next) => {
    try {
      const submission = req.submission;
      const decision = await publication.revisionForReview(submission);
      return res.json({
        ...await detail(submission, req.auth.user),
        ...decision,
        canDecide: submission.status === "pending" && submission.submittedBy !== req.auth.user.id
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/submissions/:id/reject", async (req, res, next) => {
    try {
      const result = await publication.decideSubmission("reject", req.params.id, req.body, req.auth, req.get("Idempotency-Key"));
      const status = result.ok ? 200 : result.statusCode || 400;
      return res.status(status).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/submissions/:id/approve", async (req, res, next) => {
    try {
      const result = await publication.decideSubmission("approve", req.params.id, req.body, req.auth, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

module.exports = {
  createReviewsRouter
};
