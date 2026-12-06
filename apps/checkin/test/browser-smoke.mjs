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
  async function pageFor(options = {}, loginCookie = cookie) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.addCookies([{ name: 'checkin_session', value: loginCookie.slice(loginCookie.indexOf('=') + 1), url: server.origin, httpOnly: true, sameSite: 'Strict' }]);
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

  await check('owner history and named-token lifecycle work on a phone-sized screen', {}, async page => {
    await page.goto(`${server.origin}/owner?eventType=check_out&deliveryStatus=accepted`);
    await page.locator('#history-summary').filter({ hasText: /events|No events/ }).waitFor();
    assert.equal(await page.locator('#history-length').inputValue(), '14');
    assert.equal(await page.locator('#filter-action, #filter-delivery').count(), 0);
    assert.equal(new URL(page.url()).searchParams.has('eventType'), false);
    assert.equal(new URL(page.url()).searchParams.has('deliveryStatus'), false);
    const days = await page.evaluate(() => (Date.parse(document.querySelector('#filter-to').value) - Date.parse(document.querySelector('#filter-from').value)) / 86400000 + 1);
    assert.equal(days, 14);
    await page.locator('#history-length').selectOption('30');
    await page.waitForFunction(() => (Date.parse(document.querySelector('#filter-to').value) - Date.parse(document.querySelector('#filter-from').value)) / 86400000 === 29);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.locator('#people-tab').click();
    assert.equal(await page.locator('#add-member-token').isVisible(), false);
    await page.locator('#token-person-select').selectOption('jason');
    assert.equal(await page.locator('#add-member-token').isVisible(), false);
    assert.equal(await page.locator('#member-token-form input[type=text]').count(), 0);
    await page.locator('#add-person').click();
    await page.locator('#new-person-name').fill('Morgan');
    await page.locator('#create-person button[type=submit]').click();
    const card = page.locator('.person-card').filter({ has: page.getByRole('heading', { name: 'Morgan', exact: true }) });
    await page.locator('#person-dialog').waitFor({ state: 'hidden' });
    await card.waitFor();
    await page.locator('#add-member-token').click();
    await page.locator('#token-dialog').waitFor({ state: 'visible' });
    const memberToken = await page.locator('#issued-token').inputValue();
    assert.match(memberToken, /^[a-f\d]{64}$/);
    const personId = await card.getAttribute('data-person-id');
    assert.equal(await page.locator('#token-person-select').inputValue(), personId);
    await page.locator('#close-token').click();
    assert.equal(await page.locator('#issued-token').inputValue(), '');
    const loginMember = token => fetch(`${server.origin}/api/login`, { method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    const memberLogin = await loginMember(memberToken); assert.equal(memberLogin.status, 200);
    const memberCookie = memberLogin.headers.get('set-cookie').split(';')[0];
    const member = await pageFor({}, memberCookie);
    try {
      await member.page.locator('#logout-button').click();
      await member.page.locator('#login-form').waitFor({ state: 'visible' });
      await member.page.locator('#token').fill(memberToken);
      await member.page.locator('#login-button').click();
      await member.page.locator('#event-actions').waitFor({ state: 'visible' });
      assert.match(await member.page.locator('#signed-in-name').textContent(), /Morgan/);
      assert.equal(await member.page.locator('a[href="/owner"]').count(), 0);
      assert.equal((await member.page.goto(`${server.origin}/owner`)).status(), 403);
      await member.page.goto(server.origin);
      await begin(member.page); await member.page.locator('#snap-button').click();
      await member.page.locator('#result').waitFor({ state: 'visible' });
      const eventId = (await member.page.locator('#result-event').textContent()).replace('Submission: ', '');
      await page.locator('#edit-person-name').click();
      await page.locator('#new-person-name').fill('Morgan Updated');
      await page.locator('#create-person button[type=submit]').click();
      await page.locator('#person-dialog').waitFor({ state: 'hidden' });
      const renamed = page.locator('.person-card').filter({ has: page.getByRole('heading', { name: 'Morgan Updated', exact: true }) });
      await renamed.waitFor();
      await member.page.reload(); assert.match(await member.page.locator('#signed-in-name').textContent(), /Morgan Updated/);
      await begin(member.page, 'check_out'); await member.page.locator('#snap-button').click();
      await member.page.locator('#result').waitFor({ state: 'visible' });
      await page.locator('#attendance-tab').click();
      await page.locator('#filter-person').selectOption(personId); await page.locator('#history-filters button').click();
      await page.waitForFunction(() => document.querySelector('#history-summary').textContent.startsWith('2 events'));
      assert.equal(await page.locator('.event-card').count(), 2);
      assert.match(await page.locator('#attendance-events').textContent(), /Morgan · Check in/);
      assert.match(await page.locator('#attendance-events').textContent(), /Morgan Updated · Check out/);
      assert.equal(await page.locator('.event-card a[href^="https://www.google.com/maps"]').count(), 2);
      if (process.env.CHECKIN_SCREENSHOTS) await page.screenshot({ path: join(process.env.CHECKIN_SCREENSHOTS, 'owner-attendance.png'), fullPage: true });
      await page.locator('#people-tab').click();
      page.once('dialog', dialog => dialog.accept());
      await page.locator('#add-member-token').click();
      await page.locator('#token-dialog').waitFor({ state: 'visible' });
      const replacement = await page.locator('#issued-token').inputValue();
      assert.notEqual(replacement, memberToken);
      await page.locator('#close-token').click();
      assert.equal((await loginMember(memberToken)).status, 401);
      assert.equal((await fetch(`${server.origin}/api/checkin/events/${eventId}`, { headers: { Cookie: memberCookie } })).status, 401);
      assert.equal((await loginMember(replacement)).status, 200);
      page.once('dialog', dialog => dialog.accept());
      await page.locator('#revoke-member-token').click();
      await renamed.getByText('Member · revoked', { exact: true }).waitFor();
      assert.equal((await loginMember(replacement)).status, 401);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (process.env.CHECKIN_SCREENSHOTS) await page.screenshot({ path: join(process.env.CHECKIN_SCREENSHOTS, 'owner-people.png'), fullPage: true });
    } finally { await member.close(); }
  });
  console.log(`${checks} browser checks passed. Camera and location were mocked; physical phone checks remain manual.`);
} finally {
  await browser?.close();
  await server.close();
}
