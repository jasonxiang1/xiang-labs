// Real HTTP checks against the built adapter with isolated, temporary credentials.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startBuiltServer } from './server.mjs';
import { metadata } from './helpers.mjs';

const { origin, token, close } = await startBuiltServer();
try {
  const loginPage = await fetch(origin);
  assert.equal(loginPage.headers.get('cache-control'), 'no-store');
  assert.match(await loginPage.text(), /Your access token/);
  const headers = { Origin: origin, 'Content-Type': 'application/json' };
  const wrong = await fetch(`${origin}/api/login`, { method: 'POST', headers, body: JSON.stringify({ token: 'wrong' }) });
  assert.equal(wrong.status, 401);
  const loggedIn = await fetch(`${origin}/api/login`, { method: 'POST', headers, body: JSON.stringify({ token }) });
  assert.equal(loggedIn.status, 200);
  const cookie = loggedIn.headers.get('set-cookie').split(';')[0];
  assert.match(await (await fetch(origin, { headers: { Cookie: cookie } })).text(), /Capture this moment/);

  async function upload(name, mime, eventType = 'check_in', requestHeaders = {}) {
    const body = new FormData();
    body.append('eventType', eventType);
    body.append('metadata', JSON.stringify(metadata()));
    body.append('photo', new File([await readFile(new URL(`fixtures/${name}`, import.meta.url))], name, { type: mime }));
    return fetch(`${origin}/api/checkin`, { method: 'POST', headers: { Origin: origin, Cookie: cookie, ...requestHeaders }, body });
  }
  for (const [name, mime, eventType] of [['no-metadata.jpg', 'image/jpeg', 'check_in'], ['no-metadata.jpg', 'image/jpeg', 'check_out']]) {
    const response = await upload(name, mime, eventType);
    assert.equal(response.status, 200, `Built server validates ${name}`);
    const data = await response.json();
    assert.equal(data.eventType, eventType);
    assert.ok(data.capturedAt.endsWith('Z'));
    assert.equal(data.latitude, 40.7);
    assert.equal(data.accuracyMeters, 1500);
  }
  const rejected = await upload('no-metadata.jpg', 'image/jpeg', 'check_in', { Origin: 'https://other.example' });
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, 'ORIGIN_REJECTED');
  assert.equal((await upload('no-metadata.jpg', 'image/jpeg', 'check_in', { Cookie: '' })).status, 401);
  assert.equal((await upload('no-metadata.jpg', 'image/heic')).status, 415);
  // Stream a body with no Content-Length through the adapter's 21 MiB cap.
  async function* oversized() { for (let i = 0; i < 22; i++) yield Buffer.alloc(1024 * 1024); }
  const tooLarge = await fetch(`${origin}/api/checkin`, {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'multipart/form-data; boundary=test' },
    body: oversized(), duplex: 'half',
  });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).error.code, 'UPLOAD_TOO_LARGE');
  const logout = await fetch(`${origin}/api/logout`, { method: 'POST', headers: { Origin: origin, Cookie: cookie } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  console.log('Built-server checks passed: login, cookies, captured JPEG without EXIF, live location, origin/auth rejection, streamed upload cap and logout.');
} finally {
  await close();
}
