import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { IS_WIN } from './platform.mjs';

const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

/**
 * Acquires a process-lifetime OS kernel exclusive file lock using SQLite's
 * POSIX fcntl(F_SETLK, F_WRLCK) in EXCLUSIVE locking mode with an open
 * uncommitted EXCLUSIVE transaction and busy_timeout = 0.
 *
 * Guarantees:
 * - Atomic across N simultaneous cold-starting processes (zero TOCTOU window).
 * - Automatically released by the macOS XNU kernel if the process crashes or receives SIGKILL.
 */
export class ExclusiveHubLock {
  #db = null;
  #bootId = randomUUID();
  #acquired = false;

  constructor(lockDbPath) {
    this.lockDbPath = lockDbPath;
  }

  get bootId() {
    return this.#bootId;
  }

  tryAcquire() {
    if (this.#acquired) return { acquired: true, bootId: this.#bootId };
    const maxAttempts = IS_WIN ? 4 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let db = null;
      try {
        db = new DatabaseSync(this.lockDbPath);
        db.exec('PRAGMA journal_mode = DELETE;');
        db.exec('PRAGMA busy_timeout = 0;');
        db.exec('PRAGMA locking_mode = EXCLUSIVE;');
        // BEGIN EXCLUSIVE immediately requests an OS-level exclusive write lock (fcntl on POSIX, LockFileEx on Win32).
        db.exec('BEGIN EXCLUSIVE;');
        db.exec(`
          CREATE TABLE IF NOT EXISTS hub_lock_owner (
            slot INTEGER PRIMARY KEY CHECK (slot = 1),
            pid INTEGER NOT NULL,
            boot_id TEXT NOT NULL,
            acquired_at INTEGER NOT NULL
          );
        `);
        db.prepare(
          'INSERT OR REPLACE INTO hub_lock_owner (slot, pid, boot_id, acquired_at) VALUES (1, ?, ?, ?)'
        ).run(process.pid, this.#bootId, Date.now());

        // Keep transaction open intentionally so libsqlite3 retains the OS EXCLUSIVE lock
        // for the entire lifetime of this Hub process.
        this.#db = db;
        this.#acquired = true;
        return { acquired: true, bootId: this.#bootId, pid: process.pid };
      } catch (err) {
        if (db) {
          try { db.close(); } catch {}
        }
        const msg = String(err?.message || err);
        if (err?.errcode === 5 || msg.includes('database is locked') || msg.includes('SQLITE_BUSY')) {
          return { acquired: false, reason: 'LOCK_HELD_BY_ACTIVE_HUB' };
        }
        const isTransientWinIo = IS_WIN && attempt < maxAttempts && (
          err?.errcode === 10 || // SQLITE_IOERR
          err?.code === 'EACCES' ||
          err?.code === 'EBUSY' ||
          msg.includes('SQLITE_IOERR') ||
          msg.includes('disk I/O error')
        );
        if (isTransientWinIo) {
          Atomics.wait(SLEEP_ARR, 0, 0, 40 * attempt);
          continue;
        }
        throw err;
      }
    }
    return { acquired: false, reason: 'LOCK_HELD_BY_ACTIVE_HUB' };
  }

  release() {
    if (!this.#db) return;
    try {
      this.#db.exec('ROLLBACK;');
    } catch {}
    try {
      this.#db.close();
    } catch {}
    this.#db = null;
    this.#acquired = false;
  }
}
