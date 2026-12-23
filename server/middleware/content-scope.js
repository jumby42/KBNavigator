const { normalizeDeleteItems } = require("../workflows/tree-operations");
const { normalizeKbRelativePath, validateFolderName } = require("../utils/path-utils");

const unavailable = (res) => res.status(404).json({ ok: false, message: "This item is unavailable." });

const solutionTargets = new Set([
  "/solution", "/solution/view", "/solution/preview", "/solution/images", "/solution/draft", "/solution/flags", "/upload-image",
  "/solution/image-library", "/solution/image-stage", "/solution/image-stage/keep", "/solution/draft/asset", "/solution/recovery-key"
]);
const folderTargets = new Set(["/question", "/history"]);
const subtreeTargets = new Set([
  "/convert/solution-to-node", "/convert/node-to-solution"
]);
const bodyTargets = new Set(["/solution/images/delete", "/lock/heartbeat", "/lock/release", "/lock/force-release"]);

function createContentScopeGuard(policy) {
  return async (req, res, next) => {
    try {
      const endpoint = req.path.toLowerCase().replace(/\/+$/, "");
      const body = req.body || {};
      const isRead = req.method === "GET" || req.method === "HEAD";
      const folder = (target, options) => policy.folderAccess(target, req.auth, options);
      const subtree = (target, options) => policy.subtreeAccess(target, req.auth, options);

      if (solutionTargets.has(endpoint)) {
        req.contentScope = await policy.articleAccess(req.query.path, req.auth);
        if (!req.contentScope) return unavailable(res);
        if (!isRead) {
          for (const ids of [body.flagNames, body.pendingFlags]) {
            if (ids !== undefined && !await policy.allowsRetainedFlags(ids, req.auth.user)) return unavailable(res);
          }
        }
      } else if (folderTargets.has(endpoint)) {
        if (!await folder(req.query.path)) return unavailable(res);
      } else if (bodyTargets.has(endpoint)) {
        if (!await policy.articleAccess(body.path, req.auth)) return unavailable(res);
      } else if (subtreeTargets.has(endpoint)) {
        if (!await subtree(body.path, { preservePrivate: true })) return unavailable(res);
      } else if (endpoint === "/answer" || endpoint === "/topic") {
        const isTopic = endpoint === "/topic";
        const parent = isTopic ? "" : body.parentPath;
        if (!await folder(parent, { allowRoot: isTopic })) return unavailable(res);
        const name = isTopic ? body.name : body.answerName;
        if (validateFolderName(name).ok) {
          const target = [normalizeKbRelativePath(parent), name].filter(Boolean).join("/");
          if (!await policy.destinationAccess(target, req.auth)) return unavailable(res);
        }
      } else if (endpoint === "/history/rollback" || endpoint === "/history/delete") {
        if (!await folder(body.path)) return unavailable(res);
      } else if (endpoint === "/batch-convert" || endpoint === "/batch-delete") {
        const targets = endpoint === "/batch-delete"
          ? normalizeDeleteItems(Array.isArray(body.items) ? body.items : []).map((item) => item.path)
          : Array.isArray(body.paths) ? body.paths : [];
        for (const target of targets) {
          if (!await subtree(target, { preservePrivate: true })) {
            return unavailable(res);
          }
        }
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { createContentScopeGuard, unavailable };
