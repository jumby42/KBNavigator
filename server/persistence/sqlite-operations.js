const crypto = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { OperationError, conflict, operationId, recoveryRequired, RECEIPT_DAYS } = require("./journal");
const { canonical } = require("./records");
const { currentState } = require("./state-store");

const operations = new AsyncLocalStorage();
const OPERATION_ID = /^(\d{13})\.[a-f0-9]{32}$/;
const MAX_RECEIPTS = 50000;
const MAX_STEPS = 4096;
const MAX_BYTES = 512 * 1024 * 1024;

class SQLiteOperations {
  constructor(store, fault = async () => {}) {
    this.store = store;
    this.fault = fault;
    this.tail = Promise.resolve();
    this.failed = false;
    this.key = this.store.transaction(() => {
      const saved = store.statement("SELECT value FROM metadata WHERE name = 'receipt-key'").get();
      if (saved?.value?.length === 32) return Buffer.from(saved.value);
      if (saved) throw recoveryRequired();
      const generated = crypto.randomBytes(32);
      store.statement("INSERT INTO metadata(name, value) VALUES ('receipt-key', ?)").run(generated);
      return generated;
    });
  }

  sign(...values) {
    return crypto.createHmac("sha256", this.key).update(JSON.stringify(canonical(values))).digest("hex");
  }

  exclusive(task) {
    const run = this.tail.then(task);
    this.tail = run.catch(() => {});
    return run;
  }

  stop() {
    this.failed = true;
    this.onAuthorizationChange?.();
  }

  guardExternalWrite(task) {
    return this.exclusive(async () => {
      if (this.failed) throw recoveryRequired();
      this.onAuthorizationChange?.();
      try {
        return await task();
      } catch (error) {
        if (!this.store.db || error.code === "PERSISTENCE_UNCERTAIN") {
          this.stop();
          throw recoveryRequired();
        }
        throw error;
      }
    });
  }

  run(command, task, receipt = () => ({ ok: true })) {
    return this.exclusive(async () => {
      if (this.failed) throw recoveryRequired();
      const now = Date.now();
      const id = command.id ?? operationId(now);
      if (typeof id !== "string" || !OPERATION_ID.test(id) || Number(id.slice(0, 13)) > now + 60000) {
        throw new OperationError("INVALID_OPERATION_ID", "Invalid operation identifier.", 400);
      }
      const signature = this.sign("operation", command.actor, command.action, command.parameters);
      const row = this.store.statement("SELECT completed_at, payload FROM receipts WHERE id = ?").get(id);
      if (row) {
        if (now - row.completed_at >= RECEIPT_DAYS) throw expiredOperation();
        const saved = JSON.parse(row.payload);
        if (saved.signature !== signature) throw conflict("This operation identifier belongs to a different request.");
        if (command.authorizeReplay && !await command.authorizeReplay(saved.replayAuthority, saved.outcome)) {
          throw new OperationError("REPLAY_FORBIDDEN", "The operation outcome is unavailable.", 403);
        }
        return { ...saved.outcome, replayed: true };
      }
      if (now - Number(id.slice(0, 13)) >= RECEIPT_DAYS) throw expiredOperation();

      const operation = { changes: [], callbacks: [], bytes: 0 };
      const replayAuthority = await command.captureReplayAuthority?.();
      const result = await operations.run(operation, task);
      if (!result?.ok) return result;
      const record = { id, signature, outcome: receipt(result), replayAuthority };
      await this.fault("before-commit", record);
      if (command.authorization) this.onAuthorizationChange?.();
      this.store.transaction(() => {
        this.store.statement("DELETE FROM receipts WHERE completed_at <= ?").run(now - RECEIPT_DAYS);
        if (this.store.statement("SELECT count(*) AS total FROM receipts").get().total >= MAX_RECEIPTS) {
          throw new OperationError("RECEIPT_CAPACITY", "Operation receipt capacity reached. Try again after receipts expire.", 503);
        }
        for (const change of operation.changes) change();
        this.store.statement("INSERT INTO receipts(id, completed_at, payload) VALUES (?, ?, ?)")
          .run(id, Math.max(Date.now(), Number(id.slice(0, 13))), JSON.stringify(record));
      });
      try {
        await this.fault("after-commit", record);
      } catch {
        this.stop();
        throw recoveryRequired(id);
      }
      const cleanup = await this.store.finishAttachmentDeletion();
      if (cleanup.failures) {
        result.attachmentCleanupPending = true;
        this.onAttachmentCleanupError?.(cleanup.failures);
      }
      for (const callback of operation.callbacks) {
        try {
          await callback();
        } catch {
          this.onCallbackError?.();
        }
      }
      return result;
    });
  }
}

function expiredOperation() {
  return conflict("This operation identifier has expired. Check the current state before making a new request.");
}

function stageMutation(action, bytes = 0) {
  const operation = operations.getStore();
  if (!operation) return currentState().transaction(action);
  operation.bytes += bytes;
  if (operation.changes.length >= MAX_STEPS || operation.bytes > MAX_BYTES) {
    throw new OperationError("OPERATION_CAPACITY", "The operation exceeds the storage transaction limit.", 413);
  }
  operation.changes.push(action);
}

async function writeRecord(filename, content, options) {
  const store = currentState();
  const key = store.key(filename);
  const encoding = typeof options === "string" ? options : options?.encoding;
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, encoding || "utf8");
  stageMutation(() => store.setRecord(key, data), data.length);
}

function writeAttachmentAlias(filename, attachment) {
  const store = currentState();
  const key = store.key(filename);
  stageMutation(() => store.setRecord(key, null, attachment));
}

async function removeRecord(filename, { immediate = false } = {}) {
  const store = currentState();
  const key = store.key(filename);
  if (!store.entry(key)) return false;
  stageMutation(() => store.remove(key, false, immediate));
  return true;
}

async function removeTree(filename, { immediate = false } = {}) {
  const store = currentState();
  const key = store.key(filename);
  stageMutation(() => store.remove(key, true, immediate));
}

async function moveTree(source, destination) {
  const store = currentState();
  const from = store.key(source);
  const to = store.key(destination);
  stageMutation(() => store.move(from, to));
}

async function makeTreeDirectory(filename) {
  const store = currentState();
  const key = store.key(filename);
  stageMutation(() => store.createDirectory(key, true));
}

function afterCommit(callback) {
  const operation = operations.getStore();
  if (operation) operation.callbacks.push(callback);
  else return callback();
}

module.exports = { SQLiteOperations, writeRecord, writeAttachmentAlias, removeRecord, removeTree, moveTree, makeTreeDirectory, afterCommit, stageMutation };
