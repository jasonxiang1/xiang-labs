import { createHash } from 'node:crypto';
import { createSession, getConfig } from '../src/lib/security.mjs';

export const token = 'test-only-token-with-at-least-thirty-two-bytes';
export const config = getConfig({
  NODE_ENV: 'test', CHECKIN_ORIGIN: 'http://localhost:4321',
  CHECKIN_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
  CHECKIN_SESSION_SECRET: 'test-only-signing-secret-with-at-least-thirty-two-bytes',
});
export const jpeg = await (await import('node:fs/promises')).readFile(new URL('fixtures/no-metadata.jpg', import.meta.url));
export const metadata = (now = Date.now()) => ({
  capturedAt: new Date(now).toISOString(), latitude: 40.7, longitude: -74,
  accuracyMeters: 1500, locationTimestamp: new Date(now).toISOString(),
});
export function loginRequest(value = token, headers = {}) {
  return new Request(`${config.origin}/api/login`, {
    method: 'POST', headers: { Origin: config.origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ token: value }),
  });
}
export function uploadRequest({ bytes = jpeg, mime = 'image/jpeg', eventType = 'check_in', session = createSession(config), capture = metadata(), extra, headers = {} } = {}) {
  const body = new FormData();
  body.append('eventType', eventType);
  body.append('metadata', JSON.stringify(capture));
  body.append('photo', new File([bytes], 'photo', { type: mime }));
  extra?.(body);
  return new Request(`${config.origin}/api/checkin`, {
    method: 'POST', headers: { Origin: config.origin, Cookie: `checkin_session=${session}`, ...headers }, body,
  });
}
