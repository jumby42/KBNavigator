const assert = require("node:assert/strict");
const { test } = require("node:test");
const { loadConfig } = require("../server/services/config-service");

test("the bind address is optional and an invalid explicit address fails closed", () => {
  const previous = process.env.BIND_HOST;
  try {
    delete process.env.BIND_HOST;
    assert.equal(loadConfig().bindHost, undefined);

    process.env.BIND_HOST = "127.0.0.1";
    assert.equal(loadConfig().bindHost, "127.0.0.1");

    process.env.BIND_HOST = "not-an-address";
    assert.throws(loadConfig, /BIND_HOST must be an IPv4 or IPv6 address/);
  } finally {
    if (previous === undefined) delete process.env.BIND_HOST;
    else process.env.BIND_HOST = previous;
  }
});
