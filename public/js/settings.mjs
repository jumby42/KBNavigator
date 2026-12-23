import { canInspectFlagAssignments, showFlagAssignments } from "./account-admin.mjs";
import { guardModalChanges, showApplicationDialog } from "./application-dialog.mjs";
import { refreshSettingsAudit } from "./audit.mjs";
import { closeSettingsBackupStream, refreshSettingsBackups, setSettingsBackupsMessage } from "./backups.mjs";
import { renderSolution, renderSteps } from "./reader.mjs";
import { apiRequest, authState, currentUserHasPermission, reloadAfterAuthChange } from "./session.mjs";
import { getTreeSelection, isTreeOpen, renderAdminSelection, renderAdminTree } from "./tree.mjs";
import { buildButton, escapeHtml, modals, showToast } from "./ui.mjs";

const els = {
  settingsForm: document.getElementById("settingsForm"),
  settingsMessage: document.getElementById("settingsMessage"),
  flagManagementPanel: document.getElementById("flagManagementPanel"),
  usersOverlay: document.getElementById("usersOverlay"),
  settingsFlagsMessage: document.getElementById("settingsFlagsMessage"),
  settingsFlagEditsRequireApproval: document.getElementById("settingsFlagEditsRequireApproval"),
  settingsAutoContrastFlagBackground: document.getElementById("settingsAutoContrastFlagBackground"),
  settingsThemeMode: document.getElementById("settingsThemeMode"),
  settingsShowQuestionTextInTree: document.getElementById("settingsShowQuestionTextInTree"),
  settingsTreeQuestionColor: document.getElementById("settingsTreeQuestionColor"),
  settingsTreeSolutionColor: document.getElementById("settingsTreeSolutionColor"),
  settingsTreeQuestionTextSection: document.getElementById("settingsTreeQuestionTextSection"),
  settingsTreeQuestionTextColor: document.getElementById("settingsTreeQuestionTextColor"),
  settingsTreeHighlightColor: document.getElementById("settingsTreeHighlightColor"),
  settingsTreeQuestionSize: document.getElementById("settingsTreeQuestionSize"),
  settingsTreeSolutionSize: document.getElementById("settingsTreeSolutionSize"),
  settingsTreeQuestionTextSize: document.getElementById("settingsTreeQuestionTextSize"),
  settingsTreeQuestionBold: document.getElementById("settingsTreeQuestionBold"),
  settingsTreeQuestionItalic: document.getElementById("settingsTreeQuestionItalic"),
  settingsTreeQuestionUnderline: document.getElementById("settingsTreeQuestionUnderline"),
  settingsTreeSolutionBold: document.getElementById("settingsTreeSolutionBold"),
  settingsTreeSolutionItalic: document.getElementById("settingsTreeSolutionItalic"),
  settingsTreeSolutionUnderline: document.getElementById("settingsTreeSolutionUnderline"),
  settingsTreeQuestionTextBold: document.getElementById("settingsTreeQuestionTextBold"),
  settingsTreeQuestionTextItalic: document.getElementById("settingsTreeQuestionTextItalic"),
  settingsTreeQuestionTextUnderline: document.getElementById("settingsTreeQuestionTextUnderline"),
  settingsTreeResetDefaultsBtn: document.getElementById("settingsTreeResetDefaultsBtn"),
  settingsAutoContrastStrictnessWrap: document.getElementById("settingsAutoContrastStrictnessWrap"),
  settingsAutoContrastStrictness: document.getElementById("settingsAutoContrastStrictness"),
  settingsOpenCreateFlagBtn: document.getElementById("settingsOpenCreateFlagBtn"),
  settingsFlagsList: document.getElementById("settingsFlagsList"),
  settingsFlagForm: document.getElementById("settingsFlagForm"),
  settingsFlagFormTitle: document.getElementById("settingsFlagFormTitle"),
  settingsFlagName: document.getElementById("settingsFlagName"),
  settingsFlagMessage: document.getElementById("settingsFlagMessage"),
  settingsFlagColor: document.getElementById("settingsFlagColor"),
  settingsFlagBackgroundEnabled: document.getElementById("settingsFlagBackgroundEnabled"),
  settingsFlagBackgroundColor: document.getElementById("settingsFlagBackgroundColor"),
  settingsFlagIcon: document.getElementById("settingsFlagIcon"),
  settingsFlagIconSearch: document.getElementById("settingsFlagIconSearch"),
  settingsFlagIconGrid: document.getElementById("settingsFlagIconGrid"),
  settingsFlagIconCurrent: document.getElementById("settingsFlagIconCurrent"),
  settingsFlagIconClear: document.getElementById("settingsFlagIconClear"),
  settingsFlagPreview: document.getElementById("settingsFlagPreview"),
  settingsFlagFormMessage: document.getElementById("settingsFlagFormMessage"),
  settingsFlagSaveBtn: document.getElementById("settingsFlagSaveBtn"),
  settingsFlagCancelBtn: document.getElementById("settingsFlagCancelBtn"),
  settingsBackupsSection: document.getElementById("settingsBackupsSection"),
  settingsBackupsInlineRuntime: document.getElementById("settingsBackupsInlineRuntime")
};

const BOOTSTRAP_TEXT_COLOR_CLASSES = [
  "text-primary",
  "text-secondary",
  "text-success",
  "text-danger",
  "text-warning",
  "text-info",
  "text-light",
  "text-dark",
  "text-muted",
  "text-white"
];

const DEFAULT_FLAG_COLOR = "#6c757d";

const DEFAULT_FLAG_BACKGROUND_COLOR = "#212529";

const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

const BOOTSTRAP_TEXT_COLOR_TO_HEX = Object.freeze({
  "text-primary": "#0d6efd",
  "text-secondary": "#6c757d",
  "text-success": "#198754",
  "text-danger": "#dc3545",
  "text-warning": "#ffc107",
  "text-info": "#0dcaf0",
  "text-light": "#f8f9fa",
  "text-dark": "#212529",
  "text-muted": "#6c757d",
  "text-white": "#ffffff"
});

const DEFAULT_AUTO_CONTRAST_STRICTNESS = 4.5;

const AUTO_CONTRAST_STRICTNESS_MIN = 2.5;

const AUTO_CONTRAST_STRICTNESS_MAX = 7.0;

const AUTO_CONTRAST_STRICTNESS_STEP = 0.1;

const DEFAULT_TREE_QUESTION_COLOR = "#000000";

const DEFAULT_TREE_SOLUTION_COLOR = "#000000";

const DEFAULT_TREE_HIGHLIGHT_COLOR_LIGHT = "#e9ecef";

const DEFAULT_TREE_QUESTION_SIZE_PX = 16;

const DEFAULT_TREE_SOLUTION_SIZE_PX = 14;

const DEFAULT_TREE_QUESTION_FONT_WEIGHT = "700";

const DEFAULT_TREE_SOLUTION_FONT_WEIGHT = "400";

const DEFAULT_TREE_QUESTION_FONT_STYLE = "normal";

const DEFAULT_TREE_SOLUTION_FONT_STYLE = "normal";

const DEFAULT_TREE_QUESTION_UNDERLINE = false;

const DEFAULT_TREE_SOLUTION_UNDERLINE = false;

const DEFAULT_TREE_QUESTION_TEXT_COLOR = "#444444";

const DEFAULT_TREE_QUESTION_TEXT_SIZE_PX = 11;

const DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT = "400";

const DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE = "normal";

const DEFAULT_TREE_QUESTION_TEXT_UNDERLINE = false;

const DEFAULT_SHOW_QUESTION_TEXT_IN_TREE = false;

const DEFAULT_TREE_THEME_PROFILES = Object.freeze({
  light: Object.freeze({
    treeQuestionColor: "#000000",
    treeQuestionSizePx: DEFAULT_TREE_QUESTION_SIZE_PX,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#000000",
    treeSolutionSizePx: DEFAULT_TREE_SOLUTION_SIZE_PX,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#444444",
    treeQuestionTextSizePx: DEFAULT_TREE_QUESTION_TEXT_SIZE_PX,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: DEFAULT_TREE_HIGHLIGHT_COLOR_LIGHT
  }),
  dim: Object.freeze({
    treeQuestionColor: "#f1f3f5",
    treeQuestionSizePx: DEFAULT_TREE_QUESTION_SIZE_PX,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#d9f2df",
    treeSolutionSizePx: DEFAULT_TREE_SOLUTION_SIZE_PX,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#adb5bd",
    treeQuestionTextSizePx: DEFAULT_TREE_QUESTION_TEXT_SIZE_PX,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#161a1f"
  }),
  dark: Object.freeze({
    treeQuestionColor: "#f8f9fa",
    treeQuestionSizePx: DEFAULT_TREE_QUESTION_SIZE_PX,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#d9f2df",
    treeSolutionSizePx: DEFAULT_TREE_SOLUTION_SIZE_PX,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#adb5bd",
    treeQuestionTextSizePx: DEFAULT_TREE_QUESTION_TEXT_SIZE_PX,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#000000"
  }),
  black: Object.freeze({
    treeQuestionColor: "#ffffff",
    treeQuestionSizePx: DEFAULT_TREE_QUESTION_SIZE_PX,
    treeQuestionBold: true,
    treeQuestionItalic: false,
    treeQuestionUnderline: false,
    treeSolutionColor: "#dcf5e1",
    treeSolutionSizePx: DEFAULT_TREE_SOLUTION_SIZE_PX,
    treeSolutionBold: false,
    treeSolutionItalic: false,
    treeSolutionUnderline: false,
    showQuestionTextInTree: false,
    treeQuestionTextColor: "#c7ced6",
    treeQuestionTextSizePx: DEFAULT_TREE_QUESTION_TEXT_SIZE_PX,
    treeQuestionTextBold: false,
    treeQuestionTextItalic: false,
    treeQuestionTextUnderline: false,
    treeHighlightColor: "#101010"
  })
});

const TREE_FONT_SIZE_MIN = 9;

const TREE_FONT_SIZE_MAX = 20;

const TREE_FONT_WEIGHT_OPTIONS = Object.freeze(["400", "500", "600", "700", "800"]);

const TREE_FONT_STYLE_OPTIONS = Object.freeze(["normal", "italic"]);

const UI_SETTING_STORAGE_KEYS = Object.freeze({
  autoContrastFlagBackground: "kbn.ui.autoContrastFlagBackground",
  autoContrastStrictness: "kbn.ui.autoContrastStrictness"
});

const THEME_STORAGE_KEY = "kbn.theme";

const THEME_MODES = Object.freeze(["light", "dim", "dark", "black"]);

const THEME_BOOTSTRAP_MODE = Object.freeze({
  light: "light",
  dim: "dark",
  dark: "dark",
  black: "dark"
});

const THEME_SURFACE_HEX = Object.freeze({
  light: "#ffffff",
  dim: "#2d3339",
  dark: "#212529",
  black: "#000000"
});

const LIGHT_THEME_CHIP_BACKGROUNDS = Object.freeze(["#212529", "#343a40", "#000000", "#495057"]);

const DARK_THEME_CHIP_BACKGROUNDS = Object.freeze(["#f8f9fa", "#ffffff", "#e9ecef", "#dee2e6"]);

const THEME_CHIP_BACKGROUNDS = Object.freeze({
  light: LIGHT_THEME_CHIP_BACKGROUNDS,
  dim: DARK_THEME_CHIP_BACKGROUNDS,
  dark: DARK_THEME_CHIP_BACKGROUNDS,
  black: DARK_THEME_CHIP_BACKGROUNDS
});

const BOOTSTRAP_ICON_CATALOG_URL = "/public/data/bootstrap-icons.json";

const BOOTSTRAP_ICON_CLASSES = [
  "bi-exclamation-triangle",
  "bi-exclamation-circle",
  "bi-info-circle",
  "bi-shield-exclamation",
  "bi-shield-lock",
  "bi-shield-check",
  "bi-lock",
  "bi-unlock",
  "bi-person-lock",
  "bi-tools",
  "bi-wrench",
  "bi-gear",
  "bi-gear-wide-connected",
  "bi-arrow-repeat",
  "bi-clock-history",
  "bi-lightning-charge",
  "bi-lightning-charge-fill",
  "bi-plug",
  "bi-plug-fill",
  "bi-wifi",
  "bi-cloud-check",
  "bi-cloud-slash",
  "bi-x-circle",
  "bi-check-circle",
  "bi-bell",
  "bi-bell-fill",
  "bi-bug",
  "bi-bug-fill",
  "bi-journal-text",
  "bi-file-earmark-text",
  "bi-slash-circle",
  "bi-patch-exclamation",
  "bi-patch-check",
  "bi-flag",
  "bi-flag-fill"
];

const settingsState = {
  flags: [],
  allowedIconClasses: [...BOOTSTRAP_ICON_CLASSES],
  iconGlyphByClass: {},
  iconCatalogLoaded: false,
  editingFlagId: null,
  approvals: {
    flagEditsRequireApproval: false
  }
};

const displayPreferences = {
  autoContrastFlagBackground: true,
  autoContrastStrictness: DEFAULT_AUTO_CONTRAST_STRICTNESS,
  treeQuestionColor: DEFAULT_TREE_QUESTION_COLOR,
  treeSolutionColor: DEFAULT_TREE_SOLUTION_COLOR,
  treeHighlightColor: "",
  treeQuestionSizePx: DEFAULT_TREE_QUESTION_SIZE_PX,
  treeQuestionFontWeight: DEFAULT_TREE_QUESTION_FONT_WEIGHT,
  treeQuestionFontStyle: DEFAULT_TREE_QUESTION_FONT_STYLE,
  treeQuestionUnderline: DEFAULT_TREE_QUESTION_UNDERLINE,
  treeSolutionSizePx: DEFAULT_TREE_SOLUTION_SIZE_PX,
  treeSolutionFontWeight: DEFAULT_TREE_SOLUTION_FONT_WEIGHT,
  treeSolutionFontStyle: DEFAULT_TREE_SOLUTION_FONT_STYLE,
  treeSolutionUnderline: DEFAULT_TREE_SOLUTION_UNDERLINE,
  showQuestionTextInTree: DEFAULT_SHOW_QUESTION_TEXT_IN_TREE,
  treeQuestionTextColor: DEFAULT_TREE_QUESTION_TEXT_COLOR,
  treeQuestionTextSizePx: DEFAULT_TREE_QUESTION_TEXT_SIZE_PX,
  treeQuestionTextFontWeight: DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT,
  treeQuestionTextFontStyle: DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE,
  treeQuestionTextUnderline: DEFAULT_TREE_QUESTION_TEXT_UNDERLINE,
  themeProfiles: cloneTreeThemeProfiles(DEFAULT_TREE_THEME_PROFILES)
};

const themeState = {
  theme: "light"
};

async function loadBootstrapIconCatalog() {
  if (settingsState.iconCatalogLoaded) {
    return;
  }

  try {
    const response = await fetch(BOOTSTRAP_ICON_CATALOG_URL, { cache: "force-cache" });
    if (response.ok) {
      const payload = await response.json();
      if (Array.isArray(payload)) {
        const glyphByClass = {};
        const classes = [];

        payload.forEach((entry) => {
          const iconClass = entry && typeof entry.class === "string" ? entry.class.trim() : "";
          const codepoint = entry && typeof entry.codepoint === "string" ? entry.codepoint.trim().toLowerCase() : "";
          if (!/^bi-[a-z0-9-]+$/.test(iconClass)) {
            return;
          }

          if (!classes.includes(iconClass)) {
            classes.push(iconClass);
          }

          if (/^[a-f0-9]+$/.test(codepoint)) {
            const value = Number.parseInt(codepoint, 16);
            if (Number.isInteger(value) && value > 0 && value <= 0x10ffff) {
              glyphByClass[iconClass] = String.fromCodePoint(value);
            }
          }
        });

        if (classes.length) {
          classes.sort((a, b) => a.localeCompare(b));
          settingsState.allowedIconClasses = classes;
          settingsState.iconGlyphByClass = glyphByClass;
        }
      }
    }
  } catch {
    // Fallback to bundled icon subset when catalog cannot be loaded.
  }

  settingsState.iconCatalogLoaded = true;
}

function normalizeAutoContrastStrictness(value, fallback = DEFAULT_AUTO_CONTRAST_STRICTNESS) {
  const fallbackNumber = Number.isFinite(Number(fallback)) ? Number(fallback) : DEFAULT_AUTO_CONTRAST_STRICTNESS;
  const parsed = Number(value);
  const candidate = Number.isFinite(parsed) ? parsed : fallbackNumber;
  const clamped = Math.min(AUTO_CONTRAST_STRICTNESS_MAX, Math.max(AUTO_CONTRAST_STRICTNESS_MIN, candidate));
  return Math.round(clamped * 10) / 10;
}

function normalizeTreeColor(value, fallback) {
  const source = String(value || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(source)) {
    return source;
  }
  const fallbackColor = String(fallback || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(fallbackColor)) {
    return fallbackColor;
  }
  return DEFAULT_TREE_QUESTION_COLOR;
}

function normalizeTreeFontWeight(value, fallback = DEFAULT_TREE_QUESTION_FONT_WEIGHT) {
  const candidate = String(value || "").trim();
  if (TREE_FONT_WEIGHT_OPTIONS.includes(candidate)) {
    return candidate;
  }
  const fallbackValue = String(fallback || "").trim();
  return TREE_FONT_WEIGHT_OPTIONS.includes(fallbackValue) ? fallbackValue : DEFAULT_TREE_QUESTION_FONT_WEIGHT;
}

function defaultTreeHighlightColorForTheme(themeInput = themeState.theme) {
  return defaultTreeThemeProfile(themeInput).treeHighlightColor;
}

function normalizeTreeHighlightColor(value, fallback = "") {
  const candidate = String(value || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(candidate)) {
    return candidate;
  }
  const fallbackColor = String(fallback || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(fallbackColor)) {
    return fallbackColor;
  }
  return "";
}

function cloneTreeThemeProfile(profileInput) {
  return {
    ...(profileInput && typeof profileInput === "object" ? profileInput : {})
  };
}

function defaultTreeThemeProfile(themeInput = themeState.theme) {
  const theme = normalizeThemeMode(themeInput, themeState.theme || "light");
  const profile = DEFAULT_TREE_THEME_PROFILES[theme] || DEFAULT_TREE_THEME_PROFILES.light;
  return cloneTreeThemeProfile(profile);
}

function normalizeTreeThemeProfile(profileInput, themeInput = themeState.theme, fallbackInput = null) {
  const source = profileInput && typeof profileInput === "object" ? profileInput : {};
  const fallback = fallbackInput && typeof fallbackInput === "object"
    ? fallbackInput
    : defaultTreeThemeProfile(themeInput);

  return {
    treeQuestionColor: normalizeTreeColor(source.treeQuestionColor, fallback.treeQuestionColor),
    treeQuestionSizePx: normalizeTreeFontSizePx(source.treeQuestionSizePx, fallback.treeQuestionSizePx),
    treeQuestionBold: normalizeTreeUnderline(source.treeQuestionBold, fallback.treeQuestionBold),
    treeQuestionItalic: normalizeTreeUnderline(source.treeQuestionItalic, fallback.treeQuestionItalic),
    treeQuestionUnderline: normalizeTreeUnderline(source.treeQuestionUnderline, fallback.treeQuestionUnderline),
    treeSolutionColor: normalizeTreeColor(source.treeSolutionColor, fallback.treeSolutionColor),
    treeSolutionSizePx: normalizeTreeFontSizePx(source.treeSolutionSizePx, fallback.treeSolutionSizePx),
    treeSolutionBold: normalizeTreeUnderline(source.treeSolutionBold, fallback.treeSolutionBold),
    treeSolutionItalic: normalizeTreeUnderline(source.treeSolutionItalic, fallback.treeSolutionItalic),
    treeSolutionUnderline: normalizeTreeUnderline(source.treeSolutionUnderline, fallback.treeSolutionUnderline),
    showQuestionTextInTree: normalizeTreeUnderline(source.showQuestionTextInTree, fallback.showQuestionTextInTree),
    treeQuestionTextColor: normalizeTreeColor(source.treeQuestionTextColor, fallback.treeQuestionTextColor),
    treeQuestionTextSizePx: normalizeTreeFontSizePx(source.treeQuestionTextSizePx, fallback.treeQuestionTextSizePx),
    treeQuestionTextBold: normalizeTreeUnderline(source.treeQuestionTextBold, fallback.treeQuestionTextBold),
    treeQuestionTextItalic: normalizeTreeUnderline(source.treeQuestionTextItalic, fallback.treeQuestionTextItalic),
    treeQuestionTextUnderline: normalizeTreeUnderline(source.treeQuestionTextUnderline, fallback.treeQuestionTextUnderline),
    treeHighlightColor: normalizeTreeHighlightColor(source.treeHighlightColor, fallback.treeHighlightColor)
  };
}

function normalizeTreeThemeProfiles(profilesInput) {
  const source = profilesInput && typeof profilesInput === "object" ? profilesInput : {};
  const next = {};
  for (const theme of THEME_MODES) {
    next[theme] = normalizeTreeThemeProfile(source[theme], theme, defaultTreeThemeProfile(theme));
  }
  return next;
}

function cloneTreeThemeProfiles(profilesInput) {
  const source = profilesInput && typeof profilesInput === "object" ? profilesInput : {};
  const next = {};
  for (const theme of THEME_MODES) {
    next[theme] = cloneTreeThemeProfile(source[theme] || defaultTreeThemeProfile(theme));
  }
  return next;
}

function applyTreeThemeProfileToUiSettings(profileInput, themeInput = themeState.theme) {
  const theme = normalizeThemeMode(themeInput, themeState.theme || "light");
  const normalized = normalizeTreeThemeProfile(profileInput, theme, defaultTreeThemeProfile(theme));

  displayPreferences.treeQuestionColor = normalizeTreeColor(normalized.treeQuestionColor, DEFAULT_TREE_QUESTION_COLOR);
  displayPreferences.treeQuestionSizePx = normalizeTreeFontSizePx(normalized.treeQuestionSizePx, DEFAULT_TREE_QUESTION_SIZE_PX);
  displayPreferences.treeQuestionFontWeight = normalizeTreeFontWeight(normalized.treeQuestionBold ? "700" : "400", DEFAULT_TREE_QUESTION_FONT_WEIGHT);
  displayPreferences.treeQuestionFontStyle = normalizeTreeFontStyle(normalized.treeQuestionItalic ? "italic" : "normal", DEFAULT_TREE_QUESTION_FONT_STYLE);
  displayPreferences.treeQuestionUnderline = normalizeTreeUnderline(normalized.treeQuestionUnderline, DEFAULT_TREE_QUESTION_UNDERLINE);

  displayPreferences.treeSolutionColor = normalizeTreeColor(normalized.treeSolutionColor, DEFAULT_TREE_SOLUTION_COLOR);
  displayPreferences.treeSolutionSizePx = normalizeTreeFontSizePx(normalized.treeSolutionSizePx, DEFAULT_TREE_SOLUTION_SIZE_PX);
  displayPreferences.treeSolutionFontWeight = normalizeTreeFontWeight(normalized.treeSolutionBold ? "700" : "400", DEFAULT_TREE_SOLUTION_FONT_WEIGHT);
  displayPreferences.treeSolutionFontStyle = normalizeTreeFontStyle(normalized.treeSolutionItalic ? "italic" : "normal", DEFAULT_TREE_SOLUTION_FONT_STYLE);
  displayPreferences.treeSolutionUnderline = normalizeTreeUnderline(normalized.treeSolutionUnderline, DEFAULT_TREE_SOLUTION_UNDERLINE);

  displayPreferences.showQuestionTextInTree = normalizeTreeUnderline(normalized.showQuestionTextInTree, DEFAULT_SHOW_QUESTION_TEXT_IN_TREE);
  displayPreferences.treeQuestionTextColor = normalizeTreeColor(normalized.treeQuestionTextColor, DEFAULT_TREE_QUESTION_TEXT_COLOR);
  displayPreferences.treeQuestionTextSizePx = normalizeTreeFontSizePx(normalized.treeQuestionTextSizePx, DEFAULT_TREE_QUESTION_TEXT_SIZE_PX);
  displayPreferences.treeQuestionTextFontWeight = normalizeTreeFontWeight(normalized.treeQuestionTextBold ? "700" : "400", DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT);
  displayPreferences.treeQuestionTextFontStyle = normalizeTreeFontStyle(normalized.treeQuestionTextItalic ? "italic" : "normal", DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE);
  displayPreferences.treeQuestionTextUnderline = normalizeTreeUnderline(normalized.treeQuestionTextUnderline, DEFAULT_TREE_QUESTION_TEXT_UNDERLINE);

  displayPreferences.treeHighlightColor = normalizeTreeHighlightColor(
    normalized.treeHighlightColor,
    defaultTreeHighlightColorForTheme(theme)
  );
}

function treeThemeProfileFromUiSettings(themeInput = themeState.theme) {
  const theme = normalizeThemeMode(themeInput, themeState.theme || "light");
  const fallback = defaultTreeThemeProfile(theme);

  return normalizeTreeThemeProfile({
    treeQuestionColor: displayPreferences.treeQuestionColor,
    treeQuestionSizePx: displayPreferences.treeQuestionSizePx,
    treeQuestionBold: normalizeTreeFontWeight(displayPreferences.treeQuestionFontWeight, DEFAULT_TREE_QUESTION_FONT_WEIGHT) >= "700",
    treeQuestionItalic: normalizeTreeFontStyle(displayPreferences.treeQuestionFontStyle, DEFAULT_TREE_QUESTION_FONT_STYLE) === "italic",
    treeQuestionUnderline: normalizeTreeUnderline(displayPreferences.treeQuestionUnderline, DEFAULT_TREE_QUESTION_UNDERLINE),
    treeSolutionColor: displayPreferences.treeSolutionColor,
    treeSolutionSizePx: displayPreferences.treeSolutionSizePx,
    treeSolutionBold: normalizeTreeFontWeight(displayPreferences.treeSolutionFontWeight, DEFAULT_TREE_SOLUTION_FONT_WEIGHT) >= "700",
    treeSolutionItalic: normalizeTreeFontStyle(displayPreferences.treeSolutionFontStyle, DEFAULT_TREE_SOLUTION_FONT_STYLE) === "italic",
    treeSolutionUnderline: normalizeTreeUnderline(displayPreferences.treeSolutionUnderline, DEFAULT_TREE_SOLUTION_UNDERLINE),
    showQuestionTextInTree: normalizeTreeUnderline(displayPreferences.showQuestionTextInTree, DEFAULT_SHOW_QUESTION_TEXT_IN_TREE),
    treeQuestionTextColor: displayPreferences.treeQuestionTextColor,
    treeQuestionTextSizePx: displayPreferences.treeQuestionTextSizePx,
    treeQuestionTextBold: normalizeTreeFontWeight(displayPreferences.treeQuestionTextFontWeight, DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT) >= "700",
    treeQuestionTextItalic: normalizeTreeFontStyle(displayPreferences.treeQuestionTextFontStyle, DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE) === "italic",
    treeQuestionTextUnderline: normalizeTreeUnderline(displayPreferences.treeQuestionTextUnderline, DEFAULT_TREE_QUESTION_TEXT_UNDERLINE),
    treeHighlightColor: displayPreferences.treeHighlightColor
  }, theme, fallback);
}

function persistActiveTreeThemeProfile(themeInput = themeState.theme) {
  const theme = normalizeThemeMode(themeInput, themeState.theme || "light");
  displayPreferences.themeProfiles = normalizeTreeThemeProfiles(displayPreferences.themeProfiles);
  displayPreferences.themeProfiles[theme] = treeThemeProfileFromUiSettings(theme);
}

function normalizeTreeFontStyle(value, fallback = DEFAULT_TREE_QUESTION_FONT_STYLE) {
  const candidate = String(value || "").trim().toLowerCase();
  if (TREE_FONT_STYLE_OPTIONS.includes(candidate)) {
    return candidate;
  }
  const fallbackValue = String(fallback || "").trim().toLowerCase();
  return TREE_FONT_STYLE_OPTIONS.includes(fallbackValue) ? fallbackValue : DEFAULT_TREE_QUESTION_FONT_STYLE;
}

function normalizeTreeFontSizePx(value, fallback = DEFAULT_TREE_QUESTION_SIZE_PX) {
  const fallbackNumber = Number.isFinite(Number(fallback)) ? Number(fallback) : DEFAULT_TREE_QUESTION_SIZE_PX;
  const parsed = Number(value);
  const candidate = Number.isFinite(parsed) ? parsed : fallbackNumber;
  const clamped = Math.min(TREE_FONT_SIZE_MAX, Math.max(TREE_FONT_SIZE_MIN, candidate));
  return Math.round(clamped);
}

function normalizeTreeUnderline(value, fallback = false) {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return Boolean(fallback);
}

function currentAutoContrastStrictness() {
  return normalizeAutoContrastStrictness(displayPreferences.autoContrastStrictness, DEFAULT_AUTO_CONTRAST_STRICTNESS);
}

function applyTreeAppearanceSettings() {
  const root = document.documentElement;
  if (!root) {
    return;
  }

  root.style.setProperty("--kbn-tree-question-color", normalizeTreeColor(displayPreferences.treeQuestionColor, DEFAULT_TREE_QUESTION_COLOR));
  root.style.setProperty("--kbn-tree-solution-color", normalizeTreeColor(displayPreferences.treeSolutionColor, DEFAULT_TREE_SOLUTION_COLOR));
  root.style.setProperty("--kbn-tree-question-font-size", String(normalizeTreeFontSizePx(displayPreferences.treeQuestionSizePx, DEFAULT_TREE_QUESTION_SIZE_PX)) + "px");
  root.style.setProperty("--kbn-tree-solution-font-size", String(normalizeTreeFontSizePx(displayPreferences.treeSolutionSizePx, DEFAULT_TREE_SOLUTION_SIZE_PX)) + "px");
  root.style.setProperty("--kbn-tree-question-font-weight", normalizeTreeFontWeight(displayPreferences.treeQuestionFontWeight, DEFAULT_TREE_QUESTION_FONT_WEIGHT));
  root.style.setProperty("--kbn-tree-question-font-style", normalizeTreeFontStyle(displayPreferences.treeQuestionFontStyle, DEFAULT_TREE_QUESTION_FONT_STYLE));
  root.style.setProperty("--kbn-tree-question-text-decoration", normalizeTreeUnderline(displayPreferences.treeQuestionUnderline, DEFAULT_TREE_QUESTION_UNDERLINE) ? "underline" : "none");
  root.style.setProperty("--kbn-tree-solution-font-weight", normalizeTreeFontWeight(displayPreferences.treeSolutionFontWeight, DEFAULT_TREE_SOLUTION_FONT_WEIGHT));
  root.style.setProperty("--kbn-tree-solution-font-style", normalizeTreeFontStyle(displayPreferences.treeSolutionFontStyle, DEFAULT_TREE_SOLUTION_FONT_STYLE));
  root.style.setProperty("--kbn-tree-solution-text-decoration", normalizeTreeUnderline(displayPreferences.treeSolutionUnderline, DEFAULT_TREE_SOLUTION_UNDERLINE) ? "underline" : "none");
  root.style.setProperty("--kbn-tree-question-text-color", normalizeTreeColor(displayPreferences.treeQuestionTextColor, DEFAULT_TREE_QUESTION_TEXT_COLOR));
  root.style.setProperty("--kbn-tree-question-text-font-size", String(normalizeTreeFontSizePx(displayPreferences.treeQuestionTextSizePx, DEFAULT_TREE_QUESTION_TEXT_SIZE_PX)) + "px");
  root.style.setProperty("--kbn-tree-question-text-font-weight", normalizeTreeFontWeight(displayPreferences.treeQuestionTextFontWeight, DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT));
  root.style.setProperty("--kbn-tree-question-text-font-style", normalizeTreeFontStyle(displayPreferences.treeQuestionTextFontStyle, DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE));
  root.style.setProperty("--kbn-tree-question-text-text-decoration", normalizeTreeUnderline(displayPreferences.treeQuestionTextUnderline, DEFAULT_TREE_QUESTION_TEXT_UNDERLINE) ? "underline" : "none");

  const highlightColor = normalizeTreeHighlightColor(displayPreferences.treeHighlightColor, "");
  if (highlightColor) {
    root.style.setProperty("--kbn-tree-active-bg", highlightColor);
    root.style.setProperty("--kbn-tree-active-shadow", "none");
  } else {
    root.style.removeProperty("--kbn-tree-active-bg");
    root.style.removeProperty("--kbn-tree-active-shadow");
  }
}

const CONTRAST_FIELDS = ["autoContrastFlagBackground", "autoContrastStrictness"];

function applyFlagContrastDefaults(defaults = {}) {
  const stored = settingsState.flagContrastDefaults || { autoContrastFlagBackground: true,
    autoContrastStrictness: DEFAULT_AUTO_CONTRAST_STRICTNESS };
  settingsState.flagContrastDefaults = {
    autoContrastFlagBackground: typeof defaults.autoContrastFlagBackground === "boolean"
      ? defaults.autoContrastFlagBackground : stored.autoContrastFlagBackground,
    autoContrastStrictness: normalizeAutoContrastStrictness(defaults.autoContrastStrictness, stored.autoContrastStrictness)
  };
  Object.assign(displayPreferences, settingsState.flagContrastDefaults);
  if (currentUserHasPermission("settings.manage")) return;
  try {
    const enabled = window.localStorage.getItem(UI_SETTING_STORAGE_KEYS.autoContrastFlagBackground);
    const strictness = window.localStorage.getItem(UI_SETTING_STORAGE_KEYS.autoContrastStrictness);
    if (enabled === "true" || enabled === "false") displayPreferences.autoContrastFlagBackground = enabled === "true";
    if (strictness !== null) displayPreferences.autoContrastStrictness = normalizeAutoContrastStrictness(strictness,
      displayPreferences.autoContrastStrictness);
  } catch {
    // Use the instance defaults when browser storage is unavailable.
  }
}

async function loadUiSettings() {
  const result = await apiRequest("/api/ui/settings");
  applyFlagContrastDefaults(result.ok ? result.uiSettings : undefined);

  const displayResult = await apiRequest("/api/ui/preferences/display");
  const canManageTree = typeof (displayResult && displayResult.canManageTree) === "boolean"
    ? Boolean(displayResult.canManageTree)
    : (authState.auth?.automaticFlagAccess && currentUserHasPermission("content.manage"));
  const display = displayResult && displayResult.ok && displayResult.display && typeof displayResult.display === "object"
    ? displayResult.display
    : {};

  applyDisplayPreferencesToState(display, canManageTree);

  applyTheme(themeState.theme, { persist: true });
  syncAutoContrastControls();
  applyTreeAppearanceSettings();
}

function normalizeThemeMode(themeValue, fallback = "light") {
  const candidate = String(themeValue || "").trim().toLowerCase();
  if (THEME_MODES.includes(candidate)) {
    return candidate;
  }
  return THEME_MODES.includes(fallback) ? fallback : "light";
}

function initializeTheme() {
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  let theme = prefersDark ? "dark" : "light";

  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    theme = normalizeThemeMode(saved, theme);
  } catch {
    // Ignore storage read errors.
  }

  applyTheme(theme, { persist: false });
}

function applyTheme(theme, { persist = true } = {}) {
  const nextTheme = normalizeThemeMode(theme, themeState.theme || "light");
  themeState.theme = nextTheme;

  document.documentElement.setAttribute(
    "data-bs-theme",
    THEME_BOOTSTRAP_MODE[nextTheme] || "light"
  );
  document.documentElement.setAttribute("data-kbn-theme", nextTheme);

  if (!persist) {
    return;
  }

  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
  } catch {
    // Ignore storage write errors.
  }
}

async function openSettingsModal(event) {
  els.settingsMessage.className = "small text-danger";
  els.settingsMessage.textContent = "";
  els.settingsForm.reset();

  syncAutoContrastControls();
  document.getElementById("settingsTreeAppearanceDisclosure").classList.toggle("d-none", !currentUserCanManageTree());
  const global = currentUserHasPermission("settings.manage");
  const canManageBackups = currentUserHasPermission("backups.manage");
  const canManageAudit = currentUserHasPermission("audit.manage");
  const browserContrast = document.getElementById("browserContrastSettings");
  const instanceContrast = document.getElementById("instanceContrastSettings");
  (global ? instanceContrast : browserContrast).append(document.getElementById("settingsAppearanceSection"));
  browserContrast.classList.toggle("d-none", global);
  instanceContrast.classList.toggle("d-none", !global);
  const instanceVisible = global || canManageBackups || canManageAudit;
  document.getElementById("instanceSettingsSection").classList.toggle("d-none", !instanceVisible);
  document.getElementById("settingsJumpToInstance").classList.toggle("d-none", !instanceVisible);
  document.getElementById("settingsAppearanceScope").textContent = global
    ? "Changes apply immediately as defaults. Browser overrides take precedence for their readers."
    : "Changes apply immediately in this browser. Reset to follow the instance defaults again.";
  document.getElementById("settingsResetContrastBtn").textContent = global ? "Restore standard defaults" : "Use instance defaults";
  document.getElementById("settingsApprovalsSection").classList.toggle("d-none", !global);
  document.getElementById("settingsApprovalMessage").textContent = global ? "Loading approval policy…" : "";
  els.settingsFlagEditsRequireApproval.disabled = true;
  document.getElementById("settingsAuditSection").classList.toggle("d-none", !canManageAudit);

  settingsState.settingsTrigger = event?.currentTarget || document.activeElement;
  modals.settings.show();

  if (canManageBackups && els.settingsBackupsSection) {
    els.settingsBackupsSection.classList.remove("d-none");
    setSettingsBackupsMessage("");
  } else if (els.settingsBackupsSection) {
    els.settingsBackupsSection.classList.add("d-none");
    closeSettingsBackupStream();
    if (modals.backupManager) {
      modals.backupManager.hide();
    }
  }

  await Promise.all([
    refreshSettingsAudit(),
    canManageBackups && refreshSettingsBackups(false),
    global && loadApprovalSettings()
  ]);
}

function closeSettingsModal() {
  closeSettingsBackupStream();
  if (modals.backupManager) {
    modals.backupManager.hide();
  }
  if (modals.backupRestoreConfirm) {
    modals.backupRestoreConfirm.hide();
  }
  if (modals.audit) {
    modals.audit.hide();
  }
  if (modals.settings) {
    modals.settings.hide();
  }
}

async function refreshFlagManagement() {
  if (!currentUserHasPermission("flags.manage") || settingsState.loadingFlags) return;
  settingsState.loadingFlags = true;
  els.settingsOpenCreateFlagBtn.disabled = true;
  els.settingsFlagsList.replaceChildren();
  document.getElementById("flagSearchStatus").textContent = "";
  els.settingsFlagsMessage.className = "small mt-3 text-body-secondary";
  els.settingsFlagsMessage.textContent = "Loading flags...";
  try {
    if (await loadSettingsFlags()) {
      els.settingsOpenCreateFlagBtn.disabled = false;
      renderSettingsFlagsList();
    }
  } catch {
    els.settingsFlagsMessage.className = "small mt-3 text-danger";
    els.settingsFlagsMessage.textContent = "Unable to load flags. Try Refresh.";
  } finally {
    settingsState.loadingFlags = false;
  }
}

function openCreateFlagEditorModal() {
  if (!currentUserHasPermission("flags.manage")) return;
  resetSettingsFlagEditor();
  settingsState.flagEditorReturnId = null;
  settingsState.flagEditorBaseline = JSON.stringify(collectSettingsFlagPayload());
  els.usersOverlay.inert = true;
  modals.flagEditor?.show();
}

function closeFlagEditorModal() {
  if (settingsState.flagEditorReady) modals.flagEditor?.hide();
  else settingsState.closeFlagEditorOnReady = true;
}

function onFlagEditorModalHidden() {
  els.usersOverlay.inert = false;
  const id = settingsState.flagEditorReturnId;
  const trigger = id && Array.from(els.settingsFlagsList.querySelectorAll("[data-edit-flag]"))
    .find((button) => button.dataset.editFlag === id);
  resetSettingsFlagEditor();
  settingsState.flagEditorBaseline = null;
  settingsState.flagEditorReady = false;
  settingsState.closeFlagEditorOnReady = false;
  const fallback = els.settingsOpenCreateFlagBtn.disabled ? document.getElementById("usersRefreshBtn") : els.settingsOpenCreateFlagBtn;
  (trigger || fallback).focus();
}

async function onSettingsSubmit(event) {
  event.preventDefault();
  const formElement = event.currentTarget;
  const submit = formElement.querySelector?.('button[type="submit"]');
  if (submit?.disabled) return;
  const message = formElement.id === "passwordChangeForm" ? document.getElementById("passwordChangeMessage") : els.settingsMessage;
  message.className = "small text-danger";
  message.textContent = "";
  const form = new FormData(formElement);
  const oldPassword = String(form.get("oldPassword") || "");
  const newPassword = String(form.get("newPassword") || "");
  const confirmPassword = String(form.get("confirmPassword") || "");

  if (!oldPassword && !newPassword && !confirmPassword) {
    showToast("No password changes submitted.", "warning");
    return;
  }

  if (!oldPassword || !newPassword || !confirmPassword) {
    message.textContent = "Fill all password fields to change password.";
    return;
  }

  if (newPassword !== confirmPassword) {
    message.textContent = "New password confirmation does not match.";
    return;
  }

  if (submit) submit.disabled = true;
  try {
    const result = await apiRequest("/api/user/change-password", {
      method: "POST",
      body: JSON.stringify({ oldPassword, newPassword })
    });
    if (!result.ok) {
      message.textContent = result.message || "Unable to change password.";
      return;
    }
    reloadAfterAuthChange();
  } finally {
    if (submit) submit.disabled = false;
  }
}

function flagEditsRequireApproval() {
  return Boolean(settingsState.approvals.flagEditsRequireApproval);
}

function setFlagApprovalRequirement(value) {
  settingsState.approvals.flagEditsRequireApproval = Boolean(value);
}

async function loadApprovalSettings() {
  if (!(authState.auth && currentUserHasPermission("settings.manage"))) {
    settingsState.approvals.flagEditsRequireApproval = false;
    return;
  }

  const result = await apiRequest("/api/management/approvals/settings");
  const status = document.getElementById("settingsApprovalMessage");
  if (!result.ok) {
    status.textContent = "Unable to load the approval policy. Close and reopen Settings to retry.";
    return;
  }

  settingsState.approvals.flagEditsRequireApproval = Boolean(
    result.settings && result.settings.flagEditsRequireApproval
  );
  els.settingsFlagEditsRequireApproval.checked = settingsState.approvals.flagEditsRequireApproval;
  els.settingsFlagEditsRequireApproval.disabled = false;
  status.textContent = "";
}

async function onSettingsApprovalToggleChanged() {
  if (!(authState.auth && currentUserHasPermission("settings.manage"))) {
    return;
  }

  if (!els.settingsFlagEditsRequireApproval) {
    return;
  }

  const nextValue = Boolean(els.settingsFlagEditsRequireApproval.checked);
  const previous = Boolean(settingsState.approvals.flagEditsRequireApproval);
  const toggle = els.settingsFlagEditsRequireApproval;
  if (toggle.disabled) return;
  const status = document.getElementById("settingsApprovalMessage");
  toggle.disabled = true;
  status.textContent = "Saving approval policy…";
  try {
    const result = await apiRequest("/api/management/approvals/settings", {
      method: "POST",
      body: JSON.stringify({ flagEditsRequireApproval: nextValue })
    });
    if (!result.ok) {
      toggle.checked = previous;
      status.textContent = result.message || "Unable to save the approval policy. Try again.";
      return;
    }
    settingsState.approvals.flagEditsRequireApproval = Boolean(result.settings?.flagEditsRequireApproval);
    toggle.checked = settingsState.approvals.flagEditsRequireApproval;
    status.textContent = "Approval policy saved.";
  } finally {
    toggle.disabled = false;
  }
}

function populateTreeFontSizeSelect(selectElement, selectedValue) {
  if (!selectElement) {
    return;
  }

  const normalizedSelected = normalizeTreeFontSizePx(selectedValue, DEFAULT_TREE_QUESTION_SIZE_PX);
  if (!selectElement.options.length) {
    for (let size = TREE_FONT_SIZE_MIN; size <= TREE_FONT_SIZE_MAX; size += 1) {
      const option = document.createElement("option");
      option.value = String(size);
      option.textContent = String(size);
      selectElement.append(option);
    }
  }

  selectElement.value = String(normalizedSelected);
}

function setTreeStyleToggleState(button, active) {
  if (!button) {
    return;
  }

  button.classList.toggle("active", Boolean(active));
  button.setAttribute("aria-pressed", Boolean(active) ? "true" : "false");
}

function syncTreeStyleToggleButtons() {
  setTreeStyleToggleState(els.settingsTreeQuestionBold, normalizeTreeFontWeight(displayPreferences.treeQuestionFontWeight, DEFAULT_TREE_QUESTION_FONT_WEIGHT) >= "700");
  setTreeStyleToggleState(els.settingsTreeQuestionItalic, normalizeTreeFontStyle(displayPreferences.treeQuestionFontStyle, DEFAULT_TREE_QUESTION_FONT_STYLE) === "italic");
  setTreeStyleToggleState(els.settingsTreeQuestionUnderline, normalizeTreeUnderline(displayPreferences.treeQuestionUnderline, DEFAULT_TREE_QUESTION_UNDERLINE));

  setTreeStyleToggleState(els.settingsTreeSolutionBold, normalizeTreeFontWeight(displayPreferences.treeSolutionFontWeight, DEFAULT_TREE_SOLUTION_FONT_WEIGHT) >= "700");
  setTreeStyleToggleState(els.settingsTreeSolutionItalic, normalizeTreeFontStyle(displayPreferences.treeSolutionFontStyle, DEFAULT_TREE_SOLUTION_FONT_STYLE) === "italic");
  setTreeStyleToggleState(els.settingsTreeSolutionUnderline, normalizeTreeUnderline(displayPreferences.treeSolutionUnderline, DEFAULT_TREE_SOLUTION_UNDERLINE));

  setTreeStyleToggleState(els.settingsTreeQuestionTextBold, normalizeTreeFontWeight(displayPreferences.treeQuestionTextFontWeight, DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT) >= "700");
  setTreeStyleToggleState(els.settingsTreeQuestionTextItalic, normalizeTreeFontStyle(displayPreferences.treeQuestionTextFontStyle, DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE) === "italic");
  setTreeStyleToggleState(els.settingsTreeQuestionTextUnderline, normalizeTreeUnderline(displayPreferences.treeQuestionTextUnderline, DEFAULT_TREE_QUESTION_TEXT_UNDERLINE));
}

function syncQuestionTextSublineControls() {
  const enabled = Boolean(
    els.settingsShowQuestionTextInTree && els.settingsShowQuestionTextInTree.checked
  );

  if (els.settingsTreeQuestionTextSection) {
    els.settingsTreeQuestionTextSection.classList.toggle("kbn-tree-style-card-disabled", !enabled);
  }

  [
    els.settingsTreeQuestionTextColor,
    els.settingsTreeQuestionTextSize,
    els.settingsTreeQuestionTextBold,
    els.settingsTreeQuestionTextItalic,
    els.settingsTreeQuestionTextUnderline
  ].forEach((el) => {
    if (!el) {
      return;
    }
    el.disabled = !enabled;
  });
}

function syncAutoContrastControls() {
  if (els.settingsAutoContrastFlagBackground) {
    els.settingsAutoContrastFlagBackground.checked = Boolean(displayPreferences.autoContrastFlagBackground);
  }

  if (els.settingsThemeMode) {
    els.settingsThemeMode.value = normalizeThemeMode(themeState.theme, "light");
  }

  if (els.settingsShowQuestionTextInTree) {
    els.settingsShowQuestionTextInTree.checked = normalizeTreeUnderline(
      displayPreferences.showQuestionTextInTree,
      DEFAULT_SHOW_QUESTION_TEXT_IN_TREE
    );
  }

  if (els.settingsTreeQuestionColor) {
    els.settingsTreeQuestionColor.value = normalizeTreeColor(displayPreferences.treeQuestionColor, DEFAULT_TREE_QUESTION_COLOR);
  }
  if (els.settingsTreeSolutionColor) {
    els.settingsTreeSolutionColor.value = normalizeTreeColor(displayPreferences.treeSolutionColor, DEFAULT_TREE_SOLUTION_COLOR);
  }
  if (els.settingsTreeQuestionTextColor) {
    els.settingsTreeQuestionTextColor.value = normalizeTreeColor(displayPreferences.treeQuestionTextColor, DEFAULT_TREE_QUESTION_TEXT_COLOR);
  }

  populateTreeFontSizeSelect(els.settingsTreeQuestionSize, displayPreferences.treeQuestionSizePx);
  populateTreeFontSizeSelect(els.settingsTreeSolutionSize, displayPreferences.treeSolutionSizePx);
  populateTreeFontSizeSelect(els.settingsTreeQuestionTextSize, displayPreferences.treeQuestionTextSizePx);

  if (els.settingsTreeHighlightColor) {
    els.settingsTreeHighlightColor.value = normalizeTreeHighlightColor(
      displayPreferences.treeHighlightColor,
      defaultTreeHighlightColorForTheme(themeState.theme)
    );
  }

  syncTreeStyleToggleButtons();
  syncQuestionTextSublineControls();

  if (els.settingsAutoContrastStrictness) {
    els.settingsAutoContrastStrictness.min = String(AUTO_CONTRAST_STRICTNESS_MIN);
    els.settingsAutoContrastStrictness.max = String(AUTO_CONTRAST_STRICTNESS_MAX);
    els.settingsAutoContrastStrictness.step = String(AUTO_CONTRAST_STRICTNESS_STEP);
    els.settingsAutoContrastStrictness.value = String(currentAutoContrastStrictness());
    document.getElementById("settingsContrastValue").textContent = currentAutoContrastStrictness().toFixed(1) + ":1";
  }

  syncDisplaySettingsLayout();
  syncSettingsFlagBackgroundInputState();
}

function syncDisplaySettingsLayout() {
  if (!els.settingsAutoContrastStrictnessWrap) {
    return;
  }

  const autoContrastEnabled = Boolean(
    els.settingsAutoContrastFlagBackground && els.settingsAutoContrastFlagBackground.checked
  );
  els.settingsAutoContrastStrictnessWrap.classList.toggle("d-none", !autoContrastEnabled);
}

function refreshFlagDependentRender() {
  renderSteps();
  renderSolution();

  if (els.flagManagementPanel && !els.flagManagementPanel.classList.contains("d-none")) {
    renderSettingsFlagPreview();
    renderSettingsFlagsList();
  }

  const selection = getTreeSelection();
  if (isTreeOpen() && selection?.scope === "kb" && selection.type === "terminal") {
    renderAdminSelection().catch(() => {});
  }
}

function onSettingsAutoContrastToggled() {
  return saveFlagContrast({ autoContrastFlagBackground: els.settingsAutoContrastFlagBackground.checked });
}

function onSettingsAutoContrastStrictnessChanged() {
  return saveFlagContrast({ autoContrastStrictness: normalizeAutoContrastStrictness(els.settingsAutoContrastStrictness.value) });
}

async function saveFlagContrast(patch, reset = false) {
  if (settingsState.savingContrast) return;
  const global = currentUserHasPermission("settings.manage");
  const status = document.getElementById("settingsContrastMessage");
  const resetButton = document.getElementById("settingsResetContrastBtn");
  const controls = [els.settingsAutoContrastFlagBackground, els.settingsAutoContrastStrictness, resetButton];
  const trigger = document.activeElement;
  settingsState.savingContrast = true;
  controls.forEach((control) => { control.disabled = true; });
  status.classList.remove("text-danger");
  status.textContent = "Saving flag contrast…";
  try {
    if (global || reset) {
      const result = global
        ? await apiRequest("/api/management/flags/settings", { method: "POST", body: JSON.stringify(patch) })
        : await apiRequest("/api/ui/settings");
      if (!result.ok || !result.uiSettings) throw new Error(result.message || "Unable to load or save flag contrast. Try again.");
      if (!global) for (const key of CONTRAST_FIELDS) window.localStorage.removeItem(UI_SETTING_STORAGE_KEYS[key]);
      applyFlagContrastDefaults(result.uiSettings);
    } else {
      for (const [key, value] of Object.entries(patch)) window.localStorage.setItem(UI_SETTING_STORAGE_KEYS[key], String(value));
      applyFlagContrastDefaults();
    }
    status.textContent = global ? "Instance defaults saved." : reset ? "Using instance defaults." : "Saved in this browser.";
    refreshFlagDependentRender();
  } catch (error) {
    status.classList.add("text-danger");
    status.textContent = error.message || "Unable to save flag contrast. Try again.";
  } finally {
    controls.forEach((control) => { control.disabled = false; });
    settingsState.savingContrast = false;
    syncAutoContrastControls();
    if (document.activeElement === document.body) trigger?.focus();
  }
}

function ensureSettingsFlagColorInput(colorValue = "") {
  if (!els.settingsFlagColor) {
    return;
  }

  const normalized = normalizeFlagColorClass(colorValue || els.settingsFlagColor.value);
  if (normalized && HEX_COLOR_PATTERN.test(normalized)) {
    els.settingsFlagColor.value = normalized;
    return;
  }

  if (normalized && BOOTSTRAP_TEXT_COLOR_TO_HEX[normalized]) {
    els.settingsFlagColor.value = BOOTSTRAP_TEXT_COLOR_TO_HEX[normalized];
    return;
  }

  els.settingsFlagColor.value = DEFAULT_FLAG_COLOR;
}

function ensureSettingsFlagBackgroundInput(backgroundColor = "") {
  if (!els.settingsFlagBackgroundEnabled || !els.settingsFlagBackgroundColor) {
    return;
  }

  const normalized = normalizeFlagBackgroundColor(backgroundColor);
  const hasCustom = Boolean(normalized);
  els.settingsFlagBackgroundEnabled.checked = hasCustom;
  els.settingsFlagBackgroundColor.value = hasCustom ? normalized : DEFAULT_FLAG_BACKGROUND_COLOR;
  syncSettingsFlagBackgroundInputState();
}

function syncSettingsFlagBackgroundInputState() {
  if (!els.settingsFlagBackgroundEnabled || !els.settingsFlagBackgroundColor) {
    return;
  }

  els.settingsFlagBackgroundColor.disabled = !els.settingsFlagBackgroundEnabled.checked;
}

function onSettingsFlagBackgroundEnabledChanged() {
  syncSettingsFlagBackgroundInputState();
  renderSettingsFlagPreview();
}

function setSettingsFlagIcon(iconClass) {
  if (!els.settingsFlagIcon) {
    return;
  }

  els.settingsFlagIcon.value = safeFlagIconClass(iconClass);
  ensureSettingsIconOptions();
  if (iconClass) {
    const selected = els.settingsFlagIconGrid.querySelector('[aria-pressed="true"]');
    selected?.focus({ preventScroll: true });
  }
  renderSettingsFlagPreview();
}

function ensureSettingsIconOptions() {
  if (!els.settingsFlagIcon || !els.settingsFlagIconGrid) {
    return;
  }

  const icons = Array.isArray(settingsState.allowedIconClasses) && settingsState.allowedIconClasses.length
    ? settingsState.allowedIconClasses
    : [...BOOTSTRAP_ICON_CLASSES];

  let current = safeFlagIconClass(els.settingsFlagIcon.value);
  if (current && !icons.includes(current)) {
    current = "";
    els.settingsFlagIcon.value = "";
  }

  const query = String(els.settingsFlagIconSearch ? els.settingsFlagIconSearch.value : "")
    .trim()
    .toLowerCase();

  const filtered = query
    ? icons.filter((iconClass) => iconClass.toLowerCase().includes(query))
    : icons;

  els.settingsFlagIconGrid.innerHTML = "";

  const limit = 36;
  document.getElementById("settingsFlagIconResults").textContent = !filtered.length ? "No matching icons." :
    filtered.length > limit ? `Showing ${limit} of ${filtered.length} icons. Search to narrow the results.` : "";
  filtered.slice(0, limit).forEach((iconClass) => {
    const safeIcon = safeFlagIconClass(iconClass);
    if (!safeIcon) {
      return;
    }

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `kbn-icon-btn${safeIcon === current ? " active" : ""}`;
    const label = safeIcon.slice(3).replaceAll("-", " ");
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-pressed", String(safeIcon === current));
    btn.innerHTML = `<i class="bi ${safeIcon}" aria-hidden="true"></i>`;
    btn.addEventListener("click", () => setSettingsFlagIcon(safeIcon));
    els.settingsFlagIconGrid.append(btn);
  });

  if (els.settingsFlagIconCurrent) {
    if (current) {
      els.settingsFlagIconCurrent.classList.remove("text-secondary");
      els.settingsFlagIconCurrent.innerHTML = `<i class="bi ${current}" aria-hidden="true"></i>`;
      els.settingsFlagIconCurrent.setAttribute("title", current);
    } else {
      els.settingsFlagIconCurrent.classList.add("text-secondary");
      els.settingsFlagIconCurrent.innerHTML = '<i class="bi bi-dash" aria-hidden="true"></i>';
      els.settingsFlagIconCurrent.setAttribute("title", "No icon");
    }
  }

  if (els.settingsFlagIconClear) {
    els.settingsFlagIconClear.classList.toggle("active", !current);
  }
}

function collectSettingsFlagPayload() {
  const backgroundEnabled = Boolean(els.settingsFlagBackgroundEnabled && els.settingsFlagBackgroundEnabled.checked);
  const backgroundCandidate = els.settingsFlagBackgroundColor ? els.settingsFlagBackgroundColor.value : DEFAULT_FLAG_BACKGROUND_COLOR;
  const normalizedBackground = normalizeFlagBackgroundColor(backgroundCandidate);

  return {
    name: String(els.settingsFlagName ? els.settingsFlagName.value : "").trim(),
    message: String(els.settingsFlagMessage ? els.settingsFlagMessage.value : "").trim(),
    colorClass: normalizeFlagColorClass(els.settingsFlagColor ? els.settingsFlagColor.value : DEFAULT_FLAG_COLOR) || DEFAULT_FLAG_COLOR,
    backgroundColor: backgroundEnabled ? (normalizedBackground || DEFAULT_FLAG_BACKGROUND_COLOR) : "",
    iconClass: safeFlagIconClass(els.settingsFlagIcon ? els.settingsFlagIcon.value : "")
  };
}

function resetSettingsFlagEditor() {
  settingsState.editingFlagId = null;

  if (els.settingsFlagForm) {
    els.settingsFlagForm.reset();
  }
  if (els.settingsFlagIconSearch) {
    els.settingsFlagIconSearch.value = "";
  }
  if (els.settingsFlagIcon) {
    els.settingsFlagIcon.value = "";
  }

  ensureSettingsFlagColorInput();
  ensureSettingsFlagBackgroundInput("");
  ensureSettingsIconOptions();


  if (els.settingsFlagFormTitle) {
    els.settingsFlagFormTitle.textContent = "Create Flag";
  }
  if (els.settingsFlagSaveBtn) {
    els.settingsFlagSaveBtn.textContent = "Create Flag";
  }
  if (els.settingsFlagCancelBtn) {
    els.settingsFlagCancelBtn.textContent = "Cancel";
  }
  if (els.settingsFlagFormMessage) {
    els.settingsFlagFormMessage.className = "small text-danger";
    els.settingsFlagFormMessage.textContent = "";
  }

  renderSettingsFlagPreview();
}

function startSettingsFlagEdit(flag) {
  if (!currentUserHasPermission("flags.manage")) return;
  settingsState.editingFlagId = flag.id;
  settingsState.flagEditorReturnId = flag.id;

  if (els.settingsFlagName) {
    els.settingsFlagName.value = flag.name;
  }
  if (els.settingsFlagMessage) {
    els.settingsFlagMessage.value = flag.message || "";
  }
  ensureSettingsFlagColorInput(flag.colorClass);
  ensureSettingsFlagBackgroundInput(flag.backgroundColor || "");
  if (els.settingsFlagIconSearch) {
    els.settingsFlagIconSearch.value = "";
  }
  if (els.settingsFlagIcon) {
    els.settingsFlagIcon.value = safeFlagIconClass(flag.iconClass || "") || "";
  }
  ensureSettingsIconOptions();


  if (els.settingsFlagFormTitle) {
    els.settingsFlagFormTitle.textContent = "Edit " + flag.name;
  }
  if (els.settingsFlagSaveBtn) {
    els.settingsFlagSaveBtn.textContent = "Save Flag";
  }
  if (els.settingsFlagCancelBtn) {
    els.settingsFlagCancelBtn.textContent = "Cancel";
  }
  if (els.settingsFlagFormMessage) {
    els.settingsFlagFormMessage.className = "small text-danger";
    els.settingsFlagFormMessage.textContent = "";
  }

  renderSettingsFlagPreview();
  settingsState.flagEditorBaseline = JSON.stringify(collectSettingsFlagPayload());

  if (modals.flagEditor) {
    els.usersOverlay.inert = true;
    modals.flagEditor.show();
  }
}

function renderSettingsFlagPreview() {
  if (!els.settingsFlagPreview) {
    return;
  }

  const payload = collectSettingsFlagPayload();
  const name = payload.name || "Flag name";
  const colorMeta = flagColorMeta(payload.colorClass, "text-secondary", payload.backgroundColor);
  const iconHtml = flagIconHtml(payload.iconClass, "me-1");

  const nameHtml = flagTextHtml(escapeHtml(name), colorMeta, "fw-semibold");
  const messageHtml = flagTextHtml(
    `${iconHtml}${escapeHtml(payload.message || "User-facing message preview")}`,
    colorMeta,
    "",
    { fillWidth: true }
  );

  els.settingsFlagPreview.innerHTML = `<div>${nameHtml}</div>
    <div>${messageHtml}</div>`;
}

function renderSettingsFlagsList() {
  if (!els.settingsFlagsList) {
    return;
  }

  els.settingsFlagsList.innerHTML = "";
  const all = Array.isArray(settingsState.flags) ? settingsState.flags : [];
  const query = document.getElementById("flagSearch").value.trim().toLocaleLowerCase();
  const flags = all.filter((flag) => flag.name.toLocaleLowerCase().includes(query));
  document.getElementById("flagSearchStatus").textContent = flags.length ? "" :
    all.length ? "No flags match your search." : "No flags yet. Create a flag to restrict access to selected content.";
  if (!flags.length) {
    return;
  }

  flags.forEach((flag) => {
    const row = document.createElement("article");
    row.className = "kbn-account-card";

    const colorMeta = flagColorMeta(flag.colorClass, "text-secondary", flag.backgroundColor);
    const iconHtml = flagIconHtml(flag.iconClass, "me-1");
    const nameHtml = flagTextHtml(escapeHtml(flag.name), colorMeta, "fw-semibold");
    const messageHtml = flag.message ? flagTextHtml(escapeHtml(flag.message), colorMeta, "small") : "";

    row.innerHTML = `<div class="kbn-account-identity">
      <h4 class="h6 mb-0">${iconHtml}${nameHtml}</h4>
      ${messageHtml ? `<div>${messageHtml}</div>` : ""}
    </div><div class="kbn-account-actions" role="group" aria-label="Actions for ${escapeHtml(flag.name)}"></div>`;

    const actions = row.querySelector(".kbn-account-actions");
    const edit = buildButton("Edit", "btn-outline-primary btn-sm", () => startSettingsFlagEdit(flag));
    edit.dataset.editFlag = flag.id;
    actions.append(edit);
    if (canInspectFlagAssignments(flag)) {
      for (const [view, label] of [["roles", "Role grants"], ["accounts", "Account access"]]) {
        const link = buildButton(label, "btn-outline-secondary btn-sm", (event) => showFlagAssignments(flag, view, event.currentTarget));
        link.dataset.flagAssignments = view;
        link.dataset.flagId = flag.id;
        link.setAttribute("aria-label", label + " for " + flag.name);
        actions.append(link);
      }
    }
    if (flag.canDelete) actions.append(buildButton("Delete", "btn-outline-danger btn-sm",
      (event) => reviewFlagDeletion(flag, event.currentTarget)));

    els.settingsFlagsList.append(row);
  });
}

async function reviewFlagDeletion(flag, button) {
  if (!currentUserHasPermission("flags.manage") || !button || button.disabled) return;
  button.disabled = true;
  els.settingsFlagsMessage.className = "small mt-3 text-danger";
  els.settingsFlagsMessage.textContent = "";
  try {
    const post = (action, body) => apiRequest("/api/management/flags/" + action, {
      method: "POST", body: JSON.stringify(body)
    });
    const plan = await post("delete-plan", { id: flag.id });
    if (!plan.ok) {
      els.settingsFlagsMessage.textContent = plan.message || "Deletion is unavailable.";
      return;
    }
    if (!button.isConnected || !await showApplicationDialog({
      title: "Delete " + flag.name + "?",
      message: plan.warning,
      sections: [{ heading: "Affected content", items: [
        "Live items: " + plan.counts.live, "Retained items: " + plan.counts.retained
      ] }],
      confirmLabel: "Delete flag",
      tone: "danger",
      trigger: button
    })) return;
    const result = await post("delete", { id: flag.id, version: plan.version });
    if (!result.ok) {
      els.settingsFlagsMessage.textContent = result.message || "Unable to delete the flag. Review deletion again.";
      return;
    }
    reloadAfterAuthChange();
  } catch {
    els.settingsFlagsMessage.textContent = "Unable to confirm deletion. Refresh before trying again.";
  } finally {
    button.disabled = false;
    if (button.isConnected) button.focus();
  }
}

async function loadSettingsFlags() {
  const previousAutoContrast = Boolean(displayPreferences.autoContrastFlagBackground);
  const previousStrictness = currentAutoContrastStrictness();
  const result = await apiRequest("/api/management/flags/");
  if (!result.ok) {
    if (els.settingsFlagsMessage) {
      els.settingsFlagsMessage.className = "small mt-3 text-danger";
      els.settingsFlagsMessage.textContent = result.message || "Unable to load flags. Try Refresh.";
    }
    settingsState.flags = [];
    return false;
  }

  settingsState.flags = Array.isArray(result.flags) ? result.flags : [];
  applyFlagContrastDefaults(result.uiSettings);

  syncAutoContrastControls();
  const serverIcons = Array.isArray(result.allowedIconClasses)
    ? result.allowedIconClasses.filter((value) => typeof value === "string" && value.trim())
    : [];
  if (serverIcons.length) {
    settingsState.allowedIconClasses = [...new Set([...settingsState.allowedIconClasses, ...serverIcons])]
      .sort((a, b) => a.localeCompare(b));
  } else if (!settingsState.allowedIconClasses.length) {
    settingsState.allowedIconClasses = [...BOOTSTRAP_ICON_CLASSES];
  }

  ensureSettingsFlagColorInput();
  ensureSettingsFlagBackgroundInput();
  ensureSettingsIconOptions();
  if (els.settingsFlagsMessage) {
    els.settingsFlagsMessage.className = "small mt-3 text-danger";
    els.settingsFlagsMessage.textContent = "";
  }

  if (
    previousAutoContrast !== Boolean(displayPreferences.autoContrastFlagBackground)
    || previousStrictness !== currentAutoContrastStrictness()
  ) {
    renderSteps();
    renderSolution();
  }
  return true;
}

async function onSettingsFlagSubmit(event) {
  event.preventDefault();
  if (!currentUserHasPermission("flags.manage")) return;

  if (els.settingsFlagFormMessage) {
    els.settingsFlagFormMessage.className = "small text-danger";
    els.settingsFlagFormMessage.textContent = "";
  }

  const payload = collectSettingsFlagPayload();
  const isEdit = Boolean(settingsState.editingFlagId);
  const endpoint = isEdit ? "/api/management/flags/update" : "/api/management/flags/";
  const body = isEdit
    ? { ...payload, id: settingsState.editingFlagId }
    : payload;

  const button = els.settingsFlagSaveBtn;
  if (button.disabled) return;
  button.disabled = true;
  try {
    const result = await apiRequest(endpoint, { method: "POST", body: JSON.stringify(body) });
    if (!result.ok) {
      els.settingsFlagFormMessage.textContent = result.message || "Unable to save flag.";
      return;
    }
    const message = isEdit ? "Flag updated." : "Flag created.";
    settingsState.flagEditorReturnId = result.flag?.id || settingsState.flagEditorReturnId;
    await refreshFlagManagement();
    settingsState.flagEditorBaseline = JSON.stringify(collectSettingsFlagPayload());
    button.disabled = false;
    closeFlagEditorModal();
    if (els.settingsOpenCreateFlagBtn.disabled) {
      els.settingsFlagsMessage.textContent = message + " Try Refresh to reload the list.";
    } else {
      els.settingsFlagsMessage.className = "small mt-3 text-success";
      els.settingsFlagsMessage.textContent = message;
    }
  } catch {
    els.settingsFlagFormMessage.textContent = "Unable to save flag. Check the connection and try again.";
  } finally { button.disabled = false; }
}

function normalizeFlagColorClass(colorClass) {
  const candidate = String(colorClass || "").trim();
  if (!candidate) {
    return "";
  }
  if (HEX_COLOR_PATTERN.test(candidate)) {
    return candidate.toLowerCase();
  }
  return BOOTSTRAP_TEXT_COLOR_CLASSES.includes(candidate) ? candidate : "";
}

function normalizeFlagBackgroundColor(backgroundColor) {
  const candidate = String(backgroundColor || "").trim();
  if (!candidate) {
    return "";
  }
  if (!HEX_COLOR_PATTERN.test(candidate)) {
    return "";
  }
  return candidate.toLowerCase();
}

function resolveFlagColorHex(normalizedColorClass) {
  if (normalizedColorClass && HEX_COLOR_PATTERN.test(normalizedColorClass)) {
    return normalizedColorClass;
  }

  return String(
    BOOTSTRAP_TEXT_COLOR_TO_HEX[normalizedColorClass]
    || BOOTSTRAP_TEXT_COLOR_TO_HEX["text-secondary"]
    || DEFAULT_FLAG_COLOR
  ).toLowerCase();
}

function activeThemeSurfaceHex() {
  const themeKey = normalizeThemeMode(themeState.theme, "light");
  return THEME_SURFACE_HEX[themeKey] || THEME_SURFACE_HEX.light;
}

function hexToRgb(hexValue) {
  const normalized = String(hexValue || "").trim().toLowerCase();
  if (!HEX_COLOR_PATTERN.test(normalized)) {
    return null;
  }

  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16)
  };
}

function relativeLuminance(rgb) {
  if (!rgb) {
    return 0;
  }

  const linearize = (value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };

  return (0.2126 * linearize(rgb.r)) + (0.7152 * linearize(rgb.g)) + (0.0722 * linearize(rgb.b));
}

function contrastRatioHex(firstHex, secondHex) {
  const first = hexToRgb(firstHex);
  const second = hexToRgb(secondHex);
  if (!first || !second) {
    return 1;
  }

  const firstLum = relativeLuminance(first);
  const secondLum = relativeLuminance(second);
  const lighter = Math.max(firstLum, secondLum);
  const darker = Math.min(firstLum, secondLum);
  return (lighter + 0.05) / (darker + 0.05);
}

function pickFlagChipBackground(textHex) {
  const themeKey = normalizeThemeMode(themeState.theme, "light");
  const candidates = THEME_CHIP_BACKGROUNDS[themeKey] || LIGHT_THEME_CHIP_BACKGROUNDS;

  let bestCandidate = candidates[0];
  let bestContrast = 0;

  for (const candidate of candidates) {
    const ratio = contrastRatioHex(textHex, candidate);
    if (ratio > bestContrast) {
      bestContrast = ratio;
      bestCandidate = candidate;
    }
    if (ratio >= currentAutoContrastStrictness()) {
      return candidate;
    }
  }

  const whiteRatio = contrastRatioHex(textHex, "#ffffff");
  const blackRatio = contrastRatioHex(textHex, "#000000");
  return whiteRatio >= blackRatio ? "#ffffff" : "#000000";
}

function flagColorMeta(colorClass, fallbackClass = "text-secondary", backgroundColor = "") {
  const normalized = normalizeFlagColorClass(colorClass);
  const classColor = normalized && !HEX_COLOR_PATTERN.test(normalized) ? normalized : "";
  const inlineColor = normalized && HEX_COLOR_PATTERN.test(normalized) ? normalized : "";
  const className = classColor || (inlineColor ? "" : fallbackClass);
  const colorHex = resolveFlagColorHex(normalized || fallbackClass);
  const baseContrast = contrastRatioHex(colorHex, activeThemeSurfaceHex());
  const manualBackground = normalizeFlagBackgroundColor(backgroundColor);
  const autoContrastEnabled = displayPreferences.autoContrastFlagBackground !== false;
  const autoBackground = baseContrast < currentAutoContrastStrictness() ? pickFlagChipBackground(colorHex) : "";
  const chipBackground = autoContrastEnabled ? autoBackground : manualBackground;
  const needsChip = Boolean(chipBackground);

  return {
    className,
    styleColor: inlineColor,
    styleAttr: inlineColor ? ` style="color: ${inlineColor};"` : "",
    colorHex,
    needsChip,
    chipBackground
  };
}

function flagTextHtml(contentHtml, colorMeta, extraClass = "", options = {}) {
  const fillWidth = Boolean(options && options.fillWidth);

  const classes = [];
  if (extraClass) {
    classes.push(extraClass);
  }
  if (colorMeta && colorMeta.className) {
    classes.push(colorMeta.className);
  }
  if (colorMeta && colorMeta.needsChip) {
    classes.push("kbn-flag-chip");
    if (fillWidth) {
      classes.push("kbn-flag-chip-fill");
    }
  }

  const styleParts = [];
  if (colorMeta && colorMeta.styleColor) {
    styleParts.push(`color: ${colorMeta.styleColor};`);
  }
  if (colorMeta && colorMeta.needsChip && colorMeta.chipBackground) {
    styleParts.push(`background-color: ${colorMeta.chipBackground};`);
  }

  const classAttr = classes.length ? ` class="${classes.join(" ")}"` : "";
  const styleAttr = styleParts.length ? ` style="${styleParts.join(" ")}"` : "";
  return `<span${classAttr}${styleAttr}>${contentHtml}</span>`;
}

function safeFlagIconClass(iconClass) {
  const candidate = String(iconClass || "").trim();
  const allowed = Array.isArray(settingsState.allowedIconClasses) && settingsState.allowedIconClasses.length
    ? settingsState.allowedIconClasses
    : BOOTSTRAP_ICON_CLASSES;
  return allowed.includes(candidate) ? candidate : "";
}

function flagIconHtml(iconClass, spacingClass = "me-2") {
  const safeIcon = safeFlagIconClass(iconClass);
  if (!safeIcon) {
    return "";
  }
  const safeSpacing = String(spacingClass || "").trim();
  const spacing = safeSpacing ? `${safeSpacing} ` : "";
  return `<i class="bi ${safeIcon} ${spacing}" aria-hidden="true"></i>`;
}

function optionSelectorFlags(option) {
  if (!option || typeof option !== "object" || !option.terminal) {
    return [];
  }

  const ordered = [];
  const seen = new Set();

  const appendFlag = (flag, blocking = false) => {
    if (!flag || typeof flag !== "object") {
      return;
    }

    const name = typeof flag.name === "string" ? flag.name.trim() : "";
    const message = typeof flag.message === "string" ? flag.message.trim() : "";
    const dedupeKey = name || `${String(flag.iconClass || "").trim()}|${String(flag.colorClass || "").trim()}|${String(flag.backgroundColor || "").trim()}|${message}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);

    const fallbackIcon = safeFlagIconClass("bi-flag");
    const iconClass = safeFlagIconClass(flag.iconClass) || fallbackIcon;
    if (!iconClass) {
      return;
    }

    ordered.push({
      name: name || "Flag",
      message,
      colorClass: normalizeFlagColorClass(flag.colorClass),
      backgroundColor: normalizeFlagBackgroundColor(flag.backgroundColor),
      iconClass,
      blocking: Boolean(blocking)
    });
  };

  if (option.restricted && option.blockingFlag) {
    appendFlag(option.blockingFlag, true);
  }

  const flags = Array.isArray(option.flags) ? option.flags : [];
  for (const flag of flags) {
    appendFlag(flag, false);
  }

  return ordered;
}

function currentUserCanManageTree() {
  return (authState.auth?.automaticFlagAccess && currentUserHasPermission("content.manage"));
}

function applyDisplayPreferencesToState(displayInput, canManageTree = currentUserCanManageTree()) {
  const display = displayInput && typeof displayInput === "object" ? displayInput : {};

  themeState.theme = normalizeThemeMode(display.theme, themeState.theme || "light");

  if (!canManageTree) {
    return;
  }

  let themeProfiles = null;
  if (display.themeProfiles && typeof display.themeProfiles === "object") {
    themeProfiles = normalizeTreeThemeProfiles(display.themeProfiles);
  } else {
    themeProfiles = cloneTreeThemeProfiles(DEFAULT_TREE_THEME_PROFILES);
    themeProfiles[themeState.theme] = normalizeTreeThemeProfile(
      display,
      themeState.theme,
      defaultTreeThemeProfile(themeState.theme)
    );
  }

  displayPreferences.themeProfiles = themeProfiles;
  applyTreeThemeProfileToUiSettings(themeProfiles[themeState.theme], themeState.theme);
  persistActiveTreeThemeProfile(themeState.theme);
}

function buildDisplayPreferencePatchFromState() {
  persistActiveTreeThemeProfile(themeState.theme);
  const theme = normalizeThemeMode(themeState.theme, "light");
  const profile = displayPreferences.themeProfiles
    && typeof displayPreferences.themeProfiles === "object"
    && displayPreferences.themeProfiles[theme]
    ? displayPreferences.themeProfiles[theme]
    : defaultTreeThemeProfile(theme);

  return {
    theme,
    treeQuestionColor: normalizeTreeColor(profile.treeQuestionColor, DEFAULT_TREE_QUESTION_COLOR),
    treeQuestionSizePx: normalizeTreeFontSizePx(profile.treeQuestionSizePx, DEFAULT_TREE_QUESTION_SIZE_PX),
    treeQuestionBold: normalizeTreeUnderline(profile.treeQuestionBold, DEFAULT_TREE_QUESTION_FONT_WEIGHT === "700"),
    treeQuestionItalic: normalizeTreeUnderline(profile.treeQuestionItalic, DEFAULT_TREE_QUESTION_FONT_STYLE === "italic"),
    treeQuestionUnderline: normalizeTreeUnderline(profile.treeQuestionUnderline, DEFAULT_TREE_QUESTION_UNDERLINE),
    treeSolutionColor: normalizeTreeColor(profile.treeSolutionColor, DEFAULT_TREE_SOLUTION_COLOR),
    treeSolutionSizePx: normalizeTreeFontSizePx(profile.treeSolutionSizePx, DEFAULT_TREE_SOLUTION_SIZE_PX),
    treeSolutionBold: normalizeTreeUnderline(profile.treeSolutionBold, DEFAULT_TREE_SOLUTION_FONT_WEIGHT === "700"),
    treeSolutionItalic: normalizeTreeUnderline(profile.treeSolutionItalic, DEFAULT_TREE_SOLUTION_FONT_STYLE === "italic"),
    treeSolutionUnderline: normalizeTreeUnderline(profile.treeSolutionUnderline, DEFAULT_TREE_SOLUTION_UNDERLINE),
    showQuestionTextInTree: normalizeTreeUnderline(profile.showQuestionTextInTree, DEFAULT_SHOW_QUESTION_TEXT_IN_TREE),
    treeQuestionTextColor: normalizeTreeColor(profile.treeQuestionTextColor, DEFAULT_TREE_QUESTION_TEXT_COLOR),
    treeQuestionTextSizePx: normalizeTreeFontSizePx(profile.treeQuestionTextSizePx, DEFAULT_TREE_QUESTION_TEXT_SIZE_PX),
    treeQuestionTextBold: normalizeTreeUnderline(profile.treeQuestionTextBold, DEFAULT_TREE_QUESTION_TEXT_FONT_WEIGHT === "700"),
    treeQuestionTextItalic: normalizeTreeUnderline(profile.treeQuestionTextItalic, DEFAULT_TREE_QUESTION_TEXT_FONT_STYLE === "italic"),
    treeQuestionTextUnderline: normalizeTreeUnderline(profile.treeQuestionTextUnderline, DEFAULT_TREE_QUESTION_TEXT_UNDERLINE),
    treeHighlightColor: normalizeTreeHighlightColor(profile.treeHighlightColor, defaultTreeHighlightColorForTheme(theme))
  };
}

async function persistDisplayPreferencePatch(patchInput) {
  if (!(authState.auth && authState.auth.username)) {
    return { ok: false, message: "Authentication required." };
  }

  const patch = patchInput && typeof patchInput === "object" ? patchInput : {};
  return apiRequest("/api/ui/preferences/display", {
    method: "POST",
    body: JSON.stringify({ display: patch })
  });
}

function onSettingsTreeStyleButtonClick(event) {
  const button = event && event.currentTarget instanceof HTMLElement
    ? event.currentTarget
    : null;
  if (!button) {
    return;
  }

  button.classList.toggle("active");
  button.setAttribute("aria-pressed", button.classList.contains("active") ? "true" : "false");
  onSettingsTreeAppearanceChanged().catch(() => {});
}

async function onSettingsTreeResetDefaults() {
  const canManageTree = currentUserCanManageTree();
  if (!canManageTree) {
    return;
  }

  const previous = {
    ...displayPreferences,
    themeProfiles: cloneTreeThemeProfiles(displayPreferences.themeProfiles)
  };

  const defaultsForTheme = defaultTreeThemeProfile(themeState.theme);
  applyTreeThemeProfileToUiSettings(defaultsForTheme, themeState.theme);
  persistActiveTreeThemeProfile(themeState.theme);

  applyTreeAppearanceSettings();
  renderAdminTree();
  syncAutoContrastControls();

  const result = await persistDisplayPreferencePatch(buildDisplayPreferencePatchFromState());
  if (!result.ok) {
    Object.assign(displayPreferences, previous);
    applyTreeAppearanceSettings();
    renderAdminTree();
    syncAutoContrastControls();
    showToast(result.message || "Unable to reset tree appearance.", "danger");
    return;
  }

  if (result.display && typeof result.display === "object") {
    applyDisplayPreferencesToState(result.display, true);
  }

  applyTreeAppearanceSettings();
  renderAdminTree();
  syncAutoContrastControls();
  showToast("Tree appearance reset to defaults for this theme.", "success");
}

async function onSettingsTreeAppearanceChanged() {
  const canManageTree = currentUserCanManageTree();
  if (!canManageTree) {
    return;
  }

  const previous = {
    ...displayPreferences,
    themeProfiles: cloneTreeThemeProfiles(displayPreferences.themeProfiles)
  };

  displayPreferences.treeQuestionColor = normalizeTreeColor(
    els.settingsTreeQuestionColor ? els.settingsTreeQuestionColor.value : displayPreferences.treeQuestionColor,
    DEFAULT_TREE_QUESTION_COLOR
  );
  displayPreferences.treeQuestionSizePx = normalizeTreeFontSizePx(
    els.settingsTreeQuestionSize ? els.settingsTreeQuestionSize.value : displayPreferences.treeQuestionSizePx,
    DEFAULT_TREE_QUESTION_SIZE_PX
  );
  displayPreferences.treeQuestionFontWeight = els.settingsTreeQuestionBold && els.settingsTreeQuestionBold.classList.contains("active") ? "700" : "400";
  displayPreferences.treeQuestionFontStyle = els.settingsTreeQuestionItalic && els.settingsTreeQuestionItalic.classList.contains("active") ? "italic" : "normal";
  displayPreferences.treeQuestionUnderline = Boolean(els.settingsTreeQuestionUnderline && els.settingsTreeQuestionUnderline.classList.contains("active"));

  displayPreferences.treeSolutionColor = normalizeTreeColor(
    els.settingsTreeSolutionColor ? els.settingsTreeSolutionColor.value : displayPreferences.treeSolutionColor,
    DEFAULT_TREE_SOLUTION_COLOR
  );
  displayPreferences.treeSolutionSizePx = normalizeTreeFontSizePx(
    els.settingsTreeSolutionSize ? els.settingsTreeSolutionSize.value : displayPreferences.treeSolutionSizePx,
    DEFAULT_TREE_SOLUTION_SIZE_PX
  );
  displayPreferences.treeSolutionFontWeight = els.settingsTreeSolutionBold && els.settingsTreeSolutionBold.classList.contains("active") ? "700" : "400";
  displayPreferences.treeSolutionFontStyle = els.settingsTreeSolutionItalic && els.settingsTreeSolutionItalic.classList.contains("active") ? "italic" : "normal";
  displayPreferences.treeSolutionUnderline = Boolean(els.settingsTreeSolutionUnderline && els.settingsTreeSolutionUnderline.classList.contains("active"));

  displayPreferences.showQuestionTextInTree = Boolean(els.settingsShowQuestionTextInTree && els.settingsShowQuestionTextInTree.checked);
  displayPreferences.treeQuestionTextColor = normalizeTreeColor(
    els.settingsTreeQuestionTextColor ? els.settingsTreeQuestionTextColor.value : displayPreferences.treeQuestionTextColor,
    DEFAULT_TREE_QUESTION_TEXT_COLOR
  );
  displayPreferences.treeQuestionTextSizePx = normalizeTreeFontSizePx(
    els.settingsTreeQuestionTextSize ? els.settingsTreeQuestionTextSize.value : displayPreferences.treeQuestionTextSizePx,
    DEFAULT_TREE_QUESTION_TEXT_SIZE_PX
  );
  displayPreferences.treeQuestionTextFontWeight = els.settingsTreeQuestionTextBold && els.settingsTreeQuestionTextBold.classList.contains("active") ? "700" : "400";
  displayPreferences.treeQuestionTextFontStyle = els.settingsTreeQuestionTextItalic && els.settingsTreeQuestionTextItalic.classList.contains("active") ? "italic" : "normal";
  displayPreferences.treeQuestionTextUnderline = Boolean(els.settingsTreeQuestionTextUnderline && els.settingsTreeQuestionTextUnderline.classList.contains("active"));

  displayPreferences.treeHighlightColor = normalizeTreeHighlightColor(
    els.settingsTreeHighlightColor ? els.settingsTreeHighlightColor.value : displayPreferences.treeHighlightColor,
    defaultTreeHighlightColorForTheme(themeState.theme)
  );

  persistActiveTreeThemeProfile(themeState.theme);

  applyTreeAppearanceSettings();
  renderAdminTree();
  syncAutoContrastControls();

  const result = await persistDisplayPreferencePatch(buildDisplayPreferencePatchFromState());
  if (!result.ok) {
    Object.assign(displayPreferences, previous);
    applyTreeAppearanceSettings();
    renderAdminTree();
    syncAutoContrastControls();
    showToast(result.message || "Unable to save tree appearance.", "danger");
    return;
  }

  if (result.display && typeof result.display === "object") {
    applyDisplayPreferencesToState(result.display, true);
  }

  applyTreeAppearanceSettings();
  renderAdminTree();
  syncAutoContrastControls();
  showToast("Tree appearance saved.", "success");
}

async function onSettingsThemeModeChanged() {
  const selectedTheme = els.settingsThemeMode ? els.settingsThemeMode.value : themeState.theme;
  const nextTheme = normalizeThemeMode(selectedTheme, themeState.theme || "light");
  if (nextTheme === themeState.theme) {
    return;
  }

  persistActiveTreeThemeProfile(themeState.theme);
  const previousTheme = themeState.theme;
  const previousUiSettings = {
    ...displayPreferences,
    themeProfiles: cloneTreeThemeProfiles(displayPreferences.themeProfiles)
  };

  applyTheme(nextTheme);
  applyTreeThemeProfileToUiSettings(
    displayPreferences.themeProfiles && displayPreferences.themeProfiles[nextTheme]
      ? displayPreferences.themeProfiles[nextTheme]
      : defaultTreeThemeProfile(nextTheme),
    nextTheme
  );
  persistActiveTreeThemeProfile(nextTheme);
  applyTreeAppearanceSettings();
  renderAdminTree();
  syncAutoContrastControls();

  const result = await persistDisplayPreferencePatch({ theme: nextTheme });
  if (!result.ok) {
    themeState.theme = previousTheme;
    Object.assign(displayPreferences, previousUiSettings);
    applyTheme(previousTheme);
    applyTreeThemeProfileToUiSettings(
      displayPreferences.themeProfiles && displayPreferences.themeProfiles[previousTheme]
        ? displayPreferences.themeProfiles[previousTheme]
        : defaultTreeThemeProfile(previousTheme),
      previousTheme
    );
    applyTreeAppearanceSettings();
    renderAdminTree();
    syncAutoContrastControls();
    showToast(result.message || "Unable to save theme.", "danger");
    return;
  }

  if (result.display && typeof result.display === "object") {
    applyDisplayPreferencesToState(result.display, currentUserCanManageTree());
  }

  applyTheme(themeState.theme);
  applyTreeAppearanceSettings();
  renderAdminTree();
  syncAutoContrastControls();
  refreshFlagDependentRender();
  showToast("Display setting saved.", "success");
}

function bindKnowledgeExport(settingsModal) {
  const button = document.getElementById("knowledgeExportButton");
  const status = document.getElementById("knowledgeExportStatus");
  let download;
  settingsModal.addEventListener("hide.bs.modal", () => {
    download?.abort();
    status.textContent = "";
  });
  button.addEventListener("click", async () => {
    if (download) return;
    download = new AbortController();
    const { signal } = download;
    button.setAttribute("aria-disabled", "true");
    status.textContent = "Preparing your ZIP. Close Settings to cancel.";
    try {
      const result = await apiRequest("/api/knowledge/export", { method: "POST", responseType: "zip", signal });
      if (result.aborted || signal.aborted) return;
      if (!result.ok) {
        status.textContent = [404, 413, 503].includes(result._status) ? result.message :
          "The ZIP could not be downloaded. Try again.";
        return;
      }
      const session = await apiRequest("/api/auth/me", { signal });
      if (session.aborted || signal.aborted) return;
      if (!session.ok) {
        status.textContent = "Could not confirm your sign-in. Try downloading again.";
        return;
      }
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "kb-navigator-markdown.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = "Download started. Extract the ZIP and open README.md in a Markdown viewer.";
    } finally {
      download = null;
      button.removeAttribute("aria-disabled");
    }
  });
}

function bindSettings() {
  const settingsModal = document.getElementById("settingsModal");
  modals.settings = new bootstrap.Modal(settingsModal);
  bindKnowledgeExport(settingsModal);
  const launchers = ["settingsOpenAuditLogBtn", "settingsOpenBackupManagerBtn"].map((id) => document.getElementById(id));
  settingsModal.addEventListener("show.bs.modal", () => {
    launchers.forEach((button) => { button.disabled = true; });
  });
  settingsModal.addEventListener("shown.bs.modal", () => {
    launchers.forEach((button) => { button.disabled = false; });
  });
  settingsModal.addEventListener("hidden.bs.modal", () => settingsState.settingsTrigger?.focus());
  document.getElementById("settingsJumpToInstance").addEventListener("click", () => {
    document.getElementById("instanceSettingsHeading").focus();
  });
  document.getElementById("settingsResetContrastBtn").addEventListener("click", () => saveFlagContrast({
    autoContrastFlagBackground: true, autoContrastStrictness: DEFAULT_AUTO_CONTRAST_STRICTNESS
  }, true));
  modals.flagEditor = new bootstrap.Modal(document.getElementById("flagEditorModal"));
  const flagEditor = document.getElementById("flagEditorModal");
  guardModalChanges(flagEditor, modals.flagEditor, {
    hasChanges: () => settingsState.flagEditorBaseline !== JSON.stringify(collectSettingsFlagPayload()),
    isPending: () => els.settingsFlagSaveBtn.disabled
  });
  flagEditor.addEventListener("shown.bs.modal", () => {
    settingsState.flagEditorReady = true;
    if (settingsState.closeFlagEditorOnReady) closeFlagEditorModal();
    else els.settingsFlagName.focus();
  });
  flagEditor.addEventListener("hidden.bs.modal", onFlagEditorModalHidden);
  els.settingsForm.addEventListener("submit", onSettingsSubmit);
  if (els.settingsFlagForm) {
    els.settingsFlagForm.addEventListener("submit", onSettingsFlagSubmit);
  }
  if (els.settingsOpenCreateFlagBtn) {
    els.settingsOpenCreateFlagBtn.addEventListener("click", openCreateFlagEditorModal);
  }
  document.getElementById("flagSearch").addEventListener("input", () => {
    if (!settingsState.loadingFlags && !els.settingsOpenCreateFlagBtn.disabled) renderSettingsFlagsList();
  });
  if (els.settingsFlagCancelBtn) {
    els.settingsFlagCancelBtn.addEventListener("click", closeFlagEditorModal);
  }
  if (els.settingsFlagBackgroundEnabled) {
    els.settingsFlagBackgroundEnabled.addEventListener("change", onSettingsFlagBackgroundEnabledChanged);
  }
  if (els.settingsFlagIconSearch) {
    els.settingsFlagIconSearch.addEventListener("input", ensureSettingsIconOptions);
  }
  if (els.settingsFlagIconClear) {
    els.settingsFlagIconClear.addEventListener("click", () => setSettingsFlagIcon(""));
  }
  if (els.settingsAutoContrastFlagBackground) {
    els.settingsAutoContrastFlagBackground.addEventListener("change", onSettingsAutoContrastToggled);
  }
  if (els.settingsFlagEditsRequireApproval) {
    els.settingsFlagEditsRequireApproval.addEventListener("change", () => {
      onSettingsApprovalToggleChanged().catch(() => {});
    });
  }
  if (els.settingsThemeMode) {
    els.settingsThemeMode.addEventListener("change", onSettingsThemeModeChanged);
  }
  [
    els.settingsShowQuestionTextInTree,
    els.settingsTreeQuestionColor,
    els.settingsTreeQuestionSize,
    els.settingsTreeSolutionColor,
    els.settingsTreeSolutionSize,
    els.settingsTreeQuestionTextColor,
    els.settingsTreeQuestionTextSize,
    els.settingsTreeHighlightColor
  ].forEach((el) => {
    if (!el) {
      return;
    }
    el.addEventListener("change", onSettingsTreeAppearanceChanged);
  });
  [
    els.settingsTreeQuestionBold,
    els.settingsTreeQuestionItalic,
    els.settingsTreeQuestionUnderline,
    els.settingsTreeSolutionBold,
    els.settingsTreeSolutionItalic,
    els.settingsTreeSolutionUnderline,
    els.settingsTreeQuestionTextBold,
    els.settingsTreeQuestionTextItalic,
    els.settingsTreeQuestionTextUnderline
  ].forEach((button) => {
    if (!button) {
      return;
    }
    button.addEventListener("click", onSettingsTreeStyleButtonClick);
  });
  if (els.settingsTreeResetDefaultsBtn) {
    els.settingsTreeResetDefaultsBtn.addEventListener("click", () => {
      onSettingsTreeResetDefaults().catch(() => {});
    });
  }
  if (els.settingsAutoContrastStrictness) {
    els.settingsAutoContrastStrictness.addEventListener("input", (event) => {
      document.getElementById("settingsContrastValue").textContent = Number(event.currentTarget.value).toFixed(1) + ":1";
    });
    els.settingsAutoContrastStrictness.addEventListener("change", onSettingsAutoContrastStrictnessChanged);
  }
  [
    els.settingsFlagName,
    els.settingsFlagMessage,
    els.settingsFlagColor,
    els.settingsFlagBackgroundColor,
  ].forEach((el) => {
    if (!el) {
      return;
    }
    el.addEventListener("input", renderSettingsFlagPreview);
    el.addEventListener("change", renderSettingsFlagPreview);
  });
}

export {
  DEFAULT_SHOW_QUESTION_TEXT_IN_TREE,
  bindSettings,
  displayPreferences,
  flagColorMeta,
  flagIconHtml,
  flagTextHtml,
  initializeTheme,
  loadBootstrapIconCatalog,
  loadUiSettings,
  normalizeTreeUnderline,
  onSettingsSubmit,
  refreshFlagManagement,
  openSettingsModal,
  optionSelectorFlags,
  flagEditsRequireApproval,
  setFlagApprovalRequirement
};
