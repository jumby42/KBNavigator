const { missingAsNull } = require("../utils/fs-utils");
const { currentState } = require("./state-store");

const stateRecords = {
  access: (filename) => currentState().access(filename),
  lstat: (filename) => currentState().lstat(filename),
  stat: (filename) => currentState().lstat(filename),
  readdir: (filename, options) => currentState().readdir(filename, options),
  readFile: (filename, encoding) => currentState().readFile(filename, encoding),
  writeFile: (filename, contents, encoding) => currentState().writeFile(filename, contents, encoding),
  appendFile: (filename, contents, encoding) => currentState().appendFile(filename, contents, encoding),
  mkdir: (filename, options) => currentState().mkdir(filename, options),
  rm: (filename, options) => currentState().rm(filename, options),
  unlink: (filename) => currentState().rm(filename),
  rename: (source, destination) => currentState().rename(source, destination),
  resolveAttachment: (filename) => currentState().resolveAttachment(filename),
  readRevision: (filename) => currentState().readRevision(filename),
  createRecordDirectory(directory, name, contents) {
    const store = currentState();
    const key = store.key(directory);
    store.transaction(() => {
      store.createDirectory(key);
      store.setRecord(key + "/" + name, Buffer.from(contents));
    });
  }
};

async function ensureRecord(filename, value = "") {
  if (!await missingAsNull(stateRecords.lstat(filename))) await stateRecords.writeFile(filename, value);
}

module.exports = { stateRecords, ensureRecord };
