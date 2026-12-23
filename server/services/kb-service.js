const { stateRecords: fs } = require("../persistence/state-records");
const path = require("path");
const { normalizeKbRelativePath, resolveKbPath } = require("../utils/path-utils");
const { ContentAccessService } = require("./content-access-service");
const { ARCHIVED_SOLUTION } = require("./trash-service");
const { missingAsNull } = require("../utils/fs-utils");

const SEARCH_MIN_QUERY_LENGTH = 2;
const SEARCH_PAGE_SIZE_DEFAULT = 25;
const SEARCH_PAGE_SIZE_MAX = 25;
const SEARCH_MAX_TEXT_TOKENS = 1800;
const SEARCH_SNIPPET_RADIUS = 90;
const SEARCH_TOKEN_INDEX_TEXT_LIMIT = 220;
const SEARCH_SCAN_CONCURRENCY = 12;

class KBService {
  constructor(config, logger, sanitizeService, flagService, contentAccessService = new ContentAccessService(config, flagService)) {
    this.config = config;
    this.logger = logger;
    this.sanitizeService = sanitizeService;
    this.flagService = flagService;
    this.contentAccessService = contentAccessService;
    this.searchIndex = new Map();
    this.searchIndexReady = false;
    this.searchIndexDirty = true;
    this.searchIndexBuiltAt = null;
    this.searchIndexMutationQueue = Promise.resolve();
    this.searchTokenIndex = new Map();
    this.searchTokenIndexDirty = true;
  }

  async listTopics(authContext) {
    const nodes = await this.#navigationChildren(this.config.paths.kbRootAbsolute, "", authContext);
    return {
      ok: true,
      topics: nodes.map(({ label, path: nodePath }) => ({ label, path: nodePath })),
      solutionCount: nodes.reduce((count, node) => count + node.solutionCount, 0)
    };
  }

  async initializeSearchIndex() {
    try {
      await this.rebuildSearchIndex("startup");
    } catch (error) {
      this.logger.warn("Search index startup build failed", {
        event: "search_index_startup_error",
        error: error.message
      });
    }
  }

  markSearchIndexDirty(reason = "") {
    this.searchIndexDirty = true;
    this.#markSearchTokenIndexDirty();
    if (!reason) {
      return;
    }

    this.logger.info("Search index marked dirty", {
      event: "search_index_mark_dirty",
      reason
    });
  }

  markReadCacheDirty(reason = "manual") {
    const nodeEntries = 0;

    if (reason) {
      this.logger.info("Read cache cleared", {
        event: "read_cache_clear",
        reason
      });
    }

    return {
      ok: true,
      nodeEntries,
      topicsCached: false
    };
  }

  getReadCacheStatus() {
    return {
      ok: true,
      nodeEntries: 0,
      topicsCached: false,
      topicsExpiresAt: null
    };
  }

  clearSearchResultCache(reason = "manual") {

    if (reason) {
      this.logger.info("Search cache cleared", {
        event: "search_cache_clear",
        reason
      });
    }

    return {
      ok: true,
      cacheEntries: 0
    };
  }

  getSearchIndexStatus() {
    return {
      ok: true,
      ready: this.searchIndexReady,
      dirty: this.searchIndexDirty,
      solutions: this.searchIndex.size,
      builtAt: this.searchIndexBuiltAt,
      queryCacheEntries: 0
    };
  }

  async rebuildSearchIndex(reason = "manual") {
    return this.#runSearchIndexMutation(() => this.#rebuildSearchIndexUnlocked(reason));
  }

  async upsertSearchIndexPath(pathInput) {
    const normalizedPath = normalizeKbRelativePath(pathInput);
    if (!normalizedPath) {
      return { ok: false, message: "Path is required." };
    }

    return this.#runSearchIndexMutation(async () => {
      if (!this.searchIndexReady || this.searchIndexDirty) {
        await this.#rebuildSearchIndexUnlocked("upsert-before-ready");
      }

      const resolved = resolveKbPath(this.config.paths.kbRootAbsolute, normalizedPath);
      const stats = await fs.stat(resolved.absolute).catch(() => null);
      if (!stats || !stats.isDirectory()) {
        this.searchIndex.delete(normalizedPath);
        this.searchIndexBuiltAt = new Date().toISOString();
        this.#markSearchTokenIndexDirty();
        return { ok: true, updated: false, removed: true };
      }

      const entries = await fs.readdir(resolved.absolute, { withFileTypes: true }).catch(() => []);
      const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
      if (!fileNames.includes("solution.md")) {
        this.searchIndex.delete(normalizedPath);
        this.searchIndexBuiltAt = new Date().toISOString();
        this.#markSearchTokenIndexDirty();
        return { ok: true, updated: false, removed: true };
      }

      const label = path.basename(resolved.relative);
      const doc = await this.#buildSearchDoc(resolved.absolute, resolved.relative, label);
      if (!doc) {
        this.searchIndex.delete(normalizedPath);
        this.searchIndexBuiltAt = new Date().toISOString();
        this.#markSearchTokenIndexDirty();
        return { ok: true, updated: false, removed: true };
      }

      this.searchIndex.set(normalizedPath, doc);
      this.searchIndexBuiltAt = new Date().toISOString();
      this.searchIndexDirty = false;
      this.#markSearchTokenIndexDirty();
      return { ok: true, updated: true, removed: false };
    });
  }

  async removeSearchIndexPathPrefix(pathInput) {
    const normalizedPrefix = normalizeKbRelativePath(pathInput);
    if (!normalizedPrefix) {
      return { ok: false, message: "Path prefix is required." };
    }

    return this.#runSearchIndexMutation(async () => {
      if (!this.searchIndexReady || this.searchIndexDirty) {
        await this.#rebuildSearchIndexUnlocked("remove-prefix-before-ready");
      }

      let removed = 0;
      for (const key of Array.from(this.searchIndex.keys())) {
        if (key === normalizedPrefix || key.startsWith(`${normalizedPrefix}/`)) {
          this.searchIndex.delete(key);
          removed += 1;
        }
      }

      if (removed > 0) {
        this.searchIndexBuiltAt = new Date().toISOString();
        this.#markSearchTokenIndexDirty();
      }
      this.searchIndexDirty = false;
      return { ok: true, removed };
    });
  }

  async renameSearchIndexPathPrefix(oldPathInput, newPathInput) {
    const oldPrefix = normalizeKbRelativePath(oldPathInput);
    const newPrefix = normalizeKbRelativePath(newPathInput);
    if (!oldPrefix || !newPrefix || oldPrefix === newPrefix) {
      return { ok: true, moved: 0 };
    }

    return this.#runSearchIndexMutation(async () => {
      if (!this.searchIndexReady || this.searchIndexDirty) {
        await this.#rebuildSearchIndexUnlocked("rename-prefix-before-ready");
      }

      const updates = [];
      for (const [key, value] of this.searchIndex.entries()) {
        if (!(key === oldPrefix || key.startsWith(`${oldPrefix}/`))) {
          continue;
        }

        const suffix = key === oldPrefix ? "" : key.slice(oldPrefix.length + 1);
        const nextPath = normalizeKbRelativePath(suffix ? `${newPrefix}/${suffix}` : newPrefix);
        if (!nextPath) {
          continue;
        }

        updates.push({ from: key, to: nextPath, doc: value });
      }

      for (const update of updates) {
        this.searchIndex.delete(update.from);
      }

      for (const update of updates) {
        const nextLabel = path.basename(update.to);
        this.searchIndex.set(update.to, {
          ...update.doc,
          path: update.to,
          label: nextLabel,
          labelNormalized: normalizeSearchText(nextLabel),
          labelWords: tokenizeWords(nextLabel)
        });
      }

      if (updates.length > 0) {
        this.searchIndexBuiltAt = new Date().toISOString();
        this.#markSearchTokenIndexDirty();
      }
      this.searchIndexDirty = false;
      return { ok: true, moved: updates.length };
    });
  }

  async countSolutions(authContext) {
    return (await this.listTopics(authContext)).solutionCount;
  }

  async *readableSolutions(authContext, signal) {
    const topics = await this.#navigationChildren(this.config.paths.kbRootAbsolute, "", authContext, signal);
    function* solutions(nodes) {
      for (const node of nodes) {
        if (node.terminal) yield node;
        else yield* solutions(node.children);
      }
    }
    yield* solutions(topics);
  }

  async readNode(kbRelativePath, authContext = null) {
    try {
      const node = await this.#navigationNode(kbRelativePath, authContext);
      if (!node) return this.#missing();

      if (node.terminal) {
        const filename = path.join(node.absolute, "solution.md");
        const { bytes, recordId: articleId } = await fs.readRevision(filename);
        return {
          ok: true,
          type: "terminal",
          articleId,
          path: node.path,
          flags: node.flags.map(toPublicFlag),
          restricted: false,
          solutionHtml: this.sanitizeService.renderMarkdown(bytes.toString("utf8")),
          message: null
        };
      }

      const question = await fs.readFile(path.join(node.absolute, "question.txt"), "utf8");
      const archive = await missingAsNull(fs.readRevision(path.join(node.absolute, ARCHIVED_SOLUTION)));
      return {
        ok: true,
        type: "node",
        path: node.path,
        ...(archive ? { articleId: archive.recordId } : {}),
        question: question.trim(),
        answers: node.children.map(({ label, path: nodePath, terminal, flags }) =>
          ({ label, path: nodePath, terminal, flags: flags.map(toPublicFlag) }))
      };
    } catch (error) {
      this.logger.error("KB read node failed", {
        event: "kb_read_error",
        path: String(kbRelativePath || ""),
        error: error.message
      });
      return this.#missing();
    }
  }

  async #navigationEntry(nodePath, authContext) {
    const scope = await this.contentAccessService.folderAccess(nodePath, authContext);
    if (!scope) return null;
    const { absolute, relative, flags } = scope;
    const base = { label: path.basename(relative), path: relative, absolute, flags };
    const article = await this.contentAccessService.resolveLivePath(`${relative}/solution.md`);
    if (article && (await missingAsNull(fs.lstat(article.absolute)))?.isFile()) {
      return { ...base, terminal: true };
    }

    const question = await this.contentAccessService.resolveLivePath(`${relative}/question.txt`);
    if (!question || !(await missingAsNull(fs.lstat(question.absolute)))?.isFile()) return null;
    return { ...base, terminal: false };
  }

  async #navigationNode(nodePath, authContext, signal) {
    signal?.throwIfAborted();
    const node = await this.#navigationEntry(nodePath, authContext);
    if (!node) return null;
    if (node.terminal) return { ...node, solutionCount: 1 };

    const children = await this.#navigationChildren(node.absolute, node.path, authContext, signal);
    return {
      ...node, children,
      solutionCount: children.reduce((count, child) => count + child.solutionCount, 0)
    };
  }

  async #navigationChildren(absolute, parentPath, authContext, signal) {
    const children = [];
    for (const folder of await this.#listChildFolders(absolute)) {
      const childPath = parentPath ? `${parentPath}/${folder.name}` : folder.name;
      const node = await this.#navigationNode(childPath, authContext, signal);
      if (node) children.push(node);
    }
    return children.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  }

  async search(queryInput, options = {}, authContext = null) {
    const queryRaw = String(queryInput || "").trim();
    const queryNormalized = normalizeSearchText(queryRaw);
    const requestedPage = parsePositiveInt(options.page, 1);
    const requestedPageSize = parsePositiveInt(options.pageSize, SEARCH_PAGE_SIZE_DEFAULT);
    const pageSize = Math.min(SEARCH_PAGE_SIZE_MAX, Math.max(1, requestedPageSize));

    if (queryNormalized.length < SEARCH_MIN_QUERY_LENGTH) {
      return {
        ok: true,
        query: queryRaw,
        page: 1,
        pageSize,
        total: 0,
        totalPages: 0,
        hasPrevPage: false,
        hasNextPage: false,
        results: []
      };
    }

    try {
      await this.#ensureSearchIndex();
    } catch (error) {
      this.logger.warn("Search index unavailable; attempting rebuild fallback", {
        event: "search_index_rebuild_fallback",
        error: error.message
      });
      try {
        await this.rebuildSearchIndex("search-fallback");
      } catch (rebuildError) {
        this.logger.error("Search fallback rebuild failed", {
          event: "search_index_rebuild_failed",
          error: rebuildError.message
        });
        throw rebuildError;
      }
    }

    const queryTokens = tokenizeWords(queryNormalized);
    const candidateDocPaths = this.#collectCandidateDocPaths(queryNormalized, queryTokens);
    const allMatches = [];

    // Use the reader's live entry check. Descendants are only needed when
    // opening the topic, so no descendant data or counts enter the result.
    for (const folder of await this.#listChildFolders(this.config.paths.kbRootAbsolute)) {
      const rank = rankSearchHit({ label: folder.name, queryNormalized, queryTokens });
      if (!rank) continue;
      const topic = await this.#navigationEntry(folder.name, authContext);
      if (!topic || topic.terminal) continue;
      allMatches.push({
        path: topic.path,
        label: topic.label,
        type: "topic",
        snippet: "",
        highlightTerms: rank.highlightTerms,
        flags: [],
        _bucket: rank.bucket,
        _distance: rank.distance,
        _position: rank.position
      });
    }

    const docsToScan = candidateDocPaths && candidateDocPaths.size > 0
      ? Array.from(candidateDocPaths).map((candidatePath) => this.searchIndex.get(candidatePath)).filter(Boolean)
      : this.searchIndex.values();

    for (const indexedDoc of docsToScan) {
      // The index selects candidates only. Reusing a path or publishing while
      // index sync fails must not return a predecessor's retained body/snippet.
      const article = await this.contentAccessService.articleAccess(indexedDoc.path, authContext);
      if (!article) continue;
      const doc = await this.#buildSearchDoc(article.absolute, article.relative, path.basename(article.relative));
      const appliedFlags = article.flags;
      const rank = rankSearchHit({
        label: doc.label,
        solutionText: doc.solutionText,
        queryNormalized,
        queryTokens,
        labelNormalizedInput: doc.labelNormalized,
        labelWordsInput: doc.labelWords,
        textNormalizedInput: doc.textNormalized,
        textWordsInput: doc.textWords
      });

      if (!rank) {
        continue;
      }

      allMatches.push({
        path: doc.path,
        label: doc.label,
        type: "terminal",
        snippet: buildSnippet(doc.solutionText, rank.snippetTerm),
        highlightTerms: rank.highlightTerms,
        flags: appliedFlags.map(toPublicFlag),
        _bucket: rank.bucket,
        _distance: rank.distance,
        _position: rank.position
      });
    }

    allMatches.sort((a, b) => {
      if (a._bucket !== b._bucket) {
        return a._bucket - b._bucket;
      }
      if (a._distance !== b._distance) {
        return a._distance - b._distance;
      }
      if (a._position !== b._position) {
        return a._position - b._position;
      }
      const labelOrder = a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
      if (labelOrder || a.path === b.path) return labelOrder;
      return a.path < b.path ? -1 : 1;
    });

    const total = allMatches.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
    const page = totalPages === 0 ? 1 : Math.min(totalPages, Math.max(1, requestedPage));
    const startIndex = totalPages === 0 ? 0 : (page - 1) * pageSize;
    const pageItems = allMatches.slice(startIndex, startIndex + pageSize).map((entry) => ({
      path: entry.path,
      label: entry.label,
      type: entry.type,
      snippet: entry.snippet,
      highlightTerms: entry.highlightTerms,
      flags: entry.flags
    }));

    const response = {
      ok: true,
      query: queryRaw,
      page,
      pageSize,
      total,
      totalPages,
      hasPrevPage: totalPages > 0 && page > 1,
      hasNextPage: totalPages > 0 && page < totalPages,
      results: pageItems
    };

    return response;
  }

  async #ensureSearchIndex() {
    if (this.searchIndexReady && !this.searchIndexDirty) {
      return;
    }

    await this.rebuildSearchIndex(this.searchIndexReady ? "dirty-rebuild" : "initial-build");
  }

  async #rebuildSearchIndexUnlocked(reason = "manual") {
    const docs = [];
    await this.#scanDirectoryForSearch(this.config.paths.kbRootAbsolute, "", docs);

    const nextIndex = new Map();
    for (const doc of docs) {
      nextIndex.set(doc.path, doc);
    }

    this.searchIndex = nextIndex;
    this.searchIndexReady = true;
    this.searchIndexDirty = false;
    this.searchIndexBuiltAt = new Date().toISOString();
    this.#markSearchTokenIndexDirty();

    this.logger.info("Search index rebuilt", {
      event: "search_index_rebuild",
      reason,
      solutions: this.searchIndex.size,
      builtAt: this.searchIndexBuiltAt
    });

    return {
      ok: true,
      reason,
      solutions: this.searchIndex.size,
      builtAt: this.searchIndexBuiltAt
    };
  }

  #runSearchIndexMutation(action) {
    const run = this.searchIndexMutationQueue.then(() => action(), () => action());
    this.searchIndexMutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  #markSearchTokenIndexDirty() {
    this.searchTokenIndexDirty = true;
    if (this.searchTokenIndex.size > 0) {
      this.searchTokenIndex.clear();
    }
  }

  #ensureSearchTokenIndex() {
    if (!this.searchTokenIndexDirty) {
      return;
    }

    this.#rebuildSearchTokenIndex();
  }

  #rebuildSearchTokenIndex() {
    const nextTokenIndex = new Map();

    for (const [docPath, doc] of this.searchIndex.entries()) {
      const labelTokens = Array.isArray(doc.labelWords) ? doc.labelWords : [];
      const textTokens = Array.isArray(doc.textWords)
        ? doc.textWords.slice(0, SEARCH_TOKEN_INDEX_TEXT_LIMIT)
        : [];
      const allTokens = [...labelTokens, ...textTokens];

      for (const token of allTokens) {
        const normalizedToken = String(token || "").trim().toLowerCase();
        if (!normalizedToken || normalizedToken.length < SEARCH_MIN_QUERY_LENGTH) {
          continue;
        }

        if (!nextTokenIndex.has(normalizedToken)) {
          nextTokenIndex.set(normalizedToken, new Set());
        }
        nextTokenIndex.get(normalizedToken).add(docPath);
      }
    }

    this.searchTokenIndex = nextTokenIndex;
    this.searchTokenIndexDirty = false;
  }

  #collectCandidateDocPaths(queryNormalized, queryTokens) {
    this.#ensureSearchTokenIndex();

    const tokens = Array.isArray(queryTokens)
      ? queryTokens.map((token) => String(token || "").trim().toLowerCase()).filter(Boolean)
      : [];

    if (!tokens.length || this.searchTokenIndex.size === 0) {
      return null;
    }

    const candidateSet = new Set();
    for (const token of tokens) {
      const postings = this.searchTokenIndex.get(token);
      if (!postings || postings.size === 0) {
        continue;
      }
      for (const docPath of postings) {
        candidateSet.add(docPath);
      }
    }

    for (const [docPath, doc] of this.searchIndex.entries()) {
      const labelNormalized = String(doc && doc.labelNormalized ? doc.labelNormalized : "").trim().toLowerCase();
      if (!labelNormalized) {
        continue;
      }

      if (labelNormalized.includes(queryNormalized)) {
        candidateSet.add(docPath);
        continue;
      }

      const labelWords = Array.isArray(doc && doc.labelWords) ? doc.labelWords : [];
      if (!labelWords.length) {
        continue;
      }

      const fuzzyName = findBestFuzzyMatch(tokens, labelWords);
      if (fuzzyName) {
        candidateSet.add(docPath);
      }
    }

    if (candidateSet.size === 0 || candidateSet.size >= this.searchIndex.size) {
      return null;
    }

    return candidateSet;
  }

  async #scanDirectoryForSearch(absoluteFolderPath, relativeFolderPath, docs) {
    const entries = await fs.readdir(absoluteFolderPath, { withFileTypes: true }).catch(() => []);
    const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);

    if (relativeFolderPath && fileNames.includes("solution.md")) {
      const label = path.basename(relativeFolderPath);
      const doc = await this.#buildSearchDoc(absoluteFolderPath, relativeFolderPath, label);
      if (doc) {
        docs.push(doc);
      }
    }

    const childDirs = entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !entry.name.startsWith("."))
      .filter((entry) => !(entry.name === "_trash" && !relativeFolderPath));

    await mapWithConcurrency(
      childDirs,
      SEARCH_SCAN_CONCURRENCY,
      async (entry) => {
        const childAbsolute = path.join(absoluteFolderPath, entry.name);
        const childRelative = relativeFolderPath ? `${relativeFolderPath}/${entry.name}` : entry.name;
        await this.#scanDirectoryForSearch(childAbsolute, childRelative, docs);
      }
    );
  }

  async #buildSearchDoc(absoluteFolderPath, relativeFolderPath, label) {
    const solutionPath = path.join(absoluteFolderPath, "solution.md");
    const markdown = await fs.readFile(solutionPath, "utf8").catch(() => "");
    const safeHtml = this.sanitizeService.renderMarkdown(markdown);
    const solutionText = htmlToSearchText(safeHtml);

    const labelValue = String(label || path.basename(relativeFolderPath) || "");
    const labelNormalized = normalizeSearchText(labelValue);

    return {
      path: relativeFolderPath,
      label: labelValue,
      labelNormalized,
      labelWords: tokenizeWords(labelNormalized),
      textNormalized: normalizeSearchText(solutionText),
      textWords: tokenizeWords(solutionText, SEARCH_MAX_TEXT_TOKENS),
      solutionText
    };
  }

  async #listChildFolders(absoluteFolderPath) {
    const entries = await fs.readdir(absoluteFolderPath, { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isDirectory());
  }

  #missing() {
    return {
      ok: true,
      type: "missing",
      message: "No solution available."
    };
  }
}

function rankSearchHit({
  label,
  solutionText,
  queryNormalized,
  queryTokens,
  labelNormalizedInput = "",
  labelWordsInput = null,
  textNormalizedInput = "",
  textWordsInput = null
}) {
  const labelText = String(label || "").trim();
  const labelNormalized = labelNormalizedInput || normalizeSearchText(labelText);
  const textNormalized = textNormalizedInput || normalizeSearchText(solutionText);
  const labelWords = Array.isArray(labelWordsInput) ? labelWordsInput : tokenizeWords(labelNormalized);
  const textWords = Array.isArray(textWordsInput) ? textWordsInput : tokenizeWords(textNormalized, SEARCH_MAX_TEXT_TOKENS);

  if (!labelNormalized && !textNormalized) {
    return null;
  }

  if (labelNormalized === queryNormalized) {
    return {
      bucket: 0,
      distance: 0,
      position: 0,
      snippetTerm: queryNormalized,
      highlightTerms: limitTerms([queryNormalized])
    };
  }

  const nameContainsIndex = labelNormalized.indexOf(queryNormalized);
  if (nameContainsIndex >= 0) {
    return {
      bucket: 1,
      distance: 0,
      position: nameContainsIndex,
      snippetTerm: queryNormalized,
      highlightTerms: limitTerms([queryNormalized])
    };
  }

  const fuzzyName = findBestFuzzyMatch(queryTokens, labelWords);
  if (fuzzyName) {
    return {
      bucket: 1,
      distance: fuzzyName.distance,
      position: labelNormalized.indexOf(fuzzyName.word),
      snippetTerm: fuzzyName.word,
      highlightTerms: limitTerms([fuzzyName.word])
    };
  }

  const textContainsIndex = textNormalized.indexOf(queryNormalized);
  if (textContainsIndex >= 0) {
    return {
      bucket: 2,
      distance: 0,
      position: textContainsIndex,
      snippetTerm: queryNormalized,
      highlightTerms: limitTerms([queryNormalized])
    };
  }

  const directTokenMatch = findBestTokenPresence(queryTokens, textWords);
  if (directTokenMatch) {
    return {
      bucket: 2,
      distance: 0,
      position: textNormalized.indexOf(directTokenMatch.word),
      snippetTerm: directTokenMatch.word,
      highlightTerms: limitTerms([directTokenMatch.word])
    };
  }

  const fuzzyText = findBestFuzzyMatch(queryTokens, textWords);
  if (fuzzyText) {
    return {
      bucket: 2,
      distance: fuzzyText.distance,
      position: textNormalized.indexOf(fuzzyText.word),
      snippetTerm: fuzzyText.word,
      highlightTerms: limitTerms([fuzzyText.word])
    };
  }

  return null;
}

function findBestTokenPresence(queryTokens, candidateWords) {
  const candidates = new Set(candidateWords);
  for (const token of queryTokens) {
    if (candidates.has(token)) {
      return { word: token };
    }
  }
  return null;
}

function findBestFuzzyMatch(queryTokens, candidateWords) {
  if (!queryTokens.length || !candidateWords.length) {
    return null;
  }

  let best = null;
  for (const token of queryTokens) {
    if (!token || token.length < SEARCH_MIN_QUERY_LENGTH) {
      continue;
    }

    const tolerance = typoTolerance(token);
    for (const word of candidateWords) {
      if (!word || Math.abs(word.length - token.length) > tolerance) {
        continue;
      }
      const distance = levenshteinDistance(token, word, tolerance);
      if (distance > tolerance) {
        continue;
      }
      if (!best || distance < best.distance || (distance === best.distance && word.length < best.word.length)) {
        best = { token, word, distance };
      }
    }
  }

  return best;
}

function typoTolerance(token) {
  if (token.length <= 4) {
    return 1;
  }
  if (token.length <= 10) {
    return 2;
  }
  return 3;
}

function levenshteinDistance(a, b, maxDistance) {
  if (a === b) {
    return 0;
  }
  if (!a.length) {
    return b.length;
  }
  if (!b.length) {
    return a.length;
  }

  const rows = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) {
    rows[j] = j;
  }

  for (let i = 1; i <= a.length; i += 1) {
    let previous = i - 1;
    rows[0] = i;
    let smallestInRow = rows[0];

    for (let j = 1; j <= b.length; j += 1) {
      const current = rows[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[j] = Math.min(
        rows[j] + 1,
        rows[j - 1] + 1,
        previous + cost
      );
      previous = current;
      if (rows[j] < smallestInRow) {
        smallestInRow = rows[j];
      }
    }

    if (smallestInRow > maxDistance) {
      return maxDistance + 1;
    }
  }

  return rows[b.length];
}

function buildSnippet(solutionText, term) {
  const value = String(solutionText || "").trim();
  if (!value) {
    return "";
  }

  const lowerValue = value.toLowerCase();
  const searchTerm = String(term || "").toLowerCase().trim();
  let index = -1;
  if (searchTerm) {
    index = lowerValue.indexOf(searchTerm);
  }

  if (index < 0) {
    const fallback = value.slice(0, SEARCH_SNIPPET_RADIUS * 2).trim();
    return fallback.length < value.length ? `${fallback}...` : fallback;
  }

  const start = Math.max(0, index - SEARCH_SNIPPET_RADIUS);
  const end = Math.min(value.length, index + searchTerm.length + SEARCH_SNIPPET_RADIUS);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < value.length ? "..." : "";
  return `${prefix}${value.slice(start, end).trim()}${suffix}`;
}

function htmlToSearchText(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#039;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeSearchText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeWords(value, limit = 400) {
  const normalized = normalizeSearchText(value);
  if (!normalized) {
    return [];
  }

  const matches = normalized.match(/[a-z0-9]+/g) || [];
  if (matches.length <= limit) {
    return matches;
  }
  return matches.slice(0, limit);
}

async function mapWithConcurrency(itemsInput, concurrencyInput, mapper) {
  const items = Array.isArray(itemsInput) ? itemsInput : [];
  if (!items.length) {
    return [];
  }

  const worker = typeof mapper === "function" ? mapper : async (value) => value;
  const concurrency = Math.max(1, Math.min(Number(concurrencyInput) || 1, items.length));
  const results = new Array(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }

      results[index] = await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

function parsePositiveInt(value, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 1) {
    return fallback;
  }
  return Math.floor(numeric);
}

function limitTerms(terms) {
  const unique = [];
  for (const value of terms) {
    const candidate = String(value || "").trim().toLowerCase();
    if (!candidate) {
      continue;
    }
    if (!unique.includes(candidate)) {
      unique.push(candidate);
    }
    if (unique.length >= 6) {
      break;
    }
  }
  return unique;
}

function toPublicFlag(flag) {
  return {
    name: flag.name,
    message: flag.message,
    colorClass: flag.colorClass,
    backgroundColor: flag.backgroundColor || "",
    iconClass: flag.iconClass || "",
    id: flag.id
  };
}

module.exports = {
  KBService
};

