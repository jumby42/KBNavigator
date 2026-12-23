// Hosting-operator interface. Recovery is deliberately absent from HTTP routes.
const fs = require("fs/promises");
const { loadConfig } = require("./services/config-service");
const { UserService } = require("./services/user-service");
const { acquireInstallation } = require("./persistence/ownership");
const { openInstanceState } = require("./persistence/instance-state");
const { requestOwnerSetup } = require("./owner-setup-socket");

async function readSecretFile(filename) {
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== "win32" && stat.mode & 0o077))
    throw new Error("Input must be a private regular file (mode 600).");
  return JSON.parse(await fs.readFile(filename, "utf8"));
}
async function main() {
  const [command, filename] = process.argv.slice(2);
  if (command === "issue-setup-live" && process.argv.length === 3) {
    if (process.platform !== "linux" || !process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Use a private interactive Linux terminal to issue a live setup code.");
    }
    const token = await requestOwnerSetup(loadConfig().paths.dataDirAbsolute);
    process.stdout.write(token + "\n");
    return;
  }
  if (!filename || !["issue-setup", "issue-recovery", "recover"].includes(command))
    throw new Error(
      "Usage: node server/account-operator.js issue-setup-live, issue-setup|issue-recovery OUTPUT_FILE, or recover INPUT_FILE. See docs/accounts.md."
    );
  const config = loadConfig();
  const ownership = await acquireInstallation(config.paths.dataDirAbsolute);
  let state;
  try {
    state = await openInstanceState(config, ownership.root);
    await state.run(() => runCommand(new UserService(config, { info() {} }), command, filename));
  } finally {
    state?.close();
    await ownership.close();
  }
}

async function runCommand(service, command, filename) {
  if (command === "recover") {
    const input = await readSecretFile(filename);
    const result = await service.recoverOwner(input.token, input.password);
    if (!result.ok) throw new Error(result.message);
    console.log("Owner credential recovered; all prior sessions and recovery credentials are obsolete.");
  } else {
    // Reserve a private file before issuing a ticket. Never print credentials,
    // put them in command arguments, or overwrite an operator's existing file.
    const output = await fs.open(filename, "wx", 0o600);
    try {
      const result = await service.issueTicket(command === "issue-setup" ? "setup" : "recovery");
      if (!result.ok) throw new Error(result.message);
      await output.writeFile(JSON.stringify({ token: result.token, expiresAt: result.expiresAt }) + "\n");
    } finally {
      await output.close();
    }
    console.log("Temporary credential written to the private output file; expires in 15 minutes.");
  }
}
if (require.main === module)
  main().catch((error) => {
    console.error(
      error.code === "EEXIST"
        ? "Output or account lock already exists; follow the offline runbook."
        : error.message
    );
    process.exitCode = 1;
  });
module.exports = { readSecretFile };
