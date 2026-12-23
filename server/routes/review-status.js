async function labelVisiblePending(req, status) {
  // The status returned by getSolutionStatus has already applied submission access.
  const pending = status?.activePending;
  if (pending) {
    const labels = await req.app.locals.userService.getAccountLabels([pending.submittedBy], req.auth.user);
    pending.submittedByLabel = labels.get(pending.submittedBy);
  }
  return status;
}

module.exports = { labelVisiblePending };
