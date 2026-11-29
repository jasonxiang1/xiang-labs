import type { APIRoute } from 'astro';
import { config } from '../../lib/config.mjs';
import { handlers } from '../../lib/handlers.mjs';
import { errorResponse } from '../../lib/security.mjs';

export const POST: APIRoute = async ({ request }) => {
  try { return await handlers.checkin(request, config()); }
  catch (error) { return errorResponse(error); }
};
