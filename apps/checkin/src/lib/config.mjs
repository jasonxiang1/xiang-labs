import { loadEnvironment, validateEnvironment } from './runtime-config.mjs';

// Server-only: development reads .env on each request; production receives startup-validated env.
export function config() {
  return validateEnvironment(loadEnvironment({
    env: { ...process.env, NODE_ENV: process.env.NODE_ENV ?? (import.meta.env.DEV ? 'development' : 'production') },
    allowFile: import.meta.env.DEV,
  }));
}
