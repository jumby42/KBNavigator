const multer = require("multer");

const MALFORMED_MULTIPART_MESSAGES = new Set([
  "Malformed content type",
  "Multipart: Boundary not found",
  "Malformed part header",
  "Unexpected end of form",
  "Unexpected end of file"
]);

function createMultipartUploadParser(parser, { fileSizeMessage, concurrentUploads = 4, readTarget, authorizeAfterUpload }) {
  if (typeof parser !== "function") {
    throw new TypeError("A multipart parser middleware is required.");
  }

  let activeUploads = 0;
  return async function parseMultipartUpload(req, res, next) {
    if (activeUploads >= concurrentUploads) {
      return res.status(429).json({ ok: false, message: "Too many uploads are in progress. Try again shortly." });
    }
    activeUploads += 1;
    try {
      const target = readTarget && req.receiveOutsideAccountGate ? await readTarget(req) : null;
      const receive = () => new Promise((resolve) => {
        const abort = () => resolve(null);
        req.once("aborted", abort);
        parser(req, res, (error) => {
          req.removeListener("aborted", abort);
          resolve(error);
        });
      });
      const error = req.receiveOutsideAccountGate ? await req.receiveOutsideAccountGate(receive) : await receive();
      if (req.aborted || res.destroyed) return;
      if (!error) {
        if (req.receiveOutsideAccountGate) {
          if (req.app.locals.isStopping() || req.app.locals.isRestoring() || req.app.locals.isPersistenceBlocked()) {
            return res.status(503).json({ ok: false, message: "Application state changed during the upload. Try again." });
          }
          if (authorizeAfterUpload) {
            if (!await authorizeAfterUpload(req)) {
              return res.status(403).json({ ok: false, message: "The setup credential is invalid or expired." });
            }
            return next();
          }
          const user = req.auth?.user;
          const current = user && await req.app.locals.userService.getPrincipal(user.id);
          const stored = await new Promise((resolve, reject) => req.sessionStore.get(req.sessionID, (failure, session) => {
            if (failure?.code === "ENOENT") resolve(null);
            else if (failure) reject(failure);
            else resolve(session);
          }));
          if (!current || current.disabled || current.mustChangePassword ||
              current.authorizationVersion !== user.authorizationVersion || stored?.accountKey !== req.session.accountKey) {
            return res.status(409).json({ ok: false, message: "Access or application state changed during the upload. Try again." });
          }
          if (readTarget && (!target || await readTarget(req) !== target)) {
            return res.status(404).json({ ok: false, message: "This item is unavailable." });
          }
        }
        return next();
      }

      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          ok: false,
          message: fileSizeMessage
        });
      }

      const isMulterClientError = error instanceof multer.MulterError;
      const isMalformedMultipart = (
        error
        && error.constructor === Error
        && MALFORMED_MULTIPART_MESSAGES.has(error.message)
      );

      if (isMulterClientError || isMalformedMultipart) {
        return res.status(400).json({
          ok: false,
          message: "Multipart upload is malformed or exceeds the allowed field limits."
        });
      }

      return next(error);
    } catch (error) {
      return next(error);
    } finally {
      activeUploads -= 1;
    }
  };
}

module.exports = {
  createMultipartUploadParser
};
