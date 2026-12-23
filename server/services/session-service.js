const fs = require("fs/promises");
const path = require("path");
const { normalizeUsername } = require("./user-service");

const SESSION_FILE_SUFFIX = ".json";
const DESTROY_BATCH_SIZE = 24;

class SessionService {
  constructor(config, logger, sessionStore = null) {
    this.config = config;
    this.logger = logger;
    this.sessionsDir = config.paths.sessionsDirAbsolute;
    this.sessionStore = sessionStore;
    this.userToSessionIds = new Map();
    this.sessionIdToUser = new Map();
    this.revokedSessionIds = new Set();
    this.storeQueues = new Map();
    this.activeResponses = new Map();
    this.knownSessionIds = new Set();
    this.#guardStoreWrites();
  }

  trackResponse(req, res) {
    const sid = req.sessionID;
    if (req.session && req.session.user) this.knownSessionIds.add(sid);
    if (!this.activeResponses.has(sid)) this.activeResponses.set(sid, new Set());
    this.activeResponses.get(sid).add(res);
    const cleanup = () => {
      const responses = this.activeResponses.get(sid);
      if (!responses) return;
      responses.delete(res);
      if (!responses.size) this.activeResponses.delete(sid);
    };
    res.once("finish", cleanup);
    res.once("close", cleanup);
  }

  async drainWrites() {
    while (this.storeQueues.size) await Promise.allSettled(this.storeQueues.values());
  }

  closeStreams() {
    for (const responses of this.activeResponses.values()) {
      for (const response of responses) {
        this.#closeStream(response);
      }
    }
  }

  #closeStream(response) {
    if (response.locals?.persistenceFenced || !String(response.getHeader("Content-Type") || "").startsWith("text/event-stream")) return;
    response.locals ||= {};
    response.locals.persistenceFenced = true;
    response.end();
  }

  #guardStoreWrites() {
    if (!this.sessionStore) return;
    // FileStore can otherwise recreate a destroyed session when an older,
    // concurrent response saves/touches its copy after logout or role revocation.
    for (const method of ["set", "touch", "destroy"]) {
      if (typeof this.sessionStore[method] !== "function") continue;
      const original = this.sessionStore[method].bind(this.sessionStore);
      this.sessionStore[method] = (sid, ...args) => {
        if (method === "destroy") {
          // Public logout/initial login can destroy a never-saved anonymous ID.
          // Do not let those requests accumulate revocation tombstones.
          if (this.knownSessionIds.delete(sid) || this.storeQueues.has(sid)) this.revokedSessionIds.add(sid);
          for (const response of this.activeResponses.get(sid) || []) {
            this.#closeStream(response);
          }
        }
        const callback = typeof args.at(-1) === "function" ? args.pop() : () => {};
        const prior = this.storeQueues.get(sid) || Promise.resolve();
        const run = prior.then(() => new Promise((resolve) => {
          if (method !== "destroy" && this.revokedSessionIds.has(sid)) {
            resolve();
            callback(null);
            return;
          }
          try {
            original(sid, ...args, (error, ...values) => {
              resolve();
              callback(error, ...values);
            });
          } catch (error) {
            resolve();
            callback(error);
          }
        }));
        this.storeQueues.set(sid, run);
        void run.finally(() => {
          if (this.storeQueues.get(sid) === run) {
            this.storeQueues.delete(sid);
            // All writes already queued for this ID have drained. Express
            // requests that finish later still need the tombstone until exit.
          }
        });
      };
    }
  }

  trackSession(username, sessionId) {
    const normalizedUser = normalizeUsername(username);
    const normalizedSessionId = normalizeSessionId(sessionId);
    if (!normalizedUser || !normalizedSessionId) {
      return false;
    }

    const priorUser = this.sessionIdToUser.get(normalizedSessionId);
    if (priorUser && priorUser !== normalizedUser) {
      this.#removeSessionFromUser(priorUser, normalizedSessionId);
    }

    if (!this.userToSessionIds.has(normalizedUser)) {
      this.userToSessionIds.set(normalizedUser, new Set());
    }

    this.userToSessionIds.get(normalizedUser).add(normalizedSessionId);
    this.sessionIdToUser.set(normalizedSessionId, normalizedUser);
    this.knownSessionIds.add(normalizedSessionId);
    return true;
  }

  untrackSession(username, sessionId) {
    const normalizedSessionId = normalizeSessionId(sessionId);
    const normalizedUser = normalizeUsername(username);

    if (normalizedSessionId) {
      this.untrackSessionById(normalizedSessionId);
      return true;
    }

    if (normalizedUser) {
      this.userToSessionIds.delete(normalizedUser);
      for (const [sid, owner] of this.sessionIdToUser.entries()) {
        if (owner === normalizedUser) {
          this.sessionIdToUser.delete(sid);
        }
      }
      return true;
    }

    return false;
  }

  untrackSessionById(sessionId) {
    const normalizedSessionId = normalizeSessionId(sessionId);
    if (!normalizedSessionId) {
      return false;
    }

    const owner = this.sessionIdToUser.get(normalizedSessionId);
    if (owner) {
      this.#removeSessionFromUser(owner, normalizedSessionId);
    }
    this.sessionIdToUser.delete(normalizedSessionId);
    return true;
  }

  async invalidateAllSessions() {
    const ids=new Set([...this.sessionIdToUser.keys(),...this.knownSessionIds,...this.activeResponses.keys()]);
    for(const file of await fs.readdir(this.sessionsDir))if(file.endsWith(SESSION_FILE_SUFFIX))ids.add(file.slice(0,-SESSION_FILE_SUFFIX.length));
    return this.#destroySessionIds(ids);
  }

  async invalidateUserSessions(username) {
    const normalizedTarget = normalizeUsername(username);
    if (!normalizedTarget) {
      return 0;
    }

    const trackedSessionCount = this.userToSessionIds.has(normalizedTarget)
      ? this.userToSessionIds.get(normalizedTarget).size
      : 0;
    const collectedSessionIds = new Set(this.userToSessionIds.get(normalizedTarget) || []);
    const scannedSessionIds = await this.#scanSessionIdsByUser(normalizedTarget);
    for (const sid of scannedSessionIds) {
      collectedSessionIds.add(sid);
    }

    const removed = await this.#destroySessionIds(collectedSessionIds);
    if (removed < collectedSessionIds.size) {
      this.logger.warn?.("Some obsolete session files could not be removed", { event: "session_cleanup_failed" });
    }

    this.userToSessionIds.delete(normalizedTarget);
    for (const [sid, owner] of this.sessionIdToUser.entries()) {
      if (owner === normalizedTarget) {
        this.sessionIdToUser.delete(sid);
      }
    }

    this.logger.info("User sessions invalidated", {
      event: "session_invalidate_user",
      username,
      trackedSessions: trackedSessionCount,
      scannedSessions: scannedSessionIds.size,
      removedSessions: removed
    });

    return removed;
  }

  async #scanSessionIdsByUser(normalizedTarget) {
    const files = await fs.readdir(this.sessionsDir).catch(() => []);
    const sessionIds = new Set();

    for (const file of files) {
      if (!file.endsWith(SESSION_FILE_SUFFIX)) {
        continue;
      }

      const filePath = path.join(this.sessionsDir, file);
      const raw = await fs.readFile(filePath, "utf8").catch(() => null);
      if (!raw) {
        continue;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }

      const sessionUser = parsed && parsed.user ? parsed.user.id : "";
      if (normalizeUsername(sessionUser) !== normalizedTarget) {
        continue;
      }

      const sid = file.slice(0, -SESSION_FILE_SUFFIX.length);
      if (sid) {
        sessionIds.add(sid);
      }
    }

    return sessionIds;
  }

  async #destroySessionIds(sessionIds) {
    const ids = Array.from(sessionIds);
    if (!ids.length) {
      return 0;
    }

    let removed = 0;
    for (let index = 0; index < ids.length; index += DESTROY_BATCH_SIZE) {
      const batch = ids.slice(index, index + DESTROY_BATCH_SIZE);
      const results = await Promise.all(batch.map((sessionId) => this.#destroySessionId(sessionId)));
      for (const ok of results) {
        if (ok) {
          removed += 1;
        }
      }
    }

    return removed;
  }

  async #destroySessionId(sessionId) {
    const normalizedSessionId = normalizeSessionId(sessionId);
    if (!normalizedSessionId) {
      return false;
    }

    this.untrackSessionById(normalizedSessionId);

    if (this.sessionStore && typeof this.sessionStore.destroy === "function") {
      return new Promise((resolve) => {
        this.sessionStore.destroy(normalizedSessionId, (error) => resolve(!error));
      });
    }

    const filePath = path.join(this.sessionsDir, `${normalizedSessionId}${SESSION_FILE_SUFFIX}`);
    return fs.unlink(filePath).then(() => true).catch(() => false);
  }

  #removeSessionFromUser(normalizedUser, sessionId) {
    const sessions = this.userToSessionIds.get(normalizedUser);
    if (!sessions) {
      return;
    }

    sessions.delete(sessionId);
    if (sessions.size === 0) {
      this.userToSessionIds.delete(normalizedUser);
    }
  }
}

function normalizeSessionId(value) {
  const candidate = String(value || "").trim();
  return candidate || "";
}

module.exports = {
  SessionService
};
