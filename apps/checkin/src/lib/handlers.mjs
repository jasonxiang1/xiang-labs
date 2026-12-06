import {
  HttpError, RateLimiter, clientIP, createSession, errorResponse, json, readBody,
  requireOrigin, sessionCookie,
} from './security.mjs';
import { PHOTO_BYTES, REQUEST_BYTES, validateCapture, validatePhoto } from './capture.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { eventStore, captureResponse, publicStatus, UUID } from './events.mjs';
import { authenticatedSession, authenticateToken } from './auth.mjs';

export function createHandlers({ limiter = new RateLimiter(), photoValidator = validatePhoto, store: suppliedStore } = {}) {
  const storage = config => suppliedStore || eventStore(config);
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
      const identity = authenticateToken(body?.token, config, storage(config));
      if (!identity) throw new HttpError(401, 'INVALID_TOKEN', 'The token is not valid.');
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(createSession(config, Date.now(), identity), config) });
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
      const session = authenticatedSession(request, config, storage(config));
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
      const id = request.headers.get('idempotency-key') || randomUUID();
      if (!UUID.test(id)) throw new HttpError(400, 'INVALID_EVENT_ID', 'Use a valid submission ID.');
      const photoBytes = Buffer.from(await photo.arrayBuffer());
      const fingerprint = createHash('sha256').update(JSON.stringify([eventType, photo.type, input])).update(photoBytes).digest('hex');
      const owner = session.personId;
      let store;
      try { store = storage(config); }
      catch { throw new HttpError(503, 'STORAGE_UNAVAILABLE', 'Check-in storage is unavailable. Please try again shortly.'); }
      // An identical retry uses its original server receipt time, even after freshness expires.
      const existing = store.replay(id, owner, fingerprint);
      if (existing) return json(captureResponse(existing));
      const validated = validateCapture(input);
      await photoValidator(photoBytes, photo.type);
      const activeSession = authenticatedSession(request, config, store);
      if (!activeSession) throw new HttpError(401, 'UNAUTHENTICATED', 'Your access has changed. Sign in again.');
      const event = {
        schemaVersion: 1, eventId: id, personId: activeSession.personId, personName: activeSession.personName,
        eventType, ...validated, receivedAt: new Date().toISOString(),
      };
      let row;
      try { row = store.save(event, owner, fingerprint, Boolean(config.integration)); }
      catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, 'STORAGE_UNAVAILABLE', 'The capture could not be saved. Retry this submission.');
      }
      return json(captureResponse(row));
    } catch (error) { return errorResponse(error); }
    finally { if (admitted) uploadsInProgress--; }
  }
  async function eventStatus(request, id, config) {
    try {
      if (request.headers.get('sec-fetch-site') === 'cross-site') throw new HttpError(403, 'ORIGIN_REJECTED', 'Open check-in on its configured website.');
      const session = authenticatedSession(request, config, storage(config));
      if (!session) throw new HttpError(401, 'UNAUTHENTICATED', 'Your session has expired. Sign in again.');
      limiter.take(`status:${session.sid}`, 120, 60 * 1000);
      if (!UUID.test(id || '')) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found.');
      const row = storage(config).get(id);
      if (!row || (session.role !== 'owner' && row.person_id !== session.personId)) throw new HttpError(404, 'EVENT_NOT_FOUND', 'Event not found.');
      return json(publicStatus(row));
    } catch (error) { return errorResponse(error); }
  }
  return { login, logout, checkin, eventStatus };
}

export const handlers = createHandlers();
