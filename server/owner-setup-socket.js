const fs = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { once } = require("node:events");
const { PERSISTENCE_DIRECTORY } = require("./persistence/ownership");

const SOCKET_NAME = "owner-setup.sock";
const TIMEOUT_MS = 10_000;
const CODE = /^[A-Za-z0-9_-]{43}$/;

async function listenForOwnerSetup(privateRoot, issueSetup, reportUnavailable) {
  const filename = path.join(privateRoot, SOCKET_NAME);
  if (Buffer.byteLength(filename) > 107) throw new Error("The private Owner setup socket path is too long.");
  // The running app holds the installation lock and owns this mode-700 directory.
  const directory = await fs.lstat(privateRoot);
  if (!directory.isDirectory() || directory.uid !== process.geteuid() || (directory.mode & 0o077)) {
    throw new Error("The Owner setup socket requires a private directory owned by the app user.");
  }
  const previous = await fs.lstat(filename).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (previous) {
    if (!previous.isSocket()) throw new Error("The private Owner setup socket path is occupied.");
    await fs.unlink(filename);
  }

  const peers = new Set();
  const server = net.createServer((peer) => {
    peers.add(peer);
    const deadline = setTimeout(() => peer.destroy(), TIMEOUT_MS);
    deadline.unref();
    peer.on("close", () => {
      clearTimeout(deadline);
      peers.delete(peer);
    });
    peer.on("error", () => peer.destroy());
    peer.resume();
    // One request per connection. Filesystem permissions authorize the peer.
    issueSetup(peer).then(
      (result) => peer.end(result?.ok ? result.token : result ? "refused" : "unavailable"),
      () => peer.end("unavailable")
    );
  });
  server.maxConnections = 4;
  const listening = once(server, "listening");
  server.listen(filename);
  await listening;
  server.on("error", reportUnavailable);
  return async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const peer of peers) peer.destroy();
    await closed;
  };
}

async function requestOwnerSetup(dataDir) {
  const filename = path.join(dataDir, PERSISTENCE_DIRECTORY, SOCKET_NAME);
  const peer = net.createConnection(filename);
  let response = "";
  try {
    peer.setTimeout(TIMEOUT_MS, () => peer.destroy(new Error("Owner setup request timed out.")));
    for await (const chunk of peer.setEncoding("ascii")) {
      response += chunk;
      if (response.length > 43) throw new Error("Invalid Owner setup response.");
    }
  } catch {
    throw new Error("Could not reach the running KB Navigator setup service. Check the selected installation, image and startup logs.");
  } finally {
    peer.destroy();
  }
  if (CODE.test(response)) return response;
  if (response === "refused") throw new Error("An Owner already exists on this installation.");
  throw new Error("KB Navigator could not issue a setup code. Check the service and retry.");
}

module.exports = { listenForOwnerSetup, requestOwnerSetup };
