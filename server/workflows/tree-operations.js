const { afterCommit } = require("../persistence/sqlite-operations");
const { conflict } = require("../persistence/journal");
const path = require("node:path");
const { normalizeKbRelativePath } = require("../utils/path-utils");
const { readRetainedStores } = require("../services/affected-content-policy");
const { hasPermission } = require("../services/permissions");

function createTreeOperations({ kbAdminService, solutionTrash, lockService, draftService, versionService, kbService, approvalService, refresh, journal, contentAccessService, userService, auditService }) {
  const { syncSearchIndex, markTreeCacheDirty, markReadCacheDirty } = refresh;
  const unavailable = () => ({ ok: false, statusCode: 404, message: "This item is unavailable." });

  async function currentAuthority(actor, permission = "content.manage") {
    const user = await userService.getPrincipal(actor);
    return hasPermission(user, permission) ? { isAuthenticated: true, user } : null;
  }

  function authorizeReplay(actor, resultPath, trash = false) {
    return async (_authority, outcome) => {
      const auth = await currentAuthority(actor);
      return Boolean(auth && await contentAccessService.subtreeAccess(outcome[resultPath], auth, { trash, preservePrivate: true }));
    };
  }

  async function relocatePath(oldPath, result, reason) {
    if (!result.ok) return result;

    oldPath = normalizeKbRelativePath(oldPath);
    const reserved = (await readRetainedStores(solutionTrash.config.paths, { prefix: result.path }))
      .some(({ itemPath }) => itemPath === result.path || itemPath.startsWith(result.path + "/"));
    if (reserved) return { ok: false, statusCode: 409, message: "This destination name is unavailable." };
    const draftMove = await draftService?.moveDraftsByPathPrefix(oldPath, result.path);
    const versionMove = await versionService?.moveSnapshotsByPathPrefix(oldPath, result.path);
    if (draftMove && !draftMove.ok) return draftMove;
    if (versionMove && !versionMove.ok) return versionMove;
    await approvalService?.moveSubmissionsByPathPrefix(oldPath, result.path);
    await afterCommit(async () => {
      await syncSearchIndex(() => kbService.renameSearchIndexPathPrefix(oldPath, result.path));
      markReadCacheDirty(reason);
      await lockService?.releaseLocksByPathPrefix(oldPath);
    });

    return { ...result, movedDrafts: draftMove?.moved || 0, movedVersionPaths: versionMove?.moved || 0 };
  }

  async function rename(path, newName, actor, id) {
    return journal.run({ id, actor, action: "tree-rename", parameters: [path, newName], authorization: true,
      authorizeReplay: authorizeReplay(actor, "path") }, async () => {
      const auth = await currentAuthority(actor);
      if (!auth || !await contentAccessService.subtreeAccess(path, auth, { preservePrivate: true })) return unavailable();
      const result = await kbAdminService.renamePath(path, newName, auth);
      return relocatePath(path, result, "path-rename");
    }, (value) => value);
  }

  async function move(sourcePath, destinationParentPath, actor, id) {
    return journal.run({ id, actor, action: "tree-move", parameters: [sourcePath, destinationParentPath], authorization: true,
      authorizeReplay: authorizeReplay(actor, "path") }, async () => {
      const auth = await currentAuthority(actor);
      if (!auth || !await contentAccessService.subtreeAccess(sourcePath, auth, { preservePrivate: true }) ||
          !await contentAccessService.canRelocate(sourcePath, destinationParentPath ?? "", auth)) return unavailable();
      const source = await contentAccessService.folderAccess(sourcePath, auth);
      const destination = await contentAccessService.folderAccess(destinationParentPath ?? "", auth, { allowRoot: true });
      if (destination.flags.some(({ id }) => !source.flags.some((flag) => flag.id === id))) {
        return { ok: false, statusCode: 409, message: "The destination would add inherited restrictions to this branch." };
      }
      const result = await kbAdminService.moveQuestionNode(sourcePath, destinationParentPath, auth);
      return relocatePath(result.oldPath, result, "path-move-question");
    }, (value) => value);
  }

  async function refreshConversion(oldPath, newPath, toSolution) {
    await syncSearchIndex(() => kbService.removeSearchIndexPathPrefix(oldPath));
    if (toSolution) {
      await syncSearchIndex(() => kbService.upsertSearchIndexPath(newPath));
    }
  }

  async function saveQuestion(path, question, actor) {
    return journal.run({ actor, action: "save-question", parameters: [path, question] },
      () => kbAdminService.saveQuestion(path, question, actor), (value) => value);
  }

  async function convertNodeToSolution(path, confirmDestructive, actor, planVersion) {
    return journal.run({ actor, action: "convert-node-to-solution", parameters: [path, confirmDestructive, planVersion],
      authorization: true }, async () => {
      const auth = await currentAuthority(actor);
      const plan = await inspectDeletion(path, auth);
      if (!plan.ok) return plan;
      const summary = deletionSummary(plan, actor);
      if (planVersion && summary.planVersion !== planVersion) throw conflict("The affected tree changed. Review the conversion again.");
      const descendants = [...summary.solutions, ...summary.questions, ...summary.removedNodes]
        .filter((candidate) => candidate !== plan.root);
      const children = new Set(descendants.map((candidate) =>
        plan.root + "/" + candidate.slice(plan.root.length + 1).split("/")[0]));
      if (children.size && !confirmDestructive) {
        return { ok: false, requiresConfirm: true, message: "Review the affected answers before converting." };
      }
      const entries = [];
      for (const child of children) {
        const branch = await solutionTrash.inspectDeletion(child, auth);
        if (!branch.ok) return branch;
        const deleted = await solutionTrash.delete(branch, actor, true);
        if (!deleted.ok) return deleted;
        entries.push(...deleted.entries);
      }
      const result = await kbAdminService.convertNodeToSolution(plan.root, true, actor);
      if (!result.ok) return result;
      await afterCommit(async () => {
        await refreshRestoredTree("convert-node-to-solution");
        await lockService?.releaseLocksByPathPrefix(plan.root);
      });
      return { ...result, entries };
    }, (value) => value);
  }

  async function convertSolutionToNode(path, question, actor, planVersion) {
    return journal.run({ actor, action: "convert-solution-to-node", parameters: [path, question, planVersion],
      authorization: true }, async () => {
      const plan = await inspectDeletion(path, await currentAuthority(actor));
      if (!plan.ok) return plan;
      if (planVersion && deletionSummary(plan, actor).planVersion !== planVersion) {
        throw conflict("The affected tree changed. Review the conversion again.");
      }
      const result = await kbAdminService.convertSolutionToNode(plan.root, question, actor);
      if (!result.ok) return result;
      await afterCommit(async () => {
        await refreshConversion(result.path, result.path, false);
        refreshTree("convert-solution-to-node");
        await lockService?.releaseLocksByPathPrefix(plan.root);
      });
      return result;
    }, (value) => value);
  }

  async function convertBatch({ mode, paths, questionText, planVersions }, actor) {
    if (!["question-to-solution", "solution-to-question"].includes(mode)) {
      return { ok: false, message: "Invalid conversion mode." };
    }

    const uniquePaths = [...new Set(paths.map((entry) => String(entry || "").trim()).filter(Boolean))];
    if (!uniquePaths.length) return { ok: false, message: "paths is required." };

    const toSolution = mode === "question-to-solution";
    const batch = await runTrashBatch(uniquePaths.map((path) => ({ path, status: "ready" })), "converted",
      ({ path }) => toSolution
        ? convertNodeToSolution(path, true, actor, planVersions?.[path])
        : convertSolutionToNode(path, questionText, actor, planVersions?.[path]));
    const convertedCount = batch.results.filter(({ status }) => status === "converted").length;
    const failedCount = batch.results.length - convertedCount;
    return { ...batch, ok: batch.ok && !failedCount, mode, convertedCount, failedCount };
  }

  async function trashPath(plan, confirmRecursive, actor) {
    const path = plan.root;
    const result = await solutionTrash.delete(plan, actor, confirmRecursive);
    if (!result.ok) return result;

    await afterCommit(async () => {
      await syncSearchIndex(() => kbService.removeSearchIndexPathPrefix(path));
      refreshTree("path-delete");
      await lockService?.releaseLocksByPathPrefix(path);
    });
    return result;
  }

  function refreshTree(reason) {
    markTreeCacheDirty(reason);
    markReadCacheDirty(reason);
  }

  async function inspectDeletion(path, auth) {
    if (!auth || !await contentAccessService.subtreeAccess(path, auth, { preservePrivate: true })) return unavailable();
    return solutionTrash.inspectDeletion(path, auth);
  }

  function deletionSummary(plan, actor) {
    const solutions = plan.solutions.map(({ originalPath }) => originalPath).sort();
    const removedNodes = plan.removedNodes.sort();
    const questions = plan.questions.map(({ originalPath }) => originalPath).sort();
    const planVersion = journal.sign("solution-delete-plan", actor, plan.root, solutions, questions, removedNodes, plan.evidence);
    return { ok: true, root: plan.root, solutions, questions, removedNodes, planVersion };
  }

  async function deletePlan(path, actor) {
    const plan = await inspectDeletion(path, await currentAuthority(actor));
    return plan.ok ? deletionSummary(plan, actor) : plan;
  }

  async function deletePath(path, confirmRecursive, actor, id, planVersion) {
    return journal.run({ id, actor, action: "tree-delete", parameters: [path, confirmRecursive, planVersion], authorization: true,
      authorizeReplay: async (_scope, outcome) => {
        const auth = await currentAuthority(actor);
        if (!auth) return false;
        for (const { id } of outcome.entries || []) {
          const entry = await solutionTrash.find(id, auth);
          if (!entry || !await solutionTrash.canManage(entry, auth)) return false;
        }
        return true;
      } }, async () => {
      const plan = await inspectDeletion(path, await currentAuthority(actor));
      if (!plan.ok) return plan;
      if (planVersion && deletionSummary(plan, actor).planVersion !== planVersion) {
        throw conflict("The affected tree changed. Review the deletion again.");
      }
      return trashPath(plan, confirmRecursive, actor);
    }, (value) => value);
  }

  async function deleteBatch(items, actor) {
    if (!items.length) return { ok: false, message: "items is required." };
    const normalizedItems = normalizeDeleteItems(items);
    if (!normalizedItems.length) return { ok: false, message: "No valid items provided." };

    const batch = await runTrashBatch(normalizedItems.map((item) => ({ ...item, status: "ready" })), "deleted",
      (item) => {
        const original = items.find((candidate) => candidate?.path === item.path ||
          candidate?.path + "/" + candidate?.answerKey === item.path);
        return deletePath(item.path, true, actor, undefined, original?.planVersion);
      });
    const deletedCount = batch.results.filter(({ status }) => status === "deleted").length;
    const failedCount = batch.results.length - deletedCount;
    return { ...batch, ok: batch.ok && !failedCount, deletedCount, failedCount };
  }

  async function refreshRestoredTree(reason) {
    await syncSearchIndex(() => kbService.rebuildSearchIndex(reason));
    refreshTree(reason);
  }

  async function restoreSnapshot(entry, target) {
    return [await solutionTrash.snapshot(entry), target?.scope.relative, target?.scope.flags,
      target?.question, target?.sourceFiles, target?.parentIdentity];
  }

  async function restore(entryId, restoreToPath, actor, id, reviewed) {
    const result = await journal.run({ id, actor, action: "trash-restore-solution", parameters: [entryId, restoreToPath], authorization: true,
      authorizeReplay: authorizeReplay(actor, "restoredPath") }, async () => {
      const auth = await currentAuthority(actor);
      const entry = auth && await solutionTrash.find(entryId, auth);
      if (!entry || !await solutionTrash.canManage(entry, auth)) return unavailable();
      const target = await solutionTrash.destination(entry, restoreToPath, auth);
      if (!target.ok) return target;
      if (reviewed && reviewed !== journal.sign("restore-destination", await restoreSnapshot(entry, target))) {
        return { ok: false, message: "The destination changed. Review it again." };
      }
      return solutionTrash.restore(entry, target, actor);
    }, (value) => value);
    if (result.ok && !result.replayed) await refreshRestoredTree("trash-restore");
    return result;
  }

  async function buildRestorePlan(entries, actor) {
    if (!Array.isArray(entries) || !entries.length) return { result: { ok: false, message: "Select solutions to restore." } };
    const auth = await currentAuthority(actor);
    const used = new Set();
    const results = [];
    const reviewed = new Map();
    for (const item of entries) {
      if (reviewed.has(item?.id)) continue;
      const entry = auth && await solutionTrash.find(item?.id, auth);
      if (!entry || !await solutionTrash.canManage(entry, auth)) return { result: unavailable() };
      const destination = item.skip ? null : await solutionTrash.destination(entry, item.destination, auth);
      const target = destination?.ok ? destination : null;
      const name = target?.scope.relative;
      const key = (target?.parent.relative || target?.firstNewPath)?.toLowerCase();
      let status = "ready";
      const originalFlags = new Set(entry.scope.flags.map(({ id }) => id));
      const inherited = target?.scope.flags.filter(({ id }) => !originalFlags.has(id)).map(({ name }) => name) ?? [];
      let message = [
        target?.renamed && "Renamed to avoid a collision.",
        inherited.length && ("Adds inherited restrictions from the destination: " + inherited.join(", ") + ".")
      ].filter(Boolean).join(" ");
      if (item.skip) {
        status = "skipped";
        message = "Skipped by request.";
      } else if (!target) {
        status = "failed";
        message = destination.message;
      } else if (used.has(key)) {
        status = "skipped";
        message = "This question or new topic is already selected. Choose another destination.";
      } else {
        used.add(key);
      }
      results.push({ id: entry.id, name: entry.name, destination: name, status, message });
      reviewed.set(entry.id, journal.sign("restore-destination", await restoreSnapshot(entry, target)));
    }
    return { result: { ok: true, results,
      planVersion: journal.sign("solution-trash-restore-plan", actor, entries, results, [...reviewed]) }, reviewed };
  }

  async function restorePlan(entries, actor) {
    return (await buildRestorePlan(entries, actor)).result;
  }

  async function restoreBulk(entries, planVersion, actor) {
    const { result, reviewed } = await buildRestorePlan(entries, actor);
    if (!result.ok) return result;
    if (result.planVersion !== planVersion) throw conflict("The restore plan changed. Review it again.");
    const destinations = new Map();
    for (const { id, destination } of entries) {
      if (!destinations.has(id)) destinations.set(id, destination);
    }
    return runTrashBatch(result.results, "restored", (row) =>
      restore(row.id, destinations.get(row.id), actor, undefined, reviewed.get(row.id)));
  }

  async function purgePlan(entryIds, actor) {
    if (!Array.isArray(entryIds) || !entryIds.length) return { ok: false, message: "Select items to delete permanently." };
    const auth = await currentAuthority(actor);
    const entries = [];
    const snapshots = [];
    for (const id of new Set(entryIds)) {
      const entry = auth && await solutionTrash.find(id, auth);
      if (!entry || !await solutionTrash.canManage(entry, auth)) return unavailable();
      entries.push({ id, name: entry.name, originalPath: entry.originalPath });
      snapshots.push(await solutionTrash.snapshot(entry));
    }
    return { ok: true, entries, snapshots, planVersion: journal.sign("trash-purge-plan", actor, entries, snapshots) };
  }

  async function purge(entryId, confirm, actor, snapshot) {
    if (confirm !== true) return { ok: false, message: "Confirm permanent deletion." };
    return journal.run({ actor, action: "trash-purge-solution", parameters: [entryId], authorization: true }, async () => {
      const auth = await currentAuthority(actor);
      const entry = auth && await solutionTrash.find(entryId, auth);
      if (!entry || !await solutionTrash.canManage(entry, auth)) return unavailable();
      if (snapshot && snapshot !== journal.sign(await solutionTrash.snapshot(entry))) {
        throw conflict("This Trash item changed. Review it again.");
      }
      return solutionTrash.purge(entry, actor);
    }, (value) => value);
  }

  async function purgeBulk(entryIds, confirm, actor, planVersion) {
    if (confirm !== true || !Array.isArray(entryIds) || !entryIds.length) return { ok: false, message: "Select and confirm permanent deletion." };
    const plan = await purgePlan(entryIds, actor);
    if (!plan.ok) return plan;
    if (planVersion && planVersion !== plan.planVersion) throw conflict("The Trash selection changed. Review it again.");
    const snapshots = new Map(plan.entries.map(({ id }, index) => [id, journal.sign(plan.snapshots[index])]));
    return runTrashBatch(plan.entries.map((entry) => ({ ...entry, status: "ready" })), "purged",
      (row) => purge(row.id, true, actor, snapshots.get(row.id)));
  }

  async function runTrashBatch(rows, success, execute) {
    const results = [];
    for (const [index, row] of rows.entries()) {
      if (row.status !== "ready") {
        results.push(row);
        continue;
      }
      try {
        const result = await execute(row);
        const { ok, statusCode, ...outcome } = result;
        results.push({ ...row, ...outcome, status: ok ? success : "failed", message: result.message || "" });
      } catch (error) {
        if (journal.failed || error.code === "RECOVERY_REQUIRED") {
          const message = "Storage recovery is required. Verify this operation after recovery.";
          results.push({ ...row, status: "uncertain", message });
          results.push(...rows.slice(index + 1).map((item) => item.status === "ready"
            ? { ...item, status: "skipped", message: "Skipped because storage recovery is required." } : item));
          return { ok: false, statusCode: 503, message, results };
        }
        results.push({ ...row, status: "failed", message: error.statusCode === 409 ? error.message : "Could not complete this operation." });
      }
    }
    return { ok: true, results };
  }

  function recoveryVersion(draft, actor) {
    return journal.sign("draft-recovery", actor, draft);
  }

  async function reassignDraft({ path, ownerId, planVersion }, actor, id) {
    return journal.run({ id, actor, action: "draft-reassign", parameters: [path, ownerId, planVersion],
      authorizeReplay: async () => {
        const auth = await currentAuthority(actor, "drafts.recover");
        const draft = auth && await draftService.getDraft(path);
        return Boolean(draft && draft.owner === ownerId && await contentAccessService.articleAccess(path, auth) &&
          await contentAccessService.retainedAccess(path, draft.flagIds, auth));
      } }, async () => {
      const auth = await currentAuthority(actor, "drafts.recover");
      const recipient = await userService.getPrincipal(ownerId);
      const draft = await draftService.getDraft(path);
      if (!auth || !recipient || recipient.id === draft?.owner ||
          !await contentAccessService.draftRecoveryAccess(draft, auth, recipient)) return unavailable();
      if (recoveryVersion(draft, actor) !== planVersion) {
        throw conflict("This draft changed. Refresh recovery and choose the recipient again.");
      }
      const result = await draftService.reassignDraft(draft.path, recipient.id, actor);
      if (!result.ok) return result;
      auditService.stageDraftReassignment({ actor, role: auth.user.role, target: result.draft.revisionId,
        previousOwner: draft.owner, originalOwner: draft.originalOwner || draft.owner, owner: recipient.id });
      return { ok: true };
    });
  }

  return {
    rename, move, saveQuestion, convertNodeToSolution, convertSolutionToNode, convertBatch, deletePlan, deletePath, deleteBatch,
    restore, restorePlan, restoreBulk, purge, purgePlan, purgeBulk, recoveryVersion, reassignDraft
  };
}

function normalizeDeleteItems(items) {
  const normalized = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;

    const type = String(item.type || "").trim().toLowerCase();
    let path = "";
    if (type === "question" || type === "solution") {
      path = String(item.path || "").trim();
    } else if (type === "answer") {
      const parentPath = String(item.path || "").trim();
      const answerKey = String(item.answerKey || "").trim();
      if (parentPath && answerKey && !/[\\/]/.test(answerKey)) path = parentPath + "/" + answerKey;
    }

    if (!path || seen.has(path)) continue;
    seen.add(path);
    normalized.push({ type, path });
  }
  return normalized;
}

module.exports = { createTreeOperations, normalizeDeleteItems };
