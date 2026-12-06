import { authenticatedSession } from './auth.mjs';
import { eventStore } from './events.mjs';
import { HttpError, RateLimiter, errorResponse, json, readBody, requireOrigin } from './security.mjs';
import { historyFilters } from './history.mjs';

export function createOwnerHandlers({ store: suppliedStore, limiter = new RateLimiter() } = {}) {
  return async function ownerAPI(request, config, { resource, personId } = {}) {
    try {
      if (request.headers.get('sec-fetch-site') === 'cross-site') throw new HttpError(403, 'ORIGIN_REJECTED', 'Open the owner page on its configured website.');
      const store = suppliedStore || eventStore(config);
      const session = authenticatedSession(request, config, store);
      if (!session) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue.');
      if (session.role !== 'owner') throw new HttpError(403, 'OWNER_REQUIRED', 'Owner access is required.');
      const method = request.method;
      if (method !== 'GET') {
        requireOrigin(request, config);
        limiter.take(`owner:${session.personId}`, 30, 60000);
      } else limiter.take(`owner-read:${session.personId}`, 120, 60000);
      if (resource === 'attendance' && method === 'GET') {
        const filters = historyFilters(new URL(request.url).searchParams);
        return json({ ...store.attendance(filters), filters });
      }
      if (resource === 'people' && !personId && method === 'GET') return json({ people: store.people() });
      if (resource === 'people' && ((!personId && method === 'POST') || (personId && method === 'PATCH'))) {
        if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new HttpError(400, 'INVALID_REQUEST', 'Submit a name as JSON.');
        let body;
        try { body = JSON.parse((await readBody(request, 2048)).toString()); } catch { throw new HttpError(400, 'INVALID_REQUEST', 'Submit a valid name.'); }
        if (!body || Object.keys(body).length !== 1 || typeof body.name !== 'string' ||
            !body.name.trim() || body.name.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(body.name)) {
          throw new HttpError(400, 'INVALID_NAME', 'Enter a name of 1–80 characters.');
        }
        const person = personId ? store.renamePerson(personId, body.name.trim()) : store.createPerson(body.name.trim());
        return json({ person }, personId ? 200 : 201);
      }
      if (resource === 'token' && personId && method === 'POST') return json({ token: store.issueToken(personId) }, 201);
      if (resource === 'token' && personId && method === 'DELETE') { store.revokeToken(personId); return json({ ok: true }); }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'This action is not available.');
    } catch (error) { return errorResponse(error); }
  };
}

export const ownerAPI = createOwnerHandlers();
