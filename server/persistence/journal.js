const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { AsyncLocalStorage } = require("node:async_hooks");
const {
  ensureDir, missingAsNull, writeFileAtomic, removeFileDurably, renameDurably, syncDirectory
} = require("../utils/fs-utils");
const { digest, fileState, directoryState, canonical } = require("./records");

const RECEIPT_DAYS = 7 * 24 * 60 * 60 * 1000;
const MAX_STEPS = 4096;
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_RECEIPTS = 50000;
const ID = /^(\d{13})\.[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const context = new AsyncLocalStorage();

class OperationError extends Error {
  constructor(code, message, status, operationId) {
    super(message);
    this.code = code;
    this.status = status;
    this.operationId = operationId;
  }
}

function recoveryRequired(operationId) {
  return new OperationError("RECOVERY_REQUIRED",
    "Storage recovery is required. Stop the service and follow the persistence recovery runbook.", 503, operationId);
}

function conflict(message) {
  return new OperationError("OPERATION_CONFLICT", message, 409);
}

function operationId(now = Date.now()) {
  return now + "." + crypto.randomBytes(16).toString("hex");
}

async function readJson(filename) {
  const contents = await missingAsNull(fs.readFile(filename, "utf8"));
  if (contents === null) return null;
  const value = JSON.parse(contents);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a persistent document.");
  }
  return value;
}

function below(parent, child) {
  const relative = path.relative(parent, child);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function validateAncestors(filename) {
  let parent = path.dirname(filename);
  while (parent !== path.dirname(parent)) {
    const info = await missingAsNull(fs.lstat(parent));
    if (info && !info.isDirectory()) throw new Error("Persistence paths require regular directories.");
    parent = path.dirname(parent);
  }
}

class Journal {
  constructor(root, { files, trees, now = Date.now, fault = async () => {} }) {
    this.root = root;
    this.files = new Set(files.map((file) => path.resolve(file)));
    this.trees = trees.map((tree) => path.resolve(tree));
    this.layout = digest(JSON.stringify({ files: [...this.files], trees: this.trees }));
    this.intent = path.join(root, "transaction.json");
    this.staging = path.join(root, "staged");
    this.receipts = path.join(root, "receipts");
    this.keyFile = path.join(root, "retry-key");
    this.externalWrite = path.join(root, "external-write");
    this.now = now;
    this.fault = fault;
    this.tail = Promise.resolve();
    this.failed = false;
  }

  async open() {
    try {
      if (await missingAsNull(fs.lstat(this.externalWrite))) throw new Error("Interrupted backup restoration.");
      const record = await readJson(this.intent);
      const key = await missingAsNull(fs.readFile(this.keyFile));
      if (!key && (record || await missingAsNull(fs.stat(this.receipts)))) {
        throw new Error("Missing retry key.");
      }
      this.key = key || crypto.randomBytes(32);
      if (this.key.length !== 32) throw new Error("Invalid retry key.");
      if (!key) await writeFileAtomic(this.keyFile, this.key, { mode: 0o600 });
      await ensureDir(this.receipts, 0o700);
      if (record) await this.finish(record);
      else await fs.rm(this.staging, { recursive: true, force: true });
      await this.pruneReceipts();
    } catch (error) {
      this.failed = true;
      throw recoveryRequired();
    }
  }

  sign(...values) {
    return crypto.createHmac("sha256", this.key).update(JSON.stringify(canonical(values))).digest("hex");
  }

  async exclusive(task) {
    const run = this.tail.then(task);
    this.tail = run.catch(() => {});
    return run;
  }

  stop() {
    this.failed = true;
    this.onAuthorizationChange?.();
  }

  async guardExternalWrite(task) {
    return this.exclusive(async () => {
      if (this.failed) throw recoveryRequired();
      this.onAuthorizationChange?.();
      try {
        await writeFileAtomic(this.externalWrite, "backup restore in progress\n");
        await task();
        await removeFileDurably(this.externalWrite);
      } catch {
        this.stop();
        throw recoveryRequired();
      }
    });
  }

  async run(command, task, receipt = () => ({ ok: true })) {
    return this.exclusive(async () => {
      if (this.failed) throw recoveryRequired();
      const id = command.id ?? operationId(this.now());
      const now = this.now();
      if (typeof id !== "string" || !ID.test(id) || Number(id.slice(0, 13)) > now + 60000) {
        throw new OperationError("INVALID_OPERATION_ID", "Invalid operation identifier.", 400);
      }
      const signature = this.sign("operation", command.actor, command.action, command.parameters);
      const saved = await this.lookup(id, now);
      if (saved) {
        if (saved.signature !== signature) throw conflict("This operation identifier belongs to a different request.");
        if (command.authorizeReplay && !await command.authorizeReplay(saved.replayAuthority, saved.outcome)) {
          throw new OperationError("REPLAY_FORBIDDEN", "The operation outcome is unavailable.", 403);
        }
        return { ...saved.outcome, replayed: true };
      }
      if (now - Number(id.slice(0, 13)) >= RECEIPT_DAYS) {
        throw conflict("This operation identifier has expired. Check the current state before making a new request.");
      }
      if (await this.pruneReceipts() >= MAX_RECEIPTS) {
        throw new OperationError("RECEIPT_CAPACITY", "Operation receipt capacity reached. Try again after receipts expire.", 503);
      }

      const transaction = new Transaction(this);
      let committing = false;
      let result;
      try {
        const replayAuthority = await command.captureReplayAuthority?.();
        result = await context.run(transaction, task);
        if (!result?.ok) {
          await fs.rm(this.staging, { recursive: true, force: true });
          return result;
        }
        const record = {
          version: 1, layout: this.layout, id, signature, steps: transaction.steps,
          outcome: receipt(result), replayAuthority
        };
        this.validateRecord(record);
        await this.fault("before-commit", record);
        if (command.authorization) this.onAuthorizationChange?.();
        // A rename followed by a sync error is ambiguous and is handled
        // below even if the write has not returned.
        await writeFileAtomic(this.intent, JSON.stringify(record));
        committing = true;
        await this.fault("after-commit", record);
        await this.finish(record);
      } catch (error) {
        if (committing || error.code === "PERSISTENCE_UNCERTAIN") {
          this.stop();
          throw recoveryRequired(id);
        }
        await fs.rm(this.staging, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      for (const callback of transaction.callbacks) {
        try {
          await callback();
        } catch {
          this.onCallbackError?.();
        }
      }
      return result;
    });
  }

  async lookup(id, now) {
    let saved;
    try {
      saved = await readJson(path.join(this.receipts, id));
      if (saved) this.validateReceipt(saved);
    } catch {
      this.stop();
      throw recoveryRequired(id);
    }
    if (saved && now - saved.completedAt >= RECEIPT_DAYS) {
      throw conflict("This operation identifier has expired. Check the current state before making a new request.");
    }
    return saved;
  }

  async pruneReceipts() {
    const names = await fs.readdir(this.receipts);
    let retained = 0;
    for (const name of names) {
      if (!ID.test(name)) continue;
      // Completion cannot precede issuance by more than the allowed skew.
      if (this.now() - Number(name.slice(0, 13)) >= RECEIPT_DAYS - 60000) {
        const receipt = await readJson(path.join(this.receipts, name));
        if (receipt) {
          this.validateReceipt(receipt);
          if (this.now() - Math.max(receipt.completedAt, Number(name.slice(0, 13))) >= RECEIPT_DAYS) {
            await removeFileDurably(path.join(this.receipts, name));
            continue;
          }
        }
      }
      retained++;
    }
    return retained;
  }

  validateReceipt(receipt) {
    if (!HASH.test(receipt.signature) || !Number.isSafeInteger(receipt.completedAt) || receipt.outcome?.ok !== true ||
        (receipt.replayAuthority !== undefined && !HASH.test(receipt.replayAuthority))) {
      throw new Error("Invalid operation receipt.");
    }
  }

  target(filename, directory = false) {
    if (typeof filename !== "string" || filename !== path.resolve(filename)
      || below(this.root, filename) || filename === this.root
      || !((!directory && this.files.has(filename)) || this.trees.some((tree) => below(tree, filename)))) {
      throw new Error("Operation refers to an unsupported persistence path.");
    }
    return filename;
  }

  validateRecord(record) {
    if (record?.version !== 1 || record.layout !== this.layout || !ID.test(record.id) || !HASH.test(record.signature)
      || record.outcome?.ok !== true || (record.replayAuthority !== undefined && !HASH.test(record.replayAuthority))
      || !Array.isArray(record.steps) || record.steps.length > MAX_STEPS) {
      throw new Error("Invalid or incompatible committed operation.");
    }
    const state = (value) => value === null ||
      (value && HASH.test(value.hash) && Number.isInteger(value.mode) && value.mode >= 0 && value.mode <= 0o777);
    let total = 0;
    record.steps.forEach((step, index) => {
      this.target(step.target, step.kind === "move" || step.kind === "directory");
      if (step.kind === "write") {
        if (!state(step.before) || !state(step.after) || !step.after || step.blob !== String(index)
          || !Number.isSafeInteger(step.size) || step.size < 0) throw new Error("Invalid staged file step.");
        total += step.size;
      } else if (step.kind === "remove") {
        if (!step.before || !state(step.before)) throw new Error("Invalid removal step.");
      } else if (step.kind === "move") {
        this.target(step.source, true);
        if (!HASH.test(step.before)) throw new Error("Invalid tree move step.");
      } else if (step.kind !== "directory") {
        throw new Error("Unsupported operation step.");
      }
    });
    if (total > MAX_BYTES) throw new Error("Operation exceeds the staging limit.");
  }

  async finish(record) {
    this.validateRecord(record);
    await syncDirectory(this.root);
    // Verify every required blob before bringing any further records forward.
    for (const step of record.steps) {
      await validateAncestors(step.target);
      if (step.kind === "move") await validateAncestors(step.source);
      if (step.kind === "write") {
        const blob = path.join(this.staging, step.blob);
        const info = await fs.lstat(blob);
        if (!info.isFile() || info.size !== step.size ||
          (await fileState(blob)).hash !== step.after.hash) throw new Error("Staged bytes do not match the operation.");
      }
    }
    for (const [index, step] of record.steps.entries()) {
      await this.applyStep(step, record.steps);
      await this.fault("after-step", record, index);
    }
    const receiptFile = path.join(this.receipts, record.id);
    const existing = await readJson(receiptFile);
    if (existing) {
      this.validateReceipt(existing);
      if (existing.signature !== record.signature || existing.replayAuthority !== record.replayAuthority ||
          JSON.stringify(existing.outcome) !== JSON.stringify(record.outcome)) {
        throw new Error("Existing receipt conflicts with the committed operation.");
      }
      await syncDirectory(this.receipts);
    } else {
      await writeFileAtomic(receiptFile, JSON.stringify({
        signature: record.signature, outcome: record.outcome, replayAuthority: record.replayAuthority, completedAt: this.now()
      }));
    }
    await removeFileDurably(this.intent);
    await fs.rm(this.staging, { recursive: true, force: true });
  }

  async applyStep(step, steps) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const { target } = step;
    if (step.kind === "move") {
      const source = await directoryState(step.source);
      const destination = await directoryState(target);
      if (source === null && destination === step.before) {
        await syncDirectory(path.dirname(target));
        await syncDirectory(path.dirname(step.source));
        return;
      }
      if (source !== step.before || destination !== null) throw new Error("Unexpected state during tree recovery.");
      await renameDurably(step.source, target);
      if (await directoryState(target) !== step.before) throw new Error("Moved tree could not be verified.");
      return;
    }
    if (step.kind === "directory") {
      const info = await missingAsNull(fs.lstat(target));
      if (info) {
        if (!info.isDirectory()) throw new Error("Unexpected recovery directory.");
        const children = new Set(steps.filter((entry) => path.dirname(entry.target) === target)
          .map((entry) => path.basename(entry.target)));
        if ((await fs.readdir(target)).some((name) => !children.has(name))) {
          throw new Error("Unexpected entries in recovery directory.");
        }
        await syncDirectory(target);
        await syncDirectory(path.dirname(target));
      } else {
        await ensureDir(target, 0o700);
      }
      return;
    }
    const current = await fileState(target);
    const after = step.kind === "remove" ? null : step.after;
    if (same(current, after)) {
      await syncDirectory(path.dirname(target));
      return;
    }
    if (!same(current, step.before)) throw new Error("Unexpected state during file recovery.");
    if (step.kind === "remove") await removeFileDurably(target);
    else {
      const bytes = await fs.readFile(path.join(this.staging, step.blob));
      await writeFileAtomic(target, bytes, { mode: step.after.mode });
    }
    if (!same(await fileState(target), after)) throw new Error("Recovered file could not be verified.");
  }
}

class Transaction {
  constructor(journal) {
    this.journal = journal;
    this.steps = [];
    this.callbacks = [];
    this.bytes = 0;
  }

  add(step) {
    if (this.steps.length >= MAX_STEPS) throw new Error("Operation exceeds the step limit.");
    if (this.steps.some((entry) => entry.target === step.target)) throw new Error("Repeated authoritative target in operation.");
    this.steps.push(step);
  }

  async write(filename, content, options) {
    const target = this.journal.target(filename);
    await validateAncestors(target);
    const before = await fileState(target);
    const mode = options?.mode ?? before?.mode ?? 0o600;
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    this.bytes += bytes.length;
    if (this.bytes > MAX_BYTES) throw new Error("Operation exceeds the staging limit.");
    const blob = String(this.steps.length);
    this.add({ kind: "write", target, before, after: { hash: digest(bytes), mode }, blob, size: bytes.length });
    await ensureDir(this.journal.staging, 0o700);
    await writeFileAtomic(path.join(this.journal.staging, blob), bytes);
  }

  async remove(filename) {
    const target = this.journal.target(filename);
    await validateAncestors(target);
    const before = await fileState(target);
    if (before) this.add({ kind: "remove", target, before });
    return Boolean(before);
  }

  async move(source, destination) {
    const target = this.journal.target(destination, true);
    this.journal.target(source, true);
    await validateAncestors(source);
    await validateAncestors(target);
    const before = await directoryState(source);
    if (!before || await directoryState(target)) throw conflict("The source or destination changed. Refresh and retry.");
    let parent = path.dirname(target);
    while (this.steps.some((step) => step.kind === "directory" && step.target === parent)) parent = path.dirname(parent);
    if ((await fs.stat(source)).dev !== (await fs.stat(parent)).dev) {
      throw conflict("The destination requires a cross-filesystem move.");
    }
    this.add({ kind: "move", source, target, before });
  }

  async mkdir(dir) {
    const target = this.journal.target(dir, true);
    await validateAncestors(target);
    const existing = await missingAsNull(fs.lstat(target));
    if (existing?.isDirectory()) return;
    if (existing) throw new Error("Expected a persistent directory.");
    const parent = path.dirname(target);
    if (!await missingAsNull(fs.lstat(parent))) await this.mkdir(parent);
    if (!this.steps.some((step) => step.target === target)) this.add({ kind: "directory", target });
  }
}

function writeRecord(file, contents, options) {
  const transaction = context.getStore();
  return transaction ? transaction.write(file, contents, options) : writeFileAtomic(file, contents, options);
}

function removeRecord(file) {
  const transaction = context.getStore();
  return transaction ? transaction.remove(file) : removeFileDurably(file);
}

function moveTree(source, target) {
  const transaction = context.getStore();
  return transaction ? transaction.move(source, target) : renameDurably(source, target);
}

function makeTreeDirectory(dir) {
  const transaction = context.getStore();
  return transaction ? transaction.mkdir(dir) : ensureDir(dir);
}

function afterCommit(callback) {
  const transaction = context.getStore();
  if (transaction) transaction.callbacks.push(callback);
  else return callback();
}

module.exports = { Journal, OperationError, recoveryRequired, conflict, operationId,
  writeRecord, removeRecord, moveTree, makeTreeDirectory, afterCommit, RECEIPT_DAYS };
