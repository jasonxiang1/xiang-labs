import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventStore } from '../src/lib/events.mjs';
import { authenticateToken, authenticatedSession } from '../src/lib/auth.mjs';
import { createSession, readSession } from '../src/lib/security.mjs';
import { createHandlers } from '../src/lib/handlers.mjs';
import { createOwnerHandlers } from '../src/lib/owner-handlers.mjs';
import { historyFilters, pacificMidnight } from '../src/lib/history.mjs';
import { backupDatabase } from '../scripts/backup.mjs';
import { config, metadata, token as ownerToken, uploadRequest } from './helpers.mjs';

const request = (session, path = '/api/owner/people', method = 'GET', body, headers = {}) => new Request(`${config.origin}${path}`, {
  method, headers: { Cookie: `checkin_session=${session}`, ...(method !== 'GET' ? { Origin: config.origin, 'Content-Type': 'application/json' } : {}), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
function fixture(t) {
  const store = new EventStore(':memory:'); t.after(() => store.close());
  const person = store.createPerson('Alice');
  const token = store.issueToken(person.person_id);
  const identity = authenticateToken(token, config, store);
  return { store, person, token, identity, session: createSession(config, Date.now(), identity), owner: createSession(config) };
}

test('named token hashing, replacement and revocation immediately invalidate member sessions', t => {
  const { store, person, token, session } = fixture(t);
  assert.match(token, /^[a-f0-9]{64}$/);
  const row = store.memberByHash(createHash('sha256').update(token).digest('hex'));
  assert.notEqual(row.token_hash, token);
  assert.equal(authenticatedSession(request(session), config, store).personName, 'Alice');
  const replacement = store.issueToken(person.person_id);
  assert.equal(authenticateToken(token, config, store), null);
  assert.equal(authenticatedSession(request(session), config, store), null);
  const fresh = createSession(config, Date.now(), authenticateToken(replacement, config, store));
  assert.ok(authenticatedSession(request(fresh), config, store));
  store.revokeToken(person.person_id);
  assert.equal(authenticatedSession(request(fresh), config, store), null);
  assert.equal(authenticateToken(replacement, config, store), null);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM member_tokens').get().n, 1);
  assert.throws(() => store.issueToken('jason'), { status: 409 });
  assert.throws(() => store.revokeToken('jason'), { status: 409 });
});

test('owner rotation invalidates owner sessions; member credentials stay independent; legacy cookies are rejected', t => {
  const { store, session, owner } = fixture(t);
  const rotated = { ...config, tokenHash: createHash('sha256').update('new-owner-token').digest('hex') };
  assert.equal(authenticatedSession(request(owner), rotated, store), null);
  assert.ok(authenticatedSession(request(session), rotated, store));
  assert.equal(authenticatedSession(request(session), { ...config, secret: 'changed-secret' }, store), null);
  const payload = Buffer.from(JSON.stringify({ sid: 'a'.repeat(32), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 604800 })).toString('base64url');
  const signature = createHmac('sha256', config.secret).update(`${config.tokenHash}.${payload}`).digest('base64url');
  assert.equal(readSession(request(`${payload}.${signature}`), config), null);
  assert.equal(authenticateToken(ownerToken, config, store).personId, 'jason');
});

test('owner APIs enforce roles, origin and field allowlists; raw tokens are not listed again', async t => {
  const { store, owner, session, person } = fixture(t);
  const api = createOwnerHandlers({ store });
  assert.equal((await api(request('bad'), config, { resource: 'people' })).status, 401);
  assert.equal((await api(request(session), config, { resource: 'people' })).status, 403);
  assert.equal((await api(request(owner, undefined, 'POST', { name: 'Eve' }, { Origin: 'https://other.example' }), config, { resource: 'people' })).status, 403);
  assert.equal((await api(request(owner, undefined, 'POST', { name: 'Eve', role: 'owner' }), config, { resource: 'people' })).status, 400);
  const created = await api(request(owner, undefined, 'POST', { name: 'Alice' }), config, { resource: 'people' });
  assert.equal(created.status, 201); // Duplicate display names are allowed.
  const newPerson = (await created.json()).person;
  const issued = await api(request(owner, undefined, 'POST'), config, { resource: 'token', personId: newPerson.person_id });
  const raw = (await issued.json()).token;
  assert.equal(issued.status, 201);
  const listed = await api(request(owner), config, { resource: 'people' });
  const serialized = await listed.text();
  assert.ok(!serialized.includes(raw)); assert.ok(!serialized.includes('token_hash'));
  assert.equal((await api(request(owner, undefined, 'DELETE'), config, { resource: 'token', personId: person.person_id })).status, 200);
  assert.equal((await api(request(owner, undefined, 'DELETE'), config, { resource: 'token', personId: 'jason' })).status, 409);
});

test('server identity, immutable snapshots, repeated actions and cross-session ownership', async t => {
  const { store, person, identity, session, owner } = fixture(t);
  const handlers = createHandlers({ store, photoValidator: async () => {} });
  const id = randomUUID(), capture = metadata(), headers = { 'Idempotency-Key': id };
  const first = await handlers.checkin(uploadRequest({ session, capture, headers }), config);
  const original = await first.json();
  assert.equal(original.personId, person.person_id); assert.equal(original.personName, 'Alice');
  const immutablePayload = store.get(id).payload;
  store.renamePerson(person.person_id, 'Alice Renamed');
  for (const eventType of ['check_in', 'check_in', 'check_out', 'check_out']) {
    const response = await handlers.checkin(uploadRequest({ session, eventType, capture: { ...metadata(), longitude: Math.random() * 100 } }), config);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).personName, 'Alice Renamed');
  }
  assert.equal(store.get(id).payload, immutablePayload);
  const secondSession = createSession(config, Date.now(), identity);
  assert.deepEqual(await (await handlers.checkin(uploadRequest({ session: secondSession, capture, headers }), config)).json(), original);
  const other = store.createPerson('Other');
  const otherIdentity = authenticateToken(store.issueToken(other.person_id), config, store);
  const otherSession = createSession(config, Date.now(), otherIdentity);
  assert.equal((await handlers.checkin(uploadRequest({ session: otherSession, capture, headers }), config)).status, 409);
  assert.equal((await handlers.eventStatus(request(secondSession), id, config)).status, 200);
  assert.equal((await handlers.eventStatus(request(owner), id, config)).status, 200);
  assert.equal((await handlers.eventStatus(request(otherSession), id, config)).status, 404);
  assert.equal((await handlers.checkin(uploadRequest({ session, capture: { ...metadata(), personId: 'jason' } }), config)).status, 422);
  assert.equal((await handlers.checkin(uploadRequest({ session, extra: form => form.append('personName', 'Jason') }), config)).status, 400);
});

test('revocation while JPEG validation is pending prevents the save', async t => {
  const { store, person, session } = fixture(t);
  const handlers = createHandlers({ store, photoValidator: async () => store.revokeToken(person.person_id) });
  assert.equal((await handlers.checkin(uploadRequest({ session }), config)).status, 401);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get().n, 0);
});

test('Pacific two-week defaults, adjustable ranges, DST boundaries and invalid filters', () => {
  const defaults = historyFilters(new URLSearchParams(), new Date('2026-12-06T07:00:00Z'));
  assert.equal(defaults.fromDate, '2026-11-22'); assert.equal(defaults.toDate, '2026-12-05');
  assert.equal(Date.parse(pacificMidnight('2026-03-09')) - Date.parse(pacificMidnight('2026-03-08')), 23 * 3600000);
  assert.equal(Date.parse(pacificMidnight('2026-11-02')) - Date.parse(pacificMidnight('2026-11-01')), 25 * 3600000);
  const longer = historyFilters(new URLSearchParams('from=2026-01-01&to=2026-12-31'));
  assert.equal(longer.fromDate, '2026-01-01');
  for (const invalid of ['to=invalid', 'from=2026-02-30', 'from=2026-12-31&to=2026-01-01', 'page=-1', 'eventType=delete', 'deliveryStatus=sent']) {
    assert.throws(() => historyFilters(new URLSearchParams(invalid)), { status: 400 });
  }
});

test('history pagination and combined filters include inclusive Pacific end date only', t => {
  const { store, person } = fixture(t);
  for (let i = 0; i < 53; i++) {
    const event = { schemaVersion: 1, eventId: randomUUID(), personId: person.person_id, personName: 'Alice', eventType: 'check_in', ...metadata(Date.parse('2026-12-05T09:00:00Z') + i * 1000), receivedAt: new Date().toISOString() };
    store.save(event, person.person_id, String(i), true);
  }
  const filters = historyFilters(new URLSearchParams(`personId=${person.person_id}&from=2026-12-05&to=2026-12-05&eventType=check_in&deliveryStatus=queued`));
  assert.equal(store.attendance(filters).events.length, 50);
  assert.equal(store.attendance({ ...filters, page: 2 }).events.length, 3);
  assert.equal(store.attendance({ ...filters, eventType: 'check_out' }).total, 0);
  assert.equal(store.attendance({ ...filters, until: pacificMidnight('2026-12-05') }).total, 0);
});

test('consistent backup captures committed WAL data before transactional legacy migration', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'attendance-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE events (
    event_id TEXT PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL,
    delivery_status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL,
    lease_until INTEGER NOT NULL DEFAULT 0, lease_token TEXT, last_error TEXT, run_id TEXT, accepted_at TEXT
  ) STRICT;`);
  const event = { schemaVersion: 1, eventId: randomUUID(), personId: 'jason', personName: 'Jason', eventType: 'check_in', ...metadata(), receivedAt: new Date().toISOString() };
  const payload = JSON.stringify(event);
  db.prepare('INSERT INTO events(event_id, owner, fingerprint, payload, delivery_status, attempts, next_attempt) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(event.eventId, 'legacy-session-hash', 'unchanged-fingerprint', payload, 'retrying', 4, 12345);
  const backupPath = await backupDatabase(dir);
  const snapshot = new DatabaseSync(backupPath, { readOnly: true });
  assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 0);
  assert.equal(snapshot.prepare('SELECT payload FROM events').get().payload, payload);
  assert.equal(statSync(backupPath).mode & 0o777, 0o600);
  snapshot.close(); db.close();
  const store = new EventStore(dir); t.after(() => store.close());
  const migrated = store.get(event.eventId);
  assert.equal(migrated.payload, payload); assert.equal(migrated.owner, 'legacy-session-hash');
  assert.equal(migrated.fingerprint, 'unchanged-fingerprint'); assert.equal(migrated.person_id, 'jason');
  assert.equal(migrated.delivery_status, 'retrying'); assert.equal(migrated.attempts, 4); assert.equal(migrated.next_attempt, 12345);
  assert.equal(store.replay(event.eventId, 'jason', 'unchanged-fingerprint').event_id, event.eventId);
  store.migrate(); assert.equal(store.people().length, 1);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
  const queued = store.claim(20000);
  assert.equal(queued.event_id, event.eventId); assert.equal(queued.payload, payload); assert.equal(queued.attempts, 5);
  await assert.rejects(backupDatabase(dir, backupPath)); // Never overwrite an existing backup.
});

test('failed legacy migration rolls back person schema and ownership changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'attendance-migration-failure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL, payload TEXT NOT NULL,
    delivery_status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL,
    lease_until INTEGER NOT NULL DEFAULT 0, lease_token TEXT, last_error TEXT, run_id TEXT, accepted_at TEXT
  ) STRICT; INSERT INTO events(event_id, owner, fingerprint, payload, delivery_status, next_attempt)
    VALUES ('broken', 'original-owner', 'original-fingerprint', 'invalid json', 'queued', 0);`);
  db.close();
  assert.throws(() => new EventStore(dir));
  const inspected = new DatabaseSync(join(dir, 'events.sqlite'), { readOnly: true });
  t.after(() => inspected.close());
  assert.equal(inspected.prepare('PRAGMA user_version').get().user_version, 0);
  assert.equal(inspected.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'people'").get().n, 0);
  assert.equal(inspected.prepare('PRAGMA table_info(events)').all().some(column => column.name === 'person_id'), false);
  assert.equal(inspected.prepare('SELECT payload FROM events').get().payload, 'invalid json');
});
