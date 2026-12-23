function requireApprover() {
  return (req, res, next) => req.auth?.user?.canApprove
    ? next()
    : res.status(403).json({ ok: false, message: "Submission approval requires instance-wide content access." });
}

module.exports = { requireApprover };
