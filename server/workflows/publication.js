const { createHmac, randomBytes } = require("node:crypto");
const { stateRecords: fs } = require("../persistence/state-records");
const { currentState } = require("../persistence/state-store");
const path = require("node:path");
const { missingAsNull } = require("../utils/fs-utils");
const {
  materializeInlineImagesForApproval, normalizePendingImageDeletes, validateStagedMarkdown, signImageReference
} = require("./publication-images");

const { afterCommit } = require("../persistence/sqlite-operations");
const { normalizeKbRelativePath } = require("../utils/path-utils");
const { hasPermission } = require("../services/permissions");

const stagedImageKeyPath = (config) => path.join(config.paths.dataDirAbsolute, "staged-image-key");

function createPublication({ config, approvalService, kbAdminService, kbService, draftService, adminRefresh, journal, contentAccessService, auditService }) {

  async function refreshPublishedSolution(refresh, kbPath, reason) {
    await refresh.syncSearchIndex(() => kbService.upsertSearchIndexPath(kbPath));
    refresh.markReadCacheDirty(reason);
  }

  async function getApprovalSettings() {
    const { settings } = await approvalService.getSettings();
    return settings;
  }

  async function publishedRevision(kbPath) {
    const current = await kbAdminService.solutionRevision(kbPath);
    const scope = current && await contentAccessService.folderScope(kbPath);
    return scope ? journal.sign("published-revision", kbPath, current,
      scope.flags.map(({ id }) => id).sort()) : null;
  }

  function editingRevision(base, pending) {
    return base && journal.sign("solution-revision", base, pending?.revision);
  }

  async function revision(kbPath) {
    return editingRevision(await publishedRevision(kbPath), await approvalService.getPendingForPath(kbPath));
  }

  function draftVersion(kbPath, draft) {
    return journal.sign("draft-revision", draft?.path || normalizeKbRelativePath(kbPath), draft?.owner, draft?.revisionId || draft);
  }

  async function imageProof(kbPath, proposedFlags, { create = false } = {}) {
    const article = normalizeKbRelativePath(kbPath);
    const parent = article.split("/").slice(0, -1).join("/");
    const scope = await contentAccessService.folderScope(
      Array.isArray(proposedFlags) ? parent : article, { allowRoot: true }
    );
    if (!scope) return null;
    const flagIds = new Set(scope.flags.map(({ id }) => id));
    for (const id of Array.isArray(proposedFlags) ? proposedFlags : []) flagIds.add(id);
    // The data directory is included in backups. Reread the key so restored
    // stages work immediately, including when their articles have been moved.
    const keyFile = stagedImageKeyPath(config);
    const keyStat = await missingAsNull(fs.lstat(keyFile));
    if (keyStat && (!keyStat.isFile() || keyStat.size !== 32)) return null;
    let key = keyStat ? await fs.readFile(keyFile) : null;
    if (key === null && create) {
      key = randomBytes(32);
      await fs.writeFile(keyFile, key);
    }
    if (key?.length !== 32) return null;
    const sign = (flags, hash) => createHmac("sha256", key)
      .update("staged-image-v1." + flags + "." + hash).digest("hex");
    return { sign, flagIds };
  }

  async function prepareImage(kbPath, decoded, sourceFlags, actor) {
    const proof = await imageProof(kbPath, undefined, { create: true });
    if (!proof || !sourceFlags.every((id) => proof.flagIds.has(id))) return null;
    const state = currentState();
    const node = state.entry("knowledge/" + kbPath + "/solution.md");
    if (!node || node.directory) return null;
    const id = await state.stageImage(decoded.buffer, actor, node.id, decoded.type, sourceFlags);
    return { id, reference: signImageReference(id, sourceFlags, proof.sign) };
  }

  async function accessibleStage(id, auth, kbPath, reviewId) {
    if (!hasPermission(auth?.user, "content.manage")) return null;
    const store = currentState();
    const image = store.stagedImage(id);
    if (!image || !await contentAccessService.allowsRetainedFlags(JSON.parse(image.flag_ids), auth.user)) return null;
    const article = store.stagedImageArticle(image);
    if (!article) return null;
    if ((kbPath && kbPath !== article) || !await contentAccessService.articleAccess(article, auth)) return null;

    const owners = store.statement("SELECT owner FROM staged_image_references WHERE image = ?").all(id);
    if (!owners.length && image.actor === auth.user.id) return image;
    for (const { owner } of owners) {
      if (owner.startsWith("entry:")) {
        const record = store.statement("SELECT contents FROM entries WHERE id = ? AND path >= 'drafts/' AND path < 'drafts0'").get(owner.slice(6));
        const draft = record && JSON.parse(Buffer.from(record.contents));
        if (draft?.path === article && await contentAccessService.draftAccess(draft, auth)) return image;
      } else if (owner.startsWith("submission:")) {
        const submission = await approvalService.getSubmissionScope(owner.slice(11));
        if (submission?.path === article &&
            (auth.user.id === submission.submittedBy || reviewId === submission.id || (!kbPath && auth.user.canApprove)) &&
            await contentAccessService.submissionAccess(submission, auth)) return image;
      }
    }
    return null;
  }

  async function stagedImage(id, auth, reviewId) {
    const image = reviewId ? await stageForReview(id, auth, reviewId) : await accessibleStage(id, auth);
    const filename = image && await currentState().resolveBlob(image.hash, image.size);
    return filename ? { filename, type: image.media_type } : null;
  }

  async function stageForReview(id, auth, reviewId) {
    const owned = currentState().statement("SELECT 1 FROM staged_image_references WHERE owner = ? AND image = ?")
      .get("submission:" + reviewId, id);
    return owned ? accessibleStage(id, auth, undefined, reviewId) : null;
  }

  async function normalizeStaged(kbPath, content, auth, proposedFlags) {
    const proof = typeof content === "string" && content.includes("#kbn-image.")
      ? await imageProof(kbPath, proposedFlags) : null;
    return validateStagedMarkdown(content, config, proof, (id) => accessibleStage(id, auth, kbPath));
  }

  const failure = (statusCode, message) => ({ ok: false, statusCode, message });
  const unavailable = () => failure(404, "This item is unavailable.");
  const stale = (input) => ({
    ...failure(409, "This article changed since you opened it. Copy any unsaved edits, then reopen the current version."),
    ...(typeof input?.content === "string" ? { submittedContent: input.content } : {})
  });

  function execute(action, auth, id, parameters, task, canReplay, authorization = false) {
    return journal.run({ id, actor: auth.user.id, action, parameters, authorization, authorizeReplay: canReplay },
      task, (result) => result);
  }

  async function articleContext(kbPath, auth, input) {
    if (!hasPermission(auth.user, "content.manage")) return { error: unavailable() };
    const scope = await contentAccessService.articleAccess(kbPath, auth);
    if (!scope) return { error: unavailable() };
    const flagNames = input?.flagNames;
    if (flagNames !== undefined && !await contentAccessService.allowsRetainedFlags(flagNames, auth.user)) {
      return { error: unavailable() };
    }
    const base = await publishedRevision(kbPath);
    const pending = await approvalService.getPendingForPath(kbPath);
    if (!base || input?.expectedRevision !== editingRevision(base, pending)) return { error: stale(input) };
    return { scope, base, pending, flagNames };
  }

  function bypassReason(input, auth) {
    if (input?.bypass === undefined) return {};
    if (!auth.user.isOwner) return { error: failure(403, "Only the Owner can publish without review.") };
    const reason = typeof input.bypass?.reason === "string" ? input.bypass.reason.trim() : "";
    return reason && reason.length <= 500 ? { reason }
      : { error: failure(400, "Enter a reason of 1 to 500 characters to publish without review.") };
  }

  async function saveSolution(kbPath, input, auth, id) {
    return execute("save-solution", auth, id, [kbPath, input], async () => {
      const { error, scope, base, pending, flagNames } = await articleContext(kbPath, auth, input);
      if (error) return error;
      const bypass = bypassReason(input, auth);
      if (bypass.error) return bypass.error;
      const draft = await draftService.getDraft(kbPath);
      const ownDraft = await contentAccessService.draftAccess(draft, auth) ? draft : null;
      if (input.expectedDraftRevision !== draftVersion(kbPath, ownDraft)) return stale(input);
      if (typeof input.content !== "string") return failure(400, "Article content is required.");
      const retainedFlags = await editingSourceFlags(kbPath, input, auth, ownDraft);
      if (!retainedFlags) return unavailable();
      return proposeOrPublish({ kbPath, scope, base, pending, flagNames, content: input.content,
        imageDeletes: input.pendingImageDeletes, retainedFlags, bypass: bypass.reason, auth });
    }, () => contentAccessService.articleAccess(kbPath, auth), true);
  }

  function editDraft(kbPath, input, auth, id, { discard = false } = {}) {
    return execute(discard ? "discard-draft" : "save-draft", auth, id, [kbPath, input], async () => {
      const scope = await contentAccessService.articleAccess(kbPath, auth);
      if (!scope) return unavailable();
      const draft = await draftService.getDraft(kbPath);
      if (draft && !await contentAccessService.draftAccess(draft, auth)) return unavailable();
      if (input?.expectedDraftRevision !== draftVersion(kbPath, draft)) {
        return failure(409, "This draft changed in another editor. Copy any unsaved edits before reopening.");
      }
      if (discard) {
        const result = await kbAdminService.discardSolutionDraft(kbPath);
        return result.ok ? { ...result, draftRevision: draftVersion(kbPath, null) } : result;
      }
      if (input?.expectedRevision !== await revision(kbPath)) return stale(input);
      if (typeof input.content !== "string") return failure(400, "Draft content is required.");
      const retainedFlags = await editingSourceFlags(kbPath, input, auth, draft);
      if (!retainedFlags) return unavailable();
      const staged = await normalizeStaged(kbPath, input.content, auth);
      if (!staged.ok) return staged;
      const result = await kbAdminService.saveSolutionDraft(kbPath, auth.user.id, staged.content,
        [...new Set([...scope.flags.map(({ id }) => id), ...retainedFlags])]);
      return result.ok ? { ok: true, draftRevision: draftVersion(kbPath, result.draft),
        draft: { owner: result.draft.owner, createdAt: result.draft.createdAt, updatedAt: result.draft.updatedAt } } : result;
    }, async () => {
      if (discard) return contentAccessService.articleAccess(kbPath, auth);
      return contentAccessService.draftAccess(await draftService.getDraft(kbPath), auth);
    });
  }

  async function editingSourceFlags(kbPath, input, auth, ownDraft) {
    if (input.sourceSubmissionId !== undefined) {
      if (typeof input.sourceSubmissionId !== "string") return null;
      const source = await approvalService.getSubmissionScope(input.sourceSubmissionId);
      if (source?.path !== kbPath || source.submittedBy !== auth.user.id ||
          !await contentAccessService.submissionAccess(source, auth)) return null;
      return [...source.flagIds, ...source.pendingFlags];
    }
    return input.fromDraft === true ? ownDraft?.flagIds ?? null : [];
  }

  async function editorRecoveryKey(scope, input, auth) {
    if (!scope || !hasPermission(auth.user, "content.manage")) return null;
    const source = input.source;
    if (!["published", "draft", "submission"].includes(source)) return null;
    const draft = source === "draft" ? await draftService.getDraft(scope.relative) : null;
    const ownDraft = draft && await contentAccessService.draftAccess(draft, auth) ? draft : null;
    if (source === "submission" && typeof input.submission !== "string") return null;
    const submission = source === "submission" ? input.submission : undefined;
    const retained = await editingSourceFlags(scope.relative, {
      sourceSubmissionId: submission, fromDraft: source === "draft"
    }, auth, ownDraft);
    const state = currentState();
    const article = state.entry(state.key(scope.absolute))?.id;
    if (!article || !retained) return null;

    // Separate the storage identifier from the key and keep both out of URLs.
    const context = [auth.user.id, auth.user.authorizationVersion, article, source, submission,
      [...new Set([...scope.flags.map(({ id }) => id), ...retained])].sort()];
    return {
      bucket: journal.sign("editor-recovery-bucket", ...context),
      key: journal.sign("editor-recovery-key", ...context)
    };
  }

  async function proposeOrPublish(change) {
    const { kbPath, scope, base, pending, flagNames, content, imageDeletes, snapshot, bypass, auth, retainedFlags = [] } = change;
    if (pending && !await contentAccessService.submissionAccess(pending, auth)) return unavailable();
    if (change.direct && pending && !bypass) {
      return failure(409, "A submission is pending. Resolve it before changing these flags.");
    }
    if (bypass || change.direct) {
      const result = await publish(change);
      if (!result.ok) return result;
      if (pending) await approvalService.supersedePendingByPath(kbPath, auth.user.id, "Superseded by Owner publication.");
      if (bypass) {
        auditService.stagePublicationBypass({ actor: auth.user.id, target: kbPath, reason: bypass,
          revision: base, submissionId: pending?.id, versionId: snapshot?.id });
      }
      return result;
    }
    const staged = await normalizeStaged(kbPath, content, auth, flagNames);
    if (!staged.ok) return staged;
    if (!snapshot && !await contentAccessService.canPublishAssets(kbPath, staged.content, [])) {
      return failure(400, "Insert unavailable local images into the editor before submitting.");
    }
    const proposed = await approvalService.submitOrUpdatePending({
      path: kbPath,
      submittedBy: auth.user.id,
      contentMarkdown: staged.content,
      imageDeletes: normalizePendingImageDeletes(imageDeletes),
      flagIds: [...new Set([...scope.flags.map(({ id }) => id), ...retainedFlags])],
      pendingFlags: flagNames,
      baseRevision: base,
      rollbackVersionId: snapshot?.id
    });
    return proposed.ok
      ? { ok: true, mode: proposed.mode, submissionId: proposed.submission.id, path: kbPath }
      : { ...proposed, statusCode: proposed.blocked ? 409 : 400,
        ...(proposed.blocked ? { submittedContent: content } : {}) };
  }

  async function updateFlags(kbPath, input, auth, id) {
    return execute("solution-flags", auth, id, [kbPath, input], async () => {
      const { error, scope, base, pending, flagNames } = await articleContext(kbPath, auth, input);
      if (error) return error;
      if (!Array.isArray(flagNames)) return failure(400, "Choose the article flags, including an empty list to clear them.");
      const bypass = bypassReason(input, auth);
      if (bypass.error) return bypass.error;
      const current = scope.directFlags.map(({ id }) => id);
      if (current.length === new Set(flagNames).size && current.every((id) => flagNames.includes(id))) {
        return { ok: true, mode: "unchanged", path: kbPath, flagNames: current };
      }
      const settings = await getApprovalSettings();
      const direct = !settings.flagEditsRequireApproval && current.every((id) => flagNames.includes(id));
      const content = await fs.readFile(path.join(scope.absolute, "solution.md"), "utf8");
      return proposeOrPublish({ kbPath, scope, base, pending, flagNames, content, bypass: bypass.reason, direct, auth });
    }, () => contentAccessService.articleAccess(kbPath, auth), true);
  }

  async function revisionForReview(submission) {
    const base = await publishedRevision(submission.path);
    return {
      reviewRevision: journal.sign("submission-decision", submission.id, submission.revision, base),
      stale: !base || submission.baseRevision !== base
    };
  }

  function decideSubmission(action, submissionId, input, auth, id) {
    const canRead = async () => {
      const row = await approvalService.getSubmissionScope(submissionId);
      return row && hasPermission(auth.user, "content.manage") && await contentAccessService.submissionAccess(row, auth);
    };
    return execute("submission-" + action, auth, id, [submissionId, input], async () => {
      const submission = await approvalService.getSubmissionById(submissionId);
      if (!submission || !hasPermission(auth.user, "content.manage") ||
          !await contentAccessService.submissionAccess(submission, auth)) return unavailable();
      if (submission.status !== "pending") return failure(409, "This submission is no longer pending. Refresh the review queue.");
      const own = submission.submittedBy === auth.user.id;
      if (action === "withdraw") {
        if (!own) return failure(403, "Only the submitter can withdraw this submission.");
        if (input?.revision !== submission.revision) return failure(409, "This submission changed. Refresh before withdrawing.");
        return approvalService.withdrawSubmission({ submissionId, username: auth.user.id });
      }
      if (own) return failure(403, "A different editor must review this submission.");
      const decision = await revisionForReview(submission);
      if (input?.reviewRevision !== decision.reviewRevision) {
        return failure(409, "This submission or its published article changed. Open the submission again before deciding.");
      }
      if (action === "reject") {
        return approvalService.rejectSubmission({ submissionId, reviewer: auth.user.id, reason: input?.reason });
      }
      if (decision.stale) return failure(409, "The published article changed. Ask the submitter to reopen it and resubmit.");
      const kbPath = submission.path;
      const scope = await contentAccessService.articleAccess(kbPath, auth);
      if (!scope) return unavailable();
      let snapshot;
      if (submission.rollbackVersionId) {
        const retained = await rollbackSource(kbPath, submission.rollbackVersionId, auth, scope);
        if (!retained.snapshot) return retained.error;
        snapshot = retained.snapshot;
        if (submission.contentMarkdown !== snapshot.content) return failure(409, "The retained version changed. Submit it again.");
      }

      const result = await publish({ kbPath, flagNames: submission.changesFlags ? submission.pendingFlags : undefined,
        content: submission.contentMarkdown, snapshot, submission, auth });
      if (!result.ok) return result;
      const skippedImageDeletes = normalizePendingImageDeletes(submission.imageDeletes).map((filename) => ({
        filename, reason: "Files are retained for existing content and history."
      }));
      const approved = await approvalService.approveSubmission({
        submissionId, reviewer: auth.user.id, reason: "Approved"
      });
      if (!approved.ok) return approved;
      return { ...result, submission: approved.submission, deletedImages: [], skippedImageDeletes };
    }, canRead, action === "approve");
  }

  async function publish({ kbPath, flagNames, content, snapshot, submission, auth }) {
    const proof = content.includes("#kbn-image.") ? await imageProof(kbPath, flagNames) : null;
    const materialized = await materializeInlineImagesForApproval({
      kbPath, contentMarkdown: content, kbAdminService, config, proof,
      async findStage(id) {
        if (!submission) return accessibleStage(id, auth, kbPath);
        return stageForReview(id, auth, submission.id);
      }
    });
    if (!materialized.ok) return materialized;
    if (!await contentAccessService.canPublishAssets(kbPath, materialized.content, materialized.assetSources, snapshot?.content)) {
      return failure(400, "A local image is unavailable for this publication.");
    }

    const result = await kbAdminService.publishSolution(kbPath, materialized.content, submission?.submittedBy || auth.user.id,
      { preserveDraft: true, reason: snapshot ? "before-rollback" : "before-publish-solution" });
    if (!result.ok) return result;
    if (Array.isArray(flagNames)) {
      const flags = await kbAdminService.updateSolutionFlags(kbPath, flagNames);
      if (!flags.ok) return flags;
    }
    await afterCommit(() => refreshPublishedSolution(adminRefresh, kbPath, "solution-publish"));
    return { ok: true, mode: "published", path: kbPath, materializedImages: materialized.converted };
  }

  async function rollbackSource(kbPath, versionId, auth, scope) {
    const snapshot = await kbAdminService.getVersionSnapshot(kbPath, versionId);
    if (snapshot?.nodeType !== "solution" ||
        !await contentAccessService.allowsRetainedFlags(snapshot.flagIds, auth.user)) return { error: unavailable() };
    if (!snapshot.flagIds.every((id) => scope.flags.some((flag) => flag.id === id))) {
      return { error: failure(409, "The article must retain this version's restrictions before it can be restored.") };
    }
    return { snapshot };
  }

  function rollback(kbPath, input, auth, id) {
    return execute("version-rollback", auth, id, [kbPath, input], async () => {
      const article = await contentAccessService.articleAccess(kbPath, auth);
      if (!article) {
        // Question text is part of the navigation tree and keeps its existing management policy.
        if (!auth.user.canApprove || input?.bypass !== undefined ||
            !await contentAccessService.folderAccess(kbPath, auth)) return unavailable();
        const question = await kbAdminService.getQuestion(kbPath);
        if (!question.ok) return unavailable();
        if (input?.expectedRevision !== question.revisionId) return stale();
        const snapshot = await kbAdminService.getVersionSnapshot(kbPath, input?.versionId);
        if (snapshot?.nodeType !== "question" ||
            !await contentAccessService.allowsRetainedFlags(snapshot.flagIds, auth.user)) return unavailable();
        const result = await kbAdminService.rollbackVersion(kbPath, snapshot.id, auth.user.id);
        if (result.ok) await afterCommit(() => adminRefresh.markReadCacheDirty("version-rollback"));
        return result;
      }
      const { error, scope, base, pending } = await articleContext(kbPath, auth, input);
      if (error) return error;
      const { snapshot, error: retainedError } = await rollbackSource(kbPath, input?.versionId, auth, scope);
      if (retainedError) return retainedError;
      const bypass = bypassReason(input, auth);
      if (bypass.error) return bypass.error;
      return proposeOrPublish({ kbPath, scope, base, pending, content: snapshot.content,
        snapshot, bypass: bypass.reason, auth });
    }, async () => {
      const snapshot = await kbAdminService.getVersionSnapshot(kbPath, input?.versionId);
      return await contentAccessService.folderAccess(kbPath, auth) &&
        await contentAccessService.allowsRetainedFlags(snapshot?.flagIds, auth.user);
    }, true);
  }

  return { getApprovalSettings, revision, draftVersion, revisionForReview, editorRecoveryKey,
    saveSolution, editDraft, updateFlags, decideSubmission, rollback, prepareImage, stagedImage, normalizeStaged };
}

module.exports = { createPublication, stagedImageKeyPath };
