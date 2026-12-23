const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createReadRateLimiter } = require("../server/middleware/rate-limit");

test("authenticated throttle budgets follow immutable accounts through rename and username reuse", async () => {
  const app = express();
  // Synthetic identities stand in for the production authentication middleware.
  app.use((req, _res, next) => {
    req.auth = { isAuthenticated: true, user: { id: req.query.id, username: req.query.name } };
    next();
  });
  app.use(createReadRateLimiter({ rateLimit: { read: { windowSeconds: 60, maxRequests: 2 } } }));
  app.get("/", (_req, res) => res.json({ ok: true }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (id, name) => {
    const response = await fetch(`${base}/?id=${id}&name=${name}`);
    await response.text();
    return response.status;
  };
  try {
    assert.equal(await request("original-id", "alice"), 200);
    assert.equal(await request("original-id", "renamed"), 200);
    assert.equal(await request("original-id", "another-name"), 429);
    assert.equal(await request("new-id", "alice"), 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
