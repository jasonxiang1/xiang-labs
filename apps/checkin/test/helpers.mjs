import { createHash } from 'node:crypto';
import { createSession, getConfig } from '../src/lib/security.mjs';

export const token = 'test-only-token-with-at-least-thirty-two-bytes';
export const config = getConfig({
  NODE_ENV: 'test', CHECKIN_ORIGIN: 'http://localhost:4321',
  CHECKIN_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
  CHECKIN_SESSION_SECRET: 'test-only-signing-secret-with-at-least-thirty-two-bytes',
  EXIFTOOL_PATH: process.env.EXIFTOOL_PATH || 'exiftool',
});
export const tags = {
  FileType: 'JPEG', DateTimeOriginal: '2026:11:29 14:25:30', OffsetTimeOriginal: '-05:00',
  GPSLatitude: 40.7, GPSLatitudeRef: 'N', GPSLongitude: 74, GPSLongitudeRef: 'W',
};
export const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);
export function heif() {
  const buffer = Buffer.alloc(24);
  buffer.writeUInt32BE(24, 0);
  buffer.write('ftypheic', 4, 'ascii');
  buffer.write('mif1heic', 16, 'ascii');
  return buffer;
}
export function loginRequest(value = token, headers = {}) {
  return new Request(`${config.origin}/api/login`, {
    method: 'POST', headers: { Origin: config.origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ token: value }),
  });
}
export function uploadRequest({ bytes = jpeg, mime = 'image/jpeg', eventType = 'check_in', session = createSession(config), extra, headers = {} } = {}) {
  const body = new FormData();
  body.append('eventType', eventType);
  body.append('photo', new File([bytes], 'photo', { type: mime }));
  extra?.(body);
  return new Request(`${config.origin}/api/checkin`, {
    method: 'POST', headers: { Origin: config.origin, Cookie: `checkin_session=${session}`, ...headers }, body,
  });
}
