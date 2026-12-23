const { stateRecords: fs } = require("../persistence/state-records");
const { missingAsNull } = require("../utils/fs-utils");

const THEME_MODES = Object.freeze(["light", "dim", "dark", "black"]);
const MIN_FONT_SIZE_PX = 9;
const MAX_FONT_SIZE_PX = 20;
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

const DEFAULT_THEME_PROFILES = Object.freeze({
  light: Object.freeze({
    treeQuestionColor: "#000000",
    treeQuestionSizePx: 16,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#000000",
    treeSolutionSizePx: 14,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#444444",
    treeQuestionTextSizePx: 11,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#e9ecef"
  }),
  dim: Object.freeze({
    treeQuestionColor: "#f1f3f5",
    treeQuestionSizePx: 16,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#d9f2df",
    treeSolutionSizePx: 14,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#adb5bd",
    treeQuestionTextSizePx: 11,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#161a1f"
  }),
  dark: Object.freeze({
    treeQuestionColor: "#f8f9fa",
    treeQuestionSizePx: 16,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#d9f2df",
    treeSolutionSizePx: 14,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#adb5bd",
    treeQuestionTextSizePx: 11,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#000000"
  }),
  black: Object.freeze({
    treeQuestionColor: "#ffffff",
    treeQuestionSizePx: 16,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#dcf5e1",
    treeSolutionSizePx: 14,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#c7ced6",
    treeQuestionTextSizePx: 11,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#101010"
  })
});

const DEFAULT_DISPLAY_PREFERENCES = Object.freeze({
  theme: "light",
  ...cloneThemeProfile(DEFAULT_THEME_PROFILES.light),
  themeProfiles: cloneThemeProfiles(DEFAULT_THEME_PROFILES)
});

const ADMIN_DISPLAY_KEYS = Object.freeze([
  "theme",
  "treeQuestionColor",
  "treeQuestionSizePx",
  "treeQuestionBold",
  "treeQuestionItalic",
  "treeQuestionUnderline",
  "treeSolutionColor",
  "treeSolutionSizePx",
  "treeSolutionBold",
  "treeSolutionItalic",
  "treeSolutionUnderline",
  "showQuestionTextInTree",
  "treeQuestionTextColor",
  "treeQuestionTextSizePx",
  "treeQuestionTextBold",
  "treeQuestionTextItalic",
  "treeQuestionTextUnderline",
  "treeHighlightColor"
]);

const USER_DISPLAY_KEYS = Object.freeze(["theme"]);

class UiPreferencesService {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.filePath = config.paths.userPreferencesFileAbsolute;
    this.writeQueue = Promise.resolve();
  }

  getDefaultDisplayPreferences(roleInput) {
    const role = normalizeRole(roleInput);
    return filterDisplayByRole(DEFAULT_DISPLAY_PREFERENCES, role);
  }

  async getDisplayPreferences(usernameInput, roleInput) {
    const role = normalizeRole(roleInput);
    const username = normalizeUsername(usernameInput);
    const defaultForRole = this.getDefaultDisplayPreferences(role);

    if (!username) {
      return {
        ok: true,
        display: defaultForRole,
        canManageTree: canManageTree(role)
      };
    }

    const doc = await this.#readDocument();
    const userDoc = doc.users && typeof doc.users === "object"
      ? doc.users[username]
      : null;

    const normalized = normalizeDisplayPreferences(
      userDoc && userDoc.display && typeof userDoc.display === "object"
        ? userDoc.display
        : {}
    );

    return {
      ok: true,
      display: filterDisplayByRole(normalized, role),
      canManageTree: canManageTree(role)
    };
  }

  async saveDisplayPreferences(usernameInput, roleInput, payloadInput) {
    const role = normalizeRole(roleInput);
    const username = normalizeUsername(usernameInput);
    if (!username) {
      return { ok: false, message: "Username is required." };
    }

    const payload = payloadInput && typeof payloadInput === "object"
      ? payloadInput
      : {};
    const requestedDisplay = payload.display && typeof payload.display === "object"
      ? payload.display
      : payload;

    let nextDisplay = null;
    await this.#withWriteLock(async () => {
      const doc = await this.#readDocument();
      if (!doc.users || typeof doc.users !== "object") {
        doc.users = {};
      }

      const currentUser = doc.users[username] && typeof doc.users[username] === "object"
        ? doc.users[username]
        : {};
      const currentDisplay = normalizeDisplayPreferences(
        currentUser.display && typeof currentUser.display === "object"
          ? currentUser.display
          : {}
      );

      nextDisplay = applyDisplayPatch(currentDisplay, requestedDisplay, role);
      doc.users[username] = {
        ...currentUser,
        display: nextDisplay
      };

      await this.#writeDocument(doc);
    });

    this.logger.info("Display preferences saved", {
      event: "ui_display_preferences_save",
      username,
      role
    });

    return {
      ok: true,
      display: filterDisplayByRole(nextDisplay || DEFAULT_DISPLAY_PREFERENCES, role),
      canManageTree: canManageTree(role)
    };
  }

  async #readDocument() {
    const raw = await missingAsNull(fs.readFile(this.filePath, "utf8"));
    if (raw === null) return { version: 1, users: {} };
    const parsed = JSON.parse(raw);
    if (!parsed?.users || typeof parsed.users !== "object" || Array.isArray(parsed.users)) {
      throw new Error("Invalid preferences store.");
    }
    return { version: 1, users: parsed.users };
  }

  async #writeDocument(docInput) {
    const doc = {
      version: 1,
      users: docInput && docInput.users && typeof docInput.users === "object"
        ? docInput.users
        : {}
    };
    await fs.writeFile(this.filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  }

  async #withWriteLock(task) {
    const previous = this.writeQueue;
    let release;
    this.writeQueue = new Promise((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

function normalizeUsername(usernameInput) {
  return String(usernameInput || "").trim().toLowerCase();
}

function normalizeRole(roleInput) {
  const role = String(roleInput || "user").trim().toLowerCase();
  if (["user", "admin"].includes(role)) {
    return role;
  }
  return "user";
}

function canManageTree(roleInput) {
  const role = normalizeRole(roleInput);
  return role === "admin";
}

function allowedDisplayKeys(roleInput) {
  return canManageTree(roleInput) ? ADMIN_DISPLAY_KEYS : USER_DISPLAY_KEYS;
}

function normalizeTheme(themeInput, fallback = DEFAULT_DISPLAY_PREFERENCES.theme) {
  const value = String(themeInput || "").trim().toLowerCase();
  if (THEME_MODES.includes(value)) {
    return value;
  }

  const normalizedFallback = String(fallback || "").trim().toLowerCase();
  return THEME_MODES.includes(normalizedFallback)
    ? normalizedFallback
    : DEFAULT_DISPLAY_PREFERENCES.theme;
}

function normalizeHexColor(valueInput, fallback) {
  const value = String(valueInput || "").trim().toLowerCase();
  if (HEX_COLOR_PATTERN.test(value)) {
    return value;
  }

  const fallbackValue = String(fallback || "").trim().toLowerCase();
  if (HEX_COLOR_PATTERN.test(fallbackValue)) {
    return fallbackValue;
  }

  return "#000000";
}

function normalizeHighlightColor(valueInput, fallback = "") {
  const value = String(valueInput || "").trim().toLowerCase();
  if (!value) {
    return "";
  }

  if (HEX_COLOR_PATTERN.test(value)) {
    return value;
  }

  const fallbackValue = String(fallback || "").trim().toLowerCase();
  return HEX_COLOR_PATTERN.test(fallbackValue) ? fallbackValue : "";
}

function normalizeFontSize(valueInput, fallback) {
  const fallbackNumber = Number.isFinite(Number(fallback))
    ? Number(fallback)
    : MIN_FONT_SIZE_PX;
  const parsed = Number(valueInput);
  const candidate = Number.isFinite(parsed)
    ? parsed
    : fallbackNumber;
  const clamped = Math.min(MAX_FONT_SIZE_PX, Math.max(MIN_FONT_SIZE_PX, candidate));
  return Math.round(clamped);
}

function normalizeBoolean(valueInput, fallback = false) {
  if (typeof valueInput === "boolean") {
    return valueInput;
  }
  if (valueInput === "true") {
    return true;
  }
  if (valueInput === "false") {
    return false;
  }
  return Boolean(fallback);
}

function defaultThemeProfile(themeInput = DEFAULT_DISPLAY_PREFERENCES.theme) {
  const theme = normalizeTheme(themeInput, DEFAULT_DISPLAY_PREFERENCES.theme);
  return cloneThemeProfile(DEFAULT_THEME_PROFILES[theme] || DEFAULT_THEME_PROFILES.light);
}

function normalizeThemeProfile(input, fallbackInput) {
  const source = input && typeof input === "object" ? input : {};
  const fallback = fallbackInput && typeof fallbackInput === "object"
    ? fallbackInput
    : defaultThemeProfile(DEFAULT_DISPLAY_PREFERENCES.theme);

  return {
    treeQuestionColor: normalizeHexColor(source.treeQuestionColor, fallback.treeQuestionColor),
    treeQuestionSizePx: normalizeFontSize(source.treeQuestionSizePx, fallback.treeQuestionSizePx),
    treeQuestionBold: normalizeBoolean(source.treeQuestionBold, fallback.treeQuestionBold),
    treeQuestionItalic: normalizeBoolean(source.treeQuestionItalic, fallback.treeQuestionItalic),
    treeQuestionUnderline: normalizeBoolean(source.treeQuestionUnderline, fallback.treeQuestionUnderline),
    treeSolutionColor: normalizeHexColor(source.treeSolutionColor, fallback.treeSolutionColor),
    treeSolutionSizePx: normalizeFontSize(source.treeSolutionSizePx, fallback.treeSolutionSizePx),
    treeSolutionBold: normalizeBoolean(source.treeSolutionBold, fallback.treeSolutionBold),
    treeSolutionItalic: normalizeBoolean(source.treeSolutionItalic, fallback.treeSolutionItalic),
    treeSolutionUnderline: normalizeBoolean(source.treeSolutionUnderline, fallback.treeSolutionUnderline),
    showQuestionTextInTree: normalizeBoolean(source.showQuestionTextInTree, fallback.showQuestionTextInTree),
    treeQuestionTextColor: normalizeHexColor(source.treeQuestionTextColor, fallback.treeQuestionTextColor),
    treeQuestionTextSizePx: normalizeFontSize(source.treeQuestionTextSizePx, fallback.treeQuestionTextSizePx),
    treeQuestionTextBold: normalizeBoolean(source.treeQuestionTextBold, fallback.treeQuestionTextBold),
    treeQuestionTextItalic: normalizeBoolean(source.treeQuestionTextItalic, fallback.treeQuestionTextItalic),
    treeQuestionTextUnderline: normalizeBoolean(source.treeQuestionTextUnderline, fallback.treeQuestionTextUnderline),
    treeHighlightColor: normalizeHighlightColor(source.treeHighlightColor, fallback.treeHighlightColor)
  };
}

function normalizeThemeProfiles(input) {
  const source = input && typeof input === "object" ? input : {};
  const next = {};
  for (const theme of THEME_MODES) {
    next[theme] = normalizeThemeProfile(source[theme], defaultThemeProfile(theme));
  }
  return next;
}

function cloneThemeProfile(profileInput) {
  return { ...(profileInput && typeof profileInput === "object" ? profileInput : {}) };
}

function cloneThemeProfiles(input) {
  const source = input && typeof input === "object" ? input : {};
  const next = {};
  for (const theme of THEME_MODES) {
    next[theme] = cloneThemeProfile(source[theme] || defaultThemeProfile(theme));
  }
  return next;
}

function normalizeDisplayPreferences(input) {
  const source = input && typeof input === "object" ? input : {};
  const theme = normalizeTheme(source.theme, DEFAULT_DISPLAY_PREFERENCES.theme);
  const hasThemeProfiles = source.themeProfiles && typeof source.themeProfiles === "object";
  const themeProfiles = hasThemeProfiles
    ? normalizeThemeProfiles(source.themeProfiles)
    : cloneThemeProfiles(DEFAULT_THEME_PROFILES);
  const activeProfile = normalizeThemeProfile(
    themeProfiles[theme],
    defaultThemeProfile(theme)
  );

  return {
    theme,
    ...activeProfile,
    themeProfiles
  };
}

function applyDisplayPatch(currentInput, patchInput, roleInput) {
  const current = normalizeDisplayPreferences(currentInput);
  const patch = patchInput && typeof patchInput === "object" ? patchInput : {};

  const next = {
    theme: current.theme,
    themeProfiles: cloneThemeProfiles(current.themeProfiles)
  };
  const allowed = new Set(allowedDisplayKeys(roleInput));

  if (allowed.has("theme") && Object.prototype.hasOwnProperty.call(patch, "theme")) {
    next.theme = normalizeTheme(patch.theme, next.theme);
  }

  if (canManageTree(roleInput) && patch.themeProfiles && typeof patch.themeProfiles === "object") {
    for (const theme of THEME_MODES) {
      if (!Object.prototype.hasOwnProperty.call(patch.themeProfiles, theme)) {
        continue;
      }

      const requestedProfile = patch.themeProfiles[theme];
      if (!requestedProfile || typeof requestedProfile !== "object") {
        continue;
      }

      next.themeProfiles[theme] = normalizeThemeProfile(
        requestedProfile,
        next.themeProfiles[theme] || defaultThemeProfile(theme)
      );
    }
  }

  const activeTheme = normalizeTheme(next.theme, DEFAULT_DISPLAY_PREFERENCES.theme);
  const activeProfile = normalizeThemeProfile(
    next.themeProfiles[activeTheme],
    defaultThemeProfile(activeTheme)
  );

  const setIfPresent = (key, normalizer, fallbackValue = activeProfile[key]) => {
    if (!allowed.has(key) || !Object.prototype.hasOwnProperty.call(patch, key)) {
      return;
    }
    activeProfile[key] = normalizer(patch[key], fallbackValue);
  };

  setIfPresent("treeQuestionColor", normalizeHexColor);
  setIfPresent("treeQuestionSizePx", normalizeFontSize);
  setIfPresent("treeQuestionBold", normalizeBoolean);
  setIfPresent("treeQuestionItalic", normalizeBoolean);
  setIfPresent("treeQuestionUnderline", normalizeBoolean);
  setIfPresent("treeSolutionColor", normalizeHexColor);
  setIfPresent("treeSolutionSizePx", normalizeFontSize);
  setIfPresent("treeSolutionBold", normalizeBoolean);
  setIfPresent("treeSolutionItalic", normalizeBoolean);
  setIfPresent("treeSolutionUnderline", normalizeBoolean);
  setIfPresent("showQuestionTextInTree", normalizeBoolean);
  setIfPresent("treeQuestionTextColor", normalizeHexColor);
  setIfPresent("treeQuestionTextSizePx", normalizeFontSize);
  setIfPresent("treeQuestionTextBold", normalizeBoolean);
  setIfPresent("treeQuestionTextItalic", normalizeBoolean);
  setIfPresent("treeQuestionTextUnderline", normalizeBoolean);
  setIfPresent("treeHighlightColor", normalizeHighlightColor);

  next.themeProfiles[activeTheme] = activeProfile;
  next.theme = activeTheme;
  return normalizeDisplayPreferences(next);
}

function filterDisplayByRole(displayInput, roleInput) {
  const normalized = normalizeDisplayPreferences(displayInput);
  const allowed = allowedDisplayKeys(roleInput);

  const filtered = allowed.reduce((acc, key) => {
    acc[key] = normalized[key];
    return acc;
  }, {});

  if (canManageTree(roleInput)) {
    filtered.themeProfiles = cloneThemeProfiles(normalized.themeProfiles);
  }

  return filtered;
}

module.exports = {
  UiPreferencesService,
  DEFAULT_DISPLAY_PREFERENCES,
  canManageTree
};
