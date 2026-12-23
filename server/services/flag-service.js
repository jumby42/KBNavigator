const { randomUUID } = require("node:crypto");
const { stateRecords: fs } = require("../persistence/state-records");
const path = require("path");
const { writeRecord, removeRecord } = require("../persistence/sqlite-operations");

const { canAccessFlag, FLAG_ID } = require("./permissions");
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
const BOOTSTRAP_ICON_DEFINITIONS = require("../../public/data/bootstrap-icons.json");
const BOOTSTRAP_ICON_CLASSES = BOOTSTRAP_ICON_DEFINITIONS
  .map((entry) => entry && entry.class)
  .filter((value) => typeof value === "string" && value.trim());
const BOOTSTRAP_ICON_CLASS_SET = new Set(BOOTSTRAP_ICON_CLASSES);
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
const DEFAULT_FLAG_COLOR = "#6c757d";
const DEFAULT_AUTO_CONTRAST_STRICTNESS = 4.5;
const AUTO_CONTRAST_STRICTNESS_MIN = 2.5;
const AUTO_CONTRAST_STRICTNESS_MAX = 7.0;
const DEFAULT_UI_SETTINGS = Object.freeze({
  autoContrastFlagBackground: true,
  autoContrastStrictness: DEFAULT_AUTO_CONTRAST_STRICTNESS
});
class FlagService {
  constructor(config) {
    this.flagsFile = config.paths.flagsFileAbsolute;
    this.assignmentQueue = Promise.resolve();
  }

  async readStore() {
    const store = JSON.parse(await fs.readFile(this.flagsFile, "utf8"));
    if (store.version !== 2 || !Array.isArray(store.flags)) throw new Error("Unsupported flags store.");
    const ids = new Set(), names = new Set();
    for (const flag of store.flags) {
      if (typeof flag.id !== "string" || !FLAG_ID.test(flag.id) || !normalizeDefinitionInput(flag).ok ||
          ids.has(flag.id) || names.has(flag.name.toLowerCase())) throw new Error("Invalid flag definitions.");
      ids.add(flag.id);
      names.add(flag.name.toLowerCase());
    }
    return store;
  }

  async writeStore(store) {
    await writeRecord(this.flagsFile, JSON.stringify(store, null, 2) + "\n", "utf8");
  }

  async listDefinitions() {
    return (await this.readStore()).flags;
  }

  async getUiSettings() {
    return normalizeUiSettings((await this.readStore()).uiSettings);
  }

  async updateUiSettings(input) {
    const normalized = normalizeUiSettingsInput(input);
    if (!normalized.ok) return normalized;
    const store = await this.readStore();
    store.uiSettings = normalizeUiSettings({ ...store.uiSettings, ...normalized.value });
    await this.writeStore(store);
    return { ok: true, uiSettings: store.uiSettings };
  }

  async saveDefinition(id, input) {
    const store = await this.readStore();
    const current = store.flags.find((flag) => flag.id === id);
    if (id !== null && !current) return { ok: false, message: "Flag unavailable.", statusCode: 404 };
    const result = normalizeDefinitionInput(input);
    if (!result.ok) return result;
    if (store.flags.some((flag) => flag.id !== id && flag.name.toLowerCase() === result.value.name.toLowerCase())) {
      return { ok: false, message: "Flag name already exists." };
    }
    const flag = { id: current?.id || "f_" + randomUUID(), ...result.value };
    if (current) store.flags[store.flags.indexOf(current)] = flag;
    else store.flags.push(flag);
    store.flags.sort((a, b) => a.name.localeCompare(b.name));
    await this.writeStore(store);
    return { ok: true, flag };
  }

  async removeDefinition(id) {
    const store = await this.readStore();
    if (!store.flags.some((flag) => flag.id === id)) throw new Error("Flag unavailable.");
    store.flags = store.flags.filter((flag) => flag.id !== id);
    await this.writeStore(store);
  }

  async listAppliedFlags(folderAbsolute, definitions) {
    const entries = await fs.readdir(folderAbsolute, { withFileTypes: true });
    const known = new Map((definitions || await this.listDefinitions()).map((flag) => [flag.id, flag]));
    return assignedFlags(entries, known);
  }

  async validateTreeAssignments(root) {
    const known = new Map((await this.listDefinitions()).map((flag) => [flag.id, flag]));
    async function visit(directory) {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      assignedFlags(entries, known);
      for (const entry of entries) {
        if (entry.isDirectory()) await visit(path.join(directory, entry.name));
      }
    }
    await visit(root);
  }

  evaluateAccess(appliedFlags, authContext) {
    const principal = authContext?.isAuthenticated ? authContext.user : null;
    return {
      restricted: appliedFlags.some((flag) => !canAccessFlag(principal, flag.id)),
      blockingFlag: null
    };
  }

  async getFolderAccess(folderAbsolute, authContext) {
    await this.assignmentQueue;
    const flags = await this.listAppliedFlags(folderAbsolute);
    const access = this.evaluateAccess(flags, authContext);
    return { flags: access.restricted ? [] : flags, access };
  }

  replaceAssignments(folderAbsolute, flagIds) {
    const task = this.assignmentQueue.then(() => this.writeAssignments(folderAbsolute, flagIds));
    this.assignmentQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  async writeAssignments(folderAbsolute, flagIds) {
    const selected = await this.validateAssignments(flagIds);
    if (!selected.ok) return selected;
    const current = await this.listAppliedFlags(folderAbsolute);
    const existing = new Set(current.map((flag) => flag.id));
    for (const id of selected.flagNames) {
      if (!existing.has(id)) await writeRecord(path.join(folderAbsolute, "." + id), "");
    }
    for (const id of existing) {
      if (!selected.flagNames.includes(id)) await removeRecord(path.join(folderAbsolute, "." + id));
    }
    return selected;
  }

  async validateAssignments(flagIds) {
    const known = new Set((await this.listDefinitions()).map((flag) => flag.id));
    if (!Array.isArray(flagIds) || flagIds.some((id) => !known.has(id))) {
      return { ok: false, message: "Select known flags." };
    }
    return { ok: true, flagNames: [...new Set(flagIds)] };
  }
}

function assignedFlags(entries, known) {
  return entries.filter((entry) => /^\.f_/i.test(entry.name)).map((entry) => {
    const flag = entry.isFile() && known.get(entry.name.slice(1));
    if (!flag) throw new Error("Unresolved flag assignment.");
    return flag;
  });
}

function normalizeUiStrictnessValue(value, fallback = DEFAULT_UI_SETTINGS.autoContrastStrictness) {
  const fallbackNumber = Number.isFinite(Number(fallback))
    ? Number(fallback)
    : DEFAULT_UI_SETTINGS.autoContrastStrictness;
  const parsed = Number(value);
  const candidate = Number.isFinite(parsed) ? parsed : fallbackNumber;
  const clamped = Math.min(AUTO_CONTRAST_STRICTNESS_MAX, Math.max(AUTO_CONTRAST_STRICTNESS_MIN, candidate));
  return Math.round(clamped * 10) / 10;
}

function normalizeUiSettings(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    autoContrastFlagBackground: typeof source.autoContrastFlagBackground === "boolean"
      ? source.autoContrastFlagBackground
      : DEFAULT_UI_SETTINGS.autoContrastFlagBackground,
    autoContrastStrictness: normalizeUiStrictnessValue(
      source.autoContrastStrictness,
      DEFAULT_UI_SETTINGS.autoContrastStrictness
    )
  };
}

function normalizeUiSettingsInput(value) {
  if (!value || typeof value !== "object") {
    return { ok: false, message: "UI settings payload is required." };
  }

  const patch = {};
  let hasChanges = false;

  if (Object.prototype.hasOwnProperty.call(value, "autoContrastFlagBackground")) {
    if (typeof value.autoContrastFlagBackground !== "boolean") {
      return { ok: false, message: "autoContrastFlagBackground must be true or false." };
    }
    patch.autoContrastFlagBackground = value.autoContrastFlagBackground;
    hasChanges = true;
  }

  if (Object.prototype.hasOwnProperty.call(value, "autoContrastStrictness")) {
    const numericStrictness = Number(value.autoContrastStrictness);
    if (!Number.isFinite(numericStrictness)) {
      return { ok: false, message: "autoContrastStrictness must be a number." };
    }

    patch.autoContrastStrictness = normalizeUiStrictnessValue(numericStrictness);
    hasChanges = true;
  }

  if (!hasChanges) {
    return { ok: false, message: "Provide at least one UI setting to update." };
  }

  return {
    ok: true,
    value: patch
  };
}


function normalizeDefinitionInput(input) {
  const name = String(input?.name || "").normalize("NFKC").trim();
  if (!name || name.length > 80 || /\p{C}/u.test(name)) {
    return { ok: false, message: "Enter a flag name of 1?80 characters." };
  }
  const message = String(input.message || "").trim();
  if (message.length > 500) return { ok: false, message: "The message can contain up to 500 characters." };
  const colorClass = normalizeColorValue(input.colorClass);
  const backgroundColor = normalizeBackgroundColorValue(input.backgroundColor);
  const iconClass = normalizeIconClass(input.iconClass);
  if (!colorClass || backgroundColor === null || iconClass === null) {
    return { ok: false, message: "Choose a valid flag color and icon." };
  }
  return { ok: true, value: { name, message, colorClass, backgroundColor, iconClass } };
}

function normalizeColorValue(value) {
  const candidate = String(value || "").trim();
  if (!candidate) {
    return DEFAULT_FLAG_COLOR;
  }
  if (HEX_COLOR_PATTERN.test(candidate)) {
    return candidate.toLowerCase();
  }
  if (BOOTSTRAP_TEXT_COLOR_CLASSES.includes(candidate)) {
    return candidate;
  }
  return "";
}

function normalizeBackgroundColorValue(value) {
  const candidate = String(value || "").trim();
  if (!candidate) {
    return "";
  }
  if (!HEX_COLOR_PATTERN.test(candidate)) {
    return null;
  }
  return candidate.toLowerCase();
}

function normalizeIconClass(value) {
  const candidate = String(value || "").trim();
  if (!candidate) {
    return "";
  }
  if (!BOOTSTRAP_ICON_CLASS_SET.has(candidate)) {
    return null;
  }
  return candidate;
}

module.exports = { FlagService, BOOTSTRAP_TEXT_COLOR_CLASSES, BOOTSTRAP_ICON_CLASSES };
