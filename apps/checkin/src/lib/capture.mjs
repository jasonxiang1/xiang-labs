import sharp from 'sharp';
import { HttpError } from './security.mjs';

export const PHOTO_BYTES = 20 * 1024 * 1024;
export const REQUEST_BYTES = 21 * 1024 * 1024;
export const MAX_PIXELS = 16 * 1024 * 1024;

export async function validatePhoto(bytes, mime) {
  if (mime !== 'image/jpeg' || bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) {
    throw new HttpError(415, 'UNSUPPORTED_IMAGE', 'Capture a new photo using the camera on this page.');
  }
  try {
    const image = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'warning', sequentialRead: true });
    const info = await image.metadata();
    if (info.format !== 'jpeg' || !info.width || !info.height) throw new Error();
    await image.raw().toBuffer();
  } catch {
    throw new HttpError(422, 'INVALID_PHOTO', 'The captured photo could not be read. Please take another photo.');
  }
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function validateCapture(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).length !== 5 || !['capturedAt', 'latitude', 'longitude', 'accuracyMeters', 'locationTimestamp'].every(key => Object.hasOwn(input, key))) {
    throw new HttpError(422, 'INVALID_CAPTURE', 'Photo time and current location are required.');
  }
  const { capturedAt, latitude, longitude, accuracyMeters, locationTimestamp } = input;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      typeof accuracyMeters !== 'number' || !Number.isFinite(accuracyMeters) || accuracyMeters <= 0) {
    throw new HttpError(422, 'INVALID_LOCATION', 'A valid current location is required. Please retry location.');
  }
  const captured = timestamp(capturedAt), located = timestamp(locationTimestamp);
  if (!Number.isFinite(captured) || !Number.isFinite(located)) {
    throw new HttpError(422, 'INVALID_CAPTURE_TIME', 'The photo or location time is invalid. Check your device clock and retry.');
  }
  if (Math.abs(captured - located) > 30000 || [captured, located].some(time => now - time > 120000 || time - now > 60000)) {
    throw new HttpError(422, 'STALE_CAPTURE', 'The photo or location is too old. Check your device clock and take a new photo.');
  }
  return { capturedAt, latitude, longitude, accuracyMeters, locationTimestamp };
}
