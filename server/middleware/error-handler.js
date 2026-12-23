function notFoundHandler(req, res) {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ ok: false, message: "Not found" });
  }
  return res.status(404).send("Not found");
}

const { OperationError, recoveryRequired } = require("../persistence/journal");

function errorHandler(logger, journal) {
  return (err, req, res, next) => {
    if (err.code === "PERSISTENCE_UNCERTAIN") {
      journal?.stop();
      err = recoveryRequired();
    }
    if (res.headersSent) return next(err);
    if (err instanceof OperationError) {
      return res.status(err.status).json({ ok: false, code: err.code, message: err.message, operationId: err.operationId });
    }
    if (err.code === "ATTACHMENT_CAPACITY") {
      return res.status(413).json({ ok: false, code: err.code, message: err.message });
    }
    if (["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EBUSY", "EROFS", "EIO", "EXDEV", "EMFILE"].includes(err.code)) {
      const full = err.code === "ENOSPC" || err.code === "EDQUOT";
      logger.warn("Persistent operation failed", { event: "storage_operation_failed", storageCode: err.code });
      return res.status(full ? 507 : 503).json({ ok: false, code: full ? "STORAGE_FULL" : "STORAGE_UNAVAILABLE",
        message: full ? "Storage is full. Free space and check the current operation state before retrying."
          : "Storage is unavailable. Check the installation writer and storage permissions." });
    }
    logger.error("Unhandled server error", {
      event: "server_error",
      route: req.originalUrl,
      method: req.method,
      error: err.message
    });

    if (req.path.startsWith("/api/")) {
      return res.status(500).json({ ok: false, message: "Internal server error" });
    }
    return res.status(500).send("Internal server error");
  };
}

module.exports = {
  notFoundHandler,
  errorHandler
};
