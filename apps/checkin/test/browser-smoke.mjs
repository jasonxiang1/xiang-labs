import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startBuiltServer } from './server.mjs';

const server = await startBuiltServer();
let browser;
let checks = 0;
try {
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || (process.platform === 'darwin' ? 'chrome' : undefined), headless: !process.env.HEADED });
  const login = await fetch(`${server.origin}/api/login`, { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: server.token }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function pageFor(options = {}) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.addCookies([{ name: 'checkin_session', value: cookie.slice(cookie.indexOf('=') + 1), url: server.origin, httpOnly: true, sameSite: 'Strict' }]);
    await context.addInitScript(options => {
      const state = window.captureTest = { stopped: 0, locationCalls: 0, cameraMode: 'success', locationMode: 'success', ...options };
      const timeout = window.setTimeout.bind(window);
      window.setTimeout = (callback, ms, ...args) => timeout(callback,
        state.fastTimeout && [15000, 30000].includes(ms) ? 30 : ms, ...args);
      function stream() {
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 240;
        const draw = () => { const ctx = canvas.getContext('2d'); ctx.fillStyle = '#a4482d'; ctx.fillRect(0, 0, 320, 240); };
        draw();
        const timer = setInterval(draw, 50);
        const stream = canvas.captureStream(10);
        stream.getTracks().forEach(track => {
          const stop = track.stop.bind(track);
          track.stop = () => { state.stopped++; clearInterval(timer); stop(); };
        });
        return stream;
      }
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async constraints => {
        state.constraints = constraints;
        if (state.cameraMode === 'denied') throw new DOMException('Test denial', 'NotAllowedError');
        if (state.cameraMode === 'missing') throw new DOMException('Test camera absent', 'NotFoundError');
        if (state.cameraMode === 'pending') return new Promise(resolve => state.resolveCamera = () => resolve(stream()));
        return stream();
      } });
      Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
        getCurrentPosition(success, failure, options) {
          state.locationCalls++;
          state.locationOptions = options;
          if (state.locationMode === 'denied') return queueMicrotask(() => failure({ code: 1 }));
          if (state.locationMode === 'timeout') return;
          const value = { coords: { latitude: 40.7, longitude: -74, accuracy: 1500 }, timestamp: Date.now() };
          if (state.locationMode === 'stale') value.timestamp -= 31000;
          if (state.locationMode === 'pending') { state.resolveLocation = () => success(value); return; }
          queueMicrotask(() => success(value));
        },
      } });
      if (state.cameraMode === 'unsupported') Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
      if (state.locationMode === 'unsupported') Object.defineProperty(navigator, 'geolocation', { value: undefined });
      if (state.insecure) Object.defineProperty(window, 'isSecureContext', { value: false });
    }, options);
    const page = await context.newPage();
    page.on('pageerror', error => { throw error; });
    await page.goto(server.origin);
    await page.locator('#event-actions').waitFor({ state: 'visible' });
    return { page, close: () => context.close() };
  }

  async function check(name, options, action) {
    const session = await pageFor(options);
    try { await action(session.page); checks++; console.log(`PASS ${name}`); }
    finally { await session.close(); }
  }
  const begin = async (page, type = 'check_in') => {
    await page.locator(`[data-event="${type}"]`).click();
    await page.waitForFunction(() => !document.querySelector('#snap-button').disabled);
  };
  const expectText = (page, text) => page.waitForFunction(text => document.querySelector('#status-text').textContent.includes(text), text);

  for (const eventType of ['check_in', 'check_out']) await check(`automatic ${eventType} with camera and low-accuracy live location`, {}, async page => {
    await begin(page, eventType);
    const constraints = await page.evaluate(() => window.captureTest.constraints);
    assert.equal(constraints.audio, false);
    assert.equal(constraints.video.facingMode.ideal, 'environment');
    if (process.env.CHECKIN_SCREENSHOTS && eventType === 'check_in') {
      await mkdir(process.env.CHECKIN_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.CHECKIN_SCREENSHOTS, 'camera.png'), fullPage: true });
    }
    await page.locator('#snap-button').click();
    await page.locator('#result').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#result-action').textContent(), eventType === 'check_in' ? 'Check in' : 'Check out');
    assert.match(await page.locator('#result-accuracy').textContent(), /1500/);
    assert.ok(await page.evaluate(() => window.captureTest.stopped > 0));
    assert.equal(await page.locator('input[type=file]').count(), 0);
    if (process.env.CHECKIN_SCREENSHOTS && eventType === 'check_in') await page.screenshot({ path: join(process.env.CHECKIN_SCREENSHOTS, 'confirmed.png'), fullPage: true });
  });

  await check('lost response retries the same capture and reload recovers local delivery status', {}, async page => {
    const submissions = [];
    await page.route('**/api/checkin', async route => {
      const request = route.request();
      const upstream = await route.fetch();
      const data = await upstream.json();
      submissions.push({ id: request.headers()['idempotency-key'], receivedAt: data.receivedAt, eventId: data.eventId });
      if (submissions.length === 1) await route.abort('failed');
      else await route.fulfill({ response: upstream });
    });
    await begin(page);
    await page.locator('#snap-button').click();
    await page.locator('#result').waitFor({ state: 'visible' });
    assert.equal(submissions.length, 2);
    assert.deepEqual(submissions[0], submissions[1]);
    assert.match(await page.locator('#result-delivery').textContent(), /not configured/);
    await page.reload();
    await expectText(page, 'Saved on this server');
    assert.equal(await page.locator('#refresh-event').isVisible(), true);
  });

  for (const [mode, text] of [['denied', 'Camera permission is blocked'], ['missing', 'No camera was found'], ['unsupported', 'cannot open the camera']]) {
    await check(`camera ${mode}`, { cameraMode: mode }, async page => {
      await page.locator('[data-event="check_in"]').click();
      await expectText(page, text);
      assert.equal(await page.locator('#result').isVisible(), false);
    });
  }
  await check('insecure connection has actionable recovery', { insecure: true }, async page => {
    await page.locator('[data-event="check_in"]').click();
    await expectText(page, 'need HTTPS');
  });
  await check('missing geolocation support', { locationMode: 'unsupported' }, async page => {
    await page.locator('[data-event="check_in"]').click();
    await expectText(page, 'cannot request location');
  });

  for (const mode of ['denied', 'timeout', 'stale']) await check(`location ${mode} preserves photo for in-page retry`, { locationMode: mode, fastTimeout: true }, async page => {
    await begin(page);
    await page.locator('#snap-button').click();
    await page.locator('#camera').waitFor({ state: 'hidden' });
    await page.locator('#retry-location').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#camera').isVisible(), false);
    await page.evaluate(() => window.captureTest.locationMode = 'success');
    await page.locator('#retry-location').click();
    await page.locator('#result').waitFor({ state: 'visible' });
    assert.ok(await page.evaluate(() => window.captureTest.stopped > 0));
  });

  await check('cancel stops active camera and clears pending photo', {}, async page => {
    await begin(page);
    await page.locator('#cancel-button').click();
    await expectText(page, 'Cancelled');
    assert.ok(await page.evaluate(() => window.captureTest.stopped > 0));
    assert.equal(await page.locator('#camera-panel').isVisible(), false);
  });
  await check('late camera result after cancel is stopped and ignored', { cameraMode: 'pending' }, async page => {
    await page.locator('[data-event="check_in"]').click();
    await page.waitForFunction(() => typeof window.captureTest.resolveCamera === 'function');
    await page.locator('#cancel-button').click();
    await page.evaluate(() => window.captureTest.resolveCamera());
    await page.waitForFunction(() => window.captureTest.stopped > 0);
    assert.equal(await page.locator('#camera-panel').isVisible(), false);
  });
  await check('camera permission timeout handles late stream', { cameraMode: 'pending', fastTimeout: true }, async page => {
    await page.locator('[data-event="check_in"]').click();
    await expectText(page, 'Camera permission is still pending');
    await page.evaluate(() => window.captureTest.resolveCamera());
    await page.waitForFunction(() => window.captureTest.stopped > 0);
  });
  await check('late location after cancellation does not submit', { locationMode: 'pending' }, async page => {
    let submissions = 0;
    page.on('request', request => { if (request.url().endsWith('/api/checkin')) submissions++; });
    await begin(page);
    await page.locator('#snap-button').click();
    await page.locator('#cancel-button').click();
    await page.evaluate(() => window.captureTest.resolveLocation());
    await expectText(page, 'Cancelled');
    assert.equal(submissions, 0);
  });
  await check('page exit stops camera', {}, async page => {
    await begin(page);
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.ok(await page.evaluate(() => window.captureTest.stopped > 0));
  });
  await check('expired authentication clears capture and offers login', {}, async page => {
    await begin(page);
    await page.context().clearCookies();
    await page.locator('#snap-button').click();
    await expectText(page, 'session expired');
    assert.equal(await page.locator('#reload-login').isVisible(), true);
    assert.equal(await page.locator('#camera-panel').isVisible(), false);
  });
  console.log(`${checks} browser checks passed. Camera and location were mocked; physical phone checks remain manual.`);
} finally {
  await browser?.close();
  await server.close();
}
