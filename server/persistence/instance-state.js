const { StateStore } = require("./state-store");
const { emptyAccounts } = require("../services/user-service");

function openInstanceState(config, privateRoot) {
  const paths = config.paths;
  return StateStore.open(config, privateRoot, [
    [paths.usersFileAbsolute, emptyAccounts()],
    [paths.flagsFileAbsolute, {
      version: 2,
      flags: [],
      uiSettings: { autoContrastFlagBackground: true, autoContrastStrictness: 4.5 }
    }],
    [paths.approvalsFileAbsolute, { version: 1, settings: { flagEditsRequireApproval: false }, submissions: [] }],
    [paths.userPreferencesFileAbsolute, { version: 1, users: {} }]
  ]);
}

module.exports = { openInstanceState };
