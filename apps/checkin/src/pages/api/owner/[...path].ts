import type { APIRoute } from 'astro';
import { config } from '../../../lib/config.mjs';
import { ownerAPI } from '../../../lib/owner-handlers.mjs';
import { errorResponse, json } from '../../../lib/security.mjs';

export const ALL: APIRoute = async ({ request, params }) => {
  const parts = (params.path || '').split('/');
  const valid = parts.length === 1 && ['attendance', 'people'].includes(parts[0]) ||
    parts[0] === 'people' && (parts.length === 2 || parts.length === 3 && parts[2] === 'token') && /^[a-zA-Z0-9_-]{1,64}$/.test(parts[1]);
  if (!valid) return json({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404);
  try { return await ownerAPI(request, config(), { resource: parts[2] === 'token' ? 'token' : parts[0], personId: parts[1] }); }
  catch (error) { return errorResponse(error); }
};
