import { defineConfig } from 'astro/config';
import node from '@astrojs/node';

export default defineConfig({
  site: 'https://checkin.jasonxiang.com',
  output: 'server',
  session: false, // Access uses signed cookies; no filesystem-backed Astro sessions.
  // API handlers compare Origin to CHECKIN_ORIGIN themselves, including behind TLS proxies.
  // Leave allowedDomains unset so Astro does not resolve clientAddress from untrusted XFF.
  security: { checkOrigin: false },
  adapter: node({ mode: 'standalone', bodySizeLimit: 21 * 1024 * 1024 }),
});
