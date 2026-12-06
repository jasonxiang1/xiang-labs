import type { APIRoute } from 'astro';
import { config } from '../../../../lib/config.mjs';
import { handlers } from '../../../../lib/handlers.mjs';
import { errorResponse } from '../../../../lib/security.mjs';

export const GET: APIRoute = async ({ request, params }) => {
  try { return await handlers.eventStatus(request, params.eventId, config()); }
  catch (error) { return errorResponse(error); }
};
