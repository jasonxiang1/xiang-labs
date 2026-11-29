// Exercise the actual built adapter, cookies, multipart parsing and ExifTool over HTTP.
// All credentials are random, temporary and never printed.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const probe = createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = `http://localhost:${port}`;
const token = randomBytes(32).toString('hex');
const child = spawn(process.execPath, ['dist/server/entry.mjs'], {
  cwd: new URL('../', import.meta.url),
  env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'development',
    ASTRO_NODE_LOGGING: 'disabled', CHECKIN_ORIGIN: origin,
    CHECKIN_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
    CHECKIN_SESSION_SECRET: randomBytes(32).toString('hex'),
  },
  // Never print server output: failure diagnostics could contain request details.
  stdio: 'ignore',
});
const exited = once(child, 'exit');
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(origin)).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await delay(50);
  }
  assert.ok(ready, 'Built server must start and serve the login page.');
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
    body.append('photo', new File([await readFile(new URL(`fixtures/${name}`, import.meta.url))], name, { type: mime }));
    return fetch(`${origin}/api/checkin`, { method: 'POST', headers: { Origin: origin, Cookie: cookie, ...requestHeaders }, body });
  }
  for (const [name, mime, eventType] of [['valid.jpg', 'image/jpeg', 'check_in'], ['valid.heic', 'image/heic', 'check_out']]) {
    const response = await upload(name, mime, eventType);
    assert.equal(response.status, 200, `Built server validates ${name}`);
    const data = await response.json();
    assert.equal(data.eventType, eventType);
    assert.equal(data.captureTime, '2024-02-29T12:34:56+05:30');
    assert.equal(data.latitude, -12.5);
  }
  const missing = await upload('date-only.jpg', 'image/jpeg');
  assert.equal(missing.status, 422);
  assert.equal((await missing.json()).error.code, 'GPS_REQUIRED');
  const rejected = await upload('valid.jpg', 'image/jpeg', 'check_in', { Origin: 'https://other.example' });
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, 'ORIGIN_REJECTED');
  assert.equal((await upload('valid.jpg', 'image/jpeg', 'check_in', { Cookie: '' })).status, 401);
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
  console.log('Built-server smoke checks passed: login, cookie access, JPEG/HEIC validation, missing GPS, origin/auth rejection, streamed upload cap and logout.');
} finally {
  child.kill('SIGTERM');
  await exited;
}
