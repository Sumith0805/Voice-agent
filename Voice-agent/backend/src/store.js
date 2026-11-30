import fs from 'node:fs';
import path from 'node:path';

/**
 * Tiny document store: named collections of objects keyed by `id`.
 * Held in memory, persisted atomically (write temp + rename) to one JSON file.
 * Pass `file = null` for a purely in-memory store (tests).
 * Swap for SQLite/Postgres later by keeping this same interface.
 */
export class Store {
  constructor(file) {
    this.file = file;
    this.data = { users: {}, incidents: {} };
    if (file) this.#load();
  }

  #load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.data = { users: {}, incidents: {}, ...JSON.parse(raw) };
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${e.message}`);
    }
  }

  #flush() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }

  get(col, id) {
    return this.data[col]?.[id] ?? null;
  }

  put(col, obj) {
    (this.data[col] ??= {})[obj.id] = obj;
    this.#flush();
    return obj;
  }

  list(col, pred = () => true) {
    return Object.values(this.data[col] ?? {}).filter(pred);
  }
}
