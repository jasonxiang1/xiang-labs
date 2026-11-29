import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { identifyPhoto, extractMetadata, validateMetadata } from '../src/lib/metadata.mjs';
import { heif, jpeg, tags } from './helpers.mjs';

test('JPEG/HEIC signatures support empty/generic MIME but reject mismatches', () => {
  assert.equal(identifyPhoto(jpeg, 'image/jpeg'), 'jpeg');
  assert.equal(identifyPhoto(heif(), 'image/heic'), 'heif');
  assert.equal(identifyPhoto(heif(), 'application/octet-stream'), 'heif');
  assert.equal(identifyPhoto(jpeg, ''), 'jpeg');
  for (const [bytes, mime] of [[jpeg, 'image/heic'], [heif(), 'image/jpeg'], [Buffer.from('hello'), 'image/jpeg'], [Buffer.alloc(0), '']]) {
    assert.throws(() => identifyPhoto(bytes, mime), { status: 415 });
  }
  const avif = heif(); avif.write('avif', 8);
  assert.throws(() => identifyPhoto(avif, 'image/heif'), { status: 415 });
});
test('valid metadata produces signed coordinates and ISO capture time without requiring accuracy', () => {
  assert.deepEqual(validateMetadata(tags, 'jpeg'), {
    captureTime: '2026-11-29T14:25:30-05:00', timezoneOffset: '-05:00', latitude: 40.7, longitude: -74,
  });
  assert.equal(validateMetadata({ ...tags, FileType: 'HEIC' }, 'heif').longitude, -74);
});
test('timezone absence stays explicit; CreateDate fallback and fractions are supported', () => {
  assert.equal(validateMetadata({ ...tags, OffsetTimeOriginal: undefined }, 'jpeg').timezoneOffset, null);
  assert.equal(validateMetadata({ ...tags, DateTimeOriginal: undefined, CreateDate: '2024:02:29 00:00:00.123', OffsetTimeDigitized: '+05:30' }, 'jpeg').captureTime, '2024-02-29T00:00:00.123+05:30');
  assert.equal(validateMetadata({ ...tags, DateTimeOriginal: '2024-02-29T00:00:00Z', OffsetTimeOriginal: undefined }, 'jpeg').timezoneOffset, '+00:00');
});
test('invalid calendar values and offsets fail closed', () => {
  for (const date of [undefined, '', '0000:01:01 00:00:00', '2025:02:29 00:00:00', '2026:11:31 00:00:00', '2026:00:01 00:00:00', '2026:01:01 24:00:00', '2026:01:01 00:60:00', '2026:01:01 00:00:60']) {
    assert.throws(() => validateMetadata({ ...tags, DateTimeOriginal: date }, 'jpeg'), { status: 422, code: 'CAPTURE_DATE_REQUIRED' });
  }
  for (const offset of ['+14:01', '+15:00', '+01:60', 'UTC', 0]) {
    assert.throws(() => validateMetadata({ ...tags, OffsetTimeOriginal: offset }, 'jpeg'), { status: 422 });
  }
});
test('missing/malformed GPS fails; zero and coordinate bounds are valid', () => {
  for (const patch of [{ GPSLatitude: undefined }, { GPSLongitude: undefined }, { GPSLatitude: NaN }, { GPSLongitude: Infinity }, { GPSLatitude: 91 }, { GPSLongitude: 181 }, { GPSLatitude: '40.7' }, { GPSLatitudeRef: undefined }, { GPSLatitudeRef: 'west' }, { GPSLatitude: -40, GPSLatitudeRef: 'N' }]) {
    assert.throws(() => validateMetadata({ ...tags, ...patch }, 'jpeg'), { status: 422, code: 'GPS_REQUIRED' });
  }
  assert.equal(validateMetadata({ ...tags, GPSLatitude: 0, GPSLongitude: 0 }, 'jpeg').longitude, 0);
  assert.equal(validateMetadata({ ...tags, GPSLatitude: 90, GPSLongitude: 180 }, 'jpeg').latitude, 90);
  assert.equal(validateMetadata({ ...tags, GPSLatitude: 40, GPSLatitudeRef: 'S' }, 'jpeg').latitude, -40);
});
test('parser-detected format must match the signature', () => {
  assert.throws(() => validateMetadata({ ...tags, FileType: 'PNG' }, 'jpeg'), { status: 415 });
});

function fakeProcess(onEnd = () => {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin.on('finish', () => onEnd(child));
  child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true; };
  return child;
}
test('parser uses stdin and fixed arguments, without shell or raw metadata output', async () => {
  let sent;
  const result = await extractMetadata(jpeg, '/custom/exiftool', { spawnProcess(executable, args, options) {
    assert.equal(executable, '/custom/exiftool'); assert.equal(options.shell, false); assert.equal(args.at(-1), '-');
    const child = fakeProcess(proc => { proc.stdout.write(JSON.stringify([tags])); proc.emit('close', 0); });
    child.stdin.on('data', bytes => sent = bytes);
    return child;
  } });
  assert.deepEqual(sent, jpeg); assert.deepEqual(result, tags);
});
test('parser times out, handles unavailable executable and bounds output', async () => {
  await assert.rejects(extractMetadata(jpeg, 'exiftool', { timeoutMs: 5, spawnProcess: () => fakeProcess() }), { status: 503, code: 'PARSER_TIMEOUT' });
  await assert.rejects(extractMetadata(jpeg, 'exiftool', { spawnProcess() {
    const child = fakeProcess(); queueMicrotask(() => child.emit('error', new Error('private diagnostic'))); return child;
  } }), { status: 503, code: 'PARSER_UNAVAILABLE' });
  await assert.rejects(extractMetadata(jpeg, 'exiftool', { spawnProcess: () => fakeProcess(child => child.stdout.write('x'.repeat(33000))) }), { status: 422 });
});
