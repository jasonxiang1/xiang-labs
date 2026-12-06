import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './security.mjs';

export const UUID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

// A single app replica, with the web process and delivery worker sharing one local volume.
// Transactions and leases prevent overlapping workers from claiming the same event.
export class EventStore {
  constructor(directory) {
    if (directory !== ':memory:') mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = directory === ':memory:' ? directory : join(directory, 'events.sqlite');
    this.db = new DatabaseSync(path, { timeout: 5000 });
    if (directory !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        payload TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt INTEGER NOT NULL,
        lease_until INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT,
        last_error TEXT,
        run_id TEXT,
        accepted_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_due ON events(delivery_status, next_attempt);
    `);
  }

  close() { this.db.close(); }
  get(id) { return this.db.prepare('SELECT * FROM events WHERE event_id = ?').get(id); }

  replay(id, owner, fingerprint) {
    const row = this.get(id);
    if (!row) return null;
    if (row.owner !== owner || row.fingerprint !== fingerprint) {
      throw new HttpError(409, 'EVENT_CONFLICT', 'This submission ID was already used for another capture.');
    }
    return row;
  }

  save(event, owner, fingerprint, enabled, now = Date.now()) {
    this.db.prepare(`INSERT OR IGNORE INTO events
      (event_id, owner, fingerprint, payload, delivery_status, next_attempt)
      VALUES (?, ?, ?, ?, ?, ?)`).run(event.eventId, owner, fingerprint, JSON.stringify(event), enabled ? 'queued' : 'disabled', now);
    return this.replay(event.eventId, owner, fingerprint);
  }

  claim(now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`SELECT * FROM events WHERE delivery_status IN ('queued', 'retrying')
        AND next_attempt <= ? AND lease_until <= ? ORDER BY next_attempt, event_id LIMIT 1`).get(now, now);
      if (!row) { this.db.exec('COMMIT'); return null; }
      const lease = randomUUID();
      this.db.prepare('UPDATE events SET lease_until = ?, lease_token = ?, attempts = attempts + 1 WHERE event_id = ?')
        .run(now + 60000, lease, row.event_id);
      this.db.exec('COMMIT');
      return { ...row, attempts: row.attempts + 1, lease_token: lease };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  finish(row, { status, error = null, runId = null, nextAttempt = 0 }, now = Date.now()) {
    this.db.prepare(`UPDATE events SET delivery_status = ?, last_error = ?, run_id = ?, next_attempt = ?,
      accepted_at = ?, lease_until = 0, lease_token = NULL WHERE event_id = ? AND lease_token = ?`)
      .run(status, error, runId, nextAttempt, status === 'accepted' ? new Date(now).toISOString() : null, row.event_id, row.lease_token);
  }

  requeue(id, now = Date.now()) {
    return this.db.prepare(`UPDATE events SET delivery_status = 'queued', next_attempt = ?, last_error = NULL,
      accepted_at = NULL, run_id = NULL
      WHERE event_id = ? AND lease_until <= ?`).run(now, id, now).changes;
  }
}

const stores = new Map();
export function eventStore(config) {
  if (!stores.has(config.dataDir)) stores.set(config.dataDir, new EventStore(config.dataDir));
  return stores.get(config.dataDir);
}

export function publicStatus(row) {
  return {
    eventId: row.event_id,
    deliveryStatus: row.delivery_status,
    attempts: row.attempts,
    acceptedAt: row.accepted_at,
    // Hook admission is not evidence of an attendance row or a delivered notification.
    databaseStatus: 'unknown', whatsappStatus: 'unknown',
  };
}

export function captureResponse(row) {
  return { ok: true, ...JSON.parse(row.payload), ...publicStatus(row) };
}
