const express = require("express");
const { requireAuth } = require("../middleware/require-auth");

function createUserSelfRouter({ accountOperations }) {
  const router = express.Router();
  router.use(requireAuth());

  router.post("/change-password", async (req, res, next) => {
    try {
      const { oldPassword, newPassword } = req.body || {};
      const result = await accountOperations.changePassword(req.session.user.id, oldPassword, newPassword, req.get("Idempotency-Key"));
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

module.exports = {
  createUserSelfRouter
};
