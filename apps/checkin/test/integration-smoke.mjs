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
  const personResponse = await fetch(`${server.origin}/api/owner/people`, {
    method: 'POST', headers: { Origin: server.origin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Casey Integration' }),
  });
  assert.equal(personResponse.status, 201);
  const { person } = await personResponse.json();
  const issued = await fetch(`${server.origin}/api/owner/people/${person.person_id}/token`, { method: 'POST', headers: { Origin: server.origin, Cookie: cookie } });
  assert.equal(issued.status, 201);
  const memberToken = (await issued.json()).token;
  const memberLogin = await fetch(`${server.origin}/api/login`, { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: memberToken }) });
  const memberCookie = memberLogin.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${server.origin}/api/owner/people`, { headers: { Cookie: memberCookie } })).status, 403);
  const memberBody = new FormData();
  memberBody.append('eventType', 'check_out'); memberBody.append('metadata', JSON.stringify(metadata()));
  memberBody.append('photo', new File([jpeg], 'capture.jpg', { type: 'image/jpeg' }));
  const memberId = randomUUID();
  const memberSubmission = await fetch(`${server.origin}/api/checkin`, { method: 'POST', headers: { Origin: server.origin, Cookie: memberCookie, 'Idempotency-Key': memberId }, body: memberBody });
  assert.equal(memberSubmission.status, 200);
  for (let i = 0; i < 50; i++) {
    const memberStatus = await (await fetch(`${server.origin}/api/checkin/events/${memberId}`, { headers: { Cookie: memberCookie } })).json();
    if (memberStatus.deliveryStatus === 'accepted') break;
    await delay(100);
  }
  assert.equal(requests.length, 3);
  const memberEvent = JSON.parse(JSON.parse(requests[2].body).message.split('EVENT_JSON:\n')[1]);
  assert.equal(memberEvent.personId, person.person_id); assert.equal(memberEvent.personName, 'Casey Integration');
  assert.equal(memberEvent.schemaVersion, 1); assert.equal(memberEvent.eventType, 'check_out');
  console.log('Integration smoke passed: owner/member website events → persistent queue → real worker → local fake hook, retry and idempotent replay. No real notifications sent.');
} finally {
  await server?.close();
  await new Promise(resolve => hook.close(resolve));
}
