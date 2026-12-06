import {
  HttpError, RateLimiter, clientIP, createSession, errorResponse, json, readBody,
  readSession, requireOrigin, sessionCookie, validToken,
} from './security.mjs';
import { PHOTO_BYTES, REQUEST_BYTES, validateCapture, validatePhoto } from './capture.mjs';

export function createHandlers({ limiter = new RateLimiter(), photoValidator = validatePhoto } = {}) {
  let uploadsInProgress = 0;
  async function login(request, address, config) {
    try {
      requireOrigin(request, config);
      limiter.take(`login:${clientIP(request, address, config)}`, 10, 15 * 60 * 1000);
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
        throw new HttpError(400, 'INVALID_REQUEST', 'Submit a token to sign in.');
      }
      let body;
      try { body = JSON.parse((await readBody(request, 4096)).toString('utf8')); }
      catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, 'INVALID_REQUEST', 'Submit a token to sign in.');
      }
      if (!validToken(body?.token, config)) throw new HttpError(401, 'INVALID_TOKEN', 'The token is not valid.');
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(createSession(config), config) });
    } catch (error) { return errorResponse(error); }
  }

  async function logout(request, config) {
    try {
      requireOrigin(request, config);
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', config, true) });
    } catch (error) { return errorResponse(error); }
  }

  async function checkin(request, config) {
    let admitted = false;
    try {
      requireOrigin(request, config);
      const session = readSession(request, config);
      if (!session) throw new HttpError(401, 'UNAUTHENTICATED', 'Your session has expired. Sign in again.');
      limiter.take(`upload:${session.sid}`, 10, 60 * 1000);
      if (uploadsInProgress >= 2) {
        throw new HttpError(503, 'PROCESSING_BUSY', 'Photo processing is busy. Please try again shortly.', { 'Retry-After': '5' });
      }
      uploadsInProgress++;
      admitted = true;
      const type = request.headers.get('content-type') || '';
      if (!/^multipart\/form-data\s*;/i.test(type)) throw new HttpError(400, 'INVALID_REQUEST', 'Choose one photo and a check-in action.');
      const bytes = await readBody(request, REQUEST_BYTES);
      let form;
      try { form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData(); }
      catch { throw new HttpError(400, 'INVALID_REQUEST', 'The photo upload was malformed. Try again.'); }
      const eventType = form.get('eventType');
      const photo = form.get('photo');
      const metadata = form.get('metadata');
      if (form.getAll('eventType').length !== 1 || form.getAll('photo').length !== 1 ||
          form.getAll('metadata').length !== 1 || typeof metadata !== 'string' || metadata.length > 4096 ||
          [...form.keys()].some(key => !['photo', 'eventType', 'metadata'].includes(key)) ||
          !['check_in', 'check_out'].includes(eventType) || !(photo instanceof File) || !photo.size) {
        throw new HttpError(400, 'INVALID_REQUEST', 'Choose exactly one photo and a check-in action.');
      }
      if (photo.size > PHOTO_BYTES) throw new HttpError(413, 'UPLOAD_TOO_LARGE', 'Choose a photo under 20 MiB.');
      let input;
      try { input = JSON.parse(metadata); }
      catch { throw new HttpError(422, 'INVALID_CAPTURE', 'Photo time and current location are required.'); }
      const validated = validateCapture(input);
      await photoValidator(Buffer.from(await photo.arrayBuffer()), photo.type);
      return json({ ok: true, eventType, ...validated, receivedAt: new Date().toISOString() });
    } catch (error) { return errorResponse(error); }
    finally { if (admitted) uploadsInProgress--; }
  }
  return { login, logout, checkin };
}

export const handlers = createHandlers();
