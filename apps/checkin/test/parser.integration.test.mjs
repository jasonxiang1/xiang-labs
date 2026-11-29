import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { extractMetadata, identifyPhoto, validateMetadata } from '../src/lib/metadata.mjs';
import { createHandlers } from '../src/lib/handlers.mjs';
import { config, uploadRequest } from './helpers.mjs';

const executable = process.env.EXIFTOOL_PATH || 'exiftool';
const available = spawnSync(executable, ['-ver'], { stdio: 'ignore' }).status === 0;
const fixture = name => readFile(new URL(`fixtures/${name}`, import.meta.url));

for (const [name, mime] of [['valid.jpg', 'image/jpeg'], ['valid.heic', 'image/heic']]) {
  test(`real ExifTool reads ${name}, including signed GPS and capture offset`, { skip: !available && 'Install ExifTool or set EXIFTOOL_PATH to run parser integration tests.' }, async () => {
    const bytes = await fixture(name);
    const metadata = await extractMetadata(bytes, executable);
    const result = validateMetadata(metadata, identifyPhoto(bytes, mime));
    assert.deepEqual(result, { captureTime: '2024-02-29T12:34:56+05:30', timezoneOffset: '+05:30', latitude: -12.5, longitude: -45.25 });
    assert.equal(metadata.GPSHPositioningError, undefined);
    const response = await createHandlers().checkin(uploadRequest({ bytes, mime }), { ...config, exiftool: executable });
    assert.equal(response.status, 200);
  });
}
test('real ExifTool rejects metadata-free and malformed images through the endpoint', { skip: !available }, async () => {
  const handlers = createHandlers();
  const response = await handlers.checkin(uploadRequest({ bytes: await fixture('no-metadata.jpg') }), { ...config, exiftool: executable });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error.code, 'CAPTURE_DATE_REQUIRED');
  const missingGPS = await handlers.checkin(uploadRequest({ bytes: await fixture('date-only.jpg') }), { ...config, exiftool: executable });
  assert.equal(missingGPS.status, 422);
  assert.equal((await missingGPS.json()).error.code, 'GPS_REQUIRED');
  const malformed = await handlers.checkin(uploadRequest({ bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]) }), { ...config, exiftool: executable });
  assert.equal(malformed.status, 422);
});
