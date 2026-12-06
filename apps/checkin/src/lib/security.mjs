import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const COOKIE = 'checkin_session';
export const SESSION_SECONDS = 7 * 24 * 60 * 60;

export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function getConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  let origin;
  try {
    const url = new URL(env.CHECKIN_ORIGIN || 'https://checkin.jasonxiang.com');
    if (url.origin !== url.href.replace(/\/$/, '') || url.username || url.password ||
        (url.protocol !== 'https:' && (production || url.protocol !== 'http:' ||
          !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error();
    origin = url.origin;
  } catch {
    throw new HttpError(503, 'CONFIGURATION_ERROR', 'Check-in is not configured.');
  }
  const tokenHash = env.CHECKIN_TOKEN_SHA256 || '';
  const secret = env.CHECKIN_SESSION_SECRET || '';
  if (!/^[a-f\d]{64}$/i.test(tokenHash) || Buffer.byteLength(secret) < 32) {
    throw new HttpError(503, 'CONFIGURATION_ERROR', 'Check-in is not configured.');
  }
  return {
    origin, tokenHash: tokenHash.toLowerCase(), secret,
    secure: origin.startsWith('https:'),
    trustedProxies: (env.CHECKIN_TRUSTED_PROXY_IPS || '').split(',').map(s => s.trim()).filter(Boolean),
  };
}

export function equal(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function validToken(token, config) {
  return typeof token === 'string' && token.length > 0 && token.length <= 256 &&
    equal(createHash('sha256').update(token).digest('hex'), config.tokenHash);
}

function signature(payload, config, role) {
  return createHmac('sha256', config.secret).update(`v2.${role === 'owner' ? config.tokenHash : 'member'}.${payload}`).digest('base64url');
}

export function createSession(config, now = Date.now(), identity = { personId: 'jason', role: 'owner', credentialId: 'owner', credentialVersion: 1 }) {
  const payload = Buffer.from(JSON.stringify({
    sid: randomBytes(24).toString('base64url'),
    iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + SESSION_SECONDS,
    v: 2, personId: identity.personId, role: identity.role,
    credentialId: identity.credentialId, credentialVersion: identity.credentialVersion,
  })).toString('base64url');
  return `${payload}.${signature(payload, config, identity.role)}`;
}

export function readSession(request, config, now = Date.now()) {
  const value = (request.headers.get('cookie') || '').split(';')
    .map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!value || value.length > 1024) return null;
  const [payload, sig, extra] = value.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (session.v !== 2 || !['owner', 'member'].includes(session.role) ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(session.personId || '') ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(session.credentialId || '') ||
        !Number.isSafeInteger(session.credentialVersion) || session.credentialVersion < 1 ||
        !equal(sig, signature(payload, config, session.role))) return null;
    const seconds = Math.floor(now / 1000);
    return /^[\w-]{32}$/.test(session.sid) && Number.isInteger(session.iat) &&
      Number.isInteger(session.exp) && session.iat <= seconds && session.exp > seconds &&
      session.exp - session.iat === SESSION_SECONDS ? session : null;
  } catch { return null; }
}

export function sessionCookie(value, config, logout = false) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${logout ? 0 : SESSION_SECONDS}${config.secure ? '; Secure' : ''}`;
}

export function requireOrigin(request, config) {
  if (request.headers.get('origin') !== config.origin || request.headers.get('sec-fetch-site') === 'cross-site') {
    throw new HttpError(403, 'ORIGIN_REJECTED', 'Open check-in on its configured website and try again.');
  }
}

export function clientIP(request, address, config) {
  const remote = address || 'unknown';
  if (!config.trustedProxies.includes(remote)) return remote;
  // Walk from the immediate peer toward the client, stopping at the first untrusted hop.
  const forwarded = (request.headers.get('x-forwarded-for') || '').split(',').map(s => s.trim());
  if (forwarded.length > 20 || forwarded.some(ip => !isIP(ip))) return remote;
  let current = remote;
  while (forwarded.length && config.trustedProxies.includes(current)) current = forwarded.pop();
  return current;
}

export class RateLimiter {
  constructor(maxKeys = 10000) { this.entries = new Map(); this.maxKeys = maxKeys; }
  take(key, limit, windowMs, now = Date.now()) {
    // Bound both retained state and work. Never evict a live key to admit a new one.
    if (this.entries.size >= this.maxKeys) {
      for (const [stored, value] of this.entries) if (value.until <= now) this.entries.delete(stored);
    }
    let entry = this.entries.get(key);
    if (!entry || entry.until <= now) {
      if (!entry && this.entries.size >= this.maxKeys) {
        throw new HttpError(429, 'RATE_LIMITED', 'Too many requests. Try again later.', { 'Retry-After': '60' });
      }
      entry = { count: 0, until: now + windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= limit) {
      throw new HttpError(429, 'RATE_LIMITED', 'Too many requests. Try again later.', {
        'Retry-After': String(Math.max(1, Math.ceil((entry.until - now) / 1000))),
      });
    }
    entry.count++;
  }
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

export function errorResponse(error) {
  if (error instanceof HttpError) return json({ error: { code: error.code, message: error.message } }, error.status, error.headers);
  // Never propagate parser messages, request contents or stack traces to responses/logs.
  return json({ error: { code: 'INTERNAL_ERROR', message: 'Could not process this request. Try again.' } }, 500);
}

export async function readBody(request, maxBytes) {
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new HttpError(413, 'UPLOAD_TOO_LARGE', 'The upload is too large. Choose a photo under 20 MiB.');
  }
  if (!request.body) throw new HttpError(400, 'INVALID_REQUEST', 'A request body is required.');
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, 'UPLOAD_TOO_LARGE', 'The upload is too large. Choose a photo under 20 MiB.');
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // The Node adapter may reach its stream cap before our reader sees the final chunk.
    if (error instanceof Error && /^Body size limit exceeded: received more than \d+ bytes$/.test(error.message)) {
      throw new HttpError(413, 'UPLOAD_TOO_LARGE', 'The upload is too large. Choose a photo under 20 MiB.');
    }
    throw new HttpError(400, 'INVALID_REQUEST', 'The upload was interrupted or malformed.');
  } finally { reader.releaseLock(); }
}
