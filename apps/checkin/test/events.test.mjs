import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventStore, publicStatus } from '../src/lib/events.mjs';
import { deliverOne } from '../src/lib/delivery.mjs';
import { integrationConfig } from '../src/lib/integration-config.mjs';
import { createHandlers } from '../src/lib/handlers.mjs';
import { createSession } from '../src/lib/security.mjs';
import { config, uploadRequest, metadata } from './helpers.mjs';

const integration = { url: 'http://openclaw-jason-dev:18789/hooks/agent', token: 'x'.repeat(64), agentId: 'main' };
const event = () => ({ schemaVersion: 1, eventId: randomUUID(), personId: 'jason', personName: 'Jason', eventType: 'check_in', ...metadata(), receivedAt: new Date().toISOString() });

test('persistent events survive reopening, contain no photos, and leases prevent overlapping sends', t => {
  const dir = mkdtempSync(join(tmpdir(), 'checkin-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const capture = event();
  const first = new EventStore(dir);
  first.save(capture, 'owner', 'fingerprint', true, 1000);
  first.close();
  const second = new EventStore(dir);
  const third = new EventStore(dir);
  t.after(() => { second.close(); third.close(); });
  assert.deepEqual(JSON.parse(second.get(capture.eventId).payload), capture);
  assert.equal(statSync(join(dir, 'events.sqlite')).mode & 0o777, 0o600);
  const lease = second.claim(1000);
  assert.equal(third.claim(1001), null);
  const recovered = third.claim(61001);
  assert.equal(recovered.event_id, capture.eventId);
  second.finish(lease, { status: 'accepted', runId: 'stale-worker' }, 61002);
  assert.equal(second.get(capture.eventId).delivery_status, 'queued');
  third.finish(recovered, { status: 'accepted', runId: 'real-worker' }, 61003);
  assert.equal(second.get(capture.eventId).run_id, 'real-worker');
  assert.equal(Object.keys(second.get(capture.eventId)).some(key => /photo|image/.test(key)), false);
});

test('hook contract, retry payload stability and admission are distinct from downstream completion', async t => {
  const store = new EventStore(':memory:'); t.after(() => store.close());
  const capture = event(); store.save(capture, 'owner', 'fingerprint', true, 1000);
  const requests = [];
  const fetchImpl = async (url, options) => {
    assert.equal(url, integration.url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${integration.token}`);
    assert.equal(options.headers['Idempotency-Key'], capture.eventId);
    requests.push(options.body);
    if (requests.length === 1) return new Response('private error body', { status: 503 });
    return Response.json({ ok: true, runId: randomUUID() });
  };
  await deliverOne(store, integration, { fetchImpl, now: 1000 });
  assert.equal(store.get(capture.eventId).delivery_status, 'retrying');
  assert.equal(await deliverOne(store, integration, { fetchImpl, now: 1001 }), false);
  await deliverOne(store, integration, { fetchImpl, now: 10000 });
  assert.equal(requests[0], requests[1]);
  const body = JSON.parse(requests[0]);
  assert.equal(body.deliver, false); assert.equal(body.agentId, 'main');
  assert.equal(body.sessionMode, 'isolated'); assert.equal(body.allowUnsafeExternalContent, false);
  assert.deepEqual(JSON.parse(body.message.split('EVENT_JSON:\n')[1]), capture);
  const status = publicStatus(store.get(capture.eventId));
  assert.equal(status.deliveryStatus, 'accepted');
  assert.equal(status.databaseStatus, 'unknown'); assert.equal(status.whatsappStatus, 'unknown');
  assert.equal(await deliverOne(store, integration, { fetchImpl, now: 100000 }), false);
});

test('permanent rejection blocks retries; operator retry preserves the original event', async t => {
  const store = new EventStore(':memory:'); t.after(() => store.close());
  const capture = event(); store.save(capture, 'owner', 'hash', true, 0);
  await deliverOne(store, integration, { now: 1, fetchImpl: async () => new Response('secret', { status: 401 }) });
  assert.equal(store.get(capture.eventId).delivery_status, 'blocked');
  assert.equal(store.get(capture.eventId).last_error, 'HTTP_401');
  assert.equal(await deliverOne(store, integration, { now: 100000 }), false);
  assert.equal(store.requeue(capture.eventId, 100001), 1);
  assert.deepEqual(JSON.parse(store.get(capture.eventId).payload), capture);
});

test('network uncertainty and invalid success bodies retry without retaining response secrets', async t => {
  const store = new EventStore(':memory:'); t.after(() => store.close());
  for (const fetchImpl of [async () => { throw new Error('sensitive network details'); }, async () => Response.json({ ok: true }), async () => new Response('x'.repeat(17000))]) {
    const capture = event(); store.save(capture, 'owner', 'hash', true, 0);
    await deliverOne(store, integration, { now: 1, fetchImpl });
    const row = store.get(capture.eventId);
    assert.equal(row.delivery_status, 'retrying');
    assert.equal(row.last_error, 'DELIVERY_UNCONFIRMED');
    assert.ok(row.next_attempt > 1);
    store.finish(store.claim(row.next_attempt), { status: 'blocked' });
  }
});

test('identical submission retries retain event and receipt time; conflicting captures and other sessions are rejected', async t => {
  const store = new EventStore(':memory:'); t.after(() => store.close());
  const handlers = createHandlers({ store, photoValidator: async () => {} });
  const session = createSession(config), id = randomUUID(), capture = metadata();
  const headers = { 'Idempotency-Key': id };
  const first = await handlers.checkin(uploadRequest({ session, capture, headers }), config);
  const result = await first.json();
  assert.equal(result.eventId, id); assert.equal(result.personId, 'jason');
  assert.equal(result.deliveryStatus, 'disabled');
  const repeated = await handlers.checkin(uploadRequest({ session, capture, headers }), config);
  assert.deepEqual(await repeated.json(), result);
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 180000;
    const staleReplay = await handlers.checkin(uploadRequest({ session, capture, headers }), config);
    assert.equal(staleReplay.status, 200);
    assert.deepEqual(await staleReplay.json(), result);
  } finally { Date.now = originalNow; }
  assert.equal((await handlers.checkin(uploadRequest({ session, capture: { ...capture, latitude: 0 }, headers }), config)).status, 409);
  assert.equal((await handlers.checkin(uploadRequest({ capture, headers }), config)).status, 409);
  const statusRequest = cookie => new Request(`${config.origin}/api/checkin/events/${id}`, { headers: { Cookie: `checkin_session=${cookie}` } });
  assert.equal((await handlers.eventStatus(statusRequest(session), id, config)).status, 200);
  assert.equal((await handlers.eventStatus(statusRequest(createSession(config)), id, config)).status, 404);
  assert.equal((await handlers.eventStatus(statusRequest('bad'), id, config)).status, 401);
  assert.equal((await handlers.checkin(uploadRequest({ headers: { 'Idempotency-Key': 'bad' } }), config)).status, 400);
});

test('integration configuration requires a pair and refuses unsafe URLs and malformed credentials', () => {
  assert.equal(integrationConfig({}).integration, null);
  assert.throws(() => integrationConfig({ CHECKIN_OPENCLAW_HOOK_URL: integration.url }));
  for (const url of ['file:///hooks/agent', 'http://user:pass@example.com/hooks/agent', 'https://example.com/hooks/agent?token=x', 'https://example.com/wrong']) {
    assert.throws(() => integrationConfig({ CHECKIN_OPENCLAW_HOOK_URL: url, CHECKIN_OPENCLAW_HOOK_TOKEN: integration.token }));
  }
  assert.deepEqual(integrationConfig({ CHECKIN_OPENCLAW_HOOK_URL: integration.url, CHECKIN_OPENCLAW_HOOK_TOKEN: integration.token }).integration, integration);
});
