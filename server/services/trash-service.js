const { stateRecords: fs } = require("../persistence/state-records");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { digest } = require("../persistence/records");
const { afterCommit, makeTreeDirectory, moveTree, removeTree, writeRecord } = require("../persistence/sqlite-operations");
const { missingAsNull } = require("../utils/fs-utils");
const { normalizeKbRelativePath, validateFolderName } = require("../utils/path-utils");
const { currentState } = require("../persistence/state-store");
const { readRetainedStores, retainedFlags } = require("./affected-content-policy");
const { isLiveContentPath } = require("./content-access-service");
const { renderMarkdown } = require("./markdown-service");
const { assetPrefix, rebaseAssets, stableAttachmentName } = require("../utils/asset-paths");

const DISCARDED_DIR = ".kbn-trash-discard";
const ENTRY = /^solution-[a-f0-9-]{36}$/;
const LEGACY_DATE = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/;
const ARCHIVED_SOLUTION = ".converted-solution.md";
const ENTRY_RECORD = ".solution-trash.json";
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const ineligible = (message = "Choose an eligible question without answers or a solution.") =>
  ({ ok: false, statusCode: 409, message });
const unavailable = () => ({ ok: false, statusCode: 404, message: "This item is unavailable." });

function validNewName(name) {
  return validateFolderName(name).ok && Buffer.byteLength(name) <= 255 && !WINDOWS_DEVICE_NAME.test(name);
}

function legacyDate(directory) {
  const match = LEGACY_DATE.exec(directory);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(year, Number(month) - 1, day, hour, minute, second);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

class SolutionTrashService {
  constructor(config, logger, contentAccess, versions, drafts, approvals) {
    this.config = config;
    this.trashRoot = config.paths.kbTrashRootAbsolute;
    this.logger = logger;
    this.contentAccess = contentAccess;
    this.versions = versions;
    this.drafts = drafts;
    this.approvals = approvals;
  }

  async inspectDeletion(root, auth) {
    const start = await this.contentAccess.folderAccess(root, auth);
    if (!start) return unavailable();
    const solutions = [];
    const questions = [];
    const removedNodes = [];
    const evidence = [];
    const state = currentState();
    const retained = await readRetainedStores(this.config.paths, { prefix: start.relative });
    const retainedPaths = new Set(retained.map(({ itemPath }) => itemPath));
    let hasEntries = false;
    const visit = async (absolute, relative) => {
      const files = await fs.readdir(absolute, { withFileTypes: true });
      if (relative === start.relative) hasEntries = files.length > 0;
      const scope = await this.contentAccess.folderAccess(relative, auth);
      if (!scope) return false;
      const item = { originalPath: relative, absolute, flags: scope.flags };
      evidence.push([relative, scope.flags.map(({ id }) => id).sort(),
        ...[absolute, ...files.filter((file) => file.isFile()).map(({ name }) => path.join(absolute, name))]
          .map((filename) => {
            const row = state.entry(state.key(filename));
            return [row.id, row.revision];
          })]);
      if (files.some((file) => file.isFile() && file.name === "solution.md")) {
        solutions.push(item);
      } else if (retainedPaths.has(relative) || scope.directFlags.length ||
        files.some((file) => file.isFile() && (file.name === ARCHIVED_SOLUTION || isAttachmentName(file.name)))) {
        if (!files.some((file) => file.isFile() && file.name === "question.txt")) return false;
        questions.push(item);
      } else {
        removedNodes.push(relative);
      }
      retainedPaths.delete(relative);
      for (const file of files) {
        if (file.isSymbolicLink()) return false;
        if (file.isDirectory() && !await visit(path.join(absolute, file.name), relative + "/" + file.name)) return false;
      }
      return true;
    };
    return await visit(start.absolute, start.relative) && !retainedPaths.size
      ? { ok: true, root: start.relative, absolute: start.absolute, hasEntries, solutions, questions, removedNodes,
        evidence: [evidence, retained.map(({ store }) => [store.filename, digest(store.raw)]).sort()] }
      : unavailable();
  }

  async delete(plan, actor, confirmRecursive) {
    if (plan.hasEntries && !confirmRecursive) {
      return { ok: false, requiresConfirm: true, message: "Review the solutions and tree nodes affected by this deletion." };
    }
    const deletedAt = new Date().toISOString();
    const entries = [];
    for (const item of [...plan.solutions, ...plan.questions]) {
      const id = "solution-" + randomUUID();
      const target = path.join(this.trashRoot, id);
      const trashPath = "_trash/" + id;
      await makeTreeDirectory(target);
      await writeRecord(path.join(target, ENTRY_RECORD), JSON.stringify({
        originalPath: item.originalPath, deletedBy: actor, deletedAt
      }));
      for (const flag of item.flags) await writeRecord(path.join(target, "." + flag.id), "");
      for (const filename of await this.articleFiles(item.absolute)) {
        await moveTree(path.join(item.absolute, filename), path.join(target, filename));
      }
      const options = { exact: true };
      const moved = await this.drafts.moveDraftsByPathPrefix(item.originalPath, trashPath, options);
      if (!moved.ok) return moved;
      await this.approvals.moveSubmissionsByPathPrefix(item.originalPath, trashPath, options);
      entries.push({ id, originalPath: item.originalPath, trashPath });
    }
    const versions = await this.versions.retainDeletedSolutions(plan.root, entries);
    await this.retire(plan.absolute);
    await afterCommit(() => this.logger.info("Knowledge tree deletion", {
      event: "kb_delete", path: plan.root, actor, solutionCount: entries.length
    }));
    return { ok: true, trashPath: entries[0]?.trashPath || null, entries, removedNodeCount: plan.removedNodes.length,
      retainedVersionPaths: versions.retained };
  }

  async retire(absolute, immediate = false) {
    await removeTree(absolute, { immediate });
  }

  async articleFiles(directory) {
    const files = await fs.readdir(directory, { withFileTypes: true });
    return files.filter((file) => file.isFile() && (["solution.md", "question.txt", ARCHIVED_SOLUTION].includes(file.name) || isAttachmentName(file.name)))
      .map(({ name }) => name).sort();
  }

  async find(id, auth) {
    if (typeof id !== "string" || !ENTRY.test(id) && !/^[a-f0-9]{64}$/.test(id)) return null;
    if (ENTRY.test(id)) return this.readEntry("_trash/" + id, auth);
    return (await this.entries(auth)).find((entry) => entry.id === id) || null;
  }

  async canManage(entry, auth) {
    const retained = await readRetainedStores(this.config.paths, { prefix: entry.trashPath });
    for (const item of retained) {
      if (item.itemPath !== entry.trashPath) continue;
      if (!await this.contentAccess.allowsRetainedFlags(retainedFlags(item), auth.user)) return false;
    }
    return true;
  }

  async snapshot(entry) {
    const state = currentState();
    const files = await fs.readdir(entry.scope.absolute);
    const revisions = files.map((name) => {
      const row = state.entry(state.key(path.join(entry.scope.absolute, name)));
      return [name, row.id, row.revision];
    });
    const retained = await readRetainedStores(this.config.paths, { prefix: entry.trashPath });
    return [entry.trashPath, entry.scope.flags.map(({ id }) => id).sort(), revisions,
      retained.map(({ store }) => [store.filename, digest(store.raw)]).sort()];
  }

  async readEntry(trashPath, auth) {
    const scope = await this.contentAccess.folderAccess(trashPath, auth, { trash: true });
    if (!scope) return null;
    const [, first, ...rest] = trashPath.split("/");
    let entry;
    if (!rest.length && ENTRY.test(first)) {
      const raw = await missingAsNull(fs.readFile(path.join(scope.absolute, ENTRY_RECORD), "utf8"));
      if (raw === null) return null;
      try { entry = JSON.parse(raw); } catch { return null; }
      if (typeof entry?.originalPath !== "string" || !isLiveContentPath(entry.originalPath) || typeof entry.deletedBy !== "string" ||
          typeof entry.deletedAt !== "string") return null;
    } else if (rest.length) {
      entry = { originalPath: rest.join("/"), deletedBy: null, deletedAt: legacyDate(first) };
    } else {
      return null;
    }
    const solution = (await missingAsNull(fs.lstat(path.join(scope.absolute, "solution.md"))))?.isFile();
    if (!solution && (rest.length || !ENTRY.test(first))) return null;
    return { ...entry, kind: solution ? "solution" : "question", name: path.posix.basename(entry.originalPath),
      id: !rest.length && ENTRY.test(first) ? first : digest(trashPath), trashPath, scope };
  }

  async entries(auth) {
    const output = [];
    const visit = async (directory, relative) => {
      const children = await fs.readdir(directory, { withFileTypes: true });
      if (relative !== "_trash" && (ENTRY.test(path.posix.basename(relative)) ||
        children.some((file) => file.isFile() && file.name === "solution.md"))) {
        const entry = await this.readEntry(relative, auth);
        if (entry) output.push(entry);
      }
      for (const child of children) {
        if (child.isDirectory() && !child.name.startsWith(".")) {
          await visit(path.join(directory, child.name), relative + "/" + child.name);
        }
      }
    };
    await visit(this.trashRoot, "_trash");
    return output;
  }

  async preview(entry) {
    if (entry.kind === "question") return "";
    const markdown = await fs.readFile(path.join(entry.scope.absolute, "solution.md"), "utf8");
    return renderMarkdown(markdown, {
      allowExternalImages: this.config.content.allowExternalImages === true,
      mapLocalAsset: (url) => this.previewAssetUrl(entry, url)
    });
  }

  previewAssetUrl(entry, url) {
    const prefix = assetPrefix(entry.originalPath);
    const stable = url.slice("/api/asset/".length);
    if (!url.startsWith(prefix) && !stableAttachmentName.test(stable)) return null;
    const name = url.startsWith(prefix) ? url.slice(prefix.length) : stable;
    let decoded;
    try { decoded = decodeURIComponent(name); } catch { return null; }
    if (!this.allowedImage(decoded)) return null;
    return "/api/admin/trash/asset?id=" + encodeURIComponent(entry.id) + "&name=" + encodeURIComponent(decoded);
  }

  async asset(entry, filename) {
    if (entry.kind !== "solution") return null;
    if (!this.allowedImage(filename)) return null;
    const source = await fs.readFile(path.join(entry.scope.absolute, "solution.md"), "utf8");
    const requested = "/api/admin/trash/asset?id=" + encodeURIComponent(entry.id) + "&name=" + encodeURIComponent(filename);
    let referenced = false;
    renderMarkdown(source, { mapLocalAsset: (url) => {
      if (this.previewAssetUrl(entry, url) === requested) referenced = true;
      return null;
    } });
    if (!referenced) return null;
    const file = path.join(entry.scope.absolute, filename);
    return fs.resolveAttachment(file);
  }

  allowedImage(filename) {
    return isAttachmentName(filename) &&
      this.config.uploads.allowedImageExtensions.includes(path.extname(filename).slice(1).toLowerCase());
  }

  async destination(entry, value, auth) {
    if (!value || !["existing-question", "new-path"].includes(value.kind)) return ineligible();
    if (!validNewName(value.answerName)) return ineligible("Enter a valid name for the new answer.");

    const questions = [];
    let parent;
    let question;
    if (value.kind === "existing-question") {
      if (typeof value.path !== "string" || value.path !== normalizeKbRelativePath(value.path) ||
          !await this.contentAccess.subtreeAccess(value.path, auth)) return ineligible();
      parent = await this.contentAccess.folderAccess(value.path, auth);
      if (!parent) return ineligible();
      const files = await fs.readdir(parent.absolute, { withFileTypes: true });
      if (!files.some((file) => file.isFile() && file.name === "question.txt") ||
          files.some((file) => file.isSymbolicLink() || file.isDirectory() || file.name.toLowerCase() === "solution.md")) {
        return ineligible();
      }
      let ancestor = parent.absolute;
      for (const _segment of parent.relative.split("/").slice(1)) {
        ancestor = path.dirname(ancestor);
        const contents = await fs.readdir(ancestor, { withFileTypes: true });
        if (!contents.some((file) => file.isFile() && file.name === "question.txt") ||
            contents.some((file) => file.name.toLowerCase() === "solution.md")) return ineligible();
      }
      question = await fs.readFile(path.join(parent.absolute, "question.txt"), "utf8");
    } else {
      parent = await this.contentAccess.folderAccess("", auth, { allowRoot: true });
      if (!parent || !Array.isArray(value.questions) || !value.questions.length) return ineligible();
      for (const step of value.questions) {
        if (!validNewName(step?.name) || typeof step.text !== "string" || !step.text.trim()) {
          return ineligible("Enter a valid name and question for each step.");
        }
        questions.push({ name: step.name, text: step.text.trim() + "\n" });
      }
    }

    const requestedName = questions[0]?.name ?? value.answerName;
    const atParent = (name) => [parent.relative, name].filter(Boolean).join("/");
    const occupied = new Set((await fs.readdir(parent.absolute)).map((name) => name.toLowerCase()));
    // A missing folder may still own unrelated history, drafts or submissions.
    const retained = (await readRetainedStores(this.config.paths)).map(({ itemPath }) =>
      normalizeKbRelativePath(itemPath).toLowerCase());
    const isTaken = (name) => {
      const key = atParent(name).toLowerCase();
      return occupied.has(name.toLowerCase()) || retained.some((saved) => saved === key || saved.startsWith(key + "/"));
    };
    let firstNewName = requestedName;
    if (value.autoRename === true) {
      for (let suffix = 2; isTaken(firstNewName) && suffix <= 100; suffix += 1) {
        firstNewName = requestedName.slice(0, 250).trimEnd() + "-" + suffix;
      }
    }
    if (isTaken(firstNewName)) return ineligible("This destination name is unavailable. Choose another name.");
    if (questions[0]) questions[0].name = firstNewName;
    const segments = [...questions.map(({ name }) => name), questions.length ? value.answerName : firstNewName];
    const relative = [parent.relative, ...segments].filter(Boolean).join("/");
    return {
      ok: true, parent, question, questions, firstNewPath: atParent(firstNewName),
      renamed: firstNewName !== requestedName,
      scope: { absolute: path.join(parent.absolute, ...segments), relative, flags: parent.flags },
      sourceFiles: await this.articleFiles(entry.scope.absolute),
      parentIdentity: currentState().entry(currentState().key(parent.absolute))?.id
    };
  }

  async restore(entry, destination, actor) {
    const target = destination.scope;
    const rebase = (markdown) => rebaseAssets(markdown, entry.originalPath, target.relative);
    let parent = destination.parent.absolute;
    for (const { name, text } of destination.questions) {
      parent = path.join(parent, name);
      await makeTreeDirectory(parent);
      await writeRecord(path.join(parent, "question.txt"), text);
    }
    await makeTreeDirectory(target.absolute);
    for (const filename of destination.sourceFiles) {
      const source = path.join(entry.scope.absolute, filename);
      await moveTree(source, path.join(target.absolute, filename));
    }
    for (const filename of destination.sourceFiles.filter((name) => name.endsWith(".md"))) {
      const markdown = await fs.readFile(path.join(entry.scope.absolute, filename), "utf8");
      await writeRecord(path.join(target.absolute, filename), rebase(markdown));
    }
    for (const flag of entry.scope.flags) {
      await writeRecord(path.join(target.absolute, "." + flag.id), "");
    }
    await this.versions.restoreDeletedSolution(entry.trashPath, target.relative, rebase);
    const options = { exact: true };
    const moved = await this.drafts.moveDraftsByPathPrefix(entry.trashPath, target.relative, options);
    if (!moved.ok) return moved;
    await this.approvals.moveSubmissionsByPathPrefix(entry.trashPath, target.relative, options);
    await this.remove(entry, actor, "kb_restore", target.relative);
    return { ok: true, restoredPath: target.relative };
  }

  async purge(entry, actor) {
    await this.versions.purgeDeletedSolution(entry.trashPath);
    await this.drafts.deleteDraft(entry.trashPath);
    await this.approvals.deleteSubmissionsByPathPrefix(entry.trashPath);
    await this.remove(entry, actor, "kb_purge");
    return { ok: true };
  }

  async remove(entry, actor, event, restoredPath) {
    if (ENTRY.test(entry.id)) await this.retire(entry.scope.absolute, event === "kb_purge");
    else {
      // Legacy trees may contain other recoverable solutions below this node.
      for (const filename of await this.articleFiles(entry.scope.absolute)) {
        const file = path.join(entry.scope.absolute, filename);
        await removeTree(file, { immediate: event === "kb_purge" });
      }
    }
    await afterCommit(() => this.logger.info("Trash solution processed", {
      event, actor, path: entry.originalPath, trashPath: entry.trashPath, restoredPath
    }));
  }
}

async function cleanupDiscardedTrees(trashRoot) {
  const discard = path.join(trashRoot, DISCARDED_DIR);
  const info = await missingAsNull(fs.lstat(discard));
  if (!info) return;
  if (!info.isDirectory()) throw new Error("Invalid Trash cleanup directory.");
  for (const file of await fs.readdir(discard, { withFileTypes: true })) {
    if (file.isDirectory() && /^[a-f0-9-]{36}$/.test(file.name)) {
      await fs.rm(path.join(discard, file.name), { recursive: true });
    }
  }
}

function isAttachmentName(filename) {
  return typeof filename === "string" && filename !== "solution.md" && filename !== "question.txt" &&
    !/[/\\]/.test(filename) && isLiveContentPath(filename);
}

module.exports = { SolutionTrashService, DISCARDED_DIR, cleanupDiscardedTrees, unavailable, ARCHIVED_SOLUTION };
