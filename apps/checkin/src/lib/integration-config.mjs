import { resolve } from 'node:path';

export function integrationConfig(env = process.env) {
  const url = env.CHECKIN_OPENCLAW_HOOK_URL || '';
  const token = env.CHECKIN_OPENCLAW_HOOK_TOKEN || '';
  if (Boolean(url) !== Boolean(token)) throw new Error('Set both CHECKIN_OPENCLAW_HOOK_URL and CHECKIN_OPENCLAW_HOOK_TOKEN, or neither.');
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('Invalid CHECKIN_OPENCLAW_HOOK_URL.'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/hooks/agent') {
      throw new Error('CHECKIN_OPENCLAW_HOOK_URL must be an HTTP(S) /hooks/agent URL without credentials, query or fragment.');
    }
    if (token.length < 32 || token.length > 4096 || /\s/.test(token)) throw new Error('CHECKIN_OPENCLAW_HOOK_TOKEN must be at least 32 characters without whitespace.');
  }
  const agentId = env.CHECKIN_OPENCLAW_AGENT_ID || 'main';
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(agentId)) throw new Error('Invalid CHECKIN_OPENCLAW_AGENT_ID.');
  return {
    dataDir: resolve(env.CHECKIN_DATA_DIR || '.data'),
    integration: url ? { url, token, agentId } : null,
  };
}
