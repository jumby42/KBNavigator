const { stateRecords: fs } = require("../persistence/state-records");
const path = require("path");
const { resolveKbPath, normalizeKbRelativePath } = require("../utils/path-utils");
const { canAccessFlag, hasPermission } = require("./permissions");
const { missingAsNull } = require("../utils/fs-utils");
const { readRetainedStores, retainedFlags } = require("./affected-content-policy");
const { listSolutionAssetSources } = require("./sanitize-service");
const { renderMarkdown } = require("./markdown-service");
const { currentState } = require("../persistence/state-store");
const { stableAttachmentName, ownedAssetName } = require("../utils/asset-paths");

// Reader paths are live KB paths only. Never normalize away traversal or permit
// Windows aliases (ADS, trailing dots/spaces) to bypass internal-folder checks.
function isLiveContentPath(input) {
  const value = String(input || "").replaceAll("\\", "/");
  return Boolean(value) && value.split("/").every((part) =>
    part && !part.startsWith(".") && part.toLowerCase() !== "_trash"
    && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part)
  );
}

class ContentAccessService {
  constructor(config, flagService) {
    this.paths = config.paths;
    this.root = config.paths.kbRootAbsolute;
    this.trashRoot = config.paths.kbTrashRootAbsolute;
    this.flagService = flagService;
  }

  async resolveLivePath(input) {
    return this.#resolvePath(this.root, input);
  }

  async #resolvePath(root, input) {
    if (!isLiveContentPath(input)) return null;
    const relative = normalizeKbRelativePath(input);
    const resolved = resolveKbPath(root, relative);
    // Reject links/junctions, even links back into the KB: an alias could turn
    // restricted content into a different article's apparently public asset.
    let absolute = root;
    for (const part of relative.split("/")) {
      if (process.platform === "win32" && !(await fs.readdir(absolute)).includes(part)) return null;
      absolute = path.join(absolute, part);
      const stat = await fs.lstat(absolute).catch((error) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      });
      if (!stat || stat.isSymbolicLink()) return null;
    }
    return resolved;
  }

  async folderScope(input, { trash = false, allowRoot = false } = {}) {
    if (typeof input !== "string") return null;
    const root = trash ? this.trashRoot : this.root;
    const value = input;
    const scopePath = trash && value.startsWith("_trash/") ? value.slice("_trash/".length) : value;
    if (trash && scopePath === value && !(allowRoot && !value)) return null;
    const resolved = allowRoot && !value
      ? { absolute: root, relative: "" }
      : await this.#resolvePath(root, scopePath);
    if (!resolved) return null;

    try {
      if (!(await missingAsNull(fs.lstat(root)))?.isDirectory() ||
          !(await missingAsNull(fs.lstat(resolved.absolute)))?.isDirectory()) return null;
      for (const filename of ["question.txt", "solution.md"]) {
        const file = await missingAsNull(fs.lstat(path.join(resolved.absolute, filename)));
        if (file && !file.isFile()) return null;
      }
      await this.flagService.assignmentQueue;
      const definitions = await this.flagService.listDefinitions();
      const flags = new Map();
      let directFlags = [];
      let absolute = root;
      for (const segment of ["", ...resolved.relative.split("/").filter(Boolean)]) {
        absolute = path.join(absolute, segment);
        directFlags = await this.flagService.listAppliedFlags(absolute, definitions);
        for (const flag of directFlags) {
          flags.set(flag.id, flag);
        }
      }
      return {
        ...resolved, relative: trash ? "_trash/" + resolved.relative : resolved.relative,
        flags: [...flags.values()], directFlags
      };
    } catch {
      return null;
    }
  }

  async folderAccess(input, authContext, options) {
    const principal = authContext?.isAuthenticated && authContext.user;
    if (!principal || principal.mustChangePassword) return null;
    const scope = await this.folderScope(input, options);
    return scope?.flags.every(({ id }) => canAccessFlag(principal, id)) ? scope : null;
  }

  async subtreeAccess(input, authContext, options) {
    if (!await this.#coversTree(input, authContext, options)) return false;
    const prefix = normalizeKbRelativePath(input);
    const original = prefix;
    if (!original) return false;
    try {
      for (const item of await readRetainedStores(this.paths, { prefix: original })) {
        if (item.itemPath !== original && !item.itemPath?.startsWith(original + "/")) continue;
        if (!await this.allowsRetainedFlags(retainedFlags(item), authContext.user)) return false;
        if (item.private && item.record.owner !== authContext.user.id && !options?.preservePrivate) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async #coversTree(input, authContext, options) {
    const scope = await this.folderAccess(input, authContext, options);
    if (!scope) return false;
    const entries = await fs.readdir(scope.absolute, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory() && !await this.#coversTree(scope.relative + "/" + entry.name, authContext, options)) {
        return false;
      }
    }
    return true;
  }

  async destinationAccess(target, authContext) {
    if (target === "") return this.folderAccess("", authContext, { allowRoot: true });
    if (typeof target !== "string" || !isLiveContentPath(target)) return null;
    let previous = await this.folderAccess("", authContext, { allowRoot: true });
    if (!previous) return null;
    let relative = "";
    for (const segment of normalizeKbRelativePath(target).split("/")) {
      relative = relative ? relative + "/" + segment : segment;
      const entry = await missingAsNull(fs.lstat(path.join(this.root, relative)));
      if (!entry) return previous;
      if (!entry.isDirectory()) return null;
      previous = await this.folderAccess(relative, authContext);
      if (!previous) return null;
    }
    return previous;
  }

  async canRelocate(source, destination, authContext, { fromTrash = false, toTrash = false } = {}) {
    const from = await this.folderAccess(source, authContext, { trash: fromTrash });
    const to = fromTrash ? await this.destinationAccess(destination, authContext)
      : await this.folderAccess(destination, authContext, { allowRoot: true, trash: toTrash });
    if (!from || !to) return false;
    const retained = new Set([...from.directFlags, ...to.flags].map(({ id }) => id));
    return from.flags.every(({ id }) => retained.has(id));
  }

  async articleAccess(input, authContext) {
    const scope = await this.folderAccess(input, authContext);
    if (!scope) return null;
    const solution = await missingAsNull(fs.lstat(path.join(scope.absolute, "solution.md")));
    return solution?.isFile() ? scope : null;
  }

  async allowsRetainedFlags(flagIds, principal) {
    if (!Array.isArray(flagIds) || !principal || principal.mustChangePassword) return false;
    try {
      const known = new Set((await this.flagService.listDefinitions()).map(({ id }) => id));
      return flagIds.every((id) => known.has(id) && canAccessFlag(principal, id));
    } catch {
      return false;
    }
  }

  async retainedAccess(input, flagIds, authContext) {
    return Boolean(await this.folderAccess(input, authContext) &&
      await this.allowsRetainedFlags(flagIds, authContext.user));
  }

  submissionAccess(submission, authContext) {
    if ((!submission?.hasMarkdown && typeof submission?.contentMarkdown !== "string") ||
        !Array.isArray(submission.flagIds) || !Array.isArray(submission.pendingFlags)) return false;
    return this.retainedAccess(submission.path, [...submission.flagIds, ...submission.pendingFlags], authContext);
  }

  async draftAccess(draft, authContext) {
    return Boolean(draft && draft.owner === authContext?.user?.id &&
      await this.retainedAccess(draft.path, draft.flagIds, authContext));
  }

  async draftRecoveryAccess(draft, authContext, recipient) {
    return Boolean(draft && hasPermission(authContext?.user, "drafts.recover") &&
      draft.owner !== authContext.user.id && await this.articleAccess(draft.path, authContext) &&
      await this.retainedAccess(draft.path, draft.flagIds, authContext) && (
      !recipient || (hasPermission(recipient, "content.manage") &&
        await this.retainedAccess(draft.path, draft.flagIds, { isAuthenticated: true, user: recipient }))
    ));
  }

  async assetPath(input, authContext) {
    const ownerKey = stableAttachmentName.test(input) ? currentState().attachmentOwner(input) : null;
    const relative = ownerKey?.startsWith("knowledge/") ? ownerKey.slice(10) + "/" + input : input;
    const resolved = await this.resolveLivePath(relative);
    if (!resolved) return null;
    const owner = path.posix.dirname(resolved.relative);
    const article = await this.articleAccess(owner, authContext);
    if (!article) return null;
    if (!(await this.currentAssets(article)).has(resolved.relative)) return null;
    const filePath = await fs.resolveAttachment(resolved.absolute);
    return filePath ? { ...resolved, filePath, flagIds: article.flags.map(({ id }) => id) } : null;
  }

  async retainedAssetPath(input, articlePath, markdown, authContext) {
    const article = await this.articleAccess(articlePath, authContext);
    if (!article || typeof input !== "string" || input.length > 2048 ||
        !listSolutionAssetSources(renderMarkdown(markdown)).has(input) ||
        !this.isOwnedAssetSource(input, article.relative)) return null;
    const name = ownedAssetName(decodeURIComponent(input), article.relative);
    const absolute = path.join(article.absolute, name);
    const filePath = await fs.resolveAttachment(absolute);
    return filePath ? { absolute, filePath } : null;
  }

  async currentAssets(article) {
    const markdown = await fs.readFile(path.join(article.absolute, "solution.md"), "utf8");
    const owned = new Set();
    for (const source of listSolutionAssetSources(renderMarkdown(markdown))) {
      try {
        const value = decodeURIComponent(source);
        const filename = isLiveContentPath(value) && ownedAssetName(value, article.relative);
        if (filename) owned.add(article.relative + "/" + filename);
      } catch {
        // An invalid reference cannot grant access to a file.
      }
    }
    return owned;
  }

  isOwnedAssetSource(source, kbPath) {
    try {
      const relative = decodeURIComponent(source);
      return isLiveContentPath(relative) && Boolean(ownedAssetName(relative, kbPath)) &&
        (!stableAttachmentName.test(relative) || currentState().attachmentOwner(relative) === "knowledge/" + kbPath);
    } catch {
      return false;
    }
  }

  async canPublishAssets(kbPath, markdown, materializedSources, retainedMarkdown) {
    const article = await this.resolveLivePath(kbPath + "/solution.md");
    if (!article) return false;
    const current = listSolutionAssetSources(renderMarkdown(await fs.readFile(article.absolute, "utf8")));
    const retained = typeof retainedMarkdown === "string" ? listSolutionAssetSources(renderMarkdown(retainedMarkdown)) : new Set();
    for (const source of listSolutionAssetSources(renderMarkdown(markdown))) {
      if (materializedSources.includes(source)) continue;
      if ((!current.has(source) && !retained.has(source)) || !this.isOwnedAssetSource(source, kbPath)) return false;
      const filename = ownedAssetName(decodeURIComponent(source), kbPath);
      if (!await fs.resolveAttachment(path.join(path.dirname(article.absolute), filename))) return false;
    }
    return true;
  }
}

module.exports = { ContentAccessService, isLiveContentPath };
