const path = require("path");
const express = require("express");
const session = require("express-session");
const FileStoreFactory = require("session-file-store");
const { browserAssets } = require("./browser-assets");

const { loadConfig } = require("./services/config-service");
const { acquireInstallation } = require("./persistence/ownership");
const { openInstanceState } = require("./persistence/instance-state");
const { listenForOwnerSetup } = require("./owner-setup-socket");
const { SQLiteOperations } = require("./persistence/sqlite-operations");
const { OperationError, recoveryRequired } = require("./persistence/journal");
const { initializeLogger, shutdownLogger, registerLogListener, runWithLogContext } = require("./services/log-service");
const { renderMarkdown } = require("./services/markdown-service");
const { accountRequestGate } = require("./middleware/account-request-gate");
const { requireAuth } = require("./middleware/require-auth");
const { UserService } = require("./services/user-service");
const { canReadAccountDirectory } = require("./services/permissions");
const { AuthService } = require("./services/auth-service");
const { KBService } = require("./services/kb-service");
const { LockService } = require("./services/lock-service");
const { FlagService } = require("./services/flag-service");
const { ContentAccessService } = require("./services/content-access-service");
const { createAffectedContentPolicy } = require("./services/affected-content-policy");
const { DraftService } = require("./services/draft-service");
const { SolutionTrashService } = require("./services/trash-service");
const { VersionService } = require("./services/version-service");
const { ApprovalService } = require("./services/approval-service");
const { KBAdminService } = require("./services/kb-admin-service");
const { SessionService } = require("./services/session-service");
const { BackupService } = require("./services/backup-service");
const { AuditService } = require("./services/audit-service");
const { UiPreferencesService } = require("./services/ui-preferences-service");
const { ensureDir } = require("./utils/fs-utils");
const { attachAuthContext } = require("./middleware/require-auth");
const { notFoundHandler, errorHandler } = require("./middleware/error-handler");
const { createWriteMaintenanceGuard } = require("./middleware/maintenance-guard");
const { createContentRefresh } = require("./workflows/content-refresh");
const { createTreeOperations } = require("./workflows/tree-operations");
const { createAccountOperations } = require("./workflows/account-operations");
const { createRestorePreparation } = require("./workflows/instance-restore");
const { createPublication } = require("./workflows/publication");
const { createSetupRouter } = require("./routes/setup");
const { createAuthRouter } = require("./routes/auth");
const { createReadRouter } = require("./routes/read");
const { createAdminRouter, hasStagedMarkdownBody } = require("./routes/admin");
const { createReviewsRouter } = require("./routes/reviews");
const { createUsersRouter, createRolesRouter } = require("./routes/users");
const { createUserSelfRouter } = require("./routes/user-self");
const { createFlagDeletion } = require("./workflows/flag-deletion");
const { createFlagsRouter } = require("./routes/flags");
const { createBackupsRouter } = require("./routes/backups");
const { createApprovalsRouter } = require("./routes/approvals");
const { createAuditRouter, createManagementAuditRouter } = require("./routes/audit");
const { createUiPreferencesRouter } = require("./routes/ui-preferences");
const { createAdminWriteRateLimiter } = require("./middleware/rate-limit");

async function createApp({ persistenceFault, restoreFault = async () => {}, affectedContentPolicy, liveOwnerSetup = false, backupCleanupIntervalMs } = {}) {
  const config = loadConfig();
  const ownership = await acquireInstallation(config.paths.dataDirAbsolute);
  const startupCleanup = [];
  let state;
  try {
    state = await openInstanceState(config, ownership.root);
    const journal = new SQLiteOperations(state, persistenceFault);
    const runtime = await state.run(() => initializeApp(config, state, journal, startupCleanup, affectedContentPolicy, liveOwnerSetup, backupCleanupIntervalMs, restoreFault));
    let shutdownTask;
    return { ...runtime, shutdown() {
      shutdownTask ??= state.run(() => runtime.shutdown()).finally(async () => {
        state.close();
        await ownership.close();
      });
      return shutdownTask;
    } };
  } catch (error) {
    try {
      if (state) await state.run(async () => {
        for (const cleanup of startupCleanup.reverse()) await cleanup();
      });
    } finally {
      state?.close();
      await ownership.close();
    }
    throw error;
  }
}

async function initializeApp(config, state, journal, startupCleanup, affectedContentPolicy, liveOwnerSetup, backupCleanupIntervalMs, restoreFault) {
  if (config.security.generatedSessionSecret) {
    console.warn("Warning: SESSION_SECRET not set. Generated temporary dev secret for this process.");
  }

  await Promise.all([config.paths.sessionsDirAbsolute, config.paths.logsDirAbsolute].map((directory) => ensureDir(directory, 0o700)));
  const logger = await initializeLogger(config);
  startupCleanup.push(() => shutdownLogger(logger));

  const app = express();
  app.use((_req, _res, next) => state.run(next));
  app.locals.logger = logger;
  // The supported reverse-proxy deployment has one ingress proxy. Unbounded
  // boolean trust lets client-supplied X-Forwarded-For entries evade throttles.
  app.set("trust proxy", config.app.trustProxy ? 1 : false);
  app.disable("x-powered-by");
  app.set("etag", false);
  app.use((req, res, next) => {
    if (req.path === "/" || req.path.toLowerCase().startsWith("/api/")) {
      res.set("Cache-Control", "private, no-store");
      res.set("Pragma", "no-cache");
      res.vary("Cookie");
    }
    next();
  });

  const parseJson = express.json({ limit: "12mb" });
  const parseEditorJson = express.json({ limit: "28mb", inflate: false });
  app.use((req, res, next) => {
    if (!hasStagedMarkdownBody(req, "/api/admin")) return parseJson(req, res, next);
    return parseEditorJson(req, res, (error) => {
      if (error?.type === "entity.too.large") {
        return res.status(413).json({ ok: false, message: "The article and its staged images exceed the maximum request size." });
      }
      if (error?.status === 400 || error?.status === 415) {
        return res.status(error.status).json({ ok: false, message: "The editor request could not be read." });
      }
      return next(error);
    });
  });
  app.use(express.urlencoded({ extended: true }));

  const apiGate = accountRequestGate();
  let stopping = false;
  app.locals.isStopping = () => stopping;
  app.locals.isRestoring = () => backupService.isRestoreTransitionActive();
  app.locals.isPersistenceBlocked = () => journal.failed;
  // Report an active restore promptly instead of waiting for its write lock.
  app.get("/api/ready", (_req, res) => {
    const ready = !stopping && !journal.failed && !backupService.isRestoreTransitionActive();
    return res.status(ready ? 200 : 503).json({ ready });
  });
  const restoreProgress = /^\/management\/backups\/runs(?:\/[^/]+(?:\/stream)?)?\/?$/i;
  const restoreGate = (req, res, next) => {
    const isProgressRead = ["GET", "HEAD"].includes(req.method) && restoreProgress.test(req.path);
    if (backupService.isRestoreTransitionActive() && !isProgressRead) {
      return res.status(503).json({ ok: false, message: "Restore is in progress. Try again when it finishes." });
    }
    return next();
  };
  app.use("/api", restoreGate);
  app.use(apiGate);
  // Recheck requests that joined the queue before the restore was admitted.
  app.use("/api", restoreGate);
  app.use("/api", (_req, _res, next) => {
    if (stopping) return next(new OperationError("SERVICE_STOPPING", "The service is stopping.", 503));
    return next(journal.failed ? recoveryRequired() : undefined);
  });

  const userService = new UserService(config, logger);
  app.locals.userService = userService;

  const flagService = new FlagService(config);
  await flagService.validateTreeAssignments(config.paths.kbRootAbsolute);
  const versionService = new VersionService(config, logger, { required: true });
  const approvalService = new ApprovalService(config, logger, { required: true });
  await versionService.initialize();
  await approvalService.getSettings();
  userService.flagService = flagService;
  await userService.initialize();

  const FileStore = FileStoreFactory(session);
  const sessionStore = new FileStore({
    path: config.paths.sessionsDirAbsolute,
    ttl: config.auth.rememberMeDays * 24 * 60 * 60,
    retries: config.sessionStore.retries,
    reapInterval: config.sessionStore.reapIntervalSeconds,
    logFn: createSessionStoreLogFn(logger, config)
  });
  const sessionService = new SessionService(config, logger, sessionStore);
  startupCleanup.push(async () => {
    shutdownSessionStoreReaper(sessionStore);
    await sessionService.drainWrites();
    await shutdownLogger(logger);
  });
  journal.onAuthorizationChange = () => sessionService.closeStreams();

  app.use(
    session({
      name: "kbn.sid",
      secret: config.security.sessionSecret,
      resave: false,
      saveUninitialized: false,
      store: sessionStore,
      cookie: {
        httpOnly: true,
        secure: config.nodeEnv === "production" ? "auto" : false,
        sameSite: "lax"
      }
    })
  );

  app.use((req, res, next) => {
    sessionService.trackResponse(req, res);
    next();
  });
  app.use(attachAuthContext(config, userService));
  app.use((req, res, next) => {
    const apiPath = req.path.toLowerCase().replace(/\/+$/, "");
    // A stale tab must never read or write as the account now using its cookie.
    const stream = req.method === "GET" &&
      (apiPath === "/api/admin/integrity/stream" || /^\/api\/management\/backups\/runs\/[^/]+\/stream$/.test(apiPath));
    const browserContext = req.get("X-KBN-Browser-Context") ?? (stream ? req.query.context : undefined);
    if (apiPath.startsWith("/api/") && browserContext !== undefined &&
        browserContext !== (req.session.browserContext || "anonymous")) {
      return res.set("X-KBN-Context-Changed", "1").status(401)
        .json({ ok: false, message: "Your sign-in changed. Sign in again to continue." });
    }
    // Installation status is already public. A temporary-password session must
    // be able to read it without gaining access to any setup mutation.
    const installationStatus = ["GET", "HEAD"].includes(req.method) && apiPath === "/api/setup/status";
    const accountTransition = ["/api/auth/me", "/api/auth/logout", "/api/auth/change-password", "/api/user/change-password"].includes(apiPath);
    if (req.auth?.user?.mustChangePassword && apiPath.startsWith("/api/") && !installationStatus && !accountTransition) {
      return res.status(403).json({ ok: false, mustChangePassword: true, message: "Set a new password before continuing." });
    }
    next();
  });
  app.use((req, _res, next) => {
    const authUser = req.auth && req.auth.user ? req.auth.user : null;
    const sessionUser = req.session && req.session.user ? req.session.user : null;
    const principal = authUser || sessionUser;
    const username = principal && principal.username ? String(principal.username).trim() : "";
    const role = req.auth && req.auth.role
      ? String(req.auth.role || "").trim()
      : (principal && principal.role ? String(principal.role || "").trim() : "");
    const ip = String(req.ip || "").trim();

    return runWithLogContext(
      {
        actor: principal?.id || username,
        user: principal?.id || username,
        role,
        ip
      },
      () => {
        if (sessionService && typeof sessionService.trackSession === "function") {
          sessionService.trackSession(principal?.id, req.sessionID);
        }
        next();
      }
    );
  });

  const authService = new AuthService(config, logger, userService);
  const contentAccessService = new ContentAccessService(config, flagService);
  const renderer = { renderMarkdown: (source) => renderMarkdown(source, config.content) };
  const kbService = new KBService(config, logger, renderer, flagService, contentAccessService);
  await kbService.initializeSearchIndex();
  const lockService = new LockService(config, logger);
  const draftService = new DraftService(config, logger);
  const solutionTrash = new SolutionTrashService(config, logger, contentAccessService, versionService, draftService, approvalService);
  const kbAdminService = new KBAdminService(config, logger, renderer, draftService, flagService, versionService, contentAccessService);
  startupCleanup.push(() => kbAdminService.shutdownIntegrityRuntime());
  await kbAdminService.initializeIntegrityRuntime();
  const adminRefresh = createContentRefresh(kbService, kbAdminService, "admin");
  journal.onCallbackError = () => {
    logger.warn("A post-commit cleanup or refresh failed", { event: "persistence_cleanup_failed" });
    kbService.markSearchIndexDirty("post-commit-refresh");
    adminRefresh.markTreeCacheDirty("post-commit-refresh");
    adminRefresh.markReadCacheDirty("post-commit-refresh");
  };
  const accountOperations = createAccountOperations({ userService, sessionService, lockService, journal });
  let auditPaused = false;
  const auditService = new AuditService(config, logger);
  startupCleanup.push(() => auditService.shutdown());
  await auditService.initialize();
  const backupService = new BackupService(config, logger, {
    state,
    restoreFault,
    cleanupIntervalMs: backupCleanupIntervalMs,
    captureFence: (task) => apiGate.exclusive(() => journal.exclusive(task)),
    runRestoreWrite: (task) => apiGate.exclusive(() => journal.guardExternalWrite(async () => {
      auditPaused = true;
      let recoveryRequired = false;
      try {
        await auditService.shutdown();
        await kbAdminService.shutdownIntegrityRuntime();
        await sessionService.drainWrites();
        await task();
      } catch (error) {
        recoveryRequired = error.code === "PERSISTENCE_UNCERTAIN" || !state.db;
        throw error;
      } finally {
        if (!recoveryRequired) {
          auditService.resumePruning();
          kbAdminService.resumeIntegritySweep();
          auditPaused = false;
        }
      }
    })),
    isPersistenceBlocked: () => journal.failed,
    authorizeRestore: async ({ actor, setup, token }) => {
      if (setup) return userService.canInitializeOwner(token);
      const principal = await userService.getPrincipal(actor);
      return Boolean(principal?.isOwner && !principal.disabled && !principal.mustChangePassword);
    },
    prepareRestore: createRestorePreparation({ config, userService, flagService, approvalService }),
    blockRestoreStorage: () => journal.stop(),
    stageRestoreOutcome: (event) => auditService.stageLifecycleOutcome(event),
    reloadRestoreRuntime: async (runId, { clearSessions = false } = {}) => {
      if (clearSessions) await sessionService.invalidateAllSessions();
      kbAdminService.markTreeCacheDirty(`backup-restore:${runId}`);
      kbService.markReadCacheDirty(`backup-restore:${runId}`);
      await kbService.rebuildSearchIndex(`backup-restore:${runId}`);
      await kbAdminService.initializeIntegrityRuntime({ reload: true, startTimer: false });
    }
  });
  startupCleanup.push(() => backupService.shutdown());
  await backupService.initialize();

  const sweep = () => apiGate.exclusive(() => journal.exclusive(async () => {
    if (stopping || journal.failed) return;
    const result = await state.sweepAttachments();
    if (result.failures) journal.onAttachmentCleanupError(result.failures);
  }));
  journal.onAttachmentCleanupError = (count) => logger.warn("Attachment cleanup will be retried", {
    event: "attachment_cleanup_failed", count
  });
  const attachmentCleanupTimer = setInterval(() => {
    void sweep().catch(() => journal.onAttachmentCleanupError(1));
  }, 60000);
  attachmentCleanupTimer.unref();
  startupCleanup.push(() => clearInterval(attachmentCleanupTimer));

  const treeOperations = createTreeOperations({
    kbAdminService, solutionTrash, lockService, draftService, versionService, kbService, approvalService,
    refresh: adminRefresh, journal, contentAccessService, userService, auditService
  });
  const publication = createPublication({
    config, approvalService, kbAdminService, kbService, draftService, adminRefresh, journal, contentAccessService, auditService
  });
  const stopAuditLogCapture = registerLogListener((payload) => {
    if (!auditPaused) {
      auditService.ingestLogEvent(payload);
    }
  });
  startupCleanup.push(stopAuditLogCapture);

  const uiPreferencesService = new UiPreferencesService(config, logger);

  const managementWriteRateLimiter = createAdminWriteRateLimiter(config);
  const writeMaintenanceGuard = createWriteMaintenanceGuard(backupService);


  app.use("/api/setup", createSetupRouter({ userService, config, backupService }));
  app.use("/api/management/roles", managementWriteRateLimiter, writeMaintenanceGuard, createRolesRouter({ userService, accountOperations }));
  app.get("/api/accounts/directory",requireAuth(),async (req,res,next)=>{
    if (!canReadAccountDirectory(req.auth.user))return res.status(403).json({ok:false});
    try { res.json({ok:true,accounts:(await userService.listUsers({includeDeleted:true})).map(({id,username,displayName,deletedAt})=>({id,username,displayName,deletedAt}))}); } catch(e){next(e);}
  });
  app.use("/api/ui/preferences", createUiPreferencesRouter({ uiPreferencesService }));
  const flagDeletion = createFlagDeletion({
    flagService, userService, journal,
    affectedContentPolicy: affectedContentPolicy ||
      createAffectedContentPolicy({ config, flagService, contentAccessService, versionService }),
    refresh: () => {
      kbService.markSearchIndexDirty("flag-deletion");
      adminRefresh.markTreeCacheDirty("flag-deletion");
      adminRefresh.markReadCacheDirty("flag-deletion");
    },
    auditService
  });
  app.use("/api/auth", createAuthRouter({ config, authService, userService, logger, sessionService, accountOperations }));
  app.use("/api/user", createUserSelfRouter({ accountOperations }));
  app.use(
    "/api/management/flags",
    managementWriteRateLimiter,
    writeMaintenanceGuard,
    createFlagsRouter({ flagService, kbService, userService, journal, flagDeletion })
  );
  app.use("/api", createReadRouter({ kbService, config, flagService, contentAccessService, publication }));
  app.use(
    "/api/admin/reviews",
    writeMaintenanceGuard,
    createReviewsRouter({
      config,
      approvalService,
      kbAdminService,
      publication,
      contentAccessService,
      userService
    })
  );
  // Audit access is independent of the trusted content editor's router-wide gate.
  app.use("/api/admin/audit", createAuditRouter({ auditService, userService }));
  app.use(
    "/api/admin",
    writeMaintenanceGuard,
    createAdminRouter({
      config,
      kbAdminService,
      solutionTrash,
      lockService,
      draftService,
      versionService,
      kbService,
      approvalService,
      treeOperations,
      publication,
      refresh: adminRefresh,
      contentAccessService
    })
  );
  app.use(
    "/api/management/users",
    managementWriteRateLimiter,
    writeMaintenanceGuard,
    createUsersRouter({ userService, accountOperations })
  );
  app.use(
    "/api/management/approvals",
    managementWriteRateLimiter,
    writeMaintenanceGuard,
    createApprovalsRouter({ approvalService })
  );
  app.use(
    "/api/management/backups",
    managementWriteRateLimiter,
    writeMaintenanceGuard,
    createBackupsRouter({ config, backupService })
  );
  app.use(
    "/api/management/audit",
    managementWriteRateLimiter,
    writeMaintenanceGuard,
    createManagementAuditRouter({ auditService })
  );

  for (const { url, file } of browserAssets(config.paths.projectRoot)) {
    app.get(url, (_req, res) => res.sendFile(file));
  }
  app.use("/public", express.static(path.join(config.paths.projectRoot, "public")));
  app.get("/app.js", (_req, res) => {
    res.sendFile(path.join(config.paths.projectRoot, "app.js"));
  });
  app.get("/", (_req, res) => {
    const images = config.content.allowExternalImages ? "'self' data: https:" : "'self' data:";
    res.set("Content-Security-Policy", "img-src " + images);
    res.sendFile(path.join(config.paths.projectRoot, "index.html"));
  });

  app.use(notFoundHandler);
  app.use(errorHandler(logger, journal));

  const reportOwnerSetupUnavailable = (error) => {
    logger.warn("Live Owner setup is unavailable", { event: "owner_setup_socket_unavailable", reason: error.message });
  };
  const closeOwnerSetup = liveOwnerSetup && await listenForOwnerSetup(state.privateRoot, (peer) =>
    state.run(() => apiGate.exclusive(() => {
      if (peer.destroyed || peer.readableEnded || stopping || journal.failed || backupService.isRestoreTransitionActive()) return null;
      return userService.issueTicket("setup");
    })), reportOwnerSetupUnavailable
  ).catch(reportOwnerSetupUnavailable);

  const beginShutdown = () => {
    stopping = true;
    sessionService.closeStreams();
  };

  const shutdown = async () => {
    beginShutdown();
    if (closeOwnerSetup) await closeOwnerSetup();
    clearInterval(attachmentCleanupTimer);
    shutdownSessionStoreReaper(sessionStore);
    await apiGate.drain();
    await backupService.shutdown();
    await kbAdminService.shutdownIntegrityRuntime();
    stopAuditLogCapture();
    await auditService.shutdown();
    await sessionService.drainWrites();
    await shutdownLogger(logger);
  };

  return { app, config, beginShutdown, shutdown, backupService, auditService, userService, sessionService };
}

async function start() {
  try {
    const { app, config, beginShutdown, shutdown, backupService } = await createApp({
      liveOwnerSetup: process.platform === "linux" && process.argv.includes("--owner-setup-socket")
    });
    const server = app.listen(config.port, config.bindHost, () => {
      console.log(`KB Navigator running on port ${config.port}`);
    });

    let stopping = false;
    const gracefulExit = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      beginShutdown();
      server.close(async () => {
        try {
          await shutdown();
          process.exitCode = 0;
        } catch {
          console.error("Shutdown could not finish cleanly. Check private storage before restarting.");
          process.exitCode = 1;
        }
      });
    };

    if (backupService && typeof backupService.setRestartHandler === "function") {
      backupService.setRestartHandler(() => {
        console.log("Backup restore requested process restart.");
        gracefulExit();
      });
    }

    process.on("SIGINT", gracefulExit);
    process.on("SIGTERM", gracefulExit);
  } catch (error) {
    console.error("Startup failed:", error.message);
    process.exit(1);
  }
}

function createSessionStoreLogFn(logger, config) {
  if (config && config.sessionStore && config.sessionStore.quietLogs) {
    return () => {};
  }

  return (message) => {
    if (logger && typeof logger.warn === "function") {
      logger.warn(String(message || "session store warning"), {
        event: "session_store_log"
      });
    }
  };
}

function shutdownSessionStoreReaper(sessionStore) {
  if (!sessionStore || !sessionStore.options || !sessionStore.options.reapIntervalObject) {
    return;
  }

  clearInterval(sessionStore.options.reapIntervalObject);
  sessionStore.options.reapIntervalObject = null;
}

if (require.main === module) {
  start();
}

module.exports = {
  createApp,
  start
};
