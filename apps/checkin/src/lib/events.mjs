import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
    try { this.migrate(); }
    catch (error) { this.db.close(); throw error; }
  }

  migrate() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version > 1) throw new Error('This attendance database requires a newer application.');
      if (version < 1) {
        this.db.exec(`
          CREATE TABLE people (
            person_id TEXT PRIMARY KEY, name TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('owner', 'member')), created_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO people VALUES ('jason', 'Jason', 'owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
          CREATE TABLE member_tokens (
            credential_id TEXT PRIMARY KEY, person_id TEXT NOT NULL UNIQUE,
            token_hash TEXT NOT NULL UNIQUE, version INTEGER NOT NULL,
            revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
          ) STRICT;
          ALTER TABLE events ADD COLUMN person_id TEXT;
          ALTER TABLE events ADD COLUMN captured_at TEXT;
          ALTER TABLE events ADD COLUMN received_at TEXT;
          ALTER TABLE events ADD COLUMN event_type TEXT;
          UPDATE events SET person_id = 'jason', captured_at = json_extract(payload, '$.capturedAt'),
            received_at = json_extract(payload, '$.receivedAt'), event_type = json_extract(payload, '$.eventType');
          CREATE INDEX events_history ON events(captured_at DESC, event_id DESC);
          CREATE INDEX events_person_history ON events(person_id, captured_at DESC, event_id DESC);
          PRAGMA user_version = 1;
        `);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  person(id) { return this.db.prepare('SELECT * FROM people WHERE person_id = ?').get(id); }
  people() {
    return this.db.prepare(`SELECT p.*, CASE WHEN p.role = 'owner' THEN 'environment'
      WHEN t.credential_id IS NULL THEN 'not_issued' WHEN t.revoked = 1 THEN 'revoked' ELSE 'active' END AS token_status
      FROM people p LEFT JOIN member_tokens t ON p.person_id = t.person_id ORDER BY p.role DESC, p.created_at, p.person_id`).all();
  }
  createPerson(name) {
    const id = randomUUID();
    this.db.prepare("INSERT INTO people VALUES (?, ?, 'member', ?)").run(id, name, new Date().toISOString());
    return this.person(id);
  }
  renamePerson(id, name) {
    if (!this.db.prepare('UPDATE people SET name = ? WHERE person_id = ?').run(name, id).changes) throw new HttpError(404, 'PERSON_NOT_FOUND', 'Person not found.');
    return this.person(id);
  }
  member(id) {
    return this.db.prepare(`SELECT t.*, p.name, p.role FROM member_tokens t
      JOIN people p ON p.person_id = t.person_id WHERE credential_id = ?`).get(id);
  }
  memberByHash(hash) {
    return this.db.prepare(`SELECT t.*, p.name, p.role FROM member_tokens t
      JOIN people p ON p.person_id = t.person_id WHERE token_hash = ? AND revoked = 0`).get(hash);
  }
  issueToken(id) {
    const person = this.person(id);
    if (!person) throw new HttpError(404, 'PERSON_NOT_FOUND', 'Person not found.');
    if (person.role === 'owner') throw new HttpError(409, 'OWNER_TOKEN_MANAGED', 'The owner token is managed through the existing credential CLI.');
    const token = randomBytes(32).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    this.db.prepare(`INSERT INTO member_tokens VALUES (?, ?, ?, 1, 0, ?)
      ON CONFLICT(person_id) DO UPDATE SET token_hash = excluded.token_hash, version = version + 1,
      revoked = 0, created_at = excluded.created_at`).run(randomUUID(), id, hash, new Date().toISOString());
    return token;
  }
  revokeToken(id) {
    const person = this.person(id);
    if (!person) throw new HttpError(404, 'PERSON_NOT_FOUND', 'Person not found.');
    if (person.role === 'owner') throw new HttpError(409, 'OWNER_TOKEN_MANAGED', 'The owner token cannot be revoked here.');
    this.db.prepare('UPDATE member_tokens SET revoked = 1, version = version + 1 WHERE person_id = ?').run(id);
  }

  attendance({ personId, from, until, eventType, deliveryStatus, page = 1 }) {
    const clauses = ['captured_at >= ?', 'captured_at < ?'];
    const values = [from, until];
    for (const [column, value] of [['person_id', personId], ['event_type', eventType], ['delivery_status', deliveryStatus]]) {
      if (value) { clauses.push(`${column} = ?`); values.push(value); }
    }
    const where = clauses.join(' AND ');
    const total = this.db.prepare(`SELECT count(*) AS total FROM events WHERE ${where}`).get(...values).total;
    const rows = this.db.prepare(`SELECT * FROM events WHERE ${where} ORDER BY captured_at DESC, event_id DESC LIMIT 50 OFFSET ?`)
      .all(...values, (page - 1) * 50);
    return { events: rows.map(captureResponse), total, page, pageSize: 50 };
  }

  close() { this.db.close(); }
  get(id) { return this.db.prepare('SELECT * FROM events WHERE event_id = ?').get(id); }

  replay(id, owner, fingerprint) {
    const row = this.get(id);
    if (!row) return null;
    if (row.person_id !== owner || row.fingerprint !== fingerprint) {
      throw new HttpError(409, 'EVENT_CONFLICT', 'This submission ID was already used for another capture.');
    }
    return row;
  }

  save(event, owner, fingerprint, enabled, now = Date.now()) {
    this.db.prepare(`INSERT OR IGNORE INTO events
      (event_id, owner, fingerprint, payload, delivery_status, next_attempt, person_id, captured_at, received_at, event_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(event.eventId, owner, fingerprint, JSON.stringify(event), enabled ? 'queued' : 'disabled', now,
        owner, event.capturedAt, event.receivedAt, event.eventType);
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
