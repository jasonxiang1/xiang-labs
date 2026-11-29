import { getConfig } from './security.mjs';

// This module must only be imported by server pages/endpoints, never client scripts.
export function config() {
  const dev = import.meta.env.DEV;
  return getConfig({
    NODE_ENV: process.env.NODE_ENV ?? (dev ? 'development' : 'production'),
    CHECKIN_TOKEN_SHA256: process.env.CHECKIN_TOKEN_SHA256 ?? (dev ? import.meta.env.CHECKIN_TOKEN_SHA256 : undefined),
    CHECKIN_SESSION_SECRET: process.env.CHECKIN_SESSION_SECRET ?? (dev ? import.meta.env.CHECKIN_SESSION_SECRET : undefined),
    CHECKIN_ORIGIN: process.env.CHECKIN_ORIGIN ?? (dev ? import.meta.env.CHECKIN_ORIGIN : undefined),
    EXIFTOOL_PATH: process.env.EXIFTOOL_PATH ?? (dev ? import.meta.env.EXIFTOOL_PATH : undefined),
    CHECKIN_TRUSTED_PROXY_IPS: process.env.CHECKIN_TRUSTED_PROXY_IPS ?? (dev ? import.meta.env.CHECKIN_TRUSTED_PROXY_IPS : undefined),
  });
}
