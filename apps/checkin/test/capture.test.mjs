import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { validateCapture, validatePhoto } from '../src/lib/capture.mjs';
import { jpeg, metadata } from './helpers.mjs';

test('a JPEG without EXIF is accepted; invalid and truncated photos are rejected', async () => {
  await validatePhoto(jpeg, 'image/jpeg');
  await assert.rejects(validatePhoto(jpeg, 'image/heic'), { status: 415 });
  await assert.rejects(validatePhoto(Buffer.from('not a photo'), 'image/jpeg'), { status: 415 });
  await assert.rejects(validatePhoto(jpeg.subarray(0, 100), 'image/jpeg'), { status: 422 });
  const oversized = await sharp({ create: { width: 5000, height: 4000, channels: 3, background: '#000000' } }).jpeg().toBuffer();
  await assert.rejects(validatePhoto(oversized, 'image/jpeg'), { status: 422 });
});

test('low accuracy and zero coordinates are valid; values must be finite and in range', () => {
  const value = metadata();
  assert.equal(validateCapture(value).accuracyMeters, 1500);
  assert.equal(validateCapture({ ...value, latitude: 0, longitude: 0 }).latitude, 0);
  for (const patch of [{ latitude: 91 }, { longitude: -181 }, { latitude: '40' }, { accuracyMeters: 0 }, { accuracyMeters: -1 }, { accuracyMeters: NaN }, { longitude: Infinity }]) {
    assert.throws(() => validateCapture({ ...value, ...patch }), { code: 'INVALID_LOCATION' });
  }
  for (const value of [null, [], {}, { ...metadata(), extra: 'untrusted' }]) assert.throws(() => validateCapture(value), { code: 'INVALID_CAPTURE' });
});

test('capture/location timestamp freshness, clock tolerance and calendar validity are checked', () => {
  const now = Date.now(), value = metadata(now);
  assert.deepEqual(validateCapture(value, now), value);
  assert.doesNotThrow(() => validateCapture(metadata(now - 120000), now));
  assert.doesNotThrow(() => validateCapture(metadata(now + 60000), now));
  for (const stale of [metadata(now - 120001), metadata(now + 60001), { ...value, locationTimestamp: new Date(now - 30001).toISOString() }]) {
    assert.throws(() => validateCapture(stale, now), { code: 'STALE_CAPTURE' });
  }
  for (const invalid of ['2025-02-29T12:00:00.000Z', 'invalid', '2026-01-01T00:00:00', 0]) {
    assert.throws(() => validateCapture({ ...value, capturedAt: invalid }, now), { code: 'INVALID_CAPTURE_TIME' });
  }
});
