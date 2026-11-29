import { spawn } from 'node:child_process';
import { HttpError } from './security.mjs';

export const PHOTO_BYTES = 20 * 1024 * 1024;
export const REQUEST_BYTES = 21 * 1024 * 1024;

export function identifyPhoto(bytes, mime = '') {
  let format;
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) format = 'jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const size = bytes.readUInt32BE(0);
    if (size >= 16 && size <= bytes.length && size <= 4096 && size % 4 === 0) {
      const brands = [bytes.toString('ascii', 8, 12)];
      for (let i = 16; i < size; i += 4) brands.push(bytes.toString('ascii', i, i + 4));
      if (brands.some(brand => ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) &&
          !brands.some(brand => ['avif', 'avis'].includes(brand))) format = 'heif';
    }
  }
  const allowed = format === 'jpeg' ? ['image/jpeg'] : ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'];
  if (!format || (mime && mime !== 'application/octet-stream' && !allowed.includes(mime.toLowerCase()))) {
    throw new HttpError(415, 'UNSUPPORTED_IMAGE', 'Choose an original JPEG or HEIC/HEIF photo.');
  }
  return format;
}

export function extractMetadata(bytes, executable = 'exiftool', { timeoutMs = 10000, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(executable, [
      '-j', '-n', '-DateTimeOriginal', '-CreateDate', '-OffsetTimeOriginal', '-OffsetTimeDigitized',
      '-GPSLatitude', '-GPSLatitudeRef', '-GPSLongitude', '-GPSLongitudeRef', '-FileType', '-MIMEType', '-Error', '-',
    ], { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    const chunks = [];
    let size = 0;
    let failure;
    const timer = setTimeout(() => {
      failure = new HttpError(503, 'PARSER_TIMEOUT', 'Photo processing timed out. Try another original photo.');
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', data => {
      size += data.length;
      if (size > 32 * 1024) {
        failure = new HttpError(422, 'INVALID_METADATA', 'The photo metadata could not be read.');
        child.kill('SIGKILL');
      } else chunks.push(data);
    });
    // Drain stderr without retaining or logging possibly sensitive diagnostics.
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      reject(new HttpError(503, 'PARSER_UNAVAILABLE', 'Photo processing is unavailable. Please try again later.'));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (code !== 0 || !Array.isArray(result) || result.length !== 1 || result[0].Error) throw new Error();
        resolve(result[0]);
      } catch {
        reject(new HttpError(422, 'INVALID_METADATA', 'The photo metadata could not be read. Choose an original photo.'));
      }
    });
    child.stdin.end(bytes);
  });
}

function captureTime(value, offset) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction, embeddedOffset] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > days[m - 1] ||
      Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  if (offset !== undefined && offset !== null && typeof offset !== 'string') return null;
  if (embeddedOffset && offset && embeddedOffset !== offset && !(embeddedOffset === 'Z' && offset === '+00:00')) return null;
  let zone = embeddedOffset || offset || null;
  if (zone && zone !== 'Z') {
    if (!/^[+-]\d{2}:\d{2}$/.test(zone)) return null;
    const [hours, minutes] = zone.slice(1).split(':').map(Number);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;
  }
  if (zone === 'Z') zone = '+00:00';
  return {
    captureTime: `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction ? `.${fraction}` : ''}${zone || ''}`,
    timezoneOffset: zone,
  };
}

function coordinate(value, ref, positive, negative, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > max ||
      ![positive, negative].includes(ref) || (value < 0 && ref === positive)) return null;
  const result = Math.abs(value) * (ref === negative ? -1 : 1);
  return Object.is(result, -0) ? 0 : result;
}

export function validateMetadata(tags, format) {
  if ((format === 'jpeg' && tags.FileType !== 'JPEG') ||
      (format === 'heif' && !['HEIC', 'HEIF', 'HIF'].includes(tags.FileType))) {
    throw new HttpError(415, 'UNSUPPORTED_IMAGE', 'Choose an original JPEG or HEIC/HEIF photo.');
  }
  const captured = captureTime(tags.DateTimeOriginal, tags.OffsetTimeOriginal) ||
    captureTime(tags.CreateDate, tags.OffsetTimeDigitized);
  if (!captured) {
    throw new HttpError(422, 'CAPTURE_DATE_REQUIRED', 'A valid capture date was not found. Take a new photo with the native Camera app and upload the original.');
  }
  const latitude = coordinate(tags.GPSLatitude, tags.GPSLatitudeRef, 'N', 'S', 90);
  const longitude = coordinate(tags.GPSLongitude, tags.GPSLongitudeRef, 'E', 'W', 180);
  if (latitude === null || longitude === null) {
    throw new HttpError(422, 'GPS_REQUIRED', 'Valid location metadata was not found. Enable location tagging, take a new photo with the native Camera app, and upload the original without editing or screenshotting it.');
  }
  return { ...captured, latitude, longitude };
}
