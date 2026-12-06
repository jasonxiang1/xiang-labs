import { createHash } from 'node:crypto';
import { readSession, validToken } from './security.mjs';
import { eventStore } from './events.mjs';

const ownerIdentity = person => ({ personId: 'jason', personName: person.name, role: 'owner', credentialId: 'owner', credentialVersion: 1 });
const memberIdentity = row => ({ personId: row.person_id, personName: row.name, role: 'member', credentialId: row.credential_id, credentialVersion: row.version });

export function authenticateToken(token, config, store) {
  if (validToken(token, config)) return ownerIdentity(store.person('jason'));
  if (typeof token !== 'string' || !token || token.length > 256) return null;
  const row = store.memberByHash(createHash('sha256').update(token).digest('hex'));
  return row?.role === 'member' ? memberIdentity(row) : null;
}

export function authenticatedSession(request, config, store = eventStore(config)) {
  const session = readSession(request, config);
  if (!session) return null;
  if (session.role === 'owner') {
    return session.personId === 'jason' && session.credentialId === 'owner' && session.credentialVersion === 1
      ? { ...session, ...ownerIdentity(store.person('jason')) } : null;
  }
  const row = store.member(session.credentialId);
  if (!row || row.revoked || row.role !== 'member' || row.person_id !== session.personId || row.version !== session.credentialVersion) return null;
  return { ...session, ...memberIdentity(row) };
}
