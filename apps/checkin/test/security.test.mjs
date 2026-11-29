import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  COOKIE, SESSION_SECONDS, RateLimiter, clientIP, createSession, getConfig, readBody,
  readSession, requireOrigin, sessionCookie, validToken,
} from '../src/lib/security.mjs';
import { config, token } from './helpers.mjs';

const requestWithSession = value => new Request(config.origin, { headers: { Cookie: `${COOKIE}=${value}` } });
test('token digest comparison accepts the token, not its digest', () => {
  assert.equal(validToken(token, config), true);
  for (const candidate of ['', 'wrong', config.tokenHash, null, 'a'.repeat(257)]) assert.equal(validToken(candidate, config), false);
});
test('session validates, expires, and rejects tampering and future issuance', () => {
  const now = 1800000000000;
  const session = createSession(config, now);
  assert.ok(readSession(requestWithSession(session), config, now));
  assert.equal(readSession(requestWithSession(session), config, now + SESSION_SECONDS * 1000), null);
  assert.equal(readSession(requestWithSession(`${session}x`), config, now), null);
  assert.equal(readSession(requestWithSession(session), config, now - 1000), null);
  assert.equal(readSession(requestWithSession('bad.json.signature'), config, now), null);
});
test('token and signing-secret rotation invalidate sessions', () => {
  const request = requestWithSession(createSession(config));
  assert.equal(readSession(request, { ...config, tokenHash: createHash('sha256').update('new-token').digest('hex') }), null);
  assert.equal(readSession(request, { ...config, secret: 'changed-secret' }), null);
});
test('session cookie has required flags and logout expires it', () => {
  const cookie = sessionCookie('session', { ...config, secure: true });
  for (const flag of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/', `Max-Age=${SESSION_SECONDS}`]) assert.ok(cookie.includes(flag));
  assert.ok(!cookie.includes('Domain='));
  assert.match(sessionCookie('', config, true), /Max-Age=0/);
});
test('configuration fails closed on missing secrets or insecure production origin', () => {
  assert.throws(() => getConfig({}), { status: 503 });
  assert.throws(() => getConfig({ NODE_ENV: 'production', CHECKIN_ORIGIN: config.origin }), { status: 503 });
  const env = { CHECKIN_TOKEN_SHA256: config.tokenHash, CHECKIN_SESSION_SECRET: config.secret };
  assert.equal(getConfig(env).origin, 'https://checkin.jasonxiang.com');
  for (const origin of ['https://example.com/path', 'https://user:pass@example.com', 'ftp://example.com', 'http://example.com']) {
    assert.throws(() => getConfig({ ...env, CHECKIN_ORIGIN: origin }), { status: 503 });
  }
});
test('same-origin checks reject missing, cross-origin, and cross-site requests', () => {
  assert.doesNotThrow(() => requireOrigin(new Request(config.origin, { headers: { Origin: config.origin } }), config));
  for (const headers of [{}, { Origin: 'https://other.example' }, { Origin: config.origin, 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.throws(() => requireOrigin(new Request(config.origin, { headers }), config), { status: 403 });
  }
});
test('forwarded IPs are ignored except through explicitly trusted proxy chain', () => {
  const req = new Request(config.origin, { headers: { 'X-Forwarded-For': '192.0.2.1, 192.0.2.2' } });
  assert.equal(clientIP(req, '127.0.0.1', config), '127.0.0.1');
  assert.equal(clientIP(req, '127.0.0.1', { ...config, trustedProxies: ['127.0.0.1'] }), '192.0.2.2');
  assert.equal(clientIP(req, '127.0.0.1', { ...config, trustedProxies: ['127.0.0.1', '192.0.2.2'] }), '192.0.2.1');
});
test('rate limiter expires windows and bounds state without evicting live keys', () => {
  const limiter = new RateLimiter(2);
  limiter.take('a', 1, 100, 0);
  assert.throws(() => limiter.take('a', 1, 100, 1), { status: 429 });
  limiter.take('b', 1, 100, 1);
  assert.throws(() => limiter.take('c', 1, 100, 2), { status: 429 });
  limiter.take('c', 1, 100, 101);
  assert.ok(limiter.entries.size <= 2);
});
test('body limit is enforced against declared and streamed sizes', async () => {
  await assert.rejects(readBody(new Request(config.origin, { method: 'POST', body: 'x', headers: { 'Content-Length': '100' } }), 10), { status: 413 });
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(6)); controller.enqueue(new Uint8Array(6)); controller.close(); } });
  await assert.rejects(readBody(new Request(config.origin, { method: 'POST', body: stream, duplex: 'half' }), 10), { status: 413 });
  assert.equal((await readBody(new Request(config.origin, { method: 'POST', body: 'hello' }), 10)).toString(), 'hello');
  const adapterLimited = new ReadableStream({ start(controller) {
    controller.error(new Error('Body size limit exceeded: received more than 10 bytes'));
  } });
  await assert.rejects(readBody(new Request(config.origin, { method: 'POST', body: adapterLimited, duplex: 'half' }), 10), { status: 413 });
});
