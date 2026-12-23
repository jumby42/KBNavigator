import { apiRequest, authState, currentUserHasPermission } from "./session.mjs";
import { flagColorMeta, flagIconHtml, flagTextHtml, optionSelectorFlags } from "./settings.mjs";
import { escapeHtml, modals } from "./ui.mjs";

const els = {
  navSearchForm: document.getElementById("navSearchForm"),
  navSearchInput: document.getElementById("navSearchInput"),
  navSearchResults: document.getElementById("navSearchResults"),
  setupSection: document.getElementById("setupSection"),
  steps: document.getElementById("steps"),
  solutionPane: document.getElementById("solutionPane"),
  breadcrumbs: document.getElementById("breadcrumbs"),
  landingSection: document.getElementById("landingSection"),
  troubleshooterFlow: document.getElementById("troubleshooterFlow"),
  landingTitle: document.getElementById("landingTitle"),
  landingSubtitle: document.getElementById("landingSubtitle"),
  landingPrimaryBtn: document.getElementById("landingPrimaryBtn"),
  landingTopicCount: document.getElementById("landingTopicCount"),
  landingTopicsList: document.getElementById("landingTopicsList")
};

const SEARCH_MIN_QUERY_LENGTH = 2;

const SEARCH_DEBOUNCE_MS = 400;

const SEARCH_PAGE_SIZE = 25;

const readerState = {
  topics: [],
  steps: [],
  selectedPaths: [],
  terminal: null,
  requestId: 0,
  navigation: null,
  topicsRequest: 0
};

const searchState = {
  query: "",
  page: 1,
  pageSize: SEARCH_PAGE_SIZE,
  total: 0,
  totalPages: 0,
  results: [],
  loading: false,
  open: false,
  error: "",
  debounceTimer: null,
  requestToken: 0,
  request: null
};

const landingState = {
  dismissed: false,
  solutionCount: 0
};

function handleRequiredAuthGate() {
  if (authState.authMode !== "required" || authState.auth) {
    return false;
  }

  readerState.topics = [];
  readerState.requestId += 1;
  readerState.navigation?.abort();
  readerState.selectedPaths = [];
  readerState.steps = [{ question: "Login required", options: [], selectedPath: null }];
  landingState.dismissed = false;
  resetSearchState();
  readerState.terminal = null;
  renderSteps();
  renderBreadcrumbs();
  renderLanding();
  updateLandingVisibility();
  els.solutionPane.className = "text-secondary";
  els.solutionPane.textContent = "Please log in to use the troubleshooter.";

  return true;
}

function syncNavSearchAvailability() {
  if (!els.navSearchInput) {
    return;
  }

  const setupVisible = els.setupSection && !els.setupSection.classList.contains("d-none");
  const authBlocked = authState.authMode === "required" && !authState.auth;
  const disabled = authState.startupMode !== "app" || setupVisible || authBlocked;

  els.navSearchInput.disabled = disabled;
  if (setupVisible) {
    els.navSearchInput.placeholder = "Search available after setup";
  } else if (authBlocked) {
    els.navSearchInput.placeholder = "Log in to search";
  } else {
    els.navSearchInput.placeholder = "Search topics and solutions";
  }

  if (disabled) {
    resetSearchState();
  }
}

function resetSearchState(options = {}) {
  const keepQuery = Boolean(options.keepQuery);

  if (searchState.debounceTimer) {
    window.clearTimeout(searchState.debounceTimer);
    searchState.debounceTimer = null;
  }

  searchState.requestToken += 1;
  searchState.request?.abort();
  searchState.loading = false;
  searchState.open = false;
  searchState.error = "";
  searchState.page = 1;
  searchState.total = 0;
  searchState.totalPages = 0;
  searchState.results = [];

  if (!keepQuery) {
    searchState.query = "";
    if (els.navSearchInput) {
      els.navSearchInput.value = "";
    }
  }

  renderNavSearchResults();
}

function closeSearchResults() {
  if (!searchState.open) {
    return;
  }

  searchState.requestToken += 1;
  searchState.request?.abort();
  window.clearTimeout(searchState.debounceTimer);
  searchState.debounceTimer = null;
  searchState.loading = false;
  searchState.open = false;
  renderNavSearchResults();
}

function onNavSearchSubmit(event) {
  event.preventDefault();
  if (!els.navSearchInput) {
    return;
  }

  searchState.query = String(els.navSearchInput.value || "").trim();
  if (normalizeSearchQuery(searchState.query).length < SEARCH_MIN_QUERY_LENGTH) {
    searchState.open = true;
    renderNavSearchResults();
    return;
  }

  if (searchState.debounceTimer) {
    window.clearTimeout(searchState.debounceTimer);
    searchState.debounceTimer = null;
  }

  void performNavSearch(1);
}

function onNavSearchInputChanged(event) {
  searchState.requestToken += 1;
  searchState.request?.abort();
  searchState.results = [];
  searchState.query = String(event.target && event.target.value ? event.target.value : "").trim();
  searchState.page = 1;
  searchState.error = "";

  if (searchState.debounceTimer) {
    window.clearTimeout(searchState.debounceTimer);
    searchState.debounceTimer = null;
  }

  const normalized = normalizeSearchQuery(searchState.query);
  if (!searchState.query) {
    resetSearchState({ keepQuery: true });
    return;
  }

  searchState.open = true;

  if (normalized.length < SEARCH_MIN_QUERY_LENGTH) {
    searchState.loading = false;
    searchState.results = [];
    searchState.total = 0;
    searchState.totalPages = 0;
    renderNavSearchResults();
    return;
  }

  searchState.loading = true;
  renderNavSearchResults();

  searchState.debounceTimer = window.setTimeout(() => {
    searchState.debounceTimer = null;
    void performNavSearch(1);
  }, SEARCH_DEBOUNCE_MS);
}

function onNavSearchInputFocused() {
  const query = String(searchState.query || "").trim();
  if (searchState.open || !query || normalizeSearchQuery(query).length < SEARCH_MIN_QUERY_LENGTH) {
    return;
  }

  void performNavSearch(searchState.page);
}

function onGlobalClickForSearchDismiss(event) {
  if (!searchState.open) {
    return;
  }

  const clickPath = event.composedPath();
  if (clickPath.includes(els.navSearchForm) || clickPath.includes(els.navSearchResults)) return;
  closeSearchResults();
}

function onGlobalKeydownForSearchDismiss(event) {
  if (event.key !== "Escape" || !searchState.open) return;

  if (els.navSearchResults?.contains(document.activeElement)) {
    event.preventDefault();
    els.navSearchInput?.focus();
  } else if (document.activeElement === els.navSearchInput) {
    event.preventDefault();
  }
  closeSearchResults();
}

function onNavSearchInputKeydown(event) {
  if (event.key !== "ArrowDown") {
    return;
  }

  const firstItem = els.navSearchResults ? els.navSearchResults.querySelector(".kbn-search-item") : null;
  if (!(firstItem instanceof HTMLElement)) {
    return;
  }

  event.preventDefault();
  firstItem.focus();
}

function onNavSearchResultsKeydown(event) {
  if (!els.navSearchResults) {
    return;
  }

  const items = Array.from(els.navSearchResults.querySelectorAll(".kbn-search-item"));
  if (!items.length) return;

  const currentIndex = items.indexOf(document.activeElement);

  if (event.key === "ArrowDown") {
    event.preventDefault();
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    items[nextIndex].focus();
    return;
  }

  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (currentIndex <= 0) {
      if (els.navSearchInput) {
        els.navSearchInput.focus();
      }
      return;
    }
    items[currentIndex - 1].focus();
  }
}

async function performNavSearch(page, { focusResults = false } = {}) {
  const query = String(searchState.query || "").trim();
  const normalized = normalizeSearchQuery(query);

  if (!query || normalized.length < SEARCH_MIN_QUERY_LENGTH) {
    searchState.loading = false;
    renderNavSearchResults();
    return;
  }

  const nextPage = parseSearchPage(page, 1);
  const requestToken = searchState.requestToken + 1;
  searchState.requestToken = requestToken;
  searchState.page = nextPage;
  searchState.loading = true;
  searchState.error = "";
  searchState.open = true;
  renderNavSearchResults();

  searchState.request?.abort();
  const request = new AbortController();
  searchState.request = request;
  const result = await apiRequest(`/api/search?q=${encodeURIComponent(query)}&page=${nextPage}&pageSize=${SEARCH_PAGE_SIZE}`, {
    signal: request.signal
  });

  if (requestToken !== searchState.requestToken || result.aborted) {
    return;
  }

  if (!result.ok) {
    if (result._status === 401) {
      handleRequiredAuthGate();
      return;
    }
    searchState.results = [];
    searchState.total = 0;
    searchState.totalPages = 0;
    searchState.error = result.message || "Search failed.";
  } else {
    searchState.page = parseSearchPage(result.page, nextPage);
    searchState.pageSize = parseSearchPage(result.pageSize, SEARCH_PAGE_SIZE);
    searchState.total = Number.isFinite(Number(result.total)) ? Number(result.total) : 0;
    searchState.totalPages = searchState.total > 0 ? parseSearchPage(result.totalPages, 1) : 0;
    searchState.results = Array.isArray(result.results) ? result.results : [];
  }

  searchState.loading = false;
  renderNavSearchResults();
  if (focusResults && document.activeElement === document.body) {
    (els.navSearchResults.querySelector("button:not(:disabled)") || els.navSearchInput)?.focus();
  }
}

function renderNavSearchResults() {
  if (!els.navSearchResults) {
    return;
  }

  els.navSearchResults.innerHTML = "";
  els.navSearchResults.setAttribute("aria-busy", searchState.loading ? "true" : "false");

  const query = String(searchState.query || "").trim();
  if (!searchState.open || !query) {
    els.navSearchResults.classList.add("d-none");
    return;
  }

  const normalized = normalizeSearchQuery(query);
  if (normalized.length < SEARCH_MIN_QUERY_LENGTH) {
    appendSearchStatus(`Type at least ${SEARCH_MIN_QUERY_LENGTH} characters.`);
    els.navSearchResults.classList.remove("d-none");
    return;
  }

  if (searchState.loading) {
    appendSearchStatus("Searching...");
    els.navSearchResults.classList.remove("d-none");
    return;
  }

  if (searchState.error) {
    appendSearchStatus(searchState.error, "text-danger");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn btn-outline-primary btn-sm mx-2";
    retry.textContent = "Retry search";
    retry.addEventListener("click", () => performNavSearch(searchState.page, { focusResults: true }));
    els.navSearchResults.append(retry);
    els.navSearchResults.classList.remove("d-none");
    return;
  }

  if (!searchState.results.length) {
    appendSearchStatus("No matching topics or solutions found.");
    els.navSearchResults.classList.remove("d-none");
    return;
  }

  for (const result of searchState.results) {
    els.navSearchResults.append(buildSearchResultItem(result));
  }

  if (searchState.totalPages > 1) {
    els.navSearchResults.append(buildSearchPagination());
  }

  els.navSearchResults.classList.remove("d-none");
}

function appendSearchStatus(message, className = "") {
  const status = document.createElement("div");
  status.className = `kbn-search-status${className ? ` ${className}` : ""}`;
  status.textContent = message;
  els.navSearchResults.append(status);
}

function buildSearchResultItem(result) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "kbn-search-item";

  const pathValue = String(result && result.path ? result.path : "");
  item.dataset.searchPath = pathValue;

  const fallbackLabel = pathValue.split("/").filter(Boolean).pop() || "(Untitled)";
  const label = String(result && result.label ? result.label : fallbackLabel);
  const isTopic = result.type === "topic";
  const type = isTopic ? "Topic" : "Solution";
  const parentPath = pathValue.split("/").slice(0, -1).join(" / ");
  item.setAttribute("aria-label", `Open ${type.toLowerCase()} ${label}${parentPath ? ` in ${parentPath}` : ""}`);
  const snippetText = String(result && result.snippet ? result.snippet : "").trim();
  const terms = Array.isArray(result && result.highlightTerms) ? result.highlightTerms : [];

  const titleRow = document.createElement("div");
  titleRow.className = "kbn-search-title-row";

  const decorators = optionSelectorFlags({
    terminal: !isTopic,
    restricted: false,
    flags: Array.isArray(result && result.flags) ? result.flags : []
  });

  if (decorators.length) {
    const iconWrap = document.createElement("span");
    iconWrap.className = "kbn-search-flag-icons";
    decorators.slice(0, 3).forEach((decorator) => {
      const icon = document.createElement("i");
      icon.className = `bi ${decorator.iconClass}`;
      icon.setAttribute("aria-hidden", "true");

      const chip = document.createElement("span");
      const colorMeta = flagColorMeta(decorator.colorClass || "", "", decorator.backgroundColor || "");
      if (colorMeta.className) {
        chip.classList.add(colorMeta.className);
      }
      if (colorMeta.needsChip) {
        chip.classList.add("kbn-flag-chip");
      }
      if (colorMeta.styleColor) {
        chip.style.color = colorMeta.styleColor;
      }
      if (colorMeta.needsChip && colorMeta.chipBackground) {
        chip.style.backgroundColor = colorMeta.chipBackground;
      }
      chip.append(icon);
      iconWrap.append(chip);
    });
    appendFlagScreenReaderText(iconWrap, decorators);
    titleRow.append(iconWrap);
  }

  const title = document.createElement("div");
  title.className = "kbn-search-title";
  title.innerHTML = highlightSearchText(label, terms);
  titleRow.append(title);
  item.append(titleRow);

  const context = document.createElement("div");
  context.className = "kbn-search-path";
  context.textContent = parentPath ? `${type} · ${parentPath}` : type;
  item.append(context);

  if (snippetText) {
    const snippet = document.createElement("div");
    snippet.className = "kbn-search-snippet";
    snippet.innerHTML = highlightSearchText(snippetText, terms);
    item.append(snippet);
  }

  return item;
}

function buildSearchPagination() {
  const wrapper = document.createElement("div");
  wrapper.className = "kbn-search-pagination";

  const previousBtn = document.createElement("button");
  previousBtn.type = "button";
  previousBtn.className = "btn btn-sm btn-outline-secondary";
  previousBtn.textContent = "Previous";
  previousBtn.dataset.searchPage = String(Math.max(1, searchState.page - 1));
  previousBtn.disabled = searchState.page <= 1;

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "btn btn-sm btn-outline-secondary";
  nextBtn.textContent = "Next";
  nextBtn.dataset.searchPage = String(Math.min(searchState.totalPages, searchState.page + 1));
  nextBtn.disabled = searchState.page >= searchState.totalPages;

  const meta = document.createElement("div");
  meta.className = "small text-secondary";
  const plural = searchState.total === 1 ? "" : "s";
  meta.textContent = `Page ${searchState.page} of ${searchState.totalPages} - ${searchState.total} result${plural}`;

  wrapper.append(previousBtn, meta, nextBtn);
  return wrapper;
}

function onNavSearchResultsClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }

  const pageBtn = target.closest("button[data-search-page]");
  if (pageBtn) {
    if (pageBtn.disabled) {
      return;
    }
    const nextPage = parseSearchPage(pageBtn.dataset.searchPage, searchState.page);
    if (nextPage !== searchState.page) {
      void performNavSearch(nextPage, { focusResults: true });
    }
    return;
  }

  const item = target.closest("button[data-search-path]");
  if (!item) {
    return;
  }

  const pathValue = String(item.dataset.searchPath || "").trim();
  if (!pathValue) {
    return;
  }

  void openPathFromSearch(pathValue);
}

async function openPathFromSearch(pathValue) {
  readerState.selectedPaths = selectionsFromPath(pathValue);
  landingState.dismissed = true;
  closeSearchResults();
  await rebuildFlow({ pushHistory: true, replaceHistory: false, fromSearch: true });
}

function normalizeSearchQuery(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSearchPage(value, fallback = 1) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 1) {
    return fallback;
  }
  return Math.floor(numeric);
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightSearchText(value, terms) {
  let output = escapeHtml(value || "");
  const normalizedTerms = Array.isArray(terms)
    ? terms
      .map((term) => String(term || "").trim())
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
    : [];

  for (const term of normalizedTerms) {
    const pattern = new RegExp(`(${escapeRegExp(term)})`, "ig");
    output = output.replace(pattern, '<mark class="kbn-search-mark">$1</mark>');
  }

  return output;
}

function onLandingPrimaryClicked() {
  const action = els.landingPrimaryBtn && els.landingPrimaryBtn.dataset
    ? String(els.landingPrimaryBtn.dataset.action || "")
    : "";
  void runLandingAction(action || "start");
}

function onLandingTopicsClick(event) {
  const target = event && event.target instanceof Element ? event.target : null;
  if (!target) {
    return;
  }

  const topicButton = target.closest("button[data-topic-path]");
  if (!topicButton) {
    return;
  }

  const topicPath = String(topicButton.dataset.topicPath || "").trim();
  if (!topicPath) {
    return;
  }

  void openPathFromLanding(topicPath);
}

async function runLandingAction(actionInput) {
  const action = String(actionInput || "").trim().toLowerCase();

  if (action === "login") {
    modals.login.show();
    return;
  }

  if (action === "start") {
    if (authState.authMode === "required" && !authState.auth) {
      modals.login.show();
      return;
    }

    landingState.dismissed = true;
    updateLandingVisibility();
    focusFirstStepToggle();
  }
}

async function openPathFromLanding(topicPath) {
  const normalized = String(topicPath || "").trim();
  if (!normalized) {
    return;
  }

  landingState.dismissed = true;
  readerState.selectedPaths = [normalized];
  await rebuildFlow({ pushHistory: true, replaceHistory: false });
}

function focusFirstStepToggle() {
  const firstToggle = els.steps ? els.steps.querySelector(".kbn-step-toggle") : null;
  if (!(firstToggle instanceof HTMLElement)) {
    return false;
  }

  firstToggle.focus();
  firstToggle.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}

function shouldShowLanding() {
  return !landingState.dismissed && readerState.selectedPaths.length === 0;
}

function updateLandingVisibility() {
  const showLanding = shouldShowLanding();

  if (els.landingSection) {
    els.landingSection.classList.toggle("d-none", !showLanding);
  }
  if (els.troubleshooterFlow) {
    els.troubleshooterFlow.classList.toggle("d-none", showLanding);
  }

  if (showLanding) {
    renderLanding();
  }
}

function renderLanding() {
  if (!els.landingSection) {
    return;
  }

  const authRequired = authState.authMode === "required";
  const isLoggedIn = Boolean(authState.auth);
  const canBrowseTopics = !authRequired || isLoggedIn;
  const solutionCount = Number.isFinite(Number(landingState.solutionCount))
    ? Math.max(0, Math.floor(Number(landingState.solutionCount)))
    : 0;

  if (els.landingTopicCount) {
    document.getElementById("landingSolutionCountCard")?.classList.toggle("d-none", !canBrowseTopics);
    els.landingTopicCount.textContent = String(solutionCount);
  }

  let title = "Welcome to KB Navigator";
  let subtitle = "Find and resolve common IT issues with a guided path.";
  let primary = { label: "Start Troubleshooting", action: "start", className: "btn btn-primary", hidden: false };

  if (authRequired && !isLoggedIn) {
    title = "Sign in to access your troubleshooting knowledgebase";
    subtitle = "Authentication is required before topics and solutions can be viewed.";
  } else if (isLoggedIn) {
    title = "Resolve IT issues faster with guided troubleshooting";
    subtitle = "Pick a topic, follow each decision point, and land on a targeted solution.";
    primary.hidden = !readerState.topics.length;
  }

  if (els.landingTitle) {
    els.landingTitle.textContent = title;
  }
  if (els.landingSubtitle) {
    els.landingSubtitle.textContent = subtitle;
  }

  configureLandingButton(els.landingPrimaryBtn, primary);
  renderLandingTopics(canBrowseTopics);
}

function configureLandingButton(button, options) {
  if (!button) {
    return;
  }

  const config = options || {};
  const hidden = Boolean(config.hidden);
  button.className = config.className || "btn btn-outline-secondary";
  button.textContent = String(config.label || "");
  button.dataset.action = String(config.action || "");
  button.classList.toggle("d-none", hidden);
}

function renderLandingTopics(canBrowseTopics) {
  if (!els.landingTopicsList) {
    return;
  }

  els.landingTopicsList.innerHTML = "";
  const topics = Array.isArray(readerState.topics) ? readerState.topics.slice(0, 8) : [];
  document.getElementById("landingExample").classList.toggle("d-none", !canBrowseTopics || topics.length > 0);

  if (!canBrowseTopics) {
    const helper = document.createElement("div");
    helper.className = "small text-secondary";
    helper.textContent = "Log in to view available topics.";
    els.landingTopicsList.append(helper);
    return;
  }

  if (!topics.length) {
    const helper = document.createElement("div");
    helper.className = "small text-secondary";
    helper.textContent = currentUserHasPermission("content.manage")
      ? "No topics are available to you. Open Edit to start a topic or review changes in your scope."
      : "No topics are available to you. Ask your administrator which topics you can use.";
    els.landingTopicsList.append(helper);
    return;
  }

  topics.forEach((topic) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-outline-secondary btn-sm text-start";
    button.dataset.topicPath = String(topic.path || "");
    button.innerHTML = `<i class="bi bi-folder2-open me-2" aria-hidden="true"></i>${escapeHtml(String(topic.label || topic.path || "(Untitled)"))}`;
    els.landingTopicsList.append(button);
  });
}

async function loadTopics({ signal } = {}) {
  const request = ++readerState.topicsRequest;
  const topicsResult = await apiRequest("/api/topics", { signal });
  if (request !== readerState.topicsRequest || topicsResult.aborted) return false;
  if (!topicsResult.ok && topicsResult._status === 401) {
    readerState.topics = [];
    landingState.solutionCount = 0;
    handleRequiredAuthGate();
    return;
  }

  readerState.topics = topicsResult.ok ? topicsResult.topics || [] : [];
  landingState.solutionCount = topicsResult.ok ? topicsResult.solutionCount : 0;
  return topicsResult.ok;
}

function beginNavigation() {
  readerState.navigation?.abort();
  readerState.navigation = new AbortController();
  const signal = readerState.navigation.signal;
  const request = ++readerState.requestId;
  readerState.terminal = null;
  els.solutionPane.className = "text-secondary";
  els.solutionPane.textContent = "Loading…";
  return { signal, isCurrent: () => request === readerState.requestId && !signal.aborted };
}

async function rebuildFlow({ pushHistory, replaceHistory, fromSearch = false }) {
  const { signal, isCurrent } = beginNavigation();
  const selections = [...readerState.selectedPaths];
  // A search hit can be newer than the topic picker from page startup.
  const topicsReady = !fromSearch || await loadTopics({ signal });
  if (!isCurrent()) return;
  const steps = [{ question: "Select a topic", options: readerState.topics, selectedPath: null }];
  const validSelections = [];
  let terminal = null;
  let article;
  let failed = !topicsReady;
  let failureMessage = failed ? "Unable to load topics. Try again." : "";

  for (let i = 0; !failed && i < selections.length; i += 1) {
    const selectedPath = selections[i];
    const step = steps[i];
    if (!step || !step.options.some((opt) => opt.path === selectedPath)) {
      break;
    }

    const nodeResult = await apiRequest(`/api/node?path=${encodeURIComponent(selectedPath)}`, { signal });
    if (!isCurrent() || nodeResult.aborted) return;
    if (nodeResult._status === 404) break;
    if (!nodeResult.ok) {
      failed = true;
      failureMessage = nodeResult.message;
      break;
    }
    if (nodeResult.type === "missing") break;

    step.selectedPath = selectedPath;
    validSelections.push(selectedPath);
    article = nodeResult.articleId;
    if (nodeResult.type === "terminal") {
      terminal = nodeResult;
      break;
    }

    if (nodeResult.type === "node") {
      steps.push({
        question: nodeResult.question || "Select an option",
        options: nodeResult.answers || [],
        selectedPath: null
      });
    }
  }

  const unavailable = !failed && validSelections.length !== selections.length;
  if (unavailable || failed) {
    readerState.selectedPaths = [];
    readerState.steps = [];
    readerState.terminal = failed
      ? { type: "error", message: failureMessage, retry: () => {
        readerState.selectedPaths = selections;
        return rebuildFlow({ pushHistory, replaceHistory, fromSearch });
      } }
      : { type: "missing" };
    landingState.dismissed = true;
    if (unavailable) resetSearchState();
  } else {
    readerState.selectedPaths = validSelections;
    readerState.steps = steps;
    readerState.terminal = terminal;
  }

  renderSteps();
  renderSolution();
  renderBreadcrumbs();
  updateLandingVisibility();

  const selectedTail = readerState.selectedPaths[readerState.selectedPaths.length - 1] || "";
  if (!failed) updatePathQuery(selectedTail, { article: unavailable ? undefined : article, pushHistory, replaceHistory: replaceHistory || unavailable });
  if (fromSearch && document.activeElement === document.body) {
    const nextStep = !readerState.terminal && els.steps.lastElementChild?.querySelector(".kbn-step-toggle:not(:disabled)");
    const destination = nextStep || els.solutionPane;
    if (!nextStep) destination.tabIndex = -1;
    destination.focus();
  }
}

function renderSteps() {
  document.getElementById("readerStepsPanel")?.classList.toggle("d-none", !readerState.steps.length);
  els.steps.innerHTML = "";

  readerState.steps.forEach((step, index) => {
    const wrapper = document.createElement("div");
    const label = document.createElement("div");
    label.className = "form-label fw-medium";
    label.textContent = step.question;

    const stepControlId = `kbn-step-${index}`;
    label.id = `${stepControlId}-label`;

    const dropdown = document.createElement("div");
    dropdown.className = "dropdown";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.id = `${stepControlId}-toggle`;
    toggle.className = "btn btn-outline-secondary dropdown-toggle w-100 text-start kbn-step-toggle";
    toggle.setAttribute("data-bs-toggle", "dropdown");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-labelledby", label.id);
    toggle.setAttribute("aria-controls", `${stepControlId}-menu`);

    const selectedOption = step.options.find((option) => option.path === step.selectedPath) || null;
    if (selectedOption) {
      appendStepOptionContent(toggle, selectedOption);
    } else {
      appendStepResetIcon(toggle, "text-secondary");
    }

    const menu = document.createElement("div");
    menu.id = `${stepControlId}-menu`;
    menu.className = "dropdown-menu w-100 kbn-step-menu";

    const resetItem = document.createElement("button");
    resetItem.type = "button";
    resetItem.className = "dropdown-item text-secondary kbn-step-reset";
    appendStepResetIcon(resetItem);
    if (!step.selectedPath) {
      resetItem.classList.add("active");
      resetItem.setAttribute("aria-current", "true");
    }
    resetItem.addEventListener("click", async () => {
      readerState.selectedPaths = readerState.selectedPaths.slice(0, index);
      await rebuildFlow({ pushHistory: true, replaceHistory: false });
    });
    menu.append(resetItem);

    if (!step.options.length) {
      const empty = document.createElement("div");
      empty.className = "dropdown-item-text text-secondary";
      empty.textContent = "No options available.";
      menu.append(empty);
      toggle.disabled = true;
    } else {
      step.options.forEach((option) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "dropdown-item kbn-step-option";
        if (option.path === step.selectedPath) {
          item.classList.add("active");
          item.setAttribute("aria-current", "true");
        }

        appendStepOptionContent(item, option);

        item.addEventListener("click", async () => {
          readerState.selectedPaths = readerState.selectedPaths.slice(0, index);
          readerState.selectedPaths.push(option.path);
          await rebuildFlow({ pushHistory: true, replaceHistory: false });
        });

        menu.append(item);
      });
    }

    dropdown.append(toggle, menu);
    wrapper.append(label, dropdown);
    els.steps.append(wrapper);
  });
}

function optionLabel(option) {
  if (!option || typeof option !== "object") {
    return "";
  }

  return option.label || "";
}

function appendStepResetIcon(container, colorClass = "") {
  if (colorClass) {
    container.classList.add(colorClass);
  }

  const icon = document.createElement("i");
  icon.className = "bi bi-arrow-90deg-up";
  icon.setAttribute("aria-hidden", "true");
  container.append(icon);

  container.setAttribute("aria-label", "Go up one level");
  container.setAttribute("title", "Go up one level");
}

function flagAccessibleNames(decorators) {
  if (!Array.isArray(decorators)) {
    return [];
  }

  return decorators
    .map((decorator) => String((decorator && (decorator.name || decorator.message)) || "").trim())
    .filter(Boolean);
}

function appendFlagScreenReaderText(container, decorators, prefix = "Flags") {
  const names = flagAccessibleNames(decorators);
  if (!names.length) {
    return;
  }

  const srOnly = document.createElement("span");
  srOnly.className = "visually-hidden";
  srOnly.textContent = `${prefix}: ${names.join(", ")}`;
  container.append(srOnly);
}

function appendStepOptionIcons(container, decorators) {
  if (!Array.isArray(decorators) || !decorators.length) {
    return;
  }

  const maxIcons = 3;
  const visible = decorators.slice(0, maxIcons);
  const hiddenCount = decorators.length - visible.length;

  const iconWrap = document.createElement("span");
  iconWrap.className = "kbn-step-option-icons me-2";

  visible.forEach((decorator) => {
    const icon = document.createElement("i");
    icon.className = `bi ${decorator.iconClass} kbn-step-option-icon`;
    icon.setAttribute("aria-hidden", "true");

    const colorMeta = flagColorMeta(decorator.colorClass || "", "", decorator.backgroundColor || "");

    const chip = document.createElement("span");
    if (colorMeta.className) {
      chip.classList.add(colorMeta.className);
    }
    if (colorMeta.needsChip) {
      chip.classList.add("kbn-flag-chip");
    }
    if (colorMeta.styleColor) {
      chip.style.color = colorMeta.styleColor;
    }
    if (colorMeta.needsChip && colorMeta.chipBackground) {
      chip.style.backgroundColor = colorMeta.chipBackground;
    }
    chip.append(icon);

    const titleParts = [];
    if (decorator.name) {
      titleParts.push(decorator.name);
    }
    if (decorator.message) {
      titleParts.push(decorator.message);
    }
    if (decorator.blocking) {
      titleParts.push("Access controlled");
    }
    chip.setAttribute("title", titleParts.join(": ") || "Flag");
    iconWrap.append(chip);
  });

  if (hiddenCount > 0) {
    const more = document.createElement("span");
    more.className = "kbn-step-option-more text-secondary";
    more.textContent = `+${hiddenCount}`;
    more.setAttribute("title", `${hiddenCount} more flag${hiddenCount === 1 ? "" : "s"}`);
    iconWrap.append(more);
  }

  appendFlagScreenReaderText(iconWrap, decorators);

  container.append(iconWrap);
}

function appendStepOptionContent(container, option) {
  const decorators = optionSelectorFlags(option);
  appendStepOptionIcons(container, decorators);

  const text = document.createElement("span");
  text.className = "kbn-step-option-label";
  text.textContent = optionLabel(option) || "(Untitled)";
  container.append(text);
}

function renderSolution() {
  els.solutionPane.style.color = "";
  if (readerState.terminal?.type === "error") {
    const message = document.createElement("div");
    message.setAttribute("role", "status");
    message.textContent = readerState.terminal.message || "Unable to load this item.";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn btn-outline-primary btn-sm mt-2";
    retry.textContent = "Retry";
    retry.addEventListener("click", readerState.terminal.retry);
    els.solutionPane.className = "text-secondary";
    els.solutionPane.replaceChildren(message, retry);
    return;
  }
  if (readerState.terminal?.type === "missing") {
    els.solutionPane.className = "text-secondary";
    const message = document.createElement("div");
    message.setAttribute("role", "status");
    message.textContent = "This item is unavailable. Use Start or search to continue.";
    els.solutionPane.replaceChildren(message);
    return;
  }
  if (!readerState.selectedPaths.length) {
    els.solutionPane.className = "text-secondary";
    els.solutionPane.textContent = "Select a topic to begin.";
    return;
  }

  if (!readerState.terminal) {
    els.solutionPane.className = "text-secondary";
    els.solutionPane.textContent = "Continue selecting options to reach a solution.";
    return;
  }

  const flags = Array.isArray(readerState.terminal.flags) ? readerState.terminal.flags : [];
  const banners = flags
    .map((flag) => {
      const message = String(flag && flag.message ? flag.message : "").trim();
      if (!message) {
        return "";
      }

      const colorMeta = flagColorMeta(flag.colorClass, "text-secondary", flag.backgroundColor);
      const iconHtml = flagIconHtml(flag.iconClass, "me-2");
      const messageHtml = flagTextHtml(`${iconHtml}${escapeHtml(message)}`, colorMeta, "", { fillWidth: true });
      return `<div class="border rounded py-2 px-3 mb-2">${messageHtml}</div>`;
    })
    .filter(Boolean)
    .join("");

  els.solutionPane.className = "";
  els.solutionPane.innerHTML = `${banners}${readerState.terminal.solutionHtml || ""}`;
}

function renderBreadcrumbs() {
  els.breadcrumbs.innerHTML = "";
  const nav = document.createElement("nav");
  nav.setAttribute("aria-label", "breadcrumb");

  const ol = document.createElement("ol");
  ol.className = "breadcrumb mb-0";

  const rootItem = document.createElement("li");
  rootItem.className = "breadcrumb-item";
  const rootLink = document.createElement("a");
  rootLink.href = "#";
  rootLink.textContent = "Start";
  rootLink.addEventListener("click", async (event) => {
    event.preventDefault();
    readerState.selectedPaths = [];
    await loadTopics();
    await rebuildFlow({ pushHistory: true, replaceHistory: false });
    if (!focusFirstStepToggle()) els.navSearchInput?.focus();
  });
  rootItem.append(rootLink);
  ol.append(rootItem);

  if (readerState.selectedPaths.length > 0) {
    const segments = readerState.selectedPaths[readerState.selectedPaths.length - 1].split("/");
    segments.forEach((segment, index) => {
      const li = document.createElement("li");
      li.className = "breadcrumb-item";

      if (index === segments.length - 1) {
        li.classList.add("active");
        li.setAttribute("aria-current", "page");
        li.textContent = segment;
      } else {
        const link = document.createElement("a");
        link.href = "#";
        link.textContent = segment;
        link.addEventListener("click", async (event) => {
          event.preventDefault();
          readerState.selectedPaths = readerState.selectedPaths.slice(0, index + 1);
          await rebuildFlow({ pushHistory: true, replaceHistory: false });
        });
        li.append(link);
      }

      ol.append(li);
    });
  }

  nav.append(ol);
  els.breadcrumbs.append(nav);
}

function selectionsFromPath(pathValue) {
  if (!pathValue) {
    return [];
  }

  const segments = pathValue
    .replaceAll("\\", "/")
    .split("/")
    .map((value) => value.trim())
    .filter(Boolean);

  return segments.map((_, idx) => segments.slice(0, idx + 1).join("/"));
}

function updatePathQuery(pathValue, { article, pushHistory, replaceHistory }) {
  const params = new URLSearchParams(window.location.search);
  if (article) {
    params.set("article", article);
    params.delete("path");
  } else if (pathValue) {
    params.set("path", pathValue);
    params.delete("article");
  } else {
    params.delete("path");
    params.delete("article");
  }

  const url = `${window.location.pathname}${params.toString() ? `?${params}` : ""}`;
  if (replaceHistory) {
    window.history.replaceState({}, "", url);
    return;
  }
  if (pushHistory) {
    window.history.pushState({}, "", url);
  }
}

function currentReaderPath() {
  return readerState.selectedPaths[readerState.selectedPaths.length - 1] || "";
}

async function openCurrentLocation({ replaceHistory = false } = {}) {
  const params = new URLSearchParams(window.location.search);
  const article = params.get("article");
  let selectedPath = params.get("path");
  if (article !== null || selectedPath) {
    const { signal, isCurrent } = beginNavigation();
    const query = article !== null ? "article=" + encodeURIComponent(article) : "path=" + encodeURIComponent(selectedPath);
    const result = await apiRequest("/api/node?" + query, { signal });
    if (!isCurrent() || result.aborted) return;
    if (!result.ok || result.type === "missing") {
      readerState.selectedPaths = [];
      readerState.steps = [];
      readerState.terminal = result.ok || result._status === 404 ? { type: "missing" } :
        { type: "error", message: result.message, retry: () => openCurrentLocation({ replaceHistory }) };
      landingState.dismissed = true;
      resetSearchState();
      renderSteps();
      renderSolution();
      renderBreadcrumbs();
      updateLandingVisibility();
      return;
    }
    selectedPath = result.path;
  }
  readerState.selectedPaths = selectionsFromPath(selectedPath);
  await rebuildFlow({ pushHistory: false, replaceHistory });
}

function bindReader() {
  if (els.navSearchForm) {
    els.navSearchForm.addEventListener("submit", onNavSearchSubmit);
  }
  if (els.navSearchInput) {
    els.navSearchInput.addEventListener("input", onNavSearchInputChanged);
    els.navSearchInput.addEventListener("focus", onNavSearchInputFocused);
    els.navSearchInput.addEventListener("keydown", onNavSearchInputKeydown);
  }
  if (els.navSearchResults) {
    els.navSearchResults.addEventListener("click", onNavSearchResultsClick);
    els.navSearchResults.addEventListener("keydown", onNavSearchResultsKeydown);
  }
  document.addEventListener("click", onGlobalClickForSearchDismiss);
  document.addEventListener("keydown", onGlobalKeydownForSearchDismiss);
  if (els.landingPrimaryBtn) {
    els.landingPrimaryBtn.addEventListener("click", onLandingPrimaryClicked);
  }
  if (els.landingTopicsList) {
    els.landingTopicsList.addEventListener("click", onLandingTopicsClick);
  }
  window.addEventListener("popstate", () => {
    if (authState.startupMode === "app" && !handleRequiredAuthGate()) void openCurrentLocation();
  });
  window.addEventListener("kbn:session-ended", () => {
    readerState.navigation?.abort();
    readerState.topicsRequest += 1;
    resetSearchState();
  });
}

export {
  appendFlagScreenReaderText,
  bindReader,
  handleRequiredAuthGate,
  loadTopics,
  openCurrentLocation,
  currentReaderPath,
  renderLanding,
  renderSolution,
  renderSteps,
  shouldShowLanding,
  syncNavSearchAvailability
};
