const { Journal } = require("./journal");

function installationJournal(config, root, fault) {
  const paths = config.paths;
  return new Journal(root, {
    files: [paths.usersFileAbsolute, paths.flagsFileAbsolute, paths.versionsFileAbsolute, paths.approvalsFileAbsolute],
    trees: [paths.kbRootAbsolute, paths.draftsDirAbsolute], fault
  });
}

module.exports = { installationJournal };
