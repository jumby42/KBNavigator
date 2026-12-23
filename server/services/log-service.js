const path = require("path");
const fs = require("node:fs/promises");
const { AsyncLocalStorage } = require("async_hooks");
const { once } = require("node:events");
const winston = require("winston");
const DailyRotateFile = require("winston-daily-rotate-file");
const { ensureDir, missingAsNull } = require("../utils/fs-utils");

let loggerInstance = null;
const logListeners = new Set();
const logContextStorage = new AsyncLocalStorage();
const LOG_SEGMENT = /^app-\d{4}-\d{2}-\d{2}\.log(?:\.\d+)?$/;
const RETAINED_LOG_SEGMENTS = 120;

async function initializeLogger(config) {
  await ensureDir(config.paths.logsDirAbsolute, 0o700);
  const logsDir = await fs.realpath(config.paths.logsDirAbsolute);
  const publicDir = await fs.realpath(path.join(config.paths.projectRoot, "public"));
  const relative = path.relative(publicDir, logsDir);
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..")) {
    throw new Error("Application logs must be outside the public web directory.");
  }

  const transports = [
    new DailyRotateFile({
      filename: path.join(logsDir, "app-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      maxSize: "10m",
      options: { flags: "a", mode: 0o600 },
      auditFile: path.join(logsDir, ".app-log-retention.json"),
      maxFiles: RETAINED_LOG_SEGMENTS,
      level: config.logging.level
    })
  ];

  if (!config.logging.fileOnly && !config.logging.consoleMinimal) {
    transports.push(new winston.transports.Console({ level: config.logging.level }));
  }

  loggerInstance = winston.createLogger({
    level: config.logging.level,
    format: winston.format.printf((info) => {
      const ts = new Date().toISOString();
      const meta = Object.entries(info)
        .filter(([key]) => !["level", "message"].includes(key))
        .map(([key, value]) => `${key}=${formatMeta(value)}`)
        .join(" ");
      return `${ts} level=${info.level} msg="${sanitizeMessage(info.message)}"${meta ? ` ${meta}` : ""}`;
    }),
    transports
  });

  loggerInstance.on("error", () => console.error("The application log could not be written. Check private log storage."));
  wrapLoggerLevel(loggerInstance, "info");
  wrapLoggerLevel(loggerInstance, "warn");
  wrapLoggerLevel(loggerInstance, "error");

  const logger = loggerInstance;
  let cleanupTask;
  const cleanup = () => {
    cleanupTask ??= pruneLogSegments(logsDir, config.logging.retentionDays).then(() => {
      logger.logCleanupPending = false;
    }, () => {
      if (!logger.logCleanupPending) logger.warn("Log cleanup could not finish. Cleanup will retry.", { event: "log_cleanup_failed" });
      logger.logCleanupPending = true;
    }).finally(() => { cleanupTask = null; });
    return cleanupTask;
  };
  await cleanup();
  const timer = setInterval(() => { void cleanup(); }, 60 * 60 * 1000);
  timer.unref();
  logger.stopLogCleanup = async () => {
    clearInterval(timer);
    await cleanupTask;
  };
  return logger;
}

async function pruneLogSegments(directory, days) {
  const cutoff = Date.now() - days * 86400000;
  const segments = [];
  for (const name of await fs.readdir(directory)) {
    if (!LOG_SEGMENT.test(name)) continue;
    const filename = path.join(directory, name);
    const stat = await missingAsNull(fs.lstat(filename));
    if (stat?.isFile()) segments.push({ filename, modified: stat.mtimeMs });
  }
  segments.sort((a, b) => b.modified - a.modified);
  const expired = segments.filter((segment, index) => index >= RETAINED_LOG_SEGMENTS || segment.modified < cutoff);
  let retry = expired.length > RETAINED_LOG_SEGMENTS;
  for (const { filename } of expired.slice(0, RETAINED_LOG_SEGMENTS)) {
    try {
      await missingAsNull(fs.unlink(filename));
    } catch {
      retry = true;
    }
  }
  if (retry) throw new Error("Log retention is incomplete.");
}

async function shutdownLogger(logger) {
  await logger.stopLogCleanup();
  const file = logger.transports.find((transport) => transport instanceof DailyRotateFile);
  // Winston's finish waits for its transports. The rotation transport also
  // has a file stream that closes when Winston unpipes it.
  const closed = file && once(file.logStream, "close");
  const finished = once(logger, "finish");
  logger.end();
  await Promise.all([finished, closed]);
}

function wrapLoggerLevel(logger, level) {
  const original = typeof logger[level] === "function" ? logger[level].bind(logger) : null;
  if (!original) {
    return;
  }

  logger[level] = (...args) => {
    original(...args);
    const payload = extractLogPayload(level, args);
    payload.meta = mergeLogContext(payload.meta);
    emitLogEvent(payload);
  };
}

function extractLogPayload(level, args) {
  if (!Array.isArray(args) || !args.length) {
    return { level, message: "", meta: {} };
  }

  const first = args[0];
  const second = args.length > 1 ? args[1] : null;

  if (typeof first === "string") {
    return {
      level,
      message: first,
      meta: normalizeMeta(second)
    };
  }

  if (first instanceof Error) {
    return {
      level,
      message: first.message || "",
      meta: {
        stack: first.stack || ""
      }
    };
  }

  if (first && typeof first === "object") {
    const meta = { ...first };
    const message = typeof meta.message === "string" ? meta.message : "";
    delete meta.message;
    return {
      level,
      message,
      meta
    };
  }

  return {
    level,
    message: String(first || ""),
    meta: normalizeMeta(second)
  };
}

function normalizeMeta(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return { ...value };
}

function normalizeLogContext(value) {
  const source = value && typeof value === "object" ? value : {};
  const actor = String(source.actor || source.user || "").trim();
  const role = String(source.role || "").trim();
  const ip = String(source.ip || "").trim();

  return {
    actor,
    user: actor,
    role,
    ip
  };
}

function mergeLogContext(metaInput) {
  const meta = normalizeMeta(metaInput);
  const context = normalizeLogContext(logContextStorage.getStore());

  if (!context.actor && !context.role && !context.ip) {
    return meta;
  }

  if (context.actor) {
    if (!meta.actor) {
      meta.actor = context.actor;
    }
    if (!meta.user) {
      meta.user = context.actor;
    }
  }
  if (context.role && !meta.role) {
    meta.role = context.role;
  }
  if (context.ip && !meta.ip) {
    meta.ip = context.ip;
  }

  return meta;
}

function emitLogEvent(payload) {
  if (!payload || typeof payload !== "object") {
    return;
  }

  for (const listener of logListeners) {
    try {
      listener({
        level: payload.level || "info",
        message: String(payload.message || ""),
        meta: normalizeMeta(payload.meta)
      });
    } catch {
      // Listener failures are isolated from logging.
    }
  }
}

function registerLogListener(listener) {
  if (typeof listener !== "function") {
    return () => {};
  }

  logListeners.add(listener);
  return () => {
    logListeners.delete(listener);
  };
}

function runWithLogContext(context, fn) {
  const normalized = normalizeLogContext(context);
  return logContextStorage.run(normalized, fn);
}

function getLogger() {
  if (!loggerInstance) {
    return {
      info: () => {},
      warn: () => {},
      error: () => {}
    };
  }
  return loggerInstance;
}

function formatMeta(value) {
  if (typeof value === "string") {
    return `"${sanitizeMessage(value)}"`;
  }
  return `"${sanitizeMessage(JSON.stringify(value))}"`;
}

function sanitizeMessage(value) {
  return String(value).replaceAll('"', '\\"').replaceAll("\n", "\\n");
}

module.exports = {
  initializeLogger,
  shutdownLogger,
  getLogger,
  registerLogListener,
  runWithLogContext
};
