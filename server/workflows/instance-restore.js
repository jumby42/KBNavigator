const { StateStore, currentState } = require("../persistence/state-store");
const { RestoreValidationError } = require("../persistence/instance-archive");
const { readRetainedStores, retainedFlags } = require("../services/affected-content-policy");

function createRestorePreparation({ config, userService, flagService, approvalService }) {
  return async function prepareRestore(directory, selection) {
    const candidate = new StateStore(config, directory);
    try {
      candidate.connect(null, false);
      const accounts = await candidate.run(async () => {
        await flagService.validateTreeAssignments(config.paths.kbRootAbsolute);
        const known = new Set((await flagService.listDefinitions()).map(({ id }) => id));
        for (const item of await readRetainedStores(config.paths)) {
          const ids = retainedFlags(item);
          if (!ids || ids.some((id) => !known.has(id))) throw new Error("Invalid retained restrictions.");
        }
        for (const { flag_ids } of currentState().statement("SELECT flag_ids FROM staged_images").iterate()) {
          const ids = JSON.parse(flag_ids);
          if (!Array.isArray(ids) || ids.some((id) => !known.has(id))) throw new Error("Invalid staged image restrictions.");
        }
        await approvalService.getSettings();
        const preferences = JSON.parse(candidate.buffer("settings/ui-preferences"));
        const backup = JSON.parse(candidate.buffer("settings/backups"));
        if (preferences?.version !== 1 || !preferences.users || typeof preferences.users !== "object" ||
            Array.isArray(preferences.users) || backup?.version !== 1 || backup.scope !== "instance" ||
            backup.includeConfig !== false) throw new Error("Invalid application settings.");
        const audit = JSON.parse(candidate.buffer("audit/settings.json"));
        if (audit.version !== 1 || !Number.isInteger(audit.retentionDays) || audit.retentionDays < 1 || audit.retentionDays > 3650) {
          throw new Error("Invalid audit settings.");
        }
        return userService.initialize();
      }).catch(() => {
        throw new RestoreValidationError("The backup contains invalid accounts, settings or unresolved access restrictions.");
      });
      // Run outside the candidate scope so the #8 interface reads the
      // destination Owner, including their current credentials.
      const staged = await userService.prepareRestoredAccounts(accounts, selection).catch((error) => {
        throw new RestoreValidationError(error.message);
      });
      candidate.setRecord("settings/accounts", Buffer.from(JSON.stringify(staged)));
      await candidate.run(() => userService.initialize()).catch(() => {
        throw new RestoreValidationError("The selected Owner cannot be reconciled with the restored access policy.");
      });
      return staged;
    } finally {
      candidate.close();
    }
  };
}

module.exports = { createRestorePreparation };
