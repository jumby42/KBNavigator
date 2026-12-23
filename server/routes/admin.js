const express = require("express");
const path = require("node:path");
const multer = require("multer");
const fs = require("node:fs/promises");
const { requireAuth } = require("../middleware/require-auth");
const { requireApprover } = require("../middleware/require-approver");
const { requirePermission, requireAutomaticFlagAccess, requireOwner } = require("../middleware/require-permission");
const { createContentScopeGuard, unavailable } = require("../middleware/content-scope");
const { canAccessFlag, hasPermission } = require("../services/permissions");
const { createAdminWriteRateLimiter } = require("../middleware/rate-limit");
const { createMultipartUploadParser } = require("../middleware/multipart-upload");
const { renderMarkdown } = require("../services/markdown-service");
const { listSolutionAssetSources } = require("../services/sanitize-service");
const { retainedAssetUrl } = require("../utils/asset-paths");
const { currentState } = require("../persistence/state-store");
const { csvCell } = require("../services/audit-service");
const { decodeImage, MAX_IMAGE_BYTES } = require("../services/image-decoder");
const { labelVisiblePending } = require("./review-status");

function hasStagedMarkdownBody(req, prefix = "") {
  const path = req.path.toLowerCase().replace(/\/+$/, "");
  return (req.method === "PUT" && path === prefix + "/solution") ||
    (req.method === "POST" && [prefix + "/solution/preview", prefix + "/solution/draft"].includes(path));
}

async function labelDraft(req, draft) {
  const labels = await req.app.locals.userService.getAccountLabels([draft.owner], req.auth.user);
  draft.ownerLabel = labels.get(draft.owner);
}

function createAdminRouter({ config, kbAdminService, solutionTrash, lockService, draftService, versionService, kbService, approvalService, treeOperations, publication, refresh, contentAccessService }) {
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: Math.min(MAX_IMAGE_BYTES, config.uploads.maxImageBytes, config.approvals.maxInlineImageBytes) + 1,
      fields: 0,
      files: 1,
      parts: 2,
      fieldNestingDepth: 0
    }
  });
  const parseImageUpload = createMultipartUploadParser(upload.single("image"), {
    fileSizeMessage: "Image exceeds maximum upload size.",
    async readTarget(req) {
      req.contentScope = await contentAccessService.articleAccess(req.contentScope?.relative, req.auth);
      const state = currentState();
      return req.contentScope && state.entry(state.key(req.contentScope.absolute))?.id;
    }
  });

  router.use(requireAuth());
  const adminWriteRateLimiter = createAdminWriteRateLimiter(config);
  router.use(adminWriteRateLimiter);

  const { syncSearchIndex, markTreeCacheDirty, markReadCacheDirty } = refresh;

  router.get("/drafts", requirePermission("drafts.recover"), async (req, res, next) => {
    try {
      const recipients = new Map();
      const { userService } = req.app.locals;
      const users = (await userService.listUsers())
        .filter((user) => !user.disabled && hasPermission(user, "content.manage"));
      const drafts = await draftService.listDrafts(async (draft) => {
        if (!await contentAccessService.draftRecoveryAccess(draft, req.auth)) return false;
        const eligible = [];
        for (const user of users) {
          if (user.id !== draft.owner && await contentAccessService.draftRecoveryAccess(draft, req.auth, user)) {
            eligible.push({ id: user.id, username: user.username });
          }
        }
        recipients.set(draft.path, { editors: eligible, planVersion: treeOperations.recoveryVersion(draft, req.auth.user.id) });
        return true;
      });
      const labels = await userService.getAccountLabels(drafts.flatMap(({ owner, originalOwner }) => [owner, originalOwner]), req.auth.user);
      req.app.locals.logger.info("Private drafts accessed for recovery", { event: "draft_recovery_read", actor: req.auth.user.id });
      return res.json({ ok: true, drafts: drafts.map((draft) => ({
        ...draft, ownerLabel: labels.get(draft.owner), originalOwnerLabel: labels.get(draft.originalOwner), ...recipients.get(draft.path)
      })) });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/drafts/reassign", requirePermission("drafts.recover"), async (req, res, next) => {
    try {
      const result = await treeOperations.reassignDraft(req.body || {}, req.auth.user.id, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.use(requirePermission("content.manage"), createContentScopeGuard(contentAccessService));
  const isApprover = (req) => Boolean(req.auth?.user?.canApprove);

  router.get("/tree", async (req, res, next) => {
    try {
      const knowledgebaseRoot = await kbAdminService.getScopedTree(req.auth);
      const trashRoot = { label: "Trash", path: "_trash", children: [] };
      return res.json({ ok: true, knowledgebaseRoot, trashRoot });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/tree/status", requireAutomaticFlagAccess(), async (_req, res, next) => {
    try {
      if (!kbAdminService || typeof kbAdminService.getTreeCacheStatus !== "function") {
        return res.status(503).json({ ok: false, message: "Tree cache status is unavailable." });
      }

      return res.json(kbAdminService.getTreeCacheStatus());
    } catch (error) {
      return next(error);
    }
  });

  router.get("/integrity/export.csv", requireOwner(), async (req, res, next) => {
    try {
      const result = await kbAdminService.scanIntegrity({ reason: "support-export" });
      if (!result.ok || !result.summary) {
        return res.status(503).json({ ok: false, message: "Integrity summary is unavailable." });
      }
      const metrics = ["scannedNodes", "questionNodes", "solutionNodes", "brokenImageRefs",
        "solutionsWithBrokenImages", "unreachableNodes", "defaultQuestionTextNodes", "questionNodesWithoutAnswers",
        "defaultSolutionContentNodes", "mixedContentNodes", "emptyQuestionNodes", "emptySolutionNodes", "caseCollisionNodes"];
      const rows = metrics.map((key) => [key, Number.isSafeInteger(result.summary[key]) ? result.summary[key] : 0]);
      rows.push(["integrityHistorySavePending", Number(result.historySavePending === true)]);
      rows.push(["logCleanupPending", Number(req.app.locals.logger?.logCleanupPending === true)]);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", 'attachment; filename="integrity-summary.csv"');
      return res.type("text/csv").send("metric,count\r\n" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n");
    } catch (error) {
      return next(error);
    }
  });

  router.get("/integrity/scan", requireOwner(), async (req, res, next) => {
    try {
      if (!kbAdminService || typeof kbAdminService.scanIntegrity !== "function") {
        return res.status(503).json({ ok: false, message: "Integrity scan is unavailable." });
      }

      const force = String(req.query.force || "").toLowerCase() === "true";
      const result = await kbAdminService.scanIntegrity({ force, reason: force ? "api-force" : "api-read" });
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/integrity/stream", requireOwner(), async (req, res, next) => {
    try {
      if (req.app.locals.isStopping?.()) {
        return res.status(503).json({ ok: false, code: "SERVICE_STOPPING", message: "The service is stopping." });
      }
      if (!kbAdminService
        || typeof kbAdminService.subscribeIntegrityUpdates !== "function"
        || typeof kbAdminService.scanIntegrity !== "function") {
        return res.status(503).json({ ok: false, message: "Integrity stream is unavailable." });
      }

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      if (typeof res.flushHeaders === "function") {
        res.flushHeaders();
      }

      const sendEvent = (eventName, payload) => {
        if (res.locals.persistenceFenced || res.writableEnded || res.destroyed) return;
        const body = JSON.stringify(payload || {});
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${body}\n\n`);
      };

      const snapshot = await kbAdminService.scanIntegrity({ force: false, reason: "stream-open" });
      sendEvent("snapshot", {
        ok: Boolean(snapshot && snapshot.ok),
        result: snapshot
      });
      if (res.locals.persistenceFenced || res.writableEnded || res.destroyed) return;

      const unsubscribe = kbAdminService.subscribeIntegrityUpdates((payload) => {
        sendEvent("update", payload);
      });

      const heartbeat = setInterval(() => {
        if (!res.locals.persistenceFenced && !res.writableEnded && !res.destroyed) res.write(": ping\n\n");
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
  router.delete("/integrity/history", requireOwner(), async (_req, res, next) => {
    try {
      if (!kbAdminService || typeof kbAdminService.clearIntegrityHistory !== "function") {
        return res.status(503).json({ ok: false, message: "Integrity history clear is unavailable." });
      }

      const result = await kbAdminService.clearIntegrityHistory();
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/search/index/status", requireOwner(), async (_req, res, next) => {
    try {
      if (!kbService || typeof kbService.getSearchIndexStatus !== "function") {
        return res.status(503).json({ ok: false, message: "Search index status is unavailable." });
      }

      return res.json(kbService.getSearchIndexStatus());
    } catch (error) {
      return next(error);
    }
  });

  router.post("/search/index/rebuild", requireOwner(), async (req, res, next) => {
    try {
      if (!kbService || typeof kbService.rebuildSearchIndex !== "function") {
        return res.status(503).json({ ok: false, message: "Search index rebuild is unavailable." });
      }

      const result = await kbService.rebuildSearchIndex("admin-api:manual");
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });
  router.post("/topic", async (req, res, next) => {
    try {
      const { name, question } = req.body || {};
      const result = await kbAdminService.createTopic(name, question);
      if (result.ok) {
        markReadCacheDirty("topic-create");
      }
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/answer", async (req, res, next) => {
    try {
      const { parentPath, answerName, kind } = req.body || {};
      const result = await kbAdminService.createAnswer(parentPath, answerName, kind);
      if (result.ok) {
        markReadCacheDirty("answer-create");
      }
      if (result.ok && kind === "solution") {
        await syncSearchIndex(() => kbService.upsertSearchIndexPath(result.path));
      }
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/question", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const result = await kbAdminService.getQuestion(kbPath);
      return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.put("/question", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const { question } = req.body || {};
      const result = await treeOperations.saveQuestion(kbPath, question, req.session.user.id);
      if (result.ok) {
        markReadCacheDirty("question-save");
      }
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution/view", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const result = await kbAdminService.getSolutionPreview(kbPath);
      if (result.ok) {
        result.revisionId = await publication.revision(kbPath);
        result.availableFlags = result.availableFlags.filter(({ id }) => canAccessFlag(req.auth.user, id));
      }
      return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/solution/preview", async (req, res, next) => {
    if (typeof req.body?.content !== "string") {
      return res.status(400).json({ ok: false, message: "Markdown text is required." });
    }
    try {
      const staged = await publication.normalizeStaged(req.contentScope.relative, req.body.content, req.auth);
      if (!staged.ok) return res.status(400).json(staged);
      const draft = await draftService.getDraft(req.contentScope.relative);
      const retained = await contentAccessService.draftAccess(draft, req.auth)
        ? listSolutionAssetSources(renderMarkdown(draft.content)) : new Set();
      const draftAssetEndpoint = "/api/admin/solution/draft/asset?path=" + encodeURIComponent(req.contentScope.relative);
      const html = renderMarkdown(staged.content, {
        allowExternalImages: config.content.allowExternalImages === true,
        allowStagedImages: true,
        mapLocalAsset: (url) => retained.has(url.slice("/api/asset/".length).split(/[?#]/, 1)[0])
          ? retainedAssetUrl(draftAssetEndpoint, url) : url
      });
      return res.json({ ok: true, html });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution/image-library", async (req, res, next) => {
    try {
      const tree = await kbAdminService.getScopedTree(req.auth);
      const groups = [];
      for (const topic of tree.children) {
        const images = [];
        const pending = [topic];
        while (pending.length) {
          const item = pending.pop();
          pending.push(...(item.children || []));
          if (item.type !== "terminal") continue;
          const article = await contentAccessService.articleAccess(item.path, req.auth);
          if (!article) continue;
          const current = await contentAccessService.currentAssets(article);
          const stored = await kbAdminService.listSolutionImages(article.relative);
          for (const image of stored.images || []) {
            if (!current.has(image.relativePath)) continue;
            images.push({ ...image, article: item.label });
          }
        }
        if (images.length) groups.push({ topic: topic.label, images });
      }
      return res.json({ ok: true, groups });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/solution/image-stage", (req, res, next) => {
    return req.is("multipart/form-data") ? parseImageUpload(req, res, next) : next();
  }, stageImage);

  async function stageImage(req, res, next) {
    try {
      const limit = Math.min(MAX_IMAGE_BYTES, config.uploads.maxImageBytes, config.approvals.maxInlineImageBytes);
      let bytes = req.file?.buffer;
      let sourceFlags = [];
      if (typeof req.body?.source === "string" && !req.file) {
        const source = await contentAccessService.assetPath(req.body.source, req.auth);
        if (!source) return unavailable(res);
        sourceFlags = source.flagIds;
        const destinationFlags = new Set(req.contentScope.flags.map(({ id }) => id));
        if (!sourceFlags.every((id) => destinationFlags.has(id))) {
          return res.status(400).json({ ok: false, message: "The destination must retain this image's access restrictions." });
        }
        const file = await fs.open(source.filePath, "r");
        try {
          const buffer = Buffer.allocUnsafe(limit + 1);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          bytes = buffer.subarray(0, bytesRead);
        } finally {
          await file.close();
        }
      }
      const decoded = await decodeImage(bytes, limit);
      if (!decoded.ok) return res.status(400).json(decoded);
      if (!config.uploads.allowedImageExtensions.includes(decoded.extension)) {
        return res.status(400).json({ ok: false, message: "This image format is disabled." });
      }
      const prepared = await publication.prepareImage(req.contentScope.relative, decoded, sourceFlags, req.auth.user.id);
      if (!prepared) return unavailable(res);
      const { id, reference } = prepared;
      return res.json({ ok: true, reference, filename: "image-" + id + "." + decoded.extension });
    } catch (error) {
      if (error.code === "ENOENT") return unavailable(res);
      if (error.code === "ATTACHMENT_CAPACITY") return res.status(429).json({ ok: false, message: error.message });
      return next(error);
    }
  }

  router.post("/solution/image-stage/keep", (req, res, next) => {
    try {
      const { ids } = req.body || {};
      if (!Array.isArray(ids) || ids.length > 256 || ids.some((id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))) {
        return res.status(400).json({ ok: false, message: "Invalid staged image list." });
      }
      const state = currentState();
      const article = state.entry(state.key(path.join(req.contentScope.absolute, "solution.md")));
      if (!article) return unavailable(res);
      state.keepEditorStages(article.id, req.auth.user.id, ids);
      return res.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution/images", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const result = await kbAdminService.listSolutionImages(kbPath);
      if (result.ok) {
        const current = await contentAccessService.currentAssets(req.contentScope);
        result.images = result.images.filter(({ relativePath }) => current.has(relativePath));
      }
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/solution/images/delete", async (req, res, next) => {
    try {
      const kbPath = String((req.body && req.body.path) || "");
      const filename = String((req.body && req.body.filename) || "");

      const canApprove = isApprover(req);
      if (!canApprove) {
        return res.status(403).json({
          ok: false,
          message: "Image deletes for non-approvers must be staged and submitted for approval."
        });
      }

      const article = await contentAccessService.articleAccess(kbPath, req.auth);
      if (!article || !(await contentAccessService.currentAssets(article)).has(article.relative + "/" + filename)) {
        return unavailable(res);
      }
      return res.status(409).json({
        ok: false, message: "Remove the image from the article in the editor. Existing files are retained for history."
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const username = req.session.user.id;

      const result = await kbAdminService.getSolutionForEdit(kbPath);
      if (!result.ok) {
        return res.status(404).json(result);
      }

      const draft = result.draft ? await draftService.getDraft(kbPath) : null;
      if (draft && !await contentAccessService.draftAccess(draft, req.auth)) {
        result.draft = null;
        result.draftExists = false;
        result.draftContent = null;
        result.content = result.publishedContent;
      }
      if (result.draft) await labelDraft(req, result.draft);
      let review = {
        canApprove: isApprover(req),
        settings: { flagEditsRequireApproval: false },
        status: null
      };

      if (approvalService) {
        const [statusResult, settings] = await Promise.all([
          approvalService.getSolutionStatus(result.path, username,
            (submission) => contentAccessService.submissionAccess(submission, req.auth)),
          publication.getApprovalSettings()
        ]);

        review = {
          canApprove: isApprover(req),
          settings,
          status: statusResult?.ok ? await labelVisiblePending(req, statusResult.status) : null
        };
      }

      return res.json({
        ok: true,
        path: result.path,
        content: result.content,
        publishedContent: result.publishedContent,
        revisionId: await publication.revision(result.path),
        draftRevision: publication.draftVersion(result.path, result.draft ? draft : null),
        draftContent: result.draftContent,
        draftExists: result.draftExists,
        draft: result.draft,
        review
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution/recovery-key", async (req, res, next) => {
    try {
      const recovery = await publication.editorRecoveryKey(req.contentScope, req.query, req.auth);
      return recovery ? res.json({ ok: true, ...recovery }) : unavailable(res);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution/draft", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const draft=await draftService.getDraft(kbPath);
      if (!await contentAccessService.draftAccess(draft, req.auth)) {
        return res.json({
          ok: true, path: req.contentScope.relative, draftExists: false, draft: null,
          draftRevision: publication.draftVersion(kbPath, null)
        });
      }
      const result = await kbAdminService.getSolutionDraft(kbPath);
      if (result.ok) result.draftRevision = publication.draftVersion(result.path, draft);
      if (result.draft) await labelDraft(req, result.draft);
      return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/solution/draft/asset", async (req, res, next) => {
    try {
      const draft = await draftService.getDraft(req.contentScope.relative);
      if (!await contentAccessService.draftAccess(draft, req.auth)) return unavailable(res);
      const asset = await contentAccessService.retainedAssetPath(req.query.source, draft.path, draft.content, req.auth);
      const extension = asset && path.extname(asset.absolute).slice(1).toLowerCase();
      if (!asset || !config.uploads.allowedImageExtensions.includes(extension)) return unavailable(res);
      res.type(extension).set("X-Content-Type-Options", "nosniff");
      return res.sendFile(asset.filePath, { cacheControl: false, lastModified: false, etag: false });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/solution/draft", async (req, res, next) => {
    try {
      const result = await publication.editDraft(req.contentScope.relative, req.body, req.auth, req.get("Idempotency-Key"));
      if (result.ok) markReadCacheDirty("solution-draft-save");
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.delete("/solution/draft", async (req, res, next) => {
    try {
      const result = await publication.editDraft(req.contentScope.relative, req.body, req.auth, req.get("Idempotency-Key"), { discard: true });
      if (result.ok) markReadCacheDirty("solution-draft-discard");
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.put("/solution", async (req, res, next) => {
    try {
      const result = await publication.saveSolution(req.contentScope.relative, req.body, req.auth, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.put("/solution/flags", async (req, res, next) => {
    try {
      const result = await publication.updateFlags(req.contentScope.relative, req.body, req.auth, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/history", async (req, res, next) => {
    try {
      const kbPath = String(req.query.path || "");
      const result = await kbAdminService.getVersionHistory(kbPath,
        (version) => contentAccessService.allowsRetainedFlags(version.flagIds, req.auth.user));
      if (result.ok) {
        result.revisionId = result.nodeType === "solution" ? await publication.revision(result.path)
          : (await kbAdminService.getQuestion(result.path)).revisionId;
        result.canRollback = result.nodeType === "solution" || isApprover(req);
        const labels = await req.app.locals.userService.getAccountLabels(result.versions.map(({ createdBy }) => createdBy), req.auth.user);
        for (const version of result.versions) {
          version.createdByLabel = version.createdBy === "system" ? "System" : labels.get(version.createdBy);
        }
      }
      return res.status(result.ok ? 200 : 404).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/history/rollback", async (req, res, next) => {
    try {
      const result = await publication.rollback(String(req.body?.path || ""), req.body, req.auth, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/history/delete", requireApprover(), async (req, res, next) => {
    try {
      const { path: kbPath, versionId } = req.body || {};
      const snapshot = await kbAdminService.getVersionSnapshot(kbPath, versionId);
      if (!await contentAccessService.allowsRetainedFlags(snapshot?.flagIds, req.auth.user)) return unavailable(res);
      const result = await kbAdminService.deleteVersion(kbPath, versionId, req.session.user.id);
      if (result.ok) {
        markReadCacheDirty("version-delete");
        if ((await currentState().finishAttachmentDeletion()).failures) result.attachmentCleanupPending = true;
      }
      const status = result.ok ? 200 : 400;
      return res.status(status).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/convert/solution-to-node", async (req, res, next) => {
    try {
      const { path: kbPath, question, planVersion } = req.body || {};
      const result = await treeOperations.convertSolutionToNode(kbPath, question, req.session.user.id, planVersion);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/convert/node-to-solution", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { path: kbPath, confirmDestructive, planVersion } = req.body || {};
      const result = await treeOperations.convertNodeToSolution(kbPath, confirmDestructive === true, req.session.user.id, planVersion);
      return res.status(result.ok ? 200 : result.statusCode || (result.requiresConfirm ? 409 : 400)).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/batch-delete", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const result = await treeOperations.deleteBatch(items, req.auth.user.id);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/batch-convert", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const mode = String(req.body?.mode || "").trim();
      const paths = Array.isArray(req.body?.paths) ? req.body.paths : [];
      const questionText = String(req.body?.questionText || "New question");
      const result = await treeOperations.convertBatch({ mode, paths, questionText, planVersions: req.body?.planVersions }, req.session.user.id);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });
  // These routes service existing locks during the editor transition. The current editor creates none.
  router.post("/lock/heartbeat", async (req, res, next) => {
    try {
      const { path: kbPath, type } = req.body || {};
      if (type !== "solution") {
        return res.status(400).json({ ok: false, message: "Only solution locks are supported." });
      }

      const result = await lockService.heartbeat(kbPath, req.session.user.id);
      return res.status(result.ok ? 200 : 423).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/lock/release", async (req, res, next) => {
    try {
      const { path: kbPath, type } = req.body || {};
      if (type !== "solution") {
        return res.status(400).json({ ok: false, message: "Only solution locks are supported." });
      }

      const result = await lockService.release(kbPath, req.session.user.id);
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/lock/force-release", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { path: kbPath, type, confirm } = req.body || {};
      if (confirm !== true) {
        return res.status(400).json({ ok: false, message: "Force unlock requires confirm=true." });
      }
      if (type !== "solution") {
        return res.status(400).json({ ok: false, message: "Only solution locks are supported." });
      }

      const result = await lockService.forceRelease(kbPath, req.session.user.id);
      const status = result.ok ? 200 : 423;
      return res.status(status).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/rename", async (req, res, next) => {
    try {
      const { path: kbPath, newName } = req.body || {};
      const result = await treeOperations.rename(kbPath, newName, req.auth.user.id, req.get("Idempotency-Key"));
      if (result.statusCode === 404) return unavailable(res);
      if (!hasPermission(req.auth.user, "drafts.recover")) delete result.movedDrafts;
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/move-question", async (req, res, next) => {
    try {
      const { sourcePath, destinationParentPath } = req.body || {};
      const result = await treeOperations.move(sourcePath, destinationParentPath, req.auth.user.id, req.get("Idempotency-Key"));
      if (result.statusCode === 404) return unavailable(res);
      if (!hasPermission(req.auth.user, "drafts.recover")) delete result.movedDrafts;
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });
  router.post("/delete", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { path: kbPath, confirmRecursive, planVersion } = req.body || {};
      const result = await treeOperations.deletePath(kbPath, confirmRecursive === true, req.auth.user.id, req.get("Idempotency-Key"), planVersion);
      return res.status(result.ok ? 200 : result.statusCode || (result.requiresConfirm ? 409 : 400)).json(result);
    } catch (error) {
      return next(error);
    }
  });


  router.post("/delete-plan", async (req, res, next) => {
    try {
      const result = await treeOperations.deletePlan(req.body?.path, req.auth.user.id);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/list", async (req, res, next) => {
    try {
      const entries = [];
      const visible = await solutionTrash.entries(req.auth);
      const labels = await req.app.locals.userService.getAccountLabels(visible.map(({ deletedBy }) => deletedBy), req.auth.user);
      for (const entry of visible) {
        const { id, name, kind, originalPath, deletedBy, deletedAt } = entry;
        entries.push({ id, name, kind, originalPath, deletedBy, deletedAt, deletedByLabel: labels.get(deletedBy), canManage: await solutionTrash.canManage(entry, req.auth) });
      }
      return res.json({ ok: true, entries });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/trash/preview", async (req, res, next) => {
    try {
      const entry = await solutionTrash.find(req.query.id, req.auth);
      if (!entry) return unavailable(res);
      return res.json({ ok: true, html: await solutionTrash.preview(entry) });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/trash/asset", async (req, res, next) => {
    try {
      const entry = await solutionTrash.find(req.query.id, req.auth);
      const file = entry && await solutionTrash.asset(entry, req.query.name);
      if (!file) return unavailable(res);
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Content-Security-Policy", "default-src 'none'; sandbox");
      res.type(path.extname(req.query.name));
      res.set("X-Content-Type-Options", "nosniff");
      return res.sendFile(file, { cacheControl: false, dotfiles: "allow" });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/restore-plan", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const result = await treeOperations.restorePlan(req.body?.entries, req.auth.user.id);
      if (result.statusCode === 404) return unavailable(res);
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/restore-bulk", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { entries, planVersion } = req.body || {};
      const result = await treeOperations.restoreBulk(entries, planVersion, req.auth.user.id);
      if (result.statusCode === 404) return unavailable(res);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/restore", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { id, destination } = req.body || {};
      const result = await treeOperations.restore(id, destination, req.auth.user.id, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/purge-plan", async (req, res, next) => {
    try {
      const { snapshots, ...result } = await treeOperations.purgePlan(req.body?.ids, req.auth.user.id);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/purge-bulk", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { ids, confirm, planVersion } = req.body || {};
      const result = await treeOperations.purgeBulk(ids, confirm, req.auth.user.id, planVersion);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/trash/purge", requirePermission("content.manage"), async (req, res, next) => {
    try {
      const { id, confirm } = req.body || {};
      const result = await treeOperations.purge(id, confirm, req.auth.user.id);
      return res.status(result.ok ? 200 : result.statusCode || 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/upload-image", requireApprover(), parseImageUpload, stageImage);

  return router;
}

module.exports = {
  createAdminRouter, hasStagedMarkdownBody
};
