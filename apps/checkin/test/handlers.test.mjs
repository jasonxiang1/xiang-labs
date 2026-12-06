import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandlers as handlersFactory } from '../src/lib/handlers.mjs';
import { EventStore } from '../src/lib/events.mjs';
const createHandlers = options => handlersFactory({ store: new EventStore(':memory:'), ...options });
import { createSession } from '../src/lib/security.mjs';
import { config, jpeg, loginRequest, metadata, uploadRequest } from './helpers.mjs';

test('login returns a session cookie and logout expires it', async () => {
  const handlers = createHandlers();
  const login = await handlers.login(loginRequest(), '127.0.0.1', config);
  assert.equal(login.status, 200); assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  const logout = await handlers.logout(new Request(`${config.origin}/api/logout`, { method: 'POST', headers: { Origin: config.origin } }), config);
  assert.equal(logout.status, 200); assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
});
test('invalid credentials and login rate limit return generic errors', async () => {
  const handlers = createHandlers();
  for (let i = 0; i < 10; i++) assert.equal((await handlers.login(loginRequest('wrong'), '127.0.0.1', config)).status, 401);
  const limited = await handlers.login(loginRequest(), '127.0.0.1', config);
  assert.equal(limited.status, 429); assert.ok(limited.headers.get('retry-after'));
});
test('malformed and cross-origin login requests fail', async () => {
  const handlers = createHandlers();
  assert.equal((await handlers.login(loginRequest(undefined, { Origin: 'https://other.example' }), '127.0.0.1', config)).status, 403);
  const malformed = new Request(`${config.origin}/api/login`, { method: 'POST', headers: { Origin: config.origin, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal((await handlers.login(malformed, '127.0.0.1', config)).status, 400);
});
test('authentication and origin rejection happen before image parsing', async () => {
  let parsed = 0;
  const handlers = createHandlers({ photoValidator: async () => { parsed++; return; } });
  assert.equal((await handlers.checkin(uploadRequest({ session: 'bad' }), config)).status, 401);
  assert.equal((await handlers.checkin(uploadRequest({ headers: { Origin: 'https://other.example' } }), config)).status, 403);
  assert.equal(parsed, 0);
});
test('successful check-in/out returns selected capture fields and the captured JPEG reaches validation', async () => {
  const handlers = createHandlers({ photoValidator: async bytes => { assert.deepEqual(bytes, jpeg); return; } });
  for (const eventType of ['check_in', 'check_out']) {
    const response = await handlers.checkin(uploadRequest({ eventType }), config);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.eventType, eventType); assert.equal(result.longitude, -74); assert.ok(result.receivedAt.endsWith('Z'));
    assert.equal(result.CameraSerialNumber, undefined); assert.equal(result.DateTimeOriginal, undefined);
  }
});
test('bad metadata, unsupported images and unexpected form fields fail', async () => {
  const handlers = createHandlers();
  assert.equal((await handlers.checkin(uploadRequest({ capture: { ...metadata(), latitude: 91 } }), config)).status, 422);
  assert.equal((await handlers.checkin(uploadRequest({ mime: 'image/png' }), config)).status, 415);
  assert.equal((await handlers.checkin(uploadRequest({ eventType: 'other' }), config)).status, 400);
  assert.equal((await handlers.checkin(uploadRequest({ extra: form => form.append('photo', new File([jpeg], 'extra.jpg')) }), config)).status, 400);
  assert.equal((await handlers.checkin(uploadRequest({ extra: form => form.append('recipient', 'arbitrary') }), config)).status, 400);
  assert.equal((await handlers.checkin(uploadRequest({ extra: form => form.delete('metadata') }), config)).status, 400);
  assert.equal((await handlers.checkin(uploadRequest({ extra: form => form.set('metadata', '{') }), config)).status, 422);
  assert.equal((await handlers.checkin(uploadRequest({ extra: form => form.append('metadata', '{}') }), config)).status, 400);
});
test('oversized photos and declared bodies fail without running parser', async () => {
  const handlers = createHandlers({ photoValidator: async () => assert.fail('parser should not run') });
  assert.equal((await handlers.checkin(uploadRequest({ bytes: Buffer.alloc(20 * 1024 * 1024 + 1) }), config)).status, 413);
  assert.equal((await handlers.checkin(uploadRequest({ headers: { 'Content-Length': String(22 * 1024 * 1024) } }), config)).status, 413);
});
test('upload rate limiting is per session', async () => {
  const handlers = createHandlers({ photoValidator: async () => {} });
  const session = createSession(config);
  for (let i = 0; i < 10; i++) assert.equal((await handlers.checkin(uploadRequest({ session }), config)).status, 200);
  assert.equal((await handlers.checkin(uploadRequest({ session }), config)).status, 429);
  assert.equal((await handlers.checkin(uploadRequest(), config)).status, 200);
});
test('concurrent processing is bounded and capacity is released on completion', async () => {
  const releases = [];
  const handlers = createHandlers({ photoValidator: () => new Promise(resolve => releases.push(() => resolve())) });
  const first = handlers.checkin(uploadRequest(), config);
  const second = handlers.checkin(uploadRequest(), config);
  // Let both requests finish parsing their multipart bodies.
  while (releases.length < 2) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await handlers.checkin(uploadRequest(), config)).status, 503);
  releases.forEach(release => release());
  assert.equal((await first).status, 200); assert.equal((await second).status, 200);
});
