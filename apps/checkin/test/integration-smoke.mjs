// Exercises the built website and actual background worker against a local fake OpenClaw.
// Never contacts a real gateway, database, WhatsApp group or external service.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startBuiltServer } from './server.mjs';
import { jpeg, metadata } from './helpers.mjs';

const requests = [];
const hook = createServer(async (request, response) => {
  assert.equal(request.url, '/hooks/agent');
  assert.equal(request.headers.authorization, `Bearer ${'t'.repeat(64)}`);
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  requests.push({ key: request.headers['idempotency-key'], body: Buffer.concat(chunks).toString() });
  if (requests.length === 1) { response.writeHead(503); response.end(); return; }
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ ok: true, runId: randomUUID() }));
});
hook.listen(0, '127.0.0.1'); await once(hook, 'listening');
let server;
try {
  server = await startBuiltServer({
    CHECKIN_OPENCLAW_HOOK_URL: `http://127.0.0.1:${hook.address().port}/hooks/agent`,
    CHECKIN_OPENCLAW_HOOK_TOKEN: 't'.repeat(64),
  });
  const login = await fetch(`${server.origin}/api/login`, { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: server.token }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const id = randomUUID(), capture = metadata();
  const body = new FormData();
  body.append('eventType', 'check_in'); body.append('metadata', JSON.stringify(capture));
  body.append('photo', new File([jpeg], 'capture.jpg', { type: 'image/jpeg' }));
  const send = () => fetch(`${server.origin}/api/checkin`, { method: 'POST', headers: { Origin: server.origin, Cookie: cookie, 'Idempotency-Key': id }, body });
  const submitted = await send(); assert.equal(submitted.status, 200);
  const saved = await submitted.json(); assert.equal(saved.eventId, id); assert.equal(saved.deliveryStatus, 'queued');
  let status;
  for (let i = 0; i < 150; i++) {
    const response = await fetch(`${server.origin}/api/checkin/events/${id}`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200); status = await response.json();
    if (status.deliveryStatus === 'accepted') break;
    await delay(100);
  }
  assert.equal(status.deliveryStatus, 'accepted'); assert.equal(status.whatsappStatus, 'unknown');
  assert.equal(requests.length, 2); assert.deepEqual(requests[0], requests[1]);
  const event = JSON.parse(JSON.parse(requests[1].body).message.split('EVENT_JSON:\n')[1]);
  assert.equal(event.eventId, id); assert.equal(event.personName, 'Jason'); assert.equal(event.latitude, capture.latitude);
  assert.equal(event.photo, undefined);
  const replayed = await (await send()).json(); assert.equal(replayed.receivedAt, saved.receivedAt);
  assert.equal(replayed.deliveryStatus, 'accepted');
  assert.equal((await fetch(`${server.origin}/api/checkin/events/${id}`)).status, 401);
  console.log('Integration smoke passed: website → persistent queue → real worker → local fake hook, retry and idempotent replay. No real notifications sent.');
} finally {
  await server?.close();
  await new Promise(resolve => hook.close(resolve));
}
